// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { OverlaySettings } from '@app-types';

/** Queue-ratio hysteresis; visual resets retain the session callback. */
export class BacklogHysteresis {
  paused = false;
  onChange: ((paused: boolean) => void) | null = null;
  private lastToggleTime = 0;

  shouldToggle(queueLength: number, settings: Readonly<OverlaySettings>): boolean {
    const ratio = settings.queueMaxSize > 0 ? queueLength / settings.queueMaxSize : 0;
    return this.paused
      ? ratio < settings.backlogResumeThreshold
      : ratio > settings.backlogPauseThreshold;
  }

  update(queueLength: number, settings: Readonly<OverlaySettings>): void {
    const now = Date.now();
    if (now - this.lastToggleTime < settings.backlogToggleCooldownMs) return;
    if (!this.shouldToggle(queueLength, settings)) return;
    this.paused = !this.paused;
    this.lastToggleTime = now;
    this.onChange?.(this.paused);
  }

  resetVisualState(): void {
    this.paused = false;
  }

  destroy(): void {
    this.paused = false;
    this.onChange = null;
  }
}
