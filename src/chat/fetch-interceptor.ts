// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * FetchInterceptor — intercepts YouTube's own get_live_chat requests
 * and forwards parsed chat events to the overlay's ChatSource.
 *
 * Instead of polling the Innertube API independently (which doubles
 * API quota usage and adds an extra poll cycle of latency), this module
 * "eavesdrops" on the fetch calls that the YouTube page itself makes.
 * When YouTube's client receives new chat messages, the overlay gets
 * them at the same instant — eliminating one full poll interval of delay.
 *
 * Zero runtime dependencies — patches the selected page window's fetch in-place.
 */

import type { ChatMessage, OverlaySettings } from '@app-types';
import { extractChatEvents } from '@chat/message-parser';
import { getLiveChatPayload } from '@chat/youtube/api';
import { readBoundedChatResponseText } from '@chat/youtube/response-text';
import { createLogger } from '@util/logging';

const log = createLogger('FetchInterceptor');

/** Maximum number of compact response identities retained per installation. */
const MAX_RESPONSE_IDENTITY_CACHE_SIZE = 64;
const MAX_IN_FLIGHT_CLONE_READS = 2;

/**
 * Produce a compact, deterministic identity without retaining the response body.
 * Two independently mixed 32-bit hashes plus the UTF-16 length make accidental
 * collisions vanishingly unlikely for duplicate-suppression purposes.
 */
export function createResponseIdentity(text: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const codeUnit = text.charCodeAt(index);
    first = Math.imul(first ^ codeUnit, 0x01000193);
    second = Math.imul(second ^ codeUnit, 0x85ebca6b);
    second = (second << 13) | (second >>> 19);
  }
  return `${text.length}:${(first >>> 0).toString(36)}:${(second >>> 0).toString(36)}`;
}

function rememberResponseIdentity(cache: Set<string>, text: string): boolean {
  const identity = createResponseIdentity(text);
  if (cache.has(identity)) return false;

  if (cache.size >= MAX_RESPONSE_IDENTITY_CACHE_SIZE) {
    const oldest = cache.values().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.add(identity);
  return true;
}

const CHAT_ENDPOINT_PATHS = new Set([
  '/youtubei/v1/live_chat/get_live_chat',
  '/youtubei/v1/live_chat/get_live_chat_replay',
]);

/** Match only the exact same-origin YouTube Innertube live-chat endpoints. */
export function isChatEndpointUrl(value: string): boolean {
  try {
    const url = new URL(value, location.href);
    return url.origin === location.origin && CHAT_ENDPOINT_PATHS.has(url.pathname);
  } catch {
    return false;
  }
}

type InterceptorCallback = (messages: ChatMessage[]) => void;

export type InterceptorUnsubscribe = () => void;

let activeInterceptor: {
  restore: InterceptorUnsubscribe;
} | null = null;

function intrinsicGetter(
  prototype: object,
  name: string
): ((this: unknown) => unknown) | undefined {
  let current: object | null = prototype;
  while (current && current !== Object.prototype) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor) return descriptor.get;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

const REQUEST_URL_GETTER = intrinsicGetter(Request.prototype, 'url');
const URL_HREF_GETTER = intrinsicGetter(URL.prototype, 'href');

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  // These local native accessors brand-check genuine Request/URL receivers
  // across realms. Do not trust constructors or duck-typed URLs from the page.
  for (const getter of [REQUEST_URL_GETTER, URL_HREF_GETTER]) {
    try {
      const value: unknown = getter?.call(input);
      if (typeof value === 'string') return value;
    } catch {
      // A mismatched realm or hostile receiver is left to the original fetch.
    }
  }
  return '';
}

/**
 * Install a fetch monkey-patch that intercepts YouTube's own chat requests.
 *
 * Calling this again automatically removes the previous interceptor first.
 *
 * @param targetWindow Window whose fetch is used by the page making chat requests.
 * @param getSettings  Callback returning current overlay settings (needed by extractChatEvents).
 * @param onMessages   Called with parsed ChatMessage[] whenever a chat response is intercepted.
 * @returns            Unsubscribe function that retires clone reads and restores fetch
 *                     if this interceptor still owns the window binding.
 */
export function installFetchInterceptor(
  targetWindow: Window & typeof globalThis,
  getSettings: () => Readonly<OverlaySettings>,
  onMessages: InterceptorCallback
): InterceptorUnsubscribe {
  // Remove any previously installed interceptor first.
  if (activeInterceptor) {
    activeInterceptor.restore();
    activeInterceptor = null;
  }

  // Capture the current fetch at install time so we chain properly with other patches.
  const originalFetch = targetWindow.fetch;
  const responseIdentityCache = new Set<string>();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let inFlightCloneReads = 0;

  function interceptedFetch(
    this: typeof window,
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> {
    const url = requestUrl(input);

    // Only exact same-origin chat endpoints need cloning; all other requests
    // pass through untouched.
    if (!url || !isChatEndpointUrl(url)) {
      return originalFetch.call(this, input, init);
    }

    // Let the original request proceed normally — we only eavesdrop.
    const response = originalFetch.call(this, input, init);
    if (signal.aborted) return response;

    // Reserve clone/read work synchronously so a burst of unresolved chat
    // responses cannot retain an unbounded number of response branches.
    if (inFlightCloneReads >= MAX_IN_FLIGHT_CLONE_READS) {
      log.debug('chat.interceptor.skip-in-flight-limit');
      return response;
    }
    inFlightCloneReads++;

    // Clone the response so the original consumer (YouTube's UI) is unaffected.
    // Read the clone asynchronously; errors here must not propagate.
    void (async () => {
      try {
        const res = await response;
        if (signal.aborted) return;
        const cloned = res.clone();

        // Read once for JSON parsing, but retain only a compact identity after
        // this asynchronous scope completes.
        const text = await readBoundedChatResponseText(cloned, undefined, signal);
        if (signal.aborted) return;
        if (!rememberResponseIdentity(responseIdentityCache, text)) {
          log.debug('chat.interceptor.skip-duplicate');
          return;
        }

        const data = JSON.parse(text) as unknown;

        const payload = getLiveChatPayload(data);
        if (payload && payload.actions.length > 0) {
          const events = extractChatEvents(payload.actions, getSettings);
          if (events.length > 0) {
            const messages = events.map((e) => e.message);
            log.debug('chat.interceptor.messages-received', { count: messages.length });
            if (!signal.aborted) onMessages(messages);
          }
        }
      } catch (error: unknown) {
        if (!signal.aborted) {
          log.debug('chat.interceptor.parse-failed', { error: String(error) });
        }
        // Silently ignore parse failures — the fallback poll loop handles this.
      } finally {
        inFlightCloneReads--;
      }
    })();

    return response;
  }

  targetWindow.fetch = interceptedFetch as typeof window.fetch;

  const restore = (): void => {
    lifetime.abort();
    responseIdentityCache.clear();
    if (targetWindow.fetch === interceptedFetch) {
      targetWindow.fetch = originalFetch;
    }
    if (activeInterceptor?.restore === restore) {
      activeInterceptor = null;
    }
    log.info('chat.interceptor.removed');
  };

  activeInterceptor = { restore };

  log.info('chat.interceptor.installed');
  return restore;
}
