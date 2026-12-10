/**
 * Conversations over the operator API (2026-12-05, docs/CHAT_PLAN.md): the list, one conversation
 * with its turns, sending a message, stopping one, what the person has seen, and the conversation
 * of a goal made on the Canvas or from the CLI.
 *
 * The state service keeps the turns and reads each message's work from its goal's records. What
 * only the daemon knows is added here, each time a view is read: why a task that has not started
 * is not at work (the board's own words, `whyNotStarted`), that handed-in work waits for the
 * person's check (the board's rule for "Work to check"), and that a finished goal waits to be
 * landed (the board's rule for "Ready to land"). A conversation's state follows from the same
 * facts: it waits for the person while one of those two waits, and it is not "working" while
 * Friday could start no worker for what it holds.
 */
import {
  type Actor,
  ConversationReadRequest,
  type ConversationSummary,
  type ConversationTurn,
  FridayError,
  type TaskView,
  type TokenClass,
  TURN_TEXT_MAX,
  TurnMode,
  TurnPick,
  type TurnWork,
} from '@friday/protocol';
import type { ProjectRef } from '@friday/sdk';
import type { FridayState } from '@friday/state';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from './app.js';
import type { TurnRunner } from './conversation-runner.js';
import { goalWork, landedGoals } from './land.js';
import { type NotStartedFacts, notStartedFacts, whyNotStarted } from './not-started.js';

export interface ConversationRouteDeps {
  app: Hono<AppEnv>;
  allow: (...classes: TokenClass[]) => MiddlewareHandler<AppEnv>;
  json: (c: Context<AppEnv>) => Promise<Record<string, unknown>>;
  state: FridayState;
  project: ProjectRef;
  human: Actor;
  /** Starts, queues and stops messages; without it the conversations can be read and nothing sent. */
  runner: TurnRunner | undefined;
  /** Whether Friday checks handed-in work by itself (`verification.auto_on_completion`, once trusted). */
  autoVerifies?: () => boolean;
}

/**
 * A message as it is sent. Nothing else is taken: an unknown field is refused, not dropped. `text`
 * may be left out only with `from_turn` and a mode of `do` or `plan` ("Make this change", "Make a
 * plan" pressed on an earlier turn); the runner then says so in fixed words.
 */
export const TurnBody = z
  .object({
    text: z.string().trim().max(TURN_TEXT_MAX).optional(),
    mode: TurnMode.default('ask'),
    pick: TurnPick.nullable().optional(),
    from_turn: z.string().min(1).max(200).optional(),
  })
  .strict();

/** The first message of a new conversation: it has no earlier turn to act on. */
export const FirstTurnBody = TurnBody.omit({ from_turn: true }).strict();

const ReadBody = ConversationReadRequest.strict();
const NoBody = z.object({}).strict();

/** What the daemon reads once for all the conversations of one answer. */
interface SummaryFacts {
  /** Read on first use: only a conversation that says "working" asks why its tasks have not started. */
  readonly waits: NotStartedFacts;
  landed: ReadonlySet<string>;
  /** The tasks whose handed-in work waits for the person's check, by goal. */
  checks: ReadonlyMap<string, readonly string[]>;
}

/** The same, with what the turns of one conversation need. */
interface ViewFacts extends SummaryFacts {
  /** Why a message that could not start did not, by turn, from the conversation's own events. */
  ended: ReadonlyMap<string, string>;
}

/**
 * With Friday checking by itself, work that still waits after this long is the person's to check:
 * the same time as the board's "Work to check" (`VERIFY_STUCK_MS` of the interface).
 */
export const CHECK_STUCK_MS = 60_000;

/**
 * Whether a task's handed-in work waits for the person's check. Not while Friday is the one to
 * check it (`byItself`: automatic checks are on, or the task is a question, which is always checked
 * at once) unless that did not happen in a minute; never once the checks run or are done, since
 * the task has left this status by then.
 */
export function awaitsYourCheck(
  task: Pick<TaskView, 'status' | 'updated_at'>,
  byItself: boolean,
  nowMs: number,
): boolean {
  if (task.status !== 'READY_FOR_VERIFICATION') return false;
  if (!byItself) return true;
  const since = Date.parse(task.updated_at);
  return !Number.isFinite(since) || nowMs - since >= CHECK_STUCK_MS;
}

/** A task Friday is still busy with: what a conversation's "working" counts (the state service's own set). */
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

const NO_WORK: TurnWork = {
  goal_status: null,
  task_status: null,
  wait: null,
  workspace: null,
  attempts: [],
  changed_paths: [],
  checks: [],
  verification: null,
  decisions: [],
  planner_calls: 0,
};

