// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { ChatMessage, OverlayDimensions, OverlaySettings, Pauseable } from '@app-types';
import {
  CHAT_PANEL_SELECTOR,
  type ChatPreflightStateMachine,
  createChatPreflight,
} from '@app/chat-availability-preflight';
import { OVERLAY_SELECTOR, Overlay } from '@app/overlay';
import {
  classifyRuntimeHealthFailure,
  getWatchdogRestartDelay,
  type HealthFailureReason,
  RESTART_WINDOW_MS,
} from '@app/runtime-watchdog-policy';
import { StandbyController } from '@app/standby-controller';
import { VideoPauseController } from '@app/video-pause-controller';
import { type DomWatcherUnsubscribe, installDomChatWatcher } from '@chat/dom-watcher';
import { type InterceptorUnsubscribe, installFetchInterceptor } from '@chat/fetch-interceptor';
import { ChatPanelObserver, type ChatPanelState } from '@chat/panel-observer';
import type { ChatHealthSnapshot, ChatSourceStartStatus } from '@chat/source-base';
import type {
  ChatPanelSource,
  ChatSourceOperations,
  LiveChatIngress,
  RuntimeChatSource,
} from '@chat/source-contracts';
import { LiveChatSource } from '@chat/source-live';
import { ReplayChatSource } from '@chat/source-replay';
import { bootstrapChatSession, type ChatBootstrapResult } from '@chat/youtube/api';
import { isYouTubeWatch } from '@chat/youtube/url-pattern';
import { clearSafeInterval, clearSafeTimeout } from '@piesp/browser-core/async';
import { isAbortError, throwIfAborted } from '@piesp/browser-core/error';
import { CanvasRenderer } from '@renderer/canvas-renderer';
import type { ConnectionStatus, RuntimeRenderer } from '@renderer/renderer-contracts';
import { shouldResetRendererForSettingsChange } from '@settings/schema';
import type { TranslationRuntimeStatus } from '@translation/service';
import { type BacklogRestartEntry, BacklogInjectionController } from '@util/backlog-controller';
import { findElementMatch, VIDEO_SELECTORS } from '@util/dom';
import { createLogger } from '@util/logging';
import { BatchMessageBus } from '@util/message-bus';
import { createMessageIdRegistry } from '@util/message-id-registry';

/** Runtime lifecycle state machine — replaces ad-hoc boolean flags. */
const RUNTIME_STATES = [
  'init',
  'starting',
  'active',
  'restarting',
  'disposed',
  'destroyed',
] as const;
type RuntimeState = (typeof RUNTIME_STATES)[number];

const log = createLogger('RuntimeManager');

const NAVIGATION_SETTLE_DELAY_MS = 2000;
/** Additional grace for delayed watch-page hydration after the initial settle. */
const CHAT_PREFLIGHT_RECOVERY_GRACE_MS = 30_000;
/** Retry delays with exponential backoff: 2 s → 4 s → 8 s. */
const START_RETRY_DELAYS_MS = [2000, 4000, 8000] as const;
const MAX_START_ATTEMPTS = 3;

const RECENT_MESSAGE_REPLAY_LIMIT = 20;
const CHAT_WATCHDOG_INTERVAL_MS = 15_000;
/** Hidden duration ≤ this: time-jump preserves visual continuity. */
const SHORT_HIDDEN_TIMEJUMP_MS = 20_000;
/** Hidden duration > SHORT_HIDDEN_TIMEJUMP_MS but ≤ this: backlog-only drain
 *  (no time-jump since messages would all be expired, but no full clear). */
const LONG_HIDDEN_FULL_REFRESH_MS = 60_000;

async function createChatSource(
  getSettings: () => Readonly<OverlaySettings>,
  signal?: AbortSignal
): Promise<{ chatSource: RuntimeChatSource; bootstrapResult: ChatBootstrapResult }> {
  const result = await bootstrapChatSession(signal);
  const chatSource =
    result.status === 'ready' && result.data?.isReplay
      ? new ReplayChatSource(getSettings)
      : new LiveChatSource(getSettings);

  return { chatSource, bootstrapResult: result };
}

function seedBootstrapIfReady(chatSource: ChatSourceOperations, result: ChatBootstrapResult): void {
  if (result.status === 'ready') {
    chatSource.setInitialBootstrap(result.data);
  }
}

const CHAT_STALL_TIMEOUT_MS = 30_000;
/**
 * Maximum time (ms) the renderer can have a non-empty pending queue
 * with zero active messages before the watchdog triggers a recovery.
 * Set at 10 seconds — long enough to avoid false positives from
 * transient drain-queue back-pressure, short enough that the user
 * doesn't see an extended blank overlay.
 */
const RENDERER_STUCK_THRESHOLD_MS = 10_000;
/** Maximum consecutive overlay refreshes before escalating to a full session restart. */
const MAX_CONSECUTIVE_REFRESHES = 2;

export type RuntimeSessionRestartReason = 'foreground-return' | 'watchdog' | 'standby-resolved';
export type RuntimeRecoveryStatus = 'recovering' | 'failed' | null;

interface RuntimeHealth {
  idleDurationMs: number;
  renderable: boolean;
  dimensions: OverlayDimensions | null;
  chat: ChatHealthSnapshot | null;
  shouldRestart: boolean;
  /** The root-cause classification when shouldRestart is true. null when healthy. */
  reason: HealthFailureReason | null;
  /** True when the renderer has queued messages but hasn't placed any for RENDERER_STUCK_THRESHOLD_MS. */
  isRendererStuck: boolean;
}

type ReconcileReason = 'startup' | 'page-change' | 'settings-change' | 'retry' | 'session-restart';

interface RuntimeManagerOptions {
  getCurrentUrl: () => string;
  getSettings: () => Readonly<OverlaySettings>;
  isValidPage: () => boolean;
  onTranslationStatus?: (status: TranslationRuntimeStatus | null) => void;
  onRecoveryStatus?: (status: RuntimeRecoveryStatus) => void;
  onUserPauseStatus?: (paused: boolean | null) => void;
}

interface DesiredRuntimeState {
  shouldRun: boolean;
  url: string;
  settings: OverlaySettings;
}

interface StartFailureState {
  url: string | null;
  attempts: number;
}

/**
 * Serializes all runtime transitions behind one reconcile loop.
 *
 * Invariants:
 * - At most one full overlay runtime may be active at any time.
 * - Concurrent page/settings changes collapse into one follow-up reconcile.
 * - A stale runtime is disposed before a new one can be started.
 */
export class RuntimeManager {
  private readonly getCurrentUrl: RuntimeManagerOptions['getCurrentUrl'];
  private readonly getSettings: RuntimeManagerOptions['getSettings'];
  private readonly isValidPage: RuntimeManagerOptions['isValidPage'];
  private readonly onTranslationStatus: RuntimeManagerOptions['onTranslationStatus'];
  private readonly onRecoveryStatus: RuntimeManagerOptions['onRecoveryStatus'];
  private readonly onUserPauseStatus: RuntimeManagerOptions['onUserPauseStatus'];
  private userPauseUnsubscribe: (() => void) | null = null;
  private publishedUserPause: boolean | null = null;
  private recoveryStatus: { url: string; phase: Exclude<RuntimeRecoveryStatus, null> } | null =
    null;
  private reconcileRequested = false;
  /** When true, the next reconcile will always dispose the active session,
   *  even if the URL matches. Set by page-watcher on yt-navigate-finish
   *  to handle VOD→Live transitions where data changes but URL doesn't. */
  private forceNewSession = false;

  /** Message count threshold for routing batches through backlog injection. */
  private static readonly BACKLOG_BATCH_THRESHOLD = 50;
  /** Lane utilization threshold (0–1) triggering backlog routing for small batches. */
  private static readonly BACKLOG_UTILIZATION_THRESHOLD = 0.8;
  /** Minimum message count for utilization-aware small-batch routing. */
  private static readonly SMALL_BATCH_THRESHOLD = 5;
  private reconcilePromise: Promise<void> | null = null;
  private scheduledReconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPageChangeAt = 0;
  /**
   * URL-scoped chat panel DOM preflight.
   * Tracks whether the DOM settle for the current URL has been performed
   * and whether the chat panel (#chat) was confirmed absent.
   * Separated from startFailureState so that DOM check terminal state
   * doesn't interfere with actual bootstrap retry counting.
   */
  private chatPreflight: ChatPreflightStateMachine = createChatPreflight();
  private chatPreflightObserver: MutationObserver | null = null;
  private chatPreflightObserverTimer: ReturnType<typeof setTimeout> | null = null;
  private startFailureState: StartFailureState = {
    url: null,
    attempts: 0,
  };

  // Session fields (null when no session is active)
  private settings: OverlaySettings | null = null;
  private targetUrl: string | null = null;
  private abortController = new AbortController();
  private overlay: Overlay | null = null;
  private renderer: RuntimeRenderer | null = null;
  private chatSource: RuntimeChatSource | null = null;
  private foregroundCleanup: (() => void) | null = null;
  private foregroundVisibilityHandler: (() => void) | null = null;
  private videoPauseController = new VideoPauseController();
  private readonly standbyController: StandbyController;
  private backlogController: BacklogInjectionController | null = null;
  /** Pub/sub bus decoupling ChatSource message production from Renderer consumption. */
  private messageBus: BatchMessageBus<ChatMessage> | null = null;
  private chatWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  private state: RuntimeState = 'init';
  private hiddenSince: number | null = null;
  /** Session-scoped registry of admitted message IDs. Persists across renderer resets. */
  private readonly sessionDedup = createMessageIdRegistry(5000);
  /** Unsubscribe handle for the fetch interceptor. */
  private fetchInterceptorUnsubscribe: InterceptorUnsubscribe | null = null;
  /** Unsubscribe handle for the DOM chat watcher (fallback). */
  private domWatcherUnsubscribe: DomWatcherUnsubscribe = null;
  /** Observer that tracks when YouTube's chat panel opens or closes. */
  private chatPanelObserver: ChatPanelObserver = new ChatPanelObserver();
  /** Element identity used by the current DOM fallback watcher. */
  private domWatcherPanelElement: HTMLElement | null = null;
  /** Backlog messages preserved across soft restarts for re-injection. */
  private pendingBacklogRestart: { url: string; entries: BacklogRestartEntry[] } | null = null;
  private replayRestart: { video: HTMLVideoElement | null; listener: AbortController } | null =
    null;
  private restoringBacklog = false;

