import type { RoleCandidateBenchmarkProvenance, RoleRegistry, RoleRegistryCandidate } from './role-registry.js';

export const BENCHMARK_FEEDS = ['arena-webdev', 'arena-code', 'arena-bash', 'swe-bench-live'] as const;
export type BenchmarkFeed = (typeof BENCHMARK_FEEDS)[number];
export type TaskEffort = 'low' | 'medium' | 'high';

export interface BenchmarkResult extends RoleCandidateBenchmarkProvenance {
  source: BenchmarkFeed;
  model: string;
  harness: string | null;
  effort: string | null;
  category: string;
  lower: number;
  upper: number;
  rank: number | null;
}

const ROLE_FEEDS: Readonly<Record<string, readonly BenchmarkFeed[]>> = {
  backend_engineer: ['swe-bench-live', 'arena-code'],
  qa_and_debugging: ['swe-bench-live', 'arena-code'],
  frontend_engineer: ['arena-webdev', 'arena-code'],
  devops_and_terminal: ['arena-bash', 'arena-code'],
};

// Keep provider prefixes out of the identity and spelling punctuation inside it. Preserve all version
// digits and variants. Arena never supplies a worker harness for these feeds.
export function benchmarkModelKey(model: string): string {
  return model
    .toLowerCase()
    .replace(/^(anthropic|openai|google|deepseek|z-ai)\//, '')
    .replace(/[^a-z0-9]/g, '');
}

export function withBenchmarkResults(
  base: RoleRegistry,
  results: readonly BenchmarkResult[],
  version: string,
): RoleRegistry {
  const byModel = new Map<string, BenchmarkResult[]>();
  for (const result of results) {
    const key = benchmarkModelKey(result.model);
    const rows = byModel.get(key) ?? [];
    rows.push(result);
    byModel.set(key, rows);
  }
  const roles = Object.fromEntries(
    Object.entries(base.roles).map(([name, role]) => [
      name,
      {
        ...role,
        candidates: role.candidates.map((candidate) => {
          const rows = (byModel.get(benchmarkModelKey(candidate.model)) ?? []).filter(
            (row) =>
              ROLE_FEEDS[name]?.includes(row.source) && (row.harness === null || row.harness === candidate.harness),
          );
          return rows.length ? { ...candidate, benchmark_results: rows } : candidate;
        }),
      },
    ]),
  );
  return { ...base, version, roles };
}

/** The first comparable cohort wins. Weak or missing evidence leaves the shipped order in place. */
export function benchmarkOrder(
  candidates: readonly RoleRegistryCandidate[],
  role: string | null,
  effort: TaskEffort,
  sweCategory = 'verified',
): RoleRegistryCandidate[] {
  const ranked = [...candidates].sort((a, b) => a.rank - b.rank);
  const feeds = role ? (ROLE_FEEDS[role] ?? []) : [];
  for (const feed of feeds) {
    const results = new Map<RoleRegistryCandidate, BenchmarkResult>();
    for (const candidate of ranked) {
      // A bare model score without an explicit effort is displayed as evidence only.
      if (!candidate.declared_dispatchable || !supportsTaskEffort(candidate.harness)) continue;
      const row = candidate.benchmark_results?.find(
        (item) =>
          item.source === feed &&
          item.effort === effort &&
          item.samples >= 30 &&
          (feed !== 'swe-bench-live' || item.category === sweCategory),
      );
      if (row) results.set(candidate, row);
    }
    const covered = ranked.filter((candidate) => results.has(candidate));
    if (covered.length < 2) continue;
    const preferred = [...covered];
    // Only move a choice past an adjacent comparable one when the published uncertainty allows it.
    // Preserve the slots of candidates with no measurement, and the precedence of project additions.
    for (let i = 1; i < preferred.length; i += 1) {
      for (let j = i; j > 0; j -= 1) {
        const current = preferred[j] as RoleRegistryCandidate;
        const previous = preferred[j - 1] as RoleRegistryCandidate;
        const a = results.get(current) as BenchmarkResult;
        const b = results.get(previous) as BenchmarkResult;
        if (a.category !== b.category) break;
        if (feed === 'swe-bench-live' ? a.samples !== b.samples : a.measured_at !== b.measured_at) break;
        const wins =
          a.rank !== null && b.rank !== null
            ? a.rank < b.rank && (a.lower > b.upper || a.upper < b.lower)
            : a.lower > b.upper;
        if (!wins) break;
        preferred[j - 1] = current;
        preferred[j] = previous;
      }
    }
    let next = 0;
    return ranked.map((slot) => {
      if (!results.has(slot)) return slot;
      const candidate = preferred[next++] as RoleRegistryCandidate;
      const result = results.get(candidate) as BenchmarkResult;
      return { ...candidate, rank: slot.rank, benchmark: result };
    });
  }
  return ranked;
}

/** The hosts Friday tells how hard to think for each task: Antigravity's `--effort` too, from 2026-12-03. */
export function supportsTaskEffort(harness: string | null): boolean {
  return harness === 'codex' || harness === 'claude-code' || harness === 'antigravity';
}

/**
 * A host that runs the model its person chose (Antigravity) still takes the task's effort when it
 * declared `effort_control: "task"`: how hard to think does not depend on which model thinks.
 */
export function effortWithoutModelBinding(harness: string | null): boolean {
  return harness === 'antigravity';
}

/**
 * A host whose models are read from the host itself, which its maker renames (Antigravity,
 * 2026-12-03): a pin of one of its models it no longer offers is set aside and its own choice runs,
 * rather than the work waiting for a person. A pin of another host's model still is not.
 */
export function pinFallsBackWhenNotOffered(harness: string | null): boolean {
  return harness === 'antigravity';
}
