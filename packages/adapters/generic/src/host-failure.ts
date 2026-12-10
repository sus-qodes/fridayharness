import type { HostFailure } from '@friday/protocol';

/**
 * Where a failure was seen: `start`, the host could not be launched or given its task; `exit`, the
 * host's process ended while a turn ran; `turn`, the host itself reported that its turn ended in
 * an error (which is a work failure unless the text says the host could not serve it).
 */
export type HostFailureSite = 'start' | 'exit' | 'turn';

// A sign-in the host no longer has: also a subscription's OAuth token that ran out ("OAuth token
// has expired", "Please run /login"), which read as a failed task (2026-11-17). Only the host's own
// words for it: "token expired" or "session expired" alone may be what a task's tests printed.
const AUTH =
  /not (?:logged|signed) in|please (?:log|sign) in|login required|unauthori[sz]ed|invalid (?:api[ -]?)?key|authentication(?:_| )\s*(?:failed|required|error)|expired (?:token|credentials|session)|oauth (?:access )?token (?:has |is )?expired|please run \/login|(?:^|\n)\s*(?:HTTP\s+)?40[13]\b/i;
// A used-up quota of the subscription or the account (2026-12-05): this sign-in serves nothing more
// until the quota's own reset, hours or days away, so the work may go on elsewhere. Only words that
// say the allowance itself ran out. Claude Code: "Claude AI usage limit reached|<epoch>", "5-hour
// limit reached ∙ resets 3pm", "You've hit your limit · resets 5pm", "You've hit your session limit
// · resets 3pm", "You've hit your Opus limit · resets Dec 9 at 5pm", "You're out of extra usage".
// Codex: "You've hit your usage limit. … try again in 3 days 4 hours", `usage_limit_reached`.
// Antigravity: "Individual quota reached. … Resets in 165h29m45s" (the words of a live session), a
// plan quota "exhausted" or "used up"; Google's "You have exhausted your capacity on this model.
// Your quota will reset after 2h30m." An account out of credits. A subscription's usage limit used
// to count as the work's failure, so the task was retried at once on the same host and handed to a
// person as failed (2026-11-17).
// Never a disk's quota (the work's own failure), and neither "quota exceeded", a bare "usage limit"
// nor a rate limit that names its reset is taken for one: Google says the first of a per-minute
// limit too, and a wrong quota would move the work to another agent for nothing. Those stay a brief
// limit, below. A task's own text is not one either (2026-12-05): a limit with no owner ("reached
// the daily limit of 5 deploys", "daily limit reached") needs the reset beside it, a number after
// "limit reached" is a moment only after a bar ("memory limit reached: 2147483648 bytes" is not),
// and "reset" must say when, not what to do ("context limit reached: reset the conversation").
const KIND = '(?:usage|plan|subscription|(?:5|five)[- ]hour|session|daily|weekly|monthly)';
// Between a limit and the reset it names: "∙ resets 3pm", ", resets 9am", ". Resets in 45s".
const THEN = '\\s*[|∙·•,;:.-]?\\s*';
// A reset that says when: a length of time, a time of day, a day. Never "reset the session".
const RESET_WHEN =
  'resets?[ \\t]+(?:(?:in|at|on)\\b|(?:sun|mon|tue|wed|thu|fri|sat|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|\\d)';
