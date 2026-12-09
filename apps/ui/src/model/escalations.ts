/**
 * Questions act by kind (plan FD-21, §7.5). An escalation is answered with one text, and what that
 * does depends on its kind: an agent's question (kind `null`) and `ambiguous_intent` compose the
 * answer from option chips and a write-in; every other kind gets a card whose buttons call the
 * routes that do the work. The options of Friday's own kinds are CLI instructions for a human, so
 * they are never offered as choices (LESSONS UI-20). Pure module: no DOM.
 */
import type { EscalationView } from '@friday/protocol';

/** Which card a question gets. */
export type QuestionCardKind =
  | 'free'
  | 'recovery'
  | 'routing'
  | 'integration'
  | 'unanswered'
  | 'setup'
  | 'checks'
  | 'folder'
  | 'install'
  | 'quota'
  | 'brain';

/** A button a question card offers. */
export type QuestionAction =
  /** Send the composed answer (chips and write-in). */
  | 'send'
  /** Answer `LET_AGENT_DECIDE`. */
  | 'let-agent-decide'
  /** Fold the card (Notch) or close it (Studio); the question stays pending. */
  | 'later'
  /** Open the recovery dialog for the task. */
  | 'recover'
  /** `GET routing/explain/:tid`. */
  | 'routing-why'
  /** Pin a model to the task (`POST routing/pins`). */
  | 'pin-model'
  | 'cancel-task'
  /** Open the task's worktree in VS Code. */
  | 'open-worktree'
  /** `POST tasks/:tid/integrate`. */
  | 'integrate-again'
  /** `POST tasks/:tid/integrate {repaired: true}`. */
  | 'integrate-repair'
  | 'cancel-goal'
  /** A reply box whose text is the answer. */
  | 'reply'
  /** `POST goals/:gid/replan {note}` (a planner is ready). */
  | 'revise-note'
  /** The plan editor in revision mode (no planner). */
  | 'write-revision'
  /** `POST tasks/:tid/rework`. */
  | 'rework-task'
  /** `POST tasks/:tid/setup`: run the install of the task's folder again. */
  | 'install-again'
  /** `POST goals`: a goal that repairs the project's lockfile, and nothing else. */
  | 'repair-install'
  /** Settings → Planner. */
  | 'planner-settings'
  /** A used-up quota with nothing to continue on: pick who runs the task instead. */
  | 'choose-worker'
  /** The same question: hold the task until the worker that ran it is back. */
  | 'wait-for-primary';

export interface QuestionSpec {
  card: QuestionCardKind;
  kind: string | null;
  /** The card's heading. */
  title: string;
  /** Who asked. */
  asker: 'agent' | 'master_brain' | 'friday';
  question: string;
  why: string | null;
  proposedAction: string | null;
  evidence: string[];
  /** Option chips a human may pick: only for an agent's question and `ambiguous_intent`. */
  choices: string[];
  /**
   * The options of a system kind: instructions for someone at a terminal. Never chips; a card may
   * show them as small "What the CLI would do" text.
   */
  cliHints: string[];
  actions: QuestionAction[];
  taskId: string | null;
  goalId: string | null;
  /** The goal was started directly (Ask, Do): it has no plan, so nothing here revises one. */
  directGoal: boolean;
  /** The quota question read from its details; null for every other question. */
  quota: QuotaQuestion | null;
}

/** A worker "Choose another worker" can name: a connection, with the model it would run. */
export interface QuotaWorker {
  connection: string;
  connectionLabel: string;
  modelLabel: string | null;
  effort: string | null;
  /** Work there is charged per use: choosing it is its person's own decision. */
  metered: boolean;
}

/**
 * The question Friday asks when a worker reached its quota and nothing may continue the task by
 * itself (docs/ONBOARDING.md "When a worker reaches its quota"). Its two options are two buttons.
 */
export interface QuotaQuestion {
  /** The buttons' words: the question's own options. */
  chooseLabel: string;
  waitLabel: string;
  /**
   * What is sent back: the option's id when the question names one (`choose_worker`, `wait`), else
   * the option's words. A chosen connection follows `choose` after a colon (`quotaChoice`).
   */
  choose: string;
  wait: string;
  /** The tool that ran out, and when it is back; null where the question does not say. */
  host: string | null;
  hostLabel: string | null;
  resetAt: string | null;
  /**
   * The connections that could take the task when Friday asked. Null when the question lists none
   * at all: a bare `choose` then lets Friday take the first one that is not charged per use.
   */
  workers: QuotaWorker[] | null;
}

/**
 * The options a quota question carries when it names none: the answers as the daemon reads them
 * (`^choose another worker`, `^wait`), so these two stay as they are.
 */
export const QUOTA_CHOOSE = 'Choose another worker';
export const QUOTA_WAIT = 'Wait';
/** What the button of the first one reads (docs/WORDING.md: "agent", not "worker"). */
export const QUOTA_CHOOSE_LABEL = 'Choose another agent';

