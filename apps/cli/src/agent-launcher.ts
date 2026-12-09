import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type DaemonContext, type DaemonOptions, writeHostModels } from '@friday/daemon';
import {
  type Actor,
  type AgentHost,
  type AgentHostName,
  type AgentOptions,
  type AgentProcess,
  type AgentProfile,
  FridayError,
  isFridayError,
  type TaskView,
} from '@friday/protocol';
import { connectionLabel } from '@friday/routing';
import { pcSetupGrants, writePrivateFile } from '@friday/sdk';
import { AGENT_KEY, AgentProfiles, effectiveCap, optionFlags, ROLE, validateOptions } from './agent-profiles.js';
import { noToolWords } from './no-tool-words.js';
import { claudeSignIn, codexSignIn, signInStanding } from './sign-in.js';

/**
 * Starting agents from the interface (plan M9 §5.9, FD-10, FD-24): a daemon extension, mounted by
 * the CLI because the adapters depend on the daemon and the daemon cannot import them. It starts
 * `friday harness run <host>` children, keeps their redacted output, remembers them as profiles,
 * and stops them gracefully before the daemon drains.
 *
 * Every child: an argument array and no shell, a hidden window, a working folder outside the
 * project (so nothing planted there is ever found and run), its options validated, its lifetime
 * tied to the daemon through its standard input (`--parent-stdin`).
 *
 * From 2026-12-05 Friday also starts a worker by itself when a task is ready and nobody can take
 * it (`ensureWorker`), and starts one again that ended with work in hand: nobody opens the Agents
 * panel to get a worker. Only the three hosts the Start dialog offers, only connections the person
 * left on in this computer's setup, never one whose sign-in is charged per use, and within fixed
 * numbers (two of a host, one Antigravity, eight in all).
 */

export type Host = AgentHostName;
/** The daemon's app as an extension receives it (its type comes from the daemon, not from hono). */
type App = Parameters<NonNullable<DaemonOptions['extensions']>[number]>[0];
/** What the routes use of a request context. */
interface Ctx {
  get(k: 'auth'): { token_class: string } | undefined;
  req: { json(): Promise<unknown>; query(k: string): string | undefined; param(k: string): string };
}
export interface ChildSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}
export interface LaunchRequest {
  host: Host;
  agent_key: string;
  role: string;
  options: AgentOptions;
}

export interface LauncherOptions {
  /** The child to start (tests inject a scripted adapter; review FS-01). */
  child?: (req: LaunchRequest, ctx: DaemonContext, host: AgentHost | undefined) => ChildSpec;
  /** Installed hosts (default: `friday harness hosts --json` in a child process). */
  detectHosts?: () => Promise<AgentHost[]>;
  /**
   * How a host is signed in, read when an agent starts (default: the files and environment of
   * this machine). Read then, not taken from the last host check, which may be hours old: a
   * person who moved from a subscription to a key since must not run without a limit.
   */
  signIn?: (host: Host) => string | undefined;
  /** At most this many agent processes at once (default 8). */
  maxProcesses?: number;
  /** How long a stop waits for the child to exit after its input closed (default 10 s). */
  stopGraceMs?: number;
  /**
   * Whether Friday starts workers by itself here: one for a task that is ready and has nobody, and
   * again one that ended with work in hand (default yes; `FRIDAY_AUTO_WORKERS=0` turns it off). A
   * launcher whose child or host detection is faked (a test) starts nothing by itself unless it
   * says so here, and neither does one under a test runner: it would look at this machine's hosts.
   */
  auto?: boolean;
  /** How often the tasks that wait for a worker are looked over (default 5 s). */
  sweepMs?: number;
  /**
   * The pause before each new start of a worker that ended by itself. Their number is the bound:
   * after that many starts in a row that came to nothing, Friday stops and says why (default 1 s,
   * 5 s, 15 s, all well inside the 120 s a lost session has to come back).
   */
  restartDelaysMs?: readonly number[];
  /** How long a host whose starts keep failing is left alone before it is tried again (default 10 minutes). */
  coolDownMs?: number;
  /** How long a started worker may take to connect to Friday before it is stopped as failed (default 120 s). */
  connectMs?: number;
  /** How long after a look for the installed tools that failed the next one is made (default 15 s). */
  lookAgainMs?: number;
}

/** What `ensureWorker` takes and answers (the daemon's own names for them). */
export type EnsureWorkerInput = Parameters<DaemonContext['workers']['ensureWorker']>[0];
export type EnsureWorkerResult = Awaited<ReturnType<DaemonContext['workers']['ensureWorker']>>;
type WorkerNote = NonNullable<Parameters<DaemonContext['workers']['note']>[1]>;

const RING = 200;
const SYSTEM: Actor = { kind: 'system', id: 'agent-launcher' };
export const HOSTS: readonly Host[] = ['claude-code', 'codex', 'cursor', 'gemini', 'antigravity'];
/**
 * The hosts Friday starts by itself, each with the most workers of it in one project and the start
 * of their keys (the Start dialog's rule: `antigravity-1` is the Antigravity its person opens). A
 * second worker of a host is started only while a ready task waits behind a busy one; every
 * Antigravity session uses the person's one plan, so there is one.
 */
export const ON_DEMAND: Readonly<Partial<Record<Host, { most: number; prefix: string }>>> = {
  'claude-code': { most: 2, prefix: 'claude' },
  codex: { most: 2, prefix: 'codex' },
  antigravity: { most: 1, prefix: 'antigravity-run' },
};
/** Tasks an agent holds: a worker that is gone while one of its tasks is in these is started again. */
const HELD: readonly TaskView['status'][] = ['ASSIGNED', 'RUNNING', 'WAITING', 'HARNESS_LOST'];
/**
 * What the launcher keeps of a project between runs of Friday, in the project's private folder:
 * from which event on work is Friday's to start a worker for by itself (`sequence`, the project's
 * last event when workers were first started by themselves here, at `since`), and the workers a
 * person stopped.
 */
export const AUTO_WORKERS_FILE = 'auto-workers.json';
interface AutoWorkers {
  since: string;
  sequence: number;
  stopped: string[];
}
/** Host detection older than this is done again before Friday says a host is not there. */
const REDETECT_MS = 120_000;
/** What Friday recorded of a host counts for a day; it is recorded again well before that. */
const EVIDENCE_AGAIN_MS = 12 * 3_600_000;
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences are removed on purpose
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-_][^\u001b]*/g;

/** The CLI's own launcher script (`apps/cli/bin/friday.mjs`), next to the built module. */
export function cliEntry(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'friday.mjs');
}

/** The harness key a host's adapter registers with (for spotting a key another session holds). */
export function harnessKeyOf(host: Host, projectId: string, agentKey: string): string {
  // Codex's adapter came first and names no mode; every later spawn adapter names it.
  return host === 'codex' ? `codex:${projectId}:${agentKey}` : `${host}:${projectId}:spawn:${agentKey}`;
}

/** How the reason of every host begins when the look itself failed (the child timed out or printed nothing). */
export const DETECTION_FAILED = 'detection failed';

/**
 * Whether a list says "Friday could not look", not "nothing is installed": every host carries the
 * reason of a failed look. Such a list is never kept and never recorded: kept, it said for the
 * life of the daemon that no tool is on this computer, and routing dropped every one of them.
 */
export function lookFailed(list: readonly AgentHost[]): boolean {
  return list.length > 0 && list.every((h) => !h.found && Boolean(h.reason?.startsWith(DETECTION_FAILED)));
}

/** Detection in a child process: never on the daemon's event loop, never from the project folder. */
export function detectHostsInChild(entry = cliEntry()): Promise<AgentHost[]> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [entry, '--json', 'harness', 'hosts'],
      { cwd: tmpdir(), windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        try {
          const parsed = JSON.parse(stdout) as { hosts?: AgentHost[] };
          resolve(Array.isArray(parsed.hosts) ? parsed.hosts : []);
        } catch {
          resolve(
            HOSTS.map((host) => ({
              host,
              found: false,
              version: null,
              supported: false,
              path: null,
              reason: `${DETECTION_FAILED}: ${err?.message ?? 'no answer'}`,
            })),
          );
        }
      },
    );
  });
}

/** A reason written to follow other words, as a sentence of its own: a plain first word is raised, one full stop. */
function asSentence(reason: string): string {
  const text = reason.trim();
  if (!text) return '';
  const first = /^[a-z]+(?=[\s,])/.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
  return /[.!?…]$/.test(first) ? first : `${first}.`;
}

