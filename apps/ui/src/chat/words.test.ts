import { describe, expect, it } from 'vitest';
import { makeAgent, makeHarness, makeSnapshot } from '../test/fixtures.js';
import { makeAttempt, makeConversation, makeMessage, makeReply, makeWork } from './test-support.js';
import {
  attemptLine,
  authorWords,
  changedWords,
  checkOutcome,
  conversationState,
  endedWords,
  handedIn,
  lastLine,
  quietAnswer,
  quotaLine,
  quotaLines,
  runningWords,
  stepWords,
  stoppable,
  verificationWords,
  withoutMarks,
  workerByKey,
} from './words.js';

describe('a conversation’s state in words', () => {
  it('says working, queued, failed, and waiting with how many decisions', () => {
    expect(conversationState(makeConversation({ state: 'idle' }))).toEqual({ tone: 'idle', text: '' });
    expect(conversationState(makeConversation({ state: 'working' })).text).toBe('Running');
    expect(conversationState(makeConversation({ state: 'queued' })).text).toBe('Queued');
    expect(conversationState(makeConversation({ state: 'failed' })).text).toBe('Failed');
    expect(conversationState(makeConversation({ state: 'waiting', waiting: 1 })).text).toBe('Needs input');
    expect(conversationState(makeConversation({ state: 'waiting', waiting: 3 })).text).toBe('Needs input · 3');
  });

  it('does not say "Working" of work no worker could be started for (2026-12-06)', () => {
    expect(conversationState(makeConversation({ state: 'blocked' }))).toEqual({ tone: 'blocked', text: 'Blocked' });
  });

  it('shows the last line on one line, the person’s own with "You:"', () => {
    expect(lastLine({ last_text: 'two\nlines  here', last_author: 'agent' })).toBe('two lines here');
    expect(lastLine({ last_text: 'fix the price', last_author: 'human' })).toBe('You: fix the price');
    expect(lastLine({ last_text: null, last_author: null })).toBe('No messages yet');
    expect(lastLine({ last_text: 'x'.repeat(500), last_author: 'agent' }).length).toBeLessThanOrEqual(121);
  });

  it('shows an agent’s last line without the marks of its formatting (2026-12-10)', () => {
    const line = (last_text: string) => lastLine({ last_text, last_author: 'agent' });
    expect(line('**Done.** The total is rounded in `price.ts`.')).toBe('Done. The total is rounded in price.ts.');
    expect(line('## Summary\n\n- **Added** a README section\n- Ran *all* the tests')).toBe(
      'Summary Added a README section Ran all the tests',
    );
    expect(line('> quoted\n1. kept as a number')).toBe('quoted 1. kept as a number');
    expect(line('```ts\nconst a = 1;\n```')).toBe('const a = 1;');
    // What only looks like a mark is left alone: arithmetic, globs, names with underscores.
    expect(line('2 * 3 * 4 is 24')).toBe('2 * 3 * 4 is 24');
    expect(line('matches src/**/*.ts and a_b_c')).toBe('matches src/**/*.ts and a_b_c');
    expect(line('src/*.ts and lib/*.js, also *.md and *.txt')).toBe('src/*.ts and lib/*.js, also *.md and *.txt');
    expect(line('__Note__ stays as written')).toBe('__Note__ stays as written');
    expect(line('It is (*really*) done, *now*.')).toBe('It is (really) done, now.');
    expect(line('5 - 3 = 2')).toBe('5 - 3 = 2');
    expect(line('uses __init__.py and __name__')).toBe('uses __init__.py and __name__');
    // The person’s own words are shown as typed.
    expect(lastLine({ last_text: 'make **this** bold', last_author: 'human' })).toBe('You: make **this** bold');
  });

  it('withoutMarks keeps the words and the line breaks', () => {
    expect(withoutMarks('# Title\n**bold** and *slanted* and `code`')).toBe('Title\nbold and slanted and code');
    expect(withoutMarks('**two\nlines**')).toBe('two\nlines');
    expect(withoutMarks('no marks here')).toBe('no marks here');
    expect(withoutMarks('')).toBe('');
  });
});

