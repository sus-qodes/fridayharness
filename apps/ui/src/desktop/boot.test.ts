import { afterEach, describe, expect, it, vi } from 'vitest';
import { takeRequestedReach } from '../governance/decisions.js';
import { statusSentence } from '../notch/derive.js';
import { SAVE_DEBOUNCE_MS } from '../store/prefs.js';
import { makeContext } from '../test/context.js';
import { makeApproval, makeEvent, makeRun, makeSnapshot, makeTask, T0 } from '../test/fixtures.js';
import {
  applyDeepLink,
  bootDesktopNotch,
  bootDesktopStudio,
  type DaemonStatus,
  type DesktopEnv,
  STOPPED_HERE,
  type StudioTarget,
  sendableLink,
  statusScreen,
  studioLink,
  trayState,
  untilReady,
  updateNotice,
} from './boot.js';

const INFO = {
  project_id: 'proj_000000000000000000000000t1',
  name: 'shop',
  root: 'C:/shop',
  port: 1,
  url: 'http://127.0.0.1:1',
  ui_api: 1,
  session: 3,
};

/** A shell that answers `daemon_status` from a list, and the board snapshot for any read. */
function fakeShell(statuses: DaemonStatus[], snapshot = makeSnapshot(), responses: Record<string, unknown> = {}) {
  const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
  const listeners = new Map<string, (p: unknown) => void>();
  /** The event stream's channel, once the page opened it. */
  let channel: ((message: unknown) => void) | null = null;
  let i = 0;
  const env: DesktopEnv = {
    pollMs: 1,
    core: {
      invoke: (async (cmd: string, args?: Record<string, unknown>) => {
        calls.push({ cmd, ...(args ? { args } : {}) });
        if (cmd === 'daemon_status') return statuses[Math.min(i++, statuses.length - 1)];
        if (cmd === 'project_info') return INFO;
        if (cmd === 'friday_request') return snapshot;
        if (cmd === 'stream_open') return 1;
        return responses[cmd] ?? null;
      }) as DesktopEnv['core']['invoke'],
      Channel: class {
        readonly id = 7;
        constructor(onmessage?: (message: unknown) => void) {
          channel = onmessage ?? null;
        }
      } as unknown as DesktopEnv['core']['Channel'],
    },
    listen: async (event, handler) => {
      listeners.set(event, handler as (p: unknown) => void);
      return () => listeners.delete(event);
    },
  };
  return {
    env,
    calls,
    emit: (event: string, payload: unknown) => listeners.get(event)?.(payload),
    send: (message: unknown) => channel?.(message),
  };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

afterEach(() => {
  document.body.replaceChildren();
});

describe('waiting for Friday in the desktop app', () => {
  it('shows the daemon state until it is ready, then answers the project', async () => {
    const shell = fakeShell([{ state: 'starting' }, { state: 'starting' }, { state: 'ready' }]);
    const root = document.createElement('div');
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(root.querySelector('.sh-login-title')?.textContent ?? ''));
    observer.observe(root, { childList: true, subtree: true });
    expect(await untilReady(shell.env, root)).toEqual(INFO);
    observer.disconnect();
    expect(seen).toContain('Friday is starting');
    // Shown once per state, not on every poll.
    expect(shell.calls.filter((c) => c.cmd === 'daemon_status')).toHaveLength(3);
  });

  it('starts a stopped Friday only when asked, and shows what the shell saw when it failed', () => {
    const start = vi.fn();
    const stopped = statusScreen({ state: 'stopped' }, start);
    const btn = [...stopped.querySelectorAll('button')].find((b) => b.textContent === 'Start Friday');
    expect(btn).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
    btn?.click();
    expect(start).toHaveBeenCalledOnce();
    const failed = statusScreen({ state: 'failed', message: 'port taken <b>x</b>' }, start);
    expect(failed.querySelector('.sh-login-detail')?.textContent).toBe('port taken <b>x</b>');
    expect(failed.querySelector('b')).toBeNull();
    expect(statusScreen({ state: 'starting' }, start).querySelector('button')).toBeNull();
  });

  it('offers the folder picker while no project is open, and the files that say why a start failed', () => {
    const choose = vi.fn();
    const open = vi.fn();
    const none = statusScreen({ state: 'no_project' }, null, { onChoose: choose, onOpen: open });
    expect(none.textContent).toContain('Choose the project folder Friday should work on.');
    expect(none.textContent).not.toContain('--project');
    const buttons = (el: HTMLElement) => [...el.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons(none)).toEqual(['Open folder…']);
    none.querySelector('button')?.click();
    expect(choose).toHaveBeenCalledOnce();
    const failed = statusScreen({ state: 'failed', message: 'exit code 1: config.yaml: bad' }, () => undefined, {
      onChoose: choose,
      onOpen: open,
    });
    expect(buttons(failed)).toEqual(['Start Friday', 'Open config.yaml', 'Open log']);
    for (const b of [...failed.querySelectorAll('button')].slice(1)) b.click();
    expect(open.mock.calls).toEqual([['config'], ['log']]);
    // Without the shell's commands (a test, an older shell) the screen is as before.
    expect(buttons(statusScreen({ state: 'no_project' }, null))).toEqual([]);
  });

  it('asks the shell for the folder picker from the screen it shows while no project is open', async () => {
    const waiting: DaemonStatus[] = Array.from({ length: 200 }, () => ({ state: 'no_project' as const }));
    const shell = fakeShell([...waiting, { state: 'ready' }], makeSnapshot(), {
      pc_setup_preferences: { complete: true, disabled_connections: [] },
      recent_projects: [],
    });
    const root = document.createElement('div');
    const done = untilReady(shell.env, root);
    await settle();
    const choose = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Open folder…');
    expect(choose).toBeTruthy();
    choose?.click();
    expect(shell.calls.some((c) => c.cmd === 'choose_project_folder')).toBe(true);
    await done;
  });
});

