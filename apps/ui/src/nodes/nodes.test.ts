import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GoalSummary, SnapshotTask, UiSnapshot } from '@friday/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveBoard, type GoalGroup, type PodModel, taskCardNote } from '../model/board.js';
import { enforcementWords } from '../model/status.js';
import type { AgentActivity } from '../store/state.js';
import { makeContext } from '../test/context.js';
import {
  makeAgent,
  makeGoal,
  makeHarness,
  makePlan,
  makePlanTask,
  makeRun,
  makeScenario,
  makeSnapshot,
  makeTask,
  makeVerification,
} from '../test/fixtures.js';
import {
  createAgentPod,
  doingWords,
  liveActivity,
  mayBeAsking,
  type PodCardModel,
  podModelName,
  podUsage,
  ToolDurations,
  vendorLabel,
} from './agent-pod.js';
import { actionButton, fingerprint, pills } from './common.js';
import {
  createGoalNode,
  goalSummaryLine,
  goalSummaryRows,
  hostsWords,
  integrationText,
  planNeed,
  progressPercent,
} from './goal-node.js';
import { ARM_DELAY_MS, Arming, createPlanGhost, createPlanReviewBar, planCounts, proposer } from './plan-ghost.js';
import { createTaskNode, statText, statusColor, type TaskCardModel, taskActions, taskDuration } from './task-node.js';

const HOSTILE = '<img src=x onerror=alert(1)>';
const BIDI = '‮';
const ZW = '​';
const LONG = 'x'.repeat(5000);
const flush = () => new Promise((r) => setTimeout(r, 0));

function taskModel(task: Partial<SnapshotTask> = {}, extra: Partial<TaskCardModel> = {}): TaskCardModel {
  return {
    task: makeTask(task),
    run: null,
    harness: null,
    verification: null,
    integration: null,
    reservations: [],
    stats: null,
    files: null,
    recoveryQuestion: false,
    dropped: false,
    proposedVersion: null,
    selected: false,
    now: Date.parse('2026-10-17T10:05:00.000Z'),
    ...extra,
  };
}

function click(el: Element | null | undefined): void {
  if (!el) throw new Error('element not found');
  (el as HTMLElement).click();
}

const actionOf = (root: Element, action: string) => root.querySelector(`[data-action="${action}"]`);

