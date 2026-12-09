/**
 * Model routing through the daemon (plan M7a–M7b, ADR-0031; spec Part 12 §9, §11): every run is
 * routed, binding where the harness applies models and advisory where it does not; a human's pin
 * wins; the model that ran is recorded; verified outcomes become evidence.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { claudeCodeHooks } from '@friday/adapter-claude';
import { GenericHarnessClient } from '@friday/adapter-generic';
import { writeHostModels } from '@friday/daemon';
import { FakePlannerModel } from '@friday/planner';
import type {
  RunView,
  TaskRoleDecisionView,
  TaskStartParams,
  TaskView,
  UiSnapshot,
  WorkerRoutingPreview,
  WorktreeView,
} from '@friday/protocol';
import { useTestWorkspace } from '@friday/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeSession } from '../helpers/claude-session.js';
import { cli } from '../helpers/cli.js';
import { startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
import { FakeHarness } from '../helpers/fake-harness.js';
import { postHook } from '../helpers/hooks.js';
import { hostSeen } from '../helpers/readiness.js';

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

const inspect = (td: TestDaemon, id: string) =>
  td.operator.get<{ task: TaskView; runs: RunView[] }>(td.operator.projectPath(`/tasks/${id}`));

describe('model routing', () => {
  it('uses the worker preference shown in Settings in the managed task start', async () => {
    const td = await startTestDaemon(ws(), { git: true });
    const op = td.operator;
    const fake = await FakeHarness.connect(td, {
      vendor: 'codex',
      agentKey: 'codex-worker',
      capabilities: { task_start: true, model_control: 'set', effort_control: 'task', models: ['openai/gpt-6.1-sol'] },
    });
    const selected = { model: 'openai/gpt-6.1-sol', effort: 'high' };
    const updated = await op.post<{ workers: WorkerRoutingPreview[] }>(op.projectPath('/routing/preferences'), {
      role: 'backend_engineer',
      preference: selected,
    });
    expect(updated.workers.find((entry) => entry.role === 'backend_engineer')).toMatchObject({
      ...selected,
      connection: 'codex',
      personal: selected,
    });
    const task = await op.post<TaskView>(op.projectPath('/tasks'), {
      summary: 'Update the checkout calculation',
      kind: 'implementation',
      scope: { write: ['src/**'], read: [] },
      ready: true,
    });
    await op.post(op.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: 'codex-worker' });
    expect((await fake.waitFor('task.start', 30_000)).params).toMatchObject({
      ...selected,
      model_binding: true,
    });
  }, 120_000);

  it('dispatches by static role registry and preserves a pin over registry rank', async () => {
    const td = await startTestDaemon(ws(), { git: true, extensions: [claudeCodeHooks()] });
    // A dry run judges each candidate on its own host; this machine has seen Claude Code (ADR-0035).
    await hostSeen(td, 'claude-code');
    const task = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Fix one file',
      kind: 'implementation',
      risk_level: 'low',
      scope: { write: ['src/a.ts'], read: [] },
    });
    const explained = await td.operator.get<{
      dry_run: { role: string | null; source: string; model: string | null; selected_rank: number | null };
    }>(td.operator.projectPath(`/routing/explain/${task.task_id}`));
    // General coding uses the owner's backend ranking: Claude Sonnet in Claude Code first.
    expect(explained.dry_run).toMatchObject({
      role: 'backend_engineer',
      source: 'registry',
      model: 'claude-sonnet-5-5',
      selected_rank: 1,
    });

    const docs = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Document the checkout flow',
      kind: 'docs',
      scope: { write: ['docs/**'], read: [] },
    });
    const docsExplain = await td.operator.get<{ dry_run: { role: string | null; model: string | null } }>(
      td.operator.projectPath(`/routing/explain/${docs.task_id}`),
    );
    // Docs use the owner's backend ranking too (2026-10-21).
    expect(docsExplain.dry_run).toMatchObject({ role: 'backend_engineer', model: 'claude-sonnet-5-5' });

    await td.operator.post(td.operator.projectPath('/routing/pins'), {
      scope: 'kind',
      target: 'implementation',
      model: 'claude-haiku-5-5',
      sensitive: false,
      needs_vision: false,
      until: null,
      note: 'human precedence test',
    });
    const pinned = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Fix one file',
      kind: 'implementation',
      risk_level: 'low',
      scope: { write: ['src/pinned.ts'], read: [] },
    });
    const pinnedExplain = await td.operator.get<{ dry_run: { model: string | null; source: string } }>(
      td.operator.projectPath(`/routing/explain/${pinned.task_id}`),
    );
    expect(pinnedExplain.dry_run).toMatchObject({ model: 'claude-haiku-5-5', source: 'pin' });
  }, 120_000);

  it('binds a harness that applies models, advises one that does not, and follows a human pin', async () => {
    const td = await startTestDaemon(ws(), {
      git: true,
      legacyWorkspace: true,
      extensions: [claudeCodeHooks()],
    });
    const dir = ws().projectDir;
    // A spawn adapter that applies the model it is given, and can run two models.
    const fake = await FakeHarness.connect(td, {
      agentKey: 'spawned',
      capabilities: { task_start: true, model_control: 'set', models: ['claude-opus-5-5', 'claude-haiku-5-5'] },
    });
    const t1 = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Fix a difficult TypeScript generic inference bug',
      kind: 'implementation',
      scope: { write: ['src/**'], read: [] },
      ready: true,
    });
    await td.operator.post(td.operator.projectPath(`/tasks/${t1.task_id}/assign`), { agent_key: 'spawned' });
    const start = (await fake.waitFor('task.start', 30_000)).params as TaskStartParams;
    expect(start).toMatchObject({ model: 'claude-opus-5-5', model_binding: true });
    // What was recorded (Part 12 §9): the model, the reason, the evidence and the fallback.
    const explained = await cli(['--project', dir, 'routing', 'explain', t1.task_id]);
    expect(explained.code, explained.stderr).toBe(0);
    // The host cannot run rank 1 (Sonnet), so the next rank it can run decides: Opus, rank 2.
    expect(explained.stdout).toContain('claude-opus-5-5 (registry, class backend_engineer, binding)');
    expect(explained.stdout).toContain('role: backend_engineer (kind_fallback)');
    expect(explained.stdout).toContain('rank 2');
    expect(explained.stdout).toContain('fallback: a human');
    // The adapter reports what actually ran.
    await fake.client.emitEvent({
      task_id: t1.task_id,
      run_id: start.run_id,
      event_type: 'model.observed',
      data: { model: 'claude-opus-5-5', basis: 'reported' },
    });
    expect((await inspect(td, t1.task_id)).runs.at(-1)).toMatchObject({
      model_requested: 'claude-opus-5-5',
      model_observed: 'claude-opus-5-5',
      model_basis: 'reported',
    });

    // An attached Claude Code session gets advice, and says which model it runs.
    const pinned = await cli([
      '--project',
      dir,
      'routing',
      'pin',
      '--kind',
      'docs',
      '--model',
      'claude-haiku-5-5',
      '--until',
      '7d',
      '--note',
      'docs are cheap this week',
    ]);
    expect(pinned.code, pinned.stderr).toBe(0);
    const s = await claudeSession(td, ws(), { write: ['docs/**'] });
    const t2 = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Document the checkout flow',
      kind: 'docs',
      scope: { write: ['docs/**'], read: [] },
      assign_agent_key: s.agent,
    });
    await s.client.call('task.release', {
      task_id: s.task.task_id,
      run_id: s.run_id,
      reason: 'handoff',
      note: 'docs first',
    });
    const daemon = { url: td.url, projectId: td.project.project_id, token: td.daemon.tokens.bootstrap };
    await postHook(daemon, 'SessionStart', {
      session_id: (s.client.descriptor.host as { session_id: string }).session_id,
      cwd: dir,
      hook_event_name: 'SessionStart',
      source: 'resume',
      model: 'claude-sonnet-5-5',
    });
    const claimed = await s.client.claim({ task_id: t2.task_id });
    expect(claimed.routing).toMatchObject({ model: 'claude-haiku-5-5', binding: false });
    expect(claimed.routing?.reason).toContain('pinned by human:local-operator');
    expect(claimed.routing?.reason).toContain('advisory');
    const run = (await inspect(td, t2.task_id)).runs.at(-1);
    expect(run).toMatchObject({
      model_requested: 'claude-haiku-5-5',
      model_binding: false,
      model_observed: 'claude-sonnet-5-5',
    });

    // A verified outcome is evidence for the model that ran, not the one suggested.
    await s.client.reportResult({
      task_id: t2.task_id,
      run_id: claimed.run_id,
      status: 'completed_claim',
      summary: 'documented',
      changed_paths: [],
      checks: [],
    });
    expect((await cli(['--project', dir, 'verify', t2.task_id, '--result', 'passed'])).code).toBe(0);
    const models = await cli(['--project', dir, 'models']);
    // Outcomes are kept by the canonical role: docs use the owner's backend ranking.
    expect(models.stdout).toMatch(/claude-sonnet-5-5\s+backend_engineer\s+1\s+100%/);
    const pins = await cli(['--project', dir, 'routing', 'pins']);
    expect(pins.stdout).toContain('model claude-haiku-5-5 for kind docs, by human:local-operator until');
  }, 120_000);

  it('persists task role resolution and exposes it in routing explain, including a proposed DAG', async () => {
    const classifier = new FakePlannerModel([
      {
        purpose: 'role',
        output: {
          status: 'classified',
          assumptions: ['the page and the API can ship together'],
          roles: [
            { role: 'frontend_engineer', task_summary: 'Build the page', depends_on: [], confidence: 0.9 },
            {
              role: 'backend_engineer',
              task_summary: 'Build the API',
              depends_on: ['frontend_engineer'],
              confidence: 0.85,
            },
          ],
        },
      },
    ]);
    const td = await startTestDaemon(ws(), {
      git: true,
      brain: { autoStart: false, model: classifier },
    });
    const pid = td.project.project_id;
    const dir = ws().projectDir;
    const explained = (id: string) =>
      td.operator.get<{
        dry_run: { role: string | null; role_source: string; blocked: boolean; role_proposed: boolean };
        role_decision: TaskRoleDecisionView | null;
      }>(td.operator.projectPath(`/routing/explain/${id}`));

    const task = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Build the checkout API',
      kind: 'implementation',
      role: 'backend',
      scope: { write: ['server/src/api.ts'], read: [] },
    });
    expect(task).toMatchObject({
      role: 'backend',
      role_source: 'task',
      role_confidence: 1,
    });
    expect(task.role_decision_id).toMatch(/^rdec_/);
    const taskExplain = await td.operator.get<{
      dry_run: {
        role: string | null;
        role_source: string;
        role_decision_id: string | null;
        role_intent_version: string | null;
      };
      role_decision: TaskRoleDecisionView | null;
    }>(td.operator.projectPath(`/routing/explain/${task.task_id}`));
    expect(taskExplain.role_decision).toMatchObject({
      status: 'resolved',
      source: 'task',
      role: 'backend',
      intent_version: task.role_intent_version,
      registry_version: task.role_registry_version,
    });
    expect(taskExplain.dry_run).toMatchObject({
      role: 'backend_engineer',
      role_source: 'task',
      role_decision_id: task.role_decision_id,
      role_intent_version: task.role_intent_version,
    });
    const shown = await cli(['--project', dir, 'routing', 'explain', task.task_id]);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toContain('Role decision');
    // The role contract is keyed by the effective intent and the task's facts (ADR-0034 §4).
    expect(shown.stdout).toMatch(/intent p\d+\.g\d+\.[0-9a-f]{6}:ri1_/);
    expect(shown.stdout).toContain('backend_engineer (task)');

    // A human role assignment is a new persisted resolution.
    const assigned = await cli(['--project', dir, 'task', 'role', task.task_id, 'frontend']);
    expect(assigned.code, assigned.stderr).toBe(0);
    expect(assigned.stdout).toContain('human');
    expect((await inspect(td, task.task_id)).task).toMatchObject({ role: 'frontend', role_source: 'human' });
    const after = await explained(task.task_id);
    expect(after.role_decision).toMatchObject({ status: 'resolved', source: 'human', role: 'frontend' });
    expect(after.dry_run).toMatchObject({ role: 'frontend_engineer', role_source: 'human' });

    // A multi-role model answer is stored as a proposal and blocks dispatch.
    const ambiguous = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Split the checkout work',
      kind: 'implementation',
      scope: { write: ['apps/web/src/App.tsx', 'server/src/api.ts'], read: [] },
    });
    expect(ambiguous).toMatchObject({ role: null, role_source: 'missing' });
    await td.daemon.brain?.brain.runOnce();
    expect(classifier.requests).toHaveLength(1);
    expect(td.daemon.state.q.modelCalls(pid)).toEqual([expect.objectContaining({ purpose: 'role', status: 'ok' })]);
    const proposal = await explained(ambiguous.task_id);
    expect(proposal.role_decision).toMatchObject({
      status: 'proposed',
      source: 'decision_model',
      roles: [
        { role: 'frontend_engineer', task_summary: 'Build the page', depends_on: [] },
        { role: 'backend_engineer', task_summary: 'Build the API', depends_on: ['frontend_engineer'] },
      ],
    });
    expect(proposal.dry_run).toMatchObject({ blocked: true, role: null, role_proposed: true });
    const proposalText = await cli(['--project', dir, 'routing', 'explain', ambiguous.task_id]);
    expect(proposalText.code, proposalText.stderr).toBe(0);
    expect(proposalText.stdout).toContain('proposed DAG (stored, not dispatched)');
    expect(proposalText.stdout).toContain('frontend_engineer');
    expect(proposalText.stdout).toContain('backend_engineer after frontend_engineer');

    // A human approves the proposal by splitting the task (ADR-0035 §5): one linked task per role.
    const split = await cli(['--project', dir, 'task', 'split', ambiguous.task_id, '--note', 'ship both']);
    expect(split.code, split.stderr).toBe(0);
    expect(split.stdout).toContain(`${ambiguous.task_id}  CANCELLED (split into 2 tasks)`);
    const { tasks: all } = await td.operator.get<{ tasks: TaskView[] }>(td.operator.projectPath('/tasks'));
    const parts = all
      .filter((t) => t.description?.startsWith(`Split from ${ambiguous.task_id}`))
      .sort((a, b) => a.dependencies.length - b.dependencies.length);
    expect(parts.map((t) => [t.role, t.role_source, t.summary, t.dependencies.length])).toEqual([
      ['frontend_engineer', 'human', 'Build the page', 0],
      ['backend_engineer', 'human', 'Build the API', 1],
    ]);
    expect((await inspect(td, ambiguous.task_id)).task.status).toBe('CANCELLED');
    const partExplain = await explained(parts[0]?.task_id as string);
    expect(partExplain.role_decision).toMatchObject({ status: 'resolved', source: 'human', role: 'frontend_engineer' });

    // A plan role is the contract from the moment the plan is approved.
    const goal = await td.operator.post<{ goal_id: string }>(td.operator.projectPath('/goals'), {
      request: 'A checkout page',
      plan: false,
    });
    const version = await td.operator.post<{ plan_id: string; version: number }>(
      td.operator.projectPath(`/goals/${goal.goal_id}/plans`),
      {
        draft: {
          objective: 'A checkout page',
          summary: 'one page',
          tasks: [
            {
              key: 'page',
              summary: 'Build the page',
              acceptance_criteria: ['tests pass'],
              scope: { write: ['apps/web/src/App.tsx'], read: [] },
              depends_on: [],
              role: 'frontend',
            },
          ],
        },
      },
    );
    await td.operator.post(
      td.operator.projectPath(`/plans/${version.plan_id}/versions/${version.version}/approve`),
      {},
    );
    const planned = td.daemon.state.q.goalTasks(pid, goal.goal_id)[0];
    if (!planned) throw new Error('the approved plan did not materialize a task');
    expect(planned).toMatchObject({ role: 'frontend', role_source: 'plan' });
    const planExplain = await explained(planned.task_id);
    expect(planExplain.role_decision).toMatchObject({ status: 'resolved', source: 'plan', role: 'frontend' });
    expect(planExplain.dry_run).toMatchObject({ role: 'frontend_engineer', role_source: 'plan' });
    // A plan role never reaches the classifier, including when the brain catches up afterwards.
    await td.daemon.brain?.brain.runOnce();
    expect(classifier.requests).toHaveLength(1);
  }, 120_000);

  it('starts no work its route forbids, assigned, claimed or delegated, and runs what it allows (review F01)', async () => {
    const td = await startTestDaemon(ws(), {
      git: true,
      brain: { autoStart: false },
      extensions: [claudeCodeHooks()],
      // Local models only; this project also runs one.
      extraConfig: [
        'routing:',
        '  must_use_local: true',
        '  role_candidates:',
        '    implementation:',
        '      - { model: local-coder, harness: generic }',
        '  models:',
        '    - { id: local-coder, provider: local, vendors: [generic], local: true, capabilities: { code_editing: 0.6 } }',
        '',
      ].join('\n'),
    });
    const pid = td.project.project_id;
    const blocked = () =>
      td.daemon.state.store
        .readSince(pid, 0, { types: ['routing.blocked'] })
        .map((e) => e.payload as { task_id: string });
    const asked = (taskId: string) =>
      td.daemon.state.q.escalations(pid, 'pending').filter((e) => e.task_id === taskId && e.kind === 'routing_blocked');

    // 1. A host that applies models but offers only a remote one: a human's assignment is refused.
    const remote = await FakeHarness.connect(td, {
      agentKey: 'remote',
      capabilities: { task_start: true, model_control: 'set', models: ['claude-opus-5-5'] },
    });
    const t = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Refactor the price formatter',
      kind: 'implementation',
      scope: { write: ['src/**'], read: [] },
      ready: true,
    });
    await expect(
      td.operator.post(td.operator.projectPath(`/tasks/${t.task_id}/assign`), { agent_key: 'remote' }),
    ).rejects.toMatchObject({ code: 'COS-7003' });
    await new Promise((r) => setTimeout(r, 300));
    expect(remote.received.filter((m) => m.method === 'task.start')).toEqual([]);
    expect((await inspect(td, t.task_id)).task.status).toBe('READY');
    expect((await inspect(td, t.task_id)).runs).toEqual([]);
    expect(blocked().map((b) => b.task_id)).toEqual([t.task_id]);
    expect(asked(t.task_id)).toHaveLength(1);

    // 2. An attached Claude Code session (its hooks reached Friday) chooses its own model, and no
    // model it can run is local: its claim is refused too.
    const t2 = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Tidy the docs',
      kind: 'docs',
      scope: { write: ['docs/**'], read: [] },
      ready: true,
    });
    const { worktree } = await td.operator.post<{ worktree: WorktreeView }>(
      td.operator.projectPath(`/tasks/${t2.task_id}/worktree`),
      {},
    );
    const cc = new GenericHarnessClient(td.bootstrap, {
      harness_key: `claude-code:${pid}:pid:8701`,
      vendor: 'claude-code',
      name: 'Claude Code',
      version: '2.1.296',
      adapter_version: '0.1.0',
      attach_mode: 'attach',
      project_id: pid,
      capabilities: { hooks: true },
      agent_key: 'cc-1',
      role: 'developer',
      host: { pid: 8701, session_id: 'sess-f01', cwd: worktree.path },
    });
    await cc.register();
    await postHook(
      { url: td.url, projectId: pid, token: td.daemon.tokens.bootstrap },
      'SessionStart',
      { session_id: 'sess-f01', cwd: worktree.path, hook_event_name: 'SessionStart', source: 'startup' },
      { claudePid: 8701 },
    );
    await expect(cc.claim({ task_id: t2.task_id })).rejects.toMatchObject({ code: 'COS-7003' });
    expect((await inspect(td, t2.task_id)).task.status).toBe('READY');

    // 3. Automatic delegation does not hand the task to the remote host either.
    const goal = await td.operator.post<{ goal_id: string }>(td.operator.projectPath('/goals'), {
      request: 'Speed up checkout',
      plan: false,
    });
    const v1 = await td.operator.post<{ plan_id: string; version: number }>(
      td.operator.projectPath(`/goals/${goal.goal_id}/plans`),
      {
        draft: {
          objective: 'Speed up checkout',
          summary: 'one task',
          tasks: [
            {
              key: 'cache',
              summary: 'Cache prices',
              acceptance_criteria: ['tests pass'],
              scope: { write: ['src/**'], read: ['**'] },
              depends_on: [],
            },
          ],
        },
      },
    );
    await td.operator.post(td.operator.projectPath(`/plans/${v1.plan_id}/versions/${v1.version}/approve`), {});
    await td.operator.post(td.operator.projectPath('/brain/run-once'), {});
    const planned = td.daemon.state.q.tasks(pid, {}).find((x) => x.goal_id === goal.goal_id) as TaskView;
    expect(planned.status).toBe('READY');
    expect(remote.received.filter((m) => m.method === 'task.start')).toEqual([]);
    expect(asked(planned.task_id)).toHaveLength(1);

    // 4. What the route allows still runs: a host that applies the local model.
    const local = await FakeHarness.connect(td, {
      agentKey: 'local',
      capabilities: { task_start: true, model_control: 'set', models: ['local-coder'] },
    });
    await td.operator.post(td.operator.projectPath(`/tasks/${t.task_id}/assign`), { agent_key: 'local' });
    const start = (await local.waitFor('task.start', 30_000)).params as TaskStartParams;
    expect(start).toMatchObject({ task_id: t.task_id, model: 'local-coder', model_binding: true });
    // The block's question is answered by the route that allowed the work.
    expect(asked(t.task_id)).toEqual([]);

    // 5. A host that applies models but reports running another one: its attempt ends at once,
    // and a human decides before the task runs again.
    await local.client.emitEvent({
      task_id: t.task_id,
      run_id: start.run_id,
      event_type: 'model.observed',
      data: { model: 'claude-opus-5-5', basis: 'reported' },
    });
    const after = await inspect(td, t.task_id);
    expect(after.task.status).toBe('READY');
    expect(after.runs.at(-1)).toMatchObject({ status: 'ENDED', model_observed: 'claude-opus-5-5' });
    expect(
      td.daemon.state.q
        .escalations(pid, 'pending')
        .filter((e) => e.task_id === t.task_id && e.kind === 'routing_violated'),
    ).toHaveLength(1);
  }, 120_000);

  it('follows a person who gives a task to an agent, where the ranking alone would not start it (2026-11-17)', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: { autoStart: false }, extensions: [claudeCodeHooks()] });
    const pid = td.project.project_id;
    const asked = (taskId: string) =>
      td.daemon.state.q.escalations(pid, 'pending').filter((e) => e.task_id === taskId && e.kind === 'routing_blocked');
    type Explained = {
      offers: {
        agent_key: string;
        host: string;
        attach_mode: string;
        free: boolean;
        blocked: boolean;
        model: string | null;
      }[];
    };
    const explain = (id: string) => td.operator.get<Explained>(td.operator.projectPath(`/routing/explain/${id}`));
    // A Codex agent Friday gives its model to, and a pin of a model only Claude Code runs.
    const codex = await FakeHarness.connect(td, {
      vendor: 'codex',
      agentKey: 'codex-1',
      capabilities: { task_start: true, task_cancel: true, model_control: 'set' },
    });
    await td.operator.post(td.operator.projectPath('/routing/pins'), {
      scope: 'project',
      target: null,
      model: 'claude-sonnet-5-5',
      note: 'use Sonnet for everything',
    });
    // The role is one the ranking does not know.
    const t = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Build the settings page',
      kind: 'implementation',
      role: 'fullstack',
      scope: { write: ['src/**'], read: [] },
      ready: true,
    });
    // Before anyone decides: the dry run is blocked, and the card is told where it could run.
    const before = await explain(t.task_id);
    expect(before.offers).toEqual([
      {
        agent_key: 'codex-1',
        host: 'codex',
        attach_mode: 'spawn',
        free: true,
        blocked: false,
        model: 'openai/gpt-6.1-sol',
        reason: expect.stringContaining('a person gave this task to this agent'),
      },
    ]);
    // A person gives it to Codex: it starts there, with the model the ranking has for Codex, and
    // the pin it cannot run is set aside and said.
    const r = await td.operator.post<{ mode: string }>(td.operator.projectPath(`/tasks/${t.task_id}/assign`), {
      agent_key: 'codex-1',
    });
    expect(r.mode).toBe('assigned');
    const start = (await codex.waitFor('task.start', 30_000)).params as TaskStartParams;
    expect(start).toMatchObject({ task_id: t.task_id, model: 'openai/gpt-6.1-sol', model_binding: true });
    const [decision] = td.daemon.state.q.routingDecisions(pid, { task_id: t.task_id, limit: 1 });
    expect(decision).toMatchObject({ source: 'registry', model: 'openai/gpt-6.1-sol' });
    expect(decision?.reason_codes).toEqual(
      expect.arrayContaining(['pin.set_aside.assignment', 'role.assumed', 'assignment.human']),
    );
    expect(decision?.reason).toContain('the pin of claude-sonnet-5-5 is set aside');
    expect(asked(t.task_id)).toEqual([]);
    // The board says why, in words (2026-11-18): the person chose the agent, Friday the model.
    const board = await td.operator.get<UiSnapshot>(td.operator.projectPath('/ui/snapshot'));
    expect(board.tasks.find((x) => x.task_id === t.task_id)?.why).toEqual({
      agent_key: 'codex-1',
      agent: 'you assigned it this task',
      model: 'openai/gpt-6.1-sol',
      model_reason: "Friday's choice for this kind of work",
    });

    // The same task left to Friday is not started on Codex: the pin holds for what nobody assigned.
    const loose = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Tidy the settings page',
      kind: 'implementation',
      scope: { write: ['src/**'], read: [] },
      ready: true,
    });
    expect((await explain(loose.task_id)).offers[0]).toMatchObject({
      agent_key: 'codex-1',
      free: false,
      blocked: false,
    });
    expect(td.daemon.state.q.task(pid, loose.task_id).status).toBe('READY');

    // Reserved for a busy agent at a person's word: it starts there once the agent is free.
    const kept = await td.operator.post<{ mode: string }>(td.operator.projectPath(`/tasks/${loose.task_id}/assign`), {
      agent_key: 'codex-1',
    });
    expect(kept.mode).toBe('reserved');
    expect(td.daemon.state.q.task(pid, loose.task_id)).toMatchObject({
      reserved_for_agent_key: 'codex-1',
      reserved_by: 'human',
    });
  }, 120_000);

  it('lists the models Antigravity offers on this computer, and drops one it no longer offers (2026-12-03)', async () => {
    const td = await startTestDaemon(ws(), { git: true });
    type Models = { models: { id: string; vendors: string[]; notes: string | null }[] };
    const models = () => td.operator.get<Models>(td.operator.projectPath('/models'));
    const pinModel = (model: string) =>
      td.operator.post(td.operator.projectPath('/routing/pins'), { scope: 'kind', target: 'implementation', model });
    // Its own choice is always there; nothing Antigravity offers is, until it was read.
    const before = await models();
    expect(before.models.find((m) => m.id === 'antigravity-default')?.vendors).toEqual(['antigravity']);
    expect(before.models.some((m) => m.id.startsWith('gemini-4-hydrogen'))).toBe(false);

    // As the agent launcher saves `agy models`: an id that could pass as an option is left out.
    writeHostModels(
      td.daemon.privateDir,
      'antigravity',
      [
        { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
        { id: '--dangerous', label: 'not a model' },
      ],
      '2026-12-03T10:00:00.000Z',
    );
    const read = await models();
    expect(read.models.find((m) => m.id === 'gemini-4-hydrogen-high')).toMatchObject({
      vendors: ['antigravity'],
      notes: 'Gemini 4 Hydrogen (High): offered by Antigravity on this computer',
    });
    expect(read.models.some((m) => m.id === '--dangerous')).toBe(false);
    await expect(pinModel('gemini-4-hydrogen-high')).resolves.toBeTruthy();

    // Google renamed it: the next list no longer has it, so it can no longer be picked.
    writeHostModels(
      td.daemon.privateDir,
      'antigravity',
      [{ id: 'gemini-5-helium-high', label: 'Gemini 5 Helium (High)' }],
      '2026-12-04T10:00:00.000Z',
    );
    const renamed = await models();
    expect(renamed.models.some((m) => m.id === 'gemini-4-hydrogen-high')).toBe(false);
    expect(renamed.models.some((m) => m.id === 'gemini-5-helium-high')).toBe(true);
    await expect(pinModel('gemini-4-hydrogen-high')).rejects.toMatchObject({ code: expect.any(String) });

    // A damaged file is no list: the catalog stays as it is.
    writeFileSync(path.join(td.daemon.privateDir, 'host-models.json'), '{not json');
    const damaged = await models();
    expect(damaged.models.some((m) => m.id === 'antigravity-default')).toBe(true);
    expect(damaged.models.some((m) => m.id === 'gemini-5-helium-high')).toBe(false);
  }, 60_000);
});
