// SPDX-License-Identifier: MIT

import type { OverlaySettings } from '@app-types';
import { Overlay } from '@app/overlay';
import { getActiveLanguage, resolveActiveLanguage } from '@i18n/index';
import { ObservabilityReporter } from '@util/observability';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

function makeSettings(overrides: Partial<OverlaySettings> = {}): OverlaySettings {
  return {
    enabled: true,
    danmakuMode: 'scroll' as const,
    speedPxPerSec: 250,
    fontSize: 32,
    opacity: 1,
    superChatOpacity: 0.95,
    safeTop: 0,
    safeBottom: 0,
    maxConcurrentMessages: 300,
    allowShortTextMessages: false,
    minTextLength: 1,
    logLevel: 'warn' as const,
    showAuthor: {
      normal: false,
      member: true,
      moderator: true,
      owner: true,
      verified: true,
      superChat: true,
    },
    colors: {
      normal: '#FFFFFF',
      member: '#0F9D58',
      moderator: '#5E84F1',
      owner: '#FFD600',
      verified: '#AAAAAA',
    },
    outline: { enabled: true, widthPx: 2, opacity: 0.7 },
    laneSpacing: 1,
    showDebugOverlay: false,
    ignoreReducedMotion: false,
    authorRateLimit: 'normal' as const,
    backlogMaxRate: 10,
    backlogSpeedMultiplier: 1,
    backlogMode: 'playback' as const,
    backlogRecentMinutes: 5,
    backlogOpacityMultiplier: 0.5,
    depthLayersEnabled: false,
    depthNearSpeedMul: 1.2,
    depthFarSpeedMul: 0.8,
    depthFarOpacityMul: 0.6,
    modOwnerDurationMultiplier: 1.5,
    showSuperChatAmount: true,
    fontWeight: 'bold' as const,
    fontFamily: "'YouTube Sans', 'Roboto', 'Arial', sans-serif",
    preserveUserColor: true,
    superChatMaxBodyLines: 3,
    membershipMaxBodyLines: 2,
    fadeDurationMs: 300,
    minPollIntervalMs: 1000,
    maxPollIntervalMs: 10000,
    language: 'en' as const,
    translationEnabled: false,
    translationService: 'auto' as const,
    translationSource: 'auto' as const,
    translationTarget: 'en' as const,
    translationMode: 'dual' as const,
    exitPaddingPx: 50,
    scrollDurationMinMs: 3000,
    scrollDurationMaxMs: 15000,
    topBottomDurationMs: 5000,
    queueMaxSize: 500,
    backgroundQueueMax: 200,
    maxMessageAgeMs: 30000,
    headwayGapRatio: 0.3,
    emojiCacheMb: 20,
    photoCacheMb: 10,
    stickerCacheMb: 5,
    textCacheMb: 5,
    translationBatchSize: 5,
    emojiFetchLimit: 20,
    failedEmojiRetryMins: 5,
    burstSampleWindow: 60,
    burstElevatedThreshold: 5,
    burstHighThreshold: 15,
    burstExtremeThreshold: 30,
    backlogInjectionMax: 50,
    backlogDensityRampMs: 5000,
    livePollFallbackMs: 2000,
    livePollFailureLimit: 5,
    speedBoostThreshold: 2,
    backlogPauseThreshold: 0.3,
    backlogResumeThreshold: 0.1,
    activityTimeoutMs: 60000,
    staggerMaxDelayMs: 100,
    staggerMediumDelayMs: 50,
    emojiFetchTimeoutMs: 5000,
    backlogDensityRampMaxMs: 10000,
    backlogInjectionRateMin: 1,
    speedBoostMax: 1,
    speedBoostDenom: 2,
    backlogToggleCooldownMs: 2000,
    replayPrefetchPages: 50,
    replayBatchLimit: 50,
    ...overrides,
  } as OverlaySettings;
}

