/**
 * The timeline of a conversation (2026-12-05): each message with its one reply under it, in the
 * order the messages were sent.
 *
 * - A **reply** says who wrote it (the agent, and its model when known) and is laid out for
 *   reading; file names in it open the person's own file. An agent's answer to a question (Ask)
 *   offers "Make this change" and "Make a plan", which send a Do or a Plan that acts on that
 *   answer (docs/ONBOARDING.md: "From Ask, show Make this change"). The reply of a Do or of a Plan
 *   offers neither: the change is made, or the plan is the reply.
 * - A **running** message shows where its work really stands, from the daemon's `TurnWork`: why it
 *   waits, the copy of the project it works in (branch and folder), the attempts, what the worker
 *   does right now (from the event stream, joined on the task), the checks, the changed files and
 *   the verification; and Stop. The worker's raw activity is folded away under "Show activity".
 *   A message that has its reply while its work goes on (the checks after an agent handed its
 *   result in, a rework, the tasks of an approved plan) shows the same, under the reply. Once the
 *   worker handed its work in, what it did last is no longer shown as what happens now, and work
 *   that only waits to be checked has no Stop: nothing of it runs (2026-12-06).
 * - An answered **question** whose checks found nothing shows no checks at all: it changed nothing.
 * - A **queued** message says so, with Cancel. A message that **failed** or was **stopped** says so
 *   in plain words, with "Retry", which sends the same text the same way as a new message.
 * - A switch of worker after a used-up quota is one line, derived from the attempt that took over.
 * - The **decisions** of a turn are the existing cards, found by id (`decisions.ts`).
 * - Work that was merged says so, with the branch it went into, from the board (2026-12-10): once
 *   the Merge entry is gone, something still has to say where the changes are.
 * - Under the last finished work that waits (to be checked, or merged) stands what the project can
 *   set up once to make that shorter next time (`setup-offer.ts`).
 * - A message whose goal is on the board offers **Show on Canvas**: the Canvas, with its task selected.
 *
 * Rows are kept by turn id. A row is built again only when its turn changed, and then its open
 * folds and its focused button are kept; the decision cards are never rebuilt with it.
 */
import type { ConversationTurn, TurnWork } from '@friday/protocol';
import { visible } from '../model/text.js';
import { checkName } from '../panels/check-details.js';
import { projectPath } from '../panels/common.js';
import { pushLine } from '../panels/push-action.js';
import { type AppContext, type Component, openDrawer } from '../shell/context.js';
import type { ActivityState, LogLine, ToolActivity } from '../store/state.js';
import { button, type Child, h, replace, setText } from '../ui/dom.js';
import { cleanText, truncate } from '../ui/format.js';
import { prose } from '../ui/prose.js';
import { icon } from '../ui/svg.js';
import { type DecisionSlot, decisionSlot } from './decisions.js';
import { type FileRef, linkFiles } from './files.js';
import { onCanvas, showOnCanvas } from './links.js';
import type { ChatState } from './model.js';
import { setupOffer } from './setup-offer.js';
import {
  agentName,
  asSentence,
  attemptLine,
  authorWords,
  changedWords,
  checkOutcome,
  clockTime,
  currentAttempt,
  endedWords,
  handedIn,
  QUEUED_WORDS,
  quietAnswer,
  quotaLines,
  runningWords,
  stepWords,
  stillAtWork,
  stoppable,
  verificationWords,
  workerByKey,
} from './words.js';

/** Names a worker of a message by the tool it runs on, the way the message's own lines name it. */
function workersOf(message: ConversationTurn | null): (agentKey: string) => string | null {
  return (key) => workerByKey(message?.work, key) ?? (message?.agent?.key === key ? agentName(message.agent) : null);
}

/** A handler that may take a moment: its button waits for it. */
type Handler<T extends unknown[]> = (...args: T) => unknown;

export interface TimelineOptions {
  /** Stop on a running message. */
  onStop: Handler<[ConversationTurn]>;
  /** Cancel on a queued message. */
  onCancel: Handler<[ConversationTurn]>;
  /** Try again on a message that ended without an answer. */
  onRetry: Handler<[ConversationTurn]>;
  /** "Make this change" (`do`) or "Make a plan" (`plan`) on an agent's answer to a question. */
  onAct: Handler<[ConversationTurn, 'do' | 'plan']>;
  /** Try again after the conversation could not be read. */
  onRetryRead: () => void;
  /** The turn a link asked for was brought into view. */
  onFocused: () => void;
  /** Where "Don’t show again" of the set-up offer is kept (tests; default this page's `localStorage`). */
  storage?: Storage | null;
}

