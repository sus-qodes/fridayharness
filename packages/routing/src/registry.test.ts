import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadModelCatalog, mergeModels, modelCostClass, plannerLocalModel } from './registry.js';
import {
  canonicalRole,
  generatedRegistryView,
  ROLE_REGISTRY_SOURCE,
  type RoleCandidateRequirements,
  type RoleRegistry,
  type RoleRegistryCandidate,
  roleRegistryRoles,
  validateRoleRegistry,
  withProjectRoleCandidates,
} from './role-registry.js';
import { parseRoleDecision } from './roles.js';

describe("the Master Brain's local model in the registry (plan M12.1)", () => {
  it('is listed as a local model with no harness vendor when the planner is a local server', () => {
    const models = mergeModels(loadModelCatalog().models, [], { provider: 'local', model: 'qwen2.5:7b' });
    expect(models.find((m) => m.id === 'qwen2.5:7b')).toMatchObject({
      provider: 'local',
      local: true,
      vendors: [],
      source: 'project',
      price: null,
    });
  });

  it('is not listed for other providers, for a model still unset, or when the project already lists that id', () => {
    const seed = loadModelCatalog().models;
    expect(mergeModels(seed, [], { provider: 'anthropic', model: 'claude-opus-5-5' })).toHaveLength(seed.length);
    expect(mergeModels(seed, [], { provider: 'local', model: 'auto' })).toHaveLength(seed.length);
    expect(mergeModels(seed, [], null)).toHaveLength(seed.length);
    expect(plannerLocalModel(undefined)).toBeNull();
    const own = mergeModels(seed, [{ id: 'qwen2.5:7b', provider: 'ollama', local: true, vendors: ['october'] }], {
      provider: 'local',
      model: 'qwen2.5:7b',
    });
    expect(own.filter((m) => m.id === 'qwen2.5:7b')).toHaveLength(1);
    expect(own.find((m) => m.id === 'qwen2.5:7b')).toMatchObject({ provider: 'ollama', vendors: ['october'] });
  });
});

describe('cost classes in the registry (plan M13.3)', () => {
  it('records Haiku as cheap, a local model as free and anything else as standard', () => {
    const models = mergeModels(loadModelCatalog().models, [{ id: 'qwen-coder', local: true }], null);
    const of = (id: string) => modelCostClass(models.find((m) => m.id === id));
    expect(of('claude-haiku-5-5')).toBe('cheap');
    expect(of('qwen-coder')).toBe('free');
    expect(of('claude-opus-5-5')).toBe('standard');
    expect(modelCostClass(undefined)).toBe('standard');
    // A project's record says its own class.
    const own = mergeModels(
      loadModelCatalog().models,
      [{ id: 'gpt-5.6-luna', vendors: ['codex'], cost_class: 'cheap' }],
      null,
    );
    expect(modelCostClass(own.find((m) => m.id === 'gpt-5.6-luna'))).toBe('cheap');
  });
});

function withImplementationCandidate(candidate: RoleRegistryCandidate): RoleRegistry {
  const definition = ROLE_REGISTRY_SOURCE.roles.backend_engineer;
  if (!definition) throw new Error('backend_engineer role missing');
  return {
    ...ROLE_REGISTRY_SOURCE,
    roles: {
      ...ROLE_REGISTRY_SOURCE.roles,
      backend_engineer: { ...definition, candidates: [candidate] },
    },
  };
}

