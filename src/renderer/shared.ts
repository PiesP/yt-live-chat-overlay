// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * RendererShared — utilities shared between renderer subsystems.
 *
 * Extracted from RendererMessageBuilder and Canvas2DRenderer to eliminate
 * duplicate text measurement and dimension estimation logic.
 */

import type { ChatMessage, DanmakuMode, FontWeight, TranslationMode } from '@app-types';
import type { TextDirection } from '@renderer/canvas/bidi-layout';
import {
  buildWrappedLines,
  resolveScrollingContent,
  measureTextAdvanceWidth,
  prepareWrappedContent,
  toSharedContentSegments,
} from '@renderer/canvas/shared';
import { SPEED_TIER, TRANSLATION_FONT_SCALE, TRANSLATION_GAP_PX } from '@renderer/constants';
import {
  getAuthorPhotoSlotWidth,
  getAuthorRowHeight,
  getPaidCardWidthBounds,
  getRegularCardInsets,
  hasRegularBackground,
} from '@renderer/layout/card-layout';
import { preparePaidCardPlan } from '@renderer/layout/paid-card-plan';
import { getRegularContentBounds } from '@renderer/layout/row-geometry';
import { getMessagePriority } from '@renderer/message-priority';
import { getFontString, measureTextHeight, measureTextWidth } from '@renderer/text-measure';
import { DEFAULT_SETTINGS } from '@settings/schema';
import { DEFAULT_FONT_FAMILY, rendererLayout, spacing } from '@util/design-tokens';
import type { HighFirstPriorityBucketQueue } from '@util/priority-bucket-queue';

// ── Text measurement ────────────────────────────────────────────────────────

/** Measurement dependency lets the Worker prepare rows with its own canvas. */
export interface DimensionMeasurement {
  width: (text: string, font: string, direction?: TextDirection) => number;
  height: (font: string, fontSize: number) => number;
  context?: Parameters<typeof getRegularContentBounds>[3];
}

const defaultMeasurement: DimensionMeasurement = {
  width: measureTextWidth,
  height: measureTextHeight,
};

/** Measure pixel width of all text + emoji content segments. */
function measureContentWidth(
  message: ChatMessage,
  font: string,
  fontSize: number,
  letterSpacing: string,
  measurement: DimensionMeasurement
): number {
  const measure = (text: string, direction?: TextDirection): number =>
    measurement.width(text, font, direction);
  // A single content segment can still paint as several directional runs.
  if (message.content.length === 0) {
    const text = message.text;
    return text ? Math.ceil(measureTextAdvanceWidth(text, measure, letterSpacing)) : 0;
  }
  // Ink bounds and letter spacing are not additive across directional run boundaries.
  const pieces = resolveScrollingContent(
    message.content,
    Math.round(fontSize * rendererLayout.emojiSize),
    measure,
    letterSpacing
  );
  return Math.ceil(pieces.reduce((width, piece) => width + piece.width, 0));
}

// ── Dimension estimation ────────────────────────────────────────────────────

interface MessageDimensions {
  width: number;
  height: number;
}

/** Fixed comments show a bounded paragraph; scrolling comments retain one lightweight row. */
export const REGULAR_FIXED_MAX_LINES = 3;

function isFixedMode(mode: DanmakuMode): boolean {
  return mode === 'top' || mode === 'bottom';
}

/** Estimate message dimensions without DOM reflow. */
export function estimateMessageDimensions(
  message: ChatMessage,
  fontSize: number,
  showAuthor: boolean,
  fontWeight: FontWeight = 'bold',
  fontFamily: string = DEFAULT_FONT_FAMILY,
  maxBodyLines?: { superchat?: number; membership?: number },
  showSuperChatAmount?: boolean,
  letterSpacing = '0px',
  outlineWidthPx = 0,
  availableWidth?: number,
  minimumPaidCardWidth?: number,
  backgroundColor = '#00000000',
  mode: DanmakuMode = 'scroll',
  measurement: DimensionMeasurement = defaultMeasurement,
  superChatLayout: 'stacked' | 'wide' = 'stacked'
): MessageDimensions {
  const font = getFontString(fontSize, fontWeight, fontFamily);

  if (message.kind === 'superchat') {
    return estimateSuperChatDimensions(
      message,
      font,
      fontSize,
      showAuthor,
      fontFamily,
      maxBodyLines?.superchat ?? DEFAULT_SETTINGS.superChatMaxBodyLines,
      fontWeight,
      showSuperChatAmount,
      availableWidth,
      minimumPaidCardWidth,
      measurement,
      outlineWidthPx,
      superChatLayout
    );
  }
  if (message.kind === 'membership') {
    return estimateMembershipDimensions(
      message,
      font,
      fontSize,
      maxBodyLines?.membership ?? DEFAULT_SETTINGS.membershipMaxBodyLines,
      fontWeight,
      fontFamily,
      availableWidth,
      minimumPaidCardWidth,
      measurement,
      outlineWidthPx
    );
  }
  return estimateRegularMessageDimensions(
    message,
    font,
    fontSize,
    showAuthor,
    fontWeight,
    fontFamily,
    letterSpacing,
    outlineWidthPx,
    backgroundColor,
    availableWidth,
    mode,
    measurement
  );
}

