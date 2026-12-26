// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { BrowserContext, CDPSession, Page } from '@playwright/test';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  beginExtensionRuntimeScriptCapture,
  boundedFile,
  extensionUpgradeTransition,
  extensionInventory,
  readExtensionStoredFontSize,
  readExtensionUpgradeInput,
  validateExtensionUpgradeInput,
  verifyExtensionZip,
} from '../../../validation/windows/release-upgrade/extension.ts';

const INPUT = 'validation/windows/release-upgrade/extension-input.json';
const PUBLIC = 'validation/windows/release-upgrade/public-v0.45.7-chrome';
const SAME_VERSION_PUBLIC = 'validation/windows/release-upgrade/public-v0.45.8-chrome';
const extensionModule = new globalThis.URL(
  '../../../validation/windows/release-upgrade/extension.ts',
  import.meta.url
).href;
const execFileAsync = promisify(execFile);
const URL =
  'https://github.com/PiesP/yt-live-chat-overlay/releases/download/v0.45.7/yt-live-chat-overlay-chrome.zip';
const SAME_VERSION_URL =
  'https://github.com/PiesP/yt-live-chat-overlay/releases/download/v0.45.8/yt-live-chat-overlay-chrome.zip';
const FILES = [
  'background.js',
  'content-script.js',
  'icons/icon128.png',
  'icons/icon16.png',
  'icons/icon48.png',
  'manifest.json',
  'page-script.js',
  'workers/renderer.js',
] as const;
const NOTICES = ['LICENSE', 'THIRD_PARTY_NOTICES.txt'] as const;
const roots: string[] = [];
const EXTENSION_ID = 'a'.repeat(32);

function sha(bytes: string | Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function runtimeCaptureFixture(
  sources: Record<string, string>,
  { failDisable = false }: { failDisable?: boolean } = {}
) {
  const session = new EventEmitter() as EventEmitter & {
    send: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
  };
  session.send = vi.fn(async (method: string, parameters?: { scriptId?: string }) => {
    if (method === 'Debugger.disable' && failDisable) throw new Error('disable failed');
    if (method === 'Debugger.getScriptSource')
      return { scriptSource: sources[parameters?.scriptId ?? ''] };
    return {};
  });
  session.detach = vi.fn(async () => {});
  const context = {
    newCDPSession: vi.fn(async () => session as unknown as CDPSession),
  } as unknown as Pick<BrowserContext, 'newCDPSession'>;
  const parsed = (name: string, scriptId: string) => {
    session.emit('Debugger.scriptParsed', {
      url: `chrome-extension://${EXTENSION_ID}/${name}`,
      scriptId,
    });
  };
  return { session, context, parsed };
}

/** Small store-only ZIP with the same fixed file and directory layout as the public asset. */
function archive(files: Record<string, Buffer>, replacement?: { name: string; bytes: Buffer }) {
  const names = ['icons/', 'workers/', ...FILES];
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const file = replacement?.name === name ? replacement.bytes : (files[name] ?? Buffer.alloc(0));
    const bytes = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(file.length, 18);
    header.writeUInt32LE(file.length, 22);
    header.writeUInt16LE(bytes.length, 26);
    local.push(header, bytes, file);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt32LE(file.length, 20);
    directory.writeUInt32LE(file.length, 24);
    directory.writeUInt16LE(bytes.length, 28);
    directory.writeUInt32LE((name.endsWith('/') ? 0x4000 : 0x8000) * 65536, 38);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, bytes);
    offset += header.length + bytes.length + file.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBytes, end]);
}

