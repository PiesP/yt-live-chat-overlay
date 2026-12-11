// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { ChatMessage, OverlaySettings } from '@app-types';
import {
  createResponseIdentity,
  installFetchInterceptor,
  isChatEndpointUrl,
} from '@chat/fetch-interceptor';
import { MAX_CHAT_RESPONSE_BYTES } from '@chat/youtube/response-text';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  extractChatEvents: vi.fn(),
  getLiveChatPayload: vi.fn(),
}));

vi.mock('@chat/message-parser', () => ({
  extractChatEvents: mocks.extractChatEvents,
}));

vi.mock('@chat/youtube/api', () => ({
  getLiveChatPayload: mocks.getLiveChatPayload,
}));

const CHAT_URL = `${location.origin}/youtubei/v1/live_chat/get_live_chat`;
const settings = {} as OverlaySettings;
const parsedMessage: ChatMessage = {
  id: 'intercepted',
  text: 'hello',
  content: [{ type: 'text', content: 'hello' }],
  kind: 'text',
  timestamp: 1,
  authorType: 'normal',
};

function responseWithText(text: string): Response {
  const clone = {
    body: null,
    headers: new Headers(),
    text: async () => text,
  } as unknown as Response;
  return {
    clone: () => clone,
  } as unknown as Response;
}

