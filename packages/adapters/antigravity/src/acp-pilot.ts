import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  AttemptStops,
  classifyHostFailure,
  JsonRpcLines,
  MethodNotFound,
  SpawnLink,
  type TaskHandler,
} from '@friday/adapter-generic';
import { type InteractiveProcess, type ProcessGroup, ProcessGroups, startProcess } from '@friday/execution';
import { GitRoot } from '@friday/git';
import { spawnedAgentTools, ToolEndpoints } from '@friday/mcp-server';
import { TaskStartParams } from '@friday/protocol';
import { type DaemonClient, FRIDAY_VERSION, firstTaskMessage, holdsContract, renderContextMarkdown } from '@friday/sdk';
import { ACP_MCP_BRIDGE } from './acp-stdio.js';

export interface AntigravityAcpPilotOptions {
  bootstrap: DaemonClient;
  projectId: string;
  projectRoot: string;
  taskId: string;
  agentKey: string;
  role: string;
  host: { command: string; args?: readonly string[]; version?: string | null };
  env: NodeJS.ProcessEnv;
  stateDir: string;
  log: (message: string) => void;
}

interface Attempt {
  runId: string;
  root: string;
  group: ProcessGroup;
  proc: InteractiveProcess;
  rpc: JsonRpcLines;
  baseline: Awaited<ReturnType<GitRoot['identity']>>;
  sessionId?: string;
  text: string;
  sawToolCall: boolean;
  sawThought: boolean;
  prompted: boolean;
  stopping: boolean;
  cancelled: boolean;
}

/** This pilot handles one explicit read-only task and never replays a lost native turn. */
export class AntigravityAcpPilot {
  readonly #link: SpawnLink;
  readonly #groups: ProcessGroups;
  readonly #tools = new ToolEndpoints();
  readonly #stops = new AttemptStops();
  #attempt: Attempt | undefined;
  #started = false;

