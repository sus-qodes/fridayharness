/**
 * Antigravity working for Friday (spawn mode, 2026-12-02): Friday starts Google's own, unmodified
 * Antigravity CLI headless (`agy` with stream-json in and out) for each run attempt, in the task's
 * worktree, and hands it the task. Google's Antigravity terms allow another harness to call the
 * unmodified harness as a subagent and to run its CLI headless (changed around 2026-11-30); they
 * forbid using its sign-in in other software, using it as a bare model backend, and sharing one
 * person's entitlements. So this adapter runs `agy` as it is, never reads or passes its sign-in,
 * and gives it whole coding tasks in a worktree.
 *
 * Every tool call passes Friday's hooks, from a plugin Friday writes into the worktree for the
 * attempt (`.agents/plugins/friday/`), or from the worktree's own `.agents/hooks.json` when it
 * carries Friday's hooks of a version that answers such sessions. Measured on CLI 1.5.15: hooks and
 * plugins load in a folder Antigravity never trusted; a hook's `auto_approve` runs a call and its
 * `deny` refuses it with the turn going on; a crashed or timed-out hook blocks the call; and any
 * other answer leaves the call to Antigravity's own permissions, which cannot ask anyone here and
 * end the whole turn. The hooks therefore answer every call of such a session with one of the two
 * (see the Antigravity host module), and the launcher leaves a mark for each call it judged, so a
 * session whose hooks did not run is stopped at its first tool call.
 *
 * The session's conversation is named as it starts (`init`); its hooks find this harness by the
 * run (`FRIDAY_SPAWN_RUN`) before that. Messages that arrive while a turn runs reach it in a turn of
 * their own, in the same process. The result ends the attempt: its answer becomes a claim or a
 * blocked result, its usage the attempt's. An attempt has a time limit, counted while the computer
 * is awake.
 */
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SPAWN_RUN_ENV, ToolEndpoints } from '@friday/adapter-claude';
import {
  AttemptStops,
  answerOf,
  classifyHostFailure,
  continuesAsFollowUp,
  FINAL_SCHEMA,
  followUpMessage,
  type GenericHarnessClient,
  type HarnessDescriptor,
  type HostFailureSite,
  parseFinal,
  type Registration,
  relayedMessage,
  SpawnLink,
  withoutSession,
} from '@friday/adapter-generic';
import { type InteractiveProcess, type ProcessGroup, ProcessGroups, startProcess } from '@friday/execution';
import { attemptChangedPaths, type ContentBaseline, captureBaseline } from '@friday/git';
import { SPAWNED_AGENT_TOOLS, spawnedAgentTools } from '@friday/mcp-server';
import type { InboxItem, OutboundMessage, TaskStartParams } from '@friday/protocol';
import { type DaemonClient, FRIDAY_VERSION, renderContextMarkdown } from '@friday/sdk';
import { compareVersions } from './detect.js';
import { antigravitySpawnRules, HARNESS_DIR, HOOK_GROUP, SPAWN_PLUGIN_DIR, spawnPluginFiles } from './templates.js';

/** At most this many extra turns per attempt carry messages that arrived while a turn ran. */
export const MAX_FOLLOWUPS = 3;

/** The time limit of one attempt by default: 45 minutes of work (the owner's choice, 2026-12-02). */
export const DEFAULT_TIME_LIMIT_MIN = 45;

/** The most of the context packet a prompt carries: it travels on standard input, so no command line limits it. */
export const PACKET_CHARS = 16_000;

/**
 * The oldest hook launcher that answers a session Friday started in a way Antigravity carries out
 * (`auto_approve` or `deny`, launcher 0.3.0). A worktree whose committed Friday hooks are older
 * would answer `allow`, which ends the turn.
 */
export const SPAWN_LAUNCHER_MIN = '0.3.0';

/** The variable the hook launcher leaves its marks in (see `FRIDAY_SPAWN_HOOK_MARK` in the launcher). */
export const HOOK_MARK_ENV = 'FRIDAY_SPAWN_HOOK_MARK';

/** Tools Friday refuses in the sessions it starts (the Antigravity host module's rule), for the record. */
export const SPAWN_REFUSED_TOOLS = [
  'ask_question',
  'ask_permission',
  'ask_custom_permission',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'browser_*',
  'send_command_input',
  'schedule',
  'run_workflow',
  'send_message',
] as const;

/**
 * The routing catalog's name for "the model Antigravity chooses" (2026-12-03): the model its person
 * chose for this agent, else Antigravity's default. Google renames its models, so Friday's ranking
 * names this instead of one of them.
 */
export const ANTIGRAVITY_OWN_CHOICE = 'antigravity-default';

/** A model id as `agy models` lists it, and as `--model` takes it: never an option. */
const AGY_MODEL_ID = /^[a-z0-9][a-z0-9._:-]{0,99}$/i;

