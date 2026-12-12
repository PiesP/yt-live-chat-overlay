// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { ChatMessage, OverlaySettings } from '@app-types';
import {
  MAX_RENDER_CONTENT_SEGMENTS,
  MAX_RENDER_FIELD_CODE_POINTS,
} from '@chat/render-resource-limits';
import { RenderWorkerManager } from '@renderer/worker/manager';
import {
  isValidControlMessage,
  isValidWorkerBatchAdmissionPrefix,
  isValidWorkerBatchReceipt,
  isValidWorkerClearStateAck,
  isValidWorkerErrorMessage,
  isValidWorkerMessageSnapshot,
  isValidWorkerStatsMessage,
  MAX_ADD_MESSAGES_PER_BATCH,
} from '@renderer/worker/protocol-guards';
import { WorkerRenderer } from '@renderer/worker/renderer';
import { resolveLimits } from '@settings/limits';
import { DEFAULT_SETTINGS } from '@settings/schema';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'self', {
    value: globalThis,
    writable: true,
    configurable: true,
  });
});

const mockContext = {
  setTransform: vi.fn(),
  clearRect: vi.fn(),
  measureText: vi.fn(() => ({
    width: 100,
    actualBoundingBoxAscent: 16,
    actualBoundingBoxDescent: 4,
  })),
  fillText: vi.fn(),
  fillRect: vi.fn(),
  strokeRect: vi.fn(),
  drawImage: vi.fn(),
  save: vi.fn(),
  restore: vi.fn(),
  translate: vi.fn(),
  beginPath: vi.fn(),
  closePath: vi.fn(),
  moveTo: vi.fn(),
  lineTo: vi.fn(),
  arc: vi.fn(),
  arcTo: vi.fn(),
  roundRect: vi.fn(),
  fill: vi.fn(),
  stroke: vi.fn(),
  clip: vi.fn(),
  createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
  createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
  font: '',
  textBaseline: 'top',
  textAlign: 'left',
  fillStyle: '',
  strokeStyle: '',
  lineWidth: 1,
  globalAlpha: 1,
  filter: 'none',
  imageSmoothingEnabled: true,
};

class MockOffscreenCanvas {
  width = 640;
  height = 360;

  getContext(): typeof mockContext {
    return mockContext;
  }
}

function makeMessage(id = 'backlog-message'): ChatMessage {
  return {
    id,
    text: 'hello',
    content: [{ type: 'text', content: 'hello' }],
    kind: 'text',
    timestamp: 1,
    authorType: 'normal',
    isBacklog: true,
  };
}

const MAX_STATS_MESSAGE_IDS =
  resolveLimits('queueMaxSize').max + resolveLimits('maxConcurrentMessages').max;

function messageIds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `message-${index}`);
}

function validStats(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'stats',
    activeMessages: 0,
    pendingQueueDepth: 0,
    totalRendered: 0,
    totalDrops: 0,
    processedBatchSequence: 0,
    laneUtilization: 0,
    activeMessageIds: [],
    pendingMessageIds: [],
    ...overrides,
  };
}

function validSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'messageSnapshot',
    requestId: 0,
    activeMessageIds: [],
    pendingMessageIds: [],
    processedBatchSequence: 0,
    ...overrides,
  };
}

function validMotion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'active',
    mode: 'scroll',
    startX: 640,
    width: 120,
    height: 24,
    y: 20,
    laneIndex: 1,
    laneSlotCount: 1,
    durationMs: 5_000,
    startEpochMs: 1_000,
    fadeStartEpochMs: 1_000,
    speedTier: 1,
    ...overrides,
  };
}

function validMotionSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    capturedAtEpochMs: 1_500,
    effectiveNowEpochMs: 1_400,
    isPaused: true,
    viewportWidthPx: 640,
    exitPaddingPx: 100,
    activeMotions: [validMotion()],
    ...overrides,
  };
}

function snapshotWithMotion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return validSnapshot({
    epoch: 2,
    activeMessageIds: ['active'],
    motionSnapshot: validMotionSnapshot(overrides),
  });
}

function createManager(renderer: WorkerRenderer): RenderWorkerManager {
  const manager = new RenderWorkerManager({
    settings: { ...DEFAULT_SETTINGS } as OverlaySettings,
    observability: {
      onMessageDropped: vi.fn(),
      onMessagesDropped: vi.fn(),
      onMessagesRendered: vi.fn(),
      updateActiveMessages: vi.fn(),
      updateQueueDepth: vi.fn(),
      updateLaneUtilization: vi.fn(),
      tick: vi.fn(),
    } as never,
    estimateDimensions: () => ({ width: 100, height: 20 }),
    getMessagePriority: () => -1,
    getEffectiveSpeedPxPerSec: () => 100,
  });
  const worker = {
    postMessage: vi.fn((data: unknown) => {
      expect(isValidControlMessage(data)).toBe(true);
      renderer.handleMessage({ data } as MessageEvent);
    }),
  } as unknown as Worker;
  (manager as unknown as { worker: Worker }).worker = worker;
  manager.setActive(true);
  return manager;
}

