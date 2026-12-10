/**
 * What keeps a host out of work, in words (2026-11-17), from the board's `host_blocks`: a failed
 * sign-in, which stays until a person says they signed in again, or a bench after a used-up quota,
 * a limit or a failure, which ends by itself. Pure: the notice in the Agents drawer and the routing
 * question's card both read these.
 */
import type { HostBlockView, UiSnapshot } from '@friday/protocol';
import { visible } from './text.js';

/** Hosts by the name a person knows them by. */
const HOST_NAMES: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
};

export function hostName(host: string): string {
  return HOST_NAMES[host] ?? visible(host);
}

/** The blocks in force, a failed sign-in first; `host` limits them to one host's. */
export function hostBlocks(board: UiSnapshot | null | undefined, host?: string): HostBlockView[] {
  const all = Array.isArray(board?.host_blocks) ? (board?.host_blocks ?? []) : [];
  return all
    .filter((b) => b && typeof b.host === 'string' && (!host || b.host === host))
    .sort((a, b) => Number(b.kind === 'sign_in') - Number(a.kind === 'sign_in'));
}

/** One key per block: a host, a model of it or all, and the kind. */
export function blockKey(b: HostBlockView): string {
  return `${b.host}|${b.model ?? ''}|${b.kind}`;
}

/**
 * When a bench ends, as this machine's clock shows it: the time of day, with its day when that is
 * not today (a used-up quota may come back days later).
 */
export function backAt(iso: string | null | undefined, now: Date = new Date()): string | null {
  if (!iso) return null;
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return null;
  const time = t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (t.toDateString() === now.toDateString()) return time;
  return `${t.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}, ${time}`;
}

/**
 * A time as Friday's own sentences write it ("3:00 pm"; with its day when that is not today), so a
 * card that says a time beside one of Friday's sentences says it the same way.
 */
export function clockWords(iso: string | null | undefined, now: Date = new Date()): string | null {
  if (!iso) return null;
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return null;
  const time = t
    .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    .replace(/ ?([AP])M$/i, (_m, half: string) => ` ${half.toLowerCase()}m`);
  if (t.toDateString() === now.toDateString()) return time;
  return `${t.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}, ${time}`;
}

/** Whether a bench is for a used-up quota: its detail starts with the kind of failure recorded. */
export function quotaBlock(b: HostBlockView): boolean {
  return b.kind === 'benched' && typeof b.detail === 'string' && b.detail.startsWith('quota:');
}

/** What a block says, without its button. */
export function blockSentence(b: HostBlockView, now: Date = new Date()): string {
  const who = `${hostName(b.host)}${b.model ? ` (${visible(b.model)})` : ''}`;
  if (b.kind === 'sign_in') {
    return `${who} isn’t signed in, so Friday doesn’t assign it tasks. Sign in to ${hostName(b.host)} in its own app, or by running it once in a terminal. Then select ${liftLabel(b)}.`;
  }
  const until = backAt(b.until, now);
  const out = `Friday won’t use it ${until ? `until ${until}` : 'for now'}`;
  if (quotaBlock(b)) return `${who} reached its usage limit, so ${out}. Friday retries it automatically.`;
  return `${who} hit a limit or failed, so ${out}. Friday retries it automatically.`;
}

/** What its button reads. */
export function liftLabel(b: HostBlockView): string {
  return b.kind === 'sign_in' ? 'Retry' : 'Retry now';
}

/**
 * What is said once a block was lifted (`POST readiness/clear`). A quota that ran out in another
 * project is a stop this computer keeps for all of them: lifting it is said too, since this
 * project may have had no record of its own to end.
 */
export function liftedWords(b: HostBlockView, answer: { pc_quota_lifted?: boolean } | null | undefined): string {
  const tried = `Friday will retry ${hostName(b.host)} with the next task`;
  return answer?.pc_quota_lifted === true
    ? `${tried}, and the usage-limit block this computer kept for it is cleared`
    : tried;
}
