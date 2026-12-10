/**
 * Conversations (2026-12-05, docs/CHAT_PLAN.md): Friday's own record of a chat. Messages keep
 * their order and wait in two lines; a message is one goal and has one reply, written in the
 * command that takes the agent's result; a goal belongs to one conversation; what a person has
 * seen is a position; and every row comes back the same from the event log.
 */
import path from 'node:path';
import { sequentialIds } from '@friday/core';
import { openDatabase, type SqlDatabase } from '@friday/db';
import { replay } from '@friday/events';
import {
  type Actor,
  CONVERSATION_EVENT_TYPES,
  ConversationEventPayloads,
  FridayError,
  HarnessRegisterParams,
  isConversationEvent,
  laneOf,
  type TaskView,
  TurnCreateRequest,
} from '@friday/protocol';
import { FakeClock, useTestWorkspace } from '@friday/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { eachFileOnce } from './conversations.js';
import { type Caller, createSnapshot, DOMAIN_TABLES, FridayState, type PlanTaskInput, replayInto } from './index.js';

const PROJECT = 'proj_00000000000000000000000001';
const human: Actor = { kind: 'human', id: 'local-user' };
const brain: Actor = { kind: 'master_brain', id: 'master-brain' };
const SONNET = 'claude-sonnet-5-5';
const ws = useTestWorkspace();

let db: SqlDatabase;
let clock: FakeClock;
let state: FridayState;

beforeEach(() => {
  db = openDatabase(':memory:');
  clock = new FakeClock('2026-12-05T10:00:00.000Z');
  state = new FridayState({ db, clock, ids: sequentialIds(), artifactsDir: path.join(ws().root, 'artifacts') });
  state.ensureProject({ project_id: PROJECT, name: 'shop', root_path: 'C:/demo/shop' });
});

function register(key: string, vendor: 'claude-code' | 'codex' = 'claude-code'): Caller {
  const r = state.registerHarness(
    PROJECT,
    HarnessRegisterParams.parse({
      protocol_version: '1.0',
      harness_key: `fake:${key}`,
      vendor,
      name: key,
      attach_mode: 'spawn',
      project_id: PROJECT,
      capabilities: { task_start: true },
      agent: { agent_key: key, role: 'developer' },
    }),
  );
  return { harness_id: r.harness_id, agent_id: r.agent_id };
}

const planTask = (
  key: string,
  kind: PlanTaskInput['kind'] = 'implementation',
  write: string[] = [`${key}/**`],
): PlanTaskInput => ({
  key,
  change: 'new',
  task_id: null,
  kind,
  summary: `do ${key}`,
  description: null,
  acceptance_criteria: ['done'],
  depends_on: [],
  scope: { write, read: ['**'] },
  role: 'developer',
  priority: 'normal',
  risk_level: 'low',
  note: null,
});

/** The one-task plan the daemon writes for a goal asked or done directly, approved as the person. */
function direct(goalId: string, mode: 'ask' | 'do'): TaskView {
  const v = state.proposePlan(PROJECT, human, goalId, {
    summary: 'one task',
    rationale: '',
    needs_human: null,
    trigger: mode === 'ask' ? 'a question, asked directly' : 'one task, started directly',
    tasks: [mode === 'ask' ? planTask('answer', 'research', []) : planTask('do', 'implementation', ['**'])],
  });
  state.approvePlan(PROJECT, human, v.plan_id, v.version);
  return state.q.goalTasks(PROJECT, goalId)[0] as TaskView;
}

/** A message sent and started the way the daemon does it: queued, then its goal made with the link. */
function send(conversationId: string, text: string, mode: 'ask' | 'do') {
  const turn = state.conversations.addTurn(PROJECT, human, conversationId, { text, mode });
  const goal = state.createGoal(
    PROJECT,
    human,
    { request: text, mode },
    { conversation: { conversation_id: conversationId, turn_id: turn.id } },
  );
  return { turn, goal, task: direct(goal.goal_id, mode) };
}

let reports = 0;
/** An agent takes the task and hands in its result. */
function work(caller: Caller, taskId: string, over: { summary?: string; answer?: string; paths?: string[] } = {}) {
  const run_id = state.claimTask(PROJECT, caller, { task_id: taskId }).run_id;
  state.observeModel(PROJECT, { kind: 'harness', id: caller.harness_id }, { run_id }, SONNET, 'adapter');
  reports += 1;
  state.submitResult(PROJECT, caller, {
    idempotency_key: `report-${reports}`,
    task_id: taskId,
    run_id,
    status: 'completed_claim',
    summary: over.summary ?? 'It is in pricing.ts.',
    ...(over.answer === undefined ? {} : { answer: over.answer }),
    changed_paths: over.paths ?? [],
    checks: [{ name: 'tests', kind: 'test', outcome: 'passed' }],
    notes: [],
    risks: [],
  });
  return run_id;
}

function verify(taskId: string, passed: boolean): TaskView {
  const { verification_id } = state.startVerification(PROJECT, human, taskId);
  state.recordVerificationCheck(PROJECT, human, verification_id, {
    name: 'tests',
    kind: 'test',
    status: passed ? 'PASSED' : 'FAILED',
    exit_code: passed ? 0 : 1,
    artifact_ref: null,
    summary: passed ? '3 passed' : '1 failed',
  });
  return state.finishVerification(PROJECT, human, verification_id, passed, passed ? 'all passed' : 'tests failed');
}

const dump = (): Record<string, unknown[]> =>
  Object.fromEntries(DOMAIN_TABLES.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()]));

const types = (since = 0): string[] => state.store.readSince(PROJECT, since).map((e) => e.type);
const conversationEvents = (since = 0) =>
  state.store.readSince(PROJECT, since).filter((e) => e.type.startsWith('conversation.'));

function expectError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(FridayError);
    expect((e as FridayError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

const fresh = (text = 'How are prices rounded?') =>
  state.conversations.create(PROJECT, human, { first: { text, mode: 'ask' } });

describe('a conversation and its turns', () => {
  it('is created with its first message, queued, and titled by it', () => {
    const { conversation, turn } = fresh('How are prices rounded?\nAnd where?');
    expect(conversation).toMatchObject({
      title: 'How are prices rounded? And where?',
      turn_count: 1,
      last_text: 'How are prices rounded? And where?',
      last_author: 'human',
      state: 'queued',
      waiting: 0,
      unread: false,
      goal_ids: [],
    });
    expect(conversation.id).toMatch(/^conv_/);
    expect(turn).toMatchObject({
      position: 1,
      kind: 'message',
      author: 'human',
      mode: 'ask',
      status: 'queued',
      text: 'How are prices rounded?\nAnd where?',
      pick: null,
      reply_to: null,
      goal_id: null,
      task_id: null,
      run_id: null,
      agent: null,
      summary: null,
      work: null,
      from_turn: null,
    });
    expect(turn?.id).toMatch(/^turn_/);
    expect(types().slice(-2)).toEqual(['conversation.created', 'conversation.turn_added']);
  });

  it('can be created empty, with a title of its own', () => {
    const { conversation, turn } = state.conversations.create(PROJECT, human, { title: '  Pricing  ' });
    expect(turn).toBeNull();
    expect(conversation).toMatchObject({ title: 'Pricing', turn_count: 0, last_text: null, last_author: null });
    expect(conversation.state).toBe('idle');
    expect(state.conversations.create(PROJECT, human).conversation.title).toBe('New conversation');
  });

  it('keeps messages in the order they were sent, and lists the conversation that changed last first', () => {
    const a = fresh('first conversation').conversation;
    clock.advance(1000);
    const b = fresh('second conversation').conversation;
    expect(state.conversations.list(PROJECT).map((c) => c.id)).toEqual([b.id, a.id]);
    clock.advance(1000);
    const two = state.conversations.addTurn(PROJECT, human, a.id, { text: 'and tax?', mode: 'ask' });
    const three = state.conversations.addTurn(PROJECT, human, a.id, { text: 'add a test', mode: 'do' });
    expect([two.position, three.position]).toEqual([2, 3]);
    expect(state.conversations.get(PROJECT, a.id).turns.map((t) => [t.position, t.text])).toEqual([
      [1, 'first conversation'],
      [2, 'and tax?'],
      [3, 'add a test'],
    ]);
    expect(state.conversations.list(PROJECT).map((c) => c.id)).toEqual([a.id, b.id]);
    expect(state.conversations.list(PROJECT, { limit: 1 }).map((c) => c.id)).toEqual([a.id]);
    expect(state.conversations.summary(PROJECT, a.id)).toMatchObject({ turn_count: 3, last_text: 'add a test' });
  });

  it('takes a message of one character and of 4000, and refuses an empty or a longer one', () => {
    const { conversation } = fresh();
    const add = (text: string) => state.conversations.addTurn(PROJECT, human, conversation.id, { text, mode: 'ask' });
    expect(add('k').text).toBe('k');
    expect(add('ok').text).toBe('ok');
    expect(add('x'.repeat(4000)).text).toHaveLength(4000);
    expect(() => add('')).toThrow();
    expect(() => add('   ')).toThrow();
    expect(() => add('x'.repeat(4001))).toThrow();
    // A message that names no mode is a question.
    expect(TurnCreateRequest.parse({ text: 'why?' }).mode).toBe('ask');
    expect(state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'why?' }).mode).toBe('ask');
  });

  it("keeps the person's own choice of agent, and the earlier turn a message acts on", () => {
    const { conversation, turn } = fresh();
    const other = fresh('elsewhere');
    const picked = state.conversations.addTurn(PROJECT, human, conversation.id, {
      text: 'Make this change',
      mode: 'do',
      pick: { agent: 'codex-1', effort: 'high' },
      from_turn: turn?.id,
    });
    expect(picked).toMatchObject({ pick: { agent: 'codex-1', model: null, effort: 'high' }, from_turn: turn?.id });
    // Nothing chosen is "Friday picks".
    const plain = state.conversations.addTurn(PROJECT, human, conversation.id, {
      text: 'and this',
      mode: 'do',
      pick: { agent: null, model: null, effort: null },
    });
    expect(plain.pick).toBeNull();
    expectError(
      () =>
        state.conversations.addTurn(PROJECT, human, conversation.id, {
          text: 'x',
          mode: 'do',
          from_turn: other.turn?.id,
        }),
      'COS-1000',
    );
  });

  it('refuses a message about a message that was taken back, or about a reply to one', () => {
    const { conversation, turn } = fresh('q1');
    const first = turn?.id as string;
    const reply = state.conversations.reply(PROJECT, human, first, { text: 'Raise a to 2.' });
    const q2 = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'q2' }).id;
    state.conversations.changeTurn(PROJECT, human, q2, { status: 'cancelled' });
    const about = (id: string) => () =>
      state.conversations.addTurn(PROJECT, human, conversation.id, {
        text: 'Make this change',
        mode: 'do',
        from_turn: id,
      });
    expectError(about(q2), 'COS-1000');
    expect(about(q2)).toThrow(/taken back/);
    // A message that stands, and its reply, can be acted on.
    expect(about(first)().from_turn).toBe(first);
    expect(about(reply.id)().from_turn).toBe(reply.id);
  });

  it('takes a secret out of a reply before its text is cut, so one that crosses the cut is not kept in part', () => {
    const { turn } = fresh('where is the key?');
    const id = turn?.id as string;
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(60);
    const key = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    // The key block starts before character 4,000 and ends after it.
    const text = `${'a'.repeat(3000)}\n${key}\nThat is the key.`;
    const reply = state.conversations.reply(PROJECT, human, id, {
      text,
      note: { summary: `${'s'.repeat(1990)} ${key}` },
    });
    const stored = state.conversations.get(PROJECT, state.conversations.conversationOf(PROJECT, id)).turns;
    const events = state.store.readSince(PROJECT, 0, { types: ['conversation.turn_replied'], limit: 100 });
    const everywhere = JSON.stringify([reply, stored, events.map((e) => e.payload)]);
    expect(everywhere).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(everywhere).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC');
    expect(reply.text).toContain('[REDACTED:private_key]');
    expect(reply.text).toContain('That is the key.');
  });

  it('returns the first message for a repeated idempotency key', () => {
    const { conversation } = fresh();
    const head = state.store.head(PROJECT);
    const a = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'once' }, { idempotency_key: 'k1' });
    const b = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'once' }, { idempotency_key: 'k1' });
    expect(b.id).toBe(a.id);
    expect(state.store.head(PROJECT)).toBe(head + 1);
    const c1 = state.conversations.create(PROJECT, human, { first: { text: 'new' } }, { idempotency_key: 'c1' });
    const c2 = state.conversations.create(PROJECT, human, { first: { text: 'new' } }, { idempotency_key: 'c1' });
    expect(c2.conversation.id).toBe(c1.conversation.id);
    expect(c2.turn?.id).toBe(c1.turn?.id);
  });

  it('answers 404 for a conversation or a turn that is not there', () => {
    expectError(() => state.conversations.get(PROJECT, 'conv_nope'), 'COS-4005');
    expectError(() => state.conversations.summary(PROJECT, 'conv_nope'), 'COS-4005');
    expectError(() => state.conversations.turn(PROJECT, 'turn_nope'), 'COS-4005');
    expectError(() => state.conversations.addTurn(PROJECT, human, 'conv_nope', { text: 'x' }), 'COS-4005');
    expectError(() => state.conversations.nextQueued(PROJECT, 'conv_nope', 'ask'), 'COS-4005');
    expectError(() => state.conversations.markRead(PROJECT, human, 'conv_nope'), 'COS-4005');
  });
});

