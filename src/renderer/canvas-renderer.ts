// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * CanvasRenderer — Canvas 2D-based renderer.
 *
 * Uses requestAnimationFrame instead of CSS @keyframes animations.
 * Each frame computes positions with Math.floor() to snap to integer pixel
 * coordinates, eliminating the sub-pixel text jitter inherent in CSS
 * transform interpolation.
 *
 * Composes pause and backlog lifetimes with its lane, admission, Worker,
 * image, and translation collaborators.
 *
 * Temporal and horizontal entry effects share one pressure-dependent window.
 * Instance-owned priority/tier cursors carry geometric entry across frames;
 * replay bypasses optional staggering. Collision checks and lane commits use
 * the exact plan subsequently drawn, including future starts and entry offsets.
 */

import type {
  AccessibleChatMessage,
  ChatMessage,
  DropReason,
  BurstLevel,
  OverlayDimensions,
  OverlaySettings,
} from '@app-types';
import type { Overlay } from '@app/overlay';
import { getTranslatableText } from '@chat/message-helpers';
import { getRenderMessageResourceViolation } from '@chat/render-resource-limits';
import { t } from '@i18n/index';
import { PerAuthorRateLimiter } from '@media/author-rate-limiter';
import { ImageFetchManager } from '@media/image-fetch-manager';
import { clearSafeAnimationFrame } from '@piesp/browser-core/async';
import {
  LruMap,
  ResizableByteLimitedCache,
  yieldIfOverBudgetAsync,
} from '@piesp/browser-core/util';
import { BacklogHysteresis } from '@renderer/backlog-hysteresis';
import { ActiveBidiRunPlanCache, resetBidiLayoutCaches } from '@renderer/canvas/bidi-layout';
import {
  applyDevicePixelRatio,
  disconnectObserver,
  setupOffscreenObserver,
  startOffscreenPoll,
  updateCanvasDpr,
} from '@renderer/canvas/canvas-setup';
import {
  commitDrainBatch,
  createDrainBatch,
  DRAIN_MAX_ATTEMPTS,
  DRAIN_WORK_BUDGET_MS,
  type DrainBatch,
  fairDrainStartPriority,
  nextDrainPriority,
  nextHigherPrioritySuccesses,
  recordDrainResult,
  selectDrainCandidates,
} from '@renderer/canvas/drain-batch';
import { addMessageToLaneIndex, fastRandom } from '@renderer/canvas/pipeline-utils';
import {
  type CanvasRenderContext,
  cleanupAndBucketStage,
  compactRemovedMessages,
  drainStage,
  drawStage,
  mirrorVisibleMessages,
} from '@renderer/canvas/render-pipeline';
import {
  drawRoundRect,
  getDisplayText,
  type RegularMessageRenderConfig,
  toSharedContentSegments,
  warmTextBitmapCache,
} from '@renderer/canvas/shared';
import { getSpeedTier } from '@renderer/canvas/speed-tier';
import { resolveRegularMessageColor } from '@renderer/color-utils';
import {
  type CanvasMessage,
  GRADIENT_CACHE_MAX,
  IDLE_GRACE_PERIOD_MS,
  OPACITY_BUCKET_COUNT,
  SPEED_TIER,
} from '@renderer/constants';
import { ANTI_BLOCK_FREE_RATIO } from '@renderer/constants';
import { computeBacklogSpeed } from '@renderer/layout/backlog-speed';
import { BurstDetector } from '@renderer/layout/burst-detector';
import { EntryPacingState } from '@renderer/layout/entry-pacing';
import type { LanePlacement } from '@renderer/layout/lane-allocator';
import { LaneAllocator } from '@renderer/layout/lane-allocator';
import {
  applyReflowMotion,
  previousMotionPlan,
  reconcileMessagePlacements,
  reflowMotionPlan,
} from '@renderer/layout/message-reflow';
import {
  computeMessageMotionPlan,
  type MessageMotionPlan,
  motionPlanFromMessage,
  motionPlansCollide,
  resolveEffectiveMotionMode,
} from '@renderer/layout/message-schedule';
import { releaseCardPlan, releaseCardPlans } from '@renderer/layout/paid-card-plan';
import {
  getRegularRowHeight,
  getRowSlotCount,
  rowsNeedVerticalClearance,
} from '@renderer/layout/row-geometry';
import { getMessagePriority } from '@renderer/message-priority';
import {
  messagePauseAdjustment,
  type PauseInterval,
  RenderPauseState,
} from '@renderer/render-pause-state';
import {
  type ConnectionStatus,
  getBackgroundQueueLimit,
  mergePresentationAccounting,
  type RendererPendingAccounting,
  type RendererPendingMessage,
  type RuntimeRenderer,
} from '@renderer/renderer-contracts';
import {
  computeAgeFadeRate,
  computeInvFadeDuration,
  enqueueWithOverflow,
  estimateTranslatedMessageDimensions,
  estimateMessageDimensions as sharedEstimateDimensions,
} from '@renderer/shared';
import {
  clearTextMeasurementCaches,
  registerTextMeasureCallback,
  getFontString,
  measureTextHeight,
  measureTextWidth,
} from '@renderer/text-measure';
import {
  RenderWorkerManager,
  type WorkerRecoveryMessage,
  type WorkerRecoveryMotion,
} from '@renderer/worker/manager';
import { ChannelLanguageMemory } from '@translation/channel-memory';
import { LanguageDetectorService } from '@translation/language-detector';
import { TranslationService, type TranslationRuntimeStatus } from '@translation/service';
import { DensityIndicator } from '@util/density-indicator';
import { rendererLayout, statusBarLayout } from '@util/design-tokens';
import { forEachSlot, SCREEN_READER_CSS } from '@util/dom';
import { createLogger } from '@util/logging';
import { MessageActivator } from '@util/message-activator';
import { ObservabilityReporter } from '@util/observability';
import { HighFirstPriorityBucketQueue } from '@util/priority-bucket-queue';

const log = createLogger('RendererCanvas');
const ASYNC_DRAIN_WORK_BUDGET_MS = 8;

/** Shared CSS string applied to all canvas elements — ensures consistent sizing and event delegation. */
const CANVAS_CSS =
  'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;text-rendering:optimizeSpeed';

/** Alpha for the connected status dot — subtle when connected. */
const DISCONNECTED_DOT_ALPHA = 0.15;

/** Shared fallback message ID counter for deterministic message ID generation
 *  when the YouTube API does not provide an id (avoids Math.random() which
 *  makes rendering non-deterministic). */
let fallbackMessageIdCounter = 0;

export class CanvasRenderer implements RuntimeRenderer {
  readonly observability: ObservabilityReporter;
  private releaseTextMeasureCallback: (() => void) | null = null;
  onStatusBarClick: (() => void) | null = null;
  private readonly pauseState = new RenderPauseState();
  private readonly backlog = new BacklogHysteresis();
  private readonly overlay: Overlay;
  private settings: OverlaySettings;
  private readonly laneAllocator: LaneAllocator;
  private readonly burstDetector: BurstDetector;
  private readonly authorRateLimiter: PerAuthorRateLimiter;
  private currentLaneDensityFactor = 1.0;
  private replayMode = false;
  private drainLocked = false;
  private lastRenderActivity = performance.now();

  private static readonly LANE_DENSITY_BY_BURST: Record<BurstLevel, number> = {
    normal: 1.0,
    elevated: 1.0,
    high: 0.75,
    extreme: 0.5,
  };

  get isPaused(): boolean {
    return this.pauseState.isPaused;
  }
  get isVideoPaused(): boolean {
    return this.pauseState.isVideoPaused;
  }
  private get isUserPaused(): boolean {
    return this.pauseState.isUserPaused;
  }
  private get isAnimationPaused(): boolean {
    return this.isPaused || this.isVideoPaused || this.isUserPaused;
  }
  private get pausedAt(): number | null {
    return this.pauseState.pausedAt;
  }
  private get backlogPaused(): boolean {
    return this.backlog.paused;
  }
  get onBacklogPauseChange(): ((paused: boolean) => void) | null {
    return this.backlog.onChange;
  }
  set onBacklogPauseChange(callback: ((paused: boolean) => void) | null) {
    this.backlog.onChange = callback;
  }

  private readonly entryPacing = new EntryPacingState();
  private readonly drainCursors = new Map<number, ChatMessage>();
  private drainResumePriority: number | undefined;
  private higherPrioritySuccesses = 0;
  private canvas: HTMLCanvasElement | null = null;
  private statusActionButton: HTMLButtonElement | null = null;
  /** Set to true during destroyResources() — checked after async awaits in drainQueueAsync. */
  private _destroyed = false;
  /** Prevent concurrent Worker recovery attempts from replacing the canvas twice. */
  private fallbackInProgress = false;
  private fallbackSnapshot: Promise<WorkerRecoveryMessage[]> | null = null;
  /** Only a pause already in effect at handoff can have frozen the snapshot early. */
  private fallbackPause: {
    startedAt: number;
    elapsedMs?: number;
    interval?: PauseInterval;
  } | null = null;
  private retiringForRestart = false;
  /** A transferred canvas could not yet be replaced with a usable main-thread canvas. */
  private fallbackRecoveryFailed = false;
  private ctx: CanvasRenderingContext2D | null = null;
  private animFrameId: number | null = null;
  /** Pre-computed 1/fadeDurationMs — corrected in constructor from settings. */
  private invFadeDuration = 0;
  private overlayDimensionsUnsubscribe: (() => void) | null = null;
  private overlayUserPauseUnsubscribe: (() => void) | null = null;
  /** Density indicator for high-chat feedback. */
  private readonly densityIndicator = new DensityIndicator();
  /** Debounce flag for emoji-load-triggered rAF restarts. */
  private needsRerender = false;
  /** Image fetch manager for loading and caching emoji, author photos, and stickers. */
  private imageFetchManager!: ImageFetchManager;

  private readonly activeMessages: CanvasMessage[] = [];
  /** Lane-indexed active messages for O(1) lane-scoped collision checks. */
  private readonly activeMessagesByLane = new Map<number, CanvasMessage[]>();
  /** Reused per candidate so multi-slot occupants are checked only once. */
  private readonly collisionScratch = new Set<CanvasMessage>();
  private readonly pendingQueue = new HighFirstPriorityBucketQueue();
  private backgrounded = false;
  /** Pending messages whose eventual permanent discard contributes to drop metrics. */
  private readonly trackedPendingMessages = new WeakSet<ChatMessage>();
  /** Recovery attribution follows only retained ingress objects until placement. */
  private recoveredPresentationAccounting = new WeakMap<
    ChatMessage,
    NonNullable<WorkerRecoveryMessage['presentationAccounting']>
  >();
  /** Bounded ingress retained while Worker state is being recovered. */
  private readonly fallbackIngressQueue = new HighFirstPriorityBucketQueue<WorkerRecoveryMessage>();

  /** Cached prefers-reduced-motion media query result. */
  private reducedMotionQuery: MediaQueryList | null = null;
  private reducedMotion = false;
  /** Bound listener for reduced-motion changes — stored for resource cleanup. */
  private reducedMotionListener: ((e: MediaQueryListEvent) => void) | null = null;

  /** Last devicePixelRatio seen — used to detect DPR changes. */
  private lastDpr = 0;
  /** When the idle condition is first met, record the timestamp so the loop
   * continues for a grace period before stopping. Prevents start/stop
   * thrashing during sparse chat intervals. */
  private idleSince: number | null = null;
  /**
   * Timestamp (performance.now) when anti-block was first activated in the
   * current consecutive block sequence. Used to force-drainQueue after
   * a maximum duration, preventing indefinite message suppression during
   * sustained lane saturation.
   */
  private antiBlockSinceRef = { value: null as number | null };
  /** Offscreen recovery poll cleanup function. startOffscreenPoll returns a
   *  cleanup callback, not a setInterval handle. */
  private offscreenPollCleanup: (() => void) | null = null;
  /** IntersectionObserver for detecting canvas offscreen state. */
  private offscreenObserver: IntersectionObserver | null = null;
  /** Current connection health status for overlay feedback. */
  private connectionStatus: ConnectionStatus = 'connected';
  /** Visually-hidden live region for connection status announcements. */
  private statusRegion: HTMLDivElement | null = null;
  private translationService: TranslationService;
  private translationStatusUnsubscribe: (() => void) | null = null;
  private messageActivator: MessageActivator;
  private languageDetector: LanguageDetectorService | null = null;
  private channelMemory: ChannelLanguageMemory | null = null;
  private sourceDetectionDone = false;
  private sourceSampleBuffer: string[] = [];
  private sourceDetectionRun: symbol | null = null;
  private sourceDetectionGeneration = 0;
  private static readonly SOURCE_SAMPLE_COUNT = 8;

  /** Max translations to apply per frame to avoid single-frame spikes during chat bursts. */
  private translationBatchSize: number;

  /**
   * Pending translation results collected between frames.
   * Promise callbacks push here; renderFrame() applies up to
   * translationBatchSize per frame, leaving the rest for
   * subsequent frames to avoid frame spikes during chat bursts.
   */
  private pendingTranslations: Array<{ msg: CanvasMessage; text: string | null }> = [];
  /** Read index for incremental pendingTranslations drain (avoids splice allocation). */
  private pendingTranslationReadIdx = 0;
  /** Invalidates in-flight translation callbacks when their configuration changes. */
  private translationConfigurationGeneration = 0;
  private readonly replacementTranslationOwners = new Map<CanvasMessage, AbortController>();
  private readonly workerTranslationOwners = new Map<
    string,
    { message: ChatMessage; controller: AbortController }
  >();

  /**
   * Scratch array for cleanupExpiredMessages — hoisted to avoid per-frame allocation.
   * Reset via .length = 0 at the start of each call.
   */
  private expiredMessagesScratch: CanvasMessage[] = [];

  /**
   * OffscreenCanvas Web Worker for off-main-thread rendering.
   * When active, the worker owns the render loop; the main thread
   * handles message ingress, translation, and image loading only.
   * Falls back to main-thread rendering when unavailable.
   */
  private workerManager!: RenderWorkerManager;

  /**
   * Text bitmap cache: pre-rendered text with outline as offscreen canvas.
   * Key = `${font}|${text}|${color}|${strokeWidth}|${strokeColor}`.
   * On cache hit, drawImage() replaces fillText()+strokeText() in the hot path.
   * Bounded to 200 entries (FIFO eviction with LRU touch on re-insert) to prevent unbounded memory growth
   * in long-running streams.
   */
  private readonly textBitmapCache: ResizableByteLimitedCache<HTMLCanvasElement>;
  private readonly superChatGradientCache = new LruMap<string, CanvasGradient>(GRADIENT_CACHE_MAX);

  /** Cached message dimensions by message ID. Cleared on settings change. */
  private readonly dimensionCache = new Map<string, { width: number; height: number }>();

  /** Max cached dimension entries before LRU eviction. */
  private static readonly DIMENSION_CACHE_MAX = 1000;

  /**
   * Pre-allocated opacity buckets for per-frame reuse, split by speed tier.
   *
   * FAR (back) → MID (middle) → NEAR (front) z-order is enforced by
   * rendering each tier's buckets in sequence. Within each tier, bucket
   * index = Math.round(opacity × 20) yields 21 steps (0.00–1.00).
   */
  private readonly farOpacityBuckets: CanvasMessage[][] = Array.from(
    { length: OPACITY_BUCKET_COUNT },
    () => []
  );
  private readonly midOpacityBuckets: CanvasMessage[][] = Array.from(
    { length: OPACITY_BUCKET_COUNT },
    () => []
  );
  private readonly nearOpacityBuckets: CanvasMessage[][] = Array.from(
    { length: OPACITY_BUCKET_COUNT },
    () => []
  );

  /** Cached opacity config object — rebuilt on settings changes to avoid per-frame allocation. */
  private cachedOpacityConfig!: {
    baseOpacity: number;
    fadeDurationMs: number;
    invFadeDuration: number;
    backlogOpacityMultiplier: number;
    depthLayersEnabled: boolean;
    depthFarOpacityMul: number;
    ageFadeRate: number;
  };

  /** Pre-bound getFont to avoid per-call arrow function allocation. */
  private readonly boundGetFont = (fs: number): string => this.getFont(fs);
  /** Pre-bound measureTextWidth to avoid per-call arrow function allocation. */
  private readonly boundMeasureTextWidth = (
    text: string,
    direction: CanvasDirection = 'ltr'
  ): number => measureTextWidth(text, this.boundGetFont(this.settings.fontSize), direction);
  private readonly activeBidiPlans = new ActiveBidiRunPlanCache();
  private readonly regularRenderConfig: RegularMessageRenderConfig = {
    showAuthor: true,
    fontSize: 1,
    fontWeight: 'bold',
    fontFamily: '',
    color: '',
    outlineWidthPx: 0,
    outlineOpacity: 0,
    backgroundColor: '#00000000',
    messageWidth: 0,
    messageHeight: 0,
    mode: 'scroll',
  };
  /** Capacity failures are retried only after a geometry revision. */
  private capacityDeferred = new WeakSet<ChatMessage>();
  private renderContext: CanvasRenderContext | null = null;
  private readonly boundIsAntiBlockActive = (): boolean => this.isAntiBlockActive();
  private readonly boundDrainQueue = (now: number): void => this.drainQueue(now);
  private readonly boundUpdateLiveRegion = (messages: AccessibleChatMessage[]): void =>
    this.overlay.updateLiveRegion(messages);

