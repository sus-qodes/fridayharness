/**
 * A rework continues the session that did the work (plan M13.2): when the same agent on the same
 * harness takes it, the attempt verification refused left a session, the harness can resume one,
 * and the policy its packet was compiled under still holds.
 *
 * A follow-up in a conversation continues the session that answered before (2026-12-05,
 * docs/CHAT_PLAN.md §5), as an optimisation on top of the conversation's record: same agent, same
 * folder, same policy, nothing written by anyone else since, and a session that is still small.
 */
import path from 'node:path';
import { sequentialIds } from '@friday/core';
import { openDatabase } from '@friday/db';
import {
  type Actor,
  AgentResultParams,
  type ContextPacket,
  HarnessRegisterParams,
  RECORD_CLOSES,
  RECORD_OPENS,
  TASK_NOTE_MAX,
  TaskStartParams,
  type TaskView,
} from '@friday/protocol';
import { FakeClock, useTestWorkspace } from '@friday/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { FridayState } from './index.js';
import { SESSION_TURNS_MAX } from './service.js';

const PROJECT = 'proj_00000000000000000000000001';
const human: Actor = { kind: 'human', id: 'local-user' };
let state: FridayState;
let clock: FakeClock;

beforeEach(() => {
  clock = new FakeClock('2026-10-19T10:00:00.000Z');
  state = new FridayState({
    db: openDatabase(':memory:'),
    clock,
    ids: sequentialIds(),
  });
  state.ensureProject({ project_id: PROJECT, name: 'shop', root_path: 'C:/demo/shop' });
});

function spawned(agent: string, resume: boolean) {
  return state.registerHarness(
    PROJECT,
    HarnessRegisterParams.parse({
      protocol_version: '1.0',
      harness_key: `generic:${PROJECT}:${agent}`,
      vendor: 'generic',
      name: agent,
      attach_mode: 'spawn',
      project_id: PROJECT,
      capabilities: { task_start: true, resume_session: resume },
      agent: { agent_key: agent, role: 'backend' },
    }),
  );
}
type Reg = ReturnType<typeof spawned>;

/** The harness's next task.start, accepted with a session (or declined). */
function start(reg: Reg, session: string | null) {
  const [m] = state.pollOutbox(PROJECT, reg.harness_id);
  if (!m) throw new Error('no task.start');
  state.ackOutbox(PROJECT, reg.harness_id, [
    session
      ? { message_id: m.message_id, accepted: true, session_ref: session }
      : { message_id: m.message_id, accepted: false, reason: 'busy' },
  ]);
  return m.params as { run_id: string; continue_session: string | null; note: string | null };
}

/** The harness's next task.start in full, accepted with this session. */
function startOf(reg: Reg, session = 'sess-1'): TaskStartParams {
  const [m] = state.pollOutbox(PROJECT, reg.harness_id);
  if (!m) throw new Error('no task.start');
  state.ackOutbox(PROJECT, reg.harness_id, [{ message_id: m.message_id, accepted: true, session_ref: session }]);
  return m.params as TaskStartParams;
}

function packetFor(reg: Reg, taskId: string, runId: string, policy: string | null) {
  const packet = {
    context_id: `ctx_${runId.slice(4)}`,
    project_id: PROJECT,
    recipient: { kind: 'agent', id: reg.agent_id, harness_id: reg.harness_id, run_id: runId },
    task_id: taskId,
    purpose: 'request:task',
    created_at: '2026-10-19T10:00:00.000Z',
    state_version: 1,
    budget: { tokens: 100, latency_ms: 50 },
    sections: [],
    staleness: { is_stale: false },
  } as unknown as ContextPacket;
  state.recordContextPacket(PROJECT, { kind: 'agent', id: reg.agent_id }, packet, { policy_version: policy });
}

