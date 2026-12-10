import type { TaskView, TaskWaits } from '@friday/protocol';
import { connectionLabel } from '@friday/routing';
import type { FridayState, HarnessRecord } from '@friday/state';
import { clockTime, FROM_BEFORE_TEXT } from './routing.js';

/**
 * Why a task that has not started is not at work, said for a person (2026-11-18). The board showed
 * such a task with nothing, or with the coordinator's last note in its own words, which could be
 * out of date: in the trial the waiting list said "Your turn in Antigravity" for a task whose own
 * page said it was held for another task's files, and a goal's third task sat there with no word
 * at all. Computed from the state as it is now, each time the board is read.
 */

const short = (text: string, max = 60) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
};

/** What asking for a worker for a task came to (the agent launcher's `ensureWorker`). */
export interface EnsureWorkerInput {
  taskId: string;
  /** The host to start, when it is already decided (a quota transfer); otherwise routing's pick. */
  harness?: string;
  /**
   * Its person chose this host for the task knowing it is charged per use: they named it as the
   * fallback on quota, or picked it under "Choose another worker". Only then is a host signed in
   * with a key started; Friday never starts one by its own choice.
   */
  spendApproved?: boolean;
}
export interface EnsureWorkerResult {
  /** A worker was started by this call. */
  started: boolean;
  /** The worker started, or the one already there (or starting) that takes the task. */
  agent_key: string | null;
  /** Why none was started when one is needed: a code, and words for a person with what to do. */
  blocked: { code: string; text: string } | null;
}
/** How a task stands with the worker Friday starts for it. */
export type WorkerNote = { code: 'worker_starting' | 'worker_blocked'; text: string };

/**
 * The workers Friday starts by itself, as the daemon knows of them (2026-12-05). What starts them
 * is the agent launcher, which the CLI mounts because the daemon cannot import the adapters: it
 * registers here, so anything in the daemon can ask for a worker for a task, and it leaves a note
 * per task that the board reads ("Friday is starting Codex", or why it could not and what to do).
 * Kept in memory: a note is true of this run of the daemon only.
 */
export class ManagedWorkers {
  #starter: ((input: EnsureWorkerInput) => Promise<EnsureWorkerResult>) | null = null;
  #held: ((task: TaskView) => boolean) | null = null;
  readonly #notes = new Map<string, WorkerNote>();

