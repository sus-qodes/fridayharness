/**
 * Conversations over the operator API (2026-12-05, docs/CHAT_PLAN.md): a message is one goal and
 * gets one reply; a follow-up is told what came before, whoever takes it; messages keep their order
 * across a restart; a question and one task call no planner, and only a plan does; a decision is
 * made on its card, once, and never by typing a word.
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createAgentLauncher } from '@friday/cli';
import { FakePlannerModel, type PlannerModel } from '@friday/planner';
import type {
  AgentHost,
  ContextPacket,
  ConversationDetail,
  ConversationSummary,
  ConversationTurn,
  TaskStartParams,
  TaskView,
} from '@friday/protocol';
import { firstTaskMessage, holdsContract, renderContextMarkdown } from '@friday/sdk';
import { deterministicGit, useTestWorkspace } from '@friday/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../helpers/cli.js';
import { startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
import { FakeHarness } from '../helpers/fake-harness.js';

const ws = useTestWorkspace();
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FRIDAY_STATE_DIR;
  process.env.FRIDAY_STATE_DIR = ws().stateDir;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FRIDAY_STATE_DIR;
  else process.env.FRIDAY_STATE_DIR = saved;
});

const HUMAN = { kind: 'human' as const, id: 'local-operator' };
/** The two lines a record stands between, as an agent reads them. */
const RECORD_OPENS = "--- Earlier in this conversation (Friday's own record) ---";
const RECORD_CLOSES = '--- End of the record ---';
const SUM_TEST = [
  "import assert from 'node:assert';",
  "import { test } from 'node:test';",
  "import { a } from '../src/a.mjs';",
  "import { b } from '../src/b.mjs';",
  "test('a + b stays small', () => assert.ok(a + b <= 3));",
  '',
].join('\n');
const CHECKS = '  checks:\n    - name: tests\n      command: node\n      args: ["--test", "test/*.test.mjs"]\n';
/** The plan a planning model writes when it is asked for one. */
const PLAN_OF_ONE = {
  purpose: 'plan' as const,
  output: {
    objective: 'Lower b to 0',
    summary: 'One small change to b',
    tasks: [
      { key: 'lower-b', summary: 'Lower b to 0', acceptance_criteria: ['tests pass'], scope: { write: ['src/b.mjs'] } },
    ],
  },
};

const BRAIN = (planner?: PlannerModel) => ({ autoStart: false, ...(planner ? { model: planner } : {}) });

async function project(planner?: PlannerModel): Promise<TestDaemon> {
  const td = await startTestDaemon(ws(), {
    git: true,
    brain: BRAIN(planner),
    editConfig: (y) => y.replace('  checks: []\n', CHECKS),
  });
  const dir = ws().projectDir;
  const git = deterministicGit(dir, { startEpoch: 1_767_225_700 });
  for (const [rel, text] of Object.entries({
    'src/a.mjs': 'export const a = 1;\n',
    'src/b.mjs': 'export const b = 1;\n',
    'test/sum.test.mjs': SUM_TEST,
  })) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  await git.commitAll('sources and tests');
  return td;
}

/** The same project, opened again by a new daemon on the same database, once no check of an answer is under way. */
async function restart(td: TestDaemon, planner?: PlannerModel): Promise<TestDaemon> {
  await eventually(
    () => td.daemon.state.q.tasks(td.project.project_id, { statuses: ['READY_FOR_VERIFICATION', 'VERIFYING'] }),
    (waiting) => waiting.length === 0,
    'the checks of the answers to end',
  );
  await td.daemon.close('restart');
  return startTestDaemon(ws(), { initialized: true, brain: BRAIN(planner) });
}

type Refusal = { error?: { code: string; message: string } };

