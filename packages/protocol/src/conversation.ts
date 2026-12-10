import { z } from 'zod';

/**
 * Conversations (2026-12-05, docs/CHAT_PLAN.md): Friday's own record of a chat. A conversation is
 * a line of turns; a message a person sends is one goal, taken up as a question (`ask`), as one
 * task (`do`) or as a plan (`plan`), and gets one reply. The record is Friday's, not a host's
 * session: any agent can continue it, after a restart and after a switch of agent.
 *
 * Views never carry a host's session handle (`session_ref`): it stays with the run.
 */

/** How a message is taken up; the same three ways as a goal. */
export const TurnMode = z.enum(['ask', 'do', 'plan']);
export type TurnMode = z.infer<typeof TurnMode>;

export const TurnKind = z.enum(['message', 'reply']);
export type TurnKind = z.infer<typeof TurnKind>;

export const TurnAuthor = z.enum(['human', 'agent', 'system']);
export type TurnAuthor = z.infer<typeof TurnAuthor>;

/**
 * Where a message stands. `queued`: it waits in its line. `running`: its goal is at work.
 * `answered`: its reply is there. `failed`, `cancelled`: it ended without one. A reply is always
 * `answered`.
 */
export const TurnStatus = z.enum(['queued', 'running', 'answered', 'failed', 'cancelled']);
export type TurnStatus = z.infer<typeof TurnStatus>;

/**
 * The two lines of a conversation: questions wait behind questions, work (`do`, `plan`) behind
 * work, so a question never waits behind a long task. One running message per line.
 */
export const TurnLane = z.enum(['ask', 'work']);
export type TurnLane = z.infer<typeof TurnLane>;

export function laneOf(mode: TurnMode): TurnLane {
  return mode === 'ask' ? 'ask' : 'work';
}

/** A message, and the part of a reply kept beside it (a longer reply is an artifact), in characters. */
export const TURN_TEXT_MAX = 4000;

/**
 * The two lines a conversation's record stands between where it follows a task's brief
 * (`buildConversationRecord` of the daemon). Every line between them is quoted (`> `), so neither
 * can stand inside a record.
 */
export const RECORD_OPENS = "--- Earlier in this conversation (Friday's own record) ---";
export const RECORD_CLOSES = '--- End of the record ---';

/**
 * A task's description apart from the conversation record that follows it. The brief is the task's
 * contract: what was asked, which every reader must be given whole. The record is background of
 * its own size (up to 12,000 characters), handed over beside the contract and never inside it: a
 * contract that carried it no longer fitted the size a host asks its context in.
 */
export function splitConversationRecord(description: string | null | undefined): {
  brief: string;
  record: string | null;
} {
  const text = description ?? '';
  if (!text.endsWith(RECORD_CLOSES)) return { brief: text, record: null };
  // The record's own opening line is the last one: nothing inside a record is unquoted.
  const at = text.lastIndexOf(`\n${RECORD_OPENS}\n`);
  if (at >= 0) return { brief: text.slice(0, at).trimEnd(), record: text.slice(at + 1) };
  return text.startsWith(`${RECORD_OPENS}\n`) ? { brief: '', record: text } : { brief: text, record: null };
}

const Ref = z.string().min(1).max(200);

/** The person's own choice of who answers; null in every field is "Friday picks". */
export const TurnPick = z
  .object({
    agent: Ref.nullable().default(null),
    model: Ref.nullable().default(null),
    effort: z.string().min(1).max(40).nullable().default(null),
  })
  .strict();
export type TurnPick = z.infer<typeof TurnPick>;

const NoteLines = z.array(z.string().min(1).max(300)).max(8);

/** What an agent leaves for whoever continues: one sentence, and its four short lists when it gave them. */
export const TurnNote = z
  .object({
    summary: z.string().min(1).max(2000),
    found: NoteLines.optional(),
    decided: NoteLines.optional(),
    still_open: NoteLines.optional(),
    look_next: NoteLines.optional(),
  })
  .strict();
