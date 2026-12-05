/**
 * The Chat's words (2026-12-05): where a conversation and a turn stand, who wrote a reply, and
 * what a worker is doing, as a person reads them. Pure functions over the daemon's views, so every
 * place of the Chat says the same thing for the same state. No token count is ever part of them.
 */
import type { ConversationSummary, ConversationTurn, TurnAttempt, TurnWork } from '@friday/protocol';
import { hostName } from '../model/host-blocks.js';
import { modelName } from '../model/models.js';
import { CHECK_WORDS, statusLook, wordsFor } from '../model/status.js';
import { visible } from '../model/text.js';
import type { ToolActivity } from '../store/state.js';
import { basename, cleanText, plural, truncate } from '../ui/format.js';

export type ConversationTone = ConversationSummary['state'];

/**
 * A conversation's state, for its row in the list and for the line under its title: one rule for
 * both. `text` is empty for one that only rests. "Working" is said only while its work goes on:
 * work that waits for the person (a decision, handed-in work to check, a goal to land) is "Waiting
 * for you", the words of the list of that name, and work no worker could be started for is "Not
 * started" (the daemon says which, `ConversationSummary.state`).
 */
export function conversationState(c: Pick<ConversationSummary, 'state' | 'waiting'>): {
  tone: ConversationTone;
  text: string;
} {
  switch (c.state) {
    case 'waiting':
      return { tone: 'waiting', text: c.waiting > 1 ? `Waiting for you · ${c.waiting}` : 'Waiting for you' };
    case 'working':
      return { tone: 'working', text: 'Working' };
    case 'blocked':
      return { tone: 'blocked', text: 'Not started' };
    case 'queued':
      return { tone: 'queued', text: 'Queued' };
    case 'failed':
      return { tone: 'failed', text: 'Failed' };
    default:
      return { tone: 'idle', text: '' };
  }
}

/** The last line of a conversation for its row: whose it is, when it is the person's own. */
export function lastLine(c: Pick<ConversationSummary, 'last_text' | 'last_author'>): string {
  const text = c.last_text ? truncate(visible(cleanText(c.last_text)).replace(/\s+/g, ' ').trim(), 120) : '';
  if (!text) return 'No messages yet';
  return c.last_author === 'human' ? `You: ${text}` : text;
}

