import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  formatWorkerFallback,
  parseWorkerFallback,
  setWorkerPreference,
  type WorkerFallbackChoice,
  WorkerPreference,
  workerPreference,
} from './worker-preferences.js';

/** A person's own model, effort and fallback for a kind of work (`worker-<role>.json`), in a temporary state folder. */

const ROLE = 'backend_engineer';
let state: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  state = mkdtempSync(path.join(tmpdir(), 'friday-worker-pref-'));
  env = { FRIDAY_STATE_DIR: state };
});
afterEach(() => {
  rmSync(state, { recursive: true, force: true });
});
const file = (role = ROLE) => path.join(state, `worker-${role}.json`);
const stored = () => JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>;

describe('a saved worker preference', () => {
  it('reads back what was saved, the fallback with it', () => {
    expect(workerPreference(ROLE, env)).toBeNull();
    const route: WorkerFallbackChoice = { mode: 'route', model: 'openai/gpt-6.1-sol', connection: 'codex' };
    setWorkerPreference(ROLE, { model: 'claude-sonnet-5-5', effort: 'high', fallback: route }, env);
    expect(stored()).toEqual({ model: 'claude-sonnet-5-5', effort: 'high', fallback: route });
    expect(workerPreference(ROLE, env)).toEqual({ model: 'claude-sonnet-5-5', effort: 'high', fallback: route });
    setWorkerPreference(ROLE, { model: null, effort: 'low', fallback: { mode: 'wait' } }, env);
    expect(workerPreference(ROLE, env)).toEqual({ model: null, effort: 'low', fallback: { mode: 'wait' } });
    // Another kind of work has its own file.
    expect(workerPreference('frontend_engineer', env)).toBeNull();
  });

  it('writes the fallback only when it is a choice: "auto" is its absence', () => {
    setWorkerPreference(ROLE, { model: 'claude-sonnet-5-5', effort: null, fallback: { mode: 'auto' } }, env);
    expect(stored()).toEqual({ model: 'claude-sonnet-5-5', effort: null });
    expect(workerPreference(ROLE, env)).toEqual({ model: 'claude-sonnet-5-5', effort: null });
    setWorkerPreference(ROLE, { model: 'claude-sonnet-5-5', effort: null }, env);
    expect(stored()).toEqual({ model: 'claude-sonnet-5-5', effort: null });
    // Null is how a preview gives "Automatic" back; sent in again, it is the same absence.
    expect(WorkerPreference.parse({ model: null, effort: 'low', fallback: null })).toEqual({
      model: null,
      effort: 'low',
      fallback: null,
    });
    setWorkerPreference(ROLE, { model: null, effort: 'low', fallback: null }, env);
    expect(stored()).toEqual({ model: null, effort: 'low' });
  });

  it('keeps a file that holds only a fallback, and removes it when nothing is chosen', () => {
    setWorkerPreference(ROLE, { model: null, effort: null, fallback: { mode: 'wait' } }, env);
    expect(stored()).toEqual({ model: null, effort: null, fallback: { mode: 'wait' } });
    expect(workerPreference(ROLE, env)).toEqual({ model: null, effort: null, fallback: { mode: 'wait' } });
    // Back to automatic in all three: nothing of the person's own is left.
    setWorkerPreference(ROLE, { model: null, effort: null, fallback: { mode: 'auto' } }, env);
    expect(existsSync(file())).toBe(false);
    setWorkerPreference(ROLE, { model: 'claude-sonnet-5-5', effort: null }, env);
    setWorkerPreference(ROLE, { model: null, effort: null }, env);
    expect(existsSync(file())).toBe(false);
    expect(workerPreference(ROLE, env)).toBeNull();
  });

  it('still reads a file saved before there was a fallback, and one from a newer Friday', () => {
    writeFileSync(file(), JSON.stringify({ model: 'claude-opus-5-5', effort: 'medium' }));
    expect(workerPreference(ROLE, env)).toEqual({ model: 'claude-opus-5-5', effort: 'medium' });
    // A key this Friday does not know is left out; the person's choices are not lost with it.
    writeFileSync(file(), JSON.stringify({ model: null, effort: 'low', fallback: { mode: 'wait' }, later: 1 }));
    expect(workerPreference(ROLE, env)).toEqual({ model: null, effort: 'low', fallback: { mode: 'wait' } });
  });

  it('reads a damaged file as no preference, and refuses to save what is not one', () => {
    for (const bad of [
      'not json',
      '[]',
      '{"model":"x"}',
      '{"model":null,"effort":"extreme"}',
      '{"model":null,"effort":null,"fallback":{"mode":"route","model":"x"}}',
      '{"model":null,"effort":null,"fallback":{"mode":"later"}}',
      '{"model":null,"effort":null,"fallback":"wait"}',
    ]) {
      writeFileSync(file(), bad);
      expect(workerPreference(ROLE, env), bad).toBeNull();
    }
    rmSync(file());
    const save = (preference: unknown) => () => setWorkerPreference(ROLE, preference as WorkerPreference, env);
    expect(save({ model: null, effort: null, fallback: { mode: 'route', model: 'x' } })).toThrow();
    expect(
      save({ model: null, effort: null, fallback: { mode: 'route', model: 'x', connection: 'Not A Tool' } }),
    ).toThrow();
    expect(save({ model: null, effort: null, fallback: { mode: 'wait', model: 'x' } })).toThrow();
    expect(save({ model: 'x', effort: null, extra: true })).toThrow();
    expect(existsSync(file())).toBe(false);
    expect(() => workerPreference('../escape', env)).not.toThrow();
    expect(() => setWorkerPreference('../escape', { model: 'x', effort: null }, env)).toThrow(/Invalid worker role/);
  });
});

