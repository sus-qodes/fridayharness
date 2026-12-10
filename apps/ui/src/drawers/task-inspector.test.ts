import type { ContextExplanation, ContextPacket, TaskDiff, TaskDiffFile, UiSnapshot } from '@friday/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { RecordedCall } from '../test/context.js';
import { makeContext } from '../test/context.js';
import {
  makeAgent,
  makeEscalation,
  makeEvent,
  makeHarness,
  makeRun,
  makeSnapshot,
  makeTask,
  makeVerification,
  PID,
  T0,
} from '../test/fixtures.js';
import {
  createTaskInspector,
  INSPECTOR_TABS,
  inspectorActions,
  inspectorTabOf,
  routingPair,
  whyLine,
} from './task-inspector.js';

const IMG = '<img src=x onerror=alert(1)>';
const BIDI = '\u202E';
const ZW = '\u200B';
const LONG = 'z'.repeat(5000);
const TID = 'task_0000000000000000000000aa01';
const DEP = 'task_00000000000000000000dep001';
const NEXT = 'task_00000000000000000000nxt001';

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
}

function buttonNamed(root: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(text));
}

function boardWith(status: string, extra: Partial<ReturnType<typeof makeTask>> = {}) {
  return makeSnapshot({
    tasks: [
      makeTask({
        status: status as never,
        summary: `Fix ${IMG} pricing ${BIDI}now`,
        description: `${IMG}\n${LONG}`,
        acceptance_criteria: [`tests pass ${IMG}`],
        scope: { write: [`src/${BIDI}**`], read: [`docs/${ZW}**`] },
        dependencies: [DEP],
        agent_key: 'claude-1',
        ...extra,
      }),
      makeTask({ task_id: DEP, summary: 'Prepare the API', status: 'COMPLETED' }),
      makeTask({ task_id: NEXT, summary: 'Document it', dependencies: [TID] }),
    ],
    runs: { [TID]: makeRun({ branch_ref: `friday/task-${BIDI}x`, execution_root: 'C:/wt/abc' }) },
    verifications: {
      [TID]: makeVerification({
        commit_sha: 'f'.repeat(40),
        summary: `ran ${IMG}`,
        checks: [
          {
            name: `tests ${IMG}`,
            kind: 'test',
            status: 'PASSED',
            exit_code: 0,
            artifact_ref: null,
            summary: 'ok',
            required: true,
            origin: 'configured',
            duration_ms: 4200,
            details: null,
          },
          {
            name: 'friday.diff',
            kind: 'diff',
            status: 'FAILED',
            exit_code: null,
            artifact_ref: null,
            summary: null,
            required: false,
            origin: 'friday',
            duration_ms: 30,
            details: null,
          },
        ],
      }),
    },
    integrations: {
      [TID]: {
        integration_id: 'int_1',
        goal_id: 'goal_1',
        task_id: TID,
        status: 'conflicted',
        branch: 'friday/goal-1',
        task_commit: null,
        base_commit: null,
        merged_commit: null,
        conflicts: [`src/${BIDI}a.ts`],
        checks: [],
        summary: `conflict ${IMG}`,
        created_at: T0,
      },
    },
  });
}

describe('inspectorActions', () => {
  it.each([
    ['READY', null, false, ['cancel']],
    ['READY_FOR_VERIFICATION', null, false, ['verify', 'cancel']],
    ['WAITING', 'blocked', false, ['continue', 'cancel']],
    ['WAITING', 'agent_error', false, ['continue', 'recover', 'cancel']],
    ['FAILED', null, false, ['rework', 'cancel']],
    ['HARNESS_LOST', null, false, ['recover', 'cancel']],
    ['RUNNING', null, true, ['recover', 'cancel']],
    // An agent holds it: besides Cancel, the quiet way to hand it over or start it again.
    ['RUNNING', null, false, ['unstick', 'cancel']],
    ['ASSIGNED', null, false, ['unstick', 'cancel']],
    ['COMPLETED', null, false, []],
    ['CANCELLED', null, false, []],
  ])('%s (%s, recovery question %s) → %j', (status, reason, recoveryQuestion, actions) => {
    expect(
      inspectorActions({ status: status as never, waiting_reason: reason as never }, { recoveryQuestion }),
    ).toEqual(actions);
  });
});

describe('the task inspector: tabs', () => {
  it('names them Overview · Changes · History · What the agent was given, in that order (review M9k)', () => {
    const ctx = makeContext({ snapshot: boardWith('READY') });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    const tabs = [...drawer.el.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((t) => t.textContent)).toEqual(['Overview', 'Changes', 'History', 'Context']);
    expect(tabs.map((t) => t.dataset.tab)).toEqual([...INSPECTOR_TABS]);
    expect(drawer.el.textContent).not.toContain('Git');
    expect(drawer.el.textContent).not.toContain('What the agent was given');
    // The panels follow the tabs' order, so the arrow keys and the eye agree.
    const panels = [...drawer.el.querySelectorAll<HTMLElement>('[role="tabpanel"]')];
    expect(panels.map((p) => p.getAttribute('aria-labelledby'))).toEqual(tabs.map((t) => t.id));
    drawer.destroy();
  });

  it('opens on the tab a request names; the older name "git" still opens Changes', () => {
    expect(inspectorTabOf('changes')).toBe('changes');
    expect(inspectorTabOf('git')).toBe('changes');
    expect(inspectorTabOf('context')).toBe('context');
    expect(inspectorTabOf(undefined)).toBe('overview');
    expect(inspectorTabOf('nonsense')).toBe('overview');
    const ctx = makeContext({ snapshot: boardWith('RUNNING') });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID, tab: 'git' });
    expect(drawer.el.querySelector('[role="tab"][data-tab="changes"]')?.getAttribute('aria-selected')).toBe('true');
    drawer.destroy();
  });
});

