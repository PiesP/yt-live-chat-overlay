// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { DanmakuMode } from '@app-types';
import {
  type MessageMotionPlan,
  motionPlanFromMessage,
  motionPlansCollide,
} from '@renderer/layout/message-schedule';
import { rowsNeedVerticalClearance } from '@renderer/layout/row-geometry';
import { resolveLimits } from '@settings/limits';

const CAPACITY = resolveLimits('maxConcurrentMessages').max;
const MAX_LANES = 1024;

export interface Geometry {
  mode: DanmakuMode;
  laneCount: number;
  laneSpacing: number;
  screenWidth: number;
  exitPadding: number;
  headwayRatio: number;
}

interface LaneSpan {
  laneIndex: number;
  slotCount: number;
  top: number;
  height: number;
}

export interface Reservation extends LaneSpan {
  slot: number;
  generation: number;
  startTime: number;
  pausedDuration: number;
  startX: number;
  width: number;
  duration: number;
}

export type ReservationDelta =
  | { kind: 'insert' | 'refresh'; value: Reservation }
  | { kind: 'remove'; slot: number; generation: number };

interface Placed extends LaneSpan {
  motion: MessageMotionPlan;
}

interface Arena {
  geometry: Geometry;
  generations: number[];
  active: (Placed | undefined)[];
  lanes: number[][];
}

function validSlot(slot: number): boolean {
  return Number.isInteger(slot) && slot >= 0 && slot < CAPACITY;
}

function validGeneration(generation: number): boolean {
  return Number.isSafeInteger(generation) && generation > 0;
}

function validSpan(span: LaneSpan, laneCount: number): boolean {
  return (
    Number.isInteger(span.laneIndex) &&
    Number.isInteger(span.slotCount) &&
    span.laneIndex >= 0 &&
    span.slotCount > 0 &&
    span.laneIndex + span.slotCount <= laneCount &&
    Number.isFinite(span.top) &&
    Number.isFinite(span.height) &&
    span.height > 0
  );
}

function validGeometry(geometry: Geometry): boolean {
  if (!geometry) return false;
  const { laneCount, screenWidth, laneSpacing, exitPadding, headwayRatio, mode } = geometry;
  return (
    ['scroll', 'reverse', 'top', 'bottom'].includes(mode) &&
    Number.isInteger(laneCount) &&
    laneCount >= 0 &&
    laneCount <= MAX_LANES &&
    [screenWidth, laneSpacing, exitPadding, headwayRatio].every(
      (value) => Number.isFinite(value) && value >= 0
    ) &&
    screenWidth > 0
  );
}

function prepare(value: Reservation, geometry: Geometry): Placed | undefined {
  if (
    !validSpan(value, geometry.laneCount) ||
    ![value.startTime, value.pausedDuration, value.startX, value.width, value.duration].every(
      Number.isFinite
    ) ||
    value.pausedDuration < 0 ||
    value.width <= 0 ||
    value.duration <= 0
  ) {
    return undefined;
  }
  const motion = motionPlanFromMessage(
    value,
    geometry.mode,
    geometry.screenWidth,
    geometry.exitPadding
  );
  if (Object.values(motion).some((field) => typeof field === 'number' && !Number.isFinite(field))) {
    return undefined;
  }
  return {
    laneIndex: value.laneIndex,
    slotCount: value.slotCount,
    top: value.top,
    height: value.height,
    motion,
  };
}

/** First slot whose active visible interval ends strictly after the cutoff. */
function firstAfter(arena: Arena, members: readonly number[], cutoff: number): number {
  let first = 0;
  let last = members.length;
  while (first < last) {
    const middle = (first + last) >>> 1;
    const slot = members[middle];
    const entry = slot === undefined ? undefined : arena.active[slot];
    if (!entry) throw new Error('Invalid resident lane member');
    if (entry.motion.visibleExitTime <= cutoff) first = middle + 1;
    else last = middle;
  }
  return first;
}

function laneMembers(arena: Arena, lane: number): number[] {
  const members = arena.lanes[lane];
  if (members === undefined) throw new Error('Invalid resident lane');
  return members;
}

function setSlot(arena: Arena, slot: number, generation: number, replacement: Placed | undefined) {
  const previous = arena.active[slot];
  if (previous) {
    for (let lane = previous.laneIndex; lane < previous.laneIndex + previous.slotCount; lane++) {
      const members = laneMembers(arena, lane);
      const index = members.indexOf(slot);
      if (index === -1) throw new Error('Missing resident lane member');
      members.splice(index, 1);
    }
  }
  arena.generations[slot] = generation;
  arena.active[slot] = replacement;
  if (replacement) {
    for (
      let lane = replacement.laneIndex;
      lane < replacement.laneIndex + replacement.slotCount;
      lane++
    ) {
      const members = laneMembers(arena, lane);
      const after = firstAfter(arena, members, replacement.motion.visibleExitTime);
      members.splice(after, 0, slot);
    }
  }
}

