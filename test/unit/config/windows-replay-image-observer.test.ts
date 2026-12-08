// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Page } from '@playwright/test';
import { describe, expect, it, vi } from 'vite-plus/test';

import {
  matchReplayCompositor,
  matchReplayImageRequest,
  ReplayImageObserver,
} from '../../../validation/windows/replay-image-observer.ts';
import {
  readReplayImageProbe,
  replayWatchId,
  stopReplayImageProbe,
} from '../../../validation/windows/replay-image-page.ts';
import type { ReplayImageSnapshot } from '../../../validation/windows/replay-image-page.ts';

const source = 'https://yt3.ggpht.com/owned-image';
const frame = { frame: 'frame-1', loader: 'loader-1' };
const scope = { ...frame, watch: 'watch1', document: 1000 };
const image = {
  id: 1,
  generation: 1,
  watch: 'watch1',
  epoch: 1,
  requested: source,
  final: source,
  start: 15,
  loaded: 40,
};

function page(): ReplayImageSnapshot {
  return {
    document: 1000,
    watch: 'watch1',
    epoch: 1,
    canvasId: 10,
    videoId: 11,
    generations: [{ ...image }],
    draws: 1,
    dropped: 0,
    overflow: 0,
    draw: {
      id: 1,
      image: { ...image },
      lineage: 'image',
      derivedId: null,
      canvasId: 10,
      videoId: 11,
      watch: 'watch1',
      epoch: 1,
      backing: { x: 30, y: 60 },
      viewport: { x: 30, y: 60 },
      rgba: [30, 40, 50, 255],
    },
  };
}

type Request = Parameters<typeof matchReplayImageRequest>[2][number];

function request(overrides: Partial<Request> = {}): Request {
  return {
    ...frame,
    id: 'request-1',
    started: 1016,
    ended: 1038,
    offset: 0,
    initial: source,
    final: source,
    hops: [],
    statuses: [],
    response: { mime: 'image/png', status: 200, extra: false },
    ...overrides,
  };
}

