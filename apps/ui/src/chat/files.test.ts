import { describe, expect, it } from 'vitest';
import { prose } from '../ui/prose.js';
import { type FileRef, linkFiles, projectFile } from './files.js';

const ROOT = 'C:/demo/shop';
const COPY = 'C:/demo/shop/.friday/worktrees/task_1';

describe('projectFile', () => {
  const roots = { root: ROOT, workspace: COPY };

  it('keeps a path of the project as it is written, with forward slashes', () => {
    expect(projectFile('src/menu/menu.service.ts', roots)).toBe('src/menu/menu.service.ts');
    expect(projectFile('./src\\menu\\menu.service.ts', roots)).toBe('src/menu/menu.service.ts');
    expect(projectFile('package.json', roots)).toBe('package.json');
  });

  it('maps the copy the agent worked in, and the project folder, to the project’s own file', () => {
    expect(projectFile(`${COPY}/src/a.ts`, roots)).toBe('src/a.ts');
    expect(projectFile('c:\\demo\\shop\\.friday\\worktrees\\task_1\\src\\a.ts', roots)).toBe('src/a.ts');
    expect(projectFile(`${ROOT}/src/b.ts`, roots)).toBe('src/b.ts');
  });

  it('leaves alone what leads out of the project', () => {
    expect(projectFile('../secrets/key.txt', roots)).toBeNull();
    expect(projectFile('src/../../key.txt', roots)).toBeNull();
    expect(projectFile('C:/Windows/system32/drivers/etc/hosts.txt', roots)).toBeNull();
    expect(projectFile('/etc/passwd.txt', roots)).toBeNull();
    expect(projectFile('D:relative.ts', roots)).toBeNull();
    expect(projectFile('', roots)).toBeNull();
  });
});

describe('linkFiles', () => {
  function linked(text: string, workspace: string | null = null) {
    const opened: FileRef[] = [];
    const body = prose(text);
    linkFiles(body, { root: ROOT, workspace }, (ref) => opened.push(ref));
    const links = Array.from(body.querySelectorAll<HTMLButtonElement>('button.ch-file'));
    return { body, links, opened };
  }

  it('turns a file name in code into a button that opens the project’s file at its line', () => {
    const { links, opened, body } = linked('The rounding is in `src/menu/menu.service.ts:42`, in roundPrice.');
    expect(links).toHaveLength(1);
    expect(links[0]?.textContent).toBe('src/menu/menu.service.ts:42');
    expect(links[0]?.type).toBe('button');
    links[0]?.click();
    expect(opened).toEqual([{ path: 'src/menu/menu.service.ts', line: 42 }]);
    // A button, never an address in the page.
    expect(body.querySelector('a')).toBeNull();
  });

  it('links a path with a folder in running text, and a bare file name only inside code', () => {
    const { links, opened } = linked('See src/menu/price.ts and `package.json`; menu.service.ts is only a word here.');
    expect(links.map((l) => l.textContent)).toEqual(['src/menu/price.ts', 'package.json']);
    for (const l of links) l.click();
    expect(opened).toEqual([{ path: 'src/menu/price.ts' }, { path: 'package.json' }]);
  });

  it('opens the project’s file for a path written inside the copy the agent worked in', () => {
    const { links, opened } = linked(`Changed \`${COPY}/src/a.ts:7\`.`, COPY);
    links[0]?.click();
    expect(opened).toEqual([{ path: 'src/a.ts', line: 7 }]);
  });

  it('leaves ordinary words, code that is not a file, and paths out of the project as text', () => {
    const { links, body } = linked(
      'Use `ctx.store` and `a/b` and and/or; never `../outside/key.ts` or `C:/Windows/win.ini`. Version 1.2/3.4 too.',
    );
    expect(links).toHaveLength(0);
    expect(body.textContent).toContain('../outside/key.ts');
  });

  it('does not touch fenced code, and links nothing without a project folder', () => {
    const fenced = linked('```\nsrc/menu/price.ts\n```');
    expect(fenced.links).toHaveLength(0);
    const opened: FileRef[] = [];
    const body = prose('See `src/a.ts`.');
    linkFiles(body, { root: null }, (ref) => opened.push(ref));
    expect(body.querySelector('button')).toBeNull();
  });

  it('keeps hostile text as text', () => {
    const { body } = linked('<img src=x onerror=alert(1)> in src/a/b.ts');
    expect(body.querySelector('img')).toBeNull();
    expect(body.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});