function expectNoMarkup(el: Element): void {
  expect(el.querySelector('img')).toBeNull();
  expect(el.querySelector('script')).toBeNull();
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('task card', () => {
  it('renders hostile strings as text with visible marks where a human decides', () => {
    const ctx = makeContext();
    const glob = `src/${BIDI}evil${ZW}/**`;
    const m = taskModel(
      {
        summary: `${HOSTILE} ${BIDI}reversed ${LONG}`,
        acceptance_criteria: [`${HOSTILE} criterion`, LONG, 'third', 'fourth'],
        scope: { write: [glob], read: [] },
        agent_key: `bad${ZW}key`,
        status: 'WAITING',
        waiting_reason: 'blocked',
        waiting_note: `${HOSTILE}${BIDI} ${LONG}`,
      },
      {
        run: makeRun({ branch_ref: `friday/${BIDI}task` }),
        reservations: [
          {
            reservation_id: 'r1',
            task_id: 't',
            pattern: `pnpm-lock${ZW}.yaml`,
            status: 'active',
            via: 'write',
            acquired_at: '',
            ended_at: null,
            note: null,
          },
        ],
      },
    );
    const node = createTaskNode(ctx, m);
    document.body.append(node.el);
    const el = node.el;
    expectNoMarkup(el);
    expect(el.textContent).toContain(HOSTILE);
    const summary = el.querySelector('.nd-summary') as HTMLElement;
    expect(summary.textContent).not.toContain(BIDI);
    expect(Array.from(summary.textContent ?? '').length).toBeLessThanOrEqual(240);
    const scope = el.querySelector('.nd-scope') as HTMLElement;
    expect(scope.textContent).toContain('⟨U+202E⟩');
    expect(scope.textContent).toContain('⟨U+200B⟩');
    // The branch name left the card (review M9k): the inspector's Changes tab shows it.
    expect(el.querySelector('.nd-branch')).toBeNull();
    expect(el.textContent).not.toContain('friday/');
    expect(el.querySelector('.nd-agent')?.textContent).toContain('⟨U+200B⟩');
    expect(el.querySelector('.nd-reservation')?.textContent).toContain('⟨U+200B⟩');
    const criteria = el.querySelectorAll('.nd-criteria li');
    expect(criteria).toHaveLength(4); // three shown and "+1 more"
    expect(criteria[0]?.textContent).toBe(`${HOSTILE} criterion`);
    expect(Array.from(criteria[1]?.textContent ?? '').length).toBeLessThanOrEqual(140);
    expect(criteria[3]?.textContent).toBe('+1 more');
    const note = el.querySelector('.nd-note') as HTMLElement;
    expect(note.textContent).toContain('Needs input');
    expect(note.textContent).not.toContain(BIDI);
    // One set of status words (2026-11-19): a task that waits for the person says so first.
    expect(el.querySelector('.nd-status')?.textContent).toBe('Needs input· the agent needs your help');
    expect(el.dataset.status).toBe('WAITING');
    expect(el.getAttribute('role')).toBe('group');
    expect(el.tabIndex).toBe(0);
    node.destroy();
    expect(el.isConnected).toBe(false);
  });

  it('says a started task held for its tool’s quota in the board’s words, before the error it stopped with', () => {
    const ctx = makeContext();
    // Held as it stopped (WAITING), with the board's note beside the worker's own last words.
    const held = createTaskNode(
      ctx,
      taskModel({
        status: 'WAITING',
        waiting_reason: 'agent_error',
        waiting_note: 'usage limit reached',
        waits_for: 'quota_wait',
        delegation_note: 'Waiting for Claude Code: back at 3:00 pm',
      }),
    );
    const note = held.el.querySelector('.nd-note');
    expect(note?.textContent).toBe('Waiting for Claude Code: back at 3:00 pm');
    expect(held.el.textContent).not.toContain('Not started yet');
    held.destroy();
    // A task that never started keeps "Not started yet".
    const ready = createTaskNode(
      ctx,
      taskModel({ status: 'READY', waits_for: 'worker_starting', delegation_note: 'Friday is starting Codex for it' }),
    );
    expect(ready.el.querySelector('.nd-note')?.textContent).toBe('Not started yet. Friday is starting Codex for it.');
    ready.destroy();
  });

  it('says a note of whole sentences after "Not started yet." with one colon, and keeps all of it on hover', () => {
    const ctx = makeContext();
    const why =
      "Friday has no tool it may start for this: Claude Code, Codex and Antigravity are turned off in Friday's setup on this computer. Turn one on in Friday's setup and the task starts by itself.";
    const node = createTaskNode(ctx, taskModel({ status: 'READY', waits_for: 'worker_blocked', delegation_note: why }));
    const note = node.el.querySelector<HTMLElement>('.nd-note');
    expect(
      note?.textContent?.startsWith('Not started yet. Friday has no tool it may start for this: Claude Code'),
    ).toBe(true);
    expect(note?.textContent?.match(/:/g)).toHaveLength(1);
    // The card shortens it; what to do, at its end, is still there on hover.
    expect(note?.textContent?.length).toBeLessThanOrEqual(160);
    expect(note?.title).toBe(`Not started yet. ${why}`);
    node.destroy();
  });

  it('never says "Not started yet" of a task that ran and is free again after a quota', () => {
    const ctx = makeContext();
    const noteOf = (task: Partial<SnapshotTask>, extra: Partial<TaskCardModel> = {}) => {
      const node = createTaskNode(ctx, taskModel(task, extra));
      const text = node.el.querySelector('.nd-note')?.textContent;
      node.destroy();
      return text;
    };
    // The person answered "Wait" after the task was released: READY, held for its tool.
    expect(
      noteOf({ status: 'READY', waits_for: 'quota_wait', delegation_note: 'Waiting for Claude Code: back at 3:00 pm' }),
    ).toBe('Waiting for Claude Code: back at 3:00 pm');
    // Kept READY for the worker that continues it, with an attempt an agent took up behind it.
    const moving = {
      status: 'READY' as const,
      waits_for: 'worker_starting' as const,
      delegation_note: 'Claude Code reached its quota. Codex is taking it over',
    };
    const ran = makeRun({ status: 'ENDED', outcome: 'failed', ended_at: '2026-10-17T10:04:00.000Z' });
    expect(noteOf(moving, { run: ran })).toBe('Claude Code reached its quota. Codex is taking it over');
    expect(noteOf({ ...moving, tool_calls: 4 })).toBe('Claude Code reached its quota. Codex is taking it over');
    // Its tool ran out before any worker took the task up: it has not started.
    expect(noteOf(moving, { run: makeRun({ status: 'DECLINED', outcome: 'declined', accepted_at: null }) })).toBe(
      'Not started yet. Claude Code reached its quota. Codex is taking it over.',
    );
  });

  it('draws the note the card’s height is kept for, whatever state the task stopped in', () => {
    const ctx = makeContext();
    const quota = 'Waiting for Claude Code: back at 3:00 pm';
    const cases: Partial<SnapshotTask>[] = [
      { status: 'HARNESS_LOST', waits_for: 'quota_wait', delegation_note: quota },
      { status: 'WAITING', waiting_reason: 'agent_error', waiting_note: 'usage limit reached', delegation_note: quota },
      { status: 'WAITING', waiting_reason: 'blocked', waiting_note: 'Which database?' },
      { status: 'READY', delegation_note: 'next for claude-1' },
      { status: 'PROPOSED', delegation_note: 'waits for “Wizard”' },
      { status: 'HARNESS_LOST' },
      { status: 'RUNNING', waiting_note: 'an old note' },
    ];
    const drawn = cases.map((task) => {
      const model = taskModel(task);
      const node = createTaskNode(ctx, model);
      const note = node.el.querySelector('.nd-note');
      const kind = !note ? null : note.classList.contains('nd-note-quiet') ? 'delegation' : 'blocked';
      node.destroy();
      return [kind, taskCardNote(model.task)];
    });
    expect(drawn.map(([kind]) => kind)).toEqual([
      'delegation',
      'delegation',
      'blocked',
      'delegation',
      'delegation',
      null,
      null,
    ]);
    for (const [kind, kept] of drawn) expect(kind).toBe(kept);
    // The quota line of a task whose worker's session was lost is on the card, whole.
    const lost = createTaskNode(ctx, taskModel(cases[0]));
    expect(lost.el.querySelector('.nd-note')?.textContent).toBe(quota);
    lost.destroy();
  });

  it('shows kind, priority, risk, checks, conflicts, duration and line counts', () => {
    const ctx = makeContext();
    const node = createTaskNode(
      ctx,
      taskModel(
        {
          kind: 'docs',
          priority: 'urgent',
          risk_level: 'high',
          status: 'COMPLETED',
          started_at: '2026-10-17T10:00:00.000Z',
          completed_at: '2026-10-17T10:03:05.000Z',
        },
        {
          verification: makeVerification(),
          integration: { status: 'conflicted', conflicts: ['a.ts', 'b.ts'], summary: null } as never,
          stats: { added: 14, removed: 2 },
          files: 3,
          dropped: true,
          proposedVersion: 3,
        },
      ),
    );
    const t = node.el.textContent ?? '';
    expect(node.el.querySelector('.nd-kind')?.textContent).toBe('Docs');
    expect(t).toContain('Urgent');
    expect(t).toContain('High risk');
    expect(t).toContain('1 of 1 check passed');
    expect(t).toContain('Merge conflict (2)');
    expect(t).toContain('Dropped in plan v3');
    expect(t).toContain('3m 05s');
    expect(t).toContain('3 files');
    expect(node.el.querySelector('.nd-lines')?.textContent).toBe('+14 −2');
    expect(node.el.style.getPropertyValue('--nd-status')).toBe('var(--status-completed)');
  });

  it('shows the tool calls its hosts reported for the task, from the snapshot (review R13)', () => {
    const ctx = makeContext();
    const node = createTaskNode(ctx, taskModel({ tool_calls: 12 }));
    const tools = node.el.querySelector('.nd-tools') as HTMLElement;
    // In a person's words (2026-11-19): actions and tries, not tool calls and attempts.
    expect(tools.textContent).toBe('12 actions');
    expect(tools.title).toContain('Actions the agent completed');
    expect(tools.title).toContain('all attempts');
    node.update(taskModel({ tool_calls: 13 }));
    expect(node.el.querySelector('.nd-tools')?.textContent).toBe('13 actions');
    node.update(taskModel({ tool_calls: 1 }));
    expect(node.el.querySelector('.nd-tools')?.textContent).toBe('1 action');
    node.update(taskModel({ tool_calls: 0 }));
    expect(node.el.querySelector('.nd-tools')?.textContent).toBe('0 actions');
  });

  it('shows "—" until the line counts answer, then updates in place', () => {
    const ctx = makeContext();
    const node = createTaskNode(ctx, taskModel());
    const body = node.el.querySelector('.nd-body');
    expect(node.el.querySelector('.nd-lines')?.textContent).toBe('—');
    node.update(taskModel({}, { stats: { added: 1, removed: 0 } }));
    expect(node.el.querySelector('.nd-lines')?.textContent).toBe('+1 −0');
    expect(node.el.querySelector('.nd-body')).toBe(body);
    const before = node.el.querySelector('.nd-summary');
    node.update(taskModel({}, { stats: { added: 1, removed: 0 } }));
    expect(node.el.querySelector('.nd-summary')).toBe(before); // nothing changed: no re-render
    node.update(taskModel({}, { stats: { added: 1, removed: 0 }, selected: true }));
    expect(node.el.classList.contains('nd-selected')).toBe(true);
  });

  it('strikes through a cancelled task and colours a lost agent amber', () => {
    const ctx = makeContext();
    const cancelled = createTaskNode(ctx, taskModel({ status: 'CANCELLED' }));
    expect(cancelled.el.querySelector('.nd-summary')?.classList.contains('nd-struck')).toBe(true);
    const lost = createTaskNode(ctx, taskModel({ status: 'HARNESS_LOST' }));
    expect(lost.el.style.getPropertyValue('--nd-status')).toBe('var(--color-amber)');
    expect(statusColor('RUNNING')).toBe('var(--status-running)');
    expect(lost.el.textContent).toContain('Interrupted');
  });

  it('offers the actions each state allows', () => {
    const base = { run: null, harness: null, integration: null, recoveryQuestion: false };
    const acts = (task: Partial<SnapshotTask>, extra: Partial<typeof base> = {}) =>
      taskActions({ ...base, ...extra, task: makeTask(task) } as never);
    expect(acts({ status: 'READY' })).toEqual(['inspect', 'reassign', 'cancel']);
    expect(acts({ status: 'ASSIGNED' })).toEqual(['inspect', 'reassign', 'cancel']);
    expect(acts({ status: 'READY_FOR_VERIFICATION' })).toEqual(['inspect', 'verify', 'cancel']);
    expect(acts({ status: 'FAILED' })).toEqual(['inspect', 'rework', 'cancel']);
    expect(acts({ status: 'HARNESS_LOST' })).toEqual(['inspect', 'recover', 'cancel']);
    expect(acts({ status: 'WAITING', waiting_reason: 'agent_error' })).toEqual(['inspect', 'recover', 'cancel']);
    expect(acts({ status: 'RUNNING' }, { recoveryQuestion: true })).toEqual(['inspect', 'recover', 'cancel']);
    expect(acts({ status: 'COMPLETED' })).toEqual(['inspect']);
    expect(acts({ status: 'COMPLETED' }, { integration: { status: 'failed' } as never })).toEqual([
      'inspect',
      'integrate',
    ]);
    // Once there is an attempt, Changes is one click away (review M9k), whatever the state.
    const spawned = { run: makeRun(), harness: makeHarness({ attach_mode: 'spawn' }) } as never;
    const attached = { run: makeRun(), harness: makeHarness({ attach_mode: 'attach' }) } as never;
    expect(acts({ status: 'WAITING', waiting_reason: 'blocked' }, spawned)).toEqual([
      'inspect',
      'changes',
      'continue',
      'cancel',
    ]);
    expect(acts({ status: 'WAITING', waiting_reason: 'blocked' }, attached)).toEqual(['inspect', 'changes', 'cancel']);
    const ended = { run: makeRun({ status: 'ENDED' }), harness: makeHarness() } as never;
    expect(acts({ status: 'WAITING' }, ended)).toEqual(['inspect', 'changes', 'cancel']);
    expect(acts({ status: 'COMPLETED' }, { run: makeRun({ status: 'ENDED' }) } as never)).toEqual([
      'inspect',
      'changes',
    ]);
  });

  it('opens the diff from the +N −M figure and from the Changes action, once there is an attempt', () => {
    const ctx = makeContext();
    const id = 'task_0000000000000000000000aa01';
    const none = createTaskNode(ctx, taskModel({ status: 'READY' }));
    // No attempt: the figure is a plain "—" and there is no door to nothing.
    expect(none.el.querySelector('.nd-lines')?.tagName).toBe('SPAN');
    expect(none.el.querySelector('.nd-lines')?.textContent).toBe('—');
    expect(actionOf(none.el, 'changes')).toBeNull();
    expect(actionOf(none.el, 'changes-figure')).toBeNull();
    const node = createTaskNode(
      ctx,
      taskModel({ status: 'RUNNING' }, { run: makeRun(), stats: { added: 14, removed: 2 } }),
    );
    document.body.append(node.el);
    const figure = node.el.querySelector<HTMLButtonElement>('.nd-lines');
    expect(figure?.tagName).toBe('BUTTON');
    expect(figure?.textContent).toBe('+14 −2');
    expect(figure?.title).toContain('changes');
    click(figure);
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'diff', id });
    // The figure is a control: pressing it does not select the card.
    expect(ctx.store.select('ui').selectedTaskId).toBeNull();
    ctx.store.patch('ui', { drawer: null });
    click(actionOf(node.el, 'changes'));
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'diff', id });
    expect(actionOf(node.el, 'changes')?.textContent).toContain('View changes');
    // The figure still updates in place.
    node.update(taskModel({ status: 'RUNNING' }, { run: makeRun(), stats: { added: 15, removed: 2 } }));
    expect(node.el.querySelector('.nd-lines')?.textContent).toBe('+15 −2');
    node.destroy();
  });

  it('opens the inspector, the verification panel and the recovery dialog', () => {
    const ctx = makeContext();
    const id = 'task_0000000000000000000000aa01';
    const node = createTaskNode(ctx, taskModel({ status: 'READY_FOR_VERIFICATION' }));
    click(actionOf(node.el, 'inspect'));
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'inspector', id });
    click(actionOf(node.el, 'verify'));
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'verify', id });
    node.update(taskModel({ status: 'HARNESS_LOST' }));
    click(actionOf(node.el, 'recover'));
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'recover', id });
    node.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(ctx.store.select('ui').drawer?.kind).toBe('inspector');
  });

  it('continues, reworks and integrates through the daemon', async () => {
    const id = 'task_0000000000000000000000aa01';
    const ctx = makeContext({ answers: { [`POST /tasks/${id}/continue`]: { continued: true, reason: null } } });
    const node = createTaskNode(
      ctx,
      taskModel({ status: 'WAITING', waiting_reason: 'blocked' }, { run: makeRun(), harness: makeHarness() }),
    );
    click(actionOf(node.el, 'continue'));
    expect((actionOf(node.el, 'continue') as HTMLButtonElement).disabled).toBe(true);
    await flush();
    expect(ctx.transport.to('POST', `/tasks/${id}/continue`)).toHaveLength(1);
    expect(ctx.toasts.at(-1)?.text).toBe('The agent is continuing in the same session');
    expect(ctx.refreshes).toBe(1);

    node.update(taskModel({ status: 'FAILED' }));
    click(actionOf(node.el, 'rework'));
    await flush();
    expect(ctx.transport.to('POST', `/tasks/${id}/rework`)).toHaveLength(1);

    node.update(taskModel({ status: 'COMPLETED' }, { integration: { status: 'conflicted', conflicts: [] } as never }));
    click(actionOf(node.el, 'integrate'));
    await flush();
    expect(ctx.transport.to('POST', `/tasks/${id}/integrate`)).toHaveLength(1);
  });

  it('cancels only after the confirmation', async () => {
    const id = 'task_0000000000000000000000aa01';
    const ctx = makeContext();
    const node = createTaskNode(ctx, taskModel({ status: 'RUNNING', summary: HOSTILE }));
    ctx.confirmAnswer = false;
    click(actionOf(node.el, 'cancel'));
    await flush();
    expect(ctx.confirms).toHaveLength(1);
    expect(ctx.confirms[0]?.danger).toBe(true);
    expect(ctx.transport.to('POST', `/tasks/${id}/cancel`)).toHaveLength(0);
    ctx.confirmAnswer = true;
    click(actionOf(node.el, 'cancel'));
    await flush();
    await flush();
    expect(ctx.transport.to('POST', `/tasks/${id}/cancel`)).toHaveLength(1);
  });

  it('reassigns from a menu of other agents, or releases the task', async () => {
    const s = makeScenario();
    const ctx = makeContext({ snapshot: s });
    const id = 'task_0000000000000000000000aa01';
    const node = createTaskNode(ctx, taskModel({ status: 'ASSIGNED', agent_key: 'claude-1' }));
    document.body.append(node.el);
    click(actionOf(node.el, 'reassign'));
    const menu = node.el.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    const items = [...(menu?.querySelectorAll('[role="menuitem"]') ?? [])] as HTMLElement[];
    expect(items.map((i) => i.dataset.agent ?? i.dataset.action)).toEqual(['codex-1', 'release']);
    // The card and the menu name an agent by its product; the key Friday knows it by is in the tooltip.
    const holder = node.el.querySelector('.nd-agent span') as HTMLElement;
    expect(holder.textContent).toBe('Claude Code');
    expect(holder.title).toBe('Agent key: claude-1');
    expect(holder.classList.contains('mono')).toBe(false);
    const offered = items[0]?.querySelector('span') as HTMLElement;
    expect(offered.textContent).toBe('Codex');
    expect(offered.title).toBe('Agent key: codex-1');
    expect(items[0]?.textContent).not.toContain('codex-1');
    expect(document.activeElement).toBe(items[0]);
    menu?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(items[1]);
    click(items[0]);
    await flush();
    const assign = ctx.transport.to('POST', `/tasks/${id}/assign`);
    expect(assign).toHaveLength(1);
    expect(assign[0]?.body).toEqual({ agent_key: 'codex-1' });
    expect(ctx.toasts.at(-1)?.text).toBe('Assigned to Codex');
    expect(node.el.querySelector('[role="menu"]')).toBeNull();

    click(actionOf(node.el, 'reassign'));
    click(node.el.querySelector('[data-action="release"]'));
    await flush();
    expect(ctx.transport.to('POST', `/tasks/${id}/release`)).toHaveLength(1);

    click(actionOf(node.el, 'reassign'));
    const open = node.el.querySelector('[role="menu"]');
    open?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(node.el.querySelector('[role="menu"]')).toBeNull();
    node.destroy();
  });

  it('computes durations and line texts', () => {
    const now = Date.parse('2026-10-17T10:10:00.000Z');
    expect(taskDuration(makeTask({ started_at: null }), now)).toBeNull();
    expect(taskDuration(makeTask({ started_at: '2026-10-17T10:00:00.000Z', status: 'RUNNING' }), now)).toBe(600_000);
    expect(
      taskDuration(makeTask({ started_at: '2026-10-17T10:00:00.000Z', cancelled_at: '2026-10-17T10:01:00.000Z' }), now),
    ).toBe(60_000);
    expect(taskDuration(makeTask({ started_at: '2026-10-17T10:00:00.000Z', status: 'COMPLETED' }), now)).toBeNull();
    // The clock is the work's (2026-12-10): it stops when the agent hands in, whatever the check takes.
    const started = '2026-10-17T10:00:00.000Z';
    const handedIn = '2026-10-17T10:00:17.000Z';
    for (const status of ['READY_FOR_VERIFICATION', 'VERIFYING', 'FAILED'] as const) {
      expect(taskDuration(makeTask({ started_at: started, status }), now, handedIn)).toBe(17_000);
      // Without a hand-in time it is measured as before.
      expect(taskDuration(makeTask({ started_at: started, status }), now)).toBe(600_000);
    }
    // Checked minutes later: still the 17 seconds the answer took.
    expect(
      taskDuration(
        makeTask({ started_at: started, completed_at: '2026-10-17T10:02:37.000Z', status: 'COMPLETED' }),
        now,
        handedIn,
      ),
    ).toBe(17_000);
    // Worked on again: the earlier attempt's end is not this one's, and the clock runs.
    expect(taskDuration(makeTask({ started_at: started, status: 'RUNNING' }), now, handedIn)).toBe(600_000);
    expect(taskDuration(makeTask({ started_at: started, status: 'REWORK' }), now, handedIn)).toBe(600_000);
    // A time before the start, or one that is no time, is not believed.
    expect(taskDuration(makeTask({ started_at: started, status: 'VERIFYING' }), now, '2026-10-17T09:00:00.000Z')).toBe(
      600_000,
    );
    expect(taskDuration(makeTask({ started_at: started, status: 'VERIFYING' }), now, 'soon')).toBe(600_000);
    expect(statText(null)).toBe('—');
    expect(statText({ added: 3, removed: 9 })).toBe('+3 −9');
  });
});

