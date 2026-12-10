import { HostFailure } from '@friday/protocol';
import { describe, expect, it } from 'vitest';
import { classifyHostFailure, retryAfterSeconds } from './host-failure.js';

const DAY = 86_400;
// Local time: "resets 3pm" is read as this machine's clock shows it. A Tuesday.
const NOW = new Date(2026, 10, 17, 10, 0, 0);
/** The seconds from `NOW` to a local moment, whatever this machine's time zone does in between. */
const until = (...at: [number, number, number, number, number]) => (new Date(...at).getTime() - NOW.getTime()) / 1000;

describe('classifyHostFailure (ADR-0035 §3)', () => {
  it('sees a sign-in problem wherever it appears', () => {
    expect(classifyHostFailure('Not logged in. Please run claude login', 'turn')).toEqual({ kind: 'auth' });
    expect(classifyHostFailure('HTTP 401 Unauthorized', 'exit')).toEqual({ kind: 'auth' });
    expect(classifyHostFailure('invalid api key provided', 'start')).toEqual({ kind: 'auth' });
  });

  it('sees a rate limit, with the wait the host asked for', () => {
    expect(classifyHostFailure('HTTP 429 Too Many Requests', 'turn')).toEqual({ kind: 'rate_limit' });
    expect(classifyHostFailure('rate limit reached; Retry-After: 120', 'turn')).toEqual({
      kind: 'rate_limit',
      retry_after_s: 120,
    });
    expect(classifyHostFailure('Overloaded. Try again in 5 minutes.', 'exit')).toEqual({
      kind: 'rate_limit',
      retry_after_s: 300,
    });
    expect(retryAfterSeconds('retry after 999999')).toBe(86_400);
    expect(retryAfterSeconds('try again in 2 hours')).toBe(7200);
    expect(retryAfterSeconds('nothing said')).toBeUndefined();
  });

  it("sees a subscription's usage limit as a used-up quota, with the wait until it lifts (2026-11-17, 2026-12-05)", () => {
    const now = NOW;
    const epoch = Math.floor(now.getTime() / 1000) + 5400;
    expect(
      classifyHostFailure(`the Claude Code turn ended: success: Claude AI usage limit reached|${epoch}`, 'turn', now),
    ).toEqual({ kind: 'quota', retry_after_s: 5400 });
    expect(classifyHostFailure('5-hour limit reached ∙ resets 3pm', 'turn', now)).toEqual({
      kind: 'quota',
      retry_after_s: 5 * 3600,
    });
    expect(classifyHostFailure("You've hit your limit · resets at 10:30", 'turn', now)).toEqual({
      kind: 'quota',
      retry_after_s: 1800,
    });
    // A time of day that has passed is tomorrow's.
    expect(classifyHostFailure('weekly limit reached, resets 9am', 'exit', now)).toEqual({
      kind: 'quota',
      retry_after_s: 23 * 3600,
    });
    expect(retryAfterSeconds('resets 12am', now)).toBe(14 * 3600);
    // A moment already past, or no time at all: a quota, with the default wait.
    expect(classifyHostFailure('Claude AI usage limit reached|1000000000', 'turn', now)).toEqual({
      kind: 'quota',
    });
    expect(classifyHostFailure('You have hit your usage limit.', 'turn', now)).toEqual({ kind: 'quota' });
    expect(retryAfterSeconds('resets 25:00', now)).toBeUndefined();
  });

  it("sees a subscription's expired sign-in, and not what a task's own tests print", () => {
    expect(classifyHostFailure('OAuth token has expired. Please run /login', 'turn')).toEqual({ kind: 'auth' });
    expect(classifyHostFailure('API Error: OAuth access token expired', 'exit')).toEqual({ kind: 'auth' });
    // A turn that ended in an error of the work's own is nobody's sign-in and nobody's limit.
    for (const text of [
      'tests failed: expected "session expired" to equal "ok"',
      'AssertionError: token expired should redirect to the sign-in page',
      'RangeError: recursion limit reached in parse()',
      'the context limit reached; the conversation was compacted',
      'the Claude Code turn ended: error_max_turns',
    ]) {
      expect(classifyHostFailure(text, 'turn'), text).toBeNull();
    }
  });

  it('is a runtime failure when the host cannot serve the model it was given (the live check of 2026-10-22)', () => {
    expect(
      classifyHostFailure(
        `the Codex turn failed: {"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The 'openai/gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account."}}`,
        'turn',
      ),
    ).toEqual({ kind: 'runtime_unavailable' });
    expect(classifyHostFailure('unknown model: gpt-9', 'turn')).toEqual({ kind: 'runtime_unavailable' });
    expect(classifyHostFailure('model_not_found', 'exit')).toEqual({ kind: 'runtime_unavailable' });
  });

  it('reads Antigravity’s own words: Google’s capacity, a plan’s quota, a model it does not offer, no sign-in (2026-12-02)', () => {
    expect(
      classifyHostFailure('the Antigravity turn ended ERROR: 503 No capacity available for model', 'turn'),
    ).toEqual({
      kind: 'rate_limit',
    });
    // A plan's quota that ran out is a quota; Google's capacity above is a brief limit.
    expect(classifyHostFailure('RESOURCE_EXHAUSTED: quota exhausted for this plan', 'turn')).toEqual({
      kind: 'quota',
    });
    expect(classifyHostFailure('your quota has been used up; it resets 3pm', 'turn')).toMatchObject({
      kind: 'quota',
    });
    expect(classifyHostFailure('invalid model selection (--model "does-not-exist")', 'turn')).toEqual({
      kind: 'runtime_unavailable',
    });
    expect(classifyHostFailure('authentication required', 'exit')).toEqual({ kind: 'auth' });
    // A full disk is the work's own trouble, whatever word it uses.
    expect(classifyHostFailure('ENOSPC: disk quota exceeded while writing build output', 'turn')).toBeNull();
    expect(classifyHostFailure('storage quota exceeded', 'turn')).toBeNull();
    expect(classifyHostFailure('disk quota reached on /tmp', 'turn')).toBeNull();
  });

  it('is a start failure when the host could not be launched or given its task', () => {
    expect(classifyHostFailure('the turn could not start: EPIPE', 'start')).toEqual({ kind: 'start' });
    expect(classifyHostFailure('spawn claude ENOENT', 'exit')).toEqual({ kind: 'start' });
  });

  it('is a transport failure when the process died mid-turn, and nothing when the host ended its own turn in error', () => {
    expect(classifyHostFailure('it exited (1)', 'exit')).toEqual({ kind: 'transport' });
    expect(classifyHostFailure('the Claude Code turn ended: error_max_turns', 'turn')).toBeNull();
    expect(classifyHostFailure('', 'turn')).toBeNull();
  });
});

