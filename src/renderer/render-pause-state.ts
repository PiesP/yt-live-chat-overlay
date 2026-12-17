// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { ChatMessage } from '@app-types';

export interface PauseInterval {
  startedAt: number;
  elapsedMs: number;
  durationMs: number;
  preserveElapsed: boolean;
}

export function measurePause(
  startedAt: number,
  maxMessageAgeMs: number,
  preserveElapsed: boolean
): PauseInterval {
  const raw = Math.max(0, performance.now() - startedAt);
  return {
    startedAt,
    elapsedMs: raw,
    durationMs: preserveElapsed ? raw : Math.min(raw, maxMessageAgeMs * 2),
    preserveElapsed,
  };
}

export function messagePauseAdjustment(
  message: { startTime: number; duration: number; pausedDuration: number },
  interval: PauseInterval
): number {
  if (interval.preserveElapsed) return interval.durationMs;
  // Use the actual start so time beyond the global cap only ages the message once.
  const elapsed = interval.startedAt - message.startTime - message.pausedDuration;
  return Math.min(interval.durationMs, Math.max(0, message.duration - elapsed) + 1000);
}

/** One freeze interval shared by visibility, video and explicit user pauses. */
export class RenderPauseState {
  isPaused = false;
  isVideoPaused = false;
  isUserPaused = false;
  pausedAt: number | null = null;
  private includesUserPause = false;
  private readonly videoBuffer: ChatMessage[] = [];
  private static readonly VIDEO_BUFFER_MAX = 200;

  setUserPaused(paused: boolean): boolean {
    if (this.isUserPaused === paused) return false;
    if (paused) {
      this.includesUserPause = true;
      this.begin();
    }
    this.isUserPaused = paused;
    return true;
  }

  beginVisibilityPause(): boolean {
    if (this.isPaused) return false;
    this.begin();
    this.isPaused = true;
    return true;
  }

  endVisibilityPause(): boolean {
    if (!this.isPaused) return false;
    this.isPaused = false;
    return true;
  }

  beginVideoPause(): boolean {
    if (this.isVideoPaused) return false;
    this.isVideoPaused = true;
    return true;
  }

  endVideoPause(): boolean {
    if (!this.isVideoPaused) return false;
    this.isVideoPaused = false;
    return true;
  }

  /** A paused video rejects admission but retains a bounded replay buffer. */
  bufferIfVideoPaused(message: ChatMessage): boolean {
    if (!this.isVideoPaused) return false;
    if (
      this.videoBuffer.length < RenderPauseState.VIDEO_BUFFER_MAX &&
      (!message.id || !this.videoBuffer.some((entry) => entry.id === message.id))
    ) {
      this.videoBuffer.push(message);
    }
    return true;
  }

  /** Replace a payload in the bounded buffer without moving its replay slot. */
  replaceBufferedMessage(message: ChatMessage): boolean {
    if (!this.isVideoPaused || !message.id) return false;
    const index = this.videoBuffer.findIndex((entry) => entry.id === message.id);
    if (index < 0) return false;
    this.videoBuffer[index] = message;
    return true;
  }

  takeVideoBuffer(): ChatMessage[] {
    return this.videoBuffer.splice(0);
  }

  finish(maxMessageAgeMs: number): PauseInterval | null {
    if (this.pausedAt === null) return null;
    const interval = measurePause(this.pausedAt, maxMessageAgeMs, this.includesUserPause);
    this.pausedAt = null;
    this.includesUserPause = false;
    return interval;
  }

  clearElapsed(): void {
    if (!this.includesUserPause) this.pausedAt = null;
  }

  destroy(): void {
    this.isPaused = false;
    this.isVideoPaused = false;
    this.isUserPaused = false;
    this.pausedAt = null;
    this.includesUserPause = false;
    this.videoBuffer.length = 0;
  }

  private begin(): void {
    this.pausedAt ??= performance.now();
  }
}
