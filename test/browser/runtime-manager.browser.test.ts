// SPDX-License-Identifier: MIT

import type { ChatMessage, OverlaySettings } from '@app-types';
import { Overlay } from '@app/overlay';
import { RuntimeManager } from '@app/runtime-manager';
import { LiveChatSource } from '@chat/source-live';
import { ReplayChatSource } from '@chat/source-replay';
import * as youtubeApi from '@chat/youtube/api';
import { CanvasRenderer } from '@renderer/canvas-renderer';
import { RenderWorkerManager } from '@renderer/worker/manager';
import {
  isValidWorkerBatchReceipt,
  isValidWorkerMessageSnapshot,
} from '@renderer/worker/protocol-guards';
import type { WorkerBatchReceipt, WorkerMessageSnapshot } from '@renderer/worker/types';
import { DEFAULT_SETTINGS } from '@settings/defaults';
import type { BacklogInjectionController, BacklogRestartEntry } from '@util/backlog-controller';
import { ObservabilityReporter } from '@util/observability';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { MessageAccounting, type PendingOwner } from '../helpers/message-accounting';

vi.mock('@chat/youtube/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chat/youtube/api')>();
  return { ...actual, bootstrapChatSession: vi.fn(actual.bootstrapChatSession) };
});

// RuntimeManager requires getCurrentUrl, getSettings, isValidPage callbacks.
// Tests verify constructor, settings access via backdoor, and health shape.

function makeDefaults(overrides: Partial<OverlaySettings> = {}): OverlaySettings {
  const d = {
    enabled: true,
    danmakuMode: 'scroll' as const,
    speedPxPerSec: 250,
    fontSize: 32,
    opacity: 1,
    superChatOpacity: 0.95,
    safeTop: 0,
    safeBottom: 0,
    maxConcurrentMessages: 300,
    allowShortTextMessages: false,
    minTextLength: 1,
    logLevel: 'warn' as const,
    showAuthor: {
      normal: false,
      member: true,
      moderator: true,
      owner: true,
      verified: true,
      superChat: true,
    },
    colors: {
      normal: '#FFFFFF',
      member: '#0F9D58',
      moderator: '#5E84F1',
      owner: '#FFD600',
      verified: '#AAAAAA',
    },
    outline: { enabled: true, widthPx: 2, opacity: 0.7 },
    laneSpacing: 1,
    showDebugOverlay: false,
    ignoreReducedMotion: false,
    authorRateLimit: 'normal' as const,
    backlogMaxRate: 10,
    backlogSpeedMultiplier: 1,
    backlogMode: 'playback' as const,
    backlogRecentMinutes: 5,
    backlogOpacityMultiplier: 0.5,
    depthLayersEnabled: false,
    depthNearSpeedMul: 1.2,
    depthFarSpeedMul: 0.8,
    depthFarOpacityMul: 0.6,
    modOwnerDurationMultiplier: 1.5,
    showSuperChatAmount: true,
    fontWeight: 'bold' as const,
    fontFamily: "'YouTube Sans', 'Roboto', 'Arial', sans-serif",
    preserveUserColor: true,
    superChatMaxBodyLines: 3,
    membershipMaxBodyLines: 2,
    fadeDurationMs: 300,
    minPollIntervalMs: 1000,
    maxPollIntervalMs: 10000,
    language: 'en' as const,
    translationEnabled: false,
    translationService: 'auto' as const,
    translationSource: 'auto' as const,
    translationTarget: 'en' as const,
    translationMode: 'dual' as const,
    exitPaddingPx: 50,
    scrollDurationMinMs: 3000,
    scrollDurationMaxMs: 15000,
    topBottomDurationMs: 5000,
    queueMaxSize: 500,
    backgroundQueueMax: 200,
    maxMessageAgeMs: 30000,
    headwayGapRatio: 0.3,
    emojiCacheMb: 20,
    photoCacheMb: 10,
    stickerCacheMb: 5,
    textCacheMb: 5,
    translationBatchSize: 5,
    emojiFetchLimit: 20,
    failedEmojiRetryMins: 5,
    burstSampleWindow: 60,
    burstElevatedThreshold: 5,
    burstHighThreshold: 15,
    burstExtremeThreshold: 30,
    backlogInjectionMax: 50,
    backlogDensityRampMs: 5000,
    livePollFallbackMs: 2000,
    livePollFailureLimit: 5,
    speedBoostThreshold: 2,
    backlogPauseThreshold: 0.3,
    backlogResumeThreshold: 0.1,
    activityTimeoutMs: 60000,
    staggerMaxDelayMs: 100,
    staggerMediumDelayMs: 50,
    emojiFetchTimeoutMs: 5000,
    backlogDensityRampMaxMs: 10000,
    backlogInjectionRateMin: 1,
    speedBoostMax: 1,
    speedBoostDenom: 2,
    backlogToggleCooldownMs: 2000,
    replayPrefetchPages: 50,
    replayBatchLimit: 50,
    ...overrides,
  } as OverlaySettings;
  return d;
}

