import { describe, expect, it } from 'vitest';
import { createStore } from '../store/state.js';
import { makeEvent, makeSnapshot } from '../test/fixtures.js';
import { Dispatcher, isChatEvent } from './dispatcher.js';

describe('the event stream tells the Chat that something changed', () => {
  it('counts the events a conversation is drawn from', () => {
    for (const type of [
      'conversation.created',
      'conversation.turn_added',
      'conversation.turn_changed',
      'goal.created',
      'task.status_changed',
      'run.started',
      'approval.requested',
      'approval.decided',
      'escalation.created',
      'plan.proposed',
      'verification.completed',
    ]) {
      expect(isChatEvent(type), type).toBe(true);
    }
  });

  it('leaves out what only shows a worker at work, and what is not about the work', () => {
    for (const type of [
      'policy.evaluated',
      'agent.event',
      'agent.connected',
      'message.sent',
      'memory.written',
      'runner.x',
    ]) {
      expect(isChatEvent(type), type).toBe(false);
    }
  });

  it('raises `activity.chatEvents` once per such event', () => {
    const store = createStore();
    store.setState({ board: makeSnapshot() });
    const dispatcher = new Dispatcher(store);
    expect(store.select('activity').chatEvents ?? 0).toBe(0);
    dispatcher.handle(makeEvent(11, 'conversation.turn_added', { conversation_id: 'conv_1' }));
    expect(store.select('activity').chatEvents).toBe(1);
    dispatcher.handle(makeEvent(12, 'task.status_changed', { task_id: 'task_1' }));
    dispatcher.handle(makeEvent(13, 'plan.proposed', {}));
    expect(store.select('activity').chatEvents).toBe(3);
    // What only shows a worker at work does not count.
    dispatcher.handle(makeEvent(14, 'policy.evaluated', { decision: 'allow', agent_key: 'claude-1', tool: 'Read' }));
    expect(store.select('activity').chatEvents).toBe(3);
  });

  it('keeps everything else of the activity when it counts', () => {
    const store = createStore();
    store.setState({ board: makeSnapshot() });
    const files = { task_1: [{ path: 'src/a.ts', at: 5 }] };
    store.patch('activity', { files, lastActivityAt: 5 });
    new Dispatcher(store).handle(makeEvent(11, 'conversation.turn_changed', {}));
    expect(store.select('activity')).toMatchObject({ files, chatEvents: 1 });
  });

  it('still says the snapshot should be read again for those events', () => {
    const store = createStore();
    store.setState({ board: makeSnapshot() });
    const dispatcher = new Dispatcher(store);
    expect(dispatcher.handle(makeEvent(11, 'conversation.turn_added', {}))).toBe(true);
    expect(dispatcher.handle(makeEvent(12, 'task.status_changed', {}))).toBe(true);
  });
});