function estimateRegularMessageDimensions(
  message: ChatMessage,
  font: string,
  fontSize: number,
  showAuthor: boolean,
  fontWeight: FontWeight,
  fontFamily: string,
  letterSpacing: string,
  outlineWidthPx: number,
  backgroundColor: string,
  availableWidth?: number,
  mode: DanmakuMode = 'scroll',
  measurement: DimensionMeasurement = defaultMeasurement
): MessageDimensions {
  const insets = getRegularCardInsets(
    fontSize,
    outlineWidthPx,
    showAuthor && !!message.author && !!message.authorPhotoUrl,
    hasRegularBackground(backgroundColor)
  );
  const fixed = isFixedMode(mode) && availableWidth !== undefined;
  const innerWidth = Math.max(0, (availableWidth ?? 0) - insets.horizontal * 2);
  const bodyLayout = fixed
    ? prepareWrappedContent(
        message.content.length
          ? toSharedContentSegments(message.content)
          : [{ type: 'text', content: message.text }],
        innerWidth,
        REGULAR_FIXED_MAX_LINES,
        font,
        fontSize,
        (text, direction) => measurement.width(text, font, direction),
        measurement.context,
        outlineWidthPx
      )
    : null;
  const textWidth =
    bodyLayout?.width ?? measureContentWidth(message, font, fontSize, letterSpacing, measurement);
  const textHeight =
    bodyLayout?.height ??
    getRegularContentBounds(message, font, fontSize, measurement.context).height;
  const boundWidth = (width: number): number =>
    fixed ? Math.min(Math.max(1, availableWidth), width) : width;

  if (!showAuthor || !message.author) {
    return {
      width: boundWidth(textWidth + insets.horizontal * 2),
      height: textHeight + insets.vertical * 2,
    };
  }

  const authorFontSize = Math.round(fontSize * rendererLayout.authorFontScale);
  const authorFont = getFontString(authorFontSize, fontWeight, fontFamily);
  const authorNameWidth = fixed
    ? Math.min(
        measurement.width(message.author, authorFont),
        Math.max(0, innerWidth - getAuthorPhotoSlotWidth(message.authorPhotoUrl))
      )
    : measurement.width(message.author, authorFont);
  const authorSectionWidth = getAuthorPhotoSlotWidth(message.authorPhotoUrl) + authorNameWidth;
  const totalWidth = Math.max(authorSectionWidth, textWidth) + insets.horizontal * 2;
  const nameHeight = getRegularContentBounds(
    { text: message.author, content: [] },
    authorFont,
    authorFontSize,
    measurement.context
  ).height;
  const authorSectionHeight = getAuthorRowHeight(nameHeight, message.authorPhotoUrl);

  return {
    width: boundWidth(totalWidth),
    height: insets.vertical * 2 + authorSectionHeight + spacing.xs + textHeight,
  };
}

