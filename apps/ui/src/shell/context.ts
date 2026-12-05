/**
 * How the areas of the interface plug together. Every area (canvas, drawers, governance, dock,
 * panels, notch, mascot) is built against this contract and nothing else of the others: it gets an
 * `AppContext`, returns `Component`s, and registers its drawers, modals and palette commands in the
 * `Registry`. `main.ts` creates the context and mounts everything.
 */
import type { FridayApi } from '../api/client.js';
import type { FridayStore, ReactionKind, UiState, WorkView } from '../store/state.js';
import type { Keyboard } from '../ui/keys.js';

/** A mounted piece of the interface. `destroy` removes listeners, timers and the element. */
export interface Component {
  readonly el: HTMLElement;
  destroy(): void;
}

export type ToastKind = 'info' | 'success' | 'warn' | 'error';

export interface Toast {
  kind: ToastKind;
  text: string;
  /** A second line: what went wrong (with Friday's code for it last), or what happens next. */
  detail?: string;
  /** Default 5 s; 0 keeps it until dismissed. */
  timeoutMs?: number;
  /** A newer toast with the same key replaces the one still shown (pause, then resume). */
  key?: string;
  /** One button that does what the message offers (2026-11-19); the message leaves when it is pressed. */
  action?: { label: string; run: () => void };
}

export interface ConfirmOptions {
  title: string;
  body: string | string[];
  confirmLabel: string;
  cancelLabel?: string;
  /** A destructive action: the confirm button is red. */
  danger?: boolean;
  /** Seconds before the confirm button arms (the halt dialog uses 3). */
  armAfterS?: number;
}

/** What the page runs in (plan FD-07). */
export interface Platform {
  readonly kind: 'browser' | 'tauri';
  /** Opens a file of the project or a worktree in VS Code (`vscode://file/…` in a browser). */
  openInEditor(path: string, line?: number): void;
  /** Copies text to the clipboard; resolves false when the page may not. */
  copy(text: string): Promise<boolean>;
  /**
   * Asks, from a user gesture, whether Friday may notify (plan FD-25). A browser asks its
   * Notification API; the desktop shell sends its own notifications (plan §8.7), so the browser's
   * permission says nothing there. Never rejects.
   */
  requestNotifications(): Promise<NotificationAnswer>;
  /** What only the desktop shell can do (plan §8.6); absent in a browser tab. */
  readonly desktop?: DesktopCommands;
}

/** A notification permission, or `unsupported` when there is no way to notify. */
export type NotificationAnswer = 'granted' | 'denied' | 'default' | 'unsupported';

/** A global shortcut of the desktop shell, as it registered it. */
export interface DesktopShortcut {
  id: string;
  accel: string;
  /** `registered`, or why not (`taken`, `skipped`, …). */
  state: string;
  note?: string;
}

/** One project of the project menu, as the desktop app lists it (2026-11-18). */
export interface RecentProject {
  root: string;
  name: string;
  /** The project this window shows. */
  current: boolean;
  /** Its Friday is running: agents may be at work there. */
  running: boolean;
  /** Its folder is gone, or is no Friday project any more. */
  missing: boolean;
}

export interface DesktopCommands {
  shortcuts(): Promise<DesktopShortcut[]>;
  /** Registers `accel` for the shortcut; answers the new list. */
  setShortcut(id: string, accel: string): Promise<DesktopShortcut[]>;
  /** Stops Friday and starts it again (the shell asks natively first); false when the human cancelled. */
  restart(): Promise<boolean>;
  /**
   * "Open another project…" (2026-11-17): the shell shows its folder picker and, when a project is
   * chosen, makes it the app's project; both windows then load again (`project-changed`). Resolves
   * as soon as the picker is asked for, not when a project was chosen.
   */
  openProject(): Promise<void>;
  /** The projects opened lately, newest first, with their state; absent from an older desktop app. */
  recentProjects?(): Promise<RecentProject[]>;
  /** Opens one of those in this window, as `openProject` does after its picker. */
  openRecent?(root: string): Promise<void>;
  /** Shows the native explanation and offers to create the project's first Git commit. */
  saveFirstVersion?(): Promise<boolean>;
  /**
   * Asks for the provider's key in Windows' own password prompt and stores it (FD-26): only the
   * provider's name passes through the page. True once stored, false when the human cancelled.
   */
  storeKey(name: string): Promise<boolean>;
  /** Lets this clone spend at most `budget` dollars a day, after a native confirmation; false when cancelled. */
  /**
   * Lets this clone spend on the Master Brain's plans, after the shell's own dialog: through a
   * stored key (`anthropic`, the default) or the installed Claude Code's sign-in (`claude-code`).
   * For a planner Friday knows no price for (2026-11-23: `codex`, `openai`, `gemini`, `deepseek`,
   * `openrouter`) the limit is `calls` requests a day, and `budget` is not used.
   */
  allowSpending(budget: number, provider?: string, calls?: number): Promise<boolean>;
  /** Whether the desktop app starts when the user signs in to Windows (plan §8.3). */
  autostart(): Promise<boolean>;
  /** Turns starting at sign-in on or off; answers whether it is on now. */
  setAutostart(enabled: boolean): Promise<boolean>;
  /**
   * Hands a test notification to Windows now, whatever the Notch shows (plan §8.7). True when it
   * was handed over, which is not that it appeared: Windows may hold it back without an error
   * (Do Not Disturb, Focus, the app's own setting, an unpackaged build). False when the shell could
   * not prepare it, so Windows was never asked.
   */
  testNotification(): Promise<boolean>;
}

