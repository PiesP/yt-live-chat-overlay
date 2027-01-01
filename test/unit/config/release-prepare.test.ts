// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { DISTRIBUTION_NOTICE_BANNER } from '../../../tooling/vite/distribution-notices';
import { piespNotice } from './license-notice';

const root = resolve(import.meta.dirname, '../../..');
const temporaryRoots: string[] = [];

function createReleaseFixture(): string {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'yt-overlay-release-'));
  temporaryRoots.push(fixtureRoot);
  mkdirSync(join(fixtureRoot, 'scripts', 'release'), { recursive: true });
  mkdirSync(join(fixtureRoot, 'scripts', 'check'), { recursive: true });
  copyFileSync(
    join(root, 'scripts', 'check', 'firefox-manifest.ts'),
    join(fixtureRoot, 'scripts', 'check', 'firefox-manifest.ts')
  );
  mkdirSync(join(fixtureRoot, 'dist'), { recursive: true });
  mkdirSync(join(fixtureRoot, 'dist-extension'), { recursive: true });
  mkdirSync(join(fixtureRoot, 'dist-extension-firefox'), { recursive: true });
  copyFileSync(
    join(root, 'scripts', 'release', 'prepare.ts'),
    join(fixtureRoot, 'scripts', 'release', 'prepare.ts')
  );
  copyFileSync(
    join(root, 'scripts', 'release', 'footprint.ts'),
    join(fixtureRoot, 'scripts', 'release', 'footprint.ts')
  );
  writeFileSync(
    join(fixtureRoot, 'package.json'),
    '{"version":"1.2.3","packageManager":"pnpm@12.16.1"}\n'
  );
  writeFileSync(join(fixtureRoot, '.node-version'), '26.12.1\n');
  writeFileSync(join(fixtureRoot, '.gitignore'), 'test-results/\nrelease-bundle/\n');
  writeFileSync(join(fixtureRoot, 'pnpm-lock.yaml'), 'lockfileVersion: test\n');
  writeFileSync(join(fixtureRoot, 'pnpm-workspace.yaml'), 'runtimeOnFail: ignore\n');
  mkdirSync(join(fixtureRoot, 'tooling', 'vite'), { recursive: true });
  writeFileSync(join(fixtureRoot, 'tooling', 'vite', 'config.ts'), 'export {};\n');
  copyFileSync(
    join(root, 'tooling', 'vite', 'distribution-notices.ts'),
    join(fixtureRoot, 'tooling', 'vite', 'distribution-notices.ts')
  );
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
    copyFileSync(join(root, name), join(fixtureRoot, name));
    for (const directory of ['dist-extension', 'dist-extension-firefox']) {
      copyFileSync(join(root, name), join(fixtureRoot, directory, name));
    }
  }
  for (const name of [
    'vite.config.ts',
    'vite.config.extension.ts',
    'vite.config.extension.cs.ts',
    'vite.config.extension.page.ts',
    'vite.config.extension.firefox.ts',
    'vite.config.extension.cs.firefox.ts',
    'vite.config.extension.page.firefox.ts',
  ])
    writeFileSync(join(fixtureRoot, name), 'export {};\n');
  mkdirSync(join(fixtureRoot, 'node_modules', 'vite'), { recursive: true });
  writeFileSync(join(fixtureRoot, 'node_modules', 'vite', 'package.json'), '{"version":"1.2.3"}\n');
  mkdirSync(join(fixtureRoot, 'node_modules', 'vite-plus'), { recursive: true });
  writeFileSync(
    join(fixtureRoot, 'node_modules', 'vite-plus', 'package.json'),
    '{"version":"1.2.3"}\n'
  );
  writeFileSync(
    join(fixtureRoot, 'CHANGELOG.md'),
    '# Changelog\n\n## [1.2.3] - 2026-09-26\n\n- Test release.\n'
  );
  writeFileSync(
    join(fixtureRoot, 'dist', 'yt-live-chat-overlay.user.js'),
    `// ==UserScript==\n// @version 1.2.3\n// ==/UserScript==\n${DISTRIBUTION_NOTICE_BANNER}\n`
  );
  writeFileSync(
    join(fixtureRoot, 'dist', 'yt-live-chat-overlay.meta.js'),
    '// ==UserScript==\n// @version 1.2.3\n// ==/UserScript==\n'
  );
  writeFileSync(join(fixtureRoot, 'dist-extension', 'manifest.json'), '{"version":"1.2.3"}\n');
  writeFileSync(
    join(fixtureRoot, 'dist-extension-firefox', 'manifest.json'),
    JSON.stringify({
      ...JSON.parse(readFileSync(join(root, 'extension', 'manifest.firefox.json'), 'utf8')),
      version: '1.2.3',
    })
  );
  for (const target of ['dist-extension', 'dist-extension-firefox']) {
    mkdirSync(join(fixtureRoot, target, 'workers'), { recursive: true });
    writeFileSync(join(fixtureRoot, target, 'workers', 'renderer.js'), 'worker();\n');
  }
  execFileSync('git', ['init', '--quiet'], { cwd: fixtureRoot });
  execFileSync('git', ['config', 'user.name', 'Release Test'], { cwd: fixtureRoot });
  execFileSync('git', ['config', 'user.email', 'release-test@example.invalid'], {
    cwd: fixtureRoot,
  });
  execFileSync('git', ['add', '.'], { cwd: fixtureRoot });
  execFileSync(
    'git',
    [
      'update-index',
      '--add',
      '--cacheinfo',
      '160000,3a8868b348fce1ccb32c1a6e9ac4c00001372469,packages/core',
    ],
    { cwd: fixtureRoot }
  );
  execFileSync('git', ['commit', '--quiet', '-m', 'test fixture'], { cwd: fixtureRoot });
  return fixtureRoot;
}

