/**
 * The Chat's data (2026-12-05): the project's conversations and the one that is open, read from
 * the daemon's conversation routes. Conversations are not part of the snapshot, so this model reads
 * them itself and reads them again when the event stream reports something they are drawn from
 * (`touch`, debounced: 250 ms after the last event, at least once a second while events keep coming).
 *
 * Rules it keeps:
 * - While the Chat is not showing nothing is read: events only mark it stale, and it reads once it
 *   shows again.
 * - A read that fails keeps what was shown and says so, with a way to try again; the next event
 *   tries again by itself.
 * - An answer for a conversation the person has left is dropped, so an old conversation never
 *   appears under another one's name.
 * - The open conversation is marked read once it is showing.
 * - While something it shows can change with time alone, with no event to say so, it reads again
 *   a minute after its last read (`changesWithTime`): handed-in work Friday was to check becomes
 *   the person's to check after a minute (the daemon's `CHECK_STUCK_MS`), and nothing is emitted
 *   when that minute is up (2026-12-06).
 */
import type { ConversationDetail, ConversationSummary, ConversationTurn } from '@friday/protocol';
import type { FridayApi, TurnSend } from '../api/client.js';
import { ApiError } from '../platform/transport.js';
import { errorDetail } from '../shell/act.js';
import type { ConversationPlace } from '../shell/context.js';
import type { ChatMemoryStore } from './state.js';

export interface ChatState {
  /** The conversations, the one changed last first; null until the first read. */
  list: ConversationSummary[] | null;
  /** Why the last read of the list failed; null when it worked. */
  listError: string | null;
  /** The open conversation; null is a new one, not made yet. */
  openId: string | null;
  /** The open conversation as last read; null while it is read for the first time. */
  detail: ConversationDetail | null;
  detailError: string | null;
  /** A message is on its way to Friday. */
  sending: boolean;
  /** A turn to bring into view once it is drawn (a link from elsewhere). */
  focusTurn: string | null;
  /** A goal whose message is to be brought into view, until the conversation read says which turn that is. */
  focusGoal: string | null;
}

export interface ChatModelOptions {
  debounceMs?: number;
  maxWaitMs?: number;
  /** How long after a read to read again while something shown changes with time alone. */
  timeReadMs?: number;
}

/**
 * How long Friday checks handed-in work by itself before it is the person's to check: the daemon's
 * `CHECK_STUCK_MS`, and the board's "Work to check" (`VERIFY_STUCK_MS`).
 */
export const TIME_READ_MS = 60_000;

/**
 * Whether what the Chat shows can change with time alone, with no event to say so: handed-in work
 * that waits for a check nobody has asked the person for yet (Friday was to check it, and may not:
 * it is paused, or its check never started), or a conversation that says "Working", whose work may
 * be such work. After a minute the daemon calls it the person's to check, and emits nothing then.
 */
export function changesWithTime(state: Pick<ChatState, 'list' | 'detail'>): boolean {
  const handedIn = (state.detail?.turns ?? []).some((t) => {
    const w = t.kind === 'message' ? t.work : null;
    if (!w || w.decisions.some((d) => d.kind === 'check')) return false;
    // A plan of several tasks names no task of its own: its work is pending while one is checked.
    return w.task_status === 'READY_FOR_VERIFICATION' || (!w.task_status && w.verification === 'pending');
  });
  return handedIn || (state.list ?? []).some((c) => c.state === 'working');
}

type Listener = (state: ChatState) => void;

function byNewest(a: ConversationSummary, b: ConversationSummary): number {
  return (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0);
}

function gone(e: unknown): boolean {
  return e instanceof ApiError && e.status === 404;
}

/** The message a goal was made from, in a conversation's turns; null when it holds none for that goal. */
export function turnOfGoal(turns: readonly ConversationTurn[], goalId: string): string | null {
  return turns.find((t) => t.kind === 'message' && t.goal_id === goalId)?.id ?? null;
}

