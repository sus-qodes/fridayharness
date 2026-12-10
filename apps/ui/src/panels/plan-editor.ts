/**
 * The plan editor (plan §7.7). First mode writes a goal's first plan: objective, summary and tasks
 * (key, summary, kind, role, description, acceptance criteria, dependencies picked from earlier
 * keys, write and read scopes with the scope picker, priority, risk). Revision mode (the goal has
 * an ACTIVE plan) adds tasks, drops tasks that have not started and reworks FAILED tasks with a
 * note, and shows what changes before it is sent. The page's checks run before sending; the
 * daemon's `details.errors` are the final word and are shown beside the form.
 *
 * Reviewed 2026-11-17 for a person who has never written a plan:
 * - The editor says what a plan is, and a first plan opens on one task already filled in from the
 *   goal (what it delivers, when it is done, where it may change files): it can be proposed as it
 *   stands. Before, the editor opened blank, and a one-task plan still wanted a key, a kind, a role,
 *   criteria and a write scope before Friday would take it.
 * - A task added after it follows the one before and may change the whole project, so a list of
 *   tasks reads as "first this, then that". Tasks that should run side by side are a choice: clear
 *   "Depends on" and give each its own folders.
 * - The fields a person seldom changes (key, kind, role, priority, risk, read scope) are under
 *   "Advanced", which opens by itself when one of them is wrong.
 */
import type { GoalView, LivePlanVersion } from '@friday/protocol';
import { agentChoices } from '../model/board.js';
import {
  canDrop,
  canRework,
  changeLines,
  type DraftIssue,
  type DraftTask,
  draftFromProposal,
  type ExistingTask,
  existingFromPlan,
  exportJson,
  type FirstPlanDraft,
  importFirstPlan,
  importRevision,
  MAX_IMPORT_BYTES,
  newTask,
  nextKey,
  normalizeFirstPlan,
  normalizeRevision,
  PLAN_LIMITS,
  PRIORITIES,
  type RevisionDraft,
  RISKS,
  revisionChanges,
  TASK_KINDS,
  validateFirstPlan,
  validateRevision,
} from '../model/plan-draft.js';
import { PRIORITY, RISK, statusLook } from '../model/status.js';
import { visible } from '../model/text.js';
import type { AppContext, Component, ModalRequest } from '../shell/context.js';
import { append, button, h, replace, setText } from '../ui/dom.js';
import { humanize, truncate, withCode } from '../ui/format.js';
import { icon } from '../ui/svg.js';
import {
  actWithError,
  checkbox,
  errorBox,
  errorOf,
  field,
  fold,
  group,
  input,
  linkButton,
  note,
  panel,
  plain,
  select,
  sentence,
  Teardown,
  textarea,
} from './common.js';
import { type ScopePicker, scopePicker } from './scope-picker.js';

interface Target {
  setError(message: string | null): void;
  focus(): void;
}

interface Candidate {
  value: string;
  label: string;
}

interface TaskEditor {
  el: HTMLElement;
  renderDeps(): void;
  destroy(): void;
}

/** The write scope of a task nobody narrowed: the whole project. */
export const WHOLE_PROJECT = '**';

/** What went wrong, then Friday's code for it in brackets, as the error toasts say it. */
function errorWords(e: { code?: string | null; message: string }): string {
  return withCode(e.message, e.code);
}

/** A goal's request on one line, as the starter task's summary. */
function oneLine(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, ' ').trim(), max);
}

/**
 * The task a first plan opens on: the goal itself as one piece of work, complete enough to be
 * proposed as it stands.
 */
export function starterTask(goal: Pick<GoalView, 'request'>): DraftTask {
  return {
    ...newTask('task-1'),
    summary: oneLine(goal.request, 200),
    acceptance_criteria: ['It does what the goal asks'],
    scope: { write: [WHOLE_PROJECT], read: [] },
  };
}

/** A task added to a list: after the one before it, free to change the whole project. */
export function followingTask(key: string, before: DraftTask | undefined): DraftTask {
  const prior = before?.key.trim();
  return { ...newTask(key), depends_on: prior ? [prior] : [], scope: { write: [WHOLE_PROJECT], read: [] } };
}

interface TaskEditorOptions {
  task: DraftTask;
  index: number;
  count: number;
  prefix: 'tasks' | 'new_tasks';
  candidates: () => Candidate[];
  register: (path: string, target: Target) => void;
  onInput: () => void;
  onKeyChange: (oldKey: string, newKey: string) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
}

