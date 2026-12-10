// A scripted spawn-mode worker for the tests of the workers Friday starts by itself (2026-12-05):
// started by the agent launcher instead of `friday harness run`, it never starts a real host. It
// registers as the host it is told to be and accepts the tasks Friday pushes to it, which then run
// on it. On its standard input closing it disconnects and exits, as `--parent-stdin` does.
// Arguments: <daemon url> <bootstrap token file> <project id> <agent key> <role> <host> <mode> [marker file].
// Modes: `work` keeps every task it accepts; `crash-with-work` ends with exit code 7 as soon as it
// has accepted one; `crash-once` does that the first time only (the marker file remembers it);
// `exit-first` ends before it registers; `silent` never registers and waits.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const [url, tokenFile, projectId, agentKey, role, host = 'codex', mode = 'work', marker = ''] = process.argv.slice(2);
const bootstrap = readFileSync(tokenFile, 'utf8').trim();
let seq = 0;

async function rpc(bearer, method, params) {
  const res = await fetch(`${url}/protocol/v1/rpc`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: `o${++seq}`, method, params: { protocol_version: '1.0', ...params } }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

if (mode === 'exit-first') {
  process.stderr.write('not signed in (scripted)\n');
  process.exit(3);
}
if (mode === 'silent') {
  process.stdout.write('waiting without connecting\n');
  process.stdin.on('close', () => process.exit(0));
  process.stdin.resume();
  await new Promise(() => {});
}

const reg = await rpc(bootstrap, 'harness.register', {
  // The keys Friday's own adapters register with (`harnessKeyOf`).
  harness_key: host === 'codex' ? `codex:${projectId}:${agentKey}` : `${host}:${projectId}:spawn:${agentKey}`,
  vendor: host,
  name: `Scripted ${host}`,
  version: '0.0.0-test',
  attach_mode: 'spawn',
  project_id: projectId,
  capabilities: { task_start: true, task_cancel: true },
  agent: { agent_key: agentKey, role },
  enforcement_level: 'L1',
  host: { pid: process.pid },
});
const token = reg.harness_token;
process.stdout.write(`registered as ${reg.agent_id}\n`);

const crashes = () => {
  if (mode === 'crash-with-work') return true;
  if (mode !== 'crash-once' || !marker || existsSync(marker)) return false;
  writeFileSync(marker, 'crashed once\n');
  return true;
};

let stopping = false;
async function loop() {
  while (!stopping) {
    let messages = [];
    try {
      messages = (await rpc(token, 'harness.poll', { wait_ms: 500, max: 10 })).messages;
    } catch (e) {
      process.stdout.write(`poll failed: ${e.message}\n`);
      await new Promise((r) => setTimeout(r, 300));
      continue;
    }
    for (const m of messages) {
      await rpc(token, 'harness.ack', {
        acks: [{ message_id: m.message_id, accepted: true, session_ref: `scripted-${agentKey}` }],
      });
      if (m.method !== 'task.start' && m.method !== 'task.resume') continue;
      process.stdout.write(`${m.method === 'task.start' ? 'started' : 'resumed'} ${m.params.task_id}\n`);
      if (crashes()) {
        process.stderr.write('crashed with work in hand (scripted)\n');
        process.exit(7);
      }
    }
  }
}

const stop = async () => {
  if (stopping) return;
  stopping = true;
  try {
    await rpc(token, 'harness.disconnect', { reason: 'client_disconnect' });
  } catch {
    // Friday may already be gone.
  }
  process.stdout.write('stopped\n');
  process.exit(0);
};
process.stdin.on('end', stop);
process.stdin.on('close', stop);
process.stdin.resume();
setInterval(() => rpc(token, 'harness.heartbeat', {}).catch(() => undefined), 1000);
void loop();
