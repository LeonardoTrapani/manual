import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Clock, Effect, Layer, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";

import { AppError } from "../src/core/errors.ts";
import { DRAWING_FAMILY, DRAWING_GENERATION, drawingKey } from "../src/mcp/pageReader.ts";
import { PdfPageRenderer, type PdfPagesJob } from "../src/render/pdfPages.ts";

import { diagramPdf, imagePdf, markerOf, pageSizeOf } from "./fixtures/diagramPdf.ts";
import { modernPost } from "./fixtures/modern.ts";
import { syntheticPdf } from "./fixtures/pdfs.ts";
import { decodePng, type GrayImage } from "./fixtures/pngDecode.ts";
import { overHttp, parsed, ReviewAnswer, reviewRoutes, SubmitAnswer } from "./fixtures/reviews.ts";
import { Canvas } from "./fixtures/synth.ts";
import { mcp, startHarness, tool, type Harness } from "./helpers.ts";

/**
 * manual_read_pages: any page of an uploaded PDF as an image the agent reads, drawn by PDFium from
 * the stored original, version-pinned, cached, and read-only.
 */

const UploadLink = Schema.Struct({ upload: Schema.Struct({ url: Schema.String }) });

const Uploaded = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Int,
  sha256: Schema.String,
  pageCount: Schema.NullOr(Schema.Int),
});

const ReadPages = Schema.Struct({
  documentId: Schema.String,
  title: Schema.String,
  revision: Schema.Int,
  pageCount: Schema.Int,
  pages: Schema.Array(
    Schema.Struct({
      page: Schema.Int,
      drawn: Schema.Boolean,
      width: Schema.Int,
      height: Schema.Int,
      complete: Schema.Boolean,
    }),
  ),
});

const Item = Schema.Struct({
  type: Schema.String,
  text: Schema.optional(Schema.String),
  data: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
});

type Item = typeof Item.Type;

const ToolResult = Schema.Struct({
  content: Schema.Array(Item),
  isError: Schema.optional(Schema.Boolean),
});

const ToolError = Schema.Struct({ error: Schema.String });

/** An answer's page count, which is null when neither the upload nor PDFium could count. */
const Counted = Schema.Struct({ pageCount: Schema.NullOr(Schema.Int) });

const Published = Schema.Struct({ documentId: Schema.String });

const ToolList = Schema.Struct({
  result: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
});

type Json = Readonly<Record<string, Schema.Json>>;

const lenient = { onExcessProperty: "ignore" } as const;

/** The cached drawings of PDF pages. */
const DRAWINGS = "SELECT key FROM ink_composites WHERE key LIKE 'pdf-page:%'";

/** The page's point (x, y from the top-left corner) in an image of it. */
const at = (image: GrayImage, index: number, x: number, y: number) => {
  const size = pageSizeOf(index);
  const row = Math.round((y * image.height) / size.height);

  return image.px[row * image.width + Math.round((x * image.width) / size.width)] ?? 255;
};

/** Dark pixels in a band of the image, as a share of it: text and lines are there, or not. */
const inkIn = (image: GrayImage, index: number, top: number, bottom: number) => {
  const size = pageSizeOf(index);
  const from = Math.round((top * image.height) / size.height);
  const to = Math.round((bottom * image.height) / size.height);
  const band = image.px.subarray(from * image.width, to * image.width);

  return Arr.reduce(band, 0, (dark, luma) => (luma < 128 ? dark + 1 : dark)) / band.length;
};

const imagesOf = (content: ReadonlyArray<Item>) =>
  Arr.filter(content, (item) => item.type === "image");

const labelsOf = (content: ReadonlyArray<Item>) =>
  Arr.filter(content, (item) => Str.startsWith("Page ")(item.text ?? ""));

