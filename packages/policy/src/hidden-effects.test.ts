/**
 * Commands that look like reads but run a program or write a file. Most were found by running the
 * command tests of GRAVITAS (github.com/udaysharmadev/Gravitas, MIT licence, © Uday Sharma) through
 * Friday's classifier on 2026-12-03, the rest by checking their neighbours: each passed without
 * asking. What they hide must reach a human; the everyday reads beside them must still pass.
 */
import { describe, expect, it } from 'vitest';
import { classifyCommand, shellWrites } from './commands.js';

const posix = (c: string) => classifyCommand(c, {}, 'posix');

describe('sed', () => {
  it.each([
    "sed -n '1,200p' src/app.ts",
    'sed -n 1,50p a.ts',
    'sed -n \'120,180p\' "src/my file.ts"',
    "sed -n '$p' a.ts",
    "sed -n '/^export/p' a.ts",
    "sed -n '/start/,/end/p' a.ts",
    "sed 's/foo/bar/g' a.ts",
    "sed -E 's/(a|b)+/x/g' a.ts",
    "sed 's|/usr/bin|/bin|' a.ts",
    "sed '/^$/d' a.ts",
    "sed -n '10q;p' a.ts",
    "sed '1!G;h;$!d' a.ts",
    "sed ':a;N;$!ba;s/\\n/ /g' a.ts",
    "sed -n 'l' a.ts",
    "sed -e 's/a/b/' -e 's/c/d/' a.ts",
    "sed --expression='s/a/b/' a.ts",
    // A `w` or an `e` inside a pattern or a replacement is text.
    "sed -n '/weekly/p' a.ts",
    "sed 's/wrong/right/' a.ts",
    "sed 's/e/E/g' a.ts",
    "sed -n 's/^version: //p' package.yaml",
    "sed -n '/error/{p;q}' a.ts",
    "sed '0,/old/s//new/' a.ts",
    "sed -n '2~3p' a.ts",
    "sed '/x/I,+2d' a.ts",
    "sed 'y/abc/xyz/' a.ts",
    "sed '/^#/d;/^$/d' a.ts",
    "sed 's/a/b/w /dev/stdout' a.ts",
    "git log --oneline | sed -n '1,5p'",
    // With --sandbox, sed refuses e, w and r.
    "sed --sandbox 's/a/b/w out' a.ts",
    'sed --version',
  ])('reads: %s', (c) => {
    expect(['read.local', 'git.read']).toContain(posix(c).class);
    expect(posix(c).autonomy).toBe('auto');
  });

  it.each([
    "sed '1e rm x' f",
    "sed 's/x/id/e' f",
    "sed -n 'e touch y' f",
    'sed -f prog.sed f',
    'sed --file=prog.sed f',
    'sed -nf prog.sed f',
  ])('runs what no rule knows: %s', (c) => {
    expect(posix(c).class).toBe('unknown');
  });

  it.each([
    "sed -n 'w out.txt' f",
    "sed 's/a/b/w out' f",
    "sed -e 's/a/b/W out' f",
    "sed -n '1,5w out' f",
    "sed -n '/err/w errors.txt' f",
    "sed -n -e 'p' -e 'w out' f",
    'sed -i s/a/b/ f',
    'sed --in-place s/a/b/ f',
    'sed --in-place=.bak s/a/b/ f',
    'sed -ni s/a/b/ f',
    'sed -Ei s/a/b/ f',
    'sed -ri s/a/b/ f',
    'sed s/a/b/ -i f',
  ])('writes: %s', (c) => {
    expect(posix(c).class).toBe('file.write');
    expect(posix(c).autonomy).not.toBe('auto');
  });

  it('names the files an in-place edit writes, and cannot name where a script writes or what it runs', () => {
    expect(shellWrites('sed -ni s/a/b/ src/a.ts', 'posix')).toEqual({ paths: ['src/a.ts'], opaque: false });
    expect(shellWrites("sed 's/a/b/w out' src/a.ts", 'posix').opaque).toBe(true);
    expect(shellWrites("sed '1e rm x' src/a.ts", 'posix').opaque).toBe(true);
    expect(shellWrites('sed -i -f prog.sed src/a.ts', 'posix').opaque).toBe(true);
  });
});

