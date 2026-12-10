/**
 * "Who writes your plans" (Settings → Planner, 2026-11-23). Until then the page offered Claude
 * only: Claude Code's sign-in, or an Anthropic key. A person with Codex, with a key of another
 * service, or with a model on their own computer could not have Friday plan at all.
 *
 * One row for each way to plan (`brain.planners`), each saying where it stands and offering the
 * next step it still needs. The rules stand as they were:
 *  - whether a project lets planning send its text somewhere is the project's own, shared setting,
 *    asked first and said to be shared;
 *  - a key goes into Windows' own password prompt, never into this page;
 *  - allowing it on this computer is this computer's own act, in the app's own dialog;
 *  - how a person plans, and with which model, is theirs: kept on this computer.
 * Codex and the key services have no price Friday knows, so they are held to requests a day and
 * nothing is said in dollars.
 *
 * Claude Code and the Anthropic key keep the steps they had (`quick-setup.ts`, the key card of
 * `settings-hub.ts`): they are shown under their row.
 */
import type { BrainStatusView, PlannerOptionView } from '@friday/protocol';
import type { AppContext } from '../shell/context.js';
import { button, h, replace } from '../ui/dom.js';
import { icon } from '../ui/svg.js';
import { badge, input, linkButton, note, plain, restartBlocked, select, type Teardown } from './common.js';
import { clampNumber } from './settings.js';

/** The requests a day offered when a person allows a planner that has no price. */
export const DEFAULT_REQUESTS = 50;
/** Plans a day offered for Antigravity: each one is a session of the person's own plan (2026-12-03). */
export const ANTIGRAVITY_REQUESTS = 20;
/** The requests a day a planner starts at. */
export const requestsFor = (id: string) => (id === 'antigravity' ? ANTIGRAVITY_REQUESTS : DEFAULT_REQUESTS);

/** What each way to plan is, in a line under its name. */
const WHAT: Record<string, string> = {
  'claude-code': 'The Claude Code installed on this computer, with its existing sign-in. No API key needed.',
  codex: 'The Codex installed on this computer, with its existing sign-in (your ChatGPT plan or key). No key to store.',
  antigravity:
    'The Antigravity installed on this computer, with its existing sign-in. It reads a copy of your project, then plans. This takes about 1 to 3 minutes and counts toward your Antigravity plan’s usage limit. It plans from your project’s last commit.',
  anthropic: 'Claude, with your own Anthropic API key.',
  openai: 'An OpenAI model, with your own OpenAI API key.',
  gemini: 'A Gemini model, with your own Google Gemini API key.',
  deepseek: 'A DeepSeek model, with your own DeepSeek API key.',
  openrouter: 'Any model OpenRouter offers, with your own OpenRouter key.',
  local:
    'A model that runs on this computer (Ollama, LM Studio). Free, and nothing leaves the computer. Plans are simpler.',
  none: 'Planning is off. You write the plan for each goal in the plan editor.',
};

/** The planner that counts: this person's choice, else the project's; the running one on an older Friday. */
function wanted(brain: BrainStatusView | null): string | null {
  return brain?.choice?.wanted ?? brain?.provider ?? null;
}

export type RowState = 'in_use' | 'restart' | 'not_found' | 'set_up' | 'off';

/** Where a way to plan stands: used now, chosen and waiting for a restart, missing, half set up, or not chosen. */
export function rowState(brain: BrainStatusView | null, o: PlannerOptionView): RowState {
  const chosen = wanted(brain) === o.id;
  if (chosen && brain?.provider === o.id) return brain.planner_available || o.kind === 'none' ? 'in_use' : 'set_up';
  if (chosen) return 'restart';
  if (o.found === false) return 'not_found';
  return 'off';
}

/** What a way to plan still needs before it can be used, in order. */
export function stepsLeft(o: PlannerOptionView): ('project' | 'key' | 'approve' | 'model')[] {
  const left: ('project' | 'key' | 'approve' | 'model')[] = [];
  if (o.remote && !o.allowed) left.push('project');
  if (o.kind === 'key' && o.key === 'missing') left.push('key');
  if (o.remote && !o.approved) left.push('approve');
  if (o.needs_model && !o.model) left.push('model');
  return left;
}

