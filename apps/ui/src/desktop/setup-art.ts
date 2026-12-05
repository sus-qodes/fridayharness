/**
 * The picture beside PC setup: Friday's duck next to a small orange computer in a sunlit meadow,
 * drawn as large square pixels. It is Friday's own drawing, built here from rectangles: every
 * colour is a class in `styles/desktop-home.css` (`dt-art-*`), because the desktop app's content
 * security policy allows no inline style and no markup from a string.
 *
 * The picture is 64 by 80 squares. The stylesheet stands it on the lower edge of its half, as wide
 * as the half: a wide, short window cuts off sky, never the duck and the computer.
 */
import { s } from '../ui/svg.js';

const W = 64;
const H = 80;

/** One filled rectangle of squares, coloured by its class. */
function px(x: number, y: number, w: number, h: number, fill: string): SVGElement {
  return s('rect', { x, y, width: w, height: h, class: `dt-art-${fill}` });
}

/** A drawing given as rows of letters: each run of one letter is one rectangle; `.` is see-through. */
function sprite(rows: readonly string[], x: number, y: number, fills: Record<string, string>): SVGElement[] {
  const out: SVGElement[] = [];
  rows.forEach((row, dy) => {
    let start = 0;
    while (start < row.length) {
      const letter = row.charAt(start);
      let end = start + 1;
      while (end < row.length && row.charAt(end) === letter) end += 1;
      const fill = fills[letter];
      if (fill) out.push(px(x + start, y + dy, end - start, 1, fill));
      start = end;
    }
  });
  return out;
}

/** A filled circle of squares. */
function disc(cx: number, cy: number, r: number, fill: string): SVGElement[] {
  const out: SVGElement[] = [];
  for (let dy = -r; dy <= r; dy += 1) {
    const half = Math.floor(Math.sqrt(r * r - dy * dy) + 0.5);
    out.push(px(cx - half, cy + dy, half * 2 + 1, 1, fill));
  }
  return out;
}

/** Land whose top edge follows `top(x)`, filled down to `bottom`: one rectangle per stretch of equal height. */
function land(top: (x: number) => number, bottom: number, fill: string): SVGElement[] {
  const out: SVGElement[] = [];
  let start = 0;
  for (let x = 1; x <= W; x += 1) {
    if (x < W && top(x) === top(start)) continue;
    out.push(px(start, top(start), x - start, bottom - top(start), fill));
    start = x;
  }
  return out;
}

/** The same scatter of numbers every time: the meadow's flowers must not move between redraws. */
function scatter(seed: number): () => number {
  let n = seed;
  return () => {
    n = (n * 1103515245 + 12345) % 2147483648;
    return n / 2147483648;
  };
}

const CLOUD_BIG = [
  '........wwwww...........',
  '......wwwwwwwww.........',
  '....wwwwwwwwwwwww..www..',
  '..wwwwwwwwwwwwwwwwwwwww.',
  '.wwwwwwwwwwwwwwwwwwwwwww',
  'wwwwwwwwwwwwwwwwwwwwwwww',
  'wssswwwwwwwwwsssswwwwwws',
  '.ssssssssssssssssssssss.',
  '...sssssssssssssssss....',
];

const CLOUD_SMALL = [
  '.....wwww.......',
  '...wwwwwwww.ww..',
  '.wwwwwwwwwwwwww.',
  'wwwwwwwwwwwwwwww',
  '.ssssssssssssss.',
];

const BUSH = [
  '....gggg....',
  '..gggGgggg..',
  '.ggGGggggGg.',
  'gggggggGGggg',
  'gGGggggggggg',
  'gggggggggggg',
  '.dddddddddd.',
];

/** The computer: an orange box, a dark screen with two ticked lines, a slot, a light, two feet. */
const COMPUTER = [
  '...LLLLLLLLLLLLLLLL...',
  '..LOOOOOOOOOOOOOOOOD..',
  '.LOOOOOOOOOOOOOOOOOOD.',
  '.LOODDDDDDDDDDDDDDOOD.',
  '.LOODkkKKKKKKKKKKDOOD.',
  '.LOODkKKKgKlllllKDOOD.',
  '.LOODKgKgKKKKKKKKDOOD.',
  '.LOODKKgKKKKKKKKKDOOD.',
  '.LOODKKKKKKKKKKKKDOOD.',
  '.LOODKKKKgKlllKKKDOOD.',
  '.LOODKgKgKKKKKKKKDOOD.',
  '.LOODKKgKKKKKKKKKDOOD.',
  '.LOODKKKKKKKKKKKKDOOD.',
  '.LOODDDDDDDDDDDDDDOOD.',
  '.LOOOOOOOOOOOOOOOOOOD.',
  '.LOOOOOOOOODDDDDDyOOD.',
  '.LOOOOOOOOOOOOOOOOOOD.',
  '.DDDDDDDDDDDDDDDDDDDD.',
  '...DDDD........DDDD...',
  '...DDDD........DDDD...',
];

