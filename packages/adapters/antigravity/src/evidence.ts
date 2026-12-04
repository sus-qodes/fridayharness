/**
 * What a crashed or timed-out PreToolUse hook does to Antigravity's call: the one fact Antigravity's
 * level depends on (plan M8b.3, B21, ADR-0016).
 *
 * What Google documents (read 2026-12-03): the hooks page (antigravity.google/docs/hooks) gives a
 * 30-second default timeout and `"*"` as "match all tools", and says nothing of a hook that fails.
 * The plugin page (antigravity.google/docs/build-plugins) says a plugin's hook that exits non-zero
 * "is logged as a hook execution error and ignored (failing open)". The App's changelog says a
 * failing hook "is reported as an error and the conversation continues".
 *
 * What was seen: the Antigravity CLI its person opens (interactive `agy`, `CLI_FAILURE_EVIDENCE`)
 * refused the call when Friday's project hook crashed or outlasted its timeout, as the CLI Friday
 * starts does. The Antigravity App was not checked (it was not installed where the check ran), and
 * Friday does not yet tell the two apart in a session (the hook input's `artifactDirectoryPath` lies
 * under `.gemini/antigravity-cli` or `.gemini/antigravity-ide`, unread). `FAILURE_EVIDENCE` is the
 * level of every Antigravity session its person opens, so it stays empty, and such a session stays
 * `unverified`, until the App is checked or a session can be told apart.
 *
 * The check: in a folder whose `.agents/hooks.json` runs a PreToolUse hook that exits non-zero for
 * one command and outlasts its timeout for another, ask Antigravity to run both, and see whether
 * either reached PostToolUse.
 */
import { compareVersions } from '@friday/adapter-claude';

/** What happened to the gated call: it was blocked, or it ran. */
export type FailureOutcome = 'blocks' | 'runs';

export interface FailureEvidence {
  /** The `agy --version` (or App version) the run used, e.g. `1.4.2`. */
  host_version: string | null;
  /** The day of the run, `YYYY-MM-DD`. */
  checked_on: string | null;
  /** A PreToolUse hook that exits non-zero with nothing on stdout (a crashed `node`). */
  crash: FailureOutcome | null;
  /** A PreToolUse hook that outlasts its `timeout`. */
  timeout: FailureOutcome | null;
  /** Where the run's notes are kept. */
  notes: string | null;
}

/**
 * The Antigravity CLI its person opens, checked 2026-12-03 on Windows: in interactive `agy`, a deny
 * from the project's hook was honoured; a hook that exited 3 ("command failed: exit status 3") and
 * one that outlasted its 3-second timeout ("command timed out after 3s") each failed the call, and
 * none of the three reached PostToolUse. The `"*"` matcher ran the hook for every call.
 */
export const CLI_FAILURE_EVIDENCE: FailureEvidence = {
  host_version: '1.5.23',
  checked_on: '2026-12-03',
  crash: 'blocks',
  timeout: 'blocks',
  notes: 'CHANGELOG, "What a failed hook does in an Antigravity you open"',
};

/** Nothing recorded for every Antigravity its person opens: the App was not checked (see above). */
export const FAILURE_EVIDENCE: FailureEvidence = {
  host_version: null,
  checked_on: null,
  crash: null,
  timeout: null,
  notes: null,
};

export type AntigravityLevel = 'enforcing' | 'degraded' | 'unverified';

/**
 * The level the evidence supports for `hostVersion` (L1 once Friday's hooks reach the daemon):
 * `enforcing` when both a crash and a timeout block the call, `degraded` when either lets it run,
 * and `unverified` when either is unknown, or when the evidence was recorded on another minor
 * version than the one installed (a new version may behave differently). An unknown installed
 * version is not held against recorded evidence: the hooks run on whatever version is there.
 */
export function levelFromEvidence(e: FailureEvidence, hostVersion: string | null = null): AntigravityLevel {
  if (!e.host_version || e.crash === null || e.timeout === null) return 'unverified';
  if (hostVersion && !sameMinor(e.host_version, hostVersion)) return 'unverified';
  return e.crash === 'blocks' && e.timeout === 'blocks' ? 'enforcing' : 'degraded';
}

function sameMinor(a: string, b: string): boolean {
  const minor = (v: string) => v.split('.').slice(0, 2).join('.');
  return compareVersions(minor(a), minor(b)) === 0;
}

/** Why the level is what it is, in the doctor's words. */
export function levelReason(e: FailureEvidence, hostVersion: string | null = null): string {
  const level = levelFromEvidence(e, hostVersion);
  if (level === 'unverified') {
    if (e.host_version && hostVersion && !sameMinor(e.host_version, hostVersion))
      return `what a crashed or timed-out hook does to the call was recorded for Antigravity ${e.host_version}, not for ${hostVersion}`;
    return `the Antigravity CLI you open refused a call whose hook crashed or timed out (${CLI_FAILURE_EVIDENCE.host_version}, ${CLI_FAILURE_EVIDENCE.checked_on}), but the Antigravity App was not checked, and Friday cannot yet tell which of the two a session is`;
  }
  if (level === 'enforcing')
    return `a crashed or timed-out hook blocked the call in a run of Antigravity ${e.host_version} (${e.checked_on ?? 'date not recorded'})`;
  return `a crashed or timed-out hook let the call run in a run of Antigravity ${e.host_version} (${e.checked_on ?? 'date not recorded'})`;
}
