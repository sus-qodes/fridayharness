import { describe, expect, it } from 'vitest';
import { agentRows } from '../panels/agents-panel.js';
import { makeAgent, makeHarness, makeSnapshot } from '../test/fixtures.js';
import {
  agentKeyTip,
  agentKeyTitle,
  agentLabel,
  agentName,
  agentNames,
  agentProduct,
  boardAgentNames,
  productOfKey,
  senderName,
  withAgentNames,
} from './agent-names.js';

/** Two Claude Code sessions and one Codex, listed out of order so the numbering has to sort them. */
function board() {
  return makeSnapshot({
    agents: [
      makeAgent({ agent_id: 'agent_c2', agent_key: 'claude-2', harness_id: 'h_c2' }),
      makeAgent({ agent_id: 'agent_x1', agent_key: 'codex-1', harness_id: 'h_x1' }),
      makeAgent({ agent_id: 'agent_c1', agent_key: 'claude-1', harness_id: 'h_c1' }),
      // Friday remembers it, but no session of it is on the board: nothing says what it is.
      makeAgent({ agent_id: 'agent_gone', agent_key: 'gone-1', harness_id: null, status: 'DISCONNECTED' }),
    ],
    harnesses: [
      makeHarness({ harness_id: 'h_c2', vendor: 'claude-code', requested_agent_key: 'claude-2' }),
      makeHarness({ harness_id: 'h_x1', vendor: 'codex', name: 'Codex', requested_agent_key: 'codex-1' }),
      makeHarness({ harness_id: 'h_c1', vendor: 'claude-code', requested_agent_key: 'claude-1' }),
    ],
  });
}

