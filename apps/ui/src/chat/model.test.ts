import type { ConversationDetail, TurnWork } from '@friday/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FridayApi } from '../api/client.js';
import { ApiError } from '../platform/transport.js';
import { type Answers, FakeTransport } from '../test/context.js';
import { PID } from '../test/fixtures.js';
import { ChatModel, type ChatModelOptions, changesWithTime, TIME_READ_MS } from './model.js';
import { ChatMemoryStore, readChatMemory } from './state.js';
import {
  CONV,
  CONV_2,
  MemoryStorage,
  makeConversation,
  makeMessage,
  makeReply,
  makeWork,
  TASK,
} from './test-support.js';

/** Lets the fake answers (microtasks) arrive, with or without fake timers. */
async function settle(times = 40): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function detailOf(id = CONV, overrides: Partial<ConversationDetail> = {}): ConversationDetail {
  return { conversation: makeConversation({ id }), turns: [makeMessage(), makeReply()], ...overrides };
}

function setup(answers: Answers = {}, opts: ChatModelOptions = {}, storage = new MemoryStorage()) {
  const transport = new FakeTransport({
    'GET /conversations': { conversations: [makeConversation()] },
    [`GET /conversations/${CONV}`]: detailOf(),
    ...answers,
  });
  const memory = new ChatMemoryStore(PID, storage);
  const model = new ChatModel(new FridayApi(transport, PID), memory, opts);
  const reads = () => transport.to('GET', '/conversations').length;
  return { transport, memory, model, storage, reads };
}

/** A read that waits until the test lets it answer. */
function held<T>(): { answer: () => Promise<T>; release: (value: T) => void; fail: (e: unknown) => void } {
  let release: (value: T) => void = () => undefined;
  let fail: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    release = res;
    fail = rej;
  });
  return { answer: () => promise, release, fail };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ChatModel: reading', () => {
  it('reads nothing until the Chat shows, then the list and the conversation changed last', async () => {
    const t = setup({
      'GET /conversations': {
        conversations: [
          makeConversation({ id: CONV_2, updated_at: '2026-10-17T09:00:00.000Z' }),
          makeConversation({ id: CONV, updated_at: '2026-10-17T10:00:00.000Z' }),
        ],
      },
    });
    t.model.touch();
    await settle();
    expect(t.transport.calls).toHaveLength(0);
    expect(t.model.settling).toBe(true);

    t.model.setVisible(true);
    await settle();
    expect(t.model.state.list?.map((c) => c.id)).toEqual([CONV, CONV_2]);
    expect(t.model.state.openId).toBe(CONV);
    expect(t.model.state.detail?.turns).toHaveLength(2);
    expect(t.model.settling).toBe(false);
    expect(t.memory.open).toBe(CONV);
    // GETs carry no query parameters.
    for (const call of t.transport.calls) expect(call.path).not.toContain('?');
  });

  it('opens the conversation that was open the last time, not the newest', async () => {
    const storage = new MemoryStorage();
    new ChatMemoryStore(PID, storage).setOpen(CONV_2);
    const t = setup(
      {
        'GET /conversations': { conversations: [makeConversation(), makeConversation({ id: CONV_2 })] },
        [`GET /conversations/${CONV_2}`]: detailOf(CONV_2),
      },
      {},
      storage,
    );
    expect(t.model.state.openId).toBe(CONV_2);
    expect(t.model.settling).toBe(false);
    t.model.setVisible(true);
    await settle();
    expect(t.model.state.detail?.conversation.id).toBe(CONV_2);
    expect(t.transport.to('GET', `/conversations/${CONV}`)).toHaveLength(0);
  });

  it('with no conversations it stays on a new one', async () => {
    const t = setup({ 'GET /conversations': { conversations: [] } });
    t.model.setVisible(true);
    await settle();
    expect(t.model.state.list).toEqual([]);
    expect(t.model.state.openId).toBeNull();
    expect(t.model.settling).toBe(false);
  });

  it('a new conversation the person chose is not replaced by the newest one', async () => {
    const t = setup();
    t.model.open(null);
    t.model.setVisible(true);
    await settle();
    expect(t.model.state.openId).toBeNull();
    expect(t.model.state.list).toHaveLength(1);
  });

  it('forgets a remembered conversation that no longer exists', async () => {
    const storage = new MemoryStorage();
    new ChatMemoryStore(PID, storage).setOpen('conv_gone');
    const t = setup(
      {
        'GET /conversations': { conversations: [] },
        'GET /conversations/conv_gone': () => {
          throw new ApiError(404, 'COS-1004', 'not_found', 'no such conversation');
        },
      },
      {},
      storage,
    );
    t.model.setVisible(true);
    await settle();
    expect(t.model.state.openId).toBeNull();
    expect(t.model.state.detailError).toBeNull();
    expect(readChatMemory(PID, storage).open).toBeNull();
  });
});

