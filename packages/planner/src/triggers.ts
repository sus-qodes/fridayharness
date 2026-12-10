import type { EscalationReason } from './escalate.js';

/**
 * When the Master Brain acts (spec Part 03 §4, §12): it is invoked by events, never runs
 * continuously, and most reactions need no model call. This table is the whole policy.
 *
 * Coordination actions (`ready_dependents`, `check_goal`, `delegate`, `release_lost`) only say
 * that coordination is due: the Master Brain derives them from the current state on every pass,
 * so none can be lost (review F05). The others become durable jobs.
 *
 * A request started directly (Ask, Do; `TriggerFacts.direct`) has no plan a planner wrote, so no
 * row leads to a model call for it: a failed task goes back to its agent, a cancelled task and an
 * answered question plan nothing. Only a person's own request for a plan reaches the planner.
 */

export type BrainAction =
  | { kind: 'plan'; goal_id: string }
  | { kind: 'auto_approve'; plan_id: string; version: number }
  | { kind: 'ready_dependents'; task_id: string }
  | { kind: 'check_goal'; goal_id: string }
  | { kind: 'delegate' }
  | {
      kind: 'replan';
      goal_id: string;
      reason: string;
      task_id: string | null;
      /** Replace a proposal that is still waiting (a human answered the question it asked). */
      force?: boolean;
      /** The escalation whose answer this revision takes into account. */
      escalation_id?: string;
    }
  | { kind: 'after_rejection'; goal_id: string; plan_id: string; version: number; note: string | null }
  | { kind: 'classify_role'; goal_id: string | null; task_id: string; decision_id: string }
  | { kind: 'escalate'; goal_id: string | null; task_id: string | null; reason: EscalationReason; detail: string }
  /**
   * A failed task goes back to its agent with verification's note (bounded by the failure limit):
   * without a planner, and always for a request started directly, which has no plan to revise.
   */
  | { kind: 'rework'; goal_id: string; task_id: string; reason: string }
  | { kind: 'release_lost'; harness_id: string };

export interface TriggerEvent {
  type: string;
  actor: { kind: string; id: string };
  payload: Record<string, unknown>;
}

export interface TriggerFacts {
  /** The goal of a plan task, or null for tasks outside any plan. */
  goalOf(taskId: string): string | null;
  /** Verification failures recorded for the task, including this one. */
  failuresOf(taskId: string): number;
  /** Revisions proposed after the first plan of the goal. */
  replansOf(goalId: string): number;
  /**
   * For an escalation the Master Brain raised: its goal, and whether the answer calls for a new
   * proposal (a planning problem, or a question whose proposal is still undecided). Otherwise the
   * answer is a decision agents see in their context, and nothing is replanned.
   */
  brainEscalation(escalationId: string): { goal_id: string; replan: boolean; force: boolean } | null;
  /** The goal a plan belongs to. */
  goalOfPlan(planId: string): string | null;
  /** Whether this task already had a role-classifier job (so a clarification is not asked again). */
  roleClassificationAttempted(taskId: string): boolean;
  planner: { available: boolean; reason: string };
  limits: { escalateAfterFailures: number; maxReplans: number; autoApprove: boolean };
  /**
   * Why the task's last failed verification is likely the setup and not the work: its folder's
   * dependencies were not installed, and a check of the project's own failed there. Null otherwise.
   */
  setupTrouble?(taskId: string): string | null;
  /**
   * Why the task's last failed verification judged nothing: the project's checks could not be
   * started on this computer. Null otherwise.
   */
  checkTrouble?(taskId: string): string | null;
  /**
   * Whether the goal was started directly (Ask or Do): a person wrote its one task and started it,
   * so no planner made its plan and none revises it. Absent or false: a planned goal.
   */
  direct?(goalId: string): boolean;
}

/** Why a failed task of a direct goal goes back to its agent, in the `rework` action. */
const DIRECT_REWORK = 'this request was started directly, so there is no plan to revise';

