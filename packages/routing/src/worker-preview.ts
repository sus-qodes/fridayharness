import type { TaskEffort } from './benchmarks.js';
import {
  decideRoute,
  type FrozenQuotaFallback,
  type RouteInput,
  type RoutingDecision,
  type WorkerFallbackChoice,
} from './decide.js';
import type { ReadinessAssessment } from './readiness.js';
import { canonicalRole, ROLE_REGISTRY_SOURCE } from './role-registry.js';

export const WORKER_ROLES = {
  backend_engineer: 'Implementation',
  frontend_engineer: 'Frontend',
  qa_and_debugging: 'Testing and debugging',
  system_architect: 'Architecture and research',
  devops_and_terminal: 'Build and tooling',
  code_reviewer_and_security: 'Code review',
};

const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];

/** The tools that run worker tasks, by the name their app goes under. */
export const WORKER_CONNECTIONS: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor CLI',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  deepseek: 'DeepSeek Harness',
};

/** A worker connection by its name; its id as it is for one Friday has no name for. */
export function connectionLabel(connection: string): string {
  return WORKER_CONNECTIONS[connection] ?? connection;
}

/** The names of the models Friday ships, as the interface spells them (`apps/ui/src/model/models.ts`). */
const MODEL_NAMES: Readonly<Record<string, string>> = {
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-haiku-5-5': 'Claude Haiku 5.5',
  'claude-fable-5-2': 'Claude Fable 5.2',
  'claude-fable-5-1': 'Claude Fable 5.1',
  'openai/gpt-6.1-sol': 'GPT-6.1 Sol',
  'openai/gpt-6-astra': 'GPT-6 Astra',
  'openai/gpt-6-luna': 'GPT-6 Luna',
  'gpt-5.6-luna': 'GPT-5.6 Luna',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
  'antigravity-default': 'Antigravity default',
};

/** How hard a model thinks, as Antigravity's model ids end ("-high"). */
const STRENGTH: Readonly<Record<string, string>> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/**
 * A model's name; its id as it is for one Friday has no name for. Antigravity's models come from
 * Antigravity itself: "gemini-4-hydrogen-high" reads "Gemini 4 Hydrogen (High)".
 */
export function workerModelLabel(id: string): string {
  const known = MODEL_NAMES[id];
  if (known) return known;
  if (!/^gemini-[a-z0-9.-]+$/.test(id)) return id;
  const words = id.split('-');
  const strength = words.length > 2 ? STRENGTH[words.at(-1) ?? ''] : undefined;
  const name = (strength ? words.slice(0, -1) : words).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return strength ? `${name} (${strength})` : name;
}

/**
 * Why a type of task gets its model and effort, in a person's words, for PC setup and Settings
 * (2026-12-04). The decision's own `reason` ("claude-opus-5-5, rank 4 for role frontend_engineer")
 * stays what a task's routing record carries; this is built from the decision's fields instead.
 */
export function plainWorkerReason(decision: RoutingDecision): string {
  const effort =
    decision.effort === null
      ? null
      : decision.effort_reason === 'personal effort preference'
        ? 'You chose the effort.'
        : decision.effort_reason === 'host default'
          ? 'The agent sets the effort.'
          : `${decision.effort[0]?.toUpperCase()}${decision.effort.slice(1)} effort for ${decision.effort_reason}.`;
  let why: string;
  if (decision.blocked) {
    why = decision.pin_id?.startsWith('personal:')
      ? 'You chose a model that no connected agent can run now. Choose another, or connect an agent that runs it.'
      : decision.source === 'pin'
        ? 'This project pins a model that no connected agent can run now.'
        : 'None of your connected agents can run a model for this type of task yet.';
  } else if (decision.source === 'pin') {
    why = decision.pin_id?.startsWith('personal:') ? 'You chose this model.' : 'This project pins this model.';
  } else if (decision.selected_rank === 1) {
    why = 'Ranked first for this type of task.';
  } else if (decision.selected_rank !== null) {
    const place = ORDINAL[decision.selected_rank - 1] ?? `number ${decision.selected_rank}`;
    why = `Ranked ${place} for this type of task. The models ranked above it can’t run on your agents right now.`;
  } else {
    why = 'The agent runs its own model.';
  }
  return effort ? `${why} ${effort}` : why;
}

