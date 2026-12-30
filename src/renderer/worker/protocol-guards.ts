// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/**
 * Runtime guards for renderer worker protocol messages.
 *
 * Validates control messages at the worker boundary before they are cast
 * to internal types. Malformed messages are rejected without mutating
 * renderer state.
 */

import {
  getRenderMessageResourceViolation,
  inspectBoundedRenderText,
} from '@chat/render-resource-limits';
import { isRecord } from '@piesp/browser-core/util';
import { resolveLimits } from '@settings/limits';

import {
  WORKER_DROP_REASONS,
  type WorkerActiveMotion,
  type WorkerBatchAdmissionPrefix,
  type WorkerBatchReceipt,
  type WorkerCapacityUpdate,
  type WorkerClearStateAck,
  type WorkerErrorMessage,
  type WorkerMessageSnapshot,
  type WorkerMotionSnapshot,
  type WorkerStatsMessage,
} from './types';

export const MAX_ADD_MESSAGES_PER_BATCH = resolveLimits('queueMaxSize').max;
const MAX_STATS_MESSAGE_IDS =
  resolveLimits('queueMaxSize').max + resolveLimits('maxConcurrentMessages').max;
const SUPPORTED_LANE_DENSITY_FACTORS = new Set([0.5, 0.75, 1]);
const MAX_SNAPSHOT_GEOMETRY_PX = 1_000_000;
const MAX_SNAPSHOT_LANES = 16_384;
const MAX_SNAPSHOT_DURATION_MS = 1_000_000;
const BLOCKED_CONFIG_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const RESOURCE_CONFIG_KEYS = [
  'maxConcurrentMessages',
  'queueMaxSize',
  'backgroundQueueMax',
  'emojiCacheMb',
  'photoCacheMb',
  'stickerCacheMb',
  'textCacheMb',
  'translationBatchSize',
  'emojiFetchLimit',
  'emojiFetchTimeoutMs',
  'failedEmojiRetryMins',
] as const;

// ── Helpers ───────────────────────────────────────────────────────────────

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedMessageIdArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_STATS_MESSAGE_IDS &&
    value.every((id) => typeof id === 'string' && id.length > 0)
  );
}

function hasOwn(record: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.hasOwn(record, key);
}

function isCanvasLike(value: unknown): boolean {
  return isRecord(value) && typeof value.getContext === 'function';
}

function isSafeConfig(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;

  if (BLOCKED_CONFIG_KEYS.some((key) => hasOwn(value, key))) return false;

  if (
    hasOwn(value, 'superChatLayout') &&
    value.superChatLayout !== 'stacked' &&
    value.superChatLayout !== 'wide'
  )
    return false;

  for (const configValue of Object.values(value)) {
    if (typeof configValue === 'number' && (!Number.isFinite(configValue) || configValue < 0)) {
      return false;
    }
  }

  for (const key of RESOURCE_CONFIG_KEYS) {
    if (!hasOwn(value, key)) continue;
    const configValue = value[key];
    if (typeof configValue !== 'number') return false;
    const limits = resolveLimits(key);
    if (configValue < limits.min || configValue > limits.max) return false;
  }
  if (
    hasOwn(value, 'translationGeneration') &&
    !isNonNegativeSafeInteger(value.translationGeneration)
  ) {
    return false;
  }

  return true;
}

/** Validate cumulative state sent from the renderer Worker to the main thread. */
function validUncertainPresentationTotal(value: Record<string, unknown>): boolean {
  if (!hasOwn(value, 'totalPresentationUnknown')) return true;
  const { totalPresentationUnknown, totalRendered, totalPresented = 0 } = value;
  return (
    isNonNegativeSafeInteger(totalPresentationUnknown) &&
    isNonNegativeSafeInteger(totalRendered) &&
    isNonNegativeSafeInteger(totalPresented) &&
    totalPresentationUnknown <= totalRendered - totalPresented
  );
}

