// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { ChatMessage } from '@app-types';
import {
  type AnyCanvasContext,
  renderRegularMessage,
  renderWrappedContentSegments,
  renderSegment,
  type TextBitmapCache,
  warmTextBitmapCache,
} from '@renderer/canvas/shared';
import { LaneAllocator, type LanePlacement } from '@renderer/layout/lane-allocator';
import { releaseCardPlan, releaseCardPlans } from '@renderer/layout/paid-card-plan';
import { getRegularContentBounds } from '@renderer/layout/row-geometry';
import { estimateMessageDimensions } from '@renderer/shared';
import {
  clearTextMeasurementCaches,
  getFontString,
  measureTextTopBounds,
  measureTextHeight,
} from '@renderer/text-measure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

type CanvasWith2D = HTMLCanvasElement & { getContext(contextId: '2d'): CanvasRenderingContext2D };
function createCanvas(width: number, height: number): CanvasWith2D {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  if (!canvas.getContext('2d')) throw new Error('Chromium Canvas 2D is unavailable');
  return canvas as CanvasWith2D;
}

const message = (text: string): ChatMessage => ({
  text,
  content: [{ type: 'text', content: text }],
  kind: 'text',
  authorType: 'normal',
  timestamp: 0,
});
const fontSize = 32;
const family = 'sans-serif';
const dimensions = { width: 800, height: 1080 };
const noImages = { get: (): null => null };
const noBitmap: TextBitmapCache = { maxBytes: 0, get: () => undefined, set: () => false };

function estimate(text: string, outline: number, background = '#00000000') {
  return estimateMessageDimensions(
    message(text),
    fontSize,
    false,
    'bold',
    family,
    undefined,
    undefined,
    '0px',
    outline,
    undefined,
    undefined,
    background
  );
}
function allocator(gap: number, density: number, outline: number) {
  const result = new LaneAllocator({
    safeTop: 0,
    safeBottom: 0,
    fontSize,
    fontWeight: 'bold',
    fontFamily: family,
    laneSpacing: gap,
    outlineWidthPx: outline,
    headwayGapRatio: 0.08,
    exitPaddingPx: 100,
    scrollDurationMaxMs: 30000,
    laneDensityFactor: density,
  });
  result.reset(dimensions, 0);
  return result;
}
function paint(
  ctx: AnyCanvasContext,
  text: string,
  y: number,
  outline: number,
  background = '#00000000'
) {
  const measured = estimate(text, outline, background);
  renderRegularMessage(
    ctx,
    message(text),
    10,
    y,
    {
      showAuthor: false,
      fontSize,
      fontWeight: 'bold',
      fontFamily: family,
      color: '#ffffff',
      outlineWidthPx: outline,
      outlineOpacity: 1,
      backgroundColor: background,
      messageWidth: measured.width,
      messageHeight: measured.height,
    },
    noBitmap,
    noImages,
    () => false,
    noImages,
    () => false,
    (size) => getFontString(size, 'bold', family),
    () => 0
  );
  return measured;
}
function inkBounds(canvas: ReturnType<typeof createCanvas>): [number, number] {
  const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
  let top = canvas.height;
  let bottom = -1;
  for (let y = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      if (pixels[(y * canvas.width + x) * 4 + 3]) {
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
  }
  return [top, bottom];
}
function assertAdjacentPitch(
  height: number,
  gap: number,
  first: LanePlacement,
  second: LanePlacement
) {
  const pitch = second.laneY + second.verticalOffset - first.laneY - first.verticalOffset;
  expect(pitch).toBeCloseTo(height + gap, 6);
  return pitch;
}
beforeEach(() => clearTextMeasurementCaches());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearTextMeasurementCaches();
});

