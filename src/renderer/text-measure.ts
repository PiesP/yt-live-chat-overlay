// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * Shared Canvas-based text measurement for dimension estimation.
 *
 * Uses a single hidden canvas context so callers can measure text without
 * DOM reflow or creating their own context.
 *
 * Width measurement reserves the larger of the visual ink bounds and advance
 * width so adjacent mixed-content segments cannot overlap either glyph ink or
 * the next typographic origin. Height uses `actualBoundingBoxAscent + Descent`
 * for the tightest fit around rendered glyphs.
 */

import type { FontWeight } from '@app-types';
import { DEFAULT_FONT_FAMILY } from '@util/design-tokens';

// A document or Worker can register a new face after the first draw without changing
// the CSS family string or the renderer's settings generation. Keep those draws live.
export function canRetainCardFont(fontFamily: string): boolean {
  const faces =
    typeof document === 'undefined'
      ? (globalThis as { fonts?: FontFaceSet }).fonts
      : document.fonts;
  if (!faces?.size) return true;
  if (fontFamily !== DEFAULT_FONT_FAMILY) return false;
  // The default begins with system-ui. Only its named -apple-system fallback
  // could resolve to a registered face. An escaped CSS spelling is ambiguous.
  for (const face of faces) {
    const family = face.family.trim().toLowerCase();
    if (family.includes('\\') || family.replace(/^["']|["']$/g, '') === '-apple-system') {
      return false;
    }
  }
  return true;
}

let measureCtx: CanvasRenderingContext2D | null | false = null;

/** Callback invoked with wall-clock milliseconds each time measureTextWidth() performs a real measurement (not a cache hit). */
let textMeasureCallback: ((ms: number) => void) | null = null;

/**
 * Register a callback to receive text-measurement timing data.
 * The disposer clears only this registration, even if another renderer
 * registered the same callback afterward.
 */
export function registerTextMeasureCallback(cb: (ms: number) => void): () => void {
  const registration = (ms: number): void => cb(ms);
  textMeasureCallback = registration;
  return () => {
    if (textMeasureCallback === registration) textMeasureCallback = null;
  };
}

/** Two-level LRU cache for measureTextWidth. Outer key: font, inner key: direction + text. */
const widthCache = new Map<string, Map<string, number>>();
let totalCacheEntries = 0;
const WIDTH_CACHE_MAX = 1000;
/** How many entries to evict at once from the oldest font group (10% of cap). */
const WIDTH_CACHE_EVICT_BATCH = Math.floor(WIDTH_CACHE_MAX * 0.1);

/**
 * Cache for font heights measured against "Mg". Null marks unavailable
 * metrics that drawing may skip probing until the next layout.
 *
 * The Worker measures "Mg" directly on its OffscreenCanvas context.
 */
const fontMetricsCache = new Map<string, number | null>();

// A later layout probe can replace a failed height without a settings reset.
// Workers without a document use the stable fallback and have no failed entry.
export function hasPendingFontHeight(font: string): boolean {
  return fontMetricsCache.get(font) === null;
}

export interface TextTopBounds {
  /** Ink above the Canvas `top` origin (e.g. stacked combining marks). */
  above: number;
  /** Ink below the Canvas `top` origin, including its typographic leading. */
  below: number;
  /** Height uses a font-size estimate because ink metrics were unavailable. */
  estimated?: true;
}

export type TextMeasurementUse = 'layout' | 'draw';

type TextMeasureContext = Pick<
  CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  'font' | 'textBaseline' | 'measureText'
>;

const topBoundsCache = new Map<string, TextTopBounds | null>();
let measurementGeneration = 0;
export function getTextMeasurementGeneration(): number {
  return measurementGeneration;
}
/** Ordinary row envelope; actual content may exceed it and reserve more slots. */
export const REGULAR_FONT_SAMPLE = 'Mg国한Ágj';
// Missing glyph metrics need a conservative CJK/fallback-font envelope.
const REGULAR_HEIGHT_FALLBACK_FACTOR = 1.4;

function estimateTextTopBounds(fontSize: number): TextTopBounds {
  return { above: 0, below: Math.ceil(fontSize * REGULAR_HEIGHT_FALLBACK_FACTOR), estimated: true };
}

/** Cached preparation-time measurement in the same coordinate system as drawing. */
export function measureTextTopBounds(
  font: string,
  fontSize: number,
  text = REGULAR_FONT_SAMPLE,
  context?: TextMeasureContext,
  use: TextMeasurementUse = 'layout'
): TextTopBounds {
  const key = `${font}\u0000${text}`;
  const cached = topBoundsCache.get(key);
  if (cached) return cached;
  // Bypass a failed probe while painting. Layout can try again and replace it
  // with real metrics, including when a different Canvas context is available.
  if (cached === null && use === 'draw') return estimateTextTopBounds(fontSize);
  const ctx = context ?? getCtx();
  if (!ctx) return estimateTextTopBounds(fontSize);
  const previousFont = ctx.font;
  const previousBaseline = ctx.textBaseline;
  ctx.font = font;
  ctx.textBaseline = 'top';
  let metrics: TextMetrics;
  try {
    metrics = ctx.measureText(text);
  } finally {
    ctx.font = previousFont;
    ctx.textBaseline = previousBaseline;
  }
  const valid =
    Number.isFinite(metrics.actualBoundingBoxAscent) &&
    Number.isFinite(metrics.actualBoundingBoxDescent);
  const bounds = valid
    ? {
        above: Math.max(0, Math.ceil(metrics.actualBoundingBoxAscent)),
        below: Math.max(0, Math.ceil(metrics.actualBoundingBoxDescent)),
      }
    : null;
  if (cached === undefined && topBoundsCache.size >= WIDTH_CACHE_MAX) {
    const oldest = topBoundsCache.keys().next().value;
    if (oldest !== undefined) topBoundsCache.delete(oldest);
  }
  topBoundsCache.set(key, bounds);
  return bounds ?? estimateTextTopBounds(fontSize);
}

/**
 * Compute the bounding-box width from a TextMetrics object.
 *
 * Both renderers measure from a left-aligned origin. A negative left
 * distance places the first ink inside the advance, as in a run starting
 * with a space. Only ink extending past the origin adds a left overhang.
 *
 * Shared between main-thread (text-measure.ts) and worker (worker/renderer.ts)
 * to ensure consistent measurement across both contexts.
 */
export function measureBoundingBoxWidth(
  m: Pick<TextMetrics, 'actualBoundingBoxLeft' | 'actualBoundingBoxRight' | 'width'>
): number {
  const { actualBoundingBoxLeft: left, actualBoundingBoxRight: right } = m;
  const bbWidth =
    Number.isFinite(left) && Number.isFinite(right) ? Math.max(0, left) + Math.max(0, right) : 0;
  const advanceWidth = Number.isFinite(m.width) ? Math.max(0, m.width) : 0;
  return Math.ceil(Math.max(bbWidth, advanceWidth));
}

/** Character-width estimate multiplier for CSP-restricted environments (no canvas). */
const CSP_WIDTH_FACTOR = 0.6;
/** Line-height fallback factor when font bounding-box metrics are unavailable. */
const HEIGHT_FALLBACK_FACTOR = 1.1;

function getCtx(): CanvasRenderingContext2D | null {
  if (measureCtx === false) return null;
  if (!measureCtx) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 0;
      canvas.height = 0;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        measureCtx = false;
        return null;
      }
      measureCtx = ctx;
    } catch {
      measureCtx = false;
      return null;
    }
  }
  return measureCtx;
}

