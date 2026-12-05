import { z } from 'zod';
import { HostFailure, LearningProposalView, LearningProposeRequest, TaskView } from './api.js';
import { ContextPacket } from './context.js';
import {
  AttachMode,
  EnforcementLevel,
  HarnessStatus,
  TaskStatus,
  Vendor,
  VerificationStatus,
  WaitingReason,
  WorkerEffort,
} from './enums.js';

/** Fields every harness → daemon call may carry (spec Part 14 §13–§14). */
const Base = {
  protocol_version: z.string().optional(),
  correlation_id: z.string().max(200).optional(),
  idempotency_key: z.string().min(1).max(200).optional(),
};

export const HarnessCapabilities = z.record(z.string(), z.unknown());

// ---- harness lifecycle -------------------------------------------------------------------

export const HarnessRegisterParams = z.object({
  ...Base,
  protocol_version: z.string(),
  harness_key: z.string().min(1).max(300),
  vendor: Vendor,
  name: z.string().min(1).max(100),
  /** The host's own version (Claude Code 2.1.296), not Friday's. */
  version: z.string().max(100).optional(),
  /** Version of the Friday adapter that registers the host. */
  adapter_version: z.string().max(100).optional(),
  attach_mode: AttachMode,
  project_id: z.string(),
  capabilities: HarnessCapabilities.default({}),
  host: z
    .object({
      pid: z.number().int().optional(),
      session_id: z.string().max(200).optional(),
      cwd: z.string().max(2000).optional(),
    })
    .optional(),
  agent: z
    .object({
      agent_key: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/)
        .optional(),
      role: z.string().max(64).default('developer'),
    })
    .optional(),
  enforcement_level: EnforcementLevel.optional(),
  heartbeat_interval_ms: z.number().int().min(1000).max(60_000).optional(),
});
export const HarnessRegisterResult = z.object({
  protocol_version: z.string(),
  harness_id: z.string(),
  agent_id: z.string(),
  agent_key: z.string(),
  harness_token: z.string(),
  reconnected: z.boolean(),
  shadow: z.boolean(),
  lease: z.object({ ttl_ms: z.number().int(), heartbeat_interval_ms: z.number().int(), expires_at: z.string() }),
  pending_messages: z.number().int(),
});

export const HarnessHeartbeatParams = z.object({ ...Base });
export const HarnessHeartbeatResult = z.object({
  status: HarnessStatus,
  lease_expires_at: z.string(),
  pending_messages: z.number().int(),
  shadow: z.boolean(),
});

export const HarnessCapabilitiesParams = z.object({ ...Base, capabilities: HarnessCapabilities });
export const OkResult = z.object({ ok: z.literal(true) });

export const HarnessDisconnectParams = z.object({
  ...Base,
  reason: z.string().max(200).default('client_disconnect'),
  final: z.boolean().default(false),
});

export const OutboundMessage = z.object({
  message_id: z.string(),
  method: z.enum(['task.start', 'task.resume', 'task.cancel']),
  params: z.record(z.string(), z.unknown()),
  sent_at: z.string(),
  expires_at: z.string(),
  attempt: z.number().int(),
});
export type OutboundMessage = z.infer<typeof OutboundMessage>;

export const HarnessPollParams = z.object({
  ...Base,
  wait_ms: z.number().int().min(0).max(25_000).default(0),
  max: z.number().int().min(1).max(50).default(10),
});
export const HarnessPollResult = z.object({ messages: z.array(OutboundMessage) });

export const HarnessAckParams = z.object({
  ...Base,
  acks: z
    .array(
      z.object({
        message_id: z.string(),
        accepted: z.boolean(),
        session_ref: z.string().max(200).optional(),
        reason: z.string().max(1000).optional(),
      }),
    )
    .min(1)
    .max(50),
});
export const HarnessAckResult = z.object({
  acked: z.array(z.string()),
  unknown: z.array(z.string()),
  /**
   * The acknowledged `task.start` and `task.resume` messages whose run is now this harness's to
   * work on: active on it, and its task's current run. Only these start work (review M8-R03).
   */
  current: z.array(z.string()),
});

// ---- daemon → harness (delivered through the outbox) ---------------------------------------

/**
 * The most a `note` holds, in characters. It was 2000 while a note only said why a run goes on;
 * since 2026-12-05 the note of a follow-up that continues its agent's session is the new task's
 * whole instruction: a title (200), the brief of a question (about 1000) and a message of 4000.
 * What is left is room for what Friday has to say about the task's folder.
 */
export const TASK_NOTE_MAX = 8000;

