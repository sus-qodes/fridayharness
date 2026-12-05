import type { ProjectIntentView, ProjectSetupView } from '@friday/protocol';
import { describe, expect, it, vi } from 'vitest';
import { makeContext } from '../test/context.js';
import { makeAgent, makeHarness, makeSnapshot, makeTask } from '../test/fixtures.js';
import { createProjectSetup, mountProjectSetupNotice } from './project-setup.js';

const setup = (): ProjectSetupView => ({
  state: 'running',
  indexing_enabled: true,
  graph: {
    status: 'running',
    lines: ['Reading files: 30/100 (20 from the cache)'],
    progress: { phase: 'reading', done: 30, total: 100, parsed: 10, cached: 20, unchanged: 0 },
    started_at: null,
    finished_at: null,
    stats: null,
    tree_hash: null,
    reason: null,
  },
  intent: { state: 'none', version: null, planner_available: true },
  draft: null,
  workspace: {
    has_git: true,
    has_commit: true,
    branch: 'pilot',
    worktrees_mode: 'per_task',
    restart_for_worktrees: false,
    checks: [],
    suggested_checks: ['test'],
    has_memory: true,
  },
});

describe('project preparation in Studio', () => {
  it('shows real indexing progress and requests an intent draft only after a click', async () => {
    const view = setup();
    const ctx = makeContext({
      answers: {
        'GET /setup': () => view,
        'GET /intent': { approved: null, proposed: null },
        'POST /intent/draft': () => {
          view.draft = { status: 'pending', result: null };
          return { queued: true };
        },
      },
    });
    const panel = createProjectSetup(ctx);
    const notice = mountProjectSetupNotice(ctx);
    try {
      await vi.waitFor(() => expect(panel.el.textContent).toContain('Draft from project docs'));
      expect(ctx.transport.to('POST', '/intent/draft')).toHaveLength(0);
      expect(notice.el.textContent).toContain('Reading files: 30/100');
      expect(panel.el.querySelector('progress')?.getAttribute('value')).toBe('30');
      expect(panel.el.textContent).toContain('Saved project memory');
      [...panel.el.querySelectorAll('button')]
        .find((button) => button.textContent === 'Draft from project docs')
        ?.click();
      await vi.waitFor(() => expect(panel.el.textContent).toContain('Intent draft queued'));
      expect(ctx.transport.to('POST', '/intent/draft')).toHaveLength(1);
    } finally {
      panel.destroy();
      notice.destroy();
    }
  });

  it('shows a saved proposal and uses a separate approval action', async () => {
    const view = setup();
    let proposal = {
      version: 2,
      objective: 'Make checkout reliable',
      constraints: [],
      outcomes: [],
      non_goals: [],
      definition_of_done: [],
    } as unknown as ProjectIntentView | null;
    let active: ProjectIntentView | null = null;
    const ctx = makeContext({
      answers: {
        'GET /setup': view,
        'GET /intent': () => ({ approved: active, proposed: proposal }),
        'POST /intent/versions/2/approve': () => {
          active = proposal;
          proposal = null;
          return active;
        },
      },
    });
    const panel = createProjectSetup(ctx);
    try {
      await vi.waitFor(() => expect(panel.el.textContent).toContain('Awaiting approval · version 2'));
      expect(ctx.transport.to('POST', '/intent/versions/2/approve')).toHaveLength(0);
      [...panel.el.querySelectorAll('button')].find((button) => button.textContent === 'Approve intent')?.click();
      await vi.waitFor(() => expect(panel.el.textContent).toContain('In use · version 2'));
      expect(ctx.transport.to('POST', '/intent/versions/2/approve')).toHaveLength(1);
    } finally {
      panel.destroy();
    }
  });
});

