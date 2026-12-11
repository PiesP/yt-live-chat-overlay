// SPDX-License-Identifier: MIT

import type { OverlaySettings } from '@app-types';
import { RuntimeManager } from '@app/runtime-manager';
import type { ChatPanelSource, RuntimeChatSource } from '@chat/source-contracts';
import { LiveChatSource } from '@chat/source-live';
import type { RendererPendingMessage } from '@renderer/renderer-contracts';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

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

describe('RuntimeManager (extended)', () => {
  type RmInternals = {
    state: string;
    targetUrl: string | null;
    settings: OverlaySettings | null;
    sessionGeneration: number;
    restartTimer: ReturnType<typeof setTimeout> | null;
    chatRestartPromise: Promise<unknown> | null;
    consecutiveWatchdogRestarts: number;
    recentRestartTimestamps: number[];
    consecutiveRefreshFailures: number;
    startFailureState: { url: string | null; attempts: number };
    chatPreflight: {
      isTerminalAbsent: boolean;
      reset(): void;
      markAbsent(url: string): void;
    };
    chatPreflightObserver: MutationObserver | null;
    armChatPreflightRecovery: (url: string) => void;
    stopChatPreflightRecovery: () => void;
    handleStartFailure: (url: string, status: 'retryable' | 'unavailable' | 'waiting') => void;
    resetStartFailures: () => void;
    disposeActiveSession: () => void;
    destroy: () => void;
    getDesiredState: () => { shouldRun: boolean; url: string; settings: OverlaySettings };
    matchesSessionUrl: (url: string) => boolean;
    getRemainingSettleDelay: () => number;
    handleSessionRestart: (
      reason: 'watchdog' | 'foreground-return' | 'standby-resolved',
      generation?: number
    ) => void;
    requestManagedRestart: (reason: 'watchdog' | 'foreground-return' | 'standby-resolved') => void;
    computeConnectionStatus: () => string;
    acceptForRenderer: (msg: { id?: string; actionType?: 'add' | 'replace' }) => boolean;
    routeMessages: (msgs: Array<Record<string, unknown>>) => void;
    handleReplaySeek: () => void;
    restartChatSourceSoft: () => Promise<void>;
    reconcileOnce: () => Promise<void>;
    startSession: () => Promise<'retryable'>;
    startChatSource: () => Promise<'retryable'>;
    pendingBacklogRestart: { entries: Array<{ message: { id?: string } }> } | null;
    startChatPanelMonitor: (chatSource: ChatPanelSource) => void;
    startForegroundListeners: () => void;
    applyCurrentVisibilityState: () => void;
    stopForegroundListeners: () => void;
    chatPanelObserver: {
      start(
        callback: (state: {
          isOpen: boolean;
          element: HTMLElement | null;
          timestamp: number;
        }) => void
      ): void;
      stop(): void;
    };
    domWatcherUnsubscribe: (() => void) | null;
    renderer: Record<string, unknown> | null;
    overlay: { destroy(): void } | null;
    chatSource: RuntimeChatSource | null;
    backlogController: {
      destroy(): void;
      drainPending(): Array<Record<string, unknown>>;
    } | null;
    _recoveringFromError: boolean;
  };

  function createOpts(
    overrides: { url?: string; settings?: OverlaySettings; valid?: boolean } = {}
  ) {
    return {
      getCurrentUrl: () => overrides.url ?? 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      getSettings: () => overrides.settings ?? makeDefaults(),
      isValidPage: () => overrides.valid ?? true,
    };
  }

  function internalsOf(rm: RuntimeManager): RmInternals {
    return rm as unknown as RmInternals;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('state transitions', () => {
    it('initial state is "init"', () => {
      const rm = new RuntimeManager(createOpts());
      expect(internalsOf(rm).state).toBe('init');
    });

    it('destroy transitions state to "destroyed"', () => {
      const rm = new RuntimeManager(createOpts());
      rm.destroy();
      expect(internalsOf(rm).state).toBe('destroyed');
    });

    it('destroy is idempotent', () => {
      const rm = new RuntimeManager(createOpts());
      rm.destroy();
      const stateAfter = internalsOf(rm).state;
      rm.destroy(); // Second destroy should be no-op
      expect(internalsOf(rm).state).toBe(stateAfter);
    });

    it('start after destroy logs a warning and returns', async () => {
      const rm = new RuntimeManager(createOpts());
      rm.destroy();
      const p = rm.start();
      await expect(p).resolves.toBeUndefined();
    });

    it('requestReconcile after destroy is ignored', () => {
      const rm = new RuntimeManager(createOpts());
      rm.destroy();
      // Should not throw
      expect(() => rm.requestReconcile('page-change')).not.toThrow();
    });

    it('disposeActiveSession increments sessionGeneration', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      const gen = internals.sessionGeneration;
      internals.state = 'active';
      internals.targetUrl = 'https://www.youtube.com/watch?v=test';
      internals.disposeActiveSession();
      expect(internals.sessionGeneration).toBe(gen + 1);
      expect(internals.targetUrl).toBeNull();
    });
  });

  describe('chat availability recovery', () => {
    it('reconciles when a late chat panel appears after terminal preflight absence', async () => {
      const url = 'https://www.youtube.com/watch?v=late-chat';
      const rm = new RuntimeManager(createOpts({ url }));
      const internals = internalsOf(rm);
      const requestReconcile = vi.spyOn(rm, 'requestReconcile').mockImplementation(() => {});
      internals.chatPreflight.markAbsent(url);
      internals.armChatPreflightRecovery(url);

      const panel = document.createElement('div');
      panel.id = 'chat';
      document.body.append(panel);

      await vi.waitFor(() => expect(requestReconcile).toHaveBeenCalledWith('retry'));
      expect(internals.chatPreflight.isTerminalAbsent).toBe(false);
      expect(internals.chatPreflightObserver).toBeNull();

      panel.remove();
      rm.destroy();
    });

    it('disconnects late-chat recovery after the hydration grace interval', () => {
      vi.useFakeTimers();
      const url = 'https://www.youtube.com/watch?v=late-chat-expiry';
      const rm = new RuntimeManager(createOpts({ url }));
      const internals = internalsOf(rm);
      internals.chatPreflight.markAbsent(url);
      internals.armChatPreflightRecovery(url);

      vi.advanceTimersByTime(29_999);
      expect(internals.chatPreflightObserver).not.toBeNull();
      vi.advanceTimersByTime(1);
      expect(internals.chatPreflightObserver).toBeNull();

      rm.destroy();
    });

    it('disconnects late-chat recovery when the manager is destroyed', () => {
      vi.useFakeTimers();
      const url = 'https://www.youtube.com/watch?v=late-chat-destroy';
      const rm = new RuntimeManager(createOpts({ url }));
      const internals = internalsOf(rm);
      internals.chatPreflight.markAbsent(url);
      internals.armChatPreflightRecovery(url);

      rm.destroy();
      expect(internals.chatPreflightObserver).toBeNull();
    });
  });

  describe('chat panel monitoring', () => {
    it('does not install a DOM fallback watcher for a replay-mode source', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      const unsubscribe = vi.fn();
      const observerHarness: {
        callback?: (state: {
          isOpen: boolean;
          element: HTMLElement | null;
          timestamp: number;
        }) => void;
      } = {};
      internals.domWatcherUnsubscribe = unsubscribe;
      internals.chatPanelObserver = {
        start: (callback) => {
          observerHarness.callback = callback;
        },
        stop: vi.fn(),
      };

      // A source with replay semantics needs no concrete source prototype here.
      internals.startChatPanelMonitor({ mode: 'replay' });
      const renderer = document.createElement('yt-live-chat-item-list-renderer');
      const items = document.createElement('div');
      items.id = 'items';
      renderer.append(items);
      document.body.append(renderer);
      const panel = document.createElement('div');
      const onPanelState = observerHarness.callback;
      if (!onPanelState) throw new Error('Expected panel observer callback');
      onPanelState({ isOpen: true, element: panel, timestamp: 0 });

      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(internals.domWatcherUnsubscribe).toBeNull();
      renderer.remove();
      rm.destroy();
    });
  });

  describe('initial visibility state', () => {
    it('applies hidden visibility state immediately after session setup', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      const setPauseReason = vi.fn();
      const pauseStandby = vi.fn();
      const pauseRenderer = vi.fn();
      const pausePanelObserver = vi.fn();
      internals.chatSource = {
        setPauseReason,
        stop: vi.fn(),
      } as unknown as RuntimeChatSource;
      internals.renderer = {
        pause: pauseRenderer,
        trimBackgroundQueue: vi.fn(),
        destroy: vi.fn(),
      };
      Object.assign((rm as unknown as { standbyController: object }).standbyController, {
        pause: pauseStandby,
      });
      Object.assign(internals.chatPanelObserver, { pause: pausePanelObserver });

      const originalVisibilityState = document.visibilityState;
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      internals.startForegroundListeners();
      internals.applyCurrentVisibilityState();

      expect(setPauseReason).toHaveBeenCalledWith('visibility', true);
      expect(pauseRenderer).toHaveBeenCalledOnce();
      expect(pausePanelObserver).toHaveBeenCalledOnce();
      expect(pauseStandby).toHaveBeenCalledOnce();

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: originalVisibilityState,
      });
      internals.stopForegroundListeners();
      rm.destroy();
    });
  });

  describe('desired state', () => {
    it('returns shouldRun=true for valid page with enabled settings', () => {
      const rm = new RuntimeManager(createOpts({ valid: true }));
      const desired = internalsOf(rm).getDesiredState();
      expect(desired.shouldRun).toBe(true);
    });

    it('returns shouldRun=false when page is invalid', () => {
      const rm = new RuntimeManager(createOpts({ valid: false }));
      const desired = internalsOf(rm).getDesiredState();
      expect(desired.shouldRun).toBe(false);
    });

    it('returns shouldRun=false when settings are disabled', () => {
      const rm = new RuntimeManager(
        createOpts({
          settings: makeDefaults({ enabled: false }),
        })
      );
      const desired = internalsOf(rm).getDesiredState();
      expect(desired.shouldRun).toBe(false);
    });
  });

  describe('URL matching', () => {
    it('matchesSessionUrl returns true for same URL', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.targetUrl = 'https://www.youtube.com/watch?v=same';
      expect(internals.matchesSessionUrl('https://www.youtube.com/watch?v=same')).toBe(true);
    });

    it('matchesSessionUrl returns false for different URL', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.targetUrl = 'https://www.youtube.com/watch?v=old';
      expect(internals.matchesSessionUrl('https://www.youtube.com/watch?v=new')).toBe(false);
    });

    it('matchesSessionUrl returns false when targetUrl is null', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.targetUrl = null;
      expect(internals.matchesSessionUrl('https://www.youtube.com/watch?v=any')).toBe(false);
    });
  });

  describe('connection status', () => {
    it('returns "standby" when standby controller is active', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      const standbyController = (
        rm as unknown as { standbyController: { isStandby: () => boolean } }
      ).standbyController;

      // Force standby mode
      standbyController.isStandby = () => true;
      expect(internals.computeConnectionStatus()).toBe('standby');
    });

    it('returns "connecting" when no chat source', () => {
      const rm = new RuntimeManager(createOpts());
      expect(internalsOf(rm).computeConnectionStatus()).toBe('connecting');
    });
  });

  describe('start failure handling', () => {
    it('handleStartFailure marks "unavailable" with max attempts', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.handleStartFailure('https://test.com/watch', 'unavailable');
      expect(internals.startFailureState.url).toBe('https://test.com/watch');
      expect(internals.startFailureState.attempts).toBe(3); // MAX_START_ATTEMPTS
    });

    it('handleStartFailure increments attempts for retryable', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.startFailureState = { url: 'https://test.com/watch', attempts: 1 };
      internals.handleStartFailure('https://test.com/watch', 'retryable');
      expect(internals.startFailureState.attempts).toBe(2);
    });

    it('handleStartFailure resets attempts for new URL', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.startFailureState = { url: 'https://old.com/watch', attempts: 3 };
      internals.handleStartFailure('https://new.com/watch', 'retryable');
      expect(internals.startFailureState.url).toBe('https://new.com/watch');
      expect(internals.startFailureState.attempts).toBe(1);
    });

    it('resetStartFailures sets state to defaults', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.handleStartFailure('https://test.com/watch', 'retryable');
      internals.resetStartFailures();
      expect(internals.startFailureState.url).toBeNull();
      expect(internals.startFailureState.attempts).toBe(0);
    });
  });

  describe('message dedup', () => {
    it('acceptForRenderer accepts new message', () => {
      const rm = new RuntimeManager(createOpts());
      const result = internalsOf(rm).acceptForRenderer({ id: 'msg-1' });
      expect(result).toBe(true);
    });

    it('acceptForRenderer rejects duplicate message', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.acceptForRenderer({ id: 'msg-1' });
      const result = internals.acceptForRenderer({ id: 'msg-1' });
      expect(result).toBe(false);
    });

    it('acceptForRenderer accepts a replacement for an already rendered id', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.acceptForRenderer({ id: 'msg-1', actionType: 'add' });

      expect(internals.acceptForRenderer({ id: 'msg-1', actionType: 'replace' })).toBe(true);
      expect(internals.acceptForRenderer({ id: 'msg-1', actionType: 'add' })).toBe(false);
    });

    it('acceptForRenderer rejects an unseen replacement without claiming its id', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);

      expect(internals.acceptForRenderer({ id: 'msg-1', actionType: 'replace' })).toBe(false);
      expect(internals.acceptForRenderer({ id: 'msg-1', actionType: 'add' })).toBe(true);
      expect(internals.acceptForRenderer({ id: 'msg-1', actionType: 'replace' })).toBe(true);
      expect(internals.acceptForRenderer({ id: 'msg-1', actionType: 'add' })).toBe(false);
    });

    it('routes timestamped LiveChatSource batches through live backlog controls', () => {
      vi.useFakeTimers();
      const settings = makeDefaults({ backlogMode: 'none' });
      const rm = new RuntimeManager(createOpts({ settings }));
      const internals = internalsOf(rm);
      const addMessage = vi.fn();
      internals.settings = settings;
      internals.chatSource = new LiveChatSource(() => settings);
      internals.renderer = {
        addMessage,
        setStandbyStatus: vi.fn(),
        getLaneUtilization: vi.fn(() => 0),
        laneCount: 24,
        observability: undefined,
        destroy: vi.fn(),
      };

      internals.routeMessages(
        Array.from({ length: 51 }, (_, index) => ({
          id: `live-${index}`,
          text: 'message',
          content: [{ type: 'text', content: 'message' }],
          kind: 'text',
          timestamp: index,
          videoOffsetMs: index,
        }))
      );

      expect(internals.backlogController).not.toBeNull();
      expect(addMessage).not.toHaveBeenCalled();
      rm.destroy();
    });

    it('keeps replay-mode delivery on the direct timing path without a concrete source', () => {
      const settings = makeDefaults({ backlogMode: 'none' });
      const rm = new RuntimeManager(createOpts({ settings }));
      const internals = internalsOf(rm);
      const addMessage = vi.fn();
      internals.settings = settings;
      internals.chatSource = {
        mode: 'replay',
        setInitialBootstrap: vi.fn(),
        start: vi.fn(async () => 'started' as const),
        stop: vi.fn(),
        setPaused: vi.fn(),
        setPauseReason: vi.fn(),
        getLatestMessages: vi.fn(() => []),
        getHealthSnapshot: vi.fn(() => ({
          observerAlive: true,
          recentlyActive: true,
          isInBackoff: false,
          consecutiveErrors: 0,
        })),
        drainPendingMessages: vi.fn(() => []),
      } satisfies RuntimeChatSource;
      internals.renderer = {
        addMessage,
        setStandbyStatus: vi.fn(),
        getLaneUtilization: vi.fn(() => 0),
        laneCount: 24,
        observability: undefined,
        destroy: vi.fn(),
      };

      internals.routeMessages(
        Array.from({ length: 5 }, (_, index) => ({
          id: `replay-${index}`,
          text: 'message',
          content: [{ type: 'text', content: 'message' }],
          kind: 'text',
          timestamp: index,
          videoOffsetMs: index,
        }))
      );

      expect(addMessage).toHaveBeenCalledTimes(5);
      expect(internals.backlogController).toBeNull();
      rm.destroy();
    });

    it.each([
      ['large backlog', 51, false, 0],
      ['error recovery', 2, true, 0],
      ['high utilization', 5, false, 1],
    ])(
      'preserves a queued replacement through the %s route',
      (_label, batchSize, recovering, utilization) => {
        vi.useFakeTimers();
        const rm = new RuntimeManager(
          createOpts({ settings: makeDefaults({ backlogMode: 'full' }) })
        );
        const internals = internalsOf(rm);
        internals.settings = makeDefaults({ backlogMode: 'full' });
        const addMessage = vi.fn();
        internals.renderer = {
          addMessage,
          setStandbyStatus: vi.fn(),
          getLaneUtilization: vi.fn(() => utilization),
          laneCount: 24,
          observability: undefined,
          destroy: vi.fn(),
        };

        const makeBatch = (replacement: boolean) =>
          Array.from({ length: batchSize }, (_, index) => ({
            id: index === 1 ? 'target' : `${replacement ? 'next' : 'initial'}-${index}`,
            text: index === 1 && replacement ? 'replacement' : `message-${index}`,
            kind: 'text',
            timestamp: index,
            ...(index === 1 && replacement ? { actionType: 'replace' as const } : {}),
          }));

        internals._recoveringFromError = recovering;
        internals.routeMessages(makeBatch(false));
        internals._recoveringFromError = recovering;
        internals.routeMessages(makeBatch(true));

        const target = internals.backlogController
          ?.drainPending()
          .find((message) => message.id === 'target');
        expect(target).toMatchObject({ text: 'replacement', actionType: 'replace' });
        expect(addMessage).not.toHaveBeenCalledWith(
          expect.objectContaining({ id: 'target', text: 'replacement' })
        );
        rm.destroy();
      }
    );

    it('acceptForRenderer always accepts messages without id', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      expect(internals.acceptForRenderer({})).toBe(true);
      expect(internals.acceptForRenderer({})).toBe(true);
    });

    it('clears replay display state and dedup when playback seeks', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      const renderer = {
        prepareForRefresh: vi.fn(),
        resetAllocator: vi.fn(),
        resetBurstDetector: vi.fn(),
      };
      const backlogController = {
        consumeRendererPendingUpdate: vi.fn(() => false),
        destroy: vi.fn(),
        drainPending: vi.fn(() => []),
      };
      internals.renderer = renderer;
      internals.backlogController = backlogController;
      expect(internals.acceptForRenderer({ id: 'replayed-id' })).toBe(true);

      internals.handleReplaySeek();

      expect(backlogController.destroy).toHaveBeenCalledOnce();
      expect(internals.backlogController).toBeNull();
      expect(renderer.prepareForRefresh).toHaveBeenCalledOnce();
      expect(renderer.resetAllocator).toHaveBeenCalledOnce();
      expect(renderer.resetBurstDetector).toHaveBeenCalledOnce();
      expect(internals.acceptForRenderer({ id: 'replayed-id' })).toBe(true);
    });

    it('ignores a late replay seek after runtime disposal begins', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      const renderer = {
        prepareForRefresh: vi.fn(),
        resetAllocator: vi.fn(),
        resetBurstDetector: vi.fn(),
      };
      const backlogController = {
        consumeRendererPendingUpdate: vi.fn(() => false),
        destroy: vi.fn(),
        drainPending: vi.fn(() => []),
      };
      internals.renderer = renderer;
      internals.backlogController = backlogController;
      expect(internals.acceptForRenderer({ id: 'existing-id' })).toBe(true);
      internals.state = 'disposed';

      internals.handleReplaySeek();

      expect(backlogController.destroy).not.toHaveBeenCalled();
      expect(renderer.prepareForRefresh).not.toHaveBeenCalled();
      expect(internals.acceptForRenderer({ id: 'existing-id' })).toBe(false);
    });

    it.each([
      'playback',
      'seek-during-retirement',
      'seek-after-retryable-start',
      'seek-during-chat-only-restart',
      'video-replaced',
    ])('recovers only still-current Replay work after %s', async (transition) => {
      vi.useFakeTimers();
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      const video = document.createElement('video');
      video.className = 'html5-main-video';
      const chat = document.createElement('div');
      chat.id = 'chat';
      document.body.append(video, chat);
      try {
        internals.state = 'active';
        internals.settings = makeDefaults({ backlogMode: 'full' });
        internals.targetUrl = internals.getDesiredState().url;
        const pending: RendererPendingMessage = {
          message: {
            id: 'pre-seek',
            text: 'old offset',
            content: [{ type: 'text', content: 'old offset' }],
            kind: 'text',
            authorType: 'normal',
            timestamp: 1,
          },
          trackDrops: true,
        };
        const retirement = Promise.withResolvers<RendererPendingMessage[]>();
        const takePendingForRestart = vi.fn(() => retirement.promise);
        internals.renderer = {
          takePendingForRestart,
          laneCount: 24,
          getLaneUtilization: vi.fn(() => 0),
          destroy: vi.fn(),
        };
        const replaySource: RuntimeChatSource = {
          mode: 'replay',
          setInitialBootstrap: vi.fn(),
          start: vi.fn(async () => 'started' as const),
          stop: vi.fn(),
          setPaused: vi.fn(),
          setPauseReason: vi.fn(),
          getLatestMessages: vi.fn(() => []),
          getHealthSnapshot: vi.fn(() => ({
            observerAlive: true,
            recentlyActive: true,
            isInBackoff: false,
            consecutiveErrors: 0,
          })),
          drainPendingMessages: vi.fn(() => []),
        };
        internals.chatSource = replaySource;

        const chatOnlyStart = Promise.withResolvers<'retryable'>();
        if (transition === 'seek-during-chat-only-restart') {
          internals.overlay = { destroy: vi.fn() };
          vi.spyOn(internals, 'startChatSource').mockReturnValue(chatOnlyStart.promise);
          internals.handleSessionRestart('foreground-return');
          expect(internals.chatSource).toBeNull();
          video.dispatchEvent(new Event('seeking'));
        }
        const restarting = internals.restartChatSourceSoft();
        expect(takePendingForRestart).toHaveBeenCalledOnce();
        if (transition === 'seek-during-retirement') video.dispatchEvent(new Event('seeking'));
        if (transition === 'video-replaced') video.remove();
        if (transition === 'playback') video.dispatchEvent(new Event('timeupdate'));
        retirement.resolve([pending]);
        await restarting;
        chatOnlyStart.resolve('retryable');

        if (transition === 'seek-after-retryable-start') {
          const startSession = vi.spyOn(internals, 'startSession').mockResolvedValue('retryable');
          await internals.reconcileOnce();
          expect(startSession).toHaveBeenCalledOnce();
          expect(internals.pendingBacklogRestart?.entries).toEqual([
            expect.objectContaining({ message: pending.message }),
          ]);
          video.dispatchEvent(new Event('seeked'));
        }
        if (transition === 'playback') {
          expect(internals.pendingBacklogRestart?.entries).toEqual([
            expect.objectContaining({ message: pending.message }),
          ]);
        } else {
          expect(internals.pendingBacklogRestart).toBeNull();
        }
      } finally {
        rm.destroy();
        video.remove();
        chat.remove();
      }
    });
  });

  describe('settle delay', () => {
    it('getRemainingSettleDelay returns 0 with no page change', () => {
      const rm = new RuntimeManager(createOpts());
      expect(internalsOf(rm).getRemainingSettleDelay()).toBe(0);
    });
  });

  describe('managed restart', () => {
    it('requestManagedRestart is ignored when disposed', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.state = 'disposed';
      expect(() => internals.requestManagedRestart('watchdog')).not.toThrow();
    });

    it('requestManagedRestart sets restarting state', () => {
      vi.useFakeTimers();
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.state = 'active';
      internals.targetUrl = 'https://www.youtube.com/watch?v=test';
      internals.sessionGeneration = 5;
      internals.requestManagedRestart('watchdog');
      expect(internals.state).toBe('restarting');
      vi.useRealTimers();
    });

    it('consecutive restarts are tracked', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      expect(internals.consecutiveWatchdogRestarts).toBe(0);
    });

    it('consecutive refresh failures starts at 0', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      expect(internals.consecutiveRefreshFailures).toBe(0);
    });
  });

  describe('handleSessionRestart', () => {
    it('ignores call when destroyed', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.state = 'destroyed';
      expect(() => internals.handleSessionRestart('watchdog')).not.toThrow();
    });

    it('ignores call when generation mismatches', () => {
      const rm = new RuntimeManager(createOpts());
      const internals = internalsOf(rm);
      internals.state = 'active';
      internals.sessionGeneration = 3;
      expect(() => internals.handleSessionRestart('watchdog', 5)).not.toThrow();
    });
  });
});
