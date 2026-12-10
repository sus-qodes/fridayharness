/**
 * Pushing the project folder's branch, on a person's word (2026-12-10).
 *
 * After a merge the interface said "Not pushed yet" and left the person to a terminal. A person
 * may now push from the interface. The rules:
 *
 * - **Only a person, each time.** The routes take an operator token; the desktop sends the push
 *   only after its own dialog (`confirm_and_send`). No setting makes Friday push by itself, a
 *   merge never pushes, and an agent's own `git push` still needs a person's approval (policy).
 * - **What was confirmed is what is pushed.** The plan says the branch, the remote, the commit at
 *   its tip and the commits that would go, the person's own among them; the push names that tip,
 *   and is refused when the branch has moved since.
 * - **Never forced.** One branch to one branch of one remote, no tags, no `--force`. A remote that
 *   has commits the branch lacks refuses the push, and the person is told to pull.
 * - **Nothing is fetched.** What the remote has is what the folder last knew of it: the remote is
 *   the one that refuses a push that came too late.
 */
import { runGit } from '@friday/git';
import { type Actor, FridayError, type PushPlanView } from '@friday/protocol';
import type { ProjectRef } from '@friday/sdk';
import type { FridayState } from '@friday/state';
import { inProgress, isLanding } from './land.js';

/** What a push did. */
export interface PushResult {
  /** `pushed`: the remote took commits; `already`: it had them. */
  status: 'pushed' | 'already';
  branch: string;
  remote: string;
  remote_branch: string;
  /** The commit that is now the remote branch's tip. */
  head: string;
  commits: number;
  sets_upstream: boolean;
}

/** An upload over a slow line, or a pre-push hook that runs the tests; the desktop waits longer still. */
const PUSH_TIMEOUT_MS = 300_000;
const MAX_SUBJECTS = 10;
const MAX_SUBJECT = 100;
const MAX_SAID = 400;

const one = async (root: string, args: string[]): Promise<string | null> => {
  const r = await runGit(root, args, { okCodes: [1, 128] });
  const text = r.stdout.trim();
  return r.code === 0 && text ? text : null;
};

/**
 * Where a remote is, for a person to read: the host and the path, never the sign-in details a URL
 * may carry (`https://name:token@host/…`).
 */
export function remoteWords(url: string): string {
  const text = url.trim();
  if (!text) return '';
  // A folder on this computer, or a drive letter, is shown as it is.
  if (/^[a-zA-Z]:[\\/]/.test(text) || /^[./\\~]/.test(text)) return text;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const u = new URL(text);
      if (u.protocol === 'file:') return text;
      return `${u.host}${u.pathname}`.replace(/\.git$/, '').replace(/\/$/, '');
    } catch {
      return '';
    }
  }
  // `git@github.com:owner/name.git`
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(text);
  if (scp) return `${scp[1]}/${(scp[2] as string).replace(/^\//, '')}`.replace(/\.git$/, '');
  return text;
}

/** The lines git said, without its hints and progress, as one line. */
function said(text: string): string {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('hint:') && !/^(Enumerating|Counting|Compressing|Writing|Total|Delta) /.test(l))
    .join(' ')
    .slice(0, MAX_SAID);
}

const commitsWord = (n: number): string => (n === 1 ? '1 commit' : `${n} commits`);

const BLANK: PushPlanView = {
  state: 'blocked',
  reason: null,
  branch: null,
  head: null,
  remote: null,
  remote_branch: null,
  remote_url: null,
  sets_upstream: false,
  commits: 0,
  subjects: [],
};

