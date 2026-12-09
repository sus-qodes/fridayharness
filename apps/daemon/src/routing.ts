import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  CostClass,
  type FailoverFrom,
  FridayError,
  type ReadinessAssessmentView,
  type ReadinessReport,
  type RoutingOfferView,
  type TaskView,
} from '@friday/protocol';
import {
  benchmarkOrder,
  canonicalRole,
  clearQuotaPool,
  connectionLabel,
  decideRoute,
  type FrozenQuotaFallback,
  freezeQuotaFallback,
  loadModelCatalog,
  type ModelRecord,
  ModelRecordInput,
  mergeModels,
  modelCostClass,
  type ProjectRoleCandidate,
  previewWorkerRoutes,
  type QuotaPools,
  quotaFallback,
  quotaPool,
  ROLE_REGISTRY_SOURCE,
  type RoleRegistry,
  type RouteInput,
  type RoutingDecision,
  type RoutingPin,
  type RoutingSettings,
  readQuotaPools,
  recordQuotaPool,
  type TaskEffort,
  validateRoleRegistry,
  withBenchmarkResults,
  withProjectRoleCandidates,
  workerModelLabel,
} from '@friday/routing';
import {
  type ProjectRef,
  pcSetupGrants,
  setWorkerPreference,
  type WorkerPreference,
  workerPreference,
} from '@friday/sdk';
import type { FridayState, HarnessRecord, QuotaDecision, QuotaRoute, RunRouter } from '@friday/state';
import { checksVersion } from '@friday/verification';
import type { BenchmarkSnapshot } from './benchmark-refresh.js';
import type { Logger } from './log.js';

/**
 * Model routing in the daemon (ADR-0031's 2026-10-21 amendment): the model catalog, the typed static
 * role registry, human pins and hard constraints feed one pure decision, made for every new run
 * inside its transaction, and on request as a dry run.
 */
/** Where the models a host offers on this computer are kept (2026-12-03: Antigravity's `agy models`). */
export const HOST_MODELS_FILE = 'host-models.json';

export interface HostModels {
  /** Per host: the models it offered when last asked, with their labels, and when. */
  [host: string]: { models: { id: string; label: string }[]; seen_at: string };
}

/** A model id as a host lists it: no leading `-`, nothing that could become an option. */
const HOST_MODEL_ID = /^[a-z0-9][a-z0-9._:-]{0,99}$/i;

/** Saves what a host offers on this computer, for routing and pins (the agent launcher writes it). */
export function writeHostModels(
  privateDir: string,
  host: string,
  models: readonly { id: string; label: string }[],
  now: string,
): void {
  const file = path.join(privateDir, HOST_MODELS_FILE);
  let all: HostModels = {};
  try {
    all = JSON.parse(readFileSync(file, 'utf8')) as HostModels;
  } catch {
    all = {};
  }
  const clean = models
    .filter((m) => HOST_MODEL_ID.test(m.id))
    .slice(0, 50)
    .map((m) => ({ id: m.id, label: String(m.label ?? m.id).slice(0, 100) }));
  all[host] = { models: clean, seen_at: now };
  writeFileSync(
    file,
    `${JSON.stringify(all, null, 2)}
`,
  );
}

