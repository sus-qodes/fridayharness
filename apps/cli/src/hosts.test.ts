import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentHost } from '@friday/protocol';
import { loadModelCatalog, ROLE_REGISTRY_SOURCE } from '@friday/routing';
import { pcSetupGrants, setWorkerPreference, workerPreference } from '@friday/sdk';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsageError } from './context.js';
import {
  applyHostPlans,
  codexBlock,
  connectionRows,
  detectHost,
  hostEntry,
  hostFile,
  type MachineFindings,
  type MachineScan,
  machineLauncherPath,
  mergeCodexConfig,
  mergeJsonEntry,
  planHost,
  planHosts,
  registerHostsCommands,
  scanReport,
  workerChoice,
  writeMachineLauncher,
} from './hosts.js';

/** Host setup (ADR-0036) against a temporary home and state folder: never the developer's. */

let home: string;
let state: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'friday-hosts-home-'));
  state = mkdtempSync(path.join(tmpdir(), 'friday-hosts-state-'));
  env = { PATH: '', FRIDAY_HOSTS_HOME: home, FRIDAY_STATE_DIR: state };
  writeFileSync(path.join(state, 'install.json'), JSON.stringify({ mcp_server_entry: 'C:/friday/mcp.mjs' }));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
});

const L = 'C:/state/hosts/friday-local-mcp.mjs';

it.runIf(process.platform === 'win32')('finds a Windows Antigravity IDE install outside PATH', () => {
  const ide = path.join(home, 'Programs', 'Antigravity IDE', 'Antigravity IDE.exe');
  const app = path.join(path.dirname(ide), 'resources', 'app');
  mkdirSync(app, { recursive: true });
  writeFileSync(ide, '');
  writeFileSync(path.join(app, 'product.json'), '{"ideVersion":"2.9.0","version":"1.107.0"}');
  writeFileSync(path.join(app, 'package.json'), '{"version":"1.107.0"}');
  expect(detectHost('antigravity', { ...env, LOCALAPPDATA: home })).toMatchObject({
    installed: true,
    where: ide,
    version: '2.9.0',
  });
});

describe('mergeJsonEntry', () => {
  it("sets Friday's entry, keeps every other key, and is byte-stable once it is right", () => {
    const entry = hostEntry('claude-code', L) as Record<string, unknown>;
    const first = mergeJsonEntry(null, ['mcpServers', 'friday'], entry);
    expect(first).toMatchObject({ state: 'missing', changed: true });
    expect(JSON.parse(first.text as string)).toEqual({ mcpServers: { friday: entry } });
    const user = '{\n    "theme": "dark",\n    "mcpServers": { "other": { "command": "x" } }\n}\n';
    const merged = mergeJsonEntry(user, ['mcpServers', 'friday'], entry);
    expect(merged.state).toBe('missing');
    expect(JSON.parse(merged.text as string)).toEqual({
      theme: 'dark',
      mcpServers: { other: { command: 'x' }, friday: entry },
    });
    // Right already: the text is returned as it is, formatting and all.
    const again = mergeJsonEntry(merged.text, ['mcpServers', 'friday'], entry);
    expect(again).toEqual({ state: 'configured', text: merged.text, changed: false });
    // A different launcher: outdated, rewritten.
    const moved = mergeJsonEntry(merged.text, ['mcpServers', 'friday'], hostEntry('claude-code', 'D:/x.mjs'));
    expect(moved.state).toBe('outdated');
    expect(moved.text).toContain('D:/x.mjs');
    // Removed: the user's keys stay; a file that held only Friday's part goes.
    const removed = mergeJsonEntry(merged.text, ['mcpServers', 'friday'], null);
    expect(JSON.parse(removed.text as string)).toEqual({ theme: 'dark', mcpServers: { other: { command: 'x' } } });
    expect(mergeJsonEntry(first.text, ['mcpServers', 'friday'], null).text).toBeNull();
    expect(mergeJsonEntry(user, ['mcpServers', 'friday'], null)).toMatchObject({ changed: false, text: user });
  });

  it('leaves a file it cannot read as JSON, or whose section is not an object, alone', () => {
    expect(mergeJsonEntry('{ not json', ['mcpServers', 'friday'], {})).toEqual({
      state: 'manual',
      text: null,
      changed: false,
    });
    expect(mergeJsonEntry('{"mcpServers": []}', ['mcpServers', 'friday'], {})).toMatchObject({ state: 'manual' });
  });
});

