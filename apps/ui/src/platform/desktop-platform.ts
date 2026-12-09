/**
 * The page's platform inside the desktop shell (plan §8.6): files open through the shell's own
 * opener, limited to the project and its worktrees; notifications are the shell's own (§8.7), with
 * a test; the shell's shortcuts, restart, start at sign-in and native planner dialogs (FD-26) are
 * offered. The page holds no daemon credential (FD-06).
 */
import type { DesktopShortcut, Platform, RecentProject } from '../shell/context.js';
import { errorOf, type TauriCore } from './tauri-transport.js';
import { ApiError } from './transport.js';

/** The shell's code for a native dialog the human cancelled (apps/desktop README, Errors). */
export const DIALOG_CANCELLED = 'DESKTOP-1003';

/** The test notification Settings → Desktop app sends. */
export const TEST_TITLE = 'Test notification from Friday';
export const TEST_BODY = 'This is how Friday notifies you when an approval, a question or a failure needs your input.';

export function desktopPlatform(
  core: Pick<TauriCore, 'invoke'>,
  clipboard?: Pick<Clipboard, 'writeText'>,
  /** Told when a file did not open in the editor (no handler for `vscode://`, a path refused). */
  openFailed?: (e: unknown) => void,
): Platform {
  const board = clipboard ?? (typeof navigator !== 'undefined' ? navigator.clipboard : undefined);
  /** A shell command; its refusal (`{status, body}`) becomes the error a toast can read. */
  async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    try {
      return await core.invoke<T>(cmd, args);
    } catch (e) {
      throw errorOf(e);
    }
  }
  /** A command that opens a native dialog: true once done, false when the human cancelled it. */
  async function dialog(cmd: string, args?: Record<string, unknown>): Promise<boolean> {
    try {
      await call<unknown>(cmd, args);
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.code === DIALOG_CANCELLED) return false;
      throw e;
    }
  }
  return {
    kind: 'tauri',
    openInEditor(path, line) {
      void core.invoke('open_in_editor', { path, ...(line ? { line } : {}) }).catch((e) => openFailed?.(errorOf(e)));
    },
    async copy(text) {
      if (!board) return false;
      try {
        await board.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
    // The shell shows its notifications itself (Rust), whatever the webview's own API would answer.
    requestNotifications: async () => 'granted',
    desktop: {
      shortcuts: () => call<DesktopShortcut[]>('get_shortcuts'),
      setShortcut: (id, accel) => call<DesktopShortcut[]>('set_shortcut', { id, accel }),
      // The shell asks natively before it stops a running Friday; a cancel answers false.
      restart: () => dialog('restart_daemon'),
      openProject: async () => {
        await call<unknown>('open_another_project');
      },
      recentProjects: async () => {
        const got = await call<unknown>('recent_projects');
        return Array.isArray(got) ? (got as RecentProject[]) : [];
      },
      openRecent: async (root: string) => {
        await call<unknown>('open_recent_project', { root });
      },
      saveFirstVersion: () => call<boolean>('save_first_version'),
      storeKey: (name) => dialog('store_key', { name }),
      allowSpending: (budget, provider, calls) =>
        dialog('allow_spending', {
          budget,
          ...(provider && provider !== 'anthropic' ? { provider } : {}),
          ...(calls !== undefined ? { calls } : {}),
        }),
      autostart: async () => (await call<unknown>('get_autostart')) === true,
      setAutostart: async (enabled) => (await call<unknown>('set_autostart', { enabled })) === true,
      // `test`: from either window, now, whatever the Notch shows; the answer is whether the shell
      // handed it to Windows, never whether it appeared.
      testNotification: async () =>
        (await call<unknown>('notify', { title: TEST_TITLE, body: TEST_BODY, test: true })) === true,
    },
  };
}