describe('ChatModel: reading again on events', () => {
  it('waits 250 ms after the last event, and reads once for a burst', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.model.setVisible(true);
    await settle();
    expect(t.reads()).toBe(1);

    t.model.touch();
    await vi.advanceTimersByTimeAsync(200);
    t.model.touch();
    await vi.advanceTimersByTimeAsync(200);
    expect(t.reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(60);
    expect(t.reads()).toBe(2);
    expect(t.transport.to('GET', `/conversations/${CONV}`)).toHaveLength(2);
    // Nothing more follows by itself.
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.reads()).toBe(2);
  });

  it('reads at least once a second while events keep coming', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.model.setVisible(true);
    await settle();
    for (let i = 0; i < 9; i += 1) {
      t.model.touch();
      await vi.advanceTimersByTimeAsync(120);
    }
    // 1080 ms of events 120 ms apart: the debounce alone would still be waiting.
    expect(t.reads()).toBe(2);
  });

  it('reads nothing while hidden, and once when it shows again', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.model.setVisible(true);
    await settle();
    t.model.touch();
    t.model.setVisible(false);
    await vi.advanceTimersByTimeAsync(2000);
    t.model.touch();
    t.model.touch();
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.reads()).toBe(1);
    t.model.setVisible(true);
    await settle();
    expect(t.reads()).toBe(2);
    // Shown again with nothing new: nothing is read.
    t.model.setVisible(false);
    t.model.setVisible(true);
    await settle();
    expect(t.reads()).toBe(2);
  });

  it('reads again a minute on while handed-in work waits for a check nobody asked the person for yet', async () => {
    vi.useFakeTimers();
    // Friday was to check the work and did not (paused): no event comes when the minute is up.
    const handed = detailOf(CONV, {
      turns: [makeMessage({ mode: 'do', work: makeWork({ task_status: 'READY_FOR_VERIFICATION' }) }), makeReply()],
    });
    const asked = detailOf(CONV, {
      conversation: makeConversation({ state: 'waiting', waiting: 1 }),
      turns: [
        makeMessage({
          mode: 'do',
          work: makeWork({ task_status: 'READY_FOR_VERIFICATION', decisions: [{ kind: 'check', id: TASK }] }),
        }),
        makeReply(),
      ],
    });
    let detailReads = 0;
    const t = setup({
      [`GET /conversations/${CONV}`]: () => {
        detailReads += 1;
        return detailReads === 1 ? handed : asked;
      },
    });
    t.model.setVisible(true);
    await settle();
    expect(t.reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(TIME_READ_MS - 1000);
    expect(t.reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.reads()).toBe(2);
    expect(t.model.state.detail?.turns[0]?.work?.decisions).toEqual([{ kind: 'check', id: TASK }]);
    // The person is asked now: nothing changes with time any more, and nothing more is read.
    await vi.advanceTimersByTimeAsync(TIME_READ_MS * 3);
    expect(t.reads()).toBe(2);
  });

  it('reads again a minute on while a conversation in the list says Working, and never while hidden', async () => {
    vi.useFakeTimers();
    const t = setup({ 'GET /conversations': { conversations: [makeConversation({ state: 'working' })] } });
    t.model.setVisible(true);
    await settle();
    await vi.advanceTimersByTimeAsync(TIME_READ_MS);
    expect(t.reads()).toBe(2);
    t.model.setVisible(false);
    await vi.advanceTimersByTimeAsync(TIME_READ_MS * 3);
    expect(t.reads()).toBe(2);
    // What was due is read when the Chat shows again.
    t.model.setVisible(true);
    await settle();
    expect(t.reads()).toBe(3);
    t.model.destroy();
    await vi.advanceTimersByTimeAsync(TIME_READ_MS * 3);
    expect(t.reads()).toBe(3);
  });

  it('tells what changes with time alone from what an event reports', () => {
    const msg = (work: Partial<TurnWork>) =>
      ({ conversation: makeConversation(), turns: [makeMessage({ work: makeWork(work) })] }) as ConversationDetail;
    expect(changesWithTime({ list: [], detail: msg({ task_status: 'READY_FOR_VERIFICATION' }) })).toBe(true);
    // A plan of several tasks, one of them handed in.
    expect(changesWithTime({ list: [], detail: msg({ task_status: null, verification: 'pending' }) })).toBe(true);
    expect(
      changesWithTime({
        list: [],
        detail: msg({ task_status: 'READY_FOR_VERIFICATION', decisions: [{ kind: 'check', id: TASK }] }),
      }),
    ).toBe(false);
    expect(changesWithTime({ list: [], detail: msg({ task_status: 'VERIFYING' }) })).toBe(false);
    expect(changesWithTime({ list: [makeConversation({ state: 'waiting' })], detail: null })).toBe(false);
  });

  it('reads one at a time, and once more when asked during a read', async () => {
    const first = held<unknown>();
    let lists = 0;
    const t = setup({
      'GET /conversations': () => {
        lists += 1;
        return lists === 1 ? first.answer() : { conversations: [makeConversation({ title: 'Second read' })] };
      },
    });
    t.model.setVisible(true);
    await settle();
    void t.model.refresh();
    void t.model.refresh();
    await settle();
    expect(lists).toBe(1);
    first.release({ conversations: [makeConversation({ title: 'First read' })] });
    await settle();
    expect(lists).toBe(2);
    expect(t.model.state.list?.[0]?.title).toBe('Second read');
  });
});