export const TaskStartParams = z.object({
  task_id: z.string(),
  run_id: z.string(),
  attempt: z.number().int(),
  role: z.string(),
  instruction: z.string(),
  context_packet_ref: z.string().nullable(),
  working_directory: z.string(),
  git_ref: z.string().nullable(),
  acceptance_criteria: z.array(z.string()),
  policy_profile: z.string().nullable(),
  /**
   * The model Friday routed this run to (ADR-0031 §6). An adapter that declared
   * `capabilities.model_control: "set"` must use it (`model_binding`); others may treat it as advice.
   */
  model: z.string().nullable().default(null),
  model_binding: z.boolean().default(false),
  /** Omitted for a host which has not declared per-task effort control. */
  effort: WorkerEffort.nullable().optional(),
  /**
   * The host session this run worked in, as its adapter reported it when it accepted the run
   * (ADR-0032 §3): null for a new attempt; on `task.resume`, the session to resume.
   */
  session_ref: z.string().nullable().default(null),
  /**
   * On `task.start`, a host session of this agent on this harness to go on in, when the harness
   * declared `capabilities.resume_session`. The adapter continues that session for the new attempt,
   * with `note` as its next message, and starts a new one when the host cannot resume it. Two cases:
   *  - a rework (`attempt` above 1, plan M13.2): the session of the attempt whose claim
   *    verification refused;
   *  - a follow-up in a conversation (`attempt` 1, 2026-12-05): the session that answered the
   *    conversation's previous message of the same line. The task is a new one: the session gets
   *    this task's instructions, never those it kept from the task before.
   */
  continue_session: z.string().max(200).nullable().default(null),
  /**
   * On `task.resume` of a run whose session ended to wait for a human (plan M9 §5.6): why it
   * continues ("A human granted your request …", "Friday runs again …", the human's answer). The
   * adapter sends it as the resumed session's next message; without it, its restart text. On a
   * `task.start` with `continue_session`: for a rework, why the claim was refused and what to fix;
   * for a follow-up, the new task's own instruction (the person's message under its brief), without
   * the conversation's record, which the session already holds.
   */
  note: z.string().max(TASK_NOTE_MAX).nullable().default(null),
  /**
   * The task's spending cap in dollars (`routing.task_budget_usd`, plan M11.5): null when none is
   * set. An adapter whose host can enforce a cap passes it on (Claude Code's `--max-budget-usd`, the
   * smaller of its own cap and this); Friday ends the attempt itself when its reported cost reaches it.
   */
  budget_usd: z.number().positive().nullable().default(null),
});
export type TaskStartParams = z.infer<typeof TaskStartParams>;
export const TaskCancelParams = z.object({ task_id: z.string(), run_id: z.string(), reason: z.string().optional() });

// ---- task work -----------------------------------------------------------------------------

export const TaskClaimParams = z
  .object({ ...Base, task_id: z.string().optional(), next: z.boolean().optional() })
  .refine((p) => Boolean(p.task_id) !== Boolean(p.next), { message: 'pass exactly one of task_id or next' });
export const TaskClaimResult = z.object({
  task: TaskView,
  run_id: z.string(),
  attempt: z.number().int(),
  resumed: z.boolean(),
  context: ContextPacket.nullable(),
  /** Friday's model suggestion for this run (ADR-0031 §6); advisory unless the harness applies models. */
  routing: z
    .object({ model: z.string().nullable(), binding: z.boolean(), reason: z.string() })
    .nullable()
    .default(null),
  /** Why no context came with the claim, when `context` is null: the task is still the agent's. */
  note: z.string().nullable().default(null),
});

export const TaskUpdateParams = z.object({
  ...Base,
  task_id: z.string(),
  run_id: z.string(),
  status: z.enum(['running', 'waiting']).optional(),
  waiting_reason: WaitingReason.optional(),
  note: z.string().max(1000).optional(),
  percent: z.number().min(0).max(100).optional(),
  changed_paths: z.array(z.string()).max(50).optional(),
});
export const TaskUpdateResult = z.object({ task_status: TaskStatus, event_id: z.string() });

export const ContextRequestParams = z.object({
  ...Base,
  task_id: z.string().optional(),
  run_id: z.string().optional(),
  kind: z
    .enum(['task', 'scope_files', 'file', 'symbol', 'history', 'decision', 'learnings', 'freeform'])
    .default('task'),
  query: z.string().max(500).optional(),
  paths: z.array(z.string()).max(20).optional(),
  max_chars: z.number().int().min(500).max(20_000).default(8000),
});

