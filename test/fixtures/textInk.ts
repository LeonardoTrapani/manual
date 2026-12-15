import assert from "node:assert/strict";
import { Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { layoutSection, type SectionRenderInput } from "../../src/render/render.ts";
import { decodePng, type GrayImage } from "./pngDecode.ts";

/**
 * Whether a rendered section really shows its text. Each glyph is looked at alone, in a box that
 * holds no rule or frame: without a font the section still has its lines, so counting dark pixels
 * over the whole page proves little.
 */

/** A private-use character no font draws: what a missing glyph looks like, if anything. */
const NO_GLYPH = "\u{F8FE}";

const GLYPHS = ["e", "è", "é", "a", "à", "i", "ì", "o", "ò", "u", "ù", "€"] as const;

/** One character per paragraph, under a bold title. */
export const GLYPH_SECTION = {
  id: "glyphs",
  title: "Perché costa 5 €",
  body: Arr.join([...GLYPHS, NO_GLYPH], "\n\n"),
};

/** Advance width of a monospace glyph, in em, with a little room. */
const CELL_EM = 0.62;

interface Line {
  readonly x: number;
  readonly baseline: number;
  readonly size: number;
  readonly text: string;
}

const TEXT = /<text x="([\d.]+)" y="([\d.]+)" font-size="([\d.]+)"[^>]*>([^<]*)</gu;

const linesOf = (svg: string): ReadonlyArray<Line> =>
  Arr.map(
    Arr.fromIterable(Str.matchAll(TEXT)(svg)),
    ([, x = "", baseline = "", size = "", text = ""]) => ({
      x: Number(x),
      baseline: Number(baseline),
      size: Number(size),
      text,
    }),
  );

/** The dark pixels of the line's first `cells` characters, by position in their box. */
const inkOf = (image: GrayImage, line: Line, cells: number) => {
  const width = Math.ceil(line.size * CELL_EM * cells);
  const height = Math.ceil(line.size * 1.25);
  const top = Math.round(line.baseline - line.size);
  const left = Math.round(line.x);

  return Arr.filter(
    Arr.makeBy(width * height, (index) => index),
    (index) => {
      const y = top + Math.floor(index / width);
      const x = left + (index % width);

      return (image.px[y * image.width + x] ?? 255) < 128;
    },
  );
};

/** Asserts that `png`, the render of GLYPH_SECTION, shows its title and every glyph as itself. */
export const assertGlyphsDrawn = (
  png: Uint8Array,
  target: Pick<SectionRenderInput, "docTitle" | "documentId" | "revision">,
) => {
  const { svg } = layoutSection(
    { ...target, section: GLYPH_SECTION, annotationImage: () => null },
    "monospace",
  );

  const image = decodePng(png);
  const lines = linesOf(svg);

  const inkOfText = (text: string, cells: number) => {
    const line = Arr.findFirst(lines, (candidate) => candidate.text === text);

    return inkOf(image, Option.getOrThrow(line), cells);
  };

  assert.ok(inkOfText(GLYPH_SECTION.title, 6).length > 500, "the bold title is drawn");

  const missing = Arr.join(Arr.map(inkOfText(NO_GLYPH, 1), String), " ");

  const drawn = Arr.map(GLYPHS, (glyph) => {
    const ink = inkOfText(glyph, 1);
    const outline = Arr.join(Arr.map(ink, String), " ");

    assert.ok(ink.length > 30, `"${glyph}" is drawn (${ink.length} dark pixels)`);
    assert.notEqual(outline, missing, `"${glyph}" is not the missing-glyph box`);

    return outline;
  });

  assert.equal(Arr.dedupe(drawn).length, GLYPHS.length, "every glyph has its own outline");
};