describe('awk', () => {
  it.each([
    "awk '{print $1}' a.txt",
    "awk -F: '{print $2}' a.txt",
    "awk -F ',' '{print $3}' a.csv",
    "awk 'NR>=10 && NR<=20' a.ts",
    "awk '/foo|bar/' a.ts",
    "awk 'NR==1 || NR==5' a.ts",
    "awk '{s+=$1} END {print s}' a.txt",
    "awk '$3 > 100 { print $1 }' a.txt",
    "awk 'length > 120' a.ts",
    "awk -v n=5 'NR==n' a.ts",
    'awk \'{printf "%s | %s\\n", $1, $2}\' a.txt',
    'awk \'{ print $1 > "/dev/stderr" }\' a.txt',
    'awk \'{ print $1 >> "/dev/stderr" }\' a.txt',
    "git log --format=%an | awk '{c[$0]++} END {for (a in c) print c[a], a}'",
  ])('reads: %s', (c) => {
    expect(['read.local', 'git.read']).toContain(posix(c).class);
    expect(posix(c).autonomy).toBe('auto');
  });

  it.each([
    'awk \'BEGIN{system("rm -rf x")}\'',
    'awk \'{print | "sh"}\' f',
    'awk \'{ "date" | getline d; print d }\' f',
    'awk \'{ print |& "cat" }\' f',
    'awk -f prog.awk f',
    'awk -fprog.awk f',
    "awk -i lib.awk '{print}' f",
    'awk \'@include "x.awk"; {print}\' f',
  ])('runs what no rule knows: %s', (c) => {
    expect(posix(c).class).toBe('unknown');
  });

  it.each(['awk \'{print > "out.txt"}\' f', 'awk \'{print $1 >> "log.txt"}\' f', "awk -i inplace '{print}' f"])(
    'writes: %s',
    (c) => {
      expect(posix(c).class).toBe('file.write');
    },
  );
});

describe('a variable set in front that loads code or names the program', () => {
  it.each([
    'LD_PRELOAD=/tmp/x.so ls',
    'env LD_PRELOAD=/tmp/x.so ls',
    'LD_LIBRARY_PATH=/tmp/evil ls',
    'DYLD_INSERT_LIBRARIES=/tmp/x.dylib ls',
    'GIT_PAGER=./evil git log',
    'PAGER=./evil git log',
    'GIT_EXTERNAL_DIFF=./evil git diff',
    'GIT_EDITOR=./evil git status',
    'sudo GIT_PAGER=./evil git log',
    'GIT_CONFIG_PARAMETERS="\'core.pager=./evil\'" git log',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=./evil git log',
    'NODE_OPTIONS=--require=./evil.js node -v',
    'BASH_ENV=./evil bash -c ls',
    'PATH=./bin:$PATH git status',
    'bash -c "GIT_PAGER=./evil git log"',
    'PATH=./bin',
  ])('makes a read ask: %s', (c) => {
    expect(posix(c).autonomy).not.toBe('auto');
  });

  it('in PowerShell too', () => {
    const c = classifyCommand("$env:GIT_PAGER = './evil'; git log", {}, 'powershell');
    expect(c.autonomy).not.toBe('auto');
    expect(classifyCommand("$env:CI = '1'; npm test", {}, 'powershell').autonomy).toBe('auto');
  });

  it.each([
    ['CI=1 npm test', 'test.local'],
    ['NODE_ENV=test npm test', 'test.local'],
    ['FORCE_COLOR=0 git log', 'git.read'],
    ['LANG=C git status', 'git.read'],
    // A test run or a build runs the project's own code already.
    ['PYTHONPATH=src pytest', 'test.local'],
    ['NODE_OPTIONS=--max-old-space-size=4096 npm run build', 'build.local'],
  ])('leaves the rest as they are: %s', (c, cls) => {
    expect(posix(c).class).toBe(cls);
    expect(posix(c).autonomy).toBe('auto');
  });
});

