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
  const call = (route: string, token = 'operator', req: { query?: Record<string, string>; body?: unknown } = {}) => {
    const handler = routes.get(route);
    if (!handler) throw new Error(`no route ${route}`);
    return handler({
      get: () => ({ token_class: token }),
      req: { query: (k: string) => req.query?.[k], json: async () => req.body ?? {} },
      json: (v: unknown) => v,
    });
  };
  return { routes, runs, call };
}

describe('checking Codex from the interface (2026-12-03)', () => {
  it('checks with the same doctor a terminal runs, and says how Codex is signed in', async () => {
    const { routes, runs, call } = mount(() => JSON.stringify(REPORT));
    expect([...routes.keys()]).toEqual([`GET ${P}`, `GET ${P}/connect`, `POST ${P}/connect`]);
    expect(await call(`GET ${P}`)).toEqual({ doctor: REPORT, sign_in: 'subscription' });
    expect(runs).toEqual([['--project', ROOT, '--json', 'harness', 'doctor', 'codex']]);
  });

  it('connects a Codex its person opens: previews with --print, applies on POST, under codex-ide-1 unless named', async () => {
    const plan = { applied: false, changes: [{ path: '.codex/hooks.json', action: 'create' }], steps: ['Trust it'] };
    const { runs, call } = mount((args) => JSON.stringify({ ...plan, applied: !args.includes('--print') }));
    expect(await call(`GET ${P}/connect`)).toEqual({ agent_key: 'codex-ide-1', ...plan });
    expect(await call(`POST ${P}/connect`, 'operator', { body: { agent_key: 'codex-ide-2' } })).toMatchObject({
      agent_key: 'codex-ide-2',
      applied: true,
    });
    expect(runs).toEqual([
      ['--project', ROOT, '--json', 'harness', 'config', 'codex', '--agent=codex-ide-1', '--print'],
      ['--project', ROOT, '--json', 'harness', 'config', 'codex', '--agent=codex-ide-2'],
    ]);
    // A name that is no agent key never reaches the command line, and connecting needs the operator token.
    await expect(call(`GET ${P}/connect`, 'operator', { query: { agent: '--remove' } })).rejects.toThrow(/agent key/);
    await expect(call(`POST ${P}/connect`, 'bootstrap')).rejects.toThrow(/operator token/);
    expect(runs).toHaveLength(2);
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