describe('Replay image generation and request ownership', () => {
  it('selects the sole complete request in the observed generation interval', () => {
    const unrelated = request({ id: 'old', started: 900, ended: 920 });
    const current = request();
    expect(matchReplayImageRequest(page(), scope, [unrelated, current], 0)).toMatchObject({
      request: current,
      status: 200,
    });
  });

  it('requires a complete redirect chain and accounts for cached revalidation', () => {
    const final = source + '-redirected';
    const current = request({
      final,
      hops: [{ from: source, to: final, status: 302, extra: true }],
      response: { mime: 'image/webp', status: 200, extra: true },
      statuses: [302, 304],
    });
    expect(matchReplayImageRequest(page(), scope, [current], 0)).toMatchObject({ status: 304 });
    expect(matchReplayImageRequest(page(), scope, [{ ...current, statuses: [304] }], 0)).toEqual({
      reason: 'public-image-redirect-provenance-unverified',
    });
  });

  it('rejects a superficially matching URL in a previous loader and a different frame', () => {
    expect(
      matchReplayImageRequest(
        page(),
        scope,
        [request({ loader: 'old-loader' }), request({ frame: 'foreign-frame' })],
        0
      )
    ).toEqual({ reason: 'public-image-missing-or-ambiguous-request' });
  });

  it('rejects two overlapping generations and an overlapping network peer', () => {
    const snapshot = page();
    snapshot.generations.push({ ...image, id: 2, start: 18 });
    expect(matchReplayImageRequest(snapshot, scope, [request()], 0)).toEqual({
      reason: 'public-image-ambiguous-generation',
    });
    expect(
      matchReplayImageRequest(
        page(),
        scope,
        [
          request(),
          request({
            id: 'other',
            invalid: true,
          }),
        ],
        0
      )
    ).toEqual({ reason: 'public-image-missing-or-ambiguous-request' });
  });

  it('counts a request that starts before the generation but finishes inside it', () => {
    const earlier = request({ id: 'coalesced', started: 1000, ended: 1020 });
    expect(matchReplayImageRequest(page(), scope, [earlier, request()], 0)).toEqual({
      reason: 'public-image-missing-or-ambiguous-request',
    });
    expect(matchReplayImageRequest(page(), scope, [earlier], 0)).toEqual({
      reason: 'public-image-response-provenance-unverified',
    });
  });

  it('rejects a fresh canvas, media owner, or same-document watch generation', () => {
    const receipt = page();
    for (const overrides of [{ canvasId: 12 }, { videoId: 14 }, { epoch: 2 }]) {
      expect(matchReplayImageRequest({ ...receipt, ...overrides }, scope, [request()], 0)).toEqual({
        reason: 'public-image-stale-owner',
      });
    }
  });

  it('rejects a coherent replacement watch in the original frame and loader', () => {
    const replacement = page();
    replacement.watch = 'watch2';
    replacement.epoch = 2;
    const draw = replacement.draw;
    if (!draw) throw new Error('Missing fixture draw');
    draw.watch = replacement.watch;
    draw.epoch = replacement.epoch;
    draw.image.watch = replacement.watch;
    draw.image.epoch = replacement.epoch;
    replacement.generations = [{ ...draw.image }];
    expect(matchReplayImageRequest(replacement, scope, [request()], 0)).toEqual({
      reason: 'public-image-watch-scope-unverified',
    });
  });

  it('rejects a coherent replacement document even when it reports the requested watch', () => {
    expect(
      matchReplayImageRequest(
        { ...page(), document: 2000 },
        scope,
        [request({ started: 2016, ended: 2038 })],
        0
      )
    ).toEqual({ reason: 'public-image-watch-scope-unverified' });
  });

  it('rejects a response without a surviving draw, dropped evidence or either overflow', () => {
    const receipt = page();
    expect(
      matchReplayImageRequest({ ...receipt, draw: null }, scope, [request()], 0)
    ).toMatchObject({
      reason: 'public-image-no-surviving-draw',
    });
    expect(
      matchReplayImageRequest({ ...receipt, dropped: 1 }, scope, [request()], 0)
    ).toMatchObject({
      reason: 'public-image-evidence-dropped',
    });
    expect(
      matchReplayImageRequest({ ...receipt, overflow: 1 }, scope, [request()], 0)
    ).toMatchObject({
      reason: 'public-image-capture-overflow',
    });
    expect(matchReplayImageRequest(receipt, scope, [request()], 1)).toMatchObject({
      reason: 'public-image-capture-overflow',
    });
  });
});

