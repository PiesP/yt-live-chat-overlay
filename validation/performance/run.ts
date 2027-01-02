// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';

import { chromium } from '@playwright/test';

import { analyze, inputHash, pauses, schedule, type Pair } from './analysis.ts';
import { sample } from './browser.ts';
import { bundle, git, hash } from './subject.ts';
import { cases, type CaseId } from './workloads.ts';

const [baseline, candidate, replicaId, output] = process.argv.slice(2);
assert(baseline && candidate && output);
const replica = Number(replicaId);
assert(replica === 1 || replica === 2);
const head = git('rev-parse', 'HEAD');
const core = git('rev-parse', 'HEAD:packages/core');
assert.equal(git('-C', 'packages/core', 'rev-parse', 'HEAD'), core);
const a = await bundle(baseline),
  b = await bundle(candidate);
const browser = await chromium.launch();
try {
  const observations = [];
  for (const id of Object.keys(cases) as CaseId[]) {
    const observe = (subject: typeof a, delay = 0, diagnose = false) =>
      sample(browser, subject, id, delay, diagnose);
    const warmup = {
      a: await observe(a, 0, true),
      twin: await observe(a, 0, true),
      b: await observe(b, 0, true),
    };
    const pairs: Pair[] = [];
    for (const spec of schedule(replica)) {
      const left = () => observe(a);
      const right = () => observe(spec.control === 'ab' ? b : a, pauses[spec.control]);
      const [first, second] =
        spec.order === 'ab' ? [await left(), await right()] : [await right(), await left()];
      pairs.push({
        ...spec,
        a: spec.order === 'ab' ? first : second,
        b: spec.order === 'ab' ? second : first,
      });
    }
    const metrics = analyze(pairs, replica, id);
    const identity = (code: typeof a) =>
      cases[id].route === 'main' ? code.mainHash : hash(code.mainHash + code.workerHash);
    console.log(id, metrics);
    observations.push({
      id,
      input: inputHash(id),
      a: identity(a),
      b: identity(b),
      warmup,
      pairs,
      metrics,
    });
  }
  const report = {
    head,
    core,
    baseline,
    candidate,
    replica,
    run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
    boot: hash(readFileSync('/proc/sys/kernel/random/boot_id')),
    platform: process.platform,
    arch: process.arch,
    os: release(),
    cpu: cpus()[0]?.model,
    cores: cpus().length,
    ram: totalmem(),
    node: process.version,
    chromium: browser.version(),
    image: process.env.ImageVersion,
    sources: [a.sources, b.sources],
    bundles: [a, b].map(({ mainHash, workerHash }) => ({ mainHash, workerHash })),
    cases: observations,
  };
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
} finally {
  await browser.close();
}
