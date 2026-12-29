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
      'single-main',
      'single-worker',
    ] as const;
    expect(new Set(modes.map(inputHash)).size).toBe(modes.length);
    const a = fixture(1),
      b = fixture(2);
    b.cases[5]!.input = inputHash('render-main');
    expect(() => compare(a, b)).toThrow(/mismatch/i);
  });
  it('keeps ordinary scroll within the visible text limit and rejects reordered frames', () => {
    for (const id of ['single-main', 'single-worker'] as const) {
      const input = messages(cases[id]);
      expect(input).toHaveLength(16);
      for (const row of input) {
        expect(row.kind).toBe('text');
        expect(row.content).toEqual([{ type: 'text', content: row.text }]);
        expect(Array.from(row.text).length).toBeLessThanOrEqual(80);
      }
      const b = fixture(2);
      b.cases.find((row) => row.id === id)!.pairs[0]!.b.ids.reverse();
      expect(() => compare(fixture(1), b)).toThrow(/Ordinary scroll draw order differs/);
    }
    expect(messages(cases['render-worker']).some((row) => row.kind === 'superchat')).toBe(true);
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

  it.each([
    [7 - 1e-9, 7 + 1e-9, 'inconclusive'],
    [7 - 1e-9, -7 - 1e-9, 'inconclusive'],
    [7, 7.000001, 'faster'],
    [7, -7.000001, 'slower'],
    [0, 5 + 1e-9, 'inconclusive'],
    [0, 5.000001, 'faster'],
    [15 + 1e-9, 20, 'faster'],
    [15.000001, 20, 'uncalibrated'],
  ] as const)(
    'compares a %s ms noise floor with a %s ms gain at nanosecond precision',
    (noise, gain, verdict) => {
      const left = fixture(1);
      const right = fixture(2);
      for (const report of [left, right]) {
        for (const pair of report.cases[0]!.pairs) {
          if (pair.control === 'aa' || pair.control === 'ab') {
            pair.a.ms = pair.a.wall = 100;
            pair.b.ms = pair.b.wall = 100 - (pair.control === 'aa' ? noise : gain);
          }
        }
      }
      expect(compare(left, right)[0]?.verdict).toBe(verdict);
    }
  );

  it('rejects elapsed times outside the safe nanosecond range', () => {
    for (const time of [Number.MIN_VALUE, Number.MAX_SAFE_INTEGER]) {
      const report = fixture(1);
      const sample = report.cases[0]!.pairs[0]!.a;
      sample.ms = sample.wall = time;
      expect(() => compare(report, fixture(2))).toThrow(/elapsed time/);
    }
  });

  it('requires a strict delay signal above the noise floor', () => {
    const left = fixture(1);
    const right = fixture(2);
    for (const report of [left, right]) {
      for (const pair of report.cases[0]!.pairs) {
        if (pair.control === 'aa') pair.b.ms = pair.b.wall = pair.a.ms - (5 - 1e-9);
      }
    }
    const row = compare(left, right)[0]!;
    expect(row.measurements.every((m) => !m.short.detected && m.long.detected)).toBe(true);
  });

  it('uses the full paired deviation before comparing the gain to measured noise', () => {
    const left = fixture(1);
    const right = fixture(2);
    const controls = [0.6, 4.2, -2.6, 3.3, 3.7, -3.7, -4.4];
    const gains = [17.9, 7.9, 8.8, 8, 10.4, 9.5, 5.3];
    for (const report of [left, right]) {
      for (const { control, a, b, block } of report.cases[0]!.pairs) {
        if (control === 'aa' || control === 'ab') {
          const delta = (control === 'aa' ? controls : gains)[block]!;
          b.ms = b.wall = a.ms - delta;
        }
      }
    }
    const row = compare(left, right)[0]!;
    expect(row.verdict).toBe('inconclusive');
    for (const metrics of row.measurements) {
      expect(metrics.noise).toBe(7);
      expect(metrics.ab).toMatchObject({ gain: 8.8, mad: 0.9, lower: 7 });
    }
  });

  it('checks the delay tolerance at the same precision as elapsed time', () => {
    const left = fixture(1);
    const right = fixture(2);
    for (const { control, a, b } of right.cases[0]!.pairs) {
      if (control === 'delay') {
        b.ms = b.wall = a.ms + 375 + 1e-9;
      }
    }
    expect(compare(left, right)[0]!.measurements[1]!.sensitive).toBe(true);
    for (const { control, b } of right.cases[0]!.pairs) {
      if (control === 'delay') {
        b.ms = b.wall = b.ms + 0.000001;
      }
    }
    expect(compare(left, right)[0]!.verdict).toBe('uncalibrated');
  });
});
