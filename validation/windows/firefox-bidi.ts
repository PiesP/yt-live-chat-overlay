// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';

export type FirefoxLog = {
  level: string;
  text: string;
  type: string;
  timestamp?: number;
  source?: { realm: string; context?: string };
  scriptOrigin?: string;
};

function readLogSource(source: unknown): FirefoxLog['source'] {
  if (typeof source !== 'object' || source === null || !('realm' in source)) return undefined;
  if (typeof source.realm !== 'string' || !source.realm || source.realm.length > 128)
    return undefined;
  const context = 'context' in source ? source.context : undefined;
  return {
    realm: source.realm,
    ...(typeof context === 'string' && context && context.length <= 128 ? { context } : {}),
  };
}

function readScriptOrigin(stackTrace: unknown): string | undefined {
  if (typeof stackTrace !== 'object' || stackTrace === null || !('callFrames' in stackTrace))
    return undefined;
  const frame: unknown = Array.isArray(stackTrace.callFrames) ? stackTrace.callFrames[0] : null;
  if (typeof frame !== 'object' || frame === null || !('url' in frame)) return undefined;
  if (typeof frame.url !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(frame.url);
  } catch {
    return undefined;
  }
  return url.host && ['http:', 'https:', 'moz-extension:'].includes(url.protocol)
    ? `${url.protocol}//${url.host}`
    : undefined;
}

export function readFirefoxLog(params: Record<string, unknown>): FirefoxLog {
  const source = readLogSource(params.source);
  const scriptOrigin = readScriptOrigin(params.stackTrace);
  return {
    level: String(params.level ?? 'unknown'),
    text: String(params.text ?? ''),
    type: String(params.type ?? 'unknown'),
    ...(typeof params.timestamp === 'number' && Number.isFinite(params.timestamp)
      ? { timestamp: params.timestamp }
      : {}),
    ...(source ? { source } : {}),
    ...(scriptOrigin ? { scriptOrigin } : {}),
  };
}

type FirefoxProcess = {
  pid: number;
  parentPid: number;
  commandLine: string;
  executablePath: string;
  createdUtc: string;
  startTicks: string;
};

type FirefoxInspection = { processes: FirefoxProcess[]; listenerPids: number[] };
type FirefoxOwnership = {
  executablePath: string;
  profileDir: string;
  spawnedAt: number;
  childPid?: number | undefined;
  expectedProcesses?: FirefoxProcess[];
  browserPid?: number;
  snapshotFailed?: boolean;
};

type ProcessChild = {
  pid?: number | undefined;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  kill?: (signal?: NodeJS.Signals) => boolean;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

const STARTUP_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 5_000;
const GRACEFUL_EXIT_TIMEOUT_MS = 2_000;
const POLL_INTERVAL_MS = 75;
const PROFILE_PREFIX = '.firefox-install-profile-';
const PROFILE_REMOVE_MAX_RETRIES = 5;
const PROFILE_REMOVE_RETRY_DELAY_MS = 200;
const ENDPOINT_FILE = 'WebDriverBiDiServer.json';
const ENDPOINT_FILE_MAX_BYTES = 1024;
const WINDOWS_PROCESS_QUERY_TIMEOUT_MS = 5_000;
// Startup also waits for the separate Windows TCP ownership provider.
const WINDOWS_LISTENER_QUERY_TIMEOUT_MS = 12_000;
const execFileAsync = promisify(execFile);

export class FirefoxBidiCommandTimeout extends Error {
  readonly method: string;
  readonly id: number;
  readonly elapsedMs: number;

  constructor(method: string, id: number, elapsedMs: number) {
    super(`Firefox BiDi command timed out: ${method}`);
    this.name = 'FirefoxBidiCommandTimeout';
    this.method = method;
    this.id = id;
    this.elapsedMs = elapsedMs;
  }
}

export class WindowsFirefoxProcessQueryError extends Error {
  readonly query;

  constructor(error: unknown, elapsedMs: number, includeListener: boolean, timeoutMs: number) {
    super('Windows Firefox process ownership query failed');
    this.name = 'WindowsFirefoxProcessQueryError';
    const detail = (error instanceof Error ? error : {}) as {
      code?: unknown;
      signal?: unknown;
      killed?: unknown;
      stdout?: unknown;
      stderr?: unknown;
    };
    const stdout = typeof detail.stdout === 'string' ? detail.stdout : '';
    const stderr = typeof detail.stderr === 'string' ? detail.stderr : '';
    this.query = {
      scope: includeListener ? 'processes-and-listener' : 'processes',
      timeoutMs,
      elapsedMs: Math.round(elapsedMs),
      code:
        typeof detail.code === 'number' ||
        (typeof detail.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(detail.code))
          ? detail.code
          : null,
      signal:
        typeof detail.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(detail.signal)
          ? detail.signal
          : null,
      killed: typeof detail.killed === 'boolean' ? detail.killed : null,
      stdoutChars: stdout.length,
      stderrChars: stderr.length,
      powershellErrorId:
        /FullyQualifiedErrorId\s*:\s*([A-Za-z][A-Za-z0-9_.-]{0,95})(?=[,\s]|$)/.exec(stderr)?.[1] ??
        null,
    };
  }
}

export class FirefoxBidiProtocolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'FirefoxBidiProtocolError';
    this.code = code;
  }
}

export type FirefoxBidiTimeoutProbe = {
  socketState: 'connecting' | 'open' | 'closing' | 'closed' | 'unknown';
  childExitCode: number | null;
  childSignal: string | null;
  commands: {
    method: 'session.status' | 'browsingContext.getTree';
    outcome: 'response' | 'protocol-error' | 'timeout' | 'error';
    elapsedMs: number;
    errorCategory?: 'socket-closed' | 'event-handler' | 'send-failed' | 'other';
  }[];
  unresponsive: boolean;
};

function errorMessage(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function delay(ms: number) {
  return new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms));
}

function waitForProcessExit(child: ProcessChild, timeoutMs: number) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  if (!child.once || !child.removeListener)
    throw new Error('Firefox launcher event hooks unavailable');
  return new Promise<boolean>((resolveExit) => {
    const timeout = setTimeout(() => {
      child.removeListener?.('exit', onExit);
      resolveExit(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timeout);
      resolveExit(true);
    };
    child.once?.('exit', onExit);
  });
}