describe('the desktop Studio', () => {
  it('mounts the Studio without an in-page Notch, through the shell, holding no token', async () => {
    const shell = fakeShell([{ state: 'ready' }]);
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopStudio(root, shell.env);
    await new Promise((r) => setTimeout(r, 20));
    expect(root.querySelector('.sh-app')).toBeTruthy();
    expect(root.querySelector('.sh-notch-layer')?.childElementCount).toBe(0);
    const reads = shell.calls.filter((c) => c.cmd === 'friday_request');
    expect(reads.some((c) => String(c.args?.path).endsWith('/ui/snapshot'))).toBe(true);
    expect(JSON.stringify(shell.calls)).not.toMatch(/token|authorization/i);
  });

  it('follows deep links: an approval opens its full view, a task its inspector, a known panel only', () => {
    const ctx = makeContext({ snapshot: makeSnapshot({ approvals: [makeApproval()], tasks: [makeTask()] }) });
    ctx.registry.drawer('agents', () => ({ el: document.createElement('div'), title: 'Agents', destroy() {} }));
    applyDeepLink(ctx, { approval_id: 'apr_1' });
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'approval', id: 'apr_1' });
    applyDeepLink(ctx, { focus_task: 'task_1' });
    expect(ctx.store.select('ui')).toMatchObject({
      selectedTaskId: 'task_1',
      drawer: { kind: 'inspector', id: 'task_1' },
    });
    applyDeepLink(ctx, { panel: 'agents' });
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'agents' });
    applyDeepLink(ctx, { panel: 'not-a-panel' });
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'agents' });
  });

  it('carries the reach chosen on the Notch, and the id a panel opens on (review M9i)', () => {
    const ctx = makeContext({ snapshot: makeSnapshot({ approvals: [makeApproval()] }) });
    ctx.registry.modal('recover', () => ({ el: document.createElement('div'), title: 'Recover', destroy() {} }));
    applyDeepLink(ctx, { approval_id: 'apr_1', reach: 'task' });
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'approval', id: 'apr_1' });
    expect(takeRequestedReach('apr_1')).toBe('task');
    applyDeepLink(ctx, { panel: 'recover', id: 'task_7' });
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'recover', id: 'task_7' });
  });
});