describe('the two lines of a conversation', () => {
  it('questions wait behind questions and work behind work, first in first out', () => {
    expect([laneOf('ask'), laneOf('do'), laneOf('plan')]).toEqual(['ask', 'work', 'work']);
    const { conversation, turn } = fresh('q1');
    const cid = conversation.id;
    const q1 = turn?.id as string;
    const add = (text: string, mode: 'ask' | 'do' | 'plan') =>
      state.conversations.addTurn(PROJECT, human, cid, { text, mode }).id;
    const d1 = add('d1', 'do');
    const q2 = add('q2', 'ask');
    const p1 = add('p1', 'plan');
    const next = (lane: 'ask' | 'work') => state.conversations.nextQueued(PROJECT, cid, lane)?.id ?? null;
    expect([next('ask'), next('work')]).toEqual([q1, d1]);

    // One runs per line: the next of that line waits, the other line goes on.
    state.conversations.startTurn(PROJECT, human, q1);
    expect([next('ask'), next('work')]).toEqual([null, d1]);
    expectError(() => state.conversations.startTurn(PROJECT, human, q2), 'COS-2002');
    state.conversations.startTurn(PROJECT, human, d1);
    expect([next('ask'), next('work')]).toEqual([null, null]);
    expectError(() => state.conversations.startTurn(PROJECT, human, p1), 'COS-2002');
    expect(state.conversations.summary(PROJECT, cid).state).toBe('working');

    // A reply frees the line for the next message of it.
    state.conversations.reply(PROJECT, human, q1, { text: 'half up' });
    expect([next('ask'), next('work')]).toEqual([q2, null]);
    state.conversations.reply(PROJECT, human, d1, { text: 'done' });
    expect(next('work')).toBe(p1);
    // A message that ended without an answer frees it too.
    state.conversations.startTurn(PROJECT, human, q2);
    const q3 = add('q3', 'ask');
    expect(next('ask')).toBeNull();
    state.conversations.changeTurn(PROJECT, human, q2, { status: 'failed' }, { reason: 'no worker' });
    expect(next('ask')).toBe(q3);
  });

  it('never starts a message while an older one of its line still waits, whoever asks', () => {
    // Nothing runs, two wait: the state after a restart, or between an answer and the next start.
    const { conversation, turn } = fresh('q1');
    const cid = conversation.id;
    const q1 = turn?.id as string;
    const add = (text: string, mode: 'ask' | 'do' | 'plan') =>
      state.conversations.addTurn(PROJECT, human, cid, { text, mode }).id;
    const q2 = add('q2', 'ask');
    const d1 = add('d1', 'do');
    const p1 = add('p1', 'plan');
    const head = state.store.head(PROJECT);
    const goals = state.q.goals(PROJECT).length;
    const refused = (fn: () => unknown, ahead: string) => {
      try {
        fn();
      } catch (e) {
        expect((e as FridayError).code).toBe('COS-2002');
        expect((e as FridayError).details).toMatchObject({ ahead });
        return;
      }
      throw new Error('expected the start to be refused');
    };
    refused(() => state.conversations.startTurn(PROJECT, human, q2), q1);
    refused(() => state.conversations.startTurn(PROJECT, human, p1), d1);
    // A goal is not made for it either: the whole command is refused.
    refused(
      () =>
        state.createGoal(
          PROJECT,
          human,
          { request: 'q2', mode: 'ask' },
          { conversation: { conversation_id: cid, turn_id: q2 } },
        ),
      q1,
    );
    expect(state.q.goals(PROJECT)).toHaveLength(goals);
    expect(state.store.head(PROJECT)).toBe(head);
    expect(state.conversations.turn(PROJECT, q1).status).toBe('queued');
    // The other line is its own: work starts while a question waits.
    expect(state.conversations.startTurn(PROJECT, human, d1).status).toBe('running');
    // The older one out of the way (it could not start, or was cancelled): the next is next.
    state.conversations.changeTurn(PROJECT, human, q1, { status: 'failed' }, { reason: 'no worker' });
    expect(state.conversations.startTurn(PROJECT, human, q2).status).toBe('running');
    // A message sent after a running one is not held back by it once it is answered.
    state.conversations.reply(PROJECT, human, d1, { text: 'done' });
    expect(state.conversations.startTurn(PROJECT, human, p1).status).toBe('running');
  });

  it('a queued message can be cancelled and leaves the line', () => {
    const { conversation, turn } = fresh('q1');
    const q2 = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'q2' }).id;
    const cancelled = state.conversations.changeTurn(PROJECT, human, turn?.id as string, { status: 'cancelled' });
    expect(cancelled.status).toBe('cancelled');
    expect(state.conversations.nextQueued(PROJECT, conversation.id, 'ask')?.id).toBe(q2);
    expectError(() => state.conversations.startTurn(PROJECT, human, turn?.id as string), 'COS-2002');
  });

  it('lists what can start now over every conversation, and survives a restart', () => {
    const a = fresh('a1');
    state.conversations.addTurn(PROJECT, human, a.conversation.id, { text: 'a2' });
    const aDo = state.conversations.addTurn(PROJECT, human, a.conversation.id, { text: 'a-do', mode: 'do' });
    clock.advance(1000);
    const b = fresh('b1');
    state.conversations.startTurn(PROJECT, human, b.turn?.id as string);
    const bNext = state.conversations.addTurn(PROJECT, human, b.conversation.id, { text: 'b2' });
    expect(state.conversations.startable(PROJECT).map((t) => t.text)).toEqual(['a1', 'a-do']);
    expect(state.conversations.messagesWithStatus(PROJECT, ['running']).map((t) => t.text)).toEqual(['b1']);
    expect(state.conversations.messagesWithStatus(PROJECT, ['queued']).map((t) => t.text)).toEqual([
      'a1',
      'a2',
      'a-do',
      'b2',
    ]);
    expect(state.conversations.messagesWithStatus(PROJECT, [])).toEqual([]);

    // Another Friday on the same database finds the same line.
    const again = new FridayState({ db, clock, ids: sequentialIds(1000) });
    expect(again.conversations.startable(PROJECT).map((t) => t.id)).toEqual([a.turn?.id, aDo.id]);
    again.conversations.reply(PROJECT, human, b.turn?.id as string, { text: 'answered' });
    expect(again.conversations.startable(PROJECT).map((t) => t.id)).toEqual([a.turn?.id, aDo.id, bNext.id]);
  });
});