describe("manual_read_pages", () => {
  let h: Harness;

  beforeEach(() =>
    startHarness({}).then((started) => {
      h = started;
    }),
  );

  afterEach(() => h.close());

  const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient>) =>
    program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise);

  const called = (name: string, args: Json) => Effect.promise(() => tool(h, name, args));

  const uploadPdf = (args: Json, bytes: Uint8Array) =>
    Effect.gen(function* () {
      const { data } = yield* called("manual_upload_pdf", args);
      const { upload } = yield* Schema.decodeUnknownEffect(UploadLink, lenient)(data);
      const request = HttpClientRequest.put(upload.url);

      const response = yield* HttpClient.execute(
        HttpClientRequest.bodyUint8Array(request, bytes, "application/pdf"),
      );

      const text = yield* response.text;

      assert.equal(response.status, 201, text);

      return yield* Schema.decodeEffect(Schema.fromJsonString(Uploaded))(text);
    });

  const readPages = (args: Json) =>
    Effect.gen(function* () {
      const { data, result } = yield* called("manual_read_pages", args);
      const answer = yield* Schema.decodeUnknownEffect(ToolResult, lenient)(result);

      return { data, content: answer.content, isError: answer.isError === true };
    });

  const refusal = (args: Json) =>
    Effect.gen(function* () {
      const { data, isError } = yield* readPages(args);

      assert.ok(isError);

      const { error } = yield* Schema.decodeUnknownEffect(ToolError, lenient)(data);

      return error;
    });

  const refusals = (cases: ReadonlyArray<Json>) =>
    Effect.forEach(cases, refusal, { concurrency: 1 });

  /** The uploaded file as a review names it. */
  const fileOf = (uploaded: typeof Uploaded.Type) => ({
    documentId: uploaded.documentId,
    revision: uploaded.revision,
    fileSha256: uploaded.sha256,
    pageCount: uploaded.pageCount ?? 0,
  });

  /** A submitted review of one page (zero-based) of a file: its note is unread. */
  const reviewPage = (file: Json, page: number) =>
    Effect.gen(function* () {
      const routes = reviewRoutes(overHttp(h.url, h.deviceToken));

      const begin = routes.begin({
        clientId: `read-pages-${page}`,
        createdAt: "2026-12-18T10:00:00Z",
        ...file,
        pages: [{ page, clientId: `read-pages-${page}-p` }],
      });

      const begun = yield* Effect.flatMap(begin, (answer) => parsed(answer, ReviewAnswer));
      const canvas = new Canvas(612, 792);

      canvas.line(80, 100, 300, 100, 3);

      yield* routes.upload(begun.review.id, page, {
        clientId: `read-pages-${page}-p`,
        image: canvas.png(),
        ink: '{"strokes":[[[1,1],[2,3]]]}',
      });

      return yield* Effect.flatMap(routes.submit(begun.review.id), (answer) =>
        parsed(answer, SubmitAnswer),
      );
    });

  it("draws unmarked pages of an uploaded PDF, labelled and legible, without marking notes seen", () =>
    run(
      Effect.gen(function* () {
        const pdf = diagramPdf({ pages: 6 });
        const uploaded = yield* uploadPdf({ title: "Field guide", projectKey: "locus" }, pdf);

        assert.equal(uploaded.pageCount, 6);

        // The user marked page 2 (zero-based 1); the agent reads pages 1, 4 and 6, none marked.
        yield* reviewPage(fileOf(uploaded), 1);

        const unreadBefore = h.app.db.sql
          .exec("SELECT id FROM prompts WHERE status = 'pending'")
          .toArray();

        const drawingsBefore = h.app.db.sql.exec(DRAWINGS).toArray().length;
        const of = { documentId: uploaded.documentId, revision: 1 };
        const first = yield* readPages({ ...of, pages: [1, 4, 6] });

        assert.ok(!first.isError);

        const summary = yield* Schema.decodeUnknownEffect(ReadPages, lenient)(first.data);

        assert.equal(summary.pageCount, 6);
        assert.deepEqual(
          Arr.map(summary.pages, (page) => [page.page, page.drawn, page.complete]),
          [
            [1, true, true],
            [4, true, true],
            [6, true, true],
          ],
        );

        const labels = labelsOf(first.content);

        assert.deepEqual(
          Arr.map(labels, (item) => item.text),
          [
            'Page 1 of 6 · "Field guide" v1',
            'Page 4 of 6 · "Field guide" v1',
            'Page 6 of 6 · "Field guide" v1',
          ],
        );

        // Each image right after its label.
        Arr.forEach(labels, (label) => {
          const next = first.content[first.content.indexOf(label) + 1];

          assert.equal(next?.type, "image");
          assert.equal(next?.mimeType, "image/png");
        });

        assert.ok(
          Arr.some(first.content, (item) => Str.includes("manual_annotations")(item.text ?? "")),
          "the answer says where the ink is",
        );

        const pngs = yield* Effect.forEach(
          imagesOf(first.content),
          (item) => Effect.fromResult(Base64.decode(item.data ?? "")),
          { concurrency: 1 },
        );

        Arr.forEach([0, 3, 5], (index, nth) => {
          const image = decodePng(pngs[nth] ?? new Uint8Array());
          const size = pageSizeOf(index);
          const marker = markerOf(index);
          const elsewhere = markerOf(index + 1);

          // The longer side is 1568 px, the page's proportions kept.
          assert.equal(Math.max(image.width, image.height), 1568);
          assert.ok(Math.abs(image.width / image.height - size.width / size.height) < 0.01);

          // This page's marker square is black, and where another page has it is white.
          assert.ok(at(image, index, marker.x + 20, marker.y + 20) < 64, `page ${index + 1}`);
          assert.ok(at(image, index, elsewhere.x + 20, marker.y + 20) > 200);

          // The heading, the body text and the chart are drawn; the margin is blank.
          assert.ok(inkIn(image, index, 72 + 4, 72 + 26) > 0.02, "heading");
          assert.ok(inkIn(image, index, 72 + 38, 72 + 52) > 0.005, "body text");
          assert.ok(inkIn(image, index, 200, 360) > 0.005, "chart");
          assert.ok(at(image, index, 20, size.height / 2) > 250, "margin");
        });

        // Reading marks nothing seen and changes no document.
        const unreadAfter = h.app.db.sql
          .exec("SELECT id FROM prompts WHERE status = 'pending'")
          .toArray();

        const revisions = h.app.db.sql
          .exec("SELECT 1 FROM revisions WHERE document_id = ?", uploaded.documentId)
          .toArray();

        assert.deepEqual(unreadAfter, unreadBefore);
        assert.equal(revisions.length, 1);

        // Each page was drawn once: a second read sends the same images from the cache.
        const drawings = h.app.db.sql.exec(DRAWINGS).toArray().length;

        assert.equal(drawings, drawingsBefore + 3);

        const second = yield* readPages({ ...of, pages: [6, 1] });
        const firstImages = imagesOf(first.content);

        assert.equal(h.app.db.sql.exec(DRAWINGS).toArray().length, drawings);
        assert.deepEqual(
          Arr.map(imagesOf(second.content), (item) => item.data),
          [firstImages[2]?.data, firstImages[0]?.data],
        );
      }),
    ));

  it("keeps a bounded cache of drawings: the oldest leave first, and an older engine's at once", () => {
    const store = h.app.store;
    const cap = { family: "pdf-page:", keep: 2 };

    const blobCount = () =>
      h.app.db.sql.exec("SELECT id FROM blobs WHERE id LIKE 'blb_cache%'").toArray().length;

    const keys = () =>
      Arr.map(
        h.app.db.sql
          .exec<{ readonly key: string }>(
            "SELECT key FROM ink_composites WHERE key LIKE 'pdf-page:%' ORDER BY key",
          )
          .toArray(),
        (row) => row.key,
      );

    const blob = (id: string) => ({
      id: `blb_cache${id}`,
      mime: "image/png",
      sha256: Str.repeat(64)("a"),
      width: 1,
      height: 1,
      inline: new Uint8Array([1]),
    });

    const put = (generation: string, page: string) =>
      store.putCappedComposite(`pdf-page:${generation}${page}`, blob(`${generation}${page}`), {
        ...cap,
        generation,
      });

    store.putInkComposite("ink-composite", blob("ink"));
    put("g1:", "a");
    put("g1:", "b");
    put("g1:", "c");

    // Two kept, the oldest gone with its blob; an ink composite is no drawing and stays.
    assert.deepEqual(keys(), ["pdf-page:g1:b", "pdf-page:g1:c"]);
    assert.equal(blobCount(), 3);
    assert.ok(store.inkComposite("ink-composite") !== undefined);

    // A new engine build: its first drawing takes every one of the older build with it.
    put("g2:", "a");

    assert.deepEqual(keys(), ["pdf-page:g2:a"]);
    assert.equal(blobCount(), 2);
    assert.ok(store.inkComposite("ink-composite") !== undefined);
  });

  it("refuses what it cannot read with clear codes", () =>
    run(
      Effect.gen(function* () {
        const uploaded = yield* uploadPdf(
          { title: "Field guide", projectKey: "locus" },
          diagramPdf({ pages: 3 }),
        );

        const of = { documentId: uploaded.documentId, revision: 1 };

        const { data: plan } = yield* called("manual_publish", {
          title: "Plan",
          projectKey: "locus",
          sections: [{ title: "One", body: "Text" }],
        });

        const { documentId: planId } = yield* Schema.decodeUnknownEffect(Published, lenient)(plan);

        // A PDF only on the tablet was never uploaded: only its marked pages are, as notes.
        const { review: local } = yield* reviewPage(
          { source: "local", title: "Pocket guide", pageCount: 4, fileSha256: Str.repeat(64)("e") },
          0,
        );

        const codes = yield* refusals([
          { ...of, pages: [4] },
          { ...of, pages: [0] },
          { ...of, pages: [1, 2, 3, 1, 2] },
          { ...of, pages: [] },
          { documentId: uploaded.documentId, pages: [1] },
          { ...of, revision: 2, pages: [1] },
          { documentId: "doc_missing", revision: 1, pages: [1] },
          // A document of sections has no uploaded PDF.
          { documentId: planId, revision: 1, pages: [1] },
          { documentId: local.documentId, revision: 1, pages: [1] },
          // A note, or a review, is not a document.
          { documentId: local.prompts[0]?.id ?? "", revision: 1, pages: [1] },
          { documentId: local.id, revision: 1, pages: [1] },
        ]);

        assert.deepEqual(codes, [
          "page_out_of_range",
          "invalid_arguments",
          "invalid_arguments",
          "invalid_arguments",
          "invalid_arguments",
          "revision_not_found",
          "not_found",
          "not_a_pdf_document",
          "local_document",
          "not_a_document",
          "not_a_document",
        ]);
      }),
    ));

  it("keeps PDFium inside its memory bound: names the page it cannot draw, draws the others", () =>
    run(
      Effect.gen(function* () {
        // A 3000 × 2400 uncompressed image: 21.6 MB in the file, as much again decoded, past 64 MiB.
        const heavy = yield* uploadPdf(
          { title: "Scan", projectKey: "locus" },
          imagePdf({ width: 3000, height: 2400 }),
        );

        const read = yield* readPages({ documentId: heavy.documentId, revision: 1, pages: [1, 2] });

        assert.ok(!read.isError);

        const summary = yield* Schema.decodeUnknownEffect(ReadPages, lenient)(read.data);

        assert.deepEqual(
          Arr.map(summary.pages, (page) => [page.page, page.drawn]),
          [
            [1, false],
            [2, true],
          ],
        );
        assert.ok(
          Arr.some(labelsOf(read.content), (item) =>
            Str.startsWith('Page 1 of 2 · "Scan" v1 · not drawn: The PDF engine stopped')(
              item.text ?? "",
            ),
          ),
        );
        assert.equal(imagesOf(read.content).length, 1);

        // Asked again, page 2 comes from the cache and page 1 is named again, page by page.
        const again = yield* readPages({
          documentId: heavy.documentId,
          revision: 1,
          pages: [1, 2],
        });

        assert.ok(!again.isError);

        const replayed = yield* Schema.decodeUnknownEffect(ReadPages, lenient)(again.data);

        assert.deepEqual(
          Arr.map(replayed.pages, (page) => [page.page, page.drawn]),
          [
            [1, false],
            [2, true],
          ],
        );
        assert.deepEqual(
          Arr.map(imagesOf(again.content), (item) => item.data),
          Arr.map(imagesOf(read.content), (item) => item.data),
        );

        // The engine recovers: a small image page is drawn whole afterwards.
        const light = yield* uploadPdf(
          { title: "Small scan", projectKey: "locus" },
          imagePdf({ width: 600, height: 480 }),
        );

        const fine = yield* readPages({ documentId: light.documentId, revision: 1, pages: [1] });

        assert.equal(imagesOf(fine.content).length, 1);

        // A PDF past the engine's 40 MiB is refused before any byte is read.
        const large = yield* uploadPdf(
          { title: "Large", projectKey: "locus" },
          syntheticPdf({ pages: 2, minBytes: 41 * 1024 * 1024 }),
        );

        const tooLarge = yield* refusal({ documentId: large.documentId, revision: 1, pages: [1] });

        assert.equal(tooLarge, "pdf_too_large_to_read");
      }),
    ));

  it("keeps the page count PDFium found when a replay draws nothing, and never says of 0", () =>
    run(
      Effect.gen(function* () {
        // Uncounted by the upload, and page 1 stops the engine.
        const scan = yield* uploadPdf(
          { title: "Uncounted scan", projectKey: "locus" },
          imagePdf({ width: 3000, height: 2400, count: "4 0 R" }),
        );

        assert.equal(scan.pageCount, null);

        const of = { documentId: scan.documentId, revision: 1, pages: [1, 2] };
        const first = yield* readPages(of);
        const replay = yield* readPages(of);

        const labels = (content: ReadonlyArray<Item>) =>
          Arr.map(labelsOf(content), (item) => Str.split(" · ")(item.text ?? "")[0]);

        assert.deepEqual(labels(first.content), ["Page 1 of 2", "Page 2 of 2"]);
        assert.deepEqual(labels(replay.content), ["Page 1 of 2", "Page 2 of 2"]);

        const summary = yield* Schema.decodeUnknownEffect(ReadPages, lenient)(replay.data);

        assert.equal(summary.pageCount, 2);
      }),
    ));

  it("sends cached pages of an uncounted PDF the engine cannot count, labelled without a count", () =>
    run(
      Effect.gen(function* () {
        // A header and nothing PDFium can open: the upload counts no pages, and neither can PDFium.
        const uploaded = yield* uncountedWithPage1Cached;

        const read = yield* readPages({ documentId: uploaded.documentId, revision: 1, pages: [1] });

        assert.ok(!read.isError);
        assert.deepEqual(
          Arr.map(labelsOf(read.content), (item) => item.text),
          ['Page 1 · "Opaque" v1'],
        );
        assert.equal(imagesOf(read.content).length, 1);

        const { pageCount } = yield* Schema.decodeUnknownEffect(Counted, lenient)(read.data);

        assert.equal(pageCount, null);
      }),
    ));

  /** Starts this test's Manual again, with `draw` as its PDF engine and `deadlineMillis` per call. */
  const withEngine = (
    draw: (job: PdfPagesJob) => ReturnType<(typeof PdfPageRenderer)["Service"]["draw"]>,
    deadlineMillis: number,
  ) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => h.close());

      h = yield* Effect.promise(() =>
        startHarness({
          readPages: { renderer: Layer.succeed(PdfPageRenderer, { draw }), deadlineMillis },
        }),
      );
    });

  /** An uncounted PDF whose page 1 was drawn and cached before (here by hand). */
  const uncountedWithPage1Cached = Effect.gen(function* () {
    const bytes = new TextEncoder().encode(`%PDF-1.4\n%${Str.repeat(64)("x")}\n%%EOF\n`);
    const uploaded = yield* uploadPdf({ title: "Opaque", projectKey: "locus" }, bytes);

    assert.equal(uploaded.pageCount, null);

    h.app.store.putCappedComposite(
      drawingKey(uploaded.sha256, 1),
      {
        id: "blb_opaque1",
        mime: "image/png",
        sha256: Str.repeat(64)("b"),
        width: 10,
        height: 10,
        inline: new Canvas(10, 10).png(),
      },
      { family: DRAWING_FAMILY, generation: DRAWING_GENERATION, keep: 200 },
    );

    return uploaded;
  });

  it("sends the cached pages when counting an uncounted PDF runs out of time", () =>
    run(
      Effect.gen(function* () {
        const asked = { count: 0 };

        // An engine that never answers: the count is given up at the call's deadline.
        yield* withEngine((job) => {
          if (job.pages.length === 0) asked.count += 1;

          return Effect.never;
        }, 1000);

        const uploaded = yield* uncountedWithPage1Cached;

        const read = yield* readPages({
          documentId: uploaded.documentId,
          revision: 1,
          pages: [1],
        }).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die("the count was waited for past the call's deadline"),
          }),
        );

        assert.equal(asked.count, 1, "the engine was asked for the count");
        assert.ok(!read.isError);
        assert.deepEqual(
          Arr.map(labelsOf(read.content), (item) => item.text),
          ['Page 1 · "Opaque" v1'],
        );
        assert.equal(imagesOf(read.content).length, 1);

        const { pageCount } = yield* Schema.decodeUnknownEffect(Counted, lenient)(read.data);

        assert.equal(pageCount, null);
      }),
    ));

  it("counts an uncounted PDF in what is left of the call, not in a budget of its own", () =>
    run(
      Effect.gen(function* () {
        const asked = { count: 0 };

        const refused = () =>
          new AppError({ status: 422, code: "pdf_too_complex", message: "too complex here" });

        // Page 2 is refused after 2 s (then at once, alone); the count never comes.
        const first = { slow: true };

        yield* withEngine((job) => {
          if (job.pages.length === 0) {
            asked.count += 1;

            return Effect.never;
          }

          if (first.slow) {
            first.slow = false;

            return Effect.andThen(Effect.sleep("2 seconds"), Effect.fail(refused()));
          }

          return Effect.fail(refused());
        }, 3000);

        const uploaded = yield* uncountedWithPage1Cached;
        const started = yield* Clock.currentTimeMillis;

        const read = yield* readPages({
          documentId: uploaded.documentId,
          revision: 1,
          pages: [1, 2],
        }).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die("the count was waited for past the call's deadline"),
          }),
        );

        const took = (yield* Clock.currentTimeMillis) - started;

        assert.equal(asked.count, 1, "the engine was asked for the count");
        // The call's 3 s, not 2 s of drawing and then 3 s more of counting.
        assert.ok(took < 4500, `the call took ${took} ms`);
        assert.ok(!read.isError);
        assert.deepEqual(
          Arr.map(labelsOf(read.content), (item) => item.text),
          ['Page 1 · "Opaque" v1', 'Page 2 · "Opaque" v1 · not drawn: too complex here'],
        );
        assert.equal(imagesOf(read.content).length, 1);

        const { pageCount } = yield* Schema.decodeUnknownEffect(Counted, lenient)(read.data);

        assert.equal(pageCount, null);
      }),
    ));

  it("counts the pages with PDFium when the upload could not, and reads over modern MCP", () =>
    run(
      Effect.gen(function* () {
        // `/Count 4 0 R` points at object 4: the upload leaves the count unknown.
        const uploaded = yield* uploadPdf(
          { title: "Indirect", projectKey: "locus" },
          syntheticPdf({ pages: 2, count: "4 0 R" }),
        );

        assert.equal(uploaded.pageCount, null);

        const post = modernPost(h.url, h.agentToken);
        const listed = yield* post({ method: "tools/list" });

        assert.ok(Str.includes('"name":"manual_read_pages"')(listed.text), listed.text);
        assert.ok(Str.includes('"maxItems":4')(listed.text));

        const read = yield* post({
          method: "tools/call",
          params: {
            name: "manual_read_pages",
            arguments: { documentId: uploaded.documentId, revision: 1, pages: [2] },
          },
        });

        assert.ok(Str.includes('Page 2 of 2 · \\"Indirect\\" v1')(read.text), read.text);
        assert.ok(Str.includes('"type":"image"')(read.text));

        const outOfRange = yield* refusal({
          documentId: uploaded.documentId,
          revision: 1,
          pages: [3],
        });

        assert.equal(outOfRange, "page_out_of_range");

        // The legacy path lists it too.
        const legacy = yield* Effect.promise(() => mcp(h, "tools/list", {}));
        const { result } = yield* Schema.decodeUnknownEffect(ToolList, lenient)(legacy.body);
        const names = Arr.map(result.tools, (listed) => listed.name);

        assert.ok(Arr.contains(names, "manual_read_pages"));
      }),
    ));
});