describe('the app opened another project (2026-11-17)', () => {
  it('loads the Studio again, so it finds the new project through the waiting screen', async () => {
    const shell = fakeShell([{ state: 'ready' }]);
    let reloads = 0;
    shell.env.reload = () => {
      reloads += 1;
    };
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopStudio(root, shell.env);
    await settle();
    // Other words from the shell load nothing again.
    shell.emit('daemon-status', { state: 'ready' });
    expect(reloads).toBe(0);
    shell.emit('project-changed', {});
    expect(reloads).toBe(1);
  });

  it('loads the Notch window again too', async () => {
    const shell = fakeShell([{ state: 'ready' }]);
    let reloads = 0;
    shell.env.reload = () => {
      reloads += 1;
    };
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopNotch(root, shell.env);
    await settle();
    shell.emit('project-changed', {});
    expect(reloads).toBe(1);
  });
});

/**
 * The live test of 2026-11-23: "Cancel the goal?" opened in the Notch, outside its island, where the
 * window let every click through to the editor and had no keyboard; it could not be closed.
 */
describe('a confirmation in the Notch', () => {
  it('takes the whole window and the keyboard while it is open, and gives them back after', async () => {
    const shell = fakeShell([{ state: 'ready' }]);
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopNotch(root, shell.env);
    await settle();
    const host = root.querySelector('.sh-confirm-host') as HTMLElement;
    expect(host).not.toBeNull();
    const rects = () => shell.calls.filter((c) => c.cmd === 'notch_rect').map((c) => c.args);
    const keyboard = () => shell.calls.filter((c) => c.cmd === 'notch_keyboard').map((c) => c.args?.take);
    const before = rects().length;
    // A card asks: the confirmation's box is put in the host.
    const box = document.createElement('div');
    box.append(Object.assign(document.createElement('button'), { className: 'sh-confirm-cancel' }));
    host.append(box);
    await settle();
    // Every report while it is open, the island's own included, is the whole window.
    const whole = { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight, session: INFO.session };
    expect(rects().length).toBeGreaterThan(before);
    for (const r of rects().slice(before)) expect(r).toEqual(whole);
    expect(keyboard().at(-1)).toBe(true);
    expect(document.activeElement).toBe(box.querySelector('.sh-confirm-cancel'));
    // Answered: the clicks go through again, and the editor gets its keyboard back.
    box.remove();
    await settle();
    expect(keyboard().at(-1)).toBe(false);
    expect(rects().at(-1)).not.toEqual(whole);
  });
});

/**
 * The Notch window waits off the screen until its page says it has drawn (2026-12-05): an empty
 * window over the Studio was a black box. The page says so with its island's rectangle and the
 * project session it read, and the shell drops what the page of another project reports.
 */
