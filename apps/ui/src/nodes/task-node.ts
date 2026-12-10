/**
 * The task card (handoff Part 04 §3, plan §7.3, review M9k): kind, id, priority and risk; summary;
 * agent and write scope (the branch name lives in the inspector's Changes tab); acceptance criteria
 * as a plain list; checks "passed of run"; reservations and a conflict badge; duration, tool calls,
 * changed files and `+N −M`, which opens the diff once the task has an attempt; a status bar
 * coloured by status with the waiting reason, and the agent's note while it is blocked. Hover (or
 * focus) reveals the actions that apply to the task's state, *View changes* among them.
 */

import type {
  FileReservationView,
  HarnessEntry,
  IntegrationView,
  RunView,
  SnapshotTask,
  VerificationView,
} from '@friday/protocol';
import { agentLabel, agentName, withAgentNames } from '../model/agent-names.js';
import {
  assignableAgents,
  CRITERIA_SHOWN,
  checksSummary,
  conflictOf,
  TERMINAL_STATUSES,
  taskCardNote,
} from '../model/board.js';
import {
  hasStarted,
  MERGE_WORDS,
  PRIORITY,
  RISK,
  statusLook,
  statusWords,
  TASK_KIND,
  WAITING_REASON,
  waitNoteText,
  wordsFor,
} from '../model/status.js';
import { everyFile, scopeWords, visible } from '../model/text.js';
import { cancelTask } from '../shell/cancel-task.js';
import { type AppContext, openDrawer, openModal } from '../shell/context.js';
import { button, h, replace, setVar, toggleClass } from '../ui/dom.js';
import { cleanText, duration, humanize, plural, truncate } from '../ui/format.js';
import type { IconName } from '../ui/svg.js';
import {
  actionButton,
  agentSpan,
  badge,
  fingerprint,
  fromControl,
  type LocalIcon,
  type NodeView,
  nodeIcon,
  pill,
  pills,
  type Tone,
} from './common.js';

export interface TaskCardModel {
  task: SnapshotTask;
  run: RunView | null;
  /** The harness of the task's run (spawned or attached). */
  harness: HarnessEntry | null;
  verification: VerificationView | null;
  integration: IntegrationView | null;
  reservations: readonly FileReservationView[];
  /** `+N −M` from `tasks/:tid/diff?stat=1`; null until it answers. */
  stats: { added: number; removed: number } | null;
  /** Changed files from the same answer, else the paths Friday observed. */
  files: number | null;
  /** A pending `recovery_needed` question names the task. */
  recoveryQuestion: boolean;
  /** The proposed plan version drops the task. */
  dropped: boolean;
  proposedVersion: number | null;
  selected: boolean;
  now: number;
}

export type TaskActionId =
  | 'inspect'
  | 'changes'
  | 'verify'
  | 'continue'
  | 'rework'
  | 'reassign'
  | 'recover'
  | 'integrate'
  | 'cancel';

/** The hover actions that apply (plan §7.3), in display order. */
export function taskActions(
  m: Pick<TaskCardModel, 'task' | 'run' | 'harness' | 'integration' | 'recoveryQuestion'>,
): TaskActionId[] {
  const t = m.task;
  const out: TaskActionId[] = ['inspect'];
  // What the agent changed is one click away once there is an attempt to have changed anything.
  if (m.run) out.push('changes');
  if (t.status === 'READY_FOR_VERIFICATION') out.push('verify');
  if (t.status === 'WAITING' && m.run?.status === 'ACTIVE' && m.harness?.attach_mode === 'spawn') out.push('continue');
  if (t.status === 'FAILED') out.push('rework');
  if (t.status === 'READY' || t.status === 'ASSIGNED') out.push('reassign');
  if (t.status === 'HARNESS_LOST' || t.waiting_reason === 'agent_error' || m.recoveryQuestion) out.push('recover');
  if (conflictOf(m.integration) && t.status !== 'CANCELLED') out.push('integrate');
  if (!TERMINAL_STATUSES.has(t.status)) out.push('cancel');
  return out;
}