describe('mergeCodexConfig', () => {
  it('owns one marked block and keeps the rest byte for byte', () => {
    const user = 'model = "gpt-6"\n\n[sandbox]\nmode = "workspace-write"\n';
    const added = mergeCodexConfig(user, L, true) as string;
    expect(added.startsWith(`${user}\n# >>> friday`)).toBe(true);
    expect(added.endsWith(codexBlock(L))).toBe(true);
    expect(mergeCodexConfig(added, L, true)).toBe(added);
    expect(mergeCodexConfig(added, L, false)).toBe(user);
    expect(mergeCodexConfig(null, L, false)).toBeNull();
    expect(mergeCodexConfig(codexBlock(L), L, false)).toBeNull();
    expect(mergeCodexConfig('[mcp_servers.friday]\ncommand = "mine"\n', L, true)).toBe('manual');
  });
});

describe('planHost and applyHostPlans', () => {
  it('writes, keeps the backup, is byte-stable, and removes, per host file', () => {
    const launcher = writeMachineLauncher(env);
    expect(launcher).toBe(machineLauncherPath(env));
    expect(readFileSync(launcher, 'utf8')).toContain(JSON.stringify(state));
    // A user file with its own content, to be kept.
    const claude = hostFile('claude-code', home) as string;
    writeFileSync(claude, '{"numStartups": 3}\n');
    const named = ['claude-code', 'codex', 'gemini', 'opencode', 'cursor', 'deepseek', 'antigravity'] as const;
    const plans = planHosts({ env, mode: 'install', named: [...named] });
    expect(plans.map((p) => [p.host, p.entry, p.change ? 'write' : 'none'])).toEqual([
      ['claude-code', 'missing', 'write'],
      ['codex', 'missing', 'write'],
      ['gemini', 'missing', 'write'],
      ['opencode', 'missing', 'write'],
      ['cursor', 'missing', 'write'],
      ['deepseek', 'missing', 'write'],
      ['antigravity', 'none', 'none'],
    ]);
    const report = applyHostPlans(plans, env);
    expect(report.launcher_present).toBe(true);
    expect(JSON.parse(readFileSync(claude, 'utf8'))).toEqual({
      numStartups: 3,
      mcpServers: { friday: { command: 'node', args: [launcher], env: { FRIDAY_HARNESS: 'claude-code' } } },
    });
    expect(readdirSync(home).some((f) => /^\.claude\.json\.friday-\d{4}-\d{2}-\d{2}\.bak$/.test(f))).toBe(true);
    expect(JSON.parse(readFileSync(hostFile('opencode', home) as string, 'utf8'))).toEqual({
      mcp: {
        friday: {
          type: 'local',
          command: ['node', launcher],
          enabled: true,
          environment: { FRIDAY_HARNESS: 'opencode' },
        },
      },
    });
    expect(readFileSync(hostFile('codex', home) as string, 'utf8')).toBe(codexBlock(launcher));
    expect(readFileSync(hostFile('deepseek', home) as string, 'utf8')).toContain('mcp_servers:');
    expect(report.hosts.map((h) => h.entry)).toEqual([
      'configured',
      'configured',
      'configured',
      'configured',
      'configured',
      'configured',
      'none',
    ]);
    // Again: nothing to write.
    const again = planHosts({ env, mode: 'install', named: [...named] });
    expect(again.every((p) => p.change === null)).toBe(true);
    // Removed: the user's file as it was; files that held only Friday's part are gone.
    const removal = planHosts({ env, mode: 'remove', named: [...named] });
    expect(removal.filter((p) => p.change).map((p) => p.host)).toEqual([
      'claude-code',
      'codex',
      'gemini',
      'opencode',
      'cursor',
      'deepseek',
    ]);
    applyHostPlans(removal, env);
    expect(JSON.parse(readFileSync(claude, 'utf8'))).toEqual({ numStartups: 3 });
    expect(existsSync(hostFile('codex', home) as string)).toBe(false);
    expect(existsSync(hostFile('cursor', home) as string)).toBe(false);
  });

  it('never writes a host that is not installed unless it is named, and never a hand-written entry', () => {
    const codex = hostFile('codex', home) as string;
    mkdirSync(path.dirname(codex), { recursive: true });
    writeFileSync(codex, '[mcp_servers.friday]\ncommand = "mine"\n');
    const manual = planHost('codex', { env, mode: 'install', named: ['codex'] });
    expect(manual).toMatchObject({ entry: 'manual', change: null });
    expect(manual.note).toContain('left alone');
    const skipped = planHost('deepseek', { env, mode: 'install' });
    expect(skipped.detected.installed).toBe(false);
    expect(skipped.change).toBeNull();
    expect(skipped.note).toContain('skipped');
  });
});

