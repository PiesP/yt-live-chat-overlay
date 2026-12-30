// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  Browser,
  BrowserContext,
  CDPSession,
  ConsoleMessage,
  Locator,
  Page,
  Request,
} from '@playwright/test';

import { runOpacityDomains } from './opacity-domains.ts';
import { runReloadFeedbackFixture } from './reload-feedback.ts';
import { runLocaleDomainsFixture, runSettingsPersistenceFixture } from './settings-persistence.ts';
import { runTranslationRuntimeFixture } from './translation-runtime.ts';
import { runViewingExperienceFixture } from './viewing-experience.ts';

type ChatRenderer = { id: string; [key: string]: unknown };
type ChatAction = {
  addChatItemAction: {
    item: {
      liveChatTextMessageRenderer?: ChatRenderer;
      liveChatPaidMessageRenderer?: ChatRenderer;
      liveChatMembershipItemRenderer?: ChatRenderer;
    };
  };
};
type AcceptanceWorkerRecord = {
  url: string;
  ready: boolean;
  readyAtMs: number | null;
  acknowledgements: number;
  addedMessageIds: string[][];
  geometrySequence: number;
  sentGeometries: Array<{ id: string; width: number; height: number; sequence: number }>;
  translationUpdates: Array<{
    id: string;
    textLength: number;
    width: number;
    height: number;
    translationHeight: number;
    staleMarker: boolean;
    arabicMarker: boolean;
    sequence: number;
  }>;
  recentReceipts: Record<string, unknown>[];
  recentStats: Record<string, unknown>[];
  terminated: boolean;
  error?: string;
};
type AcceptanceWorkerMotion = {
  id: string;
  startX: number;
  y: number;
  width: number;
  height: number;
};
type AcceptanceWorkerSnapshot = {
  activeMotions: AcceptanceWorkerMotion[];
  activeIds: string[];
  pendingIds: string[];
  processedBatchSequence: number;
};
type AcceptanceReadiness = {
  startedAtMs: number;
  firstSeenAtMs: Record<string, number>;
  exactReadyAtMs: number | null;
};
type PaidCardRect = { left: number; right: number; top: number; bottom: number };
type LifecycleDiagnostic = {
  activePhase: string | null;
  consoleEvents: Promise<Awaited<ReturnType<typeof summarizeInterceptorConsoleMessage>> | null>[];
  debugMessagesObserved: number;
  contexts: Map<number, ExecutionContext>;
  cdp: CDPSession | null;
  setupErrorType: string | null;
  managerId: string | undefined;
};
type PollSample = { startedAt: number; finishedAt: number | null; failed: string | null };
type HighActivityProbe = { samples: PollSample[]; maxActive: number };
type ConsoleEventMessage = {
  type(): string;
  text(): string;
  args(): { jsonValue(): Promise<unknown> }[];
  location(): { url: string };
};

declare global {
  interface Window {
    __ytAcceptanceReadiness?: AcceptanceReadiness;
    __ytAcceptanceWorkers?: AcceptanceWorkerRecord[];
    __ytAcceptanceSnapshotWorker?: () => Promise<AcceptanceWorkerSnapshot>;
    __ytAcceptanceSetPlaybackState?: (currentTime: number, paused: boolean) => void;
    __ytAcceptanceOldCanvas?: Element;
    __ytAcceptancePaidCardProbe?: { rects: PaidCardRect[]; cachedBitmapDraws: number };
  }
}

const MOCK_WATCH_URL = 'https://www.youtube.com/watch?v=windowsAcceptance';
const USERSCRIPT_PATH = 'dist/yt-live-chat-overlay.user.js';
const PREVIEW_PATH = 'test/visual/preview.html';
const GM_MOCKS_PATH = 'test/visual/gm-mocks.js';
const EXPECTED_MESSAGE_COUNT = 6;
const SUSTAINED_PHASE_ACTIONS = new Map([
  ['low-1', [messageAction('windows-sustained-low-1', 'Low rate one', [{ text: 'low rate one' }])]],
  ['low-2', [messageAction('windows-sustained-low-2', 'Low rate two', [{ text: 'low rate two' }])]],
  [
    'burst',
    Array.from({ length: 8 }, (_, index) =>
      messageAction(`windows-sustained-burst-${index + 1}`, `Burst ${index + 1}`, [
        { text: `burst message ${index + 1}` },
      ])
    ),
  ],
  [
    'paused',
    [
      messageAction('windows-sustained-paused-1', 'Paused one', [{ text: 'paused one' }]),
      messageAction('windows-sustained-paused-2', 'Paused two', [{ text: 'paused two' }]),
    ],
  ],
  ['hidden', [messageAction('windows-sustained-hidden', 'Hidden', [{ text: 'hidden' }])]],
  ['visible', [messageAction('windows-sustained-visible', 'Visible', [{ text: 'visible again' }])]],
  [
    'second-video',
    [messageAction('windows-sustained-second-video', 'Second video', [{ text: 'new session' }])],
  ],
]);

const CHAT_ACTIONS: ChatAction[] = [
  messageAction('acceptance-korean', '한국어', [{ text: '안녕하세요 Windows 화면 검증입니다 🌙' }]),
  messageAction('acceptance-japanese', '日本語', [{ text: '日本語の描画を確認します ✨' }]),
  messageAction('acceptance-rtl', 'العربية', [{ text: 'مرحبا بكم — RTL + English 123' }]),
  messageAction('acceptance-emoji', 'Emoji', [
    { text: 'Custom ' },
    {
      emoji: {
        shortcuts: [':party:'],
        image: {
          accessibility: { accessibilityData: { label: 'party emoji' } },
          thumbnails: [
            {
              url: 'https://yt3.ggpht.com/windows-acceptance-party=s32',
              width: 32,
              height: 32,
            },
          ],
        },
      },
    },
    { text: ' emoji 🎉' },
  ]),
  {
    addChatItemAction: {
      item: {
        liveChatPaidMessageRenderer: {
          id: 'acceptance-superchat',
          authorName: { simpleText: 'Super Chat' },
          purchaseAmountText: { simpleText: '$5.00' },
          message: { simpleText: '후원 카드의 긴 본문과 경계가 잘 보이는지 확인합니다.' },
        },
      },
    },
  },
  {
    addChatItemAction: {
      item: {
        liveChatMembershipItemRenderer: {
          id: 'acceptance-membership',
          authorName: { simpleText: 'Member' },
          headerPrimaryText: { simpleText: 'Member for 12 months' },
          message: { simpleText: 'メンバーシップ 카드 렌더링' },
        },
      },
    },
  },
];

const EXPECTED_MESSAGE_IDS = CHAT_ACTIONS.map(({ addChatItemAction: { item } }) => {
  const renderer =
    item.liveChatTextMessageRenderer ??
    item.liveChatPaidMessageRenderer ??
    item.liveChatMembershipItemRenderer;
  assert(renderer && typeof renderer.id === 'string', 'A declared fixture message has no ID');
  return renderer.id;
});
assert.equal(EXPECTED_MESSAGE_IDS.length, EXPECTED_MESSAGE_COUNT);
assert.equal(new Set(EXPECTED_MESSAGE_IDS).size, EXPECTED_MESSAGE_COUNT);

export function exactDeclaredMessageIdsReady(expectedIds: string[]) {
  const entries = document.querySelectorAll<HTMLElement>('.yt-live-chat-overlay-live-region > p');
  const actual = Array.from(entries, (element) => element.dataset.messageId);
  const observedAtMs = Math.round(performance.now());
  window.__ytAcceptanceReadiness ??= {
    startedAtMs: observedAtMs,
    firstSeenAtMs: {},
    exactReadyAtMs: null,
  };
  const readiness = window.__ytAcceptanceReadiness;
  for (const id of actual) {
    if (id && expectedIds.includes(id) && readiness.firstSeenAtMs[id] === undefined) {
      readiness.firstSeenAtMs[id] = observedAtMs;
    }
  }
  const ready =
    actual.length === expectedIds.length &&
    new Set(actual).size === expectedIds.length &&
    actual.every((id) => id !== undefined && expectedIds.includes(id));
  if (ready) readiness.exactReadyAtMs = observedAtMs;
  return ready;
}

export function readFixtureAdmissionDiagnostic(expectedIds: string[]) {
  const expected = new Set(expectedIds);
  const entries = Array.from(
    document.querySelectorAll<HTMLElement>('.yt-live-chat-overlay-live-region > p')
  );
  const declared = entries.filter((element) => expected.has(element.dataset.messageId ?? ''));
  const readiness = window.__ytAcceptanceReadiness;
  return {
    observedAtMs: Math.round(performance.now()),
    accessibility: {
      count: entries.length,
      unexpectedCount: entries.length - declared.length,
      missingIds: expectedIds.filter(
        (id) => !declared.some((element) => element.dataset.messageId === id)
      ),
      declared: declared.slice(0, expectedIds.length).map((element) => ({
        id: element.dataset.messageId,
        firstSeenAtMs: readiness?.firstSeenAtMs?.[element.dataset.messageId ?? ''] ?? null,
        snippet: (element.textContent ?? '').slice(0, 120),
      })),
    },
    readiness: readiness
      ? {
          startedAtMs: readiness.startedAtMs,
          exactReadyAtMs: readiness.exactReadyAtMs,
        }
      : null,
    hasCanvas: Boolean(document.querySelector('#yt-live-chat-overlay canvas')),
    paused: document.querySelector<HTMLVideoElement>('video')?.paused ?? null,
    workers: (window.__ytAcceptanceWorkers ?? []).slice(-2).map((worker) => ({
      urlKind: worker.url?.startsWith('blob:') ? 'blob' : 'other',
      ready: worker.ready,
      readyAtMs: worker.readyAtMs,
      acknowledgements: worker.acknowledgements,
      terminated: worker.terminated,
      error: typeof worker.error === 'string' ? worker.error.slice(0, 160) : null,
      addedDeclaredIds: (worker.addedMessageIds ?? [])
        .flat()
        .filter((id) => expected.has(id))
        .slice(0, expectedIds.length),
      recentReceipts: (worker.recentReceipts ?? []).slice(-16),
      recentStats: (worker.recentStats ?? []).slice(-16),
    })),
    debugLines: Array.from(document.querySelectorAll('#yt-chat-overlay-debug > div'))
      .slice(0, 3)
      .map((element) => (element.textContent ?? '').slice(0, 120)),
  };
}

export function readInstalledLifecycleDomDiagnostic() {
  const lines = Array.from(
    document.querySelectorAll('#yt-chat-overlay-debug > div'),
    (element) => element.textContent ?? ''
  );
  const received =
    /^(?:Rcvd: (\d+) \| Alloc: (\d+) \| Shown≥(\d+) \| Uncertain: (\d+)|Rcvd: (\d+) \| Rndr: (\d+))$/u.exec(
      lines[0] ?? ''
    );
  const dropped = /^Drop: (\d+) /u.exec(lines[1] ?? '');
  const logLevel = document.querySelector<HTMLSelectElement>('select[name="logLevel"]')?.value;
  return {
    pageAppHandleVisible: Boolean(window.__ytChatOverlay),
    uiLogLevel: ['warn', 'info', 'debug'].includes(logLevel ?? '') ? logLevel : null,
    debugCounts:
      received && dropped
        ? {
            received: Number(received[1] ?? received[5]),
            rendered: Number(received[2] ?? received[6]),
            shownLowerBound: received[3] === undefined ? null : Number(received[3]),
            presentationUncertain: received[4] === undefined ? null : Number(received[4]),
            dropped: Number(dropped[1]),
          }
        : null,
    sustainedIds: Array.from(
      document.querySelectorAll<HTMLElement>(
        '#yt-live-chat-overlay .yt-live-chat-overlay-live-region > p'
      ),
      (element) => element.dataset.messageId
    )
      .filter((id) => typeof id === 'string' && id.startsWith('windows-sustained-'))
      .slice(0, 16),
  };
}

