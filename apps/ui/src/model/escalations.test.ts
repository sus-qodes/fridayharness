import { describe, expect, it } from 'vitest';
import { makeEscalation } from '../test/fixtures.js';
import {
  BRAIN_KINDS,
  cardKindOf,
  classifyEscalation,
  composeAnswer,
  isDirectGoal,
  LET_AGENT_DECIDE,
  type QuestionCardKind,
  quotaChoice,
  quotaQuestion,
} from './escalations.js';

const READY = { plannerAvailable: true };
const NO_PLANNER = { plannerAvailable: false };

describe('escalation kinds → cards (plan FD-21)', () => {
  const table: [string | null, QuestionCardKind][] = [
    [null, 'free'],
    ['ambiguous_intent', 'free'],
    ['recovery_needed', 'recovery'],
    ['routing_blocked', 'routing'],
    ['routing_violated', 'routing'],
    ['integration_conflict', 'integration'],
    ['integration_failed', 'integration'],
    ['unanswered_request', 'unanswered'],
    ['repeated_verification_failures', 'brain'],
    ['repeated_failures', 'brain'],
    ['replan_limit', 'brain'],
    ['planner_unavailable', 'brain'],
    ['invalid_plan', 'brain'],
    ['budget_exceeded', 'brain'],
    ['plan_rejected', 'brain'],
    ['action_failed', 'brain'],
    ['setup_failed', 'setup'],
    ['check_not_run', 'checks'],
    ['folder_conflict', 'folder'],
    ['something_new', 'brain'],
  ];
  it.each(table)('%s → %s', (kind, card) => {
    expect(cardKindOf(kind)).toBe(card);
    expect(classifyEscalation(makeEscalation({ kind }), READY).card).toBe(card);
  });

  it('knows every Master Brain kind', () => {
    for (const k of BRAIN_KINDS) expect(cardKindOf(k)).toBe('brain');
  });
});

