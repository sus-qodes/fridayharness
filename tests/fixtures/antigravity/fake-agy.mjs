#!/usr/bin/env node
// A scripted stand-in for Antigravity's CLI `agy`, for tests. It never signs in or calls a model.
//
// `--version` prints FAKE_AGY_VERSION (else 1.4.2); `models` prints FAKE_AGY_MODELS (else two
// models), or fails with FAKE_AGY_MODELS=fail.
//
// Headless (`--output-format stream-json --input-format stream-json`), it behaves as CLI 1.5.15
// was measured to on 2026-12-02 (a live probe in a folder Antigravity had never trusted):
// - it prints `init` (conversation id, cwd, tools, permission mode), then runs the SessionStart
//   hooks; each user line on standard input is one turn, answered with `step_update` events and
//   one `result` (usage cumulative for the process); it exits once standard input closes;
// - it loads hooks from `.agents/hooks.json` and from every plugin under `.agents/plugins/<name>/`
//   (`hooks.json`, and an MCP server named `<plugin>_<server>` from `mcp_config.json`), and runs a
//   hook as a shell command (`cmd /c` on Windows, `sh -c` elsewhere) in the folder of its
//   hooks.json, with the call on standard input and the process's whole environment;
// - a hook's `auto_approve` runs a call; `deny` refuses it with its reason and the turn goes on; a
//   hook that crashed or timed out blocks the call; a reply without a decision is a denial with no
//   reason; any denial wins over the other hooks' answers;
// - `allow` (or `ask`, `force_ask`) leaves the call to Antigravity's own permissions under
//   `--mode accept-edits`: a file write inside the folder runs; any other call cannot be asked
//   about headless, so it is refused, a notice goes to stderr and the whole turn ends at once with
//   an empty response and `denied_actions`.
//
// Environment:
//   FAKE_AGY_SCRIPT  a JSON file: { model?, turns: Step[][] (one list per turn, across processes,
//                    in order), resume?: Step[][] (turns of a continued conversation) }
//                    Step: { tool, args?, write?: {path, text}, run?: command, mcp?: {tool, args?},
//                            long?: true (an allowed run_command starts a process that grows
//                            <FAKE_AGY_WORK>/<task>.work until something stops it; the turn waits) }
//                          | { say: text } | { final: object|string } | { error: text }
//                          | { exit: code, stderr?: text } | { sleep: ms }
//   FAKE_AGY_LOG     a JSON-lines file of what it was given and what it did
//   FAKE_AGY_WORK    a folder: conv-<id>.json remembers each conversation; turn.json the next turn
//   FAKE_AGY_NO_PLUGINS  set: plugins are not loaded (their hooks and servers neither)
import { spawn, execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
const version = process.env.FAKE_AGY_VERSION || '1.4.2';
if (argv.includes('--version')) {
  process.stdout.write(`agy ${version}\n`);
  process.exit(0);
}
if (argv[0] === 'models') {
  if (process.env.FAKE_AGY_MODELS === 'fail') {
    process.stderr.write('authentication required\n');
    process.exit(1);
  }
  process.stdout.write('Fetching available models...\n');
  process.stdout.write(process.env.FAKE_AGY_MODELS || 'fake-model-high\tFake Model (High)\nfake-model-low\tFake Model (Low)\n');
  process.exit(0);
}

const logFile = process.env.FAKE_AGY_LOG;
const log = (entry) => logFile && appendFileSync(logFile, `${JSON.stringify({ t: Date.now(), ...entry })}\n`);
const flags = {};
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (!a.startsWith('-')) continue;
  if (a === '--disable-slash-commands' || a === '--dangerously-skip-permissions' || a === '--sandbox') flags[a] = true;
  else flags[a] = argv[++i];
}
log({ args: argv, cwd: process.cwd(), spawn_run: process.env.FRIDAY_SPAWN_RUN ?? null, agent: process.env.FRIDAY_AGENT ?? null });
if (flags['--output-format'] !== 'stream-json' || flags['--input-format'] !== 'stream-json') {
  process.stderr.write('fake-agy: only stream-json in and out is scripted\n');
  process.exit(2);
}
const script = JSON.parse(readFileSync(process.env.FAKE_AGY_SCRIPT, 'utf8'));
const work = process.env.FAKE_AGY_WORK;
mkdirSync(work, { recursive: true });
const cwd = process.cwd();
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the conversation ----------------------------------------------------------------------------
const continuing = flags['--conversation'] ?? null;
let conversation = continuing ?? randomUUID();
const convFile = (id) => path.join(work, `conv-${id}.json`);
const continuable = continuing ? existsSync(convFile(continuing)) : false;
const model = flags['--model'] ?? null;

