/**
 * PC setup in the desktop Studio (docs/ONBOARDING.md "First launch on a PC", 2026-12-05). The
 * checks and the tool scan start by themselves, and a first run opens on a summary of what they
 * found: one button, "Use recommended setup", accepts it and opens Home. The four screens behind it
 * hold one decision each (check this PC, connect your tools, choose Friday's brain, review worker
 * routing) for a person who wants to look or change something first. Home (home.ts) decides
 * whether setup shows; this file moves between the summary and the screens.
 *
 * The summary is a view, never a saved step: an unfinished setup resumes at the screen it reached,
 * and one that saved none opens on the summary again. Reviewing a finished setup from Home opens
 * the same summary, where each part has a way into its screen and back.
 *
 * What it keeps while the screens are drawn again: the results of the checks and of the tool
 * scan, the saved choices, and the brain picker and worker controls themselves (built once per
 * result, so a model picked and not saved yet survives a redraw). A late answer from an older
 * check or scan is ignored. Every save goes through one queue, and a screen moves on only after
 * its save succeeded; a failed save keeps the screen, its input and a way to retry.
 *
 * Setup itself makes no paid call and changes no editor's settings: it reads what is installed,
 * and saves preferences on this PC. A connection that is charged per use is never chosen for the
 * person: the recommended brain is the scan's own `recommended_brain`, which names none.
 */
import type { BrainCatalogEntry, BrainChoice, PcConnection, WorkerRoutingPreview } from '@friday/protocol';
import { modelName } from '../model/models.js';
import { brainPicker } from '../panels/brain-picker.js';
import {
  CHARGED_PER_USE,
  fallbackLine,
  fallbackReason,
  isPersonal,
  routeLine,
  workerPreferences,
} from '../panels/worker-preferences.js';
import type { TauriCore } from '../platform/tauri-transport.js';
import { errorDetail } from '../shell/act.js';
import { productMark } from '../shell/mark.js';
import { button, type Child, h, replace } from '../ui/dom.js';
import { icon } from '../ui/svg.js';

/** The screens in order. The desktop shell saves the one an unfinished setup resumes at. */
export const SETUP_STEPS = ['checks', 'connections', 'brain', 'workers'] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];
/** Where setup opens: the summary, or one of the screens. Only a screen is ever saved. */
export type SetupStart = 'summary' | SetupStep;

export function isSetupStep(value: unknown): value is SetupStep {
  return typeof value === 'string' && (SETUP_STEPS as readonly string[]).includes(value);
}

