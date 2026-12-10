import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { commitMessage, commitSubject, runGit } from '@friday/git';
import { type Actor, FridayError } from '@friday/protocol';
import type { ProjectRef } from '@friday/sdk';
import type { FridayState } from '@friday/state';
import {
  bringBack,
  folderWorkers,
  type InTheWay,
  listed,
  type SetAside,
  setAsides,
  type Taken,
  takeAside,
  whoseFiles,
} from './set-aside.js';

/** What landing a goal did, or why it did nothing. */
export interface LandResult {
  goal_id: string;
  /** `landed`: the branch was merged; `already`: there was nothing to bring. */
  status: 'landed' | 'already';
  branch: string;
  /** The person's branch it was merged into. */
  into: string;
  /** The checkout's HEAD after it. */
  head: string;
  fast_forward: boolean;
  /** Files that were in the way and were set aside first (`setAside`): where they are kept. */
  set_aside?: { ref: string; count: number };
}

/** Where a goal's finished work is: on its goal branch, in the project folder itself, or both. */
export type GoalWork = 'branch' | 'folder' | 'mixed';

/**
 * What "Land" would do for a goal, read before anyone clicks (2026-11-17): the branch it lands
 * into by name, and the one thing in the way when there is one, in words a person can act on.
 */
export interface LandPlan {
  goal_id: string;
  branch: string;
  /** The branch the project folder has checked out; null on a detached HEAD. */
  into: string | null;
  /**
   * `ready`: Land merges the goal branch. `landed`: the folder's branch already has it.
   * `in_folder`: the goal's work was made in the project folder itself (sessions attached from an
   * editor, or worktrees off), so there is nothing to land: the person reviews and commits it.
   * `blocked`: something in the folder is in the way (`reason`, `files`). `not_completed`.
   */
  state: 'ready' | 'landed' | 'in_folder' | 'blocked' | 'not_completed';
  reason: string | null;
  /** The files in the way (`blocked`), or the folder's uncommitted files (`in_folder`); 50 at most. */
  files: string[];
  /** Commits the goal branch has that the folder's branch does not. */
  commits: number;
  work: GoalWork;
  /**
   * Set on a `blocked` plan when what is in the way is uncommitted files the goal changes too
   * (2026-11-18): Land can set those aside first, and this says how many and whose they are.
   */
  in_the_way?: InTheWay;
  /** Files set aside at an earlier landing of this goal and not put back. */
  set_aside?: SetAside[];
  /**
   * Agents at work in the project folder now (2026-11-18), on a plan that would merge: landing
   * changes files under them. The person is told before Land, and landing by itself waits.
   */
  busy?: string[];
}

const MAX_REASON = 600;
const MAX_FILES = 50;
/** Longer than a slow hook or a large checkout needs; the desktop waits longer still (lib.rs). */
const MERGE_TIMEOUT_MS = 120_000;

/** The first lines git said, without its hints: what a person reads in the refusal. */
function said(text: string): string {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('hint:'))
    .join(' ')
    .slice(0, MAX_REASON);
}

/** A plan's reason, which is written to follow other words, as a sentence of its own. */
function sentence(reason: string | null): string {
  const text = (reason ?? '').trim();
  if (!text) return '';
  const first = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?…]$/.test(first) ? first : `${first}.`;
}

/**
 * Where a goal's completed tasks worked. A run without a branch worked in the project folder
 * itself: a session attached from an editor (Antigravity, Claude Code in VS Code), or any run with
 * `worktrees.mode: off`. Since 2026-11-17 the work of a session its person runs there is kept as a
 * commit and integrated, so it counts as on the branch; only work that was never integrated
 * (worktrees off, or verified before that) is in the folder alone.
 */
export function goalWork(state: FridayState, projectId: string, goalId: string): GoalWork {
  let folder = 0;
  let branch = 0;
  for (const t of state.q.goalTasks(projectId, goalId)) {
    if (t.status !== 'COMPLETED') continue;
    const run = state.q.runs(t.task_id).at(-1);
    if (!run) continue;
    if (run.branch_ref || state.q.latestIntegration(projectId, t.task_id)?.status === 'integrated') branch += 1;
    else folder += 1;
  }
  if (folder > 0 && branch > 0) return 'mixed';
  return folder > 0 ? 'folder' : 'branch';
}