  /**
   * Set when the chat source was in error on the last watchdog check.
   * The next successful message batch routes through the backlog controller
   * regardless of size to prevent post-recovery queue flooding.
   */
  private _recoveringFromError = false;

  /** Number of consecutive overlay refreshes that did not restore rendering.
   *  After MAX_CONSECUTIVE_REFRESHES, escalate to a full session restart. */
  private consecutiveRefreshFailures = 0;

  /** Timestamps (epoch ms) of recent watchdog-triggered restarts. Rolling window. */
  private recentRestartTimestamps: number[] = [];

  /** Consecutive watchdog restarts without a stable session. Reset on successful start. */
  private consecutiveWatchdogRestarts = 0;

  /** Timer handle for deferred (cooldown) restart. null when no deferred restart is pending. */
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  /** Logical session generation used to invalidate delayed and async restarts. */
  private sessionGeneration = 0;

  /** Active lightweight chat-only restart, if one is in flight. */
  private chatRestartPromise: Promise<ChatSourceStartStatus> | null = null;
  private rendererRestartPromise: Promise<void> | null = null;

  /** Timestamp when dimensions were first observed as null (epoch ms).
   *  Reset when dimensions become non-null. Used for overlay-not-renderable grace period. */
  private dimensionsNullSince: number | null = null;

  /** Re-entrant guard for handleVisibility(). Both pageshow (non-bfcache) and
   *  visibilitychange fire on tab return; the second call is a no-op that wastes
   *  CPU. This flag prevents duplicate execution within the same event cycle. */
  private visibilityHandled = false;

  private get isDisposedState(): boolean {
    return this.state === 'disposed' || this.state === 'restarting' || this.state === 'destroyed';
  }

  private get isTerminalState(): boolean {
    return this.state === 'disposed' || this.state === 'destroyed';
  }

  private get isActiveState(): boolean {
    return this.state === 'starting' || this.state === 'active';
  }

  constructor(options: RuntimeManagerOptions) {
    this.getCurrentUrl = options.getCurrentUrl;
    this.getSettings = options.getSettings;
    this.isValidPage = options.isValidPage;
    this.onTranslationStatus = options.onTranslationStatus;
    this.onRecoveryStatus = options.onRecoveryStatus;
    this.onUserPauseStatus = options.onUserPauseStatus;
    this.standbyController = new StandbyController(
      () => this.abortController.signal,
      () => this.isDisposedState,
      (reason) => this.requestManagedRestart(reason)
    );
  }

  async start(): Promise<void> {
    if (this.state === 'destroyed') {
      log.warn('runtime.start', {
        reason: 'already-destroyed',
        hint: 'create a new RuntimeManager instance; destroyed instances cannot be reused',
      });
      return;
    }
    await this.reconcileNow('startup');
  }

  requestReconcile(reason: ReconcileReason): void {
    if (this.state === 'destroyed') {
      log.debug('runtime.reconcile', {
        reason,
        outcome: 'ignored-destroyed',
      });
      return;
    }

    if (!this.isValidPage() || !this.getSettings().enabled) this.clearRecoveryStatus();

    if (reason === 'page-change') {
      this.clearRecoveryStatus();
      this.stopChatPreflightRecovery();
      this.discardReplayRestart();
      this.pendingBacklogRestart = null;
      this.lastPageChangeAt = Date.now();
      this.chatPreflight.reset();
      this.resetStartFailures();
      if (this.targetUrl !== null && !this.matchesSessionUrl(this.getCurrentUrl())) {
        this.disposeActiveSession();
      } else if (this.targetUrl !== null) {
        // URL matches but navigation occurred (VOD→Live, etc.).
        // Force a fresh session in reconcileOnce.
        this.forceNewSession = true;
      }
    }

    this.reconcileRequested = true;
    this.clearScheduledReconcile();
    void this.ensureReconcileLoop();
  }

  async reconcileNow(reason: ReconcileReason): Promise<void> {
    this.requestReconcile(reason);
    await this.ensureReconcileLoop();
  }

  /**
   * Dispose the current runtime session and immediately start a fresh one.
   * Called by App.restartRuntime() for manual recovery from degraded states.
   */
  async restartSession(): Promise<void> {
    if (this.state === 'destroyed') return;
    this.clearRecoveryStatus();
    if (this.targetUrl !== null && this.renderer !== null && this.state !== 'starting') {
      await this.restartChatSourceSoft();
    } else {
      this.disposeActiveSession();
    }
    await this.reconcileNow('session-restart');
  }

  toggleUserPause(): boolean | null {
    const overlay = this.overlay;
    if (!overlay || !this.isValidPage() || !this.getSettings().enabled) return null;
    if (!overlay.getContainer()?.isConnected) return null;
    return overlay.toggleUserPause();
  }

  destroy(): void {
    if (this.state === 'destroyed') {
      return;
    }

    // Cancel any deferred restart timer
    this.clearRestartTimer();
    this.clearRecoveryStatus();

    this.clearScheduledReconcile();
    this.stopChatPreflightRecovery();
    this.disposeActiveSession();
    // Set state AFTER cleanup so disposeSession()'s isTerminalState guard
    // doesn't short-circuit out of renderer / chat source / observer disposal.
    this.state = 'destroyed';
  }

  private ensureReconcileLoop(): Promise<void> {
    if (this.reconcilePromise) {
      return this.reconcilePromise;
    }

    this.reconcilePromise = this.runReconcileLoop().finally(() => {
      this.reconcilePromise = null;
    });

    return this.reconcilePromise;
  }

  private async runReconcileLoop(): Promise<void> {
    while (this.reconcileRequested && this.state !== 'destroyed') {
      this.reconcileRequested = false;
      try {
        await this.reconcileOnce();
      } catch (err) {
        log.warn('runtime.reconcile.error', { error: String(err) });
      }
    }
  }

  private async reconcileOnce(): Promise<void> {
    const desired = this.getDesiredState();
    if (this.pendingBacklogRestart && this.pendingBacklogRestart.url !== desired.url) {
      this.discardReplayRestart();
      this.stopReplayRestartWatch();
      this.pendingBacklogRestart = null;
    }
    const hasActiveSession = this.targetUrl !== null && !this.isDisposedState;

    if (!desired.shouldRun) {
      this.forceNewSession = false;
      // Retire an in-flight restart or any remaining owners before returning.
      if (
        this.targetUrl !== null ||
        this.overlay !== null ||
        this.renderer !== null ||
        this.chatSource !== null ||
        this.messageBus !== null ||
        this.backlogController !== null ||
        this.pendingBacklogRestart !== null
      ) {
        this.disposeActiveSession();
      }
      this.clearRecoveryStatus();
      this.stopChatPreflightRecovery();
      this.resetStartFailures();
      return;
    }

    // A deferred watchdog restart or a lightweight chat-only restart owns the
    // current session transition. Settings/page notifications are coalesced
    // and handled after that transition instead of starting a second source
    // chain concurrently.
    if (
      this.state === 'restarting' &&
      this.targetUrl !== null &&
      (this.restartTimer !== null ||
        this.chatRestartPromise !== null ||
        this.rendererRestartPromise !== null)
    ) {
      return;
    }

    if (hasActiveSession && (!this.matchesSessionUrl(desired.url) || this.forceNewSession)) {
      this.forceNewSession = false;
      this.disposeActiveSession();
    }

    const remainingSettleDelay = this.getRemainingSettleDelay();
    if (remainingSettleDelay > 0) {
      this.scheduleReconcile(remainingSettleDelay);
      return;
    }

    if (this.targetUrl !== null && !this.isDisposedState) {
      this.updateSessionSettings(desired.settings);
      return;
    }

    // ── DOM-based chat panel pre-filter ─────────────────────────────────
    //
    // The chatPreflight state machine handles DOM settle uniformly for both
    // startup and SPA page changes — no special-casing needed.  A single
    // 2 s settle delay is applied via getRemainingSettleDelay() above.
    //
    // Flow:
    //   1. #chat absent + terminal (expected-absent, same URL) → silent return
    //   2. #chat absent + LIVE_STREAM_OFFLINE → reset preflight, proceed to bootstrap
    //   3. #chat absent + settling (timed out) → markAbsent + log.info + return
    //   4. #chat absent + idle → startSettle + arm settle delay + return
    //   5. #chat present → reset preflight, proceed to bootstrap
    if (isYouTubeWatch(location.href) && !document.querySelector(CHAT_PANEL_SELECTOR)) {
      // Terminal: already confirmed absent at this URL — idempotent, no re-log.
      if (this.chatPreflight.isTerminalAbsent) {
        return;
      }

      // Scheduled streams (LIVE_STREAM_OFFLINE) may lack #chat but will appear
      // after stream start — let the full bootstrap detect standby.
      const playbackStatus = (window.ytInitialData as Record<string, unknown> | undefined)
        ?.playabilityStatus as { status?: string } | undefined;
      if (playbackStatus?.status === 'LIVE_STREAM_OFFLINE') {
        this.chatPreflight.reset();
        // Fall through to bootstrap below.
      } else if (this.chatPreflight.isSettling) {
        // Settle delay expired, #chat still absent → terminal VOD.
        this.chatPreflight.markAbsent(desired.url);
        this.armChatPreflightRecovery(desired.url);
        log.info('runtime.chat.preflight', {
          outcome: 'expected-absent',
          reason: 'chat-panel-missing',
        });
        return;
      } else {
        // First check — start a single settle period.
        this.chatPreflight.startSettle(desired.url);
        this.lastPageChangeAt = Date.now();
        this.scheduleReconcile(NAVIGATION_SETTLE_DELAY_MS);
        log.info('runtime.chat.preflight', {
          outcome: 'settling',
          reason: 'chat-panel-missing',
        });
        return;
      }
    } else {
      // #chat is present in DOM — reset preflight for the next navigation.
      this.stopChatPreflightRecovery();
      this.chatPreflight.reset();
    }

    // Initialize session state from desired state
    this.targetUrl = desired.url;
    this.settings = desired.settings;
    this.sessionGeneration += 1;

    // Set restarting state BEFORE aborting so that async operations
    // checking isDisposedState (e.g., visibility handler) see the
    // correct state during the transition window.
    this.state = 'restarting';

    this.abortController = new AbortController();
    this.state = 'starting';

    const startStatus = await this.startSession();

    if (this.isDisposedState) {
      return;
    }

    if (startStatus === 'waiting') {
      // Session entered standby mode — keep it alive.
      // The session itself handles periodic recheck and transition.
      this.resetStartFailures();
      this.clearRecoveryWhenHealthy();
      log.info('runtime.chat.start', {
        outcome: 'standby',
        reason: 'stream-not-yet-started',
      });
      return;
    }

    if (startStatus !== 'started') {
      this.discardStaleReplayRestart();
      const retryBacklog =
        startStatus === 'retryable'
          ? this.restoringBacklog
            ? this.backlogController?.snapshotForRestart()
            : this.pendingBacklogRestart?.entries
          : undefined;
      this.disposeActiveSession(true);
      if (retryBacklog?.length) {
        this.pendingBacklogRestart = { url: desired.url, entries: retryBacklog };
      } else {
        this.stopReplayRestartWatch();
      }
      this.handleStartFailure(desired.url, startStatus);
      return;
    }

    this.resetStartFailures();
    this.clearRecoveryWhenHealthy();
    // Reset watchdog restart counter on successful session start so cooldown
    // does not ratchet across unrelated page navigations or manual restarts.
    this.consecutiveWatchdogRestarts = 0;
    // session.started is logged by the respective restart path:
    // - startSession() for full restarts
    // - handleSessionRestart for chat-only restarts
  }

