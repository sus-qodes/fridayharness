/**
 * The decisions of a turn, in the conversation (2026-12-05). A turn's work names what waits for
 * the person by id (`TurnWork.decisions`); each id is looked up in the board and shown with the
 * card or the dialog every other place uses for it:
 *
 * - an approval: `approvalCard`, the same card as the rail and the Notch;
 * - a question: `questionCard`;
 * - a proposed plan: an entry that opens the plan review;
 * - handed-in work the person is the one to check: an entry that opens the "Check the task"
 *   dialog, the one "Work to check" of the waiting list opens (2026-12-06);
 * - finished work to land: an entry that opens the Land dialog.
 *
 * Nothing is decided by code of the Chat's own: one decision has one implementation and one id
 * everywhere, so deciding it here clears it everywhere. A decision that is no longer on the board
 * (decided elsewhere, expired, landed) shows nothing. Cards are kept by id across re-reads, so one
 * that did not change keeps its armed buttons and its focus.
 */
import type { ApprovalRow, EscalationView, TurnDecision, UiSnapshot } from '@friday/protocol';
import { type ApprovalCard, approvalCard } from '../governance/approval-card.js';
import { pendingApprovals } from '../governance/decisions.js';
import { questionCard } from '../governance/question-card.js';
import { visible } from '../model/text.js';
import { type AppContext, type Component, openModal } from '../shell/context.js';
import { button, h } from '../ui/dom.js';
import { cleanText, plural, truncate } from '../ui/format.js';

export interface DecisionSlot {
  readonly el: HTMLElement;
  /**
   * Shows the cards of these decisions as the board has them now. `workerOf` names a worker by its
   * agent key the way the message's own lines do ("Codex"); null when they do not know it.
   */
  sync(decisions: readonly TurnDecision[], workerOf?: (agentKey: string) => string | null): void;
  destroy(): void;
}

interface Shown {
  el: HTMLElement;
  sig: string;
  card: Component | null;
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

function entry(kind: 'plan' | 'check' | 'land', title: string, line: string, action: HTMLButtonElement): HTMLElement {
  return h(
    'section',
    { class: ['ch-entry', `ch-entry-${kind}`], role: 'group', aria: { label: title } },
    h(
      'div',
      { class: 'ch-entry-text' },
      h('strong', { class: 'ch-entry-title' }, title),
      h('span', { class: 'muted' }, line),
    ),
    action,
  );
}

export function decisionSlot(ctx: AppContext): DecisionSlot {
  const el = h('div', { class: 'ch-decisions', hidden: true });
  const shown = new Map<string, Shown>();

  function make(found: Found): Shown {
    if (found.kind === 'approval') {
      const card = approvalCard(ctx, found.approval);
      return { el: card.el, sig: found.sig, card };
    }
    if (found.kind === 'question') {
      const card = questionCard(ctx, found.escalation);
      return { el: card.el, sig: found.sig, card };
    }
    if (found.kind === 'plan') {
      const line = [
        `Version ${found.version}`,
        plural(found.tasks, 'task'),
        found.summary ? truncate(visible(cleanText(found.summary)), 160) : null,
      ]
        .filter(Boolean)
        .join(' · ');
      const review = button('Review the plan', () => openModal(ctx, { kind: 'plan-review', id: found.goalId }), {
        class: 'btn ch-entry-open',
        aria: { haspopup: 'dialog' },
      });
      return {
        el: entry('plan', 'A plan waits for your approval', `${line}. Nothing starts before you approve it.`, review),
        sig: found.sig,
        card: null,
      };
    }
    if (found.kind === 'check') {
      // The same dialog as "Work to check" in the waiting list: what was claimed, what changed, the checks.
      const check = button('Check the work…', () => openModal(ctx, { kind: 'verify', id: found.taskId }), {
        class: 'btn ch-entry-open',
        aria: { haspopup: 'dialog' },
      });
      const who = found.worker ?? 'The worker';
      return {
        el: entry(
          'check',
          'The work waits for your check',
          `${who} says it is done. You see what changed and run the checks.`,
          check,
        ),
        sig: found.sig,
        card: null,
      };
    }
    const land = button('Land…', () => openModal(ctx, { kind: 'land', id: found.goalId }), {
      class: 'btn ch-entry-open',
      aria: { haspopup: 'dialog' },
    });
    return {
      el: entry(
        'land',
        'The work is ready to land',
        'Landing puts it into your project. You see what it does before anything is merged.',
        land,
      ),
      sig: found.sig,
      card: null,
    };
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
    destroy() {
      for (const key of [...shown.keys()]) drop(key);
      el.remove();
    },
  };
}