/** One task's fields. The draft task is edited in place. */
function taskEditor(ctx: AppContext, o: TaskEditorOptions): TaskEditor {
  const t = o.task;
  const p = `${o.prefix}.${o.index}`;
  const pickers: ScopePicker[] = [];

  const key = input({ class: 'input mono', value: t.key, maxLength: 48, aria: { label: `Task ${o.index + 1} key` } });
  const keyField = field('Key', key, {
    hint: 'A short name other tasks refer to it by. Use lowercase letters, digits and dashes.',
  });
  let lastKey = t.key;
  key.addEventListener('input', () => {
    t.key = key.value;
    const before = lastKey;
    lastKey = key.value;
    o.onKeyChange(before.trim(), key.value.trim());
    o.onInput();
  });

  const summary = input({ value: t.summary, maxLength: 200, placeholder: 'What this task delivers' });
  const summaryField = field('Summary', summary);
  summary.addEventListener('input', () => {
    t.summary = summary.value;
    o.onInput();
  });

  const kind = select(
    TASK_KINDS.map((k) => ({ value: k, label: humanize(k) })),
    t.kind,
    (v) => {
      t.kind = v;
      o.onInput();
    },
  );
  const kindField = field('Type', kind);

  const role = input({ class: 'input mono', value: t.role, maxLength: 32, placeholder: 'developer' });
  const roleField = field('Role', role, {
    hint: 'Who should take it, for example backend, frontend, qa or developer.',
  });
  role.addEventListener('input', () => {
    t.role = role.value;
    o.onInput();
  });

  // Who takes it: Friday by role, or one agent by name (reserved for it when the plan is approved).
  const choices = agentChoices(ctx.store.select('board'));
  const chosen = (t.assign_to ?? '').trim();
  const assignOptions = [
    { value: '', label: 'Auto (an agent with this role)' },
    ...choices.map((c) => ({ value: c.agent_key, label: visible(c.label) })),
    ...(chosen && !choices.some((c) => c.agent_key === chosen)
      ? [{ value: chosen, label: `${visible(chosen)} · not seen by Friday yet` }]
      : []),
  ];
  const assignHint = (key: string) => {
    if (!key) return 'Friday assigns it to an idle agent when the plan is approved.';
    const c = choices.find((x) => x.agent_key === key);
    return `Reserved for ${visible(c?.name ?? key)} when the plan is approved. ${sentence(c ? c.note : 'it won’t start until this agent connects')}`;
  };
  const assign = select(assignOptions, chosen, (v) => {
    t.assign_to = v || undefined;
    setText(assignNote, assignHint(v));
    o.onInput();
  });
  const assignField = field('Assign to', assign);
  const assignNote = h('div', { class: 'field-hint' }, assignHint(chosen));

  const priority = select(
    PRIORITIES.map((v) => ({ value: v, label: PRIORITY[v]?.label ?? v })),
    t.priority,
    (v) => {
      t.priority = v;
      o.onInput();
    },
  );
  const priorityField = field('Priority', priority);

  const risk = select(
    RISKS.map((v) => ({ value: v, label: RISK[v]?.label ?? v })),
    t.risk_level,
    (v) => {
      t.risk_level = v;
      o.onInput();
    },
  );
  const riskField = field('Risk', risk);

  const description = textarea({
    rows: 3,
    maxLength: 4000,
    value: t.description ?? '',
    placeholder: 'Details the agent needs (optional)',
  });
  const descriptionField = field('Description', description);
  description.addEventListener('input', () => {
    t.description = description.value;
    o.onInput();
  });

  const criteria = textarea({ rows: 3, value: t.acceptance_criteria.join('\n'), placeholder: 'node --test passes' });
  const criteriaField = field('Acceptance criteria', criteria, {
    hint: 'How you and Friday can tell the task is done. One per line, at least one.',
  });
  criteria.addEventListener('input', () => {
    t.acceptance_criteria = criteria.value.split('\n');
    o.onInput();
  });

  const depsBox = h('div', { class: 'pn-deps' });
  const depsError = h('div', { class: 'field-error', hidden: true, role: 'alert' });
  const deps = group('Depends on', depsBox, depsError);

  const write = scopePicker(ctx, {
    label: 'Files it can change',
    value: t.scope.write,
    emptyText: 'None. Only review and research tasks can change no files.',
    onChange: (globs) => {
      // "The whole project" and a folder together would still be the whole project: a folder
      // added to it narrows the task to that folder, and the whole project added to folders
      // replaces them.
      const had = t.scope.write.includes(WHOLE_PROJECT);
      const next =
        globs.length > 1 && globs.includes(WHOLE_PROJECT)
          ? had
            ? globs.filter((g) => g !== WHOLE_PROJECT)
            : [WHOLE_PROJECT]
          : globs;
      t.scope.write = next;
      if (next.length !== globs.length) write.set(next);
      o.onInput();
    },
  });
  const read = scopePicker(ctx, {
    label: 'Files it can read',
    value: t.scope.read,
    emptyText: 'None set. The agent reads what its brief points it to.',
    onChange: (globs) => {
      t.scope.read = globs;
      o.onInput();
    },
  });
  pickers.push(write, read);

  const title = h('h4', { class: 'pn-task-title' }, `Task ${o.index + 1}`);
  const up = button(icon('chevronDown', 14), () => o.onMove(-1), {
    class: 'btn btn-ghost btn-icon pn-flip',
    ariaLabel: `Move task ${o.index + 1} up`,
    disabled: o.index === 0,
  });
  const down = button(icon('chevronDown', 14), () => o.onMove(1), {
    class: 'btn btn-ghost btn-icon',
    ariaLabel: `Move task ${o.index + 1} down`,
    disabled: o.index === o.count - 1,
  });
  const remove = button(icon('close', 14), () => o.onRemove(), {
    class: 'btn btn-ghost btn-icon',
    ariaLabel: `Remove task ${o.index + 1}`,
  });

  function renderDeps() {
    const options = o.candidates();
    const known = new Set(options.map((c) => c.value));
    const extra = t.depends_on.filter((d) => d.trim() && !known.has(d.trim()));
    const all: Candidate[] = [...options, ...extra.map((d) => ({ value: d, label: `${d} (not in this plan)` }))];
    replace(
      depsBox,
      all.length === 0
        ? h(
            'span',
            { class: 'muted' },
            o.index === 0 && o.prefix === 'tasks'
              ? 'The first task depends on nothing.'
              : 'No earlier task to depend on.',
          )
        : all.map((c) =>
            checkbox(visible(c.label), t.depends_on.includes(c.value), (on) => {
              t.depends_on = on
                ? [...t.depends_on.filter((d) => d !== c.value), c.value]
                : t.depends_on.filter((d) => d !== c.value);
              o.onInput();
            }),
          ),
    );
  }
  renderDeps();

  // What a person seldom changes; a field of it that is wrong opens the fold, so the error is seen.
  const advanced = fold('Advanced', { class: 'pn-task-advanced' });
  const reg = (name: string, f: { setError(m: string | null): void }, focus: HTMLElement, folded = false) =>
    o.register(`${p}.${name}`, {
      setError: (m) => {
        f.setError(m);
        if (m && folded) advanced.open = true;
      },
      focus: () => {
        if (folded) advanced.open = true;
        focus.focus();
      },
    });
  reg('key', keyField, key, true);
  reg('summary', summaryField, summary);
  reg('kind', kindField, kind, true);
  reg('role', roleField, role, true);
  reg('priority', priorityField, priority, true);
  reg('risk_level', riskField, risk, true);
  reg('assign_to', assignField, assign);
  reg('description', descriptionField, description);
  reg('acceptance_criteria', criteriaField, criteria);
  o.register(`${p}.depends_on`, {
    setError: (m) => {
      depsError.hidden = !m;
      depsError.textContent = m ?? '';
    },
    focus: () => (depsBox.querySelector('input') as HTMLInputElement | null)?.focus(),
  });
  o.register(`${p}.scope.write`, { setError: (m) => write.setError(m), focus: () => write.input.focus() });
  o.register(`${p}.scope.read`, {
    setError: (m) => {
      read.setError(m);
      if (m) advanced.open = true;
    },
    focus: () => {
      advanced.open = true;
      read.input.focus();
    },
  });

  advanced.append(
    h('div', { class: 'pn-grid2' }, keyField.el, kindField.el),
    h('div', { class: 'pn-grid3' }, roleField.el, priorityField.el, riskField.el),
    h(
      'div',
      null,
      h('div', { class: 'field-label' }, 'Files it can read'),
      h(
        'div',
        { class: 'field-hint' },
        'What the agent is pointed at to read. Empty leaves it to the agent’s context.',
      ),
      read.el,
    ),
  );
  const el = h(
    'li',
    { class: 'pn-task' },
    h('div', { class: 'pn-task-head' }, title, h('span', { class: 'spacer' }), up, down, remove),
    summaryField.el,
    descriptionField.el,
    criteriaField.el,
    h('div', { class: 'pn-assign' }, assignField.el, assignNote),
    // The first task follows nothing: its "Depends on" would only say so.
    o.index > 0 || o.prefix !== 'tasks' ? deps : null,
    h(
      'div',
      null,
      h('div', { class: 'field-label' }, 'Files it can change'),
      h(
        'div',
        { class: 'field-hint' },
        `The files this task can change. ${WHOLE_PROJECT} is the whole project. Add a folder to limit the task to it.`,
      ),
      write.el,
    ),
    advanced,
  );

  return {
    el,
    renderDeps,
    destroy() {
      for (const pk of pickers) pk.destroy();
      el.remove();
    },
  };
}