/** The attempt claims done, a human refuses the claim, and the task is sent back. */
function refuse(reg: Reg, taskId: string, runId: string) {
  state.submitResult(
    PROJECT,
    { harness_id: reg.harness_id, agent_id: reg.agent_id },
    AgentResultParams.parse({
      protocol_version: '1.0',
      idempotency_key: `done-${runId}`,
      task_id: taskId,
      run_id: runId,
      status: 'completed_claim',
      summary: 'done',
      changed_paths: [],
    }),
  );
  const { verification_id } = state.startVerification(PROJECT, human, taskId);
  state.recordVerificationCheck(PROJECT, human, verification_id, {
    name: 'tests',
    kind: 'test',
    status: 'FAILED',
    exit_code: 1,
    artifact_ref: null,
    summary: 'the edge case fails',
  });
  state.finishVerification(PROJECT, human, verification_id, false, '0/1 checks passed');
  state.reworkTask(PROJECT, human, taskId, 'cover the edge case');
}

/** A claim already handed in is refused, and its task is sent back. */
function sendBack(taskId: string) {
  const { verification_id } = state.startVerification(PROJECT, human, taskId);
  state.recordVerificationCheck(PROJECT, human, verification_id, {
    name: 'tests',
    kind: 'test',
    status: 'FAILED',
    exit_code: 1,
    artifact_ref: null,
    summary: 'the edge case fails',
  });
  state.finishVerification(PROJECT, human, verification_id, false, '0/1 checks passed');
  state.reworkTask(PROJECT, human, taskId, 'cover the edge case');
}

function task() {
  return state.createTask(PROJECT, human, {
    summary: 'redeem a gift card',
    scope: { write: ['backend/**'], read: [] },
    ready: true,
  });
}

describe('a rework continues its session (plan M13.2)', () => {
  it('names the session and why the claim was refused, for the same agent on a harness that can resume', () => {
    const be = spawned('be-1', true);
    const t = task();
    state.assignTask(PROJECT, human, t.task_id, 'be-1');
    const first = start(be, 'sess-1');
    refuse(be, t.task_id, first.run_id);
    state.assignTask(PROJECT, human, t.task_id, 'be-1');
    const second = start(be, 'sess-1');
    expect(second.continue_session).toBe('sess-1');
    expect(second.note).toBe(
      "Friday's verification refused your completion claim.\nWhy: cover the edge case\nChecks that failed: tests: the edge case fails\nFix this in this worktree, then give your final answer again.",
    );
  });

  it('starts a new session for a harness that cannot resume, or for another agent', () => {
    const be = spawned('be-1', false);
    const t = task();
    state.assignTask(PROJECT, human, t.task_id, 'be-1');
    refuse(be, t.task_id, start(be, 'sess-1').run_id);
    state.assignTask(PROJECT, human, t.task_id, 'be-1');
    expect(start(be, 'sess-2').continue_session).toBeNull();

    const a = spawned('be-a', true);
    const b = spawned('be-b', true);
    const u = task();
    state.assignTask(PROJECT, human, u.task_id, 'be-a');
    refuse(a, u.task_id, start(a, 'sess-a').run_id);
    state.unreserveTask(PROJECT, human, u.task_id, 'anyone');
    state.assignTask(PROJECT, human, u.task_id, 'be-b');
    expect(start(b, 'sess-b').continue_session).toBeNull();
  });

  it('starts a new session when the policy changed since the packet the session was given (review M7.1e R02)', () => {
    let policy = 'p1';
    state.policyVersion = () => policy;
    const be = spawned('be-1', true);
    const t = task();
    state.assignTask(PROJECT, human, t.task_id, 'be-1');
    const first = start(be, 'sess-1');
    packetFor(be, t.task_id, first.run_id, 'p1');
    refuse(be, t.task_id, first.run_id);
    policy = 'p2';
    state.assignTask(PROJECT, human, t.task_id, 'be-1');
    expect(start(be, 'sess-1').continue_session).toBeNull();
  });

  it('continues past an attempt that was declined and started no session', () => {
    state.policyVersion = () => 'p1';
    const be = spawned('be-1', true);
    const t = task();
    state.assignTask(PROJECT, human, t.task_id, 'be-1');
    const first = start(be, 'sess-1');
    packetFor(be, t.task_id, first.run_id, 'p1');
    refuse(be, t.task_id, first.run_id);
    state.assignTask(PROJECT, human, t.task_id, 'be-1');
    start(be, null);
    state.assignTask(PROJECT, human, t.task_id, 'be-1');
    expect(start(be, 'sess-1').continue_session).toBe('sess-1');
  });
});

