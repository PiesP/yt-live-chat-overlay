// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

const steady = { task: 'render', count: 16, warmFrames: 12, frames: 48 } as const;
export const cases = {
  'mixed-main': { route: 'main', task: 'mixed', count: 16 },
  'mixed-worker': { route: 'worker', task: 'mixed', count: 16 },
  'worker-batches': { route: 'worker', task: 'batch', count: 240 },
  'render-main': { route: 'main', mode: 'scroll', ...steady },
  'render-worker': { route: 'worker', mode: 'scroll', ...steady },
  'top-main': { route: 'main', mode: 'top', ...steady },
  'top-worker': { route: 'worker', mode: 'top', ...steady },
  'bottom-main': { route: 'main', mode: 'bottom', ...steady },
  'bottom-worker': { route: 'worker', mode: 'bottom', ...steady },
  'single-main': { route: 'main', mode: 'scroll', single: true, ...steady },
  'single-worker': { route: 'worker', mode: 'scroll', single: true, ...steady },
} as const;
export type CaseId = keyof typeof cases;
type Config = (typeof cases)[CaseId] & { delay: number };
type FrameReport = { ids: string[]; elapsed: number[]; intervals: number[]; delayMs: number };
export function messages(spec: (typeof cases)[CaseId]) {
  // The mixed scroll case includes pulsing cards. Isolate ordinary text
  // separately, without changing the fixed-mode raster controls.
  const single = 'single' in spec;
  const ordinary = single || (spec.task === 'render' && spec.mode !== 'scroll');
  const count = spec.count;
  const texts = single
    ? [
        'I missed the opening scene but I can still follow the story so far.',
        'The sound of the rain on the window is my favorite part of this scene.',
        '화면 오른쪽 끝에 있는 작은 간판에도 글자가 써 있는 걸 이제야 발견했네요.',
        '다음 장면도 기대됩니다. 오늘은 자막이 있어서 이야기를 따라가기 편하네요.',
        'この前の配信でも話していた場所ですね。夕方になると景色が変わってきれいです。',
        '最初の場面からもう一度見てみると、いろいろなところにヒントが隠れていますね。',
        '我刚才一直在看窗外的风景，回头才发现桌子上的那封信已经不见了。',
        '背景里的小灯一盏接一盏地亮起来了，现在终于看清远处的那座小桥了。',
      ]
    : [
        'Ready for the next scene',
        '다음 장면을 기다립니다',
        'مرحبا بالعالم',
        '字幕とチャット',
        'Thanks for the stream!',
        'Great work ⭐',
        'Hello world',
        'Replay 42',
      ];
  return Array.from({ length: count }, (_, i) => {
    const text = texts[i % texts.length];
    if (!text) throw new Error('Missing workload text');
    const paid = !ordinary && i % 8 === 4;
    const member = !ordinary && i % 8 === 5;
    return {
      id: 'bench-' + i,
      author: 'guest' + i,
      authorType: i % 8 === 6 ? 'moderator' : 'normal',
      kind: paid ? 'superchat' : member ? 'membership' : 'text',
      text,
      content: [{ type: 'text', content: text }],
      ...(paid ? { superChat: { amount: '$10', tier: 'red' } } : {}),
      ...(member ? { membershipHeader: 'Member for 12 months' } : {}),
    };
  });
}

// Installed in the owning realm before the production renderer is loaded.
export function installProbe(spec: Config) {
  const ids: string[] = [];
  const elapsed: number[] = [],
    intervals: number[] = [];
  let before = 0,
    last = 0,
    delayMs = 0,
    finished = false;
  const render = spec.task === 'render';
  const probe = {
    begin() {
      if (finished) return;
      ids.length = 0;
      before = performance.now();
      if (
        render &&
        spec.delay &&
        elapsed.length === spec.warmFrames + spec.frames / 2 &&
        !delayMs
      ) {
        // One controlled synchronous stall within the measured callback.
        while (performance.now() - before < spec.delay) {
          /* bounded calibration */
        }
        delayMs = performance.now() - before;
      }
    },
    draw(id: string) {
      if (!finished) ids.push(id);
    },
    end() {
      if (finished || spec.task === 'batch') return;
      const end = performance.now();
      if (ids.length !== spec.count && elapsed.length === 0) return;
      if (last) intervals.push(before - last);
      last = before;
      elapsed.push(end - before);
      const valid =
        ids.length === spec.count &&
        new Set(ids).size === ids.length &&
        (!('single' in spec) || ids.every((id, index) => id === 'bench-' + index)) &&
        ids.every(
          (id) =>
            /^bench-\d+$/.test(id) &&
            Number(id.slice(6)) < spec.count &&
            id === 'bench-' + Number(id.slice(6))
        );
      if (valid && render && elapsed.length < spec.warmFrames + spec.frames) return;
      finished = true;
      const report = { ids: [...ids], elapsed, intervals, delayMs };
      if (typeof document === 'undefined') self.postMessage({ overlayBenchmark: report });
      else window.completeFrame(report);
    },
  };
  Reflect.set(globalThis, 'frameProbe', probe);
}

