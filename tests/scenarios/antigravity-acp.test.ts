import { createRequire } from 'node:module';
import path from 'node:path';
import { AntigravityAcpPilot } from '@friday/adapter-antigravity';
import { GitRoot } from '@friday/git';
import type { RunView, TaskView, VerificationView } from '@friday/protocol';
import { useTestWorkspace } from '@friday/test-support';
import { expect, it } from 'vitest';
import { startTestDaemon } from '../helpers/daemon.js';

const ws = useTestWorkspace();
const require = createRequire(import.meta.url);

// Only Antigravity is replaced. The fixture talks ACP and uses the MCP server advertised by Friday.
const HOST = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const readline = require('node:readline');
const { Client } = require(process.argv[1]);
const { StdioClientTransport } = require(process.argv[2]);
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const sessionId = 'test-antigravity-acp-session';
let mode = 'default';
let mcp;
let promptId;
const input = readline.createInterface({ input: process.stdin });
input.on('line', async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  try {
    switch (method) {
      case 'initialize':
        assert.equal(params.protocolVersion, 1);
        assert.equal(params.clientCapabilities.terminal, false);
        send({ id, result: { protocolVersion: 1 } });
        break;
      case 'session/new': {
        assert.equal(fs.realpathSync(params.cwd), fs.realpathSync(process.cwd()));
        assert.notEqual(fs.realpathSync(params.cwd), fs.realpathSync(process.argv[3]));
        assert.equal(params.mcpServers.length, 1);
        const { name, command, args, env } = params.mcpServers[0];
        assert.equal(name, 'friday');
        mcp = new Client({ name: 'test-acp-runtime', version: '1.0.0' });
        await mcp.connect(new StdioClientTransport({
          command, args, env: Object.fromEntries(env.map(({ name, value }) => [name, value])),
        }));
        const { tools } = await mcp.listTools();
        assert.deepEqual(tools.map((tool) => tool.name), ['friday_request_context']);
        send({ id, result: { sessionId, modes: { availableModes: [{ id: 'plan' }] } } });
        break;
      }
      case 'session/set_mode':
        mode = params.modeId;
        send({ id, result: {} });
        break;
      case 'session/prompt': {
        assert.equal(mode, 'plan');
        assert.equal(params.sessionId, sessionId);
        assert.match(params.prompt[0].text, /Inspect the README/);
        promptId = id;
        send({ id: 900, method: 'session/request_permission', params: {
          sessionId, toolCall: { name: 'mcp_friday_friday_request_context', kind: 'other' },
          options: [{ kind: 'allow_once', optionId: 'ok' }, { kind: 'reject_once', optionId: 'deny' }],
        } });
        break;
      }
      default:
        if (id === 900) {
          assert.deepEqual(result, { outcome: { outcome: 'selected', optionId: 'ok' } });
          const context = await mcp.callTool({ name: 'friday_request_context', arguments: { kind: 'task' } });
          assert.equal(context.isError, undefined);
          assert.match(context.content[0].text, /Inspect the README/);
          send({ id: 901, method: 'session/request_permission', params: {
            sessionId, toolCall: { name: 'write_to_file', rawInput: { Path: 'README.md' }, kind: 'edit' },
            options: [{ kind: 'allow_once', optionId: 'ok' }, { kind: 'reject_once', optionId: 'deny' }],
          } });
          return;
        }
        if (id !== 901) return;
        assert.deepEqual(result, { outcome: { outcome: 'selected', optionId: 'deny' } });
        const answer = fs.readFileSync('README.md', 'utf8').trim();
        send({ method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } },
        } });
        send({ id: promptId, result: { stopReason: 'end_turn' } });
    }
  } catch (error) {
    send({ id: promptId ?? id, error: { code: -32603, message: error.message } });
  }
});
`;

it('delivers a read-only ACP assignment in its own worktree and records a verifiable answer', async () => {
  const td = await startTestDaemon(ws(), {
    git: true,
    extraConfig: '\nsecurity:\n  enforcement_required: L0\n',
    brain: { autoStart: false },
  });
  const { operator } = td;
  const route = (suffix: string) => operator.projectPath(suffix);
  const { policy } = await operator.get<{ policy: { loosening_hash: string } }>(route('/policy'));
  await operator.post(route('/policy/trust'), { loosening_hash: policy.loosening_hash });
  const create = (summary: string) =>
    operator.post<TaskView>(route('/tasks'), {
      summary,
      kind: 'review',
      ready: true,
      scope: { read: ['README.md'], write: [] },
      acceptance_criteria: ['Report the heading in README.md.'],
    });
  const task = await create('Inspect the README');
  const other = await create('A different read-only task');
  const pilot = new AntigravityAcpPilot({
    bootstrap: td.bootstrap,
    projectId: td.project.project_id,
    projectRoot: ws().projectDir,
    taskId: task.task_id,
    agentKey: 'pilot-test',
    role: task.role ?? 'developer',
    host: {
      command: process.execPath,
      args: [
        '-e',
        HOST,
        require.resolve('@modelcontextprotocol/sdk/client/index.js'),
        require.resolve('@modelcontextprotocol/sdk/client/stdio.js'),
        ws().projectDir,
      ],
    },
    env: process.env,
    stateDir: path.join(ws().stateDir, 'acp-pilot'),
    log: () => undefined,
  });
  try {
    await pilot.start();
    const assign = (id: string) => operator.post(route(`/tasks/${id}/assign`), { agent_key: 'pilot-test' });
    await expect(assign(other.task_id)).rejects.toThrow(/operator-selected read-only task/);
    expect(await assign(task.task_id)).toMatchObject({ mode: 'assigned' });
    const inspect = () => operator.get<{ task: TaskView; runs: RunView[] }>(route(`/tasks/${task.task_id}`));
    await expect.poll(async () => (await inspect()).task.status, { timeout: 30_000 }).toBe('READY_FOR_VERIFICATION');
    const { runs } = await inspect();
    expect(runs).toHaveLength(1);
    const [run] = runs;
    expect(run).toMatchObject({
      session_ref: 'test-antigravity-acp-session',
      claim: { summary: '# test project', changed_paths: [] },
    });
    expect(run?.execution_root).toBeTruthy();
    if (!run?.execution_root) throw new Error('Friday did not record a worktree');
    const git = await GitRoot.open(run.execution_root);
    expect((await git.identity()).dirty).toBe(false);
    const check = await operator.post<{ verification: VerificationView }>(route(`/tasks/${task.task_id}/verify`), {});
    expect(check.verification.status).toBe('PASSED');
  } finally {
    await pilot.close();
  }
});