  /**
   * The launcher says which tasks are left from before Friday started workers by itself in this
   * project (an upgraded project's tasks nobody took, or that an agent of the time held): nobody
   * sent those with a Friday that starts workers, so none is started for them and none Friday
   * pushes work to is given them, until their person acts on them. The answer takes it out again.
   */
  holdBack(held: (task: TaskView) => boolean): () => void {
    this.#held = held;
    return () => {
      if (this.#held === held) this.#held = null;
    };
  }

  /** Whether a task is such work, still untouched by its person. Never throws. */
  fromBefore(task: TaskView): boolean {
    try {
      return this.#held?.(task) ?? false;
    } catch {
      return false;
    }
  }

  /** The launcher mounts itself; the answer takes it out again (the daemon is stopping). */
  register(starter: (input: EnsureWorkerInput) => Promise<EnsureWorkerResult>): () => void {
    this.#starter = starter;
    return () => {
      if (this.#starter === starter) this.#starter = null;
    };
  }

  /** Whether something here starts workers by itself. */
  get active(): boolean {
    return this.#starter !== null;
  }

  /** Makes sure the worker a task needs is there, or says why it is not. Never throws. */
  async ensureWorker(input: EnsureWorkerInput): Promise<EnsureWorkerResult> {
    if (!this.#starter) {
      return {
        started: false,
        agent_key: null,
        blocked: { code: 'no_launcher', text: 'this Friday doesn’t start agents by itself' },
      };
    }
    try {
      return await this.#starter(input);
    } catch (e) {
      return {
        started: false,
        agent_key: null,
        blocked: { code: 'start_failed', text: `Friday couldn’t start an agent (${(e as Error).message})` },
      };
    }
  }

  /** The launcher says how a task stands with its worker; null takes the note away. */
  note(taskId: string, note: WorkerNote | null): void {
    if (note) this.#notes.set(taskId, { code: note.code, text: note.text });
    else this.#notes.delete(taskId);
  }

  noteFor(taskId: string): WorkerNote | null {
    return this.#notes.get(taskId) ?? null;
  }

  /** The tasks that carry a note (the launcher drops those of tasks that moved on). */
  noted(): string[] {
    return [...this.#notes.keys()];
  }
}

const boards = new WeakMap<FridayState, ManagedWorkers>();

/** The one board of a project's state: the daemon puts it on its context, the board reads it here. */
export function managedWorkers(state: FridayState): ManagedWorkers {
  let board = boards.get(state);
  if (!board) {
    board = new ManagedWorkers();
    boards.set(state, board);
  }
  return board;
}

export interface NotStartedFacts {
  paused: boolean;
  /** Tasks a pending question of Friday's is about: nothing is done with them until it is answered. */
  asked: ReadonlySet<string>;
  nowIso: string;
  liveHarnesses: ReadonlyMap<string, HarnessRecord>;
  /** The workers Friday starts by itself; left out, the board speaks as if nothing started any. */
  managed?: Pick<ManagedWorkers, 'active' | 'noteFor'> & Partial<Pick<ManagedWorkers, 'fromBefore'>>;
}

export function notStartedFacts(state: FridayState, projectId: string, nowMs: number): NotStartedFacts {
  const nowIso = new Date(nowMs).toISOString();
  const liveHarnesses = new Map<string, HarnessRecord>();
  for (const agent of state.q.agents(projectId)) {
    if (!agent.harness_id || agent.shadow || !state.q.isHarnessLive(agent.harness_id, nowIso)) continue;
    const harness = state.q.findHarness(agent.harness_id);
    if (harness) liveHarnesses.set(agent.agent_key, harness);
  }
  return {
    paused: state.q.control(projectId).paused,
    asked: new Set(
      state.q
        .escalations(projectId, 'pending')
        .filter((e) => e.kind === 'recovery_needed' || e.kind === 'routing_violated')
        .map((e) => String(e.task_id)),
    ),
    nowIso,
    liveHarnesses,
    managed: managedWorkers(state),
  };
}

/**
 * A task whose tool reached its quota (2026-12-05): it waits for that tool to be back ("Waiting
 * for Claude Code: back at 3:00 pm"), or it is on its way to the worker that continues it. Said for
 * a task that stopped as well as for one that is free again, since both are waiting, not failing.
 */
function quotaWait(state: FridayState, projectId: string, task: TaskView, facts: NotStartedFacts): TaskWaits | null {
  const stopped =
    (task.status === 'WAITING' && task.waiting_reason === 'agent_error') || task.status === 'HARNESS_LOST';
  if (!stopped && task.status !== 'READY') return null;
  const d = state.quota.decisionOf(projectId, task.task_id);
  if (!d) return null;
  // Its person is asked: the question says it.
  if (d.action === 'ask') return null;
  const tool = connectionLabel(d.host);
  const back = Date.parse(d.until) > Date.parse(facts.nowIso);
  if (d.action === 'wait' || (d.by === 'reset' && back)) {
    return {
      code: 'quota_wait',
      text: `Waiting for ${tool}. Its usage limit resets at ${clockTime(d.until, facts.nowIso)}.`,
    };
  }
  const note = facts.managed?.noteFor(task.task_id);
  if (note) return note;
  return {
    code: 'worker_starting',
    text:
      d.by === 'reset'
        ? `${tool} is back, and Friday is assigning this task to it again`
        : `${tool} reached its usage limit. ${connectionLabel(d.to?.connection ?? '')} is continuing this task`,
  };
}

export function whyNotStarted(
  state: FridayState,
  projectId: string,
  task: TaskView,
  facts: NotStartedFacts,
): TaskWaits | null {
  if (!facts.paused && !facts.asked.has(task.task_id)) {
    const quota = quotaWait(state, projectId, task, facts);
    if (quota) return quota;
  }
  if (task.status !== 'PROPOSED' && task.status !== 'READY') return null;
  const agentKeyOf = (id: string | null) => (id ? (state.q.findAgent(id)?.agent_key ?? null) : null);
  const named = (t: TaskView) => `“${short(t.summary)}”`;

  if (task.status === 'PROPOSED') {
    // What it depends on is not done, or done and not yet merged into the goal.
    const open = state.q
      .dependencies(task.task_id)
      .map((id) => state.q.findTask(projectId, id))
      .filter((d): d is TaskView => Boolean(d) && d?.status !== 'CANCELLED' && d?.status !== 'ABANDONED')
      .filter((d) => d.status !== 'COMPLETED' || !state.integratedWork(projectId, d.task_id));
    if (!open.length) return null;
    const how = (d: TaskView): string => {
      const who = agentKeyOf(d.assigned_agent_id);
      switch (d.status) {
        case 'COMPLETED':
          return 'finished, its changes are being merged';
        case 'ASSIGNED':
        case 'RUNNING':
          return who ? `${who} is working on it` : 'running';
        case 'WAITING':
          return who ? `${who} is waiting on it` : 'waiting';
        case 'READY_FOR_VERIFICATION':
        case 'VERIFYING':
          return 'checks are running';
        case 'FAILED':
        case 'REWORK':
          return 'retrying';
        case 'HARNESS_LOST':
          return 'interrupted';
        default:
          return 'not started';
      }
    };
    const listed = open.slice(0, 3).map((d) => `${named(d)} (${how(d)})`);
    const more = open.length > listed.length ? ` and ${open.length - listed.length} more` : '';
    return { code: 'dependencies', text: `waits for ${listed.join(', ')}${more}` };
  }

  if (facts.paused) return { code: 'paused', text: 'Friday is paused. Nothing new starts until you resume it.' };
  if (facts.asked.has(task.task_id)) {
    return { code: 'question', text: 'it needs your answer under “Needs input”' };
  }
  const key = task.reserved_for_agent_key;
  const blocks = key
    ? [state.worktreeBlock(task, facts.liveHarnesses.get(key))]
    : Array.from(facts.liveHarnesses.values(), (harness) => state.worktreeBlock(task, harness));
  const block = blocks.length ? (blocks.every(Boolean) ? blocks[0] : null) : state.worktreeBlock(task);
  if (block) return { code: 'worktree', text: block };
  if (key) {
    const agent = state.q.agents(projectId).find((a) => a.agent_key === key);
    const harness = agent?.harness_id ? state.q.findHarness(agent.harness_id) : undefined;
    const readiness = harness ? state.antigravityReadiness(harness, facts.nowIso) : undefined;
    if (readiness && readiness.code !== 'ready' && readiness.code !== 'disconnected') {
      return { code: 'agent_not_ready', text: `kept for ${key}. ${readiness.reason}` };
    }
    const live = Boolean(harness && state.q.isHarnessLive(harness.harness_id, facts.nowIso));
    if (!agent || !harness || !live) {
      // A worker Friday starts: it is on its way back, or Friday says why it is not.
      const note = facts.managed?.noteFor(task.task_id);
      if (note) return note;
      return {
        code: 'agent_away',
        text:
          harness && harness.attach_mode !== 'spawn'
            ? `kept for ${key}, which is not connected. Open its window again, or assign the task to another agent`
            : `kept for ${key}, which is not connected. Assign the task to another agent, or connect ${key} again`,
      };
    }
    if (agent.current_task_id && agent.current_task_id !== task.task_id) {
      const current = state.q.findTask(projectId, agent.current_task_id);
      return { code: 'agent_busy', text: `next for ${key}${current ? `, after ${named(current)}` : ''}` };
    }
    if (harness.attach_mode !== 'spawn') {
      return { code: 'your_turn', text: `kept for ${key}, which takes it when you prompt it in its window` };
    }
    // An agent Friday starts takes it at the coordinator's next pass: nothing to say.
    return null;
  }
  // Left from before Friday started workers by itself: nothing starts it until its person does.
  if (facts.managed?.fromBefore?.(task)) return { code: 'worker_blocked', text: FROM_BEFORE_TEXT };
  const last = state.q.assignments(task.task_id).at(-1);
  if (!last || last.agent_key) return null;
  const reason = String(last.reason ?? '');
  if (/^waits: its write scope overlaps/i.test(reason)) {
    // Who holds it up, when the coordinator's note names the task.
    const id = /for (task_[a-z0-9]+)\)/i.exec(reason)?.[1];
    const holder = id ? state.q.findTask(projectId, id) : undefined;
    const who = holder ? agentKeyOf(holder.assigned_agent_id) : null;
    return {
      code: 'shared_files',
      text: holder
        ? `waits for ${named(holder)}, because ${who ?? 'its agent'} is changing the same files in your project folder`
        : 'waits for a task that is changing the same files in the same folder',
    };
  }
  // Nobody could take it: what Friday is doing about a worker for it comes first.
  const note = /^waits: it shares files|^no available agent/i.test(reason)
    ? facts.managed?.noteFor(task.task_id)
    : null;
  if (note) return note;
  if (/^waits: it shares files/i.test(reason)) {
    return {
      code: 'own_copy',
      text: 'it shares files with a task that is running, so it goes to an agent that works in its own worktree, and none is free right now',
    };
  }
  if (/^no available agent/i.test(reason)) {
    const anyone = state.q
      .agents(projectId)
      .some((a) => a.harness_id && !a.shadow && state.q.isHarnessLive(a.harness_id, facts.nowIso));
    if (anyone) return { code: 'no_agent', text: 'no agent is free right now' };
    // Friday starts one by itself where it can (2026-12-05): nobody is sent to Agents for a worker.
    return facts.managed?.active
      ? { code: 'worker_starting', text: 'Friday is starting an agent for it' }
      : { code: 'no_agent', text: 'no agent is connected, and this Friday starts none by itself' };
  }
  return { code: 'other', text: short(reason.replace(/^waits:\s*/i, ''), 300) };
}
