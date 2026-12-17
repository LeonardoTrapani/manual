// Where a section image too tall for one review page is cut. The rendered pixels are the only
// authority: fonts, line heights and the text layer are never consulted, so a new typeface changes
// nothing here.
//
// A cut goes through a gap: rows that are blank, or that only the two vertical sides of one box (a
// code block, a framed image, a framed figure) cross. Not every blank row is a gap between lines: the
// bars of "=" and the dots of ":" have blank rows between them, so a gap has a minimum height, and a
// larger one next to something as thin as a bar or a dot.

import { Option } from "effect";
import * as Arr from "effect/Array";

import type { PageSlice, RgbRow } from "./pngRows.ts";

export const REVIEW_PAGE_WIDTH = 1404;

export const REVIEW_PAGE_HEIGHT = 1872;

/** White above a section's second and later pages. */
const CONTINUATION_TOP = 40;

/** Rows shown on both pages when no gap is near and the cut may cross something. */
const REPEATED_ROWS = 48;

/** A sample darker than this is ink; the rest is antialiasing too faint to see. */
const INK_BELOW = 252;

const MIN_GAP = 8;

/** Ink no taller than this may be part of a glyph, and needs the wider gap beside it. */
const THIN_INK = 12;

const MIN_GAP_BESIDE_THIN_INK = 16;

/** The widest vertical side of a box. */
const MAX_SIDE = 18;

/** How far from its straight sides the top or bottom edge of a box may be: the radius of a corner. */
const MAX_CORNER = 64;

/** What one row of the section shows, as the columns of its ink. */
interface RowInk {
  /** Separate stretches of ink. */
  readonly runs: number;
  readonly left: number;
  /** Where the leftmost stretch ends, and the rightmost one starts. */
  readonly leftEnd: number;
  readonly rightStart: number;
  readonly right: number;
  /** Length of the longest stretch. */
  readonly longest: number;
}

const BLANK: RowInk = { runs: 0, left: 0, leftEnd: 0, rightStart: 0, right: 0, longest: 0 };

const isInk = (row: RgbRow, x: number) =>
  (row[x * 3] ?? 255) < INK_BELOW ||
  (row[x * 3 + 1] ?? 255) < INK_BELOW ||
  (row[x * 3 + 2] ?? 255) < INK_BELOW;

export const inkOfRow = (row: RgbRow): RowInk => {
  const width = row.length / 3;
  let runs = 0;
  let left = 0;
  let leftEnd = 0;
  let rightStart = 0;
  let right = 0;
  let longest = 0;
  let x = 0;

  while (x < width) {
    if (!isInk(row, x)) {
      x += 1;
      continue;
    }

    const start = x;

    while (x < width && isInk(row, x)) x += 1;

    if (runs === 0) {
      left = start;
      leftEnd = x - 1;
    }

    runs += 1;
    rightStart = start;
    right = x - 1;
    longest = Math.max(longest, x - start);
  }

  return runs === 0 ? BLANK : { runs, left, leftEnd, rightStart, right, longest };
};

const near = (a: number, b: number) => Math.abs(a - b) <= 1;

/** The outermost ink of the row could be the two sides of a box. */
const hasSides = (ink: RowInk) =>
  ink.runs >= 2 && ink.leftEnd - ink.left < MAX_SIDE && ink.right - ink.rightStart < MAX_SIDE;

const sameSides = (a: RowInk, b: RowInk) => near(a.left, b.left) && near(a.right, b.right);

/**
 * The rows between the top and the bottom edge of a box. Two long vertical strokes are not enough:
 * they close into a box only if a wide horizontal edge joins them at both ends.
 */
