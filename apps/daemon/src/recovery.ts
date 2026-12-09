import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  agentIdentity,
  changedBetween,
  commitsSince,
  commitTree,
  GitRoot,
  listRefs,
  parentOf,
  preserveCommit,
  preservedPrefix,
  resetWorktree,
  resolveCommit,
  restoredRef,
  runGit,
  snapshotWorktree,
  taskBranch,
} from '@friday/git';
import { matchesAny } from '@friday/policy';
import {
  type Actor,
  FridayError,
  isFridayError,
  type RecoveryAction,
  type RecoveryAssessment,
  type RunView,
  type TaskView,
} from '@friday/protocol';
import { connectionLabel, quotaPool } from '@friday/routing';
import type { ProjectRef } from '@friday/sdk';
import type { FridayState, QuotaDecision, QuotaFailure, QuotaRoute } from '@friday/state';
import type { Logger } from './log.js';
import { type ManagedWorkers, managedWorkers } from './not-started.js';
import { clockTime, type RoutingService, routingOf } from './routing.js';
import { elsewhereReason, missingCodeReason, type WorkspaceManager } from './workspaces.js';

const SYSTEM: Actor = { kind: 'system', id: 'friday' };
const ACTIVE = ['ASSIGNED', 'RUNNING', 'WAITING', 'HARNESS_LOST'];
const TERMINAL = ['COMPLETED', 'CANCELLED', 'ABANDONED'];

/** More unobserved files than this in a task's scope is a dependency folder, not an attempt's work. */
const MAX_SWEPT = 2000;

/** Whether a file was written or created at or after `since`; one that is gone was deleted, which nothing dates. */
function writtenSince(file: string, since: number): boolean {
  try {
    const s = statSync(file);
    return Math.max(s.mtimeMs, s.ctimeMs, s.birthtimeMs) >= since;
  } catch {
    return false;
  }
}

/** Whether two paths name one folder: as written, else by their real paths when both exist. */
function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (norm(a) === norm(b)) return true;
  try {
    return norm(realpathSync.native(a)) === norm(realpathSync.native(b));
  } catch {
    return false;
  }
}

/**
 * The paths a run's completion claim lists that `head` does not change since `base` (review M7.1
 * R05). A claim brought into this clone without the uncommitted work a backup recorded is judged
 * here on its branch alone, which must then hold what the claim describes. When the base is not
 * here, nothing can be shown to be here.
 */