  /** Pre-computed exponential distribution table for stagger delay (256 entries).
   *  Each entry = -ln(1 - (i+0.5)/256), yielding a positive exponential sample.
   *  Indexed by floor(fastRandom() * 256) — avoids per-message Math.log calls. */
  private static readonly STAGGER_EXP_TABLE: Float64Array = (() => {
    const t = new Float64Array(256);
    for (let i = 0; i < 256; i++) {
      t[i] = -Math.log(1 - (i + 0.5) / 256);
    }
    return t;
  })();

  /**
   * H2: Tracks whether the status bar has been rendered at least once
   * since the last status change. When transitioning from idle with a
   * non-connected status, one extra frame is allowed to render the
   * status bar before stopping the render loop.
   */
  private hasRenderedStatusBar = false;

  /** Last timestamp when updateLiveRegion was called, for throttling. */
  private lastLiveRegionUpdateRef = { value: 0 };
  private presentationFrameId = 0;

  constructor(
    overlay: Overlay,
    settings: OverlaySettings,
    onTranslationStatus?: (status: TranslationRuntimeStatus) => void
  ) {
    this.overlay = overlay;
    this.settings = settings;
    this.textBitmapCache = new ResizableByteLimitedCache<HTMLCanvasElement>(
      settings.textCacheMb * 1_000_000,
      (canvas) => canvas.width * canvas.height * 4
    );
    this.observability = new ObservabilityReporter(settings.showDebugOverlay);
    this.laneAllocator = new LaneAllocator({
      safeTop: settings.safeTop,
      safeBottom: settings.safeBottom,
      fontSize: settings.fontSize,
      fontWeight: settings.fontWeight,
      fontFamily: settings.fontFamily,
      laneSpacing: settings.laneSpacing,
      outlineWidthPx: settings.outline.enabled ? settings.outline.widthPx : 0,
      headwayGapRatio: settings.headwayGapRatio,
      exitPaddingPx: settings.exitPaddingPx,
      scrollDurationMaxMs: settings.scrollDurationMaxMs,
      laneDensityFactor: 1.0,
    });
    this.laneAllocator.reset(overlay.getDimensions());
    this.burstDetector = new BurstDetector({
      updateBurstLevel: (level) => {
        this.observability.updateBurstLevel(level);
        // Both loops can idle with only capacity-deferred messages. No further
        // frame or Worker stats report is guaranteed after the grid changes.
        if (
          this._destroyed ||
          this.retiringForRestart ||
          this.fallbackInProgress ||
          this.getLaneDensityFactor() === this.currentLaneDensityFactor
        )
          return;
        if (this.workerManager.isActive) {
          if (this.workerManager.queueDepth > 0 && this.workerManager.activeMessageCount === 0) {
            this.applyLaneDensityIfChanged();
          }
        } else if (this.pendingQueue.size > 0) {
          this.startRenderLoop();
        }
      },
    });
    this.burstDetector.updateThresholds({
      burstSampleWindow: settings.burstSampleWindow,
      burstElevatedThreshold: settings.burstElevatedThreshold,
      burstHighThreshold: settings.burstHighThreshold,
      burstExtremeThreshold: settings.burstExtremeThreshold,
    });
    this.burstDetector.start();
    this.authorRateLimiter = new PerAuthorRateLimiter(() => this.burstDetector.getLevel());
    this.authorRateLimiter.updateConfig({ preset: settings.authorRateLimit });
    this.invFadeDuration = computeInvFadeDuration(settings.fadeDurationMs);
    this.translationBatchSize = settings.translationBatchSize;
    this.translationService = new TranslationService();
    if (onTranslationStatus) {
      this.translationStatusUnsubscribe =
        this.translationService.subscribeStatus(onTranslationStatus);
    }
    if (settings.translationEnabled) {
      this.initializeSourceDetectionPipeline();
    }

    // Check channel memory for cached language
    const channelKey = ChannelLanguageMemory.resolveKey(location.href, document);
    const cachedSource = channelKey ? this.channelMemory?.get(channelKey) : undefined;

    void this.translationService
      .configure({
        enabled: settings.translationEnabled,
        service: settings.translationService,
        source: cachedSource ?? settings.translationSource,
        target: settings.translationTarget,
      })
      .catch((err: unknown) => {
        log.debug('renderer.translation.configure-failed', {
          error: String(err),
        });
      });
    this.messageActivator = new MessageActivator(
      this.translationService,
      {
        topBottomDurationMs: settings.topBottomDurationMs,
        depthLayersEnabled: settings.depthLayersEnabled,
      },
      (message) => this.cancelReplacementTranslation(message)
    );

    const container = overlay.getContainer();
    const canvas = document.createElement('canvas');
    canvas.style.cssText = CANVAS_CSS;
    canvas.setAttribute('aria-hidden', 'true');
    if (container) container.appendChild(canvas);
    this.canvas = canvas;

    // Wire density indicator into the overlay container
    if (container) {
      this.densityIndicator.create(container);
    }

    // ── Phase 1: setup that does NOT depend on canvas context ──────
    //
    // IntersectionObserver for offscreen detection. When the canvas is
    // hidden behind a modal/backdrop, pause the renderer. A recovery poll
    // guards against missed intersection entries on modal dismiss.
    this.setupOffscreenObserver(canvas);

    // Visually-hidden live region for connection status announcements
    const statusRegion = document.createElement('div');
    statusRegion.setAttribute('aria-live', 'polite');
    statusRegion.setAttribute('role', 'status');
    statusRegion.style.cssText = SCREEN_READER_CSS;
    if (container) container.appendChild(statusRegion);
    this.statusRegion = statusRegion;

    if (container) {
      const colors = statusBarLayout.colors.disconnected;
      const statusActionButton = document.createElement('button');
      statusActionButton.id = 'yt-chat-overlay-status-action';
      statusActionButton.type = 'button';
      statusActionButton.style.cssText =
        `position:absolute;left:50%;bottom:${statusBarLayout.bottomOffset}px;` +
        'transform:translateX(-50%);display:none;align-items:center;pointer-events:auto;' +
        `z-index:1;cursor:pointer;border:0;border-radius:${statusBarLayout.pillRadius}px;` +
        `padding:${statusBarLayout.paddingY}px ${statusBarLayout.paddingX}px;` +
        `background:${colors.bg};color:${colors.text};` +
        `font-size:${statusBarLayout.fontSize}px;line-height:1.5`;
      // Keep the configurable family inside one CSS property even if a caller
      // bypasses settings normalization.
      statusActionButton.style.fontFamily = this.settings.fontFamily;
      statusActionButton.addEventListener('click', () => {
        if (this.connectionStatus === 'disconnected') this.onStatusBarClick?.();
      });
      container.appendChild(statusActionButton);
      this.statusActionButton = statusActionButton;
    }

    // This renderer retires ImageFetchManager through destroyResources(),
    // called by its destroy() path.

    // Initialize ImageFetchManager BEFORE RenderWorkerManager so the worker
    // receives a valid reference instead of undefined.
    this.imageFetchManager = new ImageFetchManager();

    // ── Phase 2: attempt OffscreenCanvas worker ────────────────────
    //
    // transferControlToOffscreen() requires the canvas to NOT have a
    // rendering context yet (HTML spec §4.12.5).  We must NOT call
    // getContext('2d') before this point, otherwise the transfer always
    // throws InvalidStateError and the renderer silently falls back to
    // the main thread every time.
    this.workerManager = new RenderWorkerManager({
      settings: this.settings,
      observability: this.observability,
      estimateDimensions: (msg) => this.estimateDimensions(msg),
      estimateTranslatedDimensions: (msg, translatedText) =>
        this.estimateTranslatedDimensions(msg, translatedText),
      getMessagePriority: CanvasRenderer.getMessagePriority,
      getEffectiveSpeedPxPerSec: () => this.getEffectiveSpeedPxPerSec(),
      onMessageDispatched: (message, id) => this.prefetchAndTranslateForWorker(message, id),
      onMessageReleased: (message, id) => this.cancelWorkerTranslation(id, message),
      onStats: (stats) => {
        // The main-thread rAF intentionally idles while the Worker owns the
        // canvas. Reconcile timer-driven burst changes and UI density here.
        this.applyLaneDensityIfChanged();
        this.densityIndicator.update(stats.activeMessages, this.settings.maxConcurrentMessages);
      },
    });
    this.workerManager.setFatalErrorCallback((reason) => this.fallbackToMainThread(reason));
    const workerInit = this.workerManager.init(canvas, settings, overlay);
    const useWorker = workerInit.started;
    this.observability.setFrameTimingAvailable(!useWorker);

    if (!useWorker && workerInit.canvasTransferred && !this.replaceCanvas()) {
      log.warn('renderer.canvas.transfer-recovery-failed', {
        reason: 'could-not-replace-transferred-canvas',
      });
    }

    // Wire the Worker's live-region text snippets to the overlay's
    // aria-live region so screen readers can access chat content when
    // rendering via the Worker path.
    if (useWorker) {
      this.workerManager.setLiveRegionCallback((snippets) => overlay.updateLiveRegion(snippets));
    }

    // ── Phase 3: main-thread fallback setup (only when Worker failed) ──

    const dims = overlay.getDimensions();
    if (!useWorker) {
      const fallbackCanvas = this.canvas;
      if (!workerInit.canvasTransferred && fallbackCanvas) {
        this.ctx = fallbackCanvas.getContext('2d', { desynchronized: true });
      }
      if (!this.ctx || !fallbackCanvas) {
        log.warn('renderer.canvas.get-context-failed', {
          reason: 'no-2d-context',
        });
      } else if (!fallbackCanvas.isConnected) {
        log.warn('renderer.canvas.not-connected', {
          reason: 'not-in-dom',
        });
      }

      // C1: Listen for Canvas 2D context restoration to recover from GPU
      // crashes / driver resets.  Without this, a context loss permanently
      // disables the renderer until page reload.
      //
      // Note: This codebase uses Canvas2D + OffscreenCanvas Worker only —
      // there is no WebGL2 renderer implementation.  If a WebGL2 renderer
      // is added in the future, it must also listen for
      // webglcontextlost/webglcontextrestored with resource re-initialization
      // (shader recompilation, buffer re-upload, texture restore).
      if (!workerInit.canvasTransferred && fallbackCanvas) {
        fallbackCanvas.addEventListener('contextlost', (e: Event) => {
          e.preventDefault();
          this.ctx = null;
          log.warn('renderer.canvas.context-lost', {
            reason: 'initial-create',
          });
        });
        fallbackCanvas.addEventListener('contextrestored', () => this.handleContextRestored());

        this.applyDevicePixelRatio(dims);
      }
    }

    this.overlayDimensionsUnsubscribe = overlay.onDimensionsChanged((d) => {
      // Paid-card width bounds depend on the current viewport width.
      // Queued messages must be remeasured after every resize.
      this.dimensionCache.clear();
      this.capacityDeferred = new WeakSet();
      if (d && this.canvas) {
        clearTextMeasurementCaches();
        this.applyDevicePixelRatio(d);
        for (const message of this.activeMessages) {
          this.applyMessageGeometry(
            message,
            this.estimateTranslatedDimensions(message.message, message.translatedText ?? null)
          );
        }
        this.laneAllocator.reset(d);
        this.reflowActiveMessages(d);
      }
      if (!this.workerManager.isActive) this.startRenderLoop();
    });

    // Forward user-pause toggle to both main-thread and worker renderers
    this.overlayUserPauseUnsubscribe = overlay.onUserPauseChanged((paused) => {
      this.setUserPaused(paused);
      if (this.workerManager.isActive) {
        this.workerManager.setUserPaused(paused);
      }
    });

    this.startRenderLoop();
    this.imageFetchManager.updateConfig(settings, this.workerManager.workerRef);
    this.imageFetchManager.setOnImageReady(() => {
      if (!this.isAnimationPaused && !this.needsRerender) {
        if (this.animFrameId !== null) {
          this.animFrameId = clearSafeAnimationFrame(this.animFrameId);
        }
        this.needsRerender = true;
        this.startRenderLoop();
      }
    });
    this.buildOpacityConfig();
    // Initialize prefers-reduced-motion query
    this.reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.reducedMotion = this.reducedMotionQuery.matches;
    this.reducedMotionListener = (e: MediaQueryListEvent) => {
      this.reducedMotion = e.matches;
      this.capacityDeferred = new WeakSet();
      this.dimensionCache.clear();
      if (!this.workerManager.isActive) {
        const dimensions = this.overlay.getDimensions();
        if (dimensions) {
          for (const message of this.activeMessages)
            this.applyMessageGeometry(
              message,
              this.estimateTranslatedDimensions(message.message, message.translatedText ?? null)
            );
          this.laneAllocator.reset(dimensions);
          this.reflowActiveMessages(dimensions, 'policy');
          this.startRenderLoop();
        }
      }
      // Relay OS preference change to the Worker (workers lack matchMedia).
      if (this.workerManager.isActive) {
        this.workerManager.sendReducedMotion(e.matches as boolean);
      }
    };
    this.reducedMotionQuery.addEventListener('change', this.reducedMotionListener);

    // Register only after construction succeeds; a partially built renderer
    // cannot own the main-realm measurement observer.
    this.releaseTextMeasureCallback = registerTextMeasureCallback((ms) =>
      this.observability.recordTextMeasure(ms)
    );

    log.info('renderer.created', {
      mode: 'canvas2d',
    });
  }

  /** Reflow visible messages and restore lane reservations after a resize. */
  private reflowActiveMessages(
    dimensions: OverlayDimensions,
    reason: 'geometry' | 'policy' = 'geometry'
  ): void {
    const laneCount = this.laneAllocator.getLaneCount();
    const laneHeight = this.laneAllocator.getLaneHeight();
    if (laneCount <= 0 || laneHeight <= 0) {
      this.laneAllocator.reset(dimensions, this.pausedAt ?? performance.now());
      this.activeMessagesByLane.clear();
      this.entryPacing.clear();
      for (const message of this.activeMessages) {
        message.reflowHidden = true;
        message.slotCount = 0;
        message.laneArrayIndices.length = 0;
      }
      return;
    }
    // A preference/geometry change during a pause uses the frozen animation clock.
    const now = this.pausedAt ?? performance.now();
    const mode = this.effectiveMotionMode;
    const expiredAtReflow: CanvasMessage[] = [];
    const candidates = this.activeMessages.flatMap((message) => {
      const previous = previousMotionPlan(
        message,
        mode,
        dimensions.width,
        this.settings.exitPaddingPx
      );
      if (previous.endTime <= now) {
        this.activeBidiPlans.delete(message.message.id);
        expiredAtReflow.push(message);
        return [];
      }
      const next = computeMessageMotionPlan({
        mode,
        now,
        batchIndex: 0,
        previousStaggerDelayMs: 0,
        queueDepth: 0,
        staggerSample: 0,
        maxStaggerDelayMs: 0,
        mediumStaggerDelayMs: 0,
        placementWaitMs: 0,
        screenWidth: dimensions.width,
        messageWidth: message.width,
        velocityPxPerSec: this.getSpeedForTier(message.speedTier),
        scrollDurationMinMs: this.settings.scrollDurationMinMs,
        scrollDurationMaxMs: this.settings.scrollDurationMaxMs,
        exitPaddingPx: this.settings.exitPaddingPx,
        topBottomDurationMs: this.settings.topBottomDurationMs,
        durationMultiplier:
          message.message.authorType === 'moderator' || message.message.authorType === 'owner'
            ? this.settings.modOwnerDurationMultiplier
            : 1,
      });
      return [
        {
          message,
          laneIndex: message.laneIndex,
          preferredY: message.y,
          height: message.height,
          motion: reflowMotionPlan(previous, next, now, this.settings.exitPaddingPx, reason),
        },
      ];
    });
    const reconciled = reconcileMessagePlacements(candidates, {
      laneCount,
      laneHeight,
      laneSpacing: this.settings.laneSpacing,
      viewportHeight: dimensions.height,
      safeTop: this.settings.safeTop,
      safeBottom: this.settings.safeBottom,
      mode: this.settings.danmakuMode,
      headwayGapRatio: this.settings.headwayGapRatio,
      now,
    });
    this.laneAllocator.reset(dimensions, now);
    this.activeMessagesByLane.clear();
    this.activeMessages.length = 0;
    this.entryPacing.clear();
    for (const placement of reconciled.placements) {
      const message = placement.message;
      delete message.reflowHidden;
      applyReflowMotion(message, placement.motion, now);
      message.motion = placement.motion;
      this.entryPacing.commit(
        CanvasRenderer.getMessagePriority(message.message),
        message.speedTier,
        now,
        this.replayMode,
        placement.motion
      );
      message.laneIndex = placement.laneIndex;
      message.slotCount = placement.slotCount;
      message.y = placement.y;
      message.laneArrayIndices.length = 0;
      this.activeMessages.push(message);
      addMessageToLaneIndex(this.activeMessagesByLane, message, placement.slotCount);
      this.laneAllocator.commitPlacement(
        {
          laneIndex: placement.laneIndex,
          slotCount: placement.slotCount,
          waitMs: 0,
          laneY: placement.y,
          verticalOffset: 0,
        },
        placement.motion.startTime,
        placement.motion.durationMs,
        placement.motion.isScrolling ? message.width : undefined,
        placement.motion.isScrolling ? dimensions.width : undefined,
        message.speedTier,
        placement.motion.horizontalStaggerPx
      );
    }
    for (const dropped of reconciled.dropped) {
      // Keep the committed clock alive while no legal safe-zone lane fits.
      dropped.message.reflowHidden = true;
      dropped.message.slotCount = 0;
      dropped.message.laneArrayIndices.length = 0;
      this.activeMessages.push(dropped.message);
    }
    for (const message of expiredAtReflow) {
      message.reflowHidden = true;
      message.slotCount = 0;
      message.laneArrayIndices.length = 0;
      this.activeMessages.push(message);
    }
  }