/** The daemon routes a page needs to decide things, and the shell's helpers. */
export interface AppContext {
  readonly store: FridayStore;
  readonly api: FridayApi;
  readonly keys: Keyboard;
  readonly platform: Platform;
  readonly registry: Registry;
  /** Shows a short message; never blocks. */
  toast(t: Toast): void;
  /** Shows the shell's confirm dialog; resolves true when confirmed. */
  confirm(o: ConfirmOptions): Promise<boolean>;
  /**
   * Runs a daemon call for a user action: shows a toast on failure (the error code and message),
   * on success when `success` is given, and resolves to the result or `undefined` on failure.
   */
  act<T>(label: string, call: () => Promise<T>, success?: string | ((r: T) => string)): Promise<T | undefined>;
  /** A reaction the interface started itself (an approval decided here): mascot and sound play it. */
  react(kind: ReactionKind, label?: string): void;
  /** Asks the sync engine to read the snapshot again now (after a command whose events will follow). */
  refresh(): void;
  /** The clock (fake in tests). */
  now(): number;
}

export type DrawerKind =
  | 'inspector'
  | 'diff'
  | 'graph'
  | 'memory'
  | 'terminal'
  | 'agents'
  | 'inbox'
  | 'settings'
  | 'project-setup';

/** What a drawer is opened for (the store's `ui.drawer`). */
export interface DrawerRequest {
  kind: DrawerKind;
  id?: string;
  tab?: string;
  path?: string;
  /**
   * Set when a dialog opened this drawer: the dialog closed first, because a drawer under a
   * dialog takes no input, and this is the way back to it.
   */
  back?: DrawerBack;
}

/** The dialog a drawer was opened from: the drawer's Back button opens it again. */
export interface DrawerBack {
  modal: ModalRequest;
  /** The button's words ("Back to verification"). */
  label: string;
}

export type ModalKind =
  | 'approval'
  | 'question'
  | 'new-goal'
  | 'halt'
  | 'plan-editor'
  | 'verify'
  | 'recover'
  | 'land'
  | 'claude-setup'
  | 'antigravity-setup'
  /** Connecting a Codex its person opens (2026-12-03). */
  | 'codex-connect'
  | 'start-agent'
  /** A remembered agent's role, options and autostart, changed in the Start dialog; `id` is its key. */
  | 'edit-agent'
  /** A task stopped at its agent's spending limit: a higher limit, and the task continues; `id` is the task. */
  | 'raise-limit'
  /** A goal whose plan runs: what should be different, for the planner or the editor; `id` is the goal. */
  | 'change-goal'
  | 'plan-review'
  /** The answer to a question a person asked; `id` is the goal. */
  | 'answer'
  | 'feedback';

/** What a modal is opened for (the store's `ui.modal`). */
export interface ModalRequest {
  kind: ModalKind;
  /** An approval, escalation, task or goal id, by kind. */
  id?: string;
  /** Plan editor: a first plan or a revision. Start an agent: `resume`, what was typed before it was left. */
  mode?: 'first' | 'revision' | 'resume';
  /**
   * Plan editor: `proposed` opens it on the plan that waits for a decision, to change it before
   * approving ("Edit before approving", 2026-11-17).
   */
  seed?: 'proposed';
}

export type DrawerFactory = (ctx: AppContext, request: DrawerRequest) => Component & { title: string };
export type ModalFactory = (
  ctx: AppContext,
  request: ModalRequest,
  close: () => void,
) => Component & { title: string; size?: 'sm' | 'md' | 'lg' };

/**
 * Where the palette offers a command: in the empty list and when typed (`always`, the default);
 * only when typed, so housekeeping does not sit beside New goal (`typed`); or never, when a button
 * or a key already does it and the palette would only repeat it (`never`: the command stays
 * registered and runnable).
 */
