/**
 * "Initialize Git repository" where a change is asked for (2026-12-10). A person who opened a
 * folder that is not a Git repository saw a Chat like any other, chose Do, and their message
 * waited: "worktrees are off for now. Open Project setup to see what’s needed, then restart
 * Friday." The button that fixes it stood two screens away, and the banner above the Chat spoke
 * of code indexing.
 *
 * A task that changes files runs in its own Git worktree, and that needs a repository with a first
 * commit. This says so where the change is asked for, with the step that is missing:
 *  - no first commit: "Initialize Git repository" (the desktop app asks in its own window, and
 *    `friday git-start` leaves out what tools make and files with secrets);
 *  - a first commit made while Friday ran: "Restart Friday", which read the folder when it started.
 * Ask reads and answers, and works without either.
 *
 * The board says only what Friday read when it started; what the folder holds now is read from
 * Project setup when the note is shown, and again after each step.
 */
import type { ProjectSetupView, UiSnapshot } from '@friday/protocol';
import type { AppContext } from '../shell/context.js';
import { button, h, replace } from '../ui/dom.js';

/** What stands between this folder and a task that changes files. */
export type GitNeed = 'repository' | 'commit' | 'restart';

/** Friday started on a folder without a first commit: tasks get no worktree until that changes. */
export function startedWithoutGit(board: Pick<UiSnapshot, 'project'> | null | undefined): boolean {
  return board?.project.has_commit === false;
}

/** What a folder needs, from what Project setup read of it; null when nothing a button here can give. */
export function gitNeedOf(folder: ProjectSetupView['workspace'] | null | undefined): GitNeed | null {
  if (!folder) return null;
  if (!folder.has_commit) return folder.has_git ? 'commit' : 'repository';
  return folder.restart_for_worktrees ? 'restart' : null;
}

/** What the folder needs now, read from the project itself. */
export async function readGitNeed(ctx: AppContext): Promise<GitNeed | null> {
  return gitNeedOf((await ctx.api.projectSetup(true))?.workspace);
}

/**
 * The first commit, then the restart it needs, each asked by the desktop app in its own window.
 * Resolves with what is still missing afterwards (a step the person canceled stays).
 */
export async function initializeGit(ctx: AppContext): Promise<GitNeed | null> {
  const desktop = ctx.platform.desktop;
  if (!desktop?.saveFirstVersion) return readGitNeed(ctx);
  const saved = await ctx.act('Couldn’t initialize the Git repository', async () => desktop.saveFirstVersion?.());
  if (!saved) return readGitNeed(ctx);
  // The code graph waited for the first commit too.
  const view = await ctx.api.projectSetup().catch(() => null);
  if (view?.indexing_enabled) await ctx.api.retryProjectIndex().catch(() => undefined);
  const need = await readGitNeed(ctx);
  if (need === 'restart') await ctx.act('Couldn’t restart Friday', () => desktop.restart());
  return need;
}

const NEEDS_COMMIT =
  'Do and Plan change files in a Git worktree, which needs a repository with a first commit. Ask works without one.';

export const GIT_WORDS: Record<GitNeed, { why: string; how: string; action: string; byHand: string }> = {
  repository: {
    why: 'This folder isn’t a Git repository yet.',
    how: NEEDS_COMMIT,
    action: 'Initialize Git repository',
    byHand: 'Run “friday git-start” in this folder, then restart Friday.',
  },
  // `git init` was run and nothing committed: the same step makes the first commit.
  commit: {
    why: 'This Git repository has no commits yet.',
    how: NEEDS_COMMIT,
    action: 'Initialize Git repository',
    byHand: 'Run “friday git-start” in this folder, then restart Friday.',
  },
  restart: {
    why: 'The Git repository is ready.',
    how: 'Friday read this folder when it started. Restart Friday to run Do and Plan in Git worktrees.',
    action: 'Restart Friday',
    byHand: 'Restart Friday to continue.',
  },
};

/** How old what the note read of the folder may be before a redraw reads it again. */
const REREAD_MS = 15_000;

export interface GitStartNote {
  el: HTMLElement;
  /** `wanted`: the person is about to ask for a change (Do or Plan). */
  sync(wanted: boolean): void;
  /** A change asked for now would wait: the note shows why, and Send is held. */
  blocks(): boolean;
  destroy(): void;
}

/** The note under the message box. `onChange` when what it blocks changed. */
export function gitStartNote(ctx: AppContext, opts: { onChange: () => void }): GitStartNote {
  const el = h('div', { class: 'ch-git-note', hidden: true, role: 'note' });
  /** What the folder needs; 'unknown' until it is read; null when nothing is missing after all. */
  let need: GitNeed | 'unknown' | null = 'unknown';
  let reading = false;
  let working = false;
  let wanted = false;
  let destroyed = false;
  let shown = '';
  /** When the folder was last read: a read that failed is not repeated on every redraw. */
  let readAt = 0;

  const applies = (): boolean => startedWithoutGit(ctx.store.select('board')) && need !== null;

  function render(): void {
    const show = wanted && applies();
    el.hidden = !show;
    if (!show) {
      shown = '';
      replace(el);
      return;
    }
    const words = GIT_WORDS[need === 'unknown' || need === null ? 'repository' : need];
    const desktop = ctx.platform.desktop;
    const canAct = need !== 'unknown' && (need === 'restart' ? Boolean(desktop) : Boolean(desktop?.saveFirstVersion));
    const print = JSON.stringify([need, working, canAct]);
    if (print === shown) return;
    shown = print;
    replace(
      el,
      h('p', { class: 'ch-git-why' }, words.why),
      h('p', { class: 'ch-git-how' }, words.how),
      need === 'unknown'
        ? null
        : canAct
          ? h(
              'div',
              { class: 'ch-plan-actions' },
              button(working ? 'Working…' : words.action, () => void run(), {
                class: 'btn btn-primary ch-git-on',
                disabled: working,
              }),
            )
          : h('p', { class: 'muted' }, words.byHand),
    );
  }

  async function read(): Promise<void> {
    if (reading || destroyed || Date.now() - readAt < 5000) return;
    reading = true;
    readAt = Date.now();
    try {
      need = await readGitNeed(ctx);
    } catch {
      // Not read: the note keeps what it said, without a button it cannot stand behind.
    } finally {
      reading = false;
      if (!destroyed) {
        render();
        opts.onChange();
      }
    }
  }

  async function run(): Promise<void> {
    if (working || destroyed) return;
    working = true;
    render();
    try {
      if (need === 'restart') await ctx.act('Couldn’t restart Friday', async () => ctx.platform.desktop?.restart());
      else need = await initializeGit(ctx);
    } catch {
      // Said by `ctx.act`; what is still missing is read again below.
    } finally {
      working = false;
      if (!destroyed) {
        render();
        opts.onChange();
      }
    }
  }

  return {
    el,
    sync(next) {
      const before = wanted && applies();
      wanted = next;
      // Friday started again on a folder with a first commit: nothing here applies any more.
      if (!startedWithoutGit(ctx.store.select('board'))) need = 'unknown';
      // Read again now and then: a commit made in a terminal meanwhile changes what is missing.
      else if (wanted && !working && (need === 'unknown' || Date.now() - readAt > REREAD_MS)) void read();
      render();
      if (before !== (wanted && applies())) opts.onChange();
    },
    blocks: () => wanted && applies(),
    destroy() {
      destroyed = true;
      el.remove();
    },
  };
}
