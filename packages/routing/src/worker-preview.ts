import { decideRoute, type RouteInput } from './decide.js';

export const WORKER_ROLES = {
  backend_engineer: 'Implementation',
  frontend_engineer: 'Frontend',
  qa_and_debugging: 'Testing and debugging',
  system_architect: 'Architecture and research',
  devops_and_terminal: 'Build and tooling',
  code_reviewer_and_security: 'Code review',
};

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
      reason: decision.reason,
      personal: input.personalPreference?.(role) ?? null,
    };
  });
}
