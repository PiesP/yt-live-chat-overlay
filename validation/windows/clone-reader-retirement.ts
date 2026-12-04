// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { BrowserContext } from '@playwright/test';

import { createMockWatchHtml } from './profile.ts';

const SCENARIO = 'clone-reader-retirement';
const SELECTOR = SCENARIO + '.json';
const WATCH_URL = 'https://www.youtube.com/watch?v=windowsCloneReader';
const CHAT_PATH = '/youtubei/v1/live_chat/get_live_chat';
const ORIGINAL = '{"old-session":"unchanged"}';

type Selection = { comparisonOnly: boolean };
type HeldResponse = {
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  clone: Response | null;
  hostResponse: Response | null;
  sourceCancels: number;
  response: Response;
  originalFetch: typeof window.fetch;
  installedFetch: typeof window.fetch | null;
};

declare global {
  interface Window {
    __ytHeldResponse?: HeldResponse;
  }
}

export async function readCloneReaderSelector(root: string): Promise<Selection | null> {
  const directory = join(root, 'validation/windows/inputs');
  let input: string;
  try {
    input = await readFile(join(directory, SELECTOR), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const value: unknown = JSON.parse(input);
  const comparisonOnly =
    value !== null &&
    typeof value === 'object' &&
    'comparisonOnly' in value &&
    value.comparisonOnly === true;
  assert.deepEqual(
    value,
    comparisonOnly ? { scenario: SCENARIO, comparisonOnly: true } : { scenario: SCENARIO }
  );
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.endsWith('.json')),
    [SELECTOR]
  );
  return { comparisonOnly };
}

function prepareHeldResponse(path: string) {
  Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
    configurable: true,
    get: () => false,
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
    currentVideoEndpoint: { watchEndpoint: { videoId: 'windowsCloneReader' } },
    contents: {
      twoColumnWatchNextResults: {
        conversationBar: {
          liveChatRenderer: {
            isReplay: false,
            continuations: [
              { timedContinuationData: { continuation: 'initial', timeoutMs: 30000 } },
            ],
          },
        },
      },
    },
  };

  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const body = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
      started.enqueue(encoder.encode('{"old-session":"'));
    },
    cancel() {
      owned.sourceCancels++;
    },
  });
  const response = new Response(body, { headers: { 'content-type': 'application/json' } });
  const clone = response.clone.bind(response);
  response.clone = () => (owned.clone = clone());
  const nativeFetch = window.fetch.bind(window);
  const owned: HeldResponse = {
    controller,
    clone: null,
    hostResponse: null,
    sourceCancels: 0,
    response,
    originalFetch: (input, options) =>
      typeof input === 'string' && input === location.origin + path + '?ownedReader=1'
        ? Promise.resolve(response)
        : nativeFetch(input, options),
    installedFetch: null,
  };
  window.__ytHeldResponse = owned;
  window.fetch = owned.originalFetch;
}

