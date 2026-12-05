/**
 * The Settings Hub keeps what the Settings drawer offered: the desktop's native planner steps, the
 * daily budget and the config file in the Planner, the shortcuts by name with why one is not active,
 * and starting at sign-in that always shows the shell's answer.
 */
import type { BrainStatusView } from '@friday/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../platform/transport.js';
import type { DesktopCommands, DesktopShortcut } from '../shell/context.js';
import { makeContext } from '../test/context.js';
import { makeRun, makeSnapshot } from '../test/fixtures.js';
import { mountSettingsHub } from './settings-hub.js';
import { buttonBy, flush, type } from './test-support.js';

const brain = (over: Partial<BrainStatusView> = {}): BrainStatusView => ({
  provider: 'anthropic',
  model: 'claude-sonnet-5',
  remote: true,
  allow_remote: false,
  approved_here: false,
  endpoint: null,
  ignored_base_url: null,
  key: 'missing',
  planner_available: false,
  reason: 'no key',
  auto_approve: false,
  escalate_after_failures: 2,
  max_replans: 3,
  daily_budget_usd: 5,
  spent_today_usd: 0,
  cursor: 0,
  head: 0,
  ...over,
});

/** A context on the desktop platform, its shell commands faked. */
function desktopContext(over: Partial<BrainStatusView> = {}, desktop: Partial<DesktopCommands> = {}) {
  const ctx = makeContext({ snapshot: makeSnapshot({ brain: brain(over) }) });
  const opened: string[] = [];
  const shell = {
    shortcuts: async (): Promise<DesktopShortcut[]> => [],
    setShortcut: vi.fn(async () => [] as DesktopShortcut[]),
    restart: async () => true,
    storeKey: vi.fn(async () => true),
    allowSpending: vi.fn(async () => true),
    autostart: async () => false,
    setAutostart: vi.fn(async (on: boolean) => on),
    testNotification: async () => true,
    ...desktop,
  };
  (ctx as { platform: unknown }).platform = {
    kind: 'tauri',
    openInEditor: (p: string) => opened.push(p),
    copy: async () => true,
    requestNotifications: async () => 'granted',
    desktop: shell,
  };
  return { ctx, shell, opened };
}