describe('ChatModel: a read that fails', () => {
  it('keeps the list that was shown and says why, then recovers on the next read', async () => {
    let fail = false;
    const t = setup({
      'GET /conversations': () => {
        if (fail) throw new ApiError(503, 'COS-9000', 'unavailable', 'Friday is restarting');
        return { conversations: [makeConversation()] };
      },
    });
    t.model.setVisible(true);
    await settle();
    fail = true;
    await t.model.refresh();
    expect(t.model.state.list).toHaveLength(1);
    expect(t.model.state.listError).toContain('Friday is restarting');
    fail = false;
    await t.model.refresh();
    expect(t.model.state.listError).toBeNull();
  });

  it('keeps the conversation that was shown and says why', async () => {
    let fail = false;
    const t = setup({
      [`GET /conversations/${CONV}`]: () => {
        if (fail) throw new Error('the read timed out');
        return detailOf();
      },
    });
    t.model.setVisible(true);
    await settle();
    fail = true;
    await t.model.refresh();
    expect(t.model.state.detail?.turns).toHaveLength(2);
    expect(t.model.state.detailError).toBe('the read timed out');
    expect(t.model.state.openId).toBe(CONV);
    fail = false;
    await t.model.refresh();
    expect(t.model.state.detailError).toBeNull();
  });

  it('a first read that fails is not "settling" for ever: the list says it could not be read', async () => {
    const t = setup({
      'GET /conversations': () => {
        throw new Error('offline');
      },
    });
    t.model.setVisible(true);
    await settle();
    expect(t.model.settling).toBe(false);
    expect(t.model.state.list).toBeNull();
    expect(t.model.state.listError).toBe('offline');
    // Hidden and shown again, it tries again by itself.
    t.model.setVisible(false);
    t.model.setVisible(true);
    await settle();
    expect(t.reads()).toBe(2);
  });

  it('after a first read that failed the person is on a new conversation, and a later read does not open another one', async () => {
    let fail = true;
    const t = setup({
      'GET /conversations': () => {
        if (fail) throw new Error('offline');
        return { conversations: [makeConversation()] };
      },
    });
    t.model.setVisible(true);
    await settle();
    // The greeting and its reply box show: the person starts typing there.
    expect(t.model.settling).toBe(false);
    expect(t.model.state.openId).toBeNull();
    t.memory.setDraft(null, 'How are prices');
    fail = false;
    await t.model.refresh();
    await settle();
    expect(t.model.state.listError).toBeNull();
    expect(t.model.state.list).toHaveLength(1);
    // Still the new conversation, with what was typed: nothing was opened under their hands.
    expect(t.model.state.openId).toBeNull();
    expect(t.memory.open).toBeNull();
    expect(t.memory.draft(null)).toBe('How are prices');
  });

  it('the same after a remembered conversation that is gone, when the list could not be read either', async () => {
    const storage = new MemoryStorage();
    new ChatMemoryStore(PID, storage).setOpen('conv_gone');
    let fail = true;
    const t = setup(
      {
        'GET /conversations': () => {
          if (fail) throw new Error('offline');
          return { conversations: [makeConversation()] };
        },
        'GET /conversations/conv_gone': () => {
          throw new ApiError(404, 'COS-1004', 'not_found', 'no such conversation');
        },
      },
      {},
      storage,
    );
    t.model.setVisible(true);
    await settle();
    expect(t.model.state.openId).toBeNull();
    expect(t.model.state.listError).toBe('offline');
    fail = false;
    await t.model.refresh();
    await settle();
    expect(t.model.state.list).toHaveLength(1);
    expect(t.model.state.openId).toBeNull();
  });
});

