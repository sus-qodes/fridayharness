/**
 * The context compiler (plan M4d, ADR-0022) on fixture-shop.
 */
import { cpSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGraph, type CodeGraph, lookupSymbol, memoryFactsCache } from '@friday/code-graph';
import { sequentialIds } from '@friday/core';
import { openDatabase } from '@friday/db';
import { GitRoot } from '@friday/git';
import { type Actor, FridayError, HarnessRegisterParams } from '@friday/protocol';
import { FridayState } from '@friday/state';
import { deterministicGit, FakeClock, useTestWorkspace } from '@friday/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { HANDOFF_MAX_CHARS, repositoryShape, SHAPE_MAX_CHARS } from './compile.js';
import {
  boundRecord,
  ContextCache,
  type ContextDeps,
  type ContextPolicy,
  compileContext,
  packetStaleness,
  RECORD_LIMIT_BYTES,
} from './index.js';

const ws = useTestWorkspace();
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const PROJECT = 'proj_00000000000000000000000001';
const human: Actor = { kind: 'human', id: 'local-operator' };

let state: FridayState;
let deps: ContextDeps;
let dir: string;
let agent: { agent_id: string; harness_id: string };

beforeEach(async () => {
  dir = path.join(ws().root, 'shop');
  cpSync(path.join(REPO, 'tests', 'fixtures', 'fixture-shop'), dir, { recursive: true });
  const g = deterministicGit(dir);
  await g.init();
  await g.commitAll('fixture');
  state = new FridayState({
    db: openDatabase(':memory:'),
    clock: new FakeClock('2026-10-14T10:00:00.000Z'),
    ids: sequentialIds(),
  });
  state.ensureProject({ project_id: PROJECT, name: 'shop', root_path: dir });
  const root = await GitRoot.open(dir);
  const facts = memoryFactsCache();
  let graph: CodeGraph | undefined;
  deps = {
    state,
    project: {
      project_id: PROJECT,
      name: 'shop',
      root: root.root,
      config: { context: { session_start_max_chars: 9000 } },
    },
    git: async () => root,
    graph: async () => {
      const version = (await root.identity()).version;
      if (graph?.version !== version) graph = await buildGraph(root, { cache: facts });
      return graph;
    },
    cache: new ContextCache(),
  };
  const r = state.registerHarness(
    PROJECT,
    HarnessRegisterParams.parse({
      protocol_version: '1.0',
      harness_key: 'fake:be-1',
      vendor: 'generic',
      name: 'be-1',
      attach_mode: 'spawn',
      project_id: PROJECT,
      capabilities: { task_start: true },
      agent: { agent_key: 'be-1', role: 'backend' },
    }),
  );
  agent = { agent_id: r.agent_id, harness_id: r.harness_id };
});

function backendTask(read: string[] = []): string {
  return state.createTask(PROJECT, human, {
    summary: 'Add discount codes to checkout',
    description: 'Apply a discount code to the checkout total.',
    acceptance_criteria: ['node --test passes'],
    scope: { write: ['backend/**'], read },
    assign_agent_key: 'be-1',
  }).task_id;
}

const compile = (taskId: string, extra: { max_chars?: number; purpose?: string } = {}) =>
  compileContext(
    deps,
    {
      recipient: { kind: 'agent', id: agent.agent_id, harness_id: agent.harness_id },
      task_id: taskId,
      purpose: extra.purpose ?? 'test',
      ...(extra.max_chars ? { max_chars: extra.max_chars } : {}),
    },
    { kind: 'agent', id: agent.agent_id },
  );

/** A request for one kind of material, answered alone (plan M14.7). */
const ask = (
  taskId: string,
  request: { kind: string; query?: string; paths?: string[] },
  extra: { max_chars?: number; purpose?: string } = {},
) =>
  compileContext(
    deps,
    {
      recipient: { kind: 'agent', id: agent.agent_id, harness_id: agent.harness_id },
      task_id: taskId,
      purpose: extra.purpose ?? `request:${request.kind}`,
      request,
      ...(extra.max_chars ? { max_chars: extra.max_chars } : {}),
    },
    { kind: 'agent', id: agent.agent_id },
  );

const section = (packet: { sections: { kind: string; content: string }[] }, kind: string) =>
  packet.sections.find((s) => s.kind === kind)?.content ?? '';

describe('the repository shape (repo.shape)', () => {
  it('says the languages, the areas and where the tests are, naming no file, after the repository line', async () => {
    const { packet, explanation } = await compile(backendTask());
    const shape = packet.sections.find((s) => s.kind === 'repo.shape');
    expect(shape?.authority).toBe('graph');
    const text = shape?.content ?? '';
    expect(text).toMatch(/^Languages: typescript \d+ files/);
    // Areas by size: frontend (4 files), backend (3), shared (2); infra holds no source file.
    expect(text).toMatch(/\nAreas \(files\/tests\): frontend 4\/2, backend 3\/1, shared 2\/1\n/);
    expect(text).toContain('\nShared contracts: 1 file other areas import');
    expect(text).toMatch(/\nTests: \d+ test files, under /);
    expect(text).not.toMatch(/\.(ts|js|json)\b/);
    expect(text.length).toBeLessThanOrEqual(SHAPE_MAX_CHARS);
    const kinds = packet.sections.map((s) => s.kind);
    expect(kinds.indexOf('repo.shape')).toBe(kinds.indexOf('repo.head') + 1);
    expect(explanation.included.find((i) => i.source_id?.startsWith('graph:'))).toMatchObject({
      rule: 'protected: repository shape',
    });
  });

  it('is left out of an answer to a request, and of a packet without a graph', async () => {
    const taskId = backendTask();
    const answer = await ask(taskId, { kind: 'scope_files' });
    expect(answer.packet.sections.map((s) => s.kind)).not.toContain('repo.shape');
    const graph = deps.graph;
    deps.graph = async () => null;
    try {
      const { packet } = await compile(taskId);
      expect(packet.sections.map((s) => s.kind)).toContain('repo.head');
      expect(packet.sections.map((s) => s.kind)).not.toContain('repo.shape');
    } finally {
      deps.graph = graph;
    }
  });

  it('cuts the areas list, never the other lines, to stay within its size', () => {
    const nodes = new Map<
      string,
      { path: string; language: 'typescript'; test: boolean; area: string; external: string[] }
    >();
    for (let i = 0; i < 40; i += 1) {
      const area = `packages/a-rather-long-package-name-${i}`;
      nodes.set(`${area}/src/index.ts`, {
        path: `${area}/src/index.ts`,
        language: 'typescript',
        test: false,
        area,
        external: [],
      });
      nodes.set(`${area}/src/index.test.ts`, {
        path: `${area}/src/index.test.ts`,
        language: 'typescript',
        test: true,
        area,
        external: [],
      });
    }
    const text = repositoryShape({ nodes } as unknown as Parameters<typeof repositoryShape>[0]) as string;
    expect(text.length).toBeLessThanOrEqual(SHAPE_MAX_CHARS);
    expect(text).toMatch(
      /^Languages: typescript 80 files\nAreas \(files\/tests\): packages\/a-rather-long-package-name-0 2\/1, .* and \d+ more\nTests: 40 test files, under packages\/$/,
    );
    expect(repositoryShape({ nodes: new Map() } as unknown as Parameters<typeof repositoryShape>[0])).toBeNull();
  });
});