describe('the Notch tells the shell it has drawn', () => {
  const rects = (calls: { cmd: string; args?: Record<string, unknown> }[]) =>
    calls.filter((c) => c.cmd === 'notch_rect').map((c) => c.args);

  it('reports nothing while no project is open, then its island with the project session it read', async () => {
    const waiting: DaemonStatus[] = Array.from({ length: 200 }, () => ({ state: 'no_project' as const }));
    const shell = fakeShell([...waiting, { state: 'starting' }, { state: 'ready' }]);
    const root = document.createElement('div');
    document.body.append(root);
    const done = bootDesktopNotch(root, shell.env);
    await settle();
    // Home, PC setup, the folder picker, a Friday that is starting: nothing is drawn, nothing said.
    expect(root.childElementCount).toBe(0);
    expect(rects(shell.calls)).toEqual([]);
    await done;
    await settle();
    const sent = rects(shell.calls);
    expect(sent.length).toBeGreaterThan(0);
    for (const r of sent) {
      expect(r?.session).toBe(INFO.session);
      // An island with a size: the shell takes no other as drawn.
      expect(r?.w as number).toBeGreaterThan(0);
      expect(r?.h as number).toBeGreaterThan(0);
    }
    // Only after Friday was ready and the project was read: the session comes from that answer.
    const order = shell.calls.map((c) => c.cmd);
    expect(order.indexOf('notch_rect')).toBeGreaterThan(order.indexOf('project_info'));
    expect(shell.calls.filter((c) => c.cmd === 'project_info')).toHaveLength(1);
  });

  it('keeps the session it read, so it never passes for the page of a project opened later', async () => {
    const shell = fakeShell([{ state: 'ready' }]);
    // The shell counts on: another project was opened, and this page has not loaded again yet.
    let session = INFO.session;
    const invoke = shell.env.core.invoke;
    shell.env.core.invoke = (async (cmd: string, args?: Record<string, unknown>) =>
      cmd === 'project_info' ? { ...INFO, session } : invoke(cmd, args)) as DesktopEnv['core']['invoke'];
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopNotch(root, shell.env);
    await settle();
    const before = rects(shell.calls).length;
    expect(before).toBeGreaterThan(0);
    session = INFO.session + 1;
    // It reports once more (a confirmation opens in it): still as the project it was loaded for.
    const host = root.querySelector('.sh-confirm-host') as HTMLElement;
    host.append(document.createElement('div'));
    await settle();
    const late = rects(shell.calls).slice(before);
    expect(late.length).toBeGreaterThan(0);
    for (const r of late) expect(r?.session).toBe(INFO.session);
  });

  it('goes on when the shell refuses a report', async () => {
    const shell = fakeShell([{ state: 'ready' }]);
    const invoke = shell.env.core.invoke;
    shell.env.core.invoke = (async (cmd: string, args?: Record<string, unknown>) => {
      const answer = await invoke(cmd, args);
      if (cmd === 'notch_rect') throw new Error("that island is not the open project's");
      return answer;
    }) as DesktopEnv['core']['invoke'];
    let reloads = 0;
    shell.env.reload = () => {
      reloads += 1;
    };
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopNotch(root, shell.env);
    await settle();
    expect(rects(shell.calls).length).toBeGreaterThan(0);
    // The page is whole: it follows the project, and loads again when another one is opened.
    expect(root.querySelector('.sh-confirm-host')).not.toBeNull();
    shell.emit('project-changed', {});
    expect(reloads).toBe(1);
  });
});

describe('a Friday that stopped while the Studio is open', () => {
  it('says so at once on the strip, and Start Friday starts it through the shell', async () => {
    const shell = fakeShell([{ state: 'ready' }, { state: 'stopped' }, { state: 'ready' }]);
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopStudio(root, shell.env);
    await settle();
    const strip = root.querySelector('.sh-strip') as HTMLElement;
    expect(strip.hidden).toBe(true);
    // The shell's watchdog saw the daemon go.
    shell.emit('daemon-status', { state: 'stopped', message: 'Friday stopped.' });
    await settle();
    expect(strip.hidden).toBe(false);
    expect(strip.textContent).toContain(STOPPED_HERE);
    expect(strip.textContent).not.toContain('shortcut');
    const start = strip.querySelector('button') as HTMLButtonElement;
    expect(start.textContent).toBe('Start Friday');
    start.click();
    await settle();
    expect(shell.calls.some((c) => c.cmd === 'restart_daemon')).toBe(true);
  });
});

