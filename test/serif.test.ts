import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import { NodeServices } from "@effect/platform-node";
import { Resvg } from "@resvg/resvg-js";
import { Effect, FileSystem, Option } from "effect";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Rec from "effect/Record";
import * as Str from "effect/String";

import { buildSerifMetrics } from "../scripts/generate-serif-widths.ts";
import type { Section } from "../src/core/document.ts";
import { sha256 } from "../src/core/ids.ts";
import { streamPdf } from "../src/files/pdf.ts";
import { MONO_FAMILY, SERIF_FAMILY } from "../src/render/fontFamilies.ts";
import { FONT_FILES } from "../src/render/fontFiles.ts";
import { layoutSection, RENDER_LIMITS, type TextRun } from "../src/render/render.ts";
import { renderSectionPng } from "./fixtures/node/resvg.ts";
import { SERIF } from "../src/render/serif.ts";
import metrics from "../src/render/serifMetrics.json" with { type: "json" };
import { typeset, wrapCode, wrapProse, type TextStyle } from "../src/render/serifMetrics.ts";
import { decodePng, type GrayImage } from "./fixtures/pngDecode.ts";
import { readPdfIndependent } from "./fixtures/pdfRead.ts";
import {
  FALLBACK_LINE,
  ITALIAN,
  LONG_URL,
  LONG_WORD,
  SERIF_SECTION,
} from "./fixtures/serifSection.ts";
import { locusWireframePng } from "./fixtures/synth.ts";

const PARAGRAPH = SERIF.elements.paragraph;

const note = locusWireframePng();

const inputOf = (section: Section) => ({
  docTitle: "Design review · 26 March 2026",
  documentId: "doc_serif",
  revision: 1,
  typeface: "serif" as const,
  section,
  annotationImage: () => note,
});

const layoutOf = (section: Section) => layoutSection(inputOf(section), "ignored");

const drawn = (section: Section) =>
  renderSectionPng(inputOf(section), { fontFamily: "ignored", fontFile: Option.none() });

const bodyOf = (body: string): Section => ({ id: "s", title: "Title", body });

