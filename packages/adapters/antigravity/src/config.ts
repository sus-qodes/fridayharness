/**
 * `friday harness config antigravity` (plan M8b.3): plans every file change that attaches
 * Antigravity to a Friday project, and its exact undo with `--remove`. Friday owns its hook group
 * (`friday`) in `.agents/hooks.json`, its server (`friday`) in `.agents/mcp_config.json`, its skill
 * (`.agents/skills/friday/`, the `/friday` command), its marker block in `AGENTS.md` and the folder
 * `.friday/harness/antigravity/`; everything else in those files is the user's and is kept as it
 * is, in order.
 */
import { existsSync, readFileSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { applyPlan, bundledHookSource, type FileChange } from '@friday/adapter-claude';
import { FridayError } from '@friday/protocol';
import { LINT_SKIP, LINT_SKIP_FILE, loadProject, privateDirFor } from '@friday/sdk';
import {
  AGENTS_MD_BLOCK,
  fridayHookGroup,
  HARNESS_DIR,
  HARNESS_README,
  HOOK_GROUP,
  HOOK_SHIM,
  HOOK_SHIM_PATH,
  LAUNCH_MCP,
  MCP_ENTRY,
  SKILL_MARKER,
  SKILL_MD,
  SKILL_PATH,
} from './templates.js';

export interface AntigravityConfigOptions {
  projectDir: string;
  /** This machine's agent key for the project (default: the current one, else `dev-1`). */
  agentKey?: string;
  remove?: boolean;
  /** Bundled launcher contents (defaults to the built launcher of @friday/adapter-claude). */
  hookSource?: string;
  /** Where Friday's private state is (defaults to this process's environment). */
  env?: NodeJS.ProcessEnv;
}

const BOM = '﻿';

function read(p: string): string | null {
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}

/** A JSON object file; a byte-order mark is tolerated on read (Friday never writes one). */
export function readJsonObject(text: string | null, file: string): Record<string, unknown> {
  const body = text?.startsWith(BOM) ? text.slice(1) : text;
  if (!body?.trim()) return {};
  try {
    const v = JSON.parse(body);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new FridayError(
    'invalid_request',
    `${file} is not a JSON object Friday can read (comments and trailing commas are not read); fix or remove it first`,
  );
}

// No byte-order mark, LF endings: Antigravity failed to load hook files with a byte-order mark before CLI 1.3.1.
const stringify = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** The name Antigravity works under on a machine where nobody chose one. */
export const DEFAULT_AGENT_KEY = 'antigravity-1';

/** Friday's `friday` group added (or replaced) or removed; the user's groups keep their order. */
export function mergeHooks(existing: Record<string, unknown>, install: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, group] of Object.entries(existing)) if (name !== HOOK_GROUP) out[name] = group;
  if (install) out[HOOK_GROUP] = fridayHookGroup();
  return out;
}

/** The `friday` server added (or replaced) or removed; `mcpServers` goes when nothing is left in it. */
export function mergeMcpConfig(existing: Record<string, unknown>, install: boolean): Record<string, unknown> {
  const raw = existing.mcpServers;
  const servers: Record<string, unknown> = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  if (install) servers.friday = MCP_ENTRY;
  else delete servers.friday;
  const out: Record<string, unknown> = { ...existing, mcpServers: servers };
  if (Object.keys(servers).length === 0) delete out.mcpServers;
  return out;
}

const BLOCK_RE = /\n?<!-- friday:begin -->[\s\S]*?<!-- friday:end -->\n?/;

/**
 * Adds or removes the marker block, as the CLAUDE.md block is: the blank line before it belongs to
 * the block, so adding and removing give back the user's text exactly. Null means "no file".
 */
export function mergeAgentsMd(existing: string | null, install: boolean): string | null {
  const base = (existing ?? '').replace(BLOCK_RE, '');
  if (!install) return existing === null || base.trim() === '' ? null : base;
  return `${base}${base && !base.endsWith('\n') ? '\n' : ''}${base ? '\n' : ''}${AGENTS_MD_BLOCK}\n`;
}

/**
 * Plans every file `friday harness config antigravity` writes, or with `remove` every one it takes
 * back. Nothing written contains a token, a port or a machine-specific path.
 */