  private handleSessionRestart(
    reason: RuntimeSessionRestartReason,
    expectedGeneration = this.sessionGeneration
  ): void {
    // The 'restarting' state is set by requestManagedRestart() before calling
    // this method — do NOT guard against it here.  isDisposedState (checked in
    // requestManagedRestart) prevents double-entry before the state transition.
    if (this.state === 'destroyed' || this.sessionGeneration !== expectedGeneration) {
      return;
    }

    log.info('runtime.session.restart-requested', { reason });

    // Exit standby mode if active — prevents standby leak after stream detected.
    this.standbyController?.exit();

    // Determine if the renderer/overlay need recreation.
    // Chat-only failures can use the lightweight restartChatOnly path
    // that preserves the overlay, renderer, and backup controller.
    const health = reason === 'watchdog' ? this.getRuntimeHealthSnapshot() : null;
    const isRendererStuck = health?.isRendererStuck ?? false;

    if (!isRendererStuck && this.overlay != null && this.renderer != null) {
      // Lightweight: only restart the chat source chain.
      // Preserve overlay, renderer, backlog controller.
      if (this.chatSource?.mode === 'replay') this.watchReplayRestart();
      this.state = 'restarting';
      this.stopChatWatchdog();
      this.abortController?.abort();
      this.abortController = new AbortController();
      this.resetStartFailures();

      const generation = this.sessionGeneration;
      const restartPromise = this.restartChatOnly(reason);
      this.chatRestartPromise = restartPromise;

      void restartPromise
        .then(async (status) => {
          if (
            this.isTerminalState ||
            this.sessionGeneration !== generation ||
            this.rendererRestartPromise !== null
          )
            return;
          if (status === 'started') {
            this.state = 'active';
            this.consecutiveWatchdogRestarts = 0;
            this.clearRecoveryWhenHealthy();
            log.info('runtime.session.started');
            // Apply settings that arrived while the chat-only restart was in
            // flight. The source provider is dynamic, but the renderer and
            // backlog controller still need their normal reconcile update.
            this.requestReconcile('settings-change');
          } else {
            // Chat-only restart failed — escalate to full restart.
            log.warn('runtime.chat.restart-only-failed', { status });
            await this.restartChatSourceSoft();
            this.requestReconcile('session-restart');
          }
        })
        .catch(async (error: unknown) => {
          // Aborting a chat-only restart is expected during destroy/navigation.
          // Handle it explicitly so the fire-and-forget promise never becomes
          // an unhandled rejection when the runtime is torn down mid-restart.
          if (
            this.isTerminalState ||
            this.sessionGeneration !== generation ||
            this.rendererRestartPromise !== null ||
            isAbortError(error)
          ) {
            return;
          }
          log.warn('runtime.chat.restart-only-error', { error: String(error) });
          await this.restartChatSourceSoft();
          this.requestReconcile('session-restart');
        })
        .finally(() => {
          if (this.chatRestartPromise === restartPromise) {
            this.chatRestartPromise = null;
          }
        });
    } else {
      // Full restart: renderer/overlay need recreation.
      void this.restartChatSourceSoft().then(() => {
        this.resetStartFailures();
        this.requestReconcile('session-restart');
      });
    }
  }

  /**
   * Clear all active messages and restart from recent history.
   * Used when returning from a long-hidden tab to prevent visual
   * glitches caused by the paused-duration time jump on expired messages.
   */
  private performOverlayRefresh(reason: string): void {
    if (this.isDisposedState) return;

    const renderer = this.renderer;
    if (!renderer) return;

    log.info('runtime.overlay.refreshed', { reason });

    // 1. Clear renderer state
    renderer.prepareForRefresh();

    // 2. Reset lane allocator completely (not shift — fresh start)
    const dims = this.overlay?.getDimensions();
    if (dims) {
      renderer.resetAllocator(dims);
    }

    // 3. Reset burst detector
    renderer.resetBurstDetector();

    // 4. Clear pause state so the render loop can run.
    //    performOverlayRefresh is called from handleVisibility (after
    //    the renderer was paused during the hidden period) and from the
    //    watchdog (after detecting a stuck renderer).  In both cases
    //    isPaused may still be true, which would cause every renderFrame
    //    to return immediately — including any frames needed to render
    //    the backlog injection below.  resume() applies paused-duration
    //    (no-op since state was cleared), resumes burst detector, shifts
    //    lane timers (harmless after resetAllocator), and unpauses the
    //    Worker in off-main-thread mode.
    renderer.resume();

    // 5. Unpause chat source — clear only visibility pause reason.
    //    Video pause is owned by VideoPauseController; clearing it here
    //    would incorrectly mark the chat source as active while the video
    //    is still paused (user paused → hid tab ≥30s → returned).
    this.chatSource?.setPauseReason('visibility', false);

    // 6. Clear session dedup so re-injected messages aren't blocked
    this.sessionDedup.clear();

    // The renderer reset clears its congestion state, but the retained
    // backlog controller may still be paused. Resume only after the full
    // reset and dedup clear: setPaused(false) can deliver synchronously.
    this.backlogController?.setPaused(false);

    // 6a. Drain accumulated ReplayBuffer messages (BUG-4 fix).
    //     performOverlayRefresh was only re-injecting getLatestMessages(20)
    //     from the messageBuffer — ReplayBuffer messages accumulated during
    //     the hidden period were silently lost for long-hidden (≥30s) tabs.
    if (this.renderer && this.chatSource?.mode === 'replay') {
      const pending = this.chatSource.drainPendingMessages();
      if (pending.length > 0) {
        this.ensureBacklogController(this.renderer);
        this.backlogController?.startBacklogInjection(pending);
      }
    }

    // 7. Re-inject recent messages through backlog controller for smooth restart
    const recentMessages = this.chatSource?.getLatestMessages(20) ?? [];
    if (recentMessages.length > 0) {
      this.ensureBacklogController(renderer);
      this.backlogController?.startBacklogInjection(recentMessages);
    }

    // 8. Ensure render loop is running (resume() above already started it
    //    via onResume(), but resumeRenderLoop is idempotent as a safety net).
    renderer.resumeRenderLoop();

    // 9. Restart foreground listeners (explicit stop before start for safety)
    this.stopForegroundListeners();
    this.startForegroundListeners();

    // 10. Re-arm chat watchdog
    this.stopChatWatchdog();
    this.startChatWatchdog();
  }

  private computeConnectionStatus(): ConnectionStatus {
    // Standby mode takes priority
    if (this.standbyController.isStandby()) {
      return 'standby';
    }

    // No active session → connecting
    if (!this.chatSource || this.isDisposedState) {
      return 'connecting';
    }

    const health = this.chatSource.getHealthSnapshot();

    // Circuit breaker tripped (consecutiveErrors >= failureLimit) → disconnected
    if (health.consecutiveErrors >= this.getSettings().livePollFailureLimit) {
      return 'disconnected';
    }

    // Errors occurring but still retrying → degraded
    if (health.consecutiveErrors > 0) {
      return 'degraded';
    }

    // Normal operation
    if (health.observerAlive && health.recentlyActive) {
      return 'connected';
    }

    // Observer alive but not recently active → connecting
    if (health.observerAlive) {
      return 'connecting';
    }

    // Observer not alive → disconnected
    return 'disconnected';
  }

  /** Freeze the current owners before transferring same-media pending work. */
  private restartChatSourceSoft(): Promise<void> {
    if (this.rendererRestartPromise) return this.rendererRestartPromise;
    const url = this.targetUrl;
    const renderer = this.renderer;
    const generation = this.sessionGeneration;
    if (this.chatSource?.mode === 'replay') this.watchReplayRestart();
    this.state = 'restarting';
    this.clearRestartTimer();
    this.stopForegroundListeners();
    this.stopVideoPauseListeners();
    this.stopChatWatchdog();
    this.abortController.abort();
    if (renderer) {
      this.ensureBacklogController(renderer);
      renderer.onBacklogPauseChange = null;
    }
    this.backlogController?.setPaused(true);

    const collect = async () => {
      const pending = await renderer?.takePendingForRestart();
      if (this.sessionGeneration !== generation || this.isTerminalState) return;

      const desired = this.getDesiredState();
      if (url && url === desired.url && desired.shouldRun && !this.forceNewSession) {
        this.discardStaleReplayRestart();
        const carryBacklog = this.replayRestart?.listener.signal.aborted !== true;
        if (carryBacklog && pending?.length) this.backlogController?.takeRendererPending(pending);
        const entries = carryBacklog ? (this.backlogController?.snapshotForRestart() ?? []) : [];
        this.disposeActiveSession(true);
        if (entries.length > 0) {
          this.pendingBacklogRestart = { url, entries };
        } else {
          this.stopReplayRestartWatch();
        }
      } else {
        this.disposeActiveSession();
        this.forceNewSession = false;
      }
    };
    const restart = collect().finally(() => {
      if (this.rendererRestartPromise === restart) this.rendererRestartPromise = null;
    });
    this.rendererRestartPromise = restart;
    return restart;
  }

