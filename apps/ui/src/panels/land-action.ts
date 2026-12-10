/**
 * Merging a goal, said and done one way (2026-12-10). The Merge dialog asked, merged and reported
 * in its own code; the Chat's result card now merges with one click, and the two must not differ
 * in what they ask or say. What is shared is here: the question a browser asks (the desktop shows
 * its own for the same route, `confirm_and_send`), what a merge reports, and the merge from one
 * click.
 *
 * One click merges only when nothing needs explaining: the plan the daemon reads says `ready`, the
 * goal has commits to bring, and no agent works in the project folder. In every other case (a file
 * of the person's in the way, a merge in progress, a detached HEAD, an older daemon that reads no
 * plan) the Merge dialog opens, which says what is in the way and offers what can be done about it.
 */
import type { LandPlanView } from '@friday/protocol';
import type { LandResult } from '../api/client.js';
import { visible } from '../model/text.js';
import { type AppContext, type ConfirmOptions, openModal } from '../shell/context.js';

export const filesWord = (n: number): string => (n === 1 ? '1 file' : `${n} files`);

/** The branch a merge goes into, as the plan read it. */
export function intoWords(plan: Pick<LandPlanView, 'into'> | null): string {
  return plan?.into ? visible(plan.into) : 'the current branch';
}

/** Agents at work in the project folder now, in a sentence; null when none is (2026-11-18). */
export function busyWords(plan: Pick<LandPlanView, 'state' | 'busy'> | null): string | null {
  const busy = plan?.state === 'ready' ? (plan.busy ?? []) : [];
  if (!busy.length) return null;
  const names = busy.map((k) => visible(k)).join(' and ');
  return `${names} ${busy.length === 1 ? 'is' : 'are'} working in your project folder right now. Merging changes files under ${busy.length === 1 ? 'it' : 'them'}, so it’s best to merge when that work is done.`;
}

/** What a browser asks before a merge; `aside`: the files in its way are kept and set aside first. */
export function mergeQuestion(plan: LandPlanView | null, branch: string, aside = false): ConfirmOptions {
  const into = intoWords(plan);
  if (aside) {
    const n = plan?.in_the_way?.count ?? 0;
    return {
      title: 'Set files aside and merge?',
      body: [
        `Friday keeps a copy of ${filesWord(n)} exactly as ${n === 1 ? 'it is' : 'they are'} now, puts the folder back to your last commit for ${n === 1 ? 'it' : 'them'}, and then merges ${visible(branch)} into ${into}.`,
        'Afterwards you can restore your copy from here. If Git can’t merge cleanly, your files are written back and nothing changes.',
      ],
      confirmLabel: 'Set aside and merge',
    };
  }
  const busy = busyWords(plan);
  return {
    title: `Merge into ${into}?`,
    body: [
      `This merges ${visible(branch)} into ${into}, the branch your project folder has checked out, the same as running "git merge" there.`,
      'If Git can’t merge cleanly, nothing changes and Friday shows the reason.',
      ...(busy ? [busy] : []),
    ],
    confirmLabel: busy ? 'Merge anyway' : 'Merge',
  };
}

/** What a merge that went through says. */
export function mergedWords(x: LandResult): string {
  return x.status === 'already'
    ? `Nothing to merge. ${x.into} already has this goal’s changes.`
    : `Merged into ${x.into}${x.fast_forward ? ' (fast-forward)' : ''}. Not pushed yet.${x.set_aside ? ` ${filesWord(x.set_aside.count)} set aside.` : ''}`;
}

/** A plan as the daemon gave it; null for anything else (an older daemon answers something else). */
export function asLandPlan(read: unknown): LandPlanView | null {
  const p = read as Partial<LandPlanView> | null;
  if (!p || typeof p.state !== 'string') return null;
  return { ...(p as LandPlanView), files: Array.isArray(p.files) ? p.files : [] };
}

/** Whether one click may merge: nothing is in the way, and nothing needs saying first. */
export function mergesCleanly(plan: LandPlanView | null): boolean {
  return Boolean(plan && plan.state === 'ready' && plan.into && plan.commits > 0 && !plan.busy?.length);
}

/** Reads what merging a goal would do now; null when the daemon did not say. */
export async function readLandPlan(ctx: AppContext, goalId: string): Promise<LandPlanView | null> {
  try {
    return asLandPlan(await ctx.api.landPlan(goalId));
  } catch {
    return null;
  }
}

/**
 * Merges a goal from one click, with one confirmation. `merged`: it is in the person's branch (now,
 * or it already was); `dialog`: the Merge dialog was opened, because something is in the way or
 * needs saying; `stopped`: the person said no, or the merge failed (said in a toast).
 */
export async function mergeNow(ctx: AppContext, goalId: string): Promise<'merged' | 'dialog' | 'stopped'> {
  // Read again at the click: the folder may have changed since the card was drawn.
  const plan = await readLandPlan(ctx, goalId);
  if (plan?.state === 'landed') {
    // Merged outside Friday meanwhile; reading the plan recorded it.
    ctx.toast({ kind: 'info', text: `Already merged into ${intoWords(plan)}.` });
    ctx.refresh();
    return 'merged';
  }
  if (!plan || !mergesCleanly(plan)) {
    openModal(ctx, { kind: 'land', id: goalId });
    return 'dialog';
  }
  // The desktop shows its own dialog for this route (`confirm_and_send`); a browser asks here.
  if (!ctx.platform.desktop && !(await ctx.confirm(mergeQuestion(plan, plan.branch)))) return 'stopped';
  const r = await ctx.act('Couldn’t merge the goal', () => ctx.api.landGoal(goalId), mergedWords);
  if (!r) return 'stopped';
  ctx.refresh();
  return 'merged';
}
