/**
 * Plan review (plan §7.5, §7.3): the proposed version of a goal's plan, task by task with its
 * change (new, keep, rework, drop) and note, and its diff against the active version
 * (`plans/:id/diff`); Approve, or Reject with a note.
 *
 * 2026-11-17: a proposed plan was approve or reject, nothing between, and a note sent with a
 * rejection of a first plan went nowhere. Now:
 * - **Edit plan…** opens the plan in the editor as it was proposed; proposing the edited plan
 *   replaces it.
 * - **Request changes** rejects it and asks the planner for a new one from the note (shown while a
 *   planner is ready).
 */
import type { LivePlanTask, LivePlanVersion } from '@friday/protocol';
import { TASK_KIND } from '../model/status.js';
import { everyFile, hasHidden, scopeWords, visible } from '../model/text.js';
import { type AppContext, type Component, type ModalRequest, openModal } from '../shell/context.js';
import { button, h, replace, setText } from '../ui/dom.js';
import { cleanText, humanize, plural, stripEscapes, truncate } from '../ui/format.js';
import { ARMING_TEXT, armDecisions, type Clock } from './arming.js';
import { decisionText, errorText, HIDDEN_WARNING, nextId } from './common.js';

export interface PlanReviewOptions {
  clock?: Clock;
}

export const CHANGE_LOOK: Record<string, { label: string; tone: string }> = {
  new: { label: 'New', tone: 'badge-info' },
  keep: { label: 'Keep', tone: 'badge-muted' },
  rework: { label: 'Request changes', tone: 'badge-warn' },
  drop: { label: 'Drop', tone: 'badge-danger' },
};

interface DiffTask {
  key: string;
  summary?: string;
}

interface PlanDiffView {
  added: DiffTask[];
  dropped: DiffTask[];
  reworked: DiffTask[];
  changed: { task: DiffTask; fields: string[] }[];
  unchanged: number;
}

/** Reads the diff route's `diff` defensively (its type is the planner's, not the protocol's). */
/** A glob's fixed beginning: `backend/**` gives `backend/`, a plain path gives itself. */
const fixedPart = (glob: string): string => glob.replace(/[*?[{].*$/, '');

/**
 * Pairs of plan tasks that may change the same files and that neither depends on the other, by
 * key (2026-11-17). Friday never runs two such tasks at once, so the plan is slower than it looks;
 * the review says so before the person approves. The test is the coarse one delegation uses: one
 * write scope's fixed beginning lies under the other's.
 */
export function tasksOnSameFiles(
  tasks: readonly { key: string; depends_on: readonly string[]; scope?: { write?: readonly string[] } | null }[],
): [string, string][] {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const comesAfter = (a: string, b: string, seen = new Set<string>()): boolean => {
    if (seen.has(a)) return false;
    seen.add(a);
    const deps = byKey.get(a)?.depends_on ?? [];
    return deps.includes(b) || deps.some((d) => comesAfter(d, b, seen));
  };
  const meet = (x: readonly string[], y: readonly string[]) =>
    x.some((a) => y.some((b) => fixedPart(a).startsWith(fixedPart(b)) || fixedPart(b).startsWith(fixedPart(a))));
  const out: [string, string][] = [];
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      const a = tasks[i];
      const b = tasks[j];
      if (!a || !b) continue;
      const wa = a.scope?.write ?? [];
      const wb = b.scope?.write ?? [];
      if (!wa.length || !wb.length || !meet(wa, wb)) continue;
      if (comesAfter(a.key, b.key) || comesAfter(b.key, a.key)) continue;
      out.push([a.key, b.key]);
    }
  }
  return out;
}

export function readPlanDiff(raw: unknown): PlanDiffView | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const tasks = (v: unknown): DiffTask[] =>
    Array.isArray(v)
      ? v
          .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
          .map((t) => ({ key: String(t.key ?? '?'), ...(typeof t.summary === 'string' ? { summary: t.summary } : {}) }))
      : [];
  const changed = Array.isArray(r.changed)
    ? r.changed
        .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
        .map((c) => ({
          task: tasks([c.task])[0] ?? { key: '?' },
          fields: Array.isArray(c.fields) ? c.fields.filter((f): f is string => typeof f === 'string') : [],
        }))
    : [];
  return {
    added: tasks(r.added),
    dropped: tasks(r.dropped),
    reworked: tasks(r.reworked),
    changed,
    unchanged: typeof r.unchanged === 'number' ? r.unchanged : 0,
  };
}