export function planAntigravity(opts: AntigravityConfigOptions): FileChange[] {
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

  // Antigravity's own name on this machine (2026-11-17), beside the one Claude Code works under
  // (`agent_key`, kept as it is): the launcher and the MCP server read `hosts.antigravity` first.
  // Before, both hosts read the one key, and the second to connect was a shadow of the first that
  // could take no task.
  if (install) {
    const agentFile = path.join(privateDirFor(ref, opts.env), 'agent.json');
    const existing = readJsonObject(read(agentFile), agentFile);
    const hosts =
      existing.hosts && typeof existing.hosts === 'object' && !Array.isArray(existing.hosts)
        ? (existing.hosts as Record<string, unknown>)
        : {};
    const current = hosts.antigravity;
    const agentKey =
      opts.agentKey ?? (typeof current === 'string' && current ? current : undefined) ?? DEFAULT_AGENT_KEY;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(agentKey))
      throw new FridayError('invalid_request', `invalid agent key "${agentKey}"`);
    const before = read(agentFile);
    const after = stringify({ ...existing, hosts: { ...hosts, antigravity: agentKey } });
    if (before !== after)
      changes.push({
        path: agentFile,
        display: '(private) agent.json',
        before,
        after,
        tracked: false,
        note: `Antigravity's agent key on this machine: ${agentKey}`,
        owned: true,
      });
  }

  const harnessDir = path.join(root, ...HARNESS_DIR.split('/'));
  add(
    path.join(harnessDir, 'hook.mjs'),
    install ? (opts.hookSource ?? bundledHookSource()) : null,
    true,
    'hook launcher (policy checks)',
    true,
  );
  // Antigravity starts hooks in `.agents/`, where the hook command's path lands on this file.
  add(
    path.join(root, ...HOOK_SHIM_PATH.split('/')),
    install ? HOOK_SHIM : null,
    true,
    'runs the hook launcher from .agents (where Antigravity starts hooks)',
    true,
  );
  // The project's lint skips Friday's folder in `.agents` (2026-11-19, the trial's F18); removed with it.
  add(
    path.join(root, '.agents', '.friday', LINT_SKIP_FILE),
    install ? LINT_SKIP : null,
    true,
    "keeps Friday's files out of the project's lint (ESLint 10 and later)",
    true,
  );
  add(path.join(harnessDir, 'launch-mcp.mjs'), install ? LAUNCH_MCP : null, true, 'starts the friday MCP server', true);
  add(path.join(harnessDir, 'README.md'), install ? HARNESS_README : null, true, 'what these files are', true);

  /** Rewrites a JSON file only when Friday's part changed (a user's formatting survives); empty deletes it. */
  const addJson = (
    abs: string,
    merge: (existing: Record<string, unknown>) => Record<string, unknown>,
    note: string,
  ) => {
    const before = read(abs);
    const parsed = readJsonObject(before, path.relative(root, abs).replaceAll('\\', '/'));
    const merged = merge(parsed);
    if (before !== null && JSON.stringify(merged) === JSON.stringify(parsed)) return;
    add(abs, Object.keys(merged).length === 0 ? null : stringify(merged), true, note);
  };
  const agentsDir = path.join(root, '.agents');
  addJson(
    path.join(agentsDir, 'hooks.json'),
    (e) => mergeHooks(e, install),
    'Friday hooks (SessionStart, PreToolUse, PostToolUse, Stop, PreInvocation)',
  );
  addJson(
    path.join(agentsDir, 'mcp_config.json'),
    (e) => mergeMcpConfig(e, install),
    'registers the friday MCP server',
  );

  // The `/friday` command. A skill named friday that the user wrote is theirs: Friday writes and
  // removes only the one carrying its marker.
  const skillFile = path.join(root, ...SKILL_PATH.split('/'));
  const skillBefore = read(skillFile);
  if (skillBefore === null || skillBefore.includes(SKILL_MARKER))
    add(skillFile, install ? SKILL_MD : null, true, 'the /friday command (a skill)', true);

  const agentsMd = path.join(root, 'AGENTS.md');
  const mdBefore = read(agentsMd);
  // A Codex its person opens reads the same block (`harness config codex`, 2026-12-03): it stays
  // while Codex's setup is still in the project.
  const codexUses = (read(path.join(root, '.codex', 'hooks.json')) ?? '').includes('.friday/harness/codex/');
  if (install || (mdBefore?.includes('<!-- friday:begin -->') && !codexUses))
    add(agentsMd, mergeAgentsMd(mdBefore, install), true, "Friday's guidance for the agent");
  return changes;
}

/**
 * Writes the plan the way `friday harness config claude-code` does (atomic writes, one `.bak` a day
 * of each user file Friday rewrites), then removes `.agents/` when Friday's removal emptied it.
 */
export function applyAntigravityPlan(changes: FileChange[]): void {
  applyPlan(changes);
  for (const c of changes) {
    if (c.after !== null || !c.display.startsWith('.agents/')) continue;
    // Every folder between the removed file and the project root, innermost first, `.agents` last.
    let dir = path.dirname(c.path);
    for (let depth = c.display.split('/').length - 1; depth > 0; depth -= 1) {
      try {
        rmdirSync(dir);
      } catch {
        // not empty: the user's own files stay
        break;
      }
      dir = path.dirname(dir);
    }
  }
}