/**
 * The card. `own` holds the steps Claude Code and the Anthropic key already had, shown under their
 * rows. Null on a Friday that does not list its planners (an older one): the page keeps its old cards.
 */
export function plannerChoices(
  ctx: AppContext,
  td: Teardown,
  own: { 'claude-code'?: HTMLElement; anthropic?: HTMLElement },
): HTMLElement | null {
  if (!ctx.store.select('board')?.brain?.planners) return null;
  const native = ctx.platform.desktop ?? null;
  const list = h('div', { class: 'pn-planners', role: 'list' });
  const el = h(
    'div',
    { class: 'pn-quick-setup', dataset: { setup: 'planners' } },
    h('div', { class: 'pn-qs-title' }, 'Planning provider'),
    note(
      'Friday writes a plan for each goal, and you review it before anything starts. Choose what writes it. This choice is yours and is kept on this computer.',
    ),
    list,
  );
  /** The row a person opened; the one in use, or half set up, opens by itself. */
  let open: string | null = null;
  let busy = false;
  /** The models a service listed, by planner; `null` while they are read. */
  const models = new Map<string, string[] | null>();
  const requests = new Map<string, number>();
  const brainNow = () => ctx.store.select('board')?.brain ?? null;

  async function work(fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    render();
    try {
      await fn();
    } finally {
      busy = false;
      if (!td.done) {
        ctx.refresh();
        render();
      }
    }
  }

  async function restart(why: string) {
    if (!native || restartBlocked(ctx)) return;
    await ctx.act(
      'Couldn’t restart Friday',
      () => native.restart(),
      (done) => (done ? why : ''),
    );
  }

  /** 1. The project allows it: the one setting of this the team shares, asked first. */
  const allowForProject = (o: PlannerOptionView) =>
    work(async () => {
      const ok = await ctx.confirm({
        title: `Allow planning with ${o.label} in this project?`,
        body: [
          `To plan, Friday sends the goal and a summary of the project to ${o.kind === 'program' ? `${o.label}’s service, through the ${o.label} installed here` : o.label}.`,
          'Whether a project allows that is the project’s own setting, in .friday/config.yaml, which your team shares. Turning it on changes that file. Each person still allows it on their own computer.',
        ],
        confirmLabel: 'Allow for this project',
      });
      if (!ok) return;
      await ctx.act(
        `Couldn’t allow planning with ${o.label}`,
        () => ctx.api.editSettings({ [`providers.${o.id}.allow_remote`]: true }),
        'Allowed for this project',
      );
    });

  /** 2. The key, into Windows' own password prompt. */
  const storeKey = (o: PlannerOptionView) =>
    work(async () => {
      if (!native) return;
      const done = await ctx.act(`Couldn’t store the ${o.label} key`, () => native.storeKey(o.id));
      if (done) ctx.toast({ kind: 'success', text: `The ${o.label} key is stored on this computer.` });
    });

  /** 3. This computer allows it, in the app's own dialog, with its requests a day. */
  const approve = (o: PlannerOptionView) =>
    work(async () => {
      if (!native) return;
      const calls = requests.get(o.id) ?? Math.min(requestsFor(o.id), o.project_calls ?? requestsFor(o.id));
      const done = await ctx.act(`Couldn’t allow planning with ${o.label}`, () => native.allowSpending(0, o.id, calls));
      if (done) {
        ctx.toast({
          kind: 'success',
          text: `Planning with ${o.label} is allowed on this computer, up to ${calls} requests a day.`,
        });
      }
    });

  /** 4. The model: picked from what the service, or the server on this computer, lists. */
  const loadModels = (o: PlannerOptionView) =>
    work(async () => {
      models.set(o.id, null);
      render();
      // Antigravity's own list (`agy models`, no model call), as the Start dialog reads it.
      const got =
        o.id === 'antigravity'
          ? await ctx.act('Couldn’t load the models', async () => ({
              models: ((await ctx.api.agentHosts(true)).hosts.find((x) => x.host === 'antigravity')?.models ?? []).map(
                (m) => m.id,
              ),
            }))
          : await ctx.act('Couldn’t load the models', () => ctx.api.plannerModels(o.id));
      if (got) models.set(o.id, got.models);
      else models.delete(o.id);
    });

  const chooseModel = (o: PlannerOptionView, model: string | null) =>
    work(async () => {
      await ctx.act(
        'Couldn’t save the planning model',
        () => ctx.api.choosePlannerModel(model, o.id),
        model ? `${o.label} plans with ${plain(model, 80)}.` : `${o.label} plans with its default model.`,
      );
    });

  /** Last: this person plans with it, and Friday restarts when it runs another planner. */
  const use = (o: PlannerOptionView) =>
    work(async () => {
      const chosen = await ctx.act(
        o.kind === 'none' ? 'Couldn’t turn off planning' : `Couldn’t use ${o.label} for planning`,
        () => ctx.api.choosePlanner(o.id),
        o.kind === 'none' ? 'Planning is off. You write the plans yourself.' : undefined,
      );
      if (!chosen) return;
      if (chosen.provider !== o.id) {
        await restart(
          o.kind === 'none' ? 'Restarting Friday with planning off…' : `Restarting Friday to plan with ${o.label}…`,
        );
      }
    });

  const saveAddress = (field: HTMLInputElement) =>
    work(async () => {
      const value = field.value.trim();
      const set = await ctx.act(
        'Couldn’t save the address',
        () => ctx.api.setLocalPlannerAddress(value || null),
        'Address saved. Friday uses it after a restart.',
      );
      if (set) models.delete('local');
    });

  function stateBadge(state: RowState, o: PlannerOptionView): HTMLElement | null {
    switch (state) {
      case 'in_use':
        return badge('In use', 'good');
      case 'restart':
        return badge('Restart needed', 'warn');
      case 'set_up':
        return badge('Not ready', 'warn');
      case 'not_found':
        return badge('Not found', 'muted', `Friday didn’t find ${o.label} on this computer when it started.`);
      default:
        return null;
    }
  }

  /** The model of a planner that names one: its own default first where it has one. */
  function modelPicker(o: PlannerOptionView): HTMLElement {
    const listed = models.get(o.id);
    if (o.kind === 'program' && o.id !== 'antigravity') {
      // Codex lists no models to an outsider: its own default, or a name the person types.
      const field = input({
        value: o.model ?? '',
        placeholder: 'Codex’s default',
        class: 'input pn-planner-model-name',
        aria: { label: `Model for ${o.label}` },
        maxLength: 100,
      });
      return h(
        'div',
        { class: 'pn-planner-step', dataset: { step: 'model' } },
        h('span', { class: 'pn-planner-step-what' }, 'Leave the model empty to use your account’s default.'),
        h(
          'div',
          { class: 'row' },
          field,
          button('Save', () => void chooseModel(o, field.value.trim() || null), { class: 'btn', disabled: busy }),
        ),
      );
    }
    // Antigravity may also keep its own choice; the others need a model named.
    const own = o.id === 'antigravity';
    const options = [
      own
        ? { value: '', label: 'Antigravity’s default' }
        : { value: '', label: o.model ? 'Choose another…' : 'Choose a model…', disabled: true },
      ...[...new Set([...(o.model ? [o.model] : []), ...(listed ?? [])])].map((m) => ({
        value: m,
        label: plain(m, 100),
      })),
    ];
    const picker = select(options, o.model ?? '', (value) => void chooseModel(o, value || null), {
      aria: { label: `Model for ${o.label}` },
      disabled: busy || !listed,
    });
    const needsKey = o.kind === 'key' && o.key === 'missing';
    return h(
      'div',
      { class: 'pn-planner-step', dataset: { step: 'model' } },
      h(
        'span',
        { class: 'pn-planner-step-what' },
        o.model
          ? `Model: ${plain(o.model, 100)}.`
          : own
            ? 'Model: Antigravity’s default, unless you pick one.'
            : 'Choose the planning model.',
      ),
      h(
        'div',
        { class: 'row' },
        listed ? picker : null,
        button(
          listed === null
            ? 'Loading…'
            : listed
              ? 'Refresh list'
              : o.kind === 'local'
                ? 'List local models'
                : `List ${o.label} models`,
          () => void loadModels(o),
          {
            class: 'btn',
            disabled: busy || listed === null || needsKey,
            ...(needsKey ? { title: 'Store the key first. The list is loaded with it.' } : {}),
          },
        ),
      ),
      listed && listed.length === 0
        ? note(
            o.kind === 'local'
              ? 'The server lists no models yet. Download one in Ollama or LM Studio, then refresh the list.'
              : 'The service listed no models for this key.',
          )
        : null,
    );
  }

  /** The address of the model server on this computer (LM Studio listens elsewhere than Ollama). */
  function addressRow(o: PlannerOptionView): HTMLElement {
    const field = input({
      value: o.endpoint ?? '',
      placeholder: 'http://127.0.0.1:11434/v1',
      class: 'input pn-planner-address',
      aria: { label: 'Address of the model server on this computer' },
      maxLength: 200,
    });
    return h(
      'div',
      { class: 'pn-planner-step', dataset: { step: 'address' } },
      h(
        'span',
        { class: 'pn-planner-step-what' },
        'Where the model server listens. Ollama: http://127.0.0.1:11434/v1. LM Studio: http://127.0.0.1:1234/v1. Only an address on this computer is accepted.',
      ),
      h(
        'div',
        { class: 'row' },
        field,
        button('Save', () => void saveAddress(field), { class: 'btn', disabled: busy }),
      ),
    );
  }

  /** The steps of a way to plan that this card itself takes a person through. */
  function steps(o: PlannerOptionView, state: RowState): HTMLElement[] {
    const left = stepsLeft(o);
    const out: HTMLElement[] = [];
    const step = (name: string, what: string, action: HTMLElement | null) =>
      h(
        'div',
        { class: 'pn-planner-step', dataset: { step: name } },
        h('span', { class: 'pn-planner-step-what' }, what),
        action,
      );
    if (o.found === false) {
      out.push(
        step(
          'found',
          `Friday didn’t find ${o.label} on this computer when it started. Install ${o.label} and sign in. If you just did, restart Friday so it checks again.`,
          native
            ? button([icon('rework', 14), 'Restart Friday'], () => void work(() => restart('Restarting Friday…')), {
                class: 'btn',
                disabled: busy,
              })
            : null,
        ),
      );
      return out;
    }
    if (left.includes('project')) {
      out.push(
        step(
          'project',
          'This project doesn’t allow it yet.',
          button('Allow for this project…', () => void allowForProject(o), { class: 'btn', disabled: busy }),
        ),
      );
    }
    if (left.includes('key')) {
      out.push(
        step(
          'key',
          native
            ? 'Your key isn’t stored yet. You enter it in a Windows password prompt, never on this page.'
            : 'Your key isn’t stored yet. Open the Friday desktop app to store it. A key is never typed into a browser page.',
          native
            ? button([icon('shield', 14), 'Store key…'], () => void storeKey(o), { class: 'btn', disabled: busy })
            : null,
        ),
      );
    }
    if (left.includes('approve')) {
      const field = input({
        type: 'number',
        min: '1',
        max: '10000',
        step: '1',
        value: String(requests.get(o.id) ?? Math.min(requestsFor(o.id), o.project_calls ?? requestsFor(o.id))),
        class: 'input pn-qs-budget',
        aria: { label: `Requests a day for ${o.label}` },
      });
      field.addEventListener('input', () => {
        const v = clampNumber(field.value, 1, 10_000);
        if (v !== null) requests.set(o.id, Math.round(v));
      });
      out.push(
        step(
          'approve',
          native
            ? 'It isn’t allowed on this computer yet. Friday has no price for it, so its limit is a number of requests a day (a plan is usually one or two).'
            : 'It isn’t allowed on this computer yet. Open the Friday desktop app to allow it. This step is done on each computer.',
          native
            ? h(
                'div',
                { class: 'row' },
                h('label', { class: 'pn-qs-row' }, h('span', null, 'Requests a day'), field),
                button([icon('check', 14), 'Allow on this computer…'], () => void approve(o), {
                  class: 'btn',
                  disabled: busy,
                }),
              )
            : null,
        ),
      );
    }
    if (o.kind === 'local') out.push(addressRow(o));
    if (o.needs_model || o.id === 'codex' || o.id === 'antigravity') out.push(modelPicker(o));
    // The last step, once nothing else is left: this person plans with it.
    const ready = left.length === 0;
    if (state === 'restart') {
      out.push(
        step(
          'restart',
          'Friday uses it after a restart.',
          native
            ? button(
                [icon('rework', 14), 'Restart Friday'],
                () => void work(() => restart(`Restarting Friday to plan with ${o.label}…`)),
                { class: 'btn btn-primary', disabled: busy },
              )
            : null,
        ),
      );
    } else if (state !== 'in_use') {
      out.push(
        h(
          'div',
          { class: 'pn-actions pn-actions-start' },
          button([icon('check', 14), `Plan with ${o.label}`], () => void use(o), {
            class: 'btn btn-primary',
            disabled: busy || !ready,
            dataset: { action: 'use' },
            ...(ready ? {} : { title: 'Complete the steps above first' }),
          }),
        ),
      );
    }
    return out;
  }

  function row(brain: BrainStatusView, o: PlannerOptionView): HTMLElement {
    const state = rowState(brain, o);
    const isOpen = open === null ? state === 'in_use' || state === 'restart' || state === 'set_up' : open === o.id;
    const head = button(
      [
        h('span', { class: 'pn-planner-name' }, o.label),
        h('span', { class: 'pn-planner-what muted' }, WHAT[o.id] ?? ''),
        stateBadge(state, o),
      ],
      () => {
        open = isOpen ? '' : o.id;
        render();
      },
      { class: 'btn pn-planner-head', aria: { expanded: isOpen ? 'true' : 'false' }, dataset: { planner: o.id } },
    );
    let body: (HTMLElement | null)[] = [];
    if (isOpen) {
      if (o.kind === 'none') {
        body =
          state === 'in_use'
            ? [note('Planning is off. You write the plans yourself. Choose a provider above to turn on planning.')]
            : state === 'restart'
              ? steps(o, state)
              : [
                  h(
                    'div',
                    { class: 'pn-actions pn-actions-start' },
                    button('Turn off planning', () => void use(o), {
                      class: 'btn',
                      disabled: busy,
                      dataset: { action: 'use' },
                    }),
                  ),
                ];
      } else if (o.id === 'claude-code' || o.id === 'anthropic') {
        // The steps these two already had, with their dollar limits.
        body = [own[o.id] ?? null];
      } else {
        body = steps(o, state);
      }
    }
    return h(
      'div',
      { class: ['pn-planner', state === 'in_use' && 'is-on'], role: 'listitem', dataset: { planner: o.id, state } },
      head,
      isOpen ? h('div', { class: 'pn-planner-body' }, ...body.filter((x): x is HTMLElement => x !== null)) : null,
    );
  }

  function render() {
    const brain = brainNow();
    if (!brain?.planners) return;
    replace(list, ...brain.planners.map((o) => row(brain, o)));
  }

  render();
  td.add(ctx.store.subscribe('board', () => (busy ? undefined : render())));
  return el;
}