function taskRow(t: LivePlanTask): HTMLElement {
  const look = CHANGE_LOOK[t.change] ?? { label: t.change, tone: 'badge-muted' };
  return h(
    'li',
    { class: ['gv-plan-task', `gv-change-${t.change}`], dataset: { key: t.key } },
    h(
      'div',
      { class: 'gv-plan-task-head' },
      h('span', { class: ['badge', look.tone] }, look.label),
      h('span', { class: 'mono gv-plan-key' }, visible(t.key)),
      h('span', { class: 'gv-plan-summary' }, decisionText(t.summary)),
    ),
    h(
      'div',
      { class: 'gv-plan-task-meta muted' },
      `${TASK_KIND[t.kind]?.label ?? humanize(t.kind)} · ${t.role.replace(/[_-]+/g, ' ')} · ${t.priority} priority · ${t.risk_level} risk`,
      t.depends_on.length ? ` · after ${t.depends_on.map((d) => visible(d)).join(', ')}` : '',
    ),
    // Who takes it once approved: one agent by name, else whoever Friday gives it to by role.
    t.assign_to
      ? h(
          'div',
          { class: 'gv-plan-task-assign' },
          'Reserved for ',
          h('span', { class: 'mono' }, visible(t.assign_to)),
          ' when you approve the plan',
        )
      : null,
    // What the agent will be told: the description becomes its instruction, in full.
    t.description
      ? h('div', { class: 'gv-plan-desc' }, h('span', { class: 'gv-k' }, 'Instructions: '), decisionText(t.description))
      : null,
    t.acceptance_criteria.length
      ? h(
          'div',
          { class: 'gv-plan-criteria' },
          h('span', { class: 'gv-k' }, plural(t.acceptance_criteria.length, 'criterion', 'criteria')),
          h('ul', null, ...t.acceptance_criteria.map((c) => h('li', null, decisionText(c)))),
        )
      : null,
    t.scope?.write?.length
      ? h(
          'div',
          { class: 'gv-plan-scope' },
          h('span', { class: 'gv-k' }, 'Files it can change '),
          ...t.scope.write.map((g) =>
            h('span', { class: ['pill', !everyFile(g) && 'mono'], title: visible(g) }, scopeWords(g)),
          ),
        )
      : null,
    t.scope?.read?.length
      ? h(
          'div',
          { class: 'gv-plan-scope' },
          h('span', { class: 'gv-k' }, 'Files it can read '),
          ...t.scope.read.map((g) => h('span', { class: 'pill mono' }, visible(g))),
        )
      : null,
    t.note ? h('p', { class: 'gv-plan-note' }, h('span', { class: 'gv-k' }, 'Note: '), decisionText(t.note)) : null,
    hasHidden(stripEscapes(planTaskText(t)))
      ? h('div', { class: 'hidden-warning', role: 'note' }, HIDDEN_WARNING)
      : null,
  );
}

/** Everything of a task the human approves, as one string (what arming watches, what is checked for marks). */
function planTaskText(t: LivePlanTask): string {
  return [
    t.key,
    t.summary,
    t.description ?? '',
    ...t.acceptance_criteria,
    ...(t.scope?.write ?? []),
    ...(t.scope?.read ?? []),
    t.note ?? '',
  ].join('\n');
}

function diffView(d: PlanDiffView): HTMLElement {
  const line = (label: string, items: DiffTask[]) =>
    items.length
      ? h('li', null, h('strong', null, `${label} (${items.length}): `), items.map((t) => visible(t.key)).join(', '))
      : null;
  return h(
    'ul',
    { class: 'gv-plan-diff' },
    line('Added', d.added),
    line('Dropped', d.dropped),
    line('Changes requested', d.reworked),
    d.changed.length
      ? h(
          'li',
          null,
          h('strong', null, `Changed (${d.changed.length}): `),
          d.changed.map((c) => `${visible(c.task.key)} (${c.fields.join(', ')})`).join('; '),
        )
      : null,
    h('li', { class: 'muted' }, `${plural(d.unchanged, 'task')} unchanged`),
  );
}