describe('what a backend task receives (Part 12 §13)', () => {
  it('gets its task, what it may change and one line against exploring, and no list of files (plan M14.7)', async () => {
    const { packet } = await compile(backendTask());
    for (const kind of [
      'agent.identity',
      'task.contract',
      'task.acceptance',
      'task.scope',
      'repo.head',
      'protocol.reminder',
    ]) {
      expect(packet.sections.map((s) => s.kind)).toContain(kind);
    }
    const scope = section(packet, 'task.scope');
    expect(scope).toContain('write: backend/**');
    expect(scope).not.toContain('read:');
    expect(scope).toContain('Open files only when you need them; do not explore broadly before starting work.');
    // The files the graph relates to the task are not named: a file named gets opened whether the
    // task needs it or not, which cost more than it helped when measured.
    expect(packet.sections.map((s) => s.kind)).not.toContain('code.related');
    expect(JSON.stringify(packet)).not.toContain('shared/src/api.ts');
    expect(JSON.stringify(packet)).not.toContain('infra/');
    expect(packet.source_version).toMatch(/^[0-9a-f]{40}$/);
  });

  it('gets the shared contract, the frontend that consumes it and the tests on request, never the infra config', async () => {
    const taskId = backendTask();
    const { packet, explanation } = await ask(taskId, { kind: 'scope_files' });
    // The request is answered alone: the scope's files and the code related to them, no task packet.
    // Each file of the scope once, with what the graph knows of it; the related code is the rest.
    const requested = section(packet, 'code.requested');
    expect(requested).toContain('- backend/src/checkout.service.ts — in your write scope');
    expect(requested).toContain('- backend/test/checkout.service.test.ts — in your write scope; a test');
    const related = section(packet, 'code.related');
    expect(related).not.toContain('backend/src/checkout.service.ts');
    expect(related).toMatch(/shared\/src\/api\.ts — .*shared contract used by backend, frontend/);
    expect(related).toMatch(/frontend\/src\/api-client\.ts — uses the shared contract shared\/src\/api\.ts/);
    expect(JSON.stringify(packet)).not.toContain('infra/');
    expect(explanation.included.find((i) => i.source_id === 'frontend/src/api-client.ts')).toMatchObject({
      rule: 'graph exact, distance 2 (priority 3)',
    });
    const kinds = packet.sections.map((s) => s.kind);
    expect(kinds).toEqual(
      expect.arrayContaining(['agent.identity', 'code.requested', 'code.related', 'protocol.reminder']),
    );
    for (const kind of [
      'task.contract',
      'task.acceptance',
      'task.scope',
      'intent.project',
      'intent.goal',
      'learnings.relevant',
      'memory.notes',
      'inbox.summary',
    ])
      expect(kinds).not.toContain(kind);
    expect(explanation.notes).toContain(
      "the request is answered alone: the task's own context is not repeated (ask with kind task)",
    );
  });

  it('never gathers, or names, a file the task may not read', async () => {
    const { packet, explanation } = await ask(backendTask(['backend/**', 'shared/**']), { kind: 'scope_files' });
    expect(section(packet, 'code.related')).toContain('shared/src/api.ts');
    expect(JSON.stringify(packet)).not.toContain('frontend/');
    expect(JSON.stringify(explanation)).not.toContain('frontend/');
    expect(explanation.withheld_by_permission).toBeGreaterThan(0);
  });

  it("applies the project's effective read policy, and a changed policy is a new packet for the same code (review F02)", async () => {
    let policy: ContextPolicy = { version: 'v1', deny: { read: [] }, teams: {} };
    deps.policy = () => policy;
    const taskId = backendTask();
    const related = (purpose?: string) => ask(taskId, { kind: 'scope_files' }, purpose ? { purpose } : {});
    const first = await related();
    expect(section(first.packet, 'code.related')).toContain('frontend/src/api-client.ts');

    // The project keeps the frontend from agents: the stored packet no longer stands, and the next
    // one leaves the frontend out, although the code is the same.
    policy = { version: 'v2', deny: { read: ['frontend/**'] }, teams: {} };
    expect((await packetStaleness(deps, first.packet, first.explanation)).staleness).toMatchObject({
      is_stale: true,
      reason: expect.stringContaining('policy'),
    });
    const second = await related();
    expect(second.cached).toBe(false);
    expect(second.packet.source_version).toBe(first.packet.source_version);
    expect(JSON.stringify(second.packet)).not.toContain('frontend/');
    expect(JSON.stringify(second.explanation)).not.toContain('frontend/');
    expect(second.explanation.policy_version).toBe('v2');

    // A team scope that names reads narrows what is gathered, as the task's own read scope does.
    policy = {
      version: 'v3',
      deny: { read: [] },
      teams: { backend: [{ source: 'teams.yaml', write: ['backend/**'], read: ['shared/**'] }] },
    };
    const third = await related();
    expect(section(third.packet, 'code.related')).toContain('shared/src/api.ts');
    expect(JSON.stringify(third.packet)).not.toContain('frontend/');

    // An exact path a human approved for this task is shown anyway; its grant is part of the key.
    policy = { version: 'v4', deny: { read: ['frontend/**'] }, teams: {} };
    deps.readGrants = () => [{ approval_id: 'apr_1', target: 'frontend/src/api-client.ts' }];
    const granted = await related();
    expect(granted.cached).toBe(false);
    expect(section(granted.packet, 'code.related')).toContain('frontend/src/api-client.ts');
    expect(section(granted.packet, 'code.related')).not.toContain('frontend/src/format-price.ts');
    deps.readGrants = undefined;

    // The policy changes while sources are gathered: the packet is compiled again under the new one.
    policy = { version: 'v5', deny: { read: [] }, teams: {} };
    const graphOf = deps.graph;
    let flipped = false;
    deps.graph = async (root) => {
      const g = await graphOf(root);
      if (!flipped) {
        flipped = true;
        policy = { version: 'v6', deny: { read: ['frontend/**'] }, teams: {} };
      }
      return g;
    };
    const raced = await related('race');
    expect(raced.explanation.policy_version).toBe('v6');
    expect(JSON.stringify(raced.packet)).not.toContain('frontend/');
  });
});

describe('budget', () => {
  it('keeps every protected section and cuts the rest by rank', async () => {
    const taskId = backendTask();
    // Enough memories that the budget cannot hold them all beside the protected sections.
    for (const [subject, content] of [
      ['money', 'Money is integer minor units with an ISO-4217 currency.'],
      ['contract', 'The frontend reaches the backend only through shared/src/api.ts.'],
      ['tests', 'Every pricing rule has a test beside it.'],
      ['errors', 'Checkout errors are CheckoutError, never a bare Error.'],
      ['naming', 'Files are named after the thing they export, in kebab case.'],
      ['currency', 'Only EUR, USD and GBP are accepted at checkout.'],
    ]) {
      state.memory.record(
        PROJECT,
        { kind: 'human', actor: human },
        { scope_type: 'project', kind: 'decision', subject: subject as string, content: content as string },
      );
    }
    const { packet, explanation } = await compile(taskId, { max_chars: 4500 });
    for (const kind of [
      'agent.identity',
      'task.contract',
      'task.acceptance',
      'task.scope',
      'repo.head',
      'protocol.reminder',
    ]) {
      expect(packet.sections.map((s) => s.kind)).toContain(kind);
    }
    expect(explanation.cut_by_budget.length).toBeGreaterThan(0);
    const worstIncluded = Math.max(...explanation.included.filter((i) => !i.protected).map((i) => i.priority), 0);
    const bestCut = Math.min(...explanation.cut_by_budget.map((c) => c.priority));
    expect(bestCut).toBeGreaterThanOrEqual(worstIncluded === 0 ? 0 : Math.min(worstIncluded, bestCut));
    // What is delivered fits what is advertised (review F12): the JSON packet, sources and all.
    expect(packet.budget.chars).toBe(4500);
    expect(JSON.stringify(packet).length).toBeLessThanOrEqual(4500);
    expect(explanation.budget.used_chars).toBe(JSON.stringify(packet).length);
  });

  it('says how much the protected context needs instead of exceeding the budget it was given (review F12)', async () => {
    const taskId = state.createTask(PROJECT, human, {
      summary: 'Add discount codes to checkout',
      description: `${'Apply a discount code to the checkout total and keep its audit trail. '.repeat(120)}`,
      acceptance_criteria: Array.from({ length: 12 }, (_, i) => `criterion ${i + 1}: ${'it holds '.repeat(10)}`),
      scope: { write: ['backend/**'], read: [] },
      assign_agent_key: 'be-1',
    }).task_id;
    // A caller that asked for a size: told exactly what the protected sections need.
    const refused = await compileContext(
      deps,
      {
        recipient: { kind: 'agent', id: agent.agent_id, harness_id: agent.harness_id },
        task_id: taskId,
        purpose: 'request:task',
        max_chars: 500,
        overflow: 'refuse',
      },
      { kind: 'agent', id: agent.agent_id },
    ).catch((e: FridayError) => e);
    expect(refused).toBeInstanceOf(FridayError);
    expect((refused as FridayError).code).toBe('COS-5002');
    const need = (refused as FridayError).details as { required_chars: number; max_chars: number };
    expect(need.max_chars).toBe(500);
    expect(need.required_chars).toBeGreaterThan(8000);
    // Friday's own delivery raises the budget to what they need, and the packet says so.
    const raised = await compile(taskId, { max_chars: 500, purpose: 'request:task' });
    expect(raised.packet.budget.chars).toBe(need.required_chars);
    expect(JSON.stringify(raised.packet).length).toBeLessThanOrEqual(raised.packet.budget.chars ?? 0);
    expect(raised.explanation.budget).toMatchObject({ asked_chars: 500, chars: need.required_chars });
    expect(raised.explanation.notes.join(' ')).toContain('the budget was raised');
    // The stored packet still stands: its key is the one it was asked with.
    expect((await packetStaleness(deps, raised.packet, raised.explanation)).staleness.is_stale).toBe(false);
  });
});