export interface AntigravitySpawnOptions {
  /** The project's daemon, with the bootstrap token (as Friday's MCP server attaches). */
  bootstrap: DaemonClient;
  projectId: string;
  agentKey: string;
  role?: string;
  /** How Friday starts Antigravity: the `agy` executable found (`findAntigravity`); a scripted host in tests. */
  host: { command: string; args?: readonly string[]; version?: string };
  /** The host's environment (`antigravityEnvironment`). */
  hostEnv: NodeJS.ProcessEnv;
  /** Friday's own built hook launcher (`bundledHookPath`), which the attempt's plugin runs. */
  hookLauncher: string;
  /** The model its person chose from `agy models`; else Antigravity's default. */
  model?: string;
  /**
   * The models this Antigravity offers (`agy models`, read when the agent starts). Declared to
   * routing, so a model a person picked for a kind of work runs; one no longer offered is not.
   */
  models?: readonly string[];
  /** Reasoning effort (`--effort`); else Antigravity's default. */
  effort?: string;
  /** Minutes of work one attempt may take, counted while the computer is awake (default 45). */
  timeLimitMinutes?: number;
  /** Harness key; by default stable per project and agent, so a restart resumes its runs. */
  harnessKey?: string;
  /** Where each attempt's own files go (default: the system temp folder). */
  workDir?: string;
  /**
   * A folder of this adapter's own, outside every checkout: how an attempt ended waits there until
   * Friday records it, across restarts (review M8-R05).
   */
  stateDir?: string;
  /** How often the time limit is looked at (tests). */
  tickMs?: number;
  log?: (msg: string) => void;
  /** Every stream-json line as it arrives, and the command line as it starts (diagnosis, live checks). */
  trace?: (direction: 'send' | 'receive', line: string) => void;
}

interface Attempt {
  taskId: string;
  runId: string;
  cwd: string;
  shared: boolean;
  baseline: ContentBaseline | null;
  /** The conversation `init` named (null until then); the one to continue, when continuing. */
  conversation: string | null;
  /** A conversation this attempt continues (rework or resume): started fresh once if it cannot be. */
  continuing: string | null;
  /**
   * Every conversation id the attempt has had: the one it was asked to continue and each one `init`
   * named. Each reopens an agent's whole conversation, so each is taken out of the host's words
   * before they leave here.
   */
  handles: Set<string>;
  /** The effort this task asks for, else the agent's own (null: Antigravity's default). */
  effort: string | null;
  /** The model to run: the one routed here if Antigravity offers it, else the agent's, else none. */
  runModel: string | null;
  freshPrompt: () => Promise<string>;
  group: ProcessGroup;
  proc: InteractiveProcess | null;
  dir: string;
  markFile: string;
  env: NodeJS.ProcessEnv;
  /** Whether the session runs Friday's hooks from the worktree itself rather than from the plugin. */
  worktreeHooks: boolean;
  model: string | null;
  verdict: { valid: true } | { valid: false; why: string } | null;
  /** The usage of each process's last result (cumulative within one process). */
  usage: Record<string, unknown>[];
  current: Record<string, unknown> | null;
  turns: number;
  followups: number;
  delivering: InboxItem[];
  turnEnded: boolean;
  /** A tool step was seen and Friday's hooks were found to have judged it. */
  hooksHeard: boolean;
  steps: number;
  awakeMs: number;
  lastTick: number;
  timer: NodeJS.Timeout | null;
  started: boolean;
  stopping: boolean;
  done: boolean;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
/** A number the host reported, or null: what a host did not report is unknown, never zero. */
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * What a run cost, in the shape every host's spend is recorded in (`host.usage`), from the
 * `usage` of each process's last `result` (Antigravity's counts are cumulative within a process).
 * Measured on CLI 1.5.15: `input_tokens` leaves out what was read from the cache, which
 * `cache_read_tokens` counts apart, and `total_tokens` is input plus output. No cost is reported,
 * and none is guessed.
 */
export function antigravityHostUsage(
  usages: readonly Record<string, unknown>[],
  model: string | null,
  turns: number,
): Record<string, unknown> {
  const sum = (k: string) => {
    const v = usages.map((u) => num(u[k])).filter((x): x is number => x !== null);
    return v.length ? v.reduce((a, b) => a + b, 0) : null;
  };
  return {
    cost_usd: null,
    input_tokens: sum('input_tokens'),
    output_tokens: sum('output_tokens'),
    cache_read_input_tokens: sum('cache_read_tokens'),
    cache_creation_input_tokens: null,
    total_tokens: sum('total_tokens'),
    reasoning_tokens: sum('thinking_tokens'),
    turns,
    model,
  };
}

/**
 * The final answer in the model's last message: the JSON object Friday asked for, alone, in a fenced
 * block, or as the last object in the text; prose otherwise (a claim Friday still verifies).
 */
export function finalFrom(text: string): ReturnType<typeof parseFinal> {
  const t = text.trim();
  const candidates = [t, /```(?:json)?\s*([\s\S]*?)```/i.exec(t)?.[1]?.trim()];
  const lastOpen = t.lastIndexOf('{"status"');
  if (lastOpen >= 0) candidates.push(t.slice(lastOpen, t.lastIndexOf('}') + 1));
  for (const c of candidates) {
    if (!c) continue;
    try {
      const v = JSON.parse(c) as { status?: unknown };
      if (v && (v.status === 'completed' || v.status === 'blocked')) return parseFinal(v);
    } catch {
      // not this one
    }
  }
  return parseFinal(t);
}

const LAUNCHER_VERSION_RE = /friday-hook-launcher-version: (\S+)/;

/** A JSON file's content, or null when it is missing or not JSON. */
function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

/**
 * How Friday's hooks reach a session in this worktree: from the plugin Friday writes (`plugin`), or
 * from the worktree's own `.agents/hooks.json` where it carries Friday's hooks of a launcher that
 * answers such sessions (`worktree`). A problem when another hook could approve a call Friday
 * refused (a `PreToolUse` hook of another group, or of a plugin in the worktree), or when the
 * worktree's committed Friday hooks are older than that launcher.
 */