  private get effectiveMotionMode(): OverlaySettings['danmakuMode'] {
    return resolveEffectiveMotionMode(
      this.settings.danmakuMode,
      this.reducedMotion,
      this.settings.ignoreReducedMotion
    );
  }

  /** Effective reduced-motion: OS preference AND-ed with user override. */
  private get isReducedMotionActive(): boolean {
    return this.reducedMotion && !this.settings.ignoreReducedMotion;
  }

  /** Total number of lanes in the allocator. */
  get laneCount(): number {
    return this.laneAllocator.getLaneCount();
  }

  /** Get current lane utilization ratio (0–1): occupied lanes / total lanes. */
  getLaneUtilization(): number {
    return this.workerManager.isActive
      ? this.workerManager.laneUtilization
      : this.laneAllocator.getUtilization();
  }

  /** Update standby status via ConnectionStatus — backward compat. */
  setStandbyStatus(standby: boolean): void {
    this.setConnectionStatus(standby ? 'standby' : 'connected');
  }

  /** Inform the renderer of the current connection health status. */
  setConnectionStatus(status: ConnectionStatus): void {
    if (status !== this.connectionStatus) {
      // H2: Reset status bar render flag so the idle-detection logic
      // allows one extra frame to render the new status bar before
      // potentially stopping the render loop.
      this.hasRenderedStatusBar = false;
    }
    this.connectionStatus = status;
    // Update the screen-reader live region so status changes are announced
    // even when the canvas-rendered pill is clipped or offscreen.
    if (this.statusRegion) {
      this.statusRegion.textContent = this.getStatusMessage(status);
    }
    // Keep the full-size canvas non-interactive. Only the dedicated status
    // action button should receive pointer events while disconnected.
    if (this.canvas) {
      this.canvas.style.pointerEvents = 'none';
    }
    if (this.statusActionButton) {
      const isDisconnected = status === 'disconnected';
      const statusMessage = this.getStatusMessage(status);
      this.statusActionButton.style.display = isDisconnected ? 'flex' : 'none';
      this.statusActionButton.textContent = statusMessage;
      this.statusActionButton.setAttribute('aria-label', statusMessage);
    }
    // Ensure render loop runs when status needs to be displayed (all non-CONNECTED states)
    if (status !== 'connected' && this.animFrameId === null) {
      this.startRenderLoop();
    }
  }

  /** Set replay mode and propagate to the worker. */
  setReplayMode(enabled: boolean): void {
    this.replayMode = enabled;
    this.workerManager.sendReplayModeToWorker(enabled);
  }

  getQueueLength(): number {
    return this.pendingQueue.size + this.fallbackIngressQueue.size + this.workerManager.queueDepth;
  }

  getActiveMessageCount(): number {
    return this.activeMessages.length + this.workerManager.activeMessageCount;
  }

  isWorkerAlive(): boolean {
    if (this.fallbackInProgress || this.fallbackRecoveryFailed) return false;
    return this.workerManager.isActive ? this.workerManager.isAlive() : true;
  }

  /** Override to relay lane density changes to the Worker renderer. */
  private applyLaneDensityIfChanged(): boolean {
    const changed = this.applySharedLaneDensityIfChanged();
    if (changed && this.workerManager.isActive) {
      this.workerManager.sendLaneDensity(this.currentLaneDensityFactor);
    } else if (changed) {
      this.capacityDeferred = new WeakSet();
      const dimensions = this.overlay.getDimensions();
      if (dimensions) this.reflowActiveMessages(dimensions);
    }
    return changed;
  }

  // ── Message ingress ──────────────────────────────────────────────────

  addMessage(message: ChatMessage): void {
    this.ingestRendererMessage(message);
  }

  /** Restore queue ownership without applying the original ingress gates again. */
  requeueAdmittedMessage(message: ChatMessage, accounting: RendererPendingAccounting): void {
    this.ingestRendererMessage(message, accounting);
  }

  private ingestRendererMessage(
    message: ChatMessage,
    previousAccounting?: RendererPendingAccounting
  ): void {
    if (this.retiringForRestart) return;
    const resourceViolation = getRenderMessageResourceViolation(message);
    if (resourceViolation) {
      log.debug('renderer.message-skip', {
        reason: 'resource-limit',
        field: resourceViolation.field,
      });
      return;
    }
    const presentationAccounting = previousAccounting?.presentationAccounting;
    if (message.actionType === 'replace' && message.id) {
      if (this.pauseState.replaceBufferedMessage(message)) {
        if (this.fallbackInProgress || this.fallbackRecoveryFailed || this.workerManager.isActive) {
          this.lastRenderActivity = performance.now();
        } else if (!previousAccounting) {
          this.isMessageAllowed(message);
        }
        return;
      }
      if (this.fallbackInProgress || this.fallbackRecoveryFailed) {
        this.enqueueFallbackIngress(message, false, presentationAccounting);
        this.lastRenderActivity = performance.now();
        return;
      }
      if (this.workerManager.isActive) {
        this.workerManager.sendToWorker(message, message.id, false, presentationAccounting);
        this.lastRenderActivity = performance.now();
        return;
      }
      if (this.replaceMainThreadMessage(message, presentationAccounting)) return;
    }

    if (previousAccounting === undefined && !this.isMessageAllowed(message)) return;
    const trackDrops = previousAccounting?.trackDrops ?? true;

    if (this.fallbackInProgress || this.fallbackRecoveryFailed) {
      this.enqueueFallbackIngress(message, trackDrops, presentationAccounting);
      this.lastRenderActivity = performance.now();
      return;
    }

    // When the Worker owns the OffscreenCanvas, forward the message
    // directly and skip main-thread queue/lane management entirely.
    // The Worker has its own complete render pipeline: pending queue,
    // lane heap, collision detection, anti-block logic, and draw.
    if (this.workerManager.isActive) {
      // Keep burst-driven lane density synchronized without keeping a second
      // main-thread animation loop alive solely for Worker coordination.
      this.applyLaneDensityIfChanged();
      const msgId = message.id ?? `${message.timestamp}-${++fallbackMessageIdCounter}`;
      this.workerManager.sendToWorker(message, msgId, trackDrops, presentationAccounting);
      this.lastRenderActivity = performance.now();

      return;
    }

    // ── Main-thread fallback path ──────────────────────────────────
    //
    // Enqueue through main-thread pendingQueue so lane allocation and
    // collision detection run during renderFrame.  The placed message
    // is drawn by the main-thread canvas pipeline.
    this.enqueueMessage(message, trackDrops, presentationAccounting);
  }

  /** Upsert a same-ID replacement already owned by the main-thread renderer. */
  private replaceMainThreadMessage(
    message: ChatMessage,
    previousPresentation?: RendererPendingAccounting['presentationAccounting']
  ): boolean {
    const id = message.id;
    if (!id) return false;

    const pending = this.pendingQueue.toArray().find((entry) => entry.id === id);
    if (pending) {
      const presentationAccounting = mergePresentationAccounting(
        this.recoveredPresentationAccounting.get(pending),
        previousPresentation
      );
      this.dimensionCache.delete(id);
      // An edit preserves queue order and presentation credit without a new admission.
      this.enqueueMessage(message, false, presentationAccounting, pending);
      return true;
    }

    const active = this.activeMessages.find((entry) => entry.message.id === id);
    if (!active) return false;

    this.dimensionCache.delete(id);
    this.imageFetchManager.prefetchImages(message);
    this.collectSourceLanguageSample(message);
    this.pendingTranslations = this.pendingTranslations
      .slice(this.pendingTranslationReadIdx)
      .filter((entry) => entry.msg !== active);
    this.pendingTranslationReadIdx = 0;

    this.messageActivator.cancelTranslation(active);
    this.cancelReplacementTranslation(active);
    releaseCardPlan(active);
    this.activeBidiPlans.delete(id);
    active.message = message;
    active.renderMessage = message;
    if (previousPresentation === 'reported') active.wasPresented = true;
    if (active.wasPresented) {
      active.hasUndrawnPayload = true;
      delete active.presentationAccountingUnknown;
    } else if (previousPresentation === 'unknown') {
      active.presentationAccountingUnknown = true;
    }
    active.ghostText = getDisplayText(message.content);
    active.translatedText = null;
    delete active.translatedRenderMessage;
    delete active.translationHeight;

    delete active.desaturatedUserColor;

    const geometry = this.estimateTranslatedDimensions(message, null);
    const geometryChanged = this.applyMessageGeometry(active, geometry);
    this.requestReplacementTranslation(active, message);
    if (geometryChanged) {
      const dimensions = this.overlay.getDimensions();
      if (dimensions) {
        this.laneAllocator.reset(dimensions);
        this.reflowActiveMessages(dimensions);
      }
    }
    this.lastRenderActivity = performance.now();
    this.resumeRenderLoop();
    return true;
  }

  /** Translate an active replacement while rejecting stale same-ID results. */
  private requestReplacementTranslation(active: CanvasMessage, message: ChatMessage): void {
    const translatableText = getTranslatableText(message);
    if (!this.translationService.isEnabled || !translatableText) return;
    const owner = new AbortController();
    this.replacementTranslationOwners.set(active, owner);
    const generation = this.translationConfigurationGeneration;
    this.translationService
      .translate(translatableText, {
        signal: owner.signal,
        priority: message.kind === 'superchat' ? 2 : message.kind === 'membership' ? 1 : 0,
      })
      .then((translated) => {
        if (!owner.signal.aborted && active.message === message) {
          this.queueTranslationResult(active, translated, generation);
        }
      })
      .catch(() => {
        // Silently ignore individual translation failures.
      })
      .finally(() => {
        if (this.replacementTranslationOwners.get(active) === owner) {
          this.replacementTranslationOwners.delete(active);
        }
      });
  }

  private cancelReplacementTranslation(active: CanvasMessage): void {
    this.replacementTranslationOwners.get(active)?.abort();
    this.replacementTranslationOwners.delete(active);
  }

  private cancelWorkerTranslation(id: string, message: ChatMessage): void {
    const owner = this.workerTranslationOwners.get(id);
    if (owner?.message !== message) return;
    this.workerTranslationOwners.delete(id);
    owner.controller.abort();
  }

  private cancelAllTranslationOwners(): void {
    this.messageActivator.cancelAllTranslations();
    for (const owner of this.replacementTranslationOwners.values()) owner.abort();
    this.replacementTranslationOwners.clear();
    for (const owner of this.workerTranslationOwners.values()) owner.controller.abort();
    this.workerTranslationOwners.clear();
  }

  /**
   * Replay a previously received message without observability tracking.
   * Used by replayLatestMessages so replayed messages don't inflate
   * drop-rate denominators or trigger burst detection / rate limiting.
   */
  replayMessage(message: ChatMessage): void {
    if (this.isVideoPaused) return;
    if (this.fallbackInProgress || this.fallbackRecoveryFailed) {
      this.enqueueFallbackIngress(message, false);
      return;
    }
    if (this.workerManager.isActive) {
      const msgId = message.id ?? `${message.timestamp}-${++fallbackMessageIdCounter}`;
      this.workerManager.sendToWorker(message, msgId, false);
      return;
    }
    this.enqueueMessage(message, false);
  }

  /**
   * H1: Replay messages that arrived during video pause.
   * Called by resumeForVideo() after the pause owner clears the video flag.
   * Enqueues buffered messages into the pending queue for rendering.
   */
  private flushVideoMessages(messages: ChatMessage[]): void {
    if (this.fallbackInProgress || this.fallbackRecoveryFailed) {
      for (const message of messages) this.enqueueFallbackIngress(message, false);
      return;
    }
    if (this.workerManager.isActive) this.applyLaneDensityIfChanged();
    for (const message of messages) {
      if (this.workerManager.isActive) {
        const msgId = message.id ?? `${message.timestamp}-${++fallbackMessageIdCounter}`;
        this.workerManager.sendToWorker(message, msgId, false);
      } else {
        this.enqueueMessage(message, false);
      }
    }
  }

  private enqueueMessage(
    message: ChatMessage,
    trackDrops: boolean,
    presentationAccounting?: WorkerRecoveryMessage['presentationAccounting'],
    replacing?: ChatMessage
  ): void {
    const priority = CanvasRenderer.getMessagePriority(message);

    if (replacing) {
      if (
        !this.pendingQueue.replace(
          replacing,
          message,
          CanvasRenderer.getMessagePriority(replacing),
          priority
        )
      ) {
        return;
      }
      this.trackedPendingMessages.delete(replacing);
      this.capacityDeferred.delete(replacing);
      this.recoveredPresentationAccounting.delete(replacing);
    } else if (this.backgrounded) {
      this.pendingQueue.enqueue(message, priority);
    } else {
      const result = enqueueWithOverflow(
        this.pendingQueue,
        message,
        priority,
        (reason, discarded) => {
          const discardedWasTracked =
            reason === 'queue_priority' ? trackDrops : this.trackedPendingMessages.has(discarded);
          if (discardedWasTracked) this.observability.onMessageDropped(reason);
          if (reason === 'queue_replaced') this.trackedPendingMessages.delete(discarded);
        },
        this.settings.queueMaxSize
      );
      if (result === 'dropped') return;
    }
    if (presentationAccounting)
      this.recoveredPresentationAccounting.set(message, presentationAccounting);
    if (trackDrops) this.trackedPendingMessages.add(message);
    else this.trackedPendingMessages.delete(message);
    if (this.backgrounded && !this.trimBackgroundQueue(message)) return;
    this.imageFetchManager.prefetchImages(message);

    this.updateBacklogPause();

    // A nonempty queue can idle when every row is deferred. A newly
    // admitted row may fit the current grid without a resize or density change.
    if ((this.animFrameId === null || this.pendingQueue.size === 1) && !this.isAnimationPaused) {
      if (this.animFrameId !== null) {
        this.animFrameId = clearSafeAnimationFrame(this.animFrameId);
      }
      this.startRenderLoop();
    }
  }

  /** A later edit changes the payload without restarting a validated placement. */
  private static inheritPlacement(
    entry: WorkerRecoveryMessage,
    previous: WorkerRecoveryMessage
  ): WorkerRecoveryMessage {
    const motion = previous.activeMotion;
    const accounting = mergePresentationAccounting(
      motion?.wasPresented ? 'reported' : previous.presentationAccounting,
      entry.presentationAccounting
    );
    return {
      ...entry,
      ...(accounting && { presentationAccounting: accounting }),
      ...(motion &&
        !entry.activeMotion && {
          activeMotion: {
            ...motion,
            replacedAfterSnapshot: true,
            ...(accounting === 'reported' && { wasPresented: true, hasUndrawnPayload: true }),
          },
        }),
    };
  }

  /** Retain ingress during asynchronous Worker recovery without exceeding queue policy. */
  private enqueueFallbackIngress(
    message: ChatMessage,
    trackDrops: boolean,
    presentationAccounting?: WorkerRecoveryMessage['presentationAccounting'],
    activeMotion?: WorkerRecoveryMotion
  ): void {
    const priority = CanvasRenderer.getMessagePriority(message);
    let entry: WorkerRecoveryMessage = {
      message,
      trackDrops,
      ...(presentationAccounting ? { presentationAccounting } : {}),
      ...(activeMotion && { activeMotion }),
    };
    if (message.actionType === 'replace' && message.id) {
      const existing = this.fallbackIngressQueue
        .toArray()
        .find((entry) => entry.message.id === message.id);
      if (existing) {
        entry = CanvasRenderer.inheritPlacement(entry, existing);
        this.fallbackIngressQueue.removeAll([existing]);
      }
      if (this.fallbackIngressQueue.size >= this.settings.queueMaxSize) {
        const dropped = this.fallbackIngressQueue.dropLowest();
        if (dropped?.trackDrops) this.observability.onMessageDropped('queue_replaced');
      }
      this.fallbackIngressQueue.enqueue(entry, Number.MAX_SAFE_INTEGER);
      return;
    }

    if (this.fallbackIngressQueue.size >= this.settings.queueMaxSize) {
      const lowest = this.fallbackIngressQueue.peekLowest();
      if (lowest && priority <= CanvasRenderer.getMessagePriority(lowest.message)) {
        if (trackDrops) this.observability.onMessageDropped('queue_priority');
        return;
      }
      const dropped = this.fallbackIngressQueue.dropLowest();
      if (dropped?.trackDrops) this.observability.onMessageDropped('queue_replaced');
    }
    this.fallbackIngressQueue.enqueue(entry, priority);
  }

