/**
 * What a used-up quota does to a task (ONBOARDING.md, "When a worker reaches its quota"): the pair
 * shown before the task ran is frozen on its attempt; at the quota the same task moves to that
 * fallback once, in the same worktree; "wait" holds it until the reset; anything else asks its
 * person; every other project on this PC stops using the tool until its reset; and the test switch
 * goes the same way without touching the PC's record.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RoutingDecisionView, TaskStartParams, TaskView, UiSnapshot } from '@friday/protocol';
import { setWorkerPreference } from '@friday/sdk';
import { deterministicGit, FakeClock, type TestWorkspace, useTestWorkspace } from '@friday/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QUOTA_OPTIONS, simulateQuota } from '../../apps/daemon/src/recovery.js';
import { initTestProject, startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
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

const HUMAN = { kind: 'human' as const, id: 'tester' };
const HOUR = 3_600_000;

async function project() {
  const clock = new FakeClock(new Date().toISOString());
  // No coordinator here: what moves a task after a quota is the recovery alone.
  const td = await startTestDaemon(ws(), { git: true, clock, brain: false });
  const dir = ws().projectDir;
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  await deterministicGit(dir, { startEpoch: 1_767_225_700 }).commitAll('source');
  return { td, clock, dir };
}

async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)?.slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const caps = (models: string[]) => ({ task_start: true, task_cancel: true, model_control: 'set', models });
const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'];
const codex = (td: TestDaemon, agentKey = 'cx-1') =>
  FakeHarness.connect(td, {
    key: `codex:${agentKey}`,
    agentKey,
    vendor: 'codex',
    capabilities: caps(['openai/gpt-6.1-sol']),
  });
const claude = (td: TestDaemon, agentKey = 'cc-1') =>
  FakeHarness.connect(td, {
    key: `claude:${agentKey}`,
    agentKey,
    vendor: 'claude-code',
    capabilities: caps(CLAUDE_MODELS),
  });

const pid = (td: TestDaemon) => td.project.project_id;
const taskOf = (td: TestDaemon, id: string) => td.daemon.state.q.task(pid(td), id);
const decisions = (td: TestDaemon, id: string) => td.daemon.state.q.routingDecisions(pid(td), { task_id: id });
const moves = (td: TestDaemon, id: string) => td.daemon.state.quota.decisions(pid(td), id);
const starts = (fake: FakeHarness) => fake.received.filter((m) => m.method === 'task.start');
const poolsFile = (base: TestWorkspace = ws()) => path.join(base.stateDir, 'routing', 'quota-pools.json');
const questions = (td: TestDaemon, id: string) =>
  td.daemon.state.q
    .escalations(pid(td), undefined, { task_id: id })
    .filter((e) => e.kind === 'recovery_needed')
    .map((e) => ({
      id: String(e.escalation_id),
      status: String(e.status),
      question: String(e.question),
      options: JSON.parse(String(e.options_json ?? '[]')) as string[],
      details: JSON.parse(String(e.details_json ?? '{}')) as Record<string, unknown>,
    }));
const boardOf = async (td: TestDaemon, id: string) => {
  const s = await td.operator.get<UiSnapshot>(td.operator.projectPath('/ui/snapshot'));
  const t = s.tasks.find((x) => x.task_id === id);
  return { status: t?.status, code: t?.waits_for ?? null, why: t?.delegation_note ?? null };
};

async function newTask(td: TestDaemon, summary = 'Change one file'): Promise<string> {
  const t = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
    summary,
    kind: 'implementation',
    risk_level: 'low',
    scope: { write: ['src/**'], read: [] },
    ready: true,
  });
  return t.task_id;
}

async function started(td: TestDaemon, fake: FakeHarness, id: string, attempt: number): Promise<TaskStartParams> {
  const m = await fake.waitFor('task.start', 20_000, (x) => {
    const p = x.params as TaskStartParams;
    return p.task_id === id && p.attempt === attempt;
  });
  await until(
    () => taskOf(td, id),
    (t) => t.status === 'RUNNING',
    `${id} to run`,
  );
  return m.params as TaskStartParams;
}

/** A person gives the task to an agent, and its attempt runs. */
async function start(td: TestDaemon, fake: FakeHarness, id: string, agentKey: string): Promise<TaskStartParams> {
  await td.operator.post(td.operator.projectPath(`/tasks/${id}/assign`), { agent_key: agentKey });
  return started(td, fake, id, 1);
}

/** The tool says its quota is used up, as its adapter reports it. */
async function quota(td: TestDaemon, fake: FakeHarness, at: TaskStartParams, retryAfterS = 3600, tool = 'Codex') {
  await fake.client.reportError({
    task_id: at.task_id,
    run_id: at.run_id,
    message: `${tool} stopped: You've hit your usage limit. Try again in 1 hour.`,
    fatal: true,
    failure: { kind: 'quota', retry_after_s: retryAfterS },
  });
  await until(
    () => taskOf(td, at.task_id),
    (t) => t.waiting_reason === 'agent_error',
    'the quota stop',
  );
}

/** A task that started on Codex, met its quota and moved to Claude Code. */
async function moved() {
  const { td, clock, dir } = await project();
  const cx = await codex(td);
  const cc = await claude(td);
  const id = await newTask(td);
  const first = await start(td, cx, id, 'cx-1');
  // Work the first attempt left in its worktree, not committed.
  mkdirSync(path.join(first.working_directory, 'src'), { recursive: true });
  writeFileSync(path.join(first.working_directory, 'src', 'half.ts'), 'export const half = true;\n');
  await quota(td, cx, first);
  const swept = await td.daemon.recovery.sweep();
  const second = await started(td, cc, id, 2);
  return { td, clock, dir, cx, cc, id, first, second, swept };
}

