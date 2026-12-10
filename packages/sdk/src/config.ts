import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { FridayError, TaskKind, TaskScope } from '@friday/protocol';
import { isMap, isNode, isScalar, parseDocument, parse as parseYaml } from 'yaml';
import { z } from 'zod';

/**
 * An environment variable a project may set for a check or an operation: not one the execution
 * profile sets itself (ADR-0029 §4), and no `FRIDAY_` variable.
 */
const ENV_NAME =
  /^(?!(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR)$)(?!FRIDAY_)[A-Za-z_][A-Za-z0-9_]{0,63}$/i;
const ENV_NAME_MESSAGE = 'a variable name such as STRIPE_MODE (not PATH, TEMP, SystemRoot or a FRIDAY_ variable)';
export const EnvName = z.string().regex(ENV_NAME, ENV_NAME_MESSAGE);
/** A record keyed by variable names; Zod's own key errors do not say what is wrong. */
const envRecord = <T extends z.ZodType>(value: T) =>
  z.record(z.string(), value).superRefine((r, ctx) => {
    for (const k of Object.keys(r)) {
      if (!ENV_NAME.test(k)) ctx.addIssue({ code: 'custom', path: [k], message: `${k}: ${ENV_NAME_MESSAGE}` });
    }
  });
const EnvValues = envRecord(z.string().max(2000)).default({});
/** A path relative to the checkout, never leaving it. */
const RelativeDir = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (p) => !path.isAbsolute(p) && !/^[\\/]/.test(p) && !p.split(/[\\/]/).includes('..'),
    'a folder inside the checkout, relative to it',
  );

export const OPERATION_NAME = /^[a-z][a-z0-9-]{0,47}$/;

/**
 * An operation Friday runs for agents (ADR-0029 §1): a fixed command in the execution profile, with
 * stored secrets as environment variables. Declaring one is loosening: it waits for trust.
 */
export const OperationSpec = z
  .object({
    description: z.string().max(500).optional(),
    /** A binary name on the execution profile's list (such as `node`), or an absolute path to one. */
    command: z
      .string()
      .min(1)
      .max(500)
      .refine((c) => !/[\\/]/.test(c) || path.isAbsolute(c), 'a binary name such as "node", or an absolute path'),
    args: z.array(z.string().max(2000)).max(100).default([]),
    cwd: RelativeDir.optional(),
    env: EnvValues,
    /** Variable name → the name of a secret stored with `friday secrets set <name>`. */
    credentials: envRecord(
      z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'secret names are lowercase words such as "stripe-test"'),
    ).default({}),
    /** Default: high when it uses a credential, medium otherwise. */
    risk: z.enum(['low', 'medium', 'high']).optional(),
    timeout_ms: z.number().int().min(1000).max(3_600_000).default(120_000),
    /** Agent roles that may run it; empty: any agent holding a task. */
    roles: z.array(z.string().min(1).max(100)).max(20).default([]),
  })
  .strict();
export type OperationSpec = z.infer<typeof OperationSpec>;
export const Operations = z.record(
  z.string().regex(OPERATION_NAME, 'operation names are lowercase words'),
  OperationSpec,
);

/** Additions to the execution profile (ADR-0029 §4); both are loosening. */
export const ExecutionSettings = z
  .object({
    /** Binary names the profile may run beyond Friday's defaults. */
    binaries: z
      .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/, 'a binary name such as "make"'))
      .max(50)
      .default([]),
    /** Variables of the daemon's environment passed to checks and operations. */
    env_passthrough: z.array(EnvName).max(50).default([]),
  })
  .strict()
  .prefault({});

/**
 * A path inside the project, as `worktrees.files` names one: relative, no drive, no `..`, never
 * git's or Friday's own folder. Checked again against the real file when it is copied.
 */
const InsidePath = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(
    (p) =>
      !/^([A-Za-z]:|[\\/]|~)/.test(p) &&
      !p.split(/[\\/]/).some((part) => part === '..' || part === '.git' || part === '.friday' || part === ''),
    'name a file inside the project by its path from the project folder (no "..", no drive, not .git or .friday)',
  );
const CopiedFileSpec = z.object({ from: InsidePath, to: InsidePath.optional() }).strict();

const McpLevel = z.enum(['auto', 'review', 'manual', 'never']);
const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Levels for the tools of third-party MCP servers (ADR-0030 §3): `auto` (no review; loosening),
 * `review` (the host asks the human; the default), `manual` (denied unless approved), `never`.
 * Friday's own server is not configurable.
 */
export const McpSettings = z
  .object({
    servers: z
      .record(
        z.string(),
        z
          .object({ default: McpLevel.optional(), tools: z.record(z.string(), McpLevel).default({}) })
          .strict()
          .superRefine((m, ctx) => {
            for (const t of Object.keys(m.tools)) {
              if (!MCP_NAME.test(t)) ctx.addIssue({ code: 'custom', path: ['tools', t], message: `${t}: a tool name` });
            }
          }),
      )
      .default({})
      .superRefine((r, ctx) => {
        for (const k of Object.keys(r)) {
          if (!MCP_NAME.test(k)) ctx.addIssue({ code: 'custom', path: [k], message: `${k}: a server name` });
          else if (k === 'friday')
            ctx.addIssue({ code: 'custom', path: [k], message: "Friday's own MCP server is not configurable" });
        }
      }),
  })
  .strict()
  .prefault({});

/**
 * A URL on this machine: task text never leaves it for a service a tracked file chose (ADR-0031 §10).
 * A literal loopback address only: a name may resolve to an IPv6 address a service listening on
 * IPv4 does not answer (plan E.3).
 */
const loopbackUrl = (message: string) =>
  z
    .string()
    .url()
    .refine((u) => {
      try {
        return ['127.0.0.1', '[::1]'].includes(new URL(u).hostname);
      } catch {
        return false;
      }
    }, message);

const ProvenanceDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use a YYYY-MM-DD date');

const RoleCandidateRequirementsSettings = z
  .object({
    mcp_required: z.boolean().default(false),
    auth_required: z.boolean().default(false),
    host_verified: z.boolean().default(true),
    model_verified: z.boolean().default(true),
    mcp_verified: z.boolean().default(false),
  })
  .strict()
  .prefault({});

/** A project's additional candidate for a static role (`routing.role_candidates`). */
export const RoleCandidateSettings = z
  .object({
    /** Unset: appended after Friday's candidates for that role. */
    rank: z.number().int().min(1).optional(),
    model: z.string().min(1).max(100),
    harness: z.string().min(1).max(50),
    /** What the candidate requires before dispatch; not a claim that it is available now. */
    declared_dispatchable: z.boolean().default(true),
    reason_if_unavailable: z.string().min(1).max(200).nullable().default(null),
    requirements: RoleCandidateRequirementsSettings,
    last_checked: ProvenanceDate.nullable().default(null),
    cost: z
      .object({ source: z.string().min(1).max(200), observed_at: ProvenanceDate })
      .strict()
      .nullable()
      .default(null),
    benchmark: z
      .object({
        source: z.string().min(1).max(200),
        metric: z.string().min(1).max(100),
        value: z.number().finite(),
        measured_at: ProvenanceDate,
        samples: z.number().int().min(1),
      })
      .strict()
      .nullable()
      .default(null),
  })
  .strict();
export type RoleCandidateSettings = z.input<typeof RoleCandidateSettings>;

/** Model routing (ADR-0031's 2026-10-21 amendment): the static role registry is the dispatch authority. */
export const RoutingSettings = z
  .object({
    /** Only models marked local in the registry may run work. */
    must_use_local: z.boolean().default(false),
    /** Work that only runs on a local model a human pinned for it. */
    sensitive: z
      .object({ kinds: z.array(z.string()).default([]), roles: z.array(z.string()).default([]) })
      .strict()
      .prefault({}),
    /**
     * Additional candidates a project appends to a declared static role. A project can make a local
     * model eligible for a role, but cannot invent a role or renumber Friday's candidates.
     */
    role_candidates: z.record(z.string().min(1).max(64), z.array(RoleCandidateSettings).max(100)).default({}),
    /** Models the project adds to Friday's model catalog, or replaces by id. */
    models: z.array(z.record(z.string(), z.unknown())).max(100).default([]),
    /**
     * A spending cap per task attempt, in dollars (plan M11.5); unset means no cap. Friday hands it
     * to spawn adapters whose host can enforce one (Claude Code's `--max-budget-usd`: the smaller of
     * the adapter's own cap and this), and ends any attempt whose reported cost reaches it.
     */
    task_budget_usd: z.number().positive().optional(),
  })
  .strict()
  .prefault({});

/** Who decides approvals where (ADR-0030 §5). */
export const ApprovalSettings = z
  .object({
    /** false: low- and medium-risk approvals are decided on the CLI and the status page only. */
    elicitation: z.boolean().default(true),
  })
  .strict()
  .prefault({});

const Check = z.object({
  name: z.string().min(1),
  kind: z.enum(['test', 'lint', 'build', 'typecheck', 'other']).default('test'),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  timeout_ms: z.number().int().min(1000).max(3_600_000).default(120_000),
  /** Relative to the checkout the task worked in: its worktree, or the main checkout (ADR-0024). */
  cwd: z.string().optional(),
  /** Plain variables for the check, on top of the execution profile's minimal environment (ADR-0029 §6). */
  env: EnvValues,
  /** The task kinds this check applies to; empty: every kind (ADR-0024 §4). */
  task_kinds: z.array(TaskKind).default([]),
  /** false: advisory; a failure is reported and does not fail the verification. */
  required: z.boolean().default(true),
  /**
   * true: this check also runs for a change that touches only documents (`.md`, `.rst`, `.adoc`).
   * By default only lint checks do: a build, the types and the tests do not read documents.
   */
  on_documents: z.boolean().optional(),
  /**
   * Arguments that run only the tests related to the change, where "{files}" stands for them
   * (ADR-0024 §5). This targeted form runs first; if it fails, the full check is skipped.
   */
  targeted_args: z.array(z.string()).optional(),
});
export type CheckConfig = z.infer<typeof Check>;

const Price = z.object({
  input: z.number().min(0),
  cache_write_5m: z.number().min(0),
  cache_write_1h: z.number().min(0),
  cache_read: z.number().min(0),
  output: z.number().min(0),
});

/** One model provider (plan B28, ADR-0013). Keys never live here: `friday secrets set <provider>`. */
const Provider = z
  .object({
    /**
     * The project asks for remote model calls. They happen only when this is true and the user
     * also approved it on this machine (`friday brain allow-remote`, review F03).
     */
    allow_remote: z.boolean().default(false),
    /** Spend per UTC day before Friday stops calling the provider and asks a human. */
    daily_budget_usd: z.number().min(0).default(5),
    /**
     * Requests per UTC day for a planner whose price Friday does not know (2026-11-23: Codex, a
     * service reached with the person's own key): dollars cannot be counted there, so requests are.
     */
    daily_calls: z.number().int().min(0).max(10_000).default(50),
    /** Prompt-cache lifetime of the project context. */
    cache_ttl: z.enum(['5m', '1h']).default('5m'),
    /**
     * Ignored: a tracked file must not choose where the user's key is sent (review F03). Set a
     * custom endpoint per user with `friday secrets set <provider> --base-url <url>`.
     */
    base_url: z.string().url().optional(),
    /** USD per million tokens, per model id, overriding Friday's defaults. */
    prices: z.record(z.string(), Price).optional(),
  })
  .passthrough();
