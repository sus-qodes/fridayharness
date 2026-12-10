import type { BrainStatusView } from '@friday/protocol';
import { describe, expect, it } from 'vitest';
import { Registry } from '../shell/context.js';
import { makeContext } from '../test/context.js';
import { makeHarness, makeSnapshot, makeTask } from '../test/fixtures.js';
import { checklist, gettingStarted } from './getting-started.js';
import { registerPanels } from './index.js';
import { buttonBy } from './test-support.js';

const brain = (over: Partial<BrainStatusView> = {}): BrainStatusView =>
  ({
    provider: 'anthropic',
    model: 'claude-sonnet-5',
    remote: true,
    allow_remote: true,
    approved_here: true,
    key: 'stored',
    planner_available: true,
    reason: null,
    ...over,
  }) as BrainStatusView;

describe('getting started', () => {
  it('lists every item from the board', () => {
    const items = checklist(
      makeSnapshot({
        brain: brain({ planner_available: false, approved_here: false }),
        verification: { checks: [], auto_on_completion: false },
        project: { ...makeSnapshot().project, has_commit: false },
      }),
    );
    // What there is to do; "Friday is running" no longer stands first, always ticked (2026-11-17).
    // No agent is connected, and that is nothing to do: Friday starts the worker a task needs (2026-12-05).
    expect(items.map((i) => [i.id, i.done])).toEqual([
      ['agent', true],
      ['planner', false],
      ['checks', false],
      ['commit', false],
      ['notify', false],
    ]);
    expect(items[1]?.detail).toBe(
      'To turn on planning, allow planning to spend on this computer. You can always write plans yourself.',
    );
    expect(items[2]?.detail).toMatch(/Friday runs only its built-in checks/);
    // The way to fix it is the page that suggests them, not a file to write by hand (2026-11-17).
    expect(items[2]?.fix).toEqual({ label: 'Settings > Checks', action: 'checks' });
    expect(items[3]?.detail).toMatch(
      /every agent works in your own project folder instead of an isolated copy for its task/i,
    );
  });

  it('counts only harnesses that are not terminated', () => {
    const none = 'Friday starts an agent when a task needs one';
    expect(checklist(makeSnapshot({ harnesses: [makeHarness({ status: 'TERMINATED' })] }))[0]?.title).toBe(none);
    // A session that left, or is trying to come back, is not a connected agent.
    for (const status of ['DISCONNECTED', 'RECONNECTING'] as const) {
      expect(checklist(makeSnapshot({ harnesses: [makeHarness({ status })] }))[0]?.title, status).toBe(none);
    }
    for (const status of ['REGISTERED', 'READY', 'BUSY'] as const) {
      expect(checklist(makeSnapshot({ harnesses: [makeHarness({ status })] }))[0], status).toMatchObject({
        done: true,
        title: 'An agent is connected',
      });
    }
    expect(checklist(makeSnapshot({ harnesses: [makeHarness(), makeHarness({ harness_id: 'h2' })] }))[0]?.title).toBe(
      '2 agents are connected',
    );
    expect(checklist(makeSnapshot({ brain: brain() }))[1]?.done).toBe(true);
    expect(checklist(makeSnapshot({ brain: null }))[1]?.detail).toMatch(/isn’t running/);
  });

  it('sends nobody to Agents for a worker: it says what Friday does, or why it could not (2026-12-05)', () => {
    const agent = (tasks: Parameters<typeof makeTask>[0][]) =>
      checklist(makeSnapshot({ harnesses: [], tasks: tasks.map((t) => makeTask(t)) }))[0];
    // Nothing connected and nothing waiting: not a thing to do.
    expect(agent([])).toMatchObject({ done: true, title: 'Friday starts an agent when a task needs one', detail: '' });
    // Friday is starting one for a ready task: still nothing to do.
    expect(
      agent([{ status: 'READY', waits_for: 'worker_starting', delegation_note: 'Friday is starting Codex for it' }]),
    ).toMatchObject({ done: true, title: 'Friday is starting an agent' });
    // Friday could not: the reason is Friday's own, and Agents is a detail under it.
    const why =
      "Codex is turned off in Friday's setup on this computer. Turn it on again there, or choose another tool for this type of task under Settings, Worker routing";
    const blocked = agent([
      { status: 'READY', waits_for: 'worker_starting', delegation_note: 'Friday is starting Codex for it' },
      {
        task_id: 'task_0000000000000000000000aa02',
        status: 'READY',
        waits_for: 'worker_blocked',
        delegation_note: why,
      },
    ]);
    expect(blocked).toMatchObject({
      done: false,
      title: 'Friday couldn’t start an agent for a task',
      detail: `${why}. Open Agents to see what’s connected.`,
      fix: { label: 'View agents', action: 'agents' },
    });
    // A wait that is about something else (its turn, a dependency) says nothing about workers.
    expect(
      agent([{ status: 'READY', waits_for: 'dependencies', delegation_note: 'waits: its dependencies' }])?.done,
    ).toBe(true);
    // A task that already left the line no longer counts.
    expect(agent([{ status: 'COMPLETED', waits_for: 'worker_blocked', delegation_note: why }])?.done).toBe(true);
    // With an agent connected the item is about that agent.
    expect(
      checklist(
        makeSnapshot({
          harnesses: [makeHarness()],
          tasks: [makeTask({ status: 'READY', waits_for: 'worker_blocked', delegation_note: why })],
        }),
      )[0],
    ).toMatchObject({ done: true, title: 'An agent is connected' });
  });

  it('asks to be notified while the tab is hidden, in the words of the platform that notifies', () => {
    const off = checklist(makeSnapshot()).find((i) => i.id === 'notify');
    expect(off).toMatchObject({
      done: false,
      title: 'Get notified while this tab is hidden',
      fix: { label: 'Settings > Notifications', action: 'notifications' },
    });
    expect(off?.detail).toMatch(/approvals, questions, plans, blocked agents and failures while this tab is hidden/);
    const on = checklist(makeSnapshot(), { notifications: true }).find((i) => i.id === 'notify');
    expect(on).toMatchObject({ done: true, title: 'You’re notified while this tab is hidden' });
    const desktop = checklist(makeSnapshot(), { native: true }).find((i) => i.id === 'notify');
    expect(desktop?.title).toBe('Get notified while the Notch is hidden or the screen is locked');
  });

  it('asks to trust the project’s policy only while its loosening is not trusted', () => {
    expect(checklist(makeSnapshot()).some((i) => i.id === 'policy')).toBe(false);
    const items = checklist(makeSnapshot({ policy_untrusted: true }));
    expect(items.map((i) => i.id)).toEqual(['policy', 'agent', 'planner', 'checks', 'commit', 'notify']);
    expect(items[0]).toMatchObject({
      done: false,
      title: 'Allow this project’s settings',
      fix: { label: 'Settings > Permissions', action: 'policy' },
    });
    expect(items[0]?.detail).toMatch(/None of it applies on this computer until you allow it/);
  });

  it('links each open item to where to fix it, and dismisses', () => {
    const opened: string[] = [];
    const ctx = makeContext({
      snapshot: makeSnapshot({
        verification: { checks: [], auto_on_completion: false },
        policy_untrusted: true,
        tasks: [
          makeTask({
            status: 'READY',
            waits_for: 'no_agent',
            delegation_note: 'no agent is connected, and this Friday starts none by itself',
          }),
        ],
      }),
    });
    (ctx.platform as { openInEditor: (p: string) => void }).openInEditor = (p) => opened.push(p);
    const c = gettingStarted(ctx);
    expect(c.el.hidden).toBe(false);
    expect(c.el.textContent).toContain('5 of 6 to do');
    // Where Friday starts none by itself, Agents is where one is started: said in Friday's words.
    expect(c.el.querySelector('[data-item="agent"]')?.textContent).toContain(
      'No agent is connected, and this Friday starts none by itself. Open Agents to see what’s connected.',
    );
    buttonBy(c.el, 'View agents').click();
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'agents' });
    buttonBy(c.el, 'Settings > Planning').click();
    expect(ctx.store.select('ui')).toMatchObject({ activeView: 'settings', settingsTab: 'planner', drawer: null });
    buttonBy(c.el, 'Settings > Notifications').click();
    expect(ctx.store.select('ui')).toMatchObject({
      activeView: 'settings',
      settingsTab: 'notifications',
      drawer: null,
    });
    buttonBy(c.el, 'Settings > Permissions').click();
    expect(ctx.store.select('ui')).toMatchObject({ activeView: 'settings', settingsTab: 'policy', drawer: null });
    buttonBy(c.el, 'Settings > Checks').click();
    expect(ctx.store.select('ui')).toMatchObject({ activeView: 'settings', settingsTab: 'checks', drawer: null });
    expect(opened).toEqual([]);
    // Trusted, connected, planning, notifying: all set, and the policy item is gone.
    ctx.board(makeSnapshot({ harnesses: [makeHarness()], brain: brain() }));
    ctx.store.patch('prefs', { notifications: true });
    expect(c.el.querySelector('[data-item="policy"]')).toBeNull();
    expect(c.el.textContent).toContain('All set.');
    buttonBy(c.el, 'Dismiss').click();
    expect(ctx.store.select('prefs').gettingStartedDismissed).toBe(true);
    expect(c.el.hidden).toBe(true);
    c.destroy();
  });
});

describe('registerPanels', () => {
  it('registers the modals and drawers of this area', () => {
    const ctx = makeContext();
    const registry = new Registry();
    registerPanels({ ...ctx, registry });
    expect([...registry.modals.keys()].sort()).toEqual([
      'answer',
      'antigravity-setup',
      'change-goal',
      'claude-setup',
      'codex-connect',
      'edit-agent',
      'land',
      'new-goal',
      'plan-editor',
      'raise-limit',
      'start-agent',
      'verify',
    ]);
    // Settings is a view of its own, not a drawer.
    expect([...registry.drawers.keys()].sort()).toEqual(['agents']);
  });
});