/** The same, to follow a sentence that has ended: with the space before it, or nothing when there is no reason. */
const andWhy = (reason: string | null | undefined): string => {
  const said = asSentence(reason ?? '');
  return said ? ` ${said}` : '';
};

/** Whether a process of this id is still there (asking needs no right to stop it). */
function alive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface Entry {
  proc: AgentProcess;
  child: ChildProcess | null;
  exited: Promise<void>;
  kill?: NodeJS.Timeout;
  /** A person (or Friday closing) asked it to stop: its end is then no surprise. */
  stopping?: boolean;
  /** What it was started from, as remembered (before a cap was decided): what a new start of it uses. */
  request: LaunchRequest;
  /** Its session was seen connected to Friday. */
  connected?: boolean;
  /** Stops it when it has not connected in time. */
  connect?: NodeJS.Timeout;
  /** Friday started it by itself, for a task (not a person in Agents, and not a remembered agent with Friday). */
  byFriday: boolean;
}

/** What follows a worker's end: a new start on its way, or the words for why Friday stopped starting it. */
interface AfterExit {
  restarting: boolean;
  gave_up: string | null;
}

/** Why Friday does not start a host by itself now: for the person, for the answer, and for routing. */
interface Refusal {
  code: string;
  /** For the task that waits: why, and what to do. */
  text: string;
  /** The same in a few words, for a list of several hosts. */
  short: string;
  /** The readiness stage it fails, with the words recorded for routing. */
  stage: 'detected' | 'configured' | 'handshake';
  /** When Friday tries the host again by itself, as a time of day; for a host that keeps stopping. */
  retry?: string;
}

