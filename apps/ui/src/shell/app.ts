/**
 * The application shell (plan §4.2 boot, §7.1, FD-05, FD-08): it signs the page in, builds the one
 * `AppContext` every area works against, mounts the layout and starts the sync engine.
 *
 * Boot in a browser, in this order:
 * 1. the service-worker guard: a leftover worker is removed and nothing else happens;
 * 2. the session: `#code=` is cleared from the address first, then exchanged; otherwise this tab's
 *    own session from `sessionStorage`; without one, the login screen;
 * 3. the API client over HTTP for the session's project, the store with the saved preferences
 *    (this origin's, then the daemon's copy laid over them), the dispatcher and the sync engine;
 * 4. the context (toasts, confirm, `act`, reactions, refresh, the browser platform, the keyboard,
 *    the registry), every area's `register`, then the layout: header, banners, connection strip,
 *    the Studio, the Chat, the decisions rail, the dock, the palette, the in-page Notch, drawers,
 *    modals, toasts; then every area's `start` (sound, notifier), then the sync engine.
 *
 * Three views share the stage (2026-12-05): the Canvas (the board with its dock and its rail), the
 * Chat (the project's conversations) and Settings. A project opens into the Chat (`initialView`),
 * or into the work view it was left in on this computer; the store itself starts on the canvas.
 * *Waiting for you* stands beside the board, and beside a conversation once the header's count is
 * pressed there: its rows link into the conversations, so nobody is sent to the board to find them.
 *
 * A session that ends (401) clears it from the tab and shows the login screen. `createAppContext`
 * and `mountShell` are also what the desktop entry uses with its own transport.
 */
import { FridayApi } from '../api/client.js';
import { lastView, mountChat, rememberView } from '../chat/index.js';
import { mountProjectSetupNotice } from '../drawers/project-setup.js';
import { decisionItems } from '../governance/tray.js';
import { createMascotStage } from '../mascot/stage.js';
import { feedbackSheet } from '../panels/feedback-sheet.js';
import { mountSettingsHub } from '../panels/settings-hub.js';
import { browserPlatform } from '../platform/browser-platform.js';
import { HttpTransport } from '../platform/http-transport.js';
import {
  clearSession,
  exchangeCode,
  readSession,
  type StoredSession,
  takeLoginCode,
  writeSession,
} from '../platform/session.js';
import { guardServiceWorkers } from '../platform/sw-guard.js';
import { AuthError, OfflineError } from '../platform/transport.js';
import { loadPrefs, startPrefsSync, watchPrefs } from '../store/prefs.js';
import { createStore, type FridayStore, type ReactionKind, type StudioView } from '../store/state.js';
import { Dispatcher } from '../sync/dispatcher.js';
import { SyncEngine, UNREACHABLE_MESSAGE } from '../sync/sync-engine.js';
import { startOnboardingTour, type TourHandle } from '../tour/onboarding.js';
import { createSpotlight } from '../tour/spotlight.js';
import { button, h, setText } from '../ui/dom.js';
import { Keyboard } from '../ui/keys.js';
import { icon } from '../ui/svg.js';
import { errorDetail, makeAct } from './act.js';
import { mountBanners, mountChecklist } from './banners.js';
import { type ConfirmHost, createConfirmHost } from './confirm.js';
import { mountConnectionStrip } from './connection.js';
import {
  type AppContext,
  type Component,
  type ConfirmOptions,
  leaveSettings,
  openDrawer,
  openModal,
  type Platform,
  Registry,
  type Toast,
  workViewOf,
} from './context.js';
import { mountDrawerHost } from './drawer-host.js';
import { mountHeader } from './header.js';
import { focusQuietly, LayerStack } from './layers.js';
import { type LoginReason, type LoginScreenOptions, loginScreen } from './login-screen.js';
import { mountModalHost } from './modal-host.js';
import { createToastHost, type ToastHost } from './toast.js';

/**
 * What the shell lends the areas it mounts. The header's *Waiting for you* count and the browser
 * pill's *N waiting* chip are two doors to one place, so they share one function (plan §7.5).
 */