describe('ChatModel: switching conversations', () => {
  it('drops what was read of the one that was left, at once', async () => {
    const t = setup({
      'GET /conversations': { conversations: [makeConversation(), makeConversation({ id: CONV_2 })] },
      [`GET /conversations/${CONV_2}`]: detailOf(CONV_2, { turns: [makeMessage({ text: 'the second one' })] }),
    });
    t.model.setVisible(true);
    await settle();
    t.model.open(CONV_2);
    expect(t.model.state.openId).toBe(CONV_2);
    expect(t.model.state.detail).toBeNull();
    await settle();
    expect(t.model.state.detail?.turns[0]?.text).toBe('the second one');
    expect(t.memory.open).toBe(CONV_2);
  });

  it('an answer for a conversation the person has left never shows under the other one', async () => {
    const slow = held<ConversationDetail>();
    const t = setup({
      'GET /conversations': { conversations: [makeConversation(), makeConversation({ id: CONV_2 })] },
      [`GET /conversations/${CONV}`]: slow.answer,
      [`GET /conversations/${CONV_2}`]: detailOf(CONV_2, { turns: [makeMessage({ text: 'the second one' })] }),
    });
    t.model.setVisible(true);
    await settle();
    expect(t.model.state.openId).toBe(CONV);
    t.model.open(CONV_2);
    slow.release(detailOf(CONV));
    await settle();
    expect(t.model.state.openId).toBe(CONV_2);
    expect(t.model.state.detail?.conversation.id).toBe(CONV_2);
    expect(t.model.state.detail?.turns[0]?.text).toBe('the second one');
  });

  it('opening a turn of the open conversation only asks to bring it into view', async () => {
    const t = setup();
    t.model.setVisible(true);
    await settle();
    const reads = t.reads();
    t.model.open(CONV, 'turn_x');
    expect(t.model.state.focusTurn).toBe('turn_x');
    t.model.focused();
    expect(t.model.state.focusTurn).toBeNull();
    await settle();
    expect(t.reads()).toBe(reads);
  });
});

