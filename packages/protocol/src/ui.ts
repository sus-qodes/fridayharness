/**
 * Wire types of the interface's own routes (plan M9, `docs/frontend/PLAN.md` §5). Types only: the
 * daemon builds these from its views, and the browser bundle imports them with `import type`.
 */
import type {
  AgentView,
  FileReservationView,
  GoalView,
  HarnessView,
  IntegrationView,
  PlanTaskView,
  PlanVersionView,
  RunView,
  TaskView,
  VerificationView,
} from './api.js';
import type { InboxItem } from './methods.js';

/** `POST …/ui/login-codes`: a one-time link that signs a browser in (plan §5.2). */
export interface UiLoginCode {
  url: string;
  /** The user-only redirect file the browser opens instead of the link (never on a command line). */
  redirect_file: string | null;
  expires_at: string;
}

/** `POST /ui/session`: the UI session a login code is exchanged for. */
export interface UiSession {
  token: string;
  expires_at: string;
  project_id: string;
}

/** Pause, resume and halt (plan §5.5). */
export interface ControlState {
  paused: boolean;
  reason: string | null;
  changed_at: string | null;
  changed_by: string | null;
  halted_at: string | null;
}

/**
 * One attempt a pause or a halt stopped. `stop: 'sent'` is not "stopped": a spawned host stops
 * when its adapter takes the cancel; an attached session cannot be stopped (`not_possible`) and is
 * held by the pause instead.
 */
export interface ControlTaskStop {
  task_id: string;
  preserved_ref: string | null;
  host: 'spawned' | 'attached' | 'none';
  stop: 'sent' | 'not_possible' | 'none';
}

/** The answer of `control/pause`, `control/resume` and `control/halt`. */
export interface ControlResult {
  control: ControlState;
  tasks: ControlTaskStop[];
  operations_stopped: number;
}

export type HaltResult = ControlResult;

/** `POST …/tasks/:tid/continue` (plan §5.6). */
export interface ContinueResult {
  continued: boolean;
  reason: string | null;
  task: TaskView;
}

/** An approval row as stored, plus whether its expiry has passed. */
export interface ApprovalRow {
  approval_id: string;
  project_id: string;
  task_id: string | null;
  run_id: string | null;
  requested_by_kind: string;
  requested_by_id: string;
  capability: string;
  target: string | null;
  purpose: string | null;
  risk: 'low' | 'medium' | 'high' | null;
  status: 'pending' | 'granted' | 'denied' | 'used' | 'revoked';
  decided_by_kind: string | null;
  decided_by_id: string | null;
  decided_at: string | null;
  expires_at: string | null;
  created_at: string;
  reuse: 'once' | 'run' | 'task';
  policy_version: string | null;
  uses: number;
  last_used_at: string | null;
  note: string | null;
  decided_via: string | null;
  expired: boolean;
}

/**
 * The kinds of question Friday raises itself (plan FD-21). `null` is an agent's own question
 * (`friday_ask_human`). Answering most system kinds only records text: the interface acts on them
 * through the routes that do the work.
 */
export type EscalationKind =
  | 'recovery_needed'
  | 'routing_blocked'
  | 'routing_violated'
  | 'integration_conflict'
  | 'integration_failed'
  | 'unanswered_request'
  | 'ambiguous_intent'
  | 'repeated_failures'
  | 'replan_limit'
  | 'planner_unavailable'
  | 'invalid_plan'
  | 'budget_exceeded'
  | 'plan_rejected'
  | 'action_failed'
  | (string & {});

/** An escalation ("a question for a human") with its JSON columns decoded. */
export interface EscalationView {
  escalation_id: string;
  project_id: string;
  task_id: string | null;
  run_id: string | null;
  goal_id: string | null;
  kind: EscalationKind | null;
  question: string;
  status: 'pending' | 'answered';
  answer: string | null;
  requested_by_id: string;
  requested_by_kind: string;
  created_at: string;
  answered_at: string | null;
  options: string[] | null;
  /** Usually `{blocked, why, proposed_action, evidence}`; free-form for system kinds. */
  details: Record<string, unknown> | null;
}

/** A plan task as the live version shows it: its current status and agent. */
export type LivePlanTask = PlanTaskView & {
  status: string | null;
  waiting_reason: string | null;
  agent_key: string | null;
  reserved_for_agent_key: string | null;
};

export type LivePlanVersion = Omit<PlanVersionView, 'tasks'> & { tasks: LivePlanTask[] };

/** The Master Brain's state as the interface needs it. */
export interface BrainChoice {
  model: string;
  provider: string;
}

