// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { firefox } from '@playwright/test';

import {
  connectFirefoxBidiSocket,
  FirefoxBidiCommandTimeout,
  FirefoxBidiConnection,
  FirefoxBidiProtocolError,
  readFirefoxLog,
} from '../../../validation/windows/firefox-bidi.ts';

const STARTUP_TIMEOUT_MS = 15_000;
const COMMAND_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 3_000;
const POLL_INTERVAL_MS = 50;
const PROFILE_REMOVE_RETRIES = 10;
const PROFILE_REMOVE_RETRY_DELAY_MS = 100;

export interface FirefoxBidiSession {
  readonly pageErrors: readonly string[];
  readonly pageLogs: readonly { args?: unknown; level: string; text: string }[];
  captureScreenshot(): Promise<Buffer>;
  clearPageLogs(): void;
  close(): Promise<void>;
  evaluateJson<T>(expression: string): Promise<T>;
  installExtension(extensionPath?: string): Promise<string>;
  navigate(url: string): Promise<void>;
  reload(): Promise<void>;
  serveMockYouTube(options: {
    chatResponseJson?: string;
    nonWatchHtml: string;
    watchHtml: string;
  }): Promise<void>;
  waitFor(expression: string, description: string, timeoutMs?: number): Promise<void>;
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function closedWithin(closed: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<boolean>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function boundedOperation<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, rejectTimeout) => {
        timer = setTimeout(() => rejectTimeout(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type OwnedFirefoxChild = Pick<ChildProcess, 'exitCode' | 'signalCode' | 'kill'>;

interface FirefoxCleanupOptions {
  closeTimeoutMs?: number;
  maxRemoveRetries?: number;
  removeProfile?: (path: string) => void;
  retryDelayMs?: number;
}

export async function cleanupFirefoxProfile(
  child: OwnedFirefoxChild,
  closed: Promise<void>,
  profileDir: string,
  options: FirefoxCleanupOptions = {}
): Promise<void> {
  const closeTimeoutMs = options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  if (!(await closedWithin(closed, closeTimeoutMs))) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (!(await closedWithin(closed, closeTimeoutMs))) {
      throw new Error('Firefox process did not close; profile retained');
    }
  }

  const maxRemoveRetries = options.maxRemoveRetries ?? PROFILE_REMOVE_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? PROFILE_REMOVE_RETRY_DELAY_MS;
  const removeProfile =
    options.removeProfile ??
    ((path: string) => {
      rmSync(path, { force: true, recursive: true });
    });
  for (let attempt = 0; ; attempt++) {
    try {
      removeProfile(profileDir);
      return;
    } catch (error: unknown) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'EPERM' ||
        attempt >= maxRemoveRetries
      ) {
        throw error;
      }
      await delay(retryDelayMs);
    }
  }
}

interface FirefoxBrowserCleanup {
  close(): Promise<void>;
  uninstallExtension(extensionId: string): Promise<void>;
}

export async function closeFirefoxResources(
  browser: FirefoxBrowserCleanup,
  child: OwnedFirefoxChild,
  childClosed: Promise<void>,
  profileDir: string,
  extensionId: string | null,
  options: { closeTimeoutMs?: number; profile?: FirefoxCleanupOptions } = {}
): Promise<void> {
  const errors: unknown[] = [];
  const closeTimeoutMs = options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
  if (extensionId) {
    try {
      await boundedOperation(
        browser.uninstallExtension(extensionId),
        closeTimeoutMs,
        'Firefox extension uninstall timed out'
      );
    } catch (error: unknown) {
      errors.push(error);
    }
  }
  try {
    await boundedOperation(browser.close(), closeTimeoutMs, 'Firefox BiDi session close timed out');
  } catch (error: unknown) {
    errors.push(error);
  }
  try {
    await cleanupFirefoxProfile(child, childClosed, profileDir, options.profile);
  } catch (error: unknown) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Firefox session cleanup failed');
}

function waitForEndpoint(child: ChildProcess, readStderr: () => string): Promise<string> {
  return new Promise((resolveEndpoint, rejectEndpoint) => {
    const stderr = child.stderr;
    if (!stderr) {
      rejectEndpoint(new Error('Firefox stderr is unavailable'));
      return;
    }

    const timeout = setTimeout(() => {
      cleanup();
      rejectEndpoint(
        new Error(`Timed out waiting for Firefox BiDi endpoint. stderr:\n${readStderr()}`)
      );
    }, STARTUP_TIMEOUT_MS);

    const cleanup = (): void => {
      clearTimeout(timeout);
      stderr.removeListener('data', onData);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
    };
    const onData = (): void => {
      const match = /WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)/.exec(readStderr());
      if (!match?.[1]) return;
      cleanup();
      resolveEndpoint(`${match[1]}/session`);
    };
    const onError = (error: Error): void => {
      cleanup();
      rejectEndpoint(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      rejectEndpoint(
        new Error(
          `Firefox exited before publishing its BiDi endpoint (code=${String(code)}, signal=${String(signal)}). stderr:\n${readStderr()}`
        )
      );
    };

    stderr.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
    onData();
  });
}

type MockYouTubeOptions = Parameters<FirefoxBidiSession['serveMockYouTube']>[0];

function mockYouTubeResponse(url: URL, navigation: boolean, options: MockYouTubeOptions) {
  let body: string | undefined;
  let contentType: string;
  if (navigation) {
    const isWatchPage = url.pathname === '/watch' || url.pathname.startsWith('/live/');
    body = isWatchPage ? options.watchHtml : options.nonWatchHtml;
    contentType = 'text/html; charset=utf-8';
  } else if (url.pathname.startsWith('/youtubei/v1/live_chat/')) {
    body = options.chatResponseJson;
    contentType = 'application/json; charset=utf-8';
  } else {
    contentType = '';
  }
  if (body === undefined) return { statusCode: 204, reasonPhrase: 'No Content' };
  return {
    statusCode: 200,
    reasonPhrase: 'OK',
    headers: [{ name: 'content-type', value: { type: 'string', value: contentType } }],
    body: { type: 'string', value: body },
  };
}

export async function respondToFirefoxMockRequest(
  connection: Pick<FirefoxBidiConnection, 'command'>,
  params: Record<string, unknown>,
  options: MockYouTubeOptions
): Promise<void> {
  const data = params.request;
  if (
    typeof data !== 'object' ||
    data === null ||
    !('request' in data) ||
    typeof data.request !== 'string' ||
    !('url' in data) ||
    typeof data.url !== 'string'
  ) {
    throw new Error('network.beforeRequestSent contained malformed request data');
  }

  const request = data.request;
  const url = new URL(data.url);
  const response =
    url.hostname === 'www.youtube.com'
      ? mockYouTubeResponse(url, typeof params.navigation === 'string', options)
      : undefined;
  try {
    await connection.command(response ? 'network.provideResponse' : 'network.continueRequest', {
      request,
      ...response,
    });
  } catch (error: unknown) {
    // The request came from a blocked event, but Firefox can retire it before processing our reply.
    if (
      !(error instanceof FirefoxBidiProtocolError) ||
      error.code !== 'no such request' ||
      error.message !== `no such request: Blocked request with id ${request} not found`
    ) {
      throw error;
    }
  }
}

function consoleArgument(argument: unknown): unknown {
  if (typeof argument !== 'object' || argument === null || !('type' in argument)) return undefined;
  const value = 'value' in argument ? argument.value : undefined;
  switch (argument.type) {
    case 'array':
    case 'set': {
      if (!Array.isArray(value)) return undefined;
      const entries = value.map(consoleArgument);
      return argument.type === 'set' ? new Set(entries) : entries;
    }
    case 'map':
    case 'object': {
      if (!Array.isArray(value)) return undefined;
      const entries = value.map(
        ([key, entry]: [unknown, unknown]) =>
          [typeof key === 'string' ? key : consoleArgument(key), consoleArgument(entry)] as const
      );
      return argument.type === 'map' ? new Map(entries) : Object.fromEntries(entries);
    }
    case 'null':
      return null;
    case 'number':
      return Number(value);
    case 'bigint':
      return BigInt(value as string);
    case 'date':
      return new Date(value as string);
    case 'regexp': {
      const { pattern, flags } = value as { pattern: string; flags: string };
      return new RegExp(pattern, flags);
    }
    case 'promise':
      return {};
    case 'boolean':
    case 'string':
      return value;
    default:
      return undefined;
  }
}

const consoleGroups: ReadonlyMap<string, string> = new Map([
  ['group', 'startGroup'],
  ['groupCollapsed', 'startGroupCollapsed'],
  ['groupEnd', 'endGroup'],
]);

class FirefoxFixtureConnection extends FirefoxBidiConnection {
  async closeBrowser(): Promise<void> {
    try {
      if (this.connected) await this.command('browser.close');
    } finally {
      this.detachSocket();
      this.socket.close();
    }
  }
}

class FirefoxBidiSessionImpl implements FirefoxBidiSession {
  readonly pageErrors: string[] = [];
  readonly pageLogs: Array<{ args?: unknown; level: string; text: string }> = [];
  private closed = false;
  private extensionId: string | null = null;
  private readonly eventErrors: string[] = [];
  private intercepting = false;

