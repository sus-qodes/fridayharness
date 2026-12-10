/**
 * "Turn on planning" where a plan is asked for (2026-12-10): the steps the chosen planner still
 * needs, taken from one button, each still confirmed by the person.
 */
import type { BrainStatusView, PlannerOptionView, UiSnapshot } from '@friday/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { DesktopCommands } from '../shell/context.js';
import { makeContext } from '../test/context.js';
import { makeSnapshot } from '../test/fixtures.js';
import { planningTurnOn, turnOnLabel, turnOnPlanning, turnOnWords } from './planner-turn-on.js';

const option = (id: string, over: Partial<PlannerOptionView> = {}): PlannerOptionView => {
  const program = id === 'claude-code' || id === 'codex' || id === 'antigravity';
  const kind = program ? 'program' : id === 'local' ? 'local' : id === 'none' ? 'none' : 'key';
  const remote = kind === 'program' || kind === 'key';
  const unpriced = remote && id !== 'claude-code' && id !== 'anthropic';
  const labels: Record<string, string> = {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    antigravity: 'Antigravity',
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    local: 'A model on this computer',
    none: 'I write the plans myself',
  };
  return {
    id,
    kind,
    label: labels[id] ?? id,
    found: kind === 'program' ? true : null,
    remote,
    allowed: !remote,
    approved: !remote,
    key: kind === 'key' ? 'missing' : 'not needed',
    model: null,
    needs_model: kind === 'local' || (kind === 'key' && id !== 'anthropic'),
    unpriced,
    project_budget_usd: remote && !unpriced ? 5 : null,
    project_calls: unpriced ? 50 : null,
    endpoint: null,
    ...over,
  };
};

const ALL = ['claude-code', 'codex', 'antigravity', 'anthropic', 'openai', 'local', 'none'];

/** A planner chosen on this computer and running, which nothing allowed yet (as after PC setup). */
const chosen = (
  id = 'claude-code',
  options: Record<string, Partial<PlannerOptionView>> = {},
  over: Partial<BrainStatusView> = {},
): BrainStatusView => ({
  provider: id,
  model: 'auto',
  remote: true,
  allow_remote: false,
  approved_here: false,
  endpoint: null,
  ignored_base_url: null,
  key: 'not needed',
  planner_available: false,
  reason: 'remote calls are off for this project',
  auto_approve: false,
  escalate_after_failures: 2,
  max_replans: 3,
  daily_budget_usd: 5,
  spent_today_usd: 0,
  cursor: 0,
  head: 0,
  choice: { here: id, project: 'anthropic', wanted: id },
  planners: ALL.map((x) => option(x, options[x])),
  requests: null,
  ...over,
});

const board = (brain: BrainStatusView | null, restartNeeded: string[] = []): UiSnapshot => {
  const s = makeSnapshot({ brain });
  return {
    ...s,
    config: { ...s.config, changes: { applied: [], restart_needed: restartNeeded, error: null } },
  } as UiSnapshot;
};

function onDesktop(ctx: ReturnType<typeof makeContext>, over: Partial<DesktopCommands> = {}) {
  const shell = {
    shortcuts: async () => [],
    setShortcut: async () => [],
    restart: vi.fn(async () => true),
    storeKey: vi.fn(async () => true),
    allowSpending: vi.fn(async () => true),
    autostart: async () => false,
    setAutostart: async (on: boolean) => on,
    testNotification: async () => true,
    ...over,
  };
  (ctx as { platform: unknown }).platform = { ...ctx.platform, kind: 'tauri', desktop: shell };
  return shell;
}

const SETTINGS = '/config/settings';

function start(snapshot: UiSnapshot, over: Partial<DesktopCommands> = {}) {
  const ctx = makeContext({
    snapshot,
    answers: { [`POST ${SETTINGS}`]: { changed: ['providers.claude-code.allow_remote'] } },
  });
  const shell = onDesktop(ctx, over);
  return { ctx, shell };
}

