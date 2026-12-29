// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * Shared Canvas 2D rendering functions usable from both main thread
 * (CanvasRenderingContext2D) and Web Worker (OffscreenCanvasRenderingContext2D).
 */

import type { DanmakuMode, FontWeight } from '@app-types';
import { EMOJI_ALIAS_PATTERN } from '@chat/message-helpers';
import {
  resolveTextDirection,
  textRequiresBidiResolution,
  resolveVisualInlineLines,
  type ActiveBidiRunPlanCache,
  resolveVisualInlinePieces,
  type TextDirection,
  type VisualInlinePiece,
} from '@renderer/canvas/bidi-layout';
import { computeOutlineColor } from '@renderer/color-utils';
import { OUTLINE_STROKE_SCALE } from '@renderer/constants';
import {
  getAuthorPhotoSlotWidth,
  getAuthorRowHeight,
  getRegularCardInsets,
  hasRegularBackground,
} from '@renderer/layout/card-layout';
import { getRegularContentBounds } from '@renderer/layout/row-geometry';
import {
  canRetainCardFont,
  getFontString,
  getTextMeasurementGeneration,
  hasPendingFontHeight,
  measureBoundingBoxWidth,
  measureTextHeight,
  measureTextTopBounds,
  measureTextWidth,
  type TextMeasurementUse,
} from '@renderer/text-measure';
import { splitGraphemeClusters as splitGraphemeClustersInternal } from '@renderer/text-segmentation';
import { AUTHOR_PHOTO_SHADOW, rendererLayout, spacing } from '@util/design-tokens';

/** A char-wrap segment with pre-computed width. */
interface CharSegment {
  text: string;
  width: number;
}

// ── Types ─────────────────────────────────────────────────────────────────

/** Union type covering both canvas context types for text rendering. */
export type AnyCanvasContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Minimal cache interface for text bitmaps (HTMLCanvasElement or OffscreenCanvas). */
export interface TextBitmapCache {
  get(key: string): CanvasImageSource | undefined;
  set(key: string, value: CanvasImageSource): void | boolean;
  readonly maxBytes?: number;
}

/** Minimal cache lookup contract shared by HTMLImageElement and ImageBitmap caches. */
export interface ImageCacheLike<T = unknown> {
  get(url: string): T | undefined | null;
}

const MAX_TEXT_BITMAP_DIMENSION = 8192;
const MAX_BITMAP_MEASUREMENT_FAILURES = 512;
// Failed probes suppress repeated work while drawing on this context.
// Prewarming tries again, and a new measurement generation permits a new probe.
const failedBitmapMeasurements = new WeakMap<AnyCanvasContext, Map<string, number>>();
/** Weak metadata follows the cached bitmap's lifetime without retaining it. */
const bitmapTopInsets = new WeakMap<object, number>();
const bitmapLeftInsets = new WeakMap<object, number>();

