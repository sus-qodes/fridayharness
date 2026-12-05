import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_EVENT_TYPES,
  ConversationEventPayloads,
  ConversationReadRequest,
  ID_PREFIXES,
  isConversationEvent,
  isId,
  laneOf,
  newId,
  RECORD_CLOSES,
  RECORD_OPENS,
  RefKind,
  splitConversationRecord,
  TURN_TEXT_MAX,
  TurnChanges,
  TurnCreateRequest,
  TurnNote,
  TurnPick,
  TurnRecord,
} from './index.js';

const turn = {
  id: 'turn_1',
  conversation_id: 'conv_1',
  position: 1,
  kind: 'message',
  author: 'human',
  mode: 'ask',
  status: 'queued',
  text: 'ok',
  text_artifact_ref: null,
  reply_to: null,
  from_turn: null,
  goal_id: null,
  task_id: null,
  run_id: null,
  agent_key: null,
  connection: null,
  model: null,
  effort: null,
  pick: null,
  note: null,
  revision: null,
  created_at: '2026-12-05T10:00:00.000Z',
  updated_at: '2026-12-05T10:00:00.000Z',
};

describe('a message a person sends', () => {
  it('is 1 to 4000 characters, trimmed, and a question unless it says otherwise', () => {
    expect(TURN_TEXT_MAX).toBe(4000);
    expect(TurnCreateRequest.parse({ text: 'k' })).toEqual({ text: 'k', mode: 'ask' });
    expect(TurnCreateRequest.parse({ text: '  ok  ', mode: 'do' })).toEqual({ text: 'ok', mode: 'do' });
    expect(TurnCreateRequest.parse({ text: 'x'.repeat(4000), mode: 'plan' }).text).toHaveLength(4000);
    expect(TurnCreateRequest.safeParse({ text: '' }).success).toBe(false);
    expect(TurnCreateRequest.safeParse({ text: '   ' }).success).toBe(false);
    expect(TurnCreateRequest.safeParse({ text: 'x'.repeat(4001) }).success).toBe(false);
    expect(TurnCreateRequest.safeParse({ text: 'x', mode: 'chat' }).success).toBe(false);
  });

  it("carries the person's own choice, and the earlier turn it acts on", () => {
    expect(TurnCreateRequest.parse({ text: 'go', pick: { agent: 'codex-1' }, from_turn: 'turn_1' })).toEqual({
      text: 'go',
      mode: 'ask',
      pick: { agent: 'codex-1', model: null, effort: null },
      from_turn: 'turn_1',
    });
    expect(TurnCreateRequest.parse({ text: 'go', pick: null }).pick).toBeNull();
    expect(TurnPick.parse({})).toEqual({ agent: null, model: null, effort: null });
    expect(TurnPick.safeParse({ agent: 'a', host: 'codex' }).success).toBe(false);
  });

  it('waits in the line of questions or in the line of work', () => {
    expect([laneOf('ask'), laneOf('do'), laneOf('plan')]).toEqual(['ask', 'work', 'work']);
  });

  it('is read up to a position that is not negative', () => {
    expect(ConversationReadRequest.parse({ position: 0 })).toEqual({ position: 0 });
    expect(ConversationReadRequest.safeParse({ position: -1 }).success).toBe(false);
    expect(ConversationReadRequest.safeParse({ position: 1.5 }).success).toBe(false);
    expect(ConversationReadRequest.safeParse({}).success).toBe(false);
  });
});

describe('what an agent leaves for whoever continues', () => {
  it('is one sentence and four short lists, and nothing else', () => {
    expect(TurnNote.parse({ summary: 'Half up.', found: ['pricing.ts rounds half up'] })).toEqual({
      summary: 'Half up.',
      found: ['pricing.ts rounds half up'],
    });
    expect(TurnNote.safeParse({ summary: '' }).success).toBe(false);
    expect(TurnNote.safeParse({ summary: 'x'.repeat(2001) }).success).toBe(false);
    expect(TurnNote.safeParse({ summary: 's', decided: Array(9).fill('d') }).success).toBe(false);
    expect(TurnNote.safeParse({ summary: 's', look_next: ['x'.repeat(301)] }).success).toBe(false);
    expect(TurnNote.safeParse({ summary: 's', session_ref: 'handle' }).success).toBe(false);
  });
});