export async function runCloneReaderRetirement(
  context: BrowserContext,
  root: string,
  output: string,
  extensionId: string,
  selection: Selection
) {
  assert.match(extensionId, /^[a-p]{32}$/u);
  const html = createMockWatchHtml(await readFile(join(root, 'test/visual/preview.html'), 'utf8'));
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const workerUrls: string[] = [];
  const record = {
    status: 'failed' as 'failed' | 'passed' | 'reproduced',
    comparisonOnly: selection.comparisonOnly,
    extensionId,
    bridgeObserved: false,
    originalIdentityPreserved: false,
    pendingReaderObserved: false,
    oldSessionRemoved: false,
    unlockedBeforeRelease: false,
    cloneEofBeforeRelease: null as boolean | null,
    originalOpenDuringCheck: false,
    cloneLockedImmediatelyBeforeRelease: null as boolean | null,
    originalBytes: [] as number[],
    sourceCancels: -1,
    unlockedAfterRelease: false,
    nextWrapperReady: false,
    pageClosed: false,
    pageErrors,
    workerUrls,
  };
  try {
    page.on('pageerror', (error) => {
      if (pageErrors.length < 20) pageErrors.push(error.message);
    });
    page.on('worker', (worker) => {
      if (workerUrls.length < 8) workerUrls.push(worker.url());
    });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === 'chrome-extension:' && url.hostname === extensionId)
        return route.continue();
      if (url.href === WATCH_URL) return route.fulfill({ contentType: 'text/html', body: html });
      if (url.origin === 'https://www.youtube.com' && url.pathname === '/favicon.ico')
        return route.fulfill({ status: 204 });
      if (url.origin === 'https://www.youtube.com' && url.pathname === CHAT_PATH) {
        return route.fulfill({
          json: {
            continuationContents: {
              liveChatContinuation: {
                actions: [],
                continuations: [
                  { timedContinuationData: { continuation: 'next', timeoutMs: 30000 } },
                ],
              },
            },
          },
        });
      }
      return route.abort('blockedbyclient');
    });
    await page.addInitScript(prepareHeldResponse, CHAT_PATH);
    await page.goto(WATCH_URL, { waitUntil: 'domcontentloaded' });
    const canvas = page.locator('#yt-live-chat-overlay canvas');
    await canvas.waitFor({ state: 'attached', timeout: 15000 });
    await page.waitForFunction(() => Boolean(window.__ytExtensionBridge?.workerSupported));
    record.bridgeObserved = true;
    record.originalIdentityPreserved = await page.evaluate(async (path) => {
      const owned = window.__ytHeldResponse;
      if (!owned) throw new Error('Held Response fixture was not installed');
      owned.installedFetch = window.fetch;
      owned.hostResponse = await window.fetch(location.origin + path + '?ownedReader=1');
      return owned.installedFetch !== owned.originalFetch && owned.hostResponse === owned.response;
    }, CHAT_PATH);
    assert.equal(record.originalIdentityPreserved, true);
    await page.waitForFunction(
      () => {
        const owned = window.__ytHeldResponse;
        return Boolean(
          owned?.controller && owned.clone?.body?.locked && !owned.response.body?.locked
        );
      },
      undefined,
      { timeout: 7000 }
    );
    record.pendingReaderObserved = true;
    await page.evaluate(() => {
      history.pushState({}, '', '/feed/subscriptions');
      window.dispatchEvent(new Event('yt-navigate-finish'));
    });
    await canvas.waitFor({ state: 'detached', timeout: 12000 });
    record.oldSessionRemoved = true;
    try {
      await page.waitForFunction(
        () => {
          const owned = window.__ytHeldResponse;
          return Boolean(owned?.controller && owned.clone?.body && !owned.clone.body.locked);
        },
        undefined,
        { timeout: 7000 }
      );
      record.unlockedBeforeRelease = true;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
    }
    Object.assign(
      record,
      await page.evaluate(async (unlocked) => {
        const owned = window.__ytHeldResponse;
        if (!owned) throw new Error('Held Response fixture was not installed');
        const { controller, hostResponse } = owned;
        if (!controller || !hostResponse) throw new Error('Original Response is no longer held');
        const originalOpenDuringCheck = true;
        let cloneEofBeforeRelease: boolean | null = null;
        if (unlocked) {
          const reader = owned.clone?.body?.getReader();
          if (!reader) throw new Error('Observed clone has no body reader');
          let timeout = 0;
          try {
            cloneEofBeforeRelease = await Promise.race([
              reader.read().then(({ done }) => done),
              new Promise<false>((resolve) => {
                timeout = window.setTimeout(() => resolve(false), 1000);
              }),
            ]);
          } finally {
            window.clearTimeout(timeout);
            reader.releaseLock();
          }
        }
        const cloneLockedImmediatelyBeforeRelease = owned.clone?.body?.locked ?? null;
        controller.enqueue(new TextEncoder().encode('unchanged"}'));
        controller.close();
        owned.controller = null;
        return {
          originalOpenDuringCheck,
          cloneLockedImmediatelyBeforeRelease,
          cloneEofBeforeRelease,
          originalBytes: [...new Uint8Array(await hostResponse.arrayBuffer())],
          sourceCancels: owned.sourceCancels,
        };
      }, record.unlockedBeforeRelease)
    );
    assert.equal(record.originalOpenDuringCheck, true);
    assert.deepEqual(record.originalBytes, [...Buffer.from(ORIGINAL)]);
    assert.equal(record.sourceCancels, 0);
    await page.waitForFunction(
      () => window.__ytHeldResponse?.clone?.body?.locked === false,
      undefined,
      { timeout: 7000 }
    );
    record.unlockedAfterRelease = true;
    await page.evaluate(() => {
      window.ytInitialData = {
        ...window.ytInitialData,
        currentVideoEndpoint: { watchEndpoint: { videoId: 'windowsCloneReaderNext' } },
      };
      history.pushState({}, '', '/watch?v=windowsCloneReaderNext');
      window.dispatchEvent(new Event('yt-navigate-finish'));
    });
    await canvas.waitFor({ state: 'attached', timeout: 12000 });
    await page.waitForFunction(
      () => {
        const owned = window.__ytHeldResponse;
        return Boolean(
          owned && window.fetch !== owned.installedFetch && window.fetch !== owned.originalFetch
        );
      },
      undefined,
      { timeout: 7000 }
    );
    record.nextWrapperReady = await page.evaluate(async (path) => {
      const owned = window.__ytHeldResponse;
      if (!owned) throw new Error('Held Response fixture was not installed');
      const nextWrapper = window.fetch;
      if (nextWrapper === owned.installedFetch || nextWrapper === owned.originalFetch) return false;
      const reply = await nextWrapper.call(window, location.origin + path + '?next=1');
      return reply.ok && window.fetch === nextWrapper;
    }, CHAT_PATH);
    assert.equal(record.nextWrapperReady, true);
    assert.deepEqual(pageErrors, []);
    assert.equal(record.unlockedBeforeRelease, !selection.comparisonOnly);
    assert.equal(record.cloneLockedImmediatelyBeforeRelease, selection.comparisonOnly);
    assert.equal(record.cloneEofBeforeRelease, selection.comparisonOnly ? null : true);
    record.status = selection.comparisonOnly ? 'reproduced' : 'passed';
    return record;
  } finally {
    try {
      await page.close();
      record.pageClosed = true;
    } finally {
      await writeFile(join(output, SCENARIO + '.json'), JSON.stringify(record, null, 2));
    }
  }
}
