// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { readFile } from 'node:fs/promises';

import {
  DRAIN_MAX_ATTEMPTS,
  fairDrainStartPriority,
  nextDrainPriority,
  nextHigherPrioritySuccesses,
  selectDrainCandidates,
} from '@renderer/canvas/drain-batch';
import { getMessagePriority } from '@renderer/message-priority';
import { describe, expect, it } from 'vite-plus/test';

import {
  PENDING_PRIORITIES,
  ResidentPendingSelector,
} from '../../../tooling/experiments/resident-scheduler/pending-selector';

type Selector = Pick<
  ResidentPendingSelector,
  'insert' | 'replace' | 'remove' | 'setEligible' | 'attempt' | 'select' | 'reset'
>;
type Priority = Parameters<Selector['insert']>[1];
type Message = { handle: number; priority: Priority; eligible: boolean };

function expectSequence(actual: readonly number[], expected: readonly number[], label?: string) {
  expect(actual, label).toEqual(expected);
}

function checkTape(selector: Selector, copy?: (expected: number[]) => number[]) {
  const seed = 120806;
  let state = seed;
  const next = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % limit;
  };
  const generations = new Uint32Array(160);
  const active = new Map<number, Message>();
  const cursors = new Map<number, Message>();
  const priorityOf = (message: Message) => message.priority;
  let highSuccesses = 0;
  let interrupted: number | undefined;
  let selectedCount = 0;
  let attemptCount = 0;
  for (let frame = 0; frame < 350; frame++) {
    if (frame % 73 === 0) {
      selector.reset();
      for (const message of active.values()) {
        expect(selector.remove(message.handle)).toBe(false);
        expect(selector.insert(message.handle, message.priority)).toBe(false);
      }
      active.clear();
      cursors.clear();
      highSuccesses = 0;
      interrupted = undefined;
    }
    for (let update = 0; update < 50; update++) {
      const slot = next(generations.length);
      const operation = next(7);
      const previous = active.get(slot);
      if (previous && operation <= 1) {
        expect(selector.remove(previous.handle)).toBe(true);
        expect(selector.attempt(previous.handle)).toBe(false);
        active.delete(slot);
      }
      if (previous && operation === 3) {
        const generation = (generations[slot] ?? 0) + 1;
        generations[slot] = generation;
        const handle = generation * 1024 + slot;
        expect(selector.replace(previous.handle, handle)).toBe(true);
        expect(selector.attempt(previous.handle)).toBe(false);
        active.set(slot, { ...previous, handle, eligible: true });
      }
      if (previous && operation === 2) {
        previous.eligible = !previous.eligible;
        expect(selector.setEligible(previous.handle, previous.eligible)).toBe(true);
      }
      if ((!previous || operation === 0) && operation < 5) {
        const generation = (generations[slot] ?? 0) + 1;
        if (generation > 1) expect(selector.insert((generation - 1) * 1024 + slot, 0)).toBe(false);
        generations[slot] = generation;
        const priority = PENDING_PRIORITIES[next(PENDING_PRIORITIES.length)] ?? 0;
        const handle = generation * 1024 + slot;
        expect(selector.insert(handle, priority)).toBe(true);
        active.set(slot, { handle, priority, eligible: true });
      }
    }
    const eligible = [...active.values()].filter((message) => message.eligible);
    const chosen = selectDrainCandidates(
      eligible,
      priorityOf,
      cursors,
      DRAIN_MAX_ATTEMPTS,
      fairDrainStartPriority(eligible.map(priorityOf), highSuccesses, interrupted)
    );
    const expected = chosen.map(({ handle }) => handle);
    expectSequence(
      selector.select(highSuccesses, interrupted),
      expected,
      `seed ${seed}, frame ${frame}`
    );
    if (copy) expectSequence(copy(expected), expected, `copy-only frame ${frame}`);
    selectedCount += expected.length;

    const budget = Math.min(chosen.length, 1 + next(DRAIN_MAX_ATTEMPTS));
    const attempted = chosen.slice(0, budget);
    for (const message of attempted) {
      expect(selector.attempt(message.handle)).toBe(true);
      cursors.set(message.priority, message);
      const outcome = next(4);
      if (outcome >= 2)
        highSuccesses = nextHigherPrioritySuccesses(highSuccesses, message.priority);
      if (outcome > 0) {
        expect(selector.remove(message.handle)).toBe(true);
        active.delete(message.handle & 1023);
      }
    }
    attemptCount += attempted.length;
    const last = attempted.at(-1);
    interrupted =
      last && attempted.length < chosen.length
        ? nextDrainPriority(chosen, priorityOf, last.priority)
        : undefined;
  }
  expect(selectedCount).toBeGreaterThan(8000);
  expect(attemptCount).toBeGreaterThan(4000);
}

function checkAppendCounterexample(selector: Selector) {
  // The Worker edits in place before its next stable sort. Appending an edit
  // after a priority change loses its position relative to destination peers.
  expect(selector.insert(1024, 200)).toBe(true);
  expect(selector.insert(1025, 0)).toBe(true);
  expect(selector.remove(1024)).toBe(true);
  expect(selector.insert(2048, 0)).toBe(true);
  const inPlace = selectDrainCandidates([2048, 1025], () => 0, new Map());
  expect(inPlace).toEqual([2048, 1025]);
  expect(selector.select(0)).toEqual([1025, 2048]);
  expect(selector.select(0)).not.toEqual(inPlace);
}

