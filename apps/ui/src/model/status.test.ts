/**
 * What the board says of a worker for a task that has none (2026-12-05): Friday starts the one a
 * task needs, so the words are what Friday is doing or why it cannot, never "start one under Agents".
 */
import { describe, expect, it } from 'vitest';
import { boardWorkerWords, hasStarted, notStartedText, WORKER_BY_ITSELF, waitNoteText, workerWords } from './status.js';

describe('workerWords', () => {
  it('says what Friday is doing, as a sentence of its own', () => {
    expect(workerWords({ waits_for: 'worker_starting', delegation_note: 'Friday is starting Codex for it' })).toEqual({
      state: 'starting',
      text: 'Friday is starting Codex for it.',
    });
    // The Master Brain's "waits: …" prefix is not part of the sentence.
    expect(
      workerWords({ waits_for: 'worker_starting', delegation_note: 'waits: friday is getting a worker ready for it' }),
    ).toEqual({ state: 'starting', text: 'Friday is getting a worker ready for it.' });
  });

  it('says why Friday cannot, in its own words, without a second full stop', () => {
    const why = "Codex is turned off in Friday's setup on this computer. Turn it on again there.";
    expect(workerWords({ waits_for: 'worker_blocked', delegation_note: why })).toEqual({ state: 'blocked', text: why });
    expect(
      workerWords({
        waits_for: 'no_agent',
        delegation_note: 'no agent is connected, and this Friday starts none by itself',
      }),
    ).toEqual({ state: 'blocked', text: 'No agent is connected, and this Friday starts none by itself.' });
  });

  it('says nothing of a wait that is not about a worker, or of a task with no note', () => {
    expect(workerWords({ waits_for: 'dependencies', delegation_note: 'its dependencies' })).toBeNull();
    expect(workerWords({ waits_for: 'quota_wait' as never, delegation_note: 'Waiting for Claude Code' })).toBeNull();
    expect(workerWords({ waits_for: 'worker_starting', delegation_note: null })).toBeNull();
    expect(workerWords({ waits_for: 'worker_blocked', delegation_note: '  ' })).toBeNull();
    expect(workerWords({ waits_for: null, delegation_note: 'x' })).toBeNull();
    expect(workerWords(null)).toBeNull();
    expect(workerWords(undefined)).toBeNull();
  });

  it('sends nobody to Agents when no task says more', () => {
    expect(WORKER_BY_ITSELF).toBe('Friday starts an agent automatically when a task needs one.');
    expect(WORKER_BY_ITSELF).not.toMatch(/Agents/);
  });
});

describe('boardWorkerWords', () => {
  const task = (status: string, waits_for: string | null, delegation_note: string | null) =>
    ({ status, waits_for, delegation_note }) as never;

  it('leads with the task Friday could not get a worker for, over one it is starting a worker for', () => {
    expect(
      boardWorkerWords([
        task('READY', 'worker_starting', 'Friday is starting Codex for it'),
        task('READY', 'worker_blocked', 'Codex is not installed'),
      ]),
    ).toEqual({ state: 'blocked', text: 'Codex is not installed.' });
    expect(boardWorkerWords([task('PROPOSED', 'worker_starting', 'Friday is starting Codex for it')])).toEqual({
      state: 'starting',
      text: 'Friday is starting Codex for it.',
    });
  });

  it('counts only tasks that have not started, and is null when none waits for a worker', () => {
    expect(
      boardWorkerWords([task('RUNNING', 'worker_blocked', 'x'), task('COMPLETED', 'worker_starting', 'y')]),
    ).toBeNull();
    expect(boardWorkerWords([task('READY', 'dependencies', 'its dependencies')])).toBeNull();
    expect(boardWorkerWords([])).toBeNull();
    expect(boardWorkerWords(null)).toBeNull();
  });
});