describe('starting and changing a turn', () => {
  it('starts a queued message once, and later only fills in what was not known', () => {
    const { turn } = fresh();
    const id = turn?.id as string;
    const goal = state.createGoal(PROJECT, human, { request: 'How are prices rounded?', mode: 'ask' });
    const started = state.conversations.startTurn(PROJECT, human, id, { goal_id: goal.goal_id });
    expect(started).toMatchObject({ status: 'running', goal_id: goal.goal_id });
    expect(state.conversations.conversationOfGoal(PROJECT, goal.goal_id)).toMatchObject({ turn_id: id });
    const head = state.store.head(PROJECT);
    // The same again changes nothing.
    expect(state.conversations.startTurn(PROJECT, human, id, { goal_id: goal.goal_id }).status).toBe('running');
    expect(state.conversations.startTurn(PROJECT, human, id).status).toBe('running');
    expect(state.store.head(PROJECT)).toBe(head);
    const task = direct(goal.goal_id, 'ask');
    expect(state.conversations.startTurn(PROJECT, human, id, { task_id: task.task_id }).task_id).toBe(task.task_id);
    expectError(() => state.conversations.startTurn(PROJECT, human, id, { task_id: 'task_other' }), 'COS-2002');
    expectError(() => state.conversations.startTurn(PROJECT, human, id, { goal_id: 'goal_other' }), 'COS-2002');
  });

  it('does not start a reply, an answered or a cancelled message', () => {
    const { turn } = fresh();
    const id = turn?.id as string;
    state.conversations.startTurn(PROJECT, human, id);
    const reply = state.conversations.reply(PROJECT, human, id, { text: 'half up' });
    expectError(() => state.conversations.startTurn(PROJECT, human, id), 'COS-2002');
    expectError(() => state.conversations.startTurn(PROJECT, human, reply.id), 'COS-1000');
  });

  it('moves a message only along its own states, and the same change twice has one effect', () => {
    const { conversation, turn } = fresh();
    const id = turn?.id as string;
    const change = (status: 'queued' | 'running' | 'answered' | 'failed' | 'cancelled', of = id) =>
      state.conversations.changeTurn(PROJECT, human, of, { status });
    expectError(() => change('answered'), 'COS-2002');
    expectError(() => change('running'), 'COS-2002');
    state.conversations.startTurn(PROJECT, human, id);
    expect(change('cancelled').status).toBe('cancelled');
    const head = state.store.head(PROJECT);
    expect(change('cancelled').status).toBe('cancelled');
    expect(state.store.head(PROJECT)).toBe(head);
    expectError(() => change('failed'), 'COS-2002');
    expectError(() => change('running'), 'COS-2002');

    const second = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'again' }).id;
    state.conversations.startTurn(PROJECT, human, second);
    expect(change('failed', second).status).toBe('failed');
    expect(state.conversations.summary(PROJECT, conversation.id).state).toBe('failed');
    const third = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'third' }).id;
    state.conversations.startTurn(PROJECT, human, third);
    expect(change('answered', third).status).toBe('answered');
    // A reply's status is not a thing that changes, and an unknown field is refused.
    const reply = state.conversations.reply(PROJECT, human, third, { text: 'so' });
    expectError(() => change('failed', reply.id), 'COS-1000');
    expect(() =>
      state.conversations.changeTurn(PROJECT, human, third, { text: 'rewritten' } as unknown as { status: 'failed' }),
    ).toThrow();
    // Other fields of a turn can be filled in.
    expect(
      state.conversations.changeTurn(PROJECT, human, reply.id, { note: { summary: 'short', decided: ['round up'] } })
        .summary,
    ).toBe('short');
  });
});

describe('one reply per message', () => {
  it('writes the reply once and writes it again in place, and the message is answered', () => {
    const { conversation, turn } = fresh();
    const id = turn?.id as string;
    state.conversations.startTurn(PROJECT, human, id);
    const first = state.conversations.reply(PROJECT, human, id, {
      text: 'Half up.',
      agent_key: 'claude-1',
      connection: 'claude-code',
      model: SONNET,
      effort: 'medium',
      run_id: 'run_1',
      revision: 'abc123',
      note: { summary: 'Half up.', found: ['pricing.ts rounds half up'] },
    });
    expect(first).toMatchObject({
      position: 2,
      kind: 'reply',
      author: 'agent',
      status: 'answered',
      mode: null,
      reply_to: id,
      text: 'Half up.',
      run_id: 'run_1',
      agent: { key: 'claude-1', host: 'claude-code', label: 'Claude Code', model: SONNET, effort: 'medium' },
      summary: 'Half up.',
      work: null,
    });
    expect(state.conversations.turn(PROJECT, id).status).toBe('answered');
    expect(state.conversations.replyOf(PROJECT, id)?.id).toBe(first.id);

    clock.advance(60_000);
    const later = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'thanks' });
    const second = state.conversations.reply(PROJECT, human, id, {
      text: 'Half up, to two decimals.',
      run_id: 'run_2',
    });
    expect(second).toMatchObject({ id: first.id, position: 2, text: 'Half up, to two decimals.', run_id: 'run_2' });
    expect(second.created_at).toBe(first.created_at);
    const turns = state.conversations.get(PROJECT, conversation.id).turns;
    expect(turns.map((t) => [t.position, t.kind])).toEqual([
      [1, 'message'],
      [2, 'reply'],
      [3, 'message'],
    ]);
    expect(turns.filter((t) => t.reply_to === id)).toHaveLength(1);
    expect(later.position).toBe(3);
    const events = conversationEvents().filter((e) => e.type === 'conversation.turn_replied');
    expect(events.map((e) => (e.payload as { revised: boolean }).revised)).toEqual([false, true]);
  });

  it('is a rule of the table too: a second reply row for a message cannot be written', () => {
    const { conversation, turn } = fresh();
    state.conversations.reply(PROJECT, human, turn?.id as string, { text: 'one' });
    const insert = (id: string, position: number, replyTo: string) =>
      db
        .prepare(
          `INSERT INTO conversation_turns (id, project_id, conversation_id, position, kind, author, status, text, reply_to,
             created_at, updated_at) VALUES (?, ?, ?, ?, 'reply', 'agent', 'answered', 'two', ?, 'now', 'now')`,
        )
        .run(id, PROJECT, conversation.id, position, replyTo);
    expect(() => insert('turn_second', 3, turn?.id as string)).toThrow(/UNIQUE/i);
    // And a position is taken once per conversation.
    expect(() => insert('turn_third', 2, 'turn_elsewhere')).toThrow(/UNIQUE/i);
  });

  it('keeps a long reply whole in an artifact, with its beginning beside the turn', () => {
    const { conversation, turn } = fresh();
    const long = `${'Rounding. '.repeat(900)}END`;
    const reply = state.conversations.reply(PROJECT, human, turn?.id as string, { text: long });
    expect(reply.text).toBe(long);
    const row = db.prepare('SELECT text, text_artifact_ref FROM conversation_turns WHERE id = ?').get<{
      text: string;
      text_artifact_ref: string | null;
    }>(reply.id);
    expect(row?.text).toHaveLength(4000);
    expect(row?.text_artifact_ref).toMatch(/^artifact_/);
    expect(state.conversations.get(PROJECT, conversation.id).turns[1]?.text).toBe(long);
    // The list shows a beginning only.
    expect(state.conversations.summary(PROJECT, conversation.id).last_text?.length).toBeLessThanOrEqual(240);
    // Without the artifact's file the beginning is still there.
    const bare = new FridayState({ db, clock, ids: sequentialIds(5000) });
    expect(bare.conversations.get(PROJECT, conversation.id).turns[1]?.text).toHaveLength(4000);
  });

  it('refuses an empty reply and a reply to a reply', () => {
    const { turn } = fresh();
    const reply = state.conversations.reply(PROJECT, human, turn?.id as string, { text: 'one' });
    expectError(() => state.conversations.reply(PROJECT, human, turn?.id as string, { text: '  ' }), 'COS-1000');
    expectError(() => state.conversations.reply(PROJECT, human, reply.id, { text: 'two' }), 'COS-1000');
  });
});

describe('what a person has seen', () => {
  it('is a position: a turn of someone else past it is unread, and reading only moves forward', () => {
    const { conversation, turn } = fresh();
    const cid = conversation.id;
    const unread = () => state.conversations.summary(PROJECT, cid).unread;
    const readAt = () =>
      db.prepare('SELECT read_position FROM conversations WHERE id = ?').get<{ read_position: number }>(cid)
        ?.read_position;
    // The person's own message is not news to them.
    expect(unread()).toBe(false);
    state.conversations.reply(PROJECT, human, turn?.id as string, { text: 'Half up.' });
    expect(unread()).toBe(true);
    // Seen up to their own message only: the reply after it is still unread.
    expect(state.conversations.markRead(PROJECT, human, cid, 1).unread).toBe(true);
    expect(readAt()).toBe(1);
    expect(state.conversations.markRead(PROJECT, human, cid).unread).toBe(false);
    expect(readAt()).toBe(2);
    // Never backwards, never past the end, and the same again writes nothing.
    const head = state.store.head(PROJECT);
    state.conversations.markRead(PROJECT, human, cid, 1);
    state.conversations.markRead(PROJECT, human, cid, 99);
    state.conversations.markRead(PROJECT, human, cid, -5);
    expect(readAt()).toBe(2);
    expect(state.store.head(PROJECT)).toBe(head);

    const next = state.conversations.addTurn(PROJECT, human, cid, { text: 'and tax?' });
    expect(unread()).toBe(false);
    state.conversations.reply(PROJECT, human, next.id, { text: 'Before tax.' });
    expect(unread()).toBe(true);
    state.conversations.markRead(PROJECT, human, cid, 99);
    expect(readAt()).toBe(4);
    // A reply written again was not seen yet.
    state.conversations.reply(PROJECT, human, turn?.id as string, { text: 'Half up, always.' });
    expect(unread()).toBe(true);
    expect(readAt()).toBe(1);
  });

  it("a question's answer seen in the conversation is seen on the board too", () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { goal, task } = send(conversation.id, 'How are prices rounded?', 'ask');
    work(register('claude-1'), task.task_id, { answer: 'Half up.' });
    const before = state.store.head(PROJECT);
    state.conversations.markRead(PROJECT, human, conversation.id);
    expect(types(before)).toEqual(['conversation.read', 'goal.answer_read']);
    expect(state.store.readSince(PROJECT, before).at(-1)?.payload).toEqual({ goal_id: goal.goal_id });
  });
});

