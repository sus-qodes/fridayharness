/**
 * Why a task has no agent to run it, in a person's words (2026-11-17), from the codes routing gives
 * with a block. The card showed the decision's own sentence ("no dispatchable candidate for role
 * "frontend_engineer" on this harness"), which names nothing a person can act on; that sentence
 * stays behind "Details".
 */

const TASK_KIND_WORDS: Record<string, string> = {
  implementation: 'implementation',
  verification: 'verification',
  review: 'review',
  research: 'research',
  docs: 'docs',
  chore: 'chore',
};

/** A task's type inside a sentence ("implementation", "review"); the kind itself when it is not one of Friday's. */
export function kindWord(kind: string | null | undefined): string {
  const k = (kind ?? '').trim();
  return TASK_KIND_WORDS[k] ?? (k ? k.replace(/[_-]+/g, ' ') : 'this type of');
}

/** What a routing block means, most specific first. */
export function routingBlockWords(codes: readonly string[] | null | undefined): string {
  const list = (codes ?? []).filter((c): c is string => typeof c === 'string');
  const has = (code: string) => list.some((c) => c === code || c.startsWith(`${code}.`));
  if (has('constraint') || has('advisory.unverified')) {
    return 'This task must run on a model on this computer, or is marked sensitive, and no connected agent is confirmed to meet that.';
  }
  if (has('role.proposed_dag')) {
    return 'This task looks like more than one type of work. Friday needs your decision before it starts.';
  }
  if (has('pin.unavailable')) {
    return 'The model selected for this task can’t run on the agent the task reached.';
  }
  if (has('readiness')) {
    return 'The agents that could run this task are signed out, at their usage limit, or not connected.';
  }
  if (has('role.missing') || has('role.unsupported') || has('role.classification_required')) {
    return 'Friday couldn’t determine this task’s type, so it didn’t choose an agent for it.';
  }
  if (has('registry.none_eligible') || has('delegation.all_blocked')) {
    return 'None of your connected agents can run this task right now.';
  }
  if (has('router.error')) return 'Friday couldn’t decide where to run this task.';
  return 'Friday found no agent that’s allowed to start this task.';
}