function estimateSuperChatDimensions(
  message: ChatMessage,
  font: string,
  fontSize: number,
  showAuthor: boolean,
  fontFamily: string,
  maxBodyLines: number,
  fontWeight: FontWeight = 'bold',
  showSuperChatAmount: boolean = true,
  availableWidth?: number,
  minimumWidth?: number,
  measurement: DimensionMeasurement = defaultMeasurement,
  outlineWidthPx = 0,
  superChatLayout: 'stacked' | 'wide' = 'stacked'
): MessageDimensions {
  const { paddingH, paddingV } = rendererLayout.superchat;
  const widthBounds = getPaidCardWidthBounds(fontSize, availableWidth);

  let authorSectionWidth = 0;
  if (showAuthor && message.author) {
    const authorFontSize = Math.round(fontSize * rendererLayout.authorFontScale);
    const authorFont = getFontString(authorFontSize, fontWeight, fontFamily);
    const rawNameWidth = measurement.width(message.author, authorFont);
    const photoSlotWidth = getAuthorPhotoSlotWidth(message.authorPhotoUrl);
    const maxNameWidth = Math.max(1, widthBounds.max - paddingH * 2 - photoSlotWidth);
    const authorNameWidth = Math.min(rawNameWidth, rendererLayout.authorNameMaxWidth, maxNameWidth);
    authorSectionWidth = photoSlotWidth + authorNameWidth;
  }

  let badgeWidth = 0;
  const badgeText = message.superChat?.amount ?? '';
  if (showSuperChatAmount && badgeText) {
    const badgeFontSize = Math.round(fontSize * rendererLayout.authorFontScale);
    const badgeFont = getFontString(badgeFontSize, 'bold', fontFamily);
    const badgeTextWidth = measurement.width(badgeText, badgeFont);
    badgeWidth = badgeTextWidth + rendererLayout.superchatBadge.paddingH * 2;
  }

  const emojiSize = Math.round(fontSize * rendererLayout.emojiSize);

  // Pass 1: build wrapped lines at max inner width to determine max line width.
  // Uses buildWrappedLines (SSOT with renderWrappedContentSegments) so that
  // emoji segments are measured with the same piece widths as rendering.
  const maxInnerWidth = Math.max(1, widthBounds.max - paddingH * 2);
  const pass1Result = buildWrappedLines(
    toSharedContentSegments(message.content),
    Math.max(1, maxInnerWidth),
    emojiSize,
    (t: string) => measurement.width(t, font)
  );
  const maxLineWidth = pass1Result.maxLineWidth;

  // Determine card width from the widest element
  const wideHeaderWidth =
    superChatLayout === 'wide' && authorSectionWidth && badgeWidth
      ? authorSectionWidth + spacing.xs + badgeWidth
      : 0;
  const contentWidth = Math.max(authorSectionWidth, badgeWidth, maxLineWidth, wideHeaderWidth);
  const width = Math.min(
    widthBounds.max,
    Math.max(widthBounds.min, minimumWidth ?? 0, contentWidth + paddingH * 2)
  );

  const plan = preparePaidCardPlan({
    kind: 'superchat',
    width,
    fontSize,
    fontWeight,
    fontFamily,
    paddingH,
    paddingV,
    author: message.author,
    authorPhotoUrl: message.authorPhotoUrl,
    showAuthor,
    amount: badgeText,
    showAmount: !!showSuperChatAmount,
    content: toSharedContentSegments(message.content),
    maxBodyLines,
    outlineWidthPx,
    wide: superChatLayout === 'wide',
    sticker: !!message.superChat?.sticker,
    measure: measurement.width,
    measureHeight: measurement.height,
    context: measurement.context,
  });
  return { width, height: plan.height };
}