// ---- hooks and MCP servers from the workspace and its plugins -------------------------------------
const groups = []; // { dir, group }
const servers = {}; // name -> { url }
const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
};
const ws = readJson(path.join(cwd, '.agents', 'hooks.json'));
for (const g of Object.values(ws ?? {})) if (g && g.enabled !== false) groups.push({ dir: path.join(cwd, '.agents'), group: g });
const pluginsDir = path.join(cwd, '.agents', 'plugins');
// FAKE_AGY_NO_PLUGINS: a host that did not load them (a case Friday must notice).
if (existsSync(pluginsDir) && !process.env.FAKE_AGY_NO_PLUGINS) {
  for (const name of readdirSync(pluginsDir)) {
    const dir = path.join(pluginsDir, name);
    if (!existsSync(path.join(dir, 'plugin.json'))) continue;
    for (const g of Object.values(readJson(path.join(dir, 'hooks.json')) ?? {})) if (g && g.enabled !== false) groups.push({ dir, group: g });
    for (const [s, cfg] of Object.entries(readJson(path.join(dir, 'mcp_config.json'))?.mcpServers ?? {})) servers[`${name}_${s}`] = cfg;
  }
}
log({ hooks: groups.length, servers: Object.keys(servers) });

function handlers(event, toolName) {
  const out = [];
  for (const { dir, group } of groups) {
    for (const entry of group[event] ?? []) {
      if (event === 'PreToolUse' || event === 'PostToolUse') {
        const m = entry.matcher ?? '*';
        if (m !== '*' && m !== '' && !new RegExp(`^(?:${m})$`).test(toolName)) continue;
        for (const h of entry.hooks ?? []) out.push({ dir, h });
      } else out.push({ dir, h: entry });
    }
  }
  return out;
}