export type CommandShow = 'always' | 'typed' | 'never';

/** A palette command (plan §7.6). */
export interface Command {
  id: string;
  label: string;
  /** Words the fuzzy search also matches. */
  keywords?: string[];
  /** Hidden while it would do nothing (`resume` while not paused). */
  available?: (ctx: AppContext) => boolean;
  /** Where the palette lists it (default `always`). */
  show?: CommandShow;
  run: (ctx: AppContext) => void | Promise<void>;
}

/** Where areas declare what they contribute; the shell's hosts read it. */
export class Registry {
  readonly drawers = new Map<DrawerKind, DrawerFactory>();
  readonly modals = new Map<ModalKind, ModalFactory>();
  readonly commands = new Map<string, Command>();

  drawer(kind: DrawerKind, factory: DrawerFactory): void {
    this.drawers.set(kind, factory);
  }

  modal(kind: ModalKind, factory: ModalFactory): void {
    this.modals.set(kind, factory);
  }

  command(c: Command): void {
    this.commands.set(c.id, c);
  }
}

/** The work view in use: the one showing, or the one Settings was opened from. */
export function workViewOf(ui: Pick<UiState, 'activeView' | 'workView'>): WorkView {
  return ui.activeView === 'settings' ? (ui.workView ?? 'canvas') : ui.activeView;
}

/**
 * Opens a drawer (replacing the open one). Settings is a view, not a drawer: kind `settings` shows
 * it at the page `tab` names, and closes the drawer that was open, which would lie hidden behind it.
 */
export function openDrawer(ctx: Pick<AppContext, 'store'>, request: DrawerRequest): void {
  const work = workViewOf(ctx.store.select('ui'));
  if (request.kind === 'settings') {
    ctx.store.patch('ui', {
      activeView: 'settings',
      workView: work,
      settingsTab: request.tab,
      drawer: null,
      settingsBack: request.back ?? null,
    });
    return;
  }
  // A drawer belongs to the work: opened while Settings is showing (the header's Messages, a
  // search result, a notice), it was built behind the Settings view, where nobody saw it
  // (2026-11-17). Opening one shows the work again: the board, or the Chat when the person came
  // from there (2026-12-05: a drawer opened from the Chat threw them onto the board).
  ctx.store.patch('ui', { drawer: request, activeView: work });
}

/**
 * Leaves Settings for the work view the person came from. The Settings drawer closes with the
 * view, or it would stay open over the work.
 */
export function leaveSettings(ctx: Pick<AppContext, 'store'>): void {
  const ui = ctx.store.select('ui');
  if (ui.activeView !== 'settings') return;
  ctx.store.patch('ui', { activeView: workViewOf(ui), ...(ui.drawer?.kind === 'settings' ? { drawer: null } : {}) });
}

/** What the Chat is asked to show (the store's `ui.conversation`). */
export interface ConversationRequest {
  /** The conversation; null is a new one. */
  id: string | null;
  /** A turn of it to bring into view. */
  turn?: string;
  /** A goal whose message is brought into view, where its turn is not known (a link from the board). */
  goal?: string;
}

/** Where in a conversation a link leads: a turn by its id, or the message of a goal. */
export type ConversationPlace = string | { turn?: string; goal?: string };

/**
 * Shows the Chat on a conversation (null: a new one). The one door for every link to a
 * conversation: a goal on the board, a row of "Waiting for you", a notice. `at` is the turn to
 * bring into view (its id), or the goal whose message it is.
 *
 * An open drawer closes with it, as it does behind the header's Chat tab: the task inspector's
 * own "Open conversation" left the inspector over the right of the conversation, on the very
 * message the link led to (2026-12-05).
 */
export function openConversation(ctx: Pick<AppContext, 'store'>, id: string | null, at?: ConversationPlace): void {
  const place = typeof at === 'string' ? { turn: at } : (at ?? {});
  ctx.store.patch('ui', {
    activeView: 'chat',
    drawer: null,
    conversation: { id, ...(place.turn ? { turn: place.turn } : {}), ...(place.goal ? { goal: place.goal } : {}) },
  });
}

export function closeDrawer(ctx: Pick<AppContext, 'store'>): void {
  ctx.store.patch('ui', { drawer: null });
}

/** Opens a modal (replacing the open one). */
export function openModal(ctx: Pick<AppContext, 'store'>, request: ModalRequest): void {
  ctx.store.patch('ui', { modal: request });
}

export function closeModal(ctx: Pick<AppContext, 'store'>): void {
  ctx.store.patch('ui', { modal: null });
}
