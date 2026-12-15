// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * ReplayChatDriver owns independent replay display and I/O timing.
 * ReplayChatSource is the runtime port backed by a composed ChatSession.
 */

import type { ChatMessage, OverlaySettings } from '@app-types';
import { type ChatEvent, extractChatEvents } from '@chat/message-parser';
import { ReplayBuffer } from '@chat/replay-buffer';
import {
  ChatSession,
  type ReplayChatSessionOperations,
  type ScheduledChatSessionDriver,
  type ChatHealthSnapshot,
  type ChatSourceStartStatus,
  type PlaybackSnapshot,
} from '@chat/source-base';
import type { ReplayChatPort } from '@chat/source-contracts';
import type { ChatBootstrapData } from '@chat/youtube/api';
import { fetchReplayChat, type LiveChatPayload } from '@chat/youtube/api';
import {
  extractPlayerSeekContinuation,
  extractReplayContinuation,
  type InnertubeContinuationData,
} from '@chat/youtube/continuation';
import { clearSafeTimeout } from '@piesp/browser-core/async';
import { isAbortError, throwIfAborted } from '@piesp/browser-core/error';
import { findElementMatch, VIDEO_SELECTORS } from '@util/dom';
import { createLogger } from '@util/logging';

const log = createLogger('ReplayChatSource');

const REPLAY_FETCH_MIN_DELTA_MS = 1000;
const REPLAY_CONSECUTIVE_FAILURE_LIMIT = 5;
const REPLAY_FAILURE_BACKOFF_MS = 5000;
const REPLAY_TOTAL_FAILURE_LIMIT = 15; // 3 backoff cycles before re-initialization
const REPLAY_PREFETCH_WINDOW_MS = 5000;
const BACKGROUND_FETCH_INTERVAL_MS = 1000;
const REPLAY_PREFETCH_MIN_INTERVAL_MS = 250;
const REPLAY_FLUSH_BATCH_SIZE = 5;
const REPLAY_PREFETCH_TARGET_HORIZON_MS = 30_000;
const REPLAY_PREFETCH_RESUME_HORIZON_MS = 12_000;
// Stop one maximum-sized extracted page before ReplayBuffer's 3,000-message
// hard limit. A larger-than-budget byte page is still trimmed at the buffer's
// far-future edge because the endpoint does not expose byte-sized pagination.
const REPLAY_PREFETCH_MAX_MESSAGES = 2000;
const REPLAY_PREFETCH_RESUME_MESSAGES = 1000;
const REPLAY_PREFETCH_MAX_BYTES = 6 * 1024 * 1024;
const REPLAY_PREFETCH_RESUME_BYTES = 3 * 1024 * 1024;
/** Maximum replay request duration before the cooperative loop can recover. */
const REPLAY_FETCH_TIMEOUT_MS = 20_000;
// replayPrefetchPages — read from this.session.getSettings()

type ReplayMode = 'playerSeek' | 'continuation';

class ReplayChatDriver implements ScheduledChatSessionDriver {
  readonly scheduling = 'independent' as const;
  constructor(
    private readonly session: ReplayChatSessionOperations,
    private readonly getOnSeek: () => (() => void) | undefined,
    private readonly getOnLateDrop: () => ((count: number) => void) | undefined
  ) {}
  // replayBatchLimit — read from this.session.getSettings()

  private replayMode: ReplayMode | null = null;
  private replayPlayerSeekContinuation: InnertubeContinuationData | null = null;
  private replayContinuation: InnertubeContinuationData | null = null;
  private replayFallbackLastOffsetMs = -1;
  private lastReplayRequestedOffsetMs = -REPLAY_FETCH_MIN_DELTA_MS;
  private replayConsecutiveFailures = 0;
  private replayTotalFailuresSinceSuccess = 0;
  private replayNextAllowedFetchAt = 0;
  private replayBuffer = new ReplayBuffer();
  private seekListenerCleanup: (() => void) | null = null;
  private seekVideo: HTMLVideoElement | null = null;
  private seekSignal: AbortSignal | null = null;
  private seekListenerRebindAt = 0;
  private seekAbortController: AbortController | null = null;
  private seekGeneration = 0;
  private cooperativeLoopTimer: ReturnType<typeof setTimeout> | null = null;
  private displayLoopTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeDisplayLoop: (() => void) | null = null;
  private cooperativeLoopRunning = false;
  private cooperativeLoopGeneration = 0;
  private replayRequestQueue: Promise<void> | null = null;
  private activeReplayRequestController: AbortController | null = null;
  private prefetchContinuation: InnertubeContinuationData | null = null;
  private prefetchPagesFetched = 0;
  private prefetchMode: ReplayMode | null = null;
  private prefetchBackoffUntil = 0;
  private prefetchNextAllowedAt = 0;
  private prefetchGeneration = 0;
  private prefetchBudgetSuspended = false;
  /** Drain reached replay messages for the runtime's visibility backlog. */
  drainPendingMessages(): ChatMessage[] {
    const playback = this.session.getPlaybackSnapshot();
    if (
      !playback ||
      playback.paused ||
      (this.session.paused && !this.session.isVisibilityOnlyPause())
    ) {
      return [];
    }
    // Use the same due-time and late-drop policy as normal display. Prefetch
    // remains buffered even though the backlog controller does not inspect
    // videoOffsetMs before handing a message to the renderer.
    const batch = this.replayBuffer.flushUpTo(playback.offsetMs, this.replayBuffer.messageCount);
    this.reportLateDrops();
    return batch;
  }

