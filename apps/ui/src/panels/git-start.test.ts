/**
 * "Initialize Git repository" where a change is asked for (2026-12-10): a folder that lacks Git
 * says so under the message box and above the board, with the step that is missing.
 */
import type { ProjectSetupView, UiSnapshot } from '@friday/protocol';
import { describe, expect, it, vi } from 'vitest';
import { mountProjectSetupNotice } from '../drawers/project-setup.js';
import type { DesktopCommands } from '../shell/context.js';
import { makeContext } from '../test/context.js';
import { makeSnapshot } from '../test/fixtures.js';
import { GIT_WORDS, gitNeedOf, gitStartNote, initializeGit, readGitNeed, startedWithoutGit } from './git-start.js';

type Folder = NonNullable<ProjectSetupView['workspace']>;

const folder = (over: Partial<Folder> = {}): Folder => ({
  has_git: false,
  has_commit: false,
  branch: null,
  worktrees_mode: 'off',
  restart_for_worktrees: false,
  checks: [],
  suggested_checks: [],
  has_memory: false,
  ...over,
});

/** As Project setup answers for a folder; `index` is what the code graph says. */
const view = (ws: Folder, over: Partial<ProjectSetupView> = {}): ProjectSetupView =>
  ({
    state: 'skipped',
    indexing_enabled: true,
    graph: { status: 'skipped', lines: [], progress: null, reason: 'not a git repository' },
    intent: { state: 'none', version: null, planner_available: false },
    draft: null,
    workspace: ws,
    ...over,
  }) as unknown as ProjectSetupView;

/** The board of a Friday that started on a folder without a first commit. */
const noCommitBoard = (): UiSnapshot => {
  const s = makeSnapshot();
  return { ...s, project: { ...s.project, has_commit: false, worktrees_mode: 'off' } } as UiSnapshot;
};

