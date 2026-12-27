// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

const COMMAND_TIMEOUT_MS = 3_000;
const POLL_MS = 100;
const TASKKILL_EXIT_TIMEOUT_MS = 1_000;
const POWERSHELL_STARTUP_ALLOWANCE_MS = 2_000;
const TASKKILL_SETTLED = 'taskkill settled';
// Use the same lossless creation time for port inspection, capture, and termination.
export const CIM_CHROME_PROCESS_FIELDS = [
  'ProcessId',
  "@{Name='CreationDate';Expression={if($null -ne $_.CreationDate){[string]$_.CreationDate.ToUniversalTime().Ticks}}}",
  'ExecutablePath',
  'CommandLine',
].join(',');

interface WindowsProcessRecord {
  ProcessId: unknown;
  CreationDate: unknown;
  ExecutablePath: unknown;
  CommandLine: unknown;
}

interface VerifiedWindowsProcessRecord {
  ProcessId: number;
  CreationDate: string;
  ExecutablePath: string;
  CommandLine: string;
}

export interface ChromeProcessIdentity {
  processId: number;
  creationDate: string;
  executablePath: string;
  commandLine: string;
  profile: string;
}

export interface ChromeProcessExit {
  alreadyExited: boolean;
}

export class UnsettledChromeTerminationError extends Error {
  constructor(cause: unknown) {
    super('Could not confirm that Windows taskkill settled', { cause });
    this.name = 'UnsettledChromeTerminationError';
  }
}

type QueryProcess = (processId: number, timeoutMs?: number) => Promise<WindowsProcessRecord | null>;

function executable(name: string): string {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  if (!win32.isAbsolute(systemRoot)) throw new Error('Windows SystemRoot must be absolute');
  return win32.join(systemRoot, 'System32', name);
}

function validatePid(processId: unknown): asserts processId is number {
  if (typeof processId !== 'number' || !Number.isSafeInteger(processId) || processId <= 0) {
    throw new Error('Browser process id must be a positive safe integer');
  }
}

function normalizeProfile(profile: unknown): string {
  if (typeof profile !== 'string' || !win32.isAbsolute(profile) || /["\r\n]/u.test(profile)) {
    throw new Error('Owned Chrome profile must be a safe absolute Windows path');
  }
  return win32
    .normalize(profile)
    .replace(/[\\/]+$/u, '')
    .toLowerCase();
}

function commandProfile(commandLine: unknown): string | null {
  if (typeof commandLine !== 'string') return null;
  const matches = [
    ...commandLine.matchAll(
      /(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir="([^"]+)"|--user-data-dir=([^\s"]+))(?=\s|$)/giu
    ),
  ];
  if (matches.length !== 1) return null;
  return matches[0]?.[1] ?? matches[0]?.[2] ?? matches[0]?.[3] ?? null;
}

export function isOwnedChromeProcess(
  record: WindowsProcessRecord | null,
  identity: {
    processId: number;
    creationDate: unknown;
    executablePath: unknown;
    commandLine: unknown;
    profile: string;
  }
): record is VerifiedWindowsProcessRecord {
  if (
    !record ||
    typeof record !== 'object' ||
    !identity ||
    typeof identity.executablePath !== 'string' ||
    typeof identity.profile !== 'string'
  )
    return false;
  const executablePath = record.ExecutablePath;
  const name =
    typeof executablePath === 'string' ? win32.basename(executablePath).toLowerCase() : '';
  const profile = commandProfile(record.CommandLine);
  let normalizedCommandProfile: string | null;
  try {
    normalizedCommandProfile = profile === null ? null : normalizeProfile(profile);
  } catch {
    return false;
  }
  return (
    record.ProcessId === identity.processId &&
    typeof record.CreationDate === 'string' &&
    record.CreationDate.length > 0 &&
    record.CreationDate === identity.creationDate &&
    record.CommandLine === identity.commandLine &&
    typeof executablePath === 'string' &&
    win32.isAbsolute(executablePath) &&
    executablePath.toLowerCase() === identity.executablePath.toLowerCase() &&
    (name === 'chrome.exe' || name === 'msedge.exe') &&
    normalizedCommandProfile === identity.profile
  );
}

function cimProcessLookup(processId: number): string {
  validatePid(processId);
  return `Get-CimInstance Win32_Process -Filter 'ProcessId = ${processId}' -ErrorAction Stop`;
}

function runPowerShell(
  script: string,
  timeoutMs: number,
  { requireTaskkillSettlement = false } = {}
): Promise<string> {
  return new Promise<string>((resolveCommand, rejectCommand) => {
    execFile(
      executable('WindowsPowerShell\\v1.0\\powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', maxBuffer: 65_536, timeout: timeoutMs, windowsHide: true },
      (error, stdout, stderr) => {
        if (
          requireTaskkillSettlement &&
          stdout.trim().split(/\r?\n/u).at(-1) !== TASKKILL_SETTLED
        ) {
          rejectCommand(new UnsettledChromeTerminationError(error));
        } else if (error) rejectCommand(error);
        else if (stderr.trim()) rejectCommand(new Error('Windows process command wrote to stderr'));
        else resolveCommand(stdout);
      }
    );
  });
}

