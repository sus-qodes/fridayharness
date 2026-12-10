import { describe, expect, it } from 'vitest';
import { FakeTransport } from '../test/context.js';
import { PID } from '../test/fixtures.js';
import { FridayApi } from './client.js';

const BASE = `/api/v1/projects/${PID}`;

function setup() {
  const transport = new FakeTransport();
  return { transport, api: new FridayApi(transport, PID) };
}

describe('FridayApi: the conversation routes', () => {
  it('reads the list and one conversation with plain GETs, without query parameters', async () => {
    const t = setup();
    await t.api.conversations();
    await t.api.conversation('conv_1');
    expect(t.transport.calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ['GET', `${BASE}/conversations`, undefined],
      ['GET', `${BASE}/conversations/conv_1`, undefined],
    ]);
  });

  it('makes a conversation with its first message, once however often the request is repeated', async () => {
    const t = setup();
    await t.api.createConversation({ text: 'hello', mode: 'ask' });
    await t.api.createConversation({ text: 'hello', mode: 'ask' });
    const [first, second] = t.transport.calls;
    expect(first).toMatchObject({
      method: 'POST',
      path: `${BASE}/conversations`,
      body: { text: 'hello', mode: 'ask' },
    });
    expect(first?.opts?.idempotencyKey).toBeTruthy();
    // Each press is its own message: two presses are two keys.
    expect(second?.opts?.idempotencyKey).not.toBe(first?.opts?.idempotencyKey);
  });

  it('sends a message with its mode, the person’s pick and the turn it acts on', async () => {
    const t = setup();
    await t.api.sendTurn('conv_1', {
      text: 'Make this change.',
      mode: 'do',
      pick: { agent: 'codex-1', model: null, effort: 'high' },
      from_turn: 'turn_9',
    });
    const call = t.transport.calls[0];
    expect(call).toMatchObject({
      method: 'POST',
      path: `${BASE}/conversations/conv_1/turns`,
      body: {
        text: 'Make this change.',
        mode: 'do',
        pick: { agent: 'codex-1', model: null, effort: 'high' },
        from_turn: 'turn_9',
      },
    });
    expect(call?.opts?.idempotencyKey).toBeTruthy();
  });

  it('cancels a turn, marks a conversation read and asks for a goal’s conversation', async () => {
    const t = setup();
    await t.api.cancelTurn('conv_1', 'turn_2');
    await t.api.markConversationRead('conv_1', 7);
    await t.api.goalConversation('goal_3');
    expect(t.transport.calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ['POST', `${BASE}/conversations/conv_1/turns/turn_2/cancel`, {}],
      ['POST', `${BASE}/conversations/conv_1/read`, { position: 7 }],
      ['POST', `${BASE}/goals/goal_3/conversation`, {}],
    ]);
  });

  it('keeps an id from reaching into another route', async () => {
    const t = setup();
    await t.api.conversation('../tasks/x');
    await t.api.cancelTurn('a/b', 'c?d');
    await t.api.goalConversation('g#1');
    expect(t.transport.calls.map((c) => c.path)).toEqual([
      `${BASE}/conversations/..%2Ftasks%2Fx`,
      `${BASE}/conversations/a%2Fb/turns/c%3Fd/cancel`,
      `${BASE}/goals/g%231/conversation`,
    ]);
  });
});