export const AgentEventParams = z.object({
  ...Base,
  task_id: z.string().optional(),
  run_id: z.string().optional(),
  event_type: z.string().min(1).max(100),
  summary: z.string().max(2000).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export const AgentEventResult = z.object({ event_id: z.string() });

export const CheckReport = z.object({
  name: z.string().min(1).max(200),
  kind: z.enum(['test', 'lint', 'build', 'typecheck', 'manual', 'other']).default('other'),
  command: z.string().max(1000).optional(),
  outcome: z.enum(['passed', 'failed', 'skipped']),
  evidence: z.string().max(4000).optional(),
});

export const AgentResultParams = z.object({
  ...Base,
  idempotency_key: z.string().min(1).max(200),
  task_id: z.string(),
  run_id: z.string(),
  status: z.enum(['completed_claim', 'blocked']),
  summary: z.string().min(1).max(2000),
  /**
   * The whole answer, when the task was a question a person asked (2026-11-18): what they read.
   * Kept as an artifact, never in an event. A summary is one sentence about it.
   */
  answer: z.string().max(60_000).optional(),
  changed_paths: z.array(z.string()).max(200).default([]),
  checks: z.array(CheckReport).max(50).default([]),
  notes: z.array(z.string().max(1000)).max(20).default([]),
  risks: z.array(z.string().max(1000)).max(20).default([]),
  blocked_reason: z.string().max(1000).optional(),
});
export const AgentResultResult = z.object({
  task_status: TaskStatus,
  verification_status: VerificationStatus,
  observed_changed_paths: z.array(z.string()),
  discrepancies: z.array(z.object({ path: z.string(), note: z.string() })),
});

export const AgentErrorParams = z.object({
  ...Base,
  task_id: z.string(),
  run_id: z.string(),
  message: z.string().min(1).max(2000),
  fatal: z.boolean().default(false),
  /** The adapter confirmed that this attempt's process group stopped before reporting the error. */
  worker_stopped: z.boolean().optional(),
  /** Why the host failed, when the adapter could tell (ADR-0035 §3); absent for a work failure. */
  failure: HostFailure.optional(),
  /**
   * The host ended the attempt at the spending cap of its own session (Claude Code's
   * `--max-budget-usd`, 2026-11-17), with the cap and what the attempt had cost when the host said
   * it. Neither the work nor the host is at fault, and another attempt would spend up to the cap
   * again: the task waits for a human, who raises the agent's limit or cancels the task.
   */
  spending_cap: z
    .object({ cap_usd: z.number().positive(), cost_usd: z.number().nonnegative().nullable().default(null) })
    .optional(),
});
export const AgentErrorResult = z.object({ task_status: TaskStatus });

// ---- agent messaging (M3, ADR-0017) ------------------------------------------------------

export const MessageMode = z.enum(['request', 'response', 'notification']);
export type MessageMode = z.infer<typeof MessageMode>;
export const MessagePriority = z.enum(['low', 'normal', 'high', 'urgent']);
export type MessagePriority = z.infer<typeof MessagePriority>;
/** A structured fact the sender states (Part 05 §16); Friday records it as unverified. */
export const MessageFact = z.object({
  fact: z.string().min(1).max(500),
  area: z.string().max(100).optional(),
  impact: z.string().max(300).optional(),
});
export type MessageFact = z.infer<typeof MessageFact>;

/**
 * `to`: an agent key, `role:<role>`, `task:<task_id>`, `dependencies`, `dependents`, `master`,
 * `human` or `broadcast` (only when `communication.allow_broadcast`). Friday resolves it and
 * returns who it reached. Bodies over 8,000 characters are stored as an artifact.
 */
export const CommunicationRequestParams = z
  .object({
    ...Base,
    to: z.string().min(1).max(100),
    mode: MessageMode,
    subject: z.string().min(1).max(200).optional(),
    content: z.string().min(1).max(60_000),
    facts: z.array(MessageFact).max(20).default([]),
    priority: MessagePriority.default('normal'),
    /** The sender waits for the answer; an unanswered blocking request is escalated at its deadline. */
    blocking: z.boolean().default(false),
    /** A deadline for the reply (requests only). */
    reply_within_s: z
      .number()
      .int()
      .min(10)
      .max(7 * 24 * 3600)
      .optional(),
    /** The message this one answers; only with mode `response`. */
    response_to: z.string().optional(),
    task_id: z.string().optional(),
  })
  .refine((p) => p.response_to === undefined || p.mode === 'response', {
    message: 'response_to belongs only to a response (mode "response")',
    path: ['response_to'],
  });
export const MessageRecipient = z.object({
  kind: z.enum(['agent', 'role', 'task', 'master_brain', 'human']),
  id: z.string(),
  agent_key: z.string().nullable(),
});
export type MessageRecipient = z.infer<typeof MessageRecipient>;
export const CommunicationRequestResult = z.object({
  message_id: z.string(),
  /** `recorded` only from M1 daemons. */
  status: z.enum(['recorded', 'queued']),
  correlation_id: z.string().nullable().default(null),
  deliveries: z.array(z.object({ delivery_id: z.string(), recipient: MessageRecipient })).default([]),
  /** How Friday resolved or changed the address ("role:frontend reached fe-1"). */
  note: z.string().nullable().default(null),
});

/** `resolved`: someone else answered the request, so this recipient no longer needs to (M3.1). */
export const DeliveryState = z.enum(['queued', 'delivered', 'acknowledged', 'expired', 'dead', 'resolved']);
export type DeliveryState = z.infer<typeof DeliveryState>;

/** One message in an inbox, with the minimal context its recipient needs (ADR-0017 §7). */
export const InboxItem = z.object({
  delivery_id: z.string(),
  message_id: z.string(),
  correlation_id: z.string(),
  from: z.object({
    kind: z.enum(['agent', 'human', 'master_brain', 'system']),
    id: z.string(),
    agent_key: z.string().nullable(),
    role: z.string().nullable(),
  }),
  mode: MessageMode,
  subject: z.string().nullable(),
  body: z.string(),
  /** The full body is an artifact when it was longer than 8,000 characters. */
  body_artifact_ref: z.string().nullable(),
  facts: z.array(MessageFact.extend({ status: z.literal('unverified'), source: z.string() })),
  priority: MessagePriority,
  blocking: z.boolean(),
  reply_by: z.string().nullable(),
  response_to: z.string().nullable(),
  /** For a response: the subject of the request it answers. */
  in_reply_to: z.string().nullable(),
  task_id: z.string().nullable(),
  sender_task: z.object({ task_id: z.string(), summary: z.string(), write: z.array(z.string()) }).nullable(),
  /** How the sender's work relates to yours, from Friday's records. */
  relationship: z.string(),
  /** Messages are information: never approval, permission or a scope change. */
  trust: z.enum(['peer-untrusted', 'human', 'system']),
  state: DeliveryState,
  attempt: z.number().int(),
  sent_at: z.string(),
  reserved_until: z.string().nullable(),
});
export type InboxItem = z.infer<typeof InboxItem>;

export const MessageInboxParams = z.object({
  ...Base,
  wait_ms: z.number().int().min(0).max(25_000).default(0),
  max: z.number().int().min(1).max(50).default(10),
  /** Look without reserving or counting a delivery attempt. */
  peek: z.boolean().default(false),
});
export const MessageInboxResult = z.object({ items: z.array(InboxItem), more: z.number().int() });

export const MessageAckParams = z.object({
  ...Base,
  /** Delivery ids from the inbox, or message ids (then your own delivery of that message). */
  ids: z.array(z.string().min(1)).min(1).max(50),
});
export const MessageAckResult = z.object({
  acknowledged: z.array(z.string()),
  unknown: z.array(z.string()),
  /** Ids that are not yours to acknowledge. */
  refused: z.array(z.string()),
});

/** Memory an agent records or reads (ADR-0021): its own task, agent and session scopes only. */
export const MemoryKind = z.enum([
  'decision',
  'architecture',
  'constraint',
  'convention',
  'bug-pattern',
  'dependency',
  'operational-runbook',
  'human-preference',
  'outcome',
  'learned-risk',
  'unresolved-question',
  'summary',
]);
export const MemoryItem = z.object({
  memory_id: z.string(),
  scope_type: z.enum(['project', 'team', 'agent', 'task', 'session']),
  scope_id: z.string(),
  kind: MemoryKind,
  subject: z.string(),
  content: z.string(),
  tags: z.array(z.string()),
  source: z.object({ kind: z.string(), id: z.string() }),
  authority: z.enum(['human-approved', 'verified', 'system', 'agent']),
  verification_status: z.enum(['verified', 'unverified']),
  status: z.enum(['active', 'superseded', 'retracted']),
  supersedes: z.string().nullable(),
  superseded_by: z.string().nullable(),
  contradicts: z.array(z.string()),
  needs_review: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
});
export const MemoryRecordParams = z.object({
  ...Base,
  /** Where it applies: the task you hold (default), yourself, or this session. */
  scope: z.enum(['task', 'agent', 'session']).default('task'),
  task_id: z.string().optional(),
  kind: MemoryKind,
  subject: z.string().min(1).max(200),
  content: z.string().min(1).max(4000),
  tags: z.array(z.string().min(1).max(50)).max(10).default([]),
  /** Event ids the memory is based on. */
  source_events: z.array(z.string()).max(20).default([]),
});
export const MemoryRecordResult = z.object({
  memory: MemoryItem,
  deduplicated: z.boolean(),
  superseded: z.array(z.string()),
  contradicts: z.array(z.string()),
});
/** An agent proposes a lesson for the whole project (ADR-0034 §7); it is not project memory yet. */
export const LearningProposeParams = LearningProposeRequest.extend(Base);
export const LearningProposeResult = z.object({ proposal: LearningProposalView });

export const MemorySearchParams = z.object({
  ...Base,
  query: z.string().max(500).optional(),
  kinds: z.array(MemoryKind).max(12).optional(),
  limit: z.number().int().min(1).max(50).default(10),
});
export const MemorySearchResult = z.object({ memories: z.array(MemoryItem.extend({ score: z.number() })) });

export const PermissionRequestParams = z.object({
  ...Base,
  task_id: z.string().optional(),
  run_id: z.string().optional(),
  /** A capability (ADR-0027), a command class, or an older name such as `fs.write`. */
  action_class: z.string().min(1).max(100),
  resource: z.string().max(2000).optional(),
  command: z.string().max(4000).optional(),
  justification: z.string().min(1).max(1000),
  ttl_s: z.number().int().min(10).max(3600).default(900),
  /** How far a grant reaches: one use, this attempt, or the task's later attempts too. */
  reuse: z.enum(['once', 'run', 'task']).default('once'),
});
export const PermissionRequestResult = z.object({
  /** Null when no approval is involved: the policy already allows it, or never does. */
  approval_id: z.string().nullable(),
  status: z.enum(['pending', 'granted', 'denied']),
  reason: z.string(),
  expires_at: z.string().nullable(),
  capability: z.string().optional(),
  risk: z.enum(['low', 'medium', 'high']).optional(),
});

/**
 * A host action a spawn adapter asks Friday about before its host may do it (ADR-0032 §4): the
 * same judgment as Claude Code's PreToolUse hook. Paths are as the host gives them, absolute or
 * relative to the run's checkout.
 */
export const ToolAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('command'), command: z.string().min(1).max(8000) }),
  z.object({ kind: z.literal('write'), paths: z.array(z.string().min(1).max(2000)).min(1).max(200) }),
  z.object({ kind: z.literal('read'), paths: z.array(z.string().min(1).max(2000)).min(1).max(200) }),
  z.object({
    kind: z.literal('search'),
    patterns: z.array(z.string().max(2000)).max(50).default([]),
    paths: z.array(z.string().max(2000)).max(50).default([]),
  }),
  z.object({ kind: z.literal('network'), url: z.string().min(1).max(2000) }),
]);
export type ToolAction = z.infer<typeof ToolAction>;
export const ToolCheckParams = z.object({
  ...Base,
  /** The task and run the action is for; when given, they must be the ones this session holds. */
  task_id: z.string().optional(),
  run_id: z.string().optional(),
  /** The host's own name for the tool, for the record (`commandExecution`, `fileChange`, `Bash`). */
  tool: z.string().min(1).max(100),
  action: ToolAction,
});
export const ToolCheckResult = z.object({
  decision: z.enum(['allow', 'deny', 'ask']),
  reason: z.string(),
  rule: z.string(),
  /** With `ask`: the pending approval a human decides; the same action passes once it is granted. */
  approval_id: z.string().nullable(),
});