/**
 * The quota a route draws on (2026-12-05): two routes with the same pool run out together, so one
 * is never the other's fallback. A sign-in belongs to a tool and Friday stores no account identity,
 * so a tool is one pool whatever model it runs: Claude Code's models share one. A key draws on its
 * provider's account (`api:<provider>`, from a scan row's `api-<provider>`), and every model server
 * on this PC is `local`. The model is asked for so a later rule can split a tool's pool by model
 * without a change to any caller.
 */
export function quotaPool(connection: string, _model: string | null): string {
  if (connection === 'local') return 'local';
  const key = /^api[-:](.+)$/.exec(connection);
  return key ? `api:${key[1]}` : connection;
}

/** A route a person can name as the fallback of a type of task. */
export interface FallbackOption {
  model: string;
  model_label: string;
  connection: string;
  connection_label: string;
  /** Present and true: work on this route is charged per use (a tool signed in with a key). */
  metered?: boolean;
}

/**
 * What happens when the primary route of a type of task reaches its quota: the work goes on with
 * one named route, it waits for the primary (the person's choice), or there is no route to go to.
 */
export type QuotaFallback =
  | (FallbackOption & {
      kind: 'route';
      effort: TaskEffort | null;
      /** The tool sets the effort itself: there is none to show. */
      effort_host_controlled: boolean;
      reason: string;
    })
  | { kind: 'wait' }
  | { kind: 'none'; reason: string };

/**
 * The fallback on quota of a routing decision (2026-12-05), for previews and, read again later, for
 * execution: the same `decideRoute` as a second dry run in which no host of the primary's quota
 * pool may be used. Everything else is the primary's own input (project pins, hard constraints,
 * role, readiness), so a project narrows the fallback exactly as it narrows the primary and cannot
 * widen it.
 *
 * `input` and `primary` are the decision the fallback is for: a preview's dry run, or a run's own
 * decision, whose harness is then the primary. `choice` is what the person saved: with none, or
 * "auto", the next suitable route; "wait" waits; a named route is that route or nothing. A named
 * route that can no longer run never becomes another one: the person chose it, not its neighbour.
 *
 * A tool that is charged per use (`input.meteredHost`) is never the fallback Friday finds by
 * itself: finding a key gives no leave to spend. It is one only when its person named it, and the
 * route then says that it is charged.
 */
export function quotaFallback(
  input: RouteInput,
  primary: RoutingDecision,
  choice: WorkerFallbackChoice | null | undefined,
): QuotaFallback {
  if (choice?.mode === 'wait') return { kind: 'wait' };
  const from = input.vendor ?? primary.selected_harness;
  if (primary.blocked || from === null) {
    return { kind: 'none', reason: 'This type of task has no primary yet, so there’s nothing to switch from.' };
  }
  const pool = quotaPool(from, primary.model);
  const named = choice?.mode === 'route' ? choice : null;
  const chosen = named ? `${workerModelLabel(named.model)} through ${connectionLabel(named.connection)}` : '';
  if (named && quotaPool(named.connection, named.model) === pool) {
    return {
      kind: 'none',
      reason: `${chosen} shares a usage limit with the primary, so both run out together. Choose another fallback.`,
    };
  }
  // The run's own harness, what it declared and who assigned it describe the primary only.
  const { effort_control: _effort, observed_model: _observed, assigned_by_human: _assigned, ...rest } = input;
  // A tool passed over only because it is charged, which could have taken the work otherwise.
  let charged = false;
  const decision = decideRoute({
    ...rest,
    vendor: null,
    harness_models: null,
    model_control: 'set',
    // The person's model for this type of task is their primary; their effort is for the type of task.
    personalPreference: (role) => ({
      model: named?.model ?? null,
      effort: input.personalPreference?.(role)?.effort ?? null,
    }),
    excludeHost: (host, model) => {
      const closed = input.excludeHost?.(host, model) ?? null;
      if (closed) return closed;
      if (quotaPool(host, model) === pool) return 'quota.same_pool';
      if (named) return host === named.connection ? null : 'fallback.other_connection';
      if (!input.meteredHost?.(host)) return null;
      if (input.readiness?.(host, model)?.dispatchable !== false) charged = true;
      return 'spend.not_approved';
    },
  });
  const model = decision.blocked ? null : decision.model;
  const connection = decision.blocked ? null : decision.selected_harness;
  if (named && (model !== named.model || connection !== named.connection)) {
    return {
      kind: 'none',
      reason: `${chosen} can’t run this type of task now. Choose another fallback, or connect that agent again.`,
    };
  }
  if (model === null || connection === null) {
    return {
      kind: 'none',
      reason:
        decision.source === 'pin' || decision.pin_id !== null
          ? 'This project pins a model that no other connected agent can run.'
          : charged
            ? 'The other agents that can run this type of task are charged per use. Friday switches to one only when you choose it as the fallback.'
            : `Only ${connectionLabel(from)} can run this type of task now.`,
    };
  }
  const metered = input.meteredHost?.(connection) ?? false;
  return {
    kind: 'route',
    model,
    model_label: workerModelLabel(model),
    connection,
    connection_label: connectionLabel(connection),
    ...(metered ? { metered: true } : {}),
    effort: decision.effort,
    effort_host_controlled: decision.effort === null,
    reason: named
      ? metered
        ? 'You chose this fallback. It’s charged per use.'
        : 'You chose this fallback.'
      : decision.source === 'pin'
        ? 'This project pins this model, and this agent runs it too.'
        : 'The next choice for this type of task that doesn’t share the same usage limit.',
  };
}

