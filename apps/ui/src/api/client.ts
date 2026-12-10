/**
 * The typed API client: every daemon call of the interface goes through here (plan §6 rule 3).
 * Paths and bodies are the daemon's real ones (plan §2, ERRATA F4).
 */
import type {
  AgentHost,
  AgentLaunchRequest,
  AgentOptions,
  AgentProcess,
  AgentProcessesView,
  AgentProfile,
  AgentView,
  AnswerView,
  AntigravitySetupPlan,
  AntigravitySetupResult,
  ApprovalRow,
  BrainStatusView,
  ClaudeSetupPlan,
  ClaudeSetupResult,
  CodexCheckResult,
  CodexConnectPlan,
  ContextExplanation,
  ContextPacket,
  ContinueResult,
  ControlResult,
  ConversationDetail,
  ConversationSummary,
  ConversationTurn,
  DomainEvent,
  EscalationView,
  FilesListing,
  GlobCounts,
  GoalDiff,
  GoalSummary,
  GoalView,
  HarnessEntry,
  InboxItem,
  IntegrationView,
  LandPlanView,
  LivePlanVersion,
  MessageView,
  ModelEvidenceView,
  PushPlanView,
  PutBackView,
  RecoveryAssessment,
  RoutingPinView,
  RunView,
  TaskDiff,
  TaskView,
  UiLoginCode,
  UiSnapshot,
  VerificationView,
  WorktreeView,
} from '@friday/protocol';
import type { ModelInfo } from '../model/models.js';
import type { HttpRequestOptions } from '../platform/http-transport.js';
import type { RequestOptions, Transport } from '../platform/transport.js';
import { TIMEOUTS } from './timeouts.js';

const LONG = TIMEOUTS.long;
const MEDIUM = TIMEOUTS.medium;

export type TaskAction = 'ready' | 'release' | 'cancel' | 'rework' | 'unreserve';
export type Reach = 'once' | 'run' | 'task';
export type RecoveryActionName = 'reassign' | 'restart' | 'rebind' | 'needs_human' | 'cancel';

/** What landing a goal did (`POST goals/:gid/land`). */
export interface LandResult {
  goal_id: string;
  /** `landed`: merged now; `already`: the branch had nothing more to bring. */
  status: 'landed' | 'already';
  branch: string;
  into: string;
  head: string;
  fast_forward: boolean;
  /** Files that were in the way and were set aside first: how many, and under which ref they are kept. */
  set_aside?: { ref: string; count: number };
}

/** What pushing the folder's branch did (`POST folder/push`). */
export interface PushResult {
  /** `pushed`: the remote took commits; `already`: it had them. */
  status: 'pushed' | 'already';
  branch: string;
  remote: string;
  remote_branch: string;
  head: string;
  commits: number;
  sets_upstream: boolean;
}

export interface TaskDetail {
  task: TaskView;
  runs: RunView[];
  verification: VerificationView | null;
  open_dependencies: string[];
}

export interface GoalDetail {
  goal: GoalView;
  versions: (Omit<LivePlanVersion, 'tasks'> & { task_count: number })[];
  active: LivePlanVersion | null;
  proposed: LivePlanVersion | null;
  escalations: EscalationView[];
  model_calls: { count: number; cost_usd: number; unknown_cost_calls: number; estimated_usd: number };
  /** What Friday did for the goal, counted from its records (plan M12.7). */
  summary: GoalSummary;
}

export interface GraphQuery {
  version: string;
  node: { path: string; area?: string | null; contract?: unknown } | null;
  dependencies: { to: string; kind: string; specifier?: string | null }[];
  consumers: { from: string; kind: string }[];
  tests: string[];
  neighbourhood: { path: string; distance: number }[];
}

export interface MemoryHit {
  memory_id: string;
  scope_type: string;
  scope_id: string | null;
  kind: string;
  subject: string;
  content: string;
  tags: string[];
  authority: string;
  verification_status: string;
  status: string;
  needs_review: boolean;
  created_at: string;
  updated_at: string;
  score?: number;
  why?: Record<string, unknown>;
}

/** `GET policy`: the effective policy (ADR-0028); what loosens waits for this clone's trust. */
/** A check of the project's own, as config.yaml has it. */
export interface ProjectCheck {
  name: string;
  kind: string;
  command: string;
  args: string[];
  required: boolean;
  /** Its time limit (2026-11-19; absent from an older daemon). */
  timeout_ms?: number;
  /** The longest it took lately (work checked, and the last trial); null when never run. */
  took_ms?: number | null;
  /** It ran out of time lately. */
  ran_out?: boolean;
  /** The limit those times call for, when longer than the one it has. */
  suggested_ms?: number | null;
}

/** One check of a trial of the project's checks. */
export interface CheckTrialRow {
  name: string;
  kind: string;
  required: boolean;
  status: 'waiting' | 'running' | 'passed' | 'failed';
  summary: string | null;
  duration_ms: number | null;
  /** It was stopped at its time limit (2026-11-19). */
  timed_out?: boolean;
  timeout_ms?: number;
  output_tail: string | null;
}

