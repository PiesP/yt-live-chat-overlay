// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/** Check whether the current context has a candidate URL for its render worker. */
export function workerSupported(): boolean {
  // The MAIN-world extension bridge reports whether it prepared a worker URL.
  if (window.__ytExtensionBridge?.workerSupported) return true;

  // Extension context has chrome.runtime.getURL for worker bundles.
  const chromeApi =
    (typeof chrome !== 'undefined' ? chrome : undefined) ??
    (typeof browser !== 'undefined' ? browser : undefined);
  if (chromeApi?.runtime?.getURL) return true;

  // Userscript IIFE builds: Vite replaces import.meta.url with {}.url,
  // so new URL(relative, import.meta.url) produces an invalid URL.
  // Worker bundling is not supported in this context.
  // Detect by checking whether import.meta.url is a real URL.
  // Extract to a local variable to suppress Vite's dynamic URL warning.
  const metaUrl: string = import.meta.url;
  try {
    new URL('.', metaUrl);
  } catch {
    return false;
  }
  return true;
}

/** Resolve the bridge URL, the extension resource, or the bundled module URL. */
export function createWorkerUrl(): string | URL {
  // Chromium and Firefox prepare the extension bridge URL in the page world.
  if (window.__ytExtensionBridge?.workerUrl) {
    return window.__ytExtensionBridge.workerUrl;
  }

  const chromeApi =
    (typeof chrome !== 'undefined' ? chrome : undefined) ??
    (typeof browser !== 'undefined' ? browser : undefined);
  if (chromeApi?.runtime?.getURL) {
    return chromeApi.runtime.getURL('workers/renderer.js');
  }
  // Keep the source path static so Vite can discover and bundle the worker.
  return new URL('../renderer/worker/renderer.ts', import.meta.url);
}
