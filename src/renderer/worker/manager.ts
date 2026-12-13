// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * RenderWorkerManager — manages OffscreenCanvas Web Worker lifecycle
 * for off-main-thread rendering in CanvasRenderer.
 *
 * Handles worker init, bounded message sending,
 * settings sync, translation dispatch, burst speed computation,
 * and worker destruction.
 *
 * Extracted from CanvasRenderer for single-responsibility separation.
 */

import type { AccessibleChatMessage, ChatMessage, OverlaySettings } from '@app-types';
import type { Overlay } from '@app/overlay';
import { createWorkerUrl, workerSupported } from '@platform/worker-factory';
import type { PresentationAccounting } from '@renderer/renderer-contracts';
import { createLogger } from '@util/logging';
import type { ObservabilityReporter } from '@util/observability';

import {
  buildPartialWorkerConfig,
  sendClearStateToWorker,
  sendSetPausedToWorker,
  sendUpdateConfigToWorker,
} from './common';
import { serializeWorkerMessage } from './message-serializer';
import {
  isValidWorkerBatchAdmissionPrefix,
  isValidWorkerBatchReceipt,
  isValidWorkerCapacityUpdate,
  isValidWorkerClearStateAck,
  isValidWorkerErrorMessage,
  isValidWorkerMessageSnapshot,
  isValidWorkerStatsMessage,
  MAX_ADD_MESSAGES_PER_BATCH,
} from './protocol-guards';
import {
  WORKER_DROP_REASONS,
  type WorkerActiveMotion,
  type WorkerBatchAdmissionPrefix,
  type WorkerBatchReceipt,
  type WorkerCapacityUpdate,
  type WorkerConfig,
  type WorkerDropReasonCounts,
  type WorkerMessageGeometry,
  type WorkerMotionSnapshot,
  type WorkerStatsMessage,
} from './types';

type DimensionResult = { width: number; height: number };
type TranslatedDimensionResult = DimensionResult & { translationHeight: number };

export interface WorkerInitResult {
  started: boolean;
  /** True once control of the HTML canvas has been permanently transferred. */
  canvasTransferred: boolean;
}

export interface WorkerRecoveryMessage {
  message: ChatMessage;
  trackDrops: boolean;
  /** Present only for a validated, current-epoch active Worker message. */
  activeMotion?: WorkerRecoveryMotion;
  /** Prior first-draw credit, or uncertainty when recovery could not establish it. */
  presentationAccounting?: PresentationAccounting;
}

export interface WorkerRecoveryMotion
  extends WorkerActiveMotion, Omit<WorkerMotionSnapshot, 'activeMotions'> {
  epoch: number;
}

interface RetainedWorkerMessage extends WorkerRecoveryMessage {
  batchSequence: number;
  epoch: number;
  locallyDeferred?: boolean;
  batchIndex?: number;
  admitted?: boolean;
}

interface DeferredWorkerMessage extends WorkerRecoveryMessage {
  id: string;
  priority: number;
  knownReplacement: boolean;
  epoch: number;
}

interface WorkerManagerDeps {
  settings: OverlaySettings;
  observability: ObservabilityReporter;
  estimateDimensions: (msg: ChatMessage) => DimensionResult;
  estimateTranslatedDimensions?: (
    msg: ChatMessage,
    translatedText: string
  ) => TranslatedDimensionResult;
  getMessagePriority: (msg: ChatMessage) => number;
  getEffectiveSpeedPxPerSec: () => number;
  onMessageDispatched?: (message: ChatMessage, id: string) => void;
  onMessageReleased?: (message: ChatMessage, id: string) => void;
  onStats?: (stats: WorkerStatsMessage) => void;
}

const log = createLogger('RenderWorkerManager');

export class RenderWorkerManager {
  /** WorkerConfig keys subset of OverlaySettings for cross-thread transfer; legacy font preferences stay in storage. */
  static readonly WORKER_CONFIG_KEYS = [
    'speedPxPerSec',
    'fontSize',
    'fontWeight',
    'fontFamily',
    'opacity',
    'laneSpacing',
    'safeTop',
    'safeBottom',
    'maxConcurrentMessages',
    'danmakuMode',
    'backlogSpeedMultiplier',
    'depthLayersEnabled',
    'depthFarSpeedMul',
    'depthNearSpeedMul',
    'depthFarOpacityMul',
    'motionBlurEnabled',
    'motionBlurAlpha',
    'backlogOpacityMultiplier',
    'fadeDurationMs',
    'modOwnerDurationMultiplier',
    'superChatOpacity',
    'superChatLayout',
    'superChatMaxBodyLines',
    'membershipMaxBodyLines',
    'showAuthor',
    'backgroundColors',
    'showSuperChatAmount',
    'translationEnabled',
    'translationMode',
    'exitPaddingPx',
    'scrollDurationMinMs',
    'scrollDurationMaxMs',
    'topBottomDurationMs',
    'queueMaxSize',
    'maxMessageAgeMs',
    'headwayGapRatio',
    'emojiCacheMb',
    'photoCacheMb',
    'stickerCacheMb',
    'textCacheMb',
    'emojiFetchLimit',
    'emojiFetchTimeoutMs',
    'failedEmojiRetryMins',
    'staggerMaxDelayMs',
    'staggerMediumDelayMs',
    'ignoreReducedMotion',
    'preserveUserColor',
    'backgroundQueueMax',
    'translationBatchSize',
  ] as const satisfies readonly (keyof OverlaySettings & keyof WorkerConfig)[];
  /**
   * Build a flat, serializable config object from OverlaySettings.
   * Only includes keys needed by the render worker.
   */
  static buildWorkerConfig(settings: OverlaySettings): WorkerConfig {
    return {
      speedPxPerSec: settings.speedPxPerSec,
      fontSize: settings.fontSize,
      fontWeight: settings.fontWeight,
      fontFamily: settings.fontFamily,
      opacity: settings.opacity,
      laneSpacing: settings.laneSpacing,
      safeTop: settings.safeTop,
      safeBottom: settings.safeBottom,
      maxConcurrentMessages: settings.maxConcurrentMessages,
      danmakuMode: settings.danmakuMode,
      backlogSpeedMultiplier: settings.backlogSpeedMultiplier,
      depthLayersEnabled: settings.depthLayersEnabled,
      depthFarSpeedMul: settings.depthFarSpeedMul,
      depthNearSpeedMul: settings.depthNearSpeedMul,
      depthFarOpacityMul: settings.depthFarOpacityMul,
      motionBlurEnabled: settings.motionBlurEnabled,
      motionBlurAlpha: settings.motionBlurAlpha,
      backlogOpacityMultiplier: settings.backlogOpacityMultiplier,
      fadeDurationMs: settings.fadeDurationMs,
      modOwnerDurationMultiplier: settings.modOwnerDurationMultiplier,
      superChatOpacity: settings.superChatOpacity,
      superChatLayout: settings.superChatLayout,
      superChatMaxBodyLines: settings.superChatMaxBodyLines,
      membershipMaxBodyLines: settings.membershipMaxBodyLines,
      showAuthor: settings.showAuthor,
      showSuperChatAmount: settings.showSuperChatAmount,
      translationEnabled: settings.translationEnabled,
      translationMode: settings.translationMode,
      exitPaddingPx: settings.exitPaddingPx,
      scrollDurationMinMs: settings.scrollDurationMinMs,
      scrollDurationMaxMs: settings.scrollDurationMaxMs,
      topBottomDurationMs: settings.topBottomDurationMs,
      queueMaxSize: settings.queueMaxSize,
      maxMessageAgeMs: settings.maxMessageAgeMs,
      headwayGapRatio: settings.headwayGapRatio,
      emojiCacheMb: settings.emojiCacheMb,
      photoCacheMb: settings.photoCacheMb,
      stickerCacheMb: settings.stickerCacheMb,
      textCacheMb: settings.textCacheMb,
      emojiFetchLimit: settings.emojiFetchLimit,
      emojiFetchTimeoutMs: settings.emojiFetchTimeoutMs,
      failedEmojiRetryMins: settings.failedEmojiRetryMins,
      staggerMaxDelayMs: settings.staggerMaxDelayMs,
      staggerMediumDelayMs: settings.staggerMediumDelayMs,
      ignoreReducedMotion: settings.ignoreReducedMotion,
      preserveUserColor: settings.preserveUserColor,
      backgroundQueueMax: settings.backgroundQueueMax,
      translationBatchSize: settings.translationBatchSize,
      outlineWidthPx: settings.outline.enabled ? settings.outline.widthPx : 0,
      outlineOpacity: settings.outline.enabled ? settings.outline.opacity : 0,
      authorColors: { ...settings.colors },
      backgroundColors: { ...settings.backgroundColors },
      color: settings.colors.normal,
      // Workers cannot access matchMedia — main thread relays the OS preference.
      reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      isReplayMode: false,
      translationGeneration: 0,
    };
  }