  /** Cover the seek window after the old Replay source is aborted and before delivery resumes. */
  private watchReplayRestart(): void {
    if (this.replayRestart) return;
    const video = this.getVideoElement();
    const listener = new AbortController();
    this.replayRestart = { video, listener };
    if (!video || video.seeking) {
      listener.abort();
      return;
    }
    const discard = () => this.discardReplayRestart();
    video.addEventListener('seeking', discard, { signal: listener.signal });
    video.addEventListener('seeked', discard, { signal: listener.signal });
  }

  private stopReplayRestartWatch(): void {
    this.replayRestart?.listener.abort();
    this.replayRestart = null;
  }

  private discardReplayRestart(): void {
    if (!this.replayRestart) return;
    this.replayRestart.listener.abort();
    this.pendingBacklogRestart = null;
    if (!this.restoringBacklog) return;
    this.restoringBacklog = false;
    if (this.renderer) this.renderer.onBacklogPauseChange = null;
    this.backlogController?.destroy();
    this.backlogController = null;
  }

  private discardStaleReplayRestart(): void {
    const video = this.replayRestart?.video;
    if (video && (video.seeking || video !== this.getVideoElement())) this.discardReplayRestart();
  }

  private matchesSessionUrl(url: string): boolean {
    return this.targetUrl === url;
  }

  private async startSession(): Promise<ChatSourceStartStatus> {
    const signal = this.abortController.signal;
    const generation = this.sessionGeneration;
    const settings = this.settings as OverlaySettings;
    let unadoptedOverlay: Overlay | null = null;

    try {
      // Dispose any previous overlay/renderer before creating new ones.
      this.detachUserPause();
      this.overlay?.destroy();
      this.overlay = null;
      this.renderer?.destroy();
      this.renderer = null;
      this.standbyController.setRenderer(null);

      this.removeLeftoverOverlays();

      const overlay = new Overlay();
      unadoptedOverlay = overlay;
      const overlayCreated = await overlay.create(settings, signal);
      throwIfAborted(signal);
      if (
        !overlayCreated ||
        this.abortController.signal !== signal ||
        this.sessionGeneration !== generation ||
        this.isTerminalState
      ) {
        return 'retryable';
      }

      // The creating attempt owns its resources until this session admits it.
      this.overlay = overlay;
      unadoptedOverlay = null;
      this.bindUserPause(overlay);
      throwIfAborted(signal);
      this.renderer = this.createRenderer(overlay, settings);
      this.renderer.setConnectionStatus('connecting');
      this.renderer.onStatusBarClick = () => {
        log.info('runtime.status-bar.clicked');
        void this.restartSession();
      };
      this.standbyController.setRenderer(this.renderer);

      // Re-inject any backlog messages preserved across a soft restart.
      this.discardStaleReplayRestart();
      if (this.pendingBacklogRestart && this.pendingBacklogRestart.url === this.targetUrl) {
        this.ensureBacklogController(this.renderer);
        this.restoringBacklog = true;
        this.backlogController?.restoreAfterRestart(this.pendingBacklogRestart.entries);
        this.pendingBacklogRestart = null;
      }

      const chatStarted = await this.startChatSource(signal);
      throwIfAborted(signal);
      const chatSource = this.chatSource;
      if (!chatSource) throw new Error('Chat source missing after start');

      if (chatStarted === 'waiting') {
        // Start foreground listeners so the render loop pauses when the
        // tab is hidden — avoids wasted GPU/CPU during long standby waits.
        this.startForegroundListeners();
        this.startChatPanelMonitor(chatSource);
        this.standbyController.enter();
        this.applyCurrentVisibilityState();
        this.discardReplayRestart();
        this.stopReplayRestartWatch();
        this.restoringBacklog = false;
        this.backlogController?.resumePendingDelivery();
        log.info('runtime.standby.entered');
        return 'started';
      }

      if (chatStarted !== 'started') {
        return chatStarted;
      }

      this.discardStaleReplayRestart();
      if (chatSource.mode === 'live') this.discardReplayRestart();
      this.stopReplayRestartWatch();
      this.state = 'active';

      // Foreground recovery: listen for tab/window visibility changes.
      this.startForegroundListeners();
      this.startVideoPauseListeners();
      this.startChatWatchdog();
      this.startChatPanelMonitor(chatSource);
      this.applyCurrentVisibilityState();
      this.restoringBacklog = false;
      this.backlogController?.resumePendingDelivery();

      log.info('runtime.session.started');
      return 'started';
    } catch (error: unknown) {
      // Ensure watchdog is stopped if startup failed after startChatWatchdog()
      // A retired start cannot stop the watchdog of its replacement session.
      if (this.sessionGeneration === generation && this.abortController.signal === signal) {
        this.stopChatWatchdog();
      }
      if (isAbortError(error)) {
        return 'retryable';
      }

      log.info('runtime.start-failed', { error: String(error) });
      return 'retryable';
    } finally {
      // Retire only this attempt; a replacement may already own the runtime.
      unadoptedOverlay?.destroy();
    }
  }

  /**
   * Propagate new settings to all owned subsystems.
   *
   * Propagation order is intentional:
   *   1. Compute shouldResetRenderer against the *previous* settings
   *   2. Update session-level settings reference (SSOT for this session)
   *   3. Overlay — may trigger ResizeObserver via updateDimensions()
   *   4. Renderer — uses the new settings for all subsequent rendering
   *   5. BacklogController — syncs config then pushes multiplier to Renderer
   *
   * All subsystems receive the same settings object reference, so there
   * is no stale-copy risk within a single updateSettings() call.
   */
  private updateSessionSettings(settings: OverlaySettings): void {
    if (!this.isActiveState || !this.settings) {
      return;
    }

    const shouldResetRenderer = shouldResetRendererForSettingsChange(this.settings, settings);
    const prevLanguage = this.settings?.language;
    this.settings = settings;
    this.overlay?.updateSettings(settings);

    // Update overlay lang attribute when language changes
    if (settings.language !== undefined && settings.language !== prevLanguage) {
      this.overlay?.updateLanguage();
    }

    const renderer = this.renderer;
    if (!renderer) {
      return;
    }

    // C2: When the renderer is reset (visual settings change), clear session dedup
    // so that replayLatestMessages() can re-inject the recent messages. Without this,
    // messages visible before the reset are blocked by their own IDs surviving in the
    // session-scoped dedup registry.
    if (shouldResetRenderer) {
      this.sessionDedup.clear();
    }

    renderer.updateSettings(settings, { resetState: shouldResetRenderer });

    // Update backlog controller config if it exists, then sync the
    // effective speed multiplier back to the renderer through a single
    // code path. The backlog controller is the authoritative source for
    // the multiplier applied to backlog message animations.
    if (this.backlogController) {
      this.backlogController.updateConfig({
        backlogMaxRate: settings.backlogMaxRate,
        backlogSpeedMultiplier: settings.backlogSpeedMultiplier,
        backlogMode: settings.backlogMode,
        backlogRecentMinutes: settings.backlogRecentMinutes,
        backlogInjectionMax: settings.backlogInjectionMax,
        backlogDensityRampMs: settings.backlogDensityRampMs,
        backlogDensityRampMaxMs: settings.backlogDensityRampMaxMs,
        backlogInjectionRateMin: settings.backlogInjectionRateMin,
        pendingCapacity: settings.queueMaxSize,
      });
      if (shouldResetRenderer) {
        // The renderer's queue and pause state are fully reset at this point.
        // Resume the retained controller only after allocator/config updates:
        // setPaused(false) can synchronously deliver its next backlog message.
        this.backlogController.setPaused(false);
      }
    }

    if (!shouldResetRenderer) {
      return;
    }

    this.replayLatestMessages(renderer);
  }

  private disposeSession(): void {
    if (this.isTerminalState) {
      return;
    }

    this.standbyController.exit();

    this.state = 'restarting';

    // Stop event listeners BEFORE aborting — abort handlers may throw,
    // and we want listeners cleaned up regardless.
    this.stopForegroundListeners();
    this.stopVideoPauseListeners();
    this.stopChatWatchdog();

    this.abortController.abort();

    this.backlogController?.destroy();
    this.backlogController = null;

    this.chatSource?.stop();
    this.chatSource = null;

    this.messageBus?.destroy();
    this.messageBus = null;

    this.fetchInterceptorUnsubscribe?.();
    this.fetchInterceptorUnsubscribe = null;

    this.domWatcherUnsubscribe?.();
    this.domWatcherUnsubscribe = null;
    this.domWatcherPanelElement = null;

    this.chatPanelObserver.stop();

    this.detachUserPause();
    this.renderer?.destroy();
    this.renderer = null;
    this.onTranslationStatus?.(null);
    this.standbyController.setRenderer(null);

    this.overlay?.destroy();
    this.overlay = null;
    this.hiddenSince = null;

    this.sessionDedup.clear();
    this._recoveringFromError = false;

    log.info('runtime.session.disposed');
  }

  private publishUserPause(paused: boolean | null): void {
    if (this.publishedUserPause === paused) return;
    this.publishedUserPause = paused;
    this.onUserPauseStatus?.(paused);
  }

  private bindUserPause(overlay: Overlay): void {
    this.detachUserPause();
    this.userPauseUnsubscribe = overlay.onUserPauseChanged((paused) => {
      if (this.overlay === overlay) this.publishUserPause(paused);
    });
    this.publishUserPause(overlay.getUserPauseState());
  }

  private detachUserPause(): void {
    this.userPauseUnsubscribe?.();
    this.userPauseUnsubscribe = null;
    this.publishUserPause(null);
  }