function assertOwnedProfile(root: string, profileDir: string) {
  const resolvedRoot = resolve(root);
  const resolvedProfile = resolve(profileDir);
  if (
    dirname(resolvedProfile) !== resolvedRoot ||
    !basename(resolvedProfile).startsWith(PROFILE_PREFIX)
  ) {
    throw new Error('Refusing to remove a Firefox profile outside the task root');
  }
}

export async function removeOwnedProfile(root: string, profileDir: string, rmProfile = rm) {
  assertOwnedProfile(root, profileDir);
  await rmProfile(profileDir, {
    force: true,
    maxRetries: PROFILE_REMOVE_MAX_RETRIES,
    recursive: true,
    retryDelay: PROFILE_REMOVE_RETRY_DELAY_MS,
  });
}

function windowsPowerShellPath() {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  if (!win32.isAbsolute(systemRoot)) {
    throw new Error('Windows did not expose an absolute SystemRoot directory');
  }
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function selectWindowsEndpointOwnerPids(records: unknown, host: string, port: number) {
  if (
    (host !== '127.0.0.1' && host !== '::1') ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    !Array.isArray(records)
  ) {
    throw new Error('Invalid Windows Firefox endpoint inspection');
  }
  const owners: number[] = [];
  for (const value of records) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('Invalid Windows TCP endpoint record');
    }
    const row = value as Record<string, unknown>;
    if (
      typeof row.localAddress !== 'string' ||
      typeof row.remoteAddress !== 'string' ||
      typeof row.localPort !== 'number' ||
      !Number.isSafeInteger(row.localPort) ||
      row.localPort < 1 ||
      row.localPort > 65_535 ||
      typeof row.remotePort !== 'number' ||
      !Number.isSafeInteger(row.remotePort) ||
      row.remotePort < 0 ||
      row.remotePort > 65_535 ||
      typeof row.pid !== 'number' ||
      !Number.isSafeInteger(row.pid) ||
      row.pid <= 0
    ) {
      throw new Error('Invalid Windows TCP endpoint record');
    }
    if (
      row.localAddress === host &&
      row.localPort === port &&
      row.remotePort === 0 &&
      row.remoteAddress === (host === '127.0.0.1' ? '0.0.0.0' : '::')
    ) {
      owners.push(row.pid);
    }
  }
  return owners;
}

async function inspectWindowsFirefox(
  port = 0,
  host = '127.0.0.1',
  timeoutMs = WINDOWS_PROCESS_QUERY_TIMEOUT_MS
): Promise<FirefoxInspection> {
  const script = `$ErrorActionPreference = 'Stop'
$processes = @(Get-CimInstance Win32_Process -Filter "Name = 'firefox.exe'" | ForEach-Object {
  $handle = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
  if ($null -eq $handle) { return }
  try {
    $cimTicks = $_.CreationDate.ToUniversalTime().Ticks
    $handleTicks = $handle.StartTime.ToUniversalTime().Ticks
    if ([Math]::Abs($cimTicks - $handleTicks) -gt [TimeSpan]::TicksPerMillisecond) { return }
    [pscustomobject]@{
      pid = [int]$_.ProcessId
      parentPid = [int]$_.ParentProcessId
      commandLine = [string]$_.CommandLine
      executablePath = [string]$_.ExecutablePath
      createdUtc = $_.CreationDate.ToUniversalTime().ToString('o')
      startTicks = [string]$handleTicks
    }
  } catch {
    return
  }
})
$connections = @()
if (${port} -gt 0) {
  $connections = @(Get-NetTCPConnection -LocalPort ${port} -ErrorAction SilentlyContinue | ForEach-Object {
    [pscustomobject]@{
      localAddress = $_.LocalAddress
      localPort = $_.LocalPort
      remoteAddress = $_.RemoteAddress
      remotePort = $_.RemotePort
      pid = $_.OwningProcess
    }
  })
}
ConvertTo-Json -Compress -Depth 3 -InputObject ([pscustomobject]@{ processes = $processes; connections = $connections })`;
  const includeListener = port > 0;
  const started = performance.now();
  const { stdout } = await execFileAsync(
    windowsPowerShellPath(),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: timeoutMs, maxBuffer: 65_536, windowsHide: true }
  ).catch((error: unknown) => {
    throw new WindowsFirefoxProcessQueryError(
      error,
      performance.now() - started,
      includeListener,
      timeoutMs
    );
  });
  const result: unknown = JSON.parse(stdout);
  if (!result || typeof result !== 'object') {
    throw new Error('Firefox process inspection returned invalid data');
  }
  const inspection = result as { processes?: FirefoxProcess[]; connections?: unknown };
  if (!Array.isArray(inspection.processes) || !Array.isArray(inspection.connections)) {
    throw new Error('Firefox process inspection returned invalid data');
  }
  // Some Windows providers report a live listener's state as zero. Keep endpoint/PID
  // ownership checks; the WebSocket and BiDi handshakes establish service readiness.
  return {
    processes: inspection.processes,
    listenerPids:
      port > 0 ? selectWindowsEndpointOwnerPids(inspection.connections, host, port) : [],
  };
}

function ownsProfileCommand(commandLine: unknown, profileDir: string) {
  if (typeof commandLine !== 'string') return false;
  const argument = /(?:^|\s)-{1,2}profile\s+(?:"([^"]+)"|(\S+))/iu.exec(commandLine);
  const actual = argument?.[1] ?? argument?.[2];
  return (
    typeof actual === 'string' &&
    win32.normalize(actual).toLowerCase() === win32.normalize(profileDir).toLowerCase()
  );
}

