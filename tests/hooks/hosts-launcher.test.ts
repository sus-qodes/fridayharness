/**
 * The bundled hook launcher run as Cursor, Antigravity and Gemini CLI run it (plan M8b.1):
 * `node hook.mjs <vendor> <event>` with the host's input on stdin. The launcher's own rules hold for
 * every host without the daemon; with the daemon, each host's call reaches the same judgment as
 * Claude Code's; and a Claude Code hook that Cursor runs through its import answers nothing.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ANTIGRAVITY_NO_DECISION, claudeCodeHooks, LAUNCHER_VERSION } from '@friday/adapter-claude';
import { GenericHarnessClient } from '@friday/adapter-generic';
import type { TaskView, UiSnapshot, Vendor } from '@friday/protocol';
import { loadProject, privateDirFor, writePrivateFile } from '@friday/sdk';
import { FakeClock, type TestWorkspace, useTestWorkspace } from '@friday/test-support';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initTestProject, startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
import { bundleLauncher, decisionOf, postHook, runLauncher, toolHook } from '../helpers/hooks.js';
import {
  type HostRun,
  hostFixture,
  hostProjectEnv,
  OTHER_VENDORS,
  type OtherVendor,
  postVendorHook,
  runHost,
} from './host-rig.js';

const ws = useTestWorkspace();
let bundleDir = '';
let bundle = '';

beforeAll(async () => {
  bundleDir = mkdtempSync(path.join(os.tmpdir(), 'fri-hosthook-'));
  bundle = (await bundleLauncher(bundleDir)).file;
});
afterAll(() => {
  rmSync(bundleDir, { recursive: true, force: true });
});

/** Puts the launcher where `friday harness config <host>` puts it. */
function install(w: TestWorkspace, vendor: string): string {
  const dir = path.join(w.projectDir, '.friday', 'harness', vendor);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'hook.mjs');
  copyFileSync(bundle, file);
  return file;
}

/** Runs one fixture of `vendor` through the launcher, as the host would. */
function run(
  w: TestWorkspace,
  vendor: OtherVendor,
  name: string,
  patch: Record<string, unknown> = {},
): Promise<HostRun> {
  const f = hostFixture(vendor, name, w.projectDir, patch);
  return runHost(install(w, vendor), [vendor, f.event], f.input, {
    ...hostProjectEnv(vendor, w.projectDir),
    FRIDAY_STATE_DIR: w.stateDir,
  });
}

/** The decision in any host's reply, as one comparable value. */
function decided(vendor: OtherVendor, r: HostRun): { decision: string | null; reason: string } {
  const j = r.json ?? {};
  if (vendor === 'cursor') {
    return { decision: (j.permission as string | undefined) ?? null, reason: String(j.agent_message ?? '') };
  }
  // Codex: a refusal in `hookSpecificOutput`, else nothing (Codex's own approvals decide).
  if (vendor === 'codex') {
    const out = (j.hookSpecificOutput ?? {}) as { permissionDecision?: string; permissionDecisionReason?: string };
    return { decision: out.permissionDecision ?? null, reason: String(out.permissionDecisionReason ?? '') };
  }
  // Antigravity has no reply without a decision (it reads one as a denial): a call Friday did not
  // judge is `ask` there, the person and their own permissions deciding. It is no decision of Friday's.
  if (vendor === 'antigravity' && r.stdout === ANTIGRAVITY_NO_DECISION) return { decision: null, reason: '' };
  const d = (j.decision as string | undefined) ?? null;
  return { decision: d === 'force_ask' ? 'ask' : d, reason: String(j.reason ?? '') };
}

const p = (w: TestWorkspace, ...parts: string[]) => path.join(w.projectDir, ...parts);

