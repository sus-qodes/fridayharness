/**
 * The goal card (handoff Part 04 §2, plan §7.3): goal id, the request (or the planner's objective),
 * a status pill, the human's constraints as pills with the planner's inferred ones marked, a
 * progress bar (completed of total), the plan badge (version, a proposed revision waiting), the
 * integration state, and "Ready to merge" once the goal is completed (FD-27). An open goal without
 * a plan, active or proposed, offers "Write plan" and, while a planner is ready, "Plan with
 * Friday": the card is the way back to a plan after its editor was closed or the page
 * reloaded. Once the goal has tasks, one line says what Friday did for it (plan M12.7), read from
 * the goal detail's `summary` and refreshed when the goal's tasks change; the full set, one row per
 * fact, is the line's tooltip and the landing dialog's "What Friday did".
 */
import type { AnswerView, GoalSummary, UiSnapshot } from '@friday/protocol';
import { openGoalConversation } from '../chat/links.js';
import type { GoalGroup } from '../model/board.js';
import { GOAL_WORDS, wordsFor } from '../model/status.js';
import { type StoryLine, storyOfGoal } from '../model/story.js';
import { type AppContext, openModal } from '../shell/context.js';
import { button, h, replace, setVar, toggleClass } from '../ui/dom.js';
import { cleanText, compact, plural, truncate, usd } from '../ui/format.js';
import { actionButton, badge, fingerprint, type NodeView, nodeIcon, pill, type Tone } from './common.js';

export interface GoalCardModel {
  group: GoalGroup;
}

const GOAL_TONE: Record<string, Tone> = { OPEN: 'info', ACTIVE: 'good', COMPLETED: 'good', CANCELLED: 'muted' };

/** Where a question's answer stands, as the badge on its card. */
function answerBadge(a: AnswerView | null): HTMLElement {
  const who = a?.agent_key ? truncate(cleanText(a.agent_key), 30) : 'An agent';
  if (!a || a.state === 'waiting')
    return badge('Queued', 'muted', 'Waiting for an agent. It starts as soon as one is idle.');
  if (a.state === 'answering')
    return badge(`${who} is answering`, 'info', 'Reading the project and writing the answer');
  if (a.state === 'ready')
    return badge(a.read ? 'Answered' : 'Answer ready', 'good', `${who} answered. Nothing was changed.`);
  if (a.state === 'failed') return badge('No answer', 'warn', `${who} ended without an answer`);
  return badge('Canceled', 'muted');
}

/** What each kind of line is called, for whoever does not see its mark. */
const STORY_WORD: Record<StoryLine['tone'], string> = {
  you: 'Needs input',
  work: 'Running',
  wait: 'Waiting',
  done: 'Done',
};

/** The goal's story: one line per task, what needs the person first. */
function storyList(lines: readonly StoryLine[]): HTMLElement {
  return h(
    'ul',
    { class: 'nd-story', aria: { label: 'Task status' } },
    lines.map((l) =>
      h(
        'li',
        { class: ['nd-story-line', `nd-story-${l.tone}`], title: `${STORY_WORD[l.tone]}: ${l.text}` },
        h('span', { class: 'nd-story-mark', aria: { hidden: 'true' } }),
        h('span', { class: 'visually-hidden' }, `${STORY_WORD[l.tone]}: `),
        h('span', { class: 'nd-story-text' }, l.text),
      ),
    ),
  );
}

/** "1 claim" / "3 claims". */
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "from 2 of 2 attempts": how many of the goal's agent runs the figures come from. */
const attemptsOf = (n: number, h: GoalSummary['hosts']) => `(from ${n} of ${count(h.attempts, 'attempt')})`;

/**
 * "184k tokens, $0.42 (from 2 of 2 attempts)": what the agents reported, as they reported it, with how
 * many of the goal's attempts the figures come from; the cost gets its own count when fewer hosts
 * named one. Null when no host reported anything.
 */