  private readonly child: ChildProcess;
  private readonly childClosed: Promise<void>;
  private readonly connection: FirefoxFixtureConnection;
  private readonly profileDir: string;

  constructor(
    child: ChildProcess,
    childClosed: Promise<void>,
    connection: FirefoxFixtureConnection,
    profileDir: string
  ) {
    this.child = child;
    this.childClosed = childClosed;
    this.connection = connection;
    this.profileDir = profileDir;
  }

  async initialize(): Promise<void> {
    const created = await this.connection.command<{
      capabilities?: { browserName?: string; browserVersion?: string };
    }>('session.new', {
      capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: 'ignore' } } },
    });
    const capabilities = created?.capabilities;
    if (capabilities?.browserName?.toLowerCase() !== 'firefox' || !capabilities.browserVersion) {
      throw new Error('The Playwright Firefox binary did not report its Firefox identity');
    }

    const tree = await this.connection.command<{ contexts?: { context: string; url: string }[] }>(
      'browsingContext.getTree',
      { maxDepth: 0 }
    );
    const initial = tree.contexts?.find(({ url }) => url === 'about:blank');
    if (!initial?.context) throw new Error('Firefox did not expose the initial about:blank page');
    this.connection.context = initial.context;
    this.connection.on('log.entryAdded', this.handleLog);
    await this.connection.command('session.subscribe', {
      contexts: [initial.context],
      events: ['log.entryAdded'],
    });
    await this.connection.command('browsingContext.setViewport', {
      context: initial.context,
      viewport: { height: 800, width: 1280 },
    });
  }

  private readonly handleLog = (params: Record<string, unknown>): void => {
    if (this.closed) return;
    const log = readFirefoxLog(params);
    if (log.type === 'javascript') {
      this.pageErrors.push(log.text);
      return;
    }
    if (log.type !== 'console') return;

    const method = typeof params.method === 'string' ? params.method : log.level;
    const level = consoleGroups.get(method) ?? method;
    if (this.pageLogs.length >= 200) this.pageLogs.shift();
    let args: unknown;
    try {
      args = Array.isArray(params.args) ? params.args.map(consoleArgument) : [];
    } catch (error: unknown) {
      args = [`Firefox page log arguments unavailable: ${errorMessage(error)}`];
    }
    this.pageLogs.push({ args, level, text: log.text });
    if (level === 'error') this.pageErrors.push(log.text);
  };

  private assertHealthy(): void {
    const [eventError] = this.eventErrors;
    if (eventError) throw new Error(`Firefox BiDi event handler failed: ${eventError}`);
    if (this.closed || this.child.exitCode !== null || this.child.signalCode !== null) {
      throw new Error('Firefox BiDi session is closed');
    }
    this.connection.assertHealthy();
  }

  clearPageLogs(): void {
    this.pageLogs.length = 0;
  }

  async evaluateJson<T>(expression: string): Promise<T> {
    this.assertHealthy();
    try {
      const result = await this.connection.evaluateJson(expression);
      this.assertHealthy();
      return result as T;
    } catch (error: unknown) {
      if (error instanceof FirefoxBidiCommandTimeout) {
        throw new Error(`${error.method} timed out`, { cause: error });
      }
      throw error;
    }
  }

  async waitFor(
    expression: string,
    description: string,
    timeoutMs = COMMAND_TIMEOUT_MS
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: string | null = null;
    while (Date.now() < deadline) {
      this.assertHealthy();
      try {
        if (await this.evaluateJson<boolean>(expression)) return;
        lastError = null;
      } catch (error: unknown) {
        // Page-script exceptions can be transient while navigation initializes.
        // Transport failures and command timeouts must remain the primary error.
        if (
          this.closed ||
          this.child.exitCode !== null ||
          this.child.signalCode !== null ||
          /Target closed|Session closed|Connection closed|timed out|TimeoutError/i.test(
            errorMessage(error)
          )
        ) {
          throw error;
        }
        this.assertHealthy();
        lastError = errorMessage(error);
      }
      await delay(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
    }
    throw new Error(
      `Timed out waiting for ${description}${lastError ? `. Last evaluation error: ${lastError}` : ''}`
    );
  }

  async serveMockYouTube(options: MockYouTubeOptions): Promise<void> {
    this.assertHealthy();
    if (this.intercepting) throw new Error('Firefox request interception is already active');
    this.intercepting = true;
    const beforeRequest = async (params: Record<string, unknown>): Promise<void> => {
      if (params.isBlocked !== true || this.closed) return;
      try {
        await respondToFirefoxMockRequest(this.connection, params, options);
      } catch (error: unknown) {
        this.eventErrors.push(`Firefox request interception: ${errorMessage(error)}`);
      }
    };
    this.connection.on('network.beforeRequestSent', beforeRequest);
    const contexts = [this.connection.context];
    try {
      await this.connection.command('session.subscribe', {
        contexts,
        events: ['network.beforeRequestSent'],
      });
      const result = await this.connection.command<{ intercept?: string }>('network.addIntercept', {
        contexts,
        phases: ['beforeRequestSent'],
      });
      if (typeof result?.intercept !== 'string') {
        throw new Error('Firefox did not return the deterministic network intercept id');
      }
    } catch (error: unknown) {
      this.connection.off('network.beforeRequestSent', beforeRequest);
      this.intercepting = false;
      throw error;
    }
  }

  async installExtension(
    extensionPath = resolve(process.cwd(), 'dist-extension-firefox')
  ): Promise<string> {
    this.assertHealthy();
    const extensionId = await this.connection.installExtension(extensionPath);
    this.extensionId = extensionId;
    return extensionId;
  }

  async navigate(url: string): Promise<void> {
    this.assertHealthy();
    await this.connection.navigate(url);
    this.assertHealthy();
  }

  async reload(): Promise<void> {
    this.assertHealthy();
    await this.connection.reload();
    this.assertHealthy();
  }

  async captureScreenshot(): Promise<Buffer> {
    this.assertHealthy();
    return this.connection.captureScreenshot(5_000);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.connection.off('log.entryAdded', this.handleLog);
    await closeFirefoxResources(
      {
        uninstallExtension: (id) => this.connection.uninstallExtension(id),
        close: () => this.connection.closeBrowser(),
      },
      this.child,
      this.childClosed,
      this.profileDir,
      this.extensionId
    );
  }
}

export async function launchFirefoxBidi(): Promise<FirefoxBidiSession> {
  const profileDir = mkdtempSync(join(tmpdir(), 'yt-overlay-firefox-bidi-'));
  const child = spawn(
    firefox.executablePath(),
    [
      '--headless',
      '--no-remote',
      '--profile',
      profileDir,
      '--remote-debugging-port',
      '0',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  const childClosed = new Promise<void>((resolveClose) => {
    child.once('close', () => resolveClose());
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-16_384);
  });

  let session: FirefoxBidiSessionImpl | null = null;
  try {
    const endpoint = await waitForEndpoint(child, () => stderr);
    const socket = await connectFirefoxBidiSocket(endpoint, STARTUP_TIMEOUT_MS);
    const connection = new FirefoxFixtureConnection(socket, COMMAND_TIMEOUT_MS);
    session = new FirefoxBidiSessionImpl(child, childClosed, connection, profileDir);
    await session.initialize();
    return session;
  } catch (error: unknown) {
    try {
      if (session) await session.close();
      else await cleanupFirefoxProfile(child, childClosed, profileDir);
    } catch (cleanupError: unknown) {
      throw new AggregateError([error, cleanupError], 'Firefox launch and cleanup failed');
    }
    throw error;
  }
}