export function planReview(
  ctx: AppContext,
  request: ModalRequest,
  close: () => void,
  opts: PlanReviewOptions = {},
): Component & { title: string; size: 'lg' } {
  const goalId = request.id ?? '';
  const board = ctx.store.select('board');
  const goal = board?.goals.find((g) => g.goal_id === goalId) ?? null;
  const plans = board?.plans[goalId] ?? null;
  const proposed: LivePlanVersion | null = plans?.proposed ?? null;
  const active: LivePlanVersion | null = plans?.active ?? null;
  const el = h('div', { class: 'gv-modal gv-plan-review' });

  if (!proposed) {
    replace(
      el,
      h('p', { class: 'empty' }, 'This goal has no plan waiting for approval.'),
      h(
        'div',
        { class: 'gv-actions gv-actions-end' },
        button('Close', () => close(), { class: 'btn' }),
      ),
    );
    return { el, title: 'Plan review', size: 'lg', destroy: () => el.remove() };
  }

  const p = proposed;
  let busy = false;
  let disposed = false;
  const hint = h('div', { class: 'gv-arming-hint', aria: { live: 'polite' } }, ARMING_TEXT);
  const status = h('div', { class: 'gv-status', role: 'status', aria: { live: 'polite' } });
  const gone = h(
    'p',
    { class: 'gv-gone', role: 'alert', hidden: true },
    'This plan was decided elsewhere or replaced by a newer one.',
  );
  const diffBox = h(
    'div',
    { class: 'gv-plan-diff-box' },
    active
      ? h('p', { class: 'muted' }, 'Comparing with the active plan…')
      : h('p', { class: 'muted' }, 'This is the goal’s first plan.'),
  );
  const noteId = nextId('plan-note');
  const note = h('textarea', {
    class: 'textarea',
    id: noteId,
    rows: 2,
    maxLength: 2000,
    placeholder: 'What should change (the planning model reads this when it plans again)',
  });
  const approve = button('Approve plan', () => undefined, { class: 'btn btn-primary gv-decide' });
  // "Put this goal into my project when it has all passed" (2026-11-17): a choice for this goal
  // alone. Offered where it can apply (the project has a required check) and is not the project's
  // rule already.
  const boardNow = ctx.store.select('board');
  const landTick = h('input', { type: 'checkbox', class: 'gv-land-tick' }) as HTMLInputElement;
  const landOffered =
    (boardNow?.verification.checks.some((c) => c.required) ?? false) && (boardNow?.landing?.mode ?? 'ask') === 'ask';
  const landRow = h(
    'label',
    { class: 'gv-land-row', hidden: !landOffered },
    landTick,
    h(
      'span',
      null,
      'Auto-merge this goal when every task has passed its checks, without asking. Friday still stops if a file you changed conflicts with it.',
    ),
  );
  const reject = button('Reject plan', () => undefined, { class: 'btn btn-danger gv-decide' });
  // The plan as it was proposed, in the editor: what a person changes there replaces this version.
  const editFirst = button(
    'Edit plan…',
    () => openModal(ctx, { kind: 'plan-editor', id: goalId, mode: active ? 'revision' : 'first', seed: 'proposed' }),
    { class: 'btn' },
  );
  const plannerReady = () => ctx.store.select('board')?.brain?.planner_available === true;
  const again = button('Request changes', () => undefined, { class: 'btn gv-decide' });
  again.hidden = !plannerReady();
  const tasks = [...p.tasks].sort((x, y) => x.position - y.position);
  const sameFiles = tasksOnSameFiles(tasks);

  replace(
    el,
    h(
      'header',
      { class: 'gv-card-head' },
      h('span', { class: 'gv-card-title' }, `Proposed plan v${p.version}`),
      h('span', { class: 'spacer' }),
      h(
        'span',
        { class: 'badge badge-info' },
        p.proposed_by.kind === 'master_brain' ? 'Planning model' : humanOrOther(p.proposed_by.kind),
      ),
    ),
    goal ? h('p', { class: 'gv-from' }, 'Goal: ', truncate(cleanText(goal.request), 300)) : null,
    p.summary ? h('p', { class: 'gv-question-text' }, decisionText(p.summary)) : null,
    p.rationale
      ? h('p', { class: 'gv-why' }, h('span', { class: 'gv-k' }, 'Rationale: '), decisionText(p.rationale))
      : null,
    // Why this version came to be (a failed check, a note, written by hand): one step away.
    h(
      'details',
      { class: 'gv-details' },
      h('summary', null, 'Why this version was proposed'),
      h('p', { class: 'muted' }, cleanText(p.trigger)),
    ),
    p.needs_human
      ? h(
          'div',
          { class: 'gv-needs-human' },
          h('strong', null, 'The planning model asks: '),
          cleanText(p.needs_human.question),
          p.needs_human.why ? h('p', { class: 'field-hint' }, cleanText(p.needs_human.why)) : null,
        )
      : null,
    h('h4', { class: 'section-title' }, `Tasks (${tasks.length})`),
    h('ol', { class: 'gv-plan-tasks' }, ...tasks.map(taskRow)),
    sameFiles.length
      ? h(
          'p',
          { class: 'gv-plan-overlap field-hint' },
          `These tasks may change the same files and don’t depend on each other, so Friday runs them one at a time, not in parallel: ${sameFiles
            .slice(0, 4)
            .map(([a, b]) => `${visible(a)} and ${visible(b)}`)
            .join('; ')}${sameFiles.length > 4 ? '; …' : ''}.`,
        )
      : null,
    h('h4', { class: 'section-title' }, active ? `Compared with the active plan v${active.version}` : 'Changes'),
    diffBox,
    h(
      'div',
      { class: 'field' },
      h('label', { class: 'field-label', for: noteId }, 'Note (sent when you reject the plan or request changes)'),
      note,
    ),
    landRow,
    h('div', { class: 'gv-actions' }, approve, editFirst, again, reject),
    gone,
    hint,
    status,
  );

  if (active) {
    ctx.api.planDiff(p.plan_id, active.version, p.version).then(
      (r) => {
        if (disposed) return;
        const d = readPlanDiff(r.diff);
        replace(diffBox, d ? diffView(d) : h('p', { class: 'muted' }, 'Couldn’t load the diff.'));
      },
      (e: unknown) => {
        if (!disposed) replace(diffBox, h('p', { class: 'muted' }, `Couldn’t load the diff (${errorText(e)}).`));
      },
    );
  }

  const arming = armDecisions(el, {
    // Any change to what is approved, a task's instructions included, re-arms the decision.
    key: JSON.stringify([p.plan_id, p.version, p.summary, p.rationale, tasks.map(planTaskText)]),
    hint,
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  arming.register(approve);
  arming.register(reject);
  arming.register(again);

  again.addEventListener(
    'click',
    arming.guard(async () => {
      if (busy || !gone.hidden) return;
      const text = note.value.trim();
      if (!text) {
        setText(status, 'Write in the note what should change. The planning model plans again from it.');
        note.focus();
        return;
      }
      busy = true;
      again.disabled = true;
      setText(status, 'Rejecting…');
      const rejected = await ctx.act('Couldn’t reject the plan', () => ctx.api.rejectPlan(p.plan_id, p.version, text));
      if (!rejected) {
        busy = false;
        again.disabled = false;
        setText(status, '');
        return;
      }
      // The rejection stands whatever follows; the new plan is a model call and can take a minute.
      if (!disposed) setText(status, 'Plan rejected. Requesting a new plan… (this can take a minute)');
      const asked = await ctx.act(
        'Couldn’t request a new plan',
        () => ctx.api.replan(goalId, text),
        'New plan requested, based on your note',
      );
      busy = false;
      ctx.refresh();
      if (disposed) return;
      if (asked) close();
      else
        setText(
          status,
          'The plan was rejected, but Friday couldn’t request a new one. Request a new plan from the goal, or write the plan yourself.',
        );
    }),
  );

  approve.addEventListener(
    'click',
    arming.guard(async () => {
      if (busy || !gone.hidden) return;
      busy = true;
      approve.disabled = true;
      setText(status, 'Approving…');
      const r = await ctx.act(
        'Couldn’t approve the plan',
        () => ctx.api.approvePlan(p.plan_id, p.version),
        'Plan approved',
      );
      // The tick for this goal: said after the approval stands, and only when it differs from the project's own.
      if (r && landTick.checked) {
        await ctx.act('Couldn’t turn on auto-merge for this goal', () => ctx.api.goalLanding(goalId, 'goal'));
      }
      busy = false;
      approve.disabled = false;
      if (r) {
        ctx.refresh();
        if (!disposed) close();
      } else setText(status, '');
    }),
  );
  reject.addEventListener(
    'click',
    arming.guard(async () => {
      if (busy || !gone.hidden) return;
      busy = true;
      reject.disabled = true;
      setText(status, 'Rejecting…');
      const text = note.value.trim();
      const r = await ctx.act(
        'Couldn’t reject the plan',
        () => ctx.api.rejectPlan(p.plan_id, p.version, text || undefined),
        'Plan rejected',
      );
      busy = false;
      reject.disabled = false;
      if (r) {
        ctx.refresh();
        if (!disposed) close();
      } else setText(status, '');
    }),
  );

  const unsubscribe = ctx.store.subscribe('board', (next) => {
    if (busy || disposed) return;
    const now = next?.plans[goalId]?.proposed;
    if (!now || now.plan_id !== p.plan_id || now.version !== p.version) {
      gone.hidden = false;
      approve.disabled = true;
      reject.disabled = true;
      again.disabled = true;
      editFirst.disabled = true;
    }
    again.hidden = !plannerReady();
  });

  return {
    el,
    title: 'Plan review',
    size: 'lg',
    destroy(): void {
      disposed = true;
      unsubscribe();
      arming.destroy();
      el.remove();
    },
  };
}

function humanOrOther(kind: string): string {
  return kind === 'human' ? 'Written by you' : humanize(kind);
}