function getCanvasDpr(ctx: AnyCanvasContext): number {
  const dpr = ctx.getTransform().a;
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

export function getSafeTextHeight(metrics: TextMetrics, fontSize: number): number {
  const rawAscent = metrics.actualBoundingBoxAscent;
  const rawDescent = metrics.actualBoundingBoxDescent;
  const ascent = Number.isFinite(rawAscent) ? Math.max(0, rawAscent) : Math.ceil(fontSize * 0.8);
  const descent = Number.isFinite(rawDescent) ? Math.max(0, rawDescent) : Math.ceil(fontSize * 0.2);
  return Math.max(1, Math.ceil(ascent + descent));
}

export function canCacheTextBitmap(
  pixelWidth: number,
  pixelHeight: number,
  maxBytes?: number
): boolean {
  if (!Number.isFinite(pixelWidth) || !Number.isFinite(pixelHeight)) return false;
  if (pixelWidth <= 0 || pixelHeight <= 0) return false;
  if (pixelWidth > MAX_TEXT_BITMAP_DIMENSION || pixelHeight > MAX_TEXT_BITMAP_DIMENSION)
    return false;
  const requiredBytes = pixelWidth * pixelHeight * 4;
  return maxBytes === undefined || requiredBytes <= maxBytes;
}

/**
 * Content segment fields used by both the main and worker renderers.
 */
export interface SharedContentSegment {
  type: 'text' | 'emoji';
  /** Text content (text segments only). */
  content?: string;
  /** Worker: direct field. Main: seg.emoji.url */
  emojiUrl?: string;
  /** Worker: direct field. Main: seg.emoji.alt */
  emojiAlt?: string;
  /** Flattened fallback text used by both renderers. */
  emojiFallbackText?: string;
  /** Main only: seg.emoji.url, seg.emoji.fallbackText, seg.emoji.alt. Worker: not used. */
  emoji?: {
    url: string;
    fallbackText?: string;
    alt?: string;
  };
}

/** Return only fallback text that the renderer will actually draw. */
function getRenderableEmojiFallbackText(seg: SharedContentSegment): string {
  const fallbackText = seg.emojiFallbackText || seg.emoji?.fallbackText;
  if (fallbackText) return fallbackText;
  const emojiAlt = seg.emojiAlt || seg.emoji?.alt;
  return emojiAlt && !EMOJI_ALIAS_PATTERN.test(emojiAlt) ? emojiAlt : '';
}

/**
 * Convert a ContentSegment (from @app-types) to a SharedContentSegment.
 * This is a structural transformation — the nested `emoji` object is flattened
 * into top-level `emojiUrl`/`emojiAlt` fields for cross-thread compatibility.
 */
function toSharedContentSegment(seg: {
  type: string;
  content?: string;
  emoji?: { url: string; alt: string; fallbackText?: string };
}): SharedContentSegment {
  if (seg.type === 'emoji') {
    const { url, alt, fallbackText } = seg.emoji ?? {};
    const result: SharedContentSegment = { type: 'emoji' };
    if (url !== undefined) result.emojiUrl = url;
    if (alt !== undefined) result.emojiAlt = alt;
    if (fallbackText !== undefined) result.emojiFallbackText = fallbackText;
    return result;
  }
  const result: SharedContentSegment = { type: 'text' };
  if (seg.content !== undefined) result.content = seg.content;
  return result;
}

/**
 * Convert an array of ContentSegments to SharedContentSegments.
 */
export function toSharedContentSegments(segments: readonly unknown[]): SharedContentSegment[] {
  return segments.map((seg) =>
    toSharedContentSegment(
      seg as {
        type: string;
        content?: string;
        emoji?: { url: string; alt: string; fallbackText?: string };
      }
    )
  );
}

/** Piece in a wrapped line — either a text word or an emoji image. */
interface SharedTextPiece {
  type: 'text';
  text: string;
  width: number;
  spaceBefore: boolean;
}

interface SharedEmojiPiece {
  type: 'emoji';
  emojiUrl: string;
  emojiAlt?: string;
  emojiFallbackText?: string;
  width: number;
  spaceBefore: boolean;
}

export type SharedRenderPiece = SharedTextPiece | SharedEmojiPiece;

/** Content segment shape accepted by getDisplayText. */
interface TextSegmentLike {
  type: string;
  content?: string;
}

/**
 * Extract text-only content from segments, excluding emoji fallbackText.
 *
 * Use this when you need a plain-text rendering fallback — e.g. for
 * lightweight fillText paths (temporal ghost, width estimation) — to
 * avoid accidentally rendering emoji accessibility labels alongside
 * emoji images.
 *
 * @see ChatMessage.text — includes emoji fallbackText, NOT for canvas rendering.
 */
export function getDisplayText(segments: readonly TextSegmentLike[]): string {
  return segments
    .filter((s): s is { type: 'text'; content: string } => s.type === 'text' && !!s.content)
    .map((s) => s.content)
    .join('');
}

// ── Character-level wrapping for oversize words (CJK, URLs, etc.) ──────────

/**
 * Split a string into grapheme clusters for safe per-character processing.
 *
 * Uses Intl.Segmenter so ZWJ sequences, flags, modifiers, and combining
 * marks retain their grapheme boundaries.
 */
export function splitGraphemeClusters(text: string): string[] {
  return splitGraphemeClustersInternal(text);
}

/**
 * Measure the horizontal advance used by a separately rendered text segment.
 * Add the configured spacing between grapheme clusters to the supplied base width.
 */
export function measureTextAdvanceWidth(
  text: string,
  measureTextFn: (value: string) => number,
  letterSpacing = '0px'
): number {
  const measuredWidth = measureTextFn(text);
  const baseWidth = Number.isFinite(measuredWidth) ? Math.max(0, measuredWidth) : 0;
  const parsedSpacing = Number.parseFloat(letterSpacing);
  const spacingPx = Number.isFinite(parsedSpacing) ? Math.max(0, parsedSpacing) : 0;
  if (spacingPx === 0) return baseWidth;
  return baseWidth + Math.max(0, splitGraphemeClusters(text).length - 1) * spacingPx;
}

/**
 * Reserve enough horizontal space for either the emoji image or its visible
 * text fallback, plus the standard gap before the next content segment.
 */
export function measureEmojiAdvanceWidth(
  segment: SharedContentSegment,
  emojiSize: number,
  measureTextFn: (value: string, direction?: TextDirection) => number,
  letterSpacing = '0px'
): number {
  return measureEmojiFallbackAdvanceWidth(
    getRenderableEmojiFallbackText(segment),
    emojiSize,
    measureTextFn,
    letterSpacing
  );
}

function measureEmojiFallbackAdvanceWidth(
  fallbackText: string,
  emojiSize: number,
  measureTextFn: (value: string, direction?: TextDirection) => number,
  letterSpacing: string
): number {
  const fallbackWidth = fallbackText
    ? measureTextAdvanceWidth(
        fallbackText,
        (value) => measureTextFn(value, resolveTextDirection(fallbackText)),
        letterSpacing
      )
    : 0;
  return Math.max(emojiSize, fallbackWidth) + spacing.xs;
}

/**
 * Split a word that exceeds maxWidth into grapheme-cluster segments.
 *
 * Uses Intl.Segmenter (grapheme granularity) so multi-code-point sequences
 * (ZWJ emoji, flags, skin tones) stay together.
 * Used as a fallback when a single word is wider than the available width.
 */
function wrapCharSegments(
  word: string,
  maxWidth: number,
  measureTextFn: (text: string) => number
): CharSegment[] {
  const segments: CharSegment[] = [];
  let current = '';
  let currentWidth = 0;

  const chars: string[] = splitGraphemeClusters(word);
  for (const ch of chars) {
    const chWidth = measureTextFn(ch);
    if (currentWidth + chWidth > maxWidth && current.length > 0) {
      segments.push({ text: current, width: currentWidth });
      current = ch;
      currentWidth = chWidth;
    } else {
      current += ch;
      currentWidth += chWidth;
    }
  }

  if (current.length > 0) {
    segments.push({ text: current, width: currentWidth });
  }

  return segments;
}

/**
 * Build wrapped lines from content segments using greedy line-fill.
 *
 * This is the SSOT for line-breaking logic — used by both the renderer
 * (to produce lines for rendering) and the dimension estimator
 * (to predict line count and max width without a canvas).
 *
 * @param segments  Content segments (text + emoji) to wrap.
 * @param maxWidth  Maximum width per line in pixels.
 * @param emojiSize Emoji rendering size in pixels.
 * @param measureTextFn Width measurement function (font-aware).
 * @returns Built lines and the maximum line width across all lines.
 */
export function buildWrappedLines(
  segments: readonly SharedContentSegment[],
  maxWidth: number,
  emojiSize: number,
  measureTextFn: (text: string) => number
): { lines: SharedRenderPiece[][]; maxLineWidth: number } {
  // ── Step 1: Flatten segments into word/emoji pieces
  const pieces: SharedRenderPiece[] = [];
  let previousPieceIsText = false;
  for (const seg of segments) {
    if (seg.type === 'text') {
      const words = (seg.content ?? '').split(/\s+/).filter((w) => w.length > 0);
      for (const word of words) {
        pieces.push({
          type: 'text',
          text: word,
          width: measureTextFn(word),
          spaceBefore: previousPieceIsText,
        });
        previousPieceIsText = true;
      }
    } else {
      const url = seg.emojiUrl ?? seg.emoji?.url ?? '';
      const alt = seg.emojiAlt ?? seg.emoji?.alt;
      const fallbackText = seg.emojiFallbackText ?? seg.emoji?.fallbackText;
      if (url || getRenderableEmojiFallbackText(seg)) {
        pieces.push({
          type: 'emoji',
          emojiUrl: url,
          ...(alt ? { emojiAlt: alt } : {}),
          ...(fallbackText ? { emojiFallbackText: fallbackText } : {}),
          width: measureEmojiAdvanceWidth(seg, emojiSize, measureTextFn),
          spaceBefore: previousPieceIsText,
        });
        previousPieceIsText = false;
      }
    }
  }

  const lines: SharedRenderPiece[][] = [];
  if (pieces.length === 0) return { lines, maxLineWidth: 0 };

  // ── Step 2: Greedy line-filling
  let currentLine: SharedRenderPiece[] = [];
  let currentWidth = 0;
  const spaceWidth = measureTextFn(' ');
  let maxLineWidth = 0;

  for (const piece of pieces) {
    const gap = piece.spaceBefore && currentLine.length > 0 ? spaceWidth : 0;
    const needed = gap + piece.width;

    // ── Oversize single word — character-level wrap (CJK, URLs, etc.)
    if (piece.type === 'text' && piece.width > maxWidth) {
      if (currentLine.length > 0) {
        maxLineWidth = Math.max(maxLineWidth, currentWidth);
        lines.push(currentLine);
      }
      const charSegs = wrapCharSegments(piece.text, maxWidth, measureTextFn);
      if (charSegs.length <= 1) {
        currentLine = [piece];
        currentWidth = piece.width;
        continue;
      }
      for (let i = 0; i < charSegs.length - 1; i++) {
        const cs = charSegs[i] as CharSegment;
        lines.push([
          {
            type: 'text',
            text: cs.text,
            width: cs.width,
            spaceBefore: i === 0 ? piece.spaceBefore : false,
          },
        ]);
        maxLineWidth = Math.max(maxLineWidth, cs.width);
      }
      const lastSeg = charSegs[charSegs.length - 1] as CharSegment;
      currentLine = [
        {
          type: 'text',
          text: lastSeg.text,
          width: lastSeg.width,
          spaceBefore: false,
        },
      ];
      currentWidth = lastSeg.width;
      continue;
    }

    // ── Normal line overflow
    if (currentLine.length > 0 && currentWidth + needed > maxWidth) {
      maxLineWidth = Math.max(maxLineWidth, currentWidth);
      lines.push(currentLine);
      currentLine = [piece];
      currentWidth = piece.width;
      continue;
    }

    if (gap > 0) currentWidth += gap;
    currentLine.push(piece);
    currentWidth += piece.width;
  }

  if (currentLine.length > 0) {
    maxLineWidth = Math.max(maxLineWidth, currentWidth);
    lines.push(currentLine);
  }

  return { lines, maxLineWidth };
}

/** Measure a wrapped line with the same inter-piece spacing used by the renderer. */
function measureWrappedLineWidth(line: readonly SharedRenderPiece[], spaceWidth: number): number {
  let width = 0;
  for (const [index, piece] of line.entries()) {
    if (index > 0 && piece.spaceBefore) width += spaceWidth;
    width += piece.width;
  }
  return width;
}

export interface PreparedWrappedContent {
  estimated?: true;
  lines: VisualInlinePiece<SharedEmojiPiece>[][];
  lineHeight: number;
  above: number;
  height: number;
  width: number;
  inkLeft: number;
  inkRight: number;
  truncated: boolean;
}

// An active card owns at most one layout. Scrolling retains only the text
// classification. Font metrics, image readiness and drawing stay live.
const regularLayouts = new WeakMap<
  object,
  | { mode: 'scroll'; text: string; direct: boolean }
  | {
      mode: 'fixed';
      ctx: AnyCanvasContext;
      font: string;
      fontSize: number;
      generation: number;
      width: number;
      maxLines: number;
      outline: number;
      segments: SharedContentSegment[];
      layout: PreparedWrappedContent;
    }
>();

export function releaseRegularLayout(activeCard: object): void {
  regularLayouts.delete(activeCard);
}

function sameSegments(
  previous: SharedContentSegment[],
  current: readonly SharedContentSegment[]
): boolean {
  return (
    previous.length === current.length &&
    previous.every((saved, i) => {
      const part = current[i];
      if (!part || saved.type !== part.type) return false;
      if (part.type === 'text') return saved.content === part.content;
      return (
        saved.emojiUrl === part.emojiUrl &&
        saved.emojiAlt === part.emojiAlt &&
        saved.emojiFallbackText === part.emojiFallbackText &&
        saved.emoji?.url === part.emoji?.url &&
        saved.emoji?.alt === part.emoji?.alt &&
        saved.emoji?.fallbackText === part.emoji?.fallbackText
      );
    })
  );
}

const wrappedInkCache = new WeakMap<object, Map<string, { left: number; right: number }>>();
const MAX_WRAPPED_INK_CACHE_ENTRIES = 512;

/** Reserve the stroke and glyph bearings before wrapping inside a clipped card. */
function getWrappedInkInsets(
  segments: readonly SharedContentSegment[],
  font: string,
  outlineWidthPx: number,
  context?: Parameters<typeof measureTextTopBounds>[3]
): { left: number; right: number } {
  const strokeInset =
    outlineWidthPx > 0
      ? Math.ceil(Math.max(0.5, outlineWidthPx * OUTLINE_STROKE_SCALE) / 2) + 1
      : 0;
  const texts = segments
    .map((segment) =>
      segment.type === 'text' ? (segment.content ?? '') : getRenderableEmojiFallbackText(segment)
    )
    .filter((text) => text.length > 0);
  if (texts.length === 0) return { left: 0, right: 0 };
  texts.push('\u2026'); // Truncated rows may add this glyph after wrapping.
  if (!context) return { left: strokeInset, right: strokeInset };
  let cache = wrappedInkCache.get(context);
  if (!cache) {
    cache = new Map();
    wrappedInkCache.set(context, cache);
  }
  const inkContext = context as AnyCanvasContext;
  const previousFont = context.font;
  const previousDirection = inkContext.direction;
  const previousAlign = inkContext.textAlign;
  const generation = getTextMeasurementGeneration();
  context.font = font;
  inkContext.textAlign = 'left';
  let left = strokeInset;
  let right = strokeInset;
  try {
    for (const text of texts) {
      const candidates = new Set([text, ...text.split(/\s+/u), ...splitGraphemeClusters(text)]);
      for (const cluster of candidates) {
        if (!cluster) continue;
        const direction = resolveTextDirection(cluster);
        const key = `${generation}\u0000${font}\u0000${direction}\u0000${cluster}`;
        let bounds = cache.get(key);
        if (!bounds) {
          inkContext.direction = direction;
          const metrics = context.measureText(cluster);
          bounds = {
            left: Number.isFinite(metrics.actualBoundingBoxLeft)
              ? Math.max(0, metrics.actualBoundingBoxLeft)
              : 0,
            right:
              Number.isFinite(metrics.actualBoundingBoxRight) && Number.isFinite(metrics.width)
                ? Math.max(0, metrics.actualBoundingBoxRight - metrics.width)
                : 0,
          };
          cache.set(key, bounds);
          if (cache.size > MAX_WRAPPED_INK_CACHE_ENTRIES)
            cache.delete(cache.keys().next().value ?? key);
        }
        left = Math.max(left, Math.ceil(bounds.left + strokeInset));
        right = Math.max(right, Math.ceil(bounds.right + strokeInset));
      }
    }
  } finally {
    context.font = previousFont;
    inkContext.direction = previousDirection;
    inkContext.textAlign = previousAlign;
  }
  return { left, right };
}

/** Prepare the same logical and visual rows used by Canvas and OffscreenCanvas. */
export function prepareWrappedContent(
  segments: readonly SharedContentSegment[],
  maxWidth: number,
  maxLines: number,
  font: string,
  fontSize: number,
  measureTextFn: (text: string, direction?: TextDirection) => number,
  context?: Parameters<typeof measureTextTopBounds>[3],
  outlineWidthPx = 0,
  use: TextMeasurementUse = 'layout'
): PreparedWrappedContent {
  const emojiSize = Math.round(fontSize * rendererLayout.emojiSize);
  const measure = (text: string): number => measureTextFn(text, resolveTextDirection(text));
  const { left: inkLeft, right: inkRight } = getWrappedInkInsets(
    segments,
    font,
    outlineWidthPx,
    context
  );
  const contentWidth = Math.max(0, maxWidth - inkLeft - inkRight);
  const { lines } = buildWrappedLines(segments, contentWidth, emojiSize, measure);
  const visibleLineCount = Math.min(lines.length, Math.max(0, maxLines));
  const truncated = lines.length > visibleLineCount;
  const spaceWidth = measureTextFn(' ', 'ltr');
  const ellipsis = '\u2026';
  const ellipsisWidth = measureTextFn(ellipsis, 'ltr');
  let visibleWidth = 0;
  const logicalLines = lines.map((sourceLine, lineIndex) => {
    const needsEllipsis = lineIndex === visibleLineCount - 1 && truncated;
    const overflows =
      lineIndex < visibleLineCount &&
      measureWrappedLineWidth(sourceLine, spaceWidth) > contentWidth;
    const showEllipsis = (needsEllipsis || overflows) && ellipsisWidth <= contentWidth;
    const line =
      needsEllipsis || overflows
        ? fitWrappedLineToWidth(
            sourceLine,
            Math.max(0, contentWidth - (showEllipsis ? ellipsisWidth : 0)),
            spaceWidth,
            measure
          )
        : sourceLine;
    if (lineIndex < visibleLineCount)
      visibleWidth = Math.max(
        visibleWidth,
        measureWrappedLineWidth(line, spaceWidth) + (showEllipsis ? ellipsisWidth : 0)
      );
    const pieces: Array<
      { type: 'text'; text: string } | { type: 'object'; value: SharedEmojiPiece; width: number }
    > = [];
    for (const [pieceIndex, piece] of line.entries()) {
      if (pieceIndex > 0 && piece.spaceBefore) pieces.push({ type: 'text', text: ' ' });
      if (piece.type === 'text') pieces.push({ type: 'text', text: piece.text });
      else pieces.push({ type: 'object', value: piece, width: piece.width });
    }
    if (showEllipsis) pieces.push({ type: 'text', text: ellipsis });
    return {
      pieces,
      ...(lineIndex > 0 && sourceLine[0]?.spaceBefore ? { separatorBefore: ' ' } : {}),
    };
  });
  // Resolve the entire paragraph, including hidden lines, before selecting rows.
  const visualLines = resolveVisualInlineLines(logicalLines, measureTextFn, visibleLineCount);
  const visualWidth = visualLines.reduce(
    (widest, line) =>
      Math.max(
        widest,
        line.reduce((width, piece) => width + piece.width, 0)
      ),
    visibleWidth
  );
  const base = measureTextTopBounds(font, fontSize, undefined, context, use);
  let estimated = base.estimated === true;
  let above = base.above;
  let below = base.below;
  for (const line of visualLines) {
    for (const piece of line) {
      const text = piece.type === 'text' ? piece.text : getRenderableEmojiFallbackText(piece.value);
      if (!text) continue;
      // An image may fail after preparation, so reserve the visible fallback's
      // ink even while the bitmap is currently available in one renderer.
      const bounds = measureTextTopBounds(font, fontSize, text, context, use);
      estimated ||= bounds.estimated === true;
      above = Math.max(above, bounds.above);
      below = Math.max(below, bounds.below);
    }
  }
  const requiredStrokeInset = Math.ceil(Math.max(0, outlineWidthPx) / 2);
  const contentLineHeight = Math.max(
    1,
    Math.ceil(measureTextHeight(font, fontSize, use)),
    above + below,
    emojiSize
  );
  const lineHeight = contentLineHeight + requiredStrokeInset * 2;
  return {
    ...(estimated ? { estimated: true as const } : {}),
    lines: visualLines,
    lineHeight,
    above: above + requiredStrokeInset,
    height: lineHeight * visibleLineCount,
    width: Math.min(maxWidth, visualWidth + inkLeft + inkRight),
    inkLeft,
    inkRight,
    truncated:
      truncated ||
      visualWidth > contentWidth ||
      lines.some((line) => measureWrappedLineWidth(line, spaceWidth) > contentWidth),
  };
}

/**
 * Fit the final visible wrapped line into the supplied available width.
 *
 * Complete pieces are retained where possible. If the trailing piece is text, its
 * final grapheme-safe prefix is shortened before earlier pieces are removed. Emoji
 * pieces stay atomic because their image/fallback representation cannot be split.
 */
function fitWrappedLineToWidth(
  line: readonly SharedRenderPiece[],
  availableWidth: number,
  spaceWidth: number,
  measureTextFn: (text: string) => number
): SharedRenderPiece[] {
  const fitted = line.map((piece) => ({ ...piece }));

  while (fitted.length > 0) {
    if (measureWrappedLineWidth(fitted, spaceWidth) <= availableWidth) return fitted;

    const lastIndex = fitted.length - 1;
    const lastPiece = fitted[lastIndex];
    if (!lastPiece) break;

    const prefix = fitted.slice(0, lastIndex);
    const prefixWidth = measureWrappedLineWidth(prefix, spaceWidth);
    const gap = prefix.length > 0 && lastPiece.spaceBefore ? spaceWidth : 0;
    const remainingWidth = availableWidth - prefixWidth - gap;

    if (lastPiece.type === 'text' && remainingWidth > 0) {
      const graphemes = splitGraphemeClusters(lastPiece.text);
      let lo = 0;
      let hi = graphemes.length;
      let fittedWidth = 0;

      while (lo < hi) {
        const mid = Math.floor((lo + hi + 1) / 2);
        const candidate = graphemes.slice(0, mid).join('');
        const candidateWidth = measureTextFn(candidate);
        if (candidateWidth <= remainingWidth) {
          lo = mid;
          fittedWidth = candidateWidth;
        } else {
          hi = mid - 1;
        }
      }

      if (lo > 0) {
        const text = graphemes.slice(0, lo).join('');
        fitted[lastIndex] = {
          type: 'text',
          text,
          width: fittedWidth || measureTextFn(text),
          spaceBefore: lastPiece.spaceBefore,
        };
        return fitted;
      }
    }

    fitted.pop();
  }

  return fitted;
}

// ── Outline stroke ──────────────────────────────────────────────────────────

/**
 * Draw crisp auto-contrast outline on text using current font and textBaseline.
 * Uses individual outlineWidthPx and outlineOpacity parameters (not a settings
 * object) so the same function works in both main-thread and worker contexts.
 */
export function strokeTextOutline(
  ctx: AnyCanvasContext,
  text: string,
  x: number,
  y: number,
  textColor: string,
  outlineWidthPx: number,
  outlineOpacity: number
): void {
  if (outlineWidthPx <= 0 || outlineOpacity <= 0) return;
  const strokeWidth = Math.max(0.5, outlineWidthPx * OUTLINE_STROKE_SCALE);
  ctx.save();
  ctx.strokeStyle = computeOutlineColor(textColor, Math.min(1, outlineOpacity));
  ctx.lineWidth = strokeWidth;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.miterLimit = 2;
  ctx.strokeText(text, x, y);
  ctx.restore();
}

// ── Round rectangle ─────────────────────────────────────────────────────────

/** Draw a rounded rectangle path (no fill/stroke — path only). */
export function drawRoundRect(
  ctx: AnyCanvasContext,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

/** Draw an identifiable sticker placeholder while its bitmap is pending or unavailable. */
export function drawStickerFallback(
  ctx: AnyCanvasContext,
  label: string,
  x: number,
  y: number,
  size: number,
  color: string,
  fontFamily: string
): void {
  if (size <= 0) return;
  ctx.save();
  drawRoundRect(ctx, x, y, size, size, Math.min(8, size / 6));
  ctx.fillStyle = 'rgba(0, 0, 0, 0.25)';
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.stroke();

  const fontSize = Math.max(10, Math.min(16, Math.round(size * 0.2)));
  ctx.font = getFontString(fontSize, 'bold', fontFamily);
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const maxWidth = Math.max(1, size - 8);
  const visibleLabel = label.trim().replace(/\s+/gu, ' ') || 'Sticker';
  ctx.direction = resolveTextDirection(visibleLabel);
  const clusters = splitGraphemeClusters(visibleLabel);
  const lines: string[] = [];
  let index = 0;
  for (let row = 0; row < 2 && index < clusters.length; row++) {
    let line = '';
    while (index < clusters.length && ctx.measureText(line + clusters[index]).width <= maxWidth) {
      line += clusters[index];
      index++;
    }
    if (row === 1 && index < clusters.length) {
      while (line && ctx.measureText(`${line}…`).width > maxWidth) {
        line = splitGraphemeClusters(line).slice(0, -1).join('');
      }
      if (ctx.measureText(`${line}…`).width <= maxWidth) line += '…';
    }
    if (line) lines.push(line);
    else if (ctx.measureText('…').width <= maxWidth) lines.push('…');
  }
  const lineHeight = fontSize * 1.2;
  for (const [lineIndex, line] of lines.entries()) {
    ctx.direction = resolveTextDirection(line);
    ctx.fillText(
      line,
      x + size / 2,
      y + size / 2 + (lineIndex - (lines.length - 1) / 2) * lineHeight,
      maxWidth
    );
  }
  ctx.restore();
}

/**
 * Fill the existing bounds of a regular message with a single solid color.
 *
 * The caller owns globalAlpha, so the configured RGBA alpha composes with the
 * renderer's opacity bucket without extra state changes. Fully transparent
 * colors are skipped to preserve the previous rendering fast path.
 */
export function renderRegularMessageBackground(
  ctx: AnyCanvasContext,
  x: number,
  y: number,
  width: number,
  height: number,
  color: string
): void {
  if (width <= 0 || height <= 0 || color.endsWith('00')) return;

  const radius = Math.min(rendererLayout.messageBackgroundRadius, width / 2, height / 2);
  ctx.fillStyle = color;
  drawRoundRect(ctx, x, y, width, height, radius);
  ctx.fill();
}

// ── Text bitmap cache ──────────────────────────────────────────────────────

/**
 * Render text with outline to an OffscreenCanvas and store in bitmap cache.
 *
 * Uses OffscreenCanvas (available in both main thread and worker) and
 * actualBoundingBox metrics for accurate sizing. Does NOT handle LRU eviction
 * — the caller's cache implementation is responsible for that.
 */
function cacheTextBitmap(
  key: string,
  text: string,
  font: string,
  fontSize: number,
  fillColor: string,
  strokeWidth: number,
  strokeColor: string,
  ctx: AnyCanvasContext,
  dpr: number,
  textBitmapCache: TextBitmapCache,
  letterSpacing: string,
  direction: TextDirection
): void {
  if (!ctx) return;

  ctx.save();
  let metrics: TextMetrics;
  try {
    ctx.font = font;
    ctx.direction = direction;
    ctx.textAlign = 'left';
    // Measure with the same baseline used to draw into the cached bitmap.
    ctx.textBaseline = 'top';
    metrics = ctx.measureText(text);
  } finally {
    ctx.restore();
  }
  const { actualBoundingBoxLeft: left, actualBoundingBoxAscent: ascent } = metrics;
  let failures = failedBitmapMeasurements.get(ctx);
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(metrics.actualBoundingBoxRight) ||
    !Number.isFinite(ascent) ||
    !Number.isFinite(metrics.actualBoundingBoxDescent)
  ) {
    if (!failures) {
      failures = new Map();
      failedBitmapMeasurements.set(ctx, failures);
    }
    if (!failures.has(key) && failures.size >= MAX_BITMAP_MEASUREMENT_FAILURES) {
      const oldest = failures.keys().next().value;
      if (oldest !== undefined) failures.delete(oldest);
    }
    failures.set(key, getTextMeasurementGeneration());
    return;
  }
  failures?.delete(key);

  const textWidth = measureBoundingBoxWidth(metrics);
  // Reserve extra bitmap width for positive letter spacing between code points.
  const lsPx = parseFloat(letterSpacing) || 0;
  const lsExtraWidth = lsPx > 0 ? Math.ceil(Math.max(0, [...text].length - 1) * lsPx) : 0;
  const bitmapPadding = Math.ceil(strokeWidth / 2) + 1 + Math.ceil(Math.max(0, left));
  const width = Math.ceil(textWidth + bitmapPadding * 2 + lsExtraWidth);
  const above = Math.max(0, Math.ceil(ascent));
  const bitmapTextHeight = getSafeTextHeight(metrics, fontSize);
  const height = Math.ceil(bitmapTextHeight + bitmapPadding * 2);

  // Match the current canvas backing-store density. The caller includes this
  // normalized value in the cache identity so a resize cannot reuse a bitmap
  // created at another DPR.
  const pixelWidth = Math.ceil(width * dpr);
  const pixelHeight = Math.ceil(height * dpr);
  if (!canCacheTextBitmap(pixelWidth, pixelHeight, textBitmapCache.maxBytes)) return;

  const offscreen: HTMLCanvasElement | OffscreenCanvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(pixelWidth, pixelHeight)
      : (() => {
          const canvas = document.createElement('canvas');
          canvas.width = pixelWidth;
          canvas.height = pixelHeight;
          return canvas;
        })();
  const offCtx = offscreen.getContext('2d');
  if (!offCtx) return;

  // Scale so CSS-coordinate drawing commands map to the full DPR buffer
  offCtx.scale(dpr, dpr);
  offCtx.font = font;
  offCtx.textBaseline = 'top';
  offCtx.direction = direction;
  offCtx.textAlign = 'left';
  offCtx.letterSpacing = letterSpacing;
  offCtx.textRendering = 'optimizeLegibility';
  offCtx.fontKerning = 'auto'; // enable kerning for cached bitmap quality
  offCtx.strokeStyle = strokeColor;
  offCtx.lineWidth = strokeWidth;
  offCtx.lineJoin = 'round';
  offCtx.lineCap = 'round';
  offCtx.miterLimit = 2;
  offCtx.strokeText(text, bitmapPadding, bitmapPadding + above);
  offCtx.fillStyle = fillColor;
  offCtx.fillText(text, bitmapPadding, bitmapPadding + above);

  bitmapTopInsets.set(offscreen, above);
  bitmapLeftInsets.set(offscreen, bitmapPadding);
  textBitmapCache.set(key, offscreen);
}

// ── Segment rendering ───────────────────────────────────────────────────────

/**
 * Draw a DPR-scaled bitmap at CSS-pixel coordinates.
 *
 * Bitmaps created by cacheTextBitmap are rendered at device resolution
 * (natural pixels = CSS size × DPR).  When drawn via drawImage(img, x, y)
 * without explicit dimensions, the image's natural pixel count is interpreted
 * as coordinate-system units — which causes a 2× oversize on DPR-scaled
 * canvases.  This helper divides the bitmap dimensions by the context's DPR
 * so the bitmap occupies the correct CSS-pixel area regardless of pixel
 * density.
 */
function drawBitmapAtCssSize(
  ctx: AnyCanvasContext,
  bitmap: CanvasImageSource,
  x: number,
  y: number,
  dpr: number,
  originInset: number
): void {
  let bw = 0;
  let bh = 0;
  if (
    (typeof HTMLCanvasElement !== 'undefined' && bitmap instanceof HTMLCanvasElement) ||
    bitmap instanceof OffscreenCanvas
  ) {
    bw = bitmap.width;
    bh = bitmap.height;
  }
  if (bw <= 0 || bh <= 0) {
    ctx.drawImage(bitmap, x - originInset, y - originInset - (bitmapTopInsets.get(bitmap) ?? 0)); // fallback for non-canvas sources
    return;
  }
  ctx.drawImage(
    bitmap,
    x - originInset,
    y - originInset - (bitmapTopInsets.get(bitmap) ?? 0),
    bw / dpr,
    bh / dpr
  );
}

/**
 * Render a single text segment with outline bitmap caching.
 *
 * @param outlineWidthPx  Outline width in pixels (0 = no outline)
 * @param outlineOpacity  Outline opacity (0-1)
 * @param textBitmapCache Generic bitmap cache (Map or ResizableByteLimitedCache)
 */
export function renderSegment(
  ctx: AnyCanvasContext,
  text: string,
  x: number,
  y: number,
  color: string,
  fontSize: number,
  outlineWidthPx: number,
  outlineOpacity: number,
  textBitmapCache: TextBitmapCache,
  getFontFn: (fontSize: number) => string,
  letterSpacing = '0px',
  direction: TextDirection = resolveTextDirection(text)
): void {
  const font = getFontFn(fontSize);
  const strokeWidth = Math.max(0.5, outlineWidthPx * OUTLINE_STROKE_SCALE);
  const bitmapOriginInset = Math.ceil(strokeWidth / 2) + 1;
  const strokeColor = computeOutlineColor(color, Math.min(1, outlineOpacity));
  // Normalize to 'dark'/'light' — computeOutlineColor only returns black or
  // white variations.  Using the class instead of the full rgba string prevents
  // cache fragmentation from opacity-only differences (e.g. rgba(0,0,0,0.8)
  // vs rgba(0,0,0,0.6) are the same visual outline class).
  const outlineClass = strokeColor.startsWith('rgba(0, 0, 0') ? 'dark' : 'light';

  // Try bitmap cache first (includes outline rendering)
  if (outlineWidthPx > 0 && outlineOpacity > 0 && text.length >= 3) {
    const dpr = getCanvasDpr(ctx);
    const key = `${font}|dpr:${dpr}|${direction}|${text}|${color}|${Math.round(strokeWidth)}|${outlineClass}|${letterSpacing}`;
    let bitmap = textBitmapCache.get(key);
    if (!bitmap && failedBitmapMeasurements.get(ctx)?.get(key) !== getTextMeasurementGeneration()) {
      cacheTextBitmap(
        key,
        text,
        font,
        fontSize,
        color,
        strokeWidth,
        strokeColor,
        ctx,
        dpr,
        textBitmapCache,
        letterSpacing,
        direction
      );

      bitmap = textBitmapCache.get(key);
    }
    if (bitmap) {
      drawBitmapAtCssSize(
        ctx,
        bitmap,
        x,
        y,
        dpr,
        bitmapLeftInsets.get(bitmap) ?? bitmapOriginInset
      );
      return;
    }
  }

  // Fallback: direct fillText + strokeText
  ctx.save();
  ctx.font = font;
  ctx.textBaseline = 'top';
  ctx.direction = direction;
  ctx.textAlign = 'left';
  ctx.textRendering = 'optimizeSpeed';
  ctx.fontKerning = 'none'; // disable kerning for speed
  ctx.letterSpacing = letterSpacing;
  strokeTextOutline(ctx, text, x, y, color, outlineWidthPx, outlineOpacity);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

// ── Text bitmap key computation (extracted for reuse) ───────────────────────

// ── Text bitmap pre-warming ─────────────────────────────────────────────────

/**
 * Pre-render text bitmaps before they enter the render loop.
 *
 * Queue draining warms eligible text segments so a later draw can reuse
 * the bitmap while it remains cached.
 *
 * @param segments        Content segments, or a plain string for override-text modes
 * @param textBitmapCache The same cache used by renderSegment
 * @param ctx             A context for measurement and DPR detection
 */
export function warmTextBitmapCache(
  segments: readonly SharedContentSegment[] | string,
  fontSize: number,
  fontWeight: string,
  fontFamily: string,
  color: string,
  outlineWidthPx: number,
  outlineOpacity: number,
  textBitmapCache: TextBitmapCache,
  ctx: AnyCanvasContext,
  letterSpacing?: string
): void {
  if (outlineWidthPx <= 0 || outlineOpacity <= 0) return;

  const strokeWidth = Math.max(0.5, outlineWidthPx * OUTLINE_STROKE_SCALE);
  const strokeColor = computeOutlineColor(color, Math.min(1, outlineOpacity));
  const keyLetterSpacing = letterSpacing ?? '0px';
  const dpr = getCanvasDpr(ctx);

  const warmSingle = (text: string, ls: string, direction = resolveTextDirection(text)): void => {
    if (text.length < 3) return; // min length for bitmap caching
    const font = getFontString(fontSize, fontWeight as FontWeight, fontFamily);
    const outlineClass = strokeColor.startsWith('rgba(0, 0, 0') ? 'dark' : 'light';
    const key = `${font}|dpr:${dpr}|${direction}|${text}|${color}|${Math.round(strokeWidth)}|${outlineClass}|${ls}`;
    if (textBitmapCache.get(key)) return; // already cached

    cacheTextBitmap(
      key,
      text,
      font,
      fontSize,
      color,
      strokeWidth,
      strokeColor,
      ctx,
      dpr,
      textBitmapCache,
      ls,
      direction
    );
  };

  if (typeof segments === 'string') {
    warmSingle(segments, keyLetterSpacing);
  } else {
    const visualPieces = resolveVisualInlinePieces(
      segments.map((segment) =>
        segment.type === 'text'
          ? { type: 'text' as const, text: segment.content ?? '' }
          : { type: 'object' as const, value: segment, width: 0 }
      ),
      () => 0
    );
    for (const piece of visualPieces) {
      if (piece.type === 'text') warmSingle(piece.text, keyLetterSpacing, piece.direction);
    }
  }
}

// ── Content segments (text + emoji) — single-line ────────────────────────────

/** Use the same directional runs for scrolling reservation and painting, with the requested object widths. */
export function resolveScrollingContent(
  segments: readonly SharedContentSegment[],
  emojiSize: number,
  measureTextFn: (text: string, direction?: TextDirection) => number,
  letterSpacing: string,
  activeBidiPlans?: ActiveBidiRunPlanCache,
  messageId?: string,
  objectWidthMode: 'reserve-fallback' | 'image-only' = 'reserve-fallback'
): VisualInlinePiece<SharedContentSegment>[] {
  const logicalPieces = segments.map((segment) =>
    segment.type === 'text'
      ? { type: 'text' as const, text: segment.content ?? '' }
      : {
          type: 'object' as const,
          value: segment,
          width:
            objectWidthMode === 'image-only'
              ? emojiSize + spacing.xs
              : measureEmojiAdvanceWidth(segment, emojiSize, measureTextFn, letterSpacing),
        }
  );
  const measure = (text: string, direction: TextDirection): number =>
    measureTextAdvanceWidth(text, (value) => measureTextFn(value, direction), letterSpacing);
  return activeBidiPlans && messageId
    ? activeBidiPlans.resolve(messageId, logicalPieces, measure)
    : resolveVisualInlinePieces(logicalPieces, measure);
}

/**
 * Render content segments (text + emoji) in a single line.
 *
 * @param ctx             Canvas context (main thread or worker)
 * @param segments        Content segments (ContentSegment or WorkerContentSegment)
 * @param startX          Starting X position
 * @param y               Y position (top of text)
 * @param color           Text color
 * @param fontSize        Font size in px
 * @param outlineWidthPx  Outline width in pixels
 * @param outlineOpacity  Outline opacity (0-1)
 * @param textBitmapCache Text bitmap cache (Map or ResizableByteLimitedCache)
 * @param emojiCache      Emoji image cache (stores CanvasImageSource)
 * @param getFontFn       Function to resolve font string from fontSize
 * @param measureTextFn   Function to measure single-line text width (cached in worker, measureTextWidth in main)
 * @param isValidEmoji   Checks whether the current emoji cache entry is ready to draw.
 */
function renderContentSegments(
  ctx: AnyCanvasContext,
  segments: readonly SharedContentSegment[],
  startX: number,
  y: number,
  color: string,
  fontSize: number,
  outlineWidthPx: number,
  outlineOpacity: number,
  textBitmapCache: TextBitmapCache,
  getFontFn: (fontSize: number) => string,
  measureTextFn: (text: string, direction?: TextDirection) => number,
  emojiCache: ImageCacheLike,
  isValidEmoji: (image: unknown) => boolean,
  letterSpacing = '0px',
  textAbove = 0,
  activeBidiPlans?: ActiveBidiRunPlanCache,
  messageId?: string
): void {
  let cursorX = startX;
  const emojiSize = Math.round(fontSize * rendererLayout.emojiSize);
  const font = getFontFn(fontSize);
  ctx.save();
  ctx.font = font;
  const textHeight = getRegularContentBounds(
    { text: '', content: segments },
    font,
    fontSize,
    ctx,
    'draw'
  ).height;
  const emojiY = y - textAbove + Math.round((textHeight - emojiSize) / 2);
  const visualPieces = resolveScrollingContent(
    segments,
    emojiSize,
    measureTextFn,
    letterSpacing,
    activeBidiPlans,
    messageId,
    'image-only'
  );

  for (const piece of visualPieces) {
    if (piece.type === 'text') {
      renderSegment(
        ctx,
        piece.text,
        cursorX,
        y,
        color,
        fontSize,
        outlineWidthPx,
        outlineOpacity,
        textBitmapCache,
        getFontFn,
        letterSpacing,
        piece.direction
      );
      cursorX += piece.width;
    } else {
      const seg = piece.value;
      const emojiUrl = seg.emojiUrl || seg.emoji?.url;
      const img = emojiUrl ? emojiCache.get(emojiUrl) : null;
      let advanceWidth = piece.width;
      if (img != null && isValidEmoji(img)) {
        ctx.drawImage(img as CanvasImageSource, cursorX, emojiY, emojiSize, emojiSize);
      } else {
        const fallbackText = getRenderableEmojiFallbackText(seg);
        if (fallbackText) {
          advanceWidth = measureEmojiFallbackAdvanceWidth(
            fallbackText,
            emojiSize,
            measureTextFn,
            letterSpacing
          );
          renderSegment(
            ctx,
            fallbackText,
            cursorX,
            y,
            color,
            fontSize,
            outlineWidthPx,
            outlineOpacity,
            textBitmapCache,
            getFontFn,
            letterSpacing
          );
        }
      }
      cursorX += advanceWidth;
    }
  }
  ctx.restore();
}

// ── Author rendering ────────────────────────────────────────────────────────

/** Cache author photos pre-composited with drop shadows so that per-frame
 *  `ctx.shadowBlur` (expensive GPU blur pass, may fall back to software
 *  rasterization) is only paid once per unique photo.  Keyed by the photo
 *  object itself so cleanup is automatic when the image is evicted from
 *  the caller's ResizableByteLimitedCache. */
const _photoShadowCache = new WeakMap<object, OffscreenCanvas>();

/** Pad around the photo for shadow overflow (blur=4 + offset=1 ≈ 5px). */
const AUTHOR_PHOTO_SHADOW_PAD = rendererLayout.authorPhotoShadowOutset;

/** Total canvas size for the shadow-precomposed photo. */
const AUTHOR_PHOTO_CANVAS_SIZE = rendererLayout.authorPhotoSize + AUTHOR_PHOTO_SHADOW_PAD * 2;

/** Draw an author photo with drop-shadow — first frame renders to offscreen
 *  canvas and caches; subsequent frames draw from cache (no shadowBlur). */
function drawAuthorPhoto(
  ctx: AnyCanvasContext,
  photo: CanvasImageSource,
  x: number,
  y: number
): void {
  const dpr = ctx.getTransform().a || 1;
  const photoSize = rendererLayout.authorPhotoSize;
  const totalSize = AUTHOR_PHOTO_CANVAS_SIZE;

  // Try the pre-composited cache first — avoids per-frame shadowBlur
  const cached = _photoShadowCache.get(photo);
  if (cached) {
    ctx.drawImage(
      cached,
      x - AUTHOR_PHOTO_SHADOW_PAD,
      y - AUTHOR_PHOTO_SHADOW_PAD,
      totalSize,
      totalSize
    );
    return;
  }

  // First encounter — render to offscreen with shadow, cache, then draw
  const offscreen = new OffscreenCanvas(Math.ceil(totalSize * dpr), Math.ceil(totalSize * dpr));
  const octx = offscreen.getContext('2d');
  if (!octx) {
    // Fallback: direct shadowBlur on main context (should never happen)
    ctx.save();
    ctx.shadowColor = AUTHOR_PHOTO_SHADOW;
    ctx.shadowBlur = 4;
    ctx.shadowOffsetX = 1;
    ctx.shadowOffsetY = 1;
    ctx.drawImage(photo, x, y, photoSize, photoSize);
    ctx.restore();
    return;
  }
  octx.scale(dpr, dpr);
  octx.shadowColor = AUTHOR_PHOTO_SHADOW;
  octx.shadowBlur = 4;
  octx.shadowOffsetX = 1;
  octx.shadowOffsetY = 1;
  octx.drawImage(photo, AUTHOR_PHOTO_SHADOW_PAD, AUTHOR_PHOTO_SHADOW_PAD, photoSize, photoSize);

  _photoShadowCache.set(photo, offscreen);

  // Draw the freshly created cached version
  ctx.drawImage(
    offscreen,
    x - AUTHOR_PHOTO_SHADOW_PAD,
    y - AUTHOR_PHOTO_SHADOW_PAD,
    totalSize,
    totalSize
  );
}

/**
 * Runtime type guard for CanvasImageSource.
 * Checks the properties that all CanvasImageSource implementations have
 * (HTMLImageElement, HTMLCanvasElement, ImageBitmap, etc).
 */
function isCanvasImageSource(value: unknown): value is CanvasImageSource {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    (typeof obj.width === 'number' || typeof obj.naturalWidth === 'number') &&
    (typeof obj.height === 'number' || typeof obj.naturalHeight === 'number')
  );
}

/**
 * Draw author photo + name section. Returns the Y offset after the section.
 * Shared by the main and worker renderers.
 *
 * @param ctx          Any canvas context (CanvasRenderingContext2D or OffscreenCanvasRenderingContext2D)
 * @param message      Minimal message with optional author name and photo URL
 * @param textX        X position for the section
 * @param startY       Starting Y position
 * @param color        Text color for the author name
 * @param maxNameWidth Max allowed width for the author name (undefined = no truncation)
 * @param authorFontSize Font size for the author name in px
 * @param fontWeight   Font weight ('normal' | 'bold')
 * @param fontFamily   CSS font-family stack
 * @param outlineWidthPx Outline width in pixels (0 = no outline)
 * @param outlineOpacity Outline opacity (0-1)
 * @param getPhoto     Callback to retrieve a cached photo by URL (returns T or undefined/null)
 * @param isValidPhoto Callback to check if a cached photo is valid and ready to draw
 * @param textBitmapCache Text bitmap cache for outline rendering
 * @param getFontFn    Function to resolve a CSS font string from fontSize
 * @returns The Y position after the section (for chaining)
 */
export function drawAuthorSection<T>(
  ctx: AnyCanvasContext,
  message: { author?: string; authorPhotoUrl?: string },
  textX: number,
  startY: number,
  color: string,
  maxNameWidth: number | undefined,
  authorFontSize: number,
  fontWeight: string,
  fontFamily: string,
  outlineWidthPx: number,
  outlineOpacity: number,
  photoCache: ImageCacheLike<T>,
  isValidPhoto: (photo: T) => boolean,
  textBitmapCache: TextBitmapCache,
  getFontFn: (fontSize: number) => string,
  regularNameBounds?: { height: number; above: number }
): number {
  if (!message.author) return startY;

  const prevFont = ctx.font;
  const prevTextBaseline = ctx.textBaseline;

  const nameFont = getFontString(authorFontSize, fontWeight as FontWeight, fontFamily);
  ctx.font = nameFont;
  const nameHeight =
    regularNameBounds?.height ?? getSafeTextHeight(ctx.measureText('Mg'), authorFontSize);
  const sectionHeight = getAuthorRowHeight(nameHeight, message.authorPhotoUrl);

  // Author photo (if available and valid)
  const authorPhotoUrl = message.authorPhotoUrl;
  if (authorPhotoUrl) {
    const photo = photoCache.get(authorPhotoUrl);
    if (photo != null && isValidPhoto(photo) && isCanvasImageSource(photo)) {
      drawAuthorPhoto(ctx, photo as CanvasImageSource, textX, startY);
    }
  }
  const nameX = textX + getAuthorPhotoSlotWidth(authorPhotoUrl);
  const nameY =
    startY +
    Math.max(0, Math.floor((sectionHeight - nameHeight) / 2)) +
    (regularNameBounds?.above ?? 0);

  // Truncate author name with ellipsis if it exceeds the allowed width
  if (maxNameWidth !== undefined && maxNameWidth <= 0) {
    ctx.font = prevFont;
    ctx.textBaseline = prevTextBaseline;
    return startY + sectionHeight;
  }
  let displayName = message.author;
  if (maxNameWidth !== undefined && maxNameWidth > 0) {
    ctx.font = nameFont;
    ctx.textBaseline = 'top';
    const nameWidth = ctx.measureText(displayName).width;
    if (nameWidth > maxNameWidth) {
      const ellipsis = '\u2026';
      const ellipsisWidth = ctx.measureText(ellipsis).width;
      // Guard: if the ellipsis character alone exceeds maxNameWidth
      // (extremely narrow container), skip rendering the name entirely.
      if (ellipsisWidth >= maxNameWidth) {
        ctx.font = prevFont;
        ctx.textBaseline = prevTextBaseline;
        return startY + sectionHeight;
      }
      // Binary search for optimal grapheme-cluster-safe truncation point.
      // Uses grapheme clusters (via existing splitGraphemeClusters) so that
      // surrogate pairs and ZWJ sequences in emoji author names are never
      // split mid-glyph by a raw String.slice().
      const graphemes = splitGraphemeClusters(displayName);
      let lo = 0;
      let hi = graphemes.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const testText = graphemes.slice(0, mid).join('') + ellipsis;
        const testWidth = ctx.measureText(testText).width;
        if (testWidth <= maxNameWidth) lo = mid + 1;
        else hi = mid;
      }
      displayName = graphemes.slice(0, Math.max(0, lo - 1)).join('') + ellipsis;
    }
  }

  renderSegment(
    ctx,
    displayName,
    nameX,
    nameY,
    color,
    authorFontSize,
    outlineWidthPx,
    outlineOpacity,
    textBitmapCache,
    getFontFn
  );

  ctx.font = prevFont;
  ctx.textBaseline = prevTextBaseline;

  return startY + sectionHeight;
}

