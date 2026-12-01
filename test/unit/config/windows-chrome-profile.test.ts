// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import type { BrowserContext, BrowserType, Page } from '@playwright/test';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import * as chromeInstallModule from '../../../validation/windows/chrome-install.ts';
import * as firefoxInstallModule from '../../../validation/windows/firefox-install.ts';
import * as installProfileModule from '../../../validation/windows/install-profile.ts';
import * as liveRenderingModule from '../../../validation/windows/live-rendering.ts';
import * as naturalChromeModule from '../../../validation/windows/natural-chrome.ts';

const {
  capturePublicOpacitySettings,
  cleanupChromeInstallation,
  enableDeveloperMode,
  readOwnedBrowserProcessId,
  isOwnedManagerOptionsUrl,
  readManagerUiLabels,
  readPublicPageState,
  requireLiveSuccess,
  requireManagerUiLabels,
  selectPublicSeekTarget,
  preparePublicVideoPlayback,
  ownedExtensionResourcePath,
  diagnoseUnsafeOriginConsole,
  redactChromeDiagnosticText,
  compareOwnedExtensionResourceBody,
  beginOwnedExtensionResourceCapture,
  beginConnectionAllowlistReportCapture,
  beginCommittedPolicyNavigation,
  installConnectionAllowlistObserver,
  drainConnectionAllowlistObserver,
  readBoundedPackagedResource,
  readBundledUserscriptVersion,
} = chromeInstallModule;

describe('public opacity settings snapshot', () => {
  it('waits for the handle within the remaining budget and captures the same document', async () => {
    const settings = { outline: { enabled: true, opacity: 0.8 } };
    const getSettings = vi.fn(() => settings);
    const dispose = vi.fn(async () => {});
    const waitForFunction = vi.fn(async (read: () => unknown) => {
      const script = `(${read})()`;
      expect(runInNewContext(script, { window: {} })).toBe(false);
      const snapshot: unknown = runInNewContext(script, {
        window: { __ytChatOverlay: { getSettings } },
        performance: { timeOrigin: 51 },
      });
      return { jsonValue: async () => snapshot, dispose };
    });
    const page = { waitForFunction } as unknown as Page;

    expect(await capturePublicOpacitySettings(page, 1400)).toEqual({
      status: 'captured',
      settings,
      timeOrigin: 51,
    });
    expect(waitForFunction).toHaveBeenCalledWith(expect.any(Function), undefined, {
      timeout: 1400,
    });
    expect(getSettings).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('caps waits and distinguishes a missing handle from a browser evaluation error', async () => {
    const waitForFunction = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('private timeout details'), { name: 'TimeoutError' })
      )
      .mockRejectedValueOnce(new Error('private evaluation details'));
    const page = { waitForFunction } as unknown as Page;

    expect(await capturePublicOpacitySettings(page, 0)).toEqual({
      status: 'unverified',
      reason: 'page-budget-exhausted',
    });
    expect(waitForFunction).not.toHaveBeenCalled();
    expect(await capturePublicOpacitySettings(page, 12_000)).toEqual({
      status: 'unverified',
      reason: 'handle-unavailable',
    });
    expect(waitForFunction).toHaveBeenCalledWith(expect.any(Function), undefined, {
      timeout: 10_000,
    });
    expect(await capturePublicOpacitySettings(page, 1000)).toEqual({
      status: 'unverified',
      reason: 'evaluation-failed',
    });
  });

  it('reports a settings read failure without serializing the page exception', async () => {
    const dispose = vi.fn(async () => {});
    const waitForFunction = vi.fn(async (read: () => unknown) => {
      const snapshot: unknown = runInNewContext(`(${read})()`, {
        window: {
          __ytChatOverlay: {
            getSettings() {
              throw new Error('private settings details');
            },
          },
        },
      });
      return { jsonValue: async () => snapshot, dispose };
    });
    const page = { waitForFunction } as unknown as Page;

    expect(await capturePublicOpacitySettings(page, 1000)).toEqual({
      status: 'unverified',
      reason: 'read-failed',
    });
    expect(dispose).toHaveBeenCalledOnce();
  });
});

function playbackPage(video: {
  muted: boolean;
  paused: boolean;
  readyState: number;
  currentTime: number;
  error: { code: number } | null;
  play: () => Promise<void>;
}) {
  const evaluate = vi.fn(async (read: (element: typeof video) => unknown) => read(video));
  const first = vi.fn(() => ({ evaluate }));
  const locator = vi.fn(() => ({ first }));
  return { page: { locator } as unknown as Page, evaluate, locator };
}

describe('native public video preparation', () => {
  it('mutes and observes playback after the native play request settles', async () => {
    const video = {
      muted: false,
      paused: true,
      readyState: 0,
      currentTime: 4,
      error: null,
      play: vi.fn(async () => {
        video.paused = false;
        video.readyState = 3;
      }),
    };
    const { page, locator } = playbackPage(video);
    expect(await preparePublicVideoPlayback(page)).toMatchObject({
      status: 'passed',
      playResult: 'resolved',
      paused: false,
      readyState: 3,
      errorCode: null,
      currentTime: 4,
    });
    expect(video.muted).toBe(true);
    expect(video.play).toHaveBeenCalledOnce();
    expect(locator).toHaveBeenCalledWith('video');
  });

  it('accepts an already playing native video without a second play request', async () => {
    const video = {
      muted: false,
      paused: false,
      readyState: 4,
      currentTime: 12,
      error: null,
      play: vi.fn(async () => {}),
    };
    const { page } = playbackPage(video);
    expect(await preparePublicVideoPlayback(page)).toMatchObject({
      status: 'passed',
      playResult: 'already-playing',
      paused: false,
      readyState: 4,
    });
    expect(video.play).not.toHaveBeenCalled();
  });

  it('retains a rejected play request as unverified with the native state', async () => {
    const video = {
      muted: false,
      paused: true,
      readyState: 2,
      currentTime: 0,
      error: { code: 4 },
      play: vi.fn(async () => {
        throw new Error('blocked');
      }),
    };
    const { page } = playbackPage(video);
    expect(await preparePublicVideoPlayback(page)).toMatchObject({
      status: 'unverified',
      reason: 'play-rejected',
      playResult: 'rejected',
      paused: true,
      readyState: 2,
      errorCode: 4,
    });
  });
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'yt-chrome-profile-test-'));
  roots.push(root);
  const profile = join(root, 'chrome-install-owned');
  const output = join(root, 'output');
  await mkdir(profile);
  await mkdir(output);
  await writeFile(join(root, 'keep'), 'unrelated fixture');
  return { root, profile, output };
}

