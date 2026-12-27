import { resolve } from 'node:path';

import { type ConfigEnv, mergeConfig, type Plugin, type UserConfig } from 'vite';
import { lazyPlugins } from 'vite-plus';

import pkg from '../../../package.json' with { type: 'json' };
import { DISTRIBUTION_NOTICE_BANNER } from '../distribution-notices.ts';
import { basePreset } from '../presets/base.ts';
import { userscriptPreset } from '../presets/userscript.ts';

function metadata(isDev: boolean, version: string): string {
  const { author, description, homepage, license, repository } = pkg;
  if (
    [version, author, description, homepage, license, repository.url, pkg.bugs].some(
      (value) => !value || /[\r\n\u2028\u2029]/u.test(value)
    )
  )
    throw new Error('Userscript metadata values must be nonempty single lines.');
  const releases = `${homepage}/releases`;
  const download = isDev ? `download/v${version}` : 'latest/download';
  return `// ==UserScript==
// @name         YouTube Live Chat Overlay${isDev ? ' (dev)' : ''}
// @namespace    ${homepage.slice(0, homepage.lastIndexOf('/'))}
// @version      ${version}
// @author       ${author}
// @description  ${description}
// @license      ${license}
// @icon         https://www.youtube.com/favicon.ico
// @homepage     ${homepage}
// @homepageURL  ${homepage}
// @source       ${repository.url.replace(/^git\+/, '')}
// @supportURL   ${pkg.bugs}
// @downloadURL  ${releases}/${download}/yt-live-chat-overlay.user.js
// @updateURL    ${releases}/latest/download/yt-live-chat-overlay.meta.js
// @match        https://www.youtube.com/*
// @grant        GM_addValueChangeListener
// @grant        GM_deleteValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        GM_removeValueChangeListener
// @grant        GM_setValue
// @grant        unsafeWindow
// @run-at       document-end
// ==/UserScript==`;
}

function userscriptFiles(fileName: string, header: string, isDev: boolean): Plugin {
  return {
    name: 'userscript-files',
    enforce: 'post',
    generateBundle(options, bundle) {
      const entry = bundle[fileName];
      if (
        options.format !== 'iife' ||
        entry?.type !== 'chunk' ||
        !entry.isEntry ||
        Object.keys(bundle).length !== 1
      ) {
        throw new Error('Expected a standalone userscript IIFE.');
      }
      entry.code = `${header}\n\n${entry.code}`;
      if (!isDev) {
        this.emitFile({ type: 'asset', fileName: 'yt-live-chat-overlay.meta.js', source: header });
      }
    },
  };
}

export function createUserscriptConfig({ mode }: ConfigEnv): UserConfig {
  const isDev = mode === 'development';
  const baseVersion = process.env.BUILD_VERSION ?? pkg.version;
  const version = isDev ? `${baseVersion}-dev` : baseVersion;
  const fileName = isDev ? 'yt-live-chat-overlay.dev.user.js' : 'yt-live-chat-overlay.user.js';
  const header = metadata(isDev, baseVersion);

  return mergeConfig(mergeConfig(basePreset, userscriptPreset), {
    plugins: lazyPlugins(() => [userscriptFiles(fileName, header, isDev)]) ?? [],
    build: {
      lib: {
        entry: resolve(import.meta.dirname, '../../../src/main.ts'),
        name: 'YouTubeLiveChatOverlay',
        formats: ['iife'],
        fileName: () => fileName,
      },
      rolldownOptions: {
        output: {
          banner: DISTRIBUTION_NOTICE_BANNER,
          comments: false,
          // Keep the directive inside the IIFE, including when a manager wraps the script.
          strict: false,
          intro: '"use strict";',
        },
        experimental: { attachDebugInfo: 'none' },
      },
    },
    define: {
      // A standalone userscript has no Worker module URL. Preserve the Main fallback.
      'import.meta': '{}',
      __DEV__: JSON.stringify(isDev),
      __USERSCRIPT__: 'true',
      __VERSION__: JSON.stringify(version),
      __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    },
  }) as UserConfig;
}