// ── Regular message rendering (shared between main-thread and worker) ────────

// With no following piece there is no cursor to advance. A mixed-direction
// string can still split into multiple runs, even when its first letter is LTR.
function singleScrollingText(
  segments: readonly SharedContentSegment[],
  activeCard?: object
): string | undefined {
  const only = segments.length === 1 ? segments[0] : undefined;
  if (only?.type !== 'text' || !only.content) return undefined;
  const text = only.content;
  const saved = activeCard && regularLayouts.get(activeCard);
  if (saved?.mode === 'scroll' && saved.text === text) return saved.direct ? text : undefined;

  const direct = !textRequiresBidiResolution(text);
  if (activeCard) regularLayouts.set(activeCard, { mode: 'scroll', text, direct });
  return direct ? text : undefined;
}

/** Minimal message shape consumed by renderRegularMessage. */
export interface RegularMessageLike {
  id?: string;
  author?: string;
  authorPhotoUrl?: string;
  content: readonly SharedContentSegment[];
  text: string;
}

/** Font, outline, and display config derived from settings. */
export interface RegularMessageRenderConfig {
  showAuthor: boolean;
  fontSize: number;
  fontWeight: string;
  fontFamily: string;
  color: string;
  outlineWidthPx: number;
  outlineOpacity: number;
  backgroundColor: string;
  messageWidth: number;
  messageHeight: number;
  mode?: DanmakuMode;
}

