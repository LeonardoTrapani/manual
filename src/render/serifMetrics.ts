// Measures text set in Source Serif 4 exactly as resvg draws it, kerning and ligatures included, from
// the table `pnpm fonts:widths` makes. One measurement decides where a line breaks, where a centred
// label starts and where the PDF puts its search text, so the three can not disagree.
//
// The table is all this module reads: hosted Manual runs it in a Worker that has no font file.

import { Option } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";

import metrics from "./serifMetrics.json" with { type: "json" };

type FontWeight = "normal" | "bold";

/** `mono` is DejaVu Sans Mono: code, and whatever Source Serif 4 has no glyph for. */
export type FontFace = "serif" | "mono";

export interface TextStyle {
  readonly size: number;
  readonly weight: FontWeight;
  readonly face: FontFace;
}

/** A word, or the space between two words. Positions are pixels from the start of the text. */
export interface TextSegment {
  readonly dx: number;
  readonly width: number;
  readonly text: string;
}

/** A part of the text drawn in one face. Characters that draw nothing are left out of it. */
interface TextPiece {
  readonly dx: number;
  readonly face: FontFace;
  readonly text: string;
}

export interface TypesetText {
  readonly width: number;
  readonly segments: ReadonlyArray<TextSegment>;
  readonly pieces: ReadonlyArray<TextPiece>;
}

interface ClassKerning {
  readonly coverage: ReadonlySet<number>;
  readonly left: ReadonlyMap<number, number>;
  readonly right: ReadonlyMap<number, number>;
  readonly pairs: ReadonlyMap<number, number>;
}

interface SerifFont {
  /** Code points DejaVu Sans Mono lacks: code borrows them. */
  readonly onlySerif: ReadonlySet<number>;
  readonly unitsPerEm: number;
  readonly glyphs: ReadonlyMap<number, number>;
  readonly advances: ReadonlyMap<number, number>;
  readonly overhangs: ReadonlyMap<number, number>;
  readonly ligatures: ReadonlyMap<number, ReadonlyArray<ReadonlyArray<number>>>;
  readonly pairs: ReadonlyMap<number, number>;
  readonly classes: ReadonlyArray<ClassKerning>;
}

/** What is never divided: a letter with its marks, or a ligature. Lengths are in em. */
interface Cluster {
  readonly text: string;
  readonly drawn: string;
  readonly face: FontFace;
  readonly advance: number;
  /** Added to the advance when the next cluster follows on the same line. */
  readonly kern: number;
  /** How far the ink reaches past the advance. */
  readonly overhang: number;
}

/** One letter before ligatures: its glyph when the serif draws it, and whether a mark sits on it. */
interface Letter {
  readonly text: string;
  readonly drawn: string;
  readonly glyph: Option.Option<number>;
  readonly marked: boolean;
}

const NO_LIGATURES: ReadonlyArray<ReadonlyArray<number>> = [];

const pairKey = (left: number, right: number) => left * 65_536 + right;

const pairMap = (flat: ReadonlyArray<number>): ReadonlyMap<number, number> =>
  new Map(Arr.map(Arr.chunksOf(flat, 2), ([key = 0, value = 0]): [number, number] => [key, value]));

const tripleMap = (flat: ReadonlyArray<number>): ReadonlyMap<number, number> =>
  new Map(
    Arr.map(Arr.chunksOf(flat, 3), ([left = 0, right = 0, value = 0]): [number, number] => [
      pairKey(left, right),
      value,
    ]),
  );

const compiled = (table: (typeof metrics)["regular"]): SerifFont => ({
  onlySerif: new Set(metrics.onlySerif),
  unitsPerEm: table.unitsPerEm,
  glyphs: pairMap(table.cmap),
  advances: pairMap(table.advances),
  overhangs: pairMap(table.overhangs),
  ligatures: new Map(
    Arr.map(
      Rec.toEntries(Arr.groupBy(table.ligatures, ([, first = 0]) => String(first))),
      ([first, ligatures]): [number, ReadonlyArray<ReadonlyArray<number>>] => [
        Number(first),
        ligatures,
      ],
    ),
  ),
  pairs: tripleMap(table.directKern),
  classes: Arr.map(table.classKerns, ({ c1, c2, cov, pairs }) => ({
    coverage: new Set(cov),
    left: pairMap(c1),
    right: pairMap(c2),
    pairs: tripleMap(pairs),
  })),
});