describe('who wrote a reply', () => {
  it('names the agent and its model, never how much it read or wrote', () => {
    const who = authorWords(makeReply());
    expect(who.name).toBe('Claude Code');
    expect(who.model).toBeTruthy();
    expect(JSON.stringify(who)).not.toMatch(/token/i);
    expect(authorWords(makeReply({ author: 'system', agent: null }))).toEqual({ name: 'Friday', model: null });
    expect(authorWords(makeMessage())).toEqual({ name: 'You', model: null });
    expect(
      authorWords(makeReply({ agent: { key: 'codex-1', host: 'codex', label: null, model: null, effort: null } })),
    ).toEqual({ name: 'Codex', model: null });
    expect(authorWords(makeReply({ agent: null })).name).toBe('An agent');
  });
});

describe('where a running message stands', () => {
  it('gives the daemon’s own reason first when the work has not started', () => {
    const words = runningWords(
      makeMessage({
        status: 'running',
        mode: 'do',
        work: makeWork({ task_status: 'READY', wait: { code: 'no_worker', text: 'No agent is connected.' } }),
      }),
    );
    expect(words).toEqual({ headline: 'Waiting to start', detail: 'No agent is connected.', tone: 'waiting' });
  });

  it('says it waits for the person when a decision is open', () => {
    const words = runningWords(
      makeMessage({ status: 'running', work: makeWork({ decisions: [{ kind: 'approval', id: 'apr_1' }] }) }),
    );
    expect(words.headline).toBe('Needs input');
    expect(words.tone).toBe('waiting');
  });

  it('says handed-in work waits for the person when they are the one to check it (2026-12-06)', () => {
    const turn = (decisions: { kind: 'check' | 'approval'; id: string }[]) =>
      makeMessage({
        mode: 'do',
        agent: { key: 'codex-1', host: 'codex', label: 'Codex', model: null, effort: null },
        work: makeWork({ task_status: 'READY_FOR_VERIFICATION', decisions }),
      });
    expect(runningWords(turn([{ kind: 'check', id: 'task_1' }]))).toEqual({
      headline: 'Needs input',
      detail: 'Codex finished. Review the changes.',
      tone: 'waiting',
    });
    // Friday checks it by itself: nothing is asked of the person.
    expect(runningWords(turn([]))).toEqual({ headline: 'Finished, waiting for checks', detail: null, tone: 'working' });
    // With another decision beside it, the words are the ones of any decision.
    expect(
      runningWords(
        turn([
          { kind: 'check', id: 'task_1' },
          { kind: 'approval', id: 'apr_1' },
        ]),
      ).detail,
    ).toBe('Respond below to continue.');
  });

  it('keeps a plan of several tasks "being worked on" while only some of its work waits for the check', () => {
    const plan = (decisions: { kind: 'check'; id: string }[]) =>
      makeMessage({
        mode: 'plan',
        task_id: null,
        agent: { key: 'codex-1', host: 'codex', label: 'Codex', model: null, effort: null },
        work: makeWork({ task_status: null, verification: 'pending', decisions }),
      });
    const one = [{ kind: 'check' as const, id: 'task_a' }];
    expect(runningWords(plan(one), ['READY_FOR_VERIFICATION', 'RUNNING'])).toEqual({
      headline: 'The plan is in progress',
      detail: '0 of 2 tasks done. Some changes are ready for review below.',
      tone: 'working',
    });
    // Nothing else of it goes on: it waits for the person, and no one worker is named for all of it.
    expect(runningWords(plan(one), ['READY_FOR_VERIFICATION', 'COMPLETED'])).toEqual({
      headline: 'Needs input',
      detail: 'The agents finished. Review the changes.',
      tone: 'waiting',
    });
    expect(
      runningWords(plan([...one, { kind: 'check', id: 'task_b' }]), [
        'READY_FOR_VERIFICATION',
        'READY_FOR_VERIFICATION',
      ]).headline,
    ).toBe('Needs input');
  });

  it('names a worker by the tool its attempts ran on, never by its agent key', () => {
    const work = makeWork({
      attempts: [
        makeAttempt({ agent_key: 'claude-code-1' }),
        makeAttempt({ agent_key: 'codex-1', host: 'codex', host_label: null }),
      ],
    });
    expect(workerByKey(work, 'claude-code-1')).toBe('Claude Code');
    expect(workerByKey(work, 'codex-1')).toBe('Codex');
    expect(workerByKey(work, 'antigravity-run-1')).toBeNull();
  });

  it('ends the daemon’s reason with a full stop, once', () => {
    const detail = (text: string) =>
      runningWords(
        makeMessage({ status: 'running', work: makeWork({ task_status: 'READY', wait: { code: 'x', text } }) }),
      ).detail;
    expect(detail('friday is paused: nothing new starts until you resume it')).toBe(
      'Friday is paused: nothing new starts until you resume it.',
    );
    expect(detail('Turn one on and the task starts by itself.')).toBe('Turn one on and the task starts by itself.');
    expect(detail('Is it there?')).toBe('Is it there?');
    expect(detail(`${'x'.repeat(500)}`)?.endsWith('…')).toBe(true);
  });

  it('knows when the worker handed its work in, and that waiting to be checked has nothing to stop', () => {
    const at = (task_status: string | null) => makeWork({ task_status });
    expect(['RUNNING', 'WAITING', 'REWORK', 'READY', null].map((s) => handedIn(at(s)))).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(handedIn(at('READY_FOR_VERIFICATION'))).toBe(true);
    expect(handedIn(at('VERIFYING'))).toBe(true);
    expect(handedIn(null)).toBe(false);
    expect(stoppable(at('READY_FOR_VERIFICATION'))).toBe(false);
    // The checks run: that is something to stop.
    expect(stoppable(at('VERIFYING'))).toBe(true);
    expect(stoppable(at('RUNNING'))).toBe(true);
    expect(stoppable(null)).toBe(true);
  });

  it('follows the task: getting ready, a plan being written, working, checking', () => {
    const at = (mode: 'ask' | 'do' | 'plan', task_status: string | null) =>
      runningWords(
        makeMessage({
          status: 'running',
          mode,
          agent: { key: 'codex-1', host: 'codex', label: 'Codex', model: null, effort: null },
          work: makeWork({ task_status }),
        }),
      ).headline;
    expect(at('ask', null)).toBe('Preparing…');
    expect(at('plan', null)).toBe('Planning…');
    expect(at('do', 'READY')).toBe('Waiting for an agent');
    expect(at('do', 'ASSIGNED')).toBe('Codex is starting');
    expect(at('do', 'RUNNING')).toBe('Codex is working');
    expect(at('do', 'VERIFYING')).toBe('Running checks…');
    expect(at('do', 'REWORK')).toBe('Codex is retrying');
    expect(runningWords(makeMessage({ status: 'running', work: null })).headline).toBe('Preparing…');
  });

  it('names the worker from the newest attempt when the turn names none', () => {
    const words = runningWords(
      makeMessage({
        status: 'running',
        agent: null,
        work: makeWork({ attempts: [makeAttempt(), makeAttempt({ number: 2, host: 'codex', host_label: 'Codex' })] }),
      }),
    );
    expect(words.headline).toBe('Codex is working');
  });
});