describe('ChatModel: sending and cancelling', () => {
  it('the first message makes the conversation, which is then the open one', async () => {
    const made = makeConversation({ id: CONV_2, title: 'A new one' });
    const turn = makeMessage({ id: 'turn_new', status: 'running', text: 'hello' });
    const t = setup({
      'GET /conversations': { conversations: [] },
      'POST /conversations': { conversation: made, turn },
      [`GET /conversations/${CONV_2}`]: { conversation: made, turns: [turn] },
    });
    t.model.setVisible(true);
    await settle();
    const seen: boolean[] = [];
    t.model.subscribe((s) => seen.push(s.sending));
    await t.model.send({ text: 'hello', mode: 'ask' });
    const post = t.transport.to('POST', '/conversations')[0];
    expect(post?.body).toEqual({ text: 'hello', mode: 'ask' });
    expect(post?.opts?.idempotencyKey).toBeTruthy();
    expect(t.model.state.openId).toBe(CONV_2);
    expect(t.model.state.detail?.turns.map((x) => x.id)).toEqual(['turn_new']);
    expect(t.model.state.list?.[0]?.id).toBe(CONV_2);
    expect(t.memory.open).toBe(CONV_2);
    expect(seen[0]).toBe(true);
    expect(t.model.state.sending).toBe(false);
  });

  it('a message in an open conversation is laid over it until the next read', async () => {
    const queued = makeMessage({ id: 'turn_q', position: 3, status: 'queued', text: 'and then?' });
    const t = setup({ [`POST /conversations/${CONV}/turns`]: { turn: queued } });
    t.model.setVisible(true);
    await settle();
    await t.model.send({ text: 'and then?', mode: 'do', from_turn: 'turn_0000000000000000000000tr01' });
    const post = t.transport.to('POST', `/conversations/${CONV}/turns`)[0];
    expect(post?.body).toEqual({ text: 'and then?', mode: 'do', from_turn: 'turn_0000000000000000000000tr01' });
    expect(post?.opts?.idempotencyKey).toBeTruthy();
    expect(t.transport.to('POST', '/conversations')).toHaveLength(0);
  });

  it('a send the daemon refuses rejects with its reason and changes nothing', async () => {
    const t = setup({
      [`POST /conversations/${CONV}/turns`]: () => {
        throw new ApiError(422, 'COS-1001', 'invalid', 'text is too long');
      },
    });
    t.model.setVisible(true);
    await settle();
    await expect(t.model.send({ text: 'x', mode: 'ask' })).rejects.toThrow('text is too long');
    expect(t.model.state.sending).toBe(false);
    expect(t.model.state.detail?.turns).toHaveLength(2);
  });

  it('cancel posts to the turn’s own route and shows what the daemon answered', async () => {
    const running = makeMessage({ status: 'running', work: makeWork() });
    const t = setup({
      [`GET /conversations/${CONV}`]: detailOf(CONV, { turns: [running] }),
      [`POST /conversations/${CONV}/turns/${running.id}/cancel`]: { turn: { ...running, status: 'cancelled' } },
    });
    t.model.setVisible(true);
    await settle();
    const seen: string[] = [];
    t.model.subscribe((s) => seen.push(s.detail?.turns[0]?.status ?? ''));
    await t.model.cancel(running.id);
    const post = t.transport.to('POST', `/conversations/${CONV}/turns/${running.id}/cancel`);
    expect(post).toHaveLength(1);
    expect(post[0]?.body).toEqual({});
    expect(seen[0]).toBe('cancelled');
  });
});

