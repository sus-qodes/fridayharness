/**
 * What the Chat remembers on this computer, per project (2026-12-05): the conversation that was
 * open, what was typed and not sent in each conversation, and the view used last (Chat or Canvas).
 *
 * It is kept under a key that holds the project's id, not in the preferences: in the desktop app
 * every project shares one page origin and one copy of the preferences, so a draft or an open
 * conversation stored there would show up in the next project (`store/prefs.ts`).
 *
 * Everything read back is checked as if a stranger wrote it: ids by their form, drafts by length.
 */
import type { WorkView } from '../store/state.js';

/**
 * The most characters a message to the Chat may have. The same number as the protocol's
 * `TURN_TEXT_MAX` (a test holds the two equal); it is kept here because the page may take only
 * types from `@friday/protocol`: a value from it brings zod into the page, and zod's start-up check
 * is blocked by the page's script policy, which logs an error on every load (2026-12-06).
 */
export const TURN_TEXT_MAX = 4000;

/** The draft of a conversation that does not exist yet. */
export const NEW_CONVERSATION = 'new';

/** At most this many drafts are kept; the ones written longest ago go first. */
const DRAFTS_MAX = 40;

const ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface ChatMemory {
  /** The conversation that was open; null for none (a new one). */
  open: string | null;
  /** Text typed and not sent, by conversation id (`NEW_CONVERSATION` for one not made yet). */
  drafts: Record<string, string>;
  /** The work view used last; null when the project was never opened here. */
  view: WorkView | null;
}

export function chatKey(projectId: string): string {
  return `friday.chat.${projectId}`;
}

function storageOf(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    // A page that may not use storage keeps the Chat's memory for as long as it is open.
    return null;
  }
}

const EMPTY: ChatMemory = { open: null, drafts: {}, view: null };

/** Reads what is stored for a project; anything that is not of the expected form is left out. */
export function readChatMemory(projectId: string, storage?: Storage | null): ChatMemory {
  const store = storageOf(storage);
  if (!store || !ID.test(projectId)) return { ...EMPTY, drafts: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(store.getItem(chatKey(projectId)) ?? 'null');
  } catch {
    return { ...EMPTY, drafts: {} };
  }
  if (!raw || typeof raw !== 'object') return { ...EMPTY, drafts: {} };
  const r = raw as Record<string, unknown>;
  const drafts: Record<string, string> = {};
  if (r.drafts && typeof r.drafts === 'object' && !Array.isArray(r.drafts)) {
    for (const [key, text] of Object.entries(r.drafts as Record<string, unknown>).slice(-DRAFTS_MAX)) {
      if (!ID.test(key) || typeof text !== 'string' || !text) continue;
      drafts[key] = Array.from(text).slice(0, TURN_TEXT_MAX).join('');
    }
  }
  return {
    open: typeof r.open === 'string' && ID.test(r.open) ? r.open : null,
    drafts,
    view: r.view === 'chat' || r.view === 'canvas' ? r.view : null,
  };
}

/**
 * One project's memory. Every change is laid over what is stored at that moment, not over what
 * this object read earlier: the shell records the view through its own copy, and neither may undo
 * the other's change.
 */
export class ChatMemoryStore {
  readonly #storage: Storage | null;
  #memory: ChatMemory;
  /** The last write reached the storage: what is stored is at least as new as `#memory`. */
  #stored = true;

  constructor(
    readonly projectId: string,
    storage?: Storage | null,
  ) {
    this.#storage = storageOf(storage);
    this.#memory = readChatMemory(projectId, this.#storage);
  }

  get open(): string | null {
    return this.#memory.open;
  }

  get view(): WorkView | null {
    return this.#memory.view;
  }

  setOpen(id: string | null): void {
    const open = id && ID.test(id) ? id : null;
    this.#change((m) => (m.open === open ? m : { ...m, open }));
  }

  setView(view: WorkView): void {
    this.#change((m) => (m.view === view ? m : { ...m, view }));
  }

  /** What was typed and not sent in a conversation (null: one not made yet). */
  draft(conversationId: string | null): string {
    return this.#memory.drafts[conversationId ?? NEW_CONVERSATION] ?? '';
  }

  setDraft(conversationId: string | null, text: string): void {
    const key = conversationId ?? NEW_CONVERSATION;
    if (!ID.test(key)) return;
    this.#change((m) => {
      if ((m.drafts[key] ?? '') === text) return m;
      // Written again, a draft moves to the end: the oldest ones are those dropped at the limit.
      const { [key]: _old, ...rest } = m.drafts;
      const drafts = text ? { ...rest, [key]: text } : rest;
      const keys = Object.keys(drafts);
      for (const extra of keys.slice(0, Math.max(0, keys.length - DRAFTS_MAX))) delete drafts[extra];
      return { ...m, drafts };
    });
  }

  #change(apply: (m: ChatMemory) => ChatMemory): void {
    const usable = this.#storage && ID.test(this.projectId);
    const base = usable && this.#stored ? readChatMemory(this.projectId, this.#storage) : this.#memory;
    const next = apply(base);
    this.#memory = next;
    if (next === base || !usable) return;
    try {
      this.#storage?.setItem(chatKey(this.projectId), JSON.stringify(next));
      this.#stored = true;
    } catch {
      // Storage that is full or refused: the memory lasts for this page only.
      this.#stored = false;
    }
  }
}

/** The work view a project was left in, for the shell's first view. */
export function lastView(projectId: string, storage?: Storage | null): WorkView | null {
  return readChatMemory(projectId, storage).view;
}

/** Records the work view in use, keeping everything else stored for the project. */
export function rememberView(projectId: string, view: WorkView, storage?: Storage | null): void {
  new ChatMemoryStore(projectId, storage).setView(view);
}