export type ProviderConfig = z.infer<typeof Provider>;

/**
 * The model server on this machine for `master_brain.provider: local` (plan M12.1): an
 * OpenAI-compatible chat endpoint such as Ollama (port 11434) or LM Studio (port 1234). Nothing
 * leaves the machine, so no key, no consent and no budget applies. The address is loopback only,
 * as the local model server's (review F09), which is why the tracked file may name it: at most it
 * points Friday at another port of this machine, never at a place a key could be sent.
 */
const LocalProvider = Provider.extend({
  base_url: loopbackUrl(
    'a local model server must run on this machine: use http://127.0.0.1:<port>/v1 or http://[::1]:<port>/v1',
  ).default('http://127.0.0.1:11434/v1'),
  /** The environment variable holding the key the local server wants, when it wants one; most want none. */
  api_key_env: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'api_key_env must be the name of an environment variable')
    .optional(),
});
export type LocalProviderConfig = z.infer<typeof LocalProvider>;

/** The Master Brain (M2, ADR-0013). */
const MasterBrainConfig = z
  .object({
    /**
     * `local`: an OpenAI-compatible server on this machine (`providers.local.base_url`), the model
     * named in `model`; `none`: plans are written by humans (`friday plan propose`); `fake`:
     * scripted answers for tests and demos.
     */
    /**
     * `claude-code`: the installed Claude Code, headless, signed in as it is on this machine (an API
     * key or a subscription): for a subscription, which cannot call the API directly.
     */
    /**
     * `codex`: the installed Codex, headless, signed in as it is on this machine. `openai`,
     * `gemini`, `deepseek`, `openrouter`: that service, with the person's own key (2026-11-23).
     * `antigravity`: the installed Antigravity CLI as an agent that reads a read-only copy of the
     * project and answers with the plan (2026-12-03; never as a bare model, per Google's terms).
     */
    provider: z
      .enum([
        'anthropic',
        'claude-code',
        'codex',
        'antigravity',
        'openai',
        'gemini',
        'deepseek',
        'openrouter',
        'local',
        'fake',
        'none',
      ])
      .default('anthropic'),
    /** `auto` is the default planning model, claude-opus-5-5. Provider `local` needs the model's name on the server. */
    model: z.string().min(1).default('auto'),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    max_tokens: z.number().int().min(1000).max(21_000).default(16_000),
    /** Without it a human approves every plan version. */
    auto_approve: z.boolean().default(false),
    escalate_after_failures: z.number().int().min(1).max(10).default(2),
    max_replans: z.number().int().min(0).max(20).default(3),
    /**
     * How long a task the Master Brain reserved for an attach-mode agent (or a rework kept for its
     * agent) waits to be claimed before anyone may take it (review F08). A human's reservation stays.
     */
    reservation_ttl_ms: z
      .number()
      .int()
      .min(10_000)
      .default(15 * 60 * 1000),
    /** For provider `fake`: a directory of scripted answers, relative to the project root. */
    fake_responses: z.string().optional(),
  })
  .prefault({});
export type MasterBrainConfig = z.infer<typeof MasterBrainConfig>;

