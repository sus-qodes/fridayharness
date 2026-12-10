import { BENCHMARK_FEEDS, type BenchmarkFeed } from '@friday/routing';
import { useTestWorkspace } from '@friday/test-support';
import { expect, it, vi } from 'vitest';
import { BenchmarkRefresh, type BenchmarkSnapshot } from './benchmark-refresh.js';
import { silentLogger } from './log.js';

const ws = useTestWorkspace();

it('loads four feeds, retries transient failures, and keeps the last valid cache on a bad refresh', async () => {
  const presets = {
    webdev: { category: 'overall', rating: 1430, rating_lower: 1400, rating_upper: 1460, vote_count: 105 },
    agent_task_outcome: {
      category: 'code',
      index_score: 1500,
      index_score_ci_lower: 1400,
      index_score_ci_upper: 1600,
      session_count: 200,
    },
    agent_bash_reliability: {
      category: 'overall',
      score: 0.3,
      score_ci_lower: 0.2,
      score_ci_upper: 0.4,
      observation_count: 98,
    },
  };
  let now = '2026-12-01T09:00:00.000Z';
  let corrupt = false;
  let temporaryOutage = true;
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'swe-bench-live.github.io')
      return new Response(
        [
          {
            name: 'Claude Code + Claude Sonnet 5.5 (Medium)',
            set: 'verified',
            date: '2026-11-01',
            total: 100,
            resolved: 75,
            verified: true,
          },
          {
            name: 'Codex + GPT-6.1 Sol (Medium)',
            set: 'verified',
            date: '2026-11-01',
            total: 100,
            resolved: 99,
            verified: false,
          },
        ]
          .map((row) => JSON.stringify(row))
          .join('\n'),
      );
    const config = url.searchParams.get('config') as keyof typeof presets;
    if (config === 'agent_bash_reliability' && temporaryOutage) {
      temporaryOutage = false;
      return new Response(null, { status: 502 });
    }
    const preset = presets[config];
    expect(url.searchParams.get('where')).toBe(`"category"='${preset.category}'`);
    if (corrupt && preset.category === 'code') return Response.json({ rows: [], num_rows_total: 1 });
    return Response.json({
      num_rows_total: 1,
      rows: [
        {
          row: {
            model_name: 'Claude Opus 5.5 (xHigh)',
            leaderboard_publish_date: '2026-11-23',
            rank: 1,
            ...preset,
          },
        },
      ],
    });
  });
  let snapshot: BenchmarkSnapshot | undefined;
  const make = () =>
    new BenchmarkRefresh({
      dir: ws().stateDir,
      fetcher,
      logger: silentLogger,
      now: () => now,
      apply: (value) => {
        snapshot = value;
      },
    });
  const source = (id: BenchmarkFeed) => snapshot?.sources.find((entry) => entry.id === id);
  const first = make();
  const sibling = make();
  expect(snapshot?.version).toBeNull();
  first.start();
  await Promise.all([first.refresh(), first.refresh(), sibling.refresh()]);
  await sibling.refresh();
  sibling.stop();
  first.stop();
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(snapshot?.sources.map(({ id, rows }) => [id, rows])).toEqual(BENCHMARK_FEEDS.map((id) => [id, 1]));
  expect(snapshot?.results.find((row) => row.source === 'arena-webdev')).toMatchObject({
    effort: 'xhigh',
    harness: null,
  });
  expect(snapshot?.results.find((row) => row.source === 'swe-bench-live')).toMatchObject({
    effort: 'medium',
    harness: 'claude-code',
    value: 0.75,
  });
  const version = snapshot?.version;

  now = '2026-12-02T08:59:59.000Z';
  const restart = make();
  expect(snapshot?.version).toBe(version);
  await restart.refresh();
  expect(fetcher).toHaveBeenCalledTimes(5);

  now = '2026-12-02T09:00:00.000Z';
  corrupt = true;
  await restart.refresh();
  expect(fetcher).toHaveBeenCalledTimes(9);
  expect(source('arena-code')).toMatchObject({
    refreshed_at: '2026-12-01T09:00:00.000Z',
    attempted_at: now,
    rows: 1,
    error: expect.any(String),
  });
  expect(source('swe-bench-live')).toMatchObject({ refreshed_at: now, rows: 1, error: null });
  expect(snapshot?.version).toBe(version);
  restart.stop();
});
