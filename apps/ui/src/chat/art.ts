/**
 * The empty Chat's small picture (2026-12-05): a pixel monitor with a speech bubble on its screen,
 * drawn here cell by cell. It is Friday's own drawing, made of rectangles on a grid; every colour
 * comes from a class in `styles/chat.css`, so the page sets no fill itself.
 */
import { s } from '../ui/svg.js';

/** One letter per cell: `.` is empty, every other letter is a class `ch-px-<letter>`. */
const ROWS: readonly string[] = [
  '....kkkkkkkkkkkkkk....',
  '...kbbbbbbbbbbbbbbk...',
  '...kbssssssssssssbk...',
  '...kbssggggggggssbk...',
  '...kbsggggggggggsbk...',
  '...kbsggkggkggkgsbk...',
  '...kbsggggggggggsbk...',
  '...kbsssggsssssssbk...',
  '...kbssgsssssssssbk...',
  '...kbssssssssssssbk...',
  '...kbbbbbbbbbbbbabk...',
  '....kkkkkkkkkkkkkk....',
  '.........kbbk.........',
  '.......kkbbbbkk.......',
  '......kbbbbbbbbk......',
  '......kkkkkkkkkk......',
];

const COLUMNS = ROWS[0]?.length ?? 0;

/** The picture, `scale` screen pixels to a cell. Decorative: hidden from assistive technology. */
export function chatArt(scale = 6): SVGSVGElement {
  const cells: SVGElement[] = [];
  ROWS.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const letter = row[x] ?? '.';
      let end = x + 1;
      // A run of one colour is one rectangle.
      while (end < row.length && row[end] === letter) end += 1;
      if (letter !== '.') cells.push(s('rect', { x, y, width: end - x, height: 1, class: `ch-px-${letter}` }));
      x = end;
    }
  });
  return s(
    'svg',
    {
      viewBox: `0 0 ${COLUMNS} ${ROWS.length}`,
      width: COLUMNS * scale,
      height: ROWS.length * scale,
      'shape-rendering': 'crispEdges',
      class: 'ch-art',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    ...cells,
  );
}
