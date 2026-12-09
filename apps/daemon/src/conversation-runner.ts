/**
 * What makes a conversation's messages run (2026-12-05, docs/CHAT_PLAN.md points 3, 18 and 21).
 *
 * A message a person sends is stored first, queued. It starts when it is the next of its line: a
 * goal is made for it with the conversation link (one command with the message's start), then a
 * question or one task goes the direct way (no planner, `startDirectGoal`) and a plan the plan
 * way (the goal asks for a plan, as the goal route's does). Its reply is written by the state
 * service in the command that takes the agent's result, or the plan's proposal.
 *
 * No line moves on a timer. A line moves on when a turn is replied to or ends
 * (`conversation.turn_replied`, `conversation.turn_changed`), and a sweep at start-up takes up what
 * a restart left: a message still queued with its line free, and a message whose direct start
 * stopped between its three commands (a goal with no plan yet, or with its first version still
 * PROPOSED).
 *
 * One thing is looked at again on a timer, and only while it waits: a task its person gave to a
 * tool with no worker that takes it now ("Codex", chosen in the reply box: none in the project
 * yet, or every one of them at work). The task is kept under the tool's name, so nobody else is
 * given it, and Friday's launcher is asked for a worker of that tool (`ensureWorker`); once it
 * says which worker, the task is kept for that one.
 */
import {
  type Actor,
  type ConversationSummary,
  type ConversationTurn,
  FridayError,
  type GoalView,
  isFridayError,
  type TurnCreateRequest,
  type TurnLane,
  type TurnPick,
} from '@friday/protocol';
import { connectionLabel } from '@friday/routing';
import { type ProjectRef, pcSetupGrants } from '@friday/sdk';
import type { FridayState } from '@friday/state';
import { buildConversationRecord, recordNamesItsTurn } from './conversation-record.js';
import { startDirectGoal } from './direct-goal.js';
import type { Logger } from './log.js';
import type { ManagedWorkers } from './not-started.js';
import type { RoutingService } from './routing.js';

const HUMAN: Actor = { kind: 'human', id: 'local-operator' };
const FRIDAY: Actor = { kind: 'system', id: 'friday' };
const LANES: readonly TurnLane[] = ['ask', 'work'];
const OPEN_GOAL = new Set(['OPEN', 'ACTIVE']);
const ENDED_TASK = new Set(['COMPLETED', 'CANCELLED', 'ABANDONED']);
/** What `assign_to` of a plan task takes (`AgentKeyRef` of the planner's schemas). */
const AGENT_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Hosts by the short names people use for them. */
const HOST_ALIASES: Record<string, string> = {
  claude: 'claude-code',
  'claude code': 'claude-code',
  agy: 'antigravity',
};
/** The tools Friday starts a worker of by itself (the agent launcher's `ON_DEMAND`). */
const STARTED_HOSTS = new Set(['claude-code', 'codex', 'antigravity']);
/** How often a task kept for a tool is looked at again while no worker of that tool has it. */
const HOST_RETRY_MS = 5000;
/** The efforts a task can be given (`TaskEffort` of the routing). */
const EFFORTS = new Set(['low', 'medium', 'high']);
/** Why a message made from an earlier turn does not start when that turn is not handed over with it. */
const TURN_GONE =
  'The message it is about was taken back, so nothing says what to do. Say what you want in your own words and send it again.';

/**
 * What a message says when a person pressed "Make this change" or "Make a plan" on an earlier
 * turn and typed nothing: the record names the turn it is about.
 */
export const FROM_TURN_TEXT: Record<'do' | 'plan', string> = {
  do: 'Make the change described in the turn this is about.',
  plan: 'Make a plan for what the turn this is about describes.',
};

export interface TurnRunnerDeps {
  state: FridayState;
  project: ProjectRef;
  logger: Logger;
  /** Model routing: the registry a chosen model is checked against. */
  routing?: RoutingService;
  /**
   * The workers Friday starts by itself: asked for one of the tool a person chose when that tool
   * has no agent in the project yet. Without it, or with nothing registered there, such a choice
   * is refused when it is sent.
   */
  workers?: Pick<ManagedWorkers, 'active' | 'ensureWorker' | 'note' | 'noteFor'>;
  /** Where this computer's setup is read from (`pcSetupGrants`): what its person turned off there. */
  env?: NodeJS.ProcessEnv;
  /** How often a task kept for a tool is looked at again (tests shorten it). */
  hostRetryMs?: number;
}