export interface PlanEditorData {
  goal: GoalView;
  active: LivePlanVersion | null;
  proposed: LivePlanVersion | null;
}

/** The goal and its live plans from the board, or null when the board does not show the goal. */
export function editorDataFromBoard(ctx: AppContext, goalId: string): PlanEditorData | null {
  const board = ctx.store.select('board');
  const goal = board?.goals.find((g) => g.goal_id === goalId);
  if (!goal) return null;
  const plans = board?.plans[goalId];
  return { goal, active: plans?.active ?? null, proposed: plans?.proposed ?? null };
}

/**
 * Drafts not proposed yet, by goal and kind of plan, as the editor's own JSON (2026-11-17): a dialog
 * closed by Esc, its close button or another dialog opening over it used to lose everything typed.
 * Kept for as long as the page lives; proposing the plan, or "Start over", drops it.
 */
const DRAFTS = new Map<string, string>();

/** The editor of one plan: what the dialog needs to keep its draft. */
interface DraftEditor {
  destroy(): void;
  /** The draft as it stands, as the editor exports it. */
  json(): string;
  /** Replaces the draft with an exported one. */
  load(text: string): void;
}

export function planEditorModal(
  ctx: AppContext,
  request: ModalRequest,
  close: () => void,
): Component & { title: string; size: 'lg'; beforeClose: () => Promise<boolean> } {
  const td = new Teardown();
  const goalId = request.id ?? '';
  const body = h('div', { class: 'pn-editor-body' });
  const el = panel('pn-plan-editor', body);
  let editor: DraftEditor | null = null;
  /** The draft the editor opened with (nothing typed), and where this goal's draft is kept. */
  let pristine: string | null = null;
  let key: string | null = null;
  let proposed = false;
  const dirty = () => editor !== null && pristine !== null && !proposed && editor.json() !== pristine;
  /** After the plan was proposed: nothing is left to keep or to ask about. */
  const done = () => {
    proposed = true;
    if (key) DRAFTS.delete(key);
    close();
  };

  function start(data: PlanEditorData) {
    editor?.destroy();
    body.replaceChildren();
    const revision = data.active?.status === 'ACTIVE';
    // "Edit before approving": the editor opens on the plan that waits for a decision.
    const seed = request.seed === 'proposed' ? data.proposed : null;
    const notes: string[] = [];
    if (request.mode === 'revision' && !revision)
      notes.push('This goal has no active plan yet, so this is its first plan.');
    if (request.mode !== 'revision' && revision && !seed)
      notes.push('This goal already has an active plan, so you’re editing that plan.');
    if (seed)
      notes.push(
        `This is version ${seed.version} as it was proposed. Change what you like. Proposing it replaces that version, which then no longer needs a decision.`,
      );
    else if (data.proposed)
      notes.push(
        `Version ${data.proposed.version} is proposed and needs a decision. Approve or reject it on the Canvas.`,
      );
    editor = revision
      ? revisionEditor(ctx, data, body, notes, close, done)
      : firstPlanEditor(ctx, data, body, notes, close, done);
    if (seed) {
      editor.load(
        exportJson(draftFromProposal(seed, { revision, objective: data.goal.objective ?? data.goal.request })),
      );
    }
    // What the editor opens on is what "nothing typed" means: the starter, or the proposal itself.
    pristine = editor.json();
    key = seed
      ? `${goalId}:proposed:${seed.version}`
      : `${goalId}:${revision ? `revision:${data.active?.version ?? 0}` : 'first'}`;
    const kept = DRAFTS.get(key);
    if (kept && kept !== pristine) {
      const current = editor;
      const empty = pristine;
      current.load(kept);
      const restored = h(
        'div',
        { class: 'pn-draft-restored', role: 'status' },
        note('Your draft for this goal was kept. It’s back as you left it.'),
        linkButton('Start over', () => {
          current.load(empty);
          if (key) DRAFTS.delete(key);
          restored.remove();
        }),
      );
      body.prepend(restored);
    }
  }

  async function load() {
    body.replaceChildren(h('div', { class: 'empty' }, 'Loading the goal…'));
    try {
      const detail = await ctx.api.goal(goalId);
      if (td.done) return;
      if (detail?.goal?.goal_id) {
        start({ goal: detail.goal, active: detail.active ?? null, proposed: detail.proposed ?? null });
        return;
      }
      body.replaceChildren(h('div', { class: 'empty' }, 'This goal isn’t on the Canvas.'));
    } catch (e) {
      if (td.done) return;
      const err = errorOf(e);
      body.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          `Couldn’t load the goal. ${sentence(errorWords({ code: err.code, message: plain(err.message, 300) }))}`,
        ),
        h(
          'div',
          { class: 'pn-actions' },
          button('Retry', () => void load(), { class: 'btn' }),
        ),
      );
    }
  }

  const fromBoard = editorDataFromBoard(ctx, goalId);
  if (fromBoard) start(fromBoard);
  else void load();

  return {
    title:
      request.seed === 'proposed' && fromBoard?.proposed
        ? 'Edit proposed plan'
        : fromBoard?.active?.status === 'ACTIVE'
          ? 'Edit active plan'
          : 'Write plan',
    size: 'lg',
    el,
    /** Asked for Esc, the close button and Cancel: a draft is not closed by a slip of the hand. */
    async beforeClose() {
      if (!dirty()) return true;
      return ctx.confirm({
        title: 'Close the plan editor?',
        body: [
          'The plan isn’t proposed yet.',
          'Your draft is kept for this goal. Opening the editor again brings it back (until Friday is closed or reloaded).',
        ],
        confirmLabel: 'Close',
        cancelLabel: 'Keep editing',
      });
    },
    destroy() {
      // Closed with a draft, whichever way (another dialog opening over it too): it is kept.
      if (key) {
        if (dirty() && editor) DRAFTS.set(key, editor.json());
        else if (!dirty()) DRAFTS.delete(key);
      }
      td.run();
      editor?.destroy();
      el.remove();
    },
  };
}

