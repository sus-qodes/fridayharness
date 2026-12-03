import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CodexInstall {
  /** The executable Friday starts (`codex app-server`), or null when none was found. */
  binary: string | null;
  /** Its version (`codex --version`), when it answered. */
  version: string | null;
  /** Why none can be used, in words for the operator. */
  problem: string | null;
  /** Where Friday looked, in order. */
  checked: string[];
}

/**
 * Finds the Codex executable: `CODEX_BIN`, then `PATH`, then the standalone installer's folder on
 * Windows (`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`). A `.cmd` shim (an npm install) is not
 * used: Friday speaks to the host over stdio inside a process group, which needs the executable.
 */
export function findCodex(env: NodeJS.ProcessEnv = process.env): CodexInstall {
  const checked: string[] = [];
  const win = process.platform === 'win32';
  const candidates: string[] = [];
  if (env.CODEX_BIN) candidates.push(env.CODEX_BIN);
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) candidates.push(path.join(dir, win ? 'codex.exe' : 'codex'));
  if (win && env.LOCALAPPDATA) {
    candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
  }
  // Codex installed without being on PATH (2026-12-03): inside an npm install, and the one OpenAI's
  // VS Code extension carries.
  if (win) candidates.push(...npmCodex(env), ...extensionCodex(env));
  let shim: string | null = null;
  for (const c of candidates) {
    checked.push(c);
    if (!existsSync(c)) {
      if (win && !shim && existsSync(c.replace(/\.exe$/i, '.cmd'))) shim = c.replace(/\.exe$/i, '.cmd');
      continue;
    }
    let version: string | null = null;
    try {
      const out = execFileSync(c, ['--version'], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
      version = out.trim().split(/\s+/).pop() ?? null;
    } catch {
      // it exists but did not answer: the doctor says so
    }
    return { binary: c, version, problem: null, checked };
  }
  return {
    binary: null,
    version: null,
    problem: shim
      ? `only the npm shim ${shim} was found; Friday needs the codex executable: install the standalone Codex, or set CODEX_BIN to codex.exe`
      : 'Codex was not found: install it, or set CODEX_BIN to the codex executable',
    checked,
  };
}

/** Names that look like a secret, which no host gets from Friday's environment. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)/i;
/** Codex's own login and home, which it needs (its shell policy keeps them from its commands). */
const CODEX_OWN = new Set(['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME']);

/**
 * The environment the host runs with: the adapter's own, without Friday's variables and without
 * anything that looks like a secret, except Codex's own login (ADR-0032 §2).
 */
export function hostEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || /^FRIDAY_/i.test(k)) continue;
    if (SECRET_NAME.test(k) && !CODEX_OWN.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

/**
 * The Windows executable inside a global npm install of Codex: npm puts its platform package
 * (`@openai/codex-win32-x64`, which holds `vendor/x86_64-pc-windows-msvc/bin/codex.exe` in 0.173.0)
 * under the package, or beside it.
 */
export function npmCodex(env: NodeJS.ProcessEnv = process.env): string[] {
  const appData = env.APPDATA;
  if (!appData) return [];
  const modules = path.join(appData, 'npm', 'node_modules', '@openai');
  const exe = ['vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'];
  return [
    path.join(modules, 'codex', 'node_modules', '@openai', 'codex-win32-x64', ...exe),
    path.join(modules, 'codex-win32-x64', ...exe),
  ];
}

/** `major.minor.patch` of an extension folder's name, for picking the newest. */
const versionParts = (name: string) => (/-(\d+)\.(\d+)\.(\d+)/.exec(name) ?? []).slice(1, 4).map(Number);

/**
 * The Codex executable OpenAI's VS Code extension carries (`openai.chatgpt-<version>-win32-x64`,
 * seen on 2026-12-03 at `bin/windows-x86_64/codex.exe`), in VS Code and the editors built on it:
 * the newest installed version's first.
 */
export function extensionCodex(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.USERPROFILE ?? env.HOME ?? os.homedir();
  const out: string[] = [];
  for (const editor of ['.vscode', '.vscode-insiders', '.cursor', '.antigravity']) {
    const dir = path.join(home, editor, 'extensions');
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((n) => /^openai\.chatgpt-\d+\.\d+\.\d+.*-win32-x64$/i.test(n));
    } catch {
      continue;
    }
    names.sort((a, b) => {
      const x = versionParts(a);
      const y = versionParts(b);
      for (let i = 0; i < 3; i += 1) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
      return 0;
    });
    for (const n of names) out.push(path.join(dir, n, 'bin', 'windows-x86_64', 'codex.exe'));
  }
  return out;
}