describe('the pair frozen on a run', () => {
  it('keeps the route, or the wait, that was shown before the task ran', async () => {
    const { td } = await project();
    const cx = await codex(td);
    const cc = await claude(td);
    const P = (p: string) => td.operator.projectPath(p);
    const id = await newTask(td);
    // Before execution: the dry run shows the pair, primary and fallback on another quota.
    const dry = (await td.operator.get<{ dry_run: RoutingDecisionView }>(P(`/routing/explain/${id}`))).dry_run;
    expect(dry.selected_harness).not.toBeNull();
    expect(dry.quota_fallback).toMatchObject({ kind: 'route' });
    const shown = dry.quota_fallback as { kind: 'route'; connection: string };
    expect(shown.connection).not.toBe(dry.selected_harness);

    // A person gives it to Codex: the fallback shown still stands for it.
    await start(td, cx, id, 'cx-1');
    const [first] = decisions(td, id);
    expect(first?.quota_fallback).toMatchObject({ kind: 'route', connection: 'claude-code' });
    expect(CLAUDE_MODELS).toContain((first?.quota_fallback as { model?: string } | undefined)?.model);

    // "Wait for primary" for this type of task: the next run keeps a wait.
    setWorkerPreference(
      String(dry.role),
      { model: null, effort: null, fallback: { mode: 'wait' } },
      { FRIDAY_STATE_DIR: ws().stateDir },
    );
    const other = await newTask(td, 'Change another file');
    await td.operator.post(P(`/tasks/${other}/assign`), { agent_key: 'cc-1' });
    await started(td, cc, other, 1);
    expect(decisions(td, other)[0]?.quota_fallback).toEqual({ kind: 'wait' });
    const again = (await td.operator.get<{ dry_run: RoutingDecisionView }>(P(`/routing/explain/${other}`))).dry_run;
    expect(again.quota_fallback).toEqual({ kind: 'wait' });
  }, 120_000);

  it('says there is no fallback when one tool is all there is', async () => {
    const { td } = await project();
    const cx = await codex(td);
    const id = await newTask(td);
    await start(td, cx, id, 'cx-1');
    const frozen = decisions(td, id)[0]?.quota_fallback;
    expect(frozen).toMatchObject({ kind: 'none' });
    expect((frozen as { reason: string }).reason).toBe('Only Codex can run this type of task now.');
  }, 120_000);
});

