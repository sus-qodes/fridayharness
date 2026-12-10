import { TURN_TEXT_MAX as PROTOCOL_TURN_TEXT_MAX } from '@friday/protocol';
import { describe, expect, it } from 'vitest';
import {
  ChatMemoryStore,
  chatKey,
  lastView,
  NEW_CONVERSATION,
  readChatMemory,
  rememberView,
  TURN_TEXT_MAX,
} from './state.js';
import { CONV, CONV_2, MemoryStorage } from './test-support.js';

const P1 = 'proj_000000000000000000000000t1';
const P2 = 'proj_000000000000000000000000t2';

describe('the longest message', () => {
  it('is the number the daemon checks a message against', () => {
    expect(TURN_TEXT_MAX).toBe(PROTOCOL_TURN_TEXT_MAX);
  });
});

describe('the Chat’s memory on this computer', () => {
  it('keeps the open conversation, the drafts and the view under the project’s own key', () => {
    const storage = new MemoryStorage();
    const memory = new ChatMemoryStore(P1, storage);
    expect(memory.open).toBeNull();
    expect(memory.view).toBeNull();
    memory.setOpen(CONV);
    memory.setDraft(CONV, 'half a question');
    memory.setDraft(null, 'a new thought');
    memory.setView('chat');
    expect([...storage.map.keys()]).toEqual([chatKey(P1)]);
    expect(readChatMemory(P1, storage)).toEqual({
      open: CONV,
      drafts: { [CONV]: 'half a question', [NEW_CONVERSATION]: 'a new thought' },
      view: 'chat',
    });
    // A page that starts later finds the same.
    const again = new ChatMemoryStore(P1, storage);
    expect(again.open).toBe(CONV);
    expect(again.draft(CONV)).toBe('half a question');
    expect(again.draft(null)).toBe('a new thought');
    expect(again.draft(CONV_2)).toBe('');
    expect(again.view).toBe('chat');
  });

  it('shows nothing of one project in another', () => {
    const storage = new MemoryStorage();
    const one = new ChatMemoryStore(P1, storage);
    one.setOpen(CONV);
    one.setDraft(CONV, 'for the first project');
    one.setDraft(null, 'new in the first');
    one.setView('canvas');
    const two = new ChatMemoryStore(P2, storage);
    expect(two.open).toBeNull();
    expect(two.draft(CONV)).toBe('');
    expect(two.draft(null)).toBe('');
    expect(two.view).toBeNull();
    expect(lastView(P2, storage)).toBeNull();
    expect(lastView(P1, storage)).toBe('canvas');
  });

  it('an emptied draft is forgotten', () => {
    const storage = new MemoryStorage();
    const memory = new ChatMemoryStore(P1, storage);
    memory.setDraft(CONV, 'x');
    memory.setDraft(CONV, '');
    expect(readChatMemory(P1, storage).drafts).toEqual({});
  });

  it('two copies never undo each other: the shell records the view, the Chat the rest', () => {
    const storage = new MemoryStorage();
    const chat = new ChatMemoryStore(P1, storage);
    chat.setDraft(CONV, 'typed in the chat');
    rememberView(P1, 'canvas', storage);
    // The Chat's copy read the storage before the view was recorded.
    chat.setOpen(CONV);
    expect(readChatMemory(P1, storage)).toEqual({
      open: CONV,
      drafts: { [CONV]: 'typed in the chat' },
      view: 'canvas',
    });
    rememberView(P1, 'chat', storage);
    expect(readChatMemory(P1, storage)).toEqual({ open: CONV, drafts: { [CONV]: 'typed in the chat' }, view: 'chat' });
  });

  it('reads what is stored as a stranger’s: ids by form, drafts by length, views by name', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      chatKey(P1),
      JSON.stringify({
        open: '../../etc/passwd',
        view: 'settings',
        drafts: { [CONV]: 'x'.repeat(5000), 'bad key!': 'no', [CONV_2]: 42, new: '' },
      }),
    );
    const read = readChatMemory(P1, storage);
    expect(read.open).toBeNull();
    expect(read.view).toBeNull();
    expect(Object.keys(read.drafts)).toEqual([CONV]);
    expect(read.drafts[CONV]).toHaveLength(4000);
    storage.setItem(chatKey(P1), '{not json');
    expect(readChatMemory(P1, storage)).toEqual({ open: null, drafts: {}, view: null });
    storage.setItem(chatKey(P1), '[1,2]');
    expect(readChatMemory(P1, storage)).toEqual({ open: null, drafts: {}, view: null });
    expect(readChatMemory('not a project id', storage)).toEqual({ open: null, drafts: {}, view: null });
  });

  it('keeps at most 40 drafts, dropping the ones written longest ago', () => {
    const storage = new MemoryStorage();
    const memory = new ChatMemoryStore(P1, storage);
    for (let i = 0; i < 45; i += 1) memory.setDraft(`conv_${i}`, `draft ${i}`);
    const drafts = readChatMemory(P1, storage).drafts;
    expect(Object.keys(drafts)).toHaveLength(40);
    expect(drafts.conv_0).toBeUndefined();
    expect(drafts.conv_44).toBe('draft 44');
    // Written again, an old draft counts as new.
    memory.setDraft('conv_5', 'changed');
    memory.setDraft('conv_45', 'one more');
    const after = readChatMemory(P1, storage).drafts;
    expect(after.conv_5).toBe('changed');
    expect(after.conv_6).toBeUndefined();
  });

  it('without a storage, or with one that refuses, it remembers for as long as the page lives', () => {
    const none = new ChatMemoryStore(P1, null);
    none.setOpen(CONV);
    none.setDraft(CONV, 'kept in the page');
    none.setView('chat');
    expect(none.open).toBe(CONV);
    expect(none.draft(CONV)).toBe('kept in the page');
    expect(none.view).toBe('chat');

    const storage = new MemoryStorage();
    storage.failing = true;
    const refused = new ChatMemoryStore(P1, storage);
    refused.setDraft(CONV, 'first');
    refused.setOpen(CONV);
    expect(refused.draft(CONV)).toBe('first');
    expect(refused.open).toBe(CONV);
    expect(storage.map.size).toBe(0);
    // Once the storage takes writes again, everything this page knows is stored.
    storage.failing = false;
    refused.setDraft(CONV_2, 'second');
    expect(readChatMemory(P1, storage)).toEqual({
      open: CONV,
      drafts: { [CONV]: 'first', [CONV_2]: 'second' },
      view: null,
    });
  });
});