export async function summarizeInterceptorConsoleMessage(
  message: ConsoleEventMessage,
  phase: string | null,
  managerId: string
) {
  if (
    !['debug', 'log', 'info'].includes(message.type()) ||
    !message.text().includes('[FetchInterceptor]')
  )
    return null;
  const args = message.args();
  if (args.length < 2 || args.length > 3) return null;
  const [moduleName, eventName] = await Promise.all(args.slice(0, 2).map((arg) => arg.jsonValue()));
  if (
    moduleName !== '[FetchInterceptor]' ||
    typeof eventName !== 'string' ||
    !/^chat\.interceptor\.(?:installed|removed|messages-received|skip-duplicate|skip-in-flight-limit|parse-failed)$/u.test(
      eventName
    )
  ) {
    return null;
  }
  const detail =
    eventName === 'chat.interceptor.messages-received' && args[2]
      ? await args[2].jsonValue()
      : null;
  const count =
    detail &&
    typeof detail === 'object' &&
    'count' in detail &&
    Number.isSafeInteger(detail.count) &&
    typeof detail.count === 'number' &&
    detail.count >= 0 &&
    detail.count <= 1000
      ? detail.count
      : null;
  const source = message.location().url;
  return {
    phase,
    event: eventName,
    count,
    consoleType: message.type(),
    sourceKind: source.startsWith(`chrome-extension://${managerId}/`)
      ? 'manager-extension'
      : source.startsWith('https://www.youtube.com/')
        ? 'youtube-page'
        : 'other',
  };
}

type ExecutionContext = {
  id: number;
  name: string;
  origin: string;
  auxData?: { frameId?: string; type?: string; isDefault?: boolean };
};

async function readInstalledLifecycleWorlds(
  cdp: CDPSession | null,
  contexts: Map<number, ExecutionContext>
) {
  if (!cdp) return { status: 'unavailable', contexts: [] };
  const frameTree = await cdp.send('Page.getFrameTree');
  const frameId = frameTree.frameTree.frame.id;
  const expression = `(() => {
    const app = window.__ytChatOverlay;
    let settings = null;
    try { settings = app?.getSettings?.() ?? null; } catch {}
    return {
      appHandleVisible: Boolean(app),
      logLevel: ['warn', 'info', 'debug'].includes(settings?.logLevel) ? settings.logLevel : null,
      fetchOwnProperty: Object.prototype.hasOwnProperty.call(window, 'fetch'),
    };
  })()`;
  const active = Array.from(contexts.values())
    .filter((entry) => entry.auxData?.frameId === frameId)
    .slice(0, 16);
  return {
    status: 'captured',
    contexts: await Promise.all(
      active.map(async (entry) => {
        let state = null;
        try {
          const result = await cdp.send('Runtime.evaluate', {
            contextId: entry.id,
            expression,
            returnByValue: true,
          });
          if (!result.exceptionDetails) state = result.result?.value ?? null;
        } catch {
          /* A context can disappear during navigation. */
        }
        return {
          worldType: entry.auxData?.type ?? null,
          isDefault: entry.auxData?.isDefault === true,
          nameKind:
            entry.name === ''
              ? 'default'
              : /tampermonkey|^tm_/iu.test(entry.name)
                ? 'manager'
                : /playwright/iu.test(entry.name)
                  ? 'playwright'
                  : 'other',
          originKind:
            entry.origin === 'https://www.youtube.com'
              ? 'youtube-page'
              : entry.origin?.startsWith('chrome-extension:')
                ? 'extension'
                : 'other',
          state,
        };
      })
    ),
  };
}

export function installFixtureWorkerProbe(expectedIds: string[]) {
  const workers: AcceptanceWorkerRecord[] = [];
  const handles: Worker[] = [];
  let nextSnapshotRequest = 1_000_000_000;
  const expected = new Set(expectedIds);
  const declaredIds = (value: unknown): string[] =>
    Array.isArray(value)
      ? value
          .filter((id): id is string => typeof id === 'string' && expected.has(id))
          .slice(0, expectedIds.length)
      : [];
  const boundedNumber = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const remember = (list: Record<string, unknown>[], value: Record<string, unknown>) => {
    list.push(value);
    if (list.length > 16) list.shift();
  };
  window.__ytAcceptanceWorkers = workers;
  window.__ytAcceptanceSnapshotWorker = () => {
    const worker = handles.at(-1);
    if (!worker) return Promise.reject(new Error('No fixture Worker exists'));
    const requestId = ++nextSnapshotRequest;
    return new Promise<AcceptanceWorkerSnapshot>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        worker.removeEventListener('message', onMessage);
        reject(new Error('Fixture Worker snapshot timed out'));
      }, 3000);
      const onMessage = (event: MessageEvent) => {
        const data = event.data as {
          type?: string;
          requestId?: number;
          processedBatchSequence?: number;
          activeMessageIds?: unknown;
          pendingMessageIds?: unknown;
          motionSnapshot?: { activeMotions?: AcceptanceWorkerMotion[] };
        };
        if (data?.type !== 'messageSnapshot' || data.requestId !== requestId) return;
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        const motions = data.motionSnapshot?.activeMotions;
        if (!Array.isArray(motions) || typeof data.processedBatchSequence !== 'number') {
          reject(new Error('Fixture Worker returned no motion snapshot'));
          return;
        }
        resolve({
          activeMotions: motions.filter(
            (motion) =>
              expected.has(motion.id) &&
              [motion.startX, motion.y, motion.width, motion.height].every(
                (value) => typeof value === 'number' && Number.isFinite(value)
              )
          ),
          activeIds: declaredIds(data.activeMessageIds),
          pendingIds: declaredIds(data.pendingMessageIds),
          processedBatchSequence: data.processedBatchSequence,
        });
      };
      worker.addEventListener('message', onMessage);
      try {
        worker.postMessage({ type: 'snapshotMessages', requestId });
      } catch (error) {
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        reject(error);
      }
    });
  };
  const NativeWorker = window.Worker;
  window.Worker = new Proxy(NativeWorker, {
    construct(target, args) {
      const record: AcceptanceWorkerRecord = {
        url: String(args[0]),
        ready: false,
        readyAtMs: null,
        acknowledgements: 0,
        addedMessageIds: [],
        geometrySequence: 0,
        sentGeometries: [],
        translationUpdates: [],
        recentReceipts: [],
        recentStats: [],
        terminated: false,
      };
      if (workers.length < 16) workers.push(record);
      try {
        const worker = Reflect.construct(target, args);
        handles.push(worker);
        worker.addEventListener('message', (event: MessageEvent) => {
          const data = event.data;
          if (data?.type === 'ready') {
            record.ready = true;
            record.readyAtMs = Math.round(performance.now());
          }
          if (data?.type === 'ack') record.acknowledgements++;
          if (
            data?.type === 'batchReceipt' &&
            [data.batchSequence, data.admittedMessages, data.pendingQueueDepth].every(boundedNumber)
          ) {
            remember(record.recentReceipts, {
              observedAtMs: Math.round(performance.now()),
              batchSequence: data.batchSequence,
              admittedMessages: data.admittedMessages,
              pendingQueueDepth: data.pendingQueueDepth,
            });
          }
          if (
            data?.type === 'stats' &&
            [
              data.activeMessages,
              data.pendingQueueDepth,
              data.totalRendered,
              data.totalDrops,
              data.processedBatchSequence,
            ].every(boundedNumber)
          ) {
            remember(record.recentStats, {
              observedAtMs: Math.round(performance.now()),
              activeMessages: data.activeMessages,
              pendingQueueDepth: data.pendingQueueDepth,
              totalRendered: data.totalRendered,
              totalDrops: data.totalDrops,
              processedBatchSequence: data.processedBatchSequence,
              activeDeclaredIds: declaredIds(data.activeMessageIds),
              pendingDeclaredIds: declaredIds(data.pendingMessageIds),
            });
          }
        });
        worker.addEventListener('error', (event: ErrorEvent) => {
          record.error = event.message;
        });
        const nativePostMessage = worker.postMessage.bind(worker);
        worker.postMessage = (message: unknown, transfer?: Transferable[]) => {
          const payload =
            message && typeof message === 'object'
              ? (message as {
                  type?: string;
                  messages?: Array<{ id?: string; width?: number; height?: number }>;
                })
              : null;
          if (payload?.type === 'addMessages' && Array.isArray(payload.messages)) {
            record.addedMessageIds.push(
              payload.messages
                .map((entry) => entry?.id)
                .filter((id): id is string => typeof id === 'string')
            );
            for (const entry of payload.messages) {
              if (
                typeof entry?.id === 'string' &&
                expected.has(entry.id) &&
                typeof entry.width === 'number' &&
                typeof entry.height === 'number' &&
                record.sentGeometries.length < 32
              ) {
                record.sentGeometries.push({
                  id: entry.id,
                  width: entry.width,
                  height: entry.height,
                  sequence: ++record.geometrySequence,
                });
              }
            }
          }
          if (
            payload?.type === 'updateTranslation' &&
            typeof (payload as { id?: unknown }).id === 'string'
          ) {
            const update = payload as {
              id: string;
              translatedText?: unknown;
              width?: unknown;
              height?: unknown;
              translationHeight?: unknown;
            };
            if (
              expected.has(update.id) &&
              typeof update.translatedText === 'string' &&
              typeof update.width === 'number' &&
              typeof update.height === 'number' &&
              typeof update.translationHeight === 'number' &&
              record.translationUpdates.length < 32
            ) {
              record.translationUpdates.push({
                id: update.id,
                textLength: Array.from(update.translatedText).length,
                width: update.width,
                height: update.height,
                translationHeight: update.translationHeight,
                staleMarker: update.translatedText.includes('STALE'),
                arabicMarker: update.translatedText.includes('مرحبا'),
                sequence: ++record.geometrySequence,
              });
            }
          }
          if (transfer === undefined) nativePostMessage(message);
          else nativePostMessage(message, transfer);
        };
        const nativeTerminate = worker.terminate.bind(worker);
        worker.terminate = () => {
          record.terminated = true;
          nativeTerminate();
        };
        return worker;
      } catch (error) {
        record.error = String(error);
        throw error;
      }
    },
  });
}

function chatResponse(actions: ChatAction[], timeoutMs = 30_000) {
  return {
    continuationContents: {
      liveChatContinuation: {
        actions,
        continuations: [
          {
            timedContinuationData: {
              continuation: 'windows-acceptance-next',
              timeoutMs,
            },
          },
        ],
      },
    },
  };
}

function messageAction(id: string, author: string, runs: unknown[]): ChatAction {
  return {
    addChatItemAction: {
      item: {
        liveChatTextMessageRenderer: {
          id,
          authorName: { simpleText: author },
          message: { runs },
        },
      },
    },
  };
}

export function createMockWatchHtml(previewHtml: string) {
  const withVideo = previewHtml.replace(
    '<div class="player-inner">Video Player Placeholder</div>',
    '<video aria-label="Acceptance fixture video" style="width:100%;height:100%"></video>'
  );
  assert.notEqual(withVideo, previewHtml, 'Preview fixture no longer contains the expected player');

  const chat = `
  <div id="chat" style="display:block;position:absolute;left:-10000px;top:0">
    <yt-live-chat-item-list-renderer><div id="items"></div></yt-live-chat-item-list-renderer>
  </div>`;
  assert.match(withVideo, /<\/body>/u, 'Preview fixture does not contain a body element');
  return withVideo
    .replace(
      '</head>',
      '<style>.player-wrapper{max-width:1150px}#movie_player{height:640px;aspect-ratio:auto}</style></head>'
    )
    .replace('</body>', `${chat}\n</body>`);
}

async function assertForcedColorsDisclosure(page: Page, summary: Locator) {
  await page.emulateMedia({ forcedColors: 'active' });
  try {
    const colors = await summary.evaluate((element) => {
      const reference = document.createElement('button');
      reference.style.backgroundColor = 'ButtonFace';
      reference.style.color = 'ButtonText';
      reference.style.forcedColorAdjust = 'none';
      document.body.appendChild(reference);
      const referenceStyle = getComputedStyle(reference);
      const summaryStyle = getComputedStyle(element);
      const result = {
        background: summaryStyle.backgroundColor,
        color: summaryStyle.color,
        forcedColorAdjust: summaryStyle.forcedColorAdjust,
        markerColor: getComputedStyle(element, '::marker').color,
        systemBackground: referenceStyle.backgroundColor,
        systemText: referenceStyle.color,
      };
      reference.remove();
      return result;
    });
    assert.equal(colors.forcedColorAdjust, 'none');
    assert.equal(colors.background, colors.systemBackground);
    assert.equal(colors.color, colors.systemText);
    assert.equal(colors.markerColor, colors.systemText);
  } finally {
    await page.emulateMedia({ forcedColors: 'none' });
  }
}

type BrowserZoomSettings = { mode: string; scope: string };
type BrowserZoom = { previous: number; settings: BrowserZoomSettings; observed: number };
type SetBrowserZoom = (
  factor: number,
  restoreSettings?: BrowserZoomSettings
) => Promise<BrowserZoom>;

