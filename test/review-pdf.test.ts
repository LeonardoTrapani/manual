import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { Effect, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Str from "effect/String";
import { sha256 } from "../src/core/ids.ts";
import { pdfImageToLuma, readPdfIndependent, type ParsedPdf } from "./fixtures/pdfRead.ts";
import { decodePng, type GrayImage } from "./fixtures/pngDecode.ts";
import {
  FileAnswer,
  LONG_PLAN,
  overHttp,
  parsed,
  refused,
  reviewRoutes,
  type ReviewFile,
} from "./fixtures/reviews.ts";
import { sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";

/**
 * The review PDF, read back with pdf.js and compared with the section images the tablet gets. Where
 * the text is comes from the PDF itself: nothing here knows which typeface drew it.
 */

const WIDTH = 1404;

const HEIGHT = 1872;

const PX_PER_PT = 300 / 72;

const WHITE = 255;

/** Fainter than this is antialiasing nobody sees. */
const INK = 240;

const Published = Schema.Struct({ documentId: Schema.String, revision: Schema.Int });

const Sent = Schema.Struct({
  prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }),
});

const chunk = (type: string, data: Uint8Array) => {
  const frame = Buffer.alloc(8);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);

  frame.writeUInt32BE(data.byteLength);
  frame.writeUInt32BE(crc32(body), 4);

  return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
};

/** A page covered in red diagonal strokes: every row of it has many. */
const stripes = (width: number, height: number) => {
  const row = width * 3 + 1;
  const pixels = Buffer.alloc(row * height, WHITE);
  const header = Buffer.alloc(13);

  for (let y = 0; y < height; y += 1) {
    pixels[y * row] = 0;

    for (let x = (y * 2) % 40; x < width; x += 40)
      pixels.fill(0, y * row + x * 3 + 2, y * row + x * 3 + 4);
  }

  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient>) =>
  program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise);

const local = Effect.acquireRelease(
  Effect.promise(() => startHarness({ host: "none" })),
  (h) => Effect.promise(() => h.close()),
);

const publish = (h: Harness, source: Readonly<Record<string, Schema.Json>>) =>
  Effect.promise(() => tool(h, "manual_publish", source)).pipe(
    Effect.flatMap(({ data }) => Schema.decodeUnknownEffect(Published)(data)),
  );

const routesOf = (h: Harness) => reviewRoutes(overHttp(h.url, h.deviceToken));

/** The file of a revision, and the PDF it describes, read by pdf.js. */
const opened = (h: Harness, documentId: string) =>
  Effect.gen(function* () {
    const routes = routesOf(h);
    const answer = yield* routes.file(documentId, "latest");

    assert.equal(answer.status, 200);

    const { reviewFile } = yield* parsed(answer, FileAnswer);
    const download = yield* routes.pdf(documentId, reviewFile.revision);

    assert.equal(download.status, 200);
    assert.equal(download.headers.get("content-type"), "application/pdf");
    assert.equal(download.headers.get("x-manual-sha256"), reviewFile.sha256);
    assert.equal(download.headers.get("etag"), `"${reviewFile.sha256}"`);
    assert.equal(download.bytes.byteLength, reviewFile.byteLength);
    assert.equal(sha256(download.bytes), reviewFile.sha256, "the hash is that of these bytes");

    const pdf = yield* Effect.acquireRelease(
      readPdfIndependent(download.bytes),
      (open) => open.close,
    );

    assert.equal(pdf.pageCount, reviewFile.pageCount);
    assert.equal(reviewFile.pages.length, reviewFile.pageCount);

    for (const page of pdf.pages) {
      assert.ok(Math.abs(page.widthPt - 336.96) < 0.01, `${page.widthPt} pt wide`);
      assert.ok(Math.abs(page.heightPt - 449.28) < 0.01, `${page.heightPt} pt high`);
    }

    return { file: reviewFile, pdf, bytes: download.bytes };
  });

const sectionImage = (h: Harness, file: ReviewFile, section: string) =>
  Effect.map(
    overHttp(
      h.url,
      h.deviceToken,
    )(`/v1/device/documents/${file.documentId}/revisions/${file.revision}/sections/${section}.png`),
    (answer) => decodePng(answer.bytes),
  );

const rowOf = (px: Uint8Array, y: number) => px.subarray(y * WIDTH, (y + 1) * WIDTH);

const isWhite = (row: Uint8Array) => row.every((sample) => sample === WHITE);

/** Rows that have ink between two columns. */
const inkedRows = (image: GrayImage, from: number, to: number, left: number, right: number) =>
  Arr.filter(Arr.range(Math.max(0, from), Math.min(image.height - 1, to)), (y) =>
    rowOf(image.px, y)
      .subarray(Math.max(0, Math.floor(left)), Math.min(WIDTH, Math.ceil(right)))
      .some((sample) => sample < INK),
  );

