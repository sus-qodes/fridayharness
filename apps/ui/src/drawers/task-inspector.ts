/**
 * The task inspector drawer (plan §7.4, handoff Part 05 §2, review M9k): Overview (the contract,
 * verification, scopes, dependencies, integration, actions), Changes (the attempt's branch,
 * worktree and changed files), History (the task's events, newest first) and, last, What the agent
 * was given (the packet the agent received and why: it explains Friday, not the task). It reads the
 * board snapshot and follows it; the three tabs after Overview load when first shown.
 */

import type {
  ContextExplanation,
  ContextPacket,
  DomainEvent,
  IntegrationView,
  RunView,
  SnapshotTask,
  TaskDiff,
  TaskView,
  VerificationView,
} from '@friday/protocol';
import { openGoalConversation } from '../chat/index.js';
import { agentName, withAgentNames } from '../model/agent-names.js';
import { hostLabel, modelName } from '../model/models.js';
import {
  CHECK_WORDS,
  hasStarted,
  MERGE_WORDS,
  PRIORITY,
  RISK,
  TASK_KIND,
  WAITING_REASON,
  waitNoteText,
  wordsFor,
} from '../model/status.js';
import { scopeWords, visible } from '../model/text.js';
import { taskDuration } from '../nodes/task-node.js';
import { checkName, checkOutput, findingsList, ranOutOfTime, summaryIsCodes } from '../panels/check-details.js';
import { cancelTask } from '../shell/cancel-task.js';
import { type AppContext, type Component, type DrawerRequest, openDrawer, openModal } from '../shell/context.js';
import { append, button, type Child, h, replace } from '../ui/dom.js';
import { cleanText, duration, humanize, plural, shortId, timeAgo, truncate, upperFirst } from '../ui/format.js';
import { icon } from '../ui/svg.js';
import {
  agentEl,
  badge,
  empty,
  errorNote,
  facts,
  joinPath,
  loading,
  meter,
  mono,
  section,
  sentence,
  shortSha,
  statusPill,
  type Tone,
  tabPanel,
  tabs,
} from './common.js';
import { describeEvent, HISTORY_PAGE, mayHaveOlder, mergeEvents, olderBefore } from './events.js';
import { taskGrants } from './task-grants.js';

export type InspectorTab = 'overview' | 'changes' | 'history' | 'context';
export type InspectorAction = 'verify' | 'continue' | 'rework' | 'recover' | 'unstick' | 'cancel';

/** The tabs in their order on the screen. */
export const INSPECTOR_TABS: readonly InspectorTab[] = ['overview', 'changes', 'history', 'context'];

/** The tab a request asks for; "git", the Changes tab's older name, still opens it. */
export function inspectorTabOf(requested: string | undefined): InspectorTab {
  if (requested === 'git') return 'changes';
  return INSPECTOR_TABS.includes(requested as InspectorTab) ? (requested as InspectorTab) : 'overview';
}

const TERMINAL = new Set(['COMPLETED', 'CANCELLED', 'ABANDONED']);

/** The actions the Overview offers for a task in its state (plan §7.3 hover actions). */
export function inspectorActions(
  task: Pick<TaskView, 'status' | 'waiting_reason'>,
  opts: { recoveryQuestion?: boolean } = {},
): InspectorAction[] {
  const out: InspectorAction[] = [];
  if (task.status === 'READY_FOR_VERIFICATION') out.push('verify');
  if (task.status === 'WAITING') out.push('continue');
  if (task.status === 'FAILED') out.push('rework');
  if (task.status === 'HARNESS_LOST' || task.waiting_reason === 'agent_error' || opts.recoveryQuestion)
    out.push('recover');
  // A task an agent holds and does nothing with (connected, and idle) had Cancel alone
  // (2026-11-17). The same dialog gives it to another agent or starts it again, with the work kept;
  // it is offered quietly, since a task that is running well needs none of it.
  else if (task.status === 'RUNNING' || task.status === 'ASSIGNED') out.push('unstick');
  if (!TERMINAL.has(task.status)) out.push('cancel');
  return out;
}

type InspectedTask = TaskView &
  Partial<Pick<SnapshotTask, 'agent_key' | 'waiting_note' | 'delegation_note' | 'waits_for' | 'why' | 'tool_calls'>>;

/**
 * Why the task went to its agent and runs on its model (2026-11-18): "Why Claude Code: the best fit
 * of the free agents. Why Claude Opus 5.5: you chose it for every task (Settings → Models)." The
 * agent by the name every screen gives it; by its key when the board does not know it. Null when
 * Friday has nothing on record.
 */
export function whyLine(why: SnapshotTask['why'], board?: Parameters<typeof agentName>[0]): string | null {
  if (!why) return null;
  const parts: string[] = [];
  if (why.agent && why.agent_key) {
    parts.push(`Why ${agentName(board, why.agent_key) ?? cleanText(why.agent_key)}: ${why.agent}.`);
  }
  if (why.model && why.model_reason) parts.push(`Why ${modelName(why.model)}: ${why.model_reason}.`);
  return parts.length ? parts.join(' ') : null;
}

/**
 * What continues a task when its worker reaches its quota, as frozen on its routing decision
 * (2026-12-05, docs/ONBOARDING.md "When a worker reaches its quota"). Absent from a decision made
 * before the pair was recorded.
 */
export type QuotaFallback =
  | { kind: 'route'; model: string; connection: string; effort?: string | null; metered?: boolean }
  | { kind: 'wait' }
  | { kind: 'none'; reason?: string | null };