/** A finished goal waits for its Land button by the board's rule: completed, not a question, work on its branch, not landed. */
export function awaitsLanding(
  state: FridayState,
  projectId: string,
  goalId: string,
  landed: ReadonlySet<string>,
): boolean {
  const goal = state.q.findGoal(projectId, goalId);
  if (goal?.status !== 'COMPLETED' || goal.mode === 'ask' || landed.has(goalId)) return false;
  return goalWork(state, projectId, goalId) !== 'folder';
}

function summaryFacts(state: FridayState, projectId: string, autoVerifies: boolean): SummaryFacts {
  const nowMs = state.clock.nowMs();
  const checks = new Map<string, string[]>();
  const asked = new Map<string, boolean>();
  const isQuestion = (goalId: string): boolean => {
    let is = asked.get(goalId);
    if (is === undefined) {
      is = state.q.findGoal(projectId, goalId)?.mode === 'ask';
      asked.set(goalId, is);
    }
    return is;
  };
  for (const task of state.q.tasks(projectId, { statuses: ['READY_FOR_VERIFICATION'] })) {
    if (!task.goal_id || !awaitsYourCheck(task, autoVerifies || isQuestion(task.goal_id), nowMs)) continue;
    checks.set(task.goal_id, [...(checks.get(task.goal_id) ?? []), task.task_id]);
  }
  let waits: NotStartedFacts | null = null;
  return {
    get waits() {
      waits ??= notStartedFacts(state, projectId, nowMs);
      return waits;
    },
    landed: new Set(landedGoals(state, projectId).keys()),
    checks,
  };
}

function turnFacts(
  state: FridayState,
  projectId: string,
  conversationId: string | null,
  autoVerifies: boolean,
): ViewFacts {
  const ended = new Map<string, string>();
  if (conversationId) {
    const events = state.store.readByRef(projectId, 'conversation', conversationId, {
      types: ['conversation.turn_changed'],
      desc: true,
      limit: 500,
    });
    for (const e of events) {
      const p = e.payload as { turn_id?: unknown; reason?: unknown; changes?: { status?: unknown } };
      if (typeof p.turn_id !== 'string' || typeof p.reason !== 'string' || !p.changes?.status) continue;
      if (!ended.has(p.turn_id)) ended.set(p.turn_id, p.reason);
    }
  }
  const facts = summaryFacts(state, projectId, autoVerifies);
  return {
    get waits() {
      return facts.waits;
    },
    landed: facts.landed,
    checks: facts.checks,
    ended,
  };
}

/** A turn as the state service gives it, with what only the daemon knows filled in. */
export function withDaemonFacts(
  state: FridayState,
  projectId: string,
  turn: ConversationTurn,
  facts: ViewFacts,
): ConversationTurn {
  if (turn.kind !== 'message') return turn;
  if (!turn.work) {
    // A message Friday could not start has no goal to read its work from: it still says why.
    const why = turn.status === 'failed' ? facts.ended.get(turn.id) : undefined;
    return why ? { ...turn, work: { ...NO_WORK, wait: { code: 'not_started', text: why } } } : turn;
  }
  let wait = turn.work.wait;
  const task = !wait && turn.task_id ? state.q.findTask(projectId, turn.task_id) : undefined;
  if (task) {
    const w = whyNotStarted(state, projectId, task, facts.waits);
    if (w) wait = { code: w.code, text: w.text };
  }
  if (!wait && !turn.task_id && turn.status === 'failed') {
    const why = facts.ended.get(turn.id);
    if (why) wait = { code: 'not_started', text: why };
  }
  const decisions = [...turn.work.decisions];
  // Handed-in work the person is the one to check: the card opens the same "Check the task" dialog.
  for (const id of (turn.goal_id && facts.checks.get(turn.goal_id)) || []) decisions.push({ kind: 'check', id });
  if (turn.goal_id && awaitsLanding(state, projectId, turn.goal_id, facts.landed)) {
    decisions.push({ kind: 'land', id: turn.goal_id });
  }
  return { ...turn, work: { ...turn.work, wait, decisions } };
}

/**
 * Whether nothing of a conversation's work is going on because Friday could start no worker for
 * it: every task it is busy with has not started, and the board says of each that no worker could
 * be started. One task at work, handed in or held back for another reason, or a goal with no task
 * yet (its plan is being written), and the conversation is still working.
 */
function noWorkerFor(state: FridayState, projectId: string, goalIds: readonly string[], facts: SummaryFacts): boolean {
  let blocked = 0;
  for (const goalId of goalIds) {
    const goal = state.q.findGoal(projectId, goalId);
    if (!goal || !OPEN_GOAL.has(goal.status)) continue;
    const tasks = state.q.goalTasks(projectId, goalId);
    if (!tasks.length) return false;
    for (const task of tasks) {
      if (!LIVE_TASK.has(task.status)) continue;
      if (task.status !== 'READY') return false;
      if (whyNotStarted(state, projectId, task, facts.waits)?.code !== 'worker_blocked') return false;
      blocked += 1;
    }
  }
  return blocked > 0;
}