function runPrepare(
  fixtureRoot: string,
  overrides: NodeJS.ProcessEnv = {}
): ReturnType<typeof spawnSync> {
  const env: NodeJS.ProcessEnv = { ...process.env, RELEASE_VERSION: '1.2.3', ...overrides };
  if (!('RELEASE_SHA' in overrides)) delete env.RELEASE_SHA;
  return spawnSync(
    process.execPath,
    ['--experimental-strip-types', join(fixtureRoot, 'scripts', 'release', 'prepare.ts')],
    {
      cwd: fixtureRoot,
      encoding: 'utf8',
      env,
    }
  );
}

function runFootprintRecorder(
  fixtureRoot: string,
  changeConfig = false
): ReturnType<typeof spawnSync> {
  return spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `import(${JSON.stringify(join(fixtureRoot, 'scripts', 'release', 'footprint.ts'))}).then(({captureBuildIdentity,recordFootprint}) => {const identity=captureBuildIdentity();${changeConfig ? "import('node:fs').then(({appendFileSync})=>{appendFileSync('vite.config.ts','changed\\n');recordFootprint(identity,524288)})" : 'recordFootprint(identity,524288)'}})`,
    ],
    { cwd: fixtureRoot, encoding: 'utf8' }
  );
}

function recordFixtureFootprint(fixtureRoot: string): void {
  const result = runFootprintRecorder(fixtureRoot);
  expect(result.status, String(result.stderr)).toBe(0);
}

afterEach(() => {
  for (const temporaryRoot of temporaryRoots.splice(0)) {
    rmSync(temporaryRoot, { force: true, recursive: true });
  }
});