async function verifyFontGroupsAndPreferences(
  page: Page,
  modal: Locator,
  output: string,
  setBrowserZoom?: SetBrowserZoom
) {
  const disclosure = modal.locator('#pane-comments details');
  const weight = disclosure.getByRole('group', { name: 'Font weight', exact: true });
  const family = disclosure.getByRole('group', { name: 'Font family', exact: true });
  const regular = weight.getByRole('button', { name: 'Regular', exact: true });
  const bold = weight.getByRole('button', { name: 'Bold', exact: true });
  const custom = family.getByRole('textbox', { name: 'Custom font stack…', exact: true });
  assert.equal(await weight.locator('legend').textContent(), 'Font weight');
  assert.equal(await family.locator('legend').textContent(), 'Font family');
  assert.equal(await custom.getAttribute('aria-label'), 'Custom font stack…');
  assert.equal(await family.locator('label button, label input').count(), 0);
  const previousWeight = (await bold.getAttribute('aria-pressed')) === 'true' ? bold : regular;
  const previousFamily = family.locator('button[aria-pressed="true"]');
  const previousFamilyText = (await previousFamily.count())
    ? await previousFamily.textContent()
    : null;
  const previousFamilyValue = await family
    .locator('.yt-chat-overlay-settings-font-value')
    .inputValue();
  const previousCustom = await custom.inputValue();
  await regular.focus();
  await page.keyboard.press('Space');
  assert.equal(await regular.getAttribute('aria-pressed'), 'true');
  assert.equal(await bold.getAttribute('aria-pressed'), 'false');
  const monospace = family.getByRole('button', { name: 'Monospace', exact: true });
  await monospace.focus();
  await page.keyboard.press('Space');
  assert.equal(await monospace.getAttribute('aria-pressed'), 'true');
  await custom.focus();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('Georgia, serif');
  await custom.blur();
  assert.equal(await monospace.getAttribute('aria-pressed'), 'false');
  const previewFamily = await modal
    .locator('.yt-chat-overlay-settings-font-preview-text')
    .evaluate((element) => getComputedStyle(element).fontFamily);
  assert.match(previewFamily, /Georgia.*serif/u);
  await previousWeight.click();
  if (previousFamilyText) {
    await family.getByRole('button', { name: previousFamilyText, exact: true }).click();
  } else {
    await custom.fill(previousCustom);
    await custom.blur();
  }
  assert.equal(
    await family.locator('.yt-chat-overlay-settings-font-value').inputValue(),
    previousFamilyValue
  );

  const previousViewport = page.viewportSize();
  const observations = [];
  try {
    const scenarios: {
      id: string;
      width: number;
      language?: string;
      zoom?: number;
      media: Parameters<Page['emulateMedia']>[0];
    }[] = [
      { id: 'dark', width: 1280, media: { colorScheme: 'dark' } },
      { id: 'forced-colors', width: 640, media: { forcedColors: 'active' } },
      { id: 'reduced-motion', width: 640, media: { reducedMotion: 'reduce' } },
      { id: 'narrow-rtl', width: 401, language: 'ar', media: {} },
      ...(setBrowserZoom ? [{ id: 'browser-zoom-200', width: 1280, zoom: 2, media: {} }] : []),
    ];
    for (const scenario of scenarios) {
      await page.setViewportSize({ width: scenario.width, height: 720 });
      await page.emulateMedia({
        colorScheme: 'dark',
        forcedColors: 'none',
        reducedMotion: 'no-preference',
        ...scenario.media,
      });
      let zoom: BrowserZoom | undefined;
      let previousLanguage: string | undefined;
      let previousModalLanguage: string | null | undefined;
      try {
        if (scenario.zoom && setBrowserZoom) zoom = await setBrowserZoom(scenario.zoom);
        if (scenario.language) {
          await modal.locator('#tab-translation').click();
          previousLanguage = await modal.locator('select[name="language"]').inputValue();
          previousModalLanguage = await modal.getAttribute('lang');
          assert(previousModalLanguage, 'modal has no resolved language before switching');
          await modal.locator('select[name="language"]').selectOption(scenario.language);
          await page.waitForFunction(
            (language) =>
              document.querySelector<HTMLElement>('#yt-chat-overlay-settings-backdrop')?.lang ===
              language,
            scenario.language
          );
          await modal.locator('#tab-comments').click();
          await disclosure.locator('summary').click();
        }
        const customInput = disclosure.locator('.yt-chat-overlay-settings-font-custom-input');
        await customInput.scrollIntoViewIfNeeded();
        await customInput.focus();
        const geometry = await modal.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const field = element.querySelector<HTMLElement>(
            '.yt-chat-overlay-settings-font-custom-input'
          );
          const pause = element.querySelector<HTMLButtonElement>('#yt-chat-overlay-pause-button');
          if (!field || !pause) throw new Error('Settings control is unavailable');
          const control = field.getBoundingClientRect();
          const pauseBounds = pause.getBoundingClientRect();
          return {
            left: box.left,
            right: box.right,
            viewport: innerWidth,
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth,
            customLeft: control.left,
            customRight: control.right,
            pauseLeft: pauseBounds.left,
            pauseRight: pauseBounds.right,
            focused: document.activeElement === field,
            direction: element.getAttribute('dir'),
            reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
            forcedColors: matchMedia('(forced-colors: active)').matches,
            customColorAdjustment: getComputedStyle(field).forcedColorAdjust,
          };
        });
        assert(
          geometry.left >= -1 && geometry.right <= geometry.viewport + 1,
          `${scenario.id}: dialog exceeds viewport`
        );
        assert(
          geometry.scrollWidth <= geometry.clientWidth + 1,
          `${scenario.id}: dialog horizontal overflow`
        );
        assert(
          geometry.customLeft >= geometry.left - 1 && geometry.customRight <= geometry.right + 1,
          `${scenario.id}: custom font input clipped`
        );
        assert(
          geometry.pauseLeft >= geometry.left - 1 && geometry.pauseRight <= geometry.right + 1,
          `${scenario.id}: session pause overflows the dialog`
        );
        assert(geometry.focused, `${scenario.id}: keyboard focus was lost`);
        if (scenario.id === 'forced-colors') {
          assert(geometry.forcedColors, 'Forced colors were not active');
          assert.equal(geometry.customColorAdjustment, 'auto');
        }
        if (scenario.language) assert.equal(geometry.direction, 'rtl');
        if (scenario.zoom) assert.equal(zoom?.observed, 2);
        // Page capture avoids element clipping coordinates at real tab zoom.
        await (scenario.zoom ? page : modal).screenshot({
          path: join(output, `yt-settings-${scenario.id}.png`),
          animations: 'disabled',
        });
        observations.push({ id: scenario.id, geometry, browserZoom: zoom?.observed ?? null });
      } finally {
        if (zoom) await setBrowserZoom?.(zoom.previous, zoom.settings);
        if (scenario.language && previousLanguage !== undefined && previousModalLanguage) {
          await modal.locator('#tab-translation').click();
          await modal.locator('select[name="language"]').selectOption(previousLanguage);
          // The selected value may be "auto"; modal.lang is the resolved
          // language. Wait for the debounced rebuild before testing focus.
          await page.waitForFunction(
            (language) =>
              document.querySelector<HTMLElement>('#yt-chat-overlay-settings-backdrop')?.lang ===
              language,
            previousModalLanguage
          );
          await modal.locator('#tab-comments').click();
          if ((await disclosure.getAttribute('open')) === null)
            await disclosure.locator('summary').click();
          assert.equal(
            await disclosure.getAttribute('open'),
            '',
            'restored language disclosure stayed closed'
          );
        }
      }
    }
  } finally {
    if (previousViewport) await page.setViewportSize(previousViewport);
    await page.emulateMedia({
      colorScheme: 'dark',
      forcedColors: 'none',
      reducedMotion: 'no-preference',
    });
    await modal.locator('#tab-comments').click();
  }
  await modal.locator('#tab-advanced').click();
  const motionOverride = modal.getByRole('checkbox', {
    name: 'Always animate scrolling comments',
    exact: true,
  });
  const previousOverride = await motionOverride.isChecked();
  await motionOverride.focus();
  await page.keyboard.press('Space');
  assert.equal(await motionOverride.isChecked(), !previousOverride);
  await page.keyboard.press('Space');
  assert.equal(await motionOverride.isChecked(), previousOverride);
  assert(
    (await modal.locator('.yt-chat-overlay-settings-autosave-hint').textContent())?.includes(
      'saving starts when you close settings'
    )
  );
  await modal.locator('#tab-comments').click();
  return {
    fontGroups: true,
    customFontKeyboard: true,
    previewFamily,
    motionOverridePreserved: previousOverride,
    appearance: observations,
    browserZoom: setBrowserZoom ? 'verified-200-percent' : 'not-run-artifact-only',
  };
}

async function readPrimarySettingsGeometry(modal: Locator) {
  return modal.evaluate((element) => {
    const pane = element.querySelector('#pane-comments');
    const stage = pane?.querySelector('.yt-chat-overlay-settings-font-preview-stage');
    const text = pane?.querySelector('.yt-chat-overlay-settings-font-preview-text');
    const pause = pane?.querySelector<HTMLButtonElement>('#yt-chat-overlay-pause-button');
    const enabled = pane?.querySelector<HTMLElement>('.yt-chat-overlay-settings-enabled');
    const requiredControls = [
      'input[name="enabled"]',
      'select[name="danmakuMode"]',
      'input[name="fontSize"]',
      'input[name="speedPxPerSec"]',
      'input[name="opacity-slider"]',
      'input[name="opacity"]',
    ].map((selector) => pane?.querySelector(selector));
    if (
      !(pane instanceof HTMLElement) ||
      !(stage instanceof HTMLElement) ||
      !(text instanceof HTMLElement) ||
      !(pause instanceof HTMLButtonElement) ||
      !(enabled instanceof HTMLElement) ||
      requiredControls.some((control) => !control)
    ) {
      throw new Error('Primary settings preview DOM is incomplete');
    }
    const modalRect = element.getBoundingClientRect();
    const paneRect = pane.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const textRect = text.getBoundingClientRect();
    const pauseRect = pause.getBoundingClientRect();
    const enabledRect = enabled.getBoundingClientRect();
    const containsVertically = (outer: DOMRect, inner: DOMRect) =>
      inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
    const paneStyle = getComputedStyle(pane);
    return {
      controlsVisible: requiredControls.every(
        (control) =>
          control != null && containsVertically(paneRect, control.getBoundingClientRect())
      ),
      maskImage: paneStyle.maskImage,
      modalHeight: modalRect.height,
      modalWidth: modalRect.width,
      opacity: getComputedStyle(text).opacity,
      horizontalOverflow:
        element.scrollWidth > element.clientWidth + 1 || pane.scrollWidth > pane.clientWidth + 1,
      paneScrollTop: pane.scrollTop,
      pauseVisible: containsVertically(paneRect, pauseRect),
      pauseTarget: pauseRect.width >= 44 && pauseRect.height >= 44,
      pauseBesideEnabled: Math.abs(pauseRect.top - enabledRect.top) <= 1,
      sampleInsidePane: containsVertically(paneRect, textRect),
      sampleInsideStage: containsVertically(stageRect, textRect),
      webkitMaskImage: paneStyle.getPropertyValue('-webkit-mask-image'),
    };
  });
}