export interface Entry {
  path: string;
  staged: boolean;
  untracked: boolean;
}

/** `git status --porcelain -z`, one entry per path (a rename's old path is dropped). */
export async function folderStatus(root: string): Promise<Entry[]> {
  const out = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], {
    okCodes: [128],
  });
  const parts = out.stdout.split('\0');
  const entries: Entry[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i] ?? '';
    if (p.length < 4) continue;
    const x = p[0] ?? ' ';
    const y = p[1] ?? ' ';
    // A rename or a copy carries its source as the next field.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1;
    const untracked = x === '?' && y === '?';
    entries.push({ path: p.slice(3), untracked, staged: !untracked && x !== ' ' });
  }
  return entries;
}

/** What the person is in the middle of in this folder, or null: Land never touches it. */
export async function inProgress(root: string): Promise<string | null> {
  const marks: [string, string][] = [
    ['MERGE_HEAD', 'a merge'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD', 'a revert'],
    ['rebase-merge', 'a rebase'],
    ['rebase-apply', 'a rebase'],
    ['BISECT_LOG', 'a bisect'],
  ];
  for (const [name, what] of marks) {
    const p = await runGit(root, ['rev-parse', '--git-path', name], { okCodes: [128] });
    const file = p.stdout.trim();
    if (p.code === 0 && file && existsSync(path.resolve(root, file))) return what;
  }
  return null;
}

/** True when `file` is an entry of the folder's status, or lies under an untracked folder of it. */
export function covers(entry: Entry, file: string): boolean {
  return entry.path === file || (entry.path.endsWith('/') && file.startsWith(entry.path));
}

interface Inspection {
  plan: LandPlan;
  /** Set when the plan is `ready` or `landed`: what the merge works from. */
  tip: string | null;
  before: string | null;
  /** The files the merge would write, and the folder's status before it. */
  touched: string[];
  status: Entry[];
  /** Every file in the way that can be set aside (the plan lists fifty at most). */
  inTheWay?: string[];
  /**
   * Files the goal changes that the folder already holds, uncommitted, with exactly the goal's
   * content: the work a session did in this folder, which reached the goal branch from here.
   */
  already?: string[];
}

/**
 * Whether the folder's `file` is, as git would store it, what `tip` has there (both absent counts).
 * `git hash-object` applies the same filters as `git add`, so a line-ending difference the
 * repository normalises is not a difference.
 */
export async function sameAsTip(root: string, tip: string, file: string): Promise<boolean> {
  const theirs = await runGit(root, ['rev-parse', '--verify', '--quiet', `${tip}:${file}`], { okCodes: [1, 128] });
  const here = existsSync(path.resolve(root, file));
  if (theirs.code !== 0) return !here;
  if (!here) return false;
  const mine = await runGit(root, ['hash-object', '--', file], { okCodes: [1, 128] });
  return mine.code === 0 && mine.stdout.trim() === theirs.stdout.trim();
}

async function inspect(state: FridayState, project: ProjectRef, goalId: string, partial = false): Promise<Inspection> {
  const pid = project.project_id;
  const goal = state.q.findGoal(pid, goalId);
  if (!goal) throw new FridayError('goal_not_found', `no goal ${goalId}`);
  const root = project.root;
  const branch = `friday/goal-${goalId}`;
  const work = goalWork(state, pid, goalId);
  const current = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { okCodes: [1, 128] });
  const into = current.code === 0 ? current.stdout.trim() : null;
  const aside = setAsides(state, pid, goalId);
  const base: LandPlan = {
    goal_id: goalId,
    branch,
    into,
    state: 'ready',
    reason: null,
    files: [],
    commits: 0,
    work,
    ...(aside.length ? { set_aside: aside } : {}),
  };
  const none = { tip: null, before: null, touched: [], status: [] };
  // `partial`: what the goal has so far, while it is still worked on (landing each task).
  if (goal.status !== 'COMPLETED' && !(partial && goal.status === 'ACTIVE')) {
    return {
      plan: {
        ...base,
        state: 'not_completed',
        reason: `the goal is ${goal.status}, and only a completed goal can be merged`,
      },
      ...none,
    };
  }
  const tipRef = await runGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
    okCodes: [1, 128],
  });
  if (tipRef.code !== 0) {
    // Nothing was integrated: every task worked in the project folder, where its work already is.
    const status = await folderStatus(root);
    return {
      plan: {
        ...base,
        state: 'in_folder',
        work: 'folder',
        reason:
          'this goal’s changes were made in the project folder itself, so they are already there. Review the changes and commit them. There is no branch to merge',
        files: status.map((e) => e.path).slice(0, MAX_FILES),
      },
      ...none,
      status,
    };
  }
  const tip = tipRef.stdout.trim();
  const headRef = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { okCodes: [1, 128] });
  const before = headRef.code === 0 ? headRef.stdout.trim() : null;
  const blocked = (reason: string, files: string[] = []): Inspection => ({
    plan: { ...base, state: 'blocked', reason, files: files.slice(0, MAX_FILES) },
    tip,
    before,
    touched: [],
    status: [],
  });
  if (!before) return blocked('the project folder has no commit yet. Make a first commit, then merge the goal');
  if (!into) {
    return blocked(
      'the project folder isn’t on a branch (a detached HEAD). Check out your branch first, then merge the goal',
    );
  }
  const landed = await runGit(root, ['merge-base', '--is-ancestor', tip, before], { okCodes: [1] });
  if (landed.code === 0) {
    return { plan: { ...base, state: 'landed' }, tip, before, touched: [], status: [] };
  }
  const ahead = await runGit(root, ['rev-list', '--count', `${before}..${tip}`], { okCodes: [128] });
  const commits = Number(ahead.stdout.trim()) || 0;
  const midway = await inProgress(root);
  if (midway) {
    return blocked(
      `the project folder is in the middle of ${midway}. Finish it or abort it first. Friday doesn’t touch it`,
    );
  }
  const status = await folderStatus(root);
  const staged = status.filter((e) => e.staged).map((e) => e.path);
  if (staged.length) {
    return blocked(
      'the project folder has staged changes that aren’t committed. Commit them or unstage them first',
      staged,
    );
  }
  // The files the merge writes: what the goal changed since the two branches parted.
  const diff = await runGit(root, ['diff', '--name-only', '--no-renames', '-z', `${before}...${tip}`], {
    okCodes: [128],
  });
  const touched = diff.code === 0 ? diff.stdout.split('\0').filter(Boolean) : [];
  // A file the goal changes that is changed here too is in the way, unless the folder already
  // holds exactly what the goal has for it (2026-11-17): the work an agent did in this folder
  // reached the goal branch from here, and landing must not trip over its own source.
  const already: string[] = [];
  const inTheWay: string[] = [];
  for (const file of touched) {
    const entry = status.find((e) => covers(e, file));
    if (!entry) continue;
    // An untracked folder is named whole: a file the goal adds beside what it holds is not in it.
    if (entry.untracked && entry.path !== file && !existsSync(path.resolve(root, file))) continue;
    if (await sameAsTip(root, tip, file)) already.push(file);
    else inTheWay.push(file);
  }
  // Files in the way that Land can set aside first, with whose they are as far as the records say.
  const canSetAside = (b: Inspection, files: string[]): Inspection => ({
    ...b,
    plan: { ...b.plan, in_the_way: { count: files.length, ...whoseFiles(state, project, goalId, files) } },
    inTheWay: files,
  });
  if (inTheWay.length) {
    return canSetAside(
      blocked(
        'these files have uncommitted changes, and the goal changes them too. Commit them or set them aside first',
        inTheWay,
      ),
      inTheWay,
    );
  }
  if (already.length) {
    // Git takes such files over only when the branch just moves forward to the goal.
    const forward = await runGit(root, ['merge-base', '--is-ancestor', before, tip], { okCodes: [1] });
    if (forward.code !== 0) {
      // They hold what the goal has, so taking them out of the way loses nothing: the merge
      // writes the same content back, as a commit.
      return canSetAside(
        blocked(
          `these files already hold the goal’s changes without being committed, and ${into} has commits the goal doesn’t have. Commit them first, then merge the goal`,
          already,
        ),
        already,
      );
    }
  }
  const busy = folderWorkers(state, project);
  return { plan: { ...base, commits, ...(busy.length ? { busy } : {}) }, tip, before, touched, status, already };
}

