/**
 * Test switches of a daemon started in fault-test mode (contract of 2026-12-05, quota): one route,
 * `POST debug/simulate-quota`, which makes a worker's quota run out without spending any.
 *
 * The route exists only when the daemon's own process was started with FRIDAY_DEBUG_FAULTS=1. The
 * variable is read here once, as the application is built at daemon start: never from
 * `.friday/config.yaml`, which is tracked and reloaded while the daemon runs, so a switch that cuts
 * an attempt off cannot be turned on by a file or left on by one. Without the variable nothing is
 * registered and the path answers as any unknown route does.
 */
import { FridayError, type TokenClass } from '@friday/protocol';
import type { ProjectRef } from '@friday/sdk';
import type { FridayState } from '@friday/state';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from './app.js';
import type { Logger } from './log.js';
import { type QuotaContext, type SimulateQuotaInput, type SimulateQuotaResult, simulateQuota } from './recovery.js';

/** The variable that starts a daemon in fault-test mode, and the one value that does. */
export const DEBUG_FAULTS_VAR = 'FRIDAY_DEBUG_FAULTS';

/** Whether this environment asks for fault-test mode: exactly `1`, nothing looser. */
export function faultTestMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[DEBUG_FAULTS_VAR] === '1';
}

/** The longest wait a quota names: seven days (the protocol's limit for `retry_after_s`). */
export const SIMULATED_RETRY_MAX_S = 604_800;

/**
 * What the switch takes. Nothing else: an unknown field is refused, not dropped. A task ends its
 * active attempt now; a host arms a one-shot for the next attempt accepted there; one of the two
 * must be given.
 */
export const SimulateQuotaBody = z
  .object({
    task_id: z.string().min(1).max(200).optional(),
    host: z.string().min(1).max(200).optional(),
    retry_after_s: z.number().int().min(1).max(SIMULATED_RETRY_MAX_S).optional(),
  })
  .strict()
  .refine((b) => b.task_id !== undefined || b.host !== undefined, {
    message: 'give task_id, host, or both',
  });

export interface DebugRouteDeps {
  app: Hono<AppEnv>;
  allow: (...classes: TokenClass[]) => MiddlewareHandler<AppEnv>;
  json: (c: Context<AppEnv>) => Promise<Record<string, unknown>>;
  state: FridayState;
  project: ProjectRef;
  logger: Logger;
  /** Fault-test mode. Left out: FRIDAY_DEBUG_FAULTS=1 in the daemon's own environment, read now. */
  enabled?: boolean;
  /** Ends an attempt as a quota failure, or arms a host; tests replace it. */
  simulate?: (ctx: QuotaContext, input: SimulateQuotaInput) => SimulateQuotaResult | Promise<SimulateQuotaResult>;
}

/** Registers the test switches when the daemon runs in fault-test mode; answers whether it did. */
export function mountDebugRoutes(deps: DebugRouteDeps): boolean {
  const enabled = deps.enabled ?? faultTestMode();
  if (!enabled) return false;
  const { app, allow, json, state, project, logger } = deps;
  const simulate = deps.simulate ?? simulateQuota;
  const P = '/api/v1/projects/:pid';
  logger.warn('fault-test mode is on: POST debug/simulate-quota can end an attempt as a quota failure', {
    variable: DEBUG_FAULTS_VAR,
  });

  app.post(`${P}/debug/simulate-quota`, allow('operator'), async (c) => {
    const body = SimulateQuotaBody.parse(await json(c));
    const input: SimulateQuotaInput = {
      ...(body.task_id !== undefined ? { task_id: body.task_id } : {}),
      ...(body.host !== undefined ? { host: body.host } : {}),
      ...(body.retry_after_s !== undefined ? { retry_after_s: body.retry_after_s } : {}),
    };
    const result = await simulate({ state, project, logger }, input);
    if (!result || typeof result.text !== 'string') {
      throw new FridayError('internal_error', 'the quota switch gave no answer');
    }
    logger.warn('simulated quota asked for', {
      task_id: result.task_id,
      run_id: result.run_id,
      host: result.host,
      applied: result.applied,
      armed: result.armed,
    });
    return c.json(result);
  });
  return true;
}