/**
 * Clear the text measurement caches.
 * Call when settings change (font, fontSize) to avoid stale entries.
 */
export function clearTextMeasurementCaches(): void {
  measurementGeneration++;
  widthCache.clear();
  spaceWidthCache.clear();
  totalCacheEntries = 0;
  fontMetricsCache.clear();
  topBoundsCache.clear();
}

/**
 * Measure the full bounding-box width of a text string.
 *
 * Reserves both glyph overshoot (common with italic and CJK fonts) and the
 * typographic advance needed before an adjacent segment starts.
 *
 * Results are cached in an LRU cache (max 1000 entries) for performance
 * in hot paths like the Canvas2D render loop.
 */
/** Width of the space character ' ' for each font and Canvas direction (cached). */
const spaceWidthCache = new Map<string, number>();

export function measureTextWidth(
  text: string,
  font: string,
  direction: CanvasDirection = 'ltr'
): number {
  const directionalTextKey = `${direction}\u0000${text}`;
  const directionalFontKey = `${font}\u0000${direction}`;
  // Fast path for space character (called frequently in wrapLine/buildWrappedLines)
  if (text === ' ') {
    const cached = spaceWidthCache.get(directionalFontKey);
    if (cached !== undefined) return cached;
  }
  // Two-level lookup: outer key = font, inner key = direction + text
  const fontCache = widthCache.get(font);
  if (fontCache) {
    const cached = fontCache.get(directionalTextKey);
    if (cached !== undefined) return cached;
  }

  const ctx = getCtx();
  if (!ctx) {
    // CSP-restricted environment — fall back to character-count estimate
    const match = font.match(/(\d+)px/);
    const capture = match?.[1];
    const fontSize = capture ? Number.parseInt(capture, 10) : 16;
    return Math.ceil(text.length * fontSize * CSP_WIDTH_FACTOR);
  }
  ctx.font = font;
  const previousDirection = ctx.direction;
  const previousTextAlign = ctx.textAlign;
  ctx.direction = direction;
  ctx.textAlign = 'left';
  const t0 = textMeasureCallback ? performance.now() : 0;
  let m: TextMetrics;
  try {
    m = ctx.measureText(text);
  } finally {
    ctx.direction = previousDirection;
    ctx.textAlign = previousTextAlign;
  }
  if (textMeasureCallback) {
    textMeasureCallback(performance.now() - t0);
  }
  const width = measureBoundingBoxWidth(m);

  // LRU eviction: when total entries exceeds the limit, evict the oldest
  // entries from the oldest font group (partial eviction — 10% at a time
  // instead of dropping entire font groups, which caused cascade misses).
  while (totalCacheEntries >= WIDTH_CACHE_MAX) {
    const oldestFont = widthCache.keys().next().value;
    if (oldestFont === undefined) break;
    const entries = widthCache.get(oldestFont);
    if (!entries || entries.size === 0) {
      widthCache.delete(oldestFont);
      continue;
    }
    // Evict up to EVICT_BATCH entries from this font group
    let evicted = 0;
    for (const key of entries.keys()) {
      entries.delete(key);
      totalCacheEntries--;
      evicted++;
      if (evicted >= WIDTH_CACHE_EVICT_BATCH && entries.size > 0) break;
    }
    // If the font group is now empty, remove it from the outer map
    if (entries.size === 0) widthCache.delete(oldestFont);
  }

  // Populate space-width cache for this font (avoids repeated measureText calls)
  if (text === ' ') {
    spaceWidthCache.set(directionalFontKey, width);
    return width;
  }

  // Insert into two-level cache
  let innerCache = widthCache.get(font);
  if (!innerCache) {
    innerCache = new Map<string, number>();
    widthCache.set(font, innerCache);
  }
  innerCache.set(directionalTextKey, width);
  totalCacheEntries++;

  return width;
}