  private drainFallbackIngress(): WorkerRecoveryMessage[] {
    const entries: WorkerRecoveryMessage[] = [];
    while (!this.fallbackIngressQueue.isEmpty) {
      const entry = this.fallbackIngressQueue.dequeue();
      if (entry) entries.push(entry);
    }
    return entries;
  }

  /** Merge Worker snapshot state with later ingress, then check the surviving placements. */
  private mergeRecoveredMessages(
    snapshotMessages: readonly WorkerRecoveryMessage[],
    fallbackIngress: readonly WorkerRecoveryMessage[],
    now: number
  ): WorkerRecoveryMessage[] {
    const merged: WorkerRecoveryMessage[] = [];
    const indexById = new Map<string, number>();
    for (const entry of [...snapshotMessages, ...fallbackIngress]) {
      const id = entry.message.id;
      const existingIndex = id ? indexById.get(id) : undefined;
      if (existingIndex !== undefined) {
        const previous = merged[existingIndex];
        merged[existingIndex] =
          previous && entry.message.actionType === 'replace'
            ? CanvasRenderer.inheritPlacement(entry, previous)
            : entry;
      } else {
        if (id) indexById.set(id, merged.length);
        merged.push(entry);
      }
    }
    const nowEpochMs = performance.timeOrigin + (this.pausedAt ?? now);
    const retained: WorkerRecoveryMessage[] = [];
    for (const entry of merged) {
      const saved = entry.activeMotion;
      const motion = saved?.isPaused ? this.rebaseWorkerMotion(saved, nowEpochMs) : saved;
      if (motion && nowEpochMs >= motion.startEpochMs + motion.durationMs) continue;
      retained.push(motion && motion !== saved ? { ...entry, activeMotion: motion } : entry);
    }
    return retained;
  }

  setBackgrounded(backgrounded: boolean): void {
    if (backgrounded === this.backgrounded) return;
    this.backgrounded = backgrounded;
    this.workerManager.setBackgrounded(backgrounded);
    if (backgrounded) this.trimBackgroundQueue();
  }

  private trimBackgroundQueue(incoming?: ChatMessage): boolean {
    const removed = this.pendingQueue.trim(
      getBackgroundQueueLimit(this.settings.queueMaxSize, this.settings.backgroundQueueMax)
    );
    let retained = true;
    for (const message of removed) {
      const rejected = message === incoming;
      if (rejected) retained = false;
      if (this.trackedPendingMessages.delete(message)) {
        this.observability.onMessageDropped(rejected ? 'queue_priority' : 'queue_replaced');
      }
      this.capacityDeferred.delete(message);
      this.recoveredPresentationAccounting.delete(message);
    }
    return retained;
  }

  /** Drain all pending queue messages for re-injection (used by overlay refresh). */
  drainPendingQueue(): RendererPendingMessage[] {
    const messages: RendererPendingMessage[] = [];
    while (!this.pendingQueue.isEmpty) {
      const message = this.pendingQueue.dequeue();
      if (message) {
        const presentationAccounting = this.recoveredPresentationAccounting.get(message);
        this.recoveredPresentationAccounting.delete(message);
        messages.push({
          message,
          trackDrops: this.trackedPendingMessages.delete(message),
          ...(presentationAccounting && { presentationAccounting }),
        });
      }
    }
    this.drainCursors.clear();
    this.drainResumePriority = undefined;
    this.higherPrioritySuccesses = 0;
    this.wakeForBacklogResume();
    return messages;
  }

  /** Transfer payloads that the retiring renderer has not drawn. */
  async takePendingForRestart(): Promise<RendererPendingMessage[]> {
    if (this._destroyed || this.retiringForRestart) return [];
    this.retiringForRestart = true;
    this.pause();
    this.workerManager.setActive(false);

    const active = new Set(this.activeMessages.map(({ message }) => message));
    const queued = this.drainPendingQueue().filter(({ message }) => !active.has(message));
    // The last animation frame may predate expiry, including after a canvas retry.
    const handoffTime = this.pausedAt ?? performance.now();
    for (const entry of this.activeMessages) {
      if (entry.wasPresented && !entry.hasUndrawnPayload) continue;
      if (handoffTime - entry.startTime - entry.pausedDuration >= entry.duration) continue;
      const presentationAccounting = entry.wasPresented
        ? 'reported'
        : entry.presentationAccountingUnknown
          ? 'unknown'
          : undefined;
      queued.push({
        message: entry.message,
        trackDrops: false,
        ...(presentationAccounting && { presentationAccounting }),
      });
    }

    const recovered = await (this.fallbackSnapshot ?? this.workerManager.snapshotMessages());
    if (this._destroyed) return [];
    const now = performance.now();
    this.adoptWorkerPauseStart(recovered, now);
    const buffered = this.pauseState.takeVideoBuffer().map((message) => ({
      message,
      trackDrops: false,
    }));
    return this.mergeRecoveredMessages(
      recovered,
      [...queued, ...buffered, ...this.drainFallbackIngress()],
      now
    ).flatMap<RendererPendingMessage>((entry) => {
      const { activeMotion, ...pending } = entry;
      if (activeMotion?.wasPresented && !activeMotion.hasUndrawnPayload) return [];
      // The old plan was only valid for checking expiry in this renderer.
      return activeMotion?.replacedAfterSnapshot ? pending : entry;
    });
  }

  /** Clear all active messages (used by overlay refresh). */
  clearActiveMessages(): void {
    releaseCardPlans(this.activeMessages);
    this.activeBidiPlans.clear();
    this.activeMessages.length = 0;
    this.activeMessagesByLane.clear();
    this.entryPacing.clear();
  }

  /** Clear pending queue (used by overlay refresh). */
  clearPendingQueue(): void {
    this.pendingQueue.clear();
    this.drainCursors.clear();
    this.drainResumePriority = undefined;
    this.higherPrioritySuccesses = 0;
    this.wakeForBacklogResume();
  }

  /**
   * Return a snapshot of the pending queue for burst EMA pre-warming.
   * Called by CanvasRenderer.resume() to seed the BurstDetector EMA with
   * inter-message intervals from messages queued during the pause.
   */
  getPendingQueueMessages(): ChatMessage[] {
    return this.pendingQueue.toArray();
  }

  /** Explicitly restart the render loop (used by overlay refresh). */
  resumeRenderLoop(): void {
    this.idleSince = null;
    this.hasRenderedStatusBar = false;
    this.startRenderLoop();
  }

  /** Prepare for a clean restart while preserving decoded-image and bitmap caches. */
  prepareForRefresh(): void {
    this.recoveredPresentationAccounting = new WeakMap();
    this.clearActiveMessages();
    this.backlog.resetVisualState();
    this.clearPendingQueue();
    this.fallbackIngressQueue.clear();
    this.workerManager.clearState();
    this.dimensionCache.clear();
    resetBidiLayoutCaches();
    for (const bucket of this.farOpacityBuckets) bucket.length = 0;
    for (const bucket of this.midOpacityBuckets) bucket.length = 0;
    for (const bucket of this.nearOpacityBuckets) bucket.length = 0;
    this.idleSince = null;
    this.hasRenderedStatusBar = false;
    // Reset the render activity heartbeat so the watchdog does not
    // immediately re-detect the pre-refresh stuck state.  The backlog
    // injection that follows will update this timestamp when the first
    // message is successfully placed.
    this.lastRenderActivity = performance.now();
  }

  // ── Render loop ──────────────────────────────────────────────────────

  private applyDevicePixelRatio(dims?: OverlayDimensions | null): void {
    const canvas = this.canvas;
    const ctx = this.ctx;
    if (!canvas || !ctx || !dims) return;
    this.lastDpr = applyDevicePixelRatio(canvas, ctx, dims);
  }

  private startRenderLoop(): void {
    if (this.animFrameId !== null || this.isAnimationPaused) return;
    // Reset grace period on restart — fresh cycle, no prior idle state.
    this.idleSince = null;
    const loop = (): void => {
      if (!this.canvas?.isConnected) {
        this.animFrameId = null;
        return;
      }
      this.renderFrame();
      // A queue containing only capacity-deferred messages can also idle.
      // Geometry and density changes can make those messages eligible again.
      // A 500ms idle grace period prevents start/stop thrashing during
      // sparse chat intervals — the loop continues briefly after the
      // idle condition is first met, so a message arriving within 500ms
      // reuses the same rAF cycle without restart overhead.
      //
      // H2: Idle detection covers ALL connection states. When idle with
      // a non-connected status, one extra frame renders the status bar
      // before stopping the loop. When the status changes, the loop is
      // restarted via setConnectionStatus.
      if (
        this.activeMessages.length === 0 &&
        !this.needsBacklogResume() &&
        this.pendingQueue.toArray().every((message) => this.capacityDeferred.has(message))
      ) {
        // H2: Allow one extra frame for status bar rendering when idle
        // with a non-connected status.
        if (!this.hasRenderedStatusBar && this.connectionStatus !== 'connected') {
          this.hasRenderedStatusBar = true;
        } else {
          const now = performance.now();
          if (this.idleSince === null) {
            this.idleSince = now;
          } else if (now - this.idleSince >= IDLE_GRACE_PERIOD_MS) {
            this.animFrameId = null;
            this.idleSince = null;
            return;
          }
        }
        // Continue the loop during the grace period.
      } else {
        this.idleSince = null; // reset — not idle anymore
      }
      this.animFrameId = requestAnimationFrame(loop);
    };
    this.animFrameId = requestAnimationFrame(loop);
  }

  private stopRenderLoop(): void {
    this.animFrameId = clearSafeAnimationFrame(this.animFrameId);
  }

  // ── Offscreen recovery (M7) ──────────────────────────────────────────

  /**
   * Set up an IntersectionObserver on the canvas to detect when it is
   * hidden (e.g. behind a settings modal/backdrop). On offscreen transition
   * the renderer is paused; a recovery poll guards against missed
   * intersection-entries when the modal is dismissed.
   */
  private setupOffscreenObserver(canvas: HTMLCanvasElement): void {
    this.offscreenObserver?.disconnect();
    this.stopOffscreenPoll();
    this.offscreenObserver = setupOffscreenObserver(
      canvas,
      () => {
        // Canvas is offscreen — pause and start recovery poll
        if (!this.isPaused) {
          this.pause();
        }
        this.startOffscreenPoll(canvas);
      },
      () => {
        // Canvas is back on screen — stop poll, resume if paused.
        // Guard against resuming while the tab is still hidden (rare race
        // with IntersectionObserver firing during tab transitions).
        this.stopOffscreenPoll();
        if (this.isPaused && document.visibilityState !== 'hidden') {
          this.resume();
        }
      }
    );
  }

  /**
   * Periodic poll (~1000ms) that checks whether the canvas has become
   * visible again. Guards against the IntersectionObserver failing to
   * fire a re-entry event when a modal/backdrop covering the canvas is
   * dismissed.
   */
  private startOffscreenPoll(canvas: HTMLCanvasElement): void {
    if (this.offscreenPollCleanup !== null) return;
    this.offscreenPollCleanup = startOffscreenPoll(canvas, () => {
      if (this.isPaused && document.visibilityState !== 'hidden') {
        this.resume();
      }
    });
  }

  private stopOffscreenPoll(): void {
    if (this.offscreenPollCleanup !== null) {
      this.offscreenPollCleanup();
      this.offscreenPollCleanup = null;
    }
  }

  private renderFrame(): void {
    const ctx = this.ctx;
    const canvas = this.canvas;
    if (!ctx || !canvas) return;
    if (!canvas.isConnected) return;
    if (this.isAnimationPaused) return;
    // The Main path owns this context. Worker stats can also trigger density updates.
    this.applyLaneDensityIfChanged();
    if (this.workerManager.isActive) return;
    const t0 = performance.now();

    // Reset emoji-load debounce flag — any pending rAF restart has landed
    this.needsRerender = false;

    // Reuse t0 for position/opacity — the sub-microsecond difference between
    // two performance.now() calls is invisible to any rendering calculation.
    const now = t0;
    const dims = this.overlay.getDimensions();
    if (!dims) return;

    // ── Build render context ──
    const rctx = this.buildRenderContext();

    // ── Translation drain ──
    this.applyPendingTranslations();

    // ── DPR update ──
    this.updateCanvasDpr(canvas, ctx, dims);

    // ── Clear + status bar ──
    // Always clear canvas first — prevents stale status bar from persisting
    // when connection transitions to 'connected' with no active messages.
    // Mirrors the Worker renderFrame unconditional clearRect.
    ctx.clearRect(0, 0, dims.width, dims.height);

    if (this.connectionStatus !== 'connected') {
      this.renderStatusBar(ctx, dims);
    }

    const mode = this.settings.danmakuMode;

    // ── Drain stage: anti-block gate + lane allocation ──
    drainStage(rctx, now, dims);

    // Reconcile only after the batch commits: resuming Backlog may enqueue
    // synchronously. Keep checking empty frames until the toggle cooldown ends.
    this.updateBacklogPause();

    // Update density indicator based on active message count
    this.densityIndicator.update(this.activeMessages.length, this.settings.maxConcurrentMessages);

    // Evaluate after draining so a message activated on an idle frame is
    // positioned and drawn without an avoidable extra-rAF delay.
    const hasContent = this.activeMessages.length > 0 || this.connectionStatus !== 'connected';
    const cleanupResult = hasContent ? cleanupAndBucketStage(rctx, now, dims, mode) : null;
    if (cleanupResult?.anyRemoved) {
      compactRemovedMessages(rctx, cleanupResult.writeIdx, cleanupResult.oldLength);
    }

    // Sample the committed frame even when no message expired or all work is pending.
    this.observability.updateActiveMessages(this.activeMessages.length);
    this.observability.updateQueueDepth(this.pendingQueue.size);
    this.observability.updateLaneUtilization(this.laneAllocator.getUtilization());
    this.observability.tick();
    if (!cleanupResult) return;

    const frameId = ++this.presentationFrameId;
    drawStage(rctx, ctx, cleanupResult.farBuckets, frameId, dims);
    drawStage(rctx, ctx, cleanupResult.midBuckets, frameId, dims);
    drawStage(rctx, ctx, cleanupResult.nearBuckets, frameId, dims);

    // ── Live region mirroring: expose last 10 visible messages to AT ──
    mirrorVisibleMessages(rctx, now, frameId);

    this.observability.recordRenderFrame(performance.now() - t0);
  }

  /**
   * Build a CanvasRenderContext from the current instance state.
   * Called once per frame to share references with pipeline functions.
   * The context is a lightweight object with references — no allocations
   * of complex data structures.
   */
  private buildRenderContext(): CanvasRenderContext {
    if (this.renderContext) {
      this.renderContext.settings = this.settings;
      this.renderContext.messageActivator = this.messageActivator;
      this.renderContext.cachedOpacityConfig = this.cachedOpacityConfig;
      this.renderContext.isReplayMode = this.isReplayMode;
      this.renderContext.isReducedMotionActive = this.isReducedMotionActive;
      return this.renderContext;
    }

    this.renderContext = {
      settings: this.settings,
      textBitmapCache: this.textBitmapCache,
      superChatGradientCache: this.superChatGradientCache,
      imageFetchManager: this.imageFetchManager,
      boundGetFont: this.boundGetFont,
      boundMeasureTextWidth: this.boundMeasureTextWidth,
      regularRenderConfig: this.regularRenderConfig,
      activeBidiPlans: this.activeBidiPlans,
      activeMessages: this.activeMessages,
      activeMessagesByLane: this.activeMessagesByLane,
      farOpacityBuckets: this.farOpacityBuckets,
      midOpacityBuckets: this.midOpacityBuckets,
      nearOpacityBuckets: this.nearOpacityBuckets,
      expiredMessagesScratch: this.expiredMessagesScratch,
      messageActivator: this.messageActivator,
      cachedOpacityConfig: this.cachedOpacityConfig,
      antiBlockSince: this.antiBlockSinceRef,
      pendingQueue: this.pendingQueue,
      laneAllocator: this.laneAllocator,
      observability: this.observability,
      isReplayMode: this.isReplayMode,
      isReducedMotionActive: this.isReducedMotionActive,
      isAntiBlockActive: this.boundIsAntiBlockActive,
      drainQueue: this.boundDrainQueue,
      lastLiveRegionUpdate: this.lastLiveRegionUpdateRef,
      updateLiveRegion: this.boundUpdateLiveRegion,
    };
    return this.renderContext;
  }