export interface ShellHooks {
  /**
   * Shows the *Waiting for you* rail, scrolled to its top and given the keyboard: beside the board,
   * or beside the conversation when the Chat is the work view in use.
   */
  onShowWaiting: () => void;
}

/** What the areas contribute; `main.ts` (and the desktop entry) fill it in. */
export interface AreaSet {
  /** Each registers its drawers, modals and palette commands. */
  register: ((ctx: AppContext) => void)[];
  /** The Studio canvas: the main area. */
  studio: (ctx: AppContext, container: HTMLElement) => Component;
  /** The Chat view; left out, the shell mounts the project's conversations (`chat/index.ts`). */
  chat?: (ctx: AppContext, container: HTMLElement) => Component;
  /** The dock, at the bottom of the Studio. */
  dock: (ctx: AppContext, container: HTMLElement) => Component;
  /** The command palette (an overlay). */
  palette: (ctx: AppContext, container: HTMLElement) => Component;
  /** The decisions tray: the right rail. */
  tray: (ctx: AppContext, container: HTMLElement, opts?: { onCollapse?: () => void }) => Component;
  /**
   * The in-page Notch at the top centre (browser only; the desktop's Studio window draws none). It
   * gets the shell's hooks, so its *N waiting* chip shows the rail through the same function as the
   * header's count.
   */
  notch?: (ctx: AppContext, container: HTMLElement, hooks: ShellHooks) => Component;
  /** The getting-started checklist, shown under the header until dismissed. */
  gettingStarted?: (ctx: AppContext) => Component;
  /** Background services (sound, notifier); each returns the function that stops it. */
  start?: ((ctx: AppContext) => () => void)[];
}

/** The shell's own hosts, made before the context so its `toast` and `confirm` can use them. */
export interface ShellServices {
  readonly layers: LayerStack;
  readonly toasts: ToastHost;
  readonly confirms: ConfirmHost;
}

export function createShellServices(keys: Keyboard, doc: Document = document): ShellServices {
  const layers = new LayerStack(keys, doc);
  return { layers, toasts: createToastHost(), confirms: createConfirmHost(layers) };
}

export interface AppContextOptions {
  store: FridayStore;
  api: FridayApi;
  keys: Keyboard;
  platform: Platform;
  toast: (t: Toast) => void;
  confirm: (o: ConfirmOptions) => Promise<boolean>;
  /** A reaction the interface started itself (the dispatcher's `react`). */
  react: (kind: ReactionKind, label?: string) => void;
  /** Re-reads the snapshot now (the sync engine's `refresh`). */
  refresh: () => void;
  registry?: Registry;
  now?: () => number;
}

/** The context every area receives. Its `toast` never throws; `act` reports failures as toasts. */
export function createAppContext(o: AppContextOptions): AppContext {
  const toast = (t: Toast): void => {
    try {
      o.toast(t);
    } catch {
      // A message that cannot be shown must not break the action that wanted to show it.
    }
  };
  return {
    store: o.store,
    api: o.api,
    keys: o.keys,
    platform: o.platform,
    registry: o.registry ?? new Registry(),
    toast,
    confirm: o.confirm,
    act: makeAct(toast),
    react: o.react,
    refresh: o.refresh,
    now: o.now ?? (() => Date.now()),
  };
}

export type ShellRegion =
  | 'top'
  | 'stage'
  | 'studio'
  | 'chat'
  | 'notch'
  | 'dock'
  | 'rail'
  | 'palette'
  | 'overlays'
  | 'settingsHub';

export interface ShellOptions {
  /** The connection strip's "Try again" (the sync engine's `retry`). */
  onRetry?: () => void;
  /** The strip's words and button once Friday stopped, where the app starts it itself (`StripOptions.stopped`). */
  stopped?: { message: string; action: string };
  /** Reloads the page (the stale-page banner). */
  reload?: () => void;
  /** Draws the in-page Notch when `areas.notch` is given (default true). */
  notch?: boolean;
  /**
   * The view a project opens into (the boot passes `chat`). The work view this project was left in
   * on this computer comes first. Left out, the view is the store's own (the canvas) and nothing is
   * remembered: the shell of a unit test.
   */
  initialView?: StudioView;
  /**
   * Where the Chat's memory of this project is kept (the open conversation, the drafts, the last
   * view). Left out, the page's `localStorage`; null keeps it for as long as the page lives.
   */
  storage?: Storage | null;
}

