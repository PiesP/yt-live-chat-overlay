// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * VideoPauseController
 *
 * Manages video pause/play event listeners for the overlay runtime.
 * Synchronizes playback state on bind. When a player container is
 * available, its DOM mutations schedule a debounced check for a new video.
 *
 * Also handles 'waiting' (buffering) and 'playing' (resume from buffer)
 * events to prevent message accumulation during network stalls.
 */

import type { Pauseable } from '@app-types';
import { clearSafeTimeout } from '@piesp/browser-core/async';
import { findElementMatch, PLAYER_CONTAINER_SELECTORS, VIDEO_SELECTORS } from '@util/dom';
import { createLogger } from '@util/logging';

const log = createLogger('VideoPauseController');

const REBIND_DEBOUNCE_MS = 100;

interface VideoPauseCallbacks {
  pauseable: Pauseable;
  isDisposed: () => boolean;
}

export class VideoPauseController {
  private videoPauseCleanup: (() => void) | null = null;
  private rebindTimer: ReturnType<typeof setTimeout> | null = null;

  start(callbacks: VideoPauseCallbacks): void {
    // Clean up any previous observer/listeners from a prior start() call
    this.videoPauseCleanup?.();
    let currentVideo = findElementMatch<HTMLVideoElement>(VIDEO_SELECTORS)?.element;
    let waiting = false;
    let lastPaused: boolean | undefined;

    const syncPause = (): void => {
      if (!currentVideo || callbacks.isDisposed()) return;
      const inPiP = document.pictureInPictureElement === currentVideo;
      const paused = currentVideo.paused || waiting || inPiP;
      // Each native playback event in PiP must reaffirm the page pause. Outside
      // PiP, coalesce duplicate states so play and playing cannot drain twice.
      if (!inPiP && paused === lastPaused) return;
      lastPaused = paused;
      callbacks.pauseable.setPaused(paused);
    };

    const handleWaiting = (): void => {
      waiting = true;
      syncPause();
    };

    const handlePlaying = (): void => {
      waiting = false;
      syncPause();
    };

    let videoListeners: AbortController | null = null;
    const attachListeners = (video: HTMLVideoElement): void => {
      videoListeners?.abort();
      videoListeners = new AbortController();
      const { signal } = videoListeners;
      video.addEventListener('pause', syncPause, { signal });
      video.addEventListener('play', syncPause, { signal });
      video.addEventListener('waiting', handleWaiting, { signal });
      video.addEventListener('playing', handlePlaying, { signal });
      video.addEventListener('enterpictureinpicture', syncPause, { signal });
      video.addEventListener('leavepictureinpicture', syncPause, { signal });

      // Seed a stall when the bound video already has a current frame but
      // lacks future data. Buffering events from the previous video expire.
      lastPaused = undefined;
      waiting = !video.paused && video.readyState === HTMLMediaElement.HAVE_CURRENT_DATA;
      syncPause();
    };

    const detachListeners = (): void => {
      videoListeners?.abort();
      videoListeners = null;
    };

    const scheduleRebind = (): void => {
      if (this.rebindTimer) return;
      this.rebindTimer = setTimeout(() => {
        this.rebindTimer = null;
        rebindVideo();
      }, REBIND_DEBOUNCE_MS);
    };

    if (currentVideo) {
      attachListeners(currentVideo);
    } else {
      log.debug('app.video.no-element');
    }

    const rebindVideo = (): void => {
      const nextVideo = findElementMatch<HTMLVideoElement>(VIDEO_SELECTORS)?.element;
      if (nextVideo && nextVideo !== currentVideo) {
        currentVideo = nextVideo;
        attachListeners(currentVideo);
        log.debug('app.video.rebound-listeners');
      }
    };

    const playerContainer =
      findElementMatch<HTMLElement>(PLAYER_CONTAINER_SELECTORS)?.element ?? null;

    if (playerContainer) {
      // Guard: disconnect any observer from a prior start() call
      if (this.videoPauseCleanup) {
        this.videoPauseCleanup();
        this.videoPauseCleanup = null;
      }
      const observer = new MutationObserver(() => scheduleRebind());
      observer.observe(playerContainer, { childList: true, subtree: true });

      this.videoPauseCleanup = () => {
        this.rebindTimer = clearSafeTimeout(this.rebindTimer);
        detachListeners();
        observer.disconnect();
        this.videoPauseCleanup = null;
      };
    } else {
      this.videoPauseCleanup = () => {
        detachListeners();
        this.videoPauseCleanup = null;
      };
    }
  }

  stop(): void {
    this.videoPauseCleanup?.();
  }
}
