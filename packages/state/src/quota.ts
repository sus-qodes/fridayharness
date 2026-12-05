import type { Actor } from '@friday/protocol';
import { RATE_LIMIT_BENCH_MS } from './readiness.js';
import type { FridayState } from './service.js';

/** The quota failure a task's latest attempt ended with. */
export interface QuotaFailure {
  task_id: string;
  run_id: string;
  attempt: number;
  /** The tool whose quota ran out, and the model the attempt ran. */
  host: string;
  model: string | null;
  /** When it was reported, and when the quota is back (the host's reset time, else 30 minutes on). */
  at: string;
  until: string;
  /** Made by Friday's test switch, not by the host (its message starts "Simulated:"). */
  simulated: boolean;
  message: string;
}

/** The route a task moves to after a quota. */
export interface QuotaRoute {
  connection: string;
  model: string | null;
  effort: 'low' | 'medium' | 'high' | null;
}

/**
 * What Friday decided for a task whose attempt reached its tool's quota: it goes on with one named
 * route (`route`), it waits for the tool to be back (`wait`), or its person was asked (`ask`).
 */
export interface QuotaDecision {
  task_id: string;
  /** The attempt that reached the quota. */
  run_id: string;
  action: 'route' | 'wait' | 'ask';
  /**
   * `route`: where the task goes, and who chose it: the pair shown before it ran (`pair`), its
   * person (`person`), or nobody, it goes back to its own tool after the wait (`reset`).
   */
  to: QuotaRoute | null;
  by: 'pair' | 'person' | 'reset';
  host: string;
  until: string;
  simulated: boolean;
  reason: string;
  at: string;
}

/** How many decisions one read of a task's history takes. */
const DECISIONS_PAGE = 500;
/** The recovery actions with which a person takes a task back for whoever is free. */
const FREEING = new Set(['reassign', 'restart']);

const decisionOfEvent = (e: { payload: unknown; occurred_at: string }): QuotaDecision => ({
  ...(e.payload as Omit<QuotaDecision, 'at'>),
  at: e.occurred_at,
});

/**
 * What a used-up quota does to a task (2026-12-05), kept as events of the task and read from them:
 * the failure is the attempt's own fatal error (`agent.event` with a `quota` failure), and each
 * decision about it is a `quota.decided` observation. Nothing here is a row, so a replay rebuilds
 * it, and a daemon that restarts in the middle of a transfer reads where it stood.
 */
export class QuotaService {
  constructor(private readonly state: FridayState) {}

  /** The quota failure the task's latest attempt ended with; null when it ended any other way. */
  failureOf(projectId: string, taskId: string): QuotaFailure | null {
    const run = this.state.q.runs(taskId).at(-1);
    if (!run) return null;
    const events = this.state.store.readByRef(projectId, 'run', run.run_id, {
      types: ['agent.event'],
      desc: true,
      limit: 100,
    });
    for (const e of events) {
      const p = e.payload as {
        run_id?: string;
        event_type?: string;
        fatal?: boolean;
        message?: string;
        failure?: { kind?: string; retry_after_s?: number };
      };
      if (p.run_id !== run.run_id || p.event_type !== 'error' || p.fatal !== true) continue;
      if (p.failure?.kind !== 'quota') return null;
      const wait = typeof p.failure.retry_after_s === 'number' ? p.failure.retry_after_s * 1000 : RATE_LIMIT_BENCH_MS;
      const message = String(p.message ?? '');
      return {
        task_id: taskId,
        run_id: run.run_id,
        attempt: run.attempt,
        host: this.state.q.findHarness(run.harness_id)?.vendor ?? 'unknown',
        model: run.model_observed ?? run.model_requested ?? null,
        at: e.occurred_at,
        until: new Date(Date.parse(e.occurred_at) + wait).toISOString(),
        simulated: message.startsWith('Simulated:'),
        message,
      };
    }
    return null;
  }

  /**
   * Every decision made for the task's quota stops, oldest first: all of them, read page by page
   * (a task that waits for its tool again and again gathers more than one read returns).
   */
  decisions(projectId: string, taskId: string): QuotaDecision[] {
    const out: QuotaDecision[] = [];
    let after = 0;
    for (;;) {
      const page = this.state.store.readByRef(projectId, 'task', taskId, {
        types: ['quota.decided'],
        after,
        limit: DECISIONS_PAGE,
      });
      for (const e of page) out.push(decisionOfEvent(e));
      const last = page.at(-1);
      if (!last || page.length < DECISIONS_PAGE) return out;
      after = last.sequence;
    }
  }

  /**
   * The decision in force: the newest one about the task's latest attempt that ran, read by that
   * attempt so no number of older ones hides it. An attempt that is only being made (routing
   * decides for it at this moment) or that its worker declined is not one: a task that moves after
   * a quota stays kept for its route until work starts there. A person's own word about the task
   * that is newer ends it: they took the task back with a recovery action ("reassign", "restart"),
   * or they keep it for an agent they chose. The task is then theirs, and nothing here holds it.
   */
  decisionOf(projectId: string, taskId: string): QuotaDecision | null {
    const run = this.state.q
      .runs(taskId)
      .findLast((r) => r.status !== 'DECLINED' && !(r.status === 'STARTING' && !r.routing_decision_id));
    if (!run) return null;
    const [newest] = this.state.store.readByRef(projectId, 'run', run.run_id, {
      types: ['quota.decided'],
      desc: true,
      limit: 1,
    });
    if (!newest) return null;
    const task = this.state.q.findTask(projectId, taskId);
    if (task?.status === 'READY' && task.reserved_by === 'human') return null;
    const freed = this.state.store
      .readByRef(projectId, 'task', taskId, { types: ['recovery.performed'], after: newest.sequence })
      .some((e) => e.actor.kind === 'human' && FREEING.has(String((e.payload as { action?: unknown }).action)));
    return freed ? null : decisionOfEvent(newest);
  }

  /**
   * Where the task must go next: it was moved to a route after a quota and no attempt has started
   * there yet. While this holds, routing lets it start on that connection only.
   */
  transferOf(projectId: string, taskId: string): (QuotaDecision & { to: QuotaRoute }) | null {
    const d = this.decisionOf(projectId, taskId);
    return d?.action === 'route' && d.to ? (d as QuotaDecision & { to: QuotaRoute }) : null;
  }

  /**
   * Whether the task already moved to another route once after a quota: by the pair that was shown
   * for it, or to the worker its person chose in the quota question. Either is its one move, so
   * the attempt on that route keeps no further fallback and its quota asks. Going back to its own
   * tool after a wait (`reset`) is not a move.
   */
  transferred(projectId: string, taskId: string): boolean {
    return this.decisions(projectId, taskId).some((d) => d.action === 'route' && d.by !== 'reset');
  }

  record(projectId: string, actor: Actor, d: Omit<QuotaDecision, 'at'>): void {
    this.state.recordObservation(projectId, actor, 'quota.decided', { ...d }, [
      { kind: 'task', id: d.task_id },
      { kind: 'run', id: d.run_id },
    ]);
  }
}
