/**
 * The Chat view (2026-12-05, docs/CHAT_PLAN.md, docs/ONBOARDING.md "Project chat and continuity"):
 * the project's conversations on the left, the open one as a timeline, and one reply box.
 *
 * A project opens here. With no conversation open the view is a greeting, a small picture and the
 * wide reply box under them; the first message makes the conversation, and the same box then
 * stands under its timeline. The data is `ChatModel`'s: read when the view shows, read again when
 * the event stream reports a change (`activity.chatEvents`), never while the view is hidden.
 *
 * What links here: `openConversation` (shell/context.ts) shows the Chat on a conversation from
 * anywhere; `openGoalConversation` (`links.ts`) does it for a goal, at that goal's message. The
 * header says where each tool stands in a few words ("Claude Code: idle", `hosts.ts`).
 */
import type { AgentProcess, ConversationTurn } from '@friday/protocol';
import { LINE_MODES, type LineMode } from '../dock/quick-prompt.js';
import { visible } from '../model/text.js';
import { plannerState } from '../panels/common.js';
import type { AppContext, Component } from '../shell/context.js';
import { h, replace, setText } from '../ui/dom.js';
import { cleanText, timeAgo, truncate } from '../ui/format.js';
import { chatArt } from './art.js';
import { chatComposer } from './composer.js';
import { hostLine, hostStatuses } from './hosts.js';
import { chatList, conversationTitle } from './list.js';
import { ChatModel, type ChatModelOptions } from './model.js';
import { ChatMemoryStore } from './state.js';
import { chatTimeline } from './timeline.js';
import { conversationState } from './words.js';

export { openGoalConversation } from './links.js';
export { ChatModel } from './model.js';
export { ChatMemoryStore, lastView, rememberView } from './state.js';

export interface ChatOptions extends ChatModelOptions {
  /** Where the per-project memory is kept (tests; default this page's `localStorage`). */
  storage?: Storage | null;
}

export interface ChatView extends Component {
  /** The view's data (tests, and whoever links here). */
  readonly model: ChatModel;
}

/** What "Make this change" and "Make a plan" send: the turn they act on carries the substance. */
const ACT_TEXT = { do: 'Make this change.', plan: 'Make a plan for this.' } as const;

/**
 * One example of each mode, for a project nobody has chatted in yet (2026-12-10). Each fits any
 * project: none names a file or a tool the project may not have.
 */
export const EXAMPLES: readonly { mode: LineMode; text: string }[] = [
  { mode: 'ask', text: 'Explain how this project is organized.' },
  { mode: 'do', text: 'Add a section to the README on how to run this project.' },
  { mode: 'plan', text: 'Add tests for the parts of the code that have none.' },
];

/** The processes Friday started are read again at most this often while the Chat shows. */
const HOSTS_READ_GAP_MS = 2000;

/**
 * The times said in words ("Started 12 s ago", a row's "3 min ago") are said again this often
 * while the Chat shows: nothing else draws them again while nothing changes (2026-12-06).
 */
export const TIMES_TICK_MS = 5000;

