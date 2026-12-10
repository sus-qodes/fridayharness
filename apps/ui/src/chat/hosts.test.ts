/**
 * Where each tool stands, in the Chat's header (2026-12-05): "Claude Code: idle", "Codex: available
 * at 3:00 PM", "Antigravity: starting". The words are a rule over the board and the processes Friday
 * started; the view only prints them.
 */
import type { HostBlockView, UiSnapshot } from '@friday/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeContext } from '../test/context.js';
import { makeAgent, makeHarness, makeSnapshot } from '../test/fixtures.js';
import { h } from '../ui/dom.js';
import { backWords, hostLine, hostStatuses } from './hosts.js';
import { type ChatView, mountChat } from './index.js';
import { CONV, MemoryStorage, makeConversation, makeMessage, makeReply } from './test-support.js';

/** Ten in the morning on this computer, whatever its time zone. */
const NOW = new Date(2026, 9, 17, 10, 0, 0).getTime();
const AT_THREE = new Date(2026, 9, 17, 15, 0, 0);
const NEXT_WEEK = new Date(2026, 9, 21, 15, 0, 0);

/** The time of day as this computer writes it. */
function clock(t: Date): string {
  return t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function block(overrides: Partial<HostBlockView> = {}): HostBlockView {
  return {
    host: 'codex',
    model: null,
    kind: 'benched',
    detail: 'quota: You have hit your usage limit',
    since: new Date(NOW - 60_000).toISOString(),
    until: AT_THREE.toISOString(),
    ...overrides,
  };
}

/** One agent of a tool, at a live session unless its status says otherwise. */
function tool(host: string, key: string, status = 'AVAILABLE') {
  const harness_id = `harness_${key}`;
  return {
    agent: makeAgent({ agent_id: `agent_${key}`, agent_key: key, status: status as never, harness_id }),
    harness: makeHarness({ harness_id, vendor: host as never }),
  };
}

function board(tools: ReturnType<typeof tool>[], host_blocks: HostBlockView[] = []): UiSnapshot {
  return makeSnapshot({
    agents: tools.map((t) => t.agent),
    harnesses: tools.map((t) => t.harness),
    host_blocks,
  });
}

const lines = (b: UiSnapshot | null, processes: { host: string; status: string; shadow?: boolean }[] | null = null) =>
  hostStatuses(b, processes as never, NOW).map(hostLine);

describe('where each tool stands, in words', () => {
  it('a connected tool with a free agent is ready, one whose agents all have work is working', () => {
    expect(lines(board([tool('claude-code', 'claude-1')]))).toEqual(['Claude Code: idle']);
    expect(lines(board([tool('claude-code', 'claude-1', 'BUSY')]))).toEqual(['Claude Code: running']);
    // One free agent is enough to take the next message.
    expect(lines(board([tool('claude-code', 'claude-1', 'BUSY'), tool('claude-code', 'claude-2')]))).toEqual([
      'Claude Code: idle',
    ]);
    expect(lines(board([tool('codex', 'codex-1', 'ASSIGNED')]))).toEqual(['Codex: running']);
  });

  it('a tool that reached its quota says when it is back, with the day when that is not today', () => {
    const today = hostStatuses(board([tool('codex', 'codex-1')], [block()]), null, NOW);
    expect(today.map(hostLine)).toEqual([`Codex: available at ${clock(AT_THREE)}`]);
    expect(today[0]?.tone).toBe('resting');
    // The fuller line is the one the Agents drawer uses for the same bench.
    expect(today[0]?.detail).toContain('Codex reached its usage limit, so Friday won’t use it until ');
    expect(today[0]?.detail).not.toMatch(/token/i);

    const day = NEXT_WEEK.toLocaleDateString([], { weekday: 'short' });
    expect(lines(board([], [block({ until: NEXT_WEEK.toISOString() })]))).toEqual([
      `Codex: available ${day} at ${clock(NEXT_WEEK)}`,
    ]);
    // No time on record: it still says the tool rests, never a guess.
    expect(lines(board([], [block({ until: null })]))).toEqual(['Codex: unavailable for now']);
    expect(backWords('not a date', NOW)).toBe('unavailable for now');
  });

  it('a bench that ended is over, and one on a single model leaves the tool ready', () => {
    const past = new Date(NOW - 1000).toISOString();
    expect(lines(board([tool('codex', 'codex-1')], [block({ until: past })]))).toEqual(['Codex: idle']);
    const oneModel = block({ model: 'openai/gpt-6.1-sol', detail: 'rate_limit: slow down' });
    expect(lines(board([tool('codex', 'codex-1')], [oneModel]))).toEqual(['Codex: idle']);
    // The same bench with nobody connected is no news of the tool.
    expect(lines(board([], [oneModel]))).toEqual([]);
  });

  it('a tool Friday is starting says so: from its process before it connects, from its agent after', () => {
    expect(lines(board([]), [{ host: 'antigravity', status: 'starting' }])).toEqual(['Antigravity: starting']);
    expect(lines(board([tool('antigravity', 'antigravity-1', 'REGISTERED')]))).toEqual(['Antigravity: starting']);
    // The launcher calls a process "running" as soon as the program is up, long before its agent
    // connects: with no agent of the tool at a live session, that is still starting.
    expect(lines(board([]), [{ host: 'claude-code', status: 'running' }])).toEqual(['Claude Code: starting']);
    expect(
      lines(board([tool('claude-code', 'claude-1', 'DISCONNECTED')]), [{ host: 'claude-code', status: 'running' }]),
    ).toEqual(['Claude Code: starting']);
    // Once its agent is there, the agent says where the tool stands.
    expect(lines(board([tool('claude-code', 'claude-1')]), [{ host: 'claude-code', status: 'running' }])).toEqual([
      'Claude Code: idle',
    ]);
    expect(
      lines(board([tool('claude-code', 'claude-1', 'BUSY')]), [{ host: 'claude-code', status: 'running' }]),
    ).toEqual(['Claude Code: running']);
    // A process that ended or is being stopped says nothing, nor does one that only shadows a session.
    expect(
      lines(board([]), [
        { host: 'codex', status: 'exited' },
        { host: 'codex', status: 'stopping' },
        { host: 'antigravity', status: 'running', shadow: true },
      ]),
    ).toEqual([]);
  });

  it('a tool turned off in the setup of this computer says so while it is connected, and never "ready"', () => {
    const off = (b: UiSnapshot, hosts: string[]): UiSnapshot => ({ ...b, hosts_off: hosts });
    const got = hostStatuses(
      off(board([tool('codex', 'codex-1'), tool('claude-code', 'claude-1')]), ['codex']),
      null,
      NOW,
    );
    expect(got.map(hostLine)).toEqual(['Claude Code: idle', 'Codex: turned off']);
    expect(got[1]?.tone).toBe('off');
    expect(got[1]?.detail).toBe(
      'Codex is turned off in Friday’s setup on this computer, so Friday doesn’t assign it tasks. Turn it on there to use it.',
    );
    // Whatever its agent is at, and while Friday's own process of it is still up.
    expect(lines(off(board([tool('codex', 'codex-1', 'BUSY')]), ['codex']))).toEqual(['Codex: turned off']);
    expect(lines(off(board([]), ['codex']), [{ host: 'codex', status: 'running' }])).toEqual(['Codex: turned off']);
    // It comes before a quota's time: the tool is not back then either.
    expect(lines(off(board([tool('codex', 'codex-1')], [block()]), ['codex']))).toEqual(['Codex: turned off']);
    // With nobody connected it says nothing, like any tool that is not there; nor does a board without the list.
    expect(lines(off(board([]), ['codex']))).toEqual([]);
    expect(lines(off(board([], [block()]), ['codex']))).toEqual([]);
    expect(lines({ ...board([tool('codex', 'codex-1')]), hosts_off: 'codex' as never })).toEqual(['Codex: idle']);
  });

  it('a failed sign-in comes before everything else of that tool', () => {
    const signIn = block({ host: 'claude-code', kind: 'sign_in', detail: 'auth: not signed in', until: null });
    const got = hostStatuses(
      board([tool('claude-code', 'claude-1')], [signIn, block({ host: 'claude-code' })]),
      null,
      NOW,
    );
    expect(got.map(hostLine)).toEqual(['Claude Code: not signed in']);
    expect(got[0]?.tone).toBe('blocked');
    expect(got[0]?.detail).toContain('Sign in to Claude Code');
  });

  it('lists one item per tool, the ones Friday starts first, and leaves out who is not connected', () => {
    const b = board(
      [
        tool('cursor', 'cursor-1'),
        tool('antigravity', 'antigravity-1', 'REGISTERED'),
        tool('codex', 'codex-1'),
        tool('claude-code', 'claude-1', 'BUSY'),
        tool('claude-code', 'claude-2', 'DISCONNECTED'),
        tool('gemini', 'gemini-1', 'DISCONNECTED'),
        {
          ...tool('opencode', 'shadow-1'),
          agent: makeAgent({ agent_key: 'shadow-1', shadow: true, harness_id: 'harness_shadow-1' }),
        },
      ],
      [block()],
    );
    expect(lines(b)).toEqual([
      'Claude Code: running',
      `Codex: available at ${clock(AT_THREE)}`,
      'Antigravity: starting',
      'Cursor: idle',
    ]);
    expect(lines(null)).toEqual([]);
    expect(lines(makeSnapshot())).toEqual([]);
  });
});

// ---------------------------------------------------------------- in the Chat's header

const views: ChatView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
});