describe('a quota in the middle of a task', () => {
  it('moves the same task to the previewed fallback once, in the same worktree', async () => {
    const { td, clock, cx, id, first, second, swept } = await moved();
    expect(swept).toEqual([`${id}: quota transfer cc-1`]);
    // The same task, its next attempt, in the folder the first one worked in, with its work there.
    expect(second).toMatchObject({ task_id: id, attempt: 2, working_directory: first.working_directory });
    expect(readFileSync(path.join(second.working_directory, 'src', 'half.ts'), 'utf8')).toContain('half = true');
    const runs = td.daemon.state.q.runs(id);
    expect(runs.map((r) => r.attempt)).toEqual([1, 2]);
    expect(runs[1]?.branch_ref).toBe(runs[0]?.branch_ref);
    // The stopped attempt is over before the next one starts: one writer.
    expect(runs[0]).toMatchObject({ status: 'ENDED', outcome: 'failed' });

    const [next, before] = decisions(td, id);
    const pair = before?.quota_fallback as { kind: 'route'; model: string; connection: string };
    expect(pair).toMatchObject({ kind: 'route', connection: 'claude-code' });
    expect(next?.model).toBe(pair.model);
    expect(td.daemon.state.q.findHarness(String(next?.harness_id))?.vendor).toBe('claude-code');
    expect(next?.failover_from).toMatchObject({ kind: 'quota', host: 'codex', run_id: first.run_id });
    expect(next?.failover_from?.simulated).toBeUndefined();
    expect(next?.reason_codes).toContain('quota.fallback');
    // It moved once: its next quota is its person's to decide.
    expect(next?.quota_fallback).toMatchObject({ kind: 'none' });
    expect(moves(td, id)).toEqual([
      expect.objectContaining({ action: 'route', by: 'pair', host: 'codex', run_id: first.run_id, simulated: false }),
    ]);
    expect(moves(td, id)[0]?.to).toMatchObject({ connection: 'claude-code', model: pair.model });

    // Once: nothing more happens at the next looks.
    expect(await td.daemon.recovery.sweep()).toEqual([]);
    expect(td.daemon.state.q.runs(id)).toHaveLength(2);
    expect(questions(td, id)).toEqual([]);

    // Codex is out for the whole project, and for the PC until its reset.
    expect(td.daemon.state.readiness.assess(pid(td), 'codex', null).dispatchable).toBe(false);
    const pools = JSON.parse(readFileSync(poolsFile(), 'utf8')) as { pools: Record<string, { until: string }> };
    expect(Object.keys(pools.pools)).toEqual(['codex']);
    expect(Date.parse(String(pools.pools.codex?.until))).toBe(clock.nowMs() + HOUR);
    await cx.close();
  }, 120_000);

  it('asks at a quota on the fallback, and never takes a third route by itself', async () => {
    const { td, cc, id, first, second } = await moved();
    // A third tool that could take it is connected and free.
    const third = await FakeHarness.connect(td, { agentKey: 'gen-1' });
    await quota(td, cc, second, 7200, 'Claude Code');
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota question`]);
    expect(taskOf(td, id)).toMatchObject({ status: 'WAITING', waiting_reason: 'agent_error' });
    expect(td.daemon.state.q.runs(id)).toHaveLength(2);
    expect(starts(third)).toEqual([]);
    const asked = questions(td, id);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ status: 'pending', options: ['Choose another worker', 'Wait'] });
    expect(asked[0]?.details).toMatchObject({
      reason: 'quota_exhausted',
      host: 'claude-code',
      run_id: second.run_id,
      simulated: false,
      options: [...QUOTA_OPTIONS],
    });
    expect(asked[0]?.question).toContain('The work so far is kept.');
    // Progress is kept as it was.
    expect(existsSync(path.join(first.working_directory, 'src', 'half.ts'))).toBe(true);
    // One question, however often Friday looks.
    expect(await td.daemon.recovery.sweep()).toEqual([]);
    expect(questions(td, id)).toHaveLength(1);
    expect(td.daemon.state.q.runs(id)).toHaveLength(2);
  }, 120_000);

  it('completes a transfer once when the daemon restarts in the middle of it', async () => {
    const { td, clock } = await project();
    const cx = await codex(td);
    const cc = await claude(td);
    // The fallback's worker is busy with other work when the quota comes.
    const busy = await newTask(td, 'Other work');
    await start(td, cc, busy, 'cc-1');
    const id = await newTask(td);
    const first = await start(td, cx, id, 'cx-1');
    await quota(td, cx, first);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota kept cc-1`]);
    expect(taskOf(td, id)).toMatchObject({ status: 'READY', reserved_for_agent_key: 'cc-1' });
    // Kept for that connection: no other agent may start it, whoever asks.
    const other = await FakeHarness.connect(td, { agentKey: 'gen-1' });
    expect(td.daemon.routing.fitFor(taskOf(td, id), other.agentId)?.blocked).toContain('kept for Claude Code');
    expect(td.daemon.routing.explain(id).selected_harness).toBe('claude-code');
    expect(questions(td, id)).toEqual([]);

    // Friday stops here and starts again.
    await Promise.all([cx.stopLoop(), cc.stopLoop(), other.stopLoop()]);
    await td.daemon.close('restart');
    const again = await startTestDaemon(ws(), { initialized: true, clock, brain: false });
    const cc2 = await claude(again);
    const gen2 = await FakeHarness.connect(again, { agentKey: 'gen-2' });
    // Its worker is free now: the other work is stopped.
    await again.operator.post(again.operator.projectPath(`/tasks/${busy}/cancel`), { reason: 'not needed' });
    await until(
      () => again.daemon.state.q.agentByKey(pid(again), 'cc-1'),
      (a) => a?.status === 'AVAILABLE' && !a.current_task_id,
      'cc-1 to be free',
    );
    expect(again.daemon.routing.fitFor(taskOf(again, id), gen2.agentId)?.blocked).toContain('kept for Claude Code');
    const done = await until(
      () => again.daemon.recovery.sweep(),
      (r) => r.length > 0,
      'the transfer to complete',
    );
    expect(done).toEqual([`${id}: quota transfer cc-1`]);
    const second = await started(again, cc2, id, 2);
    expect(second.working_directory).toBe(first.working_directory);
    expect(decisions(again, id)[0]?.failover_from).toMatchObject({ kind: 'quota', host: 'codex' });
    // Once: one decision, two attempts, nothing more at the next looks.
    expect(await again.daemon.recovery.sweep()).toEqual([]);
    expect(moves(again, id)).toHaveLength(1);
    expect(again.daemon.state.q.runs(id).filter((r) => r.status !== 'DECLINED')).toHaveLength(2);
    expect(starts(gen2)).toEqual([]);
  }, 180_000);

  it('holds a task whose person chose to wait, and resumes it on its own tool after the reset', async () => {
    const { td, clock } = await project();
    const cx = await codex(td);
    const cc = await claude(td);
    const id = await newTask(td);
    const role = String(td.daemon.routing.explain(id).role);
    setWorkerPreference(
      role,
      { model: null, effort: null, fallback: { mode: 'wait' } },
      { FRIDAY_STATE_DIR: ws().stateDir },
    );
    const first = await start(td, cx, id, 'cx-1');
    expect(decisions(td, id)[0]?.quota_fallback).toEqual({ kind: 'wait' });
    await quota(td, cx, first);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota wait`]);
    expect(taskOf(td, id)).toMatchObject({ status: 'WAITING', waiting_reason: 'agent_error' });
    const board = await boardOf(td, id);
    expect(board.code).toBe('quota_wait');
    expect(board.why).toMatch(/^Waiting for Codex\. Its usage limit resets at /);
    expect(board.why).toMatch(/\d{1,2}:\d{2} [ap]m\.$/);

    // Half way to the reset nothing moves, and the free fallback is not used.
    clock.advance(HOUR / 2);
    expect(await td.daemon.recovery.sweep()).toEqual([]);
    expect(taskOf(td, id).status).toBe('WAITING');
    expect(starts(cc)).toEqual([]);

    // After the reset it starts again by itself, on Codex, where it was.
    clock.advance(HOUR / 2 + 1000);
    await Promise.all([cx.client.heartbeat(), cc.client.heartbeat()]);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota resume cx-1`]);
    const second = await started(td, cx, id, 2);
    expect(second.working_directory).toBe(first.working_directory);
    expect(decisions(td, id)[0]?.failover_from).toMatchObject({ kind: 'quota', host: 'codex' });
    expect(td.daemon.state.quota.transferred(pid(td), id)).toBe(false);
    expect(questions(td, id)).toEqual([]);
    expect(starts(cc)).toEqual([]);
  }, 180_000);

  it('asks with two options when the fallback is no longer available, and acts on the answer', async () => {
    const { td } = await project();
    const cx = await codex(td);
    const cc = await claude(td);
    const id = await newTask(td);
    const first = await start(td, cx, id, 'cx-1');
    expect(decisions(td, id)[0]?.quota_fallback).toMatchObject({ kind: 'route', connection: 'claude-code' });
    mkdirSync(path.join(first.working_directory, 'src'), { recursive: true });
    writeFileSync(path.join(first.working_directory, 'src', 'half.ts'), 'export const half = true;\n');
    // The fallback that was shown is lost before the quota comes: Claude Code is signed out.
    const P = (p: string) => td.operator.projectPath(p);
    await td.operator.post(P('/readiness/evidence'), {
      host: 'claude-code',
      source: 'test',
      stages: [{ stage: 'authenticated', status: 'failed', detail: 'run "claude login"' }],
    });
    expect(td.daemon.state.readiness.assess(pid(td), 'claude-code', null).dispatchable).toBe(false);
    await quota(td, cx, first);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota question`]);
    const [asked] = questions(td, id);
    expect(asked).toMatchObject({ status: 'pending', options: ['Choose another worker', 'Wait'] });
    expect(asked?.details).toMatchObject({ reason: 'quota_exhausted', host: 'codex', run_id: first.run_id });
    expect(asked?.details.fallback).toMatchObject({ kind: 'route', connection: 'claude-code' });
    expect(taskOf(td, id)).toMatchObject({ status: 'WAITING', waiting_reason: 'agent_error' });
    expect(td.daemon.state.q.runs(id)).toHaveLength(1);
    expect(existsSync(path.join(first.working_directory, 'src', 'half.ts'))).toBe(true);
    expect(await td.daemon.recovery.sweep()).toEqual([]);

    expect(starts(cc)).toEqual([]);

    // "Choose another worker", once Claude Code is signed in again: the task goes there.
    await td.operator.post(P('/readiness/clear'), { host: 'claude-code', model: null });
    td.daemon.state.answerEscalation(pid(td), HUMAN, String(asked?.id), 'choose_worker:claude-code');
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota transfer cc-1`]);
    const second = await started(td, cc, id, 2);
    expect(second.working_directory).toBe(first.working_directory);
    expect(moves(td, id).map((m) => `${m.action}:${m.by}`)).toEqual(['ask:pair', 'route:person']);
    expect(questions(td, id)).toHaveLength(1);
  }, 120_000);

  it('waits when the person answers "Wait"', async () => {
    const { td } = await project();
    const cx = await codex(td);
    const id = await newTask(td);
    const first = await start(td, cx, id, 'cx-1');
    await quota(td, cx, first);
    // One tool is all there is: no fallback was shown, so the person is asked.
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota question`]);
    const [asked] = questions(td, id);
    expect(asked?.details.fallback).toMatchObject({ kind: 'none' });
    td.daemon.state.answerEscalation(pid(td), HUMAN, String(asked?.id), 'Wait');
    expect(await td.daemon.recovery.sweep()).toEqual([]);
    expect(moves(td, id).map((m) => `${m.action}:${m.by}`)).toEqual(['ask:pair', 'wait:person']);
    expect(taskOf(td, id)).toMatchObject({ status: 'WAITING', waiting_reason: 'agent_error' });
    expect((await boardOf(td, id)).code).toBe('quota_wait');
    expect(questions(td, id)).toHaveLength(1);
  }, 120_000);

  it('does not transfer at a brief rate limit', async () => {
    const { td } = await project();
    const cx = await codex(td);
    const cc = await claude(td);
    const id = await newTask(td);
    const first = await start(td, cx, id, 'cx-1');
    await cx.client.reportError({
      task_id: id,
      run_id: first.run_id,
      message: 'Codex stopped: HTTP 429 Too Many Requests',
      fatal: true,
      failure: { kind: 'rate_limit', retry_after_s: 1800 },
    });
    await until(
      () => taskOf(td, id),
      (t) => t.waiting_reason === 'agent_error',
      'the rate limit',
    );
    // Today's behaviour: the attempt is released for whoever routing names next.
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: reassign`]);
    expect(taskOf(td, id)).toMatchObject({ status: 'READY', reserved_for_agent_key: null });
    expect(moves(td, id)).toEqual([]);
    expect(starts(cc)).toEqual([]);
    expect(existsSync(poolsFile())).toBe(false);
  }, 120_000);
});