export function isValidWorkerStatsMessage(value: unknown): value is WorkerStatsMessage {
  if (!isRecord(value) || value.type !== 'stats') return false;
  if (Object.hasOwn(value, 'dropReasons')) {
    if (!isRecord(value.dropReasons)) return false;
    const entries = Object.entries(value.dropReasons);
    if (entries.length > WORKER_DROP_REASONS.length) return false;
    let reasonTotal = 0;
    for (const [reason, count] of entries) {
      if (
        !WORKER_DROP_REASONS.some((known) => known === reason) ||
        !isNonNegativeSafeInteger(count)
      )
        return false;
      reasonTotal += count;
    }
    if (reasonTotal !== value.totalDrops) return false;
  }
  return (
    isNonNegativeSafeInteger(value.activeMessages) &&
    isNonNegativeSafeInteger(value.pendingQueueDepth) &&
    isNonNegativeSafeInteger(value.totalRendered) &&
    (!hasOwn(value, 'totalPresented') ||
      (isNonNegativeSafeInteger(value.totalPresented) &&
        value.totalPresented <= value.totalRendered)) &&
    validUncertainPresentationTotal(value) &&
    isNonNegativeSafeInteger(value.totalDrops) &&
    isNonNegativeSafeInteger(value.processedBatchSequence) &&
    isFiniteNonNegative(value.laneUtilization) &&
    value.laneUtilization <= 1 &&
    isBoundedMessageIdArray(value.activeMessageIds) &&
    value.activeMessageIds.length === value.activeMessages &&
    isBoundedMessageIdArray(value.pendingMessageIds) &&
    value.pendingMessageIds.length === value.pendingQueueDepth
  );
}

/** Validate a fatal error reported by the renderer Worker. */
export function isValidWorkerErrorMessage(value: unknown): value is WorkerErrorMessage {
  return isRecord(value) && value.type === 'error' && typeof value.error === 'string';
}

function hasValidBatchIdentity(value: Record<string, unknown>): boolean {
  return (
    isNonNegativeSafeInteger(value.epoch) &&
    isNonNegativeSafeInteger(value.batchSequence) &&
    value.batchSequence >= 1
  );
}

function hasValidWorkerCapacity(value: Record<string, unknown>): boolean {
  return (
    hasValidBatchIdentity(value) &&
    isNonNegativeSafeInteger(value.pendingQueueDepth) &&
    value.pendingQueueDepth <= MAX_ADD_MESSAGES_PER_BATCH &&
    (value.minimumPendingPriority === null || isFiniteNumber(value.minimumPendingPriority))
  );
}

function hasValidAdmissionOutcomes(outcomes: unknown): outcomes is WorkerBatchReceipt['outcomes'] {
  if (
    !Array.isArray(outcomes) ||
    outcomes.length === 0 ||
    outcomes.length > MAX_ADD_MESSAGES_PER_BATCH
  )
    return false;

  for (const outcome of outcomes) {
    if (
      !isRecord(outcome) ||
      typeof outcome.id !== 'string' ||
      outcome.id.length === 0 ||
      typeof outcome.accepted !== 'boolean'
    )
      return false;
  }
  return true;
}

export function isValidWorkerBatchReceipt(value: unknown): value is WorkerBatchReceipt {
  return (
    isRecord(value) &&
    value.type === 'batchReceipt' &&
    hasValidWorkerCapacity(value) &&
    hasValidAdmissionOutcomes(value.outcomes) &&
    value.admittedMessages === value.outcomes.filter((outcome) => outcome.accepted).length
  );
}

export function isValidWorkerBatchAdmissionPrefix(
  value: unknown
): value is WorkerBatchAdmissionPrefix {
  return (
    isRecord(value) &&
    value.type === 'batchAdmissionPrefix' &&
    hasValidBatchIdentity(value) &&
    hasValidAdmissionOutcomes(value.outcomes)
  );
}

export function isValidWorkerCapacityUpdate(value: unknown): value is WorkerCapacityUpdate {
  return isRecord(value) && value.type === 'capacityUpdate' && hasValidWorkerCapacity(value);
}

export function isValidWorkerClearStateAck(value: unknown): value is WorkerClearStateAck {
  return isRecord(value) && value.type === 'clearStateAck' && isNonNegativeSafeInteger(value.epoch);
}

