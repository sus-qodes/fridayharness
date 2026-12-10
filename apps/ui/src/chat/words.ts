/**
 * The Chat's words (2026-12-05): where a conversation and a turn stand, who wrote a reply, and
 * what a worker is doing, as a person reads them. Pure functions over the daemon's views, so every
 * place of the Chat says the same thing for the same state. No token count is ever part of them.
 */
import type { ConversationSummary, ConversationTurn, TurnAttempt, TurnWork } from '@friday/protocol';
import { agentLabel } from '../model/agent-names.js';
import { hostName } from '../model/host-blocks.js';
import { modelName } from '../model/models.js';
import { CHECK_WORDS, statusLook, wordsFor } from '../model/status.js';
import { visible } from '../model/text.js';
import type { ToolActivity } from '../store/state.js';
import { basename, cleanText, plural, truncate } from '../ui/format.js';

export type ConversationTone = ConversationSummary['state'];

/**
 * A conversation's state, for its row in the list and for the line under its title: one rule for
 * both. `text` is empty for one that only rests. "Running" is said only while its work goes on:
 * work that waits for the person (a decision, handed-in work to check, a goal to land) is "Needs
 * input", the words of the list of that name, and work no worker could be started for is
 * "Blocked" (the daemon says which, `ConversationSummary.state`).
 */
export function conversationState(c: Pick<ConversationSummary, 'state' | 'waiting'>): {
  tone: ConversationTone;
  text: string;
} {
  switch (c.state) {
    case 'waiting':
      return { tone: 'waiting', text: c.waiting > 1 ? `Needs input · ${c.waiting}` : 'Needs input' };
    case 'working':
      return { tone: 'working', text: 'Running' };
    case 'blocked':
      return { tone: 'blocked', text: 'Blocked' };
    case 'queued':
      return { tone: 'queued', text: 'Queued' };
    case 'failed':
      return { tone: 'failed', text: 'Failed' };
    default:
      return { tone: 'idle', text: '' };
  }
}

/**
 * A reply's text without its formatting marks, for a place that shows one plain line of it: an
 * agent writes `**What it does:**`, and the list showed the asterisks (2026-12-09). Emphasis, code
 * marks, a heading's `#`, a quote's `>` and a list's bullet go; what they marked stays.
 *
 * Only what is surely a mark goes. A star counts when it hugs a word on its inside and stands free
 * on its outside, so `2 * 3 * 4`, `src/*.ts` and `src/**` stay whole; underscores are never
 * taken, since `__init__` and `a_b_c` are names far more often than emphasis.
 */
export function withoutMarks(text: string): string {
  return text
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+])\s+/gm, '')
    .replace(/\*\*(?=[^\s*])([\s\S]*?[^\s*])\*\*/g, '$1')
    .replace(/(^|[\s([])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?=$|[\s.,;:!?)\]])/gm, '$1$2')
    .replace(/`{1,3}([^`\n]+)`{1,3}/g, '$1')
    .replace(/```\w*/g, '');
}