describe('complete ordinary row geometry', () => {
  it('fits the original 32px controlled text counterexample in one compact row', () => {
    vi.spyOn(CanvasRenderingContext2D.prototype, 'measureText').mockReturnValue({
      width: 150,
      actualBoundingBoxAscent: 0,
      actualBoundingBoxDescent: 32,
    } as TextMetrics);
    const measured = estimate('コメント', 0);
    const lanes = allocator(0, 1, 0);
    const placement = lanes.findPlacement(measured.height, dimensions, undefined, 0, 'top');
    expect(measured.height).toBe(34);
    expect(lanes.getLaneHeight()).toBe(34);
    expect(placement?.slotCount).toBe(1);
    const canvas = createCanvas(800, 200);
    const ctx = canvas.getContext('2d')!;
    const drawn = vi.spyOn(ctx, 'fillText');
    paint(ctx as unknown as AnyCanvasContext, 'コメント', placement?.laneY ?? -100, 0);
    expect(drawn).toHaveBeenCalledWith('コメント', 22, 1);
  });

  it.each([1, 0.75, 0.5])(
    'has nondecreasing actual adjacent pitch over every supported gap at density %s',
    (density) => {
      for (const outline of [0, 2, 6]) {
        let previousPitch = 0;
        for (let gap = 0; gap <= 20; gap++) {
          const text = '日本語のコメント';
          const measured = estimate(text, outline);
          const lanes = allocator(gap, density, outline);
          const first = lanes.findPlacement(measured.height, dimensions, undefined, 0, 'top');
          expect(first).not.toBeNull();
          if (!first) throw new Error('first row missing');
          lanes.commitPlacement(first, 0, 5000);
          const second = lanes.findPlacement(measured.height, dimensions, undefined, 0, 'top');
          if (!second) throw new Error('second row missing');
          const y1 = first.laneY + first.verticalOffset;
          const y2 = second.laneY + second.verticalOffset;
          assertAdjacentPitch(measured.height, gap, first, second);
          expect(y2 - y1).toBeGreaterThanOrEqual(previousPitch);
          expect(first.slotCount).toBe(density === 1 ? 1 : density === 0.75 ? 2 : 4);
          expect(first.verticalOffset).toBe(0);
          const canvas = createCanvas(800, 200);
          const ctx = canvas.getContext('2d')!;
          const drawn = vi.spyOn(ctx, 'fillText');
          paint(ctx as unknown as AnyCanvasContext, text, y1, outline);
          paint(ctx as unknown as AnyCanvasContext, text, y2, outline);
          const starts = drawn.mock.calls.map((call) => call[2]);
          expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBeCloseTo(y2 - y1, 6);
          previousPitch = y2 - y1;
        }
      }
    }
  );

  it('rejects an ignored gap in real adjacent allocation even when sparse observations increase', () => {
    const text = '日本語のコメント';
    const outline = 2;
    const measured = estimate(text, outline);
    const lanes = allocator(0, 1, outline);
    const baselineFirst = lanes.findPlacement(measured.height, dimensions, undefined, 0, 'top');
    if (!baselineFirst) throw new Error('baseline first row missing');
    lanes.commitPlacement(baselineFirst, 0, 5000);
    const baselineSecond = lanes.findPlacement(measured.height, dimensions, undefined, 0, 'top');
    if (!baselineSecond) throw new Error('baseline second row missing');
    const gap0AdjacentObservation = assertAdjacentPitch(
      measured.height,
      0,
      baselineFirst,
      baselineSecond
    );
    const update = lanes.updateFontMetrics.bind(lanes);
    // Negative control: forward the real settings update while dropping only its gap input.
    vi.spyOn(lanes, 'updateFontMetrics').mockImplementation((size, weight, font, _gap, width) =>
      update(size, weight, font, 0, width)
    );
    lanes.updateFontMetrics(fontSize, 'bold', family, 8, outline);
    lanes.reset(dimensions, 0);
    const placements: LanePlacement[] = [];
    const canvas = createCanvas(800, 200);
    const ctx = canvas.getContext('2d')!;
    const drawn = vi.spyOn(ctx, 'fillText');
    for (let row = 0; row < 3; row++) {
      const placement = lanes.findPlacement(measured.height, dimensions, undefined, 0, 'top');
      if (!placement) throw new Error('negative-control row missing');
      expect(placement.slotCount).toBe(1);
      expect(placement.verticalOffset).toBe(0);
      placements.push(placement);
      lanes.commitPlacement(placement, 0, 5000);
      paint(
        ctx as unknown as AnyCanvasContext,
        text,
        placement.laneY + placement.verticalOffset,
        outline
      );
    }
    const [first, second, third] = placements;
    if (!first || !second || !third) throw new Error('negative-control placements missing');
    const actualPitch = assertAdjacentPitch(measured.height, 0, first, second);
    const [firstDraw, secondDraw] = drawn.mock.calls;
    if (!firstDraw || !secondDraw) throw new Error('negative-control draws missing');
    expect(secondDraw[2] - firstDraw[2]).toBeCloseTo(actualPitch, 6);
    const gap8SparseObservation = third.laneY - first.laneY;
    expect(gap8SparseObservation).toBeGreaterThan(gap0AdjacentObservation);
    // A larger two-step sample cannot make the exact adjacent contract accept an ignored 8px.
    expect(() => assertAdjacentPitch(measured.height, 8, first, second)).toThrow();
  });

  it.each([
    '日本語のコメント',
    '한국어 댓글',
    'Latin gj Á',
    'a\u0301\u0308\u030d\u0302\u0304\u0305',
    '👩🏽‍🚀',
  ])('contains actual %s ink and outlines', (text) => {
    for (const outline of [0, 2, 6]) {
      const canvas = createCanvas(800, 200);
      const y = 20;
      const measured = paint(
        canvas.getContext('2d')! as unknown as AnyCanvasContext,
        text,
        y,
        outline
      );
      const [top, bottom] = inkBounds(canvas);
      expect(bottom).toBeGreaterThan(top);
      expect(top).toBeGreaterThanOrEqual(y);
      expect(bottom).toBeLessThan(y + measured.height);
    }
  });

  it('keeps visible card padding and measures tall emoji/author content separately', () => {
    const plain = estimate('コメント', 0);
    expect(estimate('コメント', 0, '#00000040').height).toBeGreaterThan(plain.height);
    const withPhoto = {
      ...message('コメント'),
      author: '漢字 이름 Á',
      authorPhotoUrl: 'https://yt3.ggpht.com/test',
    };
    const authored = estimateMessageDimensions(withPhoto, 32, true, 'bold', family);
    expect(authored.height).toBeGreaterThan(plain.height);
    expect(
      allocator(0, 1, 0).findPlacement(authored.height, dimensions)?.slotCount
    ).toBeGreaterThan(1);
  });

  it('keeps a ready emoji inside a row with tall combining text', () => {
    const canvas = createCanvas(800, 250);
    const emoji = createCanvas(40, 40);
    emoji.getContext('2d')!.fillRect(0, 0, 40, 40);
    const text = 'a\u0301\u0308\u030d\u0302\u0304\u0305';
    const mixed: ChatMessage = {
      ...message(text),
      content: [
        { type: 'text', content: text },
        {
          type: 'emoji',
          emoji: { url: 'https://yt3.ggpht.com/emoji', alt: '🙂', fallbackText: '🙂' },
        },
      ],
    };
    const measured = estimateMessageDimensions(mixed, 32, false, 'bold', family);
    const ctx = canvas.getContext('2d')!;
    const imageDraw = vi.spyOn(ctx, 'drawImage');
    const emojiCache = { get: () => emoji as unknown as CanvasImageSource };
    renderRegularMessage(
      ctx as unknown as AnyCanvasContext,
      mixed,
      10,
      20,
      {
        showAuthor: false,
        fontSize: 32,
        fontWeight: 'bold',
        fontFamily: family,
        color: '#ffffff',
        outlineWidthPx: 0,
        outlineOpacity: 0,
        backgroundColor: '#00000000',
        messageWidth: measured.width,
        messageHeight: measured.height,
      },
      noBitmap,
      emojiCache,
      () => true,
      noImages,
      () => false,
      (size) => getFontString(size, 'bold', family),
      (text) => ctx.measureText(text).width
    );
    const emojiDraw = imageDraw.mock.calls.find(([source]) => source === emoji);
    expect(emojiDraw).toBeDefined();
    expect(emojiDraw?.[3]).toBeGreaterThan(0);
    expect(emojiDraw?.[4]).toBeGreaterThan(0);
    const [top, bottom] = inkBounds(canvas);
    expect(top).toBeGreaterThanOrEqual(20);
    expect(bottom).toBeLessThan(20 + measured.height);
  });

  it.each(
    [14, 50].flatMap((size) => [false, true].map((missingMetrics) => ({ size, missingMetrics })))
  )(
    'estimates, reserves and draws $size px with fallback family and missing metrics=$missingMetrics',
    ({ size, missingMetrics }) => {
      if (missingMetrics) {
        const original = CanvasRenderingContext2D.prototype.measureText;
        vi.spyOn(CanvasRenderingContext2D.prototype, 'measureText').mockImplementation(function (
          this: CanvasRenderingContext2D,
          text: string
        ) {
          const measured = original.call(this, text);
          return {
            ...measured,
            width: measured.width,
            actualBoundingBoxAscent: Number.NaN,
            actualBoundingBoxDescent: Number.NaN,
          };
        });
      }
      const content = message('日本語 한글 Latin gj');
      const fallbackFamily = 'MissingAcceptanceFont, sans-serif';
      const measured = estimateMessageDimensions(
        content,
        size,
        false,
        'bold',
        fallbackFamily,
        undefined,
        undefined,
        '0px',
        8
      );
      const lanes = new LaneAllocator({
        safeTop: 0,
        safeBottom: 0,
        fontSize: size,
        fontWeight: 'bold',
        fontFamily: fallbackFamily,
        laneSpacing: 0,
        outlineWidthPx: 8,
        headwayGapRatio: 0.08,
        exitPaddingPx: 100,
        scrollDurationMaxMs: 30000,
        laneDensityFactor: 1,
      });
      lanes.reset(dimensions, 0);
      const placement = lanes.findPlacement(measured.height, dimensions, undefined, 0, 'top');
      if (!placement) throw new Error('boundary font placement missing');
      const canvas = createCanvas(800, 250);
      renderRegularMessage(
        canvas.getContext('2d')! as unknown as AnyCanvasContext,
        content,
        10,
        placement.laneY + placement.verticalOffset,
        {
          showAuthor: false,
          fontSize: size,
          fontWeight: 'bold',
          fontFamily: fallbackFamily,
          color: '#ffffff',
          outlineWidthPx: 8,
          outlineOpacity: 1,
          backgroundColor: '#00000000',
          messageWidth: measured.width,
          messageHeight: measured.height,
        },
        noBitmap,
        noImages,
        () => false,
        noImages,
        () => false,
        (value) => getFontString(value, 'bold', fallbackFamily),
        () => 0
      );
      const [top, bottom] = inkBounds(canvas);
      expect(top).toBeGreaterThanOrEqual(placement.laneY + placement.verticalOffset);
      expect(bottom).toBeLessThan(placement.laneY + placement.verticalOffset + measured.height);
    }
  );

  it('caches actual top-origin measurements and restores caller Canvas state', () => {
    const ctx = createCanvas(100, 100).getContext('2d')!;
    ctx.font = '12px serif';
    ctx.textBaseline = 'alphabetic';
    const measure = vi.spyOn(ctx, 'measureText');
    const first = measureTextTopBounds(
      'bold 32px sans-serif',
      32,
      'a\u0301\u0308\u030d',
      ctx as unknown as AnyCanvasContext
    );
    expect(first.above + first.below).toBeGreaterThan(0);
    expect(
      measureTextTopBounds(
        'bold 32px sans-serif',
        32,
        'a\u0301\u0308\u030d',
        ctx as unknown as AnyCanvasContext
      )
    ).toEqual(first);
    expect(measure).toHaveBeenCalledOnce();
    expect(ctx.font).toBe('12px serif');
    expect(ctx.textBaseline).toBe('alphabetic');
  });

  it('uses a finite safe fallback when actual text metrics are absent', () => {
    const ctx = createCanvas(100, 100).getContext('2d')!;
    vi.spyOn(ctx, 'measureText').mockReturnValue({
      width: 100,
      actualBoundingBoxAscent: Number.NaN,
      actualBoundingBoxDescent: Number.NaN,
    } as TextMetrics);
    expect(
      measureTextTopBounds(
        'bold 32px sans-serif',
        32,
        'fallback',
        ctx as unknown as AnyCanvasContext
      )
    ).toEqual({ above: 0, below: 45, estimated: true });
  });

  it.each(['main', 'worker'] as const)(
    'retries estimated %s row bounds during preparation and reuses them for drawing',
    (renderer) => {
      const ctx =
        renderer === 'main'
          ? createCanvas(100, 100).getContext('2d')!
          : new OffscreenCanvas(100, 100).getContext('2d')!;
      const chat = message('recover ink');
      const font = 'bold 32px sans-serif';
      let canMeasureInk = false;
      const measure = vi.spyOn(ctx, 'measureText').mockImplementation(
        (text) =>
          ({
            actualBoundingBoxAscent: text === chat.text ? (canMeasureInk ? 8 : Number.NaN) : 0,
            actualBoundingBoxDescent: text === chat.text && canMeasureInk ? 24 : 18,
          }) as TextMetrics
      );

      const estimated = getRegularContentBounds(chat, font, 32, ctx);
      expect(estimated).toEqual({ above: 0, height: 45 });
      expect(getRegularContentBounds(chat, font, 32, ctx, 'draw')).toBe(estimated);
      expect(measure).toHaveBeenCalledTimes(2);

      canMeasureInk = true;
      const measured = getRegularContentBounds(chat, font, 32, ctx);
      expect(measured).toEqual({ above: 8, height: 32 });
      expect(getRegularContentBounds(chat, font, 32, ctx)).toBe(measured);
      expect(getRegularContentBounds(chat, font, 32, ctx, 'draw')).toBe(measured);
      expect(measure).toHaveBeenCalledTimes(3);
    }
  );

  it('keeps cached outlined combining-mark pixels identical to direct drawing', () => {
    const bitmaps = new Map<string, CanvasImageSource>();
    const cache: TextBitmapCache = {
      get: (key) => bitmaps.get(key),
      set: (key, value) => {
        bitmaps.set(key, value);
        return true;
      },
    };
    const text = 'a\u0301\u0308\u030d\u0302\u0304\u0305';
    const cached = createCanvas(400, 200);
    const direct = createCanvas(400, 200);
    for (const [canvas, storage] of [
      [cached, cache],
      [direct, noBitmap],
    ] as const) {
      renderSegment(
        canvas.getContext('2d')! as unknown as AnyCanvasContext,
        text,
        20,
        40,
        '#ffffff',
        32,
        2,
        1,
        storage,
        (size) => getFontString(size, 'bold', family)
      );
    }
    expect(inkBounds(cached)).toEqual(inkBounds(direct));
    expect(cached.getContext('2d')!.getImageData(0, 0, 400, 200).data).toEqual(
      direct.getContext('2d')!.getImageData(0, 0, 400, 200).data
    );
  });

  it('draws combining marks directly until valid ink metrics can seed the bitmap cache', () => {
    const canvas = createCanvas(400, 200);
    const ctx = canvas.getContext('2d')!;
    const text = 'a\u0301\u0308\u030d\u0302\u0304\u0305';
    const bitmaps = new Map<string, CanvasImageSource>();
    const cache: TextBitmapCache = {
      get: (key) => bitmaps.get(key),
      set: (key, value) => {
        bitmaps.set(key, value);
        return true;
      },
    };
    const measureText = ctx.measureText.bind(ctx);
    let canMeasureInk = false;
    const measure = vi
      .spyOn(ctx, 'measureText')
      .mockImplementation((value) =>
        canMeasureInk
          ? measureText(value)
          : ({ width: 20, actualBoundingBoxAscent: Number.NaN } as TextMetrics)
      );
    const draw = () =>
      renderSegment(ctx, text, 20, 40, '#ffffff', 32, 2, 1, cache, (size) =>
        getFontString(size, 'bold', family)
      );

    draw();
    expect(bitmaps.size).toBe(0);
    const directPixels = ctx.getImageData(0, 0, 400, 200).data;
    draw();
    expect(measure).toHaveBeenCalledOnce();
    expect(bitmaps.size).toBe(0);

    canMeasureInk = true;
    warmTextBitmapCache(text, 32, 'bold', family, '#ffffff', 2, 1, cache, ctx);
    expect(bitmaps.size).toBe(1);
    ctx.clearRect(0, 0, 400, 200);
    draw();
    expect(measure).toHaveBeenCalledTimes(2);
    expect(ctx.getImageData(0, 0, 400, 200).data).toEqual(directPixels);
  });
});

