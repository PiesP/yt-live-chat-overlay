// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { cases, messages, type CaseId, type exercise } from './workloads.ts';
export const rounds = 7;
export const pauses = { aa: 0, ab: 0, short: 5, delay: 300 } as const;
export const controls = ['aa', 'ab', 'short', 'delay'] as const;
export type Control = (typeof controls)[number];
export type Sample = Awaited<ReturnType<typeof exercise>>;
export type Pair = { block: number; control: Control; order: string; a: Sample; b: Sample };

export function median(values: number[]) {
  assert(values.length && values.every(Number.isFinite), 'Invalid sample');
  const sorted = [...values].sort((a, b) => a - b);
  const lower = sorted[Math.floor((values.length - 1) / 2)],
    upper = sorted[Math.floor(values.length / 2)];
  assert(lower !== undefined && upper !== undefined);
  return (lower + upper) / 2;
}

export function schedule(replica: number) {
  const pairs = [];
  for (let block = 0; block < rounds; block++) {
    for (let i = 0; i < controls.length; i++) {
      const control = controls[(block + i + replica - 1) % controls.length];
      assert(control);
      const order = (block + replica) % 2 ? 'ab' : 'ba';
      pairs.push({ block, control, order });
    }
  }
  return pairs;
}

const NS_PER_MS = 1_000_000;

// Subtracting browser timestamps can leave a sub-nanosecond residue at a tie.
// Keep enough integer headroom for differences, medians and twice the MAD.
function nanoseconds(ms: number) {
  const ns = Math.round(ms * NS_PER_MS);
  assert(
    Number.isFinite(ms) && ns > 0 && ns <= Number.MAX_SAFE_INTEGER / 8,
    'Invalid elapsed time'
  );
  return ns;
}