export interface PcPreferences {
  complete: boolean;
  disabled_connections: string[];
  /** Where an unfinished setup resumes; none opens the summary. */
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

/** The one sentence about money, said wherever setup is accepted or reviewed. */
export const NO_SPENDING = 'Setup doesn’t authorize any spending. Friday asks in the project before any paid call.';

const SCREENS: Record<SetupStep, { title: string; purpose: string }> = {
  checks: {
    title: 'Check this PC',
    purpose:
      'Friday needs Node.js to open projects and find your agents. It needs Git to index code and run each task in its own worktree.',
  },
  connections: {
    title: 'Connect your agents',
    purpose:
      'Friday found these coding agents on this PC and uses their existing sign-ins. Agents that are ready are turned on, so Friday can use them in your projects. Project permissions and spending approval still apply.',
  },
  brain: {
    title: 'Choose a planning model',
    purpose:
      'The planning model writes and revises plans, and drafts a project’s intent when you ask. Choose a model, then the connection Friday uses to reach it.',
  },
  workers: {
    title: 'Review models and agents',
    purpose:
      'The model that runs each type of task when it’s set to Auto, and the fallback model that continues the task when that model’s agent reaches its usage limit.',
  },
};

const CONNECTION_STATUS = {
  ready: 'Ready',
  unverified: 'Sign-in not confirmed',
  setup: 'Needs setup',
  project: 'Needs a project',
  detected: 'Detected only',
  missing: 'Not installed',
};

/** What a connection can do, in the words shown beside it. */
const CAPABILITY: Record<PcConnection['capabilities'][number], string> = {
  plan: 'Can plan',
  managed_worker: 'Friday can start it',
  attach_editor: 'Works in an editor you open',
};

type Connection = PcConnection;
/** A scan row as it arrives. A Friday older than 2026-12-05 sends no grouping fields. */
type ScanRow = Pick<PcConnection, 'id' | 'label' | 'status' | 'detail'> & Partial<PcConnection>;

/** A row with every field: one without the grouping fields is its own tool and promises nothing. */
function connection(row: ScanRow): Connection {
  const kind = row.kind ?? (row.id.startsWith('api-') ? 'api' : row.id === 'local' ? 'local' : 'managed');
  return {
    ...row,
    tool: row.tool ?? row.id,
    tool_label: row.tool_label ?? row.label,
    kind,
    capabilities: row.capabilities ?? [],
    metered: row.metered ?? kind === 'api',
    provider: row.provider ?? null,
  };
}

interface ToolGroup {
  tool: string;
  label: string;
  rows: Connection[];
}

/** The rows under the tool they belong to, tools in the order the scan lists them. */
function byTool(rows: readonly Connection[]): ToolGroup[] {
  const groups = new Map<string, ToolGroup>();
  for (const row of rows) {
    const group = groups.get(row.tool) ?? { tool: row.tool, label: row.tool_label, rows: [] };
    group.rows.push(row);
    groups.set(row.tool, group);
  }
  return [...groups.values()];
}

/** "A", "A and B", "A, B and C". */
function listed(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

interface Inventory {
  connections: Connection[];
  models?: BrainCatalogEntry[];
  brain?: BrainChoice | null;
  /** The brain Friday recommends; none when only a connection charged per call could plan. */
  recommended_brain?: BrainChoice | null;
  workers?: WorkerRoutingPreview[];
  worker_models?: { id: string; vendors: string[] }[];
}

type WorkerPreference = NonNullable<WorkerRoutingPreview['personal']>;

/** "Install Node.js" / "Install Git": opens the download page in the browser. */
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
  /** The preferences as saved. A finished setup (`complete`) is being reviewed. */
  prefs: PcPreferences;
  /** Where to open: the summary, or one screen (a resumed setup, "Rescan agents" on Home). */
  start: SetupStart;
  /** The preferences were saved. */
  onPrefs: (prefs: PcPreferences) => void;
  /** This PC was checked: Home offers the same fixes. */
  onChecks: (checks: PcChecks) => void;
  /** Back to Home: setup was accepted or finished and saved, or it was only being reviewed. */
  onDone: () => void;
}

export interface SetupView {
  el: HTMLElement;
  destroy(): void;
}

export function desktopSetup(core: TauriCore, opts: SetupOptions): SetupView {
  const el = h('div', { class: 'dt-setup' });
  // One status line for the whole of setup, kept across redraws, so progress is announced.
  const live = h('p', { class: 'dt-setup-status', role: 'status', aria: { live: 'polite' } });
  // The small mark, high up: the same on the summary and on every screen.
  const head = h('div', { class: 'dt-setup-head' }, productMark(26), h('span', { class: 'dt-setup-brand' }, 'Friday'));
  // The part that scrolls. It and the status line stay in the page across redraws, so a scan answer
  // or a save leaves the person where they read, and what the line says is announced.
  const intro = h('div', { class: 'dt-setup-intro' });
  const screen = h('div', { class: 'dt-setup-screen' });
  const body = h('div', { class: 'dt-setup-body' }, intro, live, screen);
  // An error sits just above the actions, beside the one that failed.
  const problem = h('div', { class: 'dt-setup-problem' });
  let nav: HTMLElement | null = null;
  let foot: HTMLElement | null = null;
  let alive = true;
  let view: SetupStart = opts.start;
  let prefs = opts.prefs;
  // Where a screen of a finished setup goes back to: the summary it was opened from, or Home.
  let from: 'summary' | 'home' = opts.start === 'summary' ? 'summary' : 'home';

  let checks: PcChecks | null = null;
  let checking = false;
  let checkError = '';
  let checkRun = 0;

  let discovery: 'waiting' | 'running' | 'done' | 'failed' = 'waiting';
  let discoveryError = '';
  let scanRun = 0;
  /** A scan has answered: what it found stays on show while a newer one runs. */
  let scanned = false;
  let inventory: Inventory = { connections: [] };

  let writing = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let error = '';
  /** What a save in a reviewed setup did, said in the status line. */
  let notice = '';

  /**
   * The name of the control that had the keyboard when it was taken away for a while (disabled
   * during a save or a check, and drawn anew): the keyboard goes back to it once it can be used
   * again, as long as the person has put it nowhere else meanwhile.
   */
  let waitingFocus: string | null = null;

  let picker: { for: Inventory; el: HTMLElement } | null = null;
  let overrides: { for: Inventory; el: HTMLElement } | null = null;
  let overridesOpen = false;

  // ---- reading this PC --------------------------------------------------------------------------

  /** `rescan`: look for tools again afterwards even when they were looked for before. */
  async function runChecks(rescan = false): Promise<void> {
    const run = ++checkRun;
    checking = true;
    checkError = '';
    render();
    try {
      const result = await core.invoke<PcChecks | null>('pc_setup_checks');
      if (!alive || run !== checkRun) return;
      // A shell that answers nothing has not checked: say so, with a way to try again and a way on.
      if (!result) throw new Error('Friday couldn’t check this PC.');
      checks = result;
      opts.onChecks(result);
    } catch (e) {
      if (!alive || run !== checkRun) return;
      checkError = errorDetail(e);
    }
    checking = false;
    render();
    // Tools are looked for once Friday can run here: at once, or after a fix made it possible.
    if (checks && toolsUsable(checks) && (rescan || discovery === 'waiting')) void discover();
  }

  async function discover(): Promise<void> {
    const run = ++scanRun;
    discovery = 'running';
    discoveryError = '';
    render();
    try {
      const result = await core.invoke<Inventory | null>('pc_setup_connections');
      if (!alive || run !== scanRun) return;
      inventory = { ...result, connections: ((result?.connections ?? []) as ScanRow[]).map(connection) };
      discovery = 'done';
      scanned = true;
    } catch (e) {
      if (!alive || run !== scanRun) return;
      discoveryError = errorDetail(e);
      discovery = 'failed';
    }
    render();
  }

  /**
   * The summary shows what the newest look found: one has answered and none after it failed. What
   * an earlier look found is not accepted unseen once a newer one failed (it may name a brain
   * through a connection the person has turned off since).
   */
  function current(): boolean {
    return scanned && discovery === 'done';
  }

  /** Ready and left on: what Friday may use once a project is open. */
  function usable(): Connection[] {
    return inventory.connections.filter((c) => c.status === 'ready' && !prefs.disabled_connections.includes(c.id));
  }

  /** The checks and the first look for tools have not answered yet. */
  function settling(): boolean {
    if (checking || (!checks && !checkError)) return true;
    return discovery === 'running' || (discovery === 'waiting' && !!checks && toolsUsable(checks));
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
    notice = '';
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

  /** Saves the brain and nothing else: where to go next is the caller's. */
  async function writeBrain(choice: BrainChoice): Promise<boolean> {
    error = '';
    notice = '';
    try {
      await write(() => core.invoke('save_pc_brain', { ...choice }));
    } catch (e) {
      error = errorDetail(e);
      render();
      return false;
    }
    inventory = { ...inventory, brain: choice };
    return true;
  }

  async function saveBrain(choice: BrainChoice): Promise<void> {
    if (!(await writeBrain(choice))) return;
    // A first setup moves on to the workers; a reviewed one stays, with the new choice shown.
    if (!prefs.complete) return forward();
    notice = 'Planning model saved.';
    render();
  }

  async function saveWorker(role: string, preference: WorkerPreference): Promise<void> {
    error = '';
    notice = '';
    try {
      // The shell takes the fallback in the CLI's spelling, and leaving it out would reset it to automatic.
      const { fallback: choice, ...primary } = preference;
      const fallback =
        choice?.mode === 'route' ? `route:${choice.model}@${choice.connection}` : (choice?.mode ?? 'auto');
      const result = await write(() => core.invoke<Inventory>('save_pc_worker', { role, ...primary, fallback }));
      if (result?.workers) inventory = { ...inventory, workers: result.workers };
      notice = 'Model preference saved.';
    } catch (e) {
      error = errorDetail(e);
    }
    render();
  }

  /** Whether the pair is reached through a connection that is charged per use. */
  function charged(choice: BrainChoice): boolean {
    const via = inventory.models
      ?.find((m) => m.model === choice.model)
      ?.connections.find((c) => c.provider === choice.provider);
    return !!via?.metered;
  }

  /** The pair "Use recommended setup" saves: the scan's own, and never one that is charged per use. */
  function recommendedBrain(): BrainChoice | null {
    const pair = inventory.recommended_brain ?? null;
    return pair && !charged(pair) ? pair : null;
  }

  /**
   * "Use recommended setup": the recommended brain when the person saved none and there is one,
   * then the finished setup, then Home. Each save must succeed before the next; a failed one keeps
   * the summary, and pressing again takes up where it stopped.
   */
  async function accept(): Promise<void> {
    error = '';
    const brain = current() && !inventory.brain ? recommendedBrain() : null;
    if (brain && !(await writeBrain(brain))) return;
    if (await savePrefs({ ...prefs, complete: true, step: null })) opts.onDone();
  }

  // ---- moving between the summary and the screens ------------------------------------------------

  async function forward(): Promise<void> {
    if (view === 'summary') return;
    const next = SETUP_STEPS[SETUP_STEPS.indexOf(view) + 1];
    if (!next) {
      if (await savePrefs({ ...prefs, complete: true, step: null })) opts.onDone();
      return;
    }
    // A first setup remembers how far it got; the summary is never what it resumes at.
    if (!(await savePrefs({ ...prefs, step: next }))) return;
    go(next);
  }

  function go(next: SetupStart): void {
    view = next;
    error = '';
    notice = '';
    waitingFocus = null;
    render();
    body.scrollTop = 0;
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

  function alert(text: string): HTMLElement {
    return h('p', { class: 'dt-home-error', role: 'alert' }, text);
  }

  interface CheckRow {
    label: string;
    ok: boolean;
    detail: string;
    action?: HTMLButtonElement | null;
  }

  function freeSpace(c: PcChecks): string {
    const free = c.storage_free_bytes;
    return free === null ? '' : `${(free / 1024 ** 3).toLocaleString(undefined, { maximumFractionDigits: 2 })} GB free`;
  }

  function checkRows(c: PcChecks): CheckRow[] {
    const free = c.storage_free_bytes;
    const space = freeSpace(c);
    const nodeOk = c.node_supported && !!c.node_version;
    return [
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
          : `${c.node_version ? `Node.js ${c.node_version} isn’t supported. ` : ''}Install a supported Node.js release (22.18 through 26) to open projects and find agents.`,
        action: nodeOk ? null : downloadButton(core, 'node', 'Install Node.js', failed),
      },
      {
        label: 'Git',
        ok: !!c.git_version,
        detail: c.git_version ?? 'Install Git for code indexing and task worktrees.',
        action: c.git_version ? null : downloadButton(core, 'git', 'Install Git', failed),
      },
      {
        label: 'Local storage',
        ok: c.storage_writable && free !== 0,
        detail:
          (c.storage_writable
            ? free === 0
              ? 'Free up disk space for Friday’s local data.'
              : 'Friday can save local data.'
            : 'Make Friday’s local data folder writable, then select Refresh.') + (space ? ` ${space}.` : ''),
      },
    ];
  }

  function checkList(rows: readonly CheckRow[]): HTMLElement {
    return h(
      'ul',
      { class: 'dt-home-list' },
      rows.map((r) =>
        h(
          'li',
          { class: 'dt-home-row' },
          h('div', null, h('strong', null, r.label), h('p', null, r.detail)),
          h(
            'span',
            { class: 'dt-home-status', dataset: { status: r.ok ? 'ready' : 'setup' } },
            r.ok ? 'Ready' : 'Needs attention',
          ),
          r.action ?? null,
        ),
      ),
    );
  }

  const CANNOT_LOOK =
    'Until this is fixed, Friday can’t find your agents or open a project. You can continue and fix it later from Home.';

  function checksScreen(): Child[] {
    if (!checks) {
      return checkError ? [alert(checkError), retry('Refresh', () => void runChecks(), checking)] : [];
    }
    const rows = checkRows(checks);
    return [
      // What needs fixing comes first.
      checkList([...rows.filter((r) => !r.ok), ...rows.filter((r) => r.ok)]),
      toolsUsable(checks) ? null : h('p', { class: 'dt-setup-note' }, CANNOT_LOOK),
      retry('Refresh', () => void runChecks(), checking),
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
      { class: 'dt-home-row', dataset: { connection: tool.id } },
      h(
        'div',
        null,
        h('strong', null, tool.label),
        tool.capabilities.length
          ? h(
              'ul',
              { class: 'dt-setup-caps', aria: { label: `What ${tool.label} can do` } },
              tool.capabilities.map((c) => h('li', null, CAPABILITY[c])),
            )
          : null,
        h('p', null, tool.detail),
      ),
      tool.metered ? h('span', { class: 'dt-setup-charged' }, CHARGED_PER_USE) : null,
      h('span', { class: 'dt-home-status', dataset: { status: tool.status } }, CONNECTION_STATUS[tool.status]),
      toggleEl,
    );
  }

  /** The rows under the name of their tool: Claude Code and an Anthropic key are both Claude. */
  function toolGroups(rows: readonly Connection[]): HTMLElement {
    return h(
      'ul',
      { class: 'dt-setup-tools' },
      byTool(rows).map((group) =>
        h(
          'li',
          { class: 'dt-setup-tool', dataset: { tool: group.tool } },
          h('h2', { class: 'dt-setup-tool-name' }, group.label),
          h('ul', { class: 'dt-home-list' }, group.rows.map(toolRow)),
        ),
      ),
    );
  }

  /** Why there is nothing to show yet on the screens that need the tool scan, or null. */
  function scanBlocked(): Child[] | null {
    if (discovery === 'failed') {
      return [alert(discoveryError), retry('Refresh', () => void discover(), false)];
    }
    if (discovery !== 'waiting') return null;
    if (checking || (!checks && !checkError)) return [];
    const nodeMissing = checks && !checks.node_supported;
    return [
      h(
        'p',
        { class: 'dt-setup-note' },
        'Friday can’t look for agents until this PC passes its checks. You can continue and connect agents later from Review setup on Home.',
      ),
      nodeMissing ? downloadButton(core, 'node', 'Install Node.js', failed) : null,
      retry('Refresh', () => void runChecks(), checking),
    ];
  }

  function connectionsScreen(): Child[] {
    const blocked = scanBlocked();
    if (blocked) return blocked;
    const found = inventory.connections.filter((c) => c.status !== 'missing');
    const missing = inventory.connections.filter((c) => c.status === 'missing');
    if (discovery === 'running' && !inventory.connections.length) return [];
    return [
      found.length
        ? toolGroups(found)
        : h('p', null, 'No coding agents found. You can continue, open a project, and connect one later.'),
      found.some((c) => c.metered)
        ? h(
            'p',
            { class: 'dt-setup-note' },
            `A connection marked “${CHARGED_PER_USE}” costs money each time it’s used. Friday uses it only after you choose it, and asks in the project before any paid call.`,
          )
        : null,
      found.some((c) => c.status === 'project')
        ? h(
            'p',
            { class: 'dt-setup-note' },
            'An agent marked “Needs a project” connects from inside a project after you open it.',
          )
        : null,
      found.some((c) => c.id === 'antigravity')
        ? h(
            'p',
            { class: 'dt-setup-note' },
            'Antigravity’s editor connects from inside a project. Open the project first, then connect it there.',
          )
        : null,
      missing.length
        ? h('details', { class: 'dt-home-missing' }, h('summary', null, 'Agents you can install'), toolGroups(missing))
        : null,
      retry('Refresh', () => void discover(), discovery === 'running' || writing > 0),
    ];
  }

  /** "Codex": the connection of a brain pair by the name the catalog gives it. */
  function through(choice: BrainChoice): string {
    return (
      inventory.models?.find((m) => m.model === choice.model)?.connections.find((c) => c.provider === choice.provider)
        ?.label ?? choice.provider
    );
  }

  function brainScreen(): Child[] {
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
              'No models are available yet. Friday reaches models through your connections. Select Set up later, then choose a planning model from Review setup on Home after you connect an agent.',
            ),
          ];
    }
    const saved = inventory.brain;
    // The pair "Use recommended model" saves, as the scan worked it out: said before it is pressed.
    const recommended = recommendedBrain();
    if (picker?.for !== inventory) {
      picker = {
        for: inventory,
        el: brainPicker(models, saved ?? null, saveBrain, {
          saveLabel: prefs.complete ? 'Save planning model' : 'Save and continue',
          recommended,
        }),
      };
    }
    return [
      saved
        ? h(
            'p',
            { class: 'dt-setup-note' },
            `Current planning model: ${modelName(saved.model)} through ${through(saved)}.`,
          )
        : null,
      recommended
        ? h(
            'p',
            { class: 'dt-setup-note' },
            `Recommended: ${modelName(recommended.model)} through ${through(recommended)}.`,
          )
        : null,
      picker.el,
    ];
  }

  /** The pair of one type of task: what does it, and what continues it on a quota. */
  function pair(route: WorkerRoutingPreview): HTMLElement {
    return h(
      'span',
      { class: 'dt-setup-pair' },
      h('span', { class: 'dt-setup-route' }, routeLine(route)),
      h('span', { class: 'dt-setup-fallback' }, `Fallback model: ${fallbackLine(route)}`),
    );
  }

  function workersScreen(): Child[] {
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
              'No connected agent can run tasks yet. You can finish setup now. After you connect an agent, Review setup on Home shows which model runs each type of task.',
            ),
          ];
    }
    if (overrides?.for !== inventory) {
      overrides = { for: inventory, el: workerPreferences(routes, inventory.worker_models ?? [], saveWorker) };
    }
    const details = h(
      'details',
      { class: 'dt-setup-overrides', on: { toggle: () => (overridesOpen = details.open) } },
      h('summary', null, 'Change the model, effort or fallback for a task type'),
      overrides.el,
    );
    details.open = overridesOpen;
    return [
      h(
        'ul',
        { class: 'dt-home-list' },
        routes.map((route) => {
          const why = fallbackReason(route);
          return h(
            'li',
            { class: 'dt-home-row', dataset: { role: route.role } },
            h(
              'div',
              null,
              h('strong', null, route.label),
              pair(route),
              h('p', null, route.reason),
              why ? h('p', null, why) : null,
            ),
            h('span', { class: 'dt-home-status' }, isPersonal(route) ? 'Your choice' : 'Auto'),
          );
        }),
      ),
      h(
        'p',
        { class: 'dt-setup-note' },
        'Auto follows Friday’s recommendation as model rankings change. A model, effort or fallback you set stays until you change it. A project’s own rules can narrow these choices.',
      ),
      details,
    ];
  }

  // ---- the summary ------------------------------------------------------------------------------

  /** Opens one screen from the summary of a finished setup; its main action comes back here. */
  function open(step: SetupStep): void {
    from = 'summary';
    go(step);
  }

  /** One part of the summary: its name, what it holds and, when reviewing, the way into its screen. */
  function part(step: SetupStep, title: string, action: string, ...content: Child[]): HTMLElement {
    const id = `dt-sum-${step}`;
    return h(
      'section',
      { class: 'dt-sum-part', aria: { labelledby: id } },
      h(
        'div',
        { class: 'dt-sum-head' },
        h('h2', { id }, title),
        prefs.complete
          ? button(step === 'checks' ? 'Details' : 'Change', () => open(step), {
              class: 'btn dt-sum-change',
              ariaLabel: action,
              disabled: writing > 0,
            })
          : null,
      ),
      ...content,
    );
  }

  function fact(name: string, ...value: Child[]): HTMLElement {
    return h('div', { class: 'dt-sum-fact' }, h('dt', null, name), h('dd', null, ...value));
  }

  function pcPart(): HTMLElement | null {
    if (!checks) return checkError ? part('checks', 'This PC', 'Details of this PC’s checks', alert(checkError)) : null;
    const rows = checkRows(checks);
    const wrong = rows.filter((r) => !r.ok);
    if (!wrong.length) {
      const facts = [
        checks.node_version ? `Node.js ${checks.node_version}` : '',
        checks.git_version ?? '',
        freeSpace(checks),
      ].filter(Boolean);
      return part('checks', 'This PC', 'Details of this PC’s checks', h('p', null, `Ready. ${facts.join(' · ')}`));
    }
    return part(
      'checks',
      'This PC',
      'Details of this PC’s checks',
      checkList(wrong),
      toolsUsable(checks) ? null : h('p', { class: 'dt-setup-note' }, CANNOT_LOOK),
    );
  }

  function connectionsPart(): HTMLElement {
    const on = usable();
    // What Friday starts by itself: a tool it can run as a worker, ready and left on.
    const started = byTool(on.filter((c) => c.kind === 'managed' && c.capabilities.includes('managed_worker')));
    const companies = [...new Set(on.map((c) => c.provider).filter((p): p is string => !!p))];
    return part(
      'connections',
      'Connections',
      'Change connections',
      h(
        'dl',
        { class: 'dt-sum-facts' },
        fact(
          'Friday can start',
          started.length
            ? h(
                'ul',
                { class: 'dt-sum-tools' },
                started.map((group) =>
                  h(
                    'li',
                    { dataset: { tool: group.tool } },
                    listed(group.rows.map((c) => c.label)),
                    group.rows.some((c) => c.metered)
                      ? h('span', { class: 'dt-setup-charged' }, CHARGED_PER_USE)
                      : null,
                  ),
                ),
              )
            : 'None yet. Friday starts an agent automatically only after one is connected and ready.',
        ),
        fact(
          'May receive project context',
          companies.length
            ? `${listed(companies)}, when work in a project goes through ${companies.length === 1 ? 'its' : 'their'} connections.`
            : 'No company. Nothing leaves this PC through Friday until an agent is connected.',
        ),
      ),
    );
  }

  function brainPart(): HTMLElement {
    const saved = inventory.brain ?? null;
    const recommended = recommendedBrain();
    // Ready, on, able to plan, and charged per use: found, and not Friday's to choose.
    const keys = usable().filter((c) => c.metered && c.capabilities.includes('plan'));
    const lines: Child[] = saved
      ? [h('p', null, `${modelName(saved.model)} through ${through(saved)}`), h('p', null, 'Your saved choice.')]
      : recommended
        ? [
            h('p', null, `${modelName(recommended.model)} through ${through(recommended)}`),
            h(
              'p',
              null,
              prefs.complete
                ? 'Recommended, not saved yet. Select Change to save it.'
                : 'Recommended. Saved when you use the recommended setup.',
            ),
          ]
        : keys.length
          ? [
              h('p', null, 'Not selected.'),
              h(
                'p',
                null,
                `Friday found ${listed(keys.map((c) => c.label))}, but won’t use ${keys.length === 1 ? 'the key' : 'a key'} until you choose it, because calls cost money.`,
              ),
            ]
          : [
              h('p', null, 'Not selected yet.'),
              h('p', null, 'Friday reaches models through your connections. You can choose one later.'),
            ];
    return part('brain', 'Planning model', 'Change planning model', ...lines);
  }

  function workersPart(): HTMLElement {
    const routes = inventory.workers ?? [];
    return part(
      'workers',
      'Models and agents',
      'Change models and agents',
      routes.length
        ? h(
            'ul',
            { class: 'dt-sum-pairs' },
            routes.map((route) =>
              h('li', { dataset: { role: route.role } }, h('strong', null, route.label), pair(route)),
            ),
          )
        : h('p', null, 'No connected agent can run tasks yet. Friday shows the choices here after you connect one.'),
      routes.length ? h('p', null, 'A project’s own rules can narrow these choices.') : null,
    );
  }

  function summaryScreen(): Child[] {
    const looked = scanned && discovery !== 'failed';
    const stuck = discovery === 'waiting' && !settling();
    return [
      pcPart(),
      discovery === 'failed' ? alert(discoveryError) : null,
      stuck && !(checks && !toolsUsable(checks))
        ? h('p', { class: 'dt-setup-note' }, 'Friday couldn’t check this PC, so it hasn’t looked for agents.')
        : null,
      ...(looked ? [connectionsPart(), brainPart(), workersPart()] : []),
      retry('Refresh', () => void runChecks(true), checking || discovery === 'running' || writing > 0),
    ];
  }

  // ---- drawing ----------------------------------------------------------------------------------

  function statusLine(): string {
    if (writing > 0) return 'Saving…';
    if (notice) return notice;
    if (checking) return 'Checking this PC…';
    if (view === 'checks') return '';
    if (discovery === 'running') return 'Looking for agents and existing sign-ins…';
    if (view === 'summary' && discovery === 'done') {
      const ready = usable().length;
      return ready
        ? `Friday found ${ready} ready connection${ready === 1 ? '' : 's'}.`
        : 'Friday found no ready connections.';
    }
    return '';
  }

  function heading(): { title: string; purpose: string } {
    if (view !== 'summary') return SCREENS[view];
    if (prefs.complete)
      return {
        title: 'Review setup',
        purpose: 'What Friday uses on this PC. Change any part, then go back to Home.',
      };
    return {
      title: 'Set up Friday on this PC',
      purpose: settling()
        ? 'Friday is checking this PC and the coding agents already installed on it. Nothing changes during the check.'
        : 'This is what the recommended setup turns on. Use it as is, or review each step first.',
    };
  }

  function forwardLabel(): string {
    if (view === 'checks')
      return checks && !toolsUsable(checks)
        ? 'Continue without agents'
        : checkError
          ? 'Continue without agents'
          : 'Continue';
    if (view === 'brain') return inventory.brain ? 'Continue' : 'Set up later';
    if (view === 'workers') return 'Finish setup';
    return 'Continue';
  }

  /** The one main action of the view, then what else it offers, in the same place on every view. */
  function footer(): HTMLElement {
    const busy = writing > 0;
    const main = (label: string, run: () => void, disabled = busy) =>
      button(label, run, { class: 'btn btn-primary', disabled });
    const fineprint = h('p', { class: 'dt-setup-fineprint' }, icon('info', 14), h('span', null, NO_SPENDING));
    let actions: Child[];
    if (view === 'summary') {
      actions = prefs.complete
        ? [main('Back to Home', () => opts.onDone())]
        : [
            // With nothing ready and on, accepting still finishes setup, and says what it does.
            main(
              settling() || (current() && usable().length) ? 'Use recommended setup' : 'Continue without connections',
              () => void accept(),
              busy || settling(),
            ),
            button('Review each step', () => go('checks'), { disabled: busy }),
          ];
    } else if (prefs.complete) {
      // A finished setup: each screen saves its own changes, and goes back where it was opened from.
      actions =
        from === 'home'
          ? [main('Back to Home', () => opts.onDone()), button('View summary', toSummary, { disabled: busy })]
          : [main('Back to summary', () => go('summary'))];
    } else {
      const previous = SETUP_STEPS[SETUP_STEPS.indexOf(view) - 1];
      const waiting = view === 'checks' && (checking || (!checks && !checkError));
      actions = [
        main(forwardLabel(), () => void forward(), busy || waiting),
        button(previous ? 'Back' : 'Back to summary', () => go(previous ?? 'summary'), { disabled: busy }),
      ];
    }
    return h(
      'div',
      { class: 'dt-setup-footer' },
      h('div', { class: 'dt-setup-actions' }, ...actions),
      view === 'summary' ? fineprint : null,
    );
  }

  /** From a screen opened straight from Home to the summary: its screens then come back to it. */
  function toSummary(): void {
    from = 'summary';
    go('summary');
  }

  function progress(): HTMLElement {
    const at = view === 'summary' ? -1 : SETUP_STEPS.indexOf(view);
    const count =
      view === 'summary'
        ? prefs.complete
          ? 'Your setup in 4 parts'
          : 'Recommended setup in 4 steps'
        : `Step ${at + 1} of ${SETUP_STEPS.length}`;
    return h(
      'nav',
      { class: 'dt-setup-progress', aria: { label: 'Setup steps' } },
      h('p', { class: 'dt-setup-count' }, count),
      h(
        'ol',
        null,
        SETUP_STEPS.map((id, i) =>
          h(
            'li',
            {
              // A finished setup has every step behind it; a first one, those before the open screen.
              dataset: { state: i === at ? 'current' : prefs.complete || (at >= 0 && i < at) ? 'done' : 'next' },
              ...(i === at ? { aria: { current: 'step' } } : {}),
            },
            SCREENS[id].title,
          ),
        ),
      ),
    );
  }

  function render(): void {
    if (!alive) return;
    const active =
      document.activeElement instanceof HTMLElement && el.contains(document.activeElement)
        ? document.activeElement
        : null;
    const key = active ? (active.getAttribute('aria-label') ?? active.textContent) : null;
    const content =
      view === 'summary'
        ? summaryScreen()
        : view === 'checks'
          ? checksScreen()
          : view === 'connections'
            ? connectionsScreen()
            : view === 'brain'
              ? brainScreen()
              : workersScreen();
    const { title, purpose } = heading();
    const status = statusLine();
    if (live.textContent !== status) live.textContent = status;
    el.dataset.screen = view;
    replace(
      intro,
      h('h1', { id: 'dt-home-title', class: 'dt-setup-title', tabIndex: -1 }, title),
      h('p', { class: 'dt-setup-purpose' }, purpose),
    );
    replace(screen, ...content);
    replace(problem, error ? alert(error) : null);
    const nextNav = progress();
    const nextFoot = footer();
    if (nav && foot) {
      nav.replaceWith(nextNav);
      foot.replaceWith(nextFoot);
    } else {
      el.append(head, nextNav, body, problem, nextFoot);
    }
    nav = nextNav;
    foot = nextFoot;
    // The control that had the keyboard keeps it: the same element when it was kept (the brain
    // picker, the worker controls), else the one with the same name. One that cannot take it now
    // (disabled while a save or a check runs) gets it back when it can: before, the keyboard fell
    // to the page and stayed there after the save failed or the results arrived.
    const named = (name: string) =>
      [
        ...el.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), h1'),
      ].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name);
    const canTake = (item: HTMLElement) => !(item as HTMLButtonElement).disabled;
    if (active && el.contains(active) && canTake(active)) {
      active.focus();
      waitingFocus = null;
    } else if (key) {
      const again = named(key);
      again?.focus();
      waitingFocus = again ? null : key;
    } else if (waitingFocus) {
      // Only while the keyboard is nowhere: a person who moved on is not pulled back.
      const nowhere = !document.activeElement || document.activeElement === document.body;
      const again = nowhere ? named(waitingFocus) : undefined;
      again?.focus();
      if (again || !nowhere) waitingFocus = null;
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