async function configureThroughSettingsUi(
  page: Page,
  installed: boolean,
  output: string,
  inspectRenderer: boolean,
  setBrowserZoom?: SetBrowserZoom
) {
  const button = page.locator('#yt-chat-overlay-settings-button');
  await button.waitFor({ state: 'visible', timeout: 15_000 });
  await button.focus();
  await page.keyboard.press('Enter');

  const modal = page.locator('#yt-chat-overlay-settings-backdrop');
  await modal.waitFor({ state: 'visible', timeout: 5_000 });
  assert.equal(await modal.getAttribute('aria-modal'), 'true');
  await modal.evaluate(async (element) => {
    await Promise.all(
      element.getAnimations().map((animation) => animation.finished.catch(() => {}))
    );
  });
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    'tab-comments',
    'The keyboard-opened dialog did not focus the active tab'
  );
  const defaultPreviewState = await readPrimarySettingsGeometry(modal);
  await writeFile(
    join(output, 'yt-settings-default-geometry.json'),
    JSON.stringify(defaultPreviewState, null, 2)
  );
  await modal.screenshot({ path: join(output, 'yt-settings-basic.png'), animations: 'disabled' });
  assert(
    defaultPreviewState.modalWidth >= 399 && defaultPreviewState.modalWidth <= 401,
    `Unexpected compact settings width: ${defaultPreviewState.modalWidth}`
  );
  assert(
    defaultPreviewState.modalHeight >= 570 && defaultPreviewState.modalHeight <= 592,
    `Unexpected compact settings height: ${defaultPreviewState.modalHeight}`
  );
  assert.equal(defaultPreviewState.maskImage, 'none');
  assert.equal(defaultPreviewState.webkitMaskImage, 'none');
  assert.equal(defaultPreviewState.opacity, '1');
  assert.equal(defaultPreviewState.paneScrollTop, 0);
  assert.equal(defaultPreviewState.horizontalOverflow, false);
  assert(defaultPreviewState.controlsVisible, 'A primary settings control starts clipped');
  assert(defaultPreviewState.pauseVisible, 'Session pause starts clipped');
  assert(defaultPreviewState.pauseTarget, 'Session pause target is below 44 px');
  assert(defaultPreviewState.pauseBesideEnabled, 'Session pause is not beside Enabled');
  assert(defaultPreviewState.sampleInsidePane, 'The default opacity sample starts clipped');
  assert(defaultPreviewState.sampleInsideStage, 'The default sample overflows its preview stage');

  await page.setViewportSize({ width: 401, height: 592 });
  const compactPreviewState = await readPrimarySettingsGeometry(modal);
  assert.equal(compactPreviewState.paneScrollTop, 0);
  assert.equal(compactPreviewState.horizontalOverflow, false);
  assert(compactPreviewState.controlsVisible, 'Compact primary settings start clipped');
  assert(compactPreviewState.pauseVisible, 'Compact session pause starts clipped');
  assert(compactPreviewState.pauseTarget, 'Compact session pause target is below 44 px');
  assert(compactPreviewState.pauseBesideEnabled, 'Compact session pause is not beside Enabled');
  assert(compactPreviewState.sampleInsidePane, 'Compact opacity sample starts clipped');
  assert(compactPreviewState.sampleInsideStage, 'Compact sample overflows its preview stage');
  await page.setViewportSize({ width: 1280, height: 720 });

  const disclosure = modal.locator('.yt-chat-overlay-settings-disclosure');
  assert.equal(await disclosure.getAttribute('open'), null, 'Fine tuning must start collapsed');
  assert.equal(
    await modal.locator('details input[name="fontSize"]').count(),
    0,
    'Font size must remain in the primary settings area'
  );
  const disclosureSummary = disclosure.locator('summary');
  for (const selector of [
    'input[name="enabled"]',
    '#yt-chat-overlay-pause-button',
    'select[name="danmakuMode"]',
    'input[name="fontSize"]',
    'input[name="speedPxPerSec"]',
    'input[name="opacity-slider"]',
    'input[name="opacity"]',
    '.yt-chat-overlay-settings-disclosure > summary',
  ]) {
    await page.keyboard.press('Tab');
    assert(
      await page.evaluate((expected) => document.activeElement?.matches(expected), selector),
      `Keyboard order did not reach ${selector}`
    );
  }
  await page.keyboard.press('Enter');
  assert.equal(await disclosure.getAttribute('open'), '', 'Fine tuning did not open from keyboard');
  await assertForcedColorsDisclosure(page, disclosureSummary);
  const interactionState = await verifyFontGroupsAndPreferences(
    page,
    modal,
    output,
    setBrowserZoom
  );

  await modal.locator('select[name="danmakuMode"]').selectOption('scroll');
  const fontSize = modal.locator('input[name="fontSize"]');
  await fontSize.fill('36');
  await fontSize.blur();
  const opacity = modal.locator('input[name="opacity"]');
  await opacity.fill('65');
  await opacity.blur();
  const safeTop = modal.locator('input[name="safeTop"]');
  await safeTop.fill('20');
  await safeTop.blur();
  const safeBottom = modal.locator('input[name="safeBottom"]');
  await safeBottom.fill('10');
  await safeBottom.blur();
  const topBottomDuration = modal.locator('input[name="topBottomDurationMs"]');
  await topBottomDuration.fill('30000');
  await topBottomDuration.blur();
  if (installed) {
    const minimumDuration = modal.locator('input[name="scrollDurationMinMs"]');
    await minimumDuration.fill('15000');
    await minimumDuration.blur();
  }

  await modal.locator('#tab-colors').click();
  const outlineEnabled = modal.locator('input[name="outline-enabled"]');
  if (!(await outlineEnabled.isChecked())) await outlineEnabled.check();
  const outlineWidth = modal.locator('input[name="outline-widthPx"]');
  await outlineWidth.fill('3');
  await outlineWidth.blur();
  const outlineOpacity = modal.locator('input[name="outline-opacity"]');
  await outlineOpacity.fill('60');
  await outlineOpacity.blur();

  await modal.locator('#tab-comments').click();
  const previewState = await modal
    .locator('.yt-chat-overlay-settings-font-preview')
    .evaluate((element) => {
      const stage = element.querySelector('.yt-chat-overlay-settings-font-preview-stage');
      const text = element.querySelector('.yt-chat-overlay-settings-font-preview-text');
      const top = element.querySelector('[data-preview-zone="top"]');
      const bottom = element.querySelector('[data-preview-zone="bottom"]');
      if (
        !(stage instanceof HTMLElement) ||
        !(text instanceof HTMLElement) ||
        !(top instanceof HTMLElement) ||
        !(bottom instanceof HTMLElement)
      ) {
        throw new Error('Settings preview DOM is incomplete');
      }
      const stageHeight = stage.getBoundingClientRect().height;
      return {
        availableBottom: bottom.getBoundingClientRect().top,
        availableTop: top.getBoundingClientRect().bottom,
        bottomFraction: bottom.getBoundingClientRect().height / stageHeight,
        message: text.textContent?.trim() ?? '',
        metrics: element.querySelector('[data-preview-metrics]')?.textContent ?? '',
        opacity: text.style.opacity,
        stroke: text.style.getPropertyValue('-webkit-text-stroke'),
        textBottom: text.getBoundingClientRect().bottom,
        textTop: text.getBoundingClientRect().top,
        topFraction: top.getBoundingClientRect().height / stageHeight,
      };
    });
  assert(previewState.message.length > 0, 'The fixed preview message is missing');
  assert(previewState.metrics.includes('65%'), 'Preview does not report normalized opacity');
  assert(previewState.metrics.includes('3px / 60%'), 'Preview does not report outline state');
  assert.equal(previewState.opacity, '0.65');
  assert.equal(previewState.stroke, '2.55px rgba(0, 0, 0, 0.6)');
  assert(
    previewState.textTop >= previewState.availableTop - 1,
    'Preview text overlaps the top safe zone'
  );
  assert(
    previewState.textBottom <= previewState.availableBottom + 1,
    'Preview text overlaps the bottom safe zone'
  );
  assert(Math.abs(previewState.topFraction - 0.2) < 0.02, 'Top safe-zone mask is inaccurate');
  assert(Math.abs(previewState.bottomFraction - 0.1) < 0.02, 'Bottom safe-zone mask is inaccurate');
  await modal.locator('.yt-chat-overlay-settings-font-preview').scrollIntoViewIfNeeded();
  await modal.screenshot({ path: join(output, 'yt-settings-preview.png'), animations: 'disabled' });

  await modal.locator('#tab-translation').click();
  await modal.locator('select[name="language"]').selectOption('es');
  await page.waitForFunction(() => {
    const dialog = document.querySelector('#yt-chat-overlay-settings-backdrop');
    const language = dialog?.querySelector<HTMLSelectElement>('select[name="language"]');
    return dialog?.getAttribute('lang') === 'es' && language?.value === 'es';
  });
  await modal.locator('#tab-comments').click();
  const localizedFontSize = modal.locator('input[name="fontSize"]');
  await localizedFontSize.fill('50');
  await localizedFontSize.blur();
  const localizedText = modal.locator('.yt-chat-overlay-settings-font-preview-text');
  await page.waitForFunction(() => {
    const text = document.querySelector('.yt-chat-overlay-settings-font-preview-text');
    return (
      text?.textContent === 'Mensaje de chat de ejemplo' &&
      getComputedStyle(text).fontSize === '50px'
    );
  });
  await localizedText.scrollIntoViewIfNeeded();
  const localizedPreviewState = await modal.locator('#pane-comments').evaluate((pane) => {
    const stage = pane.querySelector('.yt-chat-overlay-settings-font-preview-stage');
    const text = pane.querySelector('.yt-chat-overlay-settings-font-preview-text');
    if (!(stage instanceof HTMLElement) || !(text instanceof HTMLElement)) {
      throw new Error('Localized settings preview DOM is incomplete');
    }
    const paneRect = pane.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const textRect = text.getBoundingClientRect();
    return {
      fontSize: getComputedStyle(text).fontSize,
      maskImage: getComputedStyle(pane).maskImage,
      message: text.textContent,
      paneCanScroll: pane.scrollHeight > pane.clientHeight + 1,
      paneScrollTop: pane.scrollTop,
      sampleInsidePane: textRect.top >= paneRect.top - 1 && textRect.bottom <= paneRect.bottom + 1,
      sampleInsideStage:
        textRect.top >= stageRect.top - 1 && textRect.bottom <= stageRect.bottom + 1,
    };
  });
  assert.equal(localizedPreviewState.fontSize, '50px');
  assert.equal(localizedPreviewState.maskImage, 'none');
  assert.equal(localizedPreviewState.message, 'Mensaje de chat de ejemplo');
  assert(localizedPreviewState.paneCanScroll, 'Large localized settings cannot scroll');
  assert(
    localizedPreviewState.paneScrollTop > 0,
    'Localized preview was not reachable by scrolling'
  );
  assert(
    localizedPreviewState.sampleInsidePane,
    'Localized preview text remains clipped after scrolling'
  );
  assert(localizedPreviewState.sampleInsideStage, 'Localized preview text overflows its stage');

  await localizedFontSize.fill('36');
  await localizedFontSize.blur();
  await modal.locator('#tab-translation').click();
  await modal.locator('select[name="language"]').selectOption('auto');
  await page.waitForFunction(
    () => document.querySelector<HTMLSelectElement>('select[name="language"]')?.value === 'auto'
  );

  const capability = modal.locator('.yt-chat-overlay-settings-capability');
  assert.match((await capability.getAttribute('data-supported')) ?? '', /^(?:true|false)$/u);
  assert.equal(await capability.getAttribute('role'), 'note');
  assert((await capability.textContent())?.trim(), 'Translation capability status is empty');
  assert.equal(await modal.locator('input[name="translationEnabled"]').count(), 1);
  assert.equal(
    await modal.locator('select[name="translationService"] option[value="off"]').count(),
    1,
    'Translation off option is missing'
  );

  await modal.locator('#tab-advanced').click();
  const depthLayers = modal.locator('input[name="depthLayersEnabled"]');
  if (await depthLayers.isChecked()) await depthLayers.uncheck();
  if (installed || inspectRenderer) await modal.locator('input[name="showDebugOverlay"]').check();
  await modal.locator('select[name="logLevel"]').selectOption('debug');
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden', timeout: 5_000 });

  if (!installed) {
    await page.waitForFunction(() => {
      const handle = window.__ytChatOverlay;
      const settings = handle?.getSettings?.();
      return (
        settings?.fontSize === 36 &&
        settings?.opacity === 0.65 &&
        settings?.safeTop === 0.2 &&
        settings?.safeBottom === 0.1 &&
        settings?.outline?.enabled === true &&
        settings?.outline?.widthPx === 3 &&
        settings?.outline?.opacity === 0.6 &&
        settings?.danmakuMode === 'scroll' &&
        settings?.depthLayersEnabled === false &&
        settings?.topBottomDurationMs === 30_000
      );
    });
  }
  return { defaultPreviewState, compactPreviewState, localizedPreviewState, interactionState };
}

export function emptyPaidCardSession(): boolean {
  const lines = Array.from(
    document.querySelectorAll('#yt-chat-overlay-debug > div'),
    (element) => element.textContent ?? ''
  );
  return Boolean(
    window.__ytChatOverlay?.getSettings().enabled &&
    document.querySelector('#yt-live-chat-overlay canvas') &&
    !document.querySelector('#yt-live-chat-overlay .yt-live-chat-overlay-live-region > p') &&
    /^(?:Rcvd: 0 \| Alloc: 0 \| Shown≥0 \| Uncertain: 0|Rcvd: 0 \| Rndr: 0)$/u.test(
      lines[0] ?? ''
    ) &&
    lines.some((line) => line.startsWith('Queue: 0 |')) &&
    lines.some((line) => line.startsWith('Active: 0 |'))
  );
}