/**
 * Reads the quota question: kind `recovery_needed` with `details.reason` `quota_exhausted`, or any
 * question of Friday's own with the two options "Choose another worker" (or "… agent") and "Wait",
 * or a kind that names the quota. An agent's question with the same words stays an agent's question.
 */
export function quotaQuestion(
  e: Pick<EscalationView, 'kind' | 'options' | 'details' | 'requested_by_kind'>,
): QuotaQuestion | null {
  if (e.requested_by_kind === 'agent') return null;
  const d = (e.details ?? {}) as Record<string, unknown>;
  const labels = strings(e.options).map((o) => o.trim());
  const isChoose = (text: string) => /^choose another (worker|agent)\b/i.test(text);
  const isWait = (text: string) => /^wait\b/i.test(text);
  const chooseLabel = labels.find(isChoose);
  const waitLabel = labels.find(isWait);
  const named = d.reason === 'quota_exhausted' || (typeof e.kind === 'string' && /quota/i.test(e.kind));
  if (!named && !(chooseLabel && waitLabel)) return null;
  // The ids of the two answers, where the question gives them beside their words.
  const ids = (Array.isArray(d.options) ? d.options : []).flatMap((o) => {
    const x = (o ?? {}) as Record<string, unknown>;
    const id = str(x.id);
    const label = str(x.label);
    return id && label ? [{ id, label: label.trim() }] : [];
  });
  const workers = Array.isArray(d.workers)
    ? d.workers.flatMap((w): QuotaWorker[] => {
        const x = (w ?? {}) as Record<string, unknown>;
        const connection = str(x.connection);
        if (!connection) return [];
        return [
          {
            connection,
            connectionLabel: str(x.connection_label) ?? connection,
            modelLabel: str(x.model_label) ?? str(x.model),
            effort: str(x.effort),
            metered: x.metered === true,
          },
        ];
      })
    : null;
  return {
    // The option's own words, with "agent" where the question says "worker".
    chooseLabel: (chooseLabel ?? QUOTA_CHOOSE).replace(/^choose another worker\b/i, QUOTA_CHOOSE_LABEL),
    waitLabel: waitLabel ?? QUOTA_WAIT,
    choose: ids.find((o) => isChoose(o.label))?.id ?? chooseLabel ?? QUOTA_CHOOSE,
    wait: ids.find((o) => isWait(o.label))?.id ?? waitLabel ?? QUOTA_WAIT,
    host: str(d.host),
    hostLabel: str(d.host_label),
    resetAt: str(d.reset_at) ?? str(d.retry_at) ?? str(d.until),
    workers,
  };
}

/** The answer that chooses a worker: the connection after a colon, or none for Friday to pick. */
export function quotaChoice(q: Pick<QuotaQuestion, 'choose'>, connection?: string | null): string {
  return connection ? `${q.choose}:${connection}` : q.choose;
}

/** Whether a goal was started directly: its stored mode is `ask` or `do` (`plan` for every older goal). */
export function isDirectGoal(
  goals: readonly { goal_id: string; mode?: string | null }[] | null | undefined,
  goalId: string | null | undefined,
): boolean {
  if (!goalId) return false;
  const mode = goals?.find((g) => g.goal_id === goalId)?.mode;
  return mode === 'ask' || mode === 'do';
}

/** The answer "Let the agent decide" sends (plan §7.5). */
export const LET_AGENT_DECIDE = 'No preference. Use your judgment.';

/** The Master Brain's own kinds besides `ambiguous_intent` (packages/planner `EscalationReason`). */
export const BRAIN_KINDS: readonly string[] = [
  'repeated_verification_failures',
  'repeated_failures',
  'replan_limit',
  'planner_unavailable',
  'invalid_plan',
  'budget_exceeded',
  'plan_rejected',
  'action_failed',
];

const TITLES: Record<string, string> = {
  ambiguous_intent: 'The planning model needs clarification',
  recovery_needed: 'A task needs a recovery decision',
  routing_blocked: 'A task has no agent to run it',
  routing_violated: 'A task ran on a different model than selected',
  integration_conflict: 'A task has a merge conflict with its goal',
  integration_failed: 'A task couldn’t be merged into its goal',
  unanswered_request: 'An agent is waiting for an answer',
  setup_failed: 'A task’s dependencies weren’t installed',
  install_broken: 'This project’s packages can’t be installed for new tasks',
  check_not_run: 'A check couldn’t run on this computer',
  folder_conflict: 'You and an agent changed the same file',
  repeated_verification_failures: 'A task keeps failing its checks',
  repeated_failures: 'A task keeps failing',
  replan_limit: 'The plan reached its revision limit',
  planner_unavailable: 'Friday can’t plan',
  invalid_plan: 'The planning model didn’t produce a valid plan',
  budget_exceeded: 'Today’s spending limit is reached',
  plan_rejected: 'A plan revision was rejected',
  action_failed: 'The planning model couldn’t finish',
};

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

