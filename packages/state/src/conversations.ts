import { fromJson } from '@friday/db';
import {
  type Actor,
  type ConversationDetail,
  type ConversationEventPayload,
  ConversationEventPayloads,
  type ConversationEventType,
  type ConversationSummary,
  type ConversationTurn,
  FridayError,
  type GoalView,
  laneOf,
  type RunView,
  type TaskView,
  TURN_TEXT_MAX,
  type TurnAttempt,
  type TurnAuthor,
  TurnChanges,
  TurnCreateRequest,
  type TurnDecision,
  type TurnLane,
  type TurnMode,
  TurnNote,
  type TurnPick,
  type TurnRecord,
  type TurnStatus,
  type TurnWork,
} from '@friday/protocol';
import type { z } from 'zod';
import type { CommandContext } from './bus.js';
import type { FridayState } from './service.js';

interface ConversationRow {
  id: string;
  project_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  last_position: number;
  read_position: number;
}

interface TurnRow {
  id: string;
  project_id: string;
  conversation_id: string;
  position: number;
  kind: 'message' | 'reply';
  author: TurnAuthor;
  mode: TurnMode | null;
  status: TurnStatus;
  text: string;
  text_artifact_ref: string | null;
  reply_to: string | null;
  from_turn: string | null;
  goal_id: string | null;
  task_id: string | null;
  run_id: string | null;
  agent_key: string | null;
  connection: string | null;
  model: string | null;
  effort: string | null;
  pick_json: string | null;
  note_json: string | null;
  revision: string | null;
  created_at: string;
  updated_at: string;
}

/** The conversation a goal belongs to, and the message it is the goal of when it has one. */
export interface ConversationLink {
  goal_id: string;
  conversation_id: string;
  turn_id: string | null;
  linked_at: string;
}

/** Given to `createGoal`: the goal is made for this conversation, and for this message when named. */
export interface GoalConversationLink {
  conversation_id: string;
  turn_id?: string | null;
}

export interface ConversationCreateInput {
  /** Left out: the beginning of the first message. */
  title?: string;
  /** The first message, stored with the conversation in the same command. */
  first?: z.input<typeof TurnCreateRequest>;
}

/** The one reply of a message. */
export interface ReplyInput {
  /** The whole reply. Past `TURN_TEXT_MAX` its beginning is kept beside the turn and the rest in an artifact. */
  text: string;
  /** Who wrote it: an agent (default), or Friday itself (`system`). */
  author?: TurnAuthor;
  /** The artifact that already holds the whole text, so a long reply is not stored twice. */
  text_artifact_ref?: string | null;
  task_id?: string | null;
  run_id?: string | null;
  agent_key?: string | null;
  /** The host the agent ran on (the harness vendor: `claude-code`, `codex`, `antigravity`). */
  connection?: string | null;
  model?: string | null;
  effort?: string | null;
  note?: z.input<typeof TurnNote> | null;
  /** The project commit the reply was written against. */
  revision?: string | null;
  /** When it was written, for a reply recorded later than it was given. */
  at?: string;
}

/** What a task's agent handed in, as `submitResult` passes it on. */
export interface TaskReport {
  text: string;
  summary: string;
  /** The artifact that holds the whole answer, when one was stored. */
  artifact_ref: string | null;
}

/**
 * The reply of an agent that handed in its result without a word (a summary of spaces alone is a
 * valid result): said by Friday in its place, so taking the result never fails for want of text.
 */
const NO_WORDS = 'The agent finished without a summary.';

/** The first of these that says something, trimmed. */
function said(...texts: (string | null | undefined)[]): string | null {
  for (const text of texts) {
    const t = text?.trim();
    if (t) return t;
  }
  return null;
}

const HOST_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
};
const hostLabel = (host: string): string => HOST_LABELS[host] ?? host;

/** A task Friday is still busy with: it will go on without the person. */
const LIVE_TASK =
  "('READY','ASSIGNED','RUNNING','WAITING','READY_FOR_VERIFICATION','VERIFYING','REWORK','HARNESS_LOST')";

/** What `changeTurn` may do to a message's status; `running` comes from `startTurn`, `answered` also from a reply. */
const STATUS_MOVES: Record<TurnStatus, readonly TurnStatus[]> = {
  queued: ['cancelled', 'failed'],
  running: ['answered', 'failed', 'cancelled'],
  answered: [],
  failed: [],
  cancelled: [],
};

const TITLE_MAX = 80;
const PREVIEW_MAX = 240;
/** The worst outcome first: one check name keeps the worst a goal's tasks saw. */
const OUTCOME_RANK = ['failed', 'blocked', 'cancelled', 'running', 'queued', 'skipped', 'passed'];

/** Windows and macOS keep a file's capitals and find it by any: `readme.md` is `README.md` there. */
const CASE_BLIND = process.platform === 'win32' || process.platform === 'darwin';

/**
 * Paths with each file named once, sorted. Where the file system does not tell capitals apart, two
 * spellings of one file are one file, and the first one given is kept.
 */
export function eachFileOnce(paths: readonly string[], caseBlind = CASE_BLIND): string[] {
  const kept = new Map<string, string>();
  for (const p of paths) {
    const key = caseBlind ? p.toLowerCase() : p;
    if (p && !kept.has(key)) kept.set(key, p);
  }
  return [...kept.values()].sort();
}

const clip = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
};
const cut = (v: string | null | undefined, max: number): string | null => (v ? v.slice(0, max) : null);
const authorOf = (actor: Actor): TurnAuthor =>
  actor.kind === 'human' ? 'human' : actor.kind === 'agent' || actor.kind === 'harness' ? 'agent' : 'system';
const modesOf = (lane: TurnLane): string => (lane === 'ask' ? "('ask')" : "('do','plan')");

interface Claim {
  summary?: string;
  answer_ref?: string | null;
  answer_preview?: string;
  changed_paths?: string[];
  checks?: { name?: unknown; outcome?: unknown }[];
}

/**
 * Friday's own record of a chat (2026-12-05, docs/CHAT_PLAN.md §4): conversations, their turns in
 * a fixed order, and the goal each message became. A message waits in one of two lines (questions;
 * work), runs as one goal and gets one reply: the agent's own words, written in the command that
 * takes its result. What happened to the work (attempts, checks, changed files, decisions that
 * wait) is not copied here: `get` reads it from the goal's records each time. A host's session
 * handle is in no view of this service.
 */
export class ConversationService {
  constructor(private readonly state: FridayState) {}

  // ---------------------------------------------------------------- rows

  private conversationRow(projectId: string, conversationId: string): ConversationRow {
    const row = this.state.db
      .prepare('SELECT * FROM conversations WHERE project_id = ? AND id = ?')
      .get<ConversationRow>(projectId, conversationId);
    if (!row) throw new FridayError('message_not_found', `conversation ${conversationId} not found`);
    return row;
  }

  private findTurnRow(projectId: string, turnId: string): TurnRow | undefined {
    return this.state.db
      .prepare('SELECT * FROM conversation_turns WHERE project_id = ? AND id = ?')
      .get<TurnRow>(projectId, turnId);
  }

