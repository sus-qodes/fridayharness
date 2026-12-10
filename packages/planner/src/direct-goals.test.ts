/**
 * A request started directly (Ask, Do) never reaches the planner by itself: its goal has one task a
 * person wrote and started, so a failed check sends that task back to its agent, a cancelled task
 * and an answered question plan nothing, and a revision queued for it ends as skipped. Only a
 * person's own request for a plan calls the model. A planned goal beside it behaves as before.
 */
import { sequentialIds } from '@friday/core';
import { openDatabase, type SqlDatabase } from '@friday/db';
import { type Actor, AgentResultParams, HarnessRegisterParams, type TaskView } from '@friday/protocol';
import { FridayState } from '@friday/state';
import { FakeClock } from '@friday/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type BrainSettings, MasterBrain } from './brain.js';
import { parsePlanDraft } from './parse.js';
import { proposalFromDraft } from './proposals.js';
import { FakePlannerModel, type FakeResponse } from './providers/fake.js';
import type { PlannerModel } from './providers/types.js';

const PROJECT = 'proj_00000000000000000000000001';
const human: Actor = { kind: 'human', id: 'local-operator' };
const MODEL_JOBS = ['plan', 'replan', 'role'];
const EVERY_STATUS = ['pending', 'waiting', 'calling', 'done', 'failed'] as const;

let db: SqlDatabase;
let clock: FakeClock;
let state: FridayState;
const brains: MasterBrain[] = [];

beforeEach(() => {
  db = openDatabase(':memory:');
  clock = new FakeClock('2026-12-05T10:00:00.000Z');
  state = new FridayState({ db, clock, ids: sequentialIds() });
  state.ensureProject({ project_id: PROJECT, name: 'fixture-shop', root_path: 'C:/fixture/shop' });
});
afterEach(async () => {
  for (const b of brains.splice(0)) await b.stop();
});

const SETTINGS: BrainSettings = {
  model: 'claude-opus-5-5',
  maxTokens: 16_000,
  autoApprove: false,
  escalateAfterFailures: 2,
  maxReplans: 3,
  allowRemote: false,
  dailyBudgetUsd: 5,
};

/** A Master Brain whose planner is ready: every call it would make is seen in `model.requests`. */
function brain(model: PlannerModel) {
  const b = new MasterBrain({
    state,
    projectId: PROJECT,
    model,
    settings: SETTINGS,
    projectContext: () => 'fixture-shop: backend/, frontend/. Checks: node --test.',
    retryDelaysMs: [0, 0],
  });
  brains.push(b);
  return b;
}

function spawnAgent(key: string) {
  return state.registerHarness(
    PROJECT,
    HarnessRegisterParams.parse({
      protocol_version: '1.0',
      harness_key: `fake:${key}`,
      vendor: 'generic',
      name: key,
      attach_mode: 'spawn',
      project_id: PROJECT,
      capabilities: { task_start: true },
      agent: { agent_key: key, role: 'developer' },
    }),
  );
}
type Reg = ReturnType<typeof spawnAgent>;

/** The harness takes everything waiting for it, as a FakeHarness would; the tasks it started. */
function accept(reg: Reg): string[] {
  const msgs = state.pollOutbox(PROJECT, reg.harness_id, 10);
  state.ackOutbox(
    PROJECT,
    reg.harness_id,
    msgs.map((m) => ({ message_id: m.message_id, accepted: true, session_ref: 'fake' })),
  );
  return msgs.filter((m) => m.method === 'task.start').map((m) => (m.params as { task_id: string }).task_id);
}

