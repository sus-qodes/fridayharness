import {
  benchmarkOrder,
  effortWithoutModelBinding,
  pinFallsBackWhenNotOffered,
  supportsTaskEffort,
  type TaskEffort,
} from './benchmarks.js';
import { type ReadinessAssessment, readinessReasonCode } from './readiness.js';
import type { ModelRecord } from './registry.js';
import { canonicalRole, ROLE_REGISTRY_SOURCE, type RoleRegistry, type RoleRegistryCandidate } from './role-registry.js';
import { fallbackTaskRole, type RoutingRoleSource, resolveTaskRole } from './roles.js';

/**
 * The routing decision (spec Part 08 §7, §11; ADR-0031's 2026-10-21 amendment): pure and
 * deterministic. The role registry defines which combinations may dispatch. Comparable cached
 * benchmark evidence can adjust their order. Human pins and hard constraints still come first, and
 * a task whose role is unresolved or proposed as a DAG never dispatches on a guess.
 *
 * 2026-11-17, two of the owner's decisions:
 * - A person who gives a task to an agent ("Assign to") is followed. The ranking then only chooses
 *   the model: a role it does not know, no entry for that host in the role, or a pin of a model
 *   that host cannot run no longer stop the work, which runs with the model the ranking has for the
 *   host, else the agent's own. Before, such a task waited for good, with no warning at the moment
 *   of assigning. Hard constraints, a host that is not ready, and a split a person has not decided
 *   still stop it.
 * - A pin cannot be applied to a session that chooses its own model (Antigravity, Claude Code in
 *   an editor). A pin of a model such a host does not run no longer blocks every task there: it is
 *   set aside for that session, and the decision says so.
 */

/** The role whose ranking chooses a model when a person assigned a task whose role says nothing. */
const GENERAL_ROLE = 'implementation';

export interface RoutingSettings {
  must_use_local: boolean;
  /** Task kinds and roles whose work is secret-sensitive: only a human-pinned local model. */
  sensitive: { kinds: string[]; roles: string[] };
}

export const DEFAULT_ROUTING: RoutingSettings = {
  must_use_local: false,
  sensitive: { kinds: [], roles: [] },
};

/** A human's routing policy: a model for a scope, with its source and expiry. */
export interface RoutingPin {
  pin_id: string;
  scope: 'project' | 'kind' | 'role' | 'task';
  /** The kind, role or task id; null for the project. */
  target: string | null;
  model: string | null;
  sensitive: boolean;
  needs_vision: boolean;
  until: string | null;
  source: string;
  note: string | null;
}

/**
 * What a person chose to happen when a kind of work's primary route reaches its quota (2026-12-05):
 * the next suitable route Friday finds, nothing until the primary is back, or one route they named.
 */
export type WorkerFallbackChoice =
  | { mode: 'auto' }
  | { mode: 'wait' }
  | { mode: 'route'; model: string; connection: string };