/** Forgets every kept draft (tests). */
export function forgetPlanDrafts(): void {
  DRAFTS.clear();
}

// ---- the shared frame of both modes ------------------------------------------------------------

interface Frame {
  register: (path: string, target: Target) => void;
  clearRegistry: () => void;
  show: (issues: DraftIssue[]) => void;
  setServer: (errors: string[]) => void;
}

function frame(side: HTMLElement): Frame {
  const targets = new Map<string, Target>();
  const pageList = h('ul', { class: 'pn-errors-list' });
  const pageBox = h(
    'div',
    { class: 'pn-errors pn-errors-page', hidden: true, role: 'alert' },
    h('div', { class: 'pn-errors-title' }, 'Fix before proposing'),
    pageList,
  );
  const server = errorBox('Friday couldn’t accept the plan');
  side.append(pageBox, server.el);
  return {
    register: (path, target) => targets.set(path, target),
    clearRegistry: () => targets.clear(),
    show(issues) {
      const byPath = new Map<string, string[]>();
      for (const issue of issues) {
        for (const path of [issue.path, ...(issue.related ?? [])]) {
          const list = byPath.get(path) ?? [];
          if (!list.includes(issue.message)) list.push(issue.message);
          byPath.set(path, list);
        }
      }
      for (const [path, target] of targets) target.setError(byPath.get(path)?.join(' · ') ?? null);
      pageBox.hidden = issues.length === 0;
      pageList.replaceChildren(...issues.map((i) => h('li', null, visible(i.message))));
    },
    setServer: (errors) => server.set(errors),
  };
}