export type TurnNote = z.infer<typeof TurnNote>;

/**
 * A message a person sends. One or two characters are a message like any other ("ok" is never an
 * approval). `from_turn`: the earlier turn it acts on ("Make this change", "Make a plan").
 */
export const TurnCreateRequest = z.object({
  text: z.string().trim().min(1).max(TURN_TEXT_MAX),
  /** A message that names no mode is a question: it changes nothing and calls no planner. */
  mode: TurnMode.default('ask'),
  pick: TurnPick.nullable().optional(),
  from_turn: Ref.optional(),
});
export type TurnCreateRequest = z.infer<typeof TurnCreateRequest>;

/** `POST …/conversations/:cid/read`: everything up to this position was seen. */
export const ConversationReadRequest = z.object({ position: z.number().int().min(0) });
export type ConversationReadRequest = z.infer<typeof ConversationReadRequest>;

// ---------------------------------------------------------------- views

export interface ConversationSummary {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  turn_count: number;
  /** The beginning of the newest turn, on one line. */
  last_text: string | null;
  last_author: TurnAuthor | null;
  /**
   * `waiting`: something waits for the person. `working`: a message runs, or its work goes on.
   * `blocked`: its work has not started and will not by itself, because Friday could start no
   * worker for it (the daemon says so; the state service alone never does). `queued`: a message
   * waits in line and nothing runs. `failed`: the newest message ended without an answer, or its
   * work failed.
   */
  state: 'idle' | 'queued' | 'working' | 'blocked' | 'waiting' | 'failed';
  /** How many decisions wait for the person. */
  waiting: number;
  /** A turn that is not the person's own lies past what they have seen. */
  unread: boolean;
  goal_ids: string[];
}

/** One attempt at a message's work, and the host failure it took over from when there was one. */
export interface TurnAttempt {
  run_id: string;
  number: number;
  agent_key: string | null;
  host: string | null;
  host_label: string | null;
  model: string | null;
  effort: string | null;
  started_at: string;
  ended_at: string | null;
  outcome: string | null;
  /**
   * The host failure this attempt itself ended with (`quota`, `rate_limit`, `auth`, `start`,
   * `transport`, `timeout`, `runtime_unavailable`); null when it ended for another reason or still
   * runs. Its `outcome` then says `failed`, but the work did not fail: its tool could not go on.
   */
  ended_by: string | null;
  failover_from: {
    host: string;
    host_label: string;
    kind: string;
    retry_at: string | null;
    simulated: boolean;
  } | null;
}

/**
 * A decision that waits for the person, by the id its card has everywhere. `check`: a worker
 * handed its work in and the person is the one to check it (Friday does not check it by itself, or
 * did not get to it); the id is the task's. `land`: the id is the goal's.
 */
export interface TurnDecision {
  kind: 'approval' | 'question' | 'plan' | 'check' | 'land';
  id: string;
}

/** Where the work of a message stands, read from the goal's own records each time. */
export interface TurnWork {
  goal_status: string | null;
  task_status: string | null;
  /** Why it has not started, in words for a person; the daemon fills it. */
  wait: { code: string; text: string } | null;
  /**
   * `removed`: the worktree was deleted (after the merge, or by a person); its branch stays. The
   * path is still given: a reply that names a file there is linked to the project's own file.
   */
  workspace: { branch: string | null; path: string | null; isolated: boolean; removed?: boolean } | null;
  attempts: TurnAttempt[];
  changed_paths: string[];
  checks: { name: string; outcome: string }[];
  verification: 'pending' | 'passed' | 'failed' | 'skipped' | null;
  decisions: TurnDecision[];
  planner_calls: number;
}