/** Trial boundary for collision queries. The renderer still owns lane choice and motion. */
export class ResidentReservations {
  private arena: Arena | undefined;
  private epoch = 0;
  private revision = 0;
  private readonly visited = new Uint32Array(CAPACITY);
  private scan = 0;

  /** Atomically publish a complete resize, mode-change, pause reflow, or seek snapshot. */
  reset(epoch: number, geometry: Geometry, seed: readonly Reservation[]): boolean {
    if (
      !validGeneration(epoch) ||
      epoch <= this.epoch ||
      !validGeometry(geometry) ||
      !Array.isArray(seed) ||
      seed.length > CAPACITY
    ) {
      return false;
    }
    const arena: Arena = {
      geometry: { ...geometry },
      generations: Array.from({ length: CAPACITY }, () => 0),
      active: Array.from({ length: CAPACITY }),
      lanes: Array.from({ length: geometry.laneCount }, () => []),
    };
    for (let index = 0; index < seed.length; index++) {
      if (!Object.hasOwn(seed, index)) return false;
      const value: Reservation | undefined = seed[index];
      if (typeof value !== 'object' || value === null) return false;
      const { slot, generation } = value;
      if (!validSlot(slot) || !validGeneration(generation) || arena.active[slot]) return false;
      const placement = prepare(value, geometry);
      if (!placement) return false;
      setSlot(arena, slot, generation, placement);
    }
    this.arena = arena;
    this.epoch = epoch;
    this.revision = 0;
    return true;
  }

  /** Apply the complete ordered delta synchronously before issuing its revision. */
  apply(epoch: number, revision: number, deltas: readonly ReservationDelta[]): boolean {
    const arena = this.arena;
    if (
      !arena ||
      epoch !== this.epoch ||
      !validGeneration(revision) ||
      revision !== this.revision + 1 ||
      !Array.isArray(deltas) ||
      deltas.length > CAPACITY
    ) {
      return false;
    }
    const prepared = new Map<number, { generation: number; placement?: Placed }>();
    for (const delta of deltas) {
      if (typeof delta !== 'object' || delta === null) return false;
      const { kind } = delta;
      if (kind !== 'insert' && kind !== 'refresh' && kind !== 'remove') return false;
      const value = kind === 'remove' ? delta : delta.value;
      if (typeof value !== 'object' || value === null) return false;
      const { slot, generation } = value;
      if (!validSlot(slot) || !validGeneration(generation) || prepared.has(slot)) return false;
      const currentGeneration = arena.generations[slot] ?? 0;
      const active = arena.active[slot];
      if (
        delta.kind === 'insert'
          ? active || generation <= currentGeneration
          : !active || currentGeneration !== generation
      ) {
        return false;
      }
      if (delta.kind === 'remove') {
        prepared.set(slot, { generation });
      } else {
        const placement = prepare(delta.value, arena.geometry);
        if (!placement) return false;
        prepared.set(slot, { generation, placement });
      }
    }
    for (const [slot, { generation, placement }] of prepared) {
      setSlot(arena, slot, generation, placement);
    }
    this.revision = revision;
    return true;
  }

  /** A missing or stale committed revision yields unavailable. */
  collides(
    epoch: number,
    revision: number,
    candidate: LaneSpan,
    motion: MessageMotionPlan,
    now: number
  ): boolean | null {
    const arena = this.arena;
    if (
      !arena ||
      epoch !== this.epoch ||
      revision !== this.revision ||
      !Number.isFinite(now) ||
      !validSpan(candidate, arena.geometry.laneCount)
    ) {
      return null;
    }
    const { mode, screenWidth, laneSpacing, headwayRatio } = arena.geometry;
    if (motion.mode !== mode || motion.screenWidthPx !== screenWidth) return null;
    const cutoff = Math.max(now, motion.viewportEntryTime);
    if (!Number.isFinite(cutoff) || !Number.isFinite(motion.visibleExitTime)) return null;
    if (cutoff >= motion.visibleExitTime) return false;
    this.scan = (this.scan + 1) >>> 0;
    if (this.scan === 0) {
      this.visited.fill(0);
      this.scan = 1;
    }
    // Both renderers search the candidate's lanes and the adjacent lane on each side.
    const first = Math.max(0, candidate.laneIndex - 1);
    const last = Math.min(arena.geometry.laneCount - 1, candidate.laneIndex + candidate.slotCount);
    for (let lane = first; lane <= last; lane++) {
      const members = laneMembers(arena, lane);
      for (let index = firstAfter(arena, members, cutoff); index < members.length; index++) {
        const slot = members[index];
        if (slot === undefined) throw new Error('Missing resident lane slot');
        if (this.visited[slot] === this.scan) continue;
        this.visited[slot] = this.scan;
        const active = arena.active[slot];
        if (active === undefined) throw new Error('Missing resident reservation');
        if (
          rowsNeedVerticalClearance(
            candidate.top,
            candidate.height,
            active.top,
            active.height,
            laneSpacing
          ) &&
          motionPlansCollide(motion, active.motion, headwayRatio, now)
        ) {
          return true;
        }
      }
    }
    return false;
  }
}
