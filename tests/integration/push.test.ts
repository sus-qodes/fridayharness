/**
 * Pushing the project folder's branch, on a person's word (2026-12-10, apps/daemon/src/push.ts).
 * Real git, a bare repository on disk as the remote: nothing here reaches a network.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pushFolder, remoteWords } from '@friday/daemon';
import type { PushPlanView } from '@friday/protocol';
import { useTestWorkspace } from '@friday/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startTestDaemon, type TestDaemon } from '../helpers/daemon.js';

const ws = useTestWorkspace();
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FRIDAY_STATE_DIR;
  process.env.FRIDAY_STATE_DIR = ws().stateDir;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FRIDAY_STATE_DIR;
  else process.env.FRIDAY_STATE_DIR = saved;
});

const IDENTITY = ['-c', 'user.name=Test Person', '-c', 'user.email=person@example.invalid'];

/** Runs git in `dir`; throws with what git said when it fails. */
function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', dir, ...IDENTITY, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(dir: string, file: string, text: string, subject: string): string {
  writeFileSync(path.join(dir, file), text);
  git(dir, 'add', '--', file);
  git(dir, 'commit', '-q', '-m', subject);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A bare repository beside the project, as the remote `name`; nothing is pushed to it yet. */
function addRemote(name = 'origin'): string {
  const dir = path.join(ws().root, `${name}.git`);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '--bare');
  git(ws().projectDir, 'remote', 'add', name, dir);
  return dir;
}

/** The project with its first commit pushed and its branch following the remote's. */
async function published(): Promise<{ td: TestDaemon; dir: string; remote: string; branch: string }> {
  const td = await startTestDaemon(ws(), { git: true, brain: { autoStart: false } });
  const dir = ws().projectDir;
  const remote = addRemote();
  const branch = git(dir, 'symbolic-ref', '--short', 'HEAD');
  git(dir, 'push', '-q', '-u', 'origin', branch);
  return { td, dir, remote, branch };
}

const plan = (td: TestDaemon) => td.operator.get<PushPlanView>(td.operator.projectPath('/folder/push'));
const push = (td: TestDaemon, head: string | null) =>
  td.operator.post<{ status: string; head: string; commits: number; sets_upstream: boolean; remote_branch: string }>(
    td.operator.projectPath('/folder/push'),
    { head },
  );
const pushedEvents = (td: TestDaemon) =>
  td.daemon.state.store.readSince(td.project.project_id, 0, { types: ['folder.pushed'], limit: 10 });