describe('goal card', () => {
  function group(overrides: Partial<GoalGroup> = {}): GoalGroup {
    const board = deriveBoard(makeScenario());
    return { ...(board.groups[0] as GoalGroup), ...overrides };
  }

  it('renders the goal with hostile text, inferred constraints marked, and progress', () => {
    const ctx = makeContext();
    const g = group({
      goal: makeGoal({
        request: `${HOSTILE} ${LONG}`,
        constraints: [`${HOSTILE}${BIDI}`],
        inferred_constraints: ['keep the API stable'],
      }),
    });
    const node = createGoalNode(ctx, { group: g });
    expectNoMarkup(node.el);
    expect(node.el.textContent).toContain(HOSTILE);
    expect(node.el.textContent).not.toContain(BIDI);
    expect(node.el.querySelector('.nd-pill-inferred')?.textContent).toContain('Inferred');
    expect(node.el.querySelectorAll('.nd-pill-constraint')).toHaveLength(1);
    expect(node.el.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('25');
    expect(node.el.textContent).toContain('25% (1 of 4 tasks)');
    expect(node.el.textContent).toContain('Plan v1');
    expect(node.el.querySelector('[data-action="land"]')).toBeNull();
  });

  // Who finished, who works on what, what waits and why: on the goal's own card (2026-11-18).
  it('tells the goal’s story in a few lines, what needs the person first, and keeps it up to date', () => {
    const goal = makeGoal({ status: 'ACTIVE' });
    const tasks = [
      makeTask({
        task_id: 't1',
        goal_id: goal.goal_id,
        summary: 'Wizard screens',
        status: 'RUNNING',
        agent_key: 'claude-1',
      }),
      makeTask({
        task_id: 't2',
        goal_id: goal.goal_id,
        summary: `Settings ${HOSTILE}`,
        status: 'PROPOSED',
        delegation_note: 'waits for “Wizard screens” (claude-1 is working on it)',
        waits_for: 'dependencies',
      }),
    ];
    const ctx = makeContext({ snapshot: makeSnapshot({ goals: [goal], tasks }) });
    const g = group({ goal, progress: { completed: 0, total: 2 }, taskIds: ['t1', 't2'] });
    const node = createGoalNode(ctx, { group: g });
    expectNoMarkup(node.el);
    const lines = () => [...node.el.querySelectorAll('.nd-story-line')];
    expect(lines().map((l) => l.querySelector('.nd-story-text')?.textContent)).toEqual([
      'Claude Code is working on “Wizard screens”',
      `“Settings ${HOSTILE}” waits for “Wizard screens” (Claude Code is working on it)`,
    ]);
    expect(lines().map((l) => l.className)).toEqual(['nd-story-line nd-story-work', 'nd-story-line nd-story-wait']);
    // Said in words for whoever does not see the mark.
    expect(lines()[0]?.querySelector('.visually-hidden')?.textContent).toBe('Running: ');
    // The first task is finished and the agent asks for something on the second.
    ctx.store.setState({
      board: makeSnapshot({
        goals: [goal],
        tasks: [
          { ...(tasks[0] as SnapshotTask), status: 'COMPLETED' },
          { ...(tasks[1] as SnapshotTask), status: 'WAITING', waiting_reason: 'blocked', agent_key: 'codex-1' },
        ],
      }),
    });
    node.update({ group: { ...g, progress: { completed: 1, total: 2 } } });
    expect(lines().map((l) => l.className)).toEqual(['nd-story-line nd-story-you', 'nd-story-line nd-story-done']);
    expect(lines()[0]?.textContent).toContain('Codex needs you');
    node.destroy();
  });

  it('offers "Ready to land" once completed and shows the integration state', () => {
    const ctx = makeContext();
    const g = group({
      goal: makeGoal({ status: 'COMPLETED' }),
      integration: { integrated: 2, conflicted: 1, failed: 0, not_needed: 0 },
      proposed: makePlan({ version: 2, status: 'PROPOSED' }),
    });
    const node = createGoalNode(ctx, { group: g });
    expect(node.el.textContent).toContain('2 merged · 1 merge conflict');
    expect(node.el.textContent).toContain('v2 proposed');
    click(node.el.querySelector('[data-action="land"]'));
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'land', id: g.goal.goal_id });
  });

  it('opens the goal’s conversation from the card, and closes the panel that is open beside the board', async () => {
    const goal = makeGoal({ status: 'ACTIVE' });
    const ctx = makeContext({
      answers: { [`POST /goals/${goal.goal_id}/conversation`]: { conversation_id: 'conv_1' } },
    });
    // A task's inspector is open while its goal's link is pressed.
    ctx.store.patch('ui', { drawer: { kind: 'inspector', id: 'task_0000000000000000000000aa01' } });
    const node = createGoalNode(ctx, { group: group({ goal }) });
    const link = actionOf(node.el, 'open-conversation') as HTMLButtonElement;
    expect(link.getAttribute('aria-label')).toBe('Open chat');
    click(link);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(ctx.transport.to('POST', `/goals/${goal.goal_id}/conversation`)).toHaveLength(1);
    expect(ctx.store.select('ui')).toMatchObject({
      activeView: 'chat',
      drawer: null,
      conversation: { id: 'conv_1', goal: goal.goal_id },
    });
  });

  it('cancels an open or running goal from the card, after asking; a finished one has nothing to cancel', async () => {
    const active = makeGoal({ status: 'ACTIVE' });
    const ctx = makeContext({ answers: { [`POST /goals/${active.goal_id}/cancel`]: { goal: active } } });
    const node = createGoalNode(ctx, { group: group({ goal: active }) });
    const cancel = node.el.querySelector('[data-action="cancel-goal"]') as HTMLButtonElement;
    // A small button with its words in its tooltip and its name (2026-11-18): its words pushed the
    // other buttons out of the card.
    expect(cancel.getAttribute('aria-label')).toBe('Cancel goal');
    expect(cancel.title).toContain('Cancel goal');
    // Saying "Keep it" changes nothing.
    ctx.confirmAnswer = false;
    click(cancel);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.confirms[0]?.title).toBe('Cancel this goal?');
    expect([ctx.confirms[0]?.body].flat().join(' ')).toContain('The work already done is kept');
    expect(ctx.transport.to('POST', `/goals/${active.goal_id}/cancel`)).toHaveLength(0);
    ctx.confirmAnswer = true;
    click(cancel);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(ctx.transport.to('POST', `/goals/${active.goal_id}/cancel`)[0]?.body).toEqual({
      reason: 'canceled on the Canvas',
    });
    expect(ctx.toasts.at(-1)).toEqual({ kind: 'success', text: 'Goal canceled' });
    expect(ctx.refreshes).toBe(1);

    // The desktop asks in its own dialog: the page does not ask a second time.
    const desktop = makeContext();
    (desktop as { platform: unknown }).platform = { ...desktop.platform, kind: 'tauri', desktop: {} };
    const onDesktop = createGoalNode(desktop, { group: group({ goal: makeGoal({ status: 'OPEN' }) }) });
    click(onDesktop.el.querySelector('[data-action="cancel-goal"]'));
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(desktop.confirms).toHaveLength(0);
    expect(desktop.transport.calls.filter((c) => c.method === 'POST')).toHaveLength(1);

    for (const status of ['COMPLETED', 'CANCELLED'] as const) {
      const done = createGoalNode(makeContext(), { group: group({ goal: makeGoal({ status }) }) });
      expect(done.el.querySelector('[data-action="cancel-goal"]')).toBeNull();
    }
  });

  it('offers to change a goal whose plan runs, and nothing to change before a plan or after the end', () => {
    const ctx = makeContext();
    const running = makeGoal({ status: 'ACTIVE' });
    const node = createGoalNode(ctx, { group: group({ goal: running, active: makePlan() }) });
    const change = node.el.querySelector('[data-action="change-goal"]') as HTMLButtonElement;
    expect(change.textContent).toBe('Change…');
    expect(change.getAttribute('aria-label')).toBe('Change goal');
    click(change);
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'change-goal', id: running.goal_id });
    // No plan yet (it is written or asked for from the card), a finished goal, a cancelled one.
    for (const g of [
      group({ goal: makeGoal({ status: 'OPEN' }), active: null }),
      group({ goal: makeGoal({ status: 'ACTIVE' }), active: null }),
      group({ goal: makeGoal({ status: 'COMPLETED' }), active: makePlan() }),
      group({ goal: makeGoal({ status: 'CANCELLED' }), active: makePlan() }),
    ]) {
      const other = createGoalNode(makeContext(), { group: g });
      expect(other.el.querySelector('[data-action="change-goal"]'), g.goal.status).toBeNull();
    }
  });

  it('says where a completed goal landed, or that its work is already in the folder', () => {
    const done = makeGoal({ status: 'COMPLETED' });
    const label = (landing: NonNullable<UiSnapshot['goal_landing']>[string] | undefined) => {
      const ctx = makeContext({
        snapshot: makeSnapshot({ goals: [done], ...(landing ? { goal_landing: { [done.goal_id]: landing } } : {}) }),
      });
      const node = createGoalNode(ctx, { group: group({ goal: done }) });
      const b = node.el.querySelector('[data-action="land"]') as HTMLButtonElement;
      click(b);
      // Each opens the same dialog, which says what there is to do.
      expect(ctx.store.select('ui').modal).toEqual({ kind: 'land', id: done.goal_id });
      return b.textContent;
    };
    // An older daemon, or a goal not landed yet.
    expect(label(undefined)).toBe('Ready to merge');
    expect(label({ work: 'branch', landed: null })).toBe('Ready to merge');
    expect(label({ work: 'mixed', landed: null })).toBe('Ready to merge');
    expect(label({ work: 'folder', landed: null })).toBe('Review and commit');
    expect(label({ work: 'branch', landed: { into: 'main', at: '2026-11-17T10:00:00.000Z' } })).toBe(
      'Merged into main',
    );
    // A hostile branch name is text, cut short.
    const hostile = label({ work: 'branch', landed: { into: `x${BIDI}${LONG}`, at: '2026-11-17T10:00:00.000Z' } });
    expect(hostile).not.toContain(BIDI);
    expect((hostile ?? '').length).toBeLessThan(60);
  });

  // In the trial a goal landed at 05:39 and its card still said "Ready to land" at 06:06: the card
  // redrew only when something it watched changed, and the landing was not among them (2026-11-18).
  it('turns "Ready to land" into "Landed into …" as soon as the board learns of the landing', () => {
    const done = makeGoal({ status: 'COMPLETED' });
    const ctx = makeContext({
      snapshot: makeSnapshot({ goals: [done], goal_landing: { [done.goal_id]: { work: 'branch', landed: null } } }),
    });
    const g = group({ goal: done });
    const node = createGoalNode(ctx, { group: g });
    const text = () => node.el.querySelector('[data-action="land"]')?.textContent;
    expect(text()).toBe('Ready to merge');
    ctx.store.setState({
      board: makeSnapshot({
        goals: [done],
        goal_landing: {
          [done.goal_id]: { work: 'branch', landed: { into: 's03-menu', at: '2026-11-18T05:39:00.000Z' } },
        },
      }),
    });
    // The same model, as the canvas hands it on every snapshot.
    node.update({ group: g });
    expect(text()).toBe('Merged into s03-menu');
    node.destroy();
  });

  describe('what Friday did (plan M12.7)', () => {
    const GID = 'goal_0000000000000000000000gg01';
    /** A goal with tasks and nothing else on record; each test changes what it needs. */
    const summary = (o: Partial<GoalSummary> = {}): GoalSummary => ({
      tasks: { total: 4, verified: 1 },
      claims_refused: 0,
      reworked: 0,
      held_for_human: 0,
      refused_by_policy: 0,
      sessions_lost: 0,
      sessions_recovered: 0,
      hosts: { attempts: 0, reported: 0, tokens: null, tokens_reporters: 0, cost_usd: null, cost_reporters: 0 },
      planning: { calls: 0, cost_usd: null, unknown_cost_calls: 0 },
      ...o,
    });
    const line = (root: Element) => root.querySelector('[data-role="did"]') as HTMLElement;

    it('words the facts as the plan does, in one line and in rows', () => {
      const s = summary({
        tasks: { total: 3, verified: 3 },
        claims_refused: 1,
        reworked: 1,
        held_for_human: 2,
        sessions_lost: 1,
        sessions_recovered: 1,
        hosts: { attempts: 2, reported: 2, tokens: 184_321, tokens_reporters: 2, cost_usd: 0.42, cost_reporters: 2 },
      });
      expect(goalSummaryLine(s)).toBe(
        '3 of 3 tasks passed checks · 1 failed checks, retried · you were asked 2 times · 1 agent interrupted, resumed · agents used 184k tokens, $0.42 (from 2 of 2 attempts)',
      );
      expect(goalSummaryRows(s)).toEqual([
        { label: 'Tasks that passed checks', value: '3 of 3' },
        { label: 'Attempts that failed checks', value: '1, retried' },
        { label: 'Times an agent asked you', value: '2' },
        { label: 'Actions Friday denied', value: 'None' },
        { label: 'Agents interrupted', value: '1, resumed' },
        { label: 'Agent usage', value: '184k tokens, $0.42 (from 2 of 2 attempts)' },
      ]);
      // Fewer reworked or recovered than refused or lost, and a planning cost.
      expect(
        goalSummaryLine(
          summary({
            claims_refused: 2,
            reworked: 1,
            sessions_lost: 2,
            sessions_recovered: 1,
            refused_by_policy: 1,
            planning: { calls: 2, cost_usd: 0.03, unknown_cost_calls: 0 },
          }),
        ),
      ).toBe(
        '1 of 4 tasks passed checks · 2 failed checks, 1 retried · Friday denied 1 action · 2 agents interrupted, 1 resumed · Friday planned in 2 calls, $0.03',
      );
    });

    it('never writes 0 for what nobody reported: no token figure without a report, a cost with its own count', () => {
      // Three attempts, none reported: the line has no token figure; the rows say so.
      const none = summary({
        hosts: { attempts: 3, reported: 0, tokens: null, tokens_reporters: 0, cost_usd: null, cost_reporters: 0 },
      });
      expect(goalSummaryLine(none)).toBe('1 of 4 tasks passed checks');
      expect(goalSummaryRows(none)).toContainEqual({
        label: 'Agent usage',
        value: 'Not reported (from 0 of 3 attempts)',
      });
      // One of three counted tokens and named no cost.
      expect(
        hostsWords({ attempts: 3, reported: 1, tokens: 1234, tokens_reporters: 1, cost_usd: null, cost_reporters: 0 }),
      ).toBe('1.2k tokens (from 1 of 3 attempts)');
      // Both counted tokens, one named a cost.
      expect(
        hostsWords({ attempts: 2, reported: 2, tokens: 5000, tokens_reporters: 2, cost_usd: 0.1, cost_reporters: 1 }),
      ).toBe('5.0k tokens (from 2 of 2 attempts), $0.10 (from 1 of 2 attempts)');
      // A goal without work has no line and no rows.
      const idle = summary({ tasks: { total: 0, verified: 0 } });
      expect(goalSummaryLine(idle)).toBeNull();
      expect(goalSummaryRows(idle)).toEqual([]);
    });

    it('shows the line on the card once the goal has tasks, reads it again when a task changes, and not for a goal without tasks', async () => {
      const s = summary({ tasks: { total: 4, verified: 1 }, claims_refused: 1, reworked: 1 });
      const ctx = makeContext({ answers: { [`GET /goals/${GID}`]: { summary: s } } });
      const node = createGoalNode(ctx, { group: group() });
      // Hidden until the answer arrives: nothing is shown that is not on record.
      expect(line(node.el).hidden).toBe(true);
      await flush();
      expect(line(node.el).hidden).toBe(false);
      expect(line(node.el).textContent).toBe('1 of 4 tasks passed checks · 1 failed checks, retried');
      expect(line(node.el).title).toContain('Actions Friday denied: None');
      expect(line(node.el).title).not.toContain('tokens');
      expectNoMarkup(node.el);
      // The same board again reads nothing new.
      node.update({ group: group() });
      await flush();
      expect(ctx.transport.to('GET', `/goals/${GID}`)).toHaveLength(1);
      // A task of the goal changed: the line is read again.
      const scenario = makeScenario();
      ctx.board({
        ...scenario,
        tasks: scenario.tasks.map((t) => (t.plan_key === 'api' ? { ...t, status: 'FAILED' as const } : t)),
      });
      node.update({ group: group() });
      await flush();
      expect(ctx.transport.to('GET', `/goals/${GID}`)).toHaveLength(2);
      node.destroy();

      // A goal without tasks asks for nothing and shows nothing.
      const quiet = makeContext({ answers: { [`GET /goals/${GID}`]: { summary: s } } });
      const empty = createGoalNode(quiet, {
        group: group({
          goal: makeGoal({ status: 'OPEN', plan_id: null }),
          active: null,
          taskIds: [],
          progress: { total: 0, completed: 0 },
        }),
      });
      await flush();
      expect(quiet.transport.to('GET', `/goals/${GID}`)).toHaveLength(0);
      expect(line(empty.el).hidden).toBe(true);
    });
  });

  describe('an open goal without a plan (review R1)', () => {
    const GID = 'goal_0000000000000000000000gg01';
    const unplanned = () =>
      group({
        goal: makeGoal({ goal_id: GID, status: 'OPEN', plan_id: null }),
        active: null,
        proposed: null,
        taskIds: [],
        progress: { completed: 0, total: 0 },
      });
    const brain = (planner_available: boolean) => ({ planner_available }) as UiSnapshot['brain'];

    it('offers "Write the plan", which opens the plan editor on the goal', () => {
      const ctx = makeContext();
      const node = createGoalNode(ctx, { group: unplanned() });
      expect(actionOf(node.el, 'brain-plan')).toBeNull();
      click(actionOf(node.el, 'write-plan'));
      expect(ctx.store.select('ui').modal).toEqual({ kind: 'plan-editor', id: GID, mode: 'first' });
    });

    it('lets the Master Brain plan while a planner is ready', async () => {
      const ctx = makeContext({
        snapshot: makeSnapshot({ brain: brain(true) }),
        answers: { [`POST /goals/${GID}/replan`]: { result: 'proposed plan_1 v1 with 3 task(s)' } },
      });
      const node = createGoalNode(ctx, { group: unplanned() });
      expect(actionOf(node.el, 'write-plan')).not.toBeNull();
      click(actionOf(node.el, 'brain-plan'));
      await flush();
      expect(ctx.transport.to('POST', `/goals/${GID}/replan`)).toHaveLength(1);
      expect(ctx.refreshes).toBe(1);
      expect(ctx.toasts.at(-1)).toMatchObject({ kind: 'success', text: expect.stringContaining('proposed a plan') });
    });

    it('says when the Master Brain proposed nothing', async () => {
      const ctx = makeContext({
        snapshot: makeSnapshot({ brain: brain(true) }),
        answers: { [`POST /goals/${GID}/replan`]: { result: `failed: ${HOSTILE}` } },
      });
      const node = createGoalNode(ctx, { group: unplanned() });
      click(actionOf(node.el, 'brain-plan'));
      await flush();
      expect(ctx.toasts.at(-1)).toMatchObject({ kind: 'warn', detail: `failed: ${HOSTILE}` });
    });

    it('shows the Master Brain planning instead of asking it twice', () => {
      const ctx = makeContext({
        snapshot: makeSnapshot({
          brain: brain(true),
          brain_jobs: [{ job_id: 'job_1', kind: 'plan', status: 'calling', goal_id: GID }],
        }),
      });
      const node = createGoalNode(ctx, { group: unplanned() });
      expect(node.el.textContent).toContain('Planning…');
      // Said in the card's body too, with how long it takes (2026-11-23).
      expect(node.el.querySelector('.nd-planning[role="status"]')?.textContent).toContain(
        'Friday is writing the plan. This usually takes 10 to 30 seconds',
      );
      expect(actionOf(node.el, 'brain-plan')).toBeNull();
      expect(actionOf(node.el, 'write-plan')).not.toBeNull();
    });

    it('follows the planner and the plan on the board', () => {
      const ctx = makeContext();
      const node = createGoalNode(ctx, { group: unplanned() });
      expect(actionOf(node.el, 'brain-plan')).toBeNull();
      ctx.board(makeSnapshot({ brain: brain(true) }));
      node.update({ group: unplanned() });
      expect(actionOf(node.el, 'brain-plan')).not.toBeNull();
      node.update({ group: { ...unplanned(), proposed: makePlan({ status: 'PROPOSED' }) } });
      expect(actionOf(node.el, 'write-plan')).toBeNull();
      expect(actionOf(node.el, 'brain-plan')).toBeNull();
    });

    it('offers nothing for a goal with a plan, or one that is not open', () => {
      const ctx = makeContext({ snapshot: makeSnapshot({ brain: brain(true) }) });
      expect(actionOf(createGoalNode(ctx, { group: group() }).el, 'write-plan')).toBeNull();
      const cancelled = { ...unplanned(), goal: makeGoal({ status: 'CANCELLED', plan_id: null }) };
      const node = createGoalNode(ctx, { group: cancelled });
      expect(actionOf(node.el, 'write-plan')).toBeNull();
      expect(node.el.textContent).toContain('No plan yet');
      expect(planNeed(group(), null)).toBeNull();
    });
  });

  // "NO PLAN1 merged" (2026-12-09): the badge of a change asked for in the Chat ran into the words
  // beside it. It is shorter now, a thing of its own beside the merge count, and neither is squeezed.
  it('says "One task" for a change asked for in the Chat, apart from what was merged', () => {
    const ctx = makeContext();
    const done = group({
      goal: makeGoal({ mode: 'do', status: 'COMPLETED' }),
      integration: { integrated: 1, conflicted: 0, failed: 0, not_needed: 0 },
    });
    const node = createGoalNode(ctx, { group: done });
    const foot = node.el.querySelector('.nd-goal-foot') as HTMLElement;
    const badges = Array.from(foot.querySelectorAll(':scope > .badge')).map((b) => b.textContent);
    expect(badges).toEqual(['One task']);
    expect(foot.querySelector(':scope > .badge')?.getAttribute('title')).toBe(
      'Started from your message, without a plan',
    );
    expect(foot.querySelector(':scope > .nd-integration')?.textContent).toBe('1 merged');
    // Never "No plan yet" for it, with or without a plan record.
    const bare = createGoalNode(ctx, {
      group: group({
        goal: makeGoal({ mode: 'do', status: 'CANCELLED', plan_id: null }),
        active: null,
        proposed: null,
      }),
    });
    expect(bare.el.textContent).not.toContain('No plan yet');
    expect(bare.el.querySelector('.nd-goal-foot > .badge')?.textContent).toBe('One task');
    // The style sheet keeps both from being squeezed under each other.
    const css = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'styles', 'nodes.css'),
      'utf8',
    );
    expect(css).toMatch(/\.nd-goal-foot > \.badge,\s*\.nd-goal-foot > \.nd-integration \{\s*flex-shrink: 0;/);
  });

  it('computes percentages and integration text', () => {
    expect(progressPercent({ completed: 0, total: 0 })).toBe(0);
    expect(progressPercent({ completed: 2, total: 3 })).toBe(67);
    expect(integrationText({ integrated: 0, conflicted: 0, failed: 0, not_needed: 0 })).toBeNull();
    expect(integrationText({ integrated: 0, conflicted: 0, failed: 2, not_needed: 1 })).toBe(
      '2 failed to merge · 1 had nothing to merge',
    );
  });
});

