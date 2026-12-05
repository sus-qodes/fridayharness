/**
 * `tool.check` (ADR-0032 §4): a spawn adapter asks Friday before its host acts, and gets the same
 * judgment Claude Code's hooks get, for the task its session holds. Where a human decides, one
 * pending approval is recorded and the action passes once it is granted, for one use.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TaskStartParams, TaskView } from '@friday/protocol';
import { FakeClock, useTestWorkspace } from '@friday/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cli } from '../helpers/cli.js';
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

async function running(td: TestDaemon, agent: string, write: string[]) {
  const h = await FakeHarness.connect(td, { agentKey: agent, role: 'backend' });
  const t = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
    summary: `work of ${agent}`,
    scope: { write, read: [] },
    ready: true,
  });
  await td.operator.post(td.operator.projectPath(`/tasks/${t.task_id}/assign`), { agent_key: agent });
  const start = (await h.waitFor('task.start', 30_000)).params as TaskStartParams;
  for (let i = 0; i < 200; i++) {
    if (td.daemon.state.q.task(td.project.project_id, t.task_id).status === 'RUNNING') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  return { h, task: td.daemon.state.q.task(td.project.project_id, t.task_id), start };
}

const PS = '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command';

describe('tool.check', () => {
  it("judges a spawn adapter's host actions as the hooks judge Claude Code's, and asks a human once", async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const dir = ws().projectDir;
    const pid = td.project.project_id;
    const { h, task, start } = await running(td, 'cx-1', ['src/**']);
    const check = (tool: string, action: Record<string, unknown>) =>
      h.client.call('tool.check', { tool, action: action as never });

    // Writes inside the scope pass; outside it a person is asked for that file (2026-11-18), and
    // Friday's protected files are refused.
    expect(await check('fileChange', { kind: 'write', paths: ['src/a.ts'] })).toMatchObject({
      decision: 'allow',
      approval_id: null,
    });
    const outside = await check('fileChange', { kind: 'write', paths: ['docs/x.md'] });
    expect(outside).toMatchObject({ decision: 'ask', rule: 'write.outside_scope' });
    expect(outside.approval_id).toMatch(/^apr_/);
    expect((await check('fileChange', { kind: 'write', paths: ['.friday/config.yaml'] })).decision).toBe('deny');
    // A host's absolute path into its checkout is the same file.
    expect(
      (await check('fileChange', { kind: 'write', paths: [`${start.working_directory}/src/b.ts`] })).decision,
    ).toBe('allow');

    // The command inside the host's shell wrapper is what is judged.
    expect((await check('commandExecution', { kind: 'command', command: `${PS} 'node --test'` })).decision).toBe(
      'allow',
    );
    expect(
      await check('commandExecution', {
        kind: 'command',
        command: `${PS} 'node --test; Remove-Item -Recurse src'`,
      }),
    ).toMatchObject({ decision: 'ask', rule: 'command.fs.destructive' });
    expect((await check('commandExecution', { kind: 'command', command: `${PS} 'git push'` })).decision).toBe('deny');
    // How Codex reads on Windows (the M8a live check): PowerShell blocks of reads pass, and a read of
    // Friday's protected files inside one does not.
    const inspect = `${PS} 'Get-ChildItem src | Select-Object FullName; if (Test-Path src/a.ts) { Get-Content src/a.ts }'`;
    expect((await check('commandExecution', { kind: 'command', command: inspect })).decision).toBe('allow');
    expect(
      (
        await check('commandExecution', {
          kind: 'command',
          command: `${PS} 'if (Test-Path .friday/run/daemon.json) { Get-Content .friday/run/daemon.json }'`,
        })
      ).decision,
    ).toBe('deny');

    // A human decides a commit: one pending approval, whichever number of times it is asked.
    const commit = { kind: 'command', command: `${PS} 'git commit -m wip'` };
    const asked = await check('commandExecution', commit);
    expect(asked).toMatchObject({ decision: 'ask', rule: 'command.git.mutate' });
    expect(asked.approval_id).toMatch(/^apr_/);
    expect((await check('commandExecution', commit)).approval_id).toBe(asked.approval_id);
    const pending = td.daemon.state.q.approvals(pid, 'pending').filter((a) => a.capability === 'shell.git.commit');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ task_id: task.task_id, run_id: start.run_id });
    // Granted, it lets the same action through once.
    expect((await cli(['--project', dir, 'approve', asked.approval_id as string])).code).toBe(0);
    expect(await check('commandExecution', commit)).toMatchObject({ decision: 'allow', rule: 'command.approved' });
    const again = await check('commandExecution', commit);
    expect(again.decision).toBe('ask');
    expect(again.approval_id).not.toBe(asked.approval_id);

    // Every decision is recorded with the host's name for the tool.
    const evaluated = td.daemon.state.store
      .readByRef(pid, 'task', task.task_id)
      .filter((e) => e.type === 'policy.evaluated')
      .map((e) => (e.payload as { tool: string }).tool);
    expect(new Set(evaluated)).toEqual(new Set(['fileChange', 'commandExecution']));

    // A session judges only for the task it holds.
    await expect(
      h.client.call('tool.check', {
        task_id: 'task_00000000000000000000000000',
        tool: 'fileChange',
        action: { kind: 'write', paths: ['src/a.ts'] },
      }),
    ).rejects.toThrow(/not a task this session holds/);
    await h.close();
  });

  it.each([0, 1])(
    'renews an unanswered approval %s ms after its expiry without reusing the expired request',
    async (late) => {
      const clock = new FakeClock(new Date().toISOString());
      const td = await startTestDaemon(ws(), { git: true, brain: false, clock });
      const { h, task, start } = await running(td, 'cx-1', ['src/**']);
      const pid = td.project.project_id;
      const check = () =>
        h.client.call('tool.check', {
          tool: 'commandExecution',
          action: { kind: 'command', command: 'git commit -m wip' },
        });
      const first = await check();
      expect(first).toMatchObject({ decision: 'ask', rule: 'command.git.mutate' });
      expect(first.approval_id).toMatch(/^apr_/);
      clock.advance(3_600_000 - 1);
      await h.client.heartbeat();
      expect((await check()).approval_id).toBe(first.approval_id);
      clock.advance(1 + late);
      await h.client.heartbeat();
      const renewed = await check();
      expect(renewed).toMatchObject({ decision: 'ask', rule: 'command.git.mutate' });
      expect(renewed.approval_id).toMatch(/^apr_/);
      expect(renewed.approval_id).not.toBe(first.approval_id);
      expect((await check()).approval_id).toBe(renewed.approval_id);
      const pending = td.daemon.state.q.approvals(pid, 'pending');
      expect(pending).toHaveLength(2);
      expect(pending.find((a) => a.approval_id === renewed.approval_id)).toMatchObject({
        task_id: task.task_id,
        run_id: start.run_id,
        expires_at: new Date(clock.nowMs() + 3_600_000).toISOString(),
      });
      expect(() =>
        td.daemon.state.decideApproval(pid, { kind: 'human', id: 'operator' }, first.approval_id as string, true),
      ).toThrow(/approval request expired/);
      await h.client.update({
        task_id: task.task_id,
        run_id: start.run_id,
        status: 'waiting',
        waiting_reason: 'human_approval',
        note: 'waiting for the fresh request',
      });
      expect(td.daemon.state.q.task(pid, task.task_id).status).toBe('WAITING');
      expect((await cli(['--project', ws().projectDir, 'approve', renewed.approval_id as string])).code).toBe(0);
      expect(
        td.daemon.state.db
          .prepare("SELECT COUNT(*) AS n FROM outbox_messages WHERE run_id = ? AND method = 'task.resume'")
          .get<{ n: number }>(start.run_id)?.n,
      ).toBe(1);
      await h.waitFor('task.resume');
      await expect.poll(() => td.daemon.state.q.task(pid, task.task_id).status).toBe('RUNNING');
      expect(await check()).toMatchObject({ decision: 'allow', rule: 'command.approved' });
      expect((await check()).approval_id).not.toBe(renewed.approval_id);
      await h.close();
    },
  );

  it('asks a human before a printed value is written into a file (review M8-R01)', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const { h, start } = await running(td, 'cx-1', ['src/**']);
    const check = (command: string) =>
      h.client.call('tool.check', { tool: 'commandExecution', action: { kind: 'command', command } });
    // As Claude Code's PowerShell tool passes it, and as Codex wraps it.
    for (const command of ["'review redirection' > outside.txt", `${PS} "'review redirection' > outside.txt"`]) {
      expect(await check(command), command).toMatchObject({ decision: 'ask', rule: 'command.file.write' });
    }
    // Printed or thrown away, it still passes.
    expect((await check("'review redirection' > $null")).decision).toBe('allow');
    expect((await check(`${PS} "'--- done'"`)).decision).toBe('allow');

    // What the host does with Friday's answer: it runs the command only when Friday allows it.
    if (process.platform === 'win32') {
      const command = "'review redirection' > outside.txt";
      const verdict = await check(command);
      if (verdict.decision === 'allow') {
        const { spawnSync } = await import('node:child_process');
        spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
          cwd: start.working_directory,
          stdio: 'ignore',
        });
      }
      const { existsSync } = await import('node:fs');
      const path = await import('node:path');
      expect(existsSync(path.join(start.working_directory, 'outside.txt'))).toBe(false);
    }
    await h.close();
  });

  it('refuses a write another task holds the reservation of, as the hooks do', async () => {
    const td = await startTestDaemon(ws(), {
      git: true,
      brain: false,
      extraConfig: 'reservations:\n  mode: hybrid\n  required: ["shared/api.ts"]\n',
    });
    const one = await running(td, 'cx-1', ['shared/**']);
    const two = await running(td, 'cx-2', ['shared/**']);
    const write = (h: FakeHarness) =>
      h.client.call('tool.check', { tool: 'fileChange', action: { kind: 'write', paths: ['shared/api.ts'] } });
    expect((await write(one.h)).decision).toBe('allow');
    expect(await write(two.h)).toMatchObject({ decision: 'deny', rule: 'write.reserved' });
    await one.h.close();
    await two.h.close();
  });

  it('lets only the session that holds the attempt change the task’s files, and anyone read', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const pid = td.project.project_id;
    const { h, task, start } = await running(td, 'cx-1', ['src/**']);
    // A second live session of the same agent resolves to the same agent and task, and is not the
    // attempt: what a host registered beside the one Friday started would be.
    const other = await FakeHarness.connect(td, { agentKey: 'cx-1', role: 'backend', key: 'cx-1-second-session' });
    expect(other.harnessId).not.toBe(h.harnessId);
    expect(td.daemon.state.q.run(start.run_id).harness_id).toBe(h.harnessId);
    const check = (who: FakeHarness, tool: string, action: Record<string, unknown>) =>
      who.client.call('tool.check', { tool, action: action as never });
    const write = { kind: 'write', paths: ['src/a.ts'] };
    const command = { kind: 'command', command: 'node --test' };
    const refused = {
      decision: 'deny',
      rule: 'workspace.worktree_required',
      reason: 'This session does not hold the task’s current attempt.',
      approval_id: null,
    };
    expect(await check(other, 'fileChange', write)).toEqual(refused);
    expect(await check(other, 'commandExecution', command)).toEqual(refused);
    // A command that only reads changes nothing, so it is judged as it always was.
    expect((await check(other, 'commandExecution', { kind: 'command', command: 'git status' })).decision).toBe('allow');
    // The refused write took no reservation and asked nobody.
    expect(td.daemon.state.q.fileReservations(pid, ['active']).filter((r) => r.task_id === task.task_id)).toEqual([]);
    expect(td.daemon.state.q.approvals(pid, 'pending')).toEqual([]);
    // The session the attempt runs in is let through, for the same calls.
    expect((await check(h, 'fileChange', write)).decision).toBe('allow');
    expect((await check(h, 'commandExecution', command)).decision).toBe('allow');
    await other.close();
    await h.close();
  });

  it('sends the session a run worked in back with task.resume', async () => {
    const clock = new FakeClock(new Date().toISOString());
    const td = await startTestDaemon(ws(), { git: true, brain: false, clock });
    const h = await FakeHarness.connect(td, {
      key: 'resuming-host',
      agentKey: 'cx-1',
      onMessage: async () => ({ accepted: true, session_ref: 'thread-0001' }),
    });
    const t = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'resumable',
      ready: true,
    });
    await td.operator.post(td.operator.projectPath(`/tasks/${t.task_id}/assign`), { agent_key: 'cx-1' });
    const start = (await h.waitFor('task.start', 30_000)).params as TaskStartParams;
    expect(start.session_ref).toBeNull();
    for (let i = 0; i < 200; i++) {
      if (td.daemon.state.q.task(td.project.project_id, t.task_id).status === 'RUNNING') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await h.crash();
    clock.advance(31_000);
    td.daemon.tick();
    expect(td.daemon.state.q.task(td.project.project_id, t.task_id).status).toBe('HARNESS_LOST');
    await h.reconnect();
    const resume = (await h.waitFor('task.resume', 30_000)).params as TaskStartParams;
    expect(resume).toMatchObject({ task_id: t.task_id, run_id: start.run_id, session_ref: 'thread-0001' });
    await h.close();
  });

  it("lets an agent run the project's own checks as test runs, and nothing else under their name (plan M14.6)", async () => {
    const td = await startTestDaemon(ws(), {
      git: true,
      brain: false,
      editConfig: (y) =>
        y.replace(
          '  checks: []\n',
          ['  checks:', '    - name: rules', '      command: node', '      args: ["scripts/check.mjs"]', ''].join('\n'),
        ),
    });
    const { h } = await running(td, 'cx-1', ['src/**']);
    const command = (c: string) =>
      h.client.call('tool.check', { tool: 'Bash', action: { kind: 'command', command: c } as never });
    expect(await command('node scripts/check.mjs')).toMatchObject({ decision: 'allow', rule: 'command.test.local' });
    expect(await command('node --test "**/test/*.test.ts" 2>&1 | tail -25; node scripts/check.mjs')).toMatchObject({
      decision: 'allow',
    });
    // Another script, or the check with other arguments, is what it was: a human decides.
    expect((await command('node scripts/check.mjs --fix')).decision).toBe('ask');
    expect((await command('node scripts/deploy.mjs')).decision).toBe('ask');
    await h.close();
  });
});

describe('an approval reaches the agent that asked (2026-11-18)', () => {
  const approvals = (td: TestDaemon) =>
    td.daemon.state.q.approvals(td.project.project_id) as unknown as {
      approval_id: string;
      status: string;
      capability: string;
      target: string | null;
      purpose: string | null;
      reuse: string;
      uses: number;
    }[];
  const inbox = async (h: FakeHarness) =>
    (
      (await h.client.call('message.inbox', { wait_ms: 0, max: 10 })) as {
        items: { subject: string | null; body: string }[];
      }
    ).items;
  const ask = (h: FakeHarness, command: string) =>
    h.client.call('tool.check', { tool: 'commandExecution', action: { kind: 'command', command } as never });

  it('makes one card for one need, tells the working agent of the grant, and lets the command pass', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const dir = ws().projectDir;
    const { h, task } = await running(td, 'cx-1', ['src/**']);

    // The agent tries the command: nobody is at its host, so one request waits for a person.
    const held = await ask(h, 'npm install --no-audit --no-fund 2>&1 | tail -15');
    expect(held.decision).toBe('ask');
    const id = held.approval_id as string;
    // It then asks for the same thing itself, in its own words and under a name of its own.
    const own = await h.client.requestPermission({
      action_class: 'shell.package.install',
      command: 'npm install --no-audit --no-fund',
      justification: 'the new app needs its packages before any check can run',
      ttl_s: 600,
      reuse: 'task',
    });
    // The same request, not a second card: its id comes back, and the card carries the agent's reason.
    expect(own).toMatchObject({ status: 'pending', approval_id: id, capability: 'package.install' });
    expect(own.reason).toContain('you get a message when they decide');
    expect(approvals(td).filter((a) => a.status === 'pending')).toHaveLength(1);
    expect(approvals(td)[0]?.purpose).toContain('the new app needs its packages');
    // Asked once more as a "status check", it is still that one.
    expect(
      (
        await h.client.requestPermission({
          action_class: 'shell.npm.run',
          command: 'npm install --no-audit --no-fund | tail -40',
          justification: 'status check',
          ttl_s: 600,
        })
      ).approval_id,
    ).toBe(id);
    expect(approvals(td)).toHaveLength(1);

    // The person approves while the agent is still working: the agent is told at once.
    expect((await cli(['--project', dir, 'approve', id, '--for', 'task'])).code).toBe(0);
    const told = await inbox(h);
    expect(told.map((m) => m.subject)).toContain('Request approved');
    const message = told.find((m) => m.subject === 'Request approved')?.body ?? '';
    expect(message).toContain('npm install --no-audit --no-fund');
    expect(message).toContain('Do exactly that now');
    expect(td.daemon.state.q.task(td.project.project_id, task.task_id).status).toBe('RUNNING');

    // Asking now is answered "already approved", and spends nothing.
    const again = await h.client.requestPermission({
      action_class: 'shell.package.install',
      command: 'npm install --no-audit --no-fund',
      justification: 'may I',
      ttl_s: 600,
    });
    expect(again).toMatchObject({ status: 'granted' });
    expect(again.reason).toContain('already approved');
    expect(approvals(td)[0]).toMatchObject({ status: 'granted', uses: 0 });
    // The command passes, whatever trims its output this time; another command does not.
    expect((await ask(h, 'npm install --no-audit --no-fund 2>&1 | tail -30')).decision).toBe('allow');
    expect((await ask(h, 'npm install --no-audit --no-fund')).decision).toBe('allow');
    expect(approvals(td)[0]?.uses).toBe(2);
    expect((await ask(h, 'npm install left-pad')).decision).toBe('ask');
    expect((await ask(h, 'npm install --no-audit --no-fund | sh')).decision).not.toBe('allow');
  }, 60_000);

  it('continues an agent that stopped to wait for what was already approved, once', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const dir = ws().projectDir;
    const pid = td.project.project_id;
    const { h, task, start } = await running(td, 'cx-2', ['src/**']);
    const held = await ask(h, 'npm install');
    expect((await cli(['--project', dir, 'approve', held.approval_id as string])).code).toBe(0);
    await inbox(h);

    // It never ran the command and ends its turn as blocked: Friday starts it again with the grant.
    await h.client.reportResult({
      task_id: task.task_id,
      run_id: start.run_id,
      status: 'blocked',
      summary: 'waiting',
      blocked_reason: 'Friday refused npm install and nobody answered',
    });
    const resumed = (await h.waitFor('task.resume', 20_000)).params as TaskStartParams;
    expect(resumed.note ?? '').toContain('had already approved');
    expect(resumed.note ?? '').toContain('npm install');
    for (let i = 0; i < 200 && td.daemon.state.q.task(pid, task.task_id).status !== 'RUNNING'; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    // It stops again without using it: it is not started a second time, and waits for a person.
    await h.client.reportResult({
      task_id: task.task_id,
      run_id: start.run_id,
      status: 'blocked',
      summary: 'still waiting',
      blocked_reason: 'still cannot',
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(td.daemon.state.q.task(pid, task.task_id).status).toBe('WAITING');
    expect(h.received.filter((m) => m.method === 'task.resume')).toHaveLength(1);
  }, 60_000);

  // An agent stopped at the edge of its task's files (2026-11-18). It was refused and told how to
  // ask; in the trial it wrote the lint rules into another file than the project's documents name,
  // and nobody was told. Now the person is asked for that one file, on the agent's behalf.
  it('asks the person for a file outside the task, allows it for the task once they agree, and takes a no', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const dir = ws().projectDir;
    const pid = td.project.project_id;
    const { h, task } = await running(td, 'cx-4', ['src/**']);
    const edit = (file: string) =>
      h.client.call('tool.check', { tool: 'Edit', action: { kind: 'write', paths: [file] } as never });
    const file = 'packages/config/eslint/boundaries.js';

    const first = await edit(file);
    expect(first).toMatchObject({ decision: 'ask', rule: 'write.outside_scope' });
    expect(first.reason).toContain(`${file} is outside the files this task may change (src/**)`);
    // Tried again while it waits: the same card.
    expect((await edit(file)).approval_id).toBe(first.approval_id);
    expect(approvals(td)).toMatchObject([
      { approval_id: first.approval_id, status: 'pending', capability: 'file.write', target: file, reuse: 'task' },
    ]);
    expect(approvals(td)[0]?.purpose).not.toContain('friday_request_permission');
    // The stop is on record for the task, as before.
    expect(
      td.daemon.state.store.readByRef(pid, 'task', task.task_id).filter((e) => e.type === 'scope.violation'),
    ).toHaveLength(2);

    // Allowed: for the rest of the task, not for one edit; the working agent is told.
    expect((await cli(['--project', dir, 'approve', first.approval_id as string])).code).toBe(0);
    expect((await inbox(h)).map((m) => m.subject)).toContain('Request approved');
    expect((await edit(file)).decision).toBe('allow');
    expect((await edit(file)).decision).toBe('allow');
    // That file alone: its neighbour is asked about separately.
    const other = await edit('packages/config/eslint/index.js');
    expect(other.decision).toBe('ask');
    expect(other.approval_id).not.toBe(first.approval_id);

    // A no is taken: the agent is told to do without, and the person is not asked again.
    expect((await cli(['--project', dir, 'reject', other.approval_id as string])).code).toBe(0);
    const after = await edit('packages/config/eslint/index.js');
    expect(after).toMatchObject({ decision: 'deny', rule: 'write.outside_scope', approval_id: null });
    expect(after.reason).toContain('the person said no');
    expect(approvals(td).filter((a) => a.status === 'pending')).toEqual([]);
    // What Friday protects is refused outright, as it was: nobody is asked to open it.
    expect(await edit('.friday/config.yaml')).toMatchObject({ decision: 'deny', approval_id: null });
    expect(await edit('.env')).toMatchObject({ approval_id: null });
    expect((await edit('.env')).decision).not.toBe('allow');
    await h.close();
  }, 60_000);

  it('still refuses a file the project keeps from agents, or that the agent’s team may not change', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    // A policy file of the project gives the agent's team its files; it applies as soon as it is there.
    const policies = path.join(ws().projectDir, '.friday', 'policies');
    mkdirSync(policies, { recursive: true });
    writeFileSync(path.join(policies, 'teams.yaml'), 'teams:\n  backend:\n    write: ["src/**", "docs/**"]\n');
    const { h } = await running(td, 'cx-5', ['src/**']);
    const edit = (file: string) =>
      h.client.call('tool.check', { tool: 'Edit', action: { kind: 'write', paths: [file] } as never });
    // Inside the team's files, outside the task's: the person is asked.
    expect((await edit('docs/notes.md')).decision).toBe('ask');
    // Outside the team's files too: no approval reaches there, so nobody is asked.
    const beyond = await edit('infra/deploy.yaml');
    expect(beyond.decision).toBe('deny');
    expect(beyond.approval_id).toBeNull();
    await h.close();
  }, 60_000);

  it('closes what an attempt asked when the attempt ends, so no card outlives its agent', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: false });
    const { h, task, start } = await running(td, 'cx-3', ['src/**']);
    const held = await ask(h, 'npm install');
    expect(approvals(td).map((a) => a.status)).toEqual(['pending']);
    await h.client.reportResult({
      task_id: task.task_id,
      run_id: start.run_id,
      status: 'completed_claim',
      summary: 'done without it',
      changed_paths: [],
      checks: [],
    });
    expect(approvals(td)).toMatchObject([{ approval_id: held.approval_id, status: 'revoked' }]);
  }, 60_000);
});