// ---------------------------------------------------------------- the scan before a project is open

/** A tool as the managed checks report it: found, new enough, and signed in the given way. */
const tool = (host: AgentHost['host'], sign_in?: AgentHost['sign_in']): AgentHost => ({
  host,
  found: true,
  version: '9.9.9',
  supported: true,
  path: null,
  reason: null,
  ...(sign_in ? { sign_in } : {}),
});
const findings = (extra: Partial<MachineFindings> = {}): MachineFindings => ({
  managed: [],
  installed: () => false,
  keys: [],
  local: false,
  ...extra,
});
/** What a scan found, without looking at this PC: no tool is started and no real sign-in is read. */
const scanOf = (extra: Partial<MachineFindings> = {}): MachineScan => ({
  connections: connectionRows(findings(extra)),
  models: [...loadModelCatalog().models],
  registry: ROLE_REGISTRY_SOURCE,
});

describe('the rows of a scan', () => {
  it('says of a tool Friday starts, a key and a model server what each is and can do', () => {
    const rows = connectionRows(
      findings({
        managed: [tool('claude-code', 'subscription'), tool('codex', 'signed_in')],
        keys: ['openai', 'anthropic'],
        local: true,
      }),
    );
    const row = (id: string) => rows.find((r) => r.id === id);
    expect(row('claude-code')).toEqual({
      id: 'claude-code',
      label: 'Claude Code',
      status: 'ready',
      detail: 'Can plan, and can run tasks when Friday starts it.',
      tool: 'claude',
      tool_label: 'Claude',
      kind: 'managed',
      capabilities: ['plan', 'managed_worker', 'attach_editor'],
      metered: false,
      provider: 'Anthropic',
    });
    expect(row('api-openai')).toEqual({
      id: 'api-openai',
      label: 'OpenAI API',
      status: 'ready',
      detail: 'Key found for planning. Project approval applies.',
      tool: 'codex',
      tool_label: 'Codex',
      kind: 'api',
      capabilities: ['plan'],
      metered: true,
      provider: 'OpenAI',
    });
    expect(row('local')).toEqual({
      id: 'local',
      label: 'Local model server',
      status: 'unverified',
      detail: 'Endpoint configured. Verify it in Settings > Planning.',
      tool: 'local',
      tool_label: 'Local models',
      kind: 'local',
      capabilities: ['plan'],
      metered: false,
      provider: null,
    });
    // Two ways to use one tool share its name: the sign-in and the key.
    expect(rows.filter((r) => r.tool === 'claude').map((r) => r.id)).toEqual(['claude-code', 'api-anthropic']);
    expect(rows.filter((r) => r.tool === 'codex').map((r) => [r.id, r.kind])).toEqual([
      ['codex', 'managed'],
      ['api-openai', 'api'],
    ]);
    // The ids stay the ones PC setup's switches are saved under; every row has every field.
    expect(rows.map((r) => r.id)).toEqual([
      'claude-code',
      'codex',
      'gemini',
      'opencode',
      'cursor',
      'deepseek',
      'antigravity',
      'api-anthropic',
      'api-openai',
      'local',
    ]);
    for (const r of rows) {
      expect(Object.keys(r).sort(), r.id).toEqual(
        ['capabilities', 'detail', 'id', 'kind', 'label', 'metered', 'provider', 'status', 'tool', 'tool_label'].sort(),
      );
      expect(r.metered, r.id).toBe(r.kind === 'api');
    }
  });

  it('keeps the five states, and marks a tool signed in with a key as charged', () => {
    const rows = connectionRows(
      findings({
        managed: [
          tool('claude-code', 'api_key'),
          tool('codex', 'none'),
          tool('cursor'),
          {
            ...tool('gemini'),
            supported: false,
            reason: 'Friday needs Gemini CLI 0.30 or newer to start agents. This is 0.1',
          },
        ],
        // Installed, but not something the managed checks start: the IDE, OpenCode, DeepSeek Harness.
        installed: (id) => id === 'antigravity' || id === 'opencode' || id === 'deepseek',
      }),
    );
    const row = (id: string) => rows.find((r) => r.id === id);
    expect(row('claude-code')).toMatchObject({
      status: 'ready',
      kind: 'managed',
      metered: true,
      detail: 'Can plan, and can run tasks when Friday starts it. Signed in with an API key, which is charged per use.',
    });
    expect(row('codex')).toMatchObject({ status: 'setup', metered: false });
    expect(row('cursor')).toMatchObject({
      status: 'unverified',
      tool: 'cursor',
      capabilities: ['managed_worker', 'attach_editor'],
      detail: 'Can run tasks when Friday starts it. Sign in to the agent itself, then refresh.',
    });
    expect(row('gemini')).toMatchObject({
      status: 'setup',
      detail: 'Friday needs Gemini CLI 0.30 or newer to start agents. This is 0.1.',
    });
    // The Antigravity IDE alone is an editor its person opens: Friday starts nothing.
    expect(row('antigravity')).toMatchObject({
      status: 'project',
      kind: 'editor',
      capabilities: ['attach_editor'],
      provider: 'Google',
    });
    expect(row('opencode')).toMatchObject({ status: 'project', kind: 'managed', provider: null });
    expect(row('deepseek')).toMatchObject({ status: 'detected', capabilities: [] });
    // With its CLI found, Antigravity is a tool Friday starts.
    const cli = connectionRows(findings({ managed: [tool('antigravity', 'signed_in')] }));
    expect(cli.find((r) => r.id === 'antigravity')).toMatchObject({
      status: 'ready',
      kind: 'managed',
      capabilities: ['plan', 'managed_worker', 'attach_editor'],
    });
    expect(cli.find((r) => r.id === 'claude-code')).toMatchObject({ status: 'missing', kind: 'managed' });
  });
});

