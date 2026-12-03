/**
 * Finding Codex where it is installed without being on PATH (2026-12-03): inside OpenAI's VS Code
 * extension (seen on the owner's computer at `bin/windows-x86_64/codex.exe`), newest version first,
 * and inside a global npm install's platform package. What is on PATH or set in CODEX_BIN still wins.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extensionCodex, findCodex, npmCodex } from './detect.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'friday-codex-find-'));
  dirs.push(d);
  return d;
};
const touch = (file: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '');
};

describe.runIf(process.platform === 'win32')('finding Codex on Windows', () => {
  it('takes the newest version of the VS Code extension, in VS Code and the editors built on it', () => {
    const home = tmp();
    const ext = (editor: string, version: string) =>
      path.join(
        home,
        editor,
        'extensions',
        `openai.chatgpt-${version}-win32-x64`,
        'bin',
        'windows-x86_64',
        'codex.exe',
      );
    touch(ext('.vscode', '26.1123.92249'));
    touch(ext('.vscode', '26.1123.101703'));
    touch(ext('.cursor', '25.900.1'));
    mkdirSync(path.join(home, '.vscode', 'extensions', 'someone.else-1.0.0'), { recursive: true });
    expect(extensionCodex({ USERPROFILE: home })).toEqual([
      ext('.vscode', '26.1123.101703'),
      ext('.vscode', '26.1123.92249'),
      ext('.cursor', '25.900.1'),
    ]);
    const found = findCodex({ USERPROFILE: home, PATH: '', LOCALAPPDATA: path.join(home, 'none') });
    expect(found.binary).toBe(ext('.vscode', '26.1123.101703'));
  });

  it('finds the executable inside an npm install, nested or beside, and still says when only the shim is there', () => {
    const appData = tmp();
    const npm = path.join(appData, 'npm');
    const exe = ['vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'];
    expect(npmCodex({ APPDATA: appData })).toEqual([
      path.join(npm, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', ...exe),
      path.join(npm, 'node_modules', '@openai', 'codex-win32-x64', ...exe),
    ]);
    const env = { APPDATA: appData, USERPROFILE: tmp(), PATH: npm, LOCALAPPDATA: path.join(appData, 'none') };
    touch(path.join(npm, 'codex.cmd'));
    expect(findCodex(env).problem).toMatch(/only the npm shim/);
    const nested = path.join(
      npm,
      'node_modules',
      '@openai',
      'codex',
      'node_modules',
      '@openai',
      'codex-win32-x64',
      ...exe,
    );
    touch(nested);
    expect(findCodex(env).binary).toBe(nested);
  });

  it('prefers CODEX_BIN and PATH over the new places', () => {
    const home = tmp();
    const onPath = path.join(home, 'bin', 'codex.exe');
    touch(onPath);
    touch(
      path.join(home, '.vscode', 'extensions', 'openai.chatgpt-1.0.0-win32-x64', 'bin', 'windows-x86_64', 'codex.exe'),
    );
    expect(
      findCodex({ USERPROFILE: home, PATH: path.join(home, 'bin'), LOCALAPPDATA: path.join(home, 'none') }).binary,
    ).toBe(onPath);
  });
});
