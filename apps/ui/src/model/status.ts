/**
 * How every value Friday uses looks (handoff Part 04, extended in plan §7.3): task statuses with
 * their colour token and label, waiting reasons, kinds, priorities, and enforcement badges. One
 * table, used by the cards, the inspector, the Notch and the palette.
 */
import type { RunView, SnapshotTask } from '@friday/protocol';

export type TaskStatus =
  | 'PROPOSED'
  | 'READY'
  | 'ASSIGNED'
  | 'RUNNING'
  | 'WAITING'
  | 'READY_FOR_VERIFICATION'
  | 'VERIFYING'
  | 'COMPLETED'
  | 'FAILED'
  | 'REWORK'
  | 'HARNESS_LOST'
  | 'CANCELLED'
  | 'ABANDONED';

export interface StatusLook {
  label: string;
  /** A CSS custom property from `styles/tokens.css`. */
  color: `var(--${string})`;
  /** Short word for tags on the Notch. */
  short: string;
  terminal: boolean;
}

/**
 * One set of words for where a task stands, the same on every screen (2026-11-19, the trial's
 * U4/U12: "Ready for verification", "Rework", "Agent lost", "claimed" were Friday's own terms; the
 * words of docs/WORDING.md since 2026-12-09). Planned → Queued → Starting → Running → (Needs input)
 * → Ready for review → Checking → Done; or Checks failed → Retrying; Interrupted when its session
 * ended midway.
 */
export const TASK_STATUS: Record<TaskStatus, StatusLook> = {
  PROPOSED: { label: 'Planned', color: 'var(--status-proposed)', short: 'planned', terminal: false },
  READY: { label: 'Queued', color: 'var(--status-ready)', short: 'queued', terminal: false },
  ASSIGNED: { label: 'Starting', color: 'var(--status-assigned)', short: 'starting', terminal: false },
  RUNNING: { label: 'Running', color: 'var(--status-running)', short: 'running', terminal: false },
  WAITING: { label: 'Waiting', color: 'var(--status-waiting)', short: 'waiting', terminal: false },
  READY_FOR_VERIFICATION: {
    label: 'Ready for review',
    color: 'var(--status-claimed)',
    short: 'review',
    terminal: false,
  },
  VERIFYING: { label: 'Checking', color: 'var(--status-verifying)', short: 'checking', terminal: false },
  COMPLETED: { label: 'Done', color: 'var(--status-completed)', short: 'done', terminal: true },
  FAILED: { label: 'Checks failed', color: 'var(--status-failed)', short: 'failed', terminal: false },
  REWORK: { label: 'Retrying', color: 'var(--status-rework)', short: 'retrying', terminal: false },
  HARNESS_LOST: { label: 'Interrupted', color: 'var(--status-lost)', short: 'interrupted', terminal: false },
  CANCELLED: { label: 'Canceled', color: 'var(--status-cancelled)', short: 'canceled', terminal: true },
  ABANDONED: { label: 'Failed', color: 'var(--status-cancelled)', short: 'failed', terminal: true },
};

/** A goal's status in words (2026-11-19). */
export const GOAL_WORDS: Record<string, string> = {
  OPEN: 'Not started',
  ACTIVE: 'In progress',
  COMPLETED: 'Done',
  CANCELLED: 'Canceled',
};

/** The checks of a task, or one check, in words (2026-11-19). */
export const CHECK_WORDS: Record<string, string> = {
  NOT_REQUESTED: 'Not run',
  QUEUED: 'Queued',
  RUNNING: 'Running',
  PASSED: 'Passed',
  FAILED: 'Failed',
  BLOCKED: 'Error',
  CANCELLED: 'Canceled',
  SKIPPED: 'Skipped',
};

/** Bringing a task's work into its goal, in words (2026-11-19: "integrated", "conflicted"). */
export const MERGE_WORDS: Record<string, string> = {
  integrated: 'Merged into goal branch',
  conflicted: 'Merge conflict',
  failed: 'Merge failed',
  not_needed: 'Nothing to merge',
};

/** A word of one of these tables, or the value itself made readable. */
export function wordsFor(table: Record<string, string>, value: string): string {
  return (
    table[value] ??
    value
      .replace(/_/g, ' ')
      .toLowerCase()
      .replace(/^./, (c) => c.toUpperCase())
  );
}

