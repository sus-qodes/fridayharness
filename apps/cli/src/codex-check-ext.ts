import type { DaemonContext, DaemonOptions } from '@friday/daemon';
import { type CodexCheckResult, type CodexConnectPlan, FridayError } from '@friday/protocol';
import { AGENT_KEY } from './agent-profiles.js';
import { runSetupCli, type SetupOptions } from './claude-setup-ext.js';
import { codexSignIn } from './sign-in.js';

/**
 * Checking Codex from the interface (2026-12-03): the same `friday harness doctor codex` a terminal
 * runs, in a child process (where Codex was found, its version, whether its app server answers,
 * the Windows sandbox, the approval policy), with how it is signed in. Claude Code and Antigravity
 * had this on screen; Codex's check was terminal-only. A Codex Friday starts needs nothing written
 * into the project; a Codex its person opens is connected by the routes below.
 */

type App = Parameters<NonNullable<DaemonOptions['extensions']>[number]>[0];
interface Ctx {
  get(k: 'auth'): { token_class: string } | undefined;
  req: { json(): Promise<unknown>; query(k: string): string | undefined };
}

/** A Codex its person opens works under its own name, never `codex-1`, which a Codex Friday starts uses. */
const CONNECT_KEY = 'codex-ide-1';

export function codexCheckExtension(opts: SetupOptions & { signIn?: () => string | undefined } = {}) {
  return (app: App, ctx: DaemonContext) => {
    const P = `/api/v1/projects/${ctx.project.project_id}`;
    const run = opts.run ?? runSetupCli;
    app.get(`${P}/agent-setup/codex`, async (c) => {
      if ((c as unknown as Ctx).get('auth')?.token_class !== 'operator') {
        throw new FridayError('token_scope_insufficient', 'checking Codex needs the operator token');
      }
      let doctor: CodexCheckResult['doctor'];
      try {
        doctor = JSON.parse(
          await run(['--project', ctx.project.root, '--json', 'harness', 'doctor', 'codex']),
        ) as CodexCheckResult['doctor'];
      } catch (e) {
        doctor = { error: (e as Error).message };
      }
      let sign_in: string | null = null;
      try {
        sign_in = (opts.signIn ?? codexSignIn)() ?? null;
      } catch {
        sign_in = null;
      }
      const result: CodexCheckResult = { doctor, sign_in };
      return c.json(result);
    });

    // Connecting a Codex its person opens (2026-12-03): `harness config codex`, previewed first.
    const requireOperator = (c: Ctx) => {
      if (c.get('auth')?.token_class !== 'operator') {
        throw new FridayError('token_scope_insufficient', 'connecting Codex needs the operator token');
      }
    };
    const keyOf = (v: unknown): string => {
      if (typeof v !== 'string' || !AGENT_KEY.test(v)) {
        throw new FridayError('invalid_request', 'agent key: lower-case letters, digits and dashes, at most 64');
      }
      return v;
    };
    const connect = async (agentKey: string, apply: boolean): Promise<CodexConnectPlan> => {
      const out = JSON.parse(
        await run([
          '--project',
          ctx.project.root,
          '--json',
          'harness',
          'config',
          'codex',
          `--agent=${agentKey}`,
          ...(apply ? [] : ['--print']),
        ]),
      ) as Partial<Omit<CodexConnectPlan, 'agent_key'>>;
      return {
        agent_key: agentKey,
        applied: Boolean(out.applied),
        changes: out.changes ?? [],
        steps: Array.isArray(out.steps) ? out.steps : [],
      };
    };
    app.get(`${P}/agent-setup/codex/connect`, async (c) => {
      requireOperator(c as unknown as Ctx);
      return c.json(await connect(keyOf(c.req.query('agent') ?? CONNECT_KEY), false));
    });
    app.post(`${P}/agent-setup/codex/connect`, async (c) => {
      requireOperator(c as unknown as Ctx);
      let body: { agent_key?: unknown };
      try {
        body = (await c.req.json()) as { agent_key?: unknown };
      } catch {
        throw new FridayError('invalid_request', 'the request body must be JSON');
      }
      return c.json(await connect(keyOf(body.agent_key ?? CONNECT_KEY), true));
    });
    return undefined;
  };
}