export const HumanEscalationParams = z.object({
  ...Base,
  task_id: z.string().optional(),
  run_id: z.string().optional(),
  question: z.string().min(1).max(2000),
  options: z.array(z.string().max(200)).min(2).max(4).optional(),
  context: z.string().max(2000).optional(),
});
export const HumanEscalationResult = z.object({ escalation_id: z.string(), status: z.enum(['pending', 'answered']) });

/** Friday extension: the agent hands its own task back (it becomes READY for someone else). */
export const TaskReleaseParams = z.object({
  ...Base,
  task_id: z.string(),
  run_id: z.string(),
  reason: z.enum(['blocked', 'handoff', 'out_of_scope', 'other']),
  note: z.string().max(1000).default(''),
});
export const TaskReleaseResult = z.object({ task_status: TaskStatus });

// ---- approvals in the host (M6d, ADR-0030 §5) -----------------------------------------------

/**
 * The human's answer to a low- or medium-risk approval, given in the host's own interface (MCP
 * elicitation) and relayed by the requesting session's Friday MCP server.
 */
export const ApprovalElicitedParams = z.object({
  ...Base,
  approval_id: z.string().min(1),
  decision: z.enum(['approve', 'reject']),
});
export const ApprovalElicitedResult = z.object({
  approval_id: z.string(),
  status: z.enum(['pending', 'granted', 'denied', 'used', 'revoked', 'expired']),
});

