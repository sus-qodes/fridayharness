/**
 * Who answers the next message (2026-12-05): "Friday picks", the agents connected now, and the
 * tools Friday can start by itself on this computer, offered as tools. And the text typed while a
 * first message is on its way: it goes along into the conversation that message makes.
 */
import type { AgentHost, ConversationTurn, UiSnapshot } from '@friday/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type as typeInto } from '../panels/test-support.js';
import { type Answers, makeContext } from '../test/context.js';
import { makeAgent, makeHarness, makeSnapshot } from '../test/fixtures.js';
import { h } from '../ui/dom.js';
import { startableHosts } from './composer.js';
import { type ChatView, mountChat } from './index.js';
import { readChatMemory } from './state.js';
import { CONV, CONV_2, MemoryStorage, makeConversation, makeMessage, makeReply } from './test-support.js';

const TURNS = `/conversations/${CONV}/turns`;

function host(overrides: Partial<AgentHost> & { host: AgentHost['host'] }): AgentHost {
  return { found: true, version: '1.0.0', supported: true, path: 'C:/bin/tool', reason: null, ...overrides };
}

const HOSTS: AgentHost[] = [
  host({ host: 'claude-code', sign_in: 'subscription' }),
  host({ host: 'codex', sign_in: 'signed_in' }),
  host({ host: 'antigravity' }),
  host({ host: 'cursor', sign_in: 'subscription' }),
];

async function settle(times = 60): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

const views: ChatView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  document.body.replaceChildren();
});

async function setup(o: { snapshot?: UiSnapshot; answers?: Answers; storage?: MemoryStorage } = {}) {
  const ctx = makeContext({
    snapshot: o.snapshot ?? makeSnapshot(),
    answers: {
      'GET /conversations': { conversations: [makeConversation()] },
      [`GET /conversations/${CONV}`]: { conversation: makeConversation(), turns: [makeMessage(), makeReply()] },
      'GET /models': { models: [] },
      'GET /agent-hosts': { hosts: HOSTS },
      [`POST ${TURNS}`]: {},
      ...o.answers,
    },
  });
  ctx.store.patch('ui', { activeView: 'chat' });
  const storage = o.storage ?? new MemoryStorage();
  const container = h('div');
  document.body.append(container);
  const view = mountChat(ctx, container, { storage });
  views.push(view);
  await settle();
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => view.el.querySelector<T>(selector);
  const input = () => q<HTMLTextAreaElement>('.ch-input') as HTMLTextAreaElement;
  const send = () => q<HTMLButtonElement>('.ch-send') as HTMLButtonElement;
  const openPick = async () => {
    (q('.ch-pick') as HTMLButtonElement).click();
    await settle();
    return Array.from(view.el.querySelectorAll<HTMLSelectElement>('.ch-pick-panel select'));
  };
  const agentOptions = () =>
    Array.from((view.el.querySelector('.ch-pick-panel select') as HTMLSelectElement).querySelectorAll('option')).map(
      (o2) => [o2.value, o2.textContent],
    );
  return { ctx, view, q, input, send, openPick, agentOptions, storage };
}

describe('the Chat: who answers the next message', () => {
  it('offers "Friday picks", the connected agents, and the tools Friday can start here, as tools', async () => {
    const t = await setup({
      snapshot: makeSnapshot({
        agents: [
          makeAgent({ agent_key: 'codex-1', harness_id: 'h_codex' }),
          makeAgent({ agent_id: 'agent_gone', agent_key: 'claude-9', status: 'DISCONNECTED', harness_id: 'h_claude' }),
        ],
        harnesses: [
          makeHarness({ harness_id: 'h_codex', vendor: 'codex' }),
          makeHarness({ harness_id: 'h_claude', vendor: 'claude-code' }),
        ],
      }),
    });
    await t.openPick();
    expect(t.ctx.transport.to('GET', '/agent-hosts')).toHaveLength(1);
    expect(t.agentOptions()).toEqual([
      ['', 'Friday picks'],
      // Connected now; the agent that is not at a session is not offered.
      ['codex-1', 'codex-1 · Codex'],
      // What Friday starts by itself: the pick names the tool, never an agent that does not exist yet.
      ['claude-code', 'Claude Code (Friday starts it)'],
      ['codex', 'Codex (Friday starts it)'],
      ['antigravity', 'Antigravity (Friday starts it)'],
    ]);
  });

  it('a tool that is picked is sent as the tool, and the box says so by its name', async () => {
    const t = await setup();
    const [agent] = await t.openPick();
    (agent as HTMLSelectElement).value = 'codex';
    (agent as HTMLSelectElement).dispatchEvent(new Event('change', { bubbles: true }));
    expect(t.q('.ch-pick-label')?.textContent).toBe('Codex');
    expect(t.q('.ch-pick')?.classList.contains('ch-pick-set')).toBe(true);
    (t.q('.ch-mode[data-mode="do"]') as HTMLButtonElement).click();
    typeInto(t.input(), 'round to two places');
    t.send().click();
    await settle();
    expect(t.ctx.transport.to('POST', TURNS)[0]?.body).toEqual({
      text: 'round to two places',
      mode: 'do',
      pick: { agent: 'codex', model: null, effort: null },
    });
    // After the send it is Friday's pick again.
    expect(t.q('.ch-pick-label')?.textContent).toBe('Friday picks');
  });

  it('offers only what is ready on this computer: found, supported, signed in without a charged key', async () => {
    expect(startableHosts(HOSTS)).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(
      startableHosts([
        host({ host: 'claude-code', found: false }),
        host({ host: 'codex', sign_in: 'api_key' }),
        host({ host: 'antigravity', supported: false }),
      ]),
    ).toEqual([]);
    expect(
      startableHosts([host({ host: 'claude-code', sign_in: 'none' }), host({ host: 'codex', sign_in: 'unknown' })]),
    ).toEqual(['codex']);
    expect(startableHosts(null)).toEqual([]);

    const t = await setup({
      answers: {
        'GET /agent-hosts': { hosts: [host({ host: 'codex', sign_in: 'api_key' }), host({ host: 'antigravity' })] },
      },
    });
    await t.openPick();
    expect(t.agentOptions()).toEqual([
      ['', 'Friday picks'],
      ['antigravity', 'Antigravity (Friday starts it)'],
    ]);
  });

  it('without the list of tools the connected agents are still offered, and it is asked for again', async () => {
    let fail = true;
    const t = await setup({
      snapshot: makeSnapshot({
        agents: [makeAgent({ agent_key: 'codex-1', harness_id: 'h_codex' })],
        harnesses: [makeHarness({ harness_id: 'h_codex', vendor: 'codex' })],
      }),
      answers: {
        'GET /agent-hosts': () => {
          if (fail) throw new Error('unreachable');
          return { hosts: HOSTS };
        },
      },
    });
    await t.openPick();
    expect(t.agentOptions()).toEqual([
      ['', 'Friday picks'],
      ['codex-1', 'codex-1 · Codex'],
    ]);
    fail = false;
    // Closed and opened again: the tools are read now.
    await t.openPick();
    await t.openPick();
    expect(t.agentOptions().map(([value]) => value)).toEqual(['', 'codex-1', 'claude-code', 'codex', 'antigravity']);
  });
});

