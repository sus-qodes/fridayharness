/**
 * Shared-checkout attempt attribution & verification (Fix 1 regression suite).
 *
 * Reproduces read-only verification wrongly attributing pre-existing generated setup files and
 * user-owned dirty files in a shared checkout to a managed agent attempt, and verifies all edge
 * cases around attempt-local baseline diffs, missed writes/deletions, retries, older runs with
 * no baseline, unavailable baselines, and the first-write worktree gate.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexAdapter } from '@friday/adapter-codex';
import { GenericHarnessClient } from '@friday/adapter-generic';
import { GitRoot } from '@friday/git';
import type { TaskView, VerificationView } from '@friday/protocol';
import { deterministicGit, useTestWorkspace } from '@friday/test-support';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
import { TEST_HOST_MODELS } from '../helpers/fake-harness.js';

const ws = useTestWorkspace();
let savedStateDir: string | undefined;
beforeEach(() => {
  savedStateDir = process.env.FRIDAY_STATE_DIR;
  process.env.FRIDAY_STATE_DIR = ws().stateDir;
});
afterEach(() => {
  vi.restoreAllMocks();
  if (savedStateDir === undefined) delete process.env.FRIDAY_STATE_DIR;
  else process.env.FRIDAY_STATE_DIR = savedStateDir;
});

const FAKE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'codex',
  'fake-app-server.mjs',
);

const PAST_MS = Date.now() - 120_000;

function seedDirtyCheckout(dir: string) {
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'app.ts'), "export const formatInr = (n: number) => 'Rs ' + String(n);\n");
  writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"name":"clean"}\n');
}

function addPrelaunchDirt(dir: string) {
  // User-owned tracked dirt and user-owned untracked dirt present before launch.
  writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"name":"dirty-before-launch"}\n');
  const userNote = path.join(dir, 'user-notes.txt');
  writeFileSync(userNote, 'local notes before launch\n');
  const past = new Date(PAST_MS);
  utimesSync(userNote, past, past);

  // Generated Friday setup files present in the shared checkout (without global ignore rules).
  for (const rel of [
    '.agents/hooks.json',
    '.agents/mcp_config.json',
    '.agents/skills/friday/SKILL.md',
    '.agents/.friday/harness/hook.mjs',
    '.agents/.friday/harness/launch-mcp.mjs',
    '.friday/harness/codex/launch-mcp.mjs',
    'AGENTS.md',
  ]) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, `generated ${rel}\n`);
  }
}

function startCodex(
  td: TestDaemon,
  agentKey: string,
  turns: Record<string, unknown>[][],
  opts: { harnessKey?: string; dir?: string } = {},
) {
  const dir = opts.dir ?? path.join(ws().root, `codex-${agentKey}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  const scriptFile = path.join(dir, 'script.json');
  writeFileSync(scriptFile, JSON.stringify({ model: 'gpt-fake', turns }));
  const log = path.join(dir, 'log.jsonl');
  const work = path.join(dir, 'work');
  const adapter = new CodexAdapter({
    bootstrap: td.bootstrap,
    projectId: td.project.project_id,
    agentKey,
    role: 'developer',
    host: { command: process.execPath, args: [FAKE], version: '0.162.1' },
    hostEnv: { ...process.env, FAKE_CODEX_SCRIPT: scriptFile, FAKE_CODEX_LOG: log, FAKE_CODEX_WORK: work },
    sandbox: 'workspace-write',
    ...(opts.harnessKey ? { harnessKey: opts.harnessKey } : {}),
  });
  ws().track({ close: () => adapter.close() });
  const entries = (): Record<string, unknown>[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];
  return { adapter, dir, entries };
}

async function eventually<T>(fn: () => T | Promise<T>, ok: (v: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function assignTask(
  td: TestDaemon,
  agentKey: string,
  opts: { kind?: TaskView['kind']; write?: string[]; summary?: string } = {},
): Promise<TaskView> {
  const t = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
    summary: opts.summary ?? 'Inspect project formatting rules',
    kind: opts.kind ?? 'research',
    scope: { write: opts.write ?? [], read: ['src/**'] },
    ready: true,
  });
  await td.operator.post(td.operator.projectPath(`/tasks/${t.task_id}/assign`), { agent_key: agentKey });
  return t;
}

const rulesOf = (v: VerificationView) =>
  (v.checks.find((c) => c.name === 'friday.diff')?.details?.findings ?? []).map((f) => f.rule);

describe('shared-checkout attribution and verification', () => {
  it('attributes zero changes for a clean read-only managed run on a dirty checkout with setup files', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const dir = ws().projectDir;
    seedDirtyCheckout(dir);
    await deterministicGit(dir, { startEpoch: 1_767_226_000 }).commitAll('add source and lockfile');
    addPrelaunchDirt(dir);

    const c = startCodex(td, 'cx-ro', [
      [
        { op: 'friday', tool: 'friday_whoami', args: {} },
        { op: 'final', status: 'completed', summary: 'inspected formatInr contract', changed_paths: [] },
      ],
    ]);
    await c.adapter.start();

    const task = await assignTask(td, 'cx-ro', { kind: 'research', write: [] });
    await eventually(
      () => td.daemon.state.q.task(td.project.project_id, task.task_id).status,
      (s) => s === 'READY_FOR_VERIFICATION',
      'read-only claim',
    );

    const runId = td.daemon.state.q.task(td.project.project_id, task.task_id).current_run_id as string;
    const run = td.daemon.state.q.run(runId);
    expect((run.claim as { changed_paths: string[] }).changed_paths).toEqual([]);
    expect(run.observed_paths).toEqual([]);
    expect(td.daemon.state.q.runBaseline(runId)?.status).toBe('ready');

    const verified = await td.operator.post<{ task: TaskView; verification: VerificationView }>(
      td.operator.projectPath(`/tasks/${task.task_id}/verify`),
      {},
    );
    expect(verified.task.status, JSON.stringify(verified.verification.checks)).toBe('COMPLETED');
    const diff = verified.verification.checks.find((ck) => ck.name === 'friday.diff');
    expect(diff?.status).toBe('PASSED');
    expect(diff?.summary).toContain('0 changed file(s)');
  });

  it('denies explicit writes on read-only runs (preserving the worktree gate) and catches missed writes, dirty edits, protected edits, and deletions', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const dir = ws().projectDir;
    seedDirtyCheckout(dir);
    await deterministicGit(dir, { startEpoch: 1_767_226_000 }).commitAll('add source and lockfile');
    addPrelaunchDirt(dir);

    const c = startCodex(td, 'cx-write', [
      [
        // 1. Explicit fileChange is denied by Friday's worktree/read-only gate before hitting disk.
        { op: 'write', path: 'src/denied.ts', text: 'export const denied = true;\n' },
        // 2. Unmediated / adapter-missed changes via read-looking commands:
        // - new file added
        { op: 'command', command: 'git status', write: { path: 'src/evil.ts', text: 'export const evil = 1;\n' } },
        // - tracked file edited
        { op: 'command', command: 'git status', write: { path: 'src/app.ts', text: 'export const edited = 1;\n' } },
        // - already-dirty tracked file edited further
        {
          op: 'command',
          command: 'git status',
          write: { path: 'package-lock.json', text: '{"lockfileVersion":3,"name":"changed-again"}\n' },
        },
        // - pre-existing untracked dirty file edited with mtime preserved in the past
        {
          op: 'command',
          command: 'git status',
          write: { path: 'user-notes.txt', text: 'modified untracked!\n', mtimeMs: PAST_MS },
        },
        // - pre-existing protected file edited
        { op: 'command', command: 'git status', write: { path: '.agents/hooks.json', text: '{"hijacked":true}\n' } },
        // - pre-existing file deleted (missed by adapter)
        { op: 'command', command: 'git status', remove: '.friday/harness/codex/launch-mcp.mjs' },
        { op: 'final', status: 'completed', summary: 'claimed read-only', changed_paths: [] },
      ],
    ]);
    await c.adapter.start();

    const task = await assignTask(td, 'cx-write', { kind: 'research', write: [] });
    await eventually(
      () => td.daemon.state.q.task(td.project.project_id, task.task_id).status,
      (s) => s === 'READY_FOR_VERIFICATION',
      'claim after missed writes',
    );

    // Explicit write was refused by first-write worktree gate.
    const approval = c.entries().find((e) => e.approval === 'fileChange');
    expect(approval?.answer).toEqual({ decision: 'decline' });
    expect(existsSync(path.join(dir, 'src', 'denied.ts'))).toBe(false);

    // Claim includes ONLY the actual changed/deleted paths — never untouched setup files like AGENTS.md or .agents/mcp_config.json.
    const runId = td.daemon.state.q.task(td.project.project_id, task.task_id).current_run_id as string;
    const claim = td.daemon.state.q.run(runId).claim as { changed_paths: string[] };
    expect(claim.changed_paths.sort()).toEqual([
      '.agents/hooks.json',
      '.friday/harness/codex/launch-mcp.mjs',
      'package-lock.json',
      'src/app.ts',
      'src/evil.ts',
      'user-notes.txt',
    ]);
    expect(claim.changed_paths).not.toContain('AGENTS.md');
    expect(claim.changed_paths).not.toContain('.agents/mcp_config.json');

    const verified = await td.operator.post<{ task: TaskView; verification: VerificationView }>(
      td.operator.projectPath(`/tasks/${task.task_id}/verify`),
      {},
      { timeoutMs: 120_000 },
    );
    expect(verified.task.status).toBe('FAILED');
    const diff = verified.verification.checks.find((ck) => ck.name === 'friday.diff');
    expect(diff?.status).toBe('FAILED');
    expect(rulesOf(verified.verification)).toEqual(
      expect.arrayContaining(['diff.protected', 'diff.read_only', 'diff.read_only_task']),
    );
    const protectedPaths = diff?.details?.findings?.find((f) => f.rule === 'diff.protected')?.paths ?? [];
    const readOnlyPaths = diff?.details?.findings?.find((f) => f.rule === 'diff.read_only')?.paths ?? [];
    const readOnlyTaskPaths = diff?.details?.findings?.find((f) => f.rule === 'diff.read_only_task')?.paths ?? [];
    expect(protectedPaths.sort()).toEqual(['.agents/hooks.json', '.friday/harness/codex/launch-mcp.mjs']);
    expect(readOnlyPaths.sort()).toEqual(['package-lock.json', 'src/app.ts', 'src/evil.ts', 'user-notes.txt']);
    expect(readOnlyTaskPaths.sort()).toEqual([
      '.agents/hooks.json',
      '.friday/harness/codex/launch-mcp.mjs',
      'package-lock.json',
      'src/app.ts',
      'src/evil.ts',
      'user-notes.txt',
    ]);
  });

  it('attributes genuine scoped changes over a dirty shared checkout and cleans up on retry', async () => {
    const td = await startTestDaemon(ws(), {
      git: true,
      legacyWorkspace: true,
      extraConfig: '\nworktrees:\n  mode: off\n',
      brain: false,
    });
    const dir = ws().projectDir;
    seedDirtyCheckout(dir);
    await deterministicGit(dir, { startEpoch: 1_767_226_000 }).commitAll('add source and lockfile');
    addPrelaunchDirt(dir);

    const c = startCodex(td, 'cx-shared', [
      // Attempt 1: modifies outside scope (`user-notes.txt`) -> fails verification.
      [
        { op: 'command', command: 'git status', write: { path: 'user-notes.txt', text: 'edited on attempt 1\n' } },
        { op: 'final', status: 'completed', summary: 'bad edit', changed_paths: [] },
      ],
      // Attempt 2 (retry): makes only the legitimate in-scope write (`src/feature.ts`) -> passes cleanly.
      [
        { op: 'write', path: 'src/feature.ts', text: 'export const ok = true;\n' },
        { op: 'command', command: 'node --test' },
        {
          op: 'final',
          status: 'completed',
          summary: 'wrote feature',
          changed_paths: ['src/feature.ts'],
          checks: [{ name: 'tests', outcome: 'passed' }],
        },
      ],
    ]);
    await c.adapter.start();

    const task = await assignTask(td, 'cx-shared', {
      kind: 'implementation',
      write: ['src/**'],
      summary: 'Add feature',
    });
    await eventually(
      () => td.daemon.state.q.task(td.project.project_id, task.task_id).status,
      (s) => s === 'READY_FOR_VERIFICATION',
      'attempt 1 claim',
    );
    const v1 = await td.operator.post<{ task: TaskView; verification: VerificationView }>(
      td.operator.projectPath(`/tasks/${task.task_id}/verify`),
      {},
      { timeoutMs: 120_000 },
    );
    expect(v1.task.status).toBe('FAILED');
    // Revert attempt 1 edit (leaving original pre-existing dirt intact), rework and retry.
    writeFileSync(path.join(dir, 'user-notes.txt'), 'local notes before launch\n');
    await td.operator.post(td.operator.projectPath(`/tasks/${task.task_id}/rework`), { reason: 'retry clean' });

    await td.operator.post(td.operator.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: 'cx-shared' });
    await eventually(
      () => {
        const t = td.daemon.state.q.task(td.project.project_id, task.task_id);
        return t.status === 'READY_FOR_VERIFICATION' && t.current_run_id !== v1.verification.run_id;
      },
      Boolean,
      'attempt 2 claim',
    );

    const run2Id = td.daemon.state.q.task(td.project.project_id, task.task_id).current_run_id as string;
    const run2 = td.daemon.state.q.run(run2Id);
    const run2Baseline = td.daemon.state.q.runBaseline(run2Id);
    expect(run2Baseline?.status, JSON.stringify({ claim: run2.claim, run2Baseline })).toBe('ready');
    expect(
      (run2.claim as { changed_paths: string[] }).changed_paths,
      JSON.stringify({ claim: run2.claim, entries: c.entries() }),
    ).toEqual(['src/feature.ts']);

    const v2 = await td.operator.post<{ task: TaskView; verification: VerificationView }>(
      td.operator.projectPath(`/tasks/${task.task_id}/verify`),
      {},
      { timeoutMs: 120_000 },
    );
    expect(v2.task.status, JSON.stringify(v2.verification.checks)).toBe('COMPLETED');
    expect(v2.verification.checks.find((ck) => ck.name === 'friday.diff')?.summary).toContain('1 changed file(s)');
  });

  it('handles older runs with no baseline without misattributing dirt, and fails unavailable baselines actionably', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const dir = ws().projectDir;
    seedDirtyCheckout(dir);
    await deterministicGit(dir, { startEpoch: 1_767_226_000 }).commitAll('add source and lockfile');
    addPrelaunchDirt(dir);

    // Case A: Older run created without baseline_json (`baseline === null`).
    const legacyHarness = new GenericHarnessClient(td.bootstrap, {
      harness_key: 'legacy-spawn-harness',
      vendor: 'codex',
      name: 'Codex Legacy',
      attach_mode: 'spawn',
      project_id: td.project.project_id,
      capabilities: { task_start: true, model_control: 'set', models: TEST_HOST_MODELS },
      enforcement_level: 'L1',
      agent_key: 'cx-legacy',
      role: 'developer',
    });
    const reg = await legacyHarness.register();
    const olderTask = await assignTask(td, 'cx-legacy', { kind: 'research', write: [] });
    // Simulate a legacy poller that directly drains outbox on state without rpc harness.poll baseline capture.
    const msg = td.daemon.state.pollOutbox(td.project.project_id, reg.harness_id, 10)[0];
    if (!msg) throw new Error('expected task.start message in outbox');
    expect(msg.method).toBe('task.start');
    const olderRunId = (msg.params as { run_id?: string }).run_id as string;
    await legacyHarness.ack([{ message_id: msg.message_id, accepted: true }]);
    await legacyHarness.reportResult({
      task_id: olderTask.task_id,
      run_id: olderRunId,
      status: 'completed_claim',
      summary: 'older run with no baseline',
      changed_paths: [],
      checks: [],
      notes: [],
    });
    expect(td.daemon.state.q.runBaseline(olderRunId)).toBeNull();
    const legacyVer = await td.operator.post<{ task: TaskView; verification: VerificationView }>(
      td.operator.projectPath(`/tasks/${olderTask.task_id}/verify`),
      {},
      { timeoutMs: 120_000 },
    );
    expect(legacyVer.task.status).toBe('COMPLETED');
    expect(rulesOf(legacyVer.verification)).toContain('diff.baseline_missing');
    expect(rulesOf(legacyVer.verification)).not.toContain('diff.read_only');
    expect(rulesOf(legacyVer.verification)).not.toContain('diff.protected');

    // Case B: Managed run whose pre-run baseline capture was unavailable -> verification fails actionably.
    const origContentTree = GitRoot.prototype.contentTree;
    let tripped = false;
    vi.spyOn(GitRoot.prototype, 'contentTree').mockImplementation(async function (this: GitRoot) {
      if (!tripped) {
        tripped = true;
        throw new Error('git index lock unavailable for snapshot');
      }
      return origContentTree.apply(this);
    });

    const c = startCodex(td, 'cx-unavail', [
      [{ op: 'final', status: 'completed', summary: 'checked', changed_paths: [] }],
    ]);
    await c.adapter.start();
    const unavailTask = await assignTask(td, 'cx-unavail', { kind: 'research', write: [] });
    await eventually(
      () => td.daemon.state.q.task(td.project.project_id, unavailTask.task_id).status,
      (s) => s === 'READY_FOR_VERIFICATION',
      'unavailable-baseline claim',
    );
    const unavailRunId = td.daemon.state.q.task(td.project.project_id, unavailTask.task_id).current_run_id as string;
    expect(td.daemon.state.q.runBaseline(unavailRunId)).toMatchObject({
      status: 'unavailable',
      reason: 'git index lock unavailable for snapshot',
    });

    const unavailVer = await td.operator.post<{ task: TaskView; verification: VerificationView }>(
      td.operator.projectPath(`/tasks/${unavailTask.task_id}/verify`),
      {},
      { timeoutMs: 120_000 },
    );
    expect(unavailVer.task.status).toBe('FAILED');
    expect(rulesOf(unavailVer.verification)).toContain('diff.baseline_unavailable');
    const finding = unavailVer.verification.checks
      .find((ck) => ck.name === 'friday.diff')
      ?.details?.findings?.find((f) => f.rule === 'diff.baseline_unavailable');
    expect(finding?.message).toContain('--result passed|failed');
    expect(finding?.paths.length).toBeGreaterThan(0);
  });

  it('keeps isolated worktree verification intact for writable tasks on a dirty checkout', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const dir = ws().projectDir;
    seedDirtyCheckout(dir);
    await deterministicGit(dir, { startEpoch: 1_767_226_000 }).commitAll('add source and lockfile');
    addPrelaunchDirt(dir);

    const c = startCodex(td, 'cx-wt', [
      [
        { op: 'write', path: 'src/wt-only.ts', text: 'export const wt = 1;\n' },
        { op: 'command', command: 'node --test' },
        {
          op: 'final',
          status: 'completed',
          summary: 'wrote in worktree',
          changed_paths: ['src/wt-only.ts'],
          checks: [{ name: 'tests', outcome: 'passed' }],
        },
      ],
    ]);
    await c.adapter.start();

    const task = await assignTask(td, 'cx-wt', {
      kind: 'implementation',
      write: ['src/**'],
      summary: 'Worktree write',
    });
    await eventually(
      () => td.daemon.state.q.task(td.project.project_id, task.task_id).status,
      (s) => s === 'READY_FOR_VERIFICATION',
      'worktree claim',
    );

    const runId = td.daemon.state.q.task(td.project.project_id, task.task_id).current_run_id as string;
    const run = td.daemon.state.q.run(runId);
    expect(run.branch_ref).toBeTruthy();
    expect(existsSync(path.join(dir, 'src', 'wt-only.ts'))).toBe(false);
    expect((run.claim as { changed_paths: string[] }).changed_paths).toEqual(['src/wt-only.ts']);

    const verified = await td.operator.post<{ task: TaskView; verification: VerificationView }>(
      td.operator.projectPath(`/tasks/${task.task_id}/verify`),
      {},
      { timeoutMs: 120_000 },
    );
    expect(verified.task.status).toBe('COMPLETED');
    // Unchanged main-checkout dirty file stayed untouched.
    expect(readFileSync(path.join(dir, 'user-notes.txt'), 'utf8')).toBe('local notes before launch\n');
    rmSync(path.join(dir, 'src', 'wt-only.ts'), { force: true });
  });
});
