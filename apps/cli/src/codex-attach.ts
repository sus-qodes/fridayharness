/**
 * Connecting a Codex its person opens (2026-12-03): `friday harness config codex` writes what the
 * project's Codex needs to reach Friday, as `harness config antigravity` does for Antigravity.
 *
 * - `.codex/hooks.json`: Friday's hooks. Codex runs a trusted project's hooks only after its person
 *   approved them (`/hooks`), by their content's hash. Friday's entries never change across Friday
 *   updates (fixed commands and timeouts), so they are approved once; the launcher they run is a
 *   file of its own, updated beside them.
 * - `.codex/config.toml`: the `friday` MCP server, in a marked block; the rest of the file is kept
 *   byte for byte, never parsed.
 * - `AGENTS.md`: the block Antigravity's setup writes too (Codex reads AGENTS.md). Removing one
 *   host's setup keeps it while the other still uses it.
 * - `.friday/harness/codex/`: the hook launcher, the MCP launcher and a README; safe to commit.
 * - This machine's name for the agent (`hosts.codex` in the private agent.json): `codex-ide-1`,
 *   never `codex-1`, which an agent Friday starts goes by.
 *
 * What Codex documents of its hooks (learn.chatgpt.com/docs/hooks, read 2026-12-03): a hook runs in
 * the session's folder; a hook cannot ask a person; Codex's hosted web search runs no hook.
 *
 * What a live check showed (Codex 0.173.0, the VS Code extension's, Windows, 2026-12-03):
 * - A group with `"matcher": "*"` never runs, though the documentation calls `"*"` match-all; a
 *   group without a matcher runs for every tool. So Friday's groups have no matcher.
 * - A refusal blocks the call; a hook that crashed or outlived its timeout lets the call run.
 */
import { existsSync, readFileSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { mergeAgentsMd } from '@friday/adapter-antigravity';
import {
  applyPlan,
  bundledHookSource,
  type FileChange,
  LAUNCHER_BUDGET_MS,
  SPAWN_RUN_ENV,
} from '@friday/adapter-claude';
import { FridayError } from '@friday/protocol';
import { loadProject, type ProjectRef, privateDirFor } from '@friday/sdk';

export const CODEX_HARNESS_DIR = '.friday/harness/codex';
export const CODEX_HOOK_FILE = `${CODEX_HARNESS_DIR}/hook.mjs`;
export const CODEX_LAUNCH_MCP_FILE = `${CODEX_HARNESS_DIR}/launch-mcp.mjs`;
/** The name a Codex its person opens works under on a machine where nobody chose one. */
export const CODEX_ATTACH_AGENT_KEY = 'codex-ide-1';

/**
 * Codex's events Friday hooks, each with its timeout in seconds (Codex's unit), above the
 * launcher's own budget for the event so the launcher answers first. SessionEnd allows 3 at most.
 * No matcher: Codex 0.173 never runs a group whose matcher is `"*"`, and runs one without a
 * matcher for every tool.
 */
export const CODEX_HOOK_EVENTS = [
  { event: 'SessionStart', timeout: 15 },
  { event: 'PreToolUse', timeout: 5 },
  { event: 'PostToolUse', timeout: 10 },
  { event: 'UserPromptSubmit', timeout: 5 },
  { event: 'Stop', timeout: 10 },
  { event: 'SessionEnd', timeout: 3 },
] as const;

/** The launcher budget each hook outlasts. */
export const codexHookBudgetMs = (event: string): number => LAUNCHER_BUDGET_MS[event] ?? 8000;

/**
 * The command Codex runs for an event, in the session's folder. A path from the project's root
 * needs no quoting in PowerShell, cmd or a POSIX shell, and holds nothing of this machine; it is
 * found when Codex is opened at the project's folder, which the Connect dialog asks for.
 */
export const codexHookCommand = (event: string): string => `node ${CODEX_HOOK_FILE} codex ${event}`;

/** Friday's hook groups, by Codex event (`.codex/hooks.json` `hooks`). */
export function codexHooks(): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const e of CODEX_HOOK_EVENTS) {
    out[e.event] = [{ hooks: [{ type: 'command', command: codexHookCommand(e.event), timeout: e.timeout }] }];
  }
  return out;
}