/**
 * What a planner without a known price may do a day, once it was allowed here: the limit, today's
 * count, a new limit (the app's own dialog) and turning it off. Null for a planner held to dollars
 * (its own card), or one that is not allowed here yet.
 */
export function plannerRequestsCard(
  ctx: AppContext,
  td: Teardown,
  brain: BrainStatusView | null | undefined,
): HTMLElement | null {
  const said = brain?.requests;
  if (!brain || !said || !brain.approved_here) return null;
  const b = brain;
  const lim = said;
  const native = ctx.platform.desktop ?? null;
  const label = b.planners?.find((p) => p.id === b.provider)?.label ?? plain(b.provider, 40);
  let amount = lim.yours ?? lim.limit;
  let busy = false;
  const field = input({
    type: 'number',
    min: '1',
    max: '10000',
    step: '1',
    value: String(amount),
    class: 'input pn-qs-budget',
    aria: { label: 'New number of requests a day' },
  });
  const under = h('div', { class: 'pn-spend-under' });
  const change = button([icon('check', 14), 'Change limit…'], () => void changeLimit(), { class: 'btn' });
  const off = button('Turn off planning', () => void turnOff(), { class: 'btn btn-danger' });
  field.addEventListener('input', () => {
    const v = clampNumber(field.value, 1, 10_000);
    if (v !== null) amount = Math.round(v);
    renderUnder();
  });

  function renderUnder() {
    replace(
      under,
      amount > lim.project
        ? h(
            'div',
            { class: 'pn-qs-limit muted', dataset: { role: 'project-limit' } },
            `The project’s limit is ${lim.project} requests a day. Friday keeps planning within it, whatever you allow here. `,
            linkButton(`Raise the project’s limit to ${amount}`, () => void raiseProject(amount)),
          )
        : null,
    );
    change.hidden = !native;
    change.disabled = busy || amount === lim.yours;
  }

  async function changeLimit() {
    if (!native || busy) return;
    busy = true;
    renderUnder();
    const wantedNow = amount;
    const done = await ctx.act('Couldn’t change the limit', () => native.allowSpending(0, b.provider, wantedNow));
    busy = false;
    if (done) {
      ctx.toast({
        kind: 'success',
        text: `Planning with ${label} can make up to ${wantedNow} requests a day on this computer.`,
      });
      ctx.refresh();
    }
    if (!td.done) renderUnder();
  }

  async function raiseProject(to: number) {
    if (busy) return;
    const ok = await ctx.confirm({
      title: `Raise the project’s limit to ${to} requests a day?`,
      body: [
        'The project’s limit is in .friday/config.yaml, which your team shares. It applies to everyone who plans in this project, each within what they allow on their own computer.',
        'Friday reads it when it starts, so the new limit applies after a restart.',
      ],
      confirmLabel: 'Raise limit',
    });
    if (!ok) return;
    busy = true;
    const set = await ctx.act(
      'Couldn’t raise the project’s limit',
      () => ctx.api.editSettings({ [`providers.${b.provider}.daily_calls`]: to }),
      `The project’s limit is ${to} requests a day once Friday restarts.`,
    );
    busy = false;
    if (set && native && !restartBlocked(ctx)) {
      await ctx.act(
        'Couldn’t restart Friday',
        () => native.restart(),
        (done) => (done ? 'Restarting Friday with the new limit…' : ''),
      );
    }
    if (!td.done) {
      ctx.refresh();
      renderUnder();
    }
  }

  async function turnOff() {
    if (busy) return;
    const ok = await ctx.confirm({
      title: `Turn off planning with ${label} on this computer?`,
      body: [
        `Friday stops planning with ${label} until you allow it again. Until then, each goal needs a plan you write yourself.`,
        'Agents aren’t affected.',
      ],
      confirmLabel: 'Turn off planning',
      danger: true,
    });
    if (!ok) return;
    busy = true;
    off.disabled = true;
    const done = await ctx.act(
      'Couldn’t turn off planning',
      () => ctx.api.denySpending(b.provider),
      `Planning with ${label} is off on this computer.`,
    );
    busy = false;
    if (td.done) return;
    off.disabled = false;
    if (done) ctx.refresh();
  }

  const el = h(
    'div',
    { class: 'pn-quick-setup pn-spending', dataset: { setup: 'requests' } },
    h('div', { class: 'pn-qs-title' }, 'Request limit'),
    h(
      'div',
      { class: 'row', dataset: { role: 'limit' } },
      h('span', null, `Up to ${lim.limit} requests a day with ${label}, on this computer. Today: ${lim.today}.`),
    ),
    note(
      `Friday has no price for ${label}, so it counts requests instead of dollars. A plan is usually one or two requests. Your costs are shown on ${label}’s account page. When the daily limit is reached, Friday stops planning and asks you.`,
    ),
    h('label', { class: 'pn-qs-row' }, h('span', null, 'Requests a day'), field),
    under,
    h('div', { class: 'pn-actions pn-actions-start' }, change, off),
  );
  renderUnder();
  return el;
}
