import { describe, expect, it } from 'vitest';
import { codexCheckExtension } from './codex-check-ext.js';

type Handler = (c: unknown) => Promise<unknown>;

const ROOT = 'C:/work/shop';
const P = '/api/v1/projects/proj_1/agent-setup/codex';
const REPORT = {
  achieved: 'L2',
  checks: [
    { id: 'codex', status: 'ok', message: 'codex.exe (0.173.0)' },
    { id: 'codex.server', status: 'ok', message: 'the app server answers' },
  ],
};

/** The extension on a stand-in for the daemon's app: its routes, and every CLI run it asked for. */
function mount(answer: (args: string[]) => string | Error, signIn: () => string | undefined = () => 'subscription') {
  const routes = new Map<string, Handler>();
  const runs: string[][] = [];
  const app = {
    get: (path: string, h: Handler) => routes.set(`GET ${path}`, h),
    post: (path: string, h: Handler) => routes.set(`POST ${path}`, h),
  };
  const run = async (args: string[]) => {
    runs.push(args);
    const a = answer(args);
    if (a instanceof Error) throw a;
    return a;
  };
  codexCheckExtension({ run, signIn })(app as never, { project: { project_id: 'proj_1', root: ROOT } } as never);
  const call = (route: string, token = 'operator') => {
    const handler = routes.get(route);
    if (!handler) throw new Error(`no route ${route}`);
    return handler({ get: () => ({ token_class: token }), req: {}, json: (v: unknown) => v });
  };
  return { routes, runs, call };
}

describe('checking Codex from the interface (2026-12-03)', () => {
  it('only checks: one route, which runs the same doctor a terminal runs, and says how Codex is signed in', async () => {
    const { routes, runs, call } = mount(() => JSON.stringify(REPORT));
    expect([...routes.keys()]).toEqual([`GET ${P}`]);
    expect(await call(`GET ${P}`)).toEqual({ doctor: REPORT, sign_in: 'subscription' });
    expect(runs).toEqual([['--project', ROOT, '--json', 'harness', 'doctor', 'codex']]);
  });

  it('says what went wrong when the check gives no answer, and needs the operator token', async () => {
    const { call } = mount(
      () => new Error('codex.exe did not answer'),
      () => undefined,
    );
    expect(await call(`GET ${P}`)).toEqual({ doctor: { error: 'codex.exe did not answer' }, sign_in: null });
    await expect(call(`GET ${P}`, 'bootstrap')).rejects.toThrow(/operator token/);
  });
});