  private async startChatSource(signal: AbortSignal): Promise<ChatSourceStartStatus> {
    const generation = this.sessionGeneration;
    const { chatSource, bootstrapResult } = await createChatSource(
      () => this.getSessionSettings(),
      signal
    );
    // Bootstrap may have settled while this session was live, then its await
    // continuation can run after destroy, navigation, or a chat-only restart.
    // The new source has not started yet, so no retirement is needed here.
    throwIfAborted(signal);
    if (
      this.abortController.signal !== signal ||
      this.sessionGeneration !== generation ||
      this.isTerminalState
    ) {
      return 'retryable';
    }
    this.chatSource = chatSource;

    this.discardStaleReplayRestart();
    // A non-ready bootstrap can temporarily return a Live source before retry.
    if (bootstrapResult.status === 'ready' && chatSource.mode === 'live') {
      this.discardReplayRestart();
    }

    // Notify renderer of replay mode so it disables burst-driven speed
    // adaptation, author rate limiting, and anti-block throttling —
    // all of which distort exact videoOffsetMs-based replay timing.
    if (chatSource.mode === 'replay' && this.renderer) {
      this.renderer.setReplayMode(true);
      chatSource.onSeek = () => this.handleReplaySeek();
      const generation = this.sessionGeneration;
      chatSource.onLateDrop = (count) => {
        if (
          signal.aborted ||
          this.chatSource !== chatSource ||
          this.sessionGeneration !== generation ||
          this.isDisposedState
        ) {
          return;
        }
        const observability = this.renderer?.observability;
        observability?.onMessagesReceived(count);
        observability?.onMessagesDropped(count, 'replay_late');
      };
    }

    // Seed bootstrap data from factory call to avoid duplicate watch page fetch
    seedBootstrapIfReady(chatSource, bootstrapResult);

    // Short-circuit when the stream hasn't started yet (LIVE_STREAM_OFFLINE).
    // The chat source's internal resolver would waste time retrying — return
    // 'waiting' immediately and let the standby poll timer detect stream start.
    if (bootstrapResult.status === 'waiting') {
      log.info('runtime.standby.entered');
      return 'waiting';
    }

    // Install fetch interceptor to eavesdrop on YouTube's own chat requests.
    // This delivers messages ~1 poll interval earlier than our own polling.
    //
    // Disabled for replay — ReplayChatSource handles its own fetching via the
    // background fetch interval and the interceptor would inject duplicate
    // messages, flooding the queue.
    if (chatSource.mode === 'live') {
      this.installFetchInterceptor(chatSource);
    }

    // Wire renderer's BurstDetector EMA rate into the chat source for
    // sub-poll-interval burst reactivity in adaptive delay calculation.
    // Without this, the poll loop needs >=2 samples (2 poll intervals) before
    // it can detect a burst and shorten its poll delay.
    if (chatSource.mode === 'live' && this.renderer) {
      chatSource.burstRateProvider = () => this.renderer?.getBurstEmaRate() ?? 0;
    }

    // ── Message bus: decouples ChatSource (producer) from Renderer (consumer) ──
    this.messageBus?.destroy();
    const messageBus = new BatchMessageBus<ChatMessage>();
    this.messageBus = messageBus;
    messageBus.subscribe((msgs) => this.routeMessages(msgs));

    return chatSource.start((messages, _isInitialSeed) => {
      if (
        signal.aborted ||
        this.sessionGeneration !== generation ||
        this.chatSource !== chatSource ||
        this.messageBus !== messageBus
      ) {
        return;
      }
      // A resolved Live source may deliver its first batch before start() settles.
      if (chatSource.mode === 'live') this.discardReplayRestart();
      const msgs = Array.isArray(messages) ? messages : [messages];
      messageBus.publish(msgs);
    }, signal);
  }

  /**
   * Restart only the chat source chain — preserves overlay, renderer,
   * and backlog controller.  For chat-only failures (chat-source-stopped,
   * chat-source-stale) where the renderer and DOM are still healthy.
   *
   * Unlike restartChatSourceSoft + reconcileOnce + startSession, this does
   * NOT destroy or recreate the overlay or renderer.
   */
  private async restartChatOnly(reason: string): Promise<ChatSourceStartStatus> {
    const signal = this.abortController.signal;
    log.info('runtime.chat.restart-only', { reason });

    // Stop the old chat source chain
    this.fetchInterceptorUnsubscribe?.();
    this.fetchInterceptorUnsubscribe = null;

    this.domWatcherUnsubscribe?.();
    this.domWatcherUnsubscribe = null;

    this.chatSource?.stop();
    this.chatSource = null;

    // Clear session dedup so messages from the new polling aren't filtered
    this.sessionDedup.clear();

    // Clear the message bus so the new chat source starts fresh
    this.messageBus?.destroy();
    this.messageBus = null;

    // Start a fresh chat source using the existing overlay/renderer
    const chatStarted = await this.startChatSource(signal);
    throwIfAborted(signal);

    if (chatStarted !== 'started') {
      return chatStarted;
    }
    const chatSource = this.chatSource;
    if (!chatSource) return 'retryable';

    this.discardStaleReplayRestart();
    if (this.replayRestart?.listener.signal.aborted) {
      this.resetReplayPosition();
    }
    this.stopReplayRestartWatch();

    // The panel callback closes over its ChatSource. Rebind it after the
    // source replacement so DOM fallback messages cannot reach the stopped
    // source from the previous chat-only session.
    this.chatPanelObserver.stop();
    this.startChatPanelMonitor(chatSource);

    // Resume renderer if it was paused
    this.renderer?.resume();
    this.renderer?.resumeRenderLoop();

    // Restart watchdog + foreground listeners
    this.stopChatWatchdog();
    this.startChatWatchdog();

    log.info('runtime.chat.restart-only-done');
    return 'started';
  }

  /**
   * Route a batch of chat messages through dedup, backlog controller,
   * and renderer. Subscribed to the BatchMessageBus in startSession().
   */
  private routeMessages(msgs: ChatMessage[]): void {
    if (this.isDisposedState) return;
    const renderer = this.renderer;
    if (!renderer) return;

    // Clear standby on first message arrival — must happen before routing
    // decisions (backlog, timestamp paths return early and skip it otherwise).
    renderer.setStandbyStatus(false);

    // Replay messages carry videoOffsetMs from YouTube's API — they have
    // exact timing and should bypass the backlog controller entirely.
    // The rAF flush loop in ReplayChatSource already handles frame-accurate
    // emission; Poisson spacing would distort the timing.
    //
    // Live chat initial seed batches (> 50 messages) still go through the
    // backlog controller for burst protection.
    if (this.chatSource?.mode === 'replay') {
      for (const msg of msgs) {
        if (!this.acceptForRenderer(msg)) continue;
        renderer.addMessage(msg);
      }
      return;
    }

    if (msgs.length > RuntimeManager.BACKLOG_BATCH_THRESHOLD) {
      this.ensureBacklogController(renderer);
      this.backlogController?.startBacklogInjection(msgs);
      return;
    }

    // ── Error recovery guard ──
    if (this._recoveringFromError && msgs.length >= 2) {
      this._recoveringFromError = false;
      this.ensureBacklogController(renderer);
      this.backlogController?.startBacklogInjection(msgs);
      return;
    }

    // Clear standby on first message arrival (idempotent).
    renderer.setStandbyStatus(false);

    // Utilization-aware throttle for live bursts
    const utilization = renderer.getLaneUtilization();
    if (
      utilization >= RuntimeManager.BACKLOG_UTILIZATION_THRESHOLD &&
      msgs.length >= RuntimeManager.SMALL_BATCH_THRESHOLD
    ) {
      this.ensureBacklogController(renderer);
      this.backlogController?.startBacklogInjection(msgs);
      return;
    }

    for (const msg of msgs) {
      if (!this.acceptForRenderer(msg)) continue;
      renderer.addMessage(msg);
    }

    if (this.backlogController?.isBacklogActive) {
      this.backlogController.notifyRealTimeActivity();
    }
  }

  /**
   * Install a fetch interceptor that eavesdrops on YouTube's own
   * get_live_chat requests and forwards parsed messages to the ChatSource.
   */

  // ── Chat panel monitoring ────────────────────────────────────────────────

  /**
   * Monitor YouTube chat panel open/closed state.
   *
   * When the panel opens or closes:
   * - Renderer is notified (for future behavioral adjustments)
   * - DOM chat watcher is installed/uninstalled: watching the native chat
   *   DOM is wasted when the panel is closed since the target elements
   *   don't exist
   */
  private startChatPanelMonitor(chatSource: ChatPanelSource): void {
    this.chatPanelObserver.start((state: ChatPanelState) => {
      this.renderer?.setChatPanelOpen(state.isOpen);

      // Replay messages must come from the video-timestamped API path. DOM
      // messages only carry wall-clock timestamps and would render immediately.
      if (chatSource.mode === 'replay') {
        this.domWatcherUnsubscribe?.();
        this.domWatcherUnsubscribe = null;
        this.domWatcherPanelElement = null;
        return;
      }

      if (state.isOpen) {
        // YouTube can replace the panel element without closing it. Rebind
        // the DOM fallback watcher when the observed element identity changes.
        if (this.domWatcherPanelElement !== state.element) {
          this.domWatcherUnsubscribe?.();
          this.domWatcherUnsubscribe = null;
          this.domWatcherPanelElement = null;
        }
        // Panel opened — try to install DOM watcher if not already active
        if (!this.domWatcherUnsubscribe) {
          try {
            const unsub = installDomChatWatcher(
              (messages) => {
                if (this.isDisposedState) return;
                chatSource.injectExternalMessages(messages);
              },
              () => this.getSessionSettings().queueMaxSize
            );
            if (unsub) {
              this.domWatcherUnsubscribe = unsub;
              this.domWatcherPanelElement = state.element;
              log.info('runtime.dom-watcher.installed');
            }
            // If unsub is null, the container was not found — this is
            // expected for cross-origin iframe chat (#chatframe). The
            // fetch interceptor serves as the primary messaging path.
          } catch (error: unknown) {
            log.info('runtime.dom-watcher.install-failed', { error: String(error) });
          }
        }
      } else {
        // Panel closed — uninstall DOM watcher (target DOM is gone)
        this.domWatcherUnsubscribe?.();
        this.domWatcherUnsubscribe = null;
        this.domWatcherPanelElement = null;
      }
    });
  }

  private installFetchInterceptor(chatSource: LiveChatIngress): void {
    try {
      this.fetchInterceptorUnsubscribe = installFetchInterceptor(
        __USERSCRIPT__ ? unsafeWindow : window,
        () => this.settings as OverlaySettings,
        (messages) => {
          if (this.isDisposedState) return;
          chatSource.injectExternalMessages(messages);
        }
      );
    } catch (error: unknown) {
      log.info('runtime.interceptor.install-failed', { error: String(error) });
    }

    // Install DOM watcher as a fallback. It captures messages from
    // YouTube's own chat UI rendering, which works even if the fetch
    // interceptor misses a response (URL pattern change, etc.).
    try {
      this.domWatcherUnsubscribe = installDomChatWatcher(
        (messages) => {
          if (this.isDisposedState) return;
          chatSource.injectExternalMessages(messages);
        },
        () => this.getSessionSettings().queueMaxSize
      );
    } catch (error: unknown) {
      log.info('runtime.dom-watcher.install-failed', { error: String(error) });
    }
  }