export interface RouteInput {
  task: {
    task_id: string;
    kind: string;
    role: string | null;
    /** The persisted role contract (R2); absent on records older than it. */
    role_source?: string | null;
    role_confidence?: number | null;
    role_decision_id?: string | null;
    role_intent_version?: string | null;
    role_registry_version?: string | null;
    summary: string;
    description?: string | null;
    acceptance_criteria?: readonly string[];
    risk_level: 'low' | 'medium' | 'high' | null | undefined;
    scope: { write: readonly string[]; read: readonly string[] } | null | undefined;
  };
  /** The vendor of the harness that will run it; null for a dry run over every model. */
  vendor: string | null;
  /** The models the harness says it can run; null: the registry's vendors decide. */
  harness_models: readonly string[] | null;
  /** `set`: the harness applies the model it is given (spawn adapters); `none`: advice only. */
  model_control: 'set' | 'none';
  /** Only managed adapters that consume a per-task setting declare this. */
  effort_control?: 'task';
  /**
   * The model the harness reports running (an attached session at its start), if any: an advisory
   * host meets a hard constraint only when it is seen running a model that does (review F01).
   */
  observed_model?: string | null;
  models: readonly ModelRecord[];
  settings: RoutingSettings;
  /** Active pins (not expired, not revoked). */
  pins: readonly RoutingPin[];
  /** A person's own choice for a kind of work. Only its model and effort take part in this decision. */
  personalPreference?: (
    role: string,
  ) => { model: string | null; effort: TaskEffort | null; fallback?: WorkerFallbackChoice | null } | null;
  /**
   * The effort the person chose for this one task (a message's own choice in a conversation,
   * 2026-12-05). It comes before the saved preference for the task's kind of work and before
   * Friday's own rule, and like them it is applied only where the host takes an effort per task.
   */
  chosen_effort?: TaskEffort | null;
  /** The static role registry; defaults to Friday's shipped registry. */
  role_registry?: RoleRegistry;
  /** A role already assigned by the plan or a validated decision-model result. */
  resolved_role?: string | null;
  /**
   * What Friday has observed of a host and model on this machine (ADR-0035 §1); unset: no
   * readiness filter (a pure decision, as in tests of the registry alone). A null model asks about
   * the host alone.
   */
  readiness?: (host: string, model: string | null) => ReadinessAssessment | null;
  /** A person gave this task to the agent whose harness this is ("Assign to"). */
  assigned_by_human?: boolean;
  /**
   * Hosts this decision must not use, each with the reason code recorded for it (2026-12-05). The
   * fallback on quota is this same decision made again without the hosts that share the primary's
   * quota (`quotaFallback`), so previews and execution keep one resolver. Unset: every host may be
   * used, as before. A null model asks about the host alone.
   */
  excludeHost?: (host: string, model: string | null) => string | null;
  /**
   * Whether work on a host is charged per use (2026-12-05): a tool signed in with a key. The
   * fallback on quota never goes to one by itself, since nobody agreed to that spending; only a
   * route its person named does. Unset: no host is charged. The primary decision does not read it.
   */
  meteredHost?: (host: string) => boolean;
}

/** One readiness check routing made, for the receipt and `routing explain` (ADR-0035 §2). */
export interface ReadinessCheck {
  host: string;
  model: string;
  dispatchable: boolean;
  reason: string;
  bench_until: string | null;
}

export interface Candidate {
  model: string;
  /** Registry preference: 1 for rank 1, 0.5 for rank 2, and so on. Not a capability score. */
  score: number;
  /** The same registry preference, kept for delegation's fit arithmetic. */
  fit: number;
  /** Friday's own observed pass rate, when available. Public results are recorded in reasons. */
  pass_rate: number | null;
  samples: number;
  cost: number | null;
  reasons: string[];
}

export interface RoutingDecision {
  /** The dispatch mode: registry is the only one. */
  mode: 'registry';
  task_class: string;
  model: string | null;
  /** The harness applies it (true) or may ignore it (false). */
  binding: boolean;
  /**
   * The work must not start here: a pinned model that cannot run, a hard constraint no runnable
   * model meets, an unsupported or unresolved role, or an advisory host not seen running a model
   * that meets the constraints.
   */
  blocked: boolean;
  /** `assignment`: a person gave the task to this agent, which runs it with its own model. */
  source: 'pin' | 'registry' | 'assignment' | 'none';
  reason: string;
  reason_codes: string[];
  candidates: Candidate[];
  excluded: { model: string; reason: string }[];
  constraints: string[];
  fallback_chain: { model: string | null; reason: string }[];
  confidence: number | null;
  pin_id: string | null;
  role: string | null;
  role_source: RoutingRoleSource;
  role_confidence: number | null;
  role_decision_id: string | null;
  role_intent_version: string | null;
  role_registry_version: string | null;
  /** The role decision model returned a multi-role DAG instead of one role (R2). */
  role_proposed: boolean;
  registry_version: string | null;
  selected_rank: number | null;
  selected_harness: string | null;
  effort: TaskEffort | null;
  effort_reason: string;
  decision_model: string | null;
  decision_confidence: number | null;
  failover_policy: 'host_failure' | 'none';
  /** The readiness checks made, in the order made (ADR-0035 §2); empty without a readiness source. */
  readiness: ReadinessCheck[];
  /**
   * The fallback on quota of this route as it stood when the route was decided (2026-12-05), put
   * there by whoever decides for a run or explains a task; absent from a bare `decideRoute`.
   */
  quota_fallback?: FrozenQuotaFallback | null;
}

/**
 * The fallback on quota as a run's decision keeps it: the one route the task may move to, a wait
 * for the primary, or none. What a task does when its tool runs out is read from here, never
 * worked out again from a ranking that may have changed since.
 */
