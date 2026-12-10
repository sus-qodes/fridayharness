/**
 * The decisions of a turn, in the conversation (2026-12-05). A turn's work names what waits for
 * the person by id (`TurnWork.decisions`); each id is looked up in the board and shown with the
 * card or the dialog every other place uses for it:
 *
 * - an approval: `approvalCard`, the same card as the rail and the Notch;
 * - a question: `questionCard`;
 * - a proposed plan: an entry that opens the plan review;
 * - handed-in work the person is the one to check: an entry with **Run checks** and **View
 *   changes** on it, and "Details…" for the "Review changes" dialog the waiting list opens;
 * - finished work to land: an entry with **Merge into <branch>** and **View changes** on it, and
 *   "Details…" for the Merge dialog.
 *
 * The buttons on the entry (2026-12-10). After an agent finished a one-line change a person
 * clicked seven times: a dialog to run the checks and one to close it, a dialog to merge, its
 * button, the confirmation, and Close. The two steps are on the entry now. Run checks is the same
 * request the dialog sends. Merge reads what merging would do first and merges only when nothing
 * is in the way, after the one confirmation every merge has; anything else opens the Merge dialog,
 * which says what is in the way (`panels/land-action.ts`).
 *
 * Nothing is decided by code of the Chat's own: one decision has one implementation and one id
 * everywhere, so deciding it here clears it everywhere. A decision that is no longer on the board
 * (decided elsewhere, expired, landed) shows nothing. Cards are kept by id across re-reads, so one
 * that did not change keeps its armed buttons and its focus.
 */
import type { ApprovalRow, EscalationView, LandPlanView, TurnDecision, UiSnapshot } from '@friday/protocol';
import { type ApprovalCard, approvalCard } from '../governance/approval-card.js';
import { pendingApprovals } from '../governance/decisions.js';
import { questionCard } from '../governance/question-card.js';
import { visible } from '../model/text.js';
import { errorOf } from '../panels/common.js';
import { intoWords, mergeNow, mergesCleanly, readLandPlan } from '../panels/land-action.js';
import { checksToast, FOLDER_GONE } from '../panels/verify-panel.js';
import { type AppContext, type Component, openDrawer, openModal } from '../shell/context.js';
import { button, type Child, h, setText } from '../ui/dom.js';
import { cleanText, plural, truncate } from '../ui/format.js';
import { icon } from '../ui/svg.js';

export interface DecisionSlot {
  readonly el: HTMLElement;
  /**
   * Shows the cards of these decisions as the board has them now. `workerOf` names a worker by its
   * agent key the way the message's own lines do ("Codex"); null when they do not know it.
   */
  sync(decisions: readonly TurnDecision[], workerOf?: (agentKey: string) => string | null): void;
  /** Whether finished work shows here now: changes to check, or to merge. */
  hasResult(): boolean;
  destroy(): void;
}

interface Shown {
  el: HTMLElement;
  sig: string;
  card: Component | null;
  kind: Found['kind'];
}

type Found =
  | { kind: 'approval'; sig: string; approval: ApprovalRow }
  | { kind: 'question'; sig: string; escalation: EscalationView }
  | { kind: 'plan'; sig: string; goalId: string; version: number; tasks: number; summary: string | null }
  | { kind: 'check'; sig: string; taskId: string; worker: string | null }
  | { kind: 'land'; sig: string; goalId: string; request: string };

/** The decision as the board has it; null when it is no longer there to decide. */
export function findDecision(
  board: UiSnapshot | null,
  decision: TurnDecision,
  now: number,
  workerOf: (agentKey: string) => string | null = () => null,
): Found | null {
  if (!board) return null;
  if (decision.kind === 'approval') {
    const approval = pendingApprovals(board, now).find((a) => a.approval_id === decision.id);
    return approval ? { kind: 'approval', sig: JSON.stringify(approval), approval } : null;
  }
  if (decision.kind === 'question') {
    const escalation = board.escalations.find((e) => e.escalation_id === decision.id && e.status === 'pending');
    return escalation ? { kind: 'question', sig: JSON.stringify(escalation), escalation } : null;
  }
  if (decision.kind === 'plan') {
    for (const [goalId, plans] of Object.entries(board.plans ?? {})) {
      const p = plans?.proposed;
      if (!p || p.plan_id !== decision.id) continue;
      return {
        kind: 'plan',
        sig: JSON.stringify([goalId, p.version, p.tasks.length, p.summary]),
        goalId,
        version: p.version,
        tasks: p.tasks.length,
        summary: p.summary ?? null,
      };
    }
    return null;
  }
  if (decision.kind === 'check') {
    // The id is the task's. Once its checks run, or are done, there is nothing left to start here.
    const task = board.tasks.find((t) => t.task_id === decision.id);
    if (task?.status !== 'READY_FOR_VERIFICATION') return null;
    // The worker by the name of its tool, as the line above the entry says it: never its agent key.
    const worker = task.agent_key ? workerOf(task.agent_key) : null;
    return { kind: 'check', sig: JSON.stringify([task.task_id, worker]), taskId: task.task_id, worker };
  }
  // A kind this page does not know (a newer Friday) is not shown as something else.
  if (decision.kind !== 'land') return null;
  // Landing is decided per goal: the id is the goal's.
  const goal = board.goals.find((g) => g.goal_id === decision.id);
  if (!goal || board.goal_landing?.[goal.goal_id]?.landed) return null;
  return {
    kind: 'land',
    sig: JSON.stringify([goal.goal_id, goal.request]),
    goalId: goal.goal_id,
    request: goal.request,
  };
}