/** The agent claims completion and verification refuses the claim. */
function fail(reg: Reg, taskId: string): void {
  const t = state.q.task(PROJECT, taskId);
  state.submitResult(
    PROJECT,
    { harness_id: reg.harness_id, agent_id: reg.agent_id },
    AgentResultParams.parse({
      protocol_version: '1.0',
      idempotency_key: `done-${t.task_id}-${t.current_run_id}`,
      task_id: t.task_id,
      run_id: t.current_run_id,
      status: 'completed_claim',
      summary: `finished ${t.plan_key}`,
      changed_paths: [],
    }),
  );
  const { verification_id } = state.startVerification(PROJECT, human, t.task_id);
  state.recordVerificationCheck(PROJECT, human, verification_id, {
    name: 'tests',
    kind: 'test',
    status: 'FAILED',
    exit_code: 1,
    artifact_ref: null,
    summary: 'the note is missing under the total',
  });
  state.finishVerification(PROJECT, human, verification_id, false, '0/1 checks passed');
}

const oneTask = (
  goalId: string,
  task: { key: string; kind?: string; summary: string; write: string[] },
  trigger: string,
) => {
  const parsed = parsePlanDraft({
    objective: task.summary,
    summary: 'One agent does this as one task.',
    tasks: [
      {
        key: task.key,
        ...(task.kind ? { kind: task.kind } : {}),
        summary: task.summary,
        acceptance_criteria: ['what was asked is done'],
        scope: { write: task.write, read: ['**'] },
      },
    ],
  });
  if (!parsed.ok) throw new Error(parsed.errors.join('; '));
  const v = state.proposePlan(PROJECT, human, goalId, proposalFromDraft(parsed.value, { trigger }));
  state.approvePlan(PROJECT, human, v.plan_id, v.version);
  return state.q.goalTasks(PROJECT, goalId)[0] as TaskView;
};

/**
 * A request started directly, as the daemon's Ask and Do path writes it: the goal carries its mode,
 * and its one task is proposed and approved by the person in the same step. No model is involved.
 */
function direct(mode: 'ask' | 'do', request: string) {
  const goal = state.createGoal(PROJECT, human, { request, mode });
  const task =
    mode === 'ask'
      ? oneTask(
          goal.goal_id,
          { key: 'answer', kind: 'research', summary: request, write: [] },
          'a question, asked directly',
        )
      : oneTask(goal.goal_id, { key: 'do', summary: request, write: ['**'] }, 'one task, started directly');
  return { goalId: goal.goal_id, taskId: task.task_id };
}

const taskOf = (taskId: string) => state.q.task(PROJECT, taskId);
const agentKeyOf = (taskId: string) => {
  const id = taskOf(taskId).assigned_agent_id;
  return id ? state.q.findAgent(id)?.agent_key : null;
};
const pending = () => state.q.escalations(PROJECT, 'pending');
/** Every job of the goal that would call the model, whatever became of it. */
const modelJobs = (goalId: string) =>
  state.brainJobs(PROJECT, [...EVERY_STATUS]).filter((j) => j.goal_id === goalId && MODEL_JOBS.includes(j.kind));
const lastRework = (taskId: string) =>
  (state.store.readByRef(PROJECT, 'task', taskId, { types: ['task.rework'] }).at(-1) as
    | { actor: Actor; payload: { transition?: { reason?: string } } }
    | undefined) ?? null;

/** A revision that reworks one task by key, as a planner would answer. */
const reworkOf = (key: string): FakeResponse => ({
  purpose: 'replan',
  output: {
    summary: `Rework ${key}`,
    rationale: 'The check failed.',
    rework: [{ task_id: `\${task:${key}}`, note: `fix ${key}` }],
  },
});