export interface BrainCatalogEntry {
  model: string;
  connections: {
    provider: string;
    label: string;
    ready: boolean;
    reason: string | null;
    /** Using it costs money per call (a key). Absent from a Friday older than 2026-12-05. */
    metered?: boolean;
  }[];
}

/**
 * One way to reach a tool on this PC, as `friday hosts scan` reports it before a project is open.
 * Several rows can belong to one tool (`tool`): Claude Code and an Anthropic key are both Claude.
 */
export interface PcConnection {
  /** The row's id; the ids a person turned off in PC setup are these. */
  id: string;
  label: string;
  status: 'ready' | 'unverified' | 'setup' | 'project' | 'detected' | 'missing';
  detail: string;
  /** The tool the row belongs to (`claude`, `codex`, `antigravity`, `cursor`, ..., `local`). */
  tool: string;
  tool_label: string;
  /** `managed`: a tool Friday starts itself; `editor`: one its person opens; `api`: a key; `local`: a model server here. */
  kind: 'managed' | 'editor' | 'api' | 'local';
  capabilities: ('plan' | 'managed_worker' | 'attach_editor')[];
  /** Using it costs money per call. Finding it gives no leave to spend. */
  metered: boolean;
  /** The company that receives project context through it; null when nothing leaves this PC. */
  provider: string | null;
}

/**
 * What a person chose to happen when a type of task's primary reaches its quota: the next suitable
 * route Friday finds, nothing until the primary is back, or one route they named.
 */
export type WorkerFallbackChoice =
  | { mode: 'auto' }
  | { mode: 'wait' }
  | { mode: 'route'; model: string; connection: string };

/** A route a person can name as the fallback of a type of task. */
export interface WorkerFallbackOption {
  model: string;
  model_label: string;
  connection: string;
  connection_label: string;
  /** Present and true: work on this route is charged per use (a tool signed in with a key). */
  metered?: boolean;
}

/** What follows a primary that reached its quota. `none` is shown as "No fallback available". */
export type WorkerFallback =
  | (WorkerFallbackOption & {
      kind: 'route';
      effort: 'low' | 'medium' | 'high' | null;
      effort_host_controlled: boolean;
      reason: string;
    })
  | { kind: 'wait' }
  | { kind: 'none'; reason: string };

export interface WorkerRoutingPreview {
  role: string;
  label: string;
  model: string | null;
  connection: string | null;
  effort: 'low' | 'medium' | 'high' | null;
  /** The tool sets the effort itself: show "Set in editor" in place of one. */
  effort_host_controlled: boolean;
  reason: string;
  /** The primary's partner ("Fallback on quota"), resolved as execution resolves it. */
  fallback: WorkerFallback;
  /** The routes a person can name as the fallback now. */
  fallback_options: WorkerFallbackOption[];
  /** The person's own choices; a null `fallback` is "Automatic". */
  personal: {
    model: string | null;
    effort: 'low' | 'medium' | 'high' | null;
    fallback: WorkerFallbackChoice | null;
  } | null;
}

export type ProjectIndexProgress =
  | { phase: 'listing' | 'resolving'; files: number }
  | { phase: 'reading'; done: number; total: number; parsed: number; cached: number; unchanged: number }
  | { phase: 'done'; files: number; edges: number; symbols: number; skipped: number; ms: number };

export type ProjectSetupState = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface ProjectIndexStep {
  status: ProjectSetupState;
  lines: string[];
  started_at: string | null;
  finished_at: string | null;
  stats: { files: number; edges: number; symbols: number; skipped: number; ms: number } | null;
  tree_hash: string | null;
  source_version?: string;
  reason: string | null;
  progress?: ProjectIndexProgress | null;
}

export interface ProjectSetupView {
  state: ProjectSetupState;
  graph: ProjectIndexStep | null;
  indexing_enabled: boolean;
  intent: { state: 'none' | 'approved' | 'proposed'; version: number | null; planner_available: boolean };
  draft: { status: string; result: string | null } | null;
  workspace?: {
    has_git: boolean;
    branch: string | null;
    has_commit: boolean;
    worktrees_mode: 'per_task' | 'off';
    restart_for_worktrees: boolean;
    checks: string[];
    suggested_checks: string[];
    has_memory: boolean;
  };
}

