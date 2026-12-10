/**
 * File names in a reply become links to the person's own file (2026-12-05, CHAT_PLAN point 23).
 * An agent names files as it saw them: relative to the project, or with the full path of the copy
 * it worked in. A link always opens the file in the project folder, never in that copy, through
 * the platform's own "open in the editor"; it is a button, and no address is ever put in the page.
 *
 * What counts as a file name is kept narrow, so ordinary words stay words: in running text a path
 * with at least one folder (`src/menu/menu.service.ts`, with `:42` for a line); inside `code` also
 * a bare file name when it has a line number or an ending files have (`menu.service.ts:42`,
 * `package.json`). An ending starts with a letter, so `1.2/3.4` stays a number. A path that leads
 * out of the project (`..`, another drive, another folder) is left as text.
 */
import { visible } from '../model/text.js';
import { button } from '../ui/dom.js';

export interface FileRef {
  /** Relative to the project folder, with forward slashes. */
  path: string;
  line?: number;
}

export interface FileRoots {
  /** The project folder. */
  root: string | null;
  /** The folder the agent worked in, when it was a copy of the project. */
  workspace?: string | null;
}

const KNOWN_ENDING =
  /\.(?:[cm]?[jt]sx?|json[c5]?|mdx?|s?css|less|html?|vue|svelte|astro|py|rs|go|java|kt|rb|php|cs|c|h|cc|cpp|hpp|swift|sql|sh|ps1|bat|ya?ml|toml|xml|txt|lock|prisma|graphql|proto|ini|cfg|conf|gradle|tf)$/i;

/** A whole `code` span that is one file name, with an optional line (and column). */
const WHOLE =
  /^((?:[A-Za-z]:)?[\\/]?(?:[\w.@+-]+[\\/])*[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d{1,6}))?(?::\d{1,6})?$/;

/** A path with at least one folder inside running text. */
const IN_TEXT = /(?<![\w/\\.@:+-])((?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d{1,6}))?(?![\w/\\-])/g;

const slashes = (p: string): string => p.replace(/\\/g, '/');
const trimmed = (p: string): string => slashes(p).replace(/\/+$/, '');

/** `path` below `folder` (compared without regard to case, as Windows does): what follows the folder. */
function below(path: string, folder: string | null | undefined): string | null {
  if (!folder) return null;
  const base = `${trimmed(folder)}/`;
  return path.toLowerCase().startsWith(base.toLowerCase()) ? path.slice(base.length) : null;
}

/** The file of the project a written path means; null when it is not one of the project's. */
export function projectFile(written: string, roots: FileRoots): string | null {
  let path = slashes(written.trim());
  if (/^(?:[A-Za-z]:)?\//.test(path)) {
    // A full path: the copy the agent worked in stands for the project folder.
    const inside = below(path, roots.workspace) ?? below(path, roots.root);
    if (inside === null) return null;
    path = inside;
  } else if (/^[A-Za-z]:/.test(path)) return null;
  path = path.replace(/^(?:\.\/)+/, '');
  const parts = path.split('/');
  if (!path || parts.some((p) => !p || p === '..' || p === '.')) return null;
  return path;
}

function refOfCode(text: string, roots: FileRoots): FileRef | null {
  const m = WHOLE.exec(text.trim());
  if (!m?.[1]) return null;
  const line = m[2] ? Number(m[2]) : undefined;
  // A bare name is a file only with a line or a file's ending: `ctx.store` is not one.
  if (!/[\\/]/.test(m[1]) && line === undefined && !KNOWN_ENDING.test(m[1])) return null;
  const path = projectFile(m[1], roots);
  return path ? { path, ...(line ? { line } : {}) } : null;
}

function fileButton(label: Node | string, ref: FileRef, open: (ref: FileRef) => void): HTMLButtonElement {
  return button(label, () => open(ref), {
    class: 'ch-file',
    title: `Open ${visible(ref.path)}${ref.line ? `, line ${ref.line}` : ''} of your project in your editor`,
  });
}

/**
 * Turns the file names inside `root` (a laid-out reply) into buttons that call `open`. Fenced code
 * is left alone: it is code to read, not a list of files.
 */
export function linkFiles(root: HTMLElement, roots: FileRoots, open: (ref: FileRef) => void): void {
  if (!roots.root) return;
  for (const code of Array.from(root.querySelectorAll('code.pr-code'))) {
    const ref = refOfCode(code.textContent ?? '', roots);
    if (!ref) continue;
    const link = fileButton('', ref, open);
    code.replaceWith(link);
    link.append(code);
  }
  const texts: Text[] = [];
  const collect = (el: Element): void => {
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) texts.push(child as Text);
      else if (child.nodeType === Node.ELEMENT_NODE && !(child as Element).matches('pre, code, button')) {
        collect(child as Element);
      }
    }
  };
  collect(root);
  for (const node of texts) {
    const text = node.data;
    const parts: (Node | string)[] = [];
    let last = 0;
    for (const m of text.matchAll(IN_TEXT)) {
      const path = m[1] ? projectFile(m[1], roots) : null;
      if (!path) continue;
      const at = m.index ?? 0;
      if (at > last) parts.push(text.slice(last, at));
      const line = m[2] ? Number(m[2]) : undefined;
      parts.push(fileButton(m[0], { path, ...(line ? { line } : {}) }, open));
      last = at + m[0].length;
    }
    if (!parts.length) continue;
    if (last < text.length) parts.push(text.slice(last));
    node.replaceWith(...parts);
  }
}