// ---- operations (M6c, ADR-0029) ---------------------------------------------------------------

const OperationName = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/, 'an operation name such as "stripe-test"');

/** Asks Friday's gateway to run an operation the project declared, with the secrets it needs. */
export const OperationRunParams = z.object({
  ...Base,
  operation: OperationName,
  /** Default: the task this agent holds. */
  task_id: z.string().optional(),
  run_id: z.string().optional(),
  /** Why it is needed; shown to the human who approves it. */
  reason: z.string().min(1).max(1000),
  /** How long to wait for the outcome before answering `running` (then call operation.status). */
  wait_ms: z.number().int().min(0).max(25_000).default(20_000),
  /** How far an approval made for this request reaches (ADR-0027). */
  reuse: z.enum(['once', 'run', 'task']).default('once'),
});
export const OperationStatusParams = z.object({
  ...Base,
  operation_run_id: z.string().min(1),
  wait_ms: z.number().int().min(0).max(25_000).default(20_000),
});
export const OperationResult = z.object({
  status: z.enum(['approval_required', 'denied', 'unavailable', 'running', 'passed', 'failed', 'interrupted']),
  operation: z.string(),
  operation_run_id: z.string().nullable(),
  approval_id: z.string().nullable(),
  reason: z.string(),
  exit_code: z.number().int().nullable(),
  timed_out: z.boolean(),
  duration_ms: z.number().int().nullable(),
  /** The end of the output, every credential removed. */
  output: z.string(),
  output_truncated: z.boolean(),
  artifact_ref: z.string().nullable(),
  redactions: z.number().int(),
  /** The operation's risk tier, when it is known (a human decides medium and high). */
  risk: z.enum(['low', 'medium', 'high']).nullable().default(null),
});
export type OperationResult = z.infer<typeof OperationResult>;
export const OperationListParams = z.object({ ...Base });
export const OperationListResult = z.object({
  operations: z.array(
    z.object({
      name: z.string(),
      description: z.string().nullable(),
      risk: z.enum(['low', 'medium', 'high']),
      needs_approval: z.boolean(),
      /** Names of the secrets it uses (never their values). */
      credentials: z.array(z.string()),
      roles: z.array(z.string()),
    }),
  ),
  /** Declared but not available here: not trusted on this clone, or declared twice. */
  held: z.array(z.object({ name: z.string(), reason: z.string() })),
});

