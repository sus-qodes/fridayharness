/**
 * Static role-registry dispatch (ADR-0031's 2026-10-21 amendment): pins and hard constraints come
 * first, registry rank is the only dispatch authority, and unresolved or proposed roles never guess.
 */
import { describe, expect, it } from 'vitest';
import {
  applicablePins,
  assessReadiness,
  type BenchmarkResult,
  brainCatalog,
  DEFAULT_ROUTING,
  decideRoute,
  loadModelCatalog,
  mergeModels,
  plainWorkerReason,
  previewWorkerRoutes,
  quotaFallback,
  quotaPool,
  type ReadinessEvidence,
  ROLE_REGISTRY_SOURCE,
  type RouteInput,
  type RoutingDecision,
  type RoutingPin,
  recommendedBrain,
  type WorkerFallbackChoice,
  withBenchmarkResults,
  withProjectRoleCandidates,
} from './index.js';

const catalog = loadModelCatalog();
const base = (extra: Partial<RouteInput> = {}): RouteInput => ({
  task: {
    task_id: 'task_1',
    kind: 'implementation',
    role: 'backend',
    summary: 'Fix the checkout calculation',
    risk_level: 'low',
    scope: { write: ['src/checkout.ts'], read: [] },
  },
  vendor: 'claude-code',
  harness_models: null,
  model_control: 'none',
  models: catalog.models,
  settings: DEFAULT_ROUTING,
  pins: [],
  role_registry: ROLE_REGISTRY_SOURCE,
  ...extra,
});
const pin = (p: Partial<RoutingPin>): RoutingPin => ({
  pin_id: 'pin_1',
  scope: 'project',
  target: null,
  model: null,
  sensitive: false,
  needs_vision: false,
  until: null,
  source: 'human:local-user',
  note: null,
  ...p,
});