/** The part of a routing decision the inspector reads (`GET routing/explain/:tid`). */
interface RoutedDecision {
  run_id?: string | null;
  model?: string | null;
  selected_harness?: string | null;
  effort?: string | null;
  /** A `QuotaFallback`; read as unknown, since a decision of an older Friday carries none. */
  quota_fallback?: unknown;
}

interface RoutingExplain {
  dry_run?: RoutedDecision | null;
  decisions?: RoutedDecision[] | null;
}

/** The frozen pair of a task, in words; null when its decision names none. */
export interface RoutingPair {
  primary: string | null;
  fallback: string;
  /** Why there is no fallback, in the resolver's words; empty otherwise. */
  reason: string;
  /** Work on the fallback is charged per use (a route its person named). */
  charged: boolean;
  /** True while no attempt has been routed: the pair is what would be frozen now. */
  preview: boolean;
}

function routeWords(
  model: string | null | undefined,
  connection: string | null | undefined,
  effort: unknown,
): string | null {
  if (!model && !connection) return null;
  const parts = [model ? modelName(model) : null, connection ? hostLabel(connection) : null];
  parts.push(typeof effort === 'string' && effort ? `${effort} effort` : null);
  return parts.filter((x): x is string => !!x).join(' · ');
}

function isFallback(value: unknown): value is QuotaFallback {
  const kind = (value as { kind?: unknown } | null | undefined)?.kind;
  return kind === 'route' || kind === 'wait' || kind === 'none';
}

/**
 * The pair the inspector shows: the one frozen on the decision of the task's current attempt (else
 * of its newest decision), else the one routing would freeze now. Null when none carries a pair,
 * which is every answer of a Friday that does not record it yet.
 */
export function routingPair(explain: RoutingExplain | null | undefined, runId: string | null): RoutingPair | null {
  const decisions = Array.isArray(explain?.decisions) ? explain.decisions : [];
  const frozen = (runId ? decisions.find((d) => d?.run_id === runId) : undefined) ?? decisions[0] ?? null;
  const preview = !frozen;
  const decision = frozen ?? explain?.dry_run ?? null;
  const fallback = decision?.quota_fallback;
  if (!decision || !isFallback(fallback)) return null;
  const primary = routeWords(decision.model, decision.selected_harness, decision.effort);
  if (fallback.kind === 'wait') {
    return { primary, fallback: 'Wait for primary', reason: '', charged: false, preview };
  }
  if (fallback.kind === 'none') {
    const reason = typeof fallback.reason === 'string' ? fallback.reason : '';
    return { primary, fallback: 'No fallback available', reason, charged: false, preview };
  }
  return {
    primary,
    fallback: routeWords(fallback.model, fallback.connection, fallback.effort) ?? 'No fallback available',
    reason: '',
    charged: fallback.metered === true,
    preview,
  };
}

interface View {
  task: InspectedTask;
  run: RunView | null;
  verification: VerificationView | null;
  integration: IntegrationView | null;
  recoveryQuestion: boolean;
  fromBoard: boolean;
}

const TONE_OF_CHECK: Record<string, Tone> = {
  PASSED: 'good',
  FAILED: 'danger',
  BLOCKED: 'warn',
  RUNNING: 'info',
  QUEUED: 'muted',
  NOT_REQUESTED: 'muted',
  CANCELLED: 'muted',
};

/** Checks that ran (or run now): what "passed of run" counts. */
const NOT_RUN = new Set(['NOT_REQUESTED', 'QUEUED', 'CANCELLED']);

/** Where the list of changed files comes from when it is not read from the task's worktree. */
const CHANGES_FROM: Record<Exclude<TaskDiff['source'], 'worktree'>, string> = {
  verified: 'From the checked commit',
  integrated: 'From the merged commit',
  none: 'From the agent’s report',
};

const INTEGRATION_TONE: Record<IntegrationView['status'], Tone> = {
  integrated: 'good',
  conflicted: 'warn',
  failed: 'danger',
  not_needed: 'muted',
};