/** The text as resvg spaces it: how far an end-anchored copy starts from a start-anchored one. */
const resvgWidth = (text: string, family: string, style: TextStyle) => {
  const left = (anchor: "start" | "end") => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="6000" height="200"><text x="3000" y="100" font-family="${family}" font-size="${style.size}" font-weight="${style.weight}" text-anchor="${anchor}" xml:space="preserve">${text}</text></svg>`;

    const font = {
      loadSystemFonts: false,
      fontFiles: Rec.values(FONT_FILES),
      defaultFontFamily: family,
    };

    return Option.getOrThrow(Option.fromUndefinedOr(new Resvg(svg, { font }).getBBox())).x;
  };

  return left("start") - left("end");
};

/** Columns with ink between two rows, gray labels included. */
const inkColumns = (image: GrayImage, top: number, bottom: number): ReadonlyArray<number> =>
  Arr.filter(Arr.range(0, image.width - 1), (x) =>
    Arr.some(
      Arr.range(Math.floor(top), Math.ceil(bottom)),
      (y) => (image.px[y * image.width + x] ?? 255) < 160,
    ),
  );

const textStyle = (size: number, weight: "normal" | "bold" = "normal") =>
  ({ size, weight, face: "serif" }) satisfies TextStyle;

describe("serif widths", () => {
  it("the committed table is what the bundled fonts say, and the fonts are the documented ones", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const regular = yield* fs.readFile(FONT_FILES.serifRegular);
      const bold = yield* fs.readFile(FONT_FILES.serifBold);
      const mono = yield* fs.readFile(FONT_FILES.monoRegular);
      const folder = `${import.meta.dirname}/../src/render/fonts/source-serif-4`;
      const source = yield* fs.readFileString(`${folder}/SOURCE.md`);
      const licence = yield* fs.readFile(`${folder}/LICENSE.md`);

      assert.deepEqual(buildSerifMetrics({ regular, bold, mono }), metrics);

      for (const file of [regular, bold, licence]) {
        assert.ok(Str.includes(sha256(file))(source), "SOURCE.md records the checksum");
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise));

  it("every width is the one resvg draws: kerning, ligatures, Italian and fallback glyphs", () => {
    const texts = [
      ITALIAN,
      LONG_WORD,
      LONG_URL,
      FALLBACK_LINE,
      "AVATAR To Ta We P. f” offline affine fjord",
      "⚠️ ↔↔ ✅ 漢字 👩‍💻 10 000",
      "Жук Κόσμος x² ½",
    ];

    for (const weight of ["normal", "bold"] as const) {
      for (const text of texts) {
        const style = textStyle(36, weight);
        const set = typeset(text, style);

        for (const [index, piece] of set.pieces.entries()) {
          if (Str.trim(piece.text) === "") continue;

          const end = set.pieces[index + 1]?.dx ?? set.width;
          const family = piece.face === "serif" ? SERIF_FAMILY : MONO_FAMILY;
          const actual = resvgWidth(piece.text, family, style);

          assert.ok(
            Math.abs(end - piece.dx - actual) < 0.05,
            `"${piece.text}" (${weight}): ${end - piece.dx} measured, ${actual} drawn`,
          );
        }
      }
    }
  });

  it("words and spaces add up to the text and to its width", () => {
    const { segments, width } = typeset(ITALIAN, PARAGRAPH);
    const last = Option.getOrThrow(Arr.last(segments));

    assert.equal(
      Arr.join(
        Arr.map(segments, (segment) => segment.text),
        "",
      ),
      ITALIAN,
    );
    assert.ok(Math.abs(last.dx + last.width - width) < 1e-6);
  });
});

describe("serif wrapping", () => {
  it("splits only what is wider than a line, and loses no character of it", () => {
    for (const token of [LONG_WORD, LONG_URL]) {
      const lines = wrapProse(`See ${token} now`, SERIF.measure, PARAGRAPH);

      assert.equal(lines[0], "See", "a long token starts on its own line");
      assert.equal(Str.replace(/^See/u, "")(Arr.join(lines, "")), `${token} now`);
    }
  });

  it("does not break at a no-break space, and composes what arrives decomposed", () => {
    const lines = wrapProse("costa quasi 10 000 €", 200, PARAGRAPH);

    assert.deepEqual(lines, ["costa quasi", "10 000 €"]);
    assert.deepEqual(wrapProse("perché", 984, PARAGRAPH), ["perché"]);
  });

  it("keeps spaces, blank lines and tab stops in code", () => {
    const code = `  a\n\n\tb\nxy\tc${Str.repeat(60)(" ")}end`;
    const lines = wrapCode(code, SERIF.measure, SERIF.elements.code);

    assert.deepEqual(lines.slice(0, 3), ["  a", "", "    b"]);
    assert.equal(Arr.join(lines.slice(3), ""), `xy  c${Str.repeat(60)(" ")}end`);
  });
});

describe("serif layout", () => {
  it("puts titles, rule and first line on the specified grid", () => {
    const layout = layoutOf(bodyOf("First paragraph.\n\nSecond.\n\n# Heading"));
    const baselines = Arr.map(layout.textRuns, (run) => run.y);

    // Title 100, section title 182, rule 222, first text 284, then 50 + 18, then 50 + 32.
    assert.deepEqual(baselines.slice(0, 5), [100, 182, 284, 352, 443]);
    assert.match(layout.svg, /<line x1="72" x2="1332" y1="222" y2="222" [^>]*stroke-width="2"/u);
    // The heading's line ends at 456; 24 to the rule, 15 + 23 to the footer, 41 below its line.
    assert.equal(Option.getOrThrow(Arr.last(layout.textRuns)).y, 518);
    assert.equal(layout.height, 566);
  });

  it("uses no font of the machine and no font setting", () => {
    const { svg } = layoutOf(SERIF_SECTION);

    const families = Arr.dedupe(
      Arr.map(
        Arr.fromIterable(Str.matchAll(/font-family="([^"]+)"/gu)(svg)),
        ([, name = ""]) => name,
      ),
    );

    assert.deepEqual(Arr.sort(families, Order.String), [MONO_FAMILY, SERIF_FAMILY]);
  });

  it("labels default to 32 px, and an explicit size wins", () => {
    const sizeOf = (text: string) =>
      Option.getOrThrow(Arr.findFirst(layoutOf(SERIF_SECTION).textRuns, (run) => run.text === text))
        .size;

    assert.deepEqual([sizeOf("Editor"), sizeOf("Store"), sizeOf("perché è così")], [32, 40, 28]);
  });

  it("cuts an endless section at the height limit, and says so", () => {
    for (const block of ["A line of text.", "- an item", "```\ncode\n```"]) {
      const layout = layoutOf(bodyOf(Arr.join(Arr.replicate(block, 2_000), "\n\n")));

      assert.equal(layout.truncated, true);
      assert.ok(layout.height <= RENDER_LIMITS.maxHeight, `${layout.height} px`);
      assert.ok(
        Arr.some(layout.textRuns, (run) => Str.startsWith("… section truncated")(run.text)),
      );
      assert.ok(Option.getOrThrow(Arr.last(layout.textRuns)).y < layout.height);
    }
  });

  it("uses one deterministic 8 MP embedded image budget on local and hosted", () => {
    const fullPage = new Resvg(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1404" height="1872"><rect width="100" height="100" fill="#222"/></svg>',
    )
      .render()
      .asPng();

    const body = `${Str.repeat(4)("![](annotation:ann_full)\n\n")}After`;

    const input = {
      docTitle: "Test",
      documentId: "doc_budget",
      revision: 1,
      typeface: "serif" as const,
      section: { id: "one", title: "Photos", body },
      annotationImage: () => fullPage,
    };

    const localLayout = layoutSection(input, "ignored");

    const hostedLayout = layoutSection(input, "DejaVu Sans Mono", {
      limits: {
        ...RENDER_LIMITS,
        maxEmbeddedPixels: 8_000_000,
        maxEmbeddedBytes: 12 * 1024 * 1024,
      },
      href: (id) => `https://annotation.invalid/${id}`,
    });

    assert.equal(localLayout.embeddedImages, 3);
    assert.equal(localLayout.height, hostedLayout.height);
    assert.deepEqual(localLayout.textRuns, hostedLayout.textRuns);
    assert.ok(Arr.some(localLayout.textRuns, (run) => run.text === "After"));
    assert.ok(
      Arr.some(localLayout.textRuns, (run) => run.text === "[image omitted: too large to embed]"),
    );
  });
});