  // ── renderFrame stages ─────────────────────────────────────────────────

  /** Apply batched translation results to active messages. */
  private applyPendingTranslations(): void {
    if (this.pendingTranslations.length === 0) return;
    let geometryChanged = false;
    const end = Math.min(
      this.pendingTranslationReadIdx + this.translationBatchSize,
      this.pendingTranslations.length
    );
    for (let i = this.pendingTranslationReadIdx; i < end; i++) {
      const entry = this.pendingTranslations[i];
      if (!entry) continue;
      entry.msg.translatedText = entry.text;
      if (entry.text) {
        entry.msg.translatedRenderMessage = {
          ...entry.msg.renderMessage,
          text: entry.text,
          content: [{ type: 'text', content: entry.text }],
        };
      } else {
        delete entry.msg.translatedRenderMessage;
      }
      const geometry = this.estimateTranslatedDimensions(entry.msg.message, entry.text);
      geometryChanged = this.applyMessageGeometry(entry.msg, geometry) || geometryChanged;
    }
    this.pendingTranslationReadIdx = end;
    if (this.pendingTranslationReadIdx >= this.pendingTranslations.length) {
      this.pendingTranslations.length = 0;
      this.pendingTranslationReadIdx = 0;
    } else if (this.pendingTranslationReadIdx > 0) {
      // Compact: shift consumed entries out so the array doesn't grow unbounded
      // when translations arrive faster than translationBatchSize per frame.
      this.pendingTranslations.splice(0, this.pendingTranslationReadIdx);
      this.pendingTranslationReadIdx = 0;
    }
    if (geometryChanged) {
      const dimensions = this.overlay.getDimensions();
      if (dimensions) {
        this.laneAllocator.reset(dimensions);
        this.reflowActiveMessages(dimensions);
      }
    }
  }

  /** Update dimensions while preserving the current scrolling position and speed. */
  private applyMessageGeometry(
    message: CanvasMessage,
    geometry: { width: number; height: number; translationHeight: number }
  ): boolean {
    const changed = message.width !== geometry.width || message.height !== geometry.height;
    if (changed) {
      message.width = geometry.width;
      message.height = geometry.height;
    }
    message.translationHeight = geometry.translationHeight;
    return changed;
  }

  private queueTranslationResult(
    msg: CanvasMessage,
    text: string | null,
    generation: number
  ): void {
    if (
      generation !== this.translationConfigurationGeneration ||
      !this.settings.translationEnabled
    ) {
      return;
    }
    if (text !== null && !this.isTranslationWithinResourceBudget(msg.message, text)) return;
    this.pendingTranslations.push({ msg, text });
  }

  private isTranslationWithinResourceBudget(message: ChatMessage, text: string): boolean {
    const violation = getRenderMessageResourceViolation({ ...message, translatedText: text });
    if (!violation) return true;
    log.debug('renderer.translation-skip', {
      reason: 'resource-limit',
      field: violation.field,
    });
    return false;
  }

  /** Update canvas dimensions when device pixel ratio changes. */
  private updateCanvasDpr(
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    dims: OverlayDimensions
  ): void {
    this.lastDpr = updateCanvasDpr(canvas, ctx, dims, this.lastDpr);
  }

  /**
   * Anti-block gate + drainQueue.
   * When lane utilization is critically high, new placements are paused.
   * If anti-block persists beyond ANTI_BLOCK_MAX_DURATION_MS, drainQueue
   * is force-called to prevent indefinite message suppression.
   */
  // ── renderFrame stages ─────────────────────────────────────────────────

  /** Try one queued message and warm its text bitmap when placement succeeds. */
  private placeQueuedMessage(
    message: ChatMessage,
    now: number,
    dimensions: OverlayDimensions,
    batchIndex: number,
    previousStaggerDelayMs: number,
    queueDepth?: number
  ): { placed: boolean; oversized: boolean; staggerDelayMs?: number } {
    const result = this.checkPlacement(
      message,
      now,
      dimensions,
      batchIndex,
      previousStaggerDelayMs,
      queueDepth
    );
    if (!result.ok) {
      return { placed: false, oversized: result.reason === 'oversized' };
    }

    const staggerDelayMs = this.enqueueMessageWithPlacement(
      message,
      now,
      result.placement,
      batchIndex,
      previousStaggerDelayMs,
      result.dimensions,
      result.speedTier,
      dimensions,
      result.motion,
      queueDepth
    );

    if (
      this.settings.outline.enabled &&
      this.settings.outline.widthPx > 0 &&
      this.settings.outline.opacity > 0
    ) {
      const warmColor = resolveRegularMessageColor(
        message.userColor,
        this.settings.preserveUserColor,
        this.settings.colors[message.authorType],
        this.settings.colors.normal,
        message.kind === 'text' &&
          this.settings.depthLayersEnabled &&
          result.speedTier === SPEED_TIER.FAR
      );
      const farSpacing = result.speedTier === SPEED_TIER.FAR ? '1px' : undefined;
      const renderCtx = this.ctx;
      if (renderCtx) {
        warmTextBitmapCache(
          toSharedContentSegments(message.content),
          this.settings.fontSize,
          this.settings.fontWeight,
          this.settings.fontFamily,
          warmColor,
          this.settings.outline.widthPx,
          this.settings.outline.opacity,
          this.textBitmapCache,
          renderCtx,
          farSpacing
        );
      }
    }

    return { placed: true, oversized: false, staggerDelayMs };
  }

  private drainQueue(now: number): void {
    if (this.drainLocked) return;
    this.drainLocked = true;
    try {
      const t0 = performance.now();
      // Cache dimensions once for the entire drain cycle — avoids repeated
      // overlay.getDimensions() calls in checkPlacement/enqueueMessageWithPlacement.
      const dims = this.overlay.getDimensions();
      if (!dims) return;

      // Previously, drainQueue used a dequeue→retry→refill cycle with a skip
      // limit.  When the limit was exceeded (4+ consecutive collisions in a
      // single frame), dequeued messages beyond the limit were permanently lost
      // — removed from the queue but never added to retryQueue.
      //
      // Try a bounded, rotating set from the queue snapshot. Remove placed
      // and permanently oversized messages. Keep transient failures queued.
      const eligible = this.pendingQueue
        .toArray()
        .filter((message) => !this.capacityDeferred.has(message));
      const batch = createDrainBatch(
        selectDrainCandidates(
          eligible,
          CanvasRenderer.getMessagePriority,
          this.drainCursors,
          DRAIN_MAX_ATTEMPTS,
          fairDrainStartPriority(
            eligible.map(CanvasRenderer.getMessagePriority),
            this.higherPrioritySuccesses,
            this.drainResumePriority
          )
        )
      );
      this.drainResumePriority = undefined;
      let attempts = 0;
      let lastPriority = 0;

      for (const msg of batch.candidates) {
        if (this.activeMessages.length >= this.settings.maxConcurrentMessages) break;
        if (attempts > 0 && performance.now() - t0 >= DRAIN_WORK_BUDGET_MS) {
          this.drainResumePriority = nextDrainPriority(
            batch.candidates,
            CanvasRenderer.getMessagePriority,
            lastPriority
          );
          break;
        }
        lastPriority = CanvasRenderer.getMessagePriority(msg);
        this.drainCursors.set(lastPriority, msg);
        attempts++;

        const result = this.placeQueuedMessage(
          msg,
          now,
          dims,
          batch.batchIndex,
          batch.staggerCursorMs
        );
        recordDrainResult(batch, msg, result);
      }

      this.finalizeDrainBatch(batch);

      this.observability.recordDrainQueue(performance.now() - t0);
    } finally {
      this.drainLocked = false;
    }
  }

  /** Yield to the scheduler between burst batches outside the render loop. */
  private async drainQueueAsync(now: number): Promise<void> {
    if (this.drainLocked) return;
    this.drainLocked = true;
    try {
      const dims = this.overlay.getDimensions();
      if (!dims) return;

      // Keep the motion budget for this scan even as its chunks retire messages.
      const queueDepth = this.pendingQueue.size;
      const eligible = this.pendingQueue
        .toArray()
        .filter((message) => !this.capacityDeferred.has(message));
      const batch = createDrainBatch(
        selectDrainCandidates(
          eligible,
          CanvasRenderer.getMessagePriority,
          this.drainCursors,
          DRAIN_MAX_ATTEMPTS,
          fairDrainStartPriority(
            eligible.map(CanvasRenderer.getMessagePriority),
            this.higherPrioritySuccesses,
            this.drainResumePriority
          )
        )
      );
      this.drainResumePriority = undefined;
      let lastYield = performance.now();

      for (const msg of batch.candidates) {
        if (this.activeMessages.length >= this.settings.maxConcurrentMessages) break;
        this.drainCursors.set(CanvasRenderer.getMessagePriority(msg), msg);

        const currentDims = this.overlay.getDimensions();
        if (!currentDims) break;
        const placementNow = Math.max(now, performance.now());

        const result = this.placeQueuedMessage(
          msg,
          placementNow,
          currentDims,
          batch.batchIndex,
          batch.staggerCursorMs,
          queueDepth
        );
        recordDrainResult(batch, msg, result);

        // Keep the snapshot and its removals synchronous within each budget.
        const yieldNow = performance.now();
        if (yieldNow - lastYield <= ASYNC_DRAIN_WORK_BUDGET_MS) continue;

        this.finalizeDrainBatch(batch);
        batch.committed.length = 0;
        batch.unplaceable.length = 0;
        const revision = this.pendingQueue.mutationRevision;
        lastYield = await yieldIfOverBudgetAsync(yieldNow, lastYield, ASYNC_DRAIN_WORK_BUDGET_MS);

        // A pause can stop animation without changing the queue revision.
        // Leave the unattempted tail for the next drain after the final resume.
        if (
          this._destroyed ||
          this.retiringForRestart ||
          this.isAnimationPaused ||
          this.pendingQueue.mutationRevision !== revision
        ) {
          return;
        }
      }

      this.finalizeDrainBatch(batch);
    } finally {
      this.drainLocked = false;
    }
  }

  private finalizeDrainBatch(batch: DrainBatch<ChatMessage>): void {
    commitDrainBatch(this.pendingQueue, batch);
    for (const message of batch.committed) {
      this.higherPrioritySuccesses = nextHigherPrioritySuccesses(
        this.higherPrioritySuccesses,
        CanvasRenderer.getMessagePriority(message)
      );
    }
    const trackedOversized = batch.unplaceable.filter((message) =>
      this.trackedPendingMessages.has(message)
    );
    for (const message of [...batch.committed, ...batch.unplaceable]) {
      this.trackedPendingMessages.delete(message);
    }
    if (batch.unplaceable.length === 0) return;

    // Update render activity so the watchdog doesn't flag a stuck renderer
    // for messages that were intentionally dropped as oversized.
    this.lastRenderActivity = performance.now();
    if (trackedOversized.length === 0) return;

    const first = trackedOversized[0];
    if (!first) return;
    const firstEstHeight = Math.round(this.estimateDimensions(first).height);
    const laneCount = this.laneAllocator.getLaneCount();
    const requiredSlots = Math.ceil(
      firstEstHeight / Math.round(this.laneAllocator.getLaneHeight())
    );
    log.warn('renderer.message.drop', {
      reason: 'oversized',
      dropped: trackedOversized.length,
      requiredSlots,
      laneCount,
      sampleKind: first.kind,
    });
    this.observability.onMessagesDropped(trackedOversized.length, 'oversized');
  }

  /**
   * Check whether placing a new message at its target lane would cause
   * visual overlap with any visible or future reservation.
   *
   * Returns pre-computed dimensions so callers can reuse them instead of
   * calling estimateDimensions again (avoids duplicate wrap calls for
   * 2-pass-wrapping messages like SuperChat).
   *
   * Scrolling checks use actual velocity over the common visible interval,
   * including duration clamps, author multipliers, and either direction.
   * Lane timers select candidates; exact geometry validates their safety.
   *
   * For top/bottom modes, overlap occurs when an active message in the same
   * lane has not yet expired.
   */
  private checkPlacement(
    message: ChatMessage,
    now: number,
    precomputedDims?: OverlayDimensions,
    batchIndex = 0,
    previousStaggerDelayMs = 0,
    queueDepth?: number
  ):
    | {
        ok: true;
        placement: LanePlacement;
        dimensions: { width: number; height: number };
        speedTier: number;
        motion: MessageMotionPlan;
      }
    | {
        ok: false;
        reason: DropReason;
      } {
    const t0 = performance.now();
    const dims = precomputedDims ?? this.overlay.getDimensions();
    if (!dims) {
      this.observability.recordCollisionCheck(performance.now() - t0);
      return { ok: false, reason: 'temporarily_unavailable' };
    }

    const mode = this.effectiveMotionMode;
    const dimensions = this.estimateDimensions(message);
    const { height: msgHeight } = dimensions;

    // Defer a capacity miss while even the baseline row cannot fit.
    // Other size failures are terminal for this pending entry.
    const totalLanes = this.laneAllocator.getLaneCount();
    const laneHeight = this.laneAllocator.getLaneHeight();
    const requiredSlots = getRowSlotCount(msgHeight, laneHeight, this.settings.laneSpacing);
    const usableHeight = dims.height * (1 - this.settings.safeTop - this.settings.safeBottom);
    if (totalLanes <= 0 || msgHeight > usableHeight || requiredSlots > totalLanes) {
      this.observability.recordCollisionCheck(performance.now() - t0);
      const baselineHeight = getRegularRowHeight(
        this.settings.fontSize,
        this.settings.fontWeight,
        this.settings.fontFamily,
        this.settings.outline.enabled ? this.settings.outline.widthPx : 0
      );
      if (usableHeight < baselineHeight) {
        this.capacityDeferred.add(message);
        return { ok: false, reason: 'temporarily_unavailable' };
      }
      return { ok: false, reason: 'oversized' };
    }

    const speedTier = this.getSpeedTier(message);
    const configuredMode = this.settings.danmakuMode;
    const laneStrategy =
      configuredMode === 'top' ? 'top' : configuredMode === 'bottom' ? 'bottom' : 'spread';
    // Exclusions belong to this message's geometry and velocity, never to later candidates.
    this.laneAllocator.clearCandidateExclusions();
    const staggerSample = CanvasRenderer.STAGGER_EXP_TABLE[(fastRandom() * 256) >>> 0] ?? 0;
    const durationMultiplier =
      message.authorType === 'moderator' || message.authorType === 'owner'
        ? this.settings.modOwnerDurationMultiplier
        : 1;

    for (let attempt = 0; attempt < Math.min(totalLanes, 8); attempt++) {
      const placement = this.laneAllocator.findPlacement(
        msgHeight,
        dims,
        speedTier,
        now,
        laneStrategy,
        Math.random,
        true
      );
      if (!placement) break;
      const motion = computeMessageMotionPlan({
        mode,
        now,
        batchIndex,
        ...this.entryPacing.input(
          CanvasRenderer.getMessagePriority(message),
          speedTier,
          now,
          this.replayMode
        ),
        isReplay: this.replayMode,
        previousStaggerDelayMs,
        queueDepth: queueDepth ?? this.pendingQueue.size,
        staggerSample,
        maxStaggerDelayMs: this.settings.staggerMaxDelayMs,
        mediumStaggerDelayMs: this.settings.staggerMediumDelayMs,
        placementWaitMs: placement.waitMs,
        screenWidth: dims.width,
        messageWidth: dimensions.width,
        velocityPxPerSec: this.getSpeedForTier(speedTier),
        scrollDurationMinMs: this.settings.scrollDurationMinMs,
        scrollDurationMaxMs: this.settings.scrollDurationMaxMs,
        exitPaddingPx: this.settings.exitPaddingPx,
        topBottomDurationMs: this.settings.topBottomDurationMs,
        durationMultiplier,
      });
      const top = placement.laneY + placement.verticalOffset;
      this.collisionScratch.clear();
      const scanEnd = placement.laneIndex + placement.slotCount;
      for (let lane = placement.laneIndex - 1; lane <= scanEnd; lane++) {
        for (const active of this.activeMessagesByLane.get(lane) ?? []) {
          this.collisionScratch.add(active);
        }
      }
      let collision = false;
      for (const active of this.collisionScratch) {
        if (
          !rowsNeedVerticalClearance(
            top,
            msgHeight,
            active.y,
            active.height,
            this.settings.laneSpacing
          )
        )
          continue;
        if (
          motionPlansCollide(
            motion,
            motionPlanFromMessage(active, mode, dims.width, this.settings.exitPaddingPx),
            this.settings.headwayGapRatio,
            now
          )
        ) {
          collision = true;
          break;
        }
      }
      this.collisionScratch.clear();
      if (!collision) {
        this.observability.recordCollisionCheck(performance.now() - t0);
        return { ok: true, placement, dimensions, speedTier, motion };
      }
      forEachSlot(placement.laneIndex, placement.slotCount, (lane) => {
        this.laneAllocator.markCollision(lane);
      });
    }
    this.observability.recordCollisionCheck(performance.now() - t0);
    return { ok: false, reason: 'temporarily_unavailable' };
  }

