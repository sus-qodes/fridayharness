import type { BrainCatalogEntry, BrainChoice, WorkerRoutingPreview } from '@friday/protocol';
import { visible } from '../model/text.js';
import { brainPicker } from '../panels/brain-picker.js';
import { workerPreferences } from '../panels/worker-preferences.js';
import type { TauriCore } from '../platform/tauri-transport.js';
import { errorDetail } from '../shell/act.js';
import type { RecentProject } from '../shell/context.js';
import { productMark } from '../shell/mark.js';
import { button, h, replace } from '../ui/dom.js';
import { icon } from '../ui/svg.js';

interface PcPreferences {
  complete: boolean;
  disabled_connections: string[];
}

interface PcChecks {
  friday_found: boolean;
  node_version: string | null;
  node_supported: boolean;
  git_version: string | null;
  storage_writable: boolean;
  storage_free_bytes: number | null;
}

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

/** The desktop's project-free screen. The shell still owns folder picking and starting Friday. */
export function desktopHome(core: TauriCore): HTMLElement {
  const content = h('section', { class: 'dt-home-content', aria: { labelledby: 'dt-home-title' } });
  const el = h('main', { class: 'dt-home' }, content);
  let view: 'loading' | 'setup' | 'home' = 'loading';
  let prefs: PcPreferences = { complete: false, disabled_connections: [] };
  let checks: PcChecks | null = null;
  let connections: Connection[] = [];
  let brainModels: BrainCatalogEntry[] = [];
  let brain: BrainChoice | null = null;
  type Inventory = {
    connections: Connection[];
    models?: BrainCatalogEntry[];
    brain?: BrainChoice | null;
    workers?: WorkerRoutingPreview[];
    worker_models?: { id: string; vendors: string[] }[];
  };
  let workers: WorkerRoutingPreview[] = [];
  let workerModels: NonNullable<Inventory['worker_models']> = [];
  let recents: RecentProject[] | null = null;
  let scanning = false;
  let saving = false;
  let opening = false;
  let error = '';
  let scanError = '';

  function changeView(next: 'setup' | 'home', focus = false): void {
    view = next;
    error = '';
    render();
    if (focus) content.querySelector<HTMLElement>('h1')?.focus();
    if (view === 'setup') void scan();
    if (view === 'home') void loadRecents();
  }

  async function loadRecents(): Promise<void> {
    try {
      recents = await core.invoke<RecentProject[]>('recent_projects');
    } catch (e) {
      error = errorDetail(e);
    }
    render();
  }

  async function scan(): Promise<void> {
    if (scanning) return;
    scanning = true;
    scanError = '';
    render();
    try {
      checks = await core.invoke<PcChecks>('pc_setup_checks');
      render();
      const inventory: Inventory =
        checks.friday_found && checks.node_supported
          ? await core.invoke<Inventory>('pc_setup_connections')
          : { connections: [] };
      connections = inventory.connections;
      brainModels = inventory.models ?? [];
      brain = inventory.brain ?? null;
      workers = inventory.workers ?? [];
      workerModels = inventory.worker_models ?? [];
    } catch (e) {
      scanError = errorDetail(e);
    } finally {
      scanning = false;
      render();
    }
  }

  async function save(next: PcPreferences, goHome = false): Promise<void> {
    if (saving) return;
    saving = true;
    error = '';
    render();
    try {
      await core.invoke('save_pc_setup_preferences', { prefs: next });
      prefs = next;
      if (goHome) changeView('home', true);
      else if (!scanning && brainModels.length) void scan();
    } catch (e) {
      if (goHome) changeView('home', true);
      error = errorDetail(e);
    } finally {
      saving = false;
      render();
    }
  }

  async function saveBrain(choice: BrainChoice): Promise<boolean> {
    try {
      await core.invoke('save_pc_brain', { ...choice });
      brain = choice;
      error = '';
      return true;
    } catch (e) {
      error = errorDetail(e);
      return false;
    } finally {
      render();
    }
  }

  async function open(root?: string): Promise<void> {
    if (opening) return;
    opening = true;
    error = '';
    render();
    try {
      if (root) await core.invoke('open_recent_project', { root });
      else await core.invoke('choose_project_folder');
    } catch (e) {
      error = errorDetail(e);
    } finally {
      opening = false;
      render();
    }
  }

  function download(tool: 'git' | 'node', label: string): HTMLButtonElement {
    return button(label, () => {
      void core.invoke('pc_setup_download', { tool }).catch((e: unknown) => {
        error = errorDetail(e);
        render();
      });
    });
  }

  function checkList(c: PcChecks): HTMLElement {
    const row = (label: string, detail: string, action?: HTMLButtonElement) =>
      h('li', { class: 'dt-home-row' }, h('div', null, h('strong', null, label), h('p', null, detail)), action);
    const free = c.storage_free_bytes;
    const storageSpace =
      free === null ? '' : ` ${(free / 1024 ** 3).toLocaleString(undefined, { maximumFractionDigits: 2 })} GB free.`;
    return h(
      'ul',
      { class: 'dt-home-list' },
      row('Friday', c.friday_found ? 'Installation found.' : 'Reinstall Friday to restore the desktop runtime.'),
      row(
        'Node.js',
        c.node_supported && c.node_version
          ? c.node_version
          : 'Install a supported Node.js release (22.18 through 26) to open projects and find tools.',
        c.node_supported ? undefined : download('node', 'Get Node.js'),
      ),
      row(
        'Git',
        c.git_version ?? 'Install Git for code indexing and task worktrees.',
        c.git_version ? undefined : download('git', 'Get Git'),
      ),
      row(
        'Local storage',
        (c.storage_writable
          ? free === 0
            ? 'Free space for Friday’s local data.'
            : 'Friday can save local data.'
          : 'Make Friday’s local data folder writable, then check again.') + storageSpace,
      ),
    );
  }

  function toolRow(tool: Connection): HTMLElement {
    const enabled = !prefs.disabled_connections.includes(tool.id);
    const toggle =
      tool.status === 'ready'
        ? h(
            'label',
            { class: 'dt-home-toggle' },
            h('input', {
              type: 'checkbox',
              checked: enabled,
              disabled: saving,
              aria: { label: `Enable ${tool.label}` },
              on: {
                change: () =>
                  void save({
                    ...prefs,
                    disabled_connections: enabled
                      ? [...prefs.disabled_connections, tool.id]
                      : prefs.disabled_connections.filter((id) => id !== tool.id),
                  }),
              },
            }),
            'Enable',
          )
        : null;
    return h(
      'li',
      { class: 'dt-home-row' },
      h('div', null, h('strong', null, tool.label), h('p', null, tool.detail)),
      h('span', { class: 'dt-home-status', dataset: { status: tool.status } }, CONNECTION_STATUS[tool.status]),
      toggle,
    );
  }

  function setup(): HTMLElement {
    const found = connections.filter((c) => c.status !== 'missing');
    const missing = connections.filter((c) => c.status === 'missing');
    const recommendation = brainModels.find((entry) => entry.connections.some((item) => item.ready));
    const preferredConnection = recommendation?.connections.find((item) => item.ready);
    return h(
      'div',
      { class: 'dt-home-setup' },
      h(
        'div',
        { class: 'dt-home-sections' },
        h(
          'section',
          { class: 'dt-home-panel' },
          h('h2', null, 'System requirements'),
          checks
            ? checkList(checks)
            : h('p', { role: 'status' }, scanning ? 'Checking this PC…' : 'Checks are unavailable.'),
        ),
        h(
          'section',
          { class: 'dt-home-panel' },
          h('h2', null, 'Coding tools'),
          h(
            'p',
            { role: 'status' },
            scanning
              ? 'Looking for tools and existing sign-ins…'
              : found.length
                ? 'Ready connections are enabled by default.'
                : 'You can open a project and connect a tool later.',
          ),
          scanError ? h('p', { role: 'alert' }, scanError) : null,
          found.length ? h('ul', { class: 'dt-home-list' }, found.map(toolRow)) : null,
          missing.length
            ? h(
                'details',
                { class: 'dt-home-missing' },
                h('summary', null, 'Tools you can install'),
                h('ul', { class: 'dt-home-list' }, missing.map(toolRow)),
              )
            : null,
        ),
      ),
      brainModels.length
        ? h(
            'section',
            { class: 'dt-home-panel' },
            h('h2', null, 'Friday’s brain'),
            brainPicker(brainModels, brain, async (choice) => {
              await saveBrain(choice);
            }),
          )
        : null,
      workers.length
        ? h(
            'details',
            { class: 'dt-home-panel' },
            h('summary', null, 'Worker recommendations'),
            h('p', null, 'Friday uses these recommendations when you leave model and effort on Automatic.'),
            workerPreferences(workers, workerModels, async (role, preference) => {
              try {
                const result = await core.invoke<Inventory>('save_pc_worker', { role, ...preference });
                workers = result.workers ?? workers;
                error = '';
              } catch (e) {
                error = errorDetail(e);
              }
              const panel = el.querySelector<HTMLDetailsElement>('details:has(.pn-worker-preference)');
              render();
              if (panel?.open) {
                const next = el.querySelector<HTMLDetailsElement>('details:has(.pn-worker-preference)');
                if (next) next.open = true;
              }
            }),
          )
        : null,
      h(
        'div',
        { class: 'dt-home-actions' },
        button('Check again', () => void scan(), { disabled: scanning }),
        recommendation && preferredConnection && !brain
          ? button(
              'Use recommended setup',
              () => {
                void (async () => {
                  if (saving) return;
                  saving = true;
                  render();
                  const saved = await saveBrain({
                    model: recommendation.model,
                    provider: preferredConnection.provider,
                  });
                  saving = false;
                  if (saved) await save({ ...prefs, complete: true }, true);
                  else render();
                })();
              },
              { disabled: scanning || saving },
            )
          : null,
        button('Continue to Home', () => void save({ ...prefs, complete: true }, true), {
          class: 'btn btn-primary',
          disabled: saving,
        }),
      ),
    );
  }

  function home(): HTMLElement {
    return h(
      'div',
      { class: 'dt-home-projects' },
      h(
        'div',
        { class: 'dt-home-actions' },
        button('Open Folder', () => void open(), { class: 'btn btn-primary', disabled: opening }),
        button('PC setup', () => changeView('setup', true), { disabled: opening }),
      ),
      h(
        'section',
        { class: 'dt-home-panel' },
        h('h2', null, 'Recent Projects'),
        !recents
          ? h('p', { role: 'status' }, error ? 'Recent projects are unavailable.' : 'Loading recent projects…')
          : recents.length === 0
            ? h('p', null, 'Folders you open will appear here.')
            : h(
                'ul',
                { class: 'dt-home-list' },
                recents.map((project) =>
                  h(
                    'li',
                    null,
                    button(
                      [
                        icon('file'),
                        h(
                          'span',
                          { class: 'dt-home-project-name' },
                          h('strong', null, visible(project.name || project.root)),
                          h('small', null, visible(project.root)),
                        ),
                        project.missing ? 'Folder unavailable' : project.running ? 'Running' : null,
                      ],
                      () => void open(project.root),
                      { class: 'dt-home-recent', disabled: opening || project.missing },
                    ),
                  ),
                ),
              ),
      ),
    );
  }

  function render(): void {
    const active = document.activeElement;
    const label = content.contains(active) ? (active?.getAttribute('aria-label') ?? active?.textContent) : null;
    replace(
      content,
      h(
        'header',
        { class: 'dt-home-header' },
        productMark(38),
        h('h1', { id: 'dt-home-title', tabIndex: -1 }, view === 'setup' ? 'Set up Friday on this PC' : 'Friday'),
      ),
      view === 'setup' ? setup() : view === 'home' ? home() : h('p', { role: 'status' }, 'Loading Friday…'),
      error ? h('p', { class: 'dt-home-error', role: 'alert' }, error) : null,
    );
    if (label) {
      const target = [...content.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), h1')].find(
        (item) => (item.getAttribute('aria-label') ?? item.textContent) === label,
      );
      target?.focus();
    }
  }

  render();
  void core.invoke<PcPreferences>('pc_setup_preferences').then(
    (stored) => {
      prefs = stored ?? prefs;
      changeView(prefs.complete ? 'home' : 'setup');
    },
    (e: unknown) => {
      changeView('setup');
      error = errorDetail(e);
      render();
    },
  );
  return el;
}
