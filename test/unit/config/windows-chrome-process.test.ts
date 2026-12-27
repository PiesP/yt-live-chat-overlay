// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';

import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import * as chromeProcessModule from '../../../validation/windows/chrome-process.ts';

const {
  UnsettledChromeTerminationError,
  captureOwnedChromeProcess,
  isOwnedChromeProcess,
  terminateOwnedChromeProcess,
} = chromeProcessModule;

vi.mock('node:child_process', { spy: true });

const profile = 'C:\\Users\\Test User\\AppData\\Local\\Temp\\run\\chrome-install-owned';
const record = {
  CommandLine: `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=${profile}" --flag`,
  CreationDate: '639244663020000000',
  ExecutablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ProcessId: 456,
};

describe('owned Chrome process identity', () => {
  beforeEach(() => {
    vi.mocked(execFile).mockReset();
  });

  it('captures the exact CDP process, creation time, executable, and profile argument', async () => {
    const identity = await captureOwnedChromeProcess(456, profile, {
      queryProcess: vi.fn().mockResolvedValue(record),
    });

    expect(identity).toEqual({
      commandLine: record.CommandLine,
      creationDate: record.CreationDate,
      executablePath: record.ExecutablePath,
      processId: 456,
      profile: profile.toLowerCase(),
    });
    expect(isOwnedChromeProcess(record, identity)).toBe(true);
    expect(
      isOwnedChromeProcess(
        {
          ...record,
          CommandLine: `${record.ExecutablePath} --user-data-dir="${profile}"`,
        },
        identity
      )
    ).toBe(false);
  });

  it('rejects another executable, creation identity, or user-data directory', async () => {
    for (const changed of [
      { ...record, ExecutablePath: 'C:\\Windows\\System32\\notepad.exe' },
      { ...record, CreationDate: '' },
      { ...record, CommandLine: `${record.ExecutablePath} --user-data-dir=C:\\other` },
      { ...record, CommandLine: `${record.CommandLine} --user-data-dir=C:\\second` },
    ]) {
      await expect(
        captureOwnedChromeProcess(456, profile, {
          queryProcess: vi.fn().mockResolvedValue(changed),
        })
      ).rejects.toThrow(/expected Chrome profile/u);
    }
  });

  it('rechecks the full identity immediately before terminating only its exact PID', async () => {
    const identity = await captureOwnedChromeProcess(456, profile, {
      queryProcess: vi.fn().mockResolvedValue(record),
    });
    const queryProcess = vi.fn().mockResolvedValueOnce(record).mockResolvedValueOnce(null);
    const terminateTree = vi.fn().mockResolvedValue(undefined);

    await expect(
      terminateOwnedChromeProcess(identity, {
        delay: vi.fn().mockResolvedValue(undefined),
        queryProcess,
        terminateTree,
      })
    ).resolves.toEqual({ alreadyExited: false });
    expect(terminateTree).toHaveBeenCalledOnce();
    expect(terminateTree).toHaveBeenCalledWith(identity);
  });

  it('does not kill an absent or PID-reused process', async () => {
    const identity = await captureOwnedChromeProcess(456, profile, {
      queryProcess: vi.fn().mockResolvedValue(record),
    });
    const terminateTree = vi.fn();
    await expect(
      terminateOwnedChromeProcess(identity, {
        queryProcess: vi.fn().mockResolvedValue(null),
        terminateTree,
      })
    ).resolves.toEqual({ alreadyExited: true });
    await expect(
      terminateOwnedChromeProcess(identity, {
        queryProcess: vi.fn().mockResolvedValue({ ...record, CreationDate: '639244663030000000' }),
        terminateTree,
      })
    ).rejects.toThrow(/identity changed/u);
    expect(terminateTree).not.toHaveBeenCalled();
  });

  it('requires an error-free CIM query before treating null as process absence', async () => {
    const identity = await captureOwnedChromeProcess(456, profile, {
      queryProcess: vi.fn().mockResolvedValue(record),
    });
    const terminateTree = vi.fn();
    vi.mocked(execFile).mockImplementationOnce((_exe, _args, _options, callback) => {
      callback?.(null, 'null\n', 'Get-CimInstance : Access denied');
      return {} as ReturnType<typeof execFile>;
    });

    await expect(terminateOwnedChromeProcess(identity, { terminateTree })).rejects.toThrow();
    expect(vi.mocked(execFile).mock.lastCall?.[1]).toContainEqual(
      expect.stringContaining('-ErrorAction Stop')
    );
    expect(terminateTree).not.toHaveBeenCalled();
  });

  it('holds the process handle during the final ownership check and tree termination', async () => {
    const identity = await captureOwnedChromeProcess(456, profile, {
      queryProcess: vi.fn().mockResolvedValue(record),
    });
    vi.mocked(execFile).mockImplementationOnce((_exe, _args, _options, callback) => {
      callback?.(null, 'taskkill settled\n', '');
      return {} as ReturnType<typeof execFile>;
    });

    await expect(
      terminateOwnedChromeProcess(identity, {
        queryProcess: vi.fn().mockResolvedValueOnce(record).mockResolvedValueOnce(null),
      })
    ).resolves.toEqual({ alreadyExited: false });
    expect(execFile).toHaveBeenCalledOnce();
    expect(vi.mocked(execFile).mock.lastCall?.[1]?.at(-1)).toMatch(
      /\$process\.Handle[\s\S]*Get-CimInstance[\s\S]*\$clock\.ElapsedMilliseconds[\s\S]*'\/PID','456','\/T','\/F'[\s\S]*\$killer\.Kill\(\)[\s\S]*\$settled = \$killer\.WaitForExit\([\s\S]*\$process\.Dispose\(\)[\s\S]*if \(\$settled\) \{ 'taskkill settled' \}/u
    );
  });

  it.each([
    null,
    Object.assign(new Error('PowerShell timed out'), { cmd: 'powershell.exe', killed: true }),
  ])(
    'preserves an unsettled taskkill hold even if a later query could report absence (%o)',
    async (error) => {
      const identity = await captureOwnedChromeProcess(456, profile, {
        queryProcess: vi.fn().mockResolvedValue(record),
      });
      const queryProcess = vi.fn().mockResolvedValueOnce(record).mockResolvedValueOnce(null);
      vi.mocked(execFile).mockImplementationOnce((_exe, _args, _options, callback) => {
        callback?.(error, '', '');
        return {} as ReturnType<typeof execFile>;
      });

      await expect(terminateOwnedChromeProcess(identity, { queryProcess })).rejects.toBeInstanceOf(
        UnsettledChromeTerminationError
      );
      expect(queryProcess).toHaveBeenCalledOnce();
    }
  );

  it('propagates a rejected CIM query after taskkill', async () => {
    const identity = await captureOwnedChromeProcess(456, profile, {
      queryProcess: vi.fn().mockResolvedValue(record),
    });
    const denied = Object.assign(new Error('CIM query access denied'), { code: 'EPERM' });

    await expect(
      terminateOwnedChromeProcess(identity, {
        queryProcess: vi.fn().mockResolvedValueOnce(record).mockRejectedValueOnce(denied),
        terminateTree: vi.fn().mockResolvedValue(undefined),
      })
    ).rejects.toBe(denied);
  });

  it('keeps polling while the same process still exists with inaccessible fields', async () => {
    const identity = await captureOwnedChromeProcess(456, profile, {
      queryProcess: vi.fn().mockResolvedValue(record),
    });
    const queryProcess = vi
      .fn()
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce({ ...record, ExecutablePath: null, CommandLine: null })
      .mockResolvedValueOnce(null);

    await expect(
      terminateOwnedChromeProcess(identity, {
        queryProcess,
        terminateTree: vi.fn().mockResolvedValue(undefined),
        delay: vi.fn().mockResolvedValue(undefined),
      })
    ).resolves.toEqual({ alreadyExited: false });
    expect(queryProcess).toHaveBeenCalledTimes(3);
  });

  it.each([
    { ...record, ExecutablePath: null, CommandLine: null },
    { ...record, CreationDate: null },
    { ...record, CreationDate: 'unknown' },
    { ...record, ProcessId: record.ProcessId + 1 },
    { ...record, CommandLine: `${record.CommandLine} --new` },
  ])('rejects when post-termination observations do not prove exit (%o)', async (unconfirmed) => {
    const identity = await captureOwnedChromeProcess(456, profile, {
      queryProcess: vi.fn().mockResolvedValue(record),
    });
    await expect(
      terminateOwnedChromeProcess(identity, {
        queryProcess: vi.fn().mockResolvedValueOnce(record).mockResolvedValue(unconfirmed),
        terminateTree: vi.fn().mockResolvedValue(undefined),
        delay: vi.fn().mockResolvedValue(undefined),
      })
    ).rejects.toThrow();
  });

  it('accepts an independently confirmed exit when taskkill races with Chrome closing', async () => {
    const identity = await captureOwnedChromeProcess(456, profile, {
      queryProcess: vi.fn().mockResolvedValue(record),
    });
    const terminateTree = vi.fn().mockRejectedValue(new Error('taskkill failed'));
    await expect(
      terminateOwnedChromeProcess(identity, {
        queryProcess: vi
          .fn()
          .mockResolvedValueOnce(record)
          .mockResolvedValueOnce({ ...record, CreationDate: '639244663030000000' }),
        terminateTree,
      })
    ).resolves.toEqual({ alreadyExited: false });
    expect(terminateTree).toHaveBeenCalledOnce();
  });

  it('reports a terminal failure while the same owned process remains', async () => {
    const identity = await captureOwnedChromeProcess(456, profile, {
      queryProcess: vi.fn().mockResolvedValue(record),
    });
    const terminateTree = vi.fn().mockRejectedValue(new Error('taskkill failed'));
    await expect(
      terminateOwnedChromeProcess(identity, {
        delay: vi.fn().mockResolvedValue(undefined),
        queryProcess: vi.fn().mockResolvedValue(record),
        terminateTree,
      })
    ).rejects.toThrow('taskkill failed');
    expect(terminateTree).toHaveBeenCalledWith(identity);
  });
});