const solid = (text: string) => Str.replaceAll(/\s+/gu, "")(text);

type Page = ReviewFile["pages"][number];

/**
 * What must hold for every section: its rows are all on its pages, unchanged and in place, the rest of
 * a page is white, and every line of its text is whole on some page.
 */
const assertSection = (pages: ReadonlyArray<Page>, image: GrayImage, pdf: ParsedPdf) => {
  const first = pages[0];

  assert.ok(first !== undefined);
  assert.equal(first.pageTop, 0, "a section starts at the top of a page");
  assert.deepEqual(
    Arr.map(pages, ({ sectionPage, sectionPages }) => [sectionPage, sectionPages]),
    Arr.map(pages, (_, index) => [index, pages.length]),
  );

  let shown = 0;
  const lines = new Map<string, { readonly text: string; whole: boolean }>();

  for (const { page, pageTop, sourceHeight, sourceTop } of pages) {
    const drawn = pdf.pages[page];
    const [embedded] = drawn?.images ?? [];

    assert.ok(drawn !== undefined && embedded !== undefined);
    assert.deepEqual([embedded.width, embedded.height], [WIDTH, HEIGHT]);
    assert.ok(sourceTop <= shown, `rows ${shown} to ${sourceTop} are on no page`);
    assert.ok(pageTop === (sourceTop === 0 ? 0 : 40));
    assert.ok(pageTop + sourceHeight <= HEIGHT);

    const px = pdfImageToLuma(embedded);

    for (let y = 0; y < HEIGHT; y += 1) {
      const source = y - pageTop + sourceTop;
      const inside = source >= sourceTop && source < sourceTop + sourceHeight;
      const row = rowOf(px, y);

      assert.ok(
        inside ? Buffer.from(row).equals(rowOf(image.px, source)) : isWhite(row),
        `row ${y} of page ${page}`,
      );
    }

    for (const { size, text, width, x, y } of drawn.runs) {
      const baseline = HEIGHT - y * PX_PER_PT - pageTop + sourceTop;
      const em = size * PX_PER_PT;
      const left = x * PX_PER_PT;

      const rows = inkedRows(
        image,
        Math.round(baseline - em * 0.85),
        Math.round(baseline + em * 0.28),
        left,
        left + width * PX_PER_PT,
      );

      assert.ok(rows.length > 0, `"${text}" is written where it is drawn`);

      const key = `${Math.round(baseline)} ${Math.round(left)}`;
      const whole = Arr.every(rows, (row) => row >= sourceTop && row < sourceTop + sourceHeight);

      lines.set(key, { text, whole: whole || (lines.get(key)?.whole ?? false) });
    }

    shown = sourceTop + sourceHeight;
  }

  assert.equal(shown, image.height, "the last row of the section is on its last page");

  for (const { text, whole } of lines.values()) assert.ok(whole, `"${text}" is cut on every page`);
};

const Labelled = Schema.Struct({ text: Schema.String });

/** Every text a figure has. */
const labelsOf = (figure: (typeof LONG_PLAN)["sections"][number]["figure"]) =>
  Arr.map(Arr.filter(figure.shapes, Schema.is(Labelled)), ({ text }) => text);

const pagesOf = (file: ReviewFile, section: string) =>
  Arr.filter(file.pages, ({ sectionId }) => sectionId === section);

const textOf = (pdf: ParsedPdf, pages: ReadonlyArray<Page>) =>
  solid(
    Arr.join(
      Arr.map(pages, ({ page }) => pdf.pages[page]?.text ?? ""),
      "",
    ),
  );

const words = (count: number, from = 0) =>
  Arr.join(
    Arr.makeBy(count, (index) => `parola${from + index}`),
    " ",
  );

const PARAGRAPHS = Arr.makeBy(14, (index) => words(55, index * 100));

const LIST = Arr.makeBy(70, (index) =>
  index % 3 === 0 ? `- Punto ${index}: ${words(22, index * 100)}` : `- Voce breve ${index}`,
);

/** Lines of one glyph that has blank rows inside it, where a careless cut would go. */
const SPLIT_GLYPHS = Arr.makeBy(120, (index) =>
  Str.repeat(9)(["= ", ": ", "i ", "; "][index % 4] ?? ""),
);

const CODE = Arr.makeBy(
  110,
  (index) => `const i${index} = j${index} : ${index} === ${index} ? ";:;" : "ij=";`,
);