describe('project setup, what it says of workers (2026-12-05)', () => {
  const workersLine = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-role="workers"]');
  const open = async (snapshot: ReturnType<typeof makeSnapshot>) => {
    const ctx = makeContext({
      snapshot,
      answers: { 'GET /setup': setup(), 'GET /intent': { approved: null, proposed: null } },
    });
    const panel = createProjectSetup(ctx);
    await vi.waitFor(() => expect(workersLine(panel.el)).not.toBeNull());
    return { ctx, panel };
  };

  it('sends nobody to Agents for a worker: Friday starts the one a task needs', async () => {
    const { ctx, panel } = await open(makeSnapshot({ agents: [], harnesses: [] }));
    try {
      const line = workersLine(panel.el);
      expect(line?.textContent).toBe(
        'No worker is running for Ask and Do now. Friday starts a worker by itself when a task needs one.',
      );
      expect(line?.dataset.state).toBe('idle');
      expect(panel.el.textContent).not.toContain('need a ready worker');
      // Agents stays, as a detail: a quiet button, not the way to get a worker.
      const agents = [...panel.el.querySelectorAll('button')].find((b) => b.textContent === 'See connected agents');
      expect(agents?.classList.contains('btn-ghost')).toBe(true);
      agents?.click();
      expect(ctx.store.select('ui').drawer).toEqual({ kind: 'agents' });
    } finally {
      panel.destroy();
    }
  });

  it('says what Friday is doing for a waiting task, or why it could not start a worker', async () => {
    const starting = await open(
      makeSnapshot({
        agents: [],
        harnesses: [],
        tasks: [
          makeTask({
            status: 'READY',
            waits_for: 'worker_starting',
            delegation_note: 'Friday is starting Codex for it',
          }),
        ],
      }),
    );
    expect(workersLine(starting.panel.el)?.textContent).toBe(
      'A task is waiting for a worker. Friday is starting Codex for it.',
    );
    starting.panel.destroy();
    const why = "Codex is turned off in Friday's setup on this computer. Turn it on again there";
    const blocked = await open(
      makeSnapshot({
        agents: [],
        harnesses: [],
        tasks: [makeTask({ status: 'READY', waits_for: 'worker_blocked', delegation_note: why })],
      }),
    );
    expect(workersLine(blocked.panel.el)?.textContent).toBe(`A task has no worker yet. ${why}.`);
    expect(workersLine(blocked.panel.el)?.dataset.state).toBe('blocked');
    blocked.panel.destroy();
  });

  it('says a worker at work is busy, not that none is running', async () => {
    const busy = (key: string, status: string, extra: Parameters<typeof makeAgent>[0] = {}) =>
      makeAgent({
        agent_id: `agent_${key}`,
        agent_key: key,
        status: status as never,
        harness_id: `h_${key}`,
        ...extra,
      });
    const session = (key: string, status = 'BUSY') => makeHarness({ harness_id: `h_${key}`, status: status as never });
    for (const status of ['BUSY', 'ASSIGNED', 'WAITING']) {
      const one = await open(makeSnapshot({ agents: [busy('claude-1', status)], harnesses: [session('claude-1')] }));
      const line = workersLine(one.panel.el);
      expect(line?.textContent).toBe('The worker for Ask and Do is busy with a task.');
      expect(line?.dataset.state).toBe('busy');
      expect(line?.textContent).not.toContain('No worker is running');
      one.panel.destroy();
    }
    const two = await open(
      makeSnapshot({
        agents: [busy('claude-1', 'BUSY'), busy('codex-1', 'ASSIGNED')],
        harnesses: [session('claude-1'), session('codex-1', 'READY')],
      }),
    );
    expect(workersLine(two.panel.el)?.textContent).toBe('The workers for Ask and Do are busy with their tasks.');
    two.panel.destroy();
    // A task Friday could not get a worker for is said first: that one needs the person.
    const why = "Codex is turned off in Friday's setup on this computer. Turn it on again there";
    const both = await open(
      makeSnapshot({
        agents: [busy('claude-1', 'BUSY')],
        harnesses: [session('claude-1')],
        tasks: [makeTask({ status: 'READY', waits_for: 'worker_blocked', delegation_note: why })],
      }),
    );
    expect(workersLine(both.panel.el)?.textContent).toBe(`A task has no worker yet. ${why}.`);
    both.panel.destroy();
    // A free worker beside the busy one: there is a ready worker.
    const free = await open(
      makeSnapshot({
        agents: [busy('claude-1', 'BUSY'), busy('claude-2', 'AVAILABLE')],
        harnesses: [session('claude-1'), session('claude-2', 'READY')],
      }),
    );
    expect(workersLine(free.panel.el)?.textContent).toBe('Ask and Do have a ready worker.');
    free.panel.destroy();
    // Nobody is at work where the session is gone, or the agent only shadows another.
    for (const snapshot of [
      makeSnapshot({ agents: [busy('claude-1', 'BUSY')], harnesses: [session('claude-1', 'DISCONNECTED')] }),
      makeSnapshot({ agents: [busy('claude-1', 'BUSY', { shadow: true })], harnesses: [session('claude-1')] }),
      makeSnapshot({ agents: [busy('claude-1', 'BUSY', { harness_id: null })], harnesses: [] }),
      makeSnapshot({ agents: [busy('claude-1', 'DISCONNECTED')], harnesses: [session('claude-1')] }),
    ]) {
      const none = await open(snapshot);
      expect(workersLine(none.panel.el)?.textContent).toBe(
        'No worker is running for Ask and Do now. Friday starts a worker by itself when a task needs one.',
      );
      expect(workersLine(none.panel.el)?.dataset.state).toBe('idle');
      none.panel.destroy();
    }
  });

  it('says so when a worker is ready', async () => {
    const agent = makeAgent({ status: 'AVAILABLE' });
    const { panel } = await open(makeSnapshot({ agents: [agent], harnesses: [makeHarness({ status: 'READY' })] }));
    expect(workersLine(panel.el)?.textContent).toBe('Ask and Do have a ready worker.');
    panel.destroy();
  });
});
