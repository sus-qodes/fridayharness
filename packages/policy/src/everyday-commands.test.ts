/**
 * Commands a new user was asked about for no reason (2026-12-10). The first small change in a fresh
 * project raised a card for `printf … >> README.md`, which vanished ten seconds later when the agent
 * edited the file another way: `echo` was a command Friday knew, `printf` was not. Beside it, the
 * tools that only read and print, and a test run named with the workspace first.
 */
import { describe, expect, it } from 'vitest';
import { classifyCommand } from './commands.js';
import { evaluate, type PolicyInput, type PolicyTask } from './evaluate.js';
import type { PathContext } from './paths.js';

const POSIX: PathContext = { projectRoot: '/home/me/shop', stateDir: '/home/me/.local/state/friday', windows: false };
const running = (write: string[]): PolicyTask => ({ task_id: 'task_1', status: 'RUNNING', scope: { write, read: [] } });
const run = (command: string, extra: Partial<PolicyInput> = {}) =>
  evaluate({
    ctx: POSIX,
    task: running(['README.md', 'docs/**']),
    action: { tool: 'Bash', kind: 'command', command },
    ...extra,
  });
const posix = (c: string) => classifyCommand(c, {}, 'posix');

describe('printf prints, as echo does', () => {
  it('alone it is a read', () => {
    expect(posix("printf '%s\\n' hello")).toMatchObject({ class: 'read.local', autonomy: 'auto' });
    expect(posix('printf "%d files\\n" 3 | tail -1')).toMatchObject({ class: 'read.local', autonomy: 'auto' });
    expect(posix("printf -v line '%s' hi")).toMatchObject({ class: 'read.local', autonomy: 'auto' });
  });

  it('into a file of the task it passes, as an edit of that file does: the card of 2026-12-09', () => {
    const r = run("printf '\\nChecked with Friday.\\n' >> README.md");
    expect(r).toMatchObject({ decision: 'allow', rule: 'command.file.write' });
    // With the tests run after it, as the agent wrote it.
    expect(run("printf '\\nChecked with Friday.\\n' >> README.md; npm test 2>&1 | tail -20").decision).toBe('allow');
    // The same line with echo always passed.
    expect(run("echo 'Checked with Friday.' >> README.md").decision).toBe('allow');
  });

  it('into a file outside the task a person is asked, with the file named', () => {
    const r = run("printf 'x' >> src/index.ts");
    expect(r.decision).toBe('ask');
    expect(r.reason).toContain('src/index.ts');
    // Outside the project it is refused, as any write there is.
    expect(run("printf 'x' > ../outside.txt").decision).not.toBe('allow');
  });

  it('a protected file stays protected, whatever prints into it or reads it', () => {
    expect(run("printf 'KEY=1' >> .env").decision).toBe('deny');
    expect(run('od -c .env').decision).toBe('deny');
    expect(run('sha256sum .env').decision).toBe('deny');
  });

  it('what it substitutes, and what its output is piped into, is still judged', () => {
    expect(posix('printf "$(rm -rf build)"').class).toBe('fs.destructive');
    expect(posix("printf '%s' `rm -rf build`").class).toBe('fs.destructive');
    expect(posix("printf 'rm -rf build' | sh")).toMatchObject({ class: 'unknown', autonomy: 'review' });
    expect(posix("printf 'rm -rf build' | bash -s")).toMatchObject({ class: 'unknown', autonomy: 'review' });
    expect(posix("printf 'x' | xargs rm").autonomy).toBe('review');
    // A variable that loads code in front of it makes it a command no rule knows, as for any read.
    expect(posix("LD_PRELOAD=./x.so printf 'x'")).toMatchObject({ class: 'unknown', autonomy: 'review' });
  });
});

describe('tools that only read and print run without asking', () => {
  it.each([
    'nl -ba README.md | tail -3',
    'tail -c 50 README.md | od -c',
    'hexdump -C README.md | head',
    'tac README.md',
    'rev README.md',
    'cmp a.txt b.txt',
    'comm -12 a.txt b.txt',
    'fold -w 80 README.md',
    'paste a.txt b.txt',
    'column -t table.txt',
    'seq 1 3',
    'du -sh node_modules',
    'df -h .',
    'realpath README.md',
    'readlink -f README.md',
    'md5sum package.json',
    'sha1sum package.json',
    'sha256sum package.json package-lock.json',
    'sha512sum package.json',
    'cksum package.json',
    'wc -l README.md && nl README.md | tail -3',
  ])('%s', (command) => {
    const c = posix(command);
    expect(c).toMatchObject({ class: 'read.local', autonomy: 'auto' });
    expect(c.writes).toBeUndefined();
  });

  it('a redirection from one of them is a write of that file, judged as one', () => {
    const c = posix('sha256sum package.json > checksums.txt');
    expect(c.class).toBe('file.write');
    expect(c.writes).toEqual({ paths: ['checksums.txt'], opaque: false });
    expect(run('sha256sum package.json > checksums.txt').decision).toBe('ask');
    expect(run('sha256sum package.json > docs/checksums.txt').decision).toBe('allow');
  });

  it('tools beside them that can write a file, or run code, still ask', () => {
    for (const c of [
      'xxd -r dump.hex out.bin',
      'tail -c 50 README.md | xxd',
      'split -l 10 big.txt part-',
      'dd if=a of=b',
      'node -e "console.log(1)"',
      'python -c "print(1)"',
      'perl -e \'unlink "x"\'',
    ]) {
      expect(posix(c).autonomy, c).toBe('review');
    }
  });
});

