/**
 * The desktop Notch's goal line (plan FD-14 as amended by the product review, M9k.7; ERRATA F21):
 * one field. `Enter` offers what it would do ("Ask: <text>? Press Enter"); a second `Enter` on the
 * unchanged line does it. A goal to plan is planned by the Master Brain when it can plan, otherwise
 * its plan editor opens, as the New goal dialog does. It understands no command words: pausing,
 * halting, approving and the rest are buttons in the same card or one click away.
 *
 * The line starts as a question (2026-12-05), like a new conversation in the Chat: typing changes
 * nothing in the project and calls no planner unless Do or Plan is chosen on the line itself.
 */
import { GOAL_LIMITS } from '../panels/new-goal.js';
import { type AppContext, type Component, openModal } from '../shell/context.js';
import { h, replace } from '../ui/dom.js';
import { icon } from '../ui/svg.js';
import { EMPTY_HINT, goalLine } from './quick-prompt-parse.js';

type Tone = 'hint' | 'ok' | 'error' | 'ask';

export interface QuickPromptOptions {
  /** Called after a goal was created (the Notch folds the card); not while the offer waits for Enter. */
  onDone?: () => void;
}

let counter = 0;

export const GOAL_PLACEHOLDER = 'Describe a goal…';
export const ASK_PLACEHOLDER = 'Ask about this project…';

/** The field's name for assistive technology: what its placeholder says, without the dots. */
const nameOf = (placeholder: string): string => placeholder.replace(/…$/, '');

/** How the line is taken up (2026-11-18): each is one click on the line itself. */
export type LineMode = 'ask' | 'do' | 'plan';
export const LINE_MODES: readonly {
  mode: LineMode;
  label: string;
  title: string;
  placeholder: string;
  offer: string;
}[] = [
  {
    mode: 'ask',
    label: 'Ask',
    title: 'Ask a question. One agent answers it. Nothing is changed, checked or merged.',
    placeholder: ASK_PLACEHOLDER,
    offer: 'Ask',
  },
  {
    mode: 'do',
    label: 'Do',
    title: 'Run one task. One agent starts it right away, with no plan to approve.',
    placeholder: 'Describe a task…',
    offer: 'Start now with one agent',
  },
  {
    mode: 'plan',
    label: 'Plan',
    title: 'Plan a goal. It’s split into tasks, and you approve the plan before anything starts.',
    placeholder: GOAL_PLACEHOLDER,
    offer: 'Create a goal',
  },
];

