/**
 * The setup picture is Friday's own drawing, made of rectangles coloured by class: the desktop
 * app's content security policy allows no inline style, and the stylesheet must know every colour.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setupArt } from './setup-art.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.join(HERE, '..', 'styles', 'desktop-home.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

describe('the setup picture', () => {
  const art = setupArt();
  const shapes = [...art.children];

  it('is decoration: hidden from assistive technology and out of the tab order', () => {
    expect(art.getAttribute('aria-hidden')).toBe('true');
    expect(art.getAttribute('focusable')).toBe('false');
    expect(art.querySelector('title, text, a, image, [tabindex]')).toBeNull();
  });

  it('is drawn from rectangles on whole squares, inside its frame', () => {
    expect(art.getAttribute('viewBox')).toBe('0 0 64 80');
    expect(shapes.length).toBeGreaterThan(200);
    for (const shape of shapes) {
      expect(shape.tagName.toLowerCase()).toBe('rect');
      const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((name) => Number(shape.getAttribute(name)));
      for (const n of [x, y, w, h]) expect(Number.isInteger(n)).toBe(true);
      expect(w).toBeGreaterThan(0);
      expect(h).toBeGreaterThan(0);
      expect((x ?? 0) >= 0 && (x ?? 0) + (w ?? 0) <= 64).toBe(true);
      expect((y ?? 0) >= 0 && (y ?? 0) + (h ?? 0) <= 80).toBe(true);
    }
  });

  it('takes every colour from a class the stylesheet defines, with no inline style', () => {
    const used = new Set<string>();
    for (const shape of [art, ...shapes]) {
      expect(shape.getAttribute('style')).toBeNull();
      expect(shape.getAttribute('fill')).toBeNull();
      if (shape !== art) used.add(shape.getAttribute('class') ?? '');
    }
    expect(used.has('')).toBe(false);
    for (const name of used) {
      expect(name).toMatch(/^dt-art-[a-z0-9-]+$/);
      expect(css, `${name} has no rule`).toMatch(new RegExp(`\\.${name}\\b[^{]*\\{\\s*fill:`));
    }
    // The duck and the computer are both there.
    expect(used.has('dt-art-duck') && used.has('dt-art-beak') && used.has('dt-art-box')).toBe(true);
  });

  it('is the same picture every time it is drawn', () => {
    expect(setupArt().outerHTML).toBe(art.outerHTML);
  });
});
