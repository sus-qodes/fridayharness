/**
 * Finding Antigravity on this machine (plan M8b.3): the CLI `agy` and the desktop App. Both run the
 * same agent and read the same `.agents/` files, so either one is enough for attach mode. Reading
 * a version runs `agy --version` and nothing else: no conversation, no sign-in, no model call.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The host version Friday's Antigravity files were written from (its documentation, 2026-10-18). */
export const DOCUMENTED_VERSION = '1.4';

/**
 * The oldest CLI whose hooks Friday's files suit: workspace hooks load after a folder is trusted
 * from 1.1.1, and an answer without a decision is read without an error from 1.0.16.
 */
export const HOOKS_MIN = '1.1.1';

/** Hook and settings files with a byte-order mark load from this CLI version on. */
export const BOM_SAFE = '1.3.1';

export interface AntigravityInstall {
  kind: 'cli' | 'app';
  /** The executable found. */
  binary: string;
  /** Its version, or null when it could not be read (never guessed). */
  version: string | null;
  source: 'AGY_BIN' | 'PATH' | 'per-user' | 'per-machine';
}

export interface AntigravityFound {
  cli: AntigravityInstall | null;
  app: AntigravityInstall | null;
  /** Every place looked at, in order. */
  checked: string[];
  /** A command shim found where the executable was expected, which Friday does not run. */
  shim: string | null;
}

/** Reads a version from `agy --version`: the first `x.y.z` it prints, or null. */
export function agyVersion(binary: string): string | null {
  try {
    const out = execFileSync(binary, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 15_000,
    });
    return parseVersion(out);
  } catch {
    return null;
  }
}

export function parseVersion(text: string): string | null {
  return /(\d+\.\d+\.\d+)/.exec(text)?.[1] ?? null;
}

/** The App's own product version, or the package version on installations that only provide that. */
function appVersion(exe: string): string | null {
  for (const rel of [
    ['resources', 'app', 'product.json'],
    ['resources', 'app', 'package.json'],
  ]) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(path.dirname(exe), ...rel), 'utf8'));
      for (const value of [manifest?.ideVersion, manifest?.version]) {
        const version = typeof value === 'string' ? parseVersion(value) : null;
        if (version) return version;
      }
    } catch {
      // not there, or not readable
    }
  }
  return null;
}

/**
 * Looks for the CLI in `AGY_BIN`, then `PATH`, then its per-user install folder
 * (`%LOCALAPPDATA%\agy\bin`), then the per-machine folder one vendor page names; and for the App in
 * the per-user and per-machine program folders (where the App installs is not documented). A
 * `.cmd` shim is not run: it needs a shell. `readVersion` is replaced in tests.
 */