/**
 * What Land would do for a goal now (`GET goals/:gid/land`). It changes nothing in the folder; a
 * goal whose work is on the open branch already (merged by hand) is recorded as landed, once: that
 * is a fact, and the dialog no longer asks the person to say so (2026-11-18).
 */
export async function landPlan(state: FridayState, project: ProjectRef, goalId: string): Promise<LandPlan> {
  const i = await inspect(state, project, goalId);
  if (i.plan.state === 'landed' && i.plan.into && !landedGoals(state, project.project_id).has(goalId)) {
    recordLandedByHand(state, project.project_id, goalId, i.plan.branch, i.plan.into, i.before);
  }
  return i.plan;
}

const NOTICED: Actor = { kind: 'system', id: 'friday' };

/** A landing Friday did not make: the goal's work is on `into` all the same. */
function recordLandedByHand(
  state: FridayState,
  projectId: string,
  goalId: string,
  branch: string,
  into: string,
  head: string | null,
): void {
  if (state.q.findGoal(projectId, goalId)?.status !== 'COMPLETED') return;
  const result: LandResult & { by_hand: true } = {
    goal_id: goalId,
    status: 'already',
    branch,
    into,
    head: head ?? '',
    fast_forward: false,
    by_hand: true,
  };
  state.recordObservation(projectId, NOTICED, 'goal.landed', { ...result, before: head }, []);
}