/** `.friday/config.yaml` (plan Appendix 6). Tracked in git; never holds secrets. */
export const FridayConfig = z
  .object({
    project: z.object({
      id: z.string().regex(/^proj_[0-9a-hjkmnp-tv-z]{26}$/, 'project.id must be a proj_ id'),
      name: z.string().min(1).default('project'),
    }),
    daemon: z
      .object({
        port: z.number().int().min(0).max(65_535).default(0),
        log_level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
        trusted_origins: z.array(z.string().url()).default([]),
      })
      .prefault({}),
    leases: z
      .object({
        heartbeat_interval_ms: z.number().int().min(1000).optional(),
        lease_ttl_ms: z.number().int().min(2000).optional(),
        reconnect_window_ms: z.number().int().min(0).optional(),
        clean_exit_grace_ms: z.number().int().min(0).optional(),
        ack_timeout_ms: z.number().int().min(1000).optional(),
        max_delivery_attempts: z.number().int().min(1).optional(),
      })
      .prefault({}),
    scopes: z.record(z.string(), TaskScope).default({}),
    autonomy: z.record(z.string(), z.enum(['auto', 'review', 'manual'])).default({}),
    /**
     * This checkout is disposable (a container, a throwaway machine): every command class a human
     * would review runs on its own, so an unattended agent never stalls on a command the classifier
     * cannot read. What needs a human's exact approval (git push, publishing) and what is never
     * allowed stay as they are. A loosening: it applies once this clone trusted it.
     */
    sandbox: z.boolean().default(false),
    /** Risk tiers per capability (spec Part 07 §7, ADR-0027), over Friday's defaults. */
    risk: z.record(z.string(), z.enum(['low', 'medium', 'high'])).default({}),
    security: z
      .object({
        enforcement_required: z.enum(['L0', 'L1', 'L2']).default('L1'),
        require_enforcing_hooks: z.boolean().default(false),
      })
      .prefault({}),
    verification: z
      .object({
        auto_on_completion: z.boolean().default(false),
        checks: z.array(Check).default([]),
      })
      .prefault({}),
    /**
     * When a goal's verified work is merged into the branch the project folder has checked out
     * (2026-11-17): `ask` (a person presses Land), `goal` (once the whole goal is complete) or
     * `task` (each task as it is integrated). Anything but `ask` is a loosening this clone trusts
     * first, and it applies only in a project with a required check: unverified work never lands
     * by itself. Friday never pushes by itself: a push is a person's click, confirmed each time
     * (2026-12-10, `apps/daemon/src/push.ts`).
     */
    landing: z.object({ mode: z.enum(['ask', 'goal', 'task']).default('ask') }).prefault({}),
    /**
     * Verified work that does not fit the goal's other work (2026-11-18): it collides with what
     * tasks running at the same time changed, or the checks fail once it is merged with theirs.
     * `back_to_agent` is how often such work goes back to its agent by itself, in its own folder,
     * before a person is asked; 0 asks a person at once, as Friday did before.
     */
    integration: z.object({ back_to_agent: z.number().int().min(0).max(5).default(2) }).prefault({}),
    /**
     * Conflict-prone files (ADR-0025): writing under a `required` pattern takes an exclusive
     * reservation for the task; `ttl_ms` is how long it outlives a task that stands still.
     */
    reservations: z
      .object({
        mode: z.enum(['hybrid', 'off']).default('hybrid'),
        required: z.array(z.string()).default([]),
        ttl_ms: z.number().int().min(60_000).default(1_800_000),
      })
      .prefault({}),
    /**
     * Task worktrees (ADR-0023). `per_task` lets Friday prepare isolated checkouts for managed
     * write tasks. `off` disables automatic preparation. An attached editor can use a confirmed
     * task worktree, and read-only work can use the project folder in either mode.
     */
    worktrees: z
      .object({
        mode: z.enum(['per_task', 'off']).default('per_task'),
        /**
         * Files that are in the project folder and not in version control, which every copy of the
         * project gets (2026-11-17): a task's worktree, and Friday's checkout of a merged revision.
         * A copy is made from version control, so a settings file such as `.env` is not in it, and
         * a project whose tests read one fails every check there. `from` is the file in the project
         * folder, `to` its name in the copy (the same when left out), so a file kept for agents
         * (`.env.agents.local`, with no real key in it) can stand in for the person's own `.env`.
         * A loosening: programs an agent runs can read what is copied, so it waits for
         * `friday policy trust` on every clone. Never written over a tracked file, and only where
         * the copy's own ignore rules keep it out of a commit.
         */
        files: z.array(CopiedFileSpec).max(20).default([]),
        /**
         * Dependencies in a fresh task worktree (plan Phase 7): Friday installs them before the agent
         * starts, in the execution profile. Without a command, the lockfile decides (pnpm, npm, yarn,
         * bun; frozen, offline first, lifecycle scripts ignored). The project's own command, and
         * lifecycle scripts, are loosenings: they wait for `friday policy trust` on every clone.
         */
        setup: z
          .object({
            enabled: z.boolean().default(true),
            command: z.string().trim().min(1).max(200).optional(),
            args: z.array(z.string().max(1000)).max(50).default([]),
            allow_scripts: z.boolean().default(false),
            timeout_s: z.number().int().min(10).max(3600).default(600),
            /** `warn`: the agent starts and is told; `fail`: the attempt is declined and a human decides. */
            on_failure: z.enum(['warn', 'fail']).default('warn'),
            /**
             * A lockfile install is paid once per lockfile: the installed tree is kept beside the
             * worktrees folder and cloned as hard links into every later worktree with the same
             * lockfile. `max_mb` bounds the cache; the least recently used trees go first.
             */
            cache: z
              .object({
                enabled: z.boolean().default(true),
                max_mb: z.number().int().min(256).max(1_048_576).default(4096),
              })
              .prefault({}),
          })
          .prefault({}),
      })
      .prefault({}),
    /**
     * What `friday init` does once for a new project. `graph`: build the code graph then (and on
     * the daemon's first start when it is missing), so the first task starts from a ready graph;
     * off, the graph is built the first time something needs it.
     */
    setup: z.object({ graph: z.boolean().default(true) }).prefault({}),
    /**
     * Recovering work from a lost harness or a failed attempt (ADR-0026): how many more attempts a
     * task gets automatically, and how often the same agent error may repeat, before a human decides.
     */
    recovery: z
      .object({
        max_retries: z.number().int().min(0).max(10).default(2),
        max_same_error_retries: z.number().int().min(0).max(10).default(1),
      })
      .prefault({}),
    context: z.object({ session_start_max_chars: z.number().int().min(1000).max(10_000).default(9000) }).prefault({}),
    /** Agent messaging (M3, ADR-0017). */
    communication: z
      .object({
        /** `to: broadcast` reaches everyone on the sender's goal; off by default (spec Part 05 §8). */
        allow_broadcast: z.boolean().default(false),
        /** How long an inbox read reserves a message for the reading session. */
        delivery_reservation_ms: z.number().int().min(5000).default(120_000),
        /** Deliveries without an acknowledgement before a message is dead-lettered. */
        max_delivery_attempts: z.number().int().min(1).max(50).default(5),
        /** How long a message stays deliverable. */
        message_ttl_ms: z
          .number()
          .int()
          .min(60_000)
          .default(24 * 60 * 60 * 1000),
        /** The reply deadline of a blocking request that names none. */
        blocking_reply_ms: z
          .number()
          .int()
          .min(10_000)
          .default(30 * 60 * 1000),
        /** Unacknowledged messages an agent may hold before low and normal notifications to it are refused. */
        max_open_per_recipient: z.number().int().min(1).max(10_000).default(50),
      })
      .passthrough()
      .prefault({}),
    /** Model providers by name; `local` always has its defaults, so provider `local` works with no block at all. */
    providers: z
      .object({ local: LocalProvider.prefault({}) })
      .catchall(Provider)
      .prefault({}),
    master_brain: MasterBrainConfig,
    /** Operations Friday runs for agents with stored secrets (ADR-0029); they wait for trust. */
    operations: Operations.default({}),
    /** The execution profile checks and operations run in (ADR-0029 §4). */
    execution: ExecutionSettings,
    /** Third-party MCP servers' tools (ADR-0030 §3). */
    mcp: McpSettings,
    approvals: ApprovalSettings,
    /** Model routing (ADR-0031). */
    routing: RoutingSettings,
  })
  .passthrough();
