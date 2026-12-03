import { realpathSync } from 'node:fs';
import path from 'node:path';
import {
  SPAWN_MIN as AGY_SPAWN_MIN,
  AntigravityAcpPilot,
  agyModels,
  agyVersion,
  compareVersions as agyVersionCompare,
  antigravityRunCli,
  findAntigravity,
} from '@friday/adapter-antigravity';
import {
  bundledHookPath,
  ClaudeSpawnAdapter,
  claudeEnvironment,
  claudeVersionOf,
  compareVersions,
  detectClaudeCode,
  SPAWN_MIN,
} from '@friday/adapter-claude';
import { CodexAdapter, type CodexSandbox, codexDoctor, findCodex, hostEnvironment } from '@friday/adapter-codex';
import { cursorRunCli, findCursorAgent } from '@friday/adapter-cursor';
import {
  findGemini,
  MIN_VERSION as GEMINI_MIN,
  geminiRunCommand,
  compareVersions as geminiVersionCompare,
} from '@friday/adapter-gemini';
import { opencodeRunCli, opencodeWorkerCli } from '@friday/adapter-opencode';
import { GitRoot } from '@friday/git';
import type { TaskView } from '@friday/protocol';
import { DaemonClient, type ProjectRef, privateDirFor } from '@friday/sdk';
import { type Command, Option } from 'commander';
import { AgentProfiles } from './agent-profiles.js';
import { type GlobalOptions, out, project, UsageError } from './context.js';
import { renderDoctor } from './doctor.js';
import { claudeSignIn, codexSignIn } from './sign-in.js';

const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'] as const;

interface SpawnRunOptions {
  agent?: string;
  role: string;
  sandbox: CodexSandbox;
  effort?: string;
  serviceTier?: string;
  windowsSandbox?: 'elevated' | 'unelevated';
  maxBudgetUsd?: string;
  /** claude-code: the remembered agent's own limit is read at each attempt (the agent launcher). */
  rememberedLimit?: boolean;
  /** claude-code, codex: what the agent's work costs (plan M13.3). */
  costClass?: 'free' | 'cheap' | 'standard';
  /** claude-code, codex: the only models routing may run for it, comma-separated (plan M13.3). */
  models?: string;
  /** Stop when standard input closes: the agent launcher ties the adapter's life to the daemon's. */
  parentStdin?: boolean;
  /** The host binary to run, resolved by the launcher outside the project (review SEC-12). */
  hostBin?: string;
  /** gemini: folders outside the worktree its sessions may also read. */
  includeDirectories?: string[];
  /** opencode: the model server on this machine its sessions use, and the model (plan M14.4). */
  modelUrl?: string;
  /** opencode: the model its server has; antigravity: a model `agy models` lists. */
  model?: string;
  /** antigravity: minutes of work one attempt may take. */
  timeLimit?: string;
}

/** The cost class and models an agent declares (plan M13.3), as the adapters take them. */
function routingOptions(o: SpawnRunOptions): { costClass?: 'free' | 'cheap' | 'standard'; models?: string[] } {
  const models = (o.models ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  return { ...(o.costClass ? { costClass: o.costClass } : {}), ...(models.length ? { models } : {}) };
}

/** The hosts `harness run` starts (ADR-0032 §1). */
export const SPAWN_HOSTS = ['codex', 'claude-code', 'cursor', 'gemini', 'antigravity', 'opencode'] as const;

/**
 * Runs until a signal, or, with `--parent-stdin`, until standard input closes (plan M9 §5.12);
 * then the adapter closes its hosts and disconnects.
 */
function untilStopped(close: () => Promise<void>, parentStdin: boolean | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void close().finally(resolve);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (process.platform === 'win32') process.once('SIGBREAK', stop);
    if (parentStdin) {
      process.stdin.on('end', stop);
      process.stdin.on('close', stop);
      process.stdin.resume();
    }
  });
}

