// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { BrowserContext } from '@playwright/test';

import { createMockWatchHtml } from './profile.ts';

const origin = 'https://www.youtube.com';
const chat = '/youtubei/v1/live_chat/get_live_chat_replay';
const player = '#yt-live-chat-overlay canvas';
const region = '.yt-live-chat-overlay-live-region > p[data-message-id]';
const holdMs = 1100;
const retryMs = 5000;
const scenario = 'replay-rewind-retry';
const selectorName = scenario + '.json';

type Selection = { comparisonOnly: boolean };
type Telemetry = {
  workers: number;
  ready: number;
  canvasTransferred: boolean;
  ids: string[];
  batches: Array<{ epoch: number; sequence: number; ids: string[] }>;
  receipts: Array<{ epoch: number; sequence: number; admitted: number }>;
  clearedEpochs: number[];
  replayStartDraws: string[];
  ack: number;
  terminated: number;
  destroy: number;
  ackBeforeTerminate: boolean;
};
type RequestEvidence = {
  token: string;
  phase: 'before-rewind' | 'rewind';
  outcome: string;
  started: number;
  settled: number | null;
  requestHasSeekOffset: boolean;
};
type CaseEvidence = {
  chain: 'advanced' | 'terminal';
  requests: RequestEvidence[];
  pageErrors: string[];
  visibleIds: Partial<Record<'initial' | 'later' | 'after', string[]>>;
  peakPending: number;
  peakPendingRewind: number;
  diagnosticLogs: string[];
  initialTextBefore?: string;
  initialTextAfter?: string;
  requestsBeforeFailureRelease?: string[];
  postRewindRequests?: Array<{ token: string; outcome: string; startedWhileFirstHeld: boolean }>;
  retryObserved?: boolean;
  rewindPassed?: boolean;
  overlayStopped?: boolean;
  pageClosed?: boolean;
  worker?: Telemetry;
};
declare global {
  interface Window {
    __rewindWorker?: Telemetry;
    __resumeFixtureVideo?: () => void;
  }
}

export async function readReplayRewindSelector(root: string): Promise<Selection | null> {
  const directory = join(root, 'validation/windows/inputs');
  let source: string;
  try {
    source = await readFile(join(directory, selectorName), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const value: unknown = JSON.parse(source);
  const comparisonOnly =
    value !== null &&
    typeof value === 'object' &&
    'comparisonOnly' in value &&
    value.comparisonOnly === true;
  assert.deepEqual(value, comparisonOnly ? { scenario, comparisonOnly: true } : { scenario });
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.endsWith('.json')),
    [selectorName]
  );
  return { comparisonOnly };
}

