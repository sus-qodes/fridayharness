import { visible } from '../model/text.js';
import type { TauriCore } from '../platform/tauri-transport.js';
import { errorDetail } from '../shell/act.js';
import type { RecentProject } from '../shell/context.js';
import { productMark } from '../shell/mark.js';
import { button, h, replace } from '../ui/dom.js';
import { icon } from '../ui/svg.js';
import {
  desktopSetup,
  downloadButton,
  isSetupStep,
  type PcChecks,
  type PcPreferences,
  type SetupStep,
  type SetupView,
} from './setup.js';

/**
 * The desktop's project-free screen: PC setup until it is finished (setup.ts), then Home with Open
 * Folder and Recent Projects. The shell still owns folder picking and starting Friday. A project
 * shortcut opens its project without passing here, finished setup or not.
 */
export function desktopHome(core: TauriCore): HTMLElement {
  const content = h('section', { class: 'dt-home-content', aria: { labelledby: 'dt-home-title' } });
  const el = h('main', { class: 'dt-home' }, content);
  let view: 'loading' | 'setup' | 'home' = 'loading';
  let prefs: PcPreferences = { complete: false, disabled_connections: [] };
  let setup: SetupView | null = null;
  // This PC's last checks in this run, from setup or from Home's own "Check again".
  let checks: PcChecks | null = null;
  let checking = false;
  let recents: RecentProject[] | null = null;
  let opening = false;
  let error = '';

  function showSetup(start: SetupStep, focus = false): void {
    setup?.destroy();
    setup = desktopSetup(core, {
      prefs,
      start,
      onPrefs: (next) => {
        prefs = next;
      },
      onChecks: (next) => {
        checks = next;
      },
      onDone: () => showHome(true),
    });
    view = 'setup';
    error = '';
    render();
    if (focus) content.querySelector<HTMLElement>('h1')?.focus();
  }

  function showHome(focus = false): void {
    setup?.destroy();
    setup = null;
    view = 'home';
    error = '';
    render();
    if (focus) content.querySelector<HTMLElement>('h1')?.focus();
    void loadRecents();
  }

  async function loadRecents(): Promise<void> {
    try {
      recents = await core.invoke<RecentProject[]>('recent_projects');
    } catch (e) {
      error = errorDetail(e);
    }
    render();
  }

  async function recheck(): Promise<void> {
    if (checking) return;
    checking = true;
    render();
    try {
      checks = await core.invoke<PcChecks>('pc_setup_checks');
    } catch (e) {
      error = errorDetail(e);
    } finally {
      checking = false;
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

  function failed(detail: string): void {
    error = detail;
    render();
  }

  /** What setup found missing, with the same fix, until a check finds it fixed. */
  function fixes(c: PcChecks): HTMLElement | null {
    const rows: HTMLElement[] = [];
    const row = (label: string, detail: string, action?: HTMLButtonElement) =>
      h('li', { class: 'dt-home-row' }, h('div', null, h('strong', null, label), h('p', null, detail)), action);
    if (!c.friday_found) rows.push(row('Friday', 'Reinstall Friday to restore the desktop runtime.'));
    if (!c.node_supported)
      rows.push(
        row(
          'Node.js',
          'Install a supported Node.js release (22.18 through 26): Friday needs it to open a project.',
          downloadButton(core, 'node', 'Get Node.js', failed),
        ),
      );
    if (!c.git_version)
      rows.push(
        row('Git', 'Install Git for code indexing and task worktrees.', downloadButton(core, 'git', 'Get Git', failed)),
      );
    if (!rows.length) return null;
    return h(
      'section',
      { class: 'dt-home-panel', aria: { labelledby: 'dt-home-fixes' } },
      h('h2', { id: 'dt-home-fixes' }, 'Before you open a project'),
      h('ul', { class: 'dt-home-list' }, rows),
      button(checking ? 'Checking…' : 'Check again', () => void recheck(), { disabled: checking }),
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
        button('Review setup', () => showSetup('checks', true), { disabled: opening }),
      ),
      checks ? fixes(checks) : null,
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
    const active =
      document.activeElement instanceof HTMLElement && content.contains(document.activeElement)
        ? document.activeElement
        : null;
    const label = active ? (active.getAttribute('aria-label') ?? active.textContent) : null;
    el.dataset.view = view;
    replace(
      content,
      h(
        'header',
        { class: 'dt-home-header' },
        productMark(38),
        h(
          'h1',
          { id: 'dt-home-title', tabIndex: -1 },
          view === 'setup' ? (prefs.complete ? 'Review Friday’s setup' : 'Set up Friday on this PC') : 'Friday',
        ),
      ),
      view === 'setup' && setup ? setup.el : view === 'home' ? home() : h('p', { role: 'status' }, 'Loading Friday…'),
      error ? h('p', { class: 'dt-home-error', role: 'alert' }, error) : null,
    );
    // An element kept across the redraw (setup's) takes the keyboard back; Home's buttons are drawn
    // again, so the one with the same name takes it.
    if (active && content.contains(active)) active.focus();
    else if (label) {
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
      if (prefs.complete) showHome();
      else showSetup(isSetupStep(prefs.step) ? prefs.step : 'checks');
    },
    (e: unknown) => {
      showSetup('checks');
      error = errorDetail(e);
      render();
    },
  );
  return el;
}
