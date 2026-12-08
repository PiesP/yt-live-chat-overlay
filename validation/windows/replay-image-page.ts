// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

export type ImageGeneration = {
  id: number;
  generation: number;
  watch: string;
  epoch: number;
  requested: string;
  start: number;
  final?: string;
  loaded?: number;
};

type Point = { x: number; y: number };

export type ReplayImageDraw = {
  id: number;
  image: ImageGeneration;
  lineage: 'image' | 'bitmap' | 'offscreen';
  derivedId: number | null;
  canvasId: number;
  videoId: number;
  watch: string;
  epoch: number;
  backing: Point;
  viewport: Point;
  rgba: number[];
};

export type ReplayImageSnapshot = {
  document: number;
  watch: string;
  epoch: number;
  canvasId: number | null;
  videoId: number | null;
  generations: ImageGeneration[];
  draw: ReplayImageDraw | null;
  draws: number;
  dropped: number;
  overflow: number;
};

type ProbeWindow = Window & {
  __ytReplayImageEvidence?: () => ReplayImageSnapshot | null;
  __ytStopReplayImageEvidence?: () => void;
};

/** Serialized alongside the probe so the client and page admit the same watch identity. */
export function replayWatchId(value: string): string | null {
  try {
    const url = new URL(value);
    if (
      (url.origin !== 'https://www.youtube.com' && url.origin !== 'https://youtube.com') ||
      url.pathname !== '/watch' ||
      url.username ||
      url.password
    )
      return null;
    const ids = url.searchParams.getAll('v');
    return ids.length === 1 ? ids[0] || null : null;
  } catch {
    return null;
  }
}