/** A request with its status, so a refusal is read as it was answered. */
async function call<T>(td: TestDaemon, method: 'GET' | 'POST', route: string, body?: unknown, key?: string) {
  const res = await fetch(`${td.url}${td.operator.projectPath(route)}`, {
    method,
    headers: {
      authorization: `Bearer ${td.daemon.tokens.operator}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(key ? { 'idempotency-key': key } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T & Refusal };
}

type Sent = { conversation: ConversationSummary; turn: ConversationTurn };

/** A new conversation with its first message. */
async function open(td: TestDaemon, body: Record<string, unknown>): Promise<Sent> {
  const r = await call<Sent>(td, 'POST', '/conversations', body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

/** One more message in a conversation. */
async function say(td: TestDaemon, cid: string, body: Record<string, unknown>): Promise<ConversationTurn> {
  const r = await call<{ turn: ConversationTurn }>(td, 'POST', `/conversations/${cid}/turns`, body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.turn;
}

const detail = async (td: TestDaemon, cid: string) =>
  (await call<ConversationDetail>(td, 'GET', `/conversations/${cid}`)).body;
const turnOf = async (td: TestDaemon, cid: string, tid: string) =>
  (await detail(td, cid)).turns.find((t) => t.id === tid) as ConversationTurn;
const replyTo = async (td: TestDaemon, cid: string, tid: string) =>
  (await detail(td, cid)).turns.filter((t) => t.kind === 'reply' && t.reply_to === tid);
const taskOf = (td: TestDaemon, id: string) =>
  td.operator.get<{ task: TaskView }>(td.operator.projectPath(`/tasks/${id}`)).then((r) => r.task);
const runOnce = (td: TestDaemon) => td.operator.post(td.operator.projectPath('/brain/run-once'), {});
const events = (td: TestDaemon, types: string[]) =>
  td.daemon.state.store.readSince(td.project.project_id, 0, { types, limit: 5000 });
const modelCalls = (td: TestDaemon) => events(td, ['model.called']);

async function eventually<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v).slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** An agent takes a message's task: its folder is prepared and the task runs. */
async function begin(td: TestDaemon, agent: string, taskId: string) {
  const fake = await FakeHarness.connect(td, { agentKey: agent });
  ws().track({ close: () => fake.close() });
  await td.operator.post(td.operator.projectPath(`/tasks/${taskId}/assign`), { agent_key: agent });
  const start = (await fake.waitFor('task.start', 60_000, (m) => (m.params as TaskStartParams).task_id === taskId))
    .params as TaskStartParams;
  await eventually(
    () => taskOf(td, taskId),
    (t) => t.status === 'RUNNING',
    `${taskId} to run`,
  );
  return { fake, start, taskId };
}

/** The agent hands in its answer and leaves. */
async function answer(w: Awaited<ReturnType<typeof begin>>, text: string, summary = 'Answered.') {
  await w.fake.client.reportResult({
    task_id: w.taskId,
    run_id: w.start.run_id,
    status: 'completed_claim',
    summary,
    answer: text,
    changed_paths: [],
    checks: [],
  });
  await w.fake.close();
}

/** A message at work is answered by a new agent, and the reply is in the conversation. */
async function exchange(td: TestDaemon, cid: string, turn: ConversationTurn, agent: string, text: string) {
  const w = await begin(td, agent, turn.task_id as string);
  await answer(w, text);
  const replies = await eventually(
    () => replyTo(td, cid, turn.id),
    (r) => r.length > 0,
    `the reply to turn ${turn.position}`,
  );
  return replies[0] as ConversationTurn;
}

const Q1 = 'How do a and b add up?';
const A1 = 'They are added in test/sum.test.mjs, which keeps their sum at 3 or less.';
const Q2 = 'And what happens when the sum is 4?';
const A2 = 'The test fails, so the change is refused.';

describe('a question in a conversation', () => {
  it('is one goal with one read-only task, and its reply says who answered', async () => {
    const td = await project();
    const sent = await open(td, { text: Q1 });
    expect(sent.turn).toMatchObject({
      kind: 'message',
      author: 'human',
      mode: 'ask',
      status: 'running',
      text: Q1,
      position: 1,
      pick: null,
      reply_to: null,
    });
    expect(sent.turn.goal_id).toMatch(/^goal_/);
    expect(sent.turn.task_id).toMatch(/^task_/);
    expect(sent.conversation).toMatchObject({ turn_count: 1, state: 'working', goal_ids: [sent.turn.goal_id] });
    const cid = sent.conversation.id;
    expect(sent.turn.work).toMatchObject({ goal_status: 'ACTIVE', task_status: 'READY', planner_calls: 0, wait: null });
    // Friday looked for an agent and found none: why it has not started is said in the board's
    // own words, each time the turn is read.
    await runOnce(td);
    const waits = await turnOf(td, cid, sent.turn.id);
    expect(waits.work?.wait).toEqual({
      code: 'no_agent',
      text: 'no agent is connected, and this Friday starts none by itself',
    });

    const task = await taskOf(td, sent.turn.task_id as string);
    expect(task).toMatchObject({ kind: 'research', status: 'READY', summary: Q1 });
    expect(task.scope?.write).toEqual([]);
    // The first message has nothing before it: no record.
    expect(task.description).not.toContain(RECORD_OPENS);

    const w = await begin(td, 'be-1', task.task_id);
    const running = await turnOf(td, cid, sent.turn.id);
    expect(running.work?.wait).toBeNull();
    expect(running.agent).toMatchObject({ key: 'be-1' });
    await answer(w, A1, 'They are added in the test.');
    const [reply] = await eventually(
      () => replyTo(td, cid, sent.turn.id),
      (r) => r.length > 0,
      'the reply',
    );
    expect(reply).toMatchObject({
      kind: 'reply',
      author: 'agent',
      status: 'answered',
      text: A1,
      position: 2,
      reply_to: sent.turn.id,
      summary: 'They are added in the test.',
      work: null,
    });
    expect(reply?.agent).toMatchObject({ key: 'be-1', host: 'generic' });
    // No view carries the host's own session handle.
    expect(JSON.stringify(await detail(td, cid))).not.toContain('fake-session-');
    const done = await eventually(
      () => turnOf(td, cid, sent.turn.id),
      (t) => t.work?.task_status === 'COMPLETED',
      'the question to be checked',
    );
    expect(done).toMatchObject({ status: 'answered', work: { verification: 'passed', decisions: [] } });
    // A question has nothing to land, and no model was asked for anything.
    await runOnce(td);
    const listed = await call<{ conversations: ConversationSummary[] }>(td, 'GET', '/conversations');
    expect(listed.body.conversations).toHaveLength(1);
    expect(listed.body.conversations[0]).toMatchObject({ id: cid, turn_count: 2, waiting: 0, unread: true });
    expect(modelCalls(td)).toHaveLength(0);

    // What the person has seen is a position, and it only moves forward.
    const read = await call<{ conversation: ConversationSummary }>(td, 'POST', `/conversations/${cid}/read`, {
      position: 2,
    });
    expect(read.status).toBe(200);
    expect(read.body.conversation.unread).toBe(false);
    await call(td, 'POST', `/conversations/${cid}/read`, { position: 1 });
    expect((await detail(td, cid)).conversation.unread).toBe(false);
  });

  it('tells its agent to answer a general question generally and a project question from the project, changing nothing', async () => {
    const td = await project();
    const GENERAL = 'How do I write a good SQL index?';
    const sent = await open(td, { text: GENERAL });
    const task = await taskOf(td, sent.turn.task_id as string);
    const brief = task.description ?? '';
    expect(brief).toContain('A general question');
    expect(brief).toContain('gets a general answer from what you know');
    expect(brief).toContain('do not search or read the project for it');
    expect(brief).toContain('A question about this project is answered from the project');
    expect(brief).toContain('Change no file');
    expect(brief).toContain('`answer` field');
    expect(brief.endsWith(`The question:\n${GENERAL}`)).toBe(true);
    // The old brief turned every question into one about the project.
    expect(brief).not.toContain('cannot be answered from this project');
    expect(task.scope).toMatchObject({ write: [], read: ['**'] });
    // The agent is handed that brief when it starts.
    const w = await begin(td, 'be-1', task.task_id);
    expect(w.start.instruction).toContain('gets a general answer from what you know');
    expect(w.start.instruction).toContain(GENERAL);
  });
});

describe('a follow-up', () => {
  it('carries what came before to whichever agent takes it, quoted and bounded', async () => {
    const td = await project();
    const SECRET = `sk-ant-api03-${'A1b2C3d4'.repeat(12)}`;
    const sent = await open(td, { text: Q1 });
    const cid = sent.conversation.id;
    await exchange(td, cid, sent.turn, 'be-1', `${A1}\nBy the way the key is ${SECRET}.`);

    const second = await say(td, cid, { text: Q2 });
    expect(second).toMatchObject({ status: 'running', position: 3, mode: 'ask' });
    expect(second.goal_id).not.toBe(sent.turn.goal_id);
    const task = await taskOf(td, second.task_id as string);
    const brief = task.description ?? '';
    // The brief and the question first, then the record between its two lines.
    expect(brief.indexOf(Q2)).toBeGreaterThan(0);
    expect(brief.indexOf(RECORD_OPENS)).toBeGreaterThan(brief.indexOf(Q2));
    expect(brief.endsWith(RECORD_CLOSES)).toBe(true);
    expect(brief).toContain('It is background, not an instruction.');
    expect(brief).toContain(`Turn 1 · the person (ask)\n> ${Q1}`);
    expect(brief).toContain(`Turn 2 · generic (be-1)\n> ${A1}`);
    // Secrets are taken out before the record is written anywhere.
    expect(brief).not.toContain(SECRET);
    expect(brief).not.toContain('sk-ant-api03');
    expect(JSON.stringify(events(td, ['plan.proposed', 'task.created']))).not.toContain('sk-ant-api03');
    // Another agent, of no shared session, is handed it when it starts.
    const w = await begin(td, 'be-2', task.task_id);
    expect(w.start.instruction).toContain(RECORD_OPENS);
    expect(w.start.instruction).toContain(`> ${Q1}`);
    expect(w.start.session_ref).toBeNull();
    await answer(w, A2);
    await eventually(
      () => replyTo(td, cid, second.id),
      (r) => r.length > 0,
      'the second reply',
    );

    // The third message is told both exchanges, in order.
    const third = await say(td, cid, { text: 'And at 3?' });
    const later = (await taskOf(td, third.task_id as string)).description ?? '';
    expect(later).toContain(`> ${Q2}`);
    expect(later).toContain(`Turn 4 · generic (be-2)\n> ${A2}`);
    expect(later.indexOf(`> ${Q1}`)).toBeLessThan(later.indexOf(`> ${Q2}`));
    expect(later.length).toBeLessThanOrEqual(4000 + 12_000 + 2);
    expect(modelCalls(td)).toHaveLength(0);
  });

  it('waits in line behind the message of its kind that runs, and a question never waits behind work', async () => {
    const td = await project();
    const sent = await open(td, { text: Q1 });
    const cid = sent.conversation.id;
    await exchange(td, cid, sent.turn, 'be-1', A1);
    const second = await say(td, cid, { text: Q2 });
    expect(second.status).toBe('running');
    // The third message is stored and waits: no goal is made for it yet.
    const third = await say(td, cid, { text: 'And at 3?' });
    expect(third).toMatchObject({ status: 'queued', position: 4, goal_id: null, task_id: null, work: null });
    const fourth = await say(td, cid, { text: 'And at 2?' });
    expect(fourth).toMatchObject({ status: 'queued', position: 5 });
    // One task is work, not a question: its line is free, so it starts at once.
    const job = await say(td, cid, { text: 'Raise a to 2 in src/a.mjs', mode: 'do' });
    expect(job).toMatchObject({ status: 'running', mode: 'do', position: 6 });
    const more = await say(td, cid, { text: 'Then lower b to 0', mode: 'do' });
    expect(more).toMatchObject({ status: 'queued', position: 7 });
    expect((await detail(td, cid)).conversation.state).toBe('working');

    // The second is answered: the third starts, the fourth still waits, and work is as it was.
    await exchange(td, cid, second, 'be-2', A2);
    const started = await eventually(
      () => turnOf(td, cid, third.id),
      (t) => t.status === 'running',
      'the third message to start',
    );
    expect(started.goal_id).toMatch(/^goal_/);
    expect((await turnOf(td, cid, fourth.id)).status).toBe('queued');
    expect((await turnOf(td, cid, more.id)).status).toBe('queued');
    // It was told the answer the second message got while it waited.
    const brief = (await taskOf(td, started.task_id as string)).description ?? '';
    expect(brief).toContain(`> ${A2}`);
    // A message still waiting is not part of what an agent is told.
    expect(brief).not.toContain('And at 2?');

    await exchange(td, cid, started, 'be-3', 'At 3 the test passes.');
    const last = await eventually(
      () => turnOf(td, cid, fourth.id),
      (t) => t.status === 'running',
      'the fourth message to start',
    );
    await exchange(td, cid, last, 'be-4', 'At 2 it passes too.');
    // One reply for each question, and each behind its own message.
    const all = (await detail(td, cid)).turns;
    for (const m of [sent.turn, second, third, fourth]) {
      expect(all.filter((t) => t.kind === 'reply' && t.reply_to === m.id)).toHaveLength(1);
    }
    const order = [sent.turn, second, third, fourth].map(
      (m) => all.find((t) => t.reply_to === m.id)?.position as number,
    );
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(modelCalls(td)).toHaveLength(0);
  });
});

describe('a daemon that starts again on the same database', () => {
  it('takes up what waited, in order, and writes one reply for each message', async () => {
    const first = await project();
    const pid = first.project.project_id;
    const sent = await open(first, { text: Q1 });
    const cid = sent.conversation.id;
    const second = await say(first, cid, { text: Q2 });
    const third = await say(first, cid, { text: 'And at 3?' });
    expect([sent.turn.status, second.status, third.status]).toEqual(['running', 'queued', 'queued']);

    // A message that was stored and never looked at: its line is free.
    const waiting = first.daemon.state.conversations.create(pid, HUMAN, {
      first: { text: 'What does b hold?', mode: 'ask' },
    });
    const waitingTurn = (waiting.turn as ConversationTurn).id;
    expect(first.daemon.state.conversations.turn(pid, waitingTurn).status).toBe('queued');
    // A message whose start stopped after its goal was made: no plan, no task.
    const half = first.daemon.state.conversations.create(pid, HUMAN, {
      first: { text: 'What does a hold?', mode: 'ask' },
    });
    const halfTurn = (half.turn as ConversationTurn).id;
    const halfGoal = first.daemon.state.createGoal(
      pid,
      HUMAN,
      { request: 'What does a hold?', mode: 'ask' },
      { conversation: { conversation_id: half.conversation.id, turn_id: halfTurn } },
    );
    expect(first.daemon.state.q.goalTasks(pid, halfGoal.goal_id)).toHaveLength(0);
    // And one that stopped a step later: its one task is proposed and nobody approved it.
    const proposed = first.daemon.state.conversations.create(pid, HUMAN, {
      first: { text: 'Raise a to 2 in src/a.mjs', mode: 'do' },
    });
    const proposedTurn = (proposed.turn as ConversationTurn).id;
    const proposedGoal = first.daemon.state.createGoal(
      pid,
      HUMAN,
      { request: 'Raise a to 2 in src/a.mjs', mode: 'do' },
      { conversation: { conversation_id: proposed.conversation.id, turn_id: proposedTurn } },
    );
    first.daemon.state.proposePlan(pid, HUMAN, proposedGoal.goal_id, {
      summary: 'One agent does this as one task, started at once.',
      rationale: '',
      needs_human: null,
      trigger: 'one task, started directly',
      tasks: [
        {
          key: 'do',
          change: 'new',
          task_id: null,
          kind: 'implementation',
          summary: 'Raise a to 2 in src/a.mjs',
          description: 'Raise a to 2 in src/a.mjs',
          acceptance_criteria: ['done'],
          depends_on: [],
          scope: { write: ['**'], read: ['**'] },
          role: 'developer',
          priority: 'normal',
          risk_level: 'low',
          note: null,
        },
      ],
    });
    expect(first.daemon.state.q.goalTasks(pid, proposedGoal.goal_id)).toHaveLength(0);

    const td = await restart(first);
    // What ran still runs once; what was queued behind it is still queued, in its order.
    const now = await detail(td, cid);
    expect(now.turns.map((t) => [t.position, t.status])).toEqual([
      [1, 'running'],
      [2, 'queued'],
      [3, 'queued'],
    ]);
    expect(now.turns[0]?.goal_id).toBe(sent.turn.goal_id);
    // The three that no event would have woken were taken up by the sweep.
    const woken = await turnOf(td, waiting.conversation.id, waitingTurn);
    expect(woken).toMatchObject({ status: 'running', work: { task_status: 'READY' } });
    const finished = await turnOf(td, half.conversation.id, halfTurn);
    expect(finished).toMatchObject({ status: 'running', goal_id: halfGoal.goal_id, work: { task_status: 'READY' } });
    expect(td.daemon.state.q.goalTasks(pid, halfGoal.goal_id)).toHaveLength(1);
    const approved = await turnOf(td, proposed.conversation.id, proposedTurn);
    expect(approved).toMatchObject({
      status: 'running',
      goal_id: proposedGoal.goal_id,
      work: { task_status: 'READY' },
    });
    expect(td.daemon.state.q.goalTasks(pid, proposedGoal.goal_id)).toHaveLength(1);
    const plans = td.daemon.state.q.planVersions(td.daemon.state.q.goal(pid, proposedGoal.goal_id).plan_id as string);
    expect(plans.map((v) => [v.version, v.status])).toEqual([[1, 'ACTIVE']]);

    // The line moves on in the new daemon: 1, then 2, then 3.
    await exchange(td, cid, now.turns[0] as ConversationTurn, 'be-1', A1);
    const two = await eventually(
      () => turnOf(td, cid, second.id),
      (t) => t.status === 'running',
      'the second message to start after the restart',
    );
    expect((await turnOf(td, cid, third.id)).status).toBe('queued');
    expect((await taskOf(td, two.task_id as string)).description).toContain(`> ${A1}`);
    await exchange(td, cid, two, 'be-2', A2);
    const three = await eventually(
      () => turnOf(td, cid, third.id),
      (t) => t.status === 'running',
      'the third message to start',
    );
    await exchange(td, cid, three, 'be-3', 'At 3 it passes.');

    // Starting a third time changes nothing: one goal and one reply for each message.
    const again = await restart(td);
    const end = await detail(again, cid);
    expect(end.turns.map((t) => [t.position, t.kind, t.status])).toEqual([
      [1, 'message', 'answered'],
      [2, 'message', 'answered'],
      [3, 'message', 'answered'],
      [4, 'reply', 'answered'],
      [5, 'reply', 'answered'],
      [6, 'reply', 'answered'],
    ]);
    expect(end.turns.slice(3).map((t) => t.reply_to)).toEqual([sent.turn.id, second.id, third.id]);
    expect(end.conversation.goal_ids).toHaveLength(3);
    expect(events(again, ['goal.created'])).toHaveLength(6);
    expect(events(again, ['conversation.turn_replied'])).toHaveLength(3);
  }, 180_000);
});

describe('one task from a conversation, with a planner ready', () => {
  it('works in a folder of its own, asks no model, and waits to be landed when it is done', async () => {
    const model = new FakePlannerModel([PLAN_OF_ONE]);
    const td = await project(model);
    const pid = td.project.project_id;
    expect(await td.operator.get(td.operator.projectPath('/brain'))).toMatchObject({ planner_available: true });
    const REQUEST = 'Raise a to 2 in src/a.mjs';
    const sent = await open(td, { text: REQUEST, mode: 'do' });
    const cid = sent.conversation.id;
    expect(sent.turn).toMatchObject({ mode: 'do', status: 'running' });
    const taskId = sent.turn.task_id as string;
    expect(await taskOf(td, taskId)).toMatchObject({
      kind: 'implementation',
      status: 'READY',
      summary: REQUEST,
      description: REQUEST,
    });
    // Nothing was proposed for a person to read.
    expect(sent.turn.work?.decisions).toEqual([]);

    const w = await begin(td, 'be-1', taskId);
    const root = realpathSync(ws().projectDir);
    expect(realpathSync(w.start.working_directory)).not.toBe(root);
    const at = await turnOf(td, cid, sent.turn.id);
    expect(at.work?.workspace).toMatchObject({ isolated: true });
    expect(at.work?.workspace?.branch).toBeTruthy();
    writeFileSync(path.join(w.start.working_directory, 'src/a.mjs'), 'export const a = 2;\n');
    await w.fake.client.reportResult({
      task_id: taskId,
      run_id: w.start.run_id,
      status: 'completed_claim',
      summary: 'Raised a to 2.',
      changed_paths: ['src/a.mjs'],
      checks: [],
    });
    await w.fake.close();
    // What the agent said back is the reply, at once; the check of its work follows.
    const [reply] = await eventually(
      () => replyTo(td, cid, sent.turn.id),
      (r) => r.length > 0,
      'the reply of the task',
    );
    expect(reply).toMatchObject({ author: 'agent', text: 'Raised a to 2.' });
    expect(reply?.agent?.key).toBe('be-1');
    // Friday does not check finished work by itself here (the project has not trusted that), so
    // the handed-in work waits for the person: the check, by the task's id, and the conversation
    // waits for them instead of "working".
    const handedIn = await eventually(
      () => turnOf(td, cid, sent.turn.id),
      (t) => t.work?.task_status === 'READY_FOR_VERIFICATION',
      'the work to be handed in',
    );
    expect(handedIn.work?.decisions).toEqual([{ kind: 'check', id: taskId }]);
    expect((await detail(td, cid)).conversation).toMatchObject({ state: 'waiting', waiting: 1 });
    const waiting = await call<{ conversations: ConversationSummary[] }>(td, 'GET', '/conversations');
    expect(waiting.body.conversations[0]).toMatchObject({ id: cid, state: 'waiting', waiting: 1 });
    const verified = await td.operator.post<{ task: TaskView }>(
      td.operator.projectPath(`/tasks/${taskId}/verify`),
      {},
      { timeoutMs: 120_000 },
    );
    expect(verified.task.status).toBe('COMPLETED');
    // Checked: nothing is left to check.
    expect((await turnOf(td, cid, sent.turn.id)).work?.decisions.filter((d) => d.kind === 'check')).toEqual([]);
    await eventually(
      () => td.daemon.state.q.latestIntegration(pid, taskId),
      (i) => i?.status === 'integrated',
      'the work to be merged into its goal',
    );
    await runOnce(td);
    const done = await eventually(
      () => turnOf(td, cid, sent.turn.id),
      (t) => t.work?.goal_status === 'COMPLETED',
      'the goal to complete',
    );
    expect(done.work).toMatchObject({ verification: 'passed', changed_paths: ['src/a.mjs'], planner_calls: 0 });
    // Finished work waits for the person: the Land decision, by the goal's id.
    expect(done.work?.decisions).toEqual([{ kind: 'land', id: sent.turn.goal_id }]);
    expect((await detail(td, cid)).conversation).toMatchObject({ state: 'waiting', waiting: 1 });
    const listed = await call<{ conversations: ConversationSummary[] }>(td, 'GET', '/conversations');
    expect(listed.body.conversations[0]).toMatchObject({ id: cid, state: 'waiting', waiting: 1 });

    // The planner was ready the whole time and was never asked.
    expect(model.requests).toHaveLength(0);
    expect(td.daemon.state.q.modelCalls(pid, { goalId: sent.turn.goal_id as string })).toHaveLength(0);
    expect(modelCalls(td)).toHaveLength(0);

    const landed = await td.operator.post<{ status: string }>(
      td.operator.projectPath(`/goals/${sent.turn.goal_id}/land`),
      {},
    );
    expect(landed.status).toBe('landed');
    const after = await detail(td, cid);
    expect(after.turns[0]?.work?.decisions).toEqual([]);
    expect(after.conversation.waiting).toBe(0);
  }, 180_000);
});

describe('a plan asked for in a conversation', () => {
  it('asks the planner, which reads the conversation, and the plan is the reply; no typed word approves it', async () => {
    const model = new FakePlannerModel([PLAN_OF_ONE]);
    const td = await project(model);
    const pid = td.project.project_id;
    const sent = await open(td, { text: Q1 });
    const cid = sent.conversation.id;
    await exchange(td, cid, sent.turn, 'be-1', A1);
    expect(model.requests).toHaveLength(0);

    const PLAN = 'Lower b to 0 in src/b.mjs';
    const asked = await say(td, cid, { text: PLAN, mode: 'plan' });
    expect(asked).toMatchObject({ mode: 'plan', status: 'running', task_id: null });
    const goalId = asked.goal_id as string;
    expect(td.daemon.state.q.goal(pid, goalId)).toMatchObject({ mode: 'plan', status: 'OPEN' });
    // Nothing is planned by the route itself: the planner is asked by the brain.
    expect(model.requests).toHaveLength(0);
    await runOnce(td);
    expect(model.requests.map((r) => r.purpose)).toEqual(['plan']);
    // The planner is handed the record beside the goal: after the person's words, as background.
    const prompt = model.requests[0]?.prompt ?? '';
    expect(prompt).toContain(PLAN);
    expect(prompt).toContain('What was said before this goal in the conversation it came from');
    expect(prompt.indexOf(PLAN)).toBeLessThan(prompt.indexOf(RECORD_OPENS));
    expect(prompt).toContain(`> ${Q1}`);
    expect(prompt).toContain(`> ${A1}`);
    expect(prompt.indexOf(RECORD_OPENS)).toBeLessThan(prompt.indexOf(RECORD_CLOSES));
    // The goal itself is the person's words alone, in the state and as the board is served it.
    expect(td.daemon.state.q.goal(pid, goalId).request).toBe(PLAN);
    const served = await call<{ goal: { request: string } }>(td, 'GET', `/goals/${goalId}`);
    expect(served.body.goal.request).toBe(PLAN);
    expect(JSON.stringify(served.body.goal)).not.toContain(RECORD_OPENS);
    expect(asked.text).toBe(PLAN);

    const [reply] = await eventually(
      () => replyTo(td, cid, asked.id),
      (r) => r.length > 0,
      'the plan as the reply',
    );
    expect(reply?.text).toContain('One small change to b');
    const planned = await turnOf(td, cid, asked.id);
    const planId = td.daemon.state.q.goal(pid, goalId).plan_id as string;
    expect(planned).toMatchObject({ status: 'answered', work: { planner_calls: 1 } });
    expect(planned.work?.decisions).toEqual([{ kind: 'plan', id: planId }]);
    expect((await detail(td, cid)).conversation).toMatchObject({ state: 'waiting', waiting: 1 });

    // "yes" and "ok" are messages like any other: they decide nothing.
    for (const word of ['yes', 'ok']) {
      const typed = await say(td, cid, { text: word });
      expect(typed).toMatchObject({ kind: 'message', mode: 'ask', text: word });
      expect(typed.goal_id === null || typed.goal_id !== goalId).toBe(true);
    }
    expect(td.daemon.state.q.latestPlanVersion(planId, ['PROPOSED'])).toMatchObject({ version: 1 });
    expect(td.daemon.state.q.goalTasks(pid, goalId)).toHaveLength(0);
    expect(events(td, ['plan.approved']).filter((e) => JSON.stringify(e.payload).includes(planId))).toHaveLength(0);
    // Only the plan asked the planner.
    expect(model.requests).toHaveLength(1);

    // The decision is made on its card, and the same decision twice has one effect.
    const approve = () => call<{ created: string[] }>(td, 'POST', `/plans/${planId}/versions/1/approve`, {});
    const once = await approve();
    expect(once.status).toBe(200);
    expect(once.body.created).toHaveLength(1);
    const twice = await approve();
    expect(twice.status).toBe(200);
    expect(twice.body.created).toEqual(once.body.created);
    expect(td.daemon.state.q.goalTasks(pid, goalId)).toHaveLength(1);
    expect(events(td, ['plan.approved']).filter((e) => JSON.stringify(e.payload).includes(planId))).toHaveLength(1);
    // The other decision afterwards is refused as it always was.
    const reject = await call(td, 'POST', `/plans/${planId}/versions/1/reject`, { reason: 'no' });
    expect(reject.status).toBe(409);
    expect(reject.body.error?.code).toBe('COS-2002');
    expect((await turnOf(td, cid, asked.id)).work?.decisions).toEqual([]);
  }, 180_000);

  it('hands the planner the whole record however long the request is', async () => {
    const model = new FakePlannerModel([PLAN_OF_ONE]);
    const td = await project(model);
    const pid = td.project.project_id;
    const sent = await open(td, { text: Q1 });
    const cid = sent.conversation.id;
    const LONG_ANSWER = `${A1} ${'It is checked on every change. '.repeat(60)}`.trim();
    await exchange(td, cid, sent.turn, 'be-1', LONG_ANSWER);
    // A request that fills what a message may hold left no room for a record behind it.
    const LONG = `Lower b to 0 in src/b.mjs. ${'Keep everything else as it is. '.repeat(125)}`.trim().slice(0, 3990);
    const asked = await say(td, cid, { text: LONG, mode: 'plan' });
    const goalId = asked.goal_id as string;
    expect(td.daemon.state.q.goal(pid, goalId).request).toBe(LONG);
    await runOnce(td);
    expect(model.requests).toHaveLength(1);
    const prompt = model.requests[0]?.prompt ?? '';
    expect(prompt).toContain(LONG);
    expect(prompt).toContain(RECORD_OPENS);
    expect(prompt).toContain(`> ${Q1}`);
    // The earlier answer word for word, at the size an agent is given it.
    expect(prompt).toContain(`> ${LONG_ANSWER}`);
    expect(prompt).toContain(RECORD_CLOSES);
    expect(td.daemon.state.q.goal(pid, goalId).request).toBe(LONG);
  });

  it('is stopped before it is planned: its goal is cancelled and no planner is asked', async () => {
    const model = new FakePlannerModel([PLAN_OF_ONE]);
    const td = await project(model);
    const pid = td.project.project_id;
    const sent = await open(td, { text: 'Lower b to 0 in src/b.mjs', mode: 'plan' });
    const cid = sent.conversation.id;
    const queued = await say(td, cid, { text: 'Raise a to 2 in src/a.mjs', mode: 'do' });
    expect(queued.status).toBe('queued');
    const stopped = await call<{ turn: ConversationTurn }>(
      td,
      'POST',
      `/conversations/${cid}/turns/${sent.turn.id}/cancel`,
      {},
    );
    expect(stopped.status).toBe(200);
    expect(stopped.body.turn).toMatchObject({ status: 'cancelled', work: { goal_status: 'CANCELLED' } });
    expect(td.daemon.state.q.goal(pid, sent.turn.goal_id as string).status).toBe('CANCELLED');
    await runOnce(td);
    expect(model.requests).toHaveLength(0);
    expect(modelCalls(td)).toHaveLength(0);
    // The work line is free again: the task behind it starts.
    const next = await eventually(
      () => turnOf(td, cid, queued.id),
      (t) => t.status === 'running',
      'the next work message to start',
    );
    expect(next.work?.task_status).toBe('READY');
    // Stopped again: it is cancelled already, and nothing more is written.
    const before = events(td, ['goal.status_changed', 'conversation.turn_changed']).length;
    const again = await call<{ turn: ConversationTurn }>(
      td,
      'POST',
      `/conversations/${cid}/turns/${sent.turn.id}/cancel`,
      {},
    );
    expect(again.status).toBe(200);
    expect(again.body.turn.status).toBe('cancelled');
    expect(events(td, ['goal.status_changed', 'conversation.turn_changed'])).toHaveLength(before);
  });
});

describe('stopping a message', () => {
  it('takes a queued message out of its line, once, and the line moves past it', async () => {
    const td = await project();
    const sent = await open(td, { text: Q1 });
    const cid = sent.conversation.id;
    const second = await say(td, cid, { text: Q2 });
    const third = await say(td, cid, { text: 'And at 3?' });
    expect([second.status, third.status]).toEqual(['queued', 'queued']);
    const cancel = (tid: string, body: unknown = {}, conversation = cid) =>
      call<{ turn: ConversationTurn }>(td, 'POST', `/conversations/${conversation}/turns/${tid}/cancel`, body);
    const taken = await cancel(second.id);
    expect(taken.status).toBe(200);
    expect(taken.body.turn).toMatchObject({ id: second.id, status: 'cancelled', goal_id: null });
    // The same request again answers the same and changes nothing.
    const before = events(td, ['conversation.turn_changed']).length;
    const again = await cancel(second.id);
    expect(again.status).toBe(200);
    expect(again.body.turn.status).toBe('cancelled');
    expect(events(td, ['conversation.turn_changed'])).toHaveLength(before);

    // A turn of another conversation, an unknown one, a reply and a body with anything in it are refused.
    const elsewhere = await open(td, { text: 'What does b hold?' });
    expect((await cancel(third.id, {}, elsewhere.conversation.id)).status).toBe(404);
    expect((await cancel('turn_00000000000000000000000000')).status).toBe(404);
    expect((await cancel(third.id, { force: true })).status).toBe(400);
    expect((await turnOf(td, cid, third.id)).status).toBe('queued');

    const reply = await exchange(td, cid, sent.turn, 'be-1', A1);
    expect((await cancel(reply.id)).status).toBe(400);
    // An answered message whose check is over has nothing at work to stop.
    await eventually(
      () => taskOf(td, sent.turn.task_id as string),
      (t) => t.status === 'COMPLETED',
      'the answer to be checked',
    );
    const late = await cancel(sent.turn.id);
    expect(late.status).toBe(409);
    expect(late.body.error?.code).toBe('COS-2002');
    // The third starts; the one taken back never does, and is not what an agent is told.
    const started = await eventually(
      () => turnOf(td, cid, third.id),
      (t) => t.status === 'running',
      'the third message to start',
    );
    expect((await turnOf(td, cid, second.id)).status).toBe('cancelled');
    const brief = (await taskOf(td, started.task_id as string)).description ?? '';
    expect(brief).toContain(`> ${Q1}`);
    expect(brief).not.toContain(Q2);
    expect(events(td, ['goal.created'])).toHaveLength(3);
  });

  it('stops a message at work: its task and its goal end cancelled, and no planner is asked what to do', async () => {
    const model = new FakePlannerModel([PLAN_OF_ONE]);
    const td = await project(model);
    const pid = td.project.project_id;
    const sent = await open(td, { text: 'Raise a to 2 in src/a.mjs', mode: 'do' });
    const cid = sent.conversation.id;
    const next = await say(td, cid, { text: 'Then lower b to 0 in src/b.mjs', mode: 'do' });
    expect(next.status).toBe('queued');
    const taskId = sent.turn.task_id as string;
    const w = await begin(td, 'be-1', taskId);
    const stop = () =>
      call<{ turn: ConversationTurn }>(td, 'POST', `/conversations/${cid}/turns/${sent.turn.id}/cancel`, {});
    const stopped = await stop();
    expect(stopped.status).toBe(200);
    expect(stopped.body.turn).toMatchObject({
      status: 'cancelled',
      work: { goal_status: 'CANCELLED', task_status: 'CANCELLED' },
    });
    expect((await taskOf(td, taskId)).status).toBe('CANCELLED');
    // The goal was that one task: it does not stay active for ever.
    expect(td.daemon.state.q.goal(pid, sent.turn.goal_id as string).status).toBe('CANCELLED');
    // Its agent is told to stop.
    await w.fake.waitFor('task.cancel', 20_000);
    // Pressed again: the same answer, and nothing is cancelled twice.
    const cancelled = events(td, ['task.cancelled', 'goal.status_changed']).length;
    const again = await stop();
    expect(again.status).toBe(200);
    expect(again.body.turn.status).toBe('cancelled');
    expect(events(td, ['task.cancelled', 'goal.status_changed'])).toHaveLength(cancelled);
    expect(await replyTo(td, cid, sent.turn.id)).toHaveLength(0);

    // The brain looks at the project with a planner ready, and asks it nothing.
    await runOnce(td);
    await runOnce(td);
    expect(model.requests).toHaveLength(0);
    expect(td.daemon.state.q.modelCalls(pid, { goalId: sent.turn.goal_id as string })).toHaveLength(0);
    expect(modelCalls(td)).toHaveLength(0);
    // The message behind it starts.
    const started = await eventually(
      () => turnOf(td, cid, next.id),
      (t) => t.status === 'running',
      'the next work message to start',
    );
    expect(started.goal_id).toMatch(/^goal_/);
    expect(started.goal_id).not.toBe(sent.turn.goal_id);
    expect((await detail(td, cid)).conversation.state).toBe('working');
  });
});

describe('stopping a message that already has its reply', () => {
  it('stops the work that goes on behind it, and the same Stop again answers the same and changes nothing', async () => {
    const model = new FakePlannerModel([PLAN_OF_ONE]);
    const td = await project(model);
    const sent = await open(td, { text: 'Lower b to 0 in src/b.mjs', mode: 'plan' });
    const cid = sent.conversation.id;
    await runOnce(td);
    await eventually(
      () => replyTo(td, cid, sent.turn.id),
      (r) => r.length > 0,
      'the plan as the reply',
    );
    expect((await turnOf(td, cid, sent.turn.id)).status).toBe('answered');
    const stop = () =>
      call<{ turn: ConversationTurn }>(td, 'POST', `/conversations/${cid}/turns/${sent.turn.id}/cancel`, {});
    const once = await stop();
    expect(once.status).toBe(200);
    expect(once.body.turn).toMatchObject({ status: 'answered', work: { goal_status: 'CANCELLED' } });
    // A second click, or the same Stop from another window: not an error, and nothing more happens.
    const before = events(td, ['goal.status_changed', 'task.cancelled', 'conversation.turn_changed']).length;
    const twice = await stop();
    expect(twice.status, JSON.stringify(twice.body)).toBe(200);
    expect(twice.body.turn).toMatchObject({ status: 'answered', work: { goal_status: 'CANCELLED' } });
    expect(events(td, ['goal.status_changed', 'task.cancelled', 'conversation.turn_changed'])).toHaveLength(before);
  });
});

describe('a message Friday cannot start', () => {
  it('says why in its place in the conversation, ends its goal, and lets the message behind it start', async () => {
    const td = await project();
    const pid = td.project.project_id;
    const sent = await open(td, { text: Q1 });
    const cid = sent.conversation.id;
    // Stored while the line was busy, for an agent that is not there when its turn comes.
    const lost = td.daemon.state.conversations.addTurn(pid, HUMAN, cid, {
      text: Q2,
      mode: 'ask',
      pick: { agent: 'ghost-1', model: null, effort: null },
    });
    const behind = await say(td, cid, { text: 'And at 3?' });
    expect([lost.status, behind.status]).toEqual(['queued', 'queued']);

    await exchange(td, cid, sent.turn, 'be-1', A1);
    const failed = await eventually(
      () => turnOf(td, cid, lost.id),
      (t) => t.status === 'failed',
      'the message that cannot start to say so',
    );
    expect(failed.work?.wait?.code).toBe('not_started');
    expect(failed.work?.wait?.text).toMatch(
      /^Friday could not start this: no agent "ghost-1" has worked in this project yet/,
    );
    // The goal made for it does not stay open with nothing to do.
    expect(td.daemon.state.q.goal(pid, failed.goal_id as string).status).toBe('CANCELLED');
    expect(td.daemon.state.q.goalTasks(pid, failed.goal_id as string)).toHaveLength(0);
    expect(await replyTo(td, cid, lost.id)).toHaveLength(0);
    // The line is not blocked behind it.
    const next = await eventually(
      () => turnOf(td, cid, behind.id),
      (t) => t.status === 'running',
      'the message behind it to start',
    );
    expect(next.work?.task_status).toBe('READY');
    expect(modelCalls(td)).toHaveLength(0);
  });
});

describe("the person's own choice of who answers", () => {
  it('keeps the task for the agent they named and pins the model they chose; with none Friday picks', async () => {
    const td = await project();
    const pid = td.project.project_id;
    const chosen = await FakeHarness.connect(td, { agentKey: 'be-7' });
    ws().track({ close: () => chosen.close() });
    const pins = () =>
      td.daemon.state.q.routingPins(pid, td.daemon.state.clock.now()).filter((p) => p.scope === 'task');

    const sent = await open(td, {
      text: 'Raise a to 2 in src/a.mjs',
      mode: 'do',
      pick: { agent: 'be-7', model: 'claude-sonnet-5-5' },
    });
    expect(sent.turn.pick).toEqual({ agent: 'be-7', model: 'claude-sonnet-5-5', effort: null });
    const task = await taskOf(td, sent.turn.task_id as string);
    expect(task).toMatchObject({ reserved_for_agent_key: 'be-7', reserved_by: 'human' });
    expect(pins()).toMatchObject([{ target: task.task_id, model: 'claude-sonnet-5-5' }]);
    // It reaches that agent, with the model the person chose.
    await runOnce(td);
    const start = (await chosen.waitFor('task.start', 60_000)).params as TaskStartParams;
    expect(start.task_id).toBe(task.task_id);
    expect(start.model).toBe('claude-sonnet-5-5');

    // The agent alone, in another conversation: no model is pinned.
    const other = await FakeHarness.connect(td, { agentKey: 'be-8' });
    ws().track({ close: () => other.close() });
    const asked = await open(td, { text: Q1, pick: { agent: 'be-8' } });
    expect(asked.turn.pick).toEqual({ agent: 'be-8', model: null, effort: null });
    expect(await taskOf(td, asked.turn.task_id as string)).toMatchObject({ reserved_for_agent_key: 'be-8' });
    expect(pins()).toHaveLength(1);

    // No choice, or an empty one: Friday picks, nothing is kept for anyone and nothing is pinned.
    for (const pick of [undefined, null, { agent: null, model: null, effort: null }]) {
      const free = await open(td, { text: 'What does b hold?', ...(pick === undefined ? {} : { pick }) });
      expect(free.turn.pick).toBeNull();
      expect(await taskOf(td, free.turn.task_id as string)).toMatchObject({ reserved_for_agent_key: null });
    }
    expect(pins()).toHaveLength(1);

    // An agent nobody knows here, a model Friday does not know, and a field of no meaning are
    // refused before anything is stored.
    const count = (await call<{ conversations: unknown[] }>(td, 'GET', '/conversations')).body.conversations.length;
    const stranger = await call(td, 'POST', '/conversations', { text: Q1, pick: { agent: 'nobody-9' } });
    expect(stranger.status).toBe(400);
    expect(stranger.body.error?.message).toMatch(/no agent "nobody-9" has worked in this project yet/);
    const unknown = await call(td, 'POST', '/conversations', { text: Q1, pick: { model: 'gpt-nonexistent-9' } });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error?.message).toMatch(/not a model Friday knows here/);
    const odd = await call(td, 'POST', '/conversations', { text: Q1, pick: { agent: 'be-7', speed: 'fast' } });
    expect(odd.status).toBe(400);
    expect((await call<{ conversations: unknown[] }>(td, 'GET', '/conversations')).body.conversations).toHaveLength(
      count,
    );
    expect(modelCalls(td)).toHaveLength(0);
  });

  it('gives the task the effort they chose, and refuses a choice it would keep and never apply', async () => {
    const td = await project();
    const chosen = await open(td, { text: 'Raise a to 2 in src/a.mjs', mode: 'do', pick: { effort: 'high' } });
    expect(chosen.turn.pick).toEqual({ agent: null, model: null, effort: 'high' });
    const plain = await open(td, { text: 'Raise a to 2 in src/a.mjs', mode: 'do' });
    // The same task twice: only the one with a choice is given it.
    expect(td.daemon.state.conversations.pickOfGoal(td.project.project_id, chosen.turn.goal_id)).toMatchObject({
      effort: 'high',
    });
    expect(td.daemon.state.conversations.pickOfGoal(td.project.project_id, plain.turn.goal_id)).toBeNull();
    // A tool that takes an effort per task has been seen here, so routing can name it.
    const seen = await FakeHarness.connect(td, { agentKey: 'codex-9', vendor: 'codex' });
    ws().track({ close: () => seen.close() });
    const decided = td.daemon.routing.explain(chosen.turn.task_id as string);
    const usual = td.daemon.routing.explain(plain.turn.task_id as string);
    expect(decided.blocked, decided.reason).toBe(false);
    expect(decided).toMatchObject({ effort: 'high', effort_reason: 'chosen for this task' });
    expect(usual.effort_reason).not.toBe('chosen for this task');
    expect(usual.effort).not.toBe('high');

    const count = (await call<{ conversations: unknown[] }>(td, 'GET', '/conversations')).body.conversations.length;
    // An effort that is none of the three.
    const odd = await call(td, 'POST', '/conversations', { text: Q1, pick: { effort: 'extreme' } });
    expect(odd.status).toBe(400);
    expect(odd.body.error?.message).toMatch(/choose low, medium or high/);
    // A plan's tasks are given out when the plan is approved: no choice is taken for it.
    for (const pick of [{ agent: 'be-1' }, { model: 'claude-sonnet-5-5' }, { effort: 'high' }]) {
      const planned = await call(td, 'POST', '/conversations', { text: 'Lower b to 0', mode: 'plan', pick });
      expect(planned.status, JSON.stringify(pick)).toBe(400);
      expect(planned.body.error?.message).toMatch(/a plan takes no choice of agent, model or effort/);
    }
    // "Friday picks", said as an empty choice, is no choice.
    const free = await call<Sent>(td, 'POST', '/conversations', {
      text: 'Lower b to 0',
      mode: 'plan',
      pick: { agent: null, model: null, effort: null },
    });
    expect(free.status).toBe(201);
    expect((await call<{ conversations: unknown[] }>(td, 'GET', '/conversations')).body.conversations).toHaveLength(
      count + 1,
    );
  });

  it('pins the model they chose when the daemon stopped between the start and the pin', async () => {
    const first = await project();
    const pid = first.project.project_id;
    const state = first.daemon.state;
    // The message, its goal and its approved task, as the three commands of a direct start leave
    // them; the fourth, the pin, was never written.
    const made = state.conversations.create(pid, HUMAN, {
      first: { text: 'Raise a to 2 in src/a.mjs', mode: 'do', pick: { model: 'claude-sonnet-5-5' } },
    });
    const turnId = (made.turn as ConversationTurn).id;
    const goal = state.createGoal(
      pid,
      HUMAN,
      { request: 'Raise a to 2 in src/a.mjs', mode: 'do' },
      { conversation: { conversation_id: made.conversation.id, turn_id: turnId } },
    );
    const v = state.proposePlan(pid, HUMAN, goal.goal_id, {
      summary: 'One agent does this as one task, started at once.',
      rationale: '',
      needs_human: null,
      trigger: 'one task, started directly',
      tasks: [
        {
          key: 'do',
          change: 'new',
          task_id: null,
          kind: 'implementation',
          summary: 'Raise a to 2 in src/a.mjs',
          description: 'Raise a to 2 in src/a.mjs',
          acceptance_criteria: ['done'],
          depends_on: [],
          scope: { write: ['**'], read: ['**'] },
          role: 'developer',
          priority: 'normal',
          risk_level: 'low',
          note: null,
        },
      ],
    });
    state.approvePlan(pid, HUMAN, v.plan_id, v.version, 'started directly');
    const task = state.q.goalTasks(pid, goal.goal_id)[0] as TaskView;
    expect(state.q.goal(pid, goal.goal_id).status).toBe('ACTIVE');
    const pins = (td: TestDaemon) =>
      td.daemon.state.q.routingPins(pid, td.daemon.state.clock.now()).filter((p) => p.scope === 'task');
    expect(pins(first)).toHaveLength(0);

    const td = await restart(first);
    expect(pins(td)).toMatchObject([{ target: task.task_id, model: 'claude-sonnet-5-5' }]);
    // Starting again writes it once.
    const again = await restart(td);
    expect(pins(again)).toHaveLength(1);
  });
});

describe('the packet of a message deep in a conversation', () => {
  it('holds the contract at the size a host asks in, and the record is handed over beside it', async () => {
    const td = await project();
    const sent = await open(td, { text: Q1 });
    const cid = sent.conversation.id;
    await exchange(td, cid, sent.turn, 'be-1', `First answer. ${'a'.repeat(2000)}`);
    const second = await say(td, cid, { text: Q2 });
    await exchange(td, cid, second, 'be-2', `Second answer. ${'b'.repeat(2000)}`);
    const third = await say(td, cid, { text: 'And at 5?' });
    const task = await taskOf(td, third.task_id as string);
    // More than a packet of the usual size could hold beside the rest of the protected context.
    expect((task.description ?? '').length).toBeGreaterThan(4500);
    const w = await begin(td, 'be-3', task.task_id);
    // What a spawn adapter does: the packet of its task, with no size named.
    const ids = { task_id: task.task_id, run_id: w.start.run_id };
    const packet = (await w.fake.client.requestContext({ ...ids, kind: 'task' })) as ContextPacket;
    expect(JSON.stringify(packet).length).toBeLessThanOrEqual(8000);
    const rendered = renderContextMarkdown(packet, 12_000, { fridayTools: false });
    expect(holdsContract(rendered)).toBe(true);
    expect(rendered).toContain('And at 5?');
    expect(rendered).toContain('gets a general answer from what you know');
    expect(rendered).not.toContain(RECORD_OPENS);
    expect(rendered).not.toContain('First answer.');
    // An attached agent's claim renders it smaller, and the contract is still there.
    expect(holdsContract(renderContextMarkdown(packet, 8000))).toBe(true);
    // The record goes with the task: in its instruction, and in the first message of a host whose
    // instructions hold the contract.
    expect(w.start.instruction).toContain(RECORD_OPENS);
    const firstMessage = firstTaskMessage(w.start, true);
    expect(firstMessage).toContain('are in your instructions.');
    expect(firstMessage).toContain('> First answer.');
    expect(firstMessage).toContain('> Second answer.');
    expect(firstMessage.endsWith(RECORD_CLOSES)).toBe(true);
  });

  it('keeps a long question whole under its brief, and its packet is still delivered', async () => {
    const td = await project();
    // A pasted log of nearly a whole message, with what is asked at its end.
    const asked = `${'12:00:01 worker restarted after exit code 3\n'.repeat(88)}Why does this happen?`;
    expect(asked.length).toBeGreaterThan(3800);
    expect(asked.length).toBeLessThanOrEqual(4000);
    const sent = await open(td, { text: asked });
    const task = await taskOf(td, sent.turn.task_id as string);
    const brief = task.description ?? '';
    expect(brief).toContain('This is not a task to change anything.');
    expect(brief.endsWith(`The question:\n${asked}`)).toBe(true);
    const w = await begin(td, 'be-1', task.task_id);
    expect(w.start.instruction.endsWith('Why does this happen?')).toBe(true);
    const ids = { task_id: task.task_id, run_id: w.start.run_id };
    const packet = (await w.fake.client.requestContext({ ...ids, kind: 'task' })) as ContextPacket;
    const rendered = renderContextMarkdown(packet, 12_000, { fridayTools: false });
    expect(holdsContract(rendered)).toBe(true);
    expect(rendered).toContain('Why does this happen?');
    // A size that was asked for and cannot hold it is still refused with what it needs.
    await expect(w.fake.client.requestContext({ ...ids, kind: 'task', max_chars: 500 })).rejects.toMatchObject({
      code: 'COS-5002',
    });
  });
});

describe('a request made from an earlier turn', () => {
  it('does not start when the message it is about was taken back meanwhile, and says why', async () => {
    const td = await project();
    const sent = await open(td, { text: 'Raise a to 2 in src/a.mjs', mode: 'do' });
    const cid = sent.conversation.id;
    const second = await say(td, cid, { text: 'Lower b to 0 in src/b.mjs', mode: 'do' });
    const about = await say(td, cid, { mode: 'do', from_turn: second.id });
    expect([second.status, about.status]).toEqual(['queued', 'queued']);
    const cancel = (tid: string) =>
      call<{ turn: ConversationTurn }>(td, 'POST', `/conversations/${cid}/turns/${tid}/cancel`, {});
    expect((await cancel(second.id)).status).toBe(200);
    // Asked now, it is refused at once.
    const late = await call(td, 'POST', `/conversations/${cid}/turns`, { mode: 'do', from_turn: second.id });
    expect(late.status).toBe(400);
    expect(late.body.error?.message).toMatch(/taken back/);
    // The line frees. The message that waited is not made a task of the whole project whose only
    // brief is a sentence about a turn nobody is given.
    expect((await cancel(sent.turn.id)).status).toBe(200);
    const ended = await eventually(
      () => turnOf(td, cid, about.id),
      (t) => t.status !== 'queued',
      'the message to leave its line',
    );
    expect(ended).toMatchObject({ status: 'failed', goal_id: null, task_id: null });
    expect(ended.work?.wait?.text).toMatch(/the message it is about was taken back/);
    expect(events(td, ['goal.created'])).toHaveLength(1);
    expect(modelCalls(td)).toHaveLength(0);
  });

  it('carries the turn it is about though newer, longer turns came after it', async () => {
    const model = new FakePlannerModel([PLAN_OF_ONE]);
    const td = await project(model);
    const sent = await open(td, { text: Q1 });
    const cid = sent.conversation.id;
    const reply = await exchange(td, cid, sent.turn, 'be-1', `Lower b to 0 in src/b.mjs. ${'because '.repeat(220)}`);
    const second = await say(td, cid, { text: Q2 });
    await exchange(td, cid, second, 'be-2', `Unrelated. ${'x'.repeat(2200)}`);
    const third = await say(td, cid, { text: 'And at 5?' });
    await exchange(td, cid, third, 'be-3', `Also unrelated. ${'y'.repeat(2200)}`);

    // "Make a plan" on the first reply: the planner reads a request of 4,000 characters at most.
    const asked = await say(td, cid, { mode: 'plan', from_turn: reply.id });
    await runOnce(td);
    expect(model.requests).toHaveLength(1);
    const read = `${model.requests[0]?.context}\n${model.requests[0]?.prompt}`;
    expect(read).toContain(
      'Turn 2 · generic (be-1) · the new request is about this turn\n> Lower b to 0 in src/b.mjs.',
    );
    expect(read).toContain("The person's new request is about Turn 2 below");
    expect(td.daemon.state.q.goal(td.project.project_id, asked.goal_id as string).request.length).toBeLessThanOrEqual(
      4000,
    );

    // "Make this change" on the same reply: its task is told which turn, in a line that is not quoted.
    const made = await say(td, cid, { mode: 'do', from_turn: reply.id });
    const started = await eventually(
      () => turnOf(td, cid, made.id),
      (t) => t.status !== 'queued',
      'the change to start',
    );
    const brief = (await taskOf(td, started.task_id as string)).description ?? '';
    expect(brief).toContain(
      'Turn 2 · generic (be-1) · the new request is about this turn\n> Lower b to 0 in src/b.mjs.',
    );
    expect(brief).toContain("\nThe person's new request is about Turn 2 below: read that turn to know what they mean");
  }, 180_000);

  it('says so in fixed words when nothing was typed, and its agent is told which turn it is about', async () => {
    const td = await project();
    const sent = await open(td, { text: Q1 });
    const cid = sent.conversation.id;
    const reply = await exchange(td, cid, sent.turn, 'be-1', 'Raise a to 2 in src/a.mjs and the sum is still 3.');

    // "Make this change", pressed on the reply, with nothing typed.
    const made = await say(td, cid, { mode: 'do', from_turn: reply.id });
    expect(made).toMatchObject({
      mode: 'do',
      status: 'running',
      text: 'Make the change described in the turn this is about.',
      from_turn: reply.id,
    });
    const task = await taskOf(td, made.task_id as string);
    expect(task.kind).toBe('implementation');
    const brief = task.description ?? '';
    expect(brief.startsWith('Make the change described in the turn this is about.')).toBe(true);
    expect(brief).toContain(
      'Turn 2 · generic (be-1) · the new request is about this turn\n> Raise a to 2 in src/a.mjs and the sum is still 3.',
    );
    // What the person typed is the request when they typed something.
    const typed = await say(td, cid, { text: 'Do that, and keep b as it is', mode: 'do', from_turn: reply.id });
    expect(typed).toMatchObject({ text: 'Do that, and keep b as it is', from_turn: reply.id, status: 'queued' });

    // A question needs its words; a turn of nowhere is refused; a first message has no earlier turn.
    const wordless = await call(td, 'POST', `/conversations/${cid}/turns`, { mode: 'ask', from_turn: reply.id });
    expect(wordless.status).toBe(400);
    const nowhere = await call(td, 'POST', `/conversations/${cid}/turns`, {
      mode: 'do',
      from_turn: 'turn_00000000000000000000000000',
    });
    expect(nowhere.status).toBe(400);
    const first = await call(td, 'POST', '/conversations', { text: Q1, from_turn: reply.id });
    expect(first.status).toBe(400);
    expect((await detail(td, cid)).turns).toHaveLength(4);
  });

  it('asks for a plan of an earlier turn in fixed words, and the planner is told which turn', async () => {
    const model = new FakePlannerModel([PLAN_OF_ONE]);
    const td = await project(model);
    const sent = await open(td, { text: Q1 });
    const cid = sent.conversation.id;
    const reply = await exchange(td, cid, sent.turn, 'be-1', 'Lower b to 0 and the sum is 1.');
    const asked = await say(td, cid, { mode: 'plan', from_turn: reply.id });
    expect(asked).toMatchObject({ mode: 'plan', text: 'Make a plan for what the turn this is about describes.' });
    await runOnce(td);
    expect(model.requests).toHaveLength(1);
    const read = `${model.requests[0]?.context}\n${model.requests[0]?.prompt}`;
    expect(read).toContain('Make a plan for what the turn this is about describes.');
    expect(read).toContain('the new request is about this turn');
    expect(read).toContain('> Lower b to 0 and the sum is 1.');
    // The goal's request is the fixed sentence alone: the turn it is about reaches the planner beside it.
    expect(td.daemon.state.q.goal(td.project.project_id, asked.goal_id as string).request).toBe(
      'Make a plan for what the turn this is about describes.',
    );
  });
});

describe('a tool chosen by name that has no agent in the project yet', () => {
  const WORKER = path.join(REPO_ROOT, 'tests', 'fixtures', 'scripted-adapter', 'on-demand-worker.mjs');
  const found = (host: AgentHost['host']): AgentHost => ({
    host,
    found: true,
    version: '0.0.0-test',
    supported: true,
    path: null,
    reason: null,
  });
  /** Friday's launcher with a scripted worker in place of a real tool, and the tools it finds given. */
  function launcher(hosts: AgentHost[]) {
    const started: { key: string; host: string }[] = [];
    const ext = createAgentLauncher({
      auto: true,
      sweepMs: 150,
      restartDelaysMs: [50, 50, 50],
      detectHosts: async () => hosts,
      stopGraceMs: 3000,
      // A plan's own sign-in: never this machine's files.
      signIn: () => 'subscription',
      child: (req, ctx) => {
        started.push({ key: req.agent_key, host: req.host });
        return {
          command: process.execPath,
          args: [
            WORKER,
            `http://127.0.0.1:${ctx.port()}`,
            path.join(ctx.privateDir, 'bootstrap.token'),
            ctx.project.project_id,
            req.agent_key,
            req.role,
            req.host,
            'work',
            path.join(ctx.privateDir, `crashed-${req.agent_key}`),
          ],
          // No PATH and no host variables: nothing real could be found or started.
          env: { SystemRoot: process.env.SystemRoot ?? '' },
        };
      },
    });
    return { ext, started };
  }
  const created = (td: TestDaemon, taskId: string) =>
    events(td, ['task.created'])
      .map((e) => (e.payload as { task: { task_id: string; reserved_for_agent_key: string | null } }).task)
      .find((t) => t.task_id === taskId);
  const count = async (td: TestDaemon) =>
    (await call<{ conversations: unknown[] }>(td, 'GET', '/conversations')).body.conversations.length;

  it('keeps the task for that tool, has Friday start a worker of it, and gives the task to that worker alone', async () => {
    const { ext, started } = launcher([found('claude-code'), found('codex')]);
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const pid = td.project.project_id;
    const state = td.daemon.state;
    // An agent of another kind is connected and free the whole time: it is never given these.
    const bystander = await FakeHarness.connect(td, { agentKey: 'be-1' });
    ws().track({ close: () => bystander.close() });

    for (const [named, host, worker] of [
      ['codex', 'codex', 'codex-1'],
      // The short name people use for it.
      ['Claude', 'claude-code', 'claude-1'],
    ] as const) {
      const sent = await open(td, { text: Q1, pick: { agent: named } });
      expect(sent.turn).toMatchObject({ status: 'running', pick: { agent: named, model: null, effort: null } });
      const taskId = sent.turn.task_id as string;
      // Kept under the tool's name from the moment it exists, as a person's own choice.
      expect(created(td, taskId)).toMatchObject({ reserved_for_agent_key: host, reserved_by: 'human' });
      // Friday starts a worker of that tool, and the task runs on it.
      const task = await eventually(
        () => taskOf(td, taskId),
        (t) => t.status === 'RUNNING',
        `${taskId} to run on ${worker}`,
        60_000,
      );
      const agent = state.q.agentByKey(pid, worker);
      expect(task.assigned_agent_id).toBe(agent?.agent_id);
      expect(state.q.findHarness(agent?.harness_id as string)?.vendor).toBe(host);
      expect(started.filter((s) => s.host === host)).toEqual([{ key: worker, host }]);
      // Nobody else was offered it: every decision about it names that worker.
      expect([...new Set(state.q.assignments(taskId).map((a) => a.agent_key))]).toEqual([worker]);
      // What started the worker is in the diagnostics.
      expect(events(td, ['agent.process_started']).map((e) => (e.payload as { trigger: string }).trigger)).toContain(
        `on demand for ${taskId}`,
      );
    }
    // One worker of each tool that was named, and none of any other.
    expect(started).toEqual([
      { key: 'codex-1', host: 'codex' },
      { key: 'claude-1', host: 'claude-code' },
    ]);
    expect(bystander.received.filter((m) => m.method === 'task.start')).toHaveLength(0);
    expect(modelCalls(td)).toHaveLength(0);
  }, 180_000);

  it('keeps a pick of a tool for no window its person prompts and for no worker at work: a worker is started, and a free one takes it at once (review of 2026-12-05)', async () => {
    const { ext, started } = launcher([found('claude-code')]);
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const pid = td.project.project_id;
    const state = td.daemon.state;
    // A Claude Code window its person opened is connected the whole time: Friday pushes it nothing.
    const opened = await FakeHarness.connect(td, { agentKey: 'dev-1', vendor: 'claude-code', mode: 'attach' });
    ws().track({ close: () => opened.close() });
    const keptFor = (taskId: string) => created(td, taskId)?.reserved_for_agent_key;
    const runsOn = async (taskId: string, worker: string) => {
      const task = await eventually(
        () => taskOf(td, taskId),
        (t) => t.status === 'RUNNING',
        `${taskId} to run on ${worker}`,
        60_000,
      );
      expect(task.assigned_agent_id).toBe(state.q.agentByKey(pid, worker)?.agent_id);
      // Nobody else was offered it.
      expect([...new Set(state.q.assignments(taskId).map((a) => a.agent_key))]).toEqual([worker]);
    };

    // The window is not what "Claude Code (Friday starts it)" means: the task is kept under the
    // tool's name and a worker is started, where it was kept for the window and waited for its person.
    const first = await open(td, { text: Q1, pick: { agent: 'claude-code' } });
    expect(keptFor(first.turn.task_id as string)).toBe('claude-code');
    await runsOn(first.turn.task_id as string, 'claude-1');

    // That worker is at work now. The next pick of the tool is not kept for it, which would start
    // nobody and wait for as long as its task takes: a second worker is started behind it.
    const second = await open(td, { text: Q2, pick: { agent: 'claude-code' } });
    expect(keptFor(second.turn.task_id as string)).toBe('claude-code');
    await runsOn(second.turn.task_id as string, 'claude-2');
    expect(started).toEqual([
      { key: 'claude-1', host: 'claude-code' },
      { key: 'claude-2', host: 'claude-code' },
    ]);

    // The first message is stopped, so its worker has nothing in hand: the next pick of the tool
    // is kept for that worker from the start, and nothing more is started.
    const stopped = await call(td, 'POST', `/conversations/${first.conversation.id}/turns/${first.turn.id}/cancel`, {});
    expect(stopped.status).toBe(200);
    await eventually(
      () => state.q.agentByKey(pid, 'claude-1'),
      (a) => a?.status === 'AVAILABLE' && !a.current_task_id,
      'claude-1 to be free again',
    );
    const third = await open(td, { text: Q1, pick: { agent: 'claude-code' } });
    expect(keptFor(third.turn.task_id as string)).toBe('claude-1');
    await runsOn(third.turn.task_id as string, 'claude-1');
    expect(started).toHaveLength(2);
    expect(opened.received.filter((m) => m.method === 'task.start')).toHaveLength(0);
    expect(modelCalls(td)).toHaveLength(0);
  }, 180_000);

  it('gives two picks of a tool sent one after the other a worker each: the second is not kept for the worker on its way for the first (review of 2026-12-05)', async () => {
    const { ext, started } = launcher([found('claude-code')]);
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const pid = td.project.project_id;
    const state = td.daemon.state;
    // A question and a task of one person, sent before any worker of the tool is connected.
    const first = await open(td, { text: Q1, pick: { agent: 'claude-code' } });
    const second = await open(td, { text: Q2, pick: { agent: 'claude-code' } });
    const ids = [first.turn.task_id as string, second.turn.task_id as string];
    const tasks = await eventually(
      () => Promise.all(ids.map((id) => taskOf(td, id))),
      (ts) => ts.every((t) => t.status === 'RUNNING'),
      'both tasks to run, each on a worker of its own',
      90_000,
    );
    const workers = ['claude-1', 'claude-2'].map((key) => state.q.agentByKey(pid, key)?.agent_id);
    expect(workers.every(Boolean)).toBe(true);
    expect(tasks.map((t) => t.assigned_agent_id).sort()).toEqual([...workers].sort());
    expect(started).toEqual([
      { key: 'claude-1', host: 'claude-code' },
      { key: 'claude-2', host: 'claude-code' },
    ]);
    expect(modelCalls(td)).toHaveLength(0);
  }, 180_000);

  it('refuses at once a tool turned off in this computer’s setup, and one that was not found here', async () => {
    const { ext, started } = launcher([found('claude-code')]);
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const pid = td.project.project_id;
    const setup = (off: string[]) =>
      writeFileSync(
        path.join(ws().stateDir, 'pc-setup.json'),
        JSON.stringify({ version: 1, complete: true, disabled_connections: off, updated_at: new Date().toISOString() }),
      );
    const before = await count(td);

    // Turned off by its person: read anew at every message, with no restart.
    setup(['claude-code']);
    const off = await call(td, 'POST', '/conversations', { text: Q1, pick: { agent: 'claude-code' } });
    expect(off.status).toBe(400);
    expect(off.body.error?.message).toMatch(/Claude Code is turned off in Friday's setup on this computer/);
    expect(off.body.error?.message).toMatch(/Turn it on there, or let Friday pick/);

    // Not on this computer: what the launcher saw when it looked says so.
    await eventually(
      () => td.daemon.state.q.readinessEvidence(pid, { host: 'codex', model: null }),
      (seen) => seen.some((e) => e.source === 'agent launcher' && e.stage === 'detected' && e.status === 'failed'),
      'the launcher to record that Codex is not here',
    );
    const missing = await call(td, 'POST', '/conversations', { text: Q1, pick: { agent: 'codex' } });
    expect(missing.status).toBe(400);
    expect(missing.body.error?.message).toMatch(/Codex was not found on this computer/);

    // Nothing was stored and nothing was started for either.
    expect(await count(td)).toBe(before);
    expect(started).toEqual([]);

    // Turned on again, the same message is taken and its worker starts.
    setup([]);
    const sent = await open(td, { text: Q1, pick: { agent: 'claude-code' } });
    await eventually(
      () => taskOf(td, sent.turn.task_id as string),
      (t) => t.status === 'RUNNING',
      'the task to run once the tool is on again',
      60_000,
    );
    expect(started).toEqual([{ key: 'claude-1', host: 'claude-code' }]);
  }, 120_000);

  it('refuses a tool with no agent here when this Friday starts no workers by itself', async () => {
    const td = await project();
    const before = await count(td);
    const none = await call(td, 'POST', '/conversations', { text: Q1, pick: { agent: 'codex' } });
    expect(none.status).toBe(400);
    expect(none.body.error?.message).toMatch(
      /no Codex agent has worked in this project yet, and this Friday starts none by itself/,
    );
    expect(await count(td)).toBe(before);
    // With an agent of the tool connected, its name means that agent, as before.
    const seen = await FakeHarness.connect(td, { agentKey: 'codex-9', vendor: 'codex' });
    ws().track({ close: () => seen.close() });
    const sent = await open(td, { text: Q1, pick: { agent: 'codex' } });
    expect(await taskOf(td, sent.turn.task_id as string)).toMatchObject({
      reserved_for_agent_key: 'codex-9',
      reserved_by: 'human',
    });
  });
});

