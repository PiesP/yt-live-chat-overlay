// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * Tests for Canvas 2D rendering functions in canvas/shared.ts.
 *
 * Uses controlled Canvas operations alongside real Chromium pixel checks.
 */

import { ActiveBidiRunPlanCache } from '@renderer/canvas/bidi-layout';
import {
  type AnyCanvasContext,
  type RegularMessageLike,
  buildWrappedLines,
  drawRoundRect,
  renderRegularMessage,
  renderRegularMessageBackground,
  renderSegment,
  strokeTextOutline,
  type TextBitmapCache,
  warmTextBitmapCache,
} from '@renderer/canvas/shared';
import { estimateMessageDimensions } from '@renderer/shared';
import { measureTextWidth } from '@renderer/text-measure';
import { rendererLayout, spacing } from '@util/design-tokens';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

type CanvasWith2D = HTMLCanvasElement & { getContext(contextId: '2d'): CanvasRenderingContext2D };
function createCanvas(width: number, height: number): CanvasWith2D {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  if (!canvas.getContext('2d')) throw new Error('Chromium Canvas 2D is unavailable');
  return canvas as CanvasWith2D;
}

// ═══════════════════════════════════════════════════════════════════
// Mock Canvas context (mirrors test/setup.ts pattern)
// ═══════════════════════════════════════════════════════════════════

interface MockContextState {
  fillStyle: string;
  strokeStyle: string;
  font: string;
  textBaseline: string;
  direction: CanvasDirection;
  textAlign: CanvasTextAlign;
  globalAlpha: number;
  lineWidth: number;
  ops: string[];
  measuredTexts: string[];
  filledTexts: string[];
  strokedTexts: string[];
  textDraws: Array<{
    method: 'fill' | 'stroke';
    text: string;
    direction: CanvasDirection;
    textAlign: CanvasTextAlign;
  }>;
  roundRectCalled: boolean;
  beginPathCalled: boolean;
  closePathCalled: boolean;
  moveToCalled: boolean;
  lineToCalled: boolean;
  arcToCalled: boolean;
}

function createMockContext(
  measureTextImpl?: (text: string, state: MockContextState) => TextMetrics
): { ctx: AnyCanvasContext; state: MockContextState } {
  const state: MockContextState = {
    fillStyle: '#000',
    strokeStyle: '#000',
    font: '10px sans-serif',
    textBaseline: 'alphabetic',
    direction: 'inherit',
    textAlign: 'start',
    globalAlpha: 1,
    lineWidth: 1,
    ops: [],
    measuredTexts: [],
    filledTexts: [],
    strokedTexts: [],
    textDraws: [],
    roundRectCalled: false,
    beginPathCalled: false,
    closePathCalled: false,
    moveToCalled: false,
    lineToCalled: false,
    arcToCalled: false,
  };
  const savedTextStates: Array<{
    direction: CanvasDirection;
    textAlign: CanvasTextAlign;
  }> = [];

  const ctx = {
    get fillStyle() {
      return state.fillStyle;
    },
    set fillStyle(v: string | CanvasGradient | CanvasPattern) {
      state.fillStyle = String(v);
      state.ops.push('fillStyle');
    },
    get strokeStyle() {
      return state.strokeStyle;
    },
    set strokeStyle(v: string | CanvasGradient | CanvasPattern) {
      state.strokeStyle = String(v);
      state.ops.push('strokeStyle');
    },
    get font() {
      return state.font;
    },
    set font(v: string) {
      state.font = v;
      state.ops.push('font');
    },
    get textBaseline() {
      return state.textBaseline;
    },
    set textBaseline(v: string) {
      state.textBaseline = v;
      state.ops.push('textBaseline');
    },
    get direction() {
      return state.direction;
    },
    set direction(v: CanvasDirection) {
      state.direction = v;
      state.ops.push('direction');
    },
    get textAlign() {
      return state.textAlign;
    },
    set textAlign(v: CanvasTextAlign) {
      state.textAlign = v;
      state.ops.push('textAlign');
    },
    get globalAlpha() {
      return state.globalAlpha;
    },
    set globalAlpha(v: number) {
      state.globalAlpha = v;
      state.ops.push('globalAlpha');
    },
    get lineWidth() {
      return state.lineWidth;
    },
    set lineWidth(v: number) {
      state.lineWidth = v;
      state.ops.push('lineWidth');
    },

    measureText: vi.fn((text: string) => {
      state.measuredTexts.push(text);
      if (measureTextImpl) return measureTextImpl(text, state);
      const fontSize = parseFloat(state.font) || 10;
      const width = text.length * fontSize * 0.6;
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 0,
        actualBoundingBoxDescent: fontSize,
      } as TextMetrics;
    }),

    fillText: vi.fn((text: string, _x, _y, _maxWidth?) => {
      state.filledTexts.push(text);
      state.textDraws.push({
        method: 'fill',
        text,
        direction: state.direction,
        textAlign: state.textAlign,
      });
      state.ops.push('fillText');
    }),
    strokeText: vi.fn((text: string, _x, _y, _maxWidth?) => {
      state.strokedTexts.push(text);
      state.textDraws.push({
        method: 'stroke',
        text,
        direction: state.direction,
        textAlign: state.textAlign,
      });
      state.ops.push('strokeText');
    }),
    drawImage: vi.fn(() => {
      state.ops.push('drawImage');
    }),
    getTransform: vi.fn(() => ({ a: 1 })),
    roundRect: vi.fn(() => {
      state.roundRectCalled = true;
      state.ops.push('roundRect');
    }),
    beginPath: vi.fn(() => {
      state.beginPathCalled = true;
      state.ops.push('beginPath');
    }),
    closePath: vi.fn(() => {
      state.closePathCalled = true;
      state.ops.push('closePath');
    }),
    moveTo: vi.fn((_x, _y) => {
      state.moveToCalled = true;
      state.ops.push('moveTo');
    }),
    lineTo: vi.fn((_x, _y) => {
      state.lineToCalled = true;
      state.ops.push('lineTo');
    }),
    arcTo: vi.fn((_x1, _y1, _x2, _y2, _r) => {
      state.arcToCalled = true;
      state.ops.push('arcTo');
    }),
    save: vi.fn(() => {
      savedTextStates.push({ direction: state.direction, textAlign: state.textAlign });
      state.ops.push('save');
    }),
    restore: vi.fn(() => {
      const saved = savedTextStates.pop();
      if (saved) {
        state.direction = saved.direction;
        state.textAlign = saved.textAlign;
      }
      state.ops.push('restore');
    }),
    fill: vi.fn(() => {
      state.ops.push('fill');
    }),
    stroke: vi.fn(() => {
      state.ops.push('stroke');
    }),
  } as unknown as AnyCanvasContext;

  return { ctx, state };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function findCanvasInkBounds(canvas: HTMLCanvasElement): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let index = 3; index < pixels.length; index += 4) {
    if (pixels[index]! === 0) continue;
    const pixelIndex = Math.floor((index - 3) / 4);
    const x = pixelIndex % canvas.width;
    const y = Math.floor(pixelIndex / canvas.width);
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return { minX, maxX, minY, maxY };
}