export interface BrainStatusView {
  provider: string;
  model: string;
  remote: boolean;
  allow_remote: boolean;
  approved_here: boolean;
  endpoint: string | null;
  ignored_base_url: string | null;
  key: 'stored' | 'environment' | 'missing' | 'not needed';
  planner_available: boolean;
  reason: string | null;
  auto_approve: boolean;
  escalate_after_failures: number;
  max_replans: number;
  /** Null when the planner costs nothing (a model on this machine): no budget applies. */
  daily_budget_usd: number | null;
  spent_today_usd: number;
  cursor: number;
  head: number;
  /**
   * How planning is chosen (2026-11-17); absent from an older daemon. `here`: this machine's own
   * choice, or null; `project`: `master_brain.provider` of config.yaml; `wanted`: the one of the two
   * that counts. The planner runs `provider`, which it read when Friday started: while `wanted`
   * differs, a restart is needed.
   */
  choice?: { here: string | null; project: string; wanted: string };
  /**
   * The planner's model (2026-11-17); absent from an older daemon. `here`: the model this machine
   * chose, or null; `project`: `master_brain.model` as config.yaml has it (`auto` is Friday's
   * default); `applies`: the planner is one a person pays for from their own account (through
   * Claude Code or an Anthropic key), so a choice made here is the one used. `model` is what runs.
   */
  model_choice?: { here: string | null; project: string; applies: boolean };
  /**
   * What planning through Claude Code needs, read now; absent from an older daemon. `found`:
   * Friday knows where Claude Code is (looked for when Friday started); `allowed`: the project
   * allows it (`providers.claude-code.allow_remote`); `approved`: this machine approved its
   * spending; `project_budget_usd`: the project's own daily limit, which a person's cannot exceed.
   */
  claude_code?: { found: boolean; allowed: boolean; approved: boolean; project_budget_usd: number };
  /**
   * config.yaml asks for plans to start without a person's approval (2026-11-17); absent from an
   * older daemon. With `auto_approve` false, this clone has not trusted it yet.
   */
  auto_approve_requested?: boolean;
  /**
   * What the running planner may spend a day (2026-11-17); absent from an older daemon.
   * `provider`: whose spending it is (`anthropic` or `claude-code`); `approved`: this machine
   * allowed it; `yours_usd`: the limit this machine set with that (null: the project's);
   * `project_usd`: the project's own. The lower of the two holds (`daily_budget_usd`).
   */
  spending?: { provider: string; approved: boolean; yours_usd: number | null; project_usd: number };
  /**
   * Every way to plan this machine can choose, with where each stands now (2026-11-23); absent
   * from an older daemon. Until then the interface offered Claude only.
   */
  planners?: PlannerOptionView[];
  brain_choice?: { saved: BrainChoice | null; source: 'project' | 'personal' | 'pc'; restart_required: boolean };
  /**
   * For a running planner held to requests a day (no price is known for it): the limit in force,
   * how many requests were sent today, this machine's own limit (null: the project's) and the
   * project's. Null for a planner held to dollars, or to nothing.
   */
  requests?: { limit: number; today: number; yours: number | null; project: number } | null;
}

/** One way to plan, as the interface offers it (`BrainStatusView.planners`). */
export interface PlannerOptionView {
  /** `claude-code`, `codex`, `anthropic`, `openai`, `gemini`, `deepseek`, `openrouter`, `local`, `none`. */
  id: string;
  /**
   * `program`: a coding app installed here, signed in as it already is; `key`: a service reached
   * with the person's own key; `local`: a model on this machine; `none`: the person writes plans.
   */
  kind: 'program' | 'key' | 'local' | 'none';
  /** Its name for a person: "Codex", "OpenAI". */
  label: string;
  /** For `program`: whether Friday found it when it started. Null otherwise. */
  found: boolean | null;
  /** Requests leave this machine, so the project must allow it and this machine approve it. */
  remote: boolean;
  /** The project allows it (`providers.<id>.allow_remote`); true where nothing leaves the machine. */
  allowed: boolean;
  /** This machine approved it; true where nothing leaves the machine. */
  approved: boolean;
  /** Whether a key is stored; never the key. */
  key: 'stored' | 'environment' | 'missing' | 'not needed';
  /** The model this machine chose for it; null: its own default, or none chosen yet. */
  model: string | null;
  /** It cannot plan until a model is named (a key service, a model on this machine). */
  needs_model: boolean;
  /** No price is known for it: held to requests a day (`project_calls`), not dollars. */
  unpriced: boolean;
  /** The project's own daily limits; null where none applies. */
  project_budget_usd: number | null;
  project_calls: number | null;
  /**
   * Where its requests go, when Friday names the address: a key service's own, or the model
   * server's on this machine (one set here, else the project's). Null otherwise.
   */
  endpoint: string | null;
}