export function worktreeHooks(cwd: string): { use: 'plugin' | 'worktree' } | { problem: string } {
  const fix =
    'in Friday, open Agents, then Antigravity, Connect and Apply, and commit the files it lists (.agents/hooks.json and .friday/harness/antigravity/), so task folders get the current ones';
  const file = path.join(cwd, '.agents', 'hooks.json');
  let groups: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      groups = obj(JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')));
    } catch {
      return {
        problem: `the task's worktree has a .agents/hooks.json that is not valid JSON; Antigravity could not load it`,
      };
    }
  }
  const others = Object.entries(groups).filter(
    ([name, g]) => name !== HOOK_GROUP && obj(g).enabled !== false && Array.isArray(obj(g).PreToolUse),
  );
  if (others.length) {
    return {
      problem: `the worktree's .agents/hooks.json has other PreToolUse hooks (${others.map(([n]) => n).join(', ')}), which could approve a call Friday refused in a session Friday starts`,
    };
  }
  const plugins = path.join(cwd, '.agents', 'plugins');
  if (existsSync(plugins)) {
    for (const name of readdirSync(plugins)) {
      if (path.join('.agents', 'plugins', name).replaceAll('\\', '/') === SPAWN_PLUGIN_DIR) continue;
      const hooks = path.join(plugins, name, 'hooks.json');
      if (!existsSync(hooks)) continue;
      let text = '';
      try {
        text = readFileSync(hooks, 'utf8');
      } catch {
        text = '';
      }
      if (/"PreToolUse"/.test(text)) {
        return {
          problem: `the worktree's plugin ${name} has PreToolUse hooks, which could approve a call Friday refused in a session Friday starts`,
        };
      }
    }
  }
  // The project's friday MCP server in a session Friday started would sign in as the Antigravity its
  // person opens: only a committed launcher that steps aside in such sessions may start there.
  if (obj(obj(readJsonFile(path.join(cwd, '.agents', 'mcp_config.json'))).mcpServers).friday) {
    let launch = '';
    try {
      launch = readFileSync(path.join(cwd, ...HARNESS_DIR.split('/'), 'launch-mcp.mjs'), 'utf8');
    } catch {
      launch = '';
    }
    if (launch && !launch.includes(SPAWN_RUN_ENV)) {
      return {
        problem: `this project's committed .friday/harness/antigravity/launch-mcp.mjs is from an older Friday and would start the project's friday server in a session Friday starts: ${fix}`,
      };
    }
  }
  if (!groups[HOOK_GROUP] || obj(groups[HOOK_GROUP]).enabled === false) return { use: 'plugin' };
  let have: string | undefined;
  try {
    have = LAUNCHER_VERSION_RE.exec(readFileSync(path.join(cwd, ...HARNESS_DIR.split('/'), 'hook.mjs'), 'utf8'))?.[1];
  } catch {
    have = undefined;
  }
  if (!have) {
    return {
      problem: `the worktree's .agents/hooks.json runs Friday's hooks, but its .friday/harness/antigravity/hook.mjs is missing: ${fix}`,
    };
  }
  if (compareVersions(have, SPAWN_LAUNCHER_MIN) < 0) {
    return {
      problem: `this project's committed Antigravity files are from an older Friday (hook launcher ${have}; a session Friday starts needs ${SPAWN_LAUNCHER_MIN} or newer): ${fix}`,
    };
  }
  return { use: 'worktree' };
}

/** Keeps Friday's plugin folder out of git, in the repository's shared exclude file (once). */
function excludePlugin(cwd: string): void {
  try {
    const file = execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5000,
    }).trim();
    if (!file) return;
    const line = `/${SPAWN_PLUGIN_DIR}/`;
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (text.split(/\r?\n/).includes(line)) return;
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(
      file,
      `${text && !text.endsWith('\n') ? '\n' : ''}# Friday: its plugin in Antigravity sessions it starts\n${line}\n`,
    );
  } catch {
    // the folder is removed before the attempt's changes are read anyway
  }
}