describe('a goal belongs to one conversation', () => {
  it('links a goal once: the same link again is nothing, another is refused', () => {
    const a = fresh('a');
    const b = fresh('b');
    const goal = state.createGoal(PROJECT, human, { request: 'Ship discounts', plan: false });
    const link = state.conversations.linkGoal(PROJECT, human, a.conversation.id, goal.goal_id);
    expect(link).toMatchObject({ goal_id: goal.goal_id, conversation_id: a.conversation.id, turn_id: null });
    const head = state.store.head(PROJECT);
    expect(state.conversations.linkGoal(PROJECT, human, a.conversation.id, goal.goal_id)).toEqual(link);
    expect(state.store.head(PROJECT)).toBe(head);
    expectError(() => state.conversations.linkGoal(PROJECT, human, b.conversation.id, goal.goal_id), 'COS-2002');
    expectError(
      () => state.conversations.linkGoal(PROJECT, human, a.conversation.id, goal.goal_id, a.turn?.id),
      'COS-2002',
    );
    expect(state.conversations.summary(PROJECT, a.conversation.id).goal_ids).toEqual([goal.goal_id]);
    expect(state.conversations.conversationOfGoal(PROJECT, 'goal_nope')).toBeNull();
    // Linked to the conversation and to none of its messages.
    expect(state.conversations.turnOfGoal(PROJECT, goal.goal_id)).toBeNull();
    expectError(() => state.conversations.linkGoal(PROJECT, human, a.conversation.id, 'goal_nope'), 'COS-2006');
  });

  it('a message is one goal, and only a message of the same conversation takes one', () => {
    const a = fresh('a');
    const b = fresh('b');
    const g1 = state.createGoal(PROJECT, human, { request: 'Ship discounts', plan: false });
    const g2 = state.createGoal(PROJECT, human, { request: 'Ship coupons', plan: false });
    state.conversations.linkGoal(PROJECT, human, a.conversation.id, g1.goal_id, a.turn?.id);
    expect(state.conversations.turnOfGoal(PROJECT, g1.goal_id)?.id).toBe(a.turn?.id);
    expect(state.conversations.turn(PROJECT, a.turn?.id as string).goal_id).toBe(g1.goal_id);
    expectError(
      () => state.conversations.linkGoal(PROJECT, human, a.conversation.id, g2.goal_id, a.turn?.id),
      'COS-2002',
    );
    expectError(
      () => state.conversations.linkGoal(PROJECT, human, a.conversation.id, g2.goal_id, b.turn?.id),
      'COS-1000',
    );
  });
});

describe('a goal made for a message', () => {
  it('is written with its link and starts the message, all in one command', () => {
    const { conversation, turn } = fresh();
    const before = state.store.head(PROJECT);
    const goal = state.createGoal(
      PROJECT,
      human,
      { request: 'How are prices rounded?', mode: 'ask' },
      { conversation: { conversation_id: conversation.id, turn_id: turn?.id } },
    );
    const events = state.store.readSince(PROJECT, before);
    expect(events.map((e) => e.type)).toEqual([
      'goal.created',
      'conversation.goal_linked',
      'conversation.turn_started',
    ]);
    // One command: one time for all three.
    expect(new Set(events.map((e) => e.occurred_at)).size).toBe(1);
    expect(state.conversations.turnOfGoal(PROJECT, goal.goal_id)).toMatchObject({
      id: turn?.id,
      status: 'running',
      goal_id: goal.goal_id,
      work: { goal_status: 'OPEN', task_status: null, attempts: [], planner_calls: 0, wait: null },
    });
    expect(state.conversations.conversationOfGoal(PROJECT, goal.goal_id)).toMatchObject({
      conversation_id: conversation.id,
      turn_id: turn?.id,
    });
    expect(state.conversations.summary(PROJECT, conversation.id)).toMatchObject({
      state: 'working',
      goal_ids: [goal.goal_id],
    });
  });

  it('takes a message of one or two characters; a goal made any other way keeps its floor', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const turn = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'ok', mode: 'ask' });
    expect(() => state.createGoal(PROJECT, human, { request: 'ok', mode: 'ask' })).toThrow();
    const goal = state.createGoal(
      PROJECT,
      human,
      { request: 'ok', mode: 'ask' },
      { conversation: { conversation_id: conversation.id, turn_id: turn.id } },
    );
    expect(goal).toMatchObject({ request: 'ok', mode: 'ask', status: 'OPEN' });
    // "ok" is a message: it approves nothing and asks for no plan.
    expect(state.q.approvals(PROJECT)).toEqual([]);
    const created = state.store.readSince(PROJECT, 0, { types: ['goal.created'] }).at(-1);
    expect(created?.payload).toMatchObject({ plan_requested: false });
  });

  it('is not made for a message that was cancelled meanwhile, or whose line is taken', () => {
    const { conversation, turn } = fresh('q1');
    const q2 = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'q2' });
    const make = (turnId: string, mode: 'ask' | 'do' = 'ask') =>
      state.createGoal(
        PROJECT,
        human,
        { request: 'How are prices rounded?', mode },
        { conversation: { conversation_id: conversation.id, turn_id: turnId } },
      );
    make(turn?.id as string);
    const head = state.store.head(PROJECT);
    const goals = state.q.goals(PROJECT).length;
    // The line of questions is taken by the first.
    expectError(() => make(q2.id), 'COS-2002');
    // A message is taken up the way it was sent.
    expectError(() => make(q2.id, 'do'), 'COS-1000');
    state.conversations.changeTurn(PROJECT, human, q2.id, { status: 'cancelled' });
    expectError(() => make(q2.id), 'COS-2002');
    expectError(() => make('turn_nope'), 'COS-4005');
    // Nothing of a refused command stays: no goal without its message.
    expect(state.q.goals(PROJECT)).toHaveLength(goals);
    expect(state.store.head(PROJECT)).toBe(head + 1);
  });

  it('can join a conversation without being the goal of a message', () => {
    const { conversation, turn } = fresh();
    const goal = state.createGoal(
      PROJECT,
      human,
      { request: 'Ship discounts', plan: false },
      { conversation: { conversation_id: conversation.id } },
    );
    expect(state.conversations.conversationOfGoal(PROJECT, goal.goal_id)).toMatchObject({ turn_id: null });
    // The message that waits there is not taken up by it.
    expect(state.conversations.turn(PROJECT, turn?.id as string)).toMatchObject({ status: 'queued', goal_id: null });
  });
});

