/**
 * The pair a type of task runs on inside a project (2026-12-05): its primary and its fallback on
 * quota, as `GET` and `POST routing/preferences` give them. A fallback a person names is saved and
 * read back, one that cannot exist is refused in plain words, and a connection turned off in this
 * PC's setup (`pc-setup.json`, which the desktop app writes) is named nowhere, from the next
 * request on.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TaskStartParams, TaskView, WorkerRoutingPreview } from '@friday/protocol';
import { useTestWorkspace } from '@friday/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
import { FakeHarness } from '../helpers/fake-harness.js';
import { hostSeen } from '../helpers/readiness.js';

const ws = useTestWorkspace();
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FRIDAY_STATE_DIR;
  process.env.FRIDAY_STATE_DIR = ws().stateDir;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FRIDAY_STATE_DIR;
  else process.env.FRIDAY_STATE_DIR = saved;
});

type Workers = { workers: WorkerRoutingPreview[] };
const ROLE = 'backend_engineer';
const PREFERENCES = '/routing/preferences';

const preview = async (td: TestDaemon) =>
  (await td.operator.get<Workers>(td.operator.projectPath(PREFERENCES))).workers;
const row = (workers: WorkerRoutingPreview[], role = ROLE) =>
  workers.find((entry) => entry.role === role) as WorkerRoutingPreview;
const save = (td: TestDaemon, preference: unknown, role = ROLE) =>
  td.operator.post<Workers>(td.operator.projectPath(PREFERENCES), { role, preference });
/** The same request by hand, for the status and the words a person is given. */
const saveRaw = async (td: TestDaemon, preference: unknown) => {
  const res = await fetch(`${td.url}${td.operator.projectPath(PREFERENCES)}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${td.daemon.tokens.operator}`, 'content-type': 'application/json' },
    body: JSON.stringify({ role: ROLE, preference }),
  });
  return { status: res.status, body: (await res.json()) as { error?: { code: string; message: string } } };
};
/** What PC setup allows, as the desktop app writes it into the state folder. */
const grants = (disabled: string[] | null) => {
  const file = path.join(ws().stateDir, 'pc-setup.json');
  if (disabled === null) rmSync(file, { force: true });
  else writeFileSync(file, JSON.stringify({ version: 1, complete: true, disabled_connections: disabled }));
};
/** Every connection a preview names: as a primary, as a fallback, and as a fallback a person may choose. */
const named = (workers: WorkerRoutingPreview[]) =>
  new Set(
    workers.flatMap((entry) => [
      ...(entry.connection ? [entry.connection] : []),
      ...(entry.fallback.kind === 'route' ? [entry.fallback.connection] : []),
      ...entry.fallback_options.map((option) => option.connection),
    ]),
  );

/** A test daemon that has seen Claude Code and Codex on this machine, so both can be routed to. */
async function twoTools(): Promise<TestDaemon> {
  const td = await startTestDaemon(ws(), { git: true });
  await hostSeen(td, 'claude-code');
  await hostSeen(td, 'codex');
  return td;
}

