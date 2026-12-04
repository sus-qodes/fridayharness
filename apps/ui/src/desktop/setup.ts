/**
 * PC setup in the desktop Studio (docs/ONBOARDING.md "First launch on a PC", 2026-12-04): four
 * screens, one decision each. Check this PC, connect your tools, choose Friday's brain, review
 * worker routing. Home (home.ts) decides whether setup shows; this file moves between the screens.
 *
 * What it keeps while the screens are drawn again: the results of the checks and of the tool
 * scan, the saved choices, and the brain picker and worker controls themselves (built once per
 * result, so a model picked and not saved yet survives a redraw). A late answer from an older
 * check or scan is ignored. Every save goes through one queue, and a screen moves on only after
 * its save succeeded; a failed save keeps the screen, its input and a way to retry.
 *
 * Setup itself makes no paid call and changes no editor's settings: it reads what is installed,
 * and saves preferences on this PC.
 */
import type { BrainCatalogEntry, BrainChoice, WorkerRoutingPreview } from '@friday/protocol';
import { modelName } from '../model/models.js';
import { brainPicker } from '../panels/brain-picker.js';
import { routeLine, workerPreferences } from '../panels/worker-preferences.js';
import type { TauriCore } from '../platform/tauri-transport.js';
import { errorDetail } from '../shell/act.js';
import { button, h, replace } from '../ui/dom.js';

/** The screens in order. The desktop shell saves the one an unfinished setup resumes at. */
export const SETUP_STEPS = ['checks', 'connections', 'brain', 'workers'] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export function isSetupStep(value: unknown): value is SetupStep {
  return typeof value === 'string' && (SETUP_STEPS as readonly string[]).includes(value);
}

export interface PcPreferences {
  complete: boolean;
  disabled_connections: string[];
  /** Where an unfinished setup resumes; none starts at the first screen. */
  step?: SetupStep | null;
}

export interface PcChecks {
  friday_found: boolean;
  node_version: string | null;
  node_supported: boolean;
  git_version: string | null;
  storage_writable: boolean;
  storage_free_bytes: number | null;
}

/** Whether Friday's own runtime can run here: finding tools and opening a project need it. */
export function toolsUsable(c: PcChecks): boolean {
  return c.friday_found && c.node_supported;
}

const SCREENS: Record<SetupStep, { title: string; purpose: string }> = {
  checks: {
    title: 'Check this PC',
    purpose:
      'Friday needs Node.js to open projects and find your tools, and Git to index code and give each task its own copy of the project.',
  },
  connections: {
    title: 'Connect your tools',
    purpose:
      'The coding tools Friday found here, signed in as they already are. Ready ones are on, so Friday can use them for later work. Project permissions and spending consent still apply.',
  },
  brain: {
    title: 'Choose Friday’s brain',
    purpose:
      'The brain writes and revises plans, and drafts a project’s intent when you ask. Pick a model, then the connection Friday reaches it through.',
  },
  workers: {
    title: 'Review worker routing',
    purpose: 'Which model does each kind of task when you leave it on Automatic.',
  },
};

const CONNECTION_STATUS = {
  ready: 'Ready',
  unverified: 'Sign-in unverified',
  setup: 'Needs setup',
  project: 'Needs a project',
  detected: 'Detected only',
  missing: 'Not installed',
};

interface Connection {
  id: string;
  label: string;
  status: keyof typeof CONNECTION_STATUS;
  detail: string;
}

interface Inventory {
  connections: Connection[];
  models?: BrainCatalogEntry[];
  brain?: BrainChoice | null;
  workers?: WorkerRoutingPreview[];
  worker_models?: { id: string; vendors: string[] }[];
}

type WorkerPreference = NonNullable<WorkerRoutingPreview['personal']>;

/** "Get Node.js" / "Get Git": opens the download page in the browser. */
export function downloadButton(
  core: TauriCore,
  tool: 'git' | 'node',
  label: string,
  failed: (detail: string) => void,
): HTMLButtonElement {
  return button(label, () => {
    void core.invoke('pc_setup_download', { tool }).catch((e: unknown) => failed(errorDetail(e)));
  });
}