describe("the agent's result is the reply", () => {
  it('writes the answer of a question as the reply, with who wrote it, in the command that takes the result', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn, goal, task } = send(conversation.id, 'How are prices rounded?', 'ask');
    const claude = register('claude-1');
    const before = state.store.head(PROJECT);
    const run_id = work(claude, task.task_id, { summary: 'They round half up.', answer: 'Half up, in pricing.ts.' });
    const reported = state.store.readSince(PROJECT, before).filter((e) => e.actor.kind === 'agent');
    expect(reported.map((e) => e.type)).toContain('conversation.turn_replied');
    // The claim and the reply are one command.
    expect(new Set(reported.map((e) => e.occurred_at)).size).toBe(1);

    const detail = state.conversations.get(PROJECT, conversation.id);
    expect(detail.turns).toHaveLength(2);
    expect(detail.turns[0]).toMatchObject({ id: turn.id, status: 'answered', task_id: task.task_id, run_id });
    expect(detail.turns[1]).toMatchObject({
      kind: 'reply',
      author: 'agent',
      reply_to: turn.id,
      text: 'Half up, in pricing.ts.',
      summary: 'They round half up.',
      goal_id: goal.goal_id,
      task_id: task.task_id,
      run_id,
      agent: { key: 'claude-1', host: 'claude-code', label: 'Claude Code', model: SONNET, effort: null },
    });
    expect(detail.conversation).toMatchObject({ unread: true, last_author: 'agent', turn_count: 2 });
    // The line of questions is free again.
    const next = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'and tax?' });
    expect(state.conversations.nextQueued(PROJECT, conversation.id, 'ask')?.id).toBe(next.id);
  });

  it('a result without an answer field still answers: the summary is the reply', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn, task } = send(conversation.id, 'How are prices rounded?', 'ask');
    work(register('claude-1'), task.task_id, { summary: 'They round half up.' });
    expect(state.conversations.replyOf(PROJECT, turn.id)).toMatchObject({
      text: 'They round half up.',
      summary: 'They round half up.',
    });
  });

  it('takes a result that says nothing: Friday says so in the reply, and the result is kept', () => {
    // A summary of spaces alone is a valid result; refusing it would leave the run and task stuck.
    const { conversation } = state.conversations.create(PROJECT, human);
    const claude = register('claude-1');
    const asked = send(conversation.id, 'How are prices rounded?', 'ask');
    const run_id = work(claude, asked.task.task_id, { summary: ' \n ' });
    expect(state.q.run(run_id).claim).toMatchObject({ summary: ' \n ' });
    expect(state.q.task(PROJECT, asked.task.task_id).status).not.toBe('RUNNING');
    expect(state.conversations.turn(PROJECT, asked.turn.id).status).toBe('answered');
    expect(state.conversations.replyOf(PROJECT, asked.turn.id)).toMatchObject({
      text: 'The agent finished without a summary.',
      summary: 'The agent finished without a summary.',
      run_id,
    });
    // An answer of spaces alone is no answer: the summary is the reply.
    const done = send(conversation.id, 'Add a rounding test', 'do');
    work(claude, done.task.task_id, { summary: '  Added the test.  ', answer: ' \t\n' });
    expect(state.conversations.replyOf(PROJECT, done.turn.id)).toMatchObject({
      text: 'Added the test.',
      summary: 'Added the test.',
    });
  });

  it('keeps what an agent says back for one task done directly, not only for a question', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn, task } = send(conversation.id, 'Add a rounding test', 'do');
    expect(task.kind).toBe('implementation');
    const run_id = work(register('codex-1', 'codex'), task.task_id, {
      summary: 'Added the test.',
      answer: 'I added rounding.test.ts with three cases.',
      paths: ['test/rounding.test.ts'],
    });
    const claim = state.q.run(run_id).claim as { answer_ref?: string; answer_preview?: string; answer_chars?: number };
    expect(claim.answer_ref).toMatch(/^artifact_/);
    expect(claim).toMatchObject({ answer_preview: 'I added rounding.test.ts with three cases.', answer_chars: 42 });
    expect(state.conversations.replyOf(PROJECT, turn.id)).toMatchObject({
      text: 'I added rounding.test.ts with three cases.',
      agent: { key: 'codex-1', host: 'codex', label: 'Codex' },
    });
    // The work line is free once the agent has reported, while its checks still run.
    expect(state.conversations.turn(PROJECT, turn.id).status).toBe('answered');
    expect(state.conversations.summary(PROJECT, conversation.id).state).toBe('working');
  });

  it('a task of a goal with no conversation, and a task that is not of a direct goal, keep the old rule', () => {
    const goal = state.createGoal(PROJECT, human, { request: 'Ship discounts', plan: false });
    const v = state.proposePlan(PROJECT, human, goal.goal_id, {
      summary: 'the plan',
      rationale: '',
      needs_human: null,
      trigger: 'human',
      tasks: [planTask('api')],
    });
    state.approvePlan(PROJECT, human, v.plan_id, v.version);
    const task = state.q.goalTasks(PROJECT, goal.goal_id)[0] as TaskView;
    const before = state.store.head(PROJECT);
    const run_id = work(register('claude-1'), task.task_id, { answer: 'not a question' });
    expect(conversationEvents(before)).toEqual([]);
    expect(state.q.run(run_id).claim).not.toHaveProperty('answer_ref');
  });

  it('the same task reporting again after rework writes the one reply again', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn, task } = send(conversation.id, 'Add a rounding test', 'do');
    const codex = register('codex-1', 'codex');
    const first = work(codex, task.task_id, { summary: 'Added the test.', answer: 'First try.' });
    const reply = state.conversations.replyOf(PROJECT, turn.id);
    expect(reply).toMatchObject({ text: 'First try.', run_id: first });
    state.conversations.markRead(PROJECT, human, conversation.id);

    // Its checks fail: the message keeps its reply, and the work shows the failure.
    expect(verify(task.task_id, false).status).toBe('FAILED');
    expect(state.conversations.turn(PROJECT, turn.id)).toMatchObject({
      status: 'answered',
      work: { task_status: 'FAILED', verification: 'failed', checks: [{ name: 'tests', outcome: 'failed' }] },
    });
    expect(state.conversations.summary(PROJECT, conversation.id).state).toBe('failed');

    state.reworkTask(PROJECT, human, task.task_id, 'the test fails');
    clock.advance(60_000);
    const second = work(codex, task.task_id, { summary: 'Fixed the test.', answer: 'Second try.' });
    const again = state.conversations.replyOf(PROJECT, turn.id);
    expect(again).toMatchObject({ id: reply?.id, position: reply?.position, text: 'Second try.', run_id: second });
    expect(again?.summary).toBe('Fixed the test.');
    const detail = state.conversations.get(PROJECT, conversation.id);
    expect(detail.turns.filter((t) => t.kind === 'reply')).toHaveLength(1);
    expect(detail.conversation.unread).toBe(true);
    expect(detail.turns[0]?.work?.attempts.map((a) => [a.run_id, a.number])).toEqual([
      [first, 1],
      [second, 2],
    ]);
    expect(verify(task.task_id, true).status).toBe('COMPLETED');
    expect(state.conversations.turn(PROJECT, turn.id).work).toMatchObject({
      task_status: 'COMPLETED',
      verification: 'passed',
      checks: [{ name: 'tests', outcome: 'passed' }],
    });
  });
});

describe('a turn that ends without an answer', () => {
  it('is cancelled with its task, in the command that cancels the task', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn, task } = send(conversation.id, 'How are prices rounded?', 'ask');
    const before = state.store.head(PROJECT);
    state.cancelTask(PROJECT, human, task.task_id, 'stopped by the person');
    const events = state.store.readSince(PROJECT, before);
    // Its goal, which was that one task, ends with it: nothing is left that could complete it.
    expect(events.map((e) => e.type)).toEqual(['task.cancelled', 'conversation.turn_changed', 'goal.status_changed']);
    expect(new Set(events.map((e) => e.occurred_at)).size).toBe(1);
    expect(events[1]?.payload).toMatchObject({ turn_id: turn.id, changes: { status: 'cancelled' } });
    expect(state.conversations.turn(PROJECT, turn.id)).toMatchObject({
      status: 'cancelled',
      work: { task_status: 'CANCELLED', goal_status: 'CANCELLED' },
    });
    // The line is free for the next question.
    const next = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'and tax?' });
    expect(state.conversations.nextQueued(PROJECT, conversation.id, 'ask')?.id).toBe(next.id);
  });

  it('is cancelled with its goal, also before the goal has a task', () => {
    const { conversation, turn } = fresh();
    const goal = state.createGoal(
      PROJECT,
      human,
      { request: 'How are prices rounded?', mode: 'ask' },
      { conversation: { conversation_id: conversation.id, turn_id: turn?.id } },
    );
    const before = state.store.head(PROJECT);
    state.cancelGoal(PROJECT, human, goal.goal_id, 'not needed');
    expect(types(before)).toEqual(['goal.status_changed', 'conversation.turn_changed']);
    expect(state.conversations.turn(PROJECT, turn?.id as string)).toMatchObject({
      status: 'cancelled',
      work: { goal_status: 'CANCELLED' },
    });
    // With a task: once, by the task; the goal's own cancellation adds nothing.
    const other = state.conversations.create(PROJECT, human).conversation;
    const sent = send(other.id, 'Add a rounding test', 'do');
    state.cancelGoal(PROJECT, human, sent.goal.goal_id, 'not needed');
    const changed = conversationEvents().filter(
      (e) => e.type === 'conversation.turn_changed' && (e.payload as { turn_id: string }).turn_id === sent.turn.id,
    );
    expect(changed).toHaveLength(1);
    expect(state.conversations.turn(PROJECT, sent.turn.id).status).toBe('cancelled');
  });

  it('a message that has its reply keeps it when its task is cancelled afterwards', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn, task } = send(conversation.id, 'Add a rounding test', 'do');
    work(register('codex-1', 'codex'), task.task_id, { answer: 'Added.' });
    state.cancelTask(PROJECT, human, task.task_id, 'stopped while its checks ran');
    expect(state.conversations.turn(PROJECT, turn.id).status).toBe('answered');
    expect(state.conversations.replyOf(PROJECT, turn.id)?.text).toBe('Added.');
  });
});

