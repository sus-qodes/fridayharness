/** A continued session for a follow-up is told the new task, never the words of a rework (2026-12-05). */
import { RECORD_CLOSES, RECORD_OPENS } from '@friday/protocol';
import { describe, expect, it } from 'vitest';
import { continuesAsFollowUp, followUpMessage, withoutSession } from './follow-up.js';

const RECORD = `${RECORD_OPENS}\nQuoted.\nTurn 1 · the person (ask)\n> How are prices rounded?\n${RECORD_CLOSES}`;
const start = (over: Record<string, unknown> = {}) => ({
  task_id: 'task_1',
  attempt: 1,
  instruction: `And where is that tested?\n\nThe brief.\n\n${RECORD}`,
  acceptance_criteria: ['answered in full'],
  continue_session: 'sess-1' as string | null,
  note: 'And where is that tested?\n\nThe brief.' as string | null,
  ...over,
});

describe('a task.start that continues a session', () => {
  it('is a follow-up on the first attempt of a task, and a rework after it', () => {
    expect(continuesAsFollowUp(start())).toBe(true);
    expect(continuesAsFollowUp(start({ attempt: 2 }))).toBe(false);
    expect(continuesAsFollowUp(start({ continue_session: null }))).toBe(false);
  });

  it('opens a follow-up with the note as it is, which is the new task without the record', () => {
    expect(followUpMessage(start())).toBe('And where is that tested?\n\nThe brief.');
  });

  it('says the whole task, record included, when Friday sent no note', () => {
    for (const note of [null, '', '  ']) {
      const text = followUpMessage(start({ note }));
      expect(text).toBe(
        `Task task_1: And where is that tested?\n\nThe brief.\n\n${RECORD}\n\nAcceptance criteria:\n- answered in full`,
      );
      expect(text).not.toContain('refused your completion claim');
    }
  });
});

describe('what a host says about a session it could not continue', () => {
  it('is logged without the handle of the session', () => {
    const id = '6f1c2d3e-0000-4000-8000-123456789abc';
    expect(withoutSession(`No conversation found with session ID: ${id}`, id, null)).toBe(
      'No conversation found with session ID: (its session)',
    );
    expect(withoutSession('the host exited', id, undefined)).toBe('the host exited');
  });
});