export interface ChatTimeline extends Component {
  render(state: ChatState): void;
  /** The event stream showed something new: what the workers do right now. */
  renderLive(): void;
  /** The board changed: the decision cards. */
  renderBoard(): void;
}

/** The lines of raw activity kept under "Show activity". */
const RAW_LINES = 40;
/** The changed files listed before "and N more". */
const FILES_SHOWN = 12;
/** The files a worker touched lately, named beside what it does now. */
const TOUCHED_SHOWN = 3;

const MODE_WORD: Record<string, string> = { ask: 'Ask', do: 'Do', plan: 'Plan' };

interface Live {
  el: HTMLElement;
  step: HTMLElement;
  touched: HTMLElement;
  raw: HTMLDetailsElement;
  lines: HTMLElement;
  sig: string;
}

interface Row {
  key: string;
  el: HTMLLIElement;
  main: HTMLElement;
  decisions: DecisionSlot;
  /** "Merged into main.", once the board says the message's work is in the person's branch. */
  merged: HTMLElement;
  sig: string;
  message: ConversationTurn | null;
  live: Live | null;
  /** The folds the person opened, by name: kept when the row is built again. */
  open: Set<string>;
}

/** What the event stream showed of a turn's work since this page loaded, joined on its task. */
export function liveOf(
  activity: ActivityState,
  turn: Pick<ConversationTurn, 'task_id' | 'agent' | 'work'>,
): { current: ToolActivity | null; files: { path: string; at: number }[]; log: LogLine[] } {
  const taskId = turn.task_id;
  if (!taskId) return { current: null, files: [], log: [] };
  const agents = activity.agents;
  // The agent whose last tool was for this task; between two tools, the one the turn names.
  let key = Object.keys(agents).find((k) => agents[k]?.current?.taskId === taskId);
  const named = turn.agent?.key ?? currentAttempt(turn.work)?.agent_key ?? null;
  if (!key && named && agents[named]) key = named;
  const agent = key ? agents[key] : undefined;
  const current = agent?.current && agent.current.taskId === taskId ? agent.current : null;
  return { current, files: activity.files[taskId] ?? [], log: agent?.log.slice(-RAW_LINES) ?? [] };
}

