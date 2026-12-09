/**
 * What keeps a host out of work is said in plain words, with one button that tries it again: before,
 * a host that once said "not signed in" was refused every task until a terminal command.
 */
import type { HostBlockView } from '@friday/protocol';
import { describe, expect, it } from 'vitest';
import { blockSentence, hostBlocks, hostName, liftLabel, quotaBlock } from '../model/host-blocks.js';
import { makeContext } from '../test/context.js';
import { makeSnapshot } from '../test/fixtures.js';
import { Teardown } from './common.js';
import { hostBlocksNotice } from './host-blocks.js';
import { buttonBy, flush, HOSTILE } from './test-support.js';

const signIn: HostBlockView = {
  host: 'claude-code',
  model: null,
  kind: 'sign_in',
  detail: `auth: Not logged in ${HOSTILE}`,
  since: '2026-11-17T09:00:00.000Z',
  until: null,
};
const bench: HostBlockView = {
  host: 'codex',
  model: 'openai/gpt-6.1-sol',
  kind: 'benched',
  detail: 'quota: usage limit reached',
  since: '2026-11-17T09:00:00.000Z',
  until: '2026-11-17T12:30:00.000Z',
};
/** A brief limit benches the same way, and is said without the word quota. */
const brief: HostBlockView = { ...bench, detail: 'rate_limit: HTTP 429 Too Many Requests' };

describe('what keeps a host out, in words', () => {
  it('names the host as a person knows it, a failed sign-in first', () => {
    expect(hostName('claude-code')).toBe('Claude Code');
    expect(hostName('gemini')).toBe('Gemini CLI');
    expect(hostName(`x${HOSTILE}`)).toBe(`x${HOSTILE}`);
    const board = makeSnapshot({ host_blocks: [bench, signIn] });
    expect(hostBlocks(board).map((b) => b.kind)).toEqual(['sign_in', 'benched']);
    expect(hostBlocks(board, 'codex')).toEqual([bench]);
    // An older daemon says nothing: nothing is shown.
    expect(hostBlocks(makeSnapshot())).toEqual([]);
    expect(hostBlocks(null)).toEqual([]);
  });

  it('says what to do about each', () => {
    expect(blockSentence(signIn)).toContain('Claude Code isn’t signed in, so Friday doesn’t assign it tasks');
    expect(blockSentence(signIn)).toContain('Then select Retry.');
    expect(liftLabel(signIn)).toBe('Retry');
    const text = blockSentence(brief);
    expect(text).toContain('Codex (openai/gpt-6.1-sol) hit a limit or failed, so Friday won’t use it until ');
    expect(text).toContain('Friday retries it automatically');
    expect(liftLabel(brief)).toBe('Retry now');
    // A bench without an end, or with one that is no date, says no time.
    expect(blockSentence({ ...brief, until: null })).toContain(
      'hit a limit or failed, so Friday won’t use it for now.',
    );
    expect(blockSentence({ ...brief, until: 'soon' })).toContain(
      'hit a limit or failed, so Friday won’t use it for now.',
    );
  });

  it('says a used-up quota as that, with the day it comes back when that is not today', () => {
    // Local times: the sentence shows them as this machine's clock does.
    const now = new Date(2026, 10, 17, 10, 0, 0);
    const today = new Date(2026, 10, 17, 15, 30, 0);
    const nextWeek = new Date(2026, 10, 23, 15, 30, 0);
    const time = today.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const day = nextWeek.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
    expect([bench, brief, signIn].map(quotaBlock)).toEqual([true, false, false]);
    expect(blockSentence({ ...bench, until: today.toISOString() }, now)).toBe(
      `Codex (openai/gpt-6.1-sol) reached its usage limit, so Friday won’t use it until ${time}. Friday retries it automatically.`,
    );
    expect(blockSentence({ ...bench, until: nextWeek.toISOString() }, now)).toBe(
      `Codex (openai/gpt-6.1-sol) reached its usage limit, so Friday won’t use it until ${day}, ${time}. Friday retries it automatically.`,
    );
    expect(blockSentence({ ...bench, until: null }, now)).toBe(
      'Codex (openai/gpt-6.1-sol) reached its usage limit, so Friday won’t use it for now. Friday retries it automatically.',
    );
    expect(liftLabel(bench)).toBe('Retry now');
    // A brief limit is not called a quota, and a simulated quota is one (its detail still starts with the kind).
    expect(blockSentence({ ...brief, until: today.toISOString() }, now)).toBe(
      `Codex (openai/gpt-6.1-sol) hit a limit or failed, so Friday won’t use it until ${time}. Friday retries it automatically.`,
    );
    expect(blockSentence({ ...bench, detail: 'quota: Simulated: usage limit reached' }, now)).toContain(
      'reached its usage limit',
    );
  });
});