export function hostsWords(h: GoalSummary['hosts']): string | null {
  if (h.tokens === null && h.cost_usd === null) return null;
  const same = h.tokens === null || h.cost_usd === null || h.tokens_reporters === h.cost_reporters;
  if (same) {
    const parts = [
      h.tokens === null ? null : `${compact(h.tokens)} tokens`,
      h.cost_usd === null ? null : usd(h.cost_usd),
    ];
    return `${parts.filter(Boolean).join(', ')} ${attemptsOf(h.tokens === null ? h.cost_reporters : h.tokens_reporters, h)}`;
  }
  return `${compact(h.tokens as number)} tokens ${attemptsOf(h.tokens_reporters, h)}, ${usd(h.cost_usd as number)} ${attemptsOf(h.cost_reporters, h)}`;
}

/** ", retried" when every refused claim was retried, ", 1 retried" when fewer; nothing when none. */
const followed = (n: number, of: number, word: string) => (n === 0 ? '' : n === of ? `, ${word}` : `, ${n} ${word}`);

/**
 * The card's one line: the facts with something to say (plan M12.7), in a person's words since
 * 2026-11-18 ("3 of 3 tasks passed checks · 1 failed checks, retried · you were asked 2
 * times · 1 agent interrupted, resumed · agents used 184k tokens, $0.42 (from 2 of 2
 * attempts)"). A count of zero is left out of the line; a figure nobody reported is never
 * written as 0. Null while the goal has no work on record.
 */
export function goalSummaryLine(s: GoalSummary): string | null {
  if (s.tasks.total === 0 && s.hosts.attempts === 0 && s.planning.calls === 0) return null;
  const parts: string[] = [];
  if (s.tasks.total > 0) parts.push(`${s.tasks.verified} of ${plural(s.tasks.total, 'task')} passed checks`);
  if (s.claims_refused > 0) {
    parts.push(`${s.claims_refused} failed checks${followed(s.reworked, s.claims_refused, 'retried')}`);
  }
  if (s.held_for_human > 0) parts.push(`you were asked ${count(s.held_for_human, 'time')}`);
  if (s.refused_by_policy > 0) parts.push(`Friday denied ${count(s.refused_by_policy, 'action')}`);
  if (s.sessions_lost > 0) {
    parts.push(
      s.sessions_recovered === s.sessions_lost
        ? `${count(s.sessions_lost, 'agent')} interrupted, resumed`
        : s.sessions_recovered === 0
          ? `${count(s.sessions_lost, 'agent')} interrupted`
          : `${s.sessions_lost} agents interrupted, ${s.sessions_recovered} resumed`,
    );
  }
  const hosts = hostsWords(s.hosts);
  if (hosts) parts.push(`agents used ${hosts}`);
  if (s.planning.calls > 0) {
    parts.push(
      `Friday planned in ${count(s.planning.calls, 'call')}${s.planning.cost_usd === null ? '' : `, ${usd(s.planning.cost_usd)}`}`,
    );
  }
  return parts.join(' · ');
}

/**
 * The full set, one row per fact, for the landing dialog and the line's tooltip. Every row is a
 * count from Friday's records, so a zero is a fact and reads "None"; a figure nobody reported is
 * left out: no token figure for a goal whose hosts reported nothing, no planning row for a plan a
 * human wrote. Empty while the goal has no work on record.
 */
export function goalSummaryRows(s: GoalSummary): { label: string; value: string }[] {
  if (s.tasks.total === 0 && s.hosts.attempts === 0 && s.planning.calls === 0) return [];
  const none = (n: number, words: string) => (n === 0 ? 'None' : words);
  const rows = [
    { label: 'Tasks that passed checks', value: `${s.tasks.verified} of ${s.tasks.total}` },
    {
      label: 'Attempts that failed checks',
      value: none(s.claims_refused, `${s.claims_refused}${followed(s.reworked, s.claims_refused, 'retried')}`),
    },
    { label: 'Times an agent asked you', value: none(s.held_for_human, String(s.held_for_human)) },
    { label: 'Actions Friday denied', value: none(s.refused_by_policy, String(s.refused_by_policy)) },
    {
      label: 'Agents interrupted',
      value: none(s.sessions_lost, `${s.sessions_lost}${followed(s.sessions_recovered, s.sessions_lost, 'resumed')}`),
    },
  ];
  if (s.hosts.attempts > 0) {
    rows.push({
      label: 'Agent usage',
      value: hostsWords(s.hosts) ?? `Not reported ${attemptsOf(0, s.hosts)}`,
    });
  }
  if (s.planning.calls > 0) {
    rows.push({
      label: 'Planning',
      value: `${count(s.planning.calls, 'call')}${s.planning.cost_usd === null ? '' : `, ${usd(s.planning.cost_usd)}`}`,
    });
  }
  return rows;
}