  seed(signal?: AbortSignal): Promise<boolean> {
    return this.initializeReplaySession(signal);
  }

  launch(signal?: AbortSignal): void {
    this.startCooperativeLoop(signal);
    this.installSeekListeners(signal);
  }

  isObserverAlive(): boolean {
    return this.cooperativeLoopRunning && this.session.canDeliver;
  }

  isInBackoff(): boolean {
    return Date.now() < this.replayNextAllowedFetchAt;
  }

  reset(): void {
    this.resetReplayState();
  }

  // ── Independent display and network schedulers ──────────────────────────

  /**
   * Start independent display and network schedulers. Display timing never
   * awaits replay I/O, while the network scheduler starts at most one cycle at
   * a time and requestReplayPayload serializes seek and background requests.
   */
  private startCooperativeLoop(signal?: AbortSignal): void {
    this.stopCooperativeLoop();

    // Prefetch not seeded yet — seeded after the first successful main poll
    // so prefetchContinuation starts from the NEXT page, not the current one.
    this.stopPrefetch();

    this.cooperativeLoopRunning = true;
    const gen = ++this.cooperativeLoopGeneration;

    const displayTick = (): void => {
      if (signal?.aborted || gen !== this.cooperativeLoopGeneration) {
        this.displayLoopTimer = null;
        return;
      }

      if (this.session.paused) {
        this.session.markActivity();
      }

      const playback = this.session.getPlaybackSnapshot();
      const isPlaying = playback && !playback.paused;
      if (!this.session.paused && isPlaying) {
        this.session.markActivity();
        this.flushReplayBuffer(playback);
      }

      const hasPendingFlushes = !this.replayBuffer.isEmpty;
      const videoPaused = playback?.paused ?? true;
      const adaptiveDelay =
        hasPendingFlushes && !this.session.paused && !videoPaused
          ? 16
          : BACKGROUND_FETCH_INTERVAL_MS;

      if (!signal?.aborted && gen === this.cooperativeLoopGeneration) {
        this.displayLoopTimer = setTimeout(displayTick, adaptiveDelay);
      }
    };

    this.wakeDisplayLoop = () => {
      if (signal?.aborted || gen !== this.cooperativeLoopGeneration) return;
      this.displayLoopTimer = clearSafeTimeout(this.displayLoopTimer);
      this.displayLoopTimer = setTimeout(displayTick, 0);
    };

    const networkTick = async (): Promise<void> => {
      if (signal?.aborted || gen !== this.cooperativeLoopGeneration) {
        this.cooperativeLoopRunning = false;
        this.cooperativeLoopTimer = null;
        return;
      }

      if (Date.now() >= this.seekListenerRebindAt) {
        this.installSeekListeners(signal);
      }

      try {
        await this.runNetworkCycle(gen, signal);
      } catch (error: unknown) {
        if (!isAbortError(error)) {
          log.debug('chat.replay.fetch-failed', { error: String(error) });
        }
      }

      if (!signal?.aborted && gen === this.cooperativeLoopGeneration) {
        const playback = this.session.getPlaybackSnapshot();
        const delay = this.canFetchForPlayback(playback)
          ? this.session.isVisibilityOnlyPause()
            ? BACKGROUND_FETCH_INTERVAL_MS
            : REPLAY_PREFETCH_MIN_INTERVAL_MS
          : BACKGROUND_FETCH_INTERVAL_MS;
        this.cooperativeLoopTimer = setTimeout(networkTick, delay);
      }
    };

    this.displayLoopTimer = setTimeout(displayTick, 0);
    this.cooperativeLoopTimer = setTimeout(networkTick, 0);
  }

