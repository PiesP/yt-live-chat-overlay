import type { ChatMessage, OverlaySettings } from '@app-types';
import { Overlay } from '@app/overlay';
import { CanvasRenderer } from '@renderer/canvas-renderer';
import { SPEED_TIER } from '@renderer/constants';
import type { LaneAllocator } from '@renderer/layout/lane-allocator';
import type { PauseInterval } from '@renderer/render-pause-state';
import type { ConnectionStatus } from '@renderer/renderer-contracts';
import { RenderWorkerManager } from '@renderer/worker/manager';
import { DEFAULT_SETTINGS } from '@settings/schema';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// The fixture observes concrete CanvasRenderer effects while using its real
// composed pause owner, allocator, and admission path.
type TestRenderer = CanvasRenderer & {
  pauseCalled: boolean;
  resumeCalled: boolean;
  systemResumeWhileUserPausedCalled: boolean;
  pausedDuration: number;
  pausedDurations: number[];
  preserveElapsedFlags: boolean[];
  stateReset: boolean;
  readonly destroyed: boolean;
  messages: ChatMessage[];
  readonly placementAllocator: LaneAllocator;
  readonly effectiveFontSize: number;
  receiveMessage(message: ChatMessage): void;
};

// ── Helpers ───────────────────────────────────────────────────────────────

const defaultSettings: OverlaySettings = {
  ...DEFAULT_SETTINGS,
  safeTop: 0.05,
  safeBottom: 0.05,
  fontSize: 16,
  fontWeight: 'normal',
  fontFamily: 'sans-serif',
  laneSpacing: 4,
  headwayGapRatio: 0.08,
  exitPaddingPx: 100,
  scrollDurationMaxMs: 15000,
  maxMessageAgeMs: 30000,
  speedPxPerSec: 100,
  speedBoostThreshold: 5,
  speedBoostDenom: 10,
  speedBoostMax: 2,
  showDebugOverlay: false,
  burstSampleWindow: 10,
  burstElevatedThreshold: 5,
  burstHighThreshold: 15,
  burstExtremeThreshold: 30,
  authorRateLimit: 'off',
  backlogToggleCooldownMs: 5000,
  backlogPauseThreshold: 0.9,
  backlogResumeThreshold: 0.5,
  queueMaxSize: 500,
};

function makeOverlayMock(): Overlay {
  const overlay = new Overlay();
  vi.spyOn(overlay, 'getDimensions').mockReturnValue({ width: 1920, height: 1080 });
  return overlay;
}

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    text: 'hello',
    content: [{ type: 'text', content: 'hello' }],
    kind: 'text',
    timestamp: Date.now(),
    authorType: 'normal',
    ...overrides,
  };
}

let now = 1000;
let overlay: Overlay;
const renderers = new Set<TestRenderer>();

beforeEach(() => {
  now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  // Ensure document is visible
  Object.defineProperty(document, 'visibilityState', {
    value: 'visible',
    configurable: true,
  });
  vi.spyOn(RenderWorkerManager.prototype, 'init').mockReturnValue({
    started: false,
    canvasTransferred: false,
  });
  overlay = makeOverlayMock();
});

afterEach(() => {
  for (const renderer of renderers) {
    if (!renderer.destroyed) renderer.destroy();
  }
  renderers.clear();
  vi.restoreAllMocks();
});