/** A message as the routes hand it over: the text may be left out when it acts on an earlier turn. */
export interface TurnInput {
  text?: string | undefined;
  mode: TurnCreateRequest['mode'];
  pick?: TurnPick | null | undefined;
  from_turn?: string | undefined;
}

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 480);

/** A reason as a sentence of its own: a plain first word is raised (a name or an id is not), one full stop. */
function asSentence(reason: string): string {
  const text = reason.trim();
  const first = /^[a-z]+(?=[\s,])/.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
  return /[.!?…]$/.test(first) ? first : `${first}.`;
}

/** A task is kept for an agent by its key, which a plan's task takes only as a plain one. */
function plainKey(key: string): string {
  if (AGENT_KEY.test(key)) return key;
  throw new FridayError(
    'invalid_request',
    `A task can’t be kept for the agent "${key}" because its name isn’t a plain key.`,
  );
}

export class TurnRunner {
  readonly #state: FridayState;
  readonly #pid: string;
  readonly #deps: TurnRunnerDeps;
  readonly #waiting = new Set<string>();
  /** Tasks kept under a tool's name until a worker of the tool is known, by task: the tool. */
  readonly #hostTasks = new Map<string, string>();
  /** Those of them the launcher is being asked about now. */
  readonly #asking = new Set<string>();
  #hostTimer: ReturnType<typeof setInterval> | null = null;
  #scheduled = false;
  #stopped = false;
  #unsubscribe: (() => void) | null = null;

  constructor(deps: TurnRunnerDeps) {
    this.#deps = deps;
    this.#state = deps.state;
    this.#pid = deps.project.project_id;
  }

  // ---------------------------------------------------------------- start and stop

  /** Listens for turns that end, then takes up what a restart left. */
  start(): void {
    if (this.#unsubscribe) return;
    this.#stopped = false;
    this.#unsubscribe = this.#state.transport.subscribe(
      { project_id: this.#pid, types: ['conversation.turn_replied', 'conversation.turn_changed'] },
      (e) => {
        const id = (e.payload as { conversation_id?: unknown }).conversation_id;
        if (typeof id === 'string') this.#later(id);
      },
    );
    try {
      this.sweep();
    } catch (e) {
      this.#deps.logger.warn('taking up the messages a restart left failed', { message: reasonOf(e) });
    }
  }

  stop(): void {
    this.#stopped = true;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#waiting.clear();
    if (this.#hostTimer) clearInterval(this.#hostTimer);
    this.#hostTimer = null;
    this.#hostTasks.clear();
  }

  /**
   * A line is looked at after the command that freed it has returned, never inside it: the event
   * arrives while that command's caller still holds the result it is about to answer with.
   */
  #later(conversationId: string): void {
    this.#waiting.add(conversationId);
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      const ids = [...this.#waiting];
      this.#waiting.clear();
      for (const id of ids) {
        try {
          this.pump(id);
        } catch (e) {
          this.#deps.logger.warn('starting the next message failed', { conversation_id: id, message: reasonOf(e) });
        }
      }
    });
  }

  // ---------------------------------------------------------------- sending

  /** A new conversation with its first message, which starts at once: its lines are free. */
  create(
    input: TurnInput,
    opts: { idempotency_key?: string } = {},
  ): { conversation: ConversationSummary; turn: ConversationTurn } {
    const first = this.#checked(input);
    const made = this.#state.conversations.create(this.#pid, HUMAN, { first }, opts);
    const turnId = (made.turn as ConversationTurn).id;
    this.pump(made.conversation.id);
    return {
      conversation: this.#state.conversations.summary(this.#pid, made.conversation.id),
      turn: this.#state.conversations.turn(this.#pid, turnId),
    };
  }

  /** A message joins its line, and starts when it heads it. Otherwise it stays queued. */
  send(conversationId: string, input: TurnInput, opts: { idempotency_key?: string } = {}): ConversationTurn {
    const turn = this.#state.conversations.addTurn(this.#pid, HUMAN, conversationId, this.#checked(input), opts);
    this.pump(conversationId);
    return this.#state.conversations.turn(this.#pid, turn.id);
  }