  private async runNetworkCycle(gen: number, signal?: AbortSignal): Promise<void> {
    const playback = this.session.getPlaybackSnapshot();
    if (!this.canFetchForPlayback(playback) || !this.hasReplayFetchDemand(signal, playback)) {
      return;
    }

    let mainPollSucceeded = false;
    if (this.replayMode === 'playerSeek') {
      mainPollSucceeded = await this.pollPlayerSeekReplay(playback, signal);
    } else if (this.replayMode === 'continuation') {
      // The seek owns the sequential token until its immediate fetch settles.
      if (this.seekAbortController) return;
      mainPollSucceeded = await this.pollContinuationReplay(playback.offsetMs, signal);
    }

    if (signal?.aborted || gen !== this.cooperativeLoopGeneration) return;

    // A pause or large playback jump may occur while the request is in flight.
    // Re-read playback and resource demand before starting another request.
    const currentPlayback = this.session.getPlaybackSnapshot();
    if (
      !this.canFetchForPlayback(currentPlayback) ||
      !this.hasReplayFetchDemand(signal, currentPlayback)
    ) {
      return;
    }

    if (mainPollSucceeded) {
      if (!this.prefetchMode && this.replayMode === 'playerSeek') {
        this.startPrefetch();
      }
      return;
    }

    const prefetchContinuation = this.prefetchContinuation;
    if (!prefetchContinuation || !this.shouldPrefetch(Date.now(), signal, currentPlayback)) return;

    const prefetchGeneration = this.prefetchGeneration;
    this.prefetchNextAllowedAt = Date.now() + REPLAY_PREFETCH_MIN_INTERVAL_MS;
    try {
      const payload = await this.requestReplayPayload(prefetchContinuation, signal);
      if (signal?.aborted || gen !== this.cooperativeLoopGeneration) return;
      if (!this.isPrefetchGenerationCurrent(prefetchGeneration)) return;
      if (!payload) {
        this.prefetchContinuation = null;
        return;
      }

      const latestPlayback = this.session.getPlaybackSnapshot();
      const minimumOffsetMs = Math.max(
        0,
        (latestPlayback?.offsetMs ?? currentPlayback.offsetMs) - REPLAY_PREFETCH_WINDOW_MS
      );
      const events = extractChatEvents(
        payload.actions,
        this.session.getSettings,
        undefined,
        this.session.isKnownReplacementTarget
      );
      this.appendReplayEvents(events, minimumOffsetMs);
      this.session.markActivity();
      this.prefetchContinuation = extractPlayerSeekContinuation(payload.continuations);
      this.prefetchPagesFetched += 1;
    } catch (error: unknown) {
      if (!this.isPrefetchGenerationCurrent(prefetchGeneration)) return;
      if (isAbortError(error)) {
        this.prefetchContinuation = null;
      } else {
        log.debug('chat.replay.prefetch-failed', { error: String(error) });
        this.prefetchBackoffUntil = Date.now() + REPLAY_FAILURE_BACKOFF_MS;
      }
    }
  }

  private canFetchForPlayback(playback: PlaybackSnapshot | null): playback is PlaybackSnapshot {
    return Boolean(
      playback && !playback.paused && (!this.session.paused || this.session.isVisibilityOnlyPause())
    );
  }

  private shouldPrefetch(
    now: number,
    signal?: AbortSignal,
    playback = this.session.getPlaybackSnapshot()
  ): boolean {
    if (!this.prefetchContinuation) return false;
    if (
      !this.hasReplayFetchDemand(signal, playback) ||
      this.prefetchPagesFetched >= this.session.getSettings().replayPrefetchPages ||
      now < this.prefetchBackoffUntil ||
      now < this.prefetchNextAllowedAt
    ) {
      return false;
    }

    return true;
  }

  private hasReplayFetchDemand(
    signal?: AbortSignal,
    playback = this.session.getPlaybackSnapshot()
  ): boolean {
    if (
      signal?.aborted ||
      playback?.paused ||
      (this.session.paused && !this.session.isVisibilityOnlyPause())
    ) {
      return false;
    }

    const horizonMs = playback ? this.replayBuffer.aheadHorizonMs(playback.offsetMs) : 0;
    const atHighWater =
      horizonMs >= REPLAY_PREFETCH_TARGET_HORIZON_MS ||
      this.replayBuffer.messageCount >= REPLAY_PREFETCH_MAX_MESSAGES ||
      this.replayBuffer.estimatedByteSize >= REPLAY_PREFETCH_MAX_BYTES;
    if (atHighWater) {
      this.prefetchBudgetSuspended = true;
      return false;
    }

    if (this.prefetchBudgetSuspended) {
      const belowResumeWater =
        horizonMs <= REPLAY_PREFETCH_RESUME_HORIZON_MS &&
        this.replayBuffer.messageCount <= REPLAY_PREFETCH_RESUME_MESSAGES &&
        this.replayBuffer.estimatedByteSize <= REPLAY_PREFETCH_RESUME_BYTES;
      if (!belowResumeWater) return false;
      this.prefetchBudgetSuspended = false;
    }

    return true;
  }