describe('a goal asked or done directly whose one task is cancelled', () => {
  it('ends cancelled with its task, in the same command, and closes what it asked', () => {
    for (const mode of ['ask', 'do'] as const) {
      const { conversation } = state.conversations.create(PROJECT, human);
      const { turn, goal, task } = send(
        conversation.id,
        mode === 'ask' ? 'How are prices rounded?' : 'Add a test',
        mode,
      );
      expect(state.q.goal(PROJECT, goal.goal_id).status).toBe('ACTIVE');
      const question = state.raiseEscalation(PROJECT, brain, {
        kind: 'ambiguous_intent',
        goal_id: goal.goal_id,
        task_id: null,
        question: 'Which rounding?',
        options: [],
        details: {},
      });
      const before = state.store.head(PROJECT);
      state.cancelTask(PROJECT, human, task.task_id, 'stopped by the person');
      const events = state.store.readSince(PROJECT, before);
      expect(new Set(events.map((e) => e.occurred_at)).size).toBe(1);
      const ended = events.find((e) => e.type === 'goal.status_changed');
      expect(ended?.payload).toMatchObject({
        goal_id: goal.goal_id,
        transition: {
          from: 'ACTIVE',
          to: 'CANCELLED',
          trigger: 'cancelled',
          reason: 'its only task was cancelled: stopped by the person',
        },
      });
      expect(state.q.goal(PROJECT, goal.goal_id).status).toBe('CANCELLED');
      expect(state.q.escalation(question)).toMatchObject({ status: 'answered' });
      expect(state.conversations.turn(PROJECT, turn.id)).toMatchObject({
        status: 'cancelled',
        work: { goal_status: 'CANCELLED', task_status: 'CANCELLED' },
      });
      // Nothing is left to cancel: the goal's own cancellation is refused as for any ended goal.
      expectError(() => state.cancelGoal(PROJECT, human, goal.goal_id, 'again'), 'COS-2002');
      expect(state.conversations.summary(PROJECT, conversation.id).state).toBe('idle');
    }
  });

  it('ends cancelled though its agent had answered: the reply stays, the goal does not stay open', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn, goal, task } = send(conversation.id, 'Add a rounding test', 'do');
    work(register('codex-1', 'codex'), task.task_id, { answer: 'Added.' });
    state.cancelTask(PROJECT, human, task.task_id, 'stopped while its checks ran');
    expect(state.q.goal(PROJECT, goal.goal_id).status).toBe('CANCELLED');
    expect(state.conversations.turn(PROJECT, turn.id).status).toBe('answered');
  });

  it('leaves a planned goal open when a task of it is cancelled, also its only one', () => {
    const goal = state.createGoal(PROJECT, human, { request: 'Round prices up', mode: 'plan', plan: false });
    const v = state.proposePlan(PROJECT, human, goal.goal_id, {
      summary: 'one task',
      rationale: '',
      needs_human: null,
      trigger: 'written by a human',
      tasks: [planTask('a')],
    });
    state.approvePlan(PROJECT, human, v.plan_id, v.version);
    const task = state.q.goalTasks(PROJECT, goal.goal_id)[0] as TaskView;
    state.cancelTask(PROJECT, human, task.task_id, 'not this way');
    expect(state.q.goal(PROJECT, goal.goal_id).status).toBe('ACTIVE');
  });

  it('stays open while a revision a person asked for waits for their decision, and is cancelled once by its own cancellation', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { goal, task } = send(conversation.id, 'Add a rounding test', 'do');
    // A person asked for a plan of it after all: version 2 waits for them.
    state.proposePlan(PROJECT, human, goal.goal_id, {
      summary: 'two steps instead',
      rationale: '',
      needs_human: null,
      trigger: 'written by a human',
      tasks: [{ ...planTask('do'), change: 'drop', task_id: task.task_id }, planTask('first'), planTask('second')],
      base_version: 1,
    });
    state.cancelTask(PROJECT, human, task.task_id, 'the plan replaces it');
    expect(state.q.goal(PROJECT, goal.goal_id).status).toBe('ACTIVE');
    // Cancelling the goal itself writes one status change, not one more for its cancelled task.
    const before = state.store.head(PROJECT);
    state.cancelGoal(PROJECT, human, goal.goal_id, 'not needed');
    expect(types(before).filter((t) => t === 'goal.status_changed')).toHaveLength(1);
    expect(state.q.goal(PROJECT, goal.goal_id).status).toBe('CANCELLED');
  });

  it('stays open when an approved revision drops its one task for new ones', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { goal, task } = send(conversation.id, 'Add a rounding test', 'do');
    const v2 = state.proposePlan(PROJECT, human, goal.goal_id, {
      summary: 'two steps instead',
      rationale: '',
      needs_human: null,
      trigger: 'written by a human',
      tasks: [{ ...planTask('do'), change: 'drop', task_id: task.task_id }, planTask('first'), planTask('second')],
      base_version: 1,
    });
    const r = state.approvePlan(PROJECT, human, v2.plan_id, v2.version);
    expect(r.dropped.map((t) => t.status)).toEqual(['CANCELLED']);
    expect(r.created).toHaveLength(2);
    expect(state.q.goal(PROJECT, goal.goal_id).status).toBe('ACTIVE');
  });

  it('comes back cancelled from the event log', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { goal, task } = send(conversation.id, 'How are prices rounded?', 'ask');
    state.cancelTask(PROJECT, human, task.task_id, 'stopped by the person');
    const before = dump();
    replay(db, state.store, PROJECT, state.projector);
    expect(dump()).toEqual(before);
    expect(state.q.goal(PROJECT, goal.goal_id).status).toBe('CANCELLED');
  });
});

describe('a planned goal', () => {
  const proposal = (summary: string, keys: string[]) => ({
    summary,
    rationale: '',
    needs_human: null,
    trigger: 'first plan',
    tasks: keys.map((k) => planTask(k)),
  });

  it('is answered by its plan, which frees the work line while the plan waits for the person', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const turn = state.conversations.addTurn(PROJECT, human, conversation.id, {
      text: 'Plan the discount codes',
      mode: 'plan',
    });
    const goal = state.createGoal(
      PROJECT,
      human,
      { request: 'Plan the discount codes', mode: 'plan' },
      { conversation: { conversation_id: conversation.id, turn_id: turn.id } },
    );
    const queued = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'then a test', mode: 'do' });
    expect(state.conversations.nextQueued(PROJECT, conversation.id, 'work')).toBeNull();

    const before = state.store.head(PROJECT);
    const v = state.proposePlan(PROJECT, brain, goal.goal_id, proposal('Two tasks: api, then ui.', ['api', 'ui']));
    expect(types(before)).toEqual(['plan.proposed', 'goal.updated', 'conversation.turn_replied']);
    expect(state.conversations.replyOf(PROJECT, turn.id)).toMatchObject({
      author: 'system',
      text: 'Two tasks: api, then ui.',
      agent: null,
    });
    expect(state.conversations.turn(PROJECT, turn.id)).toMatchObject({
      status: 'answered',
      task_id: null,
      work: { decisions: [{ kind: 'plan', id: v.plan_id }], task_status: null },
    });
    expect(state.conversations.summary(PROJECT, conversation.id)).toMatchObject({ state: 'waiting', waiting: 1 });
    expect(state.conversations.nextQueued(PROJECT, conversation.id, 'work')?.id).toBe(queued.id);

    // Its tasks report into the plan's own records, and the plan stays the reply.
    state.approvePlan(PROJECT, human, v.plan_id, v.version);
    const [api] = state.q.goalTasks(PROJECT, goal.goal_id);
    const run_id = work(register('claude-1'), api?.task_id as string, { answer: 'api done', paths: ['api/a.ts'] });
    expect(state.conversations.replyOf(PROJECT, turn.id)?.text).toBe('Two tasks: api, then ui.');
    expect(state.conversations.turn(PROJECT, turn.id).work).toMatchObject({
      decisions: [],
      attempts: [{ run_id, number: 1, agent_key: 'claude-1' }],
      changed_paths: ['api/a.ts'],
      verification: 'pending',
    });

    // A later version is the same reply, written again.
    const reply = state.conversations.replyOf(PROJECT, turn.id);
    state.proposePlan(PROJECT, human, goal.goal_id, {
      ...proposal('Three tasks now.', ['docs']),
      base_version: v.version,
    });
    expect(state.conversations.replyOf(PROJECT, turn.id)).toMatchObject({
      id: reply?.id,
      author: 'human',
      text: 'Three tasks now.',
    });
  });

  it('cancelled before any plan: its message is cancelled with it', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const turn = state.conversations.addTurn(PROJECT, human, conversation.id, { text: 'Plan it', mode: 'plan' });
    const goal = state.createGoal(
      PROJECT,
      human,
      { request: 'Plan it', mode: 'plan' },
      { conversation: { conversation_id: conversation.id, turn_id: turn.id } },
    );
    state.cancelGoal(PROJECT, human, goal.goal_id, 'changed my mind');
    expect(state.conversations.turn(PROJECT, turn.id).status).toBe('cancelled');
  });

  it('the one-task plan of a question is not its reply', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn } = send(conversation.id, 'How are prices rounded?', 'ask');
    expect(state.conversations.replyOf(PROJECT, turn.id)).toBeNull();
    expect(state.conversations.turn(PROJECT, turn.id).status).toBe('running');
  });
});