describe('fixed ordinary draw layout', () => {
  it.each(['ink', 'height'] as const)(
    'refreshes a provisional %s after a successful layout probe',
    (failed) => {
      const ctx = createCanvas(220, 180).getContext('2d')!;
      const owner = {};
      const font = getFontString(24, 'bold', family);
      const word = 'Recovered';
      let ready = false;
      const measure = vi
        .spyOn(CanvasRenderingContext2D.prototype, 'measureText')
        .mockImplementation(
          (text) =>
            ({
              width: 90,
              actualBoundingBoxLeft: 0,
              actualBoundingBoxRight: 90,
              actualBoundingBoxAscent:
                !ready && text === (failed === 'height' ? 'Mg' : word)
                  ? NaN
                  : text === 'Mg'
                    ? 21
                    : 3,
              actualBoundingBoxDescent: text === 'Mg' ? (failed === 'height' ? 30 : 1) : 15,
            }) as TextMetrics
        );
      const draw = (active?: object) =>
        renderWrappedContentSegments(
          ctx,
          [{ type: 'text', content: word }],
          0,
          0,
          200,
          3,
          'black',
          24,
          0,
          0,
          noBitmap,
          noImages,
          () => font,
          () => 90,
          undefined,
          active,
          family
        );
      const initial = draw(owner);
      ready = true;
      if (failed === 'ink')
        expect(measureTextTopBounds(font, 24, word, ctx)).toEqual({ above: 3, below: 15 });
      else expect(measureTextHeight(font, 24)).toBe(51);
      const fresh = draw();
      expect(measure).toHaveBeenCalled();
      expect(initial).not.toBe(fresh);
      expect(draw(owner)).toBe(fresh);
    }
  );

  it.each(['top', 'bottom'] as const)(
    'reuses %s rows only for matching active content and metrics',
    (mode) => {
      const owner = {};
      const content = [
        { type: 'text' as const, content: 'Hello مرحبا 한글 abc 👩‍💻' },
        { type: 'emoji' as const, emoji: { url: 'ready', alt: '🙂', fallbackText: '미소' } },
      ];
      const msg = { id: 'same', text: 'fallback', content };
      const config = {
        mode,
        showAuthor: false,
        fontSize: 22,
        fontWeight: 'bold',
        fontFamily: family,
        color: '#000000',
        outlineWidthPx: 0,
        outlineOpacity: 0,
        backgroundColor: '#00000000',
        messageWidth: 160,
        messageHeight: 170,
      };
      const emoji = createCanvas(16, 16);
      emoji.getContext('2d')!.fillRect(0, 0, 16, 16);
      let ready = false;
      const images = { get: (url: string) => (ready && url === 'ready' ? emoji : null) };
      let ctx: AnyCanvasContext = createCanvas(200, 180).getContext('2d')!;
      let override: string | undefined;
      const getFont = (size: number) => getFontString(size, 'bold', config.fontFamily);
      const measure = vi.fn((text: string) => ctx.measureText(text).width);
      const draw = (active?: object) => {
        ctx.clearRect(0, 0, 200, 180);
        renderRegularMessage(
          ctx,
          msg,
          0,
          0,
          config,
          noBitmap,
          images,
          Boolean,
          noImages,
          Boolean,
          getFont,
          measure,
          override,
          undefined,
          undefined,
          active
        );
        return new Uint8Array(ctx.getImageData(0, 0, 200, 180).data.buffer).toHex();
      };
      const compare = () => {
        measure.mockClear();
        const first = draw(owner);
        expect(measure).toHaveBeenCalled();
        measure.mockClear();
        expect(draw(owner)).toBe(first);
        expect(measure).not.toHaveBeenCalled();
        expect(draw()).toBe(first);
        return first;
      };
      const original = compare();
      ready = true;
      measure.mockClear();
      const loaded = draw(owner);
      expect(measure).not.toHaveBeenCalled();
      expect(loaded).not.toBe(original);
      expect(draw()).toBe(loaded);
      content[1]!.emoji!.url = 'replaced';
      expect(compare()).toBe(original);
      content[0]!.content = '第二 테스트';
      expect(compare()).not.toBe(original);
      override = '새 번역 123';
      compare();
      override = 'updated translation';
      compare();
      override = undefined;
      compare();
      config.messageWidth = 128;
      compare();
      config.outlineWidthPx = 2;
      compare();
      config.fontSize = 18;
      compare();
      clearTextMeasurementCaches();
      compare();
      ctx = new OffscreenCanvas(200, 180).getContext('2d')!;
      compare();
      releaseCardPlan(owner);
      compare();
      releaseCardPlans([owner]);
      compare();
    }
  );
});
