/**
 * The links between the Chat and the board (2026-12-05, docs/CHAT_PLAN.md section 6): a goal on
 * the Canvas and a row of "Waiting for you" open their conversation at the message they belong to;
 * a message in a conversation shows its work on the Canvas.
 *
 * A link never decides anything. A decision keeps its one card with its one id wherever it shows:
 * the conversation a link opens holds the same card under the message that waits.
 *
 * Kept apart from the Chat view (`index.ts`) so the board's own parts can link here without
 * loading it.
 */
import type { UiSnapshot } from '@friday/protocol';
import { FINISHED_GOALS, TERMINAL_STATUSES } from '../model/board.js';
import type { WaitingItem } from '../notch/derive.js';
import { type AppContext, openConversation } from '../shell/context.js';
import { button, h } from '../ui/dom.js';

/**
 * Shows the Chat on the conversation of a goal, at the message that goal was made from. A goal
 * made on the board or from a terminal gets its conversation on first use; one that has it is
 * opened in the same one.
 */
export async function openGoalConversation(ctx: AppContext, goalId: string): Promise<void> {
  const r = await ctx.act('Open the conversation', () => ctx.api.goalConversation(goalId));
  if (r?.conversation_id) openConversation(ctx, r.conversation_id, { goal: goalId });
}

/**
 * The goal a row of "Waiting for you" belongs to; null for what belongs to no goal (a memory to
 * review, the project's settings, a message about nothing in particular, a task without a goal).
 */
export function goalOfWaiting(board: UiSnapshot | null, item: WaitingItem): string | null {
  const ofTask = (taskId: string | null | undefined): string | null =>
    (taskId && board?.tasks.find((t) => t.task_id === taskId)?.goal_id) || null;
  switch (item.kind) {
    case 'plan':
    case 'land':
    case 'answer':
      return item.goalId;
    case 'question':
      return item.escalation.goal_id ?? ofTask(item.taskId);
    case 'approval':
    case 'message':
      return ofTask(item.taskId);
    case 'waiting':
    case 'verify':
    case 'turn':
    case 'quiet':
    case 'stopped':
    case 'asking':
      return item.task.goal_id ?? ofTask(item.taskId);
    default:
      return null;
  }
}

/**
 * "Open conversation" under a row of "Waiting for you": the conversation opens at the message that
 * waits, with the same decision card there. The row itself keeps what it did before.
 */
export function conversationLink(ctx: AppContext, goalId: string): HTMLElement {
  const link = button(
    'Open conversation',
    () => {
      if (link.disabled) return;
      link.disabled = true;
      void openGoalConversation(ctx, goalId).finally(() => {
        link.disabled = false;
      });
    },
    {
      class: 'ch-open-link',
      title: 'Open the conversation this belongs to. What waits for you is there too, under its message.',
      dataset: { action: 'open-conversation', goal: goalId },
    },
  );
  return h('div', { class: 'ch-open-row' }, link);
}

/** Whether a goal's card can be shown on the Canvas: the board still lists the goal. */
export function onCanvas(board: UiSnapshot | null, goalId: string | null | undefined): boolean {
  return !!goalId && !!board?.goals.some((g) => g.goal_id === goalId);
}

/**
 * "Show on canvas" on a message: the Canvas, with the task of that message selected and brought
 * into view (for a plan, the first task of its goal; the goal's own card while it has none).
 * Finished work the board hides is shown again first, or there would be nothing to look at.
 */
export function showOnCanvas(ctx: Pick<AppContext, 'store'>, at: { goalId: string; taskId?: string | null }): void {
  const board = ctx.store.select('board');
  const goal = board?.goals.find((g) => g.goal_id === at.goalId) ?? null;
  const tasks = board?.tasks ?? [];
  const task =
    (at.taskId ? tasks.find((t) => t.task_id === at.taskId) : null) ??
    tasks.find((t) => t.goal_id === at.goalId) ??
    null;
  const finished = (goal && FINISHED_GOALS.has(goal.status)) || (task && TERMINAL_STATUSES.has(task.status));
  if (finished && !ctx.store.select('prefs').showFinished) ctx.store.patch('prefs', { showFinished: true });
  // The board first, in a change of its own: a hidden board has no size to move its camera in.
  ctx.store.patch('ui', { activeView: 'canvas', drawer: null });
  const card = task?.task_id ?? (goal ? goal.goal_id : null);
  ctx.store.patch('ui', { selectedTaskId: task?.task_id ?? null, ...(card ? { revealId: card } : {}) });
}
