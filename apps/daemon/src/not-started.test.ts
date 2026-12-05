import type { FridayState } from '@friday/state';
import { describe, expect, it } from 'vitest';
import { ManagedWorkers, managedWorkers } from './not-started.js';

/**
 * The board of the workers Friday starts by itself (2026-12-05): the agent launcher registers on
 * it, anything in the daemon asks it for a worker, and the task board reads its notes.
 */
describe('the workers Friday starts by itself, as the daemon knows of them', () => {
  it('says that nothing here starts workers until a launcher registers, and never throws', async () => {
    const board = new ManagedWorkers();
    expect(board.active).toBe(false);
    expect(await board.ensureWorker({ taskId: 'task_1' })).toEqual({
      started: false,
      agent_key: null,
      blocked: { code: 'no_launcher', text: 'this Friday does not start workers by itself' },
    });

    const asked: unknown[] = [];
    const leave = board.register(async (input) => {
      asked.push(input);
      return { started: true, agent_key: 'codex-1', blocked: null };
    });
    expect(board.active).toBe(true);
    expect(await board.ensureWorker({ taskId: 'task_1', harness: 'codex' })).toEqual({
      started: true,
      agent_key: 'codex-1',
      blocked: null,
    });
    expect(asked).toEqual([{ taskId: 'task_1', harness: 'codex' }]);

    // A launcher that fails is an answer, not an error in whoever asked.
    board.register(async () => {
      throw new Error('no such host');
    });
    expect(await board.ensureWorker({ taskId: 'task_1' })).toEqual({
      started: false,
      agent_key: null,
      blocked: { code: 'start_failed', text: 'Friday could not start a worker: no such host' },
    });
    // An earlier launcher leaving does not take a later one out.
    leave();
    expect(board.active).toBe(true);
  });

  it('keeps one note per task, and one board per project state', () => {
    const board = new ManagedWorkers();
    expect(board.noteFor('task_1')).toBeNull();
    board.note('task_1', { code: 'worker_starting', text: 'Friday is starting Codex for it' });
    board.note('task_2', { code: 'worker_blocked', text: 'Codex is turned off' });
    board.note('task_1', { code: 'worker_blocked', text: 'Codex was not found on this computer' });
    expect(board.noteFor('task_1')).toEqual({ code: 'worker_blocked', text: 'Codex was not found on this computer' });
    expect(board.noted().sort()).toEqual(['task_1', 'task_2']);
    board.note('task_1', null);
    expect(board.noteFor('task_1')).toBeNull();
    expect(board.noted()).toEqual(['task_2']);

    const a = {} as FridayState;
    const b = {} as FridayState;
    expect(managedWorkers(a)).toBe(managedWorkers(a));
    expect(managedWorkers(a)).not.toBe(managedWorkers(b));
  });
});