function preparePage(videoId: string) {
  const telemetry: Telemetry = {
    workers: 0,
    ready: 0,
    canvasTransferred: false,
    ids: [],
    batches: [],
    receipts: [],
    clearedEpochs: [],
    replayStartDraws: [],
    ack: 0,
    terminated: 0,
    destroy: 0,
    ackBeforeTerminate: false,
  };
  window.__rewindWorker = telemetry;
  const NativeWorker = window.Worker;
  window.Worker = new Proxy(NativeWorker, {
    construct(target, args: [string | URL, WorkerOptions?], newTarget) {
      const worker = Reflect.construct(target, args, newTarget) as Worker;
      if (String(args[0]) !== window.__ytExtensionBridge?.workerUrl) return worker;
      telemetry.workers++;
      worker.addEventListener('message', (event: MessageEvent<unknown>) => {
        const message = event.data;
        if (!message || typeof message !== 'object' || !('type' in message)) return;
        if (
          message.type === 'liveRegionSnippets' &&
          'messages' in message &&
          Array.isArray(message.messages)
        ) {
          for (const item of message.messages as unknown[]) {
            if (
              item &&
              typeof item === 'object' &&
              'id' in item &&
              item.id === 'replay-start' &&
              'text' in item &&
              typeof item.text === 'string' &&
              !telemetry.replayStartDraws.includes(item.text)
            ) {
              telemetry.replayStartDraws.push(item.text);
            }
          }
        }
        if (message.type === 'ready') telemetry.ready++;
        if (message.type === 'ack') telemetry.ack++;
        if (
          message.type === 'batchReceipt' &&
          'epoch' in message &&
          'batchSequence' in message &&
          'admittedMessages' in message &&
          typeof message.epoch === 'number' &&
          typeof message.batchSequence === 'number' &&
          typeof message.admittedMessages === 'number' &&
          telemetry.receipts.length < 24
        ) {
          telemetry.receipts.push({
            epoch: message.epoch,
            sequence: message.batchSequence,
            admitted: message.admittedMessages,
          });
        }
        if (
          message.type === 'clearStateAck' &&
          'epoch' in message &&
          typeof message.epoch === 'number' &&
          telemetry.clearedEpochs.length < 16
        )
          telemetry.clearedEpochs.push(message.epoch);
      });
      const nativePostMessage = worker.postMessage.bind(worker);
      worker.postMessage = ((
        message: unknown,
        transfer?: Transferable[] | StructuredSerializeOptions
      ) => {
        if (transfer === undefined) nativePostMessage(message);
        else if (Array.isArray(transfer)) nativePostMessage(message, transfer);
        else nativePostMessage(message, transfer);
        if (!message || typeof message !== 'object' || !('type' in message)) return;
        if (message.type === 'destroy') telemetry.destroy++;
        if (message.type === 'init' && 'canvas' in message) {
          telemetry.canvasTransferred =
            message.canvas instanceof OffscreenCanvas &&
            Array.isArray(transfer) &&
            transfer.includes(message.canvas);
        }
        if (
          message.type === 'addMessages' &&
          'messages' in message &&
          Array.isArray(message.messages)
        ) {
          const ids = (message.messages as unknown[]).flatMap((item) =>
            item && typeof item === 'object' && 'id' in item && typeof item.id === 'string'
              ? [item.id]
              : []
          );
          if (telemetry.ids.length < 16) telemetry.ids.push(...ids);
          if (
            'epoch' in message &&
            'batchSequence' in message &&
            typeof message.epoch === 'number' &&
            typeof message.batchSequence === 'number' &&
            telemetry.batches.length < 16
          ) {
            telemetry.batches.push({ epoch: message.epoch, sequence: message.batchSequence, ids });
          }
        }
      }) as Worker['postMessage'];
      const nativeTerminate = worker.terminate.bind(worker);
      worker.terminate = () => {
        telemetry.ackBeforeTerminate = telemetry.ack === 1 && telemetry.destroy === 1;
        nativeTerminate();
        telemetry.terminated++;
      };
      return worker;
    },
  });
  let now = 0;
  let paused = true;
  window.__resumeFixtureVideo = () => {
    paused = false;
  };
  Object.defineProperties(HTMLMediaElement.prototype, {
    currentTime: {
      configurable: true,
      get: () => now,
      set: (value) => {
        now = value;
      },
    },
    paused: { configurable: true, get: () => paused },
  });
  window.ytcfg = {
    data_: {
      INNERTUBE_API_KEY: 'fixture-only',
      INNERTUBE_CONTEXT_CLIENT_NAME: '1',
      INNERTUBE_CONTEXT_CLIENT_VERSION: '2.20260901.00.00',
      INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20260901.00.00' } },
    },
  };
  window.ytInitialData = {
    currentVideoEndpoint: { watchEndpoint: { videoId } },
    contents: {
      twoColumnWatchNextResults: {
        conversationBar: {
          liveChatRenderer: {
            isReplay: true,
            continuations: [{ liveChatReplayContinuationData: { continuation: 'initial' } }],
          },
        },
      },
    },
  };
}

function message(id: string, offsetMs: number, text = 'Fixture for ' + id) {
  return {
    replayChatItemAction: {
      videoOffsetTimeMsec: offsetMs,
      actions: [
        {
          addChatItemAction: {
            item: {
              liveChatTextMessageRenderer: {
                id,
                authorName: { simpleText: id + '-author' },
                message: { runs: [{ text }] },
              },
            },
          },
        },
      ],
    },
  };
}

function response(actions: ReturnType<typeof message>[], next: string | null) {
  return {
    continuationContents: {
      liveChatContinuation: {
        actions,
        continuations: next ? [{ liveChatReplayContinuationData: { continuation: next } }] : [],
      },
    },
  };
}