describe('conversation events', () => {
  it('are seven, and their names are told from every other event', () => {
    expect(CONVERSATION_EVENT_TYPES).toEqual([
      'conversation.created',
      'conversation.turn_added',
      'conversation.turn_started',
      'conversation.turn_replied',
      'conversation.turn_changed',
      'conversation.goal_linked',
      'conversation.read',
    ]);
    expect(CONVERSATION_EVENT_TYPES.every(isConversationEvent)).toBe(true);
    expect(isConversationEvent('goal.created')).toBe(false);
    expect(isConversationEvent('toString')).toBe(false);
  });

  it('carry a strict payload that names its conversation', () => {
    const payloads = {
      'conversation.created': {
        conversation_id: 'conv_1',
        conversation: { id: 'conv_1', title: 'Rounding', created_at: turn.created_at },
      },
      'conversation.turn_added': { conversation_id: 'conv_1', turn },
      'conversation.turn_started': { conversation_id: 'conv_1', turn_id: 'turn_1', goal_id: 'goal_1', task_id: null },
      'conversation.turn_replied': {
        conversation_id: 'conv_1',
        turn: { ...turn, id: 'turn_2', position: 2, kind: 'reply', author: 'agent', mode: null, reply_to: 'turn_1' },
        revised: false,
      },
      'conversation.turn_changed': {
        conversation_id: 'conv_1',
        turn_id: 'turn_1',
        changes: { status: 'cancelled' },
        reason: null,
      },
      'conversation.goal_linked': { conversation_id: 'conv_1', goal_id: 'goal_1', turn_id: null },
      'conversation.read': { conversation_id: 'conv_1', position: 2 },
    };
    for (const type of CONVERSATION_EVENT_TYPES) {
      const schema = ConversationEventPayloads[type];
      expect(schema.safeParse(payloads[type]).success, type).toBe(true);
      expect(schema.safeParse({ ...payloads[type], extra: 1 }).success, type).toBe(false);
      const { conversation_id: _, ...without } = payloads[type];
      expect(schema.safeParse(without).success, type).toBe(false);
    }
  });

  it('carry a whole turn, and a change of only what may change', () => {
    expect(TurnRecord.safeParse(turn).success).toBe(true);
    expect(TurnRecord.safeParse({ ...turn, text: '' }).success).toBe(false);
    expect(TurnRecord.safeParse({ ...turn, text: 'x'.repeat(4001) }).success).toBe(false);
    expect(TurnRecord.safeParse({ ...turn, position: 0 }).success).toBe(false);
    expect(TurnRecord.safeParse({ ...turn, session_ref: 'handle' }).success).toBe(false);
    expect(TurnChanges.parse({ status: 'failed', note: null })).toEqual({ status: 'failed', note: null });
    expect(TurnChanges.safeParse({ text: 'rewritten' }).success).toBe(false);
    expect(TurnChanges.safeParse({ position: 3 }).success).toBe(false);
  });
});

describe('the names a conversation goes by', () => {
  it('has ids with the prefixes conv and turn, and its own kind of reference', () => {
    expect(ID_PREFIXES).toContain('conv');
    expect(ID_PREFIXES).toContain('turn');
    expect(isId(newId('conv'), 'conv')).toBe(true);
    expect(isId(newId('turn'), 'turn')).toBe(true);
    expect(isId(newId('turn'), 'conv')).toBe(false);
    expect(RefKind.safeParse('conversation').success).toBe(true);
  });
});

describe("a task's description apart from the conversation record that follows it", () => {
  const record = `${RECORD_OPENS}\nEverything down to the closing line is quoted.\nTurn 1 · the person (ask)\n> Why?\n${RECORD_CLOSES}`;

  it('gives the brief and the record, and a description without a record whole', () => {
    expect(splitConversationRecord(`Raise a to 2.\n\n${record}`)).toEqual({ brief: 'Raise a to 2.', record });
    expect(splitConversationRecord('Raise a to 2.')).toEqual({ brief: 'Raise a to 2.', record: null });
    expect(splitConversationRecord(null)).toEqual({ brief: '', record: null });
    expect(splitConversationRecord(undefined)).toEqual({ brief: '', record: null });
    expect(splitConversationRecord(record)).toEqual({ brief: '', record });
  });

  it('takes the last opening line, so words of the person that look like one stay in the brief', () => {
    const typed = `Why does it print this?\n${RECORD_OPENS}\nsome output`;
    expect(splitConversationRecord(`${typed}\n\n${record}`)).toEqual({ brief: typed, record });
    // An opening line with no closing line at the end is no record at all.
    expect(splitConversationRecord(typed)).toEqual({ brief: typed, record: null });
    expect(splitConversationRecord(`${RECORD_CLOSES} was printed`)).toMatchObject({ record: null });
  });
});
