/**
 * The project's conversations (2026-12-05): the one changed last first, each with its title, its
 * last line, where it stands (working, waiting for you with how many decisions, queued, failed)
 * and a dot while it holds something unseen. Every row is a button, so the list is walked with Tab
 * and opened with Enter; rows are kept by id across re-reads, so the focused one keeps its focus.
 */
import type { ConversationSummary } from '@friday/protocol';
import { visible } from '../model/text.js';
import type { Component } from '../shell/context.js';
import { button, h, setText } from '../ui/dom.js';
import { cleanText, timeAgo, truncate } from '../ui/format.js';
import { icon } from '../ui/svg.js';
import type { ChatState } from './model.js';
import { conversationState, lastLine } from './words.js';

export interface ChatListOptions {
  onOpen: (id: string) => void;
  onNew: () => void;
  onRetry: () => void;
}

export interface ChatList extends Component {
  render(state: ChatState, now: number, projectName: string): void;
}

interface Row {
  el: HTMLLIElement;
  open: HTMLButtonElement;
  title: HTMLElement;
  time: HTMLElement;
  unread: HTMLElement;
  badge: HTMLElement;
  line: HTMLElement;
}

export function conversationTitle(c: Pick<ConversationSummary, 'title'>): string {
  return truncate(visible(cleanText(c.title)).replace(/\s+/g, ' ').trim(), 90) || 'Conversation';
}

export function chatList(opts: ChatListOptions): ChatList {
  const newBtn = button([icon('plus', 14), h('span', null, 'New conversation')], () => opts.onNew(), {
    class: 'btn ch-new',
    title: 'Start a new conversation in this project',
  });
  const heading = h('h2', { class: 'ch-side-title' }, 'Conversations');
  const list = h('ul', { class: 'ch-list', role: 'list', aria: { label: 'Conversations' } });
  const note = h('p', { class: 'ch-side-note muted' });
  const errorText = h('span', { class: 'ch-side-error-text' });
  const error = h(
    'div',
    { class: 'ch-side-error', role: 'alert', hidden: true },
    errorText,
    button('Try again', () => opts.onRetry(), { class: 'btn btn-ghost ch-retry' }),
  );
  const el = h(
    'aside',
    { class: ['ch-side', 'scroll'], aria: { label: 'Conversations' } },
    newBtn,
    heading,
    error,
    list,
    note,
  );
  const rows = new Map<string, Row>();

  function makeRow(c: ConversationSummary): Row {
    const title = h('span', { class: 'ch-row-title' });
    const time = h('span', { class: 'ch-row-time muted' });
    const unread = h('span', { class: 'ch-unread', hidden: true }, h('span', { class: 'visually-hidden' }, 'Unread. '));
    const badge = h('span', { class: 'ch-row-state', hidden: true });
    const line = h('span', { class: 'ch-row-line muted' });
    const open = button(
      [h('span', { class: 'ch-row-top' }, unread, title, time), h('span', { class: 'ch-row-sub' }, badge, line)],
      () => opts.onOpen(c.id),
      { class: 'ch-row' },
    );
    const el = h('li', { class: 'ch-item', dataset: { conversation: c.id } }, open);
    return { el, open, title, time, unread, badge, line };
  }

  function update(row: Row, c: ConversationSummary, current: boolean, now: number): void {
    setText(row.title, conversationTitle(c));
    setText(row.time, timeAgo(c.updated_at, now));
    row.unread.hidden = !c.unread;
    const state = conversationState(c);
    row.badge.hidden = !state.text;
    setText(row.badge, state.text);
    row.badge.dataset.tone = state.tone;
    row.el.dataset.state = c.state;
    setText(row.line, lastLine(c));
    row.el.classList.toggle('ch-item-open', current);
    if (current) row.open.setAttribute('aria-current', 'true');
    else row.open.removeAttribute('aria-current');
  }

  return {
    el,
    render(state, now, projectName) {
      setText(heading, projectName ? `Conversations in ${projectName}` : 'Conversations');
      const items = state.list ?? [];
      const keep = new Set(items.map((c) => c.id));
      for (const [id, row] of rows) {
        if (keep.has(id)) continue;
        row.el.remove();
        rows.delete(id);
      }
      items.forEach((c, index) => {
        let row = rows.get(c.id);
        if (!row) {
          row = makeRow(c);
          rows.set(c.id, row);
        }
        update(row, c, c.id === state.openId, now);
        // Moved only when out of place: moving the focused row would drop its focus.
        const at = list.children[index];
        if (at !== row.el) list.insertBefore(row.el, at ?? null);
      });
      list.hidden = items.length === 0;
      error.hidden = !state.listError;
      setText(errorText, state.listError ? `The conversations could not be read: ${state.listError}.` : '');
      note.hidden = items.length > 0 || !!state.listError;
      setText(
        note,
        state.list === null ? 'Reading the conversations…' : 'No conversations yet. Your first message starts one.',
      );
      if (state.openId === null) newBtn.setAttribute('aria-current', 'true');
      else newBtn.removeAttribute('aria-current');
    },
    destroy() {
      rows.clear();
      el.remove();
    },
  };
}