/**
 * A task's status in words (docs/WORDING.md): "Needs input" for one that waits for the person,
 * "Blocked" for one whose agent hit an error.
 */
export function statusWords(task: Pick<SnapshotTask, 'status' | 'waiting_reason'>): string {
  if (waitsForHuman(task)) return 'Needs input';
  if (task.status === 'WAITING' && task.waiting_reason === 'agent_error') return 'Blocked';
  return statusLook(task.status).label;
}

export function statusLook(status: string): StatusLook {
  return (
    TASK_STATUS[status as TaskStatus] ?? {
      label: status,
      color: 'var(--status-proposed)',
      short: status.toLowerCase(),
      terminal: false,
    }
  );
}

export const WAITING_REASON: Record<string, string> = {
  blocked: 'the agent needs your help',
  context_required: 'the agent needs more context',
  human_approval: 'needs your approval',
  dependency_wait: 'waiting for another task',
  agent_error: 'the agent hit an error',
};

export const TASK_KIND: Record<string, { label: string; color: `var(--${string})` }> = {
  implementation: { label: 'Implementation', color: 'var(--color-blue)' },
  verification: { label: 'Verification', color: 'var(--color-emerald)' },
  review: { label: 'Review', color: 'var(--color-violet)' },
  research: { label: 'Research', color: 'var(--color-indigo)' },
  docs: { label: 'Docs', color: 'var(--color-cyan)' },
  chore: { label: 'Chore', color: 'var(--color-slate-400)' },
};

export const PRIORITY: Record<string, { label: string; rank: number }> = {
  urgent: { label: 'Urgent', rank: 0 },
  high: { label: 'High', rank: 1 },
  normal: { label: 'Normal', rank: 2 },
  low: { label: 'Low', rank: 3 },
};

export const RISK: Record<string, { label: string; color: `var(--${string})` }> = {
  low: { label: 'Low risk', color: 'var(--color-emerald)' },
  medium: { label: 'Medium risk', color: 'var(--color-amber)' },
  high: { label: 'High risk', color: 'var(--color-crimson)' },
};

export type EnforcementWord = 'Permissions enforced' | 'Monitoring only' | 'Enforcement not confirmed';

export type EnforcementTone = 'good' | 'info' | 'warn' | 'muted' | 'strong';

/**
 * How far Friday holds an agent's actions, in a person's words (2026-11-18; they were the codes
 * "Enforced", "Reported", "Watched" and "Unverified", which a person in the trial could not read).
 * *Permissions enforced*: Friday's hooks decide each action before it happens (L1 enforcing, or an
 * isolated L2 profile). *Monitoring only*: Friday sees what it did but cannot stop an action
 * (L1 reported, or L0). *Enforcement not confirmed*: an L1 session whose hooks Friday has not seen work.
 * The level and what it rests on stay in the tooltip, for whoever looks for them.
 */
export function enforcementWords(
  level: string | null | undefined,
  status: string | null | undefined,
  basis?: string | null,
): { label: EnforcementWord; tone: EnforcementTone; title: string } {
  let label: EnforcementWord;
  let tone: EnforcementTone;
  let say: string;
  let detail: string;
  if (level === 'L2' || (level === 'L1' && status === 'enforcing')) {
    label = 'Permissions enforced';
    tone = level === 'L2' ? 'strong' : 'good';
    say = 'Friday checks each of this agent’s actions before it happens and can block it.';
    detail = status ?? 'isolated';
  } else if (level === 'L1' && status === 'reported') {
    label = 'Monitoring only';
    tone = 'info';
    say = 'This agent’s app reports what it did, but Friday can’t block an action before it happens.';
    detail = status;
  } else if (level === 'L1') {
    label = 'Enforcement not confirmed';
    tone = 'warn';
    say =
      'Friday hasn’t confirmed that enforcement works for this agent yet. If this doesn’t change, check the agent in Agents.';
    detail = status ?? 'unverified';
  } else {
    label = 'Monitoring only';
    tone = 'muted';
    say = 'Friday sees what this agent does, but doesn’t check its actions as they happen.';
    detail = status ?? 'observed';
  }
  const shown = level === 'L1' || level === 'L2' ? level : 'L0';
  return { label, tone, title: `${say} (level ${shown}, ${detail}${basis ? `: ${basis}` : ''})` };
}

