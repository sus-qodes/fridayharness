import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyAntigravityPlan, planAntigravity } from '@friday/adapter-antigravity';
import { HOST_MODULES } from '@friday/adapter-claude';
import { renderInitialConfig } from '@friday/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyCodexAttachPlan,
  CODEX_HOOK_EVENTS,
  CODEX_TOML_BLOCK,
  codexHookBudgetMs,
  codexHookCommand,
  codexHooks,
  mergeCodexProjectToml,
  planCodexAttach,
} from './codex-attach.js';

/** A project and a state folder of its own for each test. */
let root = '';
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'friday-codex-attach-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
const ws = () => ({
  projectDir: path.join(root, 'shop'),
  fridayDir: path.join(root, 'shop', '.friday'),
  stateDir: path.join(root, 'state'),
});
const HOOK = '// friday-hook-launcher-version: 0.3.1\nexport {};\n';

function project(): string {
  mkdirSync(ws().fridayDir, { recursive: true });
  writeFileSync(
    path.join(ws().fridayDir, 'config.yaml'),
    renderInitialConfig(`proj_${'0'.repeat(24)}c1`, 'codex-test'),
  );
  return ws().projectDir;
}
const at = (...p: string[]) => path.join(ws().projectDir, ...p);
const text = (...p: string[]) => readFileSync(at(...p), 'utf8');
const env = () => ({ ...process.env, FRIDAY_STATE_DIR: ws().stateDir });
const configure = (opts: { remove?: boolean; agentKey?: string } = {}) => {
  const changes = planCodexAttach({ projectDir: ws().projectDir, hookSource: HOOK, env: env(), ...opts });
  applyCodexAttachPlan(changes, ws().projectDir);
  return changes;
};