/** An open Master Brain job; `calling` while a model request is in flight (the mascot thinks). */
export interface BrainJobView {
  job_id: string;
  kind: string;
  status: 'pending' | 'waiting' | 'calling' | string;
  goal_id: string | null;
}

/** Whether an attached Antigravity (or Codex) session can take a Friday task. */
export type AntigravityReadiness =
  | { code: 'ready' }
  | {
      code:
        | 'missing_receipt'
        | 'pending_registration'
        | 'tools_missing'
        | 'stale_session'
        | 'policy_blocked'
        | 'disconnected'
        | 'shadow';
      reason: string;
    };

/** Standalone launcher receipt & project config status (distinct from any live session's readiness). */
export interface AntigravitySetupStatus {
  configured: boolean;
  receipt: 'ok' | 'missing' | 'other_copy';
  reason: string | null;
}

/** A harness with the fields only its own record carries. */
export type HarnessEntry = HarnessView & {
  shadow: boolean;
  requested_agent_key: string | null;
  observed_model: string | null;
  host_cwd: string | null;
  antigravity_readiness?: AntigravityReadiness | undefined;
};

/** The last usage a host reported for a run (Claude Code in spawn mode reports it). */
export interface UsageView {
  cost_usd: number | null;
  /**
   * The whole prompt the model read, the cached part included, counted the same way for every
   * host (`promptTokens`, 2026-11-18); before, Claude Code's figure left the cache out.
   */
  input_tokens: number | null;
  output_tokens: number | null;
  at: string;
}

/** See `SnapshotTask.attention`. */
export interface TaskAttention {
  kind: 'stopped' | 'asking';
  at: string;
  /** `stopped`: the host's word for how the turn ended (`model_stop`, `error`, …); null when it does not say. */
  reason?: string | null;
  /** `stopped`: the host's error text, credentials removed. */
  error?: string | null;
  /** `asking`: the tool and what it would act on, and Friday's rule in words. */
  tool?: string | null;
  target?: string | null;
  rule?: string | null;
}

/**
 * Why a task that has not started is not at work (2026-11-18): what it waits for, in words for a
 * person, and which kind of wait it is. Only `your_turn` is ended by the person prompting an agent
 * in its own window; the waiting list says "Your turn" for that one alone.
 */
export interface TaskWaits {
  code:
    | 'dependencies'
    | 'paused'
    | 'question'
    | 'agent_away'
    | 'agent_busy'
    | 'agent_not_ready'
    | 'your_turn'
    | 'shared_files'
    | 'own_copy'
    | 'worktree'
    | 'no_agent'
    // Friday is starting a worker for it, or could not and says what to do (2026-12-05).
    | 'worker_starting'
    | 'worker_blocked'
    // Its tool reached its quota and the task waits for it to be back ("Waiting for Claude Code: back at 3:00 pm").
    | 'quota_wait'
    | 'other';
  /**
   * Reads after "Not started yet: " for a task that never started; shown as a sentence of its own
   * (first letter raised) for one that started, or that waits for its tool's quota.
   */
  text: string;
}

/** Why a task went to its agent and runs on its model, in a person's words (2026-11-18). */
export interface TaskWhy {
  agent_key: string | null;
  /** "the best fit of the free agents", "you gave it this task"; null when not on record. */
  agent: string | null;
  model: string | null;
  /** "you chose it for every task (Settings → Models)", "Friday's choice for this kind of work". */
  model_reason: string | null;
}

/** A task as the board shows it. */
export type SnapshotTask = TaskView & {
  /** Why its agent and model, once it has had an attempt; absent from a daemon before 2026-11-18. */
  why?: TaskWhy | null;
  agent_key: string | null;
  /** WAITING: the reason of its latest `task.waiting` (what the agent needs). */
  waiting_note: string | null;
  /**
   * PROPOSED or READY: why it is not at work, in words for a person (`TaskWaits.text`), from the
   * state as it is now. Null when it is about to start.
   */
  delegation_note: string | null;
  /** The kind of wait `delegation_note` describes; absent from a daemon before 2026-11-18. */
  waits_for?: TaskWaits['code'] | null;
  /**
   * RUNNING, held by an agent its person runs (Antigravity, Claude Code in an editor): what that
   * agent last did when it is not working (2026-11-18). `stopped`: its turn ended and nothing
   * followed (it waits for its person there, or its host failed: `reason`, `error`). `asking`: a
   * rule of Friday's made its host ask the person in its own window (`tool`, `target`). Absent
   * while it works. Friday showed such a task as running, with nothing waiting for the person.
   */
  attention?: TaskAttention | null;
  /**
   * Tool calls its agents' hosts reported finished for it, completed or failed (`agent.event`
   * `tool.completed` and `tool.failed`), over every attempt. A call Friday refused never ran and
   * is not counted; Codex reports its commands and file changes only.
   */
  tool_calls: number;
};