/**
 * Measure the full bounding-box height of the font's rendered glyphs.
 *
 * Uses the cached font metrics (ascent + descent) measured against "Mg".
 * Falls back to a fontSize-based estimate when the bounding-box API is
 * unavailable (very old browsers).
 */
export function measureTextHeight(
  font: string,
  fontSize: number,
  use: TextMeasurementUse = 'layout'
): number {
  const cached = fontMetricsCache.get(font);
  if (typeof cached === 'number') return cached;
  if (cached !== null || use === 'layout') {
    const ctx = getCtx();
    if (ctx) {
      ctx.font = font;
      const metrics = ctx.measureText('Mg');
      const ascent = metrics.actualBoundingBoxAscent ?? metrics.fontBoundingBoxAscent;
      const descent = metrics.actualBoundingBoxDescent ?? metrics.fontBoundingBoxDescent;
      const height = Math.ceil(ascent) + Math.ceil(descent);
      if (ascent > 0 && descent > 0 && Number.isFinite(height)) {
        fontMetricsCache.set(font, height);
        return height;
      }
      fontMetricsCache.set(font, null);
    }
  }
  return Math.ceil(fontSize * HEIGHT_FALLBACK_FACTOR);
}

/**
 * Build a CSS font shorthand string for Canvas2D rendering.
 *
 * Normalizes the weight token: `'bold'` stays as the keyword `'bold'`,
 * everything else (including `'normal'`) maps to the numeric `'400'`.
 * Both are valid CSS `font-weight` values and produce identical rendering.
 *
 * @param sizePx     - Font size in pixels.
 * @param weight     - Font weight token (`'bold'` or `'normal'`).
 * @param fontFamily - CSS font-family stack (defaults to `DEFAULT_FONT_FAMILY`).
 */
export function getFontString(
  sizePx: number,
  weight: FontWeight = 'bold',
  fontFamily: string = DEFAULT_FONT_FAMILY
): string {
  return `${weight === 'bold' ? 'bold' : '400'} ${sizePx}px ${fontFamily}`;
}
