/**
 * The Chat's reply box (2026-12-05). One box for every conversation: the text, how it is taken up
 * (Ask, Do, Plan) and Send inside it, who answers behind one optional control, and the project
 * with its branch just below.
 *
 * - **Ask** is selected for a new conversation, and when another conversation is opened: typing in
 *   the chat never changes the project by itself. A sent **Do** stays selected in the conversation
 *   it went into (2026-12-10), so a follow-up ("also the footer") is a change too and not a
 *   question; Do shows as selected the whole time. Plan is chosen each time, and Ask follows it.
 * - **Auto**: Friday picks who answers unless the person names an agent, a model or an effort for
 *   the next message; after the send it is Friday's pick again. The agents offered are the ones
 *   connected now, and the tools Friday can start by itself on this computer (the pick then names
 *   the tool, and Friday starts an agent of it when none is free).
 *   A plan takes no such choice (its tasks go to who suits each one, and Friday refuses a pick
 *   sent with one), so the control rests while Plan is selected.
 * - `Enter` sends, `Shift+Enter` makes a line. A message has 1 to 4000 characters.
 * - What is typed and not sent is kept per conversation and per project (`ChatMemoryStore`), so it
 *   is still there after another view, another conversation or a restart of the app.
 * - **Plan** needs someone who writes plans. Without one the box says why, and offers the plan
 *   editor (the person writes the plan) and the place where a planner is chosen. Where the planner
 *   this person chose only waits to be allowed, "Turn on planning" takes those steps from here
 *   (2026-12-10, `panels/planner-turn-on.ts`).
 * - A send that fails keeps the text and says what went wrong beside the box.
 */
import type { AgentHost } from '@friday/protocol';
import type { TurnSend } from '../api/client.js';
import { LINE_MODES, type LineMode } from '../dock/quick-prompt.js';
import { agentLabel } from '../model/agent-names.js';
import { agentChoices } from '../model/board.js';
import { hostName } from '../model/host-blocks.js';
import { MODEL_HOSTS, type ModelInfo, modelLabel, usableModels } from '../model/models.js';
import { visible } from '../model/text.js';
import { field, type Option, plannerState, select, uid } from '../panels/common.js';
import { gitStartNote } from '../panels/git-start.js';
import { GOAL_LIMITS } from '../panels/new-goal.js';
import { planningTurnOn, turnOnLabel, turnOnPlanning, turnOnWords } from '../panels/planner-turn-on.js';
import { errorDetail, isCancelled } from '../shell/act.js';
import { type AppContext, type Component, openDrawer, openModal } from '../shell/context.js';
import { button, h, replace, setText } from '../ui/dom.js';
import { truncate } from '../ui/format.js';
import { icon } from '../ui/svg.js';
import { type ChatMemoryStore, TURN_TEXT_MAX } from './state.js';
import { asSentence } from './words.js';

export type Pick = NonNullable<TurnSend['pick']>;

const NO_PICK: Pick = { agent: null, model: null, effort: null };

const PLACEHOLDER: Record<LineMode, string> = {
  ask: 'Ask a question…',
  do: 'Describe a change…',
  plan: 'Describe a goal to plan…',
};

