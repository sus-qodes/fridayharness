import { FridayError } from '@friday/protocol';
import { describe, expect, it } from 'vitest';
import { UsageError } from './context.js';
import {
  FAULT_MODE_OFF,
  renderSimulateQuota,
  routeMissing,
  type SimulateQuotaAnswer,
  simulateQuotaVia,
} from './debug.js';

/**
 * `friday debug simulate-quota` (2026-12-05): what it sends, what it prints when the switch worked,
 * and what it prints when this Friday was not started in fault-test mode.
 */

const ANSWER: SimulateQuotaAnswer = {
  applied: true,
  armed: false,
  task_id: 'task_1',
  run_id: 'run_1',
  host: 'claude-code',
  text: 'Simulated: Claude Code reached its quota.',
};

/** A daemon that answers one thing, or fails one way, and remembers what it was sent. */
function daemon(answer: SimulateQuotaAnswer | Error) {
  const sent: { path: string; body: unknown }[] = [];
  const client = {
    projectPath: (sub = '') => `/api/v1/projects/proj_test${sub}`,
    post: async <T>(path: string, body: unknown = {}) => {
      sent.push({ path, body });
      if (answer instanceof Error) throw answer;
      return answer as T;
    },
  };
  return { client, sent };
}

describe('friday debug simulate-quota: the call', () => {
  it('sends the task, the host and the wait it was given, and nothing it was not', async () => {
    const d = daemon(ANSWER);
    expect(await simulateQuotaVia(d.client, { task: 'task_1' })).toEqual({ off: false, answer: ANSWER });
    await simulateQuotaVia(d.client, { host: 'codex', retryAfter: 3600 });
    await simulateQuotaVia(d.client, { task: 'task_2', host: 'antigravity', retryAfter: 1 });
    expect(d.sent).toEqual([
      { path: '/api/v1/projects/proj_test/debug/simulate-quota', body: { task_id: 'task_1' } },
      { path: '/api/v1/projects/proj_test/debug/simulate-quota', body: { host: 'codex', retry_after_s: 3600 } },
      {
        path: '/api/v1/projects/proj_test/debug/simulate-quota',
        body: { task_id: 'task_2', host: 'antigravity', retry_after_s: 1 },
      },
    ]);
  });

  it('asks nothing of the daemon without a task or a host', async () => {
    const d = daemon(ANSWER);
    await expect(simulateQuotaVia(d.client, {})).rejects.toBeInstanceOf(UsageError);
    await expect(simulateQuotaVia(d.client, { retryAfter: 60 })).rejects.toThrow(/--task <id>, --host <id>/);
    expect(d.sent).toEqual([]);
  });

  it('reads a route that is not there as "not in fault-test mode"', async () => {
    // What this daemon answers for a path it does not know.
    const noRoute = new FridayError('invalid_request', 'no route POST /api/v1/projects/proj_test/debug/simulate-quota');
    expect(await simulateQuotaVia(daemon(noRoute).client, { host: 'codex' })).toEqual({ off: true });
    // A bare 404, as the client reports one that carries no Friday error.
    const bare = new FridayError(
      'internal_error',
      'daemon answered 404 for POST /api/v1/projects/p/debug/simulate-quota',
    );
    expect(await simulateQuotaVia(daemon(bare).client, { host: 'codex' })).toEqual({ off: true });
  });

  it('passes on every other refusal as it is: a task that is not found is not a missing route', async () => {
    const unknownTask = new FridayError('task_not_found', 'no task task_9');
    expect(unknownTask.http).toBe(404);
    expect(routeMissing(unknownTask)).toBe(false);
    await expect(simulateQuotaVia(daemon(unknownTask).client, { task: 'task_9' })).rejects.toBe(unknownTask);

    for (const err of [
      new FridayError('schema_mismatch', 'request does not match the schema'),
      new FridayError('token_scope_insufficient', 'this endpoint needs a operator token'),
      new FridayError('internal_error', 'daemon answered 502 for POST /x'),
      new Error('no route to host'),
    ]) {
      expect(routeMissing(err), err.message).toBe(false);
    }
  });
});

describe('friday debug simulate-quota: what it prints', () => {
  it('says that the running attempt was ended, then the daemon’s own sentence', () => {
    expect(renderSimulateQuota(ANSWER)).toBe(
      [
        'Done: the running attempt of task_1 on claude-code was ended as if its quota had run out (run_1).',
        'Simulated: Claude Code reached its quota.',
        'No real quota was used.',
      ].join('\n'),
    );
  });

  it('says that a host is armed for one use', () => {
    const armed = { applied: false, armed: true, task_id: null, run_id: null, host: 'codex', text: '' };
    expect(renderSimulateQuota(armed)).toBe(
      [
        'Armed: the next attempt that starts on codex will end as if its quota had run out. It happens once, then the switch is off again.',
        'No real quota was used.',
      ].join('\n'),
    );
  });

  it('does not say twice that no real quota was used when the daemon’s sentence says it', () => {
    const text = 'Simulated: Codex reached its quota while it worked on task_1. No real quota was used.';
    expect(renderSimulateQuota({ ...ANSWER, host: 'codex', text })).toBe(
      `Done: the running attempt of task_1 on codex was ended as if its quota had run out (run_1).\n${text}`,
    );
    const armed =
      'Simulated: the next task that starts on Codex stops as if Codex had reached its quota. No real quota is used.';
    const said = renderSimulateQuota({
      ...ANSWER,
      applied: false,
      armed: true,
      task_id: null,
      run_id: null,
      text: armed,
    });
    expect(said.match(/no real quota/gi)).toHaveLength(1);
  });

  it('says so when nothing was changed, with the reason the daemon gave', () => {
    const nothing = { ...ANSWER, applied: false, run_id: null, text: 'task_1 has no attempt at work.' };
    expect(renderSimulateQuota(nothing)).toBe('Nothing was changed.\ntask_1 has no attempt at work.');
  });

  it('says, when Friday is not in fault-test mode, that it is not and how to start it that way', () => {
    expect(FAULT_MODE_OFF).toContain('This Friday was not started in fault-test mode');
    expect(FAULT_MODE_OFF).toContain('nothing was changed');
    expect(FAULT_MODE_OFF).toContain('set FRIDAY_DEBUG_FAULTS=1');
    expect(FAULT_MODE_OFF).toMatch(/start Friday again/);
    // A person can paste the line for their shell.
    expect(FAULT_MODE_OFF).toContain('$env:FRIDAY_DEBUG_FAULTS = "1"; friday start');
  });
});