describe('classifyEscalation', () => {
  it('an agent question offers its options as chips, with send, let the agent decide and later', () => {
    const s = classifyEscalation(makeEscalation(), READY);
    expect(s.card).toBe('free');
    expect(s.asker).toBe('agent');
    expect(s.choices).toEqual(['Yes, stack them', 'No, one code per order']);
    expect(s.cliHints).toEqual([]);
    expect(s.actions).toEqual(['send', 'let-agent-decide', 'later']);
    expect(s.why).toBe('The spec does not say');
    expect(s.proposedAction).toBe('one code per order');
    expect(s.title).toBe('A question from the agent');
  });

  it('cleans chips: strings only, no blanks, no repeats, at most 20', () => {
    const options = ['a', '', '  ', 'a', 'b', 7, null, ...Array.from({ length: 30 }, (_, i) => `o${i}`)];
    const s = classifyEscalation(makeEscalation({ options: options as string[] }), READY);
    expect(s.choices[0]).toBe('a');
    expect(s.choices[1]).toBe('b');
    expect(s.choices).toHaveLength(20);
    expect(new Set(s.choices).size).toBe(20);
  });

  it('ambiguous_intent from the Master Brain is a free question', () => {
    const s = classifyEscalation(
      makeEscalation({ kind: 'ambiguous_intent', requested_by_kind: 'master_brain', options: ['Monthly', 'Yearly'] }),
      READY,
    );
    expect(s.card).toBe('free');
    expect(s.asker).toBe('master_brain');
    expect(s.choices).toEqual(['Monthly', 'Yearly']);
  });

  it('never offers the CLI instructions of a system kind as choices', () => {
    const kinds = [
      'recovery_needed',
      'routing_blocked',
      'routing_violated',
      'integration_conflict',
      'integration_failed',
      'unanswered_request',
      ...BRAIN_KINDS,
    ];
    for (const kind of kinds) {
      const options = [`friday recover task_1 --action reassign`, 'friday routing explain task_1'];
      const s = classifyEscalation(
        makeEscalation({ kind, options, requested_by_kind: 'system', goal_id: 'goal_1' }),
        READY,
      );
      expect(s.choices, kind).toEqual([]);
      expect(s.cliHints, kind).toEqual(options);
      expect(s.actions, kind).not.toContain('send');
      expect(s.asker, kind).toBe('friday');
    }
  });

  it('recovery_needed opens the recovery dialog for its task', () => {
    expect(classifyEscalation(makeEscalation({ kind: 'recovery_needed' }), READY).actions).toEqual([
      'recover',
      'later',
    ]);
    expect(classifyEscalation(makeEscalation({ kind: 'recovery_needed', task_id: null }), READY).actions).toEqual([
      'later',
    ]);
  });

  it('check_not_run sends the task back or cancels it, and is not a plan revision', () => {
    const s = classifyEscalation(
      makeEscalation({ kind: 'check_not_run', requested_by_kind: 'master_brain', goal_id: 'goal_1' }),
      READY,
    );
    expect(s.card).toBe('checks');
    expect(s.title).toBe('A check could not be run on this computer');
    expect(s.actions).toEqual(['rework-task', 'cancel-task', 'later']);
  });

  it('setup_failed runs the install again, sends the task back or cancels it: never a plan revision', () => {
    const s = classifyEscalation(
      makeEscalation({ kind: 'setup_failed', requested_by_kind: 'master_brain', goal_id: 'goal_1', options: ['x'] }),
      READY,
    );
    expect(s.card).toBe('setup');
    expect(s.title).toBe("A task's dependencies were not installed");
    expect(s.actions).toEqual(['install-again', 'rework-task', 'cancel-task', 'later']);
    expect(s.choices).toEqual([]);
    expect(s.cliHints).toEqual(['x']);
    expect(classifyEscalation(makeEscalation({ kind: 'setup_failed', task_id: null }), READY).actions).toEqual([
      'later',
    ]);
  });

  it('routing kinds explain, pin a model and cancel the task', () => {
    for (const kind of ['routing_blocked', 'routing_violated']) {
      expect(classifyEscalation(makeEscalation({ kind }), READY).actions).toEqual([
        'routing-why',
        'pin-model',
        'cancel-task',
        'later',
      ]);
    }
  });

  it('integration kinds integrate again, integrate a repair, open the worktree and cancel the goal', () => {
    const s = classifyEscalation(makeEscalation({ kind: 'integration_conflict', goal_id: 'goal_1' }), READY);
    expect(s.actions).toEqual(['open-worktree', 'integrate-again', 'integrate-repair', 'cancel-goal', 'later']);
    const noGoal = classifyEscalation(makeEscalation({ kind: 'integration_failed', goal_id: null }), READY);
    expect(noGoal.actions).not.toContain('cancel-goal');
  });

  it('unanswered_request is a reply box', () => {
    const s = classifyEscalation(
      makeEscalation({
        kind: 'unanswered_request',
        details: { evidence: ['What currency?'], requested_by: 'claude-1' },
      }),
      READY,
    );
    expect(s.actions).toEqual(['reply', 'later']);
    expect(s.evidence).toEqual(['What currency?']);
  });

  it('Master Brain kinds revise with a note when a planner is ready, else open the plan editor', () => {
    const e = makeEscalation({ kind: 'replan_limit', goal_id: 'goal_1', requested_by_kind: 'master_brain' });
    expect(classifyEscalation(e, READY).actions).toEqual(['revise-note', 'rework-task', 'cancel-task', 'later']);
    expect(classifyEscalation(e, NO_PLANNER).actions).toEqual([
      'write-revision',
      'rework-task',
      'cancel-task',
      'later',
    ]);
    const goalOnly = makeEscalation({ kind: 'invalid_plan', goal_id: 'goal_1', task_id: null });
    expect(classifyEscalation(goalOnly, READY).actions).toEqual(['revise-note', 'later']);
  });

  it('planner and budget kinds link to the planner settings; with nothing to act on, a reply is recorded', () => {
    const s = classifyEscalation(makeEscalation({ kind: 'planner_unavailable', goal_id: null, task_id: null }), READY);
    expect(s.actions).toEqual(['planner-settings', 'reply', 'later']);
    const b = classifyEscalation(makeEscalation({ kind: 'budget_exceeded', goal_id: 'g', task_id: null }), NO_PLANNER);
    expect(b.actions).toEqual(['write-revision', 'planner-settings', 'later']);
  });

  it('titles every known kind and humanizes unknown ones', () => {
    expect(classifyEscalation(makeEscalation({ kind: 'integration_conflict' }), READY).title).toBe(
      'A task’s work clashes with other work of its goal',
    );
    expect(classifyEscalation(makeEscalation({ kind: 'brand_new.kind' }), READY).title).toBe('Brand new kind');
  });

  it('reads evidence as a list or one string, and ignores other shapes', () => {
    expect(classifyEscalation(makeEscalation({ details: { evidence: 'one line' } }), READY).evidence).toEqual([
      'one line',
    ]);
    expect(classifyEscalation(makeEscalation({ details: { evidence: [1, 'x', null] } }), READY).evidence).toEqual([
      'x',
    ]);
    expect(classifyEscalation(makeEscalation({ details: null }), READY)).toMatchObject({
      why: null,
      proposedAction: null,
      evidence: [],
    });
  });
});

