/**
 * The links between the Chat and the board (2026-12-05), both ways: a goal on the Canvas and a row
 * of "Waiting for you" open the conversation at the message that waits, with the same decision
 * card there; a message shows its work on the Canvas with its task selected.
 */
import type { ConversationTurn, UiSnapshot } from '@friday/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { decisionItems, mountDecisionsTray } from '../governance/tray.js';
import { deriveBoard, type GoalGroup } from '../model/board.js';
import { createGoalNode } from '../nodes/goal-node.js';
import type { Component } from '../shell/context.js';
import { type Answers, makeContext } from '../test/context.js';
import {
  makeApproval,
  makeEscalation,
  makeGoal,
  makeInboxItem,
  makePlan,
  makeSnapshot,
  makeTask,
} from '../test/fixtures.js';
import { h } from '../ui/dom.js';
import { type ChatView, mountChat } from './index.js';
import { goalOfWaiting, onCanvas, showOnCanvas } from './links.js';
import {
  CONV,
  CONV_2,
  MemoryStorage,
  makeConversation,
  makeMessage,
  makeReply,
  makeWork,
  TASK,
} from './test-support.js';

const GOAL = 'goal_0000000000000000000000gg01';
const NOW = Date.parse('2026-10-17T10:00:00.000Z');
const WAITS = 'turn_0000000000000000000000tm09';

async function settle(times = 60): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

const mounted: Component[] = [];
afterEach(() => {
  for (const c of mounted.splice(0)) c.destroy();
  document.body.replaceChildren();
});

/** A board with one goal whose task asks for an approval, and that goal's conversation among two. */
function waitingBoard(overrides: Partial<UiSnapshot> = {}): UiSnapshot {
  return makeSnapshot({
    goals: [makeGoal()],
    tasks: [makeTask({ goal_id: GOAL, status: 'WAITING', waiting_reason: 'human_approval', agent_key: 'claude-1' })],
    approvals: [makeApproval()],
    ...overrides,
  });
}

/** The goal's conversation: an older exchange, then the message whose work waits for the approval. */
function goalTurns(decisions = [{ kind: 'approval' as const, id: makeApproval().approval_id }]): ConversationTurn[] {
  return [
    makeMessage({ id: 'turn_0000000000000000000000tm07', position: 1, goal_id: 'goal_older', task_id: null }),
    makeReply({ id: 'turn_0000000000000000000000tr08', position: 2, reply_to: 'turn_0000000000000000000000tm07' }),
    makeMessage({
      id: WAITS,
      position: 3,
      text: 'Commit the pricing change',
      mode: 'do',
      status: 'running',
      goal_id: GOAL,
      task_id: TASK,
      work: makeWork({ task_status: 'WAITING', decisions }),
    }),
  ];
}

async function setup(o: { snapshot?: UiSnapshot; answers?: Answers; view?: 'chat' | 'canvas' } = {}) {
  const ctx = makeContext({
    snapshot: o.snapshot ?? waitingBoard(),
    answers: {
      'GET /conversations': {
        conversations: [makeConversation(), makeConversation({ id: CONV_2, title: 'The pricing change' })],
      },
      [`GET /conversations/${CONV}`]: { conversation: makeConversation(), turns: [makeMessage(), makeReply()] },
      [`GET /conversations/${CONV_2}`]: { conversation: makeConversation({ id: CONV_2 }), turns: goalTurns() },
      [`POST /goals/${GOAL}/conversation`]: { conversation_id: CONV_2 },
      ...o.answers,
    },
  });
  ctx.store.patch('ui', { activeView: o.view ?? 'canvas' });
  const container = h('div');
  const rail = h('div');
  document.body.append(container, rail);
  const chat: ChatView = mountChat(ctx, container, { storage: new MemoryStorage() });
  mounted.push(chat);
  await settle();
  return { ctx, chat, rail };
}

