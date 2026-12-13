// SPDX-License-Identifier: MIT

import type { ChatMessage } from '@app-types';
import { ReplayBuffer } from '@chat/replay-buffer';
import { type ChatSession, LiveChatProtocolError } from '@chat/source-base';
import { ReplayChatSource } from '@chat/source-replay';
import type { ChatBootstrapData, LiveChatPayload } from '@chat/youtube/api';
import type { InnertubeContinuationData } from '@chat/youtube/continuation';
import { DEFAULT_SETTINGS } from '@settings/schema';
import { createLogger } from '@util/logging';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { observeTrace, type ReplayTransition } from '../unit/chat/replay-admission-model';

const bootstrapMocks = vi.hoisted(() => ({ refreshBootstrap: vi.fn() }));

vi.mock('@app/bootstrap-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@app/bootstrap-resolver')>()),
  refreshBootstrap: bootstrapMocks.refreshBootstrap,
}));

const sessionOf = (source: ReplayChatSource) =>
  (source as unknown as { session: ChatSession }).session as unknown as {
    callback: ((messages: ChatMessage[]) => void) | null;
    bootstrap: ChatBootstrapData | null;
    getPlaybackSnapshot: () => { offsetMs: number; paused: boolean } | null;
    requestPayload: (
      fetchFn: () => Promise<unknown>,
      continuation: InnertubeContinuationData,
      ...args: unknown[]
    ) => Promise<LiveChatPayload | null>;
    refreshBootstrap: (
      signal?: AbortSignal,
      accept?: (data: ChatBootstrapData) => boolean
    ) => Promise<ChatBootstrapData | null>;
  };

function makeReplayMessage(id: string, offsetMs: number): ChatMessage {
  return {
    id,
    text: id,
    content: [{ type: 'text', content: id }],
    kind: 'text',
    authorType: 'normal',
    timestamp: offsetMs,
    videoOffsetMs: offsetMs,
  };
}

function makeReplayAction(id: string, offsetMs: number): unknown {
  return {
    replayChatItemAction: {
      videoOffsetTimeMsec: offsetMs,
      actions: [
        {
          addChatItemAction: {
            item: {
              liveChatTextMessageRenderer: {
                id,
                authorName: { simpleText: 'Viewer' },
                message: { runs: [{ text: id }] },
              },
            },
          },
        },
      ],
    },
  };
}

function makeMessageWithEstimatedBytes(bytes: number): ChatMessage {
  const message = makeReplayMessage('byte-boundary', 12_000);
  message.text = '';
  const calibration = new ReplayBuffer();
  calibration.insert(message, 12_000);
  const characters = (bytes - calibration.estimatedByteSize) / 2;
  if (!Number.isInteger(characters) || characters < 0)
    throw new Error('Replay byte boundary cannot be represented by this fixture');
  message.text = 'x'.repeat(characters);
  return message;
}

function deferredEndpoint() {
  const response = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal>();
  const fetchResponse: typeof fetch = (_url, options) => {
    if (!options?.signal) throw new Error('Replay request is missing its signal');
    started.resolve(options.signal);
    return response.promise;
  };
  return { response, signal: started.promise, fetchResponse };
}

function endpointResponse(
  continuationKind: 'liveChatReplayContinuationData' | 'playerSeekContinuationData',
  actions: unknown[] = []
): Response {
  return new Response(
    JSON.stringify({
      continuationContents: {
        liveChatContinuation: {
          actions,
          continuations: [{ [continuationKind]: { continuation: 'next' } }],
        },
      },
    })
  );
}

function preseedReplay(source: ReplayChatSource): void {
  source.setInitialBootstrap({
    videoId: 'video-id',
    isReplay: true,
    clientContext: {},
    clientNameHeader: '1',
    ytcfg: {},
    initialContinuation: { continuation: 'initial' },
  });
}

function installReplayVideo(): HTMLVideoElement {
  const video = document.createElement('video');
  video.className = 'html5-main-video';
  Object.defineProperty(video, 'paused', { value: false });
  video.currentTime = 1;
  document.body.append(video);
  return video;
}