/** The project's checks run on the commit the project folder is on, before any agent's work. */
export interface CheckTrialView {
  status: 'idle' | 'running' | 'done' | 'failed';
  started_at: string | null;
  finished_at: string | null;
  commit: string | null;
  uncommitted: boolean;
  running: string | null;
  problem: string | null;
  checks: CheckTrialRow[];
}

/** A check Friday found in package.json: the script it runs and what that script is. */
export interface SuggestedProjectCheck {
  name: string;
  kind: string;
  command: string;
  args: string[];
  script: string;
  runs: string;
}

export interface ProjectChecksView {
  checks: ProjectCheck[];
  suggested: SuggestedProjectCheck[];
  /** The package manager the project uses (its lockfile's), for the words around the list. */
  manager: string;
}

/** One file every copy of the project gets: `from` in the project folder, `to` its name in the copy. */
export interface CopiedFile {
  from: string;
  to: string;
}

/** `GET config/copy-files`: what config.yaml asks for, what is in force here, and what Friday found. */
export interface CopyFilesView {
  files: CopiedFile[];
  in_force: CopiedFile[];
  /** Settings files in the project folder that version control ignores, by path. */
  found: string[];
}

/**
 * A message as the Chat sends it (`TurnCreateRequest`). `pick` is the person's own choice of who
 * answers and is left out when Friday picks; `from_turn` names the earlier turn it acts on
 * ("Make this change", "Make a plan").
 */
export interface TurnSend {
  text: string;
  mode: 'ask' | 'do' | 'plan';
  pick?: { agent: string | null; model: string | null; effort: string | null } | null;
  from_turn?: string;
}

export interface PolicyView {
  policy: {
    version: string;
    sources: string[];
    /** Each setting a tracked file loosens, with where it comes from. */
    /** `id` and `trusted` are per setting (2026-11-18); a daemon from before then sends neither. */
    loosening: { source: string; setting: string; from: string; to: string; id?: string; trusted?: boolean }[];
    /** The whole list as one name: what `policy/trust` takes to trust all of it; null when nothing loosens. */
    loosening_hash: string | null;
    /** Whether every setting above applies here. */
    trusted: boolean;
    [key: string]: unknown;
  };
}

export class FridayApi {
  constructor(
    readonly transport: Transport,
    readonly projectId: string,
  ) {}

  p(path: string): string {
    return `/api/v1/projects/${encodeURIComponent(this.projectId)}${path}`;
  }