describe('worker routing inside a project: the fallback on quota', () => {
  it('saves the fallback a person names and reads it back in the preview', async () => {
    const td = await twoTools();
    const before = row(await preview(td));
    // By itself: the next choice that does not share the primary's quota.
    expect(before).toMatchObject({ connection: 'claude-code', personal: null });
    expect(before.fallback).toMatchObject({ kind: 'route', connection: 'codex' });
    const option = before.fallback_options.find(
      (o) => o.connection === 'codex' && o.model !== (before.fallback as { model: string }).model,
    );
    expect(option, 'a second Codex route to name').toBeDefined();
    const choice = { mode: 'route', model: option?.model, connection: 'codex' };

    const answered = row((await save(td, { model: null, effort: null, fallback: choice })).workers);
    expect(answered.fallback).toMatchObject({
      kind: 'route',
      model: option?.model,
      model_label: option?.model_label,
      connection: 'codex',
      connection_label: 'Codex',
      reason: 'You chose this fallback.',
    });
    expect(answered.personal).toEqual({ model: null, effort: null, fallback: choice });
    // The primary is untouched, and a later read gives the same pair: it was saved, not only answered.
    expect(answered).toMatchObject({ model: before.model, connection: before.connection });
    expect(row(await preview(td))).toEqual(answered);
    const file = path.join(ws().stateDir, `worker-${ROLE}.json`);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ model: null, effort: null, fallback: choice });
    // Another type of task keeps its own.
    expect(row(await preview(td), 'frontend_engineer').personal).toBeNull();

    // "Wait for primary" is a choice too, and Automatic takes the choice away again.
    expect(row((await save(td, { model: null, effort: null, fallback: { mode: 'wait' } })).workers)).toMatchObject({
      fallback: { kind: 'wait' },
      personal: { fallback: { mode: 'wait' } },
    });
    expect(row((await save(td, { model: null, effort: null, fallback: null })).workers)).toEqual(before);
    expect(existsSync(file)).toBe(false);
  }, 120_000);

  it('refuses a named fallback that cannot exist, in plain words, and saves nothing', async () => {
    const td = await twoTools();
    const before = await preview(td);
    const primary = { model: null, effort: null };

    const unknown = await saveRaw(td, {
      ...primary,
      fallback: { mode: 'route', model: 'gpt-9-made-up', connection: 'codex' },
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toMatchObject({
      code: 'COS-1000',
      message: 'Friday doesn’t know a model called "gpt-9-made-up". Choose a fallback from the list.',
    });

    // A model Friday knows, through a tool that does not run it.
    const wrongTool = await saveRaw(td, {
      ...primary,
      fallback: { mode: 'route', model: 'claude-sonnet-5-5', connection: 'codex' },
    });
    expect(wrongTool.status).toBe(400);
    expect(wrongTool.body.error?.message).toBe('Codex can’t run Claude Sonnet 5.5. Choose a fallback from the list.');
    const noTool = await saveRaw(td, {
      ...primary,
      fallback: { mode: 'route', model: 'claude-sonnet-5-5', connection: 'notepad' },
    });
    expect(noTool.status).toBe(400);
    expect(noTool.body.error?.message).toBe('notepad can’t run Claude Sonnet 5.5. Choose a fallback from the list.');

    // A bad fallback beside a good model saves neither.
    const both = await saveRaw(td, {
      model: 'claude-opus-5-5',
      effort: 'high',
      fallback: { mode: 'route', model: 'gpt-9-made-up', connection: 'codex' },
    });
    expect(both.status).toBe(400);
    expect(await preview(td)).toEqual(before);
    expect(existsSync(path.join(ws().stateDir, `worker-${ROLE}.json`))).toBe(false);
  }, 120_000);
});

