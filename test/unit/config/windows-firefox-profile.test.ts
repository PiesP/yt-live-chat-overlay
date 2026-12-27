// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import * as firefoxBidiModule from '../../../validation/windows/firefox-bidi.ts';
import * as firefoxInstallModule from '../../../validation/windows/firefox-install.ts';
import * as liveRenderingModule from '../../../validation/windows/live-rendering.ts';

const {
  categorizeErrors,
  normalizeLiveUrls,
  requireFirefoxPublicCoverage,
  resolveSystemFirefoxExecutable,
  runFirefoxInstallation: runFirefoxInstallationWithConsole,
  publicTranslationProbeExpression,
  selectPublicSeekTarget,
} = firefoxInstallModule;

const runFirefoxInstallation: typeof runFirefoxInstallationWithConsole = (options, dependencies) =>
  runFirefoxInstallationWithConsole(options, {
    observeConsole: async () => ({
      bindCandidate: async () => {},
      capture: async () => {},
      finish: async () => ({ status: 'passed' }),
    }),
    ...dependencies,
  });
const {
  FirefoxBidiCommandTimeout,
  FirefoxBidiSession,
  buildFirefoxLaunchArguments,
  buildFirefoxLaunchEnvironment,
  cleanupFirefoxResources,
  combineFirefoxCloseFailures,
  extensionInstallParameters,
  extensionUninstallParameters,
  launchFirefoxBidi,
  parseFirefoxProfileEndpoint,
  readFirefoxLog,
  readOwnedFirefoxEndpoint,
  removeOwnedProfile,
  selectOwnedFirefoxListener,
  selectOwnedFirefoxProcesses,
  selectWindowsEndpointOwnerPids,
  terminateOwnedProcessTree,
  waitForWindowsEndpoint,
} = firefoxBidiModule;

it('keeps Firefox log attribution without storing stack URLs or accepting unrelated errors', () => {
  const log = readFirefoxLog({
    level: 'error',
    type: 'console',
    text: 'unexpected background error',
    source: { realm: 'extension-realm', userContext: 'omitted' },
    stackTrace: { callFrames: [{ url: 'moz-extension://diagnostic/background.js?token=private' }] },
    args: [{ value: 'omitted' }],
  });
  expect(log).toEqual({
    level: 'error',
    type: 'console',
    text: 'unexpected background error',
    source: { realm: 'extension-realm' },
    scriptOrigin: 'moz-extension://diagnostic',
  });
  const cors = readFirefoxLog({
    level: 'error',
    type: 'javascript',
    text: 'Cross-Origin Request Blocked: The Same Origin Policy disallows reading the remote resource at https://googleads.g.doubleclick.net/pagead/id. (Reason: CORS request did not succeed). Status code: (null).',
    source: { realm: 'page-realm', context: 'page-context' },
    stackTrace: { callFrames: [] },
  });
  expect(cors.source).toEqual({ realm: 'page-realm', context: 'page-context' });
  expect(cors.scriptOrigin).toBeUndefined();
  expect(liveRenderingModule.countUnexpectedLiveErrors([log, cors], true)).toBe(2);
  expect(
    readFirefoxLog({ level: 'error', stackTrace: { callFrames: [{ url: 'data:,private' }] } })
  ).toEqual({ level: 'error', text: '', type: 'unknown' });
});

const temporaryDirectories: string[] = [];

async function executePublicTranslationProbe(
  options: {
    nativeUnavailable?: boolean;
    nativeItemsMissing?: boolean;
    nativeIds?: string[];
    playerStateAtTick?: (tick: number) => {
      adShowing: boolean;
      paused: boolean;
      readyState: number;
    };
    onTick?: (
      tick: number,
      appRows: Array<{ id: string; textContent: string }>,
      nativeIds: string[]
    ) => void;
  } = {}
) {
  const appRows = [{ id: 'app-initial', textContent: 'Original' }];
  const nativeIds = options.nativeIds ?? ['native-initial'];
  let tick = 0;
  let now = 0;
  const settings = { translationEnabled: false, translationService: 'off' };
  class Button {
    click() {
      /* supplied below */
    }
  }
  class Input {
    checked = false;
    dispatchEvent() {
      settings.translationEnabled = this.checked;
    }
  }
  class Select {
    value = 'off';
    dispatchEvent() {
      settings.translationService = this.value;
    }
  }
  class Dialog {
    open = false;
    querySelector(selector: string): unknown {
      if (selector === '#tab-translation') return tab;
      if (selector === 'input[name="translationEnabled"]') return enabled;
      if (selector === 'select[name="translationService"]') return service;
      if (selector === 'button[data-action="close"]') return close;
      if (selector === '.yt-chat-overlay-settings-capability')
        return {
          getAttribute: () => 'false',
          textContent: 'This browser does not expose the built-in Translator API.',
        };
      if (selector === '.yt-chat-overlay-settings-runtime-status')
        return {
          getAttribute: () => 'unavailable',
          textContent: 'Translation is inactive: this browser has no Translator API.',
        };
      return null;
    }
  }
  const modal = new Dialog();
  const button = new Button();
  button.click = () => {
    modal.open = true;
  };
  const tab = new Button();
  const close = new Button();
  close.click = () => {
    modal.open = false;
  };
  const enabled = new Input();
  const service = new Select();
  const frame = {
    get contentDocument() {
      if (options.nativeUnavailable) throw new Error('Cross-origin frame');
      return {
        querySelector: () =>
          options.nativeItemsMissing
            ? null
            : { querySelectorAll: () => nativeIds.map((id) => ({ id })) },
      };
    },
  };
  const document = {
    querySelectorAll: () =>
      appRows.map((row) => ({
        getAttribute: (name: string) => (name === 'data-message-id' ? row.id : null),
        textContent: row.textContent,
      })),
    querySelector: (selector: string) => {
      if (selector === '#yt-chat-overlay-settings-button') return button;
      if (selector === '#yt-chat-overlay-settings-backdrop') return modal;
      if (selector === 'iframe#chatframe') return frame;
      if (selector === '#yt-live-chat-overlay canvas') return {};
      const player = options.playerStateAtTick?.(tick) ?? {
        adShowing: tick >= 4,
        paused: false,
        readyState: 4,
      };
      if (selector === '#movie_player') return { classList: { contains: () => player.adShowing } };
      if (selector === '#movie_player video.html5-main-video')
        return { paused: player.paused, readyState: player.readyState };
      return null;
    },
  };
  const context = {
    document,
    window: { __ytChatOverlay: { getSettings: () => ({ ...settings }) } },
    HTMLButtonElement: Button,
    HTMLDialogElement: Dialog,
    HTMLInputElement: Input,
    HTMLSelectElement: Select,
    Event: class Event {},
    performance: { now: () => now },
    setTimeout: (resolve: () => void, delay: number) => {
      if (delay === 100) {
        tick++;
        now += 100;
        options.onTick?.(tick, appRows, nativeIds);
      }
      resolve();
    },
  };
  return await new Script(publicTranslationProbeExpression()).runInNewContext(context);
}

describe('public Firefox translation observation', () => {
  it('time-binds native, app, and ad changes to the existing next-row wait', async () => {
    const result = await executePublicTranslationProbe({
      onTick(tick, appRows, nativeIds) {
        if (tick === 3) nativeIds.push('native-new');
        if (tick === 5) appRows.push({ id: 'app-new', textContent: 'Another original' });
      },
    });
    expect(result.nextRowObserved).toBe(true);
    expect(result.nextRowHasText).toBe(true);
    expect(result.nextRowEvidence.nativeChangeCount).toBe(1);
    expect(result.nextRowEvidence.appChangeCount).toBe(1);
    expect(
      result.nextRowEvidence.snapshots.map((entry: { attempt: number }) => entry.attempt)
    ).toEqual([0, 3, 4, 5]);
    expect(result.nextRowEvidence.snapshots[2].player.adShowing).toBe(true);
    expect(JSON.stringify(result.nextRowEvidence)).not.toMatch(
      /native-new|app-new|Another original/u
    );
  });

  it('keeps a missing app row unverified while bounding advancing native evidence', async () => {
    const result = await executePublicTranslationProbe({
      nativeIds: Array.from({ length: 260 }, (_, index) => `native-${index}`),
      onTick(tick, _appRows, nativeIds) {
        nativeIds.push(`native-later-${tick}`);
      },
    });
    expect(result.nextRowObserved).toBe(false);
    expect(result.nextRowEvidence.nativeChangeCount).toBe(99);
    expect(result.nextRowEvidence.snapshots).toHaveLength(16);
    expect(result.nextRowEvidence.omittedSnapshots).toBe(84);
    expect(result.nextRowEvidence.snapshots.at(-1).attempt).toBe(99);
    expect(result.nextRowEvidence.snapshots[0].native).toMatchObject({
      status: 'available',
      scanned: 256,
      truncated: true,
    });
    expect(JSON.stringify(result.nextRowEvidence).length).toBeLessThan(6000);
  });

  it('captures transient ad, pause, and readiness changes between scheduled samples', async () => {
    const result = await executePublicTranslationProbe({
      playerStateAtTick: (tick) => ({
        adShowing: tick === 3,
        paused: tick === 5,
        readyState: tick === 7 ? 2 : 4,
      }),
    });
    expect(result.nextRowObserved).toBe(false);
    expect(result.nextRowEvidence.nativeChangeCount).toBe(0);
    expect(result.nextRowEvidence.appChangeCount).toBe(0);
    expect(result.nextRowEvidence.playerChangeCount).toBe(6);
    expect(result.nextRowEvidence.omittedSnapshots).toBe(1);
    expect(result.nextRowEvidence.snapshots).toHaveLength(16);
    expect(
      result.nextRowEvidence.snapshots.find((entry: { attempt: number }) => entry.attempt === 3)
        .player.adShowing
    ).toBe(true);
    expect(
      result.nextRowEvidence.snapshots.find((entry: { attempt: number }) => entry.attempt === 5)
        .player.paused
    ).toBe(true);
    expect(
      result.nextRowEvidence.snapshots.find((entry: { attempt: number }) => entry.attempt === 7)
        .player.readyState
    ).toBe(2);
    expect(
      result.nextRowEvidence.snapshots.find((entry: { attempt: number }) => entry.attempt === 10)
        .player
    ).toMatchObject({ adShowing: false, paused: false, readyState: 4 });
  });

  it('records inaccessible native chat as unknown without inventing poll counts', async () => {
    const result = await executePublicTranslationProbe({ nativeUnavailable: true });
    expect(result.nextRowObserved).toBe(false);
    expect(result.nextRowEvidence.nativeChangeCount).toBe(0);
    expect(result.nextRowEvidence.snapshots[0].native).toMatchObject({
      status: 'unknown',
      count: null,
      digest: null,
    });
    expect(result.nextRowEvidence.pollCounters).toBe('unavailable');
  });

  it('does not label an accessible frame with no chat list as quiet traffic', async () => {
    const result = await executePublicTranslationProbe({ nativeItemsMissing: true });
    expect(result.nextRowObserved).toBe(false);
    expect(result.nextRowEvidence.snapshots[0].native).toMatchObject({
      status: 'unknown',
      reason: 'items-unavailable',
      count: null,
      digest: null,
    });
  });
});