describe('what stands between the chosen planner and a plan', () => {
  it('after PC setup: the project allows it, this computer allows it, then Friday restarts', () => {
    const plan = planningTurnOn(board(chosen()));
    expect(plan).toMatchObject({ steps: ['project', 'approve'], restart: true, limit: { usd: 2 } });
    expect(plan?.option.id).toBe('claude-code');
    expect(turnOnLabel(plan as NonNullable<typeof plan>)).toBe('Turn on planning');
    expect(turnOnWords(plan as NonNullable<typeof plan>)).toBe(
      'To plan with Claude Code, Friday asks you to allow it for this project and allow it on this computer (up to $2 a day), then restarts.',
    );
  });

  it('only what is missing is asked: a project that allows it already needs no restart', () => {
    const plan = planningTurnOn(board(chosen('claude-code', { 'claude-code': { allowed: true } })));
    expect(plan).toMatchObject({ steps: ['approve'], restart: false });
    expect(turnOnWords(plan as NonNullable<typeof plan>)).toBe(
      'To plan with Claude Code, Friday asks you to allow it on this computer (up to $2 a day).',
    );
  });

  it('a project limit lower than the usual one is the one asked for', () => {
    const plan = planningTurnOn(board(chosen('claude-code', { 'claude-code': { project_budget_usd: 1 } })));
    expect(plan?.limit).toEqual({ usd: 1 });
  });

  it('a planner without a known price is held to requests a day: 50 for Codex, 20 for Antigravity, the project’s when lower', () => {
    expect(planningTurnOn(board(chosen('codex')))?.limit).toEqual({ calls: 50 });
    expect(planningTurnOn(board(chosen('antigravity')))?.limit).toEqual({ calls: 20 });
    expect(planningTurnOn(board(chosen('codex', { codex: { project_calls: 10 } })))?.limit).toEqual({ calls: 10 });
    expect(turnOnWords(planningTurnOn(board(chosen('codex'))) as NonNullable<ReturnType<typeof planningTurnOn>>)).toBe(
      'To plan with Codex, Friday asks you to allow it for this project and allow it on this computer (up to 50 requests a day), then restarts.',
    );
  });

  it('a key that is not stored is asked for between the two', () => {
    const plan = planningTurnOn(board(chosen('anthropic')));
    expect(plan?.steps).toEqual(['project', 'key', 'approve']);
    expect(turnOnWords(plan as NonNullable<typeof plan>)).toBe(
      'To plan with Anthropic, Friday asks you to allow it for this project, store your API key and allow it on this computer (up to $2 a day), then restarts.',
    );
  });

  it('everything is allowed and Friday still runs with what it read at its start: a restart, called that', () => {
    const allowed = { 'claude-code': { allowed: true, approved: true } };
    // The project's setting changed since Friday started.
    const changed = planningTurnOn(board(chosen('claude-code', allowed), ['providers.claude-code.allow_remote']));
    expect(changed).toMatchObject({ steps: [], restart: true });
    expect(turnOnLabel(changed as NonNullable<typeof changed>)).toBe('Restart Friday');
    expect(turnOnWords(changed as NonNullable<typeof changed>)).toBe(
      'Friday needs a restart to plan with Claude Code.',
    );
    // Another planner runs than the one chosen here.
    const other = planningTurnOn(board(chosen('claude-code', allowed, { provider: 'anthropic' })));
    expect(other).toMatchObject({ steps: [], restart: true });
    // Another provider's setting changed: not this planner's.
    expect(planningTurnOn(board(chosen('claude-code', allowed), ['providers.codex.allow_remote']))).toBeNull();
  });

  it('is nothing a button can do where a person chooses first, where the program is missing, or where planning works', () => {
    // Planning works.
    expect(planningTurnOn(board(chosen('claude-code', {}, { planner_available: true })))).toBeNull();
    // No Friday that plans, or an older one that lists no planners.
    expect(planningTurnOn(board(null))).toBeNull();
    const { planners: _planners, ...old } = chosen();
    expect(planningTurnOn(board(old as BrainStatusView))).toBeNull();
    // Nobody chose a planner on this computer: the project's own is not this person's choice.
    expect(
      planningTurnOn(
        board(chosen('claude-code', {}, { choice: { here: null, project: 'claude-code', wanted: 'claude-code' } })),
      ),
    ).toBeNull();
    // The person writes the plans.
    expect(planningTurnOn(board(chosen('none', {}, { provider: 'none' })))).toBeNull();
    // Friday did not find the program.
    expect(planningTurnOn(board(chosen('codex', { codex: { found: false } })))).toBeNull();
    // A model has to be named: that is chosen in Settings.
    expect(planningTurnOn(board(chosen('openai')))).toBeNull();
    expect(planningTurnOn(board(chosen('local', {}, { remote: false })))).toBeNull();
    // Everything is allowed, nothing changed, and planning is off for another reason.
    expect(
      planningTurnOn(board(chosen('claude-code', { 'claude-code': { allowed: true, approved: true } }))),
    ).toBeNull();
  });
});