const fonts = new Map<FontWeight, SerifFont>();

/** Compiled when a serif section first asks for it: most documents are mono. */
const fontOf = (weight: FontWeight): SerifFont => {
  const ready = fonts.get(weight);

  if (ready !== undefined) return ready;

  const font = compiled(weight === "bold" ? metrics.bold : metrics.regular);

  fonts.set(weight, font);

  return font;
};

const kerning = (font: SerifFont, left: number, right: number): number => {
  const direct = font.pairs.get(pairKey(left, right));

  if (direct !== undefined) return direct;

  for (const { coverage, left: lefts, pairs, right: rights } of font.classes) {
    const value = coverage.has(left)
      ? pairs.get(pairKey(lefts.get(left) ?? 0, rights.get(right) ?? 0))
      : undefined;

    if (value !== undefined) return value;
  }

  return 0;
};

/** A character and the marks, selectors and modifiers that sit on it. */
const LETTER = /[\s\S][\p{M}\p{Default_Ignorable_Code_Point}\p{Emoji_Modifier}]*/gu;

/** Draws nothing and takes no width: zero-width characters, variation selectors, control codes. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Emoji_Modifier}\p{Cc}]/gu;

const MARK = /^\p{M}/u;

const codePoint = (char: string): number => Option.getOrElse(Str.codePointAt(0)(char), () => 0);

const letterOf = (font: SerifFont, face: FontFace, text: string): Letter => {
  const drawn = Str.replace(INVISIBLE, "")(text);
  const chars = Array.from(drawn);

  // A letter falls back with its marks, or they would not meet.
  const serif =
    Arr.every(chars, (char) => font.glyphs.has(codePoint(char))) &&
    (face === "serif" || Arr.some(chars, (char) => font.onlySerif.has(codePoint(char))));

  return {
    text,
    drawn,
    glyph: serif ? Option.fromUndefinedOr(font.glyphs.get(codePoint(drawn))) : Option.none(),
    marked: chars.length > 1 || MARK.test(drawn),
  };
};

/** The ligature that starts at `at`, and how many letters it takes. The font lists longest first. */
const ligatureAt = (font: SerifFont, letters: ReadonlyArray<Letter>, at: number) => {
  const first = Option.flatMap(Arr.get(letters, at), ({ glyph }) => glyph);

  const candidates = Option.match(first, {
    onNone: () => NO_LIGATURES,
    onSome: (glyph) => font.ligatures.get(glyph) ?? NO_LIGATURES,
  });

  return Arr.findFirst(candidates, ([, ...parts]) =>
    Arr.every(parts, (part, index) =>
      Option.exists(
        Arr.get(letters, at + index),
        // Only the last letter of a ligature may carry a mark.
        ({ glyph, marked }) =>
          Option.contains(glyph, part) && (!marked || index === parts.length - 1),
      ),
    ),
  );
};

const clustersOf = (
  text: string,
  { face, weight }: Pick<TextStyle, "face" | "weight">,
): ReadonlyArray<Cluster> => {
  const font = fontOf(weight);

  const letters = Arr.map(
    Option.getOrElse(Str.match(LETTER)(text), () => []),
    (letter) => letterOf(font, face, letter),
  );

  const em = (units: number) => units / font.unitsPerEm;

  const placed = Arr.unfold(0, (at) =>
    Option.map(Arr.get(letters, at), (letter) => {
      const ligature = ligatureAt(font, letters, at);

      const length = Option.match(ligature, {
        onNone: () => 1,
        onSome: (found) => found.length - 1,
      });

      const glyph = Option.orElse(Option.flatMap(ligature, Arr.head), () => letter.glyph);

      return [{ letters: letters.slice(at, at + length), letter, glyph }, at + length] as const;
    }),
  );

  return Arr.map(placed, ({ glyph, letter, letters: parts }, index): Cluster => {
    const next = Option.flatMap(Arr.get(placed, index + 1), (following) => following.glyph);

    const own = {
      text: Arr.join(
        Arr.map(parts, (part) => part.text),
        "",
      ),
      drawn: Arr.join(
        Arr.map(parts, (part) => part.drawn),
        "",
      ),
    };

    if (own.drawn === "" || MARK.test(own.drawn)) {
      return {
        ...own,
        face: Option.isSome(glyph) ? "serif" : "mono",
        advance: 0,
        kern: 0,
        overhang: 0,
      };
    }

    return Option.match(glyph, {
      onNone: () => ({
        ...own,
        face: "mono",
        advance: metrics.monoAdvanceEm,
        kern: 0,
        overhang: 0,
      }),
      onSome: (id) => ({
        ...own,
        face: "serif",
        advance: em(font.advances.get(id) ?? 0),
        kern: Option.match(next, { onNone: () => 0, onSome: (to) => em(kerning(font, id, to)) }),
        overhang: letter.marked ? 0 : em(font.overhangs.get(id) ?? 0),
      }),
    });
  });
};