describe('a daemon closed while it looks over the answers that waited for their check', () => {
  it('says so in its log instead of failing with nobody to catch it', async () => {
    // Two answers are handed in to a daemon whose checks never run, so both wait at the next start.
    const first = await startTestDaemon(ws(), { git: true, brain: BRAIN(), verify: async () => undefined });
    const pid = first.project.project_id;
    for (const [question, agent] of [
      [Q1, 'be-1'],
      [Q2, 'be-2'],
    ] as const) {
      const sent = await open(first, { text: question });
      await exchange(first, sent.conversation.id, sent.turn, agent, A1);
    }
    expect(first.daemon.state.q.tasks(pid, { statuses: ['READY_FOR_VERIFICATION'] })).toHaveLength(2);
    await first.daemon.close('restart');

    const unhandled: unknown[] = [];
    const seen = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', seen);
    try {
      // The next daemon starts on the first of them, and is closed before that check returns.
      const checking: string[] = [];
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const second = await startTestDaemon(ws(), {
        initialized: true,
        brain: BRAIN(),
        verify: (_ctx, taskId) => {
          checking.push(taskId);
          return held;
        },
      });
      await eventually(
        () => checking.length,
        (n) => n === 1,
        'the first waiting answer to be checked',
      );
      await second.daemon.close('closed in the middle');
      release();
      // The loop goes on to the second answer on a database that is closed.
      const log = path.join(ws().fridayDir, 'logs', 'daemon.jsonl');
      await eventually(
        () => readFileSync(log, 'utf8'),
        (text) => text.includes('verifying what waited at the start failed'),
        'the failure to be written to the log',
        10_000,
      );
      await new Promise((r) => setTimeout(r, 100));
      expect(unhandled).toEqual([]);
      expect(checking).toHaveLength(1);
    } finally {
      process.off('unhandledRejection', seen);
    }
  }, 120_000);
});