/** The percentage shown on the bar (0 for a goal without tasks). */
export function progressPercent(p: { completed: number; total: number }): number {
  return p.total > 0 ? Math.round((p.completed / p.total) * 100) : 0;
}

/** "2 merged · 1 merge conflict", or null when nothing was merged into the goal yet. */
export function integrationText(i: GoalGroup['integration']): string | null {
  const parts: string[] = [];
  if (i.integrated) parts.push(`${i.integrated} merged`);
  if (i.conflicted) parts.push(`${i.conflicted} merge ${i.conflicted === 1 ? 'conflict' : 'conflicts'}`);
  if (i.failed) parts.push(`${i.failed} failed to merge`);
  if (i.not_needed) parts.push(`${i.not_needed} had nothing to merge`);
  return parts.length ? parts.join(' · ') : null;
}

/** What an open goal without a plan can do about it (null for any other goal). */
export function planNeed(
  g: Pick<GoalGroup, 'goal' | 'active' | 'proposed'>,
  board: Pick<UiSnapshot, 'brain' | 'brain_jobs'> | null,
): { planning: boolean; brain: boolean; reading: boolean } | null {
  if (g.goal.status !== 'OPEN' || g.active || g.proposed) return null;
  const planning = (board?.brain_jobs ?? []).some(
    (j) => j.goal_id === g.goal.goal_id && (j.kind === 'plan' || j.kind === 'replan'),
  );
  // Antigravity reads a copy of the project before it plans (2026-12-03): minutes, not seconds.
  const reading = board?.brain?.provider === 'antigravity';
  return { planning, brain: !planning && !!board?.brain?.planner_available, reading };
}

/** What the card says while its plan is written. */
export function planningWords(reading: boolean): string {
  return reading
    ? 'Antigravity is reading your project and writing the plan. This usually takes 1 to 3 minutes. You review the plan before anything starts.'
    : 'Friday is writing the plan. This usually takes 10 to 30 seconds. You review the plan before anything starts.';
}