const SPACE = /^\s+$/u;

/** Where every word and every face change of `text` starts, and how wide the whole is. */
export const typeset = (text: string, style: TextStyle): TypesetText => {
  const segments: Array<TextSegment> = [];
  const pieces: Array<TextPiece> = [];
  let width = 0;

  const clusters = clustersOf(text, style);

  for (const [index, cluster] of clusters.entries()) {
    const advance =
      (cluster.advance + (index + 1 < clusters.length ? cluster.kern : 0)) * style.size;

    const word = segments.at(-1);
    const piece = pieces.at(-1);

    if (word !== undefined && SPACE.test(word.text) === SPACE.test(cluster.text)) {
      segments[segments.length - 1] = {
        dx: word.dx,
        width: word.width + advance,
        text: word.text + cluster.text,
      };
    } else segments.push({ dx: width, width: advance, text: cluster.text });

    if (piece !== undefined && (piece.face === cluster.face || cluster.drawn === "")) {
      pieces[pieces.length - 1] = { ...piece, text: piece.text + cluster.drawn };
    } else if (cluster.drawn !== "") {
      pieces.push({ dx: width, face: cluster.face, text: cluster.drawn });
    }

    width += advance;
  }

  return { width, segments, pieces };
};

export const textWidth = (text: string, style: TextStyle): number => typeset(text, style).width;

/**
 * Fills lines up to `measure` pixels of ink. `words` breaks at spaces, and inside a word only when the
 * word alone is too wide; `characters` breaks anywhere and drops nothing.
 */
const fill = (
  text: string,
  measure: number,
  style: TextStyle,
  breaks: "words" | "characters",
): ReadonlyArray<string> => {
  const clusters = clustersOf(text, style);

  const textOf = (from: number, to: number) =>
    Arr.join(
      Arr.map(clusters.slice(from, to), (cluster) => cluster.text),
      "",
    );

  if (clusters.length === 0) return [""];

  return Arr.unfold(0, (start) => {
    if (start >= clusters.length) return Option.none();

    let width = 0;
    let lastSpace = start;
    let end = start;

    for (const cluster of clusters.slice(start)) {
      const space = breaks === "words" && cluster.text === " ";
      const inked = (width + cluster.advance + cluster.overhang) * style.size;

      // A space may hang over the edge: the line ends before it.
      if (!space && end > start && inked > measure) break;

      if (space) lastSpace = end;

      width += cluster.advance + cluster.kern;
      end += 1;
    }

    if (end === clusters.length) return Option.some([textOf(start, end), end] as const);

    return lastSpace > start
      ? Option.some([textOf(start, lastSpace), lastSpace + 1] as const)
      : Option.some([textOf(start, end), end] as const);
  });
};

/** White space a line may break at: not the no-break spaces Italian and French put before a unit. */
const BREAKING_SPACE = /[^\S   ]+/gu;

/** Wraps prose at words. Composed characters (NFC), so `e` + grave accent is the `è` of the font. */
export const wrapProse = (text: string, measure: number, style: TextStyle): ReadonlyArray<string> =>
  Arr.flatMap(Str.split("\n")(Str.normalize("NFC")(text)), (line) =>
    fill(Str.trim(Str.replace(BREAKING_SPACE, " ")(line)), measure, style, "words"),
  );

const TAB_STOP = 4;

const expandTabs = (line: string): string =>
  Arr.reduce(Str.split("\t")(line), "", (out, part, index) =>
    index === 0
      ? part
      : out + Str.repeat(TAB_STOP - (Array.from(out).length % TAB_STOP))(" ") + part,
  );

/** Wraps code between characters. Spaces, blank lines and tab stops stay. */
export const wrapCode = (text: string, measure: number, style: TextStyle): ReadonlyArray<string> =>
  Arr.flatMap(Str.split("\n")(Str.normalize("NFC")(text)), (line) =>
    fill(expandTabs(line), measure, style, "characters"),
  );
