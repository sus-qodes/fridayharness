import { decideRoute, type RouteInput, type RoutingDecision } from './decide.js';

export const WORKER_ROLES = {
  backend_engineer: 'Implementation',
  frontend_engineer: 'Frontend',
  qa_and_debugging: 'Testing and debugging',
  system_architect: 'Architecture and research',
  devops_and_terminal: 'Build and tooling',
  code_reviewer_and_security: 'Code review',
};

const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];

/**
 * Why a kind of task gets its model and effort, in a person's words, for PC setup and Settings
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
          ? 'The tool sets the effort.'
          : `${decision.effort[0]?.toUpperCase()}${decision.effort.slice(1)} effort for ${decision.effort_reason}.`;
  let why: string;
  if (decision.blocked) {
    why = decision.pin_id?.startsWith('personal:')
      ? 'You chose a model that no connected tool can run now. Choose another, or connect a tool that runs it.'
      : decision.source === 'pin'
        ? 'This project pins a model that no connected tool can run now.'
        : 'None of your connected tools can run a model for this kind of task yet.';
  } else if (decision.source === 'pin') {
    why = decision.pin_id?.startsWith('personal:') ? 'You chose this model.' : 'This project pins this model.';
  } else if (decision.selected_rank === 1) {
    why = 'Ranked first for this kind of task.';
  } else if (decision.selected_rank !== null) {
    const place = ORDINAL[decision.selected_rank - 1] ?? `number ${decision.selected_rank}`;
    why = `Ranked ${place} for this kind of task: the ones ranked above it cannot run on your tools right now.`;
  } else {
    why = 'The tool runs its own model.';
  }
  return effort ? `${why} ${effort}` : why;
}

export function previewWorkerRoutes(input: Omit<RouteInput, 'task' | 'vendor' | 'harness_models' | 'model_control'>) {
  return Object.entries(WORKER_ROLES).map(([role, label]) => {
    const decision = decideRoute({
      ...input,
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
    });
    return {
      role,
      label,
      model: decision.model,
      connection: decision.selected_harness,
      effort: decision.effort,
      reason: plainWorkerReason(decision),
      personal: input.personalPreference?.(role) ?? null,
    };
  });
}