  // ── Message enqueue ──────────────────────────────────────────────────

  /**
   * Enqueue a message using a pre-computed placement (from checkPlacement).
   * This avoids the double findPlacement call that caused BUG-1.
   *
   * Accepts optional pre-computed dimensions to avoid duplicate
   * estimateDimensions calls (e.g. when called from drainQueue after
   * checkPlacement already computed them).
   */
  private enqueueMessageWithPlacement(
    message: ChatMessage,
    now: number,
    placement: LanePlacement,
    batchIndex = 0,
    previousStaggerDelayMs = 0,
    precomputedDimensions?: { width: number; height: number },
    precomputedSpeedTier?: number,
    precomputedDims?: OverlayDimensions,
    precomputedMotion?: MessageMotionPlan,
    queueDepth?: number
  ): number {
    const dims = precomputedDims ?? this.overlay.getDimensions();
    if (!dims) return previousStaggerDelayMs;

    const mode = this.effectiveMotionMode;
    const { width: msgWidth, height: msgHeight } =
      precomputedDimensions ?? this.estimateDimensions(message);

    const speedTier = precomputedSpeedTier ?? this.getSpeedTier(message);

    const laneY = placement.laneY + placement.verticalOffset;
    const durationMultiplier =
      message.authorType === 'moderator' || message.authorType === 'owner'
        ? this.settings.modOwnerDurationMultiplier
        : 1;
    const motion =
      precomputedMotion ??
      computeMessageMotionPlan({
        mode,
        now,
        batchIndex,
        ...this.entryPacing.input(
          CanvasRenderer.getMessagePriority(message),
          speedTier,
          now,
          this.replayMode
        ),
        isReplay: this.replayMode,
        previousStaggerDelayMs,
        queueDepth: queueDepth ?? this.pendingQueue.size,
        // oxlint-disable-next-line typescript/no-non-null-assertion -- fastRandom yields [0, 1), bounding the index to this 256-entry table.
        staggerSample: CanvasRenderer.STAGGER_EXP_TABLE[(fastRandom() * 256) >>> 0]!,
        maxStaggerDelayMs: this.settings.staggerMaxDelayMs,
        mediumStaggerDelayMs: this.settings.staggerMediumDelayMs,
        placementWaitMs: placement.waitMs,
        screenWidth: dims.width,
        messageWidth: msgWidth,
        velocityPxPerSec: this.getSpeedForTier(speedTier),
        scrollDurationMinMs: this.settings.scrollDurationMinMs,
        scrollDurationMaxMs: this.settings.scrollDurationMaxMs,
        exitPaddingPx: this.settings.exitPaddingPx,
        topBottomDurationMs: this.settings.topBottomDurationMs,
        durationMultiplier,
      });
    this.laneAllocator.commitPlacement(
      placement,
      motion.startTime,
      motion.durationMs,
      motion.isScrolling ? msgWidth : undefined,
      motion.isScrolling ? dims.width : undefined,
      speedTier,
      motion.horizontalStaggerPx
    );
    this.entryPacing.commit(
      CanvasRenderer.getMessagePriority(message),
      speedTier,
      now,
      this.replayMode,
      motion
    );

    const translationGeneration = this.translationConfigurationGeneration;
    this.messageActivator.activate(
      message,
      now,
      msgWidth,
      msgHeight,
      laneY,
      {
        onActivated: (cm) => {
          cm.motion = motion;
          cm.trackDrops = this.trackedPendingMessages.has(message);
          const presentationAccounting = this.recoveredPresentationAccounting.get(message);
          this.recoveredPresentationAccounting.delete(message);
          if (presentationAccounting === 'reported') {
            cm.wasPresented = true;
            cm.hasUndrawnPayload = true;
          }
          if (presentationAccounting === 'unknown') cm.presentationAccountingUnknown = true;
          this.activeMessages.push(cm);
          const slotCount = placement.slotCount;
          cm.slotCount = slotCount;
          addMessageToLaneIndex(this.activeMessagesByLane, cm, slotCount);
        },
        onMessageRendered: () => this.observability.onMessageRendered(),
        onTranslationResult: (cm, text) => {
          this.queueTranslationResult(cm, text, translationGeneration);
        },
      },
      motion.durationMs,
      motion.startX,
      placement.laneIndex,
      motion.startTime - now,
      speedTier
    );

    this.collectSourceLanguageSample(message);

    // Update render activity heartbeat — signals to the watchdog that
    // the renderer is healthy (successfully enqueuing messages).
    this.lastRenderActivity = performance.now();
    return motion.staggerDelayMs;
  }

  // ── Dimension estimation (delegates to shared functions) ──────────────

  private estimateDimensions(message: ChatMessage): { width: number; height: number } {
    // Check message-level cache first — same message ID means same content/kind/author.
    // Invalidated on settings change (updateSettings, resetState).
    let cached: { width: number; height: number } | undefined;
    if (message.id) {
      cached = this.dimensionCache.get(message.id);
    }

    if (cached) return cached;

    // SuperChat rendering uses showAuthor.superChat (canvas-card-renderers.ts:82),
    // not showAuthor[authorType]. Match the rendering's key so that estimation
    // and rendering agree on whether the author section is included.
    const showAuthor =
      message.kind === 'superchat'
        ? this.settings.showAuthor.superChat
        : this.settings.showAuthor[message.authorType];
    const dims = sharedEstimateDimensions(
      message,
      this.settings.fontSize,
      showAuthor,
      this.settings.fontWeight,
      this.settings.fontFamily,
      {
        superchat: this.settings.superChatMaxBodyLines,
        membership: this.settings.membershipMaxBodyLines,
      },
      this.settings.showSuperChatAmount,
      this.getSpeedTier(message) === SPEED_TIER.FAR ? '1px' : '0px',
      this.settings.outline.enabled ? this.settings.outline.widthPx : 0,
      this.overlay.getDimensions()?.width,
      undefined,
      this.settings.backgroundColors[message.authorType],
      this.effectiveMotionMode,
      {
        width: measureTextWidth,
        height: measureTextHeight,
        ...(this.ctx ? { context: this.ctx } : {}),
      },
      this.settings.superChatLayout
    );

    if (message.id) {
      // LRU eviction on overflow
      if (this.dimensionCache.size >= CanvasRenderer.DIMENSION_CACHE_MAX) {
        const oldestKey = this.dimensionCache.keys().next().value;
        if (oldestKey !== undefined) this.dimensionCache.delete(oldestKey);
      }
      this.dimensionCache.set(message.id, dims);
    }

    return dims;
  }

  private estimateTranslatedDimensions(
    message: ChatMessage,
    translatedText: string | null
  ): { width: number; height: number; translationHeight: number } {
    const showAuthor =
      message.kind === 'superchat'
        ? this.settings.showAuthor.superChat
        : this.settings.showAuthor[message.authorType];
    const availableWidth = this.overlay.getDimensions()?.width;
    return estimateTranslatedMessageDimensions(
      message,
      translatedText,
      this.settings.translationMode,
      {
        fontSize: this.settings.fontSize,
        showAuthor,
        fontWeight: this.settings.fontWeight,
        fontFamily: this.settings.fontFamily,
        maxBodyLines: {
          superchat: this.settings.superChatMaxBodyLines,
          membership: this.settings.membershipMaxBodyLines,
        },
        showSuperChatAmount: this.settings.showSuperChatAmount,
        letterSpacing: this.getSpeedTier(message) === SPEED_TIER.FAR ? '1px' : '0px',
        outlineWidthPx: this.settings.outline.enabled ? this.settings.outline.widthPx : 0,
        backgroundColor: this.settings.backgroundColors[message.authorType],
        mode: this.effectiveMotionMode,
        ...(availableWidth !== undefined ? { availableWidth } : {}),
        measurement: {
          width: measureTextWidth,
          height: measureTextHeight,
          ...(this.ctx ? { context: this.ctx } : {}),
        },
        superChatLayout: this.settings.superChatLayout,
      }
    );
  }

  private getFont(fontSize: number): string {
    return getFontString(fontSize, this.settings.fontWeight, this.settings.fontFamily);
  }

  /** Rebuild cached opacity config from current settings. Called on constructor and updateSettings. */
  private buildOpacityConfig(): void {
    this.cachedOpacityConfig = {
      baseOpacity: this.settings.opacity,
      fadeDurationMs: this.settings.fadeDurationMs,
      invFadeDuration: this.invFadeDuration,
      backlogOpacityMultiplier: this.settings.backlogOpacityMultiplier,
      depthLayersEnabled: this.settings.depthLayersEnabled,
      depthFarOpacityMul: this.settings.depthFarOpacityMul,
      ageFadeRate: computeAgeFadeRate(this.settings.maxMessageAgeMs),
    };
  }

  // ── Backlog pause ────────────────────────────────────────────────────

  /**
   * Sample the source language and request translation when the dispatcher
   * sends a message to the worker renderer.
   */
  private prefetchAndTranslateForWorker(message: ChatMessage, msgId: string): void {
    this.collectSourceLanguageSample(message);
    const translatableText = getTranslatableText(message);
    if (this.translationService.isEnabled && translatableText) {
      const previous = this.workerTranslationOwners.get(msgId);
      previous?.controller.abort();
      const owner = new AbortController();
      this.workerTranslationOwners.set(msgId, { message, controller: owner });
      const generation = this.translationConfigurationGeneration;
      this.translationService
        .translate(translatableText, {
          signal: owner.signal,
          priority: message.kind === 'superchat' ? 2 : message.kind === 'membership' ? 1 : 0,
        })
        .then((translated) => {
          if (owner.signal.aborted) return;
          if (generation !== this.translationConfigurationGeneration) return;
          if (!this.workerManager.isCurrentMessage(msgId, message)) return;
          if (translated !== null && !this.isTranslationWithinResourceBudget(message, translated)) {
            return;
          }
          const geometry = this.estimateTranslatedDimensions(message, translated);
          this.workerManager.sendTranslation(msgId, translated, geometry, generation);
        })
        .catch(() => {
          // Silently ignore individual translation failures
        })
        .finally(() => {
          if (this.workerTranslationOwners.get(msgId)?.controller === owner) {
            this.workerTranslationOwners.delete(msgId);
          }
        });
    }
  }

  /** Compute scroll speed for a given speed tier. */
  private getSpeedForTier(tier: number): number {
    const base = this.getEffectiveSpeedPxPerSec();
    switch (tier) {
      case SPEED_TIER.FAR:
        return Math.max(30, base * this.settings.depthFarSpeedMul);
      case SPEED_TIER.NEAR:
        return base * this.settings.depthNearSpeedMul;
      case SPEED_TIER.BACKLOG:
        return computeBacklogSpeed(
          this.settings.speedPxPerSec,
          this.settings.backlogSpeedMultiplier
        );
      default:
        return base;
    }
  }

  /**
   * Compute the speed tier for a message based on settings and message properties.
   * Delegates to the pure {@link getSpeedTier} function in {@link @renderer/canvas/speed-tier}.
   */
  private getSpeedTier(message: ChatMessage): number {
    return getSpeedTier(message, {
      depthLayersEnabled: this.settings.depthLayersEnabled,
      danmakuMode: this.settings.danmakuMode,
    });
  }

  // ── Opacity ──────────────────────────────────────────────────────────

  /**
   * Compute the final rendering opacity for a message by composing the
   * user-configured opacity with fade-in/out, backlog dimming, depth layer
   * dimming, and age-based fade-out. All effects are multiplicative.
   *
   * Order of application:
   *   1. settings.opacity (base, default 0.85)
   *   2. Fade-in: linear ramp over fadeDurationMs at start (top/bottom only)
   *   3. Fade-out: linear ramp over fadeDurationMs at end (all modes)
   *   4. Backlog dimming: backlogOpacityMultiplier if isBacklog
   *   5. Far depth dimming: depthFarOpacityMul for Far tier messages
   *   6. Age fade-out: linear ramp to 0 over maxMessageAgeMs (60s)
   */

  // ── Concrete lifecycle effects ────────────────────────────────────

  updateSettings(settings: OverlaySettings, options?: { resetState?: boolean }): void {
    const wasTranslationEnabled = this.settings.translationEnabled;
    const prevSource = this.settings.translationSource;
    const motionPolicyChanged =
      settings.danmakuMode !== this.settings.danmakuMode ||
      settings.ignoreReducedMotion !== this.settings.ignoreReducedMotion ||
      settings.speedPxPerSec !== this.settings.speedPxPerSec ||
      settings.scrollDurationMinMs !== this.settings.scrollDurationMinMs ||
      settings.scrollDurationMaxMs !== this.settings.scrollDurationMaxMs ||
      settings.topBottomDurationMs !== this.settings.topBottomDurationMs ||
      settings.modOwnerDurationMultiplier !== this.settings.modOwnerDurationMultiplier ||
      settings.depthFarSpeedMul !== this.settings.depthFarSpeedMul ||
      settings.depthNearSpeedMul !== this.settings.depthNearSpeedMul ||
      settings.backlogSpeedMultiplier !== this.settings.backlogSpeedMultiplier ||
      settings.exitPaddingPx !== this.settings.exitPaddingPx;
    const translationConfigurationChanged =
      settings.translationEnabled !== this.settings.translationEnabled ||
      settings.translationService !== this.settings.translationService ||
      settings.translationSource !== this.settings.translationSource ||
      settings.translationTarget !== this.settings.translationTarget ||
      settings.translationMode !== this.settings.translationMode;
    const laneGeometryChanged =
      settings.fontSize !== this.settings.fontSize ||
      settings.fontWeight !== this.settings.fontWeight ||
      settings.fontFamily !== this.settings.fontFamily ||
      settings.outline.enabled !== this.settings.outline.enabled ||
      settings.outline.widthPx !== this.settings.outline.widthPx ||
      settings.laneSpacing !== this.settings.laneSpacing ||
      settings.safeTop !== this.settings.safeTop ||
      settings.safeBottom !== this.settings.safeBottom ||
      settings.superChatMaxBodyLines !== this.settings.superChatMaxBodyLines ||
      settings.membershipMaxBodyLines !== this.settings.membershipMaxBodyLines ||
      settings.showSuperChatAmount !== this.settings.showSuperChatAmount ||
      settings.translationMode !== this.settings.translationMode ||
      Object.keys(settings.backgroundColors).some(
        (key) =>
          settings.backgroundColors[key as keyof OverlaySettings['backgroundColors']] !==
          this.settings.backgroundColors[key as keyof OverlaySettings['backgroundColors']]
      ) ||
      Object.keys(settings.showAuthor).some(
        (key) =>
          settings.showAuthor[key as keyof OverlaySettings['showAuthor']] !==
          this.settings.showAuthor[key as keyof OverlaySettings['showAuthor']]
      );
    const textBitmapStyleChanged =
      settings.fontSize !== this.settings.fontSize ||
      settings.fontWeight !== this.settings.fontWeight ||
      settings.fontFamily !== this.settings.fontFamily ||
      settings.outline.enabled !== this.settings.outline.enabled ||
      settings.outline.widthPx !== this.settings.outline.widthPx ||
      settings.outline.opacity !== this.settings.outline.opacity ||
      settings.preserveUserColor !== this.settings.preserveUserColor ||
      Object.keys(settings.colors).some(
        (key) =>
          settings.colors[key as keyof OverlaySettings['colors']] !==
          this.settings.colors[key as keyof OverlaySettings['colors']]
      );
    this.updateSharedSettings(settings, options);
    if (this.backgrounded) this.trimBackgroundQueue();
    this.wakeForBacklogResume();
    this.translationBatchSize = settings.translationBatchSize;
    if (translationConfigurationChanged) {
      this.translationConfigurationGeneration++;
      this.pendingTranslations.length = 0;
      this.pendingTranslationReadIdx = 0;
    }

    if (laneGeometryChanged || motionPolicyChanged) {
      this.dimensionCache.clear();
      this.capacityDeferred = new WeakSet();
      if (!this.workerManager.isActive) this.startRenderLoop();
    }
    this.textBitmapCache.resize(settings.textCacheMb * 1_000_000);
    if (textBitmapStyleChanged) this.textBitmapCache.clear();
    // Pre-compute 1/fadeDurationMs to avoid per-frame divisions in opacity calc
    this.invFadeDuration = computeInvFadeDuration(settings.fadeDurationMs);

    // Sync settings to render worker when off-main-thread mode is active
    this.workerManager.updateSettings(settings, this.translationConfigurationGeneration);
    this.imageFetchManager.updateConfig(settings, this.workerManager.workerRef);

    // When translation is disabled, clear translated text from all active
    // messages and restore the original card geometry on both render paths.
    let translationGeometryChanged = false;
    if (wasTranslationEnabled && !settings.translationEnabled) {
      for (const msg of this.activeMessages) {
        msg.translatedText = null;
        delete msg.translatedRenderMessage;
        translationGeometryChanged =
          this.applyMessageGeometry(msg, this.estimateTranslatedDimensions(msg.message, null)) ||
          translationGeometryChanged;
      }
      this.workerManager.clearTranslations(
        (message) => this.estimateTranslatedDimensions(message, null),
        this.translationConfigurationGeneration
      );
    }

    if ((laneGeometryChanged || motionPolicyChanged) && !this.workerManager.isActive) {
      for (const message of this.activeMessages) {
        translationGeometryChanged =
          this.applyMessageGeometry(
            message,
            this.estimateTranslatedDimensions(message.message, message.translatedText ?? null)
          ) || translationGeometryChanged;
        this.imageFetchManager.prefetchImages(message.message);
      }
    }

    if (
      (laneGeometryChanged || translationGeometryChanged || motionPolicyChanged) &&
      !options?.resetState &&
      !this.workerManager.isActive
    ) {
      const dimensions = this.overlay.getDimensions();
      if (dimensions) {
        this.laneAllocator.reset(dimensions);
        this.reflowActiveMessages(dimensions, motionPolicyChanged ? 'policy' : 'geometry');
      }
    }

    // Re-attempt translator creation if it previously failed due to missing
    // user activation or model download. Both calls serialize through the
    // translation service's lifecycle queue.
    void this.translationService.onUserActivation().catch((error: unknown) => {
      log.debug('renderer.translation.activation-retry-failed', { error: String(error) });
    });

    // Invalidate pending detection when its enabled/source configuration changes.
    const sourceChanged = settings.translationSource !== prevSource;
    if (sourceChanged || wasTranslationEnabled !== settings.translationEnabled) {
      this.resetSourceDetection();
    }
    if (settings.translationEnabled) {
      this.initializeSourceDetectionPipeline();
    }

    if (translationConfigurationChanged) {
      void this.translationService
        .configure({
          enabled: settings.translationEnabled,
          service: settings.translationService,
          source: settings.translationSource,
          target: settings.translationTarget,
        })
        .catch((err: unknown) => {
          log.debug('renderer.translation.reconfigure-failed', {
            error: String(err),
          });
        });
    }

    if (translationConfigurationChanged) this.cancelAllTranslationOwners();
    this.messageActivator.updateConfig({
      topBottomDurationMs: settings.topBottomDurationMs,
      depthLayersEnabled: settings.depthLayersEnabled,
    });
    this.buildOpacityConfig();
  }