type Message = ReturnType<typeof messages>[number];
interface Instance {
  workerManager: { workerRef: Worker | null; isActive: boolean };
  addMessage(message: Message & { timestamp: number }): void;
  pause(): void;
  resume(): void;
  setReplayMode(value: boolean): void;
  destroy(): void;
}
declare global {
  interface Window {
    runOverlay: typeof exercise;
    workerAsset?: string;
    completeFrame: (value: FrameReport) => void;
    OverlaySubject: {
      CanvasRenderer: new (overlay: object, settings: object) => Instance;
      DEFAULT_SETTINGS: object;
    };
  }
}

export async function exercise({
  spec,
  input,
  diagnose,
}: {
  spec: Config;
  input: Message[];
  diagnose: boolean;
}) {
  const workerRoute = spec.route === 'worker';
  const host = document.createElement('div');
  host.style.cssText = 'position:relative;width:1280px;height:1440px';
  document.body.replaceChildren(host);
  let toggleUserPause!: (paused: boolean) => void;
  const overlay = {
    getContainer: () => host,
    getDimensions: () => ({ width: 1280, height: 1440 }),
    onDimensionsChanged: () => () => {},
    onUserPauseChanged: (listener: (paused: boolean) => void) => {
      toggleUserPause = listener;
      return () => {};
    },
    updateLiveRegion: () => {},
  };
  const settings = {
    ...window.OverlaySubject.DEFAULT_SETTINGS,
    authorRateLimit: 'off',
    queueMaxSize: 500,
    fontFamily: 'sans-serif',
    fontSize: 18,
    safeBottom: 0,
    translationEnabled: false,
    depthLayersEnabled: false,
    danmakuMode: spec.task === 'render' ? spec.mode : 'top',
    fadeDurationMs: 0,
  };
  const renderer = new window.OverlaySubject.CanvasRenderer(overlay, settings);
  const manager = renderer.workerManager,
    worker = manager.workerRef;
  const receipts: number[] = [];
  const posted: string[] = [];
  let failure = '';
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let complete!: (value: FrameReport) => void;
  const draws = new Promise<FrameReport>((resolve) => {
    complete = resolve;
  });
  window.completeFrame = (value) => {
    if (workerRoute) failure = 'Unexpected Main fallback';
    complete(value);
  };
  let acknowledged!: () => void;
  let pending: string[] = [];
  let perId = 0;
  type Snapshot = { ids: string[]; paused: boolean };
  let outstanding = 0,
    sentAt = 0,
    epoch = 0;
  let snapshot!: (value: Snapshot) => void;
  try {
    if (Boolean(worker) !== workerRoute || manager.isActive !== workerRoute)
      throw new Error('Wrong renderer route');
    if (worker) {
      const send = worker.postMessage.bind(worker);
      worker.postMessage = (data, options?: StructuredSerializeOptions | Transferable[]) => {
        if (data.type === 'addMessages') {
          if (pending.length) throw new Error('Overlapping batches');
          pending = data.messages.map((m: { id: string }) => m.id);
          posted.push(...pending);
          outstanding = data.batchSequence;
          epoch = data.epoch;
          sentAt = performance.now();
        }
        if (Array.isArray(options)) send(data, options);
        else send(data, options);
      };
      worker.addEventListener('error', (e) => {
        failure = e.message;
      });
      worker.addEventListener(
        'message',
        (event) => {
          const data = event.data;
          if (data.overlayBenchmark) {
            event.stopImmediatePropagation();
            complete(data.overlayBenchmark);
          }
          if (data.type === 'ready') ready();
          if (data.type === 'error' || data.type === 'batchAdmissionPrefix')
            failure = 'Worker error';
          if (data.type === 'batchReceipt' && (data.admittedMessages || data.outcomes)) {
            if (
              data.batchSequence !== outstanding ||
              data.epoch !== epoch ||
              data.admittedMessages !== pending.length ||
              !pending.length
            )
              failure = 'Invalid receipt';
            if (data.outcomes) {
              if (
                data.outcomes.length !== pending.length ||
                !data.outcomes.every(
                  (o: { id: string; accepted: boolean }, i: number) =>
                    o.id === pending[i] && o.accepted
                )
              )
                failure = 'Invalid outcomes';
              perId += data.outcomes.length;
            }
            receipts.push(performance.now() - sentAt);
            pending = [];
            acknowledged();
          }
          if (data.type === 'messageSnapshot' && data.requestId === 999) {
            const paused = data.motionSnapshot?.isPaused === true;
            if (
              data.epoch !== epoch ||
              data.processedBatchSequence !== outstanding ||
              !paused ||
              data.activeMessageIds.length
            )
              failure = `Invalid snapshot: epoch=${data.epoch}/${epoch} batch=${data.processedBatchSequence}/${outstanding} paused=${paused} active=${data.activeMessageIds.length}`;
            snapshot({ ids: data.pendingMessageIds, paused });
          }
        },
        true
      );
      await started;
    }
    renderer.setReplayMode(true);
    if (spec.task === 'batch') {
      // A late visible intersection can clear a system pause. Keep admission
      // frozen with the overlay's own user pause, including across that transition.
      toggleUserPause(true);
      if (diagnose) {
        renderer.pause();
        renderer.resume();
      }
    }
    await document.fonts.ready;
    // Submit at the same point in the browser refresh cycle on both arms.
    await new Promise(requestAnimationFrame);
    const start = performance.now();
    let delayMs = 0;
    if (spec.task !== 'render' && spec.delay) {
      await new Promise((resolve) => setTimeout(resolve, spec.delay));
      delayMs = performance.now() - start;
    }
    const size = spec.task === 'batch' ? 20 : spec.count;
    for (let i = 0; i < input.length; i += size) {
      const receipt = new Promise<void>((resolve) => {
        acknowledged = resolve;
      });
      for (const message of input.slice(i, i + size))
        renderer.addMessage({ ...message, timestamp: Date.now() });
      if (worker) await receipt;
    }
    const frame = spec.task === 'batch' ? null : await draws;
    const wall = performance.now() - start;
    let captured: Snapshot | undefined;
    if (spec.task === 'batch' && worker) {
      const response = new Promise<Snapshot>((resolve) => {
        snapshot = resolve;
      });
      worker.postMessage({ type: 'snapshotMessages', requestId: 999, epoch });
      captured = await response;
    }
    let pixels = 0;
    let fixedDigest: string | null = null;
    if (frame) {
      for (let i = 0; i < (diagnose ? 6 : 3); i++) await new Promise(requestAnimationFrame);
      const canvas = host.querySelector('canvas');
      if (!canvas) throw new Error('Missing output canvas');
      const probe = document.createElement('canvas');
      const fixed = spec.task === 'render' && spec.mode !== 'scroll';
      probe.width = fixed ? canvas.width : 320;
      probe.height = fixed ? canvas.height : 360;
      const ctx = probe.getContext('2d');
      if (!ctx) throw new Error('Missing readback context');
      ctx.drawImage(canvas, 0, 0, probe.width, probe.height);
      const rgba = ctx.getImageData(0, 0, probe.width, probe.height).data;
      if (fixed) fixedDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', rgba)).toHex();
      for (let i = 3; i < rgba.length; i += 4) if (rgba[i]) pixels++;
    }
    if (failure || manager.isActive !== workerRoute || manager.workerRef !== worker)
      throw new Error(failure || 'Route drift');
    return {
      ms:
        spec.task === 'render' && frame
          ? frame.elapsed.slice(spec.warmFrames).reduce((a, b) => a + b, 0)
          : wall,
      wall,
      delayMs: frame?.delayMs || delayMs,
      ids: captured?.ids ?? frame?.ids ?? [],
      posted,
      receipts,
      perId,
      snapshotPaused: captured?.paused ?? null,
      pixels,
      fixedDigest,
      elapsed: frame?.elapsed ?? [],
      intervals: frame?.intervals ?? [],
    };
  } finally {
    renderer.destroy();
    if (window.workerAsset) URL.revokeObjectURL(window.workerAsset);
    host.remove();
  }
}