describe('"Waiting for you" links into the conversations', () => {
  it('a row opens the conversation at the message that waits, with the same decision card there', async () => {
    const t = await setup();
    const tray = mountDecisionsTray(t.ctx, t.rail);
    mounted.push(tray);
    const row = tray.el.querySelector('.gv-tray-approval') as HTMLElement;
    const link = row.querySelector<HTMLButtonElement>('.ch-open-link') as HTMLButtonElement;
    expect(link.textContent).toBe('Open conversation');
    expect(link.type).toBe('button');

    link.click();
    await settle();
    expect(t.ctx.transport.to('POST', `/goals/${GOAL}/conversation`).map((c) => c.body)).toEqual([{}]);
    const ui = t.ctx.store.select('ui');
    expect(ui.activeView).toBe('chat');
    expect(ui.conversation).toBeNull();
    expect(t.chat.model.state.openId).toBe(CONV_2);
    // The message of that goal, not the end of the conversation or its first message.
    const turn = t.chat.el.querySelector(`.ch-turn[data-turn="${WAITS}"]`) as HTMLElement;
    expect(document.activeElement).toBe(turn);
    expect(t.chat.model.state.focusGoal).toBeNull();
    expect(t.chat.model.state.focusTurn).toBeNull();
    // The decision is there, as the card every other place uses, with the same id.
    expect(turn.querySelector('.ch-decisions .gv-approval')?.textContent).toContain('git commit -m "pricing"');
    expect(turn.querySelector('.ch-work-state')?.textContent).toBe('Waiting for you');
  });

  it('the row itself still opens its card in place: a decision stays answerable where it was', async () => {
    const t = await setup();
    const tray = mountDecisionsTray(t.ctx, t.rail);
    mounted.push(tray);
    const row = tray.el.querySelector('.gv-tray-approval') as HTMLElement;
    (row.querySelector('.gv-tray-row') as HTMLButtonElement).click();
    expect(row.querySelector('.gv-tray-slot .gv-approval')).not.toBeNull();
    expect(t.ctx.store.select('ui').activeView).toBe('canvas');
    expect(t.ctx.transport.to('POST', `/goals/${GOAL}/conversation`)).toHaveLength(0);
    // Its link is a second way, not a replacement, and it is not inside the row's own button.
    expect(row.querySelector('.gv-tray-row .ch-open-link')).toBeNull();
    expect(row.querySelector('.ch-open-link')).not.toBeNull();
  });

  it('what belongs to no goal has no link', async () => {
    const t = await setup({
      snapshot: makeSnapshot({
        tasks: [makeTask({ task_id: 'task_loose', goal_id: null, status: 'WAITING', waiting_reason: 'blocked' })],
        inbox: [makeInboxItem({ mode: 'request' })],
        memories_to_review: 2,
        policy_untrusted: true,
      }),
    });
    const tray = mountDecisionsTray(t.ctx, t.rail);
    mounted.push(tray);
    expect(tray.el.querySelectorAll('.gv-tray-item').length).toBeGreaterThanOrEqual(3);
    expect(tray.el.querySelector('.ch-open-link')).toBeNull();
  });

  it('knows the goal of every kind of row that has one', () => {
    const question = makeEscalation({ task_id: null, goal_id: GOAL });
    const byTask = makeEscalation({ escalation_id: 'esc_task', task_id: TASK, goal_id: null });
    const board = makeSnapshot({
      goals: [makeGoal(), makeGoal({ goal_id: 'goal_plan', status: 'OPEN' })],
      tasks: [
        makeTask({ goal_id: GOAL, status: 'WAITING', waiting_reason: 'human_approval' }),
        makeTask({ task_id: 'task_blocked', goal_id: GOAL, status: 'WAITING', waiting_reason: 'blocked' }),
        makeTask({ task_id: 'task_loose', goal_id: null, status: 'WAITING', waiting_reason: 'blocked' }),
      ],
      approvals: [makeApproval()],
      escalations: [question, byTask],
      plans: { goal_plan: { active: null, proposed: makePlan({ status: 'PROPOSED' }) } },
      memories_to_review: 1,
    });
    const goals = Object.fromEntries(decisionItems(board, NOW).map((i) => [i.key, goalOfWaiting(board, i)]));
    expect(goals[`approval:${makeApproval().approval_id}`]).toBe(GOAL);
    expect(goals[`question:${question.escalation_id}`]).toBe(GOAL);
    expect(goals['question:esc_task']).toBe(GOAL);
    expect(Object.entries(goals).find(([key]) => key.startsWith('plan:'))?.[1]).toBe('goal_plan');
    expect(Object.entries(goals).find(([key]) => key.includes('task_blocked'))?.[1]).toBe(GOAL);
    expect(Object.entries(goals).find(([key]) => key.includes('task_loose'))?.[1]).toBeNull();
    expect(Object.entries(goals).find(([key]) => key.startsWith('memory'))?.[1]).toBeNull();
  });
});

