// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

import { build, type Plugin } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createUserscriptConfig } from '../../../tooling/vite/configs/userscript';
import { DISTRIBUTION_NOTICE_BANNER } from '../../../tooling/vite/distribution-notices';

const releases = 'https://github.com/PiesP/yt-live-chat-overlay/releases';
const metaFile = 'yt-live-chat-overlay.meta.js';

async function bundle(mode: 'production' | 'development', entry?: string, extra?: Plugin) {
  const config = createUserscriptConfig({ command: 'build', mode });
  const lib = config.build?.lib;
  if (!lib) throw new Error('Missing userscript entry');
  const result = await build({
    ...config,
    mode,
    configFile: false,
    envDir: false,
    plugins: [config.plugins, extra],
    build: { ...config.build, write: false, lib: entry ? { ...lib, entry } : lib },
  });
  const files = new Map<string, string>();
  for (const group of Array.isArray(result) ? result : [result]) {
    if (!('output' in group)) throw new Error('Unexpected build watcher');
    for (const file of group.output) {
      files.set(file.fileName, file.type === 'chunk' ? file.code : String(file.source));
    }
  }
  return files;
}

afterEach(() => vi.unstubAllEnvs());

describe('userscript release metadata', () => {
  it.each(['production', 'development'] as const)('checks the emitted %s script', async (mode) => {
    vi.stubEnv('BUILD_VERSION', '7.8.9');
    const dev = mode === 'development';
    const scriptName = dev ? 'yt-live-chat-overlay.dev.user.js' : 'yt-live-chat-overlay.user.js';
    const files = await bundle(mode);
    expect([...files.keys()].sort()).toEqual(dev ? [scriptName] : [metaFile, scriptName]);
    const script = files.get(scriptName) ?? '';
    const header = script.split('\n\n', 1)[0] ?? '';
    expect(header.startsWith('// ==UserScript==\n')).toBe(true);
    expect(header.endsWith('// ==/UserScript==')).toBe(true);
    const prefix = `${header}\n\n${DISTRIBUTION_NOTICE_BANNER}\n`;
    expect(script.startsWith(prefix)).toBe(true);
    expect(script.slice(prefix.length)).toMatch(/^\(function\(\) \{\s*"use strict";/);
    if (!dev) expect(files.get(metaFile)).toBe(header);
    const fields = header
      .split('\n')
      .slice(1, -1)
      .map((line) => line.replace(/^\/\/ @([\w-]+) +/, '$1 '));
    expect(fields).toEqual([
      'name YouTube Live Chat Overlay' + (dev ? ' (dev)' : ''),
      'namespace https://github.com/PiesP',
      'version 7.8.9',
      'author PiesP',
      'description In-browser NicoNico-style comment overlay for YouTube live chat.',
      'license MIT',
      'icon https://www.youtube.com/favicon.ico',
      'homepage https://github.com/PiesP/yt-live-chat-overlay',
      'homepageURL https://github.com/PiesP/yt-live-chat-overlay',
      'source https://github.com/PiesP/yt-live-chat-overlay.git',
      'supportURL https://github.com/PiesP/yt-live-chat-overlay/issues',
      `downloadURL ${releases}/${dev ? 'download/v7.8.9' : 'latest/download'}/yt-live-chat-overlay.user.js`,
      `updateURL ${releases}/latest/download/${metaFile}`,
      'match https://www.youtube.com/*',
      'grant GM_addValueChangeListener',
      'grant GM_deleteValue',
      'grant GM_getValue',
      'grant GM_registerMenuCommand',
      'grant GM_removeValueChangeListener',
      'grant GM_setValue',
      'grant unsafeWindow',
      'run-at document-end',
    ]);
    const config = createUserscriptConfig({ command: 'build', mode });
    expect(config.define?.__VERSION__).toBe(JSON.stringify(dev ? '7.8.9-dev' : '7.8.9'));
  });

  it('selects Main without a Worker URL and honors the extension bridge', async () => {
    const root = mkdtempSync(join(tmpdir(), 'overlay-worker-'));
    try {
      const entry = join(root, 'entry.js');
      const factory = resolve(import.meta.dirname, '../../../src/platform/worker-factory.ts');
      writeFileSync(
        entry,
        `import { workerSupported } from ${JSON.stringify(factory)};
        globalThis.supported = workerSupported();`
      );
      const script = (await bundle('production', entry)).get('yt-live-chat-overlay.user.js');
      if (!script) throw new Error('Missing userscript');
      for (const bridge of [undefined, { workerSupported: true }]) {
        const context = { window: { __ytExtensionBridge: bridge }, URL, supported: undefined };
        runInNewContext(script, context, { timeout: 1000 });
        expect(context.supported).toBe(bridge !== undefined);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('inlines referenced assets and rejects an unexpected sidecar', async () => {
    const root = mkdtempSync(join(tmpdir(), 'overlay-assets-'));
    try {
      const entry = join(root, 'entry.js');
      writeFileSync(entry, "import css from './icons.css?inline'; globalThis.icons = css;");
      writeFileSync(join(root, 'icons.css'), '.icon{background:url("./icon.png")}');
      writeFileSync(join(root, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const files = await bundle('production', entry);
      expect(files.get('yt-live-chat-overlay.user.js')).toContain('data:image/png;base64,iVBORw==');
      await expect(
        bundle('production', entry, {
          name: 'unexpected-file',
          buildStart() {
            this.emitFile({ type: 'asset', fileName: 'unexpected.js', source: 'sidecar' });
          },
        })
      ).rejects.toThrow('Expected a standalone userscript IIFE.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects metadata line breaks before building', () => {
    vi.stubEnv('BUILD_VERSION', '7.8.9\n// @grant GM_xmlhttpRequest');
    expect(() => createUserscriptConfig({ command: 'build', mode: 'production' })).toThrow(
      'single lines'
    );
  });

  it('keeps metadata values available without constructing the build plugin', () => {
    vi.stubEnv('VP_RESOLVING_CONFIG_METADATA', '1');
    const config = createUserscriptConfig({ command: 'build', mode: 'production' });
    expect(config.plugins).toEqual([]);
    expect(config.define?.__USERSCRIPT__).toBe('true');
    expect(config.build?.minify).toBe(false);
  });
});