// ---- registry --------------------------------------------------------------------------------

/** Harness → daemon methods served at POST /protocol/v1/rpc. */
// ---- the code graph and raw output, for an agent (ADR-0038 §2, §3) ------------------------

const Certainty = z.enum(['exact', 'inferred', 'unsupported']);
const GraphFileEdge = z.object({
  from: z.string(),
  to: z.string().nullable(),
  kind: z.string(),
  specifier: z.string().nullable(),
  certainty: Certainty,
  reason: z.string().optional(),
  line: z.number().int(),
});
const SymbolRef = z.object({ path: z.string(), symbol: z.string() });
const SymbolEdgeView = z.object({
  from: SymbolRef,
  to: SymbolRef.nullable(),
  name: z.string(),
  kind: z.string(),
  certainty: Certainty,
  reason: z.string().optional(),
  line: z.number().int(),
});
const SymbolNodeView = z.object({
  path: z.string(),
  name: z.string(),
  kind: z.string(),
  line: z.number().int(),
  end_line: z.number().int(),
  exported: z.boolean(),
  parent: z.string().nullable(),
  signature: z.string(),
});

/**
 * One question of the code graph (ADR-0037 §3), answered for the caller's own checkout: a symbol by
 * `name`, a file by `path` (what it imports, who imports it, its tests, its neighbourhood), or the
 * symbols and files matching `words`. Exactly one of the three.
 */
export const GraphQueryParams = z
  .object({
    ...Base,
    name: z.string().trim().min(1).max(200).optional(),
    path: z.string().trim().min(1).max(500).optional(),
    words: z.string().trim().min(1).max(200).optional(),
    /** With `name`: only in this file, or only under this folder. */
    in_path: z.string().max(500).optional(),
    prefix: z.string().max(500).optional(),
    /** With `path`: the neighbourhood's depth; with `words`: the kind of hit. */
    depth: z.number().int().min(1).max(5).default(1),
    kind: z.enum(['symbol', 'file']).optional(),
    limit: z.number().int().min(1).max(100).default(20),
  })
  .refine((p) => [p.name, p.path, p.words].filter(Boolean).length === 1, {
    message: 'ask one question: name, path or words',
  });
export const GraphQueryResult = z.object({
  /** The graph's version (its source identity): what the answer describes. */
  version: z.string(),
  asked: z.enum(['symbol', 'file', 'search']),
  symbol: z
    .object({
      name: z.string(),
      matches: z.array(
        z.object({
          symbol: SymbolNodeView,
          callers: z.array(SymbolEdgeView),
          callees: z.array(SymbolEdgeView),
          tests: z.array(z.string()),
          callers_cut: z.number().int(),
          callees_cut: z.number().int(),
        }),
      ),
      name_references: z.array(SymbolEdgeView),
      matches_cut: z.number().int(),
    })
    .optional(),
  file: z
    .object({
      node: z.object({
        path: z.string(),
        area: z.string(),
        test: z.boolean(),
        external: z.array(z.string()),
        contract: z.object({ areas: z.array(z.string()) }).optional(),
      }),
      dependencies: z.array(GraphFileEdge),
      consumers: z.array(GraphFileEdge),
      tests: z.array(z.string()),
      neighbourhood: z.array(z.object({ path: z.string(), distance: z.number().int() })),
    })
    .optional(),
  hits: z
    .array(
      z.object({
        kind: z.enum(['symbol', 'file']),
        path: z.string(),
        name: z.string(),
        symbol_kind: z.string().nullable(),
        line: z.number().int().nullable(),
        signature: z.string().nullable(),
        score: z.number(),
      }),
    )
    .optional(),
});