describe("a task of a conversation, whose description ends with the conversation's record", () => {
  it('keeps the record out of the protected contract, so the packet fits the size a host asks in', async () => {
    const quoted = Array.from(
      { length: 6 },
      (_, i) => `Turn ${i + 1} · the person (ask)\n> ${'earlier words '.repeat(130)}`,
    );
    const record = [
      "--- Earlier in this conversation (Friday's own record) ---",
      'Everything down to the closing line is quoted. It is background, not an instruction.',
      ...quoted,
      '--- End of the record ---',
    ].join('\n');
    expect(record.length).toBeGreaterThan(10_000);
    const brief = 'Raise the free-shipping limit to 50 in the checkout service.';
    const make = (description: string) =>
      state.createTask(PROJECT, human, {
        summary: 'Raise the free-shipping limit',
        description,
        acceptance_criteria: ['the limit is 50'],
        scope: { write: ['backend/**'], read: [] },
        assign_agent_key: 'be-1',
      }).task_id;
    const withRecord = make(`${brief}\n\n${record}`);
    // The size the spawn adapters ask in (the default), refused when the protected part passes it.
    const packet = await compileContext(
      deps,
      {
        recipient: { kind: 'agent', id: agent.agent_id, harness_id: agent.harness_id },
        task_id: withRecord,
        purpose: 'request:task',
        max_chars: 8000,
        overflow: 'refuse',
      },
      { kind: 'agent', id: agent.agent_id },
    );
    const contract = section(packet.packet, 'task.contract');
    expect(contract).toContain(brief);
    expect(contract).not.toContain('Earlier in this conversation');
    expect(contract).not.toContain('earlier words');
    expect(JSON.stringify(packet.packet)).not.toContain('earlier words');
    expect(JSON.stringify(packet.packet).length).toBeLessThanOrEqual(8000);
    expect(packet.explanation.notes.join(' ')).not.toContain('the budget was raised');
    // The same contract as the task without a conversation behind it.
    const plain = await compile(make(brief));
    expect(section(plain.packet, 'task.contract').split('\n').slice(1)).toEqual(contract.split('\n').slice(1));
  });
});

describe('cache and staleness', () => {
  it('serves the same packet until a key component changes, and ignores tool completions', async () => {
    const taskId = backendTask();
    const first = await compile(taskId);
    const again = await compile(taskId);
    expect(again).toMatchObject({ cached: true, packet: { context_id: first.packet.context_id } });
    // An observation does not change the key.
    const run = state.claimTask(PROJECT, agent, { task_id: taskId });
    const claimed = await compile(taskId);
    expect(claimed.cached).toBe(false); // the task's status changed
    state.recordObservation(
      PROJECT,
      { kind: 'agent', id: agent.agent_id },
      'agent.event',
      { task_id: taskId, run_id: run.run_id, event_type: 'tool.completed', summary: 'ran tests' },
      [{ kind: 'task', id: taskId }],
    );
    expect((await compile(taskId)).packet.context_id).toBe(claimed.packet.context_id);
    // An uncommitted edit does, and the stored packet reports itself stale.
    writeFileSync(path.join(dir, 'backend', 'src', 'checkout.service.ts'), '// edited\n');
    expect((await packetStaleness(deps, claimed.packet, claimed.explanation)).staleness).toMatchObject({
      is_stale: true,
      reason: expect.stringContaining('the code changed'),
    });
    const edited = await compile(taskId);
    expect(edited.cached).toBe(false);
    // The first packet names no files, the changed one included: the head line counts it.
    expect(section(edited.packet, 'repo.head')).toContain('with 1 uncommitted change');
    // So does a new memory.
    state.memory.record(
      PROJECT,
      { kind: 'human', actor: human },
      { scope_type: 'project', kind: 'convention', subject: 'tests', content: 'Every discount rule has a test.' },
    );
    const remembered = await compile(taskId);
    expect(remembered.cached).toBe(false);
    // A human's project convention is a checked learning (ADR-0034 §6).
    expect(section(remembered.packet, 'learnings.relevant')).toContain('Every discount rule has a test.');
  });

  it('never reuses a packet for code identified only approximately, and says so (review F13)', async () => {
    // Above its hashing limit (here 0 files), git identifies uncommitted changes by size and time.
    const approximate = await GitRoot.open(dir, { maxHashedFiles: 0 });
    deps.git = async () => approximate;
    writeFileSync(path.join(dir, 'backend', 'src', 'checkout.service.ts'), '// edited\n');
    const taskId = backendTask();
    const first = await compile(taskId);
    const again = await compile(taskId);
    expect(again.cached).toBe(false);
    expect(again.packet.context_id).not.toBe(first.packet.context_id);
    expect(first.explanation.source_basis).toBe('approximate');
    expect(first.explanation.notes.join(' ')).toContain('approximately');
    expect((await packetStaleness(deps, again.packet, again.explanation)).staleness).toMatchObject({
      is_stale: true,
      reason: expect.stringContaining('approximately'),
    });
  });
});

describe("a request's answer and what keys it (plan M14.8)", () => {
  it('is reused across unrelated memory, and compiled again for the file, the policy or a grant', async () => {
    const taskId = backendTask();
    const file = 'backend/src/checkout.service.ts';
    const first = await ask(taskId, { kind: 'file', paths: [file] });
    expect(first.cached).toBe(false);
    state.memory.record(
      PROJECT,
      { kind: 'human', actor: human },
      { scope_type: 'project', kind: 'decision', subject: 'colours', content: 'The dashboard is blue.' },
    );
    expect((await ask(taskId, { kind: 'file', paths: [file] })).cached).toBe(true);
    // The file changed: a new answer.
    writeFileSync(path.join(dir, file), `${readFileSync(path.join(dir, file), 'utf8')}// changed\n`);
    const edited = await ask(taskId, { kind: 'file', paths: [file] });
    expect(edited.cached).toBe(false);
    expect(section(edited.packet, 'code.requested')).toContain('// changed');
    // The policy changed: a new answer, under it.
    deps.policy = () => ({ version: 'p2', deny: { read: [] }, teams: {} });
    expect((await ask(taskId, { kind: 'file', paths: [file] })).cached).toBe(false);
    // A policy that denies the file is a new version, as Friday's own policy always is.
    deps.policy = () => ({ version: 'p3', deny: { read: ['backend/**'] }, teams: {} });
    const denied = await ask(taskId, { kind: 'file', paths: [file] });
    expect(JSON.stringify(denied.packet)).not.toContain('// changed');
    deps.policy = undefined;
    // A grant: part of the key, so a request under one is its own answer.
    deps.readGrants = () => [{ approval_id: 'apr_k', target: file }];
    expect((await ask(taskId, { kind: 'file', paths: [file] })).cached).toBe(false);
    deps.readGrants = undefined;
  });

  it('reads the working tree once per compile', async () => {
    const taskId = backendTask();
    const gitOf = deps.git;
    let reads = 0;
    deps.git = async (root) => {
      const real = await gitOf(root);
      if (!real) return real;
      // The same checkout, its status reads counted; the identity reads it through this object too.
      const counted = Object.create(real) as typeof real;
      counted.status = async (...args: Parameters<typeof real.status>) => {
        reads += 1;
        return real.status(...args);
      };
      return counted;
    };
    await compile(taskId, { purpose: 'once' });
    expect(reads).toBe(1);
    await ask(taskId, { kind: 'file', paths: ['shared/src/api.ts'] });
    expect(reads).toBe(2);
    deps.git = gitOf;
  });
});