describe('a request started directly, with a planner ready', () => {
  it.each(['do', 'ask'] as const)(
    'sends a failed %s back to its agent, asks a person at the second failure, and never calls the model',
    async (mode) => {
      const model = new FakePlannerModel([]);
      const b = brain(model);
      const dev = spawnAgent('dev-1');
      const { goalId, taskId } = direct(mode, 'Show a VAT note next to prices');
      expect(state.q.goal(PROJECT, goalId)).toMatchObject({ mode, status: 'ACTIVE' });

      await b.runOnce();
      expect(accept(dev)).toEqual([taskId]);
      fail(dev, taskId);
      const first = await b.runOnce();
      // The first failure goes back to the agent that did the work, with verification's own note.
      expect(first.steps.map((s) => s.action)).toContain('rework');
      expect(first.steps.map((s) => s.action)).not.toContain('replan');
      expect(lastRework(taskId)).toMatchObject({
        actor: { kind: 'master_brain' },
        payload: { transition: { reason: 'verification failed: 0/1 checks passed' } },
      });
      const job = state.brainJobs(PROJECT, ['done']).find((j) => j.kind === 'rework');
      expect(job).toMatchObject({
        goal_id: goalId,
        task_id: taskId,
        reason: expect.stringMatching(/started directly/),
      });
      expect(job?.reason).not.toMatch(/no planner/);
      expect(job?.result).toMatch(/^reworked /);
      if (taskOf(taskId).status === 'READY') await b.runOnce();
      expect(taskOf(taskId).status).toBe('ASSIGNED');
      expect(agentKeyOf(taskId)).toBe('dev-1');

      // The second failure reaches the limit: a person decides, as for any task.
      expect(accept(dev)).toEqual([taskId]);
      fail(dev, taskId);
      const second = await b.runOnce();
      expect(second.steps.map((s) => s.action)).not.toContain('replan');
      expect(second.steps.map((s) => s.action)).not.toContain('rework');
      const asked = pending();
      expect(asked).toMatchObject([{ kind: 'repeated_verification_failures', task_id: taskId, goal_id: goalId }]);

      // The person's answer is a decision on record: nothing is planned from it.
      state.answerEscalation(PROJECT, human, String(asked[0]?.escalation_id), 'leave it, I will look myself');
      const answered = await b.runOnce();
      expect(answered.steps.map((s) => s.action)).not.toContain('replan');
      expect(taskOf(taskId).status).toBe('FAILED');

      expect(model.requests).toEqual([]);
      expect(state.q.modelCalls(PROJECT, { goalId })).toEqual([]);
      expect(state.q.modelCalls(PROJECT)).toEqual([]);
      expect(modelJobs(goalId)).toEqual([]);
      // The one plan the person started is still the only one.
      expect(state.q.planVersions(state.q.goal(PROJECT, goalId).plan_id as string).map((v) => v.version)).toEqual([1]);
    },
  );

  it.each(['do', 'ask'] as const)('plans nothing when a person cancels the task of a %s', async (mode) => {
    const model = new FakePlannerModel([]);
    const b = brain(model);
    const dev = spawnAgent('dev-1');
    const running = direct(mode, 'Show a VAT note next to prices');
    await b.runOnce();
    expect(accept(dev)).toEqual([running.taskId]);
    // One is stopped while its agent works, the other before any agent took it.
    const waiting = direct(mode, 'Say where prices are rounded');
    state.cancelTask(PROJECT, human, running.taskId, 'not needed any more');
    state.cancelTask(PROJECT, human, waiting.taskId, 'asked by mistake');

    const pass = await b.runOnce();
    expect(pass.steps.map((s) => s.action)).not.toContain('replan');
    expect(pass.steps.map((s) => s.action)).not.toContain('escalate');
    for (const g of [running, waiting]) {
      expect(taskOf(g.taskId).status).toBe('CANCELLED');
      expect(modelJobs(g.goalId)).toEqual([]);
      expect(state.q.modelCalls(PROJECT, { goalId: g.goalId })).toEqual([]);
    }
    expect(pending()).toEqual([]);
    expect(model.requests).toEqual([]);
  });

  it('still revises the plan of a planned goal in the same project when its task fails', async () => {
    const model = new FakePlannerModel([reworkOf('vat-note')]);
    const b = brain(model);
    const dev = spawnAgent('dev-1');
    const done = direct('do', 'Round prices to two digits');
    await b.runOnce();
    expect(accept(dev)).toEqual([done.taskId]);
    fail(dev, done.taskId);
    await b.runOnce();
    if (taskOf(done.taskId).status === 'READY') await b.runOnce();
    accept(dev);
    state.cancelTask(PROJECT, human, done.taskId, 'enough');
    await b.runOnce();
    expect(model.requests).toEqual([]);

    // A goal a person planned (mode plan), with a plan they wrote themselves: its failure is the planner's to revise.
    const planned = state.createGoal(PROJECT, human, { request: 'Show a VAT note next to prices', plan: false });
    expect(planned.mode).toBe('plan');
    const task = oneTask(
      planned.goal_id,
      { key: 'vat-note', summary: 'Add the VAT note', write: ['frontend/**'] },
      'human',
    );
    await b.runOnce();
    expect(accept(dev)).toEqual([task.task_id]);
    fail(dev, task.task_id);
    const pass = await b.runOnce();
    expect(pass.steps.map((s) => s.action)).toContain('replan');
    expect(model.requests.map((r) => r.purpose)).toEqual(['replan']);
    expect(state.q.modelCalls(PROJECT, { goalId: planned.goal_id })).toMatchObject([
      { purpose: 'replan', status: 'ok' },
    ]);
    expect(state.q.planVersion(state.q.goal(PROJECT, planned.goal_id).plan_id as string, 2)).toMatchObject({
      status: 'PROPOSED',
      proposed_by: { kind: 'master_brain' },
    });
    // And the direct goal beside it stays without a call.
    expect(state.q.modelCalls(PROJECT, { goalId: done.goalId })).toEqual([]);
    expect(modelJobs(done.goalId)).toEqual([]);
  });

  it('ends a revision queued for a direct goal as skipped, and plans only when a person asks for it', async () => {
    const model = new FakePlannerModel([reworkOf('do')]);
    const b = brain(model);
    const dev = spawnAgent('dev-1');
    const { goalId, taskId } = direct('do', 'Show a VAT note next to prices');
    await b.runOnce();
    accept(dev);
    fail(dev, taskId);
    await b.runOnce();
    if (taskOf(taskId).status === 'READY') await b.runOnce();
    accept(dev);
    fail(dev, taskId);
    await b.runOnce();
    expect(taskOf(taskId).status).toBe('FAILED');

    // A revision nobody asked for, as a trigger of an older version (or a fault) would have queued.
    const [left] = state.enqueueBrainJobs(
      PROJECT,
      [
        {
          kind: 'replan',
          goal_id: goalId,
          task_id: null,
          reason: 'a human answered the Master Brain',
          payload: { force: false, escalation_id: null },
          dedupe_key: `replan:${goalId}:answer:left-over`,
          source_sequence: state.store.head(PROJECT),
        },
      ],
      state.q.brainCursor(PROJECT),
    );
    const pass = await b.runOnce();
    expect(pass.steps).toContainEqual(
      expect.objectContaining({ action: 'replan', result: expect.stringMatching(/^skipped: .*started directly/) }),
    );
    expect(state.brainJobs(PROJECT, ['done']).find((j) => j.job_id === left)).toMatchObject({
      result: expect.stringMatching(/^skipped: /),
    });
    expect(model.requests).toEqual([]);
    expect(state.q.modelCalls(PROJECT, { goalId })).toEqual([]);

    // The person asks for a plan themselves: that, and only that, calls the model.
    const result = await b.requestReplan(goalId, 'show the note under the total');
    expect(result).toMatch(/^proposed plan_\w+ v2 \(rework 1, drop 0, new 0\)/);
    expect(model.requests.map((r) => r.purpose)).toEqual(['replan']);
    expect(state.q.modelCalls(PROJECT, { goalId })).toMatchObject([{ purpose: 'replan', status: 'ok' }]);
    const planId = state.q.goal(PROJECT, goalId).plan_id as string;
    // What the planner proposed waits for the person, as every revision does.
    expect(state.q.planVersion(planId, 2)).toMatchObject({ status: 'PROPOSED', proposed_by: { kind: 'master_brain' } });
    expect(state.q.planVersion(planId, 1)?.status).toBe('ACTIVE');
  });
});