export interface ShellHandle extends Component {
  /** The layout's containers (tests, and the desktop entry). */
  readonly regions: Readonly<Record<ShellRegion, HTMLElement>>;
}

/**
 * Registers every area and mounts the layout into `root`, then runs the areas' `start`. It does
 * not start the sync engine: the caller does, once the shell is up.
 */
export function mountShell(
  ctx: AppContext,
  services: ShellServices,
  root: HTMLElement,
  areas: AreaSet,
  opts: ShellOptions = {},
): ShellHandle {
  const components: Component[] = [];
  const stops: (() => void)[] = [];
  const failed = (what: string, e: unknown): void => {
    ctx.toast({ kind: 'error', text: `${what} could not start`, detail: errorDetail(e), timeoutMs: 0 });
  };

  for (const register of areas.register) {
    try {
      register(ctx);
    } catch (e) {
      failed('A part of the interface', e);
    }
  }

  const top = h('div', { class: 'sh-top' });
  const studio = h('div', { class: 'sh-studio' });
  const notch = h('div', { class: 'sh-notch-layer' });
  const dock = h('div', { class: 'sh-dock-layer' });
  const chat = h('div', { class: ['sh-chat', 'ch-region'], hidden: true });
  const settingsHub = h('div', { class: 'sh-settings-hub' });
  const stage = h('div', { class: 'sh-stage' }, studio, chat, settingsHub, notch, dock);
  const rail = h('aside', { class: ['sh-rail', 'scroll'], tabIndex: -1, aria: { label: 'Waiting for you' } });
  const main = h('div', { class: 'sh-main' }, stage, rail);
  const palette = h('div', { class: 'sh-palette-layer' });
  const overlays = h('div', { class: 'sh-overlays' }, palette, services.confirms.el, services.toasts.el);
  const app = h('div', { class: 'sh-app' }, top, main, overlays);
  root.append(app);

  const expandBadge = h('span', { class: 'badge badge-warn gv-tray-count' }, '0');
  expandBadge.hidden = true;
  let railCollapsed = false;
  try {
    railCollapsed = localStorage.getItem('friday.rail.collapsed') === 'true';
  } catch {}

  const expandBtn = button(
    [icon('chevronLeft', 14), h('span', null, 'Waiting for you'), expandBadge],
    () => setRailCollapsed(false),
    {
      class: 'sh-rail-expand-btn',
      ariaLabel: 'Expand Waiting for you panel',
      title: 'Expand Waiting for you panel (Ctrl+\\)',
    },
  );
  expandBtn.style.display = 'none';
  stage.appendChild(expandBtn);

  // Beside a conversation the list shows only once it was asked for (the header's count), and
  // until it is closed there; the Chat's own list already marks the conversations that wait.
  let waitingInChat = false;

  function setWaitingInChat(open: boolean): void {
    if (waitingInChat === open) return;
    waitingInChat = open;
    renderView();
  }

  function setRailCollapsed(collapsed: boolean): void {
    railCollapsed = collapsed;
    // Folded away beside the board only: beside a conversation the list is open or not there.
    rail.classList.toggle('sh-rail-collapsed', collapsed && ctx.store.select('ui').activeView !== 'chat');
    // The rail stands beside the board only: the button that brings it back does too.
    const onCanvas = ctx.store.select('ui').activeView === 'canvas';
    expandBtn.style.display = collapsed && onCanvas ? 'inline-flex' : 'none';
    try {
      localStorage.setItem('friday.rail.collapsed', String(collapsed));
    } catch {}
    if (!collapsed) {
      focusQuietly(rail);
    }
  }

  function updateExpandBadge(): void {
    const board = ctx.store.select('board');
    const items = decisionItems(board, Date.now());
    setText(expandBadge, String(items.length));
    expandBadge.hidden = items.length === 0;
  }
  stops.push(ctx.store.subscribe('board', () => updateExpandBadge()));
  updateExpandBadge();

  function mount(what: string, container: HTMLElement, make: () => Component, before?: Node | null): void {
    try {
      const c = make();
      components.push(c);
      if (!container.contains(c.el)) container.insertBefore(c.el, before ?? null);
    } catch (e) {
      failed(what, e);
    }
  }

  // One way to the rail for every door that promises it: the header's count and the pill's chip.
  // A collapsed rail is opened first.
  const hooks: ShellHooks = {
    onShowWaiting: () => {
      const ui = ctx.store.select('ui');
      // From Settings the list shows beside the work view the person came from.
      const work = workViewOf(ui);
      if (work === 'chat') {
        // The person stays in the conversation: the list opens beside it (2026-12-05; before, the
        // count threw them onto the board).
        if (ui.activeView !== 'chat') ctx.store.patch('ui', { activeView: 'chat' });
        setWaitingInChat(true);
      } else {
        if (ui.activeView !== 'canvas') ctx.store.patch('ui', { activeView: 'canvas' });
        if (railCollapsed) {
          setRailCollapsed(false);
        }
      }
      rail.scrollTop = 0;
      focusQuietly(rail);
    },
  };

  mount('The header', top, () => mountHeader(ctx, { onShowWaiting: hooks.onShowWaiting }));
  mount('The banners', top, () => mountBanners(ctx, { reload: opts.reload }));
  mount('The connection strip', top, () =>
    mountConnectionStrip(ctx.store, { onRetry: opts.onRetry, ...(opts.stopped ? { stopped: opts.stopped } : {}) }),
  );
  if (ctx.registry.drawers.has('project-setup')) mount('Project setup', top, () => mountProjectSetupNotice(ctx));
  mount('The Studio', studio, () => areas.studio(ctx, studio));
  mount('The Chat', chat, () =>
    areas.chat
      ? areas.chat(ctx, chat)
      : mountChat(ctx, chat, opts.storage === undefined ? {} : { storage: opts.storage }),
  );
  mount('The Settings Hub', settingsHub, () => mountSettingsHub(ctx));
  mount('The decisions', rail, () =>
    areas.tray(ctx, rail, {
      // Beside a conversation the button closes the list; beside the board it folds the rail away.
      onCollapse: () => {
        if (ctx.store.select('ui').activeView === 'chat') setWaitingInChat(false);
        else setRailCollapsed(true);
      },
    }),
  );
  const checklistArea = areas.gettingStarted;
  if (checklistArea) mount('Getting started', rail, () => mountChecklist(ctx, checklistArea));
  mount('The dock', dock, () => areas.dock(ctx, dock));
  mount('The palette', palette, () => areas.palette(ctx, palette));
  const notchArea = areas.notch;
  if (notchArea && opts.notch !== false) mount('The Notch', notch, () => notchArea(ctx, notch, hooks));
  // Drawers and modals sit under the confirm dialogs and the toasts.
  ctx.registry.modal('feedback', (c, _r, close) => feedbackSheet(c, close));
  mount('The drawers', overlays, () => mountDrawerHost(ctx, services.layers), services.confirms.el);
  mount('The dialogs', overlays, () => mountModalHost(ctx, services.layers), services.confirms.el);
  // The onboarding tour (plan §7.10): Friday walks first-time users through the loop. The
  // spotlight dims under the stage, and both sit above the drawers.
  // It is a tour of the board: every stop points at the dock, the canvas or the rail. A project
  // that opens into the Chat hides those, so the tour starts the first time the board shows
  // (2026-12-05); it pointed at nothing otherwise.
  let tour: TourHandle | null = null;
  let startTour: (() => void) | null = null;
  mount(
    'The tour',
    overlays,
    () => {
      const spotlight = createSpotlight();
      const stage = createMascotStage(ctx, { size: 72 });
      startTour = () => {
        startTour = null;
        tour = startOnboardingTour(ctx, { stage, spotlight });
      };
      const wrap = h('div', { class: 'sh-tour' });
      wrap.append(spotlight.el, stage.el);
      return {
        el: wrap,
        destroy() {
          startTour = null;
          tour?.destroy();
          tour = null;
        },
      };
    },
    services.confirms.el,
  );

  /** The shortcut: beside a conversation it opens and closes the list, beside the board it folds the rail. */
  function toggleRail(): void {
    if (ctx.store.select('ui').activeView === 'chat') setWaitingInChat(!waitingInChat);
    else setRailCollapsed(!railCollapsed);
  }

  let popSettingsKeys: (() => void) | null = null;
  const popGlobalKeys = ctx.keys.push({
    name: 'shell-view',
    bindings: [
      {
        key: ',',
        ctrl: true,
        run: () => {
          // Leaving Settings returns to the view the person came from, the Chat or the board.
          if (ctx.store.select('ui').activeView === 'settings') leaveSettings(ctx);
          else openDrawer(ctx, { kind: 'settings' });
        },
        description: 'Toggle Settings Hub',
      },
      {
        key: '\\',
        ctrl: true,
        run: () => toggleRail(),
        description: 'Toggle Waiting for you panel',
      },
      {
        key: 'b',
        ctrl: true,
        run: () => toggleRail(),
        description: 'Toggle Waiting for you panel',
      },
      {
        key: '/',
        ctrl: true,
        run: () => {
          openModal(ctx, { kind: 'feedback' });
        },
        description: 'Open Friday Oversight & Feedback sheet',
      },
    ],
  });
  stops.push(popGlobalKeys);

  // A task or a goal picked while Settings is showing (the palette's result, a notice) is shown
  // where it is: on the board. The selection at the time Settings opened does not count. Picked
  // while the Chat shows, the Chat stays when the same action opens a drawer or a dialog for it:
  // that shows over the conversation. A pick that opens nothing (a goal from the palette, a notice
  // about a task) would change nothing a person can see there, so the board is shown for it too.
  let selectionSeen = ctx.store.select('ui').selectedTaskId ?? null;
  let selectionOver = false;
  const opened = (ui: { drawer?: unknown; modal?: unknown }): string =>
    JSON.stringify([ui.drawer ?? null, ui.modal ?? null]);
  stops.push(
    ctx.store.subscribe('ui', (ui) => {
      const selected = ui.selectedTaskId ?? null;
      if (selected === selectionSeen) return;
      selectionSeen = selected;
      if (!selected) return;
      if (ui.activeView === 'settings') ctx.store.patch('ui', { activeView: 'canvas' });
      if (ui.activeView !== 'chat') return;
      // Looked at once the action that picked it is over: what it opens, it opens right after.
      const before = opened(ui);
      queueMicrotask(() => {
        const now = ctx.store.select('ui');
        if (selectionOver || now.activeView !== 'chat' || (now.selectedTaskId ?? null) !== selected) return;
        if (opened(now) === before) ctx.store.patch('ui', { activeView: 'canvas' });
      });
    }),
    () => {
      selectionOver = true;
    },
  );

  // The work view in use is remembered per project on this computer, so the project opens where
  // it was left; only where the boot asked for a first view (not in a shell mounted bare).
  const remembers = opts.initialView !== undefined;
  let remembered: StudioView | null = null;

  function renderView(): void {
    const ui = ctx.store.select('ui');
    const view = ui.activeView;
    // The last work view is where leaving Settings returns to (`workViewOf`). Recorded here for
    // every way a view is shown; the change runs this function again.
    if (view !== 'settings' && ui.workView !== view) {
      ctx.store.patch('ui', { workView: view });
      return;
    }
    // `ui` changes with every move of the camera: the storage is written only when the view did.
    if (remembers && view !== 'settings' && view !== remembered) {
      remembered = view;
      rememberView(ctx.api.projectId, view, opts.storage);
    }
    const isSettings = view === 'settings';
    const isChat = view === 'chat';
    const isCanvas = view === 'canvas';
    app.classList.toggle('sh-view-settings', isSettings);
    app.classList.toggle('sh-view-chat', isChat);
    app.classList.toggle('sh-waiting-open', isChat && waitingInChat);
    stage.classList.toggle('sh-settings-mode', isSettings);
    // The dock and the in-page Notch belong to the board. The rail stands beside the board, and
    // beside a conversation while it was asked for there.
    studio.hidden = !isCanvas;
    dock.hidden = !isCanvas;
    notch.hidden = !isCanvas;
    rail.hidden = !(isCanvas || (isChat && waitingInChat));
    chat.hidden = !isChat;
    settingsHub.hidden = !isSettings;
    expandBtn.style.display = railCollapsed && isCanvas ? 'inline-flex' : 'none';
    if (isCanvas) startTour?.();

    if (railCollapsed) {
      setRailCollapsed(true);
    }

    if (isSettings) {
      if (!popSettingsKeys) {
        popSettingsKeys = ctx.keys.push({
          name: 'settings-hub',
          bindings: [
            {
              key: 'Escape',
              inFields: false,
              run: () => leaveSettings(ctx),
              description: 'Leave Settings',
            },
          ],
        });
      }
    } else {
      if (popSettingsKeys) {
        popSettingsKeys();
        popSettingsKeys = null;
      }
    }
  }
  stops.push(() => {
    if (popSettingsKeys) {
      popSettingsKeys();
      popSettingsKeys = null;
    }
  });
  stops.push(ctx.store.subscribe('ui', renderView));
  if (opts.initialView) {
    const first = lastView(ctx.api.projectId, opts.storage) ?? opts.initialView;
    if (first !== ctx.store.select('ui').activeView) ctx.store.patch('ui', { activeView: first });
  }
  renderView();

  for (const start of areas.start ?? []) {
    try {
      stops.push(start(ctx));
    } catch (e) {
      failed('A background service', e);
    }
  }

  let destroyed = false;
  return {
    el: app,
    regions: { top, stage, studio, chat, notch, dock, rail, palette, overlays, settingsHub },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const stop of stops.reverse()) {
        try {
          stop();
        } catch {
          // keep tearing down
        }
      }
      for (const c of components.reverse()) {
        try {
          c.destroy();
        } catch {
          // keep tearing down
        }
      }
      app.remove();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Browser boot

/** Where the browser boot reads the page's surroundings (tests pass fakes). */
export interface BootEnv {
  navigator?: Pick<Navigator, 'serviceWorker'>;
  location?: Pick<Location, 'hash' | 'pathname' | 'search' | 'origin'>;
  history?: Pick<History, 'replaceState'>;
  fetch?: typeof fetch;
  sessionStorage?: Storage;
  localStorage?: Storage | null;
  /** Receives the keyboard listener and `pagehide`. */
  window?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  document?: Document;
  reload?: () => void;
  /** The view the project opens into (default the Chat). */
  initialView?: StudioView;
}

export type BootOutcome =
  | { kind: 'login'; reason: LoginReason }
  | {
      kind: 'running';
      ctx: AppContext;
      engine: SyncEngine;
      shell: ShellHandle;
      /** Tears everything down (tests). */
      stop(): void;
    };

const CODE_IN_FRAGMENT = /(?:^#|&)code=/;

/** Boots the Studio in a browser tab (plan §4.2). Never throws: a failure shows a screen. */
export async function bootBrowser(root: HTMLElement, areas: AreaSet): Promise<void> {
  await bootBrowserWith(root, areas);
}

export async function bootBrowserWith(root: HTMLElement, areas: AreaSet, env: BootEnv = {}): Promise<BootOutcome> {
  const loc = env.location ?? location;
  const hist = env.history ?? history;
  const doc = env.document ?? document;
  const win = env.window ?? window;
  const reload =
    env.reload ??
    (() => {
      location.reload();
    });

  function showLogin(reason: LoginReason, o: LoginScreenOptions = {}): BootOutcome {
    root.replaceChildren(loginScreen(reason, o).el);
    return { kind: 'login', reason };
  }

  // A link opened in this tab again changes only the part after `#`, which does not load the page
  // anew: start over, so the new code is read (and the worker guard runs) as on a first load.
  win.addEventListener('hashchange', () => {
    if (CODE_IN_FRAGMENT.test(loc.hash)) reload();
  });

  try {
    // 1. A leftover service worker may run inside this page: remove it and stop here.
    if ((await guardServiceWorkers(env.navigator)) === 'removed') {
      // The code is never exchanged on such a page, and is not left in the address either.
      takeLoginCode(loc, hist);
      return showLogin('sw-removed');
    }

    // 2. The session: the fragment is cleared before the exchange starts.
    const hadCode = CODE_IN_FRAGMENT.test(loc.hash);
    const code = takeLoginCode(loc, hist);
    let session: StoredSession | null = null;
    if (code) {
      try {
        session = await exchangeCode(code, loc.origin, env.fetch);
        writeSession(session, env.sessionStorage);
      } catch (e) {
        // A tab that is already signed in keeps its session when a stale link is opened in it.
        session = readSession(env.sessionStorage);
        if (!session) {
          if (e instanceof AuthError) return showLogin('used-link');
          if (e instanceof OfflineError)
            return showLogin('unreachable', { action: { label: 'Try again', run: reload } });
          return showLogin('error', { detail: errorDetail(e), action: { label: 'Try again', run: reload } });
        }
      }
    } else {
      session = readSession(env.sessionStorage);
    }
    if (!session) return showLogin(hadCode ? 'used-link' : 'no-session');

    // 3. Client, store, sync.
    let token: string | null = session.token;
    const api = new FridayApi(new HttpTransport(loc.origin, () => token, env.fetch), session.project_id);
    const store = createStore(loadPrefs(env.localStorage));
    const stopPrefs = watchPrefs(store, {
      storage: env.localStorage,
      root: doc.documentElement,
      win,
    });
    // This origin's storage is new at every start on another port; the daemon's copy is not.
    const stopPrefsSync = startPrefsSync(api, store, { win });
    const dispatcher = new Dispatcher(store);
    const engine = new SyncEngine(api, store, dispatcher);

    // 4. Context and layout.
    const keys = new Keyboard(win);
    keys.attach();
    const services = createShellServices(keys, doc);
    const ctx = createAppContext({
      store,
      api,
      keys,
      platform: browserPlatform({ root: () => store.select('board')?.project.root ?? null }),
      toast: (t) => services.toasts.show(t),
      confirm: (o) => services.confirms.confirm(o),
      react: (kind, label) => dispatcher.react(kind, Date.now(), label),
      refresh: () => {
        void engine.refresh();
      },
    });
    // What happens without anyone asking (an agent that ended on its own) is said here.
    dispatcher.notice = (t) => services.toasts.show(t);
    root.replaceChildren();
    const shell = mountShell(ctx, services, root, areas, {
      onRetry: () => {
        void engine.retry();
      },
      reload,
      // A project opens into its conversations; the board is one click away (2026-12-05).
      initialView: env.initialView ?? 'chat',
      // The page's storage, as the preferences use it (a test passes its own).
      ...(env.localStorage === undefined ? {} : { storage: env.localStorage }),
    });

    let stopped = false;
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      engine.stop();
      shell.destroy();
      services.confirms.destroy();
      services.toasts.destroy();
      keys.detach();
      stopPrefsSync();
      stopPrefs();
    };

    // The session ended (401): forget it in this tab and say how to sign in again. Friday gone
    // before the board ever loaded: the same kind of screen, since there is nothing to show.
    const unsubscribe = store.subscribe('system', (next) => {
      if (stopped) return;
      const board = store.select('board');
      if (next.connection === 'signed-out') {
        token = null;
        clearSession(env.sessionStorage);
        const projectName = board?.project.name ?? null;
        queueMicrotask(() => {
          stop();
          showLogin('signed-out', { projectName });
        });
      } else if (next.connection === 'stopped' && !board) {
        const detail = next.lastError && next.lastError !== UNREACHABLE_MESSAGE ? next.lastError : null;
        queueMicrotask(() => {
          stop();
          showLogin('unreachable', { detail, action: { label: 'Try again', run: reload } });
        });
      }
    });

    void engine.start();
    return { kind: 'running', ctx, engine, shell, stop };
  } catch (e) {
    return showLogin('error', { detail: errorDetail(e), action: { label: 'Try again', run: reload } });
  }
}