export function readPaidCardInk(before: number) {
  const element = document.querySelector('#yt-live-chat-overlay canvas');
  const probe = window.__ytAcceptancePaidCardProbe;
  if (!(element instanceof HTMLCanvasElement) || !probe || probe.cachedBitmapDraws <= before)
    return null;
  const context = element.getContext('2d');
  if (!context) return null;
  const candidates = probe.rects.filter((rect) => {
    const x = Math.floor((rect.left + rect.right) / 2);
    const y = Math.floor(rect.top) + 2;
    if (x < 0 || x >= element.width || y < 0 || y >= element.height) return false;
    const [red, green, blue, alpha] = context.getImageData(x, y, 1, 1).data;
    return (alpha ?? 0) >= 128 && (blue ?? 0) > (green ?? 0) + 10 && (blue ?? 0) > (red ?? 0) + 10;
  });
  const rect = candidates[0];
  if (candidates.length !== 1 || !rect) return null;
  const startX = Math.min(element.width, Math.ceil(rect.right) + 1);
  const startY = Math.max(0, Math.floor(rect.top));
  const endY = Math.min(element.height, Math.ceil(rect.bottom));
  if (startX >= element.width || startY >= endY) return null;
  const pixels = context.getImageData(startX, startY, element.width - startX, endY - startY).data;
  let outsideAlphaPixels = 0;
  for (let i = 3; i < pixels.length; i += 4) if ((pixels[i] ?? 0) > 8) outsideAlphaPixels++;
  return { cachedBitmapDraws: probe.cachedBitmapDraws - before, outsideAlphaPixels, rect };
}

async function verifyIsolatedPaidCardInk(page: Page, output: string) {
  const previousSettings = await page.evaluate(() => {
    const settings = window.__ytChatOverlay?.getSettings?.();
    if (!settings) throw new Error('Runtime settings are unavailable');
    return {
      danmakuMode: settings.danmakuMode,
      showAuthor: settings.showAuthor,
      showSuperChatAmount: settings.showSuperChatAmount,
    };
  });
  // A same-watch restart carries pending messages, including replay after a visual
  // settings change. Retire the old session before changing either fixture's layout.
  const startEmptySession = async (settings: typeof previousSettings) => {
    await page.evaluate(() => {
      const app = window.__ytChatOverlay;
      if (!app?.getSettings().enabled) throw new Error('Expected an active overlay');
      app.applySettings({ enabled: false });
    });
    await page
      .locator('#yt-live-chat-overlay canvas')
      .waitFor({ state: 'detached', timeout: 5_000 });
    await Promise.all([
      page.waitForEvent('console', {
        predicate: (message) =>
          message.type() === 'info' &&
          message.text().includes('[RuntimeManager] runtime.session.started'),
        timeout: 15_000,
      }),
      page.evaluate((layout) => {
        const app = window.__ytChatOverlay;
        if (!app || app.getSettings().enabled) throw new Error('Overlay did not retire');
        app.applySettings({ ...layout, enabled: true });
      }, settings),
    ]);
    await page.waitForFunction(emptyPaidCardSession, undefined, { timeout: 10_000 });
    const actual = await page.evaluate(() => {
      const current = window.__ytChatOverlay?.getSettings();
      return {
        danmakuMode: current?.danmakuMode,
        showAuthor: current?.showAuthor,
        showSuperChatAmount: current?.showSuperChatAmount,
      };
    });
    assert.deepEqual(actual, settings, 'Unexpected isolated fixture settings');
  };
  await startEmptySession({
    danmakuMode: 'top',
    showAuthor: { ...previousSettings.showAuthor, superChat: false },
    showSuperChatAmount: false,
  });
  await page.evaluate(() => {
    if (window.__ytAcceptancePaidCardProbe) window.__ytAcceptancePaidCardProbe.rects.length = 0;
  });
  const paused = page.locator('#yt-live-chat-overlay').getByText('Paused', { exact: true });
  if (await paused.isVisible()) await page.keyboard.press('Control+Space');
  const previousDraws = await page.evaluate(
    () => window.__ytAcceptancePaidCardProbe?.cachedBitmapDraws ?? 0
  );
  const index = CHAT_ACTIONS.findIndex(
    (action) => action.addChatItemAction?.item?.liveChatPaidMessageRenderer
  );
  assert(index >= 0, 'Super Chat fixture is unavailable');
  await page.evaluate(async (messageIndex) => {
    const response = await fetch(
      `https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=windows-acceptance&message=${messageIndex}&ink-probe=1`
    );
    if (!response.ok) throw new Error('Isolated Super Chat request failed');
    await response.json();
  }, index);
  await page.waitForFunction(() =>
    /^(?:Rcvd: 1 \| Alloc: 1 \| Shown≥\d+ \| Uncertain: \d+|Rcvd: 1 \| Rndr: 1)$/u.test(
      document.querySelector('#yt-chat-overlay-debug > div')?.textContent ?? ''
    )
  );
  const resultHandle = await page.waitForFunction(readPaidCardInk, previousDraws, {
    timeout: 10_000,
  });
  const result = await resultHandle.jsonValue();
  await resultHandle.dispose();
  assert(result, 'Isolated outlined Super Chat probe returned no result');
  assert.equal(result.outsideAlphaPixels, 0, 'Isolated outlined Super Chat ink escaped the card');
  const accessibleMessageId = `${CHAT_ACTIONS[index]?.addChatItemAction.item.liveChatPaidMessageRenderer?.id}-isolated-ink`;
  await page.waitForFunction(
    (messageId) => {
      const messages = document.querySelectorAll(
        '#yt-live-chat-overlay .yt-live-chat-overlay-live-region > p'
      );
      return messages.length === 1 && messages[0]?.getAttribute('data-message-id') === messageId;
    },
    accessibleMessageId,
    { timeout: 10_000 }
  );
  await page.locator('#yt-live-chat-overlay canvas').screenshot({
    path: join(output, 'yt-paid-card-ink.png'),
    animations: 'disabled',
  });
  await startEmptySession(previousSettings);
  return { ...result, accessibleMessageId };
}

async function verifySustainedViewingLifecycle(
  page: Page,
  expectedRenderer: string,
  diagnostic: LifecycleDiagnostic | null
) {
  const initialIds = [
    'windows-sustained-low-1',
    'windows-sustained-low-2',
    ...Array.from({ length: 8 }, (_, index) => `windows-sustained-burst-${index + 1}`),
  ];
  const pausedIds = ['windows-sustained-paused-1', 'windows-sustained-paused-2'];
  const foregroundIds = [...initialIds, ...pausedIds, 'windows-sustained-visible'];
  const readIds = () =>
    page
      .locator('#yt-live-chat-overlay .yt-live-chat-overlay-live-region > p')
      .evaluateAll((elements) => elements.map((element) => element.dataset.messageId));
  const requestPhase = async (phase: string) => {
    if (diagnostic) diagnostic.activePhase = phase;
    const expectedCounts = {
      'low-1': 1,
      'low-2': 1,
      burst: 8,
      paused: 2,
      hidden: 1,
      visible: 1,
      'second-video': 1,
    };
    const expectedCount = expectedCounts[phase as keyof typeof expectedCounts];
    assert(Number.isSafeInteger(expectedCount), `Unexpected sustained-viewing phase: ${phase}`);
    // Register before the page fetch: the userscript logs from its own realm,
    // so a page-world console wrapper cannot count its interceptor batches.
    let resolveReceived: (message: ConsoleMessage | null) => void = () => {};
    const received = new Promise<ConsoleMessage | null>((resolve) => {
      resolveReceived = resolve;
    });
    const onConsole = (message: ConsoleMessage) => {
      if (
        message.type() === 'debug' &&
        message.text().includes('[FetchInterceptor]') &&
        message.text().includes('chat.interceptor.messages-received')
      ) {
        resolveReceived(message);
      }
    };
    page.on('console', onConsole);
    const timeout = setTimeout(() => resolveReceived(null), 15_000);
    try {
      await page.evaluate(async (name) => {
        const response = await fetch(
          `https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=windows-acceptance&sustained-phase=${name}`
        );
        await response.json();
      }, phase);
      const message = await received;
      assert(message, `No product interceptor event for sustained-viewing phase ${phase}`);
      const observed = await summarizeInterceptorConsoleMessage(
        message,
        phase,
        diagnostic?.managerId ?? ''
      );
      assert.equal(observed?.event, 'chat.interceptor.messages-received');
      assert.equal(
        observed.count,
        expectedCount,
        `Unexpected intercepted message count for sustained-viewing phase ${phase}`
      );
    } finally {
      clearTimeout(timeout);
      page.off('console', onConsole);
      resolveReceived(null);
    }
  };
  const waitForExactIds = async (expected: (string | undefined)[]) => {
    await page.waitForFunction(
      (ids) => {
        const actual = Array.from(
          document.querySelectorAll<HTMLElement>(
            '#yt-live-chat-overlay .yt-live-chat-overlay-live-region > p'
          ),
          (element) => element.dataset.messageId
        );
        return (
          actual.length === ids.length &&
          new Set(actual).size === ids.length &&
          JSON.stringify(actual.toSorted()) === JSON.stringify(ids.toSorted())
        );
      },
      expected,
      { timeout: 15_000 }
    );
  };
  const waitForWorkerIngress = async (workerIndex: number, expected: string[]) => {
    await page.waitForFunction(
      ({ index, ids }) => {
        const actual = window.__ytAcceptanceWorkers?.[index]?.addedMessageIds?.flat() ?? [];
        return JSON.stringify(actual) === JSON.stringify(ids);
      },
      { index: workerIndex, ids: expected },
      { timeout: 15_000 }
    );
  };
  const readDebugCounts = async (received: number, dropped: number) => {
    const handle = await page.waitForFunction(
      (expected) => {
        const lines = Array.from(
          document.querySelectorAll('#yt-chat-overlay-debug > div'),
          (element) => element.textContent ?? ''
        );
        const counters =
          /^(?:Rcvd: (\d+) \| Alloc: (\d+) \| Shown≥(\d+) \| Uncertain: (\d+)|Rcvd: (\d+) \| Rndr: (\d+))$/u.exec(
            lines[0] ?? ''
          );
        const drops = /^Drop: (\d+) /u.exec(lines[1] ?? '');
        if (!counters || !drops) return null;
        const counts = {
          received: Number(counters[1] ?? counters[5]),
          rendered: Number(counters[2] ?? counters[6]),
          shownLowerBound: counters[3] === undefined ? null : Number(counters[3]),
          presentationUncertain: counters[4] === undefined ? null : Number(counters[4]),
          dropped: Number(drops[1]),
        };
        return counts.received === expected.received && counts.dropped === expected.dropped
          ? counts
          : null;
      },
      { received, dropped },
      { timeout: 15_000 }
    );
    const counts = await handle.jsonValue();
    await handle.dispose();
    return counts;
  };

  const baselineIds = await readIds();
  assert.equal(
    new Set(baselineIds).size,
    baselineIds.length,
    'Accessible baseline has duplicate IDs'
  );
  let initialWorkerIndex = null;
  if (expectedRenderer === 'worker') {
    const readyWorker = await page.waitForFunction(
      () => {
        const workers = window.__ytAcceptanceWorkers ?? [];
        const index = workers.length - 1;
        return workers[index]?.ready === true ? { index } : null;
      },
      undefined,
      { timeout: 15_000 }
    );
    initialWorkerIndex = (await readyWorker.jsonValue())?.index ?? null;
    await readyWorker.dispose();
  }

  await requestPhase('low-1');
  if (initialWorkerIndex !== null) {
    await waitForWorkerIngress(initialWorkerIndex, initialIds.slice(0, 1));
  }
  await waitForExactIds([...baselineIds, ...initialIds.slice(0, 1)]);
  await page.waitForTimeout(600);
  await requestPhase('low-2');
  if (initialWorkerIndex !== null) {
    await waitForWorkerIngress(initialWorkerIndex, initialIds.slice(0, 2));
  }
  await waitForExactIds([...baselineIds, ...initialIds.slice(0, 2)]);
  await requestPhase('burst');
  if (initialWorkerIndex !== null) await waitForWorkerIngress(initialWorkerIndex, initialIds);
  await waitForExactIds([...baselineIds, ...initialIds]);

  const beforePause = await readDebugCounts(baselineIds.length + initialIds.length, 0);
  assert(beforePause, 'Pause baseline counters are unavailable');
  await page.evaluate(() => window.__ytAcceptanceSetPlaybackState?.(12, true));
  await requestPhase('paused');
  if (initialWorkerIndex !== null) await waitForWorkerIngress(initialWorkerIndex, initialIds);
  await waitForExactIds([...baselineIds, ...initialIds]);

  await page.evaluate(() => {
    const video = document.querySelector('video');
    if (!video) throw new Error('Acceptance video is missing');
    video.currentTime = 30;
    video.dispatchEvent(new Event('seeked'));
  });
  await waitForExactIds([...baselineIds, ...initialIds]);
  await page.evaluate(() => window.__ytAcceptanceSetPlaybackState?.(30, false));
  if (initialWorkerIndex !== null) {
    await waitForWorkerIngress(initialWorkerIndex, [...initialIds, ...pausedIds]);
  }
  await waitForExactIds([...baselineIds, ...initialIds, ...pausedIds]);
  await page.waitForFunction(({ received, dropped }) => {
    const lines = Array.from(
      document.querySelectorAll('#yt-chat-overlay-debug > div'),
      (element) => element.textContent ?? ''
    );
    return (
      lines[0]?.startsWith(`Rcvd: ${received + 2} |`) &&
      lines[1]?.startsWith(`Drop: ${dropped + 2} `)
    );
  }, beforePause);

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await requestPhase('hidden');
  if (initialWorkerIndex !== null) {
    await waitForWorkerIngress(initialWorkerIndex, [...initialIds, ...pausedIds]);
  }
  await waitForExactIds([...baselineIds, ...initialIds, ...pausedIds]);
  const afterHidden = await readDebugCounts(beforePause.received + 2, beforePause.dropped + 2);
  assert(afterHidden, 'Hidden phase counters are unavailable');
  assert.equal(afterHidden.received, beforePause.received + 2);
  assert.equal(afterHidden.dropped, beforePause.dropped + 2);
  const hiddenMessageSuppressed = !(await readIds()).includes('windows-sustained-hidden');
  assert(hiddenMessageSuppressed, 'A hidden-only message reached the renderer');
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
  });
  await requestPhase('visible');
  if (initialWorkerIndex !== null) {
    await waitForWorkerIngress(initialWorkerIndex, foregroundIds);
  }
  await waitForExactIds([...baselineIds, ...foregroundIds]);
  const firstSessionAccessibleIds = await readIds();

  const oldWorkerCount = await page.evaluate(() => window.__ytAcceptanceWorkers?.length ?? 0);
  await page.evaluate(() => {
    const canvas = document.querySelector('#yt-live-chat-overlay canvas');
    if (!canvas) throw new Error('Acceptance canvas is missing before SPA navigation');
    window.__ytAcceptanceOldCanvas = canvas;
    const data = window.ytInitialData as
      | { currentVideoEndpoint: { watchEndpoint: { videoId: string } } }
      | undefined;
    if (!data) throw new Error('Fixture video data is unavailable');
    data.currentVideoEndpoint.watchEndpoint.videoId = 'windows-sustained-second';
    history.pushState({}, '', '/watch?v=windows-sustained-second');
    window.dispatchEvent(new Event('yt-navigate-finish'));
  });
  await page.waitForFunction(
    () => {
      const oldCanvas = window.__ytAcceptanceOldCanvas;
      const currentCanvas = document.querySelector('#yt-live-chat-overlay canvas');
      return oldCanvas && !oldCanvas.isConnected && currentCanvas && currentCanvas !== oldCanvas;
    },
    undefined,
    { timeout: 15_000 }
  );

  if (expectedRenderer === 'worker') {
    await page.waitForFunction(
      (previousCount) => {
        const workers = window.__ytAcceptanceWorkers ?? [];
        const oldWorker = workers[previousCount - 1];
        const replacement = workers[previousCount];
        return (
          (oldWorker?.acknowledgements ?? 0) >= 1 &&
          oldWorker?.terminated === true &&
          replacement?.ready === true
        );
      },
      oldWorkerCount,
      { timeout: 15_000 }
    );
  }

  await requestPhase('second-video');
  if (expectedRenderer === 'worker') {
    await waitForWorkerIngress(oldWorkerCount, ['windows-sustained-second-video']);
  }
  await waitForExactIds(['windows-sustained-second-video']);

  const finalCounts = await readDebugCounts(1, 0);
  assert(finalCounts, 'Second session counters are unavailable');
  assert.equal(finalCounts.received, 1);
  assert.equal(finalCounts.dropped, 0);
  return {
    firstSessionAccessibleIds,
    firstSessionIngressIds: foregroundIds,
    hiddenMessageSuppressed,
    oldCanvasDetached: await page.evaluate(() => !window.__ytAcceptanceOldCanvas?.isConnected),
    renderer: expectedRenderer,
    secondSessionIds: await readIds(),
    videoPauseDropDelta: 2,
  };
}