describe('renderSegment bidirectional text', () => {
  it.each([
    ['مرحبا بكم — RTL + English 123', 'rtl'],
    ['… — 123 مرحبا بكم', 'rtl'],
    ['English مرحبا 123', 'ltr'],
  ] as const)(
    'passes %s to Canvas in logical order with %s base direction',
    (logicalText, direction) => {
      const { ctx, state } = createMockContext();

      renderSegment(
        ctx,
        logicalText,
        10,
        20,
        '#ffffff',
        32,
        0,
        0,
        { get: () => undefined, set: vi.fn() },
        () => 'bold 32px sans-serif'
      );

      expect(ctx.fillText).toHaveBeenCalledWith(logicalText, 10, 20);
      expect(state.textDraws).toContainEqual({
        method: 'fill',
        text: logicalText,
        direction,
        textAlign: 'left',
      });
      expect(ctx.direction).toBe('inherit');
      expect(ctx.textAlign).toBe('start');
    }
  );
});

// ═══════════════════════════════════════════════════════════════════
// renderSegment bitmap cache
// ═══════════════════════════════════════════════════════════════════

describe('renderSegment bitmap cache', () => {
  it('keeps the cached bitmap ink aligned with the requested text origin', () => {
    const font = 'bold 32px sans-serif';
    const text = '한글 경계';
    const originX = 80;
    const originY = 20;
    const cachedCanvas = createCanvas(320, 100);
    const cachedContext = cachedCanvas.getContext('2d')!;
    const bitmaps = new Map<string, CanvasImageSource>();

    renderSegment(
      cachedContext as unknown as AnyCanvasContext,
      text,
      originX,
      originY,
      '#ffffff',
      32,
      2,
      0.7,
      {
        get: (key) => bitmaps.get(key),
        set: (key, value) => {
          bitmaps.set(key, value);
        },
      },
      () => font
    );

    const directCanvas = createCanvas(320, 100);
    const directContext = directCanvas.getContext('2d')!;
    directContext.font = font;
    directContext.textBaseline = 'top';
    directContext.textAlign = 'left';
    directContext.lineWidth = 1.7;
    directContext.lineJoin = 'round';
    directContext.lineCap = 'round';
    directContext.strokeStyle = 'rgba(0, 0, 0, 0.7)';
    directContext.fillStyle = '#ffffff';
    directContext.strokeText(text, originX, originY);
    directContext.fillText(text, originX, originY);

    expect(bitmaps.size).toBe(1);
    expect(findCanvasInkBounds(cachedCanvas)).toEqual(findCanvasInkBounds(directCanvas));
  });

  it('caches logical RTL text with direction-scoped native Canvas state', () => {
    const { ctx } = createMockContext();
    const instances: MockOffscreenCanvas[] = [];

    class MockOffscreenCanvas {
      readonly context = {
        direction: 'inherit' as CanvasDirection,
        textAlign: 'start' as CanvasTextAlign,
        scale: vi.fn(),
        strokeText: vi.fn(),
        fillText: vi.fn(),
      };

      constructor(
        readonly width: number,
        readonly height: number
      ) {
        instances.push(this);
      }

      getContext(): OffscreenCanvasRenderingContext2D {
        return this.context as unknown as OffscreenCanvasRenderingContext2D;
      }
    }

    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
    const bitmaps = new Map<string, CanvasImageSource>();
    const cache: TextBitmapCache = {
      get: (key) => bitmaps.get(key),
      set: (key, value) => {
        bitmaps.set(key, value);
      },
    };
    const logicalText = 'مرحبا — English 123';

    renderSegment(
      ctx,
      logicalText,
      10,
      20,
      '#ffffff',
      32,
      2,
      0.7,
      cache,
      () => 'bold 32px sans-serif'
    );
    renderSegment(
      ctx,
      logicalText,
      30,
      40,
      '#ffffff',
      32,
      2,
      0.7,
      cache,
      () => 'bold 32px sans-serif'
    );

    expect(instances).toHaveLength(1);
    expect(instances[0]?.context.direction).toBe('rtl');
    expect(instances[0]?.context.textAlign).toBe('left');
    expect(instances[0]?.context.strokeText).toHaveBeenCalledWith(logicalText, 2, 2);
    expect(instances[0]?.context.fillText).toHaveBeenCalledWith(logicalText, 2, 2);
    expect([...bitmaps.keys()]).toEqual([expect.stringContaining(`|rtl|${logicalText}|`)]);
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
    expect(ctx.direction).toBe('inherit');
    expect(ctx.textAlign).toBe('start');
  });

  it('keeps normal and far-tier letter spacing in separate bitmap entries', () => {
    const { ctx } = createMockContext();

    class MockOffscreenCanvas {
      readonly context = {
        scale: vi.fn(),
        strokeText: vi.fn(),
        fillText: vi.fn(),
      };

      constructor(
        readonly width: number,
        readonly height: number
      ) {}

      getContext(): OffscreenCanvasRenderingContext2D {
        return this.context as unknown as OffscreenCanvasRenderingContext2D;
      }
    }

    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
    const bitmaps = new Map<string, CanvasImageSource>();
    const cache: TextBitmapCache = {
      get: (key) => bitmaps.get(key),
      set: (key, value) => {
        bitmaps.set(key, value);
      },
    };
    const getFont = (): string => 'bold 32px sans-serif';

    renderSegment(ctx, 'HELLO', 0, 0, '#ffffff', 32, 2, 0.7, cache, getFont, '0px');
    renderSegment(ctx, 'HELLO', 0, 0, '#ffffff', 32, 2, 0.7, cache, getFont, '1px');

    expect(bitmaps.size).toBe(2);
    expect([...bitmaps.keys()].some((key) => key.endsWith('|0px'))).toBe(true);
    expect([...bitmaps.keys()].some((key) => key.endsWith('|1px'))).toBe(true);

    const [normalBitmap, farBitmap] = [...bitmaps.values()] as unknown as [
      MockOffscreenCanvas,
      MockOffscreenCanvas,
    ];
    expect(farBitmap.width - normalBitmap.width).toBe(4);
  });

  it('measures Latin text with the same top baseline used to draw the bitmap', () => {
    const measuredBaselines: string[] = [];
    const { ctx } = createMockContext((_text, state) => {
      measuredBaselines.push(state.textBaseline);
      return {
        width: 80,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: 80,
        actualBoundingBoxAscent: state.textBaseline === 'top' ? -2 : 18,
        actualBoundingBoxDescent: state.textBaseline === 'top' ? 22 : 0,
      } as TextMetrics;
    });

    class MockOffscreenCanvas {
      readonly context = {
        scale: vi.fn(),
        strokeText: vi.fn(),
        fillText: vi.fn(),
      };

      constructor(
        readonly width: number,
        readonly height: number
      ) {}

      getContext(): OffscreenCanvasRenderingContext2D {
        return this.context as unknown as OffscreenCanvasRenderingContext2D;
      }
    }

    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
    const bitmaps = new Map<string, CanvasImageSource>();
    const cache: TextBitmapCache = {
      get: (key) => bitmaps.get(key),
      set: (key, value) => {
        bitmaps.set(key, value);
      },
    };

    renderSegment(ctx, 'HELLO', 0, 0, '#ffffff', 32, 2, 0.7, cache, () => 'bold 32px sans-serif');

    expect(measuredBaselines).toEqual(['top']);
    const bitmap = [...bitmaps.values()][0] as unknown as MockOffscreenCanvas;
    expect(bitmap.height).toBe(26);
    expect((bitmap.context as { textBaseline?: string }).textBaseline).toBe('top');
  });

  it('prewarms the same direction-scoped logical text keys used by rendering', () => {
    const { ctx } = createMockContext();

    class MockOffscreenCanvas {
      readonly context = {
        direction: 'inherit' as CanvasDirection,
        textAlign: 'start' as CanvasTextAlign,
        scale: vi.fn(),
        strokeText: vi.fn(),
        fillText: vi.fn(),
      };

      constructor(
        readonly width: number,
        readonly height: number
      ) {}

      getContext(): OffscreenCanvasRenderingContext2D {
        return this.context as unknown as OffscreenCanvasRenderingContext2D;
      }
    }

    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
    const bitmaps = new Map<string, CanvasImageSource>();
    const cache: TextBitmapCache = {
      get: (key) => bitmaps.get(key),
      set: (key, value) => {
        bitmaps.set(key, value);
      },
    };
    const segments = [
      { type: 'text' as const, content: 'مرحبا Hello ' },
      { type: 'emoji' as const, emojiUrl: 'emoji://loaded' },
      { type: 'text' as const, content: ' World' },
    ];

    warmTextBitmapCache(segments, 32, 'bold', 'sans-serif', '#ffffff', 2, 0.7, cache, ctx);
    const warmedKeys = [...bitmaps.keys()];

    expect(warmedKeys).toEqual([
      expect.stringContaining('|ltr|Hello |'),
      expect.stringContaining('|ltr| World|'),
      expect.stringContaining('|rtl|مرحبا |'),
    ]);
    expect(warmedKeys.every((key) => !key.includes('ابحرم'))).toBe(true);
  });

  it('reuses DPR-specific bitmaps when the shared cache moves from 1x to 2x and back', () => {
    const createdBitmaps: OffscreenCanvas[] = [];
    const bitmaps = new Map<string, CanvasImageSource>();
    const cache: TextBitmapCache = {
      get: (key) => bitmaps.get(key),
      set: (key, value) => {
        bitmaps.set(key, value);
        if (value instanceof OffscreenCanvas) createdBitmaps.push(value);
      },
    };
    const font = 'bold 32px sans-serif';
    const text = 'HELLO';
    const cacheSizes: number[] = [];

    for (const [index, dpr] of [1, 2, 1].entries()) {
      const cachedCanvas = createCanvas(320 * dpr, 120 * dpr);
      const cachedContext = cachedCanvas.getContext('2d')!;
      cachedContext.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (index === 0) {
        warmTextBitmapCache(
          text,
          32,
          'bold',
          'sans-serif',
          '#ffffff',
          2,
          0.7,
          cache,
          cachedContext as unknown as AnyCanvasContext
        );
      }
      const readScale = vi.spyOn(cachedContext, 'getTransform');
      renderSegment(
        cachedContext as unknown as AnyCanvasContext,
        text,
        80,
        20,
        '#ffffff',
        32,
        2,
        0.7,
        cache,
        () => font
      );
      expect(readScale).toHaveBeenCalledTimes(1);
      readScale.mockRestore();
      cacheSizes.push(bitmaps.size);

      const directCanvas = createCanvas(320 * dpr, 120 * dpr);
      const directContext = directCanvas.getContext('2d')!;
      directContext.setTransform(dpr, 0, 0, dpr, 0, 0);
      directContext.font = font;
      directContext.textBaseline = 'top';
      directContext.textAlign = 'left';
      directContext.lineWidth = 1.7;
      directContext.lineJoin = 'round';
      directContext.lineCap = 'round';
      directContext.strokeStyle = 'rgba(0, 0, 0, 0.7)';
      directContext.fillStyle = '#ffffff';
      directContext.strokeText(text, 80, 20);
      directContext.fillText(text, 80, 20);

      expect(findCanvasInkBounds(cachedCanvas)).toEqual(findCanvasInkBounds(directCanvas));
    }

    expect(cacheSizes).toEqual([1, 2, 2]);
    expect(createdBitmaps).toHaveLength(2);
    expect(createdBitmaps[1]?.width).toBe((createdBitmaps[0]?.width ?? 0) * 2);
    expect(createdBitmaps[1]?.height).toBeGreaterThan(createdBitmaps[0]?.height ?? 0);
  });

  it('normalizes non-finite and non-positive Canvas scale values to 1x', () => {
    const { ctx } = createMockContext();
    let rawDpr = Number.NaN;
    (ctx.getTransform as ReturnType<typeof vi.fn>).mockImplementation(() => ({ a: rawDpr }));
    const instances: MockOffscreenCanvas[] = [];

    class MockOffscreenCanvas {
      readonly context = {
        scale: vi.fn(),
        strokeText: vi.fn(),
        fillText: vi.fn(),
      };

      constructor(
        readonly width: number,
        readonly height: number
      ) {
        instances.push(this);
      }

      getContext(): OffscreenCanvasRenderingContext2D {
        return this.context as unknown as OffscreenCanvasRenderingContext2D;
      }
    }

    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
    const bitmaps = new Map<string, CanvasImageSource>();
    const cache: TextBitmapCache = {
      get: (key) => bitmaps.get(key),
      set: (key, value) => {
        bitmaps.set(key, value);
      },
    };
    const render = (): void =>
      renderSegment(
        ctx,
        'HELLO',
        10,
        20,
        '#ffffff',
        32,
        2,
        0.7,
        cache,
        () => 'bold 32px sans-serif'
      );

    for (rawDpr of [Number.NaN, 0, -2, 1]) render();

    expect(instances).toHaveLength(1);
    expect(bitmaps.size).toBe(1);
    expect([...bitmaps.keys()][0]).toContain('|dpr:1|');
    expect(instances[0]?.context.scale).toHaveBeenCalledWith(1, 1);
    expect(ctx.drawImage).toHaveBeenCalledTimes(4);
  });
});

