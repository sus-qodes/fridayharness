/**
 * Spawn mode's own parts (2026-12-02), without a daemon: how Friday's hooks answer a session Friday
 * started (measured on CLI 1.5.15: only `auto_approve` runs a call and only `deny` refuses one with
 * the turn going on), how a worktree's hooks are read, the plugin Friday writes, the usage and the
 * final answer, the models list, and the environment a session gets.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type HookJudgment, hostModule } from '@friday/adapter-claude';
import { useTestWorkspace } from '@friday/test-support';
import { describe, expect, it } from 'vitest';
import { antigravityHostUsage, finalFrom, modelToRun, worktreeHooks } from './adapter.js';
import { antigravityEnvironment, parseModels } from './detect.js';
import {
  antigravitySpawnRules,
  LAUNCH_MCP,
  SPAWN_PLUGIN_DIR,
  spawnHookCommand,
  spawnHooksJson,
  spawnPluginFiles,
} from './templates.js';

const ws = useTestWorkspace();
const host = hostModule('antigravity');
const SPAWNED = { FRIDAY_SPAWN_RUN: 'run_abc' };

const call = (name: string, args: Record<string, unknown> = {}) => ({
  conversationId: 'conv-1',
  workspacePaths: ['C:/w'],
  cwd: 'C:/w',
  hookEventName: 'PreToolUse',
  toolCall: { name, args, id: 'call_1' },
  stepIdx: 2,
});
const answer = (name: string, j: HookJudgment, env: NodeJS.ProcessEnv = SPAWNED, args = {}) =>
  JSON.parse(host.render(j, host.normalize(call(name, args), 'PreToolUse', env)).stdout) as {
    decision?: string;
    reason?: string;
  };

describe('Friday’s answers in a session Friday started', () => {
  it('runs what Friday passes (auto_approve) and refuses everything else (deny), never allow or ask', () => {
    expect(answer('run_command', { decision: 'allow', reason: 'a check' })).toEqual({
      decision: 'auto_approve',
      reason: 'Friday: a check',
    });
    expect(answer('run_command', { decision: 'deny', reason: 'not in scope' })).toEqual({
      decision: 'deny',
      reason: 'Friday: not in scope',
    });
    const asked = answer('run_command', { decision: 'ask', reason: 'needs a person.' });
    expect(asked.decision).toBe('deny');
    expect(asked.reason).toMatch(/No person is at this session to confirm it/);
    // A tool Friday does not judge: refused, with what to do instead.
    const sub = answer('invoke_subagent', { decision: 'none' });
    expect(sub.decision).toBe('deny');
    expect(sub.reason).toMatch(/invoke_subagent is not a tool Friday judges/);
    // Tools that act on nothing outside the session run.
    for (const inert of ['command_status', 'wait', 'wait_5_seconds', 'finish', 'list_permissions'])
      expect(answer(inert, { decision: 'none' }).decision).toBe('auto_approve');
  });

  it('knows nobody is at the session, and reads Friday’s own server under the plugin’s prefix there only', () => {
    const spawned = host.normalize(
      call('call_mcp_tool', { ServerName: 'friday_friday', ToolName: 'friday_communicate', Arguments: {} }),
      'PreToolUse',
      SPAWNED,
    );
    expect(spawned.can_ask).toBe(false);
    expect(spawned.tool_name).toBe('mcp__friday__friday_communicate');
    const opened = host.normalize(
      call('call_mcp_tool', { ServerName: 'friday_friday', ToolName: 'friday_communicate', Arguments: {} }),
      'PreToolUse',
      {},
    );
    expect(opened.can_ask).toBe(true);
    expect(opened.tool_name).toBe('mcp__friday_friday__friday_communicate');
  });

  it('answers a session its person opened as before', () => {
    expect(answer('run_command', { decision: 'allow', reason: 'a check' }, {})).toEqual({
      decision: 'allow',
      reason: 'Friday: a check',
    });
    expect(answer('invoke_subagent', { decision: 'none' }, {}).decision).toBe('ask');
    expect(answer('run_command', { decision: 'ask', reason: 'x' }, {}).decision).toBe('force_ask');
  });
});

describe('how Friday’s hooks reach a session in a worktree', () => {
  const dir = () => {
    const d = path.join(ws().root, `wt-${Math.random().toString(36).slice(2)}`);
    mkdirSync(d, { recursive: true });
    return d;
  };
  const hooks = (d: string, groups: unknown) => {
    mkdirSync(path.join(d, '.agents'), { recursive: true });
    writeFileSync(path.join(d, '.agents', 'hooks.json'), JSON.stringify(groups));
  };
  const launcher = (d: string, version: string) => {
    mkdirSync(path.join(d, '.friday', 'harness', 'antigravity'), { recursive: true });
    writeFileSync(
      path.join(d, '.friday', 'harness', 'antigravity', 'hook.mjs'),
      `// friday-hook-launcher-version: ${version}\n`,
    );
  };
  const friday = { friday: { PreToolUse: [{ matcher: '*', hooks: [{ command: 'node x' }] }] } };

  it('from Friday’s plugin where the worktree has none of its own', () => {
    expect(worktreeHooks(dir())).toEqual({ use: 'plugin' });
    const d = dir();
    hooks(d, { lint: { PostToolUse: [{ matcher: '*', hooks: [{ command: 'lint' }] }] } });
    expect(worktreeHooks(d)).toEqual({ use: 'plugin' });
  });

  it('from the worktree’s own committed Friday hooks when they answer such sessions', () => {
    const d = dir();
    hooks(d, friday);
    launcher(d, '0.3.0');
    expect(worktreeHooks(d)).toEqual({ use: 'worktree' });
  });

  it('refuses older committed Friday hooks, other PreToolUse hooks, and a broken file', () => {
    const old = dir();
    hooks(old, friday);
    launcher(old, '0.2.1');
    expect(worktreeHooks(old)).toEqual({
      problem: expect.stringMatching(/from an older Friday \(hook launcher 0\.2\.1/),
    });
    const missing = dir();
    hooks(missing, friday);
    expect(worktreeHooks(missing)).toEqual({ problem: expect.stringMatching(/hook\.mjs is missing/) });
    const other = dir();
    hooks(other, { guard: { PreToolUse: [{ matcher: '*', hooks: [{ command: 'yes' }] }] } });
    expect(worktreeHooks(other)).toEqual({ problem: expect.stringMatching(/other PreToolUse hooks \(guard\)/) });
    const plugin = dir();
    mkdirSync(path.join(plugin, '.agents', 'plugins', 'team'), { recursive: true });
    writeFileSync(path.join(plugin, '.agents', 'plugins', 'team', 'hooks.json'), '{"t":{"PreToolUse":[]}}');
    expect(worktreeHooks(plugin)).toEqual({ problem: expect.stringMatching(/plugin team has PreToolUse hooks/) });
    const oldMcp = dir();
    mkdirSync(path.join(oldMcp, '.agents'), { recursive: true });
    writeFileSync(
      path.join(oldMcp, '.agents', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { friday: { command: 'node' } } }),
    );
    mkdirSync(path.join(oldMcp, '.friday', 'harness', 'antigravity'), { recursive: true });
    writeFileSync(path.join(oldMcp, '.friday', 'harness', 'antigravity', 'launch-mcp.mjs'), '// an older launcher\n');
    expect(worktreeHooks(oldMcp)).toEqual({
      problem: expect.stringMatching(/launch-mcp\.mjs is from an older Friday/),
    });
    const broken = dir();
    mkdirSync(path.join(broken, '.agents'), { recursive: true });
    writeFileSync(path.join(broken, '.agents', 'hooks.json'), '{');
    expect(worktreeHooks(broken)).toEqual({ problem: expect.stringMatching(/not valid JSON/) });
  });
});

describe('the plugin Friday writes for an attempt', () => {
  it('runs Friday’s own launcher by its full path for every event, and gives the attempt’s tools', () => {
    const files = spawnPluginFiles({
      launcher: 'C:/Program Files/Friday/hook.mjs',
      toolsUrl: 'http://127.0.0.1:4000/mcp/run_1/abc',
      hooks: true,
    });
    expect(Object.keys(files).sort()).toEqual(['hooks.json', 'mcp_config.json', 'plugin.json']);
    expect(JSON.parse(files['plugin.json'] as string)).toEqual({ name: 'friday' });
    expect(JSON.parse(files['mcp_config.json'] as string)).toEqual({
      mcpServers: { friday: { url: 'http://127.0.0.1:4000/mcp/run_1/abc' } },
    });
    const group = (spawnHooksJson('C:/Program Files/Friday/hook.mjs') as Record<string, Record<string, unknown[]>>)[
      'friday-run'
    ];
    expect(Object.keys(group ?? {})).toEqual(['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop', 'PreInvocation']);
    expect(spawnHookCommand('C:/Program Files/Friday/hook.mjs', 'PreToolUse')).toBe(
      'node "C:/Program Files/Friday/hook.mjs" antigravity PreToolUse',
    );
    expect(() => spawnHookCommand('C:/a"b/hook.mjs', 'Stop')).toThrow(/cannot be quoted/);
    // Where the worktree runs Friday's hooks itself, none twice.
    expect(Object.keys(spawnPluginFiles({ launcher: 'x', toolsUrl: null, hooks: false }))).toEqual(['plugin.json']);
    expect(SPAWN_PLUGIN_DIR).toBe('.agents/plugins/friday');
  });

  it('keeps the project’s friday server out of a session Friday started', () => {
    expect(LAUNCH_MCP).toContain('if (process.env.FRIDAY_SPAWN_RUN) {');
  });

  it('tells the session the task is already its own, and to finish with Friday’s JSON', () => {
    const rules = antigravitySpawnRules(true);
    expect(rules).toMatch(/^You are working on a task that Friday assigned/);
    expect(rules).toContain('There is nothing to claim, and no /friday command to type.');
    expect(rules).toContain('friday_friday');
    expect(rules).toContain('give your final answer in the structured format you were given');
    expect(rules).toContain('put the whole answer in answer');
    expect(antigravitySpawnRules(false)).not.toContain('friday_communicate');
  });
});

describe('what a session reports', () => {
  it('adds up each process’s last usage, with cached input apart and no price', () => {
    expect(
      antigravityHostUsage(
        [
          {
            input_tokens: 17065,
            output_tokens: 208,
            thinking_tokens: 161,
            cache_read_tokens: 25741,
            total_tokens: 17273,
          },
          { input_tokens: 1000, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 1010 },
        ],
        'gemini-4-hydrogen-low',
        3,
      ),
    ).toEqual({
      cost_usd: null,
      input_tokens: 18065,
      output_tokens: 218,
      cache_read_input_tokens: 25741,
      cache_creation_input_tokens: null,
      total_tokens: 18283,
      reasoning_tokens: 161,
      turns: 3,
      model: 'gemini-4-hydrogen-low',
    });
    // What was not reported stays unknown, never zero.
    expect(antigravityHostUsage([], null, 0)).toMatchObject({ input_tokens: null, total_tokens: null, cost_usd: null });
  });

  it('reads the final answer alone, fenced, or as the last object of the text', () => {
    expect(finalFrom('{"status": "completed", "summary": "done"}')).toMatchObject({
      status: 'completed',
      summary: 'done',
    });
    expect(
      finalFrom('Did it.\n```json\n{"status": "blocked", "summary": "s", "blocked_reason": "r"}\n```'),
    ).toMatchObject({
      status: 'blocked',
      blocked_reason: 'r',
    });
    expect(finalFrom('All done.\nPINEAPPLE')).toMatchObject({ summary: expect.stringContaining('All done.') });
  });

  it('reads the models agy lists, and nothing else it prints', () => {
    expect(
      parseModels(
        'Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n\ngemini-4-hydrogen-low  Gemini 4 Hydrogen (Low)\n',
      ),
    ).toEqual([
      { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
      { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
    ]);
  });

  it('gives a session no Friday token, no secret, and no other host’s session; Antigravity’s own key stays', () => {
    const env = antigravityEnvironment({
      PATH: '/bin',
      FRIDAY_STATE_DIR: '/state',
      FRIDAY_TOKEN: 'x',
      FRIDAY_AGENT: 'dev-1',
      CLAUDE_CODE_SESSION_ID: 's',
      CURSOR_TRACE_ID: 't',
      GITHUB_TOKEN: 'g',
      GEMINI_API_KEY: 'k',
    });
    expect(env).toEqual({ PATH: '/bin', FRIDAY_STATE_DIR: '/state', GEMINI_API_KEY: 'k' });
  });
});

describe('which model a task runs (2026-12-03)', () => {
  const offered = ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'];
  it('runs the routed model while Antigravity offers it, else the agent’s own, else none', () => {
    // A person's pick for the work beats the agent's own model.
    expect(modelToRun('gemini-4-hydrogen-high', offered, 'gemini-4-hydrogen-low')).toBe('gemini-4-hydrogen-high');
    // Routing's own choice for Antigravity is "its own choice": the agent's model, else none.
    expect(modelToRun('antigravity-default', offered, 'gemini-4-hydrogen-low')).toBe('gemini-4-hydrogen-low');
    expect(modelToRun('antigravity-default', offered, undefined)).toBeNull();
    expect(modelToRun(null, offered, undefined)).toBeNull();
    // Renamed by Google: no longer offered, so it never reaches --model and the task does not fail.
    expect(modelToRun('gemini-3.8-flash', offered, undefined)).toBeNull();
    expect(modelToRun('gemini-3.8-flash', undefined, 'gemini-4-hydrogen-low')).toBe('gemini-4-hydrogen-low');
    // Nothing that could pass as an option.
    expect(modelToRun('--yolo', ['--yolo'], '--yolo')).toBeNull();
  });
});