async function createOverlayWithPlayer(): Promise<Overlay> {
  const player = document.createElement('div');
  player.id = 'movie_player';
  Object.defineProperties(player, {
    offsetWidth: { configurable: true, value: 1280 },
    offsetHeight: { configurable: true, value: 720 },
  });
  player.getBoundingClientRect = () =>
    ({ width: 1280, height: 720, top: 0, left: 0, right: 1280, bottom: 720 }) as DOMRect;
  document.body.appendChild(player);

  const overlay = new Overlay();
  await expect(overlay.create(makeSettings())).resolves.toBe(true);
  return overlay;
}

function spaceKey(
  options: KeyboardEventInit = {},
  type: 'keydown' | 'keyup' = 'keydown'
): KeyboardEvent {
  return new KeyboardEvent(type, {
    code: 'Space',
    key: ' ',
    bubbles: true,
    composed: true,
    cancelable: true,
    ...options,
  });
}

function getLiveRegionMessages(): HTMLParagraphElement[] {
  return Array.from(
    document.querySelectorAll<HTMLParagraphElement>('.yt-live-chat-overlay-live-region p')
  );
}

describe('Overlay', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('constructs without throwing', () => {
    expect(() => new Overlay()).not.toThrow();
  });

  it('getDimensions returns null before create', () => {
    const overlay = new Overlay();
    expect(overlay.getDimensions()).toBeNull();
  });

  it('getContainer returns null before create', () => {
    const overlay = new Overlay();
    expect(overlay.getContainer()).toBeNull();
  });

  it('does not mount after its real player lookup is cancelled', async () => {
    vi.useFakeTimers();
    let width = 0;
    const player = document.createElement('div');
    player.id = 'movie_player';
    Object.defineProperties(player, {
      offsetWidth: { get: () => width },
      offsetHeight: { value: 100 },
    });
    document.body.append(player);
    const overlay = new Overlay();
    const controller = new AbortController();
    const creation = overlay.create(makeSettings(), controller.signal);
    const aborted = expect(creation).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    overlay.destroy();
    await aborted;
    width = 100;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(overlay.getContainer()).toBeNull();
    expect(player.querySelector('#yt-live-chat-overlay')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('updateSettings does not throw before overlay is created', () => {
    const overlay = new Overlay();
    expect(() => overlay.updateSettings(makeSettings())).not.toThrow();
  });

  it('toggles user pause state and notifies callbacks', () => {
    const overlay = new Overlay();
    const cb = vi.fn();
    const unsub = overlay.onUserPauseChanged(cb);

    expect(overlay.getUserPauseState()).toBe(false);
    const result = overlay.toggleUserPause();
    expect(result).toBe(true);
    expect(overlay.getUserPauseState()).toBe(true);
    expect(cb).toHaveBeenCalledWith(true);

    overlay.toggleUserPause();
    expect(cb).toHaveBeenCalledWith(false);

    unsub();
    overlay.toggleUserPause();
    expect(cb).toHaveBeenCalledTimes(2);
    overlay.destroy();
    expect(overlay.getUserPauseState()).toBe(false);
  });

  it('keeps Ctrl+Space independent of player shortcuts through destruction', async () => {
    const overlay = await createOverlayWithPlayer();
    const player = document.querySelector<HTMLElement>('#movie_player')!;
    const nativePause = vi.fn();
    const toggled = vi.fn();
    overlay.onUserPauseChanged(toggled);
    player.addEventListener('keydown', nativePause);
    try {
      expect(player.dispatchEvent(spaceKey({ ctrlKey: true }))).toBe(false);
      expect(nativePause).not.toHaveBeenCalled();
      expect(toggled).toHaveBeenLastCalledWith(true);
      expect(player.dispatchEvent(spaceKey({ ctrlKey: true, repeat: true }))).toBe(false);
      expect(toggled).toHaveBeenCalledTimes(1);
      expect(nativePause).not.toHaveBeenCalled();
      expect(player.dispatchEvent(spaceKey({ ctrlKey: true }))).toBe(false);
      expect(toggled).toHaveBeenLastCalledWith(false);
      expect(player.dispatchEvent(spaceKey())).toBe(true);
      expect(nativePause).toHaveBeenCalledTimes(1);
    } finally {
      overlay.destroy();
    }
    expect(player.dispatchEvent(spaceKey({ ctrlKey: true }))).toBe(true);
    expect(nativePause).toHaveBeenCalledTimes(2);
  });

  it('reserves only the Space release paired with a comment pause shortcut', async () => {
    const overlay = await createOverlayWithPlayer();
    const player = document.querySelector<HTMLElement>('#movie_player')!;
    const play = document.createElement('button');
    player.append(play);
    const onPlayerRelease = vi.fn();
    player.addEventListener('keyup', onPlayerRelease);
    try {
      for (const ctrlKey of [true, false]) {
        play.dispatchEvent(spaceKey({ ctrlKey: true }));
        expect(play.dispatchEvent(spaceKey({ ctrlKey }, 'keyup'))).toBe(false);
      }
      expect(overlay.getUserPauseState()).toBe(false);
      expect(onPlayerRelease).not.toHaveBeenCalled();

      // Pressing Control after a plain Space must leave the whole press with the player.
      play.dispatchEvent(spaceKey());
      expect(play.dispatchEvent(spaceKey({ ctrlKey: true, repeat: true }))).toBe(true);
      expect(play.dispatchEvent(spaceKey({ ctrlKey: true }, 'keyup'))).toBe(true);
      expect(onPlayerRelease).toHaveBeenCalledTimes(1);
      play.dispatchEvent(spaceKey({ ctrlKey: true }));
      window.dispatchEvent(new Event('blur'));
      expect(play.dispatchEvent(spaceKey({ ctrlKey: true }, 'keyup'))).toBe(true);
      play.dispatchEvent(spaceKey({ ctrlKey: true }));
    } finally {
      overlay.destroy();
    }
    expect(play.dispatchEvent(spaceKey({ ctrlKey: true }, 'keyup'))).toBe(true);
    expect(onPlayerRelease).toHaveBeenCalledTimes(3);
  });

  it('keeps one Ctrl+Space listener when recreating the overlay', async () => {
    const overlay = await createOverlayWithPlayer();
    try {
      document.body.dispatchEvent(spaceKey({ ctrlKey: true }));
      expect(overlay.getUserPauseState()).toBe(true);
      await expect(overlay.create(makeSettings())).resolves.toBe(true);
      expect(overlay.getContainer()?.textContent).toContain('Paused');
      const toggled = vi.fn();
      overlay.onUserPauseChanged(toggled);
      document.body.dispatchEvent(spaceKey({ ctrlKey: true }));
      expect(toggled).toHaveBeenCalledExactlyOnceWith(false);
    } finally {
      overlay.destroy();
    }
    expect(document.body.dispatchEvent(spaceKey({ ctrlKey: true }))).toBe(true);
  });

  it('leaves composition and editing shortcuts with the original target', async () => {
    const overlay = await createOverlayWithPlayer();
    const player = document.querySelector<HTMLElement>('#movie_player')!;
    const host = document.createElement('div');
    const input = document.createElement('input');
    host.attachShadow({ mode: 'open' }).append(input);
    const editor = document.createElement('div');
    editor.contentEditable = 'true';
    const child = document.createElement('span');
    editor.append(child);
    player.append(host, editor);
    const received = vi.fn();
    player.addEventListener('keydown', received);
    try {
      expect(input.dispatchEvent(spaceKey({ ctrlKey: true }))).toBe(true);
      expect(child.dispatchEvent(spaceKey({ ctrlKey: true }))).toBe(true);
      expect(player.dispatchEvent(spaceKey({ ctrlKey: true, isComposing: true }))).toBe(true);
      expect(player.dispatchEvent(spaceKey({ ctrlKey: true, metaKey: true }))).toBe(true);
      expect(player.dispatchEvent(spaceKey({ ctrlKey: true, altKey: true }))).toBe(true);
      expect(received).toHaveBeenCalledTimes(5);
      expect(overlay.getUserPauseState()).toBe(false);
    } finally {
      overlay.destroy();
    }
  });

  it('separates the pause badge from live diagnostics when toggled before or after pausing', async () => {
    const overlay = await createOverlayWithPlayer();
    const reporter = new ObservabilityReporter();
    try {
      const player = document.getElementById('movie_player')!;
      player.style.cssText = 'position: fixed; top: 0; right: 0; width: 320px; height: 180px';
      const container = overlay.getContainer()!;
      overlay.toggleUserPause();
      const badge = Array.from(container.children).find((child) => child.textContent === 'Paused')!;
      const original = badge.getBoundingClientRect();
      expect(original.height).toBeGreaterThan(0);

      reporter.setShowDebug(true);
      vi.spyOn(performance, 'now').mockReturnValue(1000);
      reporter.tick();
      const panel = document.getElementById('yt-chat-overlay-debug')!;
      expect(panel.textContent).toContain('Rcvd:');
      const debugSettings = makeSettings({ showDebugOverlay: true });
      overlay.updateSettings(debugSettings);
      const checkLayout = () => {
        const bounds = container.getBoundingClientRect();
        const label = badge.getBoundingClientRect();
        const hud = panel.getBoundingClientRect();
        expect(label.height).toBeGreaterThan(0);
        expect(label.bottom).toBeLessThanOrEqual(bounds.bottom);
        expect(label.left).toBeGreaterThanOrEqual(bounds.left);
        expect(label.right).toBeLessThanOrEqual(bounds.right);
        expect(label.top).toBeGreaterThanOrEqual(hud.bottom);
      };
      checkLayout();
      overlay.toggleUserPause();
      expect(badge.getBoundingClientRect().height).toBe(0);
      overlay.toggleUserPause();
      checkLayout();
      overlay.updateSettings(makeSettings());
      reporter.setShowDebug(false);
      expect(badge.getBoundingClientRect().top).toBe(original.top);
    } finally {
      reporter.destroy();
      overlay.destroy();
      vi.restoreAllMocks();
    }
  });

  it('shows the translated pause label when the user pauses the overlay', async () => {
    const player = document.createElement('div');
    player.id = 'movie_player';
    Object.defineProperties(player, {
      offsetWidth: { configurable: true, value: 1280 },
      offsetHeight: { configurable: true, value: 720 },
    });
    player.getBoundingClientRect = () =>
      ({ width: 1280, height: 720, top: 0, left: 0, right: 1280, bottom: 720 }) as DOMRect;
    document.body.appendChild(player);

    const overlay = new Overlay();
    await expect(overlay.create(makeSettings())).resolves.toBe(true);

    overlay.toggleUserPause();

    expect(overlay.getContainer()?.textContent).toContain('Paused');
    expect(overlay.getContainer()?.textContent).not.toContain('app.paused');
    overlay.destroy();
  });

  it('onDimensionsChanged returns unsubscribe function that works', () => {
    const overlay = new Overlay();
    const cb = vi.fn();
    const unsub = overlay.onDimensionsChanged(cb);
    expect(typeof unsub).toBe('function');
    unsub(); // Should not throw
  });

  it('updateLiveRegion does not throw when liveRegion is null', () => {
    const overlay = new Overlay();
    expect(() =>
      overlay.updateLiveRegion([{ id: '1', text: 'test message', kind: 'text' }])
    ).not.toThrow();
  });

  it('preserves repeated full messages with distinct IDs and announces paid context', async () => {
    const player = document.createElement('div');
    player.id = 'movie_player';
    Object.defineProperties(player, {
      offsetWidth: { configurable: true, value: 1280 },
      offsetHeight: { configurable: true, value: 720 },
    });
    player.getBoundingClientRect = () =>
      ({ width: 1280, height: 720, top: 0, left: 0, right: 1280, bottom: 720 }) as DOMRect;
    document.body.appendChild(player);

    const overlay = new Overlay();
    await expect(overlay.create(makeSettings())).resolves.toBe(true);
    vi.useFakeTimers();
    const repeatedText =
      'A full repeated message that must not be truncated at eighty characters '.repeat(2);
    overlay.updateLiveRegion([
      { id: 'one', text: repeatedText, kind: 'text', author: 'First author' },
      {
        id: 'two',
        text: repeatedText,
        kind: 'superchat',
        author: 'Second author',
        superChatAmount: '$5.00',
      },
    ]);
    vi.advanceTimersByTime(500);

    const announcements = Array.from(
      document.querySelectorAll<HTMLParagraphElement>('.yt-live-chat-overlay-live-region p')
    );
    expect(announcements).toHaveLength(2);
    expect(announcements[0]?.textContent).toContain(`First author — ${repeatedText}`);
    expect(announcements[1]?.textContent).toContain(
      `Super Chat — $5.00 — Second author — ${repeatedText}`
    );
    expect(announcements[1]?.dataset.messageId).toBe('two');

    overlay.updateLiveRegion([
      { id: 'one', text: 'Replacement text', kind: 'text', author: 'Updated author' },
    ]);
    vi.advanceTimersByTime(500);

    const updatedAnnouncements = Array.from(
      document.querySelectorAll<HTMLParagraphElement>('.yt-live-chat-overlay-live-region p')
    );
    expect(updatedAnnouncements).toHaveLength(2);
    expect(updatedAnnouncements[0]?.textContent).toBe('Updated author — Replacement text');

    overlay.destroy();
  });

  it('keeps distinct snapshots and the latest same-ID payload in one fixed window', async () => {
    vi.useFakeTimers();
    const overlay = await createOverlayWithPlayer();

    overlay.updateLiveRegion([{ id: 'first', text: 'original', kind: 'text', author: 'Author' }]);
    vi.advanceTimersByTime(250);
    overlay.updateLiveRegion([
      { id: 'second', text: 'second message', kind: 'text' },
      { id: 'first', text: 'replacement', kind: 'text', author: 'Updated author' },
    ]);
    vi.advanceTimersByTime(249);
    expect(getLiveRegionMessages()).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(
      getLiveRegionMessages().map((message) => [message.dataset.messageId, message.textContent])
    ).toEqual([
      ['first', 'Updated author — replacement'],
      ['second', 'second message'],
    ]);

    overlay.destroy();
  });

  it('flushes sustained snapshots every fixed window without timer starvation', async () => {
    vi.useFakeTimers();
    const overlay = await createOverlayWithPlayer();

    for (let window = 0; window < 3; window++) {
      overlay.updateLiveRegion([
        { id: `window-${window}-first`, text: 'first snapshot', kind: 'text' },
      ]);
      vi.advanceTimersByTime(250);
      overlay.updateLiveRegion([
        { id: `window-${window}-second`, text: 'second snapshot', kind: 'text' },
      ]);
      vi.advanceTimersByTime(250);
      expect(getLiveRegionMessages()).toHaveLength((window + 1) * 2);
    }

    overlay.destroy();
  });

  it('bounds pending snippets and keeps exactly the newest 30 live-region nodes', async () => {
    vi.useFakeTimers();
    const overlay = await createOverlayWithPlayer();
    const messages = Array.from({ length: 240 }, (_, index) => ({
      id: `bounded-${index}`,
      text: `message ${index}`,
      kind: 'text' as const,
    }));

    overlay.updateLiveRegion(messages);

    const state = overlay as unknown as {
      pendingLiveRegionMessages: Map<string, unknown>;
    };
    expect(state.pendingLiveRegionMessages.size).toBe(200);
    expect(state.pendingLiveRegionMessages.keys().next().value).toBe('bounded-40');

    vi.advanceTimersByTime(500);
    expect(getLiveRegionMessages().map((message) => message.dataset.messageId)).toEqual(
      Array.from({ length: 30 }, (_, index) => `bounded-${index + 210}`)
    );

    overlay.destroy();
  });

  it('discards pending live-region work when destroyed', async () => {
    vi.useFakeTimers();
    const overlay = await createOverlayWithPlayer();

    overlay.updateLiveRegion([{ id: 'reused', text: 'first lifecycle', kind: 'text' }]);
    vi.advanceTimersByTime(500);
    overlay.updateLiveRegion([{ id: 'stale', text: 'stale message', kind: 'text' }]);
    overlay.destroy();
    vi.advanceTimersByTime(500);

    expect(document.querySelector('.yt-live-chat-overlay-live-region')).toBeNull();
    const state = overlay as unknown as {
      pendingLiveRegionMessages: Map<string, unknown>;
    };
    expect(state.pendingLiveRegionMessages.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    await expect(overlay.create(makeSettings())).resolves.toBe(true);
    overlay.updateLiveRegion([{ id: 'reused', text: 'second lifecycle', kind: 'text' }]);
    vi.advanceTimersByTime(500);
    expect(getLiveRegionMessages().map((message) => message.textContent)).toEqual([
      'second lifecycle',
    ]);
    overlay.destroy();
  });

  it('localizes the log and announces language changes without replacing messages', async () => {
    vi.useFakeTimers();
    const previous = getActiveLanguage();
    const overlay = await createOverlayWithPlayer();
    try {
      overlay.updateLiveRegion([{ id: 'first', text: 'original', kind: 'text' }]);
      vi.advanceTimersByTime(500);
      const [message] = getLiveRegionMessages();
      const container = overlay.getContainer()!;
      const log = container.querySelector('[role="log"]');
      overlay.toggleUserPause();
      resolveActiveLanguage('ko');
      overlay.updateLanguage();
      expect(log?.getAttribute('aria-label')).toBe('채팅 메시지');
      expect(container.textContent).toContain('일시정지');
      overlay.toggleUserPause();
      resolveActiveLanguage('en');
      overlay.updateLanguage();
      expect(log?.getAttribute('aria-label')).toBe('Chat messages');
      overlay.toggleUserPause();
      expect(container.textContent).toContain('Paused');
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        'Interface language changed to English'
      );
      expect(message?.textContent).toBe('original');
      expect(getLiveRegionMessages()).toEqual([message]);
    } finally {
      resolveActiveLanguage(previous);
      overlay.destroy();
    }
  });

  it('updateLanguage does not throw when container is null', () => {
    const overlay = new Overlay();
    expect(() => overlay.updateLanguage()).not.toThrow();
  });

  it('destroy before create does not throw', () => {
    const overlay = new Overlay();
    expect(() => overlay.destroy()).not.toThrow();
  });

  it('create returns false when no player element found', async () => {
    const overlay = new Overlay();
    // The fixture has no YouTube player element, so findPlayerContainer returns null.
    const created = await overlay.create(makeSettings());
    expect(created).toBe(false);
    overlay.destroy();
  });

  it('double destroy is safe', () => {
    const overlay = new Overlay();
    overlay.destroy();
    expect(() => overlay.destroy()).not.toThrow();
    expect(overlay.getContainer()).toBeNull();
    expect(overlay.getDimensions()).toBeNull();
  });

  it('toggleUserPause cycles true/false', () => {
    const overlay = new Overlay();
    expect(overlay.toggleUserPause()).toBe(true);
    expect(overlay.toggleUserPause()).toBe(false);
    expect(overlay.toggleUserPause()).toBe(true);
  });

  it('onUserPauseChanged supports multiple subscribers', () => {
    const overlay = new Overlay();
    const cb1 = vi.fn();
    const cb2 = vi.fn();
    overlay.onUserPauseChanged(cb1);
    overlay.onUserPauseChanged(cb2);

    overlay.toggleUserPause();
    expect(cb1).toHaveBeenCalledWith(true);
    expect(cb2).toHaveBeenCalledWith(true);
  });
});