/** Moves focus to the first field the checks marked. */
function focusFirstError(host: HTMLElement): void {
  (host.querySelector('[aria-invalid="true"], .pn-invalid input') as HTMLElement | null)?.focus();
}

function jsonTools(
  ctx: AppContext,
  exportText: () => string,
  load: (text: string) => { error?: string; warnings?: string[] },
): HTMLElement {
  const area = textarea({ class: 'textarea mono pn-json', rows: 10, spellcheck: false, aria: { label: 'Plan JSON' } });
  const status = h('div', { class: 'pn-json-status', aria: { live: 'polite' } });
  const file = h('input', {
    type: 'file',
    class: 'visually-hidden',
    tabIndex: -1,
    attrs: { accept: 'application/json,.json' },
    aria: { hidden: true },
  });
  const box = h(
    'div',
    { class: 'pn-json-box', hidden: true },
    area,
    h(
      'div',
      { class: 'pn-actions pn-actions-start' },
      button('Load JSON', () => apply(area.value), { class: 'btn btn-primary' }),
      button('Choose file…', () => file.click(), { class: 'btn' }),
      button(
        'Copy',
        () => {
          void ctx.platform
            .copy(area.value)
            .then((ok) =>
              ctx.toast(
                ok
                  ? { kind: 'success', text: 'Copied plan JSON' }
                  : { kind: 'warn', text: 'Couldn’t copy from this page. Select the text and copy it.' },
              ),
            );
        },
        { class: 'btn' },
      ),
    ),
    status,
    file,
  );

  function say(text: string, error = false) {
    status.className = error ? 'pn-json-status field-error' : 'pn-json-status muted';
    status.textContent = text;
  }

  function apply(text: string) {
    const r = load(text);
    if (r.error) say(`Couldn’t load the plan. ${sentence(r.error)}`, true);
    else say(r.warnings?.length ? `Loaded with notes. ${r.warnings.map(sentence).join(' ')}` : 'Loaded.');
  }

  file.addEventListener('change', () => {
    const f = file.files?.[0];
    file.value = '';
    if (!f) return;
    if (f.size > MAX_IMPORT_BYTES) {
      say('Couldn’t load the file. It’s too large for a plan (over 1 MB).', true);
      return;
    }
    void f.text().then((text) => {
      area.value = text;
      apply(text);
    });
  });

  // Behind a fold (review §4): the editor opens on its fields, and a drafted plan to paste is one
  // click away.
  return fold(
    'More',
    { class: 'pn-json-tools' },
    h(
      'div',
      { class: 'row' },
      button(
        'Export JSON',
        () => {
          box.hidden = false;
          area.value = exportText();
          say('This is the plan as JSON. Copy it, or edit it and load it back.');
        },
        { class: 'btn btn-ghost' },
      ),
      button(
        'Import JSON',
        () => {
          box.hidden = false;
          area.value = '';
          say('Paste a plan, or choose a .json file.');
          area.focus();
        },
        { class: 'btn btn-ghost' },
      ),
    ),
    box,
  );
}

// ---- first plan --------------------------------------------------------------------------------