const transitionTo = (e: TriggerEvent) => (e.payload.transition as { to?: string } | undefined)?.to;

/**
 * What a verification failure leads to, checked when the event arrives and again when the job
 * runs (the facts may have changed while it waited): an escalation after repeated failures or
 * at the revision limit, or without a planner; otherwise a revision. A request started directly is
 * never revised: its task goes back to its agent until the failure limit asks a person.
 */
export function failureAction(task_id: string, goal_id: string, f: TriggerFacts): BrainAction {
  // The folder's dependencies were never installed (2026-11-17): the task is not sent back to its
  // agent, nor the plan revised, to fail the same way; a person fixes the install. Before, this
  // counted as the work failing, was retried up to the limit, and then read "keeps failing".
  const trouble = f.setupTrouble?.(task_id) ?? null;
  if (trouble) return { kind: 'escalate', goal_id, task_id, reason: 'setup_failed', detail: trouble };
  // Nor when the checks could not even start here: nothing of the work was judged, and no agent can
  // install a missing program on the person's computer by trying again.
  const unstarted = f.checkTrouble?.(task_id) ?? null;
  if (unstarted) return { kind: 'escalate', goal_id, task_id, reason: 'check_not_run', detail: unstarted };
  const failures = f.failuresOf(task_id);
  if (failures >= f.limits.escalateAfterFailures) {
    return {
      kind: 'escalate',
      goal_id,
      task_id,
      reason: 'repeated_verification_failures',
      detail: `${task_id} failed verification ${failures} times`,
    };
  }
  // Asked or done directly: nobody planned it, so there are no revisions to count and no planner to
  // ask, ready or not. The failure limit above still hands it to a person.
  if (f.direct?.(goal_id)) return { kind: 'rework', goal_id, task_id, reason: DIRECT_REWORK };
  if (f.replansOf(goal_id) >= f.limits.maxReplans) {
    return {
      kind: 'escalate',
      goal_id,
      task_id,
      reason: 'replan_limit',
      detail: `the plan was already revised ${f.limits.maxReplans} times`,
    };
  }
  if (!f.planner.available) {
    // No planner to revise the plan: the task goes back to its agent with verification's note, as
    // `friday task rework` would; the failure limit above still hands it to a human in the end.
    return { kind: 'rework', goal_id, task_id, reason: f.planner.reason };
  }
  return { kind: 'replan', goal_id, task_id, reason: 'verification failed' };
}