function onDesktop(ctx: ReturnType<typeof makeContext>, over: Partial<DesktopCommands> = {}) {
  const shell = {
    restart: vi.fn(async () => true),
    saveFirstVersion: vi.fn(async () => true),
    ...over,
  };
  (ctx as { platform: unknown }).platform = { ...ctx.platform, kind: 'tauri', desktop: shell };
  return shell;
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

const buttons = (el: HTMLElement) => Array.from(el.querySelectorAll('button'));

describe('what a folder needs before a task can change files', () => {
  it('no repository, a repository without a commit, a commit made while Friday ran, or nothing', () => {
    expect(gitNeedOf(folder())).toBe('repository');
    expect(gitNeedOf(folder({ has_git: true }))).toBe('commit');
    expect(gitNeedOf(folder({ has_git: true, has_commit: true, restart_for_worktrees: true }))).toBe('restart');
    expect(gitNeedOf(folder({ has_git: true, has_commit: true, worktrees_mode: 'per_task' }))).toBeNull();
    // A project that turned worktrees off itself: no button here changes that.
    expect(gitNeedOf(folder({ has_git: true, has_commit: true, worktrees_mode: 'off' }))).toBeNull();
    expect(gitNeedOf(undefined)).toBeNull();
  });

  it('the board says only what Friday read when it started', () => {
    expect(startedWithoutGit(noCommitBoard())).toBe(true);
    expect(startedWithoutGit(makeSnapshot())).toBe(false);
    expect(startedWithoutGit(null)).toBe(false);
  });

  it('reads the folder as it is now, with details', async () => {
    const ctx = makeContext({ answers: { 'GET /setup': view(folder({ has_git: true })) } });
    expect(await readGitNeed(ctx)).toBe('commit');
    expect(ctx.transport.calls.at(-1)?.path).toContain('details=true');
  });
});

describe('initializing Git from the app', () => {
  it('makes the first commit, starts code indexing, then restarts Friday', async () => {
    let ws = folder();
    const ctx = makeContext({
      snapshot: noCommitBoard(),
      answers: { 'GET /setup': () => view(ws), 'POST /setup/index': { state: 'running' } },
    });
    const shell = onDesktop(ctx, {
      saveFirstVersion: vi.fn(async () => {
        ws = folder({ has_git: true, has_commit: true, restart_for_worktrees: true });
        return true;
      }),
    });
    expect(await initializeGit(ctx)).toBe('restart');
    expect(shell.saveFirstVersion).toHaveBeenCalledTimes(1);
    expect(ctx.transport.to('POST', '/setup/index')).toHaveLength(1);
    expect(shell.restart).toHaveBeenCalledTimes(1);
  });

  it('a person who says "Not now" keeps the folder as it was: nothing is indexed and nothing restarts', async () => {
    const ctx = makeContext({ snapshot: noCommitBoard(), answers: { 'GET /setup': view(folder()) } });
    const shell = onDesktop(ctx, { saveFirstVersion: vi.fn(async () => false) });
    expect(await initializeGit(ctx)).toBe('repository');
    expect(ctx.transport.to('POST', '/setup/index')).toHaveLength(0);
    expect(shell.restart).not.toHaveBeenCalled();
    expect(ctx.toasts).toEqual([]);
  });

  it('a commit that failed is said, and Friday does not restart', async () => {
    const ctx = makeContext({ snapshot: noCommitBoard(), answers: { 'GET /setup': view(folder()) } });
    const shell = onDesktop(ctx, {
      saveFirstVersion: vi.fn(async () => {
        throw new Error('git is not installed');
      }),
    });
    expect(await initializeGit(ctx)).toBe('repository');
    expect(ctx.toasts).toEqual([
      { kind: 'error', text: 'Couldn’t initialize the Git repository', detail: 'git is not installed' },
    ]);
    expect(shell.restart).not.toHaveBeenCalled();
  });

  it('with code indexing turned off, indexing is not started', async () => {
    let ws = folder();
    const ctx = makeContext({
      snapshot: noCommitBoard(),
      answers: { 'GET /setup': () => view(ws, { indexing_enabled: false }) },
    });
    onDesktop(ctx, {
      saveFirstVersion: vi.fn(async () => {
        ws = folder({ has_git: true, has_commit: true, restart_for_worktrees: true });
        return true;
      }),
    });
    await initializeGit(ctx);
    expect(ctx.transport.to('POST', '/setup/index')).toHaveLength(0);
  });
});

describe('the note under the message box', () => {
  function mount(ctx: ReturnType<typeof makeContext>) {
    const changed = vi.fn();
    const note = gitStartNote(ctx, { onChange: changed });
    document.body.append(note.el);
    return { note, changed };
  }

  it('stays out of a project that has Git, and out of Ask', async () => {
    const withGit = makeContext({ answers: { 'GET /setup': view(folder()) } });
    const a = mount(withGit);
    a.note.sync(true);
    await settle();
    expect(a.note.el.hidden).toBe(true);
    expect(a.note.blocks()).toBe(false);
    expect(withGit.transport.to('GET', '/setup')).toHaveLength(0);
    a.note.destroy();

    const noGit = makeContext({ snapshot: noCommitBoard(), answers: { 'GET /setup': view(folder()) } });
    const b = mount(noGit);
    b.note.sync(false);
    await settle();
    expect(b.note.el.hidden).toBe(true);
    expect(b.note.blocks()).toBe(false);
    expect(noGit.transport.to('GET', '/setup')).toHaveLength(0);
    b.note.destroy();
  });

  it('says what is missing for Do or Plan, holds Send, and offers the step in the desktop app', async () => {
    const ctx = makeContext({ snapshot: noCommitBoard(), answers: { 'GET /setup': view(folder()) } });
    onDesktop(ctx);
    const { note, changed } = mount(ctx);
    note.sync(true);
    // Held from the first moment, also before the folder is read.
    expect(note.blocks()).toBe(true);
    expect(buttons(note.el)).toHaveLength(0);
    await settle();
    expect(note.el.hidden).toBe(false);
    expect(note.el.querySelector('.ch-git-why')?.textContent).toBe('This folder isn’t a Git repository yet.');
    expect(note.el.querySelector('.ch-git-how')?.textContent).toBe(
      'Do and Plan change files in a Git worktree, which needs a repository with a first commit. Ask works without one.',
    );
    expect(buttons(note.el).map((b) => b.textContent)).toEqual(['Initialize Git repository']);
    expect(changed).toHaveBeenCalled();
    note.sync(false);
    expect(note.el.hidden).toBe(true);
    expect(note.blocks()).toBe(false);
    note.destroy();
  });

  it('a repository without a commit is called that', async () => {
    const ctx = makeContext({ snapshot: noCommitBoard(), answers: { 'GET /setup': view(folder({ has_git: true })) } });
    onDesktop(ctx);
    const { note } = mount(ctx);
    note.sync(true);
    await settle();
    expect(note.el.querySelector('.ch-git-why')?.textContent).toBe('This Git repository has no commits yet.');
    expect(buttons(note.el).map((b) => b.textContent)).toEqual(['Initialize Git repository']);
    note.destroy();
  });

  it('in a browser there is no button: it names the command', async () => {
    const ctx = makeContext({ snapshot: noCommitBoard(), answers: { 'GET /setup': view(folder()) } });
    const { note } = mount(ctx);
    note.sync(true);
    await settle();
    expect(buttons(note.el)).toHaveLength(0);
    expect(note.el.textContent).toContain(GIT_WORDS.repository.byHand);
    expect(note.blocks()).toBe(true);
    note.destroy();
  });

  it('the button makes the first commit and restarts; a person who cancels keeps the button', async () => {
    let ws = folder();
    const ctx = makeContext({
      snapshot: noCommitBoard(),
      answers: { 'GET /setup': () => view(ws), 'POST /setup/index': { state: 'running' } },
    });
    let answer = false;
    const shell = onDesktop(ctx, {
      saveFirstVersion: vi.fn(async () => {
        if (answer) ws = folder({ has_git: true, has_commit: true, restart_for_worktrees: true });
        return answer;
      }),
    });
    const { note } = mount(ctx);
    note.sync(true);
    await settle();
    buttons(note.el)[0]?.click();
    await settle();
    expect(shell.saveFirstVersion).toHaveBeenCalledTimes(1);
    expect(shell.restart).not.toHaveBeenCalled();
    expect(buttons(note.el).map((b) => b.textContent)).toEqual(['Initialize Git repository']);
    expect(buttons(note.el)[0]?.disabled).toBe(false);
    expect(note.blocks()).toBe(true);

    answer = true;
    buttons(note.el)[0]?.click();
    await settle();
    expect(shell.restart).toHaveBeenCalledTimes(1);
    // The restart was asked for; had the person canceled it, the note offers it again.
    expect(note.el.querySelector('.ch-git-why')?.textContent).toBe('The Git repository is ready.');
    expect(buttons(note.el).map((b) => b.textContent)).toEqual(['Restart Friday']);
    expect(note.blocks()).toBe(true);
    buttons(note.el)[0]?.click();
    await settle();
    expect(shell.restart).toHaveBeenCalledTimes(2);
    expect(shell.saveFirstVersion).toHaveBeenCalledTimes(2);
    note.destroy();
  });

  it('a project that turned worktrees off itself is not held: nothing here would change it', async () => {
    const ctx = makeContext({
      snapshot: noCommitBoard(),
      answers: { 'GET /setup': view(folder({ has_git: true, has_commit: true, worktrees_mode: 'off' })) },
    });
    onDesktop(ctx);
    const { note } = mount(ctx);
    note.sync(true);
    await settle();
    expect(note.el.hidden).toBe(true);
    expect(note.blocks()).toBe(false);
    note.destroy();
  });

  it('a folder that could not be read keeps the note and offers no button it cannot stand behind', async () => {
    const ctx = makeContext({
      snapshot: noCommitBoard(),
      answers: {
        'GET /setup': () => {
          throw new Error('offline');
        },
      },
    });
    onDesktop(ctx);
    const { note } = mount(ctx);
    note.sync(true);
    await settle();
    expect(note.el.hidden).toBe(false);
    expect(buttons(note.el)).toHaveLength(0);
    expect(note.blocks()).toBe(true);
    note.destroy();
  });
});

describe('the notice above the board', () => {
  const notice = async (ctx: ReturnType<typeof makeContext>) => {
    const n = mountProjectSetupNotice(ctx);
    await settle();
    return n;
  };
  const labels = (el: HTMLElement) =>
    buttons(el)
      .filter((b) => !b.hidden)
      .map((b) => b.textContent);

  it('says what a folder without Git misses, with the button, also with code indexing off', async () => {
    for (const indexing of [true, false]) {
      const ctx = makeContext({
        snapshot: noCommitBoard(),
        answers: { 'GET /setup': view(folder(), { indexing_enabled: indexing }) },
      });
      onDesktop(ctx);
      const n = await notice(ctx);
      expect(n.el.hidden).toBe(false);
      expect(n.el.querySelector('[role="status"]')?.textContent).toBe(
        'This folder isn’t a Git repository yet. Do, Plan and code indexing need one with a first commit.',
      );
      expect(labels(n.el)).toEqual(['Initialize Git repository', 'Project setup']);
      n.destroy();
    }
  });

  it('in a browser it keeps Project setup alone', async () => {
    const ctx = makeContext({ snapshot: noCommitBoard(), answers: { 'GET /setup': view(folder()) } });
    const n = await notice(ctx);
    expect(n.el.hidden).toBe(false);
    expect(labels(n.el)).toEqual(['Project setup']);
    n.destroy();
  });

  it('after the first commit it offers the restart, and the button asks for it', async () => {
    const ctx = makeContext({
      snapshot: noCommitBoard(),
      answers: {
        'GET /setup': view(folder({ has_git: true, has_commit: true, restart_for_worktrees: true }), {
          state: 'done',
        }),
      },
    });
    const shell = onDesktop(ctx);
    const n = await notice(ctx);
    expect(n.el.hidden).toBe(false);
    expect(n.el.querySelector('[role="status"]')?.textContent).toBe(
      'The Git repository is ready. Restart Friday to run Do and Plan in Git worktrees.',
    );
    expect(labels(n.el)).toEqual(['Restart Friday', 'Project setup']);
    buttons(n.el)[0]?.click();
    await settle();
    expect(shell.restart).toHaveBeenCalledTimes(1);
    expect(shell.saveFirstVersion).not.toHaveBeenCalled();
    n.destroy();
  });

  it('the button initializes Git and the notice reads the folder again', async () => {
    let ws = folder();
    const ctx = makeContext({
      snapshot: noCommitBoard(),
      answers: { 'GET /setup': () => view(ws), 'POST /setup/index': { state: 'running' } },
    });
    const shell = onDesktop(ctx, {
      saveFirstVersion: vi.fn(async () => {
        ws = folder({ has_git: true, has_commit: true, restart_for_worktrees: true });
        return true;
      }),
    });
    const n = await notice(ctx);
    buttons(n.el)[0]?.click();
    await settle();
    expect(shell.saveFirstVersion).toHaveBeenCalledTimes(1);
    expect(shell.restart).toHaveBeenCalledTimes(1);
    expect(labels(n.el)).toEqual(['Restart Friday', 'Project setup']);
    n.destroy();
  });

  it('a project with Git is as before: hidden when done, progress while indexing, no Git button', async () => {
    const done = makeContext({
      answers: { 'GET /setup': view(folder({ has_git: true, has_commit: true }), { state: 'done' }) },
    });
    onDesktop(done);
    const a = await notice(done);
    expect(a.el.hidden).toBe(true);
    expect(done.transport.calls.at(-1)?.path).not.toContain('details');
    a.destroy();

    const failed = makeContext({
      answers: { 'GET /setup': view(folder({ has_git: true, has_commit: true }), { state: 'failed' }) },
    });
    onDesktop(failed);
    const b = await notice(failed);
    expect(b.el.hidden).toBe(false);
    expect(labels(b.el)).toEqual(['Project setup']);
    b.destroy();
  });
});