function runOne({ dir, h }, input) {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    const child = spawn(win ? 'cmd.exe' : 'sh', win ? ['/d', '/s', '/c', `"${h.command}"`] : ['-c', h.command], {
      cwd: dir,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: win,
    });
    let stdout = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (win) execSync(`taskkill /pid ${child.pid} /f /t`, { timeout: 2000, stdio: 'ignore' });
        else child.kill('SIGTERM');
      } catch {}
    }, (h.timeout ?? 30) * 1000);
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.on('error', () => resolve({ failed: 'spawn failed' }));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return resolve({ failed: 'timed out' });
      if (code !== 0) return resolve({ failed: `exit status ${code}` });
      try {
        resolve({ output: JSON.parse(stdout.trim() || '{}') });
      } catch {
        resolve({ failed: 'output is not JSON' });
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

let lastUserInput = '';
let prompt0 = '';
const common = () => ({
  conversationId: conversation,
  workspacePaths: [cwd],
  cwd,
  modelName: model ?? 'fake-model-high',
  lastUserInput,
  artifactDirectoryPath: path.join(work, 'brain', conversation),
});
async function runHooks(event, extra = {}, toolName) {
  const list = handlers(event, toolName);
  const input = { ...common(), hookEventName: event, ...extra };
  const results = await Promise.all(list.map((x) => runOne(x, input)));
  log({ hook: event, tool: toolName ?? null, ran: list.length, results });
  return results;
}

// ---- tools -----------------------------------------------------------------------------------------
let step = 0;
let toolCalls = 0;
const connections = new Map();
async function mcpCall(server, toolName, args) {
  const cfg = servers[server];
  if (!cfg?.url) throw new Error(`no MCP server ${server}`);
  const c = connections.get(server) ?? { sid: null, version: null, ready: false };
  connections.set(server, c);
  const post = async (body) => {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(c.sid ? { 'mcp-session-id': c.sid } : {}),
        ...(c.version ? { 'mcp-protocol-version': c.version } : {}),
      },
      body: JSON.stringify(body),
    });
    c.sid = res.headers.get('mcp-session-id') ?? c.sid;
    const text = await res.text();
    if (res.status >= 400) throw new Error(`the MCP server ${server} answered ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  if (!c.ready) {
    const init = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-agy', version } },
    });
    c.version = init?.result?.protocolVersion ?? null;
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    c.ready = true;
  }
  toolCalls += 1;
  const call = await post({ jsonrpc: '2.0', id: 2 + toolCalls, method: 'tools/call', params: { name: toolName, arguments: args } });
  return call?.result ?? call?.error ?? null;
}

const stepUpdate = (s) => emit({ event: 'step_update', step_update: { conversation_id: conversation, step_index: step, ...s } });
const inside = (p) => {
  const rel = path.relative(cwd, path.resolve(cwd, p));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
};

/** One tool call. Resolves 'ran', 'refused' (turn goes on) or 'ended' (Antigravity's own refusal ended the turn). */
async function tool(s, turn) {
  step += 1;
  const name = s.tool;
  const args = s.mcp
    ? { ServerName: s.mcp.server ?? 'friday_friday', ToolName: s.mcp.tool, Arguments: s.mcp.args ?? {} }
    : { ...(s.args ?? {}), ...(s.write ? { Path: path.resolve(cwd, s.write.path) } : {}), ...(s.run ? { CommandLine: s.run } : {}) };
  stepUpdate({ state: 'ACTIVE', step_type: 'tool', tool_name: name, tool_info: { name, parameters: args } });
  const results = await runHooks('PreToolUse', { toolCall: { name, args, id: `call_${step}` }, stepIdx: step }, name);
  const failed = results.find((r) => r.failed);
  const outputs = results.map((r) => r.output ?? {});
  const deny = outputs.find((o) => o.decision === 'deny' || !o.decision);
  const error = (message) => stepUpdate({ state: 'ERROR', step_type: 'tool', tool_name: name, tool_info: { name, parameters: args, error: { type: 'TOOL_ERROR', message } } });
  if (failed) {
    error(`JSON hook "jsonhook_PreToolUse" failed: command failed: ${failed.failed}`);
    return 'refused';
  }
  if (results.length && deny) {
    error(`tool call denied by pre-tool hook: ${deny.reason ?? ''}`);
    return 'refused';
  }
  const approved = results.length > 0 && outputs.every((o) => o.decision === 'auto_approve');
  const editInside = (name === 'write_file' || name === 'edit_file') && s.write && inside(s.write.path);
  if (!approved && !editInside) {
    const action = name === 'run_command' ? 'command' : name === 'call_mcp_tool' ? 'mcp' : name;
    error(`permission check failed for ${action}: user denied permission`);
    process.stderr.write(`jetski: no output produced — a tool required the "${action}" permission that headless mode cannot prompt for, so it was auto-denied.\n`);
    turn.denied.push({ action, display_name: action === 'command' ? 'Bash' : action === 'mcp' ? 'McpTool' : action });
    return 'ended';
  }
  let output = '';
  if (s.long) {
    const task = /Task (task_[0-9a-z]{26})/i.exec(prompt0)?.[1] ?? /task_[0-9a-z]{26}/i.exec(prompt0)?.[0] ?? 'task';
    const file = path.join(work, `${task}.work`);
    spawn(process.execPath, ['-e', "setInterval(() => require('node:fs').appendFileSync(process.argv[1], 'x'), 20)", file], {
      stdio: 'ignore',
      windowsHide: true,
    });
    log({ long: name, file });
    stepUpdate({ state: 'ACTIVE', step_type: 'tool', tool_name: name, tool_info: { name, parameters: args, output: 'running' } });
    await new Promise(() => {});
  }
  try {
    if (s.write) {
      mkdirSync(path.dirname(path.resolve(cwd, s.write.path)), { recursive: true });
      writeFileSync(path.resolve(cwd, s.write.path), s.write.text ?? '');
    } else if (s.run) {
      output = execSync(s.run, { cwd, encoding: 'utf8', timeout: 30_000 });
    } else if (s.mcp) {
      output = JSON.stringify(await mcpCall(args.ServerName, s.mcp.tool, args.Arguments));
    }
  } catch (e) {
    error(String(e.message ?? e).slice(0, 300));
    await runHooks('PostToolUse', { toolCall: { name, args, id: `call_${step}` }, stepIdx: step, error: 'failed' }, name);
    return 'ran';
  }
  log({ ran: name, args, output: output.slice(0, 300) });
  stepUpdate({ state: 'DONE', step_type: 'tool', tool_name: name, tool_info: { name, parameters: args, output } });
  await runHooks('PostToolUse', { toolCall: { name, args, id: `call_${step}` }, stepIdx: step }, name);
  return 'ran';
}

// ---- turns -----------------------------------------------------------------------------------------
const usage = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
let turns = 0;
const started = Date.now();
function nextTurn() {
  if (continuing && continuable) {
    const k = path.join(work, `resume-${continuing}.json`);
    const i = existsSync(k) ? JSON.parse(readFileSync(k, 'utf8')).next : 0;
    writeFileSync(k, JSON.stringify({ next: i + 1 }));
    return script.resume?.[i] ?? [{ final: { status: 'completed', summary: 'continued' } }];
  }
  const k = path.join(work, 'turn.json');
  const i = existsSync(k) ? JSON.parse(readFileSync(k, 'utf8')).next : 0;
  writeFileSync(k, JSON.stringify({ next: i + 1 }));
  return script.turns?.[i] ?? [{ final: { status: 'completed', summary: 'nothing scripted' } }];
}

async function runTurn(text) {
  turns += 1;
  lastUserInput = text;
  if (!prompt0) prompt0 = text;
  log({ turn: turns, chars: text.length, text: text.slice(0, 8000) });
  if (continuing && !continuable) {
    emit({ event: 'result', result: { conversation_id: conversation, status: 'ERROR', error: `conversation ${continuing} not found`, num_turns: turns, usage } });
    return;
  }
  await runHooks('PreInvocation', { invocationNum: 0, initialNumSteps: step });
  const turn = { denied: [], response: '' };
  let error = null;
  for (const s of nextTurn()) {
    if (s.sleep) await sleep(s.sleep);
    if (s.exit !== undefined) {
      // `{conversation}` in a scripted stderr is this session's own id, as a host names it.
      if (s.stderr) process.stderr.write(`${s.stderr.replaceAll('{conversation}', conversation)}\n`);
      log({ exit: s.exit });
      process.exit(s.exit);
    }
    if (s.error) {
      error = s.error;
      break;
    }
    if (s.say) turn.response += s.say;
    if (s.final) {
      turn.response = typeof s.final === 'string' ? s.final : JSON.stringify(s.final);
      // With --json-schema the final object comes back as structured_output (CLI 1.5.x).
      if (flags['--json-schema'] && typeof s.final === 'object') turn.structured = s.final;
    }
    if (s.tool) {
      const r = await tool(s, turn);
      if (r === 'ended') {
        turn.response = '';
        break;
      }
    }
  }
  usage.input_tokens += 1000;
  usage.output_tokens += 100;
  usage.thinking_tokens += 50;
  usage.cache_read_tokens += turns > 1 ? 800 : 0;
  usage.total_tokens = usage.input_tokens + usage.output_tokens;
  step += 1;
  if (!error && turn.response) stepUpdate({ state: 'DONE', step_type: 'agent_response', text_delta: turn.response });
  await runHooks('Stop', { executionNum: 0, terminationReason: error ? 'ERROR' : 'NO_TOOL_CALL', error: error ?? '', fullyIdle: true, continuationActive: false });
  writeFileSync(convFile(conversation), JSON.stringify({ turns }));
  emit({
    event: 'result',
    result: {
      conversation_id: conversation,
      status: error ? 'ERROR' : 'SUCCESS',
      response: error ? '' : turn.response,
      ...(error ? { error } : {}),
      duration_seconds: (Date.now() - started) / 1000,
      num_turns: turns,
      usage: { ...usage },
      ...(turn.denied.length ? { denied_actions: turn.denied } : {}),
      ...(turn.structured && !error ? { structured_output: turn.structured } : {}),
    },
  });
}

emit({
  event: 'init',
  conversation_id: conversation,
  init: {
    ...(model ? { model } : {}),
    cwd: process.env.FAKE_AGY_REPORT_CWD || cwd,
    tools: ['call_mcp_tool', 'command_status', 'edit_file', 'read_file', 'run_command', 'write_file'],
    permission_mode: 'request-review',
  },
});
// The conversation is kept from its start, so a session stopped mid-turn can be continued.
if (!continuing || continuable) writeFileSync(convFile(conversation), JSON.stringify({ turns: 0 }));
await sleep(50);
await runHooks('SessionStart', {});

const queue = [];
let busy = false;
let closed = false;
const drain = async () => {
  if (busy) return;
  busy = true;
  while (queue.length) await runTurn(queue.shift());
  busy = false;
  if (closed) process.exit(0);
};
createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    process.stderr.write('fake-agy: input is not JSON\n');
    process.exit(1);
  }
  if (m.event !== 'user') return;
  const c = m.message?.content;
  queue.push(typeof c === 'string' ? c : (c ?? []).map((b) => b.text ?? '').join(''));
  void drain();
});
process.stdin.on('end', () => {
  closed = true;
  if (!busy && !queue.length) process.exit(0);
});
