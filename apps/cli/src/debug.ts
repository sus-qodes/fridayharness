import { FridayError } from '@friday/protocol';
import type { DaemonClient } from '@friday/sdk';
import type { Command } from 'commander';
import { type GlobalOptions, operator, out, UsageError } from './context.js';

/**
 * Test switches of a Friday started in fault-test mode (FRIDAY_DEBUG_FAULTS=1): today one, which
 * makes a worker's quota run out without spending any, so the move to the fallback can be watched.
 * A Friday started the usual way has no such route, and the command says how to start one that has.
 */

/** What `POST debug/simulate-quota` answers. */
export interface SimulateQuotaAnswer {
  applied: boolean;
  armed: boolean;
  task_id: string | null;
  run_id: string | null;
  host: string | null;
  text: string;
}

export interface SimulateQuotaOptions {
  task?: string;
  host?: string;
  retryAfter?: number;
}

/** The longest wait a quota names: seven days. */
const RETRY_AFTER_MAX_S = 604_800;

/** Said when the running Friday has no test switch. */
export const FAULT_MODE_OFF = [
  'This Friday was not started in fault-test mode, so nothing was changed.',
  'To turn it on: close Friday, set FRIDAY_DEBUG_FAULTS=1, then start Friday again from that same window.',
  '  PowerShell:  $env:FRIDAY_DEBUG_FAULTS = "1"; friday start',
  '  bash:        FRIDAY_DEBUG_FAULTS=1 friday start',
  'Friday reads it once as it starts, so setting it while Friday runs changes nothing.',
].join('\n');

/**
 * Whether the daemon answered that the route does not exist: its own "no route" answer, or a bare
 * 404. A task or a project that is not found is a different answer and is passed on as it is.
 */
export function routeMissing(err: unknown): boolean {
  if (!(err instanceof FridayError)) return false;
  if (/^no route /.test(err.message)) return true;
  return err.errorName === 'internal_error' && /^daemon answered 404 /.test(err.message);
}

function seconds(value: string): number {
  const n = Number(value);
  if (!/^\d+$/.test(value.trim()) || n < 1 || n > RETRY_AFTER_MAX_S) {
    throw new UsageError(`--retry-after takes whole seconds from 1 to ${RETRY_AFTER_MAX_S} (7 days), not "${value}"`);
  }
  return n;
}

/** What happened, in plain words, then the daemon's own sentence. */
export function renderSimulateQuota(r: SimulateQuotaAnswer): string {
  const lines: string[] = [];
  const on = r.host ? ` on ${r.host}` : '';
  if (r.applied) {
    lines.push(
      `Done: the running attempt${r.task_id ? ` of ${r.task_id}` : ''}${on} was ended as if its quota had run out${r.run_id ? ` (${r.run_id})` : ''}.`,
    );
  }
  if (r.armed) {
    lines.push(
      `Armed: the next attempt that starts${on} will end as if its quota had run out. It happens once, then the switch is off again.`,
    );
  }
  if (!r.applied && !r.armed) lines.push('Nothing was changed.');
  if (r.text?.trim()) lines.push(r.text.trim());
  // The daemon's sentence ends with it already ("No real quota was used." / "… is used.").
  if ((r.applied || r.armed) && !/no real quota (?:was|is) used/i.test(r.text ?? '')) {
    lines.push('No real quota was used.');
  }
  return lines.join('\n');
}

/** Calls the switch. `off`: this Friday was not started in fault-test mode. */
export async function simulateQuotaVia(
  client: Pick<DaemonClient, 'post' | 'projectPath'>,
  o: SimulateQuotaOptions,
): Promise<{ off: true } | { off: false; answer: SimulateQuotaAnswer }> {
  if (!o.task && !o.host) throw new UsageError('say what to hit: --task <id>, --host <id>, or both');
  const body = {
    ...(o.task ? { task_id: o.task } : {}),
    ...(o.host ? { host: o.host } : {}),
    ...(o.retryAfter !== undefined ? { retry_after_s: o.retryAfter } : {}),
  };
  try {
    const answer = await client.post<SimulateQuotaAnswer>(client.projectPath('/debug/simulate-quota'), body);
    return { off: false, answer };
  } catch (e) {
    if (routeMissing(e)) return { off: true };
    throw e;
  }
}

export function registerDebugCommands(program: Command, g: () => GlobalOptions): void {
  const debug = program
    .command('debug')
    .description('test switches; they work only in a Friday started with FRIDAY_DEBUG_FAULTS=1');

  debug
    .command('simulate-quota')
    .description(
      "make a worker's quota run out without spending any: now for a task's running attempt, or once for the next attempt on a host",
    )
    .option('--task <id>', "end this task's running attempt as a quota failure now")
    .option('--host <id>', 'the next attempt that starts on this host fails once: claude-code, codex, antigravity, …')
    .option('--retry-after <seconds>', 'when the simulated quota comes back, in seconds (1 to 604800)', seconds)
    .action(async (o: SimulateQuotaOptions) => {
      if (!o.task && !o.host) throw new UsageError('say what to hit: --task <id>, --host <id>, or both');
      const { client } = operator(g());
      const r = await simulateQuotaVia(client, o);
      if (r.off) {
        out(g(), { fault_test_mode: false, applied: false, armed: false }, () => FAULT_MODE_OFF);
        process.exitCode = 1;
        return;
      }
      out(g(), r.answer, () => renderSimulateQuota(r.answer));
      if (!r.answer.applied && !r.answer.armed) process.exitCode = 1;
    });
}
