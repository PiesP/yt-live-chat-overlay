// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, win32 } from 'node:path';

import {
  FirefoxBidiCommandTimeout,
  launchFirefoxBidi,
  WindowsFirefoxProcessQueryError,
} from './firefox-bidi.ts';
import type { FirefoxBidiTimeoutProbe, FirefoxLog } from './firefox-bidi.ts';
import {
  beginFirefoxConsoleObservation,
  type FirefoxConsolePolicyEvidence,
} from './firefox-console.ts';
import {
  countUnexpectedLiveErrors,
  countYouTubeHostErrors,
  isTrustedTypesWorkerBlock,
  isYouTubeReportOnlyImagePolicy,
  readPublicPageBrowserState,
  readPublicSettingsState,
  redactDiagnosticText,
  selectPublicSeekTarget,
  validateLiveRenderer,
} from './live-rendering.ts';
import { admitNativePublicAd } from './native-ad-skip.ts';

export { selectPublicSeekTarget };

type FirefoxSession = {
  browserName: string;
  browserVersion: string;
  platformName: string;
  context: string;
  pageErrors: FirefoxLog[];
  pageLogs: FirefoxLog[];
  observedLogs?: FirefoxLog[];
  omittedLogCount?: number;
  captureScreenshot: () => Promise<Buffer>;
  clearPageLogs: () => void;
  abandonAfterAdmissionTimeout?: () => void;
  close: () => Promise<void>;
  command: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ) => Promise<unknown>;
  probeAfterTimeout: () => Promise<FirefoxBidiTimeoutProbe>;
  evaluateJson: (expression: string, timeoutMs?: number) => Promise<unknown>;
  installExtension: (extensionPath: string) => Promise<string>;
  navigate: (url: string, options?: { wait?: string; timeoutMs?: number }) => Promise<void>;
  reload: () => Promise<void>;
  startMockYouTube: (fixture: {
    chatResponseJson: string;
    nonWatchHtml: string;
    watchHtml: string;
  }) => Promise<() => Promise<void>>;
  uninstallExtension: (extensionId: string) => Promise<void>;
  waitFor: (expression: string, description: string, timeoutMs?: number) => Promise<void>;
};
type LiveEntry = { kind: 'watch' | 'live'; url: string };
type WorkflowStep = {
  status: string;
  reason?: string | null | undefined;
  kind?: string;
  postReloadPlayback?: PlayerObservation;
  [key: string]: unknown;
};
type PublicObservation = {
  status?: string;
  loaded?: boolean;
  provider?: { chatMode?: string } | undefined;
  workflow?: Record<string, WorkflowStep>;
  [key: string]: unknown;
};
type PlayerObservation = {
  status: string;
  reason?: string | null;
  content?: { status: string; reason?: string | null } | null;
  finalState?: unknown;
  inputMethod?: string;
  playbackStarted?: boolean;
  adAdmission?: 'no-ad' | 'natural-end' | 'native-skip';
};
type FailureDescription = {
  name: string;
  message: string;
  windowsProcessQuery?: WindowsFirefoxProcessQueryError['query'];
  cause?: FailureDescription;
  errors?: FailureDescription[];
};
type FirefoxChecks = {
  nativeBidi: boolean;
  extensionInstalled: boolean;
  extensionIdMatched: boolean;
  bridgeReady: boolean;
  workerReady: boolean;
  chatRendered: boolean;
  settingsInteraction: boolean;
  settingsPersisted: boolean;
  reloadSucceeded: boolean;
  spaLifecycle: boolean;
  deterministicErrorsAbsent: boolean;
  livePagesLoaded: boolean | null;
  liveRenderingPassed: boolean | null;
  liveWorkflowCoverage: boolean | null;
  extensionUninstalled: boolean;
  browserClosed: boolean;
};

async function evaluate<T>(session: FirefoxSession, expression: string): Promise<T> {
  return (await session.evaluateJson(expression)) as T;
}

const EXTENSION_ID = 'yt-live-chat-overlay@piesp.github.io';
const OVERLAY_ID = 'yt-live-chat-overlay';
const SETTINGS_KEY = 'yt-live-chat-overlay-settings';
const FIXTURE_URL = 'https://www.youtube.com/watch?v=windowsFirefoxExtension';
const MAX_LIVE_URLS = 3;

export function publicTranslationProbeExpression(): string {
  return `(async () => {
        const rows = () => Array.from(document.querySelectorAll('#${OVERLAY_ID} .yt-live-chat-overlay-live-region > p'));
        const originals = new Map(rows().map((row) => [row.getAttribute('data-message-id'), row.textContent]));
        const button = document.querySelector('#yt-chat-overlay-settings-button');
        if (!(button instanceof HTMLButtonElement) || !Array.from(originals).some(([id, text]) => id && text)) {
          throw new Error('Public original chat is unavailable before translation settings');
        }
        const apiExposed = typeof Translator !== 'undefined';
        const settingsBefore = window.__ytChatOverlay?.getSettings();
        button.click();
        const modal = document.querySelector('#yt-chat-overlay-settings-backdrop');
        const tab = modal?.querySelector('#tab-translation');
        const enabled = modal?.querySelector('input[name="translationEnabled"]');
        const service = modal?.querySelector('select[name="translationService"]');
        const close = modal?.querySelector('button[data-action="close"]');
        if (!(modal instanceof HTMLDialogElement) || !(tab instanceof HTMLButtonElement) ||
            !(enabled instanceof HTMLInputElement) || !(service instanceof HTMLSelectElement) ||
            !(close instanceof HTMLButtonElement) || !modal.open) {
          throw new Error('Public translation settings are unavailable');
        }
        tab.click();
        if (!apiExposed) {
          enabled.checked = true;
          enabled.dispatchEvent(new Event('change', { bubbles: true }));
          service.value = 'auto';
          service.dispatchEvent(new Event('change', { bubbles: true }));
        }
        close.click();
        for (let attempt = 0; !apiExposed && attempt < 20 &&
          (window.__ytChatOverlay?.getSettings()?.translationEnabled !== true ||
            window.__ytChatOverlay?.getSettings()?.translationService !== 'auto'); attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        button.click();
        const capability = modal.querySelector('.yt-chat-overlay-settings-capability');
        const runtime = modal.querySelector('.yt-chat-overlay-settings-runtime-status');
        const current = rows();
        const originalOverlap = current.filter((row) => originals.has(row.getAttribute('data-message-id'))).length;
        const originalMismatch = current.filter((row) => {
          const id = row.getAttribute('data-message-id');
          return originals.has(id) && originals.get(id) !== row.textContent;
        }).length;
        const replacementRows = current.filter((row) => !originals.has(row.getAttribute('data-message-id'))).length;
        const currentIds = new Set(current.map((row) => row.getAttribute('data-message-id')));
        const result = {
          apiExposed,
          capabilitySupported: capability?.getAttribute('data-supported') ?? null,
          capabilityText: capability?.textContent ?? null,
          runtimePhase: runtime?.getAttribute('data-phase') ?? null,
          runtimeText: runtime?.textContent ?? null,
          preferenceEnabled: window.__ytChatOverlay?.getSettings()?.translationEnabled === true,
          preferenceUnchanged:
            window.__ytChatOverlay?.getSettings()?.translationEnabled === settingsBefore?.translationEnabled &&
            window.__ytChatOverlay?.getSettings()?.translationService === settingsBefore?.translationService,
          service: window.__ytChatOverlay?.getSettings()?.translationService ?? null,
          originalOverlap,
          originalMismatch,
          replacementRows,
          nextRowObserved: false,
          nextRowHasText: false,
          canvasPresent: Boolean(document.querySelector('#${OVERLAY_ID} canvas')),
          modalClosed: false,
          nextRowEvidence: {
            snapshots: [],
            omittedSnapshots: 0,
            nativeChangeCount: 0,
            appChangeCount: 0,
            playerChangeCount: 0,
            pollCounters: 'unavailable'
          }
        };
        close.click();
        result.modalClosed = !modal.open;
        // A new accessible row is emitted only after another chat message is rendered.
        // The region retains at most 30 rows, so do not require the old IDs to remain later.
        const evidence = result.nextRowEvidence;
        const scheduled = [];
        const changes = [];
        const started = performance.now();
        const digest = (items) => {
          let hash = 2166136261;
          for (const item of items) {
            for (let index = 0; index < item.length; index++) {
              hash = Math.imul(hash ^ item.charCodeAt(index), 16777619) >>> 0;
            }
            hash = Math.imul(hash ^ 0, 16777619) >>> 0;
          }
          return hash.toString(16).padStart(8, '0');
        };
        const observe = (attempt) => {
          const appRows = rows();
          const appIds = appRows.map((row) => row.getAttribute('data-message-id')).filter(Boolean);
          let native = { status: 'unknown', reason: 'frame-unavailable', count: null, digest: null, scanned: null, truncated: null };
          try {
            const frame = document.querySelector('iframe#chatframe');
            const nativeDocument = frame?.contentDocument;
            if (nativeDocument) {
              const items = nativeDocument.querySelector('#items');
              if (items) {
                const nativeRows = items.querySelectorAll(':scope > [id]');
                const nativeIds = Array.from(nativeRows).slice(0, 256)
                  .map((row) => row.id).filter(Boolean);
                native = {
                  status: 'available', reason: null, count: nativeRows.length, digest: digest(nativeIds),
                  scanned: nativeIds.length, truncated: nativeRows.length > 256
                };
              } else native.reason = 'items-unavailable';
            }
          } catch { native.reason = 'frame-inaccessible'; }
          const video = document.querySelector('#movie_player video.html5-main-video');
          return {
            attempt, elapsedMs: Math.round(performance.now() - started),
            native,
            app: { count: appRows.length, idCount: appIds.length, digest: digest(appIds) },
            player: {
              adShowing: document.querySelector('#movie_player')?.classList.contains('ad-showing') ?? null,
              paused: video?.paused ?? null, readyState: video?.readyState ?? null
            }
          };
        };
        let previous = null;
        for (let attempt = 0; attempt < 100; attempt++) {
          const snapshot = observe(attempt);
          const nativeChanged = previous?.native.status === 'available' &&
            snapshot.native.status === 'available' &&
            (previous.native.count !== snapshot.native.count || previous.native.digest !== snapshot.native.digest);
          const appChanged = previous &&
            (previous.app.count !== snapshot.app.count || previous.app.digest !== snapshot.app.digest);
          const playerChanged = previous &&
            (previous.player.adShowing !== snapshot.player.adShowing ||
              previous.player.paused !== snapshot.player.paused ||
              previous.player.readyState !== snapshot.player.readyState);
          if (nativeChanged) evidence.nativeChangeCount++;
          if (appChanged) evidence.appChangeCount++;
          if (playerChanged) evidence.playerChangeCount++;
          if (attempt % 10 === 0 || attempt === 99) scheduled.push(snapshot);
          else if (nativeChanged || appChanged || playerChanged) {
            if (changes.length < 5) changes.push(snapshot);
            else evidence.omittedSnapshots++;
          }
          previous = snapshot;
          const next = rows().find((row) => !currentIds.has(row.getAttribute('data-message-id')));
          if (next) {
            result.nextRowObserved = true;
            result.nextRowHasText = Boolean(next.getAttribute('data-message-id') && next.textContent);
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        evidence.snapshots = [...scheduled, ...changes].sort((a, b) => a.attempt - b.attempt);
        return result;
      })()`;
}