/** Whether a hook group (`{matcher?, hooks: [...]}`) is one of Friday's. */
export function isFridayCodexGroup(group: unknown): boolean {
  const hooks = (group as { hooks?: { command?: unknown }[] } | null)?.hooks;
  return (
    Array.isArray(hooks) &&
    hooks.some((h) => typeof h?.command === 'string' && h.command.replaceAll('\\', '/').includes(CODEX_HOOK_FILE))
  );
}

/** Friday's groups added (or replaced) or removed in `.codex/hooks.json`; every other key and group stays, in order. */
export function mergeCodexHooks(existing: Record<string, unknown>, install: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { ...existing };
  const raw = existing.hooks;
  const hooks: Record<string, unknown> = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((g) => !isFridayCodexGroup(g));
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (install) {
    for (const [event, groups] of Object.entries(codexHooks())) {
      const before = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
      hooks[event] = [...before, ...groups];
    }
  }
  if (Object.keys(hooks).length) out.hooks = hooks;
  else delete out.hooks;
  return out;
}

const TOML_BEGIN = '# >>> friday: written by "friday harness config codex"; remove with "--remove" >>>';
const TOML_END = '# <<< friday <<<';
const TOML_BLOCK_RE = /\n?# >>> friday: written by "friday harness config codex"[^\n]*>>>\n[\s\S]*?# <<< friday <<<\n?/;

/** Friday's block in the project's `.codex/config.toml`: the `friday` server, started from the project. */
export const CODEX_TOML_BLOCK = [
  TOML_BEGIN,
  '[mcp_servers.friday]',
  'command = "node"',
  `args = ["${CODEX_LAUNCH_MCP_FILE}"]`,
  'env = { FRIDAY_HARNESS = "codex" }',
  TOML_END,
  '',
].join('\n');

/**
 * The project's `.codex/config.toml` with Friday's block added, replaced or removed, the rest kept
 * byte for byte. An error when the file declares `[mcp_servers.friday]` itself.
 */
export function mergeCodexProjectToml(existing: string | null, install: boolean): string | null {
  const rest = (existing ?? '').replace(TOML_BLOCK_RE, '');
  if (install && /^\s*\[mcp_servers\.friday(?:\.[^\]]*)?\]/m.test(rest)) {
    throw new FridayError(
      'invalid_request',
      '.codex/config.toml already declares [mcp_servers.friday] itself; remove that table first, then connect again',
    );
  }
  if (!install) return existing === null || rest.trim() === '' ? null : rest.endsWith('\n') ? rest : `${rest}\n`;
  const base = rest.trim() === '' ? '' : rest.endsWith('\n') ? rest : `${rest}\n`;
  return `${base}${base ? '\n' : ''}${CODEX_TOML_BLOCK}`;
}

/** `.friday/harness/codex/launch-mcp.mjs`: tracked, machine-neutral, no secrets. */
export const CODEX_LAUNCH_MCP = `#!/usr/bin/env node
// Friday MCP launcher, written by "friday harness config codex". Safe to commit:
// it holds no paths or secrets. It finds this machine's Friday install via "friday setup".
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (process.env.${SPAWN_RUN_ENV}) {
  process.stderr.write('[friday] This session was started by Friday, which gives it Friday\\'s tools itself.\\n');
  process.exit(0);
}
const stateDir =
  process.env.FRIDAY_STATE_DIR ||
  (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Friday')
    : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'friday'));
let entry = process.env.FRIDAY_MCP_ENTRY;
if (!entry) {
  try {
    entry = JSON.parse(readFileSync(path.join(stateDir, 'install.json'), 'utf8')).mcp_server_entry;
  } catch {
    entry = undefined;
  }
}
if (!entry || !existsSync(entry)) {
  process.stderr.write('[friday] Friday is not set up on this machine. Install the Friday app (or run "friday setup"), then restart Codex.\\n');
  process.exit(1);
}
// The project is the one this file belongs to (<project>/.friday/harness/codex), whichever folder
// Codex started the server in. A Claude Code session the terminal runs in is not this one.
process.env.FRIDAY_PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.CLAUDE_CODE_SESSION_ID;
process.env.FRIDAY_HOST_PID ??= String(process.ppid);
await import(pathToFileURL(entry).href);
`;