/** The agent has handed its work in: what happens to the task from here is Friday's check, or a person's. */
const HANDED_IN: ReadonlySet<string> = new Set(['READY_FOR_VERIFICATION', 'VERIFYING', 'FAILED', 'COMPLETED']);

/**
 * How long the work took: from its start until its agent handed it in (`handedIn`, the end of the
 * task's last attempt), or until it was cancelled, or until now while it is worked on.
 *
 * The clock ran until the task was COMPLETED, which is when Friday's check had passed: a question
 * answered in 17 seconds read "2m 37s", the time until someone ran the check, and work whose check
 * failed counted forever (2026-12-09). Without a hand-in time it is measured as before.
 */
export function taskDuration(
  task: Pick<SnapshotTask, 'started_at' | 'completed_at' | 'cancelled_at' | 'status'>,
  now: number,
  handedIn: string | null = null,
): number | null {
  if (!task.started_at) return null;
  const start = Date.parse(task.started_at);
  if (Number.isNaN(start)) return null;
  const handed = handedIn && HANDED_IN.has(task.status) ? Date.parse(handedIn) : Number.NaN;
  if (!Number.isNaN(handed) && handed >= start) return handed - start;
  const endIso = task.completed_at ?? task.cancelled_at;
  const end = endIso ? Date.parse(endIso) : TERMINAL_STATUSES.has(task.status) ? Number.NaN : now;
  if (Number.isNaN(end)) return null;
  return Math.max(0, end - start);
}

/** "+14 −2", or "—" until the line counts are known. */
export function statText(stats: { added: number; removed: number } | null | undefined): string {
  return stats ? `+${stats.added} −${stats.removed}` : '—';
}

const STATUS_ICON: Record<string, IconName | LocalIcon> = {
  PROPOSED: 'dot',
  READY: 'dot',
  ASSIGNED: 'robot',
  RUNNING: 'bolt',
  WAITING: 'hourglass',
  READY_FOR_VERIFICATION: 'search',
  VERIFYING: 'gear',
  COMPLETED: 'check',
  FAILED: 'cross',
  REWORK: 'rework',
  HARNESS_LOST: 'unlink',
  CANCELLED: 'cross',
  ABANDONED: 'cross',
};

/** What the card's tool count is (`tool_calls` in the snapshot, counted from the event log). */
const TOOL_CALLS_TITLE =
  'Actions the agent completed for this task, across all attempts. Actions Friday denied never ran.';

const PRIORITY_TONE: Record<string, Tone> = { urgent: 'danger', high: 'warn', normal: 'muted', low: 'muted' };
const RISK_TONE: Record<string, Tone> = { low: 'good', medium: 'warn', high: 'danger' };

/** A note of the board's as a sentence of its own: first letter raised, one full stop. */
function sentence(note: string): string {
  const text = note.trim();
  if (!text) return '';
  const first = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?…]$/.test(first) ? first : `${first}.`;
}

/** The card's status colour: model/status.ts, except HARNESS_LOST, which plan §7.3 makes amber. */
export function statusColor(status: string): string {
  return status === 'HARNESS_LOST' ? 'var(--color-amber)' : statusLook(status).color;
}

export function statusIcon(status: string): IconName | LocalIcon {
  return STATUS_ICON[status] ?? 'dot';
}