describe('agent pod', () => {
  function pod(overrides: Partial<PodModel> = {}): PodModel {
    const board = deriveBoard(makeScenario());
    return { ...(board.pods[0] as PodModel), ...overrides };
  }
  function activity(target: string, kind: 'write' | 'command' = 'write'): AgentActivity {
    return {
      current: { at: 1, tool: `Edit${ZW}`, kind, target, decision: 'allow', taskId: 'task_00000000000000000000api001' },
      log: [],
      // Reported for the attempt the agent is on.
      usage: { cost_usd: 0.18, input_tokens: 18_000, output_tokens: 400, runId: pod().run?.run_id ?? null },
      model: null,
    };
  }
  const model = (extra: Partial<PodCardModel> = {}): PodCardModel => ({
    pod: pod(),
    activity: null,
    stats: null,
    lastToolMs: null,
    recentFile: null,
    selected: false,
    ...extra,
  });

  // For people (2026-11-18): name, job, what it is doing, what it runs on and has spent. "what is
  // this token last tool this shit… whats the use of user to know this?" (the trial).
  it('renders its name, job, what it does, the model and spend, and the file, with hostile strings visible', () => {
    const ctx = makeContext();
    const target = `src/${BIDI}${HOSTILE}${LONG}.ts`;
    const node = createAgentPod(
      ctx,
      model({ activity: activity(target), stats: { added: 14, removed: 2 }, lastToolMs: 1100 }),
    );
    expectNoMarkup(node.el);
    const t = node.el.textContent ?? '';
    // Its heading is the product; the key Friday knows it by is in the tooltip, not on the card,
    // and the product is not said a second time beside it.
    const heading = node.el.querySelector('.nd-key') as HTMLElement;
    expect(heading.textContent).toBe('Claude Code');
    expect(heading.title).toBe('Agent key: claude-1');
    expect(node.el.querySelector('.nd-vendor')?.textContent).toBe('');
    expect(t).not.toContain('claude-1');
    expect(node.el.getAttribute('aria-label')).toBe('Agent Claude Code: Working on “Add the subscription API”');
    expect(node.el.querySelector('[data-action="terminal"]')?.getAttribute('aria-label')).toBe(
      'View live output of Claude Code',
    );
    // How far Friday holds it, in words, said because it is not the usual; the level in the tooltip.
    expect(t).toContain('Monitoring only');
    expect(t).not.toContain('L1 reported');
    expect(node.el.querySelector('.badge-info')?.getAttribute('title')).toContain('(level L1, reported)');
    expect(node.el.querySelector('[data-role="doing"]')?.textContent).toBe('Working on “Add the subscription API”');
    const runsOn = node.el.querySelector('[data-role="runs-on"]') as HTMLElement;
    expect(runsOn.textContent).toBe('Claude Haiku 5.5 · $0.18 so far');
    // Tokens and the last action's time: there for whoever looks, not on the card.
    expect(t).not.toContain('tokens');
    expect(t).not.toContain('last tool');
    expect(runsOn.title).toContain('18k tokens');
    expect(runsOn.title).toContain('1.1 s');
    expect(t).toContain('+14 −2');
    expect(t).toContain('Started by Friday');
    const file = node.el.querySelector('[data-action="diff"]') as HTMLElement;
    expect(file.textContent).toContain('⟨U+202E⟩');
    expect(Array.from(file.textContent ?? '').length).toBeLessThan(80);
    // What it does, in a word; the host's own name for the tool in its tooltip, as text.
    expect(node.el.querySelector('.nd-tool')?.textContent).toBe('Editing');
    expect(node.el.querySelector('.nd-tool')?.getAttribute('title')).toContain('⟨U+200B⟩');
    click(file);
    expect(ctx.store.select('ui').drawer).toEqual({
      kind: 'diff',
      id: 'task_00000000000000000000api001',
      path: target,
    });
  });

  /**
   * The live test of 2026-11-23: Antigravity stopped to ask its person about `npm run typecheck`
   * (its own safety check had failed), and the card said only "Running a command".
   */
  it('says the agent’s own window may be asking, for a call in an editor that has run 20 s', () => {
    const ctx = makeContext();
    const attached = pod({
      harness: { ...(pod().harness as NonNullable<PodModel['harness']>), attach_mode: 'attach', vendor: 'antigravity' },
    });
    const run = activity('npm run typecheck', 'command');
    const at = run.current?.at ?? 0;
    const node = createAgentPod(ctx, model({ pod: attached, activity: run, now: at + 5000 }));
    expect(node.el.querySelector('[data-role="may-ask"]')).toBeNull();
    node.update(model({ pod: attached, activity: run, now: at + 21_000 }));
    expect(node.el.querySelector('[data-role="may-ask"]')?.textContent).toBe(
      'Still running, or Antigravity needs your input',
    );
    // A session Friday started has nobody to ask: nothing is said there.
    node.update(model({ activity: run, now: at + 60_000 }));
    expect(node.el.querySelector('[data-role="may-ask"]')).toBeNull();
  });

  // The card said "Idle" on one line and "Working" on the next (2026-12-09): the last tool of a
  // task that had ended stayed the current one, since a turn-end never came (Codex sends none).
  it('says nothing is going on once the agent no longer holds the task its last tool was for', () => {
    const ctx = makeContext();
    const held = pod();
    const run = activity('src/api.ts');
    expect(held.taskId).toBe(run.current?.taskId);
    const node = createAgentPod(ctx, model({ pod: held, activity: run }));
    expect(node.el.querySelector('.nd-tool')?.textContent).toBe('Editing');
    expect(liveActivity({ pod: held, activity: run })).toBe(run.current);

    // The task ended and the agent is free: the board holds no task for it.
    const free = { ...held, taskId: null, task: null, working: false, agent: { ...held.agent, status: 'AVAILABLE' } };
    node.update(model({ pod: free as PodModel, activity: run }));
    expect(node.el.querySelector('[data-role="doing"]')?.textContent).toMatch(/^Idle/);
    expect(node.el.querySelector('.nd-tool')?.textContent).toBe('No activity');
    expect(node.el.querySelector('.nd-target')).toBeNull();
    expect(liveActivity({ pod: free as PodModel, activity: run })).toBeNull();
    expect(mayBeAsking({ pod: free as PodModel, activity: run, now: 1e9 })).toBe(false);

    // On another task by now: the old task's tool is not what it does there.
    const moved = { ...held, taskId: 'task_00000000000000000000other1' };
    expect(liveActivity({ pod: moved as PodModel, activity: run })).toBeNull();
    // A tool that names no task (a session its person works in, outside any task) is still shown.
    const loose = { ...run, current: run.current ? { ...run.current, taskId: null } : null };
    expect(liveActivity({ pod: free as PodModel, activity: loose })).toBe(loose.current);
    expect(liveActivity({ pod: held, activity: null })).toBeNull();
  });

  it('opens the live stream on click and Enter, and shows a command as text', () => {
    const ctx = makeContext();
    const node = createAgentPod(ctx, model({ activity: activity(`rm -rf /${BIDI}`, 'command') }));
    expect(node.el.querySelector('[data-action="diff"]')).toBeNull();
    expect(node.el.querySelector('.nd-target')?.textContent).toContain('⟨U+202E⟩');
    click(node.el.querySelector('.nd-model'));
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'terminal', id: 'claude-1' });
    ctx.store.patch('ui', { drawer: null });
    node.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(ctx.store.select('ui').drawer?.kind).toBe('terminal');
    ctx.store.patch('ui', { drawer: null });
    click(node.el.querySelector('[data-action="terminal"]'));
    expect(ctx.store.select('ui').drawer?.kind).toBe('terminal');
  });

  it('marks shadows and shows the requested model when none was observed', () => {
    const ctx = makeContext();
    const p = pod({
      agent: makeAgent({ shadow: true }),
      harness: makeHarness({ observed_model: null, enforcement_level: 'L0', attach_mode: 'attach' }),
      run: makeRun({ model_requested: 'big-model', model_observed: null }),
      usage: null,
    });
    const node = createAgentPod(ctx, model({ pod: p }));
    const t = node.el.textContent ?? '';
    expect(t).toContain('Shadow');
    expect(t).toContain('big-model');
    expect(t).toContain('(requested)');
    expect(t).toContain('Monitoring only');
    expect(t).not.toContain('L0');
    expect(t).toContain('Runs in your editor');
    expect(podUsage({ pod: p, activity: null })).toEqual({ cost: '—', tokens: '—' });
    // What the agent reported for another attempt is not this attempt's spend (2026-12-10): the card
    // showed the cost of the message before while it worked on the next one.
    const run = { ...(pod().run as NonNullable<PodModel['run']>), run_id: 'run_now' };
    const on = { ...p, run, usage: null };
    const earlier = {
      current: null,
      log: [],
      model: null,
      usage: { cost_usd: 0.07, input_tokens: 900, output_tokens: 100 },
    };
    expect(podUsage({ pod: on, activity: { ...earlier, usage: { ...earlier.usage, runId: 'run_before' } } })).toEqual({
      cost: '—',
      tokens: '—',
    });
    expect(podUsage({ pod: on, activity: earlier })).toEqual({ cost: '—', tokens: '—' });
    expect(podUsage({ pod: on, activity: { ...earlier, usage: { ...earlier.usage, runId: 'run_now' } } })).toEqual({
      cost: '$0.07',
      tokens: '1.0k',
    });
    // An agent on no attempt shows no spend "so far".
    expect(
      podUsage({
        pod: { ...p, run: null, usage: null },
        activity: { ...earlier, usage: { ...earlier.usage, runId: 'run_before' } },
      }),
    ).toEqual({ cost: '—', tokens: '—' });
    expect(podModelName({ pod: { ...p, run: null }, activity: null })).toBeNull();
    expect(vendorLabel({ harness: null })).toBe('Agent');
  });

  // "Reported" and "Unverified" were codes a person could not read (the trial, 2026-11-18).
  it('says how far Friday holds an agent in words, with the level in the tooltip, and only when unusual', () => {
    const basis = `Friday hooks from this session ${HOSTILE}`;
    expect(enforcementWords('L1', 'enforcing', basis)).toEqual({
      label: 'Permissions enforced',
      tone: 'good',
      title: `Friday checks each of this agent’s actions before it happens and can block it. (level L1, enforcing: ${basis})`,
    });
    expect(enforcementWords('L2', null)).toMatchObject({ label: 'Permissions enforced', tone: 'strong' });
    expect(enforcementWords('L1', 'reported')).toMatchObject({ label: 'Monitoring only', tone: 'info' });
    expect(enforcementWords('L1', 'degraded')).toMatchObject({
      label: 'Enforcement not confirmed',
      tone: 'warn',
      title: expect.stringContaining('(level L1, degraded)'),
    });
    expect(enforcementWords('L1', null).title).toContain('(level L1, unverified)');
    expect(enforcementWords('L0', 'observed')).toMatchObject({ label: 'Monitoring only', tone: 'muted' });
    expect(enforcementWords(null, null).title).toContain('(level L0, observed)');
    // On the card: nothing is said when Friday checks every action, which is the usual.
    const ctx = makeContext();
    const p = pod({
      harness: makeHarness({ enforcement_level: 'L1', enforcement_status: 'enforcing', enforcement_basis: basis }),
    });
    const node = createAgentPod(ctx, model({ pod: p }));
    expect(node.el.querySelector('.badge-good')).toBeNull();
    expect(node.el.textContent).not.toContain('Permissions enforced');
    // When not, the words are there, with the level and the basis as text in the tooltip.
    const unsure = createAgentPod(
      ctx,
      model({
        pod: pod({
          harness: makeHarness({ enforcement_level: 'L1', enforcement_status: 'degraded', enforcement_basis: basis }),
        }),
      }),
    );
    const badge = unsure.el.querySelector('.badge-warn') as HTMLElement;
    expect(badge.textContent).toBe('Enforcement not confirmed');
    expect(badge.title).toContain('L1');
    expect(badge.title).toContain(HOSTILE);
    expectNoMarkup(unsure.el);
  });

  it('says what an agent is doing in one sentence', () => {
    const agent = (status: string) => makeAgent({ status: status as never });
    const spawn = makeHarness({ attach_mode: 'spawn' });
    const editor = makeHarness({ attach_mode: 'attach' });
    const task = makeTask({ summary: 'Settings screens', status: 'RUNNING' });
    expect(doingWords({ agent: agent('BUSY'), task, taskId: task.task_id, harness: spawn })).toBe(
      'Working on “Settings screens”',
    );
    expect(
      doingWords({ agent: agent('BUSY'), task: { ...task, status: 'WAITING' }, taskId: task.task_id, harness: spawn }),
    ).toBe('Needs your input on “Settings screens”');
    expect(doingWords({ agent: agent('AVAILABLE'), task: null, taskId: null, harness: spawn })).toBe('Idle');
    expect(doingWords({ agent: agent('AVAILABLE'), task: null, taskId: null, harness: editor })).toBe(
      'Idle. It takes a task when you prompt it.',
    );
    expect(doingWords({ agent: agent('DISCONNECTED'), task: null, taskId: null, harness: spawn })).toBe(
      'Not connected',
    );
    expect(doingWords({ agent: agent('AVAILABLE'), task: null, taskId: null, harness: null })).toBe('Not connected');
  });

  it('measures the last tool from its decision to its completion', () => {
    const d = new ToolDurations();
    const cur = (at: number, decision: 'allow' | 'done' | 'deny' | 'failed') =>
      ({
        current: { at, tool: 'Edit', kind: 'write', target: null, decision, taskId: null },
        log: [],
        usage: null,
        model: null,
      }) as AgentActivity;
    const a1 = cur(1000, 'allow');
    d.observe({ k: a1 });
    d.observe({ k: a1 }); // the same activity again changes nothing
    expect(d.last('k')).toBeNull();
    d.observe({ k: cur(2100, 'done') });
    expect(d.last('k')).toBe(1100);
    d.observe({ k: cur(3000, 'allow') });
    d.observe({ k: cur(3100, 'deny') });
    d.observe({ k: cur(3500, 'failed') });
    expect(d.last('k')).toBe(1100);
    expect(d.last('other')).toBeNull();
  });
});