export type FridayConfig = z.infer<typeof FridayConfig>;

/**
 * The version of what decides permissions (ADR-0027 §4): autonomy, risk tiers, scopes, security and
 * reservations. An approval granted under one version does not count under another.
 */
export function policyVersion(config: FridayConfig): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v as Record<string, unknown>)
              .sort()
              .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
          )
        : v;
  const { autonomy, risk, scopes, security, reservations } = config;
  return createHash('sha256')
    .update(JSON.stringify(canonical({ autonomy, risk, scopes, security, reservations })))
    .digest('hex')
    .slice(0, 16);
}

/**
 * How a change to config.yaml reaches a running daemon (plan M11.2). A key under a live prefix is
 * read where it is used, so the daemon applies its new value as soon as it reads the file again;
 * what loosens still waits for trust (ADR-0028). A key under a restart prefix was captured when
 * Friday started (the address it listens on and its origins, the lease timers already running,
 * the worktree layout, the model providers and the planner built on its provider) and keeps its
 * start value until a restart. The most specific prefix decides, so the Master Brain's model, its
 * effort and token limit, its thresholds, `auto_approve` and `reservation_ttl_ms` are live inside a
 * section whose provider (and scripted answers) needs a restart. A key no list names applies live:
 * nothing of Friday captured it.
 */
export const LIVE_CONFIG_KEYS: readonly string[] = [
  'scopes',
  'autonomy',
  'risk',
  'security',
  'verification',
  'landing',
  'integration',
  // Read when a copy is prepared, so a change needs no restart (the rest of `worktrees` does).
  'worktrees.files',
  'reservations',
  'recovery',
  'context',
  'communication',
  'master_brain.model',
  'master_brain.effort',
  'master_brain.max_tokens',
  'master_brain.auto_approve',
  'master_brain.escalate_after_failures',
  'master_brain.max_replans',
  'master_brain.reservation_ttl_ms',
  'operations',
  'execution',
  'mcp',
  'approvals',
  'routing',
];
export const RESTART_CONFIG_KEYS: readonly string[] = [
  'project',
  'daemon',
  'leases',
  'worktrees',
  'providers',
  'master_brain',
];

export type ConfigKeyEffect = 'live' | 'restart';

const prefixOf = (key: string, prefixes: readonly string[]): string =>
  prefixes
    .filter((p) => key === p || key.startsWith(`${p}.`))
    .reduce((longest, p) => (p.length > longest.length ? p : longest), '');

/** Whether a changed key (a dotted path such as `daemon.port`) applies while Friday runs or needs a restart. */
export function configKeyEffect(key: string): ConfigKeyEffect {
  return prefixOf(key, RESTART_CONFIG_KEYS).length > prefixOf(key, LIVE_CONFIG_KEYS).length ? 'restart' : 'live';
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((k) => sameValue(a[k], b[k]));
  }
  return false;
};

/**
 * The keys whose values differ between two configurations, as dotted paths down to the first value
 * that is not a plain object (`daemon.port`, `scopes.frontend.write`, `verification.checks`), in
 * the file's order.
 */
export function changedConfigKeys(before: unknown, after: unknown, prefix = ''): string[] {
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = [...new Set([...Object.keys(after), ...Object.keys(before)])];
    return keys.flatMap((k) => changedConfigKeys(before[k], after[k], prefix ? `${prefix}.${k}` : k));
  }
  return sameValue(before, after) || prefix === '' ? [] : [prefix];
}

/** Whether a declared key lies below this path, so the path's own effect is not the whole story. */
const dividedBelow = (path: string): boolean =>
  [...LIVE_CONFIG_KEYS, ...RESTART_CONFIG_KEYS].some((k) => k.startsWith(`${path}.`));

function inForce(path: string, started: unknown, next: unknown): unknown {
  // The root, and a section with live and restart-only keys below it, are decided key by key.
  if ((path === '' || dividedBelow(path)) && isPlainObject(started) && isPlainObject(next)) {
    const out: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(next), ...Object.keys(started)])) {
      const sub = path ? `${path}.${k}` : k;
      const v = inForce(sub, started[k], next[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return configKeyEffect(path) === 'restart' ? started : next;
}

/**
 * The configuration a running daemon applies once the file changed: every live key as the file
 * has it now, every restart-only key as Friday started with it.
 */
export function liveConfig(started: FridayConfig, next: FridayConfig): FridayConfig {
  return inForce('', started, next) as FridayConfig;
}

export function parseConfig(text: string, source = 'config.yaml'): FridayConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new FridayError('invalid_request', `${source} is not valid YAML: ${(e as Error).message}`);
  }
  const res = FridayConfig.safeParse(raw ?? {});
  if (!res.success) {
    const issues = res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new FridayError('schema_mismatch', `${source} is invalid: ${issues.join('; ')}`, { issues });
  }
  return res.data;
}

export function loadConfig(path: string): FridayConfig {
  if (!existsSync(path)) throw new FridayError('project_not_found', `no Friday config at ${path}; run "friday init"`);
  return parseConfig(readFileSync(path, 'utf8'), path);
}

/** One file every copy of the project gets (`worktrees.files`): project-relative, forward or back slashes. */
export interface CopiedFile {
  from: string;
  to?: string | undefined;
}

/**
 * The settings a person may change from the interface (2026-11-16), each with the values it takes.
 * Nothing here applies on its own say: automatic verification is a loosening this clone trusts
 * before it applies (ADR-0029 §6), remote planning needs this machine's approval as well as the
 * project's request, and the planner's provider is read when Friday starts.
 */
