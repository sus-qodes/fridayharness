/**
 * A follow-up in a conversation that goes on in its agent's own session (2026-12-05,
 * docs/CHAT_PLAN.md §5). Friday sends `task.start` with `continue_session` in two cases, told
 * apart by the attempt: a rework of the same task (attempt above 1, plan M13.2), which keeps the
 * session's instructions and opens with why the claim was refused; and a new task that follows up
 * in the conversation the session answered before (attempt 1). The second is another task: the
 * session is given that task's instructions, never those it kept, and opens with the task's own
 * instruction as the person's message, never with the rework sentence.
 */
import type { TaskStartParams } from '@friday/protocol';
import { firstTaskMessage } from '@friday/sdk';

type Start = Pick<TaskStartParams, 'task_id' | 'attempt' | 'instruction' | 'acceptance_criteria'> & {
  continue_session?: string | null;
  note?: string | null;
};

/** Whether a `task.start` continues a session for a new task (a follow-up), not for a rework of the same one. */
export function continuesAsFollowUp(p: Pick<Start, 'attempt' | 'continue_session'>): boolean {
  return Boolean(p.continue_session) && p.attempt <= 1;
}

/**
 * What a continued session is told first for a follow-up: the note, which is the new task's
 * instruction (the person's message under its brief). Without one the whole task is said, with
 * the conversation's record that ends its instruction, as a new session would be told.
 */
export function followUpMessage(p: Start): string {
  return p.note?.trim() ? p.note : firstTaskMessage(p, false);
}

/**
 * A host's own words about a session it could not continue, fit for a log line: the session's
 * handle is taken out. A handle reopens an agent's whole conversation, so it is kept where Friday
 * needs it (the run) and written nowhere a person or another agent reads.
 */
export function withoutSession(text: string, ...handles: (string | null | undefined)[]): string {
  let out = text;
  for (const h of handles) if (h) out = out.split(h).join('(its session)');
  return out;
}