// ═══════════════════════════════════════════════════════════════════
// renderRegularMessage mixed content layout
// ═══════════════════════════════════════════════════════════════════

describe('renderRegularMessage mixed content layout', () => {
  const config = {
    showAuthor: false,
    fontSize: 32,
    fontWeight: 'bold',
    fontFamily: 'system-ui',
    color: '#ffffff',
    outlineWidthPx: 0,
    outlineOpacity: 0,
    backgroundColor: '#00000000',
    messageWidth: 600,
    messageHeight: 40,
  };
  const startX = 10;
  const contentX = startX + rendererLayout.paddingH;
  const textBitmaps = new Map<string, CanvasImageSource>();
  const textBitmapCache: TextBitmapCache = {
    get: (key) => textBitmaps.get(key),
    set: (key, value) => {
      textBitmaps.set(key, value);
    },
  };
  const noAuthorPhotos = new Map<string, CanvasImageSource>();

  it.each(['scroll', 'reverse'] as const)(
    'draws one ordinary %s run without measuring a following position',
    (mode) => {
      const ctx = createCanvas(640, 96).getContext('2d')!;
      const fill = vi.spyOn(ctx, 'fillText');
      const measure = vi.fn((text: string) => ctx.measureText(text).width);
      const plans = new ActiveBidiRunPlanCache();
      const owner = {};
      const segment = { type: 'text' as const, content: 'English ends in עברית' };
      const message = { id: 'same', text: 'unused', content: [segment] };
      const draw = (override?: string) => {
        fill.mockClear();
        measure.mockClear();
        renderRegularMessage(
          ctx,
          message,
          startX,
          10,
          { ...config, mode },
          textBitmapCache,
          new Map(),
          () => false,
          noAuthorPhotos,
          () => false,
          () => 'bold 32px system-ui',
          measure,
          override,
          '1px',
          plans,
          owner
        );
        return fill.mock.calls.map(([text]) => text);
      };

      expect(draw()).toHaveLength(2);
      expect(plans.getUsage().entries).toBe(1);
      for (const text of ['안녕하세요 日本語', '한글 👨‍👩‍👧', '123 ٤٥٦', ' ']) {
        segment.content = text;
        expect(draw()).toEqual([text]);
        expect(measure).not.toHaveBeenCalled();
        expect(draw()).toEqual([text]);
        expect(measure).not.toHaveBeenCalled();
        expect(plans.getUsage().entries).toBe(0);
      }
      segment.content = 'A \u2067אב\u2069';
      expect(draw('replacement')).toEqual(['replacement']);
      expect(draw().join('')).not.toMatch(/[\u2067\u2069]/u);
      expect(plans.getUsage().entries).toBe(1);
      segment.content = '';
      expect(draw()).toEqual([]);
      expect(plans.getUsage().entries).toBe(0);
      message.content = [];
      expect(draw()).toEqual(['unused']);
      fill.mockRestore();
    }
  );

  it.each(['0px', '1px'])('reserves painted runs in one mixed text segment at %s', (gap) => {
    const text = 'A ١٢ أ '.repeat(6) + 'A';
    const message = {
      kind: 'text' as const,
      authorType: 'normal' as const,
      timestamp: 0,
      text,
      content: [{ type: 'text' as const, content: text }],
    };
    const font = 'bold 32px system-ui';
    const { width } = estimateMessageDimensions(
      message,
      32,
      false,
      'bold',
      'system-ui',
      undefined,
      false,
      gap
    );
    const canvas = createCanvas(width * 2, 100);
    const ctx = canvas.getContext('2d')!;
    renderRegularMessage(
      ctx,
      message,
      0,
      0,
      { ...config, messageWidth: width },
      textBitmapCache,
      new Map(),
      () => false,
      noAuthorPhotos,
      () => false,
      () => font,
      (value, direction) => measureTextWidth(value, font, direction),
      undefined,
      gap
    );
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let right = -1;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i]) right = Math.max(right, Math.floor(i / 4) % canvas.width);
    }
    expect(right).toBeGreaterThan(width / 2);
    expect(right).toBeLessThan(width);
  });

  it('matches uncached pixels with live font, emoji readiness and same-ID edits', () => {
    const activePlans = new ActiveBidiRunPlanCache();
    const image = createCanvas(24, 24);
    const imageCtx = image.getContext('2d')!;
    imageCtx.fillStyle = '#e32b76';
    imageCtx.fillRect(0, 0, 24, 24);
    const images = new Map<string, CanvasImageSource>();
    const message: RegularMessageLike = {
      id: 'same',
      text: 'مرحبا Hello 🙂 world بكم',
      content: [
        { type: 'text', content: 'مرحبا Hello ' },
        { type: 'emoji', emojiUrl: 'emoji://owned', emojiFallbackText: ':)' },
        { type: 'text', content: ' world بكم' },
      ],
    };

    function draw(fontSize: number, letterSpacing: string, plans?: ActiveBidiRunPlanCache) {
      const canvas = createCanvas(600, 70);
      const ctx = canvas.getContext('2d')!;
      const measureContext = createCanvas(1, 1).getContext('2d')!;
      const font = `bold ${fontSize}px system-ui`;
      measureContext.font = font;
      renderRegularMessage(
        ctx,
        message,
        startX,
        10,
        { ...config, fontSize },
        textBitmapCache,
        images,
        (candidate) => candidate === image,
        noAuthorPhotos,
        () => false,
        () => font,
        (text, direction) => {
          measureContext.direction = direction ?? 'ltr';
          return measureContext.measureText(text).width;
        },
        undefined,
        letterSpacing,
        plans
      );
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    }

    const shown = draw(32, '0px', activePlans);
    expect(shown).toEqual(draw(32, '0px'));
    const retained = activePlans.getUsage();
    expect(retained.entries).toBe(1);

    images.set('emoji://owned', image);
    const updated = draw(40, '1px', activePlans);
    expect(updated).toEqual(draw(40, '1px'));
    expect(updated).not.toEqual(shown);
    expect(activePlans.getUsage()).toEqual(retained);

    message.content = [
      { type: 'text', content: 'שלום ' },
      { type: 'emoji', emojiUrl: 'emoji://owned' },
      { type: 'text', content: ' edited' },
    ];
    const edited = draw(32, '0px', activePlans);
    expect(edited).toEqual(draw(32, '0px'));
    expect(edited).not.toEqual(shown);
  });

  it('places a loaded emoji after the rendered letter-spaced text extent', () => {
    const { ctx } = createMockContext();
    const image = {} as CanvasImageSource;
    const emojiCache = new Map<string, CanvasImageSource>([['emoji://loaded', image]]);
    const text = 'MIXED CONTENT';
    const fallbackText = 'very wide accessibility fallback';
    const measuredTextWidth = 130;

    renderRegularMessage(
      ctx,
      {
        text: `${text}🙂NEXT`,
        content: [
          { type: 'text', content: text },
          {
            type: 'emoji',
            emojiUrl: 'emoji://loaded',
            emojiAlt: ':loaded:',
            emojiFallbackText: fallbackText,
          },
          { type: 'text', content: 'NEXT' },
        ],
      },
      startX,
      20,
      config,
      textBitmapCache,
      emojiCache,
      (candidate) => candidate === image,
      noAuthorPhotos,
      () => false,
      () => 'bold 32px system-ui',
      (value) => (value === fallbackText ? 300 : measuredTextWidth),
      undefined,
      '1px'
    );

    const drawImage = ctx.drawImage as ReturnType<typeof vi.fn>;
    const emojiX = drawImage.mock.calls[0]?.[1] as number | undefined;
    expect(emojiX).toBe(contentX + measuredTextWidth + 12);
    const fillText = ctx.fillText as ReturnType<typeof vi.fn>;
    const nextCall = fillText.mock.calls.find(([value]) => value === 'NEXT');
    const emojiSize = Math.round(config.fontSize * rendererLayout.emojiSize);
    expect(nextCall?.[1]).toBe(emojiX! + emojiSize + spacing.xs);
  });

  it('reserves the measured width of a missing emoji fallback before following text', () => {
    const { ctx } = createMockContext();
    const fallbackText = '웃는 얼굴';
    const fallbackWidth = 140;

    renderRegularMessage(
      ctx,
      {
        text: `${fallbackText}NEXT`,
        content: [
          {
            type: 'emoji',
            emojiUrl: 'emoji://missing',
            emojiAlt: ':smile:',
            emojiFallbackText: fallbackText,
          },
          { type: 'text', content: 'NEXT' },
        ],
      },
      startX,
      20,
      config,
      textBitmapCache,
      new Map(),
      () => false,
      noAuthorPhotos,
      () => false,
      () => 'bold 32px system-ui',
      (text) => (text === fallbackText ? fallbackWidth : 40)
    );

    const fillText = ctx.fillText as ReturnType<typeof vi.fn>;
    const nextCall = fillText.mock.calls.find(([text]) => text === 'NEXT');
    expect(nextCall?.[1]).toBe(contentX + fallbackWidth + spacing.xs);
  });

  it('keeps alias-only missing emoji invisible while preserving one emoji slot', () => {
    const { ctx } = createMockContext();

    renderRegularMessage(
      ctx,
      {
        text: '\u200BNEXT',
        content: [
          { type: 'emoji', emojiUrl: 'emoji://missing', emojiAlt: ':custom:' },
          { type: 'text', content: 'NEXT' },
        ],
      },
      startX,
      20,
      config,
      textBitmapCache,
      new Map(),
      () => false,
      noAuthorPhotos,
      () => false,
      () => 'bold 32px system-ui',
      () => 40
    );

    const fillText = ctx.fillText as ReturnType<typeof vi.fn>;
    expect(fillText.mock.calls.some(([text]) => text === ':custom:')).toBe(false);
    const nextCall = fillText.mock.calls.find(([text]) => text === 'NEXT');
    const emojiSize = Math.round(config.fontSize * rendererLayout.emojiSize);
    expect(nextCall?.[1]).toBe(contentX + emojiSize + spacing.xs);
  });

  it('advances loaded adjacent emoji by distinct fixed slots', () => {
    const { ctx } = createMockContext();
    const first = {} as CanvasImageSource;
    const second = {} as CanvasImageSource;
    const emojiCache = new Map<string, CanvasImageSource>([
      ['emoji://first', first],
      ['emoji://second', second],
    ]);

    renderRegularMessage(
      ctx,
      {
        text: '🙂🙂',
        content: [
          { type: 'emoji', emojiUrl: 'emoji://first', emojiAlt: ':first:' },
          { type: 'emoji', emojiUrl: 'emoji://second', emojiAlt: ':second:' },
        ],
      },
      startX,
      20,
      config,
      textBitmapCache,
      emojiCache,
      (candidate) => candidate === first || candidate === second,
      noAuthorPhotos,
      () => false,
      () => 'bold 32px system-ui',
      () => 0
    );

    const drawImage = ctx.drawImage as ReturnType<typeof vi.fn>;
    const firstX = drawImage.mock.calls[0]?.[1] as number | undefined;
    const secondX = drawImage.mock.calls[1]?.[1] as number | undefined;
    const emojiSize = Math.round(config.fontSize * rendererLayout.emojiSize);
    expect(secondX! - firstX!).toBe(emojiSize + spacing.xs);
  });

  it('keeps an embedded LTR text-object-text run ordered inside an RTL paragraph', () => {
    const { ctx } = createMockContext();
    const image = {} as CanvasImageSource;
    const emojiCache = new Map<string, CanvasImageSource>([['emoji://loaded', image]]);

    renderRegularMessage(
      ctx,
      {
        text: 'مرحبا Hello 🙂 World',
        content: [
          { type: 'text', content: 'مرحبا Hello ' },
          { type: 'emoji', emojiUrl: 'emoji://loaded', emojiAlt: ':loaded:' },
          { type: 'text', content: ' World' },
        ],
      },
      startX,
      20,
      config,
      textBitmapCache,
      emojiCache,
      (candidate) => candidate === image,
      noAuthorPhotos,
      () => false,
      () => 'bold 32px system-ui',
      (text) => text.length * 10
    );

    const fillText = ctx.fillText as ReturnType<typeof vi.fn>;
    const drawImage = ctx.drawImage as ReturnType<typeof vi.fn>;
    expect(fillText.mock.calls.map(([text]) => text)).toEqual(['Hello ', ' World', 'مرحبا ']);
    expect(fillText.mock.invocationCallOrder[0]).toBeLessThan(
      drawImage.mock.invocationCallOrder[0]!
    );
    expect(drawImage.mock.invocationCallOrder[0]).toBeLessThan(
      fillText.mock.invocationCallOrder[1]!
    );
    expect(fillText.mock.calls.map(([, x]) => x)).toEqual(
      [...fillText.mock.calls.map(([, x]) => x)].sort((a, b) => a - b)
    );
  });

  it('places an inline emoji between two Arabic runs in resolved visual order', () => {
    const { ctx } = createMockContext();
    const image = {} as CanvasImageSource;
    const emojiCache = new Map<string, CanvasImageSource>([['emoji://loaded', image]]);

    renderRegularMessage(
      ctx,
      {
        text: 'مرحبا 🙂 بكم',
        content: [
          { type: 'text', content: 'مرحبا ' },
          { type: 'emoji', emojiUrl: 'emoji://loaded', emojiAlt: ':loaded:' },
          { type: 'text', content: ' بكم' },
        ],
      },
      startX,
      20,
      config,
      textBitmapCache,
      emojiCache,
      (candidate) => candidate === image,
      noAuthorPhotos,
      () => false,
      () => 'bold 32px system-ui',
      (text) => text.length * 10
    );

    const fillText = ctx.fillText as ReturnType<typeof vi.fn>;
    const drawImage = ctx.drawImage as ReturnType<typeof vi.fn>;
    expect(fillText.mock.calls.map(([text]) => text)).toEqual([' بكم', 'مرحبا ']);
    expect(fillText.mock.invocationCallOrder[0]).toBeLessThan(
      drawImage.mock.invocationCallOrder[0]!
    );
    expect(drawImage.mock.invocationCallOrder[0]).toBeLessThan(
      fillText.mock.invocationCallOrder[1]!
    );
  });

  it('measures a scrolling emoji fallback only when it paints across image readiness changes', () => {
    const activePlans = new ActiveBidiRunPlanCache();
    const image = {} as CanvasImageSource;
    const emojiUrl = 'emoji://changing';
    const fallbackText = 'ابتسامة';
    const leadingRun = ' بكم';
    const trailingRun = 'مرحبا ';
    const message: RegularMessageLike = {
      id: 'emoji-readiness',
      text: `${trailingRun}${fallbackText}${leadingRun}`,
      content: [
        { type: 'text', content: trailingRun },
        { type: 'emoji', emojiUrl, emojiFallbackText: fallbackText },
        { type: 'text', content: leadingRun },
      ],
    };

    function draw(cachedImage?: CanvasImageSource) {
      const { ctx } = createMockContext();
      const measureText = vi.fn((text: string) => text.length * 10);
      const getImage = vi.fn(() => cachedImage);
      renderRegularMessage(
        ctx,
        message,
        startX,
        20,
        config,
        textBitmapCache,
        { get: getImage },
        (candidate) => candidate === image,
        noAuthorPhotos,
        () => false,
        () => 'bold 32px system-ui',
        measureText,
        undefined,
        '1px',
        activePlans
      );
      expect(getImage.mock.calls).toEqual([[emojiUrl]]);
      return {
        fallbackMeasurements: measureText.mock.calls.filter(([text]) => text === fallbackText),
        textPositions: (ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map(([text, x]) => [
          text,
          x,
        ]),
        imagePositions: (ctx.drawImage as ReturnType<typeof vi.fn>).mock.calls.map(
          ([source, x]) => [source, x]
        ),
      };
    }

    const emojiX = contentX + leadingRun.length * 11 - 1;
    const fallbackWidth = fallbackText.length * 11 - 1;
    const emojiSize = Math.round(config.fontSize * rendererLayout.emojiSize);
    const missingFrame = {
      fallbackMeasurements: [[fallbackText, 'rtl']],
      textPositions: [
        [leadingRun, contentX],
        [fallbackText, emojiX],
        [trailingRun, emojiX + fallbackWidth + spacing.xs],
      ],
      imagePositions: [],
    };
    expect(draw()).toEqual(missingFrame);
    const retained = activePlans.getUsage();
    expect(retained.entries).toBe(1);

    expect(draw(image)).toEqual({
      fallbackMeasurements: [],
      textPositions: [
        [leadingRun, contentX],
        [trailingRun, emojiX + emojiSize + spacing.xs],
      ],
      imagePositions: [[image, emojiX]],
    });
    // A cached image can lose readiness without being evicted.
    expect(draw({} as CanvasImageSource)).toEqual(missingFrame);
    expect(draw()).toEqual(missingFrame);
    expect(activePlans.getUsage()).toEqual(retained);
  });

  it('keeps a missing custom emoji fallback atomic in resolved RTL order', () => {
    const { ctx } = createMockContext();

    renderRegularMessage(
      ctx,
      {
        text: 'مرحبا Hello smile World',
        content: [
          { type: 'text', content: 'مرحبا Hello ' },
          {
            type: 'emoji',
            emojiUrl: 'emoji://missing',
            emojiAlt: ':smile:',
            emojiFallbackText: 'smile',
          },
          { type: 'text', content: ' World' },
        ],
      },
      startX,
      20,
      config,
      textBitmapCache,
      new Map(),
      () => false,
      noAuthorPhotos,
      () => false,
      () => 'bold 32px system-ui',
      (text) => text.length * 10
    );

    expect((ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map(([text]) => text)).toEqual([
      'Hello ',
      'smile',
      ' World',
      'مرحبا ',
    ]);
  });

  it('keeps author and body positions stable while the author photo loads', () => {
    const authorConfig = { ...config, showAuthor: true, fontSize: 16, messageHeight: 60 };
    const message = {
      author: 'Author',
      authorPhotoUrl: 'photo://author',
      text: 'Body',
      content: [{ type: 'text' as const, content: 'Body' }],
    };
    const readyPhoto = {} as CanvasImageSource;

    const renderWithPhotoCache = (
      photoCache: Map<string, CanvasImageSource>,
      isValidPhoto: (photo: unknown) => boolean
    ): Array<unknown[]> => {
      const { ctx } = createMockContext();
      renderRegularMessage(
        ctx,
        message,
        startX,
        20,
        authorConfig,
        textBitmapCache,
        new Map(),
        () => false,
        photoCache,
        isValidPhoto,
        () => 'bold 16px system-ui',
        (text) => text.length * 10
      );
      return (ctx.fillText as ReturnType<typeof vi.fn>).mock.calls;
    };

    const loadingCalls = renderWithPhotoCache(new Map(), () => false);
    const readyCalls = renderWithPhotoCache(
      new Map([['photo://author', readyPhoto]]),
      (photo) => photo === readyPhoto
    );
    const loadingAuthor = loadingCalls.find(([text]) => text === 'Author');
    const readyAuthor = readyCalls.find(([text]) => text === 'Author');
    const loadingBody = loadingCalls.find(([text]) => text === 'Body');

    expect(loadingAuthor?.[1]).toBe(readyAuthor?.[1]);
    expect(loadingAuthor?.[1]).toBe(
      startX +
        6 +
        rendererLayout.authorPhotoSize +
        rendererLayout.authorPhotoShadowOutset +
        spacing.xs
    );
    expect(loadingBody?.[2]).toBeGreaterThan(loadingAuthor?.[2] as number);
  });

  it('keeps Arabic author and body strings logical through the shared renderer', () => {
    const { ctx, state } = createMockContext();
    const authorConfig = { ...config, showAuthor: true, fontSize: 24, messageHeight: 80 };
    const body = 'مرحبا — English 123';

    renderRegularMessage(
      ctx,
      {
        author: 'العربية',
        text: body,
        content: [{ type: 'text', content: body }],
      },
      startX,
      20,
      authorConfig,
      textBitmapCache,
      new Map(),
      () => false,
      noAuthorPhotos,
      () => false,
      () => 'bold 24px system-ui',
      (text) => text.length * 10
    );

    expect(state.textDraws).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'العربية', direction: 'rtl', textAlign: 'left' }),
        expect.objectContaining({ text: 'English 123', direction: 'ltr', textAlign: 'left' }),
        expect.objectContaining({ text: 'مرحبا — ', direction: 'rtl', textAlign: 'left' }),
      ])
    );
    expect(state.textDraws.every(({ text }) => !text.includes('hsilgnE'))).toBe(true);
  });

  it('never splits astral or ZWJ graphemes while resolving mixed content', () => {
    const { ctx } = createMockContext();
    const body = 'مرحبا 👨‍👩‍👧‍👦 English 𐤀';

    renderRegularMessage(
      ctx,
      { text: body, content: [{ type: 'text', content: body }] },
      startX,
      20,
      config,
      textBitmapCache,
      new Map(),
      () => false,
      noAuthorPhotos,
      () => false,
      () => 'bold 32px system-ui',
      (text) => text.length * 10
    );

    const renderedText = (ctx.fillText as ReturnType<typeof vi.fn>).mock.calls
      .map(([text]) => text)
      .join('');
    expect(renderedText).toContain('👨‍👩‍👧‍👦');
    expect(renderedText).toContain('𐤀');
    expect(renderedText).not.toContain('\uFFFD');
  });
});