  private pauseEffects(): void {
    this.stopRenderLoop();
    this.workerManager.setPaused(true);
    this.imageFetchManager.pause();
  }

  private userPauseEffects(): void {
    this.stopRenderLoop();
  }

  private systemResumeWhileUserPausedEffects(): void {
    this.workerManager.setPaused(false);
    this.imageFetchManager.resume();
  }

  private userResumeEffects(): void {
    if (!this.workerManager.isActive) this.startRenderLoop();
  }

  private resumeEffects(): void {
    this.startRenderLoop();
    const now = performance.now();
    this.laneAllocator.resetBatch(now);
    // Use async drain for non-rAF context — allows yielding during
    // backlog processing to keep the main thread responsive.
    void this.drainQueueAsync(now);
    this.workerManager.setPaused(false);
    this.imageFetchManager.resume();
  }

  private applyPausedDuration(interval: PauseInterval): void {
    this.entryPacing.shift(interval.durationMs);
    for (const msg of this.activeMessages) {
      msg.pausedDuration += messagePauseAdjustment(msg, interval);
    }
    if (this.fallbackRecoveryFailed) {
      // Retained Worker placements follow the same pause clock as Main's active messages.
      for (const { activeMotion } of this.fallbackIngressQueue.toArray()) {
        if (!activeMotion) continue;
        const credit = messagePauseAdjustment(
          {
            startTime: activeMotion.startEpochMs - performance.timeOrigin,
            duration: activeMotion.durationMs,
            pausedDuration: 0,
          },
          interval
        );
        activeMotion.startEpochMs += credit;
        activeMotion.fadeStartEpochMs += credit;
      }
    }
  }

  private resetState(): void {
    releaseCardPlans(this.activeMessages);
    this.activeBidiPlans.clear();
    this.recoveredPresentationAccounting = new WeakMap();
    this.cancelAllTranslationOwners();
    this.entryPacing.clear();
    this.drainCursors.clear();
    this.drainResumePriority = undefined;
    this.higherPrioritySuccesses = 0;
    this.activeMessages.length = 0;
    this.activeMessagesByLane.clear();
    this.fallbackIngressQueue.clear();
    this.pendingQueue.clear();
    this.workerManager.clearState();
    this.backlog.resetVisualState();
    clearTextMeasurementCaches();
    resetBidiLayoutCaches();
    this.textBitmapCache.clear();
    this.superChatGradientCache.clear();
    this.dimensionCache.clear();
    this.capacityDeferred = new WeakSet();
  }

  private initializeSourceDetectionPipeline(): void {
    this.channelMemory ??= new ChannelLanguageMemory();
    if (this.languageDetector) return;

    const detector = new LanguageDetectorService();
    this.languageDetector = detector;
    void detector.initialize().catch((err: unknown) => {
      log.debug('renderer.translation.init-failed', {
        reason: 'language-detector',
        error: String(err),
      });
      // Keep the service instance: detectFromSamples() still provides the
      // bounded Unicode fallback when native detector initialization fails.
    });
  }

  private collectSourceLanguageSample(message: ChatMessage): void {
    if (
      !this.settings.translationEnabled ||
      this.settings.translationSource !== 'auto' ||
      this.sourceDetectionDone ||
      this.sourceDetectionRun !== null ||
      !(message.canonicalText ?? message.text).trim()
    ) {
      return;
    }

    this.sourceSampleBuffer.push(message.canonicalText ?? message.text);
    if (this.sourceSampleBuffer.length >= CanvasRenderer.SOURCE_SAMPLE_COUNT) {
      void this.performSourceDetection();
    }
  }

  private async performSourceDetection(): Promise<void> {
    const detector = this.languageDetector;
    if (!detector || this.sourceDetectionRun !== null) return;

    const run = Symbol('source-detection-run');
    const generation = this.sourceDetectionGeneration;
    const samples = this.sourceSampleBuffer.slice(0, CanvasRenderer.SOURCE_SAMPLE_COUNT);
    this.sourceDetectionRun = run;
    try {
      const detected = await detector.detectFromSamples(samples);
      if (
        this.sourceDetectionRun !== run ||
        this.sourceDetectionGeneration !== generation ||
        !this.settings.translationEnabled ||
        this.settings.translationSource !== 'auto'
      ) {
        return;
      }
      if (detected) {
        const channelKey = ChannelLanguageMemory.resolveKey(location.href, document);
        if (channelKey && this.channelMemory) {
          this.channelMemory.set(channelKey, detected);
        }
        await this.translationService.setDetectedSource(detected);
      }
    } catch (err: unknown) {
      log.debug('renderer.translation.source-detection-failed', {
        error: String(err),
      });
    } finally {
      if (this.sourceDetectionRun === run) {
        this.sourceDetectionRun = null;
        if (this.sourceDetectionGeneration === generation) {
          this.sourceDetectionDone = true;
          this.sourceSampleBuffer = [];
        }
      }
    }
  }

  private resetSourceDetection(): void {
    this.sourceDetectionGeneration++;
    this.sourceDetectionDone = false;
    this.sourceSampleBuffer = [];
  }

  private destroyResources(): void {
    releaseCardPlans(this.activeMessages);
    this.activeBidiPlans.clear();
    this.cancelAllTranslationOwners();
    this._destroyed = true;
    this.stopRenderLoop();
    this.workerManager.destroy();
    this.imageFetchManager.destroy();
    this.overlayDimensionsUnsubscribe?.();
    this.overlayUserPauseUnsubscribe?.();
    this.densityIndicator.destroy();
    // Clean up prefers-reduced-motion listener
    if (this.reducedMotionQuery && this.reducedMotionListener) {
      this.reducedMotionQuery.removeEventListener('change', this.reducedMotionListener);
    }
    this.reducedMotionListener = null;
    this.reducedMotionQuery = null;
    this.statusActionButton?.remove();
    this.statusActionButton = null;
    this.canvas?.remove();
    this.canvas = null;
    this.ctx = null;
    this.imageFetchManager.emojiCache.clear();
    this.imageFetchManager.emojiFetching.clear();
    this.imageFetchManager.emojiFetchingStarted.clear();
    this.imageFetchManager.authorPhotoCache.clear();
    this.imageFetchManager.stickerCache.clear();
    this.textBitmapCache.clear();
    resetBidiLayoutCaches();
    this.superChatGradientCache.clear();
    this.dimensionCache.clear();
    this.activeMessagesByLane.clear();
    this.pendingQueue.clear();
    this.fallbackIngressQueue.clear();
    this.fallbackRecoveryFailed = false;
    this.pendingTranslations.length = 0;
    this.backlog.destroy();
    this.onStatusBarClick = null;
    this.translationStatusUnsubscribe?.();
    this.translationStatusUnsubscribe = null;
    this.translationService.destroy();
    this.resetSourceDetection();
    this.languageDetector?.destroy();
    this.languageDetector = null;
    this.channelMemory = null;
    // M7: Clean up offscreen observer and recovery poll
    this.stopOffscreenPoll();
    disconnectObserver(this.offscreenObserver);
    this.offscreenObserver = null;
    clearTextMeasurementCaches();
  }

  // ── Worker recovery / fallback ──────────────────────────────────────────

  /** Use the actual Worker freeze time while the original pause is still open. */
  private adoptWorkerPauseStart(messages: readonly WorkerRecoveryMessage[], now: number): void {
    const pause = this.fallbackPause;
    if (!pause || pause.elapsedMs !== undefined || this.pausedAt !== pause.startedAt) return;
    const frozen = messages.find(({ activeMotion }) => activeMotion?.isPaused)?.activeMotion;
    if (!frozen) return;
    const at = frozen.effectiveNowEpochMs - performance.timeOrigin;
    if (at > pause.startedAt && at <= now) this.pauseState.pausedAt = at;
  }

  /** Rebase a frozen Worker plan once before restoring it or retaining it for a retry. */
  private rebaseWorkerMotion(
    saved: WorkerRecoveryMotion,
    nowEpochMs: number
  ): WorkerRecoveryMotion {
    let shift = nowEpochMs - saved.effectiveNowEpochMs;
    // A return while waiting may have released a pre-existing pause. Charge only
    // the part it did not cover, leaving the transfer itself frozen.
    const pause = this.fallbackPause;
    if (pause?.elapsedMs !== undefined) {
      const elapsed = saved.effectiveNowEpochMs - saved.startEpochMs;
      const credit = pause.interval
        ? messagePauseAdjustment(
            { startTime: pause.startedAt - elapsed, duration: saved.durationMs, pausedDuration: 0 },
            pause.interval
          )
        : 0;
      // Frames processed before the Worker observed the pause are already
      // reflected in the snapshot's elapsed animation time.
      const frozenAt = saved.effectiveNowEpochMs - performance.timeOrigin;
      const deliveryLag = Math.max(0, frozenAt - pause.startedAt);
      shift -= Math.max(0, pause.elapsedMs - deliveryLag - credit);
    }
    return {
      ...saved,
      startEpochMs: saved.startEpochMs + shift,
      fadeStartEpochMs: saved.fadeStartEpochMs + shift,
      capturedAtEpochMs: nowEpochMs,
      effectiveNowEpochMs: nowEpochMs,
      isPaused: false,
    };
  }

  /** Restore a validated snapshot before rebuilding all current lane reservations. */
  private restoreWorkerActiveMessage(entry: WorkerRecoveryMessage): boolean {
    const saved = entry.activeMotion;
    if (!saved) return false;
    // Epoch clocks cross the Worker boundary; animation remains monotonic in this realm.
    const startTime = saved.startEpochMs - performance.timeOrigin;
    const fadeStartTime = saved.fadeStartEpochMs - performance.timeOrigin;
    // The Worker owned the image cache used by this active message.
    this.imageFetchManager.prefetchImages(entry.message);
    const motion = motionPlanFromMessage(
      {
        startTime,
        pausedDuration: 0,
        startX: saved.startX,
        width: saved.width,
        duration: saved.durationMs,
      },
      saved.mode,
      saved.viewportWidthPx,
      saved.exitPaddingPx
    );
    const translationGeneration = this.translationConfigurationGeneration;
    // Reflow from the old motion plan using the current edit's actual dimensions.
    const geometry = saved.replacedAfterSnapshot
      ? this.estimateTranslatedDimensions(entry.message, null)
      : saved;
    this.messageActivator.activate(
      entry.message,
      startTime,
      geometry.width,
      geometry.height,
      saved.y,
      {
        onActivated: (message) => {
          message.motion = motion;
          message.trackDrops = saved.trackDrops ?? entry.trackDrops;
          message.fadeStartTime = fadeStartTime;
          message.wasPresented =
            saved.wasPresented === true || entry.presentationAccounting === 'reported';
          if (saved.hasUndrawnPayload) message.hasUndrawnPayload = true;
          message.presentationAccountingUnknown = entry.presentationAccounting === 'unknown';
          message.slotCount = saved.laneSlotCount;
          this.activeMessages.push(message);
        },
        // The Worker has already reported this activation.
        onMessageRendered: () => {},
        onTranslationResult: (message, text) => {
          this.queueTranslationResult(message, text, translationGeneration);
        },
      },
      saved.durationMs,
      saved.startX,
      saved.laneIndex,
      0,
      saved.speedTier
    );
    return true;
  }

  /**
   * Replace the current canvas with a new one and acquire a fresh 2D context.
   * Used when the original canvas is unrecoverable (transferred to a dead
   * OffscreenCanvas after GPU reset or Worker crash).
   *
   * The new canvas is inserted at the same DOM position and inherits the
   * CSS size of the original. Returns true if successful.
   */
  private replaceCanvas(): boolean {
    const container = this.overlay.getContainer();
    if (!container || !this.canvas) return false;

    this.canvas.remove();

    const newCanvas = document.createElement('canvas');
    const dims = this.overlay.getDimensions();
    if (dims) {
      newCanvas.style.width = `${dims.width}px`;
      newCanvas.style.height = `${dims.height}px`;
      const dpr = window.devicePixelRatio || 1;
      newCanvas.width = dims.width * dpr;
      newCanvas.height = dims.height * dpr;
    }
    newCanvas.style.cssText = CANVAS_CSS;
    newCanvas.setAttribute('aria-hidden', 'true');
    container.appendChild(newCanvas);
    this.canvas = newCanvas;

    const ctx = newCanvas.getContext('2d', { desynchronized: true });
    if (!ctx) return false;
    this.superChatGradientCache.clear();

    newCanvas.addEventListener('contextlost', (e: Event) => {
      e.preventDefault();
      this.ctx = null;
      log.warn('renderer.canvas.context-lost', {
        reason: 'runtime',
      });
    });
    newCanvas.addEventListener('contextrestored', () => this.handleContextRestored());
    this.ctx = ctx;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Re-initialize offscreen observer for the new canvas — the old observer
    // still referenced the removed canvas and would fail to detect offscreen state.
    this.setupOffscreenObserver(newCanvas);

    log.info('renderer.fallback.started', {
      reason: 'main-thread',
    });
    return true;
  }

