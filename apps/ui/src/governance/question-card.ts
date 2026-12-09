/**
 * Question cards act by kind (plan FD-21, §7.5). An agent's question and `ambiguous_intent` get
 * option chips (keys 1–4 and arrows while the card has focus), a reply box (typing selects it) and
 * Send (`Ctrl+Enter`), which composes `Selected: …` and `Note: …`; Later folds the card; Let the
 * agent decide answers "No preference; use your judgement". Every other kind gets the buttons that
 * do the work — recover, explain and pin routing, integrate again, revise the plan, rework, cancel —
 * and Friday settles the question when its cause is resolved (plan §5.7). The option strings of
 * Friday's own kinds are CLI instructions: never choices, at most small print. Every box a person
 * types an answer into is labelled "Reply to <agent>": one wording for one act.
 */

import type { EscalationView, RoutingOfferView } from '@friday/protocol';
import { agentKeyTip, agentName } from '../model/agent-names.js';
import {
  classifyEscalation,
  composeAnswer,
  isDirectGoal,
  LET_AGENT_DECIDE,
  type QuestionSpec,
  type QuotaWorker,
  quotaChoice,
} from '../model/escalations.js';
import { blockSentence, clockWords, hostBlocks, hostName, liftedWords, liftLabel } from '../model/host-blocks.js';
import { defaultModel, hostLabel, modelLabel, modelName, usableModels } from '../model/models.js';
import { fixedInSettings, PLANNER_FAILURES, plannerTrouble, plannerTroubleWords } from '../model/planner-words.js';
import { kindWord, routingBlockWords } from '../model/routing-words.js';
import { MERGE_WORDS, WORKER_BY_ITSELF, wordsFor, workerWords } from '../model/status.js';
import { hasHidden, visible } from '../model/text.js';
import { cancelTask } from '../shell/cancel-task.js';
import { type AppContext, type Component, openDrawer, openModal } from '../shell/context.js';
import { append, button, h, type Props, replace, setText } from '../ui/dom.js';
import { cleanText, stripEscapes, timeAgo, truncate } from '../ui/format.js';
import type { Binding } from '../ui/keys.js';
import { icon } from '../ui/svg.js';
import { ARMING_TEXT, type ArmingController, armDecisions, type Clock } from './arming.js';
import {
  agentKeyOf,
  agentNameOf,
  agentText,
  decisionText,
  HIDDEN_WARNING,
  nextId,
  taskLine,
  taskOf,
} from './common.js';

export interface QuestionCardOptions {
  /** The Notch's smaller card. */
  compact?: boolean;
  /**
   * "Later": the Notch folds the card, the Studio closes it. The question stays pending. Left out
   * where there is nothing to fold or close (the card under its message in a conversation), the
   * card has no "Later": the button was there and did nothing (2026-12-05).
   */
  onLater?: () => void;
  /** After the question was answered or acted on from this card. */
  onDone?: () => void;
  clock?: Clock;
}

interface Built {
  body: HTMLElement[];
  /** Decision buttons the card arms. */
  decisions: HTMLButtonElement[];
  /** Keys while focus is inside the card. */
  bindings?: Binding[];
}

interface Kit {
  ctx: AppContext;
  e: EscalationView;
  spec: QuestionSpec;
  arming: () => ArmingController;
  status: HTMLElement;
  done: (text: string) => void;
  opts: QuestionCardOptions;
}

/** Who asks, by name: an agent as every screen names it ("Claude Code"), its key when the board does not know it. */
function askerText(ctx: AppContext, e: EscalationView, spec: QuestionSpec): string {
  const board = ctx.store.select('board');
  if (spec.asker === 'agent') return agentNameOf(board, agentKeyOf(board, e.requested_by_id), 'an agent');
  if (spec.asker === 'master_brain') return 'the planning model';
  return 'Friday';
}

/** The asker's name on the card: monospaced only when it is an agent's key as written; the key of a named agent in the tooltip. */
function askerProps(ctx: AppContext, e: EscalationView, spec: QuestionSpec): Props {
  const board = ctx.store.select('board');
  const key = spec.asker === 'agent' ? agentKeyOf(board, e.requested_by_id) : null;
  if (!key) return {};
  return agentName(board, key) ? agentKeyTip(board, key) : { class: 'mono' };
}

/** The label of a reply box: who reads what is typed there, with visible escapes. */
export function replyLabel(to: string): string {
  return `Reply to ${visible(to)}`;
}