describe('the static role registry', () => {
  it('covers the handoff roles, canonical aliases and declared requirements', () => {
    const models = loadModelCatalog().models;
    validateRoleRegistry(ROLE_REGISTRY_SOURCE, models);
    expect(Object.keys(ROLE_REGISTRY_SOURCE.roles)).toEqual([
      'decision_router',
      'system_architect',
      'backend_engineer',
      'frontend_engineer',
      'qa_and_debugging',
      'devops_and_terminal',
      'code_reviewer_and_security',
    ]);
    // The owner's ranking (handoff §5), in the owner's order, with the handoff's harnesses.
    const order = (role: string) =>
      ROLE_REGISTRY_SOURCE.roles[role]?.candidates.map((c) => [c.rank, c.model, c.harness, c.declared_dispatchable]);
    expect(order('backend_engineer')).toEqual([
      [1, 'claude-sonnet-5-5', 'claude-code', true],
      [2, 'claude-opus-5-5', 'cursor', true],
      [3, 'deepseek-flash', 'deepseek', false],
      [4, 'openai/gpt-6.1-sol', 'codex', true],
      [5, 'z-ai/glm-5.3', 'opencode', true],
      [6, 'antigravity-default', 'antigravity', true],
    ]);
    expect(order('frontend_engineer')).toEqual([
      [1, 'gemini-4-argon', 'cursor', true],
      [2, 'claude-sonnet-5-5', 'cursor', true],
      [3, 'gemini-4-argon', 'gemini', true],
      [4, 'claude-opus-5-5', 'claude-code', true],
      [5, 'openai/gpt-6.1-sol', 'codex', true],
      [6, 'antigravity-default', 'antigravity', true],
    ]);
    // Every agent Friday can start, and the one a person attaches, has a place in every working
    // role (2026-11-17): a kind of work no connected agent may take waits for good.
    for (const [role, definition] of Object.entries(ROLE_REGISTRY_SOURCE.roles)) {
      if (role === 'decision_router') continue;
      for (const host of ['claude-code', 'codex', 'antigravity']) {
        expect(
          definition.candidates.some((c) => c.harness === host && c.declared_dispatchable),
          `${role} on ${host}`,
        ).toBe(true);
      }
    }
    // Codex's two added entries stand after the ranked ones and claim neither a cost nor a benchmark.
    for (const role of ['frontend_engineer', 'code_reviewer_and_security']) {
      const added = ROLE_REGISTRY_SOURCE.roles[role]?.candidates.find((c) => c.harness === 'codex');
      expect(added, role).toMatchObject({ rank: 5, cost: null, benchmark: null, last_checked: '2026-11-17' });
    }
    // The current top model, not the one it replaced, which costs more.
    expect(order('system_architect')?.[1]).toEqual([2, 'claude-fable-5-2', 'claude-code', true]);
    expect(models.find((m) => m.id === 'claude-fable-5-2')).toMatchObject({
      context_tokens: 1_000_000,
      price: { input: 8, output: 40 },
      vendors: ['claude-code'],
    });
    expect(models.find((m) => m.id === 'claude-haiku-5-5')?.context_tokens).toBe(1_000_000);
    // Antigravity (the owner's addition of 2026-11-16) is last in every working role, so it reorders
    // nothing, and it classifies nothing: the decision router has no entry for it. No cost or
    // benchmark is claimed for it.
    for (const [role, definition] of Object.entries(ROLE_REGISTRY_SOURCE.roles)) {
      const ag = definition.candidates.filter((c) => c.harness === 'antigravity');
      if (role === 'decision_router') {
        expect(ag, role).toEqual([]);
        continue;
      }
      expect(ag, role).toHaveLength(1);
      expect(definition.candidates.at(-1), role).toMatchObject({
        harness: 'antigravity',
        // "Antigravity's own choice" (2026-12-03): Google renames Antigravity's models.
        model: 'antigravity-default',
        rank: definition.candidates.length,
        declared_dispatchable: true,
        last_checked: '2026-12-03',
        cost: null,
        benchmark: null,
      });
    }
    expect(models.find((m) => m.id === 'gemini-3.8-flash')?.vendors).toEqual(['gemini']);
    expect(models.find((m) => m.id === 'antigravity-default')?.vendors).toEqual(['antigravity']);
    expect(order('devops_and_terminal')?.[0]).toEqual([1, 'gemini-3.8-flash', 'gemini', true]);
    expect(ROLE_REGISTRY_SOURCE.roles.backend_engineer?.candidates[0]).toMatchObject({
      rank: 1,
      model: 'claude-sonnet-5-5',
      harness: 'claude-code',
      declared_dispatchable: true,
      requirements: {
        mcp_required: true,
        auth_required: true,
        host_verified: true,
        model_verified: true,
        mcp_verified: true,
      },
      last_checked: '2026-10-21',
      cost: { source: 'Friday registry cost table (2026-10-21)', observed_at: '2026-10-21' },
      benchmark: null,
    });
    // DeepSeek Harness has no adapter yet: it keeps its rank and is not dispatchable.
    expect(ROLE_REGISTRY_SOURCE.roles.backend_engineer?.candidates[2]).toMatchObject({
      declared_dispatchable: false,
      reason_if_unavailable: 'adapter_not_implemented',
    });
    expect(ROLE_REGISTRY_SOURCE.roles.decision_router?.candidates[0]).toMatchObject({
      requirements: { mcp_required: false, mcp_verified: false },
    });
    expect(canonicalRole('backend')).toBe('backend_engineer');
    expect(canonicalRole('frontend')).toBe('frontend_engineer');
    expect(canonicalRole('architect')).toBe('system_architect');
    expect(canonicalRole('QA')).toBe('qa_and_debugging');
    expect(canonicalRole('security')).toBe('code_reviewer_and_security');
    expect(canonicalRole('review')).toBe('code_reviewer_and_security');
    // Friday's own task kinds use the owner's rankings (2026-10-21).
    expect(canonicalRole('implementation')).toBe('backend_engineer');
    expect(canonicalRole('docs')).toBe('backend_engineer');
    expect(canonicalRole('documentation')).toBe('backend_engineer');
    expect(canonicalRole('research')).toBe('system_architect');
    expect(canonicalRole('chore')).toBe('devops_and_terminal');
    expect(canonicalRole('designer')).toBeNull();
    // Decision output uses canonical names; aliases are input spellings.
    expect(roleRegistryRoles()).toContain('qa_and_debugging');
    expect(roleRegistryRoles()).not.toContain('qa');
    expect(roleRegistryRoles()).not.toContain('review');
  });

  it('is generated exactly into friday_registry.json (drift check)', () => {
    const committed = readFileSync(new URL('../friday_registry.json', import.meta.url), 'utf8');
    expect(committed).toBe(generatedRegistryView());
  });

  it('lets a project append candidates to a declared role, with omitted ranks after Friday’s', () => {
    const extended = withProjectRoleCandidates(ROLE_REGISTRY_SOURCE, {
      backend: [{ model: 'local-coder', harness: 'generic' }],
    });
    expect(extended.roles.backend_engineer?.candidates.at(-1)).toEqual({
      rank: 7,
      model: 'local-coder',
      harness: 'generic',
      declared_dispatchable: true,
      reason_if_unavailable: null,
      requirements: {
        mcp_required: false,
        auth_required: false,
        host_verified: true,
        model_verified: true,
        mcp_verified: false,
      },
      last_checked: null,
      cost: null,
      benchmark: null,
    });
    validateRoleRegistry(
      extended,
      mergeModels(loadModelCatalog().models, [{ id: 'local-coder', local: true, vendors: ['generic'] }], null),
    );
    expect(() => withProjectRoleCandidates(ROLE_REGISTRY_SOURCE, { designer: [] })).toThrow(/unknown role/);
    expect(() =>
      withProjectRoleCandidates(ROLE_REGISTRY_SOURCE, {
        designer: [{ model: 'local-coder', harness: 'generic' }],
      }),
    ).toThrow(/unknown role/);
    expect(() =>
      validateRoleRegistry(
        withProjectRoleCandidates(ROLE_REGISTRY_SOURCE, {
          backend_engineer: [{ rank: 1, model: 'local-coder', harness: 'generic' }],
        }),
        loadModelCatalog().models,
      ),
    ).toThrow(/duplicate candidate ranks/);
  });
});