const wordsOf = (run: TextRun) =>
  Arr.filter(run.segments ?? [], (segment) => Str.trim(segment.text) !== "");

/** Where a run starts once its anchor is applied. */
const startOf = (run: TextRun) =>
  run.x - (run.width ?? 0) * { start: 0, middle: 0.5, end: 1 }[run.anchor];

describe("a drawn serif page", () => {
  const layout = layoutOf(SERIF_SECTION);
  const png = drawn(SERIF_SECTION);
  const image = decodePng(png);

  it("has no ink past the column of its text, nor past the page's margins", () => {
    assert.deepEqual([image.width, image.height], [layout.width, layout.height]);

    const figureTop = 246;

    const inBody = (run: TextRun) =>
      run.y > figureTop + SERIF_SECTION.figure.height && run.size > SERIF.elements.footer.size;

    for (const run of Arr.filter(layout.textRuns, inBody)) {
      const columns = inkColumns(image, run.y - run.size * 0.8, run.y + run.size * 0.25);
      const first = Option.getOrThrow(Arr.head(columns));
      const last = Option.getOrThrow(Arr.last(columns));

      assert.ok(first >= SERIF.margin, `"${run.text}" starts at ${first}`);
      assert.ok(last < SERIF.margin + SERIF.measure, `"${run.text}" ends at ${last}`);
    }

    const all = inkColumns(image, 0, image.height - 1);

    // The image border and the figure's frame are centred on the margin: one pixel outside it.
    assert.ok(Option.getOrThrow(Arr.head(all)) >= SERIF.margin - 1);
    assert.ok(Option.getOrThrow(Arr.last(all)) <= SERIF.margin + SERIF.fullMeasure);
  });

  it("has every word where the PDF says it is", () =>
    Effect.gen(function* () {
      const stream = streamPdf(
        { title: "Serif", subject: "Revision 1", keywords: "serif", createdAtMs: 0 },
        new ReadableStream({
          start(controller) {
            controller.enqueue({ kind: "image", png, textRuns: layout.textRuns });
            controller.close();
          },
        }),
      );

      const bytes = yield* Effect.promise(() => new Response(stream).arrayBuffer());
      const pdf = Buffer.from(bytes);

      // The text matrices, straight from the page's content stream.
      const placed = Arr.flatMap(
        Arr.fromIterable(Str.matchAll(/\/Length \d+ >>\nstream\n/gu)(pdf.toString("latin1"))),
        (match) => {
          const at = (match.index ?? 0) + match[0].length;
          const data = pdf.subarray(at, pdf.indexOf("\nendstream", at));
          const text = data[0] === 0x78 ? inflateSync(data).toString("latin1") : "";

          return Str.startsWith("q ")(text)
            ? Arr.map(
                Arr.fromIterable(Str.matchAll(/^([\d.]+) 0 0 1 ([\d.]+) ([\d.]+) Tm$/gmu)(text)),
                (found) => ({
                  stretch: Number(found[1]),
                  x: Number(found[2]) / 0.24,
                  y: layout.height - Number(found[3]) / 0.24,
                }),
              )
            : [];
        },
      );

      const segments = Arr.flatMap(layout.textRuns, (run) =>
        Arr.map(run.segments ?? [], (segment) => ({ run, segment })),
      );

      assert.equal(placed.length, segments.length);

      for (const [{ run, segment }, matrix] of Arr.zip(segments, placed)) {
        if (Str.trim(segment.text) === "") continue;

        const width = matrix.stretch * Array.from(segment.text).length * 0.6 * run.size;
        // The white a letter keeps beside it; more for the fixed cells of code.
        const slack = run.size * (run.size === SERIF.elements.code.size ? 0.2 : 0.12);

        const columns = Arr.filter(
          inkColumns(image, run.y - run.size * 0.7, run.y),
          (x) => x >= matrix.x - slack && x <= matrix.x + width + slack,
        );

        // White text on the black ellipse has no edge to find.
        if (segment.text === "Store") continue;

        const first = Option.getOrElse(Arr.head(columns), () => -1);
        const last = Option.getOrElse(Arr.last(columns), () => -1);
        const ink = `"${segment.text}" at ${matrix.x} + ${width}, ink ${first} to ${last}`;

        assert.ok(Math.abs(matrix.y - run.y) < 0.1, ink);

        // Quotes, dots and the like have their ink elsewhere than at their edges.
        if (!/^[\p{L}\d].*[\p{L}\d]$/u.test(segment.text)) continue;

        assert.ok(Math.abs(first - matrix.x) < slack + 1, ink);
        assert.ok(Math.abs(last - (matrix.x + width)) < slack + 1, ink);
      }

      const read = yield* Effect.acquireRelease(readPdfIndependent(pdf), (doc) => doc.close);
      const text = Option.getOrThrow(Arr.head(read.pages)).text;

      for (const run of layout.textRuns) {
        assert.ok(Str.includes(Str.trim(run.text))(text), `the PDF has "${run.text}"`);
      }
    }).pipe(Effect.scoped, Effect.runPromise));

  it("starts and centres labels by their drawn width", () => {
    for (const run of Arr.filter(layout.textRuns, ({ anchor }) => anchor !== "start")) {
      if (run.text === "Store") continue;

      const columns = Arr.filter(
        inkColumns(image, run.y - run.size * 0.7, run.y),
        (x) => Math.abs(x - run.x) <= (run.width ?? 0) + 4,
      );

      const words = wordsOf(run);

      assert.ok(words.length > 0);
      assert.ok(Math.abs(Option.getOrThrow(Arr.head(columns)) - startOf(run)) < 5, run.text);
    }
  });
});