async function queryWindowsProcess(
  processId: number,
  timeoutMs = COMMAND_TIMEOUT_MS
): Promise<WindowsProcessRecord | null> {
  const stdout = await runPowerShell(
    `$ErrorActionPreference='Stop'
$p=${cimProcessLookup(processId)}
if ($null -eq $p) { 'null' }
else { $p | Select-Object ${CIM_CHROME_PROCESS_FIELDS} | ConvertTo-Json -Compress }`,
    timeoutMs
  );
  const parsed: unknown = JSON.parse(stdout.trim().replace(/^\uFEFF/u, ''));
  if (parsed === null) return null;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid Windows process query response');
  }
  return {
    ProcessId: 'ProcessId' in parsed ? parsed.ProcessId : undefined,
    CreationDate: 'CreationDate' in parsed ? parsed.CreationDate : undefined,
    ExecutablePath: 'ExecutablePath' in parsed ? parsed.ExecutablePath : undefined,
    CommandLine: 'CommandLine' in parsed ? parsed.CommandLine : undefined,
  };
}

async function taskkillTree(identity: ChromeProcessIdentity): Promise<void> {
  const { processId, creationDate, executablePath, commandLine } = identity;
  const expected = Buffer.from(
    JSON.stringify({
      creationDate,
      executablePath,
      commandLine,
      taskkill: executable('taskkill.exe'),
    })
  ).toString('base64');
  // Keeping the process handle open prevents PID reuse between the CIM check and taskkill.
  const script = `$ErrorActionPreference='Stop'
$clock = [Diagnostics.Stopwatch]::StartNew()
$process = $null
$killer = $null
$settled = $true
try {
  $expected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${expected}')) | ConvertFrom-Json
  $process = [Diagnostics.Process]::GetProcessById(${processId})
  $null = $process.Handle
  $p = ${cimProcessLookup(processId)} -OperationTimeoutSec 2
  if ($null -eq $p) { return }
  $current = $p | Select-Object ${CIM_CHROME_PROCESS_FIELDS}
  if ($current.ProcessId -ne ${processId} -or $current.CreationDate -cne $expected.creationDate -or
      $current.ExecutablePath -ine $expected.executablePath -or $current.CommandLine -cne $expected.commandLine) {
    throw 'Chrome process identity changed; refusing taskkill'
  }
  if ($clock.ElapsedMilliseconds -ge ${COMMAND_TIMEOUT_MS}) {
    throw 'Timed out verifying the owned Chrome process before taskkill'
  }
  $settled = $false
  $killer = Start-Process -FilePath $expected.taskkill -ArgumentList '/PID','${processId}','/T','/F' -NoNewWindow -PassThru
  $settled = $killer.WaitForExit(${COMMAND_TIMEOUT_MS})
  if (-not $settled) {
    try { $killer.Kill() }
    finally { $settled = $killer.WaitForExit(${TASKKILL_EXIT_TIMEOUT_MS}) }
    throw 'Timed out terminating the owned Chrome process tree'
  }
  if ($killer.ExitCode -ne 0) { throw "taskkill failed for owned Chrome process ${processId} ($($killer.ExitCode))" }
} finally {
  if ($null -ne $killer) { $killer.Dispose() }
  if ($null -ne $process) { $process.Dispose() }
  if ($settled) { '${TASKKILL_SETTLED}' }
}`;
  await runPowerShell(
    script,
    2 * COMMAND_TIMEOUT_MS + TASKKILL_EXIT_TIMEOUT_MS + POWERSHELL_STARTUP_ALLOWANCE_MS,
    { requireTaskkillSettlement: true }
  );
}

export async function captureOwnedChromeProcess(
  processId: number,
  profile: string,
  { queryProcess = queryWindowsProcess }: { queryProcess?: QueryProcess } = {}
): Promise<ChromeProcessIdentity> {
  validatePid(processId);
  const normalizedProfile = normalizeProfile(profile);
  const record = await queryProcess(processId);
  const candidate = {
    processId,
    commandLine: record?.CommandLine,
    creationDate: record?.CreationDate,
    executablePath: record?.ExecutablePath,
    profile: normalizedProfile,
  };
  if (!isOwnedChromeProcess(record, candidate)) {
    throw new Error('CDP browser process does not own the expected Chrome profile');
  }
  return {
    processId,
    commandLine: record.CommandLine,
    creationDate: record.CreationDate,
    executablePath: record.ExecutablePath,
    profile: normalizedProfile,
  };
}

export async function terminateOwnedChromeProcess(
  identity: ChromeProcessIdentity | null,
  {
    delay = (ms: number) => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms)),
    queryProcess = queryWindowsProcess,
    terminateTree = taskkillTree,
  }: {
    delay?: (ms: number) => Promise<void>;
    queryProcess?: QueryProcess;
    terminateTree?: (identity: ChromeProcessIdentity) => Promise<void>;
  } = {}
): Promise<ChromeProcessExit> {
  validatePid(identity?.processId);
  if (!identity) throw new Error('Browser process identity is required');
  const current = await queryProcess(identity.processId);
  if (current === null) return { alreadyExited: true };
  if (!isOwnedChromeProcess(current, identity)) {
    throw new Error('Chrome process identity changed; refusing taskkill');
  }
  let terminationError: unknown;
  try {
    await terminateTree(identity);
  } catch (error) {
    if (error instanceof UnsettledChromeTerminationError) throw error;
    terminationError = error;
  }
  const deadline = Date.now() + COMMAND_TIMEOUT_MS;
  for (let attempt = 0; attempt < COMMAND_TIMEOUT_MS / POLL_MS; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const remaining = await queryProcess(identity.processId, remainingMs);
    // Executable and command-line access may fail while the same process is still present.
    if (
      remaining === null ||
      (remaining.ProcessId === identity.processId &&
        typeof remaining.CreationDate === 'string' &&
        /^[1-9][0-9]{0,18}$/u.test(remaining.CreationDate) &&
        remaining.CreationDate !== identity.creationDate)
    ) {
      return { alreadyExited: false };
    }
    await delay(POLL_MS);
  }
  throw terminationError ?? new Error('Owned Chrome process tree did not terminate');
}