const CONTINUATION = {
  timedContinuationData: {
    continuation: 'windows-firefox-extension-next',
    timeoutMs: 30_000,
  },
};

const CHAT_RESPONSE_JSON = JSON.stringify({
  continuationContents: {
    liveChatContinuation: {
      actions: [
        {
          addChatItemAction: {
            item: {
              liveChatTextMessageRenderer: {
                id: 'windows-firefox-extension-message',
                authorName: { simpleText: 'Extension fixture' },
                message: { simpleText: 'Installed Firefox extension render check' },
              },
            },
          },
        },
      ],
      continuations: [CONTINUATION],
    },
  },
});

const WATCH_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Firefox extension fixture</title>
  <script>
    Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
      configurable: true,
      get: () => false
    });
    globalThis.ytcfg = { data_: {
      INNERTUBE_API_KEY: 'windows-firefox-extension-key',
      INNERTUBE_CONTEXT_CLIENT_NAME: '1',
      INNERTUBE_CONTEXT_CLIENT_VERSION: '1.0',
      INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '1.0' } }
    } };
    globalThis.ytInitialData = {
      currentVideoEndpoint: { watchEndpoint: { videoId: 'windowsFirefoxExtension' } },
      contents: { twoColumnWatchNextResults: { conversationBar: { liveChatRenderer: {
        isReplay: false,
        continuations: [${JSON.stringify(CONTINUATION)}]
      } } } }
    };
  </script>
</head>
<body>
  <div id="page-manager"><div id="content"><div id="primary"><div id="player-container">
    <div id="movie_player" class="html5-video-player" style="width:800px;height:450px;position:relative;overflow:hidden">
      <video style="width:100%;height:100%" src="about:blank"></video>
    </div>
  </div></div></div></div>
  <div id="chat" style="display:none"><yt-live-chat-item-list-renderer><div id="items"></div></yt-live-chat-item-list-renderer></div>
</body>
</html>`;

const NON_WATCH_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Firefox extension fixture</title></head>
<body><div id="page-manager"><div id="content"><h1>Fixture page</h1></div></div></body></html>`;

function describeFailure(error: unknown, depth = 0): FailureDescription {
  const detail = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  return {
    name: typeof detail.name === 'string' ? detail.name : 'Error',
    message: String(detail.message ?? error).slice(0, 2000),
    ...(error instanceof WindowsFirefoxProcessQueryError
      ? { windowsProcessQuery: error.query }
      : {}),
    ...(depth < 3 && detail.cause ? { cause: describeFailure(detail.cause, depth + 1) } : {}),
    ...(depth < 3 && Array.isArray(detail.errors)
      ? { errors: detail.errors.slice(0, 10).map((entry) => describeFailure(entry, depth + 1)) }
      : {}),
  };
}

function delay(ms: number) {
  return new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms));
}

function errorMessage(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

export function resolveSystemFirefoxExecutable({
  executablePath,
  env = process.env,
  platform = process.platform,
}: { executablePath?: unknown; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}) {
  if (executablePath !== undefined) {
    if (typeof executablePath !== 'string' || !isAbsolute(executablePath)) {
      throw new TypeError('executablePath must be an absolute path');
    }
    return executablePath;
  }
  if (platform !== 'win32') {
    throw new Error('An explicit Firefox executable path is required outside Windows');
  }
  const programFiles = env.ProgramW6432 ?? env.ProgramFiles;
  if (typeof programFiles !== 'string' || !win32.isAbsolute(programFiles)) {
    throw new Error('Windows did not expose an absolute Program Files directory');
  }
  return win32.join(programFiles, 'Mozilla Firefox', 'firefox.exe');
}

export function normalizeLiveUrls(liveUrls: unknown = []): LiveEntry[] {
  if (!Array.isArray(liveUrls)) throw new TypeError('liveUrls must be an array');
  if (liveUrls.length > MAX_LIVE_URLS) {
    throw new RangeError(`liveUrls supports at most ${MAX_LIVE_URLS} entries`);
  }
  return liveUrls.map((value, index) => {
    if (typeof value !== 'string') throw new TypeError(`liveUrls[${index}] must be a string`);
    if (
      !value.startsWith('https://www.youtube.com/') ||
      /\s/u.test(value) ||
      value.includes('\\')
    ) {
      throw new Error(`liveUrls[${index}] must be a public https://www.youtube.com URL`);
    }
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'www.youtube.com' ||
      (url.port !== '' && url.port !== '443') ||
      url.username !== '' ||
      url.password !== ''
    ) {
      throw new Error(`liveUrls[${index}] must be a public https://www.youtube.com URL`);
    }
    if (url.hash !== '') {
      throw new Error(`liveUrls[${index}] must not contain a fragment`);
    }
    if (url.pathname !== '/watch' && !/^\/live\/[A-Za-z0-9_-]{1,64}$/u.test(url.pathname)) {
      throw new Error(`liveUrls[${index}] must identify a public watch or live page`);
    }
    const kind = url.pathname === '/watch' ? 'watch' : 'live';
    return { kind, url: url.href };
  });
}

export function categorizeErrors(logs: FirefoxLog[]) {
  const categories: Record<string, number> = {};
  for (const log of logs) {
    if (log.level !== 'error') continue;
    const message = log.text.toLowerCase();
    const category =
      message.includes('content security policy') || message.includes('csp')
        ? 'content-security-policy'
        : message.includes('worker')
          ? 'worker'
          : message.includes('network') || message.includes('fetch') || message.includes('http')
            ? 'network'
            : message.includes('extension') || message.includes('moz-extension')
              ? 'extension'
              : log.type === 'javascript'
                ? 'javascript'
                : 'other';
    categories[category] = (categories[category] ?? 0) + 1;
  }
  return Object.fromEntries(
    Object.entries(categories).sort(([left], [right]) => left.localeCompare(right))
  );
}

function firefoxErrorSamples(logs: FirefoxLog[]) {
  return logs
    .filter(({ level, text }) => level === 'error' || /worker/i.test(text))
    .slice(0, 20)
    .map((entry) => ({ ...entry, text: redactDiagnosticText(entry.text) }));
}