export function questionCard(ctx: AppContext, escalation: EscalationView, opts: QuestionCardOptions = {}): Component {
  const e = escalation;
  const board = ctx.store.select('board');
  const spec = classifyEscalation(e, {
    plannerAvailable: !!board?.brain?.planner_available,
    directGoal: isDirectGoal(board?.goals, e.goal_id),
  });
  const titleId = nextId('question-title');
  const hint = h('div', { class: 'gv-arming-hint', aria: { live: 'polite' } }, ARMING_TEXT);
  const status = h('div', { class: 'gv-status', role: 'status', aria: { live: 'polite' } });
  let popScope: (() => void) | null = null;
  let settled = false;

  const el = h('section', {
    class: ['gv-card', 'gv-question', `gv-question-${spec.card}`, opts.compact && 'gv-compact'],
    role: 'group',
    aria: { labelledby: titleId },
    dataset: { escalationId: e.escalation_id, kind: e.kind ?? 'agent' },
  });

  let arming: ArmingController | null = null;
  const kit: Kit = {
    ctx,
    e,
    spec,
    arming: () => arming as ArmingController,
    status,
    opts,
    done: (text) => {
      settled = true;
      setText(status, text);
      for (const b of built.decisions) b.disabled = true;
      ctx.refresh();
      opts.onDone?.();
    },
  };

  const head = h(
    'header',
    { class: 'gv-card-head' },
    h('span', { class: 'gv-card-icon gv-tone-question' }, icon('question', 16)),
    h('h3', { class: 'gv-card-title', id: titleId }, spec.title),
    h('span', { class: 'spacer' }),
    h('span', { class: 'gv-age muted' }, timeAgo(e.created_at, ctx.now())),
  );
  const from = h(
    'p',
    { class: 'gv-from' },
    'From ',
    h('strong', askerProps(ctx, e, spec), visible(askerText(ctx, e, spec))),
    e.task_id ? [' · ', taskLine(board, e.task_id)] : null,
  );

  const built = buildBody(kit);
  const onLater = opts.onLater;
  const later = onLater
    ? h(
        'div',
        { class: 'gv-actions gv-actions-end' },
        button('Later', () => onLater(), { class: 'btn btn-ghost gv-later' }),
      )
    : null;

  append(el, head, from, ...built.body, later, hint, status);
  arming = armDecisions(el, {
    key: JSON.stringify([e.escalation_id, e.question, e.options, e.kind]),
    hint,
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  for (const b of built.decisions) arming.register(b);

  const onFocusIn = (): void => {
    if (popScope || !built.bindings?.length || settled) return;
    popScope = ctx.keys.push({ name: 'question-card', bindings: built.bindings });
  };
  const onFocusOut = (ev: FocusEvent): void => {
    const next = ev.relatedTarget as Node | null;
    if (next && el.contains(next)) return;
    popScope?.();
    popScope = null;
  };
  el.addEventListener('focusin', onFocusIn);
  el.addEventListener('focusout', onFocusOut as EventListener);

  return {
    el,
    destroy(): void {
      popScope?.();
      popScope = null;
      arming?.destroy();
      el.removeEventListener('focusin', onFocusIn);
      el.removeEventListener('focusout', onFocusOut as EventListener);
      el.remove();
    },
  };
}

// ---------------------------------------------------------------------------------------------

/** The elements that exist (builders return null for what does not apply). */
function present(items: (HTMLElement | null)[]): HTMLElement[] {
  return items.filter((x): x is HTMLElement => x !== null);
}

function buildBody(kit: Kit): Built {
  switch (kit.spec.card) {
    case 'free':
      return freeBody(kit);
    case 'recovery':
      return recoveryBody(kit);
    case 'routing':
      // A task with no agent to run it gets the card that leads with "Run it on …"; a host that ran
      // a model its constraints forbid keeps the card that explains and pins.
      return kit.spec.kind === 'routing_blocked' ? routingBlockedBody(kit) : routingBody(kit);
    case 'integration':
      return integrationBody(kit);
    case 'unanswered':
      return unansweredBody(kit);
    case 'setup':
      return setupBody(kit);
    case 'checks':
      return checksBody(kit);
    case 'folder':
      return folderBody(kit);
    case 'install':
      return installBody(kit);
    case 'quota':
      return quotaBody(kit);
    case 'brain':
      return brainBody(kit);
  }
}

/** The question, why, proposed action and evidence. */
function context(spec: QuestionSpec): HTMLElement[] {
  // What the human answers: shown with hidden characters marked, never silently shortened (FD-28).
  const out: HTMLElement[] = [];
  out.push(h('p', { class: 'gv-question-text' }, decisionText(spec.question)));
  if (spec.why) out.push(h('p', { class: 'gv-why' }, h('span', { class: 'gv-k' }, 'Why: '), decisionText(spec.why)));
  if (spec.proposedAction)
    out.push(
      h('p', { class: 'gv-why' }, h('span', { class: 'gv-k' }, 'Proposed: '), decisionText(spec.proposedAction)),
    );
  if (spec.evidence.length)
    out.push(
      h(
        'details',
        { class: 'gv-evidence' },
        h('summary', null, `Evidence (${spec.evidence.length})`),
        h('ul', null, ...spec.evidence.slice(0, 8).map((x) => h('li', null, truncate(decisionText(x), 500)))),
      ),
    );
  const seen = [spec.question, spec.why, spec.proposedAction, ...spec.evidence].filter((x): x is string => !!x);
  if (seen.some((x) => hasHidden(stripEscapes(x))))
    out.push(h('div', { class: 'hidden-warning', role: 'note' }, HIDDEN_WARNING));
  return out;
}

/** The CLI instructions of a system kind, as small print (never as choices). */
function cliHints(spec: QuestionSpec): HTMLElement | null {
  if (!spec.cliHints.length) return null;
  return h(
    'details',
    { class: 'gv-cli' },
    h('summary', null, 'Terminal commands'),
    h('ul', null, ...spec.cliHints.map((x) => h('li', { class: 'mono' }, truncate(visible(x), 300)))),
  );
}

async function answer(kit: Kit, text: string, sent: string, button?: HTMLButtonElement): Promise<boolean> {
  if (!text.trim()) return false;
  if (button) button.disabled = true;
  setText(kit.status, 'Sending…');
  const r = await kit.ctx.act('Couldn’t send the answer', () => kit.ctx.api.answer(kit.e.escalation_id, text));
  if (r === undefined) {
    if (button) button.disabled = false;
    setText(kit.status, '');
    return false;
  }
  kit.done(sent);
  return true;
}

function decisionButton(
  label: string,
  kit: Kit,
  run: (b: HTMLButtonElement) => void | Promise<void>,
  cls = 'btn',
): HTMLButtonElement {
  const b = button(label, () => undefined, { class: `${cls} gv-decide` });
  b.addEventListener('click', (ev) => {
    if (b.disabled) return;
    kit.arming().guard(() => void run(b))(ev);
  });
  return b;
}

// ---- an agent's question and ambiguous_intent

function freeBody(kit: Kit): Built {
  const { spec } = kit;
  let selected: number | null = null;
  const groupId = nextId('choices');
  const chips = spec.choices.map((option, i) => {
    const chip = h(
      'button',
      {
        type: 'button',
        class: 'gv-chip',
        role: 'radio',
        aria: { checked: 'false' },
        tabIndex: i === 0 ? 0 : -1,
        dataset: { index: String(i) },
      },
      i < 4 ? h('span', { class: 'kbd', aria: { hidden: 'true' } }, String(i + 1)) : null,
      h('span', { class: 'gv-chip-text' }, visible(option)),
    );
    chip.addEventListener('click', () => select(i));
    return chip;
  });
  const noteId = nextId('write-in');
  const note = h('textarea', {
    class: 'textarea gv-write-in',
    id: noteId,
    rows: 2,
    maxLength: 4000,
    placeholder: spec.choices.length ? 'Or write your own answer' : 'Write an answer',
  });
  const send = decisionButton(
    'Send',
    kit,
    async (b) => {
      const text = composeAnswer(selected === null ? null : (spec.choices[selected] ?? null), note.value);
      if (!text) {
        setText(kit.status, 'Select an option or write an answer first.');
        return;
      }
      await answer(kit, text, 'Answer sent', b);
    },
    'btn btn-primary',
  );
  send.append(' ', h('span', { class: 'kbd', aria: { hidden: 'true' } }, 'Ctrl+Enter'));
  send.setAttribute('aria-keyshortcuts', 'Control+Enter');
  const letDecide = decisionButton('Let the agent decide', kit, async (b) => {
    await answer(kit, LET_AGENT_DECIDE, 'The agent will decide', b);
  });

  const select = (i: number | null): void => {
    selected = i;
    chips.forEach((c, j) => {
      c.setAttribute('aria-checked', j === i ? 'true' : 'false');
      c.classList.toggle('gv-chip-on', j === i);
      c.tabIndex = j === (i ?? 0) ? 0 : -1;
    });
    note.classList.toggle('gv-write-in-on', i === null && note.value.trim().length > 0);
  };
  // Typing in the write-in selects the write-in.
  note.addEventListener('input', () => {
    if (note.value.trim()) select(null);
    else note.classList.remove('gv-write-in-on');
  });

  const move = (delta: number) => () => {
    if (!chips.length) return;
    const from = selected ?? (delta > 0 ? -1 : 0);
    const next = (from + delta + chips.length) % chips.length;
    select(next);
    chips[next]?.focus();
  };

  const bindings = [
    ...chips.slice(0, 4).map((_, i) => ({ key: String(i + 1), run: () => select(i), description: `Option ${i + 1}` })),
    { key: 'ArrowDown', run: move(1) },
    { key: 'ArrowRight', run: move(1) },
    { key: 'ArrowUp', run: move(-1) },
    { key: 'ArrowLeft', run: move(-1) },
    { key: 'Enter', ctrl: true, inFields: true, run: () => send.click(), description: 'Send' },
  ];

  return {
    body: present([
      ...context(spec),
      chips.length
        ? h('div', { class: 'gv-chips', role: 'radiogroup', aria: { label: 'Options' }, id: groupId }, ...chips)
        : h('p', { class: 'muted gv-no-options' }, 'No options were given. Write an answer.'),
      h(
        'div',
        { class: 'field gv-write-in-field' },
        h('label', { class: 'field-label', for: noteId }, replyLabel(askerText(kit.ctx, kit.e, spec))),
        note,
      ),
      h('div', { class: 'gv-actions' }, send, letDecide),
      waitingHint(kit),
    ]),
    decisions: [send, letDecide],
    bindings,
  };
}

/**
 * An agent that ended its turn to wait (plan FD-22): a spawned one continues in its session with the
 * answer as its next message; an attached session in an editor reads it when asked there.
 */
function waitingHint(kit: Kit): HTMLElement | null {
  const board = kit.ctx.store.select('board');
  const task = taskOf(board, kit.e.task_id);
  if (task?.status !== 'WAITING') return null;
  const harness = board?.harnesses.find((x) => x.harness_id === task.assigned_harness_id);
  const text =
    harness?.attach_mode === 'spawn'
      ? 'This agent paused and needs your input. Your answer resumes it in the same session.'
      : 'This agent runs in an editor. After you answer, ask it there to check its Friday inbox.';
  return h('p', { class: 'field-hint' }, text);
}

// ---- recovery_needed

function recoveryBody(kit: Kit): Built {
  const { spec, ctx } = kit;
  const d = (kit.e.details ?? {}) as Record<string, unknown>;
  // The agent's host stopped the attempt at the agent's own spending limit (2026-11-17): one
  // button raises the limit and lets the task continue; the other ways stay behind "Other options".
  if (spec.taskId && d.reason === 'budget_exceeded' && d.scope === 'agent') {
    const taskId = spec.taskId;
    const raise = button(
      [icon('rework', 14), 'Raise limit and continue…'],
      () => openModal(ctx, { kind: 'raise-limit', id: taskId }),
      { class: 'btn btn-primary' },
    );
    const other = button('Other options…', () => openModal(ctx, { kind: 'recover', id: taskId }), { class: 'btn' });
    return {
      body: present([
        ...context(spec),
        h(
          'p',
          { class: 'field-hint' },
          'Friday won’t retry this automatically. Another attempt at the same limit would stop at the same place.',
        ),
        h('div', { class: 'gv-actions' }, raise, other),
      ]),
      decisions: [],
    };
  }
  const recover = button(
    [icon('rework', 14), 'Recover…'],
    () => {
      if (spec.taskId) openModal(ctx, { kind: 'recover', id: spec.taskId });
    },
    { class: 'btn btn-primary' },
  );
  return {
    body: present([
      ...context(spec),
      typeof d.preserved_ref === 'string' ? agentText('Earlier changes saved at', d.preserved_ref) : null,
      h(
        'p',
        { class: 'field-hint' },
        'The recovery dialog shows each option and why it is or isn’t available. This question closes once a recovery runs.',
      ),
      spec.taskId ? h('div', { class: 'gv-actions' }, recover) : null,
      cliHints(spec),
    ]),
    decisions: [],
  };
}

// ---- routing_blocked: who runs this task? (2026-11-17)

/**
 * A task routing does not let start. The card said the decision's own sentence, offered "Why" and a
 * list of every model id in the catalog (the dearest first, most of which no agent here could run),
 * and fixed one task at a time. It now says what is wrong in a person's words and leads with the way
 * out: give the task to a connected agent ("Run it on …"), which Friday follows with that agent's
 * model. Choosing a model, for this task or for every task of its kind, and the decision's own
 * words are one step further.
 */
function routingBlockedBody(kit: Kit): Built {
  const { spec, ctx } = kit;
  const taskId = spec.taskId ?? '';
  const d = (kit.e.details ?? {}) as Record<string, unknown>;
  const codes = Array.isArray(d.reason_codes) ? (d.reason_codes as unknown[]).filter((c) => typeof c === 'string') : [];
  const task = ctx.store.select('board')?.tasks.find((t) => t.task_id === taskId);
  const said = h('p', { class: 'gv-question-text' }, routingBlockWords(codes as string[]));
  const details = h(
    'details',
    { class: 'gv-details' },
    h('summary', null, 'Details'),
    h('p', { class: 'muted' }, decisionText(spec.question)),
  );
  const runOn = h(
    'div',
    { class: 'gv-run-on', aria: { live: 'polite' } },
    taskId ? h('p', { class: 'muted' }, 'Looking for an agent that can run it…') : null,
  );
  const whyBox = h('div', { class: 'gv-routing-why', hidden: true });
  const pinBox = h('div', { class: 'gv-pin', hidden: true });

  const give = (offer: RoutingOfferView): HTMLButtonElement => giveButton(kit, taskId, offer);

  const showOffers = (offers: RoutingOfferView[] | null): void => {
    if (offers === null) {
      // The answer did not come: the other ways below still work.
      replace(runOn);
      return;
    }
    const can = offers.filter((o) => !o.blocked);
    if (!can.length) {
      // Nobody is sent to fetch a worker (2026-12-05): Friday starts the one a task needs, and
      // says here what it is doing or why it cannot. Agents stays one click away, as a detail.
      const worker = workerWords(task);
      replace(
        runOn,
        h(
          'p',
          null,
          offers.length
            ? 'None of the connected agents can run it, whichever one it’s assigned to.'
            : 'No agent is connected for it yet.',
        ),
        h('p', { class: 'gv-worker', dataset: { state: worker?.state ?? 'none' } }, worker?.text ?? WORKER_BY_ITSELF),
        h(
          'div',
          { class: 'gv-actions' },
          button('View agents', () => openDrawer(ctx, { kind: 'agents' }), { class: 'btn btn-ghost' }),
        ),
      );
      return;
    }
    const buttons = can.slice(0, 6).map(give);
    for (const b of buttons) kit.arming().register(b);
    replace(runOn, h('p', { class: 'field-label' }, 'Run it on'), h('div', { class: 'gv-actions' }, ...buttons));
    kit.arming().check();
  };
  if (taskId) {
    ctx.api.get<RoutingExplain>(`/routing/explain/${encodeURIComponent(taskId)}`).then(
      (r) => showOffers(Array.isArray(r?.offers) ? r.offers : null),
      () => showOffers(null),
    );
  }

  const pinOpen = button(
    'Choose a model…',
    async () => {
      pinBox.hidden = false;
      replace(pinBox, h('p', { class: 'muted' }, 'Loading models…'));
      const r = await ctx.act('Couldn’t load the models', () => ctx.api.models());
      const models = usableModels(r?.models);
      if (!r || !models.length) {
        replace(
          pinBox,
          h(
            'p',
            { class: 'muted' },
            r ? 'No model is available that an agent on this computer can run.' : 'Couldn’t load the models.',
          ),
        );
        return;
      }
      const selectId = nextId('pin-model');
      const select = h(
        'select',
        { class: 'select gv-pin-select', id: selectId },
        ...models.map((m) => h('option', { value: m.id }, visible(modelLabel(m)))),
      );
      select.value = defaultModel(models);
      const allId = nextId('pin-all');
      const all = h('input', { type: 'checkbox', id: allId });
      const pin = decisionButton(
        'Use this model',
        kit,
        async (b) => {
          const model = select.value;
          if (!model) return;
          const kind = all.checked && task?.kind ? task.kind : null;
          b.disabled = true;
          const ok = await ctx.act(
            'Couldn’t set the model',
            () =>
              ctx.api.pin(
                kind
                  ? { scope: 'kind', target: kind, model, note: 'chosen for a task that had no agent' }
                  : { scope: 'task', target: taskId, model, note: 'chosen for a task that had no agent' },
              ),
            kind
              ? `${modelName(model)} is set for every ${kindWord(kind)} task`
              : `${modelName(model)} is set for this task`,
          );
          b.disabled = false;
          if (ok) kit.done(`${modelName(model)} is set. This question closes when the task starts.`);
        },
        'btn btn-primary',
      );
      kit.arming().register(pin);
      replace(
        pinBox,
        h('label', { class: 'field-label', for: selectId }, 'Model'),
        h('div', { class: 'row' }, select, pin),
        task?.kind
          ? h(
              'label',
              { class: 'check gv-pin-all', for: allId },
              all,
              h('span', null, `Use it for every ${kindWord(task.kind)} task, not just this one`),
            )
          : null,
        h(
          'p',
          { class: 'muted gv-pin-home' },
          'Only an agent that can run the model gets the task. Your choices are saved in Settings > Models.',
        ),
      );
      kit.arming().check();
    },
    { class: 'btn' },
  );
  const why = button(
    'Show why',
    async () => {
      whyBox.hidden = false;
      replace(whyBox, h('p', { class: 'muted' }, 'Loading the explanation…'));
      const r = await ctx.act('Couldn’t load the explanation', () =>
        ctx.api.get<RoutingExplain>(`/routing/explain/${encodeURIComponent(taskId)}`),
      );
      replace(whyBox, r ? explainView(r) : h('p', { class: 'muted' }, 'Couldn’t load the explanation.'));
    },
    { class: 'btn btn-ghost' },
  );
  const cancel = cancelTaskButton(kit);
  const blockRows = hostBlockRows(kit);
  return {
    body: present([
      said,
      ...blockRows,
      taskId ? runOn : null,
      taskId ? h('div', { class: 'gv-actions' }, pinOpen, why, cancel) : null,
      pinBox,
      whyBox,
      details,
    ]),
    decisions: [cancel],
  };
}

/** "Run it on …": gives the task to one connected agent. */
function giveButton(kit: Kit, taskId: string, offer: RoutingOfferView): HTMLButtonElement {
  const { ctx } = kit;
  const own = offer.attach_mode !== 'spawn';
  // What happens on the click is in the label: the arming of a decision owns the button's tooltip.
  const board = ctx.store.select('board');
  // The agent by the name every screen gives it; one the board does not know yet by its key and app.
  const known = agentName(board, offer.agent_key);
  const name = known ?? visible(offer.agent_key);
  const how = own ? 'your editor' : offer.free ? '' : 'busy now';
  const label = known
    ? `${known}${how ? ` (${how})` : ''}`
    : `${name} (${hostLabel(offer.host)}${how ? `, ${how}` : ''})`;
  return decisionButton(
    label,
    kit,
    async (btn) => {
      btn.disabled = true;
      const r = await ctx.act('Couldn’t assign the task', () => ctx.api.assign(taskId, offer.agent_key));
      if (!r) {
        btn.disabled = false;
        return;
      }
      if (r.mode === 'assigned') {
        kit.done(`Assigned to ${name}. It starts now.`);
        return;
      }
      // Kept for the agent: the question closes by itself when the task starts there.
      ctx.refresh();
      setText(
        kit.status,
        own
          ? `Reserved for ${name}. Start it in ${hostLabel(offer.host)} with /friday.`
          : `Reserved for ${name}. It starts when that agent is idle.`,
      );
    },
    'btn btn-primary',
  );
}

/** A host that is kept out (not signed in, a limit), each with the button that tries it again. */
function hostBlockRows(kit: Kit): HTMLElement[] {
  const { ctx } = kit;
  return hostBlocks(ctx.store.select('board')).map((b) => {
    const lift = button(
      liftLabel(b),
      async () => {
        lift.disabled = true;
        const done = await ctx.act(
          b.kind === 'sign_in' ? 'Couldn’t check the sign-in again' : 'Couldn’t retry the agent',
          () => ctx.api.clearReadiness(b.host, b.model),
          (answer) => liftedWords(b, answer),
        );
        if (done) {
          ctx.refresh();
          kit.status.textContent = 'Friday is offering the task again. This question closes when it starts.';
        } else lift.disabled = false;
      },
      { class: b.kind === 'sign_in' ? 'btn btn-primary' : 'btn' },
    );
    return h(
      'div',
      { class: 'gv-host-block', dataset: { host: b.host, kind: b.kind } },
      h('p', null, blockSentence(b)),
      h('div', { class: 'gv-actions' }, lift),
    );
  });
}

// ---- routing_violated

interface RoutingExplain {
  /** The connected agents the task could be given to, and whether it would start there. */
  offers?: RoutingOfferView[];
  dry_run?: {
    blocked?: boolean;
    reason?: string;
    source?: string;
    model?: string | null;
    constraints?: string[];
    excluded?: { model: string; reason: string }[];
  };
}

function routingBody(kit: Kit): Built {
  const { spec, ctx } = kit;
  const taskId = spec.taskId ?? '';
  const whyBox = h('div', { class: 'gv-routing-why', hidden: true });
  const pinBox = h('div', { class: 'gv-pin', hidden: true });
  const why = button(
    'Show why',
    async () => {
      whyBox.hidden = false;
      replace(whyBox, h('p', { class: 'muted' }, 'Loading the explanation…'));
      const r = await ctx.act('Couldn’t load the explanation', () =>
        ctx.api.get<RoutingExplain>(`/routing/explain/${encodeURIComponent(taskId)}`),
      );
      if (!r) {
        replace(whyBox, h('p', { class: 'muted' }, 'Couldn’t load the explanation.'));
        return;
      }
      replace(whyBox, explainView(r));
    },
    { class: 'btn btn-ghost' },
  );
  const pinOpen = button(
    'Choose a model…',
    async () => {
      pinBox.hidden = false;
      replace(pinBox, h('p', { class: 'muted' }, 'Loading models…'));
      const r = await ctx.act('Couldn’t load the models', () => ctx.api.models());
      if (!r) {
        replace(pinBox, h('p', { class: 'muted' }, 'Couldn’t load the models.'));
        return;
      }
      const selectId = nextId('pin-model');
      const select = h(
        'select',
        { class: 'select gv-pin-select', id: selectId },
        ...r.models.map((m) => h('option', { value: m.id }, visible(m.id))),
      );
      const pin = decisionButton(
        'Use this model',
        kit,
        async (b) => {
          const model = select.value;
          if (!model) return;
          b.disabled = true;
          const ok = await ctx.act(
            'Couldn’t set the model',
            () => ctx.api.pin({ scope: 'task', target: taskId, model, note: 'pinned from a routing question' }),
            `${model} is set for this task`,
          );
          b.disabled = false;
          if (ok) kit.done(`${model} is set. This question closes when the task starts.`);
        },
        'btn btn-primary',
      );
      kit.arming().register(pin);
      replace(
        pinBox,
        r.models.length
          ? [
              h('label', { class: 'field-label', for: selectId }, 'Model'),
              h('div', { class: 'row' }, select, pin),
              // The card keeps its own model choice (review §5); the choices' home is Settings > Models (M9k.4).
              h('p', { class: 'muted gv-pin-home' }, 'Your choices are saved in Settings > Models.'),
            ]
          : h('p', { class: 'muted' }, 'No models are available to choose.'),
      );
    },
    { class: 'btn' },
  );
  const cancel = cancelTaskButton(kit);
  // A host that is kept out (not signed in, a limit) is often why no agent may run the task: said
  // in plain words, with the button that tries it again (2026-11-17).
  const blockRows = hostBlockRows(kit);
  return {
    body: present([
      ...context(spec),
      ...blockRows,
      taskId ? h('div', { class: 'gv-actions' }, why, pinOpen, cancel) : null,
      whyBox,
      pinBox,
      cliHints(spec),
    ]),
    decisions: [cancel],
  };
}

function explainView(r: RoutingExplain): HTMLElement {
  const d = r.dry_run ?? {};
  return h(
    'div',
    { class: 'gv-explain' },
    h(
      'p',
      null,
      d.blocked
        ? h('span', { class: 'badge badge-danger' }, 'Blocked')
        : h('span', { class: 'badge badge-good' }, 'Can start'),
      ' ',
      cleanText(String(d.reason ?? 'No reason given')),
    ),
    d.model ? h('p', { class: 'mono' }, `Model: ${visible(String(d.model))}`) : null,
    Array.isArray(d.constraints) && d.constraints.length
      ? h('p', null, 'Constraints: ', h('span', { class: 'mono' }, visible(d.constraints.join(', '))))
      : null,
    Array.isArray(d.excluded) && d.excluded.length
      ? h(
          'ul',
          { class: 'gv-excluded' },
          ...d.excluded
            .slice(0, 12)
            .map((x) =>
              h('li', null, h('span', { class: 'mono' }, visible(String(x.model))), ': ', cleanText(String(x.reason))),
            ),
        )
      : null,
  );
}

function cancelTaskButton(kit: Kit): HTMLButtonElement {
  const { ctx, spec } = kit;
  return decisionButton(
    'Cancel task',
    kit,
    async (b) => {
      if (!spec.taskId) return;
      const taskId = spec.taskId;
      b.disabled = true;
      const summary = ctx.store.select('board')?.tasks.find((t) => t.task_id === taskId)?.summary ?? null;
      const done = await cancelTask(
        ctx,
        { task_id: taskId, summary },
        { line: taskLine(ctx.store.select('board'), taskId) },
      );
      b.disabled = false;
      if (done) kit.done('Task canceled');
    },
    'btn btn-danger',
  );
}

// ---- folder_conflict: the person and the goal changed the same file (2026-11-17)

/**
 * A file in the project folder that the person changed themselves and that the goal's finished
 * work changes too. Friday never writes over it, and the agent that works in that folder does not
 * start its task until the person has chosen, per file: **Keep mine**, **Use finished version**
 * (their own version is saved first, and **Restore mine** restores it), or **Show both** to
 * compare before choosing. When every file is decided the question closes by itself.
 */
function folderBody(kit: Kit): Built {
  const { spec, ctx } = kit;
  const taskId = spec.taskId ?? '';
  const list = h('div', { class: 'gv-folder-files' }, h('p', { class: 'muted' }, 'Loading the files…'));
  const row = (f: { path: string; mine: string | null; theirs: string | null }): HTMLElement => {
    const state = h('span', { class: 'gv-folder-state muted', role: 'status' });
    const both = h('div', { class: 'gv-folder-both', hidden: true });
    const act = async (label: string, work: () => Promise<{ remaining: number }>, said: string) => {
      for (const b of buttons) b.disabled = true;
      const r = await ctx.act(label, work);
      if (!r) {
        for (const b of buttons) b.disabled = false;
        return;
      }
      setText(state, said);
      if (r.remaining === 0)
        kit.done('Every file is decided. The agent in your project folder can start its task now.');
    };
    const mine = button(
      'Keep mine',
      () =>
        void act(
          'Couldn’t keep your version',
          () => ctx.api.settleFolderFile(taskId, f.path, 'mine'),
          'Yours is kept.',
        ),
      {
        class: 'btn',
      },
    );
    const theirs = button(
      'Use finished version',
      () =>
        void act(
          'Couldn’t use the finished version',
          () => ctx.api.settleFolderFile(taskId, f.path, 'theirs'),
          'Replaced with the finished version. Yours is saved.',
        ).then(() => {
          back.hidden = false;
        }),
      { class: 'btn' },
    );
    const show = button(
      'Show both',
      () => {
        both.hidden = !both.hidden;
        setText(show, both.hidden ? 'Show both' : 'Hide');
        if (!both.hidden && !both.childElementCount) {
          both.append(
            agentText('Yours', f.mine ?? '(you deleted this file)'),
            agentText('Finished version', f.theirs ?? '(the finished changes don’t include this file)'),
          );
        }
      },
      { class: 'btn btn-ghost' },
    );
    const back = button(
      'Restore mine',
      () => {
        back.disabled = true;
        void ctx
          .act(
            'Couldn’t restore your version',
            () => ctx.api.restoreFolderFile(taskId, f.path),
            'Your version is restored',
          )
          .then((r) => {
            back.disabled = false;
            if (r) {
              back.hidden = true;
              setText(state, 'Yours is restored.');
            }
          });
      },
      { class: 'btn btn-ghost', hidden: true },
    );
    const buttons = [mine, theirs];
    return h(
      'div',
      { class: 'gv-folder-file' },
      h('div', { class: 'gv-folder-path mono' }, truncate(cleanText(f.path), 200)),
      h('div', { class: 'gv-actions' }, mine, theirs, show, back),
      state,
      both,
    );
  };

  if (taskId) {
    void ctx.api.folderConflict(taskId).then(
      (r) => {
        replace(
          list,
          ...(r.files.length
            ? r.files.map(row)
            : [
                h(
                  'p',
                  { class: 'muted' },
                  'No file is in conflict anymore. The agent in your project folder can start its task.',
                ),
              ]),
        );
      },
      () => {
        replace(list, h('p', { class: 'field-error' }, 'Couldn’t load the files. Close this and open it again.'));
      },
    );
  }
  const cancel = cancelTaskButton(kit);
  return {
    body: present([
      h(
        'p',
        { class: 'gv-question-text' },
        'You changed a file in your project folder that this goal’s finished changes also modify. Friday didn’t touch yours, and the agent in your project folder is waiting for you to choose which version it works with.',
      ),
      list,
      h(
        'p',
        { class: 'field-hint' },
        'Using the finished version saves yours first, so you can restore it. After you’ve chosen for every file, prompt the agent in your editor again.',
      ),
      taskId ? h('div', { class: 'gv-actions' }, cancel) : null,
    ]),
    decisions: [cancel],
  };
}

// ---- check_not_run: the project's checks could not be started here (2026-11-17)

/**
 * A task "failed" because a check of the project could not even start on this computer: the
 * program it names is not installed, or the check is misspelt. Nothing of the agent's work was
 * judged. Before, the task went back to its agent, which cannot install a program for the person,
 * until it read "keeps failing verification". The card says what could not start and leads to
 * where checks are changed; once that is put right, **Retry task** has its next
 * result checked.
 */
function checksBody(kit: Kit): Built {
  const { spec, ctx } = kit;
  const taskId = spec.taskId ?? '';
  const rework = decisionButton('Retry task', kit, async (b) => {
    b.disabled = true;
    const r = await ctx.act(
      'Couldn’t retry the task',
      () =>
        ctx.api.taskAction(
          taskId,
          'rework',
          'Sent back by a person. The project check that could not be started is put right: report the work as done again so it is checked; change nothing that was not asked for.',
        ),
      'Retrying the task',
    );
    b.disabled = false;
    if (r) kit.done('Retrying the task');
  });
  const open = button(
    [icon('gear', 14), 'Open Settings > Checks'],
    () => openDrawer(ctx, { kind: 'settings', tab: 'checks' }),
    { class: 'btn btn-primary' },
  );
  const cancel = cancelTaskButton(kit);
  return {
    body: present([
      h(
        'p',
        { class: 'gv-question-text' },
        'This task wasn’t actually checked. One of this project’s checks couldn’t start on this computer. That’s a setup problem, not a problem with the agent’s changes.',
      ),
      spec.why
        ? h('p', { class: 'gv-why' }, h('span', { class: 'gv-k' }, 'What happened: '), decisionText(spec.why))
        : null,
      h(
        'p',
        { class: 'field-hint' },
        'Install the program the check needs, or fix the check in Settings > Checks. Then retry the task. The agent reports it again and Friday runs the checks. Friday won’t retry this automatically, because another attempt would end the same way.',
      ),
      taskId ? h('div', { class: 'gv-actions' }, open, rework, cancel) : null,
    ]),
    decisions: [rework, cancel],
  };
}

// ---- install_broken: every new task folder fails its install (2026-11-18)

/** What the repair goal asks for: the lockfile, and nothing else. */
export function repairRequest(lockfile: string): string {
  return `Repair ${lockfile} so that a clean install (npm ci) works again: bring it in step with package.json by running npm install, and change nothing else. Check with "npm ci --dry-run --ignore-scripts".`;
}

/**
 * The project's lockfile no longer matches its `package.json`, so the install every task folder
 * starts with fails. In the trial only the agents were told, four times in one goal; each then
 * installed by itself. The card says it once, in a person's words, and leads with the way out:
 * **Repair with an agent** starts a goal for exactly that file. "Not now" is remembered for
 * this state of the package list.
 */
function installBody(kit: Kit): Built {
  const { ctx, e } = kit;
  const d = (e.details ?? {}) as { lockfile?: unknown; missing?: unknown };
  const lockfile = typeof d.lockfile === 'string' && d.lockfile.trim() ? d.lockfile : 'package-lock.json';
  const missing = Array.isArray(d.missing) ? d.missing.filter((m): m is string => typeof m === 'string') : [];
  const repair = decisionButton(
    'Repair with an agent',
    kit,
    async (b) => {
      b.disabled = true;
      const plan = ctx.store.select('board')?.brain?.planner_available ?? false;
      const goal = await ctx.act('Couldn’t start the repair', () =>
        ctx.api.createGoal({
          request: repairRequest(lockfile),
          constraints: [],
          outcomes: [],
          priority: 'normal',
          plan,
        }),
      );
      if (!goal) {
        b.disabled = false;
        return;
      }
      // The goal exists whatever follows: the question is closed with what was done.
      await ctx.act('Couldn’t close the question', () =>
        ctx.api.answer(e.escalation_id, `An agent was asked to repair it (goal ${goal.goal_id}).`),
      );
      ctx.refresh();
      if (!plan && goal.goal_id) openModal(ctx, { kind: 'plan-editor', id: goal.goal_id, mode: 'first' });
      kit.done(
        plan
          ? 'Started a goal to repair it. Approve its plan when it’s ready.'
          : 'Created a goal to repair it. Write its one task in the plan editor.',
      );
    },
    'btn btn-primary',
  );
  const skip = decisionButton('Not now', kit, async (b) => {
    b.disabled = true;
    const r = await ctx.act('Couldn’t close the question', () => ctx.api.answer(e.escalation_id, 'Not now.'));
    b.disabled = false;
    if (r) kit.done('Left as is. Friday asks again only when the package list changes.');
  });
  return {
    body: present([
      h(
        'p',
        { class: 'gv-question-text' },
        `Every task starts by installing this project’s packages in its own worktree, and that install now fails. ${truncate(cleanText(lockfile), 120)} doesn’t match package.json.`,
      ),
      missing.length
        ? h(
            'p',
            { class: 'gv-why' },
            h('span', { class: 'gv-k' }, 'npm output: '),
            decisionText(truncate(missing.join('; '), 500)),
          )
        : null,
      h(
        'p',
        { class: 'field-hint' },
        'Each agent then installs on its own, in its own way, which adds minutes to every task or fails. An agent can repair the file in one small goal. Nothing else is changed.',
      ),
      h('div', { class: 'gv-actions' }, repair, skip),
    ]),
    decisions: [repair, skip],
  };
}

// ---- setup_failed: the checks failed where the install failed (2026-11-17)

/** The install's command and the end of what it printed, from a question's evidence lines. */
export function installEvidence(evidence: string[]): { command: string | null; output: string | null } {
  const of = (prefix: string): string | null => {
    const line = evidence.find((x) => x.startsWith(prefix));
    return line ? line.slice(prefix.length).trim() || null : null;
  };
  return { command: of('install:'), output: of('install output:') };
}

/**
 * A task failed its checks in a folder whose dependencies were never installed. That read "A task
 * keeps failing verification" after the agent had been sent back to fail the same way; the planner
 * now stops at the first such failure and asks. The card says so in a person's words and leads with
 * the way out: **Install again** (after fixing what kept it from installing: the network, a
 * registry, a lockfile), then **Retry task**, whose next result is checked in the
 * installed folder. A failed task cannot be checked again as it stands, so there is no such button.
 */
function setupBody(kit: Kit): Built {
  const { spec, ctx } = kit;
  const taskId = spec.taskId ?? '';
  const board = ctx.store.select('board');
  const root = board?.runs[taskId]?.execution_root ?? null;
  const first = installEvidence(spec.evidence);
  const result = h('div', { class: 'gv-setup-result', role: 'status' });
  let installed = false;

  const rework = decisionButton('Retry task', kit, async (b) => {
    b.disabled = true;
    const reason = installed
      ? 'The dependencies are installed in the task folder now. The earlier check most likely failed for want of them: run the checks, fix what still fails, and finish.'
      : 'Sent back by a person. The dependencies of the task folder were not installed, so a check may fail for that reason.';
    const r = await ctx.act(
      'Couldn’t retry the task',
      () => ctx.api.taskAction(taskId, 'rework', reason),
      'Retrying the task',
    );
    b.disabled = false;
    if (r) kit.done('Retrying the task');
  });

  const install = decisionButton(
    'Install again',
    kit,
    async (b) => {
      b.disabled = true;
      setText(kit.status, 'Installing… (this can take a few minutes)');
      const r = await ctx.act('Couldn’t install the dependencies', () => ctx.api.setupWorktree(taskId));
      b.disabled = false;
      setText(kit.status, '');
      if (r === undefined) return;
      const s = r.setup;
      if (s?.status === 'passed') {
        installed = true;
        install.classList.remove('btn-primary');
        rework.classList.add('btn-primary');
        replace(
          result,
          h(
            'p',
            { class: 'gv-setup-ok' },
            'Installed. Retry the task. The agent’s next result is checked in the installed worktree.',
          ),
        );
        return;
      }
      installed = false;
      replace(
        result,
        h(
          'p',
          { class: 'field-error' },
          s
            ? `The install didn’t finish (${truncate(cleanText(s.reason), 300)}).`
            : 'Nothing was installed. This project doesn’t define an install step for worktrees.',
        ),
        s?.output_tail ? agentText('Install output', s.output_tail.slice(-1500)) : null,
      );
    },
    'btn btn-primary',
  );

  const open = root
    ? button([icon('expand', 14), 'Open in VS Code'], () => ctx.platform.openInEditor(root), {
        class: 'btn btn-ghost',
      })
    : null;
  const cancel = cancelTaskButton(kit);

  return {
    body: present([
      h(
        'p',
        { class: 'gv-question-text' },
        'This task failed its checks, and the dependencies in its worktree weren’t installed. That’s most likely a setup problem, not a problem with the agent’s changes.',
      ),
      spec.why ? h('p', { class: 'gv-why' }, h('span', { class: 'gv-k' }, 'Install: '), decisionText(spec.why)) : null,
      h(
        'p',
        { class: 'field-hint' },
        'Fix what kept it from installing (the network, a registry, a lockfile), then install again. Friday won’t retry this automatically, because another attempt would fail the same way.',
      ),
      taskId ? h('div', { class: 'gv-actions' }, install, rework, open, cancel) : null,
      result,
      h(
        'details',
        { class: 'gv-details' },
        h('summary', null, 'Details'),
        h('p', { class: 'muted' }, decisionText(spec.question)),
        first.command ? agentText('Install command', first.command) : null,
        first.output ? agentText('Install output', first.output) : null,
        root ? agentText('Worktree', root) : null,
      ),
      cliHints(spec),
    ]),
    decisions: taskId ? [install, rework, cancel] : [],
  };
}

// ---- integration_conflict, integration_failed

function integrationBody(kit: Kit): Built {
  const { spec, ctx } = kit;
  const board = ctx.store.select('board');
  const taskId = spec.taskId;
  const integration = taskId ? (board?.integrations[taskId] ?? null) : null;
  const run = taskId ? (board?.runs[taskId] ?? null) : null;
  const d = (kit.e.details ?? {}) as Record<string, unknown>;
  const conflicts = integration?.conflicts?.length
    ? integration.conflicts
    : Array.isArray(d.conflicts)
      ? (d.conflicts as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
  const goalId = spec.goalId ?? integration?.goal_id ?? null;
  const root = run?.execution_root ?? null;

  // The work was made in a copy of its own (it has a branch): its agent can finish the merge there.
  // That is the first choice; the rest is for a person who repaired it by hand.
  const ownCopy = Boolean(taskId && run?.branch_ref);
  const back = decisionButton(
    'Let the agent fix it',
    kit,
    async (b) => {
      if (!taskId) return;
      b.disabled = true;
      const r = await ctx.act(
        'Couldn’t send the task back to its agent',
        () => ctx.api.sendBackToAgent(taskId),
        'Changes requested',
      );
      b.disabled = false;
      if (r) kit.done('Changes requested');
    },
    'btn btn-primary',
  );
  const again = decisionButton(
    'Retry merge',
    kit,
    (b) => integrate(kit, b, false),
    ownCopy ? 'btn' : 'btn btn-primary',
  );
  const repair = decisionButton('Merge my repair', kit, (b) => integrate(kit, b, true));
  const cancelGoal = decisionButton(
    'Cancel goal',
    kit,
    async (b) => {
      if (!goalId) return;
      const ok = await ctx.confirm({
        title: 'Cancel this goal?',
        body: [
          'Every open task of the goal is canceled. The goal branch and its commits are kept.',
          'Nothing is merged into your branches.',
        ],
        confirmLabel: 'Cancel goal',
        cancelLabel: 'Keep goal',
        danger: true,
      });
      if (!ok) return;
      b.disabled = true;
      const r = await ctx.act('Couldn’t cancel the goal', () => ctx.api.cancelGoal(goalId), 'Goal canceled');
      b.disabled = false;
      if (r) kit.done('Goal canceled');
    },
    'btn btn-danger',
  );
  const openWorktree = root
    ? button([icon('expand', 14), 'Open in VS Code'], () => ctx.platform.openInEditor(root), { class: 'btn btn-ghost' })
    : null;

  const fileRow = (f: string) =>
    h(
      'li',
      { class: 'gv-file' },
      h('span', { class: 'gv-file-path mono' }, visible(f)),
      root
        ? button(icon('expand', 12), () => ctx.platform.openInEditor(`${root.replace(/[\\/]+$/, '')}/${f}`), {
            class: 'btn btn-ghost btn-icon',
            ariaLabel: `Open ${visible(f)} in VS Code`,
          })
        : null,
    );

  return {
    body: present([
      ...context(spec),
      conflicts.length
        ? h(
            'div',
            { class: 'gv-field' },
            h('div', { class: 'gv-field-label' }, `Conflicting files (${conflicts.length})`),
            h('ul', { class: 'gv-file-list' }, ...conflicts.slice(0, 50).map(fileRow)),
          )
        : integration?.summary
          ? agentText('What failed', integration.summary)
          : null,
      // Branches and the folder are for whoever looks for them (2026-11-23): folded, as on the
      // install question, so the card reads as what happened and what to do.
      h(
        'details',
        { class: 'gv-details' },
        h('summary', null, 'Details'),
        h(
          'dl',
          { class: 'gv-meta' },
          h(
            'div',
            { class: 'gv-meta-row' },
            h('dt', null, 'Task branch'),
            h('dd', { class: 'mono' }, visible(run?.branch_ref ?? '—')),
          ),
          h(
            'div',
            { class: 'gv-meta-row' },
            h('dt', null, 'Goal branch'),
            h('dd', { class: 'mono' }, visible(integration?.branch ?? (goalId ? `friday/goal-${goalId}` : '—'))),
          ),
          h(
            'div',
            { class: 'gv-meta-row' },
            h('dt', null, 'Worktree'),
            h('dd', { class: 'mono' }, visible(root ?? '—')),
          ),
        ),
      ),
      h(
        'p',
        { class: 'field-hint' },
        ownCopy
          ? 'Friday already sent this back to its agent, and it still conflicts. The agent can try once more. It gets the other tasks’ changes in its own worktree, with both versions marked where they conflict. Nothing is merged into your own branches.'
          : 'These changes were made in your project folder, so no agent has a worktree of its own to merge them in. Repair it there, or cancel the goal. Nothing is merged into your own branches.',
      ),
      h(
        'div',
        { class: 'gv-actions' },
        ownCopy ? back : null,
        taskId ? again : null,
        taskId ? repair : null,
        openWorktree,
        goalId ? cancelGoal : null,
      ),
      cliHints(spec),
    ]),
    decisions: ownCopy ? [back, again, repair, cancelGoal] : [again, repair, cancelGoal],
  };
}

async function integrate(kit: Kit, b: HTMLButtonElement, repaired: boolean): Promise<void> {
  const { ctx, spec } = kit;
  if (!spec.taskId) return;
  const taskId = spec.taskId;
  b.disabled = true;
  setText(
    kit.status,
    repaired ? 'Merging your repair… (checks may take a while)' : 'Merging… (checks may take a while)',
  );
  const r = await ctx.act(repaired ? 'Couldn’t merge the repair' : 'Couldn’t merge', () =>
    ctx.api.integrate(taskId, repaired),
  );
  b.disabled = false;
  if (!r) {
    setText(kit.status, '');
    return;
  }
  const s = r.integration?.status;
  if (s === 'integrated' || s === 'not_needed') kit.done(wordsFor(MERGE_WORDS, s));
  else {
    setText(
      kit.status,
      `${wordsFor(MERGE_WORDS, s ?? 'failed')} (${cleanText(r.integration?.summary ?? 'see the task')}).`,
    );
    ctx.refresh();
  }
}

// ---- unanswered_request

function unansweredBody(kit: Kit): Built {
  const { spec } = kit;
  const d = (kit.e.details ?? {}) as Record<string, unknown>;
  const original = spec.evidence[0] ?? null;
  const replyId = nextId('reply');
  const reply = h('textarea', {
    class: 'textarea',
    id: replyId,
    rows: 3,
    maxLength: 4000,
    placeholder: 'Write a reply',
  });
  const send = decisionButton(
    'Send reply',
    kit,
    async (b) => {
      if (!reply.value.trim()) {
        setText(kit.status, 'Write a reply first.');
        return;
      }
      await answer(kit, reply.value.trim(), 'Reply sent to the waiting agent', b);
    },
    'btn btn-primary',
  );
  return {
    body: present([
      h('p', { class: 'gv-question-text' }, cleanText(spec.question)),
      original
        ? h(
            'div',
            { class: 'gv-field' },
            h('div', { class: 'gv-field-label' }, 'Original request'),
            h('blockquote', { class: 'gv-quote' }, cleanText(original)),
          )
        : null,
      h(
        'div',
        { class: 'field' },
        h(
          'label',
          { class: 'field-label', for: replyId },
          replyLabel(typeof d.requested_by === 'string' ? cleanText(d.requested_by) : 'the waiting agent'),
        ),
        reply,
      ),
      h('div', { class: 'gv-actions' }, send),
    ]),
    decisions: [send],
  };
}

// ---- a worker reached its quota and nothing may continue the task by itself (2026-12-05)

/** A worker as its button names it: the tool, the model it would run, the effort, and its price mark. */
function workerLabel(w: QuotaWorker): string {
  const parts = [visible(w.connectionLabel), w.modelLabel ? visible(w.modelLabel) : null];
  parts.push(w.effort ? `${visible(w.effort)} effort` : null, w.metered ? 'Charged per use' : null);
  return parts.filter((x): x is string => !!x).join(' · ');
}

/**
 * The quota question: its two options are its two buttons, and each answers with the option's own
 * id. "Wait" holds the task until the tool is back (the time is said when the question knows it).
 * "Choose another worker" shows the connections that could take the task, each with the model it
 * would run; the one pressed is named in the answer, and Friday moves the same task there. A
 * connection charged per use says so on its button: pressing it is the person's own decision.
 */
function quotaBody(kit: Kit): Built {
  const { spec, ctx } = kit;
  const quota = spec.quota;
  if (!quota) return brainBody(kit);
  const tool = quota.hostLabel ? visible(quota.hostLabel) : quota.host ? hostName(quota.host) : 'the agent that ran it';
  const back = clockWords(quota.resetAt, new Date(ctx.now()));
  const pickBox = h('div', { class: 'gv-run-on', hidden: true, aria: { live: 'polite' } });
  // Every button that answers, those of the list included: the card turns them all off once answered.
  const decisions: HTMLButtonElement[] = [];
  // One answer at a time: a second press while the first is on its way would be a second answer.
  let sending = false;
  const send = async (text: string, sent: string, b: HTMLButtonElement): Promise<void> => {
    if (sending) return;
    sending = true;
    const done = await answer(kit, text, sent, b);
    if (!done) sending = false;
  };

  const wait = decisionButton(quota.waitLabel, kit, (b) =>
    send(
      quota.wait,
      back
        ? `Friday is waiting. The task continues automatically when ${tool} is available again at ${back}.`
        : `Friday is waiting. The task continues automatically when ${tool} is available again.`,
      b,
    ),
  );
  wait.dataset.option = 'wait';
  decisions.push(wait);

  /** Sends the choice; Friday checks it once more and asks again when that worker cannot take it. */
  const choose =
    (connection: string | null, name: string | null) =>
    (b: HTMLButtonElement): Promise<void> =>
      send(
        quotaChoice(quota, connection),
        name
          ? `Friday is moving the task to ${name}, with the changes made so far. It asks again if ${name} can’t run it.`
          : 'Friday is looking for another agent that isn’t charged per use, and asks again if none can run it.',
        b,
      );

  // Without a task there is nothing to move: only the wait is offered.
  const canChoose = spec.actions.includes('choose-worker');
  let chooseButton: HTMLButtonElement;
  if (quota.workers === null) {
    // The question lists no workers at all: the bare choice lets Friday take the first that fits.
    chooseButton = decisionButton(quota.chooseLabel, kit, choose(null, null), 'btn btn-primary');
    if (canChoose) decisions.push(chooseButton);
  } else {
    const workers = quota.workers;
    chooseButton = button(
      quota.chooseLabel,
      () => {
        // Answered already: there is nothing left to choose.
        if (sending) return;
        pickBox.hidden = false;
        if (pickBox.childElementCount) return;
        if (!workers.length) {
          // None could take it when Friday asked. That may have changed since (a sign-in, a tool
          // turned on in setup): "Refresh" lets Friday check now.
          const again = decisionButton('Refresh', kit, choose(null, null));
          kit.arming().register(again);
          decisions.push(again);
          replace(
            pickBox,
            h(
              'p',
              null,
              'No other agent could run this task when Friday checked. Sign in to another agent with your plan, or turn one on in Friday’s setup, then refresh. Or wait.',
            ),
            h('div', { class: 'gv-actions' }, again),
          );
        } else {
          const buttons = workers.slice(0, 8).map((w) => {
            const b = decisionButton(
              workerLabel(w),
              kit,
              choose(w.connection, visible(w.connectionLabel)),
              'btn btn-primary',
            );
            b.dataset.connection = w.connection;
            if (w.metered) b.dataset.metered = 'true';
            return b;
          });
          for (const b of buttons) kit.arming().register(b);
          decisions.push(...buttons);
          replace(
            pickBox,
            h('p', { class: 'field-label' }, 'Continue it on'),
            h('div', { class: 'gv-actions' }, ...buttons),
            workers.some((w) => w.metered)
              ? h('p', { class: 'field-hint' }, 'An agent marked "Charged per use" costs money for what it does.')
              : null,
          );
        }
        kit.arming().check();
      },
      { class: 'btn btn-primary' },
    );
  }
  chooseButton.dataset.option = 'choose';

  // Friday's sentence already carries its reason: it is not said a second time as "Why".
  const said = spec.why && spec.question.includes(spec.why) ? { ...spec, why: null } : spec;
  return {
    body: present([
      ...context(said),
      h('div', { class: 'gv-actions' }, canChoose ? chooseButton : null, wait),
      h(
        'p',
        { class: 'field-hint gv-quota-reset', dataset: { known: back ? 'true' : 'false' } },
        back
          ? `If you wait, the task continues automatically when ${tool} is available again at ${back}. The changes so far are kept either way.`
          : `If you wait, the task continues automatically when ${tool} is available again. The changes so far are kept either way.`,
      ),
      pickBox,
    ]),
    decisions,
  };
}

// ---- planning itself failed (2026-11-17)

/**
 * The planner could not plan a goal: what happened in a person's words, then the buttons that fit.
 * "Retry" (with an optional note) while a planner is ready, which answers the question so the
 * daemon plans from the answer; "Write plan…" always; "Open Settings > Planning" where the cause
 * is fixed there. The daemon's own sentence, with its ids, is under "Details".
 */
function plannerFailureBody(kit: Kit, goalId: string): Built {
  const { spec, ctx } = kit;
  const board = ctx.store.select('board');
  const goal = board?.goals.find((g) => g.goal_id === goalId) ?? null;
  const revising = !!board?.plans[goalId]?.active;
  const ready = board?.brain?.planner_available === true;
  const trouble = plannerTrouble(spec.kind, spec.why);
  const decisions: HTMLButtonElement[] = [];
  const row = h('div', { class: 'gv-actions' });
  const body: (HTMLElement | null)[] = [
    h(
      'p',
      { class: 'gv-question-text' },
      revising ? 'Friday couldn’t revise this goal’s plan.' : 'Friday couldn’t plan this goal.',
    ),
    goal ? h('p', { class: 'gv-from' }, 'Goal: ', truncate(cleanText(goal.request), 300)) : null,
    h('p', { class: 'gv-why' }, plannerTroubleWords(trouble, spec.why)),
  ];
  if (ready) {
    const noteId = nextId('plan-again-note');
    const note = h('textarea', {
      class: 'textarea',
      id: noteId,
      rows: 2,
      maxLength: 2000,
      placeholder: 'For example, keep it to two tasks',
    });
    const again = decisionButton(
      'Retry',
      kit,
      async (b) => {
        b.disabled = true;
        setText(kit.status, 'Planning again… (a model call can take a minute)');
        // Answering settles the question, and the daemon plans from the answer (ADR-0015).
        const r = await ctx.act('Couldn’t retry planning', () =>
          ctx.api.answer(kit.e.escalation_id, note.value.trim() || 'Try again.'),
        );
        b.disabled = false;
        if (r) kit.done('Planning again. The plan appears on the Canvas for you to review.');
        else setText(kit.status, '');
      },
      'btn btn-primary',
    );
    body.push(
      h(
        'div',
        { class: 'field' },
        h('label', { class: 'field-label', for: noteId }, 'Anything the planning model should know (optional)'),
        note,
      ),
    );
    row.append(again);
    decisions.push(again);
  }
  row.append(
    button(
      revising ? 'Edit plan…' : 'Write plan…',
      () => openModal(ctx, { kind: 'plan-editor', id: goalId, mode: revising ? 'revision' : 'first' }),
      { class: ready ? 'btn' : 'btn btn-primary' },
    ),
  );
  if (!ready || fixedInSettings(trouble)) {
    row.append(
      button('Open Settings > Planning', () => openDrawer(ctx, { kind: 'settings', tab: 'planner' }), {
        class: 'btn btn-ghost',
      }),
    );
  }
  body.push(
    row,
    h(
      'details',
      { class: 'gv-details' },
      h('summary', null, 'Details'),
      h('p', { class: 'muted' }, decisionText(spec.question)),
      spec.why ? h('p', { class: 'muted' }, decisionText(spec.why)) : null,
    ),
  );
  return { body: present(body), decisions };
}

// ---- the Master Brain's other kinds

function brainBody(kit: Kit): Built {
  const { spec, ctx } = kit;
  // Planning itself failed for a goal: its own card. With a task in it (a failed check nobody could
  // re-plan), the buttons below (rework, cancel) are what applies.
  // A request started directly (Ask, Do) has no plan and is never planned by itself: its card
  // offers what applies to its one task.
  if (spec.kind && PLANNER_FAILURES.includes(spec.kind) && spec.goalId && !spec.taskId && !spec.directGoal) {
    return plannerFailureBody(kit, spec.goalId);
  }
  const body: (HTMLElement | null)[] = [...context(spec)];
  const decisions: HTMLButtonElement[] = [];
  const row = h('div', { class: 'gv-actions' });

  if (spec.actions.includes('revise-note') && spec.goalId) {
    const noteId = nextId('revise-note');
    const note = h('textarea', {
      class: 'textarea',
      id: noteId,
      rows: 3,
      maxLength: 2000,
      placeholder: 'What the next version of the plan should do differently',
    });
    const revise = decisionButton(
      'Revise plan',
      kit,
      async (b) => {
        b.disabled = true;
        setText(kit.status, 'Requesting a new version of the plan… (a model call can take a minute)');
        // Answering settles the question, and the daemon revises the goal's plan from the answer
        // (ADR-0015); a separate replan would leave the question open.
        const text = note.value.trim() || 'Revise the plan.';
        const r = await ctx.act('Couldn’t revise the plan', () => ctx.api.answer(kit.e.escalation_id, text));
        b.disabled = false;
        if (r) kit.done('A new version of the plan was requested. It appears on the Canvas for you to review.');
        else setText(kit.status, '');
      },
      'btn btn-primary',
    );
    body.push(
      h('div', { class: 'field' }, h('label', { class: 'field-label', for: noteId }, 'Note for the new version'), note),
    );
    row.append(revise);
    decisions.push(revise);
  }
  if (spec.actions.includes('write-revision') && spec.goalId) {
    const goalId = spec.goalId;
    row.append(
      button('Edit plan…', () => openModal(ctx, { kind: 'plan-editor', id: goalId, mode: 'revision' }), {
        class: 'btn btn-primary',
      }),
    );
    const reason = ctx.store.select('board')?.brain?.reason;
    body.push(
      h(
        'p',
        { class: 'field-hint' },
        `Planning isn’t available${reason ? ` (${cleanText(reason)})` : ''}. Edit the plan yourself.`,
      ),
    );
  }
  if (spec.actions.includes('rework-task') && spec.taskId) {
    const taskId = spec.taskId;
    const rework = decisionButton('Request changes', kit, async (b) => {
      b.disabled = true;
      const r = await ctx.act(
        'Couldn’t request changes',
        () => ctx.api.taskAction(taskId, 'rework'),
        'Changes requested',
      );
      b.disabled = false;
      if (r) kit.done('Changes requested');
    });
    row.append(rework);
    decisions.push(rework);
  }
  if (spec.actions.includes('cancel-task') && spec.taskId) {
    const cancel = cancelTaskButton(kit);
    row.append(cancel);
    decisions.push(cancel);
  }
  if (spec.actions.includes('planner-settings')) {
    row.append(
      button('Open Settings > Planning', () => openDrawer(ctx, { kind: 'settings', tab: 'planner' }), {
        class: 'btn btn-ghost',
      }),
    );
  }
  if (spec.actions.includes('reply')) {
    const replyId = nextId('brain-reply');
    const reply = h('textarea', {
      class: 'textarea',
      id: replyId,
      rows: 3,
      maxLength: 4000,
      placeholder: 'Write an answer',
    });
    const send = decisionButton(
      'Send answer',
      kit,
      async (b) => {
        if (!reply.value.trim()) {
          setText(kit.status, 'Write an answer first.');
          return;
        }
        await answer(kit, reply.value.trim(), 'Answer recorded', b);
      },
      'btn btn-primary',
    );
    body.push(
      h(
        'div',
        { class: 'field' },
        h('label', { class: 'field-label', for: replyId }, replyLabel('the planning model')),
        reply,
      ),
    );
    row.append(send);
    decisions.push(send);
  }
  body.push(row, cliHints(spec));
  return { body: present(body), decisions };
}