export function createTaskNode(ctx: AppContext, initial: TaskCardModel): NodeView<TaskCardModel> {
  let model = initial;
  let printed = '';
  let menu: HTMLElement | null = null;
  let offOutside: (() => void) | null = null;

  const actions = h('div', { class: 'nd-actions', role: 'toolbar', aria: { label: 'Task actions' } });
  const body = h('div', { class: 'nd-body' });
  const foot = h('div', { class: 'nd-foot' });
  const el = h(
    'div',
    {
      class: ['nd-card', 'nd-task'],
      role: 'group',
      tabIndex: 0,
      dataset: { id: initial.task.task_id, kind: 'task' },
      on: {
        keydown: (e) => {
          if (e.target === el && e.key === 'Enter') {
            e.preventDefault();
            inspect();
          }
        },
        click: (e) => {
          if (fromControl(e)) return;
          ctx.store.patch('ui', { selectedTaskId: model.task.task_id });
        },
        dblclick: (e) => {
          if (!fromControl(e)) inspect();
        },
      },
    },
    actions,
    body,
    foot,
  );

  const id = () => model.task.task_id;
  const inspect = () => openDrawer(ctx, { kind: 'inspector', id: id() });
  const openChanges = () => openDrawer(ctx, { kind: 'diff', id: id() });

  function closeMenu(): void {
    offOutside?.();
    offOutside = null;
    menu?.remove();
    menu = null;
  }

  function openMenu(anchor: HTMLElement): void {
    if (menu) {
      closeMenu();
      return;
    }
    const t = model.task;
    const board = ctx.store.select('board');
    const agents = assignableAgents(board, t);
    const items: HTMLElement[] = agents.map((a) =>
      button(
        [
          agentSpan(board, a.agent_key),
          h('span', { class: 'muted' }, ` ${visible(a.role)}`),
          // The name says which app it is; only a key needs it said.
          a.host === 'antigravity' && !a.named ? h('span', { class: 'muted' }, ' · Antigravity') : null,
          a.connected ? null : h('span', { class: 'muted' }, ' · not connected'),
        ],
        () => {
          closeMenu();
          void ctx
            .act(
              'Couldn’t assign the task',
              () => ctx.api.assign(t.task_id, a.agent_key),
              (r) =>
                r.mode === 'reserved'
                  ? `Assigned to ${visible(a.name)}. ${sentence(a.note)}`.trim()
                  : `Assigned to ${visible(a.name)}`,
            )
            .then(() => ctx.refresh());
        },
        {
          class: 'nd-menu-item',
          role: 'menuitem',
          dataset: { agent: a.agent_key },
          title: `${visible(a.label)}: ${a.note}`,
        },
      ),
    );
    if (!agents.length) items.push(h('div', { class: 'nd-menu-empty' }, 'No other agents yet'));
    if (t.status === 'ASSIGNED') {
      items.push(
        button(
          'Unassign',
          () => {
            closeMenu();
            void ctx
              .act(
                'Couldn’t unassign the task',
                () => ctx.api.taskAction(t.task_id, 'release'),
                'Task unassigned and queued again',
              )
              .then(() => ctx.refresh());
          },
          { class: 'nd-menu-item', role: 'menuitem', dataset: { action: 'release' } },
        ),
      );
    }
    if (t.status === 'READY' && t.reserved_for_agent_key) {
      items.push(
        button(
          `Unassign from ${agentLabel(board, t.reserved_for_agent_key, 'the agent')}`,
          () => {
            closeMenu();
            void ctx
              .act('Couldn’t unassign the task', () => ctx.api.taskAction(t.task_id, 'unreserve'), 'Task unassigned')
              .then(() => ctx.refresh());
          },
          { class: 'nd-menu-item', role: 'menuitem', dataset: { action: 'unreserve' } },
        ),
      );
    }
    menu = h(
      'div',
      {
        class: 'nd-menu',
        role: 'menu',
        aria: { label: 'Assign task to' },
        on: {
          keydown: (e) => {
            const list = [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
            const i = list.indexOf(document.activeElement as HTMLElement);
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              closeMenu();
              anchor.focus();
            } else if (e.key === 'ArrowDown' && list.length) {
              e.preventDefault();
              list[(i + 1) % list.length]?.focus();
            } else if (e.key === 'ArrowUp' && list.length) {
              e.preventDefault();
              list[(i - 1 + list.length) % list.length]?.focus();
            }
          },
        },
      },
      h('div', { class: 'nd-menu-title' }, 'Assign to'),
      items,
    );
    el.append(menu);
    const outside = (e: PointerEvent) => {
      if (menu && !menu.contains(e.target as Node) && !anchor.contains(e.target as Node)) closeMenu();
    };
    document.addEventListener('pointerdown', outside, true);
    offOutside = () => document.removeEventListener('pointerdown', outside, true);
    (menu.querySelector('[role="menuitem"]') as HTMLElement | null)?.focus();
  }

  function renderActions(): void {
    const t = model.task;
    const list = taskActions(model);
    const buttons: HTMLElement[] = [];
    for (const a of list) {
      switch (a) {
        case 'inspect':
          buttons.push(actionButton('Inspect', 'eye', inspect, { action: a, title: 'View task details' }));
          break;
        case 'changes':
          buttons.push(
            actionButton('View changes', 'file', openChanges, {
              action: a,
              title: 'View the diff of the agent’s changes',
            }),
          );
          break;
        case 'verify':
          buttons.push(
            actionButton('Review changes', 'check', () => openModal(ctx, { kind: 'verify', id: t.task_id }), {
              action: a,
              title: 'Review the changes and run checks',
            }),
          );
          break;
        case 'continue':
          buttons.push(
            actionButton(
              'Continue',
              'play',
              () =>
                ctx
                  .act(
                    'Couldn’t continue the task',
                    () => ctx.api.continueTask(t.task_id),
                    (r) =>
                      r.continued
                        ? 'The agent is continuing in the same session'
                        : (r.reason ?? 'The agent wasn’t continued'),
                  )
                  .then(() => ctx.refresh()),
              { action: a, busyLabel: 'Continuing…', title: 'Continue the agent in the same session' },
            ),
          );
          break;
        case 'rework':
          buttons.push(
            actionButton(
              'Request changes',
              'rework',
              () =>
                ctx
                  .act('Couldn’t request changes', () => ctx.api.taskAction(t.task_id, 'rework'), 'Changes requested')
                  .then(() => ctx.refresh()),
              { action: a, busyLabel: 'Sending…' },
            ),
          );
          break;
        case 'reassign': {
          // A task no agent holds yet is assigned; one an agent holds or waits for is reassigned.
          const held = Boolean(t.agent_key || t.reserved_for_agent_key);
          const b = actionButton(held ? 'Reassign' : 'Assign', 'swap', () => openMenu(b), {
            action: a,
            title: held ? 'Reassign the task to another agent' : 'Assign the task to an agent',
          });
          b.setAttribute('aria-haspopup', 'menu');
          buttons.push(b);
          break;
        }
        case 'recover':
          buttons.push(
            actionButton('Recover', 'rework', () => openModal(ctx, { kind: 'recover', id: t.task_id }), {
              action: a,
              title: 'Reassign the task or start it again. The work so far is kept.',
            }),
          );
          break;
        case 'integrate':
          buttons.push(
            actionButton(
              'Merge',
              'branch',
              () =>
                ctx
                  .act(
                    'Couldn’t merge the task into the goal branch',
                    () => ctx.api.integrate(t.task_id),
                    (r) => wordsFor(MERGE_WORDS, r.integration?.status ?? 'integrated'),
                  )
                  .then(() => ctx.refresh()),
              { action: a, busyLabel: 'Merging…', title: 'Merge the checked changes into the goal branch again' },
            ),
          );
          break;
        case 'cancel':
          buttons.push(
            actionButton(
              'Cancel task',
              'cross',
              async () => {
                await cancelTask(ctx, t);
              },
              { action: a, cls: 'nd-act-danger', busyLabel: 'Canceling…' },
            ),
          );
          break;
      }
    }
    replace(actions, buttons);
    if (menu && !list.includes('reassign')) closeMenu();
  }

  function renderBody(): void {
    const m = model;
    const t = m.task;
    // A value the central tables do not know is shown in sentence case, never with underscores.
    const kind = TASK_KIND[t.kind] ?? { label: humanize(t.kind), color: 'var(--color-slate-400)' };
    const priority = PRIORITY[t.priority]?.label ?? humanize(t.priority);
    const risk = RISK[t.risk_level]?.label ?? humanize(t.risk_level);

    const head = h(
      'div',
      { class: 'nd-head', dataset: { dragHandle: '' } },
      // The id is for whoever looks for it (a terminal, a report): the tooltip, and the inspector.
      h(
        'span',
        { class: 'pill nd-kind', title: `Task ${t.task_id}`, ref: (k) => setVar(k, '--nd-kind', kind.color) },
        kind.label,
      ),
      h('span', { class: 'spacer' }),
      badge(priority, PRIORITY_TONE[t.priority] ?? 'muted'),
      h('span', { class: `badge badge-${RISK_TONE[t.risk_level] ?? 'muted'} nd-risk` }, nodeIcon('shield', 10), risk),
    );

    const summary = h(
      'p',
      { class: ['nd-summary', t.status === 'CANCELLED' && 'nd-struck'], title: truncate(cleanText(t.summary), 1000) },
      truncate(cleanText(t.summary), 240),
    );

    const board = ctx.store.select('board');
    const agent = t.agent_key
      ? h('span', { class: 'nd-agent' }, nodeIcon('robot', 12), agentSpan(board, t.agent_key))
      : t.reserved_for_agent_key
        ? h(
            'span',
            { class: 'nd-agent muted' },
            nodeIcon('robot', 12),
            'For ',
            agentSpan(board, t.reserved_for_agent_key),
          )
        : h('span', { class: 'nd-agent muted' }, 'Unassigned');
    const meta = h('div', { class: 'nd-meta' }, agent);

    const write = t.scope?.write ?? [];
    const scope = write.length
      ? h(
          'div',
          { class: 'nd-scope' },
          h('span', { class: 'nd-label' }, 'Files it can change'),
          pills(write, 3, (g) => pill(scopeWords(g), everyFile(g) ? '' : 'mono', visible(g))),
        )
      : null;

    const criteria = t.acceptance_criteria.length
      ? h(
          'ul',
          { class: 'nd-criteria', aria: { label: 'Acceptance criteria' } },
          t.acceptance_criteria
            .slice(0, CRITERIA_SHOWN)
            .map((c) => h('li', { title: truncate(cleanText(c), 1000) }, truncate(cleanText(c), 140))),
          t.acceptance_criteria.length > CRITERIA_SHOWN
            ? h('li', { class: 'nd-more' }, `+${t.acceptance_criteria.length - CRITERIA_SHOWN} more`)
            : null,
        )
      : null;

    // Which note, by the rule the card's height is kept with (`taskCardNote`).
    let note: HTMLElement | null = null;
    const noteKind = taskCardNote(t);
    if (noteKind === 'delegation') {
      // The board's note. On a started task (held for its tool's quota, or on its way to the
      // worker that continues it) it says more than the error the task stopped with, and it is
      // not "Not started yet": that is said of a task that never ran (`waitNoteText`).
      // Shortened to keep the card's height; the whole note, with what to do at its end, on hover.
      const said = withAgentNames(
        ctx.store.select('board'),
        waitNoteText(t, cleanText(t.delegation_note ?? ''), hasStarted(t, m.run)),
      );
      note = h(
        'div',
        { class: 'nd-note nd-note-quiet', role: 'note', title: truncate(said, 1000) },
        truncate(said, 160),
      );
    } else if (noteKind === 'blocked') {
      note = h(
        'div',
        { class: 'nd-note', role: 'note' },
        h('span', { class: 'nd-note-label' }, t.waiting_reason === 'blocked' ? 'Needs input' : 'Waiting'),
        h('span', { class: 'nd-note-text' }, truncate(cleanText(t.waiting_note ?? ''), 400)),
      );
    }

    const badgeRow: HTMLElement[] = [];
    const checks = checksSummary(m.verification);
    if (checks) {
      const failed = m.verification?.status === 'FAILED';
      const tone: Tone = failed ? 'danger' : checks.run > 0 && checks.passed === checks.run ? 'good' : 'warn';
      badgeRow.push(
        badge(
          `${checks.passed} of ${checks.run} ${checks.run === 1 ? 'check' : 'checks'} passed`,
          tone,
          m.verification?.summary ?? undefined,
        ),
      );
    }
    for (const r of m.reservations.slice(0, 2)) {
      badgeRow.push(
        pill([nodeIcon('lock', 10), visible(r.pattern)], 'nd-reservation mono', `Reserved: ${visible(r.pattern)}`),
      );
    }
    if (m.reservations.length > 2) badgeRow.push(pill(`+${m.reservations.length - 2}`, 'nd-pill-more'));
    const conflict = conflictOf(m.integration);
    if (conflict) {
      badgeRow.push(
        badge(
          conflict === 'conflicted' ? `Merge conflict (${m.integration?.conflicts.length ?? 0})` : 'Merge failed',
          'danger',
          m.integration?.conflicts.map(visible).join('\n') || (m.integration?.summary ?? undefined),
        ),
      );
    }
    if (m.dropped) badgeRow.push(badge(`Dropped in plan v${m.proposedVersion ?? '?'}`, 'warn'));
    const badges = badgeRow.length ? h('div', { class: 'nd-badges' }, badgeRow) : null;

    replace(body, head, summary, meta, scope, criteria, note, badges);

    const ms = taskDuration(t, m.now, m.run?.ended_at ?? null);
    const stats = h(
      'div',
      { class: 'nd-stats' },
      h(
        'span',
        { title: 'Time from start until the agent handed in its work' },
        nodeIcon('hourglass', 11),
        ms === null ? '—' : duration(ms),
      ),
      h(
        'span',
        { class: 'nd-tools', title: TOOL_CALLS_TITLE },
        nodeIcon('terminal', 11),
        typeof t.tool_calls === 'number' ? plural(t.tool_calls, 'action') : '—',
      ),
      h('span', { title: 'Files changed' }, nodeIcon('file', 11), m.files === null ? '—' : plural(m.files, 'file')),
      // The figure is the card's door to the diff (review M9k); without an attempt there is none.
      m.run
        ? button(statText(m.stats), openChanges, {
            class: 'nd-lines nd-lines-door mono',
            title: 'Lines added and removed. Select to view changes.',
            dataset: { action: 'changes-figure' },
          })
        : h('span', { class: 'nd-lines mono', title: 'Lines added and removed' }, statText(m.stats)),
    );
    const reason =
      t.status === 'WAITING' && t.waiting_reason ? (WAITING_REASON[t.waiting_reason] ?? t.waiting_reason) : null;
    const bar = h(
      'div',
      { class: 'nd-status' },
      nodeIcon(statusIcon(t.status), 13),
      h('span', { class: 'nd-status-label' }, statusWords(t)),
      reason ? h('span', { class: 'nd-status-reason' }, `· ${reason}`) : null,
    );
    replace(foot, stats, bar);

    el.dataset.status = t.status;
    setVar(el, '--nd-status', statusColor(t.status));
    el.setAttribute('aria-label', `${statusWords(t)} task: ${truncate(cleanText(t.summary), 120)}`);
  }

  function render(force = false): void {
    const m = model;
    const ms = taskDuration(m.task, m.now, m.run?.ended_at ?? null);
    const print = fingerprint([
      m.task,
      // The name the card gives its agent changes when a second one of its product joins.
      agentName(ctx.store.select('board'), m.task.agent_key ?? m.task.reserved_for_agent_key),
      m.run?.run_id,
      m.run?.status,
      m.harness?.attach_mode,
      m.verification?.verification_id,
      m.verification?.status,
      m.verification?.checks.map((c) => c.status),
      m.integration?.integration_id,
      m.integration?.status,
      m.reservations.map((r) => r.pattern),
      m.stats,
      m.files,
      m.recoveryQuestion,
      m.dropped,
      m.proposedVersion,
      ms === null ? null : duration(ms),
    ]);
    toggleClass(el, 'nd-selected', m.selected);
    if (!force && print === printed) return;
    printed = print;
    renderBody();
    renderActions();
  }

  render(true);

  return {
    el,
    update(next) {
      model = next;
      render();
    },
    destroy() {
      closeMenu();
      el.remove();
    },
  };
}