/** The last line of a conversation for its row: whose it is, when it is the person's own. */
export function lastLine(c: Pick<ConversationSummary, 'last_text' | 'last_author'>): string {
  const said = c.last_text
    ? visible(cleanText(c.last_author === 'human' ? c.last_text : withoutMarks(c.last_text)))
    : '';
  const text = truncate(said.replace(/\s+/g, ' ').trim(), 120);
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

/** What of the board names an agent the chat's record has only a key for. */
type NamesBoard = Parameters<typeof agentLabel>[0];

/**
 * An agent by the name a person knows: the daemon's label, else its app's name. A record that has
 * only its key is named as the board names that agent ("Claude Code"); the key is the last resort.
 */
export function agentName(agent: ConversationTurn['agent'] | null | undefined, board?: NamesBoard): string | null {
  if (!agent) return null;
  if (agent.label) return visible(agent.label);
  if (agent.host) return hostName(agent.host);
  return agent.key ? agentLabel(board, agent.key, '') : null;
}

/** Who wrote a reply: the agent and its model when known. Never how much it read or wrote. */
export function authorWords(
  turn: Pick<ConversationTurn, 'author' | 'agent'>,
  board?: NamesBoard,
): { name: string; model: string | null } {
  if (turn.author === 'human') return { name: 'You', model: null };
  if (turn.author === 'system') return { name: 'Friday', model: null };
  return {
    name: agentName(turn.agent, board) ?? 'An agent',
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

/** A reason as a sentence of its own, after another sentence: first letter raised, one full stop. */
export function asSentence(text: string): string {
  const line = text.trim();
  return withFullStop(line.charAt(0).toUpperCase() + line.slice(1));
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
      return `${attemptHost(work) ?? 'The agent'} reached its usage limit`;
    case 'worker_starting':
      return 'Starting an agent…';
    case 'worker_blocked':
      return 'Couldn’t start an agent';
    default:
      return 'Waiting to start';
  }
}

/** A task Friday is still busy with: what the list of conversations calls "Running" (the daemon's own set). */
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
        headline: 'The plan is in progress',
        detail: `${planDone(goalTasks)} Some changes are ready for review below.`,
        tone: 'working',
      };
    }
    // Handed-in work the person is the one to check: nothing goes on until they do.
    return {
      headline: 'Needs input',
      detail: !check
        ? 'Respond below to continue.'
        : plan
          ? 'The agents finished. Review the changes.'
          : `${who} finished. Review the changes.`,
      tone: 'waiting',
    };
  }
  if (plan) {
    return { headline: 'The plan is in progress', detail: planDone(goalTasks), tone: 'working' };
  }
  if (!status) {
    return turn.mode === 'plan'
      ? { headline: 'Planning…', detail: 'Nothing starts until you approve the plan.', tone: 'working' }
      : { headline: 'Preparing…', detail: null, tone: 'working' };
  }
  switch (status) {
    case 'PROPOSED':
    case 'READY':
      return { headline: 'Waiting for an agent', detail: null, tone: 'waiting' };
    case 'ASSIGNED':
      return { headline: `${who} is starting`, detail: null, tone: 'working' };
    case 'RUNNING':
      return { headline: `${who} is working`, detail: null, tone: 'working' };
    case 'WAITING':
      return { headline: `${who} is waiting`, detail: null, tone: 'waiting' };
    case 'READY_FOR_VERIFICATION':
      return { headline: 'Finished, waiting for checks', detail: null, tone: 'working' };
    case 'VERIFYING':
      return { headline: 'Running checks…', detail: null, tone: 'working' };
    case 'REWORK':
      return { headline: `${who} is retrying`, detail: 'The checks didn’t pass.', tone: 'working' };
    case 'HARNESS_LOST':
      return { headline: `${who} was interrupted`, detail: 'Friday is resuming the task.', tone: 'waiting' };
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
  return `This didn’t get an answer.${why}`;
}

/** What a queued message says. */
export const QUEUED_WORDS = 'Queued. It starts when the previous message is done.';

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
      : 'Another agent';
  return `${primary} reached its usage limit. ${fallback} is continuing this task from the last checkpoint.`;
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
 * `declined`) are Friday's, and were printed as they are: "completed claim" (2026-12-05).
 */
const ATTEMPT_ENDED: Record<string, string> = {
  completed_claim: 'Finished',
  failed: 'Failed',
  cancelled: 'Canceled',
  released: 'Unassigned',
  declined: 'Didn’t start',
};

/**
 * How an attempt ended when its tool could not go on (2026-12-06), by the host failure the daemon
 * found for that attempt (`ended_by`). Its `outcome` says `failed`, but the work did not fail: an
 * attempt whose tool reached its usage limit, with another taking over, read "Failed".
 */
const ATTEMPT_ENDED_BY: Record<string, string> = {
  quota: 'Reached its usage limit',
  rate_limit: 'Reached a rate limit',
  auth: 'Wasn’t signed in',
  start: 'Couldn’t start',
  transport: 'Lost its connection',
  timeout: 'Stopped responding',
  runtime_unavailable: 'Wasn’t available',
};

/**
 * One attempt in a line: "Attempt 2 · Codex · GPT-6 Astra · Failed". An attempt whose record names
 * no app is named as the board names its agent; its key is the last resort.
 */
export function attemptLine(a: TurnAttempt, board?: NamesBoard): string {
  const who = a.host_label
    ? visible(a.host_label)
    : a.host
      ? hostName(a.host)
      : a.agent_key
        ? agentLabel(board, a.agent_key, '')
        : null;
  const model = a.model ? truncate(visible(modelName(a.model)), 60) : null;
  // A value this page does not know yet is still said in words, never with its underscores.
  const ended = a.ended_by
    ? wordsFor(ATTEMPT_ENDED_BY, a.ended_by.toLowerCase())
    : a.outcome
      ? wordsFor(ATTEMPT_ENDED, a.outcome.toLowerCase())
      : null;
  const how = a.ended_at ? (ended ?? 'Ended') : 'Running';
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
      return { text: 'Checks pending', tone: 'warn' };
    case 'skipped':
      return { text: 'Checks skipped', tone: 'warn' };
    default:
      return null;
  }
}

/** A check's outcome in words ("Passed", "Error"). */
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
  capability: 'Making a request',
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
      ? ' (needs your approval)'
      : current.decision === 'deny'
        ? ' (denied by Friday)'
        : current.decision === 'failed'
          ? ' (failed)'
          : '';
  return `${doing}${file}${how}`;
}