function estimateMembershipDimensions(
  message: ChatMessage,
  font: string,
  fontSize: number,
  maxBodyLines: number,
  fontWeight: FontWeight,
  fontFamily: string,
  availableWidth?: number,
  minimumWidth?: number,
  measurement: DimensionMeasurement = defaultMeasurement,
  outlineWidthPx = 0
): MessageDimensions {
  const { paddingH, paddingV } = rendererLayout.membership;
  const widthBounds = getPaidCardWidthBounds(fontSize, availableWidth);

  let authorSectionWidth = 0;
  if (message.author) {
    const authorFontSize = Math.round(fontSize * rendererLayout.authorFontScale);
    const authorFont = getFontString(authorFontSize, fontWeight, fontFamily);
    const photoSlotWidth = getAuthorPhotoSlotWidth(message.authorPhotoUrl);
    const maxNameWidth = Math.max(1, widthBounds.max - paddingH * 2 - photoSlotWidth);
    const authorNameWidth = Math.min(
      measurement.width(message.author, authorFont),
      rendererLayout.authorNameMaxWidth,
      maxNameWidth
    );
    authorSectionWidth = photoSlotWidth + authorNameWidth;
  }

  // Membership header height (if present)
  let headerWidth = 0;
  if (message.membershipHeader) {
    const headerFontSize = Math.round(fontSize * 0.8);
    const headerFont = getFontString(headerFontSize, fontWeight, fontFamily);
    headerWidth = Math.min(
      measurement.width(message.membershipHeader, headerFont),
      widthBounds.max
    );
  }

  const emojiSize = Math.round(fontSize * rendererLayout.emojiSize);
  const maxInnerWidth = Math.max(1, widthBounds.max - paddingH * 2);
  const pass1Result = buildWrappedLines(
    toSharedContentSegments(message.content),
    maxInnerWidth,
    emojiSize,
    (text: string) => measurement.width(text, font)
  );
  const contentWidth = Math.max(authorSectionWidth, headerWidth, pass1Result.maxLineWidth);
  const width = Math.min(
    widthBounds.max,
    Math.max(widthBounds.min, minimumWidth ?? 0, contentWidth + paddingH * 2)
  );

  const plan = preparePaidCardPlan({
    kind: 'membership',
    width,
    fontSize,
    fontWeight,
    fontFamily,
    paddingH,
    paddingV,
    author: message.author,
    authorPhotoUrl: message.authorPhotoUrl,
    showAuthor: true,
    membershipHeader: message.membershipHeader,
    showAmount: false,
    content: toSharedContentSegments(message.content),
    maxBodyLines,
    outlineWidthPx,
    wide: false,
    sticker: false,
    measure: measurement.width,
    measureHeight: measurement.height,
    context: measurement.context,
  });
  return {
    width,
    height: plan.height,
  };
}

export interface MessageDimensionOptions {
  fontSize: number;
  showAuthor: boolean;
  fontWeight?: FontWeight;
  fontFamily?: string;
  maxBodyLines?: { superchat?: number; membership?: number };
  showSuperChatAmount?: boolean;
  letterSpacing?: string;
  outlineWidthPx?: number;
  availableWidth?: number;
  backgroundColor?: string;
  mode?: DanmakuMode;
  measurement?: DimensionMeasurement;
  superChatLayout?: 'stacked' | 'wide';
}

export interface TranslatedMessageDimensions extends MessageDimensions {
  /** Height of the translated text block only; excludes the inter-section gap. */
  translationHeight: number;
}