/**
 * Render a regular text message at (x, y) with author section and content.
 *
 * Per-frame globalAlpha is set by the caller (opacity-batched outer loop).
 *
 * @param message      Message with author, content, text fields.
 * @param config       Font/outline/display settings derived from user config.
 * @param overrideText When provided (replace translation mode), renders this
 *                     text instead of the message content.
 */
export function renderRegularMessage(
  ctx: AnyCanvasContext,
  message: RegularMessageLike,
  x: number,
  y: number,
  config: RegularMessageRenderConfig,
  textBitmapCache: TextBitmapCache,
  emojiCache: ImageCacheLike,
  isValidEmoji: (img: unknown) => boolean,
  authorPhotoCache: ImageCacheLike,
  isValidAuthorPhoto: (photo: unknown) => boolean,
  getFontFn: (fontSize: number) => string,
  measureTextFn: (text: string, direction?: TextDirection) => number,
  overrideText?: string | null,
  letterSpacing = '0px',
  activeBidiPlans?: ActiveBidiRunPlanCache,
  activeCard?: object
): void {
  const {
    showAuthor,
    fontSize,
    fontWeight,
    fontFamily,
    color,
    outlineWidthPx,
    outlineOpacity,
    backgroundColor,
    messageWidth,
    messageHeight,
  } = config;
  renderRegularMessageBackground(ctx, x, y, messageWidth, messageHeight, backgroundColor);
  const fixedMode = config.mode === 'top' || config.mode === 'bottom';
  const single =
    fixedMode || overrideText ? undefined : singleScrollingText(message.content, activeCard);
  if (message.id && (fixedMode || overrideText || single || message.content.length === 0)) {
    activeBidiPlans?.delete(message.id);
  }
  if (fixedMode) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, messageWidth, messageHeight);
    ctx.clip();
  }
  const insets = getRegularCardInsets(
    fontSize,
    outlineWidthPx,
    showAuthor && !!message.author && !!message.authorPhotoUrl,
    hasRegularBackground(backgroundColor)
  );
  const textX = x + insets.horizontal;
  let textY = y + insets.vertical;

  if (showAuthor && message.author) {
    const authorFontSize = Math.round(fontSize * rendererLayout.authorFontScale);
    textY = drawAuthorSection(
      ctx,
      message,
      textX,
      textY,
      color,
      fixedMode
        ? Math.max(
            0,
            messageWidth - insets.horizontal * 2 - getAuthorPhotoSlotWidth(message.authorPhotoUrl)
          )
        : undefined,
      authorFontSize,
      fontWeight,
      fontFamily,
      outlineWidthPx,
      outlineOpacity,
      authorPhotoCache,
      isValidAuthorPhoto,
      textBitmapCache,
      getFontFn,
      getRegularContentBounds(
        { text: message.author, content: [] },
        getFontString(authorFontSize, fontWeight as FontWeight, fontFamily),
        authorFontSize,
        ctx,
        'draw'
      )
    );
    textY += spacing.xs;
  }

  const displayed = overrideText ? { text: overrideText, content: [] } : message;
  if (fixedMode) {
    renderWrappedContentSegments(
      ctx,
      overrideText
        ? [{ type: 'text', content: overrideText }]
        : message.content.length > 0
          ? message.content
          : [{ type: 'text', content: message.text }],
      textX,
      textY,
      Math.max(0, messageWidth - insets.horizontal * 2),
      3,
      color,
      fontSize,
      outlineWidthPx,
      outlineOpacity,
      textBitmapCache,
      emojiCache,
      getFontFn,
      measureTextFn,
      undefined,
      activeCard,
      fontFamily
    );
    ctx.restore();
    return;
  }
  const textAbove = getRegularContentBounds(
    displayed,
    getFontFn(fontSize),
    fontSize,
    ctx,
    'draw'
  ).above;
  textY += textAbove;

  const directText = overrideText || single || (message.content.length === 0 ? message.text : '');
  if (directText) {
    renderSegment(
      ctx,
      directText,
      textX,
      textY,
      color,
      fontSize,
      outlineWidthPx,
      outlineOpacity,
      textBitmapCache,
      getFontFn,
      letterSpacing,
      single ? 'ltr' : undefined
    );
  } else if (message.content.length > 0) {
    renderContentSegments(
      ctx,
      message.content,
      textX,
      textY,
      color,
      fontSize,
      outlineWidthPx,
      outlineOpacity,
      textBitmapCache,
      getFontFn,
      measureTextFn,
      emojiCache,
      isValidEmoji,
      letterSpacing,
      textAbove,
      activeBidiPlans,
      message.id
    );
  }
}

