// SPDX-License-Identifier: MIT

export type PendingOwner = {
  epoch: number;
  stage: 'renderer' | 'backlog' | 'reserved' | 'fallback';
};

type Disposition = 'presented' | 'dropped' | 'cancelled' | 'retired';
type MessageState = PendingOwner | Disposition | 'unadmitted' | 'rate-limited';

function sameOwner(left: PendingOwner, right: PendingOwner): boolean {
  return left.epoch === right.epoch && left.stage === right.stage;
}

/** Compare an admission/transition trace with an independently sampled inventory. */
export class MessageAccounting {
  private readonly states = new Map<string, MessageState>();
  private epoch = 0;
  private records = 0;
  overflow = 0;

  constructor(private readonly limit: number) {}

  private record(): boolean {
    if (this.records < this.limit) {
      this.records++;
      return true;
    }
    this.overflow++;
    return false;
  }

  private start(id: string, state: MessageState): void {
    if (this.states.has(id)) throw new Error(`Repeated input: ${id}`);
    this.states.set(id, state);
  }

  private requireOwner(id: string, owner: PendingOwner): void {
    const state = this.states.get(id);
    if (typeof state !== 'object' || !sameOwner(state, owner)) {
      throw new Error(`Stale or invalid owner for ${id}`);
    }
  }

  reject(id: string, reason: 'unadmitted' | 'rate-limited'): void {
    if (this.record()) this.start(id, reason);
  }

  admit(id: string, owner: PendingOwner): void {
    if (!this.record()) return;
    if (owner.epoch !== this.epoch) throw new Error(`Stale admission for ${id}`);
    this.start(id, owner);
  }

  restart(previous: number, next: number): void {
    if (!this.record()) return;
    if (previous !== this.epoch || next !== previous + 1) {
      throw new Error('Invalid restart epoch');
    }
    if (
      [...this.states.values()].some(
        (state) => typeof state === 'object' && state.epoch !== previous
      )
    ) {
      throw new Error('Restart left an unresolved retired owner');
    }
    this.epoch = next;
  }

  move(id: string, from: PendingOwner, to: PendingOwner): void {
    if (!this.record()) return;
    this.requireOwner(id, from);
    if (to.epoch !== this.epoch || from.epoch < this.epoch - 1) {
      throw new Error(`Invalid handoff for ${id}`);
    }
    this.states.set(id, to);
  }

  present(id: string, owner: PendingOwner): void {
    if (this.states.get(id) === 'presented') throw new Error(`Duplicate presentation: ${id}`);
    this.finish(id, owner, 'presented', 'first frame');
  }

  finish(id: string, owner: PendingOwner, disposition: Disposition, reason: string): void {
    if (!this.record()) return;
    this.requireOwner(id, owner);
    if (
      !reason.trim() ||
      (owner.epoch !== this.epoch && disposition !== 'retired' && disposition !== 'cancelled') ||
      (disposition === 'presented' && owner.stage !== 'renderer' && owner.stage !== 'fallback')
    ) {
      throw new Error(`Invalid disposition for ${id}`);
    }
    this.states.set(id, disposition);
  }

  verifyPending(observed: readonly { id: string; at: PendingOwner }[]): void {
    if (this.overflow) throw new Error(`Message accounting overflow: ${this.overflow}`);
    const seen = new Set<string>();
    for (const { id, at } of observed) {
      if (seen.has(id)) throw new Error(`Multiple owners for ${id}`);
      if (at.epoch !== this.epoch) throw new Error(`Retired pending owner for ${id}`);
      this.requireOwner(id, at);
      seen.add(id);
    }
    for (const [id, state] of this.states) {
      if (typeof state === 'object' && !seen.has(id)) throw new Error(`Unaccounted message: ${id}`);
    }
  }
}
