import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

describe('the desktop Notch window before its island is drawn', () => {
  // The window sits on top of everything at the top of the screen. base.css paints html and body
  // dark, and the island makes the page see-through only once a project's Notch is mounted: before
  // that (Home, PC setup, Friday starting, a project switch) it showed as a black box (2026-12-04).
  it('is see-through from its first paint', () => {
    expect(read('../../notch.html')).toMatch(/<html[^>]*class="[^"]*\bnotch-window\b/);
    const css = read('../styles/notch.css').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/html\.notch-window,\s*html\.notch-window body\s*\{\s*background:\s*transparent;/);
  });
});