const samePath = (a: string, b: string) => {
  const n = (p: string) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

export class AntigravitySpawnAdapter {
  readonly #stops = new AttemptStops();
  /** Every instruction received from Friday, newest last (tests and logs). */
  readonly received: OutboundMessage[] = [];
  readonly #attempts = new Map<string, Attempt>();
  readonly #groups = new ProcessGroups();
  readonly #tools = new ToolEndpoints();
  readonly #link: SpawnLink;

  constructor(private readonly opts: AntigravitySpawnOptions) {
    this.#link = new SpawnLink({
      bootstrap: opts.bootstrap,
      descriptor: () => this.descriptor(),
      handle: (m) => this.#handle(m),
      fence: (why) => this.#fence(why),
      ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
      log: (m) => this.#log(m),
    });
  }

  /** The current registration's client: a reconnect replaces it. */
  get client(): GenericHarnessClient {
    return this.#link.client;
  }

  descriptor(): HarnessDescriptor {
    const o = this.opts;
    return {
      harness_key: o.harnessKey ?? `antigravity:${o.projectId}:spawn:${o.agentKey}`,
      vendor: 'antigravity',
      name: 'Antigravity CLI',
      ...(o.host.version ? { version: o.host.version } : {}),
      adapter_version: FRIDAY_VERSION,
      attach_mode: 'spawn',
      project_id: o.projectId,
      agent_key: o.agentKey,
      role: o.role ?? 'developer',
      // Friday's hooks judge every tool call of the session; a crashed or timed-out hook blocks it.
      enforcement_level: 'L1',
      capabilities: {
        task_start: true,
        task_cancel: true,
        context_request: true,
        reconnect: true,
        // The model routing gives each task runs, when Antigravity offers it (2026-12-03); routing's
        // own choice for Antigravity is "its own choice": the agent's model, else Antigravity's.
        model_control: 'set',
        models: [ANTIGRAVITY_OWN_CHOICE, ...offeredModels(o.models)],
        // How hard to think comes with each task when Friday chose it (2026-12-03, `agy --effort`).
        effort_control: 'task',
        resume_session: true,
        hooks: true,
        hook_failure: 'fail-closed',
        // The session's packets name no attached session's tools; it has those of a spawned agent (ADR-0032 §8).
        friday_tools: false,
        agent_tools: [...SPAWNED_AGENT_TOOLS],
        denied_tools: [...SPAWN_REFUSED_TOOLS],
        experimental: true,
      },
      host: { pid: process.pid },
    };
  }

  get harnessId(): string {
    return this.client.harnessId;
  }

  get registration(): Registration {
    return this.client.registration;
  }

  #log(msg: string): void {
    this.opts.log?.(msg);
  }

  /**
   * The host's own words, fit to leave this adapter (a log line, a report Friday stores): the ids
   * of the attempt's conversation are taken out, with any other handle the words could name.
   */
  #said(a: Attempt | undefined, text: string, ...handles: (string | null | undefined)[]): string {
    return withoutSession(text, ...(a?.handles ?? []), ...handles);
  }

  /** Registers, keeps the lease, and serves Friday's instructions until stopped. */
  start(): Promise<Registration> {
    return this.#link.start();
  }

  async #handle(m: OutboundMessage): Promise<{
    accepted: boolean;
    reason?: string;
    session_ref?: string;
    afterAck?: (current: boolean, reason?: 'aborted') => Promise<void> | void;
  }> {
    this.received.push(m);
    const p = m.params as TaskStartParams & { reason?: string };
    if (m.method === 'task.resume' && this.#link.reports.has(p.run_id)) {
      // The attempt had ended before this adapter could tell Friday how: the report goes now, and
      // no session works again (review M8-R05).
      return {
        accepted: true,
        ...(p.session_ref ? { session_ref: p.session_ref } : {}),
        afterAck: (current, reason) => {
          if (current) void this.#link.reports.deliver(p.run_id);
          else if (reason !== 'aborted') this.#link.reports.drop(p.run_id);
        },
      };
    }
    if (m.method === 'task.start' || m.method === 'task.resume') {
      const live = this.#attempts.get(p.run_id);
      if (live && !live.done && !live.stopping && live.started) {
        // Its session is still at work (a registration renewed while it ran): it goes on, and
        // nothing starts twice (review M8-R03).
        return { accepted: true, ...(live.conversation ? { session_ref: live.conversation } : {}) };
      }
      try {
        const { go, sessionRef } = await this.#begin(p, m.method === 'task.resume');
        return {
          accepted: true,
          ...(sessionRef ? { session_ref: sessionRef } : {}),
          afterAck: (current) => {
            if (current) go();
            else return this.#end(p.run_id);
          },
        };
      } catch (e) {
        // Whatever refused the start may name the conversation it was asked for: the run's decline
        // reason is shown on the board, so the handle is taken out of it and of the log line.
        const said = this.#said(this.#attempts.get(p.run_id), (e as Error).message, p.session_ref, p.continue_session);
        this.#log(`could not start ${p.task_id}: ${said}`);
        await this.#end(p.run_id);
        return { accepted: false, reason: `Antigravity could not start: ${said}`.slice(0, 1000) };
      }
    }
    if (m.method === 'task.cancel') {
      this.#link.reports.drop(p.run_id);
      await this.#end(p.run_id);
      return { accepted: true };
    }
    // Context is part of each session's prompt; a pushed packet changes nothing mid-run.
    return { accepted: true };
  }

  /**
   * Prepares the attempt: checks how Friday's hooks reach the session, writes Friday's plugin into
   * the worktree (its hooks where the worktree has none of its own, and the attempt's tools), and
   * the prompt. Resolves with what starts it.
   */
  async #begin(p: TaskStartParams, resume: boolean): Promise<{ go: () => void; sessionRef: string | null }> {
    await this.#end(p.run_id);
    const hooks = worktreeHooks(p.working_directory);
    if ('problem' in hooks) throw new Error(hooks.problem);
    const continuing = (resume ? p.session_ref : p.continue_session) || null;
    const dir = path.join(this.opts.workDir ?? path.join(tmpdir(), 'friday-antigravity'), p.run_id);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const markFile = path.join(dir, 'hooks-seen');
    const a: Attempt = {
      taskId: p.task_id,
      runId: p.run_id,
      cwd: p.working_directory,
      shared: !p.git_ref,
      baseline: null,
      conversation: continuing,
      continuing,
      handles: new Set(continuing ? [continuing] : []),
      effort: p.effort ?? this.opts.effort ?? null,
      runModel: modelToRun(p.model, this.opts.models, this.opts.model),
      freshPrompt: () => this.#prompt(p, true),
      group: this.#groups.create(),
      proc: null,
      dir,
      markFile,
      env: this.opts.hostEnv,
      worktreeHooks: hooks.use === 'worktree',
      model: null,
      verdict: null,
      usage: [],
      current: null,
      turns: 0,
      followups: 0,
      delivering: [],
      turnEnded: false,
      hooksHeard: false,
      steps: 0,
      awakeMs: 0,
      lastTick: Date.now(),
      timer: null,
      started: false,
      stopping: false,
      done: false,
    };
    // Known before the rest is written, so whatever fails from here on is cleaned up by #end.
    this.#attempts.set(p.run_id, a);
    // Friday's tools for this attempt, served by this adapter (ADR-0032 §8): Antigravity's MCP
    // configuration takes an address and no headers, so the secret is the address's last part.
    const endpoint = await this.#tools.open(
      p.run_id,
      spawnedAgentTools({
        client: () => this.client,
        agentKey: this.opts.agentKey,
        taskId: p.task_id,
        runId: p.run_id,
      }),
    );
    const pluginDir = path.join(p.working_directory, ...SPAWN_PLUGIN_DIR.split('/'));
    rmSync(pluginDir, { recursive: true, force: true });
    mkdirSync(pluginDir, { recursive: true });
    excludePlugin(p.working_directory);
    for (const [name, text] of Object.entries(
      spawnPluginFiles({
        launcher: this.opts.hookLauncher,
        toolsUrl: `${endpoint.url}/${endpoint.secret}`,
        hooks: !a.worktreeHooks,
      }),
    )) {
      writeFileSync(path.join(pluginDir, name), text);
    }
    a.env = {
      ...this.opts.hostEnv,
      // The session's hooks find this run's harness, and the project's friday server stays out.
      [SPAWN_RUN_ENV]: p.run_id,
      FRIDAY_AGENT: this.opts.agentKey,
      [HOOK_MARK_ENV]: markFile,
    };
    const prompt = !continuing
      ? await this.#prompt(p, true)
      : !resume && continuesAsFollowUp(p)
        ? // A follow-up in the conversation that answered before (2026-12-05): another task, so the
          // new task's own instruction and never the words of a rework. Friday's rules are in the
          // conversation already; a conversation that cannot be continued gets the whole task
          // (`freshPrompt`), with the record of what was said before.
          `${followUpMessage(p)}\n\nThis is a new request in the same conversation: Friday's rules for you are unchanged. When you are done, give your final answer in the structured format you were given.`
        : // Why it continues: the human's decision, or why verification refused the claim.
          `${p.note ?? 'The previous session of this task ended unexpectedly. Continue the task where you left off.'}\n\nWhen you are done, give your final answer again in the structured format you were given.`;
    if (a.shared) a.baseline = await captureBaseline(p.working_directory).catch(() => null);
    const go = () => {
      if (a.done || a.stopping) return;
      a.started = true;
      this.#tick(a);
      this.#run(a, prompt);
    };
    return { go, sessionRef: continuing };
  }

  /** Starts the session's process with its first message (`--conversation` when it continues one). */
  #run(a: Attempt, prompt: string): void {
    const o = this.opts;
    const args = [
      ...(o.host.args ?? []),
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      // A task's text that starts with "/" is the task, not one of Antigravity's commands.
      '--disable-slash-commands',
      // Edits inside the worktree go ahead; every other call is Friday's hooks' to answer.
      '--mode',
      'accept-edits',
      ...(a.continuing ? ['--conversation', a.continuing] : []),
      ...(a.runModel ? ['--model', a.runModel] : []),
      ...(a.effort ? ['--effort', a.effort] : []),
      // The final answer in Friday's format (status, summary, answer, checks), returned as the
      // result's `structured_output`: a question's whole answer reaches Friday as Claude Code's does.
      '--json-schema',
      this.#schemaFile(a),
    ];
    a.turnEnded = false;
    a.current = null;
    o.trace?.('send', JSON.stringify({ command: o.host.command, args }));
    const proc = startProcess({
      command: o.host.command,
      args,
      cwd: a.cwd,
      env: a.env,
      group: a.group,
      onLine: (line) => {
        o.trace?.('receive', line);
        if (a.proc === proc) this.#received(a, line);
      },
    });
    a.proc = proc;
    this.#say(a, prompt);
    void proc.exited.then((x) => {
      if (a.proc !== proc || a.done || a.stopping) return;
      // A process that ended after its last turn's result is no loss: the result already ended the attempt.
      if (a.turnEnded) return;
      const code = x.exit_code ?? x.signal ?? 'unknown';
      const tail = x.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 600);
      const why = x.spawn_error ?? `it exited (${code}) before its result${tail ? `: ${tail}` : ''}`;
      if (a.continuing && !a.verdict) return void this.#fresh(a, why);
      void this.#lost(a, why);
    });
  }

  /** The attempt's copy of Friday's final-answer schema, for `--json-schema` (a file: no quoting on any shell). */
  #schemaFile(a: Attempt): string {
    const file = path.join(a.dir, 'final-schema.json');
    if (!existsSync(file)) writeFileSync(file, JSON.stringify(FINAL_SCHEMA));
    return file;
  }

  /** One user message on the session's standard input (stream-json). */
  #say(a: Attempt, text: string): void {
    this.opts.trace?.('send', `<message: ${text.length} chars>`);
    a.proc?.write(`${JSON.stringify({ event: 'user', message: { content: text } })}\n`);
  }

  /** A conversation that cannot be continued: the attempt starts a new one, once, with the whole task. */
  async #fresh(a: Attempt, why: string): Promise<void> {
    if (a.done || a.stopping) return;
    // The conversation's id is a session handle: it stays out of the log, the host's own words included.
    const said = this.#said(a, why);
    this.#log(`antigravity: ${a.taskId}: the conversation could not be continued (${said}); starting a new one`);
    a.continuing = null;
    a.conversation = null;
    // What the failed try cost still counts.
    if (a.current) a.usage.push(a.current);
    a.current = null;
    await a.proc?.stop().catch(() => undefined);
    await a.group.close().catch(() => undefined);
    if (a.done || a.stopping) return;
    a.group = this.#groups.create();
    try {
      this.#run(a, await a.freshPrompt());
    } catch (e) {
      void this.#lost(a, (e as Error).message);
    }
  }

  async #prompt(p: TaskStartParams, tools: boolean): Promise<string> {
    const rules = antigravitySpawnRules(tools);
    const task = [
      `Task ${p.task_id}: ${p.instruction}`,
      ...(p.acceptance_criteria.length
        ? ['', 'Acceptance criteria:', ...p.acceptance_criteria.map((c) => `- ${c}`)]
        : []),
    ].join('\n');
    let packet = '';
    try {
      // The run is named so the packet is recorded as this attempt's (the usage row, plan M10a).
      const ctx = await this.client.requestContext({ task_id: p.task_id, run_id: p.run_id, kind: 'task' });
      // The session has only a spawned agent's tools: the packet does not point at an attached session's.
      packet = renderContextMarkdown(ctx, PACKET_CHARS, { fridayTools: false });
    } catch (e) {
      packet = `Friday could not compile this task's context (${(e as Error).message}).`;
    }
    return `${rules}\n\n${packet}\n\n${task}`;
  }

  #received(a: Attempt, line: string): void {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.#log(`antigravity: ${this.#said(a, line).slice(0, 300)}`);
      return;
    }
    if (m.event === 'init') {
      this.#initialised(a, m);
      return;
    }
    if (m.event === 'step_update') {
      this.#step(a, obj(m.step_update));
      return;
    }
    if (m.event === 'result') {
      a.turnEnded = true;
      void this.#turnEnd(a, obj(m.result));
    }
  }

  /**
   * The session names its conversation and folder as it starts (`init`). It is linked to this
   * harness by that id, and a session in another folder would work outside the task's worktree:
   * refused before any result can count (review M8-R04).
   */
  #initialised(a: Attempt, m: Record<string, unknown>): void {
    const conversation = str(m.conversation_id) ?? null;
    const init = obj(m.init);
    const cwd = str(init.cwd);
    a.conversation = conversation;
    if (conversation) a.handles.add(conversation);
    a.model = str(init.model) ?? this.opts.model ?? null;
    a.verdict = !conversation
      ? { valid: false, why: 'Antigravity started a session without naming its conversation' }
      : cwd && !samePath(cwd, a.cwd)
        ? { valid: false, why: `Antigravity started its session in ${cwd}, not in the task's worktree (${a.cwd})` }
        : { valid: true };
    if (conversation) {
      // The hooks found this harness by the run already (FRIDAY_SPAWN_RUN); the id is bound for the record.
      void this.opts.bootstrap
        .post(this.opts.bootstrap.projectPath('/harness-sessions/bind'), {
          vendor: 'antigravity',
          host_session_id: conversation,
          harness_id: this.harnessId,
        })
        .catch((e: Error) => this.#log(`could not bind the conversation of ${a.taskId}: ${this.#said(a, e.message)}`));
    }
    void this.#event(a, 'host.settings', {
      session_id: conversation,
      model: a.model,
      host_version: this.opts.host.version ?? null,
      permission_mode: str(init.permission_mode) ?? null,
      mode: 'accept-edits',
      hooks_from: a.worktreeHooks ? 'the worktree (.agents/hooks.json)' : `Friday's plugin (${SPAWN_PLUGIN_DIR})`,
      hook_failure: 'fail-closed',
      refused_tools: [...SPAWN_REFUSED_TOOLS],
      continued: Boolean(a.continuing),
    });
    if (a.model) void this.#event(a, 'model.observed', { model: a.model, basis: 'reported' });
    if (a.effort) void this.#event(a, 'host.effort', { requested: a.effort, accepted: true });
    if (!a.verdict.valid) void this.#lost(a, a.verdict.why, 'turn');
  }

  /**
   * A step of the turn. At the first tool step that finished, Friday's hooks must have judged it:
   * the launcher's mark says so. A session whose hooks did not run is stopped there.
   */
  #step(a: Attempt, s: Record<string, unknown>): void {
    if (s.step_type !== 'tool' || (s.state !== 'DONE' && s.state !== 'ERROR')) return;
    a.steps += 1;
    if (a.hooksHeard) return;
    let marked = false;
    try {
      marked = statSync(a.markFile).size > 0;
    } catch {
      marked = false;
    }
    if (marked) {
      a.hooksHeard = true;
      return;
    }
    void this.#lost(
      a,
      `Antigravity ran ${str(s.tool_name) ?? 'a tool'} without Friday's hooks judging it, so Friday stopped the session. Check the Antigravity setup with "friday harness doctor antigravity".`,
      'turn',
    );
  }

  /**
   * A turn ended with its result. The messages it carried are acknowledged; messages for the agent
   * that arrived meanwhile get a turn of their own in the same session (at most MAX_FOLLOWUPS), as
   * peer input; then the attempt ends with its last answer.
   */
  async #turnEnd(a: Attempt, r: Record<string, unknown>): Promise<void> {
    if (a.done || a.stopping) return;
    a.turns += 1;
    a.current = obj(r.usage);
    const status = str(r.status) ?? 'UNKNOWN';
    if (a.continuing && status !== 'SUCCESS' && a.steps === 0 && a.turns === 1) {
      // The conversation could not be continued (gone, or another folder's): a new one takes the task.
      return this.#fresh(a, str(r.error) ?? status);
    }
    if (status === 'SUCCESS' && a.verdict?.valid === true && !denied(r).length) {
      const delivered = a.delivering.splice(0);
      if (delivered.length) {
        await this.client
          .call('message.ack', { ids: delivered.map((d) => d.delivery_id) })
          .catch((e: Error) => this.#log(`could not acknowledge messages: ${e.message}`));
      }
      if (a.followups < MAX_FOLLOWUPS) {
        let items: InboxItem[] = [];
        try {
          items = (await this.client.call('message.inbox', { wait_ms: 0, max: 10 })).items;
        } catch (e) {
          this.#log(`could not read ${a.taskId}'s messages: ${(e as Error).message}`);
        }
        if (items.length && !a.done && !a.stopping) {
          a.followups += 1;
          a.delivering = items;
          a.turnEnded = false;
          this.#say(
            a,
            `${items.map((i) => relayedMessage(i)).join('\n\n')}\n\nWhen you are done, give your final answer again in the structured format you were given.`,
          );
          return;
        }
      }
    }
    await this.#finish(a, r);
  }

  async #finish(a: Attempt, r: Record<string, unknown>): Promise<void> {
    if (a.done || a.stopping) return;
    if (a.verdict?.valid !== true) {
      // A result before the session said who it is, or from one Friday refused, is never a claim.
      return this.#lost(
        a,
        a.verdict && !a.verdict.valid
          ? a.verdict.why
          : 'Antigravity ended before naming its conversation (no init event)',
        'turn',
      );
    }
    a.done = true;
    if (a.current) a.usage.push(a.current);
    // Friday's plugin is not the agent's work: it goes before the worktree's changes are read.
    this.#removePlugin(a);
    const stopped = this.#end(a.runId);
    const ids = { task_id: a.taskId, run_id: a.runId };
    const reports = this.#link.reports;
    const spent = {
      events: [{ event_type: 'host.usage', data: antigravityHostUsage(a.usage, a.model, a.turns) }],
      stop: () => stopped,
    };
    const status = str(r.status) ?? 'UNKNOWN';
    const refused = denied(r);
    if (status === 'SUCCESS' && refused.length) {
      // Antigravity's own permissions refused a call no hook answered, and ended the turn: a setup
      // fault for a person, never a finished task.
      void reports.report(
        'result',
        {
          ...ids,
          status: 'blocked',
          summary: 'Antigravity refused a step itself and ended its turn',
          blocked_reason:
            `Antigravity refused ${refused.join(', ')} on its own (a session without a person cannot be asked) and ended its turn, because no Friday hook answered that call. Check the Antigravity setup with "friday harness doctor antigravity".`.slice(
              0,
              1000,
            ),
        },
        spent,
      );
    } else if (status === 'SUCCESS') {
      // The structured answer Antigravity was asked for, else what its last message said.
      const structured = r.structured_output;
      const final =
        structured && typeof structured === 'object' ? parseFinal(structured) : finalFrom(str(r.response) ?? '');
      if (final.status === 'blocked') {
        void reports.report(
          'result',
          {
            ...ids,
            status: 'blocked',
            summary: final.summary.slice(0, 2000) || 'blocked',
            blocked_reason: (final.blocked_reason || final.summary || 'blocked').slice(0, 1000),
          },
          spent,
        );
      } else {
        // The changed paths are the attempt's own changes, never pre-existing shared-checkout dirt.
        const changed = await attemptChangedPaths({
          cwd: a.cwd,
          shared: a.shared,
          baseline: a.baseline,
          observed: [],
        });
        void reports.report(
          'result',
          {
            ...ids,
            status: 'completed_claim',
            summary: final.summary.slice(0, 2000) || 'done',
            changed_paths: changed
              .filter((x) => !x.replaceAll('\\', '/').startsWith(`${SPAWN_PLUGIN_DIR}/`))
              .slice(0, 200),
            checks: final.checks,
            // A question's answer: the field it was asked for, else what the session last wrote.
            ...answerOf(final, str(r.response) ?? ''),
          },
          spent,
        );
      }
    } else {
      const message = `the Antigravity turn ended ${status}${str(r.error) ? `: ${str(r.error)}` : ''}`;
      // A turn Antigravity could not serve (not signed in, its limit or Google's capacity, a model it
      // does not offer) is the host's failure (ADR-0035 §3); any other error of the turn is the work's.
      const failure = classifyHostFailure(message, 'turn');
      void reports.report(
        'error',
        { ...ids, message: this.#said(a, message).slice(0, 2000), fatal: true, ...(failure ? { failure } : {}) },
        spent,
      );
    }
    await stopped.catch((e: Error) => this.#log(`worker cleanup failed: ${e.message}`));
  }

  /**
   * The session ended without a result: an agent error Friday's recovery handles, classified as the
   * host's failure where the cause can be told (ADR-0035 §3).
   */
  async #lost(a: Attempt, why: string, site: HostFailureSite = a.started ? 'exit' : 'start'): Promise<void> {
    if (a.done || a.stopping) return;
    a.done = true;
    if (a.current) a.usage.push(a.current);
    this.#removePlugin(a);
    const stopped = this.#end(a.runId);
    // At a turn only the host's own words (not signed in, a limit, a model it lacks) make it the host's.
    const failure = classifyHostFailure(why, site);
    void this.#link.reports.report(
      'error',
      {
        task_id: a.taskId,
        run_id: a.runId,
        // The host names the conversation it could not reopen: the message is stored, shown beside
        // the tool and handed to the next agent, so the handle is taken out of it first.
        message: `Antigravity stopped: ${this.#said(a, why)}`.slice(0, 2000),
        fatal: true,
        ...(failure ? { failure } : {}),
      },
      {
        ...(a.usage.length
          ? { events: [{ event_type: 'host.usage', data: antigravityHostUsage(a.usage, a.model, a.turns) }] }
          : {}),
        stop: () => stopped,
      },
    );
    await stopped.catch((e: Error) => this.#log(`worker cleanup failed: ${e.message}`));
  }

  /**
   * The attempt's time limit, counted while the computer is awake: each look adds the time since the
   * last one, but never more than two looks' worth, so a night asleep is not hours of work.
   */
  #tick(a: Attempt): void {
    const every = this.opts.tickMs ?? 5000;
    const limit = (this.opts.timeLimitMinutes ?? DEFAULT_TIME_LIMIT_MIN) * 60_000;
    a.lastTick = Date.now();
    a.timer = setInterval(() => {
      const now = Date.now();
      a.awakeMs += Math.min(Math.max(0, now - a.lastTick), every * 2);
      a.lastTick = now;
      if (a.awakeMs >= limit && !a.done && !a.stopping) {
        const minutes = Math.round(limit / 60_000);
        void this.#lost(
          a,
          `it ran out of time: ${minutes} minute${minutes === 1 ? '' : 's'} of work without finishing (the agent’s time limit per attempt)`,
          'turn',
        );
      }
    }, every);
    a.timer.unref?.();
  }

  #removePlugin(a: Attempt): void {
    try {
      rmSync(path.join(a.cwd, ...SPAWN_PLUGIN_DIR.split('/')), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
      // An empty .agents/plugins/ (and .agents/) Friday made is not left behind either.
      for (const rel of [['.agents', 'plugins'], ['.agents']]) {
        const d = path.join(a.cwd, ...rel);
        if (existsSync(d) && readdirSync(d).length === 0) rmSync(d, { recursive: true, force: true });
      }
    } catch (e) {
      this.#log(`could not remove Friday's plugin from ${a.cwd}: ${(e as Error).message}`);
    }
  }

  /** Ends an attempt's session and everything it started, confirmed (ADR-0032 §2). */
  #end(runId: string): Promise<void> {
    return this.#stops.run(runId, async () => {
      const a = this.#attempts.get(runId);
      if (!a) return;
      a.stopping = true;
      if (a.timer) clearInterval(a.timer);
      try {
        await a.proc?.stop();
      } finally {
        await a.group.close();
      }
      a.done = true;
      // The attempt's address stops answering with it.
      await this.#tools.close(runId);
      this.#removePlugin(a);
      rmSync(a.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      this.#attempts.delete(runId);
    });
  }

  /** Stops like a crashed process: nothing is told to Friday; the sessions end with it. */
  async crash(): Promise<void> {
    await this.#link.crash();
    for (const a of [...this.#attempts.values()]) a.done = true;
    await Promise.allSettled([...this.#attempts.keys()].map((id) => this.#end(id)));
    await this.#tools.closeAll();
  }

  /** Comes back as the same harness and serves its runs again (`task.resume`). */
  reconnect(): Promise<void> {
    return this.#link.reconnect();
  }

  /** Ends every attempt's session: Friday is not heard, so a cancellation would not reach them (review M8-R02). */
  async #fence(why: string): Promise<void> {
    for (const a of this.#attempts.values()) a.done = true;
    this.#log(`stopping every session: ${why}`);
    await Promise.allSettled([...this.#attempts.keys()].map((id) => this.#end(id)));
  }

  /** Stops every attempt's session and tells Friday this harness is leaving. */
  async close(reason = 'the Antigravity adapter stopped'): Promise<void> {
    await Promise.allSettled([...this.#attempts.keys()].map((id) => this.#end(id)));
    await this.#groups.close();
    await this.#tools.closeAll();
    await this.#link.close(reason);
  }

  /** Whether a run's session is still running (tests). */
  running(runId: string): boolean {
    const a = this.#attempts.get(runId);
    return Boolean(a && !a.done);
  }

  async #event(a: Attempt, type: string, data: Record<string, unknown>): Promise<void> {
    await this.client
      .emitEvent({ task_id: a.taskId, run_id: a.runId, event_type: type, data })
      .catch((e: Error) => this.#log(`could not record ${type}: ${e.message}`));
  }
}

/** The calls Antigravity's own permissions refused in a turn (`denied_actions`, CLI 1.5.15). */
function denied(r: Record<string, unknown>): string[] {
  const list = Array.isArray(r.denied_actions) ? r.denied_actions : [];
  return list
    .map((d) => {
      const x = obj(d);
      return str(x.display_name) ?? str(x.action) ?? null;
    })
    .filter((x): x is string => x !== null)
    .slice(0, 10);
}

/** The offered models' ids that may be named to Antigravity, without repeats or "its own choice". */
function offeredModels(models: readonly string[] | undefined): string[] {
  return [...new Set((models ?? []).filter((m) => AGY_MODEL_ID.test(m) && m !== ANTIGRAVITY_OWN_CHOICE))];
}

/**
 * Which model a task runs (2026-12-03): the model routing gave it (a person's pick for its kind of
 * work) if Antigravity still offers it; else the agent's own model from Start an agent; else none,
 * and Antigravity chooses. A model Google renamed falls back; it never fails the task.
 */
export function modelToRun(
  routed: string | null | undefined,
  offered: readonly string[] | undefined,
  agentModel: string | undefined,
): string | null {
  if (routed && routed !== ANTIGRAVITY_OWN_CHOICE && offeredModels(offered).includes(routed)) return routed;
  return agentModel && AGY_MODEL_ID.test(agentModel) ? agentModel : null;
}
