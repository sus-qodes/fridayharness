import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GenericHarnessClient } from '@friday/adapter-generic';
import { createAgentLauncher } from '@friday/cli';
import type {
  AgentHost,
  AgentOptions,
  AgentProcessesView,
  AgentProfile,
  ConversationDetail,
  ConversationSummary,
  UiSnapshot,
} from '@friday/protocol';
import { type TestWorkspace, useTestWorkspace } from '@friday/test-support';
import { describe, expect, it } from 'vitest';
import { connectionRows } from '../../apps/cli/src/hosts.js';
import { signInStanding } from '../../apps/cli/src/sign-in.js';
import { REPO_ROOT } from '../helpers/cli.js';
import { initTestProject, startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
import { codeOf, raw, signIn } from '../helpers/ui.js';

/**
 * The agent launcher (docs/frontend/PLAN.md §5.9, FD-10, FD-24). The child is a scripted adapter
 * injected in place of `friday harness run`, and host detection is faked: no real host can start
 * (LESSONS UI-34).
 */

const ws = useTestWorkspace();
const ADAPTER = path.join(REPO_ROOT, 'tests', 'fixtures', 'scripted-adapter', 'adapter.mjs');
const HOSTS: AgentHost[] = [
  { host: 'codex', found: true, version: '0.0.0-test', supported: true, path: null, reason: null },
  { host: 'claude-code', found: false, version: null, supported: false, path: null, reason: 'not installed (test)' },
];

function launcher(opts: { detectMs?: number; hosts?: AgentHost[]; signIn?: () => string | undefined } = {}) {
  const started: string[][] = [];
  /** The options each child was started with, as the launcher decided them. */
  const ran: AgentOptions[] = [];
  const ext = createAgentLauncher({
    detectHosts: async () => {
      if (opts.detectMs) await new Promise((res) => setTimeout(res, opts.detectMs));
      return opts.hosts ?? HOSTS;
    },
    stopGraceMs: 3000,
    // Never this machine's own sign-in files: what a test gives, or none read.
    signIn: opts.signIn ?? (() => undefined),
    child: (req, ctx) => {
      const args = [
        ADAPTER,
        `http://127.0.0.1:${ctx.port()}`,
        path.join(ctx.privateDir, 'bootstrap.token'),
        ctx.project.project_id,
        req.agent_key,
        req.role,
      ];
      started.push(args);
      ran.push(req.options);
      // No PATH and no host variables: nothing real could be found or started.
      return { command: process.execPath, args, env: { SystemRoot: process.env.SystemRoot ?? '' } };
    },
  });
  return { ext, started, ran };
}

const op = (td: TestDaemon) => td.daemon.tokens.operator;
const processes = async (td: TestDaemon) =>
  (await raw(td, 'GET', td.operator.projectPath('/agent-processes'), { token: op(td) }))
    .json as unknown as AgentProcessesView;
async function until(check: () => Promise<boolean>, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('condition not met in time');
}

describe('the agent launcher', () => {
  it('refuses a second start of the same key while hosts are still being detected (review M9i)', async () => {
    const { ext, started } = launcher({ detectMs: 300 });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const post = () =>
      raw(td, 'POST', td.operator.projectPath('/agent-processes'), {
        token: op(td),
        body: JSON.stringify({ host: 'codex', agent_key: 'dev-1', role: 'developer' }),
      });
    const [a, b] = await Promise.all([post(), post()]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(started).toHaveLength(1);
    expect((await processes(td)).processes.map((p) => p.agent_key)).toEqual(['dev-1']);
  });

  it('starts an agent that registers, keeps its redacted output, and stops it gracefully', async () => {
    const { ext, started } = launcher();
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const hosts = await raw(td, 'GET', td.operator.projectPath('/agent-hosts'), { token: op(td) });
    expect(((hosts.json?.hosts ?? []) as AgentHost[]).map((h) => h.host)).toEqual(['codex', 'claude-code']);
    const r = await raw(td, 'POST', td.operator.projectPath('/agent-processes'), {
      token: op(td),
      body: JSON.stringify({ host: 'codex', agent_key: 'codex-1', role: 'backend', options: { sandbox: 'read-only' } }),
    });
    expect(r.status, r.text).toBe(201);
    expect(started).toHaveLength(1);
    await until(async () =>
      (await td.operator.get<{ agents: { agent_key: string }[] }>(td.operator.projectPath('/agents'))).agents.some(
        (a) => a.agent_key === 'codex-1',
      ),
    );
    await until(async () => (await processes(td)).processes[0]?.log_tail.length === 1);
    const view = await processes(td);
    expect(view.processes[0]).toMatchObject({
      agent_key: 'codex-1',
      host: 'codex',
      role: 'backend',
      status: 'running',
    });
    // The bootstrap token the child printed never reaches the API or the log file.
    const bootstrap = td.daemon.tokens.bootstrap;
    expect(JSON.stringify(view)).not.toContain(bootstrap);
    const log = readFileSync(path.join(ws().projectDir, '.friday', 'logs', 'agents', 'codex-1.log'), 'utf8');
    expect(log).not.toContain(bootstrap);
    expect(view.profiles).toEqual([expect.objectContaining({ agent_key: 'codex-1', autostart: true })]);

    const stop = await raw(td, 'POST', td.operator.projectPath('/agent-processes/codex-1/stop'), {
      token: op(td),
      body: '{}',
    });
    expect(stop.status).toBe(200);
    expect((stop.json?.process as { status: string; exit_code: number } | undefined)?.exit_code).toBe(0);
    expect((await processes(td)).processes[0]?.log_tail.at(-1)).toBe('stopped');
  });

  it('starts a remembered agent again, and forgets it', async () => {
    const { ext, started } = launcher();
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    await raw(td, 'POST', td.operator.projectPath('/agent-processes'), {
      token: op(td),
      body: JSON.stringify({ host: 'codex', agent_key: 'codex-2', role: 'developer', autostart: false }),
    });
    await raw(td, 'POST', td.operator.projectPath('/agent-processes/codex-2/stop'), { token: op(td), body: '{}' });
    const again = await raw(td, 'POST', td.operator.projectPath('/agent-processes/codex-2/start'), {
      token: op(td),
      body: '{}',
    });
    expect(again.status, again.text).toBe(201);
    expect(started).toHaveLength(2);
    const forgot = await raw(td, 'POST', td.operator.projectPath('/agent-processes/codex-2/forget'), {
      token: op(td),
      body: '{}',
    });
    expect(forgot.status).toBe(200);
    expect((await processes(td)).profiles).toEqual([]);
  });

  it('refuses what it must not run', async () => {
    const { ext, started } = launcher();
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const post = (body: unknown, token = op(td)) =>
      raw(td, 'POST', td.operator.projectPath('/agent-processes'), { token, body: JSON.stringify(body) });
    // Options are validated: nothing becomes another command-line option of the host.
    expect((await post({ host: 'codex', agent_key: 'codex-3', options: { sandbox: '--yolo' } })).status).toBe(400);
    expect((await post({ host: 'codex', agent_key: 'codex-3', options: { effort: '-x' } })).status).toBe(400);
    expect((await post({ host: 'codex', agent_key: 'BAD KEY' })).status).toBe(400);
    // Models come from routing.
    expect((await post({ host: 'codex', agent_key: 'codex-3', model: 'gpt-x' })).status).toBe(400);
    // Only the operator class: a bootstrap token is refused (extensions sit outside allow()).
    const boot = await post({ host: 'codex', agent_key: 'codex-3' }, td.daemon.tokens.bootstrap);
    expect(boot.status).toBe(403);
    // A UI session is operator-class and may start agents.
    const token = await signIn(td);
    expect((await raw(td, 'GET', td.operator.projectPath('/agent-processes'), { token })).status).toBe(200);
    // A key a live session already holds is refused, with who holds it.
    expect((await post({ host: 'codex', agent_key: 'codex-4' })).status).toBe(201);
    await until(async () =>
      (await td.operator.get<{ agents: { agent_key: string }[] }>(td.operator.projectPath('/agents'))).agents.some(
        (a) => a.agent_key === 'codex-4',
      ),
    );
    const twice = await post({ host: 'codex', agent_key: 'codex-4' });
    expect(twice.status).toBe(409);
    expect(codeOf(twice)).toBe('COS-2002');
    expect(started).toHaveLength(1);
  });

  it('changes a remembered agent in place: the next start uses the new, what runs keeps the old', async () => {
    const { ext, ran } = launcher();
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const post = (rel: string, body: unknown, token = op(td)) =>
      raw(td, 'POST', td.operator.projectPath(rel), { token, body: JSON.stringify(body) });
    expect(
      (await post('/agent-processes', { host: 'codex', agent_key: 'codex-6', options: { sandbox: 'read-only' } }))
        .status,
    ).toBe(201);
    const changed = await post('/agent-processes/codex-6/update', {
      role: 'backend',
      autostart: false,
      options: { sandbox: 'workspace-write', effort: 'high' },
    });
    expect(changed.status, changed.text).toBe(200);
    // It runs: said, so the interface can tell the person the change waits for the next start.
    expect(changed.json?.running).toBe(true);
    expect(changed.json?.profile).toMatchObject({
      agent_key: 'codex-6',
      host: 'codex',
      role: 'backend',
      autostart: false,
      options: { sandbox: 'workspace-write', effort: 'high' },
    });
    const view = await processes(td);
    expect(view.profiles[0]).toMatchObject({ role: 'backend', autostart: false });
    expect(view.processes[0]).toMatchObject({ role: 'developer', options: { sandbox: 'read-only' } });

    // A part left out is kept; options sent replace the options as a whole.
    const partly = await post('/agent-processes/codex-6/update', { role: 'frontend' });
    expect(partly.json?.profile as AgentProfile).toMatchObject({
      role: 'frontend',
      autostart: false,
      options: { sandbox: 'workspace-write', effort: 'high' },
    });

    // The same rules as a start: nothing becomes another option of the host, host and key stay.
    expect((await post('/agent-processes/codex-6/update', { options: { sandbox: '--yolo' } })).status).toBe(400);
    expect((await post('/agent-processes/codex-6/update', { options: { max_budget_usd: 5 } })).status).toBe(400);
    expect((await post('/agent-processes/codex-6/update', { role: 'Bad Role' })).status).toBe(400);
    expect((await post('/agent-processes/codex-6/update', { host: 'claude-code' })).status).toBe(400);
    expect((await post('/agent-processes/codex-6/update', { agent_key: 'codex-7' })).status).toBe(400);
    expect((await post('/agent-processes/nobody/update', { role: 'backend' })).status).toBe(404);
    expect((await post('/agent-processes/codex-6/update', { role: 'qa' }, td.daemon.tokens.bootstrap)).status).toBe(
      403,
    );
    expect((await processes(td)).profiles[0]).toMatchObject({ role: 'frontend' });

    // Stopped and started again, it runs with what was saved.
    await post('/agent-processes/codex-6/stop', {});
    expect((await post('/agent-processes/codex-6/start', {})).status).toBe(201);
    expect(ran).toEqual([{ sandbox: 'read-only' }, { sandbox: 'workspace-write', effort: 'high' }]);
    expect((await processes(td)).processes[0]).toMatchObject({ role: 'frontend' });
  });

  it('decides a limit nobody set from how the host is signed in, and keeps a person’s own', async () => {
    // The host check says a subscription throughout, and is hours old for all the launcher knows:
    // what counts is the sign-in read when the agent starts.
    let now: string | undefined;
    let n = 0;
    const { ext, ran } = launcher({
      hosts: [
        {
          host: 'claude-code',
          found: true,
          version: '9.9.9-test',
          supported: true,
          path: null,
          reason: null,
          sign_in: 'subscription',
        },
      ],
      signIn: () => now,
    });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const start = async (signIn: string | undefined, options?: AgentOptions) => {
      now = signIn;
      n += 1;
      const key = `claude-${n}`;
      const r = await raw(td, 'POST', td.operator.projectPath('/agent-processes'), {
        token: op(td),
        body: JSON.stringify({
          host: 'claude-code',
          agent_key: key,
          autostart: false,
          ...(options ? { options } : {}),
        }),
      });
      expect(r.status, r.text).toBe(201);
      const view = await processes(td);
      return {
        ran: ran.at(-1),
        shown: view.processes.find((p) => p.agent_key === key)?.options,
        remembered: view.profiles.find((p) => p.agent_key === key)?.options,
      };
    };
    // The Start dialog is told the sign-in of this moment too, not the one of the host check.
    now = 'api_key';
    const listed = await raw(td, 'GET', td.operator.projectPath('/agent-hosts'), { token: op(td) });
    expect(((listed.json?.hosts ?? []) as AgentHost[])[0]?.sign_in).toBe('api_key');
    // A subscription is not charged per attempt: no limit. What is remembered stays undecided, so
    // a later change of sign-in is followed.
    expect(await start('subscription')).toEqual({
      ran: { max_budget_usd: null },
      shown: { max_budget_usd: null },
      remembered: {},
    });
    // Charged per use, or Friday cannot tell: the default limit.
    // (Three of them here: the launcher runs at most eight agents at once.)
    for (const signIn of ['api_key', 'none', undefined]) {
      expect((await start(signIn)).ran, String(signIn)).toEqual({ max_budget_usd: 5 });
    }
    // A person's own choice stands either way.
    expect((await start('subscription', { max_budget_usd: 2 })).ran).toEqual({ max_budget_usd: 2 });
    expect(await start('api_key', { max_budget_usd: null })).toEqual({
      ran: { max_budget_usd: null },
      shown: { max_budget_usd: null },
      remembered: { max_budget_usd: null },
    });
    // A limit raised on an agent that runs shows at once: it is read again at its next attempt,
    // with no restart of the agent.
    const raised = await raw(td, 'POST', td.operator.projectPath('/agent-processes/claude-1/update'), {
      token: op(td),
      body: JSON.stringify({ options: { max_budget_usd: 9 } }),
    });
    expect(raised.json?.running).toBe(true);
    const after = await processes(td);
    expect(after.processes.find((p) => p.agent_key === 'claude-1')?.options).toEqual({ max_budget_usd: 9 });
    expect(after.profiles.find((p) => p.agent_key === 'claude-1')?.options).toEqual({ max_budget_usd: 9 });
  });

  it('stops its agents before the daemon drains, so they disconnect cleanly', async () => {
    const { ext } = launcher();
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    await raw(td, 'POST', td.operator.projectPath('/agent-processes'), {
      token: op(td),
      body: JSON.stringify({ host: 'codex', agent_key: 'codex-5' }),
    });
    await until(async () =>
      (await td.operator.get<{ agents: { agent_key: string }[] }>(td.operator.projectPath('/agents'))).agents.some(
        (a) => a.agent_key === 'codex-5',
      ),
    );
    await raw(td, 'POST', td.operator.projectPath('/daemon/stop'), { token: op(td), body: '{}' });
    await td.daemon.closed;
    // The child was told to stop while the daemon still answered: its disconnect went through.
    const log = readFileSync(path.join(ws().projectDir, '.friday', 'logs', 'agents', 'codex-5.log'), 'utf8');
    expect(log).toContain('disconnected');
    expect(log).not.toContain('disconnect failed');
  });
});

describe('an agent that ends, or does not start, without anyone asking (2026-11-17)', () => {
  type Ended = { agent_key: string; exit_code: number | null; requested?: boolean };
  const exits = (td: TestDaemon) =>
    td.daemon.state.store
      .readSince(td.project.project_id, 0, { types: ['agent.process_exited'], limit: 20 })
      .map((e) => e.payload as Ended);

  it('records whether its end was asked for: a stop is, an agent that ends on its own is not', async () => {
    const asked = launcher();
    const td = await startTestDaemon(ws(), { extensions: [asked.ext] });
    await raw(td, 'POST', td.operator.projectPath('/agent-processes'), {
      token: op(td),
      body: JSON.stringify({ host: 'codex', agent_key: 'codex-1', autostart: false }),
    });
    await until(async () => (await processes(td)).processes[0]?.status === 'running');
    await raw(td, 'POST', td.operator.projectPath('/agent-processes/codex-1/stop'), { token: op(td), body: '{}' });
    expect(exits(td)).toEqual([expect.objectContaining({ agent_key: 'codex-1', requested: true })]);
    await td.daemon.close('test');

    // A child that ends by itself with an error: nobody asked.
    const crashing = createAgentLauncher({
      detectHosts: async () => HOSTS,
      stopGraceMs: 3000,
      signIn: () => undefined,
      child: () => ({
        command: process.execPath,
        args: ['-e', "console.error('boom');process.exit(3)"],
        env: { SystemRoot: process.env.SystemRoot ?? '' },
      }),
    });
    const again = await startTestDaemon(ws(), { initialized: true, extensions: [crashing] });
    const before = exits(again).length;
    await raw(again, 'POST', again.operator.projectPath('/agent-processes'), {
      token: op(again),
      body: JSON.stringify({ host: 'codex', agent_key: 'codex-9', autostart: false }),
    });
    await until(async () => exits(again).length > before);
    expect(exits(again).at(-1)).toMatchObject({ agent_key: 'codex-9', exit_code: 3, requested: false });
    const row = (await processes(again)).processes.find((p) => p.agent_key === 'codex-9');
    expect(row).toMatchObject({ status: 'exited', exit_code: 3 });
    expect(row?.log_tail.join('\n')).toContain('boom');
  }, 60_000);

  it('says so when a remembered agent does not start with Friday', async () => {
    const first = launcher();
    const td = await startTestDaemon(ws(), { extensions: [first.ext] });
    // Remembered, to start with Friday.
    await raw(td, 'POST', td.operator.projectPath('/agent-processes'), {
      token: op(td),
      body: JSON.stringify({ host: 'codex', agent_key: 'codex-7' }),
    });
    await until(async () => (await processes(td)).processes[0]?.status === 'running');
    await td.daemon.close('test');

    // Friday starts again on a computer where the host is no longer there. No scripted child here:
    // the launcher's own check of the host decides, and nothing real can start.
    const gone = createAgentLauncher({
      detectHosts: async () => [
        { host: 'codex', found: false, version: null, supported: false, path: null, reason: 'not installed (test)' },
      ],
      stopGraceMs: 3000,
      signIn: () => undefined,
    });
    const again = await startTestDaemon(ws(), { initialized: true, extensions: [gone] });
    const failed = () =>
      again.daemon.state.store
        .readSince(again.project.project_id, 0, { types: ['agent.autostart_failed'], limit: 5 })
        .map((e) => e.payload as { agent_key: string; host: string; message: string });
    await until(async () => failed().length > 0);
    expect(failed()).toHaveLength(1);
    expect(failed()[0]).toMatchObject({ agent_key: 'codex-7', host: 'codex' });
    expect(failed()[0]?.message.length).toBeGreaterThan(5);
    expect(failed()[0]?.message).toContain('Codex can’t be started here. Not installed (test).');
    // Nothing was started for it.
    expect((await processes(again)).processes.filter((p) => p.status !== 'exited')).toEqual([]);
  }, 60_000);
});

/**
 * Friday starts the worker a task needs by itself (2026-12-05): nobody opens the Agents panel to
 * get one. The child is the scripted worker `on-demand-worker.mjs`, which registers as the host it
 * is told to be and accepts the tasks pushed to it; host detection and sign-in are faked.
 */
describe('a worker Friday starts by itself', () => {
  const WORKER = path.join(REPO_ROOT, 'tests', 'fixtures', 'scripted-adapter', 'on-demand-worker.mjs');
  const found = (host: AgentHost['host']): AgentHost => ({
    host,
    found: true,
    version: '0.0.0-test',
    supported: true,
    path: null,
    reason: null,
  });
  type Mode = 'work' | 'crash-with-work' | 'crash-once' | 'exit-first' | 'silent';

  function onDemand(
    opts: {
      hosts?: AgentHost[];
      signIn?: (host: string) => string | undefined;
      mode?: Mode;
      maxProcesses?: number;
      connectMs?: number;
      coolDownMs?: number;
      lookAgainMs?: number;
      detect?: () => Promise<AgentHost[]>;
    } = {},
  ) {
    const started: { key: string; host: string }[] = [];
    const ext = createAgentLauncher({
      auto: true,
      sweepMs: 150,
      restartDelaysMs: [50, 50, 50],
      detectHosts: opts.detect ?? (async () => opts.hosts ?? [found('codex')]),
      ...(opts.lookAgainMs ? { lookAgainMs: opts.lookAgainMs } : {}),
      stopGraceMs: 3000,
      // A plan's own sign-in unless a test says otherwise: never this machine's files.
      signIn: opts.signIn ?? (() => 'subscription'),
      ...(opts.maxProcesses ? { maxProcesses: opts.maxProcesses } : {}),
      ...(opts.connectMs ? { connectMs: opts.connectMs } : {}),
      ...(opts.coolDownMs ? { coolDownMs: opts.coolDownMs } : {}),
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
            opts.mode ?? 'work',
            path.join(ctx.privateDir, `crashed-${req.agent_key}`),
          ],
          // No PATH and no host variables: nothing real could be found or started.
          env: { SystemRoot: process.env.SystemRoot ?? '' },
        };
      },
    });
    return { ext, started };
  }

  /** A question for the project: one read-only task, ready at once, with no model call. */
  async function ask(td: TestDaemon, request: string): Promise<string> {
    const goal = await td.operator.post<{ goal_id: string }>(td.operator.projectPath('/goals'), {
      request,
      mode: 'ask',
    });
    const detail = await td.operator.get<{ active?: { tasks: { task_id: string }[] } }>(
      td.operator.projectPath(`/goals/${goal.goal_id}`),
    );
    return detail.active?.tasks[0]?.task_id ?? '';
  }
  const taskOf = (td: TestDaemon, taskId: string) => td.daemon.state.q.task(td.project.project_id, taskId);
  const runs = (td: TestDaemon, taskId: string) => until(async () => taskOf(td, taskId).status === 'RUNNING', 20_000);
  const observed = <T>(td: TestDaemon, type: string) =>
    td.daemon.state.store.readSince(td.project.project_id, 0, { types: [type], limit: 50 }).map((e) => e.payload as T);
  const boardOf = async (td: TestDaemon, taskId: string) => {
    const s = await td.operator.get<UiSnapshot>(td.operator.projectPath('/ui/snapshot'));
    const t = s.tasks.find((x) => x.task_id === taskId);
    return { status: t?.status, code: t?.waits_for ?? null, why: t?.delegation_note ?? null };
  };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const ensure = (td: TestDaemon, taskId: string, harness?: string) =>
    td.daemon.workers.ensureWorker({ taskId, ...(harness ? { harness } : {}) });
  const assess = (td: TestDaemon, host: string) => td.daemon.state.readiness.assess(td.project.project_id, host, null);
  /** What the person chose in this computer's setup, as the desktop shell writes it into the state folder. */
  const setup = (stateDir: string, off: string[]) =>
    writeFileSync(
      path.join(stateDir, 'pc-setup.json'),
      JSON.stringify({ version: 1, complete: true, disabled_connections: off, updated_at: new Date().toISOString() }),
    );

  it('starts one for a ready task in a project that never had an agent, and the task runs', async () => {
    const { ext, started } = onDemand();
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    expect((await processes(td)).profiles).toEqual([]);
    const taskId = await ask(td, 'Where are the tests?');
    await runs(td, taskId);
    expect(started).toEqual([{ key: 'codex-1', host: 'codex' }]);
    const agent = td.daemon.state.q.agentByKey(td.project.project_id, 'codex-1');
    expect(taskOf(td, taskId).assigned_agent_id).toBe(agent?.agent_id);
    // Remembered like an agent a person started, but it starts when a task needs it, not with Friday.
    expect((await processes(td)).profiles).toEqual([
      expect.objectContaining({ agent_key: 'codex-1', host: 'codex', role: 'developer', autostart: false }),
    ]);
    // What started it is in the diagnostics.
    expect(observed<{ agent_key: string; trigger: string; harness_key: string }>(td, 'agent.process_started')).toEqual([
      expect.objectContaining({
        agent_key: 'codex-1',
        trigger: `on demand for ${taskId}`,
        harness_key: `codex:${td.project.project_id}:codex-1`,
      }),
    ]);
    expect(td.daemon.routing.meteredHost?.('codex')).toBe(false);
    // Nothing more is started for a task that runs.
    await pause(500);
    expect(started).toHaveLength(1);
    expect(await ensure(td, taskId)).toEqual({ started: false, agent_key: 'codex-1', blocked: null });
  }, 60_000);

  it('does the same in a second project of the same state folder, with nothing remembered there', async () => {
    const base = ws();
    const first = onDemand();
    const one = await startTestDaemon(base, { extensions: [first.ext] });
    await runs(one, await ask(one, 'Where are the tests?'));
    // Another project folder with its own key, under the one state folder of this computer.
    const dir = path.join(base.root, 'p2');
    const other: TestWorkspace = {
      ...base,
      projectDir: dir,
      fridayDir: path.join(dir, '.friday'),
      dbPath: path.join(dir, '.friday', 'project.db'),
    };
    mkdirSync(other.fridayDir, { recursive: true });
    initTestProject(other, { projectId: `proj_${'0'.repeat(24)}t2` });
    const second = onDemand();
    const two = await startTestDaemon(other, { initialized: true, extensions: [second.ext] });
    expect(two.daemon.privateDir).not.toBe(one.daemon.privateDir);
    expect(path.dirname(two.daemon.privateDir)).toBe(path.dirname(one.daemon.privateDir));
    expect((await processes(two)).profiles).toEqual([]);
    // Routing names a host there before any agent ever ran in it.
    await until(async () => assess(two, 'codex').dispatchable);
    const taskId = await ask(two, 'What does the README say?');
    await runs(two, taskId);
    expect(second.started).toEqual([{ key: 'codex-1', host: 'codex' }]);
    expect(first.started).toHaveLength(1);
  }, 60_000);

  it('records at its start what it can start, so routing names a host before any agent ran', async () => {
    const { ext, started } = onDemand({
      hosts: [
        found('codex'),
        {
          host: 'claude-code',
          found: false,
          version: null,
          supported: false,
          path: null,
          reason: 'not installed (test)',
        },
      ],
    });
    const td = await startTestDaemon(ws(), { extensions: [ext], brain: { autoStart: false } });
    await until(async () => assess(td, 'codex').dispatchable);
    const missing = assess(td, 'claude-code');
    expect(missing.dispatchable).toBe(false);
    expect(missing.reason).toContain('Claude Code was not found on this computer');
    const taskId = await ask(td, 'Where are the tests?');
    expect(td.daemon.routing.explain(taskId).selected_harness).toBe('codex');
    // Looking is not starting.
    expect(started).toEqual([]);
  }, 60_000);

  it('with every connection turned off, says so once for all of them, in sentences that end (2026-12-06)', async () => {
    const base = ws();
    setup(base.stateDir, ['claude-code', 'codex', 'antigravity']);
    const { ext, started } = onDemand();
    const td = await startTestDaemon(base, { extensions: [ext] });
    const taskId = await ask(td, 'Where are the tests?');
    await until(async () => (await ensure(td, taskId)).blocked?.code === 'no_route');
    const b = await boardOf(td, taskId);
    expect(b).toMatchObject({ status: 'READY', code: 'worker_blocked' });
    expect(b.why).toBe(
      'Friday has no agent it can start for this task. Claude Code, Codex and Antigravity are turned off in Friday’s setup on this computer. Turn one on in Friday’s setup and the task starts by itself.',
    );
    expect(started).toEqual([]);
    // Its conversation does not say "working": nothing of it is at work, and nothing will be by itself.
    const goalId = taskOf(td, taskId).goal_id as string;
    const listed = await td.operator.get<{ conversations: ConversationSummary[] }>(
      td.operator.projectPath('/conversations'),
    );
    const mine = listed.conversations.find((c) => c.goal_ids.includes(goalId));
    expect(mine).toMatchObject({ state: 'blocked', waiting: 0 });
    const one = await td.operator.get<ConversationDetail>(td.operator.projectPath(`/conversations/${mine?.id}`));
    expect(one.conversation.state).toBe('blocked');
    expect(one.turns.find((t) => t.kind === 'message')?.work?.wait).toMatchObject({ code: 'worker_blocked' });
    // A tool turned on again: Friday starts it, and the conversation is working.
    setup(base.stateDir, ['claude-code', 'antigravity']);
    await runs(td, taskId);
    const again = await td.operator.get<ConversationDetail>(td.operator.projectPath(`/conversations/${mine?.id}`));
    expect(again.conversation.state).toBe('working');
  }, 60_000);

  it('starts nothing for a connection turned off in this computer’s setup, and says what to do', async () => {
    const base = ws();
    setup(base.stateDir, ['codex']);
    const { ext, started } = onDemand();
    const td = await startTestDaemon(base, { extensions: [ext] });
    const taskId = await ask(td, 'Where are the tests?');
    const direct = await ensure(td, taskId, 'codex');
    expect(direct).toMatchObject({ started: false, agent_key: null, blocked: { code: 'setup_disabled' } });
    expect(direct.blocked?.text).toContain('Codex is turned off in Friday’s setup on this computer. Turn it on again');
    // By itself: routing names no host Friday may start, and the task says why instead of sending
    // the person to Agents.
    await until(async () => (await ensure(td, taskId)).blocked?.code === 'no_route');
    const b = await boardOf(td, taskId);
    expect(b).toMatchObject({ status: 'READY', code: 'worker_blocked' });
    expect(b.why).toContain('Codex is turned off in Friday’s setup on this computer');
    expect(b.why).not.toMatch(/Agents/);
    expect(assess(td, 'codex').dispatchable).toBe(false);
    await pause(500);
    expect(started).toEqual([]);
    // Turned on again: read at the next look, with no restart of Friday.
    setup(base.stateDir, []);
    await runs(td, taskId);
    expect(started).toEqual([{ key: 'codex-1', host: 'codex' }]);
    expect((await boardOf(td, taskId)).code).toBeNull();
  }, 60_000);

  it('never starts by itself a tool signed in with an API key', async () => {
    const { ext, started } = onDemand({ signIn: () => 'api_key' });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const taskId = await ask(td, 'Where are the tests?');
    const direct = await ensure(td, taskId, 'codex');
    expect(direct).toMatchObject({ started: false, agent_key: null, blocked: { code: 'spend_not_approved' } });
    expect(direct.blocked?.text).toContain('Codex is signed in with an API key, which is charged per use');
    expect(direct.blocked?.text).toContain('Sign in to Codex with your plan');
    // Routing is told too, so a fallback on quota never goes to it by itself.
    expect(td.daemon.routing.meteredHost?.('codex')).toBe(true);
    expect(td.daemon.routing.meteredHost?.('local')).toBe(false);
    await until(async () => (await ensure(td, taskId)).blocked?.code === 'no_route');
    const b = await boardOf(td, taskId);
    expect(b).toMatchObject({ status: 'READY', code: 'worker_blocked' });
    expect(b.why).toContain('Codex is signed in with an API key, which is charged per use');
    expect(b.why).not.toMatch(/Agents/);
    await pause(500);
    expect(started).toEqual([]);
  }, 60_000);

  it.each([
    ['claude-code', 'codex', 'charged per use'],
    ['codex', 'claude-code', 'charged per use'],
    ['claude-code', 'codex', 'turned off'],
    ['codex', 'claude-code', 'turned off'],
  ] as const)(
    'goes on to a tool it may start when %s (not %s) is %s',
    async (shut, open, why) => {
      const base = ws();
      if (why === 'turned off') setup(base.stateDir, [shut]);
      const { ext, started } = onDemand({
        hosts: [found('claude-code'), found('codex')],
        signIn: (host) => (why === 'charged per use' && host === shut ? 'api_key' : 'subscription'),
      });
      const td = await startTestDaemon(base, { extensions: [ext] });
      await runs(td, await ask(td, 'Where are the tests?'));
      expect(started.map((s) => s.host)).toEqual([open]);
      expect(assess(td, shut).dispatchable).toBe(false);
    },
    60_000,
  );

  it('starts one worker when the same need is raised several times at once', async () => {
    const { ext, started } = onDemand();
    // No coordinator here: only what this test asks for.
    const td = await startTestDaemon(ws(), { extensions: [ext], brain: { autoStart: false } });
    const first = await ask(td, 'Where are the tests?');
    const second = await ask(td, 'And the README?');
    const answers = await Promise.all([
      ensure(td, first),
      ensure(td, first),
      ensure(td, second),
      ensure(td, first, 'codex'),
    ]);
    // One start; whoever asked the same question at the same moment got the same answer.
    expect(new Set(answers.filter((a) => a.started)).size).toBe(1);
    expect(answers[1]).toBe(answers[0]);
    expect(answers.map((a) => a.agent_key)).toEqual(['codex-1', 'codex-1', 'codex-1', 'codex-1']);
    expect(answers.every((a) => a.blocked === null)).toBe(true);
    await pause(500);
    expect(started).toEqual([{ key: 'codex-1', host: 'codex' }]);
  }, 60_000);

  it('starts the host a task is reserved for, not the one routing would pick', async () => {
    const { ext, started } = onDemand({ hosts: [found('claude-code'), found('codex')] });
    const td = await startTestDaemon(ws(), { extensions: [ext], brain: { autoStart: false } });
    const taskId = await ask(td, 'Where are the tests?');
    await until(async () => td.daemon.routing.explain(taskId).selected_harness !== null);
    const pick = td.daemon.routing.explain(taskId).selected_harness;
    const other = pick === 'codex' ? 'claude-code' : 'codex';
    const r = await ensure(td, taskId, other);
    expect(r).toEqual({ started: true, agent_key: other === 'codex' ? 'codex-1' : 'claude-1', blocked: null });
    expect(started).toEqual([{ key: r.agent_key, host: other }]);
    // Asked again: the worker that is on its way, not a second one.
    expect(await ensure(td, taskId, other)).toMatchObject({ started: false, agent_key: r.agent_key, blocked: null });
    expect(started).toHaveLength(1);
  }, 60_000);

  it('starts a second worker at once when the one on its way comes for another task kept for it', async () => {
    const { ext, started } = onDemand();
    const td = await startTestDaemon(ws(), { extensions: [ext], brain: { autoStart: false } });
    const first = await ask(td, 'Where are the tests?');
    const second = await ask(td, 'And the README?');
    expect(await ensure(td, first, 'codex')).toEqual({ started: true, agent_key: 'codex-1', blocked: null });
    // The first task is kept for the worker started for it, as a pick of the tool in a conversation is.
    td.daemon.state.assignTask(td.project.project_id, { kind: 'human', id: 'local-operator' }, first, 'codex-1');
    expect(taskOf(td, first)).toMatchObject({ status: 'READY', reserved_for_agent_key: 'codex-1' });
    // The second would wait behind it for as long as the first takes: it gets a worker of its own now.
    expect(await ensure(td, second, 'codex')).toEqual({ started: true, agent_key: 'codex-2', blocked: null });
    // The first task itself still has the one that is on its way for it.
    expect(await ensure(td, first, 'codex')).toMatchObject({ started: false, agent_key: 'codex-1', blocked: null });
    expect(started.map((s) => s.key)).toEqual(['codex-1', 'codex-2']);
  }, 60_000);

  it('runs at most two workers of a host, the second only while a task waits behind a busy one', async () => {
    const { ext, started } = onDemand();
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const one = await ask(td, 'First question?');
    await runs(td, one);
    await pause(400);
    // One task, one worker: no second while nothing waits.
    expect(started.map((s) => s.key)).toEqual(['codex-1']);
    const two = await ask(td, 'Second question?');
    await runs(td, two);
    expect(started.map((s) => s.key)).toEqual(['codex-1', 'codex-2']);
    // A third waits its turn: never a third worker of the host.
    const three = await ask(td, 'Third question?');
    await until(async () => (await boardOf(td, three)).code === 'no_agent');
    await pause(600);
    expect(started).toHaveLength(2);
    expect(await boardOf(td, three)).toMatchObject({
      status: 'READY',
      code: 'no_agent',
      why: 'no agent is free right now',
    });
    expect(await ensure(td, three)).toEqual({ started: false, agent_key: null, blocked: null });
  }, 90_000);

  it('runs one Antigravity for Friday at a time', async () => {
    const { ext, started } = onDemand({ hosts: [found('antigravity')] });
    const td = await startTestDaemon(ws(), { extensions: [ext], brain: { autoStart: false } });
    const one = await ask(td, 'First question?');
    const two = await ask(td, 'Second question?');
    // Its own key: `antigravity-1` is the Antigravity its person opens.
    expect(await ensure(td, one, 'antigravity')).toEqual({
      started: true,
      agent_key: 'antigravity-run-1',
      blocked: null,
    });
    await until(async () => Boolean(td.daemon.state.q.agentByKey(td.project.project_id, 'antigravity-run-1')));
    await td.operator.post(td.operator.projectPath(`/tasks/${one}/assign`), { agent_key: 'antigravity-run-1' });
    await runs(td, one);
    // It is busy and a task waits behind it: still no second one.
    expect(await ensure(td, two, 'antigravity')).toEqual({ started: false, agent_key: null, blocked: null });
    expect(started).toEqual([{ key: 'antigravity-run-1', host: 'antigravity' }]);
  }, 60_000);

  it('stays within the number of agents a project runs at once', async () => {
    // Eight by default; one here.
    const { ext, started } = onDemand({ maxProcesses: 1 });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    await runs(td, await ask(td, 'First question?'));
    const two = await ask(td, 'Second question?');
    await until(async () => (await boardOf(td, two)).code === 'no_agent');
    const r = await ensure(td, two);
    expect(r).toMatchObject({ started: false, agent_key: null, blocked: { code: 'worker_limit' } });
    expect(r.blocked?.text).toContain('This task starts when one of them is free');
    await pause(500);
    expect(started).toHaveLength(1);
  }, 60_000);

  it('starts nothing for a task that waits for a folder of its own', async () => {
    const { ext, started } = onDemand();
    // No commit in the project: a task that changes files cannot get its worktree.
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const goal = await td.operator.post<{ goal_id: string }>(td.operator.projectPath('/goals'), {
      request: 'Fix the README',
      mode: 'do',
    });
    const detail = await td.operator.get<{ active?: { tasks: { task_id: string }[] } }>(
      td.operator.projectPath(`/goals/${goal.goal_id}`),
    );
    const taskId = detail.active?.tasks[0]?.task_id ?? '';
    expect(td.daemon.state.worktreeBlock(taskOf(td, taskId))).toBeTruthy();
    const r = await ensure(td, taskId);
    expect(r).toMatchObject({ started: false, agent_key: null, blocked: { code: 'worktree' } });
    await pause(600);
    expect(started).toEqual([]);
    expect((await boardOf(td, taskId)).code).toBe('worktree');
  }, 60_000);

  type Ended = {
    agent_key: string;
    exit_code: number | null;
    requested: boolean;
    restarting: boolean;
    gave_up: string | null;
    by_friday?: boolean;
  };

  it('starts a worker again that ended with work in hand, and the work goes on', async () => {
    const { ext, started } = onDemand({ mode: 'crash-once' });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const taskId = await ask(td, 'Where are the tests?');
    await until(async () => started.length === 2, 20_000);
    await until(async () =>
      Boolean((await processes(td)).processes[0]?.log_tail.some((l) => l === `resumed ${taskId}`)),
    );
    expect(started).toEqual([
      { key: 'codex-1', host: 'codex' },
      { key: 'codex-1', host: 'codex' },
    ]);
    expect(observed<Ended>(td, 'agent.process_exited')).toEqual([
      expect.objectContaining({ agent_key: 'codex-1', requested: false, restarting: true, gave_up: null }),
    ]);
    const agent = td.daemon.state.q.agentByKey(td.project.project_id, 'codex-1');
    expect(taskOf(td, taskId)).toMatchObject({ status: 'RUNNING', assigned_agent_id: agent?.agent_id });
    await pause(500);
    expect(started).toHaveLength(2);
  }, 60_000);

  it('stops starting a worker again that keeps ending with the same work, and says so', async () => {
    const { ext, started } = onDemand({ mode: 'crash-with-work' });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const taskId = await ask(td, 'Where are the tests?');
    await until(async () => observed<Ended>(td, 'agent.process_exited').some((e) => e.gave_up), 30_000);
    // The first start and three more, each after its pause: then no more.
    expect(started).toHaveLength(4);
    const exits = observed<Ended>(td, 'agent.process_exited');
    expect(exits.map((e) => e.restarting)).toEqual([true, true, true, false]);
    expect(exits.at(-1)?.gave_up).toContain('codex-1 stopped 4 times in a row with this task in hand');
    const r = await ensure(td, taskId);
    expect(r).toMatchObject({ started: false, agent_key: null, blocked: { code: 'restart_limit' } });
    expect(r.blocked?.text).toContain('codex-1 stopped 4 times in a row with this task in hand');
    await pause(700);
    expect(started).toHaveLength(4);
  }, 60_000);

  it('stops trying a host whose worker ends before it connects, and routing goes on without it', async () => {
    const { ext, started } = onDemand({ mode: 'exit-first', coolDownMs: 60_000 });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const taskId = await ask(td, 'Where are the tests?');
    await until(async () => (await ensure(td, taskId, 'codex')).blocked?.code === 'start_failed', 20_000);
    expect(started).toHaveLength(3);
    // What each end says: Friday tries again by itself, twice; then it has set the host aside and
    // says why and what to do. Nothing of it sends the person to Agents for a worker.
    await until(async () => observed<Ended>(td, 'agent.process_exited').length === 3);
    const ends = observed<Ended>(td, 'agent.process_exited');
    expect(ends.map((e) => [e.by_friday, e.restarting])).toEqual([
      [true, true],
      [true, true],
      [true, false],
    ]);
    expect(ends.slice(0, 2).map((e) => e.gave_up)).toEqual([null, null]);
    expect(ends[2]?.gave_up).toContain('Codex stopped right after Friday started it, 3 times in a row');
    expect(ends[2]?.gave_up).not.toMatch(/Agents/);
    const r = await ensure(td, taskId, 'codex');
    expect(r.blocked?.text).toContain('Codex stopped right after Friday started it, 3 times in a row');
    expect(r.blocked?.text).toContain('not signed in (scripted)');
    expect(r.blocked?.text).toContain('Friday retries it at');
    // Routing no longer names it, and the task says why.
    await until(async () => !assess(td, 'codex').dispatchable);
    await until(async () => (await ensure(td, taskId)).blocked?.code === 'no_route');
    const b = await boardOf(td, taskId);
    expect(b).toMatchObject({ status: 'READY', code: 'worker_blocked' });
    expect(b.why).toContain('Codex stopped each time Friday started it');
    // Opening Codex does not start the task before Friday tries it again: the time is said instead.
    expect(b.why).toContain('Friday retries Codex at');
    expect(b.why).not.toMatch(/Open Codex[^.]*and the task starts by itself/);
    await pause(700);
    expect(started).toHaveLength(3);
  }, 60_000);

  it('stops a worker that never connects, as a start that failed', async () => {
    const { ext, started } = onDemand({ mode: 'silent', connectMs: 300, coolDownMs: 60_000 });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const taskId = await ask(td, 'Where are the tests?');
    await until(async () => started.length === 1);
    // While it is on its way the task says so.
    expect(await boardOf(td, taskId)).toMatchObject({
      code: 'worker_starting',
      why: 'Friday is starting Codex for it',
    });
    await until(async () => (await ensure(td, taskId, 'codex')).blocked?.code === 'start_failed', 30_000);
    expect(started).toHaveLength(3);
    const log = readFileSync(path.join(ws().projectDir, '.friday', 'logs', 'agents', 'codex-1.log'), 'utf8');
    expect(log).toContain('did not connect to Friday within');
    expect((await processes(td)).processes.filter((p) => p.status !== 'exited')).toEqual([]);
  }, 60_000);

  it('leaves a worker stopped that a person stopped, work in hand or not', async () => {
    const { ext, started } = onDemand();
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const taskId = await ask(td, 'Where are the tests?');
    await runs(td, taskId);
    await raw(td, 'POST', td.operator.projectPath('/agent-processes/codex-1/stop'), { token: op(td), body: '{}' });
    expect(observed<Ended>(td, 'agent.process_exited')).toEqual([
      expect.objectContaining({ agent_key: 'codex-1', requested: true, restarting: false }),
    ]);
    await pause(700);
    expect(started).toHaveLength(1);
  }, 60_000);

  it('brings a worker back for the work it held when Friday itself was restarted', async () => {
    const first = onDemand();
    const td = await startTestDaemon(ws(), { extensions: [first.ext] });
    const taskId = await ask(td, 'Where are the tests?');
    await runs(td, taskId);
    await td.daemon.close('test');

    const second = onDemand();
    const again = await startTestDaemon(ws(), { initialized: true, extensions: [second.ext] });
    await until(
      async () => Boolean((await processes(again)).processes[0]?.log_tail.some((l) => l === `resumed ${taskId}`)),
      30_000,
    );
    expect(second.started).toEqual([{ key: 'codex-1', host: 'codex' }]);
    expect(observed<{ trigger: string }>(again, 'agent.process_started').at(-1)?.trigger).toBe(`again for ${taskId}`);
  }, 90_000);

  it('starts a tool it may start when every agent the project knows is barred from the task by its route', async () => {
    const base = ws();
    setup(base.stateDir, ['claude-code']);
    const { ext, started } = onDemand({ hosts: [found('claude-code'), found('codex')] });
    const td = await startTestDaemon(base, { extensions: [ext] });
    await runs(td, await ask(td, 'First question?'));
    expect(started).toEqual([{ key: 'codex-1', host: 'codex' }]);
    // Codex is turned off and Claude Code turned on. The only agent on record is codex-1, which
    // may no longer take work: the coordinator records no "nobody" for the next task, only a
    // question, and the task used to wait on that question with a tool at hand.
    setup(base.stateDir, ['codex']);
    const two = await ask(td, 'Second question?');
    await runs(td, two);
    expect(started.slice(1)).toEqual([{ key: 'claude-1', host: 'claude-code' }]);
    const agent = td.daemon.state.q.agentByKey(td.project.project_id, 'claude-1');
    expect(taskOf(td, two).assigned_agent_id).toBe(agent?.agent_id);
  }, 60_000);

  it('goes on to a tool it may start though a session of the refused one is open in its own window', async () => {
    const { ext, started } = onDemand({
      hosts: [found('claude-code'), found('codex')],
      signIn: (host) => (host === 'claude-code' ? 'api_key' : 'subscription'),
    });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const pid = td.project.project_id;
    // A Claude Code its person opened in a window of their own: it keeps the tool "connected".
    const client = new GenericHarnessClient(td.bootstrap, {
      harness_key: `claude-code:${pid}:pid:8301`,
      vendor: 'claude-code',
      name: 'Claude Code',
      version: '2.1.300',
      adapter_version: '0.1.0',
      attach_mode: 'attach',
      project_id: pid,
      capabilities: { hooks: true },
      agent_key: 'dev-1',
      role: 'developer',
      host: { pid: 8301, session_id: 'sess-attached' },
    });
    await client.register();
    const beat = setInterval(() => void client.heartbeat().catch(() => undefined), 1000);
    ws().track({ close: () => clearInterval(beat) });
    expect(assess(td, 'claude-code').dispatchable).toBe(true);

    const two = await ask(td, 'Second question?');
    await runs(td, two);
    expect(started).toEqual([{ key: 'codex-1', host: 'codex' }]);
  }, 60_000);

  it('starts no worker without end for the tasks that wait behind workers that gave up', async () => {
    // The pause after a host is set aside is short here, so what holds once it is over is seen too.
    const { ext, started } = onDemand({ mode: 'crash-with-work', coolDownMs: 400 });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const one = await ask(td, 'First question?');
    await until(async () => observed<Ended>(td, 'agent.process_exited').some((e) => e.gave_up), 30_000);
    expect(started).toHaveLength(4);
    // A second and a third task wait. Each worker of the host is started at most as often as the
    // bound allows with the work it takes; then nothing more is started, however long they wait.
    const two = await ask(td, 'Second question?');
    const three = await ask(td, 'Third question?');
    await until(async () => observed<Ended>(td, 'agent.process_exited').filter((e) => e.gave_up).length === 2, 40_000);
    expect(started).toHaveLength(8);
    expect(new Set(started.map((s) => s.key))).toEqual(new Set(['codex-1', 'codex-2']));
    await pause(3000);
    expect(started).toHaveLength(8);
    const waiting = [one, two, three].find((id) => taskOf(td, id).status === 'READY') as string;
    expect(waiting).toBeTruthy();
    const r = await ensure(td, waiting);
    expect(r.started).toBe(false);
    expect(['restart_limit', 'start_failed', 'no_route']).toContain(r.blocked?.code);
    expect((await boardOf(td, waiting)).why ?? '').not.toMatch(/Agents/);
  }, 120_000);

  it('sets a host aside when its worker gave up, so the next task does not start it at once', async () => {
    const { ext, started } = onDemand({ mode: 'crash-with-work', coolDownMs: 60_000 });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    await ask(td, 'First question?');
    await until(async () => observed<Ended>(td, 'agent.process_exited').some((e) => e.gave_up), 30_000);
    const two = await ask(td, 'Second question?');
    const r = await ensure(td, two, 'codex');
    expect(r).toMatchObject({ started: false, blocked: { code: 'start_failed' } });
    expect(r.blocked?.text).toContain('Friday retries it at');
    expect(['start_failed', 'no_route']).toContain((await ensure(td, two)).blocked?.code);
    await pause(1500);
    expect(started).toHaveLength(4);
    expect(taskOf(td, two).status).toBe('READY');
  }, 60_000);

  it('promises no restart of a worker it may not start: one signed in with a key says so instead', async () => {
    const { ext, started } = onDemand({ signIn: () => 'api_key', mode: 'crash-with-work' });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const pid = td.project.project_id;
    // A person starts it from the Start dialog, where its spending was theirs to allow.
    const r = await raw(td, 'POST', td.operator.projectPath('/agent-processes'), {
      token: op(td),
      body: JSON.stringify({ host: 'codex', agent_key: 'codex-7' }),
    });
    expect(r.status).toBe(201);
    await until(async () => Boolean(td.daemon.state.q.agentByKey(pid, 'codex-7')));
    const taskId = await ask(td, 'First question?');
    await until(async () => observed<Ended>(td, 'agent.process_exited').length > 0, 20_000);
    const [end] = observed<Ended>(td, 'agent.process_exited');
    expect(end).toMatchObject({ agent_key: 'codex-7', requested: false, restarting: false, by_friday: false });
    expect(end?.gave_up).toContain('codex-7 held a task when it stopped, and Friday doesn’t start it again by itself');
    expect(end?.gave_up).toContain('Codex is signed in with an API key, which is charged per use');
    expect(td.daemon.workers.noteFor(taskId)).toMatchObject({ code: 'worker_blocked' });
    await pause(1200);
    expect(started).toHaveLength(1);
  }, 60_000);

  it('does not take a look for the installed tools that failed for "nothing is installed"', async () => {
    let looks = 0;
    const failedLook = (['claude-code', 'codex', 'cursor', 'gemini', 'antigravity'] as const).map(
      (host): AgentHost => ({
        host,
        found: false,
        version: null,
        supported: false,
        path: null,
        reason: 'detection failed: the look took too long (test)',
      }),
    );
    const { ext, started } = onDemand({
      lookAgainMs: 600,
      detect: async () => {
        looks += 1;
        return looks === 1 ? failedLook : [found('codex')];
      },
    });
    const td = await startTestDaemon(ws(), { extensions: [ext], brain: { autoStart: false } });
    const taskId = await ask(td, 'Where are the tests?');
    // The first look failed: nothing says a tool is missing, and nothing is recorded for routing.
    const first = await ensure(td, taskId, 'codex');
    expect(first).toMatchObject({ started: false, blocked: { code: 'not_checked' } });
    expect(first.blocked?.text).toContain('Friday couldn’t check which agents are on this computer just now');
    expect(first.blocked?.text).not.toContain('was not found');
    expect(looks).toBe(1);
    expect(observed(td, 'readiness.recorded')).toEqual([]);
    // It is not kept for the life of the daemon: the next look is made by itself after the pause.
    await until(async () => assess(td, 'codex').dispatchable, 15_000);
    expect(looks).toBe(2);
    expect((await ensure(td, taskId, 'codex')).started).toBe(true);
    expect(started).toEqual([{ key: 'codex-1', host: 'codex' }]);
  }, 60_000);

  it('does not start a remembered agent with Friday when its connection is turned off', async () => {
    const base = ws();
    const first = launcher();
    const td = await startTestDaemon(base, { extensions: [first.ext] });
    await raw(td, 'POST', td.operator.projectPath('/agent-processes'), {
      token: op(td),
      body: JSON.stringify({ host: 'codex', agent_key: 'codex-7' }),
    });
    await until(async () => (await processes(td)).processes[0]?.status === 'running');
    await td.daemon.close('test');

    setup(base.stateDir, ['codex']);
    const second = launcher();
    const again = await startTestDaemon(base, { initialized: true, extensions: [second.ext] });
    const failed = () =>
      observed<{ agent_key: string; message: string; code?: string }>(again, 'agent.autostart_failed');
    await until(async () => failed().length > 0);
    expect(failed()[0]).toMatchObject({ agent_key: 'codex-7', code: 'setup_disabled' });
    expect(failed()[0]?.message).toContain('Codex is turned off in Friday’s setup on this computer');
    // It says where to turn it on, not to start it from Agents (which would run the tool turned off).
    expect(failed()[0]?.message).toContain('Turn it on there');
    expect(failed()[0]?.message).not.toMatch(/Agents/);
    expect(second.started).toEqual([]);
  }, 60_000);

  it('starts nothing by itself for a tool that is not signed in, as setup shows it, and starts it once it is', async () => {
    let signedIn = false;
    const { ext, started } = onDemand({ signIn: () => (signedIn ? 'subscription' : 'none') });
    const td = await startTestDaemon(ws(), { extensions: [ext] });
    const taskId = await ask(td, 'Where are the tests?');
    const direct = await ensure(td, taskId, 'codex');
    expect(direct).toMatchObject({ started: false, agent_key: null, blocked: { code: 'not_signed_in' } });
    expect(direct.blocked?.text).toContain(
      'Codex isn’t signed in on this computer. Sign in to Codex and the task starts by itself',
    );
    // Routing does not name it either: no preview and no fallback on quota shows a tool that cannot work.
    await until(async () => (await ensure(td, taskId)).blocked?.code === 'no_route');
    expect((await ensure(td, taskId)).blocked?.text).toContain('Codex isn’t signed in on this computer');
    expect(assess(td, 'codex').dispatchable).toBe(false);
    expect(assess(td, 'codex').reason).toContain('Codex isn’t signed in on this computer');
    expect(td.daemon.routing.explain(taskId).blocked).toBe(true);
    const b = await boardOf(td, taskId);
    expect(b).toMatchObject({ status: 'READY', code: 'worker_blocked' });
    // Each reason once, the tools that share one named together, and every sentence ended.
    expect(b.why).toBe(
      'Friday has no agent it can start for this task. Claude Code and Antigravity were not found on this computer. Codex isn’t signed in on this computer. Install Claude Code or Antigravity and sign in to it, or sign in to Codex, and the task starts by itself.',
    );
    await pause(500);
    expect(started).toEqual([]);
    // The one rule: what setup would not call ready is what Friday does not start.
    const row = (signIn: AgentHost['sign_in']) =>
      connectionRows({
        managed: [{ ...found('codex'), sign_in: signIn }],
        installed: () => true,
        keys: [],
        local: false,
      }).find((r) => r.id === 'codex')?.status;
    expect([row('none'), row('unknown'), row('subscription')]).toEqual(['setup', 'unverified', 'ready']);
    expect([signInStanding('none'), signInStanding('unknown'), signInStanding(undefined)]).toEqual([
      'not_signed_in',
      'unverified',
      'unverified',
    ]);
    expect([signInStanding('api_key'), signInStanding('subscription'), signInStanding('signed_in')]).toEqual([
      'metered',
      'ready',
      'ready',
    ]);
    // Signed in since: read at the next look, and the task starts by itself.
    signedIn = true;
    await runs(td, taskId);
    expect(started).toEqual([{ key: 'codex-1', host: 'codex' }]);
  }, 60_000);

  it('starts nothing by itself for a tool whose sign-in the last look could not tell', async () => {
    let seen: AgentHost['sign_in'] = 'unknown';
    const { ext, started } = onDemand({
      detect: async () => [{ ...found('antigravity'), sign_in: seen }],
      signIn: () => undefined,
    });
    const td = await startTestDaemon(ws(), { extensions: [ext], brain: { autoStart: false } });
    const taskId = await ask(td, 'Where are the tests?');
    const direct = await ensure(td, taskId, 'antigravity');
    expect(direct).toMatchObject({ started: false, agent_key: null, blocked: { code: 'sign_in_unverified' } });
    expect(direct.blocked?.text).toContain('Friday couldn’t confirm that Antigravity is signed in on this computer');
    expect(assess(td, 'antigravity').dispatchable).toBe(false);
    expect(started).toEqual([]);
    // "Check again" sees it signed in: it may be started now.
    seen = 'signed_in';
    await raw(td, 'GET', `${td.operator.projectPath('/agent-hosts')}?refresh=true`, { token: op(td) });
    expect(await ensure(td, taskId, 'antigravity')).toMatchObject({ started: true, blocked: null });
    expect(started.map((x) => x.host)).toEqual(['antigravity']);
  }, 60_000);

  it('starts a tool charged per use only for a task whose person chose that tool', async () => {
    const { ext, started } = onDemand({ signIn: () => 'api_key' });
    const td = await startTestDaemon(ws(), { extensions: [ext], brain: { autoStart: false } });
    const taskId = await ask(td, 'Where are the tests?');
    expect((await ensure(td, taskId, 'codex')).blocked?.code).toBe('spend_not_approved');
    // The choice is of one tool: with none named, Friday's own pick stays unpaid.
    expect((await td.daemon.workers.ensureWorker({ taskId, spendApproved: true })).blocked?.code).toBe('no_route');
    expect(started).toEqual([]);
    // Named as the fallback, or picked under "Choose another worker": started for this task.
    const r = await td.daemon.workers.ensureWorker({ taskId, harness: 'codex', spendApproved: true });
    expect(r).toEqual({ started: true, agent_key: 'codex-1', blocked: null });
    expect(started).toEqual([{ key: 'codex-1', host: 'codex' }]);
    // For everything else it is still a tool Friday does not start by itself.
    expect(td.daemon.routing.meteredHost?.('codex')).toBe(true);
    const other = await ask(td, 'And the README?');
    expect((await ensure(td, other, 'codex')).blocked?.code).toBe('spend_not_approved');
    expect(started).toHaveLength(1);
  }, 60_000);

  it('starts nothing by itself for work left from before it first started workers in the project', async () => {
    const base = ws();
    // A Friday of before: nothing starts workers by itself, and a question waits that nobody took.
    const old = await startTestDaemon(base, {});
    const leftover = await ask(old, 'An old question nobody took?');
    await until(async () => old.daemon.state.q.assignments(leftover).length > 0);
    await old.daemon.close('test');

    const first = onDemand();
    const td = await startTestDaemon(base, { initialized: true, extensions: [first.ext] });
    await pause(900);
    expect(first.started).toEqual([]);
    const waits = await boardOf(td, leftover);
    expect(waits).toMatchObject({ status: 'READY', code: 'worker_blocked' });
    expect(waits.why).toContain('left from before Friday started agents by itself');
    expect(waits.why).toContain('Assign it to an agent');
    // A new request gets its one worker, and that worker is not given the old task first.
    const fresh = await ask(td, 'Where are the tests?');
    await runs(td, fresh);
    await pause(700);
    expect(first.started).toEqual([{ key: 'codex-1', host: 'codex' }]);
    expect(taskOf(td, leftover).status).toBe('READY');
    expect(taskOf(td, fresh).assigned_agent_id).toBe(
      td.daemon.state.q.agentByKey(td.project.project_id, 'codex-1')?.agent_id,
    );
    // Nothing is asked about it either: the board says what to do.
    expect(
      td.daemon.state.q.escalations(td.project.project_id, 'pending').filter((e) => e.task_id === leftover),
    ).toEqual([]);
    await td.daemon.close('test');

    // Friday starts again: the mark stands, so the old task is still not started by itself.
    const second = onDemand();
    const again = await startTestDaemon(base, { initialized: true, extensions: [second.ext] });
    await until(async () => taskOf(again, fresh).status === 'RUNNING' && second.started.length > 0, 30_000);
    await pause(700);
    expect(second.started).toEqual([{ key: 'codex-1', host: 'codex' }]);
    expect(taskOf(again, leftover).status).toBe('READY');
    // Its person gives it to an agent: from then on it is work like any other.
    await again.operator.post(again.operator.projectPath(`/tasks/${leftover}/assign`), { agent_key: 'codex-1' });
    await again.operator.post(again.operator.projectPath(`/tasks/${fresh}/cancel`), { reason: 'answered' });
    await runs(again, leftover);
    expect((await boardOf(again, leftover)).code).toBeNull();
  }, 120_000);

  it('does not bring back, after a restart of Friday, a worker its person stopped', async () => {
    const base = ws();
    const first = onDemand();
    const td = await startTestDaemon(base, { extensions: [first.ext] });
    const taskId = await ask(td, 'Where are the tests?');
    await runs(td, taskId);
    await raw(td, 'POST', td.operator.projectPath('/agent-processes/codex-1/stop'), { token: op(td), body: '{}' });
    await td.daemon.close('test');

    const second = onDemand();
    const again = await startTestDaemon(base, { initialized: true, extensions: [second.ext] });
    await pause(1200);
    expect(second.started.filter((x) => x.key === 'codex-1')).toEqual([]);
    expect((await processes(again)).processes.filter((p) => p.agent_key === 'codex-1')).toEqual([]);
  }, 90_000);
});