describe('composeAnswer', () => {
  it('composes "Selected:" and "Note:" lines, each only when present', () => {
    expect(composeAnswer('RS256', '')).toBe('Selected: RS256');
    expect(composeAnswer(null, 'use JWKS')).toBe('Note: use JWKS');
    expect(composeAnswer('RS256', '  rotate keys monthly  ')).toBe('Selected: RS256\nNote: rotate keys monthly');
    expect(composeAnswer(null, '   ')).toBe('');
    expect(composeAnswer('  ', '')).toBe('');
    expect(composeAnswer(null, 'line one\nline two')).toBe('Note: line one\nline two');
  });

  it('lets the agent decide with a fixed sentence', () => {
    expect(LET_AGENT_DECIDE).toBe('No preference; use your judgement');
  });
});

describe('a request started directly: Ask and Do (2026-12-05)', () => {
  const goals = [
    { goal_id: 'g-plan', mode: 'plan' },
    { goal_id: 'g-do', mode: 'do' },
    { goal_id: 'g-ask', mode: 'ask' },
    { goal_id: 'g-old' },
  ];

  it('knows a direct goal by its stored mode; an older goal without one is planned', () => {
    expect(isDirectGoal(goals, 'g-do')).toBe(true);
    expect(isDirectGoal(goals, 'g-ask')).toBe(true);
    expect(isDirectGoal(goals, 'g-plan')).toBe(false);
    expect(isDirectGoal(goals, 'g-old')).toBe(false);
    expect(isDirectGoal(goals, 'g-missing')).toBe(false);
    expect(isDirectGoal(goals, null)).toBe(false);
    expect(isDirectGoal(undefined, 'g-do')).toBe(false);
  });

  it('offers no revision of a plan that does not exist: Rework and Cancel stay', () => {
    const failing = makeEscalation({ kind: 'repeated_verification_failures', goal_id: 'g-do' });
    for (const plannerAvailable of [true, false]) {
      const s = classifyEscalation(failing, { plannerAvailable, directGoal: true });
      expect(s.actions).toEqual(['rework-task', 'cancel-task', 'later']);
      expect(s.directGoal).toBe(true);
    }
    // The same question of a planned goal keeps its revision.
    expect(classifyEscalation(failing, READY).actions).toEqual(['revise-note', 'rework-task', 'cancel-task', 'later']);
    expect(classifyEscalation(failing, { ...NO_PLANNER, directGoal: false }).actions[0]).toBe('write-revision');
  });

  it('with no task to act on, a direct goal’s question takes a plain reply', () => {
    const s = classifyEscalation(makeEscalation({ kind: 'action_failed', goal_id: 'g-do', task_id: null }), {
      plannerAvailable: true,
      directGoal: true,
    });
    expect(s.actions).toEqual(['reply', 'later']);
  });
});

