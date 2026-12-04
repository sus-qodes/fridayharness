/**
 * Planning with Antigravity (2026-12-03), against the scripted Antigravity CLI and Friday's real,
 * built hook launcher: Antigravity plans as an agent in a read-only copy of the project, its reads
 * pass and anything else is refused by the launcher alone, the plan comes back in Friday's format,
 * the copy goes, and it is never asked the one-line role question (Google's terms rule out a bare
 * model use).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledHookPath } from '@friday/adapter-claude';
import { AntigravityPlannerModel, ModelError, type ModelRequest } from '@friday/planner';
import { useTestWorkspace } from '@friday/test-support';
import { describe, expect, it } from 'vitest';

const ws = useTestWorkspace();
const FAKE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'antigravity',
  'fake-agy.mjs',
);
const PLAN = { objective: 'Add discount codes', tasks: [{ key: 'a', summary: 'Add the code field' }] };
let n = 0;

function setup(script: unknown, extra: { env?: Record<string, string>; timeoutMs?: number } = {}) {
  n += 1;
  const dir = path.join(ws().root, `agy-plan-${n}`);
  mkdirSync(dir, { recursive: true });
  const scriptFile = path.join(dir, 'script.json');
  writeFileSync(scriptFile, JSON.stringify(script));
  const log = path.join(dir, 'log.jsonl');
  const copies: string[] = [];
  const model = new AntigravityPlannerModel({
    command: process.execPath,
    args: [FAKE],
    env: {
      ...process.env,
      FRIDAY_STATE_DIR: ws().stateDir,
      FAKE_AGY_VERSION: '1.5.22',
      FAKE_AGY_SCRIPT: scriptFile,
      FAKE_AGY_LOG: log,
      FAKE_AGY_WORK: path.join(dir, 'work'),
      ...(extra.env ?? {}),
    },
    hookLauncher: bundledHookPath(),
    ...(extra.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}),
    workspace: async () => {
      // A copy of the project as Friday makes it: the project's own Antigravity files are there.
      const copy = path.join(dir, `copy-${copies.length}`);
      mkdirSync(path.join(copy, '.agents', 'plugins', 'team'), { recursive: true });
      writeFileSync(path.join(copy, 'README.md'), '# shop\n');
      writeFileSync(path.join(copy, '.env'), 'SECRET=1\n');
      writeFileSync(path.join(copy, '.agents', 'hooks.json'), '{"team":{"PreToolUse":[]}}');
      writeFileSync(path.join(copy, '.agents', 'plugins', 'team', 'plugin.json'), '{}');
      copies.push(copy);
      return { dir: copy, release: async () => rmSync(copy, { recursive: true, force: true }) };
    },
  });
  const entries = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];
  return { model, entries, copies };
}

const request = (purpose: ModelRequest['purpose'] = 'plan'): ModelRequest => ({
  purpose,
  model: 'auto',
  system: 'You are Friday’s planner.',
  context: 'MAP: prices are in src/cart.ts',
  instructions: 'Write the first plan.',
  prompt: 'Goal: add discount codes.',
  schema: { type: 'object', properties: { objective: { type: 'string' } }, required: ['objective'] },
  schemaName: 'plan',
  maxTokens: 4000,
});

const decisions = (entries: Record<string, unknown>[]) =>
  entries
    .filter((e) => e.hook === 'PreToolUse')
    .map((e) => {
      const r = (e.results as { output?: { decision?: string; reason?: string }; failed?: string }[])[0];
      return [e.tool, r?.output?.decision ?? r?.failed ?? 'none', r?.output?.reason ?? ''];
    });

describe('planning with Antigravity', () => {
  it('reads the project in a read-only copy, is refused anything else, and answers with the plan', async () => {
    const { model, entries, copies } = setup({
      turns: [
        [
          { tool: 'read_file', args: { Path: 'README.md' } },
          { tool: 'grep_search', args: { Query: 'price', SearchPath: '.' } },
          { tool: 'read_file', args: { Path: '.env' } },
          { tool: 'write_file', write: { path: 'notes.txt', text: 'x' } },
          { tool: 'run_command', run: 'npm test' },
          { tool: 'invoke_subagent', args: { Prompt: 'plan it for me' } },
          { final: PLAN },
        ],
      ],
    });
    const answer = await model.complete(request());
    expect(answer.output).toEqual(PLAN);
    expect(answer.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(answer.usage).toEqual({
      input_tokens: 1000,
      output_tokens: 150,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
    const d = decisions(entries());
    expect(d.map(([tool, decision]) => [tool, decision])).toEqual([
      ['read_file', 'auto_approve'],
      ['grep_search', 'auto_approve'],
      ['read_file', 'deny'],
      ['write_file', 'deny'],
      ['run_command', 'deny'],
      ['invoke_subagent', 'deny'],
    ]);
    expect(String(d[3]?.[2])).toMatch(/This session only reads the project to plan/);
    // It worked in its own plan mode, with Friday's format, and got the map and the brief.
    const started = entries().find((e) => e.args) as { args: string[] };
    expect(started.args).toEqual(
      expect.arrayContaining(['--mode', 'plan', '--json-schema', '--disable-slash-commands']),
    );
    const text = String(entries().find((e) => e.turn === 1)?.text);
    expect(text).toContain('MAP: prices are in src/cart.ts');
    expect(text).toContain('You are planning, in a read-only copy of the project.');
    // Only Friday's guard ran: the project's own hooks and plugins were taken out of the copy.
    expect(entries().find((e) => 'hooks' in e)?.hooks).toBe(1);
    // The copy is gone.
    expect(copies).toHaveLength(1);
    expect(existsSync(copies[0] as string)).toBe(false);
  });

  it('is never asked the one-line role question', async () => {
    const { model, entries } = setup({ turns: [[{ final: PLAN }]] });
    const failed = await model.complete(request('role')).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(ModelError);
    expect((failed as ModelError).code).toBe('refused');
    expect(entries()).toEqual([]);
  });

  it('says when Antigravity is not signed in, and when a plan runs out of time', async () => {
    const signedOut = setup({ turns: [[{ error: 'authentication required' }]] });
    const e1 = (await signedOut.model.complete(request()).catch((e: unknown) => e)) as ModelError;
    expect(e1.code).toBe('auth');
    expect(e1.message).toMatch(/not signed in/);

    const slow = setup({ turns: [[{ sleep: 20_000 }, { final: PLAN }]] }, { timeoutMs: 1500 });
    const e2 = (await slow.model.complete(request()).catch((e: unknown) => e)) as ModelError;
    expect(e2.code).toBe('timeout');
    expect(slow.copies.every((c) => !existsSync(c))).toBe(true);
  });

  it('stops a session whose first tool step no guard judged', async () => {
    const { model } = setup(
      { turns: [[{ tool: 'read_file', args: { Path: 'README.md' } }, { final: PLAN }]] },
      { env: { FAKE_AGY_NO_PLUGINS: '1' } },
    );
    const failed = (await model.complete(request()).catch((e: unknown) => e)) as ModelError;
    expect(failed.code).toBe('unavailable');
    expect(failed.message).toMatch(/without Friday's read-only guard/);
  });
});