describe('a message that ended without an answer', () => {
  it('says so in plain words, with the reason when there is one', () => {
    expect(endedWords(makeMessage({ status: 'cancelled' }))).toBe('This was stopped before it got an answer.');
    expect(endedWords(makeMessage({ status: 'failed' }))).toBe('This didn’t get an answer.');
    expect(
      endedWords(
        makeMessage({ status: 'failed', work: makeWork({ wait: { code: 'x', text: 'The worker stopped twice.' } }) }),
      ),
    ).toBe('This didn’t get an answer. The worker stopped twice.');
    expect(
      endedWords(makeMessage({ status: 'failed', work: makeWork({ wait: { code: 'x', text: 'no agent is free' } }) })),
    ).toBe('This didn’t get an answer. No agent is free.');
  });
});

describe('the quota line', () => {
  const from = { host: 'claude-code', host_label: 'Claude Code', kind: 'quota', retry_at: null, simulated: false };

  it('is one sentence naming who ran out and who goes on', () => {
    expect(quotaLine(makeAttempt({ number: 2, host: 'codex', host_label: 'Codex', failover_from: from }))).toBe(
      'Claude Code reached its usage limit. Codex is continuing this task from the last checkpoint.',
    );
  });

  it('is there for a quota only, and only on the attempt that took over', () => {
    expect(quotaLine(makeAttempt())).toBeNull();
    expect(quotaLine(makeAttempt({ failover_from: { ...from, kind: 'sign_in' } }))).toBeNull();
    expect(quotaLine(makeAttempt({ host: null, host_label: null, failover_from: { ...from, host_label: '' } }))).toBe(
      'Claude Code reached its usage limit. Another agent is continuing this task from the last checkpoint.',
    );
  });

  it('is drawn once for a transfer, however many attempts came after it', () => {
    const first = makeAttempt({ number: 1, ended_at: '2026-10-17T10:01:00.000Z', outcome: 'FAILED' });
    const took = makeAttempt({ number: 2, host: 'codex', host_label: 'Codex', failover_from: from });
    // The daemon finds the same used-up quota for every later attempt.
    const again = makeAttempt({ number: 3, host: 'codex', host_label: 'Codex', failover_from: from });
    expect(quotaLines([first, took, again])).toEqual([
      'Claude Code reached its usage limit. Codex is continuing this task from the last checkpoint.',
    ]);
    // A second tool that runs out later is a transfer of its own.
    const later = {
      host: 'codex',
      host_label: 'Codex',
      kind: 'quota',
      retry_at: '2026-10-17T12:00:00.000Z',
      simulated: false,
    };
    const third = makeAttempt({ number: 4, host: 'antigravity', host_label: 'Antigravity', failover_from: later });
    expect(quotaLines([first, took, again, third])).toEqual([
      'Claude Code reached its usage limit. Codex is continuing this task from the last checkpoint.',
      'Codex reached its usage limit. Antigravity is continuing this task from the last checkpoint.',
    ]);
    // The tool that ran out, back on the same task, did not hand it to itself.
    const back = makeAttempt({ number: 2, failover_from: from });
    expect(quotaLines([first, back])).toEqual([]);
    expect(quotaLines([first, back, again])).toEqual([
      'Claude Code reached its usage limit. Codex is continuing this task from the last checkpoint.',
    ]);
    expect(quotaLines([])).toEqual([]);
  });
});