describe('the quota question (2026-12-05)', () => {
  const workers = [
    {
      connection: 'codex',
      connection_label: 'Codex',
      model: 'openai/gpt-6.1-sol',
      model_label: 'GPT-6.1 Sol',
      effort: 'medium',
    },
    {
      connection: 'api-anthropic',
      connection_label: 'Anthropic API',
      model: 'claude-opus-5-5',
      model_label: 'Claude Opus 5.5',
      effort: null,
      metered: true,
    },
  ];
  /** The question as the daemon raises it (apps/daemon/src/recovery.ts). */
  const quota = (over: Parameters<typeof makeEscalation>[0] = {}, details: Record<string, unknown> = {}) =>
    makeEscalation({
      kind: 'recovery_needed',
      requested_by_kind: 'system',
      question:
        'Claude Code reached its quota while it worked on this task, and is back at 3:00 pm. The work so far is kept. Choose another worker to continue it now, or wait for Claude Code.',
      options: ['Choose another worker', 'Wait'],
      details: {
        reason: 'quota_exhausted',
        run_id: 'run_1',
        host: 'claude-code',
        host_label: 'Claude Code',
        reset_at: '2026-12-05T15:00:00.000Z',
        simulated: false,
        why: 'No fallback is available for this kind of task.',
        fallback: { kind: 'none', reason: 'No fallback is available for this kind of task.' },
        options: [
          { id: 'choose_worker', label: 'Choose another worker' },
          { id: 'wait', label: 'Wait' },
        ],
        workers,
        ...details,
      },
      ...over,
    });

  it('is a recovery question by kind that gets its own card: two buttons, no terminal hints', () => {
    const s = classifyEscalation(quota(), READY);
    expect(s.card).toBe('quota');
    expect(s.title).toBe('A worker reached its quota');
    expect(s.actions).toEqual(['choose-worker', 'wait-for-primary', 'later']);
    expect(s.cliHints).toEqual([]);
    expect(s.choices).toEqual([]);
    expect(s.why).toBe('No fallback is available for this kind of task.');
    expect(s.quota).toEqual({
      chooseLabel: 'Choose another worker',
      waitLabel: 'Wait',
      choose: 'choose_worker',
      wait: 'wait',
      host: 'claude-code',
      hostLabel: 'Claude Code',
      resetAt: '2026-12-05T15:00:00.000Z',
      workers: [
        { connection: 'codex', connectionLabel: 'Codex', modelLabel: 'GPT-6.1 Sol', effort: 'medium', metered: false },
        {
          connection: 'api-anthropic',
          connectionLabel: 'Anthropic API',
          modelLabel: 'Claude Opus 5.5',
          effort: null,
          metered: true,
        },
      ],
    });
  });

  it('answers with the option’s id, and names the chosen connection after a colon', () => {
    const q = quotaQuestion(quota());
    expect(q?.wait).toBe('wait');
    expect(quotaChoice(q as NonNullable<typeof q>, 'codex')).toBe('choose_worker:codex');
    expect(quotaChoice(q as NonNullable<typeof q>)).toBe('choose_worker');
    // A question that names no ids is answered with the options' own words, which Friday reads too.
    const plain = quotaQuestion(quota({}, { options: undefined }));
    expect(plain).toMatchObject({ choose: 'Choose another worker', wait: 'Wait' });
    expect(quotaChoice(plain as NonNullable<typeof plain>, 'codex')).toBe('Choose another worker:codex');
  });

  it('is known by its two options alone, or by its reason alone; workers it does not list are unknown, not none', () => {
    const byOptions = quotaQuestion(quota({ kind: 'something_else', details: null }));
    expect(byOptions).toMatchObject({ choose: 'Choose another worker', wait: 'Wait', workers: null, host: null });
    const byReason = quotaQuestion(quota({ options: null }));
    expect(byReason).toMatchObject({
      chooseLabel: 'Choose another worker',
      waitLabel: 'Wait',
      choose: 'choose_worker',
    });
    expect(quotaQuestion(quota({}, { workers: [] }))?.workers).toEqual([]);
    // Entries that name no connection are left out.
    expect(quotaQuestion(quota({}, { workers: [{ model: 'x' }, null, 'codex', workers[0]] }))?.workers).toHaveLength(1);
  });

  it('leaves every other question alone: another recovery question, or an agent using the same words', () => {
    const recovery = makeEscalation({
      kind: 'recovery_needed',
      requested_by_kind: 'system',
      options: ['reassign ("friday task recover")', 'wait for the agent'],
      details: { reason: 'harness_lost' },
    });
    expect(quotaQuestion(recovery)).toBeNull();
    expect(classifyEscalation(recovery, READY).card).toBe('recovery');
    expect(quotaQuestion(quota({ options: ['Wait'], details: null }))).toBeNull();
    const agent = classifyEscalation(quota({ kind: null, requested_by_kind: 'agent' }), READY);
    expect(agent.card).toBe('free');
    expect(agent.quota).toBeNull();
    expect(agent.choices).toEqual(['Choose another worker', 'Wait']);
  });

  it('without a task there is nothing to move to another worker: only the wait', () => {
    expect(classifyEscalation(quota({ task_id: null }), READY).actions).toEqual(['wait-for-primary', 'later']);
  });
});