type FocusedScenario =
  | 'locale-domains'
  | 'settings-opacity'
  | 'settings-persistence'
  | 'reload-feedback'
  | 'translation-runtime'
  | 'viewing-experience'
  | 'japanese-ime';

async function hasScenarioSelector(root: string, scenario: FocusedScenario): Promise<boolean> {
  const path = join(root, 'validation/windows/inputs', `${scenario}.json`);
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  assert.deepEqual(
    JSON.parse(contents),
    { scenario },
    `${scenario} selector does not match its file`
  );
  return true;
}

export async function readFocusedScenario(root: string): Promise<FocusedScenario | null> {
  const localeDomains = await hasScenarioSelector(root, 'locale-domains');
  const opacity = await hasScenarioSelector(root, 'settings-opacity');
  const settings = await hasScenarioSelector(root, 'settings-persistence');
  const reload = await hasScenarioSelector(root, 'reload-feedback');
  const translation = await hasScenarioSelector(root, 'translation-runtime');
  const viewing = await hasScenarioSelector(root, 'viewing-experience');
  const japaneseIme = await hasScenarioSelector(root, 'japanese-ime');
  assert(
    Number(localeDomains) +
      Number(opacity) +
      Number(settings) +
      Number(reload) +
      Number(translation) +
      Number(viewing) +
      Number(japaneseIme) <=
      1,
    'Focused Windows scenario selectors are mutually exclusive'
  );
  if (localeDomains) return 'locale-domains';
  if (opacity) return 'settings-opacity';
  if (settings) return 'settings-persistence';
  if (reload) return 'reload-feedback';
  if (translation) return 'translation-runtime';
  if (viewing) return 'viewing-experience';
  if (japaneseIme) return 'japanese-ime';
  return null;
}

