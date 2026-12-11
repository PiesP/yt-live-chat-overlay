// SPDX-License-Identifier: MIT

import { describe, expect, it } from 'vite-plus/test';

import { MessageAccounting, type PendingOwner } from '../../helpers/message-accounting';

const original = { epoch: 0, stage: 'renderer' } as const;
const restarted = { epoch: 1, stage: 'renderer' } as const;
const backlog = { epoch: 1, stage: 'backlog' } as const;
const reservation = { epoch: 1, stage: 'reserved' } as const;

function withAdmission() {
  const accounting = new MessageAccounting(16);
  accounting.admit('admitted', original);
  return accounting;
}

describe('per-message accounting', () => {
  it('rejects lost work when the independent inventory is empty', () => {
    expect(() => withAdmission().verifyPending([])).toThrow('Unaccounted message: admitted');
  });

  it('rejects a second presentation credit', () => {
    const accounting = withAdmission();
    accounting.present('admitted', original);
    expect(() => accounting.present('admitted', original)).toThrow('Duplicate presentation');
  });

  it('rejects a stale completion after restart, including before adoption', () => {
    const accounting = withAdmission();
    accounting.restart(0, 1);
    expect(() => accounting.present('admitted', original)).toThrow('Invalid disposition');
    accounting.move('admitted', original, restarted);
    expect(() => accounting.present('admitted', original)).toThrow('Stale or invalid owner');
  });

  it('allows a delayed reserved message at cutoff and follows it to presentation', () => {
    const accounting = withAdmission();
    accounting.restart(0, 1);
    accounting.move('admitted', original, backlog);
    accounting.move('admitted', backlog, reservation);
    accounting.verifyPending([{ id: 'admitted', at: reservation }]);
    accounting.move('admitted', reservation, restarted);
    accounting.present('admitted', restarted);
    accounting.verifyPending([]);
  });

  it('distinguishes input rejection, explicit drop, retirement and cancellation', () => {
    const accounting = withAdmission();
    accounting.reject('rejected', 'unadmitted');
    accounting.reject('limited', 'rate-limited');
    accounting.admit('retired', original);
    accounting.admit('cancelled', original);
    expect(() => accounting.finish('admitted', original, 'dropped', '')).toThrow(
      'Invalid disposition'
    );
    accounting.finish('admitted', original, 'dropped', 'queue capacity');
    accounting.restart(0, 1);
    accounting.finish('retired', original, 'retired', 'watch changed');
    accounting.finish('cancelled', original, 'cancelled', 'seek superseded reservation');
    accounting.verifyPending([]);
  });

  it('fails closed on an invalid restart, duplicate owner or overflow', () => {
    const accounting = new MessageAccounting(1);
    accounting.admit('admitted', original);
    const owner: { id: string; at: PendingOwner } = { id: 'admitted', at: original };
    expect(() => accounting.verifyPending([owner, owner])).toThrow('Multiple owners');
    expect(() => withAdmission().restart(0, 2)).toThrow('Invalid restart epoch');
    accounting.reject('overflowing', 'unadmitted');
    expect(accounting.overflow).toBe(1);
    expect(() => accounting.verifyPending([owner])).toThrow('Message accounting overflow: 1');
  });
});