/** Estimate final geometry after an asynchronous translation becomes visible. */
export function estimateTranslatedMessageDimensions(
  message: ChatMessage,
  translatedText: string | null,
  mode: TranslationMode,
  options: MessageDimensionOptions
): TranslatedMessageDimensions {
  const {
    fontSize,
    showAuthor,
    fontWeight = 'bold',
    fontFamily = DEFAULT_FONT_FAMILY,
    maxBodyLines,
    showSuperChatAmount,
    letterSpacing = '0px',
    outlineWidthPx = 0,
    availableWidth,
    backgroundColor = '#00000000',
    mode: motionMode = 'scroll',
    measurement = defaultMeasurement,
    superChatLayout = 'stacked',
  } = options;
  const estimate = (candidate: ChatMessage, minimumPaidCardWidth?: number): MessageDimensions =>
    estimateMessageDimensions(
      candidate,
      fontSize,
      showAuthor,
      fontWeight,
      fontFamily,
      maxBodyLines,
      showSuperChatAmount,
      letterSpacing,
      outlineWidthPx,
      availableWidth,
      minimumPaidCardWidth,
      backgroundColor,
      motionMode,
      measurement,
      superChatLayout
    );
  if (translatedText && mode === 'replace') {
    // Regular replacements paint the override as one string, without inline pieces.
    const translatedMessage: ChatMessage = {
      ...message,
      text: translatedText,
      content: message.kind === 'text' ? [] : [{ type: 'text', content: translatedText }],
    };
    return { ...estimate(translatedMessage), translationHeight: 0 };
  }

  const base = estimate(message);
  if (!translatedText || translatedText === message.text) {
    return { ...base, translationHeight: 0 };
  }

  if (message.kind !== 'text') {
    const padding =
      message.kind === 'superchat' ? rendererLayout.superchat : rendererLayout.membership;
    const plan = preparePaidCardPlan({
      kind: message.kind,
      width: base.width,
      fontSize,
      fontWeight,
      fontFamily,
      paddingH: padding.paddingH,
      paddingV: padding.paddingV,
      author: message.author,
      authorPhotoUrl: message.authorPhotoUrl,
      showAuthor: message.kind === 'superchat' ? showAuthor : true,
      amount: message.superChat?.amount,
      showAmount: !!showSuperChatAmount,
      membershipHeader: message.membershipHeader,
      content: toSharedContentSegments(message.content),
      translatedText,
      maxBodyLines:
        message.kind === 'superchat'
          ? (maxBodyLines?.superchat ?? DEFAULT_SETTINGS.superChatMaxBodyLines)
          : (maxBodyLines?.membership ?? DEFAULT_SETTINGS.membershipMaxBodyLines),
      outlineWidthPx,
      wide: superChatLayout === 'wide',
      sticker: !!message.superChat?.sticker,
      measure: measurement.width,
      measureHeight: measurement.height,
      context: measurement.context,
    });
    return {
      width: base.width,
      height: plan.height,
      translationHeight: plan.translation?.height ?? 0,
    };
  }

  const translationFontSize = Math.max(1, Math.round(fontSize * TRANSLATION_FONT_SCALE));
  const translationFont = getFontString(translationFontSize, 'normal', fontFamily);
  const translationLayout =
    isFixedMode(motionMode) || message.kind !== 'text'
      ? prepareWrappedContent(
          [{ type: 'text', content: translatedText }],
          Math.max(
            0,
            (availableWidth ?? base.width) -
              (message.kind === 'text'
                ? getRegularCardInsets(
                    fontSize,
                    outlineWidthPx,
                    false,
                    hasRegularBackground(backgroundColor)
                  ).horizontal * 2
                : (message.kind === 'superchat'
                    ? rendererLayout.superchat
                    : rendererLayout.membership
                  ).paddingH * 2)
          ),
          message.kind === 'text'
            ? REGULAR_FIXED_MAX_LINES
            : message.kind === 'superchat'
              ? (maxBodyLines?.superchat ?? DEFAULT_SETTINGS.superChatMaxBodyLines)
              : (maxBodyLines?.membership ?? DEFAULT_SETTINGS.membershipMaxBodyLines),
          translationFont,
          translationFontSize,
          (text, direction) => measurement.width(text, translationFont, direction),
          measurement.context,
          outlineWidthPx
        )
      : null;
  const translationLineHeight =
    translationLayout?.height ??
    getRegularContentBounds(
      { text: translatedText, content: [] },
      translationFont,
      translationFontSize,
      measurement.context
    ).height;
  const translationTextWidth =
    translationLayout?.width ?? measurement.width(translatedText, translationFont);

  if (message.kind === 'text') {
    const insets = getRegularCardInsets(
      fontSize,
      outlineWidthPx,
      showAuthor && !!message.author && !!message.authorPhotoUrl,
      hasRegularBackground(backgroundColor)
    );
    return {
      width:
        isFixedMode(motionMode) && availableWidth !== undefined
          ? Math.min(
              availableWidth,
              Math.max(base.width, Math.ceil(translationTextWidth) + insets.horizontal * 2)
            )
          : Math.max(base.width, Math.ceil(translationTextWidth) + insets.horizontal * 2),
      height: base.height + TRANSLATION_GAP_PX + translationLineHeight,
      translationHeight: translationLineHeight,
    };
  }

  const padding =
    message.kind === 'superchat' ? rendererLayout.superchat : rendererLayout.membership;
  const widthBounds = getPaidCardWidthBounds(fontSize, availableWidth);
  const desiredWidth = Math.min(
    widthBounds.max,
    Math.max(base.width, Math.ceil(translationTextWidth) + padding.paddingH * 2)
  );
  const primary = estimate(message, desiredWidth);
  const innerWidth = Math.max(1, primary.width - padding.paddingH * 2);
  const wrapped = prepareWrappedContent(
    [{ type: 'text', content: translatedText }],
    innerWidth,
    message.kind === 'superchat'
      ? (maxBodyLines?.superchat ?? DEFAULT_SETTINGS.superChatMaxBodyLines)
      : (maxBodyLines?.membership ?? DEFAULT_SETTINGS.membershipMaxBodyLines),
    translationFont,
    translationFontSize,
    (text, direction) => measurement.width(text, translationFont, direction),
    measurement.context,
    outlineWidthPx
  );
  const translationHeight = wrapped.height;

  return {
    width: primary.width,
    height: primary.height + TRANSLATION_GAP_PX + translationHeight,
    translationHeight,
  };
}

// ── Opacity computation (shared between main-thread and worker renderers) ──