/**
 * An adapter's own folder in the project's private state folder: how an attempt ended waits there
 * until Friday records it, across restarts of the adapter (ADR-0032 §1, review M8-R05).
 */
function adapterState(ref: ProjectRef, vendor: string, agentKey: string): string {
  return path.join(privateDirFor(ref), 'adapters', `${vendor}-${agentKey.replace(/[^A-Za-z0-9_.-]/g, '_')}`);
}

/** A spending cap given on the command line, in dollars. */
function budgetOf(text: string): number {
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--max-budget-usd takes a positive amount, not ${text}`);
  return n;
}

/**
 * `friday harness run codex|claude-code|cursor|gemini|antigravity` (ADR-0032 §1): the host works for Friday in the
 * foreground, taking the tasks Friday gives its agent, until it is stopped; its sessions and their
 * work end with it.
 */
export function registerSpawnRun(harness: Command, g: () => GlobalOptions): void {
  harness
    .command('antigravity-acp')
    .description('assign one read-only task to the experimental Antigravity ACP worker')
    .requiredOption('--task <id>', 'ready read-only task to assign')
    .option('--host-bin <path>', 'absolute path to the official agy executable')
    .action(async (opts: { task: string; hostBin?: string }) => {
      const ref = project(g());
      if (ref.config.security.enforcement_required !== 'L0' || ref.config.worktrees.mode !== 'per_task') {
        throw new UsageError(
          'the ACP pilot requires a read-only task in a disposable project configured for L0 and per-task worktrees',
        );
      }
      const operator = DaemonClient.forProject(ref, 'operator');
      const sub = operator.projectPath(`/tasks/${encodeURIComponent(opts.task)}`);
      const { task, open_dependencies } = await operator.get<{ task: TaskView; open_dependencies: string[] }>(sub);
      if (task.status !== 'READY' || !task.scope || task.scope.write.length > 0 || open_dependencies.length) {
        throw new UsageError(
          'the ACP pilot needs a ready task with an explicit empty write scope and no open dependencies',
        );
      }
      const selected = opts.hostBin ?? findAntigravity(process.env, () => null).cli?.binary;
      if (!selected || !path.isAbsolute(selected))
        throw new UsageError('install the official Antigravity CLI or supply its absolute path via --host-bin');
      const command = realpathSync(selected);
      const inCheckout = await GitRoot.open(path.dirname(command)).then(
        () => true,
        () => false,
      );
      if (inCheckout || (process.platform === 'win32' && path.extname(command).toLowerCase() !== '.exe')) {
        throw new UsageError('the official Antigravity executable must be outside Git checkouts');
      }
      const version = agyVersion(command);
      if (!version) throw new UsageError('the Antigravity executable did not report a version');
      const agentKey = `antigravity-acp-${task.task_id.slice(-8)}`;
      if (task.reserved_for_agent_key && task.reserved_for_agent_key !== agentKey) {
        throw new UsageError(
          `the task is reserved for ${task.reserved_for_agent_key}; unreserve it before starting the pilot`,
        );
      }
      const env = Object.fromEntries(
        Object.entries(hostEnvironment()).filter(
          ([key]) => !/^(?:CODEX_|OPENAI_API_KEY$|ANTIGRAVITY_|AGY_|NODE_OPTIONS$)/i.test(key),
        ),
      );
      const worker = new AntigravityAcpPilot({
        bootstrap: DaemonClient.forProject(ref, 'bootstrap', { clientName: 'friday-antigravity-acp-pilot' }),
        projectId: ref.project_id,
        projectRoot: ref.root,
        taskId: task.task_id,
        agentKey,
        role: task.role ?? 'developer',
        host: { command, version },
        env,
        stateDir: adapterState(ref, 'antigravity-acp', agentKey),
        log: (message) => process.stderr.write(`${message}\n`),
      });
      try {
        const registration = await worker.start();
        if (registration.shadow) throw new UsageError('another worker already holds this pilot’s agent name');
        const assigned = await operator.post<{ mode: 'assigned' | 'reserved' }>(`${sub}/assign`, {
          agent_key: agentKey,
        });
        if (assigned.mode !== 'assigned')
          throw new UsageError('Friday could not start the pilot under the current project policy');
        process.stdout.write(
          `Friday assigned ${task.task_id} to Antigravity ACP ${version} as ${agentKey}. Ctrl+C stops the worker.\n`,
        );
        await untilStopped(() => worker.close(), false);
      } finally {
        await worker.close();
      }
    });

  harness
    .command('run <host>')
    .description(
      `work for Friday as a spawn-mode harness, in the foreground (${SPAWN_HOSTS.join(', ')}; opencode: the no-model preflight, or with --model-url and --model a worker on a model on this machine, experimental)`,
    )
    .option(
      '--agent <key>',
      'the agent this host works as (default: FRIDAY_AGENT, else codex-1, claude-1, cursor-1, gemini-1, antigravity-run-1 or opencode-1)',
    )
    .option('--role <role>', 'its role, which delegation matches tasks against', 'developer')
    .addOption(
      new Option('--sandbox <mode>', 'codex: the sandbox Codex runs its commands in')
        .choices([...SANDBOXES])
        .default('workspace-write'),
    )
    .option('--effort <level>', 'reasoning effort for its turns (the host default otherwise)')
    .option(
      '--service-tier <tier>',
      'codex: service tier of its threads: default (standard speed) or priority (your Codex setting otherwise)',
    )
    .addOption(
      new Option(
        '--windows-sandbox <mode>',
        "codex: the Windows sandbox its commands run in: elevated needs an administrator's setup, unelevated does not (your Codex setting otherwise)",
      ).choices(['elevated', 'unelevated']),
    )
    .option('--max-budget-usd <amount>', "claude-code: a spending cap for each run attempt's session")
    .option(
      '--remembered-limit',
      "claude-code: read this agent's spending cap from what Friday remembers of it at each attempt (used by the agent launcher)",
    )
    .addOption(
      new Option(
        '--cost-class <class>',
        "claude-code, codex: what this agent's work costs (else its model's class)",
      ).choices(['free', 'cheap', 'standard']),
    )
    .option('--models <ids>', 'claude-code, codex: the only models routing may run for this agent, comma-separated')
    .option('--parent-stdin', 'stop when standard input closes (used by the agent launcher)')
    .option('--host-bin <path>', 'the host binary to run, instead of finding it')
    .option('--include-directories <dirs...>', 'gemini: folders outside the worktree its sessions may also read')
    .option(
      '--model-url <url>',
      'opencode: the model server on this machine its sessions use, a loopback http address such as http://127.0.0.1:11434/v1',
    )
    .option(
      '--model <name>',
      'opencode: the model that server has, such as qwen2.5:7b; antigravity: a model "agy models" lists (else its own choice)',
    )
    .option('--time-limit <minutes>', 'antigravity, codex: minutes of work one attempt may take (default 45)')
    .action(async (host: string, o: SpawnRunOptions) => {
      if (host !== 'gemini' && o.includeDirectories?.length)
        throw new UsageError('--include-directories is for gemini');
      if (o.modelUrl && host !== 'opencode') throw new UsageError('--model-url is for opencode');
      if (o.model && host !== 'opencode' && host !== 'antigravity')
        throw new UsageError('--model is for opencode and antigravity');
      if (o.timeLimit !== undefined && host !== 'antigravity' && host !== 'codex')
        throw new UsageError('--time-limit is for antigravity and codex');
      const timeLimit = o.timeLimit === undefined ? undefined : Number(o.timeLimit);
      if (timeLimit !== undefined && (!Number.isInteger(timeLimit) || timeLimit < 1 || timeLimit > 600))
        throw new UsageError(`--time-limit takes whole minutes from 1 to 600, not ${o.timeLimit}`);
      if (host === 'opencode' && Boolean(o.modelUrl) !== Boolean(o.model))
        throw new UsageError('opencode takes --model-url and --model together');
      if ((o.costClass || o.models) && host !== 'claude-code' && host !== 'codex')
        throw new UsageError('--cost-class and --models are for claude-code and codex');
      if (host === 'claude-code') return runClaudeSpawn(g, o);
      if (host === 'opencode' && o.modelUrl && o.model) {
        const { worker, message } = await opencodeWorkerCli(project(g()), {
          ...(o.agent ? { agent: o.agent } : {}),
          role: o.role,
          ...(o.hostBin ? { hostBin: o.hostBin } : {}),
          modelUrl: o.modelUrl,
          model: o.model,
        });
        process.stdout.write(`${message}\n`);
        return untilStopped(() => worker.close(), o.parentStdin);
      }
      if (host === 'opencode') return opencodeRunCli(project(g()), o, { out: (v, text) => out(g(), v, text) });
      if (host === 'cursor') return cursorRunCli(project(g()), o);
      if (host === 'antigravity') {
        for (const [given, name] of [
          [o.serviceTier, '--service-tier'],
          [o.windowsSandbox, '--windows-sandbox'],
          [o.maxBudgetUsd, '--max-budget-usd'],
        ] as const) {
          if (given !== undefined) throw new UsageError(`${name} is not a setting Antigravity takes`);
        }
        const minutes = o.timeLimit === undefined ? undefined : Number(o.timeLimit);
        if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > 600))
          throw new UsageError(`--time-limit takes whole minutes from 1 to 600, not ${o.timeLimit}`);
        return antigravityRunCli(
          project(g()),
          {
            ...(o.agent ? { agent: o.agent } : {}),
            role: o.role,
            ...(o.hostBin ? { hostBin: o.hostBin } : {}),
            ...(o.parentStdin ? { parentStdin: true } : {}),
            ...(o.model ? { model: o.model } : {}),
            ...(o.effort ? { effort: o.effort } : {}),
            ...(minutes !== undefined ? { timeLimit: minutes } : {}),
          },
          { out: (v, text) => out(g(), v, text) },
        );
      }
      if (host === 'gemini') {
        for (const [given, name] of [
          [o.effort, '--effort'],
          [o.serviceTier, '--service-tier'],
          [o.windowsSandbox, '--windows-sandbox'],
          [o.maxBudgetUsd, '--max-budget-usd'],
        ] as const) {
          if (given !== undefined) throw new UsageError(`${name} is not a setting Gemini CLI takes`);
        }
        return geminiRunCommand(g(), o, { UsageError, renderDoctor });
      }
      if (host !== 'codex') throw new UsageError(`spawn mode is built for ${SPAWN_HOSTS.join(', ')}; ${host} is not`);
      const ref = project(g());
      const found = findCodex();
      const install = o.hostBin ? { ...found, binary: o.hostBin } : found;
      if (!install.binary) throw new UsageError(install.problem ?? 'Codex was not found');
      const agentKey = o.agent ?? process.env.FRIDAY_AGENT ?? 'codex-1';
      const adapter = new CodexAdapter({
        bootstrap: DaemonClient.forProject(ref, 'bootstrap', { clientName: 'friday-codex' }),
        projectId: ref.project_id,
        agentKey,
        role: o.role,
        stateDir: adapterState(ref, 'codex', agentKey),
        host: {
          command: install.binary,
          args: ['app-server'],
          ...(install.version ? { version: install.version } : {}),
        },
        hostEnv: hostEnvironment(),
        sandbox: o.sandbox,
        ...(o.effort ? { effort: o.effort } : {}),
        ...(o.serviceTier ? { serviceTier: o.serviceTier } : {}),
        ...(o.windowsSandbox ? { windowsSandbox: o.windowsSandbox } : {}),
        ...routingOptions(o),
        ...(timeLimit !== undefined ? { timeLimitMinutes: timeLimit } : {}),
        log: (m) => process.stderr.write(`${m}\n`),
      });
      const reg = await adapter.start();
      process.stdout.write(
        `Codex ${install.version ?? ''} works for Friday as ${reg.agent_key} (${reg.harness_id}), sandbox ${o.sandbox}. Ctrl+C stops it and its work.\n`,
      );
      await untilStopped(() => adapter.close(), o.parentStdin);
    });

  harness
    .command('hosts')
    .description('the coding hosts Friday can start on this machine (used by the agent launcher)')
    .action(() => {
      const claude = detectClaudeCode();
      const codex = findCodex();
      const cursor = findCursorAgent();
      const gemini = findGemini();
      const agy = findAntigravity().cli;
      const agyReady = Boolean(agy?.version && agyVersionCompare(agy.version, AGY_SPAWN_MIN) >= 0);
      // Its models, which also say it is signed in: `agy models` makes no model call and uses no quota.
      const agyList = agy && agyReady ? agyModels(agy.binary) : null;
      const hosts = [
        {
          host: 'claude-code',
          found: Boolean(claude),
          version: claude?.version ?? null,
          supported: Boolean(claude?.version && compareVersions(claude.version, SPAWN_MIN) >= 0),
          path: claude?.binary ?? null,
          reason: !claude
            ? 'Claude Code was not found on this computer: install it, then check again'
            : claude.version && compareVersions(claude.version, SPAWN_MIN) < 0
              ? `Friday needs Claude Code ${SPAWN_MIN} or newer to start agents; this is ${claude.version}`
              : null,
          ...(claude ? { sign_in: claudeSignIn() } : {}),
        },
        {
          host: 'codex',
          found: Boolean(codex.binary),
          version: codex.version ?? null,
          supported: Boolean(codex.binary),
          path: codex.binary ?? null,
          reason: codex.binary ? null : (codex.problem ?? 'Codex was not found'),
          ...(codex.binary ? { sign_in: codexSignIn() } : {}),
        },
        // Found from their install folders; neither is started to be found (plan M8b).
        {
          host: 'cursor',
          found: Boolean(cursor.binary),
          version: cursor.version ?? null,
          supported: Boolean(cursor.binary),
          path: cursor.binary ?? null,
          reason: cursor.binary ? null : (cursor.problem ?? 'the Cursor CLI was not found'),
        },
        {
          host: 'gemini',
          found: Boolean(gemini.command),
          version: gemini.version ?? null,
          supported: Boolean(
            gemini.command && (!gemini.version || geminiVersionCompare(gemini.version, GEMINI_MIN) >= 0),
          ),
          // What `--host-bin` hands back to GEMINI_CLI_BIN: the package folder, else its entry script or executable.
          path: gemini.packageDir ?? gemini.args[0] ?? gemini.command ?? null,
          reason: !gemini.command
            ? (gemini.problem ?? 'Gemini CLI was not found')
            : gemini.version && geminiVersionCompare(gemini.version, GEMINI_MIN) < 0
              ? `spawn mode needs Gemini CLI ${GEMINI_MIN} or newer; this is ${gemini.version}`
              : null,
        },
        // Found from its install folders by its executable; `agy --version` only, no sign-in, no model call.
        {
          host: 'antigravity',
          found: Boolean(agy),
          version: agy?.version ?? null,
          supported: agyReady,
          path: agy?.binary ?? null,
          ...(agy && agyReady ? { sign_in: agyList?.length ? 'signed_in' : 'unknown' } : {}),
          ...(agyList?.length ? { models: agyList } : {}),
          reason: !agy
            ? 'the Antigravity CLI (agy) was not found on this computer: install it and sign in once by running agy, then check again'
            : !agy.version || agyVersionCompare(agy.version, AGY_SPAWN_MIN) < 0
              ? `Friday starts Antigravity CLI ${AGY_SPAWN_MIN} or newer; this is ${agy.version ?? 'a version Friday could not read'} (agy update)`
              : null,
        },
      ];
      out(g(), { hosts }, () =>
        hosts
          .map((h) => `${h.host.padEnd(12)} ${h.found ? (h.version ?? '?') : '-'}  ${h.reason ?? h.path ?? ''}`)
          .join('\n'),
      );
    });
}

/**
 * `friday harness run claude-code` (ADR-0032 §11): the installed Claude Code, started headless for
 * each run attempt in the task's worktree, restricted to the tools Friday's hooks judge.
 */
async function runClaudeSpawn(g: () => GlobalOptions, o: SpawnRunOptions): Promise<void> {
  const ref = project(g());
  // The version is the given binary's own: before, it was read from whichever Claude Code detection
  // found, which need not be the one the launcher resolved and passed here.
  const install = o.hostBin
    ? { binary: o.hostBin, version: claudeVersionOf(o.hostBin), source: 'PATH' as const }
    : detectClaudeCode();
  if (!install) {
    throw new UsageError(
      'Claude Code was not found (PATH, CLAUDE_CODE_BIN, its installers’ folders, the VS Code extension)',
    );
  }
  if (install.version && compareVersions(install.version, SPAWN_MIN) < 0) {
    throw new UsageError(
      `spawn mode needs Claude Code ${SPAWN_MIN} or newer (its restricted headless mode); this is ${install.version}`,
    );
  }
  const agentKey = o.agent ?? process.env.FRIDAY_AGENT ?? 'claude-1';
  const atStart = o.maxBudgetUsd ? budgetOf(o.maxBudgetUsd) : undefined;
  // Started by the launcher: a limit a person set on the remembered agent since (a number, or
  // none) is the one of the next attempt; a limit nobody set stays what this start was given.
  const cap = o.rememberedLimit
    ? (): number | undefined => {
        const own = new AgentProfiles(privateDirFor(ref)).get(agentKey)?.options.max_budget_usd;
        return own === undefined ? atStart : (own ?? undefined);
      }
    : atStart;
  const adapter = new ClaudeSpawnAdapter({
    bootstrap: DaemonClient.forProject(ref, 'bootstrap', { clientName: 'friday-claude-spawn' }),
    projectId: ref.project_id,
    agentKey,
    role: o.role,
    stateDir: adapterState(ref, 'claude-code', agentKey),
    host: { command: install.binary, ...(install.version ? { version: install.version } : {}) },
    hostEnv: claudeEnvironment(),
    hook: { command: process.execPath, args: [bundledHookPath()] },
    ...(o.effort ? { effort: o.effort } : {}),
    ...(cap === undefined ? {} : { maxBudgetUsd: cap }),
    ...routingOptions(o),
    log: (m) => process.stderr.write(`${m}\n`),
  });
  const reg = await adapter.start();
  process.stdout.write(
    `Claude Code ${install.version ?? ''} works for Friday as ${reg.agent_key} (${reg.harness_id}), restricted to the tools Friday's hooks judge. Ctrl+C stops it and its work.\n`,
  );
  await untilStopped(() => adapter.close(), o.parentStdin);
}

/** `friday harness doctor codex`: what Friday would run, and the level it gives (no model call). */
export async function doctorCodex(
  g: () => GlobalOptions,
  sandbox: CodexSandbox,
  windowsSandbox?: 'elevated' | 'unelevated',
): Promise<Awaited<ReturnType<typeof codexDoctor>>> {
  const report = await codexDoctor({ sandbox, ...(windowsSandbox ? { windowsSandbox } : {}) });
  out(g(), report, () => `${renderDoctor(report.checks)}\n\nEnforcement: ${report.achieved}`);
  if (report.checks.some((c) => c.status === 'fail')) process.exitCode = 1;
  return report;
}