describe('every host, with no daemon', () => {
  it('denies protected locations itself, in each host’s reply and exit code', async () => {
    initTestProject(ws());
    const w = ws();
    const cursorWrite = await run(w, 'cursor', 'preToolUse.write', {
      tool_input: { path: p(w, '.claude', 'settings.json'), fileText: '{}' },
    });
    expect([cursorWrite.code, decided('cursor', cursorWrite).decision]).toEqual([2, 'deny']);
    expect(cursorWrite.stderr).toContain('host.config');
    const cursorRead = await run(w, 'cursor', 'beforeReadFile');
    expect([cursorRead.code, decided('cursor', cursorRead)]).toEqual([
      2,
      { decision: 'deny', reason: expect.stringContaining('secrets') },
    ]);
    expect(cursorRead.stdout).not.toContain('SECRET_IN_THE_FILE');
    const agRead = await run(w, 'antigravity', 'PreToolUse.view_file', {
      toolCall: { name: 'view_file', args: { AbsolutePath: p(w, '.friday', 'project.db') } },
    });
    expect([agRead.code, decided('antigravity', agRead)]).toEqual([
      0,
      { decision: 'deny', reason: expect.stringContaining('friday.runtime') },
    ]);
    // The folders where Antigravity and Gemini CLI read hook commands are protected (host.config).
    const agHooks = await run(w, 'antigravity', 'PreToolUse.write_to_file', {
      toolCall: { name: 'write_to_file', args: { TargetFile: p(w, '.agents', 'hooks.json'), CodeContent: '{}' } },
    });
    expect(decided('antigravity', agHooks)).toEqual({
      decision: 'deny',
      reason: expect.stringContaining('host.config'),
    });
    const gemSettings = await run(w, 'gemini', 'BeforeTool.write_file', {
      tool_input: { file_path: p(w, '.gemini', 'settings.json'), content: '{}' },
    });
    expect([gemSettings.code, decided('gemini', gemSettings)]).toEqual([
      2,
      { decision: 'deny', reason: expect.stringContaining('host.config') },
    ]);
    const gemSecret = await run(w, 'gemini', 'BeforeTool.run_shell_command', {
      tool_input: { command: 'cat .env' },
    });
    expect(decided('gemini', gemSecret)).toEqual({ decision: 'deny', reason: expect.stringContaining('secrets') });
    // Codex: a patch of its own hooks file, and a read of a secret, refused with exit 0 as Codex reads it.
    const codexHooks = await run(w, 'codex', 'PreToolUse.apply_patch', {
      tool_input: { command: '*** Begin Patch\n*** Update File: .codex/hooks.json\n@@\n-a\n+b\n*** End Patch\n' },
    });
    expect([codexHooks.code, decided('codex', codexHooks)]).toEqual([
      0,
      { decision: 'deny', reason: expect.stringContaining('host.config') },
    ]);
    const codexSecret = await run(w, 'codex', 'PreToolUse.bash', { tool_input: { command: 'cat .env' } });
    expect(decided('codex', codexSecret)).toEqual({ decision: 'deny', reason: expect.stringContaining('secrets') });
  });

  it('applies the failure rules in each host’s terms: edits paused, commands asked where the host can ask', async () => {
    initTestProject(ws());
    const w = ws();
    const expectRun = async (vendor: OtherVendor, name: string, decision: string | null, reason?: string) => {
      const r = await run(w, vendor, name);
      expect(decided(vendor, r).decision, `${vendor} ${name}: ${r.stdout}`).toBe(decision);
      if (reason) expect(decided(vendor, r).reason, `${vendor} ${name}`).toContain(reason);
      return r;
    };
    expect((await expectRun('cursor', 'preToolUse.write', 'deny', 'edits are paused')).code).toBe(2);
    expect((await expectRun('cursor', 'beforeShellExecution', 'ask', 'Friday is unavailable')).code).toBe(0);
    await expectRun('cursor', 'beforeMCPExecution', 'ask');
    // Cursor's preToolUse cannot ask: the web fetch Friday would ask about is declined, saying why,
    // and promising no approval: with Friday down there is none to grant.
    const fetch = await expectRun('cursor', 'preToolUse.webfetch', 'deny', 'this hook cannot ask a human');
    expect(decided('cursor', fetch).reason).toContain('start Friday');
    expect(decided('cursor', fetch).reason).not.toMatch(/approve/);
    // A session Friday's spawn adapter started has nobody to answer an ask: declined at once, not left waiting.
    for (const [vendor, name] of [
      ['gemini', 'BeforeTool.run_shell_command'],
      ['cursor', 'beforeShellExecution'],
      ['antigravity', 'PreToolUse.run_command'],
    ] as const) {
      const fx = hostFixture(vendor, name, w.projectDir);
      const r = await runHost(install(w, vendor), [vendor, fx.event], fx.input, {
        ...hostProjectEnv(vendor, w.projectDir),
        FRIDAY_STATE_DIR: w.stateDir,
        FRIDAY_SPAWN_RUN: 'run_fixture',
      });
      expect(decided(vendor, r), `${vendor} headless`).toEqual({
        decision: 'deny',
        reason: expect.stringContaining('no human is at this session'),
      });
    }
    // Shell and MCP calls are judged in their own hooks; preToolUse leaves them alone.
    expect((await run(w, 'cursor', 'preToolUse.shell')).stdout).toBe('{}');
    expect((await run(w, 'cursor', 'preToolUse.mcp')).stdout).toBe('{}');
    expect((await run(w, 'cursor', 'beforeMCPExecution.friday')).stdout).toBe('{}');
    expect((await run(w, 'cursor', 'preToolUse.read')).stdout).toBe('{}');
    await expectRun('antigravity', 'PreToolUse.write_to_file', 'deny', 'edits are paused');
    expect((await expectRun('antigravity', 'PreToolUse.run_command', 'ask')).json?.decision).toBe('force_ask');
    expect((await run(w, 'antigravity', 'PreToolUse.invoke_subagent')).stdout).toBe(ANTIGRAVITY_NO_DECISION);
    expect((await expectRun('gemini', 'BeforeTool.replace', 'deny', 'edits are paused')).code).toBe(2);
    await expectRun('gemini', 'BeforeTool.run_shell_command', 'ask', 'a human must confirm');
    await expectRun('gemini', 'BeforeTool.mcp', 'ask');
    for (const name of ['BeforeTool.mcp-friday', 'BeforeTool.write_todos', 'BeforeTool.read_file']) {
      expect(await run(w, 'gemini', name), name).toMatchObject({ code: 0, stdout: '' });
    }
    // Codex cannot ask from a hook: with Friday down, a command is declined, saying why; edits pause.
    await expectRun('codex', 'PreToolUse.apply_patch', 'deny', 'edits are paused');
    await expectRun('codex', 'PreToolUse.bash', 'deny', 'this hook cannot ask a human');
    for (const name of ['PreToolUse.mcp-friday', 'PreToolUse.update_plan']) {
      expect(await run(w, 'codex', name), name).toMatchObject({ code: 0, stdout: '' });
    }

    const agStart = (await run(w, 'antigravity', 'SessionStart')).json as {
      injectSteps: [{ systemMessage: { systemMessage: string } }];
    } | null;
    const gemStart = (await run(w, 'gemini', 'SessionStart')).json as {
      hookSpecificOutput: { additionalContext: string };
    } | null;
    const starts = {
      cursor: (await run(w, 'cursor', 'sessionStart')).json?.additional_context,
      antigravity: agStart?.injectSteps[0].systemMessage.systemMessage,
      gemini: gemStart?.hookSpecificOutput.additionalContext,
    };
    for (const [vendor, text] of Object.entries(starts)) {
      expect(text, vendor).toMatch(/^Friday is not available for this session/);
    }
    for (const [vendor, name] of [
      ['cursor', 'stop'],
      ['antigravity', 'Stop'],
      ['gemini', 'AfterAgent'],
      ['gemini', 'SessionEnd'],
    ] as const) {
      const r = await run(w, vendor, name);
      expect([r.code, r.stdout], `${vendor} ${name}`).toEqual([0, vendor === 'gemini' ? '' : '{}']);
    }
  });

  it('stays out of the way outside a Friday project, answering no decision in each host’s terms', async () => {
    const other = path.join(ws().root, 'not-friday');
    mkdirSync(other, { recursive: true });
    for (const [vendor, name, empty] of [
      ['cursor', 'preToolUse.write', '{}'],
      ['antigravity', 'PreToolUse.write_to_file', ANTIGRAVITY_NO_DECISION],
      ['gemini', 'BeforeTool.write_file', ''],
    ] as const) {
      const f = hostFixture(vendor, name, other);
      const r = await runHost(install(ws(), vendor), [vendor, f.event], f.input, {
        ...hostProjectEnv(vendor, other),
        FRIDAY_STATE_DIR: ws().stateDir,
      });
      expect([r.code, r.stdout], vendor).toEqual([0, empty]);
    }
  });
});