export function selectOwnedFirefoxProcesses(
  processes: FirefoxProcess[],
  { childPid, executablePath, expectedProcesses, profileDir, spawnedAt }: FirefoxOwnership
) {
  if (
    !Array.isArray(processes) ||
    !Number.isSafeInteger(childPid) ||
    childPid === undefined ||
    childPid <= 0
  )
    return [];
  const expectedByPid = new Map((expectedProcesses ?? []).map((entry) => [entry.pid, entry]));
  const candidates = processes.filter(
    (entry) =>
      Number.isSafeInteger(entry?.pid) &&
      entry.pid > 0 &&
      Number.isSafeInteger(entry?.parentPid) &&
      typeof entry?.executablePath === 'string' &&
      win32.normalize(entry.executablePath).toLowerCase() ===
        win32.normalize(executablePath).toLowerCase() &&
      Number.isFinite(Date.parse(entry.createdUtc)) &&
      Date.parse(entry.createdUtc) >= spawnedAt - 1000 &&
      typeof entry.startTicks === 'string' &&
      /^\d+$/u.test(entry.startTicks) &&
      (!expectedByPid.has(entry.pid) ||
        (expectedByPid.get(entry.pid)?.createdUtc === entry.createdUtc &&
          expectedByPid.get(entry.pid)?.startTicks === entry.startTicks))
  );
  const byPid = new Map(candidates.map((entry) => [entry.pid, entry]));
  const selected = new Map<number, FirefoxProcess>();
  for (const entry of candidates) {
    if (expectedByPid.has(entry.pid)) {
      selected.set(entry.pid, entry);
      continue;
    }
    if (entry.pid === childPid) {
      if (ownsProfileCommand(entry.commandLine, profileDir)) selected.set(entry.pid, entry);
      continue;
    }
    if (!ownsProfileCommand(entry.commandLine, profileDir)) continue;
    const lineage = [entry];
    const seen: Set<number> = new Set();
    seen.add(entry.pid);
    let parentPid = entry.parentPid;
    while (parentPid !== childPid && !seen.has(parentPid)) {
      seen.add(parentPid);
      const parent = byPid.get(parentPid);
      if (!parent) break;
      lineage.push(parent);
      parentPid = parent.parentPid;
    }
    if (parentPid !== childPid) continue;
    for (const ancestor of lineage) selected.set(ancestor.pid, ancestor);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of candidates) {
      if (selected.has(entry.pid) || !selected.has(entry.parentPid)) continue;
      selected.set(entry.pid, entry);
      changed = true;
    }
  }
  return [...selected.values()];
}

export function parseFirefoxProfileEndpoint(data: unknown) {
  if (typeof data !== 'string' || Buffer.byteLength(data) > ENDPOINT_FILE_MAX_BYTES) {
    throw new Error('Firefox BiDi endpoint metadata is oversized or invalid');
  }
  const parsed = JSON.parse(data);
  if (parsed?.ws_host !== '127.0.0.1' && parsed?.ws_host !== '::1') {
    throw new Error('Firefox BiDi endpoint is not loopback');
  }
  if (!Number.isSafeInteger(parsed.ws_port) || parsed.ws_port < 1 || parsed.ws_port > 65_535) {
    throw new Error('Firefox BiDi endpoint port is invalid');
  }
  return { host: parsed.ws_host, port: parsed.ws_port };
}

