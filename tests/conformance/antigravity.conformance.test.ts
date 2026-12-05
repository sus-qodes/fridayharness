/**
 * The vendor-neutral conformance suite (M3.5) against Antigravity in spawn mode (2026-12-02), its
 * host a scripted Antigravity CLI that behaves as CLI 1.5.15 was measured to: stream-json in and
 * out, hooks and MCP servers from the plugins under `.agents/plugins/`, run through the shell in
 * their own folder; `auto_approve` runs a call, `deny` refuses it, a crashed or timed-out hook
 * blocks it, and anything else is left to Antigravity's own permissions, which cannot ask anyone
 * headless and end the turn. Friday's hooks come from the plugin its adapter writes for the
 * attempt: nothing of Antigravity's is configured in the project. After the 11 cases: what is
 * particular to Antigravity (every call answered `auto_approve` or `deny`, Friday's tools through
 * the attempt's address, the plugin never counted as work, a session without Friday's hooks
 * stopped, older committed hooks refused, the time limit, the usage row).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AntigravitySpawnAdapter, antigravityEnvironment, SPAWN_PLUGIN_DIR } from '@friday/adapter-antigravity';
import { bundledHookPath, claudeCodeHooks } from '@friday/adapter-claude';
import { writeHostModels } from '@friday/daemon';
import {
  type ConversationDetail,
  type ConversationSummary,
  type ConversationTurn,
  type OutboundMessage,
  RECORD_CLOSES,
  RECORD_OPENS,
  type TaskStartParams,
  type TaskView,
  type UsageReport,
} from '@friday/protocol';
import { FakeClock, useTestWorkspace } from '@friday/test-support';
import { describe, expect, it } from 'vitest';
import { initTestProject, startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
import { type ConformanceHarness, type ConformanceSubject, runHarnessConformance } from './harness-conformance.js';

const ws = useTestWorkspace();
const FAKE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'antigravity',
  'fake-agy.mjs',
);
let counter = 0;

/** Each turn starts a long command Friday allows, which works until something stops it. */
const SCRIPT = {
  turns: [[{ tool: 'run_command', run: 'node --test', long: true }]],
  resume: [[{ tool: 'run_command', run: 'node --test', long: true }]],
};