/** A stand-in daemon that records what the launcher sends and answers with `reply`. */
async function fakeDaemon(w: TestWorkspace, reply: (body: Record<string, unknown>) => unknown) {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      raw += c;
    });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      seen.push({ url: req.url ?? '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  w.track({
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const ref = loadProject(w.projectDir);
  const priv = privateDirFor(ref, { FRIDAY_STATE_DIR: w.stateDir });
  const port = (server.address() as { port: number }).port;
  writePrivateFile(
    priv,
    'daemon.json',
    JSON.stringify({ url: `http://127.0.0.1:${port}`, project_id: ref.project_id }),
  );
  writePrivateFile(priv, 'bootstrap.token', 'fake-bootstrap-token-for-tests');
  return { seen, ref };
}

describe('what the launcher sends for another host', () => {
  it('posts Friday’s vocabulary to /hooks/<vendor>/<event>, with the host’s own names beside it and no bodies', async () => {
    initTestProject(ws());
    const w = ws();
    const fake = await fakeDaemon(w, () => ({ ok: true, hook_output: null, judgment: { decision: 'none' } }));
    expect((await run(w, 'gemini', 'BeforeTool.write_file')).stdout).toBe('');
    await run(w, 'cursor', 'beforeShellExecution');
    await run(w, 'antigravity', 'PreToolUse.replace_file_content');
    expect(fake.seen.map((s) => s.url)).toEqual([
      `/api/v1/projects/${fake.ref.project_id}/hooks/gemini/PreToolUse`,
      `/api/v1/projects/${fake.ref.project_id}/hooks/cursor/PreToolUse`,
      `/api/v1/projects/${fake.ref.project_id}/hooks/antigravity/PreToolUse`,
    ]);
    const [gem, cur, ag] = fake.seen;
    expect(gem?.body).toMatchObject({
      schema_version: 1,
      launcher_version: LAUNCHER_VERSION,
      host_pid: process.pid,
      agent_key: null,
      local_decision: null,
      hook: {
        hook_event_name: 'PreToolUse',
        session_id: 'gemini-session-fixture-1',
        tool_name: 'Write',
        tool_input: { file_path: p(w, 'src', 'a.ts') },
      },
      host: { vendor: 'gemini', event: 'BeforeTool', tool_name: 'write_file', version: null, can_ask: true },
    });
    expect(gem?.body.claude_pid).toBeUndefined();
    expect(cur?.body).toMatchObject({
      hook: { tool_name: 'Shell', tool_input: { command: 'git commit -m "fixture"' }, session_id: 'conv_fixture_1' },
      host: { vendor: 'cursor', event: 'beforeShellExecution', version: '3.24.0', can_ask: true },
    });
    expect(ag?.body).toMatchObject({ hook: { tool_name: 'Edit', session_id: 'conv-fixture-1' } });
    const all = JSON.stringify(fake.seen);
    for (const leak of ['BODY', 'example.invalid', 'transcript']) expect(all).not.toContain(leak);
  });

  it('sends nothing for a call another of the host’s hooks carries, and sends a local denial to be recorded', async () => {
    initTestProject(ws());
    const w = ws();
    const fake = await fakeDaemon(w, () => ({ ok: true, hook_output: null, judgment: { decision: 'none' } }));
    expect((await run(w, 'cursor', 'preToolUse.shell')).stdout).toBe('{}');
    expect((await run(w, 'cursor', 'preToolUse.mcp')).stdout).toBe('{}');
    expect((await run(w, 'cursor', 'beforeReadFile', { file_path: p(w, 'README.md') })).stdout).toBe('{}');
    expect(fake.seen).toEqual([]);
    const denied = await run(w, 'cursor', 'beforeReadFile');
    expect(decided('cursor', denied).decision).toBe('deny');
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]?.body).toMatchObject({ local_decision: 'deny', hook: { tool_name: 'Read' } });
    expect(JSON.stringify(fake.seen)).not.toContain('SECRET_IN_THE_FILE');
  });

  it('applies its own rules to a call Cursor sends through the Claude Code hook, and stands down where Cursor runs Friday’s hooks', async () => {
    initTestProject(ws());
    const w = ws();
    const fake = await fakeDaemon(w, () => ({ ok: true, hook_output: null }));
    const claudeFile = install(w, 'claude-code');
    const f = hostFixture('cursor', 'PreToolUse.claude-import', w.projectDir);
    const viaImport = (input: Record<string, unknown>) =>
      runHost(claudeFile, f.launcher_args ?? [], input, { ...f.env, FRIDAY_STATE_DIR: w.stateDir });
    const protectedInput = { ...f.input, tool_input: { path: p(w, '.claude', 'settings.json') } };
    const shellInput = { ...f.input, tool_name: 'Shell', tool_input: { command: 'cat .env' } };

    // No Friday hook in .cursor/hooks.json: nothing else judges Cursor's calls, so the launcher's
    // own rules do, in Claude Code's reply format, and nothing is sent to the daemon.
    expect(await viaImport(f.input)).toMatchObject({ code: 0, stdout: '', stderr: '' });
    for (const input of [protectedInput, shellInput]) {
      const r = await viaImport(input);
      expect(r.code).toBe(0);
      expect(decisionOf(r.json)).toMatchObject({ decision: 'deny' });
    }
    expect(fake.seen).toEqual([]);

    // With Friday's Cursor hooks in place, those judge each call: the import answers nothing, even
    // for a call the launcher would deny itself, so each call is judged once.
    mkdirSync(p(w, '.cursor'), { recursive: true });
    writeFileSync(
      p(w, '.cursor', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [
            { type: 'command', command: 'node .friday/harness/cursor/hook.mjs cursor preToolUse', failClosed: true },
          ],
        },
      }),
    );
    expect(await viaImport(f.input)).toMatchObject({ code: 0, stdout: '', stderr: '' });
    for (const input of [protectedInput, shellInput]) expect((await viaImport(input)).stdout).toBe('');
    expect(fake.seen).toEqual([]);
    // A Claude Code session started from a terminal inside Cursor inherits Cursor's variables, and is still judged.
    const claude = await runLauncher(
      claudeFile,
      'PreToolUse',
      toolHook('PreToolUse', 'Write', { file_path: p(w, 'src', 'a.ts'), content: 'x' }, { projectDir: w.projectDir }),
      { CLAUDE_PROJECT_DIR: w.projectDir, FRIDAY_STATE_DIR: w.stateDir, CURSOR_VERSION: '3.24.0' },
    );
    expect(claude.code).toBe(0);
    expect(fake.seen.map((s) => s.url)).toEqual([
      `/api/v1/projects/${fake.ref.project_id}/hooks/claude-code/PreToolUse`,
    ]);
  });
});

