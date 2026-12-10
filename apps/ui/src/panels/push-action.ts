/**
 * Pushing the project folder's branch from the interface (2026-12-10). After a merge the page said
 * "Not pushed yet" and left the person to a terminal; this is the line that stands there now.
 *
 * - The daemon's plan says what a push would do (`GET folder/push`): the line shows a button only
 *   when there are commits to push, says so when the remote already has them or when something is
 *   in the way, and shows nothing in a project without a remote.
 * - A push is asked about every time, with the branch, the remote and the commits that would go
 *   (the person's own among them). The desktop shows its own dialog for the route
 *   (`confirm_and_send`) and sends the commit it showed; a browser asks here, from a plan read at
 *   the click, and sends that plan's commit. The daemon pushes no other, and never forces.
 * - Friday never pushes by itself: there is no setting for it, and a merge does not push.
 */
import type { PushPlanView } from '@friday/protocol';
import type { PushResult } from '../api/client.js';
import { visible } from '../model/text.js';
import type { AppContext, ConfirmOptions } from '../shell/context.js';
import { button, h, replace } from '../ui/dom.js';
import { truncate } from '../ui/format.js';

const commitsWord = (n: number): string => (n === 1 ? '1 commit' : `${n} commits`);

const shown = (text: string | null, max = 80): string => truncate(visible(text ?? ''), max);

/** `origin/main`, as the plan names it. */
export function remoteBranchWords(plan: Pick<PushPlanView, 'remote' | 'remote_branch'>): string {
  return `${shown(plan.remote)}/${shown(plan.remote_branch)}`;
}

/** A plan as the daemon gave it; null for anything else (an older daemon answers something else). */
export function asPushPlan(read: unknown): PushPlanView | null {
  const p = read as Partial<PushPlanView> | null;
  if (!p || typeof p.state !== 'string') return null;
  return {
    ...(p as PushPlanView),
    commits: typeof p.commits === 'number' ? p.commits : 0,
    subjects: Array.isArray(p.subjects) ? p.subjects.filter((s): s is string => typeof s === 'string') : [],
  };
}

/** Whether the plan is one a push can be made from. */
export function pushable(plan: PushPlanView | null): plan is PushPlanView & { head: string } {
  return Boolean(
    plan && plan.state === 'ready' && plan.head && plan.branch && plan.remote && plan.remote_branch && plan.commits > 0,
  );
}

/** What a browser asks before a push (the desktop asks the same in its own window, confirm.rs). */
export function pushQuestion(plan: PushPlanView): ConfirmOptions {
  const branch = shown(plan.branch);
  const remote = shown(plan.remote);
  const at = plan.remote_url ? ` (${shown(plan.remote_url, 120)})` : '';
  const count = commitsWord(plan.commits);
  const subjects = plan.subjects.slice(0, 10).map((s) => `• ${shown(s, 100)}`);
  const more = plan.commits - subjects.length;
  return {
    title: `Push ${branch} to ${remote}?`,
    body: [
      plan.sets_upstream
        ? `This publishes ${branch} to ${remote}${at} as a new branch with ${count}, and makes it the upstream of ${branch}, the same way "git push -u" would in your project folder.`
        : `This sends ${count} from ${branch} to ${remoteBranchWords(plan)}${at}, the same way "git push" would in your project folder.`,
      `Every commit on ${branch} that ${remote} doesn’t have is sent, your own included.`,
      ...subjects,
      ...(more > 0 && subjects.length ? [`…and ${more} more`] : []),
      `Nothing is force-pushed. If ${remote} has commits your branch doesn’t have, Git refuses and nothing changes.`,
    ],
    confirmLabel: 'Push',
  };
}

/** What a push that went through says. */
export function pushedWords(r: PushResult): string {
  const where = `${shown(r.remote)}/${shown(r.remote_branch)}`;
  return r.status === 'already'
    ? `Nothing to push. ${where} already has these commits.`
    : `Pushed ${shown(r.branch)} to ${where}.`;
}

/** Reads what a push would do now; null when the daemon did not say. */
export async function readPushPlan(ctx: AppContext): Promise<PushPlanView | null> {
  try {
    return asPushPlan(await ctx.api.pushPlan());
  } catch {
    return null;
  }
}

