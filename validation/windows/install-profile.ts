// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { BrowserType } from '@playwright/test';

import {
  readCompositionRuntimeSelector,
  runChromeInstallation,
  runNaturalChromeQualification,
} from './chrome-install.ts';
import { readCloneReaderSelector } from './clone-reader-retirement.ts';
import { runFirefoxInstallation } from './firefox-install.ts';
import { readReplayRewindSelector } from './replay-rewind-retry.ts';

type LiveObservation = { mode: 'duration'; duration_seconds: 1200 };
type InstallationOptions = {
  browserName: 'chrome' | 'msedge' | 'firefox';
  chromium?: BrowserType;
  root: string;
  output: string;
  installation: 'extension' | 'userscript';
  headless?: boolean;
  liveUrls?: string[];
  liveObservation?: LiveObservation | null;
};

export function validateLiveObservation(value: unknown = null): LiveObservation | null {
  assert(value === null || (value && typeof value === 'object'), 'Invalid live observation option');
  if (value === null) return null;
  assert.deepEqual(
    Object.keys(value).sort(),
    ['duration_seconds', 'mode'],
    'Invalid live observation fields'
  );
  const observation = value as Record<string, unknown>;
  assert.equal(observation.mode, 'duration', 'Invalid live observation mode');
  assert.equal(observation.duration_seconds, 1200, 'Invalid live observation duration');
  return { mode: 'duration', duration_seconds: 1200 };
}

export async function run(options: InstallationOptions) {
  const liveObservation = validateLiveObservation(options.liveObservation);
  if (await readReplayRewindSelector(options.root)) {
    assert.equal(options.browserName, 'msedge', 'Replay rewind requires installed Edge');
    assert.equal(options.installation, 'extension', 'Replay rewind requires the extension');
    assert.equal(options.headless ?? false, false, 'Replay rewind requires headed Edge');
    assert.equal(liveObservation, null, 'Replay rewind cannot use duration observation');
    assert.deepEqual(options.liveUrls ?? [], [], 'Replay rewind cannot use public URLs');
  }
  if (await readCompositionRuntimeSelector(options.root)) {
    assert.equal(options.browserName, 'msedge', 'Composition runtime requires installed Edge');
    assert.equal(options.installation, 'extension', 'Composition runtime requires the extension');
    assert.equal(options.headless ?? false, false, 'Composition runtime requires headed Edge');
    assert.equal(liveObservation, null, 'Composition runtime cannot use duration observation');
    assert.deepEqual(options.liveUrls ?? [], [], 'Composition runtime cannot use public live URLs');
  }
  if (await readCloneReaderSelector(options.root)) {
    assert.equal(options.browserName, 'msedge', 'Clone-reader retirement requires installed Edge');
    assert.equal(
      options.installation,
      'extension',
      'Clone-reader retirement requires the extension'
    );
    assert.equal(options.headless ?? false, false, 'Clone-reader retirement requires headed Edge');
    assert.equal(liveObservation, null, 'Clone-reader retirement cannot use duration observation');
    assert.deepEqual(options.liveUrls ?? [], [], 'Clone-reader retirement cannot use public URLs');
  }
  const qualification = await readNaturalChromeQualification(options.root);
  if (qualification !== null) {
    assert.equal(options.browserName, 'chrome', 'Natural qualification requires Chrome');
    assert.equal(options.headless, false, 'Natural qualification requires headed Chrome');
    assert.equal(
      options.installation,
      'extension',
      'Natural qualification requires extension mode'
    );
    assert.equal(liveObservation, null, 'Natural qualification cannot run duration observation');
    assert.deepEqual(options.liveUrls ?? [], [], 'Natural qualification cannot visit public URLs');
    assert(options.chromium, 'Chromium browser type is required');
    return runNaturalChromeQualification({
      chromium: options.chromium,
      root: options.root,
      output: options.output,
      mode: qualification,
    });
  }
  if (options.browserName === 'firefox') {
    assert.equal(liveObservation, null, 'Firefox duration live observation is not configured');
    assert.equal(
      options.installation,
      'extension',
      'Firefox userscript-manager installation is not configured'
    );
    return runFirefoxInstallation({
      ...options,
      executablePath: join(
        process.env.ProgramFiles ?? 'C:\\Program Files',
        'Mozilla Firefox/firefox.exe'
      ),
    });
  }
  assert(options.chromium, 'Chromium browser type is required');
  return runChromeInstallation({
    ...options,
    chromium: options.chromium,
    browserName: options.browserName,
    liveObservation,
  });
}

/** Source-owned, exclusive selector; the controller's installation route stays unchanged. */
export async function readNaturalChromeQualification(root: string) {
  const directory = join(root, 'validation/windows/inputs');
  let text: string;
  try {
    text = await readFile(join(directory, 'natural-chrome-qualification.json'), 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return null;
    throw error;
  }
  assert(Buffer.byteLength(text, 'utf8') <= 1024, 'Natural qualification selector exceeds cap');
  const value: unknown = JSON.parse(text);
  assert(value && typeof value === 'object' && !Array.isArray(value));
  assert.deepEqual(Object.keys(value), ['naturalChromeQualification']);
  assert('naturalChromeQualification' in value);
  const mode = value.naturalChromeQualification;
  assert(mode === 'launcher' || mode === 'native-tab', 'Unknown natural Chrome qualification');
  const inputs = (await readdir(directory)).filter((name) => name !== '.gitignore');
  assert.deepEqual(
    inputs,
    ['natural-chrome-qualification.json'],
    'Qualification inputs must be exclusive'
  );
  return mode;
}