  /**
   * Gracefully degrade from Worker-mode to main-thread rendering.
   * Called when the Worker is unrecoverable (dead or canvas context lost).
   */
  fallbackToMainThread(reason: string): void {
    if (this._destroyed || this.fallbackInProgress || this.retiringForRestart) return;
    this.fallbackInProgress = true;
    // Atomically stop routing new ingress to the failed Worker. snapshotMessages
    // still uses the retained Worker reference while new messages enter the
    // bounded fallbackIngressQueue.
    this.fallbackPause = this.pausedAt === null ? null : { startedAt: this.pausedAt };
    this.workerManager.freezeForFallback();
    log.info('renderer.fallback.started', { reason });
    const snapshot = this.workerManager.snapshotMessages();
    this.fallbackSnapshot = snapshot;
    void snapshot
      .then((messages) => {
        if (this._destroyed || this.retiringForRestart) return;

        this.workerManager.destroy();
        this.workerManager.setActive(false);
        this.imageFetchManager.updateConfig(this.settings, null);

        const replacedCanvas = this.replaceCanvas();
        const now = performance.now();
        this.adoptWorkerPauseStart(messages, now);
        const recovered = this.mergeRecoveredMessages(messages, this.drainFallbackIngress(), now);
        if (!replacedCanvas) {
          for (const entry of recovered) {
            this.enqueueFallbackIngress(
              entry.message,
              entry.trackDrops,
              entry.presentationAccounting,
              entry.activeMotion
            );
          }
          this.fallbackRecoveryFailed = true;
          log.warn('renderer.fallback.failed', {
            reason: 'could-not-replace-canvas',
          });
          return;
        }
        this.fallbackRecoveryFailed = false;
        this.observability.setFrameTimingAvailable(true);
        releaseCardPlans(this.activeMessages);
        this.activeBidiPlans.clear();

        this.activeMessages.length = 0;
        this.activeMessagesByLane.clear();
        this.pendingQueue.clear();
        this.backlog.resetVisualState();
        clearTextMeasurementCaches();
        this.textBitmapCache.clear();
        this.dimensionCache.clear();
        for (const bucket of this.farOpacityBuckets) bucket.length = 0;
        for (const bucket of this.midOpacityBuckets) bucket.length = 0;
        for (const bucket of this.nearOpacityBuckets) bucket.length = 0;

        const dims = this.overlay.getDimensions();
        this.entryPacing.clear();
        this.drainCursors.clear();
        this.drainResumePriority = undefined;
        this.higherPrioritySuccesses = 0;
        if (dims) {
          this.laneAllocator.reset(dims, this.pausedAt ?? now);
        }
        this.laneAllocator.resetBatch(this.pausedAt ?? now);

        for (const entry of recovered) {
          if (this.restoreWorkerActiveMessage(entry)) continue;
          this.enqueueMessage(entry.message, entry.trackDrops, entry.presentationAccounting);
        }
        if (dims && this.activeMessages.length > 0) this.reflowActiveMessages(dims);
        // Close the transition before yielding to another microtask. Any
        // ingress queued after the snapshot continuation will now enter the
        // restored main-thread queue directly instead of a stranded buffer.
        for (const entry of this.drainFallbackIngress()) {
          if (
            entry.message.actionType === 'replace' &&
            this.replaceMainThreadMessage(entry.message)
          ) {
            continue;
          }
          this.enqueueMessage(entry.message, entry.trackDrops, entry.presentationAccounting);
        }
        this.fallbackInProgress = false;
        this.idleSince = null;
        this.startRenderLoop();

        log.info('renderer.fallback.complete', { restoredMessages: messages.length });
      })
      .catch((error: unknown) => {
        this.fallbackRecoveryFailed = true;
        log.warn('renderer.fallback.failed', {
          reason: 'message-snapshot-failed',
          error: String(error),
        });
      })
      .finally(() => {
        if (this.fallbackSnapshot === snapshot) {
          this.fallbackSnapshot = null;
          this.fallbackPause = null;
        }
        this.fallbackInProgress = false;
      });
  }

  // ── Canvas context loss / restoration ───────────────────────────────────

  /**
   * C1: Handle canvas context restoration after GPU crash / driver reset.
   * Re-acquires the 2D context and resumes rendering. Without this listener,
   * context loss permanently disables the renderer until page reload.
   */
  private handleContextRestored(): void {
    if (!this.canvas) return;

    // When the canvas was transferred to OffscreenCanvas (Worker mode),
    // getContext('2d') will always return null — control was permanently
    // transferred. Fall back to main-thread rendering with a fresh canvas.
    if (this.workerManager.isActive) {
      log.warn('renderer.canvas.context-lost-while-worker', {
        reason: 'worker-mode',
      });
      this.fallbackToMainThread('gpu-reset-worker');
      return;
    }

    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      log.warn('renderer.canvas.context-restore-failed', {
        reason: 'get-context-returned-null',
      });
      return;
    }
    this.superChatGradientCache.clear();
    this.ctx = ctx;
    // Restore DPR transform that was lost with the context
    const dims = this.overlay?.getDimensions();
    if (dims && this.canvas) {
      this.lastDpr = applyDevicePixelRatio(this.canvas, ctx, dims);
    }
    log.info('renderer.canvas.context-restored');
    // Restart the render loop if it was stopped
    if (!this.isPaused && !this.isVideoPaused) {
      this.startRenderLoop();
    }
  }

  // ── Status bar rendering ────────────────────────────────────────────────

  private renderStatusBar(
    ctx: CanvasRenderingContext2D,
    dims: { width: number; height: number }
  ): void {
    const status = this.connectionStatus;
    if (status === 'connected') {
      // CONNECTED: only a small dot, subtle
      this.renderStatusDot(ctx, dims);
      return;
    }
    // DISCONNECTED is rendered as a real button so only the action itself,
    // not the full-size canvas, can intercept pointer and keyboard input.
    if (status === 'disconnected') return;

    // All other states: pill with dot + text
    const colors = statusBarLayout.colors[status];
    const message = this.getStatusMessage(status);

    const { fontSize, paddingX, paddingY, bottomOffset, pillRadius, dotRadius, dotGap } =
      statusBarLayout;
    const font = getFontString(fontSize, 'normal', this.settings.fontFamily);
    ctx.save();
    ctx.font = font;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left'; // dot + text layout

    const textWidth = ctx.measureText(message).width;
    const dotTotalWidth = dotRadius * 2 + dotGap;
    const boxW = dotTotalWidth + textWidth + paddingX * 2;
    const boxH = fontSize * 1.5 + paddingY * 2;
    const boxX = (dims.width - boxW) / 2;
    const boxY = dims.height - boxH - bottomOffset;

    // Pill background
    ctx.fillStyle = colors.bg;
    drawRoundRect(ctx, boxX, boxY, boxW, boxH, pillRadius);
    ctx.fill();

    // Status dot
    const dotX = boxX + paddingX + dotRadius;
    const dotY = boxY + boxH / 2;
    ctx.fillStyle = colors.dot;
    ctx.beginPath();
    ctx.arc(dotX, dotY, dotRadius, 0, Math.PI * 2);
    ctx.fill();

    // Text
    ctx.fillStyle = colors.text;
    ctx.fillText(message, dotX + dotRadius + dotGap, boxY + boxH / 2);

    ctx.restore();
  }

  /** Renders only a small colored dot for CONNECTED state. */
  private renderStatusDot(
    ctx: CanvasRenderingContext2D,
    dims: { width: number; height: number }
  ): void {
    const { dotRadius, bottomOffset, fontSize, paddingY } = statusBarLayout;
    const colors = statusBarLayout.colors.connected;
    const boxH = fontSize * 1.5 + paddingY * 2;
    const x = dims.width / 2;
    const y = dims.height - boxH - bottomOffset + boxH / 2;

    ctx.save();
    ctx.fillStyle = colors.dot;
    ctx.globalAlpha = DISCONNECTED_DOT_ALPHA; // subtle when connected
    ctx.beginPath();
    ctx.arc(x, y, dotRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private getStatusMessage(status: ConnectionStatus): string {
    switch (status) {
      case 'connecting':
        return t('status.connecting');
      case 'degraded':
        return t('status.unstable');
      case 'disconnected':
        return t('status.disconnected');
      case 'standby':
        return t('status.waiting');
      default:
        return '';
    }
  }
  /** Get the current EMA-smoothed message rate (msg/s) for adaptive polling. */
  getBurstEmaRate(): number {
    return this.burstDetector.getEmaRate();
  }

  /** Whether the renderer is in replay (VOD) mode. */
  get isReplayMode(): boolean {
    return this.replayMode;
  }

  /** Preserve the configured visible size; viewport changes only change capacity. */
  private getEffectiveFontSize(): number {
    return this.settings.fontSize;
  }

  private updateSharedSettings(
    settings: OverlaySettings,
    options: { resetState?: boolean } = {}
  ): void {
    // Capture previous values for change detection
    const prev = {
      safeTop: this.settings.safeTop,
      safeBottom: this.settings.safeBottom,
      fontSize: this.settings.fontSize,
      fontWeight: this.settings.fontWeight,
      fontFamily: this.settings.fontFamily,
      laneSpacing: this.settings.laneSpacing,
      outlineWidthPx: this.settings.outline.enabled ? this.settings.outline.widthPx : 0,
    };

    this.settings = settings;
    this.observability.setShowDebug(settings.showDebugOverlay);
    this.burstDetector.updateThresholds({
      burstSampleWindow: settings.burstSampleWindow,
      burstElevatedThreshold: settings.burstElevatedThreshold,
      burstHighThreshold: settings.burstHighThreshold,
      burstExtremeThreshold: settings.burstExtremeThreshold,
    });
    this.authorRateLimiter.updateConfig({
      preset: settings.authorRateLimit,
    });

    // Font change invalidates cached text measurements (LRU width cache).
    // Must clear before lane allocator reset to ensure laneHeight recalculation
    // uses fresh font metrics.
    const fontChanged =
      settings.fontSize !== prev.fontSize ||
      settings.fontWeight !== prev.fontWeight ||
      settings.fontFamily !== prev.fontFamily;

    this.laneAllocator.updateFontMetrics(
      this.getEffectiveFontSize(),
      settings.fontWeight,
      settings.fontFamily,
      settings.laneSpacing,
      settings.outline.enabled ? settings.outline.widthPx : 0
    );
    this.laneAllocator.updatePlacementPolicy(
      settings.headwayGapRatio,
      settings.exitPaddingPx,
      settings.scrollDurationMaxMs
    );

    if (fontChanged) {
      clearTextMeasurementCaches();
    }

    // Propagate safe-zone changes to lane allocator even without full reset.
    // This ensures new lane placements use the correct Y positions immediately.
    const safeZoneChanged =
      settings.safeTop !== prev.safeTop || settings.safeBottom !== prev.safeBottom;
    this.laneAllocator.updateSafeZone(settings.safeTop, settings.safeBottom);

    if (options.resetState) {
      this.resetState();
      this.laneAllocator.reset(this.overlay.getDimensions());
      return;
    }

    // Safe zone changes affect lane count (usable height), so recalculate.
    if (safeZoneChanged || this.laneAllocator.isEmpty()) {
      this.laneAllocator.reset(this.overlay.getDimensions());
    }
  }
  private getEffectiveSpeedPxPerSec(): number {
    const baseSpeed = this.settings.speedPxPerSec;

    // Replay (VOD): use base speed only — burst adaptation would distort
    // exact videoOffsetMs-based timing from ReplayChatSource.
    if (this.replayMode) return Math.max(1, baseSpeed);

    let speed = baseSpeed;

    const emaRate = this.burstDetector.getEmaRate();
    if (emaRate > this.settings.speedBoostThreshold) {
      const emaMultiplier =
        1 +
        Math.min(
          (emaRate - this.settings.speedBoostThreshold) / this.settings.speedBoostDenom,
          this.settings.speedBoostMax
        );
      speed *= emaMultiplier;
    }

    const burstLevel = this.burstDetector.getLevel();
    return Math.max(1, speed * rendererLayout.burstSpeedMultiplier[burstLevel]);
  }

  /** High and extreme bursts subdivide the normal row pitch into two and four slots. */
  getLaneDensityFactor(): number {
    const burstLevel = this.burstDetector.getLevel();
    return CanvasRenderer.LANE_DENSITY_BY_BURST[burstLevel];
  }

  /** Reset the grid when the burst level changes. The caller initiates reflow
   * in the renderer that owns the active messages. */
  private applySharedLaneDensityIfChanged(): boolean {
    const newFactor = this.getLaneDensityFactor();
    if (newFactor === this.currentLaneDensityFactor) return false;
    this.currentLaneDensityFactor = newFactor;
    this.laneAllocator.updateLaneDensityFactor(newFactor);
    this.laneAllocator.reset(this.overlay.getDimensions());
    return true;
  }
  private isMessageAllowed(message: ChatMessage): boolean {
    // Count every incoming message regardless of outcome for accurate
    // drop-rate accounting. Previously onVideoPaused drops skipped
    // onMessageReceived(), freezing the denominator and inflating the ratio.
    this.observability.onMessageReceived();

    // H1: Buffer messages during video pause instead of dropping them.
    // The pause owner retains a bounded batch for CanvasRenderer to replay.
    if (this.pauseState.bufferIfVideoPaused(message)) {
      this.observability.onMessageDropped('video_paused');
      return false;
    }

    // Replay (VOD): messages carry exact videoOffsetMs timing — burst
    // detection and rate limiting are meaningless for historical data.
    if (!this.replayMode) {
      this.burstDetector.onMessageReceived();

      const priority = CanvasRenderer.getMessagePriority(message);
      if (
        !this.authorRateLimiter.allow(message.author ?? 'anonymous', priority, message.authorType)
      ) {
        log.debug('renderer.message.drop', {
          reason: 'rate_limited',
          author: message.author,
          kind: message.kind,
        });
        this.observability.onMessageDropped('rate_limited');
        return false;
      }
    }
    return true;
  }

  /**
   * Check whether anti-block is currently throttling new messages.
   *
   * Uses a gradual probabilistic throttle instead of a binary gate.
   * At ≥95% lane utilization the acceptance probability approaches 0%,
   * at ≤90% it approaches 100%. This prevents the on/off oscillation
   * pattern that a binary threshold causes when utilization hovers near 95%.
   */
  private isAntiBlockActive(): boolean {
    const utilization = this.laneAllocator.getUtilization();
    if (utilization < 1 - ANTI_BLOCK_FREE_RATIO) return false;
    const acceptProb = (1 - utilization) / ANTI_BLOCK_FREE_RATIO;
    return Math.random() >= acceptProb;
  }

  /** Compute priority score for a chat message (higher = more important, rendered first). */
  static getMessagePriority(message: ChatMessage): number {
    return getMessagePriority(message);
  }
  getLaneCount(): number {
    return this.laneAllocator.getLaneCount();
  }
  getMsSinceLastRenderActivity(now = performance.now()): number {
    return Math.max(0, now - this.lastRenderActivity);
  }
  private computePendingQueueIntervals(): number[] {
    const msgs = this.getPendingQueueMessages();
    if (msgs.length < 2) return [];
    const intervals: number[] = [];
    for (let i = 1; i < msgs.length; i++) {
      // oxlint-disable-next-line typescript/no-non-null-assertion -- both adjacent indices are inside the bounded loop.
      const delta = msgs[i]!.timestamp - msgs[i - 1]!.timestamp;
      if (delta >= 0) intervals.push(delta);
    }
    return intervals;
  }

  setUserPaused(paused: boolean): void {
    if (!this.pauseState.setUserPaused(paused)) return;
    if (paused) {
      this.userPauseEffects();
    } else if (!this.isPaused && !this.isVideoPaused) {
      this.finishPauseAccounting();
      this.userResumeEffects();
    }
  }

  pause(): void {
    if (!this.pauseState.beginVisibilityPause()) return;
    this.burstDetector.pause();
    this.pauseEffects();
    log.debug('renderer.paused', { reason: this.isVideoPaused ? 'video' : 'visibility' });
  }

  resume(): void {
    if (this.retiringForRestart || !this.isPaused) return;
    const intervals = this.computePendingQueueIntervals();
    if (intervals.length > 0) this.burstDetector.resumeWithSamples(intervals);
    else this.burstDetector.resume();
    this.pauseState.endVisibilityPause();
    if (!this.isVideoPaused) this.resumeAfterSystemPause();
  }

  private resumeAfterSystemPause(): void {
    if (this.isUserPaused) {
      this.systemResumeWhileUserPausedEffects();
      return;
    }
    this.finishPauseAccounting();
    this.resumeEffects();
    log.debug('renderer.resumed');
  }

  pauseForVideo(): void {
    if (!this.pauseState.beginVideoPause()) return;
    if (!this.isPaused) this.pause();
  }

  resumeForVideo(): void {
    if (this.retiringForRestart || !this.pauseState.endVideoPause()) return;
    if (document.visibilityState === 'visible') {
      if (this.isPaused) this.resume();
      else this.resumeAfterSystemPause();
    }
    const buffered = this.pauseState.takeVideoBuffer();
    if (buffered.length > 0) this.flushVideoMessages(buffered);
  }

  private finishPauseAccounting(): void {
    const interval = this.pauseState.finish(this.settings.maxMessageAgeMs);
    if (!interval) return;
    this.finishFallbackPause(interval);
    this.applyPausedDuration(interval);
    this.laneAllocator.shiftAll(interval.durationMs);
  }

  private finishFallbackPause(interval?: PauseInterval): void {
    const pause = this.fallbackPause;
    if (!pause || pause.elapsedMs !== undefined) return;
    pause.elapsedMs = interval?.elapsedMs ?? Math.max(0, performance.now() - pause.startedAt);
    if (interval) pause.interval = interval;
  }

  clearPausedDuration(): void {
    this.pauseState.clearElapsed();
    if (this.pausedAt === null) this.finishFallbackPause();
    this.workerManager.clearPausedDuration();
  }
  resetAllocator(dims: OverlayDimensions | null): void {
    this.laneAllocator.reset(dims, this.pausedAt ?? performance.now());
  }
  resetBurstDetector(): void {
    this.burstDetector.resume();
  }
  // Frames can finish a cooldown, but cannot make an entirely deferred queue smaller.
  private needsBacklogResume(): boolean {
    return this.backlogPaused && this.backlog.shouldToggle(this.getQueueLength(), this.settings);
  }

  private wakeForBacklogResume(): void {
    if (!this.workerManager.isActive && this.needsBacklogResume()) this.startRenderLoop();
  }

  private updateBacklogPause(): void {
    this.backlog.update(this.getQueueLength(), this.settings);
  }
  destroy(): void {
    this.releaseTextMeasureCallback?.();
    this.releaseTextMeasureCallback = null;
    this.pauseState.destroy();
    this.burstDetector.destroy();
    this.authorRateLimiter.destroy();
    this.observability.destroy();
    this.destroyResources();
    log.debug('renderer.destroyed');
  }
}