  private ensureBacklogController(renderer: RuntimeRenderer): void {
    if (this.backlogController) return;

    const settings = this.settings as OverlaySettings;
    this.backlogController = new BacklogInjectionController(
      {
        backlogMode: settings.backlogMode,
        backlogMaxRate: settings.backlogMaxRate,
        backlogSpeedMultiplier: settings.backlogSpeedMultiplier,
        backlogRecentMinutes: settings.backlogRecentMinutes,
        backlogInjectionMax: settings.backlogInjectionMax,
        backlogDensityRampMs: settings.backlogDensityRampMs,
        backlogDensityRampMaxMs: settings.backlogDensityRampMaxMs,
        backlogInjectionRateMin: settings.backlogInjectionRateMin,
        pendingCapacity: settings.queueMaxSize,
      },
      renderer.laneCount,
      renderer.observability
    );

    this.backlogController.isKnownMessageId = (id) => this.sessionDedup.has(id);
    this.backlogController.canDeliverPending = (rendererOwned) =>
      !this.restoringBacklog && (!rendererOwned || !renderer.isVideoPaused);
    this.backlogController.onBacklogMessage = (msg, accounting) => {
      if (accounting) {
        if (msg.id) this.sessionDedup.mark(msg.id);
        renderer.requeueAdmittedMessage(msg, accounting);
      } else if (this.acceptForRenderer(msg, msg.actionType === 'replace')) {
        renderer.addMessage(msg);
      }
    };

    renderer.onBacklogPauseChange = (paused: boolean) => {
      this.backlogController?.setPaused(paused);
    };

    this.backlogController.onUtilizationQuery = () => renderer.getLaneUtilization();
  }

  private removeLeftoverOverlays(): void {
    const leftoverOverlays = document.querySelectorAll(OVERLAY_SELECTOR);
    for (const element of leftoverOverlays) {
      element.remove();
    }
  }

  private noteHidden(): void {
    if (this.hiddenSince === null) {
      this.hiddenSince = Date.now();
    }
  }

  private clearHidden(): void {
    this.hiddenSince = null;
  }

  private getIdleDurationMs(now = Date.now()): number {
    return this.hiddenSince === null ? 0 : Math.max(0, now - this.hiddenSince);
  }

  private getRuntimeHealthSnapshot(now = Date.now()): RuntimeHealth {
    const chat =
      this.chatSource?.getHealthSnapshot({ activeTimeoutMs: CHAT_STALL_TIMEOUT_MS }) ?? null;
    const idleDurationMs = this.getIdleDurationMs(now);
    const container = this.overlay?.getContainer();
    const dimensions = this.overlay?.getDimensions();
    const renderable = (container?.isConnected ?? false) && dimensions != null;

    // Track when dimensions first became null for the grace period.
    // Reset when dimensions return to non-null (e.g. SPA layout settle).
    if (!renderable && container?.isConnected) {
      if (this.dimensionsNullSince === null) {
        this.dimensionsNullSince = now;
      }
    } else {
      this.dimensionsNullSince = null;
    }

    // ── Renderer stuck detection ──
    // Detects the case where the chat source is healthy (messages arriving)
    // but the renderer has silently stopped rendering them (queue growing,
    // zero active messages, no render activity for RENDERER_STUCK_THRESHOLD_MS).
    //
    // Also detects a crashed/unresponsive Worker: when the Worker is active
    // but hasn't responded to pings within PONG_TIMEOUT_MS, treat the renderer
    // as stuck so the recovery path can restart the Worker or fall back to
    // main-thread rendering.
    const r = this.renderer;
    const isWorkerDead = r != null && !r.isWorkerAlive();
    const isUserPaused = this.overlay?.getUserPauseState() === true;
    const isRendererStuck =
      r != null &&
      (isWorkerDead ||
        (!isUserPaused &&
          r.getQueueLength() > 0 &&
          r.getActiveMessageCount() === 0 &&
          r.getMsSinceLastRenderActivity() >= RENDERER_STUCK_THRESHOLD_MS));

    // Pre-live standby has no chat source — never restart from health checks.
    if (this.standbyController.isStandby()) {
      return {
        idleDurationMs: 0,
        renderable,
        dimensions: dimensions ?? null,
        reason: null,
        chat: null,
        shouldRestart: false,
        isRendererStuck,
      };
    }

    // When the video is paused, chat is intentionally idle — don't treat
    // it as stalled. Without this guard the watchdog would trigger a
    // restart every CHAT_STALL_TIMEOUT_MS (30 s) and the new session
    // would immediately hit the same state, causing a restart loop.
    const video = this.getVideoElement();
    // When no video element exists, we don't know the pause state — return
    // false to avoid suppressing watchdog restarts based on an assumption.
    const isVideoPaused = video?.paused ?? false;

    // When the chat source is in intentional fetch backoff (e.g. replay
    // source after consecutive failures), the silence is expected — don't
    // override its own recovery with a full runtime restart.
    const isChatInBackoff = chat?.isInBackoff ?? false;

    const reason = classifyRuntimeHealthFailure({
      idleDurationMs,
      renderable,
      chat,
      runtimeActive: this.state === 'active',
      videoPaused: isVideoPaused,
      chatInBackoff: isChatInBackoff,
      dimensionsNullSince: this.dimensionsNullSince,
      now,
    });

    const shouldRestart = reason !== null;

    return {
      idleDurationMs,
      renderable,
      dimensions: dimensions ?? null,
      reason,
      chat,
      shouldRestart,
      isRendererStuck,
    };
  }

