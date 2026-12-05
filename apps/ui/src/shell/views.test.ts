/**
 * The three views of the shell (2026-12-05): Canvas, Chat, Settings. Which one a project opens
 * into, what each shows and hides, and where "back to the work" leads.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatKey, lastView, rememberView } from '../chat/state.js';
import { MemoryStorage, makeConversation } from '../chat/test-support.js';
import { recordingContext } from '../mascot/testing.js';
import { flush } from '../panels/test-support.js';
import { type Answers, makeContext } from '../test/context.js';
import { makeSnapshot, PID } from '../test/fixtures.js';
import { h } from '../ui/dom.js';
import { type AreaSet, createShellServices, mountShell, type ShellHandle, type ShellOptions } from './app.js';
import { type AppContext, leaveSettings, openConversation, openDrawer, workViewOf } from './context.js';

function fakeAreas(log: string[] = [], chat = false): AreaSet {
  const part = (name: string) => (_ctx: AppContext, container: HTMLElement) => {
    const el = h('div', { class: `fake-${name}` }, name);
    container.append(el);
    log.push(`mount:${name}`);
    return { el, destroy: () => el.remove() };
  };
  return {
    register: [
      // A drawer the host knows: one that is not registered is closed again at once.
      (c) => {
        c.registry.drawer('inbox', () => ({
          el: h('div', { class: 'fake-inbox' }),
          title: 'Messages',
          destroy: () => undefined,
        }));
      },
    ],
    studio: part('studio'),
    dock: part('dock'),
    palette: part('palette'),
    tray: part('tray'),
    notch: part('notch'),
    ...(chat ? { chat: part('chat') } : {}),
    start: [],
  };
}

const shells: ShellHandle[] = [];
afterEach(() => {
  for (const s of shells.splice(0)) s.destroy();
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

function setup(opts: ShellOptions = {}, o: { areas?: AreaSet; answers?: Answers } = {}) {
  const ctx = makeContext({ snapshot: makeSnapshot(), answers: o.answers });
  const services = createShellServices(ctx.keys);
  const root = h('div');
  document.body.append(root);
  const shell = mountShell(ctx, services, root, o.areas ?? fakeAreas([], true), opts);
  shells.push(shell);
  const r = shell.regions;
  const app = root.querySelector('.sh-app') as HTMLElement;
  const tab = (name: 'Spatial Canvas' | 'Chat' | 'Settings') =>
    r.top.querySelector(`.sh-views [aria-label="${name}"]`) as HTMLButtonElement;
  const view = () => ctx.store.select('ui').activeView;
  const showing = () => ({
    studio: !r.studio.hidden,
    chat: !r.chat.hidden,
    settings: !r.settingsHub.hidden,
    dock: !r.dock.hidden,
    notch: !r.notch.hidden,
    rail: !r.rail.hidden,
  });
  const press = (init: KeyboardEventInit) => ctx.keys.handle(new KeyboardEvent('keydown', init));
  return { ctx, shell, root, r, app, tab, view, showing, press };
}

const CANVAS = { studio: true, chat: false, settings: false, dock: true, notch: true, rail: true };
const CHAT = { studio: false, chat: true, settings: false, dock: false, notch: false, rail: false };
const SETTINGS = { studio: false, chat: false, settings: true, dock: false, notch: false, rail: false };

describe('the shell’s views', () => {
  it('the header switches Canvas | Chat | Settings, in that order, and says which one shows', () => {
    const t = setup();
    const tabs = Array.from(t.r.top.querySelectorAll<HTMLButtonElement>('.sh-views .sh-view-btn'));
    expect(tabs.map((b) => b.textContent)).toEqual(['Canvas', 'Chat', 'Settings']);
    for (const b of tabs) expect(b.type).toBe('button');
    const current = () => tabs.filter((b) => b.getAttribute('aria-current') === 'page').map((b) => b.textContent);
    const active = () => tabs.filter((b) => b.classList.contains('active')).map((b) => b.textContent);
    expect(current()).toEqual(['Canvas']);

    t.tab('Chat').click();
    expect(t.view()).toBe('chat');
    expect(current()).toEqual(['Chat']);
    expect(active()).toEqual(['Chat']);
    expect(t.showing()).toEqual(CHAT);
    expect(t.app.classList.contains('sh-view-chat')).toBe(true);
    expect(t.app.classList.contains('sh-view-settings')).toBe(false);
    expect(t.r.chat.querySelector('.fake-chat')).not.toBeNull();

    t.tab('Settings').click();
    expect(t.view()).toBe('settings');
    expect(current()).toEqual(['Settings']);
    expect(t.showing()).toEqual(SETTINGS);
    expect(t.app.classList.contains('sh-view-chat')).toBe(false);

    t.tab('Spatial Canvas').click();
    expect(t.view()).toBe('canvas');
    expect(current()).toEqual(['Canvas']);
    expect(t.showing()).toEqual(CANVAS);
  });

  it('a shell mounted bare shows the canvas and remembers nothing', () => {
    const t = setup();
    expect(t.view()).toBe('canvas');
    expect(t.showing()).toEqual(CANVAS);
    t.tab('Chat').click();
    expect(localStorage.getItem(chatKey(PID))).toBeNull();
  });

  it('a project opens into the view the boot names', () => {
    const storage = new MemoryStorage();
    const t = setup({ initialView: 'chat', storage });
    expect(t.view()).toBe('chat');
    expect(t.showing()).toEqual(CHAT);
    expect(t.ctx.store.select('ui').workView).toBe('chat');
    expect(lastView(PID, storage)).toBe('chat');
  });

  it('the view the project was left in on this computer comes first, per project', () => {
    const storage = new MemoryStorage();
    rememberView(PID, 'canvas', storage);
    rememberView('proj_000000000000000000000000t2', 'chat', storage);
    const t = setup({ initialView: 'chat', storage });
    expect(t.view()).toBe('canvas');
    expect(t.showing()).toEqual(CANVAS);

    // The view in use is remembered as it changes; Settings is not a view to come back to.
    t.tab('Chat').click();
    expect(lastView(PID, storage)).toBe('chat');
    t.tab('Settings').click();
    expect(lastView(PID, storage)).toBe('chat');
    t.tab('Spatial Canvas').click();
    expect(lastView(PID, storage)).toBe('canvas');
    expect(lastView('proj_000000000000000000000000t2', storage)).toBe('chat');
  });

  it('writes the storage when the view changes, not with every other change of the page', () => {
    const storage = new MemoryStorage();
    const writes = vi.spyOn(storage, 'setItem');
    const t = setup({ initialView: 'chat', storage });
    const after = writes.mock.calls.length;
    t.ctx.store.patch('ui', { selectedTaskId: 'task_1' });
    t.ctx.store.patch('ui', { paletteOpen: true });
    t.ctx.store.patch('ui', { paletteOpen: false });
    expect(writes.mock.calls.length).toBe(after);
  });

  it('a drawer opened from the Chat shows over the Chat', () => {
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() });
    openDrawer(t.ctx, { kind: 'inbox' });
    expect(t.ctx.store.select('ui')).toMatchObject({ activeView: 'chat', drawer: { kind: 'inbox' } });
    expect(t.showing()).toEqual(CHAT);
    // The header's Messages button is the same door.
    t.ctx.store.patch('ui', { drawer: null });
    (t.r.top.querySelector('[aria-label="Messages"]') as HTMLButtonElement).click();
    expect(t.ctx.store.select('ui')).toMatchObject({ activeView: 'chat', drawer: { kind: 'inbox' } });
  });

  it('a pick that opens nothing while the Chat shows is shown on the board: a goal from the palette, a notice', async () => {
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() });
    // What the palette does for a goal: the selection, and nothing else.
    t.ctx.store.patch('ui', { selectedTaskId: 'goal_1' });
    await flush();
    expect(t.view()).toBe('canvas');
    expect(t.showing()).toEqual(CANVAS);
    expect(t.ctx.store.select('ui').selectedTaskId).toBe('goal_1');
  });

  it('a pick that opens a drawer or a dialog for itself leaves the Chat up, under it', async () => {
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() });
    t.ctx.store.patch('ui', { selectedTaskId: 'task_1' });
    openDrawer(t.ctx, { kind: 'inbox' });
    await flush();
    expect(t.ctx.store.select('ui')).toMatchObject({ activeView: 'chat', drawer: { kind: 'inbox' } });
    // A dialog counts the same.
    t.ctx.registry.modal('verify', () => ({ el: h('div'), title: 'Check the work', destroy: () => undefined }));
    t.ctx.store.patch('ui', { selectedTaskId: 'task_2' });
    t.ctx.store.patch('ui', { modal: { kind: 'verify', id: 'task_2' } });
    await flush();
    expect(t.ctx.store.select('ui')).toMatchObject({ activeView: 'chat', modal: { kind: 'verify' } });
    // With that drawer still open, a pick that opens nothing new is shown on the board.
    t.ctx.store.patch('ui', { selectedTaskId: 'goal_1' });
    await flush();
    expect(t.view()).toBe('canvas');
  });

  it('a pick made on the board, or one the person already left, moves nothing', async () => {
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() });
    t.ctx.store.patch('ui', { selectedTaskId: 'goal_1' });
    // The person opened Settings before the pick was looked at: Settings stays.
    t.ctx.store.patch('ui', { activeView: 'settings' });
    await flush();
    expect(t.view()).toBe('settings');
    t.tab('Spatial Canvas').click();
    t.ctx.store.patch('ui', { selectedTaskId: 'task_9' });
    await flush();
    expect(t.view()).toBe('canvas');
    // Taking the selection away shows no other view.
    t.tab('Chat').click();
    t.ctx.store.patch('ui', { selectedTaskId: null });
    await flush();
    expect(t.view()).toBe('chat');
    // A shell that is gone changes nothing.
    t.ctx.store.patch('ui', { selectedTaskId: 'goal_2' });
    t.shell.destroy();
    await flush();
    expect(t.view()).toBe('chat');
  });

  it('a drawer opened while Settings shows returns to the work view the person came from', () => {
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() });
    openDrawer(t.ctx, { kind: 'settings', tab: 'planner' });
    expect(t.ctx.store.select('ui')).toMatchObject({
      activeView: 'settings',
      settingsTab: 'planner',
      workView: 'chat',
    });
    openDrawer(t.ctx, { kind: 'inbox' });
    expect(t.ctx.store.select('ui')).toMatchObject({ activeView: 'chat', drawer: { kind: 'inbox' } });

    // From the canvas, the same door leads back to the canvas.
    t.ctx.store.patch('ui', { drawer: null });
    t.tab('Spatial Canvas').click();
    t.tab('Settings').click();
    openDrawer(t.ctx, { kind: 'inbox' });
    expect(t.view()).toBe('canvas');
  });

  it('leaving Settings (Esc, Ctrl+comma) returns to the last work view, Chat or Canvas', () => {
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() });
    t.tab('Settings').click();
    expect(workViewOf(t.ctx.store.select('ui'))).toBe('chat');
    t.press({ key: 'Escape' });
    expect(t.view()).toBe('chat');
    expect(t.showing()).toEqual(CHAT);
    // Esc belongs to Settings only: in the Chat it changes no view.
    t.press({ key: 'Escape' });
    expect(t.view()).toBe('chat');

    t.press({ key: ',', ctrlKey: true });
    expect(t.view()).toBe('settings');
    t.press({ key: ',', ctrlKey: true });
    expect(t.view()).toBe('chat');

    t.tab('Spatial Canvas').click();
    t.press({ key: ',', ctrlKey: true });
    expect(t.view()).toBe('settings');
    t.press({ key: 'Escape' });
    expect(t.view()).toBe('canvas');

    // Settings shown by a patch of its own (a deep link) still knows where the person was.
    t.tab('Chat').click();
    t.ctx.store.patch('ui', { activeView: 'settings' });
    leaveSettings(t.ctx);
    expect(t.view()).toBe('chat');
    // Outside Settings it does nothing.
    leaveSettings(t.ctx);
    expect(t.view()).toBe('chat');
  });

  it('"Waiting for you" in the header opens the list beside the conversation: the person stays in the Chat', () => {
    // The list's own button closes it again; the fake list hands that button out.
    let collapse: (() => void) | undefined;
    const areas: AreaSet = {
      ...fakeAreas([], true),
      tray: (_ctx, container, o) => {
        collapse = o?.onCollapse;
        const el = h('div', { class: 'fake-tray' });
        container.append(el);
        return { el, destroy: () => el.remove() };
      },
    };
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() }, { areas });
    const waiting = t.r.top.querySelector('.sh-metric-waiting') as HTMLButtonElement;
    expect(t.showing()).toEqual(CHAT);
    waiting.click();
    expect(t.view()).toBe('chat');
    expect(t.showing()).toEqual({ ...CHAT, rail: true });
    expect(t.app.classList.contains('sh-waiting-open')).toBe(true);
    expect(document.activeElement).toBe(t.r.rail);

    // Closed from the list, the Chat has the whole stage again, and the board's rail is not folded away for it.
    collapse?.();
    expect(t.showing()).toEqual(CHAT);
    expect(t.app.classList.contains('sh-waiting-open')).toBe(false);
    t.tab('Spatial Canvas').click();
    expect(t.showing()).toEqual(CANVAS);
    expect(t.r.rail.classList.contains('sh-rail-collapsed')).toBe(false);

    // The shortcut opens and closes it beside a conversation too.
    t.tab('Chat').click();
    t.press({ key: '\\', ctrlKey: true });
    expect(t.showing()).toEqual({ ...CHAT, rail: true });
    t.press({ key: '\\', ctrlKey: true });
    expect(t.showing()).toEqual(CHAT);
  });

  it('"Waiting for you" pressed in Settings shows the list beside the work view the person came from', () => {
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() });
    const waiting = t.r.top.querySelector('.sh-metric-waiting') as HTMLButtonElement;
    t.tab('Settings').click();
    waiting.click();
    expect(t.view()).toBe('chat');
    expect(t.showing()).toEqual({ ...CHAT, rail: true });

    // From the board, and from Settings opened over the board, it is the board's rail as before.
    t.tab('Spatial Canvas').click();
    t.tab('Settings').click();
    waiting.click();
    expect(t.view()).toBe('canvas');
    expect(t.showing()).toEqual(CANVAS);
    expect(document.activeElement).toBe(t.r.rail);
  });

  it('a rail folded away beside the board still opens beside a conversation, and stays folded on the board', () => {
    localStorage.setItem('friday.rail.collapsed', 'true');
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() });
    (t.r.top.querySelector('.sh-metric-waiting') as HTMLButtonElement).click();
    expect(t.showing()).toEqual({ ...CHAT, rail: true });
    expect(t.r.rail.classList.contains('sh-rail-collapsed')).toBe(false);
    t.tab('Spatial Canvas').click();
    expect(t.r.rail.classList.contains('sh-rail-collapsed')).toBe(true);
  });

  it('openConversation shows the Chat from any view and leaves the request for the Chat to take', () => {
    const t = setup();
    t.tab('Settings').click();
    openConversation(t.ctx, 'conv_1', 'turn_2');
    expect(t.view()).toBe('chat');
    expect(t.showing()).toEqual(CHAT);
    expect(t.ctx.store.select('ui').conversation).toEqual({ id: 'conv_1', turn: 'turn_2' });
    // A link from the board knows the goal, not the turn: the Chat finds that goal's message.
    openConversation(t.ctx, 'conv_1', { goal: 'goal_3' });
    expect(t.ctx.store.select('ui').conversation).toEqual({ id: 'conv_1', goal: 'goal_3' });
    openConversation(t.ctx, null);
    expect(t.ctx.store.select('ui').conversation).toEqual({ id: null });
  });

  it('openConversation closes the open panel, which would lie over the conversation it opens', () => {
    const t = setup();
    openDrawer(t.ctx, { kind: 'inbox' });
    expect(document.querySelector('.sh-drawer .fake-inbox')).not.toBeNull();
    openConversation(t.ctx, 'conv_1', { goal: 'goal_3' });
    expect(t.ctx.store.select('ui')).toMatchObject({
      activeView: 'chat',
      drawer: null,
      conversation: { id: 'conv_1', goal: 'goal_3' },
    });
    expect(document.querySelector('.sh-drawer')).toBeNull();
    expect(t.showing()).toEqual(CHAT);
    // From the Chat itself (a row of the list, a link in a notice) it is the same door.
    openDrawer(t.ctx, { kind: 'inbox' });
    expect(t.view()).toBe('chat');
    expect(document.querySelector('.sh-drawer')).not.toBeNull();
    openConversation(t.ctx, null);
    expect(document.querySelector('.sh-drawer')).toBeNull();
  });
});

describe('the shell’s own Chat', () => {
  const answers: Answers = {
    'GET /conversations': { conversations: [makeConversation()] },
    [`GET /conversations/${makeConversation().id}`]: { conversation: makeConversation(), turns: [] },
  };

  it('is mounted with the shell, and reads the conversations only once it shows', async () => {
    const storage = new MemoryStorage();
    rememberView(PID, 'canvas', storage);
    const t = setup({ initialView: 'chat', storage }, { areas: fakeAreas(), answers });
    expect(t.r.chat.querySelector('.ch')).not.toBeNull();
    await flush(60);
    expect(t.ctx.transport.to('GET', '/conversations')).toHaveLength(0);
    t.tab('Chat').click();
    await flush(60);
    expect(t.ctx.transport.to('GET', '/conversations')).toHaveLength(1);
    expect(t.r.chat.querySelector('.ch-row-title')?.textContent).toBe('Where is the menu price rounded?');
    // Its memory is the storage the shell was given.
    expect(JSON.parse(storage.getItem(chatKey(PID)) ?? '{}')).toMatchObject({
      view: 'chat',
      open: makeConversation().id,
    });
    expect(localStorage.getItem(chatKey(PID))).toBeNull();
  });

  it('a project that opens into the Chat reads its conversations at once', async () => {
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() }, { areas: fakeAreas(), answers });
    await flush(60);
    expect(t.view()).toBe('chat');
    expect(t.ctx.transport.to('GET', '/conversations')).toHaveLength(1);
    expect(t.ctx.toasts.filter((x) => x.kind === 'error')).toEqual([]);
  });
});

describe('the tour of the board', () => {
  function withCanvas(): void {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => recordingContext().g as never);
  }
  const spotlight = (t: ReturnType<typeof setup>) =>
    t.r.overlays.querySelector('.sh-tour')?.firstElementChild as HTMLElement;

  it('starts the first time the board shows, not over the Chat it has nothing to point at', () => {
    withCanvas();
    const t = setup({ initialView: 'chat', storage: new MemoryStorage() });
    t.ctx.store.patch('prefs', { motion: 'reduce' });
    expect(t.ctx.toasts.filter((x) => x.kind === 'error')).toEqual([]);
    expect(spotlight(t).hidden).toBe(true);
    t.tab('Settings').click();
    expect(spotlight(t).hidden).toBe(true);
    t.tab('Spatial Canvas').click();
    expect(spotlight(t).hidden).toBe(false);
  });

  it('starts with the shell where the project opens on the board', () => {
    withCanvas();
    const t = setup();
    expect(t.ctx.toasts.filter((x) => x.kind === 'error')).toEqual([]);
    expect(spotlight(t).hidden).toBe(false);
  });
});