// An update while Friday runs (2026-11-19): the service kept the code it started with.
describe('Friday updated while agents work', () => {
  it('says so with a way to restart now, and says when the new version runs', async () => {
    const shell = fakeShell([{ state: 'ready', outdated: true }]);
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopStudio(root, shell.env);
    await settle();
    const toast = [...root.querySelectorAll('.sh-toast')].find((t) => t.textContent?.includes('Friday was updated.'));
    expect(toast?.textContent).toContain('It restarts on the new version automatically when they finish');
    const now = toast?.querySelector('.sh-toast-action') as HTMLButtonElement;
    expect(now.textContent).toBe('Restart now');
    now.click();
    await settle();
    expect(shell.calls.some((c) => c.cmd === 'restart_daemon')).toBe(true);
    // The shell restarted it (by the button, or by itself once idle).
    shell.emit('daemon-status', { state: 'ready' });
    await settle();
    expect(root.textContent).toContain('Friday is now running the new version.');
    expect(root.textContent).not.toContain('Friday was updated.');
  });

  it('is said only while the service is ready and outdated', () => {
    const restart = () => undefined;
    expect(updateNotice({ state: 'ready', outdated: true }, false, restart)).toMatchObject({
      kind: 'info',
      key: 'friday-updated',
      timeoutMs: 0,
      action: { label: 'Restart now' },
    });
    expect(updateNotice({ state: 'ready', outdated: true }, false, null)).not.toHaveProperty('action');
    expect(updateNotice({ state: 'ready' }, true, restart)).toMatchObject({ kind: 'success', key: 'friday-updated' });
    expect(updateNotice({ state: 'ready' }, false, restart)).toBeNull();
    expect(updateNotice({ state: 'starting', outdated: true }, false, restart)).toBeNull();
  });
});

