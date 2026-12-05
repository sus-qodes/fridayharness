import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConversationDetail, ConversationTurn, UiSnapshot } from '@friday/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FridayApi } from '../api/client.js';
import { buttonBy, type as typeInto } from '../panels/test-support.js';
import { ApiError } from '../platform/transport.js';
import type { DesktopCommands } from '../shell/context.js';
import { leaveSettings, openConversation } from '../shell/context.js';
import type { ActivityState } from '../store/state.js';
import { Dispatcher } from '../sync/dispatcher.js';
import { type Answers, FakeTransport, makeContext, type TestContext } from '../test/context.js';
import {
  makeAgent,
  makeApproval,
  makeEscalation,
  makeEvent,
  makeGoal,
  makeHarness,
  makePlan,
  makeSnapshot,
  makeTask,
  PID,
} from '../test/fixtures.js';
import { h } from '../ui/dom.js';
import { type ChatView, mountChat, openGoalConversation, TIMES_TICK_MS } from './index.js';
import { ChatMemoryStore, readChatMemory } from './state.js';
import {
  CONV,
  CONV_2,
  MemoryStorage,
  makeAttempt,
  makeConversation,
  makeMessage,
  makeReply,
  makeWork,
  TASK,
} from './test-support.js';

const READY = {
  planner_available: true,
  provider: 'claude-code',
  model: 'claude-sonnet-4-5',
} as UiSnapshot['brain'];
const TURNS = `/conversations/${CONV}/turns`;
const T_END = '2026-10-17T10:05:00.000Z';

/** Lets the fake answers (microtasks) arrive, with or without fake timers. */
async function settle(times = 60): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function detailOf(turns: ConversationTurn[], id = CONV): ConversationDetail {
  return { conversation: makeConversation({ id }), turns };
}

/** The Chat's stylesheet, without its comments. */
const stylesheet = (): string =>
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'styles', 'chat.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );

const views: ChatView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
});

interface SetupOptions {
  answers?: Answers;
  snapshot?: UiSnapshot;
  turns?: ConversationTurn[];
  storage?: MemoryStorage;
  /** The view the shell shows when the Chat mounts (default the Chat). */
  view?: 'chat' | 'canvas';
  desktop?: boolean;
}

async function setup(o: SetupOptions = {}) {
  const base = makeContext({
    snapshot: o.snapshot ?? makeSnapshot({ brain: READY }),
    answers: {
      'GET /conversations': { conversations: [makeConversation()] },
      [`GET /conversations/${CONV}`]: detailOf(o.turns ?? [makeMessage(), makeReply()]),
      'GET /setup': { workspace: { branch: 'main' } },
      ...o.answers,
    },
  });
  const opened: { path: string; line?: number }[] = [];
  const ctx: TestContext = Object.assign(base, {
    platform: {
      ...base.platform,
      openInEditor: (path: string, line?: number) => {
        opened.push({ path, ...(line ? { line } : {}) });
      },
      ...(o.desktop ? { kind: 'desktop' as const, desktop: {} as DesktopCommands } : {}),
    },
  });
  ctx.store.patch('ui', { activeView: o.view ?? 'chat' });
  const storage = o.storage ?? new MemoryStorage();
  const container = h('div');
  document.body.append(container);
  const view = mountChat(ctx, container, { storage });
  views.push(view);
  await settle();
  const el = view.el;
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => el.querySelector<T>(selector);
  const all = <T extends HTMLElement = HTMLElement>(selector: string) => Array.from(el.querySelectorAll<T>(selector));
  const input = () => q<HTMLTextAreaElement>('.ch-input') as HTMLTextAreaElement;
  const sendBtn = () => q<HTMLButtonElement>('.ch-send') as HTMLButtonElement;
  const mode = (m: 'ask' | 'do' | 'plan') => q<HTMLButtonElement>(`.ch-mode[data-mode="${m}"]`) as HTMLButtonElement;
  const pressed = () => all('.ch-mode[aria-pressed="true"]').map((b) => b.dataset.mode);
  const key = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    input().dispatchEvent(event);
    return event;
  };
  const posts = (path: string) => ctx.transport.to('POST', path);
  return { ctx, view, el, q, all, input, sendBtn, mode, pressed, key, posts, storage, opened, container };
}

// ---------------------------------------------------------------- the list

describe('the Chat: the list of conversations', () => {
  it('shows the one changed last first, with its title, last line, state and unread dot', async () => {
    const t = await setup({
      answers: {
        'GET /conversations': {
          conversations: [
            makeConversation({ id: 'conv_idle', title: 'Old question', updated_at: '2026-10-17T06:00:00.000Z' }),
            makeConversation({
              id: 'conv_wait',
              title: 'Needs a decision',
              state: 'waiting',
              waiting: 2,
              unread: true,
              updated_at: '2026-10-17T09:59:00.000Z',
            }),
            makeConversation({
              id: 'conv_work',
              title: 'Fix the price',
              state: 'working',
              last_text: 'fix the price',
              last_author: 'human',
              updated_at: '2026-10-17T09:00:00.000Z',
            }),
            makeConversation({ id: 'conv_queue', state: 'queued', updated_at: '2026-10-17T08:00:00.000Z' }),
            makeConversation({ id: 'conv_fail', state: 'failed', updated_at: '2026-10-17T07:00:00.000Z' }),
          ],
        },
        'GET /conversations/conv_wait': detailOf([], 'conv_wait'),
      },
    });
    const rows = t.all('.ch-item');
    expect(rows.map((r) => r.dataset.conversation)).toEqual([
      'conv_wait',
      'conv_work',
      'conv_queue',
      'conv_fail',
      'conv_idle',
    ]);
    const words = (id: string) => {
      const row = t.q(`.ch-item[data-conversation="${id}"]`) as HTMLElement;
      const badge = row.querySelector('.ch-row-state') as HTMLElement;
      return {
        title: row.querySelector('.ch-row-title')?.textContent,
        line: row.querySelector('.ch-row-line')?.textContent,
        state: badge.hidden ? null : badge.textContent,
        tone: badge.dataset.tone,
        unread: !(row.querySelector('.ch-unread') as HTMLElement).hidden,
      };
    };
    expect(words('conv_wait')).toMatchObject({
      title: 'Needs a decision',
      state: 'Waiting for you · 2',
      tone: 'waiting',
      unread: true,
    });
    expect(words('conv_work')).toMatchObject({ state: 'Working', line: 'You: fix the price', unread: false });
    expect(words('conv_queue').state).toBe('Queued');
    expect(words('conv_fail').state).toBe('Failed');
    expect(words('conv_idle')).toMatchObject({ title: 'Old question', state: null, unread: false });
    // The newest is the open one, and says so to a screen reader.
    expect(t.q('.ch-item-open')?.dataset.conversation).toBe('conv_wait');
    expect(t.q('.ch-item-open .ch-row')?.getAttribute('aria-current')).toBe('true');
    expect(t.q('.ch-side-title')?.textContent).toBe('Conversations in shop');
  });

  it('every row and "New conversation" is a button: the list is walked with the keyboard', async () => {
    const t = await setup({
      answers: {
        'GET /conversations': { conversations: [makeConversation(), makeConversation({ id: CONV_2, title: 'Two' })] },
        [`GET /conversations/${CONV_2}`]: detailOf([makeMessage({ text: 'from the second' })], CONV_2),
      },
    });
    const controls = t.all<HTMLButtonElement>('.ch-side button');
    expect(controls.map((b) => b.tagName)).toEqual(['BUTTON', 'BUTTON', 'BUTTON', 'BUTTON']);
    for (const b of controls) expect(b.type).toBe('button');
    expect(controls[0]?.textContent).toBe('New conversation');
    // Opening a row shows that conversation; the row that was focused keeps its place in the page.
    const second = t.q<HTMLButtonElement>(`.ch-item[data-conversation="${CONV_2}"] .ch-row`) as HTMLButtonElement;
    second.focus();
    second.click();
    await settle();
    expect(document.activeElement).toBe(second);
    expect(t.q('.ch-msg-text')?.textContent).toBe('from the second');
    expect(t.q('.ch-item-open')?.dataset.conversation).toBe(CONV_2);
  });

  it('says when there are none yet, and when they could not be read, with a way to try again', async () => {
    let fail = true;
    const t = await setup({
      answers: {
        'GET /conversations': () => {
          if (fail) throw new ApiError(503, 'COS-9000', 'unavailable', 'Friday is restarting');
          return { conversations: [] };
        },
      },
    });
    const error = t.q('.ch-side-error') as HTMLElement;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain('The conversations could not be read: Friday is restarting');
    fail = false;
    buttonBy(error, 'Try again').click();
    await settle();
    expect(error.hidden).toBe(true);
    expect(t.q('.ch-side-note')?.textContent).toBe('No conversations yet. Your first message starts one.');
  });

  it('keeps out of sight what the page hides: no display of its own wins over the attribute', () => {
    const css = stylesheet();
    // Every part the Chat shows and hides with `hidden`, and that the stylesheet (or .btn) lays out.
    for (const name of [
      'ch-side-error',
      'ch-list',
      'ch-retry',
      'ch-note',
      'ch-timeline',
      'ch-empty',
      'ch-foot',
      'ch-head',
      'ch-head-status',
      'ch-live',
      'ch-decisions',
      'ch-pick-panel',
      'ch-plan-note',
      'ch-composer-error',
      'ch-context-chip',
    ]) {
      const rule = new RegExp(`\\.${name}\\[hidden\\][^{}]*\\{\\s*display:\\s*none;\\s*\\}`);
      expect(rule.test(css), name).toBe(true);
    }
  });

  it('shows a hostile title and last line as text', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const t = await setup({
      answers: {
        'GET /conversations': { conversations: [makeConversation({ title: hostile, last_text: hostile })] },
        [`GET /conversations/${CONV}`]: {
          conversation: makeConversation({ title: hostile }),
          turns: [makeMessage({ text: hostile }), makeReply({ text: hostile })],
        },
      },
    });
    expect(t.el.querySelector('img')).toBeNull();
    expect(t.q('.ch-row-title')?.textContent).toBe(hostile);
    expect(t.q('.ch-title')?.textContent).toBe(hostile);
    expect(t.q('.ch-msg-text')?.textContent).toBe(hostile);
    expect(t.q('.ch-reply-text')?.textContent).toContain(hostile);
  });
});

// ---------------------------------------------------------------- the timeline