describe('worker routing inside a project: what PC setup turned off', () => {
  it('names a turned-off connection nowhere, from the next request on, and is as before without the file', async () => {
    const td = await twoTools();
    const before = await preview(td);
    expect([...named(before)]).toEqual(expect.arrayContaining(['claude-code', 'codex']));

    // Claude Code is turned off while Friday runs: no restart, the next preview already holds it.
    grants(['claude-code']);
    const withoutClaude = await preview(td);
    expect(named(withoutClaude).has('claude-code')).toBe(false);
    expect(row(withoutClaude)).toMatchObject({ connection: 'codex' });
    // Codex is all that is left for this type of task, so there is nothing to fall back to.
    expect(row(withoutClaude).fallback).toEqual({ kind: 'none', reason: 'Only Codex can run this type of task now.' });

    // The other way round, and a connection that is no worker (a key) changes nothing here.
    grants(['codex', 'api-openai']);
    const withoutCodex = await preview(td);
    expect(named(withoutCodex).has('codex')).toBe(false);
    expect(row(withoutCodex)).toMatchObject({ connection: 'claude-code', model: row(before).model });

    // A fallback named earlier that is turned off now is not replaced by its neighbour.
    grants([]);
    const choice = { mode: 'route', model: (row(before).fallback as { model: string }).model, connection: 'codex' };
    expect(row((await save(td, { model: null, effort: null, fallback: choice })).workers).fallback).toMatchObject({
      kind: 'route',
      connection: 'codex',
    });
    grants(['codex']);
    const kept = row(await preview(td));
    expect(kept.fallback.kind).toBe('none');
    expect(kept.personal?.fallback).toEqual(choice);
    await save(td, { model: null, effort: null, fallback: null });

    // What a task would run on (a dry run) follows the same switch, and says why.
    const task = await td.operator.post<TaskView>(td.operator.projectPath('/tasks'), {
      summary: 'Fix one file',
      kind: 'implementation',
      scope: { write: ['src/a.ts'], read: [] },
    });
    type Explained = { dry_run: { selected_harness: string | null; excluded: { model: string; reason: string }[] } };
    const explain = () => td.operator.get<Explained>(td.operator.projectPath(`/routing/explain/${task.task_id}`));
    grants(['claude-code']);
    const off = (await explain()).dry_run;
    expect(off.selected_harness).toBe('codex');
    expect(off.excluded.map((e) => e.reason)).toContain('setup.disabled');

    // No file (a PC that never ran the desktop's setup), or one that turns nothing off: as it was.
    grants([]);
    expect(await preview(td)).toEqual(before);
    grants(null);
    expect(await preview(td)).toEqual(before);
    const on = (await explain()).dry_run;
    expect(on.selected_harness).toBe('claude-code');
    expect(on.excluded.map((e) => e.reason)).not.toContain('setup.disabled');
  }, 120_000);

  it('gives a session of a turned-off tool no work, and says where the switch is', async () => {
    const td = await startTestDaemon(ws(), { git: true });
    const op = td.operator;
    const fake = await FakeHarness.connect(td, {
      vendor: 'codex',
      agentKey: 'codex-worker',
      capabilities: { task_start: true, model_control: 'set', effort_control: 'task', models: ['openai/gpt-6.1-sol'] },
    });
    const task = await op.post<TaskView>(op.projectPath('/tasks'), {
      summary: 'Update the checkout calculation',
      kind: 'implementation',
      scope: { write: ['src/**'], read: [] },
      ready: true,
    });
    const assign = () => op.post(op.projectPath(`/tasks/${task.task_id}/assign`), { agent_key: 'codex-worker' });

    grants(['codex']);
    await expect(assign()).rejects.toMatchObject({
      code: 'COS-7003',
      message: expect.stringContaining(
        'Codex is turned off in Friday’s setup on this computer, so Friday assigns it no work. Turn it on there, or assign this task to another agent.',
      ),
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.received.filter((m) => m.method === 'task.start')).toEqual([]);
    // The board names the tool as turned off, so no page calls its session ready.
    const off = async () => (await op.get<{ hosts_off?: string[] }>(op.projectPath('/ui/snapshot'))).hosts_off;
    expect(await off()).toEqual(['codex']);
    type Offers = { offers: { agent_key: string; blocked: boolean; reason: string }[] };
    const offers = await op.get<Offers>(op.projectPath(`/routing/explain/${task.task_id}`));
    expect(offers.offers).toEqual([
      expect.objectContaining({
        agent_key: 'codex-worker',
        blocked: true,
        reason: expect.stringContaining('turned off'),
      }),
    ]);

    // Turned on again: the same assignment starts the work.
    grants([]);
    expect(await off()).toEqual([]);
    await assign();
    expect(((await fake.waitFor('task.start', 30_000)).params as TaskStartParams).task_id).toBe(task.task_id);
  }, 120_000);
});

describe('worker routing inside a project: a tool that is charged per use', () => {
  it('is never the fallback Friday finds by itself, and is marked where a person may choose it', async () => {
    const td = await twoTools();
    const before = row(await preview(td));
    expect(before.fallback).toMatchObject({ kind: 'route', connection: 'codex' });
    expect(before.fallback).not.toHaveProperty('metered');

    // Whoever starts the tools says how each is signed in: Codex with an API key here.
    td.daemon.routing.meteredHost = (host) => host === 'codex';
    const charged = row(await preview(td));
    expect(charged.fallback).toEqual({
      kind: 'none',
      reason:
        'The other agents that can run this type of task are charged per use. Friday switches to one only when you choose it as the fallback.',
    });
    const options = charged.fallback_options.filter((o) => o.connection === 'codex');
    expect(options.length).toBeGreaterThan(0);
    expect(options.every((o) => o.metered === true)).toBe(true);

    // Named by its person, it is the fallback, and says that it is charged.
    const option = options[0] as (typeof options)[number];
    const chosen = row(
      (
        await save(td, {
          model: null,
          effort: null,
          fallback: { mode: 'route', model: option.model, connection: 'codex' },
        })
      ).workers,
    );
    expect(chosen.fallback).toMatchObject({
      kind: 'route',
      connection: 'codex',
      metered: true,
      reason: 'You chose this fallback. It’s charged per use.',
    });
  }, 120_000);
});