/** Serialized into the observed document. Keep all runtime dependencies inside this function. */
export function installReplayImageProbe(
  expectedWatch: string,
  watchId: (url: string) => string | null,
  isImageUrl: (url: string) => boolean
): void {
  const probe = window as ProbeWindow;
  if (
    window !== window.top ||
    watchId(location.href) !== expectedWatch ||
    probe.__ytReplayImageEvidence
  )
    return;

  const canvasSelector = '#yt-live-chat-overlay canvas';
  const videoSelector = '#movie_player video';
  const documentTime = performance.timeOrigin;
  const images = new WeakMap<HTMLImageElement, ImageGeneration>();
  const listeners = new WeakMap<HTMLImageElement, EventListener>();
  const owners = new WeakMap<Element, number>();
  const generations: ImageGeneration[] = [];
  let active = true;
  let epoch = 0;
  let id = 0;
  let draws = 0;
  let derivedCaptures = 0;
  let dropped = 0;
  let overflow = 0;
  let latest: {
    context: CanvasRenderingContext2D;
    draw: Omit<ReplayImageDraw, 'viewport'>;
  } | null = null;
  const stop = () => {
    active = false;
    latest = null;
    generations.length = 0;
    removeEventListener('yt-navigate-start', startNavigation, true);
    removeEventListener('yt-navigate-finish', checkWatch, true);
    removeEventListener('pagehide', stop, true);
  };
  const checkWatch = () => {
    if (watchId(location.href) !== expectedWatch) stop();
    return active;
  };
  const startNavigation = () => {
    epoch++;
    checkWatch();
  };

  const owner = (element: Element) => {
    let identity = owners.get(element);
    if (identity === undefined) {
      identity = ++id;
      owners.set(element, identity);
    }
    return identity;
  };
  const same = (a: ArrayLike<number>, b: ArrayLike<number>) =>
    a.length === b.length &&
    Array.prototype.every.call(a, (value: number, i: number) => value === b[i]);
  const pixel = (context: CanvasRenderingContext2D, { x, y }: Point) =>
    Array.from(context.getImageData(x, y, 1, 1).data);

  type Source = {
    image: ImageGeneration;
    lineage: ReplayImageDraw['lineage'];
    id: number | null;
    width: number;
    height: number;
  };
  const derived = new WeakMap<
    object,
    Source & {
      raster?: Uint8ClampedArray;
      context?: OffscreenCanvasRenderingContext2D;
    }
  >();
  const sourceOf = (value: CanvasImageSource): Source | undefined => {
    if (value instanceof HTMLImageElement) {
      const image = images.get(value);
      if (
        image?.loaded === undefined ||
        !value.complete ||
        image.final !== value.currentSrc ||
        value.src !== image.requested ||
        value.srcset ||
        !value.naturalWidth ||
        !value.naturalHeight
      )
        return undefined;
      return {
        image,
        lineage: 'image',
        id: null,
        width: value.naturalWidth,
        height: value.naturalHeight,
      };
    }
    const source = derived.get(value);
    if (!source?.context) return source;
    const { context, width, height, raster } = source;
    if (
      !raster ||
      context.canvas.width !== width ||
      context.canvas.height !== height ||
      !same(raster, context.getImageData(0, 0, width, height).data)
    ) {
      derived.delete(value);
      dropped++;
      return undefined;
    }
    return source;
  };

  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (!src?.set || !src.get) return;
  const setSrc = src.set;
  const getSrc = src.get;
  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    ...src,
    set(this: HTMLImageElement, value: string) {
      const start = performance.now();
      Reflect.apply(setSrc, this, [value]);
      if (!active) return;
      try {
        const previous = images.get(this);
        const listener = listeners.get(this);
        if (listener) this.removeEventListener('load', listener, true);
        listeners.delete(this);
        images.delete(this);
        const requested = String(Reflect.apply(getSrc, this, []));
        if (!isImageUrl(requested) || this.crossOrigin !== 'anonymous' || !checkWatch()) return;
        if (requested.length > 2048 || generations.length >= 128) {
          overflow++;
          return;
        }
        const image = {
          id: previous?.id ?? ++id,
          generation: (previous?.generation ?? 0) + 1,
          requested,
          start,
          watch: expectedWatch,
          epoch,
        };
        const record: ImageGeneration = image;
        const loaded = (event: Event) => {
          if (!event.isTrusted || images.get(this) !== record) return;
          record.loaded = performance.now();
          const final = this.currentSrc;
          if (final.length <= 2048) record.final = final;
          else overflow++;
          this.removeEventListener('load', loaded, true);
          listeners.delete(this);
        };
        images.set(this, record);
        listeners.set(this, loaded);
        generations.push(record);
        this.addEventListener('load', loaded, true);
      } catch {
        dropped++;
      }
    },
  });

  const pixelWrites = [
    'clearRect',
    'fillRect',
    'strokeRect',
    'fill',
    'stroke',
    'fillText',
    'strokeText',
    'putImageData',
    'reset',
  ] as const;

  const reserveDerivative = () => {
    if (derivedCaptures >= 128) {
      overflow++;
      return false;
    }
    derivedCaptures++;
    return true;
  };
  const nativeBitmap = window.createImageBitmap;
  window.createImageBitmap = function (this: Window, ...args: [ImageBitmapSource, ...unknown[]]) {
    const promise = Reflect.apply(nativeBitmap, this, args);
    if (!active) return promise;
    try {
      const source = sourceOf(args[0] as CanvasImageSource);
      if (source && args.length === 1) {
        if (!reserveDerivative()) return promise;
        void promise.then(
          (bitmap: ImageBitmap) => {
            derived.set(bitmap, {
              image: source.image,
              lineage: 'bitmap',
              id: ++id,
              width: bitmap.width,
              height: bitmap.height,
            });
          },
          () => {
            dropped++;
          }
        );
      } else if (source) dropped++;
    } catch {
      dropped++;
    }
    return promise;
  } as typeof createImageBitmap;

  if (typeof OffscreenCanvasRenderingContext2D !== 'undefined') {
    const proto = OffscreenCanvasRenderingContext2D.prototype;
    for (const method of pixelWrites) {
      const native = proto[method];
      if (!native) continue;
      proto[method] = function (this: OffscreenCanvasRenderingContext2D, ...args: unknown[]) {
        Reflect.apply(native, this, args);
        if (active) derived.delete(this.canvas);
      };
    }
    const nativeDraw = proto.drawImage;
    proto.drawImage = function (
      this: OffscreenCanvasRenderingContext2D,
      value: CanvasImageSource,
      ...args: number[]
    ) {
      if (!active) return Reflect.apply(nativeDraw, this, [value, ...args]);
      let source: Source | undefined;
      const target = this.canvas;
      const { width, height } = target;
      try {
        // Admit only a single-source derivative. Read the full bounded raster again at use.
        source = sourceOf(value);
        if (
          source &&
          (!reserveDerivative() ||
            width * height > 16_384 ||
            !width ||
            !height ||
            this.getImageData(0, 0, width, height).data.some((channel) => channel !== 0))
        ) {
          dropped++;
          source = undefined;
        }
      } catch {
        dropped++;
        source = undefined;
      }
      Reflect.apply(nativeDraw, this, [value, ...args]);
      derived.delete(target);
      if (!source) return;
      try {
        derived.set(target, {
          image: source.image,
          id: ++id,
          lineage: 'offscreen',
          width,
          height,
          context: this,
          raster: this.getImageData(0, 0, width, height).data,
        });
      } catch {
        dropped++;
      }
    } as typeof nativeDraw;
  }

  const proto = CanvasRenderingContext2D.prototype;
  for (const method of [...pixelWrites, 'drawFocusIfNeeded'] as const) {
    const native = proto[method];
    if (!native) continue;
    proto[method] = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      Reflect.apply(native, this, args);
      // A later native write can have the same RGBA and a different owner.
      if (latest?.context === this) latest = null;
    };
  }
  const nativeDraw = proto.drawImage;
  proto.drawImage = function (
    this: CanvasRenderingContext2D,
    value: CanvasImageSource,
    ...args: number[]
  ) {
    if (!active) return Reflect.apply(nativeDraw, this, [value, ...args]);
    let draw: Omit<ReplayImageDraw, 'viewport' | 'rgba'> | undefined;
    let before: number[] | undefined;
    try {
      const target = this.canvas;
      const source = target.matches(canvasSelector) ? sourceOf(value) : undefined;
      const video = source ? document.querySelector(videoSelector) : null;
      if (source && video && this.globalCompositeOperation === 'source-over') {
        draws++;
        if (draws > 2048) overflow++;
        else {
          const [x = 0, y = 0, width = 0, height = 0] =
            args.length === 2 ? [...args, source.width, source.height] : args.slice(-4);
          const p = this.getTransform().transformPoint(new DOMPoint(x + width / 2, y + height / 2));
          const backing = { x: Math.floor(p.x), y: Math.floor(p.y) };
          if (
            width > 0 &&
            height > 0 &&
            backing.x >= 0 &&
            backing.y >= 0 &&
            backing.x < target.width &&
            backing.y < target.height
          ) {
            before = pixel(this, backing);
            draw = {
              id: draws,
              image: source.image,
              lineage: source.lineage,
              derivedId: source.id,
              canvasId: owner(target),
              videoId: owner(video),
              watch: expectedWatch,
              epoch,
              backing,
            };
          }
        }
      }
    } catch {
      dropped++;
    }
    Reflect.apply(nativeDraw, this, [value, ...args]);
    if (latest?.context === this) latest = null;
    if (!draw || !before) return;
    try {
      const rgba = pixel(this, draw.backing);
      if ((rgba[3] ?? 0) > 8 && !same(before, rgba))
        latest = { context: this, draw: { ...draw, rgba } };
    } catch {
      dropped++;
    }
  } as typeof nativeDraw;

  addEventListener('yt-navigate-start', startNavigation, true);
  addEventListener('yt-navigate-finish', checkWatch, true);
  addEventListener('pagehide', stop, true);
  probe.__ytStopReplayImageEvidence = stop;
  probe.__ytReplayImageEvidence = () => {
    if (!active || !checkWatch()) return null;
    const canvas = document.querySelector<HTMLCanvasElement>(canvasSelector);
    const video = document.querySelector(videoSelector);
    let draw: ReplayImageDraw | null = null;
    try {
      if (
        latest &&
        canvas === latest.context.canvas &&
        canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        same(latest.draw.rgba, pixel(latest.context, latest.draw.backing))
      ) {
        const bounds = canvas.getBoundingClientRect();
        const { x, y } = latest.draw.backing;
        const viewport = {
          x: Math.floor(bounds.x + ((x + 0.5) * bounds.width) / canvas.width),
          y: Math.floor(bounds.y + ((y + 0.5) * bounds.height) / canvas.height),
        };
        if (
          viewport.x >= 0 &&
          viewport.y >= 0 &&
          viewport.x < innerWidth &&
          viewport.y < innerHeight
        )
          draw = { ...latest.draw, viewport };
      }
    } catch {
      dropped++;
    }
    return {
      document: documentTime,
      watch: expectedWatch,
      epoch,
      canvasId: canvas ? owner(canvas) : null,
      videoId: video ? owner(video) : null,
      generations,
      draw,
      draws,
      dropped,
      overflow,
    };
  };
}

export function stopReplayImageProbe(): void {
  (window as ProbeWindow).__ytStopReplayImageEvidence?.();
}

export async function readReplayImageProbe(): Promise<ReplayImageSnapshot | null> {
  // Bracket the later compositor screenshot with reads of this same surviving draw.
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  return (window as ProbeWindow).__ytReplayImageEvidence?.() ?? null;
}

export async function readCompositorPixel({
  png,
  x,
  y,
}: Point & { png: string }): Promise<number[]> {
  const bitmap = await createImageBitmap(
    new Blob([Uint8Array.fromBase64(png)], { type: 'image/png' })
  );
  try {
    if (x < 0 || y < 0 || x >= bitmap.width || y >= bitmap.height) return [];
    const scratch = new OffscreenCanvas(1, 1).getContext('2d');
    if (!scratch) return [];
    scratch.drawImage(bitmap, x, y, 1, 1, 0, 0, 1, 1);
    return Array.from(scratch.getImageData(0, 0, 1, 1).data);
  } finally {
    bitmap.close();
  }
}
