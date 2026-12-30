// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * RendererWorker — OffscreenCanvas-based render loop running in a Web Worker.
 *
 * Offloads Canvas 2D rendering from the main thread. The main thread handles
 * DOM observation, API polling, and translation; the worker runs its own rAF
 * loop for rendering, lane allocation, and message lifecycle.
 *
 * ## Batch admission
 *
 * The posted batch sequence and clear epoch identify the ordered input slots.
 * A batchReceipt reports all outcomes. If processing stops partway through,
 * batchAdmissionPrefix reports the nonempty evaluated prefix before the error.
 * Capacity updates cannot establish which messages were accepted. See types.ts
 * for the protocol and protocol-guards.ts for receipt validation.
 *
 * ## Pause handling
 *
 * setPaused and setUserPaused control independent pauses. Rendering resumes
 * after both are released. clearPausedDuration discards elapsed time only
 * when the interval contains no user pause.
 *
 * ## WorkerConfig
 *
 * A minimal subset of OverlaySettings needed by the render loop.
 * The main thread serializes relevant settings into this flat config shape.
 */

/// <reference lib="webworker" />

import type { AuthorType, ChatMessage, FontWeight } from '@app-types';
import { getRenderMessageResourceViolation } from '@chat/render-resource-limits';
import { MAX_WORKER_IMAGE_BYTES, readBoundedImageBlob } from '@media/bounded-image-response';
import { EMOJI_CACHE_MAX_ENTRIES, getStickerCacheBytes } from '@media/cache-limits';
import { isAllowedImageUrl } from '@media/image-url-validation';
import { LruMap, ResizableByteLimitedCache } from '@piesp/browser-core/util';
import {
  ActiveBidiRunPlanCache,
  resetBidiLayoutCaches,
  resolveTextDirection,
  type TextDirection,
} from '@renderer/canvas/bidi-layout';
import {
  DRAIN_MAX_ATTEMPTS,
  DRAIN_WORK_BUDGET_MS,
  fairDrainStartPriority,
  nextDrainPriority,
  nextHigherPrioritySuccesses,
  selectDrainCandidates,
} from '@renderer/canvas/drain-batch';
import { type GradientCache, getCachedGradient } from '@renderer/canvas/gradient-utils';
import {
  addMessageToLaneIndex,
  fastRandom,
  removeMessageFromLaneIndex,
} from '@renderer/canvas/pipeline-utils';
import {
  drawAuthorSection,
  drawRoundRect,
  drawStickerFallback,
  getDisplayText,
  type RegularMessageRenderConfig,
  renderRegularMessage,
  renderSegment,
  renderWrappedContentSegments,
  splitGraphemeClusters,
  strokeTextOutline,
  type TextBitmapCache,
  warmTextBitmapCache,
} from '@renderer/canvas/shared';
import { getSpeedTier } from '@renderer/canvas/speed-tier';
import { type CardConfigWorker, resolveCardBorderAlpha } from '@renderer/card-config';
import { computeOutlineColor, resolveRegularMessageColor } from '@renderer/color-utils';
import {
  ANTI_BLOCK_FREE_RATIO,
  ANTI_BLOCK_MAX_DURATION_MS,
  ANTI_BLOCK_PRIORITY_THRESHOLD,
  EMOJI_FETCH_TIMEOUT_DEFAULT_MS,
  GRADIENT_CACHE_MAX,
  IDLE_GRACE_PERIOD_MS,
  OPACITY_BUCKET_COUNT as OPACITY_BUCKETS,
  SPEED_TIER,
  TRANSLATION_FONT_SCALE,
  TRANSLATION_OPACITY_SCALE,
} from '@renderer/constants';
import { computeBacklogSpeed } from '@renderer/layout/backlog-speed';
import { getRegularCardInsets, hasRegularBackground } from '@renderer/layout/card-layout';
import { EntryPacingState } from '@renderer/layout/entry-pacing';
import {
  buildLaneHeap,
  commitPlacementShared,
  computeLaneY,
  computeOccupancyMs as computeOccupancyMsShared,
  findPlacementShared,
  type LaneAllocationState,
  type LaneSelectionStrategy,
  resetBatchShared,
  shiftLaneTimersShared,
} from '@renderer/layout/lane-shared';
import {
  applyReflowMotion,
  previousMotionPlan,
  reconcileMessagePlacements,
  reflowMotionPlan,
} from '@renderer/layout/message-reflow';
import {
  computeMessageMotionPlan,
  type MessageMotionPlan,
  messageXAtElapsed,
  motionPlanFromMessage,
  motionPlansCollide,
  resolveEffectiveMotionMode,
} from '@renderer/layout/message-schedule';
import {
  preparePaidCardPlan,
  releaseCardPlan,
  releaseCardPlans,
} from '@renderer/layout/paid-card-plan';
import {
  getRegularContentBounds,
  getRegularRowHeight,
  getRowGridHeight,
  getSafeRowContentOffset,
  getRowSlotCount,
  rowsNeedVerticalClearance,
} from '@renderer/layout/row-geometry';
import { accessiblePresentationText, isPresentableFrame } from '@renderer/presentation';
import { resolveRequiredRenderAssets } from '@renderer/render-assets';
import { measurePause, messagePauseAdjustment } from '@renderer/render-pause-state';
import { getBackgroundQueueLimit, mergePresentationAccounting } from '@renderer/renderer-contracts';
import {
  computeAgeFadeRate,
  computeInvFadeDuration,
  computeMessageOpacity,
  type DimensionMeasurement,
  estimateTranslatedMessageDimensions,
  type OpacityConfig,
} from '@renderer/shared';
import {
  clearTextMeasurementCaches,
  getFontString,
  measureBoundingBoxWidth,
} from '@renderer/text-measure';
import { DEFAULT_SETTINGS } from '@settings/defaults';
import { DEFAULT_FONT_FAMILY, DEFAULT_TEXT_COLOR, rendererLayout } from '@util/design-tokens';

import { isValidControlMessage } from './protocol-guards';
import type {
  ActiveMessage,
  WorkerBatchReceipt,
  WorkerConfig,
  WorkerContentSegment,
  WorkerDropReason,
  WorkerDropReasonCounts,
  WorkerMessage,
  WorkerMessageGeometry,
  WorkerStatsMessage,
} from './types';

// ── Worker-specific constants ──────────────────────────────────────────────

/** Keep Worker negative image state bounded like the main-thread emoji cache. */
const FAILED_IMAGE_FETCH_CAP = 500;
const PENDING_IMAGE_FETCH_CAP = 1_200;
const FAILED_IMAGE_FETCH_EVICT_COUNT = 250;

/** Sticker image cache — lazily initialized during worker init. */

function isAvailableImage(image: unknown): boolean {
  return image != null;
}

function measureTextHeight(
  fontSize: number,
  font: string,
  ctx?: OffscreenCanvasRenderingContext2D
): number {
  if (ctx) {
    ctx.font = font;
    const m = ctx.measureText('Mg');
    const ascent = Math.max(0, m.actualBoundingBoxAscent);
    const descent = Math.max(0, m.actualBoundingBoxDescent);
    if (ascent > 0 && descent > 0) return Math.ceil(ascent + descent);
  }
  return Math.ceil(fontSize * 1.1);
}

// ── Config-driven paid card renderer (worker variant) ────────────────────────

/**
 * Render a paid card (SuperChat or Membership) driven entirely by a
 * CardConfigWorker. Mirrors the main-thread renderPaidCard but uses worker-safe
 * types (OffscreenCanvasRenderingContext2D, ResizableByteLimitedCache<ImageBitmap>).
 *
 * All colours, dimensions, and flags are pre-resolved in the CardConfigWorker
 * — no callbacks or settings lookups needed.
 */
export function renderPaidCardWorker(
  ctx: OffscreenCanvasRenderingContext2D,
  message: ActiveMessage,
  content: readonly WorkerContentSegment[],
  msgWidth: number,
  msgHeight: number,
  x: number,
  y: number,
  elapsed: number,
  card: CardConfigWorker,
  fontSize: number,
  fontWeight: string,
  fontFamily: string,
  outlineWidthPx: number,
  outlineOpacity: number,
  textBitmapCache: TextBitmapCache,
  authorPhotoCache: ResizableByteLimitedCache<ImageBitmap>,
  emojiCache: ResizableByteLimitedCache<ImageBitmap>,
  stickerImageCache: { get: (url: string) => ImageBitmap | undefined },
  getFontFn: (fontSize: number) => string,
  measureTextFn: (text: string, direction?: TextDirection) => number,
  gradientCache: GradientCache,
  /** Configurable SuperChat opacity from settings, clamped to [0.35, 1]. */
  superChatOpacity: number,
  superChatLayout: 'stacked' | 'wide',
  translatedText: string | null | undefined,
  reducedMotion: boolean
): void {
  const w = msgWidth;
  const h = msgHeight;

  // ── 1. Resolve base colour ────────────────────────────────────────────
  const rgb = card.resolveColorRgb;
  const baseColor = `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`;
  const textColor = card.textColor;

  // Compute gradient opacities if background is gradient
  // scAlpha is declared here (with default 1) and reassigned inside the
  // gradient block below. A separate `if` with the same condition reads it,
  // so TS needs definite assignment outside the first `if`.
  let topAlpha = 1;
  let scAlpha = 1;
  let bottomAlpha = 1;
  if (card.background === 'gradient' && card.backgroundGradient) {
    const bg = card.backgroundGradient;
    scAlpha = Math.min(1, Math.max(bg.minOpacity, superChatOpacity));
    topAlpha = Math.min(1, scAlpha + bg.topBoost);
    bottomAlpha = Math.max(bg.minOpacity, scAlpha - bg.bottomReduction);
  }

  // ── 2. Background ─────────────────────────────────────────────────────
  if (card.background === 'gradient' && card.backgroundGradient) {
    const grad = getCachedGradient(
      ctx,
      gradientCache,
      baseColor,
      h,
      topAlpha,
      scAlpha,
      bottomAlpha
    );
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = grad;
    drawRoundRect(ctx, 0, 0, w, h, card.cardRadius);
    ctx.fill();
    ctx.restore();
  } else if (card.backgroundColor) {
    const bg = card.backgroundColor;
    ctx.save();
    ctx.fillStyle = `rgba(${bg.r}, ${bg.g}, ${bg.b}, ${card.backgroundAlpha ?? 1})`;
    drawRoundRect(ctx, x, y, w, h, card.cardRadius);
    ctx.fill();
    ctx.restore();
  }

  // ── 3. Decoration ─────────────────────────────────────────────────────
  if (card.decoration === 'accentBar' && card.accentBar) {
    const barRgb = card.accentBar.color;
    ctx.save();
    ctx.fillStyle = `rgb(${barRgb.r}, ${barRgb.g}, ${barRgb.b})`;
    // Dedicated left-rounded rect — avoids ctx.clip() which forces save/restore
    // and recomputes the rasterizer clip mask.
    ctx.beginPath();
    ctx.moveTo(x + card.cardRadius, y);
    ctx.lineTo(x + card.accentBar.width, y);
    ctx.lineTo(x + card.accentBar.width, y + h);
    ctx.lineTo(x + card.cardRadius, y + h);
    ctx.arcTo(x, y + h, x, y + h - card.cardRadius, card.cardRadius);
    ctx.lineTo(x, y + card.cardRadius);
    ctx.arcTo(x, y, x + card.cardRadius, y, card.cardRadius);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  } else if (card.decoration === 'pulsingBorder' && card.pulsingBorder) {
    const pb = card.pulsingBorder;
    const pulse = resolveCardBorderAlpha(elapsed, pb, reducedMotion);
    ctx.save();
    drawRoundRect(ctx, x, y, w, h, card.cardRadius);
    ctx.strokeStyle = `rgba(${pb.borderRgb.r}, ${pb.borderRgb.g}, ${pb.borderRgb.b}, ${pulse})`;
    ctx.lineWidth = pb.borderWidth;
    ctx.stroke();
    ctx.restore();
  }

  // ── 4. Content layout ─────────────────────────────────────────────────
  const padH = card.padding.horizontal;
  const padV = card.padding.vertical;
  const textX = x + padH;
  const plan = preparePaidCardPlan({
    activeCard: message,
    kind: message.kind === 'superchat' ? 'superchat' : 'membership',
    width: w,
    fontSize,
    fontWeight: fontWeight as FontWeight,
    fontFamily,
    paddingH: padH,
    paddingV: padV,
    author: message.author,
    authorPhotoUrl: message.authorPhotoUrl,
    showAuthor: card.authorShow,
    amount: message.superChatAmount,
    showAmount: card.showBadgeAmount,
    membershipHeader: message.membershipHeader,
    content,
    translatedText,
    maxBodyLines: card.bodyMaxLines,
    outlineWidthPx,
    wide: superChatLayout === 'wide',
    sticker: !!message.superChatStickerUrl,
    measure: (text, font, direction) => {
      const previous = ctx.font;
      ctx.font = font;
      const width = measureTextFn(text, direction);
      ctx.font = previous;
      return width;
    },
    measureHeight: (font, size) => measureTextHeight(size, font, ctx),
    context: ctx,
  });

  // ── 5. Author section (name + photo) — rendered first so name appears above amount/duration
  if (plan.authorY !== undefined) {
    drawAuthorSection(
      ctx,
      message,
      textX,
      y + plan.authorY,
      textColor,
      plan.authorMaxWidth,
      Math.round(fontSize * rendererLayout.authorFontScale),
      fontWeight,
      fontFamily,
      outlineWidthPx,
      outlineOpacity,
      authorPhotoCache,
      isAvailableImage,
      textBitmapCache,
      getFontFn
    );
  }

  // ── 6. Header tag (tier name / membership duration)
  if (card.headerTagEnabled && message.membershipHeader && plan.headerY !== undefined) {
    const headerFontSize = Math.round(fontSize * card.headerTagFontSizeScale);
    const headerFont = getFontString(headerFontSize, fontWeight as FontWeight, fontFamily);
    ctx.save();
    ctx.font = headerFont;
    ctx.textBaseline = 'top';
    const headerMaxWidth = w - padH * 2;
    let displayText = message.membershipHeader;
    if (ctx.measureText(displayText).width > headerMaxWidth) {
      const graphemes = splitGraphemeClusters(displayText);
      let lo = 0,
        hi = graphemes.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (ctx.measureText(`${graphemes.slice(0, mid).join('')}…`).width > headerMaxWidth) {
          hi = mid;
        } else {
          lo = mid + 1;
        }
      }
      displayText = lo > 0 ? `${graphemes.slice(0, lo - 1).join('')}…` : '';
    }
    strokeTextOutline(
      ctx,
      displayText,
      textX,
      y + plan.headerY + card.headerTagMarginTop,
      card.headerTagColor,
      outlineWidthPx,
      outlineOpacity
    );
    ctx.fillStyle = card.headerTagColor;
    ctx.fillText(displayText, textX, y + plan.headerY + card.headerTagMarginTop);
    ctx.restore();
  }

  // ── 7. Badge (amount pill) — respects showSuperChatAmount setting
  if (
    card.badgeEnabled &&
    plan.amountY !== undefined &&
    plan.amountX !== undefined &&
    message.superChatAmount
  ) {
    ctx.save();
    const badgeFontSize = Math.round(fontSize * rendererLayout.authorFontScale);
    const badgeFont = getFontString(badgeFontSize, 'bold' as FontWeight, fontFamily);
    ctx.font = badgeFont;
    const badgeTextWidth = Math.ceil(ctx.measureText(message.superChatAmount).width);
    const badgeWidth = Math.min(plan.amountWidth, badgeTextWidth + card.badgePaddingH * 2);
    const badgeHeight = badgeFontSize + card.badgePaddingV * 2;

    drawRoundRect(
      ctx,
      x + plan.amountX,
      y + plan.amountY,
      badgeWidth,
      badgeHeight,
      card.badgeRadius
    );
    const prevFillStyle = ctx.fillStyle;
    const prevStrokeStyle = ctx.strokeStyle;
    const prevLineWidth = ctx.lineWidth;
    ctx.fillStyle = card.badgeFillColor;
    ctx.fill();
    ctx.strokeStyle = card.badgeStrokeColor;
    ctx.lineWidth = card.badgeStrokeWidth;
    ctx.stroke();

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.direction = resolveTextDirection(message.superChatAmount);
    const amountTextX = x + plan.amountX + card.badgePaddingH;
    const amountTextY = y + plan.amountY + badgeHeight / 2;
    const amountTextMax = Math.max(0, badgeWidth - card.badgePaddingH * 2);
    if (outlineWidthPx > 0) {
      ctx.strokeStyle = computeOutlineColor(textColor, outlineOpacity);
      ctx.lineWidth = outlineWidthPx;
      ctx.strokeText(message.superChatAmount, amountTextX, amountTextY, amountTextMax);
    }
    ctx.fillStyle = textColor;
    ctx.fillText(message.superChatAmount, amountTextX, amountTextY, amountTextMax);
    ctx.textBaseline = 'top';
    ctx.fillStyle = prevFillStyle;
    ctx.strokeStyle = prevStrokeStyle;
    ctx.lineWidth = prevLineWidth;
    ctx.restore();
  }

  // ── 8. Body text ──────────────────────────────────────────────────────
  if (plan.bodyY !== undefined && plan.body) {
    const bodyMaxWidth = w - padH * 2;
    renderWrappedContentSegments(
      ctx,
      content,
      textX,
      y + plan.bodyY,
      bodyMaxWidth,
      plan.body.lines.length,
      textColor,
      fontSize,
      outlineWidthPx,
      outlineOpacity,
      textBitmapCache,
      emojiCache as ResizableByteLimitedCache<CanvasImageSource>,
      getFontFn,
      measureTextFn,
      plan.body
    );
  }

  if (plan.translationY !== undefined && plan.translation && translatedText) {
    const translationSize = Math.max(1, Math.round(fontSize * TRANSLATION_FONT_SCALE));
    const translationFont = getFontString(translationSize, 'normal', fontFamily);
    renderWrappedContentSegments(
      ctx,
      [{ type: 'text', content: translatedText }],
      textX,
      y + plan.translationY,
      plan.innerWidth,
      plan.translation.lines.length,
      textColor,
      translationSize,
      outlineWidthPx,
      outlineOpacity,
      textBitmapCache,
      emojiCache as ResizableByteLimitedCache<CanvasImageSource>,
      () => translationFont,
      measureTextFn,
      plan.translation
    );
  }

  // ── 9. Sticker ────────────────────────────────────────────────────────
  if (card.stickerEnabled && message.superChatStickerUrl) {
    const stickerImg = stickerImageCache.get(message.superChatStickerUrl);
    const maxStickerSize = Math.round(fontSize * card.stickerSizeScale);
    const stickerY = y + (plan.stickerY ?? 0);
    const availableHeight = y + h - padV - stickerY;
    const stickerSize = Math.max(0, Math.min(maxStickerSize, plan.stickerSize, availableHeight));
    if (stickerSize > 0) {
      if (stickerImg && stickerImg.width > 0 && stickerImg.height > 0) {
        const scale = Math.min(stickerSize / stickerImg.width, stickerSize / stickerImg.height);
        ctx.drawImage(
          stickerImg,
          textX,
          stickerY,
          stickerImg.width * scale,
          stickerImg.height * scale
        );
      } else
        drawStickerFallback(
          ctx,
          message.superChatStickerAlt ?? '',
          textX,
          stickerY,
          stickerSize,
          textColor,
          fontFamily
        );
    }
  }
}