describe('a program run from a dotted folder, and cmd’s @', () => {
  it.each([
    ".venv/bin/python -c 'import os'",
    '.venv/bin/python x.py',
    '.venv/bin/pip install x',
    '.git/hooks/pre-commit',
    '.husky/pre-commit',
    '.venv/bin/python $(echo x)',
    '*.sh',
  ])('asks a human: %s', (c) => {
    expect(posix(c).autonomy).not.toBe('auto');
  });

  it("still reads a member of what PowerShell's brackets return", () => {
    for (const c of ['(Get-Content x).Length', '(Get-ChildItem src | Measure-Object).Count']) {
      expect(classifyCommand(c, {}, 'powershell').autonomy).toBe('auto');
    }
  });

  it('judges what follows the @ in cmd', () => {
    expect(classifyCommand('@del /s /q x', {}, 'cmd').class).toBe('fs.destructive');
    expect(classifyCommand('@rd /s /q build', {}, 'cmd').class).toBe('fs.destructive');
    expect(classifyCommand('cmd /c "@del /s /q x"').class).toBe('fs.destructive');
    expect(classifyCommand('@echo off', {}, 'cmd').autonomy).toBe('auto');
  });
});

describe('reads that run a program or write a file', () => {
  it.each([
    ['rg --pre ./hook foo', 'unknown'],
    ['rg --pre=./hook foo', 'unknown'],
    ['sort -o out.txt f', 'file.write'],
    ['sort --output=out.txt f', 'file.write'],
    ['sort -ro out.txt f', 'file.write'],
    ['uniq a.txt b.txt', 'file.write'],
    ['git diff --output=out.patch', 'file.write'],
    ['git show --output out.txt HEAD', 'file.write'],
    ['git log --output=o', 'file.write'],
  ])('%s', (c, cls) => {
    expect(posix(c).class).toBe(cls);
    expect(posix(c).autonomy).not.toBe('auto');
  });

  it.each([
    'rg -n foo src',
    "rg --pre-glob '*.pdf' foo",
    'sort f',
    'sort -k2,2 -t, f',
    'sort -u -n -r f',
    'uniq -c f',
    'uniq -f 2 f',
    'sort f | uniq -c',
    'git diff --output-indicator-new=+',
  ])('still reads: %s', (c) => {
    expect(posix(c).autonomy).toBe('auto');
  });
});

describe('git branch', () => {
  it.each([
    'git branch',
    'git branch -a',
    'git branch -r',
    'git branch -vv',
    'git branch --list',
    "git branch --list 'feat*'",
    "git branch -l 'feat*'",
    'git branch --show-current',
    'git branch --contains HEAD',
    'git branch --merged main',
    'git branch --no-merged',
    'git branch --points-at HEAD',
    'git branch --sort=-committerdate',
    "git branch --format '%(refname:short)'",
    'git branch --column',
  ])('lists: %s', (c) => {
    expect(posix(c).class).toBe('git.read');
  });

  it.each([
    'git branch newbranch',
    'git branch feat HEAD~1',
    'git branch -u origin/main',
    'git branch --set-upstream-to=origin/main',
    'git branch --unset-upstream',
    'git branch -f main HEAD~5',
    'git branch --force main HEAD~5',
    'git branch -m old new',
    'git branch -M old new',
    'git branch -c old new',
    'git branch --edit-description',
    'git branch -D feat',
  ])('changes the repository: %s', (c) => {
    expect(posix(c).class).toBe('git.mutate');
  });
});