  private isPrefetchGenerationCurrent(generation: number): boolean {
    return generation === this.prefetchGeneration;
  }

  private stopCooperativeLoop(): void {
    this.cooperativeLoopGeneration++;
    this.cooperativeLoopTimer = clearSafeTimeout(this.cooperativeLoopTimer);
    this.displayLoopTimer = clearSafeTimeout(this.displayLoopTimer);
    this.wakeDisplayLoop = null;
    this.cooperativeLoopRunning = false;
    this.clearSeekListener();
  }

  /** Release the listener closure and session signal after detaching. */
  private clearSeekListener(): void {
    const cleanup = this.seekListenerCleanup;
    this.seekListenerCleanup = null;
    this.seekVideo = null;
    this.seekSignal = null;
    this.seekListenerRebindAt = 0;
    cleanup?.();
  }

  /** Reset prefetch state — cooperative loop will skip the prefetch step. */
  private stopPrefetch(): void {
    this.prefetchGeneration++;
    this.prefetchContinuation = null;
    this.prefetchPagesFetched = 0;
    this.prefetchMode = null;
    this.prefetchBackoffUntil = 0;
    this.prefetchNextAllowedAt = 0;
    this.prefetchBudgetSuspended = false;
  }

  /**
   * Initialize prefetch state from current shared continuations.
   * The cooperative loop picks this up on its next tick.
   */
  private startPrefetch(): void {
    this.stopPrefetch();
    if (this.replayMode !== 'playerSeek') return;

    this.prefetchContinuation = this.replayPlayerSeekContinuation;
    this.prefetchPagesFetched = 0;
    this.prefetchMode = this.replayMode;
    this.prefetchBackoffUntil = 0;
  }

  // ── Seek listeners ──────────────────────────────────────────────────────

  private installSeekListeners(signal?: AbortSignal): void {
    const el = findElementMatch<HTMLVideoElement>(VIDEO_SELECTORS);
    const video = el?.element ?? null;
    this.seekListenerRebindAt = Date.now() + BACKGROUND_FETCH_INTERVAL_MS;
    if (video && video === this.seekVideo && this.seekListenerCleanup) return;

    this.clearSeekListener();
    this.seekListenerRebindAt = Date.now() + BACKGROUND_FETCH_INTERVAL_MS;
    if (!video) return;
    this.seekSignal = signal ?? null;
    this.seekVideo = video;
    const onSeeked = (): void => {
      if (signal?.aborted) return;
      const offsetMs = Math.max(0, Math.floor(video.currentTime * 1000));
      this.handleSeeked(offsetMs);
    };
    video.addEventListener('seeked', onSeeked);
    this.seekListenerCleanup = () => {
      video.removeEventListener('seeked', onSeeked);
    };
  }