export function chatTimeline(ctx: AppContext, opts: TimelineOptions): ChatTimeline {
  const noteText = h('span', { class: 'ch-note-text' });
  const noteRetry = button('Retry', () => opts.onRetryRead(), { class: 'btn btn-ghost ch-retry' });
  const note = h('div', { class: 'ch-note', hidden: true }, noteText, noteRetry);
  const list = h('ol', { class: 'ch-turns', aria: { label: 'Messages' } });
  const el = h('div', { class: ['ch-timeline', 'scroll'], tabIndex: -1 }, note, list);

  const rows = new Map<string, Row>();
  let shownConversation: string | null = null;
  let shownCount = 0;
  const offer = setupOffer(ctx, {
    ...(opts.storage === undefined ? {} : { storage: opts.storage }),
    onChange: () => placeOffer(),
  });
  const push = pushLine(ctx);

  const root = (): string | null => ctx.store.select('board')?.project.root ?? null;

  function openFile(ref: FileRef): void {
    const base = root();
    if (base) ctx.platform.openInEditor(projectPath(base, ref.path), ref.line);
  }

  /** A button whose handler may take a moment: it cannot be pressed twice meanwhile. */
  function act(label: Child, name: string, run: () => unknown, cls: string): HTMLButtonElement {
    const b = button(
      label,
      () => {
        if (b.disabled) return;
        b.disabled = true;
        void Promise.resolve()
          .then(run)
          .catch(() => undefined)
          .finally(() => {
            b.disabled = false;
          });
      },
      { class: cls, dataset: { act: name } },
    );
    return b;
  }

  function fold(row: Row, name: string, summary: string, ...children: Child[]): HTMLDetailsElement {
    const d = h(
      'details',
      { class: ['ch-fold', `ch-fold-${name}`] },
      h('summary', { class: 'ch-fold-summary' }, summary),
      ...children,
    );
    d.open = row.open.has(name);
    d.addEventListener('toggle', () => {
      if (d.open) row.open.add(name);
      else row.open.delete(name);
    });
    return d;
  }

  function messageView(turn: ConversationTurn, onBoard: boolean): HTMLElement {
    const now = ctx.now();
    const goalId = turn.goal_id;
    return h(
      'div',
      { class: 'ch-msg' },
      h(
        'div',
        { class: 'ch-meta' },
        h('span', { class: 'ch-who' }, 'You'),
        h('span', { class: 'muted' }, clockTime(turn.created_at, now)),
        turn.mode
          ? h('span', { class: 'ch-mode-tag', dataset: { mode: turn.mode } }, MODE_WORD[turn.mode] ?? '')
          : null,
        // The same work as the board shows it: its card, with who has it and what it depends on.
        goalId && onBoard
          ? button('Show on Canvas', () => showOnCanvas(ctx, { goalId, taskId: turn.task_id }), {
              class: 'ch-link ch-show-canvas',
              title: 'Show this on the Canvas with its task selected',
              dataset: { act: 'canvas' },
            })
          : null,
      ),
      h('div', { class: 'ch-msg-text' }, visible(turn.text)),
    );
  }

  function replyView(reply: ConversationTurn, message: ConversationTurn | null): HTMLElement {
    const who = authorWords(reply, ctx.store.select('board'));
    const body = prose(reply.text);
    linkFiles(body, { root: root(), workspace: message?.work?.workspace?.path ?? null }, openFile);
    // Only an answer describes something that could then be done: under the reply of a Do the
    // change is made already, and the reply of a Plan is the plan.
    const actions =
      reply.author === 'agent' && message?.mode === 'ask'
        ? h(
            'div',
            { class: 'ch-reply-actions' },
            act('Make this change', 'do', () => opts.onAct(reply, 'do'), 'btn ch-make-change'),
            act('Make a plan', 'plan', () => opts.onAct(reply, 'plan'), 'btn btn-ghost ch-make-plan'),
          )
        : null;
    return h(
      'div',
      { class: 'ch-reply', dataset: { author: reply.author, turn: reply.id } },
      h(
        'div',
        { class: 'ch-meta' },
        h('span', { class: 'ch-dot', aria: { hidden: 'true' } }),
        h('span', { class: 'ch-who' }, who.name),
        who.model ? h('span', { class: 'ch-model muted' }, who.model) : null,
        h('span', { class: 'muted' }, clockTime(reply.created_at, ctx.now())),
      ),
      h('div', { class: 'ch-reply-text' }, body),
      actions,
    );
  }

  /**
   * The facts of a message's work, the same whether it still runs or has ended. `quiet`: an
   * answered question with nothing to tell says only that a worker took over, when one did.
   */
  function workFacts(row: Row, turn: ConversationTurn, work: TurnWork, quiet = false): HTMLElement[] {
    const out: HTMLElement[] = [];
    for (const line of quotaLines(work.attempts)) {
      out.push(h('p', { class: 'ch-quota' }, icon('swap', 14), h('span', null, line)));
    }
    if (quiet) return out;
    const space = work.workspace;
    if (space && (space.branch || space.path)) {
      // Where it ran is said in one line; the branch and the folder are for someone who looks for
      // them (2026-12-10): a task's branch and a long path stood under every reply.
      out.push(
        fold(
          row,
          'space',
          space.removed
            ? 'Ran in a worktree, deleted since'
            : space.isolated
              ? 'Runs in a worktree'
              : 'Runs in the project folder',
          h(
            'ul',
            { class: 'ch-space' },
            space.branch
              ? h('li', null, icon('branch', 12), h('span', { class: 'mono' }, truncate(visible(space.branch), 120)))
              : null,
            space.path && !space.removed
              ? h(
                  'li',
                  null,
                  icon('file', 12),
                  h('span', { class: 'mono', title: visible(space.path) }, visible(space.path)),
                )
              : null,
          ),
        ),
      );
    }
    if (work.attempts.length > 1) {
      out.push(
        h(
          'ul',
          { class: 'ch-attempts' },
          work.attempts.map((a) => h('li', null, attemptLine(a, ctx.store.select('board')))),
        ),
      );
    }
    if (work.checks.length) {
      out.push(
        h(
          'ul',
          { class: 'ch-checks', aria: { label: 'Checks' } },
          work.checks.map((c) =>
            h(
              'li',
              { dataset: { outcome: c.outcome.toLowerCase() } },
              h('span', { class: 'ch-check-name' }, checkName(c.name)),
              h('span', { class: 'ch-check-outcome' }, checkOutcome(c.outcome)),
            ),
          ),
        ),
      );
    }
    const verification = verificationWords(work.verification);
    if (verification) {
      out.push(h('p', { class: 'ch-verification', dataset: { tone: verification.tone } }, verification.text));
    }
    if (work.changed_paths.length) {
      const taskId = turn.task_id;
      const shown = work.changed_paths.slice(0, FILES_SHOWN);
      const more = work.changed_paths.length - shown.length;
      out.push(
        fold(
          row,
          'files',
          changedWords(work.changed_paths),
          h(
            'ul',
            { class: 'ch-files' },
            shown.map((path) =>
              h(
                'li',
                null,
                taskId
                  ? button(visible(path), () => openDrawer(ctx, { kind: 'diff', id: taskId, path }), {
                      class: 'ch-file',
                      title: 'View changes in this file',
                    })
                  : h('span', { class: 'mono' }, visible(path)),
              ),
            ),
            more > 0 ? h('li', { class: 'muted' }, `and ${more} more`) : null,
          ),
        ),
      );
    }
    return out;
  }

  function liveView(row: Row): Live {
    const step = h('p', { class: 'ch-step', hidden: true });
    const touched = h('p', { class: 'ch-touched muted', hidden: true });
    const lines = h('div', { class: 'ch-raw-lines' });
    const raw = fold(row, 'raw', 'Show activity', lines);
    const el = h('div', { class: 'ch-live', hidden: true }, step, touched, raw);
    return { el, step, touched, raw, lines, sig: '' };
  }

  function renderLiveRow(row: Row): void {
    const live = row.live;
    const turn = row.message;
    if (!live || !turn) return;
    const { current, files, log } = liveOf(ctx.store.select('activity'), turn);
    const last = log[log.length - 1];
    const sig = `${current?.at ?? ''}|${current?.decision ?? ''}|${files[0]?.at ?? ''}|${files.length}|${last?.sequence ?? ''}|${log.length}`;
    if (sig === live.sig) return;
    live.sig = sig;
    live.step.hidden = !current;
    setText(live.step, current ? stepWords(current) : '');
    live.touched.hidden = files.length === 0;
    setText(
      live.touched,
      files.length
        ? `Recently changed: ${files
            .slice(0, TOUCHED_SHOWN)
            .map((f) => truncate(visible(cleanText(f.path)), 80))
            .join(', ')}${files.length > TOUCHED_SHOWN ? `, and ${files.length - TOUCHED_SHOWN} more` : ''}`
        : '',
    );
    live.raw.hidden = log.length === 0;
    replace(
      live.lines,
      log.map((l) => h('div', { class: ['ch-raw-line', `ch-raw-${l.stream}`] }, truncate(cleanText(l.text), 300))),
    );
    live.el.hidden = !current && files.length === 0 && log.length === 0;
  }

  function runningView(row: Row, turn: ConversationTurn, goalTasks: readonly string[] = []): HTMLElement {
    const words = runningWords(turn, goalTasks);
    // A worker that handed its work in no longer runs: what it did last is not what happens now.
    row.live = handedIn(turn.work) ? null : liveView(row);
    // Stop is for work that runs; work that only waits to be checked offers its check instead.
    const stop = stoppable(turn.work)
      ? act([icon('stop', 12), h('span', null, 'Stop')], 'stop', () => opts.onStop(turn), 'btn ch-stop')
      : null;
    return h(
      'section',
      { class: 'ch-work ch-work-running', dataset: { tone: words.tone }, aria: { label: 'Task details' } },
      h(
        'div',
        { class: 'ch-work-head' },
        h('span', { class: 'ch-pulse', aria: { hidden: 'true' } }),
        h('div', { class: 'ch-work-state', role: 'status' }, h('strong', null, words.headline)),
        h('span', { class: 'spacer' }),
        stop,
      ),
      words.detail ? h('p', { class: 'ch-work-detail' }, words.detail) : null,
      row.live?.el ?? null,
      turn.work ? workFacts(row, turn, turn.work) : null,
    );
  }

  function build(
    row: Row,
    message: ConversationTurn | null,
    reply: ConversationTurn | null,
    onBoard: boolean,
    goalTasks: readonly string[],
  ): void {
    const focused = document.activeElement;
    const focusedAct =
      focused instanceof HTMLElement && row.main.contains(focused) ? (focused.dataset.act ?? null) : null;
    row.live = null;
    const parts: Child[] = [];
    if (message) {
      parts.push(messageView(message, onBoard));
      if (message.status === 'queued') {
        parts.push(
          h(
            'div',
            { class: 'ch-queued' },
            h('span', { class: 'ch-queued-text' }, QUEUED_WORDS),
            act('Cancel', 'cancel', () => opts.onCancel(message), 'btn btn-ghost ch-cancel'),
          ),
        );
      }
      if (message.status === 'running') parts.push(runningView(row, message));
    }
    if (reply) parts.push(replyView(reply, message));
    // It has its reply and its work goes on (the checks, a rework, the tasks of an approved plan):
    // where that stands, with Stop while something runs, under the reply.
    if (message && stillAtWork(message, goalTasks)) parts.push(runningView(row, message, goalTasks));
    else if (message && message.status !== 'running' && message.status !== 'queued' && message.work) {
      const facts = workFacts(row, message, message.work, quietAnswer(message));
      if (facts.length) {
        parts.push(h('section', { class: 'ch-work', aria: { label: 'Task details' } }, facts));
      }
    }
    if (message && (message.status === 'failed' || message.status === 'cancelled')) {
      parts.push(
        h(
          'div',
          { class: 'ch-ended', dataset: { status: message.status } },
          h('span', { class: 'ch-ended-text' }, endedWords(message)),
          act('Retry', 'retry', () => opts.onRetry(message), 'btn ch-try-again'),
        ),
      );
    }
    replace(row.main, ...parts);
    if (focusedAct) row.main.querySelector<HTMLElement>(`[data-act="${focusedAct}"]`)?.focus();
    renderLiveRow(row);
  }

  function makeRow(key: string): Row {
    const main = h('div', { class: 'ch-turn-main' });
    const decisions = decisionSlot(ctx);
    const merged = h('p', { class: 'ch-merged', hidden: true, role: 'status' });
    const el = h('li', { class: 'ch-turn', tabIndex: -1, dataset: { turn: key } }, main, decisions.el, merged);
    return { key, el, main, decisions, merged, sig: '', message: null, live: null, open: new Set() };
  }

  /** Says where a message's finished work went, from the board: nothing until it is merged. */
  function syncMerged(row: Row): void {
    const goalId = row.message?.mode === 'ask' ? null : row.message?.goal_id;
    const into = goalId ? ctx.store.select('board')?.goal_landing?.[goalId]?.landed?.into : null;
    const text = typeof into === 'string' && into ? `Merged into ${truncate(visible(into), 120)}.` : '';
    row.merged.hidden = !text;
    if (row.merged.dataset.text === text) return;
    row.merged.dataset.text = text;
    replace(row.merged, text ? [icon('check', 14), h('span', null, text)] : null);
  }

  /** The keys of the rows, in the order they are shown. */
  let order: string[] = [];

  /**
   * The set-up offer stands under the last finished work that waits for the person, once: three
   * results waiting to be merged do not offer the same thing three times.
   */
  function placeOffer(): void {
    let host: Row | null = null;
    for (const key of order) {
      const row = rows.get(key);
      if (row?.decisions.hasResult()) host = row;
    }
    if (host && offer.sync()) {
      if (offer.el.parentElement !== host.el) host.el.append(offer.el);
    } else offer.el.remove();
  }

  /**
   * Whether the branch is pushed stands under the last merged work, once (2026-12-10): it is the
   * folder's branch that is pushed, not one message's work. Read again when another merge shows.
   */
  function placePush(): void {
    let host: Row | null = null;
    const merges: string[] = [];
    for (const key of order) {
      const row = rows.get(key);
      if (!row || row.merged.hidden) continue;
      host = row;
      merges.push(`${key}:${row.merged.dataset.text ?? ''}`);
    }
    if (!host) {
      push.el.remove();
      return;
    }
    if (push.el.previousElementSibling !== host.merged) host.merged.after(push.el);
    push.sync(merges.join('|'));
  }

  function renderTurns(turns: readonly ConversationTurn[]): void {
    const ordered = [...turns].sort((a, b) => a.position - b.position);
    const messages = new Set(ordered.filter((t) => t.kind === 'message').map((t) => t.id));
    const replies = new Map<string, ConversationTurn>();
    for (const t of ordered)
      if (t.kind === 'reply' && t.reply_to && messages.has(t.reply_to)) replies.set(t.reply_to, t);
    // A reply stands under its message, wherever its own position is; one without a message stands alone.
    const items = ordered
      .filter((t) => t.kind === 'message' || !t.reply_to || !messages.has(t.reply_to))
      .map((t) =>
        t.kind === 'message'
          ? { key: t.id, message: t, reply: replies.get(t.id) ?? null }
          : { key: t.id, message: null, reply: t },
      );

    const keep = new Set(items.map((i) => i.key));
    for (const [key, row] of rows) {
      if (keep.has(key)) continue;
      row.decisions.destroy();
      row.el.remove();
      rows.delete(key);
    }
    const base = root();
    const board = ctx.store.select('board');
    items.forEach((item, index) => {
      let row = rows.get(item.key);
      if (!row) {
        row = makeRow(item.key);
        rows.set(item.key, row);
      }
      const onBoard = onCanvas(board, item.message?.goal_id);
      // A plan of several tasks: whether they are worked on is the board's to say.
      const planGoal = item.message?.mode === 'plan' ? item.message.goal_id : null;
      const goalTasks = planGoal ? (board?.tasks ?? []).filter((t) => t.goal_id === planGoal).map((t) => t.status) : [];
      const sig = JSON.stringify([item.message, item.reply, base, onBoard, goalTasks]);
      row.message = item.message;
      row.el.dataset.status = (item.message ?? item.reply)?.status ?? '';
      if (sig !== row.sig) {
        row.sig = sig;
        build(row, item.message, item.reply, onBoard, goalTasks);
      }
      row.decisions.sync(item.message?.work?.decisions ?? [], workersOf(item.message));
      syncMerged(row);
      const at = list.children[index];
      if (at !== row.el) list.insertBefore(row.el, at ?? null);
    });
    order = items.map((i) => i.key);
    placeOffer();
    placePush();
  }

  return {
    el,
    render(state) {
      const detail = state.detail;
      const reading = state.openId !== null && !detail && !state.detailError;
      note.hidden = !reading && !state.detailError;
      note.dataset.kind = state.detailError ? 'error' : 'reading';
      if (state.detailError) note.setAttribute('role', 'alert');
      else note.removeAttribute('role');
      noteRetry.hidden = !state.detailError;
      setText(
        noteText,
        state.detailError
          ? `Couldn’t load this chat. ${asSentence(state.detailError)}${detail ? ' What you see may be out of date.' : ''}`
          : reading
            ? 'Loading chat…'
            : '',
      );
      renderTurns(detail?.turns ?? []);

      const count = detail?.turns.length ?? 0;
      // A conversation that was just opened, or that grew, is shown at its end.
      if (state.openId !== shownConversation || count > shownCount) el.scrollTop = el.scrollHeight;
      shownConversation = state.openId;
      shownCount = count;

      if (state.focusTurn && detail) {
        const wanted = state.focusTurn;
        const target =
          rows.get(wanted)?.el ?? el.querySelector<HTMLElement>(`[data-turn="${wanted.replace(/[^\w-]/g, '')}"]`);
        if (target) {
          target.scrollIntoView?.({ block: 'center' });
          target.closest<HTMLElement>('.ch-turn')?.focus({ preventScroll: true });
        }
        opts.onFocused();
      }
    },
    renderLive() {
      for (const row of rows.values()) renderLiveRow(row);
    },
    renderBoard() {
      for (const row of rows.values()) {
        row.decisions.sync(row.message?.work?.decisions ?? [], workersOf(row.message));
        syncMerged(row);
      }
      placeOffer();
      placePush();
    },
    destroy() {
      offer.destroy();
      push.destroy();
      for (const row of rows.values()) row.decisions.destroy();
      rows.clear();
      el.remove();
    },
  };
}