export function requireFirefoxPublicCoverage(observations: PublicObservation[]) {
  const modes = new Set(observations.map((item) => item.provider?.chatMode));
  assert(
    observations.length >= 2 &&
      modes.has('live') &&
      modes.has('replay') &&
      observations.some(
        (item) =>
          item.workflow?.navigation?.kind === 'full-document-cross-watch' &&
          item.workflow?.navigation?.status === 'passed'
      ) &&
      observations.every(
        (item) =>
          item.status === 'passed' &&
          ['startup', 'settings', 'translation', 'pause', 'resume', 'seek'].every(
            (stage) => item.workflow?.[stage]?.status === 'passed'
          )
      ),
    'Firefox public live/replay workflow coverage is incomplete'
  );
}

export async function readPublicPageState(session: FirefoxSession) {
  return evaluate<ReturnType<typeof readPublicPageBrowserState> & { finalUrl: string }>(
    session,
    `(() => ({ ...(${readPublicPageBrowserState.toString()})(), finalUrl: location.href }))()`
  );
}

async function writeFailureScreenshot(session: FirefoxSession, output: string, fileName: string) {
  try {
    const screenshot = await session.captureScreenshot();
    await writeFile(join(output, fileName), screenshot);
  } catch {
    // Preserve the original runtime failure when Firefox can no longer capture a frame.
  }
}