function entry(kind: 'plan' | 'check' | 'land', title: string, line: Child, ...actions: Child[]): HTMLElement {
  return h(
    'section',
    { class: ['ch-entry', `ch-entry-${kind}`], role: 'group', aria: { label: title } },
    h(
      'div',
      { class: 'ch-entry-text' },
      h('strong', { class: 'ch-entry-title' }, title),
      typeof line === 'string' ? h('span', { class: 'muted' }, line) : line,
    ),
    h('div', { class: 'ch-entry-actions' }, ...actions),
  );
}

/** The dialog a card's step also has, for what the card leaves out. */
function detailsButton(ctx: AppContext, kind: 'verify' | 'land', id: string, label: string): HTMLButtonElement {
  return button('Details…', () => openModal(ctx, { kind, id }), {
    class: 'btn btn-ghost ch-entry-open',
    aria: { haspopup: 'dialog' },
    ariaLabel: label,
  });
}

/**
 * Finished work the person is the one to check: the checks start here, with the request the
 * "Review changes" dialog sends. Once they run the task has left this status and the entry goes;
 * the message's own lines say "Running checks…" and then what they found.
 */
function checkEntry(ctx: AppContext, found: Extract<Found, { kind: 'check' }>): Shown {
  const { taskId } = found;
  let running = false;
  const label = h('span', null, 'Run checks');
  const run = button([icon('play', 14), label], () => void runChecks(), { class: 'btn btn-primary ch-entry-run' });

  async function runChecks() {
    if (running) return;
    running = true;
    run.disabled = true;
    setText(label, 'Running checks…');
    let gone = false;
    const r = await ctx.act(
      'Couldn’t run the checks',
      async () => {
        try {
          return await ctx.api.verify(taskId);
        } catch (e) {
          if (!FOLDER_GONE.test(errorOf(e).message)) throw e;
          gone = true;
          return null;
        }
      },
      (x) => (x ? checksToast(x.verification?.status ?? 'PASSED') : ''),
    );
    running = false;
    run.disabled = false;
    setText(label, 'Run checks');
    if (gone) {
      // The task's worktree was deleted: the dialog says so and makes it again from the branch.
      ctx.toast({
        kind: 'warn',
        text: 'The task’s worktree is gone',
        detail: 'Select Run checks in the dialog to recreate it from the task’s branch.',
      });
      openModal(ctx, { kind: 'verify', id: taskId });
    } else if (r) ctx.refresh();
  }

  const who = found.worker ?? 'The agent';
  return {
    el: entry(
      'check',
      'Ready for review',
      `${who} finished. The checks haven’t run yet.`,
      run,
      button('View changes', () => openDrawer(ctx, { kind: 'diff', id: taskId }), { class: 'btn ch-entry-view' }),
      detailsButton(ctx, 'verify', taskId, 'Details of this review'),
    ),
    sig: found.sig,
    card: null,
    kind: 'check',
  };
}

const LAND_LINE = 'Merging puts the changes into your project’s branch. Nothing is pushed.';

/** What the entry says of a merge, from what the daemon read of it. */
export function landLine(plan: LandPlanView | null): string {
  if (mergesCleanly(plan)) {
    return `The changes go into ${intoWords(plan)}, the branch your project folder is on. Nothing is pushed.`;
  }
  if (plan?.state === 'blocked') return 'Something in your project folder is in the way. Select Merge… to see what.';
  return LAND_LINE;
}

/**
 * Finished work to merge. What merging would do is read when the entry is drawn, so the button
 * says where the changes go ("Merge into main") only when one click does merge; otherwise it is
 * "Merge…", which opens the dialog. The click reads it again: the folder may have changed.
 */