  private handleSeeked(offsetMs: number): void {
    // If the session was already stopped, callback is null and all downstream
    // operations (flushReplayBuffer, startPrefetch, pollContinuationReplay)
    // will no-op. Bail out early to avoid unnecessary async work.
    if (!this.session.canDeliver) return;

    // A seek clears delivery history and the buffer. Messages at the last
    // observed offset are due again, even when the chain has already ended.
    const shouldRestartContinuation =
      this.replayMode === 'continuation' && offsetMs <= this.replayFallbackLastOffsetMs;

    // Increment seek generation — cancels any in-flight seek from a prior seek.
    const gen = ++this.seekGeneration;

    // End stale background I/O before queueing the seek request. The request
    // queue still guarantees one active network operation at a time, while a
    // normal fetch abort settles promptly instead of delaying seek recovery
    // until the request timeout.
    this.activeReplayRequestController?.abort();

    // Abort the previous seek's in-flight fetch (if any), then create a fresh
    // AbortController for this seek.  Compose with the session-level signal
    // so the fetch is also cancelled on session stop.
    this.seekAbortController?.abort();
    this.seekAbortController = new AbortController();
    const seekSignal = this.seekSignal
      ? AbortSignal.any([this.seekAbortController.signal, this.seekSignal])
      : this.seekAbortController.signal;

    this.replayBuffer.clear();
    this.session.requestReplaySeek();
    this.lastReplayRequestedOffsetMs = offsetMs;
    this.replayConsecutiveFailures = 0;
    this.replayTotalFailuresSinceSuccess = 0;
    if (shouldRestartContinuation) {
      // Make the initial token the next poll target before requesting it. A
      // failed rewind must never resume the continuation from before the seek.
      this.replayContinuation = this.session.getBootstrap()?.initialContinuation ?? null;
      this.replayFallbackLastOffsetMs = -1;
      this.replayNextAllowedFetchAt = 0;
    }

    // Cancel in-flight prefetch — new one starts from seek position below.
    this.stopPrefetch();
    try {
      this.getOnSeek()?.();
    } catch (error: unknown) {
      log.warn('chat.replay.seek-callback-failed', { error: String(error) });
    }

    if (this.replayMode === 'playerSeek' && this.replayPlayerSeekContinuation) {
      void (async () => {
        try {
          if (gen !== this.seekGeneration) return;
          const seekSuccess = await this.fetchReplayPlayerSeek(offsetMs, seekSignal, gen);
          // Guard: if seekGeneration was incremented by a subsequent seek
          // during the fetch, discard stale data to avoid emitting messages
          // from an outdated seek position.
          if (gen !== this.seekGeneration) return;
          this.flushReplayBuffer();
          if (seekSuccess) {
            this.startPrefetch();
          }
        } catch (error: unknown) {
          if (!isAbortError(error)) {
            log.debug('chat.replay.seek-fetch-failed', { error: String(error) });
          }
        }
      })();
    } else if (this.replayMode === 'continuation') {
      void (async () => {
        try {
          if (gen !== this.seekGeneration) return;
          if (shouldRestartContinuation) {
            await this.restartContinuationReplay(offsetMs, seekSignal, gen);
          } else {
            await this.pollContinuationReplay(offsetMs, seekSignal, gen);
          }
        } catch (error: unknown) {
          if (!isAbortError(error)) {
            log.debug('chat.replay.continuation-failed', { error: String(error) });
          }
        } finally {
          if (gen === this.seekGeneration) this.seekAbortController = null;
        }
      })();
    }
  }

  // ── State management ────────────────────────────────────────────────────

  private resetReplayState(): void {
    // Invalidate every in-flight seek callback before aborting its request.
    // Abort is cooperative, so a promise may still settle after reset; the
    // generation guard must reject that late result even when the next
    // session starts with generation zero state.
    this.seekGeneration++;
    this.replayMode = null;
    this.replayPlayerSeekContinuation = null;
    this.replayContinuation = null;
    this.replayFallbackLastOffsetMs = -1;
    this.lastReplayRequestedOffsetMs = -REPLAY_FETCH_MIN_DELTA_MS;
    this.replayConsecutiveFailures = 0;
    this.replayTotalFailuresSinceSuccess = 0;
    this.replayNextAllowedFetchAt = 0;
    this.activeReplayRequestController?.abort();
    this.activeReplayRequestController = null;
    this.replayBuffer.clear();
    this.seekAbortController?.abort();
    this.seekAbortController = null;
    this.stopCooperativeLoop();
    this.stopPrefetch();
  }

  private async initializeReplaySession(signal?: AbortSignal): Promise<boolean> {
    const bootstrap = this.session.getBootstrap();
    if (!bootstrap) {
      return false;
    }

    this.resetReplayState();
    const generation = this.seekGeneration;

    try {
      const initialPayload = await this.requestReplayPayload(bootstrap.initialContinuation, signal);
      if (generation !== this.seekGeneration) {
        return false;
      }
      if (!initialPayload) {
        return false;
      }

      const playerSeekContinuation = extractPlayerSeekContinuation(initialPayload.continuations);
      if (playerSeekContinuation) {
        this.replayMode = 'playerSeek';
        this.replayPlayerSeekContinuation = playerSeekContinuation;

        const currentOffsetMs = this.session.getPlaybackSnapshot()?.offsetMs ?? 0;
        const seeded = await this.fetchReplayPlayerSeek(currentOffsetMs, signal, generation);
        if (generation !== this.seekGeneration) {
          return false;
        }
        this.flushReplayBuffer();
        return seeded;
      }

      const replayContinuation = extractReplayContinuation(initialPayload.continuations);
      if (!replayContinuation) {
        log.warn('chat.replay.no-seek-data');
        return false;
      }

      this.replayMode = 'continuation';
      this.replayContinuation = replayContinuation;

      const currentOffsetMs = this.session.getPlaybackSnapshot()?.offsetMs ?? 0;
      const minimumOffsetMs = Math.max(0, currentOffsetMs - REPLAY_PREFETCH_WINDOW_MS);
      this.replayFallbackLastOffsetMs = this.appendReplayEvents(
        extractChatEvents(
          initialPayload.actions,
          this.session.getSettings,
          undefined,
          this.session.isKnownReplacementTarget
        ),
        minimumOffsetMs
      );
      let batchesFetched = 0;
      while (
        this.replayContinuation &&
        this.replayFallbackLastOffsetMs < minimumOffsetMs &&
        batchesFetched < this.session.getSettings().replayBatchLimit &&
        this.hasReplayFetchDemand(signal, {
          offsetMs: currentOffsetMs,
          paused: false,
        })
      ) {
        throwIfAborted(signal);
        const fetched = await this.fetchNextReplayFallbackBatch(
          minimumOffsetMs,
          signal,
          generation
        );
        if (generation !== this.seekGeneration) {
          return false;
        }
        if (!fetched) break;
        batchesFetched += 1;
      }
      this.flushReplayBuffer();
      return true;
    } catch (error: unknown) {
      if (generation !== this.seekGeneration) {
        return false;
      }
      if (isAbortError(error)) {
        throw error;
      }

      log.info('chat.replay.init-failed', { error: String(error) });
      return false;
    }
  }