async function makeFixture(
  previousVersion: '0.45.7' | '0.45.8' | '0.45.9' | '0.46.0' = '0.45.7',
  candidateVersion: '0.45.8' | '0.45.9' | '0.46.0' | '0.47.0' = '0.45.8'
) {
  const root = await mkdtemp(join(tmpdir(), 'yt-extension-upgrade-'));
  roots.push(root);
  const publicPath = `validation/windows/release-upgrade/public-v${previousVersion}-chrome`;
  const publicUrl = `https://github.com/PiesP/yt-live-chat-overlay/releases/download/v${previousVersion}/yt-live-chat-overlay-chrome.zip`;
  const baseline = join(root, publicPath, 'unpacked');
  const candidate = join(root, 'dist-extension');
  for (const directory of [baseline, candidate]) {
    await mkdir(join(directory, 'icons'), { recursive: true });
    await mkdir(join(directory, 'workers'), { recursive: true });
  }
  const files: Record<string, Buffer> = {};
  for (const name of FILES) {
    const previous =
      name === 'manifest.json'
        ? JSON.stringify({
            manifest_version: 3,
            name: 'YouTube Live Chat Overlay',
            version: previousVersion,
          })
        : `public-${name}`;
    const next =
      name === 'manifest.json'
        ? JSON.stringify({
            manifest_version: 3,
            name: 'YouTube Live Chat Overlay',
            version: candidateVersion,
          })
        : `candidate-${name}`;
    files[name] = Buffer.from(previous);
    await writeFile(join(baseline, name), previous);
    await writeFile(join(candidate, name), next);
  }
  if (candidateVersion === '0.47.0') {
    for (const name of NOTICES) await writeFile(join(candidate, name), `candidate-${name}`);
  }
  const zip = archive(files);
  const baselineInventory = await extensionInventory(baseline, previousVersion);
  const candidateInventory = await extensionInventory(candidate, candidateVersion);
  const input = {
    schemaVersion: 1,
    previousVersion,
    candidateVersion,
    publicAssetUrl: publicUrl,
    publicArchive: { path: `${publicPath}/artifact.zip`, sha256: sha(zip) },
    previousExtension: {
      path: `${publicPath}/unpacked`,
      inventorySha256: baselineInventory.sha256,
    },
    candidateExtension: { inventorySha256: candidateInventory.sha256 },
  };
  await writeFile(join(root, publicPath, 'artifact.zip'), zip);
  await writeFile(join(root, INPUT), JSON.stringify(input));
  return { root, baseline, candidate, files, input, zip };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('optional public Chrome extension update inputs', () => {
  it('binds both parsed extension scripts to their inventoried executed source', async () => {
    const sources = { content: 'public content', page: 'public page' };
    const harness = runtimeCaptureFixture(sources);
    const expected = {
      sha256: '0'.repeat(64),
      files: {
        'content-script.js': sha(sources.content),
        'page-script.js': sha(sources.page),
      },
    };
    const capture = await beginExtensionRuntimeScriptCapture(
      harness.context,
      {} as Page,
      EXTENSION_ID,
      expected
    );
    expect(harness.session.send).toHaveBeenCalledWith('Debugger.enable');
    harness.session.emit('Debugger.scriptParsed', {
      url: `chrome-extension://${EXTENSION_ID}/other.js`,
      scriptId: 'ignored',
    });
    harness.parsed('content-script.js', 'content');
    harness.parsed('page-script.js', 'page');
    const records = await capture.verify();
    expect(records['content-script.js']).toMatchObject({
      expectedSha256: sha(sources.content),
      observedSha256: sha(sources.content),
      parsedCount: 1,
    });
    expect(records['page-script.js']).toMatchObject({
      observedSha256: sha(sources.page),
      observedBytes: Buffer.byteLength(sources.page),
      parsedCount: 1,
    });
    expect(harness.session.send).not.toHaveBeenCalledWith('Debugger.getScriptSource', {
      scriptId: 'ignored',
    });
    await capture.close();
    expect(harness.session.send).toHaveBeenCalledWith('Debugger.disable');
    expect(harness.session.detach).toHaveBeenCalledOnce();
  });

  it('rejects an old executed page script even when the expected candidate version is unchanged', async () => {
    const harness = runtimeCaptureFixture({
      content: 'candidate content',
      page: 'old public page',
    });
    const capture = await beginExtensionRuntimeScriptCapture(
      harness.context,
      {} as Page,
      EXTENSION_ID,
      {
        sha256: '0'.repeat(64),
        files: {
          'content-script.js': sha('candidate content'),
          'page-script.js': sha('new candidate page'),
        },
      }
    );
    harness.parsed('content-script.js', 'content');
    harness.parsed('page-script.js', 'page');
    // Observe parsed source before the rejection handler gets its microtask.
    await Promise.resolve();
    await expect(capture.verify()).rejects.toThrow(
      'Executed extension script differs from inventory: page-script.js'
    );
    expect(capture.snapshot()['page-script.js'].observedSha256).toBe(sha('old public page'));
    await capture.close();
  });

  it('fails closed on missing or ambiguous script execution and detaches after cleanup error', async () => {
    const harness = runtimeCaptureFixture({ page: 'candidate page' }, { failDisable: true });
    const capture = await beginExtensionRuntimeScriptCapture(
      harness.context,
      {} as Page,
      EXTENSION_ID,
      {
        sha256: '0'.repeat(64),
        files: {
          'content-script.js': sha('candidate content'),
          'page-script.js': sha('candidate page'),
        },
      }
    );
    harness.parsed('page-script.js', 'page');
    await expect(capture.verify(20)).rejects.toThrow(
      'Executed extension scripts were not observed: content-script.js'
    );
    harness.parsed('page-script.js', 'page-again');
    await expect(capture.verify(20)).rejects.toThrow('Ambiguous executed extension script');
    await expect(capture.close()).rejects.toThrow('Extension script debugger cleanup failed');
    expect(harness.session.detach).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform === 'win32')(
    'rejects an unwritten FIFO without blocking the input read',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'yt-extension-fifo-'));
      roots.push(root);
      const fifo = join(root, 'input.json');
      await execFileAsync('mkfifo', [fifo]);
      const script = `
        import { boundedFile } from ${JSON.stringify(extensionModule)};
        try {
          await boundedFile(process.argv[1], 4096);
          throw new Error('FIFO was accepted');
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes('bounded regular file'))
            throw error;
          process.stdout.write('rejected FIFO');
        }
      `;
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--experimental-strip-types', '--input-type=module', '-e', script, fifo],
        { timeout: 2500, killSignal: 'SIGKILL' }
      );
      expect(stdout).toBe('rejected FIFO');
    }
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a dangling input symlink when opening follows Windows semantics',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'yt-extension-dangling-input-'));
      roots.push(root);
      const directory = join(root, 'validation/windows/release-upgrade');
      await mkdir(directory, { recursive: true });
      await symlink(join(directory, 'missing-input.json'), join(root, INPUT));
      const script = `
        import { readExtensionUpgradeInput } from ${JSON.stringify(extensionModule)};
        Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
          await readExtensionUpgradeInput(process.argv[1]);
          throw new Error('Dangling input was treated as absent');
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes('Extension input path is invalid'))
            throw error;
          process.stdout.write('rejected dangling input');
        }
      `;
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--experimental-strip-types', '--input-type=module', '-e', script, root],
        { timeout: 2500, killSignal: 'SIGKILL' }
      );
      expect(stdout).toBe('rejected dangling input');
    }
  );

  it('stops reading a file that grows after opening beyond its admitted size', async () => {
    const root = await mkdtemp(join(tmpdir(), 'yt-extension-bounded-file-'));
    roots.push(root);
    const file = join(root, 'input.json');
    await writeFile(file, 'old!');
    await expect(
      boundedFile(file, 4, {
        onOpened: () => appendFile(file, Buffer.alloc(1024 * 1024)),
      })
    ).rejects.toThrow('Extension file changed size while reading');
  });

  it.skipIf(process.platform === 'win32')(
    'rejects replacement of the admitted file at the same path',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'yt-extension-replaced-file-'));
      roots.push(root);
      const file = join(root, 'input.json');
      const replacement = join(root, 'replacement.json');
      await writeFile(file, 'old!');
      await writeFile(replacement, 'new!');
      await expect(
        boundedFile(file, 4, { onOpened: () => rename(replacement, file) })
      ).rejects.toThrow('Extension file changed during inspection');
    }
  );

  it('stays optional and pins both exact inventories to the public ZIP bytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'yt-extension-no-input-'));
    roots.push(root);
    expect(await readExtensionUpgradeInput(root)).toBeNull();
    const fixture = await makeFixture();
    const checked = await readExtensionUpgradeInput(fixture.root);
    expect(checked?.input.publicAssetUrl).toBe(URL);
    expect(checked && extensionUpgradeTransition(checked.input)).toBe(
      'public-0.45.7-to-candidate-0.45.8'
    );
    expect(checked?.baseline.files['manifest.json']).toBe(sha(fixture.files['manifest.json']!));
    expect(Object.keys(checked?.candidate.files ?? {})).toHaveLength(8);
  });

  it('admits a pinned public 0.45.8 to candidate 0.45.8 update with different bytes', async () => {
    const fixture = await makeFixture('0.45.8');
    const checked = await readExtensionUpgradeInput(fixture.root);
    expect(checked?.input.publicAssetUrl).toBe(SAME_VERSION_URL);
    expect(checked && extensionUpgradeTransition(checked.input)).toBe(
      'public-0.45.8-to-candidate-0.45.8'
    );
    expect(checked?.input.publicArchive.path).toBe(`${SAME_VERSION_PUBLIC}/artifact.zip`);
    expect(checked?.input.previousExtension.path).toBe(`${SAME_VERSION_PUBLIC}/unpacked`);
    expect(checked?.baseline.sha256).not.toBe(checked?.candidate.sha256);
    expect(checked?.baseline.files['manifest.json']).toBe(
      checked?.candidate.files['manifest.json']
    );
  });

  it('admits the pinned public 0.45.8 to candidate 0.45.9 transition', async () => {
    const fixture = await makeFixture('0.45.8', '0.45.9');
    const checked = await readExtensionUpgradeInput(fixture.root);
    expect(checked?.input.publicAssetUrl).toBe(SAME_VERSION_URL);
    expect(checked && extensionUpgradeTransition(checked.input)).toBe(
      'public-0.45.8-to-candidate-0.45.9'
    );
    expect(checked?.input.publicArchive.path).toBe(`${SAME_VERSION_PUBLIC}/artifact.zip`);
    expect(checked?.baseline.files['manifest.json']).not.toBe(
      checked?.candidate.files['manifest.json']
    );
  });

  it('rejects unsupported version pairs and crossed public paths for candidate 0.45.9', async () => {
    const fixture = await makeFixture('0.45.8', '0.45.9');
    for (const overrides of [
      { previousVersion: '0.45.7' },
      { candidateVersion: '0.45.10' },
      { publicAssetUrl: URL },
      { publicArchive: { ...fixture.input.publicArchive, path: `${PUBLIC}/artifact.zip` } },
      {
        previousExtension: {
          ...fixture.input.previousExtension,
          path: `${PUBLIC}/unpacked`,
        },
      },
    ]) {
      expect(() => validateExtensionUpgradeInput({ ...fixture.input, ...overrides })).toThrow();
    }
  });

  it('admits public 0.45.9 to candidate 0.46.0 with exact archive and inventory binding', async () => {
    const fixture = await makeFixture('0.45.9', '0.46.0');
    const checked = await readExtensionUpgradeInput(fixture.root);
    expect(checked && extensionUpgradeTransition(checked.input)).toBe(
      'public-0.45.9-to-candidate-0.46.0'
    );
    expect(checked?.input.publicArchive.path).toBe(
      'validation/windows/release-upgrade/public-v0.45.9-chrome/artifact.zip'
    );
    expect(checked?.baseline.files['manifest.json']).not.toBe(
      checked?.candidate.files['manifest.json']
    );
    for (const overrides of [
      { candidateVersion: '0.45.9' },
      { candidateVersion: '0.46.1' },
      { previousVersion: '0.45.8' },
      { publicAssetUrl: SAME_VERSION_URL },
      {
        publicArchive: {
          ...fixture.input.publicArchive,
          path: `${SAME_VERSION_PUBLIC}/artifact.zip`,
        },
      },
      {
        previousExtension: {
          ...fixture.input.previousExtension,
          path: `${SAME_VERSION_PUBLIC}/unpacked`,
        },
      },
    ]) {
      expect(() => validateExtensionUpgradeInput({ ...fixture.input, ...overrides })).toThrow();
    }
    expect(await readFile('.gitignore', 'utf8')).toContain(
      '/validation/windows/release-upgrade/public-v0.45.9-chrome/'
    );
    await writeFile(
      join(fixture.root, INPUT),
      JSON.stringify({
        ...fixture.input,
        publicArchive: { ...fixture.input.publicArchive, sha256: '0'.repeat(64) },
      })
    );
    await expect(readExtensionUpgradeInput(fixture.root)).rejects.toThrow();
  });

  it('admits public 0.46.0 to candidate 0.47.0 and rejects crossed identities', async () => {
    const fixture = await makeFixture('0.46.0', '0.47.0');
    const checked = await readExtensionUpgradeInput(fixture.root);
    expect(checked && extensionUpgradeTransition(checked.input)).toBe(
      'public-0.46.0-to-candidate-0.47.0'
    );
    expect(checked?.input.publicArchive.path).toBe(
      'validation/windows/release-upgrade/public-v0.46.0-chrome/artifact.zip'
    );
    expect(checked?.baseline.files['manifest.json']).not.toBe(
      checked?.candidate.files['manifest.json']
    );
    expect(Object.keys(checked?.baseline.files ?? {})).toEqual([...FILES]);
    expect(Object.keys(checked?.candidate.files ?? {})).toEqual([...NOTICES, ...FILES]);
    for (const name of NOTICES)
      expect(checked?.candidate.files[name]).toBe(sha(`candidate-${name}`));
    for (const overrides of [
      { candidateVersion: '0.46.0' },
      { previousVersion: '0.45.9' },
      { publicAssetUrl: SAME_VERSION_URL },
      {
        publicArchive: {
          ...fixture.input.publicArchive,
          path: `${SAME_VERSION_PUBLIC}/artifact.zip`,
        },
      },
    ]) {
      expect(() => validateExtensionUpgradeInput({ ...fixture.input, ...overrides })).toThrow();
    }
    expect(await readFile('.gitignore', 'utf8')).toContain(
      '/validation/windows/release-upgrade/public-v0.46.0-chrome/'
    );
  });

  it.each(NOTICES)(
    'requires and binds the candidate %s bytes without modifying the public layout',
    async (name) => {
      const fixture = await makeFixture('0.46.0', '0.47.0');
      await rm(join(fixture.candidate, name));
      await expect(readExtensionUpgradeInput(fixture.root)).rejects.toThrow(
        'Unexpected extension root'
      );
      await writeFile(join(fixture.candidate, name), 'changed notice');
      await expect(readExtensionUpgradeInput(fixture.root)).rejects.toThrow(
        'Candidate Chrome inventory differs'
      );
      await writeFile(join(fixture.candidate, name), `candidate-${name}`);
      await writeFile(join(fixture.baseline, name), `unexpected-public-${name}`);
      await expect(readExtensionUpgradeInput(fixture.root)).rejects.toThrow(
        'Unexpected extension root'
      );
    }
  );

  it('rejects a same-version update when the actual inventories are identical', async () => {
    const fixture = await makeFixture('0.45.8');
    for (const name of FILES) await writeFile(join(fixture.candidate, name), fixture.files[name]!);
    const inventory = await extensionInventory(fixture.candidate, fixture.input.candidateVersion);
    await writeFile(
      join(fixture.root, INPUT),
      JSON.stringify({
        ...fixture.input,
        candidateExtension: { inventorySha256: inventory.sha256 },
      })
    );
    await expect(readExtensionUpgradeInput(fixture.root)).rejects.toThrow(
      'Published and candidate extension inventories are identical'
    );
  });

  it('rejects unchanged page execution even if other packaged files changed', async () => {
    const fixture = await makeFixture('0.45.8');
    await writeFile(join(fixture.candidate, 'page-script.js'), fixture.files['page-script.js']!);
    const inventory = await extensionInventory(fixture.candidate, fixture.input.candidateVersion);
    await writeFile(
      join(fixture.root, INPUT),
      JSON.stringify({
        ...fixture.input,
        candidateExtension: { inventorySha256: inventory.sha256 },
      })
    );
    await expect(readExtensionUpgradeInput(fixture.root)).rejects.toThrow(
      'Published and candidate page scripts are identical'
    );
  });

  it('rejects mixed public versions, URLs, paths, and candidate versions', async () => {
    const fixture = await makeFixture('0.45.8');
    for (const changed of [
      { previousVersion: '0.45.7' },
      { candidateVersion: '0.45.7' },
      { publicAssetUrl: URL },
      { publicArchive: { ...fixture.input.publicArchive, path: `${PUBLIC}/artifact.zip` } },
      { previousExtension: { ...fixture.input.previousExtension, path: `${PUBLIC}/unpacked` } },
    ])
      expect(() => validateExtensionUpgradeInput({ ...fixture.input, ...changed })).toThrow();
  });

  it('rejects unapproved identity fields and changed versions', async () => {
    const fixture = await makeFixture();
    expect(() =>
      validateExtensionUpgradeInput({ ...fixture.input, previousUserscript: {} })
    ).toThrow();
    expect(() =>
      validateExtensionUpgradeInput({
        ...fixture.input,
        publicAssetUrl: URL.replace('v0.45.7', 'latest'),
      })
    ).toThrow();
    expect(() =>
      validateExtensionUpgradeInput({ ...fixture.input, previousVersion: '0.45.6' })
    ).toThrow();
    expect(() =>
      validateExtensionUpgradeInput({
        ...fixture.input,
        publicArchive: { ...fixture.input.publicArchive, path: '../artifact.zip' },
      })
    ).toThrow();
  });

  it('rejects mismatched ZIP bytes even when the claimed ZIP digest is updated', async () => {
    const fixture = await makeFixture();
    const altered = archive(fixture.files, {
      name: 'page-script.js',
      bytes: Buffer.from('different'),
    });
    await writeFile(join(fixture.root, PUBLIC, 'artifact.zip'), altered);
    await writeFile(
      join(fixture.root, INPUT),
      JSON.stringify({
        ...fixture.input,
        publicArchive: { ...fixture.input.publicArchive, sha256: sha(altered) },
      })
    );
    await expect(readExtensionUpgradeInput(fixture.root)).rejects.toThrow(
      'Published ZIP and unpacked extension bytes differ'
    );
  });

  it('rejects an extra file or a candidate manifest with the wrong version', async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.baseline, 'unexpected.js'), 'x');
    await expect(
      extensionInventory(fixture.baseline, fixture.input.previousVersion)
    ).rejects.toThrow('Unexpected extension root');
    await rm(join(fixture.baseline, 'unexpected.js'));
    await writeFile(join(fixture.candidate, 'manifest.json'), fixture.files['manifest.json']!);
    const changed = await extensionInventory(fixture.candidate, fixture.input.candidateVersion);
    await writeFile(
      join(fixture.root, INPUT),
      JSON.stringify({
        ...fixture.input,
        candidateExtension: { inventorySha256: changed.sha256 },
      })
    );
    await expect(readExtensionUpgradeInput(fixture.root)).rejects.toThrow();
  });

  it('rejects a symlinked parent of the public input tree', async () => {
    if (process.platform === 'win32') return;
    const fixture = await makeFixture();
    const publicPath = join(fixture.root, PUBLIC);
    const moved = join(fixture.root, 'moved-public-input');
    await rename(publicPath, moved);
    await symlink(moved, publicPath);
    await expect(readExtensionUpgradeInput(fixture.root)).rejects.toThrow(
      'Extension input parent is not ordinary'
    );
  });

  it('rejects unapproved or traversing ZIP members', async () => {
    const fixture = await makeFixture();
    const inventory = await extensionInventory(fixture.baseline, fixture.input.previousVersion);
    verifyExtensionZip(fixture.zip, inventory);
    const unapproved = Buffer.from(fixture.zip);
    const central = unapproved.readUInt32LE(unapproved.length - 22 + 16);
    const first = central + 46;
    unapproved.write('other/', first, 'ascii');
    expect(() => verifyExtensionZip(unapproved, inventory)).toThrow();
    const traversal = Buffer.from(fixture.zip);
    traversal.write('../', first, 'ascii');
    expect(() => verifyExtensionZip(traversal, inventory)).toThrow();
  });

  it('rejects high-bit ZIP filename bytes even when the ZIP digest is re-pinned', async () => {
    const fixture = await makeFixture();
    const altered = Buffer.from(fixture.zip);
    const central = altered.readUInt32LE(altered.length - 22 + 16);
    const local = altered.readUInt32LE(central + 42);
    altered[central + 46] = altered[central + 46]! | 0x80;
    altered[local + 30] = altered[local + 30]! | 0x80;
    await writeFile(join(fixture.root, PUBLIC, 'artifact.zip'), altered);
    await writeFile(
      join(fixture.root, INPUT),
      JSON.stringify({
        ...fixture.input,
        publicArchive: { ...fixture.input.publicArchive, sha256: sha(altered) },
      })
    );
    await expect(readExtensionUpgradeInput(fixture.root)).rejects.toThrow(
      'ZIP filename is not ASCII'
    );
  });

  it('includes the native CDP import in the Windows bundle and ignores private inputs', async () => {
    const profile = JSON.parse(await readFile('validation/windows/profile.json', 'utf8')) as {
      installation: { assets: string[] };
    };
    expect(profile.installation.assets).toContain(
      'validation/windows/chromium-network-diagnostics.ts'
    );
    expect(profile.installation.assets).toContain('validation/windows/release-upgrade');
    const ignore = await readFile('.gitignore', 'utf8');
    expect(ignore).toContain('/validation/windows/release-upgrade/extension-input.json');
    expect(ignore).toContain('/validation/windows/release-upgrade/public-v0.45.7-chrome/');
    expect(ignore).toContain('/validation/windows/release-upgrade/public-v0.45.8-chrome/');
  });

  it('reads only the saved font size from the extension storage JSON string', async () => {
    let stored: unknown = JSON.stringify({ fontSize: 36, privateValue: 'never-export' });
    vi.stubGlobal('chrome', {
      storage: { local: { get: async (key: string) => ({ [key]: stored }) } },
    });
    const page = {
      evaluate: async (fn: (key: string) => Promise<number | null>, key: string) => fn(key),
    } as unknown as Page;
    expect(await readExtensionStoredFontSize(page)).toBe(36);
    stored = { fontSize: 36 };
    expect(await readExtensionStoredFontSize(page)).toBeNull();
    stored = '{private';
    expect(await readExtensionStoredFontSize(page)).toBeNull();
  });
});