export const CODEX_HARNESS_README = `# Friday harness files for Codex

Written by \`friday harness config codex\`. These files are safe to commit: they contain no
secrets and no machine-specific paths.

- \`hook.mjs\`: Friday's hook launcher. Codex runs it for Friday's hooks in \`.codex/hooks.json\`.
  It checks shell commands, file patches and MCP tools against Friday's policy and refuses what
  the policy forbids; it never approves anything, so Codex's own approvals still apply. What a
  person must decide is refused with a note that the person was asked in Friday: Codex cannot ask
  from a hook. Codex's own web search runs no hook, so Friday cannot judge it.
- \`launch-mcp.mjs\`: starts the \`friday\` MCP server (\`.codex/config.toml\`) from this machine's
  Friday install.

Codex runs a project's hooks and settings only when the project is trusted, and its hooks only
after you approved them (\`/hooks\` in Codex). Open Codex at this project's own folder: the hook
commands start from there. Friday's entries in \`.codex/hooks.json\` stay the same across Friday
updates, so you approve them once.

Remove everything Friday added with \`friday harness config codex --remove\`.
`;

export interface CodexAttachOptions {
  projectDir: string;
  agentKey?: string;
  remove?: boolean;
  /** Bundled launcher contents (defaults to the Claude adapter's built launcher, the one for every host). */
  hookSource?: string;
  env?: NodeJS.ProcessEnv;
}

const read = (p: string): string | null => (existsSync(p) ? readFileSync(p, 'utf8') : null);
const stringify = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const BOM = '﻿';

function readJsonObject(text: string | null, file: string): Record<string, unknown> {
  const body = text?.startsWith(BOM) ? text.slice(1) : text;
  if (!body?.trim()) return {};
  try {
    const v = JSON.parse(body) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // below
  }
  throw new FridayError('invalid_request', `${file} is not a JSON object Friday can read; fix or remove it first`);
}