describe('deep links from the Notch window (deep review R7)', () => {
  /** A Studio window's context with the drawers the links name. */
  function studio() {
    const ctx = makeContext({ snapshot: makeSnapshot({ tasks: [makeTask({ task_id: 't1' })] }) });
    for (const kind of ['settings', 'agents', 'diff', 'inspector'] as const)
      ctx.registry.drawer(kind, () => ({ el: document.createElement('div'), title: kind, destroy() {} }));
    return ctx;
  }
  /** The link as the Studio receives it: JSON, across the shell. */
  const across = (link: unknown): StudioTarget => JSON.parse(JSON.stringify(link)) as StudioTarget;

  it('opens the drawer each Notch target names, with its tab and file', () => {
    const ctx = studio();
    applyDeepLink(ctx, across(studioLink({ panel: 'settings' })));
    expect(ctx.store.select('ui')).toMatchObject({ activeView: 'settings', drawer: null });
    applyDeepLink(ctx, across(studioLink({ panel: 'settings', tab: 'routing' })));
    expect(ctx.store.select('ui')).toMatchObject({ activeView: 'settings', settingsTab: 'routing', drawer: null });
    applyDeepLink(ctx, across(studioLink({ task_id: 't1', panel: 'diff', path: 'backend/src/checkout.ts' })));
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'diff', id: 't1', path: 'backend/src/checkout.ts' });
    // A panel's own id goes before the task's: the Messages drawer opens on the delivery.
    expect(studioLink({ panel: 'inbox', id: 'dlv_1', task_id: 't1' })).toEqual({ panel: 'inbox', id: 'dlv_1' });
    expect(studioLink({ panel: 'plan-review', id: 'goal_1' })).toEqual({ panel: 'plan-review', id: 'goal_1' });
    applyDeepLink(ctx, across(studioLink({ task_id: 't1' })));
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'inspector', id: 't1' });
    expect(studioLink({ task_id: 't1', approval_id: 'apr_1' })).toEqual({ focus_task: 't1', approval_id: 'apr_1' });
  });

  it('drops a tab or a file path of an unexpected form', () => {
    const ctx = studio();
    applyDeepLink(ctx, { panel: 'settings', tab: '<b>routing</b>' });
    expect(ctx.store.select('ui')).toMatchObject({ activeView: 'settings', drawer: null });
    applyDeepLink(ctx, { panel: 'diff', id: 't1', path: `a${String.fromCharCode(7)}b.ts` });
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'diff', id: 't1' });
    applyDeepLink(ctx, { panel: 'diff', id: 't1', path: 'x'.repeat(2000) });
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'diff', id: 't1' });
  });

  it('the Notch window sends Settings and the ticker’s file, and the Studio opens that drawer', async () => {
    const snapshot = makeSnapshot({
      tasks: [makeTask({ task_id: 't1', status: 'RUNNING', plan_key: 'api' })],
      runs: { t1: makeRun({ task_id: 't1' }) },
    });
    const shell = fakeShell([{ state: 'ready' }], snapshot);
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopNotch(root, shell.env);
    await settle();
    const ctx = studio();
    /** The last `show_studio` target, delivered to the Studio as the shell's `studio-deeplink`. */
    const deliver = () => {
      const sent = shell.calls.filter((c) => c.cmd === 'show_studio').at(-1);
      applyDeepLink(ctx, across(sent?.args?.target));
    };
    const q = <T extends HTMLElement>(sel: string): T => {
      const el = root.querySelector<T>(sel);
      if (!el) throw new Error(`no ${sel}`);
      return el;
    };
    try {
      q<HTMLButtonElement>('.nt-foot-btn').click();
      deliver();
      expect(ctx.store.select('ui')).toMatchObject({ activeView: 'settings', drawer: null });
      // The card's Routing badge left with M9k.2: the pins live in Settings → Routing.
      expect(root.querySelector('.nt-routing')).toBeNull();

      // An agent writes a file; on the folded pill the ticker names it.
      shell.send({
        kind: 'event',
        event: makeEvent(1000, 'run.paths_observed', { task_id: 't1', paths: ['backend/src/checkout.ts'] }),
      });
      shell.emit('notch-open', { focus: true });
      q('.nt-expanded').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const ticker = q<HTMLButtonElement>('.nt-ticker');
      expect(ticker.hidden).toBe(false);
      ticker.click();
      deliver();
      expect(ctx.store.select('ui').drawer).toEqual({ kind: 'diff', id: 't1', path: 'backend/src/checkout.ts' });
    } finally {
      window.dispatchEvent(new Event('pagehide'));
    }
  });

  it('leaves out a file path the shell would refuse, so the diff still opens without it', async () => {
    const snapshot = makeSnapshot({
      tasks: [makeTask({ task_id: 't1', status: 'RUNNING', plan_key: 'api' })],
      runs: { t1: makeRun({ task_id: 't1' }) },
    });
    const shell = fakeShell([{ state: 'ready' }], snapshot);
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopNotch(root, shell.env);
    await settle();
    const ctx = studio();
    const sent = () => shell.calls.filter((c) => c.cmd === 'show_studio').at(-1)?.args?.target;
    const ticker = () => {
      const el = root.querySelector<HTMLButtonElement>('.nt-ticker');
      if (!el) throw new Error('no ticker');
      return el;
    };
    try {
      shell.emit('notch-open', { focus: true });
      root
        .querySelector('.nt-expanded')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      // An agent's file names hold what they like: a line break, or more than the shell takes.
      let at = 1000;
      for (const path of ['backend/src/a\nb.ts', `backend/src/${'x'.repeat(1100)}.ts`]) {
        shell.send({ kind: 'event', event: makeEvent(at++, 'run.paths_observed', { task_id: 't1', paths: [path] }) });
        expect(ticker().hidden).toBe(false);
        ticker().click();
        expect(sent()).toEqual({ panel: 'diff', id: 't1' });
        applyDeepLink(ctx, across(sent()));
        expect(ctx.store.select('ui').drawer).toEqual({ kind: 'diff', id: 't1' });
      }
    } finally {
      window.dispatchEvent(new Event('pagehide'));
    }
  });

  it('sends a tab and a path only of the forms both sides take', () => {
    expect(sendableLink({ panel: 'settings', tab: 'routing' })).toEqual({ panel: 'settings', tab: 'routing' });
    expect(sendableLink({ panel: 'settings', tab: 'step-2' })).toEqual({ panel: 'settings', tab: 'step-2' });
    for (const tab of ['Routing', 'pins_1', '-pins', 'a'.repeat(33)])
      expect(sendableLink({ panel: 'settings', tab })).toEqual({ panel: 'settings' });
    expect(sendableLink({ panel: 'diff', id: 't1', path: 'a\tb.ts', tab: 'goal' })).toEqual({
      panel: 'diff',
      id: 't1',
      tab: 'goal',
    });
    expect(sendableLink({ panel: 'diff', id: 't1', path: 'é'.repeat(1024) })).toEqual({
      panel: 'diff',
      id: 't1',
      path: 'é'.repeat(1024),
    });
    expect(sendableLink({ approval_id: 'apr_1', reach: 'task' })).toEqual({ approval_id: 'apr_1', reach: 'task' });
  });
});