it('forwards a bounded page-evaluation timeout to the BiDi command', async () => {
  const { session } = createBidiSession(() => undefined);
  const command = vi.spyOn(session, 'command').mockResolvedValue({
    type: 'success',
    result: { type: 'string', value: 'true' },
  });
  expect(await session.evaluateJson('true', 123)).toBe(true);
  expect(command).toHaveBeenCalledWith(
    'script.evaluate',
    expect.objectContaining({ target: { context: session.context } }),
    123
  );
});

it('retains bounded attributed page evidence across per-page log resets', async () => {
  const { session, respond } = createBidiSession(() => undefined);
  vi.spyOn(session, 'command').mockResolvedValue({});
  await session.subscribeLogs();
  respond({
    method: 'log.entryAdded',
    params: {
      level: 'error',
      type: 'javascript',
      text: 'application failed',
      timestamp: 123,
      source: { realm: 'page-realm', context: 'page-context' },
    },
  });
  await Promise.resolve();
  for (let i = 0; i < 501; i++)
    respond({ method: 'log.entryAdded', params: { level: 'info', text: 'entry' } });
  await Promise.resolve();
  expect(liveRenderingModule.countUnexpectedLiveErrors(session.pageLogs, false)).toBe(1);
  session.clearPageLogs();
  expect(session.pageLogs).toEqual([]);
  expect(session.observedLogs[0]).toMatchObject({
    timestamp: 123,
    text: 'application failed',
    source: { realm: 'page-realm', context: 'page-context' },
  });
  for (let i = 0; i < 2000; i++)
    respond({ method: 'log.entryAdded', params: { level: 'info', text: 'entry' } });
  await Promise.resolve();
  expect(session.observedLogs).toHaveLength(2000);
  expect(session.omittedLogCount).toBe(502);
});

function createBidiSession(onSend: (message: { id: number; method: string }) => void) {
  const listeners = new Map<string, (event: { data: string }) => void>();
  const socket = {
    readyState: WebSocket.OPEN,
    addEventListener: (name: string, listener: (event: { data: string }) => void) =>
      listeners.set(name, listener),
    send: (payload: string) => onSend(JSON.parse(payload)),
  };
  const session = new FirefoxBidiSession({
    child: { exitCode: null, signalCode: null } as never,
    socket: socket as never,
    root: '/task',
    profileDir: '/task/.firefox-install-profile-test',
    ownership: {
      executablePath: '/test/firefox.exe',
      profileDir: '/task/.firefox-install-profile-test',
      spawnedAt: Date.now(),
    },
  });
  return {
    session,
    respond: (message: Record<string, unknown>) =>
      listeners.get('message')?.({ data: JSON.stringify(message) }),
  };
}

async function createBundle(): Promise<{ output: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'yt-firefox-profile-test-'));
  temporaryDirectories.push(root);
  const output = join(root, 'output');
  await mkdir(join(root, 'dist-extension-firefox'), { recursive: true });
  await writeFile(join(root, 'dist-extension-firefox', 'manifest.json'), '{}');
  return { output, root };
}

function createSession(
  options: {
    failStartup?: boolean;
    publicPolicyFallback?: boolean;
    liveState?: Record<string, unknown>;
    seekRangeUnavailable?: boolean;
    secondChatMode?: 'live' | 'replay' | 'unknown';
    settingsPersisted?: boolean;
    failPublicSettingsReadAt?: number;
    translatorSupported?: boolean;
    misleadingTranslatorState?: boolean;
    originalCommentLost?: boolean;
    originalNaturallyEvicted?: boolean;
    nextOriginalRowMissing?: boolean;
    postReloadPlaybackUnavailable?: boolean;
    adAtSeek?: boolean;
    missingContentIdentity?: boolean;
    durationConflict?: boolean;
    timeoutOnFirstLive?: boolean;
    probeUnresponsive?: boolean;
    timeoutFixture?: boolean;
    adAdmissionTimeout?: boolean;
  } = {}
) {
  const calls: string[] = [];
  const pageLogs: Array<{ level: string; text: string; type: string }> = [];
  const pageErrors: Array<{ level: string; text: string; type: string }> = [];
  let evaluateIndex = 0;
  let publicPage = -1;
  let contentReads = 0;
  let settingsRetried = false;
  const appendPublicPolicy = () => {
    if (!options.publicPolicyFallback || publicPage < 0) return;
    pageLogs.push({
      level: 'debug',
      type: 'console',
      text: '[RenderWorkerManager] renderer.worker.creation-failed Object(1)',
    });
    pageLogs.push({
      level: 'error',
      type: 'javascript',
      text: 'Content-Security-Policy: The page’s settings blocked assigning to an injection sink because it violates the following directive: “require-trusted-types-for ’script’“',
    });
  };
  const session = {
    context: 'owned-context',
    abandonAfterAdmissionTimeout: vi.fn(),
    command: vi.fn(async (_method: string, _params?: unknown) => ({})),
    probeAfterTimeout: vi.fn(async () => {
      calls.push('probe');
      return {
        socketState: 'open' as const,
        childExitCode: null,
        childSignal: null,
        commands: [
          {
            method: 'session.status' as const,
            outcome: options.probeUnresponsive ? ('timeout' as const) : ('response' as const),
            elapsedMs: 2_000,
          },
          {
            method: 'browsingContext.getTree' as const,
            outcome: options.probeUnresponsive ? ('timeout' as const) : ('response' as const),
            elapsedMs: 2_000,
          },
        ],
        unresponsive: options.probeUnresponsive ?? false,
      };
    }),
    browserName: 'Firefox',
    browserVersion: '155.0.1',
    platformName: 'windows',
    pageErrors,
    pageLogs,
    captureScreenshot: vi.fn(async () => {
      calls.push('screenshot');
      return Buffer.from('screenshot');
    }),
    clearPageLogs: vi.fn(() => {
      pageLogs.length = 0;
      calls.push('clear-logs');
    }),
    close: vi.fn(async () => {
      calls.push('close');
    }),
    evaluateJson: vi.fn(async (expression: string) => {
      if (publicPage >= 0) calls.push('evaluate-public');
      new Script(expression);
      if (expression.includes('function installPublicSettingsRelayTrace')) return true;
      if (expression === 'window.__ytAcceptanceSettingsRelayTrace?.() ?? null') {
        return {
          timeOrigin: 12_000 + publicPage,
          events: [{ requestId: 730002, method: 'get', kind: 'request', atMs: 10 }],
          omitted: 0,
        };
      }
      if (expression.includes('function readPublicSettingsState')) {
        return { timeOrigin: 12_000 + publicPage, retryAvailable: !settingsRetried };
      }
      if (expression.includes("return 'retry-unavailable';")) {
        settingsRetried = true;
        return 'clicked';
      }
      if (expression.includes('const responseIdentityMatched =')) {
        if (options.adAdmissionTimeout) {
          throw new FirefoxBidiCommandTimeout('script.evaluate', 99, 20_000);
        }
        return {
          routeMatched: true,
          responseIdentityMatched: true,
          adShowing: false,
          skipPoint: null,
        };
      }
      if (expression.includes('video.muted = true')) return { paused: false, readyState: 4 };
      if (expression.includes('getBoundingClientRect')) return { x: 300, y: 200 };
      if (expression.includes('const initialData = window.ytInitialData'))
        return {
          finalUrl: `https://www.youtube.com/watch?v=public-${publicPage}`,
          chatMode: publicPage === 0 ? 'live' : (options.secondChatMode ?? 'replay'),
          chatRendererFound: true,
          playabilityStatus: 'OK',
          loginRedirect: false,
          consentRedirect: false,
        };
      if (
        expression.includes('const expectedVideoId =') &&
        !expression.includes('const completed = new Promise')
      ) {
        contentReads++;
        const expectedVideoId = JSON.parse(
          /const expectedVideoId = ("[^"]*"|null);/u.exec(expression)?.[1] ?? 'null'
        );
        const adShowing = options.adAtSeek === true && contentReads === 2;
        const missingIdentity = options.missingContentIdentity === true;
        const durationConflict = options.durationConflict === true && publicPage > 0;
        return {
          status: adShowing || missingIdentity || durationConflict ? 'unverified' : 'passed',
          reason: adShowing
            ? 'ad-showing'
            : missingIdentity
              ? 'content-identity-unavailable'
              : durationConflict
                ? 'content-duration-mismatch'
                : null,
          adShowing,
          expectedVideoId,
          responseVideoId: missingIdentity ? null : expectedVideoId,
          playerVideoId: null,
          videoDuration: durationConflict ? 30 : 120,
          metadataDuration: 120,
        };
      }
      if (expression.includes('videoPaused: document.querySelector'))
        return (
          options.liveState ?? {
            renderer: 'worker',
            videoPaused: false,
            videoReadyState: 4,
            canvasCount: 1,
            overlayCount: 1,
            pageScriptCount: 1,
            renderedMessageCount: 1,
            settingsButtonCount: 1,
            workerBridgeReady: true,
            workerReady: true,
            timeOrigin: 12_000 + publicPage,
          }
        );
      if (expression.includes('const before = input.value;'))
        return { before: '32', target: '36', modalClosed: true };
      if (expression.includes('const value = modal?'))
        return options.settingsPersisted === false
          ? { value: '32', effective: 32 }
          : { value: '36', effective: 36 };
      if (
        expression.includes(
          "const rows = () => Array.from(document.querySelectorAll('#yt-live-chat-overlay"
        )
      ) {
        expect(expression).toContain('tab.click()');
        expect(expression).toContain('if (!apiExposed)');
        expect(expression).toContain(
          "enabled.dispatchEvent(new Event('change', { bubbles: true }))"
        );
        expect(expression).toContain("service.value = 'auto'");
        expect(expression).toContain("!currentIds.has(row.getAttribute('data-message-id'))");
        const apiExposed = options.translatorSupported ?? false;
        const capabilitySupported = options.misleadingTranslatorState ? !apiExposed : apiExposed;
        return {
          apiExposed,
          capabilitySupported: String(capabilitySupported),
          capabilityText: capabilitySupported
            ? 'This browser exposes the built-in Translator API.'
            : 'This browser does not expose the built-in Translator API.',
          runtimePhase: apiExposed ? 'off' : 'unavailable',
          runtimeText: apiExposed
            ? 'Translation is off.'
            : 'Translation is inactive: this browser has no Translator API.',
          preferenceEnabled: !apiExposed,
          preferenceUnchanged: apiExposed,
          service: 'auto',
          originalOverlap: options.originalCommentLost || options.originalNaturallyEvicted ? 0 : 1,
          originalMismatch: options.originalCommentLost ? 1 : 0,
          replacementRows: options.originalNaturallyEvicted ? 30 : 0,
          nextRowObserved: !options.nextOriginalRowMissing,
          nextRowHasText: !options.nextOriginalRowMissing,
          canvasPresent: true,
          modalClosed: true,
        };
      }
      if (expression.includes('video.pause();')) return { status: 'passed', paused: true };
      if (expression.includes('try { await video.play(); }'))
        return { status: 'passed', paused: false };
      if (expression.includes('video?.seekable.length'))
        return options.seekRangeUnavailable ? null : { currentTime: 30, start: 0, end: 120 };
      if (expression.includes('const completed = new Promise')) {
        expect(expression.indexOf('const content =')).toBeLessThan(
          expression.indexOf('video.currentTime =')
        );
        const target = /video\.currentTime = (\d+(?:\.\d+)?);/u.exec(expression)?.[1];
        if (target === undefined) throw new Error('Seek expression has no numeric target');
        return {
          status: 'passed',
          reason: null,
          target: Number(target),
          currentTime: Number(target),
        };
      }
      evaluateIndex++;
      if (options.timeoutFixture && evaluateIndex === 1)
        throw new FirefoxBidiCommandTimeout('script.evaluate', 12, 20_001);
      if (options.failStartup && evaluateIndex === 1) throw new Error('fixture startup failed');
      switch (evaluateIndex) {
        case 1:
          return {
            canvasAriaHidden: 'true',
            pageScriptCount: 1,
            storageType: 'chrome.storage.local',
            workerSupported: true,
            workerUrlValid: true,
          };
        case 2:
          return { advancedTabSelected: 'true', modalOpen: true };
        case 3:
          return { accessibleMessageCount: 1, persisted: true };
        case 4:
          return 1;
        default:
          return true;
      }
    }),
    installExtension: vi.fn(async () => {
      calls.push('install');
      return 'yt-live-chat-overlay@piesp.github.io';
    }),
    navigate: vi.fn(async (url: string) => {
      calls.push(url.includes('windowsFirefoxExtension') ? 'navigate-fixture' : 'navigate-live');
      if (!url.includes('windowsFirefoxExtension')) {
        publicPage++;
        if (options.timeoutOnFirstLive && publicPage === 0)
          throw new FirefoxBidiCommandTimeout('browsingContext.navigate', 41, 45_001);
        contentReads = 0;
        appendPublicPolicy();
        pageLogs.push({
          level: 'info',
          text: '[RenderWorkerManager] renderer.worker.started',
          type: 'console',
        });
      }
    }),
    reload: vi.fn(async () => {
      calls.push('reload');
      appendPublicPolicy();
      pageLogs.push({
        level: 'info',
        text: '[RenderWorkerManager] renderer.worker.started',
        type: 'console',
      });
    }),
    startMockYouTube: vi.fn(async () => {
      calls.push('start-mock');
      return async () => {
        calls.push('stop-mock');
      };
    }),
    uninstallExtension: vi.fn(async () => {
      calls.push('uninstall');
    }),
    waitFor: vi.fn(async (expression: string, description?: string, _timeoutMs?: number) => {
      new Script(expression);
      calls.push('wait');
      if (
        publicPage === options.failPublicSettingsReadAt &&
        !settingsRetried &&
        description === 'the public UI font size to persist in extension storage'
      ) {
        throw new Error(
          'Timed out waiting for the public UI font size to persist in extension storage'
        );
      }
      if (
        options.postReloadPlaybackUnavailable &&
        description === 'public video playback after settings reload'
      ) {
        throw new Error('post-reload video stayed paused');
      }
    }),
  };
  return { calls, session };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true }))
  );
});

