import { spawnSync } from 'node:child_process';
import path from 'node:path';

/**
 * Who holds a project's daemon lock (ADR-0012), and whether it is still the daemon that wrote it.
 *
 * A daemon removes its lock when it closes. One that is killed (Task Manager, a crash, the power)
 * leaves it, with its process id inside. "Is a process with this id alive?" was the whole check,
 * and Windows gives the ids of ended processes to new ones: after a kill, a project could not be
 * opened while some unrelated program happened to run under the old id, and the screen offered
 * only "Start Friday", which failed the same way (seen 2026-12-10: the id had gone to another
 * app of the person's a day later).
 *
 * The lock says when it was written, and the daemon that wrote it was running by then. So a live
 * process that started after that moment is not the holder: the lock is a leftover. Anything
 * that cannot be told leaves the old answer, "held": two daemons on one project is the worse fault.
 */

export interface LockHolder {
  pid?: unknown;
  at?: unknown;
}

/** How to look at a process: replaced in tests. */
export interface LockProbe {
  alive: (pid: number) => boolean;
  /** When the live process started, in milliseconds since the epoch; null when it cannot be told. */
  startedAt: (pid: number) => number | null;
}

/** A start this much after the lock was written is still taken for the holder's (clock grain). */
export const LOCK_SLACK_MS = 10_000;

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * When a live process started. On Windows, the time the system recorded when it created the
 * process, which a later change of the clock does not move. Elsewhere null: `ps` works a start
 * time out from the clock as it is now, so a clock set forward under a running daemon would make
 * that daemon look younger than its own lock; those systems keep the old check.
 */
export function processStartedAt(pid: number): number | null {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const shell = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const out = spawnSync(
      shell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`,
      ],
      { encoding: 'utf8', timeout: 8000, windowsHide: true },
    );
    if (out.status !== 0) return null;
    const at = Date.parse(out.stdout.trim());
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

const SYSTEM: LockProbe = { alive: pidAlive, startedAt: processStartedAt };

/**
 * Whether a lock is held by a live daemon. False for a leftover: no process id in it, no process
 * under that id, or a process there that started after the lock was written.
 */
export function lockIsHeld(holder: LockHolder, probe: LockProbe = SYSTEM): boolean {
  const pid = holder.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  if (!probe.alive(pid)) return false;
  // A lock held by this very process is a daemon of this process (a second start in one program).
  if (pid === process.pid) return true;
  const written = typeof holder.at === 'string' ? Date.parse(holder.at) : Number.NaN;
  if (!Number.isFinite(written)) return true;
  const started = probe.startedAt(pid);
  if (started === null) return true;
  return started <= written + LOCK_SLACK_MS;
}
