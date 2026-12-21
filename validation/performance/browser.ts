// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';

import type { Browser } from 'playwright';

import type { bundle } from './subject.ts';
import { cases, exercise, installProbe, messages, type CaseId } from './workloads.ts';

export async function sample(
  browser: Browser,
  code: Awaited<ReturnType<typeof bundle>>,
  id: CaseId,
  delay: number,
  diagnose = false
) {
  const spec = { ...cases[id], delay };
  const page = await browser.newPage({
    viewport: { width: 1280, height: 1440 },
    serviceWorkers: 'block',
    deviceScaleFactor: 1,
  });
  const errors: string[] = [];
  const origin = 'https://overlay.invalid/';
  try {
    await page.route('**/*', (r) =>
      r.request().url() === origin
        ? r.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><body style="margin:0"></body>',
            headers: {
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp',
            },
          })
        : r.abort()
    );
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(origin);
    assert(await page.evaluate(() => crossOriginIsolated));
    const probe = '(' + installProbe.toString() + ')(' + JSON.stringify(spec) + ');';
    if (spec.route === 'worker') {
      await page.evaluate((source) => {
        window.workerAsset = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      }, probe + code.thread);
    }
    await page.addScriptTag({ content: probe + code.page });
    await page.addScriptTag({ content: 'window.runOverlay=' + exercise.toString() });
    const input = messages(spec.count);
    const result = await page.evaluate(
      async (args) => {
        return Promise.race([
          window.runOverlay(args),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Renderer timeout')), 8000)
          ),
        ]);
      },
      { spec, input, diagnose }
    );
    assert.deepEqual(errors, []);
    return result;
  } catch (error) {
    throw new Error(id + ' ' + errors.join(' '), { cause: error });
  } finally {
    await page.close();
  }
}