/** Whether Antigravity's Friday setup is in the project, which shares the AGENTS.md block. */
function antigravityConnected(root: string): boolean {
  for (const f of ['hooks.json', 'mcp_config.json']) {
    const text = read(path.join(root, '.agents', f));
    if (text && /\.friday\/harness\/antigravity\//.test(text)) return true;
  }
  return false;
}

/**
 * Every file `friday harness config codex` writes, or with `remove` takes back. Planning twice
 * gives no change; nothing written holds a token, a port or a machine path.
 */
export function planCodexAttach(opts: CodexAttachOptions): FileChange[] {
  const ref = loadProject(opts.projectDir);
  const root = ref.root;
  const install = !opts.remove;
  const changes: FileChange[] = [];
  const add = (abs: string, after: string | null, tracked: boolean, note: string, owned = false) => {
    const before = read(abs);
    if (before === after) return;
    changes.push({
      path: abs,
      display: path.relative(root, abs).replaceAll('\\', '/') || abs,
      before,
      after,
      tracked,
      note,
      owned,
    });
  };

  if (install) {
    const agentFile = path.join(privateDirFor(ref, opts.env), 'agent.json');
    const before = read(agentFile);
    const existing = readJsonObject(before, agentFile);
    const hosts =
      existing.hosts && typeof existing.hosts === 'object' && !Array.isArray(existing.hosts)
        ? (existing.hosts as Record<string, unknown>)
        : {};
    const current = typeof hosts.codex === 'string' && hosts.codex ? hosts.codex : undefined;
    const agentKey = opts.agentKey ?? current ?? CODEX_ATTACH_AGENT_KEY;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(agentKey)) {
      throw new FridayError('invalid_request', `invalid agent key "${agentKey}"`);
    }
    const after = stringify({ ...existing, hosts: { ...hosts, codex: agentKey } });
    if (before !== after) {
      changes.push({
        path: agentFile,
        display: '(private) agent.json',
        before,
        after,
        tracked: false,
        note: `the name of a Codex you open, on this machine: ${agentKey}`,
        owned: true,
      });
    }
  }

  const harnessDir = path.join(root, ...CODEX_HARNESS_DIR.split('/'));
  add(
    path.join(root, ...CODEX_HOOK_FILE.split('/')),
    install ? (opts.hookSource ?? bundledHookSource()) : null,
    true,
    'hook launcher (policy checks)',
    true,
  );
  add(
    path.join(harnessDir, 'launch-mcp.mjs'),
    install ? CODEX_LAUNCH_MCP : null,
    true,
    'starts the friday MCP server',
    true,
  );
  add(path.join(harnessDir, 'README.md'), install ? CODEX_HARNESS_README : null, true, 'what these files are', true);

  const hooksPath = path.join(root, '.codex', 'hooks.json');
  const hooksBefore = read(hooksPath);
  const parsed = readJsonObject(hooksBefore, '.codex/hooks.json');
  const merged = mergeCodexHooks(parsed, install);
  // Rewritten only when Friday's part changed, so the person's formatting survives a second run.
  if (hooksBefore === null ? install : JSON.stringify(merged) !== JSON.stringify(parsed)) {
    add(
      hooksPath,
      Object.keys(merged).length === 0 ? null : stringify(merged),
      true,
      "Friday's hooks (SessionStart, PreToolUse, PostToolUse, UserPromptSubmit, Stop, SessionEnd)",
    );
  }
  const tomlPath = path.join(root, '.codex', 'config.toml');
  add(tomlPath, mergeCodexProjectToml(read(tomlPath), install), true, 'registers the friday MCP server');

  const agentsMd = path.join(root, 'AGENTS.md');
  const mdBefore = read(agentsMd);
  if (install) add(agentsMd, mergeAgentsMd(mdBefore, true), true, "Friday's guidance for the agent");
  else if (mdBefore?.includes('<!-- friday:begin -->') && !antigravityConnected(root)) {
    add(agentsMd, mergeAgentsMd(mdBefore, false), true, "Friday's guidance for the agent");
  }
  return changes;
}

/** Writes the plan (atomic writes, one backup a day of each file of the person's), then drops an emptied `.codex/`. */
export function applyCodexAttachPlan(changes: FileChange[], root: string): void {
  applyPlan(changes);
  if (changes.some((c) => c.after === null && c.display.startsWith('.codex/'))) {
    try {
      rmdirSync(path.join(root, '.codex'));
    } catch {
      // the person's own files stay, and the folder with them
    }
  }
}

export interface CodexConfigIo {
  out(value: unknown, text: () => string): void;
  diff?(before: string, after: string): string[];
  extraChanges?(root: string, remove?: { host: string }): FileChange[];
}

const actionOf = (c: FileChange) => (c.before === null ? 'create' : c.after === null ? 'delete' : 'update');

function changeDiff(c: FileChange, diff: CodexConfigIo['diff']): string[] | null {
  if (c.after === null || c.display.endsWith('hook.mjs') || c.display.startsWith('(private)')) return null;
  const lines = c.before === null ? c.after.split('\n').map((l) => `+ ${l}`) : (diff?.(c.before, c.after) ?? []);
  return [...lines.slice(0, 80), ...(lines.length > 80 ? [`... ${lines.length - 80} more line(s)`] : [])];
}