  /**
   * What is refused before the message is stored, so the person hears it at once: an agent nobody
   * knows here, a model that is not in the registry, a message with no words that acts on no
   * earlier turn, and a choice that would be kept and shown but never applied. A plan's tasks are
   * given out by Friday when the plan is approved, so a plan message takes no choice of who does
   * it; and an effort is one of the three a task can be given.
   */
  #checked(input: TurnInput): { text: string; mode: TurnInput['mode']; pick?: TurnPick | null; from_turn?: string } {
    const typed = input.text?.trim() ?? '';
    const text = typed || (input.from_turn && input.mode !== 'ask' ? FROM_TURN_TEXT[input.mode] : '');
    if (!text) throw new FridayError('invalid_request', 'A message needs text.');
    const pick = input.pick ?? null;
    if (input.mode === 'plan' && pick && (pick.agent || pick.model || pick.effort)) {
      throw new FridayError(
        'invalid_request',
        'A plan takes no choice of agent, model or effort. Friday assigns its tasks when you approve it, and you can assign each task to an agent then. Send it with "Auto".',
      );
    }
    if (pick?.effort && !EFFORTS.has(pick.effort)) {
      throw new FridayError('invalid_request', `"${pick.effort}" isn’t an effort. Choose low, medium or high.`);
    }
    if (pick?.agent) this.#agentFor(pick.agent);
    if (pick?.model) {
      const routing = this.#deps.routing;
      if (!routing) throw new FridayError('capability_unsupported', 'this daemon routes no models');
      routing.refreshHostModels();
      if (!routing.models.some((m) => m.id === pick.model)) {
        throw new FridayError('invalid_request', `${pick.model} isn’t a model Friday knows here.`);
      }
    }
    return {
      text,
      mode: input.mode,
      ...(input.pick !== undefined ? { pick } : {}),
      ...(input.from_turn ? { from_turn: input.from_turn } : {}),
    };
  }

  /**
   * The key a task is kept under for a person's choice: an agent's key, or a tool ("codex",
   * "claude-code"). A tool Friday starts workers of means a worker of it that takes the task now:
   * one that is connected, that Friday pushes work to, and that has nothing in hand. With none
   * such it means the tool itself: the task is kept under the tool's name and the launcher is
   * asked for a worker of it (`#keptForHost`), which names one that is on its way, starts a second
   * one behind a busy one, or says why the task waits. A worker at work on something else, and a
   * window its person prompts themselves, are never what a pick of the tool is kept for: kept for
   * one of those by a person's own choice, which does not run out, the task would start no worker
   * and wait for as long as that one is busy or its person away (review of 2026-12-05).
   *
   * Without a launcher, and for a tool Friday starts no workers of, it is the agent of the tool
   * that can take the work soonest, else the one that was here last, as before.
   *
   * Refused, in words the person can act on: a tool they turned off in this computer's setup, a
   * tool Friday's launcher did not find here, and a name that is neither an agent nor a tool
   * Friday can start.
   */
  #agentFor(name: string): string {
    const state = this.#state;
    const now = state.clock.now();
    const agents = state.q.agents(this.#pid).filter((a) => !a.shadow && a.status !== 'TERMINATED');
    const hostOf = (a: (typeof agents)[number]): string | null =>
      (a.harness_id && state.q.findHarness(a.harness_id)?.vendor) || null;
    const wanted = name.trim();
    const byKey = agents.find((a) => a.agent_key === wanted);
    if (byKey) {
      this.#allowed(hostOf(byKey));
      return plainKey(byKey.agent_key);
    }
    const host = HOST_ALIASES[wanted.toLowerCase()] ?? wanted.toLowerCase();
    const rank = (a: (typeof agents)[number]): number => {
      const live = Boolean(a.harness_id && state.q.isHarnessLive(a.harness_id, now));
      return (live ? 0 : 2) + (a.current_task_id ? 1 : 0);
    };
    const ofHost = agents
      .filter((a) => hostOf(a) === host)
      .sort((a, b) => rank(a) - rank(b) || b.updated_at.localeCompare(a.updated_at));
    const started = STARTED_HOSTS.has(host);
    if (started || ofHost.length) this.#allowed(host);
    const best = ofHost[0];
    const connected = best && rank(best) < 2 ? best : null;
    if (started && this.#deps.workers?.active) {
      // A worker of it that takes the task now (the launcher's own measure of a free one).
      const kept = new Set(
        state.q.tasks(this.#pid, { statuses: ['READY'] }).flatMap((t) => t.reserved_for_agent_key ?? []),
      );
      const free = ofHost.find((a) => {
        const h = a.harness_id ? state.q.findHarness(a.harness_id) : undefined;
        return (
          h !== undefined &&
          h.attach_mode === 'spawn' &&
          state.q.isHarnessLive(h.harness_id, now) &&
          typeof h.capabilities?.pilot_task_id !== 'string' &&
          state.enforcementGap(h) === null &&
          a.status === 'AVAILABLE' &&
          !a.current_task_id &&
          // A task kept for it that it has not taken yet is work in hand, as it is for the launcher.
          !kept.has(a.agent_key)
        );
      });
      if (free) return plainKey(free.agent_key);
      // The tool is not on this computer for Friday to start, and one of its agents is connected
      // all the same (a window its person opened): that one is all there is, so it is kept for it.
      if (connected && this.#missing(host)) return plainKey(connected.agent_key);
      this.#found(host);
      return host;
    }
    // An agent of it: the one that can take the work soonest, else the one that was here last.
    if (best) return plainKey(best.agent_key);
    throw new FridayError(
      'invalid_request',
      started
        ? `No ${connectionLabel(host)} agent has worked in this project yet, and this Friday starts none by itself. Choose Auto, or choose one that is listed.`
        : `No agent "${wanted}" has worked in this project yet. Choose Auto, or choose one that is listed.`,
      { agent: wanted },
    );
  }

  /** A tool its person turned off in this computer's setup is given nothing, read anew each time. */
  #allowed(host: string | null): void {
    if (!host || !pcSetupGrants(this.#deps.env).disabled.includes(host)) return;
    throw new FridayError(
      'invalid_request',
      `${connectionLabel(host)} is turned off in Friday’s setup on this computer. Turn it on there, or choose Auto.`,
      { host },
    );
  }

  /**
   * A tool Friday's launcher looked for on this computer and did not find is not waited for: what
   * the launcher recorded of it last says so (`recordEvidence` of the agent launcher). A tool it
   * has not looked for yet passes; the launcher says on the task what is in the way.
   */
  #found(host: string): void {
    if (!this.#missing(host)) return;
    throw new FridayError(
      'invalid_request',
      `${connectionLabel(host)} was not found on this computer. Install it and sign in, or choose Auto.`,
      { host },
    );
  }

  /** Whether the launcher looked for a tool on this computer last and did not find it. */
  #missing(host: string): boolean {
    const seen = this.#state.q
      .readinessEvidence(this.#pid, { host, model: null })
      .find((e) => e.stage === 'detected' && e.source === 'agent launcher');
    return seen?.status === 'failed';
  }

  // ---------------------------------------------------------------- starting

  /** Starts what can start in a conversation: the oldest queued message of each line that is free. */
  pump(conversationId: string): void {
    if (this.#stopped) return;
    for (const lane of LANES) {
      // A message that cannot start is marked failed and the next one is looked at: bounded.
      for (let i = 0; i < 200; i += 1) {
        const next = this.#state.conversations.nextQueued(this.#pid, conversationId, lane);
        if (!next || !this.#begin(conversationId, next)) break;
      }
    }
  }

  /**
   * Takes up what no event will wake: a message whose direct start stopped half-way is finished,
   * and the head of every free line starts.
   */
  sweep(): void {
    if (this.#stopped) return;
    const conversations = this.#state.conversations;
    for (const turn of conversations.messagesWithStatus(this.#pid, ['running'])) {
      if (turn.mode === 'plan' || !turn.goal_id) continue;
      const goal = this.#state.q.findGoal(this.#pid, turn.goal_id);
      try {
        if (goal?.status === 'OPEN') this.#direct(conversations.conversationOf(this.#pid, turn.id), turn, goal);
        // The model the person chose is a fourth command, written after the approval that set the
        // goal to work: a stop between the two left the task without it. Nothing has run yet, so
        // the choice still decides who takes it.
        else if (goal?.status === 'ACTIVE') {
          const task = this.#state.q.goalTasks(this.#pid, goal.goal_id)[0];
          if (task && this.#state.q.runs(task.task_id).length === 0) this.#pin(turn, task.task_id);
          // Kept for a tool whose worker was not known yet when the daemon stopped: asked for again.
          if (task) this.#keptForHost(turn, task);
        }
      } catch (e) {
        this.#deps.logger.warn('finishing the start of a message failed', { turn_id: turn.id, message: reasonOf(e) });
      }
    }
    for (const turn of conversations.startable(this.#pid)) {
      try {
        this.pump(conversations.conversationOf(this.#pid, turn.id));
      } catch (e) {
        this.#deps.logger.warn('starting a waiting message failed', { turn_id: turn.id, message: reasonOf(e) });
      }
    }
  }

  /**
   * Starts the head of a line. True when the message left the line (it runs, or it could not start
   * and says so); false when it was left as it is.
   */
  #begin(conversationId: string, turn: ConversationTurn): boolean {
    const conversations = this.#state.conversations;
    const mode = turn.mode ?? 'ask';
    let goal: GoalView;
    let record: string | null = null;
    try {
      // A plan's goal is the person's words alone, like a question's and a task's: the planner is
      // handed the record beside the goal when it is asked (`recordOfGoal`), an agent in its task.
      record = this.#record(conversationId, turn);
      this.#named(turn, record);
      goal = this.#state.createGoal(
        this.#pid,
        HUMAN,
        { request: turn.text, mode },
        { conversation: { conversation_id: conversationId, turn_id: turn.id } },
      );
    } catch (e) {
      // Taken back, or not its turn after all (the state service keeps the order): nothing to do.
      const now = conversations.turn(this.#pid, turn.id);
      if (now.status !== 'queued' || (isFridayError(e) && e.errorName === 'invalid_state_transition')) return false;
      this.#fail(turn.id, null, `Friday couldn’t start this. ${asSentence(reasonOf(e))}`);
      return true;
    }
    if (mode !== 'plan') this.#direct(conversationId, turn, goal, record);
    return true;
  }

  /**
   * The direct way of a question or one task, finished from wherever it stands. `built` is the
   * record already made for it (a message that starts now); a start taken up later makes its own.
   */
  #direct(conversationId: string, turn: ConversationTurn, goal: GoalView, built?: string | null): void {
    try {
      // The record is written into the task when its plan is: a goal that has one keeps it.
      const started = !goal.plan_id;
      const record = !started ? null : built !== undefined ? built : this.#record(conversationId, turn);
      if (started) this.#named(turn, record);
      const task = startDirectGoal(this.#state, this.#pid, HUMAN, goal, {
        record,
        assign_to: started && turn.pick?.agent ? this.#agentFor(turn.pick.agent) : null,
      });
      if (task) {
        this.#pin(turn, task.task_id);
        this.#keptForHost(turn, task);
      }
    } catch (e) {
      this.#fail(turn.id, goal.goal_id, `Friday couldn’t start this. ${asSentence(reasonOf(e))}`);
    }
  }

  /** The person's own choice of model for this one task: the routing pin of a task, written once. */
  #pin(turn: ConversationTurn, taskId: string): void {
    const model = turn.pick?.model;
    if (!model || this.#pinned(taskId)) return;
    this.#state.pinRouting(this.#pid, HUMAN, {
      scope: 'task',
      target: taskId,
      model,
      sensitive: false,
      needs_vision: false,
      until: null,
      note: 'chosen for this message',
    });
  }

  /**
   * A message made from an earlier turn ("Make this change", "Make a plan") starts only when that
   * turn goes with it. Its own words may be one fixed sentence that says nothing without the turn:
   * a task of the whole project whose brief was "make the change described in the turn this is
   * about", with no such turn, is not started. The record gives that turn its room first, so a
   * record without it means the turn is no longer part of the conversation.
   */
  #named(turn: ConversationTurn, record: string | null): void {
    if (!turn.from_turn || recordNamesItsTurn(record)) return;
    throw new FridayError('invalid_request', TURN_GONE, { from_turn: turn.from_turn });
  }

  #pinned(taskId: string): boolean {
    return this.#state.q
      .routingPins(this.#pid, this.#state.clock.now())
      .some((p) => p.scope === 'task' && p.target === taskId && Boolean(p.model));
  }

  /** What came before this message in its conversation, for the agent that takes it. */
  #record(conversationId: string, turn: ConversationTurn): string | null {
    const { turns } = this.#state.conversations.get(this.#pid, conversationId);
    return buildConversationRecord(turns, turn.position, {
      redact: (text) => this.#state.redactor.redactString(text).value,
      fromTurn: turn.from_turn ?? null,
    });
  }

  // ---------------------------------------------------------------- a tool with no agent yet

  /**
   * A task that stands kept under the name of the tool its person chose, with no agent of that
   * name: the launcher is asked for a worker of the tool, now and again until one has the task.
   * Read from the task as it stands, so it holds after a restart and for a start taken up later.
   */
  #keptForHost(
    turn: ConversationTurn,
    task: { task_id: string; status: string; reserved_for_agent_key: string | null },
  ) {
    const named = turn.pick?.agent?.trim().toLowerCase();
    const host = named ? (HOST_ALIASES[named] ?? named) : null;
    if (!host || !STARTED_HOSTS.has(host) || !this.#deps.workers) return;
    if (task.status !== 'READY' || task.reserved_for_agent_key !== host) return;
    if (this.#state.q.agentByKey(this.#pid, host)) return;
    this.#hostTasks.set(task.task_id, host);
    // The board's words until the launcher has its own: nobody is told to connect an agent called "codex".
    if (this.#deps.workers.active && !this.#deps.workers.noteFor(task.task_id)) {
      this.#deps.workers.note(task.task_id, {
        code: 'worker_starting',
        text: `Friday is starting ${connectionLabel(host)} for it`,
      });
    }
    this.#askHost(task.task_id, host);
    if (!this.#hostTimer && !this.#stopped) {
      this.#hostTimer = setInterval(() => this.#lookAgain(), this.#deps.hostRetryMs ?? HOST_RETRY_MS);
      this.#hostTimer.unref();
    }
  }

  /** Whether a task still waits under a tool's name: a person may have given it to someone meanwhile. */
  #waitsFor(taskId: string, host: string): boolean {
    const task = this.#state.q.findTask(this.#pid, taskId);
    return task?.status === 'READY' && task.reserved_for_agent_key === host;
  }

  /**
   * Asks the launcher for a worker of the tool a task is kept for. It answers with the worker
   * that takes it (one that is free, one on its way, or the one it started now), and the task is
   * kept for that worker from then on, as if the person had named it: the coordinator hands it
   * over when the worker is connected and free, and the launcher brings that worker back if it
   * ends. With no worker named (the tool cannot be started now, or every worker of it is busy)
   * the task stays as it is, with the launcher's reason on the board, and is looked at again.
   *
   * So it does when the worker named was not started for this task and has other work in hand: one
   * that comes back with the work it held. (One on its way for a message sent a moment earlier is
   * not named by the launcher, which starts a second worker at once.) Kept for that one by a
   * person's choice, which does not run out, this task would wait for as long as the other takes
   * and start nobody; left under the tool's name, the next look finds the worker busy and has the
   * launcher start a second one, or names the first once it is free.
   */
  #askHost(taskId: string, host: string): void {
    const workers = this.#deps.workers;
    if (!workers || this.#stopped || this.#asking.has(taskId)) return;
    if (!this.#waitsFor(taskId, host)) {
      this.#hostTasks.delete(taskId);
      return;
    }
    // Nothing starts workers here (yet: the launcher mounts itself after the daemon is built).
    if (!workers.active) return;
    this.#asking.add(taskId);
    void workers
      .ensureWorker({ taskId, harness: host })
      .then((answer) => {
        this.#asking.delete(taskId);
        if (this.#stopped || !answer.agent_key || answer.agent_key === host) return;
        if (!answer.started && this.#inHand(answer.agent_key, taskId)) return;
        if (this.#waitsFor(taskId, host)) this.#state.assignTask(this.#pid, HUMAN, taskId, answer.agent_key);
        this.#hostTasks.delete(taskId);
      })
      .catch((e) => {
        this.#asking.delete(taskId);
        if (this.#stopped) return;
        this.#deps.logger.warn('a task kept for a tool was not given to its worker', {
          task_id: taskId,
          host,
          message: reasonOf(e),
        });
      });
  }

  /** Whether a worker has work other than this task: a task it is at, or one kept for it (the launcher's `workOf`). */
  #inHand(key: string, taskId: string): boolean {
    const agent = this.#state.q.agentByKey(this.#pid, key);
    if (agent?.current_task_id && agent.current_task_id !== taskId) return true;
    return this.#state.q
      .tasks(this.#pid, { statuses: ['READY', 'ASSIGNED', 'RUNNING', 'WAITING', 'HARNESS_LOST'] })
      .some(
        (t) =>
          t.task_id !== taskId &&
          (t.status === 'READY'
            ? t.reserved_for_agent_key === key
            : Boolean(agent) && t.assigned_agent_id === agent?.agent_id),
      );
  }

  #lookAgain(): void {
    for (const [taskId, host] of [...this.#hostTasks]) {
      try {
        this.#askHost(taskId, host);
      } catch (e) {
        this.#deps.logger.warn('looking at a task kept for a tool failed', { task_id: taskId, message: reasonOf(e) });
      }
    }
    if (this.#hostTasks.size === 0 && this.#hostTimer) {
      clearInterval(this.#hostTimer);
      this.#hostTimer = null;
    }
  }

  /** A message that could not start says why and leaves its line; a goal made for it ends with it. */
  #fail(turnId: string, goalId: string | null, reason: string): void {
    const state = this.#state;
    try {
      state.conversations.changeTurn(this.#pid, FRIDAY, turnId, { status: 'failed' }, { reason });
    } catch (e) {
      this.#deps.logger.warn('a message that could not start was not marked', {
        turn_id: turnId,
        message: reasonOf(e),
      });
    }
    if (!goalId) return;
    try {
      const goal = state.q.findGoal(this.#pid, goalId);
      if (goal && OPEN_GOAL.has(goal.status)) state.cancelGoal(this.#pid, FRIDAY, goalId, reason);
    } catch (e) {
      this.#deps.logger.warn('the goal of a message that could not start was not closed', {
        goal_id: goalId,
        message: reasonOf(e),
      });
    }
  }

  // ---------------------------------------------------------------- stopping

  /**
   * A queued message leaves its line. A message at work is stopped: its task is cancelled (which
   * ends the goal of a question or one task with it), and a plan's goal is cancelled. The same
   * request again finds it cancelled, or its goal cancelled, and changes nothing.
   */
  cancel(conversationId: string, turnId: string): ConversationTurn {
    const state = this.#state;
    const conversations = state.conversations;
    const turn = conversations.turn(this.#pid, turnId);
    if (conversations.conversationOf(this.#pid, turnId) !== conversationId) {
      throw new FridayError('message_not_found', `turn ${turnId} not found`);
    }
    if (turn.kind !== 'message')
      throw new FridayError('invalid_request', `turn ${turnId} is a reply; a message is stopped`);
    if (turn.status === 'cancelled') return turn;
    const reason = 'stopped by you';
    if (turn.status === 'queued') {
      return conversations.changeTurn(this.#pid, HUMAN, turnId, { status: 'cancelled' }, { reason });
    }
    const goal = turn.goal_id ? state.q.findGoal(this.#pid, turn.goal_id) : undefined;
    if (goal && OPEN_GOAL.has(goal.status)) {
      const live = state.q.goalTasks(this.#pid, goal.goal_id).filter((t) => !ENDED_TASK.has(t.status));
      if (goal.mode === 'plan' || (live.length === 0 && turn.status === 'running')) {
        state.cancelGoal(this.#pid, HUMAN, goal.goal_id, reason);
      } else if (live.length > 0) {
        for (const t of live) state.cancelTask(this.#pid, HUMAN, t.task_id, reason);
      } else {
        throw new FridayError('invalid_state_transition', `turn ${turnId} is ${turn.status}; nothing of it is at work`);
      }
    } else if (turn.status === 'running') {
      // Its goal is gone or ended and nothing said so to the message: it ends here.
      conversations.changeTurn(this.#pid, HUMAN, turnId, { status: 'cancelled' }, { reason });
    } else if (goal?.status === 'CANCELLED') {
      // A message that had its reply and was stopped while its work went on stays answered, with
      // its goal cancelled: the same Stop again finds the stop that stands and changes nothing.
      return turn;
    } else {
      throw new FridayError('invalid_state_transition', `turn ${turnId} is ${turn.status}; nothing of it is at work`);
    }
    return conversations.turn(this.#pid, turnId);
  }
}