describe('the answer of a scan', () => {
  it('recommends no brain when a key is all there is, and a signed-in tool when there is one', () => {
    const keyOnly = scanReport(scanOf({ keys: ['anthropic', 'openai'] }), [], env);
    // The key is ready and listed; it is only never recommended: finding it gives no leave to spend.
    expect(keyOnly.models.some((m) => m.connections.some((c) => c.ready && c.metered))).toBe(true);
    expect(keyOnly.recommended_brain).toBeNull();
    expect(keyOnly.brain).toBeNull();
    expect(scanReport(scanOf(), [], env).recommended_brain).toBeNull();

    const both = scanOf({ managed: [tool('codex', 'subscription')], keys: ['anthropic', 'openai'] });
    const report = scanReport(both, [], env);
    expect(report.recommended_brain).toMatchObject({ provider: 'codex' });
    const recommended = report.models.find((m) => m.model === report.recommended_brain?.model);
    expect(recommended?.connections.find((c) => c.provider === 'codex')).toMatchObject({ ready: true, metered: false });
    // Turned off in PC setup, it is not recommended either: the keys do not take its place.
    expect(scanReport(both, ['codex'], env).recommended_brain).toBeNull();
    // Claude Code signed in with a key is charged like the key.
    const charged = scanReport(scanOf({ managed: [tool('claude-code', 'api_key')] }), [], env);
    expect(charged.models.find((m) => m.model === 'claude-opus-5-5')?.connections).toContainEqual(
      expect.objectContaining({ provider: 'claude-code', ready: true, metered: true }),
    );
    expect(charged.recommended_brain).toBeNull();
  });

  it('pairs each type of task with a fallback, and honours the connections turned off', () => {
    const scan = scanOf({ managed: [tool('claude-code', 'subscription'), tool('codex', 'subscription')] });
    const report = scanReport(scan, [], env);
    expect(report.workers).toHaveLength(6);
    const architect = report.workers.find((w) => w.role === 'system_architect');
    expect(architect).toMatchObject({
      model: 'claude-opus-5-5',
      connection: 'claude-code',
      effort_host_controlled: false,
      fallback: { kind: 'route', model: 'openai/gpt-6-astra', connection: 'codex', connection_label: 'Codex' },
      personal: null,
    });
    expect(architect?.fallback_options.every((o) => o.connection === 'codex')).toBe(true);
    // --disabled=codex: Codex is neither a primary nor a fallback, and its rows stay listed.
    const off = scanReport(scan, ['codex'], env);
    expect(off.connections.find((c) => c.id === 'codex')).toMatchObject({ status: 'ready' });
    for (const w of off.workers) {
      expect(w.connection, w.role).toBe('claude-code');
      expect(w.fallback, w.role).toEqual({ kind: 'none', reason: 'Only Claude Code can run this type of task now.' });
      expect(w.fallback_options, w.role).toEqual([]);
    }
    // A saved choice of this PC is read from its state folder.
    setWorkerPreference('system_architect', { model: null, effort: null, fallback: { mode: 'wait' } }, env);
    const waits = scanReport(scan, [], env).workers.find((w) => w.role === 'system_architect');
    expect(waits).toMatchObject({
      connection: 'claude-code',
      fallback: { kind: 'wait' },
      personal: { model: null, effort: null, fallback: { mode: 'wait' } },
    });
    // The scan itself reads no grants file: the desktop passes what is turned off.
    expect(pcSetupGrants(env)).toEqual({ known: false, complete: false, disabled: [] });
  });

  it('never falls back by itself to a tool signed in with a key: only a route its person named, marked as charged', () => {
    // Claude Code on a subscription, Codex signed in with a key that is charged per use.
    const scan = scanOf({ managed: [tool('claude-code', 'subscription'), tool('codex', 'api_key')] });
    const report = scanReport(scan, [], env);
    expect(report.connections.find((c) => c.id === 'codex')).toMatchObject({ status: 'ready', metered: true });
    const architect = report.workers.find((w) => w.role === 'system_architect');
    expect(architect).toMatchObject({ connection: 'claude-code' });
    expect(architect?.fallback).toEqual({
      kind: 'none',
      reason:
        'The other agents that can run this type of task are charged per use. Friday switches to one only when you choose it as the fallback.',
    });
    for (const w of report.workers) {
      if (w.connection !== 'claude-code') continue;
      expect(w.fallback.kind, w.role).toBe('none');
      // It can still be chosen, and the choice says what it costs.
      expect(w.fallback_options.length, w.role).toBeGreaterThan(0);
      for (const o of w.fallback_options) expect(o, w.role).toMatchObject({ connection: 'codex', metered: true });
    }
    // The person named it: that route, said to be charged.
    setWorkerPreference(
      'system_architect',
      { model: null, effort: null, fallback: { mode: 'route', model: 'openai/gpt-6-astra', connection: 'codex' } },
      env,
    );
    const named = scanReport(scan, [], env).workers.find((w) => w.role === 'system_architect');
    expect(named?.fallback).toMatchObject({
      kind: 'route',
      model: 'openai/gpt-6-astra',
      connection: 'codex',
      metered: true,
      reason: 'You chose this fallback. It’s charged per use.',
    });
    // A tool on a subscription is not marked.
    const free = scanReport(
      scanOf({ managed: [tool('claude-code', 'subscription'), tool('codex', 'subscription')] }),
      [],
      env,
    ).workers.find((w) => w.role === 'backend_engineer');
    expect(free?.fallback).not.toHaveProperty('metered');
    for (const o of free?.fallback_options ?? []) expect(o).not.toHaveProperty('metered');
  });
});