export const EDITABLE_SETTINGS = {
  'verification.auto_on_completion': z.boolean(),
  // Landing without a click: a loosening, in force once this clone trusts it.
  'landing.mode': z.enum(['ask', 'goal', 'task']),
  'master_brain.provider': z.enum([
    'anthropic',
    'claude-code',
    'codex',
    'antigravity',
    'openai',
    'gemini',
    'deepseek',
    'openrouter',
    'local',
    'none',
  ]),
  // Plans start without a person's approval: a loosening, in force once this clone trusts it.
  'master_brain.auto_approve': z.boolean(),
  'providers.claude-code.allow_remote': z.boolean(),
  'providers.claude-code.daily_budget_usd': z.number().min(0).max(100_000),
  // The same two for planning with an Anthropic key (2026-11-17): they were a line to write by hand.
  'providers.anthropic.allow_remote': z.boolean(),
  'providers.anthropic.daily_budget_usd': z.number().min(0).max(100_000),
  // Planning through Codex, or with a key of another service (2026-11-23): whether the project
  // allows it, and its requests a day (no price is known there, so no dollars are counted).
  'providers.codex.allow_remote': z.boolean(),
  'providers.codex.daily_calls': z.number().int().min(0).max(10_000),
  // Planning with Antigravity (2026-12-03): plans a day, its own limit, no price.
  'providers.antigravity.allow_remote': z.boolean(),
  'providers.antigravity.daily_calls': z.number().int().min(0).max(10_000),
  'providers.openai.allow_remote': z.boolean(),
  'providers.openai.daily_calls': z.number().int().min(0).max(10_000),
  'providers.gemini.allow_remote': z.boolean(),
  'providers.gemini.daily_calls': z.number().int().min(0).max(10_000),
  'providers.deepseek.allow_remote': z.boolean(),
  'providers.deepseek.daily_calls': z.number().int().min(0).max(10_000),
  'providers.openrouter.allow_remote': z.boolean(),
  'providers.openrouter.daily_calls': z.number().int().min(0).max(10_000),
  // What agents may run without asking (below): `auto` is a loosening this clone trusts first.
  'autonomy.file.write': z.enum(['auto', 'review']),
  'autonomy.git.mutate': z.enum(['auto', 'review']),
  'autonomy.package.install': z.enum(['auto', 'review']),
  'autonomy.fs.destructive': z.enum(['auto', 'review']),
  'autonomy.process.kill': z.enum(['auto', 'review']),
  'autonomy.network.fetch': z.enum(['auto', 'review']),
  'autonomy.unknown': z.enum(['auto', 'review']),
  // Files outside version control that every copy of the project gets: a loosening, trusted first.
  'worktrees.files': z.array(CopiedFileSpec).max(20),
} as const;
export type EditableSetting = keyof typeof EDITABLE_SETTINGS;

/**
 * The command classes a person may let agents run without asking, from the interface (2026-11-17):
 * the ones Friday asks about by default (`review` in the policy's `DEFAULT_AUTONOMY`). Pushing,
 * force-pushing and publishing always ask, and reading secrets is never allowed: those are not
 * here, so no page can loosen them.
 */
export const ASKABLE_COMMAND_CLASSES = [
  'file.write',
  'git.mutate',
  'package.install',
  'fs.destructive',
  'process.kill',
  'network.fetch',
  'unknown',
] as const;

/**
 * Where a setting stands in config.yaml. A command class is one key under `autonomy`, with its dot
 * (`autonomy: { "git.mutate": auto }`); every other setting is a path of plain keys.
 */
export function settingPath(setting: string): string[] {
  return setting.startsWith('autonomy.') ? ['autonomy', setting.slice('autonomy.'.length)] : setting.split('.');
}

/** A scalar as config.yaml writes it: a word plain, anything else quoted as JSON (valid YAML). */
function yamlScalar(value: unknown): string {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const s = String(value);
  return /^[A-Za-z][A-Za-z0-9_-]*$/.test(s) && !/^(?:true|false|null|yes|no|on|off)$/i.test(s) ? s : JSON.stringify(s);
}

const yamlKey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

/** The text of the line an offset is on, up to the offset: what stands before it on its line. */
function lineBefore(text: string, offset: number): string {
  return text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset);
}

/**
 * `text` with one setting set by changing as little of it as can be: the value's own characters
 * when the key is there, new lines after its section when it is not. Null when the file is laid
 * out in a way this does not handle (a flow map, an empty or aliased section): the caller then
 * writes the document whole.
 */