function isValidActiveMotion(value: unknown): value is WorkerActiveMotion {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    (!hasOwn(value, 'trackDrops') || typeof value.trackDrops === 'boolean') &&
    (value.mode === 'scroll' ||
      value.mode === 'reverse' ||
      value.mode === 'top' ||
      value.mode === 'bottom') &&
    isFiniteNumber(value.startX) &&
    Math.abs(value.startX) <= MAX_SNAPSHOT_GEOMETRY_PX &&
    isPositiveFiniteNumber(value.width) &&
    value.width <= MAX_SNAPSHOT_GEOMETRY_PX &&
    isPositiveFiniteNumber(value.height) &&
    value.height <= MAX_SNAPSHOT_GEOMETRY_PX &&
    isFiniteNumber(value.y) &&
    Math.abs(value.y) <= MAX_SNAPSHOT_GEOMETRY_PX &&
    isNonNegativeSafeInteger(value.laneIndex) &&
    value.laneIndex <= MAX_SNAPSHOT_LANES &&
    isNonNegativeSafeInteger(value.laneSlotCount) &&
    value.laneSlotCount > 0 &&
    value.laneSlotCount <= MAX_SNAPSHOT_LANES &&
    isPositiveFiniteNumber(value.durationMs) &&
    value.durationMs <= MAX_SNAPSHOT_DURATION_MS &&
    isFiniteNonNegative(value.startEpochMs) &&
    value.startEpochMs <= Number.MAX_SAFE_INTEGER &&
    isFiniteNonNegative(value.fadeStartEpochMs) &&
    value.fadeStartEpochMs <= Number.MAX_SAFE_INTEGER &&
    isNonNegativeSafeInteger(value.speedTier) &&
    value.speedTier <= 3 &&
    (!hasOwn(value, 'wasPresented') || typeof value.wasPresented === 'boolean') &&
    (!hasOwn(value, 'hasUndrawnPayload') ||
      (typeof value.hasUndrawnPayload === 'boolean' &&
        (!value.hasUndrawnPayload || value.wasPresented === true)))
  );
}

function isValidMotionSnapshot(
  value: unknown,
  activeMessageIds: readonly string[]
): value is WorkerMotionSnapshot {
  if (
    !isRecord(value) ||
    !isFiniteNonNegative(value.capturedAtEpochMs) ||
    value.capturedAtEpochMs > Number.MAX_SAFE_INTEGER ||
    !isFiniteNonNegative(value.effectiveNowEpochMs) ||
    value.effectiveNowEpochMs > Number.MAX_SAFE_INTEGER ||
    value.effectiveNowEpochMs > value.capturedAtEpochMs ||
    typeof value.isPaused !== 'boolean' ||
    !isFiniteNonNegative(value.viewportWidthPx) ||
    value.viewportWidthPx > MAX_SNAPSHOT_GEOMETRY_PX ||
    !isFiniteNonNegative(value.exitPaddingPx) ||
    value.exitPaddingPx > MAX_SNAPSHOT_GEOMETRY_PX ||
    !Array.isArray(value.activeMotions) ||
    value.activeMotions.length > activeMessageIds.length ||
    value.activeMotions.length > MAX_STATS_MESSAGE_IDS
  )
    return false;
  const activeIds = new Set(activeMessageIds);
  const seen = new Set<string>();
  for (const motion of value.activeMotions) {
    if (!isValidActiveMotion(motion) || !activeIds.has(motion.id) || seen.has(motion.id)) {
      return false;
    }
    seen.add(motion.id);
  }
  return true;
}

/** Validate a requested Worker message snapshot and its processing watermark. */
export function isValidWorkerMessageSnapshot(value: unknown): value is WorkerMessageSnapshot {
  return (
    isRecord(value) &&
    value.type === 'messageSnapshot' &&
    isNonNegativeSafeInteger(value.requestId) &&
    isBoundedMessageIdArray(value.activeMessageIds) &&
    isBoundedMessageIdArray(value.pendingMessageIds) &&
    isNonNegativeSafeInteger(value.processedBatchSequence) &&
    (!hasOwn(value, 'totalRendered') || isNonNegativeSafeInteger(value.totalRendered)) &&
    (!hasOwn(value, 'totalPresented') ||
      (isNonNegativeSafeInteger(value.totalPresented) &&
        (!hasOwn(value, 'totalRendered') ||
          (isNonNegativeSafeInteger(value.totalRendered) &&
            value.totalPresented <= value.totalRendered)))) &&
    (!hasOwn(value, 'epoch') || isNonNegativeSafeInteger(value.epoch)) &&
    validUncertainPresentationTotal(value) &&
    (!hasOwn(value, 'motionSnapshot') ||
      (isNonNegativeSafeInteger(value.epoch) &&
        isValidMotionSnapshot(value.motionSnapshot, value.activeMessageIds)))
  );
}

// ── Worker control message guard ──────────────────────────────────────────

/**
 * Validate a renderer worker control message.
 *
 * Only validates low-frequency control messages (init, resize, updateConfig,
 * setPaused, destroy, etc.). High-frequency addMessages frames receive only
 * shallow validation (array check, id/text presence, finite width/height).
 *
 * @returns true if the message is a valid control message or addMessages payload
 */