describe('a goal on the Canvas opens its conversation', () => {
  it('"Open conversation" on the goal’s card asks Friday for its conversation and shows it at that goal’s message', async () => {
    const snapshot = waitingBoard();
    const t = await setup({ snapshot });
    const group = deriveBoard(snapshot).groups[0] as GoalGroup;
    const node = createGoalNode(t.ctx, { group });
    document.body.append(node.el);
    mounted.push({ el: node.el, destroy: () => node.destroy() });
    const open = node.el.querySelector<HTMLButtonElement>('[data-action="open-conversation"]') as HTMLButtonElement;
    expect(open.getAttribute('aria-label')).toBe('Open conversation');
    expect(open.title).toContain('Open conversation');

    open.click();
    await settle();
    expect(t.ctx.transport.to('POST', `/goals/${GOAL}/conversation`)).toHaveLength(1);
    expect(t.ctx.store.select('ui').activeView).toBe('chat');
    expect(t.chat.model.state.openId).toBe(CONV_2);
    expect(document.activeElement).toBe(t.chat.el.querySelector(`.ch-turn[data-turn="${WAITS}"]`));
  });

  it('a finished goal has the link too, and a failure to open says so and stays on the board', async () => {
    const goal = makeGoal({ status: 'COMPLETED' });
    const snapshot = makeSnapshot({ goals: [goal] });
    const t = await setup({
      snapshot,
      answers: {
        [`POST /goals/${GOAL}/conversation`]: () => {
          throw new Error('Friday is not reachable');
        },
      },
    });
    const node = createGoalNode(t.ctx, { group: deriveBoard(snapshot).groups[0] as GoalGroup });
    mounted.push({ el: node.el, destroy: () => node.destroy() });
    (node.el.querySelector('[data-action="open-conversation"]') as HTMLButtonElement).click();
    await settle();
    expect(t.ctx.store.select('ui').activeView).toBe('canvas');
    expect(t.ctx.toasts.at(-1)?.kind).toBe('error');
  });

  it('a goal already open in the Chat is brought to its message again, without reading twice for nothing', async () => {
    const t = await setup({ view: 'chat' });
    t.chat.model.open(CONV_2);
    await settle();
    const reads = () => t.ctx.transport.to('GET', `/conversations/${CONV_2}`).length;
    const before = reads();
    t.chat.model.open(CONV_2, { goal: GOAL });
    await settle();
    expect(document.activeElement).toBe(t.chat.el.querySelector(`.ch-turn[data-turn="${WAITS}"]`));
    expect(reads()).toBe(before);
    // A goal the conversation does not hold is looked for once, then let go.
    t.chat.model.open(CONV_2, { goal: 'goal_unknown' });
    await settle();
    expect(reads()).toBe(before + 1);
    expect(t.chat.model.state.focusGoal).toBeNull();
  });
});