describe('a used-up quota is told from a brief limit (2026-12-05)', () => {
  it('is a quota in each host’s own words, with the reset the host named', () => {
    const inSixDays = Math.floor(NOW.getTime() / 1000) + 6 * DAY;
    const cases: [string, number | undefined][] = [
      // Claude Code: the moment after a bar (here six days on: a weekly limit), or a time of day.
      [`the Claude Code turn ended: success: Claude AI usage limit reached|${inSixDays}`, 6 * DAY],
      ['Claude usage limit reached. Your limit will reset at 3pm (America/New_York).', 5 * 3600],
      ['5-hour limit reached ∙ resets 3pm', 5 * 3600],
      ["You've hit your limit · resets 5pm", 7 * 3600],
      // Its limit by the name it has there: the session's, the week's, one model's, the extra usage bought.
      ["You've hit your session limit · resets 3pm", 5 * 3600],
      ['Session limit reached ∙ resets 3pm', 5 * 3600],
      ["You've hit your weekly limit · resets Nov 21 at 5pm", until(2026, 10, 21, 17, 0)],
      ["You've hit your Opus limit · resets Nov 21 at 5pm", until(2026, 10, 21, 17, 0)],
      ["You've hit your Opus 5.5 limit. Resets Thursday at 5:30pm", until(2026, 10, 19, 17, 30)],
      ["You're out of extra usage · resets 3pm", 5 * 3600],
      ["You've hit your session limit", undefined],
      // Codex: a length of time, a time of day, or a day with its year.
      [
        "the Codex turn failed: You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again in 3 hours 12 minutes.",
        3 * 3600 + 12 * 60,
      ],
      ["You've hit your usage limit. Try again in 2 days.", 2 * DAY],
      ["You've hit your usage limit. Try again in 3 days 4 hours 5 minutes.", 3 * DAY + 4 * 3600 + 300],
      ["You've hit your usage limit. Upgrade to Pro or try again at 3:45 PM.", 5 * 3600 + 45 * 60],
      ["You've hit your usage limit. Try again at Nov 20th, 2026 3:45 PM.", until(2026, 10, 20, 15, 45)],
      ['{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}', undefined],
      // Antigravity: the words of a live session, six days and twenty-one hours.
      [
        'the Antigravity turn ended ERROR: Individual quota reached. Please upgrade your subscription. Resets in 165h29m45s.',
        165 * 3600 + 29 * 60 + 45,
      ],
      // Google's words for a model's allowance, with the time it comes back after.
      ['You have exhausted your capacity on this model. Your quota will reset after 2h30m.', 2 * 3600 + 1800],
      ['You have exhausted your daily quota on this model.', undefined],
      ['Quota exhausted. Your quota will reset after 165h29m45s', 165 * 3600 + 29 * 60 + 45],
      // An account with nothing left to spend: no reset to wait for.
      ['You are out of credits. Add more to continue.', undefined],
      ['{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}', undefined],
      ['Your credit balance is too low to access the Anthropic API.', undefined],
      ["You've reached your weekly usage limit.", undefined],
    ];
    for (const [text, wait] of cases) {
      expect(classifyHostFailure(text, 'turn', NOW), text).toEqual(
        wait === undefined ? { kind: 'quota' } : { kind: 'quota', retry_after_s: wait },
      );
    }
  });

  it('keeps a brief limit a rate limit, with its own retry', () => {
    const cases: [string, number | undefined][] = [
      ['429', undefined],
      ['HTTP 429 Too Many Requests', undefined],
      ['rate limit exceeded', undefined],
      ['retry after 20s', 20],
      ['429 Too Many Requests: rate limit exceeded, retry after 20s', 20],
      ['Overloaded', undefined],
      ['529 overloaded_error: Overloaded', undefined],
      ['503 No capacity available for model', undefined],
      [
        'Rate limit reached for gpt-6 in organization org-1 on tokens per min (TPM): Limit 30000, Used 29000, Requested 2000. Please try again in 2s.',
        2,
      ],
      ['This request would exceed your organization’s rate limit of 30,000 input tokens per minute.', undefined],
      ['Too many requests. Try again in 5 minutes.', 300],
      // A rate limit that names its reset is still a rate limit.
      ['Rate limit reached. Resets in 45s.', 45],
      ['rate limit reached, resets 3pm', 5 * 3600],
    ];
    for (const [text, wait] of cases) {
      expect(classifyHostFailure(text, 'turn', NOW), text).toEqual(
        wait === undefined ? { kind: 'rate_limit' } : { kind: 'rate_limit', retry_after_s: wait },
      );
    }
  });

  it('calls a limit a rate limit whenever its words leave it in doubt', () => {
    for (const text of [
      // Google says "quota exceeded" of a per-minute limit too.
      'RESOURCE_EXHAUSTED: Quota exceeded for quota metric "Generate Content API requests per minute"',
      '429 RESOURCE_EXHAUSTED. Resource has been exhausted (e.g. check quota).',
      'You exceeded your current quota, please check your plan and billing details. Please retry in 35.21s.',
      'quota exceeded',
      // Quota words whose window is a minute.
      'Request quota exhausted: 60 requests per minute',
      'quota reached (GenerateRequestsPerMinutePerProjectPerModel)',
      // A limit named without saying it ran out, or without saying whose.
      'Approaching usage limit',
      'you hit the limit',
      'session limit reached',
      'hourly limit reached',
      'try again later',
      // A limit nobody owns, which a task's own output may print: no reset beside it, no quota.
      'Error: You have reached the daily limit of 5 deploys',
      'FAIL quota.test.ts: expected "daily limit reached" to be shown',
      'weekly limit reached',
      // A rate limit of yours that names its reset is still a rate limit.
      "You've reached your rate limit. Resets at 3pm.",
    ]) {
      expect(classifyHostFailure(text, 'turn', NOW)?.kind, text).toBe('rate_limit');
    }
    // And a limit of the work's own is still nobody's: a size is no moment, and "reset" that says
    // what to do is no reset time.
    for (const text of [
      'RangeError: recursion limit reached in parse()',
      'reached the token limit of this file',
      'Error: memory limit reached: 2147483648 bytes',
      'context limit reached; resets conversation',
      'context limit reached: reset the conversation to continue',
      'Tool call limit reached, reset the session',
      'You exhausted your disk quota on /home',
    ]) {
      expect(classifyHostFailure(text, 'turn', NOW), text).toBeNull();
    }
  });

  it('waits out a quota that is back within ten minutes, as a brief limit', () => {
    // Moving the work costs more than the wait, and a task is moved only once.
    const brief: [string, number][] = [
      ['Request limit reached; resets in 45s', 45],
      ['Individual quota reached. Resets in 0h0m45s.', 45],
      ['You have exhausted your capacity on this model. Your quota will reset after 12s.', 12],
      ["You've hit your usage limit. Try again in 9 minutes 59 seconds.", 599],
      ["You've hit your limit · resets at 10:05", 300],
    ];
    for (const [text, wait] of brief) {
      expect(classifyHostFailure(text, 'turn', NOW), text).toEqual({ kind: 'rate_limit', retry_after_s: wait });
    }
    // Ten minutes or more, or no time named at all: the quota it says it is.
    expect(classifyHostFailure("You've hit your usage limit. Try again in 10 minutes.", 'turn', NOW)).toEqual({
      kind: 'quota',
      retry_after_s: 600,
    });
    expect(classifyHostFailure('Individual quota reached.', 'turn', NOW)).toEqual({ kind: 'quota' });
  });

  it('waits up to 7 days for a quota and up to a day for a brief limit', () => {
    expect(classifyHostFailure('Individual quota reached. Resets in 400h0m0s.', 'turn', NOW)).toEqual({
      kind: 'quota',
      retry_after_s: 7 * DAY,
    });
    expect(classifyHostFailure('Too many requests. Try again in 2 days.', 'turn', NOW)).toEqual({
      kind: 'rate_limit',
      retry_after_s: DAY,
    });
    const farEpoch = Math.floor(NOW.getTime() / 1000) + 30 * DAY;
    expect(classifyHostFailure(`Claude AI usage limit reached|${farEpoch}`, 'turn', NOW)).toEqual({
      kind: 'quota',
      retry_after_s: 7 * DAY,
    });
    // Asked alone, a wait is capped to a day unless the caller says more is allowed.
    expect(retryAfterSeconds('Resets in 165h29m45s', NOW)).toBe(DAY);
    expect(retryAfterSeconds('Resets in 165h29m45s', NOW, 7 * DAY)).toBe(595_785);
    expect(retryAfterSeconds('try again in 2 days', NOW, 7 * DAY)).toBe(2 * DAY);
  });

  it('what it returns is always a host failure the protocol accepts', () => {
    for (const text of [
      'Individual quota reached. Resets in 400h0m0s.',
      'Individual quota reached. Please upgrade your subscription. Resets in 165h29m45s.',
      'Too many requests. Try again in 2 days.',
      'Please retry in 35.21s: rate limit',
      'usage limit reached; resets in 0s',
    ]) {
      const failure = classifyHostFailure(text, 'turn', NOW);
      expect(HostFailure.safeParse(failure).success, text).toBe(true);
    }
    // The protocol's own limits: a week for a quota, a day for everything else.
    expect(HostFailure.safeParse({ kind: 'quota', retry_after_s: 7 * DAY }).success).toBe(true);
    expect(HostFailure.safeParse({ kind: 'quota', retry_after_s: 7 * DAY + 1 }).success).toBe(false);
    expect(HostFailure.safeParse({ kind: 'rate_limit', retry_after_s: DAY }).success).toBe(true);
    expect(HostFailure.safeParse({ kind: 'rate_limit', retry_after_s: DAY + 1 }).success).toBe(false);
    expect(HostFailure.safeParse({ kind: 'quota' }).success).toBe(true);
  });
});