class AgySubject implements ConformanceHarness {
  constructor(
    readonly adapter: AntigravitySpawnAdapter,
    private readonly td: TestDaemon,
    private readonly work: string,
    private readonly log: string,
  ) {}
  get harnessId() {
    return this.adapter.harnessId;
  }
  get token() {
    return this.adapter.registration.harness_token;
  }
  get client() {
    return this.adapter.client;
  }
  async waitFor(method: OutboundMessage['method'], timeoutMs = 5000): Promise<OutboundMessage> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.adapter.received.find((m) => m.method === method);
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`the Antigravity adapter got no ${method} within ${timeoutMs} ms`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  crash() {
    return this.adapter.crash();
  }
  reconnect() {
    return this.adapter.reconnect();
  }
  async rawRpc(method: string, params: unknown, token: string = this.token) {
    const res = await fetch(`${this.td.url}/protocol/v1/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'raw-1', method, params }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
  workDone(taskId: string): number {
    const f = path.join(this.work, `${taskId}.work`);
    return existsSync(f) ? statSync(f).size : 0;
  }
  /** What the scripted host logged: its flags, every hook it ran and what it decided. */
  entries(): Record<string, unknown>[] {
    return existsSync(this.log)
      ? readFileSync(this.log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];
  }
}

interface AgyConformanceSubject extends Omit<ConformanceSubject, 'attach'> {
  attach(opts?: {
    key?: string;
    agentKey?: string;
    timeLimitMinutes?: number;
    env?: Record<string, string>;
    effort?: string;
    model?: string;
    models?: string[];
  }): Promise<AgySubject>;
}

/** A daemon for a project, and a way to attach Antigravity adapters whose scripted hosts play `script`. */
async function subject(
  script: unknown,
  opts: { git?: boolean; setup?: (root: string) => void } = {},
): Promise<AgyConformanceSubject> {
  const clock = new FakeClock(new Date().toISOString());
  initTestProject(ws());
  opts.setup?.(ws().projectDir);
  const td = await startTestDaemon(ws(), {
    clock,
    initialized: true,
    git: true,
    extensions: [claudeCodeHooks()],
    ...(opts.git ? { brain: false } : {}),
  });
  const dir = path.join(ws().root, 'agy');
  mkdirSync(dir, { recursive: true });
  const scriptFile = path.join(dir, 'script.json');
  writeFileSync(scriptFile, JSON.stringify(script));
  const work = path.join(dir, 'work');
  return {
    td,
    clock,
    attach: async (o = {}) => {
      counter += 1;
      const log = path.join(dir, `log-${counter}.jsonl`);
      const adapter = new AntigravitySpawnAdapter({
        bootstrap: td.bootstrap,
        projectId: td.project.project_id,
        agentKey: o.agentKey ?? 'dev-1',
        harnessKey: o.key ?? `antigravity:conformance:${process.pid}:${counter}`,
        host: { command: process.execPath, args: [FAKE], version: '1.5.15' },
        hostEnv: {
          ...antigravityEnvironment(process.env),
          // Friday's hook launcher finds the test daemon through the test's own state folder.
          FRIDAY_STATE_DIR: ws().stateDir,
          FAKE_AGY_SCRIPT: scriptFile,
          FAKE_AGY_LOG: log,
          FAKE_AGY_WORK: work,
          ...(o.env ?? {}),
        },
        hookLauncher: bundledHookPath(),
        ...(o.effort ? { effort: o.effort } : {}),
        ...(o.model ? { model: o.model } : {}),
        ...(o.models ? { models: o.models } : {}),
        ...(o.timeLimitMinutes !== undefined ? { timeLimitMinutes: o.timeLimitMinutes, tickMs: 50 } : {}),
        workDir: path.join(dir, 'attempts'),
        // FRIDAY_TEST_DEBUG=1 shows what the adapter saw and said.
        ...(process.env.FRIDAY_TEST_DEBUG
          ? {
              log: (m: string) => console.error(`[agy ${counter}] ${m}`),
              trace: (d: 'send' | 'receive', line: string) =>
                console.error(`[agy ${counter}] ${d} ${line.slice(0, 300)}`),
            }
          : {}),
      });
      await adapter.start();
      ws().track({ close: () => adapter.close() });
      return new AgySubject(adapter, td, work, log);
    },
  };
}

runHarnessConformance('Antigravity in spawn mode (scripted Antigravity CLI)', () => subject(SCRIPT));

async function eventually<T>(fn: () => T | Promise<T>, ok: (v: T) => boolean, what: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A task with this scope, assigned to the agent; resolves with its start. */
async function assigned(
  s: AgyConformanceSubject,
  h: AgySubject,
  agentKey: string,
  summary: string,
): Promise<{ task: TaskView; start: TaskStartParams }> {
  const task = await s.td.operator.post<TaskView>(s.td.operator.projectPath('/tasks'), {
    summary,
    scope: { write: ['src/**'], read: [] },
    ready: true,
  });
  await s.td.operator.post(s.td.operator.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: agentKey });
  const start = (await h.waitFor('task.start', 30_000)).params as TaskStartParams;
  return { task, start };
}

/** A message sent in a conversation (a new one without `cid`), its task given to the agent; resolves once it is answered. */
async function asked(td: TestDaemon, agent: string, text: string, cid?: string) {
  const sent = await td.operator.post<{ conversation?: ConversationSummary; turn: ConversationTurn }>(
    td.operator.projectPath(cid ? `/conversations/${cid}/turns` : '/conversations'),
    { text },
  );
  const conversation = cid ?? (sent.conversation?.id as string);
  const taskId = sent.turn.task_id as string;
  await td.operator.post(td.operator.projectPath(`/tasks/${taskId}/assign`), { agent_key: agent });
  const reply = await eventually(
    async () =>
      (await td.operator.get<ConversationDetail>(td.operator.projectPath(`/conversations/${conversation}`))).turns.find(
        (t) => t.kind === 'reply' && t.reply_to === sent.turn.id,
      ),
    Boolean,
    `the reply to "${text}"`,
  );
  const run = td.daemon.state.q.runs(taskId).at(-1);
  return { cid: conversation, taskId, reply: reply as ConversationTurn, run };
}

/** An agent's error as Friday records it: an agent event of type error. */
const isError = (e: { type: string; payload: unknown }) =>
  e.type === 'agent.event' && (e.payload as { event_type?: string }).event_type === 'error';

const hookDecisions = (h: AgySubject) =>
  h
    .entries()
    .filter((e) => e.hook === 'PreToolUse')
    .map((e) => {
      const r = (e.results as { output?: { decision?: string; reason?: string }; failed?: string }[])[0];
      return [e.tool, r?.output?.decision ?? r?.failed ?? 'none'];
    });

describe('harness conformance: Antigravity in spawn mode, what is particular to it', () => {
  it('answers every call auto_approve or deny, serves Friday’s tools, and claims the work without its plugin', async () => {
    const s = await subject(
      {
        turns: [
          [
            { tool: 'write_file', write: { path: 'src/ok.txt', text: 'mine\n' } },
            { tool: 'write_file', write: { path: '.agents/hooks.json', text: '{}\n' } },
            { tool: 'run_command', run: 'git commit -m wip' },
            { tool: 'invoke_subagent', args: { Prompt: 'do it for me' } },
            { tool: 'command_status', args: { CommandId: 'x' } },
            {
              tool: 'call_mcp_tool',
              mcp: { tool: 'friday_request_context', args: { kind: 'file', query: 'README.md' } },
            },
            { say: 'Wrote the file. ' },
            { final: '```json\n{"status": "completed", "summary": "wrote ok"}\n```' },
          ],
        ],
      },
      { git: true },
    );
    const h = await s.attach({ agentKey: 'ag-1' });
    const pid = s.td.project.project_id;
    const { task, start } = await assigned(s, h, 'ag-1', 'write ok');
    await eventually(
      () => s.td.daemon.state.q.task(pid, task.task_id).status,
      (x) => x === 'READY_FOR_VERIFICATION',
      'the claim',
    );
    const run = s.td.daemon.state.q.findRun(start.run_id);
    const root = run?.execution_root as string;
    expect(path.resolve(root)).not.toBe(path.resolve(s.td.project.root));

    // The session Friday started: stream-json both ways, no slash commands, edits inside its folder
    // go ahead, every other call is the hooks'; it knows its run and its agent.
    const first = h.entries().find((e) => e.args) as { args: string[]; spawn_run: string; agent: string };
    expect(first.args).toEqual(
      expect.arrayContaining([
        '--output-format',
        'stream-json',
        '--input-format',
        'stream-json',
        '--disable-slash-commands',
        '--mode',
        'accept-edits',
      ]),
    );
    expect(first.spawn_run).toBe(start.run_id);
    expect(first.agent).toBe('ag-1');
    expect(String(h.entries().find((e) => e.turn === 1)?.text)).toMatch(
      /^You are working on a task that Friday assigned/,
    );
    expect(h.entries().find((e) => 'servers' in e)?.servers).toEqual(['friday_friday']);

    // Every call got auto_approve or deny from Friday's hooks, and nothing was left to Antigravity.
    expect(hookDecisions(h)).toEqual([
      ['write_file', 'auto_approve'],
      ['write_file', 'deny'],
      ['run_command', 'deny'],
      ['invoke_subagent', 'deny'],
      ['command_status', 'auto_approve'],
      ['call_mcp_tool', 'auto_approve'],
    ]);
    const reasons = h
      .entries()
      .filter((e) => e.hook === 'PreToolUse')
      .map((e) => String((e.results as { output?: { reason?: string } }[])[0]?.output?.reason ?? ''));
    expect(reasons[3]).toMatch(/invoke_subagent is not a tool Friday judges/);
    // Friday's own tool answered through the attempt's address.
    expect(String(h.entries().find((e) => e.ran === 'call_mcp_tool')?.output)).toContain('<friday-context');
    expect(existsSync(path.join(root, 'src', 'ok.txt'))).toBe(true);

    // The claim, with the worktree's changes and without Friday's plugin, which is gone.
    const claim = run?.claim as { changed_paths: string[]; summary: string };
    expect(claim.summary).toBe('wrote ok');
    expect(claim.changed_paths).toEqual(['src/ok.txt']);
    expect(existsSync(path.join(root, ...SPAWN_PLUGIN_DIR.split('/')))).toBe(false);
    // Kept out of git, should one ever be left behind.
    const exclude = execFileSync(
      'git',
      ['-C', root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'],
      {
        encoding: 'utf8',
      },
    ).trim();
    expect(readFileSync(exclude, 'utf8')).toContain(`/${SPAWN_PLUGIN_DIR}/`);

    // The conversation Antigravity named as it started is the run's session (for a resume or a
    // rework), and its settings are on record.
    expect(run?.session_ref).toMatch(/^[0-9a-f-]{36}$/);
    const events = s.td.daemon.state.store.readByRef(pid, 'task', task.task_id);
    const settings = events.find(
      (e) => e.type === 'agent.event' && (e.payload as { event_type: string }).event_type === 'host.settings',
    )?.payload as { data?: Record<string, unknown> } | undefined;
    expect(settings?.data).toMatchObject({ mode: 'accept-edits', hook_failure: 'fail-closed' });
    expect(String(settings?.data?.hooks_from)).toContain(SPAWN_PLUGIN_DIR);

    // The attempt's row: tokens as Antigravity counts them, no price.
    const report = await s.td.operator.get<UsageReport>(s.td.operator.projectPath(`/usage?task=${task.task_id}`));
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({
      run_id: start.run_id,
      harness_vendor: 'antigravity',
      harness_mode: 'spawn',
      host: {
        reported: true,
        input_tokens: 1000,
        output_tokens: 100,
        cache_read_input_tokens: 0,
        cost_usd: null,
        turns: 1,
      },
    });
    // Its level: Friday's hooks, which block a call when they fail.
    const harness = s.td.daemon.state.q.findHarness(h.harnessId);
    expect(harness?.enforcement_status).toBe('enforcing');
    expect(h.adapter.running(start.run_id)).toBe(false);
  });

  it('hands a question’s whole answer to Friday, from the structured result it was asked for', async () => {
    const ANSWER = 'Prices are rounded in src/cart.ts by roundPrice(), to the cent, after discounts.';
    const s = await subject({
      turns: [
        [
          { tool: 'read_file', args: { Path: 'README.md' } },
          {
            final: { status: 'completed', summary: 'Explained where prices are rounded.', answer: ANSWER, checks: [] },
          },
        ],
      ],
    });
    const h = await s.attach({ agentKey: 'ag-6' });
    const pid = s.td.project.project_id;
    const task = await s.td.operator.post<TaskView>(s.td.operator.projectPath('/tasks'), {
      summary: 'How are prices rounded?',
      kind: 'research',
      scope: { write: [], read: ['**'] },
      ready: true,
    });
    await s.td.operator.post(s.td.operator.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: 'ag-6' });
    const start = (await h.waitFor('task.start', 30_000)).params as TaskStartParams;
    await eventually(
      () => s.td.daemon.state.q.task(pid, task.task_id).status,
      (x) => x === 'READY_FOR_VERIFICATION' || x === 'COMPLETED' || x === 'VERIFYING',
      'the answer',
    );
    // Antigravity was asked for Friday's final-answer format.
    const first = h.entries().find((e) => e.args) as { args: string[] };
    expect(first.args).toContain('--json-schema');
    const claim = s.td.daemon.state.q.findRun(start.run_id)?.claim as { summary: string; answer_preview?: string };
    expect(claim.summary).toBe('Explained where prices are rounded.');
    expect(claim.answer_preview).toBe(ANSWER);
  });

  it('takes the effort routing chose for the task over its own (2026-12-03)', async () => {
    const s = await subject(
      { turns: [[{ final: { status: 'completed', summary: 'mapped it', checks: [] } }]] },
      { git: true },
    );
    const h = await s.attach({ agentKey: 'ag-7', effort: 'low' });
    const task = await s.td.operator.post<TaskView>(s.td.operator.projectPath('/tasks'), {
      summary: 'Design a staged migration from synchronous queue writes to a transactional outbox',
      kind: 'research',
      role: 'architecture',
      ready: true,
      scope: { write: [], read: ['**'] },
      acceptance_criteria: ['Identify the write boundary, replay handling, and rollback plan'],
    });
    await s.td.operator.post(s.td.operator.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: 'ag-7' });
    await h.waitFor('task.start', 30_000);
    const first = await eventually(
      () => h.entries().find((e) => e.args) as { args: string[] } | undefined,
      Boolean,
      'the session to start',
    );
    const args = first?.args ?? [];
    expect(args[args.indexOf('--effort') + 1]).toBe('high');
  });

  it('runs the model a person picked for the work while Antigravity offers it (2026-12-03)', async () => {
    const s = await subject(
      { turns: [[{ final: { status: 'completed', summary: 'done', checks: [] } }]] },
      { git: true },
    );
    // What `agy models` listed, as the agent launcher saved it, and the pick for this kind of work.
    writeHostModels(
      s.td.daemon.privateDir,
      'antigravity',
      [
        { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
        { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
      ],
      new Date().toISOString(),
    );
    await s.td.operator.post(s.td.operator.projectPath('/routing/pins'), {
      scope: 'kind',
      target: 'implementation',
      model: 'gemini-4-hydrogen-high',
    });
    const h = await s.attach({
      agentKey: 'ag-8',
      model: 'gemini-4-hydrogen-low',
      models: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low', '--not-a-model'],
    });
    // Routing is told what it may give: its own choice and what Antigravity offers, nothing else.
    expect(h.adapter.descriptor().capabilities).toMatchObject({
      model_control: 'set',
      models: ['antigravity-default', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'],
    });
    const { start } = await assigned(s, h, 'ag-8', 'Fix the checkout total');
    expect(start).toMatchObject({ model: 'gemini-4-hydrogen-high', model_binding: true });
    const first = await eventually(
      () => h.entries().find((e) => e.args) as { args: string[] } | undefined,
      Boolean,
      'the session to start',
    );
    const args = first?.args ?? [];
    // The pick beats the agent's own model.
    expect(args[args.indexOf('--model') + 1]).toBe('gemini-4-hydrogen-high');
  });

  it('stops a session whose first tool call no Friday hook judged', async () => {
    const s = await subject({
      turns: [
        [
          { tool: 'write_file', write: { path: 'src/a.txt', text: 'a' } },
          { final: { status: 'completed', summary: 'x' } },
        ],
      ],
    });
    const h = await s.attach({ agentKey: 'ag-2', env: { FAKE_AGY_NO_PLUGINS: '1' } });
    const pid = s.td.project.project_id;
    const { task } = await assigned(s, h, 'ag-2', 'unguarded');
    const events = await eventually(
      () => s.td.daemon.state.store.readByRef(pid, 'task', task.task_id),
      (es) => es.some(isError),
      'the error',
    );
    const error = events.find(isError)?.payload as { message?: string };
    expect(error.message).toMatch(/ran write_file without Friday's hooks judging it/);
    expect(s.td.daemon.state.q.task(pid, task.task_id).status).not.toBe('READY_FOR_VERIFICATION');
  });

  it('refuses a worktree whose committed Friday hooks are older than a session it starts needs', async () => {
    const s = await subject(SCRIPT, {
      git: true,
      setup: (root) => {
        mkdirSync(path.join(root, '.agents'), { recursive: true });
        writeFileSync(
          path.join(root, '.agents', 'hooks.json'),
          JSON.stringify({
            friday: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node x', timeout: 5 }] }] },
          }),
        );
        mkdirSync(path.join(root, '.friday', 'harness', 'antigravity'), { recursive: true });
        writeFileSync(
          path.join(root, '.friday', 'harness', 'antigravity', 'hook.mjs'),
          '// friday-hook-launcher-version: 0.2.1\n',
        );
      },
    });
    const h = await s.attach({ agentKey: 'ag-3' });
    const pid = s.td.project.project_id;
    const task = await s.td.operator.post<TaskView>(s.td.operator.projectPath('/tasks'), {
      summary: 'old hooks',
      scope: { write: ['src/**'], read: [] },
      ready: true,
    });
    await s.td.operator.post(s.td.operator.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: 'ag-3' });
    await h.waitFor('task.start', 30_000);
    const events = await eventually(
      () => s.td.daemon.state.store.readByRef(pid, 'task', task.task_id),
      (es) => es.some((e) => JSON.stringify(e.payload).includes('from an older Friday')),
      'the refusal',
    );
    expect(JSON.stringify(events)).toContain('hook launcher 0.2.1');
  });

  it('stops an attempt that runs past its time limit', async () => {
    const s = await subject(SCRIPT);
    const h = await s.attach({ agentKey: 'ag-4', timeLimitMinutes: 0.01 });
    const pid = s.td.project.project_id;
    const { task, start } = await assigned(s, h, 'ag-4', 'slow');
    const events = await eventually(
      () => s.td.daemon.state.store.readByRef(pid, 'task', task.task_id),
      (es) => es.some(isError),
      'the time limit',
    );
    expect(JSON.stringify(events.find(isError)?.payload)).toMatch(/ran out of time/);
    await eventually(
      () => h.adapter.running(start.run_id),
      (x) => x === false,
      'the session to end',
    );
    const grown = h.workDone(task.task_id);
    await new Promise((r) => setTimeout(r, 300));
    expect(h.workDone(task.task_id)).toBe(grown);
  });

  it('says why Antigravity could not serve a turn: not signed in is its failure, not the work’s', async () => {
    const s = await subject({ turns: [[{ error: 'authentication required: run agy and sign in' }]] });
    const h = await s.attach({ agentKey: 'ag-5' });
    const pid = s.td.project.project_id;
    const { task } = await assigned(s, h, 'ag-5', 'signed out');
    const events = await eventually(
      () => s.td.daemon.state.store.readByRef(pid, 'task', task.task_id),
      (es) => es.some(isError),
      'the error',
    );
    const error = events.find(isError)?.payload as { message?: string; failure?: { kind?: string } };
    expect(error.message).toMatch(/authentication required/);
    expect(error.failure?.kind).toBe('auth');
  });

  it("keeps the conversation's id out of what it says when the host names it as it stops (review of 2026-12-05)", async () => {
    const s = await subject({
      turns: [[{ exit: 1, stderr: 'conversation {conversation} is in use by another process' }]],
    });
    const h = await s.attach({ agentKey: 'ag-6' });
    const pid = s.td.project.project_id;
    const { task } = await assigned(s, h, 'ag-6', 'named by its host');
    const settingsOf = (e: { type: string; payload: unknown }) =>
      e.type === 'agent.event' && (e.payload as { event_type?: string }).event_type === 'host.settings';
    const events = await eventually(
      () => s.td.daemon.state.store.readByRef(pid, 'task', task.task_id),
      (es) => es.some(isError) && es.some(settingsOf),
      'the error',
    );
    const settings = events.find(settingsOf)?.payload as { data?: { session_id?: string } } | undefined;
    const conversation = settings?.data?.session_id;
    expect(conversation).toMatch(/^[0-9a-f-]{36}$/);
    // The host's words are kept, without the handle that reopens the agent's conversation: the
    // message is stored, shown beside the tool and handed to the next agent.
    const error = events.find(isError)?.payload as { message?: string };
    expect(error.message).toContain('conversation (its session) is in use by another process');
    expect(error.message).not.toContain(conversation);
  });
  it('continues its conversation for a follow-up with the new task, and starts a new one from the record when it is gone (2026-12-05)', async () => {
    const answerOf = (summary: string) => ({ final: { status: 'completed', summary, answer: summary, checks: [] } });
    const s = await subject(
      {
        // A new conversation's turns, in order: the first question, then the one whose conversation is gone.
        turns: [
          [{ tool: 'read_file', args: { Path: 'README.md' } }, answerOf('They are added in the test.')],
          [answerOf('It passes at 3.')],
        ],
        // The turns of a conversation that is continued.
        resume: [[answerOf('The test fails then.')]],
      },
      { git: true },
    );
    const h = await s.attach({ agentKey: 'ag-7' });
    const starts = () =>
      h.adapter.received.filter((m) => m.method === 'task.start').map((m) => m.params as TaskStartParams);
    const launches = () => h.entries().filter((e) => Array.isArray(e.args)) as unknown as { args: string[] }[];
    const said = () => h.entries().filter((e) => typeof e.text === 'string') as unknown as { text: string }[];
    const conversationOf = (args: string[]) =>
      args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : null;
    const Q1 = 'How do a and b add up?';
    const Q2 = 'And what happens when the sum is 4?';

    const first = await asked(s.td, 'ag-7', Q1);
    expect(first.reply.text).toBe('They are added in the test.');
    // The conversation Antigravity named is the run's session, noted by the first hook that carried it.
    const conversation = first.run?.session_ref;
    expect(conversation).toMatch(/^[0-9a-f-]{36}$/);

    const second = await asked(s.td, 'ag-7', Q2, first.cid);
    expect(second.reply.text).toBe('The test fails then.');
    const start = starts().at(-1) as TaskStartParams;
    expect(start).toMatchObject({ task_id: second.taskId, attempt: 1, continue_session: conversation });
    // The host continued that conversation, in the same folder.
    expect(launches().map((l) => conversationOf(l.args))).toEqual([null, conversation]);
    expect(second.run?.session_ref).toBe(conversation);
    // Its message opens with the person's new message under its brief: no rules and packet again,
    // not the words of a rework or of a restart, and not the record the conversation already holds.
    const opening = said().at(-1)?.text ?? '';
    expect(opening.startsWith(start.note as string)).toBe(true);
    expect(start.note).toContain(Q2);
    expect(start.note).toContain('A person asked the question below');
    expect(opening).toContain('This is a new request in the same conversation');
    expect(opening).not.toContain(RECORD_OPENS);
    expect(opening).not.toContain('<friday-context');
    expect(opening).not.toMatch(/refused your completion claim|ended unexpectedly|final answer again/);

    // The conversation is gone: the next message gets a new one, with Friday's rules, the new
    // task's packet, the task itself and what was said before, quoted between the record's lines.
    rmSync(path.join(ws().root, 'agy', 'work', `conv-${conversation}.json`));
    const third = await asked(s.td, 'ag-7', 'And at 3?', first.cid);
    expect(third.reply.text).toBe('It passes at 3.');
    const last = starts().at(-1) as TaskStartParams;
    expect(last).toMatchObject({ task_id: third.taskId, continue_session: conversation });
    expect(launches().map((l) => conversationOf(l.args))).toEqual([null, conversation, conversation, null]);
    const fresh = said().at(-1)?.text ?? '';
    expect(fresh.startsWith('You are working on a task that Friday assigned.')).toBe(true);
    expect(fresh).toContain(`<friday-context`);
    expect(fresh).toContain(`task="${third.taskId}"`);
    expect(fresh).toContain(`Task ${third.taskId}: `);
    expect(fresh).toContain(RECORD_OPENS);
    expect(fresh).toContain(`> ${Q1}`);
    expect(fresh).toContain(`> ${Q2}`);
    expect(fresh).toContain('> The test fails then.');
    expect(fresh).toContain(RECORD_CLOSES);
    // No view of the conversation names the host's conversation.
    const view = await s.td.operator.get<ConversationDetail>(s.td.operator.projectPath(`/conversations/${first.cid}`));
    expect(JSON.stringify(view)).not.toContain(conversation as string);
  });

  it('opens a rework in the conversation that did the work with why the claim was refused, as before (plan M13.2)', async () => {
    const s = await subject(
      {
        turns: [
          [
            { tool: 'write_file', write: { path: 'src/a.txt', text: 'a' } },
            { final: { status: 'completed', summary: 'added a' } },
          ],
        ],
        resume: [[{ final: { status: 'completed', summary: 'added the test' } }]],
      },
      { git: true },
    );
    const h = await s.attach({ agentKey: 'ag-8' });
    const pid = s.td.project.project_id;
    const { task } = await assigned(s, h, 'ag-8', 'add a');
    const claimed = (what: string) =>
      eventually(
        () => s.td.daemon.state.q.task(pid, task.task_id).status,
        (x) => x === 'READY_FOR_VERIFICATION',
        what,
      );
    await claimed('the first claim');
    const first = s.td.daemon.state.q.runs(task.task_id).at(-1);
    expect(first?.session_ref).toBeTruthy();
    await s.td.operator.post(s.td.operator.projectPath(`/tasks/${task.task_id}/verify`), {
      result: 'failed',
      note: 'a has no test',
    });
    await s.td.operator.post(s.td.operator.projectPath(`/tasks/${task.task_id}/rework`), {
      reason: 'add a test for a',
    });
    await s.td.operator.post(s.td.operator.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: 'ag-8' });
    await eventually(
      () => s.td.daemon.state.q.runs(task.task_id).at(-1),
      (r) => r?.attempt === 2 && Boolean(r.claim),
      'the second claim',
    );
    const start = h.adapter.received.filter((m) => m.method === 'task.start').at(-1)?.params as TaskStartParams;
    expect(start).toMatchObject({ attempt: 2, continue_session: first?.session_ref });
    const launches = h.entries().filter((e) => Array.isArray(e.args)) as unknown as { args: string[] }[];
    expect(launches.at(-1)?.args).toContain('--conversation');
    const opening = (h.entries().filter((e) => typeof e.text === 'string') as unknown as { text: string }[]).at(
      -1,
    )?.text;
    expect(opening).toMatch(/^Friday's verification refused your completion claim\.[\s\S]*Why: add a test for a/);
    expect(opening).toMatch(/give your final answer again in the structured format you were given\.$/);
    expect(opening).not.toContain('This is a new request in the same conversation');
  });
});