describe('the model catalog', () => {
  it('ships Friday priors and merges a project model without losing provenance', () => {
    const ids = catalog.models.map((m) => m.id);
    expect(ids).toEqual(
      expect.arrayContaining(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-5.6-luna']),
    );
    expect(catalog.models.every((m) => m.source === 'seed')).toBe(true);
    const merged = mergeModels(catalog.models, [{ id: 'local-coder', vendors: ['october'], local: true }]);
    expect(merged.find((m) => m.id === 'local-coder')).toMatchObject({ local: true, source: 'project' });
  });
});

describe('decideRoute', () => {
  it("gives a task the effort its person chose for it, ahead of the saved preference and of Friday's own rule", () => {
    const input = base({
      model_control: 'set',
      effort_control: 'task',
      personalPreference: () => ({ model: null, effort: 'high' }),
    });
    expect(decideRoute({ ...input, chosen_effort: 'low' })).toMatchObject({
      effort: 'low',
      effort_reason: 'chosen for this task',
      blocked: false,
    });
    // No saved preference, and a task of no role: the choice still holds.
    const { personalPreference: _saved, ...plain } = input;
    expect(decideRoute({ ...plain, chosen_effort: 'high' })).toMatchObject({ effort: 'high' });
    expect(decideRoute({ ...plain, chosen_effort: 'high', task: { ...plain.task, kind: 'research' } })).toMatchObject({
      effort: 'high',
      effort_reason: 'chosen for this task',
    });
    // Nothing chosen: as before.
    expect(decideRoute({ ...input, chosen_effort: null })).toMatchObject({
      effort: 'high',
      effort_reason: 'personal effort preference',
    });
    // A host that sets its own effort is not told one.
    expect(decideRoute({ ...plain, chosen_effort: 'high', model_control: 'none' }).effort).toBeNull();
  });

  it('uses independent personal model and effort preferences ahead of project pins', () => {
    const input = base({
      model_control: 'set',
      effort_control: 'task',
      pins: [pin({ model: 'claude-opus-5-5' })],
      personalPreference: () => ({ model: 'claude-sonnet-5-5', effort: 'high' }),
    });
    expect(decideRoute(input)).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high', blocked: false });
    expect(
      decideRoute({ ...input, pins: [pin({ scope: 'task', target: 'task_1', model: 'claude-haiku-5-5' })] }),
    ).toMatchObject({ model: 'claude-haiku-5-5', effort: 'high' });
    expect(decideRoute({ ...input, model_control: 'none', observed_model: 'claude-sonnet-5-5' })).toMatchObject({
      model: 'claude-sonnet-5-5',
      effort: null,
      binding: false,
    });
    expect(decideRoute({ ...input, model_control: 'none' })).toMatchObject({ blocked: true, model: null });
    expect(decideRoute({ ...input, personalPreference: () => ({ model: 'unavailable', effort: null }) })).toMatchObject(
      { blocked: true },
    );
    expect(decideRoute({ ...input, personalPreference: () => ({ model: null, effort: 'low' }) })).toMatchObject({
      model: 'claude-opus-5-5',
      effort: 'low',
    });
  });

  it('uses comparable task-role evidence and keeps architecture and review on their own roles', () => {
    const evidence: BenchmarkResult[] = [
      {
        source: 'swe-bench-live',
        model: 'Claude Sonnet 5.5',
        harness: 'claude-code',
        effort: 'low',
        category: 'tsjs',
        metric: 'resolved_rate',
        value: 0.4,
        lower: 0.35,
        upper: 0.46,
        samples: 500,
        rank: null,
        measured_at: '2026-11-23',
      },
      {
        source: 'swe-bench-live',
        model: 'GPT-6.1-Sol',
        harness: 'codex',
        effort: 'low',
        category: 'tsjs',
        metric: 'resolved_rate',
        value: 0.8,
        lower: 0.74,
        upper: 0.85,
        samples: 500,
        rank: null,
        measured_at: '2026-11-23',
      },
      {
        source: 'arena-code',
        model: 'Claude Opus 5.5',
        harness: null,
        effort: 'high',
        category: 'code',
        metric: 'index_score',
        value: 1500,
        lower: 1480,
        upper: 1520,
        samples: 500,
        rank: 1,
        measured_at: '2026-11-23',
      },
    ];
    const role_registry = withBenchmarkResults(ROLE_REGISTRY_SOURCE, evidence, 'fixture');
    const input = base({ vendor: null, role_registry });
    expect(decideRoute(input)).toMatchObject({
      model: 'openai/gpt-6.1-sol',
      selected_rank: 1,
      effort: 'low',
      registry_version: 'fixture',
    });
    expect(decideRoute({ ...input, task: { ...input.task, risk_level: 'medium' } })).toMatchObject({
      model: 'claude-sonnet-5-5',
      effort: 'medium',
    });
    expect(decideRoute({ ...input, task: { ...input.task, kind: 'research', role: 'architecture' } })).toMatchObject({
      model: 'claude-opus-5-5',
      task_class: 'system_architect',
      effort: 'high',
    });
    expect(decideRoute({ ...input, task: { ...input.task, kind: 'review', role: 'review' } })).toMatchObject({
      model: 'claude-opus-5-5',
      task_class: 'code_reviewer_and_security',
      effort: 'medium',
    });
    expect(role_registry.roles.system_architect?.candidates.every((candidate) => !candidate.benchmark_results)).toBe(
      true,
    );
    expect(
      role_registry.roles.code_reviewer_and_security?.candidates.every((candidate) => !candidate.benchmark_results),
    ).toBe(true);
    expect(
      decideRoute({ ...input, vendor: 'antigravity', task: { ...input.task, kind: 'review', role: 'review' } }),
    ).toMatchObject({ binding: false, effort: null });
  });

  it('uses static role rank for production dispatch and records the host-failure fallback', () => {
    const d = decideRoute(base());
    expect(d).toMatchObject({
      mode: 'registry',
      model: 'claude-sonnet-5-5',
      source: 'registry',
      task_class: 'backend_engineer',
      role: 'backend_engineer',
      role_source: 'task',
      selected_rank: 1,
      selected_harness: 'claude-code',
      failover_policy: 'host_failure',
      binding: false,
    });
    expect(d.reason_codes).toContain('registry.rank');
    expect(d.candidates[0]).toMatchObject({ model: 'claude-sonnet-5-5', score: 1, fit: 1, samples: 0 });
    // Claude Code holds no other backend rank: after it, only a human.
    expect(d.fallback_chain).toEqual([{ model: null, reason: 'human' }]);
    // A host that can run more of the role's models falls back to the next rank it can run.
    const generic = decideRoute(base({ vendor: 'generic', harness_models: ['claude-opus-5-5', 'claude-sonnet-5-5'] }));
    expect(generic.fallback_chain).toEqual([
      { model: 'claude-opus-5-5', reason: 'registry.rank.next' },
      { model: null, reason: 'human' },
    ]);
  });

  it('resolves an unroled task deterministically, but blocks an unsupported or undeterminable role', () => {
    expect(decideRoute(base({ task: { ...base().task, role: null } }))).toMatchObject({
      blocked: false,
      role: 'implementation',
      role_source: 'kind_fallback',
      model: 'claude-sonnet-5-5',
    });
    expect(decideRoute(base({ task: { ...base().task, role: 'designer' } }))).toMatchObject({
      blocked: true,
      reason_codes: ['role.unsupported'],
    });
    expect(
      decideRoute(
        base({
          task: { ...base().task, kind: 'analysis', role: null, scope: { write: [], read: [] } },
        }),
      ),
    ).toMatchObject({ blocked: true, reason_codes: ['role.missing'] });
  });

  it('uses scope paths for an unknown kind whose paths point at one role', () => {
    const docs = decideRoute(
      base({
        task: {
          ...base().task,
          kind: 'analysis',
          role: null,
          scope: { write: ['docs/routing-guide.md'], read: [] },
        },
      }),
    );
    expect(docs).toMatchObject({
      blocked: false,
      role: 'docs',
      role_source: 'path_fallback',
      model: 'claude-sonnet-5-5',
    });
    expect(docs.reason_codes).toContain('role.path_fallback');
    const source = decideRoute(
      base({
        task: { ...base().task, kind: 'analysis', role: null, scope: { write: ['src/**'], read: [] } },
      }),
    );
    expect(source).toMatchObject({ role: 'implementation', role_source: 'path_fallback', model: 'claude-sonnet-5-5' });
  });

  it('blocks a persisted proposed DAG or a blocked role resolution instead of guessing', () => {
    const proposed = decideRoute(
      base({
        task: {
          ...base().task,
          role: null,
          role_source: 'decision_model',
          role_confidence: 0.85,
          role_decision_id: 'rdec_00000000000000000000000001',
          role_intent_version: 'ri1_0000000000000000',
          role_registry_version: ROLE_REGISTRY_SOURCE.version,
        },
      }),
    );
    expect(proposed).toMatchObject({
      blocked: true,
      role: null,
      role_source: 'decision_model',
      role_proposed: true,
      role_confidence: 0.85,
      role_decision_id: 'rdec_00000000000000000000000001',
      role_intent_version: 'ri1_0000000000000000',
      model: null,
      failover_policy: 'none',
    });
    expect(proposed.reason_codes).toContain('role.proposed_dag');
    const blocked = decideRoute(
      base({
        task: {
          ...base().task,
          role: null,
          role_source: 'missing',
          role_decision_id: 'rdec_00000000000000000000000002',
        },
      }),
    );
    expect(blocked).toMatchObject({ blocked: true, role: null, role_source: 'missing', model: null });
    expect(blocked.reason_codes).toContain('role.classification_required');
    // A pinned model is no approval of a split or a substitute for a role (review 2026-10-22 R3).
    for (const [role_source, code] of [
      ['decision_model', 'role.proposed_dag'],
      ['missing', 'role.classification_required'],
    ] as const) {
      const pinnedToo = decideRoute(
        base({
          pins: [pin({ model: 'claude-sonnet-5-5' })],
          task: {
            ...base().task,
            role: null,
            role_source,
            role_decision_id: 'rdec_00000000000000000000000003',
          },
        }),
      );
      expect(pinnedToo).toMatchObject({ blocked: true, role: null, model: null, source: 'none' });
      expect(pinnedToo.reason_codes).toContain(code);
      expect(pinnedToo.reason_codes).not.toContain('pin');
    }
  });

  it('applies a role pin to the resolved fallback role', () => {
    const d = decideRoute(
      base({
        task: { ...base().task, role: null },
        pins: [pin({ scope: 'role', target: 'implementation', model: 'claude-haiku-5-5' })],
      }),
    );
    expect(d).toMatchObject({ model: 'claude-haiku-5-5', source: 'pin', role: 'implementation' });
  });

  it('lets a project append the only local candidate for a role without displacing Friday ranks', () => {
    const models = mergeModels(catalog.models, [{ id: 'local-coder', local: true, vendors: ['generic'] }], null);
    const roleRegistry = withProjectRoleCandidates(ROLE_REGISTRY_SOURCE, {
      implementation: [{ model: 'local-coder', harness: 'generic' }],
    });
    const d = decideRoute(
      base({
        role_registry: roleRegistry,
        models,
        settings: { ...DEFAULT_ROUTING, must_use_local: true },
        vendor: 'generic',
        harness_models: ['local-coder'],
        model_control: 'set',
        task: { ...base().task, role: null },
      }),
    );
    expect(d).toMatchObject({
      model: 'local-coder',
      source: 'registry',
      role: 'implementation',
      role_source: 'kind_fallback',
      selected_harness: 'generic',
      binding: true,
    });
    expect(d.selected_rank).toBeGreaterThan(1);
  });

  it('applies a validated decision-model role only after the deterministic fallback', () => {
    const deterministic = decideRoute(
      base({
        resolved_role: 'review',
        task: { ...base().task, role: null },
      }),
    );
    expect(deterministic).toMatchObject({ role: 'implementation', role_source: 'kind_fallback' });
    const d = decideRoute(
      base({
        resolved_role: 'review',
        task: { ...base().task, kind: 'analysis', role: null, scope: { write: [], read: [] } },
      }),
    );
    expect(d).toMatchObject({
      role: 'code_reviewer_and_security',
      role_source: 'decision_model',
      model: 'claude-opus-5-5',
    });
  });

  it('keeps pins ahead of the static registry and excludes candidates for another harness', () => {
    const d = decideRoute(base({ model_control: 'set', pins: [pin({ model: 'claude-haiku-5-5' })] }));
    expect(d).toMatchObject({ model: 'claude-haiku-5-5', source: 'pin', binding: true, pin_id: 'pin_1' });
    const codex = decideRoute(base({ vendor: 'codex', model_control: 'set' }));
    expect(codex).toMatchObject({ model: 'openai/gpt-6.1-sol', selected_rank: 4, source: 'registry' });
    expect(codex.excluded).toContainEqual({ model: 'claude-sonnet-5-5', reason: 'registry.harness.claude-code' });
    // A host the owner's ranking does not list for a role gets none of its work; its place in other
    // roles is unchanged (Gemini CLI is first for DevOps).
    const gemini = decideRoute(base({ vendor: 'gemini' }));
    expect(gemini).toMatchObject({ blocked: true, reason_codes: ['registry.none_eligible'] });
    const devops = decideRoute(base({ vendor: 'gemini', task: { ...base().task, role: 'devops' } }));
    expect(devops).toMatchObject({ model: 'gemini-3.8-flash', selected_rank: 1, selected_harness: 'gemini' });
  });

  it("follows a human's pin over everything else, and never silently replaces it", () => {
    const pinned = decideRoute(
      base({
        pins: [pin({ scope: 'role', target: 'backend', model: 'claude-haiku-5-5', until: '2026-10-21T00:00:00.000Z' })],
      }),
    );
    expect(pinned).toMatchObject({ model: 'claude-haiku-5-5', source: 'pin', pin_id: 'pin_1' });
    expect(pinned.reason).toContain('until 2026-10-21');
    const both = [
      pin({ pin_id: 'p_kind', scope: 'kind', target: 'implementation', model: 'claude-sonnet-5-5' }),
      pin({ pin_id: 'p_task', scope: 'task', target: 'task_1', model: 'claude-opus-5-5' }),
    ];
    expect(applicablePins(both, base().task).map((p) => p.pin_id)).toEqual(['p_task', 'p_kind']);
    expect(decideRoute(base({ pins: both })).model).toBe('claude-opus-5-5');
    // An agent Friday gives its model to: a pin it cannot run stops the work there, for a human.
    const elsewhere = decideRoute(base({ model_control: 'set', pins: [pin({ model: 'gpt-5.6-luna' })] }));
    expect(elsewhere).toMatchObject({ model: null, source: 'none', blocked: true });
    expect(elsewhere.reason).toContain('harness.cannot_run');
    expect(elsewhere.reason_codes).toContain('pin.unavailable');
  });

  it('sets a pin aside for a session that chooses its own model and cannot run it, and says so (2026-11-17)', () => {
    const claudePin = [pin({ model: 'claude-sonnet-5-5' })];
    // Antigravity cannot be given a model, and does not run Claude's: before, the pin blocked every
    // task there. The ranking's own entry for the host stands, as advice.
    const antigravity = decideRoute(base({ vendor: 'antigravity', pins: claudePin }));
    expect(antigravity).toMatchObject({
      blocked: false,
      model: 'antigravity-default',
      source: 'registry',
      binding: false,
      pin_id: null,
    });
    expect(antigravity.reason_codes).toContain('pin.set_aside.advisory');
    expect(antigravity.reason).toContain(
      'the pin of claude-sonnet-5-5 is set aside: this session chooses its own model',
    );
    // A session in an editor that does run the pinned model is still told it, as advice.
    const vscode = decideRoute(base({ pins: claudePin }));
    expect(vscode).toMatchObject({ model: 'claude-sonnet-5-5', source: 'pin', binding: false });
    expect(vscode.reason).toContain('advisory');
    // What "would it start?" answers for no host in particular still follows the pin, and an agent
    // Friday gives its model to is still held to it.
    expect(decideRoute(base({ vendor: null, pins: claudePin }))).toMatchObject({ source: 'pin' });
    expect(decideRoute(base({ vendor: 'codex', model_control: 'set', pins: claudePin }))).toMatchObject({
      blocked: true,
      reason_codes: expect.arrayContaining(['pin.unavailable']),
    });
    // Sensitive work is never let through this way: its pin is the consent, and the session is not
    // seen running the model it names.
    const sensitive = decideRoute(
      base({ vendor: 'antigravity', pins: [pin({ model: 'claude-sonnet-5-5', sensitive: true })] }),
    );
    expect(sensitive.blocked).toBe(true);
    // A hard constraint still decides: nothing Antigravity runs is local.
    expect(
      decideRoute(
        base({ vendor: 'antigravity', pins: claudePin, settings: { ...DEFAULT_ROUTING, must_use_local: true } }),
      ).blocked,
    ).toBe(true);
  });

  it('runs the Antigravity model a person picked while Antigravity offers it, else its own choice (2026-12-03)', () => {
    // As Friday starts Antigravity: the models `agy models` listed, and its own choice.
    const offered = ['antigravity-default', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'];
    const hydrogen = mergeModels(catalog.models, [
      { id: 'gemini-4-hydrogen-high', provider: 'google', vendors: ['antigravity'] },
      { id: 'gemini-4-hydrogen-low', provider: 'google', vendors: ['antigravity'] },
    ]);
    const agy = (extra: Partial<RouteInput> = {}) =>
      base({ vendor: 'antigravity', model_control: 'set', harness_models: offered, models: hydrogen, ...extra });
    // No pick: the ranking's entry, which is its own choice.
    expect(decideRoute(agy())).toMatchObject({ model: 'antigravity-default', source: 'registry', binding: true });
    // A pick for this kind of work runs, and is given to it.
    const picked = decideRoute(
      agy({ pins: [pin({ scope: 'kind', target: 'implementation', model: 'gemini-4-hydrogen-high' })] }),
    );
    expect(picked).toMatchObject({ model: 'gemini-4-hydrogen-high', source: 'pin', binding: true, blocked: false });
    // Google renamed it: Antigravity no longer offers it, and it has left the list. The work goes on
    // with Antigravity default, and says why; it does not wait for a person.
    const renamed = decideRoute(
      agy({
        models: catalog.models,
        harness_models: ['antigravity-default'],
        pins: [pin({ model: 'gemini-4-hydrogen-high' })],
      }),
    );
    expect(renamed).toMatchObject({ model: 'antigravity-default', source: 'registry', blocked: false });
    expect(renamed.reason_codes).toContain('pin.set_aside.not_offered');
    expect(renamed.reason).toContain('antigravity does not offer it now, so its own choice runs');
    // Still listed, but not by this agent (it started before the list changed): the same.
    expect(
      decideRoute(agy({ harness_models: ['antigravity-default'], pins: [pin({ model: 'gemini-4-hydrogen-low' })] })),
    ).toMatchObject({ model: 'antigravity-default', blocked: false });
    // Another host's model is not Antigravity's to replace: as for Codex, the work waits for that host.
    expect(decideRoute(agy({ pins: [pin({ model: 'claude-sonnet-5-5' })] }))).toMatchObject({
      blocked: true,
      reason_codes: expect.arrayContaining(['pin.unavailable']),
    });
    // And only Antigravity falls back: Codex with a model it does not offer still waits for a person.
    expect(
      decideRoute(
        base({
          vendor: 'codex',
          model_control: 'set',
          harness_models: ['gpt-5.6-luna'],
          pins: [pin({ model: 'openai/gpt-6-astra' })],
        }),
      ),
    ).toMatchObject({ blocked: true });
    // Sensitive work never falls back.
    expect(
      decideRoute(
        agy({
          harness_models: ['antigravity-default'],
          pins: [pin({ model: 'gemini-4-hydrogen-low', sensitive: true })],
        }),
      ).blocked,
    ).toBe(true);
  });

  it('lets every agent Friday can start take every kind of work (2026-11-17)', () => {
    for (const role of ['architect', 'backend', 'frontend', 'qa', 'devops', 'review']) {
      for (const vendor of ['claude-code', 'codex', 'antigravity']) {
        const d = decideRoute(base({ vendor, model_control: 'set', task: { ...base().task, role } }));
        expect(d.blocked, `${role} on ${vendor}: ${d.reason}`).toBe(false);
        expect(d.model, `${role} on ${vendor}`).not.toBeNull();
      }
    }
    // Codex, in the two roles the ranking had no entry for it in, after every ranked entry.
    const frontend = decideRoute(
      base({ vendor: 'codex', model_control: 'set', task: { ...base().task, role: 'frontend' } }),
    );
    expect(frontend).toMatchObject({ model: 'openai/gpt-6.1-sol', selected_rank: 5, selected_harness: 'codex' });
    const review = decideRoute(
      base({ vendor: 'codex', model_control: 'set', task: { ...base().task, role: 'review' } }),
    );
    expect(review).toMatchObject({ model: 'openai/gpt-6-astra', selected_rank: 5 });
  });

  describe('a task a person gave to an agent (2026-11-17)', () => {
    const codex = (extra: Partial<RouteInput> = {}) =>
      base({ vendor: 'codex', model_control: 'set', assigned_by_human: true, ...extra });

    it('runs there though its role says nothing the ranking knows, with the model of what its kind points at', () => {
      const unknown = { ...base().task, role: 'fullstack' };
      // Without a person's choice, a role the ranking does not know still waits for one.
      expect(decideRoute(base({ vendor: 'codex', model_control: 'set', task: unknown }))).toMatchObject({
        blocked: true,
        reason_codes: ['role.unsupported'],
      });
      const d = decideRoute(codex({ task: unknown }));
      expect(d).toMatchObject({
        blocked: false,
        model: 'openai/gpt-6.1-sol',
        source: 'registry',
        binding: true,
        // The role stays as the task names it: only the model was chosen by another's ranking.
        role: 'fullstack',
      });
      expect(d.reason_codes).toEqual(expect.arrayContaining(['role.assumed', 'assignment.human', 'registry.rank']));
      expect(d.reason).toContain('a person gave this task to this agent');
      // No role at all, and a kind and paths that point nowhere: general implementation work.
      const none = decideRoute(
        codex({ task: { ...base().task, kind: 'analysis', role: null, scope: { write: [], read: [] } } }),
      );
      expect(none).toMatchObject({ blocked: false, model: 'openai/gpt-6.1-sol', role: null });
      // What the paths point at chooses the model where they say something: tests are QA work.
      const tests = decideRoute(
        codex({
          task: { ...base().task, kind: 'analysis', role: 'whatever', scope: { write: ['tests/a.test.ts'], read: [] } },
        }),
      );
      expect(tests).toMatchObject({ blocked: false, selected_rank: 2, model: 'openai/gpt-6.1-sol' });
    });

    it('runs with the agent’s own model where the ranking names none for its host', () => {
      // Gemini CLI has no entry for backend work.
      expect(decideRoute(base({ vendor: 'gemini' })).blocked).toBe(true);
      const d = decideRoute(base({ vendor: 'gemini', model_control: 'set', assigned_by_human: true }));
      expect(d).toMatchObject({
        blocked: false,
        model: null,
        binding: false,
        source: 'assignment',
        failover_policy: 'none',
        role: 'backend_engineer',
      });
      expect(d.reason_codes).toEqual(expect.arrayContaining(['assignment.human', 'assignment.own_model']));
      expect(d.reason).toContain("it runs with the agent's own model");
    });

    it('sets aside a pin of a model that agent cannot run, and follows one it can', () => {
      const d = decideRoute(codex({ pins: [pin({ model: 'claude-sonnet-5-5' })] }));
      expect(d).toMatchObject({ blocked: false, model: 'openai/gpt-6.1-sol', source: 'registry', pin_id: null });
      expect(d.reason_codes).toContain('pin.set_aside.assignment');
      expect(d.reason).toContain('the pin of claude-sonnet-5-5 is set aside: a person gave this task to this agent');
      const same = decideRoute(codex({ pins: [pin({ model: 'openai/gpt-6-astra' })] }));
      expect(same).toMatchObject({ model: 'openai/gpt-6-astra', source: 'pin', pin_id: 'pin_1' });
    });

    it('is still stopped by a hard constraint, a host that is not ready, and a split nobody decided', () => {
      expect(decideRoute(codex({ settings: { ...DEFAULT_ROUTING, must_use_local: true } }))).toMatchObject({
        blocked: true,
        constraints: ['must_use_local'],
      });
      expect(
        decideRoute(codex({ settings: { ...DEFAULT_ROUTING, sensitive: { kinds: ['implementation'], roles: [] } } })),
      ).toMatchObject({
        blocked: true,
        reason_codes: expect.arrayContaining(['constraint.sensitive']),
      });
      for (const [role_source, code] of [
        ['decision_model', 'role.proposed_dag'],
        ['missing', 'role.classification_required'],
      ] as const) {
        const d = decideRoute(
          codex({
            task: { ...base().task, role: null, role_source, role_decision_id: 'rdec_00000000000000000000000004' },
          }),
        );
        expect(d.blocked, code).toBe(true);
        expect(d.reason_codes).toContain(code);
      }
      // The host is kept out (a failed sign-in): assigning to it does not start work that would fail.
      const NOW = '2026-11-17T12:00:00.000Z';
      const signedOut: ReadinessEvidence[] = [
        {
          host: 'gemini',
          model: null,
          stage: 'authenticated',
          status: 'failed',
          checked_at: NOW,
          expires_at: null,
          source: 'test',
          version: null,
          detail: 'not signed in',
        },
      ];
      const out = decideRoute(
        base({
          vendor: 'gemini',
          model_control: 'set',
          assigned_by_human: true,
          readiness: (host, model) => assessReadiness(signedOut, { host, model, live: true, now: NOW }),
        }),
      );
      expect(out).toMatchObject({ blocked: true, model: null });
      expect(out.reason_codes).toContain('readiness.none_ready');
      expect(out.reason).toContain('a person gave this task to this agent, but');
    });

    it('changes nothing for a dry run over every host', () => {
      const d = decideRoute(
        base({ vendor: null, assigned_by_human: true, task: { ...base().task, role: 'fullstack' } }),
      );
      expect(d).toMatchObject({ blocked: true, reason_codes: ['role.unsupported'] });
    });
  });

  it('applies hard constraints before registry rank: local only, sensitive work, vision', () => {
    const local = decideRoute(base({ settings: { ...DEFAULT_ROUTING, must_use_local: true } }));
    expect(local).toMatchObject({ model: null, source: 'none', constraints: ['must_use_local'], blocked: true });
    const withLocal = mergeModels(catalog.models, [
      { id: 'local-coder', vendors: ['claude-code'], local: true, capabilities: { code_editing: 0.6 } },
    ]);
    const localRegistry = withProjectRoleCandidates(ROLE_REGISTRY_SOURCE, {
      backend_engineer: [{ model: 'local-coder', harness: 'claude-code' }],
    });
    const onlyLocal = { ...DEFAULT_ROUTING, must_use_local: true };
    expect(
      decideRoute(base({ models: withLocal, role_registry: localRegistry, settings: onlyLocal, model_control: 'set' })),
    ).toMatchObject({
      model: 'local-coder',
      binding: true,
      blocked: false,
    });
    expect(decideRoute(base({ models: withLocal, role_registry: localRegistry, settings: onlyLocal }))).toMatchObject({
      model: null,
      blocked: true,
      reason_codes: expect.arrayContaining(['advisory.unverified']),
    });
    expect(
      decideRoute(
        base({
          models: withLocal,
          role_registry: localRegistry,
          settings: onlyLocal,
          observed_model: 'claude-opus-5-5',
        }),
      ).blocked,
    ).toBe(true);
    expect(
      decideRoute(
        base({
          models: withLocal,
          role_registry: localRegistry,
          settings: onlyLocal,
          observed_model: 'local-coder',
        }),
      ),
    ).toMatchObject({
      model: 'local-coder',
      binding: false,
      blocked: false,
    });

    const sensitive = { ...DEFAULT_ROUTING, sensitive: { kinds: ['implementation'], roles: [] } };
    expect(decideRoute(base({ settings: sensitive }))).toMatchObject({
      model: null,
      blocked: true,
      reason_codes: ['constraint.sensitive'],
    });
    const pinnedOpus = [pin({ model: 'claude-opus-5-5' })];
    expect(decideRoute(base({ settings: sensitive, pins: pinnedOpus, model_control: 'set' }))).toMatchObject({
      model: null,
      blocked: true,
      reason_codes: ['constraint.sensitive'],
    });
    const sensitiveOpus = decideRoute(
      base({ settings: sensitive, pins: [pin({ model: 'claude-opus-5-5', sensitive: true })], model_control: 'set' }),
    );
    expect(sensitiveOpus).toMatchObject({ model: null, blocked: true });
    expect(sensitiveOpus.excluded).toContainEqual({ model: 'claude-opus-5-5', reason: 'constraint.sensitive_local' });
    expect(
      decideRoute(
        base({
          models: withLocal,
          settings: sensitive,
          pins: [pin({ model: 'local-coder', sensitive: true })],
          model_control: 'set',
        }),
      ),
    ).toMatchObject({ model: 'local-coder', binding: true, blocked: false });

    const blind = mergeModels(catalog.models, [{ id: 'blind', vendors: ['claude-code'], vision: false }]);
    const vision = decideRoute(base({ models: blind, pins: [pin({ model: 'blind', needs_vision: true })] }));
    expect(vision.blocked).toBe(true);
    expect(vision.excluded).toContainEqual({ model: 'blind', reason: 'constraint.vision' });
  });

  it('blocks a role with no eligible candidate instead of falling back to another model', () => {
    const d = decideRoute(base({ harness_models: ['claude-haiku-5-5'], model_control: 'set' }));
    expect(d).toMatchObject({ model: null, blocked: true, source: 'none' });
    expect(d.reason_codes).toContain('registry.none_eligible');
  });

  it('binds a host that applies models and advises one that does not', () => {
    const advisory = decideRoute(base());
    expect(advisory.binding).toBe(false);
    expect(advisory.reason).toContain('advisory');
    const bound = decideRoute(base({ model_control: 'set' }));
    expect(bound.binding).toBe(true);
    expect(bound.reason).not.toContain('advisory');
  });
});

describe('readiness filters candidates and never reorders (ADR-0035 §2)', () => {
  const NOW = '2026-10-22T12:00:00.000Z';
  const bench = (host: string, model: string | null, until: string, detail = 'rate limited'): ReadinessEvidence => ({
    host,
    model,
    stage: 'benched',
    status: 'failed',
    checked_at: NOW,
    expires_at: until,
    source: 'test',
    version: null,
    detail,
  });
  /** Every host connected now, with the given evidence. */
  const readiness =
    (evidence: ReadinessEvidence[], live = true) =>
    (host: string, model: string | null) =>
      assessReadiness(evidence, { host, model, live, now: NOW });
  const architect = (extra: Partial<RouteInput> = {}) =>
    base({ task: { ...base().task, kind: 'research', role: 'architect' }, ...extra });

  it('without a readiness source the decision is pure, and records no checks', () => {
    const d = decideRoute(architect());
    expect(d).toMatchObject({ model: 'claude-opus-5-5', selected_rank: 1, readiness: [] });
  });

  it('skips a benched rank 1 for the next rank the harness can run, and records every check made', () => {
    const until = '2026-10-22T12:30:00.000Z';
    const d = decideRoute(architect({ readiness: readiness([bench('claude-code', 'claude-opus-5-5', until)]) }));
    expect(d).toMatchObject({ model: 'claude-fable-5-2', source: 'registry', selected_rank: 2, blocked: false });
    expect(d.excluded).toContainEqual({ model: 'claude-opus-5-5', reason: 'readiness.benched' });
    expect(d.readiness).toEqual([
      {
        host: 'claude-code',
        model: 'claude-opus-5-5',
        dispatchable: false,
        reason: `claude-code/claude-opus-5-5 is benched until ${until}: rate limited`,
        bench_until: until,
      },
      { host: 'claude-code', model: 'claude-fable-5-2', dispatchable: true, reason: 'ready', bench_until: null },
    ]);
    // Rank is untouched: the chain still names what readiness skipped nowhere, and what is next.
    expect(d.fallback_chain).toEqual([{ model: null, reason: 'human' }]);
  });

  it('blocks with the readiness reasons when every candidate is out, never falling back to an unready one', () => {
    const d = decideRoute(
      architect({
        readiness: readiness([bench('claude-code', null, '2026-10-22T12:10:00.000Z', 'crashed')]),
      }),
    );
    expect(d.blocked).toBe(true);
    expect(d.reason_codes).toEqual(expect.arrayContaining(['registry.none_eligible', 'readiness.none_ready']));
    expect(d.reason).toContain(
      'not ready: claude-code/claude-opus-5-5 is benched until 2026-10-22T12:10:00.000Z: crashed',
    );
    expect(d.excluded.map((e) => e.reason).filter((r) => r === 'readiness.benched')).toHaveLength(2);
  });

  it('a host nobody has seen is out on a dry run, so the next host that was seen takes the rank', () => {
    // A dry run (no harness): each candidate is judged on its own host; nothing is connected, and
    // only Codex was seen by a doctor check within the day.
    const doctor = (['detected', 'configured', 'handshake'] as const).map(
      (stage): ReadinessEvidence => ({
        host: 'codex',
        model: null,
        stage,
        status: 'passed',
        checked_at: NOW,
        expires_at: '2026-10-23T12:00:00.000Z',
        source: 'harness doctor',
        version: null,
        detail: null,
      }),
    );
    const d = decideRoute(base({ vendor: null, readiness: readiness(doctor, false) }));
    expect(d).toMatchObject({ model: 'openai/gpt-6.1-sol', selected_rank: 4, selected_harness: 'codex' });
    expect(d.excluded).toContainEqual({ model: 'claude-sonnet-5-5', reason: 'readiness.detected.missing' });
  });

  it('a pinned model still needs a ready host: a human decides, nothing else is used', () => {
    const d = decideRoute(
      base({
        pins: [pin({ model: 'claude-sonnet-5-5' })],
        readiness: readiness([
          {
            host: 'claude-code',
            model: null,
            stage: 'authenticated',
            status: 'failed',
            checked_at: NOW,
            expires_at: null,
            source: 'test',
            version: null,
            detail: 'not logged in',
          },
        ]),
      }),
    );
    expect(d).toMatchObject({ blocked: true, model: null, pin_id: 'pin_1' });
    expect(d.reason_codes).toEqual(expect.arrayContaining(['pin.unavailable', 'readiness.authenticated.failed']));
    expect(d.reason).toContain(
      'claude-sonnet-5-5 is pinned, but claude-code/claude-sonnet-5-5 is not signed in: not logged in',
    );
  });

  it('a failed verification or a work error is never readiness: only host evidence excludes', () => {
    // Nothing about outcomes reaches the readiness source; a host seen signed in stays in.
    const seen: ReadinessEvidence = {
      host: 'claude-code',
      model: 'claude-opus-5-5',
      stage: 'authenticated',
      status: 'passed',
      checked_at: NOW,
      expires_at: '2026-10-29T12:00:00.000Z',
      source: 'run:run_1',
      version: null,
      detail: null,
    };
    const d = decideRoute(architect({ readiness: readiness([seen]) }));
    expect(d).toMatchObject({ model: 'claude-opus-5-5', selected_rank: 1 });
    expect(d.readiness[0]).toMatchObject({ dispatchable: true, reason: 'ready' });
  });
});

describe('the worker preview in PC setup and Settings', () => {
  const preview = (extra: Partial<Parameters<typeof previewWorkerRoutes>[0]> = {}) =>
    previewWorkerRoutes({
      models: catalog.models,
      settings: DEFAULT_ROUTING,
      pins: [],
      role_registry: ROLE_REGISTRY_SOURCE,
      ...extra,
    });

  it('says why each type of task gets its model and effort in plain words', () => {
    const workers = preview();
    expect(workers).toHaveLength(6);
    for (const w of workers) expect(w.reason).not.toMatch(/rank \d|for role|_engineer|registry|pin_/);
    expect(workers.find((w) => w.role === 'system_architect')?.reason).toContain(
      'High effort for architecture and system-wide trade-offs.',
    );
    // A task's own routing record keeps the technical reason.
    expect(
      decideRoute(base({ task: { ...base().task, role: 'system_architect' }, vendor: null, model_control: 'set' }))
        .reason,
    ).toMatch(/rank \d+ for role/);
    const mine = preview({
      personalPreference: (role) =>
        role === 'frontend_engineer' ? { model: 'claude-sonnet-5-5', effort: 'low' } : null,
    });
    expect(mine.find((w) => w.role === 'frontend_engineer')?.reason).toBe(
      'You chose this model. You chose the effort.',
    );
  });

  it('names a model’s place in the ranking, a pin, and what cannot run', () => {
    const d = (extra: Partial<RoutingDecision>) =>
      ({
        blocked: false,
        source: 'registry',
        pin_id: null,
        selected_rank: 1,
        effort: 'medium',
        effort_reason: 'standard implementation or investigation',
        ...extra,
      }) as RoutingDecision;
    expect(plainWorkerReason(d({}))).toBe(
      'Ranked first for this type of task. Medium effort for standard implementation or investigation.',
    );
    expect(plainWorkerReason(d({ selected_rank: 4 }))).toContain(
      'Ranked fourth for this type of task. The models ranked above it can’t run on your agents right now.',
    );
    expect(plainWorkerReason(d({ selected_rank: 12 }))).toContain('Ranked number 12');
    expect(plainWorkerReason(d({ source: 'pin', pin_id: 'pin_1', selected_rank: null }))).toContain(
      'This project pins this model.',
    );
    expect(plainWorkerReason(d({ effort_reason: 'host default' }))).toContain('The agent sets the effort.');
    expect(plainWorkerReason(d({ blocked: true, source: 'none', selected_rank: null, effort: null }))).toBe(
      'None of your connected agents can run a model for this type of task yet.',
    );
    expect(
      plainWorkerReason(d({ blocked: true, source: 'none', pin_id: 'personal:frontend_engineer', effort: null })),
    ).toContain('You chose a model that no connected agent can run now');
  });
});

describe('the fallback on quota (2026-12-05)', () => {
  const NOW = '2026-12-05T10:00:00.000Z';
  /** These tools are connected and ready; every other one has not been seen. */
  const live =
    (...hosts: string[]) =>
    (host: string, model: string | null) =>
      assessReadiness([], { host, model, live: hosts.includes(host), now: NOW });
  const preview = (extra: Partial<Parameters<typeof previewWorkerRoutes>[0]> = {}) =>
    previewWorkerRoutes({
      models: catalog.models,
      settings: DEFAULT_ROUTING,
      pins: [],
      role_registry: ROLE_REGISTRY_SOURCE,
      readiness: live('claude-code', 'codex'),
      ...extra,
    });
  const role = (workers: ReturnType<typeof preview>, name: string) => {
    const found = workers.find((w) => w.role === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  /** What a person saved for architecture work, and nothing for the other kinds. */
  const saved = (fallback: WorkerFallbackChoice, model: string | null = null) => ({
    personalPreference: (name: string) => (name === 'system_architect' ? { model, effort: null, fallback } : null),
  });

  it('gives one pool to a tool whatever model it runs, one to a key, and one to this PC', () => {
    expect(quotaPool('claude-code', 'claude-opus-5-5')).toBe('claude-code');
    expect(quotaPool('claude-code', 'claude-sonnet-5-5')).toBe('claude-code');
    expect(quotaPool('codex', null)).toBe('codex');
    expect(quotaPool('antigravity', 'antigravity-default')).toBe('antigravity');
    expect(quotaPool('api-openai', 'openai/gpt-6.1-sol')).toBe('api:openai');
    expect(quotaPool('api:openai', null)).toBe('api:openai');
    expect(quotaPool('local', 'qwen2.5:7b')).toBe('local');
  });

  it('pairs each primary with the next route that does not share its quota', () => {
    const workers = preview();
    expect(workers).toHaveLength(6);
    // Architecture: ranks 1 and 2 are both Claude Code, which run out together, so rank 3 on Codex.
    const architect = role(workers, 'system_architect');
    expect(architect).toMatchObject({ model: 'claude-opus-5-5', connection: 'claude-code', effort: 'high' });
    expect(architect.effort_host_controlled).toBe(false);
    expect(architect.fallback).toEqual({
      kind: 'route',
      model: 'openai/gpt-6-astra',
      model_label: 'GPT-6 Astra',
      connection: 'codex',
      connection_label: 'Codex',
      effort: 'high',
      effort_host_controlled: false,
      reason: 'The next choice for this type of task that doesn’t share the same usage limit.',
    });
    for (const w of workers) {
      expect(w.connection, w.role).not.toBeNull();
      expect(w.fallback.kind, w.role).toBe('route');
      if (w.fallback.kind !== 'route' || !w.connection) continue;
      expect(quotaPool(w.fallback.connection, w.fallback.model), w.role).not.toBe(quotaPool(w.connection, w.model));
      expect(w.fallback.reason).not.toMatch(/rank \d|for role|_engineer|registry|pin_|same_pool|fallback\./);
      expect(w.personal).toBeNull();
    }
    // Build and tooling starts on Codex here (its first choice, Gemini CLI, is not connected): Claude Code follows.
    expect(role(workers, 'devops_and_terminal')).toMatchObject({
      connection: 'codex',
      fallback: { kind: 'route', model: 'claude-opus-5-5', connection: 'claude-code' },
    });
  });

  it('says there is no fallback, and why, when one tool is all there is', () => {
    const workers = preview({ readiness: live('claude-code') });
    for (const w of workers) {
      expect(w.connection, w.role).toBe('claude-code');
      expect(w.fallback, w.role).toEqual({
        kind: 'none',
        reason: 'Only Claude Code can run this type of task now.',
      });
      expect(w.fallback_options, w.role).toEqual([]);
    }
    // No tool at all: no primary, so nothing to fall back from either.
    for (const w of preview({ readiness: live() })) {
      expect(w).toMatchObject({ model: null, connection: null, effort_host_controlled: false });
      expect(w.fallback).toEqual({
        kind: 'none',
        reason: 'This type of task has no primary yet, so there’s nothing to switch from.',
      });
      expect(w.fallback_options).toEqual([]);
    }
  });

  it('waits for the primary when the person chose to', () => {
    const workers = preview(saved({ mode: 'wait' }));
    const architect = role(workers, 'system_architect');
    expect(architect.fallback).toEqual({ kind: 'wait' });
    // The choice leaves the primary alone, and is given back as saved.
    expect(architect).toMatchObject({ model: 'claude-opus-5-5', connection: 'claude-code' });
    expect(architect.reason).toContain('Ranked first');
    expect(architect.personal).toEqual({ model: null, effort: null, fallback: { mode: 'wait' } });
    // What they could choose instead is still listed.
    expect(architect.fallback_options.length).toBeGreaterThan(0);
    // The other types of task keep the automatic pair.
    expect(role(workers, 'backend_engineer').fallback.kind).toBe('route');
  });

  it('uses the route the person named, and "auto" saved by name is the automatic pair', () => {
    const named: WorkerFallbackChoice = { mode: 'route', model: 'openai/gpt-6.1-sol', connection: 'codex' };
    const architect = role(preview(saved(named)), 'system_architect');
    expect(architect.fallback).toEqual({
      kind: 'route',
      model: 'openai/gpt-6.1-sol',
      model_label: 'GPT-6.1 Sol',
      connection: 'codex',
      connection_label: 'Codex',
      effort: 'high',
      effort_host_controlled: false,
      reason: 'You chose this fallback.',
    });
    expect(architect.personal).toEqual({ model: null, effort: null, fallback: named });
    const auto = role(preview(saved({ mode: 'auto' })), 'system_architect');
    expect(auto.fallback).toMatchObject({ kind: 'route', model: 'openai/gpt-6-astra', connection: 'codex' });
    expect(auto.personal).toEqual({ model: null, effort: null, fallback: null });
  });

  it('never replaces a named route that cannot run with another one', () => {
    const named: WorkerFallbackChoice = { mode: 'route', model: 'openai/gpt-6.1-sol', connection: 'codex' };
    // Codex is gone; Antigravity is there and would be the automatic fallback.
    const readiness = live('claude-code', 'antigravity');
    expect(role(preview({ readiness }), 'system_architect').fallback).toMatchObject({
      kind: 'route',
      connection: 'antigravity',
    });
    const architect = role(preview({ readiness, ...saved(named) }), 'system_architect');
    expect(architect.fallback).toEqual({
      kind: 'none',
      reason:
        'GPT-6.1 Sol through Codex can’t run this type of task now. Choose another fallback, or connect that agent again.',
    });
    // A model that tool does not run, and a model nobody knows: the same answer, never a neighbour.
    for (const bad of [
      { mode: 'route', model: 'claude-opus-5-5', connection: 'antigravity' },
      { mode: 'route', model: 'no-such-model', connection: 'antigravity' },
    ] as const) {
      expect(role(preview({ readiness, ...saved(bad) }), 'system_architect').fallback.kind, bad.model).toBe('none');
    }
    // A route on the primary's own quota runs out with it.
    const same = role(
      preview(saved({ mode: 'route', model: 'claude-fable-5-2', connection: 'claude-code' })),
      'system_architect',
    );
    expect(same.fallback).toEqual({
      kind: 'none',
      reason:
        'Claude Fable 5.2 through Claude Code shares a usage limit with the primary, so both run out together. Choose another fallback.',
    });
    // The person moved the primary to Codex themselves: the Codex fallback they named is now the same quota.
    const moved = role(preview(saved(named, 'openai/gpt-6-astra')), 'system_architect');
    expect(moved).toMatchObject({ model: 'openai/gpt-6-astra', connection: 'codex' });
    expect(moved.fallback.kind).toBe('none');
  });

  it('lists the routes a person can name: ready, off the primary quota, the ranking first', () => {
    const architect = role(preview({ readiness: live('claude-code', 'codex', 'antigravity') }), 'system_architect');
    const options = architect.fallback_options;
    expect(options.slice(0, 2)).toEqual([
      { model: 'openai/gpt-6-astra', model_label: 'GPT-6 Astra', connection: 'codex', connection_label: 'Codex' },
      {
        model: 'antigravity-default',
        model_label: 'Antigravity default',
        connection: 'antigravity',
        connection_label: 'Antigravity',
      },
    ]);
    expect(options.map((o) => o.connection)).not.toContain('claude-code');
    expect(new Set(options.map((o) => o.connection))).toEqual(new Set(['codex', 'antigravity']));
    expect(options.map((o) => `${o.model}@${o.connection}`)).toContain('openai/gpt-6.1-sol@codex');
    expect(new Set(options.map((o) => `${o.model}@${o.connection}`)).size).toBe(options.length);
    // Each one, saved, is what runs.
    for (const o of options) {
      const got = role(
        preview({
          readiness: live('claude-code', 'codex', 'antigravity'),
          ...saved({ mode: 'route', model: o.model, connection: o.connection }),
        }),
        'system_architect',
      ).fallback;
      expect(got, o.model).toMatchObject({ kind: 'route', model: o.model, connection: o.connection });
    }
  });

  it('lets a project narrow the fallback as it narrows the primary, never widen it', () => {
    const pinned = (model: string) => [pin({ scope: 'role', target: 'system_architect', model })];
    // A model only Claude Code runs: pinned, there is nowhere else to go.
    const only = role(preview({ pins: pinned('claude-fable-5-2') }), 'system_architect');
    expect(only).toMatchObject({ model: 'claude-fable-5-2', connection: 'claude-code' });
    expect(only.fallback).toEqual({
      kind: 'none',
      reason: 'This project pins a model that no other connected agent can run.',
    });
    // A person's own choice comes before a project's default, for the fallback as for the primary.
    expect(only.fallback_options.map((o) => o.connection)).toContain('codex');
    const mine = role(
      preview({
        pins: pinned('claude-fable-5-2'),
        ...saved({ mode: 'route', model: 'openai/gpt-6-astra', connection: 'codex' }),
      }),
      'system_architect',
    );
    expect(mine).toMatchObject({ model: 'claude-fable-5-2', connection: 'claude-code' });
    expect(mine.fallback).toMatchObject({ kind: 'route', model: 'openai/gpt-6-astra', connection: 'codex' });
    // A model chosen for this one task comes before both: the named route is not used in its place.
    const task = base({
      vendor: null,
      model_control: 'set',
      pins: [pin({ scope: 'task', target: 'task_1', model: 'claude-fable-5-2' })],
      readiness: live('claude-code', 'codex'),
    });
    const first = decideRoute(task);
    expect(first).toMatchObject({ model: 'claude-fable-5-2', selected_harness: 'claude-code' });
    expect(quotaFallback(task, first, { mode: 'route', model: 'openai/gpt-6.1-sol', connection: 'codex' }).kind).toBe(
      'none',
    );
    // A model two tools run: the same model on the other tool, whose effort is its own.
    const two = role(
      preview({ pins: pinned('claude-opus-5-5'), readiness: live('claude-code', 'cursor', 'codex') }),
      'system_architect',
    );
    expect(two.fallback).toEqual({
      kind: 'route',
      model: 'claude-opus-5-5',
      model_label: 'Claude Opus 5.5',
      connection: 'cursor',
      connection_label: 'Cursor CLI',
      effort: null,
      effort_host_controlled: true,
      reason: 'This project pins this model, and this agent runs it too.',
    });
    // Work that must stay on this PC never falls back to a tool that sends it elsewhere, named or not.
    const here = {
      models: mergeModels(catalog.models, [{ id: 'qwen-here', provider: 'local', vendors: ['opencode'], local: true }]),
      settings: { ...DEFAULT_ROUTING, must_use_local: true },
      pins: [pin({ model: 'qwen-here' })],
      readiness: live('opencode', 'codex'),
    };
    const local = role(preview(here), 'system_architect');
    expect(local).toMatchObject({ model: 'qwen-here', connection: 'opencode' });
    expect(local.fallback.kind).toBe('none');
    expect(local.fallback_options).toEqual([]);
    expect(
      role(
        preview({ ...here, ...saved({ mode: 'route', model: 'openai/gpt-6-astra', connection: 'codex' }) }),
        'system_architect',
      ).fallback.kind,
    ).toBe('none');
  });

  it('marks an effort the tool sets itself', () => {
    const frontend = role(preview({ readiness: live('cursor', 'codex') }), 'frontend_engineer');
    expect(frontend).toMatchObject({
      model: 'gemini-4-argon',
      connection: 'cursor',
      effort: null,
      effort_host_controlled: true,
    });
    expect(frontend.fallback).toMatchObject({ kind: 'route', connection: 'codex', effort_host_controlled: false });
  });

  it('is the same resolver for a run: the harness that runs the work is the primary', () => {
    // The dry run would start on Claude Code, but this run is on Codex: the fallback leaves Codex.
    const input = base({
      vendor: 'codex',
      model_control: 'set',
      effort_control: 'task',
      harness_models: ['openai/gpt-6.1-sol'],
      readiness: live('claude-code', 'codex'),
    });
    const run = decideRoute(input);
    expect(run).toMatchObject({ model: 'openai/gpt-6.1-sol', blocked: false });
    expect(quotaFallback(input, run, null)).toMatchObject({
      kind: 'route',
      model: 'claude-sonnet-5-5',
      connection: 'claude-code',
    });
    expect(quotaFallback(input, run, { mode: 'wait' })).toEqual({ kind: 'wait' });
    expect(quotaFallback(input, run, { mode: 'route', model: 'gpt-5.6-luna', connection: 'codex' }).kind).toBe('none');
    // A caller's own exclusions hold in the second decision too (a connection turned off in PC setup).
    const off = { ...input, excludeHost: (host: string) => (host === 'claude-code' ? 'setup.disabled' : null) };
    expect(quotaFallback(off, run, null)).toEqual({
      kind: 'none',
      reason: 'Only Codex can run this type of task now.',
    });
    // A blocked primary has nothing to fall back from.
    const blocked = decideRoute({ ...input, readiness: live() });
    expect(blocked.blocked).toBe(true);
    expect(quotaFallback({ ...input, readiness: live() }, blocked, null).kind).toBe('none');
  });

  it('passes over a tool that is charged per use unless its person named it', () => {
    const input = base({
      vendor: 'codex',
      model_control: 'set',
      effort_control: 'task',
      harness_models: ['openai/gpt-6.1-sol'],
      readiness: live('claude-code', 'codex'),
      meteredHost: (host) => host === 'claude-code',
    });
    const run = decideRoute(input);
    // The primary decision does not read it.
    expect(run).toEqual(decideRoute({ ...input, meteredHost: undefined }));
    expect(quotaFallback(input, run, null)).toEqual({
      kind: 'none',
      reason:
        'The other agents that can run this type of task are charged per use. Friday switches to one only when you choose it as the fallback.',
    });
    expect(quotaFallback(input, run, { mode: 'auto' }).kind).toBe('none');
    expect(
      quotaFallback(input, run, { mode: 'route', model: 'claude-sonnet-5-5', connection: 'claude-code' }),
    ).toMatchObject({
      kind: 'route',
      model: 'claude-sonnet-5-5',
      connection: 'claude-code',
      metered: true,
      reason: 'You chose this fallback. It’s charged per use.',
    });
    // A charged tool that could not take the work anyway is not what stands in the way.
    expect(quotaFallback({ ...input, readiness: live('codex') }, run, null)).toEqual({
      kind: 'none',
      reason: 'Only Codex can run this type of task now.',
    });
    // With a tool that is not charged beside it, that one is the fallback.
    const three = { ...input, readiness: live('claude-code', 'codex', 'cursor') };
    const next = quotaFallback(three, run, null);
    expect(next).toMatchObject({ kind: 'route', connection: 'cursor' });
    expect(next).not.toHaveProperty('metered');
  });

  it('leaves a decision as it was without excluded hosts, and records the reason with them', () => {
    const dry = (extra: Partial<RouteInput> = {}) =>
      base({ task: { ...base().task, kind: 'research', role: 'architect' }, vendor: null, ...extra });
    expect(decideRoute(dry({ excludeHost: () => null }))).toEqual(decideRoute(dry()));
    const noClaude = (host: string) => (host === 'claude-code' ? 'quota.same_pool' : null);
    const next = decideRoute(dry({ excludeHost: noClaude }));
    expect(next).toMatchObject({ model: 'openai/gpt-6-astra', selected_harness: 'codex', selected_rank: 3 });
    expect(next.excluded).toContainEqual({ model: 'claude-opus-5-5', reason: 'quota.same_pool' });
    // A pinned model takes the host that is left, or stops when none is.
    const opus = decideRoute(dry({ pins: [pin({ model: 'claude-opus-5-5' })], excludeHost: noClaude }));
    expect(opus).toMatchObject({ model: 'claude-opus-5-5', source: 'pin', selected_harness: 'cursor' });
    const fable = decideRoute(dry({ pins: [pin({ model: 'claude-fable-5-2' })], excludeHost: noClaude }));
    expect(fable).toMatchObject({ blocked: true, model: null, pin_id: 'pin_1' });
    expect(fable.reason_codes).toEqual(expect.arrayContaining(['pin.unavailable', 'quota.same_pool']));
    // The harness that runs the work is asked about, not the ranking's host.
    const here = decideRoute(base({ vendor: 'claude-code', excludeHost: noClaude }));
    expect(here).toMatchObject({ blocked: true, model: null });
  });
});

describe('the recommended brain (2026-12-05)', () => {
  const entry = (model: string, ...connections: [provider: string, ready: boolean, metered?: boolean][]) => ({
    model,
    connections: connections.map(([provider, ready, metered]) => ({
      provider,
      label: provider,
      ready,
      reason: ready ? null : 'Connect this provider to use the model',
      ...(metered === undefined ? {} : { metered }),
    })),
  });

  it('never recommends a key by itself: finding one gives no leave to spend', () => {
    expect(recommendedBrain([])).toBeNull();
    expect(recommendedBrain([entry('claude-opus-5-5', ['claude-code', false, false], ['anthropic', true, true])])).toBe(
      null,
    );
    // Without the flag (an older Friday's catalog), the keys are still known to charge.
    for (const key of ['anthropic', 'openai', 'gemini', 'deepseek', 'openrouter']) {
      expect(recommendedBrain([entry('some-model', [key, true])]), key).toBeNull();
    }
  });

  it('takes the first model a ready sign-in reaches, with that connection', () => {
    const models = [
      entry('claude-opus-5-5', ['anthropic', true, true], ['claude-code', false, false]),
      entry('openai/gpt-6.1-sol', ['openai', true, true], ['codex', true, false]),
      entry('claude-sonnet-5-5', ['claude-code', true, false]),
    ];
    expect(recommendedBrain(models)).toEqual({ model: 'openai/gpt-6.1-sol', provider: 'codex' });
    // A tool signed in with a key charges too, when the catalog says so.
    expect(recommendedBrain([entry('claude-opus-5-5', ['claude-code', true, true])])).toBeNull();
    expect(recommendedBrain([entry('local-model', ['local', true])])).toEqual({
      model: 'local-model',
      provider: 'local',
    });
  });

  it('is fed by the catalog, which marks what charges per call', () => {
    const ready = new Set(['anthropic', 'openai']);
    const check = (provider: string) => (ready.has(provider) ? null : 'Connection needs setup');
    const keysOnly = brainCatalog(catalog.models, check);
    const opus = keysOnly.find((e) => e.model === 'claude-opus-5-5');
    expect(opus?.connections).toEqual([
      { provider: 'anthropic', label: 'Anthropic API', reason: null, ready: true, metered: true },
      { provider: 'claude-code', label: 'Claude Code', reason: 'Connection needs setup', ready: false, metered: false },
    ]);
    expect(keysOnly.some((e) => e.connections.some((c) => c.ready))).toBe(true);
    expect(recommendedBrain(keysOnly)).toBeNull();
    ready.add('codex');
    expect(recommendedBrain(brainCatalog(catalog.models, check))).toMatchObject({ provider: 'codex' });
    // The caller knows this Codex is signed in with a key.
    expect(recommendedBrain(brainCatalog(catalog.models, check, () => true))).toBeNull();
  });
});