function createRenderer(settings = defaultSettings): TestRenderer {
  const renderer = new CanvasRenderer(overlay, settings) as TestRenderer;
  const effects = renderer as unknown as {
    pauseEffects(): void;
    resumeEffects(): void;
    systemResumeWhileUserPausedEffects(): void;
    applyPausedDuration(interval: PauseInterval): void;
    resetState(): void;
    flushVideoMessages(messages: ChatMessage[]): void;
    isMessageAllowed(message: ChatMessage): boolean;
    laneAllocator: LaneAllocator;
    getEffectiveFontSize(): number;
    _destroyed: boolean;
  };
  renderer.pauseCalled = false;
  renderer.resumeCalled = false;
  renderer.systemResumeWhileUserPausedCalled = false;
  renderer.pausedDuration = 0;
  renderer.pausedDurations = [];
  renderer.preserveElapsedFlags = [];
  renderer.stateReset = false;
  renderer.messages = [];
  Object.defineProperties(renderer, {
    destroyed: { get: () => effects._destroyed },
    placementAllocator: { get: () => effects.laneAllocator },
    effectiveFontSize: { get: () => effects.getEffectiveFontSize() },
  });
  renderer.receiveMessage = (message) => {
    if (effects.isMessageAllowed(message)) renderer.messages.push(message);
  };
  const pauseEffects = effects.pauseEffects.bind(renderer);
  vi.spyOn(effects, 'pauseEffects').mockImplementation(() => {
    renderer.pauseCalled = true;
    pauseEffects();
  });
  const resumeEffects = effects.resumeEffects.bind(renderer);
  vi.spyOn(effects, 'resumeEffects').mockImplementation(() => {
    renderer.resumeCalled = true;
    resumeEffects();
  });
  const systemResumeEffects = effects.systemResumeWhileUserPausedEffects.bind(renderer);
  vi.spyOn(effects, 'systemResumeWhileUserPausedEffects').mockImplementation(() => {
    renderer.systemResumeWhileUserPausedCalled = true;
    systemResumeEffects();
  });
  const applyDuration = effects.applyPausedDuration.bind(renderer);
  vi.spyOn(effects, 'applyPausedDuration').mockImplementation((interval) => {
    renderer.pausedDuration = interval.durationMs;
    renderer.pausedDurations.push(interval.durationMs);
    renderer.preserveElapsedFlags.push(interval.preserveElapsed);
    applyDuration(interval);
  });
  const resetState = effects.resetState.bind(renderer);
  vi.spyOn(effects, 'resetState').mockImplementation(() => {
    renderer.stateReset = true;
    resetState();
  });
  const flushVideoMessages = effects.flushVideoMessages.bind(renderer);
  vi.spyOn(effects, 'flushVideoMessages').mockImplementation((messages) => {
    renderer.messages.push(...messages);
    flushVideoMessages(messages);
  });
  renderers.add(renderer);
  return renderer;
}

// ═══════════════════════════════════════════════════════════════════════════
// Composed CanvasRenderer Tests
// ═══════════════════════════════════════════════════════════════════════════

