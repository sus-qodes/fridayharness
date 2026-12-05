/**
 * Why Friday starts none of its tools for a task, in sentences a person reads (2026-12-06).
 *
 * Each tool has its own reason (`refusal` of the agent launcher). Said one after the other they
 * read as one clause three times over: "Claude Code is turned off …; Codex is turned off …;
 * Antigravity is turned off …". Here the tools that share a reason are named together, each reason
 * stays its own sentence, and what the person can do about it is said last. Every sentence ends
 * with a full stop. Only the words are made here: the reason codes are the launcher's.
 */

export interface ToolRefusal {
  /** The tool by the name a person knows ("Claude Code"). */
  name: string;
  /** The launcher's reason code. */
  code: string;
  /** The launcher's own few words for this tool, used for a reason that is not grouped here. */
  short: string;
  /**
   * When Friday tries this tool again by itself, as a time of day ("3:00 pm"): a tool that stopped
   * each time it was started is not started before then, whatever the person does.
   */
  retry?: string;
}

/** "Claude Code", "Claude Code and Codex", "Claude Code, Codex and Antigravity". */
function listed(names: readonly string[], last: 'and' | 'or'): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} ${last} ${names[names.length - 1]}`;
}

/** A reason several tools can share, said of all of them at once. */
const WHY: Record<string, (names: string, many: boolean) => string> = {
  setup_disabled: (n, many) => `${n} ${many ? 'are' : 'is'} turned off in Friday's setup on this computer`,
  not_installed: (n, many) => `${n} ${many ? 'were' : 'was'} not found on this computer`,
  not_signed_in: (n, many) => `${n} ${many ? 'are' : 'is'} not signed in on this computer`,
  sign_in_unverified: (n, many) => `Friday could not see that ${n} ${many ? 'are' : 'is'} signed in on this computer`,
  spend_not_approved: (n, many) =>
    `${n} ${many ? 'are' : 'is'} signed in with an API key, which is charged per use, and Friday starts nothing by itself that costs money`,
  not_checked: (n) => `Friday could not check for ${n} on this computer just now`,
  start_failed: (n, many) => `${n} stopped each time Friday started ${many ? 'them' : 'it'}`,
};

/** What the person can do about a reason; `which` is the tool, one of several, or "one". */
const DO: Record<string, (which: string) => string> = {
  setup_disabled: (w) => `turn ${w} on in Friday's setup`,
  not_installed: (w) => `install ${w} and sign in to it`,
  not_signed_in: (w) => `sign in to ${w}`,
  sign_in_unverified: (w) => `open ${w} once and sign in to it`,
  spend_not_approved: (w) => `sign in to ${w} with your subscription instead of an API key`,
  not_supported: (w) => `update ${w}`,
};

/**
 * What is said of the tools that stopped each time Friday started them: Friday does not start them
 * again before their time, so opening one does not start the task. The person can see whether it
 * works meanwhile, and is told when Friday tries again.
 */
function retried(refusals: readonly ToolRefusal[]): string {
  const failed = refusals.filter((r) => r.code === 'start_failed');
  if (!failed.length) return '';
  const names = failed.map((r) => r.name);
  const when = failed.map((r, i) => `${r.name}${i === 0 ? ' again' : ''} ${r.retry ? `at ${r.retry}` : 'later'}`);
  return `Open ${listed(names, 'or')} yourself once to see that ${names.length > 1 ? 'they work' : 'it works'}. Friday tries ${listed(when, 'and')}.`;
}

const raised = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
/** Without the full stop a reason may already end with: one is added where the sentence ends. */
const open = (text: string): string => text.trim().replace(/[.\s]+$/, '');

/**
 * The words for a task no tool may be started for: why, with the tools that share a reason named
 * together, then what to do. `refusals` holds one entry per tool Friday could start, in the order
 * they are shown everywhere.
 */
export function noToolWords(refusals: readonly ToolRefusal[]): string {
  const lead = 'Friday has no tool it may start for this';
  const groups: { code: string; names: string[]; shorts: string[] }[] = [];
  for (const r of refusals) {
    const group = groups.find((g) => g.code === r.code);
    if (group) {
      group.names.push(r.name);
      group.shorts.push(r.short);
    } else groups.push({ code: r.code, names: [r.name], shorts: [r.short] });
  }
  if (!groups.length) return `${lead}.`;

  const reasons = groups.flatMap((g) => {
    const say = WHY[g.code];
    // A reason with words of its own per tool (why this version cannot be started) is said per tool.
    return say ? [say(listed(g.names, 'and'), g.names.length > 1)] : g.shorts.map(open);
  });
  const why =
    reasons.length === 1 ? `${lead}: ${reasons[0]}.` : `${lead}. ${reasons.map((r) => `${raised(r)}.`).join(' ')}`;

  const steps = groups.flatMap((g) => {
    const step = DO[g.code];
    if (!step) return [];
    // Any one of them is enough: "one" when they are all the tools there are, else by name.
    return [step(g.names.length > 1 && groups.length === 1 ? 'one' : listed(g.names, 'or'))];
  });
  const later = retried(refusals);
  if (!steps.length) {
    // Nothing for the person to do (Friday could not look): it looks again by itself.
    const looks = groups.some((g) => g.code !== 'start_failed')
      ? ' Friday looks again in a moment, and the task starts by itself when it finds one.'
      : '';
    return `${why}${looks}${later ? ` ${later}` : ''}`;
  }
  const todo = steps.join(', or ');
  // A step that is two things itself, or one of several, is set off from what follows it.
  return `${why} ${raised(todo)}${/ and |, or /.test(todo) ? ',' : ''} and the task starts by itself.${later ? ` ${later}` : ''}`;
}