/** The duck of Friday's mark, standing: a tuft, a dark eye, an orange beak towards the computer. */
const DUCK = [
  '.....YY.Y.......',
  '....YYYYYY......',
  '...YWWYYYYY.....',
  '..YWWYYYYYYY....',
  '..YWYYYYYEYY....',
  '..YYYYYYYEYYBB..',
  '..YYYYYYYYYBBBB.',
  '...YYYYYYYYYbb..',
  '...SYYYYYYYY....',
  '..YYYYYYYYYYY...',
  '.YYYSSSYYYYYYY..',
  'YYYSSSSSYYYYYY..',
  'YYYYSSSSYYYYYY..',
  '.YYYYYYYYYYYYS..',
  '..SYYYYYYYYYS...',
  '...SSSSSSSSS....',
  '.....F....F.....',
  '....FFF..FFF....',
];

const FLOWERS = ['flower-sun', 'flower-white', 'flower-pink'];

/** The setup picture. Decorative: hidden from assistive technology, and never focusable. */
export function setupArt(): SVGSVGElement {
  const parts: SVGElement[] = [];
  // The sky, lighter towards the hills, with a row of alternating squares where two blues meet.
  const sky = [0, 14, 28, 42, 60];
  const mix: SVGElement[] = [];
  for (let band = 0; band < 4; band += 1) {
    const from = sky[band] ?? 0;
    parts.push(px(0, from, W, (sky[band + 1] ?? H) - from, `sky-${band + 1}`));
    if (band === 0) continue;
    // Where two blues meet, alternating squares let one fade into the other: sparse, then every
    // other square, on each side of the line.
    for (let x = 0; x < W; x += 2) {
      mix.push(px(x + 1, from - 1, 1, 1, `sky-${band + 1}`), px(x + 1, from, 1, 1, `sky-${band}`));
      if (x % 4 === 0) mix.push(px(x, from - 2, 1, 1, `sky-${band + 1}`), px(x + 2, from + 1, 1, 1, `sky-${band}`));
    }
  }
  parts.push(...mix, ...disc(50, 13, 8, 'sun-glow'), ...disc(50, 13, 6, 'sun'));
  const cloud = { w: 'cloud', s: 'cloud-shade' };
  parts.push(...sprite(CLOUD_BIG, 5, 19, cloud), ...sprite(CLOUD_SMALL, 41, 31, cloud));

  // Three rows of land, each nearer and brighter than the one behind it.
  parts.push(
    ...land((x) => 46 + Math.round(3 * Math.sin(x / 10 + 0.5) + 1.5 * Math.sin(x / 4.2)), H, 'hill-far'),
    ...land((x) => 53 + Math.round(2.5 * Math.sin(x / 7 + 2) + Math.sin(x / 3)), H, 'hill-near'),
  );
  const bush = { g: 'bush', G: 'bush-light', d: 'bush-dark' };
  parts.push(...sprite(BUSH, 1, 50, bush), ...sprite(BUSH, 51, 49, bush), ...sprite(BUSH, 26, 51, bush));
  parts.push(...land((x) => 59 + Math.round(1.2 * Math.sin(x / 6)), H, 'grass'), px(0, 74, W, H - 74, 'grass-deep'));

  // Tufts and flowers, scattered the same way every time.
  const next = scatter(7);
  for (let i = 0; i < 46; i += 1) {
    // One square short of the edge: a highlight is two squares wide.
    const x = Math.floor(next() * (W - 1));
    const y = 62 + Math.floor(next() * (H - 63));
    const kind = next();
    if (kind < 0.45) parts.push(px(x, y, 1, 2, 'tuft'));
    else if (kind < 0.7) parts.push(px(x, y, 2, 1, 'grass-light'));
    else parts.push(px(x, y, 1, 1, FLOWERS[i % FLOWERS.length] ?? 'flower-sun'), px(x, y + 1, 1, 1, 'tuft'));
  }

  // The two of them, each on its own shadow.
  parts.push(px(34, 61, 21, 1, 'shade'), px(13, 61, 13, 1, 'shade'));
  parts.push(
    ...sprite(COMPUTER, 33, 41, {
      O: 'box',
      L: 'box-light',
      D: 'box-dark',
      K: 'screen',
      k: 'screen-light',
      g: 'tick',
      l: 'line',
      y: 'lamp',
    }),
    ...sprite(DUCK, 12, 43, {
      Y: 'duck',
      W: 'duck-light',
      S: 'duck-shade',
      E: 'duck-eye',
      B: 'beak',
      b: 'beak-dark',
      F: 'feet',
    }),
  );

  return s(
    'svg',
    {
      viewBox: `0 0 ${W} ${H}`,
      preserveAspectRatio: 'xMidYMax slice',
      'shape-rendering': 'crispEdges',
      class: 'dt-art',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    ...parts,
  );
}
