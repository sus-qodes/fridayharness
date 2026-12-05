import { describe, expect, it } from 'vitest';
import { awaitsYourCheck, CHECK_STUCK_MS } from './conversation-routes.js';

/**
 * When handed-in work is the person's to check (2026-12-06): the rule behind the "Check the work…"
 * entry of a conversation and its "Waiting for you", the same as the board's "Work to check".
 */
describe('handed-in work that waits for the person’s check', () => {
  const NOW = Date.parse('2026-12-06T10:00:00.000Z');
  const task = (status: string, agoMs = 0) =>
    ({ status, updated_at: new Date(NOW - agoMs).toISOString() }) as Parameters<typeof awaitsYourCheck>[0];

  it('is theirs at once when Friday does not check by itself', () => {
    expect(awaitsYourCheck(task('READY_FOR_VERIFICATION'), false, NOW)).toBe(true);
  });

  it('is not theirs while Friday is the one to check it, unless that did not happen in a minute', () => {
    expect(awaitsYourCheck(task('READY_FOR_VERIFICATION'), true, NOW)).toBe(false);
    expect(awaitsYourCheck(task('READY_FOR_VERIFICATION', CHECK_STUCK_MS - 1), true, NOW)).toBe(false);
    expect(awaitsYourCheck(task('READY_FOR_VERIFICATION', CHECK_STUCK_MS), true, NOW)).toBe(true);
    // A time that cannot be read is not "just now": the work is shown rather than left with nobody.
    expect(awaitsYourCheck({ status: 'READY_FOR_VERIFICATION', updated_at: '' } as never, true, NOW)).toBe(true);
  });

  it('is never theirs before the work is handed in, while the checks run, or once they are done', () => {
    for (const status of ['READY', 'ASSIGNED', 'RUNNING', 'WAITING', 'VERIFYING', 'REWORK', 'COMPLETED', 'FAILED']) {
      expect(awaitsYourCheck(task(status, CHECK_STUCK_MS * 10), false, NOW), status).toBe(false);
      expect(awaitsYourCheck(task(status, CHECK_STUCK_MS * 10), true, NOW), status).toBe(false);
    }
  });
});