  private turnRow(projectId: string, turnId: string): TurnRow {
    const row = this.findTurnRow(projectId, turnId);
    if (!row) throw new FridayError('message_not_found', `turn ${turnId} not found`);
    return row;
  }

  private replyRow(messageId: string): TurnRow | undefined {
    return this.state.db
      .prepare("SELECT * FROM conversation_turns WHERE reply_to = ? AND kind = 'reply'")
      .get<TurnRow>(messageId);
  }

  private linkRow(projectId: string, goalId: string): ConversationLink | undefined {
    return this.state.db
      .prepare(
        'SELECT goal_id, conversation_id, turn_id, linked_at FROM conversation_goals WHERE project_id = ? AND goal_id = ?',
      )
      .get<ConversationLink>(projectId, goalId);
  }

  /** A running message of the line other than this one, if any: the line is taken. */
  private runningIn(conversationId: string, lane: TurnLane, exceptId = ''): string | undefined {
    return this.state.db
      .prepare(
        `SELECT id FROM conversation_turns WHERE conversation_id = ? AND kind = 'message' AND status = 'running'
           AND mode IN ${modesOf(lane)} AND id <> ? ORDER BY position LIMIT 1`,
      )
      .get<{ id: string }>(conversationId, exceptId)?.id;
  }

  /** A queued message of the line sent before this one, if any: it is next, not this one. */
  private queuedAhead(turn: TurnRow, lane: TurnLane): string | undefined {
    return this.state.db
      .prepare(
        `SELECT id FROM conversation_turns WHERE conversation_id = ? AND kind = 'message' AND status = 'queued'
           AND mode IN ${modesOf(lane)} AND position < ? ORDER BY position LIMIT 1`,
      )
      .get<{ id: string }>(turn.conversation_id, turn.position)?.id;
  }