function hubAt(ctx: ReturnType<typeof makeContext>, tab: string) {
  ctx.store.patch('ui', { settingsTab: tab });
  const hub = mountSettingsHub(ctx);
  document.body.append(hub.el);
  return hub;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('the Settings Hub, Planner', () => {
  it("offers the desktop's own dialogs, the daily budget and the config file while the planner is not ready", async () => {
    const { ctx, shell, opened } = desktopContext();
    const hub = hubAt(ctx, 'planner');
    const el = hub.el;
    expect(el.textContent).toContain('You can always write plans yourself');
    // The anthropic steps' budget, not the Claude Code switch's.
    const budget = el.querySelector('input[type="number"]:not(.pn-qs-budget)') as HTMLInputElement;
    type(budget, '7');
    expect(el.textContent).toContain('friday brain allow-remote --budget 7');
    buttonBy(el, 'Store the key…').click();
    await flush();
    expect(shell.storeKey).toHaveBeenCalledWith('anthropic');
    expect(ctx.toasts.at(-1)).toEqual({ kind: 'success', text: 'The key is stored' });
    buttonBy(el, 'Allow spending up to $7.00 a day…').click();
    await flush();
    // Anthropic is the provider the shell approves when none is named.
    expect(shell.allowSpending).toHaveBeenCalledWith(7, undefined);
    buttonBy(el, 'Open config.yaml in VS Code').click();
    expect(opened.at(-1)).toMatch(/\.friday[\\/]config\.yaml$/);
    hub.destroy();
  });

  it('offers a planner on this machine no key, no spending and no budget', () => {
    const { ctx } = desktopContext({ provider: 'local', model: 'qwen2.5:7b', remote: false, key: 'not needed' });
    const hub = hubAt(ctx, 'planner');
    expect(() => buttonBy(hub.el, 'Store the key…')).toThrow();
    expect(hub.el.querySelector('input[type="number"]:not(.pn-qs-budget)')).toBeNull();
    expect(hub.el.textContent).toContain('friday doctor');
    expect(hub.el.textContent).not.toContain('Allow spending');
    hub.destroy();
  });

  it('shows no Anthropic key steps beside a planner that is, or is about to be, Claude Code', () => {
    // Chosen by this person and not running yet: the steps for a key would lead nowhere.
    const wanted = { here: 'claude-code', project: 'anthropic', wanted: 'claude-code' };
    const found = { found: true, allowed: true, approved: false, project_budget_usd: 5 };
    const { ctx } = desktopContext({ choice: wanted, claude_code: found });
    const hub = hubAt(ctx, 'planner');
    expect(hub.el.textContent).toContain('Plan with your Claude Code sign-in');
    expect(hub.el.textContent).not.toContain('Store the key…');
    expect(hub.el.textContent).not.toContain('friday secrets set anthropic');
    hub.destroy();
    // Running through it: the switch stays, where a person turns it off again.
    const on = desktopContext({
      provider: 'claude-code',
      key: 'not needed',
      planner_available: true,
      choice: wanted,
      claude_code: { ...found, approved: true },
    });
    const ready = hubAt(on.ctx, 'planner');
    expect(ready.el.textContent).toContain('Friday plans through Claude Code.');
    expect(ready.el.textContent).toContain('I’ll write plans myself instead');
    ready.destroy();
  });

  it('keeps what is typed while the board moves, and leaves no listener behind when it is drawn again', () => {
    const { ctx } = desktopContext();
    // Every subscription to the store is counted, and counted off when it is ended.
    const real = ctx.store.subscribe.bind(ctx.store);
    let live = 0;
    (ctx.store as { subscribe: unknown }).subscribe = ((...args: Parameters<typeof real>) => {
      live += 1;
      const stop = real(...args);
      let stopped = false;
      return () => {
        if (!stopped) live -= 1;
        stopped = true;
        stop();
      };
    }) as typeof real;
    const hub = hubAt(ctx, 'planner');
    const mounted = live;
    const budget = hub.el.querySelector('input[type="number"]:not(.pn-qs-budget)') as HTMLInputElement;
    type(budget, '9');
    // Events arrive: `head` and `cursor` move with each one, and nothing the page shows changes.
    for (let i = 1; i <= 5; i += 1) {
      const board = ctx.store.select('board');
      ctx.store.setState({ board: board && { ...board, head: 10 + i, brain: brain({ head: 10 + i, cursor: i }) } });
    }
    expect(hub.el.querySelector('input[type="number"]:not(.pn-qs-budget)')).toBe(budget);
    expect(budget.value).toBe('9');
    expect(live).toBe(mounted);
    // The planner's state changing draws the page again: what the drawing before subscribed to is ended.
    for (const key of ['stored', 'missing', 'stored', 'missing'] as const) {
      const board = ctx.store.select('board');
      ctx.store.setState({ board: board && { ...board, brain: brain({ key }) } });
    }
    expect(hub.el.querySelector('input[type="number"]:not(.pn-qs-budget)')).not.toBe(budget);
    expect(live).toBe(mounted);
    // Another tab, and back: the same.
    ctx.store.patch('ui', { settingsTab: 'policy' });
    ctx.store.patch('ui', { settingsTab: 'planner' });
    expect(live).toBe(mounted);
    hub.destroy();
    expect(live).toBe(0);
  });

  it("follows the planner's state: once it can plan, the steps go", () => {
    const { ctx } = desktopContext();
    const hub = hubAt(ctx, 'planner');
    expect(hub.el.textContent).toContain('Store the key…');
    const board = ctx.store.select('board');
    ctx.store.setState({ board: board && { ...board, brain: brain({ key: 'stored', planner_available: true }) } });
    expect(hub.el.textContent).not.toContain('Store the key…');
    expect(hub.el.textContent).toContain('ready');
    hub.destroy();
  });
});

describe('the Settings Hub, Desktop', () => {
  it('names each shortcut by what it does, says why one is not active, and redraws from the answer to Set', async () => {
    const setShortcut = vi.fn(
      async (): Promise<DesktopShortcut[]> => [
        { id: 'studio', accel: 'Ctrl+Alt+Shift+B', state: 'skipped', note: 'the keyboard layout types a letter' },
      ],
    );
    const { ctx } = desktopContext(
      {},
      {
        shortcuts: async () => [
          { id: 'studio', accel: 'Ctrl+Alt+Shift+F', state: 'registered' },
          { id: 'notch', accel: 'Ctrl+Alt+Shift+N', state: 'in_use' },
        ],
        setShortcut,
      },
    );
    const hub = hubAt(ctx, 'desktop');
    await flush();
    expect(hub.el.textContent).toContain('Show the Studio');
    expect(hub.el.textContent).toContain('Not active: in use');
    expect(hub.el.textContent).not.toContain('Not active: registered');
    const keys = hub.el.querySelector('input[aria-label="Keys for: Show the Studio"]') as HTMLInputElement;
    type(keys, 'Ctrl+Alt+Shift+B');
    buttonBy(hub.el, 'Set').click();
    await flush();
    expect(setShortcut).toHaveBeenCalledWith('studio', 'Ctrl+Alt+Shift+B');
    expect(hub.el.textContent).toContain('Not active: skipped. the keyboard layout types a letter');
    hub.destroy();
  });

  it('shows the shell’s answer for starting at sign-in, and puts a refused change back', async () => {
    let answer: boolean | Error = true;
    const { ctx } = desktopContext(
      {},
      {
        autostart: async () => false,
        setAutostart: vi.fn(async () => {
          if (answer instanceof Error) throw answer;
          return answer;
        }),
      },
    );
    const hub = hubAt(ctx, 'desktop');
    const box = [...hub.el.querySelectorAll('input[type="checkbox"]')].at(-1) as HTMLInputElement;
    expect(box.disabled).toBe(true);
    await flush();
    expect(box.disabled).toBe(false);
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await flush();
    expect(box.checked).toBe(true);
    expect(ctx.toasts.at(-1)?.text).toBe('Friday starts when you sign in to Windows');
    answer = new Error('refused');
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    await flush();
    expect(box.checked).toBe(true);
    hub.destroy();
  });

  it('says so when the desktop app does not answer whether it starts at sign-in', async () => {
    const { ctx } = desktopContext(
      {},
      {
        autostart: async () => {
          throw new Error('no answer');
        },
      },
    );
    const hub = hubAt(ctx, 'desktop');
    await flush();
    expect(hub.el.textContent).toContain('The desktop app did not say whether it starts when you sign in.');
    hub.destroy();
  });
});

describe('the Settings Hub, Policy and Friday', () => {
  it('names exactly what is trusted, with its hash, before trusting it', async () => {
    const policy = {
      policy: {
        version: 'v1',
        loosening: [{ source: '.friday/policy.yaml', setting: 'autonomy.git.push', from: 'manual', to: 'auto' }],
        loosening_hash: 'abc123def4567890',
        trusted: false,
      },
    };
    const ctx = makeContext({
      answers: { 'GET /policy': policy, 'POST /policy/trust': { policy: { ...policy.policy, trusted: true } } },
    });
    ctx.confirmAnswer = true;
    const hub = hubAt(ctx, 'policy');
    await flush();
    buttonBy(hub.el, 'Trust this list').click();
    await flush();
    expect(ctx.confirms.at(-1)?.body).toEqual([
      'Agents may push to a remote without asking (autonomy.git.push: manual → auto, .friday/policy.yaml)',
      expect.stringContaining('records trust in exactly this'),
    ]);
    // A daemon that names no setting by itself is asked for the whole list, as it always was.
    expect(ctx.transport.to('POST', '/policy/trust').map((c) => c.body)).toEqual([
      { loosening_hash: 'abc123def4567890' },
    ]);
    hub.destroy();
  });

  it('trusts one setting at a time: each waits with its own button, and what is in force says so (2026-11-18)', async () => {
    const items = [
      {
        id: 'id_install',
        trusted: true,
        source: 'config.yaml',
        setting: 'autonomy.package.install',
        from: 'review',
        to: 'auto',
      },
      { id: 'id_land', trusted: false, source: 'config.yaml', setting: 'landing.mode', from: 'ask', to: 'goal' },
      {
        id: 'id_verify',
        trusted: false,
        source: 'config.yaml',
        setting: 'verification.auto_on_completion',
        from: 'false',
        to: 'true',
      },
    ];
    let now = items;
    const view = () => ({
      policy: { version: 'v1', loosening: now, loosening_hash: 'h_all', trusted: now.every((l) => l.trusted) },
    });
    const ctx = makeContext({
      answers: {
        'GET /policy': () => view(),
        'POST /policy/trust': (c: { body: unknown }) => {
          const ids = (c.body as { items: string[] }).items;
          now = now.map((l) => (ids.includes(l.id) ? { ...l, trusted: true } : l));
          return view();
        },
      },
    });
    ctx.confirmAnswer = true;
    const hub = hubAt(ctx, 'policy');
    await flush();
    expect(hub.el.textContent).toContain('2 of 3 wait for your trust');
    // The rows of what the project's files ask for (each names the file it is set in).
    const asked = (root: Element) =>
      [...root.querySelectorAll('.pn-list .pn-item')].filter((li) => li.querySelector('.pn-loosening-source'));
    const rows = asked(hub.el);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain('in force');
    expect(rows[0]?.querySelector('button')).toBeNull();
    // One click, one setting: the question names it alone, and only its id is sent.
    const trustButton = rows[1]?.querySelector('button');
    if (!trustButton) throw new Error('Expected a trust button for the second setting');
    trustButton.click();
    await flush();
    expect(ctx.confirms.at(-1)?.title).toBe('Trust this setting on this computer?');
    expect(ctx.confirms.at(-1)?.body).toHaveLength(2);
    expect(String(ctx.confirms.at(-1)?.body?.[0])).toContain('landing.mode');
    expect(ctx.transport.to('POST', '/policy/trust').map((c) => c.body)).toEqual([{ items: ['id_land'] }]);
    await flush();
    expect(hub.el.textContent).toContain('1 of 3 wait for your trust');
    hub.destroy();

    // On the desktop the shell asks, in its own window: the page asks nothing first.
    const desk = makeContext({ answers: { 'GET /policy': () => view(), 'POST /policy/trust': () => view() } });
    (desk as { platform: unknown }).platform = { ...desk.platform, kind: 'tauri', desktop: {} };
    const hub2 = hubAt(desk, 'policy');
    await flush();
    (asked(hub2.el).flatMap((li) => [...li.querySelectorAll('button')])[0] as HTMLButtonElement).click();
    await flush();
    expect(desk.confirms).toHaveLength(0);
    expect(desk.transport.to('POST', '/policy/trust').map((c) => c.body)).toEqual([{ items: ['id_verify'] }]);
    hub2.destroy();
  });

  it('says how to start Friday again before stopping it, and follows the worktrees in use', async () => {
    const ctx = makeContext();
    ctx.confirmAnswer = false;
    const hub = hubAt(ctx, 'friday');
    expect(hub.el.textContent).toContain('Task folders in use: 0');
    buttonBy(hub.el, 'Stop Friday').click();
    await flush();
    expect(ctx.confirms.at(-1)?.body).toContain(
      'The work in the task folders is kept. Start Friday again from its shortcut or the desktop app.',
    );
    const board = ctx.store.select('board');
    ctx.store.setState({
      board: board && {
        ...board,
        runs: { r1: makeRun({ run_id: 'r1', status: 'ACTIVE', workspace: 'ready', execution_root: 'C:/wt/a' }) },
      },
    });
    expect(hub.el.textContent).toContain('Task folders in use: 1');
    hub.destroy();
  });
});

describe('the Settings Hub, what was added on 2026-11-17', () => {
  const NOTHING = { policy: { loosening: [], loosening_hash: null, trusted: true } };
  const CHECKS = {
    checks: [],
    suggested: [
      { name: 'tests', kind: 'test', command: 'npm', args: ['run', 'test'], script: 'test', runs: 'vitest run' },
    ],
    manager: 'npm',
  };

  it('lists Checks and Permissions among its pages, by those names', () => {
    const hub = hubAt(makeContext(), 'look');
    const names = [...hub.el.querySelectorAll('.hub-item')].map((b) => b.textContent);
    expect(names).toContain('Checks');
    expect(names).toContain('Permissions');
    expect(names).not.toContain('Policy & Trust');
    hub.destroy();
  });

  it('Checks holds the project’s own checks, with what package.json suggests, and the automatic switch', async () => {
    const ctx = makeContext({ answers: { 'GET /config/checks': CHECKS, 'GET /policy': NOTHING } });
    const hub = hubAt(ctx, 'checks');
    await flush();
    expect(hub.el.querySelector('[data-setup="checks"]')?.textContent).toContain('npm run test');
    expect(hub.el.querySelector('[data-setup="verify"]')?.textContent).toContain('Check the work automatically');
    // The switch moved here from the page of permissions.
    ctx.store.patch('ui', { settingsTab: 'policy' });
    await flush();
    expect(hub.el.querySelector('[data-setup="verify"]')).toBeNull();
    expect(hub.el.querySelector('[data-setup="permissions"]')?.textContent).toContain(
      'What agents may do without asking',
    );
    expect(hub.el.textContent).toContain('What this computer trusts');
    hub.destroy();
  });

  it('the Planner says what planning may spend once it was allowed, and whether plans wait', () => {
    const ready = {
      key: 'stored' as const,
      planner_available: true,
      reason: null,
      allow_remote: true,
      approved_here: true,
    };
    const { ctx } = desktopContext({
      ...ready,
      spending: { provider: 'anthropic', approved: true, yours_usd: 3, project_usd: 5 },
    });
    const hub = hubAt(ctx, 'planner');
    expect(hub.el.querySelector('[data-setup="spending"]')?.textContent).toContain('Up to $3.00 a day');
    expect(hub.el.querySelector('[data-setup="auto-approve"]')?.textContent).toContain('Start plans without asking me');
    hub.destroy();
    // Not allowed here yet: the steps that allow it are shown, and no card to change a limit.
    const before = desktopContext({
      spending: { provider: 'anthropic', approved: false, yours_usd: null, project_usd: 5 },
    });
    const hub2 = hubAt(before.ctx, 'planner');
    expect(hub2.el.querySelector('[data-setup="spending"]')).toBeNull();
    expect(hub2.el.querySelector('[data-setup="auto-approve"]')).not.toBeNull();
    hub2.destroy();
  });

  it('allows planning with a key for the project from the page: asked, said to be shared, then a restart', async () => {
    const restart = vi.fn(async () => true);
    const { ctx } = desktopContext({ allow_remote: false }, { restart });
    const hub = hubAt(ctx, 'planner');
    ctx.confirmAnswer = false;
    buttonBy(hub.el, 'Allow it for this project').click();
    await flush();
    expect(ctx.transport.to('POST', '/config/settings')).toHaveLength(0);
    ctx.confirmAnswer = true;
    buttonBy(hub.el, 'Allow it for this project').click();
    await flush();
    expect([ctx.confirms.at(-1)?.body].flat().join(' ')).toContain('which your team shares');
    expect(ctx.transport.to('POST', '/config/settings').map((c) => c.body)).toEqual([
      { set: { 'providers.anthropic.allow_remote': true } },
    ]);
    expect(restart).toHaveBeenCalledOnce();
    hub.destroy();
    // A project that allows it already is not asked.
    const allowed = desktopContext({ allow_remote: true });
    const hub2 = hubAt(allowed.ctx, 'planner');
    expect(buttonBy(hub2.el, 'Allow it for this project').hidden).toBe(true);
    hub2.destroy();
  });
});

describe("the Settings Hub, Friday's brain and the workers (2026-12-05)", () => {
  const catalog = [
    {
      model: 'openai/gpt-6.1-sol',
      connections: [{ provider: 'codex', label: 'Codex', ready: true, reason: null, metered: false }],
    },
  ];
  const withBrain = (recommended: unknown) =>
    makeContext({
      snapshot: makeSnapshot({
        brain: brain({
          planners: [],
          brain_choice: { saved: null, source: 'project', restart_required: false },
        }),
      }),
      answers: {
        'GET /brain/catalog': { models: catalog, recommended_brain: recommended },
        'POST /brain/choice': brain(),
      },
    });

  it('hands the picker the pair Friday recommends, and one press saves it', async () => {
    const ctx = withBrain({ model: 'openai/gpt-6.1-sol', provider: 'codex' });
    const hub = hubAt(ctx, 'planner');
    await flush();
    buttonBy(hub.el, 'Use recommended brain').click();
    await flush();
    expect(ctx.transport.to('POST', '/brain/choice').map((c) => c.body)).toEqual([
      { choice: { model: 'openai/gpt-6.1-sol', provider: 'codex' } },
    ]);
    hub.destroy();
  });

  it('offers no one-press choice when Friday recommends none', async () => {
    for (const none of [null, undefined]) {
      const ctx = withBrain(none);
      const hub = hubAt(ctx, 'planner');
      await flush();
      const labels = [...hub.el.querySelectorAll('button')].map((b) => b.textContent);
      expect(labels).toContain('Save brain choice');
      expect(labels).not.toContain('Use recommended brain');
      hub.destroy();
    }
  });

  it('names the card of what runs each kind of task "Worker routing"', () => {
    const hub = hubAt(makeContext(), 'routing');
    const titles = [...hub.el.querySelectorAll('.hub-card-title')].map((t) => t.textContent);
    expect(titles).toContain('Worker routing');
    hub.destroy();
  });
});

describe('the Settings Hub, the way back to a dialog (2026-12-05)', () => {
  const back = { modal: { kind: 'start-agent' as const }, label: 'Back to Start an agent' };

  it('goes back over the view Settings was opened from: the Chat stays the Chat', () => {
    const ctx = makeContext();
    ctx.store.patch('ui', { activeView: 'settings', workView: 'chat', settingsBack: back });
    const hub = hubAt(ctx, 'look');
    buttonBy(hub.el, 'Back to Start an agent').click();
    expect(ctx.store.select('ui')).toMatchObject({
      activeView: 'chat',
      settingsBack: null,
      modal: { kind: 'start-agent' },
    });
    hub.destroy();
  });

  it('goes back to the Canvas when Settings was opened from it, or from a Friday that remembers no view', () => {
    for (const workView of ['canvas', undefined] as const) {
      const ctx = makeContext();
      ctx.store.patch('ui', { activeView: 'settings', settingsBack: back, ...(workView ? { workView } : {}) });
      const hub = hubAt(ctx, 'look');
      buttonBy(hub.el, 'Back to Start an agent').click();
      expect(ctx.store.select('ui').activeView).toBe('canvas');
      hub.destroy();
    }
  });
});

describe('the Settings Hub, Worker routing (2026-12-05)', () => {
  const claude = {
    model: 'claude-sonnet-5-5',
    model_label: 'Claude Sonnet 5.5',
    connection: 'claude-code',
    connection_label: 'Claude Code',
  };
  const key = {
    model: 'claude-opus-5-5',
    model_label: 'Claude Opus 5.5',
    connection: 'api-anthropic',
    connection_label: 'Anthropic API',
    metered: true,
  };
  const workers = [
    {
      role: 'frontend',
      label: 'Frontend',
      model: 'openai/gpt-6.1-sol',
      connection: 'codex',
      effort: 'medium',
      effort_host_controlled: false,
      reason: 'Highest frontend ranking among ready connections.',
      fallback: { kind: 'route', ...claude, effort: 'high', effort_host_controlled: false, reason: 'next' },
      fallback_options: [claude, key],
      personal: null,
    },
    {
      role: 'review',
      label: 'Review',
      model: 'openai/gpt-6.1-sol',
      connection: 'cursor',
      effort: null,
      effort_host_controlled: true,
      reason: 'The only ready connection for reviews.',
      fallback: { kind: 'route', ...key, effort: 'medium', effort_host_controlled: false, reason: 'You chose it.' },
      fallback_options: [key],
      personal: {
        model: null,
        effort: null,
        fallback: { mode: 'route', model: key.model, connection: key.connection },
      },
    },
    {
      role: 'docs',
      label: 'Docs',
      model: 'openai/gpt-6.1-sol',
      connection: 'codex',
      effort: 'low',
      effort_host_controlled: false,
      reason: 'Highest docs ranking among ready connections.',
      fallback: { kind: 'none', reason: 'Only Codex can run this kind of task now.' },
      fallback_options: [],
      personal: null,
    },
  ];
  const catalog = {
    models: [
      { id: 'openai/gpt-6.1-sol', vendors: ['codex'] },
      { id: 'claude-sonnet-5-5', vendors: ['claude-code'] },
    ],
    evidence: [],
    settings: {},
  };
  const routingCard = (el: HTMLElement) =>
    [...el.querySelectorAll<HTMLElement>('.hub-card')].find(
      (card) => card.querySelector('.hub-card-title')?.textContent === 'Worker routing',
    ) as HTMLElement;
  const rows = (section: Element | undefined) =>
    [...(section?.querySelectorAll('.pn-worker-pair > div') ?? [])].map((row) =>
      [...row.children].map((x) => x.textContent ?? ''),
    );
  const select = (section: Element, label: string) => {
    const l = [...section.querySelectorAll('label')].find((x) => x.textContent === label);
    return section.querySelector(`#${l?.getAttribute('for')}`) as HTMLSelectElement;
  };

  it('shows the pair of each kind of task: primary, and Fallback on quota with model, connection and effort', async () => {
    const ctx = makeContext({ answers: { 'GET /routing/preferences': { workers }, 'GET /models': catalog } });
    const hub = hubAt(ctx, 'routing');
    await flush();
    const card = routingCard(hub.el);
    const [frontend, review, docs] = [...card.querySelectorAll('.pn-worker-preference')];
    expect(card.querySelectorAll('.pn-worker-preference')).toHaveLength(3);
    expect(frontend?.querySelector('h4')?.textContent).toBe('Frontend');
    expect(rows(frontend)).toEqual([
      ['Primary', 'GPT-6.1 Sol · Codex · medium effort'],
      ['Fallback on quota', 'Claude Sonnet 5.5 · Claude Code · high effort'],
    ]);
    // "Set in editor" where the tool controls the effort, and "Charged per use" as a chip.
    expect(rows(review)[0]).toEqual(['Primary', 'GPT-6.1 Sol · Cursor CLI · effort: Set in editor']);
    expect(review?.querySelector('.pn-worker-fallback .pn-charged')?.textContent).toBe('Charged per use');
    expect(frontend?.querySelector('.pn-charged')).toBeNull();
    // "No fallback available" comes with its reason.
    expect(rows(docs)[1]).toEqual([
      'Fallback on quota',
      'No fallback available',
      'Only Codex can run this kind of task now.',
    ]);
    hub.destroy();
  });

  it('saves a changed fallback, or Wait for primary, and shows the pair Friday answers with', async () => {
    const saved = workers.map((w) => (w.role === 'frontend' ? { ...w, fallback: { kind: 'wait' } } : w));
    const ctx = makeContext({
      answers: {
        'GET /routing/preferences': { workers },
        'GET /models': catalog,
        'POST /routing/preferences': { workers: saved },
      },
    });
    const hub = hubAt(ctx, 'routing');
    await flush();
    const frontend = routingCard(hub.el).querySelector('.pn-worker-preference') as HTMLElement;
    const fallback = select(frontend, 'Fallback on quota');
    expect([...fallback.options].map((o) => o.textContent)).toEqual([
      'Automatic',
      'Wait for primary',
      'Claude Sonnet 5.5 · Claude Code',
      'Claude Opus 5.5 · Anthropic API · Charged per use',
    ]);
    fallback.value = 'wait';
    fallback.dispatchEvent(new Event('change', { bubbles: true }));
    buttonBy(frontend, 'Save preference').click();
    await flush();
    expect(ctx.transport.to('POST', '/routing/preferences').map((c) => c.body)).toEqual([
      { role: 'frontend', preference: { model: null, effort: null, fallback: { mode: 'wait' } } },
    ]);
    expect(rows(routingCard(hub.el).querySelector('.pn-worker-preference') ?? undefined)[1]).toEqual([
      'Fallback on quota',
      'Wait for primary',
    ]);
    expect(ctx.toasts.map((t) => [t.kind, t.text])).toEqual([['success', 'Worker preference saved']]);
    hub.destroy();
  });

  it('shows a refused save beside the control, in the daemon’s words, and keeps the choice', async () => {
    const ctx = makeContext({
      answers: {
        'GET /routing/preferences': { workers },
        'GET /models': catalog,
        'POST /routing/preferences': () => {
          throw new ApiError(
            400,
            'COS-1001',
            'invalid_request',
            'Claude Sonnet 5.5 through Claude Code cannot be the fallback: it uses the same quota as the primary.',
          );
        },
      },
    });
    const hub = hubAt(ctx, 'routing');
    await flush();
    const frontend = routingCard(hub.el).querySelector('.pn-worker-preference') as HTMLElement;
    const fallback = select(frontend, 'Fallback on quota');
    fallback.value = 'route:claude-sonnet-5-5@claude-code';
    fallback.dispatchEvent(new Event('change', { bubbles: true }));
    buttonBy(frontend, 'Save preference').click();
    await flush();
    const alert = frontend.querySelector<HTMLElement>('[role="alert"].pn-worker-error');
    expect(alert?.hidden).toBe(false);
    expect(alert?.textContent).toBe(
      'Claude Sonnet 5.5 through Claude Code cannot be the fallback: it uses the same quota as the primary. (COS-1001)',
    );
    // Said where the choice was made, not in a toast that leaves; the card is as the person left it.
    expect(ctx.toasts).toEqual([]);
    expect(frontend.isConnected).toBe(true);
    expect(fallback.value).toBe('route:claude-sonnet-5-5@claude-code');
    hub.destroy();
  });

  it('says so when the recommendations cannot be read', async () => {
    const ctx = makeContext({
      answers: {
        'GET /routing/preferences': () => {
          throw new Error('offline');
        },
      },
    });
    const hub = hubAt(ctx, 'routing');
    await flush();
    expect(routingCard(hub.el).textContent).toContain('Worker recommendations could not be loaded.');
    hub.destroy();
  });
});