export function findAntigravity(
  env: NodeJS.ProcessEnv = process.env,
  readVersion: (binary: string) => string | null = agyVersion,
): AntigravityFound {
  const win = process.platform === 'win32';
  const checked: string[] = [];
  let shim: string | null = null;
  const exe = win ? 'agy.exe' : 'agy';

  const onPath = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const cliCandidates: Array<[string, AntigravityInstall['source']]> = [];
  if (env.AGY_BIN) cliCandidates.push([env.AGY_BIN, 'AGY_BIN']);
  for (const dir of onPath) cliCandidates.push([path.join(dir, exe), 'PATH']);
  if (win) {
    const local = env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    cliCandidates.push([path.join(local, 'agy', 'bin', exe), 'per-user']);
    const home = env.USERPROFILE ?? env.HOME ?? (env === process.env ? os.homedir() : undefined);
    if (home) cliCandidates.push([path.join(home, '.gemini', 'bin', exe), 'per-user']);
    if (env.ProgramFiles ?? env.PROGRAMFILES)
      cliCandidates.push([
        path.join((env.ProgramFiles ?? env.PROGRAMFILES) as string, 'Google', 'antigravity-cli', exe),
        'per-machine',
      ]);
  } else {
    const home = env.HOME ?? (env === process.env ? os.homedir() : undefined);
    if (home) cliCandidates.push([path.join(home, '.gemini', 'bin', exe), 'per-user']);
  }
  let cli: AntigravityInstall | null = null;
  for (const [binary, source] of cliCandidates) {
    checked.push(binary);
    if (!existsSync(binary)) {
      const cmd = binary.replace(/\.exe$/i, '.cmd');
      if (win && !shim && cmd !== binary && existsSync(cmd)) shim = cmd;
      continue;
    }
    cli = { kind: 'cli', binary, version: readVersion(binary), source };
    break;
  }

  const appCandidates: Array<[string, AntigravityInstall['source']]> = [];
  if (win) {
    const local = env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    const pf = env.ProgramFiles ?? env.PROGRAMFILES;
    for (const [folder, shimName] of [
      ['Antigravity IDE', 'antigravity-ide.cmd'],
      ['Antigravity', 'antigravity.cmd'],
    ] as const) {
      const executable = `${folder}.exe`;
      appCandidates.push([path.join(local, 'Programs', folder, executable), 'per-user']);
      if (pf) appCandidates.push([path.join(pf, folder, executable), 'per-machine']);
      // The IDE can be installed on a custom drive. Look beside the shipped launcher without running it.
      for (const dir of onPath) {
        if (existsSync(path.join(dir, shimName))) appCandidates.push([path.join(dir, '..', executable), 'PATH']);
      }
    }
  } else if (process.platform === 'darwin') {
    appCandidates.push(['/Applications/Antigravity.app', 'per-machine']);
    appCandidates.push([path.join(os.homedir(), 'Applications', 'Antigravity.app'), 'per-user']);
  }
  let app: AntigravityInstall | null = null;
  for (const [binary, source] of appCandidates) {
    checked.push(binary);
    if (!existsSync(binary)) continue;
    app = { kind: 'app', binary, version: win ? appVersion(binary) : null, source };
    break;
  }
  return { cli, app, checked, shim };
}

/**
 * The oldest CLI Friday starts itself (spawn mode, 2026-12-02): the one it was measured on. Its
 * headless mode reads the task from standard input as stream-json, loads a plugin's hooks and MCP
 * servers in a folder it never trusted, carries out a hook's `auto_approve` and `deny`, and blocks
 * a call whose hook crashed or timed out.
 */
export const SPAWN_MIN = '1.5.15';

/** `a` compared with `b` by their numbers: negative, zero or positive (the hooks package's own). */
export { compareVersions } from '@friday/adapter-claude';

/** Names that look like a secret, which no host gets from Friday's environment. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)/i;
/** Antigravity's own way to reach the Gemini API by key (`modelProvider: "gemini"`), when its person set one. */
const AGY_LOGIN = new Set(['GEMINI_API_KEY']);

/**
 * The environment of an Antigravity session Friday's spawn adapter starts: the adapter's own,
 * without Friday's variables (the state folder its hook launcher reads stays), without the
 * variables of a Claude Code or Cursor session the adapter itself runs in, and without anything
 * that looks like a secret, except Antigravity's own key. Antigravity's sign-in is its own: it
 * keeps it where it does, and Friday neither reads nor passes it (Google's terms, 2026-11-30).
 */
export function antigravityEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (upper.startsWith('FRIDAY_') && upper !== 'FRIDAY_STATE_DIR') continue;
    if (upper.startsWith('CLAUDE') || upper.startsWith('CURSOR_') || upper === 'MCP_CONNECTION_NONBLOCKING') continue;
    if (SECRET_NAME.test(k) && !AGY_LOGIN.has(upper)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * The models this Antigravity offers (`agy models`: no conversation, no model call, nothing of the
 * person's quota): their ids, or null when the list could not be read (not signed in, offline).
 */
export function agyModels(binary: string, timeout = 30_000): { id: string; label: string }[] | null {
  try {
    const out = execFileSync(binary, ['models'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout,
    });
    return parseModels(out);
  } catch {
    return null;
  }
}

/** `<id>\t<label>` lines, as `agy models` prints them (CLI 1.5.15); other lines are left out. */
export function parseModels(text: string): { id: string; label: string }[] {
  const models: { id: string; label: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-z0-9][a-z0-9._:-]{1,99})\s+(\S.*)$/.exec(line.trim());
    if (m?.[1] && m[2]) models.push({ id: m[1], label: m[2].trim() });
  }
  return models;
}