export function isValidControlMessage(value: unknown): boolean {
  if (!isRecord(value)) return false;

  const type = value.type;
  if (typeof type !== 'string') return false;

  switch (type) {
    case 'init':
      return (
        isSafeConfig(value.config) &&
        isCanvasLike(value.canvas) &&
        isPositiveFiniteNumber(value.width) &&
        isPositiveFiniteNumber(value.height) &&
        isPositiveFiniteNumber(value.dpr)
      );
    case 'resize':
      return (
        isPositiveFiniteNumber(value.width) &&
        isPositiveFiniteNumber(value.height) &&
        isPositiveFiniteNumber(value.dpr)
      );
    case 'updateMessageGeometries':
      return validateMessageGeometries(value.geometries);
    case 'updateConfig':
      return isSafeConfig(value.config);
    case 'setPaused':
    case 'setUserPaused':
      return typeof value.paused === 'boolean';
    case 'setBackgrounded':
      return typeof value.backgrounded === 'boolean';
    case 'updateTranslation':
      return (
        typeof value.id === 'string' &&
        value.id.length > 0 &&
        (value.translatedText === null ||
          (typeof value.translatedText === 'string' &&
            !('violation' in inspectBoundedRenderText(value.translatedText, 'translatedText')))) &&
        isPositiveFiniteNumber(value.width) &&
        isPositiveFiniteNumber(value.height) &&
        isFiniteNonNegative(value.translationHeight) &&
        (!hasOwn(value, 'translationGeneration') ||
          isNonNegativeSafeInteger(value.translationGeneration))
      );
    case 'laneDensity':
      return typeof value.factor === 'number' && SUPPORTED_LANE_DENSITY_FACTORS.has(value.factor);
    case 'clearState':
      return !hasOwn(value, 'epoch') || isNonNegativeSafeInteger(value.epoch);
    case 'snapshotMessages':
      return (
        typeof value.requestId === 'number' &&
        Number.isSafeInteger(value.requestId) &&
        value.requestId >= 0 &&
        (!hasOwn(value, 'epoch') || isNonNegativeSafeInteger(value.epoch))
      );
    case 'clearPausedDuration':
    case 'destroy':
      return true;
    case 'ping':
      return true;
    case 'addMessages':
      return validateAddMessages(value);
    default:
      return false;
  }
}

function validateMessageGeometries(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_STATS_MESSAGE_IDS &&
    value.every(
      (geometry) =>
        isRecord(geometry) &&
        typeof geometry.id === 'string' &&
        geometry.id.length > 0 &&
        isPositiveFiniteNumber(geometry.width) &&
        isPositiveFiniteNumber(geometry.height) &&
        (!hasOwn(geometry, 'translationHeight') || isFiniteNonNegative(geometry.translationHeight))
    )
  );
}

/**
 * Shallow validation of addMessages payload.
 * Only checks that messages is an array with required id/text fields
 * and finite width/height/priority. Does NOT perform deep schema parsing
 * — the renderer handles individual message validation internally.
 */
function validateAddMessages(data: Record<string, unknown>): boolean {
  if (!Array.isArray(data.messages)) return false;
  if (data.messages.length > MAX_ADD_MESSAGES_PER_BATCH) return false;
  if (
    hasOwn(data, 'batchSequence') &&
    (!isNonNegativeSafeInteger(data.batchSequence) || data.batchSequence < 1)
  ) {
    return false;
  }
  if (hasOwn(data, 'epoch') && !isNonNegativeSafeInteger(data.epoch)) return false;

  // Shallow-check each message's required fields without deeply parsing content.
  // Full validation is done per-message in the renderer
  for (const msg of data.messages) {
    if (!isRecord(msg)) return false;
    if (typeof msg.id !== 'string' || msg.id.length === 0) return false;
    if (typeof msg.text !== 'string') return false;
    if (hasOwn(msg, 'canonicalText') && typeof msg.canonicalText !== 'string') return false;
    if (!isFiniteNonNegative(msg.width)) return false;
    if (!isFiniteNonNegative(msg.height)) return false;
    if (!isFiniteNumber(msg.priority)) return false;
    if (hasOwn(msg, 'trackDrops') && typeof msg.trackDrops !== 'boolean') return false;
    if (
      hasOwn(msg, 'presentationAccounting') &&
      msg.presentationAccounting !== 'reported' &&
      msg.presentationAccounting !== 'unknown'
    )
      return false;
    if (getRenderMessageResourceViolation(msg)) return false;
  }

  return true;
}