export function mountChat(ctx: AppContext, container: HTMLElement, opts: ChatOptions = {}): ChatView {
  const memory = new ChatMemoryStore(ctx.api.projectId, opts.storage);
  const model = new ChatModel(ctx.api, memory, opts);
  let destroyed = false;

  const showing = (): boolean =>
    ctx.store.select('ui').activeView === 'chat' &&
    (typeof document === 'undefined' || document.visibilityState !== 'hidden');

  async function stop(turn: ConversationTurn): Promise<void> {
    // The desktop app asks in its own dialog before running work is stopped; a browser asks here.
    if (!ctx.platform.desktop) {
      const ok = await ctx.confirm({
        title: 'Stop working on this message?',
        body: [
          `“${truncate(cleanText(turn.text), 160)}” will stop and won’t run again.`,
          'Its worktree and the changes made so far are kept. Queued messages start next.',
        ],
        confirmLabel: 'Stop',
        cancelLabel: 'Keep running',
        danger: true,
      });
      if (!ok) return;
    }
    await ctx.act('Couldn’t stop the task', () => model.cancel(turn.id));
  }

  const list = chatList({
    onOpen: (id) => model.open(id),
    onNew: () => {
      model.open(null);
      composer.focus();
    },
    onRetry: () => void model.refresh(),
  });

  const timeline = chatTimeline(ctx, {
    ...(opts.storage === undefined ? {} : { storage: opts.storage }),
    onStop: stop,
    onCancel: (turn) => ctx.act('Couldn’t cancel the message', () => model.cancel(turn.id)),
    // The same text, taken up the same way and about the same earlier turn, as a new message: the
    // old one stays as it ended. Without `from_turn`, "Make this change." would name no change.
    onRetry: (turn) =>
      ctx.act('Couldn’t resend the message', () =>
        model.send({
          text: turn.text,
          mode: turn.mode ?? 'ask',
          // A plan takes no choice of agent, model or effort: Friday refuses one.
          ...(turn.pick && turn.mode !== 'plan' ? { pick: turn.pick } : {}),
          ...(turn.from_turn ? { from_turn: turn.from_turn } : {}),
        }),
      ),
    onAct: (reply, mode) => {
      // Without someone to write the plan, the reply box says why and what can be done instead.
      if (mode === 'plan' && !plannerState(ctx.store.select('board')?.brain).ready) {
        composer.setMode('plan');
        composer.focus();
        return;
      }
      return ctx
        .act(
          mode === 'do' ? 'Couldn’t request the change' : 'Couldn’t request the plan',
          () => model.send({ text: ACT_TEXT[mode], mode, from_turn: reply.id }),
          mode === 'do'
            ? 'Sent. One agent is making this change.'
            : 'Sent. Friday is writing a plan for you to approve.',
        )
        .then((into) => {
          // A change asked for from an answer is followed by changes, as one typed in the box is.
          if (mode === 'do' && into && !destroyed && model.state.openId === into) composer.setMode('do');
        });
    },
    onRetryRead: () => void model.refresh(),
    onFocused: () => model.focused(),
  });

  const composer = chatComposer(ctx, {
    memory,
    send: (body) => model.send(body),
    onGoal: (goalId) => {
      void ctx.api
        .goalConversation(goalId)
        .then((r) => {
          if (!destroyed && r?.conversation_id) model.open(r.conversation_id);
        })
        .catch(() => {
          // The goal is on the board with its plan editor open; its conversation shows in the list.
        })
        .finally(() => void model.refresh());
    },
  });

  const title = h('h1', { class: 'ch-title' }, 'New chat');
  const sub = h('div', { class: 'ch-head-sub muted' });
  // Where each tool stands, in words ("Claude Code: idle", "Codex: available at 3:00 PM").
  const headStatus = h('ul', { class: 'ch-head-status', hidden: true, aria: { label: 'Agent status' } });
  const head = h('header', { class: 'ch-head' }, h('div', { class: 'ch-head-text' }, title, sub), headStatus);

  const emptySlot = h('div', { class: 'ch-empty-box' });
  // A project nobody has chatted in yet: one example of each mode. A click writes it in the box
  // with its mode selected, and sends nothing.
  const examples = h(
    'ul',
    { class: 'ch-examples', hidden: true, aria: { label: 'Examples' } },
    ...EXAMPLES.map((e) =>
      h(
        'li',
        null,
        h(
          'button',
          {
            class: 'ch-example',
            type: 'button',
            dataset: { mode: e.mode },
            title: 'Puts this in the message box. Nothing is sent until you press Send.',
            on: {
              click: () => {
                composer.fill(e.text, e.mode);
                renderExamples();
              },
            },
          },
          h('span', { class: 'ch-example-mode' }, LINE_MODES.find((m) => m.mode === e.mode)?.label ?? ''),
          h('span', { class: 'ch-example-text' }, e.text),
        ),
      ),
    ),
  );
  /** Shown for a first chat with an empty box: what is typed is never written over. */
  function renderExamples(): void {
    const state = model.state;
    examples.hidden = !(
      state.openId === null &&
      !model.settling &&
      state.list !== null &&
      state.list.length === 0 &&
      memory.draft(null).trim() === ''
    );
  }
  emptySlot.addEventListener('input', renderExamples);
  const empty = h(
    'div',
    { class: 'ch-empty' },
    chatArt(),
    h('h2', { class: 'ch-greeting' }, 'Ask about this project or describe a change.'),
    h(
      'p',
      { class: 'ch-greeting-sub muted' },
      'Ask only reads and answers. Do makes one change in an isolated copy of the project. Plan splits a goal into tasks you approve first.',
    ),
    emptySlot,
    examples,
  );
  const foot = h('div', { class: 'ch-foot' });
  const main = h(
    'section',
    { class: 'ch-main', aria: { label: 'Chat' } },
    head,
    h('div', { class: 'ch-body' }, timeline.el, empty),
    foot,
  );
  const el = h('div', { class: 'ch' }, list.el, main);
  container.append(el);

  /** The one reply box stands under the greeting, or under the timeline. */
  function place(slot: HTMLElement): void {
    if (composer.el.parentElement === slot) return;
    const had = composer.el.contains(document.activeElement);
    slot.append(composer.el);
    if (had) composer.focus();
  }

  /** The list and the line under the title: all that says a time in words, or where a conversation stands. */
  function renderTimes(): void {
    if (destroyed) return;
    const state = model.state;
    const now = ctx.now();
    const board = ctx.store.select('board');
    const project = board?.project.name ? truncate(visible(board.project.name), 60) : '';
    list.render(state, now, project);
    const summary = model.summary;
    const words = summary ? conversationState(summary).text : '';
    setText(sub, summary ? [`Started ${timeAgo(summary.created_at, now)}`, words].filter(Boolean).join(' · ') : '');
  }

  function render(): void {
    if (destroyed) return;
    const state = model.state;
    renderTimes();

    const isNew = state.openId === null;
    const settling = model.settling;
    composer.setConversation(state.openId);
    composer.render();
    place(isNew ? emptySlot : foot);
    empty.hidden = !isNew || settling;
    timeline.el.hidden = isNew;
    foot.hidden = isNew;
    head.hidden = isNew;
    renderExamples();
    el.dataset.state = settling ? 'settling' : isNew ? 'new' : 'open';

    const summary = model.summary;
    setText(title, summary ? conversationTitle(summary) : isNew ? 'New chat' : 'Chat');
    timeline.render(state);
  }

  // ---- where each tool stands, in the header

  let processes: AgentProcess[] | null = null;
  let hostsPrint = '';
  let hostsTimer: ReturnType<typeof setTimeout> | null = null;
  function renderHosts(): void {
    if (destroyed) return;
    const now = ctx.now();
    const board = ctx.store.select('board');
    const items = hostStatuses(board, processes, now);
    const print = JSON.stringify(items);
    if (print !== hostsPrint) {
      hostsPrint = print;
      headStatus.hidden = items.length === 0;
      replace(
        headStatus,
        items.map((s) =>
          h(
            'li',
            { class: 'ch-host', dataset: { host: s.host, tone: s.tone }, ...(s.detail ? { title: s.detail } : {}) },
            h('span', { class: 'ch-host-dot', aria: { hidden: 'true' } }),
            h('span', { class: 'ch-host-text' }, hostLine(s)),
          ),
        ),
      );
    }
    // A tool comes back at a time of day, which changes nothing on the board: looked at again then.
    if (hostsTimer) clearTimeout(hostsTimer);
    hostsTimer = null;
    const next = (board?.host_blocks ?? [])
      .map((b) => (b.kind === 'benched' && b.until ? Date.parse(b.until) : Number.NaN))
      .filter((t) => Number.isFinite(t) && t > now)
      .sort((a, b) => a - b)[0];
    if (next !== undefined) hostsTimer = setTimeout(renderHosts, Math.min(next - now + 50, 2_147_000_000));
  }

  // A tool Friday is starting has no agent on the board until it connects: the processes say so.
  let hostsReading = false;
  let hostsReadAt = 0;
  let hostsAgain: ReturnType<typeof setTimeout> | null = null;
  function readHosts(): void {
    if (destroyed || !wasShowing || hostsReading || hostsAgain) return;
    const wait = hostsReadAt + HOSTS_READ_GAP_MS - Date.now();
    if (wait > 0) {
      hostsAgain = setTimeout(() => {
        hostsAgain = null;
        readHosts();
      }, wait);
      return;
    }
    hostsReading = true;
    hostsReadAt = Date.now();
    void Promise.resolve()
      .then(() => ctx.api.agentProcesses())
      .then((r) => {
        if (destroyed) return;
        processes = Array.isArray(r?.processes) ? r.processes : null;
        renderHosts();
      })
      // Not read: the board's own agents still say who is ready and who rests.
      .catch(() => undefined)
      .finally(() => {
        hostsReading = false;
      });
  }

  // ---- the project's branch, for the line under the reply box

  // Only the detailed setup answer names the branch, and the daemon runs git a few times for it:
  // read once while this project is open (the first time the Chat shows), never on a render, and
  // in the background, so the box is usable before it comes. A read that failed is tried again
  // the next time the Chat shows.
  let branchAsked = false;
  let branchRead = false;
  function readBranch(): void {
    if (branchAsked || branchRead) return;
    branchAsked = true;
    void ctx.api
      .projectSetup(true)
      .then((setup) => {
        branchRead = true;
        if (!destroyed) composer.setBranch(setup?.workspace?.branch ?? null);
      })
      .catch(() => undefined)
      .finally(() => {
        branchAsked = false;
      });
  }

  // ---- what the view follows

  // A time said in words goes out of date by itself: said again on a slow tick, only while the
  // Chat shows (another view or a hidden window costs nothing).
  let timesTick: ReturnType<typeof setInterval> | null = null;
  function tickTimes(on: boolean): void {
    if (on && !timesTick) timesTick = setInterval(renderTimes, TIMES_TICK_MS);
    else if (!on && timesTick) {
      clearInterval(timesTick);
      timesTick = null;
    }
  }

  let wasShowing = false;
  function follow(): void {
    if (destroyed) return;
    const ui = ctx.store.select('ui');
    const request = ui.conversation;
    if (request) {
      // Taken once: the same link pressed again asks again.
      ctx.store.patch('ui', { conversation: null });
      model.open(request.id, request.turn ? request.turn : request.goal ? { goal: request.goal } : undefined);
    }
    const now = showing();
    const shown = now && !wasShowing;
    wasShowing = now;
    if (shown) {
      readBranch();
      readHosts();
      // Hidden for a while: the times it showed are old.
      renderTimes();
    }
    tickTimes(now);
    model.setVisible(now);
  }

  let chatEvents = ctx.store.select('activity').chatEvents ?? 0;
  const stops = [
    model.subscribe(render),
    ctx.store.subscribe('ui', follow),
    ctx.store.subscribe('board', () => {
      if (destroyed) return;
      render();
      timeline.renderBoard();
      renderHosts();
      readHosts();
    }),
    ctx.store.subscribe('activity', (activity) => {
      if (destroyed) return;
      const count = activity.chatEvents ?? 0;
      if (count !== chatEvents) {
        chatEvents = count;
        model.touch();
      }
      if (wasShowing) timeline.renderLive();
    }),
  ];
  const onVisibility = (): void => follow();
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);

  render();
  renderHosts();
  follow();

  return {
    el,
    model,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const stopFollowing of stops) stopFollowing();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      if (hostsTimer) clearTimeout(hostsTimer);
      if (hostsAgain) clearTimeout(hostsAgain);
      tickTimes(false);
      hostsTimer = null;
      hostsAgain = null;
      model.destroy();
      list.destroy();
      timeline.destroy();
      composer.destroy();
      el.remove();
    },
  };
}