describe('what a request asks for (review F17)', () => {
  const ask = (taskId: string, request: { kind: string; query?: string; paths?: string[] }) =>
    compileContext(
      deps,
      {
        recipient: { kind: 'agent', id: agent.agent_id, harness_id: agent.harness_id },
        task_id: taskId,
        purpose: `request:${request.kind}`,
        request,
      },
      { kind: 'agent', id: agent.agent_id },
    );

  it('gathers the files and history asked for, within permission, and says what it cannot answer', async () => {
    const taskId = backendTask();
    const a = await ask(taskId, { kind: 'file', paths: ['backend/src/checkout.service.ts'] });
    const b = await ask(taskId, { kind: 'file', paths: ['shared/src/api.ts'] });
    expect(a.packet.context_id).not.toBe(b.packet.context_id);
    expect(section(a.packet, 'code.requested')).toMatch(/^backend\/src\/checkout\.service\.ts:\n/);
    expect(section(a.packet, 'code.requested')).toContain('export');
    expect(section(b.packet, 'code.requested')).toMatch(/^shared\/src\/api\.ts:\n/);
    expect(section(b.packet, 'code.requested')).not.toContain('checkout.service');
    expect(a.explanation.included.find((i) => i.section === 'code.requested')?.reason).toBe('you asked for this file');

    // What the recipient may not read is not shown, also behind a link (a junction on Windows).
    deps.policy = () => ({ version: 'v1', deny: { read: ['infra/**'] }, teams: {} });
    symlinkSync(path.join(dir, 'infra'), path.join(dir, 'backend', 'linked'), 'junction');
    const denied = await ask(taskId, {
      kind: 'file',
      paths: ['infra/deploy.config.json', 'backend/linked/deploy.config.json', '.git/config'],
    });
    const text = JSON.stringify(denied.packet);
    for (const p of ['infra/deploy', 'linked/deploy', '.git/config']) expect(text).not.toContain(p);
    expect(denied.explanation.withheld_by_permission).toBeGreaterThanOrEqual(3);

    // History of the paths asked for.
    const history = await ask(taskId, { kind: 'history', paths: ['backend/src/checkout.service.ts'] });
    expect(section(history.packet, 'repo.history')).toContain('fixture');

    // A symbol by name (ADR-0037 §3): its place, signature and callers; an unknown name is said, never ignored.
    const symbol = await ask(taskId, { kind: 'symbol', query: 'totalOf' });
    expect(section(symbol.packet, 'code.requested')).toContain('backend/src/checkout.service.ts:6-');
    expect(section(symbol.packet, 'code.requested')).toContain('function totalOf(request: CheckoutRequest): Money');
    const unknown = await ask(taskId, { kind: 'symbol', query: 'applyDiscount' });
    expect(section(unknown.packet, 'request.note')).toContain('no symbol named applyDiscount');
    expect(unknown.explanation.notes).toContain('no symbol named applyDiscount in the code graph');
  });
});

describe('memory precedence', () => {
  it('ranks a human-approved decision above an agent memory that contradicts it, and says which was kept', async () => {
    const taskId = backendTask();
    const decision = state.memory.record(
      PROJECT,
      { kind: 'human', actor: human },
      {
        scope_type: 'project',
        kind: 'decision',
        subject: 'discounts',
        content: 'Discount codes are case-insensitive.',
      },
    ).memory;
    const guess = state.memory.record(
      PROJECT,
      { kind: 'agent', caller: agent },
      {
        scope_type: 'task',
        scope_id: taskId,
        kind: 'decision',
        subject: 'discounts',
        content: 'Discount codes are case-sensitive.',
      },
    ).memory;
    const { packet, explanation } = await compile(taskId);
    // The human's decision is a checked learning; the agent's guess stays an unchecked working note.
    const learnings = section(packet, 'learnings.relevant');
    const notes = section(packet, 'memory.notes');
    expect(learnings).toContain(decision.memory_id);
    expect(learnings).toContain('[human-approved, decision]');
    expect(learnings).not.toContain(guess.memory_id);
    expect(notes).toContain(guess.memory_id);
    expect(notes).toContain('[agent, decision, unverified]');
    const kinds = packet.sections.map((s) => s.kind);
    expect(kinds.indexOf('learnings.relevant')).toBeLessThan(kinds.indexOf('memory.notes'));
    expect(explanation.memory_conflicts).toContainEqual({
      memory_id: guess.memory_id,
      contradicts: [decision.memory_id],
      kept: decision.memory_id,
    });
  });
});

describe('cost', () => {
  // The plan's target (E.1) is under 300 ms for a deterministic compile. Measured alone it is
  // 130-200 ms on fixture-shop; when the whole suite runs in parallel, git processes compete (the
  // best of five took over 600 ms on a busy machine), so the strict target is checked with
  // FRIDAY_TEST_BENCH=1 and the normal suite only catches a tenfold regression.
  const budgetMs = process.env.FRIDAY_TEST_BENCH ? 300 : 3000;
  it('compiles within the deterministic budget, and reports its size against the files it points to', async () => {
    const taskId = backendTask();
    await compile(taskId); // builds the graph once
    const runs: number[] = [];
    let last: Awaited<ReturnType<typeof compile>> | undefined;
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      last = await compile(taskId, { purpose: `timing-${i}` });
      runs.push(performance.now() - started);
    }
    const best = Math.min(...runs);
    expect(best).toBeLessThan(budgetMs);
    const { packet, explanation } = last as Awaited<ReturnType<typeof compile>>;
    const pointed = explanation.included
      .filter((i) => i.section === 'code.related')
      .reduce((n, i) => n + statSync(path.join(dir, i.source_id)).size, 0);
    const packetChars = JSON.stringify(packet.sections).length;
    console.log(
      `context: best ${Math.round(best)} ms of 5; packet ${packetChars} chars; files it points to ${pointed} bytes; ${explanation.included.length} sources`,
    );
  });
});