async function flushInterceptor(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('fetch interceptor response identities', () => {
  let originalFetch: typeof window.fetch;

  beforeEach(() => {
    originalFetch = window.fetch;
    mocks.getLiveChatPayload.mockReturnValue({ actions: [{}] });
    mocks.extractChatEvents.mockReturnValue([{ message: parsedMessage }]);
  });

  afterEach(() => {
    window.fetch = originalFetch;
    vi.clearAllMocks();
  });

  it('creates stable compact identities without retaining response text', () => {
    const body = JSON.stringify({ secret: 'x'.repeat(10_000) });
    const identity = createResponseIdentity(body);

    expect(identity).toBe(createResponseIdentity(body));
    expect(identity).not.toContain('secret');
    expect(identity.length).toBeLessThan(64);
    expect(createResponseIdentity(`${body}!`)).not.toBe(identity);
  });

  it('parses identical response bodies only once per installation', async () => {
    const body = JSON.stringify({ continuationContents: {} });
    window.fetch = vi.fn(async () => responseWithText(body));
    const onMessages = vi.fn();
    const restore = installFetchInterceptor(window, () => settings, onMessages);

    await window.fetch(CHAT_URL);
    await window.fetch(CHAT_URL);
    await flushInterceptor();

    expect(mocks.getLiveChatPayload).toHaveBeenCalledOnce();
    expect(onMessages).toHaveBeenCalledOnce();
    restore();
  });

  it('patches the selected page window and preserves the original Promise', async () => {
    const sandboxFetch = window.fetch;
    const response = Promise.resolve(responseWithText('{"continuationContents":{}}'));
    const original = vi.fn(() => response);
    const pageWindow = {
      fetch: original,
      get Request(): never {
        throw new Error('page Request getter must not be read');
      },
      get URL(): never {
        throw new Error('page URL getter must not be read');
      },
    } as unknown as Window & typeof globalThis;
    const onMessages = vi.fn();
    const restore = installFetchInterceptor(pageWindow, () => settings, onMessages);
    const request = new URL(CHAT_URL);

    expect(window.fetch).toBe(sandboxFetch);
    const returned = pageWindow.fetch(request);
    expect(returned).toBe(response);
    await returned;
    await vi.waitFor(() => expect(onMessages).toHaveBeenCalledOnce());
    expect(original).toHaveBeenCalledOnce();
    expect(original).toHaveBeenCalledWith(request, undefined);

    restore();
    expect(pageWindow.fetch).toBe(original);
  });

  it('does not parse a duck-typed chat URL that fetch would coerce elsewhere', async () => {
    const original = vi.fn(async () => responseWithText('{"continuationContents":{}}'));
    const pageWindow = { fetch: original } as unknown as Window & typeof globalThis;
    const onMessages = vi.fn();
    const restore = installFetchInterceptor(pageWindow, () => settings, onMessages);
    const spoof = { url: CHAT_URL, toString: () => 'https://foreign.example/' } as Request;

    await pageWindow.fetch(spoof);
    await flushInterceptor();
    expect(original).toHaveBeenCalledOnce();
    expect(mocks.getLiveChatPayload).not.toHaveBeenCalled();
    expect(onMessages).not.toHaveBeenCalled();
    restore();
  });

  it('forwards a throwing request URL getter to the original fetch exactly once', async () => {
    const response = responseWithText('{}');
    let calls = 0;
    let forwarded: RequestInfo | URL | undefined;
    const original = async (input: RequestInfo | URL): Promise<Response> => {
      calls++;
      forwarded = input;
      return response;
    };
    const pageWindow = { fetch: original } as unknown as Window & typeof globalThis;
    const restore = installFetchInterceptor(pageWindow, () => settings, vi.fn());
    const request = {
      get url(): string {
        throw new Error('unreadable URL');
      },
    } as Request;

    await expect(pageWindow.fetch(request)).resolves.toBe(response);
    expect(calls).toBe(1);
    expect(forwarded).toBe(request);
    expect(mocks.getLiveChatPayload).not.toHaveBeenCalled();
    restore();
  });

  it('leaves a later page fetch patch in place on teardown', () => {
    const original = vi.fn(async () => responseWithText('{}'));
    const pageWindow = { fetch: original } as unknown as Window & typeof globalThis;
    const restore = installFetchInterceptor(pageWindow, () => settings, vi.fn());
    const foreignPatch = vi.fn(pageWindow.fetch);
    pageWindow.fetch = foreignPatch;

    restore();
    expect(pageWindow.fetch).toBe(foreignPatch);
  });

  it('releases clone-read slots after real over-limit branches while originals stay open', async () => {
    const declaredOverLimit = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
        },
      }),
      {
        headers: {
          'content-length': String(MAX_CHAT_RESPONSE_BYTES + 1),
        },
      }
    );
    const streamedOverLimit = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_CHAT_RESPONSE_BYTES));
          controller.enqueue(new Uint8Array([1]));
        },
      })
    );
    const normalResponse = new Response(JSON.stringify({ continuationContents: {} }));
    const responses = [declaredOverLimit, streamedOverLimit, normalResponse];
    let responseIndex = 0;
    window.fetch = vi.fn(async () => {
      const response = responses[responseIndex++];
      if (!response) throw new Error('Unexpected fetch');
      return response;
    });
    const onMessages = vi.fn();
    const restore = installFetchInterceptor(window, () => settings, onMessages);

    try {
      await expect(window.fetch(CHAT_URL)).resolves.toBe(declaredOverLimit);
      await expect(window.fetch(CHAT_URL)).resolves.toBe(streamedOverLimit);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      await expect(window.fetch(CHAT_URL)).resolves.toBe(normalResponse);
      await vi.waitFor(() => expect(onMessages).toHaveBeenCalledOnce());

      expect(declaredOverLimit.bodyUsed).toBe(false);
      expect(streamedOverLimit.bodyUsed).toBe(false);
      expect(mocks.getLiveChatPayload).toHaveBeenCalledOnce();
    } finally {
      restore();
      await Promise.all([
        declaredOverLimit.body?.cancel(),
        streamedOverLimit.body?.cancel(),
        normalResponse.body?.cancel(),
      ]);
    }
  });

  it('releases capacity when cloning throws without changing the original response', async () => {
    const first = new Response('original response');
    const clone = vi.spyOn(first, 'clone').mockImplementation(() => {
      throw new Error('Clone unavailable');
    });
    const healthy = responseWithText(JSON.stringify({ continuationContents: {} }));
    const original = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(healthy);
    window.fetch = original;
    const onMessages = vi.fn();
    const restore = installFetchInterceptor(window, () => settings, onMessages);

    try {
      await expect(window.fetch(CHAT_URL)).resolves.toBe(first);
      await flushInterceptor();
      expect(clone).toHaveBeenCalledOnce();
      expect(first.bodyUsed).toBe(false);
      await expect(first.text()).resolves.toBe('original response');

      await expect(window.fetch(CHAT_URL)).resolves.toBe(healthy);
      await vi.waitFor(() => expect(onMessages).toHaveBeenCalledOnce());
      expect(original).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  it('ignores malformed clone JSON while keeping the original response readable', async () => {
    const first = new Response('original response');
    vi.spyOn(first, 'clone').mockReturnValue(new Response('{malformed'));
    const healthy = responseWithText(JSON.stringify({ continuationContents: {} }));
    window.fetch = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(healthy);
    const onMessages = vi.fn();
    const restore = installFetchInterceptor(window, () => settings, onMessages);

    try {
      await expect(window.fetch(CHAT_URL)).resolves.toBe(first);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(first.bodyUsed).toBe(false);
      await expect(first.text()).resolves.toBe('original response');
      expect(onMessages).not.toHaveBeenCalled();

      await expect(window.fetch(CHAT_URL)).resolves.toBe(healthy);
      await vi.waitFor(() => expect(onMessages).toHaveBeenCalledOnce());
      expect(mocks.getLiveChatPayload).toHaveBeenCalledOnce();
    } finally {
      restore();
    }
  });

  it('parses changed bodies and evicts the oldest identity after 64 unique responses', async () => {
    let nextBody = 0;
    window.fetch = vi.fn(async () =>
      responseWithText(JSON.stringify({ continuationContents: {}, sequence: nextBody }))
    );
    const onMessages = vi.fn();
    const restore = installFetchInterceptor(window, () => settings, onMessages);

    try {
      await window.fetch(CHAT_URL);
      await flushInterceptor();
      await window.fetch(CHAT_URL);
      await flushInterceptor();
      expect(onMessages).toHaveBeenCalledOnce();

      for (nextBody = 1; nextBody <= 64; nextBody++) {
        await window.fetch(CHAT_URL);
        await flushInterceptor();
      }
      expect(onMessages).toHaveBeenCalledTimes(65);
      nextBody = 0;
      await window.fetch(CHAT_URL);
      await flushInterceptor();
      expect(onMessages).toHaveBeenCalledTimes(66);
      expect(mocks.getLiveChatPayload).toHaveBeenCalledTimes(66);
    } finally {
      restore();
    }
  });

  it('bounds concurrent clone reads and skips excess matching responses', async () => {
    const bodies = Array.from({ length: 4 }, () => {
      let resolve!: (value: string) => void;
      const promise = new Promise<string>((next) => {
        resolve = next;
      });
      return { promise, resolve };
    });
    let activeReads = 0;
    let maxActiveReads = 0;
    const cloneSpies = bodies.map((body) =>
      vi.fn(
        () =>
          ({
            body: null,
            headers: new Headers(),
            text: async () => {
              activeReads++;
              maxActiveReads = Math.max(maxActiveReads, activeReads);
              try {
                return await body.promise;
              } finally {
                activeReads--;
              }
            },
          }) as unknown as Response
      )
    );
    let responseIndex = 0;
    window.fetch = vi.fn(async () => {
      const clone = cloneSpies[responseIndex++];
      return { clone } as unknown as Response;
    });
    const restore = installFetchInterceptor(window, () => settings, vi.fn());

    await Promise.all([window.fetch(CHAT_URL), window.fetch(CHAT_URL), window.fetch(CHAT_URL)]);
    await flushInterceptor();
    expect(cloneSpies[0]).toHaveBeenCalledOnce();
    expect(cloneSpies[1]).toHaveBeenCalledOnce();
    expect(cloneSpies[2]).not.toHaveBeenCalled();
    expect(activeReads).toBe(2);
    expect(maxActiveReads).toBe(2);

    bodies[0]?.resolve(JSON.stringify({ continuationContents: {} }));
    bodies[1]?.resolve(JSON.stringify({ continuationContents: {} }));
    await vi.waitFor(() => expect(activeReads).toBe(0));

    await window.fetch(CHAT_URL);
    await flushInterceptor();
    expect(cloneSpies[3]).toHaveBeenCalledOnce();
    bodies[3]?.resolve(JSON.stringify({ continuationContents: {} }));
    await vi.waitFor(() => expect(activeReads).toBe(0));
    restore();
  });

  it('ignores a late completion from a replaced interceptor without poisoning the new cache', async () => {
    let resolveOld!: (response: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => {
      resolveOld = resolve;
    });
    const original = vi.fn(() => oldResponse);
    window.fetch = original;
    const oldMessages = vi.fn();
    installFetchInterceptor(window, () => settings, oldMessages);
    const pendingOldFetch = window.fetch(CHAT_URL);

    const body = JSON.stringify({ continuationContents: { liveChatContinuation: {} } });
    original.mockImplementation(async () => responseWithText(body));
    const newMessages = vi.fn();
    const restoreNew = installFetchInterceptor(window, () => settings, newMessages);

    resolveOld(responseWithText(body));
    await pendingOldFetch;
    await flushInterceptor();
    expect(oldMessages).not.toHaveBeenCalled();

    await window.fetch(CHAT_URL);
    await flushInterceptor();
    expect(newMessages).toHaveBeenCalledOnce();
    restoreNew();
  });

  it('resets duplicate identity on reinstall while preserving a later page fetch wrapper', async () => {
    const body = JSON.stringify({ continuationContents: {} });
    const original = vi.fn(async () => responseWithText(body));
    window.fetch = original;
    const firstMessages = vi.fn();
    const restoreFirst = installFetchInterceptor(window, () => settings, firstMessages);

    await window.fetch(CHAT_URL);
    await flushInterceptor();
    expect(firstMessages).toHaveBeenCalledOnce();

    const thirdPartyWrapper = vi.fn(window.fetch);
    window.fetch = thirdPartyWrapper;
    const secondMessages = vi.fn();
    const restoreSecond = installFetchInterceptor(window, () => settings, secondMessages);

    try {
      await window.fetch(CHAT_URL);
      await flushInterceptor();
      expect(secondMessages).toHaveBeenCalledOnce();
      expect(firstMessages).toHaveBeenCalledOnce();
      expect(thirdPartyWrapper).toHaveBeenCalledOnce();
      expect(original).toHaveBeenCalledTimes(2);
    } finally {
      restoreSecond();
      restoreFirst();
    }

    expect(window.fetch).toBe(thirdPartyWrapper);
    await expect(window.fetch(CHAT_URL)).resolves.toBeDefined();
    expect(thirdPartyWrapper).toHaveBeenCalledTimes(2);
    expect(original).toHaveBeenCalledTimes(3);
    expect(secondMessages).toHaveBeenCalledOnce();
  });

  it('ignores response work that completes after teardown', async () => {
    let resolveResponse!: (response: Response) => void;
    window.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        })
    );
    const onMessages = vi.fn();
    const restore = installFetchInterceptor(window, () => settings, onMessages);
    const pendingFetch = window.fetch(CHAT_URL);

    restore();
    resolveResponse(responseWithText(JSON.stringify({ continuationContents: {} })));
    await pendingFetch;
    await flushInterceptor();

    expect(onMessages).not.toHaveBeenCalled();
    expect(mocks.getLiveChatPayload).not.toHaveBeenCalled();
  });

  it('releases a stalled clone reader on teardown while the original remains readable', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const original = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      })
    );
    const nativeClone = original.clone.bind(original);
    const cloneSpy = vi.spyOn(original, 'clone').mockImplementation(nativeClone);
    window.fetch = vi.fn(async () => original);
    const onMessages = vi.fn();
    const restore = installFetchInterceptor(window, () => settings, onMessages);
    const body = JSON.stringify({ continuationContents: {} });

    try {
      await expect(window.fetch(CHAT_URL)).resolves.toBe(original);
      const cloneBody = cloneSpy.mock.results[0]?.value?.body;
      if (!cloneBody) throw new Error('Missing native clone body');
      expect(cloneBody.locked).toBe(true);

      restore();
      await vi.waitFor(() => expect(cloneBody.locked).toBe(false));
      const probe = cloneBody.getReader();
      const read = vi.fn();
      try {
        void probe.read().then(read, read);
        await vi.waitFor(() => expect(read).toHaveBeenCalledWith({ done: true, value: undefined }));
      } finally {
        probe.releaseLock();
      }
      expect(original.bodyUsed).toBe(false);
      expect(onMessages).not.toHaveBeenCalled();
    } finally {
      streamController.enqueue(new TextEncoder().encode(body));
      streamController.close();
      restore();
      await expect(original.text()).resolves.toBe(body);
    }
  });
});

describe('isChatEndpointUrl', () => {
  it.each([
    '/youtubei/v1/live_chat/get_live_chat',
    '/youtubei/v1/live_chat/get_live_chat_replay?key=test',
    `${location.origin}/youtubei/v1/live_chat/get_live_chat`,
  ])('accepts an exact same-origin chat endpoint: %s', (url) => {
    expect(isChatEndpointUrl(url)).toBe(true);
  });

  it.each([
    'https://attacker.example/youtubei/v1/live_chat/get_live_chat',
    'https://www.youtube.com/redirect?next=/youtubei/v1/live_chat/get_live_chat',
    '/youtubei/v1/live_chat/get_live_chat/extra',
    '/youtubei/v1/live_chat/not_live_chat',
  ])('rejects a non-endpoint URL: %s', (url) => {
    expect(isChatEndpointUrl(url)).toBe(false);
  });
});