function patchOne(text: string, at: readonly string[], value: unknown): string | null {
  const doc = parseDocument(text);
  if (doc.errors.length) return null;
  let node: unknown;
  try {
    node = doc.getIn(at, true);
  } catch {
    return null;
  }
  if (node !== undefined) {
    // The key is there: its value is replaced where it stands, and nothing else moves.
    if (!isScalar(node) || !node.range) return null;
    const [start, end] = node.range;
    if (text.slice(start, end).includes('\n')) return null;
    return `${text.slice(0, start)}${yamlScalar(value)}${text.slice(end)}`;
  }
  // The key is not there: the deepest section of its path that is, takes it as new lines.
  let depth = at.length - 1;
  let parent: unknown;
  for (; depth >= 0; depth -= 1) {
    try {
      parent = depth === 0 ? doc.contents : doc.getIn(at.slice(0, depth), true);
    } catch {
      return null;
    }
    if (parent !== undefined) break;
  }
  const missing = at.slice(depth);
  const linesAt = (indent: string) =>
    missing.map((k, i) => {
      const pad = `${indent}${'  '.repeat(i)}`;
      return i === missing.length - 1 ? `${pad}${yamlKey(k)}: ${yamlScalar(value)}` : `${pad}${yamlKey(k)}:`;
    });
  if (isScalar(parent) && parent.value === null && depth > 0) {
    // A section with nothing under it (`providers:` whose lines are commented out): the new lines
    // go right under its key, before those comments, which stay.
    let holder: unknown;
    try {
      holder = depth === 1 ? doc.contents : doc.getIn(at.slice(0, depth - 1), true);
    } catch {
      return null;
    }
    if (!isMap(holder) || holder.flow) return null;
    const pair = holder.items.find((item) => isScalar(item.key) && item.key.value === at[depth - 1]);
    const key = pair?.key as { range?: [number, number, number] | null } | undefined;
    if (!key?.range) return null;
    const keyIndent = lineBefore(text, key.range[0]);
    const lineEnd = text.indexOf('\n', key.range[1]);
    const rest = text.slice(key.range[1], lineEnd === -1 ? text.length : lineEnd);
    // Only `key:` alone on its line, a comment after it at most (`key: ~` is written whole).
    if (!/^ *$/.test(keyIndent) || !/^:[ \t]*(#.*)?$/.test(rest)) return null;
    const added = linesAt(`${keyIndent}  `).join('\n');
    return lineEnd === -1 ? `${text}\n${added}\n` : `${text.slice(0, lineEnd)}\n${added}${text.slice(lineEnd)}`;
  }
  if (!isMap(parent) || parent.flow || !parent.items.length || !parent.range) return null;
  const first = parent.items[0]?.key as { range?: [number, number, number] | null } | null | undefined;
  if (!first?.range) return null;
  const indent = lineBefore(text, first.range[0]);
  // Only a block map whose keys start their lines is extended (`a: { b: 1 }` and `- a: 1` are not).
  if (!/^ *$/.test(indent)) return null;
  const lines = linesAt(indent);
  // After the last line of the section, a comment at its end included.
  const lastLineEnd = text.indexOf('\n', Math.max(0, parent.range[1] - 1));
  const head = lastLineEnd === -1 ? text : text.slice(0, lastLineEnd);
  const tail = lastLineEnd === -1 ? '' : text.slice(lastLineEnd);
  // A new section of the whole file stands apart from the one before it.
  const gap = depth === 0 && head.trim() ? '\n' : '';
  return `${head}\n${gap}${lines.join('\n')}${tail || '\n'}`;
}

/** The parsed values of a config text with these settings set: what an edit must produce, nothing more. */
function expected(text: string, sets: readonly (readonly [readonly string[], unknown])[]): string {
  const root = (parseYaml(text) ?? {}) as Record<string, unknown>;
  for (const [at, value] of sets) {
    let o = root;
    for (const k of at.slice(0, -1)) {
      if (typeof o[k] !== 'object' || o[k] === null || Array.isArray(o[k])) o[k] = {};
      o = o[k] as Record<string, unknown>;
    }
    o[at.at(-1) as string] = value;
  }
  return canonical(root);
}

/** A value with its keys in order, as text: two configurations are the same when these are. */
function canonical(v: unknown): string {
  const sort = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(sort)
      : x && typeof x === 'object'
        ? Object.fromEntries(
            Object.keys(x as Record<string, unknown>)
              .sort()
              .map((k) => [k, sort((x as Record<string, unknown>)[k])]),
          )
        : x;
  return JSON.stringify(sort(v));
}

/**
 * `text` (a config.yaml) with these settings set; refused when a setting is not editable, a value
 * is not one it takes, or the result is not a valid configuration. Answers the new text and the
 * settings that changed.
 *
 * The file is a person's, and tracked: only what was asked changes (2026-11-17). A value is
 * replaced where it stands and a missing key is added as new lines, so every comment, its spacing
 * and every other line stay as they were, as do the file's line endings (CRLF on a Windows
 * checkout) and its byte-order mark. Written whole through the YAML library, as before, only when
 * the layout is one the small edit does not handle, and then without folding long lines. Either way
 * the result is read back: it must be a configuration Friday reads whose values are the old ones
 * with exactly these settings set, or nothing is written.
 */
export function editConfigText(
  text: string,
  sets: Readonly<Record<string, unknown>>,
  source = 'config.yaml',
): { text: string; changed: EditableSetting[] } {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const raw = bom ? text.slice(1) : text;
  const newlines = raw.match(/\r\n|\n/g) ?? [];
  const crlf = newlines.length > 0 && newlines.filter((n) => n === '\r\n').length * 2 >= newlines.length;
  const lf = raw.replace(/\r\n/g, '\n');
  const doc = parseDocument(lf);
  if (doc.errors.length) {
    throw new FridayError('invalid_request', `${source} is not valid YAML: ${doc.errors[0]?.message ?? 'unreadable'}`);
  }
  const wanted: [EditableSetting, readonly string[], unknown][] = [];
  for (const [key, value] of Object.entries(sets)) {
    if (!Object.hasOwn(EDITABLE_SETTINGS, key)) {
      throw new FridayError('invalid_request', `${key} isn’t a setting that can be changed here.`);
    }
    const setting = key as EditableSetting;
    const checked = EDITABLE_SETTINGS[setting].safeParse(value);
    if (!checked.success) {
      throw new FridayError('invalid_request', `${key}: ${checked.error.issues[0]?.message ?? 'not a value it takes'}`);
    }
    const at = settingPath(setting);
    let now: unknown;
    try {
      now = doc.getIn(at);
    } catch {
      now = undefined;
    }
    const held = isNode(now) ? now.toJSON() : now;
    if (!sameValue(held, checked.data)) wanted.push([setting, at, checked.data]);
  }
  if (!wanted.length) return { text, changed: [] };
  const goal = expected(
    lf,
    wanted.map(([, at, value]) => [at, value] as const),
  );
  const reads = (candidate: string): boolean => {
    try {
      return canonical(parseYaml(candidate) ?? {}) === goal;
    } catch {
      return false;
    }
  };

  // The small edit, one setting after another (a second key may go into a section the first made).
  let out: string | null = lf;
  for (const [, at, value] of wanted) {
    // A list is not a value the small edit writes: the document is then written whole.
    out = out === null || (typeof value === 'object' && value !== null) ? null : patchOne(out, at, value);
  }
  if (out !== null && !reads(out)) out = null;

  if (out === null) {
    // The whole document, through the YAML library: comments are kept, their spacing is its own.
    try {
      for (const [setting, at, value] of wanted) {
        for (let i = 1; i < at.length; i += 1) {
          const prefix = at.slice(0, i);
          const node = doc.getIn(prefix, true);
          if (node === undefined) continue;
          // `providers:` with nothing under it is an empty section, not a value.
          if (isScalar(node) && node.value === null) doc.setIn(prefix, doc.createNode({}));
          else if (!isMap(node)) {
            throw new FridayError(
              'invalid_request',
              `In ${source}, ${prefix.join('.')} isn’t a section of settings (it’s a value, a list or a reference), so ${setting} can’t be set under it. Correct the file by hand.`,
            );
          }
        }
        doc.setIn(at, typeof value === 'object' && value !== null ? doc.createNode(value) : value);
      }
      out = doc.toString({ lineWidth: 0 });
    } catch (e) {
      if (e instanceof FridayError) throw e;
      throw new FridayError(
        'invalid_request',
        `Couldn’t change ${source} (${(e as Error).message}). Correct the file by hand.`,
      );
    }
    if (!reads(out)) {
      throw new FridayError(
        'invalid_request',
        `Couldn’t change ${source} without altering other settings. Correct the file by hand.`,
      );
    }
  }
  // The result must still be a configuration Friday reads, or nothing is written.
  parseConfig(out, source);
  return {
    text: `${bom}${crlf ? out.replace(/\n/g, '\r\n') : out}`,
    changed: wanted.map(([setting]) => setting),
  };
}

/** Initial config written by `friday init`. Block style so the hook launcher can find the id without a YAML parser. */
export function renderInitialConfig(projectId: string, name: string, opts: { graph?: boolean } = {}): string {
  return `# Friday project configuration. Tracked in git; never put secrets here.
# Reference: docs/BUILD_PLAN.md, Appendix 6.
project:
  id: ${projectId}
  name: ${JSON.stringify(name)}

daemon:
  port: 0            # 0 = pick a free port each start
  log_level: info

# Named scopes you can reuse when creating tasks (project-relative globs).
scopes: {}

# A disposable checkout (a container, a throwaway machine): command classes a human would review
# (unknown commands, installs, file deletion, network reads) run on their own, so an unattended agent
# never stalls on an approval nobody answers. Pushing and publishing still need a human. A loosening:
# it applies after "friday policy trust".
# sandbox: true

# Commands \`friday verify <task>\` runs in the checkout the task worked in. Example:
#   checks:
#     - name: tests
#       command: node
#       args: ["--test"]
#       task_kinds: [implementation]          # optional: only for these task kinds
#       targeted_args: ["--test", "{files}"]  # optional: the related tests run first
verification:
  auto_on_completion: false
  checks: []

# Operations Friday runs for agents with secrets the agents never see. Store a secret with
# "friday secrets set <name>"; each operation waits for "friday policy trust" on every clone.
#   operations:
#     stripe-test:
#       command: node
#       args: ["--test", "test/stripe.integration.test.mjs"]
#       credentials: { STRIPE_SECRET_KEY: stripe-test }

# Dependencies in a fresh task worktree. Without settings, Friday runs the install the lockfile
# calls for (pnpm, npm, yarn or bun; frozen, offline first, lifecycle scripts ignored) before the
# agent starts. Your own command, and lifecycle scripts, wait for "friday policy trust" on every clone.
#   worktrees:
#     setup:
#       command: pnpm                       # optional: your own install command
#       args: ["install", "--frozen-lockfile"]
#       allow_scripts: false                # true: lifecycle scripts may run (loosening)
#       timeout_s: 600
#       on_failure: warn                    # warn: the agent starts and is told; fail: a human decides
#       cache:                              # a lockfile install is paid once per lockfile, then cloned
#         enabled: true
#         max_mb: 4096
#
# A copy of the project is made from version control, so a settings file such as .env is not in it.
# List the files every copy should get; "to" gives it another name there. Programs an agent runs can
# read them, so the list waits for "friday policy trust" on every clone.
#   worktrees:
#     files:
#       - from: .env
#       - from: .env.agents.local             # a file with no real key in it,
#         to: .env                            # given to the copies as .env

# What "friday init" does once for a new project: build the code graph right away, so the Studio
# and every agent start from a ready one (it then follows your changes). false: built on first use.
setup:
  graph: ${opts.graph === false ? 'false' : 'true'}

# The Master Brain turns goals into plans ("friday goal create"). It calls a model only when the
# project allows remote calls here AND you allowed it on your machine ("friday brain allow-remote");
# store the key with "friday secrets set anthropic".
master_brain:
  provider: anthropic   # anthropic | claude-code | codex | antigravity | openai | gemini | deepseek | openrouter | local | fake | none (none: you write the plans)
                        # claude-code: the installed Claude Code plans, signed in as on this machine (a subscription works)
  model: auto           # claude-opus-5-5; for provider local, the model's name on your server (qwen2.5:7b)
  auto_approve: false   # a human approves each plan version with "friday plan approve"

providers:
  anthropic:
    allow_remote: false   # model calls leave this machine only when you set this to true
    daily_budget_usd: 5
  # local:                # provider local: an OpenAI-compatible server on this machine; no key, nothing leaves it
  #   base_url: http://127.0.0.1:11434/v1   # Ollama; LM Studio serves at http://127.0.0.1:1234/v1
`;
}