  /** Every conversation event passes its strict schema before it is appended. */
  private emit<T extends ConversationEventType>(
    ctx: CommandContext,
    type: T,
    payload: ConversationEventPayload<T>,
    goalId?: string | null,
  ): void {
    const parsed = ConversationEventPayloads[type].safeParse(payload);
    if (!parsed.success) {
      throw new FridayError('schema_mismatch', `${type}: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    }
    ctx.emit({
      type,
      payload: parsed.data as Record<string, unknown>,
      refs: [
        { kind: 'conversation', id: payload.conversation_id },
        ...(goalId ? [{ kind: 'goal' as const, id: goalId }] : []),
      ],
    });
  }

  // ---------------------------------------------------------------- commands

  /** A new conversation, with its first message when one is given (one command, one idempotency key). */
  create(
    projectId: string,
    actor: Actor,
    input: ConversationCreateInput = {},
    opts: { idempotency_key?: string } = {},
  ): { conversation: ConversationSummary; turn: ConversationTurn | null } {
    const first = input.first === undefined ? null : TurnCreateRequest.parse(input.first);
    const title = clip(input.title?.trim() || first?.text || 'New conversation', TITLE_MAX);
    return this.state.bus.execute(
      {
        name: 'conversation.create',
        project_id: projectId,
        actor,
        idempotency_key: opts.idempotency_key,
        params: { title, first },
      },
      (ctx) => {
        const id = this.state.ids.next('conv');
        this.emit(ctx, 'conversation.created', {
          conversation_id: id,
          conversation: { id, title, created_at: ctx.now },
        });
        const turn = first ? this.addWithin(ctx, projectId, id, first) : null;
        return {
          conversation: this.summary(projectId, id),
          turn: turn ? this.turnView(projectId, turn, { full: true, work: true }) : null,
        };
      },
    ).result;
  }

  /**
   * A message joins its line, `queued`. Nothing starts here: its goal is made by `createGoal` with
   * the message as its link (which starts it in the same command), when its line is free.
   */
  addTurn(
    projectId: string,
    actor: Actor,
    conversationId: string,
    input: z.input<typeof TurnCreateRequest>,
    opts: { idempotency_key?: string } = {},
  ): ConversationTurn {
    const req = TurnCreateRequest.parse(input);
    return this.state.bus.execute(
      {
        name: 'conversation.add_turn',
        project_id: projectId,
        actor,
        idempotency_key: opts.idempotency_key,
        params: { conversationId, ...req },
      },
      (ctx) =>
        this.turnView(projectId, this.addWithin(ctx, projectId, conversationId, req), { full: true, work: true }),
    ).result;
  }

  private addWithin(
    ctx: CommandContext,
    projectId: string,
    conversationId: string,
    req: z.output<typeof TurnCreateRequest>,
  ): TurnRow {
    const conv = this.conversationRow(projectId, conversationId);
    if (req.from_turn) {
      const about = this.findTurnRow(projectId, req.from_turn);
      if (about?.conversation_id !== conversationId) {
        throw new FridayError(
          'invalid_request',
          `turn ${req.from_turn} is not a turn of conversation ${conversationId}`,
        );
      }
      // A message its person took back is in no record an agent is given: a request about it, or
      // about a reply to it, would point at nothing.
      const message = about.kind === 'reply' && about.reply_to ? this.findTurnRow(projectId, about.reply_to) : about;
      if (message?.status === 'cancelled') {
        throw new FridayError(
          'invalid_request',
          'That message was taken back, so nothing can be asked about it. Say what you want in a new message.',
          { from_turn: req.from_turn },
        );
      }
    }
    const pick = req.pick && (req.pick.agent || req.pick.model || req.pick.effort) ? req.pick : null;
    const id = this.state.ids.next('turn');
    this.emit(ctx, 'conversation.turn_added', {
      conversation_id: conversationId,
      turn: {
        id,
        conversation_id: conversationId,
        position: conv.last_position + 1,
        kind: 'message',
        author: authorOf(ctx.actor),
        mode: req.mode,
        status: 'queued',
        text: req.text,
        text_artifact_ref: null,
        reply_to: null,
        from_turn: req.from_turn ?? null,
        goal_id: null,
        task_id: null,
        run_id: null,
        agent_key: null,
        connection: null,
        model: null,
        effort: null,
        pick,
        note: null,
        revision: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      },
    });
    return this.turnRow(projectId, id);
  }

  /**
   * A queued message is taken up: it runs, with its goal and task when they are known. One message
   * runs per line, first in first out: a second one is refused while the first still runs, and so
   * is one that an older message of its line still waits ahead of (after a restart, or when the
   * older one could not start; that one is started, cancelled or marked failed first). Called
   * again for a running message it only fills in the goal or task that was not known yet.
   */
  startTurn(
    projectId: string,
    actor: Actor,
    turnId: string,
    input: { goal_id?: string | null; task_id?: string | null } = {},
  ): ConversationTurn {
    return this.state.bus.execute(
      { name: 'conversation.start_turn', project_id: projectId, actor, params: { turnId, ...input } },
      (ctx) => {
        this.startWithin(ctx, projectId, this.turnRow(projectId, turnId), input);
        return this.turnView(projectId, this.turnRow(projectId, turnId), { full: true, work: true });
      },
    ).result;
  }

  private startWithin(
    ctx: CommandContext,
    projectId: string,
    turn: TurnRow,
    input: { goal_id?: string | null; task_id?: string | null },
  ): void {
    if (turn.kind !== 'message' || !turn.mode) {
      throw new FridayError('invalid_request', `turn ${turn.id} is a reply; only a message is started`);
    }
    if (turn.status !== 'queued' && turn.status !== 'running') {
      throw new FridayError('invalid_state_transition', `turn ${turn.id} is ${turn.status}; it cannot be started`);
    }
    const goalId = input.goal_id ?? null;
    const taskId = input.task_id ?? null;
    if ((goalId && turn.goal_id && goalId !== turn.goal_id) || (taskId && turn.task_id && taskId !== turn.task_id)) {
      throw new FridayError('invalid_state_transition', `turn ${turn.id} already has its goal and task`);
    }
    if (turn.status === 'queued') {
      const busy = this.runningIn(turn.conversation_id, laneOf(turn.mode), turn.id);
      if (busy) {
        throw new FridayError(
          'invalid_state_transition',
          `turn ${turn.id} waits in line: ${busy} of the same line is still running`,
          { running: busy },
        );
      }
      const ahead = this.queuedAhead(turn, laneOf(turn.mode));
      if (ahead) {
        throw new FridayError(
          'invalid_state_transition',
          `turn ${turn.id} waits in line: ${ahead} of the same line was sent before it and has not started`,
          { ahead },
        );
      }
    } else if ((!goalId || turn.goal_id) && (!taskId || turn.task_id)) {
      return; // Running already, and nothing new to fill in.
    }
    if (goalId && !turn.goal_id) this.linkWithin(ctx, projectId, turn.conversation_id, goalId, turn);
    this.emit(
      ctx,
      'conversation.turn_started',
      { conversation_id: turn.conversation_id, turn_id: turn.id, goal_id: goalId, task_id: taskId },
      goalId ?? turn.goal_id,
    );
  }

  /**
   * Writes the one reply of a message, or writes it again when the same work answers again (after
   * rework); the message is `answered`. A reply written again counts as not seen yet.
   */
  reply(projectId: string, actor: Actor, turnId: string, input: ReplyInput): ConversationTurn {
    return this.state.bus.execute(
      {
        name: 'conversation.reply',
        project_id: projectId,
        actor,
        params: { turnId, run_id: input.run_id ?? null, chars: input.text.length },
      },
      (ctx) => {
        const row = this.replyWithin(ctx, projectId, this.turnRow(projectId, turnId), input);
        return this.turnView(projectId, row, { full: true });
      },
    ).result;
  }

  private replyWithin(ctx: CommandContext, projectId: string, message: TurnRow, input: ReplyInput): TurnRow {
    if (message.kind !== 'message') {
      throw new FridayError('invalid_request', `turn ${message.id} is a reply; a reply answers a message`);
    }
    if (!input.text.trim()) throw new FridayError('invalid_request', 'a reply needs its text');
    // Secrets are taken out before the text is cut. The event store redacts what it is handed, and
    // a secret that crossed the cut (a key block whose closing line fell behind it) no longer
    // matched its pattern there: the part before the cut was kept as it was.
    const redact = (text: string): string => this.state.redactor.redactString(text).value;
    const whole = redact(input.text.trim());
    let artifactRef = input.text_artifact_ref ?? null;
    if (whole.length > TURN_TEXT_MAX && !artifactRef && this.state.artifacts) {
      // An event holds no long text: the whole reply is an artifact, its beginning stays beside the turn.
      artifactRef = this.state.artifacts.storeText(projectId, 'reply', whole).artifact_id;
    }
    const note = input.note
      ? TurnNote.parse({ ...input.note, summary: redact(input.note.summary).slice(0, 2000) })
      : null;
    const prior = this.replyRow(message.id);
    const at = input.at ?? ctx.now;
    const conv = this.conversationRow(projectId, message.conversation_id);
    const turn: TurnRecord = {
      id: prior?.id ?? this.state.ids.next('turn'),
      conversation_id: message.conversation_id,
      position: prior?.position ?? conv.last_position + 1,
      kind: 'reply',
      author: input.author ?? 'agent',
      mode: null,
      status: 'answered',
      text: whole.slice(0, TURN_TEXT_MAX),
      text_artifact_ref: whole.length > TURN_TEXT_MAX ? artifactRef : null,
      reply_to: message.id,
      from_turn: null,
      goal_id: message.goal_id,
      task_id: input.task_id ?? message.task_id,
      run_id: input.run_id ?? null,
      agent_key: cut(input.agent_key, 200),
      connection: cut(input.connection, 200),
      model: cut(input.model, 200),
      effort: cut(input.effort, 40),
      pick: null,
      note,
      revision: cut(input.revision, 200),
      created_at: prior?.created_at ?? at,
      updated_at: prior ? ctx.now : at,
    };
    this.emit(
      ctx,
      'conversation.turn_replied',
      { conversation_id: message.conversation_id, turn, revised: Boolean(prior) },
      message.goal_id,
    );
    return this.turnRow(projectId, turn.id);
  }

  /**
   * Changes a turn: a queued message is cancelled or could not start; a running one ended without
   * an answer (`failed`, `cancelled`) or is answered by what its goal shows (`answered`). A change
   * that is already so changes nothing, so cancelling twice has one effect.
   */
  changeTurn(
    projectId: string,
    actor: Actor,
    turnId: string,
    changes: z.input<typeof TurnChanges>,
    opts: { reason?: string } = {},
  ): ConversationTurn {
    const wanted = TurnChanges.parse(changes);
    return this.state.bus.execute(
      { name: 'conversation.change_turn', project_id: projectId, actor, params: { turnId, changes: wanted } },
      (ctx) => {
        const turn = this.turnRow(projectId, turnId);
        this.changeWithin(ctx, turn, wanted, opts.reason ?? null);
        return this.turnView(projectId, this.turnRow(projectId, turnId), { full: true, work: true });
      },
    ).result;
  }

  private changeWithin(ctx: CommandContext, turn: TurnRow, wanted: TurnChanges, reason: string | null): void {
    const now: Record<string, unknown> = {
      status: turn.status,
      task_id: turn.task_id,
      run_id: turn.run_id,
      agent_key: turn.agent_key,
      connection: turn.connection,
      model: turn.model,
      effort: turn.effort,
      note: fromJson<TurnNote | null>(turn.note_json, null),
    };
    const changes = Object.fromEntries(
      Object.entries(wanted).filter(([k, v]) => v !== undefined && JSON.stringify(v) !== JSON.stringify(now[k])),
    ) as TurnChanges;
    if (changes.status) {
      if (turn.kind !== 'message') {
        throw new FridayError('invalid_request', `turn ${turn.id} is a reply; its status does not change`);
      }
      if (!STATUS_MOVES[turn.status].includes(changes.status)) {
        throw new FridayError(
          'invalid_state_transition',
          `turn ${turn.id} is ${turn.status}; it cannot become ${changes.status}`,
        );
      }
    }
    if (Object.keys(changes).length === 0) return;
    this.emit(
      ctx,
      'conversation.turn_changed',
      { conversation_id: turn.conversation_id, turn_id: turn.id, changes, reason: cut(reason, 500) },
      turn.goal_id,
    );
  }

  /**
   * A goal joins a conversation, as the goal of one of its messages when that is named. A goal
   * belongs to exactly one conversation: the same link again changes nothing, another is refused.
   */
  linkGoal(
    projectId: string,
    actor: Actor,
    conversationId: string,
    goalId: string,
    turnId: string | null = null,
  ): ConversationLink {
    return this.state.bus.execute(
      { name: 'conversation.link_goal', project_id: projectId, actor, params: { conversationId, goalId, turnId } },
      (ctx) => {
        const turn = turnId ? this.turnRow(projectId, turnId) : null;
        this.linkWithin(ctx, projectId, conversationId, goalId, turn);
        return this.linkRow(projectId, goalId) as ConversationLink;
      },
    ).result;
  }

  private linkWithin(
    ctx: CommandContext,
    projectId: string,
    conversationId: string,
    goalId: string,
    turn: TurnRow | null,
  ): void {
    this.conversationRow(projectId, conversationId);
    this.state.q.goal(projectId, goalId);
    if (turn && (turn.conversation_id !== conversationId || turn.kind !== 'message')) {
      throw new FridayError('invalid_request', `turn ${turn.id} is not a message of conversation ${conversationId}`);
    }
    const have = this.linkRow(projectId, goalId);
    if (have) {
      if (have.conversation_id === conversationId && have.turn_id === (turn?.id ?? null)) return;
      throw new FridayError(
        'invalid_state_transition',
        `goal ${goalId} already belongs to conversation ${have.conversation_id}`,
        { conversation_id: have.conversation_id, turn_id: have.turn_id },
      );
    }
    if (turn) {
      const other = this.state.db
        .prepare('SELECT goal_id FROM conversation_goals WHERE turn_id = ?')
        .get<{ goal_id: string }>(turn.id);
      if (other || (turn.goal_id && turn.goal_id !== goalId)) {
        throw new FridayError(
          'invalid_state_transition',
          `turn ${turn.id} already has its goal (${other?.goal_id ?? turn.goal_id}); a message is one goal`,
        );
      }
    }
    this.emit(
      ctx,
      'conversation.goal_linked',
      { conversation_id: conversationId, goal_id: goalId, turn_id: turn?.id ?? null },
      goalId,
    );
  }

  /**
   * The person saw the conversation up to a position (default: all of it). It only moves forward.
   * A question's answer seen here is seen on the board too (`goal.answer_read`).
   */
  markRead(projectId: string, actor: Actor, conversationId: string, position?: number): ConversationSummary {
    return this.state.bus.execute(
      {
        name: 'conversation.read',
        project_id: projectId,
        actor,
        params: { conversationId, position: position ?? null },
      },
      (ctx) => {
        const conv = this.conversationRow(projectId, conversationId);
        const to = Math.max(0, Math.min(Math.trunc(position ?? conv.last_position), conv.last_position));
        if (to > conv.read_position) this.readWithin(ctx, conv, to);
        return this.summary(projectId, conversationId);
      },
    ).result;
  }

  private readWithin(ctx: CommandContext, conv: ConversationRow, to: number): void {
    this.emit(ctx, 'conversation.read', { conversation_id: conv.id, position: to });
    const answers = this.state.db
      .prepare(
        `SELECT m.goal_id FROM conversation_turns r JOIN conversation_turns m ON m.id = r.reply_to
          WHERE r.conversation_id = ? AND r.kind = 'reply' AND r.position > ? AND r.position <= ?
            AND m.mode = 'ask' AND m.goal_id IS NOT NULL ORDER BY r.position`,
      )
      .all<{ goal_id: string }>(conv.id, conv.read_position, to);
    for (const a of answers) ctx.emit({ type: 'goal.answer_read', payload: { goal_id: a.goal_id }, refs: [] });
  }

  /**
   * The conversation of a goal that has none: one made on the Canvas or from the CLI, or one older
   * than conversations. Built from the goal as it stands: its request is the message, with the
   * goal's own times; what its agent handed in (or, for a planned goal, its plan) is the reply.
   * Called again it returns the same conversation.
   */
  ensureForGoal(
    projectId: string,
    actor: Actor,
    goalId: string,
  ): { conversation_id: string; turn_id: string | null; created: boolean } {
    const have = this.linkRow(projectId, goalId);
    if (have) return { conversation_id: have.conversation_id, turn_id: have.turn_id, created: false };
    return this.state.bus.execute(
      { name: 'conversation.ensure_for_goal', project_id: projectId, actor, params: { goalId } },
      (ctx) => {
        const again = this.linkRow(projectId, goalId);
        if (again) return { conversation_id: again.conversation_id, turn_id: again.turn_id, created: false };
        const goal = this.state.q.goal(projectId, goalId);
        const tasks = this.state.q.goalTasks(projectId, goalId);
        const direct = goal.mode !== 'plan';
        const answer = direct ? this.answerOfTasks(tasks) : this.answerOfPlan(goal);
        const task = answer?.task_id
          ? tasks.find((t) => t.task_id === answer.task_id)
          : direct
            ? (tasks.find((t) => t.status !== 'CANCELLED') ?? tasks[0])
            : undefined;
        const status: TurnStatus =
          answer || goal.status === 'COMPLETED'
            ? 'answered'
            : goal.status === 'CANCELLED' || (direct && task?.status === 'CANCELLED')
              ? 'cancelled'
              : direct && (task?.status === 'FAILED' || task?.status === 'ABANDONED')
                ? 'failed'
                : 'running';
        const id = this.state.ids.next('conv');
        const turnId = this.state.ids.next('turn');
        this.emit(ctx, 'conversation.created', {
          conversation_id: id,
          conversation: { id, title: clip(goal.request, TITLE_MAX) || 'Goal', created_at: goal.created_at },
        });
        this.emit(
          ctx,
          'conversation.turn_added',
          {
            conversation_id: id,
            turn: {
              id: turnId,
              conversation_id: id,
              position: 1,
              kind: 'message',
              author: goal.created_by.kind === 'human' ? 'human' : 'system',
              mode: goal.mode,
              // The reply, written next, is what makes it answered.
              status: status === 'answered' && answer ? 'running' : status,
              text: goal.request.slice(0, TURN_TEXT_MAX) || 'Goal',
              text_artifact_ref: null,
              reply_to: null,
              from_turn: null,
              goal_id: goalId,
              task_id: direct ? (task?.task_id ?? null) : null,
              run_id: null,
              agent_key: null,
              connection: null,
              model: null,
              effort: null,
              pick: null,
              note: null,
              revision: null,
              created_at: goal.created_at,
              updated_at: goal.created_at,
            },
          },
          goalId,
        );
        this.emit(ctx, 'conversation.goal_linked', { conversation_id: id, goal_id: goalId, turn_id: turnId }, goalId);
        if (answer) this.replyWithin(ctx, projectId, this.turnRow(projectId, turnId), answer.reply);
        // What the person had seen before is seen here too: only a question's answer they never
        // opened is new to them. A goal that is theirs alone, with no reply yet, has nothing to see.
        const others = Boolean(answer) || goal.created_by.kind !== 'human';
        const unseen = Boolean(answer) && goal.mode === 'ask' && !this.answerWasRead(projectId, goalId);
        if (others && !unseen) {
          const conv = this.conversationRow(projectId, id);
          this.emit(ctx, 'conversation.read', { conversation_id: id, position: conv.last_position });
        }
        return { conversation_id: id, turn_id: turnId, created: true };
      },
    ).result;
  }

  /** The newest claim an agent handed in for a goal asked or done directly, as the reply it is. */
  private answerOfTasks(tasks: readonly TaskView[]): { task_id: string; reply: ReplyInput } | null {
    for (const task of [...tasks].reverse()) {
      const run = [...this.state.q.runs(task.task_id)].reverse().find((r) => (r.claim as Claim | null)?.summary);
      const claim = (run?.claim ?? null) as Claim | null;
      if (!run || !claim?.summary) continue;
      let whole: string | null = null;
      try {
        whole = claim.answer_ref && this.state.artifacts ? this.state.artifacts.readText(claim.answer_ref) : null;
      } catch {
        whole = null;
      }
      // A claim of spaces alone still gets its conversation: Friday says that nothing was said.
      const summary = said(claim.summary) ?? NO_WORDS;
      const answer = said(whole);
      return {
        task_id: task.task_id,
        reply: {
          ...this.writerOf(run),
          author: 'agent',
          // An agent that put its answer in the summary alone still answered.
          text: answer ?? said(claim.answer_preview) ?? summary,
          text_artifact_ref: answer && answer.length > TURN_TEXT_MAX ? (claim.answer_ref ?? null) : null,
          task_id: task.task_id,
          run_id: run.run_id,
          note: { summary },
          revision: run.base_commit,
          at: run.ended_at ?? undefined,
        },
      };
    }
    return null;
  }

  /** A planned goal's reply is its plan: the version in force, else the one that waits for a decision. */
  private answerOfPlan(goal: GoalView): { task_id: null; reply: ReplyInput } | null {
    if (!goal.plan_id) return null;
    const v = [...this.state.q.planVersions(goal.plan_id)]
      .reverse()
      .find((x) => x.status === 'ACTIVE' || x.status === 'COMPLETED' || x.status === 'PROPOSED');
    if (!v) return null;
    return { task_id: null, reply: this.planReply(v.summary, v.proposed_by, v.created_at) };
  }

  private planReply(summary: string, by: Actor, at?: string): ReplyInput {
    const text = summary.trim() || 'A plan is ready to review.';
    return {
      author: by.kind === 'human' ? 'human' : 'system',
      text,
      note: { summary: text.slice(0, 2000) },
      ...(at ? { at } : {}),
    };
  }

  /** Who wrote a run's claim, for the reply: agent, host, model and effort, never its session. */
  private writerOf(run: RunView): Pick<ReplyInput, 'agent_key' | 'connection' | 'model' | 'effort'> {
    const q = this.state.q;
    const decision = run.routing_decision_id ? q.routingDecision(run.routing_decision_id) : undefined;
    return {
      agent_key: q.findAgent(run.agent_id)?.agent_key ?? null,
      connection: q.findHarness(run.harness_id)?.vendor ?? null,
      model: run.model_observed ?? run.model_requested ?? null,
      effort: decision?.effort ?? null,
    };
  }

  private answerWasRead(projectId: string, goalId: string): boolean {
    return Boolean(
      this.state.db
        .prepare(
          `SELECT 1 AS seen FROM events WHERE project_id = ? AND type = 'goal.answer_read'
             AND json_extract(payload_json, '$.goal_id') = ? LIMIT 1`,
        )
        .get(projectId, goalId),
    );
  }

  // ---------------------------------------------------------------- inside other commands

  /**
   * `createGoal` made a goal for a conversation: the link is written with the goal, and the message
   * it was made for starts in the same command. A message that is no longer queued (cancelled
   * meanwhile), whose line is taken, or that is not the next of its line, refuses the whole
   * command, so no goal is made for it.
   */
  goalCreatedWithin(ctx: CommandContext, projectId: string, goal: GoalView, link: GoalConversationLink): void {
    const turn = link.turn_id ? this.turnRow(projectId, link.turn_id) : null;
    if (!turn) {
      this.linkWithin(ctx, projectId, link.conversation_id, goal.goal_id, null);
      return;
    }
    if (turn.mode !== goal.mode) {
      throw new FridayError(
        'invalid_request',
        `turn ${turn.id} is a ${turn.mode} message; its goal cannot be ${goal.mode}`,
      );
    }
    if (turn.conversation_id !== link.conversation_id) {
      throw new FridayError(
        'invalid_request',
        `turn ${turn.id} is not a message of conversation ${link.conversation_id}`,
      );
    }
    this.startWithin(ctx, projectId, turn, { goal_id: goal.goal_id });
  }

  /**
   * An agent handed in its result for a task of a goal asked or done directly: its own words are
   * the reply of the goal's message, written in the command that takes the result. The same task
   * reporting again after rework writes the same reply again. A planned goal's reply is its plan,
   * and its tasks' reports leave it alone.
   */
  taskReportedWithin(ctx: CommandContext, projectId: string, task: TaskView, run: RunView, report: TaskReport): void {
    const message = this.messageOfGoal(projectId, task.goal_id);
    if (!message || message.mode === 'plan') return;
    // Taking the agent's result never fails for want of words: a report of spaces alone still answers.
    const summary = said(report.summary) ?? NO_WORDS;
    const whole = said(report.text) ?? summary;
    this.replyWithin(ctx, projectId, message, {
      ...this.writerOf(run),
      author: 'agent',
      text: whole,
      text_artifact_ref: whole.length > TURN_TEXT_MAX ? report.artifact_ref : null,
      task_id: task.task_id,
      run_id: run.run_id,
      note: { summary },
      revision: run.base_commit,
    });
  }

  /**
   * A plan was proposed for a planned goal: the plan is the reply of the goal's message, so the
   * message is answered and its line is free while the plan waits for the person. A later version
   * writes the reply again.
   */
  planProposedWithin(ctx: CommandContext, projectId: string, goal: GoalView, summary: string): void {
    const message = this.messageOfGoal(projectId, goal.goal_id);
    if (message?.mode !== 'plan' || message.status === 'cancelled') return;
    this.replyWithin(ctx, projectId, message, this.planReply(summary, ctx.actor));
  }

  /**
   * The one task of a goal asked or done directly ended without an answer: its message is `failed`
   * or `cancelled`, in the command that ended the task. A message that has its reply keeps it.
   */
  taskEndedWithin(ctx: CommandContext, projectId: string, task: TaskView, how: 'failed' | 'cancelled'): void {
    const message = this.messageOfGoal(projectId, task.goal_id);
    if (!message || message.mode === 'plan') return;
    if (message.task_id && message.task_id !== task.task_id) return;
    this.endWithin(ctx, message, how, `its task ${task.task_id} was ${how}`);
  }

  /** A goal was cancelled before its message had a reply: the message is `cancelled` with it. */
  goalCancelledWithin(ctx: CommandContext, projectId: string, goalId: string, reason: string): void {
    const message = this.messageOfGoal(projectId, goalId);
    if (message) this.endWithin(ctx, message, 'cancelled', `its goal was cancelled: ${reason}`);
  }

  private endWithin(ctx: CommandContext, message: TurnRow, how: 'failed' | 'cancelled', reason: string): void {
    if ((message.status !== 'queued' && message.status !== 'running') || this.replyRow(message.id)) return;
    this.changeWithin(ctx, message, { status: how }, reason);
  }

  private messageOfGoal(projectId: string, goalId: string | null): TurnRow | undefined {
    if (!goalId) return undefined;
    const link = this.linkRow(projectId, goalId);
    const turn = link?.turn_id ? this.findTurnRow(projectId, link.turn_id) : undefined;
    return turn?.kind === 'message' ? turn : undefined;
  }

  // ---------------------------------------------------------------- reads

  /** The project's conversations, the one that changed last first. */
  list(projectId: string, opts: { limit?: number } = {}): ConversationSummary[] {
    return this.summaries(projectId, { limit: opts.limit ?? 200 });
  }

  summary(projectId: string, conversationId: string): ConversationSummary {
    const [one] = this.summaries(projectId, { id: conversationId, limit: 1 });
    if (!one) throw new FridayError('message_not_found', `conversation ${conversationId} not found`);
    return one;
  }

  /** A conversation with every turn in order, replies in full, and each message's work as it stands. */
  get(projectId: string, conversationId: string): ConversationDetail {
    const conversation = this.summary(projectId, conversationId);
    const rows = this.state.db
      .prepare('SELECT * FROM conversation_turns WHERE project_id = ? AND conversation_id = ? ORDER BY position')
      .all<TurnRow>(projectId, conversationId);
    // Why attempts ended at their tool is read once for the whole conversation, not once per message.
    const turns = rows.map((r) => this.turnView(projectId, r, { full: true, work: true, endedLater: true }));
    const attempts = turns.flatMap((t) => t.work?.attempts ?? []).filter((a) => a.ended_at);
    const endedBy = this.state.readiness.endedBy(
      projectId,
      attempts.map((a) => a.run_id),
    );
    for (const a of attempts) a.ended_by = endedBy.get(a.run_id) ?? null;
    return { conversation, turns };
  }

  /** One turn, in full. */
  turn(projectId: string, turnId: string): ConversationTurn {
    return this.turnView(projectId, this.turnRow(projectId, turnId), { full: true, work: true });
  }

  /** The reply of a message, in full; null while it has none. */
  replyOf(projectId: string, turnId: string): ConversationTurn | null {
    const row = this.replyRow(this.turnRow(projectId, turnId).id);
    return row ? this.turnView(projectId, row, { full: true }) : null;
  }

  /** The conversation a turn belongs to: a turn's view does not name it. */
  conversationOf(projectId: string, turnId: string): string {
    return this.turnRow(projectId, turnId).conversation_id;
  }

  conversationOfGoal(projectId: string, goalId: string): ConversationLink | null {
    return this.linkRow(projectId, goalId) ?? null;
  }

  /** The message a goal is the goal of; null for a goal with no conversation, or linked to none of its messages. */
  turnOfGoal(projectId: string, goalId: string): ConversationTurn | null {
    const row = this.messageOfGoal(projectId, goalId);
    return row ? this.turnView(projectId, row, { full: true, work: true }) : null;
  }

  /**
   * The person's own choice of who answers, for the goal of a question or one task; null when
   * nothing was chosen, for a goal of no message, and for a plan (whose tasks Friday gives out).
   * Read from the message's row alone: routing asks at every decision.
   */
  pickOfGoal(projectId: string, goalId: string | null): TurnPick | null {
    const row = this.messageOfGoal(projectId, goalId);
    return row && row.mode !== 'plan' ? fromJson<TurnPick | null>(row.pick_json, null) : null;
  }

  /**
   * The message to start next in a line of a conversation: the oldest queued one, and only while
   * no message of that line runs. Null when the line is taken or empty.
   */
  nextQueued(projectId: string, conversationId: string, lane: TurnLane): ConversationTurn | null {
    this.conversationRow(projectId, conversationId);
    if (this.runningIn(conversationId, lane)) return null;
    const row = this.state.db
      .prepare(
        `SELECT * FROM conversation_turns WHERE project_id = ? AND conversation_id = ? AND kind = 'message'
           AND status = 'queued' AND mode IN ${modesOf(lane)} ORDER BY position LIMIT 1`,
      )
      .get<TurnRow>(projectId, conversationId);
    return row ? this.turnView(projectId, row, { full: true }) : null;
  }

  /**
   * Every message that can start now, over all conversations: the head of each line that is free.
   * What a sweep at start-up reads, since a message queued before a restart has no event to wake it.
   */
  startable(projectId: string): ConversationTurn[] {
    const messages = this.state.db
      .prepare(
        `SELECT * FROM conversation_turns WHERE project_id = ? AND kind = 'message' AND status IN ('queued', 'running')
          ORDER BY created_at, conversation_id, position`,
      )
      .all<TurnRow>(projectId);
    const line = (t: TurnRow) => `${t.conversation_id}|${laneOf(t.mode ?? 'ask')}`;
    const taken = new Set(messages.filter((t) => t.status === 'running').map(line));
    const heads = new Map<string, TurnRow>();
    for (const t of messages) {
      if (t.status !== 'queued' || taken.has(line(t))) continue;
      const head = heads.get(line(t));
      if (!head || t.position < head.position) heads.set(line(t), t);
    }
    return [...heads.values()].map((t) => this.turnView(projectId, t, { full: true }));
  }

  /** The project's messages in these states, oldest first (a sweep's other question: what still runs). */
  messagesWithStatus(projectId: string, statuses: readonly TurnStatus[]): ConversationTurn[] {
    if (statuses.length === 0) return [];
    return this.state.db
      .prepare(
        `SELECT * FROM conversation_turns WHERE project_id = ? AND kind = 'message'
           AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at, conversation_id, position`,
      )
      .all<TurnRow>(projectId, ...statuses)
      .map((t) => this.turnView(projectId, t, { full: true, work: true }));
  }

  // ---------------------------------------------------------------- views

  private summaries(projectId: string, opts: { id?: string; limit: number }): ConversationSummary[] {
    const db = this.state.db;
    const one = (column: string) => (opts.id ? ` AND ${column} = ?` : '');
    const args = opts.id ? [projectId, opts.id] : [projectId];
    const rows = db
      .prepare(
        `SELECT * FROM conversations WHERE project_id = ?${one('id')} ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all<ConversationRow>(...args, opts.limit);
    if (rows.length === 0) return [];
    const by = <T extends { conversation_id: string }>(list: T[]) => new Map(list.map((r) => [r.conversation_id, r]));
    const turns = by(
      db
        .prepare(
          `SELECT conversation_id, COUNT(*) AS turns,
                  SUM(CASE WHEN kind = 'message' AND status = 'running' THEN 1 ELSE 0 END) AS running,
                  SUM(CASE WHEN kind = 'message' AND status = 'queued' THEN 1 ELSE 0 END) AS queued,
                  MAX(CASE WHEN author <> 'human' THEN position ELSE 0 END) AS last_other,
                  MAX(CASE WHEN kind = 'message' THEN position ELSE 0 END) AS last_message,
                  MAX(CASE WHEN kind = 'message' AND status = 'failed' THEN position ELSE 0 END) AS last_failed
             FROM conversation_turns WHERE project_id = ?${one('conversation_id')} GROUP BY conversation_id`,
        )
        .all<{
          conversation_id: string;
          turns: number;
          running: number;
          queued: number;
          last_other: number;
          last_message: number;
          last_failed: number;
        }>(...args),
    );
    const last = by(
      db
        .prepare(
          `SELECT t.conversation_id, t.text, t.author FROM conversation_turns t
             JOIN conversations c ON c.id = t.conversation_id AND c.last_position = t.position
            WHERE c.project_id = ?${one('c.id')}`,
        )
        .all<{ conversation_id: string; text: string; author: TurnAuthor }>(...args),
    );
    const goals = new Map<string, string[]>();
    for (const g of db
      .prepare(
        `SELECT conversation_id, goal_id FROM conversation_goals WHERE project_id = ?${one('conversation_id')}
          ORDER BY linked_at, rowid`,
      )
      .all<{ conversation_id: string; goal_id: string }>(...args)) {
      goals.set(g.conversation_id, [...(goals.get(g.conversation_id) ?? []), g.goal_id]);
    }
    // What waits for the person, over the conversation's goals: approvals, questions, plans to decide.
    const waiting = new Map<string, number>();
    const count = (sql: string) => {
      for (const r of db.prepare(sql).all<{ conversation_id: string; n: number }>(...args)) {
        waiting.set(r.conversation_id, (waiting.get(r.conversation_id) ?? 0) + Number(r.n));
      }
    };
    count(
      `SELECT g.conversation_id, COUNT(*) AS n FROM approvals a JOIN tasks t ON t.task_id = a.task_id
         JOIN conversation_goals g ON g.goal_id = t.goal_id
        WHERE a.project_id = ? AND a.status = 'pending'${one('g.conversation_id')} GROUP BY g.conversation_id`,
    );
    count(
      `SELECT g.conversation_id, COUNT(*) AS n FROM escalations e LEFT JOIN tasks t ON t.task_id = e.task_id
         JOIN conversation_goals g ON g.goal_id = COALESCE(e.goal_id, t.goal_id)
        WHERE e.project_id = ? AND e.status = 'pending'${one('g.conversation_id')} GROUP BY g.conversation_id`,
    );
    count(
      `SELECT g.conversation_id, COUNT(*) AS n FROM plans p JOIN conversation_goals g ON g.goal_id = p.goal_id
        WHERE p.project_id = ? AND p.status = 'PROPOSED'${one('g.conversation_id')} GROUP BY g.conversation_id`,
    );
    const work = by(
      db
        .prepare(
          `SELECT g.conversation_id,
                  SUM(CASE WHEN t.status IN ${LIVE_TASK} THEN 1 ELSE 0 END) AS live,
                  SUM(CASE WHEN t.status = 'FAILED' THEN 1 ELSE 0 END) AS failed
             FROM conversation_goals g JOIN goals gl ON gl.goal_id = g.goal_id JOIN tasks t ON t.goal_id = g.goal_id
            WHERE g.project_id = ? AND gl.status IN ('OPEN', 'ACTIVE')${one('g.conversation_id')}
            GROUP BY g.conversation_id`,
        )
        .all<{ conversation_id: string; live: number; failed: number }>(...args),
    );
    return rows.map((c) => {
      const t = turns.get(c.id);
      const w = work.get(c.id);
      const waits = waiting.get(c.id) ?? 0;
      const lastTurn = last.get(c.id);
      const failed = Boolean(t && t.last_failed > 0 && t.last_failed === t.last_message) || Number(w?.failed ?? 0) > 0;
      const state: ConversationSummary['state'] =
        waits > 0
          ? 'waiting'
          : Number(t?.running ?? 0) > 0 || Number(w?.live ?? 0) > 0
            ? 'working'
            : Number(t?.queued ?? 0) > 0
              ? 'queued'
              : failed
                ? 'failed'
                : 'idle';
      return {
        id: c.id,
        title: c.title,
        created_at: c.created_at,
        updated_at: c.updated_at,
        turn_count: Number(t?.turns ?? 0),
        last_text: lastTurn ? clip(lastTurn.text, PREVIEW_MAX) : null,
        last_author: lastTurn?.author ?? null,
        state,
        waiting: waits,
        unread: Number(t?.last_other ?? 0) > c.read_position,
        goal_ids: goals.get(c.id) ?? [],
      };
    });
  }

  /** `endedLater`: the caller fills each attempt's `ended_by` itself, for many turns at once. */
  private turnView(
    projectId: string,
    row: TurnRow,
    opts: { full?: boolean; work?: boolean; endedLater?: boolean } = {},
  ): ConversationTurn {
    let text = row.text;
    if (opts.full && row.text_artifact_ref && this.state.artifacts) {
      try {
        text = this.state.artifacts.readText(row.text_artifact_ref);
      } catch {
        // The artifact is gone (a restored database without its files): the beginning is still here.
      }
    }
    const note = fromJson<TurnNote | null>(row.note_json, null);
    const pick = fromJson<TurnPick | null>(row.pick_json, null);
    const work =
      opts.work && row.kind === 'message' && row.goal_id ? this.workOf(projectId, row, opts.endedLater) : null;
    const wrote =
      row.kind === 'reply' && (row.agent_key || row.connection || row.model || row.effort)
        ? {
            key: row.agent_key,
            host: row.connection,
            label: row.connection ? hostLabel(row.connection) : null,
            model: row.model,
            effort: row.effort,
          }
        : null;
    // For a message: who took its newest attempt.
    const at = work?.view.attempts.at(-1);
    const works = at
      ? { key: at.agent_key, host: at.host, label: at.host_label, model: at.model, effort: at.effort }
      : null;
    return {
      id: row.id,
      position: row.position,
      kind: row.kind,
      author: row.author,
      created_at: row.created_at,
      text,
      mode: row.mode,
      pick: pick ? { agent: pick.agent ?? null, model: pick.model ?? null, effort: pick.effort ?? null } : null,
      status: row.status,
      reply_to: row.reply_to,
      goal_id: row.goal_id,
      task_id: row.task_id ?? work?.task_id ?? null,
      run_id: row.run_id ?? at?.run_id ?? null,
      agent: row.kind === 'reply' ? wrote : works,
      summary: note?.summary ?? null,
      work: work?.view ?? null,
      from_turn: row.from_turn,
    };
  }

  /**
   * Where a message's work stands, from the goal's own records: nothing of it is stored with the
   * turn, so it is never stale. `wait` is left null: why a task has not started is the daemon's to say.
   */
  private workOf(
    projectId: string,
    row: TurnRow,
    endedLater = false,
  ): { view: TurnWork; task_id: string | null } | null {
    const q = this.state.q;
    const goal = row.goal_id ? q.findGoal(projectId, row.goal_id) : undefined;
    if (!goal) return null;
    const tasks = q.goalTasks(projectId, goal.goal_id);
    // The message's own task: the one of a goal asked or done directly; a plan has several and none is "the" task.
    const own =
      (row.task_id ? tasks.find((t) => t.task_id === row.task_id) : undefined) ??
      (goal.mode !== 'plan'
        ? (tasks.find((t) => t.status !== 'CANCELLED') ?? tasks[0])
        : tasks.length === 1
          ? tasks[0]
          : undefined);
    const attempts: TurnAttempt[] = [];
    /**
     * The files of the work, each once. The same file is named in two spellings where a file system
     * does not tell capitals apart (2026-12-09: "2 files changed", README.md and readme.md): what a
     * hook saw is written as the agent typed it, and the claim names the file again. The spelling
     * of the claim is kept: it is the newest, and the one the diff is read by.
     */
    const seen: string[] = [];
    const claimedPaths: string[] = [];
    const checks = new Map<string, string>();
    const verdicts: NonNullable<TurnWork['verification']>[] = [];
    const decisions: TurnDecision[] = [];
    const worse = (name: string, outcome: string) => {
      const have = checks.get(name);
      const rank = (o: string) => (OUTCOME_RANK.includes(o) ? OUTCOME_RANK.indexOf(o) : OUTCOME_RANK.length);
      if (have === undefined || rank(outcome) < rank(have)) checks.set(name, outcome);
    };
    const runsOf = new Map(tasks.map((t) => [t.task_id, q.runs(t.task_id)] as const));
    // Why attempts ended at their tool, read once: only an attempt that ended can have such a reason.
    // A whole conversation's read asks it once for all its messages (`get`).
    const endedBy: ReadonlyMap<string, string> = endedLater
      ? new Map()
      : this.state.readiness.endedBy(
          projectId,
          [...runsOf.values()]
            .flat()
            .filter((r) => r.ended_at)
            .map((r) => r.run_id),
        );
    for (const task of tasks) {
      const runs = runsOf.get(task.task_id) ?? [];
      for (const run of runs) {
        const decision = run.routing_decision_id ? q.routingDecision(run.routing_decision_id) : undefined;
        const host = q.findHarness(run.harness_id)?.vendor ?? null;
        const from = decision?.failover_from ?? null;
        attempts.push({
          run_id: run.run_id,
          number: run.attempt,
          agent_key: q.findAgent(run.agent_id)?.agent_key ?? null,
          host,
          host_label: host ? hostLabel(host) : null,
          model: run.model_observed ?? run.model_requested ?? null,
          effort: decision?.effort ?? null,
          started_at: run.accepted_at ?? run.created_at,
          ended_at: run.ended_at,
          outcome: run.outcome,
          ended_by: endedBy.get(run.run_id) ?? null,
          failover_from: from
            ? {
                host: from.host,
                host_label: hostLabel(from.host),
                kind: from.kind,
                retry_at: from.bench_until,
                simulated:
                  (from as { simulated?: unknown }).simulated === true || (from.detail ?? '').startsWith('Simulated:'),
              }
            : null,
        });
        seen.push(...run.observed_paths);
      }
      const claim = ([...runs].reverse().find((r) => r.claim)?.claim ?? null) as Claim | null;
      for (const p of claim?.changed_paths ?? []) claimedPaths.push(String(p));
      const verification = q.latestVerification(task.task_id);
      if (verification) {
        for (const c of verification.checks) worse(c.name, c.status.toLowerCase());
      } else {
        for (const c of claim?.checks ?? []) worse(String(c.name), String(c.outcome));
      }
      const verdict = this.verdictOf(task, verification?.status ?? null);
      if (verdict) verdicts.push(verdict);
      for (const a of q.approvals(projectId, 'pending', { task_id: task.task_id })) {
        decisions.push({ kind: 'approval', id: String(a.approval_id) });
      }
    }
    const taskIds = new Set(tasks.map((t) => t.task_id));
    for (const e of q.escalations(projectId, 'pending')) {
      if (e.goal_id === goal.goal_id || (typeof e.task_id === 'string' && taskIds.has(e.task_id))) {
        decisions.push({ kind: 'question', id: String(e.escalation_id) });
      }
    }
    if (goal.plan_id && q.latestPlanVersion(goal.plan_id, ['PROPOSED'])) {
      decisions.push({ kind: 'plan', id: goal.plan_id });
    }
    const calls = this.state.db
      .prepare('SELECT COUNT(*) AS n FROM model_calls WHERE project_id = ? AND goal_id = ?')
      .get<{ n: number }>(projectId, goal.goal_id);
    const verification = (['failed', 'pending', 'passed', 'skipped'] as const).find((v) => verdicts.includes(v));
    return {
      task_id: own?.task_id ?? null,
      view: {
        goal_status: goal.status,
        task_status: own?.status ?? null,
        wait: null,
        workspace: own ? this.workspaceOf(own) : null,
        attempts,
        changed_paths: eachFileOnce([...claimedPaths, ...seen]),
        checks: [...checks].map(([name, outcome]) => ({ name, outcome })),
        verification: verification ?? null,
        decisions,
        planner_calls: Number(calls?.n ?? 0),
      },
    };
  }

  private verdictOf(task: TaskView, status: string | null): TurnWork['verification'] {
    if (task.status === 'READY_FOR_VERIFICATION' || task.status === 'VERIFYING') return 'pending';
    if (status === 'PASSED') return 'passed';
    if (status === 'FAILED' || status === 'BLOCKED') return 'failed';
    if (status === 'RUNNING' || status === 'QUEUED') return 'pending';
    return task.status === 'COMPLETED' ? 'skipped' : null;
  }

  /** Where a task works: its worktree, else the folder its newest attempt ran in. */
  private workspaceOf(task: TaskView): TurnWork['workspace'] {
    const worktree = this.state.q.worktreeForTask(task.task_id);
    // A deleted worktree's folder is not on disk any more (after a merge, 2026-12-10): the Chat does
    // not show it as a place to look. The path stays, for the links in a reply.
    const last = worktree ? undefined : this.state.q.newestWorktreeOfTask(task.task_id);
    if (last?.status === 'removed') return { branch: last.branch, path: last.path, isolated: true, removed: true };
    if (worktree) return { branch: worktree.branch, path: worktree.path, isolated: true };
    const run = this.state.q.runs(task.task_id).at(-1);
    if (!run?.execution_root) return null;
    return { branch: run.branch_ref, path: run.execution_root, isolated: Boolean(run.branch_ref) };
  }
}
