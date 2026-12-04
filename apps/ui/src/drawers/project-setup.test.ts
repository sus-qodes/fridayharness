import type { ProjectIntentView, ProjectSetupView } from '@friday/protocol';
import { describe, expect, it, vi } from 'vitest';
import { makeContext } from '../test/context.js';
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