describe('static registry validation', () => {
  const first = ROLE_REGISTRY_SOURCE.roles.backend_engineer?.candidates[0];
  if (!first) throw new Error('backend_engineer candidate missing');

  it('rejects dispatchable candidates with an unknown model, harness or missing requirements', () => {
    expect(() =>
      validateRoleRegistry(
        withImplementationCandidate({ ...first, model: 'not-in-the-guide' }),
        loadModelCatalog().models,
      ),
    ).toThrow(/unknown model/);
    expect(() =>
      validateRoleRegistry(
        withImplementationCandidate({ ...first, harness: 'future-harness' }),
        loadModelCatalog().models,
      ),
    ).toThrow(/unknown harness/);
    expect(() =>
      validateRoleRegistry(
        withImplementationCandidate({
          ...first,
          requirements: undefined as unknown as RoleCandidateRequirements,
        }),
        loadModelCatalog().models,
      ),
    ).toThrow(/without complete dispatch requirements/);
    // An unknown future harness is allowed only while the candidate is declared non-dispatchable.
    validateRoleRegistry(
      withImplementationCandidate({
        ...first,
        harness: 'future-harness',
        declared_dispatchable: false,
        reason_if_unavailable: 'adapter_not_verified',
      }),
      loadModelCatalog().models,
    );
  });

  it('rejects aliases that collide by case, empty roles and missing unavailability reasons', () => {
    expect(() =>
      validateRoleRegistry(
        { ...ROLE_REGISTRY_SOURCE, aliases: { ...ROLE_REGISTRY_SOURCE.aliases, Backend: 'backend_engineer' } },
        loadModelCatalog().models,
      ),
    ).toThrow(/collides/);
    const qa = ROLE_REGISTRY_SOURCE.roles.qa_and_debugging;
    if (!qa) throw new Error('qa_and_debugging role missing');
    expect(() =>
      validateRoleRegistry(
        {
          ...ROLE_REGISTRY_SOURCE,
          roles: { ...ROLE_REGISTRY_SOURCE.roles, qa_and_debugging: { ...qa, candidates: [] } },
        },
        loadModelCatalog().models,
      ),
    ).toThrow(/no candidates/);
    expect(() =>
      validateRoleRegistry(
        withImplementationCandidate({
          ...first,
          declared_dispatchable: false,
          reason_if_unavailable: null,
        }),
        loadModelCatalog().models,
      ),
    ).toThrow(/without a reason/);
  });

  it('rejects invalid provenance and contradictions between MCP requirements', () => {
    expect(() =>
      validateRoleRegistry(
        withImplementationCandidate({ ...first, last_checked: 'yesterday' }),
        loadModelCatalog().models,
      ),
    ).toThrow(/last_checked/);
    expect(() =>
      validateRoleRegistry(
        withImplementationCandidate({ ...first, cost: { source: '', observed_at: '2026-10-20' } }),
        loadModelCatalog().models,
      ),
    ).toThrow(/cost provenance/);
    expect(() =>
      validateRoleRegistry(
        withImplementationCandidate({
          ...first,
          benchmark: { source: 'a benchmark', metric: 'pass@1', value: 0.8, measured_at: '2026-10-20', samples: 0 },
        }),
        loadModelCatalog().models,
      ),
    ).toThrow(/benchmark provenance/);
    expect(() =>
      validateRoleRegistry(
        withImplementationCandidate({
          ...first,
          requirements: { ...first.requirements, mcp_required: false, mcp_verified: true },
        }),
        loadModelCatalog().models,
      ),
    ).toThrow(/requires MCP verification but not MCP/);
  });
});

