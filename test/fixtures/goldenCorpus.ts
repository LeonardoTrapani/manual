// A deterministic corpus for the golden tests of the document model and canonical JSON: the same inputs on every
// run, so a digest of the outputs pins hashing, revision ids, merges and the refusals agents see, byte for byte.

import { Effect, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { attempt } from "../../src/core/errors.ts";
import {
  merge3,
  normalizeFigure,
  normalizeSource,
  parseBody,
  type DocSource,
  type Section,
} from "../../src/core/document.ts";
import { canonicalJson, sha256 } from "../../src/core/ids.ts";
import { parseJson } from "../../src/core/json.ts";

/** JSON, numbers it cannot write included (canonical JSON writes them as null). */
type Value = Schema.Json;

/** JSON text as the service reads a request body. */
export const json = (text: string): Value => Effect.runSync(parseJson(text));

/** mulberry32: a small seeded generator, so the corpus never changes. */
const seeded = (seed: number) => {
  let state = seed >>> 0;

  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const pick = <A>(next: () => number, items: ReadonlyArray<A>): A =>
  Option.getOrThrow(Arr.get(items, Math.floor(next() * items.length)));

const LINES = [
  "",
  "   ",
  "# Title",
  "## Sub **bold** title",
  "### Third `code` level",
  "#### four hashes stay a paragraph",
  "#no space",
  "plain text",
  "  indented text  ",
  "**bold** and `code` and **unclosed",
  "- bullet",
  "* star bullet",
  "  - nested bullet",
  "-no space",
  "1. first",
  "2) second",
  "10. tenth",
  "```",
  "```ts",
  "const x = 1;",
  "![sketch](annotation:ann_1)",
  "![](annotation:ann-2_b)  ",
  "![bad](annotation:has space)",
  "![alt](https://example.com/x.png)",
  "text\r",
  "trailing\r\nwindows",
  "\tTab\tseparated",
  "ünïcödé — “quotes” ✓",
];

/** Markdown bodies built from lines that hit every branch of the parser, fences left open included. */
export const bodies = (count: number): string[] => {
  const next = seeded(7);

  return Arr.makeBy(count, () =>
    Arr.join(
      Arr.makeBy(1 + Math.floor(next() * 12), () => pick(next, LINES)),
      pick(next, ["\n", "\r\n", "\r"]),
    ),
  );
};

const VALUES: ReadonlyArray<Value> = [
  0,
  -0,
  1.5,
  1e21,
  -1e-7,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  "",
  "s",
  'quote " and \\ backslash',
  "\u0000\u001f ",
  true,
  false,
  null,
  [],
  {},
];

/** Nested values for canonical JSON: key order, undefined members, sparse arrays, and numbers JSON cannot write. */
export const jsonValues = (count: number): Value[] => {
  const next = seeded(11);

  const value = (depth: number): Value => {
    const roll = next();

    if (depth > 3 || roll < 0.4) return pick(next, VALUES);

    if (roll < 0.7) return Arr.makeBy(Math.floor(next() * 4), () => value(depth + 1));

    return Rec.fromEntries(
      Arr.makeBy(Math.floor(next() * 5), () => [
        pick(next, ["b", "a", "B", "aa", "é", "10", "2", "", "z"]),
        value(depth + 1),
      ]),
    );
  };

  return Arr.makeBy(count, () => value(0));
};

const some = Option.some;

const GOOD = Arr.map([0, 1, 1.25, 10, 19.96, 20, 33.33, 47.04, 60], some);

/** Out of range, not a number, or left out. */
const BAD: ReadonlyArray<Option.Option<Value>> = [
  ...Arr.map([-1, 1261, Number.NaN, Number.POSITIVE_INFINITY, "5"], some),
  Option.none(),
];

/** Mostly valid, now and then one of `bad`: so most inputs get through and every refusal still shows up. */
const mostly = <A>(next: () => number, good: ReadonlyArray<A>, bad: ReadonlyArray<A>): A =>
  pick(next, next() < 0.94 ? good : bad);

/** An object of the fields that are there: a field left out is how an agent omits it. */
const present = (fields: Record<string, Option.Option<Value>>): Value => Rec.getSomes(fields);

/** Figures as agents send them, valid and not: every kind, out-of-range numbers, unknown keys, bad paints and text. */
export const figures = (count: number): Value[] => {
  const next = seeded(13);
  const num = (): Option.Option<Value> => mostly(next, GOOD, BAD);

  const paint = (): Option.Option<Value> =>
    mostly(
      next,
      [...Arr.map(["black", "gray", "white", "none"], some), Option.none()],
      [some("red"), some(3)],
    );

  const drawn = (): Value =>
    mostly<() => Value>(
      next,
      [
        () =>
          present({
            type: some("rect"),
            x: num(),
            y: num(),
            width: num(),
            height: num(),
            fill: paint(),
          }),
        () =>
          present({
            type: some("rect"),
            id: some("r1"),
            x: some(1),
            y: some(1),
            width: some(10),
            height: some(10),
            radius: num(),
            dashed: some(true),
          }),
        () =>
          present({
            type: some("ellipse"),
            cx: some(80),
            cy: some(70),
            rx: num(),
            ry: num(),
            stroke: paint(),
            strokeWidth: num(),
          }),
        () =>
          present({
            type: some("line"),
            x1: num(),
            y1: num(),
            x2: num(),
            y2: num(),
            arrow: mostly(next, [some("end"), some("both"), Option.none()], [some("up")]),
          }),
        () =>
          present({
            type: some("text"),
            x: some(5),
            y: some(5),
            text: some(mostly(next, ["Hi", "ok", "ünï ✓"], ["", "a\nb"])),
            size: mostly(
              next,
              [some(12), some(30.55), some(96), Option.none()],
              [some(11), some(97)],
            ),
          }),
        () =>
          present({
            type: some("text"),
            id: some("t-1"),
            x: some(5),
            y: some(5),
            text: some("w"),
            weight: some("bold"),
            anchor: some("middle"),
            fill: paint(),
          }),
      ],
      [
        () => ({ type: "rect", x: 1, y: 1, width: 2, height: 2, href: "https://example.com" }),
        () => ({ type: "path", d: "M0 0" }),
        () => "not an object",
        () => ({ type: "line", id: "bad id", x1: 0, y1: 0, x2: 1, y2: 1 }),
        () => ({ type: "rect", x: 1, y: 1, width: 2, height: 2, dashed: "yes" }),
      ],
    )();

  const valid = (): string => {
    const width = canonicalJson(mostly(next, [200, 1260, 20], [19, 1261, "200", 20.5]));
    const height = canonicalJson(mostly(next, [150, 1600], [1601]));

    const caption = mostly<Option.Option<Value>>(
      next,
      [Option.none(), some("A caption")],
      [some(""), some(7)],
    );

    const captioned = Option.match(caption, {
      onNone: () => "",
      onSome: (text) => `,"caption":${canonicalJson(text)}`,
    });

    const drawing = Arr.join(
      Arr.makeBy(Math.floor(next() * 5), () => canonicalJson(drawn())),
      ",",
    );

    return `{"width":${width},"height":${height}${captioned},"shapes":[${drawing}]}`;
  };

  return Arr.makeBy(count, () =>
    json(
      mostly<() => string>(
        next,
        [valid],
        [
          () => '{"width":300,"height":200,"shapes":"none"}',
          () => '{"width":300,"height":200,"shapes":[],"extra":true}',
          () => "null",
          () => "[1,2]",
        ],
      )(),
    ),
  );
};

/** Source inputs as an agent sends them: ids given (generated ones are random), bad ids, keys and types. */
export const sources = (
  count: number,
): Array<{ readonly title: Value; readonly sections: Value }> => {
  const next = seeded(17);
  const body = bodies(64);
  const figure = figures(32);

  const section = (i: number): Value =>
    mostly<() => Value>(
      next,
      [
        () => ({ id: `s${i}`, title: `Section ${i}`, body: pick(next, body) }),
        () => ({ id: `s${i}`, title: `S${i}`, body: pick(next, body), figure: pick(next, figure) }),
        () => ({ id: `s${i}`, title: "t" }),
        () => ({ id: `s${i}`, title: "t", body: "", figure: null }),
      ],
      [
        () => ({ id: "s0", title: "duplicate", body: "" }),
        () => ({ id: "-bad", title: "t", body: "" }),
        () => ({ id: `s${i}`, title: 5, body: "" }),
        () => ({ id: `s${i}`, title: "t", body: "", color: "red" }),
        () => ({
          id: `s${i}`,
          title: "t",
          body: "![a](annotation:a)\n![b](annotation:b)\n![c](annotation:c)\n![d](annotation:d)\n![e](annotation:e)",
        }),
        () => null,
      ],
    )();

  return Arr.makeBy(count, () => ({
    title: mostly(next, ["Doc", "  Padded title  "], ["", "   ", 42]),
    sections: mostly<() => Value>(
      next,
      [() => Arr.makeBy(1 + Math.floor(next() * 4), section)],
      [() => [], () => "sections"],
    )(),
  }));
};

const doc = (title: string, sections: ReadonlyArray<Section>): DocSource => ({ title, sections });

const variant = (next: () => number, s: Section): Section =>
  pick(next, [
    () => s,
    () => ({ ...s, body: `${s.body} edited` }),
    () => ({ ...s, title: `${s.title}!` }),
    () => ({
      ...s,
      figure: normalizeFigure(json('{"width":100,"height":100,"shapes":[]}'), "figure"),
    }),
  ])();

/** Three-way merges: edits on either side, deletions, additions, reorders, typefaces, and empty results. */
export const merges = (count: number): Array<[DocSource, DocSource, DocSource]> => {
  const next = seeded(19);

  return Arr.makeBy(count, () => {
    const base = Arr.makeBy(1 + Math.floor(next() * 4), (i) => ({
      id: `s${i}`,
      title: `T${i}`,
      body: `b${i}`,
    }));

    const side = (tag: string): Section[] => {
      const kept = Arr.filter(base, () => next() > 0.25);
      const edited = Arr.map(kept, (s) => variant(next, s));

      const added =
        next() > 0.6 ? [{ id: `${tag}${Math.floor(next() * 2)}`, title: "new", body: "n" }] : [];

      const all = [...edited, ...added];

      return next() > 0.7 ? Arr.reverse(all) : all;
    };

    const typed = (source: DocSource): DocSource => {
      const typeface = pick(next, [undefined, "mono", "serif"] as const);

      return typeface === undefined ? source : { ...source, typeface };
    };

    return [
      typed(doc("Base", base)),
      typed(doc(pick(next, ["Base", "Current"]), side("c"))),
      typed(doc(pick(next, ["Base", "Ours"]), side("u"))),
    ];
  });
};

/** What a call returns, or the refusal it throws, as stable text. */
export const outcome = <A>(run: () => A): string =>
  attempt(run).pipe(
    Effect.result,
    Effect.runSync,
    Result.match({
      onSuccess: (ok) => canonicalJson({ ok }),
      onFailure: (error) =>
        canonicalJson({ status: error.status, code: error.code, message: error.message }),
    }),
  );

/** One digest per family of outputs, over the whole corpus. */
export const digests = () => ({
  parseBody: sha256(
    Arr.join(
      Arr.map(bodies(400), (b) => outcome(() => parseBody(b))),
      "\n",
    ),
  ),
  canonicalJson: sha256(
    Arr.join(
      Arr.map(jsonValues(400), (v) => canonicalJson(v)),
      "\n",
    ),
  ),
  normalizeFigure: sha256(
    Arr.join(
      Arr.map(figures(400), (f, i) => outcome(() => normalizeFigure(f, `f${i}`))),
      "\n",
    ),
  ),
  normalizeSource: sha256(
    Arr.join(
      Arr.map(sources(300), (s) => outcome(() => normalizeSource(s.title, s.sections))),
      "\n",
    ),
  ),
  merge3: sha256(
    Arr.join(
      Arr.map(merges(400), ([b, c, u]) => outcome(() => merge3(b, c, u))),
      "\n",
    ),
  ),
});