export function createTaskInspector(ctx: AppContext, request: DrawerRequest): Component & { title: string } {
  const id = request.id ?? '';
  let destroyed = false;
  let fallback: View | null = null;
  const unsubscribe: (() => void)[] = [];

  const initial = inspectorTabOf(request.tab);
  const loaded = new Set<InspectorTab>();
  const header = h('div', { class: 'dr-insp-head' });
  const tabBar = tabs<InspectorTab>(
    [
      { id: 'overview', label: 'Overview' },
      { id: 'changes', label: 'Changes' },
      { id: 'history', label: 'History' },
      { id: 'context', label: 'Context' },
    ],
    initial,
    (tab) => show(tab),
  );
  const panels: Record<InspectorTab, HTMLElement> = {
    overview: tabPanel(tabBar, 'overview'),
    changes: tabPanel(tabBar, 'changes'),
    history: tabPanel(tabBar, 'history'),
    context: tabPanel(tabBar, 'context'),
  };
  const el = h(
    'div',
    { class: 'dr-inspector' },
    header,
    tabBar.el,
    h(
      'div',
      { class: 'dr-panels' },
      INSPECTOR_TABS.map((t) => panels[t]),
    ),
  );

  const boardTask = ctx.store.select('board')?.tasks.find((t) => t.task_id === id);
  const title = boardTask ? truncate(cleanText(boardTask.summary), 60) : `Task ${shortId(id)}`;

  function view(): View | null {
    const board = ctx.store.select('board');
    const task = board?.tasks.find((t) => t.task_id === id);
    if (task && board) {
      return {
        task,
        run: board.runs[id] ?? null,
        verification: board.verifications[id] ?? null,
        integration: board.integrations[id] ?? null,
        recoveryQuestion: board.escalations.some(
          (e) => e.task_id === id && e.status === 'pending' && e.kind === 'recovery_needed',
        ),
        fromBoard: true,
      };
    }
    return fallback;
  }

  // ---- header and Overview ---------------------------------------------------------------------

  function renderHeader(v: View): void {
    const t = v.task;
    const kind = TASK_KIND[t.kind];
    replace(
      header,
      h(
        'div',
        { class: 'row-wrap' },
        statusPill(t.status),
        t.status === 'WAITING' && t.waiting_reason
          ? badge(upperFirst(WAITING_REASON[t.waiting_reason] ?? humanize(t.waiting_reason)), 'warn')
          : null,
        badge(kind?.label ?? humanize(t.kind), 'info'),
        badge(
          PRIORITY[t.priority]?.label ?? t.priority,
          t.priority === 'urgent' || t.priority === 'high' ? 'warn' : 'muted',
        ),
        badge(
          RISK[t.risk_level]?.label ?? t.risk_level,
          t.risk_level === 'high' ? 'danger' : t.risk_level === 'medium' ? 'warn' : 'muted',
        ),
      ),
      h('h2', { class: 'dr-insp-summary' }, cleanText(t.summary)),
      h(
        'div',
        { class: 'dr-insp-ids muted' },
        h('span', { class: 'dr-mono', title: t.task_id }, t.task_id),
        t.agent_key ? [' · agent ', agentEl(ctx.store.select('board'), t.agent_key)] : null,
        t.role ? ` · role ${cleanText(t.role)}` : null,
        t.plan_key ? [' · plan key ', mono(t.plan_key)] : null,
      ),
    );
  }

  function actionButtons(v: View): HTMLElement {
    const actions = inspectorActions(v.task, { recoveryQuestion: v.recoveryQuestion });
    const buttons: HTMLButtonElement[] = [];
    for (const a of actions) {
      switch (a) {
        case 'verify':
          buttons.push(
            button([icon('check', 14), 'Review changes'], () => openModal(ctx, { kind: 'verify', id }), {
              class: 'btn btn-primary',
            }),
          );
          break;
        case 'continue':
          buttons.push(
            button(
              [icon('play', 14), 'Continue'],
              () => {
                void ctx
                  .act(
                    'Couldn’t continue the task',
                    () => ctx.api.continueTask(id),
                    (r) =>
                      r.continued
                        ? 'The agent is continuing in the same session'
                        : `The task wasn’t continued. ${sentence(cleanText(r.reason ?? 'no reason was given'))}`,
                  )
                  .then(() => ctx.refresh());
              },
              { class: 'btn' },
            ),
          );
          break;
        case 'rework':
          buttons.push(
            button(
              [icon('rework', 14), 'Request changes'],
              () => {
                void ctx
                  .act('Couldn’t request changes', () => ctx.api.taskAction(id, 'rework'), 'Changes requested')
                  .then(() => ctx.refresh());
              },
              { class: 'btn' },
            ),
          );
          break;
        case 'recover':
          buttons.push(
            button([icon('shield', 14), 'Recover…'], () => openModal(ctx, { kind: 'recover', id }), { class: 'btn' }),
          );
          break;
        case 'unstick':
          buttons.push(
            button('Reassign or restart…', () => openModal(ctx, { kind: 'recover', id }), {
              class: 'btn btn-ghost',
              title: 'Reassign the task to another agent, or restart it. The changes so far are kept.',
            }),
          );
          break;
        case 'cancel':
          buttons.push(button([icon('cross', 14), 'Cancel task'], () => void cancel(v), { class: 'btn btn-danger' }));
          break;
      }
    }
    // The conversation its goal belongs to (2026-12-05): every goal has one, made on first use.
    const goalId = v.task.goal_id;
    if (goalId) {
      buttons.push(
        button('Open chat', () => void openGoalConversation(ctx, goalId), {
          class: 'btn btn-ghost',
          dataset: { action: 'open-conversation' },
        }),
      );
    }
    return h('div', { class: 'dr-actions row-wrap' }, buttons);
  }

  /**
   * The task's frozen pair: what runs it and what continues on a quota. Read once per attempt (a
   * new attempt freezes a new decision); the heading shows only when a decision names a pair.
   */
  const routingBox = section('Models and agents');
  routingBox.hidden = true;
  routingBox.dataset.role = 'routing-pair';
  let routingFor: string | null = null;
  function routingSection(v: View): HTMLElement {
    const runId = v.run?.run_id ?? null;
    const key = runId ?? 'none';
    if (routingFor === key) return routingBox;
    routingFor = key;
    ctx.api.get<RoutingExplain>(`/routing/explain/${encodeURIComponent(id)}`).then(
      (r) => {
        if (destroyed || routingFor !== key) return;
        const pair = routingPair(r, runId);
        routingBox.hidden = !pair;
        if (!pair) return;
        const title = routingBox.firstElementChild;
        routingBox.replaceChildren(
          ...(title ? [title] : []),
          facts([
            ['Primary model', pair.primary ?? '—'],
            [
              'Fallback model',
              h(
                'span',
                { dataset: { role: 'quota-fallback' } },
                pair.fallback,
                pair.charged ? [' ', badge('Charged per use', 'warn')] : null,
                pair.reason ? h('span', { class: 'muted' }, ` · ${cleanText(pair.reason)}`) : null,
              ),
            ],
          ]),
          h(
            'p',
            { class: 'dr-text muted' },
            pair.preview
              ? 'What Friday would use if this task started now.'
              : 'Fixed when this attempt started. A later change in Settings applies to the next task.',
          ),
        );
      },
      () => {
        // Routing did not answer: the pair is a detail, and the heading stays away. Asked again
        // with the next attempt, or when the drawer opens again.
        if (routingFor === key) routingFor = null;
      },
    );
    return routingBox;
  }

  async function cancel(v: View): Promise<void> {
    await cancelTask(ctx, v.task, { reason: 'canceled in the inspector' });
  }

  function taskLink(taskId: string): HTMLElement {
    const t = ctx.store.select('board')?.tasks.find((x) => x.task_id === taskId);
    return h(
      'li',
      { class: 'dr-dep' },
      button(
        [
          t ? statusPill(t.status) : badge('Not on the Canvas', 'muted'),
          h('span', null, t ? truncate(cleanText(t.summary), 90) : shortId(taskId)),
        ],
        () => openDrawer(ctx, { kind: 'inspector', id: taskId }),
        // The task by its summary; one the board does not hold has only its id.
        { class: 'dr-link', title: t ? `View task “${truncate(cleanText(t.summary), 90)}”` : `View task ${taskId}` },
      ),
    );
  }

  function renderVerification(ver: VerificationView | null): Child {
    if (!ver) return empty('Checks haven’t run yet.');
    const run = ver.checks.filter((c) => !NOT_RUN.has(c.status));
    const passed = run.filter((c) => c.status === 'PASSED').length;
    // Friday's own checks alone (scope, credentials, evidence): none of the project's ran, because
    // none is set. "Passed" then says less than it reads, so it is said (2026-11-17).
    const fridayOnly = run.length > 0 && run.every((c) => c.origin === 'friday');
    return [
      h(
        'div',
        { class: 'row-wrap' },
        badge(wordsFor(CHECK_WORDS, ver.status), TONE_OF_CHECK[ver.status] ?? 'muted'),
        h('span', null, `${passed} passed of ${run.length} run`),
        ver.ended_at ? h('span', { class: 'muted', title: ver.ended_at }, timeAgo(ver.ended_at, ctx.now())) : null,
      ),
      fridayOnly
        ? h(
            'p',
            { class: 'dr-text muted', dataset: { role: 'friday-only' } },
            'Only built-in checks ran. This project has no project checks configured (tests, lint, build). Friday checked that the changes stay in scope, contain no secrets and were run. It didn’t check that the project’s tests pass.',
          )
        : null,
      ver.summary ? h('p', { class: 'dr-text' }, truncate(cleanText(ver.summary), 600)) : null,
      ver.checks.length
        ? h(
            'ul',
            { class: 'dr-checks' },
            ver.checks.map((c) =>
              h(
                'li',
                { class: 'dr-check' },
                ranOutOfTime(c)
                  ? badge('Timed out', 'warn')
                  : badge(wordsFor(CHECK_WORDS, c.status), TONE_OF_CHECK[c.status] ?? 'muted'),
                // Friday's own checks by what they check; the name as the daemon has it in the tooltip.
                h(
                  'span',
                  { class: c.origin === 'friday' ? 'dr-check-name' : 'dr-mono', title: cleanText(c.name) },
                  checkName(c.name),
                ),
                h('span', { class: 'muted' }, duration(c.duration_ms)),
                c.required ? null : badge('Advisory', 'muted'),
                c.origin === 'friday' ? badge('Built-in', 'info', 'Built-in check. It runs no project code.') : null,
                // What it found, in words, in place of a line of rule codes.
                findingsList(c),
                c.summary && !summaryIsCodes(c)
                  ? h('div', { class: 'dr-check-summary muted' }, truncate(cleanText(c.summary), 300))
                  : null,
                checkOutput(ctx, c.artifact_ref),
              ),
            ),
          )
        : null,
    ];
  }

  function renderIntegration(i: IntegrationView | null): Child {
    if (!i) return empty('Not merged into the goal branch yet.');
    return [
      h(
        'div',
        { class: 'row-wrap' },
        badge(wordsFor(MERGE_WORDS, i.status), INTEGRATION_TONE[i.status]),
        i.branch ? mono(i.branch) : null,
        i.merged_commit ? h('span', { class: 'muted' }, `at ${shortSha(i.merged_commit)}`) : null,
      ),
      i.summary ? h('p', { class: 'dr-text' }, truncate(cleanText(i.summary), 600)) : null,
      i.conflicts.length
        ? h(
            'div',
            null,
            h('div', { class: 'muted' }, 'Conflicting files'),
            h(
              'ul',
              { class: 'dr-paths' },
              i.conflicts.map((p) => h('li', null, mono(p))),
            ),
          )
        : null,
    ];
  }

  /**
   * What was allowed for this task and still holds, each with "Revoke". The heading shows only
   * while there is something under it, which is seldom.
   */
  let grants: ReturnType<typeof taskGrants> | null = null;
  function grantsSection(): HTMLElement {
    grants?.destroy();
    const box = section('Allowed for this task');
    box.hidden = true;
    const made = taskGrants(ctx, id, (count) => {
      box.hidden = count === 0;
    });
    grants = made;
    box.append(
      h(
        'p',
        { class: 'dr-text muted' },
        'You allowed these without asking again. Revoke one and the agent asks next time.',
      ),
      made.el,
    );
    return box;
  }

  let preparedWorktree: { path: string; branch: string; warnings: string[] } | null = null;

  function renderOverview(v: View): void {
    const t = v.task;
    const prepared = preparedWorktree;
    const board = ctx.store.select('board');
    const dependents = (board?.tasks ?? []).filter((x) => x.dependencies.includes(id)).map((x) => x.task_id);
    const scope = t.scope ?? { write: [], read: [] };
    replace(
      panels.overview,
      actionButtons(v),
      v.run?.workspace === 'pending' && t.status === 'ASSIGNED'
        ? h('p', { class: 'dr-banner', role: 'status' }, 'Preparing the worktree before the agent starts.')
        : null,
      t.status === 'WAITING' && t.waiting_note
        ? h(
            'div',
            { class: 'dr-banner dr-banner-warn', role: 'note' },
            h('strong', null, 'Reason (from the agent): '),
            h('span', { class: 'dr-text' }, truncate(cleanText(t.waiting_note), 1000)),
          )
        : null,
      t.status === 'READY' && t.waits_for === 'worktree'
        ? h(
            'div',
            { class: 'dr-banner dr-banner-warn', role: 'note' },
            h('p', null, withAgentNames(board, t.delegation_note ?? '')),
            prepared ? h('p', null, mono(prepared.branch), ' · ', mono(prepared.path)) : null,
            prepared?.warnings.map((warning) => h('p', null, warning)),
            prepared
              ? button(
                  'Copy path',
                  () => {
                    void ctx.platform.copy(prepared.path).then((copied) => {
                      if (copied) ctx.toast({ kind: 'success', text: 'Copied path' });
                    });
                  },
                  { class: 'btn' },
                )
              : board?.project.has_commit
                ? prepareWorktreeButton()
                : button('Project setup', () => openDrawer(ctx, { kind: 'project-setup' }), { class: 'btn' }),
          )
        : t.delegation_note
          ? h(
              'div',
              { class: 'dr-banner', role: 'note', dataset: { waits: t.waits_for ?? 'other' } },
              // "Not started yet" is said of a task that never ran. One held for its tool's quota
              // ("Waiting for Claude Code: back at 3:00 pm"), or free again with work behind it
              // (on its way to the worker that continues it), says its note by itself, as its
              // card does (`waitNoteText`).
              truncate(withAgentNames(board, waitNoteText(t, cleanText(t.delegation_note), hasStarted(t, v.run))), 400),
            )
          : null,
      whyLine(t.why, ctx.store.select('board'))
        ? h('p', { class: 'dr-why muted', dataset: { role: 'why' } }, whyLine(t.why, ctx.store.select('board')))
        : null,
      routingSection(v),
      section(
        'Description',
        t.description ? h('p', { class: 'dr-text dr-prewrap' }, cleanText(t.description)) : empty('No description.'),
      ),
      section(
        'Acceptance criteria',
        t.acceptance_criteria.length
          ? h(
              'ul',
              { class: 'dr-list' },
              t.acceptance_criteria.map((c) => h('li', null, cleanText(c))),
            )
          : empty('No acceptance criteria.'),
      ),
      // Section titles in a person's words (2026-11-19): Verification, Scope, Integration were Friday's.
      section('Checks', renderVerification(v.verification)),
      section(
        'Files it can change',
        h(
          'div',
          { class: 'dr-scope' },
          h('span', { class: 'muted' }, 'Can change'),
          scope.write.length
            ? h(
                'span',
                { class: 'row-wrap' },
                scope.write.map((g) => h('span', { class: 'pill dr-pill-write', title: visible(g) }, scopeWords(g))),
              )
            : h('span', { class: 'muted' }, 'Nothing'),
          h('span', { class: 'muted' }, 'Can read'),
          scope.read.length
            ? h(
                'span',
                { class: 'row-wrap' },
                scope.read.map((g) => h('span', { class: 'pill', title: visible(g) }, scopeWords(g))),
              )
            : h('span', { class: 'muted' }, 'The whole project'),
        ),
      ),
      section(
        'Depends on',
        t.dependencies.length
          ? h('ul', { class: 'dr-deps' }, t.dependencies.map(taskLink))
          : empty('Nothing. It can start on its own.'),
      ),
      dependents.length ? section('Needed by', h('ul', { class: 'dr-deps' }, dependents.map(taskLink))) : null,
      grantsSection(),
      section('Merge', renderIntegration(v.integration)),
      section(
        'Timing',
        facts([
          ['Created', h('span', { title: t.created_at }, timeAgo(t.created_at, ctx.now()))],
          ['Started', t.started_at ? h('span', { title: t.started_at }, timeAgo(t.started_at, ctx.now())) : '—'],
          [
            'Duration',
            // As the task's card measures it: until the agent handed its work in.
            ((ms) => (ms === null ? '—' : duration(ms)))(taskDuration(t, ctx.now(), v.run?.ended_at ?? null)),
          ],
        ]),
      ),
    );
  }

  function prepareWorktreeButton(): HTMLButtonElement {
    const prepare = button(
      // The board's note names this button (`worktreeBlock`): the two say the same name.
      'Create worktree',
      () => {
        prepare.disabled = true;
        void ctx
          .act('Couldn’t create the worktree', () => ctx.api.createWorktree(id), 'The worktree is ready')
          .then((result) => {
            if (result) preparedWorktree = { ...result.worktree, warnings: result.warnings };
            const current = view();
            if (current) renderOverview(current);
          });
      },
      { class: 'btn' },
    );
    return prepare;
  }

  // ---- What the agent was given ----------------------------------------------------------------

  function renderPacket(packet: ContextPacket, explanation: ContextExplanation | null, label: Child): HTMLElement {
    const box = h('div', { class: 'dr-packet' });
    const stale = packet.staleness.is_stale;
    const fileSources = packet.sections
      .flatMap((s) => s.sources)
      .filter((s) => s.source_type === 'file' || s.source_type === 'graph');
    /**
     * The file a source is about, for the code graph (2026-11-18): `src/a.ts`, or the file of
     * `src/a.ts#Money`. The repository's shape (`graph:<version>`) and a name looked up
     * (`name:Money`) are no file: the button sent them as one, and the graph answered with an error.
     */
    const fileOf = (id: string): string | null => {
      if (/^(graph|name):/.test(id)) return null;
      const file = id.split('#')[0] ?? '';
      return file && !file.endsWith('/') ? file : null;
    };
    const files = [...new Map(fileSources.map((s) => [s.source_id, s] as const)).values()];
    const included = new Map((explanation?.included ?? []).map((i) => [i.source_id, i]));
    const fileIds = new Set(files.map((f) => f.source_id));
    const others = (explanation?.included ?? []).filter((i) => !fileIds.has(i.source_id));
    const budget = explanation?.budget;
    const chars = budget?.chars ?? packet.budget.chars ?? 0;
    const used = budget?.used_chars ?? 0;
    append(
      box,
      h('div', { class: 'dr-packet-label' }, label),
      h(
        'div',
        { class: 'row-wrap' },
        stale
          ? badge(
              `Stale${packet.staleness.reason ? ` · ${truncate(cleanText(packet.staleness.reason), 120)}` : ''}`,
              'warn',
            )
          : badge(`Current${packet.source_version ? ` (source ${packet.source_version.slice(0, 12)})` : ''}`, 'good'),
        h('span', { class: 'muted', title: packet.created_at }, `compiled ${timeAgo(packet.created_at, ctx.now())}`),
      ),
      chars > 0
        ? h(
            'div',
            { class: 'dr-budget' },
            h(
              'div',
              { class: 'row' },
              h('span', null, `${used.toLocaleString('en-US')} of ${chars.toLocaleString('en-US')} characters`),
              h('span', { class: 'spacer' }),
              h('span', { class: 'muted' }, `${Math.round((used / chars) * 100)}%`),
            ),
            meter(used / chars, 'Context budget used', used > chars ? 'danger' : 'info'),
            budget ? h('div', { class: 'muted' }, `${budget.sources} of at most ${budget.max_sources} sources`) : null,
          )
        : null,
    );
    box.append(
      section(
        `Files (${files.length})`,
        files.length
          ? h(
              'ul',
              { class: 'dr-ctx-files' },
              files.map((f) => {
                const inc = included.get(f.source_id);
                return h(
                  'li',
                  { class: 'dr-ctx-file' },
                  h(
                    'div',
                    { class: 'row' },
                    mono(f.source_id, 'dr-ctx-path'),
                    h('span', { class: 'spacer' }),
                    fileOf(f.source_id)
                      ? button(
                          [icon('graph', 14), 'Open code graph'],
                          () => openDrawer(ctx, { kind: 'graph', path: fileOf(f.source_id) as string }),
                          {
                            class: 'btn btn-ghost',
                            ariaLabel: `Open code graph for ${visible(fileOf(f.source_id) ?? '')}`,
                          },
                        )
                      : null,
                  ),
                  h(
                    'div',
                    { class: 'row-wrap' },
                    inc ? badge(truncate(cleanText(inc.rule), 60), 'info') : null,
                    h('span', { class: 'muted' }, `distance ${f.relationship_distance}`),
                    inc ? h('span', { class: 'muted' }, `priority ${inc.priority}`) : null,
                    h('span', { class: 'muted' }, `${f.estimated_tokens} tokens`),
                  ),
                  h('div', { class: 'dr-text muted' }, truncate(cleanText(inc?.reason ?? f.selection_reason), 300)),
                );
              }),
            )
          : empty('No files. The agent received only the task, its state and its history.'),
      ),
    );
    if (others.length) {
      box.append(
        section(
          `Other sources (${others.length})`,
          h(
            'table',
            { class: 'dr-table' },
            h('thead', null, h('tr', null, h('th', null, 'Section'), h('th', null, 'Source'), h('th', null, 'Rule'))),
            h(
              'tbody',
              null,
              others.map((o) =>
                h(
                  'tr',
                  { title: truncate(cleanText(o.reason), 300) },
                  h('td', null, cleanText(o.section)),
                  h('td', { class: 'dr-mono' }, truncate(cleanText(o.source_id), 60)),
                  h('td', null, truncate(cleanText(o.rule), 80)),
                ),
              ),
            ),
          ),
        ),
      );
    }
    if (explanation) {
      const cut = explanation.cut_by_budget;
      const notes = explanation.notes.map((n) => h('li', null, truncate(cleanText(n), 300)));
      if (explanation.withheld_by_permission > 0)
        notes.push(
          h(
            'li',
            null,
            `${plural(explanation.withheld_by_permission, 'source')} withheld. The agent isn’t allowed to read ${explanation.withheld_by_permission === 1 ? 'it' : 'them'}.`,
          ),
        );
      if (cut.length) {
        box.append(
          h(
            'details',
            { class: 'dr-details' },
            h('summary', null, `${plural(cut.length, 'source')} left out by the context budget`),
            h(
              'ul',
              { class: 'dr-list' },
              cut.map((c) =>
                h(
                  'li',
                  null,
                  h('span', { class: 'dr-mono' }, truncate(cleanText(c.source_id), 80)),
                  ` · ${truncate(cleanText(c.reason), 160)}`,
                ),
              ),
            ),
          ),
        );
      }
      if (notes.length) box.append(section('Notes', h('ul', { class: 'dr-list muted' }, notes)));
    }
    return box;
  }

  async function explainOf(
    contextId: string,
  ): Promise<{ packet: ContextPacket; explanation: ContextExplanation | null }> {
    const r = await ctx.api.explainContext(contextId);
    return { packet: r.packet, explanation: r.explanation ?? null };
  }

  async function loadContext(): Promise<void> {
    const delivered = h('div', { class: 'dr-ctx-delivered' }, loading('Loading the delivered context…'));
    const preview = h('div', { class: 'dr-ctx-preview' });
    const compile = button(
      [icon('rework', 14), 'Compile preview'],
      () => {
        compile.disabled = true;
        replace(preview, loading('Compiling preview…'));
        void ctx
          .act('Couldn’t compile a context preview', async () => {
            const packet = await ctx.api.compileContext(id);
            let explanation: ContextExplanation | null = null;
            try {
              explanation = (await explainOf(packet.context_id)).explanation;
            } catch {
              explanation = null;
            }
            return { packet, explanation };
          })
          .then((r) => {
            compile.disabled = false;
            if (destroyed) return;
            replace(
              preview,
              r
                ? renderPacket(
                    r.packet,
                    r.explanation,
                    h(
                      'span',
                      null,
                      badge('Preview', 'strong'),
                      ' Compiled for you just now. This isn’t what the agent received.',
                    ),
                  )
                : null,
            );
          });
      },
      { class: 'btn' },
    );
    replace(panels.context, h('div', { class: 'row' }, h('span', { class: 'spacer' }), compile), delivered, preview);
    try {
      const d = await ctx.api.deliveredContext(id);
      if (destroyed) return;
      if (!d.context_id) {
        replace(delivered, empty('No agent has received context for this task yet.'));
        return;
      }
      const r = await explainOf(d.context_id);
      if (destroyed) return;
      replace(
        delivered,
        renderPacket(
          r.packet,
          r.explanation,
          h(
            'span',
            null,
            'Delivered to ',
            d.agent_key ? agentEl(ctx.store.select('board'), d.agent_key) : 'the agent',
            ` (${shortId(d.context_id)})`,
          ),
        ),
      );
    } catch (e) {
      if (!destroyed) replace(delivered, errorNote('Couldn’t load the delivered context', e));
    }
  }

  // ---- Changes ---------------------------------------------------------------------------------
  // The stylesheet still names these parts `dr-git-*`; the screen says Changes.

  const changesInfo = h('div', { class: 'dr-git-info' });
  const changedFiles = h('div', { class: 'dr-git-files' });

  function renderChangesInfo(v: View): void {
    const run = v.run;
    if (!run) {
      replace(changesInfo, empty('No attempts yet. The task has no worktree.'));
      return;
    }
    const root = run.execution_root;
    replace(
      changesInfo,
      facts([
        [
          'Attempt',
          `${run.attempt} · ${humanize(run.status)}${run.workspace === 'pending' ? ' · its worktree is being prepared' : ''}`,
        ],
        ['Branch', run.branch_ref ? mono(run.branch_ref) : '—'],
        [
          'Worktree',
          root
            ? h(
                'span',
                { class: 'dr-worktree' },
                mono(root),
                button(icon('expand', 14), () => ctx.platform.openInEditor(root), {
                  class: 'btn btn-ghost btn-icon',
                  ariaLabel: 'Open the worktree in VS Code',
                  title: 'Open in VS Code',
                }),
              )
            : '—',
        ],
        ['Base', h('span', { class: 'dr-mono', title: run.base_commit ?? '' }, shortSha(run.base_commit))],
        [
          'Head',
          v.verification?.commit_sha
            ? h(
                'span',
                { class: 'dr-mono', title: v.verification.commit_sha },
                `${shortSha(v.verification.commit_sha)} (checked)`,
              )
            : h('span', { class: 'muted' }, 'Not checked yet'),
        ],
        ['Model', run.model_observed ?? run.model_requested ?? '—'],
      ]),
    );
  }

  async function loadChangedFiles(): Promise<void> {
    replace(changedFiles, loading('Loading changed files…'));
    let diff: TaskDiff;
    try {
      const d = await ctx.api.taskDiff(id, true);
      diff = { ...d, files: d.files ?? [], notes: d.notes ?? [] };
    } catch (e) {
      if (!destroyed)
        replace(
          changedFiles,
          errorNote('Couldn’t load the changed files', e),
          button('Retry', () => void loadChangedFiles(), { class: 'btn' }),
        );
      return;
    }
    if (destroyed) return;
    const dirty = diff.files.some((f) => f.uncommitted);
    const root = diff.root ?? ctx.store.select('board')?.project.root ?? '';
    replace(
      changedFiles,
      h(
        'div',
        { class: 'row-wrap' },
        diff.source === 'worktree'
          ? dirty
            ? badge('Uncommitted changes', 'warn')
            : badge('All changes committed', 'good')
          : badge(CHANGES_FROM[diff.source], 'info'),
        h('span', null, plural(diff.files.length, 'changed file')),
        h('span', { class: 'spacer' }),
        button([icon('rework', 14), 'Refresh'], () => void loadChangedFiles(), { class: 'btn btn-ghost' }),
        diff.files.length
          ? button([icon('file', 14), 'View diff'], () => openDrawer(ctx, { kind: 'diff', id }), { class: 'btn' })
          : null,
      ),
      diff.files.length
        ? h(
            'ul',
            { class: 'dr-git-list' },
            diff.files.map((f) =>
              h(
                'li',
                { class: 'dr-git-file' },
                button(
                  [
                    mono(f.path, 'dr-item-path'),
                    badge(
                      humanize(f.change),
                      f.change === 'added' ? 'good' : f.change === 'deleted' ? 'danger' : 'info',
                    ),
                    f.protected ? badge('Protected', 'warn') : null,
                    f.link ? badge('Link', 'warn') : null,
                    f.binary ? badge('Binary', 'muted') : null,
                    f.too_large ? badge('Too large', 'muted') : null,
                    f.added !== null
                      ? h(
                          'span',
                          { class: 'dr-delta' },
                          h('span', { class: 'dr-delta-add' }, `+${f.added}`),
                          ' ',
                          h('span', { class: 'dr-delta-del' }, `−${f.removed ?? 0}`),
                        )
                      : null,
                  ],
                  () => openDrawer(ctx, { kind: 'diff', id, path: f.path }),
                  { class: 'dr-item', title: `View the diff of ${visible(f.path)}` },
                ),
                !f.protected && !f.link && f.change !== 'deleted'
                  ? button(icon('expand', 14), () => ctx.platform.openInEditor(joinPath(root, f.path)), {
                      class: 'btn btn-ghost btn-icon',
                      ariaLabel: `Open ${visible(f.path)} in VS Code`,
                      title: 'Open in VS Code',
                    })
                  : null,
              ),
            ),
          )
        : empty('No changed files.'),
      diff.notes.length || diff.truncated
        ? h(
            'ul',
            { class: 'dr-notes muted' },
            diff.notes.map((n) => h('li', null, truncate(cleanText(n), 300))),
            diff.truncated ? h('li', null, 'The list reached its size limit.') : null,
          )
        : null,
    );
  }

  // ---- History ---------------------------------------------------------------------------------

  let events: DomainEvent[] = [];
  const historyList = h('ol', { class: 'dr-history', aria: { label: 'Task events, newest first' } });
  const historyFoot = h('div', { class: 'dr-history-foot' });

  function renderHistory(more: boolean): void {
    replace(
      historyList,
      events.map((e) => {
        const line = describeEvent(e, ctx.store.select('board'));
        return h(
          'li',
          { class: ['dr-event', `dr-event-${line.tone}`] },
          h('span', { class: 'dr-event-time muted', title: line.at }, timeAgo(line.at, ctx.now())),
          h('span', { class: 'dr-event-text' }, line.text),
          h('span', { class: 'dr-event-actor muted' }, line.actor),
        );
      }),
    );
    if (!events.length) replace(historyFoot, empty('No events recorded for this task.'));
    else if (more) {
      const b = button('Load older', () => void older(b), { class: 'btn' });
      replace(historyFoot, b);
    } else replace(historyFoot, h('div', { class: 'muted dr-history-end' }, 'The beginning of this task.'));
  }

  async function loadHistory(): Promise<void> {
    replace(panels.history, loading('Loading history…'));
    try {
      const page = await ctx.api.taskEvents(id, { limit: HISTORY_PAGE });
      if (destroyed) return;
      events = mergeEvents([], page.events ?? []);
      replace(panels.history, historyList, historyFoot);
      renderHistory(mayHaveOlder(page.events ?? []));
    } catch (e) {
      if (!destroyed)
        replace(
          panels.history,
          errorNote('Couldn’t load the history', e),
          button('Retry', () => void loadHistory(), { class: 'btn' }),
        );
    }
  }

  async function older(b: HTMLButtonElement): Promise<void> {
    const before = olderBefore(events);
    if (before === null) return;
    b.disabled = true;
    const page = await ctx.act('Couldn’t load older events', () =>
      ctx.api.taskEvents(id, { before, limit: HISTORY_PAGE }),
    );
    if (destroyed) return;
    b.disabled = false;
    if (!page) return;
    events = mergeEvents(events, page.events ?? []);
    renderHistory(mayHaveOlder(page.events ?? []));
  }

  // ---- wiring ----------------------------------------------------------------------------------

  function render(): void {
    const v = view();
    if (!v) return;
    renderHeader(v);
    renderOverview(v);
    renderChangesInfo(v);
  }

  function show(tab: InspectorTab): void {
    for (const [k, p] of Object.entries(panels)) p.hidden = k !== tab;
    if (loaded.has(tab)) return;
    loaded.add(tab);
    if (tab === 'context') void loadContext();
    else if (tab === 'changes') {
      replace(panels.changes, changesInfo, section('Changed files', changedFiles));
      void loadChangedFiles();
    } else if (tab === 'history') void loadHistory();
  }

  /**
   * What the rendered parts show, as text: every snapshot re-read brings new objects, and
   * re-rendering on each would move the keyboard focus out of the drawer for nothing.
   */
  function signature(): string {
    const v = view();
    if (!v) return '';
    const tasks = ctx.store.select('board')?.tasks ?? [];
    const linked = tasks
      .filter((t) => v.task.dependencies.includes(t.task_id) || t.dependencies.includes(id))
      .map((t) => [t.task_id, t.status, t.summary]);
    return JSON.stringify([v.task, v.run, v.verification, v.integration, v.recoveryQuestion, linked]);
  }

  let lastSignature = '';
  function renderIfChanged(): void {
    const next = signature();
    if (next === lastSignature) return;
    lastSignature = next;
    render();
  }

  unsubscribe.push(
    ctx.store.subscribe('board', (board) => {
      if (board) renderIfChanged();
    }),
  );

  if (view()) {
    renderIfChanged();
  } else {
    replace(header, loading('Loading task…'));
    void ctx.api
      .task(id)
      .then((d) => {
        if (destroyed) return;
        const run = d.runs?.[d.runs.length - 1] ?? null;
        fallback = {
          task: d.task,
          run,
          verification: d.verification ?? null,
          integration: null,
          recoveryQuestion: false,
          fromBoard: false,
        };
        render();
      })
      .catch((e: unknown) => {
        if (!destroyed) replace(header, errorNote('Couldn’t load the task', e));
      });
  }
  show(initial);

  return {
    el,
    title,
    destroy() {
      destroyed = true;
      grants?.destroy();
      for (const u of unsubscribe) u();
      el.remove();
    },
  };
}
