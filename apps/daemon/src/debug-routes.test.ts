import type { TokenClass } from '@friday/protocol';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import type { AppEnv } from './app.js';
import { type DebugRouteDeps, faultTestMode, mountDebugRoutes, SimulateQuotaBody } from './debug-routes.js';
import type { Logger } from './log.js';
import type { QuotaContext, SimulateQuotaInput, SimulateQuotaResult } from './recovery.js';

/**
 * The test switch of a daemon in fault-test mode (2026-12-05): mounted only when asked for, takes
 * exactly its body, and answers what the quota switch answered. The switch itself is replaced here;
 * the route in a real daemon, with its token, is in tests/integration/debug-routes.test.ts.
 */

const PROJECT = 'proj_test';
const URL = `http://local/api/v1/projects/${PROJECT}/debug/simulate-quota`;

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };

const ANSWER: SimulateQuotaResult = {
  applied: true,
  armed: false,
  task_id: 'task_1',
  run_id: 'run_1',
  host: 'claude-code',
  text: 'Simulated: Claude Code reached its quota.',
};

/** An application with only the debug routes, the daemon's body reader, and a record of what was asked. */
function rig(
  opts: Pick<DebugRouteDeps, 'enabled'> & { answer?: () => SimulateQuotaResult | Promise<SimulateQuotaResult> },
) {
  const app = new Hono<AppEnv>();
  const asked: { ctx: QuotaContext; input: SimulateQuotaInput }[] = [];
  const classes: TokenClass[][] = [];
  app.onError((err, c) =>
    err instanceof ZodError
      ? c.json({ issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }, 400)
      : c.json({ message: (err as Error).message }, 500),
  );
  const deps: DebugRouteDeps = {
    app,
    allow: (...c) => {
      classes.push(c);
      return async (_c, next) => next();
    },
    json: async (c) => JSON.parse((await c.req.text()) || '{}') as Record<string, unknown>,
    state: { marker: 'state' } as unknown as DebugRouteDeps['state'],
    project: { project_id: PROJECT, name: 'test', root: 'C:/nowhere' } as DebugRouteDeps['project'],
    logger: quiet,
    simulate: (ctx, input) => {
      asked.push({ ctx, input });
      return (opts.answer ?? (() => ANSWER))();
    },
    ...('enabled' in opts ? { enabled: opts.enabled } : {}),
  };
  const mounted = mountDebugRoutes(deps);
  const post = (body: unknown) =>
    app.request(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { app, asked, classes, mounted, post, deps };
}

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FRIDAY_DEBUG_FAULTS;
  delete process.env.FRIDAY_DEBUG_FAULTS;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FRIDAY_DEBUG_FAULTS;
  else process.env.FRIDAY_DEBUG_FAULTS = saved;
});

describe('fault-test mode', () => {
  it('is asked for by FRIDAY_DEBUG_FAULTS=1 and by nothing looser', () => {
    expect(faultTestMode({ FRIDAY_DEBUG_FAULTS: '1' })).toBe(true);
    for (const value of ['', '0', 'true', 'yes', ' 1', '11']) {
      expect(faultTestMode({ FRIDAY_DEBUG_FAULTS: value }), JSON.stringify(value)).toBe(false);
    }
    expect(faultTestMode({})).toBe(false);
  });

  it('registers nothing without it: the path is unknown to the application', async () => {
    const r = rig({ enabled: false });
    expect(r.mounted).toBe(false);
    expect(r.classes).toEqual([]);
    expect((await r.post({ host: 'codex' })).status).toBe(404);
    expect(r.asked).toEqual([]);
  });

  it('reads the variable of its own process when it is not told, once, as it is mounted', async () => {
    const off = rig({});
    expect(off.mounted).toBe(false);
    // Turning it on while the daemon runs changes nothing: what was mounted stays as it was.
    process.env.FRIDAY_DEBUG_FAULTS = '1';
    expect((await off.post({ host: 'codex' })).status).toBe(404);

    const on = rig({});
    expect(on.mounted).toBe(true);
    delete process.env.FRIDAY_DEBUG_FAULTS;
    expect((await on.post({ host: 'codex' })).status).toBe(200);
  });
});

describe('POST debug/simulate-quota', () => {
  it('is for the operator token only', () => {
    expect(rig({ enabled: true }).classes).toEqual([['operator']]);
  });

  it('hands the switch exactly what was sent and answers what it answered', async () => {
    const r = rig({ enabled: true });
    const res = await r.post({ task_id: 'task_1', retry_after_s: 3600 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(ANSWER);
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]?.input).toEqual({ task_id: 'task_1', retry_after_s: 3600 });
    // The switch works on this daemon's own state, project and log.
    expect(r.asked[0]?.ctx.state).toBe(r.deps.state);
    expect(r.asked[0]?.ctx.project).toBe(r.deps.project);
    expect(r.asked[0]?.ctx.logger).toBe(quiet);

    await r.post({ host: 'codex' });
    expect(r.asked[1]?.input).toEqual({ host: 'codex' });
    await r.post({ task_id: 'task_2', host: 'antigravity', retry_after_s: 604_800 });
    expect(r.asked[2]?.input).toEqual({ task_id: 'task_2', host: 'antigravity', retry_after_s: 604_800 });
  });

  it('waits for a switch that answers later, and passes on "nothing was changed" as an answer', async () => {
    const nothing = { ...ANSWER, applied: false, run_id: null, text: 'task_1 has no attempt at work.' };
    const r = rig({ enabled: true, answer: async () => nothing });
    const res = await r.post({ task_id: 'task_1' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(nothing);
  });

  it('refuses a body that names neither a task nor a host, an unknown field, and a wait out of range', async () => {
    const r = rig({ enabled: true });
    const bad: [string, unknown][] = [
      ['nothing', {}],
      ['only a wait', { retry_after_s: 60 }],
      ['an unknown field', { host: 'codex', model: 'gpt-5' }],
      ['an empty task', { task_id: '' }],
      ['an empty host', { host: '' }],
      ['a task that is not text', { task_id: 7 }],
      ['a host that is not text', { host: ['codex'] }],
      ['a wait of zero', { host: 'codex', retry_after_s: 0 }],
      ['a negative wait', { host: 'codex', retry_after_s: -5 }],
      ['a wait past seven days', { host: 'codex', retry_after_s: 604_801 }],
      ['a wait in parts of a second', { host: 'codex', retry_after_s: 1.5 }],
      ['a wait as text', { host: 'codex', retry_after_s: '60' }],
    ];
    for (const [what, body] of bad) {
      const res = await r.post(body);
      expect(res.status, what).toBe(400);
    }
    // Nothing reached the switch.
    expect(r.asked).toEqual([]);
    // The two ends of the range are taken.
    expect(SimulateQuotaBody.safeParse({ host: 'codex', retry_after_s: 1 }).success).toBe(true);
    expect(SimulateQuotaBody.safeParse({ host: 'codex', retry_after_s: 604_800 }).success).toBe(true);
  });

  it('says which rule a refused body broke', async () => {
    const r = rig({ enabled: true });
    const res = await r.post({});
    expect(await res.json()).toEqual({ issues: [{ path: '', message: 'give task_id, host, or both' }] });
  });
});