describe('ChatModel: marking read', () => {
  it('says the open conversation was seen once it shows, and not again while it stays read', async () => {
    let unread = true;
    const conversation = () => makeConversation({ unread });
    const t = setup({
      'GET /conversations': () => ({ conversations: [conversation()] }),
      [`GET /conversations/${CONV}`]: () => ({ conversation: conversation(), turns: [makeMessage(), makeReply()] }),
      [`POST /conversations/${CONV}/read`]: () => {
        unread = false;
        return { conversation: conversation() };
      },
    });
    t.model.setVisible(true);
    await settle();
    const posts = () => t.transport.to('POST', `/conversations/${CONV}/read`);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]?.body).toEqual({ position: 2 });
    expect(t.model.state.list?.[0]?.unread).toBe(false);
    expect(t.model.state.detail?.conversation.unread).toBe(false);
    await t.model.refresh();
    await settle();
    expect(posts()).toHaveLength(1);
  });

  it('a reply written again after rework is unread again at the same position, and is marked again', async () => {
    let unread = true;
    const conversation = () => makeConversation({ unread });
    const t = setup({
      'GET /conversations': () => ({ conversations: [conversation()] }),
      [`GET /conversations/${CONV}`]: () => ({ conversation: conversation(), turns: [makeMessage(), makeReply()] }),
      [`POST /conversations/${CONV}/read`]: () => {
        unread = false;
        return { conversation: conversation() };
      },
    });
    t.model.setVisible(true);
    await settle();
    const posts = () => t.transport.to('POST', `/conversations/${CONV}/read`);
    expect(posts()).toHaveLength(1);
    // The checks failed, the agent reported again: the same reply, new words, nothing after it.
    unread = true;
    await t.model.refresh();
    await settle();
    expect(posts().map((c) => c.body)).toEqual([{ position: 2 }, { position: 2 }]);
    expect(t.model.state.list?.[0]?.unread).toBe(false);
    expect(t.model.state.detail?.conversation.unread).toBe(false);
  });

  it('while the daemon keeps answering "unread" for a position, that position is not sent over and over', async () => {
    const unread = makeConversation({ unread: true });
    const t = setup({
      'GET /conversations': { conversations: [unread] },
      [`GET /conversations/${CONV}`]: { conversation: unread, turns: [makeMessage(), makeReply()] },
      [`POST /conversations/${CONV}/read`]: { conversation: unread },
    });
    t.model.setVisible(true);
    await settle();
    await t.model.refresh();
    await settle();
    await t.model.refresh();
    await settle();
    expect(t.transport.to('POST', `/conversations/${CONV}/read`)).toHaveLength(1);
  });

  it('marks nothing while hidden, and nothing that is already read', async () => {
    const t = setup();
    t.model.setVisible(true);
    await settle();
    expect(t.transport.to('POST', `/conversations/${CONV}/read`)).toHaveLength(0);
  });

  it('a new reply moves the position, and is marked when the Chat shows again', async () => {
    const unread = makeConversation({ unread: true });
    let turns = [makeMessage(), makeReply()];
    const t = setup({
      'GET /conversations': { conversations: [unread] },
      [`GET /conversations/${CONV}`]: () => ({ conversation: unread, turns }),
      [`POST /conversations/${CONV}/read`]: { conversation: unread },
    });
    t.model.setVisible(true);
    await settle();
    turns = [...turns, makeMessage({ id: 'turn_3', position: 3 }), makeReply({ id: 'turn_4', position: 4 })];
    await t.model.refresh();
    await settle();
    const bodies = t.transport.to('POST', `/conversations/${CONV}/read`).map((c) => c.body);
    expect(bodies).toEqual([{ position: 2 }, { position: 4 }]);
  });
});

describe('ChatModel: after destroy', () => {
  it('reads nothing and tells nobody', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.model.setVisible(true);
    await settle();
    const seen: unknown[] = [];
    t.model.subscribe((s) => seen.push(s));
    t.model.touch();
    t.model.destroy();
    await vi.advanceTimersByTimeAsync(2000);
    t.model.touch();
    t.model.setVisible(true);
    await t.model.refresh();
    expect(t.reads()).toBe(1);
    expect(seen).toHaveLength(0);
  });
});