  get<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.transport.request<T>('GET', this.p(path), undefined, opts);
  }

  post<T>(path: string, body: unknown = {}, opts?: RequestOptions): Promise<T> {
    return this.transport.request<T>('POST', this.p(path), body, opts);
  }

  // ---- board and events
  snapshot(): Promise<UiSnapshot> {
    return this.get('/ui/snapshot');
  }

  events(since: number, limit = 200, types: string[] = []): Promise<{ events: DomainEvent[]; head: number }> {
    const q = new URLSearchParams({ since: String(since), limit: String(limit) });
    for (const t of types) q.append('type', t);
    return this.get(`/events?${q}`);
  }

  streamPath(since: number): string {
    return this.p(`/events/stream?since=${since}`);
  }

  // ---- tasks
  task(taskId: string): Promise<TaskDetail> {
    return this.get(`/tasks/${encodeURIComponent(taskId)}`);
  }

  /** A task's events, newest first, older pages by `before` (plan §5.11). */
  taskEvents(taskId: string, opts: { before?: number; limit?: number } = {}): Promise<{ events: DomainEvent[] }> {
    const q = new URLSearchParams({ order: 'desc', limit: String(opts.limit ?? 100) });
    if (opts.before !== undefined) q.set('before', String(opts.before));
    return this.get(`/tasks/${encodeURIComponent(taskId)}/events?${q}`);
  }

  taskDiff(taskId: string, stat = false): Promise<TaskDiff> {
    return this.get(`/tasks/${encodeURIComponent(taskId)}/diff${stat ? '?stat=1' : ''}`, { timeoutMs: TIMEOUTS.diff });
  }

  goalDiff(goalId: string, stat = false): Promise<GoalDiff> {
    return this.get(`/goals/${encodeURIComponent(goalId)}/diff${stat ? '?stat=1' : ''}`, { timeoutMs: TIMEOUTS.diff });
  }

  /** A waiting task on a spawned run continues in the same session; the note reaches the agent (plan §5.6). */
  continueTask(taskId: string, note?: string): Promise<ContinueResult> {
    return this.post(`/tasks/${encodeURIComponent(taskId)}/continue`, note ? { note } : {});
  }

  createTask(body: Record<string, unknown>): Promise<TaskView> {
    return this.post('/tasks', body, { idempotencyKey: newKey() });
  }

  /**
   * `extra.dependents` (cancel only): what becomes of the unfinished tasks that depend on the task:
   * `cancel` cancels them too, `release` lets them start without it.
   */
  taskAction(
    taskId: string,
    action: TaskAction,
    reason?: string,
    extra?: { dependents?: 'cancel' | 'release' },
  ): Promise<{ task: TaskView; cancelled?: string[]; released?: string[] }> {
    return this.post(`/tasks/${encodeURIComponent(taskId)}/${action}`, {
      ...(reason ? { reason } : {}),
      ...(extra?.dependents ? { dependents: extra.dependents } : {}),
    });
  }

  assign(taskId: string, agentKey: string): Promise<{ mode: 'assigned' | 'reserved'; task: TaskView }> {
    return this.post(`/tasks/${encodeURIComponent(taskId)}/assign`, { agent_key: agentKey });
  }

  verify(
    taskId: string,
    body: { result?: 'passed' | 'failed'; note?: string } = {},
  ): Promise<{ task: TaskView; verification: VerificationView }> {
    return this.post(`/tasks/${encodeURIComponent(taskId)}/verify`, body, { timeoutMs: LONG });
  }

  integrate(taskId: string, repaired = false): Promise<{ integration: IntegrationView }> {
    return this.post(`/tasks/${encodeURIComponent(taskId)}/integrate`, repaired ? { repaired: true } : {}, {
      timeoutMs: LONG,
    });
  }

  /** Work that did not fit the goal's other work goes back to its agent, which merges it in its own copy. */
  sendBackToAgent(taskId: string): Promise<{ task: TaskView }> {
    return this.post(`/tasks/${encodeURIComponent(taskId)}/integrate/back`, {});
  }

  /**
   * What a check (or an operation) printed: the end of it, bounded, with how much came before.
   * `ref` is `artifact:<id>` as a check's `artifact_ref` gives it; the request carries the id
   * alone, because the desktop shell forwards no path that holds an encoded character.
   */
  artifactText(ref: string): Promise<{
    artifact_ref: string;
    kind: string;
    text: string;
    lines: number;
    from_line: number;
    truncated: boolean;
  }> {
    const id = ref.startsWith('artifact:') ? ref.slice('artifact:'.length) : ref;
    return this.get(`/artifacts/${encodeURIComponent(id)}`, { timeoutMs: MEDIUM });
  }

  /** Runs the install of a task's folder again; answers what it did. */
  setupWorktree(taskId: string): Promise<{
    setup: {
      status: string;
      reason: string;
      command: string | null;
      args: string[];
      output_tail: string | null;
    } | null;
  }> {
    return this.post(`/tasks/${encodeURIComponent(taskId)}/setup`, {}, { timeoutMs: LONG });
  }

  recovery(taskId: string): Promise<{ assessment: RecoveryAssessment }> {
    return this.get(`/tasks/${encodeURIComponent(taskId)}/recovery`, { timeoutMs: 60_000 });
  }

  recover(
    taskId: string,
    action: RecoveryActionName,
    reason?: string,
  ): Promise<{ task: TaskView; preserved_ref: string | null }> {
    return this.post(
      `/tasks/${encodeURIComponent(taskId)}/recover`,
      { action, ...(reason ? { reason } : {}) },
      { timeoutMs: MEDIUM },
    );
  }

  createWorktree(taskId: string): Promise<{ worktree: WorktreeView; warnings: string[]; created: boolean }> {
    return this.post(`/tasks/${encodeURIComponent(taskId)}/worktree`, {}, { timeoutMs: MEDIUM });
  }

  deliveredContext(
    taskId: string,
  ): Promise<{ context_id: string | null; agent_id: string | null; agent_key: string | null }> {
    return this.get(`/tasks/${encodeURIComponent(taskId)}/delivered-context`);
  }

  compileContext(taskId: string): Promise<ContextPacket> {
    return this.post('/context/compile', { task_id: taskId, purpose: 'explain' }, { timeoutMs: TIMEOUTS.graph });
  }

  explainContext(contextId: string): Promise<{ packet: ContextPacket; explanation: ContextExplanation }> {
    return this.get(`/context/${encodeURIComponent(contextId)}/explain`);
  }

  // ---- goals and plans
  goals(): Promise<{ goals: GoalView[] }> {
    return this.get('/goals');
  }

  goal(goalId: string): Promise<GoalDetail> {
    return this.get(`/goals/${encodeURIComponent(goalId)}`);
  }

  createGoal(body: {
    request: string;
    constraints: string[];
    outcomes: string[];
    priority: string;
    plan: boolean;
    /** `ask`: a question, answered and nothing changed. `do`: one task, started at once. Default: planned. */
    mode?: 'plan' | 'do' | 'ask';
  }): Promise<GoalView> {
    return this.post('/goals', body, { idempotencyKey: newKey() });
  }

  /** A question's answer in full, with where it stands. */
  goalAnswer(goalId: string): Promise<AnswerView> {
    return this.get(`/goals/${encodeURIComponent(goalId)}/answer`);
  }

  /** The person opened the answer: it no longer waits for them. */
  markAnswerRead(goalId: string): Promise<{ ok: boolean }> {
    return this.post(`/goals/${encodeURIComponent(goalId)}/answer/read`, {});
  }

  // ---- conversations (not part of the snapshot: the Chat reads them here)
  /** The project's conversations, the one changed last first. */
  conversations(): Promise<{ conversations: ConversationSummary[] }> {
    return this.get('/conversations');
  }

  /** A new conversation, made with its first message. */
  createConversation(body: TurnSend): Promise<{ conversation: ConversationSummary; turn: ConversationTurn }> {
    return this.post('/conversations', body, { idempotencyKey: newKey() });
  }

  /** One conversation with its turns in order, and where the work of each message stands. */
  conversation(conversationId: string): Promise<ConversationDetail> {
    return this.get(`/conversations/${encodeURIComponent(conversationId)}`);
  }

  /** A message in a conversation: it starts at once, or waits in its line behind the one that runs. */
  sendTurn(conversationId: string, body: TurnSend): Promise<{ turn: ConversationTurn }> {
    return this.post(`/conversations/${encodeURIComponent(conversationId)}/turns`, body, {
      idempotencyKey: newKey(),
    });
  }

  /**
   * Takes a queued message out of its line, or stops a running one (which cancels its task). The
   * desktop app asks in its own dialog before it stops running work (`confirm_and_send`).
   */
  cancelTurn(conversationId: string, turnId: string): Promise<{ turn: ConversationTurn }> {
    return this.post(
      `/conversations/${encodeURIComponent(conversationId)}/turns/${encodeURIComponent(turnId)}/cancel`,
      {},
    );
  }

  /** Everything up to `position` was seen. */
  markConversationRead(conversationId: string, position: number): Promise<{ conversation: ConversationSummary }> {
    return this.post(`/conversations/${encodeURIComponent(conversationId)}/read`, { position });
  }

  /** The conversation of a goal; one made on the board or from a terminal gets its own on first use. */
  goalConversation(goalId: string): Promise<{ conversation_id: string }> {
    return this.post(`/goals/${encodeURIComponent(goalId)}/conversation`, {});
  }

  cancelGoal(goalId: string, reason?: string): Promise<GoalView> {
    return this.post(`/goals/${encodeURIComponent(goalId)}/cancel`, reason ? { reason } : {});
  }

  replan(goalId: string, note?: string): Promise<{ result: string }> {
    return this.post(`/goals/${encodeURIComponent(goalId)}/replan`, note ? { note } : {}, { timeoutMs: MEDIUM });
  }

  proposePlan(goalId: string, draft: unknown): Promise<LivePlanVersion> {
    return this.post(`/goals/${encodeURIComponent(goalId)}/plans`, { draft, trigger: 'written in the interface' });
  }

  approvePlan(planId: string, version: number, note?: string): Promise<{ plan: LivePlanVersion }> {
    return this.post(`/plans/${encodeURIComponent(planId)}/versions/${version}/approve`, note ? { note } : {});
  }

  rejectPlan(planId: string, version: number, note?: string): Promise<LivePlanVersion> {
    return this.post(`/plans/${encodeURIComponent(planId)}/versions/${version}/reject`, note ? { note } : {});
  }

  planDiff(
    planId: string,
    from: number,
    to: number,
  ): Promise<{ plan_id: string; from: number; to: number; diff: unknown }> {
    return this.get(`/plans/${encodeURIComponent(planId)}/diff?from=${from}&to=${to}`);
  }

  brainRunOnce(): Promise<unknown> {
    return this.post('/brain/run-once', {}, { timeoutMs: MEDIUM });
  }

  // ---- approvals and questions
  approve(approvalId: string, reuse: Reach, note?: string, ttlS?: number): Promise<{ ok: boolean; status: string }> {
    return this.post(`/approvals/${encodeURIComponent(approvalId)}/approve`, {
      reuse,
      via: 'ui',
      ...(note ? { note } : {}),
      ...(ttlS ? { ttl_s: ttlS } : {}),
    });
  }

  reject(approvalId: string, note?: string): Promise<{ ok: boolean; status: string }> {
    return this.post(`/approvals/${encodeURIComponent(approvalId)}/reject`, { via: 'ui', ...(note ? { note } : {}) });
  }

  /** The approvals granted for a task, as recorded: the inspector keeps the ones still in force. */
  taskGrants(taskId: string): Promise<{ approvals: ApprovalRow[] }> {
    return this.get(`/tasks/${encodeURIComponent(taskId)}/approvals`);
  }

  revoke(approvalId: string, note?: string): Promise<{ ok: boolean }> {
    return this.post(`/approvals/${encodeURIComponent(approvalId)}/revoke`, note ? { note } : {});
  }

  answer(escalationId: string, answer: string): Promise<{ ok: boolean }> {
    return this.post(`/escalations/${encodeURIComponent(escalationId)}/answer`, { answer });
  }

  // ---- messages
  messages(
    query: { task?: string; status?: string; to?: string; limit?: number } = {},
  ): Promise<{ messages: MessageView[] }> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) q.set(k, String(v));
    return this.get(`/messages${q.size ? `?${q}` : ''}`);
  }

  send(body: {
    to: string;
    content: string;
    subject?: string;
    reply_to?: string;
    priority?: string;
  }): Promise<{ message_id: string }> {
    return this.post('/messages', body, { idempotencyKey: newKey() });
  }

  inbox(who: string): Promise<{ items: InboxItem[] }> {
    return this.get(`/inbox/${encodeURIComponent(who)}`);
  }

  ackHuman(ids: string[]): Promise<{ acknowledged: string[] }> {
    return this.post('/inbox/human/ack', { ids });
  }

  // ---- graph, memory, context
  projectSetup(details = false): Promise<import('@friday/protocol').ProjectSetupView> {
    return this.get(details ? '/setup?details=true' : '/setup');
  }

  retryProjectIndex(): Promise<{ state: import('@friday/protocol').ProjectSetupState }> {
    return this.post('/setup/index', {});
  }

  projectIntent(): Promise<{
    approved: import('@friday/protocol').ProjectIntentView | null;
    proposed: import('@friday/protocol').ProjectIntentView | null;
  }> {
    return this.get('/intent');
  }

  draftProjectIntent(): Promise<{ queued: boolean }> {
    return this.post('/intent/draft', { wait: false });
  }

  proposeProjectIntent(
    body: import('@friday/protocol').ProjectIntentProposeRequest,
  ): Promise<import('@friday/protocol').ProjectIntentView> {
    return this.post('/intent', body);
  }

  decideProjectIntent(version: number, approve: boolean): Promise<import('@friday/protocol').ProjectIntentView> {
    return this.post(`/intent/versions/${version}/${approve ? 'approve' : 'reject'}`, {});
  }
  graph(): Promise<{
    version: string;
    stats: Record<string, unknown>;
    contracts: { path: string; area: string; consumers: string[] }[];
  }> {
    return this.get('/graph', { timeoutMs: TIMEOUTS.graph });
  }

  graphQuery(path: string, depth = 2): Promise<GraphQuery> {
    return this.get(`/graph/query?path=${encodeURIComponent(path)}&depth=${depth}`, { timeoutMs: TIMEOUTS.graph });
  }

  graphReindex(): Promise<unknown> {
    return this.post('/graph/reindex', {}, { timeoutMs: TIMEOUTS.worktrees });
  }

  memory(
    query: string,
    opts: { kinds?: string[]; all?: boolean; limit?: number } = {},
  ): Promise<{ memories: MemoryHit[] }> {
    const q = new URLSearchParams();
    if (query) q.set('query', query);
    if (opts.kinds?.length) q.set('kind', opts.kinds.join(','));
    if (opts.all) q.set('all', 'true');
    q.set('limit', String(opts.limit ?? 40));
    return this.get(`/memory?${q}`);
  }

  memoryReview(): Promise<{ memories: MemoryHit[] }> {
    return this.get('/memory/review');
  }

  approveMemory(memoryId: string): Promise<MemoryHit> {
    return this.post(`/memory/${encodeURIComponent(memoryId)}/approve`);
  }

  retractMemory(memoryId: string, reason?: string): Promise<MemoryHit> {
    return this.post(`/memory/${encodeURIComponent(memoryId)}/retract`, reason ? { reason } : {});
  }

  // ---- routing
  models(): Promise<{
    models: ModelInfo[];
    evidence: ModelEvidenceView[];
    settings: Record<string, unknown>;
  }> {
    return this.get('/models');
  }

  /** The choices, and since 2026-11-18 the price of each model Friday knows one for (USD per million tokens). */
  pins(all = false): Promise<{ pins: RoutingPinView[]; prices?: Record<string, { input: number; output: number }> }> {
    return this.get(`/routing/pins${all ? '?all=true' : ''}`);
  }

  workerPreferences(): Promise<{ workers: import('@friday/protocol').WorkerRoutingPreview[] }> {
    return this.get('/routing/preferences');
  }

  saveWorkerPreference(
    role: string,
    preference: NonNullable<import('@friday/protocol').WorkerRoutingPreview['personal']>,
  ): Promise<{ workers: import('@friday/protocol').WorkerRoutingPreview[] }> {
    return this.post('/routing/preferences', { role, preference });
  }

  pin(body: {
    scope: 'project' | 'kind' | 'role' | 'task';
    target?: string;
    model?: string;
    mode?: string;
    note?: string;
  }): Promise<{ pin: RoutingPinView }> {
    return this.post('/routing/pins', body);
  }

  unpin(pinId: string): Promise<{ pin: RoutingPinView }> {
    return this.post(`/routing/pins/${encodeURIComponent(pinId)}/revoke`);
  }

  // ---- worktrees, policy
  worktrees(
    all = false,
  ): Promise<{ dir: string; worktrees: (WorktreeView & { present: boolean; uncommitted: number | null })[] }> {
    return this.get(`/worktrees${all ? '?all=true' : ''}`, { timeoutMs: TIMEOUTS.worktrees });
  }

  pruneWorktrees(): Promise<{ removed: string[]; kept: { path: string; reason: string }[] }> {
    return this.post('/worktrees/prune', {}, { timeoutMs: TIMEOUTS.worktrees });
  }

  policy(): Promise<PolicyView> {
    return this.get('/policy');
  }

  trustPolicy(looseningHash: string): Promise<PolicyView> {
    return this.post('/policy/trust', { loosening_hash: looseningHash });
  }

  /** Trusts single settings on this computer, by their ids: only those, whatever else waits. */
  trustSettings(ids: string[]): Promise<PolicyView> {
    return this.post('/policy/trust', { items: ids });
  }

  /** Sets a few config.yaml settings (the daemon's `EDITABLE_SETTINGS`); answers those that changed. */
  editSettings(set: Record<string, unknown>): Promise<{ changed: string[] }> {
    return this.post('/config/settings', { set });
  }

  /** The settings files the copies of the project get, and the ones Friday found (names only). */
  copyFiles(): Promise<CopyFilesView> {
    return this.get('/config/copy-files');
  }

  /**
   * The project's checks as config.yaml has them, and the ones Friday found in package.json that
   * it does not have yet.
   */
  projectChecks(): Promise<ProjectChecksView> {
    return this.get('/config/checks');
  }

  /**
   * Adds checks from the suggestions, and removes checks, by name: the daemon builds each command
   * from what it read in package.json, so the page sends none.
   */
  changeProjectChecks(change: {
    add?: string[];
    remove?: string[];
    /** One check made required (it must pass) or advisory (shown, and holds nothing back). */
    strength?: { name: string; required: boolean };
    /** One check's time limit, in whole minutes (2026-11-19). */
    limit?: { name: string; minutes: number };
  }): Promise<ProjectChecksView & { added: string[]; removed: string[] }> {
    return this.post('/config/checks', {
      add: change.add ?? [],
      remove: change.remove ?? [],
      ...(change.strength ? { strength: change.strength } : {}),
      ...(change.limit ? { limit: change.limit } : {}),
    });
  }

  /** Where the trial of the project's checks stands (run on the untouched project, in Friday's own copy). */
  checkTrial(): Promise<CheckTrialView> {
    return this.get('/config/checks/trial');
  }

  /** Starts that trial; answers at once, and `checkTrial` follows it. */
  startCheckTrial(): Promise<CheckTrialView> {
    return this.post('/config/checks/trial', {});
  }

  /**
   * Takes back this machine's approval to spend on planning (the running planner's provider when
   * none is named). Giving it is the machine's own act: the desktop's dialog, or a terminal.
   */
  denySpending(provider?: string): Promise<{ removed: boolean; brain: BrainStatusView }> {
    return this.post('/brain/deny-remote', provider ? { provider } : {});
  }

  /**
   * How this person plans on this machine (kept outside config.yaml): through Claude Code, with an
   * Anthropic key, by writing plans themselves, or, with null, as the project's config.yaml says.
   * Answers the planner's status; while its `choice.wanted` differs from `provider`, a restart applies it.
   * Since 2026-11-23 also through Codex (`codex`), with a key of another service (`openai`,
   * `gemini`, `deepseek`, `openrouter`), or with a model on this machine (`local`).
   */
  choosePlanner(provider: string | null): Promise<BrainStatusView> {
    return this.post('/brain/planner-choice', { provider });
  }

  /**
   * The model this person's planner uses on this machine, or with null Friday's default (the
   * project's `master_brain.model`). It applies from the next plan; no restart.
   */
  choosePlannerModel(model: string | null, modelFor?: string): Promise<BrainStatusView> {
    return this.post('/brain/planner-choice', { model, ...(modelFor ? { model_for: modelFor } : {}) });
  }

  /**
   * The models a key service (`openai`, …) or the model server on this machine (`local`) offers, for
   * a person to pick from: read now, with the key stored on this machine.
   */
  plannerModels(provider: string): Promise<{ provider: string; models: string[] }> {
    return this.get(`/brain/models?provider=${encodeURIComponent(provider)}`, { timeoutMs: 30_000 });
  }

  /** `recommended_brain`: the pair Friday recommends, or none; absent from a Friday older than 2026-12-05. */
  brainCatalog(): Promise<{
    models: import('@friday/protocol').BrainCatalogEntry[];
    recommended_brain?: import('@friday/protocol').BrainChoice | null;
  }> {
    return this.get('/brain/catalog');
  }

  saveBrainChoice(choice: import('@friday/protocol').BrainChoice | null): Promise<BrainStatusView> {
    return this.post('/brain/choice', { choice });
  }

  /**
   * Where the model server on this machine listens (an address of this machine only), kept on this
   * machine; null hands it back to the project's setting. Read when Friday starts.
   */
  setLocalPlannerAddress(baseUrl: string | null): Promise<{ base_url: string }> {
    return this.post('/brain/local-endpoint', { base_url: baseUrl });
  }

  /**
   * Lifts what keeps a host (or one of its models) out of work: a failed sign-in, a bench. The next
   * task tries it again; a host still signed out is kept out again.
   */
  clearReadiness(host: string, model: string | null = null): Promise<{ ended: unknown[]; pc_quota_lifted?: boolean }> {
    return this.post('/readiness/clear', { host, model });
  }

  /** The files a person and the goal both changed in the project folder, each with both versions. */
  folderConflict(taskId: string): Promise<{
    goal_head: string | null;
    files: { path: string; mine: string | null; theirs: string | null }[];
  }> {
    return this.get(`/tasks/${encodeURIComponent(taskId)}/folder-conflict`);
  }

  /** The person's choice for one such file: keep their own version, or take the goal's finished one. */
  settleFolderFile(taskId: string, path: string, take: 'mine' | 'theirs'): Promise<{ remaining: number }> {
    return this.post(`/tasks/${encodeURIComponent(taskId)}/folder-conflict`, { path, take });
  }

  /** Puts the person's own version of a file back after it was replaced. */
  restoreFolderFile(taskId: string, path: string): Promise<{ restored: boolean }> {
    return this.post(`/tasks/${encodeURIComponent(taskId)}/folder-conflict/undo`, { path });
  }

  /** A person's choice for one goal: when its finished work is put into the project. */
  goalLanding(goalId: string, mode: 'ask' | 'goal' | 'task'): Promise<{ goal_id: string; mode: string }> {
    return this.post(`/goals/${encodeURIComponent(goalId)}/landing`, { mode });
  }

  /** Merges a completed goal's branch into the branch the project folder has checked out. */
  landGoal(goalId: string): Promise<LandResult> {
    // Longer than the daemon gives the merge itself (120 s), so its own answer is what arrives.
    return this.post(`/goals/${encodeURIComponent(goalId)}/land`, {}, { timeoutMs: 180_000 });
  }

  /** Lands the goal after setting aside the uncommitted files in its way (kept, and put back if it fails). */
  landGoalAside(goalId: string): Promise<LandResult> {
    return this.post(`/goals/${encodeURIComponent(goalId)}/land/set-aside`, {}, { timeoutMs: 300_000 });
  }

  /** Writes the files set aside at a landing of the goal back into the project folder. */
  putSetAsideBack(goalId: string): Promise<PutBackView> {
    return this.post(`/goals/${encodeURIComponent(goalId)}/set-aside/restore`, {}, { timeoutMs: 120_000 });
  }

  /** What landing would do now: the branch it lands into, or what is in the way. Changes nothing. */
  landPlan(goalId: string): Promise<LandPlanView> {
    return this.get(`/goals/${encodeURIComponent(goalId)}/land`, { timeoutMs: TIMEOUTS.diff });
  }

  /** What pushing the folder's branch would do now: the branch, the remote, the commits. Changes nothing. */
  pushPlan(): Promise<PushPlanView> {
    return this.get('/folder/push', { timeoutMs: TIMEOUTS.diff });
  }

  /**
   * Pushes the folder's branch to its remote, never forced. `head` is the commit the person was
   * shown: a branch that has moved since is not pushed. The desktop sends the commit its own
   * dialog showed in its place.
   */
  pushFolder(head: string): Promise<PushResult> {
    // Longer than the daemon gives the push itself (300 s), so its own answer is what arrives.
    return this.post('/folder/push', { head }, { timeoutMs: 360_000 });
  }

  // ---- control
  pause(reason?: string): Promise<ControlResult> {
    return this.post('/control/pause', reason ? { reason } : {}, { timeoutMs: MEDIUM });
  }

  resume(): Promise<ControlResult> {
    return this.post('/control/resume');
  }

  halt(reason?: string): Promise<ControlResult> {
    return this.post('/control/halt', reason ? { reason } : {}, { timeoutMs: MEDIUM });
  }

  /** Stops Friday gracefully (plan §5.2); the page then shows "Friday stopped". */
  stopDaemon(): Promise<{ ok: boolean }> {
    return this.post('/daemon/stop');
  }

  // ---- files (the scope picker, plan §5.11)
  files(dir = ''): Promise<FilesListing> {
    return this.get(`/files?dir=${encodeURIComponent(dir)}`);
  }

  matchFiles(globs: string[]): Promise<GlobCounts> {
    return this.post('/files/match', { globs });
  }

  // ---- agents
  agents(): Promise<{ agents: AgentView[] }> {
    return this.get('/agents');
  }

  harness(harnessId: string): Promise<HarnessEntry> {
    return this.get(`/harnesses/${encodeURIComponent(harnessId)}`);
  }

  agentHosts(refresh = false): Promise<{ hosts: AgentHost[] }> {
    return this.get(`/agent-hosts${refresh ? '?refresh=true' : ''}`, { timeoutMs: 60_000 });
  }

  agentProcesses(): Promise<AgentProcessesView> {
    return this.get('/agent-processes');
  }

  launchAgent(body: AgentLaunchRequest): Promise<{ process: AgentProcess }> {
    return this.post('/agent-processes', body, { timeoutMs: 60_000 });
  }

  stopAgent(agentKey: string): Promise<{ process: AgentProcess }> {
    return this.post(`/agent-processes/${encodeURIComponent(agentKey)}/stop`, {}, { timeoutMs: 30_000 });
  }

  /** Starts a remembered agent again (plan FD-24). */
  startAgent(agentKey: string): Promise<{ process: AgentProcess }> {
    return this.post(`/agent-processes/${encodeURIComponent(agentKey)}/start`, {}, { timeoutMs: 60_000 });
  }

  /**
   * Changes a remembered agent's role, options and whether it starts with Friday. What runs now
   * keeps what it started with (`running`); the next start uses the new.
   */
  updateAgent(
    agentKey: string,
    body: { role?: string; options?: AgentOptions; autostart?: boolean },
  ): Promise<{ profile: AgentProfile; running: boolean }> {
    return this.post(`/agent-processes/${encodeURIComponent(agentKey)}/update`, body, { timeoutMs: 30_000 });
  }

  forgetAgent(agentKey: string): Promise<{ ok: boolean }> {
    return this.post(`/agent-processes/${encodeURIComponent(agentKey)}/forget`, {}, { timeoutMs: 30_000 });
  }

  /** What `harness config claude-code` would change (plan §5.10). */
  claudeSetupPlan(agentKey: string): Promise<ClaudeSetupPlan> {
    return this.get(`/agent-setup/claude-code?agent=${encodeURIComponent(agentKey)}`, { timeoutMs: TIMEOUTS.setup });
  }

  claudeSetupApply(agentKey: string): Promise<ClaudeSetupResult> {
    return this.post('/agent-setup/claude-code', { agent_key: agentKey }, { timeoutMs: TIMEOUTS.setup });
  }

  /** What `harness config antigravity` would change: Antigravity attaches when the person opens it. */
  antigravitySetupPlan(agentKey: string): Promise<AntigravitySetupPlan> {
    return this.get(`/agent-setup/antigravity?agent=${encodeURIComponent(agentKey)}`, { timeoutMs: TIMEOUTS.setup });
  }

  antigravitySetupApply(agentKey: string): Promise<AntigravitySetupResult> {
    return this.post('/agent-setup/antigravity', { agent_key: agentKey }, { timeoutMs: TIMEOUTS.setup });
  }

  /** Codex's own check (2026-12-03): where it was found, whether it answers, its sandbox, its sign-in. */
  codexCheck(): Promise<CodexCheckResult> {
    return this.get('/agent-setup/codex', { timeoutMs: TIMEOUTS.setup });
  }

  /** Connecting a Codex its person opens (2026-12-03): what `harness config codex` would write. */
  codexConnectPlan(agentKey: string): Promise<CodexConnectPlan> {
    return this.get(`/agent-setup/codex/connect?agent=${encodeURIComponent(agentKey)}`, { timeoutMs: TIMEOUTS.setup });
  }

  codexConnectApply(agentKey: string): Promise<CodexConnectPlan> {
    return this.post('/agent-setup/codex/connect', { agent_key: agentKey }, { timeoutMs: TIMEOUTS.setup });
  }

  // ---- preferences: the project's copy, which outlives the page's origin (plan §6 rule 8)
  /** The preferences the daemon keeps for this project; null before the first save. Untrusted, like storage. */
  uiPrefs(): Promise<{ prefs: Record<string, unknown> | null }> {
    return this.get('/ui/prefs');
  }

  /** `keepalive` only for the copy sent as the page hides, so closing it does not cancel the save. */
  saveUiPrefs(prefs: object, opts?: HttpRequestOptions): Promise<{ ok: true }> {
    return this.post('/ui/prefs', { prefs }, opts);
  }

  /** Records onboarding-tour progress as an observation event (`onboarding.*`). Best effort. */
  recordOnboarding(
    event: 'started' | 'step_completed' | 'completed' | 'skipped',
    step?: string,
  ): Promise<{ ok: true }> {
    return this.post('/onboarding', step === undefined ? { event } : { event, step });
  }

  // ---- session
  logout(): Promise<{ ok: boolean }> {
    return this.post('/ui/logout');
  }

  loginCode(): Promise<UiLoginCode> {
    return this.post('/ui/login-codes');
  }
}

/** A fresh idempotency key for one user action. */
export function newKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
