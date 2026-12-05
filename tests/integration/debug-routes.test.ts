/**
 * The quota test switch in a real daemon (contract of 2026-12-05, quota): `POST debug/simulate-quota`
 * exists only in a daemon started with FRIDAY_DEBUG_FAULTS=1, needs the operator token, and takes
 * exactly its body; `friday debug simulate-quota` says so when the daemon was started without it.
 * What the switch does to a run is tested with the quota transfer; no body here reaches it except
 * the last call, of which only "the route is there" is read.
 */
import { useTestWorkspace } from '@friday/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cli } from '../helpers/cli.js';
import { startTestDaemon, type TestDaemon } from '../helpers/daemon.js';

const ws = useTestWorkspace();
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved.FRIDAY_STATE_DIR = process.env.FRIDAY_STATE_DIR;
  saved.FRIDAY_DEBUG_FAULTS = process.env.FRIDAY_DEBUG_FAULTS;
  process.env.FRIDAY_STATE_DIR = ws().stateDir;
  delete process.env.FRIDAY_DEBUG_FAULTS;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

type Answer = { status: number; body: { error?: { code: string; message: string; details?: unknown } } };

async function post(td: TestDaemon, sub: string, body: string, token: string | null): Promise<Answer> {
  const res = await fetch(`${td.url}${td.operator.projectPath(sub)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

const SWITCH = '/debug/simulate-quota';

describe('a daemon started the usual way', () => {
  it('has no quota switch: the path answers as any unknown route does', async () => {
    const td = await startTestDaemon(ws());
    const unknown = await post(td, '/debug/no-such-thing', '{"host":"codex"}', td.daemon.tokens.operator);
    const r = await post(td, SWITCH, '{"host":"codex"}', td.daemon.tokens.operator);
    expect(r.status).toBe(unknown.status);
    expect(r.body.error?.code).toBe(unknown.body.error?.code);
    expect(r.body.error?.message).toMatch(/^no route POST .*\/debug\/simulate-quota$/);

    // The variable is read once, at start: setting it while the daemon runs changes nothing.
    process.env.FRIDAY_DEBUG_FAULTS = '1';
    const later = await post(td, SWITCH, '{"host":"codex"}', td.daemon.tokens.operator);
    expect(later.body.error?.message).toMatch(/^no route /);
  });

  it('is not started in fault-test mode by a value other than 1', async () => {
    process.env.FRIDAY_DEBUG_FAULTS = 'true';
    const td = await startTestDaemon(ws());
    const r = await post(td, SWITCH, '{"host":"codex"}', td.daemon.tokens.operator);
    expect(r.body.error?.message).toMatch(/^no route /);
  });

  it('friday debug simulate-quota says that Friday is not in fault-test mode and how to start it that way', async () => {
    const td = await startTestDaemon(ws());
    const dir = td.ws.projectDir;
    const r = await cli(['--project', dir, 'debug', 'simulate-quota', '--host', 'codex', '--retry-after', '60']);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('This Friday was not started in fault-test mode, so nothing was changed.');
    expect(r.stdout).toContain('set FRIDAY_DEBUG_FAULTS=1');
    expect(r.stdout).toContain('start Friday again');
    expect(r.stderr).toBe('');

    const json = await cli(['--project', dir, '--json', 'debug', 'simulate-quota', '--task', 'task_1']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({ fault_test_mode: false, applied: false, armed: false });
  });

  it('friday debug simulate-quota refuses a call that names neither a task nor a host, and a wait out of range', async () => {
    const td = await startTestDaemon(ws());
    const dir = td.ws.projectDir;
    const none = await cli(['--project', dir, 'debug', 'simulate-quota']);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('--task <id>, --host <id>, or both');
    for (const wait of ['0', '604801', '1.5', 'soon']) {
      const r = await cli(['--project', dir, 'debug', 'simulate-quota', '--host', 'codex', '--retry-after', wait]);
      expect(r.code, wait).toBe(2);
      expect(r.stderr, wait).toContain('--retry-after takes whole seconds from 1 to 604800');
    }
  });
});

describe('a daemon started with FRIDAY_DEBUG_FAULTS=1', () => {
  async function faultDaemon(): Promise<TestDaemon> {
    process.env.FRIDAY_DEBUG_FAULTS = '1';
    const td = await startTestDaemon(ws());
    // Read once at start: taking it away afterwards leaves the switch where it is.
    delete process.env.FRIDAY_DEBUG_FAULTS;
    return td;
  }

  it('has the switch, and refuses a body that is not exactly its own', async () => {
    const td = await faultDaemon();
    const op = td.daemon.tokens.operator;

    const empty = await post(td, SWITCH, '{}', op);
    expect(empty.status).toBe(400);
    expect(empty.body.error?.code).toBe('COS-1001');
    expect(empty.body.error?.details).toEqual({ issues: [{ path: '', message: 'give task_id, host, or both' }] });

    for (const body of [
      '{"retry_after_s":60}',
      '{"host":"codex","model":"gpt-5"}',
      '{"task_id":""}',
      '{"host":""}',
      '{"task_id":7}',
      '{"host":"codex","retry_after_s":0}',
      '{"host":"codex","retry_after_s":604801}',
      '{"host":"codex","retry_after_s":1.5}',
      '{"host":"codex","retry_after_s":"60"}',
    ]) {
      const r = await post(td, SWITCH, body, op);
      expect(r.status, body).toBe(400);
      expect(r.body.error?.code, body).toBe('COS-1001');
    }
    for (const body of ['{not json', '[]']) {
      const r = await post(td, SWITCH, body, op);
      expect(r.status, body).toBe(400);
      expect(r.body.error?.code, body).toBe('COS-1000');
      expect(r.body.error?.message, body).not.toMatch(/^no route /);
    }
  });

  it('needs the operator token', async () => {
    const td = await faultDaemon();
    const none = await post(td, SWITCH, '{"host":"codex"}', null);
    expect(none.status).toBe(401);
    expect(none.body.error?.code).toBe('COS-3004');

    const wrong = await post(td, SWITCH, '{"host":"codex"}', 'not-a-token');
    expect(wrong.status).toBe(401);

    // The bootstrap token (MCP server, hooks) is a real token of this project, and not enough.
    const bootstrap = await post(td, SWITCH, '{"host":"codex"}', td.daemon.tokens.bootstrap);
    expect(bootstrap.status).toBe(403);
    expect(bootstrap.body.error?.code).toBe('COS-3006');

    // Another project's path is refused before the route is reached.
    const res = await fetch(`${td.url}/api/v1/projects/proj_other/debug/simulate-quota`, {
      method: 'POST',
      headers: { authorization: `Bearer ${td.daemon.tokens.operator}`, 'content-type': 'application/json' },
      body: '{"host":"codex"}',
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('COS-2000');
  });

  it('friday debug simulate-quota reaches the switch: it does not say that fault-test mode is off', async () => {
    const td = await faultDaemon();
    const r = await cli(['--project', td.ws.projectDir, 'debug', 'simulate-quota', '--host', 'codex']);
    expect(`${r.stdout}${r.stderr}`).not.toContain('fault-test mode');
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/no route /);
  });
});