  constructor(private readonly opts: AntigravityAcpPilotOptions) {
    this.#groups = new ProcessGroups(opts.env);
    this.#link = new SpawnLink({
      bootstrap: opts.bootstrap,
      stateDir: opts.stateDir,
      log: opts.log,
      descriptor: () => ({
        harness_key: `antigravity:${opts.projectId}:acp-pilot:${opts.agentKey}:${opts.taskId}`,
        vendor: 'antigravity',
        name: 'Antigravity ACP pilot',
        ...(opts.host.version ? { version: opts.host.version } : {}),
        adapter_version: FRIDAY_VERSION,
        attach_mode: 'spawn',
        project_id: opts.projectId,
        agent_key: opts.agentKey,
        role: opts.role,
        enforcement_level: 'L0',
        capabilities: {
          pilot_task_id: opts.taskId,
          task_start: true,
          task_cancel: true,
          reconnect: true,
          resume_session: false,
          model_control: 'none',
        },
        host: { pid: process.pid },
      }),
      handle: (message) => this.#handle(message),
      fence: () => this.#stop(this.#attempt, true),
    });
  }

  start() {
    return this.#link.start();
  }

  async close(): Promise<void> {
    await this.#link.close('Antigravity ACP pilot stopped');
    await this.#tools.closeAll();
    await this.#groups.close();
  }

  async #handle(message: Parameters<TaskHandler>[0]): ReturnType<TaskHandler> {
    const runId = String(message.params.run_id ?? '');
    if (message.method === 'task.cancel') {
      if (this.#attempt?.runId === runId) await this.#stop(this.#attempt, true);
      this.#link.reports.drop(runId);
      return { accepted: true };
    }
    if (message.method !== 'task.start' && message.method !== 'task.resume') return { accepted: true };
    const task = TaskStartParams.parse(message.params);
    if (task.task_id !== this.opts.taskId) return { accepted: false, reason: 'This pilot is reserved for one task.' };
    if (this.#link.reports.has(runId)) {
      return {
        accepted: true,
        afterAck: async (current) => {
          if (current) await this.#link.reports.deliver(runId);
        },
      };
    }
    const live = this.#attempt;
    if (live?.runId === runId && !live.cancelled && live.sessionId) {
      return { accepted: true, session_ref: live.sessionId };
    }
    if (this.#started || message.method === 'task.resume') {
      return { accepted: false, reason: 'The ACP pilot does not replay a lost attempt.' };
    }
    this.#started = true;
    try {
      const { attempt: a, sessionId } = await this.#prepare(task);
      return {
        accepted: true,
        session_ref: sessionId,
        afterAck: (current) => {
          if (current && !a.prompted && !a.stopping) {
            a.prompted = true;
            void this.#run(a, task);
          } else if (!current) return this.#stop(a, false);
        },
      };
    } catch (e) {
      await this.#stop(this.#attempt, false);
      return { accepted: false, reason: `Antigravity ACP could not start: ${(e as Error).message}`.slice(0, 1000) };
    }
  }

  async #prepare(task: TaskStartParams): Promise<{ attempt: Attempt; sessionId: string }> {
    const root = await realpath(task.working_directory);
    if (!task.git_ref || !path.relative(this.opts.projectRoot, root) || task.model_binding) {
      throw new Error('the pilot requires a separate task worktree and the runtime’s own model selection');
    }
    const [git, projectGit] = await Promise.all([GitRoot.open(root), GitRoot.open(this.opts.projectRoot)]);
    if (path.relative(root, git.root)) throw new Error('the task folder is not the checkout root');
    const [refs, projectRefs] = await Promise.all([git.refs(), projectGit.refs()]);
    if (
      !refs.linked ||
      !refs.branch ||
      refs.branch !== task.git_ref.replace(/^refs\/heads\//, '') ||
      path.relative(refs.commonDir, projectRefs.commonDir)
    ) {
      throw new Error('the task folder is not the assigned linked worktree');
    }
    const baseline = await git.identity();
    if (baseline.basis !== 'content') throw new Error('could not verify the baseline worktree contents');
    const tools = spawnedAgentTools({
      client: () => this.#link.client,
      agentKey: this.opts.agentKey,
      taskId: task.task_id,
      runId: task.run_id,
    }).filter((tool) => tool.name === 'friday_request_context');
    const endpoint = await this.#tools.open(task.run_id, tools);
    const group = this.#groups.create();
    const rpc = new JsonRpcLines((line) => proc.write(line), {
      onNotification: (method, raw) => {
        const notification = raw as {
          sessionId?: string;
          update?: { sessionUpdate?: string; content?: { type?: string; text?: string } };
        } | null;
        if (method !== 'session/update' || !a.sessionId || notification?.sessionId !== a.sessionId) return;
        const update = notification.update;
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          a.text = (a.text + (update.content.text ?? '')).slice(0, 16_000);
        }
        if (update?.sessionUpdate === 'tool_call') a.sawToolCall = true;
        if (update?.sessionUpdate === 'agent_thought_chunk') a.sawThought = true;
      },
      onRequest: async (method, raw) => {
        if (method !== 'session/request_permission') throw new MethodNotFound(method);
        return pilotPermission(raw, a.sessionId, a.prompted && !a.stopping);
      },
    });
    const proc = startProcess({
      command: this.opts.host.command,
      args: this.opts.host.args ?? ['acp', '--sandbox', '--include-default-customizations=false'],
      cwd: root,
      env: this.opts.env,
      group,
      onLine: (line) => rpc.feed(line),
    });
    const a: Attempt = {
      runId: task.run_id,
      root,
      group,
      proc,
      rpc,
      baseline,
      text: '',
      sawToolCall: false,
      sawThought: false,
      prompted: false,
      stopping: false,
      cancelled: false,
    };
    this.#attempt = a;
    void proc.exited.then(() => rpc.close('Antigravity process exited'));
    const hello = await rpc.request<{ protocolVersion?: number }>(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'friday-acp-pilot', version: FRIDAY_VERSION },
      },
      15_000,
    );
    if (hello?.protocolVersion !== 1) throw new Error('the runtime did not negotiate ACP v1');
    const session = await rpc.request<{ sessionId?: string; modes?: { availableModes?: { id: string }[] } }>(
      'session/new',
      {
        cwd: root,
        mcpServers: [
          {
            name: 'friday',
            command: process.execPath,
            args: ['-e', ACP_MCP_BRIDGE],
            env: [
              { name: 'FRIDAY_ACP_MCP_URL', value: endpoint.url },
              { name: 'FRIDAY_ACP_MCP_SECRET', value: endpoint.secret },
            ],
          },
        ],
      },
      15_000,
    );
    if (
      typeof session?.sessionId !== 'string' ||
      !session.sessionId ||
      session.sessionId.length > 200 ||
      !session.modes?.availableModes?.some((mode) => mode.id === 'plan')
    ) {
      throw new Error('the runtime must expose a session ID and Plan mode for this read-only pilot');
    }
    a.sessionId = session.sessionId;
    await rpc.request('session/set_mode', { sessionId: a.sessionId, modeId: 'plan' }, 10_000);
    return { attempt: a, sessionId: a.sessionId };
  }

  async #run(a: Attempt, task: TaskStartParams): Promise<void> {
    const ids = { task_id: task.task_id, run_id: a.runId };
    try {
      const packet = renderContextMarkdown(await this.#link.client.requestContext({ ...ids, kind: 'task' }), 12_000, {
        fridayTools: false,
      });
      if (a.stopping) return;
      const text = [
        'Friday assigned you one read-only task in its own Git worktree. Inspect the project without editing files, running commands, or starting other agents. Use the Friday MCP context tool if you need additional task context. Answer with your findings. Begin with BLOCKED: if you cannot perform the task.',
        packet,
        firstTaskMessage(task, holdsContract(packet)),
      ].join('\n\n');
      const result = await a.rpc.request<{ stopReason?: string }>(
        'session/prompt',
        {
          sessionId: a.sessionId,
          prompt: [{ type: 'text', text }],
        },
        180_000,
      );
      if (a.stopping) return;
      await this.#stop(a, false);
      const final = a.text.trim();
      const after = await (await GitRoot.open(a.root)).identity();
      if (a.cancelled) return;
      if (after.basis !== 'content' || after.head !== a.baseline.head || after.hash !== a.baseline.hash) {
        throw new Error('the read-only attempt could not confirm its worktree was unchanged');
      }
      if (result.stopReason !== 'end_turn')
        throw new Error(`the ACP turn ended with ${result.stopReason ?? 'no stop reason'}`);
      if (!final || /^BLOCKED:/i.test(final)) {
        if (!final)
          this.opts.log(`Antigravity ended without an answer (thought: ${a.sawThought}, tool call: ${a.sawToolCall})`);
        await this.#link.reports.report('result', {
          ...ids,
          status: 'blocked',
          summary: final.slice(0, 2000) || 'No answer',
          blocked_reason: final.slice(0, 1000) || 'Antigravity ended without an answer.',
        });
        return;
      }
      await this.#link.reports.report('result', {
        ...ids,
        status: 'completed_claim',
        summary: final.slice(0, 2000),
        answer: final,
        changed_paths: [],
        checks: [],
      });
    } catch (e) {
      if (a.cancelled) return;
      const message = (e as Error).message.slice(0, 1800);
      const failure = classifyHostFailure(message, 'turn');
      await this.#link.reports.report(
        'error',
        {
          ...ids,
          message,
          fatal: true,
          ...(failure ? { failure } : {}),
        },
        { stop: () => this.#stop(a, true) },
      );
    }
  }

  #stop(a: Attempt | undefined, cancel: boolean): Promise<void> {
    if (!a) return Promise.resolve();
    if (cancel) a.cancelled = true;
    return this.#stops.run(a.runId, async () => {
      a.stopping = true;
      if (cancel && a.prompted) a.rpc.notify('session/cancel', { sessionId: a.sessionId });
      a.rpc.close('the attempt ended');
      try {
        await this.#tools.close(a.runId);
      } finally {
        try {
          await a.proc.stop();
        } finally {
          await a.group.close();
        }
      }
    });
  }
}

/** Only the attempt's named context tool can earn an ACP allow-once decision. */
function pilotPermission(params: unknown, sessionId: string | undefined, live: boolean) {
  const request = params as {
    sessionId?: string;
    toolCall?: { name?: string; kind?: string };
    options?: { kind?: string; optionId?: string }[];
  } | null;
  if (!live || !sessionId || request?.sessionId !== sessionId) return { outcome: { outcome: 'cancelled' } };
  // Antigravity qualifies the requested MCP tool as mcp_<server>_<tool>.
  const named = request.toolCall?.kind === 'other' && request.toolCall.name === 'mcp_friday_friday_request_context';
  const option = request.options?.find((o) => o.kind === (named ? 'allow_once' : 'reject_once'));
  return option?.optionId
    ? { outcome: { outcome: 'selected', optionId: option.optionId } }
    : { outcome: { outcome: 'cancelled' } };
}