/** A goal's tasks, counted over all of them (not only those the snapshot lists). */
export interface GoalProgressView {
  /** Every task of the goal except cancelled and abandoned ones. */
  total: number;
  completed: number;
}

/**
 * A completed goal's way into the person's branch (2026-11-17). `work`: where its tasks worked:
 * `branch` (on `friday/goal-<id>`, which Land merges), `folder` (in the project folder itself:
 * sessions attached from an editor, or worktrees off; nothing to land, the person commits), or
 * `mixed`. `landed`: the landing a person made from the interface, else null.
 */
/** Where a question a person asked stands (a goal of mode `ask`, 2026-11-18). */
export interface AnswerView {
  goal_id: string;
  question: string;
  /**
   * `waiting`: no agent has taken it yet. `answering`: one is at work. `ready`: the answer is
   * here. `failed`: the attempt ended without one. `cancelled`.
   */
  state: 'waiting' | 'answering' | 'ready' | 'failed' | 'cancelled';
  task_id: string | null;
  agent_key: string | null;
  /** One sentence about the answer, as the agent put it. */
  summary: string | null;
  /** The beginning of the answer, for lists and notices. */
  preview: string | null;
  /** The whole answer: on `GET …/goals/:gid/answer` only, never on the board. */
  answer?: string | null;
  note: string | null;
  at: string | null;
  /** Whether the person opened it. */
  read: boolean;
}

export interface GoalLandingView {
  work: 'branch' | 'folder' | 'mixed';
  landed: { into: string; at: string } | null;
}

/**
 * What keeps a host, or one of its models, from being given work now (2026-11-17), from the
 * readiness evidence: `sign_in`, the host said it is not signed in, which stays until a person says
 * it is (or starts its agent again); `benched`, it failed in a way that passes (a rate or usage
 * limit, a crash), and is tried again after `until`.
 */
export interface HostBlockView {
  host: string;
  model: string | null;
  kind: 'sign_in' | 'benched';
  /** What the host said, shortened, without credentials. */
  detail: string | null;
  since: string;
  until: string | null;
}

/**
 * `GET …/folder/push`: what pushing the project folder's branch would do now (2026-12-10). It
 * changes nothing and reaches no remote: what the remote has is what the folder last knew of it.
 */
export interface PushPlanView {
  /**
   * `ready`: there are commits to push. `up_to_date`: the remote branch has them all. `no_remote`:
   * the project has no remote. `blocked`: something is in the way (`reason`).
   */
  state: 'ready' | 'up_to_date' | 'no_remote' | 'blocked';
  /** Why not `ready`, in words a person can act on. */
  reason: string | null;
  /** The branch the project folder has checked out; null on a detached HEAD. */
  branch: string | null;
  /** The commit at its tip: a push names it, and is refused when the branch has moved since. */
  head: string | null;
  remote: string | null;
  /** The branch on the remote, by its short name. */
  remote_branch: string | null;
  /** Where the remote is (host and path), without the sign-in details its URL may carry. */
  remote_url: string | null;
  /** The branch was never pushed: this push creates it on the remote and makes it the upstream. */
  sets_upstream: boolean;
  /** How many commits would go, the person's own among them. */
  commits: number;
  /** The first lines of the newest of them; ten at most. */
  subjects: string[];
}

/** `GET …/goals/:gid/land`: what Land would do now; it changes nothing. */
export interface LandPlanView {
  goal_id: string;
  branch: string;
  /** The branch the project folder has checked out; null on a detached HEAD. */
  into: string | null;
  state: 'ready' | 'landed' | 'in_folder' | 'blocked' | 'not_completed';
  /** Why not `ready`, in words a person can act on. */
  reason: string | null;
  /** The files in the way (`blocked`), or the folder's uncommitted files (`in_folder`); 50 at most. */
  files: string[];
  commits: number;
  work: 'branch' | 'folder' | 'mixed';
  /**
   * Set on a `blocked` plan when what is in the way is uncommitted files the goal changes too
   * (2026-11-18): Land can set those aside first (`POST …/goals/:gid/land/set-aside`).
   */
  in_the_way?: {
    /** All of them (`files` lists fifty at most). */
    count: number;
    /** How many an agent's ended attempt at this goal left in the folder, and whose attempt. */
    left: number;
    left_by: string[];
    /** Agents working on some of them in the folder right now: they are not set aside meanwhile. */
    working: string[];
  };
  /** Files set aside at an earlier landing of this goal and not put back. */
  set_aside?: { ref: string; commit: string; count: number; files: string[]; into: string | null; at: string }[];
  /** Agents at work in the project folder now, on a plan that would merge (2026-11-18). */
  busy?: string[];
}