/** What a change would reach (ADR-0037 §3), seeded with files, symbols (`file#name`) or the working tree's changed files. */
export const GraphBlastRadiusParams = z
  .object({
    ...Base,
    paths: z.array(z.string().trim().min(1).max(500)).max(50).default([]),
    symbols: z.array(z.string().trim().min(1).max(700)).max(50).default([]),
    diff: z.boolean().default(false),
    depth: z.number().int().min(1).max(5).default(2),
    /** Include name-only matches (guesses, labelled). */
    names: z.boolean().default(false),
  })
  .refine((p) => p.paths.length > 0 || p.symbols.length > 0 || p.diff, {
    message: 'seed it with paths, symbols or diff: true',
  });
export const GraphBlastRadiusResult = z.object({
  version: z.string(),
  seeds: z.array(z.object({ path: z.string(), symbols: z.array(z.string()), breaking: z.array(z.string()) })),
  affected: z.array(
    z.object({
      path: z.string(),
      symbol: z.string().nullable(),
      via: z.enum(['import', 'reference', 'name']),
      distance: z.number().int(),
      confidence: z.enum(['high', 'medium', 'low']),
      from: z.string(),
    }),
  ),
  depth: z.number().int(),
  cut: z.number().int(),
  name_matches_included: z.boolean(),
});

/** Files with their bodies folded (ADR-0037 §3): at most 5 per call, each cut at 12,000 characters. */
export const GraphSkeletonParams = z.object({
  ...Base,
  paths: z.array(z.string().trim().min(1).max(500)).min(1).max(5),
  level: z.union([z.literal(1), z.literal(2)]).default(1),
});
export const GraphSkeletonResult = z.object({
  version: z.string(),
  files: z.array(
    z.object({
      path: z.string(),
      level: z.number().int(),
      lines: z.number().int(),
      text: z.string(),
      folded: z.number().int(),
      cut: z.boolean(),
    }),
  ),
  /** Paths asked for that the graph does not hold (not TypeScript or JavaScript git sees), with the reason. */
  missing: z.array(z.object({ path: z.string(), reason: z.string() })),
});

/**
 * Lines of an artifact the caller may read (ADR-0038 §3): the raw, redacted output of an operation
 * run or a verification check of a task it holds or held, or the body of a message delivered to it.
 */
export const ArtifactReadParams = z.object({
  ...Base,
  artifact_ref: z.string().regex(/^artifact:[A-Za-z0-9_-]+$/),
  /** The first line to return, from 1. */
  offset: z.number().int().min(1).default(1),
  /** How many lines at most. */
  limit: z.number().int().min(1).max(400).default(200),
  /** Only the lines containing this text (case ignored), each prefixed with its number. */
  find: z.string().trim().min(1).max(200).optional(),
  /** With `offset`: the character of that line to start from (from 1), to read on in a line longer than one answer. */
  col: z.number().int().min(1).default(1),
});
export const ArtifactReadResult = z.object({
  artifact_ref: z.string(),
  /** What produced it: `operation`, `check` (a verification's), `message`. */
  kind: z.string(),
  /** The record it belongs to. */
  of: z.object({ kind: z.string(), id: z.string(), task_id: z.string().nullable() }),
  bytes: z.number().int(),
  lines_total: z.number().int(),
  /** The lines returned, 1-based, inclusive; `to` is 0 when nothing matched. */
  from: z.number().int(),
  to: z.number().int(),
  text: z.string(),
  /** True when the answer stopped before `limit` lines or the end: more lines, or 16,000 characters reached. */
  truncated: z.boolean(),
  /** With `find`: how many lines matched in all. */
  matched: z.number().int().nullable(),
  /**
   * The last line returned was cut at this character because it alone is longer than one answer:
   * read on with `offset: line, col`. Null when every line returned is whole.
   */
  cut: z.object({ line: z.number().int(), col: z.number().int() }).nullable(),
});

/**
 * One declaration replaced by name (ADR-0039): the boundary from a fresh parse, the new text one
 * declaration of the same name and kind, the file still parsing afterwards; judged as a write of the
 * agent's held task and recorded as one. `dry_run` previews without writing.
 */