  // ── API helpers ─────────────────────────────────────────────────────────

  private async requestReplayPayload(
    continuation: InnertubeContinuationData,
    signal?: AbortSignal,
    playerOffsetMs?: number
  ): Promise<LiveChatPayload | null> {
    const previousRequest = this.replayRequestQueue;
    let releaseRequest!: () => void;
    const currentRequest = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    this.replayRequestQueue = previousRequest
      ? previousRequest.then(
          () => currentRequest,
          () => currentRequest
        )
      : currentRequest;

    try {
      if (previousRequest) {
        await previousRequest.catch(() => {});
      }
      throwIfAborted(signal);

      const timeoutSignal = AbortSignal.timeout(REPLAY_FETCH_TIMEOUT_MS);
      const requestController = new AbortController();
      this.activeReplayRequestController = requestController;
      const mergedSignal = AbortSignal.any(
        signal
          ? [signal, timeoutSignal, requestController.signal]
          : [timeoutSignal, requestController.signal]
      );
      try {
        const payload = await this.session.requestPayload(
          fetchReplayChat,
          continuation,
          playerOffsetMs,
          mergedSignal
        );
        mergedSignal.throwIfAborted();
        return payload;
      } catch (error: unknown) {
        if (
          timeoutSignal.aborted &&
          error === timeoutSignal.reason &&
          mergedSignal.reason === timeoutSignal.reason
        ) {
          log.warn('chat.replay.fetch-timeout', { timeoutMs: REPLAY_FETCH_TIMEOUT_MS });
        }
        throw error;
      } finally {
        if (this.activeReplayRequestController === requestController) {
          this.activeReplayRequestController = null;
        }
      }
    } finally {
      releaseRequest();
    }
  }

  /** Restart the sequential chain for seeks at or before its highest observed offset. */
  private async restartContinuationReplay(
    offsetMs: number,
    signal?: AbortSignal,
    generation = this.seekGeneration
  ): Promise<boolean> {
    const minimumOffsetMs = Math.max(0, offsetMs - REPLAY_PREFETCH_WINDOW_MS);
    const fetchedInitialPage = await this.fetchNextReplayFallbackBatch(
      minimumOffsetMs,
      signal,
      generation
    );
    if (generation !== this.seekGeneration || !fetchedInitialPage) return false;

    let batchesFetched = 0;
    while (
      this.replayContinuation &&
      this.replayFallbackLastOffsetMs < minimumOffsetMs &&
      batchesFetched < this.session.getSettings().replayBatchLimit
    ) {
      throwIfAborted(signal);
      const fetched = await this.fetchNextReplayFallbackBatch(minimumOffsetMs, signal, generation);
      if (generation !== this.seekGeneration) return false;
      if (!fetched) break;
      batchesFetched += 1;
    }

    this.flushReplayBuffer();
    return true;
  }

  /**
   * Flush messages whose video time has been reached.
   *
   * Each flush delivers at most five due messages. The display timer can
   * drain the remaining messages on subsequent ticks.
   */
  private flushReplayBuffer(playback = this.session.getPlaybackSnapshot()): void {
    if (!this.session.canDeliver || this.session.paused) return;
    // Async callers re-read video time after fetches and seeks. The display
    // loop passes its current snapshot to avoid a second DOM lookup per tick.
    if (!playback || playback.paused) return;

    const batch = this.replayBuffer.flushUpTo(playback.offsetMs, REPLAY_FLUSH_BATCH_SIZE);
    this.reportLateDrops();

    if (batch.length === 0) return;
    this.session.emitBatch(batch, false);
  }