/** The time of day a turn was written, as this computer shows it; with its day when not today. */
export function clockTime(iso: string | null | undefined, now: number): string {
  if (!iso) return '';
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '';
  const time = t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (t.toDateString() === new Date(now).toDateString()) return time;
  return `${t.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

/** An agent by the name a person knows: the daemon's label, else its app's name, else its key. */
export function agentName(agent: ConversationTurn['agent'] | null | undefined): string | null {
  if (!agent) return null;
  if (agent.label) return visible(agent.label);
  if (agent.host) return hostName(agent.host);
  return agent.key ? visible(agent.key) : null;
}

/** Who wrote a reply: the agent and its model when known. Never how much it read or wrote. */
export function authorWords(turn: Pick<ConversationTurn, 'author' | 'agent'>): { name: string; model: string | null } {
  if (turn.author === 'human') return { name: 'You', model: null };
  if (turn.author === 'system') return { name: 'Friday', model: null };
  return {
    name: agentName(turn.agent) ?? 'An agent',
    model: turn.agent?.model ? truncate(visible(modelName(turn.agent.model)), 60) : null,
  };
}

/** The attempt that works now: the newest one. */
export function currentAttempt(work: Pick<TurnWork, 'attempts'> | null | undefined): TurnAttempt | null {
  const attempts = work?.attempts ?? [];
  return attempts.length ? (attempts[attempts.length - 1] ?? null) : null;
}

function workerName(turn: Pick<ConversationTurn, 'agent' | 'work'>): string {
  const attempt = currentAttempt(turn.work);
  return (
    agentName(turn.agent) ??
    (attempt?.host_label ? visible(attempt.host_label) : attempt?.host ? hostName(attempt.host) : null) ??
    'An agent'
  );
}

/**
 * The worker with this agent key, by the name of the tool it runs on, from the attempts of a
 * message's work (the newest first); null when none of them was that agent's. A task's agent key
 * ("codex-1") is Friday's own name for it, not one a person knows.
 */
export function workerByKey(work: Pick<TurnWork, 'attempts'> | null | undefined, key: string): string | null {
  const attempt = [...(work?.attempts ?? [])].reverse().find((a) => a.agent_key === key);
  if (attempt?.host_label) return visible(attempt.host_label);
  return attempt?.host ? hostName(attempt.host) : null;
}

/** The tool the newest attempt ran on, by its name; null before any attempt. */
function attemptHost(work: Pick<TurnWork, 'attempts'> | null | undefined): string | null {
  const attempt = currentAttempt(work);
  if (attempt?.host_label) return visible(attempt.host_label);
  return attempt?.host ? hostName(attempt.host) : null;
}

/** A sentence that ends: the daemon's reasons are written to follow other words, most without a full stop. */
function withFullStop(text: string): string {
  return !text || /[.!?…]$/.test(text) ? text : `${text}.`;
}

/** The daemon's reason as a line of its own: it is written to follow other words, so it starts small. */
function asLine(text: string, max = 400): string {
  const line = truncate(cleanText(text), max).trim();
  return withFullStop(line.charAt(0).toUpperCase() + line.slice(1));
}

/** The waits whose own words say that the person is asked: the question under the message is the way on. */
const ASKS_THE_PERSON: ReadonlySet<string> = new Set(['question', 'quota_wait']);

/** What a wait is called, for the kinds that are not "it has not started yet". */
function waitHeadline(code: string, work: Pick<TurnWork, 'attempts'>): string {
  switch (code) {
    // The work began and its tool ran out: it goes on when the tool is back, in the same folder.
    case 'quota_wait':
      return `${attemptHost(work) ?? 'The worker'} reached its quota`;
    case 'worker_starting':
      return 'Starting a worker';
    case 'worker_blocked':
      return 'No worker could be started';
    default:
      return 'Waiting to start';
  }
}

/** A task Friday is still busy with: what the list of conversations calls "Working" (the daemon's own set). */
const LIVE_TASK: ReadonlySet<string> = new Set([
  'READY',
  'ASSIGNED',
  'RUNNING',
  'WAITING',
  'READY_FOR_VERIFICATION',
  'VERIFYING',
  'REWORK',
  'HARNESS_LOST',
]);
const OPEN_GOAL: ReadonlySet<string> = new Set(['OPEN', 'ACTIVE']);

/**
 * Whether work still goes on for a message that already has its reply. An agent's answer is written
 * when it hands its result in, while the checks (and a rework after them) still run; a plan is the
 * reply of its own message, and its tasks start once it is approved. `goalTasks` are the statuses
 * of the goal's tasks on the board, read for a plan of several tasks (its work names no one task).
 */
export function stillAtWork(
  turn: Pick<ConversationTurn, 'status' | 'work'>,
  goalTasks: readonly string[] = [],
): boolean {
  const work = turn.work;
  if (turn.status !== 'answered' || !work?.goal_status || !OPEN_GOAL.has(work.goal_status)) return false;
  if (work.task_status) return LIVE_TASK.has(work.task_status);
  return goalTasks.some((status) => LIVE_TASK.has(status));
}

/**
 * Where a running message stands, as one headline and an optional second line. What the daemon
 * says keeps it from going on (`work.wait`) comes first: it is the real reason, in its own words.
 * A question that waits for the person about that very wait (a used-up quota with nothing to take
 * over) comes before it: answering is what moves the work. `goalTasks`: the statuses of the goal's
 * tasks on the board, given for a plan whose tasks are worked on (`stillAtWork`).
 */
export function runningWords(
  turn: Pick<ConversationTurn, 'mode' | 'agent' | 'work'>,
  goalTasks: readonly string[] = [],
): {
  headline: string;
  detail: string | null;
  tone: 'working' | 'waiting';
} {
  const work = turn.work;
  const who = workerName(turn);
  if (work?.wait && !(work.decisions.length && ASKS_THE_PERSON.has(work.wait.code))) {
    return { headline: waitHeadline(work.wait.code, work), detail: asLine(work.wait.text), tone: 'waiting' };
  }
  const status = work?.task_status ?? null;
  // An approved plan of several tasks: no one task is "the" task of its message, nor its worker.
  const plan = !status && turn.mode === 'plan' && goalTasks.length > 0;
  if (work?.decisions.length) {
    const checks = work.decisions.filter((d) => d.kind === 'check').length;
    const check = checks === work.decisions.length;
    // Handed-in work of a plan waits for the person's check while its other tasks go on: the plan
    // is still worked on, and says so, with the check below.
    const busy = goalTasks.filter((s) => LIVE_TASK.has(s)).length;
    if (plan && check && busy > checks) {
      return {
        headline: 'The plan is being worked on',
        detail: `${planDone(goalTasks)} Some of the work waits for your check below.`,
        tone: 'working',
      };
    }
    // Handed-in work the person is the one to check: nothing goes on until they do.
    return {
      headline: 'Waiting for you',
      detail: !check
        ? 'Decide below, and the work goes on.'
        : plan
          ? 'The work was handed in. Check it below.'
          : `${who} handed in the work. Check it below.`,
      tone: 'waiting',
    };
  }
  if (plan) {
    return { headline: 'The plan is being worked on', detail: planDone(goalTasks), tone: 'working' };
  }
  if (!status) {
    return turn.mode === 'plan'
      ? { headline: 'Friday is writing a plan', detail: 'You approve it before anything starts.', tone: 'working' }
      : { headline: 'Getting ready', detail: null, tone: 'working' };
  }
  switch (status) {
    case 'PROPOSED':
    case 'READY':
      return { headline: 'Waiting for a worker', detail: null, tone: 'waiting' };
    case 'ASSIGNED':
      return { headline: `${who} is starting`, detail: null, tone: 'working' };
    case 'RUNNING':
      return { headline: `${who} is working`, detail: null, tone: 'working' };
    case 'WAITING':
      return { headline: `${who} is waiting`, detail: null, tone: 'waiting' };
    case 'READY_FOR_VERIFICATION':
      return { headline: 'Done, waiting to be checked', detail: null, tone: 'working' };
    case 'VERIFYING':
      return { headline: 'Checking the work', detail: null, tone: 'working' };
    case 'REWORK':
      return { headline: `${who} is redoing the work`, detail: 'The checks did not pass.', tone: 'working' };
    case 'HARNESS_LOST':
      return { headline: `${who} stopped`, detail: 'Friday is picking the work up again.', tone: 'waiting' };
    default:
      return { headline: statusLook(status).label, detail: null, tone: 'working' };
  }
}

/** "1 of 2 tasks done." */
function planDone(goalTasks: readonly string[]): string {
  return `${goalTasks.filter((s) => s === 'COMPLETED').length} of ${plural(goalTasks.length, 'task')} done.`;
}

/**
 * Whether the worker has handed its work in (2026-12-06): it no longer runs, so what the event
 * stream showed of it last ("Running a command", "Changed lately: …") is over and is not shown as
 * what happens now. The work is checked next: by Friday, or by the person.
 */
export function handedIn(work: Pick<TurnWork, 'task_status'> | null | undefined): boolean {
  return work?.task_status === 'READY_FOR_VERIFICATION' || work?.task_status === 'VERIFYING';
}

/**
 * Whether Stop belongs on a message's work (docs/CHAT_PLAN.md points 17 and 18: Stop stands with
 * the live steps, for work that runs). Handed-in work that waits to be checked has nothing running
 * to stop: its card offers the check instead, and the checked work shows its files, checks and Land.
 */
export function stoppable(work: Pick<TurnWork, 'task_status'> | null | undefined): boolean {
  return work?.task_status !== 'READY_FOR_VERIFICATION';
}

/**
 * Whether an answered question's work has nothing to tell (2026-12-06). A question changes
 * nothing, so "Works in the project folder …", two passed checks and "Checks passed" under every
 * answer are noise. They are shown when something in them failed, could not run, or a file did
 * change after all.
 */
export function quietAnswer(turn: Pick<ConversationTurn, 'mode' | 'status' | 'work'>): boolean {
  const work = turn.work;
  if (turn.mode !== 'ask' || turn.status !== 'answered' || !work) return false;
  if (work.changed_paths.length || work.decisions.length) return false;
  if (work.verification === 'failed' || work.verification === 'pending') return false;
  return work.checks.every((c) => ['passed', 'skipped', 'not_requested'].includes(c.outcome.toLowerCase()));
}

/** What a message that ended without an answer says, in plain words. */
export function endedWords(turn: Pick<ConversationTurn, 'status' | 'work'>): string {
  const why = turn.work?.wait?.text ? ` ${asLine(turn.work.wait.text, 300)}` : '';
  if (turn.status === 'cancelled') return 'This was stopped before it got an answer.';
  return `This did not get an answer.${why}`;
}

/** What a queued message says. */
export const QUEUED_WORDS = 'Queued: it starts when the message before it is done.';

/**
 * The one line of a quota transfer, from an attempt that took over after its predecessor's host
 * ran out of quota; null for every other attempt. Derived, never stored, so it shows once.
 */
export function quotaLine(attempt: Pick<TurnAttempt, 'host' | 'host_label' | 'failover_from'>): string | null {
  const from = attempt.failover_from;
  if (from?.kind !== 'quota') return null;
  const primary = from.host_label ? visible(from.host_label) : hostName(from.host);
  const fallback = attempt.host_label
    ? visible(attempt.host_label)
    : attempt.host
      ? hostName(attempt.host)
      : 'Another worker';
  return `${primary} reached its quota. ${fallback} is continuing from the last check.`;
}

/**
 * The quota lines of a message's work, one for each time a worker ran out and another took over.
 * Every attempt after a used-up quota carries the same `failover_from` (the daemon finds it among
 * all the earlier attempts), so the line is drawn for the first attempt on another tool only: a
 * third attempt does not say again that the second "is continuing".
 */
export function quotaLines(attempts: readonly TurnAttempt[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const attempt of attempts) {
    const from = attempt.failover_from;
    if (from?.kind !== 'quota' || attempt.host === from.host) continue;
    const transfer = `${from.host}|${from.retry_at ?? ''}`;
    if (seen.has(transfer)) continue;
    seen.add(transfer);
    const line = quotaLine(attempt);
    if (line) out.push(line);
  }
  return out;
}

/**
 * How an attempt ended, in plain words. The daemon's own values (`completed_claim`, `released`,
 * `declined`) are Friday's, and were printed as they are: "ended: completed claim" (2026-12-05).
 */
const ATTEMPT_ENDED: Record<string, string> = {
  completed_claim: 'handed in its work',
  failed: 'failed',
  cancelled: 'stopped',
  released: 'handed over',
  declined: 'did not start',
};

/**
 * How an attempt ended when its tool could not go on (2026-12-06), by the host failure the daemon
 * found for that attempt (`ended_by`). Its `outcome` says `failed`, but the work did not fail: an
 * attempt whose tool reached its quota, with another taking over, read "ended: failed".
 */
const ATTEMPT_ENDED_BY: Record<string, string> = {
  quota: 'reached its quota',
  rate_limit: 'reached a rate limit',
  auth: 'was not signed in',
  start: 'could not start',
  transport: 'lost its connection',
  timeout: 'stopped answering',
  runtime_unavailable: 'its tool was not available',
};

/** One attempt in a line: "Attempt 2 · Codex · GPT-6 Astra · ended: failed". */
export function attemptLine(a: TurnAttempt): string {
  const who = a.host_label
    ? visible(a.host_label)
    : a.host
      ? hostName(a.host)
      : a.agent_key
        ? visible(a.agent_key)
        : null;
  const model = a.model ? truncate(visible(modelName(a.model)), 60) : null;
  // A value this page does not know yet is still said in words, never with its underscores.
  const ended = a.ended_by
    ? wordsFor(ATTEMPT_ENDED_BY, a.ended_by.toLowerCase()).toLowerCase()
    : a.outcome
      ? wordsFor(ATTEMPT_ENDED, a.outcome.toLowerCase()).toLowerCase()
      : null;
  const how = a.ended_at ? `ended${ended ? `: ${ended}` : ''}` : 'working now';
  return [`Attempt ${a.number}`, who, model, how].filter(Boolean).join(' · ');
}

/** The verification of a message's work in words; null while nothing was claimed. */
export function verificationWords(v: TurnWork['verification']): { text: string; tone: 'good' | 'warn' | 'bad' } | null {
  switch (v) {
    case 'passed':
      return { text: 'Checks passed', tone: 'good' };
    case 'failed':
      return { text: 'Checks failed', tone: 'bad' };
    case 'pending':
      return { text: 'Waiting to be checked', tone: 'warn' };
    case 'skipped':
      return { text: 'Checks were skipped', tone: 'warn' };
    default:
      return null;
  }
}

/** A check's outcome in words ("Passed", "Could not run"). */
export function checkOutcome(outcome: string): string {
  return wordsFor(CHECK_WORDS, outcome.toUpperCase());
}

/** "3 files changed". */
export function changedWords(paths: readonly string[]): string {
  return `${plural(paths.length, 'file')} changed`;
}

const ACTING: Record<string, string> = {
  write: 'Editing',
  read: 'Reading',
  search: 'Searching',
  command: 'Running a command',
  network: 'Fetching from the web',
  mcp: 'Using a tool',
  capability: 'Asking for something',
};

/** What a worker does right now, in a few words: "Reading menu.service.ts". */
export function stepWords(current: Pick<ToolActivity, 'kind' | 'target' | 'decision'>): string {
  const doing = ACTING[current.kind] ?? 'Working';
  const file =
    current.target && (current.kind === 'read' || current.kind === 'write')
      ? ` ${truncate(visible(basename(cleanText(current.target))), 80)}`
      : '';
  const how =
    current.decision === 'ask'
      ? ' (waits for you)'
      : current.decision === 'deny'
        ? ' (stopped by Friday)'
        : current.decision === 'failed'
          ? ' (failed)'
          : '';
  return `${doing}${file}${how}`;
}
