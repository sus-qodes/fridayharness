import { describe, expect, it } from 'vitest';
import { LOCK_SLACK_MS, lockIsHeld, pidAlive, processStartedAt } from './lock.js';

const WRITTEN = '2026-12-09T09:01:15.022Z';
const at = Date.parse(WRITTEN);
const probe = (alive: boolean, startedAt: number | null) => ({ alive: () => alive, startedAt: () => startedAt });

describe('who holds the daemon lock', () => {
  it('is held by the live process that wrote it', () => {
    // The daemon started a moment before it wrote its lock.
    expect(lockIsHeld({ pid: 4140, at: WRITTEN }, probe(true, at - 900))).toBe(true);
    // The grain of two clocks read a moment apart.
    expect(lockIsHeld({ pid: 4140, at: WRITTEN }, probe(true, at + LOCK_SLACK_MS))).toBe(true);
  });

  // Seen 2026-12-10: a killed daemon's id went to another program a day later, and the project
  // could not be opened while that program ran.
  it('is a leftover when the process under its id started after the lock was written', () => {
    expect(lockIsHeld({ pid: 4140, at: WRITTEN }, probe(true, at + 50 * 60_000))).toBe(false);
    expect(lockIsHeld({ pid: 4140, at: WRITTEN }, probe(true, at + LOCK_SLACK_MS + 1))).toBe(false);
  });

  it('is a leftover when no process is under its id, or it names none', () => {
    expect(lockIsHeld({ pid: 4140, at: WRITTEN }, probe(false, null))).toBe(false);
    for (const holder of [
      {},
      { pid: 0 },
      { pid: -4 },
      { pid: 1.5 },
      { pid: '4140' },
      { pid: '1; calc' },
      { pid: null },
    ]) {
      expect(lockIsHeld(holder, probe(true, at + 60_000)), JSON.stringify(holder)).toBe(false);
    }
  });

  it('stays held when it cannot be told: two daemons on one project is the worse fault', () => {
    // The start of the process cannot be read (another user's process, a system without the check).
    expect(lockIsHeld({ pid: 4140, at: WRITTEN }, probe(true, null))).toBe(true);
    // The lock does not say when it was written.
    expect(lockIsHeld({ pid: 4140 }, probe(true, at + 60_000))).toBe(true);
    expect(lockIsHeld({ pid: 4140, at: 'yesterday' }, probe(true, at + 60_000))).toBe(true);
    expect(lockIsHeld({ pid: 4140, at: 17 }, probe(true, at + 60_000))).toBe(true);
  });

  it('takes a lock of this very process for a daemon of this process', () => {
    expect(lockIsHeld({ pid: process.pid, at: WRITTEN }, probe(true, at + 60_000))).toBe(true);
  });

  it('reads this process as alive, and its start as before now where the system tells it', () => {
    expect(pidAlive(process.pid)).toBe(true);
    const started = processStartedAt(process.pid);
    if (process.platform === 'win32') {
      expect(started).not.toBeNull();
      expect(started as number).toBeLessThanOrEqual(Date.now());
      expect(started as number).toBeGreaterThan(Date.now() - 24 * 3_600_000);
    } else {
      expect(started).toBeNull();
    }
    expect(processStartedAt(0)).toBeNull();
    expect(processStartedAt(-1)).toBeNull();
  });
});