// ── Wrapped content segments (text + emoji) ────────────────────────────────

/**
 * Render ContentSegment[] with word-wrapping, respecting maxWidth and maxLines.
 *
 * Uses {@link buildWrappedLines} for line-breaking (SSOT shared with the
 * dimension estimator), then renders each line via renderSegment (text) or
 * emojiCache (emoji images).
 *
 * @returns The Y position after the last rendered line.
 */
export function renderWrappedContentSegments<
  TTextBitmapCache extends TextBitmapCache,
  TEmojiCache extends ImageCacheLike,
>(
  ctx: AnyCanvasContext,
  segments: readonly SharedContentSegment[],
  x: number,
  y: number,
  maxWidth: number,
  maxLines: number,
  color: string,
  fontSize: number,
  outlineWidthPx: number,
  outlineOpacity: number,
  textBitmapCache: TTextBitmapCache,
  emojiCache: TEmojiCache,
  getFontFn: (fontSize: number) => string,
  measureTextFn?: (text: string, direction?: TextDirection) => number,
  prepared?: PreparedWrappedContent,
  activeCard?: object,
  fontFamily?: string
): number {
  if (segments.length === 0) return y;

  const font = getFontFn(fontSize);
  ctx.save();
  ctx.font = font;
  const measureWrappedText =
    measureTextFn ??
    ((text: string, direction: TextDirection = 'ltr') => measureTextWidth(text, font, direction));
  const emojiSize = Math.round(fontSize * rendererLayout.emojiSize);
  const retain = activeCard && fontFamily && canRetainCardFont(fontFamily);
  const cached = retain && regularLayouts.get(activeCard);
  let layout = prepared;
  if (
    !layout &&
    cached &&
    cached.mode === 'fixed' &&
    cached.ctx === ctx &&
    cached.font === font &&
    cached.fontSize === fontSize &&
    cached.generation === getTextMeasurementGeneration() &&
    cached.width === maxWidth &&
    cached.maxLines === maxLines &&
    cached.outline === outlineWidthPx &&
    sameSegments(cached.segments, segments)
  ) {
    layout = cached.layout;
  }
  if (!layout) {
    layout = prepareWrappedContent(
      segments,
      maxWidth,
      maxLines,
      font,
      fontSize,
      measureWrappedText,
      ctx,
      outlineWidthPx,
      'draw'
    );
    if (retain && !layout.estimated && !hasPendingFontHeight(font)) {
      regularLayouts.set(activeCard, {
        mode: 'fixed',
        ctx,
        font,
        fontSize,
        generation: getTextMeasurementGeneration(),
        width: maxWidth,
        maxLines,
        outline: outlineWidthPx,
        layout,
        // Same-ID edits can mutate a segment or its nested emoji in place.
        segments: segments.map((part) =>
          part.emoji ? { ...part, emoji: { ...part.emoji } } : { ...part }
        ),
      });
    } else if (activeCard) releaseRegularLayout(activeCard);
  }
  const visibleLineCount = layout.lines.length;
  if (visibleLineCount === 0) {
    ctx.restore();
    return y;
  }
  ctx.beginPath();
  ctx.rect(x, y, Math.max(0, maxWidth), layout.height);
  ctx.clip();
  let cursorY = y;

  for (let li = 0; li < visibleLineCount; li++) {
    const visualPieces = layout.lines[li];
    if (!visualPieces) continue;
    let cursorX = x + layout.inkLeft;
    const emojiLineY = cursorY + Math.round((layout.lineHeight - emojiSize) / 2);
    const textY = cursorY + layout.above;

    for (const piece of visualPieces) {
      if (piece.type === 'text') {
        renderSegment(
          ctx,
          piece.text,
          cursorX,
          textY,
          color,
          fontSize,
          outlineWidthPx,
          outlineOpacity,
          textBitmapCache,
          getFontFn,
          '0px',
          piece.direction
        );
        cursorX += piece.width;
      } else {
        // Emoji — same rendering logic as renderContentSegments.
        // Dual type check: HTMLImageElement has naturalWidth, ImageBitmap has width.
        const emojiPiece = piece.value;
        const cached = emojiPiece.emojiUrl ? emojiCache.get(emojiPiece.emojiUrl) : undefined;
        const img =
          cached != null &&
          isCanvasImageSource(cached) &&
          (('naturalWidth' in cached && cached.naturalWidth > 0) ||
            ('width' in cached && (cached as { width: number }).width > 0))
            ? cached
            : null;
        let advanceWidth = emojiSize + spacing.xs;
        if (img) {
          ctx.drawImage(img, cursorX, emojiLineY, emojiSize, emojiSize);
        } else if (emojiPiece.emojiFallbackText) {
          renderSegment(
            ctx,
            emojiPiece.emojiFallbackText,
            cursorX,
            textY,
            color,
            fontSize,
            outlineWidthPx,
            outlineOpacity,
            textBitmapCache,
            getFontFn
          );
          advanceWidth = piece.width;
        } else if (emojiPiece.emojiAlt && !EMOJI_ALIAS_PATTERN.test(emojiPiece.emojiAlt)) {
          renderSegment(
            ctx,
            emojiPiece.emojiAlt,
            cursorX,
            textY,
            color,
            fontSize,
            outlineWidthPx,
            outlineOpacity,
            textBitmapCache,
            getFontFn
          );
          advanceWidth = piece.width;
        }
        cursorX += advanceWidth;
      }
    }

    cursorY += layout.lineHeight;
  }

  ctx.restore();
  return cursorY;
}
