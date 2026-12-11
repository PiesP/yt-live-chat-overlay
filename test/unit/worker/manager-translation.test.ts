// SPDX-License-Identifier: MIT

import type { ChatMessage, OverlaySettings } from '@app-types';
import { CanvasRenderer } from '@renderer/canvas-renderer';
import { RenderWorkerManager } from '@renderer/worker/manager';
import { DEFAULT_SETTINGS } from '@settings/schema';
import type { ObservabilityReporter } from '@util/observability';
import { describe, expect, it, vi } from 'vite-plus/test';

function setupTranslation() {
  const settings: OverlaySettings = {
    ...DEFAULT_SETTINGS,
    translationEnabled: true,
    translationSource: 'en',
  };
  const geometry = { width: 100, height: 30, translationHeight: 10 };
  const original = { id: 'same-id', kind: 'text', authorType: 'normal', timestamp: 1 } as const;
  const makeMessage = (text: string) => ({
    ...original,
    text,
    content: [{ type: 'text' as const, content: text }],
  });
  const message = makeMessage('original');
  const replace = (text: string) => ({ ...makeMessage(text), actionType: 'replace' as const });
  const originalResult = Promise.withResolvers<string>();
  const replacementResult = Promise.withResolvers<string>();
  const translate = vi.fn((text: string, _options: { signal: AbortSignal }) =>
    text === message.text ? originalResult.promise : replacementResult.promise
  );
  const renderer = Object.assign(Object.create(CanvasRenderer.prototype), {
    settings,
    translationConfigurationGeneration: 0,
    workerTranslationOwners: new Map(),
    translationService: { isEnabled: true, translate },
    estimateTranslatedDimensions: () => geometry,
  }) as {
    workerManager: RenderWorkerManager;
    cancelWorkerTranslation(id: string, message: ChatMessage): void;
    prefetchAndTranslateForWorker(message: ChatMessage, id: string): void;
  };
  const dispatched = vi.fn((message: ChatMessage, id: string) =>
    renderer.prefetchAndTranslateForWorker(message, id)
  );
  const released = vi.fn((message: ChatMessage, id: string) =>
    renderer.cancelWorkerTranslation(id, message)
  );
  const manager = new RenderWorkerManager({
    settings,
    observability: {
      updateActiveMessages: vi.fn(),
      updateQueueDepth: vi.fn(),
      updateLaneUtilization: vi.fn(),
    } as unknown as ObservabilityReporter,
    estimateDimensions: () => ({ width: 80, height: 20 }),
    estimateTranslatedDimensions: () => geometry,
    getMessagePriority: () => 0,
    getEffectiveSpeedPxPerSec: () => 100,
    onMessageDispatched: dispatched,
    onMessageReleased: released,
  });
  renderer.workerManager = manager;
  const state = manager as unknown as {
    worker: Worker | null;
    scheduleResizeRemeasure(worker: Worker): void;
    pruneSentMessages(active: string[], pending: string[], processed: number): void;
  };
  const sent: Array<{ type: string; translatedText?: string }> = [];
  let refuseBatch = false;
  const worker = Object.assign(new EventTarget(), {
    postMessage(packet: (typeof sent)[number]) {
      if (refuseBatch && packet.type === 'addMessages') throw new Error('Batch post refused');
      sent.push(structuredClone(packet));
    },
    terminate: vi.fn(),
  }) as unknown as Worker;
  state.worker = worker;
  manager.setActive(true);
  return {
    manager,
    message,
    replace,
    originalResult,
    replacementResult,
    translate,
    dispatched,
    released,
    sent,
    refuseBatch: () => (refuseBatch = true),
    resize: () => state.scheduleResizeRemeasure(worker),
    pruneOriginal: () => state.pruneSentMessages([], [], 1),
    destroy: () => {
      manager.destroy();
      worker.dispatchEvent(new MessageEvent('message', { data: { type: 'ack' } }));
    },
  };
}