/** A fallback as a run's decision keeps it: the route by its ids, without the words for a page. */
export function freezeQuotaFallback(fallback: QuotaFallback): FrozenQuotaFallback {
  if (fallback.kind !== 'route') return fallback.kind === 'wait' ? { kind: 'wait' } : { ...fallback };
  return {
    kind: 'route',
    model: fallback.model,
    connection: fallback.connection,
    effort: fallback.effort,
    ...(fallback.metered ? { metered: true } : {}),
  };
}

/**
 * The routes a person can name as the fallback of a decision: each is one `quotaFallback` would
 * accept if it were saved. The ranking's choices for the role come first, in its order.
 */
function fallbackOptions(input: RouteInput, primary: RoutingDecision): FallbackOption[] {
  if (primary.blocked || (input.vendor ?? primary.selected_harness) === null) return [];
  const registry = input.role_registry ?? ROLE_REGISTRY_SOURCE;
  const role = primary.role ? canonicalRole(primary.role, registry) : null;
  const ranked = [...((role ? registry.roles[role]?.candidates : null) ?? [])]
    .sort((a, b) => a.rank - b.rank)
    .map((candidate) => ({ model: candidate.model, connection: candidate.harness }));
  const others = input.models.flatMap((model) => model.vendors.map((connection) => ({ model: model.id, connection })));
  const seen = new Set<string>();
  const options: FallbackOption[] = [];
  for (const { model, connection } of [...ranked, ...others]) {
    const key = `${model}@${connection}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const found = quotaFallback(input, primary, { mode: 'route', model, connection });
    if (found.kind === 'route') {
      options.push({
        model,
        model_label: found.model_label,
        connection,
        connection_label: found.connection_label,
        ...(found.metered ? { metered: true } : {}),
      });
    }
  }
  return options;
}

export function previewWorkerRoutes(input: Omit<RouteInput, 'task' | 'vendor' | 'harness_models' | 'model_control'>) {
  // Each host and model is read once for the whole preview, so a pair and its options are judged alike.
  const read = input.readiness;
  const seen = new Map<string, ReadinessAssessment | null>();
  const readiness = (host: string, model: string | null): ReadinessAssessment | null => {
    const key = `${host}\n${model ?? ''}`;
    if (!seen.has(key)) seen.set(key, read?.(host, model) ?? null);
    return seen.get(key) ?? null;
  };
  return Object.entries(WORKER_ROLES).map(([role, label]) => {
    const route: RouteInput = {
      ...input,
      ...(read ? { readiness } : {}),
      task: {
        task_id: '',
        kind:
          role === 'code_reviewer_and_security'
            ? 'review'
            : role === 'system_architect'
              ? 'research'
              : 'implementation',
        role,
        summary: label,
        risk_level: 'medium',
        scope: null,
      },
      vendor: null,
      harness_models: null,
      model_control: 'set',
    };
    const decision = decideRoute(route);
    const personal = input.personalPreference?.(role) ?? null;
    const choice = personal?.fallback ?? null;
    return {
      role,
      label,
      model: decision.model,
      connection: decision.selected_harness,
      effort: decision.effort,
      // A tool Friday gives no effort to sets its own: there is none to show.
      effort_host_controlled: !decision.blocked && decision.effort === null,
      reason: plainWorkerReason(decision),
      fallback: quotaFallback(route, decision, choice),
      fallback_options: fallbackOptions(route, decision),
      // "Automatic" is the absence of a choice, here as in the saved file.
      personal: personal
        ? { model: personal.model, effort: personal.effort, fallback: choice && choice.mode !== 'auto' ? choice : null }
        : null,
    };
  });
}