function initializeRenderer(): WorkerRenderer {
  const renderer = new WorkerRenderer();
  renderer.handleMessage({
    data: {
      type: 'init',
      config: { ...DEFAULT_SETTINGS },
      canvas: new MockOffscreenCanvas(),
      dpr: 1,
      width: 640,
      height: 360,
    },
  } as unknown as MessageEvent);
  return renderer;
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
  vi.stubGlobal(
    'ImageBitmap',
    class {
      close(): void {}
    }
  );
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1)
  );
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  Object.defineProperty(self, 'postMessage', {
    value: vi.fn(),
    writable: true,
    configurable: true,
  });
});

describe('renderer worker protocol guards', () => {
  it('rejects non-record, missing, non-string, and unknown message types', () => {
    for (const value of [null, undefined, [], 'init', {}, { type: 1 }, { type: 'unknown' }]) {
      expect(isValidControlMessage(value)).toBe(false);
    }
  });

  it('accepts a valid init message with a canvas-like transferable', () => {
    expect(
      isValidControlMessage({
        type: 'init',
        config: { ...DEFAULT_SETTINGS },
        canvas: new MockOffscreenCanvas(),
        width: 640,
        height: 360,
        dpr: 2,
      })
    ).toBe(true);
  });

  it('rejects unsafe init cache budgets', () => {
    const base = {
      type: 'init',
      canvas: new MockOffscreenCanvas(),
      width: 640,
      height: 360,
      dpr: 1,
    };

    expect(
      isValidControlMessage({
        ...base,
        config: { ...DEFAULT_SETTINGS, emojiCacheMb: Number.NaN },
      })
    ).toBe(false);
    expect(
      isValidControlMessage({
        ...base,
        config: { ...DEFAULT_SETTINGS, textCacheMb: 21 },
      })
    ).toBe(false);
    expect(
      isValidControlMessage({
        ...base,
        config: { ...DEFAULT_SETTINGS, failedEmojiRetryMins: 61 },
      })
    ).toBe(false);
  });

  it('rejects malformed init dimensions and non-canvas payloads', () => {
    const base = {
      type: 'init',
      config: { ...DEFAULT_SETTINGS },
      canvas: new MockOffscreenCanvas(),
      width: 640,
      height: 360,
      dpr: 1,
    };

    for (const invalid of [
      { width: 0 },
      { width: Number.NaN },
      { height: Number.POSITIVE_INFINITY },
      { dpr: 0 },
      { dpr: -1 },
      { dpr: Number.NaN },
      { dpr: Number.POSITIVE_INFINITY },
      { dpr: '2' },
      { canvas: {} },
      { canvas: null },
    ]) {
      expect(isValidControlMessage({ ...base, ...invalid })).toBe(false);
    }
  });

  it('requires a finite positive numeric DPR for resize messages', () => {
    const base = { type: 'resize', width: 640, height: 360, dpr: 2 };

    expect(isValidControlMessage(base)).toBe(true);
    for (const dpr of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '2']) {
      expect(isValidControlMessage({ ...base, dpr })).toBe(false);
    }
    expect(isValidControlMessage({ ...base, width: 0 })).toBe(false);
    expect(isValidControlMessage({ ...base, height: 0 })).toBe(false);
  });

  it('accepts only bounded finite geometry-only updates', () => {
    const valid = {
      type: 'updateMessageGeometries',
      geometries: [{ id: 'message', width: 120, height: 40, translationHeight: 12 }],
    };
    expect(isValidControlMessage(valid)).toBe(true);
    for (const geometry of [
      { id: '', width: 120, height: 40 },
      { id: 'message', width: 0, height: 40 },
      { id: 'message', width: 120, height: Number.NaN },
      { id: 'message', width: 120, height: 40, translationHeight: -1 },
    ]) {
      expect(
        isValidControlMessage({ type: 'updateMessageGeometries', geometries: [geometry] })
      ).toBe(false);
    }
    expect(
      isValidControlMessage({
        type: 'updateMessageGeometries',
        geometries: Array.from({ length: MAX_STATS_MESSAGE_IDS + 1 }, () => valid.geometries[0]),
      })
    ).toBe(false);
    expect(
      isValidControlMessage({
        type: 'updateMessageGeometries',
        geometries: Array.from({ length: MAX_STATS_MESSAGE_IDS }, () => valid.geometries[0]),
      })
    ).toBe(true);
    for (const geometry of [null, 1, 'message']) {
      expect(
        isValidControlMessage({
          type: 'updateMessageGeometries',
          geometries: [geometry],
        })
      ).toBe(false);
    }
  });

  it('accepts manager messages through the guard and renderer', async () => {
    const renderer = initializeRenderer();
    const manager = createManager(renderer);

    manager.sendToWorker(makeMessage('backlog-message'), 'backlog-message');
    manager.sendToWorker(makeMessage('second-message'), 'second-message');
    await Promise.resolve();

    const internals = renderer as unknown as {
      pendingQueue: Array<{ id: string; priority: number }>;
      messageById: Map<string, { translatedText?: string }>;
      isUserPaused: boolean;
      applyPendingTranslations(): void;
    };
    expect(internals.pendingQueue).toMatchObject([
      { id: 'backlog-message', priority: -1 },
      { id: 'second-message', priority: -1 },
    ]);

    manager.sendTranslation('backlog-message', 'translated', {
      width: 180,
      height: 52,
      translationHeight: 18,
    });
    internals.applyPendingTranslations();
    expect(internals.messageById.get('backlog-message')?.translatedText).toBe('translated');
    expect(internals.messageById.get('backlog-message')).toMatchObject({
      width: 180,
      height: 52,
      translationHeight: 18,
    });

    manager.clearTranslations(() => ({ width: 96, height: 24, translationHeight: 0 }));
    internals.applyPendingTranslations();
    expect(internals.messageById.get('backlog-message')).toMatchObject({
      translatedText: null,
      width: 96,
      height: 24,
      translationHeight: 0,
    });

    manager.setUserPaused(true);
    expect(internals.isUserPaused).toBe(true);
  });

  it('accepts signed finite priority but rejects non-finite priority', () => {
    const message = {
      id: 'negative-priority',
      text: 'backlog',
      width: 100,
      height: 20,
      priority: -10,
    };

    expect(isValidControlMessage({ type: 'addMessages', messages: [message] })).toBe(true);
    expect(
      isValidControlMessage({
        type: 'addMessages',
        messages: [{ ...message, priority: Number.NEGATIVE_INFINITY }],
      })
    ).toBe(false);
  });

  it('validates updateTranslation fields', () => {
    expect(
      isValidControlMessage({
        type: 'updateTranslation',
        id: 'message',
        translatedText: 'text',
        width: 180,
        height: 52,
        translationHeight: 18,
      })
    ).toBe(true);
    expect(
      isValidControlMessage({
        type: 'updateTranslation',
        id: 'message',
        translatedText: '😀'.repeat(MAX_RENDER_FIELD_CODE_POINTS + 1),
        width: 180,
        height: 52,
        translationHeight: 18,
      })
    ).toBe(false);
    expect(
      isValidControlMessage({
        type: 'updateTranslation',
        id: 'message',
        translatedText: null,
        width: 100,
        height: 20,
        translationHeight: 0,
      })
    ).toBe(true);
    expect(
      isValidControlMessage({ type: 'updateTranslation', id: '', translatedText: 'text' })
    ).toBe(false);
    expect(
      isValidControlMessage({ type: 'updateTranslation', id: 'message', translatedText: 1 })
    ).toBe(false);
    for (const id of [1, '']) {
      expect(
        isValidControlMessage({
          type: 'updateTranslation',
          id,
          translatedText: 'text',
          width: 180,
          height: 52,
          translationHeight: 18,
        })
      ).toBe(false);
    }
    for (const geometry of [
      { width: 0, height: 52, translationHeight: 18 },
      { width: 180, height: Number.NaN, translationHeight: 18 },
      { width: 180, height: 52, translationHeight: -1 },
    ]) {
      expect(
        isValidControlMessage({
          type: 'updateTranslation',
          id: 'message',
          translatedText: 'text',
          ...geometry,
        })
      ).toBe(false);
    }
    for (const translationGeneration of [-1, 1.5, Number.NaN, '1']) {
      expect(
        isValidControlMessage({
          type: 'updateTranslation',
          id: 'message',
          translatedText: 'text',
          width: 180,
          height: 52,
          translationHeight: 18,
          translationGeneration,
        })
      ).toBe(false);
    }
  });

  it('validates setUserPaused fields', () => {
    expect(isValidControlMessage({ type: 'setUserPaused', paused: true })).toBe(true);
    expect(isValidControlMessage({ type: 'setUserPaused', paused: false })).toBe(true);
    expect(isValidControlMessage({ type: 'setUserPaused', paused: 'false' })).toBe(false);
    expect(isValidControlMessage({ type: 'setUserPaused' })).toBe(false);
  });

  it('accepts only explicit booleans for renderer pause messages', () => {
    expect(isValidControlMessage({ type: 'setPaused', paused: true })).toBe(true);
    expect(isValidControlMessage({ type: 'setPaused', paused: false })).toBe(true);
    for (const paused of [undefined, null, 0, 1, 'false']) {
      expect(isValidControlMessage({ type: 'setPaused', paused })).toBe(false);
    }
  });

  it('accepts stateless control messages', () => {
    for (const type of ['clearState', 'destroy', 'ping']) {
      expect(isValidControlMessage({ type })).toBe(true);
    }
    for (const epoch of [-1, 1.5, Number.NaN, '1']) {
      expect(isValidControlMessage({ type: 'clearState', epoch })).toBe(false);
    }
  });

  it('rejects prototype-like keys in config updates', () => {
    const prototypePayload = JSON.parse('{"__proto__":{"polluted":true}}') as Record<
      string,
      unknown
    >;

    expect(isValidControlMessage({ type: 'updateConfig', config: prototypePayload })).toBe(false);
    expect(
      isValidControlMessage({
        type: 'updateConfig',
        config: { constructor: { prototype: { polluted: true } } },
      })
    ).toBe(false);
    expect(isValidControlMessage({ type: 'updateConfig', config: { prototype: {} } })).toBe(false);
  });

  it('accepts only the two card layouts when an update includes the preference', () => {
    for (const superChatLayout of ['stacked', 'wide']) {
      expect(isValidControlMessage({ type: 'updateConfig', config: { superChatLayout } })).toBe(
        true
      );
    }
    for (const superChatLayout of ['ribbon', '', null, false, 1, {}]) {
      expect(isValidControlMessage({ type: 'updateConfig', config: { superChatLayout } })).toBe(
        false
      );
    }
  });

  it('rejects non-finite and out-of-policy resource settings', () => {
    expect(isValidControlMessage({ type: 'updateConfig', config: { opacity: 0.75 } })).toBe(true);
    expect(
      isValidControlMessage({
        type: 'updateConfig',
        config: { emojiCacheMb: Number.POSITIVE_INFINITY },
      })
    ).toBe(false);
    expect(isValidControlMessage({ type: 'updateConfig', config: { textCacheMb: 21 } })).toBe(
      false
    );
    expect(isValidControlMessage({ type: 'updateConfig', config: { queueMaxSize: 1001 } })).toBe(
      false
    );
    expect(isValidControlMessage({ type: 'updateConfig', config: null })).toBe(false);
    expect(isValidControlMessage({ type: 'updateConfig', config: { emojiCacheMb: '8' } })).toBe(
      false
    );
    expect(isValidControlMessage({ type: 'updateConfig', config: { opacity: -0.1 } })).toBe(false);
    for (const translationGeneration of [-1, 1.5, Number.NaN, '1']) {
      expect(
        isValidControlMessage({
          type: 'updateConfig',
          config: { translationGeneration },
        })
      ).toBe(false);
    }
  });

  it('accepts only finite supported lane-density factors', () => {
    for (const factor of [0.5, 0.75, 1]) {
      expect(isValidControlMessage({ type: 'laneDensity', factor })).toBe(true);
    }
    for (const factor of [Number.NaN, Number.POSITIVE_INFINITY, 0, 0.49, 1.01, '0.5']) {
      expect(isValidControlMessage({ type: 'laneDensity', factor })).toBe(false);
    }
  });

  it('requires snapshot request IDs to be non-negative safe integers', () => {
    expect(isValidControlMessage({ type: 'snapshotMessages', requestId: 0 })).toBe(true);
    expect(isValidControlMessage({ type: 'snapshotMessages', requestId: 42 })).toBe(true);
    for (const requestId of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isValidControlMessage({ type: 'snapshotMessages', requestId })).toBe(false);
    }
    for (const epoch of [-1, 1.5, Number.NaN, '1']) {
      expect(isValidControlMessage({ type: 'snapshotMessages', requestId: 0, epoch })).toBe(false);
    }
  });

  it('bounds addMessages batches before the renderer iterates them', () => {
    const message = {
      id: 'bounded-message',
      text: 'hello',
      width: 100,
      height: 20,
      priority: 0,
    };

    expect(
      isValidControlMessage({ type: 'addMessages', messages: Array(1000).fill(message) })
    ).toBe(true);
    expect(
      isValidControlMessage({ type: 'addMessages', messages: Array(1001).fill(message) })
    ).toBe(false);
    for (const epoch of [-1, 1.5, Number.NaN, '1']) {
      expect(isValidControlMessage({ type: 'addMessages', messages: [message], epoch })).toBe(
        false
      );
    }
  });

  it('rejects malformed addMessages containers and required fields', () => {
    const message = {
      id: 'message',
      text: 'hello',
      width: 100,
      height: 20,
      priority: 0,
    };

    for (const messages of [undefined, null, {}, 'message']) {
      expect(isValidControlMessage({ type: 'addMessages', messages })).toBe(false);
    }
    for (const invalidMessage of [
      null,
      { ...message, id: '' },
      { ...message, id: 1 },
      { ...message, text: 1 },
      { ...message, width: -1 },
      { ...message, width: Number.NaN },
      { ...message, height: -1 },
      { ...message, height: Number.POSITIVE_INFINITY },
      { ...message, priority: Number.NaN },
    ]) {
      expect(isValidControlMessage({ type: 'addMessages', messages: [invalidMessage] })).toBe(
        false
      );
    }
  });

  it('applies the shared text and segment admission limits to Worker messages', () => {
    const base = {
      id: 'resource-bounded',
      width: 100,
      height: 20,
      priority: 0,
    };
    const exactBody = '😀'.repeat(MAX_RENDER_FIELD_CODE_POINTS);
    expect(
      isValidControlMessage({
        type: 'addMessages',
        messages: [
          {
            ...base,
            text: exactBody,
            content: [{ type: 'text', content: exactBody }],
          },
        ],
      })
    ).toBe(true);
    expect(
      isValidControlMessage({
        type: 'addMessages',
        messages: [{ ...base, text: `${exactBody}😀` }],
      })
    ).toBe(false);

    const segment = { type: 'emoji', content: '', emojiAlt: ':x:' };
    expect(
      isValidControlMessage({
        type: 'addMessages',
        messages: [
          {
            ...base,
            text: '',
            content: Array.from({ length: MAX_RENDER_CONTENT_SEGMENTS }, () => segment),
          },
        ],
      })
    ).toBe(true);
    expect(
      isValidControlMessage({
        type: 'addMessages',
        messages: [
          {
            ...base,
            text: '',
            content: Array.from({ length: MAX_RENDER_CONTENT_SEGMENTS + 1 }, () => segment),
          },
        ],
      })
    ).toBe(false);
  });

  it('rejects non-string canonicalText before admitting a Worker message', () => {
    const base = { id: 'canonical', text: 'display', width: 100, height: 20, priority: 0 };
    expect(
      isValidControlMessage({
        type: 'addMessages',
        messages: [{ ...base, canonicalText: 'accepted source' }],
      })
    ).toBe(true);
    for (const canonicalText of [null, ['A'.repeat(4096), 'B'.repeat(4096)], 42, {}]) {
      expect(
        isValidControlMessage({
          type: 'addMessages',
          messages: [{ ...base, canonicalText }],
        })
      ).toBe(false);
    }
  });

  it('accepts the exact Worker stats ID limit and rejects one entry beyond it', () => {
    const exactLimitIds = messageIds(MAX_STATS_MESSAGE_IDS);
    expect(
      isValidWorkerStatsMessage(
        validStats({
          activeMessages: exactLimitIds.length,
          activeMessageIds: exactLimitIds,
        })
      )
    ).toBe(true);

    const overLimitIds = [...exactLimitIds, 'over-limit'];
    expect(
      isValidWorkerStatsMessage(
        validStats({
          activeMessages: overLimitIds.length,
          activeMessageIds: overLimitIds,
        })
      )
    ).toBe(false);
  });

  it('requires Worker stats arrays and non-empty string IDs', () => {
    expect(isValidWorkerStatsMessage(validStats())).toBe(true);
    for (const invalid of [
      validStats({ activeMessageIds: { length: 0, every: () => true } }),
      validStats({ activeMessages: 1, activeMessageIds: [''] }),
      validStats({ pendingQueueDepth: 1, pendingMessageIds: [1] }),
      validStats({ activeMessages: -1 }),
      validStats({ pendingQueueDepth: -1 }),
    ]) {
      expect(isValidWorkerStatsMessage(invalid)).toBe(false);
    }
  });

  it('bounds presented counters and recovery presentation flags', () => {
    for (const totalPresentationUnknown of [-1, 0.5, '1', 2]) {
      const totals = { totalRendered: 2, totalPresented: 1, totalPresentationUnknown };
      expect(isValidWorkerStatsMessage(validStats(totals))).toBe(false);
      expect(isValidWorkerMessageSnapshot(validSnapshot(totals))).toBe(false);
    }
    const totals = { totalRendered: 2, totalPresented: 1, totalPresentationUnknown: 1 };
    expect(isValidWorkerStatsMessage(validStats(totals))).toBe(true);
    expect(isValidWorkerMessageSnapshot(validSnapshot(totals))).toBe(true);
    expect(isValidWorkerStatsMessage(validStats({ totalRendered: 2, totalPresented: 1 }))).toBe(
      true
    );
    expect(isValidWorkerStatsMessage(validStats({ totalRendered: 1, totalPresented: 2 }))).toBe(
      false
    );
    expect(
      isValidWorkerMessageSnapshot(validSnapshot({ totalRendered: 2, totalPresented: 1 }))
    ).toBe(true);
    expect(
      isValidWorkerMessageSnapshot(validSnapshot({ totalRendered: 1, totalPresented: 2 }))
    ).toBe(false);
    expect(
      isValidWorkerMessageSnapshot(
        snapshotWithMotion({
          activeMotions: [validMotion({ wasPresented: true })],
        })
      )
    ).toBe(true);
    expect(
      isValidWorkerMessageSnapshot(
        snapshotWithMotion({
          activeMotions: [validMotion({ wasPresented: 'yes' })],
        })
      )
    ).toBe(false);
    for (const [wasPresented, hasUndrawnPayload, accepted] of [
      [true, true, true],
      [false, true, false],
      [true, 'yes', false],
    ]) {
      expect(
        isValidWorkerMessageSnapshot(
          snapshotWithMotion({ activeMotions: [validMotion({ wasPresented, hasUndrawnPayload })] })
        )
      ).toBe(accepted);
    }
  });

  it('validates drop-reason totals and rejects malformed reason records', () => {
    expect(isValidWorkerStatsMessage(validStats({ dropReasons: {} }))).toBe(true);
    expect(
      isValidWorkerStatsMessage(
        validStats({
          totalDrops: 1,
          dropReasons: { queue_priority: 1 },
        })
      )
    ).toBe(true);
    for (const dropReasons of [null, [], { unknown: 0 }, { queue_priority: -1 }]) {
      expect(isValidWorkerStatsMessage(validStats({ dropReasons }))).toBe(false);
    }
    expect(isValidWorkerStatsMessage(validStats({ dropReasons: { queue_priority: 1 } }))).toBe(
      false
    );
  });

  it('accepts exact batch receipt limits and rejects malformed receipts', () => {
    const receipt = {
      type: 'batchReceipt',
      epoch: 0,
      batchSequence: 1,
      pendingQueueDepth: MAX_ADD_MESSAGES_PER_BATCH,
      admittedMessages: MAX_ADD_MESSAGES_PER_BATCH,
      outcomes: Array.from({ length: MAX_ADD_MESSAGES_PER_BATCH }, (_, index) => ({
        id: String(index),
        accepted: true,
      })),
      minimumPendingPriority: null,
    };
    expect(isValidWorkerBatchReceipt(receipt)).toBe(true);
    expect(isValidWorkerBatchReceipt(null)).toBe(false);
    expect(isValidWorkerBatchReceipt({ ...receipt, type: 'stats' })).toBe(false);
    expect(
      isValidWorkerBatchReceipt({
        ...receipt,
        pendingQueueDepth: MAX_ADD_MESSAGES_PER_BATCH + 1,
      })
    ).toBe(false);
    expect(
      isValidWorkerBatchReceipt({
        ...receipt,
        admittedMessages: MAX_ADD_MESSAGES_PER_BATCH + 1,
      })
    ).toBe(false);
  });

  it('rejects missing input slots in full and partial admission outcomes', () => {
    const prefix = {
      type: 'batchAdmissionPrefix',
      epoch: 0,
      batchSequence: 1,
      outcomes: [{ id: 'refused', accepted: false }],
    };
    expect(isValidWorkerBatchAdmissionPrefix(prefix)).toBe(true);
    prefix.outcomes.length = 2;
    expect(isValidWorkerBatchAdmissionPrefix(prefix)).toBe(false);
    expect(
      isValidWorkerBatchReceipt({
        ...prefix,
        type: 'batchReceipt',
        pendingQueueDepth: 1,
        admittedMessages: 0,
        minimumPendingPriority: 2,
      })
    ).toBe(false);
  });

  it('requires an epoch-bearing clear-state acknowledgement', () => {
    expect(isValidWorkerClearStateAck({ type: 'clearStateAck', epoch: 0 })).toBe(true);
    expect(isValidWorkerClearStateAck(null)).toBe(false);
    expect(isValidWorkerClearStateAck({ type: 'stats', epoch: 0 })).toBe(false);
    expect(isValidWorkerClearStateAck({ type: 'clearStateAck', epoch: -1 })).toBe(false);
  });

  it('rejects wrong Worker output discriminators', () => {
    expect(isValidWorkerStatsMessage({ ...validStats(), type: 'messageSnapshot' })).toBe(false);
    expect(isValidWorkerErrorMessage({ type: 'stats', error: 'failed' })).toBe(false);
    expect(isValidWorkerErrorMessage(null)).toBe(false);
    expect(isValidWorkerMessageSnapshot({ ...validSnapshot(), type: 'stats' })).toBe(false);
  });

  it('bounds snapshot ID arrays and rejects malformed IDs', () => {
    const exactLimitIds = messageIds(MAX_STATS_MESSAGE_IDS);
    expect(isValidWorkerMessageSnapshot(validSnapshot({ activeMessageIds: exactLimitIds }))).toBe(
      true
    );
    expect(
      isValidWorkerMessageSnapshot(
        validSnapshot({ activeMessageIds: [...exactLimitIds, 'over-limit'] })
      )
    ).toBe(false);
    expect(isValidWorkerMessageSnapshot(validSnapshot({ pendingMessageIds: [''] }))).toBe(false);
    expect(isValidWorkerMessageSnapshot(validSnapshot({ pendingMessageIds: [1] }))).toBe(false);
    expect(
      isValidWorkerMessageSnapshot(
        validSnapshot({ pendingMessageIds: { length: 0, every: () => true } })
      )
    ).toBe(false);
    for (const epoch of [-1, 1.5, Number.NaN, '1']) {
      expect(isValidWorkerMessageSnapshot(validSnapshot({ epoch }))).toBe(false);
    }
  });

  it('validates bounded, unique active motion for IDs in the same snapshot epoch', () => {
    const motion = {
      id: 'active',
      mode: 'scroll',
      startX: 640,
      width: 120,
      height: 24,
      y: 20,
      laneIndex: 1,
      laneSlotCount: 1,
      durationMs: 5_000,
      startEpochMs: 1_000,
      fadeStartEpochMs: 1_000,
      speedTier: 1,
    };
    const motionSnapshot = {
      capturedAtEpochMs: 1_500,
      effectiveNowEpochMs: 1_400,
      isPaused: true,
      viewportWidthPx: 640,
      exitPaddingPx: 100,
      activeMotions: [motion],
    };
    const valid = validSnapshot({ epoch: 2, activeMessageIds: ['active'], motionSnapshot });
    expect(isValidWorkerMessageSnapshot(valid)).toBe(true);
    expect(
      isValidWorkerMessageSnapshot(
        validSnapshot({
          activeMessageIds: ['active'],
          motionSnapshot,
        })
      )
    ).toBe(false);
    expect(
      isValidWorkerMessageSnapshot({
        ...valid,
        motionSnapshot: { ...motionSnapshot, activeMotions: [motion, motion] },
      })
    ).toBe(false);
    expect(
      isValidWorkerMessageSnapshot({
        ...valid,
        motionSnapshot: { ...motionSnapshot, activeMotions: [{ ...motion, id: 'unknown' }] },
      })
    ).toBe(false);
    expect(
      isValidWorkerMessageSnapshot({
        ...valid,
        motionSnapshot: { ...motionSnapshot, activeMotions: [{ ...motion, durationMs: NaN }] },
      })
    ).toBe(false);
    expect(
      isValidWorkerMessageSnapshot({
        ...valid,
        motionSnapshot: { ...motionSnapshot, activeMotions: [{ ...motion, trackDrops: 'no' }] },
      })
    ).toBe(false);
    expect(
      isValidWorkerMessageSnapshot({
        ...valid,
        motionSnapshot: { ...motionSnapshot, effectiveNowEpochMs: 1_600 },
      })
    ).toBe(false);
    expect(isValidWorkerMessageSnapshot(validSnapshot())).toBe(true);
  });

  it('accepts each supported motion mode and rejects unsupported or malformed entries', () => {
    for (const mode of ['scroll', 'reverse', 'top', 'bottom']) {
      expect(
        isValidWorkerMessageSnapshot(
          snapshotWithMotion({
            activeMotions: [validMotion({ mode })],
          })
        )
      ).toBe(true);
    }
    for (const motion of [
      null,
      1,
      validMotion({ id: 1 }),
      validMotion({ id: '' }),
      validMotion({ mode: '' }),
      validMotion({ mode: 'diagonal' }),
    ]) {
      expect(
        isValidWorkerMessageSnapshot(
          snapshotWithMotion({
            activeMotions: [motion],
          })
        )
      ).toBe(false);
    }
  });

  it('accepts exact motion bounds but rejects values just outside them', () => {
    const maximum = validMotion({
      startX: -1_000_000,
      width: 1_000_000,
      height: 1_000_000,
      y: -1_000_000,
      laneIndex: 16_384,
      laneSlotCount: 16_384,
      durationMs: 1_000_000,
      startEpochMs: Number.MAX_SAFE_INTEGER,
      fadeStartEpochMs: Number.MAX_SAFE_INTEGER,
      speedTier: 3,
    });
    const snapshot = snapshotWithMotion({
      capturedAtEpochMs: Number.MAX_SAFE_INTEGER,
      effectiveNowEpochMs: Number.MAX_SAFE_INTEGER,
      viewportWidthPx: 1_000_000,
      exitPaddingPx: 1_000_000,
      activeMotions: [maximum],
    });
    expect(isValidWorkerMessageSnapshot(snapshot)).toBe(true);
    for (const invalid of [
      { startX: 1_000_001 },
      { width: 1_000_001 },
      { height: 1_000_001 },
      { y: -1_000_001 },
      { laneIndex: 16_385 },
      { laneSlotCount: 0 },
      { laneSlotCount: 16_385 },
      { durationMs: 1_000_001 },
      { speedTier: 4 },
    ]) {
      expect(
        isValidWorkerMessageSnapshot(
          snapshotWithMotion({
            activeMotions: [validMotion(invalid)],
          })
        )
      ).toBe(false);
    }
  });

  it('rejects duplicate motion IDs even when the active ID list has enough entries', () => {
    const snapshot = validSnapshot({
      epoch: 2,
      activeMessageIds: ['active', 'other'],
      motionSnapshot: validMotionSnapshot({ activeMotions: [validMotion(), validMotion()] }),
    });
    expect(isValidWorkerMessageSnapshot(snapshot)).toBe(false);
  });

  it('validates snapshot clocks, geometry, pause state, and motion-list size', () => {
    for (const invalid of [
      null,
      [],
      validMotionSnapshot({ capturedAtEpochMs: Number.NaN, effectiveNowEpochMs: 0 }),
      validMotionSnapshot({ effectiveNowEpochMs: Number.NaN }),
      validMotionSnapshot({ effectiveNowEpochMs: 1_501 }),
      validMotionSnapshot({ isPaused: 'true' }),
      validMotionSnapshot({ viewportWidthPx: 1_000_001 }),
      validMotionSnapshot({ exitPaddingPx: 1_000_001 }),
    ]) {
      expect(
        isValidWorkerMessageSnapshot(
          validSnapshot({
            epoch: 2,
            activeMessageIds: ['active'],
            motionSnapshot: invalid,
          })
        )
      ).toBe(false);
    }

    const ids = messageIds(MAX_STATS_MESSAGE_IDS);
    const motions = ids.map((id) => validMotion({ id }));
    expect(
      isValidWorkerMessageSnapshot(
        validSnapshot({
          epoch: 2,
          activeMessageIds: ids,
          motionSnapshot: validMotionSnapshot({ activeMotions: motions }),
        })
      )
    ).toBe(true);
  });

  it('requires every snapshot identity field with safe integer counters', () => {
    for (const invalid of [
      { ...validSnapshot(), requestId: -1 },
      { ...validSnapshot(), requestId: 1.5 },
      { ...validSnapshot(), requestId: Number.NaN },
      { ...validSnapshot(), processedBatchSequence: -1 },
      { ...validSnapshot(), processedBatchSequence: 1.5 },
      { ...validSnapshot(), processedBatchSequence: Number.POSITIVE_INFINITY },
      {
        type: 'messageSnapshot',
        activeMessageIds: [],
        pendingMessageIds: [],
        processedBatchSequence: 0,
      },
      { type: 'messageSnapshot', requestId: 0, pendingMessageIds: [], processedBatchSequence: 0 },
      { type: 'messageSnapshot', requestId: 0, activeMessageIds: [], processedBatchSequence: 0 },
      { type: 'messageSnapshot', requestId: 0, activeMessageIds: [], pendingMessageIds: [] },
    ]) {
      expect(isValidWorkerMessageSnapshot(invalid)).toBe(false);
    }
  });

  it('accepts boolean drop tracking and rejects non-boolean values', () => {
    const message = {
      id: 'drop-tracking',
      text: 'hello',
      width: 100,
      height: 20,
      priority: 0,
    };
    expect(
      isValidControlMessage({
        type: 'addMessages',
        messages: [
          { ...message, trackDrops: true },
          { ...message, trackDrops: false },
        ],
      })
    ).toBe(true);
    expect(
      isValidControlMessage({
        type: 'addMessages',
        messages: [{ ...message, trackDrops: 'false' }],
      })
    ).toBe(false);
  });
});