/** What "Push" would do now (`GET folder/push`). It changes nothing and reaches no remote. */
export async function pushPlan(project: ProjectRef): Promise<PushPlanView> {
  const root = project.root;
  const blocked = (reason: string, more: Partial<PushPlanView> = {}): PushPlanView => ({
    ...BLANK,
    ...more,
    state: 'blocked',
    reason,
  });

  const head = await one(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const branch = await one(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!head) return blocked('This project has no commits yet.', { branch });
  if (!branch) return blocked('Your project folder is on a detached HEAD, not on a branch.', { head });
  const here = { branch, head };

  const remotes = ((await one(root, ['remote'])) ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!remotes.length) return { ...BLANK, ...here, state: 'no_remote', reason: 'This project has no remote.' };

  const busy = await inProgress(root);
  if (busy) return blocked(`There is ${busy} in progress in your project folder. Finish it, then push.`, here);

  // The branch's upstream as git reads it: the tracking ref, the remote, and the branch there.
  const up = (
    (await one(root, [
      'for-each-ref',
      '--format=%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)',
      `refs/heads/${branch}`,
    ])) ?? ''
  ).split('\t');
  let tracking = up[0]?.trim() || null;
  let remote = up[1]?.trim() || null;
  const remoteRef = up[2]?.trim() || null;
  let remoteBranch = remoteRef?.startsWith('refs/heads/') ? remoteRef.slice('refs/heads/'.length) : null;
  let setsUpstream = false;

  if (tracking && !remote) {
    return blocked(
      `${branch} follows a branch of this folder, not one on a remote. Push it from a terminal to choose where it goes.`,
      here,
    );
  }
  if (!tracking || !remote || !remoteBranch) {
    // Never pushed: with one remote it is published there under its own name, as `git push -u` does.
    if (remotes.length > 1) {
      return blocked(
        `${branch} has no upstream branch, and this project has ${remotes.length} remotes. Run "git push -u <remote> ${branch}" once in a terminal to choose one.`,
        here,
      );
    }
    remote = remotes[0] as string;
    remoteBranch = branch;
    tracking = `refs/remotes/${remote}/${branch}`;
    setsUpstream = true;
  }
  const target = { ...here, remote, remote_branch: remoteBranch, sets_upstream: setsUpstream };
  const url = remoteWords((await one(root, ['remote', 'get-url', '--push', remote])) ?? '') || null;

  // What the folder last knew of the remote branch; unknown when it was never fetched or pushed.
  const known = await one(root, ['rev-parse', '--verify', '--quiet', `${tracking}^{commit}`]);
  let behind = 0;
  let range: string[];
  if (known) {
    const counts = ((await one(root, ['rev-list', '--left-right', '--count', `${known}...${head}`])) ?? '0\t0').split(
      /\s+/,
    );
    behind = Number(counts[0]) || 0;
    range = [`${known}..${head}`];
  } else {
    // A new branch on the remote: what goes is what no branch of that remote has.
    range = [head, '--not', `--remotes=${remote}`];
  }
  const commits = Number(await one(root, ['rev-list', '--count', ...range])) || 0;
  const where = `${remote}/${remoteBranch}`;
  if (behind > 0 && commits > 0) {
    return blocked(`${where} has ${commitsWord(behind)} your branch doesn’t have. Pull, then push again.`, {
      ...target,
      remote_url: url,
    });
  }
  if (known && commits === 0) {
    return {
      ...BLANK,
      ...target,
      remote_url: url,
      state: 'up_to_date',
      reason: `${where} already has everything on ${branch}.`,
    };
  }
  const log = await runGit(root, ['log', '--format=%s', '-n', String(MAX_SUBJECTS), ...range], { okCodes: [1, 128] });
  const subjects =
    log.code === 0
      ? log.stdout
          .split('\n')
          .map((s) => s.trim().slice(0, MAX_SUBJECT))
          .filter(Boolean)
      : [];
  return { ...BLANK, ...target, remote_url: url, state: 'ready', reason: null, commits, subjects };
}

/** Why git refused, in words a person can act on. */
function refusal(text: string, remote: string): string {
  const line = said(text);
  if (/\[rejected\]|non-fast-forward|fetch first|stale info/i.test(text))
    return `${remote} has commits your branch doesn’t have. Pull, then push again. Nothing was pushed.`;
  if (/pre-push/i.test(text)) return `A pre-push hook in your project stopped the push. Git said: ${line}`;
  if (/\[remote rejected\]|protected branch|pre-receive hook declined|GH\d{3}/i.test(text))
    return `${remote} refused the push. Git said: ${line}`;
  if (
    /authentication failed|could not read (username|password)|terminal prompts disabled|permission denied|invalid username|host key verification failed|returned error: 40[13]|access denied/i.test(
      text,
    )
  )
    return `Git couldn’t sign in to ${remote}. Push once from a terminal in your project folder to sign in, then try again.`;
  if (
    /could not resolve host|unable to access|failed to connect|timed out|could not read from remote|does not appear to be a git repository/i.test(
      text,
    )
  )
    return `Git couldn’t reach ${remote}. Check your connection and the remote’s address, then try again.`;
  return `Git couldn’t push to ${remote}. Git said: ${line || 'nothing'}`;
}

/** One push at a time for a project: a second click, or a second window, waits its turn out. */
const pushing = new Set<string>();

/**
 * Pushes the folder's branch as the plan says (`POST folder/push`). `confirmed` is the commit the
 * person was shown: anything else at the branch's tip is not what they agreed to send.
 */
export async function pushFolder(
  state: FridayState,
  project: ProjectRef,
  actor: Actor,
  confirmed: string,
): Promise<PushResult> {
  const pid = project.project_id;
  if (actor.kind !== 'human') {
    throw new FridayError('invalid_request', 'Only a person pushes: Friday never pushes by itself.');
  }
  if (pushing.has(pid) || isLanding(pid)) {
    throw new FridayError(
      'invalid_state_transition',
      pushing.has(pid)
        ? 'A push is running in this project right now. Wait for it to finish.'
        : 'A goal is being merged in this project right now. Push when it has finished.',
    );
  }
  pushing.add(pid);
  try {
    const plan = await pushPlan(project);
    if (plan.state === 'up_to_date' && plan.branch && plan.remote && plan.remote_branch && plan.head) {
      return {
        status: 'already',
        branch: plan.branch,
        remote: plan.remote,
        remote_branch: plan.remote_branch,
        head: plan.head,
        commits: 0,
        sets_upstream: false,
      };
    }
    if (plan.state !== 'ready' || !plan.branch || !plan.remote || !plan.remote_branch || !plan.head) {
      throw new FridayError('invalid_request', `Nothing was pushed. ${plan.reason ?? 'There is nothing to push.'}`, {
        state: plan.state,
      });
    }
    if (plan.head !== confirmed) {
      throw new FridayError(
        'invalid_state_transition',
        `Nothing was pushed. ${plan.branch} has changed since you were asked. Look at what would be pushed, then push again.`,
        { state: 'changed', head: plan.head },
      );
    }
    const { branch, remote, remote_branch: remoteBranch, head } = plan;
    let r: Awaited<ReturnType<typeof runGit>>;
    try {
      r = await runGit(
        project.root,
        [
          'push',
          '--porcelain',
          '--no-tags',
          remote,
          // The commit by its name: what was confirmed, whatever the branch points at by now.
          `${head}:refs/heads/${remoteBranch}`,
        ],
        { timeoutMs: PUSH_TIMEOUT_MS, okCodes: [1, 128] },
      );
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      throw new FridayError(
        'context_unavailable',
        /took longer than/.test(text)
          ? `The push to ${remote} took longer than ${PUSH_TIMEOUT_MS / 60_000} minutes and was stopped. Push from a terminal in your project folder to see what it waits for.`
          : `Git couldn’t push to ${remote}. ${text}`,
      );
    }
    if (r.code !== 0) {
      throw new FridayError('invalid_request', refusal(`${r.stderr}\n${r.stdout}`, remote), { exit_code: r.code });
    }
    // A commit pushed by its name sets no upstream by itself: said to git here, as `-u` would.
    if (plan.sets_upstream) {
      await runGit(project.root, ['branch', `--set-upstream-to=${remote}/${remoteBranch}`, branch], {
        okCodes: [1, 128],
      });
    }
    const result: PushResult = {
      status: /^=\t/m.test(r.stdout) ? 'already' : 'pushed',
      branch,
      remote,
      remote_branch: remoteBranch,
      head,
      commits: plan.commits,
      sets_upstream: plan.sets_upstream,
    };
    state.recordObservation(pid, actor, 'folder.pushed', { ...result, remote_url: plan.remote_url }, []);
    return result;
  } finally {
    pushing.delete(pid);
  }
}
