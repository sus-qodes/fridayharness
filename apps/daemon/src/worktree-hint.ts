/**
 * What the board says of a task that changes files while Friday gives no task its own copy of the
 * project (2026-12-06), read by a person who never opens a terminal: why, and what to do inside
 * Friday. Null while tasks get their own copies.
 */
export function worktreeSetupHint(hasFirstVersion: boolean, mode: 'per_task' | 'off'): string | null {
  if (!hasFirstVersion) {
    return 'A task that changes files works in its own copy of the project, and that needs a first saved version of it. Open Project setup, press “Save a first Git version”, then restart Friday.';
  }
  if (mode !== 'off') return null;
  // A worker Friday starts never gets a copy while the project's settings give none: only an
  // agent the person runs in their editor can take the task, from a copy prepared by hand.
  return 'This project’s settings give no task its own copy of the project, so Friday starts no worker for a task that changes files. An agent you run in your editor can still take it: open the task, press “Prepare its own copy”, then open the folder it shows in your editor.';
}