describe('installed Chrome acceptance outcomes', () => {
  it('admits only the exact native browser selector before an installed Chromium launch', async () => {
    const paths = await fixture();
    const inputDir = join(paths.root, 'validation/windows/inputs');
    await mkdir(inputDir, { recursive: true });
    const selector = join(inputDir, 'native-browser-apis.json');
    expect(await chromeInstallModule.readNativeBrowserApisSelector(paths.root)).toBe(false);
    await writeFile(selector, JSON.stringify({ scenario: 'native-browser-apis', extra: true }));
    await expect(chromeInstallModule.readNativeBrowserApisSelector(paths.root)).rejects.toThrow();
    await writeFile(selector, JSON.stringify({ scenario: 'native-browser-apis' }));
    expect(await chromeInstallModule.readNativeBrowserApisSelector(paths.root)).toBe(true);
    await writeFile(
      join(inputDir, 'composition-runtime.json'),
      '{"scenario":"composition-runtime"}'
    );
    await expect(chromeInstallModule.readNativeBrowserApisSelector(paths.root)).rejects.toThrow(
      'must be exclusive'
    );
  });

  it('runs the native browser API selector through headed installed Chrome and Edge', async () => {
    const paths = await fixture();
    const inputDir = join(paths.root, 'validation/windows/inputs');
    await mkdir(inputDir, { recursive: true });
    await writeFile(
      join(inputDir, 'native-browser-apis.json'),
      '{"scenario":"native-browser-apis"}'
    );

    const launchError = new Error('installed browser launch reached');
    const launchPersistentContext = vi.fn().mockRejectedValue(launchError);
    for (const browserName of ['chrome', 'msedge'] as const) {
      await expect(
        installProfileModule.run({
          chromium: { launchPersistentContext } as unknown as BrowserType,
          root: paths.root,
          output: paths.output,
          browserName,
          installation: 'extension',
        })
      ).rejects.toBe(launchError);
      expect(launchPersistentContext).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ channel: browserName, headless: false })
      );
    }
  });

  it('admits only the exact composition selector and uses the ordinary installed Edge profile', async () => {
    const paths = await fixture();
    const inputDir = join(paths.root, 'validation/windows/inputs');
    await mkdir(inputDir, { recursive: true });
    const selector = join(inputDir, 'composition-runtime.json');
    expect(await chromeInstallModule.readCompositionRuntimeSelector(paths.root)).toBe(false);
    await writeFile(selector, JSON.stringify({ scenario: 'composition-runtime', extra: true }));
    await expect(chromeInstallModule.readCompositionRuntimeSelector(paths.root)).rejects.toThrow();
    await writeFile(selector, JSON.stringify({ scenario: 'composition-runtime' }));
    expect(await chromeInstallModule.readCompositionRuntimeSelector(paths.root)).toBe(true);

    const launchError = new Error('ordinary Edge launch reached');
    const launchPersistentContext = vi.fn().mockRejectedValueOnce(launchError);
    const launchOwnedNaturalChrome = vi.spyOn(naturalChromeModule, 'launchOwnedNaturalChrome');
    try {
      await expect(
        installProfileModule.run({
          chromium: { launchPersistentContext } as unknown as BrowserType,
          root: paths.root,
          output: paths.output,
          browserName: 'msedge',
          installation: 'extension',
        })
      ).rejects.toBe(launchError);
      expect(launchPersistentContext).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ channel: 'msedge', headless: false })
      );
      expect(launchOwnedNaturalChrome).not.toHaveBeenCalled();
    } finally {
      launchOwnedNaturalChrome.mockRestore();
    }
  });

  it('rejects incompatible composition inputs before browser launch', async () => {
    const paths = await fixture();
    const inputDir = join(paths.root, 'validation/windows/inputs');
    await mkdir(inputDir, { recursive: true });
    await writeFile(
      join(inputDir, 'composition-runtime.json'),
      JSON.stringify({ scenario: 'composition-runtime' })
    );
    const launchPersistentContext = vi.fn();
    const options = {
      chromium: { launchPersistentContext } as unknown as BrowserType,
      root: paths.root,
      output: paths.output,
      browserName: 'msedge' as const,
      installation: 'extension' as const,
    };
    await expect(
      chromeInstallModule.runChromeInstallation({ ...options, browserName: 'chrome' })
    ).rejects.toThrow('requires installed Edge');
    await expect(
      chromeInstallModule.runChromeInstallation({ ...options, installation: 'userscript' })
    ).rejects.toThrow('requires the extension');
    await expect(
      chromeInstallModule.runChromeInstallation({
        ...options,
        liveUrls: ['https://www.youtube.com/watch?v=public'],
      })
    ).rejects.toThrow('cannot use public live URLs');
    await expect(
      chromeInstallModule.runChromeInstallation({ ...options, headless: true })
    ).rejects.toThrow('requires headed Edge');
    await expect(
      chromeInstallModule.runChromeInstallation({
        ...options,
        liveObservation: { mode: 'duration', duration_seconds: 1200 },
      })
    ).rejects.toThrow('cannot use duration observation');
    await writeFile(
      join(inputDir, 'settings-persistence.json'),
      JSON.stringify({ scenario: 'settings-persistence' })
    );
    await expect(chromeInstallModule.runChromeInstallation(options)).rejects.toThrow(
      'cannot combine selectors'
    );
    await rm(join(inputDir, 'settings-persistence.json'));
    await writeFile(
      join(inputDir, 'backlog-reset.json'),
      JSON.stringify({ scenario: 'backlog-reset' })
    );
    await expect(chromeInstallModule.runChromeInstallation(options)).rejects.toThrow(
      'Composition runtime cannot combine selectors'
    );
    expect(launchPersistentContext).not.toHaveBeenCalled();
  });

  it('rejects unsupported composition browsers through the actual installation dispatcher', async () => {
    const paths = await fixture();
    const inputs = join(paths.root, 'validation/windows/inputs');
    await mkdir(inputs, { recursive: true });
    await writeFile(join(inputs, 'composition-runtime.json'), '{"scenario":"composition-runtime"}');
    const launchPersistentContext = vi.fn();
    const runFirefox = vi
      .spyOn(firefoxInstallModule, 'runFirefoxInstallation')
      .mockRejectedValue(new Error('Firefox setup must not run'));
    try {
      for (const browserName of ['firefox', 'chrome'] as const) {
        await expect(
          installProfileModule.run({
            chromium: { launchPersistentContext } as unknown as BrowserType,
            browserName,
            root: paths.root,
            output: paths.output,
            installation: 'extension',
          })
        ).rejects.toThrow('Composition runtime requires installed Edge');
      }
      expect(runFirefox).not.toHaveBeenCalled();
      expect(launchPersistentContext).not.toHaveBeenCalled();
    } finally {
      runFirefox.mockRestore();
    }
  });

  it('rejects companion focused inputs and both upgrade inputs before installed composition setup', async () => {
    const paths = await fixture();
    const inputs = join(paths.root, 'validation/windows/inputs');
    const upgrades = join(paths.root, 'validation/windows/release-upgrade');
    await mkdir(inputs, { recursive: true });
    await mkdir(upgrades, { recursive: true });
    await writeFile(join(inputs, 'composition-runtime.json'), '{"scenario":"composition-runtime"}');
    const launchPersistentContext = vi.fn();
    const options = {
      chromium: { launchPersistentContext } as unknown as BrowserType,
      browserName: 'msedge' as const,
      root: paths.root,
      output: paths.output,
      installation: 'extension' as const,
    };
    for (const name of ['viewing-experience-ime.json', 'unknown-focused.json']) {
      await writeFile(join(inputs, name), '{}');
      await expect(installProfileModule.run(options)).rejects.toThrow(
        'Composition runtime cannot combine selectors'
      );
      await rm(join(inputs, name));
    }
    for (const name of ['input.json', 'extension-input.json']) {
      await writeFile(join(upgrades, name), '{}');
      await expect(installProfileModule.run(options)).rejects.toThrow(
        'Composition runtime cannot use upgrade inputs'
      );
      await rm(join(upgrades, name));
    }
    expect(launchPersistentContext).not.toHaveBeenCalled();
  });

  it('selects the owned natural Chrome route only for focused public tab visibility', async () => {
    const paths = await fixture();
    const inputDir = join(paths.root, 'validation/windows/inputs');
    await mkdir(inputDir, { recursive: true });
    await writeFile(
      join(inputDir, 'chat-request-deadline.json'),
      JSON.stringify({ scenario: 'chat-request-deadline' })
    );
    const before = (await readdir(paths.root)).sort();
    const launchPersistentContext = vi.fn();
    const launchOwnedNaturalChrome = vi
      .spyOn(naturalChromeModule, 'launchOwnedNaturalChrome')
      .mockRejectedValueOnce(new Error('owned natural Chrome launch reached'));
    try {
      await expect(
        chromeInstallModule.runChromeInstallation({
          chromium: { launchPersistentContext } as unknown as BrowserType,
          root: paths.root,
          output: paths.output,
          browserName: 'chrome',
          installation: 'extension',
          liveUrls: ['https://www.youtube.com/watch?v=public'],
        })
      ).rejects.toThrow('owned natural Chrome launch reached');
      expect(launchOwnedNaturalChrome).toHaveBeenCalledOnce();
      expect(launchPersistentContext).not.toHaveBeenCalled();
      expect((await readdir(paths.root)).sort()).toEqual(before);
    } finally {
      launchOwnedNaturalChrome.mockRestore();
    }
  });

  it('keeps focused Edge runs on the ordinary installed profile', async () => {
    const paths = await fixture();
    const inputDir = join(paths.root, 'validation/windows/inputs');
    await mkdir(inputDir, { recursive: true });
    await writeFile(
      join(inputDir, 'chat-request-deadline.json'),
      JSON.stringify({ scenario: 'chat-request-deadline' })
    );
    const launchError = new Error('ordinary Edge launch reached');
    const launchPersistentContext = vi.fn().mockRejectedValueOnce(launchError);
    const launchOwnedNaturalChrome = vi.spyOn(naturalChromeModule, 'launchOwnedNaturalChrome');
    try {
      await expect(
        chromeInstallModule.runChromeInstallation({
          chromium: { launchPersistentContext } as unknown as BrowserType,
          root: paths.root,
          output: paths.output,
          browserName: 'msedge',
          installation: 'extension',
          liveUrls: ['https://www.youtube.com/watch?v=public'],
        })
      ).rejects.toBe(launchError);
      expect(launchPersistentContext).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ channel: 'msedge' })
      );
      expect(launchOwnedNaturalChrome).not.toHaveBeenCalled();
    } finally {
      launchOwnedNaturalChrome.mockRestore();
    }
  });

  it('records extension input preflight failure and removes its profile before browser launch', async () => {
    const paths = await fixture();
    const inputDir = join(paths.root, 'validation/windows/release-upgrade');
    await mkdir(join(inputDir, 'public-v0.45.7-chrome'), { recursive: true });
    await writeFile(
      join(inputDir, 'extension-input.json'),
      JSON.stringify({
        schemaVersion: 1,
        previousVersion: '0.45.7',
        candidateVersion: '0.45.8',
        publicAssetUrl:
          'https://github.com/PiesP/yt-live-chat-overlay/releases/download/v0.45.7/yt-live-chat-overlay-chrome.zip',
        publicArchive: {
          path: 'validation/windows/release-upgrade/public-v0.45.7-chrome/artifact.zip',
          sha256: '0'.repeat(64),
        },
        previousExtension: {
          path: 'validation/windows/release-upgrade/public-v0.45.7-chrome/unpacked',
          inventorySha256: '0'.repeat(64),
        },
        candidateExtension: { inventorySha256: '0'.repeat(64) },
      })
    );
    const before = (await readdir(paths.root)).sort();
    const launchPersistentContext = vi.fn();
    await expect(
      chromeInstallModule.runChromeInstallation({
        chromium: { launchPersistentContext } as unknown as BrowserType,
        root: paths.root,
        output: paths.output,
        installation: 'extension',
      })
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(launchPersistentContext).not.toHaveBeenCalled();
    expect((await readdir(paths.root)).sort()).toEqual(before);
    const evidence = JSON.parse(
      await readFile(join(paths.output, 'installation-result.json'), 'utf8')
    );
    expect(evidence.extensionUpgrade).toEqual({
      status: 'failed',
      transition: 'extension-input-unverified',
      activeStage: 'input-preflight',
    });
    expect(evidence.cleanup).toMatchObject({
      profileRemoved: true,
      errorCount: 0,
    });
  });

  it('observes only the public top watch frame and drains callback and pending reports once', () => {
    const id = 'a'.repeat(32);
    const instances: Array<{
      callback: (reports: unknown[]) => void;
      options: unknown;
      pending: unknown[];
    }> = [];
    class FakeReportingObserver {
      pending: unknown[] = [];
      constructor(
        readonly callback: (reports: unknown[]) => void,
        readonly options: unknown
      ) {
        instances.push(this);
      }
      observe() {}
      takeRecords() {
        return this.pending.splice(0);
      }
    }
    const window: { top?: unknown; __ytPolicyReportState?: unknown } = {};
    window.top = window;
    const sandbox = {
      window,
      location: { protocol: 'https:', hostname: 'www.youtube.com', pathname: '/watch' },
      ReportingObserver: FakeReportingObserver,
      URL,
      performance: { now: () => 12.7 },
    };
    const install = () =>
      runInNewContext(
        `(${installConnectionAllowlistObserver.toString()})(${JSON.stringify(id)})`,
        sandbox
      );
    const drain = () =>
      runInNewContext(`(${drainConnectionAllowlistObserver.toString()})()`, sandbox) as {
        status: string;
        records: Array<Record<string, unknown>>;
        overflow: number;
      } | null;
    window.top = {};
    install();
    expect(instances).toHaveLength(0);
    window.top = window;
    sandbox.location.pathname = '/feed';
    install();
    expect(instances).toHaveLength(0);
    sandbox.location.pathname = '/watch';
    install();
    expect(instances[0]?.options).toEqual({ types: ['connection-allowlist'], buffered: true });
    const report = (connection: string) => ({
      type: 'connection-allowlist',
      body: {
        connection,
        url: 'https://www.youtube.com/watch?v=secret&token=private',
        disposition: 'report',
        allowlist: ['secret-policy'],
      },
    });
    instances[0]?.callback([report(`chrome-extension://${id}/page-script.js`)]);
    instances[0]?.pending.push(report(`chrome-extension://${id}/workers/renderer.js?secret=1`));
    instances[0]?.pending.push(report('https://other.example/secret'));
    const first = drain();
    expect(first).toMatchObject({ status: 'supported', overflow: 0 });
    expect(first?.records).toHaveLength(2);
    expect(first?.records[0]).toMatchObject({
      documentElapsedMs: 13,
      ownedResourcePath: 'page-script.js',
      ownedExtensionOriginOnly: false,
    });
    expect(first?.records[1]).toMatchObject({
      ownedResourcePath: null,
      ownedExtensionOriginOnly: true,
    });
    expect(JSON.stringify(first)).not.toContain('secret-policy');
    expect(JSON.stringify(first)).not.toContain('secret=1');
    expect(drain()?.records).toHaveLength(0);
    instances[0]?.callback([report(`chrome-extension://${id}:123/page-script.js`)]);
    expect(drain()?.records).toMatchObject([
      { ownedResourcePath: null, ownedExtensionOriginOnly: true },
    ]);
    instances[0]?.callback(
      Array.from({ length: 18 }, () => report(`chrome-extension://${id}/page-script.js`))
    );
    expect(drain()).toMatchObject({ overflow: 2 });
  });

  it('distinguishes an unavailable page observer from a supported empty observer', () => {
    const window: { top?: unknown } = {};
    window.top = window;
    const sandbox = {
      window,
      location: { protocol: 'https:', hostname: 'www.youtube.com', pathname: '/watch' },
      URL,
      performance: { now: () => 0 },
    };
    runInNewContext(
      `(${installConnectionAllowlistObserver.toString()})(${JSON.stringify('a'.repeat(32))})`,
      sandbox
    );
    expect(
      runInNewContext(`(${drainConnectionAllowlistObserver.toString()})()`, sandbox)
    ).toMatchObject({ status: 'unsupported', records: [], overflow: 0 });
  });

  it('bounds policy report output across navigations without exposing report URLs', async () => {
    const id = 'a'.repeat(32);
    const record = {
      documentUrl: 'https://www.youtube.com/watch?v=secret&token=private',
      documentElapsedMs: 10,
      ownedResourcePath: 'page-script.js',
      ownedExtensionOriginOnly: false,
      disposition: 'enforce' as const,
    };
    const states = [
      { status: 'supported', records: Array.from({ length: 12 }, () => record), overflow: 0 },
      { status: 'supported', records: Array.from({ length: 7 }, () => record), overflow: 2 },
    ];
    const page = {
      addInitScript: vi.fn(async () => {}),
      evaluate: vi.fn(async () => states.shift()),
    } as unknown as Page;
    const capture = await beginConnectionAllowlistReportCapture(page, id);
    await capture.drain('initial-watch');
    await capture.drain('next-watch');
    const result = capture.finish();
    expect(result).toMatchObject({ status: 'observed', overflow: 5 });
    expect(result.records).toHaveLength(16);
    expect(result.records[0]?.documentUrlSha256).toBe(
      createHash('sha256').update(record.documentUrl).digest('hex')
    );
    expect(result.records[12]?.navigation).toBe('next-watch');
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it.each([
    [undefined, 'observer-missing', 'unverified'],
    [{ status: 'unsupported', records: [], overflow: 0 }, 'unsupported', 'unsupported'],
    [{ status: 'supported', records: [], overflow: 0 }, 'supported', 'supported-no-records'],
  ])('keeps absent policy reports diagnostic-only: %s', async (state, drainStatus, status) => {
    const page = {
      addInitScript: vi.fn(async () => {}),
      evaluate: vi.fn(async () => state),
    } as unknown as Page;
    const capture = await beginConnectionAllowlistReportCapture(page, 'a'.repeat(32));
    await capture.drain('initial-watch');
    expect(capture.finish()).toMatchObject({
      status,
      records: [],
      drains: [{ navigation: 'initial-watch', status: drainStatus }],
    });
  });

  it('rejects a malformed page report before it reaches the saved receipt', async () => {
    const page = {
      addInitScript: vi.fn(async () => {}),
      evaluate: vi.fn(async () => ({
        status: 'supported',
        overflow: 0,
        records: [
          {
            documentUrl: 'https://www.youtube.com/watch?v=private',
            documentElapsedMs: 2,
            ownedResourcePath: 'private-resource.js',
            ownedExtensionOriginOnly: false,
            disposition: 'enforce',
          },
        ],
      })),
    } as unknown as Page;
    const capture = await beginConnectionAllowlistReportCapture(page, 'a'.repeat(32));
    await capture.drain('initial-watch');
    expect(capture.finish()).toMatchObject({ status: 'unverified', records: [] });
    expect(JSON.stringify(capture.finish())).not.toContain('private');
  });

  it('bounds a never-settling policy drain and marks its evidence unverified', async () => {
    vi.useFakeTimers();
    try {
      const page = {
        addInitScript: vi.fn(async () => {}),
        evaluate: vi.fn(() => new Promise(() => {})),
      } as unknown as Page;
      const capture = await beginConnectionAllowlistReportCapture(page, 'a'.repeat(32));
      const draining = capture.drain('initial-watch');
      await vi.advanceTimersByTimeAsync(3_000);
      await draining;
      expect(capture.finish()).toMatchObject({
        status: 'unverified',
        drains: [{ navigation: 'initial-watch', status: 'drain-timeout' }],
        records: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a policy drain that resolves after its bounded result was saved', async () => {
    vi.useFakeTimers();
    try {
      let resolveEvaluate!: (value: unknown) => void;
      const page = {
        addInitScript: vi.fn(async () => {}),
        evaluate: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveEvaluate = resolve;
            })
        ),
      } as unknown as Page;
      const capture = await beginConnectionAllowlistReportCapture(page, 'a'.repeat(32));
      const draining = capture.drain('initial-watch');
      await vi.advanceTimersByTimeAsync(3_000);
      await draining;
      const before = JSON.stringify(capture.finish());
      resolveEvaluate({
        status: 'supported',
        overflow: 0,
        records: [
          {
            documentUrl: 'https://www.youtube.com/watch?v=private',
            documentElapsedMs: 1,
            ownedResourcePath: 'page-script.js',
            ownedExtensionOriginOnly: false,
            disposition: 'report',
          },
        ],
      });
      await Promise.resolve();
      expect(JSON.stringify(capture.finish())).toBe(before);
      expect(before).not.toContain('private');
    } finally {
      vi.useRealTimers();
    }
  });

  it('attributes reports to the last committed main-frame document after navigation failure', async () => {
    const page = new EventEmitter();
    const mainFrame = { url: () => 'https://www.youtube.com/watch?v=next' };
    Object.assign(page, { mainFrame: () => mainFrame });
    const navigation = beginCommittedPolicyNavigation(page as unknown as Page);
    navigation.beginNextNavigation('https://www.youtube.com/watch?v=next');
    const failedGoto = async (committed: boolean) => {
      if (committed) page.emit('framenavigated', mainFrame);
      throw new Error('navigation failed');
    };
    await expect(failedGoto(false)).rejects.toThrow('navigation failed');
    page.emit('framenavigated', {});
    expect(navigation.current()).toBe('initial-watch');
    await expect(failedGoto(true)).rejects.toThrow('navigation failed');
    expect(navigation.current()).toBe('next-watch');
    navigation.stop();
    expect(page.listenerCount('framenavigated')).toBe(0);
  });

  it('leaves a committed unexpected document unattributed', () => {
    const page = new EventEmitter();
    const mainFrame = { url: () => 'https://www.youtube.com/watch?v=unrelated' };
    Object.assign(page, { mainFrame: () => mainFrame });
    const navigation = beginCommittedPolicyNavigation(page as unknown as Page);
    navigation.beginNextNavigation('https://www.youtube.com/watch?v=next');
    page.emit('framenavigated', mainFrame);
    expect(navigation.current()).toBe('unknown');
    navigation.stop();
  });
  it('reads the installed script version from a bounded bundle without a source package manifest', async () => {
    const { root } = await fixture();
    await mkdir(join(root, 'dist'));
    const script = join(root, 'dist', 'yt-live-chat-overlay.user.js');
    const metadata = (version: string, grant = 'unsafeWindow') =>
      `// ==UserScript==\n// @name YouTube Live Chat Overlay\n// @namespace https://github.com/PiesP\n// @version ${version}\n// @updateURL https://example.invalid/meta.js\n// @downloadURL https://example.invalid/script.js\n// @grant ${grant}\n// ==/UserScript==\n(() => {})();`;
    await writeFile(script, metadata('0.45.8'));
    expect(await readBundledUserscriptVersion(root)).toBe('0.45.8');
    await writeFile(script, metadata('0.45.8', 'GM_getValue'));
    await expect(readBundledUserscriptVersion(root)).rejects.toThrow(/unsafeWindow/u);
    await writeFile(script, metadata('unknown'));
    await expect(readBundledUserscriptVersion(root)).rejects.toThrow();
    await writeFile(
      script,
      metadata('0.45.8').replace('// @version 0.45.8', '// @version 0.45.8\n// @version 9.9.9')
    );
    await expect(readBundledUserscriptVersion(root)).rejects.toThrow(/one @version/u);
  });
  it('reads a packaged file at the size cap and rejects empty or oversized files', async () => {
    const { root } = await fixture();
    const file = join(root, 'resource.js');
    await writeFile(file, '1234');
    expect(await readBoundedPackagedResource(file, 'resource.js', 4)).toEqual(Buffer.from('1234'));
    await writeFile(file, '12345');
    await expect(readBoundedPackagedResource(file, 'resource.js', 4)).rejects.toThrow(
      'exceeds diagnostic body limit'
    );
    await writeFile(file, '');
    await expect(readBoundedPackagedResource(file, 'resource.js', 4)).rejects.toThrow(
      'or is empty'
    );
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a packaged symlink and a file replaced after opening',
    async () => {
      const { root } = await fixture();
      const file = join(root, 'resource.js');
      const replacement = join(root, 'replacement.js');
      const link = join(root, 'link.js');
      await writeFile(file, 'old!');
      await symlink(file, link);
      await expect(readBoundedPackagedResource(link, 'resource.js', 4)).rejects.toThrow();
      await writeFile(replacement, 'new!');
      await expect(
        readBoundedPackagedResource(file, 'resource.js', 4, {
          onOpened: () => rename(replacement, file),
        })
      ).rejects.toThrow('changed during inspection');
    }
  );

  it('accepts only two exact paths at the installed extension ID', () => {
    const id = 'a'.repeat(32);
    for (const path of ['workers/renderer.js', 'page-script.js']) {
      expect(ownedExtensionResourcePath(`chrome-extension://${id}/${path}`, id)).toBe(path);
      expect(
        ownedExtensionResourcePath(`chrome-extension://${id}/${path}?private=1`, id)
      ).toBeNull();
      expect(
        ownedExtensionResourcePath(`chrome-extension://${id}/${path}#fragment`, id)
      ).toBeNull();
      expect(
        ownedExtensionResourcePath(`chrome-extension://${'b'.repeat(32)}/${path}`, id)
      ).toBeNull();
    }
    expect(ownedExtensionResourcePath(`chrome-extension://${id}/workers/other.js`, id)).toBeNull();
    expect(ownedExtensionResourcePath(`https://${id}/page-script.js`, id)).toBeNull();
    expect(ownedExtensionResourcePath('not-a-url', id)).toBeNull();
  });

  it('correlates only bounded owned-resource warnings without recording URL secrets', () => {
    const id = 'a'.repeat(32);
    const frame = 'https://www.youtube.com/watch?v=private&sig=secret';
    const warning = `Unsafe attempt to load URL chrome-extension://${id}/workers/renderer.js from frame with URL ${frame}. Domains, protocols and ports must match.\n`;
    const link = diagnoseUnsafeOriginConsole(warning, frame, id);
    expect(link).toEqual({
      currentDocumentSha256: createHash('sha256').update(frame).digest('hex'),
      ownedResourcePath: 'workers/renderer.js',
      reportedFrameDocumentSha256: createHash('sha256').update(frame).digest('hex'),
    });
    expect(JSON.stringify(link)).not.toMatch(/private|secret/u);
    expect(
      diagnoseUnsafeOriginConsole(warning.replace('. Domains,', ' Domains,'), frame, id)
    ).toMatchObject({ reportedFrameDocumentSha256: null });
    expect(
      diagnoseUnsafeOriginConsole(
        warning.replace('workers/renderer.js', 'workers/other.js'),
        'https://www.youtube.com/watch?v=other',
        id
      )
    ).toMatchObject({ ownedResourcePath: null });
    expect(diagnoseUnsafeOriginConsole(warning.repeat(30), frame, id)).toMatchObject({
      ownedResourcePath: null,
      reportedFrameDocumentSha256: null,
    });
    const redacted = redactChromeDiagnosticText(
      `Unsafe https://user:credential@example.com/watch?v=private&sig=secret and chrome-extension://${id}/page-script.js?token=hidden`
    );
    expect(redacted).not.toMatch(/user|credential|private|secret|hidden|token=/u);
    expect(redacted).toContain('example.com/watch');
    expect(redacted.length).toBeLessThanOrEqual(1000);
    expect(Buffer.byteLength(redactChromeDiagnosticText('🧪'.repeat(1000)))).toBeLessThanOrEqual(
      1000
    );
  });

  it('bounds and hashes only the exact packaged resource body', () => {
    const body = Buffer.from('owned resource');
    const expected = {
      maxBytes: body.length,
      bytes: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
    };
    expect(compareOwnedExtensionResourceBody(body, expected)).toMatchObject({
      status: 'matched',
      bytes: body.length,
      sha256: expected.sha256,
    });
    expect(
      compareOwnedExtensionResourceBody(Buffer.from('other resource'), expected)
    ).toMatchObject({
      status: 'unverified',
      reason: 'body-mismatch',
    });
    expect(compareOwnedExtensionResourceBody(Buffer.alloc(body.length + 1), expected)).toEqual({
      status: 'unverified',
      reason: 'body-overflow',
    });
  });

  it('records completed owned requests and removes its page listeners', async () => {
    const page = new EventEmitter();
    const id = 'a'.repeat(32);
    const expected: Record<string, { maxBytes: number; bytes: number; sha256: string }> = {};
    const resources = ['workers/renderer.js', 'page-script.js'];
    for (const path of resources) {
      const body = Buffer.from(path);
      expected[path] = {
        maxBytes: 100,
        bytes: body.length,
        sha256: createHash('sha256').update(body).digest('hex'),
      };
    }
    let navigation = 'initial-watch';
    let observedAtMs = 0;
    const finish = beginOwnedExtensionResourceCapture(
      page as unknown as Page,
      id,
      expected,
      () => ({
        sourcePhase: 'navigation',
        navigation,
      }),
      () => observedAtMs
    );
    for (navigation of ['initial-watch', 'next-watch']) {
      for (const path of resources) {
        observedAtMs += 5;
        const body = Buffer.from(path);
        const request = {
          url: () => `chrome-extension://${id}/${path}`,
          frame: () => ({ url: () => `https://www.youtube.com/watch?v=${navigation}&sig=private` }),
          resourceType: () => (path === 'page-script.js' ? 'script' : 'fetch'),
          headers: () => ({ 'sec-fetch-mode': 'private-mode', authorization: 'private' }),
          allHeaders: async () => ({
            'sec-fetch-mode': 'cors',
            'sec-fetch-dest': 'script',
            authorization: 'private',
          }),
          sizes: async () => ({ responseBodySize: body.length }),
          response: async () => response,
        };
        const response = {
          request: () => request,
          status: () => 200,
          headers: () => ({ 'content-type': 'application/javascript' }),
          body: async () => body,
        };
        page.emit('request', request);
        observedAtMs += 1;
        page.emit('response', response);
        observedAtMs += 1;
        page.emit('requestfinished', request);
      }
    }
    const result = await finish();
    expect(result).toMatchObject({
      status: 'observed',
      missing: [],
      missingByNavigation: { 'initial-watch': [], 'next-watch': [] },
      overflow: 0,
    });
    expect(result.requests).toHaveLength(4);
    expect(result.requests[0]).toMatchObject({
      documentUrl: 'https://www.youtube.com/watch',
      sourcePhase: 'navigation',
      status: 'matched',
      responseStatus: 200,
      requestedAtMs: 5,
      respondedAtMs: 6,
      finishedAtMs: 7,
      failedAtMs: null,
      resourceType: 'fetch',
      fetchMode: 'cors',
      fetchDest: 'script',
    });
    expect(result.requests[0]?.documentUrlSha256).not.toBe(result.requests[2]?.documentUrlSha256);
    expect(JSON.stringify(result)).not.toContain('private');
    for (const event of ['request', 'response', 'requestfinished', 'requestfailed']) {
      expect(page.listenerCount(event)).toBe(0);
    }
  });

  it('records the bounded Playwright network failure reason for an owned resource', async () => {
    const page = new EventEmitter();
    const id = 'a'.repeat(32);
    const body = Buffer.from('resource');
    const expected = {
      'page-script.js': {
        maxBytes: 100,
        bytes: body.length,
        sha256: createHash('sha256').update(body).digest('hex'),
      },
    };
    const finish = beginOwnedExtensionResourceCapture(
      page as unknown as Page,
      id,
      expected,
      () => ({
        navigation: 'initial-watch',
      }),
      () => 999_999
    );
    const request = {
      url: () => `chrome-extension://${id}/page-script.js`,
      frame: () => ({ url: () => 'https://www.youtube.com/watch?v=private' }),
      failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }),
      resourceType: () => 'untrusted-type',
      allHeaders: async () => {
        throw new Error('headers unavailable');
      },
    };
    page.emit('request', request);
    page.emit('requestfailed', request);
    const result = await finish();
    expect(result.requests[0]).toMatchObject({
      status: 'unverified',
      reason: 'net::ERR_CONNECTION_RESET',
      requestedAtMs: 180_000,
      failedAtMs: 180_000,
      resourceType: null,
      fetchMode: null,
      fetchDest: null,
    });
  });

  it('does not let late allHeaders metadata mutate a completed resource receipt', async () => {
    const page = new EventEmitter();
    const id = 'a'.repeat(32);
    let resolveHeaders!: (headers: Record<string, string>) => void;
    const finish = beginOwnedExtensionResourceCapture(
      page as unknown as Page,
      id,
      { 'page-script.js': { maxBytes: 1, bytes: 1, sha256: 'a'.repeat(64) } },
      () => ({ navigation: 'initial-watch' })
    );
    page.emit('request', {
      url: () => `chrome-extension://${id}/page-script.js`,
      frame: () => ({ url: () => 'https://www.youtube.com/watch?v=private' }),
      resourceType: () => 'script',
      allHeaders: () =>
        new Promise<Record<string, string>>((resolve) => {
          resolveHeaders = resolve;
        }),
    });
    const result = await finish();
    expect(result.requests[0]).toMatchObject({ fetchMode: null, fetchDest: null });
    resolveHeaders({
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'script',
      authorization: 'private-secret',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(result.requests[0]).toMatchObject({ fetchMode: null, fetchDest: null });
    expect(JSON.stringify(result)).not.toContain('private-secret');
  });

  it('keeps the owned request inventory capped when a page repeats one resource', async () => {
    const page = new EventEmitter();
    const id = 'a'.repeat(32);
    const finish = beginOwnedExtensionResourceCapture(
      page as unknown as Page,
      id,
      { 'page-script.js': { maxBytes: 1, bytes: 1, sha256: 'a'.repeat(64) } },
      () => ({ navigation: 'initial-watch' })
    );
    for (let index = 0; index < 17; index++) {
      page.emit('request', {
        url: () => `chrome-extension://${id}/page-script.js`,
        frame: () => ({ url: () => 'https://www.youtube.com/watch?v=private' }),
      });
    }
    const result = await finish();
    expect(result).toMatchObject({ status: 'unverified', overflow: 1 });
    expect(result.requests).toHaveLength(16);
  });

  it.each([
    ['https://accounts.google.com/ServiceLogin', true, false],
    ['https://consent.youtube.com/', false, true],
    ['https://consent.google.com/', false, true],
    ['https://www.youtube.com/watch?v=fixture&next=https://accounts.google.com/', false, false],
    ['https://www.youtube.com/watch?v=fixture&next=https://consent.youtube.com/', false, false],
    ['https://accounts.google.com.attacker.example/', false, false],
    ['https://consent.youtube.com.attacker.example/', false, false],
  ])(
    'classifies redirect hosts without matching URL content: %s',
    async (href, loginRedirect, consentRedirect) => {
      const page = {
        evaluate: async (read: () => unknown) =>
          runInNewContext(`(${read})()`, {
            window: {},
            location: { href },
            URL,
          }),
      };
      expect(await readPublicPageState(page as unknown as Page)).toMatchObject({
        loginRedirect,
        consentRedirect,
      });
    }
  );

  it('uses the shared seek calculation in the Chrome driver', () => {
    expect(selectPublicSeekTarget).toBe(liveRenderingModule.selectPublicSeekTarget);
    expect(selectPublicSeekTarget({ currentTime: 10, start: 0, end: 100 })).toBe(13);
  });

  it.each([
    [
      { Utilities: '도구', Install: '설치', Installed_userscripts: '설치된 유저 스크립트' },
      { utilities: '도구', install: '설치', installedUserscripts: '설치된 유저 스크립트' },
    ],
    [
      {
        Utilities: 'Utilities',
        Install: 'Install',
        Installed_userscripts: 'Installed Userscripts',
      },
      { utilities: 'Utilities', install: 'Install', installedUserscripts: 'Installed Userscripts' },
    ],
  ])('reads bundled manager labels from its owned options page: %j', async (messages, expected) => {
    const optionsUrl = 'chrome-extension://owned/options.html';
    const page = {
      url: () => optionsUrl,
      evaluate: async (read: (id: string) => unknown, id: string) =>
        runInNewContext(`(${read})(${JSON.stringify(id)})`, {
          URL,
          location: { href: optionsUrl },
          chrome: {
            i18n: { getMessage: (key: string) => messages[key as keyof typeof messages] ?? '' },
          },
        }),
    };
    expect(await readManagerUiLabels(page as unknown as Page, 'owned')).toEqual(expected);
  });

  it('rejects manager label lookup outside its owned options page and after navigation', async () => {
    const optionsUrl = 'chrome-extension://owned/options.html';
    for (const url of [
      'about:blank',
      'https://example.com/',
      'chrome-extension://other/options.html',
      'chrome-extension://owned/ask.html',
      'chrome-extension://owned/options.html?token=private',
    ]) {
      expect(isOwnedManagerOptionsUrl(url, 'owned')).toBe(false);
      const evaluate = vi.fn();
      await expect(
        readManagerUiLabels({ url: () => url, evaluate } as unknown as Page, 'owned')
      ).rejects.toThrow('owned options page');
      expect(evaluate).not.toHaveBeenCalled();
    }
    expect(isOwnedManagerOptionsUrl(optionsUrl, 'owned')).toBe(true);
    const evaluateFrom = (frameUrl: string) => (read: (id: string) => unknown, id: string) =>
      runInNewContext(`(${read})(${JSON.stringify(id)})`, {
        URL,
        location: { href: frameUrl },
        chrome: { i18n: { getMessage: () => 'label' } },
      });
    await expect(
      readManagerUiLabels(
        {
          url: () => optionsUrl,
          evaluate: evaluateFrom('https://example.com/'),
        } as unknown as Page,
        'owned'
      )
    ).rejects.toThrow('navigated away');
    let reportedUrl = optionsUrl;
    await expect(
      readManagerUiLabels(
        {
          url: () => reportedUrl,
          evaluate: (read: (id: string) => unknown, id: string) => {
            const labels = evaluateFrom(optionsUrl)(read, id);
            reportedUrl = 'chrome-extension://other/options.html';
            return labels;
          },
        } as unknown as Page,
        'owned'
      )
    ).rejects.toThrow('navigated away after label lookup');
  });

  it('requires three bounded manager UI labels', () => {
    const valid = {
      utilities: 'Utilities',
      install: 'Install',
      installedUserscripts: 'Installed Userscripts',
    };
    expect(requireManagerUiLabels(valid)).toEqual(valid);
    for (const labels of [
      null,
      [],
      { ...valid, utilities: '' },
      { ...valid, install: 'x'.repeat(81) },
      { ...valid, utilities: 'Tools\nother' },
      { ...valid, extra: 'unexpected' },
    ]) {
      expect(() => requireManagerUiLabels(labels)).toThrow();
    }
  });

  it('uses the visible Edge switch and its checked property, while keeping Chrome controls', async () => {
    for (const browserName of ['msedge', 'chrome']) {
      const visible = { checked: browserName === 'chrome', getAttribute: () => 'false' };
      const click = vi.fn(async () => {
        visible.checked = true;
      });
      const locator = vi.fn((selector: string) => {
        const expected = browserName === 'msedge' ? '#dev-switch:visible' : '#devMode';
        if (selector !== expected) throw new Error('Selected a hidden or unsupported toggle');
        return {
          waitFor: vi.fn(async () => {}),
          evaluate: async (read: (element: typeof visible) => boolean) => read(visible),
          click,
        };
      });
      const page = { goto: vi.fn(async () => {}), locator, close: vi.fn(async () => {}) };
      await enableDeveloperMode(
        { newPage: async () => page } as unknown as BrowserContext,
        browserName
      );
      expect(page.goto).toHaveBeenCalledWith(
        browserName === 'msedge' ? 'edge://extensions/' : 'chrome://extensions/'
      );
      expect(locator).toHaveBeenCalledWith(
        browserName === 'msedge' ? '#dev-switch:visible' : '#devMode'
      );
      expect(click).toHaveBeenCalledTimes(browserName === 'msedge' ? 1 : 0);
      expect(visible.checked).toBe(true);
      expect(page.close).toHaveBeenCalledOnce();
    }
  });

  it('rejects an Edge switch that remains disabled after clicking', async () => {
    const switchElement = { checked: false };
    const page = {
      goto: vi.fn(async () => {}),
      locator: vi.fn(() => ({
        waitFor: async () => {},
        evaluate: async (read: (element: typeof switchElement) => boolean) => read(switchElement),
        click: async () => {},
      })),
      close: vi.fn(async () => {}),
    };
    await expect(
      enableDeveloperMode({ newPage: async () => page } as unknown as BrowserContext, 'msedge')
    ).rejects.toThrow('Developer mode is disabled');
    expect(page.close).toHaveBeenCalledOnce();
  });

  it('requires an observed page-policy restriction before accepting extension main rendering', () => {
    const { validateLiveRenderer, countUnexpectedLiveErrors } = liveRenderingModule;
    const blocked = {
      type: 'error',
      text: "This document requires 'TrustedScriptURL' assignment. The action has been blocked.",
      url: 'chrome-extension://owned/page-script.js',
    };
    expect(validateLiveRenderer('worker', 'extension', [], true)).toEqual({
      renderer: 'worker',
      workerPolicyFallback: false,
    });
    expect(validateLiveRenderer('main', 'extension', [blocked], true)).toEqual({
      renderer: 'main',
      workerPolicyFallback: true,
    });
    expect(() => validateLiveRenderer('main', 'extension', [], true)).toThrow();
    expect(() => validateLiveRenderer('main', 'extension', [blocked], false)).toThrow();
    expect(() =>
      validateLiveRenderer('main', 'extension', [{ ...blocked, type: 'info' }], true)
    ).toThrow();
    expect(() =>
      validateLiveRenderer(
        'main',
        'extension',
        [{ ...blocked, url: 'https://www.youtube.com/host.js' }],
        true
      )
    ).toThrow();
    expect(() => validateLiveRenderer('unknown', 'extension', [blocked], true)).toThrow();
    expect(countUnexpectedLiveErrors([blocked], true)).toBe(0);
    expect(countUnexpectedLiveErrors([blocked], false)).toBe(1);
    expect(countUnexpectedLiveErrors([blocked, { type: 'error', text: 'app crashed' }], true)).toBe(
      1
    );
  });
  it('rejects a loaded page that did not render the installed application', () => {
    expect(() => requireLiveSuccess([{ status: 'unverified', canvasAttached: false }])).toThrow();
    expect(() =>
      requireLiveSuccess([{ status: 'passed', canvasAttached: true, renderedMessages: 0 }])
    ).toThrow();
    expect(() =>
      requireLiveSuccess([{ status: 'passed', canvasAttached: true, renderedMessages: 1 }])
    ).not.toThrow();
    expect(() =>
      requireLiveSuccess([
        {
          status: 'passed',
          canvasAttached: true,
          renderedMessages: 1,
          pageErrorTypes: ['TypeError'],
        },
      ])
    ).toThrow();
    expect(() =>
      requireLiveSuccess([
        { status: 'passed', canvasAttached: true, renderedMessages: 1, unexpectedConsoleErrors: 1 },
      ])
    ).toThrow();
  });
  it('separates only named native YouTube failures and removes signed URL queries', () => {
    const { isYouTubeHostError, countUnexpectedLiveErrors, redactDiagnosticText } =
      liveRenderingModule;
    const prefix =
      'Cross-Origin Request Blocked: The Same Origin Policy disallows reading the remote resource at ';
    const host = {
      level: 'error',
      text: `${prefix}https://rr1.googlevideo.com/videoplayback?sig=private`,
    };
    expect(isYouTubeHostError(host)).toBe(true);
    expect(isYouTubeHostError({ ...host, type: 'console' })).toBe(false);
    expect(isYouTubeHostError({ ...host, scriptOrigin: 'moz-extension://candidate' })).toBe(false);
    expect(isYouTubeHostError({ ...host, scriptOrigin: 'chrome-extension://candidate' })).toBe(
      false
    );
    expect(isYouTubeHostError({ ...host, url: 'moz-extension://candidate/background.js' })).toBe(
      false
    );
    expect(
      isYouTubeHostError({
        type: 'error',
        text: 'Failed to load resource: net::ERR_NAME_NOT_RESOLVED',
        url: 'https://rr1.googlevideo.com/videoplayback',
      })
    ).toBe(true);
    expect(
      isYouTubeHostError({
        type: 'error',
        text: 'Failed to load resource: 401',
        url: 'https://accounts.google.com/ServiceLogin',
      })
    ).toBe(true);
    expect(
      isYouTubeHostError({
        type: 'error',
        text: "Access to fetch at 'https://googleads.g.doubleclick.net/pagead/viewthroughconversion/123/?id=x' from origin 'https://www.youtube.com' has been blocked by CORS policy.",
      })
    ).toBe(true);
    expect(
      isYouTubeHostError({
        type: 'error',
        text: 'Failed to load resource: 500',
        url: 'https://www.youtube.com/youtubei/v1/live_chat/get_live_chat',
      })
    ).toBe(false);
    expect(
      isYouTubeHostError({
        ...host,
        text: `${prefix}https://www.youtube.com/youtubei/v1/live_chat/get_live_chat`,
      })
    ).toBe(false);
    expect(
      isYouTubeHostError({
        ...host,
        text: `${prefix}https://googlevideo.com.attacker.example/videoplayback`,
      })
    ).toBe(false);
    expect(
      countUnexpectedLiveErrors([host, { level: 'error', text: '[Youtubei] app failed' }], false)
    ).toBe(1);
    expect(redactDiagnosticText(host.text)).not.toContain('sig=');
  });

  it('recognizes only the observed native Firefox Google ad redirect diagnostics', () => {
    const { isYouTubeHostError, countUnexpectedLiveErrors, countYouTubeHostErrors } =
      liveRenderingModule;
    const prefix =
      'Cross-Origin Request Blocked: The Same Origin Policy disallows reading the remote resource at ';
    const target = 'https://www.google.com/pagead/1p-user-list/962985656/?test=one&trace=two';
    const missingHeader = {
      level: 'error',
      type: 'javascript',
      text: `${prefix}${target} (Reason: CORS header ‘Access-Control-Allow-Origin’ missing). Status code: 302.`,
      timestamp: 1000,
      source: { realm: 'page-realm', context: 'watch-page' },
    };
    const requestFailed = {
      ...missingHeader,
      text: `${prefix}${target} (Reason: CORS request did not succeed). Status code: (null).`,
      timestamp: 1002,
    };
    expect(isYouTubeHostError(missingHeader)).toBe(true);
    expect(isYouTubeHostError(requestFailed)).toBe(false);
    expect(countUnexpectedLiveErrors([missingHeader, requestFailed], false)).toBe(0);
    expect(countYouTubeHostErrors([missingHeader, requestFailed])).toBe(2);
    expect(countUnexpectedLiveErrors([requestFailed], false)).toBe(1);
    expect(countYouTubeHostErrors([requestFailed])).toBe(0);

    const unexpected = [
      { ...missingHeader, type: 'console' },
      { ...missingHeader, level: 'warn' },
      { ...missingHeader, scriptOrigin: 'moz-extension://candidate' },
      { ...missingHeader, url: 'moz-extension://candidate/background.js' },
      { ...missingHeader, text: missingHeader.text.replace('302.', '200.') },
      { ...requestFailed, text: requestFailed.text.replace('(null).', '302.') },
      { ...missingHeader, text: missingHeader.text.replace('/962985656/', '/not-numeric/') },
      { ...missingHeader, text: missingHeader.text.replace('/962985656/', '/962985656/extra/') },
      {
        ...missingHeader,
        text: missingHeader.text.replace('/962985656/', '/962985656/../962985657/'),
      },
      {
        ...missingHeader,
        text: missingHeader.text.replace('www.google.com', 'www.google.com.attacker.test'),
      },
      { ...missingHeader, text: missingHeader.text.replace('https://', 'http://') },
      { ...missingHeader, text: missingHeader.text.replace('?test=', '#fragment?test=') },
      {
        ...missingHeader,
        text: missingHeader.text.replace('https://www.google.com', 'https://user@www.google.com'),
      },
      {
        ...missingHeader,
        text: missingHeader.text.replace(
          'CORS header ‘Access-Control-Allow-Origin’ missing',
          'CORS request did not succeed'
        ),
      },
      {
        ...missingHeader,
        text: `${prefix}https://www.google.com/unrelated (Reason: CORS request did not succeed). Status code: (null).`,
      },
    ];
    for (const entry of unexpected) expect(isYouTubeHostError(entry)).toBe(false);
    expect(countUnexpectedLiveErrors(unexpected, false)).toBe(unexpected.length - 1);

    const unpaired = [
      {
        level: 'error',
        type: 'javascript',
        text: requestFailed.text,
        source: requestFailed.source,
      },
      { level: 'error', type: 'javascript', text: requestFailed.text, timestamp: 1002 },
      { ...requestFailed, source: { realm: 'page-realm' } },
      { ...requestFailed, source: { realm: 'different-realm', context: 'watch-page' } },
      { ...requestFailed, source: { realm: 'page-realm', context: 'different-page' } },
      { ...requestFailed, timestamp: 1101 },
      { ...requestFailed, timestamp: 999 },
      { ...requestFailed, text: requestFailed.text.replace('/962985656/', '/962985657/') },
      { ...requestFailed, text: requestFailed.text.replace('trace=two', 'trace=three') },
    ];
    for (const entry of unpaired) {
      expect(countUnexpectedLiveErrors([missingHeader, entry], false)).toBe(1);
      expect(countYouTubeHostErrors([missingHeader, entry])).toBe(1);
    }
    expect(
      countUnexpectedLiveErrors(
        [
          {
            level: 'error',
            type: 'javascript',
            text: missingHeader.text,
            source: missingHeader.source,
          },
          requestFailed,
        ],
        false
      )
    ).toBe(1);
  });

  it('separates only browser-generated report-only YouTube inline-image policy messages', () => {
    const { isYouTubeHostError, countUnexpectedLiveErrors } = liveRenderingModule;
    const text =
      'Content-Security-Policy: (Report-Only policy) The page’s settings would block the loading of a resource (img-src) at data:image/svg+xml;base64,PHN2ZyB4bWxucz… because it violates the following directive: “img-src https://youtube.com/”';
    const browserReport = { level: 'error', type: 'javascript', text };
    expect(isYouTubeHostError(browserReport)).toBe(true);
    expect(isYouTubeHostError({ ...browserReport, text: text.replace('svg+xml', 'gif') })).toBe(
      true
    );
    const unexpected = [
      { ...browserReport, type: 'console' },
      { level: 'error', text },
      { ...browserReport, text: text.replace('(Report-Only policy) ', '') },
      { ...browserReport, text: text.replace('(img-src)', '(script-src)') },
      {
        ...browserReport,
        text: text.replace('data:image/svg+xml', 'https://www.youtube.com/app.js'),
      },
      { ...browserReport, text: `[RenderWorkerManager] ${text}` },
      { ...browserReport, text: '[Youtubei] request failed' },
    ];
    for (const entry of unexpected) expect(isYouTubeHostError(entry)).toBe(false);
    expect(countUnexpectedLiveErrors([browserReport, ...unexpected], false)).toBe(
      unexpected.length
    );
  });

  it('accepts one exact browser process identity from the browser CDP session', () => {
    expect(
      readOwnedBrowserProcessId({
        processInfo: [
          { id: 123, type: 'renderer' },
          { id: 456, type: 'browser' },
        ],
      })
    ).toBe(456);
    expect(() => readOwnedBrowserProcessId({ processInfo: [] })).toThrow();
    expect(() =>
      readOwnedBrowserProcessId({
        processInfo: [
          { id: 1, type: 'browser' },
          { id: 2, type: 'browser' },
        ],
      })
    ).toThrow();
  });

  it('still closes the browser and removes its profile when uninstall fails', async () => {
    const paths = await fixture();
    const close = vi.fn(async () => {});
    const result = { cleanup: {} };
    await expect(
      cleanupChromeInstallation({
        context: { close },
        cdp: {
          send: async () => {
            throw new Error('uninstall failed');
          },
        },
        extensionId: 'owned',
        ...paths,
        result,
      })
    ).rejects.toThrow(AggregateError);
    expect(close).toHaveBeenCalledOnce();
    await expect(stat(paths.profile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(paths.root, 'keep'), 'utf8')).toBe('unrelated fixture');
    const evidence = JSON.parse(
      await readFile(join(paths.output, 'installation-result.json'), 'utf8')
    );
    expect(evidence.cleanup).toMatchObject({
      browserClosed: true,
      profileRemoved: true,
      errorCount: 1,
      errorTypes: [{ stage: 'extension-uninstall', errorType: 'Error' }],
    });
  });

  it('attempts the owned browser fallback and profile removal after context close fails', async () => {
    const paths = await fixture();
    const browserClose = vi.fn(async () => {});
    const result = { cleanup: {} };
    await expect(
      cleanupChromeInstallation({
        context: {
          close: async () => {
            throw new Error('context failed');
          },
          browser: () => ({ close: browserClose }),
        },
        cdp: null,
        extensionId: null,
        ...paths,
        result,
      })
    ).rejects.toThrow(AggregateError);
    expect(browserClose).toHaveBeenCalledOnce();
    await expect(stat(paths.profile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(result.cleanup).toMatchObject({
      browserClosed: true,
      profileRemoved: true,
      errorCount: 1,
      errorTypes: [{ stage: 'context-close', errorType: 'Error' }],
    });
  });

  it('terminates only the retained browser tree when both Playwright closes fail', async () => {
    const paths = await fixture();
    const terminateProcessTree = vi.fn(async () => {});
    const checkProcessAlive = vi.fn().mockResolvedValue(true);
    const result = { cleanup: {} };
    await expect(
      cleanupChromeInstallation(
        {
          browserProcessId: 456,
          context: {
            close: async () => {
              throw new Error('context failed');
            },
            browser: () => ({
              close: async () => {
                throw new Error('browser failed');
              },
            }),
          },
          cdp: null,
          extensionId: null,
          ...paths,
          result,
          root: paths.root,
        },
        {
          checkProcessAlive,
          terminateProcessTree,
          waitForExit: vi.fn().mockResolvedValue(true),
        }
      )
    ).rejects.toThrow(AggregateError);

    expect(terminateProcessTree).toHaveBeenCalledOnce();
    expect(terminateProcessTree).toHaveBeenCalledWith(456);
    await expect(stat(paths.profile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(result.cleanup).toMatchObject({
      browserProcessExited: true,
      profileRemoved: true,
      errorCount: 2,
      errorTypes: [
        { stage: 'context-close', errorType: 'Error' },
        { stage: 'browser-close', errorType: 'Error' },
      ],
    });
  });

  it('preserves the owned profile when browser-tree termination cannot be proven', async () => {
    const paths = await fixture();
    const terminateProcessTree = vi.fn(async () => {
      throw new Error('tree remains');
    });
    const result = { cleanup: {} };
    await expect(
      cleanupChromeInstallation(
        {
          browserProcessId: 789,
          context: {
            close: async () => {
              throw new Error('context failed');
            },
            browser: () => ({
              close: async () => {
                throw new Error('browser failed');
              },
            }),
          },
          cdp: null,
          extensionId: null,
          ...paths,
          result,
          root: paths.root,
        },
        {
          checkProcessAlive: vi.fn().mockResolvedValue(true),
          terminateProcessTree,
          waitForExit: vi.fn().mockResolvedValue(false),
        }
      )
    ).rejects.toThrow(AggregateError);

    expect(terminateProcessTree).toHaveBeenCalledWith(789);
    expect(await stat(paths.profile)).toBeDefined();
    expect(result.cleanup).toMatchObject({ profilePreserved: true, browserProcessExited: false });
    const evidence = JSON.parse(
      await readFile(join(paths.output, 'installation-result.json'), 'utf8')
    );
    expect(evidence.cleanup).toMatchObject({
      browserProcessExited: false,
      profilePreserved: true,
    });
  });
});