async function waitForLog(
  session: FirefoxSession,
  predicate: (entry: FirefoxLog) => boolean,
  description: string,
  timeoutMs = 20_000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (session.pageLogs.some(predicate)) return;
    await delay(Math.min(100, Math.max(1, deadline - Date.now())));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function verifyStoredSettings(session: FirefoxSession) {
  await session.waitFor(
    `new Promise((resolve) => {
      const nonce = window.__ytExtensionBridge?.nonce;
      if (!nonce) { resolve(false); return; }
      const requestId = 730001;
      const timeout = setTimeout(() => { cleanup(); resolve(false); }, 750);
      const cleanup = () => {
        clearTimeout(timeout);
        window.removeEventListener('message', onMessage);
      };
      const onMessage = (event) => {
        const data = event.data;
        if (event.source !== window || event.origin !== location.origin ||
            data?.source !== 'yt-storage-relay-response' || data?.nonce !== nonce ||
            data?.requestId !== requestId) return;
        cleanup();
        try {
          const stored = JSON.parse(data.value);
          resolve(stored.emojiCacheMb === 1 && stored.textCacheMb === 3 &&
            stored.allowShortTextMessages === true && stored.showDebugOverlay === true &&
            stored.logLevel === 'debug');
        } catch { resolve(false); }
      };
      window.addEventListener('message', onMessage);
      window.postMessage({
        source: 'yt-storage-relay', nonce, requestId, method: 'get', key: '${SETTINGS_KEY}'
      }, location.origin);
    })`,
    'the Firefox extension storage write'
  );
}

async function waitForStoredPublicFontSize(
  session: FirefoxSession,
  target: number,
  timeoutMs?: number
) {
  await session.waitFor(
    `new Promise((resolve) => {
      const nonce = window.__ytExtensionBridge?.nonce;
      if (!nonce) { resolve(false); return; }
      const requestId = 730002;
      const timeout = setTimeout(() => { cleanup(); resolve(false); }, 750);
      const cleanup = () => {
        clearTimeout(timeout);
        window.removeEventListener('message', onMessage);
      };
      const onMessage = (event) => {
        const data = event.data;
        if (event.source !== window || event.origin !== location.origin ||
            data?.source !== 'yt-storage-relay-response' || data?.nonce !== nonce ||
            data?.requestId !== requestId) return;
        cleanup();
        try { resolve(JSON.parse(data.value).fontSize === ${target}); }
        catch { resolve(false); }
      };
      window.addEventListener('message', onMessage);
      window.postMessage({
        source: 'yt-storage-relay', nonce, requestId, method: 'get', key: '${SETTINGS_KEY}'
      }, location.origin);
    })`,
    'the public UI font size to persist in extension storage',
    timeoutMs
  );
}

type SettingsRelayEvent = {
  requestId: number;
  method: 'get' | 'set';
  kind: 'request' | 'value' | 'empty' | 'error' | 'invalid';
  atMs: number;
};

/** Observe the ordinary relay without issuing requests or retaining settings records. */
export function installPublicSettingsRelayTrace(): boolean {
  const traceWindow = window as Window & {
    __ytAcceptanceSettingsRelayTrace?: () => {
      timeOrigin: number;
      events: SettingsRelayEvent[];
      omitted: number;
    };
  };
  const nonce = window.__ytExtensionBridge?.nonce;
  if (!nonce || traceWindow.__ytAcceptanceSettingsRelayTrace) return false;
  const events: SettingsRelayEvent[] = [];
  const started = performance.now();
  const requests = new Map<number, 'get' | 'set'>();
  const controller = new AbortController();
  let omitted = 0;
  window.addEventListener(
    'message',
    (event) => {
      if (event.source !== window || event.origin !== location.origin) return;
      const data = event.data;
      if (!data || data.nonce !== nonce || !Number.isSafeInteger(data.requestId)) return;
      const requestId: number = data.requestId;
      let method = requests.get(requestId);
      let kind: SettingsRelayEvent['kind'];
      if (
        data.source === 'yt-storage-relay' &&
        data.key === 'yt-live-chat-overlay-settings' &&
        (data.method === 'get' || data.method === 'set')
      ) {
        method = data.method;
        kind = 'request';
      } else if (data.source === 'yt-storage-relay-response' && method) {
        kind =
          typeof data.error === 'string'
            ? 'error'
            : data.value === null
              ? 'empty'
              : typeof data.value === 'string'
                ? 'value'
                : 'invalid';
      } else return;
      if (!method) return;
      if (events.length === 32) {
        omitted++;
        return;
      }
      if (kind === 'request') requests.set(requestId, method);
      else requests.delete(requestId);
      events.push({ requestId, method, kind, atMs: performance.now() - started });
    },
    { signal: controller.signal, passive: true }
  );
  traceWindow.__ytAcceptanceSettingsRelayTrace = () => {
    controller.abort();
    delete traceWindow.__ytAcceptanceSettingsRelayTrace;
    return { timeOrigin: performance.timeOrigin, events, omitted };
  };
  return true;
}

const stopSettingsRelayTrace = 'window.__ytAcceptanceSettingsRelayTrace?.() ?? null';

async function verifyNoEditsRetry(
  session: FirefoxSession,
  documentTimeOrigin: number,
  target: number
) {
  const before = await session.evaluateJson(
    `(() => {
      if (performance.timeOrigin !== ${documentTimeOrigin}) return 'document-changed';
      if (window.__ytChatOverlay?.getSettings()?.fontSize !== ${target}) return 'target-changed';
      const button = document.querySelector('.yt-chat-overlay-settings-persistence-notice button');
      if (!(button instanceof HTMLButtonElement) || button.disabled || button.textContent !== 'Retry save') {
        return 'retry-unavailable';
      }
      button.click();
      return 'clicked';
    })()`,
    2_000
  );
  if (before !== 'clicked') return { status: 'not-run', reason: before };
  let readback = 'matched';
  try {
    await waitForStoredPublicFontSize(session, target, 5_000);
  } catch {
    readback = 'unverified';
  }
  const after = (await session.evaluateJson(
    `(${readPublicSettingsState.toString()})()`,
    2_000
  )) as ReturnType<typeof readPublicSettingsState>;
  return {
    status: 'observed',
    sameDocument: after.timeOrigin === documentTimeOrigin,
    readback,
    after,
  };
}

async function runDeterministicPhase(
  session: FirefoxSession,
  checks: FirefoxChecks,
  diagnostics: Record<string, unknown>
) {
  await session.navigate(FIXTURE_URL);
  await session.waitFor(
    `Boolean(
      window.__ytChatOverlay &&
      document.querySelector('#${OVERLAY_ID} canvas') &&
      document.querySelector('#yt-chat-overlay-settings-button')
    )`,
    'the installed Firefox extension overlay'
  );

  const startupResult = await evaluate<{
    workerUrl: string | null;
    canvasAriaHidden: string | null;
    pageScriptCount: number;
    storageType: string | null;
    workerSupported: boolean;
    workerUrlValid: boolean;
  }>(
    session,
    `(() => {
    const bridge = window.__ytExtensionBridge;
    return {
      workerUrl: bridge?.workerUrl ?? null,
      canvasAriaHidden: document.querySelector('#${OVERLAY_ID} canvas')?.getAttribute('aria-hidden') ?? null,
      pageScriptCount: document.querySelectorAll('script[src^="moz-extension://"][src$="/page-script.js"]').length,
      storageType: bridge?.storageType ?? null,
      workerSupported: bridge?.workerSupported === true,
      workerUrlValid: typeof bridge?.workerUrl === 'string' && bridge.workerUrl.startsWith('blob:' + location.origin + '/')
    };
  })()`
  );
  const { workerUrl, ...startup } = startupResult;
  diagnostics.startup = startup;
  diagnostics.workerUrl = workerUrl;
  assert.deepEqual(startup, {
    canvasAriaHidden: 'true',
    pageScriptCount: 1,
    storageType: 'chrome.storage.local',
    workerSupported: true,
    workerUrlValid: true,
  });
  checks.bridgeReady = true;

  const settingsInteraction = await session.evaluateJson(`(() => {
    const button = document.querySelector('#yt-chat-overlay-settings-button');
    if (!(button instanceof HTMLButtonElement)) throw new Error('Settings button is missing');
    button.click();
    const modal = document.querySelector('#yt-chat-overlay-settings-backdrop');
    const advancedTab = document.querySelector('#tab-advanced');
    if (!(modal instanceof HTMLDialogElement) || !(advancedTab instanceof HTMLButtonElement)) {
      throw new Error('Settings dialog did not expose its advanced pane');
    }
    advancedTab.click();
    const setControl = (name, value, type = 'input') => {
      const control = modal.querySelector('[name="' + name + '"]');
      if (!(control instanceof HTMLInputElement) && !(control instanceof HTMLSelectElement)) {
        throw new Error('Missing setting control: ' + name);
      }
      if (control instanceof HTMLInputElement && control.type === 'checkbox') {
        control.checked = Boolean(value);
      } else {
        control.value = String(value);
      }
      control.dispatchEvent(new Event(type, { bubbles: true }));
    };
    setControl('emojiCacheMb', 1.000001);
    setControl('textCacheMb', 2.999999);
    setControl('allowShortTextMessages', true, 'change');
    setControl('showDebugOverlay', true, 'change');
    setControl('logLevel', 'debug', 'change');
    const result = { advancedTabSelected: advancedTab.getAttribute('aria-selected'), modalOpen: modal.open };
    const close = modal.querySelector('button[data-action="close"]');
    if (!(close instanceof HTMLButtonElement)) throw new Error('Settings close button is missing');
    close.click();
    return result;
  })()`);
  assert.deepEqual(settingsInteraction, { advancedTabSelected: 'true', modalOpen: true });
  checks.settingsInteraction = true;

  await session.waitFor(
    `(() => {
      const settings = window.__ytChatOverlay?.getSettings();
      return settings?.emojiCacheMb === 1 && settings?.textCacheMb === 3 &&
        settings?.allowShortTextMessages === true && settings?.showDebugOverlay === true &&
        settings?.logLevel === 'debug' &&
        !document.querySelector('#yt-chat-overlay-settings-backdrop')?.hasAttribute('open');
    })()`,
    'normalized settings to apply'
  );
  await verifyStoredSettings(session);
  checks.settingsPersisted = true;

  session.clearPageLogs();
  await session.reload();
  await session.waitFor(
    `Boolean(window.__ytChatOverlay && document.querySelector('#${OVERLAY_ID} canvas'))`,
    'the installed Firefox extension overlay to reload'
  );
  const reloaded = await evaluate<{ persisted: boolean; accessibleMessageCount: number }>(
    session,
    `(() => {
      const settings = window.__ytChatOverlay?.getSettings();
      return {
        persisted: settings?.emojiCacheMb === 1 && settings?.textCacheMb === 3 &&
          settings?.allowShortTextMessages === true && settings?.showDebugOverlay === true &&
          settings?.logLevel === 'debug',
        accessibleMessageCount: document.querySelectorAll('#${OVERLAY_ID} .yt-live-chat-overlay-live-region > p').length
      };
    })()`
  );
  assert.equal(reloaded.persisted, true, 'Firefox extension settings did not survive reload');
  await session.waitFor(
    `(() => { const line = document.querySelector('#yt-chat-overlay-debug > div')?.textContent; return /^Rcvd: 1 [|] Alloc: 1 [|] Shown≥[0-9]+ [|] Uncertain: [0-9]+$/u.test(line ?? '') || line === 'Rcvd: 1 | Rndr: 1'; })()`,
    'the installed Firefox extension chat render'
  );
  const renderedCount = await evaluate<number>(
    session,
    `document.querySelectorAll('#${OVERLAY_ID} .yt-live-chat-overlay-live-region > p').length`
  );
  assert.ok(renderedCount >= 1, 'The installed Firefox extension did not render chat');
  checks.reloadSucceeded = true;
  checks.chatRendered = true;

  await waitForLog(
    session,
    ({ text }) => text.includes('[RenderWorkerManager] renderer.worker.started'),
    'the installed extension render worker'
  );
  checks.workerReady = true;

  await session.evaluateJson(`(() => {
    const canvas = document.querySelector('#${OVERLAY_ID} canvas');
    if (!canvas) throw new Error('Overlay canvas is missing before SPA navigation');
    canvas.setAttribute('data-firefox-install-session', 'before-navigation');
    history.pushState({}, '', '/feed/trending');
    window.dispatchEvent(new Event('yt-navigate-finish'));
    return true;
  })()`);
  await session.waitFor(
    `!document.querySelector('#${OVERLAY_ID}')`,
    'the installed Firefox extension to clean up after SPA navigation'
  );
  await session.evaluateJson(`(() => {
    window.ytInitialData.currentVideoEndpoint.watchEndpoint.videoId = 'windowsFirefoxExtensionSecond';
    history.pushState({}, '', '/watch?v=windowsFirefoxExtensionSecond');
    window.dispatchEvent(new Event('yt-navigate-finish'));
    return true;
  })()`);
  await session.waitFor(
    `Boolean(
      window.__ytChatOverlay && document.querySelector('#${OVERLAY_ID} canvas') &&
      !document.querySelector('#${OVERLAY_ID} canvas[data-firefox-install-session="before-navigation"]')
    )`,
    'the installed Firefox extension to restart after SPA navigation'
  );
  checks.spaLifecycle = true;

  const errorCategories = categorizeErrors(session.pageErrors);
  const errorCount = Object.values(errorCategories).reduce((total, count) => total + count, 0);
  assert.equal(
    errorCount,
    0,
    `Firefox deterministic fixture logged errors: ${JSON.stringify(errorCategories)}`
  );
  return {
    accessibleMessageCount: renderedCount,
    errorCategories,
    errorCount,
  };
}

async function admitPublicPlayback(
  session: FirefoxSession,
  observation: PlayerObservation,
  description: string
) {
  await session.waitFor('Boolean(document.querySelector("video"))', 'the public video element');
  Object.assign(
    observation,
    await session.evaluateJson(`(() => {
      const video = document.querySelector('video');
      video.muted = true;
      return { paused: video.paused, readyState: video.readyState };
    })()`)
  );
  await session.waitFor(
    `(() => {
      const video = document.querySelector('video');
      if (video && !video.paused && video.readyState >= 2) return true;
      const button = document.querySelector('.ytp-large-play-button');
      const rect = button?.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0 &&
        button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)));
    })()`,
    `${description} or a clickable YouTube play button`
  );
  const playPoint = await evaluate<{ x: number; y: number } | null>(
    session,
    `(() => {
    const video = document.querySelector('video');
    if (video && !video.paused && video.readyState >= 2) return null;
    const button = document.querySelector('.ytp-large-play-button');
    const rect = button?.getBoundingClientRect();
    return rect && rect.width > 0 && rect.height > 0
      ? { x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) }
      : null;
  })()`
  );
  if (playPoint) {
    observation.inputMethod = 'native-pointer';
    try {
      await session.command('input.performActions', {
        context: session.context,
        actions: [
          {
            type: 'pointer',
            id: 'acceptance-player',
            parameters: { pointerType: 'mouse' },
            actions: [
              { type: 'pointerMove', origin: 'viewport', x: playPoint.x, y: playPoint.y },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      });
    } finally {
      await session.command('input.releaseActions', { context: session.context });
    }
  }
  await session.waitFor(
    `Boolean(document.querySelector('video') &&
      !document.querySelector('video').paused && document.querySelector('video').readyState >= 2)`,
    description
  );
  observation.playbackStarted = true;
  observation.status = 'passed';
  observation.reason = null;
}

function publicContentStateExpression(expectedVideoId: string | null, isReplay: boolean) {
  return `(() => {
    const expectedVideoId = ${JSON.stringify(expectedVideoId)};
    const player = document.querySelector('#movie_player');
    const video = player?.querySelector('video.html5-main-video');
    const response = window.ytInitialPlayerResponse?.videoDetails;
    const responseVideoId = response?.videoId ?? null;
    let playerVideoId = null;
    try { playerVideoId = player?.getVideoData?.()?.video_id ?? null; } catch {}
    const adShowing = player?.classList.contains('ad-showing') ?? null;
    const videoDuration = Number.isFinite(video?.duration) ? video.duration : null;
    const metadataDuration = Number(response?.lengthSeconds) > 0
      ? Number(response.lengthSeconds) : null;
    const identityObserved = Boolean(responseVideoId || playerVideoId);
    const identityMatches = Boolean(expectedVideoId && identityObserved &&
      (!responseVideoId || responseVideoId === expectedVideoId) &&
      (!playerVideoId || playerVideoId === expectedVideoId));
    const durationMatches = !${isReplay} || videoDuration === null || metadataDuration === null ||
      Math.abs(videoDuration - metadataDuration) <= Math.max(5, metadataDuration * 0.01);
    const reason = !player || !video ? 'content-player-unavailable'
      : adShowing ? 'ad-showing'
      : video.paused !== false || !(video.readyState >= 2) ? 'content-playback-not-ready'
      : !identityObserved || !expectedVideoId ? 'content-identity-unavailable'
      : !identityMatches ? 'content-identity-mismatch'
      : !durationMatches ? 'content-duration-mismatch' : null;
    return {
      status: reason ? 'unverified' : 'passed', reason, adShowing,
      expectedVideoId, responseVideoId, playerVideoId,
      videoDuration, metadataDuration
    };
  })()`;
}

async function readPublicContentState(
  session: FirefoxSession,
  expectedVideoId: string | null,
  isReplay: boolean
) {
  return evaluate<{ status: string; reason?: string | null }>(
    session,
    publicContentStateExpression(expectedVideoId, isReplay)
  );
}

async function runLivePhase(
  session: FirefoxSession,
  liveEntries: LiveEntry[],
  output: string,
  captureConsole: (evidence: FirefoxConsolePolicyEvidence) => Promise<void>
) {
  const observations: PublicObservation[] = [];
  let firstTimeout: FirefoxBidiCommandTimeout | undefined;
  let timeoutProbe: FirefoxBidiTimeoutProbe | undefined;
  let admissionUnresponsive = false;
  let previousMarker = null;
  let previousUrl = null;
  let priorPublicCaptureIncomplete = false;
  let capturedLogCount: number | undefined;
  for (const [index, entry] of liveEntries.entries()) {
    const url = new URL(entry.url);
    const expectedVideoId =
      entry.kind === 'watch' ? url.searchParams.get('v') : url.pathname.slice(6);
    // Events arriving during capture still belong to the previous watch.
    if (index > 0) {
      priorPublicCaptureIncomplete ||=
        capturedLogCount === undefined ||
        session.pageLogs.slice(capturedLogCount).some(isTrustedTypesWorkerBlock);
    }
    capturedLogCount = undefined;
    session.clearPageLogs();
    let loaded = false;
    let state:
      | {
          videoPaused: boolean;
          videoReadyState: number;
          renderer: string;
          canvasCount: number;
          overlayCount: number;
          pageScriptCount: number;
          renderedMessageCount: number;
          settingsButtonCount: number;
          workerBridgeReady: boolean;
          timeOrigin: number;
        }
      | undefined;
    let player: PlayerObservation | undefined;
    let workerReady = false;
    let provider: Awaited<ReturnType<typeof readPublicPageState>> | undefined;
    let phase = 'navigation';
    let settingsTraceInstalled = false;
    let changedFontSize: number | undefined;
    const settingsSteps: { step: string; atMs: number }[] = [];
    const settingsStartedAt = performance.now();
    const markSettings = (step: string) => {
      settingsSteps.push({ step, atMs: performance.now() - settingsStartedAt });
    };
    const workflow: Record<
      'startup' | 'settings' | 'translation' | 'pause' | 'resume' | 'seek' | 'navigation',
      WorkflowStep
    > = {
      startup: { status: 'not-run' },
      settings: { status: 'not-run' },
      translation: { status: 'not-run' },
      pause: { status: 'not-run' },
      resume: { status: 'not-run' },
      seek: { status: 'not-run' },
      navigation: { status: 'not-run' },
    };
    try {
      await session.navigate(entry.url, { wait: 'interactive', timeoutMs: 45_000 });
      loaded = true;
      phase = 'provider';
      provider = await readPublicPageState(session);
      phase = 'playback';
      player = { status: 'unverified', reason: 'playback-not-observed' };
      await admitPublicPlayback(session, player, 'public video playback to start');
      phase = 'ad-admission';
      player.adAdmission = await admitNativePublicAd(session, entry.url, expectedVideoId);
      phase = 'render';
      await session.waitFor(
        `Boolean(${publicContentStateExpression(expectedVideoId, provider.chatMode === 'replay')}.status === 'passed' &&
          document.querySelectorAll('#${OVERLAY_ID}').length === 1 &&
          document.querySelectorAll('#${OVERLAY_ID} canvas').length === 1 &&
          document.querySelectorAll('#yt-chat-overlay-settings-button').length === 1 &&
          document.querySelectorAll('#${OVERLAY_ID} .yt-live-chat-overlay-live-region > p').length > 0 &&
          window.__ytExtensionBridge?.workerSupported === true &&
          (window.__ytExtensionBridge?.workerUrl ?? '').startsWith('blob:' + location.origin + '/')
        )`,
        'the installed Firefox extension to render public live chat',
        30_000
      );
      player.content = await readPublicContentState(
        session,
        expectedVideoId,
        provider.chatMode === 'replay'
      );
      if (player.content.status !== 'passed') {
        throw new Error(`Public content was not ready: ${player.content.reason}`);
      }
      state = await evaluate<NonNullable<typeof state>>(
        session,
        `(() => ({
        videoPaused: document.querySelector('#movie_player video.html5-main-video')?.paused ?? true,
        videoReadyState: document.querySelector('#movie_player video.html5-main-video')?.readyState ?? 0,
        renderer: document.querySelector('#yt-chat-overlay-debug')?.textContent.includes('Render: n/a')
          ? 'worker' : /Render:\\s*\\d/.test(document.querySelector('#yt-chat-overlay-debug')?.textContent ?? '') ? 'main' : 'unknown',
        canvasCount: document.querySelectorAll('#${OVERLAY_ID} canvas').length,
        overlayCount: document.querySelectorAll('#${OVERLAY_ID}').length,
        pageScriptCount: document.querySelectorAll('script[src^="moz-extension://"][src$="/page-script.js"]').length,
        renderedMessageCount: document.querySelectorAll('#${OVERLAY_ID} .yt-live-chat-overlay-live-region > p').length,
        settingsButtonCount: document.querySelectorAll('#yt-chat-overlay-settings-button').length,
        timeOrigin: performance.timeOrigin,
        workerBridgeReady: Boolean(window.__ytExtensionBridge?.workerSupported &&
          (window.__ytExtensionBridge?.workerUrl ?? '').startsWith('blob:' + location.origin + '/'))
      }))()`
      );
      workerReady = session.pageLogs.some(({ text }) =>
        text.includes('[RenderWorkerManager] renderer.worker.started')
      );
      if (
        state.overlayCount !== 1 ||
        state.canvasCount !== 1 ||
        state.settingsButtonCount !== 1 ||
        state.pageScriptCount !== 1 ||
        state.workerBridgeReady !== true ||
        state.renderedMessageCount < 1 ||
        state.videoPaused !== false ||
        state.videoReadyState < 2 ||
        (state.renderer === 'worker' && !workerReady)
      ) {
        throw new Error('The public YouTube page did not prove installed rendering');
      }
      const rendererResult = validateLiveRenderer(
        state.renderer,
        'extension',
        session.pageLogs,
        state.workerBridgeReady
      );
      provider = await readPublicPageState(session);
      workflow.startup = {
        status: provider.chatMode === 'unknown' ? 'unverified' : 'passed',
        reason: provider.chatMode === 'unknown' ? 'chat-mode-unknown' : null,
        chatMode: provider.chatMode,
        renderedMessages: state.renderedMessageCount,
      };
      if (previousMarker !== null) {
        phase = 'fresh-document-canvas-isolation';
        const freshDocumentCanvasIsolated = await evaluate<boolean>(
          session,
          `(() => {
          const canvas = document.querySelector('#${OVERLAY_ID} canvas');
          return Boolean(canvas && canvas.getAttribute('data-firefox-live-session') !== '${previousMarker}' &&
            !document.querySelector('#${OVERLAY_ID} canvas[data-firefox-live-session="${previousMarker}"]'));
        })()`
        );
        const crossWatch = previousUrl !== entry.url;
        workflow.navigation = {
          status: freshDocumentCanvasIsolated && crossWatch ? 'passed' : 'unverified',
          reason: !crossWatch
            ? 'same-public-url'
            : freshDocumentCanvasIsolated
              ? null
              : 'prior-document-canvas-marker-present',
          kind: crossWatch ? 'full-document-cross-watch' : 'full-document-reload',
          documentNavigation: 'browsingContext.navigate',
          freshDocumentCanvasIsolation: freshDocumentCanvasIsolated ? 'passed' : 'unverified',
          spaRetirement: { status: 'unverified', reason: 'full-document-navigation' },
        };
      }

      phase = 'pause';
      await session.waitFor(
        `Boolean(document.querySelector('#movie_player video.html5-main-video') &&
          !document.querySelector('#movie_player video.html5-main-video').paused &&
          document.querySelector('#movie_player video.html5-main-video').readyState >= 2)`,
        'public video playback before pausing'
      );
      workflow.pause = await evaluate<WorkflowStep>(
        session,
        `(() => {
        const video = document.querySelector('#movie_player video.html5-main-video');
        if (!video) return { status: 'unverified', reason: 'video-unavailable' };
        video.pause();
        return { status: video.paused ? 'passed' : 'unverified', paused: video.paused };
      })()`
      );
      phase = 'resume';
      workflow.resume = await evaluate<WorkflowStep>(
        session,
        `(async () => {
        const video = document.querySelector('#movie_player video.html5-main-video');
        if (!video) return { status: 'unverified', reason: 'video-unavailable' };
        try { await video.play(); }
        catch { return { status: 'unverified', reason: 'play-rejected' }; }
        return { status: video.paused ? 'unverified' : 'passed', paused: video.paused };
      })()`
      );
      phase = 'seek';
      const seekContent = await readPublicContentState(
        session,
        expectedVideoId,
        provider.chatMode === 'replay'
      );
      if (seekContent.status !== 'passed') {
        workflow.seek = { status: 'unverified', reason: seekContent.reason, content: seekContent };
        throw new Error(`Public seek content was not ready: ${seekContent.reason}`);
      }
      const seekRange = await evaluate<{
        currentTime: number;
        start: number;
        end: number;
      } | null>(
        session,
        `(() => {
        const video = document.querySelector('#movie_player video.html5-main-video');
        if (!video?.seekable.length) return null;
        const last = video.seekable.length - 1;
        return { currentTime: video.currentTime, start: video.seekable.start(last),
          end: video.seekable.end(last) };
      })()`
      );
      const seekTarget =
        seekRange &&
        selectPublicSeekTarget(seekRange, { preferBackward: provider.chatMode === 'live' });
      workflow.seek =
        seekTarget === null
          ? { status: 'unverified', reason: 'seek-range-unavailable', range: seekRange }
          : await evaluate<WorkflowStep>(
              session,
              `(async () => {
              const content = ${publicContentStateExpression(expectedVideoId, provider.chatMode === 'replay')};
              if (content.status !== 'passed') {
                return { status: 'unverified', reason: content.reason, content, seekedEvent: false };
              }
              const video = document.querySelector('#movie_player video.html5-main-video');
              if (!video) return { status: 'unverified', reason: 'video-unavailable' };
              const preSeekTime = video.currentTime;
              const last = video.seekable.length - 1;
              const range = last >= 0
                ? { start: video.seekable.start(last), end: video.seekable.end(last) } : null;
              if (!range || ${seekTarget} < range.start || ${seekTarget} > range.end) {
                return { status: 'unverified', reason: 'seek-target-out-of-range',
                  target: ${seekTarget}, range, preSeekTime, afterTime: preSeekTime,
                  seekedEvent: false };
              }
              if (Math.abs(${seekTarget} - preSeekTime) < 1) {
                return { status: 'unverified', reason: 'seek-target-no-longer-distinct',
                  target: ${seekTarget}, range, preSeekTime, afterTime: preSeekTime,
                  seekedEvent: false };
              }
              const completed = new Promise((resolve) => {
                const timeout = setTimeout(() => resolve(false), 8000);
                video.addEventListener('seeked', () => { clearTimeout(timeout); resolve(true); }, { once: true });
              });
              video.currentTime = ${seekTarget};
              const seeked = await completed;
              const afterTime = video.currentTime;
              const positionMatched = Math.abs(afterTime - ${seekTarget}) < 2;
              return { status: seeked && positionMatched ? 'passed' : 'unverified',
                reason: !seeked ? 'seeked-event-timeout' : positionMatched
                  ? null : 'seek-position-mismatch', target: ${seekTarget}, range,
                preSeekTime, afterTime, seekedEvent: seeked, currentTime: afterTime };
            })()`
            );
      workflow.seek.selectionRange = seekRange;
      workflow.seek.content ??= seekContent;
      phase = 'settings';
      workflow.settings.steps = settingsSteps;
      markSettings('open-edit-close-modal');
      settingsTraceInstalled = await session
        .evaluateJson(`(${installPublicSettingsRelayTrace.toString()})()`, 2_000)
        .then(
          (result) => result === true,
          () => false
        );
      const changed = await evaluate<{ before: string; target: string; modalClosed: boolean }>(
        session,
        `(() => {
        const button = document.querySelector('#yt-chat-overlay-settings-button');
        if (!(button instanceof HTMLButtonElement)) throw new Error('Public settings button is missing');
        button.click();
        const modal = document.querySelector('#yt-chat-overlay-settings-backdrop');
        const input = modal?.querySelector('input[name="fontSize"]');
        const close = modal?.querySelector('button[data-action="close"]');
        if (!(modal instanceof HTMLDialogElement) || !(input instanceof HTMLInputElement) ||
            !(close instanceof HTMLButtonElement) || !modal.open) {
          throw new Error('Public settings dialog is unavailable');
        }
        const before = input.value;
        const target = before === '36' ? '34' : '36';
        input.value = target;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        close.click();
        return { before, target, modalClosed: !modal.open };
      })()`
      );
      assert(
        ['34', '36'].includes(changed.target),
        'Public settings UI returned an invalid font size'
      );
      changedFontSize = Number(changed.target);
      markSettings('wait-for-effective-font-size');
      await session.waitFor(
        `window.__ytChatOverlay?.getSettings()?.fontSize === Number('${changed.target}')`,
        'public UI font size to apply'
      );
      markSettings('read-settings-relay');
      await waitForStoredPublicFontSize(session, changedFontSize);
      if (settingsTraceInstalled) {
        workflow.settings.storageRelay = await session
          .evaluateJson(stopSettingsRelayTrace, 2_000)
          .catch(() => null);
        settingsTraceInstalled = false;
      }
      const postReloadPlayback = { status: 'unverified', reason: 'playback-not-observed' };
      workflow.settings.postReloadPlayback = postReloadPlayback;
      markSettings('reload-document');
      await session.reload();
      phase = 'settings-reload-playback';
      await admitPublicPlayback(
        session,
        postReloadPlayback,
        'public video playback after settings reload'
      );
      phase = 'settings';
      markSettings('wait-for-reloaded-overlay');
      await session.waitFor(
        `Boolean(window.__ytChatOverlay && document.querySelector('#${OVERLAY_ID} canvas') &&
          document.querySelector('#yt-chat-overlay-settings-button') &&
          document.querySelectorAll('#${OVERLAY_ID} .yt-live-chat-overlay-live-region > p').length > 0)`,
        'the public overlay to reload with settings'
      );
      markSettings('wait-for-reloaded-video');
      await session.waitFor(
        `Boolean(document.querySelector('video')?.readyState >= 2)`,
        'the public video to be ready after settings reload'
      );
      markSettings('read-reloaded-settings');
      const persisted = await evaluate<{ value: string | null; effective: number | null }>(
        session,
        `(() => {
        const button = document.querySelector('#yt-chat-overlay-settings-button');
        button?.click();
        const modal = document.querySelector('#yt-chat-overlay-settings-backdrop');
        const value = modal?.querySelector('input[name="fontSize"]')?.value ?? null;
        modal?.querySelector('button[data-action="close"]')?.click();
        return { value, effective: window.__ytChatOverlay?.getSettings()?.fontSize ?? null };
      })()`
      );
      workflow.settings = {
        ...workflow.settings,
        status:
          changed.modalClosed &&
          persisted.value === changed.target &&
          persisted.effective === Number(changed.target)
            ? 'passed'
            : 'unverified',
        before: changed.before,
        target: changed.target,
        persisted,
        postReloadPlayback,
      };
      markSettings('complete');
      phase = 'translation';
      const translation = await evaluate<{
        apiExposed: boolean;
        capabilitySupported: string | null;
        capabilityText: string | null;
        runtimePhase: string | null;
        runtimeText: string | null;
        preferenceEnabled: boolean;
        preferenceUnchanged: boolean;
        service: string | null;
        originalOverlap: number;
        originalMismatch: number;
        replacementRows: number;
        nextRowObserved: boolean;
        nextRowHasText: boolean;
        nextRowEvidence: {
          snapshots: Array<Record<string, unknown>>;
          omittedSnapshots: number;
          nativeChangeCount: number;
          appChangeCount: number;
          playerChangeCount: number;
          pollCounters: 'unavailable';
        };
        canvasPresent: boolean;
        modalClosed: boolean;
      }>(session, publicTranslationProbeExpression());
      const capabilityPassed = translation.apiExposed
        ? translation.capabilitySupported === 'true' &&
          translation.capabilityText?.includes('exposes the built-in Translator API') &&
          translation.preferenceUnchanged
        : translation.capabilitySupported === 'false' &&
          translation.capabilityText?.includes('does not expose the built-in Translator API') &&
          translation.runtimePhase === 'unavailable' &&
          translation.runtimeText ===
            'Translation is inactive: this browser has no Translator API.' &&
          translation.preferenceEnabled &&
          translation.service === 'auto';
      const translationPassed =
        capabilityPassed &&
        translation.originalMismatch === 0 &&
        (translation.originalOverlap > 0 || translation.replacementRows >= 30) &&
        translation.nextRowObserved &&
        translation.nextRowHasText &&
        translation.canvasPresent &&
        translation.modalClosed;
      workflow.translation = {
        status: translationPassed ? 'passed' : 'unverified',
        reason: translationPassed
          ? null
          : !translation.nextRowObserved
            ? 'next-original-chat-render-not-observed'
            : 'translator-disposition-or-original-chat-mismatch',
        ...translation,
      };
      phase = 'capture';
      const marker = String(index + 1);
      await session.evaluateJson(`(() => {
        const canvas = document.querySelector('#${OVERLAY_ID} canvas');
        if (!canvas) throw new Error('Public overlay canvas is missing after reload');
        canvas.setAttribute('data-firefox-live-session', '${marker}');
        return true;
      })()`);
      previousMarker = marker;
      previousUrl = entry.url;
      const screenshot = `firefox-live-${String(index + 1).padStart(2, '0')}.png`;
      await writeFile(join(output, screenshot), await session.captureScreenshot());
      const pageLogs = [...session.pageLogs];
      await captureConsole({
        workerPolicyFallback: rendererResult.workerPolicyFallback,
        pageLogs,
        ...(priorPublicCaptureIncomplete ? { priorPublicCaptureIncomplete: true } : {}),
      });
      capturedLogCount = pageLogs.length;
      assert.equal(
        countUnexpectedLiveErrors(session.pageLogs, rendererResult.workerPolicyFallback),
        0,
        'The public page logged unexpected errors'
      );
      const failedStage = Object.entries(workflow).find(
        ([stage, value]) => (stage !== 'navigation' || index > 0) && value.status !== 'passed'
      );
      observations.push({
        index,
        kind: entry.kind,
        loaded: true,
        player,
        ...state,
        ...rendererResult,
        screenshot,
        workerReady,
        provider,
        workflow,
        status: failedStage ? 'unverified' : 'passed',
        ...(failedStage
          ? {
              failureCategory: `${failedStage[0]}-${failedStage[1].reason ?? 'state-not-observed'}`,
            }
          : {}),
        hostErrorCount: countYouTubeHostErrors(session.pageLogs),
        hostPolicyImageReportCount: session.pageLogs.filter(isYouTubeReportOnlyImagePolicy).length,
        unexpectedErrorCount: 0,
        errorCategories: categorizeErrors(session.pageLogs),
        errorCount: session.pageLogs.filter(({ level }) => level === 'error').length,
      });
    } catch (error) {
      if (phase.startsWith('settings') && settingsSteps.length > 0) {
        workflow.settings.failedStep = settingsSteps.at(-1)?.step;
      }
      const commandTimeout = error instanceof FirefoxBidiCommandTimeout;
      const admissionTimeout = commandTimeout && phase === 'ad-admission';
      if (admissionTimeout) {
        admissionUnresponsive = true;
        session.abandonAfterAdmissionTimeout?.();
      }
      if (commandTimeout && !firstTimeout) {
        firstTimeout = error;
        if (!admissionTimeout)
          timeoutProbe = await session.probeAfterTimeout().catch(() => undefined);
      }
      const unresponsive = admissionUnresponsive || timeoutProbe?.unresponsive === true;
      let settingsFailureState: ReturnType<typeof readPublicSettingsState> | null = null;
      if (!unresponsive && phase.startsWith('settings') && settingsSteps.length > 0) {
        if (settingsTraceInstalled) {
          workflow.settings.storageRelay = await session
            .evaluateJson(stopSettingsRelayTrace, 2_000)
            .catch(() => null);
        }
        settingsFailureState = await session
          .evaluateJson(`(${readPublicSettingsState.toString()})()`, 2_000)
          .then(
            (result) => result as ReturnType<typeof readPublicSettingsState>,
            () => null
          );
        workflow.settings.failureState = settingsFailureState;
        workflow.settings.sameDocument =
          typeof state?.timeOrigin === 'number' &&
          settingsFailureState?.timeOrigin === state.timeOrigin;
      }
      if (!unresponsive && phase === 'render' && player && !player.content) {
        player.content = await readPublicContentState(
          session,
          expectedVideoId,
          provider?.chatMode === 'replay'
        ).catch(() => null);
      }
      if (!unresponsive && loaded && player) {
        player.finalState = await session
          .evaluateJson(`(() => {
          const video = document.querySelector('video');
          return {
            paused: video?.paused ?? null,
            readyState: video?.readyState ?? null,
            networkState: video?.networkState ?? null,
            mediaErrorCode: video?.error?.code ?? null,
            playability: window.ytInitialPlayerResponse?.playabilityStatus?.status ?? null,
            playerError: document.querySelector('.ytp-error-content-wrap')?.textContent?.slice(0, 300) ?? null
          };
        })()`)
          .catch(() => null);
      }
      if (!unresponsive)
        await writeFailureScreenshot(
          session,
          output,
          `firefox-live-${String(index + 1).padStart(2, '0')}-failure.png`
        );
      const failedObservation: PublicObservation = {
        index,
        kind: entry.kind,
        loaded,
        player,
        ...(state ?? {}),
        workerReady,
        provider,
        workflow,
        phase,
        status: 'unverified',
        ...(commandTimeout && (timeoutProbe || admissionTimeout)
          ? {
              timeoutDiagnostic: {
                command: {
                  method: error.method,
                  id: error.id,
                  elapsedMs: error.elapsedMs,
                },
                ...(admissionTimeout
                  ? { status: 'admission-command-timeout' }
                  : (timeoutProbe ?? { status: 'probe-unavailable' })),
              },
            }
          : {}),
        ...(unresponsive
          ? { failureScreenshot: { status: 'not-run', reason: 'bidi-unresponsive' } }
          : {}),
        failureCategory: provider?.loginRedirect
          ? 'provider-login-redirect'
          : provider?.consentRedirect
            ? 'provider-consent-redirect'
            : provider?.playabilityStatus && provider.playabilityStatus !== 'OK'
              ? 'provider-playability-unavailable'
              : provider?.chatRendererFound === false
                ? 'provider-chat-renderer-unavailable'
                : /timed out/i.test(errorMessage(error))
                  ? `${phase}-timeout`
                  : `${phase}-error`,
        errorCategories: categorizeErrors(session.pageLogs),
        errorCount: session.pageLogs.filter(({ level }) => level === 'error').length,
        failure: describeFailure(error),
        diagnostics: firefoxErrorSamples(session.pageLogs),
      };
      observations.push(failedObservation);
      if (
        index === liveEntries.length - 1 &&
        workflow.settings.failedStep === 'read-settings-relay' &&
        settingsFailureState?.retryAvailable &&
        workflow.settings.sameDocument === true &&
        changedFontSize !== undefined
      ) {
        const artifact = `firefox-live-${String(index + 1).padStart(2, '0')}-before-settings-retry.json`;
        try {
          await writeFile(join(output, artifact), JSON.stringify(failedObservation, null, 2));
          failedObservation.settingsRetry = {
            originalFailure: artifact,
            ...(await verifyNoEditsRetry(
              session,
              settingsFailureState.timeOrigin,
              changedFontSize
            )),
          };
        } catch {
          failedObservation.settingsRetry = {
            status: 'unverified',
            reason: 'retry-readback-unavailable',
          };
        }
      }
      if (unresponsive) {
        for (let skipped = index + 1; skipped < liveEntries.length; skipped++) {
          const remaining = liveEntries[skipped];
          if (!remaining) continue;
          observations.push({
            index: skipped,
            kind: remaining.kind,
            loaded: false,
            status: 'not-run',
            reason: 'bidi-unresponsive',
          });
        }
        break;
      }
    }
  }
  return { observations, firstTimeout, timeoutProbe, admissionUnresponsive };
}

export async function runFirefoxInstallation(
  {
    root,
    output,
    executablePath,
    headless = false,
    liveUrls = [],
  }: {
    root: string;
    output: string;
    executablePath?: string;
    headless?: boolean;
    liveUrls?: unknown;
  },
  {
    launch = launchFirefoxBidi,
    observeConsole = beginFirefoxConsoleObservation,
  }: {
    launch?: (options: {
      root: string;
      executablePath: string;
      headless: boolean;
      browserConsole: boolean;
    }) => Promise<FirefoxSession>;
    observeConsole?: typeof beginFirefoxConsoleObservation;
  } = {}
) {
  assert.equal(typeof root, 'string', 'root must be the extracted bundle directory');
  assert.equal(typeof output, 'string', 'output must be an artifact directory');
  assert.equal(isAbsolute(root), true, 'root must be an absolute path');
  assert.equal(isAbsolute(output), true, 'output must be an absolute path');
  assert.equal(typeof headless, 'boolean', 'headless must be a boolean');
  const resolvedExecutable = resolveSystemFirefoxExecutable({ executablePath });
  const extensionPath = join(root, 'dist-extension-firefox');
  const manifest = await stat(join(extensionPath, 'manifest.json'));
  assert.equal(manifest.isFile(), true, 'The Firefox extension manifest is missing');
  await mkdir(output, { recursive: true });
  const liveEntries = normalizeLiveUrls(liveUrls);

  const checks: FirefoxChecks = {
    nativeBidi: false,
    extensionInstalled: false,
    extensionIdMatched: false,
    bridgeReady: false,
    workerReady: false,
    chatRendered: false,
    settingsInteraction: false,
    settingsPersisted: false,
    reloadSucceeded: false,
    spaLifecycle: false,
    deterministicErrorsAbsent: false,
    livePagesLoaded: liveEntries.length === 0 ? null : false,
    liveRenderingPassed: liveEntries.length === 0 ? null : false,
    liveWorkflowCoverage: liveEntries.length === 0 ? null : false,
    extensionUninstalled: false,
    browserClosed: false,
  };
  const diagnostics: Record<string, unknown> = {};
  let session: FirefoxSession | undefined;
  let extensionId: string | undefined;
  let stopMock: (() => Promise<void>) | undefined;
  let primaryError: unknown;
  let caught = false;
  const cleanupErrors: Error[] = [];
  let deterministic: Awaited<ReturnType<typeof runDeterministicPhase>> | undefined;
  let live: PublicObservation[] = [];
  let channelUnresponsive = false;
  let consoleObservation: Awaited<ReturnType<typeof beginFirefoxConsoleObservation>> | undefined;

  try {
    session = await launch({
      root,
      executablePath: resolvedExecutable,
      headless,
      browserConsole: true,
    });
    checks.nativeBidi = true;
    const activeConsoleObservation = await observeConsole(session, root, output);
    consoleObservation = activeConsoleObservation;
    stopMock = await session.startMockYouTube({
      chatResponseJson: CHAT_RESPONSE_JSON,
      nonWatchHtml: NON_WATCH_HTML,
      watchHtml: WATCH_HTML,
    });
    extensionId = await session.installExtension(extensionPath);
    checks.extensionInstalled = true;
    assert.equal(extensionId, EXTENSION_ID, 'Firefox installed an unexpected extension id');
    checks.extensionIdMatched = true;
    await consoleObservation.bindCandidate(extensionId);
    deterministic = await runDeterministicPhase(session, checks, diagnostics);
    checks.deterministicErrorsAbsent = true;
    await consoleObservation.capture('after-deterministic');

    await stopMock();
    stopMock = undefined;
    const liveResult = await runLivePhase(session, liveEntries, output, (evidence) =>
      activeConsoleObservation.capture('public-capture', evidence)
    );
    live = liveResult.observations;
    if (liveResult.admissionUnresponsive) {
      channelUnresponsive = true;
    }
    if (liveResult.timeoutProbe) {
      diagnostics.bidiTimeout = {
        command: liveResult.firstTimeout
          ? {
              method: liveResult.firstTimeout.method,
              id: liveResult.firstTimeout.id,
              elapsedMs: liveResult.firstTimeout.elapsedMs,
            }
          : null,
        ...liveResult.timeoutProbe,
      };
      channelUnresponsive =
        liveResult.admissionUnresponsive || liveResult.timeoutProbe.unresponsive;
    } else if (liveResult.firstTimeout) {
      diagnostics.bidiTimeout = {
        command: {
          method: liveResult.firstTimeout.method,
          id: liveResult.firstTimeout.id,
          elapsedMs: liveResult.firstTimeout.elapsedMs,
        },
        status: liveResult.admissionUnresponsive
          ? 'admission-command-timeout'
          : 'probe-unavailable',
      };
    }
    if (liveResult.firstTimeout) throw liveResult.firstTimeout;
    if (liveEntries.length > 0) {
      checks.livePagesLoaded =
        live.length === liveEntries.length && live.every(({ loaded }) => loaded);
      checks.liveRenderingPassed =
        live.length === liveEntries.length && live.every(({ status }) => status === 'passed');
      if (checks.liveRenderingPassed) {
        requireFirefoxPublicCoverage(live);
        checks.liveWorkflowCoverage = true;
      }
      assert.equal(
        checks.liveRenderingPassed && checks.liveWorkflowCoverage,
        true,
        'A public YouTube page did not prove installed rendering and workflow coverage'
      );
    }
  } catch (error) {
    caught = true;
    primaryError = error;
    if (error instanceof FirefoxBidiCommandTimeout && session && !diagnostics.bidiTimeout) {
      const probe = await session.probeAfterTimeout().catch(() => undefined);
      diagnostics.bidiTimeout = {
        command: { method: error.method, id: error.id, elapsedMs: error.elapsedMs },
        ...(probe ?? { status: 'probe-unavailable' }),
      };
      channelUnresponsive = probe?.unresponsive === true;
    }
    if (!checks.deterministicErrorsAbsent && session)
      diagnostics.errorLogs = firefoxErrorSamples(session.pageLogs);
    if (session && !channelUnresponsive) {
      await writeFailureScreenshot(session, output, 'firefox-extension-failure.png');
    } else if (session) {
      diagnostics.failureScreenshot = { status: 'not-run', reason: 'bidi-unresponsive' };
    }
  } finally {
    if (consoleObservation) {
      if (!channelUnresponsive) {
        try {
          await consoleObservation.capture('before-uninstall');
        } catch (error) {
          cleanupErrors.push(new Error(`Firefox console capture failed: ${errorMessage(error)}`));
        }
      }
      try {
        diagnostics.consoleObservation = await consoleObservation.finish();
      } catch (error) {
        cleanupErrors.push(new Error(`Firefox console observation failed: ${errorMessage(error)}`));
      }
    }
    if (session?.observedLogs) {
      const pageLogEvidence = {
        entries: session.observedLogs.map((entry) => ({
          ...entry,
          text: redactDiagnosticText(entry.text),
        })),
        omitted: session.omittedLogCount ?? 0,
      };
      try {
        await writeFile(
          join(output, 'firefox-page-console.json'),
          `${JSON.stringify(pageLogEvidence, null, 2)}\n`
        );
      } catch (error) {
        cleanupErrors.push(
          new Error(`Failed to retain Firefox page console evidence: ${errorMessage(error)}`)
        );
      }
      if (pageLogEvidence.omitted > 0)
        cleanupErrors.push(new Error('Firefox page console evidence overflowed'));
    }
    if (stopMock && channelUnresponsive) {
      diagnostics.fixtureInterceptRemoval = { status: 'not-run', reason: 'bidi-unresponsive' };
    } else if (stopMock) {
      try {
        await stopMock();
      } catch (error) {
        cleanupErrors.push(
          new Error(`Failed to remove the fixture intercept: ${errorMessage(error)}`)
        );
      }
    }
    if (session && extensionId && channelUnresponsive) {
      diagnostics.extensionUninstall = { status: 'not-run', reason: 'bidi-unresponsive' };
    } else if (session && extensionId) {
      try {
        await session.uninstallExtension(extensionId);
        checks.extensionUninstalled = true;
      } catch (error) {
        cleanupErrors.push(
          new Error(`Failed to uninstall the Firefox extension: ${errorMessage(error)}`)
        );
      }
    }
    if (session) {
      try {
        await session.close();
        checks.browserClosed = true;
      } catch (error) {
        cleanupErrors.push(
          new Error(`Failed to close the Firefox session: ${errorMessage(error)}`, { cause: error })
        );
      }
    }
  }

  const result = {
    status: caught || cleanupErrors.length > 0 ? 'failed' : 'passed',
    errors: (caught ? [primaryError, ...cleanupErrors] : cleanupErrors).map((error) =>
      describeFailure(error)
    ),
    checks,
    observations: {
      browser: {
        name: session?.browserName ?? null,
        version: session?.browserVersion ?? null,
        platform: session?.platformName ?? null,
      },
      deterministic,
      diagnostics,
      execution: {
        headed: !headless,
        livePageCount: live.length,
      },
      live,
    },
  };
  try {
    await writeFile(
      join(output, 'firefox-installation-result.json'),
      JSON.stringify(result, null, 2)
    );
  } catch (error) {
    cleanupErrors.push(
      new Error(`Failed to persist Firefox installation result: ${errorMessage(error)}`)
    );
  }
  if (caught && cleanupErrors.length > 0) {
    throw new AggregateError(
      [primaryError, ...cleanupErrors],
      'Firefox installation validation failed'
    );
  }
  if (caught) throw primaryError;
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, 'Firefox installation cleanup failed');
  }
  return result;
}
