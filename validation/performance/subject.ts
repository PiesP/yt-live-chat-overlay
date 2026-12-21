// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { relative, resolve } from 'node:path';

import { build } from 'vite';

export const hash = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');
const read = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
export const git = (...args: string[]) => read(...args).trim();

const main = 'src/renderer/canvas-renderer.ts';
const pipeline = 'src/renderer/canvas/render-pipeline.ts';
const worker = 'src/renderer/worker/renderer.ts';
const factory = 'src/platform/worker-factory.ts';

function insert(code: string, token: string, replacement: string) {
  assert.equal(code.split(token).length, 2, 'Missing or ambiguous renderer marker: ' + token);
  return code.replace(token, replacement);
}

// Use the same entry harness for both revisions. Only the platform URL
// resolver is replaced. The production manager still transfers the canvas.
export async function bundle(sha: string) {
  assert(/^[0-9a-f]{40}$/.test(sha), 'Expected a full commit SHA');
  git('merge-base', '--is-ancestor', sha, 'HEAD');
  const sources = new Map<string, string>();
  async function compile(entry: string) {
    const loaded = new Set<string>();
    const result = await build({
      configFile: false,
      envFile: false,
      publicDir: false,
      logLevel: 'error',
      define: {
        __DEV__: 'false',
        __USERSCRIPT__: 'false',
        __VERSION__: '""',
        __BUILD_TIME__: '""',
      },
      resolve: { tsconfigPaths: true },
      plugins: [
        {
          name: 'overlay-measurement-source',
          enforce: 'pre',
          load(id) {
            const path = relative(process.cwd(), id);
            if (!path.startsWith('src/')) return null;
            loaded.add(path);
            if (path === factory)
              return 'export function workerSupported(){return Boolean(window.workerAsset)} export function createWorkerUrl(){return window.workerAsset}';
            let code = read('show', sha + ':' + path);
            sources.set(path, hash(code));
            if (path === main) code += '\nexport {DEFAULT_SETTINGS} from "@settings/defaults";';
            if (path === main || path === worker) {
              code = insert(
                code,
                'this.renderFrame();',
                'globalThis.frameProbe.begin();this.renderFrame();globalThis.frameProbe.end();'
              );
            }
            if (path === pipeline || path === worker) {
              const token = 'msg._lastDrawnFrame = frameId;';
              code = insert(
                code,
                token,
                token +
                  'globalThis.frameProbe.draw(' +
                  (path === pipeline ? 'msg.message.id' : 'msg.id') +
                  ');'
              );
            }
            return code;
          },
        },
      ],
      build: {
        write: false,
        target: 'es2022',
        lib: { entry: resolve(entry), formats: ['iife'], name: 'OverlaySubject' },
      },
    });
    assert(
      loaded.has(entry) &&
        (entry === worker ||
          (loaded.has(factory) &&
            loaded.has(pipeline) &&
            loaded.has('src/renderer/worker/manager.ts')))
    );
    const [artifact] = Array.isArray(result) ? result : [result];
    assert(artifact && 'output' in artifact && artifact.output.length === 1);
    const chunk = artifact.output[0];
    assert(chunk?.type === 'chunk');
    return chunk.code;
  }
  const page = await compile(main),
    thread = await compile(worker);
  return {
    page,
    thread,
    sources: Object.fromEntries(sources),
    mainHash: hash(page),
    workerHash: hash(thread),
  };
}