export interface SetupOptions {
  /** The preferences as saved. */
  prefs: PcPreferences;
  /** The screen to open at. */
  start: SetupStep;
  /** The preferences were saved. */
  onPrefs: (prefs: PcPreferences) => void;
  /** This PC was checked: Home offers the same fixes. */
  onChecks: (checks: PcChecks) => void;
  /** Back to Home: Finish setup was saved, or setup was only being reviewed. */
  onDone: () => void;
}

export interface SetupView {
  el: HTMLElement;
  destroy(): void;
}

export function desktopSetup(core: TauriCore, opts: SetupOptions): SetupView {
  const el = h('div', { class: 'dt-setup' });
  // One status line for the whole of setup, kept across redraws, so progress is announced.
  const live = h('p', { class: 'dt-setup-status', role: 'status' });
  let alive = true;
  let step: SetupStep = opts.start;
  let prefs = opts.prefs;

  let checks: PcChecks | null = null;
  let checking = false;
  let checkError = '';
  let checkRun = 0;

  let discovery: 'waiting' | 'running' | 'done' | 'failed' = 'waiting';
  let discoveryError = '';
  let scanRun = 0;
  let inventory: Inventory = { connections: [] };

  let writing = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let error = '';

  let picker: { for: Inventory; el: HTMLElement } | null = null;
  let overrides: { for: Inventory; el: HTMLElement } | null = null;
  let overridesOpen = false;

  // ---- reading this PC --------------------------------------------------------------------------

  async function runChecks(): Promise<void> {
    const run = ++checkRun;
    checking = true;
    checkError = '';
    render();
    try {
      const result = await core.invoke<PcChecks>('pc_setup_checks');
      if (!alive || run !== checkRun) return;
      checks = result;
      opts.onChecks(result);
    } catch (e) {
      if (!alive || run !== checkRun) return;
      checkError = errorDetail(e);
    }
    checking = false;
    render();
    // Tools are looked for once Friday can run here: at once, or after a fix made it possible.
    if (checks && toolsUsable(checks) && discovery === 'waiting') void discover();
  }

  async function discover(): Promise<void> {
    const run = ++scanRun;
    discovery = 'running';
    discoveryError = '';
    render();
    try {
      const result = await core.invoke<Inventory>('pc_setup_connections');
      if (!alive || run !== scanRun) return;
      inventory = { ...result, connections: result?.connections ?? [] };
      discovery = 'done';
    } catch (e) {
      if (!alive || run !== scanRun) return;
      discoveryError = errorDetail(e);
      discovery = 'failed';
    }
    render();
  }

  // ---- saving -----------------------------------------------------------------------------------

  /** One save at a time, in the order asked; Continue waits while any is under way. */
  function write<T>(task: () => Promise<T>): Promise<T> {
    writing += 1;
    render();
    const run = queue.then(task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      writing -= 1;
      render();
    });
  }

  async function savePrefs(next: PcPreferences): Promise<boolean> {
    error = '';
    try {
      await write(() => core.invoke('save_pc_setup_preferences', { prefs: next }));
    } catch (e) {
      error = errorDetail(e);
      render();
      return false;
    }
    prefs = next;
    opts.onPrefs(next);
    return true;
  }

  async function toggle(tool: Connection, enable: boolean): Promise<void> {
    const disabled = enable
      ? prefs.disabled_connections.filter((id) => id !== tool.id)
      : [...prefs.disabled_connections, tool.id];
    // What can be the brain or a worker depends on what is on: look again.
    if (await savePrefs({ ...prefs, disabled_connections: disabled })) void discover();
  }

  async function saveBrain(choice: BrainChoice): Promise<void> {
    error = '';
    try {
      await write(() => core.invoke('save_pc_brain', { ...choice }));
    } catch (e) {
      error = errorDetail(e);
      render();
      return;
    }
    inventory = { ...inventory, brain: choice };
    await forward();
  }

  async function saveWorker(role: string, preference: WorkerPreference): Promise<void> {
    error = '';
    try {
      const result = await write(() => core.invoke<Inventory>('save_pc_worker', { role, ...preference }));
      if (result?.workers) inventory = { ...inventory, workers: result.workers };
    } catch (e) {
      error = errorDetail(e);
    }
    render();
  }

  // ---- moving between screens -------------------------------------------------------------------

  async function forward(): Promise<void> {
    const next = SETUP_STEPS[SETUP_STEPS.indexOf(step) + 1];
    if (!next) {
      if (await savePrefs({ ...prefs, complete: true, step: null })) opts.onDone();
      return;
    }
    // A first setup remembers how far it got; one reviewed from Home has nothing to resume.
    if (!prefs.complete && !(await savePrefs({ ...prefs, step: next }))) return;
    go(next);
  }

  function go(next: SetupStep): void {
    step = next;
    error = '';
    render();
    el.querySelector<HTMLElement>('.dt-setup-title')?.focus();
  }

  // ---- the screens ------------------------------------------------------------------------------

  function retry(label: string, run: () => void, busy: boolean): HTMLButtonElement {
    return button(label, run, { disabled: busy });
  }

  function failed(detail: string): void {
    error = detail;
    render();
  }

  function checksScreen(): (HTMLElement | null)[] {
    if (!checks) {
      return checkError
        ? [
            h('p', { class: 'dt-home-error', role: 'alert' }, checkError),
            retry('Check again', () => void runChecks(), checking),
          ]
        : [];
    }
    const c = checks;
    const free = c.storage_free_bytes;
    const space =
      free === null ? '' : ` ${(free / 1024 ** 3).toLocaleString(undefined, { maximumFractionDigits: 2 })} GB free.`;
    const nodeOk = c.node_supported && !!c.node_version;
    const rows = [
      {
        label: 'Friday',
        ok: c.friday_found,
        detail: c.friday_found ? 'Installation found.' : 'Reinstall Friday to restore the desktop runtime.',
      },
      {
        label: 'Node.js',
        ok: nodeOk,
        detail: nodeOk
          ? (c.node_version ?? '')
          : `${c.node_version ? `Node.js ${c.node_version} is not supported here. ` : ''}Install a supported Node.js release (22.18 through 26) to open projects and find tools.`,
        action: nodeOk ? null : downloadButton(core, 'node', 'Get Node.js', failed),
      },
      {
        label: 'Git',
        ok: !!c.git_version,
        detail: c.git_version ?? 'Install Git for code indexing and task worktrees.',
        action: c.git_version ? null : downloadButton(core, 'git', 'Get Git', failed),
      },
      {
        label: 'Local storage',
        ok: c.storage_writable && free !== 0,
        detail:
          (c.storage_writable
            ? free === 0
              ? 'Free space for Friday’s local data.'
              : 'Friday can save local data.'
            : 'Make Friday’s local data folder writable, then check again.') + space,
      },
    ];
    // What needs fixing comes first.
    const ordered = [...rows.filter((r) => !r.ok), ...rows.filter((r) => r.ok)];
    return [
      h(
        'ul',
        { class: 'dt-home-list' },
        ordered.map((r) =>
          h(
            'li',
            { class: 'dt-home-row' },
            h('div', null, h('strong', null, r.label), h('p', null, r.detail)),
            h(
              'span',
              { class: 'dt-home-status', dataset: { status: r.ok ? 'ready' : 'setup' } },
              r.ok ? 'Ready' : 'Needs attention',
            ),
            'action' in r ? r.action : null,
          ),
        ),
      ),
      toolsUsable(c)
        ? null
        : h(
            'p',
            { class: 'dt-setup-note' },
            'Until this is fixed, Friday cannot look for your tools or open a project. You can continue and fix it later: Home keeps the same fix.',
          ),
      retry('Check again', () => void runChecks(), checking),
    ];
  }

  function toolRow(tool: Connection): HTMLElement {
    const enabled = !prefs.disabled_connections.includes(tool.id);
    const toggleEl =
      tool.status === 'ready'
        ? h(
            'label',
            { class: 'dt-home-toggle' },
            h('input', {
              type: 'checkbox',
              checked: enabled,
              disabled: writing > 0,
              aria: { label: `Enable ${tool.label}` },
              on: { change: () => void toggle(tool, !enabled) },
            }),
            enabled ? 'On' : 'Off',
          )
        : null;
    return h(
      'li',
      { class: 'dt-home-row' },
      h('div', null, h('strong', null, tool.label), h('p', null, tool.detail)),
      h('span', { class: 'dt-home-status', dataset: { status: tool.status } }, CONNECTION_STATUS[tool.status]),
      toggleEl,
    );
  }

  /** Why there is nothing to show yet on the screens that need the tool scan, or null. */
  function scanBlocked(): (HTMLElement | null)[] | null {
    if (discovery === 'failed') {
      return [
        h('p', { class: 'dt-home-error', role: 'alert' }, discoveryError),
        retry('Check again', () => void discover(), false),
      ];
    }
    if (discovery !== 'waiting') return null;
    if (checking || (!checks && !checkError)) return [];
    const nodeMissing = checks && !checks.node_supported;
    return [
      h(
        'p',
        { class: 'dt-setup-note' },
        'Friday cannot look for tools until this PC’s checks pass. You can continue and connect tools later from Review setup on Home.',
      ),
      nodeMissing ? downloadButton(core, 'node', 'Get Node.js', failed) : null,
      retry('Check again', () => void runChecks(), checking),
    ];
  }

  function connectionsScreen(): (HTMLElement | null)[] {
    const blocked = scanBlocked();
    if (blocked) return blocked;
    const found = inventory.connections.filter((c) => c.status !== 'missing');
    const missing = inventory.connections.filter((c) => c.status === 'missing');
    if (discovery === 'running' && !inventory.connections.length) return [];
    return [
      found.length
        ? h('ul', { class: 'dt-home-list' }, found.map(toolRow))
        : h('p', null, 'No coding tool was found. You can continue, open a project, and connect one later.'),
      found.some((c) => c.status === 'project')
        ? h(
            'p',
            { class: 'dt-setup-note' },
            'A tool marked “Needs a project” connects from inside a project, once you open it.',
          )
        : null,
      found.some((c) => c.id === 'antigravity')
        ? h(
            'p',
            { class: 'dt-setup-note' },
            'Antigravity’s editor joins a project from inside that project: open the project first, then connect it there.',
          )
        : null,
      missing.length
        ? h(
            'details',
            { class: 'dt-home-missing' },
            h('summary', null, 'Tools you can install'),
            h('ul', { class: 'dt-home-list' }, missing.map(toolRow)),
          )
        : null,
      retry('Check again', () => void discover(), discovery === 'running' || writing > 0),
    ];
  }

  function brainScreen(): (HTMLElement | null)[] {
    const blocked = scanBlocked();
    if (blocked) return blocked;
    const models = inventory.models ?? [];
    if (!models.length) {
      return discovery === 'running'
        ? []
        : [
            h(
              'p',
              null,
              'No model can be chosen yet: Friday reaches models through the tools you connect. Choose Set up later, then pick the brain from Review setup on Home once a tool is connected.',
            ),
          ];
    }
    const saved = inventory.brain;
    if (picker?.for !== inventory) {
      picker = {
        for: inventory,
        el: brainPicker(models, saved ?? null, saveBrain, { saveLabel: 'Save and continue' }),
      };
    }
    const savedLabel =
      saved &&
      (models.find((m) => m.model === saved.model)?.connections.find((c) => c.provider === saved.provider)?.label ??
        saved.provider);
    // The pair "Use recommended brain" saves, said before it is pressed.
    const recommended = models.find((m) => m.connections.some((c) => c.ready));
    const recommendedVia = recommended?.connections.find((c) => c.ready)?.label;
    return [
      saved
        ? h('p', { class: 'dt-setup-note' }, `Friday’s brain now: ${modelName(saved.model)} through ${savedLabel}.`)
        : null,
      recommended && recommendedVia
        ? h('p', { class: 'dt-setup-note' }, `Recommended: ${modelName(recommended.model)} through ${recommendedVia}.`)
        : null,
      picker.el,
    ];
  }

  function workersScreen(): (HTMLElement | null)[] {
    const blocked = scanBlocked();
    if (blocked) return blocked;
    const routes = inventory.workers ?? [];
    if (!routes.length) {
      return discovery === 'running'
        ? []
        : [
            h(
              'p',
              null,
              'No connected tool can take tasks yet. You can finish now: once a coding tool is connected, Review setup on Home shows which model does each kind of task.',
            ),
          ];
    }
    if (overrides?.for !== inventory) {
      overrides = { for: inventory, el: workerPreferences(routes, inventory.worker_models ?? [], saveWorker) };
    }
    const details = h(
      'details',
      { class: 'dt-setup-overrides', on: { toggle: () => (overridesOpen = details.open) } },
      h('summary', null, 'Change a worker’s model or effort'),
      overrides.el,
    );
    details.open = overridesOpen;
    return [
      h(
        'ul',
        { class: 'dt-home-list' },
        routes.map((route) =>
          h(
            'li',
            { class: 'dt-home-row' },
            h('div', null, h('strong', null, route.label), h('p', null, route.reason)),
            h('span', { class: 'dt-setup-route' }, routeLine(route)),
            h(
              'span',
              { class: 'dt-home-status' },
              route.personal?.model || route.personal?.effort ? 'Your choice' : 'Automatic',
            ),
          ),
        ),
      ),
      h(
        'p',
        { class: 'dt-setup-note' },
        'Automatic follows Friday’s recommendation as model rankings change. A model or effort you set stays until you change it.',
      ),
      details,
    ];
  }

  // ---- drawing ----------------------------------------------------------------------------------

  function statusLine(): string {
    if (writing > 0) return 'Saving…';
    if (step === 'checks') return checking ? 'Checking this PC…' : '';
    if (discovery === 'running') return 'Looking for tools and existing sign-ins…';
    return '';
  }

  function forwardLabel(): string {
    if (step === 'checks')
      return checks && !toolsUsable(checks)
        ? 'Continue without tools'
        : checkError
          ? 'Continue without tools'
          : 'Continue';
    if (step === 'brain') return inventory.brain ? 'Continue' : 'Set up later';
    if (step === 'workers') return 'Finish setup';
    return 'Continue';
  }

  function footer(): HTMLElement {
    const at = SETUP_STEPS.indexOf(step);
    const busy = writing > 0;
    const previous = SETUP_STEPS[at - 1];
    const back = previous
      ? button('Back', () => go(previous), { disabled: busy })
      : prefs.complete
        ? button('Back to Home', () => opts.onDone(), { disabled: busy })
        : h('span');
    const settling = step === 'checks' && (checking || (!checks && !checkError));
    return h(
      'div',
      { class: 'dt-setup-footer' },
      back,
      button(forwardLabel(), () => void forward(), { class: 'btn btn-primary', disabled: busy || settling }),
    );
  }

  function render(): void {
    if (!alive) return;
    const active =
      document.activeElement instanceof HTMLElement && el.contains(document.activeElement)
        ? document.activeElement
        : null;
    const key = active ? (active.getAttribute('aria-label') ?? active.textContent) : null;
    const at = SETUP_STEPS.indexOf(step);
    const screen =
      step === 'checks'
        ? checksScreen()
        : step === 'connections'
          ? connectionsScreen()
          : step === 'brain'
            ? brainScreen()
            : workersScreen();
    live.textContent = statusLine();
    replace(
      el,
      h(
        'nav',
        { class: 'dt-setup-progress', aria: { label: 'Setup steps' } },
        h('p', { class: 'dt-setup-count' }, `Step ${at + 1} of ${SETUP_STEPS.length}`),
        h(
          'ol',
          null,
          SETUP_STEPS.map((id, i) =>
            h(
              'li',
              {
                dataset: { state: i < at ? 'done' : i === at ? 'current' : 'next' },
                ...(i === at ? { aria: { current: 'step' } } : {}),
              },
              SCREENS[id].title,
            ),
          ),
        ),
      ),
      h(
        'div',
        { class: 'dt-setup-body' },
        h('h2', { class: 'dt-setup-title', tabIndex: -1 }, SCREENS[step].title),
        h('p', { class: 'dt-setup-purpose' }, SCREENS[step].purpose),
        live,
        ...screen,
      ),
      error ? h('p', { class: 'dt-home-error', role: 'alert' }, error) : null,
      footer(),
    );
    // The control that had the keyboard keeps it: the same element when it was kept (the brain
    // picker, the worker controls), else the one with the same name.
    if (active && el.contains(active)) active.focus();
    else if (key) {
      [...el.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')]
        .find((item) => (item.getAttribute('aria-label') ?? item.textContent) === key)
        ?.focus();
    }
  }

  render();
  void runChecks();
  return {
    el,
    destroy() {
      alive = false;
    },
  };
}
