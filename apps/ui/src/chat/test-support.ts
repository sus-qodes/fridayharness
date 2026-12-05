/**
 * Helpers for the Chat's unit tests (never imported by page code): a storage that lives in the
 * test, and conversations, turns and their work with every field a view reads.
 */
import type { ConversationSummary, ConversationTurn, TurnAttempt, TurnWork } from '@friday/protocol';
import { T0 } from '../test/fixtures.js';

export class MemoryStorage implements Storage {
  readonly map = new Map<string, string>();
  /** Set, every write throws: a storage that is full or refused. */
  failing = false;
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    if (this.failing) throw new Error('QuotaExceededError');
    this.map.set(key, value);
  }
}

export const CONV = 'conv_0000000000000000000000cv01';
export const CONV_2 = 'conv_0000000000000000000000cv02';
export const TASK = 'task_0000000000000000000000aa01';

export function makeConversation(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: CONV,
    title: 'Where is the menu price rounded?',
    created_at: T0,
    updated_at: T0,
    turn_count: 2,
    last_text: 'In menu.service.ts, roundPrice.',
    last_author: 'agent',
    state: 'idle',
    waiting: 0,
    unread: false,
    goal_ids: [],
    ...overrides,
  };
}

export function makeAttempt(overrides: Partial<TurnAttempt> = {}): TurnAttempt {
  return {
    run_id: 'run_000000000000000000000rr01',
    number: 1,
    agent_key: 'claude-1',
    host: 'claude-code',
    host_label: 'Claude Code',
    model: null,
    effort: null,
    started_at: T0,
    ended_at: null,
    outcome: null,
    ended_by: null,
    failover_from: null,
    ...overrides,
  };
}

export function makeWork(overrides: Partial<TurnWork> = {}): TurnWork {
  return {
    goal_status: 'ACTIVE',
    task_status: 'RUNNING',
    wait: null,
    workspace: null,
    attempts: [],
    changed_paths: [],
    checks: [],
    verification: null,
    decisions: [],
    planner_calls: 0,
    ...overrides,
  };
}

/** A message the person sent; `status` says where it stands. */
export function makeMessage(overrides: Partial<ConversationTurn> = {}): ConversationTurn {
  return {
    id: 'turn_0000000000000000000000tm01',
    position: 1,
    kind: 'message',
    author: 'human',
    created_at: T0,
    text: 'Where is the menu price rounded?',
    mode: 'ask',
    pick: null,
    status: 'answered',
    reply_to: null,
    goal_id: 'goal_0000000000000000000000gg01',
    task_id: TASK,
    run_id: null,
    agent: null,
    summary: null,
    work: null,
    from_turn: null,
    ...overrides,
  };
}

/** An agent's reply to `makeMessage()`. */
export function makeReply(overrides: Partial<ConversationTurn> = {}): ConversationTurn {
  return {
    id: 'turn_0000000000000000000000tr01',
    position: 2,
    kind: 'reply',
    author: 'agent',
    created_at: T0,
    text: 'In `src/menu/menu.service.ts:42`, in roundPrice.',
    mode: null,
    pick: null,
    status: 'answered',
    reply_to: 'turn_0000000000000000000000tm01',
    goal_id: 'goal_0000000000000000000000gg01',
    task_id: TASK,
    run_id: 'run_000000000000000000000rr01',
    agent: { key: 'claude-1', host: 'claude-code', label: 'Claude Code', model: 'claude-sonnet-4-5', effort: null },
    summary: null,
    work: null,
    from_turn: null,
    ...overrides,
  };
}