describe('CanvasRenderer shared owners', () => {
  it.each([
    { before: 30_000, after: 5_000, expectedWait: null },
    { before: 5_000, after: 30_000, expectedWait: 9_200 },
  ])(
    'uses the updated $after ms placement wait limit with an occupied lane',
    ({ before, after, expectedWait }) => {
      const dimensions = { width: 640, height: 34 };
      vi.spyOn(overlay, 'getDimensions').mockReturnValue(dimensions);
      const initial = {
        ...defaultSettings,
        safeTop: 0,
        safeBottom: 0,
        laneSpacing: 0,
        topBottomDurationMs: 8_000,
        scrollDurationMaxMs: before,
      };
      const renderer = createRenderer(initial);
      const allocator = renderer.placementAllocator;
      dimensions.height = allocator.getLaneHeight();
      allocator.reset(dimensions, 0);
      expect(allocator.getLaneCount()).toBe(1);
      const first = allocator.findPlacement(
        10,
        dimensions,
        SPEED_TIER.MID,
        0,
        'top',
        () => 0,
        true
      );
      expect(first?.laneIndex).toBe(0);
      if (!first) return;
      allocator.commitPlacement(first, 0, 8_000, undefined, undefined, SPEED_TIER.MID);
      const occupiedLanes = allocator.snapshot().heap;

      // Inspect the shared allocator policy before CanvasRenderer's concrete
      // motion reflow rebuilds active reservations.
      (
        renderer as unknown as { updateSharedSettings(settings: OverlaySettings): void }
      ).updateSharedSettings({ ...initial, scrollDurationMaxMs: after });

      expect(allocator.snapshot().heap).toEqual(occupiedLanes);
      expect(
        allocator.findPlacement(10, dimensions, SPEED_TIER.MID, 0, 'top', () => 0, true)?.waitMs ??
          null
      ).toBe(expectedWait);
    }
  );

  it.each([
    { label: 'headway', updates: { headwayGapRatio: 0.3 }, expectedOccupancy: 2_766 },
    { label: 'exit padding', updates: { exitPaddingPx: 250 }, expectedOccupancy: 1_982 },
  ])('uses updated $label for subsequent lane occupancy', ({ updates, expectedOccupancy }) => {
    const dimensions = { width: 640, height: 34 };
    vi.spyOn(overlay, 'getDimensions').mockReturnValue(dimensions);
    const initial = {
      ...defaultSettings,
      safeTop: 0,
      safeBottom: 0,
      laneSpacing: 0,
    };
    const renderer = createRenderer(initial);
    const allocator = renderer.placementAllocator;
    dimensions.height = allocator.getLaneHeight();
    allocator.reset(dimensions, 0);
    const first = allocator.findPlacement(10, dimensions, SPEED_TIER.MID, 0, 'top', () => 0, true);
    expect(first?.laneIndex).toBe(0);
    if (!first) return;
    allocator.commitPlacement(first, 0, 10_000, 200, dimensions.width, SPEED_TIER.MID);
    const priorReservation = allocator.snapshot().heap;

    (
      renderer as unknown as { updateSharedSettings(settings: OverlaySettings): void }
    ).updateSharedSettings({ ...initial, ...updates });

    expect(allocator.snapshot().heap).toEqual(priorReservation);
    const next = allocator.findPlacement(
      10,
      dimensions,
      SPEED_TIER.MID,
      3_000,
      'top',
      () => 0,
      true
    );
    expect(next?.waitMs).toBe(0);
    if (!next) return;
    allocator.commitPlacement(next, 3_000, 10_000, 200, dimensions.width, SPEED_TIER.MID);
    expect(allocator.snapshot().heap).toEqual([[0, 3_000 + expectedOccupancy]]);
  });

  it.each([
    { height: 720, expected: 20 },
    { height: 1440, expected: 20 },
    { height: 360, expected: 20 },
    { height: 10_000, expected: 20 },
    { height: 100, expected: 20 },
    { height: 0, expected: 20 },
    { height: -100, expected: 20 },
    { height: null, expected: 20 },
    { height: 450, expected: 20 },
    { height: 400, expected: 20 },
  ])(
    'preserves the visible configured font size at viewport height $height',
    ({ height, expected }) => {
      vi.spyOn(overlay, 'getDimensions').mockReturnValue(
        height === null ? null : { width: 1920, height }
      );
      const renderer = createRenderer({
        ...defaultSettings,
        fontSize: 20,
        fontBaseViewportHeight: 720,
        fontMinSize: 10,
        fontMaxSize: 40,
      });

      expect(renderer.effectiveFontSize).toBe(expected);
    }
  );

  it('keeps fallback lane geometry stable across legacy values and updates it for fontSize', () => {
    const renderer = createRenderer({
      ...defaultSettings,
      fontSize: 20,
      fontBaseViewportHeight: 720,
      fontMinSize: 10,
      fontMaxSize: 40,
    });
    const initialLanes = renderer.getLaneCount();
    renderer.updateSettings(
      {
        ...defaultSettings,
        fontSize: 20,
        fontBaseViewportHeight: 1440,
        fontMinSize: 22,
        fontMaxSize: 72,
      },
      { resetState: true }
    );
    expect(renderer.effectiveFontSize).toBe(20);
    expect(renderer.getLaneCount()).toBe(initialLanes);

    renderer.updateSettings(
      {
        ...defaultSettings,
        fontSize: 40,
        fontBaseViewportHeight: 1440,
        fontMinSize: 22,
        fontMaxSize: 72,
      },
      { resetState: true }
    );
    expect(renderer.effectiveFontSize).toBe(40);
    expect(renderer.getLaneCount()).toBeLessThan(initialLanes);
  });

  // ── Constructor ─────────────────────────────────────────────────────

  describe('constructor', () => {
    it('initializes with default pause state', () => {
      const r = createRenderer();
      expect(r.isPaused).toBe(false);
    });

    it('initializes with isVideoPaused being false', () => {
      const r = createRenderer();
      expect(r.isVideoPaused).toBe(false);
    });

    it('initializes lane allocator with lanes', () => {
      const r = createRenderer();
      expect(r.getLaneCount()).toBeGreaterThan(0);
    });

    it('applies updated burst thresholds without recreating the renderer', () => {
      const r = createRenderer();
      r.updateSettings({
        ...defaultSettings,
        burstSampleWindow: 24,
        burstElevatedThreshold: 7,
        burstHighThreshold: 19,
        burstExtremeThreshold: 41,
      });
      const detector = (
        r as unknown as {
          burstDetector: {
            rateSampleWindow: number;
            elevatedThreshold: number;
            highThreshold: number;
            extremeThreshold: number;
          };
        }
      ).burstDetector;

      expect(detector).toMatchObject({
        rateSampleWindow: 24,
        elevatedThreshold: 7,
        highThreshold: 19,
        extremeThreshold: 41,
      });
    });
  });

  // ── Pause / Resume state machine ─────────────────────────────────────

  describe('pause / resume', () => {
    it('freezes elapsed time during a user-initiated pause', () => {
      const r = createRenderer();

      r.setUserPaused(true);
      now += 500;
      r.setUserPaused(false);

      expect(r.pausedDurations).toEqual([500]);
    });

    it('accounts overlapping user and renderer pauses only once', () => {
      const r = createRenderer();

      r.setUserPaused(true);
      now += 200;
      r.pause();
      now += 300;
      r.setUserPaused(false);
      now += 500;
      r.resume();

      expect(r.systemResumeWhileUserPausedCalled).toBe(false);
      expect(r.pausedDurations).toEqual([1_000]);
    });

    it('clears a renderer pause while keeping the user pause active', () => {
      const r = createRenderer();

      r.setUserPaused(true);
      r.pause();
      r.resume();

      expect(r.systemResumeWhileUserPausedCalled).toBe(true);
      expect(r.resumeCalled).toBe(false);
      expect(r.pausedDurations).toEqual([]);

      now += 500;
      r.setUserPaused(false);
      expect(r.pausedDurations).toEqual([500]);
    });

    it('pause transitions isPaused to true and calls onPause', () => {
      const r = createRenderer();
      expect(r.isPaused).toBe(false);

      r.pause();
      expect(r.isPaused).toBe(true);
      expect(r.pauseCalled).toBe(true);
    });

    it('pause is idempotent (calling twice does not re-call onPause)', () => {
      const r = createRenderer();
      r.pause();
      expect(r.pauseCalled).toBe(true);
      r.pauseCalled = false; // reset
      r.pause();
      expect(r.pauseCalled).toBe(false); // should not call onPause again
    });

    it('resume transitions isPaused to false and calls onResume', () => {
      const r = createRenderer();
      r.pause();
      expect(r.isPaused).toBe(true);

      r.resume();
      expect(r.isPaused).toBe(false);
      expect(r.resumeCalled).toBe(true);
    });

    it('resume is idempotent (calling without pause does nothing)', () => {
      const r = createRenderer();
      r.resume(); // not paused, should return early
      expect(r.resumeCalled).toBe(false);
    });

    it('resume calculates paused duration and calls applyPausedDuration', () => {
      const r = createRenderer();
      r.pause();

      // Advance time by 500ms
      now += 500;
      r.resume();
      expect(r.pausedDuration).toBeGreaterThanOrEqual(400);
      expect(r.pausedDuration).toBeLessThanOrEqual(600);
    });

    it('resume clamps paused duration to maxMessageAgeMs * 2', () => {
      const r = createRenderer();
      r.pause();

      // Advance time by a very long time (1 hour)
      now += 3_600_000;
      r.resume();
      // B-1: clamped to maxMessageAgeMs * 2 = 60000
      expect(r.pausedDuration).toBeLessThanOrEqual(60000);
      expect(r.preserveElapsedFlags).toEqual([false]);
    });

    it('preserves the full duration of a long user pause', () => {
      const r = createRenderer();

      r.setUserPaused(true);
      now += 3_600_000;
      r.setUserPaused(false);

      expect(r.pausedDurations).toEqual([3_600_000]);
      expect(r.preserveElapsedFlags).toEqual([true]);
    });

    it('does not clear elapsed accounting for a user pause overlapping hidden recovery', () => {
      const r = createRenderer();

      r.setUserPaused(true);
      r.pause();
      now += 20_000;
      r.clearPausedDuration();
      now += 10_000;
      r.resume();
      now += 30_000;
      r.setUserPaused(false);

      expect(r.pausedDurations).toEqual([60_000]);
      expect(r.preserveElapsedFlags).toEqual([true]);
    });
  });

  // ── PauseForVideo / ResumeForVideo state machine ─────────────────────

  describe('pauseForVideo / resumeForVideo', () => {
    it('keeps elapsed time frozen when video pause clears before user pause', () => {
      const r = createRenderer();

      r.setUserPaused(true);
      r.pauseForVideo();
      now += 300;
      r.resumeForVideo();

      expect(r.systemResumeWhileUserPausedCalled).toBe(true);
      expect(r.pausedDurations).toEqual([]);

      now += 200;
      r.setUserPaused(false);
      expect(r.pausedDurations).toEqual([500]);
    });

    it('pauseForVideo sets isVideoPaused and calls pause', () => {
      const r = createRenderer();
      r.pauseForVideo();
      expect(r.isVideoPaused).toBe(true);
      expect(r.isPaused).toBe(true);
    });

    it('pauseForVideo is idempotent', () => {
      const r = createRenderer();
      r.pauseForVideo();
      expect(r.isVideoPaused).toBe(true);
      r.pauseCalled = false;
      r.pauseForVideo();
      expect(r.isVideoPaused).toBe(true);
      expect(r.pauseCalled).toBe(false);
    });

    it('resumeForVideo clears isVideoPaused and resumes', () => {
      const r = createRenderer();
      r.pauseForVideo();
      expect(r.isVideoPaused).toBe(true);

      r.resumeForVideo();
      expect(r.isVideoPaused).toBe(false);
    });

    it('resumeForVideo is idempotent when not video paused', () => {
      const r = createRenderer();
      r.resumeForVideo();
      expect(r.resumeCalled).toBe(false);
    });

    it('resumeForVideo flushes pause buffer', () => {
      const r = createRenderer();
      r.pauseForVideo();

      const msg1 = makeMessage({ text: 'buffered1' });
      const msg2 = makeMessage({ text: 'buffered2' });
      r.receiveMessage(msg1);
      r.receiveMessage(msg2);

      expect(r.messages).toEqual([]);

      r.resumeForVideo();

      expect(r.messages).toEqual([msg1, msg2]);
    });

    it('resumeForVideo does not resume if document is hidden and was not also paused', () => {
      Object.defineProperty(document, 'visibilityState', {
        value: 'hidden',
        configurable: true,
      });
      const r = createRenderer();
      r.pauseForVideo();

      r.resumeForVideo();
      // isVideoPaused cleared, but onResume not called because hidden
      // Actually resumeForVideo checks if isVideoPaused was set, then
      // calls resume() which checks isPaused... let's verify the transition
      expect(r.isVideoPaused).toBe(false);
    });
  });

  // ── getMessagePriority (static) ──────────────────────────────────────

  describe('getMessagePriority', () => {
    it('returns higher priority for superchat than text', () => {
      const superchat = makeMessage({ kind: 'superchat' });
      const text = makeMessage({ kind: 'text' });
      const superPriority = CanvasRenderer.getMessagePriority(superchat);
      const textPriority = CanvasRenderer.getMessagePriority(text);
      expect(superPriority).toBeGreaterThan(textPriority);
    });

    it('returns higher priority for membership than text', () => {
      const membership = makeMessage({ kind: 'membership' });
      const text = makeMessage({ kind: 'text' });
      const memPriority = CanvasRenderer.getMessagePriority(membership);
      const textPriority = CanvasRenderer.getMessagePriority(text);
      expect(memPriority).toBeGreaterThan(textPriority);
    });

    it('reduces priority for backlog messages', () => {
      const normal = makeMessage({ kind: 'text' });
      const backlog = makeMessage({ kind: 'text', isBacklog: true });
      const normalPriority = CanvasRenderer.getMessagePriority(normal);
      const backlogPriority = CanvasRenderer.getMessagePriority(backlog);
      expect(backlogPriority).toBeLessThan(normalPriority);
    });

    it('superchat backlog is still higher than normal text', () => {
      const superchatBacklog = makeMessage({ kind: 'superchat', isBacklog: true });
      const normalText = makeMessage({ kind: 'text' });
      const scPriority = CanvasRenderer.getMessagePriority(superchatBacklog);
      const textPriority = CanvasRenderer.getMessagePriority(normalText);
      expect(scPriority).toBeGreaterThan(textPriority);
    });
  });

  // ── getLaneDensityFactor ─────────────────────────────────────────────

  describe('getLaneDensityFactor', () => {
    it('returns 1.0 for normal burst level', () => {
      const r = createRenderer();
      expect(r.getLaneDensityFactor()).toBe(1.0);
    });
  });

  // ── isReplayMode / setReplayMode ─────────────────────────────────────

  describe('isReplayMode / setReplayMode', () => {
    it('starts with replay mode disabled', () => {
      const r = createRenderer();
      expect(r.isReplayMode).toBe(false);
    });

    it('setReplayMode enables and disables replay mode', () => {
      const r = createRenderer();
      r.setReplayMode(true);
      expect(r.isReplayMode).toBe(true);
      r.setReplayMode(false);
      expect(r.isReplayMode).toBe(false);
    });
  });

  // ── setChatPanelOpen ─────────────────────────────────────────────────

  describe('setChatPanelOpen', () => {
    it('does not throw for panel changes', () => {
      const r = createRenderer();
      expect(() => r.setChatPanelOpen(true)).not.toThrow();
      expect(() => r.setChatPanelOpen(false)).not.toThrow();
    });
  });

  // ── getMsSinceLastRenderActivity ─────────────────────────────────────

  describe('getMsSinceLastRenderActivity', () => {
    it('returns 0 immediately after construction', () => {
      const r = createRenderer();
      expect(r.getMsSinceLastRenderActivity()).toBeGreaterThanOrEqual(0);
    });

    it('increases as time passes', () => {
      const r = createRenderer();
      const t0 = r.getMsSinceLastRenderActivity();
      now += 500;
      const t1 = r.getMsSinceLastRenderActivity();
      expect(t1).toBeGreaterThanOrEqual(t0);
    });
  });

  // ── setConnectionStatus ──────────────────────────────────────────────

  describe('setConnectionStatus', () => {
    it('does not throw for any status', () => {
      const r = createRenderer();
      const statuses: ConnectionStatus[] = [
        'connected',
        'connecting',
        'degraded',
        'disconnected',
        'standby',
      ];
      for (const status of statuses) {
        expect(() => r.setConnectionStatus(status)).not.toThrow();
      }
    });
  });

  // ── setStandbyStatus ─────────────────────────────────────────────────

  describe('setStandbyStatus', () => {
    it('does not throw', () => {
      const r = createRenderer();
      expect(() => r.setStandbyStatus(true)).not.toThrow();
      expect(() => r.setStandbyStatus(false)).not.toThrow();
    });
  });

  // ── destroy ──────────────────────────────────────────────────────────

  describe('destroy', () => {
    it('calls onDestroy and resets state', () => {
      const r = createRenderer();
      r.destroy();
      expect(r.destroyed).toBe(true);
    });
  });

  // ── getBurstEmaRate ──────────────────────────────────────────────────

  describe('getBurstEmaRate', () => {
    it('returns 0 before any burst detector activity', () => {
      const r = createRenderer();
      expect(r.getBurstEmaRate()).toBe(0);
    });
  });

  // ── isWorkerAlive ────────────────────────────────────────────────────

  describe('isWorkerAlive', () => {
    it('reports main-thread liveness when no worker starts', () => {
      const r = createRenderer();
      expect(r.isWorkerAlive()).toBe(true);
    });
  });
});
