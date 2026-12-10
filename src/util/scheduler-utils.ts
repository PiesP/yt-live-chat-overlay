// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

const hasPostTask: boolean =
  typeof globalThis !== 'undefined' &&
  globalThis.scheduler !== undefined &&
  typeof (globalThis.scheduler as { postTask?: unknown }).postTask === 'function';

/** Priority levels matching the Prioritized Task Scheduling API. */
export type OverlayTaskPriority = 'user-blocking' | 'user-visible' | 'background';

export function scheduleOverlayTask<T>(
  fn: () => T,
  options?: { priority?: OverlayTaskPriority }
): Promise<T> {
  if (hasPostTask) {
    try {
      return (
        globalThis.scheduler as unknown as {
          postTask<T>(fn: () => T, options?: { priority?: string }): Promise<T>;
        }
      ).postTask(fn, { priority: options?.priority ?? 'user-visible' });
    } catch {
      // Fall through on error (e.g. detached document)
    }
  }

  const priority = options?.priority ?? 'user-visible';
  return new Promise<T>((resolve, reject) => {
    // Background work gets extra slack; visible and blocking work run in the
    // next macrotask. The wrapper converts synchronous callback failures into
    // promise rejections and also assimilates promise-returning callbacks.
    const delay = priority === 'background' ? 4 : 0;
    setTimeout(() => {
      try {
        resolve(fn());
      } catch (error) {
        reject(error);
      }
    }, delay);
  });
}