describe('decision-model role output', () => {
  it('rewrites positional and role-name dependency labels to the keys a split uses (review 2026-10-22 R6)', () => {
    const roles = new Set(['implementation', 'qa_and_debugging', 'code_reviewer_and_security']);
    const parsed = parseRoleDecision(
      {
        status: 'classified',
        roles: [
          { role: 'implementation', task_summary: 'make the change', depends_on: [], confidence: 0.9 },
          { role: 'qa_and_debugging', task_summary: 'run the checks', depends_on: ['role-1'], confidence: 0.9 },
          { role: 'implementation', task_summary: 'fix what failed', depends_on: ['role-2'], confidence: 0.9 },
          {
            role: 'code_reviewer_and_security',
            task_summary: 'review',
            depends_on: ['implementation', 'role-3'],
            confidence: 0.9,
          },
        ],
        assumptions: [],
      },
      roles,
    );
    expect(parsed.status === 'classified' && parsed.roles.map((r) => r.depends_on)).toEqual([
      [],
      ['implementation'],
      ['qa_and_debugging'],
      ['implementation', 'implementation-2'],
    ]);
  });

  it('accepts a known multi-role DAG and rejects unsupported or cyclic output', () => {
    const roles = new Set(['implementation', 'qa_and_debugging', 'code_reviewer_and_security']);
    expect(
      parseRoleDecision(
        {
          status: 'classified',
          roles: [
            { role: 'implementation', task_summary: 'make the change', depends_on: [], confidence: 0.92 },
            {
              role: 'qa_and_debugging',
              task_summary: 'run the checks',
              depends_on: ['implementation'],
              confidence: 0.88,
            },
          ],
          assumptions: [],
        },
        roles,
      ),
    ).toMatchObject({ status: 'classified', roles: [{ role: 'implementation' }, { role: 'qa_and_debugging' }] });
    expect(() =>
      parseRoleDecision(
        {
          status: 'classified',
          roles: [{ role: 'unknown', task_summary: 'bad', depends_on: [], confidence: 0.5 }],
          assumptions: [],
        },
        roles,
      ),
    ).toThrow(/unsupported role/);
    expect(() =>
      parseRoleDecision(
        {
          status: 'classified',
          roles: [
            { role: 'implementation', task_summary: 'a', depends_on: ['qa_and_debugging'], confidence: 0.5 },
            { role: 'qa_and_debugging', task_summary: 'b', depends_on: ['implementation'], confidence: 0.5 },
          ],
          assumptions: [],
        },
        roles,
      ),
    ).toThrow(/cycle/);
  });
});