/** A task that waits for a human: an approval, a question, or a blocked agent (plan §7.5). */
export function waitsForHuman(task: Pick<SnapshotTask, 'status' | 'waiting_reason'>): boolean {
  return task.status === 'WAITING' && (task.waiting_reason === 'blocked' || task.waiting_reason === 'human_approval');
}

/**
 * Why a READY task has not started, from the Master Brain's last delegation note: its rules write
 * "waits: …" when one holds the task back. The note follows "Not started yet." as a sentence of its
 * own. Plain text; the caller cleans and shortens it.
 */
export function notStartedText(note: string): string {
  const why = sentence(note);
  return why ? `Not started yet. ${why}` : 'Not started yet.';
}

/**
 * Whether a task has work behind it: an agent took up its latest attempt, or reported a tool call
 * for the task in any attempt. An attempt nobody took up (declined, or lost before its worker
 * began) is not a start.
 */
export function hasStarted(
  task: Partial<Pick<SnapshotTask, 'tool_calls'>>,
  run: Pick<RunView, 'accepted_at'> | null | undefined,
): boolean {
  return !!run?.accepted_at || (task.tool_calls ?? 0) > 0;
}

/**
 * The board's note of a task that is not at work (`delegation_note`), as its card and its
 * inspector say it (2026-12-05). "Not started yet. …" is said only of a task that never started.
 * A task that ran and waits again (held for its tool's quota, on its way to the worker that
 * continues it, free again after its agent left) has work in its folder: its note stands by
 * itself, as the Chat says it. `note` is the cleaned text; the caller shortens the answer.
 */
export function waitNoteText(task: Pick<SnapshotTask, 'status' | 'waits_for'>, note: string, started: boolean): string {
  const own = note.replace(/^waits:\s*/i, '');
  // The board gives a started task (WAITING, HARNESS_LOST) no note but the one of its quota.
  if (task.status !== 'READY' && task.status !== 'PROPOSED') return own;
  // Written to follow other words, so it starts small.
  if (task.waits_for === 'quota_wait' || started) return own.charAt(0).toUpperCase() + own.slice(1);
  // The note is a sentence of its own after "Not started yet.", never joined to it with a colon.
  return notStartedText(note);
}

/** A note of Friday's as a sentence of its own: first letter raised, one full stop. */
function sentence(note: string): string {
  const text = note.replace(/^waits:\s*/i, '').trim();
  if (!text) return '';
  const first = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

/** The waits that are about getting a worker: Friday starts one, could not, or starts none here. */
const WORKER_WAITS: readonly string[] = ['worker_starting', 'worker_blocked', 'no_agent'];

/** What is said of a worker when no task says more: nobody has to start one. */
export const WORKER_BY_ITSELF = 'Friday starts an agent automatically when a task needs one.';

/**
 * What Friday is doing to get a task a worker, or why it cannot (2026-12-05), in Friday's own
 * words from the board (`delegation_note`): "Friday is starting Codex for it.", "Codex is turned
 * off in Friday's setup on this computer. …". Null when the task waits for something else. Nobody
 * is sent to the Agents panel to fetch a worker: Friday starts the one a task needs.
 */
export function workerWords(
  task: Pick<SnapshotTask, 'waits_for' | 'delegation_note'> | null | undefined,
): { state: 'starting' | 'blocked'; text: string } | null {
  if (!task?.delegation_note || !task.waits_for || !WORKER_WAITS.includes(task.waits_for)) return null;
  const text = sentence(task.delegation_note);
  if (!text) return null;
  return { state: task.waits_for === 'worker_starting' ? 'starting' : 'blocked', text };
}

/**
 * The same for the whole board: the first task Friday could not get a worker for, else one it is
 * starting a worker for, else null (nothing waits for a worker).
 */
export function boardWorkerWords(
  tasks: readonly Pick<SnapshotTask, 'status' | 'waits_for' | 'delegation_note'>[] | null | undefined,
): { state: 'starting' | 'blocked'; text: string } | null {
  const waiting = (tasks ?? [])
    .filter((t) => t.status === 'READY' || t.status === 'PROPOSED')
    .map((t) => workerWords(t))
    .filter((w): w is NonNullable<typeof w> => w !== null);
  return waiting.find((w) => w.state === 'blocked') ?? waiting[0] ?? null;
}