/** What hosts offered on this computer, as saved; empty when nothing was saved or it cannot be read. */
export function readHostModels(privateDir: string): HostModels {
  try {
    const v = JSON.parse(readFileSync(path.join(privateDir, HOST_MODELS_FILE), 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as HostModels) : {};
  } catch {
    return {};
  }
}

/** A time as a person reads it on this PC ("3:00 pm"; with the day when it is not today). */
export function clockTime(iso: string, now: string): string {
  const at = new Date(iso);
  const time = at
    .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    .replace(/\s?([AP])M$/i, (_m, h) => ` ${String(h).toLowerCase()}m`);
  const today = new Date(now);
  const sameDay =
    at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate();
  if (sameDay) return time;
  return `${at.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}, ${time}`;
}

/** What a task left from before says while Friday starts nothing for it by itself. */
export const FROM_BEFORE_TEXT =
  'it was left from before Friday started agents by itself, so Friday starts none for it unasked. Assign it to an agent to continue it, or cancel it';

const services = new WeakMap<FridayState, RoutingService>();

/** The routing of a project's state, for what holds only the state (the recovery of a quota stop). */
export function routingOf(state: FridayState): RoutingService | undefined {
  return services.get(state);
}

/** A connection that could take a task now, as "Choose another worker" offers it. */
export interface QuotaWorkerChoice {
  connection: string;
  connection_label: string;
  model: string | null;
  model_label: string | null;
  effort: TaskEffort | null;
  /** Present and true: work there is charged per use. */
  metered?: boolean;
}

export class RoutingService {
  readonly models: ModelRecord[];
  /** The saved host models' file as last read in (its time and size), so a change is read once. */
  #hostModelsAt = '';
  /** The ids added from the saved host models, replaced when the list changes. */
  readonly #hostModelIds = new Set<string>();
  readonly settings: RoutingSettings;
  /** Friday's candidates plus the project's `routing.role_candidates` extensions. */
  roleRegistry: RoleRegistry;
  /**
   * Whether work on a tool is charged per use on this PC (2026-12-05): one signed in with an API
   * key. The fallback on quota never goes to such a tool by itself. How a tool is signed in is read
   * where tools are started, not here, so whoever starts them says it; null: nobody has, and no
   * tool counts as charged.
   */
  meteredHost: ((host: string) => boolean) | null;
  #benchmarks: BenchmarkSnapshot | undefined;

  constructor(
    private readonly deps: {
      state: FridayState;
      project: ProjectRef;
      logger: Logger;
      privateDir?: string;
      env?: NodeJS.ProcessEnv;
      /** Whether work on a tool is charged per use (`meteredHost`, which may also be set later). */
      meteredHost?: (host: string) => boolean;
    },
  ) {
    this.meteredHost = deps.meteredHost ?? null;
    const catalog = loadModelCatalog();
    const r = deps.project.config.routing;
    // The Master Brain's local model is in the catalog too (plan M12.1), so the locality rule knows it.
    this.models = mergeModels(catalog.models, r.models as ModelRecordInput[], deps.project.config.master_brain);
    this.settings = {
      must_use_local: r.must_use_local,
      sensitive: r.sensitive,
    };
    this.roleRegistry = this.buildRoleRegistry(r.role_candidates);
    validateRoleRegistry(this.roleRegistry, this.models);
    this.refreshHostModels();
    services.set(deps.state, this);
    this.followQuotaPools();
  }

  /**
   * Where the quota pools that ran out on this PC are kept: `<stateDir>/routing`, the state folder
   * being the one this project's private folder sits in. Null without a private folder (a routing
   * made for a test of the decision alone): nothing is read or written then.
   */
  private poolsDir(): string | null {
    const dir = this.deps.privateDir;
    return dir ? path.join(path.dirname(path.dirname(dir)), 'routing') : null;
  }

  /** The pools out now on this PC, read anew at each decision (the file is a few lines). */
  quotaPools(): QuotaPools {
    const dir = this.poolsDir();
    return dir ? readQuotaPools(dir, this.deps.state.clock.now()) : {};
  }

  /**
   * Takes a tool's quota stop off this PC at its person's word ("Try again now"), whichever project
   * recorded it: a project that never saw the tool fail has no record of its own to lift, and the
   * tool would stay refused there until the entry ran out. True when an entry was there.
   */
  liftQuotaPool(host: string): boolean {
    const dir = this.poolsDir();
    if (!dir) return false;
    try {
      return clearQuotaPool(dir, quotaPool(host, null), this.deps.state.clock.now());
    } catch (err) {
      this.deps.logger.warn('the quota pools of this PC could not be updated', { message: (err as Error).message });
      return false;
    }
  }

  /**
   * Keeps the PC-wide file in step with what this project records (2026-12-05): a bench for a
   * used-up quota is written there with its reset, so every other project on this PC stops giving
   * that tool work until then; a bench its person lifts ("Try again now") takes it out. A quota
   * made by the test switch (its detail says "Simulated:") never leaves the project.
   */
  private followQuotaPools(): void {
    const dir = this.poolsDir();
    if (!dir) return;
    const { state, logger } = this.deps;
    state.transport.subscribe({ project_id: this.pid, types: ['readiness.recorded', 'readiness.invalidated'] }, (e) => {
      try {
        const now = state.clock.now();
        if (e.type === 'readiness.invalidated') {
          const p = e.payload as { host?: unknown; reason?: unknown };
          if (typeof p.host === 'string' && String(p.reason ?? '').startsWith('cleared by')) {
            clearQuotaPool(dir, quotaPool(p.host, null), now);
          }
          return;
        }
        const evidence = (e.payload as { evidence?: unknown }).evidence;
        for (const x of Array.isArray(evidence) ? evidence : []) {
          const v = x as { host?: unknown; stage?: unknown; status?: unknown; detail?: unknown; expires_at?: unknown };
          if (v.stage !== 'benched' || v.status !== 'failed' || typeof v.host !== 'string') continue;
          const detail = String(v.detail ?? '');
          if (!detail.startsWith('quota: ') || detail.startsWith('quota: Simulated:')) continue;
          if (typeof v.expires_at === 'string') recordQuotaPool(dir, quotaPool(v.host, null), v.expires_at, now);
        }
      } catch (err) {
        logger.warn('the quota pools of this PC could not be updated', { message: (err as Error).message });
      }
    });
  }

  /**
   * The models Antigravity offers on this computer (2026-12-03), added beside the catalog as the
   * agent launcher saved them from `agy models`: Google renames them, so Friday reads them from
   * Antigravity instead of naming them itself. A person may pick one for a kind of work. A model no
   * longer offered leaves the list; a pin of it is set aside on Antigravity, whose own choice runs
   * (`pinFallsBackWhenNotOffered`).
   */
  refreshHostModels(): void {
    const dir = this.deps.privateDir;
    if (!dir) return;
    let at = '';
    try {
      const st = statSync(path.join(dir, HOST_MODELS_FILE));
      at = `${st.mtimeMs}:${st.size}`;
    } catch {
      return;
    }
    if (at === this.#hostModelsAt) return;
    this.#hostModelsAt = at;
    for (let i = this.models.length - 1; i >= 0; i--) {
      if (this.#hostModelIds.has((this.models[i] as ModelRecord).id)) this.models.splice(i, 1);
    }
    this.#hostModelIds.clear();
    const saved = readHostModels(dir).antigravity;
    for (const m of Array.isArray(saved?.models) ? saved.models : []) {
      if (typeof m?.id !== 'string' || !HOST_MODEL_ID.test(m.id) || this.models.some((x) => x.id === m.id)) continue;
      this.#hostModelIds.add(m.id);
      this.models.push({
        ...ModelRecordInput.parse({
          id: m.id,
          provider: 'google',
          vendors: ['antigravity'],
          local: false,
          notes: `${typeof m.label === 'string' ? m.label.slice(0, 100) : m.id}: offered by Antigravity on this computer`,
        }),
        source: 'project',
      });
    }
  }

  buildRoleRegistry(extensions: Readonly<Record<string, readonly ProjectRoleCandidate[]>>): RoleRegistry {
    const snapshot = this.#benchmarks;
    const base = snapshot?.version
      ? withBenchmarkResults(
          ROLE_REGISTRY_SOURCE,
          snapshot.results,
          `${ROLE_REGISTRY_SOURCE.version}+${snapshot.version}`,
        )
      : ROLE_REGISTRY_SOURCE;
    return withProjectRoleCandidates(base, extensions);
  }

  applyBenchmarks(snapshot: BenchmarkSnapshot): void {
    const previous = this.#benchmarks;
    this.#benchmarks = snapshot;
    try {
      const next = this.buildRoleRegistry(this.deps.project.config.routing.role_candidates);
      validateRoleRegistry(next, this.models);
      this.roleRegistry = next;
    } catch (error) {
      this.#benchmarks = previous;
      throw error;
    }
  }

  benchmarkReport() {
    const registry = this.roleRegistry;
    const efforts = ['low', 'medium', 'high'] as const satisfies readonly TaskEffort[];
    const roles = Object.values(registry.roles).map(({ role, candidates }) => ({
      role,
      matches: candidates
        .filter((candidate) => candidate.benchmark_results?.length)
        .map((candidate) => ({
          model: candidate.model,
          harness: candidate.harness,
          shipped_rank: candidate.rank,
          evidence: candidate.benchmark_results,
        })),
      rank_changes: efforts.flatMap((effort) =>
        benchmarkOrder(candidates, role, effort).flatMap((candidate) => {
          const original = candidates.find(
            (entry) => entry.model === candidate.model && entry.harness === candidate.harness,
          );
          return original && original.rank !== candidate.rank
            ? [
                {
                  effort,
                  model: candidate.model,
                  harness: candidate.harness,
                  from: original.rank,
                  to: candidate.rank,
                  source: candidate.benchmark?.source ?? null,
                },
              ]
            : [];
        }),
      ),
    }));
    return { registry_version: registry.version, sources: this.#benchmarks?.sources ?? [], roles };
  }

  private get pid() {
    return this.deps.project.project_id;
  }

  /** The pins in force now. */
  pins(): RoutingPin[] {
    return this.deps.state.q.routingPins(this.pid, this.deps.state.clock.now());
  }

  /**
   * What this PC's setup and sign-ins close to a decision (2026-12-05), read anew each time so a
   * switch turned off in PC setup holds for the next decision of a Friday that is already running:
   * a connection its person turned off is never used (`setup.disabled`), as the primary, the
   * fallback or a choice offered; and a tool charged per use is never the fallback Friday finds by
   * itself. With no setup file and no charged tool nothing is added, and a decision is as before.
   */
  private machineLimits(): Pick<RouteInput, 'excludeHost' | 'meteredHost'> {
    const off = pcSetupGrants(this.deps.env).disabled;
    const metered = this.meteredHost;
    // A tool whose quota ran out in any project on this PC is out for all of them until its reset.
    const pools = this.quotaPools();
    const out = Object.keys(pools).length > 0;
    return {
      ...(off.length || out
        ? {
            excludeHost: (host: string, model: string | null) =>
              off.includes(host) ? 'setup.disabled' : pools[quotaPool(host, model)] ? 'quota.exhausted' : null,
          }
        : {}),
      ...(metered ? { meteredHost: (host: string) => metered(host) } : {}),
    };
  }

  /**
   * Why this PC gives a connection no work now, whatever this project has seen of it: turned off
   * in PC setup (`setup.disabled`), or its quota is out on this PC (`quota.exhausted`). Null: neither.
   */
  closedNow(connection: string, model: string | null = null): string | null {
    return this.machineLimits().excludeHost?.(connection, model) ?? null;
  }

  /** The connections turned off in this PC's setup, read anew: the ones `closedNow` calls `setup.disabled`. */
  turnedOff(): string[] {
    return pcSetupGrants(this.deps.env).disabled;
  }

  preview() {
    this.refreshHostModels();
    return previewWorkerRoutes({
      models: this.models,
      settings: this.settings,
      pins: this.pins(),
      role_registry: this.roleRegistry,
      personalPreference: (role) => workerPreference(role, this.deps.env),
      readiness: (host, model) => this.deps.state.readiness.assess(this.pid, host, model),
      ...this.machineLimits(),
    });
  }

  savePreference(role: string, preference: WorkerPreference): void {
    this.refreshHostModels();
    if (preference.model && !this.models.some((entry) => entry.id === preference.model && entry.vendors.length)) {
      throw new FridayError('invalid_request', 'Choose a model from the list that an agent can run.');
    }
    // A fallback the person names is one route: a model Friday knows, through a tool that runs it.
    // One that cannot exist is refused here, instead of being saved and shown as "No fallback available".
    const fallback = preference.fallback;
    if (fallback?.mode === 'route') {
      const model = this.models.find((entry) => entry.id === fallback.model);
      if (!model) {
        throw new FridayError(
          'invalid_request',
          `Friday doesn’t know a model called "${fallback.model}". Choose a fallback from the list.`,
        );
      }
      if (!model.vendors.includes(fallback.connection)) {
        throw new FridayError(
          'invalid_request',
          `${connectionLabel(fallback.connection)} can’t run ${workerModelLabel(model.id)}. Choose a fallback from the list.`,
        );
      }
    }
    setWorkerPreference(role, preference, this.deps.env);
  }

  /** The checks that judge each type of task now, as versions: outcomes under others are another cohort. */
  checksVersion = (kind: string): string => checksVersion(this.deps.project.config.verification.checks, kind);

  private input(task: TaskView, harness: HarnessRecord | null, assigned = false): RouteInput {
    this.refreshHostModels();
    const caps = (harness?.capabilities ?? {}) as {
      models?: unknown;
      model_control?: unknown;
      effort_control?: unknown;
    };
    const declared = Array.isArray(caps.models) ? caps.models.filter((m): m is string => typeof m === 'string') : null;
    return {
      task,
      vendor: harness?.vendor ?? null,
      harness_models: declared,
      model_control: caps.model_control === 'set' ? 'set' : 'none',
      ...(caps.effort_control === 'task' ? { effort_control: 'task' as const } : {}),
      observed_model: harness?.observed_model ?? null,
      models: this.models,
      settings: this.settings,
      pins: this.pins(),
      personalPreference: (role) => workerPreference(role, this.deps.env),
      ...this.chosenEffort(task),
      role_registry: this.roleRegistry,
      // What this machine has seen of the host and model (ADR-0035 §2): filters, never reorders.
      readiness: (host, model) => this.deps.state.readiness.assess(this.pid, host, model),
      // A person gave the task to this agent: the ranking chooses its model, not whether it runs there.
      ...(assigned ? { assigned_by_human: true } : {}),
      ...this.machineLimits(),
    };
  }

  /**
   * The effort the person chose for this one task's message in a conversation ("High effort" in
   * the reply box). It was kept on the message and shown there while routing never read it; the
   * model of the same choice is the task's routing pin.
   */
  private chosenEffort(task: TaskView): Pick<RouteInput, 'chosen_effort'> {
    const chosen = this.deps.state.conversations.pickOfGoal(this.pid, task.goal_id)?.effort;
    return chosen === 'low' || chosen === 'medium' || chosen === 'high' ? { chosen_effort: chosen } : {};
  }

  /**
   * The decision for an input, with a reason a person can act on where the only thing in the way
   * is that the session's own tool is turned off in this PC's setup: the ranking's own words for it
   * ("no dispatchable candidate for role …") name neither the switch nor where it is.
   */
  private decide(input: RouteInput): RoutingDecision {
    const decision = decideRoute(input);
    const closed = decision.blocked && input.vendor ? (input.excludeHost?.(input.vendor, null) ?? null) : null;
    if (!closed || !input.vendor) return decision;
    const { excludeHost: _off, ...open } = input;
    if (decideRoute(open).blocked) return decision;
    const tool = connectionLabel(input.vendor);
    if (closed === 'quota.exhausted') {
      // Its quota ran out, here or in another project on this PC: the same sign-in, the same quota.
      const until = this.quotaPools()[quotaPool(input.vendor, null)]?.until;
      const back = until ? `, and is back at ${clockTime(until, this.deps.state.clock.now())}` : '';
      return {
        ...decision,
        reason: `${tool} reached its usage limit on this computer${back}. Friday assigns it no work until then.`,
      };
    }
    return {
      ...decision,
      reason: `${tool} is turned off in Friday’s setup on this computer, so Friday assigns it no work. Turn it on there, or assign this task to another agent.`,
    };
  }

  /**
   * The decision for a task on one session (2026-12-05). A task that moves to a route after its
   * tool reached its quota starts on that route's connection and nowhere else, whoever asks: the
   * coordinator's pick, a worker that claims it, a reservation that ran out. Only its person
   * giving it to an agent themselves is another choice. There it runs the model that was shown,
   * where the session can run it.
   */
  private decideRun(
    task: TaskView,
    harness: HarnessRecord,
    assigned: boolean,
  ): { input: RouteInput; decision: RoutingDecision; move: QuotaDecision | null } {
    const input = this.input(task, harness, assigned);
    // Work left from before Friday started workers by itself goes to no worker Friday pushes work
    // to until its person acts on it: a worker started for a new request would take it first,
    // being older. Their own window's session, and an agent they give it to, may take it.
    if (!assigned && harness.attach_mode === 'spawn' && this.deps.state.heldForPerson?.(task)) {
      const plain = this.decide(input);
      return {
        input,
        move: null,
        decision: {
          ...plain,
          model: null,
          binding: false,
          blocked: true,
          source: 'none',
          reason: `This task doesn’t start by itself. ${FROM_BEFORE_TEXT.charAt(0).toUpperCase()}${FROM_BEFORE_TEXT.slice(1)}.`,
          reason_codes: [...plain.reason_codes, 'worker.from_before'],
        },
      };
    }
    const held = assigned ? null : this.deps.state.quota.decisionOf(this.pid, task.task_id);
    const move = held?.action === 'route' && held.to ? held : null;
    const plain = this.decide(input);
    if (held && !move) {
      // Its person is asked what it does next, or it waits for its own tool: until the answer or
      // the reset nobody starts it by itself, or it would run on a route nobody chose.
      const tool = connectionLabel(held.host);
      return {
        input,
        move: null,
        decision: {
          ...plain,
          model: null,
          binding: false,
          blocked: true,
          source: 'none',
          reason:
            held.action === 'ask'
              ? `${tool} reached its usage limit, and Friday asked you what this task does next. It needs your answer.`
              : `${tool} reached its usage limit, and this task is waiting for it to be back.`,
          reason_codes: [...plain.reason_codes, 'quota.reserved'],
        },
      };
    }
    if (!move) return { input, decision: plain, move: null };
    const to = move.to as QuotaRoute;
    if (harness.vendor !== to.connection) {
      return {
        input,
        move,
        decision: {
          ...plain,
          model: null,
          binding: false,
          blocked: true,
          source: 'none',
          reason: `${connectionLabel(move.host)} reached its usage limit, and this task is kept for ${connectionLabel(to.connection)}, which continues it.`,
          reason_codes: [...plain.reason_codes, 'quota.reserved'],
        },
      };
    }
    const marked = (d: RoutingDecision): RoutingDecision =>
      d.blocked ? d : { ...d, reason_codes: [...d.reason_codes, 'quota.fallback'] };
    if (to.model && (plain.blocked || plain.model !== to.model)) {
      const mine = input.personalPreference;
      const shown = this.decide({
        ...input,
        personalPreference: (role) => ({ model: to.model, effort: to.effort ?? mine?.(role)?.effort ?? null }),
      });
      if (!shown.blocked) return { input, decision: marked(shown), move };
    }
    return { input, decision: marked(plain), move };
  }

  /**
   * The fallback on quota of a decision as it stands now, which the run keeps (`quota_fallback`):
   * the same resolver as the previews, from the same input, with this PC's limits and charged
   * tools. A task that already moved once has none: Friday asks before it moves again.
   */
  private frozen(task: TaskView, input: RouteInput, decision: RoutingDecision): FrozenQuotaFallback | null {
    if (decision.blocked) return null;
    try {
      if (task.task_id && this.deps.state.quota.transferred(this.pid, task.task_id)) {
        return {
          kind: 'none',
          reason: 'This task already moved once after a usage limit. Friday asks you before it moves again.',
        };
      }
      const role = decision.role ? canonicalRole(decision.role, this.roleRegistry) : null;
      const choice = role ? (input.personalPreference?.(role)?.fallback ?? null) : null;
      return freezeQuotaFallback(quotaFallback(input, decision, choice));
    } catch (e) {
      this.deps.logger.warn('the fallback on quota of a route could not be worked out', {
        task_id: task.task_id,
        message: (e as Error).message,
      });
      return null;
    }
  }

  /** The stopped attempt a task moves on from, for the next attempt's receipt when no bench names it. */
  private failoverOf(move: QuotaDecision): FailoverFrom {
    const run = this.deps.state.q.findRun(move.run_id);
    return {
      run_id: move.run_id,
      host: move.host,
      model: run?.model_observed ?? run?.model_requested ?? null,
      kind: 'quota',
      detail: null,
      bench_until: move.until,
      ...(move.simulated ? { simulated: true } : {}),
    };
  }

  /** One dry run in which only `connection` may take the work, and nothing of the pool that ran out. */
  private onConnection(input: RouteInput, pool: string, connection: string): RoutingDecision {
    const off = input.excludeHost;
    const mine = input.personalPreference;
    return decideRoute({
      ...input,
      // The person's model for this type of task is their primary's; their effort is for the type of task.
      personalPreference: (role) => ({ model: null, effort: mine?.(role)?.effort ?? null }),
      excludeHost: (host, model) =>
        off?.(host, model) ??
        (quotaPool(host, model) === pool
          ? 'quota.same_pool'
          : host === connection
            ? null
            : 'fallback.other_connection'),
    });
  }

  /**
   * Whether a task can go on with one route now, after its tool `from` reached its quota: the
   * re-check of the pair frozen on the attempt, made when the quota is met (2026-12-05). The route
   * must still be allowed by this PC's setup, ready, on another quota than the one that ran out,
   * not out itself, and not charged per use unless its person named it (`named`, or the frozen
   * pair's own `metered`). It answers that route or the reason it cannot be used, never another.
   */
  fallbackNow(
    taskId: string,
    from: { host: string; model: string | null },
    route: { connection: string; model: string | null; metered?: boolean | undefined },
    named = false,
  ): { ok: true; route: QuotaRoute } | { ok: false; reason: string } {
    const task = this.deps.state.q.task(this.pid, taskId);
    const input = this.input(task, null);
    const tool = connectionLabel(route.connection);
    if (!named && !route.metered && input.meteredHost?.(route.connection)) {
      return {
        ok: false,
        reason: `${tool} is charged per use now, and Friday moves work there only when you choose it.`,
      };
    }
    if (!route.model) {
      const d = this.onConnection(input, quotaPool(from.host, from.model), route.connection);
      return d.blocked || d.selected_harness !== route.connection
        ? { ok: false, reason: `${tool} can’t run this task now.` }
        : { ok: true, route: { connection: route.connection, model: d.model, effort: d.effort } };
    }
    const primary = { blocked: false, selected_harness: from.host, model: from.model } as RoutingDecision;
    const found = quotaFallback(input, primary, { mode: 'route', model: route.model, connection: route.connection });
    if (found.kind === 'route') {
      return { ok: true, route: { connection: found.connection, model: found.model, effort: found.effort } };
    }
    return { ok: false, reason: found.kind === 'none' ? found.reason : `${tool} can’t run this task now.` };
  }

  /**
   * The connections that could take a task now, after its tool `from` reached its quota: what
   * "Choose another worker" offers. One per tool, each with the model it would run; a tool charged
   * per use is listed and says so, since choosing it is its person's own decision.
   */
  workerChoices(taskId: string, from: { host: string; model: string | null }): QuotaWorkerChoice[] {
    const task = this.deps.state.q.task(this.pid, taskId);
    const input = this.input(task, null);
    const pool = quotaPool(from.host, from.model);
    const connections = [...new Set(this.models.flatMap((m) => m.vendors))].sort();
    const out: QuotaWorkerChoice[] = [];
    for (const connection of connections) {
      if (quotaPool(connection, null) === pool) continue;
      const d = this.onConnection(input, pool, connection);
      if (d.blocked || d.selected_harness !== connection) continue;
      out.push({
        connection,
        connection_label: connectionLabel(connection),
        model: d.model,
        model_label: d.model ? workerModelLabel(d.model) : null,
        effort: d.effort,
        ...(input.meteredHost?.(connection) ? { metered: true } : {}),
      });
    }
    return out;
  }

  /**
   * `GET readiness` (ADR-0035 §1, §3): every host the ranking names and every host seen here, each
   * with its host-level verdict and one per model the ranking names for it, as of now.
   */
  readinessReport(): ReadinessReport {
    const { state } = this.deps;
    const checked_at = state.clock.now();
    const live = state.q.liveHarnessesByVendor(this.pid, checked_at);
    // host -> model -> the roles that rank it there.
    const named = new Map<string, Map<string, { role: string; rank: number }[]>>();
    for (const role of Object.values(this.roleRegistry.roles)) {
      for (const c of role.candidates) {
        const models = named.get(c.harness) ?? new Map<string, { role: string; rank: number }[]>();
        models.set(c.model, [...(models.get(c.model) ?? []), { role: role.role, rank: c.rank }]);
        named.set(c.harness, models);
      }
    }
    const seen = new Set(state.q.readinessEvidence(this.pid, { all: true }).map((e) => e.host));
    const hosts = [...new Set([...named.keys(), ...live.keys(), ...seen])].sort();
    // A tool whose quota ran out in another project on this PC gets no work here either
    // (`machineLimits`): the report says so, with its time, instead of showing it ready.
    const pools = this.quotaPools();
    const assess = (host: string, model: string | null): ReadinessAssessmentView => {
      const roles = model === null ? [] : (named.get(host)?.get(model) ?? []);
      const a = state.readiness.assess(this.pid, host, model, checked_at);
      const pool = pools[quotaPool(host, model)];
      if (!pool || a.blocking?.stage === 'benched') return { ...a, roles };
      const reason = `${connectionLabel(host)} reached its usage limit on this computer, and is back at ${clockTime(pool.until, checked_at)}`;
      const benched = {
        stage: 'benched',
        status: 'failed',
        checked_at: pool.recorded_at,
        expires_at: pool.until,
        source: 'this PC',
        detail: 'quota: reached in another project on this PC',
      };
      return {
        ...a,
        stages: a.stages.map((x) =>
          x.stage === 'benched'
            ? benched
            : x.stage === 'dispatchable'
              ? { ...x, status: 'failed', detail: a.blocking ? x.detail : reason }
              : x,
        ),
        dispatchable: false,
        blocking: a.blocking ?? { stage: 'benched', status: 'failed' },
        bench_until: pool.until,
        reason: a.blocking ? a.reason : reason,
        roles,
      };
    };
    return {
      checked_at,
      hosts: hosts.map((host) => ({
        host,
        live: (live.get(host) ?? 0) > 0,
        sessions: live.get(host) ?? 0,
        ranked: named.has(host),
        assessments: [assess(host, null), ...[...(named.get(host)?.keys() ?? [])].sort().map((m) => assess(host, m))],
      })),
    };
  }

  /** The router the state calls for every new run (ADR-0031 §6). */
  readonly router: RunRouter = ({ task, harness, assigned }) => {
    const { input, decision, move } = this.decideRun(task, harness, assigned === true);
    if (decision.blocked) {
      this.deps.logger.info('routing blocked the run', { task_id: task.task_id, reason: decision.reason });
      return { decision: { ...decision } };
    }
    // The pair is frozen here, with the route: what the task does at a quota is what was shown.
    return {
      decision: {
        ...decision,
        quota_fallback: this.frozen(task, input, decision),
        ...(move ? { failover_from: this.failoverOf(move) } : {}),
      },
    };
  };

  /**
   * How well the model routing would run on an agent's harness fits a task, and its cost relative to
   * the dearest model Friday knows (ADR-0031 §9): what delegation weighs. With registry dispatch,
   * fit is the candidate's rank preference; a human pin is fully preferred.
   */
  fitFor(
    task: TaskView,
    agentId: string,
  ): { fit: number; cost: number; cost_class: CostClass | null; blocked?: string } | null {
    const agent = this.deps.state.q.findAgent(agentId);
    const harness = agent?.harness_id ? this.deps.state.q.findHarness(agent.harness_id) : undefined;
    if (!agent || !harness) return null;
    const d = this.decideRun(task, harness, false).decision;
    // The agent's cost class (plan M13.3): as its harness declared it, else its model's.
    const declared = CostClass.safeParse((harness.capabilities as { cost_class?: unknown } | null)?.cost_class);
    // An agent whose route blocks the task has no class for it: it cannot take it (review of M13).
    if (d.blocked) return { fit: 0, cost: 0, cost_class: null, blocked: d.reason };
    const chosen = d.candidates.find((c) => c.model === d.model);
    const model = this.models.find((m) => m.id === d.model);
    const dearest = Math.max(0, ...this.models.map((m) => (m.price ? (m.price.input + m.price.output) / 2 : 0)));
    const cost = model?.price && dearest > 0 ? (model.price.input + model.price.output) / 2 / dearest : 0;
    return {
      fit: chosen?.fit ?? (d.model ? 1 : 0),
      cost: Math.round(cost * 1000) / 1000,
      cost_class: declared.success ? declared.data : d.model ? modelCostClass(model) : 'standard',
    };
  }

  /**
   * Where a task could run if a person gave it to an agent now: every connected agent that may take
   * work, with whether it would start there and on which model. What the card of a task routing
   * does not let start offers as "Run it on …" (2026-11-17); nothing is recorded.
   */
  offers(taskId: string): RoutingOfferView[] {
    const { state } = this.deps;
    const task = state.q.task(this.pid, taskId);
    const now = state.clock.now();
    const out: RoutingOfferView[] = [];
    for (const agent of state.q.agents(this.pid)) {
      const harness = agent.harness_id ? state.q.findHarness(agent.harness_id) : undefined;
      if (!harness || agent.shadow || harness.shadow) continue;
      if (typeof harness.capabilities?.pilot_task_id === 'string' && harness.capabilities.pilot_task_id !== taskId)
        continue;
      if (!state.q.isHarnessLive(harness.harness_id, now)) continue;
      // A session below the project's enforcement requirement takes no work at all.
      const readiness = state.antigravityReadiness(harness, now);
      if (readiness ? readiness.code !== 'ready' : state.enforcementGap(harness) !== null) continue;
      const d = this.decideRun(task, harness, true).decision;
      out.push({
        agent_key: agent.agent_key,
        host: harness.vendor,
        attach_mode: harness.attach_mode,
        free: agent.status === 'AVAILABLE' && !agent.current_task_id,
        blocked: d.blocked,
        model: d.model,
        reason: d.reason,
      });
    }
    // What would start first: not blocked, then free, then by name.
    return out.sort(
      (a, b) =>
        Number(a.blocked) - Number(b.blocked) ||
        Number(b.free) - Number(a.free) ||
        a.agent_key.localeCompare(b.agent_key),
    );
  }

  /**
   * What routing would choose for a task now, on any harness (a dry run; nothing is recorded).
   * `without` leaves hosts out of it, each with the reason code it gives (whoever starts workers
   * asks what would be chosen among the tools it may start).
   */
  explain(taskId: string, opts: { without?: (host: string) => string | null } = {}): RoutingDecision {
    const task = this.deps.state.q.task(this.pid, taskId);
    const input = this.input(task, null);
    const { without } = opts;
    // A task that moves after a quota goes to the connection kept for it and nowhere else.
    const move = this.deps.state.quota.transferOf(this.pid, taskId);
    const off = input.excludeHost;
    const full: RouteInput =
      without || move
        ? {
            ...input,
            excludeHost: (host, model) =>
              off?.(host, model) ??
              (move?.to && host !== move.to.connection ? 'quota.reserved' : null) ??
              without?.(host) ??
              null,
          }
        : input;
    const decision = this.decide(full);
    // What whoever starts workers asks is which tool, not the pair.
    if (without) return decision;
    // The effective pair before the task runs: its route and its fallback on quota together.
    return { ...decision, quota_fallback: this.frozen(task, full, decision) };
  }
}