export class ChatModel {
  readonly #debounceMs: number;
  readonly #maxWaitMs: number;
  readonly #timeReadMs: number;
  #state: ChatState;
  readonly #listeners = new Set<Listener>();
  #visible = false;
  /** Something changed, or nothing was read yet: the next time the Chat shows, it reads. */
  #stale = true;
  /** The first good read of the list chose what to open. */
  #restored = false;
  #reading: Promise<void> | null = null;
  #readAgain = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #firstPendingAt = 0;
  /** The read a minute on, while something shown changes with time alone (`changesWithTime`). */
  #timeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Per conversation: the position being reported as read, or reported without the daemon taking it. */
  readonly #marked = new Map<string, number>();
  #destroyed = false;

  constructor(
    private readonly api: FridayApi,
    private readonly memory: ChatMemoryStore,
    opts: ChatModelOptions = {},
  ) {
    this.#debounceMs = opts.debounceMs ?? 250;
    this.#maxWaitMs = opts.maxWaitMs ?? 1000;
    this.#timeReadMs = opts.timeReadMs ?? TIME_READ_MS;
    this.#state = {
      list: null,
      listError: null,
      // The conversation that was open the last time, on this computer, in this project.
      openId: memory.open,
      detail: null,
      detailError: null,
      sending: false,
      focusTurn: null,
      focusGoal: null,
    };
    this.#restored = memory.open !== null;
  }

  get state(): ChatState {
    return this.#state;
  }

  /** The open conversation's summary: from what was read of it, else from the list. */
  get summary(): ConversationSummary | null {
    const { openId, detail, list } = this.#state;
    if (!openId) return null;
    return detail?.conversation ?? list?.find((c) => c.id === openId) ?? null;
  }

  /**
   * Nothing was read yet and nothing was chosen: which conversation opens is not known. The Chat
   * shows neither the greeting nor a conversation until then, so it does not flash one for the other.
   */
  get settling(): boolean {
    return !this.#restored && this.#state.list === null && this.#state.listError === null;
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #set(changes: Partial<ChatState>): void {
    if (this.#destroyed) return;
    this.#state = { ...this.#state, ...changes };
    for (const listener of [...this.#listeners]) listener(this.#state);
  }

  /** The Chat shows, or no longer does (another view, a hidden window). */
  setVisible(visible: boolean): void {
    if (this.#destroyed || visible === this.#visible) return;
    this.#visible = visible;
    if (!visible) {
      // What was pending is read when the Chat shows again.
      if (this.#timer) {
        clearTimeout(this.#timer);
        this.#timer = null;
        this.#firstPendingAt = 0;
        this.#stale = true;
      }
      if (this.#timeTimer) {
        clearTimeout(this.#timeTimer);
        this.#timeTimer = null;
        this.#stale = true;
      }
      return;
    }
    if (this.#stale) void this.refresh();
    else this.#markRead();
  }

  /** The event stream reported something a conversation is drawn from. */
  touch(): void {
    if (this.#destroyed) return;
    if (!this.#visible) {
      this.#stale = true;
      return;
    }
    const now = Date.now();
    if (!this.#firstPendingAt) this.#firstPendingAt = now;
    if (this.#timer) clearTimeout(this.#timer);
    const wait = Math.max(0, Math.min(this.#debounceMs, this.#firstPendingAt + this.#maxWaitMs - now));
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#firstPendingAt = 0;
      void this.refresh();
    }, wait);
  }

  /** Reads the list and the open conversation now; one read at a time, and once more when asked meanwhile. */
  refresh(): Promise<void> {
    if (this.#destroyed) return Promise.resolve();
    if (this.#reading) {
      this.#readAgain = true;
      return this.#reading;
    }
    this.#stale = false;
    this.#reading = this.#read().finally(() => {
      this.#reading = null;
      if (this.#readAgain) {
        this.#readAgain = false;
        if (!this.#destroyed) void this.refresh();
      } else this.#readLater();
    });
    return this.#reading;
  }

  /** One read a minute on, while the Chat shows something that changes with time alone; none else. */
  #readLater(): void {
    if (this.#timeTimer) clearTimeout(this.#timeTimer);
    this.#timeTimer = null;
    if (this.#destroyed || !this.#visible || !changesWithTime(this.#state)) return;
    this.#timeTimer = setTimeout(() => {
      this.#timeTimer = null;
      void this.refresh();
    }, this.#timeReadMs);
  }

  async #read(): Promise<void> {
    const openId = this.#state.openId;
    const [list, detail] = await Promise.allSettled([
      this.api.conversations(),
      openId ? this.api.conversation(openId) : Promise.resolve(null),
    ]);
    if (this.#destroyed) return;

    if (list.status === 'fulfilled') {
      const rows = Array.isArray(list.value?.conversations) ? [...list.value.conversations].sort(byNewest) : [];
      this.#set({ list: rows, listError: null });
    } else {
      this.#stale = true;
      this.#set({ listError: errorDetail(list.reason) });
    }

    if (openId) this.#take(openId, detail);

    // The list could not be read and no conversation is open: the greeting and its reply box are in
    // front of the person. That is where they are now; a later read that works does not open
    // another conversation under what they type.
    if (!this.#restored && list.status === 'rejected') this.#restored = true;

    // The first time: with nothing remembered, the conversation changed last is the one to go on with.
    if (!this.#restored && list.status === 'fulfilled') {
      this.#restored = true;
      const newest = this.#state.list?.[0];
      if (this.#state.openId === null && newest) {
        this.memory.setOpen(newest.id);
        this.#set({ openId: newest.id, detail: null, detailError: null, focusTurn: null, focusGoal: null });
        // Only the conversation is read: the list was read a moment ago.
        const [first] = await Promise.allSettled([this.api.conversation(newest.id)]);
        if (this.#destroyed) return;
        this.#take(newest.id, first);
      }
    }
  }

  /** Lays what was read of a conversation over the state, when that conversation is still the open one. */
  #take(openId: string, detail: PromiseSettledResult<ConversationDetail | null>): void {
    // The person opened another conversation while this one was read: its own read follows.
    if (this.#state.openId !== openId) return;
    if (detail.status === 'fulfilled' && detail.value?.conversation && Array.isArray(detail.value.turns)) {
      // A link to a goal: its message is the turn to show. A goal this conversation does not hold
      // is not waited for: the conversation shows at its end.
      const aimed = this.#state.focusGoal ? turnOfGoal(detail.value.turns, this.#state.focusGoal) : null;
      this.#set({
        detail: detail.value,
        detailError: null,
        ...(this.#state.focusGoal ? { focusGoal: null, ...(aimed ? { focusTurn: aimed } : {}) } : {}),
      });
      this.#markRead();
    } else if (detail.status === 'rejected' && gone(detail.reason)) {
      // The conversation no longer exists (another project's id, a state that was reset).
      this.memory.setOpen(null);
      this.#restored = false;
      this.#set({ openId: null, detail: null, detailError: null, focusTurn: null, focusGoal: null });
    } else {
      this.#stale = true;
      this.#set({
        detailError: detail.status === 'rejected' ? errorDetail(detail.reason) : 'Friday didn’t return the chat',
      });
    }
  }

  /**
   * Opens a conversation (null: a new one). What was read of another one is dropped at once. `at`
   * is where to look in it: a turn by its id, or the goal whose message it is (a link from the
   * board, which knows the goal and not the turn).
   */
  open(id: string | null, at?: ConversationPlace): void {
    if (this.#destroyed) return;
    this.#restored = true;
    const place = typeof at === 'string' ? { turn: at } : (at ?? {});
    if (id === this.#state.openId) {
      if (place.turn) this.#set({ focusTurn: place.turn, focusGoal: null });
      else if (place.goal && id) {
        const detail = this.#state.detail;
        const known = detail ? turnOfGoal(detail.turns, place.goal) : null;
        if (known) this.#set({ focusTurn: known, focusGoal: null });
        else {
          // Not in what was read (a message sent a moment ago, or nothing read yet): the next read says.
          this.#set({ focusGoal: place.goal });
          if (this.#visible) void this.refresh();
          else this.#stale = true;
        }
      }
      return;
    }
    this.memory.setOpen(id);
    this.#set({
      openId: id,
      detail: null,
      detailError: null,
      focusTurn: place.turn ?? null,
      focusGoal: id && !place.turn ? (place.goal ?? null) : null,
    });
    if (id && this.#visible) void this.refresh();
    else if (id) this.#stale = true;
  }

  /** The turn asked for was brought into view. */
  focused(): void {
    if (this.#state.focusTurn) this.#set({ focusTurn: null });
  }

  /**
   * Sends a message: into the open conversation, or as the first message of a new one, which then
   * is the open one. Rejects with the daemon's error; nothing is changed then. Resolves with the
   * conversation the message went into (null when the daemon named none).
   */
  async send(body: TurnSend): Promise<string | null> {
    let id = this.#state.openId;
    this.#set({ sending: true });
    try {
      if (id === null) {
        const r = await this.api.createConversation(body);
        if (r?.conversation?.id) {
          id = r.conversation.id;
          const list = [r.conversation, ...(this.#state.list ?? []).filter((c) => c.id !== r.conversation.id)];
          // Still on the new conversation: it becomes the open one. Elsewhere: it is in the list.
          if (this.#state.openId === null) {
            // What was typed while the first message was on its way belongs to the conversation
            // that message made: it is that conversation's draft, so the reply box keeps showing it.
            const typed = this.memory.draft(null);
            if (typed.trim() && typed.trim() !== body.text.trim()) this.memory.setDraft(r.conversation.id, typed);
            this.memory.setDraft(null, '');
            this.memory.setOpen(r.conversation.id);
            this.#restored = true;
            this.#set({
              list,
              openId: r.conversation.id,
              detail: { conversation: r.conversation, turns: r.turn ? [r.turn] : [] },
              detailError: null,
            });
          } else this.#set({ list });
        }
      } else {
        const r = await this.api.sendTurn(id, body);
        this.#put(id, r?.turn);
      }
    } finally {
      this.#set({ sending: false });
    }
    void this.refresh();
    return id;
  }

  /** Takes a queued message out of its line, or stops a running one. Rejects with the daemon's error. */
  async cancel(turnId: string): Promise<void> {
    const id = this.#state.openId;
    if (!id) return;
    const r = await this.api.cancelTurn(id, turnId);
    this.#put(id, r?.turn);
    void this.refresh();
  }

  /** Lays a turn the daemon just answered with over the open conversation, until the next read. */
  #put(conversationId: string, turn: ConversationTurn | null | undefined): void {
    const detail = this.#state.detail;
    if (!turn?.id || this.#state.openId !== conversationId || !detail) return;
    const known = detail.turns.some((t) => t.id === turn.id);
    const turns = known ? detail.turns.map((t) => (t.id === turn.id ? turn : t)) : [...detail.turns, turn];
    this.#set({ detail: { ...detail, turns } });
  }

  /** Says the open conversation was seen while it is showing: once for each time it is unread at a position. */
  #markRead(): void {
    const detail = this.#state.detail;
    if (!this.#visible || !detail || detail.conversation.id !== this.#state.openId) return;
    if (!detail.conversation.unread) return;
    const id = detail.conversation.id;
    const position = detail.turns.reduce((max, t) => Math.max(max, t.position), 0);
    if (this.#marked.get(id) === position) return;
    this.#marked.set(id, position);
    void this.api
      .markConversationRead(id, position)
      .then((r) => {
        const read = r?.conversation;
        if (!read?.id) return;
        // Recorded. A reply written again after rework is unread again at this very position, and
        // is then reported again. While the answer itself still says unread, the same position is
        // not sent over and over.
        if (!read.unread && this.#marked.get(id) === position) this.#marked.delete(id);
        const current = this.#state.detail;
        const list = this.#state.list;
        this.#set({
          ...(list ? { list: list.map((c) => (c.id === read.id ? read : c)) } : {}),
          ...(current && current.conversation.id === read.id ? { detail: { ...current, conversation: read } } : {}),
        });
      })
      .catch(() => {
        // Not recorded: the next read of the conversation says it is unread, and this is tried again.
        this.#marked.delete(id);
      });
  }

  destroy(): void {
    this.#destroyed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#timeTimer) clearTimeout(this.#timeTimer);
    this.#timeTimer = null;
    this.#listeners.clear();
  }
}