describe('the fallback as the command line spells it', () => {
  it('reads auto, wait and a named route, whose model may hold a slash, a colon or an @', () => {
    expect(parseWorkerFallback('auto')).toEqual({ mode: 'auto' });
    expect(parseWorkerFallback('wait')).toEqual({ mode: 'wait' });
    expect(parseWorkerFallback('route:openai/gpt-6.1-sol@codex')).toEqual({
      mode: 'route',
      model: 'openai/gpt-6.1-sol',
      connection: 'codex',
    });
    expect(parseWorkerFallback('route:qwen2.5:7b@opencode')).toEqual({
      mode: 'route',
      model: 'qwen2.5:7b',
      connection: 'opencode',
    });
    expect(parseWorkerFallback('route:team@model@claude-code')).toEqual({
      mode: 'route',
      model: 'team@model',
      connection: 'claude-code',
    });
  });

  it('reads nothing else', () => {
    for (const bad of [
      '',
      'Auto',
      'none',
      'route',
      'route:',
      'route:claude-opus-5-5',
      'route:@codex',
      'route:claude-opus-5-5@',
      'route:claude-opus-5-5@Claude Code',
      'claude-opus-5-5@claude-code',
      `route:${'x'.repeat(101)}@codex`,
    ]) {
      expect(parseWorkerFallback(bad), bad).toBeNull();
    }
  });

  it('writes each choice the way it is read', () => {
    const choices: WorkerFallbackChoice[] = [
      { mode: 'auto' },
      { mode: 'wait' },
      { mode: 'route', model: 'openai/gpt-6.1-sol', connection: 'codex' },
    ];
    for (const choice of choices) expect(parseWorkerFallback(formatWorkerFallback(choice))).toEqual(choice);
    expect(formatWorkerFallback(null)).toBe('auto');
    expect(formatWorkerFallback(undefined)).toBe('auto');
    expect(formatWorkerFallback(choices[2])).toBe('route:openai/gpt-6.1-sol@codex');
  });
});
