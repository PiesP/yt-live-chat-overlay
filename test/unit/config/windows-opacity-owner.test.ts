// SPDX-License-Identifier: MIT

import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vite-plus/test';

import { readPublicOpacitySettings } from '../../../validation/windows/chrome-install.ts';

const watch = 'https://www.youtube.com/watch?v=first';
const timeOrigin = 123;

function setup(beforeRead?: (realm: ReturnType<typeof createRealm>) => void) {
  const realm = createRealm();
  const marks: string[] = [];
  const dispose = vi.fn();
  type Callback = (arg: never) => unknown;
  const evaluate = (callback: Callback, arg: unknown) =>
    runInNewContext(`(${callback.toString()})(input)`, { ...realm, input: arg });
  const waitForFunction = vi.fn(async (callback: Callback, arg: unknown) => {
    // Sample before and after the opener and owner are published.
    expect(evaluate(callback, arg)).toBeFalsy();
    realm.present = true;
    realm.window.__ytChatOverlay = realm.owner;
    const value = evaluate(callback, arg);
    if (!value) throw new Error('TimeoutError');
    beforeRead?.(realm);
    return { value, dispose };
  });
  const page = {
    waitForFunction,
    evaluate: async (
      callback: Callback,
      { owner, identity }: { owner: { value: unknown }; identity: unknown }
    ) => evaluate(callback, { owner: owner.value, identity }),
  };
  return {
    realm,
    marks,
    dispose,
    waitForFunction,
    read: () => readPublicOpacitySettings(page as never, watch, timeOrigin, (s) => marks.push(s)),
  };
}

function createRealm() {
  const owner = { getSettings: vi.fn(() => ({ outline: { opacity: 0.8 } })) };
  return {
    owner,
    present: false,
    performance: { timeOrigin },
    location: new URL(watch),
    URLSearchParams,
    window: { __ytChatOverlay: undefined as typeof owner | undefined },
    get document() {
      return {
        querySelector: () => (this.present ? { isConnected: true } : null),
      };
    },
  };
}

describe('installed opacity settings owner readiness', () => {
  it('reads the published owner once on the original watch and disposes its handle', async () => {
    const fixture = setup((realm) => realm.location.searchParams.set('t', '10'));
    await expect(fixture.read()).resolves.toEqual({
      settings: { outline: { opacity: 0.8 } },
      timeOrigin,
    });
    expect(fixture.realm.owner.getSettings).toHaveBeenCalledOnce();
    expect(fixture.dispose).toHaveBeenCalledOnce();
    expect(fixture.waitForFunction.mock.calls[0]).toHaveLength(3);
    expect(fixture.waitForFunction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ timeOrigin, videoId: 'first' }),
      { timeout: 20_000 }
    );
    expect(fixture.marks).toEqual([
      'wait-for-original-opacity-owner',
      'read-original-opacity-settings',
    ]);
  });

  it.each([
    ['same-document watch navigation', (realm) => realm.location.searchParams.set('v', 'second')],
    ['different document', (realm) => realm.performance.timeOrigin++],
    ['retired opener', (realm) => (realm.present = false)],
    ['replaced owner', (realm) => (realm.window.__ytChatOverlay = { getSettings: vi.fn() })],
    ['retired owner', (realm) => (realm.window.__ytChatOverlay = undefined)],
  ] satisfies readonly [string, (realm: ReturnType<typeof createRealm>) => void][])(
    'rejects a stale observation after %s',
    async (_name, change) => {
      const fixture = setup(change);
      await expect(fixture.read()).rejects.toThrow('owner or watch changed');
      expect(fixture.realm.owner.getSettings).not.toHaveBeenCalled();
      expect(fixture.dispose).toHaveBeenCalledOnce();
    }
  );

  it('rejects navigation before the owner becomes available', async () => {
    const fixture = setup();
    fixture.realm.location.searchParams.set('v', 'second');
    await expect(fixture.read()).rejects.toThrow('watch changed');
    expect(fixture.realm.owner.getSettings).not.toHaveBeenCalled();
    expect(fixture.dispose).not.toHaveBeenCalled();
  });

  it('propagates expiry without reading settings when the owner never becomes ready', async () => {
    const fixture = setup();
    fixture.waitForFunction.mockRejectedValueOnce(new Error('TimeoutError'));
    await expect(fixture.read()).rejects.toThrow('TimeoutError');
    expect(fixture.realm.owner.getSettings).not.toHaveBeenCalled();
    expect(fixture.dispose).not.toHaveBeenCalled();
  });
});