export function createAgentLauncher(opts: LauncherOptions = {}) {
  return (app: App, ctx: DaemonContext) => {
    const { state, project, logger } = ctx;
    const pid = project.project_id;
    const P = `/api/v1/projects/${pid}`;
    const profiles = new AgentProfiles(ctx.privateDir);
    const entries = new Map<string, Entry>();
    /** Keys whose start is past its checks but not yet recorded (hosts are being detected). */
    const starting = new Set<string>();
    const max = opts.maxProcesses ?? 8;
    const grace = opts.stopGraceMs ?? 10_000;
    const logDir = path.join(project.root, '.friday', 'logs', 'agents');
    let hosts: { at: string; list: AgentHost[] } | null = null;
    let detecting: Promise<AgentHost[]> | null = null;
    let closing = false;
    const auto =
      opts.auto ??
      (!opts.child && !opts.detectHosts && process.env.NODE_ENV !== 'test' && process.env.FRIDAY_AUTO_WORKERS !== '0');
    const delays = opts.restartDelaysMs ?? [1000, 5000, 15_000];
    const coolDown = opts.coolDownMs ?? 10 * 60_000;
    const connectMs = opts.connectMs ?? 120_000;
    const board = ctx.workers;
    /** This computer's setup file, in the state folder this daemon's private folder is in. */
    const pcEnv = { ...process.env, FRIDAY_STATE_DIR: path.dirname(path.dirname(ctx.privateDir)) };
    /**
     * Kept between runs of Friday (`AUTO_WORKERS_FILE`). The first time workers are started by
     * themselves in a project, the project's last event is noted: work made before it (an upgraded
     * project that still holds tasks nobody took, or tasks a remembered agent held) was never sent
     * with a Friday that starts workers, so none is started for it until its person acts on it.
     */
    const readAuto = (): AutoWorkers | null => {
      try {
        const v = JSON.parse(
          readFileSync(path.join(ctx.privateDir, AUTO_WORKERS_FILE), 'utf8'),
        ) as Partial<AutoWorkers>;
        if (typeof v?.since !== 'string' || typeof v.sequence !== 'number' || !Number.isFinite(v.sequence)) return null;
        const keys = Array.isArray(v.stopped) ? v.stopped.filter((k): k is string => typeof k === 'string') : [];
        return { since: v.since, sequence: v.sequence, stopped: keys.filter((k) => AGENT_KEY.test(k)).slice(0, 64) };
      } catch {
        return null;
      }
    };
    let kept: AutoWorkers | null = readAuto();
    const keepAuto = (next: AutoWorkers): void => {
      kept = next;
      try {
        writePrivateFile(ctx.privateDir, AUTO_WORKERS_FILE, `${JSON.stringify(next, null, 2)}\n`);
      } catch (e) {
        logger.warn('what Friday keeps of its own workers could not be saved', { message: (e as Error).message });
      }
    };
    if (auto && !kept) keepAuto({ since: state.clock.now(), sequence: state.store.head(pid), stopped: [] });
    /**
     * Workers a person stopped: Friday does not start those again for the work they held. Kept, so
     * a restart of Friday does not bring back a worker its person stopped.
     */
    const stopped = new Set<string>(kept?.stopped ?? []);
    const keepStopped = (): void => {
      if (kept) keepAuto({ ...kept, stopped: [...stopped].sort() });
    };
    /** Tasks known not to be from before (made since, or their person acted on them since). */
    const current = new Set<string>();
    /**
     * Whether a task is work left from before workers were started by themselves here, which its
     * person has not touched since: its first event is not newer than the mark, and no event of
     * the task or its goal since comes from a person (an assignment, an approval, a recovery).
     */
    const fromBefore = (task: TaskView): boolean => {
      const mark = kept;
      if (!mark || current.has(task.task_id)) return false;
      const first = state.store.readByRef(pid, 'task', task.task_id, { limit: 1 })[0];
      const old = first ? first.sequence <= mark.sequence : task.created_at <= mark.since;
      const acted = (kind: 'task' | 'goal', id: string): boolean => {
        let after = mark.sequence;
        for (let page = 0; page < 10; page += 1) {
          const events = state.store.readByRef(pid, kind, id, { after, limit: 500 });
          if (events.some((e) => e.actor.kind === 'human')) return true;
          const last = events.at(-1);
          if (!last || events.length < 500) return false;
          after = last.sequence;
        }
        return false;
      };
      if (old && !acted('task', task.task_id) && !(task.goal_id && acted('goal', task.goal_id))) return true;
      current.add(task.task_id);
      return false;
    };
    /**
     * Per worker that ended by itself with work in hand: the work, how often it ended in a row
     * with that work, and when the next start is due. New work starts the count again.
     */
    const revivals = new Map<string, { work: string; exits: number; notBefore: number; last: string | null }>();
    /** Per host: starts in a row that ended before the worker connected, and until when it is left alone. */
    const failures = new Map<Host, { count: number; notBefore: number; until: number; last: string | null }>();
    /** What was last recorded of each host for routing, and when. */
    const recorded = new Map<Host, { what: string; at: number }>();
    const timers = new Set<NodeJS.Timeout>();
    /** The last look for the installed tools that failed: what it answered, and when. */
    let failedLook: { at: number; list: AgentHost[] } | null = null;
    const lookAgainMs = opts.lookAgainMs ?? 15_000;

    const detect = (refresh: boolean): Promise<AgentHost[]> => {
      if (hosts && !refresh) return Promise.resolve(hosts.list);
      // A look that failed is not kept, and is made again after a pause: not at every question.
      if (!hosts && !refresh && !detecting && failedLook && Date.now() - failedLook.at < lookAgainMs) {
        return Promise.resolve(failedLook.list);
      }
      if (!detecting) {
        detecting = (opts.detectHosts ?? (() => detectHostsInChild()))()
          .then((list) => {
            const checked = list.map((h) => outsideProject(h, project.root));
            if (lookFailed(checked)) {
              failedLook = { at: Date.now(), list: checked };
              logger.warn('looking for the installed tools failed; the last list is kept', {
                reason: checked[0]?.reason ?? null,
              });
              return hosts?.list ?? checked;
            }
            failedLook = null;
            hosts = { at: new Date().toISOString(), list: checked };
            keepHostModels(checked, hosts.at);
            return checked;
          })
          .finally(() => {
            detecting = null;
          });
      }
      return detecting;
    };

    /**
     * The models Antigravity offers on this computer, kept for Settings → Models and routing
     * (2026-12-03): a new list when it was read, none when Antigravity is gone, and the last list
     * kept when it could not be read (signed out, offline).
     */
    const keepHostModels = (list: AgentHost[], at: string): void => {
      const agy = list.find((h) => h.host === 'antigravity');
      const models = agy?.found ? agy.models : [];
      if (!models) return;
      try {
        writeHostModels(ctx.privateDir, 'antigravity', models, at);
      } catch (e) {
        logger.warn('could not keep the models Antigravity offers', { message: (e as Error).message });
      }
    };

    /** A host binary inside the project or a worktree is never run (review SEC-12). */
    const outsideProject = (h: AgentHost, root: string): AgentHost => {
      if (!h.path) return h;
      const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
      if (
        norm(h.path).startsWith(norm(root) + path.sep) ||
        norm(h.path).includes(`${path.sep}friday-worktrees${path.sep}`)
      ) {
        return {
          ...h,
          supported: false,
          reason: `${h.path} is inside the project, and Friday never runs an agent from there`,
        };
      }
      return h;
    };

    const requireOperator = (c: Ctx) => {
      const auth = c.get('auth');
      // Extensions sit outside the daemon's own allow(): the token class is checked here (review SEC-11).
      if (auth?.token_class !== 'operator') {
        throw new FridayError('token_scope_insufficient', 'starting agents needs the operator token');
      }
    };

    const shadowOf = (host: Host, agentKey: string): boolean => {
      const h = state.q.harnessByKey(pid, harnessKeyOf(host, pid, agentKey));
      return h ? Boolean(state.q.harness(h.harness_id).shadow) : false;
    };

    const view = (): { processes: AgentProcess[]; profiles: AgentProfile[] } => ({
      processes: [...entries.values()].map((e) => ({ ...e.proc, shadow: shadowOf(e.proc.host, e.proc.agent_key) })),
      profiles: profiles.list(),
    });

    /** Refuses a key another live session holds: two hosts on one key revoke each other (review BA-06). */
    const assertFree = (req: LaunchRequest) => {
      const mine = entries.get(req.agent_key);
      if (mine && mine.proc.status !== 'exited') {
        throw new FridayError(
          'invalid_state_transition',
          `${req.agent_key} is already running from here (pid ${mine.proc.pid}).`,
        );
      }
      const live = (status: string) => !['DISCONNECTED', 'TERMINATED'].includes(status);
      const held = state.q.harnessByKey(pid, harnessKeyOf(req.host, pid, req.agent_key));
      // A session whose process is gone holds nothing (2026-12-05): its lease only has not run out
      // yet. Before, a worker that crashed could not be started again for up to 30 seconds.
      const gone =
        held?.host_pid != null &&
        (mine?.proc.pid === held.host_pid ? mine.proc.status === 'exited' : !alive(held.host_pid));
      if (held && live(held.status) && !gone) {
        throw new FridayError(
          'invalid_state_transition',
          `${req.agent_key} is already used by a live ${connectionLabel(held.vendor)} session (${held.harness_id}). Stop it first.`,
        );
      }
      const agent = state.q.agentByKey(pid, req.agent_key);
      const bound = agent?.harness_id ? state.q.findHarness(agent.harness_id) : undefined;
      if (bound && live(bound.status) && bound.harness_key !== harnessKeyOf(req.host, pid, req.agent_key)) {
        throw new FridayError(
          'invalid_state_transition',
          `${req.agent_key} is bound to another live session (${bound.vendor}, ${bound.harness_id}). Choose another key.`,
        );
      }
      const running = [...entries.values()].filter((e) => e.proc.status !== 'exited');
      if (running.length >= max) throw new FridayError('agent_unavailable', `At most ${max} agents run at once.`);
      // Every Antigravity session Friday starts uses the same plan's limits as the person's own
      // Antigravity, so one such agent runs at a time (the owner's choice, 2026-12-02).
      const agy = running.find((e) => e.proc.host === 'antigravity' && e.proc.agent_key !== req.agent_key);
      if (req.host === 'antigravity' && agy) {
        throw new FridayError(
          'agent_unavailable',
          `${agy.proc.agent_key} already runs Antigravity for Friday, and every session uses your Antigravity plan’s usage limits, so Friday runs one at a time. Stop ${agy.proc.agent_key} first.`,
        );
      }
    };

    /**
     * Never throws: a sign-in that cannot be read is one Friday cannot tell, which keeps the limit.
     * A launcher whose host detection is faked (a test) reads nothing of this machine's own.
     */
    const signInNow = (host: Host): string | undefined => {
      try {
        if (opts.signIn) return opts.signIn(host);
        if (opts.detectHosts) return undefined;
        return host === 'claude-code' ? claudeSignIn() : host === 'codex' ? codexSignIn() : undefined;
      } catch {
        return undefined;
      }
    };

    // Routing asks here whether a tool is charged per use (2026-12-05): how a tool is signed in is
    // read where tools are started. The fallback on quota then never goes to such a tool by itself.
    // Read again after a few seconds, not at every decision: routing decides many times a second.
    const paid = new Map<string, { at: number; metered: boolean }>();
    if (!ctx.routing.meteredHost) {
      ctx.routing.meteredHost = (host) => {
        const known = paid.get(host);
        if (known && Date.now() - known.at < 5000) return known.metered;
        const signIn = HOSTS.includes(host as Host)
          ? (signInNow(host as Host) ?? hosts?.list.find((h) => h.host === host)?.sign_in)
          : undefined;
        paid.set(host, { at: Date.now(), metered: signIn === 'api_key' });
        return signIn === 'api_key';
      };
    }

    const defaultChild = (req: LaunchRequest, host: AgentHost | undefined): ChildSpec => ({
      command: process.execPath,
      args: [
        cliEntry(),
        '--project',
        project.root,
        'harness',
        'run',
        req.host,
        `--agent=${req.agent_key}`,
        `--role=${req.role}`,
        ...optionFlags(req.host, req.options),
        // Its limit per attempt is read again at each attempt, so one a person raises applies to
        // the next attempt without the agent starting again.
        ...(req.host === 'claude-code' ? ['--remembered-limit'] : []),
        ...(host?.path ? [`--host-bin=${host.path}`] : []),
        '--parent-stdin',
      ],
      cwd: tmpdir(),
    });

    const line = (entry: Entry, text: string) => {
      const clean = state.redactor.redactString(text.replace(ANSI, '')).value;
      entry.proc.log_tail.push(clean);
      if (entry.proc.log_tail.length > RING) entry.proc.log_tail.splice(0, entry.proc.log_tail.length - RING);
      try {
        mkdirSync(logDir, { recursive: true });
        appendFileSync(path.join(logDir, `${entry.proc.agent_key}.log`), `${clean}\n`);
      } catch {
        // The log file is a convenience; the ring buffer still holds the lines.
      }
    };

    const start = async (req: LaunchRequest, why = 'asked for'): Promise<AgentProcess> => {
      assertFree(req);
      // The key is held from here until its entry is recorded: a second start of it while hosts
      // are detected would start a second child the first could no longer be told apart from.
      if (starting.has(req.agent_key)) {
        throw new FridayError('invalid_state_transition', `${req.agent_key} is already starting.`);
      }
      starting.add(req.agent_key);
      let list: AgentHost[];
      try {
        list = await detect(false);
      } finally {
        starting.delete(req.agent_key);
      }
      // The host as it was last checked may be gone: an editor's extension is replaced by its next
      // version in a new folder, and an install can be removed. A program that is no longer there
      // is looked for again before the start is refused or tried (2026-11-17); before, the agent
      // failed to start until someone pressed "Check again".
      const stale = list.find((h) => h.host === req.host);
      if (stale?.found && stale.path && path.isAbsolute(stale.path) && !existsSync(stale.path)) {
        starting.add(req.agent_key);
        try {
          list = await detect(true);
        } finally {
          starting.delete(req.agent_key);
        }
      }
      // Friday began to stop while the hosts were looked for: a child started now would outlive it.
      if (closing) throw new FridayError('daemon_shutting_down', 'the daemon is stopping');
      assertFree(req);
      const host = list.find((h) => h.host === req.host);
      if (!opts.child && (!host?.found || !host.supported)) {
        throw new FridayError(
          'invalid_request',
          `${connectionLabel(req.host)} can’t be started here.${andWhy(host?.reason ?? 'It wasn’t found')}`,
        );
      }
      // The options the agent runs with: a cap nobody set is decided now, from how the host is
      // signed in at this moment (none for a subscription, which is not charged per attempt).
      const run: LaunchRequest =
        req.host === 'claude-code'
          ? { ...req, options: { ...req.options, max_budget_usd: effectiveCap(req.options, signInNow(req.host)) } }
          : req;
      const spec = opts.child ? opts.child(run, ctx, host) : defaultChild(run, host);
      const proc: AgentProcess = {
        agent_key: req.agent_key,
        host: req.host,
        role: req.role,
        pid: null,
        status: 'starting',
        started_at: new Date().toISOString(),
        ended_at: null,
        exit_code: null,
        options: run.options,
        log_tail: [],
        shadow: false,
      };
      let resolveExit = () => {};
      const exited = new Promise<void>((r) => {
        resolveExit = r;
      });
      const byFriday = why.startsWith('on demand') || why.startsWith('again');
      const entry: Entry = { proc, child: null, exited, request: req, byFriday };
      entries.set(req.agent_key, entry);
      if (stopped.delete(req.agent_key)) keepStopped();
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd ?? tmpdir(),
        env: spec.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
      entry.child = child;
      proc.pid = child.pid ?? null;
      let buf = '';
      const onData = (d: Buffer) => {
        if (proc.status === 'starting') proc.status = 'running';
        buf += d.toString('utf8');
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() ?? '';
        for (const p of parts) if (p) line(entry, p);
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('spawn', () => {
        proc.status = 'running';
      });
      child.on('error', (e) => line(entry, `could not start: ${e.message}`));
      child.on('exit', (code, signal) => {
        if (buf) line(entry, buf);
        if (entry.kill) clearTimeout(entry.kill);
        if (entry.connect) clearTimeout(entry.connect);
        proc.status = 'exited';
        proc.ended_at = new Date().toISOString();
        proc.exit_code = code ?? (signal ? -1 : null);
        const requested = Boolean(entry.stopping) || closing;
        if (entry.stopping && !closing && !stopped.has(proc.agent_key)) {
          stopped.add(proc.agent_key);
          keepStopped();
        }
        // Ended by itself: started again when it held work, within the bound.
        let next: AfterExit = { restarting: false, gave_up: null };
        try {
          if (!requested && auto) next = afterExit(entry);
        } catch (e) {
          logger.warn('looking at an ended agent failed', { message: (e as Error).message });
        }
        try {
          state.recordObservation(
            pid,
            SYSTEM,
            'agent.process_exited',
            {
              agent_key: proc.agent_key,
              host: proc.host,
              exit_code: proc.exit_code,
              signal: signal ?? null,
              // Whether it was asked to stop (2026-11-17): an agent that ended on its own (a crash, a
              // sign-out) did so silently, and the interface now says so.
              requested,
              // Friday starts it again by itself: nobody needs to (2026-12-05). Or it has ended too
              // often with the same work, and Friday says why it no longer does.
              restarting: next.restarting,
              gave_up: next.gave_up,
              // Friday started it for a task: nobody is sent to Agents for it.
              by_friday: entry.byFriday,
            },
            [],
          );
        } catch (e) {
          logger.warn('recording an agent exit failed', { message: (e as Error).message });
        }
        resolveExit();
      });
      state.recordObservation(
        pid,
        SYSTEM,
        'agent.process_started',
        {
          agent_key: proc.agent_key,
          host: proc.host,
          role: proc.role,
          pid: proc.pid,
          // For diagnostics: what started it, and the session it registers as.
          trigger: why,
          harness_key: harnessKeyOf(proc.host, pid, proc.agent_key),
        },
        [],
      );
      logger.info('agent started', { agent_key: proc.agent_key, host: proc.host, pid: proc.pid, trigger: why });
      if (auto) {
        // A worker that never connects would be waited for without end: it is stopped as a failed start.
        entry.connect = setTimeout(() => {
          if (proc.status === 'exited' || entry.stopping || sessionOf(entry, state.clock.now())) return;
          line(entry, `did not connect to Friday within ${Math.round(connectMs / 1000)} seconds: stopped`);
          entry.child?.kill();
        }, connectMs);
        entry.connect.unref();
      }
      return proc;
    };

    /** Closes the child's input (its adapter stops its hosts and disconnects), then kills it after the grace. */
    const stop = async (agentKey: string): Promise<AgentProcess> => {
      const entry = entries.get(agentKey);
      if (!entry) throw new FridayError('agent_not_found', `no agent ${agentKey} was started from here`);
      if (entry.proc.status === 'exited') return entry.proc;
      entry.stopping = true;
      entry.proc.status = 'stopping';
      entry.child?.stdin?.end();
      entry.kill = setTimeout(() => entry.child?.kill(), grace);
      entry.kill.unref();
      await entry.exited;
      return entry.proc;
    };

    // ------------------------------------------------------------ workers Friday starts by itself

    const label = (host: string) => connectionLabel(host);
    const lastLine = (entry: Entry): string | null => entry.proc.log_tail.at(-1)?.slice(0, 160) ?? null;
    const clockTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const said = (last: string | null) => (last ? ` (it last printed: ${last})` : '');
    const ELSE = 'choose another agent for this type of task in Settings > Models';

    /** The session of a worker started from here, when this process of it is connected now. */
    const sessionOf = (entry: Entry, nowIso: string) => {
      if (entry.proc.status === 'exited') return null;
      const h = state.q.harnessByKey(pid, harnessKeyOf(entry.proc.host, pid, entry.proc.agent_key));
      if (!h || !state.q.isHarnessLive(h.harness_id, nowIso)) return null;
      // The lease its last process left behind is not this process connected: a session that names
      // another process, which is gone. (Friday's adapters name their own process.)
      if (h.host_pid !== null && h.host_pid !== entry.proc.pid && !alive(h.host_pid)) return null;
      if (!entry.connected) {
        entry.connected = true;
        if (entry.connect) clearTimeout(entry.connect);
        // It starts and connects: what failed before is over.
        failures.delete(entry.proc.host);
      }
      return h;
    };

    /**
     * The sessions connected now that Friday pushes work to (spawn mode), each with whether it could
     * take a task at once. A session whose process from here has ended is not one: only its lease
     * is left. Sessions a person prompts in their own window are theirs, and are not counted.
     */
    const seats = (nowIso: string) => {
      const reserved = new Set(
        state.q.tasks(pid, { statuses: ['READY'] }).flatMap((t) => t.reserved_for_agent_key ?? []),
      );
      return state.q.agents(pid).flatMap((agent) => {
        const h = agent.harness_id ? state.q.findHarness(agent.harness_id) : undefined;
        if (!h || agent.shadow || h.attach_mode !== 'spawn' || !state.q.isHarnessLive(h.harness_id, nowIso)) return [];
        const entry = entries.get(agent.agent_key);
        if (entry && h.harness_key === harnessKeyOf(entry.proc.host, pid, agent.agent_key)) {
          if (entry.proc.status === 'exited' ? h.host_pid === entry.proc.pid : !sessionOf(entry, nowIso)) return [];
        }
        const able = typeof h.capabilities?.pilot_task_id !== 'string' && state.enforcementGap(h) === null;
        return [
          {
            agent,
            host: h.vendor as string,
            // A reservation waiting to be taken counts as work in hand, as it does for delegation.
            free: able && agent.status === 'AVAILABLE' && !agent.current_task_id && !reserved.has(agent.agent_key),
          },
        ];
      });
    };

    /** The tasks a worker holds or that are kept for it, sorted: its work in hand. */
    const workOf = (key: string): string[] => {
      const agent = state.q.agentByKey(pid, key);
      const ids = new Set<string>(agent?.current_task_id ? [agent.current_task_id] : []);
      for (const t of state.q.tasks(pid, { statuses: ['READY', ...HELD] })) {
        if (t.status === 'READY' ? t.reserved_for_agent_key === key : agent && t.assigned_agent_id === agent.agent_id) {
          ids.add(t.task_id);
        }
      }
      return [...ids].sort();
    };

    /** What a worker of this key is started from when Friday starts it again: remembered, or as it last ran. */
    const profileOf = (key: string): LaunchRequest | undefined => profiles.get(key) ?? entries.get(key)?.request;

    /**
     * Why Friday does not start a host by itself now, or null when it may. Read at each decision:
     * the setup file and the sign-in are a person's to change at any moment.
     */
    const refusal = (host: string, list: AgentHost[], spendApproved = false): Refusal | null => {
      const name = label(host);
      if (!(host in ON_DEMAND)) {
        return {
          code: 'not_startable',
          text: `${name} isn’t an agent Friday starts by itself. Open it and connect it to this project, or ${ELSE}`,
          short: `${name} isn’t one Friday starts by itself`,
          stage: 'configured',
        };
      }
      if (pcSetupGrants(pcEnv).disabled.includes(host)) {
        return {
          code: 'setup_disabled',
          text: `${name} is turned off in Friday’s setup on this computer. Turn it on again there, or ${ELSE}`,
          short: `${name} is turned off in Friday’s setup on this computer`,
          stage: 'configured',
        };
      }
      if (lookFailed(list)) {
        return {
          code: 'not_checked',
          text: `Friday couldn’t check which agents are on this computer just now. It checks again in a moment, and the task starts by itself when ${name} is found`,
          short: `Friday couldn’t check for ${name} just now`,
          stage: 'detected',
        };
      }
      const found = list.find((h) => h.host === host);
      if (!found?.found) {
        return {
          code: 'not_installed',
          text: `${name} was not found on this computer. Install it and sign in, or ${ELSE}`,
          short: `${name} was not found on this computer`,
          stage: 'detected',
        };
      }
      if (!found.supported) {
        // Its reason is a sentence of its own; the few words keep the shape of a line that goes on.
        const why = andWhy(found.reason);
        return {
          code: 'not_supported',
          text: `Friday can’t start the ${name} on this computer.${why} Update ${name}, or ${ELSE}`,
          short: `the ${name} on this computer can’t be started by Friday${why ? `.${why.replace(/[.\s]+$/, '')}` : ''}`,
          stage: 'configured',
        };
      }
      // How it is signed in, by the rule this computer's setup shows its tools with
      // (`signInStanding`): what setup does not call ready is not started by itself here either.
      const signIn = signInNow(host as Host) ?? found.sign_in;
      const standing = signInStanding(signIn);
      // A detected key grants no spending: a host charged per use is never started by Friday itself,
      // only for a task whose person chose that host knowing it (`spendApproved`).
      if (standing === 'metered' && !spendApproved) {
        return {
          code: 'spend_not_approved',
          text: `${name} is signed in with an API key, which is charged per use, and Friday starts nothing by itself that costs money. Sign in to ${name} with your plan, or ${ELSE}`,
          short: `${name} is signed in with an API key, which is charged per use`,
          stage: 'configured',
        };
      }
      if (standing === 'not_signed_in') {
        return {
          code: 'not_signed_in',
          text: `${name} isn’t signed in on this computer. Sign in to ${name} and the task starts by itself, or ${ELSE}`,
          short: `${name} isn’t signed in on this computer`,
          stage: 'configured',
        };
      }
      // Nothing was read at all (a look that reports no sign-in) is not "unverified": only a
      // reading that could not tell is.
      if (standing === 'unverified' && signIn) {
        return {
          code: 'sign_in_unverified',
          text: `Friday couldn’t confirm that ${name} is signed in on this computer. Open ${name} once and sign in. Friday checks again by itself, and the task starts then. Or ${ELSE}`,
          short: `Friday couldn’t confirm that ${name} is signed in`,
          stage: 'configured',
        };
      }
      const failed = failures.get(host as Host);
      if (failed?.until) {
        if (Date.now() < failed.until) {
          return {
            code: 'start_failed',
            text: `${name} stopped right after Friday started it, ${failed.count} times in a row${said(failed.last)}. Open ${name} yourself once to see that it works and is signed in. Friday retries it at ${clockTime(failed.until)}`,
            short: `${name} stopped each time Friday started it`,
            stage: 'handshake',
            retry: clockTime(failed.until),
          };
        }
        failures.delete(host as Host);
      }
      return null;
    };

    /**
     * Readiness evidence for the hosts Friday can start (ADR-0035 §1): found, allowed and startable
     * counts as installed, configured and connectable, so routing names such a host in a project
     * no agent has ever run in; a host Friday would not start is recorded as that, so routing goes
     * on to the next. Recorded when it changes, and again before it would expire.
     */
    const recordEvidence = (list: AgentHost[]): void => {
      // "Could not look" is not "not installed": nothing is recorded from it.
      if (lookFailed(list)) return;
      for (const host of Object.keys(ON_DEMAND) as Host[]) {
        const found = list.find((h) => h.host === host);
        const no = refusal(host, list);
        const what = `${no?.code ?? 'startable'}|${found?.version ?? ''}`;
        const last = recorded.get(host);
        if (last && last.what === what && Date.now() - last.at < EVIDENCE_AGAIN_MS) continue;
        const order = ['detected', 'configured', 'handshake'] as const;
        const until = no ? order.indexOf(no.stage) : order.length;
        try {
          state.readiness.record(pid, SYSTEM, {
            host,
            version: found?.version ?? null,
            source: 'agent launcher',
            stages: order.slice(0, until + 1).map((stage, i) => ({
              stage,
              status: i < until ? ('passed' as const) : ('failed' as const),
              model: null,
              detail: (i < until
                ? 'found on this computer, and Friday starts it when a task needs it'
                : (no?.short ?? '')
              ).slice(0, 300),
            })),
          });
          recorded.set(host, { what, at: Date.now() });
        } catch (e) {
          logger.warn('recording what Friday found of a host failed', { host, message: (e as Error).message });
        }
      }
    };

    /** The hosts as last detected; looked for again when the one asked about is missing and the look is old. */
    const hostsFor = async (host: string | null): Promise<AgentHost[]> => {
      const list = await detect(false);
      // There, and not with a sign-in the last look could not tell (a tool signed in since is seen).
      const there = (l: AgentHost[]) =>
        host ? l.some((h) => h.host === host && h.found && h.supported && h.sign_in !== 'unknown') : false;
      return !there(list) && lookIsOld() ? detect(true) : list;
    };

    /** Whether the installed tools may be looked for again now: the last list is old, or the look that failed is. */
    const lookIsOld = (): boolean =>
      hosts
        ? Date.now() - Date.parse(hosts.at) > REDETECT_MS
        : !failedLook || Date.now() - failedLook.at >= lookAgainMs;

    const hostFailed = (host: Host, last: string | null): void => {
      const f = failures.get(host) ?? { count: 0, notBefore: 0, until: 0, last: null };
      f.count += 1;
      f.last = last;
      if (f.count >= delays.length) f.until = Date.now() + coolDown;
      else f.notBefore = Date.now() + (delays[f.count - 1] ?? 0);
      failures.set(host, f);
    };

    /** Looks the waiting tasks over again after a pause (a start that is due). */
    const later = (ms: number): void => {
      const t = setTimeout(() => {
        timers.delete(t);
        void sweep();
      }, ms + 20);
      t.unref();
      timers.add(t);
    };

    /**
     * A worker ended by itself. With work in hand it is started again after a pause, at most as
     * often as there are pauses; then Friday stops and says so on its tasks (the state gives the
     * work to another worker, or asks, once the session's time to come back is over).
     */
    const afterExit = (entry: Entry): AfterExit => {
      const { host, agent_key: key } = entry.proc;
      const last = lastLine(entry);
      // Whether this process of it ever reached Friday: the session it registered carries its id.
      // One that did shows the host starts; one that did not is a start that came to nothing.
      const session = state.q.harnessByKey(pid, harnessKeyOf(host, pid, key));
      const connected = entry.connected || (session?.host_pid != null && session.host_pid === entry.proc.pid);
      if (connected) failures.delete(host);
      else hostFailed(host, last);
      // Whether Friday would start this host by itself now, by the rules every such start goes
      // through: a restart that those rules refuse is not promised.
      const no = hosts && host in ON_DEMAND ? refusal(host, hosts.list) : null;
      const work = workOf(key);
      if (!work.length) {
        revivals.delete(key);
        if (connected) return { restarting: false, gave_up: null };
        // A start that came to nothing: whoever waits for a worker is looked at again when the pause is over.
        later(Math.max(0, (failures.get(host)?.notBefore ?? 0) - Date.now()));
        // One a person started is theirs to start again. One Friday started for a task is tried
        // again by Friday, until the host is set aside: then its own words say why and what to do.
        if (!entry.byFriday) return { restarting: false, gave_up: null };
        return no ? { restarting: false, gave_up: no.text } : { restarting: true, gave_up: null };
      }
      // Not one Friday starts by itself (an editor's agent its person started): theirs to start again.
      if (!(host in ON_DEMAND)) return { restarting: false, gave_up: null };
      if (no) {
        const text = `${key} held a task when it stopped, and Friday doesn’t start it again by itself. ${no.text}`;
        for (const id of work) board.note(id, { code: 'worker_blocked', text });
        return { restarting: false, gave_up: text };
      }
      const sig = work.join(',');
      const before = revivals.get(key);
      const rec = before && before.work === sig ? before : { work: sig, exits: 0, notBefore: 0, last: null };
      rec.exits += 1;
      rec.last = last;
      revivals.set(key, rec);
      if (rec.exits > delays.length) {
        const text = gaveUp(key, host, rec);
        for (const id of work) board.note(id, { code: 'worker_blocked', text });
        logger.warn('an agent keeps ending with work in hand; not started again', { agent_key: key, exits: rec.exits });
        // The host is left alone for a while, as after starts that came to nothing: the next task
        // would start this worker, or another of the host, which takes up the same work and ends
        // the same way, once at every look and without end.
        failures.set(host, { count: rec.exits, notBefore: 0, until: Date.now() + coolDown, last });
        return { restarting: false, gave_up: text };
      }
      const wait = delays[rec.exits - 1] ?? 0;
      rec.notBefore = Date.now() + wait;
      for (const id of work) board.note(id, { code: 'worker_starting', text: `Friday is starting ${key} again` });
      later(wait);
      return { restarting: true, gave_up: null };
    };

    /**
     * A worker that ended with work it still holds and is not to be started for anything else: its
     * next start is not due yet (`soon`), or it ended too often with that work (`spent`). It keeps
     * its seat: started for another task it would take up the held work first and end again.
     */
    const heldBack = (key: string): 'soon' | 'spent' | null => {
      const rec = revivals.get(key);
      if (!rec) return null;
      const sig = workOf(key).join(',');
      if (!sig || rec.work !== sig) return null;
      if (rec.exits > delays.length) return 'spent';
      return Date.now() < rec.notBefore ? 'soon' : null;
    };

    const gaveUp = (key: string, host: string, rec: { exits: number; last: string | null }): string =>
      `${key} stopped ${rec.exits} times in a row with this task in hand${said(rec.last)}, so Friday no longer starts it again. Friday assigns the task to another agent when it can, or asks you. Open ${label(host)} yourself once to see that it works and is signed in`;

    /** A remembered agent of the host that does not run, else a new one named as the Start dialog would. */
    const pickProfile = (host: Host, busy: ReadonlySet<string>): LaunchRequest => {
      const known = profiles.list();
      const idle = known.filter((p) => p.host === host && !busy.has(p.agent_key) && !stopped.has(p.agent_key));
      const again = idle.find((p) => p.role === 'developer') ?? idle[0];
      if (again) return { host, agent_key: again.agent_key, role: again.role, options: again.options };
      const taken = new Set([
        ...known.map((p) => p.agent_key),
        ...entries.keys(),
        ...state.q.agents(pid).map((a) => a.agent_key),
      ]);
      const prefix = ON_DEMAND[host]?.prefix ?? host;
      for (let n = 1; ; n += 1) {
        if (!taken.has(`${prefix}-${n}`)) {
          return { host, agent_key: `${prefix}-${n}`, role: 'developer', options: validateOptions(host, {}) };
        }
      }
    };

    /** Remembered like an agent a person started, but not to start with Friday: it starts when a task needs it. */
    const remember = (req: LaunchRequest): void => {
      if (profiles.get(req.agent_key)) return;
      try {
        profiles.save({ ...req, autostart: false, updated_at: new Date().toISOString() });
      } catch (e) {
        logger.warn('an agent Friday started could not be remembered', {
          agent_key: req.agent_key,
          message: (e as Error).message,
        });
      }
    };

    const ensureNow = async (input: EnsureWorkerInput): Promise<EnsureWorkerResult> => {
      const { taskId } = input;
      /** Nothing to start: someone takes it, or it waits its turn. */
      const idle = (agentKey: string | null = null, note: WorkerNote | null = null): EnsureWorkerResult => {
        board.note(taskId, note);
        return { started: false, agent_key: agentKey, blocked: null };
      };
      /** One is needed and Friday does not start it; `shown` false where the board says it already. */
      const blocked = (code: string, text: string, shown = true): EnsureWorkerResult => {
        board.note(taskId, shown ? { code: 'worker_blocked', text } : null);
        return { started: false, agent_key: null, blocked: { code, text } };
      };
      const again = (key: string): WorkerNote => ({ code: 'worker_starting', text: `Friday is starting ${key} again` });

      if (closing) return blocked('stopping', 'Friday is stopping', false);
      if (!ctx.port()) return blocked('not_ready', 'Friday is still starting', false);
      const task = state.q.findTask(pid, taskId);
      if (!task) return blocked('task_not_found', `there is no task ${taskId} in this project`, false);
      if (state.q.control(pid).paused) {
        return blocked('paused', 'Friday is paused. Nothing new starts until you resume it.', false);
      }
      const asked = state.q
        .escalations(pid, 'pending')
        .some((e) => (e.kind === 'recovery_needed' || e.kind === 'routing_violated') && e.task_id === taskId);
      if (asked) return blocked('question', 'it needs your answer under “Needs input”', false);
      const held = HELD.includes(task.status);
      if (task.status !== 'READY' && !held) return idle();
      // A task that cannot start for want of a folder of its own is not helped by a worker.
      const folder = task.status === 'READY' ? state.worktreeBlock(task) : null;
      if (folder) return blocked('worktree', folder, false);

      // The worker it is with, or kept for: when that one is gone and is Friday's to start, it comes back.
      const ownerKey =
        task.status === 'READY'
          ? task.reserved_for_agent_key
          : ((task.assigned_agent_id && state.q.findAgent(task.assigned_agent_id)?.agent_key) ?? null);
      // A task that stopped at its tool's quota and moves to another one (a host is named for a
      // task that is not free yet): the worker wanted is one of that host, not the one it was with.
      const moving = held && Boolean(input.harness);
      if (ownerKey && !moving) {
        const nowIso = state.clock.now();
        const owner = state.q.agentByKey(pid, ownerKey);
        const mine = entries.get(ownerKey);
        const session = owner?.harness_id ? state.q.findHarness(owner.harness_id) : undefined;
        const live = Boolean(session && state.q.isHarnessLive(session.harness_id, nowIso));
        // Connected, unless all that is left is the lease of a process from here that has ended.
        const left = mine?.proc.status === 'exited' && session?.host_pid != null && session.host_pid === mine.proc.pid;
        if (live && !left) return idle(ownerKey);
        if (held || !input.harness) {
          if (mine && mine.proc.status !== 'exited') return idle(ownerKey, again(ownerKey));
          const profile = profileOf(ownerKey);
          // Not one Friday starts (an editor its person opens), or one a person stopped: the board says it is away.
          if (!profile || !(profile.host in ON_DEMAND) || stopped.has(ownerKey)) return idle();
          const sig = workOf(ownerKey).join(',');
          const before = revivals.get(ownerKey);
          const rec = before && before.work === sig ? before : { work: sig, exits: 0, notBefore: 0, last: null };
          revivals.set(ownerKey, rec);
          if (rec.exits > delays.length) return blocked('restart_limit', gaveUp(ownerKey, profile.host, rec));
          if (Date.now() < rec.notBefore) return idle(ownerKey, again(ownerKey));
          const list = await hostsFor(profile.host);
          recordEvidence(list);
          const no = refusal(profile.host, list);
          if (no) return blocked(no.code, no.text);
          try {
            await start(profile, `again for ${taskId}`);
          } catch (e) {
            // Its last session still holds the key (a lease not yet run out): tried at the next look.
            if (isFridayError(e, 'invalid_state_transition')) return idle(ownerKey, again(ownerKey));
            return blocked('start_failed', `Friday couldn’t start ${ownerKey} again.${andWhy((e as Error).message)}`);
          }
          board.note(taskId, again(ownerKey));
          return { started: true, agent_key: ownerKey, blocked: null };
        }
      } else if (held && !moving) {
        return idle();
      }

      // The host: the one already decided (a quota reservation), else the one routing would pick.
      let host = input.harness ?? null;
      let list: AgentHost[];
      if (host) {
        list = await hostsFor(host);
        recordEvidence(list);
      } else {
        // A worker that is free now takes it at the coordinator's next pass.
        const open = seats(state.clock.now()).find(
          (s) => s.free && !ctx.routing.fitFor(task, s.agent.agent_id)?.blocked,
        );
        if (open) return idle(open.agent.agent_key);
        list = await detect(false);
        recordEvidence(list);
        // Routing's first choice; and when that is a tool Friday would not start, its choice among
        // the ones it would. Readiness alone does not tell: a session its person opened keeps a
        // tool "connected" that Friday may not start (signed in with a key, set aside, an editor),
        // and the pick stayed on it though the next tool could have been started.
        const pick = () => {
          try {
            const first = ctx.routing.explain(taskId).selected_harness;
            if (!first || !refusal(first, list)) return first;
            const next = ctx.routing.explain(taskId, {
              without: (h) => refusal(h, list)?.code ?? null,
            }).selected_harness;
            return next ?? first;
          } catch {
            return null;
          }
        };
        host = pick();
        if (!host && lookIsOld()) {
          // A tool installed or signed in since the last look is found now.
          list = await detect(true);
          recordEvidence(list);
          host = pick();
        }
        if (!host) {
          const each = (Object.keys(ON_DEMAND) as Host[]).map((h) => ({ name: label(h), no: refusal(h, list) }));
          const none = each.every((e) => e.no);
          return blocked(
            'no_route',
            none
              ? // Tools that share a reason are named together, and every sentence ends (`noToolWords`).
                noToolWords(
                  each.flatMap((e) =>
                    e.no
                      ? [
                          {
                            name: e.name,
                            code: e.no.code,
                            short: e.no.short,
                            ...(e.no.retry ? { retry: e.no.retry } : {}),
                          },
                        ]
                      : [],
                  ),
                )
              : `none of the agents Friday can start here is set to run this type of task. Choose one for it in Settings > Models`,
          );
        }
      }
      const no = refusal(host, list, input.spendApproved === true && Boolean(input.harness));
      if (no) return blocked(no.code, no.text);
      const kind = host as Host;
      const name = label(kind);
      const starting: WorkerNote = { code: 'worker_starting', text: `Friday is starting ${name} for it` };

      // One worker of a host; a second only while this task would wait behind a busy one; never more.
      const nowIso = state.clock.now();
      const there = seats(nowIso).filter((s) => s.host === kind);
      const free = there.find((s) => s.free);
      if (free) return idle(free.agent.agent_key);
      const mine = [...entries.values()].filter((e) => e.proc.host === kind && e.proc.status !== 'exited');
      // One on its way takes it, unless it comes for other work (a task kept for it, or the work it
      // held when it ended): this task would wait behind that, so that one counts as busy below.
      const coming = mine.find(
        (e) => !e.connected && !sessionOf(e, nowIso) && workOf(e.proc.agent_key).every((id) => id === taskId),
      );
      if (coming) return idle(coming.proc.agent_key, starting);
      // Its last start came to nothing a moment ago: the next one is due after the pause.
      if (Date.now() < (failures.get(kind)?.notBefore ?? 0)) return idle(null, starting);
      // A worker of it that ended with work it still holds keeps its seat (`heldBack`).
      const ofKind = new Set([
        ...profiles.list().flatMap((p) => (p.host === kind ? [p.agent_key] : [])),
        ...[...entries.values()].flatMap((e) => (e.proc.host === kind ? [e.proc.agent_key] : [])),
      ]);
      const back = [...ofKind].filter((key) => heldBack(key));
      const busy = new Set([...there.map((s) => s.agent.agent_key), ...mine.map((e) => e.proc.agent_key), ...back]);
      if (busy.size >= (ON_DEMAND[kind]?.most ?? 1)) {
        // Every worker of it has work: this task is next for one of them.
        if (there.length || mine.length) return idle();
        const soon = back.find((key) => heldBack(key) === 'soon');
        if (soon) return idle(soon, again(soon));
        return blocked(
          'restart_limit',
          `${back.join(' and ')} stopped repeatedly with the work ${back.length > 1 ? 'they hold' : 'it holds'}, so Friday starts no ${name} for this task yet. It starts when that work has gone to another agent, or ${ELSE}`,
        );
      }
      const running = [...entries.values()].filter((e) => e.proc.status !== 'exited').length;
      if (running >= max) {
        return blocked(
          'worker_limit',
          `Friday already runs ${max} agents in this project, the most at once. This task starts when one of them is free`,
          false,
        );
      }
      const req = pickProfile(kind, busy);
      try {
        await start(req, `on demand for ${taskId}`);
      } catch (e) {
        // Kept without its full stop: it is said in brackets, inside a sentence that goes on.
        hostFailed(kind, (e as Error).message.replace(/\.$/, '').slice(0, 160));
        recordEvidence(list);
        return blocked(
          'start_failed',
          `Friday couldn’t start ${name}.${andWhy((e as Error).message)} Open ${name} yourself once to see that it works, or ${ELSE}`,
        );
      }
      remember(req);
      board.note(taskId, starting);
      return { started: true, agent_key: req.agent_key, blocked: null };
    };

    /**
     * The coordinator found nobody for a task, and a worker would change that: not when the task
     * waits for another task's files in the project folder, which no worker ends.
     */
    type Decided = { agent_key?: string | null; reason?: string | null } | undefined;
    const waitsForFiles = (last: Decided): boolean =>
      Boolean(last) && !last?.agent_key && /^waits: its write scope overlaps/i.test(String(last?.reason ?? ''));
    const nobodyFor = (last: Decided): boolean => Boolean(last) && !last?.agent_key && !waitsForFiles(last);

    /**
     * Makes sure the worker a task needs is there: starts one, or says why not and what to do.
     * One at a time, and one answer for the same question asked twice at once: two triggers for a
     * need start one worker, since the second sees what the first did.
     */
    const asking = new Map<string, Promise<EnsureWorkerResult>>();
    let queue = Promise.resolve();
    const ensureWorker = (input: EnsureWorkerInput): Promise<EnsureWorkerResult> => {
      const key = `${input.taskId}\n${input.harness ?? ''}\n${input.spendApproved ? 'paid' : ''}`;
      const same = asking.get(key);
      if (same) return same;
      const answer = queue
        .then(() => ensureNow(input))
        .catch((e): EnsureWorkerResult => {
          logger.warn('deciding on a worker for a task failed', {
            task_id: input.taskId,
            message: (e as Error).message,
          });
          const text = `Friday couldn’t start an agent (${(e as Error).message})`;
          return { started: false, agent_key: null, blocked: { code: 'start_failed', text } };
        });
      queue = answer.then(
        () => undefined,
        () => undefined,
      );
      asking.set(key, answer);
      void answer.then(
        () => asking.delete(key),
        () => asking.delete(key),
      );
      return answer;
    };

    /**
     * Looks over what waits for a worker (the event that says "nobody could take it" comes once per
     * task, so a start that failed would never be tried again without this): ready tasks the
     * coordinator found nobody for, and work whose worker is one of Friday's and is gone.
     */
    let sweeping: Promise<void> | null = null;
    const sweep = (): Promise<void> => {
      if (sweeping) return sweeping;
      sweeping = sweepNow()
        .catch((e) => logger.warn('looking for tasks that need a worker failed', { message: (e as Error).message }))
        .finally(() => {
          sweeping = null;
        });
      return sweeping;
    };
    const sweepNow = async (): Promise<void> => {
      if (closing || !ctx.port()) return;
      recordEvidence(await detect(false));
      if (closing || state.q.control(pid).paused) return;
      const active = new Set(state.q.goals(pid, { statuses: ['ACTIVE'] }).map((g) => g.goal_id));
      const known = new Map<string, LaunchRequest>(profiles.list().map((p) => [p.agent_key, p]));
      const ours = (key: string) => ((known.get(key) ?? entries.get(key)?.request)?.host ?? '') in ON_DEMAND;
      const todo: string[] = [];
      const waiting = state.q.tasks(pid, { statuses: ['READY', ...HELD] });
      // Tasks the coordinator could give to none of the agents it knows because each one's route
      // bars it (a tool turned off, signed in with a key, set aside): it records no "nobody" for
      // those, only the question, and a tool Friday can start may still take them.
      const barred = new Set(
        state.q
          .escalations(pid, 'pending')
          .flatMap((e) => (e.kind === 'routing_blocked' && e.task_id ? [e.task_id] : [])),
      );
      // Work left from before workers were started by themselves here gets none unasked (the
      // board says so, and what its person can do).
      const add = (t: TaskView): void => {
        if (!fromBefore(t)) todo.push(t.task_id);
      };
      for (const t of waiting) {
        if (t.status !== 'READY') {
          const key = t.assigned_agent_id ? state.q.findAgent(t.assigned_agent_id)?.agent_key : null;
          if (key && ours(key)) add(t);
        } else if (t.reserved_for_agent_key) {
          if (ours(t.reserved_for_agent_key)) add(t);
        } else if (t.goal_id ? active.has(t.goal_id) : state.q.runs(t.task_id).length > 0) {
          // What the coordinator delegates, once it has found nobody for it.
          const last = state.q.assignments(t.task_id).at(-1);
          if (nobodyFor(last) || (barred.has(t.task_id) && !waitsForFiles(last))) add(t);
        }
      }
      for (const id of todo.slice(0, 50)) {
        if (closing) return;
        await ensureWorker({ taskId: id });
      }
      // A note is about a task that waits; one that moved on has none.
      const still = new Set(waiting.map((t) => t.task_id));
      for (const id of board.noted()) if (!still.has(id)) board.note(id, null);
    };

    const parseLaunch = async (c: Ctx): Promise<LaunchRequest & { autostart: boolean }> => {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        throw new FridayError('invalid_request', 'the request body must be JSON');
      }
      const host = body.host as Host;
      if (!HOSTS.includes(host)) throw new FridayError('invalid_request', `host is one of ${HOSTS.join(', ')}`);
      if (typeof body.agent_key !== 'string' || !AGENT_KEY.test(body.agent_key)) {
        throw new FridayError('invalid_request', 'agent_key: lower-case letters, digits and dashes, at most 64');
      }
      const role = body.role ?? 'developer';
      if (typeof role !== 'string' || !ROLE.test(role)) throw new FridayError('invalid_request', 'role is not valid');
      if ('model' in body) {
        throw new FridayError('invalid_request', 'models come from routing; pin one for a role or task instead');
      }
      return {
        host,
        agent_key: body.agent_key,
        role,
        options: validateOptions(host, body.options),
        autostart: body.autostart !== false,
      };
    };

    app.get(`${P}/agent-hosts`, async (c) => {
      requireOperator(c as unknown as Ctx);
      const list = await detect(c.req.query('refresh') === 'true');
      // Which hosts are installed is kept from the last check (it starts each one, which is slow);
      // how each is signed in is read again every time, since it is cheap and it decides whether
      // the Start dialog proposes a spending limit.
      const fresh = list.map((h) => {
        const signIn = signInNow(h.host) as AgentHost['sign_in'];
        return signIn ? { ...h, sign_in: signIn } : h;
      });
      return c.json({ hosts: fresh, checked_at: hosts?.at ?? null });
    });
    app.get(`${P}/agent-processes`, (c) => {
      requireOperator(c as unknown as Ctx);
      return c.json(view());
    });
    app.post(`${P}/agent-processes`, async (c) => {
      requireOperator(c as unknown as Ctx);
      if (closing) throw new FridayError('daemon_shutting_down', 'the daemon is stopping');
      const req = await parseLaunch(c as unknown as Ctx);
      const proc = await start(req);
      profiles.save({
        agent_key: req.agent_key,
        host: req.host,
        role: req.role,
        options: req.options,
        autostart: req.autostart,
        updated_at: new Date().toISOString(),
      });
      return c.json({ process: proc }, 201);
    });
    app.post(`${P}/agent-processes/:key/stop`, async (c) => {
      requireOperator(c as unknown as Ctx);
      return c.json({ process: await stop(c.req.param('key')) });
    });
    app.post(`${P}/agent-processes/:key/start`, async (c) => {
      requireOperator(c as unknown as Ctx);
      const profile = profiles.get(c.req.param('key'));
      if (!profile) throw new FridayError('agent_not_found', `no remembered agent ${c.req.param('key')}`);
      const proc = await start(profile);
      return c.json({ process: proc }, 201);
    });
    // A remembered agent's role, options and whether it starts with Friday, changed in place
    // (2026-11-17): before, raising a cap or changing a role meant forgetting the agent and
    // starting a new one. What runs now keeps what it started with; the next start uses the new.
    app.post(`${P}/agent-processes/:key/update`, async (c) => {
      requireOperator(c as unknown as Ctx);
      const key = c.req.param('key');
      const profile = profiles.get(key);
      if (!profile) throw new FridayError('agent_not_found', `no remembered agent ${key}`);
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        throw new FridayError('invalid_request', 'the request body must be JSON');
      }
      if ('host' in body && body.host !== profile.host) {
        throw new FridayError('invalid_request', 'an agent keeps its host; start a new agent for another one');
      }
      if ('agent_key' in body && body.agent_key !== key) {
        throw new FridayError('invalid_request', 'an agent keeps its key; start a new agent for another one');
      }
      const role = body.role ?? profile.role;
      if (typeof role !== 'string' || !ROLE.test(role)) throw new FridayError('invalid_request', 'role is not valid');
      const next: AgentProfile = {
        ...profile,
        role,
        options: 'options' in body ? validateOptions(profile.host, body.options) : profile.options,
        autostart: typeof body.autostart === 'boolean' ? body.autostart : profile.autostart,
        updated_at: new Date().toISOString(),
      };
      profiles.save(next);
      const entry = entries.get(key);
      const running = Boolean(entry && entry.proc.status !== 'exited');
      // The one option a running agent takes at once: its spending limit, from its next attempt.
      if (entry && running && profile.host === 'claude-code') {
        entry.proc.options = {
          ...entry.proc.options,
          max_budget_usd: effectiveCap(next.options, signInNow(profile.host)),
        };
      }
      return c.json({ profile: next, running });
    });
    app.post(`${P}/agent-processes/:key/forget`, async (c) => {
      requireOperator(c as unknown as Ctx);
      const key = c.req.param('key');
      if (entries.has(key)) await stop(key);
      entries.delete(key);
      profiles.forget(key);
      return c.json({ ok: true });
    });

    // "Nobody could take it" from the coordinator: Friday starts the worker the task needs.
    const unsubscribe = auto
      ? state.transport.subscribe({ project_id: pid, types: ['assignment.decided'] }, (e) => {
          const a = (e.payload as { assignment?: Parameters<typeof nobodyFor>[0] & { task_id?: string } }).assignment;
          const taskId = a?.task_id;
          if (!taskId || !nobodyFor(a)) return;
          const task = state.q.findTask(pid, taskId);
          // Not for work left from before workers were started by themselves here (the sweep says why).
          if (!task || fromBefore(task)) return;
          // Off the command that recorded it.
          setImmediate(() => void ensureWorker({ taskId }).catch(() => undefined));
        })
      : () => undefined;
    const unregister = auto ? board.register(ensureWorker) : () => undefined;
    // The daemon asks here which tasks are left from before: routing gives those to no worker
    // Friday pushes work to, and the board says why.
    const unhold = auto ? board.holdBack(fromBefore) : () => undefined;
    let sweeper: NodeJS.Timeout | undefined;

    // Remembered agents marked to start with Friday, once the daemon listens (their runs resume
    // within the reconnect window).
    const autostart = setInterval(() => {
      if (!ctx.port()) return;
      clearInterval(autostart);
      if (auto) {
        // What Friday can start is recorded for routing at once, and what already waits is looked at.
        void sweep();
        sweeper = setInterval(() => void sweep(), opts.sweepMs ?? 5000);
        sweeper.unref();
      }
      const off = pcSetupGrants(pcEnv).disabled;
      for (const p of profiles.list().filter((x) => x.autostart)) {
        // A connection the person turned off on this computer is not started, remembered or not.
        const turnedOff = off.includes(p.host);
        const begin = turnedOff
          ? Promise.reject(
              new Error(
                `${label(p.host)} is turned off in Friday’s setup on this computer. Turn it on there and it starts with Friday again.`,
              ),
            )
          : start(p, 'remembered, with Friday');
        begin.catch((e) => {
          const message = (e as Error).message;
          logger.warn('starting a remembered agent failed', { agent_key: p.agent_key, message });
          // Said to the person too (2026-11-17): it was a line in the log, and the agent was simply
          // not there.
          try {
            state.recordObservation(
              pid,
              SYSTEM,
              'agent.autostart_failed',
              {
                agent_key: p.agent_key,
                host: p.host,
                message: message.slice(0, 500),
                // Why, for the words that follow: a tool that is turned off is not started from Agents.
                code: turnedOff ? 'setup_disabled' : 'start_failed',
              },
              [],
            );
          } catch (err) {
            logger.warn('recording a failed start failed', { message: (err as Error).message });
          }
        });
      }
    }, 200);
    autostart.unref();

    return {
      /** Every child stops the graceful way, while the daemon still answers their disconnect. */
      close: async () => {
        closing = true;
        clearInterval(autostart);
        if (sweeper) clearInterval(sweeper);
        for (const t of timers) clearTimeout(t);
        timers.clear();
        unsubscribe();
        unregister();
        unhold();
        // A start that was being decided is over before the children are told to stop.
        await queue;
        await Promise.allSettled([...entries.keys()].map((k) => stop(k)));
      },
      /** Makes sure the worker a task needs is there (also reached as `ctx.workers.ensureWorker`). */
      ensureWorker,
    };
  };
}