async function claimedNotOn(root: string, run: RunView | undefined, base: string | null, head: string) {
  const claim = run?.claim as { changed_paths?: unknown } | null | undefined;
  if (!claim || !Array.isArray(claim.changed_paths)) return [];
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const claimed = claim.changed_paths
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .map((p) => (path.isAbsolute(p) && run?.execution_root ? path.relative(run.execution_root, p) : p))
    .map((p) => p.split(path.sep).join('/').replaceAll('\\', '/').replace(/^\.\//, ''));
  const changed = base ? await changedBetween(root, base, head).catch(() => null) : null;
  if (!changed) return claimed;
  const here = new Set(changed.map(fold));
  return [...new Set(claimed)].filter((p) => !here.has(fold(p))).sort();
}

/** Whether a process with this pid runs on this machine (EPERM: it does, as someone else's). */
export function processAlive(pid: number | null): boolean | null {
  if (!pid || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The question a task's quota stop asks its person (2026-12-05), when Friday does not move the task
 * by itself: kind `recovery_needed` with `details.reason` 'quota_exhausted', so the card of a
 * recovery decision shows it. Its two answers, by id; the answer recorded is the id, and
 * "Choose another worker" names the connection after a colon (`choose_worker:codex`).
 */
export const QUOTA_QUESTION_REASON = 'quota_exhausted';
export const QUOTA_OPTIONS = [
  { id: 'choose_worker', label: 'Choose another worker' },
  { id: 'wait', label: 'Wait' },
] as const;

/** What `ensureWorker` answers when nothing is wrong and the worker is only not there yet. */
const WORKER_ON_ITS_WAY = new Set(['stopping', 'not_ready', 'paused', 'question', 'worktree', 'worker_limit']);

/** A reason written to follow other words, as a sentence of its own: first letter raised, one full stop. */
function asSentence(text: string): string {
  const said = text.trim();
  const first = said.charAt(0).toUpperCase() + said.slice(1);
  return /[.!?…]$/.test(first) ? first : `${first}.`;
}

export interface RecoverySettings {
  maxRetries: number;
  maxSameErrorRetries: number;
  reconnectWindowMs: number;
}

/**
 * Recovery of lost and failed attempts (ADR-0026): an assessment of what is known, actions that
 * preserve the worktree's state before fencing and releasing the attempt, and an automatic sweep
 * with limits. Git runs here, never inside a state transaction.
 */
export class RecoveryManager {
  readonly #busy = new Set<string>();

  constructor(
    private readonly opts: {
      state: FridayState;
      project: ProjectRef;
      logger: Logger;
      settings: RecoverySettings;
      /** Process check; tests replace it. */
      alive?: (pid: number | null) => boolean | null;
      /** Rebuilds a task's worktree in this clone for a human's choice (review F16). */
      workspaces?: WorkspaceManager;
      /** Model routing, for the re-check of a fallback on quota; the state's own when left out. */
      routing?: RoutingService;
      /** The workers Friday starts by itself; the state's own board when left out. */
      workers?: ManagedWorkers;
    },
  ) {}

  /** Tasks whose quota stop is being handled: the sweep runs every second, and a transfer waits for a worker. */
  readonly #moving = new Set<string>();

  get #routing(): RoutingService | undefined {
    return this.opts.routing ?? routingOf(this.opts.state);
  }

  get #workers(): ManagedWorkers {
    return this.opts.workers ?? managedWorkers(this.opts.state);
  }

  private get pid() {
    return this.opts.project.project_id;
  }

  /** The commit kept of what an attempt changed in the project folder, under the task's preserved refs; null: nothing. */
  async #keepFolderWork(taskId: string, attempt: number, why: string, agentKey: string): Promise<string | null> {
    const { state, project, logger } = this.opts;
    const run = state.q.runs(taskId).at(-1);
    if (!run?.execution_root || run.branch_ref || !run.base_commit || !sameDir(run.execution_root, project.root)) {
      return null;
    }
    const root = run.execution_root;
    const seen = new Set(
      (run.observed_paths ?? [])
        .map((p) => (path.isAbsolute(p) ? path.relative(root, p) : p))
        .map((p) => p.split(path.sep).join('/').replaceAll('\\', '/').replace(/^\.\//, ''))
        .filter((p) => p && !p.startsWith('..')),
    );
    try {
      const git = await GitRoot.open(project.root);
      // What the attempt changed without a hook seeing it (2026-11-18): a command that wrote
      // files, a generator, an install. In the trial an agent left thirty-two files and its hooks
      // had seen a handful, so the next agent began without most of the work. Taken: files the
      // task may write that differ from the last commit and were written since the attempt began.
      // A change the person had there before it is theirs, and is not.
      const write = state.q.task(this.pid, taskId).scope?.write ?? [];
      const since = Date.parse(run.accepted_at ?? run.created_at);
      if (write.length && Number.isFinite(since)) {
        const more = (await git.status()).entries
          .filter((e) => e.kind !== 'ignored' && !seen.has(e.path) && matchesAny(e.path, write))
          .map((e) => e.path)
          .filter((p) => writtenSince(path.join(root, p), since));
        if (more.length <= MAX_SWEPT) for (const p of more) seen.add(p);
        else
          logger.warn('too many unobserved files in the task scope to keep them all', {
            task_id: taskId,
            files: more.length,
          });
      }
      const paths = [...seen];
      if (!paths.length) return null;
      const tree = await git.pathsTree(run.base_commit, paths);
      const was = (await runGit(project.root, ['rev-parse', `${run.base_commit}^{tree}`])).stdout.trim();
      if (tree === was) return null;
      const commit = await commitTree(
        project.root,
        tree,
        [run.base_commit],
        `Preserved work of ${taskId} in the project folder, attempt ${attempt}\n\n${why}`,
        agentIdentity(agentKey),
      );
      return await preserveCommit(project.root, preservedPrefix(taskId), `folder-attempt-${attempt}`, commit);
    } catch (e) {
      logger.warn('the work left in the project folder could not be kept', {
        task_id: taskId,
        message: (e as Error).message,
      });
      return null;
    }
  }

  async assess(taskId: string): Promise<RecoveryAssessment> {
    const { state, project, settings } = this.opts;
    const task = state.q.task(this.pid, taskId);
    const run = (task.current_run_id ? state.q.findRun(task.current_run_id) : undefined) ?? state.q.runs(taskId).at(-1);
    const harness = run ? state.q.findHarness(run.harness_id) : undefined;
    const reconnectUntil =
      harness?.status === 'DISCONNECTED' && harness.disconnected_at
        ? new Date(Date.parse(harness.disconnected_at) + settings.reconnectWindowMs).toISOString()
        : null;
    const alive = harness ? (this.opts.alive ?? processAlive)(harness.host_pid) : null;
    const workerStopped =
      harness?.attach_mode === 'spawn' && run?.status === 'ENDED' && state.workerStopped(this.pid, run.run_id);
    const lastEvent = run ? state.store.readByRef(this.pid, 'run', run.run_id).at(-1) : undefined;

    const tree = state.q.worktreeForTask(taskId);
    let worktree: RecoveryAssessment['worktree'] = null;
    // A worktree of another clone (a restored database) is only ever read from here (review F08).
    const elsewhere = tree ? !state.inThisClone(tree.path) : false;
    const branch = taskBranch(taskId);
    const branchHere = await resolveCommit(project.root, `refs/heads/${branch}`).catch(() => null);
    // A backup's record of the worktree's uncommitted work, restored into this clone (review F16).
    const restoredHere = await resolveCommit(project.root, restoredRef(taskId)).catch(() => null);
    // Earlier attempts worked on the task's branch, which this clone does not have (review F16).
    const missingCode =
      !branchHere && (elsewhere || state.q.runs(taskId).some((r) => r.branch_ref === branch))
        ? missingCodeReason(taskId)
        : null;
    // The last attempt worked in a checkout that is not this clone's, and no worktree record
    // covers it (a session in another clone's main checkout): its uncommitted changes are not here.
    const ranElsewhere =
      !tree &&
      run?.execution_root &&
      !sameDir(run.execution_root, project.root) &&
      !state.inThisClone(run.execution_root)
        ? run.execution_root
        : null;
    if (tree) {
      const exists = existsSync(tree.path);
      const git = exists ? await GitRoot.open(tree.path).catch(() => null) : null;
      const identity = git ? await git.identity().catch(() => null) : null;
      worktree = {
        path: tree.path,
        branch: tree.branch,
        exists,
        base_commit: tree.base_commit,
        head: identity?.head ?? null,
        commits_since_base: exists ? await commitsSince(tree.path, tree.base_commit).catch(() => null) : null,
        uncommitted: identity?.paths.slice(0, 50) ?? [],
        elsewhere,
        branch_here: elsewhere ? branchHere : null,
        restored_here: restoredHere,
      };
    }
    const errors = state.agentErrors(this.pid, taskId);
    const last = errors.at(-1) ?? null;
    const same = last === null ? 0 : errors.filter((e) => e === last).length;
    const attempts = state.q.attemptsOf(taskId).length;

    const nowMs = Date.parse(state.clock.now());
    const windowOpen = reconnectUntil !== null && Date.parse(reconnectUntil) > nowMs;
    const active = ACTIVE.includes(task.status);
    const lost =
      (task.status === 'HARNESS_LOST' && harness?.status === 'TERMINATED') ||
      (task.status === 'WAITING' && task.waiting_reason === 'agent_error');
    const exhausted = attempts > settings.maxRetries;
    const repeating = same > settings.maxSameErrorRetries;
    const whyHuman =
      elsewhere && tree
        ? elsewhereReason(taskId, tree.path, branchHere, restoredHere)
        : missingCode
          ? missingCode
          : ranElsewhere
            ? `its last attempt worked in ${ranElsewhere}, which is not a checkout of this clone, so changes it didn’t commit to a branch this clone has aren’t here. A backup doesn’t copy a main checkout. Continue in this clone as it is with "friday recover ${taskId} --action reassign"`
            : alive === true && !workerStopped
              ? `its agent’s process (pid ${harness?.host_pid}) is still running on this computer, so it may still be writing`
              : exhausted
                ? `it has had ${attempts} attempt(s), and recovery.max_retries is ${settings.maxRetries}`
                : repeating
                  ? `the same error repeated ${same} time(s): ${last}`
                  : null;
    // A task waiting in READY because its work is elsewhere is recovered by a human's choice too.
    const movable = active || ((elsewhere || missingCode !== null) && task.status === 'READY');
    // Work claimed, or verified and not yet integrated, in another clone: it is brought here as it is,
    // and its task keeps its state, to be verified or integrated here (review M7.1 R05).
    const settled =
      task.status === 'READY_FOR_VERIFICATION' ||
      (task.status === 'COMPLETED' &&
        state.awaitsIntegration(task) &&
        !['integrated', 'not_needed'].includes(state.q.latestIntegration(this.pid, taskId)?.status ?? ''));
    // Without the uncommitted work a backup recorded, a claim is brought over only when its branch
    // here holds what it lists: verification must judge the work the claim describes. Verified work
    // needs no such check, as integration accepts only the exact tree verified (ADR-0025).
    const notHere =
      elsewhere && task.status === 'READY_FOR_VERIFICATION' && branchHere && !restoredHere && tree
        ? await claimedNotOn(project.root, run, tree.base_commit, branchHere)
        : [];
    const next = task.status === 'COMPLETED' ? 'integrate it here ("friday integrate")' : 'verify it here';
    const fromBase = `the next attempt starts over in this clone from the task’s base, without the earlier attempts' work${restoredHere ? `, and the uncommitted work a backup recorded is kept as a preserved state` : ''}`;
    const options: RecoveryAssessment['options'] = [
      {
        action: 'reconnect',
        available: windowOpen,
        recommended: windowOpen,
        reason: windowOpen
          ? `the session may still come back and resume until ${reconnectUntil}`
          : 'no session is waiting to come back',
      },
      {
        action: 'reassign',
        available: movable && missingCode === null,
        recommended: active && lost && !windowOpen && whyHuman === null,
        reason: missingCode
          ? `this clone has no ${branch}. Restore a backup that holds it, or fetch it from a clone that has it, first`
          : elsewhere
            ? restoredHere
              ? `the next attempt continues in a worktree of this clone, from ${branch} with the uncommitted work a backup recorded`
              : `the next attempt continues from ${branch} in this clone, and uncommitted work in the other clone’s worktree isn’t included`
            : worktree?.exists
              ? 'the next attempt continues in the same worktree and branch, and uncommitted work is preserved first'
              : ranElsewhere
                ? `the next attempt works in this clone as it is, and changes that were only in ${ranElsewhere} aren’t included`
                : 'the task is queued again for the next agent. What this attempt changed in the project folder is saved first, and the next attempt continues from it',
      },
      {
        action: 'restart',
        available: elsewhere || missingCode ? movable : active && Boolean(worktree?.exists),
        recommended: false,
        reason: missingCode
          ? fromBase
          : elsewhere
            ? `the next attempt starts over in this clone, from the last commit of ${branch}${restoredHere ? ', and the uncommitted work a backup recorded is kept as a preserved state' : ''}`
            : 'the next attempt starts from the last commit, and uncommitted work is preserved first',
      },
      {
        action: 'rebind',
        available: elsewhere && settled && branchHere !== null && notHere.length === 0,
        recommended: elsewhere && settled && branchHere !== null && notHere.length === 0,
        reason: !elsewhere
          ? 'its work is in this clone already'
          : !settled
            ? 'only work claimed, or verified and not yet integrated, is brought here as it is. An attempt still under way is reassigned or restarted'
            : branchHere === null
              ? `this clone has no ${branch}. Restore a backup that holds it, or fetch it from the clone that has it, first`
              : notHere.length
                ? `the claim lists changes ${branch} does not hold here (${notHere.slice(0, 5).join(', ')}${notHere.length > 5 ? ` and ${notHere.length - 5} more` : ''}), and no backup’s record of its uncommitted work is here, so verifying it here would judge other code than the claim describes. Restore a backup that recorded that work. If it is lost, record it ("friday verify ${taskId} --result failed --note ...") and retry the task`
                : `its work is brought into a worktree of this clone from ${branch}${restoredHere ? ' with the uncommitted work a backup recorded' : ''}, and the task stays ${task.status}. Then ${next}`,
      },
      {
        action: 'needs_human',
        available: !TERMINAL.includes(task.status),
        recommended: active && lost && !windowOpen && whyHuman !== null,
        reason: whyHuman ?? 'you decide what happens next',
      },
      { action: 'cancel', available: !TERMINAL.includes(task.status), recommended: false, reason: 'stop the task' },
    ];
    return {
      task_id: taskId,
      task_status: task.status,
      waiting_reason: task.waiting_reason ?? null,
      attempts,
      run: run ? { run_id: run.run_id, attempt: run.attempt, status: run.status, outcome: run.outcome ?? null } : null,
      harness: harness
        ? {
            harness_id: harness.harness_id,
            status: harness.status,
            agent_key: run ? (state.q.findAgent(run.agent_id)?.agent_key ?? null) : null,
            last_heartbeat_at: harness.last_heartbeat_at ?? null,
            reconnect_until: reconnectUntil,
            host_pid: harness.host_pid ?? null,
            process_alive: alive,
          }
        : null,
      last_activity: lastEvent ? { type: lastEvent.type, at: lastEvent.occurred_at } : null,
      worktree,
      missing_code: missingCode,
      errors: { total: errors.length, same_as_last: same, last },
      preserved: await listRefs(project.root, preservedPrefix(taskId)).catch(() => []),
      options,
    };
  }

  /** Whether a recovery action is under way for the task (halt leaves such a task alone). */
  isBusy(taskId: string): boolean {
    return this.#busy.has(taskId);
  }

  /** Performs one recovery action, preserving the worktree's state first where work could be lost. */
  perform(
    taskId: string,
    action: Exclude<RecoveryAction, 'reconnect'>,
    actor: Actor,
    reason?: string,
  ): Promise<{ task: TaskView; preserved_ref: string | null; assessment: RecoveryAssessment }> {
    return this.#perform(taskId, action, actor, reason);
  }

  async #perform(
    taskId: string,
    action: Exclude<RecoveryAction, 'reconnect'>,
    actor: Actor,
    reason?: string,
    prepared?: { assessment: RecoveryAssessment; version: string },
  ): Promise<{ task: TaskView; preserved_ref: string | null; assessment: RecoveryAssessment }> {
    const { state, project, logger } = this.opts;
    if (this.#busy.has(taskId)) throw new FridayError('invalid_request', `${taskId} is being recovered already`);
    this.#busy.add(taskId);
    let ownership: ReturnType<FridayState['holdTaskRecovery']> | undefined;
    try {
      const version = prepared?.version ?? state.recoveryVersion(this.pid, taskId);
      const a = prepared?.assessment ?? (await this.assess(taskId));
      ownership = state.holdTaskRecovery(this.pid, taskId, version);
      const option = a.options.find((o) => o.action === action);
      if (!option?.available) {
        throw new FridayError(
          'invalid_request',
          `${action} is not possible for ${taskId} (${a.task_status}): ${option?.reason}`,
        );
      }
      const why = reason ?? option.reason;
      if (action === 'rebind') return await this.#rebind(taskId, a, actor, why);
      let preserved: string | null = null;
      let note: string | null = null;
      const moving = action === 'reassign' || action === 'restart';
      if (moving && (a.worktree?.elsewhere || a.missing_code)) {
        // Never written from this clone: the human's choice retires it here, and the next attempt
        // gets a worktree of this clone (review F08).
        const tree = state.q.worktreeForTask(taskId);
        const restored = a.worktree?.restored_here ?? (await resolveCommit(project.root, restoredRef(taskId)));
        // The work comes back into a worktree of this clone (reassign with a backup's record), or
        // the task starts over from its base when its branch is not here (restart): an explicit
        // choice, never taken for the earlier work (review F16).
        if ((action === 'reassign' && restored) || (action === 'restart' && a.missing_code)) {
          if (!this.opts.workspaces) throw new FridayError('invalid_request', 'task worktrees are not managed here');
          const rebuilt = await this.opts.workspaces.rebuild(taskId, actor, action === 'reassign' ? restored : null);
          note = rebuilt.note;
        }
        // A backup's record is used once; it stays as a preserved state of the task.
        if (restored) {
          preserved = await preserveCommit(project.root, preservedPrefix(taskId), 'restored', restored);
          await runGit(project.root, ['update-ref', '-d', restoredRef(taskId), restored]);
        }
        if (tree && !state.inThisClone(tree.path)) {
          state.releaseWorktree(
            this.pid,
            actor,
            tree.worktree_id,
            'released',
            `it belongs to another clone of the project; ${action} here: ${why}`,
          );
        }
        for (const e of state.q.escalations(this.pid, 'pending')) {
          if (e.task_id === taskId && e.kind === 'recovery_needed' && actor.kind === 'human') {
            state.answerEscalation(this.pid, actor, String(e.escalation_id), `${action}: ${why}`);
          }
        }
        if (a.task_status === 'READY') {
          state.recordObservation(
            this.pid,
            actor,
            'recovery.performed',
            { task_id: taskId, action, reason: why, preserved_ref: preserved, note },
            [{ kind: 'task', id: taskId }],
          );
          logger.info('task recovered', { task_id: taskId, action, reason: why, preserved_ref: preserved, note });
          return { task: state.q.task(this.pid, taskId), preserved_ref: preserved, assessment: a };
        }
      } else if (moving && a.worktree?.exists && a.worktree.uncommitted.length) {
        const commit = await snapshotWorktree(
          a.worktree.path,
          `Preserved work of ${taskId}, attempt ${a.run?.attempt ?? 0}\n\n${why}`,
          agentIdentity(a.harness?.agent_key ?? 'agent'),
        );
        if (commit) {
          preserved = await preserveCommit(
            project.root,
            preservedPrefix(taskId),
            `attempt-${a.run?.attempt ?? 0}`,
            commit,
          );
        }
      }
      // An attempt made in the project folder (a session its person runs there) that stopped
      // part-way (2026-11-17): the files Friday's hooks saw it change are saved as a commit of
      // their own, so the next attempt, in whatever folder, continues from them. The project
      // folder is not touched. Before, the half-done work was known to nobody.
      if (moving && !preserved && !a.worktree?.exists) {
        preserved = await this.#keepFolderWork(taskId, a.run?.attempt ?? 0, why, a.harness?.agent_key ?? 'agent');
      }
      if (action === 'restart' && a.worktree?.exists && !a.worktree.elsewhere) await resetWorktree(a.worktree.path);
      const task = state.recoverTask(this.pid, actor, taskId, action, {
        recovery_token: ownership.token,
        reason: why,
        preserved_ref: preserved,
        details: {
          attempts: a.attempts,
          harness: a.harness,
          worktree: a.worktree ? { ...a.worktree, uncommitted: a.worktree.uncommitted.length } : null,
          errors: a.errors,
          ...(note ? { note } : {}),
        },
      });
      logger.info('task recovered', { task_id: taskId, action, preserved_ref: preserved, reason: why, note });
      // A human acted on the task: its recovery question is settled, or the Master Brain would
      // keep skipping the task and the card would stay (plan M9 §5.7).
      // (`needs_human` is the action that asks it.)
      if (actor.kind === 'human' && action !== 'needs_human') {
        state.settleRecoveryQuestions(this.pid, actor, taskId, action);
      }
      return { task, preserved_ref: preserved, assessment: a };
    } finally {
      ownership?.release();
      this.#busy.delete(taskId);
    }
  }

  /**
   * Brings a task's claimed or verified work from another clone's worktree into one of this clone,
   * exactly as the backup recorded it, without changing the task's state (review M7.1 R05): the
   * task branch, with the uncommitted work on top, and the run that claimed it pointed there. The
   * task is then verified, or integrated, here. Another clone's checkout is never written.
   */
  async #rebind(
    taskId: string,
    a: RecoveryAssessment,
    actor: Actor,
    why: string,
  ): Promise<{ task: TaskView; preserved_ref: string | null; assessment: RecoveryAssessment }> {
    const { state, project, logger, workspaces } = this.opts;
    if (!workspaces) throw new FridayError('invalid_request', 'task worktrees are not managed here');
    const restored = a.worktree?.restored_here ?? null;
    // The exact work or nothing: a record whose branch moved since is not written onto other code.
    if (restored && (await parentOf(project.root, restored)) !== a.worktree?.branch_here) {
      throw new FridayError(
        'invalid_request',
        `${taskBranch(taskId)} moved since the backup recorded the uncommitted work of ${taskId}; its work cannot be brought here exactly. Compare ${restoredRef(taskId)} with the branch, then reassign or restart the task`,
      );
    }
    const foreign = state.q.worktreeForTask(taskId);
    const rebuilt = await workspaces.rebuild(taskId, actor, restored);
    // The run that claimed the work now works from here: verification judges it in this clone.
    const task = state.q.task(this.pid, taskId);
    const runId = task.current_run_id ?? state.q.runs(taskId).at(-1)?.run_id ?? null;
    if (runId) state.rebindRun(this.pid, actor, runId, rebuilt.worktree.path, why);
    let preserved: string | null = null;
    if (restored) {
      preserved = await preserveCommit(project.root, preservedPrefix(taskId), 'restored', restored);
      await runGit(project.root, ['update-ref', '-d', restoredRef(taskId), restored]);
    }
    if (foreign && !state.inThisClone(foreign.path)) {
      state.releaseWorktree(
        this.pid,
        actor,
        foreign.worktree_id,
        'released',
        `it belongs to another clone of the project; its work was brought into this clone: ${why}`,
      );
    }
    for (const e of state.q.escalations(this.pid, 'pending')) {
      if (e.task_id === taskId && e.kind === 'recovery_needed' && actor.kind === 'human') {
        state.answerEscalation(this.pid, actor, String(e.escalation_id), `rebind: ${why}`);
      }
    }
    state.recordObservation(
      this.pid,
      actor,
      'recovery.performed',
      { task_id: taskId, action: 'rebind', reason: why, preserved_ref: preserved, note: rebuilt.note },
      [{ kind: 'task', id: taskId }],
    );
    logger.info('task work brought into this clone', {
      task_id: taskId,
      path: rebuilt.worktree.path,
      status: task.status,
      preserved_ref: preserved,
    });
    return { task: state.q.task(this.pid, taskId), preserved_ref: preserved, assessment: a };
  }

  /**
   * Automatic recovery (ADR-0026 §5): attempts whose harness will not come back, or that ended in a
   * fatal agent error, are reassigned within the limits; otherwise a human is asked, once.
   */
  async sweep(): Promise<string[]> {
    const { state, logger } = this.opts;
    const done: string[] = [];
    // A task that moves after a quota and is free without having started there (a restart in
    // between, a reservation that ran out, a worker that declined) is taken up where it stood.
    for (const t of state.q.tasks(this.pid, { statuses: ['READY'] })) {
      if (this.#busy.has(t.task_id) || this.#moving.has(t.task_id)) continue;
      if (!state.quota.decisionOf(this.pid, t.task_id)) continue;
      try {
        const r = await this.#quota(t);
        if (r) done.push(r);
      } catch (e) {
        logger.warn('moving a task after a quota failed', { task_id: t.task_id, message: (e as Error).message });
      }
    }
    const candidates = state.q
      .tasks(this.pid, { statuses: ['HARNESS_LOST', 'WAITING'] })
      .filter((t) => t.status === 'HARNESS_LOST' || t.waiting_reason === 'agent_error');
    for (const t of candidates) {
      if (this.#busy.has(t.task_id) || this.#moving.has(t.task_id)) continue;
      if (t.status === 'HARNESS_LOST') {
        const h = t.assigned_harness_id ? state.q.findHarness(t.assigned_harness_id) : undefined;
        if (h && h.status !== 'TERMINATED') continue;
      }
      try {
        // A used-up quota is not retried like an error: the task moves to the route that was
        // shown for it, waits for its tool, or its person is asked (2026-12-05).
        const moved = await this.#quota(t);
        if (moved !== null) {
          if (moved) done.push(moved);
          continue;
        }
        const version = state.recoveryVersion(this.pid, t.task_id);
        const a = await this.assess(t.task_id);
        const pick = a.options.find((o) => o.recommended && (o.action === 'reassign' || o.action === 'needs_human'));
        if (!pick) continue;
        if (pick.action === 'needs_human' && this.#asked(t.task_id)) continue;
        if (pick.action === 'reassign') {
          const held = this.#heldAfterTransfer(t);
          if (held) {
            done.push(held);
            continue;
          }
        }
        await this.#perform(t.task_id, pick.action as 'reassign' | 'needs_human', SYSTEM, `automatic: ${pick.reason}`, {
          assessment: a,
          version,
        });
        done.push(`${t.task_id}: ${pick.action}`);
      } catch (e) {
        logger.warn('automatic recovery failed', { task_id: t.task_id, message: (e as Error).message });
      }
    }
    return done;
  }

  // ---------------------------------------------------------------- a used-up quota (2026-12-05)

  /**
   * What a task whose tool reached its quota does next. The pair frozen on the stopped attempt is
   * read and checked again now: a route that still holds takes the same task, in the same worktree,
   * once; "wait" holds it until the tool's reset; anything else asks its person, once. Each step is
   * a `quota.decided` event of the task, so a daemon that restarts in the middle goes on from the
   * step it reached, and nothing is done twice. Null: not a quota's business (the ordinary
   * recovery decides); '': nothing to do at this look.
   */
  async #quota(t: TaskView): Promise<string | null> {
    const { state } = this.opts;
    const id = t.task_id;
    const stopped = (t.status === 'WAITING' && t.waiting_reason === 'agent_error') || t.status === 'HARNESS_LOST';
    if (!stopped && t.status !== 'READY') return null;
    let decision = state.quota.decisionOf(this.pid, id);
    if (!decision) {
      if (t.status !== 'WAITING') return null;
      const failure = state.quota.failureOf(this.pid, id);
      if (!failure) return null;
      // The stopped attempt is reconciled first, so the task has one writer: its worker stopped.
      const stop = this.#stopOf(failure.run_id);
      if (stop === 'pending') return '';
      if (stop === 'unconfirmed') return null;
      decision = this.#decide(t, failure);
      if (decision.action === 'ask') return `${id}: quota question`;
      if (decision.action === 'wait') return `${id}: quota wait`;
    }
    this.#moving.add(id);
    try {
      for (let step = 0; step < 4; step += 1) {
        if (decision.action === 'route') return await this.#transfer(state.q.task(this.pid, id), decision);
        const next: QuotaDecision | string | null =
          decision.action === 'wait' ? this.#waited(t, decision) : this.#answered(t, decision);
        if (next === null || typeof next === 'string') return next;
        decision = next;
      }
      return '';
    } finally {
      this.#moving.delete(id);
    }
  }

  /**
   * Whether the worker of a stopped attempt is known to have stopped: it said so with its error
   * (a real quota report of a worker Friday started), its process is gone or unknown, or it
   * acknowledged Friday's word to stop (the test switch). `unconfirmed`: its process still runs and
   * nothing says it stopped, which the ordinary recovery puts to its person.
   */
  #stopOf(runId: string): 'stopped' | 'pending' | 'unconfirmed' {
    const { state } = this.opts;
    const run = state.q.findRun(runId);
    const harness = run ? state.q.findHarness(run.harness_id) : undefined;
    if (!run || !harness) return 'stopped';
    if ((this.opts.alive ?? processAlive)(harness.host_pid) !== true) return 'stopped';
    if (harness.attach_mode !== 'spawn') return 'unconfirmed';
    if (state.workerStopped(this.pid, runId)) return 'stopped';
    const cancel = state.cancelOf(runId);
    return cancel === 'confirmed' ? 'stopped' : cancel === 'pending' ? 'pending' : 'unconfirmed';
  }

  #record(d: Omit<QuotaDecision, 'at'>): QuotaDecision {
    const { state, logger } = this.opts;
    state.quota.record(this.pid, SYSTEM, d);
    logger.info('a task met a used-up quota', {
      task_id: d.task_id,
      action: d.action,
      host: d.host,
      to: d.to?.connection ?? null,
      reason: d.reason,
    });
    return state.quota.decisionOf(this.pid, d.task_id) ?? { ...d, at: state.clock.now() };
  }

  /** The first decision for a quota stop, from the pair frozen on the stopped attempt. */
  #decide(t: TaskView, failure: QuotaFailure): QuotaDecision {
    const { state } = this.opts;
    const id = t.task_id;
    const base = {
      task_id: id,
      run_id: failure.run_id,
      host: failure.host,
      until: failure.until,
      simulated: failure.simulated,
    };
    const frozen =
      state.q.routingDecisions(this.pid, { task_id: id }).find((d) => d.run_id === failure.run_id)?.quota_fallback ??
      null;
    if (frozen?.kind === 'wait') {
      // "Wait for primary" is not "try it for ever": a tool whose quota is out again each time the
      // task goes back to it (a weekly limit that names no reset is tried every half hour) would
      // start attempt after attempt. After as many as the recovery retries, its person is asked.
      const back = this.#resumedSinceAsked(id);
      if (back >= Math.max(1, this.opts.settings.maxRetries)) {
        const tool = connectionLabel(failure.host);
        return this.#ask(
          t,
          base,
          `This task went back to ${tool} ${back} times after waiting for it, and ${tool} reached its usage limit again each time.`,
        );
      }
      return this.#record({
        ...base,
        action: 'wait',
        to: null,
        by: 'person',
        reason: 'you chose to wait for the first agent',
      });
    }
    const routing = this.#routing;
    let why: string;
    if (state.quota.transferred(this.pid, id)) {
      why = 'It already moved to another agent once after a usage limit, and Friday moves a task only once by itself.';
    } else if (!frozen || !routing) {
      why = 'No fallback was on record for this attempt.';
    } else if (frozen.kind === 'none') {
      why = frozen.reason;
    } else {
      const check = routing.fallbackNow(id, { host: failure.host, model: failure.model }, frozen);
      if (check.ok) {
        return this.#record({
          ...base,
          action: 'route',
          to: check.route,
          by: 'pair',
          reason: `${connectionLabel(check.route.connection)} was the fallback shown for this task`,
        });
      }
      why = check.reason;
    }
    return this.#ask(t, base, why);
  }

  /** Asks the task's person, once: "Choose another worker" or "Wait". The work so far is kept as it is. */
  #ask(
    t: TaskView,
    base: Pick<QuotaDecision, 'task_id' | 'run_id' | 'host' | 'until' | 'simulated'>,
    why: string,
  ): QuotaDecision {
    const d = this.#record({ ...base, action: 'ask', to: null, by: 'pair', reason: why });
    this.#question(t, d);
    return d;
  }

  /** The quota questions asked about one stopped attempt of a task, oldest first. */
  #questions(taskId: string, runId: string) {
    return this.opts.state.q
      .escalations(this.pid, undefined, { task_id: taskId })
      .filter((e) => e.kind === 'recovery_needed')
      .map((e) => ({
        id: String(e.escalation_id),
        status: String(e.status),
        answer: e.answer === null || e.answer === undefined ? null : String(e.answer),
        answered_at: e.answered_at ? String(e.answered_at) : null,
        details: (() => {
          try {
            return (JSON.parse(String(e.details_json ?? 'null')) ?? {}) as Record<string, unknown>;
          } catch {
            return {} as Record<string, unknown>;
          }
        })(),
      }))
      .filter((e) => e.details.reason === QUOTA_QUESTION_REASON && e.details.run_id === runId);
  }

  #question(t: TaskView, d: QuotaDecision): void {
    const { state } = this.opts;
    if (this.#questions(t.task_id, d.run_id).some((q) => q.status === 'pending')) return;
    const now = state.clock.now();
    const tool = connectionLabel(d.host);
    const back = clockTime(d.until, now);
    const workers = this.#routing?.workerChoices(t.task_id, { host: d.host, model: null }) ?? [];
    const frozen =
      state.q.routingDecisions(this.pid, { task_id: t.task_id }).find((x) => x.run_id === d.run_id)?.quota_fallback ??
      null;
    state.raiseEscalation(this.pid, SYSTEM, {
      kind: 'recovery_needed',
      goal_id: t.goal_id ?? null,
      task_id: t.task_id,
      question: `${d.simulated ? 'Simulated: ' : ''}${tool} reached its usage limit while it worked on this task, and is back at ${back}. ${d.reason} The work so far is kept. Choose another agent to continue it now, or wait for ${tool}.`,
      options: QUOTA_OPTIONS.map((o) => o.label),
      details: {
        reason: QUOTA_QUESTION_REASON,
        run_id: d.run_id,
        host: d.host,
        host_label: tool,
        reset_at: d.until,
        simulated: d.simulated,
        why: d.reason,
        fallback: frozen,
        options: QUOTA_OPTIONS.map((o) => ({ ...o })),
        // The connections "Choose another worker" can name, each with the model it would run.
        workers,
      },
    });
  }

  /** How often the task went back to its own tool after a wait since its person was last asked. */
  #resumedSinceAsked(taskId: string): number {
    const all = this.opts.state.quota.decisions(this.pid, taskId);
    const since = all.slice(all.findLastIndex((d) => d.action === 'ask') + 1);
    return since.filter((d) => d.action === 'route' && d.by === 'reset').length;
  }

  /**
   * Why a connection takes no work now, in words for the task's person; null when it does. Its
   * quota is out (here or anywhere on this PC), it is set aside after it failed, it was seen signed
   * out or not startable, or it is turned off in this PC's setup.
   */
  #outNow(connection: string, model: string | null): string | null {
    const { state } = this.opts;
    const now = state.clock.now();
    const tool = connectionLabel(connection);
    const routing = this.#routing;
    const pool = routing?.quotaPools()[quotaPool(connection, model)];
    if (pool) return `${tool} reached its usage limit too, and is back at ${clockTime(pool.until, now)}.`;
    const a = state.readiness.assess(this.pid, connection, null, now);
    if (a.bench_until && Date.parse(a.bench_until) > Date.parse(now)) {
      const bench = a.stages.find((x) => x.stage === 'benched');
      return String(bench?.detail ?? '').startsWith('quota:')
        ? `${tool} reached its usage limit too, and is back at ${clockTime(a.bench_until, now)}.`
        : `${tool} stopped working, and Friday assigns it no work until ${clockTime(a.bench_until, now)}.`;
    }
    if (routing?.closedNow(connection, model) === 'setup.disabled') {
      return `${tool} is turned off in Friday’s setup on this computer.`;
    }
    // Something seen to fail, not something not seen yet: a worker that is only on its way (Friday
    // has just started, or is starting one) is not out.
    if (a.blocking?.status === 'failed') {
      return a.blocking.stage === 'authenticated'
        ? `${tool} isn’t signed in on this computer.`
        : `${tool} can’t take work on this computer now.`;
    }
    return null;
  }

  /** Whether a tool is still out now: benched in this project, or its quota is out on this PC. */
  #stillOut(host: string): boolean {
    const { state } = this.opts;
    const now = Date.parse(state.clock.now());
    const until = state.readiness.assess(this.pid, host, null).bench_until;
    if (until && Date.parse(until) > now) return true;
    return Boolean(this.#routing?.quotaPools()[quotaPool(host, null)]);
  }

  /**
   * The tool's reset has not come, or the tool is out by a newer word. A person who lifted the
   * tool's quota stop themselves ("Try again now") says it is back before the reset the host named.
   */
  #notBack(d: QuotaDecision): boolean {
    if (this.#stillOut(d.host)) return true;
    if (Date.parse(this.opts.state.clock.now()) >= Date.parse(d.until)) return false;
    const stop = this.opts.state.q
      .readinessEvidence(this.pid, { host: d.host, all: true })
      .find((e) => e.stage === 'benched' && e.status === 'failed' && String(e.detail ?? '').startsWith('quota:'));
    return !String(stop?.ended_reason ?? '').startsWith('cleared by');
  }

  /**
   * A task that waits for its tool: held as it stopped until the reset, then kept for that tool and
   * started on it again. One that is free already (its person answered "Wait" after it was
   * released) is kept for the tool at once, so nobody else takes it meanwhile.
   */
  #waited(t: TaskView, d: QuotaDecision): QuotaDecision | string {
    const { state } = this.opts;
    if (state.q.task(this.pid, t.task_id).status !== 'READY' && this.#notBack(d)) return '';
    const run = state.q.findRun(d.run_id);
    return this.#record({
      task_id: d.task_id,
      run_id: d.run_id,
      host: d.host,
      until: d.until,
      simulated: d.simulated,
      action: 'route',
      to: { connection: d.host, model: run?.model_observed ?? run?.model_requested ?? null, effort: null },
      by: 'reset',
      reason: `${connectionLabel(d.host)} is back`,
    });
  }

  /**
   * The person's answer to the quota question, acted on once: "Wait" holds the task until the
   * tool's reset, "Choose another worker" moves it to the connection they named (the first that is
   * not charged per use when they named none). Any other answer is asked again; a recovery action
   * its person ran from the recovery dialog stands as their choice.
   */
  #answered(t: TaskView, d: QuotaDecision): QuotaDecision | string | null {
    const all = this.#questions(t.task_id, d.run_id);
    const asked = all.find((q) => q.status === 'pending') ?? all.at(-1);
    if (asked?.status === 'pending') return '';
    // This round's question is not there (a restart between the decision and the question).
    if (!asked?.answered_at || Date.parse(asked.answered_at) < Date.parse(d.at)) {
      this.#question(t, d);
      return `${t.task_id}: quota question`;
    }
    const answer = (asked.answer ?? '').trim();
    const base = { task_id: d.task_id, run_id: d.run_id, host: d.host, until: d.until, simulated: d.simulated };
    if (/^recovery action /i.test(answer)) return null;
    if (/^wait\b/i.test(answer)) {
      return this.#record({ ...base, action: 'wait', to: null, by: 'person', reason: 'you chose to wait' });
    }
    const chosen = /^choose(?:[_ ]another)?(?:[_ ]worker)?\s*[:=]?\s*(.*)$/i.exec(answer);
    if (!chosen) return this.#ask(t, base, `Friday couldn’t read the answer “${answer.slice(0, 80)}”.`);
    const routing = this.#routing;
    const offers = routing?.workerChoices(t.task_id, { host: d.host, model: null }) ?? [];
    const name = (chosen[1] ?? '').trim().toLowerCase();
    const pick = name
      ? offers.find((o) => o.connection.toLowerCase() === name || o.connection_label.toLowerCase() === name)
      : (offers.find((o) => !o.metered) ?? null);
    const check =
      pick && routing
        ? routing.fallbackNow(t.task_id, { host: d.host, model: null }, pick, true)
        : { ok: false as const, reason: '' };
    if (!check.ok) {
      const why = name
        ? `${chosen[1]?.trim()} can’t take this task now.${check.reason ? ` ${check.reason}` : ''}`
        : 'No other agent can take this task now.';
      return this.#ask(t, base, why);
    }
    return this.#record({
      ...base,
      action: 'route',
      to: check.route,
      by: 'person',
      reason: `you chose ${connectionLabel(check.route.connection)}`,
    });
  }

  /** A live agent on a connection that can take a task: a free one Friday pushes work to first. */
  #agentOn(connection: string, prefer: string | null) {
    const { state } = this.opts;
    const now = state.clock.now();
    const found = state.q.agents(this.pid).flatMap((a) => {
      const h = a.harness_id ? state.q.findHarness(a.harness_id) : undefined;
      if (!h || a.shadow || h.shadow || h.vendor !== connection) return [];
      if (typeof h.capabilities?.pilot_task_id === 'string') return [];
      if (!state.q.isHarnessLive(h.harness_id, now) || state.enforcementGap(h) !== null) return [];
      const free = a.status === 'AVAILABLE' && !a.current_task_id;
      return [{ agent: a, spawn: h.attach_mode === 'spawn', free }];
    });
    const rank = (x: (typeof found)[number]) =>
      (x.spawn && x.free ? 0 : x.spawn ? 2 : 4) + (x.agent.agent_key === prefer ? 0 : 1);
    return found.sort((a, b) => rank(a) - rank(b))[0] ?? null;
  }

  /**
   * Moves the task to its route: a worker of that connection is there or started, the stopped
   * attempt is released with its work preserved, and the same task goes to that worker (or is
   * kept for it while it is busy). Routing lets it start on that connection only, so no step here
   * can send it anywhere else. When no worker of the route can be had, its person is asked.
   */
  async #transfer(t: TaskView, d: QuotaDecision): Promise<string> {
    const { state, logger } = this.opts;
    const id = t.task_id;
    const to = d.to as QuotaRoute;
    const tool = connectionLabel(to.connection);
    // Its person gave it to an agent themselves since: theirs is the newer choice, and stands.
    const theirs = (x: TaskView) => x.status === 'READY' && x.reserved_by === 'human';
    if (theirs(t)) return '';
    // Back on its own tool after a wait: not before that tool takes work again.
    if (d.by === 'reset' && this.#notBack(d)) return '';
    const base = { task_id: id, run_id: d.run_id, host: d.host, until: d.until, simulated: d.simulated };
    const asks = (why: string): string => {
      this.#ask(state.q.task(this.pid, id), base, why);
      return `${id}: quota question`;
    };
    // The route itself went out since it was chosen (its own quota, a sign-out, a failed start,
    // turned off in setup): holding the task for it would hold it for good, with no word to anyone.
    const out = this.#outNow(to.connection, to.model);
    if (out) return asks(d.by === 'reset' ? out : `${tool} was to continue this task. ${out}`);
    // Its worker was given the task and did not start it: asked once, not given it again each second.
    const runs = state.q.runs(id);
    const declined = runs
      .slice(runs.findIndex((r) => r.run_id === d.run_id) + 1)
      .some((r) => r.status === 'DECLINED' && r.outcome === 'declined' && (r.ended_at ?? r.created_at) >= d.at);
    if (declined) return asks(`${tool} was assigned this task and didn’t start it.`);
    const live = (key: string | null) => (key ? this.#agentOn(to.connection, key) : null);
    if (t.status === 'READY' && t.reserved_for_agent_key) {
      const holder = live(t.reserved_for_agent_key);
      // Kept for a worker of the route that is busy: it takes the task when it is free.
      if (holder?.agent.agent_key === t.reserved_for_agent_key && !(holder.spawn && holder.free)) return '';
    }
    // A route its person chose knowing it is charged per use (they named it as the fallback, or
    // picked it in the question) may be started for this task; Friday's own pick never is.
    const frozen = state.q
      .routingDecisions(this.pid, { task_id: id })
      .find((x) => x.run_id === d.run_id)?.quota_fallback;
    const named =
      d.by === 'person' ||
      (d.by === 'pair' && frozen?.kind === 'route' && frozen.connection === to.connection && frozen.metered === true);
    const ensured = await this.#workers.ensureWorker({
      taskId: id,
      harness: to.connection,
      ...(named ? { spendApproved: true } : {}),
    });
    const seat = this.#agentOn(to.connection, ensured.agent_key);
    if (!seat) {
      if (!ensured.blocked || WORKER_ON_ITS_WAY.has(ensured.blocked.code)) return '';
      return asks(
        ensured.blocked.code === 'no_launcher'
          ? `No ${tool} agent is connected, and this Friday starts none by itself.`
          : `${tool} couldn’t be started. ${asSentence(ensured.blocked.text)}`,
      );
    }
    let task = state.q.task(this.pid, id);
    if (task.status !== 'READY') {
      if (!ACTIVE.includes(task.status)) return '';
      const why =
        d.by === 'reset'
          ? `quota: ${tool} is back and continues from the work so far`
          : `quota: ${connectionLabel(d.host)} reached its usage limit, and ${tool} continues from the work so far`;
      await this.#perform(id, 'reassign', SYSTEM, why);
      task = state.q.task(this.pid, id);
    }
    if (task.status !== 'READY' || theirs(task)) return '';
    // Its route does not let it start on this worker, and nothing above says the tool is only out
    // for a while: its person decides, since no later look would find it any different.
    if (this.#routing?.fitFor(task, seat.agent.agent_id)?.blocked) return asks(`${tool} can’t take this task now.`);
    try {
      const r = state.delegateTask(this.pid, SYSTEM, id, {
        agent_key: seat.agent.agent_key,
        reason:
          d.by === 'reset'
            ? `${tool} is back after its usage limit`
            : `continues after ${connectionLabel(d.host)} reached its usage limit`,
        scores: [],
      });
      const how = r.mode !== 'assigned' ? 'kept' : d.by === 'reset' ? 'resume' : 'transfer';
      return `${id}: quota ${how} ${seat.agent.agent_key}`;
    } catch (e) {
      // Its route or its folder is not ready at this moment: looked at again at the next pass.
      if (isFridayError(e, 'routing_blocked') || isFridayError(e, 'worktree_required')) return '';
      logger.warn('a task could not be given to its fallback worker', { task_id: id, message: (e as Error).message });
      return '';
    }
  }

  /**
   * A task that moved once after a quota and stopped again, any way, while its own tool is still
   * out: the ordinary recovery would hand it to whoever is free, a third route. Its person is asked
   * instead. Null when that is not the case.
   */
  #heldAfterTransfer(t: TaskView): string | null {
    const { state } = this.opts;
    const moved = state.quota.decisions(this.pid, t.task_id).findLast((d) => d.action === 'route' && d.by !== 'reset');
    if (!moved || Date.parse(moved.until) <= Date.parse(state.clock.now())) return null;
    const run = state.q.runs(t.task_id).at(-1);
    if (!run || run.run_id === moved.run_id || state.quota.decisionOf(this.pid, t.task_id)) return null;
    this.#ask(
      t,
      { task_id: t.task_id, run_id: run.run_id, host: moved.host, until: moved.until, simulated: moved.simulated },
      `It already moved to ${connectionLabel(moved.to?.connection ?? '')} once, and that attempt stopped too.`,
    );
    return `${t.task_id}: quota question`;
  }

  /** A human was already asked about this task and has not answered. */
  #asked(taskId: string): boolean {
    return this.opts.state.q
      .escalations(this.pid, 'pending')
      .some((e) => e.task_id === taskId && e.kind === 'recovery_needed');
  }
}