async function verifyCase(
  context: BrowserContext,
  html: string,
  extensionId: string,
  chain: CaseEvidence['chain'],
  record: CaseEvidence
) {
  const page = await context.newPage();
  const videoId = 'replay-probe-' + chain;
  const watch = origin + '/watch?v=' + videoId;
  let phase: RequestEvidence['phase'] = 'before-rewind';
  let pending = 0;
  let pendingRewind = 0;
  let priorPageServed = false;
  const rewind = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finishedPrior = Promise.withResolvers<void>();
  const observations = record.visibleIds;
  try {
    page.on('pageerror', (error) => record.pageErrors.push(error.message));
    page.on('console', (line) => {
      if (record.diagnosticLogs.length < 70) record.diagnosticLogs.push(line.text().slice(0, 400));
    });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === 'chrome-extension:' && url.hostname === extensionId)
        return route.continue();
      if (url.origin === origin && url.pathname === '/favicon.ico')
        return route.fulfill({ status: 204 });
      if (url.href === watch) {
        await route.fulfill({ contentType: 'text/html', body: html });
        return;
      }
      if (url.origin !== origin || url.pathname !== chat) {
        await route.abort('blockedbyclient');
        return;
      }

      const request = route.request().postDataJSON() as {
        continuation: string;
        currentPlayerState?: { playerOffsetMs?: string };
      };
      const token = request.continuation;
      const started = performance.now();
      const stage = phase;
      const entry: RequestEvidence = {
        token,
        phase: stage,
        outcome: '',
        started,
        settled: null,
        requestHasSeekOffset: request.currentPlayerState?.playerOffsetMs !== undefined,
      };
      record.requests.push(entry);
      pending += 1;
      record.peakPending = Math.max(record.peakPending, pending);
      if (stage === 'rewind') {
        pendingRewind += 1;
        record.peakPendingRewind = Math.max(record.peakPendingRewind, pendingRewind);
      }
      try {
        let payload;
        if (stage === 'before-rewind') {
          const next = chain === 'terminal' ? null : 'advanced';
          if (token === 'initial') {
            entry.outcome = 'initial-page';
            payload = response([message('replay-start', 0, 'Initial before rewind')], 'next');
          } else if (token === 'next') {
            entry.outcome = chain === 'terminal' ? 'terminal-page' : 'advanced-page';
            payload = response(
              [message('replay-later', 10000), message('future-control', 60000)],
              next
            );
            priorPageServed = true;
          } else {
            entry.outcome = 'old-chain';
            payload = response([], next);
          }
        } else if (!record.requests.some((request) => request.outcome === 'first-rewind-failure')) {
          entry.outcome = 'first-rewind-failure';
          rewind.resolve();
          await release.promise;
          payload = {};
        } else if (token === 'initial') {
          entry.outcome = 'retry-initial-page';
          payload = response([message('replay-start', 0, 'Initial from successful retry')], null);
        } else {
          entry.outcome = 'retry-advanced-page';
          payload = response([], null);
        }
        await route.fulfill({ status: 200, json: payload });
      } finally {
        entry.settled = performance.now();
        pending -= 1;
        if (stage === 'rewind') pendingRewind -= 1;
        if (priorPageServed && !pending) finishedPrior.resolve();
      }
    });
    await page.addInitScript(preparePage, videoId);
    await page.goto(watch, { waitUntil: 'domcontentloaded' });
    await page.locator(player).waitFor({ state: 'attached', timeout: 15000 });
    await page.waitForFunction(
      () => typeof window.__ytChatOverlay?.getSettings === 'function',
      undefined,
      { timeout: 8000 }
    );
    await page.evaluate(() => {
      if (!window.__resumeFixtureVideo) throw new Error('Video fixture unavailable');
      window.__resumeFixtureVideo();
      document.querySelector('video')?.dispatchEvent(new Event('play'));
    });
    await page.waitForFunction(
      () =>
        window.__rewindWorker?.ready === 1 &&
        window.__rewindWorker.canvasTransferred &&
        window.__ytExtensionBridge?.workerSupported === true
    );
    const row = (id: string) => page.locator(region + '[data-message-id="' + id + '"]');
    const ids = () =>
      page
        .locator(region)
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-message-id') ?? ''));
    await row('replay-start').waitFor({ state: 'attached', timeout: 8000 });
    observations.initial = await ids();
    record.initialTextBefore = (await row('replay-start').textContent()) ?? '';
    assert(record.initialTextBefore.includes('Initial before rewind'));
    await Promise.race([
      finishedPrior.promise,
      delay(8000).then(() => {
        throw new Error('Sequential next page was not served');
      }),
    ]);
    await page.evaluate(() => {
      const video = document.querySelector('video');
      if (!video) throw new Error('Fixture video missing');
      video.currentTime = 10;
    });
    await row('replay-later').waitFor({ state: 'attached', timeout: 8000 });
    observations.later = await ids();
    assert.deepEqual(observations.initial, ['replay-start']);
    assert.deepEqual(observations.later, ['replay-start', 'replay-later']);

    phase = 'rewind';
    await page.evaluate(() => {
      const video = document.querySelector('video');
      if (!video) throw new Error('Fixture video missing');
      video.currentTime = 0;
      video.dispatchEvent(new Event('seeked'));
    });
    await Promise.race([
      rewind.promise,
      delay(5000).then(() => {
        throw new Error('First rewind request did not start');
      }),
    ]);
    await delay(holdMs);
    record.requestsBeforeFailureRelease = record.requests
      .filter((request) => request.phase === 'rewind')
      .map((request) => request.token);
    const failureReleasedAt = performance.now();
    release.resolve();
    try {
      await row('replay-start')
        .filter({ hasText: 'Initial from successful retry' })
        .waitFor({ state: 'attached', timeout: retryMs });
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
    }
    observations.after = await ids();
    record.initialTextAfter = (await row('replay-start').textContent()) ?? '';
    record.retryObserved = record.initialTextAfter.includes('Initial from successful retry');
    record.postRewindRequests = record.requests
      .filter((request) => request.phase === 'rewind')
      .map(({ token, outcome, started }) => ({
        token,
        outcome,
        startedWhileFirstHeld: started < failureReleasedAt,
      }));
    record.rewindPassed =
      JSON.stringify(record.requestsBeforeFailureRelease) === '["initial"]' &&
      JSON.stringify(record.postRewindRequests.map(({ token }) => token)) ===
        '["initial","initial"]' &&
      record.peakPendingRewind === 1 &&
      record.retryObserved;
    assert.equal(observations.after.includes('future-control'), false);
    assert.deepEqual(record.pageErrors, []);
    await page.evaluate(async () => {
      if (!window.__ytChatOverlay) throw new Error('Overlay stop handle missing');
      await window.__ytChatOverlay.stop();
    });
    await page.locator(player).waitFor({ state: 'detached', timeout: 8000 });
    record.overlayStopped = true;
    assert(record.requests.every((request) => !request.requestHasSeekOffset));
    assert.deepEqual(record.requestsBeforeFailureRelease, ['initial']);
    assert.equal(record.peakPending, 1);
    await page.waitForFunction(
      () => window.__rewindWorker?.ack === 1 && window.__rewindWorker.terminated === 1
    );
    record.worker = await page.evaluate(() => {
      if (!window.__rewindWorker) throw new Error('Worker witness missing');
      return window.__rewindWorker;
    });
    assert.equal(record.worker.workers, 1);
    assert.equal(record.worker.ackBeforeTerminate, true);
    assert.deepEqual(
      record.worker.ids,
      record.rewindPassed
        ? ['replay-start', 'replay-later', 'replay-start']
        : ['replay-start', 'replay-later']
    );
    assert.deepEqual(
      record.worker.replayStartDraws,
      record.rewindPassed
        ? ['Initial before rewind', 'Initial from successful retry']
        : ['Initial before rewind']
    );
    assert.deepEqual(
      record.worker.batches.flatMap(({ ids }) => ids),
      record.worker.ids
    );
    for (const batch of record.worker.batches) {
      // The Worker also sends zero-admission capacity updates when it drains the queue.
      const admitted: Telemetry['receipts'] = record.worker.receipts.filter(
        (receipt) =>
          receipt.admitted > 0 &&
          receipt.epoch === batch.epoch &&
          receipt.sequence === batch.sequence
      );
      assert.deepEqual(
        admitted.map((receipt) => receipt.admitted),
        [batch.ids.length]
      );
    }
    if (record.rewindPassed) {
      const first = record.worker.batches[0];
      const retry = record.worker.batches.at(-1);
      assert(first && retry && retry.epoch > first.epoch);
      assert(record.worker.clearedEpochs.includes(retry.epoch));
    }
  } finally {
    release.resolve();
    await page.close();
    record.pageClosed = true;
  }
}