/** `POST …/goals/:gid/set-aside/restore`: what putting the set-aside files back did. */
export interface PutBackView {
  goal_id: string;
  restored: string[];
  /** Changed in the folder since: left as they are, and still kept. */
  skipped: string[];
  /** Could not be written (open in another program): still kept. */
  failed: string[];
}

/** An inbox item without its body (loaded when opened), with a short preview. */
export type SnapshotInboxItem = Omit<InboxItem, 'body'> & { preview: string };

export type SnapshotList =
  | 'goals'
  | 'tasks'
  | 'agents'
  | 'harnesses'
  | 'approvals'
  | 'escalations'
  | 'inbox'
  | 'reservations';

/**
 * What a running daemon did with a changed `config.yaml` (plan M11.2). The daemon reads the file
 * again when it changes and applies every key that is read where it is used; the keys captured
 * when Friday started keep their start values until a restart.
 */
export interface ConfigChanges {
  /** Changed keys in force now, applied without a restart (dotted: `scopes.frontend.write`). */
  applied: string[];
  /** Changed keys that keep their start values until Friday restarts (`daemon.port`). */
  restart_needed: string[];
  /** Why the file as it stands could not be applied (the settings in force are unchanged), else null. */
  error: string | null;
}

/** `GET …/ui/snapshot`: everything the board needs, consistent with `head` (plan §5.3). */
export interface UiSnapshot {
  /** The interface API version the daemon speaks; a mismatched page asks to be reloaded. */
  ui_api: number;
  head: number;
  generated_at: string;
  project: {
    project_id: string;
    name: string;
    root: string;
    port: number;
    daemon_version: string;
    /** A first Git commit is needed before tasks can get a worktree. */
    has_commit: boolean;
    worktrees_mode: string;
  };
  /**
   * `config.yaml` as Friday started with it (`loaded_hash`) and as it is now (`current_hash`; null
   * when unreadable), and what the daemon did with the difference. A key in `changes.restart_needed`,
   * or an `error`, shows the config banner, which names it; left out, the daemon does not read the
   * file again, and a changed file is only a changed hash.
   */
  config: { loaded_hash: string; current_hash: string | null; changes?: ConfigChanges };
  control: ControlState;
  /**
   * When finished work is put into the project (`landing.mode`): `mode` is what is in force on this
   * computer, `requested` what config.yaml asks for (not yet trusted when they differ). Absent from
   * an older daemon.
   */
  landing?: { mode: 'ask' | 'goal' | 'task'; requested: 'ask' | 'goal' | 'task' };
  verification: {
    checks: { name: string; kind: string; required: boolean }[];
    /** Automatic verification is in force: asked for in config.yaml and trusted on this clone. */
    auto_on_completion: boolean;
    /**
     * config.yaml asks for it (`verification.auto_on_completion: true`), in force or not: with
     * `auto_on_completion` false, this clone has not trusted it yet. Absent from an older daemon.
     */
    auto_requested?: boolean;
  };
  counts: Record<string, number>;
  goals: GoalView[];
  /**
   * Per listed goal: its progress over all its tasks, including those `tasks` leaves out (finished
   * more than a day ago, or past the list's cap).
   */
  goal_progress: Record<string, GoalProgressView>;
  /** What keeps hosts out of work now (a failed sign-in, a bench). Absent from an older daemon. */
  host_blocks?: HostBlockView[];
  /**
   * The tools turned off in this PC's setup: Friday gives none of them work, whoever is connected
   * with one. Absent from an older daemon.
   */
  hosts_off?: string[];
  /** Per completed goal: where its work is, and whether a person landed it. Absent from an older daemon. */
  goal_landing?: Record<string, GoalLandingView>;
  /** Per goal that is a question: where its answer stands. Absent from an older daemon. */
  answers?: Record<string, AnswerView>;
  plans: Record<string, { active: LivePlanVersion | null; proposed: LivePlanVersion | null }>;
  tasks: SnapshotTask[];
  runs: Record<string, RunView>;
  verifications: Record<string, VerificationView>;
  integrations: Record<string, IntegrationView>;
  /** Per run id. */
  usage: Record<string, UsageView>;
  agents: AgentView[];
  harnesses: HarnessEntry[];
  /** Machine receipt & project configuration status for Antigravity; independent of whether a live session is open. */
  antigravity_setup?: AntigravitySetupStatus | undefined;
  approvals: ApprovalRow[];
  escalations: EscalationView[];
  inbox: SnapshotInboxItem[];
  reservations: FileReservationView[];
  brain: BrainStatusView | null;
  brain_jobs: BrainJobView[];
  /**
   * How many memories agents recorded wait for a human's review (the Project memory drawer's
   * "Needs review"). The rail counts them as waiting for you.
   */
  memories_to_review: number;
  /**
   * The project's tracked files loosen Friday's defaults in a way this clone has not trusted:
   * nothing of it applies until the human trusts exactly that list (Settings → Policy). The rail
   * counts it as waiting for you.
   */
  policy_untrusted: boolean;
  truncated: Partial<Record<SnapshotList, boolean>>;
}

