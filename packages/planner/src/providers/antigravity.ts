import { type ChildProcess, execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { repairPrompt } from '../prompts.js';
import { type Effort, structuredOutputSchema, wrapProjectContext } from './anthropic.js';
import {
  ModelError,
  type ModelRequest,
  type ModelResponse,
  type ModelUsage,
  type PlannerModel,
  ZERO_USAGE,
} from './types.js';

/**
 * The Master Brain through the installed Antigravity CLI (2026-12-03), for a person who has
 * Antigravity and no Claude.
 *
 * Google's Antigravity terms (§6) allow another harness to call the unmodified Antigravity "as a
 * tool or subagent" and to run its CLI headless, and forbid "repurposing the Antigravity harness
 * to act as a raw model proxy for an external agent loop or inference backend". So Antigravity
 * plans the way it works: as an agent with its own tools, in a read-only copy of the project, in
 * its own plan mode. It gets Friday's map of the project (the context every planner gets) and the
 * request, reads the files that matter itself, and answers with the plan in Friday's format
 * (`--json-schema`). It is never asked the one-line role question: that is a bare model use,
 * refused here so Friday does what it does without a planner.
 *
 * Read-only is held by Friday's hook launcher in the copy, deciding alone
 * (`FRIDAY_READ_ONLY_SESSION`): reads and searches inside the copy pass, secrets do not, anything
 * else is refused. On CLI 1.5.15 a hook that crashed or timed out blocks the call, and the
 * launcher leaves a mark for every call it judged: a session whose first tool step left none is
 * stopped. The project's own Antigravity hooks, servers and plugins are taken out of the copy.
 *
 * Antigravity signs in itself; Friday neither reads nor passes its sign-in. It reports tokens and
 * no price, and Friday guesses none: the planner is held to a number of plans a day.
 */
export interface AntigravityPlannerOptions {
  /** The `agy` executable. */
  command: string;
  /** Arguments before Friday's own (a scripted host in tests). */
  args?: readonly string[];
  /** Antigravity's environment: the user's own, none of Friday's tokens (`antigravityEnvironment`). */
  env?: NodeJS.ProcessEnv;
  /** Friday's built hook launcher, which judges the session's calls. */
  hookLauncher: string;
  /**
   * A fresh read-only copy of the project for one request: the last saved version, as agents get
   * it. Released (deleted) after the request.
   */
  workspace: (purpose: ModelRequest['purpose']) => Promise<{ dir: string; release: () => Promise<void> }>;
  /** Reasoning effort; Antigravity's own default otherwise. */
  effort?: () => Effort | undefined;
  /** A plan takes 1 to 3 minutes: default 5 minutes (the owner's choice, 2026-12-03). */
  timeoutMs?: number;
  /** Injected in tests. */
  spawn?: typeof nodeSpawn;
  /** Folder for each request's own files (the schema, the hook marks); default: the copy's parent. */
  workDir?: string;
}

/** `model: auto`: no model is named, and Antigravity uses its own choice. */
export const ANTIGRAVITY_DEFAULT_MODEL = 'auto';
/** What Friday records as the model when Antigravity chose it and did not say which. */
export const ANTIGRAVITY_UNNAMED_MODEL = 'antigravity-default';
export const ANTIGRAVITY_PLAN_TIMEOUT_MS = 5 * 60 * 1000;
/** Friday's plugin in the copy: its hooks only. */
export const PLAN_PLUGIN_DIR = '.agents/plugins/friday-plan';

/** What Friday tells Antigravity about how to work, after its own rules and before the map. */
export const ANTIGRAVITY_PLANNING_BRIEF = [
  'You are planning, in a read-only copy of the project. Friday gives you its map of the project below: use it to go straight to the files that matter.',
  '- Open and read the code you need with your own tools (read files, search, list folders) before you answer: the plan must fit the code as it is.',
  '- Change nothing, run no command, use no browser and no web search: Friday refuses those here.',
  '- Answer in the structured format you were given, and nothing else.',
].join('\n');

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/** Antigravity's usage (CLI 1.5.15): input leaves the cache reads out; thinking is output. */
export function usageFromAntigravity(u: unknown): ModelUsage {
  const o = isObject(u) ? u : {};
  return {
    input_tokens: num(o.input_tokens),
    output_tokens: num(o.output_tokens) + num(o.thinking_tokens),
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: num(o.cache_read_tokens),
  };
}

/** What Antigravity said when it could not serve the request, classified as the API's errors are. */
export function classifyAntigravityFailure(text: string): ModelError {
  const said = text.trim().slice(-500) || 'no reason given';
  const lower = said.toLowerCase();
  if (/authentication required|not (?:logged|signed) in|sign in|unauthori[sz]ed|\b401\b|\b403\b/.test(lower)) {
    return new ModelError('auth', `Antigravity is not signed in on this computer: ${said}`, false, undefined, {
      billed: 'no',
    });
  }
  if (/quota|rate limit|too many requests|\b429\b|resource[ _]exhausted|usage limit|limit reached/.test(lower)) {
    return new ModelError('rate_limited', `Antigravity has reached a limit of your plan: ${said}`, true, 429, {
      billed: 'no',
    });
  }
  if (/no capacity|overloaded|at capacity|\b503\b|\b529\b/.test(lower)) {
    return new ModelError('overloaded', `Google has no capacity for Antigravity right now: ${said}`, true, 503, {
      billed: 'no',
    });
  }
  if (/invalid model selection|unknown model|model .{0,60}not (?:available|found|supported)/.test(lower)) {
    return new ModelError('bad_request', `Antigravity does not offer this model: ${said}`, false, 400, {
      billed: 'no',
    });
  }
  return new ModelError('unavailable', `Antigravity could not answer: ${said}`, false, undefined, {
    billed: 'unknown',
  });
}

/** A small model may wrap its JSON in a code fence; the object inside is what counts. */
function unfence(text: string): string {
  const m = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(text);
  return m?.[1] ?? text;
}

/** The copy holds none of the project's own Antigravity hooks, servers or plugins: only Friday's guard. */
export function prepareCopy(dir: string, hookLauncher: string): void {
  if (/["\r\n]/.test(hookLauncher)) throw new ModelError('unavailable', `Friday's hook launcher path cannot be quoted`);
  for (const rel of ['hooks.json', 'mcp_config.json', 'plugins']) {
    rmSync(path.join(dir, '.agents', rel), { recursive: true, force: true });
  }
  const plugin = path.join(dir, ...PLAN_PLUGIN_DIR.split('/'));
  mkdirSync(plugin, { recursive: true });
  writeFileSync(path.join(plugin, 'plugin.json'), `${JSON.stringify({ name: 'friday-plan' })}\n`);
  const hook = { type: 'command', command: `node "${hookLauncher}" antigravity PreToolUse`, timeout: 5 };
  writeFileSync(
    path.join(plugin, 'hooks.json'),
    `${JSON.stringify({ 'friday-plan': { PreToolUse: [{ matcher: '*', hooks: [hook] }] } }, null, 2)}\n`,
  );
}

interface RunResult {
  status: string | null;
  structured: unknown;
  response: string;
  error: string | null;
  denied: string[];
  usage: ModelUsage | null;
  model: string | null;
  conversation: string | null;
  unguarded: string | null;
  stderr: string;
  exitCode: number | null;
}

export class AntigravityPlannerModel implements PlannerModel {
  readonly provider = 'antigravity';
  readonly remote = true;
  /** Antigravity reports no price: the planner is held to plans a day, not dollars (`runPlanner`). */
  readonly unpriced = true;
  readonly #opts: AntigravityPlannerOptions;

  constructor(opts: AntigravityPlannerOptions) {
    if (!opts.command.trim()) throw new ModelError('unavailable', 'no Antigravity CLI to plan with');
    this.#opts = opts;
  }

  /** The command line of one request; the request itself goes to standard input. */
  args(req: ModelRequest, schemaFile: string): string[] {
    const effort = this.#opts.effort?.();
    return [
      ...(this.#opts.args ?? []),
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--disable-slash-commands',
      // Antigravity's own planning mode: it analyses and outlines before anything else.
      '--mode',
      'plan',
      '--json-schema',
      schemaFile,
      ...(req.model && req.model !== ANTIGRAVITY_DEFAULT_MODEL ? ['--model', req.model] : []),
      ...(effort ? ['--effort', effort] : []),
    ];
  }

  /** What Antigravity reads: Friday's rules, how to work here, the map, the request. */
  input(req: ModelRequest): string {
    const parts = [
      req.system,
      req.instructions,
      ANTIGRAVITY_PLANNING_BRIEF,
      wrapProjectContext(req.context),
      ...(req.status ? [wrapProjectContext(req.status)] : []),
      req.prompt,
    ];
    if (req.repair) parts.push(`Your previous answer was:\n${req.repair.previous}`, repairPrompt(req.repair.errors));
    return parts.join('\n\n');
  }

  async #run(req: ModelRequest, signal?: AbortSignal): Promise<RunResult> {
    const timeoutMs = this.#opts.timeoutMs ?? ANTIGRAVITY_PLAN_TIMEOUT_MS;
    const copy = await this.#opts.workspace(req.purpose);
    const own = path.join(this.#opts.workDir ?? path.dirname(copy.dir), `${path.basename(copy.dir)}-friday`);
    const result: RunResult = {
      status: null,
      structured: undefined,
      response: '',
      error: null,
      denied: [],
      usage: null,
      model: null,
      conversation: null,
      unguarded: null,
      stderr: '',
      exitCode: null,
    };
    let child: ChildProcess | undefined;
    try {
      prepareCopy(copy.dir, this.#opts.hookLauncher);
      mkdirSync(own, { recursive: true });
      const schemaFile = path.join(own, 'schema.json');
      writeFileSync(schemaFile, JSON.stringify(structuredOutputSchema(req.schema)));
      const mark = path.join(own, 'hooks-seen');
      const spawn = this.#opts.spawn ?? nodeSpawn;
      try {
        child = spawn(this.#opts.command, this.args(req, schemaFile), {
          cwd: copy.dir,
          env: { ...(this.#opts.env ?? process.env), FRIDAY_READ_ONLY_SESSION: '1', FRIDAY_SPAWN_HOOK_MARK: mark },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (e) {
        throw new ModelError('unavailable', `Antigravity could not start: ${(e as Error).message}`, false, undefined, {
          billed: 'no',
        });
      }
      const proc = child;
      const stop = () => {
        // The whole tree: on Windows a kill reaches only the CLI itself.
        if (process.platform === 'win32' && proc.pid) {
          try {
            execFileSync('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
          } catch {
            // already gone
          }
        } else proc.kill();
      };
      const marked = () => {
        try {
          return statSync(mark).size > 0;
        } catch {
          return false;
        }
      };
      let pending = '';
      let done = false;
      const line = (text: string) => {
        if (!text.trim().startsWith('{')) return;
        let e: Record<string, unknown>;
        try {
          e = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        if (e.event === 'init') {
          result.conversation = str(e.conversation_id) ?? null;
          result.model = str(isObject(e.init) ? e.init.model : undefined) ?? null;
        } else if (e.event === 'step_update' && isObject(e.step_update)) {
          const s = e.step_update;
          if (s.step_type === 'tool' && (s.state === 'DONE' || s.state === 'ERROR') && !marked()) {
            result.unguarded = str(s.tool_name) ?? 'a tool';
            stop();
          }
        } else if (e.event === 'result' && isObject(e.result)) {
          const r = e.result;
          result.status = str(r.status) ?? null;
          result.structured = r.structured_output;
          result.response = str(r.response) ?? '';
          result.error = str(r.error) ?? null;
          result.usage = isObject(r.usage) ? usageFromAntigravity(r.usage) : null;
          result.denied = Array.isArray(r.denied_actions)
            ? r.denied_actions.map((d) => (isObject(d) ? (str(d.action) ?? '?') : '?'))
            : [];
          done = true;
          proc.stdin?.end();
        }
      };
      proc.stdout?.on('data', (b: Buffer) => {
        pending += b.toString('utf8');
        let nl = pending.indexOf('\n');
        while (nl !== -1) {
          line(pending.slice(0, nl));
          pending = pending.slice(nl + 1);
          nl = pending.indexOf('\n');
        }
      });
      const err: Buffer[] = [];
      proc.stderr?.on('data', (b: Buffer) => {
        if (err.reduce((n, x) => n + x.length, 0) < 64 * 1024) err.push(b);
      });
      let timedOut = false;
      let cancelled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
      const onAbort = () => {
        cancelled = true;
        stop();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const exit = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
          proc.once('error', (error) => resolve({ code: null, error }));
          proc.once('close', (code) => resolve({ code }));
          proc.stdin?.on('error', () => undefined);
          proc.stdin?.write(`${JSON.stringify({ event: 'user', message: { content: this.input(req) } })}\n`);
        });
        if (pending) line(pending);
        result.exitCode = exit.code;
        result.stderr = Buffer.concat(err).toString('utf8');
        if (exit.error) {
          throw new ModelError('unavailable', `Antigravity could not start: ${exit.error.message}`, false, undefined, {
            billed: 'no',
          });
        }
        if (cancelled)
          throw new ModelError('timeout', 'the request was cancelled', false, undefined, { billed: 'unknown' });
        if (result.unguarded) {
          throw new ModelError(
            'unavailable',
            `Antigravity used ${result.unguarded} without Friday's read-only guard judging it, so Friday stopped it. Check the Antigravity setup with "friday harness doctor antigravity".`,
            false,
            undefined,
            { billed: 'yes' },
          );
        }
        if (timedOut && !done) {
          throw new ModelError(
            'timeout',
            `Antigravity did not finish the plan within ${Math.round(timeoutMs / 60_000)} minutes`,
            true,
            undefined,
            { billed: 'unknown' },
          );
        }
        return result;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    } finally {
      rmSync(own, { recursive: true, force: true });
      await copy.release().catch(() => undefined);
    }
  }

  async complete(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    if (req.purpose === 'role') {
      // A one-line classification is a bare model use, which Google's terms rule out for
      // Antigravity: refused at once, so Friday asks the person, as it does without a planner.
      throw new ModelError(
        'refused',
        'Antigravity plans by reading the project; it is not asked one-line questions. Choose the task’s role yourself.',
        false,
        undefined,
        { billed: 'no' },
      );
    }
    const run = await this.#run(req, signal);
    const model =
      run.model ?? (req.model && req.model !== ANTIGRAVITY_DEFAULT_MODEL ? req.model : ANTIGRAVITY_UNNAMED_MODEL);
    const usage = run.usage ?? undefined;
    const extra = { ...(usage ? { usage } : {}), model, requestId: run.conversation };
    if (run.status !== 'SUCCESS') {
      const failure = classifyAntigravityFailure([run.error ?? '', run.stderr].join('\n'));
      throw new ModelError(failure.code, failure.message, failure.retryable, failure.status, {
        ...extra,
        billed: usage ? 'yes' : failure.billed,
      });
    }
    if (run.denied.length) {
      throw new ModelError(
        'unavailable',
        `Antigravity refused ${run.denied.join(', ')} on its own and stopped: Friday's read-only guard did not answer that call`,
        false,
        undefined,
        { ...extra, billed: 'yes' },
      );
    }
    let output: unknown = run.structured;
    if (!isObject(output)) {
      try {
        output = JSON.parse(unfence(run.response));
      } catch {
        output = run.response; // fails validation and earns the repair attempt
      }
    }
    if (output === '' || output === undefined) {
      throw new ModelError('no_output', 'Antigravity ended without a plan', false, undefined, {
        ...extra,
        billed: 'yes',
      });
    }
    return { output, model, usage: usage ?? ZERO_USAGE, stop_reason: 'stop', request_id: run.conversation };
  }
}