/** What the quota test switch needs of the daemon; a `DaemonContext` is one. */
export interface QuotaContext {
  state: FridayState;
  project: ProjectRef;
  logger: Logger;
}

export interface SimulateQuotaInput {
  task_id?: string;
  host?: string;
  retry_after_s?: number;
}

export interface SimulateQuotaResult {
  /** A run was ended as a quota failure now. */
  applied: boolean;
  /** A one-shot waits for the next run accepted on `host`. */
  armed: boolean;
  task_id: string | null;
  run_id: string | null;
  host: string | null;
  text: string;
}

/**
 * The quota test switch (`POST debug/simulate-quota`, only with FRIDAY_DEBUG_FAULTS=1): with a
 * task it ends that task's active run as a quota failure now; with a host it arms a one-shot for
 * the next run accepted on that host. Same code path as a real quota report, marked simulated.
 */
export function simulateQuota(ctx: QuotaContext, input: SimulateQuotaInput): SimulateQuotaResult {
  const { state, project, logger } = ctx;
  const pid = project.project_id;
  const none = { applied: false, armed: false, task_id: input.task_id ?? null, run_id: null, host: input.host ?? null };
  const wait =
    typeof input.retry_after_s === 'number' && Number.isFinite(input.retry_after_s) && input.retry_after_s > 0
      ? { retry_after_s: Math.min(604_800, Math.round(input.retry_after_s)) }
      : {};
  if (input.task_id) {
    const task = state.q.findTask(pid, input.task_id);
    if (!task) return { ...none, text: `There is no task ${input.task_id} in this project.` };
    const r = state.simulateQuota(pid, { task_id: task.task_id, ...wait });
    if (!r) {
      return {
        ...none,
        text: `${task.task_id} has no attempt under way, so there is nothing to stop. Start it first, or arm the switch for a tool.`,
      };
    }
    logger.warn('a used-up quota was simulated', { task_id: task.task_id, run_id: r.run_id, host: r.host });
    return {
      applied: true,
      armed: false,
      task_id: task.task_id,
      run_id: r.run_id,
      host: r.host,
      text: `Simulated: ${connectionLabel(r.host)} reached its quota while it worked on ${task.task_id}. No real quota was used.`,
    };
  }
  if (input.host) {
    state.armQuota(input.host, wait);
    logger.warn('a used-up quota is armed', { host: input.host });
    const tool = connectionLabel(input.host);
    return {
      ...none,
      armed: true,
      task_id: null,
      text: `Simulated: the next task that starts on ${tool} stops as if ${tool} had reached its quota. No real quota is used.`,
    };
  }
  return { ...none, text: 'Name a task to stop now, or a tool to stop the next task on.' };
}