export class WorkerRenderer {
  private readonly entryPacing = new EntryPacingState();
  private readonly drainCursors = new Map<number, WorkerMessage>();
  private drainResumePriority: number | undefined;
  private higherPrioritySuccesses = 0;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;
  private canvas: OffscreenCanvas | null = null;
  private config: WorkerConfig | null = null;
  private animFrameId: number | null = null;
  private isDestroyed = false;
  private isPaused = false;
  private backgrounded = false;
  private isUserPaused = false;
  private pauseStartTime: number | null = null;
  private pauseIncludesUserPause = false;
  private antiBlockStartTime = 0;
  private invFadeMs = 0;
  private ageFadeRate = 0;
  private opacityConfig: OpacityConfig | null = null;
  private boundGetFont: (fontSize: number) => string = (fs: number) =>
    getFontString(fs, 'bold' as FontWeight, DEFAULT_FONT_FAMILY);
  private readonly boundMeasureTextCached = (
    text: string,
    direction: TextDirection = 'ltr'
  ): number => this.measureTextCached(text, direction);
  private translationFontSize = 1;
  private readonly boundGetTranslationFont = (): string =>
    getFontString(
      this.translationFontSize,
      'normal',
      this.config?.fontFamily ?? DEFAULT_FONT_FAMILY
    );

  /** Match actual body drawing, prewarming, and ghost text. */
  private getEffectiveFontSize(): number {
    return this.config?.fontSize ?? DEFAULT_SETTINGS.fontSize;
  }

  private static TEXT_MEASURE_CACHE_MAX = 500;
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
  private textMeasureCache = new Map<string, number>();
  private activeMessages: ActiveMessage[] = [];
  private activeMessagesByLane = new Map<number, ActiveMessage[]>();
  private readonly collisionScratch = new Set<ActiveMessage>();
  private pendingQueue: WorkerMessage[] = [];
  private pendingQueueSortNeeded = false;
  private laneHeap: [number, number][] = [];
  private laneIndexToHeapIndex = new Map<number, number>();
  private laneHeight = 0;
  private numLanes = 0;
  /** Current lane density factor — updated via 'laneDensity' protocol message. */
  private laneDensityFactor = 1.0;
  private speedTierLanes = new Map<number, { tier: number; until: number }>();
  private collidedLanes = new Set<number>();
  /** Cumulative messages placed into the active render set for this Worker instance. */
  private totalRendered = 0;
  private totalPresented = 0;
  private totalPresentationUnknown = 0;
  private totalDrops = 0;
  private readonly dropReasons: WorkerDropReasonCounts = {
    queue_priority: 0,
    queue_replaced: 0,
    oversized: 0,
    reflow_capacity: 0,
  };
  private processedBatchSequence = 0;
  private interruptedBatchEpoch: number | undefined;
  private currentEpoch = 0;
  private readonly pendingTranslations = new Map<
    string,
    { translatedText: string | null; width: number; height: number; translationHeight: number }
  >();
  private textBitmapCache!: ResizableByteLimitedCache<OffscreenCanvas>;
  private emojiCache!: ResizableByteLimitedCache<ImageBitmap>;
  private authorPhotoCache!: ResizableByteLimitedCache<ImageBitmap>;
  private stickerCache!: ResizableByteLimitedCache<ImageBitmap>;
  private superChatGradientCache = new LruMap<string, CanvasGradient>(GRADIENT_CACHE_MAX);
  private readonly messageById = new Map<string, WorkerMessage | ActiveMessage>();
  private fetching = new Set<string>();
  private readonly imageFetchTasks = new Map<
    string,
    {
      url: string;
      cache: ResizableByteLimitedCache<ImageBitmap>;
      started: boolean;
      owners: Set<string> | null;
      promise: Promise<void>;
      resolve: () => void;
    }
  >();
  private readonly uncacheableImageUrls = new Set<string>();
  /** URL → Date.now() timestamp for failed Worker self-fetches. */
  private readonly failedImageFetches = new Map<string, number>();
  private readonly fetchControllers = new Set<AbortController>();
  private fetchGeneration = 0;
  private farOpacityBuckets: ActiveMessage[][] = Array.from({ length: OPACITY_BUCKETS }, () => []);
  private midOpacityBuckets: ActiveMessage[][] = Array.from({ length: OPACITY_BUCKETS }, () => []);
  private nearOpacityBuckets: ActiveMessage[][] = Array.from({ length: OPACITY_BUCKETS }, () => []);
  private readonly tierOpacityBuckets = [
    this.farOpacityBuckets,
    this.midOpacityBuckets,
    this.nearOpacityBuckets,
  ];
  private readonly expiredMessagesScratch: ActiveMessage[] = [];
  private readonly activeBidiPlans = new ActiveBidiRunPlanCache();
  private readonly regularRenderConfig: RegularMessageRenderConfig = {
    showAuthor: true,
    fontSize: 1,
    fontWeight: 'bold',
    fontFamily: DEFAULT_FONT_FAMILY,
    color: DEFAULT_TEXT_COLOR,
    outlineWidthPx: 0,
    outlineOpacity: 0,
    backgroundColor: '#00000000',
    messageWidth: 0,
    messageHeight: 0,
    mode: 'scroll',
  };
  private statsFrameCounter = 0;
  private presentationFrameId = 0;
  private idleSince: number | null = null;
  private capacityDeferred = new WeakSet<WorkerMessage>();

  /** CSS-pixel dimensions (not DPR-multiplied). Set by init/resize handlers. */
  private logicalWidth = 0;
  private logicalHeight = 0;