describe('the task inspector: Overview', () => {
  it('prepares a blocked task worktree on request and displays its path and branch', async () => {
    const folder = 'C:/worktrees/isolated-task';
    const branch = `friday/${TID}`;
    const ctx = makeContext({
      snapshot: boardWith('READY', { waits_for: 'worktree', delegation_note: 'Open this task in its worktree.' }),
      answers: { [`POST /tasks/${TID}/worktree`]: { worktree: { path: folder, branch }, created: true, warnings: [] } },
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    expect(ctx.transport.to('POST', `/tasks/${TID}/worktree`)).toHaveLength(0);
    buttonNamed(drawer.el, 'Create worktree')?.click();
    await vi.waitFor(() => expect(drawer.el.textContent).toContain(folder));
    expect(drawer.el.textContent).toContain(branch);
    expect(ctx.transport.to('POST', `/tasks/${TID}/worktree`)).toHaveLength(1);
    drawer.destroy();
  });
  it('renders hostile task text as text, scopes and conflicts with visible marks', () => {
    const ctx = makeContext({
      snapshot: boardWith('WAITING', { waiting_reason: 'blocked', waiting_note: `Need ${IMG}` }),
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    const el = drawer.el;
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('.dr-insp-summary')?.textContent).toBe(`Fix ${IMG} pricing now`);
    expect(drawer.title).toBe(`Fix ${IMG} pricing now`);
    expect(el.textContent).toContain(LONG);
    expect(el.textContent).toContain(`tests pass ${IMG}`);
    expect(el.textContent).toContain(`Need ${IMG}`);
    expect(el.querySelector('.dr-pill-write')?.textContent).toBe('src/⟨U+202E⟩**');
    expect(el.textContent).toContain('docs/⟨U+200B⟩**');
    expect(el.textContent).toContain('src/⟨U+202E⟩a.ts');
    expect(el.textContent).toContain('1 passed of 2 run');
    expect(el.textContent).toContain('4.2 s');
    expect(el.textContent).toContain('Advisory');
    expect(el.textContent).toContain('Merge conflict');
    drawer.destroy();
  });

  it('says when only Friday’s own checks ran, because the project has none set', () => {
    // The board of the other tests has a configured check: nothing is added there.
    const withProject = createTaskInspector(makeContext({ snapshot: boardWith('COMPLETED') }), {
      kind: 'inspector',
      id: TID,
    });
    expect(withProject.el.querySelector('[data-role="friday-only"]')).toBeNull();
    withProject.destroy();
    const board = boardWith('COMPLETED');
    board.verifications = { [TID]: makeVerification({ task_id: TID }) };
    const drawer = createTaskInspector(makeContext({ snapshot: board }), { kind: 'inspector', id: TID });
    const note = drawer.el.querySelector('[data-role="friday-only"]');
    expect(note?.textContent).toContain('Only built-in checks ran');
    expect(note?.textContent).toContain('It didn’t check that the project’s tests pass');
    drawer.destroy();
  });

  it('says what a failed check found in words, and shows what a check printed on request (2026-11-17)', async () => {
    const board = boardWith('FAILED');
    board.verifications = {
      [TID]: makeVerification({
        task_id: TID,
        status: 'FAILED',
        summary: '1 of 2 required checks failed',
        checks: [
          {
            name: 'unit tests',
            kind: 'test',
            status: 'FAILED',
            exit_code: 1,
            artifact_ref: 'artifact:out1',
            summary: 'exit 1',
            required: true,
            origin: 'configured',
            duration_ms: 900,
            details: null,
          },
          {
            name: 'friday.diff',
            kind: 'diff',
            status: 'FAILED',
            exit_code: null,
            artifact_ref: null,
            summary: '2 changed file(s); failed: diff.outside_team_scope',
            required: true,
            origin: 'friday',
            duration_ms: 30,
            details: {
              findings: [
                {
                  rule: 'diff.outside_team_scope',
                  severity: 'fail',
                  message: `Files were changed outside what this task may change ${IMG}`,
                  paths: ['docs/x.md'],
                },
              ],
            },
          },
        ],
      }),
    };
    const ctx = makeContext({
      snapshot: board,
      answers: {
        'GET /artifacts/out1': {
          artifact_ref: 'artifact:out1',
          kind: 'verification',
          text: '$ npm test\n1 failing',
          lines: 2,
          from_line: 1,
          truncated: false,
        },
      },
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    const rows = [...drawer.el.querySelectorAll<HTMLElement>('.dr-check')];
    expect(rows).toHaveLength(2);
    // Friday's check by what it checks, its finding as a sentence with the file, and no rule code read out.
    expect(rows[1]?.textContent).toContain('Only allowed files changed');
    expect(rows[1]?.textContent).toContain(`Files were changed outside what this task may change ${IMG}`);
    expect(rows[1]?.textContent).toContain('docs/x.md');
    expect(rows[1]?.textContent).not.toContain('diff.outside_team_scope');
    expect(rows[1]?.textContent).not.toContain('friday.diff');
    expect(buttonNamed(rows[1] as HTMLElement, 'Show output')).toBeUndefined();
    expect(drawer.el.querySelector('img')).toBeNull();
    // The project's own check keeps its name and summary, and its output is one click away.
    expect(rows[0]?.textContent).toContain('unit tests');
    expect(rows[0]?.textContent).toContain('exit 1');
    expect(ctx.transport.to('GET', '/artifacts/out1')).toHaveLength(0);
    buttonNamed(rows[0] as HTMLElement, 'Show output')?.click();
    await settle();
    expect(ctx.transport.to('GET', '/artifacts/out1')).toHaveLength(1);
    expect(rows[0]?.querySelector('pre')?.textContent).toBe('$ npm test\n1 failing');
    drawer.destroy();
  });

  it('jumps to dependencies and dependents', () => {
    const ctx = makeContext({ snapshot: boardWith('READY') });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    buttonNamed(drawer.el, 'Prepare the API')?.click();
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'inspector', id: DEP });
    buttonNamed(drawer.el, 'Document it')?.click();
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'inspector', id: NEXT });
    drawer.destroy();
  });

  it('opens the verify and recover dialogs', () => {
    const ctx = makeContext({ snapshot: boardWith('READY_FOR_VERIFICATION') });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    buttonNamed(drawer.el, 'Review changes')?.click();
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'verify', id: TID });
    ctx.board(boardWith('HARNESS_LOST'));
    buttonNamed(drawer.el, 'Recover')?.click();
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'recover', id: TID });
    drawer.destroy();
  });

  it('offers a quiet way out of a task that is not moving, which opens the recovery dialog (2026-11-17)', () => {
    const ctx = makeContext({ snapshot: boardWith('RUNNING') });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    // Not "Recover…": nothing went wrong that Friday knows of.
    expect(buttonNamed(drawer.el, 'Recover')).toBeUndefined();
    const quiet = buttonNamed(drawer.el, 'Reassign or restart') as HTMLButtonElement;
    expect(quiet.classList.contains('btn-ghost')).toBe(true);
    expect(quiet.title).toContain('The changes so far are kept');
    quiet.click();
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'recover', id: TID });
    drawer.destroy();
    // A task nobody holds has no such button.
    const ready = createTaskInspector(makeContext({ snapshot: boardWith('READY') }), { kind: 'inspector', id: TID });
    expect(buttonNamed(ready.el, 'Reassign or restart')).toBeUndefined();
    ready.destroy();
  });

  it('shows what was allowed for the task and still holds, and no heading when there is nothing (2026-11-17)', async () => {
    const heading = (root: HTMLElement) =>
      [...root.querySelectorAll<HTMLElement>('.dr-section')].find(
        (x) => x.querySelector('.section-title')?.textContent === 'Allowed for this task',
      );
    const none = createTaskInspector(makeContext({ snapshot: boardWith('RUNNING') }), { kind: 'inspector', id: TID });
    await settle();
    expect(heading(none.el)?.hidden).toBe(true);
    none.destroy();

    const ctx = makeContext({
      snapshot: boardWith('RUNNING'),
      answers: {
        [`GET /tasks/${TID}/approvals`]: {
          approvals: [
            {
              approval_id: 'apr_1',
              task_id: TID,
              status: 'granted',
              reuse: 'task',
              capability: 'package.install',
              target: 'npm install zod',
              expires_at: null,
            },
          ],
        },
        'POST /approvals/apr_1/revoke': { ok: true },
      },
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    await settle();
    const box = heading(drawer.el) as HTMLElement;
    expect(box.hidden).toBe(false);
    expect(box.textContent).toContain('Install packages');
    expect(box.textContent).toContain('npm install zod');
    buttonNamed(box, 'Revoke')?.click();
    await settle();
    expect(ctx.transport.to('POST', '/approvals/apr_1/revoke')).toHaveLength(1);
    drawer.destroy();
  });

  it('offers Recover for a pending recovery question', () => {
    const board = boardWith('RUNNING');
    board.escalations = [makeEscalation({ task_id: TID, kind: 'recovery_needed' })];
    const ctx = makeContext({ snapshot: board });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    expect(buttonNamed(drawer.el, 'Recover')).toBeDefined();
    drawer.destroy();
  });

  it('continues a waiting task and says what happened', async () => {
    const ctx = makeContext({
      snapshot: boardWith('WAITING', { waiting_reason: 'blocked' }),
      answers: { [`POST /tasks/${TID}/continue`]: { continued: false, reason: `in an editor ${IMG}`, task: {} } },
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    buttonNamed(drawer.el, 'Continue')?.click();
    await settle();
    expect(ctx.transport.to('POST', `/tasks/${TID}/continue`)).toHaveLength(1);
    expect(ctx.toasts.at(-1)?.text).toBe(`The task wasn’t continued. In an editor ${IMG}.`);
    expect(ctx.refreshes).toBe(1);
    drawer.destroy();
  });

  it('sends a failed task back for rework', async () => {
    const ctx = makeContext({ snapshot: boardWith('FAILED') });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    buttonNamed(drawer.el, 'Request changes')?.click();
    await settle();
    expect(ctx.transport.to('POST', `/tasks/${TID}/rework`)).toHaveLength(1);
    drawer.destroy();
  });

  it('cancels only after the user confirms', async () => {
    const ctx = makeContext({ snapshot: boardWith('READY') });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    ctx.confirmAnswer = false;
    buttonNamed(drawer.el, 'Cancel task')?.click();
    await settle();
    // A task waits for this one: what becomes of it is asked first, then the cancellation itself.
    expect(ctx.confirms.map((c) => c.title)).toEqual(['Cancel 1 dependent task too?', 'Cancel this task?']);
    expect(ctx.confirms.every((c) => c.danger === true)).toBe(true);
    expect(ctx.transport.to('POST', `/tasks/${TID}/cancel`)).toHaveLength(0);
    ctx.confirmAnswer = true;
    buttonNamed(drawer.el, 'Cancel task')?.click();
    await settle();
    expect(ctx.transport.to('POST', `/tasks/${TID}/cancel`).map((c) => c.body)).toEqual([
      { reason: 'canceled in the inspector', dependents: 'cancel' },
    ]);
    drawer.destroy();
  });

  it('follows the board and stops following when destroyed', () => {
    const ctx = makeContext({ snapshot: boardWith('READY') });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    const next = boardWith('RUNNING', { summary: 'Renamed' });
    ctx.board(next);
    expect(drawer.el.querySelector('.dr-insp-summary')?.textContent).toBe('Renamed');
    drawer.destroy();
    ctx.board(boardWith('READY', { summary: 'After destroy' }));
    expect(drawer.el.querySelector('.dr-insp-summary')?.textContent).toBe('Renamed');
    expect(drawer.el.isConnected).toBe(false);
  });

  it('keeps the keyboard focus when a snapshot brings the same task again', () => {
    const ctx = makeContext({ snapshot: boardWith('READY') });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    document.body.append(drawer.el);
    const cancel = buttonNamed(drawer.el, 'Cancel task') as HTMLButtonElement;
    cancel.focus();
    ctx.board(boardWith('READY'));
    expect(cancel.isConnected).toBe(true);
    expect(document.activeElement).toBe(cancel);
    ctx.board(boardWith('RUNNING'));
    expect(cancel.isConnected).toBe(false);
    drawer.destroy();
  });

  it('reads a task that is not on the board', async () => {
    const ctx = makeContext({
      answers: {
        [`GET /tasks/${TID}`]: {
          task: makeTask({ summary: `Old ${IMG}`, status: 'COMPLETED' }),
          runs: [makeRun()],
          verification: null,
          open_dependencies: [],
        },
      },
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    expect(drawer.title).toBe('Task task_00000000');
    await settle();
    expect(drawer.el.querySelector('.dr-insp-summary')?.textContent).toBe(`Old ${IMG}`);
    expect(drawer.el.querySelector('img')).toBeNull();
    drawer.destroy();
  });
});

describe('the task inspector: History', () => {
  function pages(call: RecordedCall) {
    const q = new URLSearchParams(call.path.split('?')[1]);
    const before = q.get('before');
    const top = before ? Number(before) - 1 : 1000;
    const count = before ? 20 : 100;
    return {
      events: Array.from({ length: count }, (_, i) =>
        makeEvent(top - i, 'task.waiting', { reason: `${IMG} ${BIDI}line ${top - i}` }),
      ),
    };
  }

  it('pages newest first and loads older events before the oldest shown', async () => {
    const ctx = makeContext({ snapshot: boardWith('READY'), answers: { [`GET /tasks/${TID}/events`]: pages } });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID, tab: 'history' });
    await settle();
    const calls = ctx.transport.to('GET', `/tasks/${TID}/events`);
    expect(calls).toHaveLength(1);
    const first = new URLSearchParams(calls[0]?.path.split('?')[1]);
    expect(first.get('order')).toBe('desc');
    expect(first.get('limit')).toBe('100');
    expect(first.has('before')).toBe(false);
    const lines = () => [...drawer.el.querySelectorAll('.dr-event-text')].map((e) => e.textContent ?? '');
    expect(lines()).toHaveLength(100);
    expect(lines()[0]).toContain('line 1000');
    expect(lines()[0]).toContain(IMG);
    expect(lines()[0]).not.toContain(BIDI);
    expect(drawer.el.querySelector('img')).toBeNull();
    buttonNamed(drawer.el, 'Load older')?.click();
    await settle();
    const second = new URLSearchParams(ctx.transport.to('GET', `/tasks/${TID}/events`)[1]?.path.split('?')[1]);
    expect(second.get('before')).toBe('901');
    expect(second.get('limit')).toBe('100');
    expect(lines()).toHaveLength(120);
    expect(lines().at(-1)).toContain('line 881');
    expect(buttonNamed(drawer.el, 'Load older')).toBeUndefined();
    expect(drawer.el.textContent).toContain('The beginning of this task.');
    drawer.destroy();
  });

  it('shows a read error with its message', async () => {
    const ctx = makeContext({
      snapshot: boardWith('READY'),
      answers: {
        [`GET /tasks/${TID}/events`]: () => {
          throw new Error('no such task');
        },
      },
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID, tab: 'history' });
    await settle();
    expect(drawer.el.querySelector('.dr-error')?.textContent).toBe('Couldn’t load the history. No such task.');
    drawer.destroy();
  });
});

const PACKET: ContextPacket = {
  context_id: 'ctx_1',
  project_id: PID,
  recipient: { kind: 'agent', id: 'agent_1' },
  task_id: TID,
  purpose: 'task',
  created_at: T0,
  state_version: 1,
  budget: { tokens: 5000, latency_ms: 0, chars: 20_000 },
  sections: [
    {
      kind: 'task.files',
      content: '',
      authority: 'graph',
      sources: [
        {
          source_id: `src/${IMG}${BIDI}.ts`,
          source_type: 'file',
          authority: 'git',
          recency: T0,
          relevance: 1,
          relationship_distance: 0,
          verification_status: 'verified',
          selection_reason: 'in the write scope',
          estimated_tokens: 120,
        },
        // The repository's shape and a name looked up: no file, so no code graph to open.
        {
          source_id: 'graph:14c3226ad9f20bd67e96e345aa408ceb3c29343e+5ed69f8997a8',
          source_type: 'graph',
          authority: 'git',
          recency: T0,
          relevance: 0.5,
          relationship_distance: 1,
          verification_status: 'verified',
          selection_reason: 'the shape of the repository',
          estimated_tokens: 40,
        },
        {
          source_id: 'src/money.ts#Money',
          source_type: 'graph',
          authority: 'git',
          recency: T0,
          relevance: 0.5,
          relationship_distance: 1,
          verification_status: 'verified',
          selection_reason: 'a declaration the task uses',
          estimated_tokens: 40,
        },
      ],
    },
  ],
  staleness: { is_stale: false },
  source_version: 'abcdef1234567890',
};

const EXPLANATION: ContextExplanation = {
  context_id: 'ctx_1',
  cache_key: 'k',
  source_version: 'abcdef1234567890',
  policy_version: null,
  source_basis: 'content',
  asked: { overflow: null, request: null },
  budget: { chars: 20_000, used_chars: 5728, max_sources: 40, sources: 12, asked_chars: null, asked_sources: null },
  included: [
    {
      section: 'task.files',
      source_id: `src/${IMG}${BIDI}.ts`,
      priority: 1,
      relevance: 1,
      protected: false,
      reason: `matches ${IMG}`,
      rule: 'task files',
      tokens: 120,
    },
    {
      section: 'task.contract',
      source_id: TID,
      priority: 0,
      relevance: 1,
      protected: true,
      reason: 'the task',
      rule: 'protected: task contract',
      tokens: 40,
    },
  ],
  cut_by_budget: [{ section: 'history', source_id: 'evt_1', priority: 5, reason: 'over budget', tokens: 900 }],
  withheld_by_permission: 2,
  unsupported_edges: [],
  memory_conflicts: [],
  escalate: false,
  notes: [`note ${IMG}`],
  timings_ms: {},
};

describe('the task inspector: What the agent was given', () => {
  it('explains the delivered packet and links each file to the code graph', async () => {
    const ctx = makeContext({
      snapshot: boardWith('RUNNING'),
      answers: {
        [`GET /tasks/${TID}/delivered-context`]: { context_id: 'ctx_1', agent_id: 'agent_1', agent_key: 'claude-1' },
        'GET /context/ctx_1/explain': { packet: PACKET, explanation: EXPLANATION },
      },
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    drawer.el.querySelector<HTMLButtonElement>('[role="tab"][data-tab="context"]')?.click();
    await settle();
    const el = drawer.el;
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toContain('Delivered to Claude Code');
    expect(el.textContent).toContain('5,728 of 20,000 characters');
    expect(el.textContent).toContain('Current (source abcdef123456)');
    expect(el.querySelector('.dr-ctx-path')?.textContent).toBe(`src/${IMG}⟨U+202E⟩.ts`);
    expect(el.textContent).toContain(`matches ${IMG}`);
    expect(el.textContent).toContain('task files');
    expect(el.textContent).toContain('1 source left out by the context budget');
    expect(el.textContent).toContain('2 sources withheld. The agent isn’t allowed to read them.');
    expect(el.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('29');
    // One button per file: the shape of the repository has none, a declaration opens its file.
    const graphButtons = [...el.querySelectorAll('button')].filter((b) => b.textContent?.includes('Open code graph'));
    expect(graphButtons).toHaveLength(2);
    graphButtons[1]?.click();
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'graph', path: 'src/money.ts' });
    buttonNamed(el, 'Open code graph')?.click();
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'graph', path: `src/${IMG}${BIDI}.ts` });
    drawer.destroy();
  });

  // "How does it decide that this needs to be done by Claude?" (the trial, 2026-11-18).
  it('says why the task went to its agent and runs on its model', () => {
    expect(
      whyLine({
        agent_key: 'claude-1',
        agent: 'the best fit of the free agents',
        model: 'claude-opus-5-5',
        model_reason: 'you chose it for every task (Settings → Models)',
      }),
    ).toBe(
      'Why claude-1: the best fit of the free agents. Why Claude Opus 5.5: you chose it for every task (Settings → Models).',
    );
    expect(whyLine({ agent_key: 'codex-1', agent: 'you gave it this task', model: null, model_reason: null })).toBe(
      'Why codex-1: you gave it this task.',
    );
    // With the board, the agent by the name every screen gives it; one it does not know keeps its key.
    const board = makeSnapshot({
      agents: [makeAgent({ agent_key: 'codex-1', harness_id: 'h_x1' })],
      harnesses: [makeHarness({ harness_id: 'h_x1', vendor: 'codex', name: 'Codex' })],
    });
    const why = { agent_key: 'codex-1', agent: 'you gave it this task', model: null, model_reason: null };
    expect(whyLine(why, board)).toBe('Why Codex: you gave it this task.');
    expect(whyLine({ ...why, agent_key: 'codex-7' }, board)).toBe('Why Codex 7: you gave it this task.');
    expect(whyLine({ agent_key: null, agent: null, model: null, model_reason: null })).toBeNull();
    expect(whyLine(undefined)).toBeNull();
  });

  it('compiles a fresh preview labelled as compiled for a human', async () => {
    const ctx = makeContext({
      snapshot: boardWith('RUNNING'),
      answers: {
        [`GET /tasks/${TID}/delivered-context`]: { context_id: null, agent_id: null, agent_key: null },
        'POST /context/compile': {
          ...PACKET,
          context_id: 'ctx_2',
          staleness: { is_stale: true, reason: `code ${IMG}` },
        },
        'GET /context/ctx_2/explain': { packet: PACKET, explanation: EXPLANATION },
      },
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID, tab: 'context' });
    await settle();
    expect(drawer.el.textContent).toContain('No agent has received context for this task yet.');
    buttonNamed(drawer.el, 'Compile preview')?.click();
    await settle();
    expect(ctx.transport.to('POST', '/context/compile')[0]?.body).toEqual({ task_id: TID, purpose: 'explain' });
    const preview = drawer.el.querySelector('.dr-ctx-preview');
    expect(preview?.textContent).toContain('Preview');
    expect(preview?.textContent).toContain('This isn’t what the agent received');
    expect(preview?.textContent).toContain(`Stale · code ${IMG}`);
    expect(drawer.el.querySelector('img')).toBeNull();
    drawer.destroy();
  });
});

describe('the task inspector: Changes', () => {
  const diff: TaskDiff = {
    task_id: TID,
    source: 'worktree',
    root: 'C:/wt/abc',
    base: 'a'.repeat(40),
    truncated: false,
    notes: [`note ${IMG}`],
    files: [
      {
        path: `src/${IMG}${ZW}.ts`,
        change: 'modified',
        orig_path: null,
        committed: false,
        uncommitted: true,
        binary: false,
        too_large: false,
        link: false,
        protected: false,
        before: null,
        after: null,
        added: 4,
        removed: 1,
      } satisfies TaskDiffFile,
      {
        path: '.env',
        change: 'modified',
        orig_path: null,
        committed: true,
        uncommitted: false,
        binary: false,
        too_large: false,
        link: false,
        protected: true,
        before: null,
        after: null,
        added: null,
        removed: null,
      } satisfies TaskDiffFile,
    ],
  };

  it('shows the branch, the task folder, base and head, and the changed files', async () => {
    const ctx = makeContext({ snapshot: boardWith('RUNNING'), answers: { [`GET /tasks/${TID}/diff`]: diff } });
    const open = vi.fn();
    (ctx.platform as { openInEditor: (p: string, l?: number) => void }).openInEditor = open;
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID, tab: 'changes' });
    await settle();
    const el = drawer.el;
    expect(ctx.transport.to('GET', `/tasks/${TID}/diff`)[0]?.path).toContain('stat=1');
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toContain('friday/task-⟨U+202E⟩x');
    expect(el.textContent).toContain('C:/wt/abc');
    expect(el.textContent).toContain('aaaaaaa');
    expect(el.textContent).toContain('fffffff (checked)');
    expect(el.textContent).toContain('Uncommitted changes');
    expect(el.textContent).toContain('2 changed files');
    expect(el.textContent).toContain(`src/${IMG}⟨U+200B⟩.ts`);
    expect(el.textContent).toContain('+4');
    expect(el.textContent).toContain('Protected');
    el.querySelector<HTMLButtonElement>('.dr-git-file .dr-item')?.click();
    expect(ctx.store.select('ui').drawer).toEqual({ kind: 'diff', id: TID, path: `src/${IMG}${ZW}.ts` });
    el.querySelector<HTMLButtonElement>('.dr-git-file .btn-icon')?.click();
    expect(open).toHaveBeenCalledWith(`C:/wt/abc/src/${IMG}${ZW}.ts`);
    expect(el.querySelectorAll('.dr-git-file .btn-icon')).toHaveLength(1);
    el.querySelector<HTMLButtonElement>('[aria-label="Open the worktree in VS Code"]')?.click();
    expect(open).toHaveBeenLastCalledWith('C:/wt/abc');
    drawer.destroy();
  });

  it('moves between tabs with the arrow keys', async () => {
    const ctx = makeContext({
      snapshot: boardWith('RUNNING'),
      answers: { [`GET /tasks/${TID}/delivered-context`]: { context_id: null, agent_id: null, agent_key: null } },
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    document.body.append(drawer.el);
    const overview = drawer.el.querySelector<HTMLButtonElement>('[role="tab"][data-tab="overview"]');
    expect(overview?.getAttribute('aria-selected')).toBe('true');
    overview?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    // Changes comes right after Overview; what the agent was given is last.
    const changes = drawer.el.querySelector<HTMLButtonElement>('[role="tab"][data-tab="changes"]');
    expect(changes?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(changes);
    await settle();
    expect(ctx.transport.to('GET', `/tasks/${TID}/diff`)).toHaveLength(1);
    changes?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    const context = drawer.el.querySelector<HTMLButtonElement>('[role="tab"][data-tab="context"]');
    expect(context?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(context);
    await settle();
    expect(ctx.transport.to('GET', `/tasks/${TID}/delivered-context`)).toHaveLength(1);
    const panels = [...drawer.el.querySelectorAll<HTMLElement>('[role="tabpanel"]')];
    expect(panels.filter((p) => !p.hidden)).toHaveLength(1);
    expect(panels.find((p) => !p.hidden)?.getAttribute('aria-labelledby')).toBe(context?.id);
    drawer.destroy();
  });
});

describe('the task inspector: the frozen pair and the conversation (2026-12-05)', () => {
  const RUN = makeRun().run_id;
  const decision = (over: Record<string, unknown> = {}) => ({
    run_id: RUN,
    model: 'openai/gpt-6.1-sol',
    selected_harness: 'codex',
    effort: 'medium',
    quota_fallback: { kind: 'route', model: 'claude-sonnet-5-5', connection: 'claude-code', effort: 'high' },
    ...over,
  });
  const pairBox = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-role="routing-pair"]');
  const pairFacts = (el: HTMLElement) => {
    const box = pairBox(el);
    const terms = [...(box?.querySelectorAll('dt') ?? [])].map((x) => x.textContent);
    const values = [...(box?.querySelectorAll('dd') ?? [])].map((x) => x.textContent);
    return terms.map((t, i) => [t, values[i]]);
  };

  it('reads the pair of the current attempt, else of the newest decision, else what routing would freeze now', () => {
    const older = decision({ run_id: 'run_older', quota_fallback: { kind: 'wait' } });
    expect(routingPair({ decisions: [decision(), older] }, 'run_older')).toMatchObject({
      fallback: 'Wait for primary',
      preview: false,
    });
    expect(routingPair({ decisions: [decision(), older] }, 'run_unknown')).toMatchObject({
      primary: 'GPT-6.1 Sol · Codex · medium effort',
      fallback: 'Claude Sonnet 5.5 · Claude Code · high effort',
      reason: '',
      charged: false,
      preview: false,
    });
    expect(routingPair({ decisions: [], dry_run: decision({ run_id: null }) }, null)).toMatchObject({ preview: true });
    expect(
      routingPair(
        { decisions: [decision({ quota_fallback: { kind: 'none', reason: 'Only Codex can run it now.' } })] },
        RUN,
      ),
    ).toMatchObject({ fallback: 'No fallback available', reason: 'Only Codex can run it now.' });
    expect(
      routingPair(
        {
          decisions: [
            decision({
              quota_fallback: {
                kind: 'route',
                model: 'claude-opus-5-5',
                connection: 'claude-code',
                effort: null,
                metered: true,
              },
            }),
          ],
        },
        RUN,
      ),
    ).toMatchObject({ fallback: 'Claude Opus 5.5 · Claude Code', charged: true });
  });

  it('shows nothing where no decision carries a pair: an older Friday, a blocked decision, no answer', () => {
    expect(routingPair({ decisions: [decision({ quota_fallback: null })] }, RUN)).toBeNull();
    expect(routingPair({ decisions: [decision({ quota_fallback: undefined })], dry_run: decision() }, RUN)).toBeNull();
    expect(routingPair({ decisions: [decision({ quota_fallback: { kind: 'later' } })] }, RUN)).toBeNull();
    expect(routingPair({}, RUN)).toBeNull();
    expect(routingPair(null, RUN)).toBeNull();
  });

  it('shows the frozen pair of the task in the Overview, read once per attempt', async () => {
    const ctx = makeContext({
      snapshot: boardWith('RUNNING'),
      answers: {
        [`GET /routing/explain/${TID}`]: {
          decisions: [decision()],
          dry_run: decision({ quota_fallback: { kind: 'wait' } }),
        },
      },
    });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    expect(pairBox(drawer.el)?.hidden).toBe(true);
    await settle();
    const box = pairBox(drawer.el);
    expect(box?.hidden).toBe(false);
    expect(box?.querySelector('.section-title')?.textContent).toBe('Models and agents');
    expect(pairFacts(drawer.el)).toEqual([
      ['Primary model', 'GPT-6.1 Sol · Codex · medium effort'],
      ['Fallback model', 'Claude Sonnet 5.5 · Claude Code · high effort'],
    ]);
    expect(box?.textContent).toContain('Fixed when this attempt started');
    // The board coming again with the same attempt asks nothing again.
    ctx.board(boardWith('READY_FOR_VERIFICATION'));
    await settle();
    expect(ctx.transport.to('GET', `/routing/explain/${TID}`)).toHaveLength(1);
    expect(pairBox(drawer.el)?.hidden).toBe(false);
    expect(pairFacts(drawer.el)).toHaveLength(2);
    drawer.destroy();
  });

  it('says No fallback available with its reason, as text, and marks a charged fallback', async () => {
    const none = makeContext({
      snapshot: boardWith('RUNNING'),
      answers: {
        [`GET /routing/explain/${TID}`]: {
          decisions: [decision({ quota_fallback: { kind: 'none', reason: `Only Codex can run it now ${IMG}` } })],
        },
      },
    });
    const drawer = createTaskInspector(none, { kind: 'inspector', id: TID });
    await settle();
    expect(pairFacts(drawer.el)[1]).toEqual([
      'Fallback model',
      `No fallback available · Only Codex can run it now ${IMG}`,
    ]);
    expect(drawer.el.querySelector('img')).toBeNull();
    drawer.destroy();
    const charged = makeContext({
      snapshot: boardWith('RUNNING'),
      answers: {
        [`GET /routing/explain/${TID}`]: {
          decisions: [
            decision({
              quota_fallback: {
                kind: 'route',
                model: 'claude-opus-5-5',
                connection: 'claude-code',
                effort: 'low',
                metered: true,
              },
            }),
          ],
        },
      },
    });
    const paid = createTaskInspector(charged, { kind: 'inspector', id: TID });
    await settle();
    expect(pairBox(paid.el)?.querySelector('.badge')?.textContent).toBe('Charged per use');
    paid.destroy();
  });

  it('keeps the heading away when the decision names no pair, or routing does not answer', async () => {
    for (const answer of [
      { decisions: [decision({ quota_fallback: null })] },
      {},
      () => Promise.reject(new Error('down')),
    ]) {
      const ctx = makeContext({ snapshot: boardWith('RUNNING'), answers: { [`GET /routing/explain/${TID}`]: answer } });
      const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
      await settle();
      expect(pairBox(drawer.el)?.hidden).toBe(true);
      expect(drawer.el.textContent).not.toContain('Fallback model');
      expect(ctx.toasts).toEqual([]);
      drawer.destroy();
    }
  });

  it('says a task held for its tool’s quota in the daemon’s words, not as one that never started', () => {
    const held = createTaskInspector(
      makeContext({
        snapshot: boardWith('READY', {
          waits_for: 'quota_wait',
          delegation_note: 'Waiting for Claude Code: back at 3:00 pm',
        }),
      }),
      { kind: 'inspector', id: TID },
    );
    const banner = held.el.querySelector<HTMLElement>('.dr-banner[data-waits="quota_wait"]');
    expect(banner?.textContent).toBe('Waiting for Claude Code: back at 3:00 pm');
    held.destroy();
    // The task is held as it stopped, so it is WAITING, not READY, while it waits for its tool.
    const stopped = createTaskInspector(
      makeContext({
        snapshot: boardWith('WAITING', {
          waiting_reason: 'agent_error',
          waits_for: 'quota_wait',
          delegation_note: 'Waiting for Claude Code: back at 3:00 pm',
        }),
      }),
      { kind: 'inspector', id: TID },
    );
    expect(stopped.el.querySelector<HTMLElement>('.dr-banner[data-waits="quota_wait"]')?.textContent).toBe(
      'Waiting for Claude Code: back at 3:00 pm',
    );
    stopped.destroy();
    // On its way to the worker that continues it: said as it is, since the task did start.
    const moving = createTaskInspector(
      makeContext({
        snapshot: boardWith('WAITING', {
          waiting_reason: 'agent_error',
          waits_for: 'worker_starting',
          delegation_note: 'Claude Code reached its quota. Codex is taking it over',
        }),
      }),
      { kind: 'inspector', id: TID },
    );
    expect(moving.el.querySelector<HTMLElement>('.dr-banner[data-waits="worker_starting"]')?.textContent).toBe(
      'Claude Code reached its quota. Codex is taking it over',
    );
    moving.destroy();
    // A task that never started keeps "Not started yet", a daemon without the code included.
    const never = (extra: Parameters<typeof boardWith>[1], runs: UiSnapshot['runs'] = {}) => {
      const drawer = createTaskInspector(makeContext({ snapshot: { ...boardWith('READY', extra), runs } }), {
        kind: 'inspector',
        id: TID,
      });
      const text = drawer.el.querySelector('.dr-banner')?.textContent;
      drawer.destroy();
      return text;
    };
    expect(never({ waits_for: 'worker_starting', delegation_note: 'Friday is starting Codex for it' })).toBe(
      'Not started yet. Friday is starting Codex for it.',
    );
    expect(never({ delegation_note: 'next for claude-1' })).toBe('Not started yet. Next for Claude Code.');
    // An attempt nobody took up is not a start.
    expect(
      never(
        { waits_for: 'worker_starting', delegation_note: 'Friday is starting Codex for it' },
        { [TID]: makeRun({ status: 'DECLINED', outcome: 'declined', accepted_at: null }) },
      ),
    ).toBe('Not started yet. Friday is starting Codex for it.');
  });

  it('never says "Not started yet" of a task that ran and is free again for the worker that continues it', () => {
    // Kept READY while the fallback's worker is busy or starting: its first attempt did work.
    const ran = { [TID]: makeRun({ status: 'ENDED', outcome: 'failed', ended_at: '2026-10-17T10:04:00.000Z' }) };
    const moving = createTaskInspector(
      makeContext({
        snapshot: {
          ...boardWith('READY', {
            waits_for: 'worker_starting',
            delegation_note: 'Claude Code reached its quota. Codex is taking it over',
          }),
          runs: ran,
        },
      }),
      { kind: 'inspector', id: TID },
    );
    const banner = moving.el.querySelector<HTMLElement>('.dr-banner[data-waits="worker_starting"]');
    expect(banner?.textContent).toBe('Claude Code reached its quota. Codex is taking it over');
    expect(moving.el.textContent).not.toContain('Not started yet');
    moving.destroy();
    // No attempt on the board any more, and its tool calls on record: it started all the same.
    const counted = createTaskInspector(
      makeContext({
        snapshot: {
          ...boardWith('READY', { waits_for: 'agent_busy', delegation_note: 'next for codex-1', tool_calls: 7 }),
          runs: {},
        },
      }),
      { kind: 'inspector', id: TID },
    );
    expect(counted.el.querySelector('.dr-banner')?.textContent).toBe('Next for Codex');
    counted.destroy();
  });

  it('links to the conversation of the task’s goal, and offers none for a task without a goal', async () => {
    const GOAL = 'goal_0000000000000000000000gg01';
    const ctx = makeContext({
      snapshot: boardWith('RUNNING', { goal_id: GOAL }),
      answers: { [`POST /goals/${GOAL}/conversation`]: { conversation_id: 'conv_1' } },
    });
    // The inspector is open, as it is whenever its link is pressed.
    ctx.store.patch('ui', { drawer: { kind: 'inspector', id: TID } });
    const drawer = createTaskInspector(ctx, { kind: 'inspector', id: TID });
    const link = buttonNamed(drawer.el, 'Open chat');
    expect(link?.dataset.action).toBe('open-conversation');
    link?.click();
    await settle();
    expect(ctx.transport.to('POST', `/goals/${GOAL}/conversation`)).toHaveLength(1);
    expect(ctx.store.select('ui')).toMatchObject({ activeView: 'chat', conversation: { id: 'conv_1' } });
    // It closes with the link: it would cover the right of the conversation it just opened.
    expect(ctx.store.select('ui').drawer).toBeNull();
    drawer.destroy();
    const loose = createTaskInspector(makeContext({ snapshot: boardWith('RUNNING') }), { kind: 'inspector', id: TID });
    expect(buttonNamed(loose.el, 'Open chat')).toBeUndefined();
    loose.destroy();
  });
});