describe('notStartedText', () => {
  it('reads Friday’s note after "Not started yet"', () => {
    expect(notStartedText('waits: Friday is starting Codex for it')).toBe(
      'Not started yet. Friday is starting Codex for it.',
    );
  });
});

describe('waitNoteText', () => {
  const QUOTA = 'Waiting for Claude Code: back at 3:00 pm';
  const MOVING = 'Claude Code reached its quota. Codex is taking it over';

  it('says "Not started yet" of a task that never started only', () => {
    expect(
      waitNoteText({ status: 'READY', waits_for: 'worker_starting' }, 'Friday is starting Codex for it', false),
    ).toBe('Not started yet. Friday is starting Codex for it.');
    expect(waitNoteText({ status: 'PROPOSED', waits_for: 'dependencies' }, 'waits: for “Wizard”', false)).toBe(
      'Not started yet. For “Wizard”.',
    );
    // A daemon that names no kind of wait: as before.
    expect(waitNoteText({ status: 'READY' }, 'next for claude-1', false)).toBe('Not started yet. Next for claude-1.');
    // Its tool ran out before the worker took the task up: it has not started, and is on its way.
    expect(waitNoteText({ status: 'READY', waits_for: 'worker_starting' }, MOVING, false)).toBe(
      `Not started yet. ${MOVING}.`,
    );
  });

  it('puts a note of whole sentences after "Not started yet." instead of a colon', () => {
    const why =
      'Friday has no tool it may start for this: Codex is turned off. Turn Codex on and the task starts by itself.';
    expect(waitNoteText({ status: 'READY', waits_for: 'worker_blocked' }, why, false)).toBe(`Not started yet. ${why}`);
    expect(waitNoteText({ status: 'READY', waits_for: 'worktree' }, 'this task needs its own copy.', false)).toBe(
      'Not started yet. This task needs its own copy.',
    );
  });

  it('says the note by itself for a task that ran and waits again', () => {
    // Free again after "Wait", held for its tool: never "Not started yet: Waiting for …".
    expect(waitNoteText({ status: 'READY', waits_for: 'quota_wait' }, QUOTA, false)).toBe(QUOTA);
    expect(waitNoteText({ status: 'READY', waits_for: 'quota_wait' }, QUOTA, true)).toBe(QUOTA);
    // On its way to the worker that continues it, with work already in its folder.
    expect(waitNoteText({ status: 'READY', waits_for: 'worker_starting' }, MOVING, true)).toBe(MOVING);
    // Notes written to follow other words start small: said alone, they start with a capital.
    expect(waitNoteText({ status: 'READY', waits_for: 'agent_busy' }, 'next for claude-1', true)).toBe(
      'Next for claude-1',
    );
    expect(waitNoteText({ status: 'READY', waits_for: 'agent_away' }, 'waits: kept for claude-1', true)).toBe(
      'Kept for claude-1',
    );
    // Held as it stopped (WAITING, HARNESS_LOST): the board's words as they are.
    expect(waitNoteText({ status: 'WAITING', waits_for: 'quota_wait' }, QUOTA, false)).toBe(QUOTA);
    expect(waitNoteText({ status: 'HARNESS_LOST', waits_for: 'worker_starting' }, MOVING, false)).toBe(MOVING);
  });
});

describe('hasStarted', () => {
  it('counts an attempt an agent took up, or a tool call in any attempt', () => {
    expect(hasStarted({ tool_calls: 0 }, null)).toBe(false);
    expect(hasStarted({}, undefined)).toBe(false);
    // An attempt nobody took up (declined, or lost before its worker began) is not a start.
    expect(hasStarted({ tool_calls: 0 }, { accepted_at: null })).toBe(false);
    expect(hasStarted({ tool_calls: 0 }, { accepted_at: '2026-10-17T10:00:00.000Z' })).toBe(true);
    // Its latest attempt was not taken up, an earlier one worked.
    expect(hasStarted({ tool_calls: 3 }, { accepted_at: null })).toBe(true);
  });
});