describe('friday hosts worker --fallback', () => {
  const models = () => [
    { id: 'claude-opus-5-5', vendors: ['claude-code', 'cursor'] },
    { id: 'openai/gpt-6.1-sol', vendors: ['codex'] },
  ];
  const choose = (options: Partial<Parameters<typeof workerChoice>[0]>) =>
    workerChoice({ role: 'backend_engineer', ...options }, models);

  it('reads auto, wait and a named route, and leaves the fallback automatic when not given', () => {
    expect(choose({}).preference).toEqual({ model: null, effort: null });
    expect(choose({ fallback: 'auto' }).preference).toEqual({ model: null, effort: null, fallback: { mode: 'auto' } });
    expect(choose({ fallback: 'wait' }).preference).toEqual({ model: null, effort: null, fallback: { mode: 'wait' } });
    expect(choose({ model: 'claude-opus-5-5', effort: 'high', fallback: 'route:openai/gpt-6.1-sol@codex' })).toEqual({
      role: 'backend_engineer',
      preference: {
        model: 'claude-opus-5-5',
        effort: 'high',
        fallback: { mode: 'route', model: 'openai/gpt-6.1-sol', connection: 'codex' },
      },
    });
    // The models are looked up only when one is named.
    const never = () => {
      throw new Error('looked');
    };
    expect(workerChoice({ role: 'backend_engineer', effort: 'low', fallback: 'wait' }, never).preference).toEqual({
      model: null,
      effort: 'low',
      fallback: { mode: 'wait' },
    });
  });

  it('refuses a value it cannot save, and says what to give', () => {
    for (const bad of ['later', 'route:', 'route:openai/gpt-6.1-sol', 'route:@codex', 'openai/gpt-6.1-sol@codex', '']) {
      expect(() => choose({ fallback: bad }), bad).toThrow(UsageError);
      expect(() => choose({ fallback: bad }), bad).toThrow(/--fallback is auto, wait or route:<model>@<connection>/);
    }
    expect(() => choose({ fallback: 'nonsense' })).toThrow(/got "nonsense"/);
    // A model nobody ships, and a tool that does not run the model.
    expect(() => choose({ fallback: 'route:no-such-model@codex' })).toThrow(
      /not a registry model and a tool that runs it/,
    );
    expect(() => choose({ fallback: 'route:openai/gpt-6.1-sol@claude-code' })).toThrow(UsageError);
    expect(() => choose({ role: 'nobody', fallback: 'wait' })).toThrow(/choose a worker role and effort/);
    expect(() => choose({ effort: 'extreme' })).toThrow(/choose a worker role and effort/);
    expect(() => choose({ model: 'no-such-model' })).toThrow(/choose a registry model with a worker connection/);
  });

  /** The command as `friday --json hosts ...` runs it, over a scan that looks at nothing. */
  const run = async (args: string[], scan: () => MachineScan) => {
    const program = new Command().exitOverride().option('--json');
    registerHostsCommands(program, () => program.opts(), scan);
    const written: string[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await program.parseAsync(['node', 'friday', '--json', 'hosts', ...args]);
    } finally {
      stdout.mockRestore();
    }
    return JSON.parse(written.join('')) as ReturnType<typeof scanReport>;
  };

  describe('through the command', () => {
    let before: string | undefined;
    beforeEach(() => {
      before = process.env.FRIDAY_STATE_DIR;
      process.env.FRIDAY_STATE_DIR = state;
    });
    afterEach(() => {
      if (before === undefined) delete process.env.FRIDAY_STATE_DIR;
      else process.env.FRIDAY_STATE_DIR = before;
    });
    const scan = () => scanOf({ managed: [tool('claude-code', 'subscription'), tool('codex', 'subscription')] });
    const architect = (report: ReturnType<typeof scanReport>) => {
      const found = report.workers.find((w) => w.role === 'system_architect');
      if (!found) throw new Error('no architect');
      return found;
    };

    it('saves the choice and answers with the new list of workers', async () => {
      let looks = 0;
      const counted = () => {
        looks += 1;
        return scan();
      };
      const waits = await run(['worker', '--role=system_architect', '--fallback=wait'], counted);
      expect(workerPreference('system_architect')).toEqual({ model: null, effort: null, fallback: { mode: 'wait' } });
      expect(architect(waits).fallback).toEqual({ kind: 'wait' });
      expect(waits.workers).toHaveLength(6);
      expect(waits.connections.length).toBeGreaterThan(0);
      // No model was named, so the PC was looked at once, for the answer.
      expect(looks).toBe(1);

      looks = 0;
      const named = await run(
        ['worker', '--role=system_architect', '--model=claude-fable-5-2', '--fallback=route:openai/gpt-6.1-sol@codex'],
        counted,
      );
      expect(looks).toBe(1);
      expect(architect(named)).toMatchObject({
        model: 'claude-fable-5-2',
        connection: 'claude-code',
        fallback: {
          kind: 'route',
          model: 'openai/gpt-6.1-sol',
          connection: 'codex',
          reason: 'You chose this fallback.',
        },
        personal: {
          model: 'claude-fable-5-2',
          effort: null,
          fallback: { mode: 'route', model: 'openai/gpt-6.1-sol', connection: 'codex' },
        },
      });
      // Left out, the fallback is automatic again, like a model or an effort that is left out.
      const auto = await run(['worker', '--role=system_architect', '--model=claude-fable-5-2'], counted);
      expect(workerPreference('system_architect')).toEqual({ model: 'claude-fable-5-2', effort: null });
      expect(architect(auto).fallback).toMatchObject({ kind: 'route', model: 'openai/gpt-6-astra' });
      expect(architect(auto).personal).toEqual({ model: 'claude-fable-5-2', effort: null, fallback: null });
      // The answer leaves out what PC setup turned off, as the scan does.
      const off = await run(['worker', '--role=system_architect', '--fallback=auto', '--disabled=codex'], counted);
      expect(workerPreference('system_architect')).toBeNull();
      expect(architect(off).fallback.kind).toBe('none');
    });

    it('saves nothing when the value is wrong', async () => {
      const bad = run(['worker', '--role=system_architect', '--model=claude-fable-5-2', '--fallback=sometimes'], scan);
      await expect(bad).rejects.toThrow(UsageError);
      await expect(
        run(['worker', '--role=system_architect', '--fallback=route:openai/gpt-6.1-sol@cursor'], scan),
      ).rejects.toThrow(/not a registry model and a tool that runs it/);
      expect(workerPreference('system_architect')).toBeNull();
    });

    it('scans with the connections turned off left out of the recommendations', async () => {
      const on = await run(['scan'], scan);
      expect(on.recommended_brain).not.toBeNull();
      expect(architect(on).fallback.kind).toBe('route');
      const off = await run(['scan', '--disabled', 'codex', '--disabled', 'claude-code'], scan);
      expect(off.recommended_brain).toBeNull();
      expect(off.connections.map((c) => c.id)).toEqual(on.connections.map((c) => c.id));
      expect(architect(off)).toMatchObject({ model: null, connection: null, fallback: { kind: 'none' } });
    });
  });
});