describe('preferences in the desktop windows (deep review R5)', () => {
  const prefsCalls = (calls: { cmd: string; args?: Record<string, unknown> }[], method: 'GET' | 'POST') =>
    calls.filter(
      (c) => c.cmd === 'friday_request' && c.args?.method === method && String(c.args?.path).endsWith('/ui/prefs'),
    );

  it('read and keep the project’s copy, and stop with the window', async () => {
    const studioShell = fakeShell([{ state: 'ready' }]);
    const studioRoot = document.createElement('div');
    document.body.append(studioRoot);
    await bootDesktopStudio(studioRoot, studioShell.env);
    await settle();
    expect(prefsCalls(studioShell.calls, 'GET')).toHaveLength(1);

    const shell = fakeShell([{ state: 'ready' }]);
    const root = document.createElement('div');
    document.body.append(root);
    await bootDesktopNotch(root, shell.env);
    await settle();
    expect(prefsCalls(shell.calls, 'GET')).toHaveLength(1);
    // The daemon held none: this window's copy became the first.
    expect(prefsCalls(shell.calls, 'POST')).toHaveLength(1);
    shell.emit('toggle-mute', { muted: true });
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    // The change made just before the window closed was sent; nothing is sent after.
    const saved = prefsCalls(shell.calls, 'POST');
    expect(saved).toHaveLength(2);
    expect(saved[1]?.args?.body).toMatchObject({ prefs: { muted: true } });
    shell.emit('toggle-mute', { muted: false });
    await new Promise((r) => setTimeout(r, SAVE_DEBOUNCE_MS + 100));
    expect(prefsCalls(shell.calls, 'POST')).toHaveLength(2);
  });
});

describe('the tray line', () => {
  it('says what runs, what waits and whether Friday is paused', () => {
    const board = makeSnapshot({
      approvals: [makeApproval()],
      tasks: [makeTask({ status: 'RUNNING' })],
    });
    // The fixtures' clock, not the machine's: the approval expires at a fixed time, and a test that
    // read the real clock passed only until that afternoon (LESSONS T-69).
    const now = Date.parse(T0);
    const t = trayState(board, 'live', now);
    expect(t.state).toBe('waiting');
    // The line is the status sentence (M9k.1): what waits, by kind, not only how much.
    expect(t.countsLine).toBe(statusSentence(board, now));
    expect(t.countsLine).toContain('1 needs input (1 approval)');
    expect(trayState(makeSnapshot(), 'live', now).state).toBe('idle');
    expect(trayState(null, 'stopped', now)).toMatchObject({ state: 'error' });
    const paused = makeSnapshot({
      control: { paused: true, reason: null, changed_at: null, changed_by: null, halted_at: null },
    });
    expect(trayState(paused, 'live', now)).toMatchObject({
      paused: true,
      countsLine: expect.stringMatching(/^Paused\./),
    });
  });
});
