import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The quota pools that ran out on this PC (2026-12-05): `<stateDir>/routing/quota-pools.json`,
 * beside the shared benchmark cache. A tool's sign-in is one quota for every project on the PC, so
 * the project that met the limit writes it here and every other project stops giving that tool
 * work until its reset, instead of each finding out with a failed attempt of its own. Read anew at
 * each decision; an entry whose time has passed counts for nothing and is dropped at the next write.
 */
export const QUOTA_POOLS_FILE = 'quota-pools.json';

export interface QuotaPoolEntry {
  /** When the quota is back (ISO). */
  until: string;
  recorded_at: string;
}
export type QuotaPools = Record<string, QuotaPoolEntry>;

const file = (dir: string) => path.join(dir, QUOTA_POOLS_FILE);

/** The pools out now, as saved; empty when nothing was saved or it cannot be read. */
export function readQuotaPools(dir: string, now: string): QuotaPools {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file(dir), 'utf8'));
  } catch {
    return {};
  }
  const pools = (raw as { pools?: unknown } | null)?.pools;
  if (!pools || typeof pools !== 'object' || Array.isArray(pools)) return {};
  const at = Date.parse(now);
  const out: QuotaPools = {};
  for (const [pool, entry] of Object.entries(pools as Record<string, unknown>)) {
    const e = entry as { until?: unknown; recorded_at?: unknown } | null;
    if (!e || typeof e.until !== 'string') continue;
    const until = Date.parse(e.until);
    if (!Number.isFinite(until) || until <= at) continue;
    out[pool] = { until: e.until, recorded_at: typeof e.recorded_at === 'string' ? e.recorded_at : now };
  }
  return out;
}

/** Writes the whole file through a temporary one beside it, so a reader never sees half of it. */
function writeQuotaPools(dir: string, pools: QuotaPools): void {
  mkdirSync(dir, { recursive: true });
  const target = file(dir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ pools }, null, 2)}\n`);
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Records that a pool is out until `until`; entries whose time has passed are dropped. A reset
 * later than the one on record replaces it, an earlier one does not: the newest word of a host
 * that is still out is the longer wait.
 */
export function recordQuotaPool(dir: string, pool: string, until: string, now: string): void {
  const pools = readQuotaPools(dir, now);
  if (Date.parse(until) <= Date.parse(now)) return;
  const known = pools[pool];
  if (known && Date.parse(known.until) >= Date.parse(until)) return;
  pools[pool] = { until, recorded_at: now };
  writeQuotaPools(dir, pools);
}

/** Takes a pool out of the file (its person said to try it again); true when it was there. */
export function clearQuotaPool(dir: string, pool: string, now: string): boolean {
  const pools = readQuotaPools(dir, now);
  if (!pools[pool]) return false;
  delete pools[pool];
  writeQuotaPools(dir, pools);
  return true;
}