export function createGoalNode(ctx: AppContext, initial: GoalCardModel): NodeView<GoalCardModel> {
  let model = initial;
  let printed = '';
  let destroyed = false;
  // What Friday did, read from the goal detail once the goal has tasks and again when they change.
  let summary: GoalSummary | null = null;
  let summaryPrint = '';
  const body = h('div', { class: 'nd-body' });
  const foot = h('div', { class: 'nd-foot nd-goal-foot' });
  const did = h('p', { class: ['nd-note-text', 'muted', 'nd-goal-did'], dataset: { role: 'did' } });

  /** The line and its tooltip from the summary on hand; hidden while there is nothing to say. */
  function renderDid(): void {
    const line = summary ? goalSummaryLine(summary) : null;
    if (!line) {
      did.hidden = true;
      did.textContent = '';
      did.removeAttribute('title');
      return;
    }
    did.hidden = false;
    did.textContent = line;
    did.title = goalSummaryRows(summary as GoalSummary)
      .map((r) => `${r.label}: ${r.value}`)
      .join('\n');
  }

  /** Reads the summary when the goal's work changed since the last read; a late answer for older work is dropped. */
  function loadSummary(print: string): void {
    if (print === summaryPrint) return;
    summaryPrint = print;
    const goalId = model.group.goal.goal_id;
    void (async () => {
      try {
        const detail = await ctx.api.goal(goalId);
        if (destroyed || print !== summaryPrint) return;
        summary = detail.summary ?? null;
      } catch {
        // The card keeps the last line it had; the landing dialog says when the read fails.
        if (destroyed || print !== summaryPrint) return;
      }
      renderDid();
    })();
  }
  const land = () => openModal(ctx, { kind: 'land', id: model.group.goal.goal_id });
  /** A question's answer (a goal of mode `ask`): where it is read. */
  const readAnswer = () => openModal(ctx, { kind: 'answer', id: model.group.goal.goal_id });
  /**
   * A completed goal's last step, from the board's `goal_landing`: merged already (it says into
   * which branch), work that was made in the project folder itself (nothing to merge: review and
   * commit), or ready to merge. Each opens the same dialog, which says what there is to do.
   */
  function landButton(goalId: string): HTMLElement {
    const landing = ctx.store.select('board')?.goal_landing?.[goalId];
    if (landing?.landed) {
      return button([nodeIcon('check', 13), `Merged into ${truncate(cleanText(landing.landed.into), 40)}`], land, {
        class: 'btn nd-land nd-landed',
        title: 'This goal was merged. Open it to see what changed.',
        dataset: { action: 'land', landing: 'landed' },
      });
    }
    if (landing?.work === 'folder') {
      return button([nodeIcon('check', 13), 'Review and commit'], land, {
        class: 'btn btn-primary nd-land',
        title: 'This goal’s changes are already in your project folder. Review and commit them.',
        dataset: { action: 'land', landing: 'folder' },
      });
    }
    return button([nodeIcon('check', 13), 'Ready to merge'], land, {
      class: 'btn btn-primary nd-land',
      title: `Merge friday/goal-${goalId}`,
      dataset: { action: 'land' },
    });
  }
  /**
   * Cancels a goal that is open or running (2026-11-17): before, only an integration conflict's
   * card offered it, so a goal nobody wanted any more stayed on the board for good. The desktop
   * asks in its own dialog (`confirm_and_send`); a browser asks here.
   */
  const cancelGoal = async () => {
    const goalId = model.group.goal.goal_id;
    if (!ctx.platform.desktop) {
      const ok = await ctx.confirm({
        title: 'Cancel this goal?',
        body: [
          'Every unfinished task in this goal is canceled, and the agents working on them are stopped.',
          'The work already done is kept. The goal branch and its commits stay, and nothing is merged into your branches.',
        ],
        confirmLabel: 'Cancel goal',
        cancelLabel: 'Keep goal',
        danger: true,
      });
      if (!ok) return;
    }
    const r = await ctx.act(
      'Couldn’t cancel the goal',
      () => ctx.api.cancelGoal(goalId, 'canceled on the Canvas'),
      'Goal canceled',
    );
    if (r) ctx.refresh();
  };
  const writePlan = () => openModal(ctx, { kind: 'plan-editor', id: model.group.goal.goal_id, mode: 'first' });
  const brainPlan = async () => {
    const goalId = model.group.goal.goal_id;
    const r = await ctx.act('Couldn’t start planning', () => ctx.api.replan(goalId));
    if (!r) return;
    ctx.refresh();
    const result = typeof r.result === 'string' ? r.result : '';
    if (result.startsWith('proposed'))
      ctx.toast({ kind: 'success', text: 'Friday proposed a plan. Review it on the Canvas.' });
    else
      ctx.toast({
        kind: 'warn',
        text: 'Friday didn’t propose a plan',
        ...(result ? { detail: truncate(cleanText(result), 300) } : {}),
      });
  };
  const el = h(
    'div',
    {
      class: ['nd-card', 'nd-goal'],
      role: 'group',
      tabIndex: 0,
      dataset: { id: initial.group.id, kind: 'goal' },
      on: {
        keydown: (e) => {
          if (e.target === el && e.key === 'Enter' && model.group.goal.status === 'COMPLETED') {
            e.preventDefault();
            if (model.group.goal.mode === 'ask') readAnswer();
            else land();
          }
        },
      },
    },
    body,
    foot,
  );

  function render(force = false): void {
    const g = model.group;
    const goal = g.goal;
    const board = ctx.store.select('board');
    // The goal's work as the board knows it: a task's status or its last change moves the line,
    // which the card's own fingerprint below does not see (a refused claim leaves the progress as it was).
    if (g.progress.total > 0) {
      const tasks = (board?.tasks ?? []).filter((t) => t.goal_id === goal.goal_id);
      loadSummary(fingerprint([goal.status, goal.updated_at, g.progress, tasks.map((t) => [t.status, t.updated_at])]));
    }
    const need = planNeed(g, board);
    // A question (2026-11-18): the card says where its answer stands, and has nothing to plan or land.
    const asked = goal.mode === 'ask';
    const answer = asked ? (board?.answers?.[goal.goal_id] ?? null) : null;
    // Who finished, who is working on what, what waits and why (2026-11-18).
    const story = storyOfGoal(board, goal.goal_id);
    const print = fingerprint([
      goal,
      story,
      board?.goal_landing?.[goal.goal_id] ?? null,
      answer?.state,
      answer?.read,
      answer?.agent_key,
      g.progress,
      g.integration,
      g.active?.version,
      g.active?.status,
      g.proposed?.version,
      g.taskIds.length,
      need,
    ]);
    if (!force && print === printed) return;
    printed = print;

    const text = goal.objective || goal.request;
    const constraints = [
      ...goal.constraints.map((c) => ({ c, inferred: false })),
      ...goal.inferred_constraints.map((c) => ({ c, inferred: true })),
    ];
    const shown = constraints.slice(0, 4);
    const pct = progressPercent(g.progress);
    const bar = h('div', { class: 'nd-progress-fill' });
    setVar(bar, '--nd-progress', `${pct}%`);

    replace(
      body,
      h(
        'div',
        { class: 'nd-head', dataset: { dragHandle: '' } },
        // The id is for whoever looks for it: the tooltip of "Goal".
        nodeIcon('target', 14),
        h('span', { class: 'nd-id', title: `Goal ${goal.goal_id}` }, asked ? 'Question' : 'Goal'),
        h('span', { class: 'spacer' }),
        badge(wordsFor(GOAL_WORDS, goal.status), GOAL_TONE[goal.status] ?? 'muted'),
      ),
      h(
        'p',
        { class: 'nd-summary nd-goal-text', title: truncate(cleanText(goal.request), 2000) },
        truncate(cleanText(text), 300),
      ),
      constraints.length
        ? h(
            'div',
            { class: 'nd-constraints', aria: { label: 'Constraints' } },
            shown.map(({ c, inferred }) =>
              pill(
                inferred
                  ? [h('span', { class: 'nd-inferred-mark' }, 'Inferred'), truncate(cleanText(c), 60)]
                  : truncate(cleanText(c), 60),
                inferred ? 'nd-pill-inferred' : 'nd-pill-constraint',
                inferred
                  ? `Inferred by the planning model: ${truncate(cleanText(c), 300)}`
                  : truncate(cleanText(c), 300),
              ),
            ),
            constraints.length > shown.length ? pill(`+${constraints.length - shown.length}`, 'nd-pill-more') : null,
          )
        : null,
      h(
        'div',
        { class: 'nd-progress-row' },
        h(
          'div',
          {
            class: 'nd-progress',
            role: 'progressbar',
            aria: { valuemin: 0, valuemax: 100, valuenow: pct, label: 'Goal progress' },
          },
          bar,
        ),
        h(
          'span',
          { class: 'nd-progress-text' },
          `${pct}% (${g.progress.completed} of ${plural(g.progress.total, 'task')})`,
        ),
      ),
      // While the plan is written, the card says so in its body (2026-11-23): a small badge at its
      // foot was all there was, and for 10 to 30 seconds nothing seemed to happen.
      need?.planning
        ? h(
            'p',
            { class: 'nd-planning', role: 'status' },
            h('span', { class: 'nd-planning-dot', aria: { hidden: 'true' } }),
            planningWords(need.reading),
          )
        : null,
      story.length ? storyList(story) : null,
      did,
    );
    renderDid();

    const integration = integrationText(g.integration);
    replace(
      foot,
      asked
        ? answerBadge(answer)
        : // A change asked for in the Chat is one task and never has a plan: said so whatever its plan
          // record holds, and never as "No plan yet" (2026-12-10).
          goal.mode === 'do'
          ? badge('One task', 'muted', 'Started from your message, without a plan')
          : g.active
            ? badge(`Plan v${g.active.version}`, 'muted', truncate(cleanText(g.active.summary), 300))
            : need?.planning
              ? badge('Planning…', 'info', 'Friday is writing a plan for this goal')
              : need
                ? null
                : badge('No plan yet', 'muted'),
      g.proposed
        ? badge(`Plan v${g.proposed.version} proposed`, 'warn', 'A plan version is waiting for your review')
        : null,
      integration
        ? h(
            'span',
            {
              class: ['nd-integration', (g.integration.conflicted || g.integration.failed) > 0 && 'nd-integration-bad'],
            },
            nodeIcon('branch', 11),
            integration,
          )
        : null,
      h('span', { class: 'spacer' }),
      // Every goal has a conversation (2026-12-05): the card leads to it, at this goal's message.
      // A small button with its words in the tooltip, like Cancel: the foot has no room for words.
      button(nodeIcon('message', 13), () => void openGoalConversation(ctx, goal.goal_id), {
        class: 'btn btn-ghost btn-icon nd-open-conversation',
        title: 'Open the chat this goal belongs to, with its messages and decisions',
        ariaLabel: 'Open chat',
        dataset: { action: 'open-conversation' },
      }),
      // A goal whose plan runs can be changed (2026-11-17): the planner is asked from a note, or
      // the change is written in the editor; before, nothing on the card led to either.
      goal.status === 'ACTIVE' && g.active && !asked
        ? button('Change…', () => openModal(ctx, { kind: 'change-goal', id: goal.goal_id }), {
            class: 'btn btn-ghost nd-change-goal',
            title: 'Add, remove, or retry tasks in a new plan version. You review it before anything starts.',
            ariaLabel: 'Change goal',
            dataset: { action: 'change-goal' },
          })
        : null,
      // A small button with its words in the tooltip (2026-11-18): beside "Write the plan" and "Let
      // Friday plan" its words pushed them out of the card's right edge.
      goal.status === 'OPEN' || goal.status === 'ACTIVE'
        ? button(nodeIcon('close', 13), () => void cancelGoal(), {
            class: 'btn btn-ghost btn-icon nd-cancel-goal',
            title: 'Cancel goal. Unfinished tasks are canceled, and the work already done is kept.',
            ariaLabel: 'Cancel goal',
            dataset: { action: 'cancel-goal' },
          })
        : null,
      need
        ? actionButton('Write plan', 'goal', writePlan, {
            cls: 'nd-act-primary',
            action: 'write-plan',
            title: 'Write this goal’s plan in the plan editor',
          })
        : null,
      need?.brain
        ? actionButton('Plan with Friday', 'bolt', brainPlan, {
            action: 'brain-plan',
            busyLabel: 'Planning…',
            title: 'Ask Friday for a plan. You review it before anything starts.',
          })
        : null,
      asked && answer && (answer.state === 'ready' || answer.state === 'failed')
        ? button([nodeIcon('check', 13), answer.state === 'ready' ? 'Read answer' : 'View details'], readAnswer, {
            class: ['btn', answer.state === 'ready' && !answer.read ? 'btn-primary' : null, 'nd-land'],
            title:
              answer.state === 'ready' ? 'Open the answer to this question' : 'The attempt ended without an answer',
            dataset: { action: 'answer' },
          })
        : null,
      goal.status === 'COMPLETED' && !asked ? landButton(goal.goal_id) : null,
    );
    el.dataset.status = goal.status;
    el.setAttribute(
      'aria-label',
      `Goal ${wordsFor(GOAL_WORDS, goal.status).toLowerCase()}: ${truncate(cleanText(text), 120)}`,
    );
    toggleClass(el, 'nd-goal-done', goal.status === 'COMPLETED');
  }

  render(true);
  return {
    el,
    update(next) {
      model = next;
      render();
    },
    destroy() {
      destroyed = true;
      el.remove();
    },
  };
}