describe('retryAfterSeconds reads the wait a host named', () => {
  const week = 7 * DAY;

  it('adds up a length of time, in words or as a program prints it', () => {
    expect(retryAfterSeconds('Resets in 165h29m45s.', NOW, week)).toBe(165 * 3600 + 29 * 60 + 45);
    expect(retryAfterSeconds('resets in 45m30s', NOW)).toBe(45 * 60 + 30);
    expect(retryAfterSeconds('try again in 1 hour, 30 minutes and 10 seconds', NOW)).toBe(5410);
    expect(retryAfterSeconds('try again in 1 week', NOW, week)).toBe(week);
    expect(retryAfterSeconds('Please retry in 35.21s.', NOW)).toBe(36);
    expect(retryAfterSeconds('retry in 500ms', NOW)).toBe(1);
    expect(retryAfterSeconds('Retry-After: 120', NOW)).toBe(120);
    expect(retryAfterSeconds('retry after 5 minutes', NOW)).toBe(300);
    expect(retryAfterSeconds('Your quota will reset after 2h30m.', NOW)).toBe(9000);
    expect(retryAfterSeconds('resets after 45s', NOW)).toBe(45);
    // A length it cannot read is no wait at all, never a guess.
    expect(retryAfterSeconds('try again in a few minutes', NOW)).toBeUndefined();
    expect(retryAfterSeconds('try again in 1 month', NOW, week)).toBeUndefined();
    expect(retryAfterSeconds('Resets in 3 business days', NOW, week)).toBeUndefined();
  });

  it('reads a time of day as the next time the clock shows it', () => {
    expect(retryAfterSeconds('resets at 3pm', NOW)).toBe(5 * 3600);
    expect(retryAfterSeconds('resets 3pm', NOW)).toBe(5 * 3600);
    expect(retryAfterSeconds('Your limit will reset at 15:30 (Asia/Kolkata)', NOW)).toBe(5 * 3600 + 1800);
    expect(retryAfterSeconds('try again at 3:45 PM', NOW)).toBe(5 * 3600 + 45 * 60);
    expect(retryAfterSeconds('resets at 9am', NOW)).toBe(23 * 3600);
    // "try again" with a number that is no time of day is not a time of day.
    expect(retryAfterSeconds('try again 3 times', NOW)).toBeUndefined();
  });

  it('reads a named day: a weekday is its next one, a date is this year’s or the next', () => {
    expect(retryAfterSeconds('weekly limit reached ∙ resets Mon 9am', NOW, week)).toBe(until(2026, 10, 23, 9, 0));
    expect(retryAfterSeconds('resets Thursday at 5:30pm', NOW, week)).toBe(until(2026, 10, 19, 17, 30));
    // Today's name: later today, or next week when that time has passed.
    expect(retryAfterSeconds('resets Tue 3pm', NOW, week)).toBe(5 * 3600);
    expect(retryAfterSeconds('resets Tue 9am', NOW, week)).toBe(until(2026, 10, 24, 9, 0));
    expect(retryAfterSeconds('resets Nov 21, 5pm', NOW, week)).toBe(until(2026, 10, 21, 17, 0));
    expect(retryAfterSeconds('resets Nov 21 at 5pm', NOW, week)).toBe(until(2026, 10, 21, 17, 0));
    expect(retryAfterSeconds('try again at Nov 20th, 2026 3:45 PM.', NOW, week)).toBe(until(2026, 10, 20, 15, 45));
    // Further off than the cap: the cap.
    expect(retryAfterSeconds('resets Dec 1 at 9am', NOW, week)).toBe(week);
    expect(retryAfterSeconds('resets Nov 21, 5pm', NOW)).toBe(DAY);
    // A limit reached in late December resets in January.
    const newYearsEve = new Date(2026, 11, 30, 10, 0, 0);
    expect(retryAfterSeconds('resets Jan 2 at 9am', newYearsEve, week)).toBe(
      (new Date(2027, 0, 2, 9, 0, 0).getTime() - newYearsEve.getTime()) / 1000,
    );
    // A day that has passed, one that does not exist, or one a year off says nothing.
    expect(retryAfterSeconds('try again at Nov 10th, 2026 3:45 PM', NOW, week)).toBeUndefined();
    expect(retryAfterSeconds('resets Nov 31 at 9am', NOW, week)).toBeUndefined();
    expect(retryAfterSeconds('resets Nov 10 at 9am', NOW, week)).toBeUndefined();
    // A day without a time, or a word that only begins like a day, is not read.
    expect(retryAfterSeconds('resets Nov 21', NOW, week)).toBeUndefined();
    expect(retryAfterSeconds('resets monthly 5 times', NOW, week)).toBeUndefined();
  });
});