describe('the hooks Friday writes for a Codex its person opens (2026-12-03)', () => {
  it('give Codex more time than the launcher takes, and name events the Codex module reads', () => {
    for (const e of CODEX_HOOK_EVENTS) {
      expect(e.timeout * 1000, e.event).toBeGreaterThan(codexHookBudgetMs(e.event));
      const n = HOST_MODULES.codex.normalize({ hook_event_name: e.event, session_id: 's' }, e.event, {});
      expect(n.event, e.event).toBe(e.event);
    }
    // Codex allows a SessionEnd hook 3 seconds at most.
    expect(CODEX_HOOK_EVENTS.find((e) => e.event === 'SessionEnd')?.timeout).toBeLessThanOrEqual(3);
  });

  it('stay exactly the same across Friday updates, so the person approves them once (Codex trusts them by hash)', () => {
    // Changing anything here asks every person to approve Friday's hooks in Codex again: on purpose only.
    expect(JSON.stringify(codexHooks())).toBe(
      JSON.stringify({
        SessionStart: [
          {
            hooks: [
              { type: 'command', command: 'node .friday/harness/codex/hook.mjs codex SessionStart', timeout: 15 },
            ],
          },
        ],
        PreToolUse: [
          { hooks: [{ type: 'command', command: 'node .friday/harness/codex/hook.mjs codex PreToolUse', timeout: 5 }] },
        ],
        PostToolUse: [
          {
            hooks: [{ type: 'command', command: 'node .friday/harness/codex/hook.mjs codex PostToolUse', timeout: 10 }],
          },
        ],
        UserPromptSubmit: [
          {
            hooks: [
              { type: 'command', command: 'node .friday/harness/codex/hook.mjs codex UserPromptSubmit', timeout: 5 },
            ],
          },
        ],
        Stop: [
          { hooks: [{ type: 'command', command: 'node .friday/harness/codex/hook.mjs codex Stop', timeout: 10 }] },
        ],
        SessionEnd: [
          { hooks: [{ type: 'command', command: 'node .friday/harness/codex/hook.mjs codex SessionEnd', timeout: 3 }] },
        ],
      }),
    );
    // No quote, variable, drive or backslash: nothing PowerShell, cmd or bash would read differently.
    for (const e of CODEX_HOOK_EVENTS) expect(codexHookCommand(e.event)).not.toMatch(/['"$`:\\%]/);
    // No matcher on any group: Codex 0.173 never ran a group whose matcher was "*" (live, 2026-12-03).
    for (const groups of Object.values(codexHooks())) {
      for (const g of groups) expect(g).not.toHaveProperty('matcher');
    }
  });
});

describe('friday harness config codex', () => {
  it('writes the launcher, the hooks, the friday server and the AGENTS.md block, under its own agent name', () => {
    project();
    const changes = configure();
    expect(changes.map((c) => c.display).sort()).toEqual(
      [
        '(private) agent.json',
        '.codex/config.toml',
        '.codex/hooks.json',
        '.friday/harness/codex/README.md',
        '.friday/harness/codex/hook.mjs',
        '.friday/harness/codex/launch-mcp.mjs',
        'AGENTS.md',
      ].sort(),
    );
    expect(text('.friday', 'harness', 'codex', 'hook.mjs')).toBe(HOOK);
    expect(JSON.parse(text('.codex', 'hooks.json'))).toEqual({ hooks: codexHooks() });
    expect(text('.codex', 'config.toml')).toBe(CODEX_TOML_BLOCK);
    expect(text('AGENTS.md')).toContain('take your Friday task');
    // Never `codex-1`, which a Codex Friday starts goes by.
    const agent = changes.find((c) => c.display === '(private) agent.json');
    expect(JSON.parse(agent?.after ?? '{}')).toMatchObject({ hosts: { codex: 'codex-ide-1' } });
    // Nothing written names this machine.
    for (const f of [
      ['.codex', 'hooks.json'],
      ['.codex', 'config.toml'],
      ['.friday', 'harness', 'codex', 'launch-mcp.mjs'],
    ]) {
      expect(text(...f)).not.toContain(ws().projectDir);
    }
    // A second run changes nothing.
    expect(planCodexAttach({ projectDir: ws().projectDir, hookSource: HOOK, env: env() })).toEqual([]);
  });

  it("keeps the person's own hooks and settings, and takes back exactly what it added", () => {
    project();
    mkdirSync(at('.codex'), { recursive: true });
    const theirHooks = {
      description: 'mine',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'python lint.py', timeout: 30 }] }],
      },
    };
    const theirToml = 'model = "gpt-5.6-luna"\n\n[features]\nhooks = true\n';
    writeFileSync(at('.codex', 'hooks.json'), `${JSON.stringify(theirHooks, null, 2)}\n`);
    writeFileSync(at('.codex', 'config.toml'), theirToml);
    writeFileSync(at('AGENTS.md'), '# Shop\n\nUse pnpm.\n');
    configure();
    const merged = JSON.parse(text('.codex', 'hooks.json')) as {
      description: string;
      hooks: Record<string, unknown[]>;
    };
    expect(merged.description).toBe('mine');
    expect(merged.hooks.PreToolUse).toEqual([...theirHooks.hooks.PreToolUse, ...(codexHooks().PreToolUse ?? [])]);
    expect(text('.codex', 'config.toml').startsWith(theirToml)).toBe(true);

    configure({ remove: true });
    expect(JSON.parse(text('.codex', 'hooks.json'))).toEqual(theirHooks);
    expect(text('.codex', 'config.toml')).toBe(theirToml);
    expect(text('AGENTS.md')).toBe('# Shop\n\nUse pnpm.\n');
    expect(existsSync(at('.friday', 'harness', 'codex'))).toBe(false);
  });

  it('removes .codex when Friday was all there was in it', () => {
    project();
    configure();
    configure({ remove: true });
    expect(existsSync(at('.codex'))).toBe(false);
    expect(existsSync(at('AGENTS.md'))).toBe(false);
  });

  it('refuses a project that declares its own friday server, rather than writing a second one', () => {
    expect(() => mergeCodexProjectToml('[mcp_servers.friday]\ncommand = "mine"\n', true)).toThrow(/already declares/);
    expect(() => mergeCodexProjectToml('[mcp_servers.friday.env]\nX = "1"\n', true)).toThrow(/already declares/);
    // Another server is the person's, and stays.
    expect(mergeCodexProjectToml('[mcp_servers.github]\ncommand = "gh"\n', true)).toContain('[mcp_servers.github]');
  });

  it('shares the AGENTS.md block with Antigravity: removing one keeps it while the other uses it', () => {
    project();
    const agy = planAntigravity({ projectDir: ws().projectDir, hookSource: HOOK, env: env() });
    applyAntigravityPlan(agy);
    configure();
    expect(text('AGENTS.md').match(/<!-- friday:begin -->/g)).toHaveLength(1);
    configure({ remove: true });
    expect(text('AGENTS.md')).toContain('<!-- friday:begin -->');
    // And the other way round.
    configure();
    applyAntigravityPlan(planAntigravity({ projectDir: ws().projectDir, hookSource: HOOK, env: env(), remove: true }));
    expect(text('AGENTS.md')).toContain('<!-- friday:begin -->');
    configure({ remove: true });
    expect(existsSync(at('AGENTS.md'))).toBe(false);
  });
});
