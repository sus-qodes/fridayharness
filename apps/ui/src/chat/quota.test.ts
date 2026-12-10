/**
 * A used-up quota in the conversation (2026-12-05, docs/ONBOARDING.md "When a worker reaches its
 * quota"): a task that waits for its tool to come back says so in plain words; the question Friday
 * asks when nothing may continue by itself is the question card every other place uses, under the
 * message that waits.
 */
import type { ConversationTurn, UiSnapshot } from '@friday/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { makeContext } from '../test/context.js';
import { makeEscalation, makeGoal, makeSnapshot, makeTask } from '../test/fixtures.js';
import { h } from '../ui/dom.js';
import { type ChatView, mountChat } from './index.js';
import { CONV, MemoryStorage, makeAttempt, makeConversation, makeMessage, makeWork, TASK } from './test-support.js';
import { runningWords } from './words.js';

const GOAL = 'goal_0000000000000000000000gg01';
const WAIT = { code: 'quota_wait', text: 'waiting for Claude Code: back at 3:00 pm' };

function waitingTurn(work: Parameters<typeof makeWork>[0]): ConversationTurn {
  return makeMessage({ status: 'running', mode: 'do', goal_id: GOAL, task_id: TASK, work: makeWork(work) });
}

describe('the words of a wait on a quota', () => {
  it('names the tool that ran out, and gives the daemon’s line with the time it is back', () => {
    const words = runningWords(
      waitingTurn({
        task_status: 'READY',
        wait: WAIT,
        attempts: [makeAttempt({ ended_at: '2026-10-17T10:01:00.000Z', outcome: 'HOST_BLOCKED' })],
      }),
    );
    expect(words).toEqual({
      headline: 'Claude Code reached its usage limit',
      detail: 'Waiting for Claude Code: back at 3:00 pm.',
      tone: 'waiting',
    });
    // Before any attempt is on record the tool has no name here; the daemon's line still says it.
    expect(runningWords(waitingTurn({ task_status: 'READY', wait: WAIT })).headline).toBe(
      'The agent reached its usage limit',
    );
  });

  it('says a worker is being started, or could not be, and why in the daemon’s own words', () => {
    expect(
      runningWords(
        waitingTurn({
          task_status: 'READY',
          wait: { code: 'worker_starting', text: 'Friday is getting a worker ready for it' },
        }),
      ),
    ).toEqual({ headline: 'Starting an agent…', detail: 'Friday is getting a worker ready for it.', tone: 'waiting' });
    expect(
      runningWords(
        waitingTurn({
          task_status: 'READY',
          wait: { code: 'worker_blocked', text: 'codex is turned off in Friday’s setup. Turn it on there.' },
        }),
      ),
    ).toEqual({
      headline: 'Couldn’t start an agent',
      detail: 'Codex is turned off in Friday’s setup. Turn it on there.',
      tone: 'waiting',
    });
    // Every other wait reads as before.
    expect(
      runningWords(waitingTurn({ task_status: 'READY', wait: { code: 'paused', text: 'Friday is paused' } })).headline,
    ).toBe('Waiting to start');
  });

  it('with the quota question open, the person is asked: answering is what moves the work', () => {
    const asked = [{ kind: 'question' as const, id: 'esc_quota' }];
    expect(runningWords(waitingTurn({ task_status: 'WAITING', wait: WAIT, decisions: asked }))).toEqual({
      headline: 'Needs input',
      detail: 'Respond below to continue.',
      tone: 'waiting',
    });
    expect(
      runningWords(
        waitingTurn({
          task_status: 'WAITING',
          wait: { code: 'question', text: 'it waits for your answer' },
          decisions: asked,
        }),
      ).headline,
    ).toBe('Needs input');
    // A wait that a decision does not end keeps its own reason first.
    expect(
      runningWords(
        waitingTurn({ task_status: 'READY', wait: { code: 'paused', text: 'Friday is paused' }, decisions: asked }),
      ),
    ).toMatchObject({ headline: 'Waiting to start', detail: 'Friday is paused.' });
  });
});