/**
 * Notices goals merged into the open branch outside Friday (2026-11-18): in git, in VS Code, by a
 * fast-forward. Each completed goal whose work was brought to its goal branch and whose branch is
 * now in the folder's HEAD is recorded as landed into that branch, once. Before, such a goal said
 * "Ready to land" until somebody opened its dialog and pressed "Mark as landed".
 *
 * Cheap enough to run every few seconds: nothing is read again while the folder's HEAD and the set
 * of goals waiting to land are as they were at the last look.
 */
export function landingWatch(state: FridayState, project: ProjectRef): () => Promise<string[]> {
  const pid = project.project_id;
  let lastKey = '';
  let running = false;
  return async () => {
    if (running) return [];
    running = true;
    try {
      const landed = landedGoals(state, pid);
      const waiting = state.q
        .goals(pid, { statuses: ['COMPLETED'] })
        .filter(
          (g) =>
            g.mode !== 'ask' &&
            !landed.has(g.goal_id) &&
            // It brought work to its branch: a goal whose tasks changed nothing has nothing to
            // land, and its branch is in the folder's history from the start.
            state.q
              .integrations(pid, { goal_id: g.goal_id })
              .some((x) => x.status === 'integrated' && x.merged_commit && x.merged_commit !== x.base_commit),
        )
        .map((g) => g.goal_id)
        .slice(0, 50);
      if (!waiting.length) {
        lastKey = '';
        return [];
      }
      const head = await runGit(project.root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { okCodes: [1, 128] });
      const current = await runGit(project.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
        okCodes: [1, 128],
      });
      if (head.code !== 0 || current.code !== 0) return [];
      const before = head.stdout.trim();
      const into = current.stdout.trim();
      const key = `${before}|${into}|${waiting.join(',')}`;
      if (key === lastKey) return [];
      lastKey = key;
      const found: string[] = [];
      for (const goalId of waiting) {
        const branch = `friday/goal-${goalId}`;
        const tip = await runGit(project.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
          okCodes: [1, 128],
        });
        if (tip.code !== 0) continue;
        const inHead = await runGit(project.root, ['merge-base', '--is-ancestor', tip.stdout.trim(), before], {
          okCodes: [1, 128],
        });
        if (inHead.code !== 0) continue;
        recordLandedByHand(state, pid, goalId, branch, into, before);
        found.push(goalId);
      }
      return found;
    } finally {
      running = false;
    }
  };
}