function firstPlanEditor(
  ctx: AppContext,
  data: PlanEditorData,
  host: HTMLElement,
  notes: string[],
  close: () => void,
  done: () => void,
): DraftEditor {
  const draft: FirstPlanDraft = {
    objective: truncate(data.goal.objective ?? data.goal.request, 500),
    summary: 'One task that does what the goal asks.',
    tasks: [starterTask(data.goal)],
  };
  let editors: TaskEditor[] = [];
  let attempted = false;
  let busy = false;

  const main = h('div', { class: 'pn-editor-main' });
  const side = h('aside', { class: 'pn-editor-side', aria: { label: 'Checks and answers' } });
  const f = frame(side);

  const objective = input({ value: draft.objective ?? '', maxLength: 500 });
  const objectiveField = field('Objective', objective, { hint: 'The goal restated as one outcome.' });
  objective.addEventListener('input', () => {
    draft.objective = objective.value;
    changed();
  });
  const summary = textarea({
    rows: 2,
    maxLength: 1000,
    value: draft.summary,
    placeholder: 'How the work is split, in a sentence or two',
  });
  const summaryField = field('Summary', summary, { hint: 'How the work is split, in a sentence or two.' });
  summary.addEventListener('input', () => {
    draft.summary = summary.value;
    changed();
  });

  const list = h('ol', { class: 'pn-tasks' });
  const addBtn = button(
    [icon('plus', 14), 'Add task'],
    () => {
      draft.tasks.push(followingTask(nextKey(draft.tasks.map((t) => t.key)), draft.tasks.at(-1)));
      rebuild();
      changed();
      (list.lastElementChild?.querySelector('input') as HTMLInputElement | null)?.focus();
    },
    { class: 'btn' },
  );
  const submitBtn = button([icon('check', 14), 'Propose plan'], () => void submit(), { class: 'btn btn-primary' });

  function registerStatic() {
    f.register('objective', { setError: (m) => objectiveField.setError(m), focus: () => objective.focus() });
    f.register('summary', { setError: (m) => summaryField.setError(m), focus: () => summary.focus() });
  }

  function rebuild() {
    for (const e of editors) e.destroy();
    f.clearRegistry();
    registerStatic();
    editors = draft.tasks.map((task, index) =>
      taskEditor(ctx, {
        task,
        index,
        count: draft.tasks.length,
        prefix: 'tasks',
        candidates: () =>
          draft.tasks
            .slice(0, index)
            .map((t) => t.key.trim())
            .filter(Boolean)
            .map((k) => ({ value: k, label: k })),
        register: f.register,
        onInput: changed,
        onKeyChange: (before, after) => {
          if (before && before !== after)
            for (const other of draft.tasks)
              if (other !== task) other.depends_on = other.depends_on.map((d) => (d === before ? after : d));
          editors.forEach((e, i) => {
            if (i !== index) e.renderDeps();
          });
        },
        onMove: (delta) => {
          const j = index + delta;
          if (j < 0 || j >= draft.tasks.length) return;
          [draft.tasks[index], draft.tasks[j]] = [draft.tasks[j] as DraftTask, draft.tasks[index] as DraftTask];
          rebuild();
          changed();
        },
        onRemove: () => {
          const removed = draft.tasks.splice(index, 1)[0];
          if (removed)
            for (const other of draft.tasks)
              other.depends_on = other.depends_on.filter((d) => d !== removed.key.trim());
          rebuild();
          changed();
        },
      }),
    );
    list.replaceChildren(...editors.map((e) => e.el));
    addBtn.disabled = draft.tasks.length >= PLAN_LIMITS.maxTasks;
  }

  function changed() {
    if (attempted) f.show(validateFirstPlan(normalizeFirstPlan(draft)));
  }

  async function submit() {
    if (busy) return;
    attempted = true;
    const wire = normalizeFirstPlan(draft);
    const issues = validateFirstPlan(wire);
    f.show(issues);
    f.setServer([]);
    if (issues.length) {
      focusFirstError(host);
      return;
    }
    busy = true;
    submitBtn.disabled = true;
    const r = await actWithError(
      ctx,
      'Couldn’t propose the plan',
      () => ctx.api.proposePlan(data.goal.goal_id, wire),
      (e) => f.setServer(e.errors.length ? e.errors : [errorWords(e)]),
      'Plan proposed. Review and approve it on the Canvas.',
    );
    busy = false;
    submitBtn.disabled = false;
    if (!r) return;
    ctx.refresh();
    done();
  }

  const json = () => exportJson(normalizeFirstPlan(draft));
  /** Loads an exported draft: the JSON tools' import, and a kept draft coming back. */
  const load = (text: string): { error: string } | { warnings: string[] } => {
    const r = importFirstPlan(text);
    if (!r.ok) return { error: r.error };
    draft.objective = r.draft.objective ?? draft.objective;
    draft.summary = r.draft.summary;
    draft.tasks = r.draft.tasks.slice(0, PLAN_LIMITS.maxTasks);
    objective.value = draft.objective ?? '';
    summary.value = draft.summary;
    rebuild();
    changed();
    const warnings = [...r.warnings];
    if (r.draft.tasks.length > PLAN_LIMITS.maxTasks)
      warnings.push(`only the first ${PLAN_LIMITS.maxTasks} tasks were loaded`);
    return { warnings };
  };
  const tools = jsonTools(ctx, json, load);

  append(
    main,
    h(
      'div',
      { class: 'pn-plan-intro' },
      note(
        'A plan is the list of tasks that gets the goal done. Friday assigns each task to an agent, runs checks on the result, and merges the changes together.',
      ),
      note(
        'For a small goal one task is enough. The one below is filled in from your goal. Change what you like, add tasks if the work has steps, then propose the plan.',
      ),
    ),
    notes.length ? note(notes.join(' ')) : null,
    h('div', { class: 'pn-goal-line' }, h('span', { class: 'muted' }, 'Goal: '), plain(data.goal.request, 300)),
    objectiveField.el,
    summaryField.el,
    h('h3', { class: 'section-title' }, 'Tasks'),
    list,
    h('div', { class: 'pn-actions pn-actions-start' }, addBtn),
    tools,
  );
  side.prepend(note('The plan is validated here before it’s sent. Friday’s own validation has the final word.'));
  host.append(
    h('div', { class: 'pn-editor' }, main, side),
    h(
      'div',
      { class: 'pn-actions' },
      button('Cancel', () => close(), { class: 'btn btn-ghost' }),
      submitBtn,
    ),
  );
  rebuild();

  return {
    json,
    load: (text) => void load(text),
    destroy() {
      for (const e of editors) e.destroy();
      editors = [];
    },
  };
}

// ---- revision ----------------------------------------------------------------------------------