export async function run({
  browser,
  root,
  output,
  installedContext,
  installedExtensionId,
  expectedRenderer = 'main',
}: {
  browser: Browser;
  root: string;
  output: string;
  installedContext?: BrowserContext;
  installedExtensionId?: string;
  expectedRenderer?: string;
}) {
  assert(
    browser && typeof browser.newContext === 'function',
    'A launched Playwright browser is required'
  );
  assert.equal(typeof root, 'string', 'root must be the extracted bundle directory');
  assert.equal(typeof output, 'string', 'output must be an artifact directory');

  const [userscript, previewHtml, gmMocks] = await Promise.all([
    readFile(join(root, USERSCRIPT_PATH), 'utf8'),
    readFile(join(root, PREVIEW_PATH), 'utf8'),
    readFile(join(root, GM_MOCKS_PATH), 'utf8'),
  ]);
  assert.match(userscript, /==UserScript==/u, 'Production userscript metadata is missing');
  const selectedScenario = await readFocusedScenario(root);
  if (selectedScenario === 'settings-opacity') {
    await mkdir(output, { recursive: true });
    return runOpacityDomains({
      browser,
      root,
      output,
      userscript,
      watchHtml: createMockWatchHtml(previewHtml),
      installedContext,
      installedExtensionId,
    });
  }
  if (selectedScenario !== null) {
    assert(!installedContext, 'Focused fixtures use the production userscript');
    await mkdir(output, { recursive: true });
    if (selectedScenario === 'locale-domains') {
      return runLocaleDomainsFixture({
        browser,
        root,
        output,
        userscript,
        watchHtml: createMockWatchHtml(previewHtml),
      });
    }
    if (selectedScenario === 'reload-feedback') {
      return runReloadFeedbackFixture({
        browser,
        root,
        output,
        userscript,
        gmMocks,
        watchHtml: createMockWatchHtml(previewHtml),
      });
    }
    if (selectedScenario === 'translation-runtime') {
      return runTranslationRuntimeFixture({
        browser,
        root,
        output,
        userscript,
        watchHtml: createMockWatchHtml(previewHtml),
      });
    }
    if (selectedScenario === 'viewing-experience' || selectedScenario === 'japanese-ime') {
      return runViewingExperienceFixture({
        browser,
        root,
        output,
        userscript,
        watchHtml: createMockWatchHtml(previewHtml),
        readPrimaryGeometry: readPrimarySettingsGeometry,
        japaneseIme: selectedScenario === 'japanese-ime',
      });
    }
    return runSettingsPersistenceFixture({
      browser,
      root,
      output,
      userscript,
      watchHtml: createMockWatchHtml(previewHtml),
    });
  }
  const installedEmoji = installedContext
    ? await readFile(join(root, 'dist-extension/icons/icon48.png'))
    : null;
  const mockWatchHtml = createMockWatchHtml(previewHtml);
  await mkdir(output, { recursive: true });

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  let chatApiRequests = 0;
  let explicitChatRequests = 0;
  let backgroundChatRequests = 0;
  let sustainedChatRequests = 0;
  const backgroundRequestTimes: number[] = [];
  let customEmojiAssetRequests = 0;
  let deliverInstalledFixture = false;
  let installedFixtureDelivered = false;
  let installedFixtureCursor = 0;
  let highActivityProbe: HighActivityProbe | null = null;
  const highActivityRequests = new Map<Request, PollSample>();
  const lifecycleDiagnostic: LifecycleDiagnostic | null = installedContext
    ? {
        activePhase: null,
        consoleEvents: [],
        debugMessagesObserved: 0,
        contexts: new Map(),
        cdp: null,
        setupErrorType: null,
        managerId: installedExtensionId,
      }
    : null;
  const context =
    installedContext ??
    (await browser.newContext({
      colorScheme: 'dark',
      locale: 'en-US',
      viewport: { width: 1280, height: 720 },
    }));

  let page: Page | undefined;
  try {
    page = await context.newPage();
    // Geometry assertions use a fixed CSS viewport, including native CDP contexts.
    await page.setViewportSize({ width: 1280, height: 720 });
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
      if (lifecycleDiagnostic) {
        if (message.type() === 'debug') {
          lifecycleDiagnostic.debugMessagesObserved = Math.min(
            32,
            lifecycleDiagnostic.debugMessagesObserved + 1
          );
        }
        if (message.text().includes('[FetchInterceptor]')) {
          lifecycleDiagnostic.consoleEvents.push(
            summarizeInterceptorConsoleMessage(
              message,
              lifecycleDiagnostic.activePhase,
              installedExtensionId ?? ''
            ).catch(() => null)
          );
          if (lifecycleDiagnostic.consoleEvents.length > 32)
            void lifecycleDiagnostic.consoleEvents.shift();
        }
      }
    });
    if (lifecycleDiagnostic && typeof context.newCDPSession === 'function') {
      try {
        const cdp = await context.newCDPSession(page);
        lifecycleDiagnostic.cdp = cdp;
        cdp.on('Runtime.executionContextCreated', ({ context: entry }) => {
          lifecycleDiagnostic.contexts.set(entry.id, entry);
          if (lifecycleDiagnostic.contexts.size > 16) {
            const oldest = lifecycleDiagnostic.contexts.keys().next().value;
            if (oldest !== undefined) lifecycleDiagnostic.contexts.delete(oldest);
          }
        });
        cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
          lifecycleDiagnostic.contexts.delete(executionContextId);
        });
        cdp.on('Runtime.executionContextsCleared', () => lifecycleDiagnostic.contexts.clear());
        await cdp.send('Runtime.enable');
      } catch (setupError) {
        lifecycleDiagnostic.setupErrorType =
          setupError instanceof Error ? setupError.name : 'Error';
        await lifecycleDiagnostic.cdp?.detach().catch(() => {});
        lifecycleDiagnostic.cdp = null;
      }
    }
    page.on('requestfinished', (request) => {
      const sample = highActivityRequests.get(request);
      if (sample) {
        sample.finishedAt = performance.now();
        highActivityRequests.delete(request);
      }
    });
    page.on('requestfailed', (request) => {
      const sample = highActivityRequests.get(request);
      if (sample) {
        sample.failed = request.failure()?.errorText ?? 'unknown';
        highActivityRequests.delete(request);
      }
    });

    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (
        installedContext &&
        url.protocol === 'chrome-extension:' &&
        url.hostname === installedExtensionId
      ) {
        await route.continue();
        return;
      }
      if (
        url.hostname === 'www.youtube.com' &&
        url.pathname.startsWith('/youtubei/v1/live_chat/get_live_chat')
      ) {
        chatApiRequests++;
        const sustainedActions = SUSTAINED_PHASE_ACTIONS.get(
          url.searchParams.get('sustained-phase') ?? ''
        );
        if (sustainedActions) {
          sustainedChatRequests++;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            json: chatResponse(sustainedActions),
          });
          return;
        }
        const messageIndex = Number(url.searchParams.get('message'));
        const action = CHAT_ACTIONS[messageIndex];
        if (url.searchParams.get('key') === 'windows-acceptance' && action) {
          explicitChatRequests++;
          const deliveredAction = url.searchParams.has('ink-probe')
            ? structuredClone(action)
            : action;
          if (url.searchParams.has('ink-probe')) {
            const paid = deliveredAction.addChatItemAction.item.liveChatPaidMessageRenderer;
            assert(paid, 'The isolated ink fixture must be a Super Chat');
            paid.id += '-isolated-ink';
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            json: chatResponse([deliveredAction]),
          });
        } else {
          backgroundChatRequests++;
          backgroundRequestTimes.push(performance.now());
          if (
            highActivityProbe &&
            route.request().method() === 'POST' &&
            highActivityProbe.samples.length < 9
          ) {
            const index = highActivityProbe.samples.length;
            const sample: PollSample = {
              startedAt: performance.now(),
              finishedAt: null,
              failed: null,
            };
            highActivityProbe.samples.push(sample);
            highActivityRequests.set(route.request(), sample);
            highActivityProbe.maxActive = Math.max(
              highActivityProbe.maxActive,
              highActivityRequests.size
            );
            const actions =
              index < 7
                ? Array.from({ length: 32 }, (_, message) =>
                    messageAction(
                      `windows-poll-floor-${index}-${message}`,
                      `Floor viewer ${index}-${message}`,
                      [{ text: `Sustained polling floor message ${index}-${message}` }]
                    )
                  )
                : [];
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              json: chatResponse(actions, 1000),
            });
            return;
          }
          const nextAction =
            deliverInstalledFixture && !installedFixtureDelivered
              ? CHAT_ACTIONS[installedFixtureCursor++]
              : undefined;
          const actions = nextAction ? [nextAction] : [];
          if (actions.length)
            installedFixtureDelivered = installedFixtureCursor === CHAT_ACTIONS.length;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            json: chatResponse(actions, installedContext ? 1000 : 30_000),
          });
        }
        return;
      }
      if (url.hostname === 'www.youtube.com' && route.request().resourceType() === 'document') {
        await route.fulfill({ status: 200, contentType: 'text/html', body: mockWatchHtml });
        return;
      }
      if (url.hostname === 'yt3.ggpht.com') {
        customEmojiAssetRequests++;
        await route.fulfill({
          status: 200,
          contentType: installedEmoji ? 'image/png' : 'image/svg+xml',
          headers: { 'access-control-allow-origin': '*' },
          body:
            installedEmoji ??
            '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="15" fill="#ffd54f"/><path d="M9 19q7 8 14 0" fill="none" stroke="#382f18" stroke-width="2"/><circle cx="11" cy="12" r="2"/><circle cx="21" cy="12" r="2"/></svg>',
        });
        return;
      }
      await route.fulfill({ status: 403, contentType: 'text/plain', body: 'Blocked by fixture' });
    });

    if (installedContext) await page.addInitScript(installFixtureWorkerProbe, EXPECTED_MESSAGE_IDS);
    await page.addInitScript((inspectPaidCardInk) => {
      const playbackState = { currentTime: 0, paused: false };
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        configurable: true,
        get: () => playbackState.currentTime,
        set: (value) => {
          playbackState.currentTime = value;
        },
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
        configurable: true,
        get: () => playbackState.paused,
      });
      window.__ytAcceptanceSetPlaybackState = (currentTime, paused) => {
        const video = document.querySelector('video');
        if (!video) throw new Error('Acceptance video is missing');
        playbackState.currentTime = currentTime;
        playbackState.paused = paused;
        video.dispatchEvent(new Event(paused ? 'pause' : 'play'));
      };
      if (inspectPaidCardInk) {
        Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', {
          configurable: true,
          value: () => {
            throw new Error('Select the main renderer for fixture pixel inspection');
          },
        });
        const rects: PaidCardRect[] = [];
        let paintedCanvas: HTMLCanvasElement | null = null;
        let cachedBitmapDraws = 0;
        const originalClearRect = CanvasRenderingContext2D.prototype.clearRect;
        CanvasRenderingContext2D.prototype.clearRect = function (x, y, width, height) {
          if (this.canvas === paintedCanvas && x === 0 && y === 0) rects.length = 0;
          originalClearRect.call(this, x, y, width, height);
        };
        const originalRoundRect = CanvasRenderingContext2D.prototype.roundRect;
        CanvasRenderingContext2D.prototype.roundRect = function (x, y, width, height, radii) {
          if (width > 0 && typeof this.fillStyle !== 'string' && rects.length < 512) {
            if (paintedCanvas !== this.canvas) {
              rects.length = 0;
              paintedCanvas = this.canvas;
            }
            const transform = this.getTransform();
            rects.push({
              left: x * transform.a + transform.e,
              top: y * transform.d + transform.f,
              right: (x + width) * transform.a + transform.e,
              bottom: (y + height) * transform.d + transform.f,
            });
          }
          originalRoundRect.call(this, x, y, width, height, radii);
        };
        const originalDrawImage = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function (
          this: CanvasRenderingContext2D,
          ...args: Parameters<CanvasRenderingContext2D['drawImage']>
        ) {
          if (
            args.length >= 5 &&
            typeof OffscreenCanvas !== 'undefined' &&
            args[0] instanceof OffscreenCanvas
          ) {
            cachedBitmapDraws++;
          }
          Reflect.apply(originalDrawImage, this, args);
        } as CanvasRenderingContext2D['drawImage'];
        window.__ytAcceptancePaidCardProbe = {
          rects,
          get cachedBitmapDraws() {
            return cachedBitmapDraws;
          },
        };
      }
      window.ytcfg = {
        data_: {
          INNERTUBE_API_KEY: 'windows-acceptance-key',
          INNERTUBE_CONTEXT_CLIENT_NAME: '1',
          INNERTUBE_CONTEXT_CLIENT_VERSION: '1.0',
          INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '1.0' } },
        },
      };
      window.ytInitialData = {
        currentVideoEndpoint: { watchEndpoint: { videoId: 'windowsAcceptance' } },
        contents: {
          twoColumnWatchNextResults: {
            conversationBar: {
              liveChatRenderer: {
                isReplay: false,
                continuations: [
                  {
                    timedContinuationData: {
                      continuation: 'windows-acceptance-live',
                      timeoutMs: 30_000,
                    },
                  },
                ],
              },
            },
          },
        },
      };
    }, expectedRenderer === 'main');
    if (!installedContext) {
      await page.addInitScript({ content: gmMocks });
      await page.addInitScript({ content: userscript });
    }
    await page.goto(MOCK_WATCH_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });

    await page.locator('#yt-live-chat-overlay canvas').waitFor({
      state: 'attached',
      timeout: 15_000,
    });
    if (!installedContext)
      await page.waitForFunction(() => {
        const handle = window.__ytChatOverlay;
        return Boolean(handle && typeof handle.getSettings === 'function');
      });

    const fixturePage = page;
    const settingsUiState = await configureThroughSettingsUi(
      page,
      Boolean(installedContext),
      output,
      Boolean(expectedRenderer),
      installedContext
        ? async (factor, restoreSettings) => {
            const worker = installedContext
              .serviceWorkers()
              .find((candidate) =>
                candidate.url().startsWith(`chrome-extension://${installedExtensionId}/`)
              );
            assert(
              worker,
              'Installed extension service worker is unavailable for scoped browser zoom'
            );
            return worker.evaluate(
              async ({ url, zoomFactor, restore }) => {
                const chromeTabs = (
                  globalThis as typeof globalThis & {
                    chrome: {
                      tabs: {
                        query: (query: { url: string }) => Promise<{ id?: number }[]>;
                        getZoom: (id: number) => Promise<number>;
                        getZoomSettings: (id: number) => Promise<BrowserZoomSettings>;
                        setZoomSettings: (
                          id: number,
                          settings: BrowserZoomSettings
                        ) => Promise<void>;
                        setZoom: (id: number, factor: number) => Promise<void>;
                      };
                    };
                  }
                ).chrome.tabs;
                const tabs = await chromeTabs.query({ url });
                const tab = tabs[0];
                if (tabs.length !== 1 || !tab || !Number.isInteger(tab.id))
                  throw new Error('Browser zoom requires one exact fixture tab');
                const id = tab.id;
                if (id === undefined) throw new Error('Browser zoom tab has no ID');
                const previous = await chromeTabs.getZoom(id);
                const settings = await chromeTabs.getZoomSettings(id);
                await chromeTabs.setZoomSettings(id, { mode: 'automatic', scope: 'per-tab' });
                await chromeTabs.setZoom(id, zoomFactor);
                if (restore)
                  await chromeTabs.setZoomSettings(id, {
                    mode: restore.mode,
                    scope: restore.scope,
                  });
                return { previous, settings, observed: await chromeTabs.getZoom(id) };
              },
              { url: fixturePage.url(), zoomFactor: factor, restore: restoreSettings }
            );
          }
        : undefined
    );
    await page.locator('#yt-live-chat-overlay canvas').waitFor({ state: 'attached' });
    await page.waitForTimeout(500);

    deliverInstalledFixture = Boolean(installedContext);
    const apiStatuses = installedContext
      ? []
      : await page.evaluate(async (count) => {
          const statuses: number[] = [];
          for (let index = 0; index < count; index++) {
            const response = await fetch(
              `https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=windows-acceptance&message=${index}`
            );
            await response.json();
            statuses.push(response.status);
            await new Promise((resolve) => setTimeout(resolve, 75));
          }
          return statuses;
        }, EXPECTED_MESSAGE_COUNT);
    if (!installedContext)
      assert.deepEqual(
        apiStatuses,
        Array.from({ length: EXPECTED_MESSAGE_COUNT }, () => 200),
        'Deterministic live-chat API fixtures did not load'
      );
    assert.equal(explicitChatRequests, installedContext ? 0 : EXPECTED_MESSAGE_COUNT);

    try {
      await page.waitForFunction(exactDeclaredMessageIdsReady, EXPECTED_MESSAGE_IDS, {
        timeout: 15_000,
      });
    } catch (error) {
      const diagnostic = await page.evaluate(readFixtureAdmissionDiagnostic, EXPECTED_MESSAGE_IDS);
      throw new Error(
        `Renderer readiness failed: ${JSON.stringify({ chatApiRequests, diagnostic })}`,
        {
          cause: error,
        }
      );
    }
    const initialAdmission = await page.evaluate(
      readFixtureAdmissionDiagnostic,
      EXPECTED_MESSAGE_IDS
    );

    const accessibleMessages = await page
      .locator('.yt-live-chat-overlay-live-region > p')
      .allTextContents();
    assert(accessibleMessages.some((text) => text.includes('한국어')));
    assert(accessibleMessages.some((text) => text.includes('日本語')));
    assert(accessibleMessages.some((text) => text.includes('العربية')));
    assert(accessibleMessages.some((text) => text.includes('Super Chat')));
    assert(accessibleMessages.some((text) => text.includes('Membership')));
    assert(customEmojiAssetRequests > 0, 'The custom emoji asset was not requested');
    let rendererStatus: typeof expectedRenderer | undefined;
    if (expectedRenderer) {
      await page.waitForFunction((worker) => {
        const status = document.querySelector('#yt-chat-overlay-debug')?.textContent ?? '';
        return status.includes('Render:') && status.includes('Render: n/a') === worker;
      }, expectedRenderer === 'worker');
      rendererStatus = expectedRenderer;
    }

    // Let scrolling messages enter the viewport, then use the product's pause
    // interaction so the two screenshots capture a stable visual state.
    await page.waitForTimeout(2_250);
    await page.keyboard.press('Control+Space');
    const pauseIndicator = page
      .locator('#yt-live-chat-overlay')
      .getByText('Paused', { exact: true });
    await pauseIndicator.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await pauseIndicator.textContent(), 'Paused');

    const canvas = page.locator('#yt-live-chat-overlay canvas');
    const canvasBox = await canvas.boundingBox();
    assert(
      canvasBox && canvasBox.width > 0 && canvasBox.height > 0,
      'Overlay canvas has no visible area'
    );

    await page.waitForTimeout(250);
    const canvasPath = join(output, 'yt-visual-canvas.png');
    const pagePath = join(output, 'yt-visual-page.png');
    await canvas.scrollIntoViewIfNeeded();
    const pauseLayout = await pauseIndicator.evaluate((badge) => {
      const panel = document.getElementById('yt-chat-overlay-debug');
      return {
        badge: badge.getBoundingClientRect().toJSON(),
        panel: panel?.getBoundingClientRect().toJSON() ?? null,
      };
    });
    if (installedContext || expectedRenderer) assert(pauseLayout.panel, 'Missing debug panel');
    const { badge, panel } = pauseLayout;
    if (panel) {
      assert(panel.width > 0 && panel.height > 0, 'Empty debug panel');
      assert(
        badge.top >= panel.bottom ||
          badge.bottom <= panel.top ||
          badge.left >= panel.right ||
          badge.right <= panel.left,
        'Debug panel covers the pause badge'
      );
    }
    await canvas.screenshot({ path: canvasPath, animations: 'disabled' });
    await page.screenshot({ path: pagePath, fullPage: true, animations: 'disabled' });
    assert((await stat(canvasPath)).size > 1_000, 'Canvas screenshot is unexpectedly small');
    assert((await stat(pagePath)).size > 1_000, 'Page screenshot is unexpectedly small');

    assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join(' | ')}`);
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join(' | ')}`);

    let settings:
      | (Pick<
          ReturnType<NonNullable<Window['__ytChatOverlay']>['getSettings']>,
          'fontSize' | 'opacity' | 'safeTop' | 'safeBottom' | 'outline' | 'depthLayersEnabled'
        > & { danmakuMode: string })
      | undefined;
    if (installedContext) {
      assert(installedFixtureDelivered, 'The installed application did not consume fixture data');
      // Reload proves persistence through the real extension/userscript manager.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#yt-chat-overlay-settings-button').focus();
      await page.keyboard.press('Enter');
      const modal = page.locator('#yt-chat-overlay-settings-backdrop');
      await modal.waitFor({ state: 'visible' });
      settings = {
        fontSize: Number(await modal.locator('input[name="fontSize"]').inputValue()),
        opacity: Number(await modal.locator('input[name="opacity"]').inputValue()) / 100,
        safeTop: Number(await modal.locator('input[name="safeTop"]').inputValue()) / 100,
        safeBottom: Number(await modal.locator('input[name="safeBottom"]').inputValue()) / 100,
        outline: {
          enabled: await modal.locator('input[name="outline-enabled"]').isChecked(),
          widthPx: Number(await modal.locator('input[name="outline-widthPx"]').inputValue()),
          opacity: Number(await modal.locator('input[name="outline-opacity"]').inputValue()) / 100,
        },
        danmakuMode: await modal.locator('select[name="danmakuMode"]').inputValue(),
        depthLayersEnabled: await modal.locator('input[name="depthLayersEnabled"]').isChecked(),
      };
      await page.keyboard.press('Escape');
    } else {
      settings = await page.evaluate(() => window.__ytChatOverlay?.getSettings?.());
    }
    assert.equal(settings?.fontSize, 36);
    assert.equal(settings?.opacity, 0.65);
    assert.equal(settings?.safeTop, 0.2);
    assert.equal(settings?.safeBottom, 0.1);
    assert.deepEqual(settings?.outline, { enabled: true, opacity: 0.6, widthPx: 3 });
    assert.equal(settings?.danmakuMode, 'scroll');
    assert.equal(settings?.depthLayersEnabled, false);

    const paidCardInkContainment =
      expectedRenderer === 'main' && !installedContext
        ? await verifyIsolatedPaidCardInk(page, output)
        : null;
    const sustainedViewing = await verifySustainedViewingLifecycle(
      page,
      expectedRenderer,
      lifecycleDiagnostic
    );
    assert.equal(sustainedChatRequests, 7, 'The sustained-viewing fixture was incomplete');
    let highActivityPolling = null;
    if (installedContext && expectedRenderer === 'worker') {
      await page.locator('#yt-chat-overlay-settings-button').click();
      const modal = page.locator('#yt-chat-overlay-settings-backdrop');
      await modal.waitFor({ state: 'visible' });
      await modal.locator('#tab-advanced').click();
      await modal.locator('input[name="minPollIntervalMs"]').fill('500');
      await modal.locator('input[name="minPollIntervalMs"]').press('Tab');
      await page.keyboard.press('Escape');
      await modal.waitFor({ state: 'hidden' });
      await page.locator('#yt-chat-overlay-settings-button').click();
      await modal.waitFor({ state: 'visible' });
      await modal.locator('#tab-advanced').click();
      assert.equal(await modal.locator('input[name="minPollIntervalMs"]').inputValue(), '500');
      await page.keyboard.press('Escape');
      await modal.waitFor({ state: 'hidden' });
      highActivityProbe = { samples: [], maxActive: 0 };
      const deadline = performance.now() + 20_000;
      while (
        highActivityProbe.samples.filter((sample) => sample.finishedAt !== null).length < 9 &&
        performance.now() < deadline
      ) {
        await page.waitForTimeout(100);
      }
      const probe = highActivityProbe;
      highActivityProbe = null;
      assert.equal(probe.samples.length, 9, 'High-activity fixture did not complete nine polls');
      assert(probe.samples.every((sample) => sample.finishedAt !== null && sample.failed === null));
      assert.equal(probe.maxActive, 1, 'Live polls overlapped');
      const waits = probe.samples
        .slice(1)
        .map((sample, index) => sample.startedAt - (probe.samples[index]?.finishedAt ?? NaN));
      // Browser network-event timestamps can straddle response processing.
      // Exact floor boundaries are covered separately with fake-time loop tests.
      const eventToleranceMs = 25;
      assert(
        (waits[4] ?? -Infinity) >= 500 - eventToleranceMs &&
          (waits[5] ?? -Infinity) >= 500 - eventToleranceMs,
        `Extreme density bypassed the polling floor: ${waits[4]}, ${waits[5]}`
      );
      assert(
        (waits[7] ?? -Infinity) >= 1000 - eventToleranceMs,
        `Empty response did not restore ordinary polling: ${waits[7]}`
      );
      assert.equal(await page.locator('#yt-live-chat-overlay canvas').count(), 1);
      const deliveredCount = await page.evaluate(
        () =>
          new Set(
            (window.__ytAcceptanceWorkers ?? [])
              .filter((worker) => !worker.terminated)
              .flatMap((worker) => worker.addedMessageIds.flat())
              .filter((id) => id.startsWith('windows-poll-floor-'))
          ).size
      );
      assert(
        deliveredCount >= 32,
        'High-activity messages did not reach the production renderer worker'
      );
      highActivityPolling = {
        status: 'passed',
        minPollIntervalMs: 500,
        ordinaryIntervalMs: 1000,
        eventToleranceMs,
        highResponses: 7,
        messagesPerResponse: 32,
        maxActive: probe.maxActive,
        samples: probe.samples,
        waitsAfterResponseMs: waits,
        rendererWorkerDelivery: true,
        rendererDeliveredMessages: deliveredCount,
      };
    }
    assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join(' | ')}`);
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join(' | ')}`);
    const backgroundObservationMs = backgroundRequestTimes.length
      ? performance.now() - (backgroundRequestTimes[0] ?? 0)
      : 0;
    const minimumPollInterval = installedContext
      ? null
      : await page.evaluate(() => window.__ytChatOverlay?.getSettings?.().minPollIntervalMs);
    if (!installedContext) {
      assert(
        typeof minimumPollInterval === 'number' &&
          Number.isFinite(minimumPollInterval) &&
          minimumPollInterval > 0,
        'The runtime minimum polling interval is unavailable'
      );
    }
    // Longer settings interactions permit more polls, but never a faster
    // average request rate than the configured minimum polling interval.
    const backgroundRequestBudget =
      typeof minimumPollInterval === 'number'
        ? 1 + Math.floor(backgroundObservationMs / minimumPollInterval)
        : 100;
    assert(
      backgroundChatRequests <= backgroundRequestBudget,
      `Background chat requests flooded: ${backgroundChatRequests}/${backgroundRequestBudget}`
    );

    const screenshots = (await readdir(output)).filter((file) => file.endsWith('.png')).sort();
    return {
      checks: {
        productionUserscriptInjected: !installedContext,
        installedApplicationDelivery: Boolean(installedContext),
        persistedAcrossReload: Boolean(installedContext),
        renderer: rendererStatus,
        settingsUiInteraction: true,
        settingsDisclosureKeyboardInteraction: true,
        settingsKeyboardOrder: true,
        settingsLargeLocalizedPreviewScrollable: true,
        settingsPaneUnmasked: true,
        settingsPreviewDefaultVisible: true,
        settingsPreviewState: true,
        translationCapabilitySeparatedFromPreference: true,
        settingsOpenMethod: 'keyboard',
        deterministicChatApi: true,
        sustainedViewingLifecycle: true,
        highActivityPollingFloor: highActivityPolling?.status === 'passed',
        sustainedChatRequests,
        chatApiRequests,
        explicitChatRequests,
        backgroundChatRequests,
        backgroundRequestBudget,
        accessibleRenderedMessages: accessibleMessages.length,
        renderingPausedForCapture: true,
        pauseIndicatorText: 'Paused',
        pageErrors: pageErrors.length,
        consoleErrors: consoleErrors.length,
        customEmojiAssetRequests,
        paidCardInkContained: paidCardInkContainment?.outsideAlphaPixels === 0,
        screenshotsWritten: screenshots.length,
      },
      observations: {
        browserVersion: browser.version(),
        canvas: canvasBox,
        pauseLayout,
        settingsUi: settingsUiState,
        fixtureContent: ['Korean', 'Japanese', 'RTL', 'emoji', 'Super Chat', 'membership'],
        screenshots,
        backgroundObservationMs,
        paidCardInkContainment,
        initialAdmission,
        sustainedViewing,
        highActivityPolling,
        backgroundRequestIntervalsMs: backgroundRequestTimes
          .slice(1)
          .map((time, index) => time - (backgroundRequestTimes[index] ?? 0)),
      },
    };
  } catch (error) {
    await page?.screenshot({ path: join(output, 'fixture-error.png') }).catch(() => {});
    const installedLifecycle =
      lifecycleDiagnostic && page
        ? await (async () => {
            let deadline: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                (async () => {
                  const [dom, worlds, events] = await Promise.all([
                    page.evaluate(readInstalledLifecycleDomDiagnostic),
                    readInstalledLifecycleWorlds(
                      lifecycleDiagnostic.cdp,
                      lifecycleDiagnostic.contexts
                    ),
                    Promise.all(lifecycleDiagnostic.consoleEvents),
                  ]);
                  return {
                    activePhase: lifecycleDiagnostic.activePhase,
                    routedSustainedRequests: sustainedChatRequests,
                    debugMessagesObserved: lifecycleDiagnostic.debugMessagesObserved,
                    consoleEvents: events.filter(Boolean),
                    worlds,
                    dom,
                    cdpSetupErrorType: lifecycleDiagnostic.setupErrorType,
                  };
                })().catch(() => null),
                new Promise((resolve) => {
                  deadline = setTimeout(() => resolve(null), 2_000);
                }),
              ]);
            } finally {
              clearTimeout(deadline);
            }
          })()
        : null;
    await writeFile(
      join(output, 'fixture-error.json'),
      JSON.stringify(
        {
          pageErrors: pageErrors.slice(-16),
          consoleErrors: consoleErrors.slice(-16),
          chatApiRequests,
          installedFixtureDelivered,
          installedLifecycle,
          admission: page
            ? await page
                .evaluate(readFixtureAdmissionDiagnostic, EXPECTED_MESSAGE_IDS)
                .catch(() => null)
            : null,
        },
        null,
        2
      )
    );
    throw error;
  } finally {
    await lifecycleDiagnostic?.cdp?.detach().catch(() => {});
    if (installedContext) await page?.close();
    else await context.close();
  }
}