  private reportLateDrops(): void {
    const count = this.replayBuffer.takeLateDropCount();
    if (count > 0) {
      try {
        this.getOnLateDrop()?.(count);
      } catch {
        // Observability must not interrupt replay delivery.
      }
    }
  }

  private appendReplayEvents(events: ChatEvent[], minimumOffsetMs: number): number {
    const highestOffsetMs = this.replayBuffer.appendEvents(events, minimumOffsetMs);
    if (!this.replayBuffer.isEmpty) {
      this.wakeDisplayLoop?.();
    }
    return highestOffsetMs;
  }

  // ── Fetch methods ───────────────────────────────────────────────────────

  private async fetchReplayPlayerSeek(
    offsetMs: number,
    signal?: AbortSignal,
    generation = this.seekGeneration
  ): Promise<boolean> {
    const continuation = this.replayPlayerSeekContinuation;
    if (!continuation) {
      return false;
    }

    try {
      const payload = await this.requestReplayPayload(continuation, signal, offsetMs);
      if (generation !== this.seekGeneration) return false;
      if (!payload) {
        this.recordReplayFailure();
        return false;
      }

      const nextPlayerSeekContinuation = extractPlayerSeekContinuation(payload.continuations);
      this.appendReplayEvents(
        extractChatEvents(
          payload.actions,
          this.session.getSettings,
          undefined,
          this.session.isKnownReplacementTarget
        ),
        Math.max(0, offsetMs - REPLAY_PREFETCH_WINDOW_MS)
      );
      this.replayPlayerSeekContinuation = nextPlayerSeekContinuation;
      this.lastReplayRequestedOffsetMs = offsetMs;

      this.replayConsecutiveFailures = 0;
      this.replayTotalFailuresSinceSuccess = 0;
      this.replayNextAllowedFetchAt = 0;

      return nextPlayerSeekContinuation !== null || payload.actions.length > 0;
    } catch (error: unknown) {
      if (isAbortError(error)) {
        throw error;
      }
      if (generation !== this.seekGeneration) return false;

      log.debug('chat.replay.player-seek-failed', { error: String(error) });
      this.recordReplayFailure();
      return false;
    }
  }

  private async fetchNextReplayFallbackBatch(
    minimumOffsetMs: number,
    signal?: AbortSignal,
    generation = this.seekGeneration
  ): Promise<boolean> {
    const continuation = this.replayContinuation;
    if (!continuation) {
      return false;
    }

    try {
      const payload = await this.requestReplayPayload(continuation, signal);
      if (generation !== this.seekGeneration || this.replayContinuation !== continuation) {
        return false;
      }
      if (!payload) {
        this.recordReplayFailure();
        return false;
      }

      const events = extractChatEvents(
        payload.actions,
        this.session.getSettings,
        undefined,
        this.session.isKnownReplacementTarget
      );
      const pageLastOffsetMs = this.appendReplayEvents(events, minimumOffsetMs);
      this.replayFallbackLastOffsetMs = Math.max(this.replayFallbackLastOffsetMs, pageLastOffsetMs);
      this.replayContinuation = extractReplayContinuation(payload.continuations);
      this.replayConsecutiveFailures = 0;
      this.replayTotalFailuresSinceSuccess = 0;
      this.replayNextAllowedFetchAt = 0;

      return this.replayContinuation !== null || events.length > 0;
    } catch (error: unknown) {
      if (isAbortError(error)) {
        throw error;
      }
      if (generation !== this.seekGeneration || this.replayContinuation !== continuation) {
        return false;
      }

      log.debug('chat.replay.continuation-request-failed', { error: String(error) });
      this.recordReplayFailure();
      return false;
    }
  }

  private recordReplayFailure(): void {
    this.replayConsecutiveFailures += 1;
    this.replayTotalFailuresSinceSuccess += 1;
    if (this.replayConsecutiveFailures >= REPLAY_CONSECUTIVE_FAILURE_LIMIT) {
      const backoffUntil = Date.now() + REPLAY_FAILURE_BACKOFF_MS;
      this.replayNextAllowedFetchAt = backoffUntil;
      this.replayConsecutiveFailures = 0;
      log.warn(
        `Replay fetch failed ${REPLAY_CONSECUTIVE_FAILURE_LIMIT} times consecutively; ` +
          `backing off for ${REPLAY_FAILURE_BACKOFF_MS}ms`
      );
    }
  }