async function settle(times = 60): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

async function mount(snapshot: UiSnapshot, processes: { host: string; status: string }[] = []) {
  const ctx = makeContext({
    snapshot,
    answers: {
      'GET /conversations': { conversations: [makeConversation()] },
      [`GET /conversations/${CONV}`]: { conversation: makeConversation(), turns: [makeMessage(), makeReply()] },
      'GET /agent-processes': { processes, profiles: [] },
    },
  });
  ctx.clock.now = NOW;
  ctx.store.patch('ui', { activeView: 'chat' });
  const container = h('div');
  document.body.append(container);
  const view = mountChat(ctx, container, { storage: new MemoryStorage() });
  views.push(view);
  await settle();
  const items = () => Array.from(view.el.querySelectorAll<HTMLElement>('.ch-head-status .ch-host'));
  return { ctx, view, items, slot: view.el.querySelector('.ch-head-status') as HTMLElement };
}

describe('the Chat: where each tool stands, in the header', () => {
  it('says ready, back at a time, and starting, one short item per tool, never a number of tokens', async () => {
    const t = await mount(board([tool('claude-code', 'claude-1'), tool('codex', 'codex-1')], [block()]), [
      { host: 'antigravity', status: 'starting' },
    ]);
    expect(t.items().map((i) => i.textContent)).toEqual([
      'Claude Code: idle',
      `Codex: available at ${clock(AT_THREE)}`,
      'Antigravity: starting',
    ]);
    expect(t.items().map((i) => i.dataset.tone)).toEqual(['ready', 'resting', 'starting']);
    expect(t.slot.hidden).toBe(false);
    expect(t.slot.getAttribute('aria-label')).toBe('Agent status');
    // Why Codex rests is one hover away, in a sentence.
    expect(t.items()[1]?.title).toContain('Codex reached its usage limit');
    expect(t.slot.textContent).not.toMatch(/token|harness|bench|\d{4,}/i);
    expect(t.ctx.transport.to('GET', '/agent-processes')).toHaveLength(1);
  });

  it('says starting for the whole time Friday starts a worker, then what its agent says', async () => {
    // The program is up ("running") and its agent has not connected: the header must not be empty.
    const t = await mount(makeSnapshot(), [{ host: 'claude-code', status: 'running' }]);
    expect(t.slot.hidden).toBe(false);
    expect(t.items().map((i) => i.textContent)).toEqual(['Claude Code: starting']);
    expect(t.items()[0]?.dataset.tone).toBe('starting');
    t.ctx.board(board([tool('claude-code', 'claude-1', 'BUSY')]));
    await settle();
    expect(t.items().map((i) => i.textContent)).toEqual(['Claude Code: running']);
  });

  it('follows the board: a tool that connects, one that comes back', async () => {
    const t = await mount(board([tool('codex', 'codex-1')], [block()]));
    expect(t.items().map((i) => i.textContent)).toEqual([`Codex: available at ${clock(AT_THREE)}`]);
    t.ctx.board(board([tool('codex', 'codex-1'), tool('claude-code', 'claude-1', 'BUSY')]));
    await settle();
    expect(t.items().map((i) => i.textContent)).toEqual(['Claude Code: running', 'Codex: idle']);
  });

  it('a tool comes back at its time by itself, without anything new on the board', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const soon = new Date(NOW + 60_000);
    const t = await mount(board([tool('codex', 'codex-1')], [block({ until: soon.toISOString() })]));
    expect(t.items().map((i) => i.textContent)).toEqual([`Codex: available at ${clock(soon)}`]);
    t.ctx.clock.now = NOW + 61_000;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(t.items().map((i) => i.textContent)).toEqual(['Codex: idle']);
  });

  it('shows nothing while no tool is connected, and reads no process while another view shows', async () => {
    const t = await mount(makeSnapshot());
    expect(t.slot.hidden).toBe(true);
    expect(t.items()).toEqual([]);

    const ctx = makeContext({ snapshot: board([tool('codex', 'codex-1')]) });
    ctx.store.patch('ui', { activeView: 'canvas' });
    const container = h('div');
    document.body.append(container);
    views.push(mountChat(ctx, container, { storage: new MemoryStorage() }));
    ctx.board(board([tool('codex', 'codex-1', 'BUSY')]));
    await settle();
    expect(ctx.transport.calls).toHaveLength(0);
  });
});