// ═══════════════════════════════════════════════════════════════════
// drawRoundRect
// ═══════════════════════════════════════════════════════════════════

describe('drawRoundRect', () => {
  it('calls beginPath + roundRect on native path', () => {
    // The supported Canvas path uses the native roundRect operation.
    const { ctx, state } = createMockContext();
    drawRoundRect(ctx, 10, 20, 100, 50, 8);
    expect(state.beginPathCalled).toBe(true);
    expect(state.roundRectCalled).toBe(true);
  });

  it('does not call closePath when native roundRect is used', () => {
    // Native roundRect path does not call closePath
    const { ctx, state } = createMockContext();
    drawRoundRect(ctx, 10, 20, 100, 50, 8);
    expect(state.closePathCalled).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════
// renderRegularMessageBackground
// ═══════════════════════════════════════════════════════════════════

describe('renderRegularMessageBackground', () => {
  it('fills one rounded rectangle using the existing message bounds', () => {
    const { ctx, state } = createMockContext();

    renderRegularMessageBackground(ctx, 10, 20, 100, 50, '#1B3A6F59');

    expect(state.fillStyle).toBe('#1B3A6F59');
    expect(state.ops).toEqual(['fillStyle', 'beginPath', 'roundRect', 'fill']);
    expect((ctx as CanvasRenderingContext2D).roundRect).toHaveBeenCalledWith(10, 20, 100, 50, 6);
    expect(state.globalAlpha).toBe(1);
  });

  it('skips fully transparent backgrounds', () => {
    const { ctx, state } = createMockContext();

    renderRegularMessageBackground(ctx, 10, 20, 100, 50, '#00000000');

    expect(state.ops).toEqual([]);
  });

  it('skips invalid message bounds', () => {
    const { ctx, state } = createMockContext();

    renderRegularMessageBackground(ctx, 10, 20, 0, 50, '#6B4F0059');

    expect(state.ops).toEqual([]);

    renderRegularMessageBackground(ctx, 10, 20, 100, 0, '#6B4F0059');
    expect(state.ops).toEqual([]);
  });

  it('clamps the background radius independently to narrow width and height', () => {
    const narrowWidth = createMockContext();
    renderRegularMessageBackground(narrowWidth.ctx, 10, 20, 8, 50, '#1B3A6F59');
    expect((narrowWidth.ctx as CanvasRenderingContext2D).roundRect).toHaveBeenCalledWith(
      10,
      20,
      8,
      50,
      4
    );

    const narrowHeight = createMockContext();
    renderRegularMessageBackground(narrowHeight.ctx, 10, 20, 100, 4, '#1B3A6F59');
    expect((narrowHeight.ctx as CanvasRenderingContext2D).roundRect).toHaveBeenCalledWith(
      10,
      20,
      100,
      4,
      2
    );
  });
});

// ═══════════════════════════════════════════════════════════════════
// strokeTextOutline
// ═══════════════════════════════════════════════════════════════════

describe('strokeTextOutline', () => {
  it('skips stroke when outlineWidthPx is 0', () => {
    const { ctx, state } = createMockContext();
    strokeTextOutline(ctx, 'test', 10, 20, '#fff', 0, 0.7);
    expect(state.ops).not.toContain('strokeText');
  });

  it('skips stroke when outlineOpacity is 0', () => {
    const { ctx, state } = createMockContext();
    strokeTextOutline(ctx, 'test', 10, 20, '#fff', 2, 0);
    expect(state.ops).not.toContain('strokeText');
  });

  it('calls strokeText with correct parameters', () => {
    const { ctx, state } = createMockContext();
    strokeTextOutline(ctx, 'test', 10, 20, '#ffffff', 2, 0.7);
    expect(state.ops).toContain('strokeText');
  });

  it('calls save/restore around strokeText', () => {
    const { ctx, state } = createMockContext();
    strokeTextOutline(ctx, 'hello', 10, 20, '#ffffff', 2, 0.7);
    expect(state.ops).toContain('save');
    expect(state.ops).toContain('restore');
    expect(state.ops).toContain('strokeText');
  });

  it('clamps opacity and configures a rounded scaled stroke', () => {
    const { ctx } = createMockContext();
    strokeTextOutline(ctx, 'hello', 10, 20, '#ffffff', 2, 2);

    expect(ctx.strokeStyle).toBe('rgba(0, 0, 0, 1)');
    expect(ctx.lineWidth).toBe(1.7);
    expect(ctx.lineJoin).toBe('round');
    expect(ctx.lineCap).toBe('round');
    expect(ctx.miterLimit).toBe(2);
  });
});

// ═══════════════════════════════════════════════════════════════════
// buildWrappedLines
// ═══════════════════════════════════════════════════════════════════

describe('buildWrappedLines', () => {
  it('returns empty lines for empty segments', () => {
    const result = buildWrappedLines([], 200, 16, () => 10);
    expect(result.lines).toHaveLength(0);
    expect(result.maxLineWidth).toBe(0);
  });

  it('places short text on a single line', () => {
    const segments = [{ type: 'text' as const, content: 'hello' }];
    const result = buildWrappedLines(segments, 200, 16, () => 50);
    expect(result.lines).toHaveLength(1);
  });

  it('splits long text across multiple lines', () => {
    const segments = [
      { type: 'text' as const, content: 'a very long text that exceeds the maximum width' },
    ];
    const result = buildWrappedLines(segments, 50, 16, () => 10);
    expect(result.lines.length).toBeGreaterThan(1);
  });

  it('respects maxWidth for each line', () => {
    const segments = [{ type: 'text' as const, content: 'word1 word2 word3 word4' }];
    const result = buildWrappedLines(segments, 60, 16, (t) => t.length * 8);
    for (const line of result.lines) {
      const lineWidth = line.reduce((sum, seg) => sum + (seg.width ?? 0), 0);
      expect(lineWidth).toBeLessThanOrEqual(60);
    }
  });

  it('wraps after a wide emoji fallback instead of using only the image slot', () => {
    const fallbackText = '웃는 얼굴';
    const segments = [
      {
        type: 'emoji' as const,
        emojiUrl: 'emoji://missing',
        emojiAlt: ':smile:',
        emojiFallbackText: fallbackText,
      },
      { type: 'text' as const, content: 'NEXT' },
    ];
    const result = buildWrappedLines(segments, 110, 16, (text) => {
      if (text === fallbackText) return 80;
      if (text === 'NEXT') return 32;
      return 4;
    });

    expect(result.lines).toHaveLength(2);
    expect(result.lines[0]?.[0]?.width).toBe(80 + spacing.xs);
    expect(result.lines[1]?.[0]?.type).toBe('text');
  });
});