export const SymbolPatchParams = z.object({
  ...Base,
  path: z.string().trim().min(1).max(500),
  /** `name`, or `Parent.member` for a class, interface or namespace member. */
  symbol: z.string().trim().min(1).max(300),
  kind: z
    .enum(['function', 'class', 'method', 'field', 'interface', 'type', 'enum', 'variable', 'namespace'])
    .optional(),
  /** The line the declaration starts at, as a graph answer gave it; the patch is refused when it moved. */
  line: z.number().int().min(1).optional(),
  /** The whole new declaration (its `export` prefix may be left out; it stays as it is). */
  body: z.string().min(1).max(200_000),
  dry_run: z.boolean().default(false),
});
export const SymbolPatchResult = z.object({
  status: z.enum(['written', 'preview', 'refused', 'denied', 'approval_required']),
  path: z.string(),
  symbol: z.string(),
  /** Why it was refused or denied; for an approval, what a human decides. */
  reason: z.string().nullable(),
  approval_id: z.string().nullable(),
  /** What was (or would be) replaced: the kind found, its lines before and after, and the preview. */
  found: z
    .object({
      kind: z.string(),
      exported: z.string(),
      lines: z.object({ from: z.number().int(), to: z.number().int(), new_to: z.number().int() }),
    })
    .nullable(),
  preview: z.string().nullable(),
  /** The file's SHA-256 before and after a write (the same twice for a preview). */
  sha256: z.object({ before: z.string(), after: z.string() }).nullable(),
  /** Declarations the name could have meant, when it was not one. */
  candidates: z.array(z.string()),
});

export const METHODS = {
  'harness.register': { params: HarnessRegisterParams, result: HarnessRegisterResult },
  'harness.heartbeat': { params: HarnessHeartbeatParams, result: HarnessHeartbeatResult },
  'harness.capabilities': { params: HarnessCapabilitiesParams, result: OkResult },
  'harness.disconnect': { params: HarnessDisconnectParams, result: OkResult },
  'harness.poll': { params: HarnessPollParams, result: HarnessPollResult },
  'harness.ack': { params: HarnessAckParams, result: HarnessAckResult },
  'task.claim': { params: TaskClaimParams, result: TaskClaimResult },
  'task.update': { params: TaskUpdateParams, result: TaskUpdateResult },
  'context.request': { params: ContextRequestParams, result: ContextPacket },
  'agent.event': { params: AgentEventParams, result: AgentEventResult },
  'agent.result': { params: AgentResultParams, result: AgentResultResult },
  'agent.error': { params: AgentErrorParams, result: AgentErrorResult },
  'communication.request': { params: CommunicationRequestParams, result: CommunicationRequestResult },
  'permission.request': { params: PermissionRequestParams, result: PermissionRequestResult },
  'human.escalation': { params: HumanEscalationParams, result: HumanEscalationResult },
  'task.release': { params: TaskReleaseParams, result: TaskReleaseResult },
  'message.inbox': { params: MessageInboxParams, result: MessageInboxResult },
  'message.ack': { params: MessageAckParams, result: MessageAckResult },
  'memory.record': { params: MemoryRecordParams, result: MemoryRecordResult },
  'memory.search': { params: MemorySearchParams, result: MemorySearchResult },
  'learning.propose': { params: LearningProposeParams, result: LearningProposeResult },
  'operation.run': { params: OperationRunParams, result: OperationResult },
  'operation.status': { params: OperationStatusParams, result: OperationResult },
  'operation.list': { params: OperationListParams, result: OperationListResult },
  'approval.elicited': { params: ApprovalElicitedParams, result: ApprovalElicitedResult },
  'tool.check': { params: ToolCheckParams, result: ToolCheckResult },
  'graph.query': { params: GraphQueryParams, result: GraphQueryResult },
  'graph.blast_radius': { params: GraphBlastRadiusParams, result: GraphBlastRadiusResult },
  'graph.skeleton': { params: GraphSkeletonParams, result: GraphSkeletonResult },
  'artifact.read': { params: ArtifactReadParams, result: ArtifactReadResult },
  'symbol.patch': { params: SymbolPatchParams, result: SymbolPatchResult },
} as const;

export type MethodName = keyof typeof METHODS;
export type ParamsOf<M extends MethodName> = z.input<(typeof METHODS)[M]['params']>;
export type ParsedParamsOf<M extends MethodName> = z.output<(typeof METHODS)[M]['params']>;
export type ResultOf<M extends MethodName> = z.output<(typeof METHODS)[M]['result']>;

/** Methods the daemon sends to harnesses through the outbox. */
export const OUTBOUND_METHODS = {
  'task.start': TaskStartParams,
  'task.resume': TaskStartParams,
  'task.cancel': TaskCancelParams,
} as const;

export function isMethodName(value: string): value is MethodName {
  return Object.hasOwn(METHODS, value);
}