describe('an answered question with nothing to tell', () => {
  const passed = makeWork({
    goal_status: 'COMPLETED',
    task_status: 'COMPLETED',
    verification: 'passed',
    workspace: { branch: null, path: 'C:/demo/shop', isolated: false },
    checks: [
      { name: 'scope', outcome: 'passed' },
      { name: 'credentials', outcome: 'PASSED' },
    ],
  });

  it('is quiet when its checks passed and nothing changed', () => {
    expect(quietAnswer(makeMessage({ mode: 'ask', work: passed }))).toBe(true);
    expect(quietAnswer(makeMessage({ mode: 'ask', work: { ...passed, verification: 'skipped', checks: [] } }))).toBe(
      true,
    );
  });

  it('is not quiet when a check failed or could not run, a file changed, or something waits for the person', () => {
    const ask = (work: Partial<typeof passed>) =>
      quietAnswer(makeMessage({ mode: 'ask', work: { ...passed, ...work } }));
    expect(ask({ verification: 'failed' })).toBe(false);
    expect(ask({ checks: [{ name: 'credentials', outcome: 'failed' }] })).toBe(false);
    expect(ask({ checks: [{ name: 'scope', outcome: 'blocked' }] })).toBe(false);
    expect(ask({ changed_paths: ['src/a.ts'] })).toBe(false);
    expect(ask({ verification: 'pending' })).toBe(false);
    expect(ask({ decisions: [{ kind: 'check', id: 'task_1' }] })).toBe(false);
  });

  it('is only ever an answered question: a Do, a Plan and a failed question keep their facts', () => {
    expect(quietAnswer(makeMessage({ mode: 'do', work: passed }))).toBe(false);
    expect(quietAnswer(makeMessage({ mode: 'plan', work: passed }))).toBe(false);
    expect(quietAnswer(makeMessage({ mode: 'ask', status: 'failed', work: passed }))).toBe(false);
    expect(quietAnswer(makeMessage({ mode: 'ask', work: null }))).toBe(false);
  });
});