const TALL = {
  title: "Sezioni lunghe",
  sections: [
    { id: "paragraphs", title: "Paragrafi", body: Arr.join(PARAGRAPHS, "\n\n") },
    { id: "list", title: "Elenco", body: Arr.join(LIST, "\n") },
    {
      id: "code",
      title: "Codice",
      body: `Prima.\n\n\`\`\`\n${Arr.join(CODE, "\n")}\n\`\`\`\n\nDopo.`,
    },
    {
      id: "figure",
      title: "Figura",
      figure: LONG_PLAN.sections[0]?.figure ?? null,
      body: Arr.join(Arr.take(PARAGRAPHS, 8), "\n\n"),
    },
    { id: "short", title: "Breve", body: "Una riga." },
  ],
};

describe("the review PDF", () => {
  it("shows the launch plan as 12 tablet pages, one per section, with its text", () =>
    run(
      Effect.gen(function* () {
        const h = yield* local;
        const { documentId } = yield* publish(h, { projectKey: "locus", ...LONG_PLAN });
        const { bytes, file, pdf } = yield* opened(h, documentId);

        assert.equal(file.pageCount, 12);
        assert.equal(file.title, LONG_PLAN.title);
        assert.equal(pdf.title, LONG_PLAN.title);
        assert.deepEqual([file.revision, file.latestRevision], [1, 1]);
        assert.equal(file.pdf, `/v1/device/documents/${documentId}/revisions/1/review.pdf`);
        assert.deepEqual(
          Arr.map(file.pages, ({ page, sectionId, sectionTitle }) => [
            page,
            sectionId,
            sectionTitle,
          ]),
          Arr.map(LONG_PLAN.sections, ({ id, title }, index) => [index, id, title]),
        );

        for (const section of LONG_PLAN.sections) {
          const pages = pagesOf(file, section.id);
          const image = yield* sectionImage(h, file, section.id);
          const text = textOf(pdf, pages);

          assertSection(pages, image, pdf);
          assert.ok(Str.includes(solid(section.title))(text), section.title);

          for (const label of labelsOf(section.figure)) {
            assert.ok(Str.includes(solid(label))(text), label);
          }
        }

        const routes = routesOf(h);
        const again = yield* routes.pdf(documentId, 1);

        assert.ok(Buffer.from(again.bytes).equals(bytes), "the same bytes every time");
        yield* Effect.promise(() => h.restart());

        const refreshed = yield* Effect.flatMap(
          routesOf(h).file(documentId, 1, "?refresh=1"),
          (answer) => parsed(answer, FileAnswer),
        );

        assert.deepEqual(refreshed.reviewFile, file, "made again after a restart, it is the same");

        const known = yield* Effect.flatMap(routesOf(h).fileByHash(file.sha256), (answer) =>
          parsed(answer, FileAnswer),
        );

        assert.deepEqual(known.reviewFile, file);

        const unknown = yield* Effect.flatMap(routesOf(h).fileByHash(sha256("other")), refused);

        assert.deepEqual([unknown.status, unknown.code], [404, "not_found"]);
      }),
    ));

  it("keeps a stable page map with all sections and body text for the launch plan in serif", () =>
    run(
      Effect.gen(function* () {
        const h = yield* local;

        const serifSections = Arr.map(LONG_PLAN.sections, (section) => {
          const { caption: _caption, ...figure } = section.figure;

          return {
            id: section.id,
            title: section.title,
            body: `Body of ${section.id}: decide before launch.`,
            figure,
          };
        });

        const { documentId } = yield* publish(h, {
          projectKey: "locus",
          title: LONG_PLAN.title,
          typeface: "serif",
          sections: serifSections,
        });

        const { bytes, file, pdf } = yield* opened(h, documentId);

        assert.equal(file.title, LONG_PLAN.title);
        assert.equal(pdf.title, LONG_PLAN.title);
        assert.equal(file.pageCount, 24);
        assert.equal(file.pageCount, pdf.pageCount);
        assert.equal(file.pages.length, file.pageCount);

        const sectionOrder = Arr.dedupe(Arr.map(file.pages, ({ sectionId }) => sectionId));

        assert.deepEqual(
          sectionOrder,
          Arr.map(serifSections, ({ id }) => id),
        );

        for (const [index, section] of serifSections.entries()) {
          const pages = pagesOf(file, section.id);
          const image = yield* sectionImage(h, file, section.id);
          const text = textOf(pdf, pages);

          assert.ok(pages.length >= 1, `${section.id} must have at least one page`);
          assertSection(pages, image, pdf);
          assert.ok(Str.includes(solid(section.title))(text), section.title);
          assert.ok(Str.includes(solid(section.body))(text), section.body);

          const original = LONG_PLAN.sections[index];

          if (original !== undefined) {
            for (const label of labelsOf(original.figure)) {
              assert.ok(Str.includes(solid(label))(text), label);
            }
          }
        }

        const routes = routesOf(h);
        const again = yield* routes.pdf(documentId, 1);

        assert.ok(Buffer.from(again.bytes).equals(bytes), "the same serif bytes every time");
        yield* Effect.promise(() => h.restart());

        const refreshed = yield* Effect.flatMap(
          routesOf(h).file(documentId, 1, "?refresh=1"),
          (answer) => parsed(answer, FileAnswer),
        );

        assert.deepEqual(
          refreshed.reviewFile,
          file,
          "serif page map and sha256 stay stable after a restart",
        );
      }),
    ));

  it("cuts long paragraphs, lists, code and figures between their lines, and loses no row", () =>
    run(
      Effect.gen(function* () {
        const h = yield* local;
        const { documentId } = yield* publish(h, { projectKey: "locus", ...TALL });
        const { file, pdf } = yield* opened(h, documentId);

        for (const { id } of TALL.sections) {
          const pages = pagesOf(file, id);
          const image = yield* sectionImage(h, file, id);

          assertSection(pages, image, pdf);
          assert.equal(pages.length > 1, id !== "short", `${id} has ${pages.length} pages`);

          for (const [before, after] of Arr.zip(pages, Arr.drop(pages, 1))) {
            assert.equal(
              after.sourceTop,
              before.sourceTop + before.sourceHeight,
              `${id} has room between its lines: nothing is shown twice`,
            );
          }
        }

        const text = (id: string) => textOf(pdf, pagesOf(file, id));

        for (const paragraph of PARAGRAPHS) {
          assert.ok(Str.includes(solid(paragraph))(text("paragraphs")));
        }

        for (const item of LIST) {
          assert.ok(Str.includes(solid(Str.slice(2)(item)))(text("list")), item);
        }

        for (const line of CODE) assert.ok(Str.includes(solid(line))(text("code")), line);

        assert.ok(Str.includes("LAUNCHBRIEF")(text("figure")));
      }),
    ));

  it("never cuts through a glyph, wherever the page limit falls in a line", () =>
    run(
      Effect.gen(function* () {
        const h = yield* local;

        // Headings, body and code have different line heights: each prefix moves the limit.
        const sections = Arr.makeBy(7, (index) => ({
          id: `shift-${index}`,
          title: `Spostamento ${index}`,
          body: Arr.join(
            [
              ...Arr.makeBy(index % 5, () => "## i : j = ;"),
              ...Arr.makeBy(index, () => "Riga : i = j ; ÷"),
              `\`\`\`\n${Arr.join(SPLIT_GLYPHS, "\n")}\n\`\`\``,
            ],
            "\n\n",
          ),
        }));

        const { documentId } = yield* publish(h, {
          projectKey: "locus",
          title: "Spostamenti",
          sections,
        });

        const { file, pdf } = yield* opened(h, documentId);

        for (const { id } of sections) {
          const image = yield* sectionImage(h, file, id);

          assertSection(pagesOf(file, id), image, pdf);
        }
      }),
    ));

  it("repeats 48 rows where a drawing leaves no room for a cut", () =>
    run(
      Effect.gen(function* () {
        const h = yield* local;

        const sent = yield* Effect.promise(() =>
          sendPrompt(
            h,
            {
              clientId: "dense-0001",
              kind: "page",
              target: { pageKey: "pk_dense", projectKey: "locus" },
              page: { fileKind: "NOTE", page: 0 },
            },
            stripes(1200, 1700),
          ),
        );

        const { prompt } = yield* Schema.decodeUnknownEffect(Sent)(sent.body);

        const { documentId } = yield* publish(h, {
          sessionId: prompt.sessionId,
          title: "Disegno fitto",
          sections: [
            {
              id: "dense",
              title: "Fitto",
              body: `${words(85)}\n\n![segni](annotation:${prompt.id})`,
            },
          ],
        });

        const { file, pdf } = yield* opened(h, documentId);
        const image = yield* sectionImage(h, file, "dense");
        const [first, second] = file.pages;

        assertSection(file.pages, image, pdf);
        assert.ok(first !== undefined && second !== undefined);
        assert.equal(first.sourceHeight, HEIGHT, "the page is full");
        assert.equal(second.sourceTop, HEIGHT - 48);

        const [drawn] = pdf.pages[0]?.images ?? [];

        assert.ok(drawn !== undefined);

        const channels = drawn.data.length / (drawn.width * drawn.height);

        assert.ok(
          drawn.data.some(
            (red, index) =>
              index % channels === 0 && red > 200 && (drawn.data[index + 1] ?? 0) < 100,
          ),
          "colour stays colour",
        );
      }),
    ));
});
