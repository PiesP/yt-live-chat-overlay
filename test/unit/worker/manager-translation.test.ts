// SPDX-License-Identifier: MIT

import type { ChatMessage, OverlaySettings } from '@app-types';
import { CanvasRenderer } from '@renderer/canvas-renderer';
import { RenderWorkerManager } from '@renderer/worker/manager';
import type { WorkerBatchReceipt } from '@renderer/worker/types';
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
  let failedMeasurement: ChatMessage | undefined;
  const manager = new RenderWorkerManager({
    settings,
    observability: {
      updateActiveMessages: vi.fn(),
      updateQueueDepth: vi.fn(),
      updateLaneUtilization: vi.fn(),
    } as unknown as ObservabilityReporter,
    estimateDimensions: (entry) => {
      if (entry === failedMeasurement) throw new Error('measurement failed');
      return { width: 80, height: 20 };
    },
    estimateTranslatedDimensions: () => geometry,
    getMessagePriority: () => 0,
    getEffectiveSpeedPxPerSec: () => 100,
    onMessageDispatched: dispatched,
    onMessageReleased: released,
  });
  renderer.workerManager = manager;
  const state = manager as unknown as {
    worker: Worker | null;
    flushBatch(): void;
    applyBatchReceipt(receipt: WorkerBatchReceipt): void;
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
    flush: () => state.flushBatch(),
    settleOriginal: (accepted: boolean) =>
      state.applyBatchReceipt({
        type: 'batchReceipt',
        epoch: 0,
        batchSequence: 1,
        outcomes: [{ id: message.id, accepted }],
        pendingQueueDepth: accepted ? 1 : settings.queueMaxSize,
        minimumPendingPriority: accepted ? 0 : 200,
        admittedMessages: accepted ? 1 : 0,
      }),
    failMeasurement: (entry: ChatMessage) => {
      failedMeasurement = entry;
    },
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
  it.each([true, false, undefined])(
    'settles the posted owner while its edit is staged (accepted %s)',
    async (accepted) => {
      const retained = accepted !== false;
      const fixture = setupTranslation();
      const { manager, message, replace, sent, released, originalResult } = fixture;
      const edit = replace('never transferred');
      try {
        manager.sendToWorker(message);
        fixture.flush();
        const signal = fixture.translate.mock.calls[0]?.[1].signal;
        manager.sendToWorker(edit);
        if (accepted !== undefined) fixture.settleOriginal(accepted);
        expect(manager.isCurrentMessage(message.id, message)).toBe(retained);
        expect(signal?.aborted).toBe(!retained);

        fixture.refuseBatch();
        fixture.flush();
        originalResult.resolve('original translation');
        await Promise.resolve();
        await Promise.resolve();
        expect(manager.isCurrentMessage(message.id, message)).toBe(retained);
        expect(manager.isCurrentMessage(message.id, edit)).toBe(false);
        expect(sent.filter(({ type }) => type === 'updateTranslation')).toHaveLength(
          retained ? 1 : 0
        );
        expect(released.mock.calls.map(([entry]) => entry)).toEqual(
          retained ? [edit] : [message, edit]
        );
        await expect(manager.snapshotMessages(0)).resolves.toEqual(
          retained ? [{ message, trackDrops: true, presentationAccounting: 'unknown' }] : []
        );
      } finally {
        fixture.destroy();
      }
    }
  );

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

  it.each(['inspect', 'throw', 'clear', 'destroy', 'replace again', 'measurement'] as const)(
    'restores the entire rejected batch before release callbacks (%s)',
    async (action) => {
      const fixture = setupTranslation();
      const { manager, message, replace, released, dispatched, flush } = fixture;
      const peer = { ...message, id: 'peer' };
      const first = replace('first rejected edit');
      const second = { ...replace('second rejected edit'), id: peer.id };
      const retry = { ...replace('reentrant edit'), id: peer.id };
      const observations: boolean[] = [];
      try {
        manager.sendToWorker(message);
        manager.sendToWorker(peer);
        await Promise.resolve();
        const signals = fixture.translate.mock.calls.map(([, options]) => options.signal);
        expect(signals).toHaveLength(2);
        if (action === 'measurement') {
          fixture.failMeasurement(second);
        } else {
          fixture.refuseBatch();
        }
        released.mockImplementationOnce(() => {
          // Read through the public owner lookup before allowing reentrant work.
          observations.push(
            manager.isCurrentMessage(message.id, message),
            manager.isCurrentMessage(peer.id, peer),
            manager.isCurrentMessage(first.id, first),
            manager.isCurrentMessage(second.id, second)
          );
          if (action === 'throw') throw new Error('release notification failed');
          if (action === 'clear') manager.clearState();
          if (action === 'destroy') fixture.destroy();
          if (action === 'replace again') manager.sendToWorker(retry);
        });
        manager.sendToWorker(first);
        manager.sendToWorker(second);
        expect(flush).not.toThrow();
        await Promise.resolve();

        expect(observations).toEqual([true, true, false, false]);
        expect(dispatched.mock.calls.map(([entry]) => entry)).toEqual([message, peer]);
        const retired = action === 'clear' || action === 'destroy';
        expect(signals.map((signal) => signal.aborted)).toEqual([retired, retired]);
        for (const original of [message, peer]) {
          expect(manager.isCurrentMessage(original.id, original)).toBe(!retired);
        }
        const attempts = action === 'replace again' ? [first, second, retry] : [first, second];
        const expected = retired ? [...attempts, message, peer] : attempts;
        expect(released).toHaveBeenCalledTimes(expected.length);
        for (const item of expected) {
          expect(released.mock.calls.filter(([entry]) => entry === item)).toHaveLength(1);
        }
        expect(fixture.sent.filter(({ type }) => type === 'addMessages')).toHaveLength(1);
      } finally {
        if (action !== 'destroy' || manager.isActive) fixture.destroy();
      }
    }
  );

  it.each(['clear', 'destroy', 'new edit', 'throw'] as const)(
    'commits the coalesced edit before notifying a superseded local owner (%s)',
    async (action) => {
      const fixture = setupTranslation();
      const { manager, message, replace, released, dispatched } = fixture;
      const first = replace('superseded edit');
      const second = replace('next edit');
      const latest = replace('reentrant edit');
      try {
        manager.sendToWorker(message);
        await Promise.resolve();
        manager.sendToWorker(first);
        released.mockImplementationOnce(() => {
          if (action === 'throw') throw new Error('release notification failed');
          if (action === 'clear') manager.clearState();
          if (action === 'destroy') fixture.destroy();
          if (action === 'new edit') manager.sendToWorker(latest);
        });

        expect(() => manager.sendToWorker(second)).not.toThrow();
        await Promise.resolve();
        const survivor = action === 'new edit' ? latest : action === 'throw' ? second : undefined;
        expect(dispatched.mock.calls.map(([entry]) => entry)).toEqual(
          survivor ? [message, survivor] : [message]
        );
        for (const item of [message, first, second, ...(action === 'new edit' ? [latest] : [])]) {
          expect(manager.isCurrentMessage(message.id, item)).toBe(item === survivor);
          expect(released.mock.calls.filter(([entry]) => entry === item)).toHaveLength(
            item === survivor ? 0 : 1
          );
        }
      } finally {
        if (action !== 'destroy' || manager.isActive) fixture.destroy();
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