/** One changed file of a task or goal (plan §5.4). */
export interface TaskDiffFile {
  path: string;
  change: 'added' | 'modified' | 'deleted' | 'renamed';
  orig_path: string | null;
  committed: boolean;
  uncommitted: boolean;
  binary: boolean;
  too_large: boolean;
  /** Reached through a link or junction: never read. */
  link: boolean;
  /** A protected file (Friday's state, runtime files, secrets): never shown. */
  protected: boolean;
  before: string | null;
  after: string | null;
  /** Line counts (`?stat=1`); null for binary files or without stat. */
  added: number | null;
  removed: number | null;
}

export interface TaskDiff {
  task_id: string;
  source: 'worktree' | 'verified' | 'integrated' | 'none';
  root: string | null;
  base: string | null;
  files: TaskDiffFile[];
  truncated: boolean;
  notes: string[];
}

/** `GET …/goals/:gid/diff`: the goal branch against its merge base with the main checkout's HEAD. */
export interface GoalDiff {
  goal_id: string;
  source: 'goal';
  branch: string;
  head: string | null;
  merge_base: string | null;
  root: string;
  base: string | null;
  commits_ahead: { sha: string; subject: string; author: string; date: string }[];
  files: TaskDiffFile[];
  truncated: boolean;
  notes: string[];
}

/** The hosts the agent launcher can start (plan §5.9, M8b): each one's `friday harness run <host>`. */
export type AgentHostName = 'claude-code' | 'codex' | 'cursor' | 'gemini' | 'antigravity';

/** A coding host the agent launcher can start (plan §5.9). */
export interface AgentHost {
  host: AgentHostName;
  found: boolean;
  version: string | null;
  supported: boolean;
  path: string | null;
  reason: string | null;
  /**
   * How the host is signed in on this machine, read from its files and the environment, never by
   * starting it (2026-11-17): `subscription` (nothing is charged per attempt), `api_key` (use is
   * charged), `signed_in` (Friday cannot tell which), `none` (no sign-in found), `unknown` (kept
   * where Friday does not look). Absent for a host Friday does not read it of, and from an older daemon.
   */
  sign_in?: 'subscription' | 'api_key' | 'signed_in' | 'none' | 'unknown';
  /**
   * Antigravity (2026-12-02): the models it offers this person (`agy models`, which uses none of
   * their quota). Absent where they could not be read: not signed in, or offline.
   */
  models?: { id: string; label: string }[];
}

/** Options per host; routing chooses the model, among `models` when they are given. */
export interface AgentOptions {
  /** Claude Code, Codex and Antigravity. */
  effort?: string;
  /**
   * Antigravity (2026-12-02): the model its person chose from those `agy models` lists; left out,
   * Antigravity default.
   */
  model?: string;
  /** Antigravity: minutes of work one attempt may take before Friday stops it (45 when left out). */
  time_limit_minutes?: number;
  /** Claude Code and Codex: what the agent's work costs (plan M13.3); else its model's class. */
  cost_class?: 'free' | 'cheap' | 'standard';
  /** Claude Code and Codex: the only models routing may run for this agent (plan M13.3). */
  models?: string[];
  /**
   * Claude Code: a spending cap per attempt, in dollars; null for none. Left out, Friday decides
   * when the agent starts (2026-11-17): none for a subscription's sign-in, which is not charged
   * per attempt, else 5. (It was 1 for everyone, which stopped larger tasks half way.)
   */
  max_budget_usd?: number | null;
  /** Codex. */
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  windows_sandbox?: string;
  service_tier?: string;
}