export function triggersFor(e: TriggerEvent, f: TriggerFacts): BrainAction[] {
  const p = e.payload;
  switch (e.type) {
    case 'goal.created': {
      const goal_id = String((p.goal as { goal_id: string }).goal_id);
      if (p.plan_requested === false) return [];
      return f.planner.available
        ? [{ kind: 'plan', goal_id }]
        : [{ kind: 'escalate', goal_id, task_id: null, reason: 'planner_unavailable', detail: f.planner.reason }];
    }
    case 'task.role_resolved': {
      // Only a genuinely blocked contract needs the decision model (R3). Plan/task/human roles and
      // deterministic fallbacks are already resolved, and a proposal is waiting for a human.
      const decision = p.decision as { status?: string; decision_id?: string } | undefined;
      if (decision?.status !== 'blocked' || !decision.decision_id || !f.planner.available) return [];
      const task_id = String(p.task_id);
      const goal_id = f.goalOf(task_id);
      // The task of a direct request names its role itself; should that ever be blocked, a person
      // is asked, as without a planner: no model is called for an Ask or a Do.
      if (goal_id && f.direct?.(goal_id)) return [];
      // A contract reopened because the intent changed is asked again (ADR-0034 §4); otherwise a
      // task is classified once, so a question already put to a human is never repeated.
      if (p.reclassify !== true && f.roleClassificationAttempted(task_id)) return [];
      return [{ kind: 'classify_role', goal_id, task_id, decision_id: decision.decision_id }];
    }
    case 'plan.proposed': {
      const plan = p.plan as { plan_id: string; version: number; needs_human?: unknown };
      return plan.version === 1 && f.limits.autoApprove && !plan.needs_human
        ? [{ kind: 'auto_approve', plan_id: plan.plan_id, version: plan.version }]
        : [];
    }
    case 'plan.approved':
    case 'task.released':
    case 'task.reservation_released':
    case 'harness.registered':
    // What kept a host out was lifted (a person cleared it, or its agent started again): the tasks
    // that waited for it are offered again now, not at the next unrelated event.
    case 'readiness.invalidated':
    // A human resumed Friday: delegation, and the planning lane, start again (plan M9 §5.5).
    case 'control.resumed':
      return [{ kind: 'delegate' }];
    case 'plan.rejected': {
      const plan_id = String(p.plan_id);
      const goal_id = typeof p.goal_id === 'string' ? p.goal_id : f.goalOfPlan(plan_id);
      if (!goal_id) return [];
      return [
        {
          kind: 'after_rejection',
          goal_id,
          plan_id,
          version: Number(p.version),
          note: typeof p.note === 'string' ? p.note : null,
        },
      ];
    }
    case 'agent.status_changed':
      return transitionTo(e) === 'AVAILABLE' ? [{ kind: 'delegate' }] : [];
    case 'harness.status_changed':
      return transitionTo(e) === 'TERMINATED'
        ? [{ kind: 'release_lost', harness_id: String(p.harness_id) }, { kind: 'delegate' }]
        : [];
    case 'task.completed': {
      const task_id = String(p.task_id);
      const goal_id = f.goalOf(task_id);
      if (!goal_id) return [];
      return [{ kind: 'ready_dependents', task_id }, { kind: 'check_goal', goal_id }, { kind: 'delegate' }];
    }
    // A task's verified work reached its goal branch (ADR-0025): its dependents may start from it,
    // and the goal may be done.
    case 'integration.completed':
    case 'integration.not_needed': {
      const i = p.integration as { task_id?: string; goal_id?: string } | undefined;
      if (!i?.task_id || !i.goal_id) return [];
      return [
        { kind: 'ready_dependents', task_id: i.task_id },
        { kind: 'check_goal', goal_id: i.goal_id },
        { kind: 'delegate' },
      ];
    }
    case 'task.failed': {
      const task_id = String(p.task_id);
      const goal_id = f.goalOf(task_id);
      if (!goal_id) return [];
      return [failureAction(task_id, goal_id, f)];
    }
    case 'task.cancelled': {
      const task_id = String(p.task_id);
      const goal_id = f.goalOf(task_id);
      // The Master Brain's own drops are part of a revision, not a reason for another one.
      if (!goal_id || e.actor.kind === 'master_brain') return [];
      // A person stopped the one task of a direct request: there is nothing left to plan around.
      if (f.direct?.(goal_id) || !f.planner.available || f.replansOf(goal_id) >= f.limits.maxReplans)
        return [{ kind: 'check_goal', goal_id }];
      return [
        { kind: 'replan', goal_id, task_id, reason: 'a task was cancelled by a human' },
        { kind: 'check_goal', goal_id },
      ];
    }
    case 'escalation.answered': {
      // Friday closed the question because its task moved on; nothing to plan again (LESSONS D-50).
      if (p.moot === true) return [];
      const escalation_id = String(p.escalation_id);
      const raised = f.brainEscalation(escalation_id);
      if (!raised?.replan || !f.planner.available) return [];
      // About a direct request the answer is a decision on record; the person acts on the task
      // itself (send it back, cancel it), or asks for a plan, which is their own request.
      if (f.direct?.(raised.goal_id)) return [];
      return [
        {
          kind: 'replan',
          goal_id: raised.goal_id,
          task_id: null,
          reason: 'a human answered the Master Brain',
          escalation_id,
          ...(raised.force ? { force: true } : {}),
        },
      ];
    }
    default:
      return [];
  }
}