describe('"Turn on planning"', () => {
  it('asks for the project, then this computer with the limit, then restarts', async () => {
    const { ctx, shell } = start(board(chosen()));
    expect(await turnOnPlanning(ctx)).toBe('restarting');
    expect(ctx.confirms.map((c) => c.title)).toEqual(['Allow planning with Claude Code in this project?']);
    expect(ctx.confirms[0]?.confirmLabel).toBe('Allow for this project');
    expect(ctx.transport.to('POST', SETTINGS).map((c) => c.body)).toEqual([
      { set: { 'providers.claude-code.allow_remote': true } },
    ]);
    expect(shell.allowSpending).toHaveBeenCalledWith(2, 'claude-code');
    expect(shell.restart).toHaveBeenCalledTimes(1);
    expect(ctx.toasts.at(-1)).toMatchObject({ kind: 'success', text: 'Restarting Friday to plan with Claude Code…' });
    // The planner is not chosen again: it is the one this person chose already.
    expect(ctx.transport.to('POST', '/brain/planner-choice')).toHaveLength(0);
    expect(ctx.refreshes).toBeGreaterThan(0);
  });

  it('a planner held to requests is allowed with its requests a day', async () => {
    const { ctx, shell } = start(board(chosen('codex')));
    expect(await turnOnPlanning(ctx)).toBe('restarting');
    expect(ctx.transport.to('POST', SETTINGS)[0]?.body).toEqual({ set: { 'providers.codex.allow_remote': true } });
    expect(shell.allowSpending).toHaveBeenCalledWith(0, 'codex', 50);
  });

  it('with the project’s part done, allowing it here turns planning on without a restart', async () => {
    const { ctx, shell } = start(board(chosen('claude-code', { 'claude-code': { allowed: true } })));
    expect(await turnOnPlanning(ctx)).toBe('on');
    expect(ctx.confirms).toHaveLength(0);
    expect(ctx.transport.to('POST', SETTINGS)).toHaveLength(0);
    expect(shell.allowSpending).toHaveBeenCalledWith(2, 'claude-code');
    expect(shell.restart).not.toHaveBeenCalled();
    expect(ctx.toasts.at(-1)).toMatchObject({ kind: 'success', text: 'Planning is on, using Claude Code.' });
  });

  it('a key goes into Windows’ own prompt, between the project and this computer', async () => {
    const order: string[] = [];
    const { ctx, shell } = start(board(chosen('anthropic')), {
      storeKey: vi.fn(async () => {
        order.push('key');
        return true;
      }),
      allowSpending: vi.fn(async () => {
        order.push('approve');
        return true;
      }),
    });
    expect(await turnOnPlanning(ctx)).toBe('restarting');
    expect(shell.storeKey).toHaveBeenCalledWith('anthropic');
    expect(order).toEqual(['key', 'approve']);
  });

  it('saying no to the project changes nothing and asks nothing more', async () => {
    const { ctx, shell } = start(board(chosen()));
    ctx.confirmAnswer = false;
    expect(await turnOnPlanning(ctx)).toBe('stopped');
    expect(ctx.transport.to('POST', SETTINGS)).toHaveLength(0);
    expect(shell.allowSpending).not.toHaveBeenCalled();
    expect(shell.restart).not.toHaveBeenCalled();
    expect(ctx.toasts).toEqual([]);
  });

  it('cancelling this computer’s dialog stops before the restart, and says nothing', async () => {
    const { ctx, shell } = start(board(chosen()), { allowSpending: vi.fn(async () => false) });
    expect(await turnOnPlanning(ctx)).toBe('stopped');
    expect(ctx.transport.to('POST', SETTINGS)).toHaveLength(1);
    expect(shell.restart).not.toHaveBeenCalled();
    expect(ctx.toasts).toEqual([]);
  });

  it('a cancelled key prompt or a cancelled restart stops there too', async () => {
    const key = start(board(chosen('anthropic')), { storeKey: vi.fn(async () => false) });
    expect(await turnOnPlanning(key.ctx)).toBe('stopped');
    expect(key.shell.allowSpending).not.toHaveBeenCalled();

    const restart = start(board(chosen()), { restart: vi.fn(async () => false) });
    expect(await turnOnPlanning(restart.ctx)).toBe('stopped');
    expect(restart.shell.allowSpending).toHaveBeenCalledTimes(1);
    expect(restart.ctx.toasts).toEqual([]);
  });

  it('a step that fails is said, and nothing after it is taken', async () => {
    const { ctx, shell } = start(board(chosen()), {
      allowSpending: vi.fn(async () => {
        throw new Error('The command failed.');
      }),
    });
    expect(await turnOnPlanning(ctx)).toBe('stopped');
    expect(ctx.toasts).toEqual([
      { kind: 'error', text: 'Couldn’t allow planning with Claude Code', detail: 'The command failed.' },
    ]);
    expect(shell.restart).not.toHaveBeenCalled();
  });

  it('with only a restart missing, it restarts and asks nothing else', async () => {
    const { ctx, shell } = start(
      board(chosen('claude-code', { 'claude-code': { allowed: true, approved: true } }), [
        'providers.claude-code.allow_remote',
      ]),
    );
    expect(await turnOnPlanning(ctx)).toBe('restarting');
    expect(ctx.confirms).toHaveLength(0);
    expect(shell.allowSpending).not.toHaveBeenCalled();
    expect(shell.restart).toHaveBeenCalledTimes(1);
  });

  it('does not restart a Friday that would not start again: config.yaml cannot be read', async () => {
    const s = board(
      chosen('claude-code', { 'claude-code': { allowed: true, approved: true } }, { provider: 'anthropic' }),
    );
    const broken = {
      ...s,
      config: { ...s.config, changes: { applied: [], restart_needed: [], error: 'bad indentation at line 3' } },
    } as UiSnapshot;
    const { ctx, shell } = start(broken);
    expect(await turnOnPlanning(ctx)).toBe('stopped');
    expect(shell.restart).not.toHaveBeenCalled();
    expect(ctx.toasts[0]).toMatchObject({ kind: 'warn' });
  });

  it('does nothing in a browser, which cannot allow a computer to spend', async () => {
    const ctx = makeContext({ snapshot: board(chosen()) });
    expect(await turnOnPlanning(ctx)).toBe('stopped');
    expect(ctx.confirms).toHaveLength(0);
    expect(ctx.transport.to('POST', SETTINGS)).toHaveLength(0);
  });
});
