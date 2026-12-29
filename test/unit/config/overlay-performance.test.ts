// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

import {
  compare,
  inputHash,
  pauses,
  schedule,
  type Report,
  type Sample,
} from '../../../validation/performance/analysis';
import { cases, messages, type CaseId } from '../../../validation/performance/workloads';

function fixture(replica: number): Report {
  return {
    head: 'head',
    core: 'core',
    baseline: 'a',
    candidate: 'b',
    run: '123',
    attempt: '1',
    node: 'node',
    chromium: 'chromium',
    platform: 'linux',
    arch: 'x64',
    boot: String(replica),
    replica,
    cases: (Object.keys(cases) as CaseId[]).map((id) => {
      const spec = cases[id];
      function sample(ms = 120, delayMs = 0): Sample {
        const ids = messages(spec).map((m) => m.id);
        const frames = spec.task === 'render' ? 60 : spec.task === 'batch' ? 0 : 1;
        const elapsed = Array.from({ length: frames }, () => 2.5);
        if (frames === 60) {
          elapsed[36] = ms - 117.5;
        }
        return {
          ms,
          wall: ms + (frames === 60 ? 1000 : 0),
          delayMs,
          ids,
          posted: spec.route === 'worker' ? [...ids] : [],
          receipts: Array.from(
            { length: spec.route === 'main' ? 0 : spec.task === 'batch' ? 12 : 1 },
            () => 1
          ),
          pixels: frames ? 300 : 0,
          snapshotPaused: spec.task === 'batch' ? true : null,
          fixedDigest: spec.task === 'render' && spec.mode !== 'scroll' ? 'a'.repeat(64) : null,
          perId: spec.route === 'worker' ? spec.count : 0,
          elapsed,
          intervals: elapsed.slice(1),
        };
      }
      return {
        id,
        input: inputHash(id),
        a: 'a'.repeat(64),
        b: 'b'.repeat(64),
        warmup: { a: sample(), twin: sample(), b: sample() },
        pairs: schedule(replica).map((spec) => ({
          ...spec,
          a: sample(),
          b: sample(
            (spec.control === 'ab' && id.startsWith('mixed') ? 90 : 120) + pauses[spec.control],
            pauses[spec.control]
          ),
        })),
      };
    }),
  };
}

describe('hosted overlay evidence', () => {
  it('compares the PR merge ref with its own base for pixel parity', () => {
    const workflow = readFileSync(
      resolve(import.meta.dirname, '../../../.github/workflows/overlay-performance.yaml'),
      'utf8'
    );
    expect(workflow).toContain(
      'BASE: ${{ inputs.baseline || github.event.pull_request.base.sha }}'
    );
    expect(workflow).toContain('CANDIDATE: ${{ inputs.candidate || github.sha }}');
  });

  it('requires two distinct runners, matched inputs and complete cohorts', () => {
    const a = fixture(1),
      b = fixture(2);
    expect(compare(a, b).map((r) => r.verdict)).toEqual([
      'faster',
      'faster',
      'inconclusive',
      'inconclusive',
      'inconclusive',
      'inconclusive',
      'inconclusive',
      'inconclusive',
      'inconclusive',
    ]);
    expect(() => compare(a, { ...b, boot: a.boot })).toThrow(/distinct runners/);
    b.cases[1]!.pairs.pop();
    expect(() => compare(a, b)).toThrow(/Incomplete or reordered/);
  });
  it('separates fixed mode, scroll and renderer in the input identity', () => {
    const modes = [
      'render-main',
      'render-worker',
      'top-main',
      'top-worker',
      'bottom-main',
      'bottom-worker',
    ] as const;
    expect(new Set(modes.map(inputHash)).size).toBe(modes.length);
    const a = fixture(1),
      b = fixture(2);
    b.cases[5]!.input = inputHash('render-main');
    expect(() => compare(a, b)).toThrow(/mismatch/i);
  });
  it('rejects changed fixed pixels and reordered IDs even on a nonblank frame', () => {
    const a = fixture(1),
      b = fixture(2);
    const sample = b.cases[5]!.pairs[1]!.b;
    sample.fixedDigest = 'b'.repeat(64);
    expect(() => compare(a, b)).toThrow(/Fixed raster differs/);
    sample.fixedDigest = 'a'.repeat(64);
    sample.ids.reverse();
    expect(() => compare(a, b)).toThrow(/Fixed draw order differs/);
  });
  it('retains startup observations without charging them to steady rendering', () => {
    const a = fixture(1),
      b = fixture(2);
    const sample = b.cases[4]!.pairs[0]!.a;
    sample.elapsed[0] = 50;
    for (const pair of b.cases[4]!.pairs) pair.a.intervals.fill(60, 0, 12);
    const summary = compare(a, b)[4]!.measurements[1]!;
    expect(summary.diagnostics.a.frameP95).toBe(2.5);
    expect(summary.ab.a).toBe(120);
    sample.elapsed[12] = 50;
    expect(() => compare(a, b)).toThrow();
  });
  it('rejects missing IDs, mistaken fallback, partial outcomes and skipped frames', () => {
    const a = fixture(1),
      b = fixture(2);
    const batch = b.cases[2]!.pairs[0]!.a;
    batch.snapshotPaused = false;
    expect(() => compare(a, b)).toThrow(/Worker resumed/);
    batch.snapshotPaused = true;
    batch.ids[2] = batch.ids[1]!;
    expect(() => compare(a, b)).toThrow(/duplicate IDs/);
    batch.ids = [...batch.posted];
    batch.perId--;
    expect(() => compare(a, b)).toThrow(/Partial receipt/);
    batch.perId = 0;
    const rendered = b.cases[4]!.pairs[0]!.a;
    rendered.posted = [];
    expect(() => compare(a, b)).toThrow(/Posted IDs/);
    rendered.posted = [...rendered.ids];
    rendered.pixels = 0;
    expect(() => compare(a, b)).toThrow(/Empty canvas/);
    rendered.pixels = 200;
    rendered.elapsed.pop();
    expect(() => compare(a, b)).toThrow(/Incomplete frame/);
  });
  it('withholds gains for noise, missed delay and opposite directions', () => {
    const a = fixture(1),
      b = fixture(2);
    for (const { control, b: sample } of b.cases[0]!.pairs) {
      if (control === 'aa') sample.ms = sample.wall = 150;
    }
    for (const { control, b: sample } of b.cases[1]!.pairs) {
      if (control === 'delay') sample.ms = sample.wall = 600;
    }
    for (const { control, b: sample } of b.cases[2]!.pairs) {
      if (control === 'ab') sample.ms = sample.wall = 170;
    }
    expect(
      compare(a, b)
        .slice(0, 3)
        .map((r) => r.verdict)
    ).toEqual(['uncalibrated', 'uncalibrated', 'not reproduced']);
  });
});