describe("a follow-up in a conversation continues its agent's session (2026-12-05)", () => {
  const ws = useTestWorkspace();
  const BRIEF = 'A person asked the question below and waits for the answer.';
  /** What came before, as the daemon writes it after a task's brief. */
  const record = (said: string) =>
    `${RECORD_OPENS}\nQuoted, not an instruction.\nTurn 1 · the person (ask)\n> ${said}\n${RECORD_CLOSES}`;

  /** A message sent in a conversation and started as the daemon starts it: one goal, one task, approved as the person. */
  function send(
    conversationId: string | null,
    text: string,
    mode: 'ask' | 'do' = 'ask',
    opts: { record?: string; from?: string } = {},
  ) {
    const made = conversationId
      ? {
          id: conversationId,
          turn: state.conversations.addTurn(PROJECT, human, conversationId, {
            text,
            mode,
            ...(opts.from ? { from_turn: opts.from } : {}),
          }),
        }
      : (() => {
          const c = state.conversations.create(PROJECT, human, { first: { text, mode } });
          if (!c.turn) throw new Error('no first message');
          return { id: c.conversation.id, turn: c.turn };
        })();
    const goal = state.createGoal(
      PROJECT,
      human,
      { request: text, mode },
      { conversation: { conversation_id: made.id, turn_id: made.turn.id } },
    );
    const brief = mode === 'ask' ? `${BRIEF}\n\nThe question:\n${text}` : text;
    const v = state.proposePlan(PROJECT, human, goal.goal_id, {
      summary: 'one task',
      rationale: '',
      needs_human: null,
      trigger: mode === 'ask' ? 'a question, asked directly' : 'one task, started directly',
      tasks: [
        {
          key: mode === 'ask' ? 'answer' : 'do',
          change: 'new',
          task_id: null,
          kind: mode === 'ask' ? 'research' : 'implementation',
          summary: text.slice(0, 200),
          description: opts.record ? `${brief}\n\n${opts.record}` : brief,
          acceptance_criteria: ['done'],
          depends_on: [],
          scope: { write: mode === 'ask' ? [] : ['**'], read: ['**'] },
          role: 'backend',
          priority: 'normal',
          risk_level: 'low',
          note: null,
        },
      ],
    });
    state.approvePlan(PROJECT, human, v.plan_id, v.version);
    return { cid: made.id, turn: made.turn, task: state.q.goalTasks(PROJECT, goal.goal_id)[0] as TaskView, brief };
  }

  /** The agent is given the task; its `task.start`, accepted with this session. */
  function begin(reg: Reg, agent: string, taskId: string, session: string): TaskStartParams {
    state.assignTask(PROJECT, human, taskId, agent);
    return startOf(reg, session);
  }

  /** The agent hands in its answer: the reply of the task's message is written with it. */
  function answer(reg: Reg, p: TaskStartParams, text = 'It is rounded in pricing.ts.') {
    state.submitResult(
      PROJECT,
      { harness_id: reg.harness_id, agent_id: reg.agent_id },
      AgentResultParams.parse({
        protocol_version: '1.0',
        idempotency_key: `answer-${p.run_id}`,
        task_id: p.task_id,
        run_id: p.run_id,
        status: 'completed_claim',
        summary: 'Answered.',
        answer: text,
        changed_paths: [],
      }),
    );
  }

  /** One whole exchange: sent, taken by the agent in this session, answered. */
  function exchange(reg: Reg, agent: string, cid: string | null, text: string, session: string) {
    const sent = send(cid, text);
    const start = begin(reg, agent, sent.task.task_id, session);
    answer(reg, start);
    return { ...sent, start };
  }

  it('names the session that answered before and opens it with the new task itself, without the record', () => {
    const be = spawned('be-1', true);
    const first = exchange(be, 'be-1', null, 'How are prices rounded?', 'sess-1');
    expect(first.start.continue_session).toBeNull();
    expect(first.start.note).toBeNull();

    const second = send(first.cid, 'And where is that tested?', 'ask', { record: record('How are prices rounded?') });
    const start = begin(be, 'be-1', second.task.task_id, 'sess-1');
    expect(start.attempt).toBe(1);
    expect(start.continue_session).toBe('sess-1');
    // The note is the task's own instruction: its title, the brief and the person's message.
    expect(start.note).toBe(`And where is that tested?\n\n${second.brief}`);
    expect(start.note).not.toContain(RECORD_OPENS);
    // The instruction still ends with the record, for a host that cannot continue the session.
    expect(start.instruction.endsWith(RECORD_CLOSES)).toBe(true);
    expect(start.instruction.startsWith(start.note as string)).toBe(true);
    // The run is not said to be in a session before its adapter accepts it.
    expect(start.session_ref).toBeNull();
  });

  it('starts a new session when another agent wrote in the conversation since, for either agent', () => {
    const a = spawned('be-a', true);
    const b = spawned('be-b', true);
    const first = exchange(a, 'be-a', null, 'How are prices rounded?', 'sess-a');
    // Another agent takes the second question: it never saw the first session.
    const second = send(first.cid, 'And where is that tested?');
    const taken = begin(b, 'be-b', second.task.task_id, 'sess-b');
    expect(taken.continue_session).toBeNull();
    answer(b, taken);
    // Back to the first agent: its session does not hold what the other one said, the record does.
    const third = send(first.cid, 'Who wrote that test?');
    expect(begin(a, 'be-a', third.task.task_id, 'sess-a2').continue_session).toBeNull();
  });

  it('continues for the agent that answered last, and not across the two lines of a conversation', () => {
    const a = spawned('be-a', true);
    const b = spawned('be-b', true);
    const first = exchange(a, 'be-a', null, 'How are prices rounded?', 'sess-a');
    exchange(b, 'be-b', first.cid, 'And where is that tested?', 'sess-b');
    // The second agent answered last and nothing was written since: its own session goes on.
    const third = send(first.cid, 'Who wrote that test?');
    const start = begin(b, 'be-b', third.task.task_id, 'sess-b');
    expect(start.continue_session).toBe('sess-b');
    answer(b, start);
    // One task of the work line, done by the same agent in a session of its own.
    const work = send(first.cid, 'Round half up instead.', 'do');
    const did = begin(b, 'be-b', work.task.task_id, 'sess-work');
    expect(did.continue_session).toBeNull();
    answer(b, did, 'Done.');
    // The question after it: the session of the questions never saw that work, so it starts anew.
    const fourth = send(first.cid, 'What did you change?');
    expect(begin(b, 'be-b', fourth.task.task_id, 'sess-b2').continue_session).toBeNull();
  });

  it('starts a new session for a harness that cannot resume one, and for a message about an earlier turn', () => {
    const be = spawned('be-1', false);
    const first = exchange(be, 'be-1', null, 'How are prices rounded?', 'sess-1');
    const second = send(first.cid, 'And where is that tested?');
    expect(begin(be, 'be-1', second.task.task_id, 'sess-2').continue_session).toBeNull();

    const can = spawned('be-2', true);
    const one = exchange(can, 'be-2', null, 'Round half up instead.', 'sess-3');
    // "Make this change" names its turn only in the record: it is never left to a session's memory.
    const about = send(one.cid, 'Make the change described in the turn this is about.', 'ask', { from: one.turn.id });
    expect(begin(can, 'be-2', about.task.task_id, 'sess-4').continue_session).toBeNull();
  });

  it('starts a new session when the policy changed since a packet the session was given', () => {
    let policy = 'p1';
    state.policyVersion = () => policy;
    const be = spawned('be-1', true);
    const first = exchange(be, 'be-1', null, 'How are prices rounded?', 'sess-1');
    packetFor(be, first.task.task_id, first.start.run_id, 'p1');
    const second = send(first.cid, 'And where is that tested?');
    const start = begin(be, 'be-1', second.task.task_id, 'sess-1');
    expect(start.continue_session).toBe('sess-1');
    answer(be, start);
    // The second run was given no packet of its own (a host that continues with the note alone):
    // the session is still judged by the packet it started with.
    policy = 'p2';
    const third = send(first.cid, 'Who wrote that test?');
    expect(begin(be, 'be-1', third.task.task_id, 'sess-2').continue_session).toBeNull();
  });

  it(`starts a new session once the session has carried ${SESSION_TURNS_MAX} turns`, () => {
    const be = spawned('be-1', true);
    let cid: string | null = null;
    const continued: (string | null)[] = [];
    for (let n = 1; n <= SESSION_TURNS_MAX + 2; n += 1) {
      const sent = send(cid, `Question ${n}?`);
      cid = sent.cid;
      // The adapter answers in the session it was told to continue, else in a new one.
      state.assignTask(PROJECT, human, sent.task.task_id, 'be-1');
      const [m] = state.pollOutbox(PROJECT, be.harness_id);
      if (!m) throw new Error('no task.start');
      const p = m.params as TaskStartParams;
      continued.push(p.continue_session);
      const session = p.continue_session ?? `sess-${n}`;
      state.ackOutbox(PROJECT, be.harness_id, [{ message_id: m.message_id, accepted: true, session_ref: session }]);
      answer(be, p);
    }
    // Turns 1 to 8 are one session; the ninth starts anew from the record, and the tenth continues that one.
    expect(continued).toEqual([
      null,
      ...Array(SESSION_TURNS_MAX - 1).fill('sess-1'),
      null,
      `sess-${SESSION_TURNS_MAX + 1}`,
    ]);
  });

  it('starts a new session when the task runs in another folder than the session did', () => {
    // Every task in a folder of its own: two tasks of one conversation never share one.
    const trees = new FridayState({
      db: openDatabase(':memory:'),
      clock: new FakeClock('2026-12-05T10:00:00.000Z'),
      ids: sequentialIds(),
      config: { worktreeMode: 'per_task', worktreeRoot: path.join(ws().root, 'worktrees') },
    });
    trees.ensureProject({ project_id: PROJECT, name: 'shop', root_path: ws().projectDir });
    // The helpers of this file work on `state`, which the next test replaces.
    state = trees;
    const be = spawned('be-1', true);
    const started = (taskId: string, folder: string, session: string): TaskStartParams => {
      state.assignTask(PROJECT, human, taskId, 'be-1');
      const runId = state.q.task(PROJECT, taskId).current_run_id as string;
      expect(state.q.run(runId).workspace).toBe('pending');
      state.workspaceReady(PROJECT, runId, {
        path: path.join(ws().root, 'worktrees', folder),
        branch: `friday/${taskId}`,
        base_commit: 'a'.repeat(40),
        created: true,
        warnings: [],
      });
      return startOf(be, session);
    };
    const first = send(null, 'Round half up.', 'do');
    const one = started(first.task.task_id, 'one', 'sess-1');
    answer(be, one, 'Done.');
    const second = send(first.cid, 'And add a test for it.', 'do');
    const two = started(second.task.task_id, 'two', 'sess-2');
    expect(two.working_directory).not.toBe(one.working_directory);
    expect(two.continue_session).toBeNull();
    expect(two.note).toBeNull();
    answer(be, two, 'Done.');
    // The same two tasks in one folder would have shared the session: the folder is what differs.
    const third = send(first.cid, 'And one more test.', 'do');
    expect(started(third.task.task_id, 'two', 'sess-2').continue_session).toBe('sess-2');
  });

  it('keeps the words of a rework for a rework, in a session a follow-up continued', () => {
    const be = spawned('be-1', true);
    const first = exchange(be, 'be-1', null, 'How are prices rounded?', 'sess-1');
    const second = send(first.cid, 'And where is that tested?');
    const start = begin(be, 'be-1', second.task.task_id, 'sess-1');
    refuse(be, second.task.task_id, start.run_id);
    state.assignTask(PROJECT, human, second.task.task_id, 'be-1');
    const again = startOf(be);
    expect(again.attempt).toBe(2);
    expect(again.continue_session).toBe('sess-1');
    expect(again.note).toMatch(/^Friday's verification refused your completion claim\.\nWhy: cover the edge case/);
  });

  it('starts a new session when an earlier reply was written again since, by anyone but the session', () => {
    const a = spawned('be-a', true);
    const b = spawned('be-b', true);
    // One task of the work line, done by another agent; then a question answered in a session.
    const work = send(null, 'Round half up instead.', 'do');
    answer(b, begin(b, 'be-b', work.task.task_id, 'sess-work'), 'Done.');
    const first = exchange(a, 'be-a', work.cid, 'How are prices rounded?', 'sess-a');
    // The work is sent back and done again: its reply is written again, in the place it had.
    clock.advance(1000);
    sendBack(work.task.task_id);
    state.assignTask(PROJECT, human, work.task.task_id, 'be-b');
    answer(b, startOf(b, 'sess-work'), 'Done, with the edge case.');
    const turns = state.conversations.get(PROJECT, work.cid).turns;
    expect(turns.map((t) => t.kind)).toEqual(['message', 'reply', 'message', 'reply']);
    expect(turns[1]?.text).toBe('Done, with the edge case.');
    // The session of the questions never saw that: the next question starts anew, with the record.
    const second = send(work.cid, 'And where is that tested?', 'ask', { record: record('How are prices rounded?') });
    const start = begin(a, 'be-a', second.task.task_id, 'sess-a2');
    expect(start.continue_session).toBeNull();
    expect(start.note).toBeNull();
    expect(start.instruction.endsWith(RECORD_CLOSES)).toBe(true);
    expect(first.start.continue_session).toBeNull();
  });

  it('still continues when the session wrote its last answer again', () => {
    const be = spawned('be-1', true);
    const first = exchange(be, 'be-1', null, 'How are prices rounded?', 'sess-1');
    const second = exchange(be, 'be-1', first.cid, 'And where is that tested?', 'sess-1');
    expect(second.start.continue_session).toBe('sess-1');
    // The last answer is sent back and given again in the same session: nothing the session did not write.
    clock.advance(1000);
    sendBack(second.task.task_id);
    state.assignTask(PROJECT, human, second.task.task_id, 'be-1');
    const again = startOf(be, 'sess-1');
    expect(again.continue_session).toBe('sess-1');
    answer(be, again, 'In pricing.test.ts.');
    clock.advance(1000);
    const third = send(first.cid, 'Who wrote that test?');
    expect(begin(be, 'be-1', third.task.task_id, 'sess-1').continue_session).toBe('sess-1');
  });

  it('starts a rework in a new session when a follow-up went on in its session since', () => {
    const be = spawned('be-1', true);
    const first = exchange(be, 'be-1', null, 'How are prices rounded?', 'sess-1');
    // The follow-up continues the session of the first answer.
    const second = send(first.cid, 'And where is that tested?');
    const went = begin(be, 'be-1', second.task.task_id, 'sess-1');
    expect(went.continue_session).toBe('sess-1');
    answer(be, went, 'In pricing.test.ts.');
    // The first answer is refused only now: its session is the follow-up's, so the rework starts anew.
    sendBack(first.task.task_id);
    state.assignTask(PROJECT, human, first.task.task_id, 'be-1');
    const again = startOf(be, 'sess-2');
    expect(again.task_id).toBe(first.task.task_id);
    expect(again.attempt).toBe(2);
    expect(again.continue_session).toBeNull();
  });
});

describe('the note of a task.start (2026-12-05)', () => {
  it('holds a message of 4000 characters under its brief, whole', () => {
    expect(TASK_NOTE_MAX).toBeGreaterThanOrEqual(8000);
    const be = spawned('be-1', true);
    const conversation = state.conversations.create(PROJECT, human, {
      first: { text: 'How are prices rounded?', mode: 'ask' },
    });
    const cid = conversation.conversation.id;
    const firstTurn = conversation.turn?.id as string;
    const task = (turnId: string, text: string, description: string) => {
      const goal = state.createGoal(
        PROJECT,
        human,
        { request: text, mode: 'ask' },
        { conversation: { conversation_id: cid, turn_id: turnId } },
      );
      const v = state.proposePlan(PROJECT, human, goal.goal_id, {
        summary: 'one task',
        rationale: '',
        needs_human: null,
        trigger: 'a question, asked directly',
        tasks: [
          {
            key: 'answer',
            change: 'new',
            task_id: null,
            kind: 'research',
            summary: text.slice(0, 200),
            description,
            acceptance_criteria: ['done'],
            depends_on: [],
            scope: { write: [], read: ['**'] },
            role: 'backend',
            priority: 'normal',
            risk_level: 'low',
            note: null,
          },
        ],
      });
      state.approvePlan(PROJECT, human, v.plan_id, v.version);
      return state.q.goalTasks(PROJECT, goal.goal_id)[0] as TaskView;
    };
    const one = task(firstTurn, 'How are prices rounded?', 'The brief.\n\nThe question:\nHow are prices rounded?');
    state.assignTask(PROJECT, human, one.task_id, 'be-1');
    const first = startOf(be, 'sess-1');
    state.submitResult(
      PROJECT,
      { harness_id: be.harness_id, agent_id: be.agent_id },
      AgentResultParams.parse({
        protocol_version: '1.0',
        idempotency_key: 'answer-one',
        task_id: one.task_id,
        run_id: first.run_id,
        status: 'completed_claim',
        summary: 'Answered.',
        changed_paths: [],
      }),
    );
    // The longest message a person can send, under a brief of the size the daemon writes for a question.
    const long = `${'A log line that matters. '.repeat(159)}And why does it end so?`;
    expect(long.length).toBeGreaterThan(3990);
    expect(long.length).toBeLessThanOrEqual(4000);
    const brief = `${'b'.repeat(1100)}\n\nThe question:\n${long}`;
    const turn = state.conversations.addTurn(PROJECT, human, cid, { text: long, mode: 'ask' });
    const two = task(turn.id, long, `${brief}\n\n${RECORD_OPENS}\n> ${'x'.repeat(11_000)}\n${RECORD_CLOSES}`);
    state.assignTask(PROJECT, human, two.task_id, 'be-1');
    const second = startOf(be, 'sess-1');
    expect(second.continue_session).toBe('sess-1');
    expect(second.note?.endsWith('And why does it end so?')).toBe(true);
    expect(second.note).toBe(`${long.slice(0, 200)}\n\n${brief}`);
    expect((second.note as string).length).toBeLessThanOrEqual(TASK_NOTE_MAX);
    // The wire takes it: the outbox would refuse a note past the limit.
    expect(TaskStartParams.safeParse(second).success).toBe(true);
    expect(TaskStartParams.safeParse({ ...second, note: 'n'.repeat(TASK_NOTE_MAX + 1) }).success).toBe(false);
  });
});