// ---------------------------------------------------------------- in the timeline

const views: ChatView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  document.body.replaceChildren();
});

async function settle(times = 60): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

async function mount(snapshot: UiSnapshot, turns: ConversationTurn[]) {
  const ctx = makeContext({
    snapshot,
    answers: {
      'GET /conversations': { conversations: [makeConversation()] },
      [`GET /conversations/${CONV}`]: { conversation: makeConversation(), turns },
    },
  });
  ctx.store.patch('ui', { activeView: 'chat' });
  const container = h('div');
  document.body.append(container);
  const view = mountChat(ctx, container, { storage: new MemoryStorage() });
  views.push(view);
  await settle();
  return { ctx, view, el: view.el };
}

describe('the Chat: a used-up quota in the timeline', () => {
  const board = () => makeSnapshot({ goals: [makeGoal()], tasks: [makeTask({ goal_id: GOAL })] });

  it('a task that waits for its tool says who ran out and when it is back, and can still be stopped', async () => {
    const t = await mount(board(), [
      waitingTurn({
        task_status: 'READY',
        wait: WAIT,
        attempts: [makeAttempt({ ended_at: '2026-10-17T10:01:00.000Z', outcome: 'HOST_BLOCKED' })],
        workspace: { branch: 'friday/task-aa01', path: 'C:/demo/shop/.friday/worktrees/aa01', isolated: true },
      }),
    ]);
    const work = t.el.querySelector('.ch-work-running') as HTMLElement;
    expect(work.dataset.tone).toBe('waiting');
    expect(work.querySelector('[role="status"]')?.textContent).toBe('Claude Code reached its usage limit');
    expect(work.querySelector('.ch-work-detail')?.textContent).toBe('Waiting for Claude Code: back at 3:00 pm.');
    // The work done so far stays where it is, and says so.
    expect(work.querySelector('.ch-fold-space .ch-space')?.textContent).toContain('friday/task-aa01');
    expect(work.querySelector('.ch-stop')).not.toBeNull();
    expect(work.textContent).not.toMatch(/quota_wait|token/i);
  });

  it('the quota question is the existing question card, once, under the message that waits', async () => {
    const question = makeEscalation({
      escalation_id: 'esc_quota',
      task_id: TASK,
      goal_id: GOAL,
      kind: 'quota_exhausted',
      requested_by_kind: 'system',
      requested_by_id: 'friday',
      question: 'Claude Code reached its quota and no other worker may continue this task by itself.',
      options: ['Choose another worker', 'Wait'],
      details: { why: 'Its fallback is not available.', evidence: [] },
    });
    const t = await mount({ ...board(), escalations: [question] }, [
      waitingTurn({
        task_status: 'WAITING',
        wait: WAIT,
        attempts: [makeAttempt({ ended_at: '2026-10-17T10:01:00.000Z', outcome: 'HOST_BLOCKED' })],
        decisions: [{ kind: 'question', id: question.escalation_id }],
      }),
    ]);
    expect(t.el.querySelector('.ch-work-state')?.textContent).toBe('Needs input');
    const slot = t.el.querySelector('.ch-turn .ch-decisions') as HTMLElement;
    expect(slot.hidden).toBe(false);
    // One card, the one every other place draws for this question: no second kind of card here.
    expect(slot.querySelectorAll('.gv-card')).toHaveLength(1);
    expect(slot.querySelectorAll('.gv-question')).toHaveLength(1);
    const labels = Array.from(slot.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(labels).toContain('Choose another agent');
    expect(labels).toContain('Wait');
    // Nothing folds or closes under a message: the card has no "Later" that would do nothing.
    expect(labels).not.toContain('Later');
    expect(slot.querySelector('.gv-later')).toBeNull();

    // Answered anywhere, it leaves the conversation too: the card has one id everywhere.
    t.ctx.board({ ...board(), escalations: [{ ...question, status: 'answered', answer: 'Wait' }] });
    await settle();
    expect(slot.hidden).toBe(true);
    expect(slot.querySelector('.gv-card')).toBeNull();
  });
});
