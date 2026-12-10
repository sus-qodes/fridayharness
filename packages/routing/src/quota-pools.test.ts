import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { clearQuotaPool, QUOTA_POOLS_FILE, readQuotaPools, recordQuotaPool } from './quota-pools.js';

const T0 = Date.parse('2026-12-05T10:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const HOUR = 3_600_000;

describe('the quota pools of this PC', () => {
  const dirs: string[] = [];
  const dir = () => {
    const d = mkdtempSync(path.join(tmpdir(), 'quota-pools-'));
    dirs.push(d);
    return path.join(d, 'routing');
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('reads nothing where nothing was written, or where the file is not what it wrote', () => {
    const d = dir();
    expect(readQuotaPools(d, at(0))).toEqual({});
    recordQuotaPool(d, 'codex', at(HOUR), at(0));
    writeFileSync(path.join(d, QUOTA_POOLS_FILE), 'not json');
    expect(readQuotaPools(d, at(0))).toEqual({});
  });

  it('keeps a pool until its reset, and the later of two resets', () => {
    const d = dir();
    recordQuotaPool(d, 'codex', at(2 * HOUR), at(0));
    recordQuotaPool(d, 'codex', at(HOUR), at(1000));
    expect(readQuotaPools(d, at(HOUR + 1))).toEqual({
      codex: { until: at(2 * HOUR), recorded_at: at(0) },
    });
    expect(readQuotaPools(d, at(2 * HOUR))).toEqual({});
  });

  it('drops what has expired when it writes, and clears one pool', () => {
    const d = dir();
    recordQuotaPool(d, 'codex', at(HOUR), at(0));
    recordQuotaPool(d, 'claude-code', at(3 * HOUR), at(2 * HOUR));
    const stored = JSON.parse(readFileSync(path.join(d, QUOTA_POOLS_FILE), 'utf8'));
    expect(Object.keys(stored.pools)).toEqual(['claude-code']);
    expect(clearQuotaPool(d, 'claude-code', at(2 * HOUR))).toBe(true);
    expect(readQuotaPools(d, at(2 * HOUR))).toEqual({});
  });
});