describe('the conversation of a goal that has none', () => {
  it('is made once: the request is the message, with the goal as its work', () => {
    const goal = state.createGoal(PROJECT, human, { request: 'Add a rounding test', mode: 'do' });
    const task = direct(goal.goal_id, 'do');
    clock.advance(3_600_000);
    const made = state.conversations.ensureForGoal(PROJECT, human, goal.goal_id);
    expect(made.created).toBe(true);
    const head = state.store.head(PROJECT);
    const again = state.conversations.ensureForGoal(PROJECT, human, goal.goal_id);
    expect(again).toEqual({ ...made, created: false });
    expect(state.store.head(PROJECT)).toBe(head);
    expect(state.conversations.list(PROJECT)).toHaveLength(1);

    const detail = state.conversations.get(PROJECT, made.conversation_id);
    expect(detail.conversation).toMatchObject({
      title: 'Add a rounding test',
      created_at: goal.created_at,
      updated_at: goal.created_at,
      goal_ids: [goal.goal_id],
      unread: false,
      state: 'working',
    });
    expect(detail.turns).toHaveLength(1);
    expect(detail.turns[0]).toMatchObject({
      id: made.turn_id,
      author: 'human',
      mode: 'do',
      status: 'running',
      text: 'Add a rounding test',
      created_at: goal.created_at,
      goal_id: goal.goal_id,
      task_id: task.task_id,
    });
    // From here on it is a conversation like any other: the agent's result is its reply.
    work(register('codex-1', 'codex'), task.task_id, { answer: 'Added.' });
    expect(state.conversations.get(PROJECT, made.conversation_id).turns.map((t) => [t.kind, t.status, t.text])).toEqual(
      [
        ['message', 'answered', 'Add a rounding test'],
        ['reply', 'answered', 'Added.'],
      ],
    );
  });

  it('carries the answer an older question already has, unread until the person opened it', () => {
    const ask = (text: string) => {
      const goal = state.createGoal(PROJECT, human, { request: text, mode: 'ask' });
      return { goal, task: direct(goal.goal_id, 'ask') };
    };
    const claude = register('claude-1');
    const a = ask('How are prices rounded?');
    const run_id = work(claude, a.task.task_id, { summary: 'Half up.', answer: `${'Half up. '.repeat(600)}END` });
    verify(a.task.task_id, true);
    const answeredAt = state.q.run(run_id).ended_at;
    const b = ask('Where is tax added?');
    work(claude, b.task.task_id, { summary: 'In checkout.' });
    state.recordObservation(PROJECT, human, 'goal.answer_read', { goal_id: b.goal.goal_id }, []);
    clock.advance(86_400_000);

    const first = state.conversations.ensureForGoal(PROJECT, human, a.goal.goal_id);
    const detail = state.conversations.get(PROJECT, first.conversation_id);
    expect(detail.turns.map((t) => [t.position, t.kind, t.status])).toEqual([
      [1, 'message', 'answered'],
      [2, 'reply', 'answered'],
    ]);
    expect(detail.turns[1]).toMatchObject({
      author: 'agent',
      reply_to: first.turn_id,
      summary: 'Half up.',
      run_id,
      created_at: answeredAt,
      agent: { key: 'claude-1', host: 'claude-code', model: SONNET },
    });
    // The whole answer, from the artifact the claim already holds: no second copy.
    expect(detail.turns[1]?.text).toHaveLength(600 * 9 + 3);
    const row = db
      .prepare("SELECT text_artifact_ref FROM conversation_turns WHERE conversation_id = ? AND kind = 'reply'")
      .get<{ text_artifact_ref: string }>(first.conversation_id);
    expect(row?.text_artifact_ref).toBe((state.q.run(run_id).claim as { answer_ref: string }).answer_ref);
    expect(detail.conversation).toMatchObject({ unread: true, updated_at: answeredAt, state: 'idle' });

    // The answer the person had opened on the board is not unread here.
    const second = state.conversations.ensureForGoal(PROJECT, human, b.goal.goal_id);
    expect(state.conversations.summary(PROJECT, second.conversation_id).unread).toBe(false);
    expect(state.conversations.replyOf(PROJECT, second.turn_id as string)?.text).toBe('In checkout.');
  });

  it('is made for an older goal whose agent reported without a word', () => {
    const goal = state.createGoal(PROJECT, human, { request: 'Add a rounding test', mode: 'do' });
    const task = direct(goal.goal_id, 'do');
    const run_id = work(register('codex-1', 'codex'), task.task_id, { summary: '   ' });
    expect(state.conversations.conversationOfGoal(PROJECT, goal.goal_id)).toBeNull();
    const made = state.conversations.ensureForGoal(PROJECT, human, goal.goal_id);
    expect(made.created).toBe(true);
    expect(state.conversations.get(PROJECT, made.conversation_id).turns.map((t) => [t.kind, t.status, t.text])).toEqual(
      [
        ['message', 'answered', 'Add a rounding test'],
        ['reply', 'answered', 'The agent finished without a summary.'],
      ],
    );
    expect(state.conversations.replyOf(PROJECT, made.turn_id as string)).toMatchObject({ run_id });
  });

  it('shows a cancelled goal as cancelled and a planned one with its plan', () => {
    const cancelled = state.createGoal(PROJECT, human, { request: 'Never mind this', mode: 'do' });
    direct(cancelled.goal_id, 'do');
    state.cancelGoal(PROJECT, human, cancelled.goal_id, 'not needed');
    const c = state.conversations.ensureForGoal(PROJECT, human, cancelled.goal_id);
    expect(state.conversations.turn(PROJECT, c.turn_id as string)).toMatchObject({
      status: 'cancelled',
      work: { goal_status: 'CANCELLED', task_status: 'CANCELLED' },
    });

    const planned = state.createGoal(PROJECT, brain, { request: 'Ship the discount codes', plan: false });
    state.proposePlan(PROJECT, brain, planned.goal_id, {
      summary: 'One task: api.',
      rationale: '',
      needs_human: null,
      trigger: 'first plan',
      tasks: [planTask('api')],
    });
    const p = state.conversations.ensureForGoal(PROJECT, human, planned.goal_id);
    const turns = state.conversations.get(PROJECT, p.conversation_id).turns;
    expect(turns.map((t) => [t.kind, t.author, t.status, t.text])).toEqual([
      ['message', 'system', 'answered', 'Ship the discount codes'],
      ['reply', 'system', 'answered', 'One task: api.'],
    ]);
    // Nothing of an older goal is news.
    expect(state.conversations.summary(PROJECT, p.conversation_id)).toMatchObject({ unread: false, waiting: 1 });
    expectError(() => state.conversations.ensureForGoal(PROJECT, human, 'goal_nope'), 'COS-2006');
  });
});

describe("a message's work, read from the goal's records", () => {
  it('shows attempts, files, checks, the verdict, what waits for the person and the planner calls', () => {
    state.setRouter(({ task }) => ({
      decision: {
        mode: 'registry',
        task_class: task.kind,
        model: SONNET,
        binding: true,
        source: 'registry',
        reason: 'test',
        reason_codes: [],
        effort: 'high',
      },
    }));
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn, goal, task } = send(conversation.id, 'Add a rounding test', 'do');
    const codex = register('codex-1', 'codex');
    const run_id = state.claimTask(PROJECT, codex, { task_id: task.task_id }).run_id;
    state.noteRunSession(PROJECT, run_id, codex.harness_id, 'session-secret-handle');
    state.observePaths(PROJECT, { kind: 'harness', id: codex.harness_id }, run_id, ['src/rounding.ts']);
    const asked = state.requestPermission(PROJECT, codex, {
      task_id: task.task_id,
      run_id,
      action_class: 'shell.execute',
      command: 'pnpm test',
      justification: 'run the tests',
      ttl_s: 600,
    });
    const question = state.raiseEscalation(PROJECT, brain, {
      kind: 'ambiguous_intent',
      goal_id: goal.goal_id,
      task_id: null,
      question: 'Which rounding?',
      options: [],
      details: {},
    });

    const running = state.conversations.turn(PROJECT, turn.id);
    expect(running).toMatchObject({
      status: 'running',
      task_id: task.task_id,
      run_id,
      agent: { key: 'codex-1', host: 'codex', label: 'Codex', model: SONNET, effort: 'high' },
    });
    expect(running.work).toEqual({
      goal_status: 'ACTIVE',
      task_status: expect.stringMatching(/RUNNING|WAITING/),
      wait: null,
      // Not isolated: the attempt runs in the project's own folder.
      workspace: { branch: null, path: 'C:/demo/shop', isolated: false },
      attempts: [
        {
          run_id,
          number: 1,
          agent_key: 'codex-1',
          host: 'codex',
          host_label: 'Codex',
          model: SONNET,
          effort: 'high',
          started_at: expect.any(String),
          ended_at: null,
          outcome: null,
          ended_by: null,
          failover_from: null,
        },
      ],
      changed_paths: ['src/rounding.ts'],
      checks: [],
      verification: null,
      decisions: [
        { kind: 'approval', id: asked.approval_id },
        { kind: 'question', id: question },
      ],
      planner_calls: 0,
    });
    expect(state.conversations.summary(PROJECT, conversation.id)).toMatchObject({ state: 'waiting', waiting: 2 });
    // A host's session handle is in no view.
    expect(JSON.stringify(state.conversations.get(PROJECT, conversation.id))).not.toContain('session-secret-handle');
    expect(JSON.stringify(state.conversations.list(PROJECT))).not.toContain('session-secret-handle');

    state.decideApproval(PROJECT, human, asked.approval_id as string, true);
    state.answerEscalation(PROJECT, human, question, 'half up');
    expect(state.conversations.turn(PROJECT, turn.id).work?.decisions).toEqual([]);
    expect(state.conversations.summary(PROJECT, conversation.id)).toMatchObject({ state: 'working', waiting: 0 });

    // A planner call for the goal is counted: the proof that a Do made none is a zero here.
    state.recordModelCall(PROJECT, brain, {
      goal_id: goal.goal_id,
      plan_id: null,
      purpose: 'replan',
      prompt_version: 'p1',
      provider: 'fake',
      model: 'fake-planner',
      remote: false,
      status: 'ok',
      error_code: null,
      error: null,
      attempt: 1,
      usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      cost_usd: 0,
      latency_ms: 1,
      request_id: null,
    });
    expect(state.conversations.turn(PROJECT, turn.id).work?.planner_calls).toBe(1);
  });

  it('names the host an attempt took over from', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn, task } = send(conversation.id, 'Add a rounding test', 'do');
    state.setRouter(({ task: t }) => ({
      decision: {
        mode: 'registry',
        task_class: t.kind,
        model: SONNET,
        binding: true,
        source: 'registry',
        reason: 'test',
        reason_codes: [],
      },
    }));
    const codex = register('codex-1', 'codex');
    const first = state.claimTask(PROJECT, codex, { task_id: task.task_id }).run_id;
    state.reportAgentError(PROJECT, codex, {
      task_id: task.task_id,
      run_id: first,
      message: 'Codex stopped: HTTP 429',
      fatal: true,
      failure: { kind: 'rate_limit', retry_after_s: 900 },
    });
    state.recoverTask(PROJECT, human, task.task_id, 'reassign', { reason: 'its host is rate limited' });
    const claude = register('claude-1');
    const second = state.claimTask(PROJECT, claude, { task_id: task.task_id }).run_id;
    const attempts = state.conversations.turn(PROJECT, turn.id).work?.attempts ?? [];
    expect(attempts.map((a) => [a.run_id, a.host, a.outcome])).toEqual([
      [first, 'codex', 'failed'],
      [second, 'claude-code', null],
    ]);
    expect(attempts[0]?.failover_from).toBeNull();
    expect(attempts[1]?.failover_from).toEqual({
      host: 'codex',
      host_label: 'Codex',
      kind: 'rate_limit',
      retry_at: new Date(Date.parse(clock.now()) + 900_000).toISOString(),
      simulated: false,
    });
    // The message is still the same one, and still running: the same task, the same conversation.
    expect(state.conversations.turn(PROJECT, turn.id)).toMatchObject({ status: 'running', task_id: task.task_id });

    // Why each attempt ended is its own (2026-12-06): the first reached a rate limit, it did not
    // fail. A second that fails at its work says so, though the third still carries the first's
    // rate limit as the failure it took over from.
    state.reportAgentError(PROJECT, claude, {
      task_id: task.task_id,
      run_id: second,
      message: 'The tests would not compile',
      fatal: true,
    });
    state.recoverTask(PROJECT, human, task.task_id, 'reassign', { reason: 'try again' });
    const third = state.claimTask(PROJECT, register('claude-2'), { task_id: task.task_id }).run_id;
    const after = state.conversations.turn(PROJECT, turn.id).work?.attempts ?? [];
    expect(after.map((a) => [a.run_id, a.outcome, a.ended_by, a.failover_from?.kind ?? null])).toEqual([
      [first, 'failed', 'rate_limit', null],
      [second, 'failed', null, 'rate_limit'],
      [third, null, null, 'rate_limit'],
    ]);

    // The whole conversation says the same, and still does once the project recorded more than
    // a thousand other observations since (a busy project: each registration records three).
    for (let i = 0; i < 101; i += 1) {
      clock.advance(1);
      state.readiness.record(PROJECT, human, {
        host: 'claude-code',
        source: 'doctor',
        stages: (['detected', 'configured', 'handshake', 'authenticated'] as const).flatMap((stage) =>
          [0, 1].map((n) => ({ stage, status: 'passed' as const, model: `m${n}` })),
        ),
      });
      state.readiness.record(PROJECT, human, {
        host: 'codex',
        source: 'doctor',
        stages: [{ stage: 'detected', status: 'passed' as const }],
      });
      state.readiness.record(PROJECT, human, {
        host: 'antigravity',
        source: 'doctor',
        stages: [{ stage: 'detected', status: 'passed' as const }],
      });
    }
    expect(state.q.readinessEvidence(PROJECT, { all: true }).some((e) => e.source === `run:${first}`)).toBe(false);
    const read = state.conversations.get(PROJECT, conversation.id).turns.find((t) => t.id === turn.id);
    expect(read?.work?.attempts.map((a) => a.ended_by)).toEqual(['rate_limit', null, null]);
  });

  it('names the folder of its own a task works in', () => {
    const { conversation } = state.conversations.create(PROJECT, human);
    const { turn, task } = send(conversation.id, 'Add a rounding test', 'do');
    // Nothing has run yet: there is no folder to name.
    expect(state.conversations.turn(PROJECT, turn.id).work?.workspace).toBeNull();
    const at = path.join(ws().root, 'worktrees', 'task');
    const branch = `friday/${task.task_id}`;
    state.recordWorktree(PROJECT, human, task.task_id, { path: at, branch, base_commit: 'a'.repeat(40), warnings: [] });
    expect(state.conversations.turn(PROJECT, turn.id).work?.workspace).toEqual({ branch, path: at, isolated: true });
    // Deleted after the merge (2026-12-10): said so, and the path stays for the links in a reply.
    const worktree = state.q.worktreeForTask(task.task_id);
    if (!worktree) throw new Error('the worktree was recorded');
    state.worktreeRemoved(PROJECT, human, worktree.worktree_id);
    expect(state.conversations.turn(PROJECT, turn.id).work?.workspace).toEqual({
      branch,
      path: at,
      isolated: true,
      removed: true,
    });
  });
});

