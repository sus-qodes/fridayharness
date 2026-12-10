/**
 * Task worktrees through the daemon (plan M5a, ADR-0023).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { claudeCodeHooks } from '@friday/adapter-claude';
import type { GoalView, TaskStartParams, TaskView, UiSnapshot, WorktreeView } from '@friday/protocol';
import { deterministicGit, useTestWorkspace } from '@friday/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cli } from '../helpers/cli.js';
import { startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
import { FakeHarness } from '../helpers/fake-harness.js';
import { postHook } from '../helpers/hooks.js';
import { startMcp } from '../helpers/mcp-rig.js';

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

async function eventually<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function project(): Promise<TestDaemon> {
  const td = await startTestDaemon(ws(), { git: true, extensions: [claudeCodeHooks()] });
  const dir = ws().projectDir;
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'shared.ts'), 'export const shared = 1;\n');
  await deterministicGit(dir, { startEpoch: 1_767_225_700 }).commitAll('add shared');
  return td;
}

const createTask = (td: TestDaemon, summary: string, extra: Record<string, unknown> = {}) =>
  td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
    summary,
    scope: { write: ['src/**'], read: [] },
    ...extra,
  });
const taskOf = (td: TestDaemon, id: string) =>
  td.operator.get<{ task: TaskView }>(td.operator.projectPath(`/tasks/${id}`)).then((r) => r.task);

describe('first write isolation', () => {
  it('keeps Do queued before a first commit and starts Ask in the opened folder', async () => {
    const td = await startTestDaemon(ws(), { brain: { autoStart: false } });
    const op = td.operator;
    const writer = await op.post<GoalView>(op.projectPath('/goals'), { request: 'Fix the README', mode: 'do' });
    const reader = await op.post<GoalView>(op.projectPath('/goals'), { request: 'Where are the tests?', mode: 'ask' });
    const pid = td.project.project_id;
    const write = td.daemon.state.q.goalTasks(pid, writer.goal_id)[0] as TaskView;
    const read = td.daemon.state.q.goalTasks(pid, reader.goal_id)[0] as TaskView;
    const worker = await FakeHarness.connect(td, { agentKey: 'mixed-worker' });
    ws().track({ close: () => worker.close() });
    await expect(
      op.post(op.projectPath(`/tasks/${write.task_id}/assign`), { agent_key: 'mixed-worker' }),
    ).rejects.toMatchObject({ errorName: 'worktree_required' });
    const board = await op.get<UiSnapshot>(op.projectPath('/ui/snapshot'));
    expect(board.tasks.find((task) => task.task_id === write.task_id)).toMatchObject({
      status: 'READY',
      waits_for: 'worktree',
      delegation_note: expect.stringContaining('“Initialize Git repository”'),
    });
    expect(td.daemon.state.q.runs(write.task_id)).toEqual([]);
    await op.post(op.projectPath(`/tasks/${read.task_id}/assign`), { agent_key: 'mixed-worker' });
    const start = (await worker.waitFor('task.start', 30_000)).params as TaskStartParams;
    expect(start.task_id).toBe(read.task_id);
    expect(start.working_directory).toBe(td.project.root);
    expect(td.daemon.state.q.worktrees(pid)).toEqual([]);
    await eventually(
      () => taskOf(td, read.task_id),
      (task) => task.status === 'RUNNING',
      'Ask to start',
    );
    const checking = (action: { kind: 'read' | 'write'; paths: string[] }) =>
      worker.client.call('tool.check', { tool: 'fileAccess', action });
    expect((await checking({ kind: 'read', paths: ['README.md'] })).decision).toBe('allow');
    expect((await checking({ kind: 'write', paths: ['README.md'] })).decision).toBe('deny');
  });

  it('skips an unisolated write on next, and claims it in a confirmed editor worktree after restart', async () => {
    const td = await project();
    const dir = td.project.root;
    const write = await createTask(td, 'Edit src', { ready: true, priority: 'urgent' });
    const read = await createTask(td, 'Read src', {
      kind: 'research',
      scope: { write: [], read: ['**'] },
      ready: true,
    });
    const main = await FakeHarness.connect(td, { agentKey: 'editor', mode: 'attach', cwd: dir });
    ws().track({ close: () => main.close() });
    await expect(main.client.claim({ task_id: write.task_id })).rejects.toMatchObject({
      errorName: 'worktree_required',
    });
    const ask = await main.client.claim({ next: true });
    expect(ask.task.task_id).toBe(read.task_id);
    expect(td.daemon.state.q.run(ask.run_id).execution_root).toBe(dir);
    const { worktree } = await td.operator.post<{ worktree: WorktreeView }>(
      td.operator.projectPath(`/tasks/${write.task_id}/worktree`),
      {},
    );
    await main.close();
    await td.daemon.close('restart with prepared task worktree');

    const again = await startTestDaemon(ws(), { initialized: true, brain: { autoStart: false } });
    const editor = await FakeHarness.connect(again, { agentKey: 'task-editor', mode: 'attach', cwd: worktree.path });
    ws().track({ close: () => editor.close() });
    const git = deterministicGit(worktree.path);
    await git.run(['switch', '--detach']);
    await expect(editor.client.claim({ task_id: write.task_id })).rejects.toMatchObject({
      errorName: 'worktree_required',
    });
    expect((await taskOf(again, write.task_id)).current_run_id).toBeNull();
    await git.run(['switch', worktree.branch]);
    const claim = await editor.client.claim({ task_id: write.task_id });
    expect(again.daemon.state.q.run(claim.run_id)).toMatchObject({
      workspace: 'ready',
      execution_root: worktree.path,
      branch_ref: worktree.branch,
    });
  });

  it('releases independent plan tasks into separate worktrees when approved', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: { autoStart: false } });
    const op = td.operator;
    const goal = await op.post<GoalView>(op.projectPath('/goals'), { request: 'Update two modules', plan: false });
    const plan = await op.post<{ plan_id: string; version: number }>(op.projectPath(`/goals/${goal.goal_id}/plans`), {
      draft: {
        objective: 'Update two modules',
        summary: 'Independent edits',
        tasks: ['api', 'ui'].map((key) => ({
          key,
          kind: 'implementation',
          role: 'developer',
          summary: `Update ${key}`,
          scope: { write: [`${key}/**`], read: ['**'] },
          acceptance_criteria: [`${key} works`],
        })),
      },
    });
    const one = await FakeHarness.connect(td, { agentKey: 'dev-1' });
    const two = await FakeHarness.connect(td, { agentKey: 'dev-2' });
    ws().track({ close: () => one.close() });
    ws().track({ close: () => two.close() });
    expect(td.daemon.state.q.goalTasks(td.project.project_id, goal.goal_id)).toEqual([]);
    await op.post(op.projectPath(`/plans/${plan.plan_id}/versions/${plan.version}/approve`), {});
    await op.post(op.projectPath('/brain/run-once'), {});
    const starts = await Promise.all([one.waitFor('task.start', 30_000), two.waitFor('task.start', 30_000)]);
    const roots = new Set(starts.map((m) => (m.params as TaskStartParams).working_directory));
    expect(roots.size).toBe(2);
    expect(roots.has(td.project.root)).toBe(false);
  });

  it('refuses to activate a delivered write task if its worktree changes branch', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: { autoStart: false } });
    const task = await createTask(td, 'Edit after acknowledgement', { ready: true });
    const worker = await FakeHarness.connect(td, { agentKey: 'guarded-worker', loop: false });
    ws().track({ close: () => worker.close() });
    await td.operator.post(td.operator.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: 'guarded-worker' });
    const messages = await eventually(
      () => worker.client.poll(),
      (items) => items.some((m) => m.method === 'task.start'),
      'task.start',
      30_000,
    );
    const start = messages.find((m) => m.method === 'task.start');
    if (!start) throw new Error('the worker received no task.start');
    const { working_directory } = start.params as TaskStartParams;
    await deterministicGit(working_directory).run(['switch', '--detach']);
    const ack = await worker.client.ack([{ message_id: start.message_id, accepted: true }]);
    expect(ack.current).toEqual([]);
    expect(await taskOf(td, task.task_id)).toMatchObject({ status: 'READY', current_run_id: null });
  });
});

describe('spawn runs work in their own worktrees', () => {
  // What the goal branch gained since a task's worktree was cut is in that worktree before its next
  // attempt starts (2026-11-17): here the agent reported blocked, the goal moved on, and a person
  // gave the task to an agent again. Where the two collide the folder still gets the merge
  // (2026-11-18): the file holds both versions marked, and the attempt starts with it as its work.
  it.each([false, true])('refreshes a goal task before its next attempt starts (conflict=%s)', async (conflict) => {
    const td = await startTestDaemon(ws(), { git: true, brain: { autoStart: false } });
    const pid = td.project.project_id;
    const op = td.operator;
    const goal = await op.post<{ goal_id: string }>(op.projectPath('/goals'), {
      request: 'implement the answer',
      plan: false,
    });
    const plan = await op.post<{ plan_id: string; version: number }>(op.projectPath(`/goals/${goal.goal_id}/plans`), {
      draft: {
        objective: 'implement the answer',
        summary: 'one task',
        tasks: [
          {
            key: 'impl',
            kind: 'implementation',
            role: 'developer',
            summary: 'implement the answer',
            scope: { write: ['**'], read: ['**'] },
            acceptance_criteria: ['answer passes'],
          },
        ],
      },
    });
    await op.post(op.projectPath(`/plans/${plan.plan_id}/versions/${plan.version}/approve`), {});
    const task = td.daemon.state.q.goalTasks(pid, goal.goal_id)[0] as TaskView;
    const h = await FakeHarness.connect(td, { agentKey: 'refresh-dev' });
    ws().track({ close: () => h.close() });
    await op.post(op.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: 'refresh-dev' });
    const first = (await h.waitFor('task.start', 30_000)).params as TaskStartParams;
    const firstTree = td.daemon.state.q.worktreeForTask(task.task_id);
    await eventually(
      () => taskOf(td, task.task_id),
      (t) => t.status === 'RUNNING',
      'initial start',
    );
    const file = conflict ? 'README.md' : 'answer.txt';
    writeFileSync(path.join(first.working_directory, file), 'task edit\n');
    await h.client.reportResult({
      task_id: task.task_id,
      run_id: first.run_id,
      status: 'blocked',
      summary: 'QA check needs correction',
      blocked_reason: 'QA check needs correction',
    });
    const git = deterministicGit(ws().projectDir);
    writeFileSync(path.join(ws().projectDir, conflict ? 'README.md' : 'check.txt'), 'goal correction\n');
    await git.commitAll('correct the QA check');
    const goalHead = await git.headSha();
    await git.run(['update-ref', `refs/heads/friday/goal-${goal.goal_id}`, goalHead]);
    await op.post(op.projectPath(`/tasks/${task.task_id}/recover`), {
      action: 'reassign',
      reason: 'the goal has the corrected check',
    });
    await op.post(op.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: 'refresh-dev' });
    if (conflict) {
      // The same attempt, not a declined one and a third: its note names the file and says how.
      const resolving = (await h.waitFor('task.start', 15_000, (m) => (m.params as TaskStartParams).attempt === 2))
        .params as TaskStartParams;
      expect(resolving.working_directory).toBe(first.working_directory);
      expect(resolving.note).toContain('README.md');
      expect(resolving.note).toContain('hold both versions');
      expect(resolving.note).toContain('do not run git merge');
      expect(td.daemon.state.q.run(resolving.run_id).base_commit).toBe(goalHead);
      expect(td.daemon.state.q.escalations(pid, 'pending')).toEqual([]);
      expect(td.daemon.state.q.runs(task.task_id).map((r) => r.status)).not.toContain('DECLINED');
      const ready = td.daemon.state.store.readByRef(pid, 'run', resolving.run_id, {
        types: ['run.workspace_ready'],
      })[0]?.payload as { refresh?: { conflicts?: string[]; marked?: boolean; artifact_ref?: string | null } };
      expect(ready.refresh).toMatchObject({ goal_head: goalHead, conflicts: ['README.md'], marked: true });
      expect(ready.refresh?.artifact_ref).toMatch(/^artifact:/);
      // Both versions are in the file, the task's first; the folder descends from the goal's work.
      const text = readFileSync(path.join(first.working_directory, 'README.md'), 'utf8').replace(/\r/g, '');
      expect(text).toMatch(/<<<<<<< .*\ntask edit\n=======\ngoal correction\n>>>>>>> /);
      const tree = deterministicGit(first.working_directory);
      expect(await tree.run(['merge-base', '--is-ancestor', goalHead, 'HEAD']).then(() => true)).toBe(true);

      // A claim with the marks still in the file is refused, by name...
      await h.client.reportResult({
        task_id: task.task_id,
        run_id: resolving.run_id,
        status: 'completed_claim',
        summary: 'merged',
        changed_paths: ['README.md'],
        checks: [],
      });
      const refused = await op.post<{ verification: { status: string; checks: { name: string; summary: string }[] } }>(
        op.projectPath(`/tasks/${task.task_id}/verify`),
        {},
      );
      expect(refused.verification.status).toBe('FAILED');
      expect(JSON.stringify(refused.verification.checks)).toContain('still hold two versions');
      return;
    } else {
      const second = (await h.waitFor('task.start', 15_000, (m) => (m.params as TaskStartParams).attempt === 2))
        .params as TaskStartParams;
      expect(second.working_directory).toBe(first.working_directory);
      expect(readFileSync(path.join(second.working_directory, 'check.txt'), 'utf8').trim()).toBe('goal correction');
      expect(td.daemon.state.q.run(second.run_id).base_commit).toBe(goalHead);
      expect(td.daemon.state.q.worktreeForTask(task.task_id)?.base_commit).toBe(goalHead);
      expect(td.daemon.state.q.worktreeForTask(task.task_id)?.worktree_id).toBe(firstTree?.worktree_id);
      expect(td.daemon.state.q.worktrees(pid).filter((w) => w.task_id === task.task_id)).toHaveLength(1);
      expect(
        td.daemon.state.store.readByRef(pid, 'run', second.run_id, { types: ['run.workspace_ready'] })[0]?.payload,
      ).toMatchObject({ refresh: { commits: [goalHead], goal_head: goalHead } });
      expect(second.note).toBeNull();
    }
    expect(readFileSync(path.join(first.working_directory, file), 'utf8').trim()).toBe('task edit');
  });

  it('gives each run its checkout, keeps their contents apart and the main checkout clean', async () => {
    const td = await project();
    const dir = ws().projectDir;
    const be = await FakeHarness.connect(td, { agentKey: 'be-1' });
    const fe = await FakeHarness.connect(td, { agentKey: 'fe-1' });
    const t1 = await createTask(td, 'backend change', { ready: true });
    const t2 = await createTask(td, 'frontend change', { ready: true });
    await td.operator.post(td.operator.projectPath(`/tasks/${t1.task_id}/assign`), { agent_key: 'be-1' });
    await td.operator.post(td.operator.projectPath(`/tasks/${t2.task_id}/assign`), { agent_key: 'fe-1' });
    const start1 = (await be.waitFor('task.start', 15_000)).params as TaskStartParams;
    const start2 = (await fe.waitFor('task.start', 15_000)).params as TaskStartParams;
    expect(start1.git_ref).toBe(`friday/${t1.task_id}`);
    expect(start1.working_directory).not.toBe(start2.working_directory);
    for (const s of [start1, start2]) {
      expect(path.relative(path.join(ws().root, 'friday-worktrees'), s.working_directory).startsWith('..')).toBe(false);
    }
    await eventually(
      () => taskOf(td, t1.task_id),
      (t) => t.status === 'RUNNING',
      'the backend task to run',
    );
    expect(td.daemon.state.q.run((await taskOf(td, t1.task_id)).current_run_id as string)).toMatchObject({
      execution_root: start1.working_directory,
      branch_ref: `friday/${t1.task_id}`,
      workspace: 'ready',
    });

    // The same relative file, different contents in each checkout; the main checkout untouched.
    writeFileSync(path.join(start1.working_directory, 'src', 'shared.ts'), 'export const shared = 2;\n');
    writeFileSync(path.join(start2.working_directory, 'src', 'shared.ts'), 'export const shared = 3;\n');
    expect(await deterministicGit(dir).run(['status', '--porcelain'])).toBe('');
    const listed = JSON.parse((await cli(['--project', dir, '--json', 'worktrees'])).stdout) as {
      worktrees: (WorktreeView & { uncommitted: number })[];
    };
    expect(listed.worktrees.map((w) => [w.status, w.uncommitted]).sort()).toEqual([
      ['active', 1],
      ['active', 1],
    ]);

    // Ending the tasks: uncommitted work is preserved; a clean worktree is released and can be pruned.
    writeFileSync(path.join(start2.working_directory, 'src', 'shared.ts'), 'export const shared = 1;\n');
    await td.operator.post(td.operator.projectPath(`/tasks/${t1.task_id}/cancel`), { reason: 'not needed' });
    await td.operator.post(td.operator.projectPath(`/tasks/${t2.task_id}/cancel`), { reason: 'not needed' });
    const statuses = await eventually(
      () => td.daemon.state.q.worktrees(td.project.project_id).map((w) => [w.task_id, w.status]),
      (s) => s.every(([, st]) => st !== 'active'),
      'both worktrees to be released',
    );
    expect(Object.fromEntries(statuses)).toEqual({ [t1.task_id]: 'preserved', [t2.task_id]: 'released' });
    const pruned = await cli(['--project', dir, 'worktrees', 'prune']);
    expect(pruned.stdout, pruned.stdout + pruned.stderr).toContain('Removed 1');
    expect(td.daemon.state.q.worktreeForTask(t1.task_id)?.status).toBe('preserved');
    expect(await deterministicGit(dir).run(['branch', '--list', `friday/${t2.task_id}`])).not.toBe('');
  });
});

describe('a session started in a task worktree', () => {
  it('registers that checkout, claims only its task, writes only there, and gets its context', async () => {
    const td = await project();
    const dir = ws().projectDir;
    const task = await createTask(td, 'checkout change', { ready: true });
    const other = await createTask(td, 'another change', { ready: true });
    const made = await cli(['--project', dir, 'task', 'worktree', task.task_id]);
    expect(made.code, made.stderr).toBe(0);
    const tree = td.daemon.state.q.worktreeForTask(task.task_id) as WorktreeView;
    expect(made.stdout).toContain(tree.path);

    const pid = 4343;
    const mcp = await startMcp(ws(), {
      CLAUDE_PROJECT_DIR: tree.path,
      FRIDAY_AGENT: 'dev-2',
      CLAUDE_CODE_SESSION_ID: 'sess-wt',
      FRIDAY_HOST_PID: String(pid),
    });
    await eventually(
      () => mcp.call('friday_whoami'),
      (r) => (r.structured.daemon as { reachable?: boolean } | undefined)?.reachable === true,
      'the session to register',
    );
    const daemon = { url: td.url, projectId: td.project.project_id, token: td.daemon.tokens.bootstrap };
    const hook = (event: string, extra: Record<string, unknown>) =>
      postHook(
        daemon,
        event,
        { session_id: 'sess-wt', cwd: tree.path, hook_event_name: event, ...extra },
        { claudePid: pid },
      );
    const started = await hook('SessionStart', { source: 'startup' });
    expect(started.status, JSON.stringify(started.body)).toBe(200);

    const wrong = await mcp.call('friday_task_claim', { task_id: other.task_id });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain('works in the worktree of');
    const claim = await mcp.call('friday_task_claim', { task_id: task.task_id });
    expect(claim.isError, claim.text).toBe(false);
    const run = td.daemon.state.q.run((await taskOf(td, task.task_id)).current_run_id as string);
    expect(run.execution_root?.toLowerCase()).toBe(tree.path.toLowerCase());

    const edit = (file: string) =>
      hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: file, old_string: 'a', new_string: 'b' } });
    expect((await edit(path.join(tree.path, 'src', 'shared.ts'))).body.hook_output).toBeNull();
    const intoMain = (await edit(path.join(dir, 'src', 'shared.ts'))).body.hook_output as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(intoMain.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(intoMain.hookSpecificOutput.permissionDecisionReason).toContain('outside the project');
    const runtime = (
      await hook('PreToolUse', {
        tool_name: 'Read',
        tool_input: { file_path: path.join(dir, '.friday', 'run', 'daemon.json') },
      })
    ).body.hook_output as { hookSpecificOutput: { permissionDecision: string } };
    expect(runtime.hookSpecificOutput.permissionDecision).toBe('deny');

    // Its context is about its own checkout.
    const packet = await td.operator.post<{ sections: { kind: string; content: string }[] }>(
      td.operator.projectPath('/context/compile'),
      { task_id: task.task_id, purpose: 'check' },
    );
    expect(packet.sections.find((s) => s.kind === 'repo.head')?.content).toContain(`friday/${task.task_id}`);

    // A session in the main checkout cannot take over the task whose work lives in the worktree.
    const mainSession = await startMcp(ws(), {
      FRIDAY_AGENT: 'dev-3',
      CLAUDE_CODE_SESSION_ID: 'sess-main',
      FRIDAY_HOST_PID: '4444',
    });
    await eventually(
      () => mainSession.call('friday_whoami'),
      (r) => (r.structured.daemon as { reachable?: boolean } | undefined)?.reachable === true,
      'the main session to register',
    );
    const mainStart = await postHook(
      daemon,
      'SessionStart',
      { session_id: 'sess-main', cwd: dir, hook_event_name: 'SessionStart', source: 'startup' },
      { claudePid: 4444 },
    );
    expect(mainStart.status, JSON.stringify(mainStart.body)).toBe(200);
    const handed = await mcp.call('friday_task_release', { reason: 'handoff', note: 'over to the next session' });
    expect(handed.isError, handed.text).toBe(false);
    expect((await taskOf(td, task.task_id)).status).toBe('READY');
    const takeover = await mainSession.call('friday_task_claim', { task_id: task.task_id });
    expect(takeover.isError).toBe(true);
    expect(takeover.text).toContain('start a session there');
  });
});