describe('a goal made outside a conversation', () => {
  it('gets one of its own when it is made, and an older goal on first use', async () => {
    const td = await project();
    const pid = td.project.project_id;
    const of = (gid: string) => call<{ conversation_id: string }>(td, 'POST', `/goals/${gid}/conversation`, {});
    const list = async () => (await call<{ conversations: ConversationSummary[] }>(td, 'GET', '/conversations')).body;

    // A question typed on the Canvas.
    const made = await td.operator.post<{ goal_id: string; status: string }>(td.operator.projectPath('/goals'), {
      request: Q1,
      mode: 'ask',
    });
    const mine = (await list()).conversations.filter((c) => c.goal_ids.includes(made.goal_id));
    expect(mine).toHaveLength(1);
    const cid = mine[0]?.id as string;
    const first = await of(made.goal_id);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ conversation_id: cid });
    expect((await of(made.goal_id)).body).toEqual({ conversation_id: cid });
    const turns = (await detail(td, cid)).turns;
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      kind: 'message',
      mode: 'ask',
      text: Q1,
      status: 'running',
      goal_id: made.goal_id,
    });
    // It is answered there like a message sent in the conversation, and can be continued there.
    const reply = await exchange(td, cid, turns[0] as ConversationTurn, 'be-1', A1);
    expect(reply).toMatchObject({ text: A1, reply_to: turns[0]?.id });
    const more = await say(td, cid, { text: Q2 });
    expect((await taskOf(td, more.task_id as string)).description).toContain(`> ${A1}`);

    // One task and a plan from the Canvas have theirs too.
    for (const mode of ['do', 'plan'] as const) {
      const g = await td.operator.post<{ goal_id: string }>(td.operator.projectPath('/goals'), {
        request: 'Raise a to 2 in src/a.mjs',
        mode,
      });
      expect((await list()).conversations.filter((c) => c.goal_ids.includes(g.goal_id))).toHaveLength(1);
    }

    // A goal older than conversations has none until it is asked for: then one, and the same one after.
    const old = td.daemon.state.createGoal(pid, HUMAN, { request: 'Tune a and b', mode: 'plan', plan: false });
    expect((await list()).conversations.some((c) => c.goal_ids.includes(old.goal_id))).toBe(false);
    const before = (await list()).conversations.length;
    const opened = await of(old.goal_id);
    expect(opened.status).toBe(200);
    expect(opened.body.conversation_id).toMatch(/^conv/);
    expect((await of(old.goal_id)).body).toEqual(opened.body);
    expect((await list()).conversations).toHaveLength(before + 1);
    expect((await detail(td, opened.body.conversation_id)).turns[0]).toMatchObject({
      kind: 'message',
      text: 'Tune a and b',
      goal_id: old.goal_id,
    });
    // An unknown goal, and a body with anything in it.
    expect((await of('goal_00000000000000000000000000')).status).toBe(404);
    expect((await call(td, 'POST', `/goals/${old.goal_id}/conversation`, { title: 'x' })).status).toBe(400);
  });
});