function revisionEditor(
  ctx: AppContext,
  data: PlanEditorData,
  host: HTMLElement,
  notes: string[],
  close: () => void,
  done: () => void,
): DraftEditor {
  const active = data.active as LivePlanVersion;
  const existing: ExistingTask[] = existingFromPlan(active, ctx.store.select('board')?.tasks ?? []);
  const draft: RevisionDraft = { summary: '', rework: [], drop: [], new_tasks: [] };
  let editors: TaskEditor[] = [];
  let attempted = false;
  let busy = false;

  const main = h('div', { class: 'pn-editor-main' });
  const side = h('aside', { class: 'pn-editor-side', aria: { label: 'Changes, checks and answers' } });
  const f = frame(side);
  const changesBox = h('div', { class: 'pn-changes' });

  const summary = textarea({ rows: 2, maxLength: 1000, placeholder: 'What changes and why' });
  const summaryField = field('Summary of changes', summary);
  summary.addEventListener('input', () => {
    draft.summary = summary.value;
    changed();
  });

  const existingList = h('ul', { class: 'pn-existing' });
  const staticTargets = new Map<string, Target>();

  function renderExisting() {
    staticTargets.clear();
    existingList.replaceChildren(
      ...existing.map((t) => {
        const look = statusLook(t.status);
        const pill = h('span', { class: 'pill pn-status' }, look.label);
        pill.style.setProperty('--pn-status', look.color);
        const head = h(
          'div',
          { class: 'pn-existing-head' },
          pill,
          t.key ? h('span', { class: 'mono pn-key' }, visible(t.key)) : null,
          h('span', { class: 'pn-existing-summary' }, plain(t.summary, 200)),
        );
        const extra = h('div', { class: 'pn-existing-extra' });
        const error = h('div', { class: 'field-error', hidden: true, role: 'alert' });
        let control: HTMLElement;
        if (canRework(t)) {
          const entry = draft.rework.find((r) => r.task_id === t.task_id);
          const noteBox = textarea({
            rows: 2,
            maxLength: 1000,
            value: entry?.note ?? '',
            placeholder: 'What to do differently',
            // The task by its plan key, else by its summary: never by its id.
            aria: { label: `Change request for ${visible(t.key ?? plain(t.summary, 60))}` },
          });
          noteBox.addEventListener('input', () => {
            const r = draft.rework.find((x) => x.task_id === t.task_id);
            if (r) r.note = noteBox.value;
            changed();
          });
          extra.append(noteBox);
          extra.hidden = !entry;
          control = checkbox('Request changes', !!entry, (on) => {
            draft.rework = draft.rework.filter((r) => r.task_id !== t.task_id);
            if (on) draft.rework.push({ task_id: t.task_id, note: noteBox.value });
            extra.hidden = !on;
            if (on) noteBox.focus();
            changed();
          });
          staticTargets.set(`rework.${t.task_id}`, {
            setError: (m) => setErr(error, noteBox, m),
            focus: () => noteBox.focus(),
          });
        } else if (canDrop(t)) {
          const entry = draft.drop.find((d) => d.task_id === t.task_id);
          const reason = input({
            value: entry?.reason ?? '',
            maxLength: 500,
            placeholder: 'Why it’s no longer needed',
            aria: { label: `Reason to drop ${visible(t.key ?? plain(t.summary, 60))}` },
          });
          reason.addEventListener('input', () => {
            const d = draft.drop.find((x) => x.task_id === t.task_id);
            if (d) d.reason = reason.value;
            changed();
          });
          extra.append(reason);
          extra.hidden = !entry;
          control = checkbox('Drop task (not started)', !!entry, (on) => {
            draft.drop = draft.drop.filter((d) => d.task_id !== t.task_id);
            if (on) draft.drop.push({ task_id: t.task_id, reason: reason.value });
            extra.hidden = !on;
            if (on) reason.focus();
            for (const e of editors) e.renderDeps();
            changed();
          });
          staticTargets.set(`drop.${t.task_id}`, {
            setError: (m) => setErr(error, reason, m),
            focus: () => reason.focus(),
          });
        } else {
          control = h('span', { class: 'muted pn-kept' }, 'Unchanged');
        }
        return h('li', { class: 'pn-existing-item' }, head, control, extra, error);
      }),
    );
  }

  function setErr(error: HTMLElement, control: HTMLElement, m: string | null) {
    error.hidden = !m;
    error.textContent = m ?? '';
    if (m) control.setAttribute('aria-invalid', 'true');
    else control.removeAttribute('aria-invalid');
  }

  const newList = h('ol', { class: 'pn-tasks' });
  const addBtn = button(
    [icon('plus', 14), 'Add task'],
    () => {
      const taken = [...existing.map((t) => t.key ?? ''), ...draft.new_tasks.map((t) => t.key)];
      draft.new_tasks.push(newTask(nextKey(taken)));
      rebuild();
      changed();
      (newList.lastElementChild?.querySelector('input') as HTMLInputElement | null)?.focus();
    },
    { class: 'btn' },
  );
  const submitBtn = button([icon('check', 14), 'Propose changes'], () => void submit(), {
    class: 'btn btn-primary',
  });

  function rebuild() {
    for (const e of editors) e.destroy();
    f.clearRegistry();
    f.register('summary', { setError: (m) => summaryField.setError(m), focus: () => summary.focus() });
    for (const [path, target] of staticTargets) f.register(path, target);
    editors = draft.new_tasks.map((task, index) =>
      taskEditor(ctx, {
        task,
        index,
        count: draft.new_tasks.length,
        prefix: 'new_tasks',
        candidates: () => [
          ...draft.new_tasks
            .slice(0, index)
            .map((t) => t.key.trim())
            .filter(Boolean)
            .map((k) => ({ value: k, label: `${k} (new)` })),
          ...existing
            .filter(
              (t) =>
                !draft.drop.some((d) => d.task_id === t.task_id) &&
                t.status !== 'CANCELLED' &&
                t.status !== 'ABANDONED',
            )
            .map((t) => ({
              value: t.task_id,
              // A task without a plan key is its summary alone: its id says nothing to a person.
              label: `${t.key ? `${t.key}: ` : ''}${truncate(t.summary, 60)} (${statusLook(t.status).label})`,
            })),
        ],
        register: f.register,
        onInput: changed,
        onKeyChange: (before, after) => {
          if (before && before !== after)
            for (const other of draft.new_tasks)
              if (other !== task) other.depends_on = other.depends_on.map((d) => (d === before ? after : d));
          editors.forEach((e, i) => {
            if (i !== index) e.renderDeps();
          });
        },
        onMove: (delta) => {
          const j = index + delta;
          if (j < 0 || j >= draft.new_tasks.length) return;
          [draft.new_tasks[index], draft.new_tasks[j]] = [
            draft.new_tasks[j] as DraftTask,
            draft.new_tasks[index] as DraftTask,
          ];
          rebuild();
          changed();
        },
        onRemove: () => {
          const removed = draft.new_tasks.splice(index, 1)[0];
          if (removed)
            for (const other of draft.new_tasks)
              other.depends_on = other.depends_on.filter((d) => d !== removed.key.trim());
          rebuild();
          changed();
        },
      }),
    );
    newList.replaceChildren(...editors.map((e) => e.el));
    addBtn.disabled = draft.new_tasks.length >= PLAN_LIMITS.maxTasks;
  }

  function renderChanges() {
    const c = revisionChanges(normalizeRevision(draft), existing);
    const lines = changeLines(c);
    changesBox.replaceChildren(
      h('div', { class: 'pn-errors-title' }, 'Proposed changes'),
      h(
        'ul',
        { class: 'pn-changes-list' },
        lines.map((l) => h('li', null, visible(l))),
      ),
    );
  }

  function changed() {
    renderChanges();
    if (attempted) f.show(validateRevision(normalizeRevision(draft), existing));
  }

  async function submit() {
    if (busy) return;
    attempted = true;
    const wire = normalizeRevision(draft);
    const issues = validateRevision(wire, existing);
    f.show(issues);
    f.setServer([]);
    if (issues.length) {
      focusFirstError(host);
      return;
    }
    const lines = changeLines(revisionChanges(wire, existing));
    const ok = await ctx.confirm({
      title: 'Propose these changes?',
      body: lines.map((l) => visible(l)),
      confirmLabel: 'Propose changes',
    });
    if (!ok) return;
    busy = true;
    submitBtn.disabled = true;
    const r = await actWithError(
      ctx,
      'Couldn’t propose the changes',
      () => ctx.api.proposePlan(data.goal.goal_id, wire),
      (e) => f.setServer(e.errors.length ? e.errors : [errorWords(e)]),
      'Changes proposed. Review and approve them on the Canvas.',
    );
    busy = false;
    submitBtn.disabled = false;
    if (!r) return;
    ctx.refresh();
    done();
  }

  const json = () => exportJson(normalizeRevision(draft));
  /** Loads an exported revision: the JSON tools' import, and a kept draft coming back. */
  const load = (text: string): { error: string } | { warnings: string[] } => {
    const r = importRevision(text);
    if (!r.ok) return { error: r.error };
    draft.summary = r.draft.summary;
    draft.rework = r.draft.rework;
    draft.drop = r.draft.drop;
    draft.new_tasks = r.draft.new_tasks.slice(0, PLAN_LIMITS.maxTasks);
    summary.value = draft.summary;
    renderExisting();
    rebuild();
    changed();
    const known = new Set(existing.map((t) => t.task_id));
    const warnings = [...r.warnings];
    for (const id of [...draft.rework.map((x) => x.task_id), ...draft.drop.map((x) => x.task_id)])
      if (!known.has(id)) warnings.push(`${id} isn’t a task in the active plan`);
    return { warnings };
  };
  const tools = jsonTools(ctx, json, load);

  renderExisting();
  append(
    main,
    notes.length ? note(notes.join(' ')) : null,
    h(
      'div',
      { class: 'pn-goal-line' },
      h('span', { class: 'muted' }, `Goal: `),
      plain(data.goal.request, 300),
      h('span', { class: 'muted' }, ` · active plan version ${active.version}`),
    ),
    summaryField.el,
    h('h3', { class: 'section-title' }, 'Tasks in the active plan'),
    existing.length ? existingList : h('div', { class: 'empty' }, 'The active plan has no tasks.'),
    note(
      'You can request changes only on tasks whose checks failed, and drop only tasks that haven’t started (planned or queued). Tasks you don’t change are kept.',
    ),
    h('h3', { class: 'section-title' }, 'New tasks'),
    newList,
    h('div', { class: 'pn-actions pn-actions-start' }, addBtn),
    tools,
  );
  side.prepend(changesBox);
  host.append(
    h('div', { class: 'pn-editor' }, main, side),
    h(
      'div',
      { class: 'pn-actions' },
      button('Cancel', () => close(), { class: 'btn btn-ghost' }),
      submitBtn,
    ),
  );
  rebuild();
  renderChanges();

  return {
    json,
    load: (text) => void load(text),
    destroy() {
      for (const e of editors) e.destroy();
      editors = [];
    },
  };
}