describe('every host, with the daemon', () => {
  /**
   * The owner's static ranking (ADR-0031) lists Gemini CLI for DevOps, not backend work, and does
   * not list Antigravity at all. These tests are about each host's hooks, so each host takes a task
   * of a role it can serve, and Antigravity is added through the project's own extension, which is
   * appended after Friday's ranks and never reorders them.
   */
  const ROLES: Record<string, string | undefined> = { gemini: 'devops' };
  const ANTIGRAVITY_EXTENSION = [
    'routing:',
    '  models:',
    '    - { id: antigravity-test-model, vendors: [antigravity] }',
    '  role_candidates:',
    '    backend_engineer:',
    '      - { model: antigravity-test-model, harness: antigravity }',
  ].join('\n');

  /** One attached session per host, each holding a task of its own scope (one live writer per area). */
  async function sessions(td: TestDaemon) {
    const pid = td.project.project_id;
    const out: Record<string, { task: TaskView; sessionId: string }> = {};
    const sessionOf: Record<string, string> = {
      'claude-code': 'sess-hosts-claude',
      cursor: 'conv_fixture_1',
      antigravity: 'conv-fixture-1',
      gemini: 'gemini-session-fixture-1',
      codex: 'codex-session-fixture-1',
    };
    for (const vendor of ['claude-code', ...OTHER_VENDORS] as const) {
      // The launcher's parent is this test process, as the host is the parent of its hooks.
      const client = new GenericHarnessClient(td.bootstrap, {
        harness_key: `${vendor}:${pid}:pid:${process.pid}`,
        vendor: vendor as Vendor,
        name: vendor,
        attach_mode: 'attach',
        project_id: pid,
        capabilities: { hooks: true, mcp_tools: true },
        agent_key: `dev-${vendor}`,
        host: { pid: process.pid, session_id: sessionOf[vendor] as string },
        // Claimed, and ignored: an attached session's level comes from its hooks reaching the daemon.
        enforcement_level: 'L1',
      });
      await client.register();
      // Every host's session takes work once its hooks reach the daemon (ADR-0016, plan M8b).
      const daemon = { url: td.url, projectId: pid, token: td.daemon.tokens.bootstrap };
      const start = { session_id: sessionOf[vendor], cwd: td.project.root, hook_event_name: 'SessionStart' };
      if (vendor === 'claude-code') {
        expect((await postHook(daemon, 'SessionStart', start, { claudePid: process.pid })).status).toBe(200);
      } else {
        const before = td.daemon.state.q.harnessBySession(pid, vendor, sessionOf[vendor] as string);
        expect(before?.enforcement_level, vendor).toBe('L0');
        const posted = await postVendorHook(daemon, vendor, 'SessionStart', {
          host_pid: process.pid,
          hook: start,
          host: { vendor, event: 'SessionStart', version: vendor === 'cursor' ? '3.24.0' : null, can_ask: true },
        });
        expect(posted.status, vendor).toBe(200);
      }
      const task = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
        summary: `Work for ${vendor}`,
        ...(ROLES[vendor] ? { role: ROLES[vendor] } : {}),
        scope: { write: [`src/${vendor}/**`], read: [] },
        assign_agent_key: `dev-${vendor}`,
      });
      await client.claim({ next: true });
      out[vendor] = { task, sessionId: sessionOf[vendor] as string };
    }
    return out;
  }

  it('reaches the same judgment for each host’s call as for Claude Code’s, and links each session by its own id', async () => {
    const td = await startTestDaemon(ws(), {
      git: true,
      legacyWorkspace: true,
      extensions: [claudeCodeHooks()],
      extraConfig: ANTIGRAVITY_EXTENSION,
    });
    const w = ws();
    const s = await sessions(td);
    const pid = td.project.project_id;

    // Claude Code first, the reference.
    const claudeFile = install(w, 'claude-code');
    const claudeEdit = await runLauncher(
      claudeFile,
      'PreToolUse',
      toolHook(
        'PreToolUse',
        'Edit',
        { file_path: p(w, 'backend', 'x.ts'), old_string: 'a', new_string: 'b' },
        {
          projectDir: w.projectDir,
          sessionId: 'sess-hosts-claude',
        },
      ),
      { CLAUDE_PROJECT_DIR: w.projectDir, FRIDAY_STATE_DIR: w.stateDir },
    );
    expect(decisionOf(claudeEdit.json)).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining(`outside the scope of ${s['claude-code']?.task.task_id}`),
    });

    const outside = {
      cursor: () => run(w, 'cursor', 'preToolUse.write', { tool_input: { path: p(w, 'backend', 'x.ts') } }),
      antigravity: () =>
        run(w, 'antigravity', 'PreToolUse.replace_file_content', {
          toolCall: { name: 'replace_file_content', args: { TargetFile: p(w, 'backend', 'x.ts') } },
        }),
      gemini: () => run(w, 'gemini', 'BeforeTool.replace', { tool_input: { file_path: p(w, 'backend', 'x.ts') } }),
      codex: () =>
        run(w, 'codex', 'PreToolUse.apply_patch', {
          tool_input: {
            command: `*** Begin Patch\n*** Update File: ${p(w, 'backend', 'x.ts')}\n@@\n-a\n+b\n*** End Patch\n`,
          },
        }),
    };
    const inside = {
      cursor: () => run(w, 'cursor', 'preToolUse.write', { tool_input: { path: p(w, 'src', 'cursor', 'a.ts') } }),
      antigravity: () =>
        run(w, 'antigravity', 'PreToolUse.write_to_file', {
          toolCall: { name: 'write_to_file', args: { TargetFile: p(w, 'src', 'antigravity', 'a.ts') } },
        }),
      gemini: () =>
        run(w, 'gemini', 'BeforeTool.write_file', { tool_input: { file_path: p(w, 'src', 'gemini', 'a.ts') } }),
      codex: () =>
        run(w, 'codex', 'PreToolUse.apply_patch', {
          tool_input: { command: '*** Begin Patch\n*** Add File: src/codex/a.ts\n+x\n*** End Patch\n' },
        }),
    };
    for (const vendor of OTHER_VENDORS) {
      const out = await outside[vendor]();
      const verdict = decided(vendor, out);
      expect(verdict.decision, vendor).toBe('deny');
      // Where the host's hook can ask its own person, the agent is told how to ask; where it
      // cannot, Friday asks the person for that file itself and says so (2026-11-18).
      const reason = String(verdict.reason);
      if (reason.includes('outside the files this task may change')) {
        expect(reason, vendor).toMatch(/The person was asked in Friday \(approval apr_/);
      } else {
        expect(reason, vendor).toContain(`outside the scope of ${s[vendor]?.task.task_id}`);
      }
      // Antigravity and Codex read a refusal from the reply, with exit 0.
      if (vendor !== 'antigravity' && vendor !== 'codex') expect(out.code, vendor).toBe(2);
      const ok = await inside[vendor]();
      // No decision of Friday's, except in Antigravity, which takes no reply without one: there a
      // write inside the task's scope is told to go ahead.
      expect([ok.code, decided(vendor, ok).decision], vendor).toEqual([0, vendor === 'antigravity' ? 'allow' : null]);
    }
    // One rule decided all five, each recorded once with the session's agent as the actor.
    const evaluated = td.daemon.state.store
      .readSince(pid, 0, { types: ['policy.evaluated'], limit: 1000 })
      .map((e) => (e.payload as { rule: string }).rule);
    expect(evaluated.filter((r) => r === 'write.outside_scope')).toHaveLength(5);
    expect(evaluated.filter((r) => r === 'write.in_scope')).toHaveLength(4);

    // A command a human decides: asked in the hosts' own way, as Claude Code is asked.
    const claudeCommit = await runLauncher(
      claudeFile,
      'PreToolUse',
      toolHook(
        'PreToolUse',
        'Bash',
        { command: 'git commit -m "fixture"' },
        {
          projectDir: w.projectDir,
          sessionId: 'sess-hosts-claude',
        },
      ),
      { CLAUDE_PROJECT_DIR: w.projectDir, FRIDAY_STATE_DIR: w.stateDir },
    );
    expect(decisionOf(claudeCommit.json)?.decision).toBe('ask');
    expect(decided('cursor', await run(w, 'cursor', 'beforeShellExecution')).decision).toBe('ask');
    expect((await run(w, 'antigravity', 'PreToolUse.run_command')).json?.decision).toBe('force_ask');
    expect(decided('gemini', await run(w, 'gemini', 'BeforeTool.run_shell_command')).decision).toBe('ask');
    // Codex cannot ask from a hook: the person is asked in Friday, and the call waits for them.
    expect(
      decided(
        'codex',
        await run(w, 'codex', 'PreToolUse.bash', { tool_input: { command: 'git commit -m "fixture"' } }),
      ),
    ).toEqual({ decision: 'deny', reason: expect.stringMatching(/The person was asked in Friday \(approval apr_/) });

    // Each session is the host's own, linked by the host's session id, at the level its hooks give:
    // Cursor without Friday's .cursor/hooks.json is unverified, Antigravity's App was not seen with a
    // failing hook (its CLI refuses the call), and Gemini CLI and Codex fail open.
    const levels: Record<OtherVendor, string> = {
      cursor: 'unverified',
      antigravity: 'unverified',
      gemini: 'degraded',
      // Codex 0.173 ran a call whose hook crashed or timed out (live, 2026-12-03).
      codex: 'degraded',
    };
    for (const vendor of OTHER_VENDORS) {
      const h = td.daemon.state.q.harnessBySession(pid, vendor, s[vendor]?.sessionId as string);
      expect(h?.vendor, vendor).toBe(vendor);
      expect(h?.hooks_seen_at, vendor).toBeTruthy();
      expect([h?.enforcement_level, h?.enforcement_status], vendor).toEqual(['L1', levels[vendor]]);
    }
  });

  it('gives each host its context at session start, asks through a pending approval where the hook cannot ask, and nudges a stop once', async () => {
    const td = await startTestDaemon(ws(), {
      git: true,
      legacyWorkspace: true,
      extensions: [claudeCodeHooks()],
      extraConfig: ANTIGRAVITY_EXTENSION,
    });
    const w = ws();
    const s = await sessions(td);
    const cursorStart = (await run(w, 'cursor', 'sessionStart')).json?.additional_context;
    expect(cursorStart).toContain('<friday-context');
    expect(cursorStart).toContain(s.cursor?.task.task_id);
    const agStart = (await run(w, 'antigravity', 'SessionStart')).json?.injectSteps as [
      { systemMessage: { systemMessage: string } },
    ];
    expect(agStart[0].systemMessage.systemMessage).toContain(s.antigravity?.task.task_id);
    const gemStart = (await run(w, 'gemini', 'SessionStart')).json?.hookSpecificOutput as { additionalContext: string };
    expect(gemStart.additionalContext).toContain(s.gemini?.task.task_id);
    const codexStart = (await run(w, 'codex', 'SessionStart')).json?.hookSpecificOutput as {
      additionalContext: string;
    };
    expect(codexStart.additionalContext).toContain(s.codex?.task.task_id);

    // Cursor's preToolUse cannot ask: a human's decision is one pending approval, and the call waits for it.
    const fetch1 = await run(w, 'cursor', 'preToolUse.webfetch');
    expect(decided('cursor', fetch1)).toEqual({
      decision: 'deny',
      reason: expect.stringMatching(/The person was asked in Friday \(approval [a-z]+_[0-9a-z]+\)/),
    });
    const fetch2 = await run(w, 'cursor', 'preToolUse.webfetch');
    expect(decided('cursor', fetch2).reason).toBe(decided('cursor', fetch1).reason);
    expect(td.daemon.state.q.approvals(td.project.project_id, 'pending')).toHaveLength(1);

    // A stop the human made (Cursor's "aborted"), or one at a step limit, is never held: the host
    // would send Friday's message as the next prompt, against the human's decision.
    expect((await run(w, 'cursor', 'stop.aborted')).stdout).toBe('{}');
    expect((await run(w, 'antigravity', 'Stop.max_steps')).stdout).toBe('{}');
    // Stops: a RUNNING task with nothing reported holds the session once; the next stop passes.
    const followups = [];
    for (let i = 0; i < 3; i += 1) followups.push((await run(w, 'cursor', 'stop')).json?.followup_message ?? null);
    expect(followups[0]).toContain(s.cursor?.task.task_id);
    expect(followups[1]).toBeNull();
    expect(followups[2]).toContain('nothing was reported this turn');
    const agStop = await run(w, 'antigravity', 'Stop');
    expect(agStop.json).toMatchObject({
      decision: 'continue',
      reason: expect.stringContaining('friday_report_progress'),
    });
    // Gemini CLI says when it is already continuing for a stop hook.
    const gemStop = await run(w, 'gemini', 'AfterAgent');
    expect(gemStop.json).toMatchObject({ decision: 'deny', reason: expect.stringContaining('friday_report_progress') });
    expect((await run(w, 'gemini', 'AfterAgent', { stop_hook_active: true })).stdout).toBe('');
    // Codex: the reason becomes its next prompt, once.
    const codexStop = await run(w, 'codex', 'Stop');
    expect(codexStop.json).toMatchObject({
      decision: 'block',
      reason: expect.stringContaining('friday_report_progress'),
    });
    expect((await run(w, 'codex', 'Stop', { stop_hook_active: true })).stdout).toBe('');
  });

  it('serves only the hosts it knows', async () => {
    const td = await startTestDaemon(ws(), { git: true, extensions: [claudeCodeHooks()] });
    const daemon = { url: td.url, projectId: td.project.project_id, token: td.daemon.tokens.bootstrap };
    const unknown = await postVendorHook(daemon, 'october', 'PreToolUse', { hook: {} });
    expect(unknown.status).toBe(400);
    const gem = await postVendorHook(daemon, 'gemini', 'PreToolUse', {
      host_pid: 1234,
      hook: {
        hook_event_name: 'PreToolUse',
        session_id: 'g-1',
        tool_name: 'Write',
        tool_input: { file_path: 'src/a.ts' },
      },
      host: { vendor: 'gemini', event: 'BeforeTool', tool_name: 'write_file', version: null, can_ask: true },
    });
    expect(gem.status).toBe(200);
    // An unknown session's write is judged as Claude Code's is; Claude Code's output stays empty for another host.
    const claude = await postHook(daemon, 'PreToolUse', {
      hook_event_name: 'PreToolUse',
      session_id: 'c-1',
      tool_name: 'Write',
      tool_input: { file_path: 'src/a.ts' },
    });
    const claudeDecision = decisionOf(claude.body.hook_output);
    expect(claudeDecision).not.toBeNull();
    expect(gem.body).toMatchObject({
      ok: true,
      hook_output: null,
      judgment: { decision: claudeDecision?.decision, reason: claudeDecision?.reason.replace(/^Friday: /, '') },
    });
    const protectedWrite = await postVendorHook(daemon, 'gemini', 'PreToolUse', {
      host_pid: 1234,
      hook: {
        hook_event_name: 'PreToolUse',
        session_id: 'g-1',
        tool_name: 'Write',
        tool_input: { file_path: path.join(td.project.root, '.gemini', 'settings.json') },
      },
    });
    expect(protectedWrite.body).toMatchObject({
      judgment: { decision: 'deny', reason: expect.stringContaining('host.config') },
    });
    const mismatch = await postVendorHook(daemon, 'cursor', 'Stop', { hook: { hook_event_name: 'PreToolUse' } });
    expect(mismatch.status).toBe(400);
  });
});