describe('the Chat: text typed while the first message is on its way', () => {
  const made = makeConversation({ id: CONV_2, title: 'Where is the tax added?' });
  const first: ConversationTurn = makeMessage({ id: 'turn_first', text: 'Where is the tax added?', status: 'running' });

  /** A new conversation whose first send answers only when the test lets it. */
  async function newConversation() {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let list: ReturnType<typeof makeConversation>[] = [];
    const t = await setup({
      answers: {
        'GET /conversations': () => ({ conversations: list }),
        'POST /conversations': async () => {
          await held;
          list = [made];
          return { conversation: made, turn: first };
        },
        [`GET /conversations/${CONV_2}`]: { conversation: made, turns: [first] },
      },
    });
    expect(t.view.el.dataset.state).toBe('new');
    return { ...t, release };
  }

  it('is carried into the conversation that message made: the box keeps it, and so does its draft', async () => {
    const t = await newConversation();
    typeInto(t.input(), 'Where is the tax added?');
    t.send().click();
    await settle();
    expect(t.send().textContent).toBe('Sending…');
    // The answer is not here yet, and the person goes on typing.
    typeInto(t.input(), 'And is it rounded before or after?');
    t.release();
    await settle();

    expect(t.view.model.state.openId).toBe(CONV_2);
    expect(t.view.el.dataset.state).toBe('open');
    expect(t.view.el.querySelector('.ch-msg-text')?.textContent).toBe('Where is the tax added?');
    // The same box, now under the timeline, still holds what was typed.
    expect(t.q('.ch-foot .ch-input')).toBe(t.input());
    expect(t.input().value).toBe('And is it rounded before or after?');
    const memory = readChatMemory(t.ctx.api.projectId, t.storage);
    expect(memory.drafts).toEqual({ [CONV_2]: 'And is it rounded before or after?' });
    // It is sent into that conversation, not as another new one.
    t.send().click();
    await settle();
    expect(t.ctx.transport.to('POST', '/conversations')).toHaveLength(1);
    expect(t.ctx.transport.to('POST', `/conversations/${CONV_2}/turns`)[0]?.body).toEqual({
      text: 'And is it rounded before or after?',
      mode: 'ask',
    });
  });

  it('with nothing typed meanwhile the box is empty and no draft is left behind', async () => {
    const t = await newConversation();
    typeInto(t.input(), 'Where is the tax added?');
    t.send().click();
    await settle();
    t.release();
    await settle();
    expect(t.view.model.state.openId).toBe(CONV_2);
    expect(t.input().value).toBe('');
    expect(readChatMemory(t.ctx.api.projectId, t.storage).drafts).toEqual({});
  });

  it('a person who opened another conversation meanwhile keeps their text where they typed it', async () => {
    const t = await newConversation();
    typeInto(t.input(), 'Where is the tax added?');
    t.send().click();
    await settle();
    typeInto(t.input(), 'A second thought for a new conversation');
    t.view.model.open(CONV);
    await settle();
    t.release();
    await settle();
    // The message made its conversation, which is in the list; the open one is the one they chose.
    expect(t.view.model.state.openId).toBe(CONV);
    expect(t.view.model.state.list?.map((c) => c.id)).toContain(CONV_2);
    expect(readChatMemory(t.ctx.api.projectId, t.storage).drafts).toEqual({
      new: 'A second thought for a new conversation',
    });
  });
});