export async function runReplayRewindRetry(
  context: BrowserContext,
  root: string,
  output: string,
  extensionId: string,
  selection: Selection
) {
  assert.match(extensionId, /^[a-p]{32}$/u);
  const html = createMockWatchHtml(await readFile(join(root, 'test/visual/preview.html'), 'utf8'));
  const record = {
    status: 'failed',
    comparisonOnly: selection.comparisonOnly,
    extensionId,
    holdMs,
    retryMs,
    cases: [] as CaseEvidence[],
  };
  try {
    for (const chain of ['advanced', 'terminal'] as const) {
      const item: CaseEvidence = {
        chain,
        requests: [],
        visibleIds: {},
        pageErrors: [],
        diagnosticLogs: [],
        peakPending: 0,
        peakPendingRewind: 0,
      };
      record.cases.push(item);
      await verifyCase(context, html, extensionId, chain, item);
      assert.equal(item.rewindPassed, !selection.comparisonOnly);
      if (selection.comparisonOnly) {
        assert.deepEqual(
          item.postRewindRequests?.map(({ token }) => token),
          chain === 'advanced' ? ['initial', 'advanced'] : ['initial']
        );
        assert.equal(item.retryObserved, false);
      }
    }
    record.status = selection.comparisonOnly ? 'reproduced' : 'passed';
    return record;
  } finally {
    await writeFile(join(output, scenario + '.json'), JSON.stringify(record, null, 2));
  }
}