describe('proposed plan', () => {
  const goal = makeGoal();
  const plan = makePlan({
    version: 2,
    status: 'PROPOSED',
    summary: `${HOSTILE} ${LONG}`,
    proposed_by: { kind: 'master_brain', id: 'brain' } as never,
    tasks: [
      makePlanTask({ key: 'a', change: 'new' }),
      makePlanTask({ key: 'b', change: 'rework', task_id: 'task_b', note: `${HOSTILE} fix it` }),
      makePlanTask({ key: 'c', change: 'drop' }),
    ],
  });

  it('approves only in the review, where every task is shown in full (review M9i)', () => {
    const ctx = makeContext();
    const bar = createPlanReviewBar(ctx, { goalId: goal.goal_id, plan });
    expectNoMarkup(bar.el);
    expect(bar.el.textContent).toContain('Plan v2 proposed');
    expect(bar.el.textContent).toContain('by the planning model');
    expect(bar.el.textContent).toContain('1 new · 1 with changes requested · 1 dropped');
    expect(actionOf(bar.el, 'approve')).toBeNull();
    click(actionOf(bar.el, 'review'));
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'plan-review', id: goal.goal_id });
    expect(ctx.transport.calls).toHaveLength(0);
    bar.destroy();
  });

  it('arms Reject only after 700 ms and a real pointer move, never from the click’s own focus', async () => {
    vi.useFakeTimers();
    const ctx = makeContext();
    const bar = createPlanReviewBar(ctx, { goalId: goal.goal_id, plan });
    document.body.append(bar.el);
    const reject = actionOf(bar.el, 'reject') as HTMLButtonElement;
    await vi.advanceTimersByTimeAsync(ARM_DELAY_MS);
    // Focus from a click, and a pointer event that did not move, arm nothing.
    bar.el.dispatchEvent(new Event('focusin'));
    bar.el.dispatchEvent(new MouseEvent('pointermove', { clientX: 10, clientY: 10 }));
    expect(reject.getAttribute('aria-disabled')).toBe('true');
    bar.el.dispatchEvent(new MouseEvent('pointermove', { clientX: 14, clientY: 11 }));
    expect(reject.getAttribute('aria-disabled')).toBe('false');
    // A move of the card re-arms.
    bar.moved?.();
    expect(reject.getAttribute('aria-disabled')).toBe('true');
    bar.destroy();
  });

  it('rejects with a note', async () => {
    vi.useFakeTimers();
    const ctx = makeContext();
    const bar = createPlanReviewBar(ctx, { goalId: goal.goal_id, plan });
    document.body.append(bar.el);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));
    bar.el.dispatchEvent(new Event('focusin'));
    await vi.advanceTimersByTimeAsync(ARM_DELAY_MS);
    click(actionOf(bar.el, 'reject'));
    const field = bar.el.querySelector('textarea') as HTMLTextAreaElement;
    expect(field).not.toBeNull();
    field.value = `  ${HOSTILE}  `;
    click(actionOf(bar.el, 'reject-send'));
    await vi.advanceTimersByTimeAsync(0);
    const calls = ctx.transport.to('POST', `/plans/${plan.plan_id}/versions/2/reject`);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ note: HOSTILE });
    bar.destroy();
  });

  it('renders ghosts for new and reworked tasks with hostile text', () => {
    const ctx = makeContext();
    const board = deriveBoard(
      (() => {
        const s = makeScenario();
        s.tasks.push(makeTask({ task_id: 'task_b', goal_id: goal.goal_id }));
        const p = s.plans[goal.goal_id];
        if (p)
          p.proposed = {
            ...plan,
            tasks: [
              makePlanTask({ key: `k${BIDI}`, change: 'new', summary: `${HOSTILE} ${LONG}` }),
              makePlanTask({ key: 'b', change: 'rework', task_id: 'task_b', note: `${HOSTILE} fix it` }),
            ],
          };
        return s;
      })(),
    );
    const ghosts = [...board.ghosts.values()];
    expect(ghosts).toHaveLength(2);
    const first = createPlanGhost(ctx, { ghost: ghosts[0] as never });
    expectNoMarkup(first.el);
    expect(first.el.textContent).toContain('New');
    expect(first.el.querySelector('.nd-id')?.textContent).toContain('⟨U+202E⟩');
    expect(Array.from(first.el.querySelector('.nd-summary')?.textContent ?? '').length).toBeLessThanOrEqual(200);
    const second = createPlanGhost(ctx, { ghost: ghosts[1] as never });
    expect(second.el.textContent).toContain('Request changes to task_b');
    click(actionOf(second.el, 'review'));
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'plan-review', id: goal.goal_id });
  });

  it("shows a new task's note, the ceiling cut, beside its scope (plan M12.2)", () => {
    const ctx = makeContext();
    const cut = `scope.write cut to the project's scope for role frontend: frontend/** (the plan asked for **; policies/teams.yaml)`;
    const board = deriveBoard(
      (() => {
        const s = makeScenario();
        const p = s.plans[goal.goal_id];
        if (p) {
          p.proposed = {
            ...plan,
            tasks: [
              makePlanTask({
                key: 'page',
                change: 'new',
                role: 'frontend',
                scope: { write: ['frontend/**'], read: [] },
                note: cut,
              }),
              makePlanTask({ key: 'api', change: 'new', note: null }),
            ],
          };
        }
        return s;
      })(),
    );
    const [withNote, without] = [...board.ghosts.values()];
    const shown = createPlanGhost(ctx, { ghost: withNote as never });
    const foot = shown.el.querySelector('.nd-ghost-note') as HTMLElement;
    expect(foot.textContent).toContain('Proposed in plan v2 · scope.write cut to');
    expect(foot.title).toBe(cut);
    expect(shown.el.textContent).toContain('frontend/**');
    const plain = createPlanGhost(ctx, { ghost: without as never });
    expect(plain.el.querySelector('.nd-ghost-note')?.textContent).toBe('Proposed in plan v2');
    expect(plain.el.querySelector('.nd-ghost-note')?.hasAttribute('title')).toBe(false);
  });

  it('counts changes and names who proposed', () => {
    expect(planCounts(plan)).toEqual({ new: 1, rework: 1, drop: 1, keep: 0 });
    expect(proposer({ proposed_by: { kind: 'human', id: 'x' } as never })).toBe('you');
    expect(proposer({ proposed_by: { kind: 'agent', id: 'x' } as never })).toBe('Agent');
  });

  it('arming needs both the delay and an engagement after the last reset', () => {
    vi.useFakeTimers();
    const changes: boolean[] = [];
    const a = new Arming((v) => changes.push(v), 100);
    vi.advanceTimersByTime(200);
    expect(a.armed).toBe(false);
    a.engage();
    expect(a.armed).toBe(true);
    a.reset();
    a.engage();
    expect(a.armed).toBe(false);
    vi.advanceTimersByTime(100);
    expect(a.armed).toBe(true);
    expect(changes).toEqual([true, false, true]);
    a.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('common helpers', () => {
  it('limits pills with a "+N" pill and fingerprints values', () => {
    const out = pills(['a', 'b', 'c', 'd'], 2, (v) => {
      const el = document.createElement('span');
      el.textContent = v;
      return el;
    });
    expect(out).toHaveLength(3);
    expect(out[2]?.textContent).toBe('+2');
    expect(fingerprint({ a: 1 })).toBe(fingerprint({ a: 1 }));
  });

  it('keeps an action button busy while its call runs', async () => {
    let release: () => void = () => undefined;
    const b = actionButton('Go', 'play', () => new Promise<void>((r) => (release = r)), { busyLabel: 'Going…' });
    b.click();
    expect(b.disabled).toBe(true);
    expect(b.textContent).toBe('Going…');
    b.click();
    release();
    await flush();
    expect(b.disabled).toBe(false);
    expect(b.textContent).toBe('Go');
  });
});
