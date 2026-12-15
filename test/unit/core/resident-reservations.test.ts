// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import * as schedule from '@renderer/layout/message-schedule';
import { rowsNeedVerticalClearance } from '@renderer/layout/row-geometry';
import { describe, expect, it, vi } from 'vite-plus/test';

import {
  type Geometry,
  type Reservation,
  type ReservationDelta,
  ResidentReservations,
} from '../../../tooling/experiments/resident-scheduler/reservations';

const base: Geometry = {
  laneCount: 20,
  laneSpacing: 4,
  screenWidth: 600,
  exitPadding: 0,
  headwayRatio: 0.1,
  mode: 'scroll',
};

function reservation(slot: number, update: Partial<Reservation> = {}): Reservation {
  return {
    slot,
    generation: 1,
    laneIndex: 1,
    slotCount: 2,
    top: 24,
    height: 20,
    startTime: 0,
    pausedDuration: 0,
    startX: 600,
    width: 40,
    duration: 640,
    ...update,
  };
}

function plan(value: Reservation, geometry: Geometry) {
  return schedule.motionPlanFromMessage(
    value,
    geometry.mode,
    geometry.screenWidth,
    geometry.exitPadding
  );
}

/** Source oracle preserves the protected per-lane Set collection and geometry reconstruction. */
function stockCollision(
  active: Iterable<Reservation>,
  candidate: Reservation,
  geometry: Geometry,
  now: number
): boolean {
  const lanes = new Map<number, Reservation[]>();
  for (const value of active) {
    for (let lane = value.laneIndex; lane < value.laneIndex + value.slotCount; lane++) {
      const occupants = lanes.get(lane);
      if (occupants) occupants.push(value);
      else lanes.set(lane, [value]);
    }
  }
  const neighbors = new Set<Reservation>();
  for (
    let lane = candidate.laneIndex - 1;
    lane <= candidate.laneIndex + candidate.slotCount;
    lane++
  ) {
    for (const active of lanes.get(lane) ?? []) neighbors.add(active);
  }
  const motion = plan(candidate, geometry);
  return [...neighbors].some(
    (value) =>
      rowsNeedVerticalClearance(
        candidate.top,
        candidate.height,
        value.top,
        value.height,
        geometry.laneSpacing
      ) && schedule.motionPlansCollide(motion, plan(value, geometry), geometry.headwayRatio, now)
  );
}