export async function readOwnedFirefoxEndpoint(profileDir: string, spawnedAt: number) {
  const path = join(profileDir, ENDPOINT_FILE);
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(
      path,
      constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
    );
  } catch (error) {
    if (isNodeError(error) && error.code === 'ELOOP') {
      throw new Error('Firefox BiDi endpoint metadata is not a fresh ordinary file');
    }
    if (isNodeError(error) && error.code === 'ENOENT') {
      try {
        await lstat(path);
      } catch (pathError) {
        if (isNodeError(pathError) && pathError.code === 'ENOENT') return null;
        throw pathError;
      }
      throw new Error('Firefox BiDi endpoint metadata path is not readable');
    }
    throw error;
  }
  try {
    const opened = await file.stat();
    const pathStat = await lstat(path);
    if (
      !opened.isFile() ||
      !pathStat.isFile() ||
      pathStat.isSymbolicLink() ||
      opened.dev !== pathStat.dev ||
      opened.ino !== pathStat.ino ||
      opened.size !== pathStat.size ||
      opened.mtimeMs !== pathStat.mtimeMs ||
      opened.size > ENDPOINT_FILE_MAX_BYTES ||
      opened.mtimeMs < spawnedAt - 1000
    ) {
      throw new Error('Firefox BiDi endpoint metadata is not a fresh ordinary file');
    }
    if (opened.size === 0) return null;
    const buffer = Buffer.alloc(ENDPOINT_FILE_MAX_BYTES + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const after = await file.stat();
    if (
      bytesRead !== opened.size ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs
    )
      throw new Error('Firefox BiDi endpoint metadata changed during read');
    return parseFirefoxProfileEndpoint(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally {
    await file.close();
  }
}

export function selectOwnedFirefoxListener(
  inspected: FirefoxInspection,
  ownership: FirefoxOwnership,
  port: number
) {
  const owned = selectOwnedFirefoxProcesses(inspected.processes, ownership);
  const listeners = [
    ...new Set(inspected.listenerPids.filter((pid) => Number.isSafeInteger(pid) && pid > 0)),
  ];
  const owner = owned.find((entry) => listeners.includes(entry.pid));
  if (!owner || listeners.length !== 1 || listeners[0] !== owner.pid) {
    throw new Error(`Firefox BiDi port ${port} has no verified task-owned listener`);
  }
  return owner;
}

async function rememberOwnedWindowsFirefox(child: ProcessChild, ownership: FirefoxOwnership) {
  const processes = (await inspectWindowsFirefox()).processes;
  const owned = selectOwnedFirefoxProcesses(processes, { ...ownership, childPid: child.pid });
  if (
    processes.some(
      (entry) =>
        ownsProfileCommand(entry.commandLine, ownership.profileDir) &&
        !owned.some((candidate) => candidate.pid === entry.pid)
    )
  ) {
    throw new Error('Unverified Firefox process uses the task profile');
  }
  ownership.expectedProcesses = [
    ...(ownership.expectedProcesses ?? []),
    ...owned.filter(
      (entry) => !ownership.expectedProcesses?.some((expected) => expected.pid === entry.pid)
    ),
  ];
}

async function stopVerifiedWindowsFirefox(entry: FirefoxProcess, ownership: FirefoxOwnership) {
  const script = `$ErrorActionPreference = 'Stop'
$item = Get-CimInstance Win32_Process -Filter 'ProcessId = ${entry.pid}'
if ($null -eq $item) { return }
$process = Get-Process -Id ${entry.pid} -ErrorAction SilentlyContinue
if ($null -eq $process) { return }
if ($item.ExecutablePath -ine '${ownership.executablePath.replaceAll("'", "''")}' -or
    $item.CreationDate.ToUniversalTime().ToString('o') -ne '${entry.createdUtc}' -or
    [int]$item.ParentProcessId -ne ${entry.parentPid} -or
    [string]($process.StartTime.ToUniversalTime().Ticks) -ne '${entry.startTicks}') {
  throw 'Firefox process identity changed before cleanup'
}
$process.Kill()
if (-not $process.WaitForExit(${CLOSE_TIMEOUT_MS})) { throw 'Firefox process did not exit' }`;
  await execFileAsync(
    windowsPowerShellPath(),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      timeout: CLOSE_TIMEOUT_MS + WINDOWS_PROCESS_QUERY_TIMEOUT_MS,
      maxBuffer: 4096,
      windowsHide: true,
    }
  );
}

export async function terminateOwnedProcessTree(
  child: ProcessChild,
  ownership: FirefoxOwnership,
  {
    platform = process.platform,
    inspect = inspectWindowsFirefox,
    stop = stopVerifiedWindowsFirefox,
  }: {
    platform?: NodeJS.Platform;
    inspect?: (port?: number) => Promise<{ processes: FirefoxProcess[] }>;
    stop?: typeof stopVerifiedWindowsFirefox;
  } = {}
) {
  if (platform === 'win32') {
    if (
      !ownership ||
      typeof child.pid !== 'number' ||
      !Number.isSafeInteger(child.pid) ||
      child.pid <= 0
    ) {
      throw new Error('Task-owned Firefox process identity is unavailable');
    }
    if (ownership.snapshotFailed) {
      throw new Error('Firefox process ownership snapshot failed before session shutdown');
    }
    const bound = { ...ownership, childPid: child.pid };
    const first = (await inspect()).processes;
    const processes = selectOwnedFirefoxProcesses(first, bound);
    if (
      first.some(
        (entry) =>
          ownsProfileCommand(entry.commandLine, ownership.profileDir) &&
          !processes.some((owned) => owned.pid === entry.pid)
      )
    ) {
      throw new Error('Unverified Firefox process uses the task profile');
    }
    bound.expectedProcesses = [
      ...(ownership.expectedProcesses ?? []),
      ...processes.filter(
        (entry) => !ownership.expectedProcesses?.some((expected) => expected.pid === entry.pid)
      ),
    ];
    const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
    const depth = (entry: FirefoxProcess) => {
      let count = 0;
      let parentPid = entry.parentPid;
      const seen = new Set([entry.pid]);
      while (byPid.has(parentPid) && !seen.has(parentPid)) {
        seen.add(parentPid);
        parentPid = byPid.get(parentPid)?.parentPid ?? parentPid;
        count++;
      }
      return count;
    };
    for (const entry of processes.sort((a, b) => depth(b) - depth(a))) await stop(entry, bound);
    const last = (await inspect()).processes;
    const remaining = selectOwnedFirefoxProcesses(last, bound);
    if (
      last.some(
        (entry) =>
          ownsProfileCommand(entry.commandLine, ownership.profileDir) &&
          !remaining.some((owned) => owned.pid === entry.pid)
      )
    ) {
      throw new Error('Unverified Firefox process uses the task profile');
    }
    const remembered = new Map(bound.expectedProcesses.map((entry) => [entry.pid, entry]));
    const liveByPid = new Map(last.map((entry) => [entry.pid, entry]));
    const remainingPids = new Set(remaining.map((entry) => entry.pid));
    const unverifiedDescendant = last.some((entry) => {
      if (
        remainingPids.has(entry.pid) ||
        typeof entry.executablePath !== 'string' ||
        win32.normalize(entry.executablePath).toLowerCase() !==
          win32.normalize(ownership.executablePath).toLowerCase() ||
        (Number.isFinite(Date.parse(entry.createdUtc)) &&
          Date.parse(entry.createdUtc) < ownership.spawnedAt - 1000)
      ) {
        return false;
      }
      let parentPid = entry.parentPid;
      const seen = new Set([entry.pid]);
      while (Number.isSafeInteger(parentPid) && !seen.has(parentPid)) {
        if (remembered.has(parentPid)) return true;
        seen.add(parentPid);
        const parent = liveByPid.get(parentPid);
        if (!parent) break;
        parentPid = parent.parentPid;
      }
      return false;
    });
    if (unverifiedDescendant) {
      throw new Error('Unverified Firefox descendant remains after task-owned cleanup');
    }
    if (remaining.length > 0) throw new Error('Task-owned Firefox browser remains alive');
    if (
      child.exitCode === null &&
      child.signalCode === null &&
      !(await waitForProcessExit(child, GRACEFUL_EXIT_TIMEOUT_MS))
    ) {
      child.kill?.('SIGTERM');
      if (!(await waitForProcessExit(child, CLOSE_TIMEOUT_MS))) {
        throw new Error('Task-owned Firefox launcher did not terminate');
      }
    }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (await waitForProcessExit(child, GRACEFUL_EXIT_TIMEOUT_MS)) return;
  child.kill?.('SIGTERM');
  if (!(await waitForProcessExit(child, CLOSE_TIMEOUT_MS))) {
    child.kill?.('SIGKILL');
    if (!(await waitForProcessExit(child, CLOSE_TIMEOUT_MS))) {
      throw new Error('Task-owned Firefox process did not terminate');
    }
  }
}

/** Run every cleanup phase and remove the profile only after process termination. */
export async function cleanupFirefoxResources(
  {
    child,
    detachSocket = () => {},
    ownership,
    profileDir,
    root,
    socket,
  }: {
    child: ProcessChild;
    detachSocket?: () => void;
    ownership?: FirefoxOwnership;
    profileDir: string;
    root: string;
    socket: Pick<WebSocket, 'close'> | null;
  },
  {
    removeProfile = removeOwnedProfile,
    terminateProcessTree = terminateOwnedProcessTree,
  }: {
    removeProfile?: (root: string, profileDir: string) => Promise<void>;
    terminateProcessTree?: (child: ProcessChild, ownership: FirefoxOwnership) => Promise<void>;
  } = {}
) {
  const errors: Error[] = [];
  try {
    detachSocket();
  } catch (error) {
    errors.push(new Error(`Failed to detach Firefox BiDi listeners: ${errorMessage(error)}`));
  }
  if (socket) {
    try {
      socket.close();
    } catch (error) {
      errors.push(new Error(`Failed to close the Firefox BiDi socket: ${errorMessage(error)}`));
    }
  }
  let processTerminated = false;
  try {
    await terminateProcessTree(child, ownership as FirefoxOwnership);
    processTerminated = true;
  } catch (error) {
    errors.push(
      new Error(`Failed to terminate the task-owned Firefox tree: ${errorMessage(error)}`)
    );
  }
  if (processTerminated) {
    try {
      await removeProfile(root, profileDir);
    } catch (error) {
      errors.push(
        new Error(`Failed to remove the task-owned Firefox profile: ${errorMessage(error)}`)
      );
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'Firefox resource cleanup failed');
}

export function combineFirefoxCloseFailures(shutdownError: unknown, cleanupError: unknown) {
  if (shutdownError && cleanupError) {
    return new AggregateError(
      [shutdownError, cleanupError],
      'Firefox session shutdown and cleanup failed'
    );
  }
  return shutdownError ?? cleanupError;
}

export function buildFirefoxLaunchArguments({
  profileDir,
  headless = false,
  browserConsole = false,
  platform = process.platform,
}: {
  profileDir: string;
  headless?: boolean;
  browserConsole?: boolean;
  platform?: NodeJS.Platform;
}) {
  if (typeof profileDir !== 'string' || profileDir.length === 0) {
    throw new TypeError('profileDir must be a non-empty string');
  }
  return [
    ...(headless ? ['--headless'] : []),
    ...(browserConsole ? ['-jsconsole'] : []),
    ...(platform === 'win32' ? ['--wait-for-browser'] : []),
    '--new-instance',
    '--no-remote',
    '--profile',
    profileDir,
    '--remote-debugging-port',
    '0',
    'about:blank',
  ];
}

export function buildFirefoxLaunchEnvironment(environment: NodeJS.ProcessEnv = process.env) {
  // Firefox 159 removed the CLI switch; the child-scoped environment also supports ESR 140.
  return { ...environment, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' };
}

export function extensionInstallParameters(extensionPath: string) {
  return {
    extensionData: { type: 'path', path: extensionPath },
    'moz:permanent': false,
  };
}

export function extensionUninstallParameters(extensionId: string) {
  return { extension: extensionId };
}

function waitForEndpoint(child: ChildProcess, readOutput: () => string) {
  return new Promise<string>((resolveEndpoint, rejectEndpoint) => {
    const streams = [child.stdout, child.stderr].filter(
      (stream): stream is NonNullable<typeof stream> => stream !== null
    );
    if (streams.length === 0) {
      rejectEndpoint(new Error('Firefox output streams are unavailable'));
      return;
    }

    const timeout = setTimeout(() => {
      cleanup();
      rejectEndpoint(new Error('Timed out waiting for the Firefox BiDi endpoint'));
    }, STARTUP_TIMEOUT_MS);

    const cleanup = () => {
      clearTimeout(timeout);
      for (const stream of streams) stream.removeListener('data', onData);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
    };
    const onData = () => {
      const match = /WebDriver BiDi listening on (ws:\/\/(?:127\.0\.0\.1|\[::1\]):\d+)/u.exec(
        readOutput()
      );
      if (!match?.[1]) return;
      cleanup();
      resolveEndpoint(`${match[1]}/session`);
    };
    const onError = (error: Error) => {
      cleanup();
      rejectEndpoint(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      rejectEndpoint(
        new Error(
          `Firefox exited before publishing its BiDi endpoint (code=${String(code)}, signal=${String(signal)})`
        )
      );
    };

    for (const stream of streams) stream.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
    onData();
  });
}

export async function waitForWindowsEndpoint(
  child: ProcessChild,
  ownership: FirefoxOwnership,
  {
    inspect = inspectWindowsFirefox,
    readEndpoint = readOwnedFirefoxEndpoint,
  }: {
    inspect?: typeof inspectWindowsFirefox;
    readEndpoint?: typeof readOwnedFirefoxEndpoint;
  } = {}
) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  const startupState = {
    metadataReads: 0,
    metadataObserved: false,
    metadataPort: null as number | null,
    listenerChecks: 0,
    emptyListeners: 0,
    firefoxProcesses: 0,
    listenerPids: [] as number[],
  };
  let spawnError = null;
  let lastMetadataError = null;
  const onError = (error: unknown) => {
    spawnError = error instanceof Error ? error : new Error(String(error));
  };
  child.on?.('error', onError);
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      let metadata: Awaited<ReturnType<typeof readEndpoint>> | undefined;
      try {
        startupState.metadataReads++;
        metadata = await readEndpoint(ownership.profileDir, ownership.spawnedAt);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        lastMetadataError = error;
      }
      if (metadata) {
        startupState.metadataObserved = true;
        startupState.metadataPort = metadata.port;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        startupState.listenerChecks++;
        const inspected = await inspect(
          metadata.port,
          metadata.host,
          Math.min(WINDOWS_LISTENER_QUERY_TIMEOUT_MS, remainingMs)
        );
        startupState.firefoxProcesses = inspected.processes.length;
        startupState.listenerPids = inspected.listenerPids.slice(0, 8);
        if (Date.now() >= deadline) break;
        let owner: FirefoxProcess;
        try {
          owner = selectOwnedFirefoxListener(
            inspected,
            { ...ownership, childPid: child.pid },
            metadata.port
          );
        } catch (error) {
          if (inspected.listenerPids.length > 0) throw error;
          startupState.emptyListeners++;
          await delay(POLL_INTERVAL_MS);
          continue;
        }
        ownership.expectedProcesses = selectOwnedFirefoxProcesses(inspected.processes, {
          ...ownership,
          childPid: child.pid,
        });
        ownership.browserPid = owner.pid;
        return `ws://${metadata.host === '::1' ? '[::1]' : metadata.host}:${metadata.port}/session`;
      }
      await delay(POLL_INTERVAL_MS);
    }
    const reason = lastMetadataError
      ? 'Timed out waiting for complete Firefox BiDi endpoint metadata'
      : 'Timed out waiting for a verified task-owned Firefox BiDi endpoint';
    throw new Error(
      `${reason}; startup state: ${JSON.stringify({
        ...startupState,
        launcherExitCode: child.exitCode ?? null,
        launcherSignal: child.signalCode ?? null,
      })}`
    );
  } finally {
    child.removeListener?.('error', onError);
  }
}

export function connectFirefoxBidiSocket(endpoint: string, timeoutMs = STARTUP_TIMEOUT_MS) {
  return new Promise<WebSocket>((resolveSocket, rejectSocket) => {
    const socket = new WebSocket(endpoint);
    const timeout = setTimeout(() => {
      cleanup();
      socket.close();
      rejectSocket(new Error('Timed out connecting to the Firefox BiDi endpoint'));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timeout);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onError);
    };
    const onOpen = () => {
      cleanup();
      resolveSocket(socket);
    };
    const onError = () => {
      cleanup();
      rejectSocket(new Error('Failed to connect to the Firefox BiDi endpoint'));
    };
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
  });
}

// Shared protocol transport. Browser launch, profile ownership and log policy stay with each caller.
export class FirefoxBidiConnection {
  context = 'pending';
  protected closed = false;
  protected readonly socket: WebSocket;
  readonly #commandTimeoutMs: number;
  #commandId = 0;
  #eventErrors: string[] = [];
  #eventListeners = new Map<
    string,
    Set<(params: Record<string, unknown>) => void | Promise<void>>
  >();
  #pendingCommands = new Map<
    number,
    {
      reject: (error: Error) => void;
      resolve: (value: unknown) => void;
      timeout: NodeJS.Timeout;
    }
  >();

  constructor(socket: WebSocket, commandTimeoutMs = COMMAND_TIMEOUT_MS) {
    this.socket = socket;
    this.#commandTimeoutMs = commandTimeoutMs;
    socket.addEventListener('message', this.#handleMessage);
    socket.addEventListener('close', this.#handleClose);
  }

  get connected() {
    return !this.closed && this.socket.readyState === WebSocket.OPEN;
  }

  protected detachSocket() {
    this.closed = true;
    this.#handleClose();
    this.socket.removeEventListener('message', this.#handleMessage);
    this.socket.removeEventListener('close', this.#handleClose);
  }

  #handleMessage = (event: MessageEvent) => {
    if (typeof event.data !== 'string') return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(event.data);
    } catch (error) {
      this.#eventErrors.push(`Invalid BiDi JSON: ${errorMessage(error)}`);
      return;
    }

    if (typeof message.id === 'number') {
      const pending = this.#pendingCommands.get(message.id);
      if (!pending) return;
      this.#pendingCommands.delete(message.id);
      clearTimeout(pending.timeout);
      if (message.type === 'error') {
        pending.reject(
          new FirefoxBidiProtocolError(
            String(message.error ?? 'BiDi error'),
            String(message.message ?? '')
          )
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method !== 'string') return;
    const listeners = this.#eventListeners.get(message.method);
    if (!listeners) return;
    const params =
      typeof message.params === 'object' && message.params !== null
        ? (message.params as Record<string, unknown>)
        : {};
    for (const listener of listeners) {
      void Promise.resolve()
        .then(() => listener(params))
        .catch((error) => {
          this.#eventErrors.push(`${message.method}: ${errorMessage(error)}`);
        });
    }
  };

  #handleClose = () => {
    const error = new Error('Firefox BiDi socket closed');
    if (!this.closed) this.#eventErrors.push(error.message);
    for (const pending of this.#pendingCommands.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.#pendingCommands.clear();
  };

  on(method: string, listener: (params: Record<string, unknown>) => void | Promise<void>) {
    const listeners = this.#eventListeners.get(method) ?? new Set<typeof listener>();
    listeners.add(listener);
    this.#eventListeners.set(method, listeners);
  }

  off(method: string, listener: (params: Record<string, unknown>) => void | Promise<void>) {
    const listeners = this.#eventListeners.get(method);
    listeners?.delete(listener);
    if (listeners?.size === 0) this.#eventListeners.delete(method);
  }

  assertHealthy() {
    const [eventError] = this.#eventErrors;
    if (eventError) throw new Error(`Firefox BiDi event handler failed: ${eventError}`);
  }

  command<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.#commandTimeoutMs
  ): Promise<T> {
    try {
      this.assertHealthy();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)));
    }
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Cannot send ${method}: Firefox BiDi session is closed`));
    }

    const id = ++this.#commandId;
    const started = performance.now();
    return new Promise<T>((resolveCommand, rejectCommand) => {
      const timeout = setTimeout(() => {
        this.#pendingCommands.delete(id);
        rejectCommand(
          new FirefoxBidiCommandTimeout(method, id, Math.round(performance.now() - started))
        );
      }, timeoutMs);
      this.#pendingCommands.set(id, {
        reject: rejectCommand,
        resolve: (value) => resolveCommand(value as T),
        timeout,
      });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timeout);
        this.#pendingCommands.delete(id);
        rejectCommand(new Error(`Failed to send ${method}: ${errorMessage(error)}`));
      }
    });
  }

  async evaluateJson(expression: string, timeoutMs?: number): Promise<unknown> {
    const response = await this.command<{
      type?: string;
      exceptionDetails?: { text?: string };
      result?: { type?: string; value?: string };
    }>(
      'script.evaluate',
      {
        awaitPromise: true,
        expression: `Promise.resolve(${expression}).then((value) => JSON.stringify(value))`,
        target: { context: this.context },
      },
      timeoutMs
    );
    if (response.type === 'exception') {
      throw new Error(
        `Firefox page evaluation failed: ${response.exceptionDetails?.text ?? 'unknown exception'}`
      );
    }
    const remote = response.result;
    if (!remote) throw new Error('Firefox page evaluation omitted its result');
    if (remote.type !== 'string' || typeof remote.value !== 'string') {
      throw new Error(`Firefox page evaluation returned ${remote.type}, expected a JSON string`);
    }
    return JSON.parse(remote.value);
  }

  async installExtension(extensionPath: string) {
    const result = await this.command<{ extension?: string }>(
      'webExtension.install',
      extensionInstallParameters(extensionPath)
    );
    if (typeof result?.extension !== 'string') {
      throw new Error('Firefox did not return the installed extension id');
    }
    return result.extension;
  }

  async uninstallExtension(extensionId: string) {
    await this.command('webExtension.uninstall', extensionUninstallParameters(extensionId));
  }

  async navigate(
    url: string,
    {
      wait = 'complete',
      timeoutMs = this.#commandTimeoutMs,
    }: { wait?: string; timeoutMs?: number } = {}
  ) {
    await this.command(
      'browsingContext.navigate',
      {
        context: this.context,
        url,
        wait,
      },
      timeoutMs
    );
  }

  async reload() {
    await this.command('browsingContext.reload', {
      context: this.context,
      wait: 'complete',
    });
  }

  async captureScreenshot(timeoutMs = 10_000) {
    const result = await this.command<{ data: string }>(
      'browsingContext.captureScreenshot',
      { context: this.context, origin: 'viewport' },
      timeoutMs
    );
    return Buffer.from(result.data, 'base64');
  }
}

export class FirefoxBidiSession extends FirefoxBidiConnection {
  pageErrors: FirefoxLog[] = [];
  pageLogs: FirefoxLog[] = [];
  observedLogs: FirefoxLog[] = [];
  omittedLogCount = 0;
  browserName = 'Firefox';
  browserVersion = 'unknown';
  platformName = 'unknown';
  #child: ChildProcess;
  #unresponsive = false;
  #timeoutProbe: Promise<FirefoxBidiTimeoutProbe> | null = null;
  #logSubscribed = false;
  #profileDir: string;
  #ownership: FirefoxOwnership;
  #root: string;

  constructor({
    child,
    socket,
    root,
    profileDir,
    ownership,
  }: {
    child: ChildProcess;
    socket: WebSocket;
    root: string;
    profileDir: string;
    ownership: FirefoxOwnership;
  }) {
    super(socket);
    this.#child = child;
    this.#root = root;
    this.#profileDir = profileDir;
    this.#ownership = ownership;
  }

  clearPageLogs() {
    this.pageLogs.length = 0;
  }

  probeAfterTimeout(): Promise<FirefoxBidiTimeoutProbe> {
    if (this.#timeoutProbe) return this.#timeoutProbe;
    this.#timeoutProbe = (async () => {
      const socketState =
        this.socket.readyState === WebSocket.CONNECTING
          ? 'connecting'
          : this.socket.readyState === WebSocket.OPEN
            ? 'open'
            : this.socket.readyState === WebSocket.CLOSING
              ? 'closing'
              : this.socket.readyState === WebSocket.CLOSED
                ? 'closed'
                : 'unknown';
      const commands: FirefoxBidiTimeoutProbe['commands'] = [];
      for (const method of ['session.status', 'browsingContext.getTree'] as const) {
        const started = performance.now();
        let outcome: FirefoxBidiTimeoutProbe['commands'][number]['outcome'] = 'response';
        let errorCategory: FirefoxBidiTimeoutProbe['commands'][number]['errorCategory'];
        try {
          await this.command(
            method,
            method === 'browsingContext.getTree' ? { maxDepth: 0 } : {},
            2_000
          );
        } catch (error) {
          if (error instanceof FirefoxBidiProtocolError) outcome = 'protocol-error';
          else if (error instanceof FirefoxBidiCommandTimeout) outcome = 'timeout';
          else {
            outcome = 'error';
            const message = errorMessage(error);
            errorCategory = /socket.*closed|session is closed/iu.test(message)
              ? 'socket-closed'
              : /event handler failed/iu.test(message)
                ? 'event-handler'
                : /failed to send/iu.test(message)
                  ? 'send-failed'
                  : 'other';
          }
        }
        commands.push({
          method,
          outcome,
          elapsedMs: Math.round(performance.now() - started),
          ...(errorCategory ? { errorCategory } : {}),
        });
      }
      const unresponsive = commands.every(
        ({ outcome }) => outcome !== 'response' && outcome !== 'protocol-error'
      );
      this.#unresponsive = unresponsive;
      return {
        socketState,
        childExitCode: this.#child.exitCode,
        childSignal: this.#child.signalCode,
        commands,
        unresponsive,
      };
    })();
    return this.#timeoutProbe;
  }

  abandonAfterAdmissionTimeout() {
    this.#unresponsive = true;
  }

  async waitFor(expression: string, description: string, timeoutMs = COMMAND_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      this.assertHealthy();
      try {
        if (await this.evaluateJson(expression)) return;
        lastError = null;
      } catch (error) {
        if (error instanceof FirefoxBidiCommandTimeout) throw error;
        lastError = errorMessage(error);
      }
      await delay(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
    }
    throw new Error(
      `Timed out waiting for ${description}${lastError ? `. Last evaluation error: ${lastError}` : ''}`
    );
  }

  async subscribeLogs() {
    if (this.#logSubscribed) return;
    this.on('log.entryAdded', (params) => {
      // The retained total bounds each phase too; overflow is a qualification failure.
      const entry = readFirefoxLog(params);
      if (this.pageLogs.length < 2000) this.pageLogs.push(entry);
      if (this.observedLogs.length < 2000) this.observedLogs.push(entry);
      else this.omittedLogCount++;
      if (entry.level === 'error') this.pageErrors.push(entry);
    });
    await this.command('session.subscribe', { events: ['log.entryAdded'] });
    this.#logSubscribed = true;
  }

  async startMockYouTube({
    chatResponseJson,
    nonWatchHtml,
    watchHtml,
  }: {
    chatResponseJson: string;
    nonWatchHtml: string;
    watchHtml: string;
  }) {
    const beforeRequest = async (params: Record<string, unknown>) => {
      if (params.isBlocked !== true) return;
      const request = params.request;
      if (typeof request !== 'object' || request === null) {
        throw new Error('network.beforeRequestSent omitted request data');
      }
      const requestData = request as Record<string, unknown>;
      const requestId = requestData.request;
      const requestUrl = requestData.url;
      if (typeof requestId !== 'string' || typeof requestUrl !== 'string') {
        throw new Error('network.beforeRequestSent contained malformed request data');
      }
      const url = new URL(requestUrl);
      if (url.hostname !== 'www.youtube.com') {
        throw new Error('The deterministic fixture intercepted an unexpected host');
      }
      if (typeof params.navigation !== 'string') {
        if (url.pathname.startsWith('/youtubei/v1/live_chat/')) {
          await this.command('network.provideResponse', {
            body: { type: 'string', value: chatResponseJson },
            headers: [
              {
                name: 'content-type',
                value: { type: 'string', value: 'application/json; charset=utf-8' },
              },
            ],
            request: requestId,
            statusCode: 200,
          });
          return;
        }
        await this.command('network.provideResponse', {
          request: requestId,
          statusCode: 204,
        });
        return;
      }
      const isWatchPage = url.pathname === '/watch' || url.pathname.startsWith('/live/');
      await this.command('network.provideResponse', {
        body: { type: 'string', value: isWatchPage ? watchHtml : nonWatchHtml },
        headers: [
          {
            name: 'content-type',
            value: { type: 'string', value: 'text/html; charset=utf-8' },
          },
        ],
        request: requestId,
        statusCode: 200,
      });
    };

    await this.subscribeLogs();
    this.on('network.beforeRequestSent', beforeRequest);
    await this.command('session.subscribe', { events: ['network.beforeRequestSent'] });
    const result = await this.command<{ intercept?: string }>('network.addIntercept', {
      phases: ['beforeRequestSent'],
      urlPatterns: [{ type: 'pattern', protocol: 'https', hostname: 'www.youtube.com' }],
    });
    if (typeof result?.intercept !== 'string') {
      this.off('network.beforeRequestSent', beforeRequest);
      throw new Error('Firefox did not return the deterministic network intercept id');
    }
    let stopped = false;
    return async () => {
      if (stopped) return;
      stopped = true;
      this.off('network.beforeRequestSent', beforeRequest);
      await this.command('network.removeIntercept', { intercept: result.intercept });
    };
  }

  async close() {
    if (this.closed) return;
    let shutdownError: unknown;
    let cleanupError: unknown;
    try {
      if (process.platform === 'win32') {
        try {
          await rememberOwnedWindowsFirefox(this.#child, this.#ownership);
        } catch (error) {
          this.#ownership.snapshotFailed = true;
          throw error;
        }
      }
      if (!this.#unresponsive && this.socket.readyState === WebSocket.OPEN) {
        await Promise.race([
          this.command('session.end', {}, CLOSE_TIMEOUT_MS).catch(() => undefined),
          delay(CLOSE_TIMEOUT_MS),
        ]);
      }
    } catch (error) {
      shutdownError = error;
    } finally {
      try {
        await cleanupFirefoxResources({
          child: this.#child,
          detachSocket: () => this.detachSocket(),
          profileDir: this.#profileDir,
          ownership: this.#ownership,
          root: this.#root,
          socket: this.socket,
        });
      } catch (error) {
        cleanupError = error;
      }
    }
    const failure = combineFirefoxCloseFailures(shutdownError, cleanupError);
    if (failure) throw failure;
  }
}

export async function launchFirefoxBidi({
  root,
  executablePath,
  headless = false,
  browserConsole = false,
}: {
  root: string;
  executablePath: string;
  headless?: boolean;
  browserConsole?: boolean;
}) {
  if (typeof root !== 'string' || root.length === 0) {
    throw new TypeError('root must be a non-empty string');
  }
  if (typeof executablePath !== 'string' || !isAbsolute(executablePath)) {
    throw new TypeError('executablePath must be an absolute path');
  }
  const executable = await stat(executablePath);
  if (!executable.isFile()) throw new Error('executablePath must identify the Firefox executable');

  const taskRoot = resolve(root);
  await mkdir(taskRoot, { recursive: true });
  const profileDir = await mkdtemp(join(taskRoot, PROFILE_PREFIX));
  assertOwnedProfile(taskRoot, profileDir);
  const ownership: FirefoxOwnership = { executablePath, profileDir, spawnedAt: Date.now() };
  const child = spawn(
    executablePath,
    buildFirefoxLaunchArguments({ profileDir, headless, browserConsole }),
    {
      env: buildFirefoxLaunchEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: headless,
    }
  );
  let output = '';
  const captureOutput = (chunk: Buffer) => {
    output = `${output}${chunk.toString('utf8')}`.slice(-32_768);
  };
  child.stdout?.on('data', captureOutput);
  child.stderr?.on('data', captureOutput);

  let session: FirefoxBidiSession | null = null;
  try {
    const endpoint =
      process.platform === 'win32'
        ? await waitForWindowsEndpoint(child, ownership)
        : await waitForEndpoint(child, () => output);
    const socket = await connectFirefoxBidiSocket(endpoint);
    session = new FirefoxBidiSession({ child, socket, root: taskRoot, profileDir, ownership });
    const created = await session.command<{
      capabilities?: { browserName?: string; browserVersion?: string; platformName?: string };
    }>('session.new', { capabilities: {} });
    const capabilities = created?.capabilities ?? {};
    session.browserName = String(capabilities.browserName ?? 'Firefox');
    session.browserVersion = String(capabilities.browserVersion ?? 'unknown');
    session.platformName = String(capabilities.platformName ?? 'unknown');

    const tree = await session.command<{ contexts?: { url?: string; context?: string }[] }>(
      'browsingContext.getTree',
      { maxDepth: 0 }
    );
    const contexts = Array.isArray(tree?.contexts) ? tree.contexts : [];
    const initialContext =
      contexts.find((entry) => entry?.url === 'about:blank') ?? contexts.find(Boolean);
    if (typeof initialContext?.context !== 'string') {
      throw new Error('Firefox did not expose an initial browsing context');
    }
    session.context = initialContext.context;
    await session.command('browsingContext.setViewport', {
      context: session.context,
      viewport: { height: 800, width: 1280 },
    });
    return session;
  } catch (error) {
    const startupFailure = output.trim()
      ? new Error(
          `${errorMessage(error)}\nFirefox startup output:\n${output.trim().slice(-8192)}`,
          {
            cause: error,
          }
        )
      : error;
    try {
      if (session) {
        await session.close();
      } else {
        await cleanupFirefoxResources({
          child,
          ownership,
          profileDir,
          root: taskRoot,
          socket: null,
        });
      }
    } catch (cleanupFailure) {
      throw new AggregateError(
        [startupFailure, cleanupFailure],
        'Firefox startup and cleanup failed'
      );
    }
    throw startupFailure;
  }
}