describe('the events of a conversation', () => {
  /** A conversation that went through everything: lines, replies, rework, a cancel, a plan, a read. */
  function busy(): void {
    const { conversation } = state.conversations.create(PROJECT, human, {
      first: { text: 'How are prices rounded?', mode: 'ask', pick: { agent: 'claude-1' } },
    });
    const cid = conversation.id;
    const claude = register('claude-1');
    const q = state.conversations.nextQueued(PROJECT, cid, 'ask');
    const goal = state.createGoal(
      PROJECT,
      human,
      { request: 'How are prices rounded?', mode: 'ask' },
      { conversation: { conversation_id: cid, turn_id: q?.id as string } },
    );
    const task = direct(goal.goal_id, 'ask');
    state.conversations.startTurn(PROJECT, human, q?.id as string, { task_id: task.task_id });
    work(claude, task.task_id, { answer: `${'Half up. '.repeat(700)}END` });
    verify(task.task_id, true);
    state.conversations.markRead(PROJECT, human, cid);

    clock.advance(1000);
    const d = send(cid, 'Add a rounding test', 'do');
    const waiting = state.conversations.addTurn(PROJECT, human, cid, { text: 'ok', mode: 'do', from_turn: d.turn.id });
    work(claude, d.task.task_id, { answer: 'First try.' });
    verify(d.task.task_id, false);
    state.reworkTask(PROJECT, human, d.task.task_id, 'the test fails');
    clock.advance(1000);
    work(claude, d.task.task_id, { answer: 'Second try.' });
    state.conversations.changeTurn(PROJECT, human, waiting.id, { status: 'cancelled' }, { reason: 'changed my mind' });

    const stopped = send(cid, 'Why is it slow?', 'ask');
    state.cancelTask(PROJECT, human, stopped.task.task_id, 'stopped');

    const p = state.conversations.addTurn(PROJECT, human, cid, { text: 'Plan the discount codes', mode: 'plan' });
    const planned = state.createGoal(
      PROJECT,
      human,
      { request: 'Plan the discount codes', mode: 'plan', plan: false },
      { conversation: { conversation_id: cid, turn_id: p.id } },
    );
    state.proposePlan(PROJECT, brain, planned.goal_id, {
      summary: 'One task: api.',
      rationale: '',
      needs_human: null,
      trigger: 'first plan',
      tasks: [planTask('api')],
    });

    // A goal from the Canvas, and one that only joins a conversation.
    const canvas = state.createGoal(PROJECT, human, { request: 'Explain the checkout', mode: 'ask' });
    work(claude, direct(canvas.goal_id, 'ask').task_id, { answer: 'It adds tax last.' });
    state.conversations.ensureForGoal(PROJECT, human, canvas.goal_id);
    const loose = state.createGoal(PROJECT, human, { request: 'Something else', plan: false });
    state.conversations.linkGoal(PROJECT, human, cid, loose.goal_id);
  }

  it('rebuild the same rows from the log', () => {
    busy();
    const before = dump();
    expect(before.conversations).toHaveLength(2);
    expect(before.conversation_goals).toHaveLength(6);
    expect(before.conversation_turns?.length).toBeGreaterThanOrEqual(10);
    const views = state.conversations.list(PROJECT).map((c) => state.conversations.get(PROJECT, c.id));
    replay(db, state.store, PROJECT, state.projector);
    expect(dump()).toEqual(before);
    expect(state.conversations.list(PROJECT).map((c) => state.conversations.get(PROJECT, c.id))).toEqual(views);
  });

  it('come back the same from a snapshot and the events after it', async () => {
    // A database in a file: a snapshot is replayed into a copy of it.
    const live = openDatabase(path.join(ws().root, 'live.db'));
    ws().track({ close: () => live.close() });
    db = live;
    state = new FridayState({ db, clock, ids: sequentialIds(), artifactsDir: path.join(ws().root, 'artifacts') });
    state.ensureProject({ project_id: PROJECT, name: 'shop', root_path: 'C:/demo/shop' });
    const { conversation, turn } = fresh();
    state.conversations.reply(PROJECT, human, turn?.id as string, { text: 'Half up.' });
    const snap = await createSnapshot(state, PROJECT);
    expect(snap.tables).toMatchObject({ conversations: 1, conversation_goals: 0, conversation_turns: 2 });
    busy();
    state.conversations.markRead(PROJECT, human, conversation.id);
    const head = state.store.head(PROJECT);
    const full = await replayInto(state, PROJECT, path.join(ws().root, 'full'));
    const tail = await replayInto(state, PROJECT, path.join(ws().root, 'tail'), { snapshotFile: snap.file });
    expect(full).toMatchObject({ equal: true, from_snapshot: null, up_to_sequence: head });
    expect(tail).toMatchObject({ equal: true, from_snapshot: snap.snapshot_id });
    expect(tail.events_applied).toBe(head - snap.up_to_sequence);
  });

  it('are the seven named ones, each with a strict payload that names its conversation', () => {
    expect(CONVERSATION_EVENT_TYPES).toEqual([
      'conversation.created',
      'conversation.turn_added',
      'conversation.turn_started',
      'conversation.turn_replied',
      'conversation.turn_changed',
      'conversation.goal_linked',
      'conversation.read',
    ]);
    busy();
    const events = conversationEvents();
    expect(new Set(events.map((e) => e.type))).toEqual(new Set(CONVERSATION_EVENT_TYPES));
    for (const e of events) {
      expect(isConversationEvent(e.type)).toBe(true);
      if (!isConversationEvent(e.type)) continue;
      const schema = ConversationEventPayloads[e.type];
      expect(schema.safeParse(e.payload).success).toBe(true);
      expect(typeof (e.payload as { conversation_id: unknown }).conversation_id).toBe('string');
      // Strict: a field nobody named is refused.
      expect(schema.safeParse({ ...e.payload, extra: 1 }).success).toBe(false);
      expect(state.store.readByRef(PROJECT, 'conversation', String(e.payload.conversation_id))).toContainEqual(e);
    }
    expect(isConversationEvent('goal.created')).toBe(false);
  });

  it('never leave a half-written command behind', () => {
    const { conversation, turn } = fresh();
    const before = dump();
    const head = state.store.head(PROJECT);
    // The link is refused after the goal's own event was written: nothing of it stays.
    expectError(
      () =>
        state.createGoal(
          PROJECT,
          human,
          { request: 'Add a test', mode: 'do' },
          { conversation: { conversation_id: conversation.id, turn_id: turn?.id } },
        ),
      'COS-1000',
    );
    expectError(
      () => state.createGoal(PROJECT, human, { request: 'x' }, { conversation: { conversation_id: 'conv_nope' } }),
      'COS-4005',
    );
    expect(dump()).toEqual(before);
    expect(state.store.head(PROJECT)).toBe(head);
  });
});

describe('the files of a message’s work, each named once', () => {
  it('counts two spellings of one file as one where capitals are not told apart, keeping the first given', () => {
    // 2026-12-09: "2 files changed" for one line added to README.md on Windows.
    expect(eachFileOnce(['README.md', 'readme.md'], true)).toEqual(['README.md']);
    expect(eachFileOnce(['docs/Guide.md', 'src/a.ts', 'DOCS/guide.md', 'src/a.ts'], true)).toEqual([
      'docs/Guide.md',
      'src/a.ts',
    ]);
  });

  it('keeps them apart where they are two files, and drops only exact repeats', () => {
    expect(eachFileOnce(['README.md', 'readme.md', 'README.md', ''], false)).toEqual(['README.md', 'readme.md']);
  });
});