export function analyze(pairs: Pair[], replica: number, id: CaseId) {
  assert.deepEqual(
    pairs.map(({ block, control, order }) => ({ block, control, order })),
    schedule(replica),
    'Incomplete or reordered cohort'
  );
  for (const { a, b, control } of pairs) {
    for (const sample of [a, b]) {
      assert(Number.isFinite(sample.ms) && sample.ms > 0, 'Invalid elapsed time');
      checkSample(id, sample);
    }
    const pause = pauses[control];
    assert(
      a.delayMs === 0 && (pause ? b.delayMs >= pause - 2 && b.delayMs <= b.ms : b.delayMs === 0),
      'Missing or misplaced delay'
    );
  }
  function stats(control: Control) {
    const rows = pairs
      .filter((p) => p.control === control)
      .map(({ a, b }) => ({ a: nanoseconds(a.ms), b: nanoseconds(b.ms) }));
    const a = rows.map((p) => p.a);
    const b = rows.map((p) => p.b);
    const diff = rows.map((p) => p.a - p.b);
    const gain = median(diff),
      mad = median(diff.map((d) => Math.abs(d - gain)));
    return {
      a: median(a),
      b: median(b),
      p95A: p95(a),
      p95B: p95(b),
      gain,
      mad,
      lower: gain - 2 * mad,
      upper: gain + 2 * mad,
    };
  }
  function p95(values: number[]) {
    const value = values.sort((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1];
    assert(value !== undefined);
    return value;
  }
  function report(s: ReturnType<typeof stats>) {
    return {
      a: s.a / NS_PER_MS,
      b: s.b / NS_PER_MS,
      p95A: s.p95A / NS_PER_MS,
      p95B: s.p95B / NS_PER_MS,
      gain: s.gain / NS_PER_MS,
      mad: s.mad / NS_PER_MS,
      lower: s.lower / NS_PER_MS,
      upper: s.upper / NS_PER_MS,
      percent: (100 * s.gain) / s.a,
    };
  }
  const aa = stats('aa'),
    ab = stats('ab');
  const noise = Math.abs(aa.gain) + 2 * aa.mad;
  const quiet = noise <= Math.max(NS_PER_MS, (3 * aa.a) / 20);
  function probe(control: 'short' | 'delay') {
    const observed = stats(control);
    const injected = median(
      pairs.filter((p) => p.control === control).map((p) => nanoseconds(p.b.delayMs))
    );
    const expectedNs = pauses[control] * NS_PER_MS;
    const tolerance = expectedNs / 4;
    const detected =
      Math.abs(injected - expectedNs) <= tolerance &&
      -observed.upper > noise &&
      Math.abs(-observed.gain - injected) <= tolerance;
    return { ...report(observed), injected: injected / NS_PER_MS, detected };
  }
  const short = probe('short'),
    long = probe('delay');
  const sensitive = long.detected;
  const threshold = Math.max(noise, ab.a / 20, short.detected ? 0 : pauses.short * NS_PER_MS);
  const verdict =
    !quiet || !sensitive
      ? 'uncalibrated'
      : ab.lower > threshold
        ? 'faster'
        : ab.upper < -threshold
          ? 'slower'
          : 'inconclusive';
  return {
    aa: report(aa),
    ab: report(ab),
    short,
    long,
    noise: noise / NS_PER_MS,
    threshold: threshold / NS_PER_MS,
    quiet,
    sensitive,
    verdict,
  };
}

export type Observation = {
  id: CaseId;
  input: string;
  a: string;
  b: string;
  warmup: { a: Sample; twin: Sample; b: Sample };
  pairs: Pair[];
};
export type Report = {
  head: string;
  core: string;
  baseline: string;
  candidate: string;
  boot: string;
  run: string;
  attempt: string;
  replica: number;
  node: string;
  chromium: string;
  platform: string;
  arch: string;
  cases: Observation[];
};

export function inputHash(id: CaseId) {
  return createHash('sha256')
    .update(JSON.stringify([cases[id], messages(cases[id])]))
    .digest('hex');
}

function checkSample(id: CaseId, sample: Sample) {
  const spec = cases[id];
  const ordered = messages(spec).map((m) => m.id);
  if ('single' in spec) assert.deepEqual(sample.ids, ordered, 'Ordinary scroll draw order differs');
  const expected = ordered.sort();
  assert.deepEqual([...sample.ids].sort(), expected, 'Missing or duplicate IDs');
  const worker = spec.route === 'worker';
  if (spec.task === 'batch')
    assert.equal(sample.snapshotPaused, true, 'Worker resumed before snapshot');
  assert.deepEqual([...sample.posted].sort(), worker ? expected : [], 'Posted IDs differ');
  assert.equal(
    sample.receipts.length,
    worker ? (spec.count === 240 ? 12 : 1) : 0,
    'Unexpected receipt count'
  );
  assert(sample.receipts.every((t) => Number.isFinite(t) && t >= 0));
  assert(sample.perId === 0 || (worker && sample.perId === spec.count), 'Partial receipt outcomes');
  const frames =
    spec.task === 'batch' ? 0 : spec.task === 'mixed' ? 1 : spec.warmFrames + spec.frames;
  assert.equal(sample.elapsed.length, frames, 'Incomplete frame sequence');
  assert.equal(sample.intervals.length, Math.max(0, frames - 1));
  assert([...sample.elapsed, ...sample.intervals].every((t) => t >= 0 && Number.isFinite(t)));
  assert(sample.wall > 0 && Number.isFinite(sample.wall));
  assert.equal(
    sample.ms,
    spec.task === 'render'
      ? sample.elapsed.slice(spec.warmFrames).reduce((a, b) => a + b, 0)
      : sample.wall
  );
  assert(spec.task === 'batch' ? sample.pixels === 0 : sample.pixels > 0, 'Empty canvas');
}

function check(row: Observation, replica: number) {
  assert.equal(row.input, inputHash(row.id), 'Fixture mismatch');
  for (const sample of [row.warmup.a, row.warmup.twin, row.warmup.b]) {
    checkSample(row.id, sample);
  }
  const metrics = analyze(row.pairs, replica, row.id);
  const spec = cases[row.id];
  if (spec.task === 'render' && spec.mode !== 'scroll') {
    const control = row.warmup.a;
    assert(
      control.fixedDigest && /^[0-9a-f]{64}$/.test(control.fixedDigest),
      'Missing fixed raster'
    );
    for (const sample of [
      row.warmup.twin,
      row.warmup.b,
      ...row.pairs.flatMap((pair) => [pair.a, pair.b]),
    ]) {
      assert.equal(sample.fixedDigest, control.fixedDigest, 'Fixed raster differs');
      assert.deepEqual(sample.ids, control.ids, 'Fixed draw order differs');
    }
  }
  const normal = row.pairs.filter((p) => p.control === 'ab');
  const stats = (side: 'a' | 'b') => {
    const samples = normal.map((p) => p[side]);
    const p95 = (values: number[]) =>
      values.length ? values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] : null;
    return {
      frameP95: p95(
        samples.flatMap((x) => x.intervals.slice(spec.task === 'render' ? spec.warmFrames : 0))
      ),
      receiptP95: p95(samples.flatMap((x) => x.receipts)),
      wall: median(samples.map((x) => x.wall)),
    };
  };
  return { ...metrics, diagnostics: { a: stats('a'), b: stats('b') } };
}

export function compare(first: Report, second: Report) {
  assert(
    first.replica === 1 &&
      second.replica === 2 &&
      first.boot &&
      second.boot &&
      first.boot !== second.boot,
    'Expected distinct runners'
  );
  for (const key of [
    'head',
    'core',
    'baseline',
    'candidate',
    'run',
    'attempt',
    'node',
    'chromium',
    'platform',
    'arch',
  ] as const) {
    assert(first[key] && first[key] === second[key], 'Runner mismatch: ' + key);
  }
  for (const report of [first, second]) {
    assert.deepEqual(
      report.cases.map((row) => row.id),
      Object.keys(cases),
      'Incomplete cases'
    );
  }
  return first.cases.map((left, i) => {
    const right = second.cases[i];
    assert(right);
    for (const key of ['input', 'a', 'b'] as const) {
      assert(
        /^[0-9a-f]{64}$/.test(left[key]) && right[key] === left[key],
        'Runner fixture or bundle mismatch'
      );
    }

    const a = check(left, 1),
      b = check(right, 2);
    const verdict =
      !a.sensitive || !b.sensitive || !a.quiet || !b.quiet
        ? 'uncalibrated'
        : left.a === left.b
          ? 'identical bundles'
          : a.verdict === b.verdict
            ? a.verdict
            : 'not reproduced';
    return { id: left.id, measurements: [a, b], verdict };
  });
}