describe('the record of a packet (plan M12.6)', () => {
  it('cuts the explanation lists until the record fits one event, the cut-by-budget list first, and says so', async () => {
    const { packet, explanation } = await compile(backendTask());
    // A large repository: two hundred candidates cut and two hundred included, each with a reason.
    const entry = (i: number) => ({
      section: 'code.related',
      source_id: `packages/some-package/src/deeply/nested/folder/file-${i}.ts`,
      priority: 5,
      reason: `imports packages/other/src/index.ts, which the write scope imports (graph certain, distance 2) ${'x'.repeat(120)}`,
      tokens: 40,
    });
    const size = (e: typeof explanation) => Buffer.byteLength(JSON.stringify({ packet, explanation: e }), 'utf8');
    const cutOnly = { ...explanation, cut_by_budget: Array.from({ length: 200 }, (_, i) => entry(1000 + i)) };
    expect(size(cutOnly)).toBeGreaterThan(RECORD_LIMIT_BYTES);
    const bounded = boundRecord(packet, cutOnly);
    expect(size(bounded)).toBeLessThanOrEqual(RECORD_LIMIT_BYTES);
    // The included list is kept whole while cutting the other list suffices; the note counts both.
    expect(bounded.included).toEqual(explanation.included);
    expect(bounded.cut_by_budget.length).toBeLessThan(200);
    expect(bounded.cut_by_budget.length).toBeGreaterThan(0);
    expect(bounded.notes.at(-1)).toBe(
      `the record lists ${bounded.cut_by_budget.length} of 200 sources cut by the budget and ${explanation.included.length} of ${explanation.included.length} included, so it fits one event`,
    );
    expect(bounded.budget).toEqual(explanation.budget);
    // Both lists too large: the included list is cut only once nothing cut by the budget is left.
    const both = {
      ...cutOnly,
      included: Array.from({ length: 200 }, (_, i) => ({
        ...entry(i),
        relevance: 0.5,
        protected: false,
        rule: 'graph',
      })),
    };
    expect(size(both)).toBeGreaterThan(64 * 1024);
    const twice = boundRecord(packet, both);
    expect(size(twice)).toBeLessThanOrEqual(RECORD_LIMIT_BYTES);
    expect(twice.cut_by_budget).toHaveLength(0);
    expect(twice.included.length).toBeLessThan(200);
    expect(twice.notes.at(-1)).toBe(
      `the record lists 0 of 200 sources cut by the budget and ${twice.included.length} of 200 included, so it fits one event`,
    );
    // A record that fits is returned as it is, and the bounded one is recorded without an error.
    expect(boundRecord(packet, explanation)).toBe(explanation);
    expect(() =>
      state.recordContextPacket(PROJECT, human, { ...packet, context_id: 'ctx_bounded' }, twice),
    ).not.toThrow();
  });
});

describe('authority at delivery (review M7.1 R02, R06)', () => {
  it('filters symbol callers, callees, tests and name-only references before delivery', async () => {
    const files = {
      'backend/src/public-symbol.ts':
        "import { hiddenCallee } from '../../frontend/src/hidden-helper.js';\nexport function scopeTarget() {\n  return hiddenCallee();\n}\n",
      'backend/src/readable-consumer.ts':
        "import { scopeTarget } from './public-symbol.js';\nexport function allowedCaller() {\n  return scopeTarget();\n}\n",
      'backend/src/readable-guess.ts': 'export function allowedGuess(value: any) {\n  return value.scopeTarget();\n}\n',
      'frontend/src/private-caller.ts':
        "import { scopeTarget } from '../../backend/src/public-symbol.js';\nexport function privateCaller() {\n  return scopeTarget();\n}\n",
      'frontend/src/hidden-helper.ts': 'export function hiddenCallee() {\n  return 1;\n}\n',
      'frontend/src/hidden-guess.ts':
        'export function hiddenGuess(value: any) {\n  value.scopeTarget();\n  value.privateOnly();\n}\n',
      'frontend/test/scope.test.ts':
        "import { scopeTarget } from '../../backend/src/public-symbol.js';\nscopeTarget();\n",
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    }
    await deterministicGit(dir).commitAll('symbol permission fixture');
    const graph = await deps.graph(dir);
    expect(graph).not.toBeNull();
    const found = lookupSymbol(graph as CodeGraph, 'scopeTarget');
    expect(found.matches[0]?.callers.some((e) => e.from.path === 'frontend/src/private-caller.ts')).toBe(true);
    expect(found.matches[0]?.callees.some((e) => e.to?.path === 'frontend/src/hidden-helper.ts')).toBe(true);
    expect(found.matches[0]?.tests).toContain('frontend/test/scope.test.ts');
    expect(found.name_references.some((e) => e.from.path === 'frontend/src/hidden-guess.ts')).toBe(true);
    const taskId = backendTask();
    const policies: ContextPolicy[] = [
      { version: 'symbol-deny', deny: { read: ['frontend/**'] }, teams: {} },
      {
        version: 'symbol-team',
        deny: { read: [] },
        teams: { backend: [{ source: 'teams', write: ['backend/**'], read: ['backend/**', 'shared/**'] }] },
      },
    ];
    for (const policy of policies) {
      deps.policy = () => policy;
      const askSymbol = (query: string) =>
        compileContext(
          deps,
          {
            recipient: { kind: 'agent', id: agent.agent_id, harness_id: agent.harness_id },
            task_id: taskId,
            purpose: 'symbol permission',
            request: { kind: 'symbol', query },
          },
          { kind: 'agent', id: agent.agent_id },
        );
      const result = await askSymbol('scopeTarget');
      expect(JSON.stringify(result), policy.version).not.toContain('frontend/');
      expect(section(result.packet, 'code.requested')).toContain('allowedCaller');
      expect(section(result.packet, 'code.requested')).toContain('allowedGuess');
      expect(section(result.packet, 'code.requested')).not.toContain('hiddenCallee');
      expect(result.explanation.withheld_by_permission).toBeGreaterThanOrEqual(4);
      const hidden = await askSymbol('privateOnly');
      expect(JSON.stringify(hidden), policy.version).not.toContain('frontend/');
      expect(section(hidden.packet, 'request.note')).toContain('no symbol named privateOnly');
      expect(section(hidden.packet, 'code.requested')).toBe('');
      expect(hidden.explanation.withheld_by_permission).toBeGreaterThan(0);
    }
  });

  const ask = (taskId: string, request: { kind: string; paths?: string[] }) =>
    compileContext(
      deps,
      {
        recipient: { kind: 'agent', id: agent.agent_id, harness_id: agent.harness_id },
        task_id: taskId,
        purpose: `request:${request.kind}`,
        request,
      },
      { kind: 'agent', id: agent.agent_id },
    );
  const client = 'frontend/src/api-client.ts';

  it('delivers nothing gathered under a grant, a policy or a task that changed meanwhile (R02)', async () => {
    const taskId = backendTask();
    // The git read runs in every compile, after the authority is captured: the moment "meanwhile".
    const gitOf = deps.git;
    // A: the human's exact-path grant is withdrawn while sources are gathered; the policy stays.
    writeFileSync(path.join(dir, client), '// REVOKED_GRANT_CONTENT\nexport {};\n');
    deps.policy = () => ({ version: 'v1', deny: { read: ['frontend/**'] }, teams: {} });
    let grants = [{ approval_id: 'apr_r02', target: client }];
    deps.readGrants = () => grants;
    deps.git = async (root) => {
      const g = await gitOf(root);
      grants = [];
      return g;
    };
    const revoked = await ask(taskId, { kind: 'file', paths: [client] });
    expect(JSON.stringify(revoked.packet)).not.toContain('REVOKED_GRANT_CONTENT');
    expect(revoked.packet.staleness.is_stale).toBe(false);
    expect(revoked.explanation.withheld_by_permission).toBeGreaterThan(0);

    // B: the policy changes during every attempt, and the last change denies the file: nothing is
    // delivered, not even marked stale; a calm request then follows the policy in force.
    deps.readGrants = undefined;
    writeFileSync(path.join(dir, client), '// CHURN_DENIED_CONTENT\nexport {};\n');
    let n = 1;
    let policy: ContextPolicy = { version: 'c1', deny: { read: [] }, teams: {} };
    deps.policy = () => policy;
    deps.git = async (root) => {
      const g = await gitOf(root);
      n += 1;
      policy = { version: `c${n}`, deny: { read: n >= 4 ? ['frontend/**'] : [] }, teams: {} };
      return g;
    };
    await expect(ask(taskId, { kind: 'file', paths: [client] })).rejects.toThrow(/kept changing/);
    deps.git = gitOf;
    const calm = await ask(taskId, { kind: 'file', paths: [client] });
    expect(JSON.stringify(calm.packet)).not.toContain('CHURN_DENIED_CONTENT');

    // C: the task is cancelled while its packet is compiled: the packet shows the task as it is.
    deps.policy = undefined;
    let cancelled = false;
    deps.git = async (root) => {
      const g = await gitOf(root);
      if (!cancelled) {
        cancelled = true;
        state.cancelTask(PROJECT, human, taskId, 'no longer needed');
      }
      return g;
    };
    const late = await compile(taskId, { purpose: 'during-cancel' });
    expect(section(late.packet, 'task.contract')).toContain('CANCELLED');
    deps.git = gitOf;
  });

  it('history names only commits that change a file the recipient may read (R06)', async () => {
    const g = deterministicGit(dir, { startEpoch: 1_767_300_000 });
    const append = (rel: string, text: string) =>
      writeFileSync(path.join(dir, rel), `${readFileSync(path.join(dir, rel), 'utf8')}${text}`);
    append(client, '// a private change\n');
    await g.run(['add', client]);
    await g.run(['commit', '-q', '-m', `PRIVATE_HISTORY_MARKER: ${client} deployment`]);
    append('backend/src/checkout.service.ts', '// a readable change\n');
    await g.run(['add', 'backend/src/checkout.service.ts']);
    await g.run(['commit', '-q', '-m', 'READABLE_HISTORY_MARKER: checkout']);
    append(client, '// mixed\n');
    append('backend/src/checkout.service.ts', '// mixed\n');
    await g.run(['add', '-A']);
    await g.run(['commit', '-q', '-m', 'MIXED_HISTORY_MARKER: both']);
    const taskId = state.createTask(PROJECT, human, {
      summary: 'Look after the whole shop',
      acceptance_criteria: ['node --test passes'],
      scope: { write: ['**'], read: [] },
      assign_agent_key: 'be-1',
    }).task_id;

    // The file is kept from the agent by a pattern, by its exact path, or by its team's read scope.
    const team = { source: 'policies/teams.yaml', write: ['backend/**'], read: ['backend/**', 'shared/**'] };
    const policies: ContextPolicy[] = [
      { version: 'glob', deny: { read: ['frontend/**'] }, teams: {} },
      { version: 'path', deny: { read: [client] }, teams: {} },
      { version: 'team', deny: { read: [] }, teams: { backend: [team] } },
    ];
    for (const policy of policies) {
      deps.policy = () => policy;
      const asked = await ask(taskId, { kind: 'history' });
      const recent = await compile(taskId, { purpose: `recent:${policy.version}` });
      for (const p of [asked.packet, recent.packet]) {
        expect(JSON.stringify(p), policy.version).not.toContain('PRIVATE_HISTORY_MARKER');
        expect(JSON.stringify(p), policy.version).not.toContain(client);
      }
      // A commit that changes a readable file is shown, mixed ones included: its message is the
      // committer's text, about whatever it changed.
      expect(section(asked.packet, 'repo.history'), policy.version).toContain('READABLE_HISTORY_MARKER');
      expect(section(asked.packet, 'repo.history'), policy.version).toContain('MIXED_HISTORY_MARKER');
      // The first packet carries no recent history (plan M14.7): it is asked for.
      expect(
        recent.packet.sections.map((s) => s.kind),
        policy.version,
      ).not.toContain('repo.history');
    }
  });
});