/** Options as chips: strings only, no blanks, no repeats, at most 20. */
function chipsOf(options: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const o of strings(options)) {
    if (seen.has(o)) continue;
    seen.add(o);
    out.push(o);
    if (out.length === 20) break;
  }
  return out;
}

function words(kind: string): string {
  const t = kind.replace(/[_.]+/g, ' ').trim();
  return t ? t[0]?.toUpperCase() + t.slice(1) : 'A question';
}

/** Which card an escalation kind gets. */
export function cardKindOf(kind: string | null): QuestionCardKind {
  if (kind === null || kind === 'ambiguous_intent') return 'free';
  if (kind === 'recovery_needed') return 'recovery';
  if (kind === 'routing_blocked' || kind === 'routing_violated') return 'routing';
  if (kind === 'integration_conflict' || kind === 'integration_failed') return 'integration';
  if (kind === 'unanswered_request') return 'unanswered';
  // The Master Brain's too, but it is not answered by revising the plan: the install is run again.
  if (kind === 'setup_failed') return 'setup';
  // The project's lockfile, not a task: an agent repairs it in a goal of its own.
  if (kind === 'install_broken') return 'install';
  if (kind === 'check_not_run') return 'checks';
  if (kind === 'folder_conflict') return 'folder';
  // Every other kind is the Master Brain's, or one this interface does not know yet: it is
  // answered by revising the plan (or, without a goal, by a recorded reply).
  return 'brain';
}

/**
 * Turns an escalation into the card that acts on it (plan FD-21). `directGoal`: its goal was
 * started directly (Ask, Do), so no button revises a plan (`isDirectGoal`).
 */
export function classifyEscalation(
  e: EscalationView,
  env: { plannerAvailable: boolean; directGoal?: boolean },
): QuestionSpec {
  const kind = e.kind ?? null;
  const quota = quotaQuestion(e);
  // The quota question is a recovery question by kind, and gets its own two buttons.
  const card = quota ? 'quota' : cardKindOf(kind);
  const direct = env.directGoal === true;
  const d = (e.details ?? {}) as Record<string, unknown>;
  const asker: QuestionSpec['asker'] =
    e.requested_by_kind === 'agent' ? 'agent' : e.requested_by_kind === 'master_brain' ? 'master_brain' : 'friday';
  const taskId = e.task_id ?? null;
  const goalId = e.goal_id ?? null;
  const free = card === 'free';
  const actions: QuestionAction[] = [];
  switch (card) {
    case 'free':
      actions.push('send', 'let-agent-decide');
      break;
    case 'recovery':
      if (taskId) actions.push('recover');
      break;
    case 'routing':
      if (taskId) actions.push('routing-why', 'pin-model', 'cancel-task');
      break;
    case 'integration':
      if (taskId) actions.push('open-worktree', 'integrate-again', 'integrate-repair');
      if (goalId) actions.push('cancel-goal');
      break;
    case 'unanswered':
      actions.push('reply');
      break;
    case 'setup':
      if (taskId) actions.push('install-again', 'rework-task', 'cancel-task');
      break;
    case 'checks':
      if (taskId) actions.push('rework-task', 'cancel-task');
      break;
    case 'install':
      actions.push('repair-install');
      break;
    case 'quota':
      if (taskId) actions.push('choose-worker');
      actions.push('wait-for-primary');
      break;
    case 'brain':
      // A request started directly has no plan: an answer plans nothing (contract section 6), so
      // "Revise with a note" would close the question and leave the task failed (2026-12-05).
      if (goalId && !direct) actions.push(env.plannerAvailable ? 'revise-note' : 'write-revision');
      if (taskId) actions.push('rework-task', 'cancel-task');
      if (kind === 'planner_unavailable' || kind === 'budget_exceeded') actions.push('planner-settings');
      // Nothing to act on: the answer is recorded (and becomes guidance when a planner reads it).
      if ((!goalId || direct) && !taskId) actions.push('reply');
      break;
  }
  actions.push('later');
  return {
    card,
    kind,
    title: quota
      ? 'An agent reached its usage limit'
      : kind === null
        ? 'A question from the agent'
        : (TITLES[kind] ?? words(kind)),
    asker,
    question: e.question,
    why: str(d.why),
    proposedAction: str(d.proposed_action),
    evidence: strings(d.evidence),
    choices: free ? chipsOf(e.options) : [],
    // The quota question's options are its buttons, not terminal instructions.
    cliHints: free || quota ? [] : strings(e.options),
    actions,
    taskId,
    goalId,
    directGoal: direct,
    quota,
  };
}

/**
 * The answer text of a free question (plan §7.5): `Selected: <option>` and `Note: <text>`, one per
 * line, each only when present. Empty when neither is.
 */
export function composeAnswer(selected: string | null, note: string): string {
  const lines: string[] = [];
  if (selected?.trim()) lines.push(`Selected: ${selected}`);
  const n = note.trim();
  if (n) lines.push(`Note: ${n}`);
  return lines.join('\n');
}