/**
 * Why git did not merge, for a person: the known outcomes in a plain sentence, git's own words
 * after it. `hooked`: the merge had started (MERGE_HEAD) and stopped without a conflict, which is
 * what a hook that refuses the merge commit looks like.
 */
function explain(text: string, branch: string, into: string, hooked: boolean): { kind: string; message: string } {
  const git = said(text);
  const tail = git ? ` Git said: ${git}` : '';
  const nothing = 'Nothing was changed.';
  if (/CONFLICT/.test(text)) {
    return {
      kind: 'conflict',
      message: `The goal’s changes and ${into} change the same lines, so Git can’t merge them by itself. ${nothing} Merge ${branch} yourself (VS Code shows the conflicts).${tail}`,
    };
  }
  if (/tell me who you are|unable to auto-detect email|empty ident name|no email was given/i.test(text)) {
    return {
      kind: 'identity',
      message: `Git doesn’t know your name and email yet, and a merge commit needs them. ${nothing} Set them once (git config --global user.name, and user.email), then merge the goal again.${tail}`,
    };
  }
  if (/not possible to fast-forward/i.test(text)) {
    return {
      kind: 'ff_only',
      message: `This repository only takes fast-forward merges, and ${into} has commits the goal doesn’t have. ${nothing} Merge or rebase ${branch} yourself.${tail}`,
    };
  }
  if (/unrelated histories/i.test(text)) {
    return {
      kind: 'unrelated',
      message: `${branch} and ${into} share no history, so Git doesn’t merge them. ${nothing}${tail}`,
    };
  }
  if (/unable to unlink|permission denied|index\.lock|cannot lock|resource busy|used by another process/i.test(text)) {
    return {
      kind: 'locked',
      message: `A file is open or locked by another program (an editor, a running app, another Git command). ${nothing} Close it, then merge the goal again.${tail}`,
    };
  }
  if (hooked) {
    return {
      kind: 'hook',
      message: `A commit hook of this repository refused the merge commit (a commit-message rule, for example). ${nothing} Merge ${branch} yourself, or change the hook.${tail}`,
    };
  }
  return { kind: 'git', message: `Git didn’t merge ${branch} into ${into}. ${nothing}${tail}` };
}

/**
 * Puts the folder back after a merge that did not finish: aborts the merge this call started
 * (never another: `inspect` refused when one was in progress), then undoes what the attempt left
 * among the files it was writing: a file it created is removed, one it rewrote is restored from
 * HEAD. Anything it could not put back (a locked file) is returned by name.
 */
async function putBack(root: string, i: { touched: string[]; status: Entry[] }): Promise<string[]> {
  const midway = await runGit(root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { okCodes: [1, 128] });
  if (midway.code === 0) await runGit(root, ['merge', '--abort'], { okCodes: [1, 128] });
  const was = new Set(i.status.map((e) => e.path));
  const left: string[] = [];
  for (const e of await folderStatus(root)) {
    if (was.has(e.path)) continue;
    const mine = i.touched.filter((f) => covers(e, f));
    if (!mine.length) continue;
    for (const file of mine) {
      try {
        if (e.untracked) rmSync(path.resolve(root, file), { force: true });
        else {
          await runGit(root, ['reset', '-q', 'HEAD', '--', file], { okCodes: [1, 128] });
          await runGit(root, ['checkout', 'HEAD', '--', file]);
        }
      } catch {
        left.push(file);
      }
    }
  }
  return left;
}

/** One landing at a time for a project: a second click, or a second window, waits its turn out. */
const landing = new Set<string>();

