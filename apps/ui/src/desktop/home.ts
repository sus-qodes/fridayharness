import { visible } from '../model/text.js';
import type { TauriCore } from '../platform/tauri-transport.js';
import { errorDetail } from '../shell/act.js';
import type { RecentProject } from '../shell/context.js';
import { productMark } from '../shell/mark.js';
import { button, type Child, h, replace } from '../ui/dom.js';
import { type IconName, icon } from '../ui/svg.js';
import {
  desktopSetup,
  downloadButton,
  isSetupStep,
  type PcChecks,
  type PcPreferences,
  type SetupStart,
  type SetupView,
} from './setup.js';
import { setupArt } from './setup-art.js';

/**
 * The desktop's project-free screen: PC setup until it is finished (setup.ts), then Home with Open
 * folder and Recent projects. The shell still owns folder picking and starting Friday. A project
 * shortcut opens its project without passing here, finished setup or not.
 *
 * Two looks (docs/ONBOARDING.md "Visual references"). Setup is a light, rounded surface in two
 * halves: the words and the one main action on the left, Friday's own picture on the right, which
 * gives way on a narrow window. Home is dark like the Studio it opens into: a top bar where the
 * Studio's header sits, a sidebar, and the projects in the main area.
 */
export function desktopHome(core: TauriCore): HTMLElement {
  const content = h('section', { class: 'dt-home-content', aria: { labelledby: 'dt-home-title' } });
  const el = h('main', { class: 'dt-home' }, content);
  // Drawn once: the picture is the same on the summary and on every screen of setup.
  const art = h('aside', { class: 'dt-setup-art', aria: { hidden: true } }, setupArt());
  let view: 'loading' | 'setup' | 'home' = 'loading';
  let prefs: PcPreferences = { complete: false, disabled_connections: [] };
  let setup: SetupView | null = null;
  // This PC's last checks in this run, from setup or from Home's own "Refresh".
  let checks: PcChecks | null = null;
  let checking = false;
  let recents: RecentProject[] | null = null;
  let opening = false;
  let error = '';

  function showSetup(start: SetupStart, focus = false): void {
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
          'Install a supported Node.js release (22.18 through 26). Friday needs it to open a project.',
          downloadButton(core, 'node', 'Install Node.js', failed),
        ),
      );
    if (!c.git_version)
      rows.push(
        row(
          'Git',
          'Install Git for code indexing and task worktrees.',
          downloadButton(core, 'git', 'Install Git', failed),
        ),
      );
    if (!rows.length) return null;
    return h(
      'section',
      { class: 'dt-home-panel', aria: { labelledby: 'dt-home-fixes' } },
      h('h2', { id: 'dt-home-fixes' }, 'Before you open a project'),
      h('ul', { class: 'dt-home-list' }, rows),
      button(checking ? 'Checking…' : 'Refresh', () => void recheck(), { disabled: checking }),
    );
  }

  /** One entry of the sidebar: a quiet button with its icon, never the main action. */
  function sideItem(name: IconName, label: string, run: () => void, current = false): HTMLButtonElement {
    return button([icon(name), label], run, {
      class: ['dt-home-item', current && 'on'],
      disabled: opening,
      ...(current ? { aria: { current: 'page' } } : {}),
    });
  }

  function sideGroup(label: string, ...items: HTMLElement[]): HTMLElement {
    return h(
      'div',
      { class: 'dt-home-group', role: 'group', aria: { label } },
      h('p', { class: 'dt-home-group-name', aria: { hidden: true } }, label),
      ...items,
    );
  }

  function recentList(): HTMLElement {
    if (!recents)
      return h('p', { role: 'status' }, error ? 'Couldn’t load recent projects.' : 'Loading recent projects…');
    if (!recents.length) return h('p', null, 'No recent projects yet. Folders you open appear here.');
    return h(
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
              project.missing
                ? h('span', { class: 'dt-home-project-state' }, 'Folder not found')
                : project.running
                  ? h('span', { class: 'dt-home-project-state', dataset: { state: 'running' } }, 'Running')
                  : null,
            ],
            () => void open(project.root),
            { class: 'dt-home-recent', disabled: opening || project.missing },
          ),
        ),
      ),
    );
  }

  /**
   * What opening a folder leads to, for a person who has opened none yet (2026-12-10): Home was
   * one button and an empty list, and said nothing of what the button starts.
   */
  function firstSteps(): HTMLElement | null {
    if (!recents || recents.length) return null;
    const step = (title: string, detail: string) =>
      h('li', { class: 'dt-home-step' }, h('div', null, h('strong', null, title), h('p', null, detail)));
    return h(
      'section',
      { class: 'dt-home-panel', aria: { labelledby: 'dt-home-steps' } },
      h('h2', { id: 'dt-home-steps' }, 'How Friday works'),
      h(
        'ol',
        { class: 'dt-home-list dt-home-steps' },
        step('Open a folder', 'Friday asks before it creates its two settings files in the folder.'),
        step(
          'Ask, Do or Plan in Chat',
          'Ask reads and answers. Do makes one change. Plan splits a goal into tasks you approve first.',
        ),
        step(
          'Review and merge',
          'By default, agents change files in a Git worktree on a separate branch. Your branch changes only when you merge.',
        ),
      ),
      h(
        'p',
        { class: 'dt-home-steps-note' },
        'A folder without Git works for Ask. For Do and Plan, Friday offers to initialize a Git repository.',
      ),
    );
  }

  /** Home: the top bar where the Studio's header sits, the sidebar, and the projects. */
  function home(): Child[] {
    return [
      h(
        'header',
        { class: 'dt-home-bar' },
        h('div', { class: 'dt-home-brand' }, productMark(22), h('h1', { id: 'dt-home-title', tabIndex: -1 }, 'Friday')),
        h('span', { class: 'dt-home-bar-note' }, 'No project open'),
      ),
      h(
        'div',
        { class: 'dt-home-frame' },
        h(
          'nav',
          { class: 'dt-home-side', aria: { label: 'Home' } },
          sideGroup(
            'Projects',
            sideItem(
              'file',
              'Recent projects',
              () => content.querySelector<HTMLElement>('#dt-home-recents')?.focus(),
              true,
            ),
          ),
          sideGroup(
            'Setup',
            sideItem('gear', 'Review setup', () => showSetup('summary', true)),
            sideItem('rework', 'Rescan agents', () => showSetup('connections', true)),
          ),
        ),
        h(
          'div',
          { class: 'dt-home-main' },
          h(
            'section',
            { class: 'dt-home-hero', aria: { labelledby: 'dt-home-open-title' } },
            h(
              'div',
              null,
              h('h2', { id: 'dt-home-open-title' }, 'Open a project'),
              h('p', null, 'Choose a project folder. Friday sets it up and opens Chat.'),
            ),
            button('Open folder…', () => void open(), { class: 'btn btn-primary dt-home-open', disabled: opening }),
          ),
          // Beside the action that failed: opening a folder, a recent project, a download.
          error ? h('p', { class: 'dt-home-error', role: 'alert' }, error) : null,
          checks ? fixes(checks) : null,
          firstSteps(),
          h(
            'section',
            { class: 'dt-home-panel', aria: { labelledby: 'dt-home-recents' } },
            h('h2', { id: 'dt-home-recents', tabIndex: -1 }, 'Recent projects'),
            recentList(),
          ),
        ),
      ),
    ];
  }

  function render(): void {
    const active =
      document.activeElement instanceof HTMLElement && content.contains(document.activeElement)
        ? document.activeElement
        : null;
    const label = active ? (active.getAttribute('aria-label') ?? active.textContent) : null;
    el.dataset.view = view;
    if (view === 'setup' && setup) {
      // Setup draws its own heading and actions; this only frames it beside the picture.
      replace(
        content,
        h(
          'div',
          { class: 'dt-setup-pane' },
          error ? h('p', { class: 'dt-home-error', role: 'alert' }, error) : null,
          setup.el,
        ),
        art,
      );
    } else if (view === 'home') {
      replace(content, home());
    } else {
      replace(
        content,
        h(
          'div',
          { class: 'dt-home-loading' },
          productMark(38),
          h('h1', { id: 'dt-home-title', tabIndex: -1 }, 'Friday'),
          h('p', { role: 'status' }, 'Loading Friday…'),
        ),
      );
    }
    // An element kept across the redraw (setup's) takes the keyboard back; Home's buttons are drawn
    // again, so the one with the same name takes it.
    if (active && content.contains(active)) active.focus();
    else if (label) {
      // The same kind of element: a sidebar entry and the heading it leads to can share their words.
      const target = [
        ...content.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), h1, h2[tabindex]'),
      ].find(
        (item) => item.tagName === active?.tagName && (item.getAttribute('aria-label') ?? item.textContent) === label,
      );
      target?.focus();
    }
  }

  render();
  void core.invoke<PcPreferences>('pc_setup_preferences').then(
    (stored) => {
      prefs = stored ?? prefs;
      if (prefs.complete) showHome();
      // An unfinished setup resumes at the screen it reached; one that reached none opens the summary.
      else showSetup(isSetupStep(prefs.step) ? prefs.step : 'summary');
    },
    (e: unknown) => {
      showSetup('summary');
      error = errorDetail(e);
      render();
    },
  );
  return el;
}