describe('the notice', () => {
  it('is hidden while nothing is kept out, and follows the board', () => {
    const ctx = makeContext();
    const td = new Teardown();
    const el = hostBlocksNotice(ctx, td);
    expect(el.hidden).toBe(true);
    ctx.board(makeSnapshot({ host_blocks: [signIn] }));
    expect(el.hidden).toBe(false);
    expect(el.textContent).toContain('Claude Code isn’t signed in');
    expect(el.textContent).toContain(`Reason from the agent: auth: Not logged in ${HOSTILE}`);
    expect(el.querySelector('img')).toBeNull();
    ctx.board(makeSnapshot());
    expect(el.hidden).toBe(true);
    td.run();
  });

  it('lifts a block when the person says they signed in, and shows a refusal as any failed action', async () => {
    const ctx = makeContext({
      snapshot: makeSnapshot({ host_blocks: [signIn, bench] }),
      answers: { 'POST /readiness/clear': { ended: [{ evidence_id: 'rdy_1' }] } },
    });
    const td = new Teardown();
    const el = hostBlocksNotice(ctx, td);
    buttonBy(el, /^Retry$/).click();
    await flush();
    expect(ctx.transport.to('POST', '/readiness/clear').map((c) => c.body)).toEqual([
      { host: 'claude-code', model: null },
    ]);
    expect(ctx.toasts.at(-1)).toEqual({ kind: 'success', text: 'Friday will retry Claude Code with the next task' });
    expect(ctx.refreshes).toBe(1);
    buttonBy(el, 'Retry now').click();
    await flush();
    expect(ctx.transport.to('POST', '/readiness/clear').at(-1)?.body).toEqual({
      host: 'codex',
      model: 'openai/gpt-6.1-sol',
    });
    td.run();

    // A quota this computer kept for every project (it ran out in another one) is said to be lifted.
    const pc = makeContext({
      snapshot: makeSnapshot({ host_blocks: [{ ...bench, model: null }] }),
      answers: { 'POST /readiness/clear': { ended: [], pc_quota_lifted: true } },
    });
    const td3 = new Teardown();
    buttonBy(hostBlocksNotice(pc, td3), 'Retry now').click();
    await flush();
    expect(pc.toasts.at(-1)).toEqual({
      kind: 'success',
      text: 'Friday will retry Codex with the next task, and the usage-limit block this computer kept for it is cleared',
    });
    td3.run();

    const failing = makeContext({
      snapshot: makeSnapshot({ host_blocks: [signIn] }),
      answers: {
        'POST /readiness/clear': () => {
          throw new Error('only a human clears readiness');
        },
      },
    });
    const td2 = new Teardown();
    const el2 = hostBlocksNotice(failing, td2);
    buttonBy(el2, /^Retry$/).click();
    await flush();
    expect(failing.toasts.at(-1)).toMatchObject({ kind: 'error', text: 'Couldn’t check the sign-in again' });
    expect(failing.refreshes).toBe(0);
    // Still offered.
    expect(buttonBy(el2, /^Retry$/).disabled).toBe(false);
    td2.run();
  });

  it('shows only one host’s blocks when asked for one', () => {
    const ctx = makeContext({ snapshot: makeSnapshot({ host_blocks: [signIn, bench] }) });
    const td = new Teardown();
    const el = hostBlocksNotice(ctx, td, 'codex');
    expect(el.textContent).toContain('Codex');
    expect(el.textContent).not.toContain('Claude Code');
    td.run();
  });
});