const NOT_DISK = '(?<!disk |storage |file |filesystem )';
const QUOTA = new RegExp(
  [
    'usage[ _-]limit[ _-](?:has been |was |is )?(?:reached|exceeded|hit)',
    // Whose limit it is says it is the account's: "your weekly limit", "your session limit".
    `\\b(?:hit|reached|exceeded) your (?:${KIND}[ -])+limit`,
    `\\b(?:hit|reached|exceeded) the (?:${KIND}[ -])*(?:usage|plan|subscription)[ -]limit`,
    // Any other limit of yours, a model's by name, is one when its reset stands beside it.
    `\\b(?:hit|reached|exceeded) your (?:(?!rate\\b)[\\w.-]+ ){0,2}limit\\b${THEN}${RESET_WHEN}`,
    '\\bhit your limit\\b',
    '\\b(?:(?:5|five)[- ]hour|plan|subscription) (?:usage )?limit (?:has been |was |is )?(?:reached|exceeded|hit)',
    `(?<!rate[ _-]?)limit reached(?:\\s*\\|\\s*\\d{9,11}\\b|${THEN}${RESET_WHEN})`,
    `${NOT_DISK}quota (?:limit )?(?:has been |was |is )?(?:exhausted|used up|reached)`,
    'exhausted your (?!disk |storage |file |filesystem )(?:\\w+ )?(?:quota|capacity)',
    'out of (?:quota|credits|(?:extra )?usage)',
    'insufficient[ _-]quota',
    'credit balance is too low',
  ].join('|'),
  'i',
);
// What makes quota words a brief limit after all: the window they name is a minute or a second.
const BRIEF = /per[ _-]?(?:minute|second|min\b|sec\b)|\b[rt]pm\b/i;
// A brief limit that passes with time and follows its own retry: too many requests, an overloaded
// or full server, and every limit not surely a used-up quota. "limit reached" alone is not taken
// for one: a task's own error may say it (a recursion limit, a context limit, a memory limit with
// its size). Antigravity's words (2026-12-02): Google's "No capacity" (HTTP 503, seen in a live
// session) and "RESOURCE_EXHAUSTED".
const RATE = new RegExp(
  [
    'rate[ -]?limit|too many requests|(?:^|\\n)\\s*(?:HTTP\\s+)?(?:429|529)\\b|overloaded',
    '(?:api|token|request|usage|insufficient)[ _-]quota|quota_exceeded|at capacity|no capacity|resource[ _]exhausted',
    `${NOT_DISK}quota (?:limit )?(?:has been |was |is )?(?:exceeded|exhausted|used up|reached)`,
    'exceeded your (?:current )?quota|out of (?:quota|credits)|try again (?:later|in)|retry[- ]after[:\\s]+\\d',
    'usage limit|\\b(?:5|five)[- ]hour limit|\\b(?:hourly|daily|weekly|monthly|session|plan) (?:usage )?limit',
    'hit (?:your|the) (?:usage )?limit',
    `limit reached(?:\\s*\\|\\s*\\d{9,11}\\b|${THEN}${RESET_WHEN})`,
  ].join('|'),
  'i',
);
const RETRY_AFTER = /retry[- ]after[:\s]+(\d+)/i;
// A length of time, in a person's words or a program's: "5 minutes", "3 days 4 hours", "165h29m45s".
const SPAN_UNIT = '(?:weeks?|wks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|milliseconds?|ms|seconds?|secs?|s)(?![a-z])';
const SPAN_PART = new RegExp(`(\\d+(?:\\.\\d+)?)[ \\t]*(${SPAN_UNIT})`, 'gi');
const WAIT_IN = new RegExp(
  `(?:(?:try again|retry|resets?) in|retry[- ]after:?|resets? after)[ \\t]+((?:\\d+(?:\\.\\d+)?[ \\t]*${SPAN_UNIT}[ \\t,]*(?:and[ \\t]+)?)+)`,
  'i',
);
// When a used-up quota lifts: the moment itself after a bar (seconds since 1970), or a time of day,
// with its day when it is not today's ("resets 3pm", "resets Mon 9am", "resets Oct 9 at 5pm", "try
// again at Dec 9th, 2026 3:45 PM").
const RESET_EPOCH = /limit reached\s*\|\s*(\d{9,11})\b/i;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const RESET_AT =
  /(?:resets?(?:\s+(?:at|on))?|(?:try again|retry) (?:at|on))\s+(?:(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs?|rsday)?|fri(?:day)?|sat(?:urday)?)\b,?\s+)?(?:(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?,?\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i;
const LAUNCH = /ENOENT|EACCES|spawn|not found|is not recognized|no such file|cannot execute|command not found/i;
// A model the host cannot serve on this account or machine (Codex with a ChatGPT account refusing a
// model name; a model that does not exist there): the host's failure, benched as `runtime_unavailable`.
const UNSUPPORTED_MODEL =
  /model['"]? .{0,80}?(?:is )?not (?:supported|available|found)|unsupported model|unknown model|model_not_found|no such model|model .{0,40}?does not exist|invalid model selection/i;

const DAY_S = 86_400;
/** The longest wait taken from a host's words about a brief limit: a day. */
const RATE_LIMIT_MAX_S = DAY_S;
/** The longest wait taken for a used-up quota: a week, which is what `HostFailure` allows one. */
const QUOTA_MAX_S = 7 * DAY_S;
/**
 * A quota that is back sooner than this is waited out like a brief limit (2026-12-05): moving the
 * work to another agent costs more than ten minutes, and a task is moved only once.
 */
const QUOTA_MIN_S = 10 * 60;
/** A day named without its year lies at most this far ahead; further is a misreading, and no wait at all. */
const RESET_DATE_MAX_S = 32 * DAY_S;

const unitSeconds = (unit: string): number => {
  const u = unit.toLowerCase();
  if (u === 'ms' || u.startsWith('milli')) return 0.001;
  if (u.startsWith('w')) return 7 * DAY_S;
  if (u.startsWith('d')) return DAY_S;
  if (u.startsWith('h')) return 3600;
  if (u.startsWith('m')) return 60;
  return 1;
};

/** The seconds in a length of time as written: every number with its unit, added up. */
function spanSeconds(span: string): number {
  let total = 0;
  for (const part of span.matchAll(SPAN_PART)) total += Number(part[1]) * unitSeconds(part[2] ?? 's');
  return total;
}

/**
 * The moment a host said its limit lifts, from a time of day and the day it named, read in this
 * machine's time zone, as the host printed it. A time alone is the next time the clock shows it; a
 * weekday is its next occurrence; a date that has passed, or lies too far ahead, says nothing.
 */
function resetMoment(text: string, now: Date): Date | undefined {
  const m = RESET_AT.exec(text);
  if (!m) return undefined;
  let hour = Number(m[5]);
  const minute = Number(m[6] ?? 0);
  const half = m[7]?.toLowerCase();
  if (half === 'pm' && hour < 12) hour += 12;
  if (half === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return undefined;
  const at = new Date(now.getTime());
  if (m[2]) {
    const month = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase());
    const day = Number(m[3]);
    const on = (year: number): boolean => {
      at.setFullYear(year, month, day);
      at.setHours(hour, minute, 0, 0);
      // The 31st of a month that has 30 days is no day at all.
      return at.getMonth() === month && at.getDate() === day;
    };
    if (!on(m[4] ? Number(m[4]) : now.getFullYear())) return undefined;
    // Without its year, a day that has passed is next year's (a limit reached in late December).
    if (!m[4] && at.getTime() <= now.getTime() && !on(now.getFullYear() + 1)) return undefined;
    const wait = (at.getTime() - now.getTime()) / 1000;
    if (wait <= 0) return undefined;
    return m[4] || wait <= RESET_DATE_MAX_S ? at : undefined;
  }
  at.setHours(hour, minute, 0, 0);
  if (m[1]) {
    const ahead = (WEEKDAYS.indexOf(m[1].slice(0, 3).toLowerCase()) - at.getDay() + 7) % 7;
    // Today's name with a time that has passed is next week's.
    at.setDate(at.getDate() + (ahead === 0 && at.getTime() <= now.getTime() ? 7 : ahead));
    return at;
  }
  // The next time the clock shows it: today, or tomorrow when it has passed.
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

/**
 * The seconds a limited host asked to wait, when its text says; capped to `max`, a day unless the
 * caller knows a quota ran out. A length of time is taken as written ("Retry-After: 120", "try again
 * in 2 days", "Resets in 165h29m45s"). A usage limit names the moment it lifts instead
 * (`…|<epoch>`, "resets 3pm", "resets at 15:30", "try again at Dec 9th, 2026 3:45 PM"): the wait is
 * from `now` to then, the time of day read in this machine's time zone, as the host printed it.
 */
export function retryAfterSeconds(
  text: string,
  now: Date = new Date(),
  max: number = RATE_LIMIT_MAX_S,
): number | undefined {
  const capped = (seconds: number): number => Math.min(max, Math.max(1, Math.ceil(seconds)));
  const span = WAIT_IN.exec(text);
  if (span) return capped(spanSeconds(span[1] ?? ''));
  const direct = RETRY_AFTER.exec(text);
  if (direct) return capped(Number(direct[1]));
  const epoch = RESET_EPOCH.exec(text);
  if (epoch) {
    const wait = Math.ceil(Number(epoch[1]) - now.getTime() / 1000);
    // A moment already past says nothing about how long to wait.
    return wait > 0 ? Math.min(max, wait) : undefined;
  }
  const at = resetMoment(text, now);
  return at ? capped((at.getTime() - now.getTime()) / 1000) : undefined;
}

/**
 * How a host failed, from what it printed or returned (ADR-0035 §3): a sign-in problem, a used-up
 * quota or a brief limit wherever it appears; otherwise a failure to launch or to take the task is
 * `start`, a process that died mid-turn is `transport`, and a turn the host ended with an error of
 * its own is a work failure, which is nobody's bench (null). A quota is tested before a brief limit
 * and taken only when the words are sure: in doubt it is `rate_limit`, which follows its own retry,
 * and so is a quota that says it is back within ten minutes. Its wait may be as long as a week; a
 * brief limit's, a day.
 */
export function classifyHostFailure(text: string, site: HostFailureSite, now: Date = new Date()): HostFailure | null {
  const t = text ?? '';
  if (AUTH.test(t)) return { kind: 'auth' };
  if (UNSUPPORTED_MODEL.test(t)) return { kind: 'runtime_unavailable' };
  const quotaWords = QUOTA.test(t);
  const words = quotaWords && !BRIEF.test(t) ? 'quota' : quotaWords || RATE.test(t) ? 'rate_limit' : null;
  if (words) {
    const named = retryAfterSeconds(t, now, words === 'quota' ? QUOTA_MAX_S : RATE_LIMIT_MAX_S);
    // Quota words with a reset a few minutes off: a brief limit after all, which follows its own retry.
    const kind = words === 'quota' && named !== undefined && named < QUOTA_MIN_S ? 'rate_limit' : words;
    return named === undefined ? { kind } : { kind, retry_after_s: named };
  }
  if (site === 'start') return { kind: 'start' };
  if (site === 'exit') return { kind: LAUNCH.test(t) ? 'start' : 'transport' };
  return null;
}