export function quickPrompt(ctx: AppContext, opts: QuickPromptOptions = {}): Component {
  const feedbackId = `dk-qp-feedback-${++counter}`;
  const input = h('input', {
    class: 'input dk-qp-input',
    type: 'text',
    placeholder: ASK_PLACEHOLDER,
    autocomplete: 'off',
    spellcheck: true,
    // The line is one goal's request: the length the New goal dialog allows.
    maxLength: GOAL_LIMITS.requestMax,
    aria: { label: nameOf(ASK_PLACEHOLDER), describedby: feedbackId },
  });
  const feedback = h('div', { class: 'dk-qp-feedback', id: feedbackId, role: 'status', aria: { live: 'polite' } });
  // A question by default (2026-12-05): it was a goal to plan, which a line typed in passing
  // turned into a plan to approve, or a call to the planner.
  let mode: LineMode = 'ask';
  const modeButtons = LINE_MODES.map((m) => {
    const b = h('button', { type: 'button', class: 'dk-qp-mode', title: m.title, dataset: { mode: m.mode } }, m.label);
    b.addEventListener('click', () => setMode(m.mode));
    return b;
  });
  const modes = h('div', { class: 'dk-qp-modes', role: 'group', aria: { label: 'Mode' } }, ...modeButtons);
  const el = h(
    'div',
    { class: 'dk-qp' },
    h('div', { class: 'dk-qp-row' }, h('span', { class: 'dk-qp-mark' }, icon('goal', 14)), input, modes),
    feedback,
  );
  const spec = () => LINE_MODES.find((m) => m.mode === mode) ?? (LINE_MODES[2] as (typeof LINE_MODES)[number]);
  function setMode(next: LineMode): void {
    mode = next;
    for (const b of modeButtons) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    input.placeholder = spec().placeholder;
    input.setAttribute('aria-label', nameOf(spec().placeholder));
    // What Enter offered was for the other way of taking it up.
    pending = null;
    clearFeedback();
    input.focus();
  }

  /** The goal offered by the last Enter, and the line as it was then: only that line creates it. */
  let pending: { text: string; line: string } | null = null;
  let busy = false;
  let destroyed = false;

  function show(tone: Tone, ...content: (Node | string)[]): void {
    feedback.className = `dk-qp-feedback dk-qp-${tone}`;
    replace(feedback, ...content);
  }

  function clearFeedback(): void {
    feedback.className = 'dk-qp-feedback';
    replace(feedback);
  }

  async function createGoal(text: string): Promise<void> {
    const board = ctx.store.select('board');
    const direct = mode !== 'plan';
    // A question and a single task need no planner.
    const plan = direct ? false : (board?.brain?.planner_available ?? false);
    const r = await ctx.act(
      mode === 'ask'
        ? 'Couldn’t ask the question'
        : mode === 'do'
          ? 'Couldn’t start the task'
          : 'Couldn’t create the goal',
      () =>
        ctx.api.createGoal({
          request: text,
          constraints: [],
          outcomes: [],
          priority: 'normal',
          plan,
          ...(direct ? { mode } : {}),
        }),
      mode === 'ask'
        ? 'Asked. The answer appears here when it’s ready.'
        : mode === 'do'
          ? 'Started. One agent is taking it now.'
          : plan
            ? 'Goal created. Friday is planning it.'
            : 'Goal created. Write its plan.',
    );
    if (destroyed) return;
    if (!r) {
      show(
        'error',
        mode === 'ask'
          ? 'Couldn’t ask the question.'
          : mode === 'do'
            ? 'Couldn’t start the task.'
            : 'Couldn’t create the goal.',
      );
      return;
    }
    // The canvas moves to the new card as soon as it is on the board (2026-11-23).
    if (r.goal_id) ctx.store.patch('ui', { revealId: r.goal_id });
    ctx.refresh();
    // Without a planner nobody else writes the plan: its editor opens on the new goal.
    if (!direct && !plan && r.goal_id) openModal(ctx, { kind: 'plan-editor', id: r.goal_id, mode: 'first' });
    input.value = '';
    show(
      'ok',
      mode === 'ask'
        ? 'Asked. The answer will appear here.'
        : mode === 'do'
          ? 'Started.'
          : plan
            ? 'Goal created.'
            : 'Goal created. Write its plan in the editor.',
    );
    opts.onDone?.();
  }

  async function submit(): Promise<void> {
    const line = input.value;
    if (pending && line === pending.line) {
      const text = pending.text;
      pending = null;
      await createGoal(text);
      return;
    }
    pending = null;
    const parsed = goalLine(line);
    if (parsed.kind === 'empty') {
      show('hint', EMPTY_HINT);
      return;
    }
    if (parsed.kind === 'invalid') {
      show('error', parsed.message);
      return;
    }
    pending = { text: parsed.text, line };
    // The human's own words: shown as text, in full.
    show(
      'ask',
      h(
        'span',
        { class: 'dk-qp-ask' },
        `${spec().offer}: `,
        h('span', { class: 'dk-qp-goal' }, parsed.text),
        '? ',
        h('strong', null, 'Press Enter'),
      ),
    );
  }

  async function onEnter(): Promise<void> {
    if (busy) return;
    busy = true;
    el.classList.add('dk-qp-busy');
    try {
      await submit();
    } finally {
      busy = false;
      el.classList.remove('dk-qp-busy');
    }
  }

  function onKey(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      // The line owns Enter: it never reaches an approval card's keys (plan FD-28).
      event.preventDefault();
      event.stopPropagation();
      // A held-down Enter repeats: only a new press may confirm what the first one offered (review M9i).
      if (event.repeat) return;
      void onEnter();
    } else if (event.key === 'Escape' && (input.value || pending)) {
      event.preventDefault();
      event.stopPropagation();
      input.value = '';
      pending = null;
      clearFeedback();
    }
  }

  function onInput(): void {
    if (pending && input.value !== pending.line) {
      pending = null;
      clearFeedback();
    }
  }

  input.addEventListener('keydown', onKey);
  input.addEventListener('input', onInput);
  for (const b of modeButtons) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));

  return {
    el,
    destroy() {
      destroyed = true;
      input.removeEventListener('keydown', onKey);
      input.removeEventListener('input', onInput);
      el.remove();
    },
  };
}