  private worker: Worker | null = null;
  private active = false;
  private _queueDepth = 0;
  private _activeMessageCount = 0;
  private _laneUtilization = 0;
  private lastWorkerTotalRendered = 0;
  private lastWorkerTotalPresented = 0;
  private lastWorkerTotalPresentationUnknown = 0;
  private lastWorkerTotalDrops = 0;
  private lastWorkerDropReasons: WorkerDropReasonCounts | null = null;
  private lastWorkerProcessedBatchSequence = 0;
  private lastWorkerReceiptSequence = 0;
  private latestWorkerPendingDepth = 0;
  private minimumWorkerPendingPriority: number | null = null;
  private currentEpoch = 0;
  private lastWorkerClearAckEpoch = 0;
  private lastWorkerActiveMessageIds = new Set<string>();
  private lastWorkerPendingMessageIds = new Set<string>();
  private readonly deps: WorkerManagerDeps;
  /** Original message and accounting state retained while the Worker owns rendering. */
  private readonly sentMessages = new Map<string, RetainedWorkerMessage>();
  /** Latest accepted translation text for resize-sensitive geometry estimation. */
  private readonly translatedMessages = new Map<string, string>();
  private nextBatchSequence = 0;
  private pendingBatchSequence = 0;
  /** State to restore if the currently pending batch cannot be posted. */
  private readonly pendingBatchPreviousStates = new Map<string, RetainedWorkerMessage | null>();
  private snapshotSequence = 0;
  private readonly unacknowledgedBatches = new Map<
    number,
    { count: number; epoch: number; saturationProbe: boolean }
  >();
  private readonly deferredIngress: DeferredWorkerMessage[] = [];
  /** Bounded dispatch preference; Worker drain owns actual successful service. */
  private higherPriorityIngressDispatches = 0;
  private messageSnapshotRequest: {
    requestId: number;
    epoch: number;
    knownMessages: Map<string, RetainedWorkerMessage>;
    resolve: (messages: WorkerRecoveryMessage[]) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  /** Unsubscribe function for overlay dimension changes, stored for cleanup. */
  private dimensionsUnsubscribe: (() => void) | null = null;
  /** Coalesces resize-driven geometry refreshes until main-thread caches are invalidated. */
  private resizeRemeasureScheduled = false;

  /** Callback to push structured text alternatives to the overlay's aria-live region. */
  private _liveRegionCallback: ((messages: AccessibleChatMessage[]) => void) | null = null;
  /** Callback invoked when the worker reaches an unrecoverable message-error state. */
  private _fatalErrorCallback: ((reason: string) => void) | null = null;

  /**
   * Batch of pending Worker messages collected in the current microtask turn.
   * Flushed atomically via queueMicrotask to reduce postMessage overhead
   * during chat bursts. Raw same-ID replacements are coalesced before serialization.
   */
  private pendingBatch: Array<{
    sourceMessage: ChatMessage;
    id: string;
    priority: number;
    trackDrops: boolean;
    presentationAccounting?: PresentationAccounting;
    batchSequence: number;
    epoch: number;
    saturationProbe: boolean;
  }> = [];
  private batchFlushScheduled = false;

  /** Ping/pong health check for detecting crashed or unresponsive workers. */
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastPongTime = 0;
  /** Whether the worker reported OffscreenCanvas context loss. */
  private _contextLost = false;
  /** Timestamp when the worker was started (used to detect init-time crashes). */
  private initTime = 0;
  private static readonly PING_INTERVAL_MS = 1000;
  private static readonly PONG_TIMEOUT_MS = 5000;
  /** Max time after init before the first pong must arrive. */
  private static readonly INIT_TIMEOUT_MS = 10000;

  constructor(deps: WorkerManagerDeps) {
    this.deps = deps;
  }

  get isActive(): boolean {
    return this.active;
  }

  /** Force-set the active state (used by fallback paths after Worker destruction). */
  setActive(active: boolean): void {
    this.active = active;
    if (active) {
      if (this.pendingBatch.length > 0) this.scheduleBatchFlush();
      this.drainDeferredIngress();
    }
  }

  get workerRef(): Worker | null {
    return this.worker;
  }

  get queueDepth(): number {
    return this._queueDepth;
  }

  get activeMessageCount(): number {
    return this._activeMessageCount;
  }

  get laneUtilization(): number {
    return this._laneUtilization;
  }

  /** Checks the latest object registered on Main, even before the Worker replies. */
  isCurrentMessage(id: string, message: ChatMessage): boolean {
    return this.sentMessages.get(id)?.message === message;
  }

  /**
   * Set the callback used to forward Worker live-region text snippets
   * to the overlay's aria-live region for screen reader access.
   */
  setLiveRegionCallback(callback: (messages: AccessibleChatMessage[]) => void): void {
    this._liveRegionCallback = callback;
  }

  /** Set the callback used to recover from an unrecoverable worker failure. */
  setFatalErrorCallback(callback: (reason: string) => void): void {
    this._fatalErrorCallback = callback;
  }

  /**
   * Whether the worker is responding to ping messages.
   * Returns false when the worker has not responded within PONG_TIMEOUT_MS
   * of the last ping, indicating a crashed or frozen worker thread.
   */
  isAlive(): boolean {
    // Worker was never initialized — not applicable, renderer uses main thread.
    if (!this.active) return true;
    // Worker was initialized but has been destroyed (e.g., after consecutive
    // message deserialization errors). It is dead and cannot render.
    if (!this.worker) return false;
    // Canvas context loss means the worker can no longer render, even
    // if it still responds to pings.
    if (this._contextLost) return false;
    // Grace period after init: allow the Worker time to send its first pong.
    // If the worker crashes during initialization (before the first pong),
    // we must eventually detect it — the init timeout covers this case.
    if (this.lastPongTime === 0) {
      return performance.now() - this.initTime < RenderWorkerManager.INIT_TIMEOUT_MS;
    }
    return performance.now() - this.lastPongTime < RenderWorkerManager.PONG_TIMEOUT_MS;
  }

  /** Start periodic ping/pong health checks with the worker. */
  private startPingPong(): void {
    this.stopPingPong();
    this.lastPongTime = 0;
    this.initTime = performance.now();
    this.pingTimer = setInterval(() => {
      if (this.worker) {
        this.worker.postMessage({ type: 'ping' });
      }
    }, RenderWorkerManager.PING_INTERVAL_MS);
  }

  /** Stop periodic ping/pong health checks. */
  private stopPingPong(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.lastPongTime = 0;
    this.initTime = 0;
  }

  /**
   * Attempt to create and initialize the OffscreenCanvas render worker.
   * Reports both startup success and whether canvas control was transferred.
   */
  init(
    canvas: HTMLCanvasElement,
    settings: OverlaySettings,
    overlay: Overlay,
    overrideWorkerUrl?: string | URL
  ): WorkerInitResult {
    let worker: Worker | null = null;
    let canvasTransferred = false;
    try {
      // Check Worker support BEFORE attempting URL construction.
      // In userscript IIFE builds, import.meta.url is mangled to {}.url
      // and Worker bundling is impossible. Skip early instead of relying
      // on the inner try/catch for URL construction failure.
      if (!workerSupported()) {
        log.debug('renderer.worker.unavailable', {
          reason: 'worker-unsupported-platform',
        });
        return { started: false, canvasTransferred };
      }

      if (typeof OffscreenCanvas === 'undefined') {
        log.debug('renderer.worker.unavailable', {
          reason: 'no-offscreen-canvas',
        });
        return { started: false, canvasTransferred };
      }

      const dims = overlay.getDimensions();
      if (
        !dims ||
        !Number.isFinite(dims.width) ||
        dims.width <= 0 ||
        !Number.isFinite(dims.height) ||
        dims.height <= 0
      ) {
        log.debug('renderer.worker.unavailable', {
          reason: 'invalid-overlay-dimensions',
        });
        return { started: false, canvasTransferred };
      }
      const dpr = window.devicePixelRatio || 1;
      const config = RenderWorkerManager.buildWorkerConfig(settings);

      // Resolve worker URL via platform-specific factory
      const workerUrl = overrideWorkerUrl ?? createWorkerUrl();

      // Construct before transfer so a synchronous failure leaves the original
      // canvas available to Main. A SecurityError alone cannot identify the
      // rejecting policy. Startup can also fail after construction.
      try {
        worker = new Worker(workerUrl, { type: 'module' });
      } catch (workerError: unknown) {
        const isSecurityError =
          workerError instanceof DOMException && workerError.name === 'SecurityError';
        if (isSecurityError) {
          log.info('renderer.worker.creation-denied', {
            reason: workerError.name,
            fallback: 'main',
          });
        } else {
          log.debug('renderer.worker.creation-failed', {
            error: String(workerError),
          });
        }
        return { started: false, canvasTransferred };
      }

      if (worker === null) throw new Error('Worker creation returned no instance');
      const w = worker;

      // Construction succeeded. The worker acknowledges readiness after init.
      // Apply DPR to canvas backing store BEFORE transferring to offscreen,
      // so the worker's OffscreenCanvas renders at native device resolution
      // instead of being browser-upscaled from CSS-pixel resolution.
      canvas.width = dims.width * dpr;
      canvas.height = dims.height * dpr;
      const offscreen = canvas.transferControlToOffscreen();
      canvasTransferred = true;

      let messageErrorCount = 0;
      let fatalErrorHandled = false;
      const MAX_MESSAGE_ERRORS = 3;
      const handleFatalError = (reason: string): void => {
        if (fatalErrorHandled || this.worker !== w) return;
        fatalErrorHandled = true;
        if (this._fatalErrorCallback) {
          this._fatalErrorCallback(reason);
        } else {
          this.destroy();
        }
      };

      w.onmessage = (e: MessageEvent) => {
        if (this.worker !== w) return;
        // Type guard: validate message shape before dispatch.
        // Malformed or foreign messages (e.g. from a stale worker after
        // recreation, or injected by a page-level listener) must not
        // cause undefined property access.
        const data = e.data;
        if (
          data === null ||
          typeof data !== 'object' ||
          !('type' in data) ||
          typeof (data as { type: unknown }).type !== 'string'
        ) {
          log.debug('renderer.worker.malformed-message', {
            data: String(data),
          });
          return;
        }
        const { type } = data as { type: string };
        switch (type) {
          case 'ready':
            log.info('renderer.worker.started');
            break;
          case 'stats':
            if (!isValidWorkerStatsMessage(data)) {
              log.debug('renderer.worker.malformed-stats');
              break;
            }
            this.applyWorkerStats(data);
            break;
          case 'batchReceipt':
            if (isValidWorkerBatchReceipt(data)) this.applyBatchReceipt(data);
            else log.debug('renderer.worker.malformed-batch-receipt');
            break;
          case 'batchAdmissionPrefix':
            if (isValidWorkerBatchAdmissionPrefix(data)) this.applyBatchReceipt(data);
            break;
          case 'capacityUpdate':
            if (isValidWorkerCapacityUpdate(data)) this.applyBatchReceipt(data);
            break;
          case 'clearStateAck':
            if (!isValidWorkerClearStateAck(data)) {
              log.debug('renderer.worker.malformed-clear-state-ack');
              break;
            }
            this.applyClearStateAck(data.epoch);
            break;
          case 'messageSnapshot': {
            if (!isValidWorkerMessageSnapshot(data)) {
              log.debug('renderer.worker.malformed-message-snapshot');
              break;
            }
            if (data.processedBatchSequence > this.nextBatchSequence) {
              log.debug('renderer.worker.message-snapshot-ahead');
              break;
            }
            const request = this.messageSnapshotRequest;
            if (!request || request.requestId !== data.requestId) break;
            clearTimeout(request.timer);
            this.messageSnapshotRequest = null;
            if (request.epoch !== this.currentEpoch) {
              request.resolve([]);
              break;
            }
            if (
              (data.epoch !== undefined && data.epoch !== request.epoch) ||
              !this.acceptsDrawTotals(
                data.totalRendered,
                data.totalPresented,
                data.totalPresentationUnknown
              )
            ) {
              request.resolve(this.takeKnownMessages(request.knownMessages));
              break;
            }
            if (
              data.totalRendered !== undefined &&
              data.totalRendered >= this.lastWorkerTotalRendered
            ) {
              const delta = data.totalRendered - this.lastWorkerTotalRendered;
              if (delta > 0) this.deps.observability.onMessagesRendered(delta);
              this.lastWorkerTotalRendered = data.totalRendered;
            }
            this.applyPresentationTotals(data.totalPresented, data.totalPresentationUnknown);
            request.resolve(
              this.takeSnapshotMessages(
                data.activeMessageIds,
                data.pendingMessageIds,
                data.processedBatchSequence,
                request.knownMessages,
                data.epoch === request.epoch ? data.motionSnapshot : undefined,
                request.epoch
              )
            );
            break;
          }
          case 'error':
            if (!isValidWorkerErrorMessage(data)) {
              log.debug('renderer.worker.malformed-error');
              break;
            }
            log.warn('renderer.worker.error', {
              error: data.error,
            });
            handleFatalError('worker-runtime-error');
            break;
          case 'pong':
            this.lastPongTime = performance.now();
            break;
          case 'contextLost':
            log.warn('renderer.worker.context-lost');
            this._contextLost = true;
            break;
          case 'liveRegionSnippets':
            if (this._liveRegionCallback) {
              this._liveRegionCallback(
                ((data as Record<string, unknown>).messages as AccessibleChatMessage[]) ?? []
              );
            }
            break;
        }
      };

      w.onerror = (err) => {
        if (this.worker !== w) return;
        log.warn('renderer.worker.error', {
          error: err.message || 'Worker script failed to load or execute',
        });
        err.preventDefault();
        handleFatalError('worker-load-error');
      };

      // Structured clone deserialization failures (malformed messages)
      // indicate a corrupted worker state. After N consecutive failures,
      // notify the renderer so it can replace the transferred canvas. If no
      // recovery callback is registered, destroy the worker directly.
      w.onmessageerror = () => {
        if (this.worker !== w) return;
        messageErrorCount++;
        log.warn('renderer.worker.message-deserialization-failed', {
          attempt: messageErrorCount,
          max: MAX_MESSAGE_ERRORS,
        });
        if (messageErrorCount === MAX_MESSAGE_ERRORS) {
          log.error('renderer.worker.max-message-errors', {
            limit: MAX_MESSAGE_ERRORS,
          });
          handleFatalError('worker-messageerror');
        }
      };

      w.postMessage(
        {
          type: 'init',
          canvas: offscreen,
          config,
          width: dims.width,
          height: dims.height,
          dpr,
        },
        [offscreen]
      );

      this.dimensionsUnsubscribe = overlay.onDimensionsChanged((d) => {
        if (d) {
          const currentDpr = window.devicePixelRatio || 1;
          w.postMessage({
            type: 'resize',
            width: d.width,
            height: d.height,
            dpr: currentDpr,
          });
          this.scheduleResizeRemeasure(w);
        }
      });

      this.worker = w;
      this.active = true;
      this.currentEpoch = 0;
      this.nextBatchSequence = 0;
      this.pendingBatchSequence = 0;
      this.lastWorkerReceiptSequence = 0;
      this.latestWorkerPendingDepth = 0;
      this.minimumWorkerPendingPriority = null;
      this.unacknowledgedBatches.clear();
      this.deferredIngress.length = 0;
      this.higherPriorityIngressDispatches = 0;
      this.resetWorkerStats();
      this.startPingPong();

      log.info('renderer.worker.initialized');
      return { started: true, canvasTransferred };
    } catch (error: unknown) {
      // Terminate any worker created before the failure to prevent leaks.
      // The explicit canvasTransferred result tells the caller whether the
      // original canvas remains usable for main-thread fallback.
      (worker as Worker)?.terminate();
      this.worker = null;
      this.active = false;
      this.dimensionsUnsubscribe?.();
      this.dimensionsUnsubscribe = null;
      this.stopPingPong();
      log.debug('renderer.worker.unavailable', {
        error: String(error),
      });
      return { started: false, canvasTransferred };
    }
  }

  /** Remeasure Worker-owned messages after resize-sensitive dimension caches clear. */
  private scheduleResizeRemeasure(worker: Worker): void {
    if (this.resizeRemeasureScheduled) return;
    this.resizeRemeasureScheduled = true;
    queueMicrotask(() => {
      this.resizeRemeasureScheduled = false;
      if (!this.active || this.worker !== worker) return;
      const retained = [...this.sentMessages.entries()].filter(
        ([, entry]) => entry.epoch === this.currentEpoch
      );
      const geometries: WorkerMessageGeometry[] = retained.map(([id, entry]) => {
        const translatedText = this.translatedMessages.get(id);
        const translatedGeometry =
          translatedText !== undefined
            ? this.deps.estimateTranslatedDimensions?.(entry.message, translatedText)
            : undefined;
        const geometry = translatedGeometry ?? this.deps.estimateDimensions(entry.message);
        return {
          id,
          width: geometry.width,
          height: geometry.height,
          ...(translatedGeometry !== undefined
            ? { translationHeight: translatedGeometry.translationHeight }
            : {}),
        };
      });
      worker.postMessage({ type: 'updateMessageGeometries', geometries });
    });
  }

  /**
   * Send a message to the render worker for display.
   * Serializes ChatMessage into lightweight cross-thread format.
   */
  sendToWorker(
    message: ChatMessage,
    msgId?: string,
    trackDrops = true,
    previousPresentation?: PresentationAccounting
  ): boolean {
    if (!this.active || !this.worker) return false;

    const priority = this.deps.getMessagePriority(message);
    const id = msgId ?? message.id ?? `${message.timestamp}-${Math.random()}`;
    const deferredForId = this.deferredIngress.find((entry) => entry.id === id);
    const isKnownReplacement =
      message.actionType === 'replace' &&
      (this.sentMessages.has(id) || deferredForId !== undefined);

    const retainedPresentation = isKnownReplacement
      ? (deferredForId?.presentationAccounting ?? this.sentMessages.get(id)?.presentationAccounting)
      : undefined;
    const presentationAccounting =
      retainedPresentation === 'reported'
        ? 'reported'
        : (previousPresentation ?? retainedPresentation);

    // A replacement still in the current local batch consumes the same queue
    // slot. Keep only its latest value before doing another cross-thread send.
    if (isKnownReplacement) {
      const localIndex = this.pendingBatch.findIndex((entry) => entry.id === id);
      if (localIndex >= 0) {
        return this.prepareMessageForBatch(
          message,
          id,
          priority,
          trackDrops,
          false,
          presentationAccounting,
          localIndex
        );
      }
    }

    const projectedWork = this.getProjectedWorkerWork();
    if (projectedWork < this.deps.settings.queueMaxSize) {
      return this.prepareMessageForBatch(
        message,
        id,
        priority,
        trackDrops,
        false,
        presentationAccounting
      );
    }

    // Keep paid/high-priority messages, one priority-zero opportunity, and
    // known replacements as bounded raw
    // ingress. They are serialized only when a receipt proves capacity or the
    // Worker reports that the next priority can displace a queued entry.
    if (isKnownReplacement || priority >= 40 || priority === 0) {
      const accepted = this.enqueueDeferredIngress({
        message,
        id,
        priority,
        knownReplacement: isKnownReplacement,
        trackDrops,
        ...(presentationAccounting ? { presentationAccounting } : {}),
        epoch: this.currentEpoch,
      });
      this.drainDeferredIngress();
      return accepted;
    }

    if (trackDrops) this.deps.observability.onMessageDropped('worker_backpressure');
    return false;
  }

  private prepareMessageForBatch(
    message: ChatMessage,
    id: string,
    priority: number,
    trackDrops: boolean,
    saturationProbe: boolean,
    presentationAccounting?: PresentationAccounting,
    replaceIndex = -1
  ): boolean {
    if (!this.active || !this.worker) return false;
    if (message.actionType === 'replace') this.translatedMessages.delete(id);

    if (replaceIndex < 0 && this.pendingBatch.length >= MAX_ADD_MESSAGES_PER_BATCH) {
      this.flushBatch();
      if (!this.active || !this.worker) return false;
    }

    if (this.pendingBatchSequence === 0) {
      this.nextBatchSequence = Math.min(Number.MAX_SAFE_INTEGER, this.nextBatchSequence + 1);
      this.pendingBatchSequence = this.nextBatchSequence;
    }
    if (!this.pendingBatchPreviousStates.has(id)) {
      this.pendingBatchPreviousStates.set(id, this.sentMessages.get(id) ?? null);
    }
    const previous = this.sentMessages.get(id);
    if (previous && previous.message !== message) {
      this.deps.onMessageReleased?.(previous.message, id);
    }
    this.sentMessages.set(id, {
      message,
      batchSequence: this.pendingBatchSequence,
      batchIndex: replaceIndex >= 0 ? replaceIndex : this.pendingBatch.length,
      epoch: this.currentEpoch,
      trackDrops,
      ...(presentationAccounting ? { presentationAccounting } : {}),
    });

    if (replaceIndex >= 0) {
      const previous = this.pendingBatch[replaceIndex];
      if (!previous) return false;
      this.pendingBatch[replaceIndex] = {
        sourceMessage: message,
        id,
        priority,
        trackDrops,
        ...(presentationAccounting ? { presentationAccounting } : {}),
        batchSequence: previous.batchSequence,
        epoch: previous.epoch,
        saturationProbe: previous.saturationProbe,
      };
      return true;
    }

    // ── Batch instead of immediate postMessage ──────────────────────
    // During chat bursts, multiple sendToWorker calls arrive in the same
    // microtask turn. Batching them into a single postMessage reduces
    // cross-thread overhead while keeping display latency to one microtask.
    this.pendingBatch.push({
      sourceMessage: message,
      id,
      priority,
      trackDrops,
      ...(presentationAccounting ? { presentationAccounting } : {}),
      batchSequence: this.pendingBatchSequence,
      epoch: this.currentEpoch,
      saturationProbe,
    });
    if (this.pendingBatch.length >= MAX_ADD_MESSAGES_PER_BATCH) this.flushBatch();
    else this.scheduleBatchFlush();
    return true;
  }

  private getProjectedWorkerWork(): number {
    let unacknowledged = 0;
    for (const batch of this.unacknowledgedBatches.values()) {
      if (batch.epoch === this.currentEpoch) unacknowledged += batch.count;
    }
    return this.latestWorkerPendingDepth + unacknowledged + this.pendingBatch.length;
  }

  private hasSaturationProbeInFlight(): boolean {
    if (this.pendingBatch.some((entry) => entry.saturationProbe)) return true;
    for (const batch of this.unacknowledgedBatches.values()) {
      if (batch.epoch === this.currentEpoch && batch.saturationProbe) return true;
    }
    return false;
  }

  private enqueueDeferredIngress(entry: DeferredWorkerMessage): boolean {
    const existingIndex = this.deferredIngress.findIndex((queued) => queued.id === entry.id);
    if (entry.knownReplacement && existingIndex >= 0) {
      this.deferredIngress[existingIndex] = entry;
      return true;
    }

    const capacity = Math.max(
      1,
      this.deps.settings.queueMaxSize + (this.deps.settings.maxConcurrentMessages ?? 0)
    );
    if (this.deferredIngress.length < capacity) {
      this.deferredIngress.push(entry);
      return true;
    }

    if (entry.priority === 0 && !entry.knownReplacement) {
      // At equal priority keep the newer source-eligible message. When every deferred
      // entry is paid, reserve one existing slot for ordinary service.
      const ordinaryIndex = this.deferredIngress.findIndex(
        (candidate) => !candidate.knownReplacement && candidate.priority === 0
      );
      const replaceIndex =
        ordinaryIndex >= 0
          ? ordinaryIndex
          : this.deferredIngress.findIndex((candidate) => !candidate.knownReplacement);
      const replaced = this.deferredIngress[replaceIndex];
      if (replaced) {
        if (replaced.trackDrops) this.deps.observability.onMessageDropped('worker_backpressure');
        this.deferredIngress.splice(replaceIndex, 1);
        this.deferredIngress.push(entry);
        return true;
      }
    }

    const rank = (candidate: DeferredWorkerMessage): number =>
      candidate.knownReplacement ? Number.MAX_SAFE_INTEGER : candidate.priority;
    let lowestIndex = 0;
    for (let index = 1; index < this.deferredIngress.length; index++) {
      const candidate = this.deferredIngress[index];
      const lowest = this.deferredIngress[lowestIndex];
      if (candidate && lowest && rank(candidate) < rank(lowest)) lowestIndex = index;
    }
    const lowest = this.deferredIngress[lowestIndex];
    const soleOrdinary =
      lowest?.priority === 0 &&
      this.deferredIngress.filter((candidate) => candidate.priority === 0).length === 1;
    if (!lowest || rank(entry) <= rank(lowest) || (soleOrdinary && entry.priority > 0)) {
      if (entry.trackDrops) this.deps.observability.onMessageDropped('worker_backpressure');
      return false;
    }
    if (lowest.trackDrops) this.deps.observability.onMessageDropped('worker_backpressure');
    this.deferredIngress.splice(lowestIndex, 1);
    this.deferredIngress.push(entry);
    return true;
  }

  private drainDeferredIngress(): void {
    if (!this.active || !this.worker || this.deferredIngress.length === 0) return;
    this.deferredIngress.sort((a, b) => {
      if (a.knownReplacement !== b.knownReplacement) return a.knownReplacement ? -1 : 1;
      return b.priority - a.priority;
    });

    while (this.deferredIngress.length > 0) {
      const projected = this.getProjectedWorkerWork();
      const ordinaryIndex = this.deferredIngress.findIndex(
        (entry) => !entry.knownReplacement && entry.priority === 0
      );
      let candidateIndex =
        ordinaryIndex >= 0 &&
        this.higherPriorityIngressDispatches >= 2 &&
        !this.deferredIngress[0]?.knownReplacement
          ? ordinaryIndex
          : 0;
      const candidate = this.deferredIngress[candidateIndex];
      if (!candidate) return;
      if (projected < this.deps.settings.queueMaxSize) {
        this.deferredIngress.splice(candidateIndex, 1);
        this.prepareMessageForBatch(
          candidate.message,
          candidate.id,
          candidate.priority,
          candidate.trackDrops,
          false,
          candidate.presentationAccounting
        );
        this.higherPriorityIngressDispatches =
          candidate.priority === 0 ? 0 : Math.min(2, this.higherPriorityIngressDispatches + 1);
        continue;
      }
      if (this.hasSaturationProbeInFlight()) return;
      const canDisplace = (entry: DeferredWorkerMessage): boolean =>
        entry.knownReplacement ||
        this.minimumWorkerPendingPriority === null ||
        entry.priority > this.minimumWorkerPendingPriority ||
        (entry.priority === 0 && this.minimumWorkerPendingPriority === 0);
      if (!canDisplace(candidate)) {
        // Ordinary gets the next real vacancy, but it must not prevent a paid
        // entry from displacing lower-priority Worker pending work meanwhile.
        candidateIndex = this.deferredIngress.findIndex(canDisplace);
        if (candidateIndex < 0) return;
      }
      const dispatch = this.deferredIngress[candidateIndex];
      if (!dispatch) return;
      this.deferredIngress.splice(candidateIndex, 1);
      this.prepareMessageForBatch(
        dispatch.message,
        dispatch.id,
        dispatch.priority,
        dispatch.trackDrops,
        true,
        dispatch.presentationAccounting
      );
      this.higherPriorityIngressDispatches =
        dispatch.priority === 0 ? 0 : Math.min(2, this.higherPriorityIngressDispatches + 1);
      return;
    }
  }

  /**
   * Schedule an atomic flush of all pending batch messages.
   * Uses queueMicrotask so messages collected in the current sync execution
   * context are dispatched together in one postMessage call.
   */
  private scheduleBatchFlush(): void {
    if (this.batchFlushScheduled || !this.worker) return;
    this.batchFlushScheduled = true;
    queueMicrotask(() => this.flushBatch());
  }

  /**
   * Serialize and flush the admitted raw batch in a single postMessage.
   */
  private flushBatch(): void {
    this.batchFlushScheduled = false;
    if (!this.active) return;
    const batch = this.pendingBatch.splice(0);
    const previousStates = new Map(this.pendingBatchPreviousStates);
    this.pendingBatchPreviousStates.clear();
    this.pendingBatchSequence = 0;
    if (batch.length === 0) return;
    const worker = this.worker;
    if (!worker) {
      this.discardPendingBatch(batch, previousStates);
      return;
    }

    const messages = batch.map((entry) => {
      const dimensions = this.deps.estimateDimensions(entry.sourceMessage);
      return serializeWorkerMessage({
        message: entry.sourceMessage,
        id: entry.id,
        dimensions,
        priority: entry.priority,
        burstSpeedMultiplier: this.computeBurstSpeedMultiplier(),
        settings: this.deps.settings,
        trackDrops: entry.trackDrops,
        ...(entry.presentationAccounting
          ? { presentationAccounting: entry.presentationAccounting }
          : {}),
      });
    });

    if (messages.length === 0) return;

    const workerMessage: Record<string, unknown> = {
      type: 'addMessages',
      messages,
      batchSequence: batch[0]?.batchSequence,
      epoch: batch[0]?.epoch,
    };
    const sequence = batch[0]?.batchSequence;
    if (sequence === undefined) return;
    this.unacknowledgedBatches.set(sequence, {
      count: messages.length,
      epoch: batch[0]?.epoch ?? this.currentEpoch,
      saturationProbe: batch.some((entry) => entry.saturationProbe),
    });
    try {
      worker.postMessage(workerMessage);
      for (const entry of batch) {
        this.deps.onMessageDispatched?.(entry.sourceMessage, entry.id);
      }
    } catch (error) {
      this.unacknowledgedBatches.delete(sequence);
      this.discardPendingBatch(batch, previousStates);
      log.warn('renderer.worker.batch-send-failed', { error: String(error) });
    }
  }

  /** Restore retained ownership when a raw batch cannot be posted. */
  private discardPendingBatch(
    batch: Array<{
      sourceMessage: ChatMessage;
      id: string;
      priority: number;
      trackDrops: boolean;
      batchSequence: number;
      epoch: number;
      saturationProbe: boolean;
    }>,
    previousStates: ReadonlyMap<string, RetainedWorkerMessage | null>
  ): void {
    const failedBatchSequence = batch[0]?.batchSequence;
    if (failedBatchSequence !== undefined) {
      for (const [id, previous] of previousStates) {
        const current = this.sentMessages.get(id);
        if (current?.batchSequence !== failedBatchSequence) continue;
        if (current && current.message !== previous?.message) {
          this.deps.onMessageReleased?.(current.message, id);
        }
        if (previous && previous.admitted !== false) {
          this.sentMessages.set(id, previous);
        } else {
          this.sentMessages.delete(id);
        }
      }
    }
  }

  /** Send a translation result to the render worker. */
  sendTranslation(
    msgId: string,
    translatedText: string | null,
    geometry: { width: number; height: number; translationHeight: number },
    translationGeneration = 0
  ): void {
    if (!this.worker) return;
    if (translatedText === null) this.translatedMessages.delete(msgId);
    else this.translatedMessages.set(msgId, translatedText);
    this.worker.postMessage({
      type: 'updateTranslation',
      id: msgId,
      translatedText,
      width: geometry.width,
      height: geometry.height,
      translationHeight: geometry.translationHeight,
      translationGeneration,
    });
  }

  /** Restore Worker-owned messages to their untranslated card geometry. */
  clearTranslations(
    estimateGeometry: (message: ChatMessage) => {
      width: number;
      height: number;
      translationHeight: number;
    },
    translationGeneration = 0
  ): void {
    if (!this.worker) return;
    for (const [id, retained] of this.sentMessages) {
      this.sendTranslation(id, null, estimateGeometry(retained.message), translationGeneration);
    }
  }

  /** Send updated settings to the render worker. */
  updateSettings(settings: OverlaySettings, translationGeneration = 0): void {
    const previous = this.deps.settings;
    const messageLayoutChanged =
      settings.fontSize !== previous.fontSize ||
      settings.fontWeight !== previous.fontWeight ||
      settings.fontFamily !== previous.fontFamily ||
      settings.outline.enabled !== previous.outline.enabled ||
      settings.outline.widthPx !== previous.outline.widthPx ||
      settings.superChatMaxBodyLines !== previous.superChatMaxBodyLines ||
      settings.superChatLayout !== previous.superChatLayout ||
      settings.membershipMaxBodyLines !== previous.membershipMaxBodyLines ||
      settings.showSuperChatAmount !== previous.showSuperChatAmount ||
      settings.translationMode !== previous.translationMode ||
      Object.keys(settings.backgroundColors).some(
        (key) =>
          settings.backgroundColors[key as keyof OverlaySettings['backgroundColors']] !==
          previous.backgroundColors[key as keyof OverlaySettings['backgroundColors']]
      ) ||
      Object.keys(settings.showAuthor).some(
        (key) =>
          settings.showAuthor[key as keyof OverlaySettings['showAuthor']] !==
          previous.showAuthor[key as keyof OverlaySettings['showAuthor']]
      );
    // Update the live settings reference so internal methods (backpressure
    // check in sendToWorker, burst speed in computeBurstSpeedMultiplier)
    // use current values, not the construction-time snapshot.
    this.deps.settings = settings;
    if (!this.active || !this.worker) return;

    const config: Partial<WorkerConfig> = {
      ...buildPartialWorkerConfig(settings, RenderWorkerManager.WORKER_CONFIG_KEYS),
      outlineWidthPx: settings.outline.enabled ? settings.outline.widthPx : 0,
      outlineOpacity: settings.outline.enabled ? settings.outline.opacity : 0,
      authorColors: { ...settings.colors },
      backgroundColors: { ...settings.backgroundColors },
      color: settings.colors.normal,
      reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      translationGeneration,
    };
    sendUpdateConfigToWorker({ worker: this.worker }, config);
    if (messageLayoutChanged) {
      const retained = [...this.sentMessages.entries()].filter(
        ([, entry]) => entry.epoch === this.currentEpoch
      );
      for (const [id, entry] of retained) {
        this.sendToWorker({ ...entry.message, actionType: 'replace' }, id, false);
      }
    }
  }

  /** Inform the render worker of a pause/resume state change (tab visibility or video). */
  setPaused(paused: boolean): void {
    if (!this.worker) return;
    sendSetPausedToWorker({ worker: this.worker }, paused);
  }

  /** Inform the render worker of a user-initiated pause (Space key). */
  setUserPaused(paused: boolean): void {
    this.worker?.postMessage({ type: 'setUserPaused', paused });
  }

  /** Send replay mode state to the worker. */
  sendReplayModeToWorker(isReplayMode: boolean): void {
    if (!this.worker) return;
    sendUpdateConfigToWorker({ worker: this.worker }, { isReplayMode });
  }

  /**
   * Relay OS reduced-motion preference change to the Worker.
   * Workers cannot access matchMedia — the main thread must push updates.
   */
  sendReducedMotion(reducedMotion: boolean): void {
    if (!this.worker) return;
    sendUpdateConfigToWorker({ worker: this.worker }, { reducedMotion });
  }

  /**
   * Clear the worker's renderer state (active messages, pending queue,
   * lane allocator) while preserving caches (text bitmaps, emoji, etc.).
   * Used by performOverlayRefresh to reset both main-thread and worker
   * state consistently.
   */
  clearState(): void {
    if (!this.worker) return;
    const pendingBatch = this.pendingBatch.splice(0);
    const previousStates = new Map(this.pendingBatchPreviousStates);
    this.pendingBatchPreviousStates.clear();
    this.pendingBatchSequence = 0;
    this.batchFlushScheduled = false;
    if (pendingBatch.length > 0) this.discardPendingBatch(pendingBatch, previousStates);
    this.deferredIngress.length = 0;
    this.higherPriorityIngressDispatches = 0;
    this.releaseAllSentMessages();
    this.translatedMessages.clear();
    this.currentEpoch = Math.min(Number.MAX_SAFE_INTEGER, this.currentEpoch + 1);
    sendClearStateToWorker({ worker: this.worker }, this.currentEpoch);
  }

  /** Notify the render worker of a lane density factor change (burst-driven half-cell mode). */
  sendLaneDensity(factor: number): void {
    this.worker?.postMessage({ type: 'laneDensity', factor });
  }

  /**
   * Request all messages still owned by the Worker.
   *
   * The response is used during Worker recovery so messages waiting in the
   * Worker queue, as well as messages already on screen, are not lost when
   * the transferred canvas has to be replaced.
   */
  snapshotMessages(timeoutMs = 250): Promise<WorkerRecoveryMessage[]> {
    const worker = this.worker;
    if (!worker) return Promise.resolve([]);
    if (this.messageSnapshotRequest) return Promise.resolve([]);

    const requestId = ++this.snapshotSequence;
    const knownMessages = this.captureRecoverableMessages();
    return new Promise<WorkerRecoveryMessage[]>((resolve) => {
      const timer = setTimeout(() => {
        const request = this.messageSnapshotRequest;
        if (!request || request.requestId !== requestId) return;
        this.messageSnapshotRequest = null;
        resolve(
          request.epoch === this.currentEpoch ? this.takeKnownMessages(request.knownMessages) : []
        );
      }, timeoutMs);
      this.messageSnapshotRequest = {
        requestId,
        epoch: this.currentEpoch,
        knownMessages,
        resolve,
        timer,
      };
      try {
        worker.postMessage({ type: 'snapshotMessages', requestId, epoch: this.currentEpoch });
      } catch {
        clearTimeout(timer);
        this.messageSnapshotRequest = null;
        resolve(this.takeKnownMessages(knownMessages));
      }
    });
  }

  private captureRecoverableMessages(): Map<string, RetainedWorkerMessage> {
    const messages = new Map<string, RetainedWorkerMessage>();
    for (const [id, retained] of this.sentMessages) {
      if (retained.epoch === this.currentEpoch) messages.set(id, retained);
    }
    for (const deferred of this.deferredIngress) {
      if (deferred.epoch !== this.currentEpoch) continue;
      messages.set(deferred.id, {
        message: deferred.message,
        trackDrops: deferred.trackDrops,
        ...(deferred.presentationAccounting
          ? { presentationAccounting: deferred.presentationAccounting }
          : {}),
        batchSequence: Math.min(Number.MAX_SAFE_INTEGER, this.nextBatchSequence + 1),
        epoch: deferred.epoch,
        locallyDeferred: true,
      });
    }
    return messages;
  }

  /** Destroy the render worker. */
  private releaseAllSentMessages(): void {
    for (const [id, retained] of this.sentMessages) {
      this.deps.onMessageReleased?.(retained.message, id);
    }
    this.sentMessages.clear();
  }

  destroy(): void {
    this.active = false;
    this._contextLost = false;
    this.resetWorkerStats();
    // Cancel pending message snapshot timeout
    if (this.messageSnapshotRequest) {
      const request = this.messageSnapshotRequest;
      clearTimeout(request.timer);
      this.messageSnapshotRequest = null;
      request.resolve(
        request.epoch === this.currentEpoch ? this.takeKnownMessages(request.knownMessages) : []
      );
    }
    this.batchFlushScheduled = false;
    const pendingBatch = this.pendingBatch.splice(0);
    const pendingPreviousStates = new Map(this.pendingBatchPreviousStates);
    this.pendingBatchPreviousStates.clear();
    if (pendingBatch.length > 0) {
      this.discardPendingBatch(pendingBatch, pendingPreviousStates);
    }
    this.deferredIngress.length = 0;
    this.higherPriorityIngressDispatches = 0;
    this.unacknowledgedBatches.clear();
    this.dimensionsUnsubscribe?.();
    this.dimensionsUnsubscribe = null;
    this.stopPingPong();
    if (!this.worker) {
      this.releaseAllSentMessages();
      this.translatedMessages.clear();
      this.nextBatchSequence = 0;
      this.pendingBatchSequence = 0;
      return;
    }
    // Capture the target worker so that if init() creates a new worker
    // before the ack/timeout fires, we still terminate the correct instance.
    const workerToDestroy = this.worker;
    // Detach synchronously. Settings/fallback paths must not treat a worker
    // waiting for its destroy ACK as active or post new work to it.
    this.worker = null;
    // Ask the worker to clean up realm-local resources before termination.
    workerToDestroy.postMessage({ type: 'destroy' });

    // Listen for the worker's 'ack' before terminating. A 500 ms safety
    // timeout prevents indefinite hangs if the ack never arrives.
    let terminated = false;
    let terminationTimeout: ReturnType<typeof setTimeout> | null = null;
    const finalizeWorkerTermination = (): void => {
      if (terminated) return;
      terminated = true;
      if (terminationTimeout !== null) {
        clearTimeout(terminationTimeout);
        terminationTimeout = null;
      }
      workerToDestroy.removeEventListener('message', messageHandler);
      workerToDestroy.terminate();
      if (this.worker === workerToDestroy) {
        this.worker = null;
      }
    };
    const messageHandler = (event: MessageEvent): void => {
      if (event.data?.type === 'ack') finalizeWorkerTermination();
    };
    workerToDestroy.addEventListener('message', messageHandler);

    // Safety timeout: if the ack never arrives, force-terminate after 500ms.
    terminationTimeout = setTimeout(finalizeWorkerTermination, 500);

    this.releaseAllSentMessages();
    this.translatedMessages.clear();
    this.nextBatchSequence = 0;
    this.pendingBatchSequence = 0;
  }

  private applyWorkerStats(stats: WorkerStatsMessage): void {
    const previousReasonCounts = this.lastWorkerDropReasons;
    const reasonCounts: WorkerDropReasonCounts | null = stats.dropReasons
      ? {
          queue_priority: stats.dropReasons.queue_priority ?? 0,
          queue_replaced: stats.dropReasons.queue_replaced ?? 0,
          oversized: stats.dropReasons.oversized ?? 0,
          reflow_capacity: stats.dropReasons.reflow_capacity ?? 0,
        }
      : null;
    if (
      !this.acceptsDrawTotals(
        stats.totalRendered,
        stats.totalPresented,
        stats.totalPresentationUnknown
      ) ||
      stats.totalDrops < this.lastWorkerTotalDrops ||
      stats.processedBatchSequence < this.lastWorkerProcessedBatchSequence ||
      stats.processedBatchSequence > this.nextBatchSequence ||
      (reasonCounts !== null &&
        previousReasonCounts !== null &&
        WORKER_DROP_REASONS.some((reason) => reasonCounts[reason] < previousReasonCounts[reason]))
    ) {
      log.debug('renderer.worker.stats-regressed-or-ahead');
      return;
    }

    this._activeMessageCount = stats.activeMessages;
    if (stats.processedBatchSequence >= this.lastWorkerReceiptSequence) {
      this.lastWorkerReceiptSequence = stats.processedBatchSequence;
      this._queueDepth = stats.pendingQueueDepth;
      this.latestWorkerPendingDepth = stats.pendingQueueDepth;
      for (const [sequence, batch] of this.unacknowledgedBatches) {
        if (batch.epoch === this.currentEpoch && sequence <= stats.processedBatchSequence) {
          this.unacknowledgedBatches.delete(sequence);
        }
      }
    }
    this._laneUtilization = stats.laneUtilization;

    const renderedDelta = stats.totalRendered - this.lastWorkerTotalRendered;
    if (renderedDelta > 0) this.deps.observability.onMessagesRendered(renderedDelta);
    this.lastWorkerTotalRendered = stats.totalRendered;
    this.applyPresentationTotals(stats.totalPresented, stats.totalPresentationUnknown);

    const dropDelta = stats.totalDrops - this.lastWorkerTotalDrops;
    if (dropDelta > 0) {
      if (reasonCounts && (previousReasonCounts || this.lastWorkerTotalDrops === 0)) {
        const deltas = WORKER_DROP_REASONS.map((reason) => ({
          reason,
          count: reasonCounts[reason] - (previousReasonCounts?.[reason] ?? 0),
        }));
        if (deltas.reduce((sum, entry) => sum + entry.count, 0) === dropDelta) {
          for (const { reason, count } of deltas) {
            if (count > 0) this.deps.observability.onMessagesDropped(count, reason);
          }
        } else {
          this.deps.observability.onMessagesDropped(dropDelta);
        }
      } else {
        this.deps.observability.onMessagesDropped(dropDelta);
      }
    }
    this.lastWorkerTotalDrops = stats.totalDrops;
    this.lastWorkerDropReasons = reasonCounts;
    this.lastWorkerProcessedBatchSequence = stats.processedBatchSequence;
    this.lastWorkerActiveMessageIds = new Set(stats.activeMessageIds);
    this.lastWorkerPendingMessageIds = new Set(stats.pendingMessageIds);

    this.deps.observability.updateActiveMessages(this._activeMessageCount);
    this.deps.observability.updateQueueDepth(this._queueDepth);
    this.deps.observability.updateLaneUtilization(this._laneUtilization);
    this.pruneSentMessages(
      stats.activeMessageIds,
      stats.pendingMessageIds,
      stats.processedBatchSequence
    );
    this.deps.onStats?.(stats);
    this.deps.observability.tick();
    this.drainDeferredIngress();
  }

  private applyBatchReceipt(
    receipt: WorkerBatchReceipt | WorkerBatchAdmissionPrefix | WorkerCapacityUpdate
  ): void {
    if (
      receipt.epoch !== this.currentEpoch ||
      receipt.batchSequence > this.nextBatchSequence ||
      receipt.batchSequence === this.pendingBatchSequence
    )
      return;

    if (receipt.type === 'capacityUpdate') {
      this.applyQueueCapacity(receipt);
      return;
    }
    this.applyAdmissionOutcomes(receipt);
    // An initial outcome may arrive after a newer capacity report. Settle
    // ownership independently without replacing that capacity observation.
    if (receipt.type === 'batchReceipt' && receipt.batchSequence > this.lastWorkerReceiptSequence) {
      this.applyQueueCapacity(receipt);
    }
  }

  private applyAdmissionOutcomes(receipt: WorkerBatchReceipt | WorkerBatchAdmissionPrefix): void {
    const snapshotMessages = this.messageSnapshotRequest?.knownMessages;
    for (const [index, outcome] of receipt.outcomes.entries()) {
      const { id, accepted } = outcome;
      const current = this.sentMessages.get(id);
      for (const retained of [
        current,
        this.pendingBatchPreviousStates.get(id),
        snapshotMessages?.get(id),
      ]) {
        if (
          retained?.epoch !== receipt.epoch ||
          retained.batchSequence !== receipt.batchSequence ||
          retained.batchIndex !== index ||
          retained.admitted !== undefined
        )
          continue;
        retained.admitted = accepted;
        if (!accepted && retained === current) {
          this.sentMessages.delete(id);
          this.translatedMessages.delete(id);
          this.deps.onMessageReleased?.(retained.message, id);
        }
      }
    }
  }

  private applyQueueCapacity(receipt: WorkerBatchReceipt | WorkerCapacityUpdate): void {
    if (
      receipt.epoch !== this.currentEpoch ||
      receipt.batchSequence < this.lastWorkerReceiptSequence ||
      receipt.batchSequence > this.nextBatchSequence
    ) {
      return;
    }
    this.lastWorkerReceiptSequence = receipt.batchSequence;
    this.latestWorkerPendingDepth = receipt.pendingQueueDepth;
    this.minimumWorkerPendingPriority = receipt.minimumPendingPriority;
    this._queueDepth = receipt.pendingQueueDepth;
    for (const [sequence, batch] of this.unacknowledgedBatches) {
      if (batch.epoch === receipt.epoch && sequence <= receipt.batchSequence) {
        this.unacknowledgedBatches.delete(sequence);
      }
    }
    this.deps.observability.updateQueueDepth(this._queueDepth);
    this.drainDeferredIngress();
  }

  private applyClearStateAck(epoch: number): void {
    if (epoch !== this.currentEpoch) return;
    this.lastWorkerClearAckEpoch = epoch;
    this.latestWorkerPendingDepth = 0;
    this.minimumWorkerPendingPriority = null;
    this._queueDepth = 0;
    this._activeMessageCount = 0;
    this.lastWorkerActiveMessageIds.clear();
    this.lastWorkerPendingMessageIds.clear();
    for (const [sequence, batch] of this.unacknowledgedBatches) {
      if (batch.epoch < epoch) this.unacknowledgedBatches.delete(sequence);
    }
    for (const [id, retained] of this.sentMessages) {
      if (retained.epoch < epoch) {
        this.sentMessages.delete(id);
        this.deps.onMessageReleased?.(retained.message, id);
        this.translatedMessages.delete(id);
      }
    }
    this.deps.observability.updateActiveMessages(0);
    this.deps.observability.updateQueueDepth(0);
    this.drainDeferredIngress();
  }

  private resetWorkerStats(): void {
    this.lastWorkerClearAckEpoch = 0;
    this._activeMessageCount = 0;
    this._queueDepth = 0;
    this._laneUtilization = 0;
    this.lastWorkerTotalRendered = 0;
    this.lastWorkerTotalPresented = 0;
    this.lastWorkerTotalPresentationUnknown = 0;
    this.lastWorkerTotalDrops = 0;
    this.lastWorkerDropReasons = null;
    this.lastWorkerProcessedBatchSequence = 0;
    this.lastWorkerReceiptSequence = 0;
    this.latestWorkerPendingDepth = 0;
    this.minimumWorkerPendingPriority = null;
    this.lastWorkerActiveMessageIds.clear();
    this.lastWorkerPendingMessageIds.clear();
    this.deps.observability.updateActiveMessages(0);
    this.deps.observability.updateQueueDepth(0);
    this.deps.observability.updateLaneUtilization(0);
  }

  private pruneSentMessages(
    activeIds: readonly string[],
    pendingIds: readonly string[],
    processedBatchSequence: number
  ): void {
    const currentIds = new Set([...activeIds, ...pendingIds]);
    for (const [id, retained] of this.sentMessages) {
      if (retained.batchSequence <= processedBatchSequence && !currentIds.has(id)) {
        this.sentMessages.delete(id);
        this.deps.onMessageReleased?.(retained.message, id);
        this.translatedMessages.delete(id);
      }
    }
  }

  private acceptsDrawTotals(
    rendered = this.lastWorkerTotalRendered,
    presented = this.lastWorkerTotalPresented,
    unknown = this.lastWorkerTotalPresentationUnknown
  ): boolean {
    return (
      rendered >= this.lastWorkerTotalRendered &&
      presented >= this.lastWorkerTotalPresented &&
      unknown >= this.lastWorkerTotalPresentationUnknown &&
      unknown <= rendered - presented
    );
  }

  private applyPresentationTotals(presented?: number, unknown?: number): void {
    if (presented !== undefined && presented > this.lastWorkerTotalPresented) {
      this.deps.observability.onMessagesPresented(presented - this.lastWorkerTotalPresented);
      this.lastWorkerTotalPresented = presented;
    }
    if (unknown !== undefined && unknown > this.lastWorkerTotalPresentationUnknown) {
      this.deps.observability.onPresentationAttributionUnknown(
        unknown - this.lastWorkerTotalPresentationUnknown
      );
      this.lastWorkerTotalPresentationUnknown = unknown;
    }
  }

  private wasNeverPosted(id: string, retained: RetainedWorkerMessage): boolean {
    return (
      retained.batchSequence === this.pendingBatchSequence &&
      this.pendingBatchPreviousStates.get(id) === null
    );
  }

  private takeSnapshotMessages(
    activeIds: readonly string[],
    pendingIds: readonly string[],
    processedBatchSequence: number,
    knownMessages: ReadonlyMap<string, RetainedWorkerMessage>,
    motionSnapshot: WorkerMotionSnapshot | undefined,
    epoch: number
  ): WorkerRecoveryMessage[] {
    const messages: WorkerRecoveryMessage[] = [];
    const activeIdSet = new Set(activeIds);
    const pendingIdSet = new Set(pendingIds);
    const activeMotionById = new Map(
      motionSnapshot?.activeMotions.map((motion) => [motion.id, motion])
    );
    for (const [id, retained] of knownMessages) {
      if (retained.admitted === false) continue;
      const wasActive = activeIdSet.has(id);
      const wasPending = pendingIdSet.has(id);
      const motion = wasActive ? activeMotionById.get(id) : undefined;
      const unproven = wasActive
        ? motion?.wasPresented === undefined
        : !wasPending && !retained.locallyDeferred && !this.wasNeverPosted(id, retained);
      const presentationAccounting =
        motion?.wasPresented === true
          ? 'reported'
          : (retained.presentationAccounting ?? (unproven ? 'unknown' : undefined));
      if (retained.locallyDeferred) {
        const deferredIndex = this.deferredIngress.findIndex(
          (entry) => entry.id === id && entry.message === retained.message
        );
        if (deferredIndex >= 0) {
          messages.push({
            message: retained.message,
            trackDrops: retained.trackDrops,
            ...(presentationAccounting ? { presentationAccounting } : {}),
          });
          this.deferredIngress.splice(deferredIndex, 1);
        }
        continue;
      }
      const newerThanSnapshot =
        retained.admitted !== true && retained.batchSequence > processedBatchSequence;
      if (wasActive || wasPending || newerThanSnapshot) {
        messages.push({
          message: retained.message,
          trackDrops: retained.trackDrops && !wasActive && (wasPending || newerThanSnapshot),
          ...(presentationAccounting ? { presentationAccounting } : {}),
          // Earlier motion can carry credit for the ID. Only a processed payload
          // can inherit the corresponding placement and 'already shown' state.
          ...(motion && motionSnapshot && !newerThanSnapshot
            ? {
                activeMotion: {
                  ...motion,
                  capturedAtEpochMs: motionSnapshot.capturedAtEpochMs,
                  effectiveNowEpochMs: motionSnapshot.effectiveNowEpochMs,
                  isPaused: motionSnapshot.isPaused,
                  viewportWidthPx: motionSnapshot.viewportWidthPx,
                  exitPaddingPx: motionSnapshot.exitPaddingPx,
                  epoch,
                },
              }
            : {}),
        });
      }
      if (this.sentMessages.get(id) === retained) {
        this.sentMessages.delete(id);
        this.deps.onMessageReleased?.(retained.message, id);
      }
    }
    return messages;
  }

  private takeKnownMessages(
    knownMessages: ReadonlyMap<string, RetainedWorkerMessage>
  ): WorkerRecoveryMessage[] {
    const messages: WorkerRecoveryMessage[] = [];
    for (const [id, retained] of knownMessages) {
      if (retained.locallyDeferred) {
        const deferredIndex = this.deferredIngress.findIndex(
          (entry) => entry.id === id && entry.message === retained.message
        );
        if (deferredIndex >= 0) {
          const wasActive =
            retained.epoch === this.lastWorkerClearAckEpoch &&
            this.lastWorkerActiveMessageIds.has(id);
          const presentationAccounting =
            retained.presentationAccounting ?? (wasActive ? 'unknown' : undefined);
          messages.push({
            message: retained.message,
            trackDrops: retained.trackDrops && !wasActive,
            ...(presentationAccounting ? { presentationAccounting } : {}),
          });
          this.deferredIngress.splice(deferredIndex, 1);
        }
        continue;
      }
      if (this.sentMessages.get(id) !== retained) continue;
      // The Worker posts the clear acknowledgement before stats from the new
      // epoch. Earlier stats can describe a different placement with the same ID.
      const hasEpochStats = retained.epoch === this.lastWorkerClearAckEpoch;
      const wasActive = hasEpochStats && this.lastWorkerActiveMessageIds.has(id);
      const wasPending = hasEpochStats && this.lastWorkerPendingMessageIds.has(id);
      const isUnacknowledged = retained.batchSequence > this.lastWorkerProcessedBatchSequence;
      if (!wasActive && !wasPending && !isUnacknowledged) {
        this.sentMessages.delete(id);
        this.deps.onMessageReleased?.(retained.message, id);
        continue;
      }
      messages.push({
        message: retained.message,
        // A timed-out Worker cannot prove a newer batch was placed. Preserve
        // tracking only for last-known pending or unacknowledged work.
        trackDrops: retained.trackDrops && !wasActive && (wasPending || isUnacknowledged),
        ...(retained.presentationAccounting
          ? { presentationAccounting: retained.presentationAccounting }
          : this.wasNeverPosted(id, retained)
            ? {}
            : { presentationAccounting: 'unknown' }),
      });
      this.sentMessages.delete(id);
      this.deps.onMessageReleased?.(retained.message, id);
    }
    return messages;
  }

  /**
   * Compute the burst speed multiplier: ratio of effective (burst-adjusted)
   * speed to base speed. Always ≥ 1.0.
   */
  private computeBurstSpeedMultiplier(): number {
    const baseSpeed = this.deps.settings.speedPxPerSec;
    const safeSpeed = Math.max(1, baseSpeed);
    return Math.max(1.0, this.deps.getEffectiveSpeedPxPerSec() / safeSpeed);
  }
}
