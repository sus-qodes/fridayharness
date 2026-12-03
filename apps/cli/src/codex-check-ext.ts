import type { DaemonContext, DaemonOptions } from '@friday/daemon';
import { type CodexCheckResult, FridayError } from '@friday/protocol';
import { runSetupCli, type SetupOptions } from './claude-setup-ext.js';
import { codexSignIn } from './sign-in.js';

/**
 * Checking Codex from the interface (2026-12-03): the same `friday harness doctor codex` a terminal
 * runs, in a child process (where Codex was found, its version, whether its app server answers,
 * the Windows sandbox, the approval policy), with how it is signed in. Codex writes nothing into a
 * project: Friday starts it for its tasks, so there is nothing to set up, only to check. Claude
 * Code and Antigravity had this on screen; Codex's check was terminal-only.
 */

type App = Parameters<NonNullable<DaemonOptions['extensions']>[number]>[0];
interface Ctx {
  get(k: 'auth'): { token_class: string } | undefined;
}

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
    return undefined;
  };
}