function checkEdges(selector: Selector) {
  expect(selector.insert(1000 + 1024, 0)).toBe(false);
  expect(selector.insert(0, 0)).toBe(false);
  for (let slot = 0; slot < 1000; slot++) expect(selector.insert(1024 + slot, 0)).toBe(true);
  expect(selector.insert(2048, 0)).toBe(false);
  expect(selector.attempt(1024 + 886)).toBe(true);
  expect(selector.select(0)[0]).toBe(1024 + 887);

  expect(selector.setEligible(1024 + 886, false)).toBe(true);
  expect(selector.attempt(1024 + 886)).toBe(false);
  expect(selector.select(0)[0]).toBe(1024);
  expect(selector.setEligible(1024 + 886, true)).toBe(true);
  expect(selector.select(0)[0]).toBe(1024 + 887);

  // An attempted generation cannot rotate the replacement occupying its slot.
  expect(selector.remove(1024 + 886)).toBe(true);
  expect(selector.insert(2048 + 886, 0)).toBe(true);
  expect(selector.select(0)[0]).toBe(1024);
  expect(selector.attempt(1024 + 886)).toBe(false);
  expect(selector.remove(1024 + 886)).toBe(false);

  const deferred = 1024 + 6;
  const replacement = 2048 + 6;
  expect(selector.setEligible(deferred, false)).toBe(true);
  expect(selector.replace(deferred, replacement + 1)).toBe(false);
  expect(selector.replace(deferred, replacement)).toBe(true);
  expect(selector.select(0)[6]).toBe(replacement);
  expect(selector.replace(deferred, replacement)).toBe(false);
  expect(selector.attempt(deferred)).toBe(false);

  selector.reset();
  expect(selector.select(0)).toEqual([]);
  expect(selector.insert(2048 + 886, 0)).toBe(false);
  expect(selector.insert(3072 + 886, 0)).toBe(true);
  expect(selector.select(0)).toEqual([3072 + 886]);
}

interface WasmSelectionExports {
  memory: WebAssembly.Memory;
  insert(handle: number, priority: Priority): number;
  replace(previous: number, next: number): number;
  remove(handle: number): number;
  set_eligible(handle: number, eligible: number): number;
  attempt(handle: number): number;
  select(successes: number, interrupted: number): number;
  reset(): void;
  input_ptr(): number;
  output_ptr(): number;
  copy_recorded(length: number): number;
}

async function wasmSelector(path: string) {
  const compiled = await WebAssembly.compile(await readFile(path));
  expect(WebAssembly.Module.imports(compiled)).toEqual([]);
  const instance = await WebAssembly.instantiate(compiled);
  const exports = instance.exports as unknown as WasmSelectionExports;
  const input = exports.input_ptr();
  const output = exports.output_ptr();
  const readOutput = (length: number) => {
    expect(length).toBeLessThanOrEqual(DRAIN_MAX_ATTEMPTS);
    return Array.from(new Uint32Array(exports.memory.buffer, output, length));
  };
  const selector: Selector = {
    insert: (handle, priority) => Boolean(exports.insert(handle, priority)),
    replace: (previous, next) => Boolean(exports.replace(previous, next)),
    remove: (handle) => Boolean(exports.remove(handle)),
    setEligible: (handle, eligible) => Boolean(exports.set_eligible(handle, Number(eligible))),
    attempt: (handle) => Boolean(exports.attempt(handle)),
    select: (successes, interrupted) => readOutput(exports.select(successes, interrupted ?? -1)),
    reset: () => exports.reset(),
  };
  return {
    selector,
    copy(expected: number[]) {
      new Uint32Array(exports.memory.buffer, input, expected.length).set(expected);
      return readOutput(exports.copy_recorded(expected.length));
    },
  };
}

describe('resident numeric pending-selection experiment', () => {
  it('covers every priority produced by the protected renderer', () => {
    const kinds = ['superchat', 'membership', 'text'] as const;
    expect(PENDING_PRIORITIES).toEqual(
      kinds.flatMap((kind) => [
        getMessagePriority({ kind }),
        getMessagePriority({ kind, isBacklog: true }),
      ])
    );
  });

  it('retains stock order across a deterministic mixed tape', () => {
    checkTape(new ResidentPendingSelector());
  });

  it('bounds slots and preserves generation fences, cursor identity and defer order', () => {
    checkEdges(new ResidentPendingSelector());
    checkAppendCounterexample(new ResidentPendingSelector());
  });

  it('rejects omitted and reordered output with a fixed exact-order control', () => {
    const engine = new ResidentPendingSelector();
    expect(engine.insert(1024, 0)).toBe(true);
    expect(engine.insert(1025, 200)).toBe(true);
    expect(engine.insert(1026, -50)).toBe(true);
    const expected = [1025, 1024, 1026];
    expectSequence(engine.select(0), expected);
    expect(() => expectSequence(engine.select(0).slice(0, -1), expected)).toThrow();
    expect(() => expectSequence(engine.select(0).reverse(), expected)).toThrow();
    expect(engine.select(2)).toEqual([1024, 1026, 1025]);
    expect(engine.select(2, 200)).toEqual([1025, 1024, 1026]);
    expect(engine.select(2, 50)).toEqual([1024, 1026, 1025]);
  });

  const wasmPath = process.env.OVERLAY_RESIDENT_PENDING_WASM;
  it.skipIf(!wasmPath)(
    'compares actual resident Rust and copy-only WASM on the same tape',
    async () => {
      if (!wasmPath) throw new Error('Missing OVERLAY_RESIDENT_PENDING_WASM');
      const engine = await wasmSelector(wasmPath);
      checkTape(engine.selector, engine.copy);
      checkEdges((await wasmSelector(wasmPath)).selector);
      checkAppendCounterexample((await wasmSelector(wasmPath)).selector);
    }
  );
});
