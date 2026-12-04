import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BENCHMARK_FEEDS, type BenchmarkFeed, type BenchmarkResult } from '@friday/routing';
import { ensurePrivateDir, writePrivateFile } from '@friday/sdk';
import { z } from 'zod';
import type { Logger } from './log.js';

const DAY = 24 * 60 * 60 * 1000;
const MAX_BYTES = 2 * 1024 * 1024;
const CACHE_FILE = 'routing-benchmarks-v1.json';
const REFRESH_LOCK = 'routing-benchmarks.lock';
const ARENA_DATASET = 'lmarena-ai/leaderboard-dataset';
const SWE_RESULTS = 'https://swe-bench-live.github.io/reports-0605.jsonl';

const arena = {
  'arena-webdev': {
    config: 'webdev',
    category: 'overall',
    metric: 'rating',
    lower: 'rating_lower',
    upper: 'rating_upper',
    count: 'vote_count',
  },
  'arena-code': {
    config: 'agent_task_outcome',
    category: 'code',
    metric: 'index_score',
    lower: 'index_score_ci_lower',
    upper: 'index_score_ci_upper',
    count: 'session_count',
  },
  'arena-bash': {
    config: 'agent_bash_reliability',
    category: 'overall',
    metric: 'score',
    lower: 'score_ci_lower',
    upper: 'score_ci_upper',
    count: 'observation_count',
  },
} as const;

type ArenaFeed = keyof typeof arena;
const DATE = z.iso.date();
const LABEL = z.string().trim().min(1).max(200);
const resultSchema = z
  .object({
    source: z.enum(BENCHMARK_FEEDS),
    metric: LABEL,
    value: z.number(),
    measured_at: DATE,
    samples: z.number().int().positive(),
    model: LABEL,
    harness: LABEL.nullable(),
    effort: LABEL.nullable(),
    category: LABEL,
    lower: z.number(),
    upper: z.number(),
    rank: z.number().int().positive().nullable(),
  })
  .refine((row) => row.lower <= row.value && row.value <= row.upper);
const snapshotsSchema = z.partialRecord(
  z.enum(BENCHMARK_FEEDS),
  z.object({
    attempted_at: z.iso.datetime(),
    refreshed_at: z.iso.datetime().nullable(),
    error: z.string().max(240).nullable(),
    results: z.array(resultSchema).max(2500),
  }),
);
type Snapshots = z.infer<typeof snapshotsSchema>;

export interface BenchmarkSnapshot {
  version: string | null;
  results: BenchmarkResult[];
  sources: {
    id: BenchmarkFeed;
    url: string;
    attempted_at: string | null;
    refreshed_at: string | null;
    measured_at: string | null;
    rows: number;
    error: string | null;
  }[];
}

function identity(label: string): { model: string; effort: string | null } {
  const ending = label.match(/\s*\((minimal|low|medium|high|xhigh|max)\)$/i);
  return {
    model: (ending ? label.slice(0, ending.index) : label).trim(),
    effort: ending?.[1]?.toLowerCase() ?? null,
  };
}

