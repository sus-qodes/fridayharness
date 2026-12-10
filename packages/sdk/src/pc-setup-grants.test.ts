import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pcSetupGrants } from './provider-trust.js';

/** What PC setup allows (`pc-setup.json`, written by the desktop app), read from a temporary state folder. */

let state: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  state = mkdtempSync(path.join(tmpdir(), 'friday-pc-setup-'));
  env = { FRIDAY_STATE_DIR: state };
});
afterEach(() => {
  rmSync(state, { recursive: true, force: true });
});
const write = (content: unknown) =>
  writeFileSync(path.join(state, 'pc-setup.json'), typeof content === 'string' ? content : JSON.stringify(content));
const UNKNOWN = { known: false, complete: false, disabled: [] };

describe('what PC setup allows', () => {
  it('is unknown without the file: a PC that never ran the desktop setup turns nothing off', () => {
    expect(pcSetupGrants(env)).toEqual(UNKNOWN);
    // A state folder that does not exist at all reads the same.
    expect(pcSetupGrants({ FRIDAY_STATE_DIR: path.join(state, 'nowhere') })).toEqual(UNKNOWN);
  });

  it('reads the finished setup and the connections turned off, anew at every call', () => {
    write({ version: 1, complete: true, disabled_connections: ['codex'], updated_at: '2026-12-05T10:00:00Z' });
    expect(pcSetupGrants(env)).toEqual({ known: true, complete: true, disabled: ['codex'] });
    // An unfinished setup is known too, and its switches already hold.
    write({ version: 1, complete: false, disabled_connections: ['api-openai', 'codex', 'codex'] });
    expect(pcSetupGrants(env)).toEqual({ known: true, complete: false, disabled: ['api-openai', 'codex'] });
    write({ version: 1, complete: true, disabled_connections: [], updated_at: '2026-12-05T11:00:00Z', later: true });
    expect(pcSetupGrants(env)).toEqual({ known: true, complete: true, disabled: [] });
    // Saved with a byte-order mark (an editor on Windows): what was turned off still holds.
    write(`\uFEFF${JSON.stringify({ version: 1, complete: true, disabled_connections: ['antigravity'] })}`);
    expect(pcSetupGrants(env)).toEqual({ known: true, complete: true, disabled: ['antigravity'] });
  });

  it('reads a file it cannot make sense of as unknown', () => {
    for (const bad of [
      '',
      '{ not json',
      'null',
      '[]',
      '"codex"',
      { complete: true, disabled_connections: [] },
      { version: 2, complete: true, disabled_connections: [] },
      { version: '1', complete: true, disabled_connections: [] },
      { version: 1, disabled_connections: [] },
      { version: 1, complete: 'yes', disabled_connections: [] },
      { version: 1, complete: true },
      { version: 1, complete: true, disabled_connections: 'codex' },
      { version: 1, complete: true, disabled_connections: ['codex', 7] },
    ]) {
      write(bad);
      expect(pcSetupGrants(env), JSON.stringify(bad)).toEqual(UNKNOWN);
    }
  });
});
