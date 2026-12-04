import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  CostClass,
  FridayError,
  type ReadinessAssessmentView,
  type ReadinessReport,
  type RoutingOfferView,
  type TaskView,
} from '@friday/protocol';
import {
  benchmarkOrder,
  decideRoute,
  loadModelCatalog,
  type ModelRecord,
  ModelRecordInput,
  mergeModels,
  modelCostClass,
  type ProjectRoleCandidate,
  previewWorkerRoutes,
  ROLE_REGISTRY_SOURCE,
  type RoleRegistry,
  type RouteInput,
  type RoutingDecision,
  type RoutingPin,
  type RoutingSettings,
  type TaskEffort,
  validateRoleRegistry,
  withBenchmarkResults,
  withProjectRoleCandidates,
} from '@friday/routing';
import { type ProjectRef, setWorkerPreference, type WorkerPreference, workerPreference } from '@friday/sdk';
import type { FridayState, HarnessRecord, RunRouter } from '@friday/state';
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

export class RoutingService {
  readonly models: ModelRecord[];
  /** The saved host models' file as last read in (its time and size), so a change is read once. */
  #hostModelsAt = '';
  /** The ids added from the saved host models, replaced when the list changes. */
  readonly #hostModelIds = new Set<string>();
  readonly settings: RoutingSettings;
  /** Friday's candidates plus the project's `routing.role_candidates` extensions. */
  roleRegistry: RoleRegistry;
  #benchmarks: BenchmarkSnapshot | undefined;

  constructor(
    private readonly deps: {
      state: FridayState;
      project: ProjectRef;
      logger: Logger;
      privateDir?: string;
      env?: NodeJS.ProcessEnv;
    },
  ) {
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

  preview() {
    this.refreshHostModels();
    return previewWorkerRoutes({
      models: this.models,
      settings: this.settings,
      pins: this.pins(),
      role_registry: this.roleRegistry,
      personalPreference: (role) => workerPreference(role, this.deps.env),
      readiness: (host, model) => this.deps.state.readiness.assess(this.pid, host, model),
    });
  }

  savePreference(role: string, preference: WorkerPreference): void {
    this.refreshHostModels();
    if (preference.model && !this.models.some((entry) => entry.id === preference.model && entry.vendors.length)) {
      throw new FridayError('invalid_request', 'Choose a registry model with a worker connection');
    }
    setWorkerPreference(role, preference, this.deps.env);
  }

  /** The checks that judge each kind of task now, as versions: outcomes under others are another cohort. */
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
      role_registry: this.roleRegistry,
      // What this machine has seen of the host and model (ADR-0035 §2): filters, never reorders.
      readiness: (host, model) => this.deps.state.readiness.assess(this.pid, host, model),
      // A person gave the task to this agent: the ranking chooses its model, not whether it runs there.
      ...(assigned ? { assigned_by_human: true } : {}),
    };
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
    const assess = (host: string, model: string | null): ReadinessAssessmentView => ({
      ...state.readiness.assess(this.pid, host, model, checked_at),
      roles: model === null ? [] : (named.get(host)?.get(model) ?? []),
    });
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
    const decision = decideRoute(this.input(task, harness, assigned === true));
    if (decision.blocked) {
      this.deps.logger.info('routing blocked the run', { task_id: task.task_id, reason: decision.reason });
    }
    return { decision: { ...decision } };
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
    const d = decideRoute(this.input(task, harness));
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
      const d = decideRoute(this.input(task, harness, true));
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

  /** What routing would choose for a task now, on any harness (a dry run; nothing is recorded). */
  explain(taskId: string): RoutingDecision {
    const task = this.deps.state.q.task(this.pid, taskId);
    return decideRoute(this.input(task, null));
  }
}