const boxRows = (rows: ReadonlyArray<RowInk>): ReadonlySet<number> => {
  const inside = new Set<number>();
  let top = 0;

  const isEdgeOf = (sides: RowInk, y: number) => {
    const row = rows[y];

    return (
      row !== undefined &&
      row.longest * 2 >= sides.right - sides.left &&
      row.left >= sides.left - 1 &&
      row.right <= sides.right + 1
    );
  };

  while (top < rows.length) {
    const sides = rows[top] ?? BLANK;

    if (!hasSides(sides)) {
      top += 1;
      continue;
    }

    let bottom = top + 1;

    while (bottom < rows.length) {
      const row = rows[bottom] ?? BLANK;

      if (!hasSides(row) || !sameSides(row, sides)) break;
      bottom += 1;
    }

    const corner = Arr.range(1, MAX_CORNER);

    const closed =
      Arr.some(corner, (distance) => isEdgeOf(sides, top - distance)) &&
      Arr.some(corner, (distance) => isEdgeOf(sides, bottom - 1 + distance));

    if (closed) for (let y = top; y < bottom; y += 1) inside.add(y);

    top = bottom;
  }

  return inside;
};

/** A stretch of rows, `end` excluded. */
interface Band {
  readonly clear: boolean;
  readonly start: number;
  readonly end: number;
}

/** The image as alternating bands: rows a cut may cross, and rows it may not. */
const bandsOf = (rows: ReadonlyArray<RowInk>): ReadonlyArray<Band> => {
  const box = boxRows(rows);
  const bands: Array<Band> = [];
  let start = 0;

  const isClear = (y: number) => {
    const runs = rows[y]?.runs ?? 0;

    return runs === 0 || (runs === 2 && box.has(y));
  };

  for (let y = 1; y <= rows.length; y += 1) {
    if (y < rows.length && isClear(y) === isClear(start)) continue;

    bands.push({ clear: isClear(start), start, end: y });
    start = y;
  }

  return bands;
};

/** The gaps a cut may go through, its first and last row included. */
const gapsOf = (rows: ReadonlyArray<RowInk>): ReadonlyArray<Band> => {
  const bands = bandsOf(rows);

  const isThin = (index: number) => {
    const band = bands[index];

    return band !== undefined && band.end - band.start <= THIN_INK;
  };

  return Arr.filter(bands, (band, index) => {
    const needed = isThin(index - 1) || isThin(index + 1) ? MIN_GAP_BESIDE_THIN_INK : MIN_GAP;

    return band.clear && band.end - band.start >= needed;
  });
};

/**
 * The pages of a section, top down. Every row of the image is on a page. A cut is the lowest gap in
 * the lower half of the page; without one the page is cut full, and its last rows are repeated.
 */
export const pageSlices = (rows: ReadonlyArray<RowInk>): Arr.NonEmptyReadonlyArray<PageSlice> => {
  const gaps = gapsOf(rows);
  const height = rows.length;

  const lastInk = Option.getOrElse(
    Arr.findLastIndex(rows, (row) => row.runs > 0),
    () => -1,
  );

  /** The lowest row from `lowest` to `limit` a page may start at. */
  const cutBetween = (lowest: number, limit: number) =>
    Arr.reduce(gaps, -1, (best, gap) => {
      const cut = Math.min(gap.end, limit);

      return cut >= gap.start && cut >= lowest ? Math.max(best, cut) : best;
    });

  const from = (sourceTop: number, pageTop: number): Arr.NonEmptyReadonlyArray<PageSlice> => {
    const room = REVIEW_PAGE_HEIGHT - pageTop;

    if (height - sourceTop <= room) {
      return [{ sourceTop, sourceHeight: height - sourceTop, pageTop }];
    }

    const full = sourceTop + room;
    const lowest = sourceTop + Math.ceil(room / 2);
    // A last page with nothing but the section's bottom margin on it would be a blank page.
    const cut = cutBetween(lowest, lastInk < lowest ? full : Math.min(full, lastInk));
    const end = cut < 0 ? full : cut;
    const next = cut < 0 ? full - REPEATED_ROWS : cut;

    return Arr.prepend(from(next, CONTINUATION_TOP), {
      sourceTop,
      sourceHeight: end - sourceTop,
      pageTop,
    });
  };

  return from(0, 0);
};