  private requestManagedRestart(reason: RuntimeSessionRestartReason): void {
    if (this.isDisposedState) {
      return;
    }

    const now = Date.now();

    // Clean stale entries from the rolling window
    this.recentRestartTimestamps = this.recentRestartTimestamps.filter(
      (t) => now - t < RESTART_WINDOW_MS
    );

    const recentCount = this.recentRestartTimestamps.length;
    this.recentRestartTimestamps.push(now);

    // First restart: immediate
    if (recentCount === 0) {
      this.consecutiveWatchdogRestarts = 1;
    } else {
      this.consecutiveWatchdogRestarts++;
    }

    const delayMs = getWatchdogRestartDelay(this.consecutiveWatchdogRestarts);
    // Hard cap: stop auto-restart, leave session in current state.
    // The user can manually restart via the status bar click handler.
    if (delayMs === null) {
      log.warn('runtime.restart.max-reached', {
        consecutiveRestarts: this.consecutiveWatchdogRestarts - 1,
      });
      if (this.targetUrl !== null && this.recoveryStatus?.url === this.targetUrl) {
        this.setRecoveryStatus('failed', this.targetUrl);
      }
      return;
    }

    if (this.state === 'active' && this.targetUrl !== null) {
      this.setRecoveryStatus('recovering', this.targetUrl);
    }

    log.info('runtime.restart.scheduled', {
      reason,
      attempt: this.consecutiveWatchdogRestarts,
      delayMs,
    });

    // Clear watchdog synchronously before state transition so the interval
    // callback cannot fire after we've moved to 'restarting' and trigger
    // a double restart.
    this.stopChatWatchdog();

    this.state = 'restarting';

    const generation = this.sessionGeneration;
    const targetUrl = this.targetUrl;

    if (delayMs > 0) {
      // Clear any previously deferred restart timer
      this.clearRestartTimer();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        // isDisposedState includes 'restarting', but we are intentionally in
        // 'restarting' state during deferred restart. Validate the session
        // identity so a stale timer cannot restart a replacement session.
        if (
          this.state === 'disposed' ||
          this.state === 'destroyed' ||
          this.sessionGeneration !== generation ||
          this.targetUrl !== targetUrl
        ) {
          return;
        }
        log.info('runtime.restart.requested', {
          reason,
          attempt: this.consecutiveWatchdogRestarts,
        });
        this.handleSessionRestart(reason, generation);
      }, delayMs);
    } else {
      log.info('runtime.restart.requested', { reason });
      this.handleSessionRestart(reason);
    }
  }

  private startForegroundListeners(): void {
    // Clean up any previously registered listeners from a prior startSession() call.
    // Without this, a managed restart would leak the old visibilitychange/pageshow
    // listeners, causing double-execution of resume logic.
    this.stopForegroundListeners();

    const cleanups: (() => void)[] = [];

    const handleVisibility = (): void => {
      if (this.isDisposedState) {
        return;
      }

      if (document.visibilityState !== 'visible') {
        this.visibilityHandled = false;
        this.noteHidden();
        this.renderer?.pause();
        this.renderer?.trimBackgroundQueue();
        this.chatSource?.setPauseReason('visibility', true);
        this.chatPanelObserver.pause();
        this.standbyController.pause();
        return;
      }

      // Re-entrant guard: both pageshow (non-bfcache) and visibilitychange
      // fire on tab return. The second call wastes CPU doing nothing since
      // the first already performed the full resume sequence.
      if (this.visibilityHandled) return;
      this.visibilityHandled = true;

      // Resume chat panel observer — it was paused when the tab was hidden.
      this.chatPanelObserver.resume();

      // In standby mode (pre-live, waiting for stream), just resume the
      // render loop — no chat source or video state to manage.
      if (this.standbyController.isStandby()) {
        this.chatSource?.setPauseReason('visibility', false);
        this.clearHidden();
        this.standbyController.resume();
        this.renderer?.resume();
        return;
      }

      // When tab returns while video is paused, the renderer won't start its
      // render loop (resume() exits early when isVideoPaused=true). Drain any
      // pending messages to the backlog controller so they are gradually emitted
      // when the video eventually resumes.
      if (this.renderer?.isVideoPaused) {
        const pendingMessages = this.renderer.drainPendingQueue();
        if (pendingMessages && pendingMessages.length > 0 && this.renderer) {
          log.info('runtime.foreground.video-paused-backlog', { count: pendingMessages.length });
          this.ensureBacklogController(this.renderer);
          this.backlogController?.takeRendererPending(pendingMessages);
        }
        this.chatSource?.setPauseReason('visibility', false);
        this.clearHidden();
        return;
      }

      // Capture hidden duration BEFORE clearing so threshold checks work.
      const hiddenDuration = this.getIdleDurationMs(Date.now());

      // Clear idle markers so the health snapshot reflects current state.
      this.clearHidden();

      // ── Three-tier tab return ──────────────────────────────────────
      // Tier 3 (>60s): Full overlay refresh — clear + 20 recent messages.
      // Tier 2 (20–60s): Backlog-only drain — no time-jump (all messages
      //   would be expired), no clear (current messages fade naturally).
      // Tier 1 (≤20s): Time-jump — messages shift by hidden duration for
      //   visual continuity; backlog injection for accumulated messages.
      if (hiddenDuration >= LONG_HIDDEN_FULL_REFRESH_MS) {
        this.performOverlayRefresh(`hidden-${Math.round(hiddenDuration / 1000)}s`);
        return;
      }

      // Tiers 1 & 2: Drain pending queue through backlog controller.
      const pendingMessages = this.renderer?.drainPendingQueue();
      if (pendingMessages && pendingMessages.length > 0 && this.renderer) {
        this.ensureBacklogController(this.renderer);
        this.backlogController?.takeRendererPending(pendingMessages);
      } else {
        this.renderer?.trimBackgroundQueue();
      }

      this.chatSource?.setPauseReason('visibility', false);

      // Replay source: drain accumulated buffer messages through backlog.
      if (this.renderer && this.chatSource?.mode === 'replay') {
        const messages = this.chatSource.drainPendingMessages();
        if (messages.length > 0) {
          this.ensureBacklogController(this.renderer);
          this.backlogController?.startBacklogInjection(messages);
        }
      }

      if (hiddenDuration < SHORT_HIDDEN_TIMEJUMP_MS) {
        // Tier 1: Normal resume with time-jump (pausedAt shift).
        this.renderer?.resume();
      } else {
        // Tier 2: Skip time-jump — paused duration is large enough that
        // all active messages would be expired. Setting pausedAt=null
        // before resume() makes applyPausedDuration() a no-op (0ms shift),
        // and laneAllocator.shiftAll(0) is also harmless. The render loop
        // starts fresh while existing messages fade out naturally.
        this.renderer?.clearPausedDuration();
        this.renderer?.resume();
      }

      // After a hidden period, verify the chat source is still alive.
      // During hidden time the poll loop was paused, so observerAlive may
      // have flipped without the watchdog catching it (watchdog skips
      // hidden tabs). If the chat source died while we were away, trigger
      // a managed restart immediately rather than waiting for the next
      // watchdog tick.
      if (this.state === 'active' && this.chatSource) {
        const chatHealth = this.chatSource.getHealthSnapshot({
          activeTimeoutMs: CHAT_STALL_TIMEOUT_MS,
        });
        if (!chatHealth.observerAlive && !this.standbyController.isStandby()) {
          log.info('runtime.foreground.observer-died');
          this.requestManagedRestart('foreground-return');
          return;
        }
      }

      if (this.getRuntimeHealthSnapshot().shouldRestart) {
        this.requestManagedRestart('foreground-return');
        return;
      }

      // After a hidden period, log renderer and chat state for diagnostics.
      // Helps identify which component is slow to recover on tab return.
      if (this.renderer != null) {
        log.debug('runtime.foreground.renderer-state', {
          activeMessages: this.renderer.getActiveMessageCount(),
          queueLength: this.renderer.getQueueLength(),
          msSinceLastRender: this.renderer.getMsSinceLastRenderActivity(),
          workerAlive: this.renderer.isWorkerAlive(),
          videoPaused: this.renderer.isVideoPaused,
        });
      }
      if (this.chatSource != null) {
        const csHealth = this.chatSource.getHealthSnapshot({
          activeTimeoutMs: CHAT_STALL_TIMEOUT_MS,
        });
        log.debug('runtime.foreground.chat-state', {
          observerAlive: csHealth.observerAlive,
          recentlyActive: csHealth.recentlyActive,
          consecutiveErrors: csHealth.consecutiveErrors,
          isInBackoff: csHealth.isInBackoff,
        });
      }
      const health = this.getRuntimeHealthSnapshot();
      if (health.isRendererStuck) {
        if (this.renderer != null && !this.renderer.isWorkerAlive()) {
          log.warn('runtime.foreground.worker-dead', {
            queueLength: this.renderer.getQueueLength(),
            activeMessageCount: this.renderer.getActiveMessageCount(),
          });
          this.renderer.fallbackToMainThread('worker-dead');
        } else {
          log.info('runtime.foreground.renderer-stuck');
          this.performOverlayRefresh('renderer-stuck-foreground');
        }
        return;
      }
    };

    this.foregroundVisibilityHandler = handleVisibility;

    // Single handler for both visibilitychange and pageshow — handles
    // tab visibility changes and bfcache restores uniformly.
    document.addEventListener('visibilitychange', handleVisibility);
    cleanups.push(() => document.removeEventListener('visibilitychange', handleVisibility));

    // bfcache restore: when the page is restored from the browser cache
    // (event.persisted === true), the previous JS state may be stale —
    // the chat source poll loop could be dead, the renderer paused, etc.
    // Force a full reconcile to re-validate the session.
    const handlePageShow = (e: PageTransitionEvent): void => {
      if (e.persisted) {
        log.info('runtime.bfcache.restored');
        this.requestReconcile('page-change');
      } else {
        // Non-bfcache pageshow: treat same as visibility change
        handleVisibility();
      }
    };
    window.addEventListener('pageshow', handlePageShow);
    cleanups.push(() => window.removeEventListener('pageshow', handlePageShow));

    // Page Lifecycle 'resume': Chrome may freeze hidden tabs to conserve
    // memory. When the tab thaws, 'resume' fires but 'visibilitychange'
    // may not. Treat it the same as a visibility return — validate the
    // session state and resume if needed.
    const handleResume = (): void => {
      if (document.visibilityState === 'visible') {
        log.info('runtime.page.resume');
        handleVisibility();
      }
    };
    document.addEventListener('resume', handleResume);
    cleanups.push(() => document.removeEventListener('resume', handleResume));

    this.foregroundCleanup = () => {
      for (const fn of cleanups) {
        fn();
      }
      this.foregroundVisibilityHandler = null;
      this.foregroundCleanup = null;
    };
  }

  private applyCurrentVisibilityState(): void {
    if (document.visibilityState !== 'visible') {
      this.foregroundVisibilityHandler?.();
    }
  }

  private stopForegroundListeners(): void {
    this.foregroundCleanup?.();
  }

  // ── Video pause/play listeners ────────────────────────────────────────────

  private startVideoPauseListeners(): void {
    const videoPauseable: Pauseable = {
      setPaused: (paused: boolean) => {
        if (paused) {
          this.renderer?.pauseForVideo();
          this.chatSource?.setPauseReason('video', true);
        } else {
          // Drain pending queue through backlog controller instead of trimming.
          const pendingMessages = this.renderer?.drainPendingQueue();
          if (pendingMessages && pendingMessages.length > 0 && this.renderer) {
            this.ensureBacklogController(this.renderer);
            this.backlogController?.takeRendererPending(pendingMessages);
          } else {
            this.renderer?.trimBackgroundQueue();
          }
          this.renderer?.resumeForVideo();
          this.backlogController?.resumePendingDelivery();
          this.chatSource?.setPauseReason('video', false);
        }
      },
    };
    this.videoPauseController.start({
      pauseable: videoPauseable,
      isDisposed: () => this.isDisposedState,
    });
  }

  private stopVideoPauseListeners(): void {
    this.videoPauseController.stop();
  }

  private getVideoElement(): HTMLVideoElement | null {
    const match = findElementMatch<HTMLVideoElement>(VIDEO_SELECTORS);
    return match?.element ?? null;
  }

  private startChatWatchdog(): void {
    // Clear any existing timer before creating a new one — prevents
    // duplicate intervals when called from performOverlayRefresh or
    // during session recovery.
    this.chatWatchdogTimer = clearSafeInterval(this.chatWatchdogTimer);
    this.chatWatchdogTimer = setInterval(() => {
      try {
        // Skip checks while disposed, hidden, or mid-restart
        if (this.isDisposedState || document.visibilityState !== 'visible') {
          return;
        }

        // Skip checks while video is paused — the renderer intentionally
        // stops processing messages, so idle chat is expected.
        const video = this.getVideoElement();
        if (video?.paused) return;

        const health = this.getRuntimeHealthSnapshot();

        // ── Renderer stuck recovery ──
        // When the chat source is healthy but the renderer hasn't placed
        // any messages for RENDERER_STUCK_THRESHOLD_MS despite a non-empty
        // queue, the renderer is stuck.  Attempt an overlay refresh first
        // (lightweight — preserves the chat source).  If it keeps failing,
        // escalate to a full session restart.
        if (health.isRendererStuck) {
          // When the Worker has died (ping/pong timeout), the canvas is
          // already transferred to a dead OffscreenCanvas.  An overlay
          // refresh clears state but can't help — the canvas is
          // unrecoverable.  Trigger a fallback to main-thread rendering.
          if (this.renderer != null && !this.renderer.isWorkerAlive()) {
            log.warn('runtime.worker.dead', {
              queueLength: this.renderer.getQueueLength(),
              activeMessageCount: this.renderer.getActiveMessageCount(),
              msSinceLastRenderActivity: this.renderer.getMsSinceLastRenderActivity(),
            });
            this.renderer.fallbackToMainThread('worker-dead');
            this.consecutiveRefreshFailures = 0;
            return;
          }

          this.consecutiveRefreshFailures++;
          if (this.consecutiveRefreshFailures > MAX_CONSECUTIVE_REFRESHES) {
            log.warn('runtime.renderer.stuck-escalated', {
              refreshAttempts: this.consecutiveRefreshFailures - 1,
            });
            this.consecutiveRefreshFailures = 0;
            this.requestManagedRestart('watchdog');
          } else {
            log.info('runtime.renderer.stuck-detected', {
              attempt: this.consecutiveRefreshFailures,
              max: MAX_CONSECUTIVE_REFRESHES,
            });
            this.performOverlayRefresh('renderer-stuck');
          }
          return;
        }

        // Renderer is healthy — reset the escalation counter.
        this.consecutiveRefreshFailures = 0;

        if (health.shouldRestart) {
          log.info('runtime.health.failed', {
            reason: health.reason,
            state: this.state,
            idleDurationMs: health.idleDurationMs,
            renderable: health.renderable,
            dimensions: health.dimensions,
            chat: health.chat
              ? {
                  observerAlive: health.chat.observerAlive,
                  recentlyActive: health.chat.recentlyActive,
                  consecutiveErrors: health.chat.consecutiveErrors,
                  isInBackoff: health.chat.isInBackoff,
                }
              : null,
            isRendererStuck: health.isRendererStuck,
          });
          this.requestManagedRestart('watchdog');
          return;
        }

        // Propagate connection status to renderer for visual feedback
        const connStatus = this.computeConnectionStatus();
        this.renderer?.setConnectionStatus(connStatus);
        if (connStatus === 'connected' || connStatus === 'standby') {
          this.clearRecoveryWhenHealthy();
        }

        // Track error recovery: when the chat source has errors, flag
        // that the next successful message batch should route through
        // the backlog controller to prevent post-recovery queue flooding.
        const chatHealth = this.chatSource?.getHealthSnapshot();
        if (chatHealth && chatHealth.consecutiveErrors > 0) {
          this._recoveringFromError = true;
        } else if (chatHealth && chatHealth.consecutiveErrors === 0 && this._recoveringFromError) {
          // Errors cleared without a message batch to trigger the guard.
          // Reset here so the flag doesn't persist across multiple healings.
          this._recoveringFromError = false;
        }
      } catch (error: unknown) {
        log.warn('runtime.watchdog.error', { error: String(error) });
      }
    }, CHAT_WATCHDOG_INTERVAL_MS);
  }

  private stopChatWatchdog(): void {
    this.chatWatchdogTimer = clearSafeInterval(this.chatWatchdogTimer);
  }

  private replayLatestMessages(
    renderer: RuntimeRenderer,
    limit = RECENT_MESSAGE_REPLAY_LIMIT
  ): void {
    const latestMessages = this.chatSource?.getLatestMessages(limit) ?? [];
    for (const message of latestMessages) {
      // When the video is paused, skip replay without marking the message
      // id in sessionDedup. Messages will arrive through the normal
      // addMessage → pause-buffer → onResumeFromVideoPause flow when the
      // video eventually resumes. Marking the id here would permanently
      // block re-injection when the renderer is reset during video pause.
      if (renderer.isVideoPaused) continue;
      if (!this.acceptForRenderer(message)) continue;
      renderer.replayMessage(message);
    }
  }

  /** Record admission before handing new work to the renderer. */
  private acceptForRenderer(message: ChatMessage, knownBacklogReplacement = false): boolean {
    if (!message.id) return true;
    if (this.backlogController?.consumeRendererPendingUpdate(message)) return false;
    // Only a replacement for a message already accepted in this session may
    // bypass normal deduplication. The backlog controller can additionally
    // attest that it replaced a still-pending entry with the same ID.
    if (message.actionType === 'replace') {
      if (this.sessionDedup.has(message.id)) return true;
      if (!knownBacklogReplacement) return false;
      this.sessionDedup.mark(message.id);
      return true;
    }
    if (this.sessionDedup.has(message.id)) return false;
    this.sessionDedup.mark(message.id);
    return true;
  }

  /** Discard all state tied to the replay position that was just left. */
  private handleReplaySeek(): void {
    if (this.isDisposedState) return;
    this.discardReplayRestart();
    this.resetReplayPosition();
  }

  private resetReplayPosition(): void {
    this.sessionDedup.clear();
    this._recoveringFromError = false;

    this.backlogController?.destroy();
    this.backlogController = null;

    const renderer = this.renderer;
    if (!renderer) return;
    renderer.onBacklogPauseChange = null;
    renderer.prepareForRefresh();
    renderer.resetAllocator(this.overlay?.getDimensions() ?? null);
    renderer.resetBurstDetector();
  }

  private getDesiredState(): DesiredRuntimeState {
    const settings = this.getSettings();

    return {
      shouldRun: this.isValidPage() && settings.enabled,
      url: this.getCurrentUrl(),
      settings,
    };
  }

  private getSessionSettings(): Readonly<OverlaySettings> {
    return this.settings ?? this.getSettings();
  }

  private getRemainingSettleDelay(): number {
    if (this.lastPageChangeAt === 0) {
      return 0;
    }

    // YouTube SPA navigation mutates the player/chat DOM after the URL changes.
    const elapsed = Date.now() - this.lastPageChangeAt;
    return Math.max(0, NAVIGATION_SETTLE_DELAY_MS - elapsed);
  }

  private scheduleReconcile(delayMs: number): void {
    if (this.state === 'destroyed') {
      return;
    }

    this.clearScheduledReconcile();
    this.scheduledReconcileTimer = setTimeout(() => {
      this.scheduledReconcileTimer = null;
      this.requestReconcile('retry');
    }, delayMs);
  }

  private clearScheduledReconcile(): void {
    this.scheduledReconcileTimer = clearSafeTimeout(this.scheduledReconcileTimer);
  }

  private armChatPreflightRecovery(url: string): void {
    this.stopChatPreflightRecovery();
    const body = document.body;
    if (!body) return;

    let target: Node =
      document.querySelector('ytd-watch-flexy') ?? document.querySelector('#columns') ?? body;
    const containsChatPanel = (mutations: readonly MutationRecord[]): boolean => {
      for (const mutation of mutations) {
        for (let index = 0; index < mutation.addedNodes.length; index++) {
          const node = mutation.addedNodes[index];
          if (!(node instanceof Element)) continue;
          if (node.matches(CHAT_PANEL_SELECTOR) || node.querySelector(CHAT_PANEL_SELECTOR)) {
            return true;
          }
        }
      }
      return false;
    };
    const observe = (observer: MutationObserver, nextTarget: Node): void => {
      observer.disconnect();
      observer.observe(nextTarget, { childList: true, subtree: true });
      target = nextTarget;
    };
    const observer = new MutationObserver((mutations) => {
      if (this.getCurrentUrl() !== url) {
        this.stopChatPreflightRecovery();
        return;
      }
      if (containsChatPanel(mutations)) {
        this.stopChatPreflightRecovery();
        this.chatPreflight.reset();
        this.requestReconcile('retry');
        return;
      }

      // Body observation is only a bootstrap fallback. Rebind to YouTube's
      // stable watch-page subtree as soon as it exists.
      if (target === body) {
        const stableTarget =
          document.querySelector('ytd-watch-flexy') ?? document.querySelector('#columns');
        if (stableTarget) observe(observer, stableTarget);
      }
    });
    observe(observer, target);
    this.chatPreflightObserver = observer;
    this.chatPreflightObserverTimer = setTimeout(() => {
      this.stopChatPreflightRecovery();
    }, CHAT_PREFLIGHT_RECOVERY_GRACE_MS);
  }

  private stopChatPreflightRecovery(): void {
    this.chatPreflightObserver?.disconnect();
    this.chatPreflightObserver = null;
    this.chatPreflightObserverTimer = clearSafeTimeout(this.chatPreflightObserverTimer);
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private disposeActiveSession(preserveRecovery = false): void {
    // Invalidate the session identity before cleanup so delayed callbacks
    // cannot match the retiring session.
    this.clearRestartTimer();
    if (!preserveRecovery) {
      this.clearRecoveryStatus();
      this.stopReplayRestartWatch();
    }
    this.sessionGeneration += 1;
    this.targetUrl = null;
    this.settings = null;
    this.pendingBacklogRestart = null;
    this.restoringBacklog = false;
    this.disposeSession();
    this.abortController = new AbortController();
  }

  private handleStartFailure(url: string, status: Exclude<ChatSourceStartStatus, 'started'>): void {
    // Structural 'unavailable' means the page has no chat renderer at all.
    // This is expected on VOD pages — not a recoverable error.
    // Log at info level and wait for a page-change event to reset state.
    if (status === 'unavailable') {
      if (this.recoveryStatus?.url === url) this.clearRecoveryStatus();
      this.startFailureState = { url, attempts: MAX_START_ATTEMPTS };
      log.info('runtime.chat.start', {
        outcome: 'unavailable',
        reason: 'no-live-chat-renderer',
      });
      return;
    }

    const attempts = this.startFailureState.url === url ? this.startFailureState.attempts + 1 : 1;
    this.startFailureState = { url, attempts };
    log.warn('runtime.chat.start', {
      outcome: 'retry',
      reason: `bootstrap-${status}`,
      attempt: attempts,
      maxAttempts: MAX_START_ATTEMPTS,
    });

    if (attempts < MAX_START_ATTEMPTS) {
      // Exponential backoff: 2 s → 4 s → 8 s
      const delay = START_RETRY_DELAYS_MS[attempts - 1] ?? 8000;
      this.scheduleReconcile(delay);
      return;
    }

    log.warn('runtime.chat.start', {
      outcome: 'retry-exhausted',
      reason: `bootstrap-${status}`,
      attempts: MAX_START_ATTEMPTS,
    });
    if (this.recoveryStatus?.url === url) this.setRecoveryStatus('failed', url);
  }

  private setRecoveryStatus(phase: Exclude<RuntimeRecoveryStatus, null>, url: string): void {
    if (this.getCurrentUrl() !== url || !this.isValidPage() || !this.getSettings().enabled) return;
    if (this.recoveryStatus?.url === url && this.recoveryStatus.phase === phase) return;
    this.recoveryStatus = { url, phase };
    this.onRecoveryStatus?.(phase);
  }

  private clearRecoveryStatus(): void {
    if (this.recoveryStatus === null) return;
    this.recoveryStatus = null;
    this.onRecoveryStatus?.(null);
  }

  private clearRecoveryWhenHealthy(): void {
    if (this.recoveryStatus === null) return;
    if (this.recoveryStatus.url !== this.getCurrentUrl()) return;
    if (this.standbyController.isStandby() || this.computeConnectionStatus() === 'connected') {
      this.clearRecoveryStatus();
    }
  }

  private resetStartFailures(): void {
    this.startFailureState = {
      url: null,
      attempts: 0,
    };
  }

  /**
   * Create the Canvas2D renderer.
   */
  private createRenderer(overlay: Overlay, settings: OverlaySettings): RuntimeRenderer {
    log.info('runtime.renderer.selected', { mode: 'canvas2d' });
    const generation = this.sessionGeneration;
    return new CanvasRenderer(overlay, settings, (status) => {
      if (generation === this.sessionGeneration && this.state !== 'destroyed') {
        this.onTranslationStatus?.(status);
      }
    });
  }
}