describe('agents by the name a person knows them by', () => {
  it('names each agent of the board by its product, and numbers a second one of the same product by key', () => {
    const names = boardAgentNames(board());
    expect([...names]).toEqual([
      ['claude-1', 'Claude Code'],
      ['claude-2', 'Claude Code 2'],
      ['codex-1', 'Codex'],
    ]);
    // The same agent has the same name whichever of them a screen asks about, in any order.
    expect(agentName(board(), 'claude-2')).toBe('Claude Code 2');
    expect(agentName(board(), 'claude-1')).toBe('Claude Code');
    expect(agentName(board(), 'codex-1')).toBe('Codex');
    // The product alone does not tell the two apart: a screen names an agent with `agentName`.
    expect(agentProduct(board(), 'claude-2')).toBe('Claude Code');
  });

  it('gives an agent alone of its product no number, and numbers it once a second one joins', () => {
    const alone = makeSnapshot({
      agents: [makeAgent({ agent_key: 'claude-2', harness_id: 'h_c2' })],
      harnesses: [makeHarness({ harness_id: 'h_c2', requested_agent_key: 'claude-2' })],
    });
    expect(agentName(alone, 'claude-2')).toBe('Claude Code');
    expect(agentName(board(), 'claude-2')).toBe('Claude Code 2');
  });

  it('knows no name for a key the board has no session of, and falls back to what the caller says', () => {
    const b = board();
    expect(agentName(b, 'nobody-7')).toBeNull();
    expect(agentName(b, 'gone-1')).toBeNull();
    expect(agentName(b, null)).toBeNull();
    expect(agentName(b, '')).toBeNull();
    expect(agentName(null, 'claude-1')).toBeNull();
    expect(boardAgentNames(null).size).toBe(0);
    // The key as written, hidden characters shown; the fallback only when there is no key at all.
    expect(agentLabel(b, 'nobody-7', 'An agent')).toBe('nobody-7');
    expect(agentLabel(b, 'no\u202Ebody', 'An agent')).toBe('no⟨U+202E⟩body');
    expect(agentLabel(b, null, 'An agent')).toBe('An agent');
    expect(agentLabel(null, 'claude-1', 'An agent')).toBe('claude-1');
    expect(agentLabel(b, 'claude-2', 'An agent')).toBe('Claude Code 2');
  });

  it('keeps the key for the tooltip of a named agent, and offers none when the key is what is shown', () => {
    const b = board();
    expect(agentKeyTitle(b, 'claude-2')).toBe('Agent key: claude-2');
    expect(agentKeyTip(b, 'claude-2')).toEqual({ title: 'Agent key: claude-2' });
    expect(agentKeyTitle(b, 'nobody-7')).toBe('');
    expect(agentKeyTip(b, 'nobody-7')).toEqual({});
    expect(agentKeyTip(b, null)).toEqual({});
  });

  it('names a session that connected before its agent registered by the key it asked for', () => {
    const b = makeSnapshot({
      agents: [],
      harnesses: [makeHarness({ harness_id: 'h_new', vendor: 'antigravity', requested_agent_key: 'antigravity-1' })],
    });
    expect(agentName(b, 'antigravity-1')).toBe('Antigravity');
  });

  it('counts a session without a key, as the Agents panel lists it, so the numbers agree', () => {
    const b = makeSnapshot({
      agents: [makeAgent({ agent_key: 'worker-1', harness_id: 'h_w1' })],
      harnesses: [
        makeHarness({ harness_id: 'h_w1', requested_agent_key: 'worker-1' }),
        makeHarness({ harness_id: 'h_anon', requested_agent_key: null }),
      ],
    });
    // "harness:h_anon" sorts before "worker-1": the session without a key is the first Claude Code.
    expect([...boardAgentNames(b)]).toEqual([
      ['harness:h_anon', 'Claude Code'],
      ['worker-1', 'Claude Code 2'],
    ]);
  });

  it('gives every agent the name the Agents panel gives it', () => {
    const b = board();
    const rows = agentRows(null, b);
    const panel = agentNames(rows);
    const shared = boardAgentNames(b);
    expect(rows.map((r) => r.id)).toEqual(['claude-1', 'claude-2', 'codex-1']);
    for (const row of rows) expect(shared.get(row.id)).toBe(panel.get(row.id));
  });

  it('names who sent a message: an agent by its name, the planning model, Friday', () => {
    const b = board();
    const from = (kind: string, agent_key: string | null = null) => ({ kind, id: 'agent_c2', agent_key });
    expect(senderName(b, from('agent', 'claude-2'))).toBe('Claude Code 2');
    expect(senderName(b, from('agent', 'nobody-7'))).toBe('nobody-7');
    // Without a key the record has only the sender's id.
    expect(senderName(b, from('agent'))).toBe('agent_c2');
    expect(senderName(b, from('master_brain'))).toBe('Planning model');
    expect(senderName(b, from('system'))).toBe('Friday');
  });

  // The walk of 2026-12-09: a goal card read "claude-1 finished it" once the agent had gone.
  it('names an agent that has gone from the key Friday gave it, and no other key', () => {
    const empty = makeSnapshot({ agents: [], harnesses: [] });
    expect(agentName(empty, 'claude-1')).toBe('Claude Code');
    expect(agentName(empty, 'claude-2')).toBe('Claude Code 2');
    expect(agentName(empty, 'codex-1')).toBe('Codex');
    expect(agentName(empty, 'antigravity-run-1')).toBe('Antigravity');
    expect(agentName(empty, 'antigravity-1')).toBe('Antigravity');
    // The key stays in the tooltip, as for an agent the board knows.
    expect(agentKeyTitle(empty, 'claude-1')).toBe('Agent key: claude-1');
    // A name a person typed says nothing about the product behind it.
    for (const key of ['backend', 'claude', 'claude-x', 'my-claude-1', 'claude-1 ', 'claude-0', 'cursor-1']) {
      expect(productOfKey(key), key).toBeNull();
      expect(agentName(empty, key), key).toBeNull();
    }
    // While the board knows the session, what it runs on wins over the shape of its key.
    const own = makeSnapshot({
      agents: [makeAgent({ agent_key: 'claude-1', harness_id: 'h1' })],
      harnesses: [makeHarness({ harness_id: 'h1', vendor: 'codex' })],
    });
    expect(agentName(own, 'claude-1')).toBe('Codex');
  });

  it('names the agents inside a sentence the service wrote, and leaves paths and other words alone', () => {
    const b = makeSnapshot({
      agents: [makeAgent({ agent_key: 'backend', harness_id: 'h1' })],
      harnesses: [makeHarness({ harness_id: 'h1', vendor: 'codex' })],
    });
    expect(withAgentNames(b, 'waits for “Settings” (codex-1 is working on it)')).toBe(
      'waits for “Settings” (Codex is working on it)',
    );
    expect(withAgentNames(b, 'claude-2 has no session any more')).toBe('Claude Code 2 has no session any more');
    // A key a person typed is named while the board knows its session.
    expect(withAgentNames(b, 'backend cannot take it now: backend is busy')).toBe(
      'Codex cannot take it now: Codex is busy',
    );
    // Not part of a path, a file name or a longer word.
    for (const text of [
      'see docs/codex-1.md',
      'codex-1.log is full',
      'the branch my-claude-1',
      'backend-api waits',
      'codex-1234',
    ]) {
      expect(withAgentNames(b, text), text).toBe(text);
    }
    // Without a board, only the keys Friday gives.
    expect(withAgentNames(null, 'backend waits for codex-1.')).toBe('backend waits for Codex.');
    expect(withAgentNames(b, '')).toBe('');
  });
});