export type FrozenQuotaFallback =
  | { kind: 'route'; model: string; connection: string; effort: TaskEffort | null; metered?: boolean }
  | { kind: 'wait' }
  | { kind: 'none'; reason: string };

function taskEffort(task: RouteInput['task'], role: string | null): { effort: TaskEffort; reason: string } {
  if (task.risk_level === 'high') return { effort: 'high', reason: 'high task risk' };
  if (role === 'system_architect') return { effort: 'high', reason: 'architecture and system-wide trade-offs' };
  const writes = task.scope?.write ?? [];
  const paths = [...writes, ...(task.scope?.read ?? [])];
  if (new Set(paths.map((file) => file.split('/').slice(0, -1).slice(0, 2).join('/'))).size >= 4) {
    return { effort: 'high', reason: 'broad task scope' };
  }
  if (role === 'code_reviewer_and_security') return { effort: 'medium', reason: 'independent code review' };
  if (
    task.risk_level === 'low' &&
    paths.length <= 2 &&
    paths.length > 0 &&
    !paths.some((file) => /[*?[\]{]/.test(file))
  ) {
    return { effort: 'low', reason: 'localized low-risk task' };
  }
  return { effort: 'medium', reason: 'standard implementation or investigation' };
}

const SWE_LANGUAGE: Readonly<Record<string, string>> = {
  c: 'ccpp',
  cc: 'ccpp',
  cpp: 'ccpp',
  h: 'ccpp',
  hpp: 'ccpp',
  cs: 'csharp',
  go: 'go',
  java: 'java',
  ts: 'tsjs',
  tsx: 'tsjs',
  js: 'tsjs',
  jsx: 'tsjs',
  rs: 'rust',
};

function sweCategory(task: RouteInput['task']): string {
  const paths = task.scope?.write.length ? task.scope.write : (task.scope?.read ?? []);
  const languages = new Set(
    paths.map((file) => SWE_LANGUAGE[file.split('.').at(-1)?.toLowerCase() ?? '']).filter(Boolean),
  );
  return languages.size === 1 ? ([...languages][0] ?? 'verified') : 'verified';
}

const round = (n: number) => Math.round(n * 1000) / 1000;
const SPECIFICITY: Record<RoutingPin['scope'], number> = { task: 3, role: 2, kind: 1, project: 0 };

/** The pins that apply to a task, most specific first. */
export function applicablePins(
  pins: readonly RoutingPin[],
  task: Pick<RouteInput['task'], 'task_id' | 'kind' | 'role'>,
  resolvedRole: string | null = task.role,
): RoutingPin[] {
  return pins
    .filter(
      (p) =>
        p.scope === 'project' ||
        (p.scope === 'task' && p.target === task.task_id) ||
        (p.scope === 'kind' && p.target === task.kind) ||
        (p.scope === 'role' &&
          ((task.role !== null && p.target === task.role) || (resolvedRole !== null && p.target === resolvedRole))),
    )
    .sort((a, b) => SPECIFICITY[b.scope] - SPECIFICITY[a.scope]);
}

export function decideRoute(input: RouteInput): RoutingDecision {
  const { task, settings } = input;
  const registry = input.role_registry ?? ROLE_REGISTRY_SOURCE;
  const resolved = resolveTaskRole({
    task,
    registry,
    resolvedRole: input.resolved_role ?? null,
  });
  const role = resolved.role;
  const roleSource = resolved.source;
  const pins = applicablePins(input.pins, task, role);
  const task_class = role ?? task.kind;

  const registryRoleName = role ? canonicalRole(role, registry) : null;
  const preference = registryRoleName ? input.personalPreference?.(registryRoleName) : null;
  const personal: RoutingPin | null = preference?.model
    ? {
        pin_id: `personal:${registryRoleName}`,
        scope: 'role',
        target: registryRoleName,
        model: preference.model,
        sensitive: false,
        needs_vision: false,
        until: null,
        source: 'personal preference',
        note: null,
      }
    : null;
  const pinModel = pins.find((p) => p.scope === 'task' && p.model) ?? personal ?? pins.find((p) => p.model);
  const sensitive =
    settings.sensitive.kinds.includes(task.kind) ||
    (task.role !== null && settings.sensitive.roles.includes(task.role)) ||
    (role !== null && settings.sensitive.roles.includes(role)) ||
    pins.some((p) => p.sensitive);
  const needsVision = pins.some((p) => p.needs_vision);

  const constraints: string[] = [];
  const excluded: RoutingDecision['excluded'] = [];
  const codes: string[] = [];
  if (roleSource === 'kind_fallback') codes.push('role.kind_fallback');
  if (roleSource === 'path_fallback') codes.push('role.path_fallback');
  if (roleSource === 'plan') codes.push('role.plan');
  if (roleSource === 'human') codes.push('role.human');

  const exclude = (model: string, reason: string): void => {
    const at = excluded.findIndex((entry) => entry.model === model);
    if (at >= 0) excluded.splice(at, 1);
    excluded.push({ model, reason });
  };
  // Readiness filters candidates after the hard constraints and before rank (ADR-0035 §2): the
  // host that runs the work, or the candidate's own host for a dry run.
  const readinessChecks: ReadinessCheck[] = [];
  const ready = (host: string, model: string): ReadinessAssessment | null => {
    const a = input.readiness?.(host, model) ?? null;
    if (a) {
      readinessChecks.push({ host, model, dispatchable: a.dispatchable, reason: a.reason, bench_until: a.bench_until });
    }
    return a;
  };

  // What the harness can run: its own list, else the registry's vendors.
  const known = new Map(input.models.map((m) => [m.id, m]));
  const runnable: ModelRecord[] = [];
  if (input.harness_models) {
    for (const id of input.harness_models) {
      runnable.push(
        known.get(id) ?? {
          id,
          provider: 'unknown',
          vendors: input.vendor ? [input.vendor] : [],
          vision: false,
          local: false,
          context_tokens: null,
          price: null,
          latency_ms: null,
          cost_class: null,
          capabilities: {},
          notes: 'declared by the harness; not in the registry',
          source: 'project',
        },
      );
    }
    for (const m of input.models) {
      if (!input.harness_models.includes(m.id)) exclude(m.id, 'harness.cannot_run');
    }
  } else {
    for (const m of input.models) {
      if (input.vendor === null || m.vendors.includes(input.vendor)) runnable.push(m);
      else exclude(m.id, 'harness.cannot_run');
    }
  }
  const runnableIds = new Set(runnable.map((m) => m.id));

  // Hard constraints (spec Part 08 §11): always before registry rank.
  let eligible = runnable;
  if (settings.must_use_local) {
    constraints.push('must_use_local');
    for (const m of eligible.filter((x) => !x.local)) exclude(m.id, 'constraint.must_use_local');
    eligible = eligible.filter((m) => m.local);
  }
  if (needsVision) {
    constraints.push('vision');
    for (const m of eligible.filter((x) => !x.vision)) exclude(m.id, 'constraint.vision');
    eligible = eligible.filter((m) => m.vision);
  }
  // Secret-sensitive work runs only on a local model a human pinned for it (spec Part 08 §11).
  if (sensitive) {
    constraints.push('sensitive');
    for (const m of eligible.filter((x) => !x.local)) exclude(m.id, 'constraint.sensitive_local');
    eligible = eligible.filter((m) => m.local);
  }
  const constrained = eligible;

  const binding = input.model_control === 'set';
  const assigned = input.assigned_by_human === true && input.vendor !== null;
  const observed = input.observed_model ?? null;
  const effortPolicy = input.chosen_effort
    ? { effort: input.chosen_effort, reason: 'chosen for this task' }
    : preference?.effort
      ? { effort: preference.effort, reason: 'personal effort preference' }
      : taskEffort(task, registryRoleName);
  const assemble = (
    model: string | null,
    source: RoutingDecision['source'],
    reason: string,
    extra: Partial<RoutingDecision> = {},
  ): RoutingDecision => ({
    mode: 'registry',
    task_class,
    model,
    binding: model !== null && binding,
    blocked: false,
    source,
    reason: model && !binding ? `${reason}; advisory: this session's host chooses its own model` : reason,
    reason_codes: [...codes],
    candidates: [],
    excluded: [...excluded],
    constraints: [...constraints],
    fallback_chain: [],
    confidence: null,
    pin_id: null,
    role,
    role_source: roleSource,
    role_confidence: resolved.confidence,
    role_decision_id: resolved.decision_id,
    role_intent_version: resolved.intent_version,
    role_registry_version: resolved.registry_version ?? registry.version,
    role_proposed:
      resolved.proposed_roles.length > 1 ||
      (roleSource === 'decision_model' && role === null && resolved.decision_id !== null),
    registry_version: registry.version,
    selected_rank: null,
    selected_harness: null,
    effort: null,
    effort_reason: 'host default',
    decision_model: null,
    decision_confidence: null,
    failover_policy: model === null ? 'none' : 'host_failure',
    readiness: [...readinessChecks],
    ...extra,
  });
  /**
   * A host that chooses its own model meets a hard constraint only when it is seen running a model
   * that does; otherwise the work does not start there (review F01).
   */
  const result = (...args: Parameters<typeof assemble>): RoutingDecision => {
    const d = assemble(...args);
    const host = input.vendor ?? d.selected_harness;
    if (
      !d.blocked &&
      (d.model || d.source === 'assignment') &&
      supportsTaskEffort(host) &&
      (((binding || effortWithoutModelBinding(host)) && input.effort_control === 'task') || input.vendor === null)
    ) {
      d.effort = effortPolicy.effort;
      d.effort_reason = effortPolicy.reason;
    }
    if (d.blocked || d.model === null || binding || !constraints.length) return d;
    const meets = observed !== null && (sensitive ? observed === d.model : constrained.some((m) => m.id === observed));
    if (meets && observed !== null) {
      return observed === d.model
        ? d
        : {
            ...d,
            model: observed,
            reason: `${observed}, which this session runs and which meets ${constraints.join(', ')}`,
          };
    }
    return {
      ...d,
      model: null,
      binding: false,
      effort: null,
      effort_reason: 'host default',
      blocked: true,
      source: 'none',
      failover_policy: 'none',
      reason_codes: [...d.reason_codes, 'advisory.unverified'],
      reason: `${constraints.join(', ')} must hold, but this session's host chooses its own model and ${observed ? `reports ${observed}, which does not meet them` : 'has not reported one'}; ${sensitive ? `run it where ${d.model} is applied, ` : ''}a human decides`,
    };
  };
  const blocked = (reason: string, extra: Partial<RoutingDecision> = {}) =>
    assemble(null, 'none', reason, { ...extra, blocked: true, failover_policy: 'none' });

  // A task whose persisted role resolution is blocked or still a proposed multi-role DAG does not
  // dispatch on a guess, pinned or not: choosing a model is no approval of a split (review
  // 2026-10-22 R3, which found a project pin returning before this check).
  if (!role) {
    if (roleSource === 'decision_model') {
      codes.push('role.proposed_dag');
      return blocked(resolved.reason);
    }
    if (roleSource === 'missing' && resolved.decision_id) {
      codes.push('role.classification_required');
      return blocked(resolved.reason);
    }
    // A person who chose the agent has decided where the work runs; the role only chooses the model.
    if (!assigned) {
      codes.push('role.missing');
      return blocked('role classification is required before static registry dispatch; clarification is required');
    }
  }

  // A human's pinned model is never silently replaced. Sensitive work takes only a pin made for it:
  // a general pin is no consent.
  const chosen = sensitive ? pins.find((p) => p.model && p.sensitive) : pinModel;
  const pinned = chosen?.model ?? null;
  const personalPin = chosen !== undefined && chosen === personal;
  // A pin that cannot be applied here is set aside, and said: for a session that chooses its own
  // model (it cannot be given one), and for a task a person gave to this agent (the more specific
  // of their two decisions). Never for sensitive work, where the pin is the consent.
  const pinRunsHere = pinned !== null && eligible.some((m) => m.id === pinned);
  // A pin of this host's own model that it no longer offers (renamed by its maker): its own choice.
  const pinnedRecord = pinned === null ? undefined : known.get(pinned);
  const notOffered =
    pinned !== null &&
    !runnableIds.has(pinned) &&
    pinFallsBackWhenNotOffered(input.vendor) &&
    (pinnedRecord === undefined || pinnedRecord.vendors.includes(input.vendor ?? ''));
  const setAside: 'assignment' | 'advisory' | 'not_offered' | null =
    pinned === null || pinRunsHere || sensitive || (personalPin && !assigned)
      ? null
      : assigned
        ? 'assignment'
        : input.vendor !== null && !binding
          ? 'advisory'
          : notOffered
            ? 'not_offered'
            : null;
  let aside = '';
  if (setAside && pinned) {
    codes.push(`pin.set_aside.${setAside}`);
    aside =
      setAside === 'assignment'
        ? `; the pin of ${pinned} is set aside: a person gave this task to this agent, which cannot run it`
        : setAside === 'not_offered'
          ? `; the pin of ${pinned} is set aside: ${input.vendor} does not offer it now, so its own choice runs`
          : `; the pin of ${pinned} is set aside: this session chooses its own model and does not run it`;
  }
  const wanted = setAside ? null : pinned;
  if (wanted) {
    const pin_id = chosen?.pin_id ?? null;
    const why = excluded.find((e) => e.model === wanted)?.reason;
    // A pinned model still needs a ready host (ADR-0035 §2): the harness that runs the work, or on
    // a dry run any host the registry says runs the model. A model no host runs is not checked.
    if (personalPin && input.vendor !== null && !binding && observed !== wanted) {
      codes.push('pin.unavailable');
      return blocked(`Set ${wanted} in the editor or choose a managed worker that can apply it`, { pin_id });
    }
    // The hosts that may run it: the harness that runs the work, or on a dry run every host the
    // registry says runs the model, less the ones this decision must not use.
    const named = input.vendor ? [input.vendor] : (known.get(wanted)?.vendors ?? []);
    const shut = named.map((h) => input.excludeHost?.(h, wanted) ?? null);
    const hosts = named.filter((_, i) => !shut[i]);
    if (eligible.some((m) => m.id === wanted)) {
      const closed = shut.find((code) => code);
      if (closed && !hosts.length) {
        codes.push('pin.unavailable', closed);
        exclude(wanted, closed);
        return blocked(`${wanted} is pinned, but no host that runs it may be used here (${closed}); a human decides`, {
          pin_id,
        });
      }
      const checks = hosts.map((h) => ready(h, wanted)).filter((a): a is ReadinessAssessment => a !== null);
      const unready = checks.length > 0 && !checks.some((a) => a.dispatchable) ? checks : [];
      if (unready.length) {
        const first = unready[0] as ReadinessAssessment;
        codes.push('pin.unavailable', readinessReasonCode(first));
        exclude(wanted, readinessReasonCode(first));
        return blocked(`${wanted} is pinned, but ${unready.map((a) => a.reason).join('; ')}; a human decides`, {
          pin_id,
        });
      }
    }
    if (eligible.some((m) => m.id === wanted)) {
      codes.push(chosen ? `pin.${chosen.scope}` : 'pin');
      return result(
        wanted,
        'pin',
        chosen
          ? `${wanted}, pinned by ${chosen.source}${chosen.until ? ` until ${chosen.until}` : ''}`
          : `${wanted}, pinned`,
        {
          pin_id,
          selected_harness:
            input.vendor ??
            hosts.find((host) => {
              return !readinessChecks.some((check) => check.host === host && !check.dispatchable);
            }) ??
            null,
        },
      );
    }
    codes.push('pin.unavailable');
    return blocked(`${wanted} is pinned but cannot run here (${why ?? 'not in the registry'}); a human decides`, {
      pin_id,
    });
  }
  if (sensitive) {
    codes.push('constraint.sensitive');
    return blocked(
      'sensitive work runs only on a local model a human pinned for it ("friday routing pin --sensitive --model <local model>")',
    );
  }

  let registryRole = role ? canonicalRole(role, registry) : null;
  if (!registryRole && assigned) {
    // The role says nothing the ranking knows ("fullstack", or none at all): the model is chosen as
    // for what the task's kind and paths point at, else as for general implementation work.
    const assumed = fallbackTaskRole({ ...task, role: null })?.role ?? GENERAL_ROLE;
    registryRole = canonicalRole(assumed, registry) ?? canonicalRole(GENERAL_ROLE, registry);
    codes.push('role.assumed');
  }
  const definition = registryRole ? registry.roles[registryRole] : undefined;
  if (!assigned && (!registryRole || !definition)) {
    codes.push('role.unsupported');
    return blocked(`role "${role}" is not declared in the static role registry`);
  }
  if (assigned) codes.push('assignment.human');

  const registryCandidates = benchmarkOrder(
    definition?.candidates ?? [],
    input.vendor === null || input.effort_control === 'task' ? registryRole : null,
    effortPolicy.effort,
    sweCategory(task),
  );
  const selected: { candidate: RoleRegistryCandidate; row: Candidate }[] = [];
  for (const candidate of registryCandidates) {
    if (!candidate.declared_dispatchable) {
      exclude(candidate.model, candidate.reason_if_unavailable ?? 'registry.not_dispatchable');
      continue;
    }
    if (
      input.vendor !== null &&
      candidate.harness !== input.vendor &&
      !(input.harness_models?.includes(candidate.model) ?? false)
    ) {
      exclude(candidate.model, `registry.harness.${candidate.harness}`);
      continue;
    }
    if (input.harness_models && !input.harness_models.includes(candidate.model)) {
      exclude(candidate.model, 'harness.cannot_run');
      continue;
    }
    const model = known.get(candidate.model);
    if (!model) {
      exclude(candidate.model, 'registry.model_unknown');
      continue;
    }
    if (!runnableIds.has(candidate.model)) {
      exclude(candidate.model, 'harness.cannot_run');
      continue;
    }
    if (settings.must_use_local && !model.local) {
      exclude(candidate.model, 'constraint.must_use_local');
      continue;
    }
    if (needsVision && !model.vision) {
      exclude(candidate.model, 'constraint.vision');
      continue;
    }
    if (sensitive && !model.local) {
      exclude(candidate.model, 'constraint.sensitive_local');
      continue;
    }
    const closed = input.excludeHost?.(input.vendor ?? candidate.harness, candidate.model) ?? null;
    if (closed) {
      exclude(candidate.model, closed);
      continue;
    }
    const readiness = ready(input.vendor ?? candidate.harness, candidate.model);
    if (readiness && !readiness.dispatchable) {
      exclude(candidate.model, readinessReasonCode(readiness));
      continue;
    }
    const preference = round(1 / candidate.rank);
    selected.push({
      candidate,
      row: {
        model: candidate.model,
        score: preference,
        fit: preference,
        pass_rate: null,
        samples: candidate.benchmark?.samples ?? 0,
        cost: null,
        reasons: [
          `registry.rank(${candidate.rank})`,
          `registry.harness(${candidate.harness})`,
          ...(candidate.benchmark
            ? [`benchmark.${candidate.benchmark.source}(${candidate.benchmark.measured_at})`]
            : []),
        ],
      },
    });
  }
  if (!selected.length) {
    const unready = readinessChecks.filter((c) => !c.dispatchable);
    // A person gave the task to this agent and the ranking has no model for it here: it runs with
    // the agent's own model. Only where nothing else stands in the way: a hard constraint or a
    // host that is not ready stops it as for anyone.
    if (
      assigned &&
      input.vendor !== null &&
      !constraints.length &&
      !unready.length &&
      !input.excludeHost?.(input.vendor, null)
    ) {
      const host = input.readiness?.(input.vendor, null) ?? null;
      if (host && !host.dispatchable) {
        codes.push('registry.none_eligible', 'readiness.none_ready', readinessReasonCode(host));
        return blocked(`a person gave this task to this agent, but ${host.reason}`);
      }
      codes.push('assignment.own_model');
      return result(
        null,
        'assignment',
        `a person gave this task to this agent, and the ranking names no model for it on ${input.vendor}: it runs with the agent's own model${aside}`,
        { failover_policy: 'none' },
      );
    }
    codes.push('registry.none_eligible');
    if (unready.length) codes.push('readiness.none_ready');
    return blocked(
      `no dispatchable candidate for role "${role ?? registryRole}" on this harness${constraints.length ? ` while ${constraints.join(', ')} must hold` : ''}${unready.length ? `; not ready: ${unready.map((c) => c.reason).join('; ')}` : ''}`,
      { candidates: [] },
    );
  }
  const first = selected[0] as (typeof selected)[number];
  codes.push('registry.rank');
  return result(
    first.row.model,
    'registry',
    `${first.row.model}, rank ${first.candidate.rank} for role ${role ?? registryRole}${role && registryRole !== role ? ` (${registryRole})` : ''}${assigned ? '; a person gave this task to this agent' : ''}${aside}`,
    {
      candidates: selected.map((entry) => entry.row),
      fallback_chain: [
        ...selected.slice(1).map((entry) => ({ model: entry.row.model, reason: 'registry.rank.next' })),
        { model: null, reason: 'human' },
      ],
      selected_rank: first.candidate.rank,
      selected_harness: first.candidate.harness,
    },
  );
}