/**
 * Pushes from one click, with one confirmation. `pushed`: the remote has the commits (now, or it
 * already had them); `stopped`: the person said no, there was nothing to push, or git refused
 * (said in a toast).
 */
export async function pushNow(ctx: AppContext): Promise<'pushed' | 'stopped'> {
  let head = '';
  if (!ctx.platform.desktop) {
    // Read again at the click: what is asked about is what the folder holds now.
    const plan = await readPushPlan(ctx);
    if (!pushable(plan)) {
      ctx.toast({
        kind: plan?.state === 'up_to_date' ? 'info' : 'warn',
        text: `Nothing was pushed. ${plan?.reason ?? 'Friday couldn’t check what a push would do.'}`,
      });
      return 'stopped';
    }
    if (!(await ctx.confirm(pushQuestion(plan)))) return 'stopped';
    head = plan.head;
  }
  // The desktop reads the plan itself, shows its own dialog and sends the commit it showed.
  const r = await ctx.act('Couldn’t push', () => ctx.api.pushFolder(head), pushedWords);
  return r ? 'pushed' : 'stopped';
}

/** How long a plan that was read stands before the line reads it again when it is drawn. */
export const PUSH_PLAN_FRESH_MS = 30_000;

export interface PushLine {
  readonly el: HTMLElement;
  /**
   * Draws the line for the folder as it is now. `key` names what the line stands under (the
   * merges the board shows): a new key reads the plan again at once, the same one only when what
   * was read has grown old.
   */
  sync(key: string): void;
  destroy(): void;
}

/**
 * The line under "Merged into main.": "Not pushed yet." with **Push to origin**, or where the
 * branch stands on its remote. Hidden in a project without a remote, and until the plan is read.
 */
export function pushLine(ctx: AppContext, opts: { onPushed?: () => void } = {}): PushLine {
  const el = h('div', { class: 'push-line', hidden: true });
  let plan: PushPlanView | null = null;
  let key: string | null = null;
  let readAt = 0;
  let reading = false;
  let busy = false;
  let destroyed = false;
  let print = '';

  function render(): void {
    if (destroyed) return;
    const state = plan?.state ?? 'unknown';
    const next = JSON.stringify([plan, busy]);
    if (next === print) return;
    print = next;
    el.dataset.state = state;
    if (!plan || state === 'no_remote' || state === 'unknown') {
      el.hidden = true;
      replace(el);
      return;
    }
    el.hidden = false;
    if (pushable(plan)) {
      const remote = shown(plan.remote, 40);
      replace(
        el,
        h('span', { class: 'push-text' }, `Not pushed yet. ${commitsWord(plan.commits)} to push.`),
        button(busy ? 'Pushing…' : `Push to ${remote}`, () => void push(), {
          class: 'btn btn-sm push-btn',
          disabled: busy,
          title: `Push ${shown(plan.branch)} to ${remoteBranchWords(plan)}. Friday asks first.`,
        }),
      );
      return;
    }
    replace(
      el,
      h(
        'span',
        { class: 'push-text muted' },
        state === 'up_to_date'
          ? `Up to date with ${remoteBranchWords(plan)}.`
          : `Not pushed. ${shown(plan.reason, 300)}`,
      ),
    );
  }

  async function read(): Promise<void> {
    if (reading || destroyed) return;
    reading = true;
    const next = await readPushPlan(ctx);
    reading = false;
    if (destroyed) return;
    readAt = ctx.now();
    plan = next;
    render();
  }

  async function push(): Promise<void> {
    if (busy || destroyed) return;
    busy = true;
    render();
    const done = await pushNow(ctx);
    busy = false;
    if (destroyed) return;
    // Whatever happened, the folder is read again: pushed, refused, or changed meanwhile.
    await read();
    render();
    if (done === 'pushed') opts.onPushed?.();
  }

  return {
    el,
    sync(next) {
      if (destroyed || busy) return;
      if (next !== key || ctx.now() - readAt > PUSH_PLAN_FRESH_MS) {
        key = next;
        void read();
      }
    },
    destroy() {
      destroyed = true;
      el.remove();
    },
  };
}