describe('pushing the folder’s branch', () => {
  it('says what would go, pushes exactly that on a person’s word, and records it', async () => {
    const { td, dir, remote, branch } = await published();
    expect(await plan(td)).toMatchObject({ state: 'up_to_date', branch, remote: 'origin', commits: 0 });

    commit(dir, 'a.txt', 'one\n', 'Add the loyalty page');
    const head = commit(dir, 'b.txt', 'two\n', 'Fix tax rounding');
    const ready = await plan(td);
    expect(ready).toMatchObject({
      state: 'ready',
      reason: null,
      branch,
      head,
      remote: 'origin',
      remote_branch: branch,
      sets_upstream: false,
      commits: 2,
      subjects: ['Fix tax rounding', 'Add the loyalty page'],
    });
    // Reading the plan pushed nothing.
    expect(git(remote, 'rev-parse', branch)).not.toBe(head);

    expect(await push(td, head)).toMatchObject({ status: 'pushed', head, commits: 2, sets_upstream: false });
    expect(git(remote, 'rev-parse', branch)).toBe(head);
    // The folder knows it: nothing is left to push, and a second push changes nothing.
    expect(await plan(td)).toMatchObject({ state: 'up_to_date', commits: 0 });
    expect(await push(td, head)).toMatchObject({ status: 'already', commits: 0 });
    const events = pushedEvents(td);
    expect(events).toHaveLength(1);
    expect(events[0]?.actor.kind).toBe('human');
    expect(events[0]?.payload).toMatchObject({ status: 'pushed', branch, remote: 'origin', head, commits: 2 });
  });

  it('pushes no branch that has moved since the person was asked', async () => {
    const { td, dir, remote, branch } = await published();
    const shown = commit(dir, 'a.txt', 'one\n', 'What the person saw');
    const later = commit(dir, 'b.txt', 'two\n', 'Committed after the question');
    await expect(push(td, shown)).rejects.toThrow(/has changed since you were asked/);
    expect(git(remote, 'rev-parse', branch)).not.toBe(shown);
    expect(git(remote, 'rev-parse', branch)).not.toBe(later);
    // A body without the commit, or with something else in its place, is refused before git runs.
    await expect(push(td, null)).rejects.toThrow();
    await expect(push(td, 'HEAD')).rejects.toThrow();
    await expect(push(td, '--force')).rejects.toThrow();
    expect(pushedEvents(td)).toHaveLength(0);
  });

  it('is a person’s alone: no other token reaches it, and Friday itself is refused', async () => {
    const { td, dir, remote, branch } = await published();
    const head = commit(dir, 'a.txt', 'one\n', 'A change');
    await expect(td.bootstrap.get(td.bootstrap.projectPath('/folder/push'))).rejects.toThrow();
    await expect(td.bootstrap.post(td.bootstrap.projectPath('/folder/push'), { head })).rejects.toThrow();
    await expect(pushFolder(td.daemon.state, td.project, { kind: 'system', id: 'friday' }, head)).rejects.toThrow(
      /Only a person pushes/,
    );
    await expect(pushFolder(td.daemon.state, td.project, { kind: 'agent', id: 'claude-1' }, head)).rejects.toThrow(
      /Only a person pushes/,
    );
    expect(git(remote, 'rev-parse', branch)).not.toBe(head);
  });

  it('never forces: a remote with commits the branch lacks is said beforehand, and refused by the remote', async () => {
    const { td, dir, remote, branch } = await published();
    // Someone else pushed meanwhile.
    const other = path.join(ws().root, 'other');
    git(ws().root, 'clone', '-q', '-b', branch, remote, other);
    const theirs = commit(other, 'theirs.txt', 'theirs\n', 'Someone else’s commit');
    git(other, 'push', '-q', 'origin', branch);

    // The folder has not fetched: it believes it can push, and the remote is the one that refuses.
    const mine = commit(dir, 'mine.txt', 'mine\n', 'My commit');
    expect(await plan(td)).toMatchObject({ state: 'ready', commits: 1 });
    await expect(push(td, mine)).rejects.toThrow(/has commits your branch doesn’t have\. Pull, then push again/);
    expect(git(remote, 'rev-parse', branch)).toBe(theirs);

    // Once fetched, the plan says so before anyone clicks.
    git(dir, 'fetch', '-q', 'origin');
    const blocked = await plan(td);
    expect(blocked.state).toBe('blocked');
    expect(blocked.reason).toBe(`origin/${branch} has 1 commit your branch doesn’t have. Pull, then push again.`);
    await expect(push(td, mine)).rejects.toThrow(/Nothing was pushed/);
    expect(git(remote, 'rev-parse', branch)).toBe(theirs);
    expect(pushedEvents(td)).toHaveLength(0);
  });

  it('publishes a branch that was never pushed to the one remote, and makes it the upstream', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: { autoStart: false } });
    const dir = ws().projectDir;
    expect(await plan(td)).toMatchObject({ state: 'no_remote', remote: null });
    const head = git(dir, 'rev-parse', 'HEAD');
    await expect(push(td, head)).rejects.toThrow(/This project has no remote/);

    const remote = addRemote();
    const branch = git(dir, 'symbolic-ref', '--short', 'HEAD');
    const first = await plan(td);
    expect(first).toMatchObject({
      state: 'ready',
      remote: 'origin',
      remote_branch: branch,
      sets_upstream: true,
      commits: 1,
      subjects: ['init'],
    });
    expect(await push(td, head)).toMatchObject({ status: 'pushed', sets_upstream: true, remote_branch: branch });
    expect(git(remote, 'rev-parse', branch)).toBe(head);
    expect(git(dir, 'rev-parse', '--abbrev-ref', `${branch}@{upstream}`)).toBe(`origin/${branch}`);
    expect(await plan(td)).toMatchObject({ state: 'up_to_date', sets_upstream: false });
  });

  it('does not guess between remotes, and pushes to the upstream’s own branch name', async () => {
    const td = await startTestDaemon(ws(), { git: true, brain: { autoStart: false } });
    const dir = ws().projectDir;
    const branch = git(dir, 'symbolic-ref', '--short', 'HEAD');
    const origin = addRemote('origin');
    addRemote('backup');
    const two = await plan(td);
    expect(two.state).toBe('blocked');
    expect(two.reason).toBe(
      `${branch} has no upstream branch, and this project has 2 remotes. Run "git push -u <remote> ${branch}" once in a terminal to choose one.`,
    );

    // The branch follows `origin/trunk`: that is where a push goes, by that name.
    git(dir, 'push', '-q', 'origin', `${branch}:trunk`);
    git(dir, 'fetch', '-q', 'origin');
    git(dir, 'branch', '--set-upstream-to=origin/trunk', branch);
    const head = commit(dir, 'a.txt', 'one\n', 'A change');
    expect(await plan(td)).toMatchObject({ state: 'ready', remote: 'origin', remote_branch: 'trunk', commits: 1 });
    expect(await push(td, head)).toMatchObject({ status: 'pushed', remote_branch: 'trunk' });
    expect(git(origin, 'rev-parse', 'trunk')).toBe(head);
    expect(() => git(origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)).toThrow();
  });

  it('pushes nothing from a detached HEAD or in the middle of a merge, and says which', async () => {
    const { td, dir, branch } = await published();
    const head = commit(dir, 'a.txt', 'one\n', 'A change');
    git(dir, 'checkout', '-q', '--detach');
    const detached = await plan(td);
    expect(detached).toMatchObject({ state: 'blocked', branch: null });
    expect(detached.reason).toBe('Your project folder is on a detached HEAD, not on a branch.');
    await expect(push(td, head)).rejects.toThrow(/detached HEAD/);
    git(dir, 'checkout', '-q', branch);

    // A merge that stopped on a conflict.
    git(dir, 'checkout', '-q', '-b', 'side', 'HEAD~1');
    commit(dir, 'a.txt', 'other\n', 'The other side');
    git(dir, 'checkout', '-q', branch);
    expect(spawnSync('git', ['-C', dir, ...IDENTITY, 'merge', 'side'], { encoding: 'utf8' }).status).not.toBe(0);
    const merging = await plan(td);
    expect(merging.state).toBe('blocked');
    expect(merging.reason).toBe('There is a merge in progress in your project folder. Finish it, then push.');
    await expect(push(td, head)).rejects.toThrow(/a merge in progress/);
  });

  it('says so when a pre-push hook of the project stops the push', async () => {
    const { td, dir, remote, branch } = await published();
    const head = commit(dir, 'a.txt', 'one\n', 'A change');
    const hook = path.join(dir, '.git', 'hooks', 'pre-push');
    writeFileSync(hook, '#!/bin/sh\necho "tests must pass first" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    await expect(push(td, head)).rejects.toThrow(/Git couldn’t push to origin|pre-push hook/);
    expect(git(remote, 'rev-parse', branch)).not.toBe(head);
    expect(pushedEvents(td)).toHaveLength(0);
  });

  it('says so when the remote can’t be reached', async () => {
    const { td, dir } = await published();
    const head = commit(dir, 'a.txt', 'one\n', 'A change');
    git(dir, 'remote', 'set-url', 'origin', path.join(ws().root, 'gone.git'));
    await expect(push(td, head)).rejects.toThrow(/Git couldn’t reach origin/);
  });
});

describe('where a remote is, in words', () => {
  it('shows the host and the path, never the sign-in details of the address', () => {
    expect(remoteWords('https://github.com/acme/shop.git')).toBe('github.com/acme/shop');
    expect(remoteWords('https://name:ghp_secret123@github.com/acme/shop.git')).toBe('github.com/acme/shop');
    expect(remoteWords('https://token@dev.azure.com/acme/_git/shop')).toBe('dev.azure.com/acme/_git/shop');
    expect(remoteWords('git@github.com:acme/shop.git')).toBe('github.com/acme/shop');
    expect(remoteWords('ssh://git@host.example:2222/acme/shop.git')).toBe('host.example:2222/acme/shop');
    expect(remoteWords('C:\\repos\\shop.git')).toBe('C:\\repos\\shop.git');
    expect(remoteWords('../shop.git')).toBe('../shop.git');
    expect(remoteWords('')).toBe('');
  });
});