describe('release preparation artifact versions', () => {
  it.each(['missing', 'none', 'old-firefox'])(
    'preserves the prior bundle when Firefox consent is %s',
    (mutation) => {
      const fixtureRoot = createReleaseFixture();
      const manifestPath = join(fixtureRoot, 'dist-extension-firefox', 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const gecko = manifest.browser_specific_settings.gecko;
      if (mutation === 'missing') delete gecko.data_collection_permissions;
      else if (mutation === 'none') gecko.data_collection_permissions = { required: ['none'] };
      else gecko.strict_min_version = '128.0';
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const previous = join(fixtureRoot, 'release-bundle', 'release', 'retained.zip');
      mkdirSync(join(fixtureRoot, 'release-bundle', 'release'), { recursive: true });
      const bytes = Buffer.from([0, 255, 10, 42]);
      writeFileSync(previous, bytes);

      const result = runPrepare(fixtureRoot);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        mutation === 'old-firefox' ? 'Firefox 140+' : 'data_collection_permissions'
      );
      expect(readFileSync(previous)).toEqual(bytes);
      expect(readdirSync(join(fixtureRoot, 'release-bundle', 'release'))).toEqual(['retained.zip']);
    }
  );

  it.each([
    ['missing', undefined, 'CHANGELOG.md'],
    ['unmatched', '# Changelog\n\n## [1.2.2]\n\n- Old release.\n', 'has no entry'],
    ['empty', '# Changelog\n\n## [1.2.3]\n\n## [1.2.2]\n\n- Old release.\n', 'is empty'],
  ])('preserves the prior bundle when the changelog is %s', (_name, changelog, reason) => {
    const fixtureRoot = createReleaseFixture();
    const changelogPath = join(fixtureRoot, 'CHANGELOG.md');
    if (changelog === undefined) rmSync(changelogPath);
    else writeFileSync(changelogPath, changelog);
    recordFixtureFootprint(fixtureRoot);
    const bundleDirectory = join(fixtureRoot, 'release-bundle');
    mkdirSync(join(bundleDirectory, 'release'), { recursive: true });
    const oldArchive = Buffer.from([0, 255, 10, 42]);
    writeFileSync(join(bundleDirectory, 'retained.txt'), 'Previous candidate\n');
    writeFileSync(join(bundleDirectory, 'release', 'old.zip'), oldArchive);

    const result = runPrepare(fixtureRoot);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(reason);
    expect(readdirSync(bundleDirectory, { recursive: true }).sort()).toEqual([
      'release',
      'release/old.zip',
      'retained.txt',
    ]);
    expect(readFileSync(join(bundleDirectory, 'retained.txt'), 'utf8')).toBe(
      'Previous candidate\n'
    );
    expect(readFileSync(join(bundleDirectory, 'release', 'old.zip'))).toEqual(oldArchive);
  });

  it('packages artifacts whose embedded versions match the release', () => {
    const fixtureRoot = createReleaseFixture();
    execFileSync('git', ['-c', 'tag.gpgSign=false', 'tag', 'v1.2.2'], { cwd: fixtureRoot });

    const result = runPrepare(fixtureRoot);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Prepared release-bundle/ for v1.2.3');
    const releaseDirectory = join(fixtureRoot, 'release-bundle', 'release');
    const script = readFileSync(join(releaseDirectory, 'yt-live-chat-overlay.user.js'), 'utf8');
    expect(script).toContain(DISTRIBUTION_NOTICE_BANNER);
    for (const browser of ['chrome', 'firefox']) {
      const archive = join(releaseDirectory, `yt-live-chat-overlay-${browser}.zip`);
      for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
        expect(execFileSync('unzip', ['-p', archive, name])).toEqual(
          readFileSync(join(root, name))
        );
      }
    }
    const zippedManifest = execFileSync(
      'unzip',
      ['-p', join(releaseDirectory, 'yt-live-chat-overlay-firefox.zip'), 'manifest.json'],
      { encoding: 'utf8' }
    );
    expect(zippedManifest).toBe(
      readFileSync(join(fixtureRoot, 'dist-extension-firefox', 'manifest.json'), 'utf8')
    );
    const metadata = JSON.parse(readFileSync(join(releaseDirectory, 'metadata.json'), 'utf8')) as {
      commit: string;
      version: string;
    };
    const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    }).trim();
    expect(metadata).toMatchObject({
      commit: sourceCommit,
      version: '1.2.3',
      footprint: { status: 'unavailable' },
    });
    expect(
      readFileSync(join(releaseDirectory, 'checksums.txt'), 'utf8').trim().split('\n')
    ).toHaveLength(4);
    const notes = readFileSync(join(releaseDirectory, 'RELEASE_NOTES.md'), 'utf8');
    expect(readdirSync(releaseDirectory).sort()).toEqual([
      'RELEASE_NOTES.md',
      'checksums.txt',
      'metadata.json',
      'yt-live-chat-overlay-chrome.zip',
      'yt-live-chat-overlay-firefox.zip',
      'yt-live-chat-overlay.meta.js',
      'yt-live-chat-overlay.user.js',
    ]);
    expect(notes).toContain('- Test release.');
    expect(notes).toContain(sourceCommit);
    expect(notes).toContain('/releases/download/v1.2.3/yt-live-chat-overlay.user.js');
    expect(notes).toContain('versioned `@downloadURL`');
    expect(notes).toContain('Check for updates');
    expect(notes).toContain('/compare/v1.2.2...v1.2.3');
    expect(notes).toContain('does not update automatically');
    expect(notes).toContain('removed when Firefox restarts');
  });

  it.each([
    ['dist/yt-live-chat-overlay.user.js', 'Unicode, Inc.'],
    ['dist-extension/LICENSE', piespNotice('LICENSE')],
    ['dist-extension-firefox/THIRD_PARTY_NOTICES.txt', 'Jason Johnston'],
  ])('rejects an incomplete notice in %s and preserves the previous bundle', (file, holder) => {
    const fixtureRoot = createReleaseFixture();
    const target = join(fixtureRoot, file);
    const original = readFileSync(target, 'utf8');
    expect(original).toContain(holder);
    writeFileSync(target, original.replaceAll(holder, ''));
    const bundle = join(fixtureRoot, 'release-bundle');
    mkdirSync(bundle);
    writeFileSync(join(bundle, 'previous.txt'), 'previous release bundle');

    const result = runPrepare(fixtureRoot);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(file.split('/').at(-1)!);
    expect(readdirSync(bundle)).toEqual(['previous.txt']);
    expect(readFileSync(join(bundle, 'previous.txt'), 'utf8')).toBe('previous release bundle');
  });

  it('rejects a source SHA mismatch before writing a release bundle', () => {
    const fixtureRoot = createReleaseFixture();
    const result = runPrepare(fixtureRoot, { RELEASE_SHA: '0'.repeat(40) });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('does not match checked out commit');
    expect(existsSync(join(fixtureRoot, 'release-bundle'))).toBe(false);
  });

  it('requires a producing-build footprint when an exact release SHA is supplied', () => {
    const fixtureRoot = createReleaseFixture();
    const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    }).trim();
    const result = runPrepare(fixtureRoot, { RELEASE_SHA: sourceCommit });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Missing producing-build distribution footprint receipt');
    expect(existsSync(join(fixtureRoot, 'release-bundle'))).toBe(false);
  });

  it('retains file, unpacked and archive measurements from the producing receipt', () => {
    const fixtureRoot = createReleaseFixture();
    recordFixtureFootprint(fixtureRoot);
    const result = runPrepare(fixtureRoot);
    expect(result.status, String(result.stderr)).toBe(0);
    const releaseDirectory = join(fixtureRoot, 'release-bundle', 'release');
    const metadata = JSON.parse(readFileSync(join(releaseDirectory, 'metadata.json'), 'utf8')) as {
      footprint: {
        files: Array<{ path: string; bytes: number; sha256: string }>;
        targets: Array<{ name: string; unpackedBytes: number }>;
        archives: Array<{ name: string; bytes: number; sha256: string }>;
      };
    };
    expect(metadata.footprint.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'dist/yt-live-chat-overlay.user.js',
          bytes: readFileSync(join(fixtureRoot, 'dist/yt-live-chat-overlay.user.js')).length,
        }),
        expect.objectContaining({
          path: 'dist/yt-live-chat-overlay.meta.js',
          bytes: readFileSync(join(fixtureRoot, 'dist/yt-live-chat-overlay.meta.js')).length,
        }),
      ])
    );
    for (const target of metadata.footprint.targets) {
      expect(target.unpackedBytes).toBe(
        metadata.footprint.files
          .filter((file) => file.path.startsWith(`${target.name}/`))
          .reduce((total, file) => total + file.bytes, 0)
      );
    }
    for (const archive of metadata.footprint.archives) {
      const bytes = readFileSync(join(releaseDirectory, archive.name));
      expect(archive.bytes).toBe(bytes.length);
      expect(archive.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    }
  });

  it('rejects a changed output after its producing receipt was recorded', () => {
    const fixtureRoot = createReleaseFixture();
    recordFixtureFootprint(fixtureRoot);
    writeFileSync(
      join(fixtureRoot, 'dist-extension', 'manifest.json'),
      '{"version":"1.2.3", "changed":true}\n'
    );
    const result = runPrepare(fixtureRoot);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('does not match current source, inputs or files');
    expect(existsSync(join(fixtureRoot, 'release-bundle'))).toBe(false);
  });

  it('does not record a receipt when build configuration changes during production', () => {
    const fixtureRoot = createReleaseFixture();
    const result = runFootprintRecorder(fixtureRoot, true);
    expect(result.status).not.toBe(0);
    expect(String(result.stderr)).toContain(
      'Build inputs changed while producing distribution artifacts'
    );
    expect(existsSync(join(fixtureRoot, 'test-results', 'distribution-footprint.json'))).toBe(
      false
    );
  });

  it.each([undefined, '0.0.0'])(
    'records the executing Node.js runtime when NODE_VERSION is %s',
    (advertised) => {
      const fixtureRoot = createReleaseFixture();
      const result = runPrepare(fixtureRoot, { NODE_VERSION: advertised });
      expect(result.status).toBe(0);
      const releaseDirectory = join(fixtureRoot, 'release-bundle', 'release');
      const metadata = JSON.parse(
        readFileSync(join(releaseDirectory, 'metadata.json'), 'utf8')
      ) as {
        node_version: string;
        commit: string;
        version: string;
        runner_os: string;
      };
      expect(metadata.node_version).toBe(process.versions.node);
      expect(metadata.version).toBe('1.2.3');
      expect(metadata.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(metadata.runner_os).toBeTruthy();
      expect(readFileSync(join(releaseDirectory, 'RELEASE_NOTES.md'), 'utf8')).toContain(
        `- **Node.js**: \`${process.versions.node}\``
      );
    }
  );

  it.each([
    ['dist/yt-live-chat-overlay.user.js', 'userscript'],
    ['dist/yt-live-chat-overlay.meta.js', 'userscript metadata'],
    ['dist-extension/manifest.json', 'Chrome extension'],
    ['dist-extension-firefox/manifest.json', 'Firefox extension'],
  ])('rejects a stale %s artifact', (relativePath, artifactName) => {
    const fixtureRoot = createReleaseFixture();
    const artifactPath = join(fixtureRoot, relativePath);
    const staleArtifact = relativePath.endsWith('manifest.json')
      ? '{"version":"1.2.2"}\n'
      : '// ==UserScript==\n// @version 1.2.2\n// ==/UserScript==\n';
    writeFileSync(artifactPath, staleArtifact);

    const result = runPrepare(fixtureRoot);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain(
      `${artifactName} version 1.2.2 does not match release version 1.2.3.`
    );
  });
});