const EFFORTS: readonly Option<string>[] = [
  { value: '', label: 'Auto' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

/** The plan editor's goal needs a request of at least this many characters, as the New goal dialog does. */
const GOAL_REQUEST_MIN = GOAL_LIMITS.requestMin;

/** Shown from this many characters on: how much room is left. */
const COUNT_FROM = TURN_TEXT_MAX - 400;

export interface ComposerOptions {
  memory: ChatMemoryStore;
  /**
   * Sends the message; rejects with the daemon's error when it was not taken. Resolves with the
   * conversation the message went into, where that is known.
   */
  send: (body: TurnSend) => Promise<string | null | undefined>;
  /** A goal was made for the plan editor ("Write plan"): the Chat opens its conversation. */
  onGoal?: (goalId: string) => void;
}

export interface ChatComposer extends Component {
  /** The conversation the box writes into (null: a new one): its draft is shown, and Ask is selected. */
  setConversation(id: string | null): void;
  setMode(mode: LineMode): void;
  readonly mode: LineMode;
  /** Puts a text in the box with its mode, as if typed: nothing is sent. */
  fill(text: string, mode: LineMode): void;
  /** The project's branch, once read; null when there is none to show. */
  setBranch(branch: string | null): void;
  /** Draws what depends on the board: whether a plan can be written, the project's name. */
  render(): void;
  focus(): void;
}

/**
 * The tools Friday can start an agent of by itself on this computer: found, of a version it works
 * with, and signed in without a key that is charged per use (Friday starts none of those unasked).
 */
export function startableHosts(hosts: readonly AgentHost[] | null | undefined): string[] {
  return MODEL_HOSTS.filter((id) => {
    const x = (hosts ?? []).find((host) => host?.host === id);
    return !!x && x.found && x.supported && x.sign_in !== 'none' && x.sign_in !== 'api_key';
  });
}

/** What of the board names an agent. */
type NamesBoard = Parameters<typeof agentLabel>[0];

/**
 * A pick's agent in words: a product by its name, an agent by the name every screen gives it
 * ("Claude Code 2"), and by its key only when the board no longer knows it.
 */
function agentWords(agent: string, board: NamesBoard): string {
  return MODEL_HOSTS.includes(agent) ? hostName(agent) : agentLabel(board, agent, '');
}

function pickWords(pick: Pick, models: readonly ModelInfo[], board: NamesBoard): string {
  const parts: string[] = [];
  if (pick.agent) parts.push(truncate(agentWords(pick.agent, board), 32));
  if (pick.model) {
    const known = models.find((m) => m.id === pick.model);
    parts.push(truncate(visible(known ? modelLabel(known) : pick.model), 48));
  }
  if (pick.effort) parts.push(`${EFFORTS.find((e) => e.value === pick.effort)?.label ?? pick.effort} effort`);
  return parts.length ? parts.join(' · ') : 'Auto';
}

export function chatComposer(ctx: AppContext, opts: ComposerOptions): ChatComposer {
  let conversation: string | null = null;
  let mode: LineMode = 'ask';
  let pick: Pick = { ...NO_PICK };
  let busy = false;
  /** "Turn on planning" is at work: its dialogs are open, or Friday restarts. */
  let turningOn = false;
  let destroyed = false;
  let models: ModelInfo[] = [];
  let modelsAsked = false;
  /** The tools Friday can start here, once read; none until then. */
  let startable: string[] = [];
  let hostsAsked = false;

  const errorId = uid('ch-error');
  const input = h('textarea', {
    class: 'ch-input',
    rows: 2,
    maxLength: TURN_TEXT_MAX,
    placeholder: PLACEHOLDER.ask,
    spellcheck: true,
    aria: { label: 'Message', describedby: errorId },
  });

  const modeButtons = LINE_MODES.map((m) =>
    button(m.label, () => setMode(m.mode), {
      class: 'ch-mode',
      title: m.title,
      dataset: { mode: m.mode },
      aria: { pressed: m.mode === mode },
    }),
  );
  const modes = h('div', { class: 'ch-modes', role: 'group', aria: { label: 'Mode' } }, ...modeButtons);

  const pickPanelId = uid('ch-pick');
  const pickLabel = h('span', { class: 'ch-pick-label' }, 'Auto');
  const pickBtn = button([pickLabel, icon('chevronDown', 12)], () => togglePick(), {
    class: 'ch-pick',
    title: 'Agent for your next message',
    aria: { expanded: 'false', controls: pickPanelId },
  });
  // Built once and filled in place: the page draws again with every event of the project, and a
  // list that is open under the person's hand must not be taken away for it.
  const change = (key: keyof Pick) => (value: string) => {
    pick = { ...pick, [key]: value || null };
    renderPick();
  };
  const pickAgent = select<string>([], '', change('agent'));
  const pickModel = select<string>([], '', change('model'));
  const pickEffort = select<string>([], '', change('effort'));
  const pickReset = button(
    'Reset to Auto',
    () => {
      pick = { ...NO_PICK };
      renderPick();
    },
    { class: 'btn btn-ghost ch-pick-reset' },
  );
  const pickPanel = h(
    'div',
    { class: 'ch-pick-panel', id: pickPanelId, hidden: true },
    h('div', { class: 'ch-pick-title' }, 'Agent for your next message'),
    h(
      'p',
      { class: 'ch-pick-note muted' },
      'Auto uses an agent that’s ready, with the model and effort set for this type of task. Choose one here only if you want a different one. You can choose a connected agent, or an agent Friday starts for you.',
    ),
    h(
      'div',
      { class: 'ch-pick-fields' },
      field('Agent', pickAgent).el,
      field('Model', pickModel).el,
      field('Effort', pickEffort).el,
    ),
    pickReset,
  );
  /** What each list offers now: a list is written again only when that changed. */
  const offered = new Map<HTMLSelectElement, string>();
  function fill(el: HTMLSelectElement, options: readonly Option<string>[], value: string): void {
    const print = JSON.stringify(options);
    if (offered.get(el) !== print) {
      offered.set(el, print);
      replace(
        el,
        options.map((o) => h('option', { value: o.value }, o.label)),
      );
    }
    if (el.value !== value) el.value = value;
  }

  const count = h('span', { class: 'ch-count muted', hidden: true, aria: { live: 'polite' } });
  const sendLabel = h('span', null, 'Send');
  const send = button([sendLabel], () => void submit(), { class: 'btn btn-primary ch-send', disabled: true });

  const planNote = h('div', { class: 'ch-plan-note', hidden: true, role: 'note' });
  // A change asked for in a folder that is no Git repository would only wait (2026-12-10): the
  // note says so with the step that is missing, and Send is held until it is taken.
  const gitNote = gitStartNote(ctx, {
    onChange: () => {
      renderSend();
      renderPlanNote();
    },
  });
  const error = h('div', { class: 'ch-composer-error', id: errorId, role: 'alert', hidden: true });

  const box = h(
    'div',
    { class: 'ch-box' },
    input,
    h('div', { class: 'ch-bar' }, modes, pickBtn, h('span', { class: 'spacer' }), count, send),
    pickPanel,
  );
  const projectName = h('span', { class: 'ch-context-name' });
  const branchName = h('span', { class: 'ch-context-name' });
  const branchChip = h('span', { class: 'ch-context-chip', hidden: true, title: 'Branch of the project folder' }, [
    icon('branch', 12),
    branchName,
  ]);
  const context = h(
    'div',
    { class: 'ch-context' },
    h('span', { class: 'ch-context-chip', title: 'This project' }, [icon('desktop', 12), projectName]),
    branchChip,
  );
  const el = h('div', { class: 'ch-composer' }, box, gitNote.el, planNote, error, context);

  const text = (): string => input.value.trim();
  const length = (): number => Array.from(text()).length;
  const planner = () => plannerState(ctx.store.select('board')?.brain);
  /** Plan is chosen and nobody can write the plan: the message is not sent as it is. */
  const planBlocked = (): boolean => mode === 'plan' && !planner().ready;

  function showError(message: string | null): void {
    error.hidden = !message;
    setText(error, message ?? '');
  }

  function renderSend(): void {
    const n = length();
    send.disabled = busy || n < 1 || n > TURN_TEXT_MAX || planBlocked() || gitNote.blocks();
    setText(sendLabel, busy ? 'Sending…' : 'Send');
    send.title = gitNote.blocks()
      ? 'This folder needs a Git repository first.'
      : planBlocked()
        ? 'Planning is off.'
        : 'Send (Enter)';
    const raw = Array.from(input.value).length;
    count.hidden = raw < COUNT_FROM;
    setText(count, `${raw} of ${TURN_TEXT_MAX}`);
  }

  /** What the note shows now: it is drawn again only when that changed, so a button is not taken from under a press. */
  let planShown = '';

  function renderPlanNote(): void {
    // One thing at a time: a folder without Git is said first, planning after it.
    const blocked = planBlocked() && !gitNote.blocks();
    planNote.hidden = !blocked;
    if (!blocked) {
      planShown = '';
      replace(planNote);
      return;
    }
    // The steps the planner this person chose still needs, taken from here (the desktop app only:
    // a browser cannot allow a computer to spend).
    const missing = ctx.platform.desktop ? planningTurnOn(ctx.store.select('board')) : null;
    const why = missing ? 'Planning is off.' : planner().text;
    const how = missing ? turnOnWords(missing) : null;
    const onLabel = missing ? (turningOn ? 'Turning on…' : turnOnLabel(missing)) : null;
    const noHand = busy || turningOn || length() < GOAL_REQUEST_MIN;
    const shown = JSON.stringify([why, how, onLabel, noHand, busy, turningOn]);
    if (shown === planShown) return;
    planShown = shown;
    const byHand = button('Write plan', () => void planByHand(), { class: 'btn ch-plan-hand', disabled: noHand });
    const choose = button('Choose planning provider', () => openDrawer(ctx, { kind: 'settings', tab: 'planner' }), {
      class: 'btn btn-ghost ch-plan-choose',
    });
    replace(
      planNote,
      h('p', { class: 'ch-plan-why' }, why),
      how ? h('p', { class: 'ch-plan-how' }, how) : null,
      h(
        'p',
        { class: 'muted' },
        missing
          ? 'You can also write the plan yourself in the plan editor. Ask and Do work without planning.'
          : 'You can write the plan yourself in the plan editor, or choose a planning provider. Ask and Do work without one.',
      ),
      h(
        'div',
        { class: 'ch-plan-actions' },
        onLabel
          ? button(onLabel, () => void startPlanning(), {
              class: 'btn btn-primary ch-plan-on',
              disabled: busy || turningOn,
            })
          : null,
        byHand,
        choose,
      ),
    );
  }

  /** "Turn on planning": the missing steps, each still confirmed by the person. The text and Plan stay. */
  async function startPlanning(): Promise<void> {
    if (busy || turningOn || destroyed) return;
    turningOn = true;
    renderPlanNote();
    try {
      await turnOnPlanning(ctx);
    } finally {
      turningOn = false;
      if (!destroyed) {
        renderPlanNote();
        renderSend();
      }
    }
  }

  function setMode(next: LineMode): void {
    mode = next;
    for (const b of modeButtons) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    input.placeholder = PLACEHOLDER[mode];
    renderPick();
    gitNote.sync(mode !== 'ask');
    renderPlanNote();
    renderSend();
  }

  // ---- who answers

  /**
   * A plan is split into tasks, and each goes to who suits it: there is nobody to name for it.
   * The choice made for Ask or Do is kept, and stands again when one of them is selected.
   */
  const picks = (): boolean => mode !== 'plan';

  function renderPick(): void {
    const can = picks();
    const named = can && !!(pick.agent || pick.model || pick.effort);
    setText(pickLabel, can ? pickWords(pick, models, ctx.store.select('board')) : 'Auto');
    pickBtn.classList.toggle('ch-pick-set', named);
    pickBtn.disabled = !can;
    pickBtn.title = can
      ? 'Agent for your next message'
      : 'A plan is split into tasks, and Friday assigns an agent to each one';
    if (!can && !pickPanel.hidden) {
      pickPanel.hidden = true;
      pickBtn.setAttribute('aria-expanded', 'false');
    }
    if (pickPanel.hidden) return;
    // The agents at a live session now, then the tools Friday starts itself: a pick of a tool goes
    // to an agent of it, started when none is free.
    const connected = agentChoices(ctx.store.select('board')).filter((a) => a.connected);
    const agents: Option<string>[] = [
      { value: '', label: 'Auto' },
      ...connected.map((a) => ({ value: a.agent_key, label: visible(a.label) })),
      ...startable
        .filter((host) => !connected.some((a) => a.agent_key === host))
        .map((host) => ({ value: host, label: `${hostName(host)} (Friday starts it)` })),
    ];
    // A choice that is no longer offered (its agent left) stays listed, so the box shows what is sent.
    if (pick.agent && !agents.some((a) => a.value === pick.agent)) {
      agents.push({ value: pick.agent, label: agentWords(pick.agent, ctx.store.select('board')) });
    }
    const modelOptions: Option<string>[] = [
      { value: '', label: 'Auto' },
      ...models.map((m) => ({ value: m.id, label: modelLabel(m) })),
    ];
    if (pick.model && !modelOptions.some((m) => m.value === pick.model)) {
      modelOptions.push({ value: pick.model, label: visible(pick.model) });
    }
    fill(pickAgent, agents, pick.agent ?? '');
    fill(pickModel, modelOptions, pick.model ?? '');
    fill(pickEffort, EFFORTS, pick.effort ?? '');
    pickReset.disabled = !named;
  }

  function togglePick(): void {
    pickPanel.hidden = !pickPanel.hidden;
    pickBtn.setAttribute('aria-expanded', String(!pickPanel.hidden));
    if (!pickPanel.hidden && !modelsAsked) {
      modelsAsked = true;
      // The models an agent Friday starts can run; without the list the choice is Friday's.
      void ctx.api
        .models()
        .then((r) => {
          if (destroyed) return;
          models = usableModels(r?.models);
          renderPick();
        })
        .catch(() => {
          modelsAsked = false;
        });
    }
    if (!pickPanel.hidden && !hostsAsked) {
      hostsAsked = true;
      // Which tools are installed and signed in here; without the list only connected agents are offered.
      void ctx.api
        .agentHosts()
        .then((r) => {
          if (destroyed) return;
          startable = startableHosts(r?.hosts);
          renderPick();
        })
        .catch(() => {
          hostsAsked = false;
        });
    }
    renderPick();
  }

  // ---- sending

  async function submit(): Promise<void> {
    if (busy || destroyed) return;
    const message = text();
    const n = length();
    if (n < 1) return;
    if (n > TURN_TEXT_MAX) {
      showError(`A message can have at most ${TURN_TEXT_MAX} characters. This one has ${n}.`);
      return;
    }
    if (gitNote.blocks()) return;
    if (planBlocked()) {
      renderPlanNote();
      return;
    }
    const sentFor = conversation;
    const sentAs = mode;
    const chosen = picks() && (pick.agent || pick.model || pick.effort) ? { ...pick } : null;
    busy = true;
    showError(null);
    renderSend();
    let into: string | null | undefined;
    try {
      into = await opts.send({ text: message, mode, ...(chosen ? { pick: chosen } : {}) });
    } catch (e) {
      busy = false;
      if (destroyed) return;
      // A dialog of the desktop app that was closed with Cancel is not a failure.
      if (!isCancelled(e))
        showError(`Couldn’t send the message. ${asSentence(errorDetail(e))} Your text is still here.`);
      renderSend();
      return;
    }
    busy = false;
    if (destroyed) return;
    // Only what was sent is cleared: text typed while it was on its way stays, in the box and as the draft.
    if (opts.memory.draft(sentFor).trim() === message) opts.memory.setDraft(sentFor, '');
    if (input.value.trim() === message) input.value = '';
    pick = { ...NO_PICK };
    renderPick();
    // A change is followed by changes: Do stays, in the conversation it went into and nowhere else
    // (a first message makes its conversation, which is then the open one). All else is a question again.
    setMode(sentAs === 'do' && conversation !== null && conversation === (into ?? sentFor) ? 'do' : 'ask');
  }

  /** Without a planner: the goal is made, and its plan is written in the editor. */
  async function planByHand(): Promise<void> {
    if (busy || destroyed) return;
    const request = text();
    if (Array.from(request).length < GOAL_REQUEST_MIN) return;
    const sentFor = conversation;
    busy = true;
    renderSend();
    renderPlanNote();
    const goal = await ctx.act(
      'Couldn’t create the goal',
      () => ctx.api.createGoal({ request, constraints: [], outcomes: [], priority: 'normal', plan: false }),
      'Goal created. Write its plan.',
    );
    busy = false;
    if (destroyed) return;
    if (goal?.goal_id) {
      opts.memory.setDraft(sentFor, '');
      if (input.value.trim() === request) input.value = '';
      ctx.refresh();
      openModal(ctx, { kind: 'plan-editor', id: goal.goal_id, mode: 'first' });
      opts.onGoal?.(goal.goal_id);
      setMode('ask');
      return;
    }
    renderSend();
    renderPlanNote();
  }

  function onKey(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.isComposing) return;
    // Shift+Enter makes a line; so does Enter with another modifier, which is nobody's "send".
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    // A held-down Enter repeats: one press sends one message.
    if (event.repeat) return;
    void submit();
  }

  function onInput(): void {
    opts.memory.setDraft(conversation, input.value);
    if (!error.hidden) showError(null);
    renderSend();
    if (!planNote.hidden) renderPlanNote();
  }

  input.addEventListener('keydown', onKey);
  input.addEventListener('input', onInput);
  input.value = opts.memory.draft(conversation);
  renderSend();

  return {
    el,
    get mode() {
      return mode;
    },
    setConversation(id) {
      if (id === conversation) return;
      conversation = id;
      input.value = opts.memory.draft(id);
      pick = { ...NO_PICK };
      renderPick();
      showError(null);
      setMode('ask');
    },
    setMode,
    fill(value, as) {
      if (busy || destroyed) return;
      input.value = value;
      opts.memory.setDraft(conversation, value);
      showError(null);
      setMode(as);
      renderSend();
      input.focus();
      input.setSelectionRange(value.length, value.length);
    },
    setBranch(branch) {
      branchChip.hidden = !branch;
      setText(branchName, branch ? truncate(visible(branch), 60) : '');
    },
    render() {
      const board = ctx.store.select('board');
      setText(projectName, board?.project.name ? truncate(visible(board.project.name), 60) : 'This project');
      gitNote.sync(mode !== 'ask');
      renderPlanNote();
      renderSend();
      if (!pickPanel.hidden) renderPick();
    },
    focus() {
      input.focus();
    },
    destroy() {
      destroyed = true;
      input.removeEventListener('keydown', onKey);
      input.removeEventListener('input', onInput);
      gitNote.destroy();
      el.remove();
    },
  };
}