/**
 * `/friday` in Antigravity with nothing to take (2026-11-19, the fix list's C3; the trial's U8 and
 * F21): it cost a model call, 1.3k tokens, for the agent to find out and say so. Friday answers
 * Antigravity's PreInvocation hook for the first model call of a turn: a `/friday` prompt with no
 * task for the agent ends the turn before the model is called. Anything else goes on as before.
 */
describe('/friday in Antigravity, before the model is called', () => {
  it('ends the turn with Friday’s words when nothing waits for the agent, and only then', async () => {
    const td = await startTestDaemon(ws(), {
      extensions: [claudeCodeHooks()],
      extraConfig: [
        'routing:',
        '  models:',
        '    - { id: antigravity-test-model, vendors: [antigravity] }',
        '  role_candidates:',
        '    backend_engineer:',
        '      - { model: antigravity-test-model, harness: antigravity }',
      ].join('\n'),
    });
    const w = ws();
    const pid = td.project.project_id;
    const client = new GenericHarnessClient(td.bootstrap, {
      harness_key: `antigravity:${pid}:pid:${process.pid}`,
      vendor: 'antigravity',
      name: 'antigravity',
      attach_mode: 'attach',
      project_id: pid,
      capabilities: { hooks: true },
      agent_key: 'ag-1',
      host: { pid: process.pid, session_id: 'conv-fixture-1' },
      enforcement_level: 'L1',
    });
    await client.register();
    // Its hooks reach Friday, as at the start of a session.
    expect((await run(w, 'antigravity', 'SessionStart')).code).toBe(0);
    const prompt = (lastUserInput: string, invocationNum = 0) =>
      run(w, 'antigravity', 'PreInvocation', { lastUserInput, invocationNum });

    // Nothing waits for ag-1: the turn ends before the model is called, in the exact shape of
    // Antigravity's guide. A reply with one unknown field is rejected whole and the model is called
    // anyway: that is what every live session did until 2026-11-23.
    const halted = await prompt('/friday');
    expect(halted.code).toBe(0);
    expect(halted.json).toEqual({
      terminationBehavior: 'terminate',
      injectSteps: [{ errorMessage: { userMessage: expect.stringContaining('nothing waits for ag-1 right now') } }],
    });
    expectAntigravityContract('PreInvocation', halted.json);
    // The command as Antigravity may pass it: expanded into Friday's skill.
    const expanded = await prompt('---\nname: friday\n---\n<!-- friday:skill -->\n# Friday\n\nThe user asked you…');
    expect(expanded.json).toMatchObject({ terminationBehavior: 'terminate' });
    expectAntigravityContract('PreInvocation', expanded.json);
    // Any other prompt, and every later model call of a turn, go on as before.
    expect((await prompt('fix the login page')).stdout).toBe('{}');
    expect((await prompt('/fridays-list')).stdout).toBe('{}');
    expect((await prompt('/friday', 3)).stdout).toBe('{}');
    // What the host passed for a slash command is recorded: a live session shows its shape.
    const seen = td.daemon.state.store
      .readSince(pid, 0, { types: ['harness.prompt_seen'], limit: 10 })
      .map((e) => e.payload as { friday_command: boolean; starts: string });
    expect(seen.map((s) => [s.friday_command, s.starts.slice(0, 8)])).toEqual([
      [true, '/friday'],
      [true, '---\nname'],
      [false, '/fridays'],
    ]);

    // A task for ag-1: the turn goes on, and the model takes it as the skill says.
    await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Inspect the project with Antigravity',
      kind: 'research',
      scope: { write: [], read: ['**'] },
      assign_agent_key: 'ag-1',
    });
    expect((await prompt('/friday')).stdout).toBe('{}');

    // Paused, nothing can be taken: said so, still before the model is called.
    await td.operator.post(td.operator.projectPath('/control/pause'), {});
    const paused = await prompt('/friday');
    expect(JSON.stringify(paused.json)).toContain('Friday is paused');
    expectAntigravityContract('PreInvocation', paused.json);
  });

  it('a Codex its person opens: "take your Friday task" with nothing to take ends before the model is called (2026-12-03)', async () => {
    const td = await startTestDaemon(ws(), { extensions: [claudeCodeHooks()] });
    const w = ws();
    const pid = td.project.project_id;
    const client = new GenericHarnessClient(td.bootstrap, {
      harness_key: `codex:${pid}:pid:${process.pid}`,
      vendor: 'codex',
      name: 'codex',
      attach_mode: 'attach',
      project_id: pid,
      capabilities: { hooks: true, mcp_tools: true },
      agent_key: 'codex-ide-1',
      host: { pid: process.pid, session_id: 'codex-session-fixture-1' },
      enforcement_level: 'L1',
    });
    await client.register();
    expect((await run(w, 'codex', 'SessionStart')).code).toBe(0);
    const prompt = (p: string) => run(w, 'codex', 'UserPromptSubmit', { prompt: p });
    const halted = await prompt('take your Friday task');
    expect(halted.json).toEqual({
      decision: 'block',
      reason: expect.stringContaining('nothing waits for codex-ide-1'),
    });
    expect((await prompt('Take my Friday task.')).json?.decision).toBe('block');
    // Any other prompt goes on as before.
    expect((await prompt('take your Friday task and also refactor the cart')).stdout).toBe('');
    expect((await prompt('fix the login page')).stdout).toBe('');
  });

  /**
   * The first `/friday` of a new session came before the session's MCP server had connected: the
   * model ran without Friday's tools and spent about 1k tokens to say "type /friday again" (live
   * test, 2026-11-23). With a task waiting, the hooks say so themselves; once the server has taken
   * the session over, or a minute on, the model goes on as before.
   */
  it('says Friday’s tools are still starting when a task waits and the session’s MCP server has not connected', async () => {
    const td = await agDaemon();
    const w = ws();
    const prompt = (lastUserInput: string) =>
      run(w, 'antigravity', 'PreInvocation', { lastUserInput, invocationNum: 0 });
    // Hooks first, as Antigravity starts them: they register the session, with no tools yet.
    expect((await run(w, 'antigravity', 'SessionStart')).code).toBe(0);
    await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Inspect the project with Antigravity',
      kind: 'research',
      scope: { write: [], read: ['**'] },
      assign_agent_key: 'ag-1',
    });
    const starting = await prompt('/friday');
    expect(starting.json).toEqual({
      terminationBehavior: 'terminate',
      injectSteps: [{ errorMessage: { userMessage: expect.stringContaining("Friday's tools are still starting") } }],
    });
    expectAntigravityContract('PreInvocation', starting.json);
    // Anything else typed meanwhile goes on.
    expect((await prompt('fix the login page')).stdout).toBe('{}');

    // The session's MCP server connects and takes the session over: the model takes the task.
    const pid = td.project.project_id;
    await new GenericHarnessClient(td.bootstrap, {
      harness_key: `antigravity:${pid}:pid:${process.pid + 1}`,
      vendor: 'antigravity',
      name: 'antigravity',
      attach_mode: 'attach',
      project_id: pid,
      capabilities: { mcp_tools: true, hooks: true },
      agent_key: 'ag-1',
      host: { pid: process.pid + 1, session_id: 'conv-fixture-1' },
      enforcement_level: 'L1',
    }).register();
    expect((await prompt('/friday')).stdout).toBe('{}');
  });

  it('leaves /friday to the model a minute after the hooks registered, if the MCP server never connects', async () => {
    const clock = new FakeClock(new Date().toISOString());
    const td = await agDaemon(clock);
    const w = ws();
    expect((await run(w, 'antigravity', 'SessionStart')).code).toBe(0);
    const task = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Inspect the project with Antigravity',
      kind: 'research',
      scope: { write: [], read: ['**'] },
      assign_agent_key: 'ag-1',
    });
    const snapshot = () => td.operator.get<UiSnapshot>(td.operator.projectPath('/ui/snapshot'));
    const assertWaitingForTools = async () => {
      const board = await snapshot();
      expect(board.harnesses.find((h) => h.vendor === 'antigravity')?.antigravity_readiness).toMatchObject({
        code: 'tools_missing',
        reason: expect.stringContaining('reload the Friday MCP server'),
      });
      expect(board.tasks.find((t) => t.task_id === task.task_id)).toMatchObject({
        status: 'READY',
        reserved_for_agent_key: 'ag-1',
        waits_for: 'agent_not_ready',
      });
    };
    await assertWaitingForTools();
    const { daemon, project } = td;
    const hookOnly = daemon.state.q.harnessBySession(project.project_id, 'antigravity', 'conv-fixture-1');
    expect(hookOnly).toBeDefined();
    const token = daemon.state.issueToken(project.project_id, 'harness', hookOnly?.harness_id);
    const hookClient = td.bootstrap.withToken(token, 'harness');
    await expect(hookClient.rpc('task.claim', { next: true })).rejects.toMatchObject({
      errorName: 'harness_unavailable',
      message: expect.stringContaining('Friday’s tools have not connected'),
    });

    clock.advance(59_999);
    const early = await run(w, 'antigravity', 'PreInvocation', { lastUserInput: '/friday', invocationNum: 0 });
    expect(early.json).toMatchObject({ terminationBehavior: 'terminate' });
    clock.advance(1);
    const late = await run(w, 'antigravity', 'PreInvocation', { lastUserInput: '/friday', invocationNum: 0 });
    expect(late.stdout).toBe('{}');
    await assertWaitingForTools();
    // After the 60s model fallback, the claim gate still refuses an unready session.
    await expect(hookClient.rpc('task.claim', { next: true })).rejects.toMatchObject({
      errorName: 'harness_unavailable',
      message: expect.stringContaining('Friday’s tools have not connected'),
    });

    const pid = td.project.project_id;
    const client = new GenericHarnessClient(td.bootstrap, {
      harness_key: `antigravity:${pid}:pid:${process.pid + 1}`,
      vendor: 'antigravity',
      name: 'Antigravity',
      attach_mode: 'attach',
      project_id: pid,
      capabilities: { mcp_tools: true, hooks: true },
      agent_key: 'ag-1',
      host: { pid: process.pid + 1, cwd: td.project.root },
    });
    const real = await client.register();
    expect(real.shadow).toBe(false);
    expect((await run(w, 'antigravity', 'PreInvocation', { lastUserInput: '/friday', invocationNum: 0 })).stdout).toBe(
      '{}',
    );
    const ready = await snapshot();
    expect(ready.harnesses.find((h) => h.harness_id === real.harness_id)?.antigravity_readiness).toEqual({
      code: 'ready',
    });
    expect(ready.tasks.find((t) => t.task_id === task.task_id)?.waits_for).toBe('your_turn');
    expect((await client.call('task.claim', { next: true })).task.task_id).toBe(task.task_id);
  });

  it('distinguishes missing_receipt, policy_blocked, and stale_session readiness states cleanly', async () => {
    const clock = new FakeClock(new Date().toISOString());
    const td = await agDaemon(clock);
    const w = ws();
    // Simulate a configured .agents/mcp_config.json + launch-mcp.mjs with no install.json receipt.
    mkdirSync(path.join(w.projectDir, '.friday', 'harness', 'antigravity'), { recursive: true });
    writeFileSync(path.join(w.projectDir, '.friday', 'harness', 'antigravity', 'launch-mcp.mjs'), '// stub\n');
    mkdirSync(path.join(w.projectDir, '.agents'), { recursive: true });
    writeFileSync(path.join(w.projectDir, '.agents', 'mcp_config.json'), '{"mcpServers":{"friday":{}}}\n');
    const savedStateDir = process.env.FRIDAY_STATE_DIR;
    process.env.FRIDAY_STATE_DIR = w.stateDir;
    try {
      expect(existsSync(path.join(w.stateDir, 'install.json'))).toBe(false);
      expect((await run(w, 'antigravity', 'SessionStart')).code).toBe(0);
      const withMissing = await td.operator.get<UiSnapshot>(td.operator.projectPath('/ui/snapshot'));
      expect(withMissing.antigravity_setup).toMatchObject({ configured: true, receipt: 'missing' });
      expect(withMissing.harnesses.find((h) => h.vendor === 'antigravity')?.antigravity_readiness).toMatchObject({
        code: 'missing_receipt',
      });

      // Fresh MCP session with no hooks -> policy_blocked (L0) -> advances past lease -> stale_session.
      const pid = td.project.project_id;
      const mcp = new GenericHarnessClient(td.bootstrap, {
        harness_key: `antigravity:${pid}:pid:${process.pid + 77}`,
        vendor: 'antigravity',
        name: 'Antigravity',
        attach_mode: 'attach',
        project_id: pid,
        capabilities: { mcp_tools: true, hooks: true },
        agent_key: 'ag-mcp-only',
        host: { pid: process.pid + 77, cwd: td.project.root },
      });
      const reg = await mcp.register();
      const policyBlocked = await td.operator.get<UiSnapshot>(td.operator.projectPath('/ui/snapshot'));
      expect(policyBlocked.harnesses.find((h) => h.harness_id === reg.harness_id)?.antigravity_readiness?.code).toBe(
        'policy_blocked',
      );
      await expect(mcp.call('task.claim', { next: true })).rejects.toMatchObject({
        errorName: 'enforcement_insufficient',
      });

      clock.advance(td.daemon.state.config.leaseTtlMs + 1);
      const stale = await td.operator.get<UiSnapshot>(td.operator.projectPath('/ui/snapshot'));
      expect(stale.harnesses.find((h) => h.harness_id === reg.harness_id)?.antigravity_readiness?.code).toBe(
        'stale_session',
      );
      await expect(mcp.call('task.claim', { next: true })).rejects.toMatchObject({
        errorName: 'harness_disconnected',
      });
    } finally {
      if (savedStateDir === undefined) delete process.env.FRIDAY_STATE_DIR;
      else process.env.FRIDAY_STATE_DIR = savedStateDir;
    }
  });
});