  private needsReplaySessionRecovery(): boolean {
    return this.replayTotalFailuresSinceSuccess >= REPLAY_TOTAL_FAILURE_LIMIT;
  }

  // ── Poll methods (fetch and backoff) ───────

  private async pollPlayerSeekReplay(
    playback: PlaybackSnapshot,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (
      playback.paused ||
      Date.now() < this.replayNextAllowedFetchAt ||
      !this.shouldFetchReplayAtOffset(playback.offsetMs)
    ) {
      return false;
    }

    const fetched = await this.fetchReplayPlayerSeek(playback.offsetMs, signal);

    if (fetched) {
      return true;
    }

    // Re-initialize only after persistent failures across multiple
    // backoff cycles (REPLAY_TOTAL_FAILURE_LIMIT). Transient errors
    // are handled by recordReplayFailure's consecutive-failure backoff.
    if (!this.needsReplaySessionRecovery()) {
      return false;
    }

    log.warn(
      `Replay fetch failed ${REPLAY_TOTAL_FAILURE_LIMIT} total times; ` +
        're-initializing replay session'
    );

    const bootstrap = await this.session.refreshBootstrap(
      signal,
      (candidate) => candidate.isReplay
    );
    if (!bootstrap) {
      return false;
    }
    const initialized = await this.initializeReplaySession(signal);
    if (initialized) {
      this.startCooperativeLoop(signal);
      this.installSeekListeners(signal);
    }
    return initialized;
  }

  private shouldFetchReplayAtOffset(currentOffsetMs: number): boolean {
    if (this.replayMode !== 'playerSeek' || !this.replayPlayerSeekContinuation) {
      return false;
    }

    return currentOffsetMs - this.lastReplayRequestedOffsetMs >= REPLAY_FETCH_MIN_DELTA_MS;
  }

  private async pollContinuationReplay(
    currentOffsetMs: number,
    signal?: AbortSignal,
    generation = this.seekGeneration
  ): Promise<boolean> {
    if (Date.now() < this.replayNextAllowedFetchAt) {
      return false;
    }

    if (!this.replayContinuation) return false;

    // Fetch one sequential continuation page per network cycle. This keeps a
    // slow or empty continuation chain from monopolizing the scheduler, and
    // lets every subsequent cycle re-check pause and buffer demand.
    const minimumOffsetMs = Math.max(0, currentOffsetMs - REPLAY_PREFETCH_WINDOW_MS);
    throwIfAborted(signal);
    return this.fetchNextReplayFallbackBatch(minimumOffsetMs, signal, generation);
  }
}

/** Public replay source port. Session and driver lifetimes retire together. */
export class ReplayChatSource implements ReplayChatPort {
  readonly mode = 'replay' as const;
  private readonly session: ChatSession;
  private readonly driver: ReplayChatDriver;
  onSeek?: () => void;
  onLateDrop?: (count: number) => void;

  constructor(getSettings: () => Readonly<OverlaySettings>) {
    let driver: ReplayChatDriver | undefined;
    this.session = new ChatSession(getSettings, (session) => {
      driver = new ReplayChatDriver(
        session,
        () => this.onSeek,
        () => this.onLateDrop
      );
      return driver;
    });
    if (!driver) throw new Error('Replay chat driver was not created');
    this.driver = driver;
  }

  setInitialBootstrap(data: ChatBootstrapData): void {
    this.session.setInitialBootstrap(data);
  }
  start(
    callback: (messages: ChatMessage | ChatMessage[], isInitialSeed?: boolean) => void,
    signal?: AbortSignal
  ): Promise<ChatSourceStartStatus> {
    return this.session.start(callback, signal);
  }
  stop(): void {
    this.session.stop();
  }
  isActive(timeoutMs?: number): boolean {
    return this.session.isActive(timeoutMs);
  }
  getLatestMessages(limit: number): ChatMessage[] {
    return this.session.getLatestMessages(limit);
  }
  getHealthSnapshot(options?: { activeTimeoutMs?: number }): ChatHealthSnapshot {
    return { ...this.session.getHealthSnapshot(options), isInBackoff: this.driver.isInBackoff() };
  }
  setPauseReason(reason: string, paused: boolean): void {
    this.session.setPauseReason(reason, paused);
  }
  setPaused(paused: boolean): void {
    this.session.setPaused(paused);
  }
  drainPendingMessages(): ChatMessage[] {
    return this.driver.drainPendingMessages();
  }
}