describe('ReplayChatSource', () => {
  let source: ReplayChatSource;

  beforeEach(() => {
    source = new ReplayChatSource(() => DEFAULT_SETTINGS);
    bootstrapMocks.refreshBootstrap.mockReset();
  });

  afterEach(() => {
    source.stop();
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('counts a retry-wait timeout, releases its queue, and resets failures on a healthy replay request', async () => {
    vi.useFakeTimers();
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(deadline.signal)
      .mockReturnValue(new AbortController().signal);
    const internals = (source as unknown as { driver: unknown }).driver as {
      replayPlayerSeekContinuation: InnertubeContinuationData | null;
      replayConsecutiveFailures: number;
      activeReplayRequestController: AbortController | null;
      fetchReplayPlayerSeek: (offsetMs: number, signal?: AbortSignal) => Promise<boolean>;
    };
    source.setInitialBootstrap({
      videoId: 'video-id',
      isReplay: true,
      clientContext: {},
      clientNameHeader: '1',
      ytcfg: {},
      initialContinuation: { continuation: 'initial' },
    });
    internals.replayPlayerSeekContinuation = { continuation: 'seek' };
    const fetchMock = vi.fn(async () =>
      fetchMock.mock.calls.length === 1
        ? new Response('', { status: 503 })
        : new Response(
            JSON.stringify({
              continuationContents: {
                liveChatContinuation: {
                  actions: [makeReplayAction('healthy-after-timeout', 1_000)],
                  continuations: [{ playerSeekContinuationData: { continuation: 'healthy-next' } }],
                },
              },
            })
          )
    );
    vi.stubGlobal('fetch', fetchMock);
    const timedOut = internals.fetchReplayPlayerSeek(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    deadline.abort(new DOMException('Request deadline', 'TimeoutError'));
    await expect(timedOut).resolves.toBe(false);
    expect(internals.replayConsecutiveFailures).toBe(1);
    expect(internals.activeReplayRequestController).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await expect(internals.fetchReplayPlayerSeek(1_000)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(internals.replayConsecutiveFailures).toBe(0);
    expect(internals.activeReplayRequestController).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retires a cancelled replay retry before admitting the queued request', async () => {
    vi.useFakeTimers();
    const internals = (source as unknown as { driver: unknown }).driver as {
      activeReplayRequestController: AbortController | null;
      replayConsecutiveFailures: number;
      requestReplayPayload: (
        continuation: InnertubeContinuationData,
        signal?: AbortSignal
      ) => Promise<LiveChatPayload | null>;
    };
    source.setInitialBootstrap({
      videoId: 'video-id',
      isReplay: true,
      clientContext: {},
      clientNameHeader: '1',
      ytcfg: {},
      initialContinuation: { continuation: 'initial' },
    });
    const fetchMock = vi.fn(async () =>
      fetchMock.mock.calls.length === 1
        ? new Response('', { status: 503 })
        : new Response(
            JSON.stringify({
              continuationContents: {
                liveChatContinuation: {
                  actions: [],
                  continuations: [],
                },
              },
            })
          )
    );
    vi.stubGlobal('fetch', fetchMock);
    const cancelled = internals
      .requestReplayPayload({ continuation: 'old' })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const queuedParent = new AbortController();
    const queued = internals.requestReplayPayload({ continuation: 'new' }, queuedParent.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    const reason = new DOMException('Replay seek replaced', 'AbortError');
    internals.activeReplayRequestController?.abort(reason);
    expect(await cancelled).toBe(reason);
    await expect(queued).resolves.toEqual({ actions: [], continuations: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(queuedParent.signal.aborted).toBe(false);
    expect(internals.replayConsecutiveFailures).toBe(0);
    expect(internals.activeReplayRequestController).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('constructs without error', () => {
    expect(source).toBeInstanceOf(ReplayChatSource);
  });

  it('accepts custom settings getter', () => {
    const custom = { ...DEFAULT_SETTINGS, replayPrefetchPages: 10 };
    const s = new ReplayChatSource(() => custom);
    expect(s).toBeInstanceOf(ReplayChatSource);
  });

  it('getHealthSnapshot returns expected shape', () => {
    const health = source.getHealthSnapshot();
    expect(health).toBeDefined();
    expect(typeof health.observerAlive).toBe('boolean');
    expect(typeof health.recentlyActive).toBe('boolean');
    expect(health).toHaveProperty('observerAlive');
    expect(health).toHaveProperty('recentlyActive');
  });

  it('getHealthSnapshot with activeTimeoutMs option', () => {
    const health = source.getHealthSnapshot({ activeTimeoutMs: 1000 });
    expect(health).toBeDefined();
    expect(typeof health.recentlyActive).toBe('boolean');
  });

  it('isActive returns boolean', () => {
    expect(typeof source.isActive()).toBe('boolean');
  });

  it('isActive with custom timeout', () => {
    expect(typeof source.isActive(5000)).toBe('boolean');
  });

  it('drainPendingMessages returns empty array when not started', () => {
    const pending = source.drainPendingMessages();
    expect(Array.isArray(pending)).toBe(true);
    expect(pending).toEqual([]);
  });

  it('drains only reached video offsets after visibility recovery', () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      replayBuffer: { insert: (message: ChatMessage, offsetMs: number) => void };
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean } | null;
    };
    const playback = vi.spyOn(sessionOf(source), 'getPlaybackSnapshot');
    internals.replayBuffer.insert(makeReplayMessage('due', 10_000), 10_000);
    internals.replayBuffer.insert(makeReplayMessage('just-future', 10_001), 10_001);
    internals.replayBuffer.insert(makeReplayMessage('prefetched', 11_500), 11_500);

    playback.mockReturnValue(null);
    expect(source.drainPendingMessages()).toEqual([]);
    playback.mockReturnValue({ offsetMs: 10_000, paused: true });
    expect(source.drainPendingMessages()).toEqual([]);
    playback.mockReturnValue({ offsetMs: 10_000, paused: false });
    source.setPauseReason('visibility', true);
    expect(source.drainPendingMessages().map((message) => message.id)).toEqual(['due']);
    expect(source.drainPendingMessages()).toEqual([]);
    playback.mockReturnValue({ offsetMs: 10_001, paused: false });
    source.setPauseReason('video', true);
    expect(source.drainPendingMessages()).toEqual([]);
    source.setPauseReason('video', false);
    expect(source.drainPendingMessages().map((message) => message.id)).toEqual(['just-future']);
    source.setPauseReason('visibility', false);
    playback.mockReturnValue({ offsetMs: 11_500, paused: false });
    expect(source.drainPendingMessages().map((message) => message.id)).toEqual(['prefetched']);
  });

  it('reports late drops from an empty visibility drain without consuming future messages', () => {
    const onLateDrop = vi.fn();
    source.onLateDrop = onLateDrop;
    const internals = (source as unknown as { driver: unknown }).driver as {
      replayBuffer: { insert: (message: ChatMessage, offsetMs: number) => void };
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
    };
    vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockReturnValue({
      offsetMs: 10_000,
      paused: false,
    });
    internals.replayBuffer.insert(makeReplayMessage('old', 7999), 7999);
    internals.replayBuffer.insert(makeReplayMessage('future', 10_001), 10_001);

    expect(source.drainPendingMessages()).toEqual([]);
    expect(onLateDrop).toHaveBeenCalledOnce();
    expect(onLateDrop).toHaveBeenCalledWith(1);
    expect(source.drainPendingMessages()).toEqual([]);
    expect(onLateDrop).toHaveBeenCalledTimes(1);
  });

  it('keeps display delivery running when the late-drop observer throws', () => {
    const received = vi.fn();
    source.onLateDrop = () => {
      throw new Error('observer failed');
    };
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: ((messages: ChatMessage | ChatMessage[]) => void) | null;
      replayBuffer: { insert: (message: ChatMessage, offsetMs: number) => void };
      flushReplayBuffer: (playback: { offsetMs: number; paused: boolean }) => void;
    };
    sessionOf(source).callback = received;
    internals.replayBuffer.insert(makeReplayMessage('old', 7999), 7999);
    internals.replayBuffer.insert(makeReplayMessage('due', 10_000), 10_000);

    expect(() => internals.flushReplayBuffer({ offsetMs: 10_000, paused: false })).not.toThrow();
    expect(received).toHaveBeenCalledOnce();
  });

  it('reports late drops when a display flush emits no messages', () => {
    const received = vi.fn();
    const onLateDrop = vi.fn();
    source.onLateDrop = onLateDrop;
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: ((messages: ChatMessage | ChatMessage[]) => void) | null;
      replayBuffer: { insert: (message: ChatMessage, offsetMs: number) => void };
      flushReplayBuffer: (playback: { offsetMs: number; paused: boolean }) => void;
    };
    sessionOf(source).callback = received;
    internals.replayBuffer.insert(makeReplayMessage('old', 7999), 7999);

    internals.flushReplayBuffer({ offsetMs: 10_000, paused: false });
    expect(received).not.toHaveBeenCalled();
    expect(onLateDrop).toHaveBeenCalledOnce();
    expect(onLateDrop).toHaveBeenCalledWith(1);
  });

  it('displays only due replay messages across pause, rate changes, and a delayed frame', async () => {
    vi.useFakeTimers();
    const received: string[] = [];
    let playback = { offsetMs: 10_000, paused: false };
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: ((messages: ChatMessage | ChatMessage[]) => void) | null;
      replayBuffer: { insert: (message: ChatMessage, offsetMs: number) => void };
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
      startCooperativeLoop: () => void;
    };
    sessionOf(source).callback = (messages) => {
      received.push(
        ...(Array.isArray(messages) ? messages : [messages]).flatMap((msg) =>
          msg.id ? [msg.id] : []
        )
      );
    };
    vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockImplementation(() => playback);
    internals.replayBuffer.insert(makeReplayMessage('due', 10_000), 10_000);
    internals.replayBuffer.insert(makeReplayMessage('just-future', 10_001), 10_001);
    internals.replayBuffer.insert(makeReplayMessage('prefetched', 11_500), 11_500);

    internals.startCooperativeLoop();
    await vi.advanceTimersByTimeAsync(20);
    expect(received).toEqual(['due']);

    playback = { offsetMs: 10_001, paused: true };
    await vi.advanceTimersByTimeAsync(100);
    expect(received).toEqual(['due']);

    playback = { offsetMs: 10_001, paused: false };
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual(['due', 'just-future']);

    // A faster playback rate and an event-loop hitch both advance video time
    // before the next display tick. Eligibility uses that new video position.
    playback = { offsetMs: 11_500, paused: false };
    await vi.advanceTimersByTimeAsync(20);
    expect(received).toEqual(['due', 'just-future', 'prefetched']);
    source.stop();
  });

  it('throttles continuation prefetches independently of fast render ticks', () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      prefetchContinuation: InnertubeContinuationData | null;
      prefetchPagesFetched: number;
      prefetchBackoffUntil: number;
      prefetchNextAllowedAt: number;
      shouldPrefetch: (now: number, signal?: AbortSignal) => boolean;
    };
    internals.prefetchContinuation = { continuation: 'next' };
    internals.prefetchPagesFetched = 0;
    internals.prefetchBackoffUntil = 0;
    internals.prefetchNextAllowedAt = 1250;

    expect(internals.shouldPrefetch(1249)).toBe(false);
    expect(internals.shouldPrefetch(1250)).toBe(true);
  });

  it('uses high and low time watermarks before resuming replay prefetch', () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      prefetchContinuation: InnertubeContinuationData | null;
      replayBuffer: {
        clear: () => void;
        insert: (message: ChatMessage, offsetMs: number) => void;
      };
      shouldPrefetch: (
        now: number,
        signal: AbortSignal | undefined,
        playback: { offsetMs: number; paused: boolean }
      ) => boolean;
    };
    internals.prefetchContinuation = { continuation: 'next' };
    internals.replayBuffer.insert(makeReplayMessage('far', 30_000), 30_000);

    expect(internals.shouldPrefetch(0, undefined, { offsetMs: 0, paused: false })).toBe(false);

    internals.replayBuffer.clear();
    internals.replayBuffer.insert(makeReplayMessage('middle', 20_000), 20_000);
    expect(internals.shouldPrefetch(0, undefined, { offsetMs: 0, paused: false })).toBe(false);

    internals.replayBuffer.clear();
    internals.replayBuffer.insert(makeReplayMessage('near', 12_000), 12_000);
    expect(internals.shouldPrefetch(0, undefined, { offsetMs: 0, paused: false })).toBe(true);
  });

  it('bounds replay prefetch by message count and estimated bytes', () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      prefetchContinuation: InnertubeContinuationData | null;
      replayBuffer: {
        clear: () => void;
        insert: (message: ChatMessage, offsetMs: number) => void;
      };
      shouldPrefetch: (
        now: number,
        signal: AbortSignal | undefined,
        playback: { offsetMs: number; paused: boolean }
      ) => boolean;
    };
    internals.prefetchContinuation = { continuation: 'next' };
    for (let index = 0; index < 2000; index++) {
      internals.replayBuffer.insert(makeReplayMessage(`count-${index}`, 1000), 1000);
    }
    expect(internals.shouldPrefetch(0, undefined, { offsetMs: 0, paused: false })).toBe(false);

    internals.replayBuffer.clear();
    const large = makeReplayMessage('large', 1000);
    large.text = 'x'.repeat(1_600_000);
    large.content = [{ type: 'text', content: large.text }];
    internals.replayBuffer.insert(large, 1000);
    expect(internals.shouldPrefetch(0, undefined, { offsetMs: 0, paused: false })).toBe(false);
  });

  it('resumes count-limited prefetch only at the low count with time and bytes also low', () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      prefetchContinuation: InnertubeContinuationData | null;
      replayBuffer: ReplayBuffer;
      shouldPrefetch: (
        now: number,
        signal: AbortSignal | undefined,
        playback: { offsetMs: number; paused: boolean }
      ) => boolean;
    };
    internals.prefetchContinuation = { continuation: 'next' };
    const eligible = () => internals.shouldPrefetch(0, undefined, { offsetMs: 0, paused: false });

    for (let index = 0; index < 2000; index++) {
      internals.replayBuffer.insert(makeReplayMessage(`high-${index}`, 12_000), 12_000);
    }
    expect(internals.replayBuffer.messageCount).toBe(2000);
    expect(eligible()).toBe(false);

    internals.replayBuffer.clear();
    internals.replayBuffer.insert(makeReplayMessage('first', 1), 1);
    internals.replayBuffer.insert(makeReplayMessage('second', 2), 2);
    for (let index = 0; index < 999; index++) {
      internals.replayBuffer.insert(makeReplayMessage(`low-${index}`, 12_000), 12_000);
    }
    expect(internals.replayBuffer.messageCount).toBe(1001);
    expect(internals.replayBuffer.aheadHorizonMs(0)).toBe(12_000);
    expect(internals.replayBuffer.estimatedByteSize).toBeLessThan(3 * 1024 * 1024);
    expect(eligible()).toBe(false);

    internals.replayBuffer.drainUpTo(1);
    expect(internals.replayBuffer.messageCount).toBe(1000);
    expect(eligible()).toBe(true);
    internals.replayBuffer.drainUpTo(2);
    expect(internals.replayBuffer.messageCount).toBe(999);
    expect(eligible()).toBe(true);
  });

  it('resumes byte-limited prefetch at the measured low byte boundary', () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      prefetchContinuation: InnertubeContinuationData | null;
      replayBuffer: ReplayBuffer;
      shouldPrefetch: (
        now: number,
        signal: AbortSignal | undefined,
        playback: { offsetMs: number; paused: boolean }
      ) => boolean;
    };
    internals.prefetchContinuation = { continuation: 'next' };
    const eligible = () => internals.shouldPrefetch(0, undefined, { offsetMs: 0, paused: false });
    const high = 6 * 1024 * 1024;
    const low = 3 * 1024 * 1024;
    internals.replayBuffer.insert(makeMessageWithEstimatedBytes(high), 12_000);
    expect(internals.replayBuffer.estimatedByteSize).toBe(high);
    expect(eligible()).toBe(false);

    for (const [bytes, expected] of [
      [low + 2, false],
      [low, true],
      [low - 2, true],
    ] as const) {
      internals.replayBuffer.clear();
      internals.replayBuffer.insert(makeMessageWithEstimatedBytes(bytes), 12_000);
      expect(internals.replayBuffer.messageCount).toBe(1);
      expect(internals.replayBuffer.estimatedByteSize).toBe(bytes);
      expect(internals.replayBuffer.aheadHorizonMs(0)).toBe(12_000);
      expect(eligible()).toBe(expected);
    }
  });

  it('keeps mandatory player polling eligible after optional prefetch reaches its page cap', async () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      replayMode: 'playerSeek' | null;
      prefetchContinuation: InnertubeContinuationData | null;
      prefetchPagesFetched: number;
      cooperativeLoopGeneration: number;
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
      pollPlayerSeekReplay: () => Promise<boolean>;
      runNetworkCycle: (generation: number) => Promise<void>;
    };
    internals.replayMode = 'playerSeek';
    internals.prefetchContinuation = { continuation: 'next' };
    internals.prefetchPagesFetched = DEFAULT_SETTINGS.replayPrefetchPages;
    vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockReturnValue({
      offsetMs: 5000,
      paused: false,
    });
    const poll = vi.spyOn(internals, 'pollPlayerSeekReplay').mockResolvedValue(true);

    await internals.runNetworkCycle(internals.cooperativeLoopGeneration);

    expect(poll).toHaveBeenCalledOnce();
  });

  it('keeps flushing buffered messages while a replay request is delayed', async () => {
    vi.useFakeTimers();
    const received: ChatMessage[] = [];
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: ((messages: ChatMessage | ChatMessage[]) => void) | null;
      replayMode: 'playerSeek' | null;
      replayPlayerSeekContinuation: InnertubeContinuationData | null;
      replayBuffer: {
        insert: (message: ChatMessage, offsetMs: number) => void;
      };
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
      requestReplayPayload: () => Promise<LiveChatPayload>;
      startCooperativeLoop: () => void;
    };
    sessionOf(source).callback = (messages) => {
      received.push(...(Array.isArray(messages) ? messages : [messages]));
    };
    internals.replayMode = 'playerSeek';
    internals.replayPlayerSeekContinuation = { continuation: 'seek' };
    vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockReturnValue({
      offsetMs: 1000,
      paused: false,
    });
    vi.spyOn(internals, 'requestReplayPayload').mockReturnValue(new Promise(() => {}));
    for (let index = 0; index < 10; index++) {
      internals.replayBuffer.insert(makeReplayMessage(`buffered-${index}`, 1000), 1000);
    }

    internals.startCooperativeLoop();
    await vi.advanceTimersByTimeAsync(20);

    expect(received.map((message) => message.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `buffered-${index}`)
    );
    source.stop();
  });

  it('idles an empty display loop and wakes it when delayed I/O adds replay data', async () => {
    vi.useFakeTimers();
    const received: ChatMessage[] = [];
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: ((messages: ChatMessage | ChatMessage[]) => void) | null;
      replayMode: 'playerSeek' | null;
      replayPlayerSeekContinuation: InnertubeContinuationData | null;
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
      requestReplayPayload: () => Promise<LiveChatPayload>;
      appendReplayEvents: (
        events: Array<{ message: ChatMessage; offsetMs: number }>,
        minimumOffsetMs: number
      ) => number;
      startCooperativeLoop: () => void;
    };
    sessionOf(source).callback = (messages) => {
      received.push(...(Array.isArray(messages) ? messages : [messages]));
    };
    internals.replayMode = 'playerSeek';
    internals.replayPlayerSeekContinuation = { continuation: 'seek' };
    const getPlaybackSnapshot = vi
      .spyOn(sessionOf(source), 'getPlaybackSnapshot')
      .mockReturnValue({ offsetMs: 1000, paused: false });
    vi.spyOn(internals, 'requestReplayPayload').mockReturnValue(new Promise(() => {}));

    internals.startCooperativeLoop();
    await vi.advanceTimersByTimeAsync(100);

    expect(getPlaybackSnapshot.mock.calls.length).toBeLessThanOrEqual(3);
    expect(received).toEqual([]);

    internals.appendReplayEvents(
      [{ message: makeReplayMessage('newly-buffered', 1000), offsetMs: 1000 }],
      0
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(received.map((message) => message.id)).toEqual(['newly-buffered']);
    source.stop();
  });

  it('does not begin another replay request after playback pauses during delayed I/O', async () => {
    vi.useFakeTimers();
    let resolveRequest!: (payload: LiveChatPayload) => void;
    let playback = { offsetMs: 1000, paused: false };
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: (() => void) | null;
      replayMode: 'playerSeek' | null;
      replayPlayerSeekContinuation: InnertubeContinuationData | null;
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
      requestReplayPayload: () => Promise<LiveChatPayload | null>;
      startCooperativeLoop: () => void;
    };
    sessionOf(source).callback = () => {};
    internals.replayMode = 'playerSeek';
    internals.replayPlayerSeekContinuation = { continuation: 'seek' };
    vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockImplementation(() => playback);
    const requestReplayPayload = vi
      .spyOn(internals, 'requestReplayPayload')
      .mockImplementationOnce(
        () =>
          new Promise<LiveChatPayload>((resolve) => {
            resolveRequest = resolve;
          })
      )
      .mockResolvedValue(null);

    internals.startCooperativeLoop();
    await vi.advanceTimersByTimeAsync(0);
    expect(requestReplayPayload).toHaveBeenCalledOnce();

    playback = { offsetMs: 1000, paused: true };
    source.setPauseReason('video', true);
    resolveRequest({
      actions: [],
      continuations: [{ playerSeekContinuationData: { continuation: 'prefetch' } }],
    });
    await vi.advanceTimersByTimeAsync(500);

    expect(requestReplayPayload).toHaveBeenCalledOnce();
    source.stop();
  });

  it('serializes a seek request behind replay I/O already in flight', async () => {
    vi.useFakeTimers();
    const requestSignals: AbortSignal[] = [];
    let resolveSeekRequest!: (payload: LiveChatPayload) => void;
    let activeRequests = 0;
    let maximumActiveRequests = 0;
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: (() => void) | null;
      replayMode: 'playerSeek' | null;
      replayPlayerSeekContinuation: InnertubeContinuationData | null;
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
      requestPayload: (...args: unknown[]) => Promise<LiveChatPayload>;
      handleSeeked: (offsetMs: number) => void;
      startCooperativeLoop: () => void;
    };
    sessionOf(source).callback = () => {};
    internals.replayMode = 'playerSeek';
    internals.replayPlayerSeekContinuation = { continuation: 'seek' };
    vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockReturnValue({
      offsetMs: 1000,
      paused: false,
    });
    const requestPayload = vi
      .spyOn(sessionOf(source), 'requestPayload')
      .mockImplementation((_fetchFn, _continuation, ...fetchArgs) => {
        const signal = fetchArgs.at(-1) as AbortSignal;
        requestSignals.push(signal);
        return new Promise<LiveChatPayload>((resolve, reject) => {
          activeRequests += 1;
          maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests);
          signal.addEventListener(
            'abort',
            () => {
              activeRequests -= 1;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true }
          );
          if (requestSignals.length === 2) {
            resolveSeekRequest = (payload) => {
              activeRequests -= 1;
              resolve(payload);
            };
          }
        });
      });

    internals.startCooperativeLoop();
    await vi.advanceTimersByTimeAsync(0);
    internals.handleSeeked(5000);
    await vi.waitFor(() => expect(requestPayload).toHaveBeenCalledTimes(2));

    expect(maximumActiveRequests).toBe(1);
    expect(requestSignals[0]?.aborted).toBe(true);
    expect(requestSignals[1]?.aborted).toBe(false);
    resolveSeekRequest({ actions: [], continuations: [] });
    source.stop();
  });

  it('invalidates in-flight prefetch work when prefetch state resets', () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      prefetchGeneration: number;
      stopPrefetch: () => void;
      isPrefetchGenerationCurrent: (generation: number) => boolean;
    };
    const generation = internals.prefetchGeneration;

    internals.stopPrefetch();

    expect(internals.isPrefetchGenerationCurrent(generation)).toBe(false);
  });

  it('starts a new delivery epoch when playback seeks', () => {
    const received: string[] = [];
    const onSeek = vi.fn();
    const session = (source as unknown as { session: ChatSession }).session;
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: ((messages: Array<{ id?: string }>) => void) | null;
      handleSeeked: (offsetMs: number) => void;
      onSeek?: () => void;
    };
    sessionOf(source).callback = (messages) => {
      received.push(...messages.flatMap((message) => (message.id ? [message.id] : [])));
    };
    source.onSeek = onSeek;

    session.injectExternalMessages([
      {
        id: 'same-message',
        text: 'before seek',
        content: [{ type: 'text', content: 'before seek' }],
        kind: 'text',
        authorType: 'normal',
        timestamp: 1,
      },
    ]);
    session.injectExternalMessages([
      {
        id: 'same-message',
        text: 'duplicate',
        content: [{ type: 'text', content: 'duplicate' }],
        kind: 'text',
        authorType: 'normal',
        timestamp: 2,
      },
    ]);
    internals.handleSeeked(0);
    session.injectExternalMessages([
      {
        id: 'same-message',
        text: 'after seek',
        content: [{ type: 'text', content: 'after seek' }],
        kind: 'text',
        authorType: 'normal',
        timestamp: 3,
      },
    ]);

    expect(onSeek).toHaveBeenCalledOnce();
    expect(received).toEqual(['same-message', 'same-message']);
  });

  it('discards an ordinary player-seek response invalidated by a later seek', async () => {
    let resolvePayload!: (payload: LiveChatPayload) => void;
    const pendingPayload = new Promise<LiveChatPayload>((resolve) => {
      resolvePayload = resolve;
    });
    const continuation = { continuation: 'current' };
    const internals = (source as unknown as { driver: unknown }).driver as {
      replayMode: 'playerSeek' | null;
      replayPlayerSeekContinuation: InnertubeContinuationData | null;
      lastReplayRequestedOffsetMs: number;
      seekGeneration: number;
      requestReplayPayload: () => Promise<LiveChatPayload>;
      fetchReplayPlayerSeek: (offsetMs: number) => Promise<boolean>;
    };
    internals.replayMode = 'playerSeek';
    internals.replayPlayerSeekContinuation = continuation;
    vi.spyOn(internals, 'requestReplayPayload').mockReturnValue(pendingPayload);

    const request = internals.fetchReplayPlayerSeek(1000);
    internals.seekGeneration += 1;
    resolvePayload({ actions: [], continuations: [] });

    await expect(request).resolves.toBe(false);
    expect(internals.replayPlayerSeekContinuation).toBe(continuation);
    expect(internals.lastReplayRequestedOffsetMs).toBe(-1000);
  });

  it('keeps a late failed seek from changing the replacement seek or its messages', async () => {
    const pendingRequests: Array<{
      signal: AbortSignal | undefined;
      resolve: (payload: LiveChatPayload) => void;
      reject: (error: Error) => void;
    }> = [];
    const received: string[] = [];
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: ((messages: ChatMessage | ChatMessage[]) => void) | null;
      replayMode: 'playerSeek' | null;
      replayPlayerSeekContinuation: InnertubeContinuationData | null;
      replayConsecutiveFailures: number;
      replayTotalFailuresSinceSuccess: number;
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
      requestReplayPayload: (
        continuation: InnertubeContinuationData,
        signal?: AbortSignal
      ) => Promise<LiveChatPayload>;
      handleSeeked: (offsetMs: number) => void;
    };
    sessionOf(source).callback = (messages) => {
      received.push(
        ...(Array.isArray(messages) ? messages : [messages]).flatMap((m) => m.id ?? [])
      );
    };
    internals.replayMode = 'playerSeek';
    internals.replayPlayerSeekContinuation = { continuation: 'seek' };
    vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockReturnValue({
      offsetMs: 2000,
      paused: false,
    });
    vi.spyOn(internals, 'requestReplayPayload').mockImplementation(
      (_continuation, signal) =>
        new Promise<LiveChatPayload>((resolve, reject) => {
          pendingRequests.push({ signal, resolve, reject });
        })
    );

    internals.handleSeeked(1000);
    await vi.waitFor(() => expect(pendingRequests).toHaveLength(1));
    internals.handleSeeked(2000);
    await vi.waitFor(() => expect(pendingRequests).toHaveLength(2));
    expect(pendingRequests[0]?.signal?.aborted).toBe(true);
    expect(pendingRequests[1]?.signal?.aborted).toBe(false);

    pendingRequests[0]?.reject(new Error('late body failure'));
    pendingRequests[1]?.resolve({
      actions: [makeReplayAction('current-seek', 2000)],
      continuations: [{ playerSeekContinuationData: { continuation: 'next' } }],
    });
    await vi.waitFor(() => expect(received).toEqual(['current-seek']));
    expect(internals.replayPlayerSeekContinuation).toEqual({ continuation: 'next' });
    expect(internals.replayConsecutiveFailures).toBe(0);
    expect(internals.replayTotalFailuresSinceSuccess).toBe(0);
    expect(source.drainPendingMessages()).toEqual([]);

    source.stop();
    expect(pendingRequests[1]?.signal?.aborted).toBe(true);
  });

  it('discards a continuation response invalidated by a later seek', async () => {
    const pendingResolvers: Array<(payload: LiveChatPayload) => void> = [];
    const currentContinuation = { continuation: 'current' };
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: (() => void) | null;
      replayMode: 'continuation' | null;
      replayContinuation: InnertubeContinuationData | null;
      replayFallbackLastOffsetMs: number;
      replayConsecutiveFailures: number;
      replayTotalFailuresSinceSuccess: number;
      replayNextAllowedFetchAt: number;
      requestReplayPayload: () => Promise<LiveChatPayload>;
      handleSeeked: (offsetMs: number) => void;
    };
    sessionOf(source).callback = () => {};
    internals.replayMode = 'continuation';
    internals.replayContinuation = currentContinuation;
    internals.replayConsecutiveFailures = 2;
    internals.replayTotalFailuresSinceSuccess = 3;
    internals.replayNextAllowedFetchAt = 1234;
    vi.spyOn(internals, 'requestReplayPayload').mockImplementation(
      () =>
        new Promise<LiveChatPayload>((resolve) => {
          pendingResolvers.push(resolve);
        })
    );

    internals.handleSeeked(10_000);
    await vi.waitFor(() => expect(pendingResolvers).toHaveLength(1));
    internals.handleSeeked(20_000);
    await vi.waitFor(() => expect(pendingResolvers).toHaveLength(2));
    internals.replayConsecutiveFailures = 4;
    internals.replayTotalFailuresSinceSuccess = 8;
    internals.replayNextAllowedFetchAt = 5678;

    pendingResolvers[0]?.({
      actions: [
        {
          replayChatItemAction: {
            videoOffsetTimeMsec: 10_000,
            actions: [
              {
                addChatItemAction: {
                  item: {
                    liveChatTextMessageRenderer: {
                      id: 'stale-message',
                      authorName: { simpleText: 'Viewer' },
                      message: { runs: [{ text: 'stale' }] },
                    },
                  },
                },
              },
            ],
          },
        },
      ],
      continuations: [{ liveChatReplayContinuationData: { continuation: 'stale-next' } }],
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(internals.replayContinuation).toBe(currentContinuation);
    expect(internals.replayFallbackLastOffsetMs).toBe(-1);
    expect(internals.replayConsecutiveFailures).toBe(4);
    expect(internals.replayTotalFailuresSinceSuccess).toBe(8);
    expect(internals.replayNextAllowedFetchAt).toBe(5678);
    expect(source.drainPendingMessages()).toEqual([]);
  });

  it.each([0, 1000])(
    'replays the last continuation offset of %i ms once per seek',
    async (offsetMs) => {
      vi.useFakeTimers();
      const video = installReplayVideo();
      video.currentTime = offsetMs / 1000;
      preseedReplay(source);
      const tokens: string[] = [];
      vi.spyOn(sessionOf(source), 'requestPayload').mockImplementation(async (_fetch, token) => {
        tokens.push(token.continuation);
        const initial = token.continuation === 'initial';
        return {
          actions: (initial ? ['a', 'b'] : ['b', 'c']).map((id) => makeReplayAction(id, offsetMs)),
          continuations: initial
            ? [{ liveChatReplayContinuationData: { continuation: 'next' } }]
            : [],
        };
      });
      const received: ChatMessage[] = [];
      await expect(
        source.start((messages) => {
          received.push(...(Array.isArray(messages) ? messages : [messages]));
        })
      ).resolves.toBe('started');
      await vi.advanceTimersByTimeAsync(1000);
      expect(tokens).toEqual(['initial', 'next']);
      expect(received.map((message) => message.id)).toEqual(['a', 'b', 'c']);

      video.currentTime += 1;
      video.dispatchEvent(new Event('seeked'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(tokens).toEqual(['initial', 'next']);
      expect(source.getLatestMessages(10)).toEqual([]);

      video.currentTime = offsetMs / 1000;
      video.dispatchEvent(new Event('seeked'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(tokens).toEqual(['initial', 'next', 'initial', 'next']);
      expect(received.map((message) => message.id)).toEqual(['a', 'b', 'c', 'a', 'b', 'c']);
      expect(source.getLatestMessages(10).map((message) => message.id)).toEqual(['a', 'b', 'c']);
    }
  );

  it('preserves fallback high-water through an empty page before seeking backward', async () => {
    const received: ChatMessage[] = [];
    const initialContinuation = { continuation: 'initial' };
    const progressedContinuation = { continuation: 'at-thirty-minutes' };
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: ((messages: ChatMessage | ChatMessage[]) => void) | null;
      bootstrap: ChatBootstrapData | null;
      replayMode: 'continuation' | null;
      replayContinuation: InnertubeContinuationData | null;
      replayFallbackLastOffsetMs: number;
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
      requestReplayPayload: (
        continuation: InnertubeContinuationData,
        signal?: AbortSignal
      ) => Promise<LiveChatPayload>;
      fetchNextReplayFallbackBatch: (minimumOffsetMs: number) => Promise<boolean>;
      handleSeeked: (offsetMs: number) => void;
    };
    sessionOf(source).callback = (messages) => {
      received.push(...(Array.isArray(messages) ? messages : [messages]));
    };
    sessionOf(source).bootstrap = {
      initialContinuation,
      isReplay: true,
    } as ChatBootstrapData;
    internals.replayMode = 'continuation';
    internals.replayContinuation = progressedContinuation;
    internals.replayFallbackLastOffsetMs = 1_800_000;
    vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockReturnValue({
      offsetMs: 300_000,
      paused: false,
    });
    const requestReplayPayload = vi
      .spyOn(internals, 'requestReplayPayload')
      .mockResolvedValueOnce({
        actions: [],
        continuations: [{ liveChatReplayContinuationData: { continuation: 'after-empty-page' } }],
      })
      .mockResolvedValueOnce({
        actions: [makeReplayAction('five-minute-message', 300_000)],
        continuations: [{ liveChatReplayContinuationData: { continuation: 'after-five-minutes' } }],
      });

    await expect(internals.fetchNextReplayFallbackBatch(0)).resolves.toBe(true);
    expect(internals.replayFallbackLastOffsetMs).toBe(1_800_000);

    internals.handleSeeked(300_000);
    await vi.waitFor(() => expect(requestReplayPayload).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(received.map((message) => message.id)).toEqual(['five-minute-message'])
    );

    expect(requestReplayPayload).toHaveBeenNthCalledWith(
      2,
      initialContinuation,
      expect.any(AbortSignal)
    );
    expect(internals.replayContinuation).toEqual({ continuation: 'after-five-minutes' });
  });

  it.each([
    { case: 'an advanced chain', oldContinuation: { continuation: 'advanced' } },
    {
      case: 'an advanced chain at the exact offset',
      oldContinuation: { continuation: 'advanced' },
      lastOffsetMs: 300_000,
    },
    { case: 'a terminal chain', oldContinuation: null },
    { case: 'a throwing seek callback', oldContinuation: null, throws: true },
  ])(
    'retries the initial continuation after a failed rewind with $case',
    async ({ oldContinuation, throws, lastOffsetMs = 1_800_000 }) => {
      vi.useFakeTimers();
      const internals = (source as unknown as { driver: unknown }).driver as {
        replayMode: 'continuation';
        replayContinuation: InnertubeContinuationData | null;
        replayFallbackLastOffsetMs: number;
        cooperativeLoopGeneration: number;
        handleSeeked: (offsetMs: number) => void;
        runNetworkCycle: (generation: number) => Promise<void>;
      };
      preseedReplay(source);
      sessionOf(source).callback = vi.fn();
      vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockReturnValue({
        offsetMs: 300_000,
        paused: false,
      });
      internals.replayMode = 'continuation';
      internals.replayContinuation = oldContinuation;
      internals.replayFallbackLastOffsetMs = lastOffsetMs;
      if (throws) {
        source.onSeek = () => {
          throw new Error('Seek observer failure');
        };
      }

      const firstRewind = Promise.withResolvers<LiveChatPayload | null>();
      let initialAttempts = 0;
      const request = vi
        .spyOn(sessionOf(source), 'requestPayload')
        .mockImplementation(async (_fetch, continuation) => {
          if (continuation.continuation !== 'initial') return null;
          if (++initialAttempts === 1) return firstRewind.promise;
          return {
            actions: [makeReplayAction('rewound-message', 300_000)],
            continuations: [{ liveChatReplayContinuationData: { continuation: 'rewound-next' } }],
          };
        });

      expect(() => internals.handleSeeked(300_000)).not.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      const overlappingCycle = internals.runNetworkCycle(internals.cooperativeLoopGeneration);
      await vi.advanceTimersByTimeAsync(0);
      const requestsWhileRewinding = request.mock.calls.length;
      firstRewind.reject(new Error('Transient rewind request failure'));
      await overlappingCycle;
      await vi.advanceTimersByTimeAsync(0);
      await internals.runNetworkCycle(internals.cooperativeLoopGeneration);

      expect(request.mock.calls.map(([, token]) => token.continuation)).toEqual([
        'initial',
        'initial',
      ]);
      expect(requestsWhileRewinding).toBe(1);
      expect(internals.replayContinuation).toEqual({ continuation: 'rewound-next' });
      expect(source.drainPendingMessages().map((message) => message.id)).toEqual([
        'rewound-message',
      ]);
    }
  );

  it('discards an initialization response invalidated by a newer session', async () => {
    const pendingResolvers: Array<(payload: LiveChatPayload) => void> = [];
    const internals = (source as unknown as { driver: unknown }).driver as {
      bootstrap: ChatBootstrapData | null;
      replayMode: 'continuation' | 'playerSeek' | null;
      replayContinuation: InnertubeContinuationData | null;
      replayFallbackLastOffsetMs: number;
      requestReplayPayload: () => Promise<LiveChatPayload>;
      initializeReplaySession: () => Promise<boolean>;
    };
    sessionOf(source).bootstrap = {
      initialContinuation: { continuation: 'initial' },
      isReplay: true,
    } as ChatBootstrapData;
    vi.spyOn(internals, 'requestReplayPayload').mockImplementation(
      () =>
        new Promise<LiveChatPayload>((resolve) => {
          pendingResolvers.push(resolve);
        })
    );

    const staleInitialization = internals.initializeReplaySession();
    await vi.waitFor(() => expect(pendingResolvers).toHaveLength(1));
    const currentInitialization = internals.initializeReplaySession();
    await vi.waitFor(() => expect(pendingResolvers).toHaveLength(2));

    pendingResolvers[0]?.({
      actions: [
        {
          replayChatItemAction: {
            videoOffsetTimeMsec: 0,
            actions: [
              {
                addChatItemAction: {
                  item: {
                    liveChatTextMessageRenderer: {
                      id: 'stale-initialization-message',
                      authorName: { simpleText: 'Viewer' },
                      message: { runs: [{ text: 'stale' }] },
                    },
                  },
                },
              },
            ],
          },
        },
      ],
      continuations: [{ liveChatReplayContinuationData: { continuation: 'stale-next' } }],
    });

    await expect(staleInitialization).resolves.toBe(false);
    expect(internals.replayMode).toBeNull();
    expect(internals.replayContinuation).toBeNull();
    expect(internals.replayFallbackLastOffsetMs).toBe(-1);

    pendingResolvers[1]?.({
      actions: [
        {
          replayChatItemAction: {
            videoOffsetTimeMsec: 0,
            actions: [
              {
                addChatItemAction: {
                  item: {
                    liveChatTextMessageRenderer: {
                      id: 'current-initialization-message',
                      authorName: { simpleText: 'Viewer' },
                      message: { runs: [{ text: 'current' }] },
                    },
                  },
                },
              },
            ],
          },
        },
      ],
      continuations: [{ liveChatReplayContinuationData: { continuation: 'current-next' } }],
    });

    await expect(currentInitialization).resolves.toBe(true);
    expect(internals.replayMode).toBe('continuation');
    expect(internals.replayContinuation).toEqual({ continuation: 'current-next' });
  });

  it.each([
    { firstAbort: 'stop', oldSettlement: 'old-success' },
    { firstAbort: 'stop', oldSettlement: 'old-failure' },
    { firstAbort: 'stop', oldSettlement: 'old-abort' },
    { firstAbort: 'deadline', oldSettlement: 'old-failure' },
    { firstAbort: 'deadline', oldSettlement: 'old-abort' },
  ] as const)(
    'keeps the original $firstAbort reason until $oldSettlement and admits only the new session',
    async ({ firstAbort, oldSettlement }) => {
      vi.useFakeTimers();
      installReplayVideo();
      const deadline = new AbortController();
      const deadlineReason = new DOMException('Replay deadline', 'TimeoutError');
      vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
      const warn = vi.mocked(createLogger('ReplayChatSource').warn);
      warn.mockClear();

      const old = deferredEndpoint();
      const replacement = deferredEndpoint();
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(old.fetchResponse)
        .mockImplementationOnce(replacement.fetchResponse);
      vi.stubGlobal('fetch', fetchMock);
      preseedReplay(source);
      const retiredCallback = vi.fn();
      const oldStart = source.start(retiredCallback);
      const oldSignal = await old.signal;
      const pending: ReplayTransition[] = [];

      if (firstAbort === 'deadline') {
        deadline.abort(deadlineReason);
        pending.push('deadline');
      }
      source.stop();
      pending.push('stop');
      const reasonAtStop: unknown = oldSignal.reason;
      if (firstAbort === 'stop') {
        deadline.abort(deadlineReason);
        pending.push('deadline');
      }
      expect(oldSignal.reason).toBe(reasonAtStop);

      preseedReplay(source);
      const replacementCallback = vi.fn();
      const replacementStart = source.start(replacementCallback);
      pending.push('start');

      const waiting = observeTrace(pending, 'session');
      expect(waiting.queue.map(({ id }) => id)).toEqual(['old', 'replacement']);
      expect(oldSignal.reason).toMatchObject({
        name: waiting.firstAbort === 'deadline' ? 'TimeoutError' : 'AbortError',
      });
      if (waiting.firstAbort === 'deadline') expect(oldSignal.reason).toBe(deadlineReason);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      if (oldSettlement === 'old-success') {
        old.response.resolve(
          endpointResponse('liveChatReplayContinuationData', [makeReplayAction('old', 1_000)])
        );
      } else {
        old.response.reject(
          oldSettlement === 'old-abort' ? reasonAtStop : new Error('Late transport failure')
        );
      }

      await expect(oldStart).resolves.toBe('retryable');
      const replacementSignal = await replacement.signal;
      expect(replacementSignal.aborted).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(retiredCallback).not.toHaveBeenCalled();
      expect(source.getLatestMessages(2)).toEqual([]);

      replacement.response.resolve(
        endpointResponse('liveChatReplayContinuationData', [makeReplayAction('replacement', 1_000)])
      );
      await expect(replacementStart).resolves.toBe('started');
      const finished = observeTrace(
        [...pending, oldSettlement, 'begin-replacement', 'replacement-success'],
        'session'
      );
      expect(source.getLatestMessages(2).map((message) => message.id)).toEqual(finished.displayed);
      expect(replacementCallback).toHaveBeenCalledExactlyOnceWith(
        [expect.objectContaining({ id: 'replacement' })],
        false
      );
      const deadlineDiagnostics = warn.mock.calls.filter(
        ([key]) => key === 'chat.replay.fetch-timeout'
      );
      expect(deadlineDiagnostics).toHaveLength(finished.oldOutcome === 'deadline' ? 1 : 0);
    }
  );

  it.each(['old-success', 'old-failure'] as const)(
    'rejects stale $0 and starts the replacement seek only after transport settlement',
    async (oldSettlement) => {
      vi.useFakeTimers();
      const video = installReplayVideo();
      const old = deferredEndpoint();
      const replacement = deferredEndpoint();
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(endpointResponse('playerSeekContinuationData'))
        .mockResolvedValueOnce(endpointResponse('playerSeekContinuationData'))
        .mockImplementationOnce(old.fetchResponse)
        .mockImplementationOnce(replacement.fetchResponse);
      vi.stubGlobal('fetch', fetchMock);
      preseedReplay(source);
      const callback = vi.fn();
      await expect(source.start(callback)).resolves.toBe('started');
      // Allow the first display/network ticks to run at the already-seeded offset.
      await vi.advanceTimersByTimeAsync(0);

      video.currentTime = 2;
      video.dispatchEvent(new Event('seeked'));
      const oldSignal = await old.signal;
      video.currentTime = 3;
      video.dispatchEvent(new Event('seeked'));

      const waiting = observeTrace(['seek'], 'seek');
      expect(waiting.active).toBe('old');
      expect(oldSignal.reason).toMatchObject({ name: 'AbortError' });
      expect(waiting.firstAbort).toBe('seek');
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      if (oldSettlement === 'old-success') {
        old.response.resolve(
          endpointResponse('playerSeekContinuationData', [makeReplayAction('old', 2_000)])
        );
      } else {
        old.response.reject(new Error('Late seek transport failure'));
      }

      const replacementSignal = await replacement.signal;
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(replacementSignal.aborted).toBe(false);
      expect(callback).not.toHaveBeenCalled();
      expect(source.getLatestMessages(2)).toEqual([]);

      replacement.response.resolve(
        endpointResponse('playerSeekContinuationData', [makeReplayAction('replacement', 3_000)])
      );
      const finished = observeTrace(
        ['seek', oldSettlement, 'begin-replacement', 'replacement-success'],
        'seek'
      );
      await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
      expect(source.getLatestMessages(2).map((message) => message.id)).toEqual(finished.displayed);
      expect(source.getHealthSnapshot().isInBackoff).toBe(false);
    }
  );

  it('follows initial continuations until the buffer reaches current playback', async () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      bootstrap: ChatBootstrapData | null;
      getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
      requestReplayPayload: () => Promise<LiveChatPayload>;
      initializeReplaySession: () => Promise<boolean>;
    };
    sessionOf(source).bootstrap = {
      initialContinuation: { continuation: 'initial' },
      isReplay: true,
    } as ChatBootstrapData;
    vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockReturnValue({
      offsetMs: 20_000,
      paused: false,
    });
    const requestReplayPayload = vi
      .spyOn(internals, 'requestReplayPayload')
      .mockResolvedValueOnce({
        actions: [makeReplayAction('old', 0)],
        continuations: [{ liveChatReplayContinuationData: { continuation: 'next' } }],
      })
      .mockResolvedValueOnce({
        actions: [makeReplayAction('current', 19_000)],
        continuations: [{ liveChatReplayContinuationData: { continuation: 'later' } }],
      });

    await expect(internals.initializeReplaySession()).resolves.toBe(true);

    expect(requestReplayPayload).toHaveBeenCalledTimes(2);
    expect(source.drainPendingMessages().map((message) => message.id)).toEqual(['current']);
  });

  it('rejects replay startup when its initial page has neither token mode', async () => {
    source.setInitialBootstrap({
      initialContinuation: { continuation: 'initial' },
      isReplay: true,
    } as ChatBootstrapData);
    const internals = (source as unknown as { driver: unknown }).driver as {
      requestReplayPayload: () => Promise<LiveChatPayload>;
    };
    const request = vi.spyOn(internals, 'requestReplayPayload').mockResolvedValue({
      actions: [],
      continuations: [],
    });

    await expect(source.start(vi.fn())).resolves.toBe('retryable');
    expect(request).toHaveBeenCalledOnce();
    expect(source.getHealthSnapshot().observerAlive).toBe(false);
    source.stop();
  });

  it.each([{}, { continuationContents: { liveChatContinuation: null } }])(
    'does not count an invalid replay response as activity, but accepts a valid empty page: %j',
    async (invalidResponse) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-08-02T00:00:00Z'));
      source.setInitialBootstrap({
        initialContinuation: { continuation: 'initial' },
        isReplay: true,
      } as ChatBootstrapData);
      await expect(
        sessionOf(source).requestPayload(async () => invalidResponse, { continuation: 'initial' })
      ).rejects.toThrow('Live chat response is missing its continuation payload');
      expect(source.getHealthSnapshot().recentlyActive).toBe(false);

      const validEmptyPage = {
        continuationContents: { liveChatContinuation: { actions: [], continuations: [] } },
      };
      await expect(
        sessionOf(source).requestPayload(async () => validEmptyPage, { continuation: 'initial' })
      ).resolves.toEqual({ actions: [], continuations: [] });
      expect(source.getHealthSnapshot().recentlyActive).toBe(true);
    }
  );

  it.each(['playerSeek', 'continuation'] as const)(
    'counts an invalid %s replay page as a failure and resets on a valid empty page',
    async (mode) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-08-02T00:00:00Z'));
      const current = { continuation: 'current' };
      const internals = (source as unknown as { driver: unknown }).driver as {
        replayMode: 'playerSeek' | 'continuation' | null;
        replayPlayerSeekContinuation: InnertubeContinuationData | null;
        replayContinuation: InnertubeContinuationData | null;
        replayConsecutiveFailures: number;
        replayTotalFailuresSinceSuccess: number;
        replayNextAllowedFetchAt: number;
        requestReplayPayload: () => Promise<LiveChatPayload | null>;
        fetchReplayPlayerSeek: (offsetMs: number) => Promise<boolean>;
        fetchNextReplayFallbackBatch: (minimumOffsetMs: number) => Promise<boolean>;
      };
      internals.replayMode = mode;
      internals.replayPlayerSeekContinuation = mode === 'playerSeek' ? current : null;
      internals.replayContinuation = mode === 'continuation' ? current : null;
      internals.replayConsecutiveFailures = 4;
      internals.replayTotalFailuresSinceSuccess = 14;
      const request = vi.spyOn(internals, 'requestReplayPayload');
      request
        .mockRejectedValueOnce(new LiveChatProtocolError('invalid continuation payload'))
        .mockResolvedValueOnce({
          actions: [],
          continuations: [
            mode === 'playerSeek'
              ? { playerSeekContinuationData: { continuation: 'healthy' } }
              : { liveChatReplayContinuationData: { continuation: 'healthy' } },
          ],
        });
      const fetchPage = (): Promise<boolean> =>
        mode === 'playerSeek'
          ? internals.fetchReplayPlayerSeek(1000)
          : internals.fetchNextReplayFallbackBatch(0);

      await expect(fetchPage()).resolves.toBe(false);
      expect(internals.replayConsecutiveFailures).toBe(0);
      expect(internals.replayTotalFailuresSinceSuccess).toBe(15);
      expect(source.getHealthSnapshot().isInBackoff).toBe(true);
      expect(
        mode === 'playerSeek'
          ? internals.replayPlayerSeekContinuation
          : internals.replayContinuation
      ).toBe(current);

      await expect(fetchPage()).resolves.toBe(true);
      expect(internals.replayConsecutiveFailures).toBe(0);
      expect(internals.replayTotalFailuresSinceSuccess).toBe(0);
      expect(internals.replayNextAllowedFetchAt).toBe(0);
      expect(source.getHealthSnapshot().isInBackoff).toBe(false);
      expect(
        mode === 'playerSeek'
          ? internals.replayPlayerSeekContinuation
          : internals.replayContinuation
      ).toEqual({ continuation: 'healthy' });
      expect(source.drainPendingMessages()).toEqual([]);
    }
  );

  it.each([3, 12])(
    'bounds empty sequential catch-up to the effective replayBatchLimit of %i pages',
    async (limit) => {
      expect(DEFAULT_SETTINGS.replayBatchLimit).toBe(12);
      const settings =
        limit === 12 ? DEFAULT_SETTINGS : { ...DEFAULT_SETTINGS, replayBatchLimit: limit };
      source = new ReplayChatSource(() => settings);
      source.setInitialBootstrap({
        initialContinuation: { continuation: 'initial' },
        isReplay: true,
      } as ChatBootstrapData);
      const internals = (source as unknown as { driver: unknown }).driver as {
        getPlaybackSnapshot: () => { offsetMs: number; paused: boolean };
        requestReplayPayload: (continuation: InnertubeContinuationData) => Promise<LiveChatPayload>;
      };
      vi.spyOn(sessionOf(source), 'getPlaybackSnapshot').mockReturnValue({
        offsetMs: 20_000,
        paused: false,
      });
      const requests: string[] = [];
      vi.spyOn(internals, 'requestReplayPayload').mockImplementation(async (continuation) => {
        requests.push(continuation.continuation);
        return {
          actions: [],
          continuations: [
            { liveChatReplayContinuationData: { continuation: `page-${requests.length}` } },
          ],
        };
      });

      await expect(source.start(vi.fn())).resolves.toBe('started');
      expect(requests).toEqual([
        'initial',
        ...Array.from({ length: limit }, (_, index) => `page-${index + 1}`),
      ]);
      expect(source.drainPendingMessages()).toEqual([]);
      source.stop();
    }
  );

  it('does not refetch an empty player-seek buffer until playback advances', () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      replayMode: 'playerSeek' | null;
      replayPlayerSeekContinuation: InnertubeContinuationData | null;
      lastReplayRequestedOffsetMs: number;
      shouldFetchReplayAtOffset: (offsetMs: number) => boolean;
    };
    internals.replayMode = 'playerSeek';
    internals.replayPlayerSeekContinuation = { continuation: 'next' };
    internals.lastReplayRequestedOffsetMs = 1000;

    expect(internals.shouldFetchReplayAtOffset(1000)).toBe(false);
    expect(internals.shouldFetchReplayAtOffset(1999)).toBe(false);
    expect(internals.shouldFetchReplayAtOffset(2000)).toBe(true);
  });

  it('restarts the cooperative loop after successful replay-session recovery', async () => {
    const internals = (source as unknown as { driver: unknown }).driver as {
      pollPlayerSeekReplay: (
        playback: { offsetMs: number; paused: boolean },
        signal?: AbortSignal
      ) => Promise<boolean>;
      shouldFetchReplayAtOffset: (offsetMs: number) => boolean;
      fetchReplayPlayerSeek: (offsetMs: number, signal?: AbortSignal) => Promise<boolean>;
      needsReplaySessionRecovery: () => boolean;
      refreshBootstrap: (
        signal?: AbortSignal,
        accept?: (candidate: ChatBootstrapData) => boolean
      ) => Promise<ChatBootstrapData | null>;
      initializeReplaySession: (signal?: AbortSignal) => Promise<boolean>;
      startCooperativeLoop: (signal?: AbortSignal) => void;
      installSeekListeners: (signal?: AbortSignal) => void;
    };
    vi.spyOn(internals, 'shouldFetchReplayAtOffset').mockReturnValue(true);
    vi.spyOn(internals, 'fetchReplayPlayerSeek').mockResolvedValue(false);
    vi.spyOn(internals, 'needsReplaySessionRecovery').mockReturnValue(true);
    vi.spyOn(sessionOf(source), 'refreshBootstrap').mockResolvedValue({
      isReplay: true,
    } as ChatBootstrapData);
    vi.spyOn(internals, 'initializeReplaySession').mockResolvedValue(true);
    const startLoop = vi.spyOn(internals, 'startCooperativeLoop').mockImplementation(() => {});
    const installSeekListeners = vi
      .spyOn(internals, 'installSeekListeners')
      .mockImplementation(() => {});

    await expect(internals.pollPlayerSeekReplay({ offsetMs: 1000, paused: false })).resolves.toBe(
      true
    );
    expect(startLoop).toHaveBeenCalledOnce();
    expect(installSeekListeners).toHaveBeenCalledOnce();
  });

  it('does not poll player-seek replay while fetch backoff is active', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-02T00:00:00Z'));

    const internals = (source as unknown as { driver: unknown }).driver as {
      replayNextAllowedFetchAt: number;
      pollPlayerSeekReplay: (playback: { offsetMs: number; paused: boolean }) => Promise<boolean>;
      shouldFetchReplayAtOffset: (offsetMs: number) => boolean;
      fetchReplayPlayerSeek: (offsetMs: number) => Promise<boolean>;
    };
    internals.replayNextAllowedFetchAt = Date.now() + 5000;
    const shouldFetch = vi.spyOn(internals, 'shouldFetchReplayAtOffset').mockReturnValue(true);
    const fetchReplay = vi.spyOn(internals, 'fetchReplayPlayerSeek').mockResolvedValue(true);

    await expect(internals.pollPlayerSeekReplay({ offsetMs: 1000, paused: false })).resolves.toBe(
      false
    );
    expect(shouldFetch).not.toHaveBeenCalled();
    expect(fetchReplay).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5000);
    await expect(internals.pollPlayerSeekReplay({ offsetMs: 1000, paused: false })).resolves.toBe(
      true
    );
    expect(fetchReplay).toHaveBeenCalledOnce();
  });

  it('backs off after five player-seek failures and recovers from a rejected live bootstrap', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-02T00:00:00Z'));
    const player = document.createElement('div');
    player.id = 'movie_player';
    const video = document.createElement('video');
    player.append(video);
    document.body.append(player);
    const originalBootstrap = {
      initialContinuation: { continuation: 'old-initial' },
      isReplay: true,
    } as ChatBootstrapData;
    const validBootstrap = {
      initialContinuation: { continuation: 'new-initial' },
      isReplay: true,
    } as ChatBootstrapData;
    source.setInitialBootstrap(originalBootstrap);
    bootstrapMocks.refreshBootstrap
      .mockResolvedValueOnce({ isReplay: false } as ChatBootstrapData)
      .mockResolvedValueOnce(validBootstrap);

    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: ((messages: ChatMessage | ChatMessage[]) => void) | null;
      bootstrap: ChatBootstrapData | null;
      replayMode: 'playerSeek' | 'continuation' | null;
      replayPlayerSeekContinuation: InnertubeContinuationData | null;
      replayContinuation: InnertubeContinuationData | null;
      pollPlayerSeekReplay: (playback: { offsetMs: number; paused: boolean }) => Promise<boolean>;
      pollContinuationReplay: (offsetMs: number) => Promise<boolean>;
      requestReplayPayload: (continuation: InnertubeContinuationData) => Promise<LiveChatPayload>;
    };
    sessionOf(source).callback = vi.fn();
    internals.replayMode = 'playerSeek';
    internals.replayPlayerSeekContinuation = { continuation: 'old-seek' };
    let requests = 0;
    const request = vi.spyOn(internals, 'requestReplayPayload').mockImplementation(async () => {
      requests++;
      if (requests <= 16) throw new Error('transient replay transport failure');
      return {
        actions: requests === 17 ? [makeReplayAction('recovered-sequential', 0)] : [],
        continuations: [
          {
            liveChatReplayContinuationData: {
              continuation: requests === 17 ? 'new-sequential' : 'next-sequential',
            },
          },
        ],
      };
    });
    const playback = { offsetMs: 1000, paused: false };

    for (let attempt = 1; attempt <= 15; attempt++) {
      if (attempt === 6 || attempt === 11) vi.setSystemTime(Date.now() + 5000);
      await expect(internals.pollPlayerSeekReplay(playback)).resolves.toBe(false);
      expect(request).toHaveBeenCalledTimes(attempt);
      if (attempt === 5 || attempt === 10) {
        expect(source.getHealthSnapshot().isInBackoff).toBe(true);
        vi.setSystemTime(Date.now() + 4999);
        await expect(internals.pollPlayerSeekReplay(playback)).resolves.toBe(false);
        expect(request).toHaveBeenCalledTimes(attempt);
        vi.setSystemTime(Date.now() - 4999);
      }
    }

    expect(bootstrapMocks.refreshBootstrap).toHaveBeenCalledOnce();
    expect(sessionOf(source).bootstrap).toBe(originalBootstrap);
    expect(internals.replayMode).toBe('playerSeek');
    expect(source.getHealthSnapshot().isInBackoff).toBe(true);

    vi.setSystemTime(Date.now() + 5000);
    await expect(internals.pollPlayerSeekReplay(playback)).resolves.toBe(true);
    expect(request).toHaveBeenCalledTimes(17);
    expect(bootstrapMocks.refreshBootstrap).toHaveBeenCalledTimes(2);
    expect(sessionOf(source).bootstrap).toBe(validBootstrap);
    expect(internals.replayMode).toBe('continuation');
    expect(internals.replayContinuation).toEqual({ continuation: 'new-sequential' });
    expect(source.getHealthSnapshot().observerAlive).toBe(true);

    await expect(internals.pollContinuationReplay(1000)).resolves.toBe(true);
    expect(request).toHaveBeenCalledTimes(18);
    expect(internals.replayContinuation).toEqual({ continuation: 'next-sequential' });

    const onSeek = vi.fn();
    source.onSeek = onSeek;
    video.dispatchEvent(new Event('seeked'));
    expect(onSeek).toHaveBeenCalledOnce();
    source.stop();
  });

  it('does not apply player-seek session refresh to accumulated sequential failures', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-02T00:00:00Z'));
    const internals = (source as unknown as { driver: unknown }).driver as {
      replayMode: 'playerSeek' | 'continuation' | null;
      replayContinuation: InnertubeContinuationData | null;
      pollContinuationReplay: (offsetMs: number) => Promise<boolean>;
      requestReplayPayload: () => Promise<LiveChatPayload>;
    };
    internals.replayMode = 'continuation';
    internals.replayContinuation = { continuation: 'sequential' };
    const request = vi
      .spyOn(internals, 'requestReplayPayload')
      .mockRejectedValue(new Error('sequential transport failure'));

    for (let attempt = 1; attempt <= 15; attempt++) {
      if (attempt === 6 || attempt === 11) vi.setSystemTime(Date.now() + 5000);
      await expect(internals.pollContinuationReplay(1000)).resolves.toBe(false);
      expect(request).toHaveBeenCalledTimes(attempt);
    }

    expect(bootstrapMocks.refreshBootstrap).not.toHaveBeenCalled();
    expect(internals.replayMode).toBe('continuation');
  });

  it('stop() is idempotent', () => {
    expect(() => source.stop()).not.toThrow();
    expect(() => source.stop()).not.toThrow();
  });

  it('releases seek listener and signal references when the loop stops', () => {
    const cleanup = vi.fn();
    const signal = new AbortController().signal;
    const internals = (source as unknown as { driver: unknown }).driver as {
      seekListenerCleanup: (() => void) | null;
      seekSignal: AbortSignal | null;
      stopCooperativeLoop: () => void;
    };
    internals.seekListenerCleanup = cleanup;
    internals.seekSignal = signal;

    internals.stopCooperativeLoop();
    internals.stopCooperativeLoop();

    expect(cleanup).toHaveBeenCalledOnce();
    expect(internals.seekListenerCleanup).toBeNull();
    expect(internals.seekSignal).toBeNull();
  });

  it('clears a prior seek listener when no replacement video exists', () => {
    const cleanup = vi.fn();
    const signal = new AbortController().signal;
    const internals = (source as unknown as { driver: unknown }).driver as {
      seekListenerCleanup: (() => void) | null;
      seekSignal: AbortSignal | null;
      installSeekListeners: (signal?: AbortSignal) => void;
    };
    internals.seekListenerCleanup = cleanup;
    internals.seekSignal = signal;

    internals.installSeekListeners(signal);

    expect(cleanup).toHaveBeenCalledOnce();
    expect(internals.seekListenerCleanup).toBeNull();
    expect(internals.seekSignal).toBeNull();
  });

  it('rebinds the seek listener when YouTube replaces the video element', async () => {
    vi.useFakeTimers();
    const player = document.createElement('div');
    player.id = 'movie_player';
    const initialVideo = document.createElement('video');
    player.append(initialVideo);
    document.body.append(player);

    const onSeek = vi.fn();
    const internals = (source as unknown as { driver: unknown }).driver as {
      callback: (() => void) | null;
      onSeek?: () => void;
      launch: (signal?: AbortSignal) => void;
    };
    sessionOf(source).callback = () => {};
    source.onSeek = onSeek;
    internals.launch();

    const replacementVideo = document.createElement('video');
    initialVideo.replaceWith(replacementVideo);
    await vi.advanceTimersByTimeAsync(1000);

    replacementVideo.dispatchEvent(new Event('seeked'));
    expect(onSeek).toHaveBeenCalledOnce();

    initialVideo.dispatchEvent(new Event('seeked'));
    expect(onSeek).toHaveBeenCalledOnce();
    source.stop();
  });

  it('aborts a hung replay request after the fetch timeout', async () => {
    const timeoutController = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutController.signal);

    const internals = (source as unknown as { driver: unknown }).driver as {
      requestReplayPayload: (
        continuation: InnertubeContinuationData,
        signal?: AbortSignal
      ) => Promise<unknown>;
      requestPayload: (...args: unknown[]) => Promise<unknown>;
    };
    const requestPayload = vi
      .spyOn(sessionOf(source), 'requestPayload')
      .mockImplementation((_fetchFn, _continuation, ...fetchArgs) => {
        const signal = fetchArgs.at(-1) as AbortSignal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          );
        });
      });
    const request = internals.requestReplayPayload({ continuation: 'test' });

    expect(timeoutSpy).toHaveBeenCalledWith(20_000);
    expect(requestPayload).toHaveBeenCalledTimes(1);
    timeoutController.abort();

    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  });
});