/** A daemon with Friday's hooks and an Antigravity agent `ag-1` named on this machine. */
async function agDaemon(clock?: FakeClock): Promise<TestDaemon> {
  const td = await startTestDaemon(ws(), {
    ...(clock ? { clock } : {}),
    extensions: [claudeCodeHooks()],
    extraConfig: [
      'routing:',
      '  models:',
      '    - { id: antigravity-test-model, vendors: [antigravity] }',
      '  role_candidates:',
      '    backend_engineer:',
      '      - { model: antigravity-test-model, harness: antigravity }',
    ].join('\n'),
  });
  // Antigravity's name on this machine, as `friday harness config antigravity` writes it.
  const w = ws();
  writePrivateFile(
    privateDirFor(loadProject(w.projectDir), { FRIDAY_STATE_DIR: w.stateDir }),
    'agent.json',
    JSON.stringify({ hosts: { antigravity: 'ag-1' } }),
  );
  return td;
}

/**
 * Antigravity's reply contract, from the hooks guide shipped with its CLI
 * (`agy-customizations/docs/hooks.md`): the keys each event reads, and the four kinds of injected
 * step. Antigravity rejects a reply with any other field, whole.
 */
function expectAntigravityContract(event: 'PreInvocation' | 'SessionStart', reply: unknown): void {
  const keys = { PreInvocation: ['injectSteps', 'terminationBehavior'], SessionStart: ['injectSteps'] }[event];
  const r = reply as Record<string, unknown>;
  for (const k of Object.keys(r)) expect(keys, `unknown field "${k}" in ${event}'s reply`).toContain(k);
  if ('terminationBehavior' in r) expect(['', 'terminate']).toContain(r.terminationBehavior);
  for (const step of (r.injectSteps ?? []) as Record<string, unknown>[]) {
    const kinds = Object.keys(step);
    expect(kinds).toHaveLength(1);
    const [kind] = kinds as [string];
    const body = step[kind];
    if (kind === 'userMessage' || kind === 'ephemeralMessage') expect(typeof body).toBe('string');
    else if (kind === 'errorMessage') expect(Object.keys(body as object)).toEqual(['userMessage']);
    else if (kind === 'systemMessage') {
      for (const k of Object.keys(body as object)) expect(['systemMessage', 'metadata']).toContain(k);
    } else expect.fail(`unknown step "${kind}" in ${event}'s reply`);
  }
}