  handleMessage(e: MessageEvent): void {
    try {
      // Runtime guard: validate control message before any state mutation.
      // Malformed messages (null, arrays, primitives, unknown discriminants,
      // missing required fields) are silently ignored.
      if (!isValidControlMessage(e.data)) return;

      try {
        const data = e.data as Record<string, unknown>;
        const type = data.type as string;
        switch (type) {
          case 'init': {
            this.config = data.config as WorkerConfig;
            this.canvas = data.canvas as OffscreenCanvas;
            this.ctx = this.canvas.getContext('2d', { alpha: true, desynchronized: true });
            if (!this.ctx) {
              self.postMessage({ type: 'error', error: 'Failed to get 2D context' });
              return;
            }
            this.superChatGradientCache.clear();
            const dpr = data.dpr as number;
            this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            this.emojiCache = new ResizableByteLimitedCache<ImageBitmap>(
              (this.config.emojiCacheMb ?? 4) * 1_000_000,
              WorkerRenderer.estimateBitmapBytes,
              (b) => b.close(),
              EMOJI_CACHE_MAX_ENTRIES
            );
            this.authorPhotoCache = new ResizableByteLimitedCache<ImageBitmap>(
              (this.config.photoCacheMb ?? 4) * 1_000_000,
              WorkerRenderer.estimateBitmapBytes,
              (b) => b.close()
            );
            this.stickerCache = new ResizableByteLimitedCache<ImageBitmap>(
              getStickerCacheBytes(this.config.stickerCacheMb ?? 4),
              WorkerRenderer.estimateBitmapBytes,
              (b) => b.close()
            );
            this.textBitmapCache = new ResizableByteLimitedCache<OffscreenCanvas>(
              (this.config.textCacheMb ?? 4) * 1_000_000,
              (canvas) => canvas.width * canvas.height * 4
            );
            this.recomputeConfigDerived();
            // Set logical dimensions before initLanes computes the row grid.
            this.logicalWidth = data.width as number;
            this.logicalHeight = data.height as number;
            this.initLanes(data.width as number, data.height as number);
            this.startRenderLoop();
            self.postMessage({ type: 'ready' });
            break;
          }
          case 'resize': {
            if (!this.canvas || !this.ctx) break;
            const newDpr = data.dpr as number;
            const cssW = data.width as number;
            const cssH = data.height as number;
            this.canvas.width = cssW * newDpr;
            this.canvas.height = cssH * newDpr;
            this.ctx.setTransform(newDpr, 0, 0, newDpr, 0, 0);
            this.logicalWidth = cssW;
            this.logicalHeight = cssH;
            this.capacityDeferred = new WeakSet();
            clearTextMeasurementCaches();
            this.initLanes(cssW, cssH);
            this.refreshMessageGeometries();
            this.reflowActiveMessages();
            this.startRenderLoop();
            break;
          }
          case 'updateMessageGeometries': {
            const geometries = data.geometries as WorkerMessageGeometry[];
            let activeGeometryChanged = false;
            for (const geometry of geometries) {
              const existing = this.messageById.get(geometry.id);
              if (!existing) continue;
              if (!('laneArrayIndices' in existing)) this.capacityDeferred.delete(existing);
              const pendingTranslation = this.pendingTranslations.get(geometry.id);
              const isActive = 'laneArrayIndices' in existing;
              if (!(this.ctx?.canvas instanceof OffscreenCanvas)) {
                const hasActiveTranslation = isActive && !!existing.translatedText;
                if (
                  geometry.translationHeight === undefined &&
                  pendingTranslation?.translatedText === null
                ) {
                  pendingTranslation.width = geometry.width;
                  pendingTranslation.height = geometry.height;
                  continue;
                }
                if (
                  geometry.translationHeight === undefined &&
                  (hasActiveTranslation || pendingTranslation !== undefined)
                )
                  continue;
                if (pendingTranslation) {
                  pendingTranslation.width = geometry.width;
                  pendingTranslation.height = geometry.height;
                  if (geometry.translationHeight !== undefined)
                    pendingTranslation.translationHeight = geometry.translationHeight;
                }
                if (isActive) {
                  this.applyActiveMessageGeometry(existing, geometry.width, geometry.height);
                  if (geometry.translationHeight !== undefined)
                    existing.translationHeight = geometry.translationHeight;
                  activeGeometryChanged = true;
                } else {
                  existing.width = geometry.width;
                  existing.height = geometry.height;
                  if (geometry.translationHeight !== undefined)
                    existing.translationHeight = geometry.translationHeight;
                }
                continue;
              }
              // Main geometry is only a notification. Re-measure with local fonts
              // so delayed size/settings receipts cannot overwrite newer rows.
              const measured = this.measureMessageGeometry(
                existing,
                pendingTranslation?.translatedText
              );
              if (pendingTranslation) {
                Object.assign(pendingTranslation, measured);
                if (isActive) continue;
              }
              if (isActive) {
                activeGeometryChanged ||=
                  existing.width !== measured.width || existing.height !== measured.height;
                this.applyActiveMessageGeometry(existing, measured.width, measured.height);
                existing.translationHeight = measured.translationHeight;
              } else {
                existing.width = measured.width;
                existing.height = measured.height;
                existing.translationHeight = measured.translationHeight;
              }
            }
            if (activeGeometryChanged) this.reflowActiveMessages();
            this.startRenderLoop();
            break;
          }
          case 'addMessages': {
            const epoch = (data.epoch as number | undefined) ?? 0;
            const sequence = data.batchSequence as number | undefined;
            if (
              epoch !== this.currentEpoch ||
              epoch === this.interruptedBatchEpoch ||
              (sequence !== undefined && sequence <= this.processedBatchSequence)
            )
              break;
            const msgs = data.messages as WorkerMessage[];
            const imageData = data.imageData as
              | Array<{ url: string; bitmap: ImageBitmap; target: string }>
              | undefined;
            const outcomes: WorkerBatchReceipt['outcomes'] = [];
            let admittedMessages = 0;
            try {
              if (imageData) {
                for (const item of imageData) {
                  const { url, bitmap, target } = item;
                  if (!url || !bitmap) continue;
                  const cache =
                    target === 'author'
                      ? this.authorPhotoCache
                      : target === 'sticker'
                        ? this.stickerCache
                        : this.emojiCache;
                  if (cache.set(url, bitmap)) {
                    // A main-thread transfer proves the URL is healthy. Remove
                    // any earlier Worker self-fetch failure so a later cache
                    // eviction can retry immediately instead of waiting for TTL.
                    this.failedImageFetches.delete(url);
                  }
                }
              }
              for (const message of msgs) {
                const accepted = this.enqueueMessage(message);
                if (sequence === undefined) continue;
                outcomes.push({ id: message.id, accepted });
                if (accepted) admittedMessages++;
              }
            } catch (error) {
              if (sequence !== undefined) {
                // Keep the snapshot watermark below the unknown suffix, even
                // when more batches from this epoch are already in flight.
                this.interruptedBatchEpoch = epoch;
                if (outcomes.length > 0) {
                  self.postMessage({
                    type: 'batchAdmissionPrefix',
                    epoch,
                    batchSequence: sequence,
                    outcomes,
                  });
                }
              }
              throw error;
            }
            if (sequence !== undefined) {
              this.processedBatchSequence = sequence;
              const capacity = this.getQueueCapacity();
              self.postMessage({
                type: 'batchReceipt',
                ...capacity,
                outcomes,
                admittedMessages,
              });
            }
            if (this.backgrounded) this.postStats(true);
            break;
          }
          case 'updateConfig':
            if (this.config) {
              const nextConfig = data.config as Partial<WorkerConfig>;
              const motionPolicyKeys = [
                'danmakuMode',
                'reducedMotion',
                'ignoreReducedMotion',
                'speedPxPerSec',
                'scrollDurationMinMs',
                'scrollDurationMaxMs',
                'topBottomDurationMs',
                'modOwnerDurationMultiplier',
                'depthFarSpeedMul',
                'depthNearSpeedMul',
                'backlogSpeedMultiplier',
                'exitPaddingPx',
              ] as const;
              const motionPolicyChanged = motionPolicyKeys.some(
                (key) => nextConfig[key] !== undefined && nextConfig[key] !== this.config?.[key]
              );
              const previousTranslationGeneration = this.config.translationGeneration;
              const geometryChanged =
                (nextConfig.fontSize !== undefined &&
                  nextConfig.fontSize !== this.config.fontSize) ||
                (nextConfig.fontWeight !== undefined &&
                  nextConfig.fontWeight !== this.config.fontWeight) ||
                (nextConfig.fontFamily !== undefined &&
                  nextConfig.fontFamily !== this.config.fontFamily) ||
                (nextConfig.outlineWidthPx !== undefined &&
                  nextConfig.outlineWidthPx !== this.config.outlineWidthPx) ||
                (nextConfig.backgroundColors !== undefined &&
                  Object.keys(nextConfig.backgroundColors).some(
                    (key) =>
                      nextConfig.backgroundColors?.[key] !== this.config?.backgroundColors[key]
                  )) ||
                (nextConfig.laneSpacing !== undefined &&
                  nextConfig.laneSpacing !== this.config.laneSpacing) ||
                (nextConfig.superChatMaxBodyLines !== undefined &&
                  nextConfig.superChatMaxBodyLines !== this.config.superChatMaxBodyLines) ||
                (nextConfig.membershipMaxBodyLines !== undefined &&
                  nextConfig.membershipMaxBodyLines !== this.config.membershipMaxBodyLines) ||
                (nextConfig.showSuperChatAmount !== undefined &&
                  nextConfig.showSuperChatAmount !== this.config.showSuperChatAmount) ||
                (nextConfig.translationMode !== undefined &&
                  nextConfig.translationMode !== this.config.translationMode) ||
                (nextConfig.showAuthor !== undefined &&
                  Object.keys(nextConfig.showAuthor).some(
                    (key) => nextConfig.showAuthor?.[key] !== this.config?.showAuthor[key]
                  )) ||
                (nextConfig.safeTop !== undefined && nextConfig.safeTop !== this.config.safeTop) ||
                (nextConfig.safeBottom !== undefined &&
                  nextConfig.safeBottom !== this.config.safeBottom);
              const fontMetricsChanged =
                (nextConfig.fontSize !== undefined &&
                  nextConfig.fontSize !== this.config.fontSize) ||
                (nextConfig.fontWeight !== undefined &&
                  nextConfig.fontWeight !== this.config.fontWeight) ||
                (nextConfig.fontFamily !== undefined &&
                  nextConfig.fontFamily !== this.config.fontFamily);
              const currentAuthorColors = this.config.authorColors;
              const authorColorsChanged =
                nextConfig.authorColors !== undefined &&
                (Object.keys(nextConfig.authorColors).length !==
                  Object.keys(currentAuthorColors).length ||
                  Object.entries(nextConfig.authorColors).some(
                    ([key, value]) => currentAuthorColors[key] !== value
                  ));
              const textBitmapStyleChanged =
                fontMetricsChanged ||
                (nextConfig.color !== undefined && nextConfig.color !== this.config.color) ||
                authorColorsChanged ||
                (nextConfig.outlineWidthPx !== undefined &&
                  nextConfig.outlineWidthPx !== this.config.outlineWidthPx) ||
                (nextConfig.outlineOpacity !== undefined &&
                  nextConfig.outlineOpacity !== this.config.outlineOpacity) ||
                (nextConfig.preserveUserColor !== undefined &&
                  nextConfig.preserveUserColor !== this.config.preserveUserColor);
              const activeColorsChanged =
                authorColorsChanged ||
                (nextConfig.color !== undefined && nextConfig.color !== this.config.color) ||
                (nextConfig.preserveUserColor !== undefined &&
                  nextConfig.preserveUserColor !== this.config.preserveUserColor) ||
                (nextConfig.depthLayersEnabled !== undefined &&
                  nextConfig.depthLayersEnabled !== this.config.depthLayersEnabled);
              const imageCacheCapacityChanged =
                (nextConfig.emojiCacheMb !== undefined &&
                  nextConfig.emojiCacheMb !== this.config.emojiCacheMb) ||
                (nextConfig.photoCacheMb !== undefined &&
                  nextConfig.photoCacheMb !== this.config.photoCacheMb) ||
                (nextConfig.stickerCacheMb !== undefined &&
                  nextConfig.stickerCacheMb !== this.config.stickerCacheMb);
              Object.assign(this.config, nextConfig);
              if (activeColorsChanged) {
                for (const active of this.activeMessages) {
                  active.color = resolveRegularMessageColor(
                    active.userColor,
                    this.config.preserveUserColor,
                    active.authorType ? this.config.authorColors[active.authorType] : undefined,
                    this.config.color || DEFAULT_TEXT_COLOR,
                    false
                  );
                  delete active.colorOverride;
                }
              }
              if (this.config.translationGeneration !== previousTranslationGeneration) {
                this.pendingTranslations.clear();
              }
              this.pruneFailedImageFetches();
              this.recomputeConfigDerived();
              if (fontMetricsChanged) {
                this.textMeasureCache.clear();
                clearTextMeasurementCaches();
              }
              if (textBitmapStyleChanged) this.textBitmapCache.clear();
              // Preserve decoded image caches across ordinary settings
              // updates. Clearing them for opacity/translation/timing changes
              // makes visible emoji, avatars, and stickers disappear until a
              // new fetch completes. resize() still evicts when a cache limit
              // is actually reduced.
              if (nextConfig && 'emojiCacheMb' in nextConfig) {
                this.emojiCache.resize((this.config.emojiCacheMb ?? 4) * 1_000_000);
              }
              if (nextConfig && 'photoCacheMb' in nextConfig) {
                this.authorPhotoCache.resize((this.config.photoCacheMb ?? 4) * 1_000_000);
              }
              if (nextConfig && 'stickerCacheMb' in nextConfig) {
                this.stickerCache.resize(getStickerCacheBytes(this.config.stickerCacheMb ?? 4));
              }
              if (imageCacheCapacityChanged) this.uncacheableImageUrls.clear();
              if (nextConfig && 'textCacheMb' in nextConfig) {
                this.textBitmapCache.resize((this.config.textCacheMb ?? 4) * 1_000_000);
              }
              this.superChatGradientCache.clear();
              if (geometryChanged && this.canvas) {
                this.capacityDeferred = new WeakSet();
                this.initLanes(this.logicalWidth, this.logicalHeight);
                this.refreshMessageGeometries();
                this.reflowActiveMessages(motionPolicyChanged ? 'policy' : 'geometry');
              }
              if (motionPolicyChanged && !geometryChanged) {
                this.capacityDeferred = new WeakSet();
                this.refreshMessageGeometries();
                this.reflowActiveMessages('policy');
              }
              if (geometryChanged || motionPolicyChanged) this.startRenderLoop();
              if (this.backgrounded) this.trimBackgroundQueue();
            }
            break;
          case 'setBackgrounded':
            this.backgrounded = data.backgrounded as boolean;
            if (this.backgrounded) this.trimBackgroundQueue();
            break;
          case 'clearPausedDuration':
            if (!this.pauseIncludesUserPause) this.pauseStartTime = null;
            break;
          case 'setPaused': {
            const shouldPause = data.paused as boolean;
            if (shouldPause && !this.isPaused) {
              if (this.animFrameId !== null) {
                cancelAnimationFrame(this.animFrameId);
                this.animFrameId = null;
              }
              this.beginPauseAccounting();
              this.isPaused = true;
            } else if (!shouldPause && this.isPaused) {
              this.isPaused = false;
              this.finishPauseAccounting();
              if (this.animFrameId === null && !this.isDestroyed) {
                if (!this.isUserPaused) this.startRenderLoop();
              }
            } else {
              this.isPaused = shouldPause;
            }
            break;
          }
          case 'updateTranslation': {
            // A skipped replacement may still send a translation for this ID.
            if (this.currentEpoch === this.interruptedBatchEpoch) break;
            const msgId = data.id as string;
            const translatedText = data.translatedText as string | null;
            const translationGeneration = (data.translationGeneration as number | undefined) ?? 0;
            const msg = this.messageById.get(msgId);
            if (
              msg &&
              translationGeneration === (this.config?.translationGeneration ?? 0) &&
              (translatedText === null ||
                !getRenderMessageResourceViolation({ ...msg, translatedText }))
            ) {
              this.pendingTranslations.set(msgId, {
                translatedText,
                ...(this.ctx?.canvas instanceof OffscreenCanvas
                  ? this.measureMessageGeometry(msg, translatedText)
                  : {
                      width: data.width as number,
                      height: data.height as number,
                      translationHeight: data.translationHeight as number,
                    }),
              });
              if (!('laneArrayIndices' in msg)) {
                this.capacityDeferred.delete(msg);
                this.startRenderLoop();
              }
            }
            break;
          }
          case 'setUserPaused': {
            const shouldPause = (data.paused as boolean) ?? false;
            if (shouldPause === this.isUserPaused) break;
            if (shouldPause) {
              this.pauseIncludesUserPause = true;
              this.beginPauseAccounting();
            }
            this.isUserPaused = shouldPause;
            if (shouldPause && this.animFrameId !== null) {
              cancelAnimationFrame(this.animFrameId);
              this.animFrameId = null;
            }
            if (!shouldPause) this.finishPauseAccounting();
            // Restart render loop if unpausing while not otherwise paused
            if (!this.isUserPaused && !this.isPaused && !this.isDestroyed) {
              if (this.animFrameId === null) {
                this.startRenderLoop();
              }
            }
            break;
          }
          case 'snapshotMessages': {
            const capturedNow = performance.now();
            const origin = performance.timeOrigin;
            const motionSnapshot = {
              capturedAtEpochMs: origin + capturedNow,
              effectiveNowEpochMs: origin + (this.pauseStartTime ?? capturedNow),
              isPaused: this.pauseStartTime !== null,
              viewportWidthPx: this.logicalWidth,
              exitPaddingPx: this.config?.exitPaddingPx ?? DEFAULT_SETTINGS.exitPaddingPx,
              activeMotions: this.activeMessages.map((message) => ({
                id: message.id,
                trackDrops: message.trackDrops !== false,
                mode: message.motion?.mode ?? this.effectiveMotionMode,
                startX: message.startX,
                width: message.width,
                height: message.height,
                y: message.y,
                laneIndex: message.laneIndex,
                laneSlotCount: message.laneSlotCount,
                durationMs: message.duration,
                startEpochMs: origin + message.startTime + message.pausedDuration,
                fadeStartEpochMs: origin + message.fadeStartTime + message.pausedDuration,
                speedTier: message.speedTier,
                wasPresented: message.wasPresented === true,
                ...(message.hasUndrawnPayload && { hasUndrawnPayload: true }),
              })),
            };
            self.postMessage({
              type: 'messageSnapshot',
              requestId: data.requestId,
              epoch: this.currentEpoch,
              activeMessageIds: this.activeMessages.map((message) => message.id),
              pendingMessageIds: this.pendingQueue.map((message) => message.id),
              processedBatchSequence: this.processedBatchSequence,
              totalRendered: this.totalRendered,
              totalPresented: this.totalPresented,
              totalPresentationUnknown: this.totalPresentationUnknown,
              motionSnapshot,
            });
            break;
          }
          case 'destroy':
            this.handleDestroy();
            break;
          case 'clearState':
            this.handleClearState((data.epoch as number | undefined) ?? this.currentEpoch);
            break;
          case 'laneDensity':
            this.laneDensityFactor = (data as { factor: number }).factor;
            if (this.canvas && this.config) {
              this.capacityDeferred = new WeakSet();
              this.initLanes(this.logicalWidth, this.logicalHeight);
              this.reflowActiveMessages();
              this.startRenderLoop();
            }
            break;
          case 'ping':
            self.postMessage({ type: 'pong' });
            break;
        }
      } catch (err) {
        self.postMessage({
          type: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } catch (err) {
      self.postMessage({ type: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }

  private recomputeConfigDerived(): void {
    if (!this.config) return;
    const c = this.config;
    this.invFadeMs = computeInvFadeDuration(c.fadeDurationMs);
    this.ageFadeRate = computeAgeFadeRate(c.maxMessageAgeMs);
    this.boundGetFont = (fontSize: number): string =>
      getFontString(fontSize, c.fontWeight, c.fontFamily);
    this.opacityConfig = {
      baseOpacity: c.opacity,
      fadeDurationMs: c.fadeDurationMs,
      invFadeDuration: this.invFadeMs,
      backlogOpacityMultiplier: c.backlogOpacityMultiplier,
      depthLayersEnabled: c.depthLayersEnabled,
      depthFarOpacityMul: c.depthFarOpacityMul,
      ageFadeRate: this.ageFadeRate,
    };
  }

  private measureTextCached(text: string, direction: TextDirection = 'ltr'): number {
    if (!this.ctx) return 0;
    const key = `${this.ctx.font}\u0000${direction}\u0000${text}`;
    let w = this.textMeasureCache.get(key);
    if (w === undefined) {
      const previousDirection = this.ctx.direction;
      const previousTextAlign = this.ctx.textAlign;
      this.ctx.direction = direction;
      this.ctx.textAlign = 'left';
      let m: TextMetrics;
      try {
        m = this.ctx.measureText(text);
      } finally {
        this.ctx.direction = previousDirection;
        this.ctx.textAlign = previousTextAlign;
      }
      w = measureBoundingBoxWidth(m);
      if (this.textMeasureCache.size >= WorkerRenderer.TEXT_MEASURE_CACHE_MAX) {
        const oldestKey = this.textMeasureCache.keys().next().value;
        if (oldestKey !== undefined) this.textMeasureCache.delete(oldestKey);
      }
      this.textMeasureCache.set(key, w);
    }
    return w;
  }

  private getFontFromConfig(fontSize: number): string {
    if (!this.config) return `${fontSize}px sans-serif`;
    return getFontString(fontSize, this.config.fontWeight, this.config.fontFamily);
  }

  /** The Worker's font metrics decide placement; transferred dimensions are provisional. */
  private measureMessageGeometry(
    message: WorkerMessage | ActiveMessage,
    translatedText = message.translatedText ?? null
  ): {
    width: number;
    height: number;
    translationHeight: number;
  } {
    const config = this.config;
    const ctx = this.ctx;
    if (!config || !ctx || !(ctx.canvas instanceof OffscreenCanvas))
      return {
        width: message.width,
        height: message.height,
        translationHeight: message.translationHeight ?? 0,
      };
    const kind =
      message.kind === 'superchat' || message.kind === 'membership' ? message.kind : 'text';
    const authorType: AuthorType =
      message.authorType === 'member' ||
      message.authorType === 'moderator' ||
      message.authorType === 'owner' ||
      message.authorType === 'verified'
        ? message.authorType
        : 'normal';
    const content: ChatMessage['content'] = (message.content ?? []).map((segment) =>
      segment.type === 'text'
        ? { type: 'text', content: segment.content }
        : {
            type: 'emoji',
            emoji: {
              url: segment.emojiUrl ?? '',
              alt: segment.emojiAlt ?? '',
              ...(segment.emojiFallbackText ? { fallbackText: segment.emojiFallbackText } : {}),
            },
          }
    );
    const source: ChatMessage = {
      id: message.id,
      kind,
      text: message.text,
      content,
      timestamp: 0,
      authorType,
      ...(message.author ? { author: message.author } : {}),
      ...(message.authorPhotoUrl ? { authorPhotoUrl: message.authorPhotoUrl } : {}),
      ...(message.membershipHeader ? { membershipHeader: message.membershipHeader } : {}),
      ...(kind === 'superchat'
        ? {
            superChat: {
              amount: message.superChatAmount ?? '',
              tier: 'blue' as const,
              ...(message.superChatStickerUrl
                ? {
                    sticker: {
                      url: message.superChatStickerUrl,
                      alt: message.superChatStickerAlt ?? '',
                    },
                  }
                : {}),
            },
          }
        : {}),
    };
    const measurement: DimensionMeasurement = {
      width: (text, font, direction) => {
        const previousFont = ctx.font;
        ctx.font = font;
        try {
          return this.measureTextCached(text, direction);
        } finally {
          ctx.font = previousFont;
        }
      },
      height: (font, fontSize) => measureTextHeight(fontSize, font, ctx),
      context: ctx,
    };
    return estimateTranslatedMessageDimensions(source, translatedText, config.translationMode, {
      fontSize: config.fontSize,
      showAuthor:
        kind === 'superchat'
          ? (config.showAuthor.superChat ?? true)
          : (config.showAuthor[authorType] ?? true),
      fontWeight: config.fontWeight,
      fontFamily: config.fontFamily,
      maxBodyLines: {
        superchat: config.superChatMaxBodyLines,
        membership: config.membershipMaxBodyLines,
      },
      showSuperChatAmount: config.showSuperChatAmount,
      letterSpacing: getSpeedTier(message, config) === SPEED_TIER.FAR ? '1px' : '0px',
      outlineWidthPx: config.outlineWidthPx,
      availableWidth: this.logicalWidth,
      backgroundColor: config.backgroundColors[authorType] ?? '#00000000',
      mode: this.effectiveMotionMode,
      measurement,
      superChatLayout: config.superChatLayout,
    });
  }

  private refreshMessageGeometries(): void {
    for (const message of this.messageById.values()) {
      const pending = this.pendingTranslations.get(message.id);
      const geometry = this.measureMessageGeometry(message);
      message.width = geometry.width;
      message.height = geometry.height;
      message.translationHeight = geometry.translationHeight;
      if (pending)
        Object.assign(pending, this.measureMessageGeometry(message, pending.translatedText));
    }
  }

  private static estimateBitmapBytes(bitmap: ImageBitmap): number {
    return bitmap.width * bitmap.height * 4;
  }

  private get pendingQueueLimit(): number {
    const limit = this.config?.queueMaxSize ?? DEFAULT_SETTINGS.queueMaxSize;
    return this.backgrounded
      ? getBackgroundQueueLimit(
          limit,
          this.config?.backgroundQueueMax ?? DEFAULT_SETTINGS.backgroundQueueMax
        )
      : limit;
  }

  private trimBackgroundQueue(): void {
    if (this.pendingQueue.length <= this.pendingQueueLimit) return;
    this.sortPendingQueueIfNeeded();
    for (const evicted of this.pendingQueue.splice(this.pendingQueueLimit)) {
      this.releaseEvictedPendingMessage(evicted);
    }
    this.postCapacityReceipt();
    this.postStats(true);
  }

  private enqueueMessage(msg: WorkerMessage): boolean {
    Object.assign(msg, this.measureMessageGeometry(msg));
    this.capacityDeferred.delete(msg);
    if (msg.actionType === 'replace' && this.replaceMessage(msg)) return true;

    if (this.pendingQueue.length >= this.pendingQueueLimit) {
      let minIdx = 0;
      for (let i = 1; i < this.pendingQueue.length; i++) {
        const priority = this.pendingQueue[i]?.priority ?? 0;
        const lowest = this.pendingQueue[minIdx]?.priority ?? 0;
        // Background trimming keeps the oldest entry at equal priority.
        if (priority < lowest || (this.backgrounded && priority === lowest)) {
          minIdx = i;
        }
      }
      const lowestPriority = this.pendingQueue[minIdx]?.priority;
      const soleOrdinary =
        !this.backgrounded &&
        lowestPriority === 0 &&
        this.pendingQueue.filter((entry) => entry.priority === 0).length === 1;
      const replaceOrdinary = !this.backgrounded && msg.priority === 0 && lowestPriority === 0;
      if (
        lowestPriority !== undefined &&
        (replaceOrdinary || (msg.priority > lowestPriority && !soleOrdinary))
      ) {
        const evicted = this.pendingQueue[minIdx];
        if (evicted) this.releaseEvictedPendingMessage(evicted);
        // Append after eviction so equal-priority overflow removes the next
        // oldest pending message instead of repeatedly replacing this newcomer.
        this.pendingQueue.splice(minIdx, 1);
      } else {
        this.recordDrop(msg, 'queue_priority');
        return false;
      }
    }
    this.pendingQueue.push(msg);
    this.messageById.set(msg.id, msg);
    this.pendingQueueSortNeeded = true;
    if (this.animFrameId === null && !this.isDestroyed) {
      this.startRenderLoop();
    }
    return true;
  }

  private releaseEvictedPendingMessage(message: WorkerMessage): void {
    this.recordDrop(message, 'queue_replaced');
    this.removeMessageLookup(message.id);
    this.capacityDeferred.delete(message);
    this.releaseQueuedAssetsForOwner(message.id);
  }

  private removeMessageLookup(id: string): void {
    // The next payload can reuse this ID before the next translation drain.
    this.messageById.delete(id);
    this.pendingTranslations.delete(id);
  }

  private recordDrop(message: Pick<WorkerMessage, 'trackDrops'>, reason: WorkerDropReason): void {
    if (message.trackDrops === false || this.totalDrops >= Number.MAX_SAFE_INTEGER) return;
    this.totalDrops++;
    this.dropReasons[reason]++;
  }

  /** Replace pending or active render state without creating a duplicate ID. */
  private replaceMessage(msg: WorkerMessage): boolean {
    const existing = this.messageById.get(msg.id);
    if (!existing) return false;
    this.pendingTranslations.delete(msg.id);
    this.releaseQueuedAssetsForOwner(msg.id);

    if (!('laneArrayIndices' in existing)) {
      const pendingIndex = this.pendingQueue.indexOf(existing);
      if (pendingIndex < 0) return false;
      const accounting = mergePresentationAccounting(
        existing.presentationAccounting,
        msg.presentationAccounting
      );
      const replacement = {
        ...msg,
        ...(accounting && { presentationAccounting: accounting }),
        trackDrops: existing.trackDrops !== false,
      };
      if (msg.priority === existing.priority) {
        this.pendingQueue[pendingIndex] = replacement;
      } else {
        this.pendingQueue.splice(pendingIndex, 1);
        this.pendingQueue.push(replacement);
        this.pendingQueueSortNeeded = true;
      }
      this.messageById.set(msg.id, replacement);
      if (this.animFrameId === null && !this.isDestroyed) this.startRenderLoop();
      return true;
    }

    releaseCardPlan(existing);
    this.activeBidiPlans.delete(msg.id);
    if (msg.presentationAccounting === 'reported') existing.wasPresented = true;
    if (existing.wasPresented) existing.hasUndrawnPayload = true;
    if (!existing.wasPresented && msg.presentationAccounting === 'unknown') {
      existing.presentationAccountingUnknown = true;
    }
    existing.text = msg.text;
    if (msg.canonicalText !== undefined) existing.canonicalText = msg.canonicalText;
    else delete existing.canonicalText;
    existing.content = msg.content ?? [];
    existing.ghostText = getDisplayText(existing.content);
    existing.speedTier = this.config ? getSpeedTier(msg, this.config) : existing.speedTier;
    existing.translatedText = msg.translatedText ?? null;
    if (msg.translatedText) {
      existing.translatedContent = [{ type: 'text', content: msg.translatedText }];
    } else {
      delete existing.translatedContent;
    }
    if (msg.translationHeight !== undefined) {
      existing.translationHeight = msg.translationHeight;
    } else {
      delete existing.translationHeight;
    }

    if (msg.authorType !== undefined) existing.authorType = msg.authorType;
    else delete existing.authorType;
    if (msg.kind !== undefined) existing.kind = msg.kind;
    else delete existing.kind;
    if (msg.author !== undefined) existing.author = msg.author;
    else delete existing.author;
    if (msg.authorPhotoUrl !== undefined) existing.authorPhotoUrl = msg.authorPhotoUrl;
    else delete existing.authorPhotoUrl;
    if (msg.superChatAmount !== undefined) existing.superChatAmount = msg.superChatAmount;
    else delete existing.superChatAmount;
    if (msg.superChatStickerUrl !== undefined) {
      existing.superChatStickerUrl = msg.superChatStickerUrl;
    } else {
      delete existing.superChatStickerUrl;
    }
    if (msg.superChatStickerAlt !== undefined)
      existing.superChatStickerAlt = msg.superChatStickerAlt;
    else delete existing.superChatStickerAlt;
    if (msg.membershipHeader !== undefined) existing.membershipHeader = msg.membershipHeader;
    else delete existing.membershipHeader;
    if (msg.cardConfigWorker !== undefined) existing.cardConfigWorker = msg.cardConfigWorker;
    else delete existing.cardConfigWorker;

    if (this.config) {
      existing.color = resolveRegularMessageColor(
        msg.userColor,
        this.config.preserveUserColor,
        msg.authorType ? this.config.authorColors[msg.authorType] : undefined,
        this.config.color || DEFAULT_TEXT_COLOR,
        false
      );
      if (msg.userColor !== undefined) existing.userColor = msg.userColor;
      else delete existing.userColor;
      delete existing.colorOverride;
    }
    this.applyActiveMessageGeometry(existing, msg.width, msg.height);
    this.messageById.set(msg.id, existing);
    this.prefetchMessageImages(msg);
    this.reflowActiveMessages();
    return true;
  }

  private sortPendingQueueIfNeeded(): void {
    if (!this.pendingQueueSortNeeded || this.pendingQueue.length === 0) return;
    this.pendingQueue.sort((a, b) => b.priority - a.priority);
    this.pendingQueueSortNeeded = false;
  }

  private startRenderLoop(): void {
    if (this.animFrameId !== null || this.isPaused || this.isUserPaused || this.isDestroyed) return;
    const frame = (_t: number): void => {
      this.animFrameId = null;
      if (this.isDestroyed || this.isPaused || this.isUserPaused) return;
      this.renderFrame();
      if (
        this.activeMessages.length === 0 &&
        this.pendingQueue.every((message) => this.capacityDeferred.has(message))
      ) {
        const now = performance.now();
        if (this.idleSince === null) {
          this.idleSince = now;
        } else if (now - this.idleSince >= IDLE_GRACE_PERIOD_MS) {
          // Report idle immediately so Main sees both zero active messages
          // and any pending messages that still need capacity.
          this.postStats(true);
          this.idleSince = null;
          return;
        }
      } else {
        this.idleSince = null;
      }
      this.animFrameId = requestAnimationFrame(frame);
    };
    this.animFrameId = requestAnimationFrame(frame);
  }

  /** Start one elapsed-time freeze interval shared by every pause cause. */
  private beginPauseAccounting(): void {
    this.pauseStartTime ??= performance.now();
  }

  /** Apply a completed freeze interval once after the final pause cause clears. */
  private finishPauseAccounting(): void {
    if (this.isPaused || this.isUserPaused || this.pauseStartTime === null) return;
    const interval = measurePause(
      this.pauseStartTime,
      this.config?.maxMessageAgeMs ?? DEFAULT_SETTINGS.maxMessageAgeMs,
      this.pauseIncludesUserPause
    );
    for (const msg of this.activeMessages) {
      msg.pausedDuration += messagePauseAdjustment(msg, interval);
    }
    shiftLaneTimersShared(this.laneState, interval.durationMs);
    this.entryPacing.shift(interval.durationMs);
    this.pauseStartTime = null;
    this.pauseIncludesUserPause = false;
  }

  /** Report cumulative Worker-owned render state at a bounded cadence. */
  private postStats(force = false): void {
    if (!force) {
      this.statsFrameCounter++;
      if (this.statsFrameCounter < 60) return;
    }
    this.statsFrameCounter = 0;

    const now = performance.now();
    let occupiedLanes = 0;
    for (const [, availableAt] of this.laneHeap) {
      if (availableAt > now) occupiedLanes++;
    }
    const laneUtilization = this.laneHeap.length > 0 ? occupiedLanes / this.laneHeap.length : 0;

    const stats: WorkerStatsMessage = {
      type: 'stats',
      activeMessages: this.activeMessages.length,
      pendingQueueDepth: this.pendingQueue.length,
      totalRendered: this.totalRendered,
      totalPresented: this.totalPresented,
      totalPresentationUnknown: this.totalPresentationUnknown,
      totalDrops: this.totalDrops,
      dropReasons: { ...this.dropReasons },
      processedBatchSequence: this.processedBatchSequence,
      laneUtilization,
      activeMessageIds: this.activeMessages.map((msg) => msg.id),
      pendingMessageIds: this.pendingQueue.map((msg) => msg.id),
    };
    self.postMessage(stats);
  }

  /** Publish queue capacity immediately instead of waiting for periodic stats. */
  private getQueueCapacity() {
    let minimumPendingPriority: number | null = null;
    for (const pending of this.pendingQueue) {
      minimumPendingPriority =
        minimumPendingPriority === null
          ? pending.priority
          : Math.min(minimumPendingPriority, pending.priority);
    }
    return {
      epoch: this.currentEpoch,
      batchSequence: this.processedBatchSequence,
      pendingQueueDepth: this.pendingQueue.length,
      minimumPendingPriority,
    };
  }

  private postCapacityReceipt(): void {
    if (this.processedBatchSequence < 1) return;
    self.postMessage({ type: 'capacityUpdate', ...this.getQueueCapacity() });
  }

  private handleDestroy(): void {
    releaseCardPlans(this.activeMessages);
    this.activeBidiPlans.clear();
    this.entryPacing.clear();
    this.drainCursors.clear();
    this.drainResumePriority = undefined;
    this.higherPrioritySuccesses = 0;
    this.isDestroyed = true;
    this.fetchGeneration++;
    for (const controller of this.fetchControllers) controller.abort();
    this.fetchControllers.clear();
    this.fetching.clear();
    // Native bitmap decoding cannot be aborted. Retire its waiters now; the
    // generation guard still closes any bitmap that completes after destroy.
    for (const task of this.imageFetchTasks.values()) task.resolve();
    this.imageFetchTasks.clear();
    this.uncacheableImageUrls.clear();
    this.failedImageFetches.clear();
    this.pendingTranslations.clear();
    if (this.animFrameId !== null) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
    this.ctx = null;
    this.canvas = null;
    this.activeMessages.length = 0;
    this.activeMessagesByLane.clear();
    this.pendingQueue.length = 0;
    this.textBitmapCache.clear();
    resetBidiLayoutCaches();
    this.emojiCache.clear();
    this.authorPhotoCache.clear();
    this.stickerCache.clear();
    this.superChatGradientCache.clear();
    this.messageById.clear();
    // Acknowledge the destroy request so the main thread can terminate
    // without waiting for the 500ms safety timeout.
    self.postMessage({ type: 'ack' });
  }

  /**
   * Clear renderer state for a fresh restart (used by performOverlayRefresh).
   * Resets active messages, pending queue, and lane allocator while
   * preserving decoded-image and text-bitmap caches.
   */
  private handleClearState(epoch = this.currentEpoch): void {
    releaseCardPlans(this.activeMessages);
    this.activeBidiPlans.clear();
    this.entryPacing.clear();
    this.drainCursors.clear();
    this.drainResumePriority = undefined;
    this.higherPrioritySuccesses = 0;
    this.clearQueuedOwnedAssets();
    this.activeMessages.length = 0;
    this.activeMessagesByLane.clear();
    this.pendingQueue.length = 0;
    this.messageById.clear();
    this.pendingTranslations.clear();
    this.currentEpoch = epoch;
    resetBidiLayoutCaches();
    // Rebuild lane allocator from existing dimensions (numLanes/laneHeight
    // are preserved from the last initLanes/resize call).
    const now = this.pauseStartTime ?? performance.now();
    this.laneHeap = buildLaneHeap(this.numLanes, now, this.laneIndexToHeapIndex);
    this.speedTierLanes.clear();
    this.collidedLanes.clear();
    self.postMessage({ type: 'clearStateAck', epoch: this.currentEpoch });
    this.postStats(true);
  }

  private get laneState(): LaneAllocationState {
    return {
      heap: this.laneHeap,
      indexMap: this.laneIndexToHeapIndex,
      numLanes: this.numLanes,
      speedTierLanes: this.speedTierLanes,
      collidedLanes: this.collidedLanes,
    };
  }

  /** Reposition active messages and restore their lane reservations after resize. */
  private reflowActiveMessages(reason: 'geometry' | 'policy' = 'geometry'): void {
    if (this.config && this.ctx) {
      for (const message of this.activeMessages) {
        if (message.kind !== 'text') continue;
        getRegularContentBounds(
          { text: message.text, content: message.content ?? [] },
          this.getFontFromConfig(this.config.fontSize),
          this.config.fontSize,
          this.ctx
        );
        if (message.author) {
          const size = Math.round(this.config.fontSize * rendererLayout.authorFontScale);
          getRegularContentBounds(
            { text: message.author, content: [] },
            this.getFontFromConfig(size),
            size,
            this.ctx
          );
        }
      }
    }
    const config = this.config;
    if (!config) return;
    const now = this.pauseStartTime ?? performance.now();
    if (this.numLanes <= 0 || this.laneHeight <= 0) {
      this.laneHeap = buildLaneHeap(0, now, this.laneIndexToHeapIndex);
      this.speedTierLanes.clear();
      this.collidedLanes.clear();
      this.activeMessagesByLane.clear();
      this.entryPacing.clear();
      for (const message of this.activeMessages) {
        message.reflowHidden = true;
        message.laneSlotCount = 0;
        message.laneArrayIndices.length = 0;
      }
      return;
    }
    const mode = this.effectiveMotionMode;
    const expiredAtReflow: ActiveMessage[] = [];
    const candidates = this.activeMessages.flatMap((message) => {
      const previous = previousMotionPlan(message, mode, this.logicalWidth, config.exitPaddingPx);
      if (previous.endTime <= now) {
        this.activeBidiPlans.delete(message.id);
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
        screenWidth: this.logicalWidth,
        messageWidth: message.width,
        velocityPxPerSec: this.getMessageVelocity(message, message.speedTier),
        scrollDurationMinMs: config.scrollDurationMinMs,
        scrollDurationMaxMs: config.scrollDurationMaxMs,
        exitPaddingPx: config.exitPaddingPx,
        topBottomDurationMs: config.topBottomDurationMs,
        durationMultiplier:
          message.authorType === 'moderator' || message.authorType === 'owner'
            ? config.modOwnerDurationMultiplier
            : 1,
      });
      return [
        {
          message,
          laneIndex: message.laneIndex,
          preferredY: message.y,
          height: message.height,
          motion: reflowMotionPlan(previous, next, now, config.exitPaddingPx, reason),
        },
      ];
    });
    const reconciled = reconcileMessagePlacements(candidates, {
      laneCount: this.numLanes,
      laneHeight: this.laneHeight,
      laneSpacing: config.laneSpacing,
      viewportHeight: this.logicalHeight,
      safeTop: config.safeTop,
      safeBottom: config.safeBottom,
      mode: config.danmakuMode,
      headwayGapRatio: config.headwayGapRatio,
      now,
    });
    this.laneHeap = buildLaneHeap(this.numLanes, now, this.laneIndexToHeapIndex);
    this.speedTierLanes.clear();
    this.collidedLanes.clear();
    this.activeMessagesByLane.clear();
    this.activeMessages.length = 0;
    this.entryPacing.clear();
    for (const placement of reconciled.placements) {
      const message = placement.message;
      delete message.reflowHidden;
      applyReflowMotion(message, placement.motion, now);
      message.motion = placement.motion;
      this.entryPacing.commit(
        message.priority ?? 0,
        message.speedTier,
        now,
        config.isReplayMode,
        placement.motion
      );
      message.laneIndex = placement.laneIndex;
      message.laneSlotCount = placement.slotCount;
      message.y = placement.y;
      message.laneArrayIndices.length = 0;
      this.activeMessages.push(message);
      addMessageToLaneIndex(this.activeMessagesByLane, message, placement.slotCount);
      this.commitPlacement(
        placement.laneIndex,
        placement.slotCount,
        placement.motion.startTime,
        placement.motion.durationMs,
        message.speedTier,
        placement.motion.isScrolling ? message.width : undefined,
        placement.motion.horizontalStaggerPx
      );
    }
    for (const dropped of reconciled.dropped) {
      // A temporary safe-zone loss does not consume an active message.
      dropped.message.reflowHidden = true;
      dropped.message.laneSlotCount = 0;
      dropped.message.laneArrayIndices.length = 0;
      this.activeMessages.push(dropped.message);
    }
    for (const message of expiredAtReflow) {
      message.reflowHidden = true;
      message.laneSlotCount = 0;
      message.laneArrayIndices.length = 0;
      this.activeMessages.push(message);
    }
  }

  /** Geometry is reconciled once after the bounded translation/configuration batch. */
  private applyActiveMessageGeometry(msg: ActiveMessage, width: number, height: number): void {
    msg.width = width;
    msg.height = height;
  }

  private initLanes(_width: number, height: number): void {
    if (!this.config || !this.ctx) return;
    const baseHeight = getRegularRowHeight(
      this.config.fontSize,
      this.config.fontWeight,
      this.config.fontFamily,
      this.config.outlineWidthPx,
      this.ctx
    );
    this.laneHeight = getRowGridHeight(baseHeight, this.config.laneSpacing, this.laneDensityFactor);
    const usableHeight = height * (1 - this.config.safeTop - this.config.safeBottom);
    this.numLanes = Math.max(0, Math.ceil(usableHeight / this.laneHeight));
    const now = performance.now();
    this.laneHeap = buildLaneHeap(this.numLanes, now, this.laneIndexToHeapIndex);
    this.speedTierLanes.clear();
  }

  private static resetBatch(state: LaneAllocationState, now: number): void {
    resetBatchShared(state, now);
  }

  private findPlacement(
    msgHeight: number,
    speedTier: number,
    now: number,
    strategy: LaneSelectionStrategy
  ): {
    laneIndex: number;
    waitMs: number;
    laneY: number;
    slotCount: number;
    verticalOffset: number;
  } | null {
    if (this.laneHeap.length === 0) return null;
    const maxWaitMs = this.config?.scrollDurationMaxMs ?? DEFAULT_SETTINGS.scrollDurationMaxMs;
    const slotCount = getRowSlotCount(msgHeight, this.laneHeight, this.config?.laneSpacing ?? 0);
    const usableHeight =
      this.logicalHeight * (1 - (this.config?.safeTop ?? 0) - (this.config?.safeBottom ?? 0));
    for (let attempt = 0; attempt < this.numLanes; attempt++) {
      const result = findPlacementShared(
        this.laneState,
        now,
        msgHeight,
        this.laneHeight,
        maxWaitMs,
        speedTier,
        Math.random,
        strategy,
        true,
        this.config?.laneSpacing ?? 0
      );
      if (!result) return null;
      const verticalOffset = getSafeRowContentOffset(
        msgHeight,
        this.laneHeight,
        this.config?.laneSpacing ?? 0,
        result.laneIndex,
        usableHeight
      );
      if (verticalOffset !== null) {
        const laneY = computeLaneY(
          result.laneIndex,
          this.logicalHeight,
          this.config?.safeTop ?? 0,
          this.laneHeight
        );
        return { ...result, laneY, slotCount, verticalOffset };
      }
      this.collidedLanes.add(result.laneIndex);
    }
    return null;
  }

  private commitPlacement(
    laneIndex: number,
    slotCount: number,
    startTime: number,
    durationMs: number,
    speedTier: number,
    msgWidth?: number,
    entryOffsetPx = 0
  ): void {
    if (!this.config) return;
    const screenWidth = this.logicalWidth || 1920;
    const occupancyMs = computeOccupancyMsShared(
      durationMs,
      this.config.exitPaddingPx,
      this.config.headwayGapRatio,
      msgWidth,
      screenWidth,
      entryOffsetPx
    );
    commitPlacementShared(
      this.laneState,
      laneIndex,
      slotCount,
      startTime,
      occupancyMs,
      durationMs,
      speedTier
    );
  }

  private get effectiveMotionMode(): WorkerConfig['danmakuMode'] {
    return resolveEffectiveMotionMode(
      this.config?.danmakuMode ?? 'scroll',
      this.config?.reducedMotion ?? false,
      this.config?.ignoreReducedMotion ?? false
    );
  }

  private activateMessage(
    msg: WorkerMessage,
    now: number,
    placement: {
      laneIndex: number;
      waitMs: number;
      laneY: number;
      slotCount: number;
      verticalOffset: number;
    },
    batchIndex: number,
    previousStaggerDelayMs: number,
    speedTier: number,
    screenWidth: number,
    _screenHeight: number,
    precomputedMotion?: MessageMotionPlan
  ): number {
    if (!this.config) return previousStaggerDelayMs;
    const mode = this.effectiveMotionMode;
    const speed = this.getMessageVelocity(msg, speedTier);
    const durationMultiplier =
      msg.authorType === 'moderator' || msg.authorType === 'owner'
        ? this.config.modOwnerDurationMultiplier
        : 1;
    const motion =
      precomputedMotion ??
      computeMessageMotionPlan({
        mode,
        now,
        batchIndex,
        ...this.entryPacing.input(msg.priority, speedTier, now, this.config.isReplayMode),
        isReplay: this.config.isReplayMode,
        previousStaggerDelayMs,
        queueDepth: this.pendingQueue.length,
        // oxlint-disable-next-line typescript/no-non-null-assertion -- fastRandom yields [0, 1), bounding the index to this 256-entry table.
        staggerSample: WorkerRenderer.STAGGER_EXP_TABLE[(fastRandom() * 256) >>> 0]!,
        maxStaggerDelayMs: this.config.staggerMaxDelayMs,
        mediumStaggerDelayMs: this.config.staggerMediumDelayMs,
        placementWaitMs: placement.waitMs,
        screenWidth,
        messageWidth: msg.width,
        velocityPxPerSec: speed,
        scrollDurationMinMs: this.config.scrollDurationMinMs,
        scrollDurationMaxMs: this.config.scrollDurationMaxMs,
        exitPaddingPx: this.config.exitPaddingPx,
        topBottomDurationMs: this.config.topBottomDurationMs,
        durationMultiplier,
      });
    const slotCount = placement.slotCount;
    const laneY = placement.laneY + placement.verticalOffset;
    const authorColor = resolveRegularMessageColor(
      msg.userColor,
      this.config.preserveUserColor,
      msg.authorType ? this.config.authorColors[msg.authorType] : undefined,
      this.config.color || DEFAULT_TEXT_COLOR,
      false
    );
    const am: ActiveMessage = {
      id: msg.id,
      motion,
      x: motion.startX,
      y: laneY,
      startX: motion.startX,
      width: msg.width,
      height: msg.height,
      fadeStartTime: motion.startTime,
      startTime: motion.startTime,
      duration: motion.durationMs,
      invDuration: 1 / Math.max(1, motion.durationMs),
      pausedDuration: 0,
      laneIndex: placement.laneIndex,
      laneSlotCount: slotCount,
      laneArrayIndices: [],
      speedTier,
      text: msg.text,
      ...(msg.canonicalText !== undefined ? { canonicalText: msg.canonicalText } : {}),
      color: authorColor,
      ghostText: getDisplayText(msg.content ?? []),
      content: msg.content ?? [],
    };
    am.priority = msg.priority;
    am.isBacklog = msg.isBacklog;
    if (msg.burstSpeedMultiplier !== undefined) am.burstSpeedMultiplier = msg.burstSpeedMultiplier;
    if (msg.trackDrops !== undefined) am.trackDrops = msg.trackDrops;
    if (msg.presentationAccounting === 'reported') {
      am.wasPresented = true;
      am.hasUndrawnPayload = true;
    }
    if (msg.presentationAccounting === 'unknown') am.presentationAccountingUnknown = true;
    if (msg.authorType !== undefined) am.authorType = msg.authorType;
    if (msg.kind !== undefined) am.kind = msg.kind;
    if (msg.userColor !== undefined) am.userColor = msg.userColor;
    if (msg.translatedText !== undefined) {
      am.translatedText = msg.translatedText;
      if (msg.translatedText) {
        am.translatedContent = [{ type: 'text', content: msg.translatedText }];
      }
    }
    if (msg.translationHeight !== undefined) am.translationHeight = msg.translationHeight;
    if (msg.author !== undefined) am.author = msg.author;
    if (msg.authorPhotoUrl !== undefined) am.authorPhotoUrl = msg.authorPhotoUrl;
    if (msg.superChatAmount !== undefined) am.superChatAmount = msg.superChatAmount;
    if (msg.superChatStickerUrl !== undefined) am.superChatStickerUrl = msg.superChatStickerUrl;
    if (msg.superChatStickerAlt !== undefined) am.superChatStickerAlt = msg.superChatStickerAlt;
    if (msg.membershipHeader !== undefined) am.membershipHeader = msg.membershipHeader;
    if (msg.cardConfigWorker !== undefined) am.cardConfigWorker = msg.cardConfigWorker;
    this.commitPlacement(
      placement.laneIndex,
      slotCount,
      motion.startTime,
      motion.durationMs,
      speedTier,
      motion.isScrolling ? msg.width : undefined,
      motion.horizontalStaggerPx
    );
    this.activeMessages.push(am);
    this.entryPacing.commit(msg.priority, speedTier, now, this.config.isReplayMode, motion);
    this.totalRendered = Math.min(Number.MAX_SAFE_INTEGER, this.totalRendered + 1);
    // Register in per-lane index for O(lanes) collision checks (Issue 7).
    addMessageToLaneIndex(this.activeMessagesByLane, am, slotCount);
    this.messageById.set(msg.id, am);
    this.prefetchMessageImages(msg);
    return motion.staggerDelayMs;
  }

  private prefetchMessageImages(msg: WorkerMessage): void {
    if (!this.config) return;
    const assets = resolveRequiredRenderAssets(msg, this.config.showAuthor);
    if (assets.emojiUrls.length > 0) {
      void this.prefetchImages(assets.emojiUrls, this.emojiCache, msg.id);
    }
    if (assets.authorPhotoUrl) {
      void this.prefetchImages([assets.authorPhotoUrl], this.authorPhotoCache, msg.id);
    }
    if (assets.stickerUrl) {
      void this.prefetchImages([assets.stickerUrl], this.stickerCache, msg.id);
    }
  }

  private getMessageVelocity(
    msg: Pick<WorkerMessage, 'burstSpeedMultiplier'>,
    speedTier: number
  ): number {
    if (!this.config) return 1;
    if (speedTier === SPEED_TIER.BACKLOG) {
      return computeBacklogSpeed(this.config.speedPxPerSec, this.config.backlogSpeedMultiplier);
    }
    let speed = this.config.speedPxPerSec;
    if (msg.burstSpeedMultiplier && msg.burstSpeedMultiplier > 1) speed *= msg.burstSpeedMultiplier;
    switch (speedTier) {
      case SPEED_TIER.FAR:
        return Math.max(30, speed * this.config.depthFarSpeedMul);
      case SPEED_TIER.NEAR:
        return speed * this.config.depthNearSpeedMul;
      default:
        return speed;
    }
  }

  private renderFrame(): void {
    if (!this.ctx || !this.canvas || !this.config || this.isPaused || this.isUserPaused) return;

    this.applyPendingTranslations();

    // Detect OffscreenCanvas context loss (GPU driver reset, etc.).
    // Signal the main thread so it can fall back to main-thread rendering.
    // OffscreenCanvasRenderingContext2D.isContextLost() is available in
    // Chrome 130+ and Firefox 135+.
    try {
      if (typeof this.ctx.isContextLost === 'function' && this.ctx.isContextLost()) {
        self.postMessage({ type: 'contextLost' });
        return;
      }
    } catch {
      self.postMessage({ type: 'contextLost' });
      return;
    }

    const cfg = this.config;
    const now = performance.now();
    const frameId = ++this.presentationFrameId;
    const width = this.logicalWidth;
    const height = this.logicalHeight;
    const pendingDepthBeforeDrain = this.pendingQueue.length;
    this.sortPendingQueueIfNeeded();
    // Anti-block gate: check if drainQueue should run
    let shouldDrain = this.pendingQueue.some((message) => !this.capacityDeferred.has(message));
    if (shouldDrain) {
      let occupiedCount = 0;
      for (let h = 0; h < this.laneHeap.length; h++) {
        const entry = this.laneHeap[h];
        if (entry && entry[1] > now) occupiedCount++;
      }
      const laneUtilization = occupiedCount / Math.max(1, this.numLanes);
      if (laneUtilization >= 1 - ANTI_BLOCK_FREE_RATIO) {
        if (!cfg.isReplayMode) {
          const acceptProbability = (1 - laneUtilization) / ANTI_BLOCK_FREE_RATIO;
          const antiBlockActive = Math.random() >= acceptProbability;
          if (antiBlockActive) {
            if (this.antiBlockStartTime === 0) {
              this.antiBlockStartTime = now;
            }
            const front = this.pendingQueue.find((message) => !this.capacityDeferred.has(message));
            const forceDrain = now - this.antiBlockStartTime >= ANTI_BLOCK_MAX_DURATION_MS;
            if (forceDrain) {
              this.antiBlockStartTime = now;
            }
            const highPriorityFront = front
              ? front.priority >= ANTI_BLOCK_PRIORITY_THRESHOLD
              : false;
            shouldDrain = forceDrain || highPriorityFront;
          } else {
            this.antiBlockStartTime = 0;
          }
        } else {
          this.antiBlockStartTime = 0;
        }
      } else {
        this.antiBlockStartTime = 0;
      }
    } else {
      this.antiBlockStartTime = 0;
    }
    if (shouldDrain) {
      WorkerRenderer.resetBatch(this.laneState, now);
      this.drainQueue(now, width, height);
    }
    if (this.pendingQueue.length !== pendingDepthBeforeDrain) this.postCapacityReceipt();
    // ── Merged cleanup + pre-scan (single pass) ──────────────────────
    for (const bucket of this.farOpacityBuckets) bucket.length = 0;
    for (const bucket of this.midOpacityBuckets) bucket.length = 0;
    for (const bucket of this.nearOpacityBuckets) bucket.length = 0;
    const isScrolling =
      this.effectiveMotionMode === 'scroll' || this.effectiveMotionMode === 'reverse';
    const strokeWidth =
      this.config.outlineWidthPx > 0 && this.config.outlineOpacity > 0
        ? this.config.outlineWidthPx
        : 0;
    let writeIdx = 0;
    this.expiredMessagesScratch.length = 0;
    for (let i = 0; i < this.activeMessages.length; i++) {
      const msg = this.activeMessages[i];
      if (!msg) continue;
      const elapsed = now - msg.startTime - msg.pausedDuration;
      // Expired: remove via skip (don't write to writeIdx position)
      if (elapsed >= msg.duration) {
        this.removeMessageLookup(msg.id);
        this.releaseQueuedAssetsForOwner(msg.id);
        releaseCardPlan(msg);
        this.activeBidiPlans.delete(msg.id);
        this.expiredMessagesScratch.push(msg);
        continue;
      }
      // Keep message (in-place compaction)
      this.activeMessages[writeIdx++] = msg;
      // Still in stagger delay — keep but skip rendering
      if (elapsed < 0 || msg.reflowHidden) continue;
      // ── Render pre-compute ──
      // Save previous position for temporal frame blending (FAR-tier motion blur)
      if (msg.speedTier === SPEED_TIER.FAR) {
        msg._prevX = msg.x;
        msg._prevY = msg.y;
      }
      msg.x = messageXAtElapsed(
        this.effectiveMotionMode,
        msg.startX,
        msg.width,
        width,
        this.config.exitPaddingPx,
        elapsed,
        msg.duration
      );
      const fadeElapsed = now - msg.fadeStartTime - msg.pausedDuration;
      const opacity = this.opacityConfig
        ? computeMessageOpacity(
            msg.speedTier === SPEED_TIER.BACKLOG,
            fadeElapsed,
            msg.duration,
            isScrolling,
            msg.speedTier,
            this.opacityConfig,
            elapsed
          )
        : 0;
      if (opacity <= 0) continue;
      const bucketIndex = Math.min(
        OPACITY_BUCKETS - 1,
        Math.round(opacity * (OPACITY_BUCKETS - 1))
      );
      msg._frameElapsed = elapsed;
      // Route to the correct speed-tier bucket for z-order rendering
      if (msg.speedTier === SPEED_TIER.FAR) {
        this.farOpacityBuckets[bucketIndex]?.push(msg);
      } else if (msg.speedTier === SPEED_TIER.NEAR) {
        this.nearOpacityBuckets[bucketIndex]?.push(msg);
      } else {
        this.midOpacityBuckets[bucketIndex]?.push(msg);
      }
    }
    this.activeMessages.length = writeIdx;
    for (const expired of this.expiredMessagesScratch) {
      removeMessageFromLaneIndex(this.activeMessagesByLane, expired, expired.laneSlotCount);
    }
    // ── Clear canvas ────────────────────────────────────────────────
    this.ctx.clearRect(0, 0, this.logicalWidth, this.logicalHeight);
    if (writeIdx === 0) {
      this.postStats();
      return;
    }
    this.ctx.textBaseline = 'top';
    const getFont = this.boundGetFont;
    // Render FAR → MID → NEAR for correct z-order
    for (const tierBucket of this.tierOpacityBuckets) {
      for (let bucketIndex = 1; bucketIndex < OPACITY_BUCKETS; bucketIndex++) {
        const entries = tierBucket[bucketIndex];
        if (!entries || entries.length === 0) continue;
        this.ctx.globalAlpha = bucketIndex / (OPACITY_BUCKETS - 1);
        try {
          for (const msg of entries) {
            let renderColor = msg.colorOverride || msg.color;
            if (cfg.depthLayersEnabled && msg.speedTier === SPEED_TIER.FAR && !msg.colorOverride) {
              renderColor = resolveRegularMessageColor(
                undefined,
                false,
                msg.color,
                msg.color,
                true
              );
              msg.colorOverride = renderColor;
            }
            const sx = Math.floor(msg.x);
            const sy = Math.floor(msg.y);
            if (
              !isPresentableFrame(
                msg._frameElapsed ?? -1,
                msg.duration,
                msg.x,
                msg.y,
                msg.width,
                msg.height,
                width,
                height,
                bucketIndex,
                msg.reflowHidden === true
              )
            )
              continue;

            // Temporal frame blending: render ghost at previous position for FAR-tier
            if (
              this.config.motionBlurEnabled &&
              !(this.config.reducedMotion && !this.config.ignoreReducedMotion) &&
              msg.speedTier === SPEED_TIER.FAR &&
              !msg.cardConfigWorker &&
              msg._prevX !== undefined &&
              msg._prevY !== undefined
            ) {
              const ghostAlpha = this.ctx.globalAlpha * this.config.motionBlurAlpha;
              if (ghostAlpha > 0.001) {
                this.ctx.save();
                this.ctx.globalAlpha = ghostAlpha;
                const ghostFont = getFont(this.getEffectiveFontSize());
                this.ctx.font = ghostFont;
                this.ctx.textRendering = 'optimizeSpeed';
                this.ctx.fontKerning = 'none';
                this.ctx.fillStyle = renderColor;
                // Build ghost text from text segments only — skip emoji fallbackText
                if (msg.ghostText) {
                  this.ctx.fillText(
                    msg.ghostText,
                    Math.floor(msg._prevX) + rendererLayout.paddingH,
                    Math.floor(msg._prevY)
                  );
                }
                this.ctx.restore();
              }
            }
            if (msg.cardConfigWorker) {
              const paidContent =
                cfg.translationEnabled && cfg.translationMode === 'replace' && msg.translatedText
                  ? (msg.translatedContent ?? msg.content)
                  : msg.content;
              this.ctx.save();
              try {
                renderPaidCardWorker(
                  this.ctx,
                  msg,
                  paidContent,
                  msg.width,
                  msg.height,
                  sx,
                  sy,
                  // oxlint-disable-next-line typescript/no-non-null-assertion -- the active bucket pass assigns elapsed before drawing.
                  msg._frameElapsed!,
                  msg.cardConfigWorker,
                  cfg.fontSize,
                  cfg.fontWeight,
                  cfg.fontFamily,
                  strokeWidth,
                  cfg.outlineOpacity,
                  this.textBitmapCache,
                  this.authorPhotoCache,
                  this.emojiCache,
                  this.stickerCache,
                  getFont,
                  this.boundMeasureTextCached,
                  this.superChatGradientCache,
                  cfg.superChatOpacity,
                  cfg.superChatLayout,
                  cfg.translationEnabled &&
                    cfg.translationMode === 'dual' &&
                    msg.translatedText !== msg.text
                    ? msg.translatedText
                    : undefined,
                  cfg.reducedMotion && !cfg.ignoreReducedMotion
                );
              } finally {
                this.ctx.restore();
              }
            } else {
              const overrideText =
                cfg.translationEnabled && cfg.translationMode === 'replace' && msg.translatedText
                  ? msg.translatedText
                  : null;
              const regularConfig = this.regularRenderConfig;
              regularConfig.showAuthor = cfg.showAuthor[msg.authorType ?? 'normal'] ?? true;
              regularConfig.fontSize = cfg.fontSize;
              regularConfig.fontWeight = cfg.fontWeight;
              regularConfig.fontFamily = cfg.fontFamily;
              regularConfig.color = renderColor;
              regularConfig.outlineWidthPx = strokeWidth;
              regularConfig.outlineOpacity = cfg.outlineOpacity;
              regularConfig.backgroundColor =
                cfg.backgroundColors[msg.authorType ?? 'normal'] ?? '#00000000';
              regularConfig.messageWidth = msg.width;
              regularConfig.messageHeight = msg.height;
              regularConfig.mode = this.effectiveMotionMode;
              renderRegularMessage(
                this.ctx,
                msg,
                sx,
                sy,
                regularConfig,
                this.textBitmapCache,
                this.emojiCache,
                isAvailableImage,
                this.authorPhotoCache,
                isAvailableImage,
                getFont,
                this.boundMeasureTextCached,
                overrideText,
                msg.speedTier === SPEED_TIER.FAR ? '1px' : undefined,
                this.activeBidiPlans,
                msg
              );
            }
            if (
              cfg.translationEnabled &&
              cfg.translationMode === 'dual' &&
              !msg.cardConfigWorker &&
              msg.translatedText &&
              msg.translatedText !== msg.text
            ) {
              const translationFontSize = Math.round(cfg.fontSize * TRANSLATION_FONT_SCALE);
              this.translationFontSize = translationFontSize;
              const translationColor = renderColor;
              const translationHeight = msg.translationHeight ?? translationFontSize;
              const regularInsets = getRegularCardInsets(
                cfg.fontSize,
                strokeWidth,
                (cfg.showAuthor[msg.authorType ?? 'normal'] ?? true) &&
                  !!msg.author &&
                  !!msg.authorPhotoUrl,
                hasRegularBackground(
                  cfg.backgroundColors[msg.authorType ?? 'normal'] ?? '#00000000'
                )
              );
              const paddingH = regularInsets.horizontal;
              const paddingV = regularInsets.vertical;
              const translationAbove =
                this.effectiveMotionMode === 'top' || this.effectiveMotionMode === 'bottom'
                  ? 0
                  : getRegularContentBounds(
                      { text: msg.translatedText, content: [] },
                      getFontString(translationFontSize, 'normal', cfg.fontFamily),
                      translationFontSize,
                      this.ctx,
                      'draw'
                    ).above;
              const translationY =
                sy + msg.height - paddingV - translationHeight + translationAbove;
              this.ctx.save();
              try {
                this.ctx.globalAlpha =
                  (bucketIndex / (OPACITY_BUCKETS - 1)) * TRANSLATION_OPACITY_SCALE;
                if (this.effectiveMotionMode === 'top' || this.effectiveMotionMode === 'bottom') {
                  renderWrappedContentSegments(
                    this.ctx,
                    [{ type: 'text', content: msg.translatedText }],
                    sx + paddingH,
                    Math.floor(translationY),
                    Math.max(0, msg.width - paddingH * 2),
                    3,
                    translationColor,
                    translationFontSize,
                    strokeWidth,
                    cfg.outlineOpacity,
                    this.textBitmapCache,
                    this.emojiCache as ResizableByteLimitedCache<CanvasImageSource>,
                    this.boundGetTranslationFont,
                    this.boundMeasureTextCached
                  );
                } else {
                  renderSegment(
                    this.ctx,
                    msg.translatedText,
                    sx + paddingH,
                    Math.floor(translationY),
                    translationColor,
                    translationFontSize,
                    strokeWidth,
                    cfg.outlineOpacity,
                    this.textBitmapCache,
                    this.boundGetTranslationFont
                  );
                }
              } finally {
                this.ctx.restore();
              }
            }
            msg._lastDrawnFrame = frameId;
            if (msg.hasUndrawnPayload) delete msg.hasUndrawnPayload;
            if (!msg.wasPresented) {
              msg.wasPresented = true;
              if (msg.presentationAccountingUnknown) {
                this.totalPresentationUnknown = Math.min(
                  Number.MAX_SAFE_INTEGER,
                  this.totalPresentationUnknown + 1
                );
                delete msg.presentationAccountingUnknown;
              } else {
                this.totalPresented = Math.min(Number.MAX_SAFE_INTEGER, this.totalPresented + 1);
              }
            }
          }
        } finally {
          this.ctx.globalAlpha = 1;
        }
      }
    }
    this.postStats();

    // ── Live region mirror: send structured text alternatives to main thread ──
    // Runs every 30 frames (~500ms at 60fps) to keep the aria-live region
    // updated with current visible messages for screen reader access.
    // Mirrors the main-thread renderer's mirrorVisibleMessages() behaviour.
    if (this.statsFrameCounter % 30 === 0) {
      const maxSnippets = 10;
      if (this.activeMessages.length > 0) {
        const messages: Array<{
          id: string;
          text: string;
          kind: 'text' | 'superchat' | 'membership';
          author?: string;
          superChatAmount?: string;
          membershipHeader?: string;
        }> = [];
        for (let i = this.activeMessages.length - 1; i >= 0 && messages.length < maxSnippets; i--) {
          const msg = this.activeMessages[i];
          if (!msg || msg._lastDrawnFrame !== frameId || (!msg.text && !msg.author)) continue;
          const kind = msg.kind === 'superchat' || msg.kind === 'membership' ? msg.kind : 'text';
          messages.push({
            id: msg.id,
            text: accessiblePresentationText(
              msg.canonicalText ?? msg.text,
              cfg.translationMode === 'replace' || msg.translatedText !== msg.text
                ? msg.translatedText
                : null,
              cfg.translationEnabled,
              cfg.translationMode
            ),
            kind,
            ...(msg.author !== undefined ? { author: msg.author } : {}),
            ...(msg.superChatAmount !== undefined ? { superChatAmount: msg.superChatAmount } : {}),
            ...(msg.membershipHeader !== undefined
              ? { membershipHeader: msg.membershipHeader }
              : {}),
          });
        }
        if (messages.length > 0) {
          self.postMessage({ type: 'liveRegionSnippets', messages: messages.reverse() });
        }
      }
    }
  }

  /** Apply only the latest translation per id and reflow once when geometry changes. */
  private applyPendingTranslations(): void {
    if (!this.config || this.pendingTranslations.size === 0) return;
    const limit = Math.max(1, this.config.translationBatchSize);
    let applied = 0;
    let activeGeometryChanged = false;
    for (const [id, translation] of this.pendingTranslations) {
      if (applied >= limit) break;
      this.pendingTranslations.delete(id);
      applied++;
      const message = this.messageById.get(id);
      if (!message) continue;
      if (this.ctx?.canvas instanceof OffscreenCanvas)
        Object.assign(
          translation,
          this.measureMessageGeometry(message, translation.translatedText)
        );
      const geometryChanged =
        message.width !== translation.width || message.height !== translation.height;
      message.translatedText = translation.translatedText;
      message.translationHeight = translation.translationHeight;
      if ('laneArrayIndices' in message) {
        this.applyActiveMessageGeometry(message, translation.width, translation.height);
        if (translation.translatedText) {
          message.translatedContent = [{ type: 'text', content: translation.translatedText }];
        } else {
          delete message.translatedContent;
        }
        activeGeometryChanged = activeGeometryChanged || geometryChanged;
      } else {
        message.width = translation.width;
        message.height = translation.height;
        this.capacityDeferred.delete(message);
      }
    }
    if (activeGeometryChanged) this.reflowActiveMessages();
  }

  private checkCollision(
    placement: {
      laneIndex: number;
      waitMs: number;
      laneY: number;
      slotCount: number;
      verticalOffset: number;
    },
    entry: WorkerMessage,
    newSpeedTier: number,
    batchIndex: number,
    previousStaggerDelayMs: number,
    now: number,
    screenWidth: number,
    precomputedMotion?: MessageMotionPlan
  ): boolean {
    if (!this.config) return true;
    const mode = this.effectiveMotionMode;
    const motion =
      precomputedMotion ??
      this.planQueuedMessage(
        entry,
        newSpeedTier,
        batchIndex,
        previousStaggerDelayMs,
        now,
        screenWidth,
        placement.waitMs,
        0
      );
    if (!motion) return false;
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
          entry.height,
          active.y,
          active.height,
          this.config.laneSpacing
        )
      )
        continue;
      if (
        motionPlansCollide(
          motion,
          motionPlanFromMessage(active, mode, screenWidth, this.config.exitPaddingPx),
          this.config.headwayGapRatio,
          now
        )
      ) {
        collision = true;
        break;
      }
    }
    this.collisionScratch.clear();
    if (collision) this.markCollidedLanes(placement.laneIndex, placement.slotCount);
    return !collision;
  }

  private planQueuedMessage(
    entry: WorkerMessage,
    speedTier: number,
    batchIndex: number,
    previousStaggerDelayMs: number,
    now: number,
    screenWidth: number,
    placementWaitMs: number,
    staggerSample: number
  ): MessageMotionPlan | null {
    if (!this.config) return null;
    return computeMessageMotionPlan({
      mode: this.effectiveMotionMode,
      now,
      batchIndex,
      ...this.entryPacing.input(entry.priority, speedTier, now, this.config.isReplayMode),
      isReplay: this.config.isReplayMode,
      previousStaggerDelayMs,
      queueDepth: this.pendingQueue.length,
      staggerSample,
      maxStaggerDelayMs: this.config.staggerMaxDelayMs,
      mediumStaggerDelayMs: this.config.staggerMediumDelayMs,
      placementWaitMs,
      screenWidth,
      messageWidth: entry.width,
      velocityPxPerSec: this.getMessageVelocity(entry, speedTier),
      scrollDurationMinMs: this.config.scrollDurationMinMs,
      scrollDurationMaxMs: this.config.scrollDurationMaxMs,
      exitPaddingPx: this.config.exitPaddingPx,
      topBottomDurationMs: this.config.topBottomDurationMs,
      durationMultiplier:
        entry.authorType === 'moderator' || entry.authorType === 'owner'
          ? this.config.modOwnerDurationMultiplier
          : 1,
    });
  }

  /** Issue 6: Mark all lanes occupied by a multi-slot message, not just the start lane. */
  private markCollidedLanes(startLane: number, slotCount: number): void {
    for (let slot = 0; slot < slotCount; slot++) {
      this.collidedLanes.add(startLane + slot);
    }
  }

  private drainQueue(now: number, width: number, height: number): void {
    if (!this.config) return;
    this.sortPendingQueueIfNeeded();
    const t0 = performance.now();
    const eligible = this.pendingQueue.filter((entry) => !this.capacityDeferred.has(entry));
    const candidates = selectDrainCandidates(
      eligible,
      (entry) => entry.priority,
      this.drainCursors,
      DRAIN_MAX_ATTEMPTS,
      fairDrainStartPriority(
        eligible.map((entry) => entry.priority),
        this.higherPrioritySuccesses,
        this.drainResumePriority
      )
    );
    this.drainResumePriority = undefined;
    let attempts = 0;
    let lastPriority = 0;
    let batchIndex = 0;
    let staggerCursorMs = 0;
    const committed = new Set<WorkerMessage>();
    for (const entry of candidates) {
      if (this.activeMessages.length >= this.config.maxConcurrentMessages) break;
      if (attempts > 0 && performance.now() - t0 >= DRAIN_WORK_BUDGET_MS) {
        this.drainResumePriority = nextDrainPriority(
          candidates,
          (entry) => entry.priority,
          lastPriority
        );
        break;
      }
      this.drainCursors.set(entry.priority, entry);
      lastPriority = entry.priority;
      attempts++;
      const speedTier = getSpeedTier(entry, this.config);
      const requiredSlots = getRowSlotCount(entry.height, this.laneHeight, this.config.laneSpacing);
      const usableHeight = height * (1 - this.config.safeTop - this.config.safeBottom);
      if (this.numLanes <= 0 || entry.height > usableHeight || requiredSlots > this.numLanes) {
        const baselineHeight = getRegularRowHeight(
          this.config.fontSize,
          this.config.fontWeight,
          this.config.fontFamily,
          this.config.outlineWidthPx,
          this.ctx ?? undefined
        );
        if (usableHeight < baselineHeight) {
          this.capacityDeferred.add(entry);
        } else {
          this.recordDrop(entry, 'oversized');
          this.removeMessageLookup(entry.id);
          committed.add(entry);
        }
        continue;
      }
      const laneStrategy =
        this.config.danmakuMode === 'top'
          ? 'top'
          : this.config.danmakuMode === 'bottom'
            ? 'bottom'
            : 'spread';
      this.collidedLanes.clear();
      const staggerSample = WorkerRenderer.STAGGER_EXP_TABLE[(fastRandom() * 256) >>> 0] ?? 0;
      let placed = false;
      for (let attempt = 0; attempt < Math.min(this.numLanes, 8); attempt++) {
        const placement = this.findPlacement(entry.height, speedTier, now, laneStrategy);
        if (!placement) break;
        const motion = this.planQueuedMessage(
          entry,
          speedTier,
          batchIndex,
          staggerCursorMs,
          now,
          width,
          placement.waitMs,
          staggerSample
        );
        if (!motion) break;
        if (
          !this.checkCollision(
            placement,
            entry,
            speedTier,
            batchIndex,
            staggerCursorMs,
            now,
            width,
            motion
          )
        )
          continue;
        staggerCursorMs = this.activateMessage(
          entry,
          now,
          placement,
          batchIndex,
          staggerCursorMs,
          speedTier,
          width,
          height,
          motion
        );
        placed = true;
        break;
      }
      if (!placed) continue;
      batchIndex++;
      committed.add(entry);
      this.higherPrioritySuccesses = nextHigherPrioritySuccesses(
        this.higherPrioritySuccesses,
        entry.priority
      );

      // Prepare content metrics before drawing; shared lookups never need DOM in Worker.
      if (entry.kind === 'text' && this.ctx) {
        getRegularContentBounds(
          { text: entry.text, content: entry.content ?? [] },
          this.getFontFromConfig(this.config.fontSize),
          this.config.fontSize,
          this.ctx
        );
        if (entry.author) {
          const size = Math.round(this.config.fontSize * rendererLayout.authorFontScale);
          getRegularContentBounds(
            { text: entry.author, content: [] },
            this.getFontFromConfig(size),
            size,
            this.ctx
          );
        }
      }
      // Pre-warm text bitmap cache — see canvas-renderer.ts drainQueue for rationale.
      if (entry.content && this.config.outlineWidthPx > 0 && this.config.outlineOpacity > 0) {
        const warmColor = resolveRegularMessageColor(
          entry.userColor,
          this.config.preserveUserColor,
          entry.authorType ? this.config.authorColors[entry.authorType] : undefined,
          this.config.color || DEFAULT_TEXT_COLOR,
          entry.kind === 'text' && this.config.depthLayersEnabled && speedTier === SPEED_TIER.FAR
        );
        const farSpacing = speedTier === SPEED_TIER.FAR ? '1px' : undefined;
        const renderCtx = this.ctx;
        if (renderCtx) {
          warmTextBitmapCache(
            entry.content,
            this.getEffectiveFontSize(),
            this.config.fontWeight,
            this.config.fontFamily,
            warmColor,
            this.config.outlineWidthPx,
            this.config.outlineOpacity,
            this.textBitmapCache,
            renderCtx,
            farSpacing
          );
        }
      }
    }
    if (committed.size > 0) {
      let writeIdx = 0;
      for (let i = 0; i < this.pendingQueue.length; i++) {
        const entry = this.pendingQueue[i];
        if (entry !== undefined && !committed.has(entry)) {
          this.pendingQueue[writeIdx++] = entry;
        }
      }
      this.pendingQueue.length = writeIdx;
    }
  }

  private async prefetchImages(
    urls: string[],
    cache: ResizableByteLimitedCache<ImageBitmap>,
    ownerId?: string
  ): Promise<void> {
    if (this.isDestroyed) return;
    const waitFor: Promise<void>[] = [];
    for (const url of new Set(urls)) {
      const taskKey = `${this.getImageCacheTarget(cache)}\u0000${url}`;
      if (
        cache.has(url) ||
        this.isImageFetchFailed(url) ||
        this.uncacheableImageUrls.has(taskKey)
      ) {
        continue;
      }
      const existing = this.imageFetchTasks.get(taskKey);
      if (existing) {
        if (ownerId && existing.owners) existing.owners.add(ownerId);
        waitFor.push(existing.promise);
        continue;
      }
      if (this.imageFetchTasks.size >= PENDING_IMAGE_FETCH_CAP) {
        continue;
      }
      let resolveTask = (): void => {};
      const promise = new Promise<void>((resolve) => {
        resolveTask = resolve;
      });
      this.imageFetchTasks.set(taskKey, {
        url,
        cache,
        started: false,
        owners: ownerId ? new Set([ownerId]) : null,
        promise,
        resolve: resolveTask,
      });
      waitFor.push(promise);
    }
    this.pumpImageFetches();
    await Promise.all(waitFor);
  }

  private pumpImageFetches(): void {
    if (this.isDestroyed) return;
    const fetchLimit = this.config?.emojiFetchLimit ?? 8;
    for (const [taskKey, task] of this.imageFetchTasks) {
      if (this.fetchControllers.size >= fetchLimit) break;
      if (task.started) continue;
      task.started = true;
      this.fetching.add(taskKey);
      void this.runImageFetch(taskKey, task);
    }
  }

  private releaseQueuedAssetsForOwner(ownerId: string): void {
    let removed = false;
    for (const [taskKey, task] of this.imageFetchTasks) {
      if (task.started || !task.owners) continue;
      task.owners.delete(ownerId);
      if (task.owners.size > 0) continue;
      task.resolve();
      this.imageFetchTasks.delete(taskKey);
      removed = true;
    }
    if (removed) this.pumpImageFetches();
  }

  private clearQueuedOwnedAssets(): void {
    for (const [taskKey, task] of this.imageFetchTasks) {
      if (task.started || !task.owners) continue;
      task.resolve();
      this.imageFetchTasks.delete(taskKey);
    }
  }

  private getImageCacheTarget(
    cache: ResizableByteLimitedCache<ImageBitmap>
  ): 'emoji' | 'author' | 'sticker' {
    if (cache === this.authorPhotoCache) return 'author';
    if (cache === this.stickerCache) return 'sticker';
    return 'emoji';
  }

  private async runImageFetch(
    taskKey: string,
    task: {
      url: string;
      cache: ResizableByteLimitedCache<ImageBitmap>;
      resolve: () => void;
    }
  ): Promise<void> {
    const { url } = task;
    const generation = this.fetchGeneration;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    this.fetchControllers.add(controller);
    try {
      if (!isAllowedImageUrl(url)) return;
      timer = setTimeout(
        () => controller.abort(),
        this.config?.emojiFetchTimeoutMs ?? EMOJI_FETCH_TIMEOUT_DEFAULT_MS
      );
      const response = await fetch(url, { signal: controller.signal });
      if (this.isPrefetchStale(generation, controller.signal)) return;
      if (!response.ok || !isAllowedImageUrl(response.url)) {
        void response.body?.cancel().catch(() => {});
        this.recordFailedImageFetch(url);
        return;
      }
      const blob = await readBoundedImageBlob(response, MAX_WORKER_IMAGE_BYTES);
      if (this.isPrefetchStale(generation, controller.signal)) return;
      const bitmap = await createImageBitmap(blob);
      if (this.isPrefetchStale(generation, controller.signal)) {
        bitmap.close();
        return;
      }
      if (!task.cache.set(url, bitmap)) {
        this.uncacheableImageUrls.add(taskKey);
        if (this.uncacheableImageUrls.size > FAILED_IMAGE_FETCH_CAP) {
          const oldest = this.uncacheableImageUrls.values().next().value;
          if (oldest !== undefined) this.uncacheableImageUrls.delete(oldest);
        }
      } else {
        this.failedImageFetches.delete(url);
      }
    } catch {
      if (!this.isDestroyed && generation === this.fetchGeneration) {
        this.recordFailedImageFetch(url);
      }
    } finally {
      clearTimeout(timer);
      this.fetchControllers.delete(controller);
      this.fetching.delete(taskKey);
      this.imageFetchTasks.delete(taskKey);
      task.resolve();
      this.pumpImageFetches();
    }
  }

  private recordFailedImageFetch(url: string): void {
    this.failedImageFetches.delete(url);
    this.failedImageFetches.set(url, Date.now());
    if (this.failedImageFetches.size <= FAILED_IMAGE_FETCH_CAP) return;

    let evicted = 0;
    for (const key of this.failedImageFetches.keys()) {
      this.failedImageFetches.delete(key);
      if (++evicted >= FAILED_IMAGE_FETCH_EVICT_COUNT) break;
    }
  }

  private isImageFetchFailed(url: string): boolean {
    const failedAt = this.failedImageFetches.get(url);
    if (failedAt === undefined) return false;
    const retryMs = (this.config?.failedEmojiRetryMins ?? 5) * 60_000;
    if (Date.now() - failedAt >= retryMs) {
      this.failedImageFetches.delete(url);
      return false;
    }
    // Refresh insertion order so cap eviction remains least-recently-used.
    this.failedImageFetches.delete(url);
    this.failedImageFetches.set(url, failedAt);
    return true;
  }

  private pruneFailedImageFetches(): void {
    if (this.failedImageFetches.size === 0) return;
    const cutoff = Date.now() - (this.config?.failedEmojiRetryMins ?? 5) * 60_000;
    for (const [url, failedAt] of this.failedImageFetches) {
      if (failedAt <= cutoff) this.failedImageFetches.delete(url);
    }
  }

  private isPrefetchStale(generation: number, signal: AbortSignal): boolean {
    return this.isDestroyed || generation !== this.fetchGeneration || signal.aborted;
  }
}

// ── Worker entry point ──

let renderer = new WorkerRenderer();
self.onmessage = (e: MessageEvent): void => {
  renderer.handleMessage(e);
};

/** Reset worker state for test isolation. */
export function resetWorkerForTests(): void {
  resetBidiLayoutCaches();
  renderer = new WorkerRenderer();
}