describe('a package manager told where to run before what to run', () => {
  it.each([
    ['pnpm --filter frontend test', 'test.local'],
    ['pnpm --filter=frontend test', 'test.local'],
    ['pnpm -F frontend run test:unit', 'test.local'],
    ['pnpm -r test', 'test.local'],
    ['pnpm --recursive run build', 'build.local'],
    ['pnpm -w lint', 'lint.local'],
    ['pnpm -s test', 'test.local'],
    ['pnpm -C frontend test', 'test.local'],
    ['pnpm --dir frontend run typecheck', 'lint.local'],
    ['pnpm -r --filter frontend test', 'test.local'],
    ['npm --prefix frontend test', 'test.local'],
    ['npm --prefix=frontend run build', 'build.local'],
    ['npm -w frontend test', 'test.local'],
    ['npm --workspace frontend run lint', 'lint.local'],
    ['npm -ws test', 'test.local'],
    ['npm --workspaces --if-present run build', 'build.local'],
    ['npm -s test', 'test.local'],
    ['yarn workspace frontend test', 'test.local'],
    ['yarn --cwd frontend test', 'test.local'],
    ['yarn -s workspace frontend build', 'build.local'],
    ['bun --cwd frontend test', 'test.local'],
    ['bun --filter frontend run build', 'build.local'],
    ['pnpm.cmd --filter frontend test 2>&1 | tail -20', 'test.local'],
  ])('%s → %s, without asking', (command, cls) => {
    expect(posix(command)).toMatchObject({ class: cls, autonomy: 'auto' });
  });

  it.each([
    // What it runs is judged as before: an install, a publish, a program of its own.
    ['pnpm --filter frontend install', 'package.install'],
    ['pnpm --filter frontend add left-pad', 'package.install'],
    ['pnpm -r publish', 'network.publish'],
    ['npm --prefix frontend ci', 'package.install'],
    ['npm -w frontend publish', 'network.publish'],
    ['yarn workspace frontend add left-pad', 'package.install'],
    ['yarn --cwd frontend publish', 'network.publish'],
    ['bun --cwd frontend install', 'package.install'],
    ['pnpm --filter frontend exec rm -rf dist', 'unknown'],
    ['pnpm -r exec rm -rf dist', 'unknown'],
    ['pnpm --filter frontend dlx cowsay hi', 'unknown'],
    ['npm --prefix frontend exec -- rimraf src', 'unknown'],
    ['pnpm --filter frontend run deploy', 'unknown'],
    // An option takes a value in one manager and none in another: `-w` is pnpm's workspace root,
    // so what follows it is the subcommand, and a word after that hides nothing.
    ['pnpm -w publish test', 'network.publish'],
    ['pnpm -w install test', 'package.install'],
    ['pnpm -r publish test', 'network.publish'],
    ['npm -s publish test', 'network.publish'],
    ['npm -ws publish test', 'network.publish'],
    ['yarn -s publish test', 'network.publish'],
    ['bun --silent publish test', 'network.publish'],
    // An option no list names is not stepped over, and neither is one whose value is missing.
    ['pnpm --config.ignore-scripts=false test', 'unknown'],
    ['pnpm --shell-mode test', 'unknown'],
    ['npm --script-shell ./x.sh test', 'unknown'],
    ['pnpm --filter -r publish', 'unknown'],
    ['pnpm --filter', 'unknown'],
    ['pnpm --filter= test', 'unknown'],
    ['npm -C frontend test', 'unknown'],
    ['pnpm -f frontend test', 'unknown'],
  ])('%s → %s, and a person is asked', (command, cls) => {
    const c = posix(command);
    expect(c.class).toBe(cls);
    expect(c.autonomy).not.toBe('auto');
  });

  it('alone they are what they were', () => {
    expect(posix('yarn').class).toBe('package.install');
    expect(posix('pnpm test').class).toBe('test.local');
    expect(posix('npm test -w frontend').class).toBe('test.local');
    expect(posix('npm run').class).toBe('unknown');
  });
});
