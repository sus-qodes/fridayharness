/**
 * Codex's hooks, in a Codex its person opened (2026-12-03): the project's `.codex/hooks.json`, run
 * only in a project they trusted and only after they approved the hooks (`/hooks`). The input is
 * snake_case like Claude Code's (`session_id`, `cwd`, `tool_name`, `tool_input`, `turn_id`,
 * `model`), and so is the reply: a refusal is `hookSpecificOutput.permissionDecision: "deny"`.
 *
 * Two limits, from Codex's documentation (learn.chatgpt.com/docs/hooks, read 2026-12-03):
 * - Codex has no "ask" for a hook: it marks the hook failed and runs the call. So `can_ask` is
 *   false, and what a person must decide is refused with the approval Friday opened for them.
 * - What a crashed or timed-out hook does to the call is not documented. Seen live on Codex 0.173.0
 *   (2026-12-03): the call runs, so such a session is degraded, never enforcing.
 *
 * Tool names (the same documentation): shell commands arrive as `Bash` (also Codex's unified exec),
 * with the command in `tool_input.command`; file changes as `apply_patch`, the whole patch in
 * `tool_input.command`; MCP tools as `mcp__<server>__<tool>` with their arguments. Codex's hosted
 * web search runs no hook at all.
 */
import path from 'node:path';
import type { HookJudgment, HostModule, HostReply, NormalizedHook } from '../types.js';
import { bool, finish, type MappedTool, obj, str, unreadableWrite } from './common.js';

/** Codex's events Friday configures, by the Friday event each becomes. */
const EVENTS: Record<string, string> = {
  SessionStart: 'SessionStart',
  PreToolUse: 'PreToolUse',
  PostToolUse: 'PostToolUse',
  UserPromptSubmit: 'UserPromptSubmit',
  Stop: 'Stop',
  SessionEnd: 'SessionEnd',
};

/**
 * The files one `apply_patch` call changes, as Codex's patch format names them: each file it adds,
 * updates or deletes, and the new name of one it moves. Relative paths are the session's folder's.
 * Without repeats, in the patch's order.
 */
export function patchFiles(patch: string, cwd: string | null): string[] {
  const found: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const m = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/.exec(line.trimStart());
    if (!m?.[1]) continue;
    const p = cwd && !path.isAbsolute(m[1]) ? path.resolve(cwd, m[1]) : m[1];
    if (!found.includes(p)) found.push(p);
  }
  return found.slice(0, 100);
}

/**
 * The shell command as a string. Codex documents a string; an argument list (`["bash", "-lc",
 * "…"]`) is read as its script, else its words joined, so it is still judged and never let through.
 */
function shellCommand(v: unknown): string | null {
  if (typeof v === 'string') return v || null;
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return null;
  const words = v as string[];
  const flag = words.findIndex((w, i) => i > 0 && /^-(?:l?c|Command)$/i.test(w));
  if (flag > 0 && words[flag + 1]) return words.slice(flag + 1).join(' ');
  return words.join(' ') || null;
}

/** One Codex tool in Friday's vocabulary; a tool Friday has no rule for is not judged. */
function tool(name: string, input: Record<string, unknown>, cwd: string | null, pre: boolean): MappedTool {
  if (name === 'Bash' || name === 'exec_command' || name === 'shell' || name === 'local_shell') {
    const command = shellCommand(input.command ?? input.cmd);
    const dir = str(input.workdir) ?? str(input.cwd);
    // Codex runs PowerShell on Windows and bash elsewhere, and its hook does not say which: read in
    // every dialect Friday knows, which is the stricter reading.
    return { tool: 'Shell', input: { command, ...(dir ? { cwd: dir } : {}) } };
  }
  if (name === 'apply_patch') {
    const patch = str(input.command) ?? str(input.patch) ?? str(input.input) ?? '';
    const files = patchFiles(patch, cwd);
    if (files.length) return { tool: 'Edit', input: { file_path: files[0], file_paths: files.slice(1) } };
    return { tool: 'Edit', input: {}, shape_error: pre ? unreadableWrite('Codex', name) : null };
  }
  // `mcp__<server>__<tool>`: Claude Code's naming, which Friday's rules read as they are.
  if (name.startsWith('mcp__')) return { tool: name, input };
  // Plans, subagents, images and the rest: not judged by Friday.
  return { tool: null, input: null };
}