export interface AgentLaunchRequest {
  host: AgentHostName;
  agent_key: string;
  role: string;
  options?: AgentOptions;
  /** Start this agent whenever Friday starts (plan FD-24). */
  autostart?: boolean;
}

export interface AgentProcess {
  agent_key: string;
  host: AgentHostName;
  role: string;
  pid: number | null;
  status: 'starting' | 'running' | 'stopping' | 'exited';
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  options: AgentOptions;
  log_tail: string[];
  /** Its harness registered as a shadow: another live session holds the agent key. */
  shadow: boolean;
}

/** A remembered agent of this project (plan FD-24). */
export interface AgentProfile {
  agent_key: string;
  host: AgentHostName;
  role: string;
  options: AgentOptions;
  autostart: boolean;
  updated_at: string;
}

export interface AgentProcessesView {
  processes: AgentProcess[];
  profiles: AgentProfile[];
}

/** One file `harness config claude-code` writes (plan §5.10). */
/**
 * Where a task could run if a person gave it to an agent now (`GET routing/explain/:tid`, 2026-11-17):
 * one per connected agent that may take work, for the "Run it on …" buttons of a task routing does
 * not let start.
 */
export interface RoutingOfferView {
  agent_key: string;
  /** The agent's host (`claude-code`, `codex`, `antigravity`, …). */
  host: string;
  /** `spawn`: Friday starts the work there. `attach`: the person takes it in their own session. */
  attach_mode: string;
  /** Not working on something else now. */
  free: boolean;
  /** It would not start there even so (a hard constraint, a host that is not ready). */
  blocked: boolean;
  /** The model it would run; null for the agent's own. */
  model: string | null;
  reason: string;
}

export interface ClaudeSetupChange {
  path: string;
  action: string;
  tracked: boolean;
  note: string | null;
  diff: string | null;
}

export interface ClaudeSetupPlan {
  agent_key: string;
  applied: boolean;
  changes: ClaudeSetupChange[];
  claude_code: { version: string; source: string; hook_level: string } | null;
}

export interface ClaudeSetupResult {
  plan: ClaudeSetupPlan;
  /** `harness doctor claude-code --quick --json`, or `{ error }` when it gave no answer. */
  doctor: {
    achieved?: string;
    checks?: { id: string; status: string; message?: string; fix?: string }[];
    error?: string;
    [key: string]: unknown;
  } | null;
}

/**
 * What `harness config antigravity` would change or changed: the files of an Antigravity its person
 * opens on the project. Friday starting Antigravity itself (spawn mode) needs none of them.
 */
export interface AntigravitySetupPlan {
  agent_key: string;
  applied: boolean;
  changes: ClaudeSetupChange[];
  /** What Friday found on this machine; null when it did not look. */
  antigravity: {
    cli: { binary: string; version: string | null } | null;
    app: { binary: string; version: string | null } | null;
    hook_level: string;
  } | null;
}

export interface AntigravitySetupResult {
  plan: AntigravitySetupPlan;
  /** `harness doctor antigravity --quick --json`, or `{ error }` when it gave no answer. */
  doctor: {
    achieved?: string;
    checks?: { id: string; status: string; message?: string; fix?: string }[];
    error?: string;
    [key: string]: unknown;
  } | null;
}

/**
 * `GET …/agent-setup/codex` (2026-12-03): `harness doctor codex --json` (or `{ error }`), and how
 * Codex is signed in on this computer (`AgentHost.sign_in`'s words), never by starting it.
 */
export interface CodexCheckResult {
  doctor: {
    achieved?: string;
    checks?: { id: string; status: string; message?: string; fix?: string }[];
    error?: string;
    [key: string]: unknown;
  } | null;
  sign_in: string | null;
}

/**
 * `GET|POST …/agent-setup/codex/connect` (2026-12-03): `harness config codex` previewed or written,
 * for a Codex its person opens, with the steps left to do in Codex.
 */
export interface CodexConnectPlan {
  agent_key: string;
  applied: boolean;
  changes: ClaudeSetupChange[];
  steps: string[];
}

/** `GET …/files?dir=`: one level of the tracked files (plan §5.11). */
export interface FilesListing {
  dir: string;
  entries: { name: string; path: string; kind: 'file' | 'dir'; files: number | null }[];
  truncated: boolean;
}

/** `POST …/files/match`: tracked files each glob matches. */
export interface GlobCounts {
  counts: Record<string, number>;
  total: number;
  truncated: boolean;
}