describe('a message shows its work on the Canvas', () => {
  const answers = (turns: ConversationTurn[]): Answers => ({
    'GET /conversations': { conversations: [makeConversation()] },
    [`GET /conversations/${CONV}`]: { conversation: makeConversation(), turns },
  });

  it('"Show on canvas" switches to the Canvas with the task of that message selected and brought into view', async () => {
    const t = await setup({
      view: 'chat',
      snapshot: makeSnapshot({ goals: [makeGoal()], tasks: [makeTask({ goal_id: GOAL })] }),
      answers: answers([makeMessage({ mode: 'do' }), makeReply()]),
    });
    t.ctx.store.patch('ui', { drawer: { kind: 'diff', id: TASK } });
    const link = t.chat.el.querySelector<HTMLButtonElement>('.ch-msg .ch-show-canvas') as HTMLButtonElement;
    expect(link.textContent).toBe('Show on canvas');
    link.click();
    const ui = t.ctx.store.select('ui');
    expect(ui.activeView).toBe('canvas');
    expect(ui.selectedTaskId).toBe(TASK);
    expect(ui.revealId).toBe(TASK);
    // A drawer that was open belongs to the conversation that was left.
    expect(ui.drawer).toBeNull();
  });

  it('is offered only while the board still lists the goal, and comes and goes with it', async () => {
    const t = await setup({
      view: 'chat',
      snapshot: makeSnapshot(),
      answers: answers([makeMessage(), makeReply()]),
    });
    expect(t.chat.el.querySelector('.ch-show-canvas')).toBeNull();
    t.ctx.board(makeSnapshot({ goals: [makeGoal()] }));
    await settle();
    expect(t.chat.el.querySelector('.ch-show-canvas')).not.toBeNull();
    expect(onCanvas(t.ctx.store.select('board'), GOAL)).toBe(true);
    expect(onCanvas(t.ctx.store.select('board'), null)).toBe(false);
    // A reply carries no link of its own: the message above it has it.
    expect(t.chat.el.querySelectorAll('.ch-show-canvas')).toHaveLength(1);
  });

  it('a plan’s message selects the first task of its goal; a goal without tasks is shown by its own card', async () => {
    const ctx = makeContext({
      snapshot: makeSnapshot({
        goals: [makeGoal(), makeGoal({ goal_id: 'goal_empty', status: 'OPEN' })],
        tasks: [
          makeTask({ task_id: 'task_first', goal_id: GOAL }),
          makeTask({ task_id: 'task_second', goal_id: GOAL }),
        ],
      }),
    });
    ctx.store.patch('ui', { activeView: 'chat' });
    showOnCanvas(ctx, { goalId: GOAL, taskId: null });
    expect(ctx.store.select('ui')).toMatchObject({ activeView: 'canvas', selectedTaskId: 'task_first' });
    ctx.store.patch('ui', { activeView: 'chat' });
    showOnCanvas(ctx, { goalId: 'goal_empty' });
    expect(ctx.store.select('ui')).toMatchObject({
      activeView: 'canvas',
      selectedTaskId: null,
      revealId: 'goal_empty',
    });
  });

  it('finished work the board hides is shown again first, or there would be nothing to look at', async () => {
    const ctx = makeContext({
      snapshot: makeSnapshot({
        goals: [makeGoal({ status: 'COMPLETED' })],
        tasks: [makeTask({ goal_id: GOAL, status: 'COMPLETED' })],
      }),
    });
    ctx.store.patch('prefs', { showFinished: false });
    showOnCanvas(ctx, { goalId: GOAL, taskId: TASK });
    expect(ctx.store.select('prefs').showFinished).toBe(true);
    expect(ctx.store.select('ui').selectedTaskId).toBe(TASK);

    // Work that still runs leaves the person's choice alone.
    const running = makeContext({
      snapshot: makeSnapshot({ goals: [makeGoal()], tasks: [makeTask({ goal_id: GOAL })] }),
    });
    running.store.patch('prefs', { showFinished: false });
    showOnCanvas(running, { goalId: GOAL, taskId: TASK });
    expect(running.store.select('prefs').showFinished).toBe(false);
  });
});