/** Whether a goal is being merged in the project right now: a push waits for it. */
export const isLanding = (projectId: string): boolean => landing.has(projectId);

/**
 * Lands a completed goal (2026-11-16): merges `friday/goal-<id>` into the branch the main checkout
 * has checked out, as `git merge` in that folder would. A person asks for it (the desktop shows its
 * own confirmation first); Friday never does it by itself. It merges or it does nothing, and it
 * never touches a merge, rebase or staged change of the person's own: those, a detached HEAD and
 * files in the way are refused before git runs (`landPlan` says so beforehand), and a merge that
 * stops midway (a conflict, a hook, a locked file, the time limit) is taken back.
 */
export async function landGoal(
  state: FridayState,
  project: ProjectRef,
  goalId: string,
  actor: Actor,
  // `setAside`: uncommitted files in the way are kept as a commit and taken out of the way first;
  // they are written back if the landing then does not happen.
  opts: { partial?: boolean; setAside?: boolean } = {},
): Promise<LandResult> {
  const pid = project.project_id;
  if (landing.has(pid)) {
    throw new FridayError(
      'invalid_state_transition',
      'A goal is being merged in this project right now. Wait for it to finish.',
    );
  }
  landing.add(pid);
  const root = project.root;
  let aside: Taken | null = null;
  try {
    let i = await inspect(state, project, goalId, opts.partial === true);
    if (opts.setAside && i.plan.state === 'blocked' && i.plan.in_the_way && i.inTheWay?.length && i.before) {
      const working = i.plan.in_the_way.working;
      if (working.length) {
        throw new FridayError(
          'invalid_request',
          `${working.join(', ')} ${working.length === 1 ? 'is' : 'are'} working on some of these files in the project folder right now. Merge the goal when that work is done.`,
          { state: 'blocked', files: i.plan.files, working },
        );
      }
      try {
        aside = await takeAside(root, goalId, i.inTheWay, i.before);
      } catch (e) {
        throw new FridayError(
          'invalid_request',
          `The files in the way couldn’t be set aside (${said(e instanceof Error ? e.message : String(e))}). Nothing was changed. A file may be open in another program. Close it, then try again.`,
          { state: 'blocked', files: i.plan.files, kind: 'set_aside' },
        );
      }
      i = await inspect(state, project, goalId, opts.partial === true);
    }
    const { plan } = i;
    // A goal still worked on is not "landed" yet: the board learns that when its last work lands.
    const whole = state.q.findGoal(pid, goalId)?.status === 'COMPLETED';
    const record = (result: LandResult, before: string | null) => {
      if (whole) state.recordObservation(pid, actor, 'goal.landed', { ...result, before }, []);
    };
    if (plan.state === 'not_completed')
      throw new FridayError('invalid_state_transition', `Couldn’t merge goal ${goalId}. ${sentence(plan.reason)}`);
    if (plan.state === 'in_folder' || plan.state === 'blocked') {
      throw new FridayError(
        'invalid_request',
        `${sentence(plan.reason)}${plan.files.length ? ` Files: ${plan.files.join(', ')}.` : ''}`,
        {
          state: plan.state,
          files: plan.files,
        },
      );
    }
    // Landing by itself waits while an agent works in the folder: a person who presses Land was
    // told, and decides; Friday does not change files under a session on its own.
    if (actor.kind === 'system' && plan.state === 'ready' && plan.busy?.length) {
      throw new FridayError(
        'invalid_request',
        `${plan.busy.join(' and ')} ${plan.busy.length === 1 ? 'is' : 'are'} working in the project folder right now. The goal is merged when that work is done, or when you select Merge.`,
        { state: 'busy', working: plan.busy },
      );
    }
    const into = plan.into as string;
    const before = i.before as string;
    const tip = i.tip as string;
    if (plan.state === 'landed') {
      const result: LandResult = {
        goal_id: goalId,
        status: 'already',
        branch: plan.branch,
        into,
        head: before,
        fast_forward: false,
      };
      // Merged by hand, or landed before: the board learns it once.
      if (!landedGoals(state, pid).has(goalId)) record(result, before);
      return result;
    }

    // Plain words, no ids (2026-11-19): what the goal was, and what its tasks did.
    const goal = state.q.findGoal(pid, goalId);
    const objective = goal?.objective ?? goal?.request ?? '';
    const done = state.q
      .goalTasks(pid, goalId)
      .filter((t) => t.status === 'COMPLETED')
      .map((t) => `- ${commitSubject(t.summary, 100)}`);
    const message = commitMessage(
      commitSubject(`Merge: ${objective}`),
      objective,
      done.length
        ? `The work of ${done.length === 1 ? 'one task' : `${done.length} tasks`}, checked by Friday:\n${done.slice(0, 12).join('\n')}${done.length > 12 ? `\n- and ${done.length - 12} more` : ''}`
        : '',
    );
    // Files the folder already holds with the goal's content are told to git as such (staged as
    // they are), so the branch moves forward over them without rewriting or refusing them. If the
    // merge does not happen they are unstaged again: the folder is as it was.
    const already = i.already ?? [];
    const stage = async (args: string[]) => {
      for (let n = 0; n < already.length; n += 50) {
        await runGit(root, [...args, '--', ...already.slice(n, n + 50)], { okCodes: [1, 128] });
      }
    };
    await stage(['--literal-pathspecs', 'add', '-A']);
    let merge: { code: number; stdout: string; stderr: string };
    try {
      merge = await runGit(root, ['merge', '--no-edit', '-m', message, plan.branch], {
        okCodes: [1, 2, 128],
        timeoutMs: MERGE_TIMEOUT_MS,
      });
    } catch (e) {
      // The time limit, or git itself could not run: whatever the attempt left is taken back.
      await stage(['--literal-pathspecs', 'reset', '-q']);
      const left = await putBack(root, i);
      const why = e instanceof Error ? e.message : String(e);
      throw new FridayError(
        'invalid_request',
        `The merge didn’t finish (${said(why)}). It was stopped and the folder put back${left.length ? `, except ${left.join(', ')}` : ''}.`,
        { branch: plan.branch, into, kind: 'stopped', left },
      );
    }
    if (merge.code !== 0) {
      const hooked =
        (await runGit(root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { okCodes: [1, 128] })).code === 0;
      const text = `${merge.stdout}\n${merge.stderr}`;
      await stage(['--literal-pathspecs', 'reset', '-q']);
      const left = await putBack(root, i);
      const { kind, message } = explain(text, plan.branch, into, hooked && !/CONFLICT/.test(text));
      throw new FridayError(
        'invalid_request',
        left.length ? `${message} These files couldn’t be put back, so check them: ${left.join(', ')}` : message,
        { branch: plan.branch, into, kind, conflict: kind === 'conflict', left },
      );
    }
    const head = (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim();
    const result: LandResult = {
      goal_id: goalId,
      // HEAD that did not move: git found nothing to bring.
      status: head === before ? 'already' : 'landed',
      branch: plan.branch,
      into,
      head,
      fast_forward: head === tip,
    };
    // An observation refers to agents, harnesses, tasks and runs; the goal is named in the payload.
    record(result, before);
    if (aside) {
      const taken = aside;
      // Kept from here on: the landing happened, and "Put them back" reads this record.
      aside = null;
      state.recordObservation(
        pid,
        actor,
        'goal.files_set_aside',
        {
          goal_id: goalId,
          ref: taken.ref,
          commit: taken.commit,
          into,
          count: taken.files.length,
          files: listed(taken.files),
        },
        [],
      );
      return { ...result, set_aside: { ref: taken.ref, count: taken.files.length } };
    }
    return result;
  } catch (e) {
    if (aside) await undoAside(state, pid, actor, root, goalId, aside, e);
    throw e;
  } finally {
    landing.delete(pid);
  }
}

/**
 * The landing did not happen after files were set aside for it: they are written back, and the
 * ref that kept them is removed. One that cannot be written back (open in another program) stays
 * kept and on record, so "Put them back" can do it later; the refusal says so.
 */
async function undoAside(
  state: FridayState,
  pid: string,
  actor: Actor,
  root: string,
  goalId: string,
  aside: Taken,
  failure: unknown,
): Promise<void> {
  const back = await bringBack(root, aside.commit, { onlyUnchanged: false }).catch(() => ({
    restored: [] as string[],
    skipped: [] as string[],
    failed: aside.files,
  }));
  if (!back.failed.length) {
    await runGit(root, ['update-ref', '-d', aside.ref], { okCodes: [1, 128] });
    return;
  }
  state.recordObservation(
    pid,
    actor,
    'goal.files_set_aside',
    {
      goal_id: goalId,
      ref: aside.ref,
      commit: aside.commit,
      into: null,
      count: back.failed.length,
      files: listed(back.failed),
    },
    [],
  );
  if (failure instanceof FridayError) {
    failure.message = `${failure.message} ${back.failed.length === 1 ? 'One file' : `${back.failed.length} files`} that had been set aside couldn’t be written back (${back.failed.slice(0, 5).join(', ')}). Friday keeps the copy, and "Restore files" in the Merge panel writes it again.`;
  }
}

/** What putting a goal's set-aside files back did. */
export interface PutBackResult {
  goal_id: string;
  restored: string[];
  /** Changed in the folder since: left exactly as they are, and still kept. */
  skipped: string[];
  /** Could not be written (open in another program): still kept. */
  failed: string[];
}

/**
 * Writes the files set aside at a landing of the goal back into the project folder, uncommitted,
 * over the landed versions (2026-11-18). A file that was changed in the folder since is left
 * alone and stays kept. The landed versions stay in the branch's history either way.
 */
export async function putSetAsideBack(
  state: FridayState,
  project: ProjectRef,
  goalId: string,
  actor: Actor,
): Promise<PutBackResult> {
  const pid = project.project_id;
  if (!state.q.findGoal(pid, goalId)) throw new FridayError('goal_not_found', `no goal ${goalId}`);
  if (landing.has(pid)) {
    throw new FridayError(
      'invalid_state_transition',
      'A goal is being merged in this project right now. Wait for it to finish.',
    );
  }
  const kept = setAsides(state, pid, goalId);
  if (!kept.length) throw new FridayError('invalid_request', 'Nothing of this goal is set aside.');
  landing.add(pid);
  try {
    const out: PutBackResult = { goal_id: goalId, restored: [], skipped: [], failed: [] };
    for (const k of kept) {
      const there = await runGit(project.root, ['cat-file', '-e', `${k.commit}^{commit}`], { okCodes: [1, 128] });
      if (there.code !== 0) {
        throw new FridayError(
          'invalid_request',
          `The copy Friday kept (${k.ref}) is no longer in this repository, so the files can’t be put back from it.`,
        );
      }
      const back = await bringBack(project.root, k.commit, { onlyUnchanged: true });
      const left = [...back.skipped, ...back.failed];
      state.recordObservation(
        pid,
        actor,
        'goal.set_aside_restored',
        { goal_id: goalId, ref: k.ref, restored: back.restored.length, left: listed(left) },
        [],
      );
      out.restored.push(...back.restored);
      out.skipped.push(...back.skipped);
      out.failed.push(...back.failed);
    }
    return out;
  } finally {
    landing.delete(pid);
  }
}

/** A recorded landing, as the board shows it. */
export interface Landing {
  into: string;
  head: string;
  at: string;
}

/** The goals a person landed, by id, with the latest landing of each (`goal.landed`). */
export function landedGoals(state: FridayState, projectId: string): Map<string, Landing> {
  const out = new Map<string, Landing>();
  for (const e of state.store.readSince(projectId, 0, { types: ['goal.landed'], limit: 2000 })) {
    const p = e.payload as { goal_id?: unknown; into?: unknown; head?: unknown };
    if (typeof p.goal_id !== 'string' || typeof p.into !== 'string') continue;
    out.set(p.goal_id, { into: p.into, head: typeof p.head === 'string' ? p.head : '', at: e.occurred_at });
  }
  return out;
}
