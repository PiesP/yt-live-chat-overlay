// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { DRAIN_MAX_ATTEMPTS, HIGH_PRIORITY_SUCCESS_SHARE } from '@renderer/canvas/drain-batch';

export const PENDING_PRIORITIES = [200, 150, 100, 50, 0, -50] as const;
type Priority = (typeof PENDING_PRIORITIES)[number];

const CAPACITY = 1000;
const SLOT_BITS = 10;
const SLOT_MASK = (1 << SLOT_BITS) - 1;
const ORDINARY_GROUP = PENDING_PRIORITIES.indexOf(0);

/**
 * Experimental pending selection boundary. The renderer owns payloads, motion
 * and clocks. A handle packs a positive generation and an arena slot into u32.
 * A renderer instance owns one arena. Logical reset retains the generation
 * fences, so work received before a seek cannot resurrect a retired slot.
 */
export class ResidentPendingSelector {
  private readonly handles = new Uint32Array(CAPACITY);
  private readonly order = new Float64Array(CAPACITY);
  private readonly priorityGroup = new Int8Array(CAPACITY).fill(-1);
  private readonly eligible = new Uint8Array(CAPACITY);
  private readonly buckets: number[][] = PENDING_PRIORITIES.map(() => []);
  private readonly cursors = new Uint32Array(PENDING_PRIORITIES.length);
  private insertionOrder = 0;

  /** Admit a new live generation. Replacement after removal has new FIFO order. */
  insert(handle: number, priority: Priority): boolean {
    const slot = handle & SLOT_MASK;
    if (
      !Number.isInteger(handle) ||
      handle > 0xffffffff ||
      handle < 1 << SLOT_BITS ||
      slot >= CAPACITY ||
      (this.priorityGroup[slot] ?? -1) >= 0 ||
      handle <= (this.handles[slot] ?? 0)
    )
      return false;
    const group = PENDING_PRIORITIES.indexOf(priority);
    const bucket = this.buckets[group];
    if (bucket === undefined) return false;
    this.handles[slot] = handle;
    this.order[slot] = ++this.insertionOrder;
    this.priorityGroup[slot] = group;
    this.eligible[slot] = 1;
    bucket.push(slot);
    return true;
  }

  /** Worker same-priority replacement preserves its position and rechecks eligibility. */
  replace(previous: number, next: number): boolean {
    const slot = previous & SLOT_MASK;
    if (
      !Number.isInteger(next) ||
      next > 0xffffffff ||
      next <= previous ||
      (next & SLOT_MASK) !== slot ||
      !this.setEligible(previous, true)
    )
      return false;
    this.handles[slot] = next;
    return true;
  }

  remove(handle: number): boolean {
    if (!this.setEligible(handle, false)) return false;
    this.priorityGroup[handle & SLOT_MASK] = -1;
    return true;
  }

  setEligible(handle: number, eligible: boolean): boolean {
    const slot = handle & SLOT_MASK;
    const bucket = this.bucketOf(handle);
    if (bucket === undefined) return false;
    if (Boolean(this.eligible[slot]) === eligible) return true;
    const index = this.lowerBound(bucket, slot);
    if (eligible) bucket.splice(index, 0, slot);
    else bucket.splice(index, 1);
    this.eligible[slot] = Number(eligible);
    return true;
  }

  /** Attempt accounting uses the actual attempted generation, even on collision. */
  attempt(handle: number): boolean {
    const slot = handle & SLOT_MASK;
    const group = this.priorityGroup[slot] ?? -1;
    if (this.bucketOf(handle) === undefined || !this.eligible[slot]) return false;
    this.cursors[group] = handle;
    return true;
  }

  select(higherPrioritySuccesses: number, interruptedPriority?: number): number[] {
    const groups = this.buckets.flatMap((bucket, group) => (bucket.length ? [group] : []));
    const interruptedGroup = groups.findIndex(
      (group) => PENDING_PRIORITIES[group] === interruptedPriority
    );
    const start =
      interruptedGroup >= 0
        ? interruptedGroup
        : higherPrioritySuccesses >= HIGH_PRIORITY_SUCCESS_SHARE &&
            groups.some((group) => group < ORDINARY_GROUP)
          ? Math.max(0, groups.indexOf(ORDINARY_GROUP))
          : 0;
    const output: number[] = [];
    for (let index = 0; index < groups.length; index++) {
      const group = groups[(start + index) % groups.length];
      if (group === undefined) break;
      const bucket = this.buckets[group];
      if (bucket === undefined) break;
      const cursor = this.cursors[group] ?? 0;
      const slot = cursor & SLOT_MASK;
      const offset =
        this.handles[slot] === cursor && this.eligible[slot]
          ? this.lowerBound(bucket, slot) + 1
          : 0;
      const quota = Math.min(
        bucket.length,
        Math.max(0, DRAIN_MAX_ATTEMPTS - output.length - (groups.length - index - 1))
      );
      for (let count = 0; count < quota; count++) {
        const selected = bucket[(offset + count) % bucket.length];
        if (selected !== undefined) output.push(this.handles[selected] ?? 0);
      }
    }
    return output;
  }

  reset(): void {
    this.priorityGroup.fill(-1);
    this.eligible.fill(0);
    this.cursors.fill(0);
    for (const bucket of this.buckets) bucket.length = 0;
    this.insertionOrder = 0;
  }

  private bucketOf(handle: number): number[] | undefined {
    const slot = handle & SLOT_MASK;
    if (handle === 0 || this.handles[slot] !== handle) return undefined;
    return this.buckets[this.priorityGroup[slot] ?? -1];
  }

  private lowerBound(bucket: readonly number[], targetSlot: number): number {
    const target = this.order[targetSlot] ?? 0;
    let first = 0;
    let last = bucket.length;
    while (first < last) {
      const middle = first + ((last - first) >>> 1);
      const slot = bucket[middle];
      if (slot !== undefined && (this.order[slot] ?? 0) < target) first = middle + 1;
      else last = middle;
    }
    return first;
  }
}