async function fetchText(fetcher: typeof fetch, url: string, signal: AbortSignal): Promise<string> {
  const request = () => fetcher(url, { signal, redirect: 'error' });
  let response = await request().catch((error: unknown) => {
    if (signal.aborted) throw error;
    return undefined;
  });
  if (!response || [408, 500, 502, 503, 504].includes(response.status)) {
    await response?.body?.cancel();
    await delay(1_000, undefined, { signal });
    response = await request();
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('empty response body');
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) return text + decoder.decode();
      bytes += read.value.byteLength;
      if (bytes > MAX_BYTES) throw new Error('response exceeds the benchmark size limit');
      text += decoder.decode(read.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

const arenaPage = z.object({
  rows: z.array(z.object({ row: z.record(z.string(), z.unknown()) })).max(100),
  num_rows_total: z.number().int().min(1).max(600),
  partial: z.boolean().optional(),
});

async function arenaResults(feed: ArenaFeed, fetcher: typeof fetch, signal: AbortSignal): Promise<BenchmarkResult[]> {
  const spec = arena[feed];
  const results: BenchmarkResult[] = [];
  let total: number | undefined;
  for (let offset = 0; total === undefined || offset < total; offset += 100) {
    const url = new URL('https://datasets-server.huggingface.co/filter');
    url.search = new URLSearchParams({
      dataset: ARENA_DATASET,
      config: spec.config,
      split: 'latest',
      where: `"category"='${spec.category}'`,
      offset: String(offset),
      length: '100',
    }).toString();
    const page = arenaPage.parse(JSON.parse(await fetchText(fetcher, url.href, signal)));
    if (
      page.partial ||
      (total !== undefined && page.num_rows_total !== total) ||
      page.rows.length !== Math.min(100, page.num_rows_total - offset)
    ) {
      throw new Error('incomplete or changing Arena result set');
    }
    total = page.num_rows_total;
    for (const { row } of page.rows) {
      if (row.category !== spec.category) throw new Error('Arena returned a different category');
      const label = LABEL.parse(row.model_name);
      results.push(
        resultSchema.parse({
          ...identity(label),
          source: feed,
          harness: null,
          category: spec.category,
          metric: spec.metric,
          value: row[spec.metric],
          lower: row[spec.lower],
          upper: row[spec.upper],
          samples: row[spec.count],
          rank: row.rank,
          measured_at: row.leaderboard_publish_date,
        }),
      );
    }
  }
  if (new Set(results.map((row) => row.measured_at)).size !== 1) throw new Error('Arena mixed leaderboard releases');
  return results;
}

const SWE_SPLITS = new Set(['verified', 'lite', 'ccpp', 'csharp', 'go', 'java', 'tsjs', 'rust', 'windows']);
const sweHeader = z.object({ set: LABEL, verified: z.boolean().optional() });
const sweRow = sweHeader.extend({
  name: LABEL,
  date: DATE,
  total: z.number().int().positive(),
  resolved: z.union([z.number().int().nonnegative(), z.array(z.string())]),
});
const SWE_HARNESSES: Readonly<Record<string, string>> = {
  'claude code': 'claude-code',
  codex: 'codex',
  'openai codex': 'codex',
  cursor: 'cursor',
  'gemini cli': 'gemini',
  opencode: 'opencode',
};

/** Wilson interval from the published resolved and total counts. */
function interval(resolved: number, total: number): { value: number; lower: number; upper: number } {
  const value = resolved / total;
  const z2 = 1.96 ** 2;
  const denominator = 1 + z2 / total;
  const midpoint = (value + z2 / (2 * total)) / denominator;
  const margin = (1.96 * Math.sqrt((value * (1 - value) + z2 / (4 * total)) / total)) / denominator;
  return {
    value,
    lower: Math.min(value, Math.max(0, midpoint - margin)),
    upper: Math.max(value, Math.min(1, midpoint + margin)),
  };
}

async function sweResults(fetcher: typeof fetch, signal: AbortSignal): Promise<BenchmarkResult[]> {
  const text = await fetchText(fetcher, SWE_RESULTS, signal);
  const results: BenchmarkResult[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const data: unknown = JSON.parse(line);
    const header = sweHeader.parse(data);
    if (!header.verified || !SWE_SPLITS.has(header.set.toLowerCase())) continue;
    const row = sweRow.parse(data);
    const separator = row.name.indexOf(' + ');
    if (separator < 0) continue; // No separate model identity; cannot join it to Friday's catalog.
    const originalHarness = row.name.slice(0, separator).trim().toLowerCase();
    const resolved = typeof row.resolved === 'number' ? row.resolved : row.resolved.length;
    if (resolved > row.total) throw new Error('SWE-bench-Live resolved more tasks than were evaluated');
    results.push(
      resultSchema.parse({
        ...identity(row.name.slice(separator + 3)),
        ...interval(resolved, row.total),
        source: 'swe-bench-live',
        metric: 'resolved_rate',
        harness: SWE_HARNESSES[originalHarness] ?? originalHarness,
        category: row.set.toLowerCase(),
        samples: row.total,
        measured_at: row.date,
        rank: null,
      }),
    );
  }
  if (!results.length) throw new Error('no verified SWE-bench-Live results with a model and agent');
  return results;
}

export class BenchmarkRefresh {
  #snapshots: Snapshots = {};
  #pending: Promise<void> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #shutdown = new AbortController();

  constructor(
    private readonly options: {
      dir: string;
      legacyDir?: string;
      fetcher: typeof fetch | false;
      logger: Logger;
      now: () => string;
      apply: (snapshot: BenchmarkSnapshot) => void;
    },
  ) {
    this.#readCache();
    this.#publish();
  }

  start(): void {
    if (this.options.fetcher === false || this.#timer) return;
    void this.refresh();
    this.#timer = setInterval(() => void this.refresh(), 30 * 60 * 1000);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#shutdown.abort();
  }

  refresh(): Promise<void> {
    this.#pending ??= this.#refreshShared().finally(() => {
      this.#pending = undefined;
    });
    return this.#pending;
  }

  #readCache(): void {
    try {
      const shared = path.join(this.options.dir, CACHE_FILE);
      const file =
        this.options.legacyDir && !existsSync(shared) ? path.join(this.options.legacyDir, CACHE_FILE) : shared;
      if (statSync(file).size > MAX_BYTES) throw new Error('benchmark cache exceeds the size limit');
      this.#snapshots = snapshotsSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        this.options.logger.warn('benchmark cache could not be read');
    }
  }

  async #refreshShared(): Promise<void> {
    if (!this.options.fetcher || this.#shutdown.signal.aborted) return;
    const lock = path.join(this.options.dir, REFRESH_LOCK);
    let fd: number;
    try {
      ensurePrivateDir(this.options.dir);
      // Each fetch has a 30-second bound. An abandoned lock expires so a crashed daemon can recover.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 5 * 60_000) rmSync(lock);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      fd = openSync(lock, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        this.options.logger.warn('benchmark cache refresh lock is unavailable');
      this.#readCache();
      this.#publish();
      return;
    }
    try {
      this.#readCache();
      this.#publish();
      const shared = path.join(this.options.dir, CACHE_FILE);
      if (!existsSync(shared) && Object.keys(this.#snapshots).length) {
        try {
          writePrivateFile(this.options.dir, CACHE_FILE, JSON.stringify(this.#snapshots));
        } catch {
          this.options.logger.warn('benchmark cache migration could not be saved');
        }
      }
      await this.#refresh();
    } finally {
      closeSync(fd);
      try {
        rmSync(lock, { force: true });
      } catch {
        this.options.logger.warn('benchmark cache refresh lock could not be removed');
      }
    }
  }

  async #refresh(): Promise<void> {
    const { fetcher, now, logger, dir } = this.options;
    const shutdown = this.#shutdown.signal;
    if (!fetcher || shutdown.aborted) return;
    const attemptedAt = now();
    const due = BENCHMARK_FEEDS.filter((feed) => {
      const previous = this.#snapshots[feed]?.attempted_at;
      const age = previous ? Date.parse(attemptedAt) - Date.parse(previous) : DAY;
      return age >= DAY || age < 0;
    });
    if (!due.length) return;
    const next = { ...this.#snapshots };
    await Promise.all(
      due.map(async (feed) => {
        try {
          const signal = AbortSignal.any([shutdown, AbortSignal.timeout(30_000)]);
          const results = await (feed === 'swe-bench-live'
            ? sweResults(fetcher, signal)
            : arenaResults(feed, fetcher, signal));
          results.sort(
            (a, b) =>
              b.measured_at.localeCompare(a.measured_at) || b.samples - a.samples || a.model.localeCompare(b.model),
          );
          const previous = this.#snapshots[feed]?.results[0]?.measured_at;
          if (previous && (results[0]?.measured_at ?? '') < previous)
            throw new Error('source returned an older leaderboard');
          next[feed] = { attempted_at: attemptedAt, refreshed_at: now(), results, error: null };
        } catch (error) {
          const prior = this.#snapshots[feed];
          const message = error instanceof z.ZodError ? 'unexpected result schema' : (error as Error).message;
          next[feed] = {
            attempted_at: attemptedAt,
            refreshed_at: prior?.refreshed_at ?? null,
            results: prior?.results ?? [],
            error: (message || 'refresh failed').slice(0, 240),
          };
          if (!shutdown.aborted)
            logger.warn('benchmark refresh failed; keeping prior evidence', { feed, message: next[feed]?.error });
        }
      }),
    );
    if (shutdown.aborted) return;
    try {
      const checked = snapshotsSchema.parse(next);
      const serialized = JSON.stringify(checked);
      if (Buffer.byteLength(serialized) > MAX_BYTES) throw new Error('benchmark cache exceeds the size limit');
      writePrivateFile(dir, CACHE_FILE, serialized);
      this.#snapshots = checked;
      this.#publish();
    } catch (error) {
      logger.warn('benchmark cache could not be saved', { message: (error as Error).message });
    }
  }

  #publish(): void {
    const results = BENCHMARK_FEEDS.flatMap((feed) => this.#snapshots[feed]?.results ?? []);
    this.options.apply({
      version: results.length ? createHash('sha256').update(JSON.stringify(results)).digest('hex').slice(0, 12) : null,
      results,
      sources: BENCHMARK_FEEDS.map((feed) => {
        const snapshot = this.#snapshots[feed];
        return {
          id: feed,
          url: feed === 'swe-bench-live' ? SWE_RESULTS : `https://huggingface.co/datasets/${ARENA_DATASET}`,
          attempted_at: snapshot?.attempted_at ?? null,
          refreshed_at: snapshot?.refreshed_at ?? null,
          measured_at: snapshot?.results[0]?.measured_at ?? null,
          rows: snapshot?.results.length ?? 0,
          error: snapshot?.error ?? null,
        };
      }),
    });
  }
}