describe('Replay image observation lifetime', () => {
  const watchA = 'https://www.youtube.com/watch?v=watch1';
  const watchB = 'https://www.youtube.com/watch?v=watch2';
  const consent = 'https://consent.youtube.com/';

  async function bindDocument(landedUrl = watchA, interstitialUrl?: string) {
    const client = Object.assign(new EventEmitter(), {
      send: vi.fn(async () => ({ identifier: 'init-script' })),
      detach: vi.fn(async () => {}),
    });
    const evaluate = vi.fn(async (fn: () => unknown) => {
      if (fn === readReplayImageProbe) return null;
      if (fn === stopReplayImageProbe) return undefined;
      return 1000;
    });
    let currentUrl = 'about:blank';
    const browserPage = {
      context: () => ({ newCDPSession: async () => client }),
      evaluate,
      url: () => currentUrl,
    } as unknown as Page;
    const observer = new ReplayImageObserver(browserPage, watchA);
    await observer.installBeforeNavigation();
    const commit = (url: string, loaderId = frame.loader) => {
      currentUrl = url;
      client.emit('Page.frameNavigated', { frame: { id: frame.frame, loaderId, url } });
    };
    const history = (url: string, frameId = frame.frame) => {
      if (frameId === frame.frame) currentUrl = url;
      client.emit('Page.navigatedWithinDocument', { frameId, url, navigationType: 'historyApi' });
    };
    commit('about:blank', 'initial-blank');
    if (interstitialUrl) commit(interstitialUrl, 'interstitial-document');
    commit(landedUrl);
    await observer.bindInitialDocument();
    return { client, observer, commit, history, evaluate };
  }

  it('binds the requested watch after a consent document with its own loader', async () => {
    const { observer, evaluate } = await bindDocument(watchA, consent);
    await expect(observer.observe('.', 1)).resolves.toMatchObject({
      reason: 'public-image-causal-probe-unavailable',
    });
    expect(evaluate).toHaveBeenCalledWith(readReplayImageProbe);
    expect(evaluate).not.toHaveBeenCalledWith(stopReplayImageProbe);
  });

  it('refuses a different watch after consent and cannot bind a later visit', async () => {
    const { observer, evaluate, commit } = await bindDocument(watchB, consent);
    commit(watchA, 'late-requested-watch');
    await observer.bindInitialDocument();
    await expect(observer.observe('.', 1)).resolves.toMatchObject({
      reason: 'public-image-watch-scope-unverified',
    });
    expect(evaluate).not.toHaveBeenCalledWith(readReplayImageProbe);
  });

  it('rejects a wrong first watch even if the requested watch commits before binding', async () => {
    const { observer, evaluate } = await bindDocument(watchA, watchB);
    await expect(observer.observe('.', 1)).resolves.toMatchObject({
      reason: 'public-image-watch-scope-unverified',
    });
    expect(evaluate).not.toHaveBeenCalledWith(readReplayImageProbe);
  });

  it('keeps the first document across ancillary URL changes and ignores child-frame history', async () => {
    const { client, observer, history, evaluate } = await bindDocument();
    history(watchB, 'child-frame');
    history(watchA + '&t=2#position');
    expect(client.send).toHaveBeenCalledWith('Page.removeScriptToEvaluateOnNewDocument', {
      identifier: 'init-script',
    });
    expect(evaluate).not.toHaveBeenCalledWith(stopReplayImageProbe);
    await expect(observer.observe('.', 1)).resolves.toMatchObject({
      reason: 'public-image-causal-probe-unavailable',
    });
    expect(evaluate).toHaveBeenCalledWith(readReplayImageProbe);
  });

  it('cannot resume after same-loader navigation from the initial watch to another and back', async () => {
    const { observer, history, evaluate } = await bindDocument();
    history(watchB);
    history(watchA);
    await expect(observer.observe('.', 1)).resolves.toMatchObject({
      reason: 'public-image-watch-scope-unverified',
    });
    expect(evaluate).toHaveBeenCalledWith(stopReplayImageProbe);
    expect(evaluate).not.toHaveBeenCalledWith(readReplayImageProbe);
  });

  it('cannot bind a replacement loader on a full reload of the same watch', async () => {
    const { observer, commit, evaluate } = await bindDocument();
    commit(watchA, 'loader-after-reload');
    await observer.bindInitialDocument();
    await expect(observer.observe('.', 1)).resolves.toMatchObject({
      reason: 'public-image-watch-scope-unverified',
    });
    expect(evaluate).not.toHaveBeenCalledWith(readReplayImageProbe);
  });

  it('requires a unique watch ID on an allowed public YouTube watch URL', () => {
    expect(replayWatchId(watchA + '&t=2#position')).toBe('watch1');
    expect(replayWatchId(watchA + '&v=watch2')).toBeNull();
    expect(replayWatchId('https://www.youtube.com:4430/watch?v=watch1')).toBeNull();
    expect(replayWatchId('https://www.youtube.com/channel?v=watch1')).toBeNull();
  });
});