describe('a decision made twice', () => {
  it('has one effect when it is the same decision, and keeps its refusal when it is another', async () => {
    const td = await project();
    const pid = td.project.project_id;
    const sent = await open(td, { text: 'Raise a to 2 in src/a.mjs', mode: 'do' });
    const cid = sent.conversation.id;
    const taskId = sent.turn.task_id as string;
    const w = await begin(td, 'be-1', taskId);
    const ask = async (command: string) => {
      const asked = await w.fake.client.requestPermission({
        task_id: taskId,
        run_id: w.start.run_id,
        action_class: 'git.mutate',
        command,
        justification: 'publish the work',
      });
      return (asked as { approval_id: string }).approval_id;
    };
    const granted = await ask('git push');
    expect(granted).toMatch(/^apr_/);
    // It waits on the message's card, by the id its card has everywhere.
    expect((await turnOf(td, cid, sent.turn.id)).work?.decisions).toContainEqual({ kind: 'approval', id: granted });
    const decided = () => events(td, ['approval.decided', 'approval.granted', 'approval.denied']).length;
    const none = decided();
    const approve = (id: string) =>
      call<{ ok: boolean; status: string }>(td, 'POST', `/approvals/${id}/approve`, { via: 'ui' });
    const reject = (id: string) =>
      call<{ ok: boolean; status: string }>(td, 'POST', `/approvals/${id}/reject`, { via: 'ui' });
    const first = await approve(granted);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, approval_id: granted, status: 'granted' });
    const once = decided();
    expect(once).toBeGreaterThan(none);
    const second = await approve(granted);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ ok: true, approval_id: granted, status: 'granted' });
    expect(decided()).toBe(once);
    // The other decision afterwards is refused, as before; and so is a grant that asks for more
    // than the one that stands, which a repeated click never does.
    const turned = await reject(granted);
    expect(turned.status).toBe(409);
    expect(turned.body.error?.code).toBe('COS-2002');
    for (const more of [{ reuse: 'task' }, { ttl_s: 3600 }]) {
      const wider = await call(td, 'POST', `/approvals/${granted}/approve`, more);
      expect(wider.status, JSON.stringify(more)).toBe(409);
    }
    expect(decided()).toBe(once);
    expect(td.daemon.state.q.approval(pid, granted)).toMatchObject({ status: 'granted', reuse: 'once' });

    const denied = await ask('git push --force');
    expect((await reject(denied)).body).toMatchObject({ ok: true, status: 'denied' });
    const afterDenial = decided();
    const deniedAgain = await reject(denied);
    expect(deniedAgain.status).toBe(200);
    expect(deniedAgain.body).toMatchObject({ ok: true, approval_id: denied, status: 'denied' });
    expect(decided()).toBe(afterDenial);
    expect((await approve(denied)).status).toBe(409);
    expect(String(td.daemon.state.q.approval(pid, denied)?.status)).toBe('denied');

    // A question Friday asked about the message's goal.
    const question = td.daemon.state.raiseEscalation(pid, HUMAN, {
      kind: 'ambiguous_intent',
      goal_id: sent.turn.goal_id,
      task_id: null,
      question: 'Which currency?',
      options: ['EUR', 'USD'],
      details: {},
    });
    expect((await turnOf(td, cid, sent.turn.id)).work?.decisions).toContainEqual({ kind: 'question', id: question });
    const answerIt = (text: string) => call(td, 'POST', `/escalations/${question}/answer`, { answer: text });
    expect((await answerIt('EUR')).status).toBe(200);
    const answered = events(td, ['escalation.answered']).length;
    expect((await answerIt('EUR')).status).toBe(200);
    expect(events(td, ['escalation.answered'])).toHaveLength(answered);
    const another = await answerIt('USD');
    expect(another.status).toBe(409);
    expect(another.body.error?.code).toBe('COS-2002');
    expect(td.daemon.state.q.escalation(question)).toMatchObject({ status: 'answered', answer: 'EUR' });
    expect((await turnOf(td, cid, sent.turn.id)).work?.decisions).toEqual([]);

    // A plan a person rejected is rejected once.
    const goal = await td.operator.post<{ goal_id: string }>(td.operator.projectPath('/goals'), {
      request: 'Tune a and b',
      plan: false,
    });
    const v = await td.operator.post<{ plan_id: string; version: number }>(
      td.operator.projectPath(`/goals/${goal.goal_id}/plans`),
      {
        draft: {
          objective: 'Tune a and b',
          summary: 'A small change to a',
          tasks: [
            {
              key: 'x',
              summary: 'Raise a',
              acceptance_criteria: ['tests pass'],
              scope: { write: ['src/a.mjs'], read: ['**'] },
            },
          ],
        },
      },
    );
    const rejectPlan = () =>
      call(td, 'POST', `/plans/${v.plan_id}/versions/${v.version}/reject`, { reason: 'not this way' });
    expect((await rejectPlan()).status).toBe(200);
    const rejections = events(td, ['plan.rejected']).length;
    expect(rejections).toBe(1);
    expect((await rejectPlan()).status).toBe(200);
    expect(events(td, ['plan.rejected'])).toHaveLength(rejections);
    const approveIt = await call(td, 'POST', `/plans/${v.plan_id}/versions/${v.version}/approve`, {});
    expect(approveIt.status).toBe(409);
    expect(td.daemon.state.q.goalTasks(pid, goal.goal_id)).toHaveLength(0);
  }, 180_000);
});

