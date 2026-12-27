// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { captureOwnedChromeProcess, terminateOwnedChromeProcess } from './chrome-process.ts';

test(
  'the Windows taskkill guard rejects stale identity and closes a disposable owned process',
  { skip: process.platform !== 'win32', timeout: 25_000 },
  async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'yt-chrome-process-test-'));
    const executablePath = join(profile, 'chrome.exe');
    const fixture: { child?: ReturnType<typeof spawn> } = {};
    t.after(async () => {
      const { child } = fixture;
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          await Promise.all([
            once(child, 'exit', { signal: AbortSignal.timeout(4_000) }),
            Promise.resolve().then(() => child.kill()),
          ]);
        } catch (error) {
          throw new Error(
            `Windows fixture process ${child.pid} did not settle; retained ${profile}`,
            {
              cause: error,
            }
          );
        }
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    });

    await copyFile(process.execPath, executablePath);
    const child = spawn(
      executablePath,
      ['-e', 'setTimeout(() => {}, 20_000)', '--', `--user-data-dir=${profile}`],
      { stdio: 'ignore', windowsHide: true }
    );
    fixture.child = child;
    await once(child, 'spawn');
    assert(child.pid);
    const identity = await captureOwnedChromeProcess(child.pid, profile);
    const staleIdentity = { ...identity, commandLine: `${identity.commandLine} --old-command` };
    await assert.rejects(
      terminateOwnedChromeProcess(staleIdentity, {
        queryProcess: async () => ({
          ProcessId: staleIdentity.processId,
          CreationDate: staleIdentity.creationDate,
          ExecutablePath: staleIdentity.executablePath,
          CommandLine: staleIdentity.commandLine,
        }),
        delay: async () => {},
      }),
      (error: unknown) =>
        error instanceof Error &&
        /^Chrome process identity changed; refusing taskkill\r?$/mu.test(error.message)
    );
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.deepEqual(await terminateOwnedChromeProcess(identity), { alreadyExited: false });
  }
);