describe('resident collision reservations', () => {
  it('matches the protected lane and motion checks on a seeded mutation tape', () => {
    const index = new ResidentReservations();
    let randomState = 0x2e7b946f;
    function random() {
      randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
      return randomState / 2 ** 32;
    }

    function candidate(geometry: Geometry, slot: number, generation: number, now: number) {
      const laneIndex = Math.floor(random() * geometry.laneCount);
      const width = 14 + random() * 150;
      const height = 8 + random() * 26;
      const offset = random() * 70;
      return reservation(slot, {
        laneIndex,
        slotCount: Math.min(geometry.laneCount - laneIndex, Math.ceil(height / 13)),
        top: 12.37 + laneIndex * 13 + random() * 2,
        height,
        generation,
        startTime: now + random() * 450 - 120,
        pausedDuration: random() * 135,
        startX: geometry.mode === 'reverse' ? -width - offset : geometry.screenWidth + offset,
        width,
        duration: 700 + random() * 3500,
      });
    }

    let hitCount = 0;
    let clearCount = 0;
    const modes: Geometry['mode'][] = ['scroll', 'reverse', 'top', 'bottom'];
    for (const [indexOfMode, mode] of modes.entries()) {
      const epoch = indexOfMode + 1;
      const geometry = {
        ...base,
        mode,
        screenWidth: 600.75 + epoch * 151.5,
        laneSpacing: 4.125 + epoch,
      };
      const active = new Map<number, Reservation>();
      const generations = Array.from({ length: 40 }, () => 1);
      for (let slot = 0; slot < 24; slot++) active.set(slot, candidate(geometry, slot, 1, 0));
      expect(index.reset(epoch, geometry, [...active.values()])).toBe(true);
      for (let revision = 1; revision <= 160; revision++) {
        const now = revision * 19;
        const firstSlot = Math.floor(random() * 40);
        const changes: ReservationDelta[] = [];
        for (let offset = 0; offset < 5; offset++) {
          const slot = (firstSlot + offset) % 40;
          const before = active.get(slot);
          if (!before) {
            const value = candidate(geometry, slot, (generations[slot] ?? 0) + 1, now);
            generations[slot] = value.generation;
            active.set(slot, value);
            changes.push({ kind: 'insert', value });
          } else if (random() < 0.45) {
            const value = candidate(geometry, slot, before.generation, now);
            active.set(slot, value);
            changes.push({ kind: 'refresh', value });
          } else {
            active.delete(slot);
            changes.push({ kind: 'remove', slot, generation: before.generation });
          }
        }
        expect(index.apply(epoch, revision, changes)).toBe(true);
        for (let query = 0; query < 8; query++) {
          // Alternate currently occupied intervals with longer horizons in the same tape.
          const fromTime = now + (query % 2 === 0 ? 0 : query * 680);
          const value = candidate(geometry, 0, 1, fromTime);
          const expected = stockCollision(active.values(), value, geometry, fromTime);
          if (expected) hitCount++;
          else clearCount++;
          expect(index.collides(epoch, revision, value, plan(value, geometry), fromTime)).toBe(
            expected
          );
        }
      }
    }
    expect(hitCount + clearCount).toBe(5120);
    expect(hitCount).toBeGreaterThan(1000);
    expect(clearCount).toBeGreaterThan(1000);
  });

  it('preserves floating edge and half-open visible-interval predicates', () => {
    const index = new ResidentReservations();
    const active = reservation(0);
    expect(index.reset(1, base, [active])).toBe(true);
    const adjacent = reservation(1, { top: 48 });
    const verticalNoise = reservation(1, { top: 48 - 1e-10 });
    const verticalDeficit = reservation(1, { top: 48 - 2e-9 });
    const horizontalExact = reservation(1, { startX: 656, duration: 696 });
    const horizontalDeficit = reservation(1, { startX: 656 - 1e-8, duration: 696 - 1e-8 });
    const cases = [
      { value: adjacent, now: 0, overlaps: false },
      { value: verticalNoise, now: 0, overlaps: false },
      { value: verticalDeficit, now: 0, overlaps: true },
      { value: horizontalExact, now: 0, overlaps: false },
      { value: horizontalDeficit, now: 0, overlaps: true },
      { value: reservation(1), now: 640, overlaps: false },
      { value: reservation(1), now: 640 - 1e-8, overlaps: true },
    ];
    for (const { value, now, overlaps } of cases) {
      expect(stockCollision([active], value, base, now)).toBe(overlaps);
      expect(index.collides(1, 0, value, plan(value, base), now)).toBe(overlaps);
    }
  });

  it('publishes a complete delta before yield and rejects skipped or duplicated revisions', async () => {
    const index = new ResidentReservations();
    const value = reservation(1);
    const collides = (revision: number) => index.collides(2, revision, value, plan(value, base), 1);
    expect(index.reset(2, base, [])).toBe(true);
    expect(index.apply(2, 2, [{ kind: 'insert', value }])).toBe(false);
    expect(collides(1)).toBeNull();
    expect(collides(0)).toBe(false);
    expect(index.apply(2, 1, [{ kind: 'insert', value }])).toBe(true);
    expect(collides(1)).toBe(true);
    await Promise.resolve();
    expect(collides(1)).toBe(true);
    expect(collides(0)).toBeNull();
    expect(index.apply(2, 1, [{ kind: 'remove', slot: 1, generation: 1 }])).toBe(false);
    expect(index.apply(2, 2, [{ kind: 'remove', slot: 1, generation: 1 }])).toBe(true);
    expect(collides(2)).toBe(false);
  });

  it('keeps the old revision intact when any delta or epoch seed is invalid', () => {
    const index = new ResidentReservations();
    const original = reservation(0);
    const next = reservation(1);
    expect(index.reset(1, base, [original])).toBe(true);
    const invalidSpans = [
      reservation(2, { slotCount: 0 }),
      reservation(2, { laneIndex: 19, slotCount: 2 }),
      reservation(2, { duration: Infinity }),
      reservation(300),
    ];
    for (const value of invalidSpans) {
      expect(
        index.apply(1, 1, [
          { kind: 'remove', slot: 0, generation: 1 },
          { kind: 'insert', value },
        ])
      ).toBe(false);
      expect(index.collides(1, 0, next, plan(next, base), 0)).toBe(true);
      expect(index.collides(1, 1, next, plan(next, base), 0)).toBeNull();
    }
    expect(
      index.apply(1, 1, [
        { kind: 'insert', value: next },
        { kind: 'insert', value: next },
      ])
    ).toBe(false);
    expect(index.reset(2, base, [next, next])).toBe(false);
    expect(index.collides(1, 0, next, plan(next, base), 0)).toBe(true);
    expect(index.apply(1, 1, [{ kind: 'remove', slot: 0, generation: 1 }])).toBe(true);
    expect(index.apply(1, 2, [{ kind: 'insert', value: original }])).toBe(false);
    expect(index.apply(1, 2, [{ kind: 'insert', value: { ...original, generation: 2 } }])).toBe(
      true
    );
    expect(index.apply(1, 3, [{ kind: 'remove', slot: 0, generation: 1 }])).toBe(false);
    expect(index.apply(1, 3, [{ kind: 'refresh', value: original }])).toBe(false);
  });

  it('rejects missing geometry without losing the current snapshot or consuming an epoch', () => {
    const index = new ResidentReservations();
    const value = reservation(0);
    expect(index.reset(1, base, [value])).toBe(true);
    for (const missing of [null, undefined]) {
      expect(index.reset(2, missing as unknown as Geometry, [])).toBe(false);
      expect(index.collides(1, 0, value, plan(value, base), 0)).toBe(true);
    }
    expect(index.reset(2, base, [])).toBe(true);
    expect(index.collides(2, 0, value, plan(value, base), 0)).toBe(false);
  });

  const resetValue = reservation(1, { laneIndex: 8, top: 120 });
  const sparseSeed = Array<Reservation>(2);
  sparseSeed[0] = resetValue;

  it.each<{ shape: string; seed: unknown }>([
    { shape: 'sparse array', seed: sparseSeed },
    { shape: 'null entry after valid prefix', seed: [resetValue, null] },
    { shape: 'null seed', seed: null },
    { shape: 'non-array iterable', seed: new Set([resetValue]) },
  ])('rejects a $shape without consuming the next epoch', ({ seed }) => {
    const index = new ResidentReservations();
    const active = reservation(0);
    const query = reservation(2);
    const motion = plan(query, base);
    expect(index.reset(1, base, [])).toBe(true);
    expect(index.apply(1, 1, [{ kind: 'insert', value: active }])).toBe(true);
    expect(index.collides(1, 1, query, motion, 0)).toBe(true);

    expect(index.reset(2, base, seed as readonly Reservation[])).toBe(false);
    expect(index.collides(1, 1, query, motion, 0)).toBe(true);
    expect(index.collides(2, 0, query, motion, 0)).toBeNull();

    expect(index.reset(2, base, [resetValue])).toBe(true);
    expect(index.collides(1, 1, query, motion, 0)).toBeNull();
    expect(index.collides(2, 0, query, motion, 0)).toBe(false);
  });

  it('refuses unknown operations and missing payloads before applying a valid prefix', () => {
    const index = new ResidentReservations();
    const removed = reservation(0);
    const active = reservation(1);
    const query = reservation(2);
    const motion = plan(query, base);
    expect(index.reset(1, base, [removed, active])).toBe(true);
    expect(index.apply(1, 1, null as unknown as ReservationDelta[])).toBe(false);
    const malformed: unknown[] = [
      { kind: 'unexpected', value: reservation(1, { laneIndex: 10, top: 130 }) },
      { kind: 'refresh' },
      { kind: 'insert', value: null },
      null,
    ];
    for (const delta of malformed) {
      expect(
        index.apply(1, 1, [{ kind: 'remove', slot: 0, generation: 1 }, delta as ReservationDelta])
      ).toBe(false);
      expect(index.collides(1, 0, query, motion, 0)).toBe(true);
      expect(index.collides(1, 1, query, motion, 0)).toBeNull();
    }
    // If a rejected batch removed the prefix slot, this retry would fail.
    expect(
      index.apply(1, 1, [
        { kind: 'remove', slot: 0, generation: 1 },
        { kind: 'remove', slot: 1, generation: 1 },
      ])
    ).toBe(true);
    expect(index.collides(1, 1, query, motion, 0)).toBe(false);
  });

  it('atomically replaces geometry and rejects superseded seek and resize work', () => {
    const index = new ResidentReservations();
    const value = reservation(0);
    expect(index.reset(1, base, [value])).toBe(true);
    const resized: Geometry = { ...base, laneCount: 5, screenWidth: 700.5, mode: 'reverse' };
    const reflowed = reservation(0, { top: 5.5, startX: -75, pausedDuration: 350 });
    expect(index.reset(2, resized, [reflowed])).toBe(true);
    const candidate = reservation(1, { top: 5.5, startX: -75, pausedDuration: 350 });
    expect(index.apply(1, 1, [{ kind: 'remove', slot: 0, generation: 1 }])).toBe(false);
    expect(index.collides(1, 0, value, plan(value, base), 440)).toBeNull();
    expect(index.collides(2, 0, candidate, plan(value, base), 440)).toBeNull();
    expect(index.collides(2, 0, candidate, plan(candidate, resized), 440)).toBe(
      stockCollision([reflowed], candidate, resized, 440)
    );
    expect(index.reset(3, resized, [])).toBe(true);
    expect(index.collides(3, 0, candidate, plan(candidate, resized), 440)).toBe(false);
    expect(index.apply(2, 1, [{ kind: 'insert', value: reflowed }])).toBe(false);
  });

  it('deduplicates multi-slot candidates and batch retires 300 committed entries', () => {
    const index = new ResidentReservations();
    const active = Array.from({ length: 300 }, (_, slot) => reservation(slot));
    const candidate = reservation(1, { startX: 656, duration: 696 });
    const motion = plan(candidate, base);
    const compare = vi.spyOn(schedule, 'motionPlansCollide');
    try {
      expect(index.reset(1, base, active)).toBe(true);
      expect(index.collides(1, 0, candidate, motion, 0)).toBe(false);
      expect(compare).toHaveBeenCalledTimes(300);
      expect(
        index.apply(
          1,
          1,
          active.map(({ slot, generation }) => ({
            kind: 'remove',
            slot,
            generation,
          }))
        )
      ).toBe(true);
      expect(index.collides(1, 1, reservation(0), plan(reservation(0), base), 0)).toBe(false);
      expect(compare).toHaveBeenCalledTimes(300);
    } finally {
      compare.mockRestore();
    }
  });

  it('cuts off expired neighbors and retains the exact blocker after retiming', () => {
    const index = new ResidentReservations();
    const expired = Array.from({ length: 299 }, (_, slot) => reservation(slot));
    const late = reservation(299, { startTime: 900 });
    const candidate = reservation(1, { startTime: 900 });
    const motion = plan(candidate, base);
    const active = [...expired, late];
    expect(stockCollision(active, candidate, base, 1000)).toBe(true);
    const compare = vi.spyOn(schedule, 'motionPlansCollide');
    try {
      expect(index.reset(1, base, active)).toBe(true);
      expect(index.collides(1, 0, candidate, motion, 1000)).toBe(true);
      expect(compare).toHaveBeenCalledTimes(1);
      expect(index.apply(1, 1, [{ kind: 'refresh', value: reservation(299) }])).toBe(true);
      expect(index.collides(1, 1, candidate, motion, 1000)).toBe(false);
      expect(compare).toHaveBeenCalledTimes(1);
    } finally {
      compare.mockRestore();
    }
  });

  it('reuses a committed plan across queries and rebuilds it after a refresh', () => {
    const index = new ResidentReservations();
    const original = reservation(0);
    const candidate = reservation(1);
    const motion = plan(candidate, base);
    const build = vi.spyOn(schedule, 'motionPlanFromMessage');
    try {
      expect(index.reset(1, base, [original])).toBe(true);
      for (let n = 0; n < 12; n++) expect(index.collides(1, 0, candidate, motion, n)).toBe(true);
      expect(build).toHaveBeenCalledTimes(1);
      const moved = reservation(0, { laneIndex: 10, top: 130 });
      expect(index.apply(1, 1, [{ kind: 'refresh', value: moved }])).toBe(true);
      expect(index.collides(1, 1, candidate, motion, 0)).toBe(false);
      expect(build).toHaveBeenCalledTimes(2);
    } finally {
      build.mockRestore();
    }
  });
});