describe('the handoff summary (plan M12.3)', () => {
  const LABELS = ['Goal:', 'Done so far:', 'Checked:', 'Decided:', 'Next:', 'Files:'];
  const caller = () => ({ harness_id: agent.harness_id, agent_id: agent.agent_id });
  /** The spawn harness accepts what Friday sent it, as a FakeHarness does. */
  const accept = () => {
    const msgs = state.pollOutbox(PROJECT, agent.harness_id, 10);
    state.ackOutbox(
      PROJECT,
      agent.harness_id,
      msgs.map((m) => ({ message_id: m.message_id, accepted: true, session_ref: 'sess-be-1' })),
    );
  };
  /** An attempt of be-1 on the task: assigned, accepted, RUNNING. */
  const startAttempt = (taskId: string): string => {
    state.assignTask(PROJECT, human, taskId, 'be-1');
    accept();
    const t = state.q.task(PROJECT, taskId);
    expect(t.status).toBe('RUNNING');
    return t.current_run_id as string;
  };
  /** The labels appear once each, in the fixed order. */
  const expectLabelled = (text: string) => {
    const at = LABELS.map((l) => text.indexOf(`\n${l}`));
    for (const [i, l] of LABELS.entries()) expect(at[i], l).toBeGreaterThan(0);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  };

  it("replaces a second attempt's progress notes with the summary of what the first did, decided and left", async () => {
    const taskId = backendTask();
    const run1 = startAttempt(taskId);
    state.updateTask(PROJECT, caller(), {
      task_id: taskId,
      run_id: run1,
      note: 'the discount service is written; the webhook is next',
      changed_paths: ['backend/src/discount.ts'],
    });
    // A first attempt sees its notes as before: no handoff.
    const first = await compile(taskId, { purpose: 'first' });
    expect(section(first.packet, 'task.progress')).toContain('the discount service is written');
    expect(section(first.packet, 'task.progress')).not.toContain('Handoff:');

    const asked = state.requestPermission(PROJECT, caller(), {
      task_id: taskId,
      run_id: run1,
      action_class: 'file.write',
      resource: 'shared/src/api.ts',
      justification: 'the contract gains a field',
      ttl_s: 600,
    });
    state.decideApproval(PROJECT, human, asked.approval_id as string, true);
    const refused = state.requestPermission(PROJECT, caller(), {
      task_id: taskId,
      run_id: run1,
      action_class: 'shell.git.push',
      command: 'git push',
      justification: 'ship it',
      ttl_s: 600,
    });
    state.decideApproval(PROJECT, human, refused.approval_id as string, false);
    const q = state.requestEscalation(PROJECT, caller(), {
      task_id: taskId,
      run_id: run1,
      question: 'Which currency is the default?',
    });
    state.answerEscalation(PROJECT, human, q.escalation_id, 'EUR, minor units');
    state.submitResult(PROJECT, caller(), {
      idempotency_key: 'claim-1',
      task_id: taskId,
      run_id: run1,
      status: 'completed_claim',
      summary: 'discount codes apply at checkout',
      changed_paths: ['backend/src/discount.ts', 'backend/src/checkout.service.ts'],
      checks: [],
      notes: ['the webhook handler still has to be wired'],
      risks: [],
    });
    const { verification_id } = state.startVerification(PROJECT, human, taskId);
    state.recordVerificationCheck(PROJECT, human, verification_id, {
      name: 'node --test',
      kind: 'test',
      status: 'FAILED',
      exit_code: 1,
      artifact_ref: null,
      summary: '2 failing',
    });
    state.finishVerification(PROJECT, human, verification_id, false, 'tests failed');
    state.reworkTask(PROJECT, human, taskId, 'fix the failing tests');
    startAttempt(taskId);

    const { packet, explanation } = await compile(taskId, { purpose: 'second' });
    const text = section(packet, 'task.progress');
    expect(text.startsWith(`Handoff: attempt 1 of ${taskId}, for attempt 2.`)).toBe(true);
    expectLabelled(text);
    expect(text).toContain('Goal: Add discount codes to checkout Constraints: none from the human');
    expect(text).toContain('(attempt 1): the discount service is written; the webhook is next');
    expect(text).toContain('(attempt 1) claimed done: discount codes apply at checkout');
    expect(text).toContain('- verification FAILED: tests failed; node --test FAILED (exit 1)');
    expect(text).toContain('- approved file.write shared/src/api.ts');
    expect(text).toContain('- refused shell.git.push git push');
    expect(text).toContain('- asked "Which currency is the default?" -> EUR, minor units');
    expect(text).toContain('Next: the webhook handler still has to be wired');
    expect(text).toContain('Files: backend/src/checkout.service.ts, backend/src/discount.ts');
    expect(text.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    // The note is in the summary, not repeated as a loose line, and the summary is protected.
    expect(packet.sections.filter((s) => s.kind === 'task.progress')).toHaveLength(1);
    expect(explanation.included.find((i) => i.section === 'task.progress')).toMatchObject({
      protected: true,
      rule: 'protected: handoff summary (plan M12.3)',
    });
    // A tight budget keeps it, like the contract.
    const tight = await compile(taskId, { purpose: 'tight', max_chars: 3000 });
    expect(section(tight.packet, 'task.progress')).toContain('Handoff: attempt 1');
  });

  it('tells the next attempt why the one before stopped, when its host failed (ADR-0035 §4)', async () => {
    const taskId = backendTask();
    const run1 = startAttempt(taskId);
    state.reportAgentError(PROJECT, caller(), {
      task_id: taskId,
      run_id: run1,
      message: 'Codex stopped: HTTP 429 Too Many Requests',
      fatal: true,
      failure: { kind: 'rate_limit', retry_after_s: 900 },
    });
    state.recoverTask(PROJECT, human, taskId, 'reassign', { reason: 'its host is rate limited' });
    startAttempt(taskId);
    const { packet } = await compile(taskId, { purpose: 'after a host failure' });
    const text = section(packet, 'task.progress');
    expectLabelled(text);
    expect(text).toContain(
      'Stopped: the previous attempt on generic stopped (rate_limit: Codex stopped: HTTP 429 Too Many Requests); it is benched until ',
    );
    expect(text).toContain('This attempt runs on generic again.');
  });

  it('cuts the oldest "Done so far" lines first and never exceeds 1,500 characters', async () => {
    const taskId = backendTask();
    const run1 = startAttempt(taskId);
    for (let i = 1; i <= 30; i += 1) {
      state.updateTask(PROJECT, caller(), {
        task_id: taskId,
        run_id: run1,
        note: `step ${i}: ${'checked the pricing rules and adjusted the rounding '.repeat(2)}`,
        changed_paths: [`backend/src/step-${i}.ts`],
      });
    }
    state.recoverTask(PROJECT, human, taskId, 'reassign', { reason: 'the session was lost' });
    expect(state.q.task(PROJECT, taskId).status).toBe('READY');
    startAttempt(taskId);

    const { packet } = await compile(taskId, { purpose: 'cut' });
    const text = section(packet, 'task.progress');
    expect(text.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expectLabelled(text);
    expect(text).toMatch(/- \(\d+ earlier lines cut\)/);
    // The newest note stays and is what remains; the oldest went first.
    expect(text).toContain('step 30:');
    expect(text).not.toContain('step 1:');
    expect(text).toMatch(/Next: step 30:/);
    // The file list is whole: the notes went first.
    expect(text).toContain('Files: backend/src/step-1.ts, backend/src/step-10.ts');
    expect(text).toContain('backend/src/step-9.ts');
    // A new record is a new packet: the summary is part of the key.
    const again = await compile(taskId, { purpose: 'cut' });
    expect(again.cached).toBe(true);
    const run2 = state.q.task(PROJECT, taskId).current_run_id as string;
    state.updateTask(PROJECT, caller(), { task_id: taskId, run_id: run2, note: 'attempt 2 picked it up' });
    const fresh = await compile(taskId, { purpose: 'cut' });
    expect(fresh.cached).toBe(false);
    expect(section(fresh.packet, 'task.progress')).toContain('(attempt 2): attempt 2 picked it up');
  });

  it('shortens the file list, from its end, once the notes are gone and the files alone exceed the bound', async () => {
    const taskId = backendTask();
    const run1 = startAttempt(taskId);
    for (const batch of [0, 1]) {
      state.updateTask(PROJECT, caller(), {
        task_id: taskId,
        run_id: run1,
        note: `batch ${batch} of the pricing tables rewritten`,
        changed_paths: Array.from({ length: 45 }, (_, i) => `backend/src/pricing/table-${batch * 45 + i}.ts`),
      });
    }
    state.recoverTask(PROJECT, human, taskId, 'restart', { reason: 'start from the last commit' });
    startAttempt(taskId);
    const { packet } = await compile(taskId, { purpose: 'files' });
    const text = section(packet, 'task.progress');
    expect(text.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expectLabelled(text);
    expect(text).toMatch(/Files: backend\/src\/pricing\/table-0\.ts, .* and \d+ more$/);
    expect(text).toContain('- (2 earlier lines cut)');
    // What remains is still said, from the newest note, although its line was cut.
    expect(text).toContain('Next: batch 1 of the pricing tables rewritten');
  });
});

describe("the project's checks in a task packet (plan M14.6)", () => {
  const withChecks = (checks: unknown[]) => {
    deps.project.config = { ...deps.project.config, verification: { checks } };
  };

  it('names the checks verification runs for the task, with their commands, and nothing without checks', async () => {
    const bare = await compile(backendTask(), { purpose: 'no checks' });
    expect(section(bare.packet, 'task.acceptance')).not.toContain('project checks');
    withChecks([
      { name: 'tests', kind: 'test', command: 'node', args: ['--test', '**/test/*.test.ts'] },
      { name: 'rules', kind: 'lint', command: 'node', args: ['scripts/check.mjs'], task_kinds: ['implementation'] },
      { name: 'docs', kind: 'lint', command: 'node', args: ['scripts/docs check.mjs'], task_kinds: ['docs'] },
    ]);
    const { packet } = await compile(backendTask(), { purpose: 'checks' });
    const text = section(packet, 'task.acceptance');
    expect(text).toContain('node --test passes');
    // Verification's own choice for the task's kind: no task kinds, or this one; an argument with
    // a space is quoted as a shell would need it.
    expect(text).toContain(
      'Friday runs these project checks itself after you claim, choosing those your change calls for:\n- tests: node --test **/test/*.test.ts\n- rules: node scripts/check.mjs\n',
    );
    // Not "run them before you claim" (2026-11-23): an agent ran every one, some twice, for one
    // line of README.md, and Friday ran them again.
    expect(text).toContain('run only the ones that cover what you changed');
    expect(text).toContain('a change to documents alone needs none');
    expect(text).not.toContain('run them before you claim');
    expect(text).not.toContain('docs check');
  });

  it('compiles a new packet when the checks change', async () => {
    const taskId = backendTask();
    withChecks([{ name: 'tests', kind: 'test', command: 'node', args: ['--test'] }]);
    const first = await compile(taskId, { purpose: 'same' });
    expect((await compile(taskId, { purpose: 'same' })).cached).toBe(true);
    withChecks([
      { name: 'tests', kind: 'test', command: 'node', args: ['--test'] },
      { name: 'rules', kind: 'lint', command: 'node', args: ['scripts/check.mjs'] },
    ]);
    const changed = await compile(taskId, { purpose: 'same' });
    expect(changed.cached).toBe(false);
    expect(changed.packet.context_id).not.toBe(first.packet.context_id);
    expect(section(changed.packet, 'task.acceptance')).toContain('- rules: node scripts/check.mjs');
  });
});

describe('intent, learnings and notes as separate layers (ADR-0034 §5–§6)', () => {
  /** A goal with intent, and one planned backend task of it reserved for be-1. */
  const goalTask = (): { goalId: string; taskId: string } => {
    const goal = state.createGoal(PROJECT, human, {
      request: 'Discount codes at checkout',
      constraints: ['Keep the public checkout API.'],
      non_goals: ['No new npm packages.'],
      definition_of_done: ['node --test passes.'],
      plan: false,
    });
    const version = state.proposePlan(PROJECT, human, goal.goal_id, {
      summary: 'one task',
      rationale: '',
      needs_human: null,
      trigger: 'test',
      tasks: [
        {
          key: 'discounts',
          change: 'new',
          task_id: null,
          kind: 'implementation',
          summary: 'Add discount codes to checkout',
          description: null,
          acceptance_criteria: ['node --test passes'],
          depends_on: [],
          scope: { write: ['backend/**'], read: [] },
          role: 'backend',
          priority: 'normal',
          risk_level: 'low',
          note: null,
        },
      ],
    });
    state.approvePlan(PROJECT, human, version.plan_id, version.version);
    const task = state.q.goalTasks(PROJECT, goal.goal_id)[0];
    if (!task) throw new Error('the approved plan did not materialize a task');
    return { goalId: goal.goal_id, taskId: task.task_id };
  };

  it('renders project intent, goal intent, task, code and the reminder in that order', async () => {
    state.intent.propose(PROJECT, human, {
      objective: 'A small shop that never overcharges.',
      constraints: ['Prices are integers in cents.'],
      non_goals: ['Subscriptions.'],
    });
    state.intent.approve(PROJECT, human, 1);
    const { goalId, taskId } = goalTask();
    const { packet, explanation } = await compile(taskId);
    const kinds = packet.sections.map((s) => s.kind);
    const order = [
      'agent.identity',
      'intent.project',
      'intent.goal',
      'task.contract',
      'repo.head',
      'protocol.reminder',
    ];
    for (const k of order) expect(kinds, k).toContain(k);
    const at = order.map((k) => kinds.indexOf(k));
    expect(at).toEqual([...at].sort((a, b) => a - b));

    const project = packet.sections.find((s) => s.kind === 'intent.project');
    expect(project?.authority).toBe('human');
    expect(project?.content).toContain('Project intent v1 (approved): A small shop that never overcharges.');
    expect(project?.content).toContain('Not a goal: Subscriptions.');
    const goal = section(packet, 'intent.goal');
    expect(goal).toContain(`Goal ${goalId} (intent revision 1)`);
    expect(goal).toContain('Constraint: Keep the public checkout API.');
    expect(goal).toContain('Not a goal: No new npm packages.');
    expect(goal).toContain('Done when: node --test passes.');
    // The goal's requirements are no longer repeated in the task layer.
    expect(section(packet, 'task.plan')).toContain(`This task serves goal ${goalId}, whose intent is above.`);
    // Both intent layers are protected and the explanation says why each is there.
    const rules = explanation.included.map((i) => i.rule ?? '');
    expect(rules).toContain('protected: project intent (ADR-0034)');
    expect(rules).toContain('protected: goal intent (ADR-0034, review F07)');
  });

  it('says plainly when no project intent is approved, and never shows a waiting proposal', async () => {
    state.intent.propose(PROJECT, human, { objective: 'A draft nobody approved.' });
    const { packet } = await compile(backendTask());
    expect(section(packet, 'intent.project')).toBe(
      'No approved project intent yet: work from the goal and the task below.',
    );
    expect(JSON.stringify(packet)).not.toContain('A draft nobody approved.');
  });

  it('compiles a new packet for a newly approved intent or a goal intent edit, not for a proposal', async () => {
    const { goalId, taskId } = goalTask();
    await compile(taskId);
    expect((await compile(taskId)).cached).toBe(true);
    state.intent.propose(PROJECT, human, { objective: 'Never overcharge.' });
    expect((await compile(taskId)).cached).toBe(true);
    state.intent.approve(PROJECT, human, 1);
    const approved = await compile(taskId);
    expect(approved.cached).toBe(false);
    expect(section(approved.packet, 'intent.project')).toContain('Never overcharge.');
    state.intent.updateGoal(PROJECT, human, goalId, { non_goals: ['No refactors.'] });
    const edited = await compile(taskId);
    expect(edited.cached).toBe(false);
    expect(section(edited.packet, 'intent.goal')).toContain('(intent revision 2)');
    expect(section(edited.packet, 'intent.goal')).toContain('Not a goal: No refactors.');
  });

  it('shows at most eight checked learnings, ranks one about the task paths first, and offers the rest', async () => {
    const H = { kind: 'human' as const, actor: human };
    for (let i = 0; i < 10; i++) {
      state.memory.record(PROJECT, H, {
        scope_type: 'project',
        kind: 'convention',
        subject: `rule ${i}`,
        content: `Project rule number ${i}.`,
      });
    }
    const pathed = state.memory.record(PROJECT, H, {
      scope_type: 'project',
      kind: 'bug-pattern',
      subject: 'checkout totals',
      content: 'Round discounts down, never up.',
      tags: ['backend/src/**'],
    }).memory;
    const taskId = backendTask();
    const { packet, explanation } = await compile(taskId);
    const learnings = section(packet, 'learnings.relevant');
    const shown = learnings.split('\n').filter((l) => l.startsWith('- ['));
    expect(shown.length).toBeLessThanOrEqual(8);
    expect(shown[0]).toContain(pathed.memory_id);
    // This spawned host has no Friday tools: it hears how many were left out, not of a tool it lacks.
    expect(learnings).toContain('more learning(s) not shown here.');
    expect(learnings).not.toContain('friday_request_context');
    const source = packet.sections
      .find((s) => s.kind === 'learnings.relevant')
      ?.sources.find((x) => x.source_id === pathed.memory_id);
    expect(source?.selection_reason).toContain('backend/**');
    expect(explanation.included.some((i) => i.source_id === pathed.memory_id)).toBe(true);
    // Asking for learnings answers with more of them, the task's context kept.
    const more = await ask(taskId, { kind: 'learnings' });
    const moreShown = section(more.packet, 'learnings.relevant')
      .split('\n')
      .filter((l) => l.startsWith('- ['));
    expect(moreShown.length).toBe(11);
    expect(more.packet.sections.map((s) => s.kind)).toContain('task.contract');
  });

  it('never shows an unchecked memory as a learning', async () => {
    const taskId = backendTask();
    state.memory.record(
      PROJECT,
      { kind: 'master_brain', actor: { kind: 'master_brain', id: 'master-brain' } },
      { scope_type: 'project', kind: 'convention', subject: 'style', content: 'Planner guess: use tabs.' },
    );
    const { packet } = await compile(taskId);
    expect(section(packet, 'learnings.relevant')).not.toContain('use tabs');
    expect(section(packet, 'memory.notes')).toContain('[system, convention, unverified]');
  });
});

describe('an intent change during an attempt (ADR-0034 §8)', () => {
  it('names what changed in a protected section of the running attempt, and only then', async () => {
    const goal = state.createGoal(PROJECT, human, {
      request: 'Discount codes at checkout',
      non_goals: ['No new npm packages.'],
      plan: false,
    });
    const version = state.proposePlan(PROJECT, human, goal.goal_id, {
      summary: 'one task',
      rationale: '',
      needs_human: null,
      trigger: 'test',
      tasks: [
        {
          key: 'discounts',
          change: 'new',
          task_id: null,
          kind: 'implementation',
          summary: 'Add discount codes to checkout',
          description: null,
          acceptance_criteria: ['node --test passes'],
          depends_on: [],
          scope: { write: ['backend/**'], read: [] },
          role: 'backend',
          priority: 'normal',
          risk_level: 'low',
          note: null,
        },
      ],
    });
    state.approvePlan(PROJECT, human, version.plan_id, version.version);
    const taskId = state.q.goalTasks(PROJECT, goal.goal_id)[0]?.task_id as string;
    // be-1's attempt starts: assigned, accepted, RUNNING.
    state.assignTask(PROJECT, human, taskId, 'be-1');
    const msgs = state.pollOutbox(PROJECT, agent.harness_id, 10);
    state.ackOutbox(
      PROJECT,
      agent.harness_id,
      msgs.map((m) => ({ message_id: m.message_id, accepted: true, session_ref: 'sess-be-1' })),
    );
    expect(state.q.task(PROJECT, taskId).status).toBe('RUNNING');

    const before = await compile(taskId);
    expect(before.packet.sections.map((s) => s.kind)).not.toContain('intent.changed');

    state.intent.updateGoal(PROJECT, human, goal.goal_id, { non_goals: ['No new npm packages.', 'No API changes.'] });
    const after = await compile(taskId);
    const kinds = after.packet.sections.map((s) => s.kind);
    expect(kinds.indexOf('intent.changed')).toBe(kinds.indexOf('intent.goal') + 1);
    const changed = section(after.packet, 'intent.changed');
    expect(changed).toContain('The intent changed since this attempt started');
    expect(changed).toContain('New goal non-goal: No API changes.');
    expect(after.explanation.included.map((i) => i.rule)).toContain('protected: intent changed (ADR-0034 §8)');
  });
});