describe('Worker translation ownership across replacement posts', () => {
  it.each(['while staged', 'after refusal', 'previously cached'])(
    'keeps the original translation on post refusal when it completes %s',
    async (timing) => {
      const fixture = setupTranslation();
      const { manager, message, originalResult, replace, translate, sent, dispatched, released } =
        fixture;
      try {
        manager.sendToWorker(message);
        await Promise.resolve();
        const signal = translate.mock.calls[0]?.[1].signal;
        expect(signal).toBeDefined();
        if (timing === 'previously cached') {
          originalResult.resolve('original translation');
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (timing === 'while staged') originalResult.resolve('original translation');

        fixture.refuseBatch();
        manager.sendToWorker(replace('first edit'));
        manager.sendToWorker(replace('latest edit'));
        await Promise.resolve();
        if (timing === 'after refusal') originalResult.resolve('original translation');
        await Promise.resolve();
        fixture.resize();
        await Promise.resolve();

        expect(signal?.aborted).toBe(false);
        expect(dispatched.mock.calls).toEqual([[message, message.id]]);
        expect(released).not.toHaveBeenCalledWith(message, message.id);
        expect(sent.filter(({ type }) => type === 'updateTranslation')).toEqual([
          expect.objectContaining({ id: message.id, translatedText: 'original translation' }),
        ]);
        expect(sent.at(-1)).toEqual({
          type: 'updateMessageGeometries',
          geometries: [{ id: message.id, width: 100, height: 30, translationHeight: 10 }],
        });
      } finally {
        fixture.destroy();
      }
    }
  );

  it('retires the posted owner once when the latest coalesced edit posts', async () => {
    const fixture = setupTranslation();
    const { manager, message, replace, originalResult, replacementResult, sent, translate } =
      fixture;
    try {
      manager.sendToWorker(message);
      await Promise.resolve();
      const originalSignal = translate.mock.calls[0]?.[1].signal;
      const replacement = replace('latest edit');
      manager.sendToWorker(replace('first edit'));
      manager.sendToWorker(replacement);
      expect(originalSignal?.aborted).toBe(false);
      await Promise.resolve();

      expect(originalSignal?.aborted).toBe(true);
      expect(fixture.released.mock.calls.filter(([released]) => released === message)).toEqual([
        [message, message.id],
      ]);
      expect(fixture.dispatched.mock.calls).toEqual([
        [message, message.id],
        [replacement, message.id],
      ]);
      originalResult.resolve('late original');
      await Promise.resolve();
      replacementResult.resolve('replacement translation');
      await Promise.resolve();
      expect(sent.filter(({ type }) => type === 'updateTranslation')).toEqual([
        expect.objectContaining({ id: message.id, translatedText: 'replacement translation' }),
      ]);
    } finally {
      fixture.destroy();
    }
  });

  it('clears the posted translation while a replacement is staged', async () => {
    const fixture = setupTranslation();
    const { manager, message, replace, originalResult, sent } = fixture;
    try {
      manager.sendToWorker(message);
      await Promise.resolve();
      originalResult.resolve('original translation');
      await Promise.resolve();
      fixture.refuseBatch();
      manager.sendToWorker(replace('staged edit'));

      const estimate = vi.fn(() => ({ width: 80, height: 20, translationHeight: 0 }));
      manager.clearTranslations(estimate, 1);
      expect(estimate.mock.calls).toEqual([[message]]);
      expect(sent.at(-1)).toMatchObject({
        type: 'updateTranslation',
        translatedText: null,
        translationGeneration: 1,
      });
      fixture.resize();
      await Promise.resolve();
      expect(sent.at(-1)).toEqual({
        type: 'updateMessageGeometries',
        geometries: [{ id: message.id, width: 80, height: 20 }],
      });
    } finally {
      fixture.destroy();
    }
  });

  it('skips dispatch when the release callback synchronously clears the posted edit', async () => {
    const fixture = setupTranslation();
    const { manager, message, replace, translate, dispatched } = fixture;
    try {
      manager.sendToWorker(message);
      await Promise.resolve();
      const signal = translate.mock.calls[0]?.[1].signal;
      expect(signal).toBeDefined();
      signal?.addEventListener('abort', () => manager.clearState(), { once: true });
      const edit = replace('cleared edit');
      manager.sendToWorker(edit);
      await Promise.resolve();

      expect(manager.isCurrentMessage(edit.id, edit)).toBe(false);
      expect(dispatched.mock.calls).toEqual([[message, message.id]]);
      expect(translate).toHaveBeenCalledOnce();
    } finally {
      fixture.destroy();
    }
  });

  it.each(['clear', 'destroy', 'fallback', 'prune'] as const)(
    'releases the original once when %s retires it during staging',
    async (operation) => {
      const fixture = setupTranslation();
      const { manager, message, replace, translate, originalResult, sent, released } = fixture;
      try {
        manager.sendToWorker(message);
        await Promise.resolve();
        const replacement = replace('staged edit');
        manager.sendToWorker(replacement);
        expect(released).not.toHaveBeenCalled();

        switch (operation) {
          case 'clear':
            manager.clearState();
            break;
          case 'destroy':
            fixture.destroy();
            break;
          case 'fallback':
            manager.setActive(false);
            await expect(manager.snapshotMessages(0)).resolves.toMatchObject([
              { message: replacement },
            ]);
            break;
          case 'prune':
            fixture.pruneOriginal();
            fixture.refuseBatch();
            break;
        }
        originalResult.resolve('retired translation');
        await Promise.resolve();
        expect(translate.mock.calls[0]?.[1].signal.aborted).toBe(true);
        expect(released.mock.calls.filter(([retired]) => retired === message)).toEqual([
          [message, message.id],
        ]);
        expect(manager.isCurrentMessage(message.id, message)).toBe(false);
        expect(sent.filter(({ type }) => type === 'updateTranslation')).toEqual([]);
      } finally {
        fixture.destroy();
      }
    }
  );
});