describe('Replay image evidence publication', () => {
  it.each([
    ['stable', 'passed', undefined],
    ['ambiguous', 'unverified', 'public-image-missing-or-ambiguous-request'],
    ['failed', 'unverified', 'public-image-response-provenance-unverified'],
    ['reused', 'unverified', 'public-image-response-provenance-unverified'],
    ['redirected', 'unverified', 'public-image-response-provenance-unverified'],
    ['cache changed', 'unverified', 'public-image-response-provenance-unverified'],
    ['overflow', 'unverified', 'public-image-capture-overflow'],
  ])('checks final network evidence when a body read is %s', async (schedule, status, reason) => {
    const watchUrl = 'https://www.youtube.com/watch?v=watch1';
    const nativeRequest = {
      type: 'Image',
      frameId: frame.frame,
      loaderId: frame.loader,
      requestId: 'request-1',
      wallTime: 1.016,
      timestamp: 1.016,
      request: { url: source },
    };
    const compositor = [
      [30, 40, 50, 255],
      [100, 110, 120, 255],
      [30, 40, 50, 255],
    ];
    const client = new EventEmitter();
    const send = vi.fn(async (method: string) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'init-script' };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.evaluate') return { result: { value: compositor.shift() } };
      if (method !== 'Network.getResponseBody') return {};
      // Deliver all late CDP events before the body command finishes.
      await Promise.resolve();
      if (schedule === 'ambiguous') {
        client.emit('Network.requestWillBeSent', { ...nativeRequest, requestId: 'peer' });
      } else if (schedule === 'failed') {
        client.emit('Network.loadingFailed', { requestId: nativeRequest.requestId });
      } else if (schedule === 'reused') {
        client.emit('Network.requestWillBeSent', nativeRequest);
      } else if (schedule === 'redirected') {
        client.emit('Network.requestWillBeSent', {
          ...nativeRequest,
          request: { url: source + '-redirected' },
          redirectResponse: { url: source, status: 302 },
          redirectHasExtraInfo: false,
        });
      } else if (schedule === 'cache changed') {
        client.emit('Network.requestServedFromCache', { requestId: nativeRequest.requestId });
      } else if (schedule === 'overflow') {
        for (let i = 0; i < 512; i++) {
          client.emit('Network.requestWillBeSent', {
            ...nativeRequest,
            request: { url: source + '-unrelated' },
            requestId: 'other-' + i,
          });
        }
      }
      return { body: 'physical response body', base64Encoded: false };
    });
    Object.assign(client, { send, detach: async () => {} });
    let reads = 0;
    const browserPage = {
      context: () => ({ newCDPSession: async () => client }),
      evaluate: async (fn: () => unknown) => {
        if (fn !== readReplayImageProbe) return scope.document;
        // The first two reads bracket the screenshot. A later read ends polling.
        return ++reads <= 2 ? page() : null;
      },
      url: () => watchUrl,
      screenshot: async () => Buffer.from('compositor fixture'),
    } as unknown as Page;
    const observer = new ReplayImageObserver(browserPage, watchUrl);
    const output = await mkdtemp(join(tmpdir(), 'overlay-replay-image-evidence-'));
    try {
      await observer.installBeforeNavigation();
      client.emit('Page.frameNavigated', {
        frame: { id: frame.frame, loaderId: frame.loader, url: watchUrl },
      });
      await observer.bindInitialDocument();
      client.emit('Network.requestWillBeSent', nativeRequest);
      client.emit('Network.responseReceived', {
        requestId: nativeRequest.requestId,
        frameId: frame.frame,
        loaderId: frame.loader,
        hasExtraInfo: false,
        response: { url: source, mimeType: 'image/png', status: 200 },
      });
      client.emit('Network.loadingFinished', {
        requestId: nativeRequest.requestId,
        timestamp: 1.038,
      });
      const result = await observer.observe(output, 0);
      expect(send).toHaveBeenCalledWith('Network.getResponseBody', {
        requestId: nativeRequest.requestId,
      });
      expect(result.status).toBe(status);
      if (reason) expect(result).toHaveProperty('reason', reason);
      else
        expect(result).toHaveProperty(
          'responseBodySha256',
          'bebb12f6cf64e3e4f407991299657fd2c0d725ecc7ec5c49e12773577b714302'
        );
    } finally {
      await observer.close();
      await rm(output, { recursive: true, force: true });
    }
  });
});

describe('Replay image compositor', () => {
  const imagePixel = [224, 48, 72, 192];
  const background = [0, 128, 128, 255];
  const composed = [169, 68, 86, 255];

  it('accepts a translucent draw that changes and then restores the composed frame', () => {
    expect(matchReplayCompositor(imagePixel, composed, background, composed)).toEqual({
      matches: true,
      expected: [169, 68, 86],
    });
  });

  it('rejects an identically colored cover, changed replay pixels, and an unreadable sample', () => {
    const opaque = [224, 48, 72, 255];
    expect(matchReplayCompositor(opaque, opaque, opaque, opaque).matches).toBe(false);
    expect(matchReplayCompositor(imagePixel, composed, background, background).matches).toBe(false);
    expect(matchReplayCompositor(imagePixel, [], background, composed).matches).toBe(false);
  });
});