describe('a task held after a quota (review of 2026-12-05)', () => {
  const SYSTEM = { kind: 'system' as const, id: 'friday' };
  const P = (td: TestDaemon, p: string) => td.operator.projectPath(p);
  const mine = (swept: string[], id: string) => swept.filter((x) => x.startsWith(`${id}:`));
  /** What the recovery asks of whoever starts workers, from now on (nothing is started here). */
  const workersAsked = (td: TestDaemon) => {
    const asked: Parameters<TestDaemon['daemon']['workers']['ensureWorker']>[0][] = [];
    td.daemon.workers.register(async (input) => {
      asked.push(input);
      return { started: false, agent_key: null, blocked: null };
    });
    return asked;
  };

  /** A task that met Codex's quota and is kept for Claude Code's worker, which is busy with other work. */
  async function kept() {
    const { td, clock } = await project();
    const cx = await codex(td);
    const cc = await claude(td);
    const busy = await newTask(td, 'Other work');
    const other = await start(td, cc, busy, 'cc-1');
    const id = await newTask(td);
    const first = await start(td, cx, id, 'cx-1');
    await quota(td, cx, first);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota kept cc-1`]);
    return { td, clock, cx, cc, id, first, busy, other };
  }

  it('asks when the fallback itself goes out before the task starts there, instead of holding it for good', async () => {
    const { td, clock, cx, cc, id, other } = await kept();
    const gen = await FakeHarness.connect(td, { agentKey: 'gen-1' });
    // The fallback reaches its own quota, on its other task, before this one started there.
    await quota(td, cc, other, 7200, 'Claude Code');
    expect(mine(await td.daemon.recovery.sweep(), id)).toEqual([`${id}: quota question`]);
    const asked = questions(td, id);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ status: 'pending', options: ['Choose another worker', 'Wait'] });
    expect(asked[0]?.question).toContain(
      'Claude Code was to continue this task. Claude Code reached its usage limit too',
    );
    expect(asked[0]?.details).toMatchObject({ reason: 'quota_exhausted', host: 'codex' });
    // One question, and nobody takes the task by itself while it is open.
    expect(mine(await td.daemon.recovery.sweep(), id)).toEqual([]);
    expect(questions(td, id)).toHaveLength(1);
    expect(td.daemon.routing.fitFor(taskOf(td, id), gen.agentId)?.blocked).toContain('It needs your answer');
    expect(td.daemon.state.q.runs(id).filter((r) => r.status !== 'DECLINED')).toHaveLength(1);
    expect(starts(gen).filter((m) => (m.params as TaskStartParams).task_id === id)).toEqual([]);

    // "Wait": it is kept for its own tool, and goes on there once that tool is back.
    td.daemon.state.answerEscalation(pid(td), HUMAN, String(asked[0]?.id), 'Wait');
    expect(mine(await td.daemon.recovery.sweep(), id)).toEqual([]);
    expect(td.daemon.routing.fitFor(taskOf(td, id), gen.agentId)?.blocked).toContain('kept for Codex');
    clock.advance(HOUR + 1000);
    await Promise.all([cx.client.heartbeat(), cc.client.heartbeat(), gen.client.heartbeat()]);
    expect(mine(await td.daemon.recovery.sweep(), id)).toEqual([`${id}: quota resume cx-1`]);
    await started(td, cx, id, 2);
  }, 180_000);

  it('asks once when the fallback worker does not start the task, and does not give it again each second', async () => {
    const { td } = await project();
    const cx = await codex(td);
    // A Claude Code worker that turns the task down when it is given it.
    const cc = await FakeHarness.connect(td, {
      key: 'claude:cc-1',
      agentKey: 'cc-1',
      vendor: 'claude-code',
      capabilities: caps(CLAUDE_MODELS),
      onMessage: async (m) =>
        m.method === 'task.start' ? { accepted: false, reason: 'cannot start now' } : { accepted: true },
    });
    const id = await newTask(td);
    const first = await start(td, cx, id, 'cx-1');
    await quota(td, cx, first);
    const wanted = workersAsked(td);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota transfer cc-1`]);
    // Friday's own pick of a route carries no leave to start a tool that is charged per use.
    expect(wanted).toEqual([{ taskId: id, harness: 'claude-code' }]);
    await until(
      () => td.daemon.state.q.runs(id),
      (runs) => runs.some((r) => r.status === 'DECLINED'),
      'the fallback worker to decline',
    );
    expect(taskOf(td, id).status).toBe('READY');
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota question`]);
    expect(questions(td, id)[0]?.question).toContain('Claude Code was assigned this task and didn’t start it.');
    expect(await td.daemon.recovery.sweep()).toEqual([]);
    expect(questions(td, id)).toHaveLength(1);
    expect(starts(cc).filter((m) => (m.params as TaskStartParams).task_id === id)).toHaveLength(1);
  }, 120_000);

  it('leaves a task alone that its person gave to an agent of their own', async () => {
    const { td, cc, id, busy } = await kept();
    const gen = await FakeHarness.connect(td, { agentKey: 'gen-1' });
    const third = await newTask(td, 'More work');
    await start(td, gen, third, 'gen-1');
    // The person gives the kept task to their own agent, which is busy: it is kept for that one.
    await td.operator.post(P(td, `/tasks/${id}/assign`), { agent_key: 'gen-1' });
    expect(taskOf(td, id)).toMatchObject({ status: 'READY', reserved_for_agent_key: 'gen-1', reserved_by: 'human' });
    expect(await td.daemon.recovery.sweep()).toEqual([]);
    expect(taskOf(td, id)).toMatchObject({ reserved_for_agent_key: 'gen-1', reserved_by: 'human' });
    // The fallback worker is free: the task is still its person's agent's, not taken back.
    await td.operator.post(P(td, `/tasks/${busy}/cancel`), { reason: 'not needed' });
    await until(
      () => td.daemon.state.q.agentByKey(pid(td), 'cc-1'),
      (a) => a?.status === 'AVAILABLE' && !a.current_task_id,
      'cc-1 to be free',
    );
    expect(await td.daemon.recovery.sweep()).toEqual([]);
    expect(taskOf(td, id)).toMatchObject({ status: 'READY', reserved_for_agent_key: 'gen-1', reserved_by: 'human' });
    expect(starts(cc).filter((m) => (m.params as TaskStartParams).task_id === id)).toEqual([]);
    expect((await boardOf(td, id)).why).not.toContain('is continuing this task');
    // It runs where its person put it.
    await td.operator.post(P(td, `/tasks/${third}/cancel`), { reason: 'not needed' });
    await until(
      () => td.daemon.state.q.agentByKey(pid(td), 'gen-1'),
      (a) => a?.status === 'AVAILABLE' && !a.current_task_id,
      'gen-1 to be free',
    );
    await td.operator.post(P(td, `/tasks/${id}/assign`), { agent_key: 'gen-1' });
    await started(td, gen, id, 2);
    expect(await td.daemon.recovery.sweep()).toEqual([]);
  }, 180_000);

  it('asks at a quota on the worker its person chose, and moves the task no further by itself', async () => {
    const { td, clock } = await project();
    const cx = await codex(td);
    const cc = await claude(td);
    const id = await newTask(td);
    const first = await start(td, cx, id, 'cx-1');
    // No fallback at the quota: Claude Code is signed out, so the person is asked.
    await td.operator.post(P(td, '/readiness/evidence'), {
      host: 'claude-code',
      source: 'test',
      stages: [{ stage: 'authenticated', status: 'failed', detail: 'run "claude login"' }],
    });
    await quota(td, cx, first);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota question`]);
    // Codex is back by the time the person answers, and Claude Code is signed in again.
    clock.advance(HOUR + 1000);
    await Promise.all([cx.client.heartbeat(), cc.client.heartbeat()]);
    await td.operator.post(P(td, '/readiness/clear'), { host: 'claude-code', model: null });
    td.daemon.state.answerEscalation(pid(td), HUMAN, String(questions(td, id)[0]?.id), 'choose_worker:claude-code');
    const wanted = workersAsked(td);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota transfer cc-1`]);
    // The person's own choice of a worker is passed on: a tool charged per use may be started for it.
    expect(wanted).toEqual([{ taskId: id, harness: 'claude-code', spendApproved: true }]);
    const second = await started(td, cc, id, 2);
    // The worker the person chose is the task's one move: its attempt keeps no further fallback.
    expect(td.daemon.state.quota.transferred(pid(td), id)).toBe(true);
    expect(decisions(td, id)[0]?.quota_fallback).toMatchObject({ kind: 'none' });
    await quota(td, cc, second, 7200, 'Claude Code');
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota question`]);
    expect(td.daemon.state.q.runs(id).filter((r) => r.status !== 'DECLINED')).toHaveLength(2);
    expect(starts(cx).filter((m) => (m.params as TaskStartParams).task_id === id)).toHaveLength(1);
    expect(questions(td, id).map((q) => q.status)).toEqual(['answered', 'pending']);
  }, 180_000);

  it('leaves a waiting task free once its person takes it back with "reassign"', async () => {
    const { td } = await project();
    const cx = await codex(td);
    const cc = await claude(td);
    const id = await newTask(td);
    const role = String(td.daemon.routing.explain(id).role);
    setWorkerPreference(
      role,
      { model: null, effort: null, fallback: { mode: 'wait' } },
      { FRIDAY_STATE_DIR: ws().stateDir },
    );
    const first = await start(td, cx, id, 'cx-1');
    await quota(td, cx, first);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota wait`]);
    // The person does not want to wait after all, and frees the task from the recovery dialog.
    await td.operator.post(P(td, `/tasks/${id}/recover`), { action: 'reassign' });
    expect(taskOf(td, id)).toMatchObject({ status: 'READY', reserved_for_agent_key: null });
    expect(await td.daemon.recovery.sweep()).toEqual([]);
    // Not locked to the tool that is out again: no new decision, and the free worker may take it.
    expect(moves(td, id).map((m) => `${m.action}:${m.by}`)).toEqual(['wait:person']);
    expect(td.daemon.state.quota.decisionOf(pid(td), id)).toBeNull();
    expect(td.daemon.routing.fitFor(taskOf(td, id), cc.agentId)?.blocked).toBeUndefined();
    expect((await boardOf(td, id)).code).not.toBe('quota_wait');
    await td.operator.post(P(td, `/tasks/${id}/assign`), { agent_key: 'cc-1' });
    await started(td, cc, id, 2);
  }, 120_000);

  it('resumes a waiting task when its person says the tool is back ("Try again now")', async () => {
    const { td, clock } = await project();
    const cx = await codex(td);
    const id = await newTask(td);
    const role = String(td.daemon.routing.explain(id).role);
    setWorkerPreference(
      role,
      { model: null, effort: null, fallback: { mode: 'wait' } },
      { FRIDAY_STATE_DIR: ws().stateDir },
    );
    const first = await start(td, cx, id, 'cx-1');
    await quota(td, cx, first);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota wait`]);
    clock.advance(HOUR / 4);
    await cx.client.heartbeat();
    expect(await td.daemon.recovery.sweep()).toEqual([]);
    // Long before the reset the host named, the person lifts the stop on Codex.
    await td.operator.post(P(td, '/readiness/clear'), { host: 'codex', model: null });
    expect(td.daemon.state.readiness.assess(pid(td), 'codex', null).dispatchable).toBe(true);
    expect(td.daemon.routing.quotaPools()).toEqual({});
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota resume cx-1`]);
    const second = await started(td, cx, id, 2);
    expect(second.working_directory).toBe(first.working_directory);
  }, 120_000);

  it('asks after the task went back to its tool as often as recovery retries, instead of trying for ever', async () => {
    const { td, clock } = await project();
    const cx = await codex(td);
    const id = await newTask(td);
    const role = String(td.daemon.routing.explain(id).role);
    setWorkerPreference(
      role,
      { model: null, effort: null, fallback: { mode: 'wait' } },
      { FRIDAY_STATE_DIR: ws().stateDir },
    );
    const most = td.project.config.recovery.max_retries;
    expect(most).toBeGreaterThan(0);
    let at = await start(td, cx, id, 'cx-1');
    for (let round = 1; round <= most; round += 1) {
      await quota(td, cx, at);
      expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota wait`]);
      clock.advance(HOUR + 1000);
      await cx.client.heartbeat();
      expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota resume cx-1`]);
      at = await started(td, cx, id, round + 1);
    }
    // The quota is out again: no further attempt by itself.
    await quota(td, cx, at);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota question`]);
    expect(questions(td, id)[0]?.question).toContain(`went back to Codex ${most} times`);
    clock.advance(HOUR + 1000);
    await cx.client.heartbeat();
    expect(await td.daemon.recovery.sweep()).toEqual([]);
    expect(td.daemon.state.q.runs(id).filter((r) => r.status !== 'DECLINED')).toHaveLength(most + 1);
    // "Wait" is the person's own word: it goes back once more.
    td.daemon.state.answerEscalation(pid(td), HUMAN, String(questions(td, id)[0]?.id), 'Wait');
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota resume cx-1`]);
    await started(td, cx, id, most + 2);
  }, 240_000);

  it('reads the newest decision of a task however many came before it', async () => {
    const { td } = await project();
    const cx = await codex(td);
    const id = await newTask(td);
    const first = await start(td, cx, id, 'cx-1');
    await quota(td, cx, first);
    expect(await td.daemon.recovery.sweep()).toEqual([`${id}: quota question`]);
    const base = { task_id: id, run_id: first.run_id, host: 'codex', simulated: false, to: null };
    const until1 = String(moves(td, id)[0]?.until);
    for (let i = 0; i < 520; i += 1) {
      td.daemon.state.quota.record(pid(td), SYSTEM, {
        ...base,
        until: until1,
        action: 'wait',
        by: 'person',
        reason: `round ${i}`,
      });
    }
    td.daemon.state.quota.record(pid(td), SYSTEM, {
      ...base,
      until: until1,
      action: 'route',
      to: { connection: 'claude-code', model: null, effort: null },
      by: 'person',
      reason: 'the newest',
    });
    expect(moves(td, id)).toHaveLength(522);
    expect(td.daemon.state.quota.decisionOf(pid(td), id)).toMatchObject({ action: 'route', reason: 'the newest' });
    expect(td.daemon.state.quota.transferOf(pid(td), id)?.to.connection).toBe('claude-code');
    expect(td.daemon.state.quota.transferred(pid(td), id)).toBe(true);
  }, 120_000);
});

describe('the quota pools of this PC', () => {
  it('stop a second project from choosing the tool until its reset', async () => {
    const base = ws();
    const { td: one, clock } = await project();
    const cx = await codex(one);
    const id = await newTask(one);
    const first = await start(one, cx, id, 'cx-1');
    await quota(one, cx, first);
    expect(existsSync(poolsFile(base))).toBe(true);

    // Another project folder, under the one state folder of this computer.
    const dir = path.join(base.root, 'p2');
    const other: TestWorkspace = {
      ...base,
      projectDir: dir,
      fridayDir: path.join(dir, '.friday'),
      dbPath: path.join(dir, '.friday', 'project.db'),
    };
    mkdirSync(other.fridayDir, { recursive: true });
    initTestProject(other, { projectId: `proj_${'0'.repeat(24)}t2` });
    const two = await startTestDaemon(other, { initialized: true, clock, brain: false });
    expect(path.dirname(two.daemon.privateDir)).toBe(path.dirname(one.daemon.privateDir));
    const cx2 = await codex(two, 'cx-2');
    await claude(two, 'cc-2');
    const t = await two.operator.post<TaskView>(two.operator.projectPath('/tasks'), {
      summary: 'Read one file',
      kind: 'implementation',
      risk_level: 'low',
    });
    // Nothing failed in this project, and Codex is connected and seen ready here.
    expect(two.daemon.state.readiness.assess(pid(two), 'codex', null).dispatchable).toBe(true);
    const dry = two.daemon.routing.explain(t.task_id);
    expect(dry).toMatchObject({ blocked: false, selected_harness: 'claude-code' });
    expect(dry.excluded.some((x) => x.reason.includes('quota.exhausted'))).toBe(true);
    const fit = two.daemon.routing.fitFor(two.daemon.state.q.task(pid(two), t.task_id), cx2.agentId);
    expect(fit?.blocked).toMatch(/^Codex reached its usage limit on this computer, and is back at /);

    // After the reset the entry counts for nothing, and Codex takes work there again.
    clock.advance(HOUR + 1000);
    await cx2.client.heartbeat();
    expect(two.daemon.routing.quotaPools()).toEqual({});
    expect(
      two.daemon.routing.fitFor(two.daemon.state.q.task(pid(two), t.task_id), cx2.agentId)?.blocked,
    ).toBeUndefined();
  }, 180_000);
  it('show the tool as out in a project that never saw it fail, and are lifted from there too', async () => {
    const base = ws();
    const { td: one, clock } = await project();
    const cx = await codex(one);
    const id = await newTask(one);
    const first = await start(one, cx, id, 'cx-1');
    await quota(one, cx, first);
    const dir = path.join(base.root, 'p2');
    const other: TestWorkspace = {
      ...base,
      projectDir: dir,
      fridayDir: path.join(dir, '.friday'),
      dbPath: path.join(dir, '.friday', 'project.db'),
    };
    mkdirSync(other.fridayDir, { recursive: true });
    initTestProject(other, { projectId: `proj_${'0'.repeat(24)}t3` });
    const two = await startTestDaemon(other, { initialized: true, clock, brain: false });
    const cx2 = await codex(two, 'cx-2');
    const t = await two.operator.post<TaskView>(two.operator.projectPath('/tasks'), {
      summary: 'Read one file',
      kind: 'implementation',
      risk_level: 'low',
    });
    const until2 = new Date(clock.nowMs() + HOUR).toISOString();
    const blockedThere = () =>
      two.daemon.routing.fitFor(two.daemon.state.q.task(pid(two), t.task_id), cx2.agentId)?.blocked;
    expect(blockedThere()).toMatch(/^Codex reached its usage limit on this computer/);

    // The second project has no failed record of its own, and still says Codex is out, with its time.
    expect(two.daemon.state.q.readinessEvidence(pid(two), { host: 'codex' }).some((e) => e.status === 'failed')).toBe(
      false,
    );
    const report = two.daemon.routing.readinessReport().hosts.find((h) => h.host === 'codex');
    expect(report?.assessments[0]).toMatchObject({
      dispatchable: false,
      blocking: { stage: 'benched', status: 'failed' },
      bench_until: until2,
    });
    expect(report?.assessments[0]?.reason).toMatch(/^Codex reached its usage limit on this computer, and is back at /);
    const board = await two.operator.get<UiSnapshot>(two.operator.projectPath('/ui/snapshot'));
    expect(board.host_blocks).toEqual([
      expect.objectContaining({ host: 'codex', model: null, kind: 'benched', until: until2 }),
    ]);
    expect(board.host_blocks?.[0]?.detail).toMatch(/^quota: /);

    // "Try again now" there lifts it for the PC, though nothing of this project's own was cleared.
    const cleared = await two.operator.post<{ ended: unknown[]; pc_quota_lifted: boolean }>(
      two.operator.projectPath('/readiness/clear'),
      { host: 'codex', model: null },
    );
    expect(cleared).toMatchObject({ ended: [], pc_quota_lifted: true });
    expect(two.daemon.routing.quotaPools()).toEqual({});
    expect(blockedThere()).toBeUndefined();
    expect(two.daemon.routing.readinessReport().hosts.find((h) => h.host === 'codex')?.assessments[0]).toMatchObject({
      dispatchable: true,
    });
    const after = await two.operator.get<UiSnapshot>(two.operator.projectPath('/ui/snapshot'));
    expect(after.host_blocks).toEqual([]);
    // The project that met the limit keeps its own record until its person lifts it there.
    expect(one.daemon.state.readiness.assess(pid(one), 'codex', null).dispatchable).toBe(false);
  }, 180_000);
});

describe('the quota test switch', () => {
  it('ends a task now, or the next one on a tool, the way a real quota does, and never marks the PC', async () => {
    const { td } = await project();
    const cx = await codex(td);
    const cc = await claude(td);
    const id = await newTask(td);
    expect(simulateQuota(td.daemon, { task_id: id })).toMatchObject({ applied: false, armed: false, run_id: null });
    const first = await start(td, cx, id, 'cx-1');

    // By task: its attempt ends as a quota failure now.
    const now = simulateQuota(td.daemon, { task_id: id, retry_after_s: 600 });
    expect(now).toEqual({
      applied: true,
      armed: false,
      task_id: id,
      run_id: first.run_id,
      host: 'codex',
      text: `Simulated: Codex reached its quota while it worked on ${id}. No real quota was used.`,
    });
    expect(taskOf(td, id)).toMatchObject({ status: 'WAITING', waiting_reason: 'agent_error' });
    expect(td.daemon.state.agentErrors(pid(td), id).at(-1)).toMatch(/^Simulated: Codex reached its usage limit/);
    expect(td.daemon.state.quota.failureOf(pid(td), id)).toMatchObject({ simulated: true, host: 'codex' });
    // Its worker is told to stop.
    await cx.waitFor('task.cancel', 20_000, (m) => (m.params as { run_id?: string }).run_id === first.run_id);

    // By tool: armed once for the next attempt accepted there.
    expect(simulateQuota(td.daemon, { host: 'claude-code' })).toEqual({
      applied: false,
      armed: true,
      task_id: null,
      run_id: null,
      host: 'claude-code',
      text: 'Simulated: the next task that starts on Claude Code stops as if Claude Code had reached its quota. No real quota is used.',
    });
    expect(td.daemon.state.quotaArmed()).toEqual(['claude-code']);

    // The same path as a real quota: the task moves to the fallback that was shown...
    const swept = await until(
      () => td.daemon.recovery.sweep(),
      (r) => r.length > 0,
      'the transfer',
    );
    expect(swept).toEqual([`${id}: quota transfer cc-1`]);
    await cc.waitFor('task.start', 20_000, (m) => (m.params as TaskStartParams).task_id === id);
    const next = decisions(td, id)[0];
    expect(next?.failover_from).toMatchObject({ kind: 'quota', host: 'codex', simulated: true });
    expect(next?.failover_from?.detail).toMatch(/^Simulated:/);
    // ...where the armed switch goes off once, as that attempt is accepted.
    await until(
      () => taskOf(td, id),
      (t) => t.waiting_reason === 'agent_error',
      'the armed quota',
    );
    expect(td.daemon.state.quotaArmed()).toEqual([]);
    expect(td.daemon.state.quota.failureOf(pid(td), id)).toMatchObject({ simulated: true, host: 'claude-code' });
    const again = await until(
      () => td.daemon.recovery.sweep(),
      (r) => r.length > 0,
      'the question',
    );
    expect(again).toEqual([`${id}: quota question`]);
    expect(questions(td, id)[0]).toMatchObject({ status: 'pending', options: ['Choose another worker', 'Wait'] });
    expect(questions(td, id)[0]?.details).toMatchObject({ simulated: true });
    expect(questions(td, id)[0]?.question).toMatch(/^Simulated: Claude Code reached its usage limit/);

    // A simulated quota stays in this project: nothing is written for the other projects of the PC.
    expect(existsSync(poolsFile())).toBe(false);
    expect(td.daemon.routing.quotaPools()).toEqual({});
  }, 180_000);
});