function landEntry(ctx: AppContext, found: Extract<Found, { kind: 'land' }>): Shown {
  const { goalId } = found;
  let plan: LandPlanView | null = null;
  let merging = false;
  let gone = false;
  const label = h('span', null, 'Merge…');
  const line = h('span', { class: 'muted' }, LAND_LINE);
  const merge = button(label, () => void go(), {
    class: 'btn btn-primary ch-entry-merge',
    aria: { haspopup: 'dialog' },
  });
  const details = detailsButton(ctx, 'land', goalId, 'Details of this merge');
  details.hidden = true;

  function render() {
    const clean = mergesCleanly(plan);
    setText(label, merging ? 'Merging…' : clean ? `Merge into ${intoWords(plan)}` : 'Merge…');
    merge.disabled = merging;
    if (clean) merge.removeAttribute('aria-haspopup');
    else merge.setAttribute('aria-haspopup', 'dialog');
    // "Merge…" is the dialog already.
    details.hidden = !clean;
    setText(line, landLine(plan));
  }

  async function read() {
    const p = await readLandPlan(ctx, goalId);
    if (gone) return;
    plan = p;
    render();
    // Merged outside Friday: reading the plan recorded it, and the board says so next.
    if (p?.state === 'landed') ctx.refresh();
  }

  async function go() {
    if (merging) return;
    merging = true;
    render();
    const done = await mergeNow(ctx, goalId);
    merging = false;
    if (gone) return;
    render();
    if (done !== 'merged') await read();
  }

  void read();
  const el = entry(
    'land',
    'Ready to merge',
    line,
    merge,
    button('View changes', () => openDrawer(ctx, { kind: 'diff', id: goalId, tab: 'goal' }), {
      class: 'btn ch-entry-view',
    }),
    details,
  );
  return {
    el,
    sig: found.sig,
    card: {
      el,
      destroy() {
        gone = true;
      },
    },
    kind: 'land',
  };
}

export function decisionSlot(ctx: AppContext): DecisionSlot {
  const el = h('div', { class: 'ch-decisions', hidden: true });
  const shown = new Map<string, Shown>();

  function make(found: Found): Shown {
    if (found.kind === 'approval') {
      const card = approvalCard(ctx, found.approval);
      return { el: card.el, sig: found.sig, card, kind: 'approval' };
    }
    if (found.kind === 'question') {
      const card = questionCard(ctx, found.escalation);
      return { el: card.el, sig: found.sig, card, kind: 'question' };
    }
    if (found.kind === 'plan') {
      const line = [
        `Version ${found.version}`,
        plural(found.tasks, 'task'),
        found.summary ? truncate(visible(cleanText(found.summary)), 160) : null,
      ]
        .filter(Boolean)
        .join(' · ');
      const review = button('Review plan', () => openModal(ctx, { kind: 'plan-review', id: found.goalId }), {
        class: 'btn ch-entry-open',
        aria: { haspopup: 'dialog' },
      });
      return {
        el: entry('plan', 'A plan needs your approval', `${line}. Nothing starts until you approve it.`, review),
        sig: found.sig,
        card: null,
        kind: 'plan',
      };
    }
    if (found.kind === 'check') return checkEntry(ctx, found);
    return landEntry(ctx, found);
  }

  function drop(key: string): void {
    const s = shown.get(key);
    if (!s) return;
    s.card?.destroy();
    s.el.remove();
    shown.delete(key);
  }

  return {
    el,
    sync(decisions, workerOf) {
      const board = ctx.store.select('board');
      const now = ctx.now();
      const keep = new Set<string>();
      let index = 0;
      for (const decision of decisions) {
        const key = `${decision.kind}:${decision.id}`;
        if (keep.has(key)) continue;
        const found = findDecision(board, decision, now, workerOf);
        if (!found) continue;
        keep.add(key);
        let s = shown.get(key);
        if (s && s.sig !== found.sig) {
          if (found.kind === 'approval' && s.card) {
            // The same request, changed: the card shows it, and its buttons wait again.
            (s.card as ApprovalCard).update(found.approval);
            s.sig = found.sig;
          } else {
            drop(key);
            s = undefined;
          }
        }
        if (!s) {
          s = make(found);
          shown.set(key, s);
        }
        // Moved only when out of place: moving the focused card would drop its focus.
        const at = el.children[index];
        if (at !== s.el) el.insertBefore(s.el, at ?? null);
        index += 1;
      }
      for (const key of [...shown.keys()]) if (!keep.has(key)) drop(key);
      el.hidden = shown.size === 0;
    },
    hasResult() {
      for (const s of shown.values()) if (s.kind === 'check' || s.kind === 'land') return true;
      return false;
    },
    destroy() {
      for (const key of [...shown.keys()]) drop(key);
      el.remove();
    },
  };
}