/**
 * A conversation's state with what only the daemon knows. Work that waits for the person's check
 * and a goal that waits to be landed wait for the person, like a plan to approve. A conversation
 * the state service calls "working" whose work could not start for want of a worker is "blocked".
 */
export function withDaemonState(
  state: FridayState,
  projectId: string,
  summary: ConversationSummary,
  facts: SummaryFacts,
): ConversationSummary {
  const lands = summary.goal_ids.filter((g) => awaitsLanding(state, projectId, g, facts.landed)).length;
  const checks = summary.goal_ids.reduce((n, g) => n + (facts.checks.get(g)?.length ?? 0), 0);
  if (lands + checks > 0) return { ...summary, waiting: summary.waiting + lands + checks, state: 'waiting' };
  if (summary.state === 'working' && noWorkerFor(state, projectId, summary.goal_ids, facts)) {
    return { ...summary, state: 'blocked' };
  }
  return summary;
}

export function mountConversationRoutes(d: ConversationRouteDeps): void {
  const { app, allow, json, state, project, human } = d;
  const pid = project.project_id;
  const P = '/api/v1/projects/:pid';
  const op = allow('operator');
  const runner = (): TurnRunner => {
    if (!d.runner) throw new FridayError('capability_unsupported', 'this daemon runs no conversations');
    return d.runner;
  };
  const keyOf = (c: Context<AppEnv>) => {
    const key = c.req.header('idempotency-key');
    return key ? { idempotency_key: key } : {};
  };
  const auto = () => d.autoVerifies?.() === true;
  const summaryOf = (cid: string) =>
    withDaemonState(state, pid, state.conversations.summary(pid, cid), summaryFacts(state, pid, auto()));
  const turnOf = (cid: string, turn: ConversationTurn) =>
    withDaemonFacts(state, pid, turn, turnFacts(state, pid, cid, auto()));
  /** A turn named in a path belongs to the conversation named before it. */
  const turnIn = (cid: string, tid: string): void => {
    state.conversations.summary(pid, cid);
    if (state.conversations.conversationOf(pid, tid) !== cid) {
      throw new FridayError('message_not_found', `turn ${tid} not found`);
    }
  };

  /** The project's conversations, the one that changed last first. */
  app.get(`${P}/conversations`, op, (c) => {
    const facts = summaryFacts(state, pid, auto());
    return c.json({ conversations: state.conversations.list(pid).map((s) => withDaemonState(state, pid, s, facts)) });
  });

  /** A new conversation with its first message, which starts at once. */
  app.post(`${P}/conversations`, op, async (c) => {
    const body = FirstTurnBody.parse(await json(c));
    const made = runner().create(body, keyOf(c));
    return c.json(
      { conversation: summaryOf(made.conversation.id), turn: turnOf(made.conversation.id, made.turn) },
      201,
    );
  });

  /** One conversation: every turn in order, each message with its work as it stands now. */
  app.get(`${P}/conversations/:cid`, op, (c) => {
    const cid = c.req.param('cid');
    const detail = state.conversations.get(pid, cid);
    const facts = turnFacts(state, pid, cid, auto());
    return c.json({
      conversation: withDaemonState(state, pid, detail.conversation, facts),
      turns: detail.turns.map((t) => withDaemonFacts(state, pid, t, facts)),
    });
  });

  /** A message joins its line: it runs when it heads it, and is stored queued until then. */
  app.post(`${P}/conversations/:cid/turns`, op, async (c) => {
    const cid = c.req.param('cid');
    const body = TurnBody.parse(await json(c));
    const turn = runner().send(cid, body, keyOf(c));
    return c.json({ turn: turnOf(cid, turn) }, 201);
  });

  /** Takes a queued message out of its line, or stops a message at work. Twice has one effect. */
  app.post(`${P}/conversations/:cid/turns/:tid/cancel`, op, async (c) => {
    const cid = c.req.param('cid');
    const tid = c.req.param('tid');
    NoBody.parse(await json(c));
    turnIn(cid, tid);
    return c.json({ turn: turnOf(cid, runner().cancel(cid, tid)) });
  });

  /** The person saw the conversation up to a position; it only moves forward. */
  app.post(`${P}/conversations/:cid/read`, op, async (c) => {
    const cid = c.req.param('cid');
    const { position } = ReadBody.parse(await json(c));
    state.conversations.markRead(pid, human, cid, position);
    return c.json({ conversation: summaryOf(cid) });
  });

  /** The conversation of a goal, made on first use for a goal older than conversations. */
  app.post(`${P}/goals/:gid/conversation`, op, async (c) => {
    NoBody.parse(await json(c));
    return c.json({
      conversation_id: state.conversations.ensureForGoal(pid, human, c.req.param('gid')).conversation_id,
    });
  });
}