export interface ConversationTurn {
  id: string;
  position: number;
  kind: TurnKind;
  author: TurnAuthor;
  created_at: string;
  text: string;
  mode: TurnMode | null;
  /** The person's explicit choice; null when Friday picks. */
  pick: { agent: string | null; model: string | null; effort: string | null } | null;
  status: TurnStatus;
  reply_to: string | null;
  goal_id: string | null;
  task_id: string | null;
  run_id: string | null;
  /** Who wrote a reply; for a message, who works on it now. */
  agent: {
    key: string | null;
    host: string | null;
    label: string | null;
    model: string | null;
    effort: string | null;
  } | null;
  summary: string | null;
  /** Messages only. */
  work: TurnWork | null;
  /** The earlier turn a message acts on. */
  from_turn?: string | null;
}

export interface ConversationDetail {
  conversation: ConversationSummary;
  turns: ConversationTurn[];
}

// ---------------------------------------------------------------- events

/** A turn as its event carries it: the projector writes the row from this and nothing else. */
export const TurnRecord = z
  .object({
    id: Ref,
    conversation_id: Ref,
    position: z.number().int().positive(),
    kind: TurnKind,
    author: TurnAuthor,
    mode: TurnMode.nullable(),
    status: TurnStatus,
    text: z.string().min(1).max(TURN_TEXT_MAX),
    text_artifact_ref: Ref.nullable(),
    reply_to: Ref.nullable(),
    from_turn: Ref.nullable(),
    goal_id: Ref.nullable(),
    task_id: Ref.nullable(),
    run_id: Ref.nullable(),
    agent_key: Ref.nullable(),
    connection: Ref.nullable(),
    model: Ref.nullable(),
    effort: z.string().min(1).max(40).nullable(),
    pick: TurnPick.nullable(),
    note: TurnNote.nullable(),
    revision: Ref.nullable(),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
  })
  .strict();
export type TurnRecord = z.infer<typeof TurnRecord>;

/** What `conversation.turn_changed` may change. */
export const TurnChanges = z
  .object({
    status: TurnStatus.optional(),
    task_id: Ref.nullable().optional(),
    run_id: Ref.nullable().optional(),
    agent_key: Ref.nullable().optional(),
    connection: Ref.nullable().optional(),
    model: Ref.nullable().optional(),
    effort: z.string().min(1).max(40).nullable().optional(),
    note: TurnNote.nullable().optional(),
  })
  .strict();
export type TurnChanges = z.infer<typeof TurnChanges>;

/**
 * The payload of every conversation event. Each names its conversation at the top, so a reader of
 * the event stream knows which conversation to read again without looking further.
 */
export const ConversationEventPayloads = {
  'conversation.created': z
    .object({
      conversation_id: Ref,
      conversation: z.object({ id: Ref, title: z.string().min(1).max(200), created_at: z.string().min(1) }).strict(),
    })
    .strict(),
  /** A message joins the line. */
  'conversation.turn_added': z.object({ conversation_id: Ref, turn: TurnRecord }).strict(),
  /** A queued message is taken up. */
  'conversation.turn_started': z
    .object({ conversation_id: Ref, turn_id: Ref, goal_id: Ref.nullable(), task_id: Ref.nullable() })
    .strict(),
  /** The one reply of a message: written, or written again (`revised`) after rework. */
  'conversation.turn_replied': z.object({ conversation_id: Ref, turn: TurnRecord, revised: z.boolean() }).strict(),
  'conversation.turn_changed': z
    .object({ conversation_id: Ref, turn_id: Ref, changes: TurnChanges, reason: z.string().max(500).nullable() })
    .strict(),
  'conversation.goal_linked': z.object({ conversation_id: Ref, goal_id: Ref, turn_id: Ref.nullable() }).strict(),
  'conversation.read': z.object({ conversation_id: Ref, position: z.number().int().min(0) }).strict(),
} as const;

export type ConversationEventType = keyof typeof ConversationEventPayloads;
export type ConversationEventPayload<T extends ConversationEventType> = z.infer<(typeof ConversationEventPayloads)[T]>;

export const CONVERSATION_EVENT_TYPES = Object.keys(ConversationEventPayloads) as ConversationEventType[];

export function isConversationEvent(type: string): type is ConversationEventType {
  return Object.hasOwn(ConversationEventPayloads, type);
}