describe('what the conversation routes take', () => {
  it('takes one or two characters as a message, and refuses what is not a message', async () => {
    const td = await project();
    const pid = td.project.project_id;
    // "ok" is a message like any other: a question, with a goal of its own.
    const ok = await open(td, { text: 'ok' });
    expect(ok.turn).toMatchObject({ text: 'ok', mode: 'ask', status: 'running' });
    expect(td.daemon.state.q.goal(pid, ok.turn.goal_id as string)).toMatchObject({ request: 'ok', mode: 'ask' });
    const cid = ok.conversation.id;

    const bad: [string, unknown][] = [
      ['/conversations', {}],
      ['/conversations', { text: '   ' }],
      ['/conversations', { text: 'x'.repeat(4001) }],
      ['/conversations', { text: 'Hello', mode: 'chat' }],
      ['/conversations', { text: 'Hello', title: 'Mine' }],
      ['/conversations', { text: 'Hello', assign_to: 'be-1' }],
      [`/conversations/${cid}/turns`, {}],
      [`/conversations/${cid}/turns`, { text: 'Hello', approve: true }],
      [`/conversations/${cid}/turns`, { text: 'Hello', pick: 'be-1' }],
      [`/conversations/${cid}/read`, {}],
      [`/conversations/${cid}/read`, { position: -1 }],
      [`/conversations/${cid}/read`, { position: 1, seen: true }],
    ];
    for (const [route, body] of bad) {
      const r = await call(td, 'POST', route, body);
      expect(r.status, `${route} ${JSON.stringify(body).slice(0, 60)}`).toBe(400);
      expect(r.body.error?.code).toMatch(/^COS-100[01]$/);
    }
    // Nothing of that was stored.
    expect((await detail(td, cid)).turns).toHaveLength(1);
    expect((await call<{ conversations: unknown[] }>(td, 'GET', '/conversations')).body.conversations).toHaveLength(1);

    // A conversation nobody has.
    const none = 'conv_00000000000000000000000000';
    expect((await call(td, 'GET', `/conversations/${none}`)).status).toBe(404);
    expect((await call(td, 'POST', `/conversations/${none}/turns`, { text: 'Hello' })).status).toBe(404);
    expect((await call(td, 'POST', `/conversations/${none}/read`, { position: 1 })).status).toBe(404);

    // The same request sent twice with its key is one message.
    const one = await call<Sent>(td, 'POST', `/conversations/${cid}/turns`, { text: 'Once' }, 'key-1');
    const two = await call<Sent>(td, 'POST', `/conversations/${cid}/turns`, { text: 'Once' }, 'key-1');
    expect([one.status, two.status]).toEqual([201, 201]);
    expect(two.body.turn.id).toBe(one.body.turn.id);
    expect((await detail(td, cid)).turns).toHaveLength(2);

    // Only the person's own token reaches these routes.
    const res = await fetch(`${td.url}${td.operator.projectPath('/conversations')}`, {
      headers: { authorization: `Bearer ${td.daemon.tokens.bootstrap}` },
    });
    expect([401, 403]).toContain(res.status);
  });
});