/**
 * Compute the age fade rate multiplier (1 / maxMessageAgeMs).
 * Clamped to a minimum denominator of 1 to prevent division by zero.
 */
export function computeAgeFadeRate(maxMessageAgeMs: number): number {
  return 1 / Math.max(1, maxMessageAgeMs);
}

/**
 * Compute the inverse fade duration (1 / fadeDurationMs).
 * Returns 0 if fadeDurationMs is 0 (fade disabled).
 */
export function computeInvFadeDuration(fadeDurationMs: number): number {
  return fadeDurationMs > 0 ? 1 / Math.max(1, fadeDurationMs) : 0;
}

export interface OpacityConfig {
  baseOpacity: number;
  fadeDurationMs: number;
  invFadeDuration: number;
  backlogOpacityMultiplier: number;
  depthLayersEnabled: boolean;
  depthFarOpacityMul: number;
  ageFadeRate: number;
}

/**
 * Compute per-frame message opacity using a 6-stage composition:
 *  1. Base opacity from settings
 *  2. Fade-in (first N ms, fixed modes only)
 *  3. Fade-out (last N ms, all modes; scrolling: fade-out only)
 *  4. Backlog dimming
 *  5. Far depth layer dimming
 *  6. Age fade-out (gradual fade toward maxMessageAgeMs)
 * `fadeElapsed` keeps first appearance and age clocks stable across reflow;
 * `motionElapsed` follows the current committed plan for expiry fade-out.
 */
export function computeMessageOpacity(
  isBacklog: boolean,
  fadeElapsed: number,
  duration: number,
  isScrolling: boolean,
  speedTier: number,
  config: OpacityConfig,
  motionElapsed = fadeElapsed
): number {
  let opacity = config.baseOpacity;

  if (config.fadeDurationMs > 0) {
    const remaining = duration - motionElapsed;
    if (isScrolling) {
      if (remaining < config.fadeDurationMs) {
        opacity *= Math.max(0, remaining * config.invFadeDuration);
      }
    } else {
      if (fadeElapsed < config.fadeDurationMs) {
        opacity *= fadeElapsed * config.invFadeDuration;
      }
      if (remaining < config.fadeDurationMs) {
        opacity *= Math.max(0, remaining * config.invFadeDuration);
      }
    }
  }

  if (isBacklog) opacity *= config.backlogOpacityMultiplier;

  if (config.depthLayersEnabled && speedTier === SPEED_TIER.FAR) {
    opacity *= config.depthFarOpacityMul;
  }

  const ageRatio = isScrolling ? Math.min(1, fadeElapsed * config.ageFadeRate) : 0;
  opacity *= Math.max(0, 1 - ageRatio);

  return opacity;
}

/**
 * Enqueue a message into a priority-bucket queue with overflow displacement.
 *
 * When the queue is at capacity, the new message displaces the lowest-priority
 * entry if it has higher priority. Otherwise the new message is dropped.
 *
 * Returns 'enqueued' on success, 'dropped' if the message was rejected,
 * or 'replaced' if the new message displaced a lower-priority entry.
 */
export function enqueueWithOverflow(
  queue: HighFirstPriorityBucketQueue<ChatMessage>,
  message: ChatMessage,
  priority: number,
  onDrop: (reason: 'queue_priority' | 'queue_replaced', discarded: ChatMessage) => void,
  maxSize: number
): 'enqueued' | 'dropped' | 'replaced' {
  if (queue.size >= maxSize) {
    const lowest = queue.peekLowest();
    const lowestPriority = lowest ? getMessagePriority(lowest) : undefined;
    // Keep one already-admitted priority-zero ordinary message through a paid
    // burst. Equal-priority overflow favors a newer source-eligible message,
    // including due replay; backlog stays FIFO.
    const replaceOrdinary = priority === 0 && lowestPriority === 0;
    const soleOrdinary =
      lowestPriority === 0 &&
      queue.toArray().filter((entry) => getMessagePriority(entry) === 0).length === 1;
    if (
      lowestPriority === undefined ||
      (!replaceOrdinary && (priority <= lowestPriority || (soleOrdinary && priority > 0)))
    ) {
      onDrop('queue_priority', message);
      return 'dropped';
    }
    const dropped = queue.dropLowest();
    if (dropped) onDrop('queue_replaced', dropped);
    queue.enqueue(message, priority);
    return 'replaced';
  }
  queue.enqueue(message, priority);
  return 'enqueued';
}