const BASE = ['session_id', 'transcript_path', 'cwd', 'hook_event_name', 'model', 'permission_mode'];

export const codex: HostModule = {
  vendor: 'codex',
  name: 'Codex',
  knownKeys: {
    SessionStart: [...BASE, 'source'],
    PreToolUse: [...BASE, 'turn_id', 'tool_name', 'tool_use_id', 'tool_input'],
    PostToolUse: [...BASE, 'turn_id', 'tool_name', 'tool_use_id', 'tool_input', 'tool_response'],
    UserPromptSubmit: [...BASE, 'turn_id', 'prompt'],
    Stop: [...BASE, 'turn_id', 'stop_hook_active', 'last_assistant_message'],
    SessionEnd: [...BASE, 'reason'],
  },
  normalize(raw, hostEvent, _env): NormalizedHook {
    const e = hostEvent || str(raw.hook_event_name) || 'unknown';
    const hostTool = str(raw.tool_name);
    const cwd = str(raw.cwd);
    const mapped =
      hostTool && (e === 'PreToolUse' || e === 'PostToolUse')
        ? tool(hostTool, obj(raw.tool_input), cwd, e === 'PreToolUse')
        : { tool: null, input: null };
    const prompt = e === 'UserPromptSubmit' ? str(raw.prompt) : null;
    return finish({
      vendor: 'codex',
      event: EVENTS[e] ?? null,
      host_event: e,
      session_id: str(raw.session_id),
      tool_name: mapped.tool,
      host_tool_name: hostTool,
      tool_input: mapped.input,
      cwd,
      // Codex names no project folder for its hooks; the launcher finds the project from `cwd`.
      project_dir: null,
      host_version: null,
      model: str(raw.model),
      source: e === 'SessionStart' ? str(raw.source) : null,
      stop_hook_active: e === 'Stop' ? bool(raw.stop_hook_active) : null,
      // Codex's Stop input does not say how the turn ended.
      stop_completed: null,
      stop_reason: null,
      reason: e === 'SessionEnd' ? str(raw.reason) : null,
      error: null,
      judging: 'full',
      // Codex runs a call whose hook answered "ask": a person's decision is a refusal here.
      can_ask: false,
      shape_error: mapped.shape_error ?? null,
      ...(prompt !== null ? { prompt: prompt.slice(0, 2000) } : {}),
    });
  },
  render(j: HookJudgment, input): HostReply {
    const quiet = { stdout: '', stderr: '', exit_code: 0 };
    const e = input.host_event;
    if (e === 'PreToolUse') {
      // "ask" never reaches here as such (`can_ask` is false), and is refused if it does: Codex
      // would run the call. "allow" and "none" leave the call to Codex's own approvals.
      if (j.decision !== 'deny' && j.decision !== 'ask') return quiet;
      const reason = `Friday: ${j.reason}${j.decision === 'ask' ? ' Codex cannot ask a person from a hook, so Friday declines the call.' : ''}`;
      return {
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
        }),
        stderr: '',
        exit_code: 0,
      };
    }
    if (e === 'SessionStart' && j.decision === 'context') {
      return {
        stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: j.text } }),
        stderr: '',
        exit_code: 0,
      };
    }
    if (e === 'Stop' && j.decision === 'continue') {
      // The reason becomes the next prompt, once (`stop_hook_active`).
      return { stdout: JSON.stringify({ decision: 'block', reason: `Friday: ${j.reason}` }), stderr: '', exit_code: 0 };
    }
    if (e === 'UserPromptSubmit' && j.decision === 'halt') {
      return { stdout: JSON.stringify({ decision: 'block', reason: j.text }), stderr: '', exit_code: 0 };
    }
    return quiet;
  },
};
