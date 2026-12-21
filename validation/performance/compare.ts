// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { compare, type Report } from './analysis.ts';

const directory = process.argv[2];
assert(directory);
const read = (replica: number): Report => {
  const report = JSON.parse(
    readFileSync(join(directory, 'replica-' + replica + '.json'), 'utf8')
  ) as Report;
  assert.equal(report.head, process.env.GITHUB_SHA);
  assert.equal(report.run, process.env.GITHUB_RUN_ID);
  assert.equal(report.attempt, process.env.GITHUB_RUN_ATTEMPT);
  return report;
};
const first = read(1);
const results = compare(first, read(2));
console.log('## Paired overlay measurements');
for (const sha of [first.baseline, first.candidate]) {
  assert(/^[0-9a-f]{40}$/.test(sha));
}
console.log('A `' + first.baseline + '` → B `' + first.candidate + '`\n');
console.log(
  'Positive A/B values favor B. All intervals are in milliseconds. Sensitivity uses 5 and 300 ms delays.\n'
);
console.log(
  '| Workload | Runner | A | B | Paired gain | A/A gain ± 2 MAD | Observed 5 / 300 | Controls | Both runners |'
);
console.log('|---|---|---:|---:|---:|---:|---:|---|---|');
for (const { id, measurements, verdict } of results) {
  for (const [index, { aa, ab, short, long, quiet, sensitive }] of measurements.entries()) {
    console.log(
      [
        '',
        id,
        index + 1,
        ab.a.toFixed(2),
        ab.b.toFixed(2),
        ab.percent.toFixed(1) + '%',
        aa.gain.toFixed(2) + ' ± ' + (2 * aa.mad).toFixed(2),
        [short, long].map((p) => (-p.gain).toFixed(2) + (p.detected ? ' ✓' : ' ✗')).join(' / '),
        [quiet ? 'A/A OK' : 'noisy', sensitive ? 'delay OK' : 'delay missed'].join(', '),
        verdict,
        '',
      ].join('|')
    );
  }
}
console.log('\n### Timing details in milliseconds\n');
console.log(
  '| Workload | Runner | Total wall A → B | Batch receipt P95 A → B | Frame interval P95 A → B |'
);
console.log('|---|---|---:|---:|---:|');
for (const { id, measurements } of results) {
  for (const [
    index,
    {
      diagnostics: { a, b },
    },
  ] of measurements.entries()) {
    const pair = (x: number | null | undefined, y: number | null | undefined) =>
      x == null || y == null ? '–' : x.toFixed(2) + ' → ' + y.toFixed(2);
    console.log(
      [
        '',
        id,
        index + 1,
        pair(a.wall, b.wall),
        pair(a.receiptP95, b.receiptP95),
        pair(a.frameP95, b.frameP95),
        '',
      ].join('|')
    );
  }
}
console.log(
  '\nMixed measures ingress to the first complete frame. Worker batches measure admission with rendering paused. Render measures summed work in 48 complete callbacks after 12 warm frames, excluding the wait for animation frames. These results do not establish display latency on YouTube.'
);