describe('Windows Firefox installation profile', () => {
  it('binds a state-less Windows endpoint to the exact address family, port and owner', () => {
    const ipv4 = {
      localAddress: '127.0.0.1',
      localPort: 50947,
      remoteAddress: '0.0.0.0',
      remotePort: 0,
      pid: 21,
      state: 0,
    };
    const ipv6 = { ...ipv4, localAddress: '::1', remoteAddress: '::', pid: 22 };
    const connected = { ...ipv4, remoteAddress: '127.0.0.1', remotePort: 50000 };
    const otherPort = { ...ipv4, localPort: 50948 };
    const wildcard = { ...ipv4, localAddress: '0.0.0.0' };
    const nonLoopback = { ...ipv4, localAddress: '192.0.2.1' };
    const records = [ipv4, ipv6, connected, otherPort, wildcard, nonLoopback];
    expect(selectWindowsEndpointOwnerPids(records, '127.0.0.1', 50947)).toEqual([21]);
    expect(selectWindowsEndpointOwnerPids(records, '::1', 50947)).toEqual([22]);
    expect(selectWindowsEndpointOwnerPids([ipv6], '127.0.0.1', 50947)).toEqual([]);
    expect(
      selectWindowsEndpointOwnerPids(
        [{ ...ipv4, remotePort: 0, remoteAddress: '::' }],
        '127.0.0.1',
        50947
      )
    ).toEqual([]);
  });

  it.each([
    null,
    [],
    {},
    { pid: 21 },
    {
      localAddress: '127.0.0.1',
      localPort: 50947,
      remoteAddress: '0.0.0.0',
      remotePort: 0,
      pid: 0,
    },
    {
      localAddress: '127.0.0.1',
      localPort: 50947,
      remoteAddress: '0.0.0.0',
      remotePort: null,
      pid: 21,
    },
  ])('rejects incomplete endpoint ownership records: %j', (record) => {
    expect(() => selectWindowsEndpointOwnerPids([record], '127.0.0.1', 50947)).toThrow(
      'Invalid Windows TCP endpoint record'
    );
  });

  it('rejects unsupported endpoint targets and non-array OS results', () => {
    expect(() => selectWindowsEndpointOwnerPids([], 'localhost', 50947)).toThrow(
      'Invalid Windows Firefox endpoint inspection'
    );
    expect(() => selectWindowsEndpointOwnerPids([], '127.0.0.1', 0)).toThrow(
      'Invalid Windows Firefox endpoint inspection'
    );
    expect(() => selectWindowsEndpointOwnerPids({}, '127.0.0.1', 50947)).toThrow(
      'Invalid Windows Firefox endpoint inspection'
    );
  });

  it('preserves typed command timeout identity without command parameters', async () => {
    const { session } = createBidiSession(() => {});
    const failure = await session
      .command('script.evaluate', { url: 'https://private.invalid' }, 1)
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(failure).toBeInstanceOf(FirefoxBidiCommandTimeout);
    if (!(failure instanceof FirefoxBidiCommandTimeout))
      throw new Error('Expected command timeout');
    expect(failure).toMatchObject({ method: 'script.evaluate', id: 1 });
    expect(failure.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(failure)).not.toContain('private.invalid');
    session.evaluateJson = vi.fn(async () => {
      throw failure;
    });
    await expect(session.waitFor('false', 'a condition', 1000)).rejects.toBe(failure);
    expect(session.evaluateJson).toHaveBeenCalledTimes(1);
  });

  it('keeps transport disconnection out of the owned Firefox session API', () => {
    const { session } = createBidiSession(() => {});
    expect(session).not.toHaveProperty('disconnect');
    expect(session.close).toBeTypeOf('function');
  });

  it('ignores a late response to one timed-out command while another remains pending', async () => {
    const sent: number[] = [];
    const { respond, session } = createBidiSession(({ id }) => sent.push(id));
    const expired = expect(session.command('script.evaluate', {}, 1)).rejects.toBeInstanceOf(
      FirefoxBidiCommandTimeout
    );
    const pending = session.command('session.status');
    await expired;

    expect(sent).toEqual([1, 2]);
    respond({ id: 1, type: 'success', result: { ready: false } });
    respond({ id: 2, type: 'success', result: { ready: true } });
    await expect(pending).resolves.toEqual({ ready: true });
  });

  it('probes status then context tree with 2000 ms bounds and treats a protocol error as a response', async () => {
    const sent: string[] = [];
    let respond: (message: Record<string, unknown>) => void = () => {};
    const created = createBidiSession(({ id, method }) => {
      sent.push(method);
      queueMicrotask(() =>
        respond(
          method === 'session.status'
            ? {
                id,
                type: 'error',
                error: 'unknown command',
                message: 'https://private.invalid',
              }
            : {
                id,
                type: 'success',
                result: { contexts: [{ url: 'https://private.invalid' }] },
              }
        )
      );
    });
    respond = created.respond;
    const result = await created.session.probeAfterTimeout();
    expect(sent).toEqual(['session.status', 'browsingContext.getTree']);
    expect(result.commands.map(({ outcome }) => outcome)).toEqual(['protocol-error', 'response']);
    expect(result.unresponsive).toBe(false);
    expect(JSON.stringify(result)).not.toContain('private.invalid');
    expect(await created.session.probeAfterTimeout()).toBe(result);
    expect(sent).toHaveLength(2);
  });

  it('records both bounded probe timeouts and marks the channel unresponsive', async () => {
    const { session } = createBidiSession(() => {});
    const calls: [string, number | undefined][] = [];
    session.command = vi.fn(async (method: string, _params = {}, timeoutMs?: number) => {
      calls.push([method, timeoutMs]);
      throw new FirefoxBidiCommandTimeout(method, calls.length, timeoutMs ?? 0);
    });
    const result = await session.probeAfterTimeout();
    expect(calls).toEqual([
      ['session.status', 2_000],
      ['browsingContext.getTree', 2_000],
    ]);
    expect(result.commands.map(({ outcome }) => outcome)).toEqual(['timeout', 'timeout']);
    expect(result.unresponsive).toBe(true);
    expect(result.socketState).toBe('open');
  });
  it('accepts only a fresh ordinary profile endpoint with a loopback port', async () => {
    const root = await mkdtemp(join(tmpdir(), 'yt-firefox-endpoint-test-'));
    temporaryDirectories.push(root);
    const endpoint = join(root, 'WebDriverBiDiServer.json');
    const spawnedAt = Date.now();
    await writeFile(endpoint, JSON.stringify({ ws_host: '127.0.0.1', ws_port: 50947 }));
    expect(await readOwnedFirefoxEndpoint(root, spawnedAt)).toEqual({
      host: '127.0.0.1',
      port: 50947,
    });
    expect(() => parseFirefoxProfileEndpoint('{"ws_host":"0.0.0.0","ws_port":50947}')).toThrow(
      /loopback/u
    );
    expect(() => parseFirefoxProfileEndpoint('{"ws_host":"127.0.0.1","ws_port":0}')).toThrow(
      /port/u
    );
    expect(() => parseFirefoxProfileEndpoint('x'.repeat(1025))).toThrow(/oversized/u);
    await rm(endpoint);
    const foreign = join(root, 'foreign.json');
    await writeFile(foreign, '{"ws_host":"127.0.0.1","ws_port":50947}');
    await symlink(foreign, endpoint);
    await expect(readOwnedFirefoxEndpoint(root, spawnedAt)).rejects.toThrow(/ordinary file/u);
  });

  it('binds the BiDi listener to the launched Firefox tree and rejects a foreign port', () => {
    const spawnedAt = Date.now();
    const createdUtc = new Date(spawnedAt + 10).toISOString();
    const profileDir = 'C:\\task\\.firefox-install-profile-test';
    const executablePath = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
    const ownership = { childPid: 10, executablePath, profileDir, spawnedAt };
    const process = (pid: number, parentPid: number, commandLine?: string) => ({
      pid,
      parentPid,
      createdUtc,
      startTicks: '133000000000000000',
      executablePath,
      commandLine: commandLine ?? `"${executablePath}" --profile "${profileDir}"`,
    });
    const processes = [process(20, 10), process(21, 20, `"${executablePath}" -contentproc`)];
    expect(
      selectOwnedFirefoxProcesses(processes, ownership).map((entry: { pid: number }) => entry.pid)
    ).toEqual([20, 21]);
    expect(
      selectOwnedFirefoxProcesses(
        [{ ...process(20, 10), commandLine: `"${executablePath}" -profile "${profileDir}"` }],
        ownership
      )
    ).toHaveLength(1);
    expect(
      selectOwnedFirefoxListener({ processes, listenerPids: [21] }, ownership, 50947).pid
    ).toBe(21);
    expect(() =>
      selectOwnedFirefoxListener({ processes, listenerPids: [999] }, ownership, 50947)
    ).toThrow(/verified task-owned listener/u);
    expect(() =>
      selectOwnedFirefoxListener({ processes, listenerPids: [21, 999] }, ownership, 50947)
    ).toThrow(/verified task-owned listener/u);
    expect(
      selectOwnedFirefoxProcesses(
        [{ ...process(21, 20), createdUtc: new Date(spawnedAt - 5000).toISOString() }],
        ownership
      )
    ).toEqual([]);
  });

  it('includes the spawned Firefox launcher when it owns the task profile', async () => {
    const spawnedAt = Date.now();
    const profileDir = 'C:\\task\\.firefox-install-profile-test';
    const executablePath = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
    const createdUtc = new Date(spawnedAt + 10).toISOString();
    const makeProcess = (pid: number, parentPid: number, commandLine: string) => ({
      pid,
      parentPid,
      createdUtc,
      startTicks: `1330000000000000${pid}`,
      executablePath,
      commandLine,
    });
    const launcher = makeProcess(10, 9, `"${executablePath}" --profile "${profileDir}"`);
    const browser = makeProcess(20, 10, `"${executablePath}" --profile "${profileDir}"`);
    const content = makeProcess(21, 20, `"${executablePath}" -contentproc`);
    const processes = [launcher, browser, content];
    const ownership: {
      executablePath: string;
      profileDir: string;
      spawnedAt: number;
      expectedProcesses?: typeof processes;
    } = { executablePath, profileDir, spawnedAt };
    const child = Object.assign(new EventEmitter(), { pid: 10, exitCode: 0, signalCode: null });
    expect(
      selectOwnedFirefoxProcesses(processes, { ...ownership, childPid: child.pid }).map(
        (entry: { pid: number }) => entry.pid
      )
    ).toEqual([10, 20, 21]);
    await expect(
      waitForWindowsEndpoint(child, ownership, {
        readEndpoint: async () => ({ host: '127.0.0.1', port: 50947 }),
        inspect: async () => ({ processes, listenerPids: [20] }),
      })
    ).resolves.toBe('ws://127.0.0.1:50947/session');
    expect(ownership.expectedProcesses).toEqual(processes);

    const stop = vi.fn(async (_entry: { pid: number }) => {});
    const inspect = vi
      .fn()
      .mockResolvedValueOnce({ processes })
      .mockResolvedValueOnce({ processes: [] });
    await terminateOwnedProcessTree(child, ownership, { platform: 'win32', inspect, stop });
    expect(stop.mock.calls.map(([entry]) => entry.pid)).toEqual([21, 20, 10]);

    const reusedLauncher = { ...launcher, startTicks: '133000000000099999' };
    const reusedProcesses = [reusedLauncher, browser, content];
    expect(
      selectOwnedFirefoxProcesses(reusedProcesses, { ...ownership, childPid: child.pid }).map(
        (entry: { pid: number }) => entry.pid
      )
    ).not.toContain(child.pid);
    await expect(
      terminateOwnedProcessTree(child, ownership, {
        platform: 'win32',
        inspect: async () => ({ processes: reusedProcesses }),
        stop,
      })
    ).rejects.toThrow(/Unverified Firefox process/u);
    expect(stop.mock.calls.map(([entry]) => entry.pid)).toEqual([21, 20, 10]);
  });

  it('finds the profile endpoint after the Firefox launcher exits successfully', async () => {
    const spawnedAt = Date.now();
    const profileDir = 'C:\\task\\.firefox-install-profile-test';
    const executablePath = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
    const browser = {
      pid: 21,
      parentPid: 10,
      createdUtc: new Date(spawnedAt + 10).toISOString(),
      startTicks: '133000000000000000',
      executablePath,
      commandLine: `"${executablePath}" --profile "${profileDir}"`,
    };
    const child = Object.assign(new EventEmitter(), { pid: 10, exitCode: 0, signalCode: null });
    const ownership = { executablePath, profileDir, spawnedAt };
    const endpoint = await waitForWindowsEndpoint(child, ownership, {
      readEndpoint: async () => ({ host: '127.0.0.1', port: 50947 }),
      inspect: async () => ({ processes: [browser], listenerPids: [21] }),
    });
    expect(endpoint).toBe('ws://127.0.0.1:50947/session');
    expect(ownership).toMatchObject({ browserPid: 21, expectedProcesses: [browser] });
  });

  it.each([
    [0, 12_000],
    [29_250, 750],
    [30_000, 0],
  ])(
    'bounds a listener query when metadata arrives after %d ms',
    async (metadataDelay, expectedBudget) => {
      vi.useFakeTimers();
      try {
        const child = Object.assign(new EventEmitter(), { pid: 10, exitCode: 0, signalCode: null });
        const ownership = {
          executablePath: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
          profileDir: 'C:\\task\\.firefox-install-profile-test',
          spawnedAt: Date.now(),
        };
        const inspect = vi.fn(async () => ({ processes: [], listenerPids: [] }));
        const pending = waitForWindowsEndpoint(child, ownership, {
          readEndpoint: vi
            .fn()
            .mockResolvedValue(null)
            .mockImplementationOnce(async () => {
              await new Promise<void>((resolve) => setTimeout(resolve, metadataDelay));
              return { host: '127.0.0.1', port: 50947 };
            }),
          inspect,
        });
        const rejected = expect(pending).rejects.toThrow(
          'Timed out waiting for a verified task-owned Firefox BiDi endpoint'
        );
        await vi.advanceTimersByTimeAsync(30_100);
        await rejected;
        if (expectedBudget > 0) {
          expect(inspect).toHaveBeenCalledOnce();
          expect(inspect).toHaveBeenCalledWith(50947, '127.0.0.1', expectedBudget);
        } else {
          expect(inspect).not.toHaveBeenCalled();
        }
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('rejects a matching listener returned after the startup deadline', async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), { pid: 10, exitCode: 0, signalCode: null });
      const ownership = {
        executablePath: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
        profileDir: 'C:\\task\\.firefox-install-profile-test',
        spawnedAt: Date.now(),
      };
      const browser = {
        pid: 21,
        parentPid: 10,
        createdUtc: new Date(ownership.spawnedAt + 10).toISOString(),
        startTicks: '133000000000000000',
        executablePath: ownership.executablePath,
        commandLine: `"${ownership.executablePath}" --profile "${ownership.profileDir}"`,
      };
      const pending = waitForWindowsEndpoint(child, ownership, {
        readEndpoint: async () => ({ host: '127.0.0.1', port: 50947 }),
        inspect: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 30_001));
          return { processes: [browser], listenerPids: [browser.pid] };
        },
      });
      const rejected = expect(pending).rejects.toThrow(
        'Timed out waiting for a verified task-owned Firefox BiDi endpoint'
      );
      await vi.advanceTimersByTimeAsync(30_001);
      await rejected;
      expect(ownership).not.toHaveProperty('browserPid');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    'distinguishes missing metadata from an empty listener observation: metadata=%s',
    async (hasMetadata) => {
      vi.useFakeTimers();
      try {
        const child = Object.assign(new EventEmitter(), { pid: 10, exitCode: 0, signalCode: null });
        const ownership = {
          executablePath: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
          profileDir: 'C:\\task\\.firefox-install-profile-test',
          spawnedAt: Date.now(),
        };
        const pending = waitForWindowsEndpoint(child, ownership, {
          readEndpoint: async () => (hasMetadata ? { host: '127.0.0.1', port: 50947 } : null),
          inspect: async () => ({ processes: [], listenerPids: [] }),
        });
        const rejected = expect(pending).rejects.toThrow(
          `"metadataObserved":${String(hasMetadata)}`
        );
        await vi.advanceTimersByTimeAsync(30_100);
        await rejected;
        expect(child.listenerCount('error')).toBe(0);
        expect(ownership).not.toHaveProperty('browserPid');
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('terminates the verified browser after its launcher exits and rejects reused identities', async () => {
    const spawnedAt = Date.now();
    const createdUtc = new Date(spawnedAt + 10).toISOString();
    const profileDir = 'C:\\task\\.firefox-install-profile-test';
    const executablePath = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
    const owned = {
      pid: 21,
      parentPid: 10,
      createdUtc,
      startTicks: '133000000000000000',
      executablePath,
      commandLine: `"${executablePath}" --profile "${profileDir}"`,
    };
    const ownership = { executablePath, profileDir, spawnedAt, expectedProcesses: [owned] };
    const child = { pid: 10, exitCode: 0, signalCode: null };
    const stop = vi.fn(
      async (_entry: { pid: number }, _bound: { expectedProcesses?: unknown[] }) => {}
    );
    const inspect = vi
      .fn()
      .mockResolvedValueOnce({ processes: [owned] })
      .mockResolvedValueOnce({ processes: [] });
    await terminateOwnedProcessTree(child, ownership, { platform: 'win32', inspect, stop });
    expect(stop).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledWith(owned, {
      ...ownership,
      childPid: 10,
      expectedProcesses: [owned],
    });
    const reused = { ...owned, createdUtc: new Date(spawnedAt + 1000).toISOString() };
    await expect(
      terminateOwnedProcessTree(child, ownership, {
        platform: 'win32',
        inspect: async () => ({ processes: [reused] }),
        stop,
      })
    ).rejects.toThrow(/Unverified Firefox process/u);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('snapshots and checks Firefox descendants without profile arguments before removing a profile', async () => {
    const spawnedAt = Date.now();
    const profileDir = 'C:\\task\\.firefox-install-profile-test';
    const executablePath = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
    const createdUtc = new Date(spawnedAt + 10).toISOString();
    const makeProcess = (pid: number, parentPid: number, commandLine: string) => ({
      pid,
      parentPid,
      createdUtc,
      startTicks: `1330000000000000${pid}`,
      executablePath,
      commandLine,
    });
    const root = makeProcess(20, 10, `"${executablePath}" --profile "${profileDir}"`);
    const browser = makeProcess(21, 20, `"${executablePath}" -contentproc`);
    const content = makeProcess(22, 21, `"${executablePath}" -contentproc`);
    const ownership = { executablePath, profileDir, spawnedAt, expectedProcesses: [root] };
    const child = { pid: 10, exitCode: 0, signalCode: null };
    const stop = vi.fn(
      async (_entry: { pid: number }, _bound: { expectedProcesses?: unknown[] }) => {}
    );
    const inspect = vi
      .fn()
      .mockResolvedValueOnce({ processes: [root, browser, content] })
      .mockResolvedValueOnce({ processes: [] });
    await terminateOwnedProcessTree(child, ownership, { platform: 'win32', inspect, stop });
    expect(stop.mock.calls.map(([entry]) => entry.pid)).toEqual([22, 21, 20]);
    expect(stop.mock.calls[0]?.[1].expectedProcesses).toEqual([root, browser, content]);

    const stillAlive = vi
      .fn()
      .mockResolvedValueOnce({ processes: [root, browser, content] })
      .mockResolvedValueOnce({ processes: [content] });
    await expect(
      terminateOwnedProcessTree(child, ownership, {
        platform: 'win32',
        inspect: stillAlive,
        stop,
      })
    ).rejects.toThrow(/remains alive/u);
  });

  it('preserves the profile when a late Firefox descendant loses its verified parent chain', async () => {
    const spawnedAt = Date.now();
    const profileDir = 'C:\\task\\.firefox-install-profile-test';
    const executablePath = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
    const createdUtc = new Date(spawnedAt + 10).toISOString();
    const root = {
      pid: 20,
      parentPid: 10,
      createdUtc,
      startTicks: '133000000000000020',
      executablePath,
      commandLine: `"${executablePath}" --profile "${profileDir}"`,
    };
    const late = {
      ...root,
      pid: 23,
      parentPid: 20,
      startTicks: '133000000000000023',
      commandLine: `"${executablePath}" -contentproc`,
    };
    const ambient = { ...late, pid: 99, parentPid: 999 };
    const ownership = { executablePath, profileDir, spawnedAt, expectedProcesses: [root] };
    const child = { pid: 10, exitCode: 0, signalCode: null };
    const stop = vi.fn(async (_entry: { pid: number }) => {});
    const inspect = vi
      .fn()
      .mockResolvedValueOnce({ processes: [root, ambient] })
      .mockResolvedValueOnce({ processes: [late, ambient] });
    await expect(
      terminateOwnedProcessTree(child, ownership, {
        platform: 'win32',
        inspect,
        stop,
      })
    ).rejects.toThrow(/Unverified Firefox descendant/u);
    expect(stop.mock.calls.map(([entry]) => entry.pid)).toEqual([20]);

    const ambientOnly = vi
      .fn()
      .mockResolvedValueOnce({ processes: [root, ambient] })
      .mockResolvedValueOnce({ processes: [ambient] });
    await expect(
      terminateOwnedProcessTree(child, ownership, {
        platform: 'win32',
        inspect: ambientOnly,
        stop,
      })
    ).resolves.toBeUndefined();
  });

  it('serializes native Firefox and extension lifecycle parameters', () => {
    expect(
      buildFirefoxLaunchArguments({
        platform: 'win32',
        profileDir: 'C:\\task\\.firefox-install-profile-a',
      })
    ).toEqual([
      '--wait-for-browser',
      '--new-instance',
      '--no-remote',
      '--profile',
      'C:\\task\\.firefox-install-profile-a',
      '--remote-debugging-port',
      '0',
      'about:blank',
    ]);
    expect(
      buildFirefoxLaunchArguments({
        headless: true,
        platform: 'win32',
        profileDir: 'C:\\task\\.firefox-install-profile-b',
      })
    ).toEqual([
      '--headless',
      '--wait-for-browser',
      '--new-instance',
      '--no-remote',
      '--profile',
      'C:\\task\\.firefox-install-profile-b',
      '--remote-debugging-port',
      '0',
      'about:blank',
    ]);
    expect(
      buildFirefoxLaunchArguments({
        headless: true,
        browserConsole: true,
        platform: 'linux',
        profileDir: '/tmp/.firefox-install-profile-c',
      })
    ).toEqual([
      '--headless',
      '-jsconsole',
      '--new-instance',
      '--no-remote',
      '--profile',
      '/tmp/.firefox-install-profile-c',
      '--remote-debugging-port',
      '0',
      'about:blank',
    ]);
    expect(extensionInstallParameters('C:\\task\\dist-extension-firefox')).toEqual({
      extensionData: { path: 'C:\\task\\dist-extension-firefox', type: 'path' },
      'moz:permanent': false,
    });
    expect(extensionUninstallParameters('extension-id')).toEqual({ extension: 'extension-id' });
    expect(
      resolveSystemFirefoxExecutable({
        env: { ProgramW6432: 'C:\\Program Files' },
        platform: 'win32',
      })
    ).toBe('C:\\Program Files\\Mozilla Firefox\\firefox.exe');
  });

  it('scopes Firefox system access to the spawned child across supported versions', () => {
    const environment = { MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '0', FIREFOX_FIXTURE: 'preserved' };
    const before = { ...process.env };
    expect(buildFirefoxLaunchEnvironment(environment)).toEqual({
      MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1',
      FIREFOX_FIXTURE: 'preserved',
    });
    expect(environment.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS).toBe('0');
    expect(buildFirefoxLaunchEnvironment().MOZ_REMOTE_ALLOW_SYSTEM_ACCESS).toBe('1');
    expect(process.env).toEqual(before);
  });

  it.skipIf(process.platform === 'win32')(
    'retains startup output and removes the owned profile when Firefox exits before its endpoint',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'yt-firefox-startup-'));
      temporaryDirectories.push(root);
      const executablePath = join(root, 'firefox-startup-fixture');
      await writeFile(
        executablePath,
        "#!/bin/sh\nprintf '%s\\n' 'known Firefox startup failure' >&2\nexit 17\n",
        { mode: 0o700 }
      );
      await expect(launchFirefoxBidi({ root, executablePath, headless: true })).rejects.toThrow(
        'known Firefox startup failure'
      );
      expect(await readdir(root)).toEqual(['firefox-startup-fixture']);
    }
  );

  it('rejects non-public live URLs and returns only categorized error counts', () => {
    expect(normalizeLiveUrls(['https://www.youtube.com/watch?v=public'])).toEqual([
      { kind: 'watch', url: 'https://www.youtube.com/watch?v=public' },
    ]);
    expect(() => normalizeLiveUrls(['https://youtube.com/watch?v=wrong-host'])).toThrow(
      /public https/u
    );
    expect(() => normalizeLiveUrls(['http://www.youtube.com/watch?v=insecure'])).toThrow(
      /public https/u
    );
    expect(() => normalizeLiveUrls(['https://www.youtube.com/account'])).toThrow(
      /public watch or live/u
    );
    expect(() => normalizeLiveUrls(['https://www.youtube.com/live'])).toThrow(
      /public watch or live/u
    );
    expect(() => normalizeLiveUrls(['https://www.youtube.com/watch?v=x#fragment'])).toThrow(
      /fragment/u
    );
    expect(() =>
      normalizeLiveUrls([
        'https://www.youtube.com/watch?v=1',
        'https://www.youtube.com/watch?v=2',
        'https://www.youtube.com/watch?v=3',
        'https://www.youtube.com/watch?v=4',
      ])
    ).toThrow(/at most 3/u);
    expect(
      categorizeErrors([
        { level: 'error', text: 'Content Security Policy blocked data', type: 'console' },
        { level: 'error', text: 'Worker load failed', type: 'console' },
        { level: 'info', text: 'private chat text', type: 'console' },
      ])
    ).toEqual({ 'content-security-policy': 1, worker: 1 });
    expect(selectPublicSeekTarget).toBe(liveRenderingModule.selectPublicSeekTarget);
    expect(() => requireFirefoxPublicCoverage([{ provider: { chatMode: 'live' } }])).toThrow(
      'live/replay workflow coverage'
    );
  });

  it('runs installation, deterministic behavior, live observation, uninstall, and close in order', async () => {
    const { output, root } = await createBundle();
    const { calls, session } = createSession();
    const launch = vi.fn(async () => session);

    const result = await runFirefoxInstallation(
      {
        executablePath: '/test/firefox.exe',
        headless: false,
        liveUrls: [
          'https://www.youtube.com/watch?v=public-live',
          'https://www.youtube.com/watch?v=public-replay',
        ],
        output,
        root,
      },
      { launch }
    );

    expect(launch).toHaveBeenCalledWith({
      browserConsole: true,
      executablePath: '/test/firefox.exe',
      headless: false,
      root,
    });
    expect(result.checks).toEqual(
      Object.fromEntries(Object.keys(result.checks).map((key) => [key, true]))
    );
    expect(result.status).toBe('passed');
    expect(result.observations.live.map((item) => item.workflow?.seek?.target)).toEqual([27, 33]);
    const liveSeekExpression = session.evaluateJson.mock.calls
      .map(([expression]) => expression)
      .find((expression) => expression.includes('const completed = new Promise'));
    if (!liveSeekExpression) throw new Error('Live seek expression was not evaluated');
    const seekContext = (
      video: object,
      videoId: string,
      adShowing = false,
      metadataLength = '120'
    ) => {
      const player = {
        querySelector: () => video,
        classList: { contains: () => adShowing },
        getVideoData: () => ({ video_id: videoId }),
      };
      return {
        document: {
          querySelector: (selector: string) => (selector === '#movie_player' ? player : video),
        },
        window: {
          ytInitialPlayerResponse: { videoDetails: { videoId, lengthSeconds: metadataLength } },
        },
      };
    };
    let seekedListener: (() => void) | undefined;
    let currentTime = 30;
    const video = {
      paused: false,
      readyState: 4,
      duration: 120,
      seekable: { length: 1, start: () => 0, end: () => 120 },
      get currentTime() {
        return currentTime;
      },
      set currentTime(target: number) {
        currentTime = target - 2.5;
        seekedListener?.();
      },
      addEventListener: (_event: string, listener: () => void) => {
        seekedListener = listener;
      },
    };
    const mismatchedSeek = await new Script(liveSeekExpression).runInNewContext({
      ...seekContext(video, 'public-live'),
      setTimeout,
      clearTimeout,
    });
    expect(mismatchedSeek).toMatchObject({
      status: 'unverified',
      reason: 'seek-position-mismatch',
      target: 27,
      range: { start: 0, end: 120 },
      preSeekTime: 30,
      afterTime: 24.5,
      seekedEvent: true,
    });
    const timedOutVideo = {
      paused: false,
      readyState: 4,
      duration: 120,
      currentTime: 30,
      seekable: { length: 1, start: () => 0, end: () => 120 },
      addEventListener: () => {},
    };
    const timedOutSeek = await new Script(liveSeekExpression).runInNewContext({
      ...seekContext(timedOutVideo, 'public-live'),
      setTimeout: (callback: () => void) => {
        callback();
        return 1;
      },
      clearTimeout: () => {},
    });
    expect(timedOutSeek).toMatchObject({
      status: 'unverified',
      reason: 'seeked-event-timeout',
      target: 27,
      preSeekTime: 30,
      afterTime: 27,
      seekedEvent: false,
    });
    const movedRangeSeek = await new Script(liveSeekExpression).runInNewContext({
      ...seekContext(
        {
          paused: false,
          readyState: 4,
          duration: 120,
          currentTime: 30,
          seekable: { length: 1, start: () => 0, end: () => 20 },
        },
        'public-live'
      ),
    });
    expect(movedRangeSeek).toMatchObject({
      status: 'unverified',
      reason: 'seek-target-out-of-range',
      target: 27,
      range: { start: 0, end: 20 },
      preSeekTime: 30,
      seekedEvent: false,
    });
    const replaySeekExpression = session.evaluateJson.mock.calls
      .map(([expression]) => expression)
      .filter((expression) => expression.includes('const completed = new Promise'))[1];
    if (!replaySeekExpression) throw new Error('Replay seek expression was not evaluated');
    let assignmentCount = 0;
    const staleVideo = {
      paused: false,
      readyState: 4,
      duration: 120,
      seekable: { length: 1, start: () => 0, end: () => 120 },
      get currentTime() {
        return 32.5;
      },
      set currentTime(_target: number) {
        assignmentCount++;
      },
    };
    const staleSeek = await new Script(replaySeekExpression).runInNewContext({
      ...seekContext(staleVideo, 'public-replay'),
    });
    expect(staleSeek).toMatchObject({
      status: 'unverified',
      reason: 'seek-target-no-longer-distinct',
      target: 33,
      range: { start: 0, end: 120 },
      preSeekTime: 32.5,
      afterTime: 32.5,
      seekedEvent: false,
    });
    expect(assignmentCount).toBe(0);
    const adSeek = await new Script(replaySeekExpression).runInNewContext({
      ...seekContext(
        {
          paused: false,
          readyState: 4,
          duration: 30,
          seekable: { length: 1, start: () => 0, end: () => 30 },
          get currentTime() {
            return 13;
          },
          set currentTime(_target: number) {
            throw new Error('ad must not be seeked');
          },
        },
        'public-replay',
        true
      ),
    });
    expect(adSeek).toMatchObject({ status: 'unverified', reason: 'ad-showing' });
    let boundaryTime = 32;
    let boundaryListener: (() => void) | undefined;
    const boundaryVideo = {
      paused: false,
      readyState: 4,
      duration: 120,
      seekable: { length: 1, start: () => 0, end: () => 120 },
      get currentTime() {
        return boundaryTime;
      },
      set currentTime(target: number) {
        boundaryTime = target;
        boundaryListener?.();
      },
      addEventListener: (_event: string, listener: () => void) => {
        boundaryListener = listener;
      },
    };
    const boundarySeek = await new Script(replaySeekExpression).runInNewContext({
      ...seekContext(boundaryVideo, 'public-replay'),
      setTimeout,
      clearTimeout,
    });
    expect(boundarySeek).toMatchObject({
      status: 'passed',
      target: 33,
      preSeekTime: 32,
      afterTime: 33,
      seekedEvent: true,
    });
    let partialRangeTime = 32;
    let partialRangeListener: (() => void) | undefined;
    const partialRangeSeek = await new Script(replaySeekExpression).runInNewContext({
      ...seekContext(
        {
          paused: false,
          readyState: 4,
          duration: 5168.121,
          seekable: { length: 1, start: () => 0, end: () => 35 },
          get currentTime() {
            return partialRangeTime;
          },
          set currentTime(target: number) {
            partialRangeTime = target;
            partialRangeListener?.();
          },
          addEventListener: (_event: string, listener: () => void) => {
            partialRangeListener = listener;
          },
        },
        'public-replay',
        false,
        '5168'
      ),
      setTimeout,
      clearTimeout,
    });
    expect(partialRangeSeek).toMatchObject({ status: 'passed', target: 33, afterTime: 33 });
    expect(session.waitFor).toHaveBeenCalledWith(
      expect.stringContaining('730002'),
      'the public UI font size to persist in extension storage',
      undefined
    );
    expect(session.command).toHaveBeenCalledWith('input.performActions', {
      context: 'owned-context',
      actions: [
        {
          type: 'pointer',
          id: 'acceptance-player',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', origin: 'viewport', x: 300, y: 200 },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    });
    expect(session.command).toHaveBeenCalledWith('input.releaseActions', {
      context: 'owned-context',
    });
    expect(result.observations.live).toMatchObject([
      {
        renderer: 'worker',
        workerPolicyFallback: false,
        hostErrorCount: 0,
        unexpectedErrorCount: 0,
        videoPaused: false,
        videoReadyState: 4,
        screenshot: 'firefox-live-01.png',
        player: {
          paused: false,
          readyState: 4,
          inputMethod: 'native-pointer',
          playbackStarted: true,
        },
        canvasCount: 1,
        errorCategories: {},
        errorCount: 0,
        index: 0,
        kind: 'watch',
        loaded: true,
        overlayCount: 1,
        pageScriptCount: 1,
        renderedMessageCount: 1,
        settingsButtonCount: 1,
        workerBridgeReady: true,
        workerReady: true,
        provider: { chatMode: 'live' },
        workflow: {
          startup: { status: 'passed' },
          settings: {
            status: 'passed',
            postReloadPlayback: {
              status: 'passed',
              inputMethod: 'native-pointer',
              playbackStarted: true,
            },
          },
          translation: {
            status: 'passed',
            apiExposed: false,
            capabilitySupported: 'false',
            runtimePhase: 'unavailable',
            originalOverlap: 1,
            originalMismatch: 0,
            nextRowObserved: true,
          },
          pause: { status: 'passed' },
          resume: { status: 'passed' },
          seek: { status: 'passed' },
          navigation: { status: 'not-run' },
        },
        status: 'passed',
      },
      {
        provider: { chatMode: 'replay' },
        workflow: {
          seek: {
            content: {
              status: 'passed',
              adShowing: false,
              expectedVideoId: 'public-replay',
              responseVideoId: 'public-replay',
              videoDuration: 120,
              metadataDuration: 120,
            },
          },
          settings: { postReloadPlayback: { status: 'passed', playbackStarted: true } },
          translation: { status: 'passed', nextRowObserved: true },
          navigation: {
            status: 'passed',
            kind: 'full-document-cross-watch',
            documentNavigation: 'browsingContext.navigate',
            freshDocumentCanvasIsolation: 'passed',
            spaRetirement: { status: 'unverified', reason: 'full-document-navigation' },
          },
        },
        status: 'passed',
      },
    ]);
    expect(session.navigate.mock.calls.slice(-2).map(([url]) => url)).toEqual([
      'https://www.youtube.com/watch?v=public-live',
      'https://www.youtube.com/watch?v=public-replay',
    ]);
    const playbackWaits = session.waitFor.mock.calls
      .map(([, description], index) => ({ description, index }))
      .filter(({ description }) => description === 'public video playback after settings reload');
    const chatWaits = session.waitFor.mock.calls
      .map(([, description], index) => ({ description, index }))
      .filter(({ description }) => description === 'the public overlay to reload with settings');
    expect(playbackWaits).toHaveLength(2);
    expect(chatWaits).toHaveLength(2);
    expect(playbackWaits.every(({ index }, page) => index < (chatWaits[page]?.index ?? -1))).toBe(
      true
    );
    expect(
      session.command.mock.calls.filter(([method]) => method === 'input.performActions')
    ).toHaveLength(4);
    const renderPredicate = session.waitFor.mock.calls.find(
      ([, description]) =>
        description === 'the installed Firefox extension to render public live chat'
    )?.[0];
    expect(renderPredicate).toContain("classList.contains('ad-showing')");
    expect(renderPredicate).toContain('identityMatches');
    expect(renderPredicate).toContain('durationMatches');
    expect(JSON.stringify(result)).not.toContain(root);
    expect(JSON.stringify(result)).not.toContain('/test/firefox.exe');
    expect(calls.indexOf('stop-mock')).toBeLessThan(calls.indexOf('navigate-live'));
    expect(calls.slice(-2)).toEqual(['uninstall', 'close']);
    expect(
      JSON.parse(await readFile(join(output, 'firefox-installation-result.json'), 'utf8'))
    ).toEqual(result);
  });

  it('reports Translator exposure without claiming a language pair or enabling translation', async () => {
    const { output, root } = await createBundle();
    const { session } = createSession({
      translatorSupported: true,
      originalNaturallyEvicted: true,
    });
    const result = await runFirefoxInstallation(
      {
        executablePath: '/test/firefox.exe',
        liveUrls: [
          'https://www.youtube.com/watch?v=public-live',
          'https://www.youtube.com/watch?v=public-replay',
        ],
        output,
        root,
      },
      { launch: async () => session }
    );
    expect(result.observations.live).toMatchObject([
      {
        workflow: {
          translation: {
            status: 'passed',
            apiExposed: true,
            capabilitySupported: 'true',
            runtimePhase: 'off',
            preferenceEnabled: false,
            preferenceUnchanged: true,
            originalOverlap: 0,
            replacementRows: 30,
            nextRowObserved: true,
          },
        },
      },
      {
        workflow: {
          translation: {
            status: 'passed',
            apiExposed: true,
            capabilitySupported: 'true',
            preferenceEnabled: false,
          },
        },
      },
    ]);
  });

  it('retains bounded Windows process query diagnostics in the installation receipt', async () => {
    const { output, root } = await createBundle();
    const stdout = 'private process inventory';
    const stderr =
      'private staging path\nFullyQualifiedErrorId : CimJob_Broken,Get-NetTCPConnection';
    const subprocessFailure = Object.assign(new Error('private command text'), {
      code: 1,
      signal: null,
      killed: false,
      stdout,
      stderr,
    });
    const queryFailure = new firefoxBidiModule.WindowsFirefoxProcessQueryError(
      subprocessFailure,
      1240.5,
      true,
      12000
    );
    await expect(
      runFirefoxInstallation(
        { executablePath: '/test/firefox.exe', output, root },
        {
          launch: async () => {
            throw new Error('Firefox startup failed', { cause: queryFailure });
          },
        }
      )
    ).rejects.toThrow('Firefox startup failed');

    const result = await readFile(join(output, 'firefox-installation-result.json'), 'utf8');
    expect(JSON.parse(result)).toMatchObject({
      status: 'failed',
      errors: [
        {
          cause: {
            name: 'WindowsFirefoxProcessQueryError',
            windowsProcessQuery: {
              scope: 'processes-and-listener',
              timeoutMs: 12000,
              elapsedMs: 1241,
              code: 1,
              signal: null,
              killed: false,
              stdoutChars: stdout.length,
              stderrChars: stderr.length,
              powershellErrorId: 'CimJob_Broken',
            },
          },
        },
      ],
    });
    expect(result).not.toContain('private');
  });

  it('preserves a killed ownership query alongside a separate cleanup failure', async () => {
    const { output, root } = await createBundle();
    const queryFailure = new firefoxBidiModule.WindowsFirefoxProcessQueryError(
      Object.assign(new Error('private command text'), { killed: true, signal: 'SIGTERM' }),
      5030,
      false,
      5000
    );
    const failure = new AggregateError(
      [queryFailure, new Error('Firefox cleanup failed')],
      'Firefox startup and cleanup failed'
    );
    await expect(
      runFirefoxInstallation(
        { executablePath: '/test/firefox.exe', output, root },
        { launch: () => Promise.reject(failure) }
      )
    ).rejects.toBe(failure);
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.errors[0].errors).toEqual([
      {
        name: 'WindowsFirefoxProcessQueryError',
        message: 'Windows Firefox process ownership query failed',
        windowsProcessQuery: {
          scope: 'processes',
          timeoutMs: 5000,
          elapsedMs: 5030,
          code: null,
          signal: 'SIGTERM',
          killed: true,
          stdoutChars: 0,
          stderrChars: 0,
          powershellErrorId: null,
        },
      },
      { name: 'Error', message: 'Firefox cleanup failed' },
    ]);
  });

  it('records and rethrows a falsy Firefox startup rejection', async () => {
    const { output, root } = await createBundle();
    let fulfilled = false;
    try {
      await runFirefoxInstallation(
        { executablePath: '/test/firefox.exe', output, root },
        { launch: () => Promise.reject(undefined) }
      );
      fulfilled = true;
    } catch (error) {
      expect(error).toBeUndefined();
    }
    expect(fulfilled).toBe(false);
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt).toMatchObject({
      status: 'failed',
      errors: [{ name: 'Error', message: 'undefined' }],
    });
  });

  it('preserves the first public command timeout and stops work after two unresponsive probes', async () => {
    const { output, root } = await createBundle();
    const { calls, session } = createSession({
      timeoutOnFirstLive: true,
      probeUnresponsive: true,
    });
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: [
            'https://www.youtube.com/watch?v=public-live',
            'https://www.youtube.com/watch?v=public-replay',
          ],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toMatchObject({
      name: 'FirefoxBidiCommandTimeout',
      method: 'browsingContext.navigate',
      id: 41,
    });
    expect(calls.slice(calls.indexOf('navigate-live'))).toEqual([
      'navigate-live',
      'probe',
      'close',
    ]);
    expect(session.probeAfterTimeout).toHaveBeenCalledTimes(1);
    expect(session.uninstallExtension).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalledTimes(1);
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.observations.live).toMatchObject([
      { status: 'unverified', failureCategory: 'navigation-timeout' },
      { status: 'not-run', reason: 'bidi-unresponsive', loaded: false },
    ]);
    expect(receipt.observations.diagnostics).toMatchObject({
      bidiTimeout: { command: { method: 'browsingContext.navigate', id: 41 }, unresponsive: true },
      extensionUninstall: { status: 'not-run', reason: 'bidi-unresponsive' },
      failureScreenshot: { status: 'not-run', reason: 'bidi-unresponsive' },
    });
    expect(await readdir(output)).toEqual(['firefox-installation-result.json']);
  });

  it('stops all later BiDi work after a public ad-admission command timeout', async () => {
    const { output, root } = await createBundle();
    const { calls, session } = createSession({ adAdmissionTimeout: true });
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: ['https://www.youtube.com/watch?v=public-live'],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toMatchObject({ name: 'FirefoxBidiCommandTimeout', method: 'script.evaluate' });
    expect(session.abandonAfterAdmissionTimeout).toHaveBeenCalledOnce();
    expect(session.probeAfterTimeout).not.toHaveBeenCalled();
    expect(session.uninstallExtension).not.toHaveBeenCalled();
    expect(session.captureScreenshot).not.toHaveBeenCalled();
    expect(calls.at(-1)).toBe('close');
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.observations.live[0]).toMatchObject({
      status: 'unverified',
      failureCategory: 'ad-admission-timeout',
      failureScreenshot: { status: 'not-run', reason: 'bidi-unresponsive' },
    });
    expect(receipt.observations.diagnostics.bidiTimeout).toMatchObject({
      command: { method: 'script.evaluate' },
      status: 'admission-command-timeout',
    });
  });

  it('quarantines a later ad timeout even after an earlier responsive timeout probe', async () => {
    const { output, root } = await createBundle();
    const { calls, session } = createSession({
      timeoutOnFirstLive: true,
      adAdmissionTimeout: true,
    });
    let commandCountAtAbandon = -1;
    let evaluationCountAtAbandon = -1;
    session.abandonAfterAdmissionTimeout.mockImplementation(() => {
      calls.push('abandon-admission');
      commandCountAtAbandon = session.command.mock.calls.length;
      evaluationCountAtAbandon = session.evaluateJson.mock.calls.length;
    });
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: [
            'https://www.youtube.com/watch?v=public-live',
            'https://www.youtube.com/watch?v=public-replay',
          ],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toMatchObject({
      name: 'FirefoxBidiCommandTimeout',
      method: 'browsingContext.navigate',
      id: 41,
    });
    expect(session.probeAfterTimeout).toHaveBeenCalledOnce();
    expect(session.abandonAfterAdmissionTimeout).toHaveBeenCalledOnce();
    expect(session.command).toHaveBeenCalledTimes(commandCountAtAbandon);
    expect(session.evaluateJson).toHaveBeenCalledTimes(evaluationCountAtAbandon);
    expect(calls.slice(calls.indexOf('abandon-admission'))).toEqual(['abandon-admission', 'close']);
    expect(session.uninstallExtension).not.toHaveBeenCalled();
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.observations.live).toMatchObject([
      { failureCategory: 'navigation-timeout' },
      {
        failureCategory: 'ad-admission-timeout',
        timeoutDiagnostic: { status: 'admission-command-timeout' },
        failureScreenshot: { status: 'not-run', reason: 'bidi-unresponsive' },
      },
    ]);
    expect(receipt.observations.diagnostics).toMatchObject({
      bidiTimeout: { command: { method: 'browsingContext.navigate', id: 41 }, unresponsive: false },
      extensionUninstall: { status: 'not-run', reason: 'bidi-unresponsive' },
      failureScreenshot: { status: 'not-run', reason: 'bidi-unresponsive' },
    });
  });

  it('skips fixture BiDi teardown after an unresponsive deterministic timeout but closes ownership', async () => {
    const { output, root } = await createBundle();
    const { calls, session } = createSession({ timeoutFixture: true, probeUnresponsive: true });
    await expect(
      runFirefoxInstallation(
        { executablePath: '/test/firefox.exe', output, root },
        { launch: async () => session }
      )
    ).rejects.toMatchObject({ method: 'script.evaluate', id: 12 });
    expect(calls.slice(calls.indexOf('probe'))).toEqual(['probe', 'close']);
    expect(session.uninstallExtension).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalledTimes(1);
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.observations.diagnostics).toMatchObject({
      fixtureInterceptRemoval: { status: 'not-run', reason: 'bidi-unresponsive' },
      extensionUninstall: { status: 'not-run', reason: 'bidi-unresponsive' },
      failureScreenshot: { status: 'not-run', reason: 'bidi-unresponsive' },
    });
  });

  it('continues cleanup when the bounded timeout probes receive responses', async () => {
    const { output, root } = await createBundle();
    const { calls, session } = createSession({ timeoutOnFirstLive: true });
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: [
            'https://www.youtube.com/watch?v=public-live',
            'https://www.youtube.com/watch?v=public-replay',
          ],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toBeInstanceOf(FirefoxBidiCommandTimeout);
    expect(session.probeAfterTimeout).toHaveBeenCalledTimes(1);
    expect(session.navigate).toHaveBeenCalledTimes(3);
    expect(calls.slice(-2)).toEqual(['uninstall', 'close']);
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.observations.diagnostics.bidiTimeout).toMatchObject({ unresponsive: false });
    expect(receipt.observations.live[1].loaded).toBe(true);
    expect(receipt.checks.extensionUninstalled).toBe(true);
  });

  it('leaves public-page checks not-run when only the installed fixture was requested', async () => {
    const { output, root } = await createBundle();
    const { session } = createSession();
    const result = await runFirefoxInstallation(
      { executablePath: '/test/firefox.exe', output, root },
      { launch: async () => session }
    );
    expect(result.status).toBe('passed');
    expect(result.checks.livePagesLoaded).toBeNull();
    expect(result.checks.liveRenderingPassed).toBeNull();
    expect(result.checks.liveWorkflowCoverage).toBeNull();
    expect(result.observations.live).toEqual([]);
  });

  it('preserves the settings timeout before a separate successful retry readback', async () => {
    const { output, root } = await createBundle();
    const { session } = createSession({ failPublicSettingsReadAt: 1 });
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: [
            'https://www.youtube.com/watch?v=public-live',
            'https://www.youtube.com/watch?v=public-replay',
          ],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toThrow('public YouTube page did not prove installed rendering');
    const originalFailure = 'firefox-live-02-before-settings-retry.json';
    const original = JSON.parse(await readFile(join(output, originalFailure), 'utf8'));
    expect(original).toMatchObject({
      status: 'unverified',
      failureCategory: 'settings-timeout',
      workflow: {
        settings: {
          failedStep: 'read-settings-relay',
          sameDocument: true,
          storageRelay: { events: [{ requestId: 730002, kind: 'request' }] },
        },
      },
    });
    expect(original.settingsRetry).toBeUndefined();
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.checks.liveRenderingPassed).toBe(false);
    expect(receipt.observations.live[1]).toMatchObject({
      status: 'unverified',
      settingsRetry: {
        status: 'observed',
        originalFailure,
        sameDocument: true,
        readback: 'matched',
      },
    });
  });

  it('does not wait for post-reload chat when public video playback remains unobserved', async () => {
    const { output, root } = await createBundle();
    const { session } = createSession({ postReloadPlaybackUnavailable: true });
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: ['https://www.youtube.com/watch?v=public-live'],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toThrow('public YouTube page did not prove installed rendering');
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.observations.live[0]).toMatchObject({
      failureCategory: 'settings-reload-playback-error',
      workflow: {
        settings: {
          status: 'not-run',
          postReloadPlayback: { status: 'unverified', reason: 'playback-not-observed' },
        },
      },
    });
    expect(
      session.waitFor.mock.calls.some(
        ([, description]) => description === 'the public overlay to reload with settings'
      )
    ).toBe(false);
  });

  it('does not seek if an ad starts after public content admission', async () => {
    const { output, root } = await createBundle();
    const { session } = createSession({ adAtSeek: true });
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: ['https://www.youtube.com/watch?v=public-live'],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toThrow('public YouTube page did not prove installed rendering');
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.observations.live[0]).toMatchObject({
      phase: 'seek',
      workflow: {
        seek: { status: 'unverified', reason: 'ad-showing', content: { adShowing: true } },
      },
    });
    expect(
      session.evaluateJson.mock.calls.some(([expression]) =>
        expression.includes('video.currentTime =')
      )
    ).toBe(false);
  });

  it.each([
    [{ missingContentIdentity: true }, 'content-identity-unavailable', 0],
    [{ durationConflict: true }, 'content-duration-mismatch', 1],
  ])('keeps uncertain public content unverified before seeking', async (options, reason, page) => {
    const { output, root } = await createBundle();
    const { session } = createSession(options);
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: [
            'https://www.youtube.com/watch?v=public-live',
            ...(page === 1 ? ['https://www.youtube.com/watch?v=public-replay'] : []),
          ],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toThrow('public YouTube page did not prove installed rendering');
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.observations.live[page]).toMatchObject({
      phase: 'render',
      player: { content: { status: 'unverified', reason } },
      workflow: { seek: { status: 'not-run' } },
    });
    expect(
      session.evaluateJson.mock.calls.filter(([expression]) =>
        expression.includes('video.currentTime =')
      )
    ).toHaveLength(page);
  });

  it.each([
    [{ secondChatMode: 'unknown' as const }, 'startup', 'chat-mode-unknown'],
    [{ settingsPersisted: false }, 'settings', 'state-not-observed'],
    [
      { misleadingTranslatorState: true },
      'translation',
      'translator-disposition-or-original-chat-mismatch',
    ],
    [
      { translatorSupported: true, misleadingTranslatorState: true },
      'translation',
      'translator-disposition-or-original-chat-mismatch',
    ],
    [
      { originalCommentLost: true },
      'translation',
      'translator-disposition-or-original-chat-mismatch',
    ],
    [{ nextOriginalRowMissing: true }, 'translation', 'next-original-chat-render-not-observed'],
    [{ seekRangeUnavailable: true }, 'seek', 'seek-range-unavailable'],
  ])('does not pass incomplete public workflow evidence (%s)', async (options, stage, reason) => {
    const { output, root } = await createBundle();
    const { calls, session } = createSession(options);
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: [
            'https://www.youtube.com/watch?v=public-live',
            'https://www.youtube.com/watch?v=public-replay',
          ],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toThrow('public YouTube page did not prove installed rendering');
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.status).toBe('failed');
    expect(receipt.checks.liveWorkflowCoverage).toBe(false);
    expect(
      receipt.observations.live.some(
        (item: { failureCategory?: string }) => item.failureCategory === `${stage}-${reason}`
      )
    ).toBe(true);
    expect(calls.slice(-2)).toEqual(['uninstall', 'close']);
  });

  it('rejects two rendered public pages when neither proves replay mode', async () => {
    const { output, root } = await createBundle();
    const { calls, session } = createSession({ secondChatMode: 'live' });
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: [
            'https://www.youtube.com/watch?v=public-live',
            'https://www.youtube.com/watch?v=public-replay',
          ],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toThrow('live/replay workflow coverage is incomplete');
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.checks.liveRenderingPassed).toBe(true);
    expect(receipt.checks.liveWorkflowCoverage).toBe(false);
    expect(calls.slice(-2)).toEqual(['uninstall', 'close']);
  });

  it('does not count a repeat of the same public URL as cross-watch navigation', async () => {
    const { output, root } = await createBundle();
    const { session } = createSession();
    await expect(
      runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          liveUrls: [
            'https://www.youtube.com/watch?v=public',
            'https://www.youtube.com/watch?v=public',
          ],
          output,
          root,
        },
        { launch: async () => session }
      )
    ).rejects.toThrow('public YouTube page did not prove installed rendering');
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.observations.live[1].workflow.navigation).toMatchObject({
      status: 'unverified',
      reason: 'same-public-url',
      kind: 'full-document-reload',
      documentNavigation: 'browsingContext.navigate',
      freshDocumentCanvasIsolation: 'passed',
      spaRetirement: { status: 'unverified', reason: 'full-document-navigation' },
    });
  });

  it.each(['complete', 'missed', 'late', 'ordinary'] as const)(
    'reports the public console boundary after a %s watch',
    async (scenario) => {
      const missed = scenario === 'missed';
      const { output, root } = await createBundle();
      const { session, calls } = createSession({
        ...(missed ? { failPublicSettingsReadAt: 0 } : {}),
        publicPolicyFallback: true,
        liveState: {
          renderer: 'main',
          videoPaused: false,
          videoReadyState: 4,
          canvasCount: 1,
          overlayCount: 1,
          pageScriptCount: 1,
          renderedMessageCount: 1,
          settingsButtonCount: 1,
          workerBridgeReady: true,
          workerReady: false,
        },
      });
      const capture = vi.fn(async (label: string, _evidence?: unknown) => {
        if (label !== 'public-capture') return;
        if (scenario === 'late') {
          const event = session.pageLogs.find(({ level }) => level === 'error');
          if (!event) throw new Error('Expected a policy event');
          session.pageLogs.push({ ...event });
        }
        if (scenario === 'ordinary') {
          session.pageLogs.push({ level: 'info', type: 'console', text: 'ordinary message' });
        }
      });
      const run = runFirefoxInstallation(
        {
          executablePath: '/test/firefox.exe',
          output,
          root,
          liveUrls: [
            'https://www.youtube.com/watch?v=live',
            'https://www.youtube.com/watch?v=replay',
          ],
        },
        {
          launch: async () => session,
          observeConsole: async () => ({
            bindCandidate: async () => {},
            capture,
            finish: async () => ({}),
          }),
        }
      );
      if (missed) {
        await expect(run).rejects.toThrow('public YouTube page did not prove installed rendering');
        const receipt = JSON.parse(
          await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
        );
        expect(receipt.status).toBe('failed');
        expect(receipt.observations.live[0]).toMatchObject({
          status: 'unverified',
          failureCategory: 'settings-timeout',
        });
        expect(receipt.observations.live[1]).toMatchObject({ loaded: true });
      } else {
        await run;
      }
      expect(calls.slice(-2)).toEqual(['uninstall', 'close']);
      const publicCalls = capture.mock.calls.filter(([label]) => label === 'public-capture');
      expect(publicCalls).toHaveLength(missed ? 1 : 2);
      for (const [index, [, evidence]] of publicCalls.entries()) {
        if (missed || (scenario === 'late' && index === 1))
          expect(evidence).toHaveProperty('priorPublicCaptureIncomplete', true);
        else expect(evidence).not.toHaveProperty('priorPublicCaptureIncomplete');
        expect(evidence).toMatchObject({
          workerPolicyFallback: true,
          pageLogs: expect.arrayContaining([
            expect.objectContaining({ level: 'error', type: 'javascript' }),
          ]),
        });
      }
      expect(capture).toHaveBeenCalledWith('after-deterministic');
      expect(capture).toHaveBeenCalledWith('before-uninstall');
    }
  );

  it('finishes failed console observation and preserves owned cleanup', async () => {
    const { output, root } = await createBundle();
    const { calls, session } = createSession({ failStartup: true });
    const finish = vi.fn(async () => ({ endedUtc: 'closed-failure-window' }));
    await expect(
      runFirefoxInstallation(
        { executablePath: '/test/firefox.exe', output, root },
        {
          launch: async () => session,
          observeConsole: async () => ({
            bindCandidate: async () => {},
            capture: async () => {
              throw new Error('candidate console error');
            },
            finish,
          }),
        }
      )
    ).rejects.toThrow();
    expect(finish).toHaveBeenCalledOnce();
    const result = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(result.status).toBe('failed');
    expect(result.observations.diagnostics.consoleObservation.endedUtc).toBe(
      'closed-failure-window'
    );
    expect(calls.slice(-3)).toEqual(['stop-mock', 'uninstall', 'close']);
  });

  it('retains a flat failure screenshot and still uninstalls and closes', async () => {
    const { output, root } = await createBundle();
    const { calls, session } = createSession({ failStartup: true });

    await expect(
      runFirefoxInstallation(
        { executablePath: '/test/firefox.exe', output, root },
        { launch: async () => session }
      )
    ).rejects.toThrow('fixture startup failed');

    expect(await readdir(output)).toEqual([
      'firefox-extension-failure.png',
      'firefox-installation-result.json',
    ]);
    expect(await readFile(join(output, 'firefox-extension-failure.png'), 'utf8')).toBe(
      'screenshot'
    );
    expect(calls.slice(-3)).toEqual(['stop-mock', 'uninstall', 'close']);
  });

  it.each([false, true])(
    'fails missing render readiness or paused playback (paused=%s)',
    async (paused) => {
      const { output, root } = await createBundle();
      const { calls, session } = createSession({
        liveState: {
          canvasCount: paused ? 1 : 0,
          overlayCount: paused ? 1 : 0,
          pageScriptCount: paused ? 1 : 0,
          renderedMessageCount: paused ? 1 : 0,
          settingsButtonCount: paused ? 1 : 0,
          workerBridgeReady: paused,
          workerReady: paused,
          renderer: 'worker',
          videoPaused: paused,
          videoReadyState: 4,
        },
      });

      await expect(
        runFirefoxInstallation(
          {
            executablePath: '/test/firefox.exe',
            liveUrls: ['https://www.youtube.com/watch?v=public'],
            output,
            root,
          },
          { launch: async () => session }
        )
      ).rejects.toThrow('public YouTube page did not prove installed rendering');

      const result = JSON.parse(
        await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
      );
      expect(result.status).toBe('failed');
      expect(result.observations.live).toEqual([
        expect.objectContaining({
          loaded: true,
          renderedMessageCount: paused ? 1 : 0,
          status: 'unverified',
        }),
      ]);
      expect(calls.slice(-2)).toEqual(['uninstall', 'close']);
    }
  );

  it('attempts process and owned-profile cleanup even when socket close fails', async () => {
    const calls: string[] = [];
    await expect(
      cleanupFirefoxResources(
        {
          child: {},
          detachSocket: () => calls.push('detach'),
          profileDir: '/task/.firefox-install-profile-test',
          root: '/task',
          socket: {
            close: () => {
              calls.push('socket-close');
              throw new Error('socket failed');
            },
          },
        },
        {
          removeProfile: async () => {
            calls.push('remove-profile');
          },
          terminateProcessTree: async () => {
            calls.push('terminate-tree');
          },
        }
      )
    ).rejects.toThrow(AggregateError);
    expect(calls).toEqual(['detach', 'socket-close', 'terminate-tree', 'remove-profile']);

    const removeProfile = vi.fn(async () => {});
    await expect(
      cleanupFirefoxResources(
        {
          child: {},
          profileDir: '/task/.firefox-install-profile-test',
          root: '/task',
          socket: null,
        },
        {
          removeProfile,
          terminateProcessTree: async () => {
            throw new Error('tree remains');
          },
        }
      )
    ).rejects.toThrow('Firefox resource cleanup failed');
    expect(removeProfile).not.toHaveBeenCalled();
  });

  it('retains both the Windows ownership snapshot error and cleanup error in the receipt', async () => {
    const snapshotError = new Error('Windows Firefox ownership snapshot failed');
    const cleanupError = new AggregateError(
      [new Error('Firefox process ownership snapshot failed before session shutdown')],
      'Firefox resource cleanup failed'
    );
    const failure = combineFirefoxCloseFailures(snapshotError, cleanupError);
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error('Expected aggregate cleanup failure');
    expect(failure.errors).toEqual([snapshotError, cleanupError]);
    expect(combineFirefoxCloseFailures(snapshotError, undefined)).toBe(snapshotError);
    expect(combineFirefoxCloseFailures(undefined, cleanupError)).toBe(cleanupError);

    const { output, root } = await createBundle();
    const { session } = createSession();
    session.close.mockRejectedValueOnce(failure);
    await expect(
      runFirefoxInstallation(
        { executablePath: '/test/firefox.exe', output, root },
        { launch: async () => session }
      )
    ).rejects.toThrow('Firefox installation cleanup failed');
    const receipt = JSON.parse(
      await readFile(join(output, 'firefox-installation-result.json'), 'utf8')
    );
    expect(receipt.errors[0].cause.errors).toEqual([
      { name: 'Error', message: 'Windows Firefox ownership snapshot failed' },
      {
        name: 'AggregateError',
        message: 'Firefox resource cleanup failed',
        errors: [
          {
            name: 'Error',
            message: 'Firefox process ownership snapshot failed before session shutdown',
          },
        ],
      },
    ]);
  });

  it('passes a bounded Windows lock retry policy only for a task-owned profile', async () => {
    const rmProfile = vi.fn(async () => {});
    await removeOwnedProfile('/task', '/task/.firefox-install-profile-test', rmProfile);
    expect(rmProfile).toHaveBeenCalledWith('/task/.firefox-install-profile-test', {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 200,
    });

    await expect(
      removeOwnedProfile('/task', '/other/.firefox-install-profile-test', rmProfile)
    ).rejects.toThrow(/outside the task root/u);
    expect(rmProfile).toHaveBeenCalledOnce();

    const locked = Object.assign(new Error('resource busy'), { code: 'EBUSY' });
    const failingRemoval = vi.fn(async () => {
      throw locked;
    });
    await expect(
      removeOwnedProfile('/task', '/task/.firefox-install-profile-locked', failingRemoval)
    ).rejects.toBe(locked);
  });
});