/** The steps in Codex after the files are written, as the Connect dialog and the terminal say them. */
export const CODEX_CONNECT_STEPS = [
  "Open this project's own folder in Codex (the VS Code extension, the Codex app, or codex in a terminal started there).",
  "Trust the folder when Codex asks: Codex reads a project's settings and hooks only in a trusted folder.",
  "Approve Friday's hooks: type /hooks in Codex and trust the six friday hooks. Codex asks again only if they change.",
  'Allow Friday\'s tools (friday) when Codex asks, then say "take your Friday task".',
] as const;

/** `friday harness config codex`: writes, shows (`--print`) or removes (`--remove`) Friday's files for a Codex its person opens. */
export function codexConfigCli(
  ref: ProjectRef,
  flags: {
    agent?: string;
    scope?: string;
    print?: boolean;
    remove?: boolean;
    claudeMd?: boolean;
    requireEnforcing?: boolean;
  },
  io: CodexConfigIo,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (flags.scope === 'local') {
    throw new FridayError(
      'invalid_request',
      '--scope local is for claude-code; Codex reads project hooks from .codex/hooks.json',
    );
  }
  if (flags.claudeMd) {
    throw new FridayError(
      'invalid_request',
      "--claude-md is for claude-code; Codex gets Friday's guidance in AGENTS.md",
    );
  }
  if (flags.requireEnforcing && !flags.remove) {
    throw new FridayError(
      'invalid_request',
      'Codex runs a call whose hook crashed or timed out, so a Codex you open cannot enforce Friday’s hooks',
    );
  }
  const changes = planCodexAttach({
    projectDir: ref.root,
    env,
    ...(flags.agent ? { agentKey: flags.agent } : {}),
    ...(flags.remove ? { remove: true } : {}),
  });
  changes.push(...(io.extraChanges?.(ref.root, flags.remove ? { host: 'codex' } : undefined) ?? []));
  if (!flags.print) applyCodexAttachPlan(changes, ref.root);
  const agentLine = changes.find((c) => c.display.startsWith('(private)'))?.note;
  const summary = {
    host: 'codex',
    applied: !flags.print,
    removed: Boolean(flags.remove),
    changes: changes.map((c) => ({
      path: c.display,
      action: actionOf(c),
      tracked: c.tracked,
      note: c.note,
      diff: changeDiff(c, io.diff)?.join('\n') ?? null,
    })),
    steps: flags.remove ? [] : [...CODEX_CONNECT_STEPS],
  };
  io.out(summary, () => {
    const lines: string[] = [];
    const verb = flags.print ? 'Would change' : flags.remove ? 'Removed' : 'Configured';
    lines.push(`${verb} Codex for Friday project "${ref.name}"${agentLine ? ` (${agentLine})` : ''}:`);
    if (changes.length === 0) lines.push('  nothing to change; everything is already in place');
    for (const c of changes) {
      const mark = { create: '+', update: '~', delete: '-' }[actionOf(c)];
      lines.push(`  ${mark} ${c.display.padEnd(44)} ${c.note}${c.tracked ? '' : ' (not committed)'}`);
      if (flags.print) for (const d of changeDiff(c, io.diff) ?? []) lines.push(`      ${d}`);
    }
    if (flags.remove || flags.print) return lines.join('\n');
    lines.push('', 'Next, in Codex:');
    for (const [i, s] of CODEX_CONNECT_STEPS.entries()) lines.push(`  ${i + 1}. ${s}`);
    lines.push(
      "Codex's own web search runs no hook, so Friday cannot judge it. Codex started by Friday for its tasks is not affected by these files.",
      'Commit .codex/hooks.json, .codex/config.toml, AGENTS.md and .friday/harness/codex/ so teammates get the same setup.',
    );
    return lines.join('\n');
  });
}