describe('RuntimeManager', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const createOpts = (
    overrides: { url?: string; settings?: OverlaySettings; valid?: boolean } = {}
  ) => ({
    getCurrentUrl: () => overrides.url ?? 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    getSettings: () => overrides.settings ?? makeDefaults(),
    isValidPage: () => overrides.valid ?? true,
  });

  const readyBootstrap = (isReplay: boolean) => ({
    status: 'ready' as const,
    data: {
      videoId: 'video',
      isReplay,
      clientContext: {},
      clientNameHeader: 'WEB',
      ytcfg: {},
      initialContinuation: { continuation: 'initial' },
    },
  });

  const installPlayer = (): HTMLElement => {
    const player = document.createElement('div');
    player.id = 'movie_player';
    player.style.width = '640px';
    player.style.height = '360px';
    Object.defineProperty(player, 'offsetWidth', { configurable: true, value: 640 });
    Object.defineProperty(player, 'offsetHeight', { configurable: true, value: 360 });
    document.body.append(player);
    vi.spyOn(RenderWorkerManager.prototype, 'init').mockReturnValue({
      started: false,
      canvasTransferred: false,
    });
    return player;
  };

  it('retains admitted pending work through play, duplicate admission, and replacement', () => {
    const rm = new RuntimeManager(
      createOpts({ settings: makeDefaults({ backlogMode: 'full', backlogMaxRate: 0 }) })
    );
    const player = installPlayer();
    const video = document.createElement('video');
    player.append(video);
    const pending: ChatMessage[] = [];
    const renderer = {
      addMessage: vi.fn((message: ChatMessage) => pending.push(message)),
      requeueAdmittedMessage: vi.fn(),
      setStandbyStatus: vi.fn(),
      pauseForVideo: vi.fn(),
      resumeForVideo: vi.fn(),
      drainPendingQueue: vi.fn(() =>
        pending.splice(0).map((message) => ({ message, trackDrops: true }))
      ),
      getLaneUtilization: () => 0,
      laneCount: 8,
      observability: new ObservabilityReporter(),
    };
    const chatSource = { mode: 'live', setPauseReason: vi.fn() };
    const internal = rm as unknown as {
      state: string;
      settings: OverlaySettings;
      sessionDedup: { clear(): void };
      renderer: typeof renderer | null;
      chatSource: typeof chatSource | null;
      backlogController: {
        updateConfig(config: { backlogMaxRate: number }): void;
        drainPending(): ChatMessage[];
        destroy(): void;
      } | null;
      startVideoPauseListeners(): void;
      stopVideoPauseListeners(): void;
      routeMessages(messages: ChatMessage[]): void;
    };
    internal.state = 'active';
    internal.settings = makeDefaults({ backlogMode: 'full', backlogMaxRate: 0 });
    internal.renderer = renderer;
    internal.chatSource = chatSource;
    const known: ChatMessage = {
      id: 'accepted-pending',
      text: 'pending',
      content: [{ type: 'text', content: 'pending' }],
      kind: 'text',
      timestamp: Date.now(),
      authorType: 'normal',
    };
    try {
      internal.startVideoPauseListeners();
      internal.routeMessages([known]);
      expect(pending).toEqual([known]);
      Object.defineProperty(video, 'paused', { configurable: true, value: false });
      video.dispatchEvent(new Event('play'));
      expect(renderer.drainPendingQueue).toHaveBeenCalledExactlyOnceWith();
      expect(renderer.resumeForVideo).toHaveBeenCalledExactlyOnceWith();
      expect(pending).toEqual([]);
      const backlog = internal.backlogController;
      if (!backlog) throw new Error('Expected backlog controller after queue transfer');
      expect(backlog.drainPending()).toEqual([known]);

      internal.sessionDedup.clear();
      internal.routeMessages([{ ...known }]);
      expect(renderer.addMessage).toHaveBeenCalledTimes(1);

      const replacement: ChatMessage = { ...known, actionType: 'replace', text: 'new' };
      internal.routeMessages([replacement]);
      expect(backlog.drainPending()).toEqual([replacement]);
      backlog.updateConfig({ backlogMaxRate: 10 });
      expect(renderer.requeueAdmittedMessage).toHaveBeenCalledExactlyOnceWith(replacement, {
        trackDrops: true,
      });
      internal.routeMessages([{ ...known }]);
      expect(renderer.addMessage).toHaveBeenCalledTimes(1);
    } finally {
      internal.stopVideoPauseListeners();
      internal.backlogController?.destroy();
      player.remove();
    }
  });

  it('follows each admitted ID through Worker fallback, same-media restart and fresh Worker draw', async () => {
    const player = document.createElement('div');
    player.id = 'movie_player';
    player.style.cssText = 'width:640px;height:360px';
    const video = document.createElement('video');
    let paused = false;
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused });
    player.append(video);
    document.body.append(player);
    vi.mocked(youtubeApi.bootstrapChatSession)
      .mockResolvedValueOnce(readyBootstrap(true))
      .mockResolvedValueOnce(readyBootstrap(true));
    vi.spyOn(ReplayChatSource.prototype, 'start').mockResolvedValue('started');
    const settings: OverlaySettings = {
      ...DEFAULT_SETTINGS,
      danmakuMode: 'top',
      topBottomDurationMs: 10_000,
      backlogMode: 'none',
      backlogMaxRate: 0,
      staggerMaxDelayMs: 0,
      staggerMediumDelayMs: 0,
      fadeDurationMs: 0,
    };
    const rm = new RuntimeManager(createOpts({ settings }));
    const internal = rm as unknown as {
      renderer: CanvasRenderer | null;
      backlogController: BacklogInjectionController | null;
      routeMessages(messages: ChatMessage[]): void;
      restartChatSourceSoft(): Promise<void>;
    };
    const readRenderer = () => {
      const renderer = internal.renderer;
      if (!renderer) throw new Error('Expected a running renderer');
      const state = renderer as unknown as {
        workerManager: { worker: Worker | null; isActive: boolean };
        fallbackInProgress: boolean;
        pendingQueue: { toArray(): ChatMessage[] };
        activeMessages: { message: ChatMessage }[];
      };
      const worker = state.workerManager.worker;
      if (!(worker instanceof Worker) || !state.workerManager.isActive) {
        throw new Error('Expected a native OffscreenCanvas Worker');
      }
      return { renderer, state, worker };
    };
    const create = (id: string, text: string): ChatMessage & { id: string } => ({
      id,
      text,
      content: [{ type: 'text', content: text }],
      kind: 'text',
      authorType: 'normal',
      timestamp: Date.now(),
    });
    const displayed = create('before-restart', 'Shown in the first Worker');
    const pendingA = create('pending-A', 'First payload A');
    const pendingB = create('pending-B', 'Unchanged payload B');
    const pending = [pendingA, pendingB];
    const latest = { ...create('pending-A', 'Latest payload A'), actionType: 'replace' as const };
    const rows = (messages: readonly { id?: string | undefined; text: string }[]) =>
      messages.map(({ id, text }) => [id, text]);
    const pendingIds = pending.map(({ id }) => id);
    const expected = rows([latest, pendingB]);
    const ledger = new MessageAccounting(32);
    const owner = (epoch: number, stage: PendingOwner['stage']): PendingOwner => ({ epoch, stage });
    const idsAt = (messages: readonly ChatMessage[], at: PendingOwner) =>
      messages.map(({ id }) => {
        if (!id) throw new Error('Pending message has no ID');
        return { id, at };
      });
    const listeners = new AbortController();
    const observe = (worker: Worker) => {
      const observed = {
        sequence: 0,
        snapshot: null as WorkerMessageSnapshot | null,
        visible: [] as (string | undefined)[][],
      };
      type WorkerObservation =
        | WorkerBatchReceipt
        | WorkerMessageSnapshot
        | { type: 'liveRegionSnippets'; messages: Pick<ChatMessage, 'id' | 'text'>[] };
      worker.addEventListener(
        'message',
        ({ data }: MessageEvent<WorkerObservation>) => {
          if (isValidWorkerBatchReceipt(data)) observed.sequence = data.batchSequence;
          if (isValidWorkerMessageSnapshot(data)) observed.snapshot = data;
          if (data.type === 'liveRegionSnippets') {
            observed.visible = rows(data.messages);
          }
        },
        { signal: listeners.signal }
      );
      return observed;
    };
    const wait = { timeout: 5_000 };
    try {
      await rm.start();
      const first = readRenderer();
      const original = observe(first.worker);
      internal.routeMessages([displayed]);
      await vi.waitFor(() => expect(original.visible).toEqual(rows([displayed])), wait);
      first.renderer.pause();
      const priorSequence = original.sequence;
      internal.routeMessages(pending);
      await vi.waitFor(() => expect(original.sequence).toBeGreaterThan(priorSequence), wait);
      // This read-only protocol snapshot leaves the manager's recovery ownership intact.
      first.worker.postMessage({ type: 'snapshotMessages', requestId: 791 });
      await vi.waitFor(() => expect(original.snapshot?.requestId).toBe(791), wait);
      expect(original.snapshot?.activeMessageIds).toEqual([displayed.id]);
      expect(original.snapshot?.pendingMessageIds).toEqual(pendingIds);
      expect(original.snapshot?.totalPresented).toBe(1);
      ledger.admit(displayed.id, owner(0, 'renderer'));
      ledger.present(displayed.id, owner(0, 'renderer'));
      const workerPending = original.snapshot?.pendingMessageIds ?? [];
      for (const { id } of pending) ledger.admit(id, owner(0, 'renderer'));
      ledger.verifyPending(workerPending.map((id) => ({ id, at: owner(0, 'renderer') })));

      paused = true;
      video.dispatchEvent(new Event('pause'));
      first.renderer.fallbackToMainThread('controlled-worker-failure');
      await vi.waitFor(() => expect(first.state.fallbackInProgress).toBe(false), wait);
      expect(first.state.workerManager.worker).toBeNull();
      expect(first.state.activeMessages.map(({ message }) => message.id)).toEqual([displayed.id]);
      const fallbackPending = first.state.pendingQueue.toArray();
      expect(rows(fallbackPending)).toEqual(rows(pending));
      const fallbackOwners = idsAt(fallbackPending, owner(0, 'fallback'));
      for (const { id, at } of fallbackOwners) ledger.move(id, owner(0, 'renderer'), at);
      ledger.verifyPending(fallbackOwners);
      paused = false;
      video.dispatchEvent(new Event('playing'));
      expect(first.state.pendingQueue.toArray()).toEqual([]);
      const backlog = internal.backlogController?.drainPending() ?? [];
      expect(rows(backlog)).toEqual(rows(pending));
      const backlogOwners = idsAt(backlog, owner(0, 'backlog'));
      for (const { id, at } of backlogOwners) ledger.move(id, owner(0, 'fallback'), at);
      ledger.verifyPending(backlogOwners);
      internal.routeMessages([latest, pendingA]);
      expect(rows(internal.backlogController?.drainPending() ?? [])).toEqual(expected);

      await internal.restartChatSourceSoft();
      expect(internal.renderer).toBeNull();
      await rm.reconcileNow('session-restart');
      const fresh = readRenderer();
      expect(fresh.renderer).not.toBe(first.renderer);
      expect(fresh.worker).not.toBe(first.worker);
      const restartedBacklog = internal.backlogController?.drainPending() ?? [];
      expect(rows(restartedBacklog)).toEqual(expected);
      ledger.restart(0, 1);
      const restartedOwners = idsAt(restartedBacklog, owner(1, 'backlog'));
      for (const { id, at } of restartedOwners) ledger.move(id, owner(0, 'backlog'), at);
      ledger.verifyPending(restartedOwners);
      const restored = observe(fresh.worker);
      internal.backlogController?.updateConfig({ backlogMaxRate: 24 });
      await vi.waitFor(
        () => expect(restored.visible.toSorted()).toEqual(expected.toSorted()),
        wait
      );
      fresh.worker.postMessage({ type: 'snapshotMessages', requestId: 792 });
      await vi.waitFor(() => expect(restored.snapshot?.requestId).toBe(792), wait);
      expect(restored.snapshot?.activeMessageIds.toSorted()).toEqual(pendingIds.toSorted());
      expect(restored.snapshot?.pendingMessageIds).toEqual([]);
      expect(
        restored.snapshot?.motionSnapshot?.activeMotions
          .map(({ id, wasPresented }) => [id, wasPresented])
          .toSorted()
      ).toEqual(pendingIds.map((id) => [id, true]).toSorted());
      expect(restored.snapshot?.totalPresented).toBe(2);
      expect(restored.snapshot?.totalPresentationUnknown).toBe(0);
      for (const [id] of restored.visible) {
        if (!id) throw new Error('Visible message has no ID');
        ledger.move(id, owner(1, 'backlog'), owner(1, 'renderer'));
        ledger.present(id, owner(1, 'renderer'));
      }
      ledger.verifyPending([]);
      expect(internal.backlogController?.drainPending()).toEqual([]);
    } finally {
      listeners.abort();
      rm.destroy();
      player.remove();
    }
  }, 20_000);

  it('constructs without throwing', () => {
    expect(() => new RuntimeManager(createOpts())).not.toThrow();
  });

  it('projects managed recovery through actual health and terminal retry states', () => {
    vi.useFakeTimers();
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const onRecoveryStatus = vi.fn();
    const rm = new RuntimeManager({ ...createOpts(), onRecoveryStatus });
    const internals = rm as unknown as {
      state: string;
      targetUrl: string | null;
      sessionGeneration: number;
      chatSource: { getHealthSnapshot: () => object } | null;
      requestManagedRestart: (reason: 'watchdog') => void;
      clearRecoveryWhenHealthy: () => void;
      handleStartFailure: (url: string, status: 'retryable') => void;
    };

    internals.state = 'active';
    internals.targetUrl = url;
    internals.sessionGeneration = 1;
    internals.requestManagedRestart('watchdog');
    expect(onRecoveryStatus.mock.calls).toEqual([['recovering']]);
    internals.requestManagedRestart('watchdog');
    expect(onRecoveryStatus).toHaveBeenCalledTimes(1);

    internals.state = 'active';
    internals.chatSource = {
      getHealthSnapshot: () => ({
        consecutiveErrors: 0,
        observerAlive: true,
        recentlyActive: true,
      }),
    };
    internals.clearRecoveryWhenHealthy();
    expect(onRecoveryStatus.mock.calls).toEqual([['recovering'], [null]]);

    internals.chatSource = null;
    internals.requestManagedRestart('watchdog');
    internals.handleStartFailure(url, 'retryable');
    internals.handleStartFailure(url, 'retryable');
    expect(onRecoveryStatus.mock.lastCall).toEqual(['recovering']);
    internals.handleStartFailure(url, 'retryable');
    expect(onRecoveryStatus.mock.lastCall).toEqual(['failed']);
    rm.destroy();
    expect(onRecoveryStatus.mock.lastCall).toEqual([null]);
  });

  it('clears recovery feedback immediately when the overlay is disabled', () => {
    vi.useFakeTimers();
    let enabled = true;
    const onRecoveryStatus = vi.fn();
    const rm = new RuntimeManager({
      ...createOpts(),
      getSettings: () => makeDefaults({ enabled }),
      onRecoveryStatus,
    });
    const internals = rm as unknown as {
      state: string;
      targetUrl: string | null;
      requestManagedRestart: (reason: 'watchdog') => void;
    };
    internals.state = 'active';
    internals.targetUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    internals.requestManagedRestart('watchdog');
    expect(onRecoveryStatus.mock.lastCall).toEqual(['recovering']);

    enabled = false;
    rm.requestReconcile('settings-change');
    expect(onRecoveryStatus.mock.lastCall).toEqual([null]);
    rm.destroy();
  });

  it('clears terminal restart feedback if the active chat source heals naturally', () => {
    vi.useFakeTimers();
    const onRecoveryStatus = vi.fn();
    const rm = new RuntimeManager({ ...createOpts(), onRecoveryStatus });
    const internals = rm as unknown as {
      state: string;
      targetUrl: string | null;
      consecutiveWatchdogRestarts: number;
      chatSource: { getHealthSnapshot: () => object; stop: () => void } | null;
      requestManagedRestart: (reason: 'watchdog') => void;
      clearRecoveryWhenHealthy: () => void;
    };
    internals.state = 'active';
    internals.targetUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    internals.requestManagedRestart('watchdog');
    expect(onRecoveryStatus.mock.lastCall).toEqual(['recovering']);

    internals.state = 'active';
    internals.consecutiveWatchdogRestarts = 4;
    internals.requestManagedRestart('watchdog');
    expect(onRecoveryStatus.mock.lastCall).toEqual(['failed']);
    internals.chatSource = {
      getHealthSnapshot: () => ({
        consecutiveErrors: 0,
        observerAlive: true,
        recentlyActive: true,
      }),
      stop: vi.fn(),
    };
    internals.clearRecoveryWhenHealthy();
    expect(onRecoveryStatus.mock.lastCall).toEqual([null]);
    rm.destroy();
  });

  it('rebinds pause state to the current overlay and detaches the retired overlay', () => {
    const onUserPauseStatus = vi.fn();
    const rm = new RuntimeManager({ ...createOpts(), onUserPauseStatus });
    const internals = rm as unknown as {
      overlay: Overlay | null;
      bindUserPause: (overlay: Overlay) => void;
      detachUserPause: () => void;
    };
    const first = new Overlay();
    const second = new Overlay();
    internals.overlay = first;
    internals.bindUserPause(first);
    expect(onUserPauseStatus.mock.calls).toEqual([[false]]);
    first.toggleUserPause();
    expect(onUserPauseStatus.mock.lastCall).toEqual([true]);

    internals.overlay = second;
    internals.bindUserPause(second);
    expect(onUserPauseStatus.mock.lastCall).toEqual([false]);
    onUserPauseStatus.mockClear();
    first.toggleUserPause();
    expect(onUserPauseStatus).not.toHaveBeenCalled();
    second.toggleUserPause();
    expect(onUserPauseStatus.mock.calls).toEqual([[true]]);
    internals.detachUserPause();
    expect(onUserPauseStatus.mock.lastCall).toEqual([null]);
    onUserPauseStatus.mockClear();
    second.toggleUserPause();
    expect(onUserPauseStatus).not.toHaveBeenCalled();
    rm.destroy();
  });

  it('keeps the watchdog active without treating a 45-second user pause as renderer failure', () => {
    vi.useFakeTimers();
    const rm = new RuntimeManager(createOpts());
    const overlay = new Overlay();
    const container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(overlay, 'getContainer').mockReturnValue(container);
    vi.spyOn(overlay, 'getDimensions').mockReturnValue({ width: 640, height: 360 });
    const renderer = {
      isWorkerAlive: vi.fn(() => true),
      getQueueLength: vi.fn(() => 5),
      getActiveMessageCount: vi.fn(() => 0),
      getMsSinceLastRenderActivity: vi.fn(() => 45_000),
      fallbackToMainThread: vi.fn(),
      setConnectionStatus: vi.fn(),
    };
    let chatHealthy = true;
    const source = {
      getHealthSnapshot: vi.fn(() => ({
        observerAlive: true,
        recentlyActive: chatHealthy,
        consecutiveErrors: 0,
        isInBackoff: false,
      })),
    };
    const internals = rm as unknown as {
      state: string;
      overlay: Overlay | null;
      renderer: typeof renderer | null;
      chatSource: typeof source | null;
      getVideoElement: () => HTMLVideoElement | null;
      getRuntimeHealthSnapshot: () => { isRendererStuck: boolean; shouldRestart: boolean };
      performOverlayRefresh: (reason: string) => void;
      requestManagedRestart: (reason: 'watchdog') => void;
      startChatWatchdog: () => void;
      stopChatWatchdog: () => void;
    };
    internals.state = 'active';
    internals.overlay = overlay;
    internals.renderer = renderer;
    internals.chatSource = source;
    vi.spyOn(internals, 'getVideoElement').mockReturnValue(null);
    const refresh = vi.spyOn(internals, 'performOverlayRefresh').mockImplementation(() => {});
    const restart = vi.spyOn(internals, 'requestManagedRestart').mockImplementation(() => {});

    try {
      expect(overlay.toggleUserPause()).toBe(true);
      internals.startChatWatchdog();
      vi.advanceTimersByTime(45_000);
      expect(internals.getRuntimeHealthSnapshot()).toMatchObject({
        isRendererStuck: false,
        shouldRestart: false,
      });
      expect(refresh).not.toHaveBeenCalled();
      expect(restart).not.toHaveBeenCalled();

      expect(overlay.toggleUserPause()).toBe(false);
      expect(internals.getRuntimeHealthSnapshot().isRendererStuck).toBe(true);
      vi.advanceTimersByTime(15_000);
      expect(refresh).toHaveBeenCalledExactlyOnceWith('renderer-stuck');

      expect(overlay.toggleUserPause()).toBe(true);
      chatHealthy = false;
      expect(internals.getRuntimeHealthSnapshot()).toMatchObject({
        isRendererStuck: false,
        shouldRestart: true,
      });
      vi.advanceTimersByTime(15_000);
      expect(restart).toHaveBeenCalledExactlyOnceWith('watchdog');

      chatHealthy = true;
      renderer.isWorkerAlive.mockReturnValue(false);
      expect(internals.getRuntimeHealthSnapshot().isRendererStuck).toBe(true);
      vi.advanceTimersByTime(15_000);
      expect(renderer.fallbackToMainThread).toHaveBeenCalledExactlyOnceWith('worker-dead');
    } finally {
      internals.stopChatWatchdog();
      internals.chatSource = null;
      internals.renderer = null;
      internals.overlay = null;
      rm.destroy();
      overlay.destroy();
      container.remove();
    }
  });

  it('keeps the watchdog idle after leaving PiP until video buffering ends', () => {
    vi.useFakeTimers();
    const rm = new RuntimeManager(createOpts());
    const overlay = new Overlay();
    const video = document.createElement('video');
    video.className = 'html5-main-video';
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    const container = document.createElement('div');
    container.append(video);
    document.body.append(container);
    vi.spyOn(overlay, 'getContainer').mockReturnValue(container);
    vi.spyOn(overlay, 'getDimensions').mockReturnValue({ width: 640, height: 360 });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let pictureInPicture: HTMLVideoElement | null = null;
    const previousPiP = Object.getOwnPropertyDescriptor(document, 'pictureInPictureElement');
    Object.defineProperty(document, 'pictureInPictureElement', {
      configurable: true,
      get: () => pictureInPicture,
    });
    let paused = false;
    const renderer = {
      get isVideoPaused() {
        return paused;
      },
      pauseForVideo: vi.fn(() => (paused = true)),
      resumeForVideo: vi.fn(() => (paused = false)),
      drainPendingQueue: vi.fn(() => []),
      isWorkerAlive: vi.fn(() => true),
      getQueueLength: vi.fn(() => 0),
      getActiveMessageCount: vi.fn(() => 0),
      getMsSinceLastRenderActivity: vi.fn(() => 45_000),
      setConnectionStatus: vi.fn(),
    };
    const source = new LiveChatSource(() => makeDefaults());
    const readHealth = source.getHealthSnapshot.bind(source);
    vi.spyOn(source, 'getHealthSnapshot').mockImplementation((options) => ({
      ...readHealth(options),
      observerAlive: true,
    }));
    const internals = rm as unknown as {
      state: string;
      overlay: Overlay | null;
      renderer: typeof renderer | null;
      chatSource: LiveChatSource | null;
      getRuntimeHealthSnapshot: () => { shouldRestart: boolean };
      requestManagedRestart: (reason: 'watchdog') => void;
      startVideoPauseListeners: () => void;
      stopVideoPauseListeners: () => void;
      startChatWatchdog: () => void;
      stopChatWatchdog: () => void;
    };
    internals.state = 'active';
    internals.overlay = overlay;
    internals.renderer = renderer;
    internals.chatSource = source;
    const restart = vi.spyOn(internals, 'requestManagedRestart').mockImplementation(() => {});

    try {
      internals.startVideoPauseListeners();
      renderer.resumeForVideo.mockClear();
      internals.startChatWatchdog();
      pictureInPicture = video;
      video.dispatchEvent(new Event('enterpictureinpicture'));
      video.dispatchEvent(new Event('waiting'));
      pictureInPicture = null;
      video.dispatchEvent(new Event('leavepictureinpicture'));
      vi.advanceTimersByTime(45_000);
      expect(source.getHealthSnapshot({ activeTimeoutMs: 30_000 }).recentlyActive).toBe(false);
      expect(internals.getRuntimeHealthSnapshot().shouldRestart).toBe(false);
      expect(restart).not.toHaveBeenCalled();
      expect(renderer.resumeForVideo).not.toHaveBeenCalled();

      video.dispatchEvent(new Event('playing'));
      expect(renderer.resumeForVideo).toHaveBeenCalledOnce();
      expect(source.getHealthSnapshot({ activeTimeoutMs: 30_000 }).recentlyActive).toBe(true);
      vi.advanceTimersByTime(15_000);
      expect(renderer.setConnectionStatus).toHaveBeenCalledExactlyOnceWith('connected');
      expect(restart).not.toHaveBeenCalled();
    } finally {
      internals.stopChatWatchdog();
      internals.stopVideoPauseListeners();
      internals.renderer = null;
      internals.overlay = null;
      rm.destroy();
      overlay.destroy();
      visibility.mockRestore();
      if (previousPiP) Object.defineProperty(document, 'pictureInPictureElement', previousPiP);
      else Reflect.deleteProperty(document, 'pictureInPictureElement');
      container.remove();
    }
  });

  it('attributes late replay drops only to the current session', async () => {
    vi.mocked(youtubeApi.bootstrapChatSession).mockResolvedValueOnce({
      status: 'ready',
      data: {
        videoId: 'video',
        isReplay: true,
        clientContext: {},
        clientNameHeader: 'WEB',
        ytcfg: {},
        initialContinuation: { continuation: 'initial' },
      },
    });
    vi.spyOn(ReplayChatSource.prototype, 'start').mockResolvedValue('started');
    const observability = new ObservabilityReporter();
    const onMessagesDropped = vi.spyOn(observability, 'onMessagesDropped');
    const rm = new RuntimeManager(createOpts());
    const internals = rm as unknown as {
      renderer: {
        setReplayMode: (enabled: boolean) => void;
        observability: ObservabilityReporter;
      } | null;
      chatSource: ReplayChatSource | null;
      sessionGeneration: number;
      abortController: AbortController;
      startChatSource: (signal: AbortSignal) => Promise<string>;
    };
    internals.renderer = { setReplayMode: vi.fn(), observability };
    const controller = internals.abortController;
    expect(await internals.startChatSource(controller.signal)).toBe('started');
    const source = internals.chatSource;
    expect(source).toBeInstanceOf(ReplayChatSource);

    source?.onLateDrop?.(2);
    expect(onMessagesDropped).toHaveBeenCalledWith(2, 'replay_late');
    expect(observability.getMetrics()).toMatchObject({
      totalReceived: 2,
      totalDropped: 2,
      dropRate: 1,
    });

    // The renderer counts the delivered messages through its own ingress path.
    observability.onMessageReceived();
    observability.onMessageReceived();
    expect(observability.getMetrics()).toMatchObject({
      totalReceived: 4,
      totalDropped: 2,
      dropRate: 0.5,
    });

    internals.sessionGeneration += 1;
    source?.onLateDrop?.(1);
    internals.sessionGeneration -= 1;
    internals.chatSource = null;
    source?.onLateDrop?.(1);
    internals.chatSource = source;
    controller.abort();
    source?.onLateDrop?.(1);
    expect(onMessagesDropped).toHaveBeenCalledTimes(1);
    expect(observability.getMetrics()).toMatchObject({
      totalReceived: 4,
      totalDropped: 2,
      dropRate: 0.5,
    });
  });

  it('does not adopt a source after bootstrap completes and the runtime is destroyed', async () => {
    vi.mocked(youtubeApi.bootstrapChatSession).mockClear();
    const bootstrap = readyBootstrap(false);
    const player = installPlayer();
    const sourceStart = vi.spyOn(LiveChatSource.prototype, 'start');
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            continuationContents: {
              liveChatContinuation: { actions: [], continuations: [] },
            },
          })
        )
    );
    vi.stubGlobal('fetch', fetchMock);
    const rm = new RuntimeManager(createOpts());
    vi.mocked(youtubeApi.bootstrapChatSession).mockImplementationOnce((signal) => {
      expect(signal?.aborted).toBe(false);
      return Promise.resolve(bootstrap).then((result) => {
        // Bootstrap legitimately settled while the signal was live. Retirement
        // occurs before createChatSource's await continuation can publish it.
        expect(signal?.aborted).toBe(false);
        queueMicrotask(() => rm.destroy());
        return result;
      });
    });
    const internals = rm as unknown as {
      state: string;
      targetUrl: string | null;
      chatSource: LiveChatSource | null;
      messageBus: { destroy(): void } | null;
      fetchInterceptorUnsubscribe: (() => void) | null;
      domWatcherUnsubscribe: (() => void) | null;
    };
    try {
      await rm.start();
      rm.destroy();

      expect(internals.state).toBe('destroyed');
      expect(internals.targetUrl).toBeNull();
      expect(internals.chatSource).toBeNull();
      expect(internals.messageBus).toBeNull();
      expect(internals.fetchInterceptorUnsubscribe).toBeNull();
      expect(internals.domWatcherUnsubscribe).toBeNull();
      expect(sourceStart).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(document.querySelector('#yt-live-chat-overlay')).toBeNull();
    } finally {
      // Retire baseline late owners too, so a failing regression cannot affect
      // subsequent tests while demonstrating the original leak.
      internals.chatSource?.stop();
      internals.messageBus?.destroy();
      internals.fetchInterceptorUnsubscribe?.();
      internals.domWatcherUnsubscribe?.();
      rm.destroy();
      player.remove();
      vi.unstubAllGlobals();
    }
  });

  it('retires a real overlay when destroy runs between create and adoption', async () => {
    const player = installPlayer();
    const rm = new RuntimeManager(createOpts());
    const internals = rm as unknown as {
      overlay: Overlay | null;
      userPauseUnsubscribe: (() => void) | null;
    };
    const actualCreate = Overlay.prototype.create;
    const actualDestroy = Overlay.prototype.destroy;
    const attempts: Overlay[] = [];
    let createdWithLiveSignal = false;
    const destroyOverlay = vi.spyOn(Overlay.prototype, 'destroy');
    const removeListener = vi.spyOn(document, 'removeEventListener');
    const disconnect = vi.spyOn(ResizeObserver.prototype, 'disconnect');
    vi.spyOn(Overlay.prototype, 'create').mockImplementation(async function (
      this: Overlay,
      settings,
      signal
    ) {
      attempts.push(this);
      const created = await actualCreate.call(this, settings, signal);
      createdWithLiveSignal = created && signal?.aborted === false;
      if (created) queueMicrotask(() => rm.destroy());
      return created;
    });
    try {
      await rm.start();
      rm.destroy();
      expect(createdWithLiveSignal).toBe(true);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.getContainer()).toBeNull();
      expect(internals.overlay).toBeNull();
      expect(internals.userPauseUnsubscribe).toBeNull();
      expect(document.querySelector('#yt-live-chat-overlay')).toBeNull();
      expect(destroyOverlay).toHaveBeenCalledWith();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(removeListener.mock.calls.some(([type]) => type === 'fullscreenchange')).toBe(true);
      expect(removeListener.mock.calls.some(([type]) => type === 'keydown')).toBe(true);

      const reachedWindow = vi.fn();
      window.addEventListener('keydown', reachedWindow);
      try {
        for (const ctrlKey of [true, false]) {
          const event = new KeyboardEvent('keydown', {
            key: ' ',
            code: 'Space',
            ctrlKey,
            bubbles: true,
            cancelable: true,
          });
          player.dispatchEvent(event);
          expect(event.defaultPrevented).toBe(false);
        }
        expect(reachedWindow).toHaveBeenCalledTimes(2);
      } finally {
        window.removeEventListener('keydown', reachedWindow);
      }
    } finally {
      // The baseline leak is intentionally retired after assertions fail.
      for (const attempt of attempts) actualDestroy.call(attempt);
      rm.destroy();
      player.remove();
    }
  });

  it('keeps a real overlay owned during waiting startup and retires it on destroy', async () => {
    const player = installPlayer();
    const sourceStart = vi.spyOn(LiveChatSource.prototype, 'start').mockResolvedValue('started');
    vi.mocked(youtubeApi.bootstrapChatSession).mockResolvedValueOnce({
      status: 'waiting',
      reason: 'not-live',
    });
    const disconnect = vi.spyOn(ResizeObserver.prototype, 'disconnect');
    const removed = vi.spyOn(document, 'removeEventListener');
    const rm = new RuntimeManager(createOpts());
    const internals = rm as unknown as {
      overlay: Overlay | null;
      userPauseUnsubscribe: (() => void) | null;
      standbyController: { isStandby(): boolean };
    };
    try {
      await rm.start();
      const container = internals.overlay?.getContainer();
      expect(container?.isConnected).toBe(true);
      expect(document.querySelector('#yt-live-chat-overlay')).toBe(container);
      expect(internals.userPauseUnsubscribe).not.toBeNull();
      expect(internals.standbyController.isStandby()).toBe(true);
      expect(sourceStart).not.toHaveBeenCalled();

      rm.destroy();
      expect(internals.overlay).toBeNull();
      expect(internals.userPauseUnsubscribe).toBeNull();
      expect(internals.standbyController.isStandby()).toBe(false);
      expect(container?.isConnected).toBe(false);
      expect(document.querySelector('#yt-live-chat-overlay')).toBeNull();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(removed.mock.calls.some(([type]) => type === 'keydown')).toBe(true);

      const key = new KeyboardEvent('keydown', {
        key: ' ',
        code: 'Space',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      player.dispatchEvent(key);
      expect(key.defaultPrevented).toBe(false);
    } finally {
      rm.destroy();
      player.remove();
    }
  });

  it('retires a partially allocated overlay when creation rejects', async () => {
    const player = installPlayer();
    const rm = new RuntimeManager(createOpts());
    const actualCreate = Overlay.prototype.create;
    const actualDestroy = Overlay.prototype.destroy;
    const attempts: Overlay[] = [];
    const disconnect = vi.spyOn(ResizeObserver.prototype, 'disconnect');
    const removeListener = vi.spyOn(document, 'removeEventListener');
    const addListener = document.addEventListener.bind(document);
    vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'keydown' && document.querySelector('#yt-live-chat-overlay')?.isConnected) {
        throw new Error('keyboard listener port failed after allocation');
      }
      addListener(type, listener, options);
    });
    vi.spyOn(Overlay.prototype, 'create').mockImplementation(async function (
      this: Overlay,
      settings,
      signal
    ) {
      attempts.push(this);
      return actualCreate.call(this, settings, signal);
    });
    try {
      await rm.start();
      rm.destroy();
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.getContainer()).toBeNull();
      expect(document.querySelector('#yt-live-chat-overlay')).toBeNull();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(removeListener.mock.calls.some(([type]) => type === 'fullscreenchange')).toBe(true);
    } finally {
      for (const attempt of attempts) actualDestroy.call(attempt);
      rm.destroy();
      player.remove();
    }
  });

  it.each(['public restart', 'page change'] as const)(
    'retires the stale overlay without touching a valid %s replacement',
    async (transition) => {
      const player = installPlayer();
      const actualCreate = Overlay.prototype.create;
      const actualDestroy = Overlay.prototype.destroy;
      const attempts: Overlay[] = [];
      let url = 'https://www.youtube.com/watch?v=first';
      const rm = new RuntimeManager({
        ...createOpts(),
        getCurrentUrl: () => url,
      });
      let restartPromise: Promise<void> | undefined;
      vi.mocked(youtubeApi.bootstrapChatSession).mockResolvedValueOnce(readyBootstrap(true));
      const sourceStart = vi
        .spyOn(ReplayChatSource.prototype, 'start')
        .mockResolvedValue('started');
      vi.spyOn(Overlay.prototype, 'create').mockImplementation(async function (
        this: Overlay,
        settings,
        signal
      ) {
        attempts.push(this);
        const created = await actualCreate.call(this, settings, signal);
        if (created && attempts.length === 1) {
          expect(signal?.aborted).toBe(false);
          queueMicrotask(() => {
            if (transition === 'public restart') {
              restartPromise = rm.restartSession();
            } else {
              url = 'https://www.youtube.com/watch?v=second';
              rm.requestReconcile('page-change');
            }
          });
        }
        return created;
      });
      try {
        await rm.start();
        if (transition === 'public restart') await restartPromise;
        await vi.waitFor(() => expect(attempts).toHaveLength(2), { timeout: 5000 });
        await vi.waitFor(() => expect(sourceStart).toHaveBeenCalledTimes(1));
        expect(attempts[0]?.getContainer()).toBeNull();
        expect(attempts[1]?.getContainer()?.isConnected).toBe(true);
        expect(document.querySelector('#yt-live-chat-overlay')).toBe(attempts[1]?.getContainer());
        expect(sourceStart).toHaveBeenCalledTimes(1);

        const key = new KeyboardEvent('keydown', {
          key: ' ',
          code: 'Space',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        });
        player.dispatchEvent(key);
        expect(key.defaultPrevented).toBe(true);
      } finally {
        rm.destroy();
        for (const attempt of attempts) actualDestroy.call(attempt);
        player.remove();
      }
    }
  );

  it('late old attempt cleanup leaves an already running replacement owner intact', async () => {
    const player = installPlayer();
    const actualCreate = Overlay.prototype.create;
    const actualDestroy = Overlay.prototype.destroy;
    const old = new RuntimeManager(createOpts());
    const next = new RuntimeManager(createOpts());
    const nextInternals = next as unknown as {
      overlay: Overlay | null;
      userPauseUnsubscribe: (() => void) | null;
    };
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let oldAllocated!: (overlay: Overlay) => void;
    const oldReady = new Promise<Overlay>((resolve) => {
      oldAllocated = resolve;
    });
    const attempts: Overlay[] = [];
    const disconnect = vi.spyOn(ResizeObserver.prototype, 'disconnect');
    vi.mocked(youtubeApi.bootstrapChatSession).mockResolvedValueOnce(readyBootstrap(true));
    vi.spyOn(ReplayChatSource.prototype, 'start').mockResolvedValue('started');
    vi.spyOn(Overlay.prototype, 'create').mockImplementation(async function (
      this: Overlay,
      settings,
      signal
    ) {
      const created = await actualCreate.call(this, settings, signal);
      attempts.push(this);
      if (attempts.length === 1) {
        expect(created).toBe(true);
        expect(signal?.aborted).toBe(false);
        oldAllocated(this);
        await oldGate;
      }
      return created;
    });
    const oldStart = old.start();
    try {
      const allocated = await oldReady;
      expect(allocated.getContainer()?.isConnected).toBe(true);
      old.destroy();
      await next.start();
      const validOverlay = nextInternals.overlay;
      expect(validOverlay?.getContainer()?.isConnected).toBe(true);
      expect(nextInternals.userPauseUnsubscribe).not.toBeNull();
      const validContainer = validOverlay?.getContainer();

      const toggle = () => {
        const key = new KeyboardEvent('keydown', {
          key: ' ',
          code: 'Space',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        });
        player.dispatchEvent(key);
        expect(key.defaultPrevented).toBe(true);
      };
      toggle();
      expect(validOverlay?.getUserPauseState()).toBe(true);
      expect(allocated.getUserPauseState()).toBe(false);

      releaseOld();
      await oldStart;
      expect(allocated.getContainer()).toBeNull();
      expect(document.querySelector('#yt-live-chat-overlay')).toBe(validContainer);
      expect(validContainer?.isConnected).toBe(true);
      expect(nextInternals.overlay).toBe(validOverlay);
      expect(nextInternals.userPauseUnsubscribe).not.toBeNull();
      expect(disconnect).toHaveBeenCalledTimes(1);
      toggle();
      expect(validOverlay?.getUserPauseState()).toBe(false);
    } finally {
      releaseOld();
      await oldStart;
      old.destroy();
      next.destroy();
      for (const attempt of attempts) actualDestroy.call(attempt);
      player.remove();
    }
  });

  it('keeps the replacement session after a stale bootstrap completes during manual restart', async () => {
    vi.mocked(youtubeApi.bootstrapChatSession).mockClear();
    const bootstrap = readyBootstrap(true);
    const player = installPlayer();
    const sourceStart = vi.spyOn(ReplayChatSource.prototype, 'start').mockResolvedValue('started');
    const rm = new RuntimeManager(createOpts());
    let restartPromise: Promise<void> | undefined;
    vi.mocked(youtubeApi.bootstrapChatSession)
      .mockImplementationOnce((signal) =>
        Promise.resolve(bootstrap).then((result) => {
          expect(signal?.aborted).toBe(false);
          queueMicrotask(() => {
            restartPromise = rm.restartSession();
          });
          return result;
        })
      )
      .mockResolvedValueOnce(bootstrap);
    const internals = rm as unknown as {
      state: string;
      chatSource: ReplayChatSource | null;
      messageBus: object | null;
    };
    try {
      await rm.start();
      expect(restartPromise).toBeDefined();
      await restartPromise;

      expect(internals.state).toBe('active');
      expect(internals.chatSource).toBeInstanceOf(ReplayChatSource);
      expect(internals.messageBus).not.toBeNull();
      expect(sourceStart).toHaveBeenCalledTimes(1);
      expect(youtubeApi.bootstrapChatSession).toHaveBeenCalledTimes(2);
      expect(document.querySelector('#yt-live-chat-overlay')).not.toBeNull();
    } finally {
      rm.destroy();
      player.remove();
    }
  });

  it('aborts the live seed through the runtime signal during source start', async () => {
    vi.mocked(youtubeApi.bootstrapChatSession).mockClear();
    const bootstrap = readyBootstrap(false);
    const player = installPlayer();
    const sourceStart = vi.spyOn(LiveChatSource.prototype, 'start');
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          );
        })
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(youtubeApi.bootstrapChatSession).mockResolvedValueOnce(bootstrap);
    const rm = new RuntimeManager(createOpts());
    try {
      const start = rm.start();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const runtimeSignal = vi.mocked(youtubeApi.bootstrapChatSession).mock.calls.at(-1)?.[0];
      expect(sourceStart.mock.calls.at(-1)?.[1]).toBe(runtimeSignal);
      expect(runtimeSignal?.aborted).toBe(false);

      rm.destroy();
      await start;
      expect(runtimeSignal?.aborted).toBe(true);
      expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      rm.destroy();
      player.remove();
      vi.unstubAllGlobals();
    }
  });

  it.each(['late success', 'late rejection'] as const)(
    'does not let a retired chat-only bootstrap %s change a newer session',
    async (lateResult) => {
      vi.mocked(youtubeApi.bootstrapChatSession).mockClear();
      const bootstrap = readyBootstrap(true);
      const player = installPlayer();
      const sourceStart = vi
        .spyOn(ReplayChatSource.prototype, 'start')
        .mockResolvedValue('started');
      const sourceStop = vi.spyOn(ReplayChatSource.prototype, 'stop');
      const rm = new RuntimeManager(createOpts());
      let resolveOld!: (value: typeof bootstrap) => void;
      let rejectOld!: (reason: unknown) => void;
      let oldSignal: AbortSignal | undefined;
      vi.mocked(youtubeApi.bootstrapChatSession)
        .mockResolvedValueOnce(bootstrap)
        .mockImplementationOnce((signal) => {
          oldSignal = signal;
          return new Promise<typeof bootstrap>((resolve, reject) => {
            resolveOld = resolve;
            rejectOld = reject;
          });
        })
        .mockResolvedValueOnce(bootstrap);
      const internals = rm as unknown as {
        state: string;
        chatSource: ReplayChatSource | null;
        messageBus: object | null;
        renderer: CanvasRenderer | null;
        chatWatchdogTimer: ReturnType<typeof setInterval> | null;
        chatRestartPromise: Promise<unknown> | null;
        requestManagedRestart: (reason: 'watchdog') => void;
      };
      try {
        await rm.start();
        const original = internals.chatSource;
        const renderer = internals.renderer;
        if (!renderer || !original) throw new Error('Expected started runtime');
        vi.spyOn(renderer, 'isWorkerAlive').mockReturnValue(true);
        vi.spyOn(renderer, 'getQueueLength').mockReturnValue(0);

        vi.useFakeTimers();
        internals.requestManagedRestart('watchdog');
        await vi.advanceTimersByTimeAsync(5_000);
        const oldRestart = internals.chatRestartPromise;
        expect(oldRestart).not.toBeNull();
        expect(oldSignal?.aborted).toBe(false);

        await rm.restartSession();
        expect(internals.state).toBe('active');
        const replacement = internals.chatSource;
        const replacementBus = internals.messageBus;
        const replacementWatchdog = internals.chatWatchdogTimer;
        expect(replacement).toBeInstanceOf(ReplayChatSource);
        expect(replacement).not.toBe(original);
        expect(replacementBus).not.toBeNull();
        expect(replacementWatchdog).not.toBeNull();
        expect(oldSignal?.aborted).toBe(true);

        if (lateResult === 'late success') resolveOld(bootstrap);
        else rejectOld(new TypeError('old provider failed'));
        if (lateResult === 'late success') {
          await expect(oldRestart).rejects.toMatchObject({ name: 'AbortError' });
        } else {
          await expect(oldRestart).rejects.toBeInstanceOf(TypeError);
        }
        expect(internals.state).toBe('active');
        expect(internals.chatSource).toBe(replacement);
        expect(internals.messageBus).toBe(replacementBus);
        expect(internals.chatWatchdogTimer).toBe(replacementWatchdog);
        expect(sourceStart).toHaveBeenCalledTimes(2);
        expect(sourceStop).toHaveBeenCalledTimes(1);
        expect(youtubeApi.bootstrapChatSession).toHaveBeenCalledTimes(3);
        expect(document.querySelector('#yt-live-chat-overlay')).not.toBeNull();
      } finally {
        rm.destroy();
        player.remove();
      }
    }
  );

  it('does not publish a source when bootstrap rejects', async () => {
    vi.mocked(youtubeApi.bootstrapChatSession).mockClear();
    const player = installPlayer();
    const sourceStart = vi.spyOn(LiveChatSource.prototype, 'start');
    vi.mocked(youtubeApi.bootstrapChatSession).mockRejectedValueOnce(
      new TypeError('provider failed')
    );
    const rm = new RuntimeManager(createOpts());
    const internals = rm as unknown as {
      chatSource: LiveChatSource | null;
      messageBus: object | null;
      fetchInterceptorUnsubscribe: (() => void) | null;
    };
    try {
      await rm.start();
      expect(internals.chatSource).toBeNull();
      expect(internals.messageBus).toBeNull();
      expect(internals.fetchInterceptorUnsubscribe).toBeNull();
      expect(sourceStart).not.toHaveBeenCalled();
    } finally {
      rm.destroy();
      player.remove();
    }
  });

  it('accepts custom settings callback', () => {
    const s = makeDefaults({ fontSize: 64 });
    const rm = new RuntimeManager(createOpts({ settings: s }));
    expect(rm).toBeDefined();
  });

  it('provides current session settings to ChatSource providers', () => {
    const initial = makeDefaults({ minTextLength: 2 });
    const next = makeDefaults({ minTextLength: 5 });
    const rm = new RuntimeManager(createOpts({ settings: initial }));
    const internals = rm as unknown as {
      settings: OverlaySettings | null;
      getSessionSettings: () => Readonly<OverlaySettings>;
    };

    internals.settings = initial;
    const getSessionSettings = internals.getSessionSettings.bind(rm);
    expect(getSessionSettings()).toBe(initial);

    internals.settings = next;
    expect(getSessionSettings()).toBe(next);
  });

  it('derives and updates backlog pending capacity from queueMaxSize', () => {
    const initial = makeDefaults({ queueMaxSize: 300 });
    const next = makeDefaults({ queueMaxSize: 75 });
    const rm = new RuntimeManager(createOpts({ settings: initial }));
    const fakeRenderer = {
      addMessage: vi.fn(),
      destroy: vi.fn(),
      getLaneUtilization: vi.fn(() => 0),
      laneCount: 24,
      observability: undefined,
      onBacklogPauseChange: null,
      updateSettings: vi.fn(),
    };
    const internals = rm as unknown as {
      state: string;
      settings: OverlaySettings | null;
      renderer: typeof fakeRenderer | null;
      backlogController: {
        config: { pendingCapacity: number };
      } | null;
      ensureBacklogController: (renderer: typeof fakeRenderer) => void;
      updateSessionSettings: (settings: OverlaySettings) => void;
    };

    internals.state = 'active';
    internals.settings = initial;
    internals.renderer = fakeRenderer;
    internals.ensureBacklogController(fakeRenderer);
    expect(internals.backlogController?.config.pendingCapacity).toBe(300);

    internals.updateSessionSettings(next);
    expect(internals.backlogController?.config.pendingCapacity).toBe(75);

    rm.destroy();
  });

  it('accepts invalid page callback', () => {
    const rm = new RuntimeManager(createOpts({ valid: false }));
    expect(rm).toBeDefined();
  });

  it('accepts non-watch URL', () => {
    const rm = new RuntimeManager(createOpts({ url: 'https://www.youtube.com/' }));
    expect(rm).toBeDefined();
  });

  it('start() and reconcileNow() are async methods', () => {
    const rm = new RuntimeManager(createOpts());
    expect(rm.start()).toBeInstanceOf(Promise);
    expect(rm.reconcileNow('startup')).toBeInstanceOf(Promise);
    expect(rm.restartSession()).toBeInstanceOf(Promise);
  });

  it('multiple instances can coexist', () => {
    const a = new RuntimeManager(createOpts());
    const b = new RuntimeManager(createOpts({ valid: false }));
    expect(a).not.toBe(b);
  });

  it('does not apply visibility side effects after disposal has started', () => {
    type RuntimeManagerInternals = {
      state: string;
      hiddenSince: number | null;
      startForegroundListeners: () => void;
      stopForegroundListeners: () => void;
    };

    const rm = new RuntimeManager(createOpts());
    const internals = rm as unknown as RuntimeManagerInternals;
    internals.state = 'destroyed';
    internals.startForegroundListeners();

    const originalVisibilityState = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));

    expect(internals.hiddenSince).toBeNull();

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: originalVisibilityState,
    });
    internals.stopForegroundListeners();
  });

  it('clears visibility state when standby resumes in the foreground', () => {
    const rm = new RuntimeManager(createOpts());
    const setPauseReason = vi.fn();
    const pauseStandby = vi.fn();
    const resumeStandby = vi.fn();
    const pauseRenderer = vi.fn();
    const resumeRenderer = vi.fn();
    const setBackgrounded = vi.fn();
    const internals = rm as unknown as {
      hiddenSince: number | null;
      chatSource: { setPauseReason(reason: 'visibility', active: boolean): void } | null;
      renderer: {
        pause(): void;
        resume(): void;
        setBackgrounded(backgrounded: boolean): void;
      } | null;
      standbyController: {
        pause(): void;
        resume(): void;
        isStandby(): boolean;
      };
      startForegroundListeners(): void;
      stopForegroundListeners(): void;
    };
    internals.chatSource = { setPauseReason };
    internals.renderer = {
      pause: pauseRenderer,
      resume: resumeRenderer,
      setBackgrounded,
    };
    internals.standbyController = {
      pause: pauseStandby,
      resume: resumeStandby,
      isStandby: () => true,
    };
    internals.startForegroundListeners();

    const originalVisibilityState = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(internals.hiddenSince).not.toBeNull();
    expect(setPauseReason).toHaveBeenLastCalledWith('visibility', true);
    expect(pauseStandby).toHaveBeenCalledOnce();
    expect(pauseRenderer).toHaveBeenCalledOnce();
    expect(setBackgrounded).toHaveBeenLastCalledWith(true);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));

    expect(internals.hiddenSince).toBeNull();
    expect(setPauseReason).toHaveBeenLastCalledWith('visibility', false);
    expect(resumeStandby).toHaveBeenCalledOnce();
    expect(resumeRenderer).toHaveBeenCalledOnce();
    expect(setBackgrounded).toHaveBeenLastCalledWith(false);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: originalVisibilityState,
    });
    internals.stopForegroundListeners();
  });

  describe('foreground return thresholds', () => {
    const makeHarness = (videoPaused = false) => {
      const rm = new RuntimeManager(createOpts());
      const renderer = {
        isVideoPaused: videoPaused,
        pause: vi.fn(),
        resume: vi.fn(),
        clearPausedDuration: vi.fn(),
        setBackgrounded: vi.fn(),
        drainPendingQueue: vi.fn<() => Array<{ message: ChatMessage; trackDrops: boolean }>>(
          () => []
        ),
        getActiveMessageCount: vi.fn(() => 0),
        getQueueLength: vi.fn(() => 0),
        getMsSinceLastRenderActivity: vi.fn(() => 0),
        isWorkerAlive: vi.fn(() => true),
      };
      const setPauseReason = vi.fn();
      const source = {
        setPauseReason,
        getHealthSnapshot: vi.fn(() => ({
          observerAlive: true,
          recentlyActive: true,
          consecutiveErrors: 0,
          isInBackoff: false,
        })),
      };
      const internals = rm as unknown as {
        state: string;
        hiddenSince: number | null;
        backlogController: {
          takeRendererPending: (entries: ReturnType<typeof renderer.drainPendingQueue>) => void;
        } | null;
        renderer: typeof renderer | null;
        chatSource: typeof source | null;
        standbyController: { pause: () => void; resume: () => void; isStandby: () => boolean };
        startForegroundListeners: () => void;
        stopForegroundListeners: () => void;
        getRuntimeHealthSnapshot: () => { shouldRestart: boolean; isRendererStuck: boolean };
        performOverlayRefresh: (reason: string) => void;
      };
      internals.state = 'active';
      internals.renderer = renderer;
      internals.chatSource = source;
      internals.standbyController = {
        pause: vi.fn(),
        resume: vi.fn(),
        isStandby: () => false,
      };
      vi.spyOn(internals, 'getRuntimeHealthSnapshot').mockReturnValue({
        shouldRestart: false,
        isRendererStuck: false,
      });
      const refresh = vi.spyOn(internals, 'performOverlayRefresh').mockImplementation(() => {});
      const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      const setVisibility = (value: 'hidden' | 'visible'): void => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value });
        document.dispatchEvent(new Event('visibilitychange'));
      };
      internals.startForegroundListeners();

      return {
        internals,
        renderer,
        setPauseReason,
        refresh,
        setVisibility,
        cleanup: (): void => {
          internals.stopForegroundListeners();
          if (originalVisibility) {
            Object.defineProperty(document, 'visibilityState', originalVisibility);
          } else {
            Reflect.deleteProperty(document, 'visibilityState');
          }
        },
      };
    };

    it.each([
      { duration: 19_999, timeJump: true, refresh: false },
      { duration: 20_000, timeJump: false, refresh: false },
      { duration: 59_999, timeJump: false, refresh: false },
      { duration: 60_000, timeJump: false, refresh: true },
    ])('selects the correct recovery at $duration ms hidden', ({ duration, timeJump, refresh }) => {
      vi.useFakeTimers();
      vi.setSystemTime(100_000);
      const h = makeHarness();
      try {
        h.setVisibility('hidden');
        expect(h.internals.hiddenSince).toBe(100_000);
        expect(h.renderer.pause).toHaveBeenCalledOnce();
        expect(h.setPauseReason).toHaveBeenCalledWith('visibility', true);
        vi.advanceTimersByTime(duration);
        h.setVisibility('visible');
        expect(h.internals.hiddenSince).toBeNull();

        if (refresh) {
          expect(h.refresh).toHaveBeenCalledExactlyOnceWith('hidden-60s');
          expect(h.renderer.drainPendingQueue).not.toHaveBeenCalled();
          expect(h.renderer.resume).not.toHaveBeenCalled();
          expect(h.renderer.clearPausedDuration).not.toHaveBeenCalled();
        } else {
          expect(h.refresh).not.toHaveBeenCalled();
          expect(h.renderer.drainPendingQueue).toHaveBeenCalledOnce();
          expect(h.renderer.resume).toHaveBeenCalledOnce();
          expect(h.renderer.clearPausedDuration).toHaveBeenCalledTimes(timeJump ? 0 : 1);
          expect(h.setPauseReason).toHaveBeenLastCalledWith('visibility', false);
        }
      } finally {
        h.cleanup();
        vi.useRealTimers();
      }
    });

    it.each([false, true])(
      'transfers actual pending work on foreground return (video paused=%s)',
      (videoPaused) => {
        const h = makeHarness(videoPaused);
        const message: ChatMessage = {
          id: 'foreground-pending',
          text: 'pending',
          content: [{ type: 'text', content: 'pending' }],
          kind: 'text',
          timestamp: Date.now(),
          authorType: 'normal',
        };
        const entries = [{ message, trackDrops: true }];
        const takeRendererPending = vi.fn();
        h.internals.backlogController = { takeRendererPending };
        h.renderer.drainPendingQueue.mockReturnValueOnce(entries);
        try {
          h.setVisibility('hidden');
          h.setVisibility('visible');
          expect(takeRendererPending).toHaveBeenCalledExactlyOnceWith(entries);
        } finally {
          h.cleanup();
        }
      }
    );

    it('keeps a paused video paused across visibilitychange, pageshow, and resume', () => {
      vi.useFakeTimers();
      vi.setSystemTime(100_000);
      const h = makeHarness(true);
      try {
        h.setVisibility('hidden');
        vi.advanceTimersByTime(60_000);
        h.setVisibility('visible');
        window.dispatchEvent(new Event('pageshow'));
        document.dispatchEvent(new Event('resume'));

        expect(h.renderer.drainPendingQueue).toHaveBeenCalledOnce();
        expect(h.renderer.resume).not.toHaveBeenCalled();
        expect(h.renderer.clearPausedDuration).not.toHaveBeenCalled();
        expect(h.refresh).not.toHaveBeenCalled();
        expect(h.setPauseReason.mock.calls).toEqual([
          ['visibility', true],
          ['visibility', false],
        ]);
      } finally {
        h.cleanup();
        vi.useRealTimers();
      }
    });
  });

  it('cancels a deferred restart when the active session is disposed', () => {
    vi.useFakeTimers();
    const rm = new RuntimeManager(createOpts());
    const internals = rm as unknown as {
      state: string;
      targetUrl: string | null;
      sessionGeneration: number;
      restartTimer: ReturnType<typeof setTimeout> | null;
      requestManagedRestart: (reason: 'watchdog') => void;
      disposeActiveSession: () => void;
      handleSessionRestart: (reason: 'watchdog') => void;
    };
    const restartSpy = vi.spyOn(internals, 'handleSessionRestart');

    internals.state = 'active';
    internals.targetUrl = 'https://www.youtube.com/watch?v=old';
    internals.sessionGeneration = 1;
    internals.requestManagedRestart('watchdog');
    expect(internals.restartTimer).not.toBeNull();

    internals.disposeActiveSession();
    internals.targetUrl = 'https://www.youtube.com/watch?v=new';
    internals.state = 'active';
    vi.advanceTimersByTime(5_000);

    expect(restartSpy).not.toHaveBeenCalled();
  });

  it('ignores a deferred restart whose session generation changed', () => {
    vi.useFakeTimers();
    const rm = new RuntimeManager(createOpts());
    const internals = rm as unknown as {
      state: string;
      targetUrl: string | null;
      sessionGeneration: number;
      requestManagedRestart: (reason: 'watchdog') => void;
      handleSessionRestart: (reason: 'watchdog') => void;
    };
    const restartSpy = vi.spyOn(internals, 'handleSessionRestart');

    internals.state = 'active';
    internals.targetUrl = 'https://www.youtube.com/watch?v=old';
    internals.sessionGeneration = 1;
    internals.requestManagedRestart('watchdog');

    // Simulate a missed cleanup to exercise the callback's identity guard.
    internals.sessionGeneration = 2;
    internals.targetUrl = 'https://www.youtube.com/watch?v=new';
    internals.state = 'active';
    vi.advanceTimersByTime(5_000);

    expect(restartSpy).not.toHaveBeenCalled();
  });

  it('does not start a second session while a deferred restart is pending', async () => {
    vi.useFakeTimers();
    const rm = new RuntimeManager(createOpts());
    const internals = rm as unknown as {
      state: string;
      targetUrl: string | null;
      restartTimer: ReturnType<typeof setTimeout> | null;
      startSession: () => Promise<'started'>;
    };

    internals.state = 'restarting';
    internals.targetUrl = 'https://www.youtube.com/watch?v=current';
    internals.restartTimer = setTimeout(() => {}, 5_000);
    const startSpy = vi.spyOn(internals, 'startSession').mockResolvedValue('started');

    await rm.reconcileNow('settings-change');

    expect(startSpy).not.toHaveBeenCalled();
    clearTimeout(internals.restartTimer);
  });

  it.each(['disabled', 'invalid-page'] as const)(
    'retires a soft-restarting runtime after %s prevents a new session',
    async (stoppedBy) => {
      let enabled = true;
      let valid = true;
      let url = 'https://www.youtube.com/watch?v=video';
      vi.mocked(youtubeApi.bootstrapChatSession).mockClear();
      vi.mocked(youtubeApi.bootstrapChatSession).mockResolvedValueOnce({
        status: 'ready',
        data: {
          videoId: 'video',
          isReplay: true,
          clientContext: {},
          clientNameHeader: 'WEB',
          ytcfg: {},
          initialContinuation: { continuation: 'initial' },
        },
      });
      vi.spyOn(ReplayChatSource.prototype, 'start').mockResolvedValue('started');
      vi.spyOn(RenderWorkerManager.prototype, 'init').mockReturnValue({
        started: false,
        canvasTransferred: false,
      });
      const player = document.createElement('div');
      player.id = 'movie_player';
      player.style.width = '640px';
      player.style.height = '360px';
      Object.defineProperty(player, 'offsetWidth', { configurable: true, value: 640 });
      Object.defineProperty(player, 'offsetHeight', { configurable: true, value: 360 });
      document.body.append(player);

      const rm = new RuntimeManager({
        getCurrentUrl: () => url,
        getSettings: () => makeDefaults({ enabled }),
        isValidPage: () => valid,
      });
      const internals = rm as unknown as {
        overlay: Overlay | null;
        renderer: CanvasRenderer | null;
        targetUrl: string | null;
        messageBus: object | null;
        getRuntimeHealthSnapshot: () => { isRendererStuck: boolean };
        requestManagedRestart: (reason: 'watchdog') => void;
      };
      try {
        await rm.start();
        const bootstrapCountAfterStart = vi.mocked(youtubeApi.bootstrapChatSession).mock.calls
          .length;
        const overlay = internals.overlay;
        const renderer = internals.renderer;
        expect(overlay).toBeInstanceOf(Overlay);
        expect(renderer).toBeInstanceOf(CanvasRenderer);
        if (!overlay || !renderer) throw new Error('Expected started runtime');
        const container = overlay.getContainer();
        expect(container?.isConnected).toBe(true);
        vi.spyOn(renderer, 'isWorkerAlive').mockReturnValue(true);
        vi.spyOn(renderer, 'getQueueLength').mockReturnValue(1);
        vi.spyOn(renderer, 'getActiveMessageCount').mockReturnValue(0);
        vi.spyOn(renderer, 'getMsSinceLastRenderActivity').mockReturnValue(10_000);
        expect(internals.getRuntimeHealthSnapshot().isRendererStuck).toBe(true);

        vi.useFakeTimers();
        if (stoppedBy === 'disabled') {
          enabled = false;
        } else {
          valid = false;
          url = 'https://www.youtube.com/';
        }
        internals.requestManagedRestart('watchdog');
        await vi.advanceTimersByTimeAsync(5_000);
        await rm.reconcileNow(stoppedBy === 'disabled' ? 'settings-change' : 'page-change');

        expect(internals.targetUrl).toBeNull();
        expect(internals.renderer).toBeNull();
        expect(internals.overlay).toBeNull();
        expect(internals.messageBus).toBeNull();
        expect(container?.isConnected).toBe(false);
        await rm.reconcileNow('retry');
        expect(internals.renderer).toBeNull();
        expect(youtubeApi.bootstrapChatSession).toHaveBeenCalledTimes(bootstrapCountAfterStart);
      } finally {
        rm.destroy();
        player.remove();
      }
    }
  );

  it.each([
    ['continue', false],
    ['page-change', false],
    ['continue-owned', true],
    ['retry-owned', true],
    ['retry-ordinary', false],
  ] as const)(
    'retire and %s after a soft restart with pending backlog',
    async (nextStep, owned) => {
      const retries = nextStep === 'retry-owned' || nextStep === 'retry-ordinary';
      const bootstrap = {
        status: 'ready' as const,
        data: {
          videoId: 'video',
          isReplay: true,
          clientContext: {},
          clientNameHeader: 'WEB',
          ytcfg: {},
          initialContinuation: { continuation: 'initial' },
        },
      };
      vi.mocked(youtubeApi.bootstrapChatSession).mockClear();
      vi.mocked(youtubeApi.bootstrapChatSession)
        .mockResolvedValueOnce(bootstrap)
        .mockResolvedValueOnce(bootstrap);
      const start = vi.spyOn(ReplayChatSource.prototype, 'start').mockResolvedValue('started');
      if (retries) {
        vi.mocked(youtubeApi.bootstrapChatSession).mockResolvedValueOnce(bootstrap);
        start.mockResolvedValueOnce('started').mockResolvedValueOnce('retryable');
      }
      vi.spyOn(RenderWorkerManager.prototype, 'init').mockReturnValue({
        started: false,
        canvasTransferred: false,
      });
      const player = document.createElement('div');
      player.id = 'movie_player';
      player.style.width = '640px';
      player.style.height = '360px';
      Object.defineProperty(player, 'offsetWidth', { configurable: true, value: 640 });
      Object.defineProperty(player, 'offsetHeight', { configurable: true, value: 360 });
      const video = document.createElement('video');
      Object.defineProperty(video, 'paused', { configurable: true, value: false });
      player.append(video);
      document.body.append(player);
      const settings = makeDefaults({
        backlogMode: owned ? 'none' : 'full',
        backlogMaxRate: retries ? 24 : 0,
      });
      let url = 'https://www.youtube.com/watch?v=video';
      const rm = new RuntimeManager({
        getCurrentUrl: () => url,
        getSettings: () => settings,
        isValidPage: () => true,
      });
      const internals = rm as unknown as {
        overlay: Overlay | null;
        renderer: CanvasRenderer | null;
        backlogController: BacklogInjectionController | null;
        pendingBacklogRestart: { url: string; entries: BacklogRestartEntry[] } | null;
        ensureBacklogController(renderer: CanvasRenderer): void;
        restartChatSourceSoft(): Promise<void>;
      };
      try {
        await rm.start();
        const bootstrapCountAfterStart = vi.mocked(youtubeApi.bootstrapChatSession).mock.calls
          .length;
        const firstOverlay = internals.overlay;
        const firstRenderer = internals.renderer;
        if (!firstOverlay || !firstRenderer) throw new Error('Expected started runtime');
        const firstContainer = firstOverlay.getContainer();
        internals.ensureBacklogController(firstRenderer);
        if (retries) internals.backlogController?.setPaused(true);
        const pending: ChatMessage = {
          id: 'pending-restart',
          text: 'pending',
          content: [{ type: 'text', content: 'pending' }],
          kind: 'text',
          timestamp: Date.now(),
          authorType: 'normal',
        };
        const accounting = owned
          ? { trackDrops: false, presentationAccounting: 'unknown' as const }
          : undefined;
        if (accounting) {
          internals.backlogController?.takeRendererPending([{ message: pending, ...accounting }]);
          expect(
            internals.backlogController?.consumeRendererPendingUpdate({
              ...pending,
              actionType: 'replace',
            })
          ).toBe(true);
        } else {
          internals.backlogController?.startBacklogInjection([pending]);
        }

        await internals.restartChatSourceSoft();
        const expected = [
          { message: owned ? { ...pending, actionType: 'add' } : pending, accounting },
        ];
        expect(firstContainer?.isConnected).toBe(false);
        expect(internals.renderer).toBeNull();
        expect(internals.pendingBacklogRestart).toEqual({ url, entries: expected });
        if (nextStep === 'page-change') {
          url = 'https://www.youtube.com/watch?v=other';
          await rm.reconcileNow('page-change');
          expect(internals.renderer).toBeNull();
          expect(internals.overlay).toBeNull();
          expect(internals.pendingBacklogRestart).toBeNull();
          expect(youtubeApi.bootstrapChatSession).toHaveBeenCalledTimes(bootstrapCountAfterStart);
          return;
        }
        const requeue = vi.spyOn(CanvasRenderer.prototype, 'requeueAdmittedMessage');
        const admit = vi.spyOn(CanvasRenderer.prototype, 'addMessage');
        await rm.reconcileNow('session-restart');
        if (retries) {
          expect(internals.renderer).toBeNull();
          expect(internals.pendingBacklogRestart).toEqual({ url, entries: expected });
          expect(requeue).not.toHaveBeenCalled();
          expect(admit).not.toHaveBeenCalled();
          await rm.reconcileNow('session-restart');
          if (owned) {
            expect(requeue).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ id: pending.id, actionType: 'add' }),
              accounting
            );
            expect(admit).not.toHaveBeenCalled();
          } else {
            expect(admit).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ id: pending.id })
            );
            expect(requeue).not.toHaveBeenCalled();
          }
        } else {
          expect(internals.backlogController?.snapshotForRestart()).toEqual(expected);
        }

        expect(internals.renderer).toBeInstanceOf(CanvasRenderer);
        expect(internals.renderer).not.toBe(firstRenderer);
        expect(internals.overlay).not.toBe(firstOverlay);
        expect(internals.pendingBacklogRestart).toBeNull();
      } finally {
        rm.destroy();
        player.remove();
      }
    }
  );

  it.each(['resume', 'retire'] as const)(
    'keeps only the latest buffered video-pause payload on Worker %s',
    async (exit) => {
      vi.mocked(youtubeApi.bootstrapChatSession).mockResolvedValueOnce(readyBootstrap(true));
      vi.spyOn(ReplayChatSource.prototype, 'start').mockResolvedValue('started');
      const player = document.createElement('div');
      player.id = 'movie_player';
      player.style.cssText = 'width:640px;height:360px';
      document.body.append(player);
      const rm = new RuntimeManager(
        createOpts({ settings: { ...DEFAULT_SETTINGS, backlogMode: 'none', backlogMaxRate: 0 } })
      );
      try {
        await rm.start();
        const { renderer } = rm as unknown as { renderer: CanvasRenderer | null };
        if (!renderer) throw new Error('Expected a running renderer');
        const { workerManager } = renderer as unknown as { workerManager: RenderWorkerManager };
        const worker = workerManager.workerRef;
        if (!worker) throw new Error('Expected native Worker');
        const post = vi.spyOn(worker, 'postMessage');
        const buffered: ChatMessage = {
          id: 'paused-buffer-id',
          text: 'Original buffered payload',
          content: [{ type: 'text', content: 'Original buffered payload' }],
          actionType: 'add',
          kind: 'text',
          authorType: 'normal',
          timestamp: Date.now(),
          videoOffsetMs: 1234,
        };
        const following = { ...buffered, id: 'buffered-after-edit', text: 'Next buffered message' };
        const edit: ChatMessage = {
          ...buffered,
          text: 'Latest buffered payload',
          content: [{ type: 'text', content: 'Latest buffered payload' }],
          actionType: 'replace',
        };
        renderer.pauseForVideo();
        renderer.addMessage(buffered);
        renderer.addMessage(following);
        renderer.addMessage(edit);
        renderer.addMessage(buffered);
        await Promise.resolve();

        if (exit === 'retire') {
          const entries = await renderer.takePendingForRestart();
          expect(entries).toEqual([
            { message: edit, trackDrops: false },
            { message: following, trackDrops: false },
          ]);
        } else {
          renderer.resumeForVideo();
          await vi.waitFor(() => {
            const batches = post.mock.calls
              .map(([value]) => value as { type?: string; messages?: { text: string }[] })
              .filter(({ type }) => type === 'addMessages');
            expect(batches.flatMap(({ messages }) => messages?.map(({ text }) => text))).toEqual([
              edit.text,
              following.text,
            ]);
          });
        }
        expect(renderer.observability.getMetrics()).toMatchObject({
          totalReceived: 3,
          totalDropped: 3,
        });
      } finally {
        rm.destroy();
        player.remove();
      }
    }
  );

  it.each([
    ['Main', 'manual'],
    ['Main processed edit', 'manual'],
    ['Worker', 'manual'],
    ['Worker processed edit', 'manual'],
    ['Worker same turn', 'manual'],
    ['Worker fallback', 'manual'],
    ['Main', 'retryable source'],
    ['Main', 'throwing source'],
    ['Main', 'in-flight chat-only'],
  ] as const)(
    'hands off pending work owned by %s on %s same-media restart',
    async (backend, reason) => {
      if (backend.startsWith('Main')) {
        vi.spyOn(RenderWorkerManager.prototype, 'init').mockReturnValue({
          started: false,
          canvasTransferred: false,
        });
      }
      vi.mocked(youtubeApi.bootstrapChatSession)
        .mockResolvedValueOnce(readyBootstrap(true))
        .mockResolvedValueOnce(readyBootstrap(true));
      vi.spyOn(ReplayChatSource.prototype, 'start').mockResolvedValue('started');
      const player = document.createElement('div');
      player.id = 'movie_player';
      player.style.cssText = 'width:640px;height:360px';
      const video = document.createElement('video');
      Object.defineProperty(video, 'paused', { configurable: true, value: false });
      player.append(video);
      document.body.append(player);
      const rm = new RuntimeManager(
        createOpts({ settings: { ...DEFAULT_SETTINGS, backlogMode: 'none', backlogMaxRate: 0 } })
      );
      const internal = rm as unknown as {
        renderer: CanvasRenderer | null;
        backlogController: BacklogInjectionController | null;
        routeMessages(messages: ChatMessage[]): void;
        handleSessionRestart(reason: 'watchdog'): void;
        restartChatOnly(reason: 'watchdog'): Promise<'started' | 'retryable'>;
        startChatSource(signal: AbortSignal): Promise<'started' | 'retryable'>;
      };
      const pending: ChatMessage = {
        id: 'renderer-pending-restart',
        text: 'Still owned by Main',
        content: [{ type: 'text', content: 'Still owned by Main' }],
        kind: 'text',
        authorType: 'normal',
        timestamp: Date.now(),
      };
      try {
        await rm.start();
        const first = internal.renderer;
        if (!first) throw new Error('Expected a running renderer');
        const { workerManager } = first as unknown as { workerManager: RenderWorkerManager };
        const worker = workerManager.workerRef;
        if (backend === 'Main processed edit') {
          internal.routeMessages([{ ...pending, id: 'renderer-restart-shown-first' }]);
          await vi.waitFor(() => expect(first.observability.getMetrics().totalPresented).toBe(1));
        } else if (!backend.startsWith('Main')) {
          if (!worker) throw new Error('Expected native Worker');
          const firstDraw = new Promise<void>((resolve) => {
            worker.addEventListener('message', function onDraw({ data }: MessageEvent) {
              if (data.type !== 'liveRegionSnippets') return;
              worker.removeEventListener('message', onDraw);
              resolve();
            });
          });
          internal.routeMessages([{ ...pending, id: 'renderer-restart-shown-first' }]);
          await firstDraw;
        }
        first.pause();
        internal.routeMessages([pending]);
        if (worker && backend !== 'Worker same turn') {
          // The scheduled manager batch flush runs before the read-only port request.
          await Promise.resolve();
          const ids = new Promise<string[]>((resolve) => {
            worker.addEventListener('message', function onSnapshot({ data }: MessageEvent) {
              if (data.type !== 'messageSnapshot' || data.requestId !== 796) return;
              worker.removeEventListener('message', onSnapshot);
              resolve(data.pendingMessageIds as string[]);
            });
          });
          worker.postMessage({ type: 'snapshotMessages', requestId: 796 });
          expect(await ids).toEqual([pending.id]);
        } else if (!worker) {
          expect(first.getQueueLength()).toBe(1);
        }
        expect(internal.backlogController?.snapshotForRestart() ?? []).toEqual([]);
        if (backend === 'Worker fallback') first.fallbackToMainThread('test-in-flight-fallback');
        const replacesPresented =
          backend === 'Worker fallback' ||
          backend === 'Worker same turn' ||
          backend.endsWith('processed edit');
        if (replacesPresented) {
          const text = 'Replacement of already presented message';
          internal.routeMessages([
            {
              ...pending,
              id: 'renderer-restart-shown-first',
              actionType: 'replace',
              text,
              content: [{ type: 'text', content: text }],
            },
          ]);
        }
        if (backend === 'Worker processed edit' && worker) {
          await Promise.resolve();
          const processed = new Promise<number>((resolve) => {
            worker.addEventListener('message', function onSnapshot({ data }: MessageEvent) {
              if (!isValidWorkerMessageSnapshot(data) || data.requestId !== 797) return;
              worker.removeEventListener('message', onSnapshot);
              resolve(data.processedBatchSequence);
            });
          });
          worker.postMessage({ type: 'snapshotMessages', requestId: 797 });
          expect(await processed).toBe(3);
        }
        if (reason === 'manual') {
          await rm.restartSession();
        } else if (reason === 'in-flight chat-only') {
          const pendingSource = Promise.withResolvers<'started'>();
          const transferReady = Promise.withResolvers<void>();
          const collect = first.takePendingForRestart.bind(first);
          vi.spyOn(first, 'takePendingForRestart').mockImplementationOnce(async () => {
            const entries = await collect();
            await transferReady.promise;
            return entries;
          });
          const resume = vi.spyOn(first, 'resume');
          const startSource = vi
            .spyOn(internal, 'startChatSource')
            .mockReturnValueOnce(pendingSource.promise);
          const chatOnly = vi.spyOn(internal, 'restartChatOnly');
          internal.handleSessionRestart('watchdog');
          expect(startSource).toHaveBeenCalledOnce();
          const interruptedSource = chatOnly.mock.results[0]?.value;
          const fullRestart = rm.restartSession();
          try {
            pendingSource.resolve('started');
            await expect(interruptedSource).rejects.toMatchObject({ name: 'AbortError' });
            expect(resume).not.toHaveBeenCalled();
          } finally {
            transferReady.resolve();
            await fullRestart;
          }
        } else {
          const restartOnly = vi.spyOn(internal, 'restartChatOnly');
          if (reason === 'retryable source') restartOnly.mockResolvedValue('retryable');
          else restartOnly.mockRejectedValue(new Error('Controlled source restart failure'));
          internal.handleSessionRestart('watchdog');
          await vi.waitFor(() => {
            expect(internal.renderer).toBeInstanceOf(CanvasRenderer);
            expect(internal.renderer).not.toBe(first);
            expect(restartOnly).toHaveBeenCalledOnce();
          });
        }
        expect(internal.renderer).toBeInstanceOf(CanvasRenderer);
        expect(internal.renderer).not.toBe(first);
        const entries = internal.backlogController?.snapshotForRestart();
        expect(entries).toHaveLength(replacesPresented ? 2 : 1);
        expect(entries).toContainEqual({
          message: expect.objectContaining({ id: pending.id }),
          accounting: { trackDrops: true },
        });
        if (replacesPresented) {
          expect(entries).toContainEqual({
            message: expect.objectContaining({
              id: 'renderer-restart-shown-first',
              text: 'Replacement of already presented message',
            }),
            accounting: {
              trackDrops: false,
              presentationAccounting: 'reported',
              ...(backend === 'Worker processed edit' && {
                activeMotion: expect.objectContaining({
                  wasPresented: true,
                  hasUndrawnPayload: true,
                }),
              }),
            },
          });
        }
        if (backend.endsWith('processed edit')) {
          const next = internal.renderer;
          const handoff = entries?.find(
            ({ message }) => message.id === 'renderer-restart-shown-first'
          );
          if (!next || !handoff?.accounting) throw new Error('Expected credited edit handoff');
          const nextInternals = next as unknown as {
            activeMessages: Array<{
              message: ChatMessage;
              hasUndrawnPayload?: boolean;
              _lastDrawnFrame?: number;
            }>;
            workerManager: RenderWorkerManager;
          };
          const nextWorker = nextInternals.workerManager.workerRef;
          const drawn = nextWorker
            ? new Promise<void>((resolve) => {
                nextWorker.addEventListener('message', function onDraw({ data }: MessageEvent) {
                  if (
                    data.type !== 'liveRegionSnippets' ||
                    !data.messages.some(
                      ({ text }: { text: string }) => text === handoff.message.text
                    )
                  ) {
                    return;
                  }
                  nextWorker.removeEventListener('message', onDraw);
                  resolve();
                });
              })
            : undefined;
          next.requeueAdmittedMessage(handoff.message, handoff.accounting);
          if (drawn) {
            await drawn;
          } else {
            await vi.waitFor(() => {
              const active = nextInternals.activeMessages.find(
                ({ message }) => message === handoff.message
              );
              expect(active?._lastDrawnFrame).toBeTypeOf('number');
              expect(active?.hasUndrawnPayload).toBeUndefined();
            });
          }

          const retiredAgain = await next.takePendingForRestart();
          expect(
            retiredAgain.find(({ message }) => message.id === handoff.message.id)
          ).toBeUndefined();
          expect(next.observability.getMetrics().totalPresented).toBe(0);
        }
      } finally {
        rm.destroy();
        player.remove();
      }
    }
  );

  it('keeps the reenabled renderer after a disabled same-URL page change', async () => {
    let enabled = true;
    const bootstrap = {
      status: 'ready' as const,
      data: {
        videoId: 'video',
        isReplay: true,
        clientContext: {},
        clientNameHeader: 'WEB',
        ytcfg: {},
        initialContinuation: { continuation: 'initial' },
      },
    };
    vi.mocked(youtubeApi.bootstrapChatSession)
      .mockResolvedValueOnce(bootstrap)
      .mockResolvedValueOnce(bootstrap);
    vi.spyOn(ReplayChatSource.prototype, 'start').mockResolvedValue('started');
    vi.spyOn(RenderWorkerManager.prototype, 'init').mockReturnValue({
      started: false,
      canvasTransferred: false,
    });
    const player = document.createElement('div');
    player.id = 'movie_player';
    player.style.width = '640px';
    player.style.height = '360px';
    Object.defineProperty(player, 'offsetWidth', { configurable: true, value: 640 });
    Object.defineProperty(player, 'offsetHeight', { configurable: true, value: 360 });
    document.body.append(player);
    const rm = new RuntimeManager({
      getCurrentUrl: () => 'https://www.youtube.com/watch?v=video',
      getSettings: () => makeDefaults({ enabled }),
      isValidPage: () => true,
    });
    const internals = rm as unknown as {
      overlay: Overlay | null;
      renderer: CanvasRenderer | null;
      forceNewSession: boolean;
    };
    try {
      await rm.start();
      const original = internals.renderer;
      expect(original).toBeInstanceOf(CanvasRenderer);
      vi.useFakeTimers();
      enabled = false;
      await rm.reconcileNow('page-change');
      expect(internals.renderer).toBeNull();
      expect(internals.overlay).toBeNull();

      enabled = true;
      await rm.reconcileNow('settings-change');
      vi.setSystemTime(Date.now() + 2_000);
      await rm.reconcileNow('retry');
      const reenabled = internals.renderer;
      expect(reenabled).toBeInstanceOf(CanvasRenderer);
      expect(reenabled).not.toBe(original);
      const bootstrapCalls = vi.mocked(youtubeApi.bootstrapChatSession).mock.calls.length;

      await rm.reconcileNow('settings-change');
      expect(internals.renderer).toBe(reenabled);
      expect(youtubeApi.bootstrapChatSession).toHaveBeenCalledTimes(bootstrapCalls);
    } finally {
      rm.destroy();
      player.remove();
    }
  });
});