describe('the facts of a message’s work', () => {
  it('writes an attempt, a verification, a check and the changed files in words', () => {
    expect(attemptLine(makeAttempt())).toBe('Attempt 1 · Claude Code · Running');
    // An attempt whose record names no app: its agent as the board names it, its key as the last resort.
    const bare = makeAttempt({ host: null, host_label: null, agent_key: 'codex-1' });
    const board = makeSnapshot({
      agents: [makeAgent({ agent_key: 'codex-1', harness_id: 'h_x1' })],
      harnesses: [makeHarness({ harness_id: 'h_x1', vendor: 'codex', name: 'Codex' })],
    });
    expect(attemptLine(bare, board)).toBe('Attempt 1 · Codex · Running');
    expect(attemptLine(bare)).toBe('Attempt 1 · codex-1 · Running');
    const keyOnly = makeReply({ agent: { key: 'codex-1', host: null, label: null, model: null, effort: null } });
    expect(authorWords(keyOnly, board).name).toBe('Codex');
    expect(authorWords(keyOnly).name).toBe('codex-1');
    expect(attemptLine(makeAttempt({ number: 2, ended_at: '2026-10-17T10:05:00.000Z', outcome: 'FAILED' }))).toBe(
      'Attempt 2 · Claude Code · Failed',
    );
    // The daemon's outcomes are its own words: each is said as a person would say it.
    const ended = (outcome: string | null) =>
      attemptLine(makeAttempt({ ended_at: '2026-10-17T10:05:00.000Z', outcome }))
        .split(' · ')
        .at(-1);
    expect(ended('completed_claim')).toBe('Finished');
    expect(ended('failed')).toBe('Failed');
    expect(ended('cancelled')).toBe('Canceled');
    expect(ended('released')).toBe('Unassigned');
    expect(ended('declined')).toBe('Didn’t start');
    expect(ended(null)).toBe('Ended');
    // One this page does not know is still words, never an identifier.
    expect(ended('timed_out')).toBe('Timed out');
    for (const outcome of ['completed_claim', 'failed', 'cancelled', 'released', 'declined']) {
      expect(ended(outcome)).not.toMatch(/_|claim|released|declined/i);
    }
    // An attempt whose tool could not go on did not fail: it says what stopped it (2026-12-06).
    const endedBy = (ended_by: string, outcome = 'failed') =>
      attemptLine(makeAttempt({ ended_at: '2026-10-17T10:05:00.000Z', outcome, ended_by }))
        .split(' · ')
        .at(-1);
    expect(endedBy('quota')).toBe('Reached its usage limit');
    expect(endedBy('rate_limit')).toBe('Reached a rate limit');
    expect(endedBy('auth')).toBe('Wasn’t signed in');
    expect(endedBy('transport', 'released')).toBe('Lost its connection');
    expect(endedBy('something_new')).toBe('Something new');
    // An attempt that still runs says so, whatever it carries.
    expect(attemptLine(makeAttempt({ ended_by: 'quota' }))).toBe('Attempt 1 · Claude Code · Running');
    expect(verificationWords('passed')).toEqual({ text: 'Checks passed', tone: 'good' });
    expect(verificationWords('failed')).toEqual({ text: 'Checks failed', tone: 'bad' });
    expect(verificationWords('pending')?.tone).toBe('warn');
    expect(verificationWords(null)).toBeNull();
    expect(checkOutcome('passed')).toBe('Passed');
    expect(checkOutcome('BLOCKED')).toBe('Error');
    expect(changedWords(['a.ts'])).toBe('1 file changed');
    expect(changedWords(['a.ts', 'b.ts', 'c.ts'])).toBe('3 files changed');
  });

  it('says what a worker does right now in a few words', () => {
    expect(stepWords({ kind: 'read', target: 'C:/demo/shop/src/menu/menu.service.ts', decision: 'allow' })).toBe(
      'Reading menu.service.ts',
    );
    expect(stepWords({ kind: 'write', target: 'src/a.ts', decision: 'ask' })).toBe(
      'Editing a.ts (needs your approval)',
    );
    expect(stepWords({ kind: 'command', target: 'pnpm test', decision: 'deny' })).toBe(
      'Running a command (denied by Friday)',
    );
    expect(stepWords({ kind: 'search', target: null, decision: 'failed' })).toBe('Searching (failed)');
  });
});