describe('the Chat: the timeline', () => {
  it('shows a message with its one reply under it, and who wrote the reply, never a token count', async () => {
    const t = await setup({
      turns: [
        makeReply({ position: 2 }),
        makeMessage({ position: 1, mode: 'do' }),
        makeMessage({ id: 'turn_3', position: 3, text: 'and the tax?', status: 'answered' }),
        makeReply({ id: 'turn_4', position: 4, reply_to: 'turn_3', author: 'system', agent: null, text: 'Noted.' }),
      ],
    });
    const rows = t.all('.ch-turn');
    expect(rows).toHaveLength(2);
    const first = rows[0] as HTMLElement;
    expect(first.dataset.status).toBe('answered');
    expect(first.querySelector('.ch-msg-text')?.textContent).toBe('Where is the menu price rounded?');
    expect(first.querySelector('.ch-mode-tag')?.textContent).toBe('Do');
    expect(first.querySelectorAll('.ch-reply')).toHaveLength(1);
    expect(first.querySelector('.ch-reply .ch-who')?.textContent).toBe('Claude Code');
    expect(first.querySelector('.ch-reply .ch-model')?.textContent).toBeTruthy();
    // The message stands before its reply.
    expect(first.querySelector('.ch-msg')?.compareDocumentPosition(first.querySelector('.ch-reply') as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    // A reply of Friday's own names Friday, and offers no "Make this change"; nor does the reply of a Do.
    const second = rows[1] as HTMLElement;
    expect(second.querySelector('.ch-reply .ch-who')?.textContent).toBe('Friday');
    expect(second.querySelector('.ch-reply-actions')).toBeNull();
    expect(first.querySelector('.ch-reply-actions')).toBeNull();
    expect(t.el.textContent).not.toMatch(/token/i);
    expect(t.q('.ch-title')?.textContent).toBe('Where is the menu price rounded?');
  });

  it('a running message says where its work stands, with Stop, and nothing else to press', async () => {
    const running = makeMessage({
      status: 'running',
      mode: 'do',
      agent: { key: 'codex-1', host: 'codex', label: 'Codex', model: 'gpt-5', effort: null },
      work: makeWork({
        task_status: 'RUNNING',
        workspace: { branch: 'friday/task-aa01', path: 'C:/demo/shop/.friday/worktrees/aa01', isolated: true },
        attempts: [makeAttempt({ host: 'codex', host_label: 'Codex' })],
        checks: [
          { name: 'unit tests', outcome: 'PASSED' },
          { name: 'lint', outcome: 'FAILED' },
        ],
        verification: 'pending',
        changed_paths: ['src/menu/menu.service.ts', 'src/menu/price.ts'],
      }),
    });
    const t = await setup({ turns: [running] });
    const work = t.q('.ch-work-running') as HTMLElement;
    expect(t.q('.ch-turn')?.dataset.status).toBe('running');
    expect(work.querySelector('[role="status"]')?.textContent).toBe('Codex is working');
    expect(work.dataset.tone).toBe('working');
    expect(buttonBy(work, 'Stop').dataset.act).toBe('stop');
    expect(work.querySelector('.ch-space')?.textContent).toContain('Works in its own copy of the project');
    expect(work.querySelector('.ch-space')?.textContent).toContain('friday/task-aa01');
    expect(Array.from(work.querySelectorAll('.ch-checks li')).map((li) => li.textContent)).toEqual([
      'unit testsPassed',
      'lintFailed',
    ]);
    expect(work.querySelector('.ch-verification')?.textContent).toBe('Waiting to be checked');
    expect(work.querySelector('.ch-fold-files summary')?.textContent).toBe('2 files changed');
    expect(t.q('.ch-queued')).toBeNull();
    expect(t.q('.ch-ended')).toBeNull();
    expect(t.q('.ch-reply')).toBeNull();
    // A changed file opens what changed in it.
    (work.querySelector('.ch-files .ch-file') as HTMLButtonElement).click();
    expect(t.ctx.store.select('ui').drawer).toEqual({ kind: 'diff', id: TASK, path: 'src/menu/menu.service.ts' });
    // The Chat stays the view under the drawer.
    expect(t.ctx.store.select('ui').activeView).toBe('chat');
  });

  it('gives the daemon’s reason while the work has not started', async () => {
    const t = await setup({
      turns: [
        makeMessage({
          status: 'running',
          mode: 'do',
          work: makeWork({ task_status: 'READY', wait: { code: 'no_worker', text: 'No agent is connected.' } }),
        }),
      ],
    });
    const work = t.q('.ch-work-running') as HTMLElement;
    expect(work.dataset.tone).toBe('waiting');
    expect(work.querySelector('[role="status"]')?.textContent).toBe('Waiting to start');
    expect(work.querySelector('.ch-work-detail')?.textContent).toBe('No agent is connected.');
  });

  it('a queued message says "Queued", with Cancel; Cancel takes it out of the line without asking', async () => {
    const running = makeMessage({ status: 'running', mode: 'do', work: makeWork() });
    const queued = makeMessage({ id: 'turn_q', position: 2, status: 'queued', mode: 'do', text: 'then the tax' });
    let turns = [running, queued];
    const t = await setup({
      answers: {
        [`GET /conversations/${CONV}`]: () => detailOf(turns),
        [`POST ${TURNS}/turn_q/cancel`]: () => {
          turns = [running, { ...queued, status: 'cancelled' }];
          return { turn: turns[1] };
        },
      },
    });
    const row = t.q('.ch-turn[data-turn="turn_q"]') as HTMLElement;
    expect(row.dataset.status).toBe('queued');
    expect(row.querySelector('.ch-queued-text')?.textContent).toMatch(/^Queued/);
    expect(row.querySelector('.ch-stop')).toBeNull();
    buttonBy(row, 'Cancel').click();
    await settle();
    expect(t.posts(`${TURNS}/turn_q/cancel`)).toHaveLength(1);
    expect(t.ctx.confirms).toHaveLength(0);
    // What the daemon answered shows at once.
    expect(row.dataset.status).toBe('cancelled');
    expect(row.querySelector('.ch-queued')).toBeNull();
  });

  it('Stop in a browser asks first, and stops only on a yes', async () => {
    const running = makeMessage({ status: 'running', mode: 'do', work: makeWork() });
    let turns = [running];
    const t = await setup({
      answers: {
        [`GET /conversations/${CONV}`]: () => detailOf(turns),
        [`POST ${TURNS}/${running.id}/cancel`]: () => {
          turns = [{ ...running, status: 'cancelled' }];
          return { turn: turns[0] };
        },
      },
    });
    t.ctx.confirmAnswer = false;
    buttonBy(t.el, 'Stop').click();
    await settle();
    expect(t.ctx.confirms).toHaveLength(1);
    expect(t.ctx.confirms[0]?.title).toBe('Stop this work?');
    expect(t.posts(`${TURNS}/${running.id}/cancel`)).toHaveLength(0);
    t.ctx.confirmAnswer = true;
    buttonBy(t.el, 'Stop').click();
    await settle();
    expect(t.posts(`${TURNS}/${running.id}/cancel`)).toHaveLength(1);
    expect(t.q('.ch-turn')?.dataset.status).toBe('cancelled');
  });

  it('Stop in the desktop app adds no question of its own: the app asks in its own dialog', async () => {
    const running = makeMessage({ status: 'running', mode: 'do', work: makeWork() });
    const t = await setup({
      desktop: true,
      turns: [running],
      answers: { [`POST ${TURNS}/${running.id}/cancel`]: { turn: { ...running, status: 'cancelled' } } },
    });
    buttonBy(t.el, 'Stop').click();
    await settle();
    expect(t.ctx.confirms).toHaveLength(0);
    expect(t.posts(`${TURNS}/${running.id}/cancel`)).toHaveLength(1);
  });

  it('a stop the daemon refuses says so and leaves the message as it is', async () => {
    const running = makeMessage({ status: 'running', mode: 'do', work: makeWork() });
    const t = await setup({
      turns: [running],
      answers: {
        [`POST ${TURNS}/${running.id}/cancel`]: () => {
          throw new ApiError(409, 'COS-2002', 'invalid_state_transition', 'already answered');
        },
      },
    });
    buttonBy(t.el, 'Stop').click();
    await settle();
    expect(t.ctx.toasts.at(-1)).toMatchObject({ kind: 'error', text: 'Stop the work' });
    expect(t.q('.ch-turn')?.dataset.status).toBe('running');
    expect(buttonBy(t.el, 'Stop').disabled).toBe(false);
  });

  it('a failed and a stopped message say so in plain words; "Try again" sends the same text the same way', async () => {
    const failed = makeMessage({
      status: 'failed',
      mode: 'do',
      text: 'fix the rounding',
      pick: { agent: 'codex-1', model: null, effort: 'high' },
      work: makeWork({ task_status: 'FAILED', wait: { code: 'worker_lost', text: 'The worker stopped twice.' } }),
    });
    const stopped = makeMessage({ id: 'turn_c', position: 2, status: 'cancelled', mode: 'ask', text: 'why?' });
    const again = makeMessage({ id: 'turn_again', position: 3, status: 'running', mode: 'do', text: failed.text });
    let turns = [failed, stopped];
    const t = await setup({
      answers: {
        [`GET /conversations/${CONV}`]: () => detailOf(turns),
        [`POST ${TURNS}`]: () => {
          turns = [failed, stopped, again];
          return { turn: again };
        },
      },
    });
    const rows = t.all('.ch-turn');
    expect(rows[0]?.querySelector('.ch-ended')?.getAttribute('data-status')).toBe('failed');
    expect(rows[0]?.querySelector('.ch-ended-text')?.textContent).toBe(
      'This did not get an answer. The worker stopped twice.',
    );
    expect(rows[1]?.querySelector('.ch-ended-text')?.textContent).toBe('This was stopped before it got an answer.');
    expect(rows[0]?.querySelector('.ch-stop')).toBeNull();

    buttonBy(rows[0] as HTMLElement, 'Try again').click();
    await settle();
    expect(t.posts(TURNS)).toHaveLength(1);
    expect(t.posts(TURNS)[0]?.body).toEqual({
      text: 'fix the rounding',
      mode: 'do',
      pick: { agent: 'codex-1', model: null, effort: 'high' },
    });
    // The old message stays as it ended; the new one stands after it.
    expect(t.all('.ch-turn').map((r) => r.dataset.turn)).toEqual([failed.id, 'turn_c', 'turn_again']);
    buttonBy(rows[1] as HTMLElement, 'Try again').click();
    await settle();
    expect(t.posts(TURNS)[1]?.body).toEqual({ text: 'why?', mode: 'ask' });
  });

  it('"Try again" is about the same earlier turn, and gives a plan no choice of agent', async () => {
    const reply = makeReply();
    const failed = makeMessage({
      id: 'turn_act',
      position: 3,
      status: 'failed',
      mode: 'do',
      text: 'Make this change.',
      from_turn: reply.id,
    });
    const plan = makeMessage({
      id: 'turn_plan',
      position: 4,
      status: 'cancelled',
      mode: 'plan',
      text: 'Make a plan for this.',
      from_turn: reply.id,
      pick: { agent: 'codex-1', model: null, effort: null },
    });
    const t = await setup({ turns: [makeMessage(), reply, failed, plan] });
    const row = (id: string) => t.q(`.ch-turn[data-turn="${id}"]`) as HTMLElement;
    buttonBy(row('turn_act'), 'Try again').click();
    await settle();
    // Without the turn it acts on, "Make this change." would name no change.
    expect(t.posts(TURNS)[0]?.body).toEqual({ text: 'Make this change.', mode: 'do', from_turn: reply.id });
    buttonBy(row('turn_plan'), 'Try again').click();
    await settle();
    expect(t.posts(TURNS)[1]?.body).toEqual({ text: 'Make a plan for this.', mode: 'plan', from_turn: reply.id });
  });

  it('shows where the work stands, with Stop, under a reply whose work still goes on', async () => {
    const checking = makeMessage({
      mode: 'do',
      work: makeWork({ task_status: 'VERIFYING', verification: 'pending' }),
    });
    let turns = [checking, makeReply()];
    const t = await setup({
      answers: {
        [`GET /conversations/${CONV}`]: () => detailOf(turns),
        [`POST ${TURNS}/${checking.id}/cancel`]: () => {
          turns = [{ ...checking, work: makeWork({ goal_status: 'ACTIVE', task_status: 'CANCELLED' }) }, makeReply()];
          return { turn: turns[0] };
        },
      },
    });
    const main = t.q('.ch-turn-main') as HTMLElement;
    // The reply first, then its work: the answer is what the person came for.
    expect([...main.children].map((c) => c.className.split(' ')[0])).toEqual(['ch-msg', 'ch-reply', 'ch-work']);
    expect(t.q('.ch-work-running .ch-work-state')?.textContent).toBe('Checking the work');
    expect(t.q('.ch-verification')?.textContent).toBe('Waiting to be checked');
    buttonBy(t.el, 'Stop').click();
    await settle();
    expect(t.posts(`${TURNS}/${checking.id}/cancel`)).toHaveLength(1);
    // Nothing of it is at work any more: the facts stay, Stop goes.
    expect(t.q('.ch-stop')).toBeNull();
    expect(t.q('.ch-work-running')).toBeNull();
  });

  it('offers no Stop under a reply whose work is over, or whose goal ended', async () => {
    for (const work of [
      makeWork({ task_status: 'COMPLETED', verification: 'passed' }),
      makeWork({ task_status: 'FAILED' }),
      makeWork({ goal_status: 'CANCELLED', task_status: 'RUNNING' }),
      makeWork({ goal_status: 'COMPLETED', task_status: null }),
    ]) {
      const t = await setup({ turns: [makeMessage({ mode: 'do', work }), makeReply()] });
      expect(t.q('.ch-stop'), JSON.stringify(work)).toBeNull();
      expect(t.q('.ch-work-running')).toBeNull();
      t.view.destroy();
    }
    for (const status of ['READY', 'ASSIGNED', 'RUNNING', 'WAITING', 'REWORK', 'VERIFYING', 'HARNESS_LOST']) {
      const t = await setup({
        turns: [makeMessage({ mode: 'do', work: makeWork({ task_status: status }) }), makeReply()],
      });
      expect(t.q('.ch-stop'), status).not.toBeNull();
      t.view.destroy();
    }
  });

  it('handed-in work that waits to be checked has no Stop and no "what it does now": the worker has finished', async () => {
    const agent = { key: 'claude-1', host: 'claude-code', label: 'Claude Code', model: null, effort: null };
    const activity = (changed: string, at: number): Partial<ActivityState> => ({
      agents: {
        'claude-1': {
          current: { at: 1, tool: 'Bash', kind: 'command', target: 'pnpm test', decision: 'allow', taskId: TASK },
          log: [{ at: 1, sequence: 11, stream: 'tool', text: 'Bash pnpm test' }],
          usage: { cost_usd: 0, input_tokens: 0, output_tokens: 0 },
          model: null,
        },
      },
      files: { [TASK]: [{ path: changed, at }] },
    });
    const working = makeMessage({ status: 'running', mode: 'do', agent, work: makeWork({ task_status: 'RUNNING' }) });
    let turns: ConversationTurn[] = [working];
    const t = await setup({ answers: { [`GET /conversations/${CONV}`]: () => detailOf(turns) } });
    t.ctx.store.patch('activity', activity('src/menu/price.ts', 2));
    // While the worker runs: what it does now, and Stop.
    expect(t.q('.ch-step')?.textContent).toBe('Running a command');
    expect(t.q('.ch-touched')?.textContent).toBe('Changed lately: src/menu/price.ts');
    expect(t.q('.ch-stop')).not.toBeNull();

    // It handed its work in. The event stream still holds its last step: it is not said as "now".
    turns = [
      {
        ...working,
        status: 'answered',
        work: makeWork({ task_status: 'READY_FOR_VERIFICATION', verification: 'pending' }),
      },
      makeReply(),
    ];
    await t.view.model.refresh();
    expect(t.q('.ch-work-running .ch-work-state')?.textContent).toBe('Done, waiting to be checked');
    expect(t.q('.ch-live')).toBeNull();
    expect(t.el.textContent).not.toContain('Running a command');
    expect(t.el.textContent).not.toContain('Changed lately');
    expect(t.q('.ch-stop')).toBeNull();
    // Something new on the event stream draws nothing either.
    t.ctx.store.patch('activity', activity('src/b.ts', 3));
    expect(t.el.textContent).not.toContain('Changed lately');

    // Friday runs the checks: still nothing of the worker's, and the checks can be stopped.
    turns = [{ ...working, status: 'answered', work: makeWork({ task_status: 'VERIFYING' }) }, makeReply()];
    await t.view.model.refresh();
    expect(t.q('.ch-live')).toBeNull();
    expect(t.q('.ch-stop')).not.toBeNull();

    // Sent back to be redone: the worker runs again, and what it does shows again.
    turns = [{ ...working, status: 'answered', work: makeWork({ task_status: 'REWORK' }) }, makeReply()];
    await t.view.model.refresh();
    expect(t.q('.ch-step')?.textContent).toBe('Running a command');
    expect(t.q('.ch-stop')).not.toBeNull();
  });

  it('shows no checks under an answered question unless something in them failed', async () => {
    const work = makeWork({
      goal_status: 'COMPLETED',
      task_status: 'COMPLETED',
      verification: 'passed',
      workspace: { branch: null, path: 'C:/demo/shop', isolated: false },
      checks: [
        { name: 'scope', outcome: 'passed' },
        { name: 'credentials', outcome: 'passed' },
      ],
    });
    const t = await setup({ turns: [makeMessage({ mode: 'ask', work }), makeReply()] });
    expect(t.q('.ch-work')).toBeNull();
    expect(t.el.textContent).not.toContain('Works in the project folder');
    expect(t.el.textContent).not.toContain('Checks passed');
    t.view.destroy();

    // A check failed: the same block is there, with what failed.
    const failed = { ...work, verification: 'failed' as const, checks: [{ name: 'credentials', outcome: 'failed' }] };
    const bad = await setup({ turns: [makeMessage({ mode: 'ask', work: failed }), makeReply()] });
    expect(bad.q('.ch-work .ch-verification')?.textContent).toBe('Checks failed');
    expect(bad.q('.ch-work .ch-space')?.textContent).toContain('Works in the project folder');
    bad.view.destroy();

    // A change that was made keeps its facts: where it worked, its checks, what changed.
    const done = await setup({
      turns: [makeMessage({ mode: 'do', work: { ...work, changed_paths: ['src/a.ts'] } }), makeReply()],
    });
    expect(done.q('.ch-work .ch-verification')?.textContent).toBe('Checks passed');
    expect(done.all('.ch-work .ch-checks li')).toHaveLength(2);
    done.view.destroy();

    // A worker that took over on the way to the answer is still said, in its one line.
    const from = { host: 'claude-code', host_label: 'Claude Code', kind: 'quota', retry_at: null, simulated: false };
    const moved = await setup({
      turns: [
        makeMessage({
          mode: 'ask',
          work: {
            ...work,
            attempts: [
              makeAttempt({ ended_at: '2026-10-17T10:01:00.000Z', outcome: 'HOST_BLOCKED' }),
              makeAttempt({ number: 2, host: 'codex', host_label: 'Codex', failover_from: from, ended_at: T_END }),
            ],
          },
        }),
        makeReply(),
      ],
    });
    expect(moved.all('.ch-work > *').map((e) => e.className)).toEqual(['ch-quota']);
  });

  it('an approved plan whose tasks are worked on says so under the plan, with Stop; one that waits for approval does not', async () => {
    const goalId = 'goal_0000000000000000000000gg01';
    const plan = makeMessage({ mode: 'plan', task_id: null, work: makeWork({ task_status: null }) });
    const task = (n: number, status: string) =>
      makeTask({ task_id: `task_p${n}`, goal_id: goalId, status: status as ReturnType<typeof makeTask>['status'] });
    const board = (statuses: string[]) =>
      makeSnapshot({
        brain: READY,
        goals: [makeGoal({ goal_id: goalId, status: 'ACTIVE' })],
        tasks: statuses.map((status, n) => task(n, status)),
      });
    const t = await setup({
      snapshot: board(['PROPOSED', 'PROPOSED']),
      turns: [plan, makeReply({ author: 'system', agent: null, text: 'A plan of two tasks.' })],
    });
    // The plan waits for the person: its card is where it is decided, and nothing is at work.
    expect(t.q('.ch-stop')).toBeNull();
    t.ctx.board(board(['COMPLETED', 'RUNNING', 'READY']));
    await settle();
    expect(t.q('.ch-work-running .ch-work-state')?.textContent).toBe('The plan is being worked on');
    expect(t.q('.ch-work-detail')?.textContent).toBe('1 of 3 tasks done.');
    expect(t.q('.ch-stop')).not.toBeNull();
    t.ctx.board(board(['COMPLETED', 'COMPLETED', 'COMPLETED']));
    await settle();
    expect(t.q('.ch-stop')).toBeNull();
  });

  it('a plan whose one task waits for the check while another is at work is still worked on, and names the worker of that task', async () => {
    const goalId = 'goal_0000000000000000000000gg01';
    const board = makeSnapshot({
      brain: READY,
      goals: [makeGoal({ goal_id: goalId, status: 'ACTIVE' })],
      tasks: [
        makeTask({ task_id: 'task_p0', goal_id: goalId, status: 'READY_FOR_VERIFICATION', agent_key: 'claude-code-1' }),
        makeTask({ task_id: 'task_p1', goal_id: goalId, status: 'RUNNING', agent_key: 'codex-1' }),
      ],
    });
    const t = await setup({
      snapshot: board,
      turns: [
        makeMessage({
          mode: 'plan',
          task_id: null,
          // The message's agent is the newest attempt of all: the other task's.
          agent: { key: 'codex-1', host: 'codex', label: 'Codex', model: null, effort: null },
          work: makeWork({
            task_status: null,
            verification: 'pending',
            decisions: [{ kind: 'check', id: 'task_p0' }],
            attempts: [
              makeAttempt({ agent_key: 'claude-code-1', ended_at: T_END, outcome: 'completed_claim' }),
              makeAttempt({ number: 1, agent_key: 'codex-1', host: 'codex', host_label: 'Codex' }),
            ],
          }),
        }),
        makeReply({ author: 'system', agent: null, text: 'A plan of two tasks.' }),
      ],
    });
    expect(t.q('.ch-work-running .ch-work-state')?.textContent).toBe('The plan is being worked on');
    expect(t.q('.ch-work-detail')?.textContent).toBe('0 of 2 tasks done. Some of the work waits for your check below.');
    expect(t.q('.ch-work-running')?.textContent).not.toContain('Codex handed in');
    expect(t.q('.ch-entry-check')?.textContent).toContain('Claude Code says it is done.');
  });

  it('says in one line that a worker took over after a used-up quota', async () => {
    const from = { host: 'claude-code', host_label: 'Claude Code', kind: 'quota', retry_at: null, simulated: false };
    const t = await setup({
      turns: [
        makeMessage({
          status: 'running',
          mode: 'do',
          work: makeWork({
            attempts: [
              makeAttempt({ ended_at: '2026-10-17T10:01:00.000Z', outcome: 'FAILED', ended_by: 'quota' }),
              makeAttempt({
                number: 2,
                host: 'codex',
                host_label: 'Codex',
                ended_at: '2026-10-17T10:05:00.000Z',
                outcome: 'FAILED',
                failover_from: from,
              }),
              // The third attempt carries the same used-up quota: the transfer is still said once.
              makeAttempt({ number: 3, host: 'codex', host_label: 'Codex', failover_from: from }),
            ],
          }),
        }),
      ],
    });
    const lines = t.all('.ch-quota');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.textContent).toBe('Claude Code reached its quota. Codex is continuing from the last check.');
    // The first attempt's tool reached its quota: it did not fail. The second failed for real,
    // although the third still carries the first one's quota.
    expect(t.all('.ch-attempts li').map((li) => li.textContent)).toEqual([
      'Attempt 1 · Claude Code · ended: reached its quota',
      'Attempt 2 · Codex · ended: failed',
      'Attempt 3 · Codex · working now',
    ]);
  });

  it('keeps the worker’s raw activity folded away under "Show activity"', async () => {
    const running = makeMessage({
      status: 'running',
      mode: 'do',
      agent: { key: 'claude-1', host: 'claude-code', label: 'Claude Code', model: null, effort: null },
      work: makeWork(),
    });
    const t = await setup({ turns: [running] });
    const live = t.q('.ch-live') as HTMLElement;
    expect(live.hidden).toBe(true);
    t.ctx.store.patch('activity', {
      agents: {
        'claude-1': {
          current: {
            at: 1,
            tool: 'Read',
            kind: 'read',
            target: 'src/menu/menu.service.ts',
            decision: 'allow',
            taskId: TASK,
          },
          log: [
            { at: 1, sequence: 11, stream: 'tool', text: 'Read src/menu/menu.service.ts' },
            { at: 2, sequence: 12, stream: 'error', text: 'exit 1' },
          ],
          usage: { cost_usd: 0.42, input_tokens: 123456, output_tokens: 7890 },
          model: null,
        },
      },
      files: { [TASK]: [{ path: 'src/menu/price.ts', at: 2 }] },
    });
    expect(live.hidden).toBe(false);
    expect(live.querySelector('.ch-step')?.textContent).toBe('Reading menu.service.ts');
    expect(live.querySelector('.ch-touched')?.textContent).toBe('Changed lately: src/menu/price.ts');
    const fold = live.querySelector('details.ch-fold-raw') as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary')?.textContent).toBe('Show activity');
    expect(Array.from(fold.querySelectorAll('.ch-raw-line')).map((l) => l.textContent)).toEqual([
      'Read src/menu/menu.service.ts',
      'exit 1',
    ]);
    // What the worker read and wrote is never counted on the page.
    expect(t.el.textContent).not.toContain('123456');
    expect(t.el.textContent).not.toContain('7890');
    expect(t.el.textContent).not.toMatch(/token/i);
  });

  it('a file named in a reply opens the project’s own file, not the copy the agent worked in', async () => {
    const copy = 'C:/demo/shop/.friday/worktrees/aa01';
    const t = await setup({
      turns: [
        makeMessage({
          work: makeWork({ task_status: 'COMPLETED', workspace: { branch: 'b', path: copy, isolated: true } }),
        }),
        makeReply({ text: `It is in \`src/menu/menu.service.ts:42\` and \`${copy}/src/menu/price.ts\`.` }),
      ],
    });
    const links = Array.from(t.el.querySelectorAll<HTMLButtonElement>('.ch-reply-text .ch-file'));
    expect(links).toHaveLength(2);
    for (const l of links) l.click();
    expect(t.opened).toEqual([
      { path: 'C:/demo/shop/src/menu/menu.service.ts', line: 42 },
      { path: 'C:/demo/shop/src/menu/price.ts' },
    ]);
    expect(t.el.querySelector('a')).toBeNull();
  });

  it('offers "Make this change" and "Make a plan" under the answer to a question only', async () => {
    const pair = (mode: 'ask' | 'do' | 'plan', n: number): ConversationTurn[] => [
      makeMessage({ id: `turn_m${n}`, position: n * 2 - 1, mode }),
      makeReply({ id: `turn_r${n}`, position: n * 2, reply_to: `turn_m${n}` }),
    ];
    const t = await setup({
      turns: [
        ...pair('ask', 1),
        ...pair('do', 2),
        ...pair('plan', 3),
        // A reply whose message is not among the turns: nothing says it answers a question.
        makeReply({ id: 'turn_alone', position: 9, reply_to: 'turn_gone' }),
      ],
    });
    const actions = (key: string) =>
      Array.from(t.el.querySelectorAll(`.ch-turn[data-turn="${key}"] .ch-reply-actions button`)).map(
        (b) => b.textContent,
      );
    expect(actions('turn_m1')).toEqual(['Make this change', 'Make a plan']);
    expect(actions('turn_m2')).toEqual([]);
    expect(actions('turn_m3')).toEqual([]);
    expect(actions('turn_alone')).toEqual([]);
    expect(t.all('.ch-reply')).toHaveLength(4);
  });

  it('"Make this change" and "Make a plan" send a Do or a Plan that acts on that reply', async () => {
    const t = await setup({ answers: { [`POST ${TURNS}`]: {} } });
    const reply = makeReply();
    buttonBy(t.el, 'Make this change').click();
    await settle();
    expect(t.posts(TURNS)[0]?.body).toEqual({ text: 'Make this change.', mode: 'do', from_turn: reply.id });
    buttonBy(t.el, 'Make a plan').click();
    await settle();
    expect(t.posts(TURNS)[1]?.body).toEqual({ text: 'Make a plan for this.', mode: 'plan', from_turn: reply.id });
  });

  it('"Make a plan" with nobody to write plans sends nothing: the reply box says why', async () => {
    const t = await setup({ snapshot: makeSnapshot({ brain: null }) });
    buttonBy(t.el, 'Make a plan').click();
    await settle();
    expect(t.posts(TURNS)).toHaveLength(0);
    expect(t.pressed()).toEqual(['plan']);
    expect((t.q('.ch-plan-note') as HTMLElement).hidden).toBe(false);
  });

  it('says when the conversation could not be read, keeps what it showed, and tries again', async () => {
    let fail = false;
    const t = await setup({
      answers: {
        [`GET /conversations/${CONV}`]: () => {
          if (fail) throw new Error('the read timed out');
          return detailOf([makeMessage(), makeReply()]);
        },
      },
    });
    fail = true;
    await t.view.model.refresh();
    const note = t.q('.ch-note') as HTMLElement;
    expect(note.hidden).toBe(false);
    expect(note.getAttribute('role')).toBe('alert');
    expect(note.textContent).toContain('This conversation could not be read: the read timed out.');
    expect(note.textContent).toContain('What you see may be out of date.');
    expect(t.all('.ch-turn')).toHaveLength(1);
    fail = false;
    buttonBy(note, 'Try again').click();
    await settle();
    expect(note.hidden).toBe(true);
  });

  it('keeps an opened fold and the focused button when a row is drawn again', async () => {
    const running = makeMessage({ status: 'running', mode: 'do', work: makeWork({ changed_paths: ['src/a.ts'] }) });
    let turns = [running];
    const t = await setup({ answers: { [`GET /conversations/${CONV}`]: () => detailOf(turns) } });
    (t.q('details.ch-fold-files') as HTMLDetailsElement).open = true;
    t.q('details.ch-fold-files')?.dispatchEvent(new Event('toggle'));
    const stop = buttonBy(t.el, 'Stop');
    stop.focus();
    turns = [{ ...running, work: makeWork({ changed_paths: ['src/a.ts', 'src/b.ts'] }) }];
    await t.view.model.refresh();
    expect(t.q('.ch-fold-files summary')?.textContent).toBe('2 files changed');
    expect((t.q('details.ch-fold-files') as HTMLDetailsElement).open).toBe(true);
    expect(document.activeElement).toBe(buttonBy(t.el, 'Stop'));
    expect(buttonBy(t.el, 'Stop')).not.toBe(stop);
  });
});

// ---------------------------------------------------------------- decisions

describe('the Chat: the decisions of a turn', () => {
  const GOAL = 'goal_0000000000000000000000gg01';

  function waiting(decisions: { kind: 'approval' | 'question' | 'plan' | 'check' | 'land'; id: string }[]) {
    return makeMessage({ status: 'running', mode: 'do', goal_id: GOAL, work: makeWork({ decisions }) });
  }

  it('shows the approval and the question by their ids, with the cards every other place uses', async () => {
    const approval = makeApproval();
    const question = makeEscalation();
    const t = await setup({
      snapshot: makeSnapshot({ brain: READY, approvals: [approval], escalations: [question] }),
      turns: [
        waiting([
          { kind: 'approval', id: approval.approval_id },
          { kind: 'question', id: question.escalation_id },
        ]),
      ],
    });
    const slot = t.q('.ch-decisions') as HTMLElement;
    expect(slot.hidden).toBe(false);
    expect(slot.querySelectorAll('.gv-card')).toHaveLength(2);
    expect(slot.querySelector('.gv-approval')?.textContent).toContain('git commit -m "pricing"');
    expect(slot.querySelector('.gv-question')?.textContent).toContain('Should discount codes stack?');
    expect(t.q('.ch-work-state')?.textContent).toBe('Waiting for you');
  });

  it('a decision that is no longer there shows nothing, and one decided elsewhere leaves at once', async () => {
    const approval = makeApproval();
    const t = await setup({
      snapshot: makeSnapshot({ brain: READY, approvals: [approval] }),
      turns: [
        waiting([
          { kind: 'approval', id: approval.approval_id },
          { kind: 'approval', id: 'apr_gone' },
          { kind: 'question', id: 'esc_gone' },
          { kind: 'plan', id: 'plan_gone' },
          { kind: 'check', id: 'task_gone' },
          { kind: 'land', id: 'goal_gone' },
          // A kind a newer Friday may send is not shown as something else.
          { kind: 'later' as 'land', id: GOAL },
        ]),
      ],
    });
    const slot = t.q('.ch-decisions') as HTMLElement;
    expect(slot.children).toHaveLength(1);
    const card = slot.querySelector('.gv-approval');
    // The board changes for another reason: the same card stays, with its armed buttons.
    t.ctx.board(makeSnapshot({ brain: READY, approvals: [approval], head: 11 }));
    expect(slot.querySelector('.gv-approval')).toBe(card);
    // Decided in the rail or the Notch: gone here too, without a re-read of the conversation.
    t.ctx.board(makeSnapshot({ brain: READY, approvals: [{ ...approval, status: 'granted' }] }));
    expect(slot.children).toHaveLength(0);
    expect(slot.hidden).toBe(true);
    // An expired request is not offered either.
    t.ctx.board(makeSnapshot({ brain: READY, approvals: [{ ...approval, expires_at: '2026-10-17T09:00:00.000Z' }] }));
    expect(slot.children).toHaveLength(0);
  });

  it('a proposed plan is an entry that opens the plan review; work to land opens the Land dialog', async () => {
    const plan = makePlan({ plan_id: 'plan_0000000000000000000000pl01', goal_id: GOAL, version: 2 });
    const t = await setup({
      snapshot: makeSnapshot({
        brain: READY,
        goals: [makeGoal({ goal_id: GOAL })],
        plans: { [GOAL]: { active: null, proposed: plan } },
      }),
      turns: [
        waiting([
          { kind: 'plan', id: plan.plan_id },
          { kind: 'land', id: GOAL },
        ]),
      ],
    });
    const entries = t.all('.ch-entry');
    expect(entries.map((e) => e.querySelector('.ch-entry-title')?.textContent)).toEqual([
      'A plan waits for your approval',
      'The work is ready to land',
    ]);
    expect(entries[0]?.textContent).toContain('Version 2');
    buttonBy(entries[0] as HTMLElement, 'Review the plan').click();
    expect(t.ctx.store.select('ui').modal).toEqual({ kind: 'plan-review', id: GOAL });
    buttonBy(entries[1] as HTMLElement, 'Land').click();
    expect(t.ctx.store.select('ui').modal).toEqual({ kind: 'land', id: GOAL });
    // Landed: nothing is left to decide.
    t.ctx.board(
      makeSnapshot({
        brain: READY,
        goals: [makeGoal({ goal_id: GOAL })],
        plans: { [GOAL]: { active: plan, proposed: null } },
        goal_landing: { [GOAL]: { landed: true } } as unknown as UiSnapshot['goal_landing'],
      }),
    );
    expect(t.all('.ch-entry')).toHaveLength(0);
  });

  it('handed-in work the person checks is an entry that opens the "Check the task" dialog, the one the waiting list opens', async () => {
    const task = (status: string) =>
      makeTask({
        task_id: TASK,
        goal_id: GOAL,
        agent_key: 'codex-1',
        status: status as ReturnType<typeof makeTask>['status'],
      });
    const board = (status: string) =>
      makeSnapshot({ brain: READY, goals: [makeGoal({ goal_id: GOAL, status: 'ACTIVE' })], tasks: [task(status)] });
    const t = await setup({
      snapshot: board('READY_FOR_VERIFICATION'),
      turns: [
        makeMessage({
          mode: 'do',
          goal_id: GOAL,
          agent: { key: 'codex-1', host: 'codex', label: 'Codex', model: null, effort: null },
          work: makeWork({
            task_status: 'READY_FOR_VERIFICATION',
            verification: 'pending',
            decisions: [{ kind: 'check', id: TASK }],
          }),
        }),
        makeReply(),
      ],
    });
    // The card says who it waits for, and has nothing to stop.
    expect(t.q('.ch-work-running .ch-work-state')?.textContent).toBe('Waiting for you');
    expect(t.q('.ch-work-running')?.dataset.tone).toBe('waiting');
    expect(t.q('.ch-work-detail')?.textContent).toBe('Codex handed in the work. Check it below.');
    expect(t.q('.ch-stop')).toBeNull();
    const entries = t.all('.ch-entry');
    expect(entries).toHaveLength(1);
    const entry = entries[0] as HTMLElement;
    expect(entry.classList.contains('ch-entry-check')).toBe(true);
    expect(entry.querySelector('.ch-entry-title')?.textContent).toBe('The work waits for your check');
    // The worker by the name the line above gives it, never by Friday's own key for it.
    expect(entry.textContent).toContain('Codex says it is done. You see what changed and run the checks.');
    expect(entry.textContent).not.toContain('codex-1');
    expect(entry.textContent).not.toMatch(/READY_FOR_VERIFICATION|verif/i);
    const open = buttonBy(entry, 'Check the work');
    expect(open.getAttribute('aria-haspopup')).toBe('dialog');
    open.click();
    // The same dialog, for the same task, as "Work to check" of the waiting list.
    expect(t.ctx.store.select('ui').modal).toEqual({ kind: 'verify', id: TASK });
    expect(t.ctx.store.select('ui').activeView).toBe('chat');
    // The board changes for another reason: the entry and its button stay.
    t.ctx.board({ ...board('READY_FOR_VERIFICATION'), head: 12 });
    expect(t.q('.ch-entry')).toBe(entry);
    // The checks run (started here or anywhere else): nothing is left to start.
    t.ctx.board(board('VERIFYING'));
    expect(t.all('.ch-entry')).toHaveLength(0);
    expect((t.q('.ch-decisions') as HTMLElement).hidden).toBe(true);
  });
});

// ---------------------------------------------------------------- the header

describe('the Chat: the line under the title', () => {
  it('keeps "Started … ago" moving while the Chat shows, and stops when it does not', async () => {
    vi.useFakeTimers();
    const t = await setup({
      answers: {
        'GET /conversations': { conversations: [makeConversation({ state: 'working' })] },
        [`GET /conversations/${CONV}`]: {
          conversation: makeConversation({ state: 'working' }),
          turns: [makeMessage({ status: 'running', work: makeWork() })],
        },
      },
    });
    const sub = () => t.q('.ch-head-sub')?.textContent;
    const rowTime = () => t.q('.ch-row-time')?.textContent;
    expect(sub()).toBe('Started just now · Working');
    const reads = t.ctx.transport.calls.length;
    // Nothing happens but time: the words follow it.
    t.ctx.clock.now += 12_000;
    await vi.advanceTimersByTimeAsync(TIMES_TICK_MS);
    expect(sub()).toBe('Started 12 s ago · Working');
    expect(rowTime()).toBe('12 s ago');
    t.ctx.clock.now += 120_000;
    await vi.advanceTimersByTimeAsync(TIMES_TICK_MS);
    expect(sub()).toBe('Started 2 min ago · Working');
    // Said again from what is already here: nothing is read for it.
    expect(t.ctx.transport.calls.length).toBe(reads);

    // Another view shows: the Chat costs nothing, and is right again the moment it shows.
    t.ctx.store.patch('ui', { activeView: 'canvas' });
    t.ctx.clock.now += 600_000;
    await vi.advanceTimersByTimeAsync(TIMES_TICK_MS * 3);
    expect(sub()).toBe('Started 2 min ago · Working');
    t.ctx.store.patch('ui', { activeView: 'chat' });
    expect(sub()).toBe('Started 12 min ago · Working');

    // Gone: its timer is gone with it.
    t.view.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says where the conversation stands with the list’s own words: not "Working" while it waits for the person or could not start', async () => {
    const at = async (summary: Partial<ReturnType<typeof makeConversation>>) => {
      const t = await setup({
        answers: {
          'GET /conversations': { conversations: [makeConversation(summary)] },
          [`GET /conversations/${CONV}`]: { conversation: makeConversation(summary), turns: [makeMessage()] },
        },
      });
      const words = { head: t.q('.ch-head-sub')?.textContent, row: t.q('.ch-row-state')?.textContent };
      const tone = t.q('.ch-row-state')?.dataset.tone;
      t.view.destroy();
      return { ...words, tone };
    };
    expect(await at({ state: 'working' })).toEqual({
      head: 'Started just now · Working',
      row: 'Working',
      tone: 'working',
    });
    // Handed-in work to check counts as a decision: the words of "Waiting for you".
    expect(await at({ state: 'waiting', waiting: 1 })).toEqual({
      head: 'Started just now · Waiting for you',
      row: 'Waiting for you',
      tone: 'waiting',
    });
    // No worker could be started.
    expect(await at({ state: 'blocked' })).toEqual({
      head: 'Started just now · Not started',
      row: 'Not started',
      tone: 'blocked',
    });
    expect(stylesheet()).toMatch(/\.ch-row-state\[data-tone="blocked"\]/);
  });
});

// ---------------------------------------------------------------- the reply box

describe('the Chat: the reply box', () => {
  it('has Ask, Do, Plan and Send inside it, Ask selected, "Friday picks", and the project with its branch below', async () => {
    const t = await setup();
    const box = t.q('.ch-box') as HTMLElement;
    expect(Array.from(box.querySelectorAll('.ch-mode')).map((b) => b.textContent)).toEqual(['Ask', 'Do', 'Plan']);
    expect(box.querySelector('.ch-send')?.textContent).toBe('Send');
    expect(box.querySelector('.ch-send')?.classList.contains('btn-primary')).toBe(true);
    expect(t.pressed()).toEqual(['ask']);
    expect(t.q('.ch-pick-label')?.textContent).toBe('Friday picks');
    expect((t.q('.ch-pick-panel') as HTMLElement).hidden).toBe(true);
    const chips = t.all('.ch-context-chip');
    expect(chips.map((c) => c.textContent)).toEqual(['shop', 'main']);
    expect(chips[1]?.hidden).toBe(false);
    // The context line stands under the box.
    expect(box.compareDocumentPosition(t.q('.ch-context') as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(t.input().getAttribute('aria-label')).toBe('Message');
    expect(t.input().maxLength).toBe(4000);
  });

  it('asks for the branch with the detailed setup answer, once while the project is open', async () => {
    const t = await setup({ view: 'canvas' });
    // Not shown yet: nothing asked.
    expect(t.ctx.transport.to('GET', '/setup')).toHaveLength(0);
    t.ctx.store.patch('ui', { activeView: 'chat' });
    await settle();
    // Only the detailed answer carries the workspace and its branch.
    expect(t.ctx.transport.to('GET', '/setup').map((c) => c.path.split('?')[1])).toEqual(['details=true']);
    expect(t.all('.ch-context-chip')[1]?.textContent).toBe('main');
    // Away and back, and typing: the daemon runs git for this answer, so it is not asked again.
    t.ctx.store.patch('ui', { activeView: 'canvas' });
    await settle();
    t.ctx.store.patch('ui', { activeView: 'chat' });
    await settle();
    typeInto(t.input(), 'hello');
    await settle();
    expect(t.ctx.transport.to('GET', '/setup')).toHaveLength(1);
  });

  it('can be typed into before the branch comes, and asks again for a branch it could not read', async () => {
    let answer: () => unknown = () => {
      throw new Error('the daemon is busy');
    };
    const t = await setup({ answers: { 'GET /setup': () => answer() } });
    expect(t.all('.ch-context-chip')[1]?.hidden).toBe(true);
    typeInto(t.input(), 'hello');
    expect(t.sendBtn().disabled).toBe(false);
    answer = () => ({ workspace: { branch: 'feature/menu' } });
    t.ctx.store.patch('ui', { activeView: 'canvas' });
    await settle();
    t.ctx.store.patch('ui', { activeView: 'chat' });
    await settle();
    expect(t.ctx.transport.to('GET', '/setup')).toHaveLength(2);
    expect(t.all('.ch-context-chip')[1]?.textContent).toBe('feature/menu');
  });

  it('Send is off for an empty message, and a message has at most 4000 characters', async () => {
    const t = await setup({ answers: { [`POST ${TURNS}`]: {} } });
    expect(t.sendBtn().disabled).toBe(true);
    typeInto(t.input(), '   \n ');
    expect(t.sendBtn().disabled).toBe(true);
    t.key({ key: 'Enter' });
    await settle();
    expect(t.posts(TURNS)).toHaveLength(0);
    typeInto(t.input(), 'k');
    expect(t.sendBtn().disabled).toBe(false);
    typeInto(t.input(), 'x'.repeat(4000));
    expect(t.sendBtn().disabled).toBe(false);
    expect((t.q('.ch-count') as HTMLElement).hidden).toBe(false);
    expect(t.q('.ch-count')?.textContent).toBe('4000 of 4000');
    typeInto(t.input(), 'x'.repeat(4001));
    expect(t.sendBtn().disabled).toBe(true);
    t.key({ key: 'Enter' });
    await settle();
    expect(t.posts(TURNS)).toHaveLength(0);
    expect(t.q('.ch-composer-error')?.textContent).toContain('at most 4000 characters');
  });

  it('Enter sends; Shift+Enter, a modifier, a held key and text being composed do not', async () => {
    const t = await setup({ answers: { [`POST ${TURNS}`]: {} } });
    typeInto(t.input(), 'first line');
    expect(t.key({ key: 'Enter', shiftKey: true }).defaultPrevented).toBe(false);
    expect(t.key({ key: 'Enter', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(t.key({ key: 'Enter', isComposing: true }).defaultPrevented).toBe(false);
    expect(t.key({ key: 'Enter', repeat: true }).defaultPrevented).toBe(true);
    expect(t.key({ key: 'a' }).defaultPrevented).toBe(false);
    await settle();
    expect(t.posts(TURNS)).toHaveLength(0);
    expect(t.input().value).toBe('first line');

    expect(t.key({ key: 'Enter' }).defaultPrevented).toBe(true);
    await settle();
    expect(t.posts(TURNS)).toHaveLength(1);
    expect(t.posts(TURNS)[0]?.body).toEqual({ text: 'first line', mode: 'ask' });
    expect(t.input().value).toBe('');
  });

  it('goes back to Ask and to "Friday picks" after every send', async () => {
    const t = await setup({
      snapshot: makeSnapshot({
        brain: READY,
        agents: [makeAgent({ agent_key: 'codex-1', harness_id: 'h_codex' })],
        harnesses: [makeHarness({ harness_id: 'h_codex', vendor: 'codex' })],
      }),
      answers: { [`POST ${TURNS}`]: {}, 'GET /models': { models: [] } },
    });
    t.mode('do').click();
    expect(t.pressed()).toEqual(['do']);
    (t.q('.ch-pick') as HTMLButtonElement).click();
    await settle();
    const panel = t.q('.ch-pick-panel') as HTMLElement;
    expect(panel.hidden).toBe(false);
    expect(t.q('.ch-pick')?.getAttribute('aria-expanded')).toBe('true');
    const selects = Array.from(panel.querySelectorAll('select'));
    expect(selects).toHaveLength(3);
    const agent = selects[0] as HTMLSelectElement;
    agent.value = 'codex-1';
    agent.dispatchEvent(new Event('change', { bubbles: true }));
    const effort = Array.from(
      t.el.querySelectorAll<HTMLSelectElement>('.ch-pick-panel select'),
    )[2] as HTMLSelectElement;
    effort.value = 'high';
    effort.dispatchEvent(new Event('change', { bubbles: true }));
    expect(t.q('.ch-pick-label')?.textContent).toBe('codex-1 · High effort');

    typeInto(t.input(), 'round to two places');
    t.sendBtn().click();
    await settle();
    expect(t.posts(TURNS)[0]?.body).toEqual({
      text: 'round to two places',
      mode: 'do',
      pick: { agent: 'codex-1', model: null, effort: 'high' },
    });
    expect(t.pressed()).toEqual(['ask']);
    expect(t.q('.ch-pick-label')?.textContent).toBe('Friday picks');

    typeInto(t.input(), 'and why?');
    t.key({ key: 'Enter' });
    await settle();
    expect(t.posts(TURNS)[1]?.body).toEqual({ text: 'and why?', mode: 'ask' });
    // Plan too is chosen each time.
    t.mode('plan').click();
    typeInto(t.input(), 'add loyalty points');
    t.key({ key: 'Enter' });
    await settle();
    expect(t.posts(TURNS)[2]?.body).toEqual({ text: 'add loyalty points', mode: 'plan' });
    expect(t.pressed()).toEqual(['ask']);
  });

  it('keeps the open lists of "Friday picks" under the person’s hand while the page draws again', async () => {
    const codex = {
      agents: [makeAgent({ agent_key: 'codex-1', harness_id: 'h_codex' })],
      harnesses: [makeHarness({ harness_id: 'h_codex', vendor: 'codex' })],
    };
    const t = await setup({
      snapshot: makeSnapshot({ brain: READY, ...codex }),
      answers: { 'GET /models': { models: [] } },
    });
    (t.q('.ch-pick') as HTMLButtonElement).click();
    await settle();
    const selects = () => t.all<HTMLSelectElement>('.ch-pick-panel select');
    const [agent, model, effort] = selects();
    const options = () => Array.from((agent as HTMLSelectElement).options).map((o) => o.value);
    const first = (agent as HTMLSelectElement).options[1];
    expect(options()).toContain('codex-1');
    (model as HTMLSelectElement).focus();
    expect(document.activeElement).toBe(model);

    // Events of the project: the board moves, the conversation is read again. Nothing is rebuilt.
    t.ctx.board(makeSnapshot({ brain: READY, ...codex, head: 11 }));
    await t.view.model.refresh();
    await settle();
    // The very same controls, not ones that look the same.
    expect(selects().map((el, i) => el === [agent, model, effort][i])).toEqual([true, true, true]);
    expect((agent as HTMLSelectElement).options[1]).toBe(first);
    expect(document.activeElement).toBe(model);

    // A choice is made in the list it was made in, which stays where it is.
    (agent as HTMLSelectElement).value = 'codex-1';
    (agent as HTMLSelectElement).dispatchEvent(new Event('change', { bubbles: true }));
    expect(selects()[0]).toBe(agent);
    expect(t.q('.ch-pick-label')?.textContent).toBe('codex-1');
    expect(buttonBy(t.el, 'Let Friday pick').disabled).toBe(false);

    // Another agent connects: the list offers it, in the same control, and the choice stands.
    t.ctx.board(
      makeSnapshot({
        brain: READY,
        agents: [...codex.agents, makeAgent({ agent_id: 'agt_2', agent_key: 'claude-2', harness_id: 'h_claude' })],
        harnesses: [...codex.harnesses, makeHarness({ harness_id: 'h_claude', vendor: 'claude-code' })],
      }),
    );
    await settle();
    expect(selects()[0]).toBe(agent);
    expect(options()).toContain('claude-2');
    expect((agent as HTMLSelectElement).value).toBe('codex-1');

    buttonBy(t.el, 'Let Friday pick').click();
    expect((agent as HTMLSelectElement).value).toBe('');
    expect(t.q('.ch-pick-label')?.textContent).toBe('Friday picks');
    expect(buttonBy(t.el, 'Let Friday pick').disabled).toBe(true);
  });

  it('offers no choice of agent for a plan, and sends none: Friday picks who does each task', async () => {
    const t = await setup({
      snapshot: makeSnapshot({
        brain: READY,
        agents: [makeAgent({ agent_key: 'codex-1', harness_id: 'h_codex' })],
        harnesses: [makeHarness({ harness_id: 'h_codex', vendor: 'codex' })],
      }),
      answers: { [`POST ${TURNS}`]: {}, 'GET /models': { models: [] } },
    });
    const pick = () => t.q('.ch-pick') as HTMLButtonElement;
    const panel = () => t.q('.ch-pick-panel') as HTMLElement;
    t.mode('do').click();
    pick().click();
    await settle();
    const agent = panel().querySelector('select') as HTMLSelectElement;
    agent.value = 'codex-1';
    agent.dispatchEvent(new Event('change', { bubbles: true }));
    expect(t.q('.ch-pick-label')?.textContent).toBe('codex-1');

    t.mode('plan').click();
    expect(pick().disabled).toBe(true);
    expect(pick().title).toBe('A plan is split into tasks, and Friday picks who does each one');
    expect(pick().getAttribute('aria-expanded')).toBe('false');
    expect(panel().hidden).toBe(true);
    expect(t.q('.ch-pick-label')?.textContent).toBe('Friday picks');
    expect(pick().classList.contains('ch-pick-set')).toBe(false);
    // The choice made for Do stands again when Do is selected.
    t.mode('do').click();
    expect(pick().disabled).toBe(false);
    expect(t.q('.ch-pick-label')?.textContent).toBe('codex-1');

    t.mode('plan').click();
    typeInto(t.input(), 'add loyalty points');
    t.key({ key: 'Enter' });
    await settle();
    // Friday refuses a pick sent with a plan: none goes out.
    expect(t.posts(TURNS)[0]?.body).toEqual({ text: 'add loyalty points', mode: 'plan' });
  });

  it('a send that fails keeps the text and the mode, and says what went wrong', async () => {
    let fail = true;
    const t = await setup({
      answers: {
        [`POST ${TURNS}`]: () => {
          if (fail) throw new ApiError(503, 'COS-9000', 'unavailable', 'Friday is restarting');
          return {};
        },
      },
    });
    t.mode('do').click();
    typeInto(t.input(), 'fix it');
    t.key({ key: 'Enter' });
    await settle();
    const error = t.q('.ch-composer-error') as HTMLElement;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe(
      'The message was not sent: Friday is restarting (COS-9000). Your text is still here.',
    );
    expect(t.input().value).toBe('fix it');
    expect(t.pressed()).toEqual(['do']);
    expect(readChatMemory(PID, t.storage).drafts[CONV]).toBe('fix it');
    expect(t.sendBtn().disabled).toBe(false);
    fail = false;
    t.key({ key: 'Enter' });
    await settle();
    expect(error.hidden).toBe(true);
    expect(t.input().value).toBe('');
    expect(readChatMemory(PID, t.storage).drafts[CONV]).toBeUndefined();
  });

  it('sends one message for two quick presses', async () => {
    const t = await setup({ answers: { [`POST ${TURNS}`]: {} } });
    typeInto(t.input(), 'once');
    t.key({ key: 'Enter' });
    t.key({ key: 'Enter' });
    t.sendBtn().click();
    await settle();
    expect(t.posts(TURNS)).toHaveLength(1);
  });

  it('keeps what was typed per conversation, across another conversation and a restart of the page', async () => {
    const answers: Answers = {
      'GET /conversations': { conversations: [makeConversation(), makeConversation({ id: CONV_2, title: 'Two' })] },
      [`GET /conversations/${CONV_2}`]: detailOf([makeMessage({ text: 'second' })], CONV_2),
    };
    const t = await setup({ answers });
    typeInto(t.input(), 'half a thought');
    t.mode('do').click();
    (t.q(`.ch-item[data-conversation="${CONV_2}"] .ch-row`) as HTMLButtonElement).click();
    await settle();
    expect(t.input().value).toBe('');
    // Another conversation starts as a question again.
    expect(t.pressed()).toEqual(['ask']);
    typeInto(t.input(), 'for the second one');
    buttonBy(t.el, 'New conversation').click();
    await settle();
    expect(t.input().value).toBe('');
    typeInto(t.input(), 'a brand new one');
    (t.q(`.ch-item[data-conversation="${CONV}"] .ch-row`) as HTMLButtonElement).click();
    await settle();
    expect(t.input().value).toBe('half a thought');

    // The page goes away and comes back: the same conversation, the same drafts.
    t.view.destroy();
    const again = await setup({ answers, storage: t.storage });
    expect(again.view.model.state.openId).toBe(CONV);
    expect(again.input().value).toBe('half a thought');
    (again.q(`.ch-item[data-conversation="${CONV_2}"] .ch-row`) as HTMLButtonElement).click();
    await settle();
    expect(again.input().value).toBe('for the second one');
    buttonBy(again.el, 'New conversation').click();
    await settle();
    expect(again.input().value).toBe('a brand new one');
  });

  it('Plan with nobody to write plans explains, sends nothing, and offers the plan editor and the choice of a planner', async () => {
    const t = await setup({
      snapshot: makeSnapshot({ brain: null }),
      answers: {
        'POST /goals': { goal_id: 'goal_new' },
        'POST /goals/goal_new/conversation': { conversation_id: CONV },
      },
    });
    const note = t.q('.ch-plan-note') as HTMLElement;
    expect(note.hidden).toBe(true);
    typeInto(t.input(), 'ab');
    expect(t.sendBtn().disabled).toBe(false);
    t.mode('plan').click();
    expect(note.hidden).toBe(false);
    expect(note.querySelector('.ch-plan-why')?.textContent).toBe('Planning is not running in this Friday.');
    expect(t.sendBtn().disabled).toBe(true);
    t.key({ key: 'Enter' });
    await settle();
    expect(t.posts(TURNS)).toHaveLength(0);
    expect(t.input().value).toBe('ab');
    // A goal needs a request long enough to be one.
    expect(buttonBy(note, 'Write the plan myself').disabled).toBe(true);

    buttonBy(note, 'Choose who plans').click();
    // Settings is a view: it opens at the planner's page, and leaving it comes back to the Chat.
    expect(t.ctx.store.select('ui')).toMatchObject({
      activeView: 'settings',
      settingsTab: 'planner',
      workView: 'chat',
    });
    leaveSettings(t.ctx);
    expect(t.ctx.store.select('ui').activeView).toBe('chat');

    typeInto(t.input(), 'Add loyalty points to the checkout');
    buttonBy(t.q('.ch-plan-note') as HTMLElement, 'Write the plan myself').click();
    await settle();
    expect(t.posts('/goals')[0]?.body).toMatchObject({ request: 'Add loyalty points to the checkout', plan: false });
    expect(t.ctx.store.select('ui').modal).toEqual({ kind: 'plan-editor', id: 'goal_new', mode: 'first' });
    expect(t.posts('/goals/goal_new/conversation')).toHaveLength(1);
    expect(t.input().value).toBe('');
    expect(t.pressed()).toEqual(['ask']);

    // Ask and Do work without a planner.
    t.mode('do').click();
    expect((t.q('.ch-plan-note') as HTMLElement).hidden).toBe(true);
  });

  it('Plan sends once a planner is ready, without the note', async () => {
    const t = await setup({ snapshot: makeSnapshot({ brain: null }), answers: { [`POST ${TURNS}`]: {} } });
    t.mode('plan').click();
    typeInto(t.input(), 'Add loyalty points');
    expect(t.sendBtn().disabled).toBe(true);
    t.ctx.board(makeSnapshot({ brain: READY }));
    expect((t.q('.ch-plan-note') as HTMLElement).hidden).toBe(true);
    expect(t.sendBtn().disabled).toBe(false);
    t.sendBtn().click();
    await settle();
    expect(t.posts(TURNS)[0]?.body).toEqual({ text: 'Add loyalty points', mode: 'plan' });
  });
});

// ---------------------------------------------------------------- the empty conversation

describe('the Chat: the empty conversation', () => {
  it('is a picture, a greeting and the wide reply box; the first message moves the same box under the timeline', async () => {
    const made = makeConversation({ id: CONV_2, title: 'Where is the tax added?' });
    const turn = makeMessage({ id: 'turn_first', text: 'Where is the tax added?', status: 'running' });
    let list: ReturnType<typeof makeConversation>[] = [];
    const t = await setup({
      answers: {
        'GET /conversations': () => ({ conversations: list }),
        'POST /conversations': () => {
          list = [made];
          return { conversation: made, turn };
        },
        [`GET /conversations/${CONV_2}`]: { conversation: made, turns: [turn] },
      },
    });
    const empty = t.q('.ch-empty') as HTMLElement;
    expect(t.el.dataset.state).toBe('new');
    expect(empty.hidden).toBe(false);
    expect((t.q('.ch-timeline') as HTMLElement).hidden).toBe(true);
    expect((t.q('.ch-foot') as HTMLElement).hidden).toBe(true);
    expect((t.q('.ch-head') as HTMLElement).hidden).toBe(true);
    expect(t.q('.ch-greeting')?.textContent).toBe('Ask about this project, or say what to change.');
    // The picture is drawn here, in shapes filled by class: no image file, no inline colour.
    const art = empty.querySelector('svg.ch-art') as SVGElement;
    expect(art.getAttribute('aria-hidden')).toBe('true');
    expect(art.querySelectorAll('rect').length).toBeGreaterThan(20);
    for (const rect of Array.from(art.querySelectorAll('rect'))) {
      expect(rect.getAttribute('class')).toMatch(/^ch-px-[kbsga]$/);
      expect(rect.getAttribute('fill')).toBeNull();
      expect(rect.getAttribute('style')).toBeNull();
    }
    expect(empty.querySelector('image, img')).toBeNull();

    const composer = t.q('.ch-composer') as HTMLElement;
    const field = t.input();
    expect(composer.parentElement?.className).toBe('ch-empty-box');
    expect(t.all('.ch-composer')).toHaveLength(1);
    expect(t.pressed()).toEqual(['ask']);

    field.focus();
    typeInto(field, 'Where is the tax added?');
    t.key({ key: 'Enter' });
    await settle();
    expect(t.posts('/conversations')[0]?.body).toEqual({ text: 'Where is the tax added?', mode: 'ask' });
    expect(t.el.dataset.state).toBe('open');
    expect(empty.hidden).toBe(true);
    expect((t.q('.ch-timeline') as HTMLElement).hidden).toBe(false);
    // The same element, now under the timeline, still holding the keyboard.
    expect(t.all('.ch-composer')).toHaveLength(1);
    expect(t.q('.ch-composer')).toBe(composer);
    expect(composer.parentElement?.className).toBe('ch-foot');
    expect(t.input()).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('');
    expect(t.q('.ch-msg-text')?.textContent).toBe('Where is the tax added?');
    expect(t.q('.ch-item-open')?.dataset.conversation).toBe(CONV_2);
    expect(readChatMemory(PID, t.storage)).toMatchObject({ open: CONV_2, drafts: {} });
  });

  it('"New conversation" brings the greeting back, and the reply box with it', async () => {
    const t = await setup();
    expect(t.el.dataset.state).toBe('open');
    buttonBy(t.el, 'New conversation').click();
    await settle();
    expect(t.el.dataset.state).toBe('new');
    expect((t.q('.ch-empty') as HTMLElement).hidden).toBe(false);
    expect(t.q('.ch-composer')?.parentElement?.className).toBe('ch-empty-box');
    expect(buttonBy(t.el, 'New conversation').getAttribute('aria-current')).toBe('true');
    expect(document.activeElement).toBe(t.input());
    expect(t.all('.ch-turn')).toHaveLength(0);
  });

  it('shows neither the greeting nor a conversation while it is not known which one opens', async () => {
    let release: (v: unknown) => void = () => undefined;
    const t = await setup({
      answers: { 'GET /conversations': () => new Promise((res) => (release = res)) },
    });
    expect(t.el.dataset.state).toBe('settling');
    expect((t.q('.ch-empty') as HTMLElement).hidden).toBe(true);
    expect(t.q('.ch-side-note')?.textContent).toBe('Reading the conversations…');
    release({ conversations: [makeConversation()] });
    await settle();
    expect(t.el.dataset.state).toBe('open');
  });
});

// ---------------------------------------------------------------- following the project

describe('the Chat: reading again', () => {
  it('reads nothing while another view shows, and reads when the Chat does', async () => {
    const t = await setup({ view: 'canvas' });
    expect(t.ctx.transport.calls).toHaveLength(0);
    t.ctx.store.patch('activity', { chatEvents: 3 });
    await settle();
    expect(t.ctx.transport.calls).toHaveLength(0);
    t.ctx.store.patch('ui', { activeView: 'chat' });
    await settle();
    expect(t.ctx.transport.to('GET', '/conversations')).toHaveLength(1);
    expect(t.ctx.transport.to('GET', `/conversations/${CONV}`)).toHaveLength(1);
    expect(t.all('.ch-turn')).toHaveLength(1);
  });

  it('reads again 250 ms after the events of a conversation, a goal, a task, a run, an approval, a question or a plan', async () => {
    vi.useFakeTimers();
    const t = await setup();
    const dispatcher = new Dispatcher(t.ctx.store);
    const reads = () => t.ctx.transport.to('GET', `/conversations/${CONV}`).length;
    expect(reads()).toBe(1);
    const types = [
      'conversation.turn_added',
      'goal.created',
      'task.created',
      'run.started',
      'approval.requested',
      'escalation.created',
      'plan.proposed',
    ];
    for (const [i, type] of types.entries()) dispatcher.handle(makeEvent(100 + i, type, {}));
    await vi.advanceTimersByTimeAsync(240);
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(20);
    // One read for the burst, not one per event.
    expect(reads()).toBe(2);
    expect(t.ctx.transport.to('GET', '/conversations')).toHaveLength(2);

    // What is no change to a conversation reads nothing.
    dispatcher.handle(makeEvent(200, 'policy.evaluated', { decision: 'allow', agent_key: 'claude-1', tool: 'Read' }));
    dispatcher.handle(makeEvent(201, 'agent.event', { agent_key: 'claude-1', kind: 'progress', text: 'x' }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(reads()).toBe(2);
  });

  it('shows what the re-read brought: a running message that got its answer', async () => {
    vi.useFakeTimers();
    let turns: ConversationTurn[] = [makeMessage({ status: 'running', work: makeWork() })];
    const t = await setup({ answers: { [`GET /conversations/${CONV}`]: () => detailOf(turns) } });
    expect(t.q('.ch-work-running')).not.toBeNull();
    turns = [makeMessage({ status: 'answered' }), makeReply()];
    new Dispatcher(t.ctx.store).handle(makeEvent(100, 'conversation.turn_changed', {}));
    await vi.advanceTimersByTimeAsync(300);
    expect(t.q('.ch-work-running')).toBeNull();
    expect(t.q('.ch-reply .ch-who')?.textContent).toBe('Claude Code');
    expect(t.q('.ch-turn')?.dataset.status).toBe('answered');
  });

  it('events while another view shows cost nothing, and are caught up when the Chat shows again', async () => {
    vi.useFakeTimers();
    const t = await setup();
    const dispatcher = new Dispatcher(t.ctx.store);
    t.ctx.store.patch('ui', { activeView: 'canvas' });
    for (let i = 0; i < 5; i += 1) dispatcher.handle(makeEvent(100 + i, 'task.status_changed', {}));
    await vi.advanceTimersByTimeAsync(3000);
    expect(t.ctx.transport.to('GET', '/conversations')).toHaveLength(1);
    t.ctx.store.patch('ui', { activeView: 'chat' });
    await settle();
    expect(t.ctx.transport.to('GET', '/conversations')).toHaveLength(2);
  });

  it('marks the open conversation read once it is showing, not while another view shows', async () => {
    const unread = makeConversation({ unread: true });
    const answers: Answers = {
      'GET /conversations': { conversations: [unread] },
      [`GET /conversations/${CONV}`]: { conversation: unread, turns: [makeMessage(), makeReply()] },
      [`POST /conversations/${CONV}/read`]: { conversation: { ...unread, unread: false } },
    };
    const t = await setup({ view: 'canvas', answers });
    expect(t.posts(`/conversations/${CONV}/read`)).toHaveLength(0);
    t.ctx.store.patch('ui', { activeView: 'chat' });
    await settle();
    expect(t.posts(`/conversations/${CONV}/read`).map((c) => c.body)).toEqual([{ position: 2 }]);
    expect((t.q('.ch-unread') as HTMLElement).hidden).toBe(true);
  });
});

describe('the Chat: links from elsewhere', () => {
  it('openConversation shows the Chat on that conversation, from any view', async () => {
    const t = await setup({
      view: 'canvas',
      answers: {
        'GET /conversations': { conversations: [makeConversation(), makeConversation({ id: CONV_2, title: 'Two' })] },
        [`GET /conversations/${CONV_2}`]: detailOf([makeMessage({ id: 'turn_x', text: 'the linked one' })], CONV_2),
      },
    });
    openConversation(t.ctx, CONV_2, 'turn_x');
    await settle();
    const ui = t.ctx.store.select('ui');
    expect(ui.activeView).toBe('chat');
    // Taken once, so the same link asks again the next time.
    expect(ui.conversation).toBeNull();
    expect(t.view.model.state.openId).toBe(CONV_2);
    expect(t.q('.ch-msg-text')?.textContent).toBe('the linked one');
    expect(t.view.model.state.focusTurn).toBeNull();
    expect(document.activeElement).toBe(t.q('.ch-turn[data-turn="turn_x"]'));
    // A new conversation is asked for with null.
    openConversation(t.ctx, null);
    await settle();
    expect(t.view.model.state.openId).toBeNull();
  });

  it('openGoalConversation asks Friday for the goal’s conversation and opens it', async () => {
    const t = await setup({
      view: 'canvas',
      answers: {
        'POST /goals/goal_1/conversation': { conversation_id: CONV_2 },
        [`GET /conversations/${CONV_2}`]: detailOf([makeMessage({ text: 'made on the board' })], CONV_2),
      },
    });
    await openGoalConversation(t.ctx, 'goal_1');
    await settle();
    expect(t.posts('/goals/goal_1/conversation')[0]?.body).toEqual({});
    expect(t.ctx.store.select('ui').activeView).toBe('chat');
    expect(t.q('.ch-msg-text')?.textContent).toBe('made on the board');
  });
});

describe('the Chat: another project', () => {
  const P2 = 'proj_000000000000000000000000t2';

  it('shows nothing of the project before: not its conversation, not its drafts, not its answers', async () => {
    const storage = new MemoryStorage();
    const first = await setup({ storage });
    typeInto(first.input(), 'a draft of the first project');
    buttonBy(first.el, 'New conversation').click();
    typeInto(first.input(), 'a new one in the first project');
    (first.q(`.ch-item[data-conversation="${CONV}"] .ch-row`) as HTMLButtonElement).click();
    await settle();
    expect(readChatMemory(PID, storage).open).toBe(CONV);
    first.view.destroy();

    // The same page, the same storage, another project: its own routes, its own memory.
    const base = makeContext({ snapshot: makeSnapshot({ brain: READY }) });
    const prefix = `/api/v1/projects/${P2}`;
    const transport = new FakeTransport({
      [`GET ${prefix}/conversations`]: {
        conversations: [makeConversation({ id: 'conv_other', title: 'Of the second' })],
      },
      [`GET ${prefix}/conversations/conv_other`]: detailOf([makeMessage({ text: 'second project' })], 'conv_other'),
    });
    const ctx = Object.assign(base, { api: new FridayApi(transport, P2) });
    ctx.store.patch('ui', { activeView: 'chat' });
    const container = h('div');
    document.body.append(container);
    const view = mountChat(ctx, container, { storage });
    views.push(view);
    // Before anything is read: neither the first project's conversation nor its text.
    expect(view.model.state.openId).toBeNull();
    expect(view.el.textContent).not.toContain('Where is the menu price rounded?');
    expect((view.el.querySelector('.ch-input') as HTMLTextAreaElement).value).toBe('');
    await settle();
    expect(transport.calls.every((c) => c.path.startsWith(prefix))).toBe(true);
    expect(transport.calls.some((c) => c.path.includes(CONV))).toBe(false);
    expect(view.model.state.openId).toBe('conv_other');
    expect(view.el.querySelector('.ch-msg-text')?.textContent).toBe('second project');
    expect((view.el.querySelector('.ch-input') as HTMLTextAreaElement).value).toBe('');
    expect(new ChatMemoryStore(P2, storage).draft(null)).toBe('');
    // The first project's memory is untouched.
    expect(readChatMemory(PID, storage)).toMatchObject({
      open: CONV,
      drafts: { [CONV]: 'a draft of the first project', new: 'a new one in the first project' },
    });
  });

  it('an answer that arrives after the view is gone changes nothing', async () => {
    let release: (v: unknown) => void = () => undefined;
    const t = await setup({
      answers: { [`GET /conversations/${CONV}`]: () => new Promise((res) => (release = res)) },
    });
    const seen: unknown[] = [];
    t.view.model.subscribe((s) => seen.push(s));
    t.view.destroy();
    release(detailOf([makeMessage({ text: 'too late' })]));
    await settle();
    expect(seen).toHaveLength(0);
    expect(t.view.model.state.detail).toBeNull();
    expect(t.container.childElementCount).toBe(0);
  });
});
