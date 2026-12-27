import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../..');
const nodeBinary = process.env.NODE_SCRIPT_TEST_BINARY ?? process.execPath;
const fixtureRoots: string[] = [];
const nodeScripts = [
  'scripts/build/clean.ts',
  'scripts/build/targets.ts',
  'scripts/check/artifacts.ts',
  'scripts/check/i18n.ts',
  'scripts/ci/classify-workflow-changes.ts',
  'scripts/ci/update-browser-core.ts',
  'scripts/release/prepare.ts',
  'scripts/release/footprint.ts',
  'scripts/release/version.ts',
  'scripts/release/verify-publication.ts',
  'scripts/release/verify-source.ts',
] as const;

function fixtureRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), 'yt-node-boundaries with spaces '));
  fixtureRoots.push(directory);
  return directory;
}

function copyNoticeInputs(directory: string): void {
  mkdirSync(join(directory, 'tooling/vite'), { recursive: true });
  for (const file of [
    'LICENSE',
    'THIRD_PARTY_NOTICES.txt',
    'tooling/vite/distribution-notices.ts',
  ]) {
    copyFileSync(join(root, file), join(directory, file));
  }
}

function runCli(
  script: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env
): ReturnType<typeof spawnSync> {
  return spawnSync(nodeBinary, ['--experimental-strip-types', script, ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
}

afterEach(() => {
  for (const directory of fixtureRoots.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('Node script boundaries', () => {
  it('checks syntax of every bundled Windows module', () => {
    const moduleRoot = join(root, 'validation/windows');
    const modules = readdirSync(moduleRoot, { recursive: true })
      .map((path) => path.toString())
      .filter((path) => path.endsWith('.mjs') || path.endsWith('.ts'))
      .sort();
    expect(modules.length).toBeGreaterThan(0);
    for (const module of modules) {
      const path = join(moduleRoot, module);
      const result = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8' });
      expect(result.status, `${path}: ${result.stderr}`).toBe(0);
    }
  });

  it.skipIf(
    process.platform === 'win32' || !existsSync('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')
  )('runs the viewing fixture CLI with only FFmpeg on PATH and stops at a failed scene', () => {
    const directory = fixtureRoot();
    const script = join(directory, 'generate-viewing-experience.ts');
    const bin = join(directory, 'bin');
    copyFileSync(join(root, 'validation/windows/fixtures/generate-viewing-experience.ts'), script);
    mkdirSync(bin);
    const imported = spawnSync(
      nodeBinary,
      ['--input-type=module', '-e', 'await import("./generate-viewing-experience.ts")'],
      {
        cwd: directory,
        env: { ...process.env, PATH: bin },
        encoding: 'utf8',
      }
    );
    expect(imported.status, imported.stderr).toBe(0);
    expect(imported.stdout).toBe('');
    const run = (failScene?: string) =>
      spawnSync(nodeBinary, [script], {
        cwd: bin,
        env: { ...process.env, PATH: bin, FAIL_SCENE: failScene },
        encoding: 'utf8',
      });
    const unavailable = run();
    expect(unavailable.status).toBe(1);
    expect(unavailable.stdout).toBe('');
    expect(unavailable.stderr).toBe('');

    symlinkSync(nodeBinary, join(bin, 'node'));
    writeFileSync(
      join(bin, 'ffmpeg'),
      `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
const { basename } = require('node:path');
const output = process.argv.at(-1);
if (basename(output) === process.env.FAIL_SCENE) {
  console.error('encode failed');
  process.exitCode = 23;
} else {
  writeFileSync(output, basename(output));
}
`,
      { mode: 0o700 }
    );

    const failed = run('viewing-dark.mp4');
    expect(failed.status).toBe(23);
    expect(failed.stdout).toBe('');
    expect(failed.stderr.trim()).toBe('encode failed');
    expect(readdirSync(directory).filter((name) => name.endsWith('.mp4'))).toEqual([
      'viewing-bright.mp4',
    ]);

    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trimEnd().split('\n')).toEqual(
      ['bright', 'dark', 'detailed'].map((scene) => {
        const name = `viewing-${scene}.mp4`;
        const digest = createHash('sha256').update(name).digest('hex');
        return `${digest}  ${join(directory, name)}`;
      })
    );
  });

  it.each(nodeScripts)('imports %s without CLI work, output, or writes', (relativePath) => {
    const directory = fixtureRoot();
    const sentinel = join(directory, 'dist', 'sentinel');
    const commandMarker = join(directory, 'command-ran');
    const fakeBin = join(directory, 'fake-bin');
    mkdirSync(join(directory, 'dist'));
    mkdirSync(fakeBin);
    writeFileSync(sentinel, 'keep');
    for (const command of ['git', 'zip']) {
      writeFileSync(
        join(fakeBin, command),
        `#!/bin/sh\nprintf invoked > ${JSON.stringify(commandMarker)}\n`,
        { mode: 0o755 }
      );
    }
    const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      version: string;
    };
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
      RELEASE_VERSION: packageJson.version,
      BUILD_VERSION: 'invalid',
    };
    delete env.RELEASE_SHA;
    const moduleUrl = pathToFileURL(join(root, relativePath)).href;
    const releaseBundleExists = existsSync(join(root, 'release-bundle'));
    const result = spawnSync(
      nodeBinary,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `await import(${JSON.stringify(moduleUrl)});`,
        join(directory, 'invalid-argv-path'),
      ],
      {
        cwd: directory,
        env,
        encoding: 'utf8',
      }
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(readFileSync(sentinel, 'utf8')).toBe('keep');
    expect(existsSync(commandMarker)).toBe(false);
    expect(existsSync(join(root, 'release-bundle'))).toBe(releaseBundleExists);
  });

  it('runs clean from the caller directory and leaves neighboring files alone', () => {
    const directory = fixtureRoot();
    for (const name of ['dist', 'dist-extension', 'dist-extension-firefox']) {
      mkdirSync(join(directory, name));
      writeFileSync(join(directory, name, 'sentinel'), 'delete');
    }
    writeFileSync(join(directory, 'keep'), 'keep');

    const result = runCli(join(root, 'scripts/build/clean.ts'), [], directory);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    for (const name of ['dist', 'dist-extension', 'dist-extension-firefox']) {
      expect(existsSync(join(directory, name))).toBe(false);
    }
    expect(readFileSync(join(directory, 'keep'), 'utf8')).toBe('keep');
  });

  it('treats a symlinked clean script as a direct invocation', () => {
    const directory = fixtureRoot();
    const linkedScript = join(directory, 'clean.ts');
    symlinkSync(join(root, 'scripts/build/clean.ts'), linkedScript);
    mkdirSync(join(directory, 'dist'));
    writeFileSync(join(directory, 'dist/sentinel'), 'delete');

    const result = runCli(linkedScript, [], directory);

    expect(result.status, String(result.stderr)).toBe(0);
    expect(existsSync(join(directory, 'dist'))).toBe(false);
  });

  it('retains version CLI defaults, diagnostics, and sync behavior in a fixture', () => {
    const directory = fixtureRoot();
    mkdirSync(join(directory, 'scripts/release'), { recursive: true });
    mkdirSync(join(directory, 'extension'));
    copyFileSync(
      join(root, 'scripts/release/version.ts'),
      join(directory, 'scripts/release/version.ts')
    );
    writeFileSync(join(directory, 'package.json'), '{"version":"1.2.3"}\n');
    writeFileSync(join(directory, 'extension/manifest.json'), '{"version":"1.2.2"}\n');
    writeFileSync(join(directory, 'extension/manifest.firefox.json'), '{"version":"1.2.3"}\n');
    const script = join(directory, 'scripts/release/version.ts');
    const env = { ...process.env, BUILD_VERSION: '1.2.3' };

    const defaultCheck = runCli(script, [], directory, env);
    expect(defaultCheck.status).not.toBe(0);
    expect(defaultCheck.stderr).toContain('Version mismatch detected. Run: pnpm sync:versions');
    const sync = runCli(script, ['sync'], directory, env);
    expect(sync.status).toBe(0);
    expect(
      JSON.parse(readFileSync(join(directory, 'extension/manifest.json'), 'utf8'))
    ).toMatchObject({
      version: '1.2.3',
    });
    const check = runCli(script, ['check'], directory, env);
    expect(check.status).toBe(0);
    expect(check.stdout).toContain('All versions match: 1.2.3');
    const overridden = runCli(script, ['check'], directory, { ...env, BUILD_VERSION: '1.2.4' });
    expect(overridden.status).not.toBe(0);
    expect(overridden.stderr).toContain('expected 1.2.4, found 1.2.3');
    const invalid = runCli(script, ['unknown'], directory, env);
    expect(invalid.status).not.toBe(0);
    expect(invalid.stderr).toContain('Unknown version command: unknown');
  });

  it('retains direct i18n and missing-artifact diagnostics without making an artifact', () => {
    const i18n = runCli(join(root, 'scripts/check/i18n.ts'), [], root);
    expect(i18n.status).toBe(0);
    expect(i18n.stdout).toContain('All 6 locales match');

    const directory = fixtureRoot();
    copyNoticeInputs(directory);
    mkdirSync(join(directory, 'scripts/check'), { recursive: true });
    copyFileSync(
      join(root, 'scripts/check/firefox-manifest.ts'),
      join(directory, 'scripts/check/firefox-manifest.ts')
    );
    copyFileSync(
      join(root, 'scripts/check/artifacts.ts'),
      join(directory, 'scripts/check/artifacts.ts')
    );
    mkdirSync(join(directory, 'scripts/release'), { recursive: true });
    mkdirSync(join(directory, 'extension'), { recursive: true });
    copyFileSync(
      join(root, 'scripts/release/footprint.ts'),
      join(directory, 'scripts/release/footprint.ts')
    );
    copyFileSync(
      join(root, 'extension/worker-source-limit.ts'),
      join(directory, 'extension/worker-source-limit.ts')
    );
    const artifacts = runCli(join(directory, 'scripts/check/artifacts.ts'), ['--e2e'], directory);
    expect(artifacts.status).not.toBe(0);
    expect(artifacts.stderr).toContain('Missing artifact:');
    expect(existsSync(join(directory, 'dist'))).toBe(false);
  });

  it('rejects an invalid direct release request before creating a bundle', () => {
    const directory = fixtureRoot();
    copyNoticeInputs(directory);
    mkdirSync(join(directory, 'scripts/check'), { recursive: true });
    copyFileSync(
      join(root, 'scripts/check/firefox-manifest.ts'),
      join(directory, 'scripts/check/firefox-manifest.ts')
    );
    mkdirSync(join(directory, 'scripts/release'), { recursive: true });
    copyFileSync(
      join(root, 'scripts/release/prepare.ts'),
      join(directory, 'scripts/release/prepare.ts')
    );
    copyFileSync(
      join(root, 'scripts/release/footprint.ts'),
      join(directory, 'scripts/release/footprint.ts')
    );
    const result = runCli(join(directory, 'scripts/release/prepare.ts'), [], directory, {
      ...process.env,
      RELEASE_VERSION: 'invalid',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('RELEASE_VERSION must be a semantic version in X.Y.Z form');
    expect(existsSync(join(directory, 'release-bundle'))).toBe(false);
  });

  it('rejects a direct publication check without trusted release inputs', () => {
    const directory = fixtureRoot();
    const env = { ...process.env };
    delete env.GITHUB_REPOSITORY;
    delete env.GITHUB_TOKEN;
    delete env.GITHUB_OUTPUT;

    const result = runCli(join(root, 'scripts/release/verify-publication.ts'), [], directory, env);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Expected repository, token and output are required');
    expect(existsSync(join(directory, 'release-bundle'))).toBe(false);
  });
});
