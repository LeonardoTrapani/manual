import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Resvg } from "@resvg/resvg-js";
import { Effect } from "effect";
import * as Arr from "effect/Array";

import { streamPdf, type PdfPageSpec } from "../src/files/pdf.ts";
import { layoutSection, type SectionRenderInput } from "../src/render/render.ts";
import monoGolden from "./fixtures/mono-golden.json" with { type: "json" };
import { readPdfIndependent } from "./fixtures/pdfRead.ts";

const FIGURE_ITEMS = "shapes" as const;

const RICH_INPUT: SectionRenderInput = {
  docTitle: "Design review · 26 March 2026",
  documentId: "doc_golden",
  revision: 2,
  section: {
    id: "sec_mono_golden",
    title: "Architecture overview & notes",
    figure: {
      width: 900,
      height: 220,
      caption: "Figure 1: request flow between tablet and server.",
      [FIGURE_ITEMS]: [
        {
          type: "rect",
          id: "box1",
          x: 20,
          y: 40,
          width: 220,
          height: 100,
          fill: "none",
          stroke: "black",
          strokeWidth: 3,
          radius: 8,
        },
        {
          type: "ellipse",
          id: "dot1",
          cx: 450,
          cy: 90,
          rx: 40,
          ry: 25,
          fill: "gray",
          stroke: "black",
        },
        {
          type: "line",
          id: "arr1",
          x1: 240,
          y1: 90,
          x2: 400,
          y2: 90,
          stroke: "black",
          strokeWidth: 3,
          arrow: "end",
        },
        { type: "text", id: "lbl1", x: 40, y: 100, text: "Tablet" },
        { type: "text", id: "lbl2", x: 450, y: 98, text: "API", weight: "bold", anchor: "middle" },
        { type: "text", id: "lbl3", x: 860, y: 100, text: "Storage", size: 24, anchor: "end" },
      ],
    },
    body: Arr.join(
      [
        "# Heading one",
        "",
        "«È già qui», dice l’editor. Più tardi, il caffè costa 3 € — caffè, città, perché, più, così, ò, ù. Visit https://example.invalid/very/long/path/segment/without/any/spaces/for/wrapping/verification/1234567890 for details.",
        "",
        "## Heading two",
        "",
        "- First bullet item with enough text to wrap across more than one monospace line cleanly on the Nomad portrait page.",
        "- Second bullet with Italian à è é ì ò ù",
        "",
        "### Heading three",
        "",
        "1. Close the lid while the connection is down.",
        "2. Open the same draft after a restart.",
        "",
        "```",
        "const x = 1;",
        'console.log("hello", x);',
        "",
        "// long line that wraps inside the box: 0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz",
        "```",
      ],
      "\n",
    ),
  },
  annotationImage: () => null,
};

const TRUNCATED_INPUT: SectionRenderInput = {
  docTitle: "Long mono doc",
  documentId: "doc_trunc",
  revision: 1,
  section: {
    id: "sec_trunc",
    title: "Overflow section",
    body: Arr.join(
      Arr.makeBy(300, (index) => `Paragraph number ${index + 1} with steady text.`),
      "\n\n",
    ),
  },
  annotationImage: () => null,
};

const collectStream = (stream: ReadableStream<Uint8Array>): Effect.Effect<Buffer> =>
  Effect.promise(() => {
    const chunks: Array<Uint8Array> = [];
    const reader = stream.getReader();

    const pump = (): Promise<Buffer> =>
      reader.read().then((next) => {
        if (next.done) return Buffer.concat(chunks);

        chunks.push(next.value);

        return pump();
      });

    return pump();
  });

const singlePageStream = (page: PdfPageSpec): ReadableStream<PdfPageSpec> =>
  new ReadableStream<PdfPageSpec>({
    start(controller) {
      controller.enqueue(page);
      controller.close();
    },
  });

describe("mono layout golden baseline", () => {
  it("preserves exact SVG, dimensions, line breaks and text runs for a rich mono section", () => {
    const layout = layoutSection(RICH_INPUT, "DejaVu Sans Mono");

    assert.equal(layout.width, monoGolden.rich.width);
    assert.equal(layout.height, monoGolden.rich.height);
    assert.equal(layout.truncated, monoGolden.rich.truncated);
    assert.deepEqual(
      Arr.map(layout.textRuns, (run) => run.text),
      monoGolden.rich.lines,
    );
    assert.deepEqual(layout.textRuns, monoGolden.rich.textRuns);
    assert.equal(layout.svg, monoGolden.rich.svg);
  });

  it("preserves exact SVG, height, line breaks and truncation notice for an overflowing mono section", () => {
    const layout = layoutSection(TRUNCATED_INPUT, "DejaVu Sans Mono");

    assert.equal(layout.width, monoGolden.truncated.width);
    assert.equal(layout.height, monoGolden.truncated.height);
    assert.equal(layout.truncated, monoGolden.truncated.truncated);
    assert.deepEqual(
      Arr.map(layout.textRuns, (run) => run.text),
      monoGolden.truncated.lines,
    );
    assert.deepEqual(layout.textRuns, monoGolden.truncated.textRuns);
    assert.equal(layout.svg, monoGolden.truncated.svg);
  });

  it("preserves exact PDF page size, extracted text and text item positions for mono output", () =>
    Effect.gen(function* () {
      const layout = layoutSection(RICH_INPUT, "DejaVu Sans Mono");

      const png = new Resvg(layout.svg, {
        font: {
          loadSystemFonts: false,
          fontFiles: [
            "apps/cloud/node_modules/dejavu-fonts-ttf/ttf/DejaVuSansMono.ttf",
            "apps/cloud/node_modules/dejavu-fonts-ttf/ttf/DejaVuSansMono-Bold.ttf",
          ],
          defaultFontFamily: "DejaVu Sans Mono",
          monospaceFamily: "DejaVu Sans Mono",
        },
        background: "#ffffff",
      })
        .render()
        .asPng();

      const pdfBytes = yield* collectStream(
        streamPdf(
          {
            title: RICH_INPUT.docTitle,
            subject: "Revision 2",
            keywords: "golden",
            createdAtMs: 1_797_422_400_000,
          },
          singlePageStream({ kind: "image", png, textRuns: layout.textRuns }),
        ),
      );

      const pdf = yield* Effect.acquireRelease(readPdfIndependent(pdfBytes), (doc) => doc.close);
      const page = pdf.pages[0];

      assert.notEqual(page, undefined);

      if (page === undefined) return;

      assert.equal(page.widthPt, monoGolden.pdf.widthPt);
      assert.equal(page.heightPt, monoGolden.pdf.heightPt);
      assert.equal(page.text, monoGolden.pdf.text);
      assert.deepEqual(page.textItems, monoGolden.pdf.textItems);
    }).pipe(Effect.scoped, Effect.runPromise));
});
