import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Resvg } from "@resvg/resvg-js";
import { Clock, Effect, Option, Result, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Str from "effect/String";

import { sha256 } from "../src/core/ids.ts";
import {
  COMPOSITE_VERSION,
  DETAIL_VERSION,
  detailSvg,
  IDENTITY_PLACEMENT,
  inkDetailLayout,
  inkPaths,
  parseInk,
  type InkStroke,
} from "../src/render/inkOverlay.ts";
import { decodePngRgba, inkRedPixels, isInkRed, type RgbaImage } from "./fixtures/pngDecode.ts";
import {
  announcement,
  FileAnswer,
  LONG_PLAN,
  overHttp,
  parsed,
  ReviewAnswer,
  reviewRoutes,
  SubmitAnswer,
  type PageUpload,
  type ReviewFile,
} from "./fixtures/reviews.ts";
import { Canvas } from "./fixtures/synth.ts";
import { sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";

/**
 * The agent sees the user's marks on every page: Manual draws the stroke JSON over the page image in
 * red, whatever the image holds. Plugins before 0.1.0-alpha.3 drew their own copy of the ink white,
 * so their pages looked blank.
 */

const ONE = { concurrency: 1 } as const;

const WIDTH = 300;

const HEIGHT = 400;

/** A page as an old plugin sent it: white, its ink drawn white on white. */
const blankPage = () => new Canvas(WIDTH, HEIGHT).png();

/** A page with something printed on it, so that two pages differ. */
const printedPage = (y: number) => {
  const canvas = new Canvas(WIDTH, HEIGHT);

  canvas.line(10, y, 60, y, 1);

  return canvas.png();
};

/** One horizontal stroke, in the image's pixels, as buildReviewInkJson writes it. */
const strokeAt = (y: number) =>
  `{"coordSpace":"android_px","strokes":[{"width":6,"segments":[[[40,${y}],[260,${y}]]]}]}`;

/** A long diagonal stroke of many points: its JSON is longer than the 20000 characters shown inline. */
const longStroke = () =>
  `{"coordSpace":"android_px","strokes":[{"width":5,"segments":[[${Arr.join(
    Arr.makeBy(3000, (index) => `[${20 + (index * 260) / 3000},${20 + (index * 360) / 3000}]`),
    ",",
  )}]]}]}`;

/**
 * One stroke, its JSON carrying a field of astral characters: under 20000 characters as SQLite
 * counts them, over 20000 UTF-16 units as the agent's view counts them.
 */
const astralStroke = (y: number) =>
  `{"coordSpace":"android_px","pen":"${Str.repeat(10_500)("\u{1F58B}")}","strokes":[{"width":6,"segments":[[[40,${y}],[260,${y}]]]}]}`;

const Shown = Schema.Struct({ annotations: Schema.Array(Schema.Struct({ ink: Schema.Unknown })) });

const Published = Schema.Struct({ documentId: Schema.String });

const Text = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

const Image = Schema.Struct({
  type: Schema.Literal("image"),
  data: Schema.String,
  mimeType: Schema.String,
});

const Content = Schema.Array(Schema.Union([Text, Image]));

type Content = typeof Content.Type;

const texts = (content: Content) =>
  Arr.filterMap(content, (item) =>
    item.type === "text" ? Result.succeed(item.text) : Result.failVoid,
  );

const darkPixels = (img: RgbaImage) => {
  let count = 0;

  for (let i = 0; i < img.rgba.length; i += 4) {
    const r = img.rgba[i] ?? 255;
    const g = img.rgba[i + 1] ?? 255;
    const b = img.rgba[i + 2] ?? 255;

    if (r < 96 && g < 96 && b < 96) count += 1;
  }

  return count;
};

/** Each image of the answer, with the text line right before it. */
const labelled = (content: Content) =>
  Arr.filterMap(Arr.zip(content, Arr.drop(content, 1)), ([before, item]) =>
    item.type === "image" && before.type === "text"
      ? Result.succeed({
          label: before.text,
          image: decodePngRgba(Buffer.from(item.data, "base64")),
        })
      : Result.failVoid,
  );

const isDetailLabel = (label: string) => Str.startsWith("Handwriting detail of ")(label);

describe("ink drawn for the agent", () => {
  let h: Harness;

  beforeEach(() =>
    startHarness({}).then((started) => {
      h = started;
    }),
  );

  afterEach(() => h.close());

  const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient>) =>
    program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise);

  const tablet = () => reviewRoutes(overHttp(h.url, h.deviceToken));

  const annotations = (args: Readonly<Record<string, Schema.Json>>) =>
    Effect.promise(() => tool(h, "manual_annotations", args)).pipe(
      Effect.flatMap(({ data, result }) =>
        Effect.map(Schema.decodeUnknownEffect(Content)(result.content), (content) => ({
          data,
          content,
        })),
      ),
    );

  const launchPlan = Effect.gen(function* () {
    const { data } = yield* Effect.promise(() =>
      tool(h, "manual_publish", { ...LONG_PLAN, projectKey: "locus" }),
    );

    const { documentId } = yield* Schema.decodeUnknownEffect(Published)(data);
    const answer = yield* tablet().file(documentId, "latest");

    return (yield* parsed(answer, FileAnswer)).reviewFile;
  });

  const shortPlan = Effect.gen(function* () {
    const { data } = yield* Effect.promise(() =>
      tool(h, "manual_publish", {
        projectKey: "locus",
        title: "Short Ink Plan",
        sections: [
          { id: "p1", title: "Page 1", body: "First section." },
          { id: "p2", title: "Page 2", body: "Second section." },
        ],
      }),
    );

    const { documentId } = yield* Schema.decodeUnknownEffect(Published)(data);
    const answer = yield* tablet().file(documentId, "latest");

    return (yield* parsed(answer, FileAnswer)).reviewFile;
  });

  /** A review of `pages`, sent and submitted. */
  /** A submitted review of `pages`, numbered from 0 unless `at` names their page numbers. */
  const reviewed = (
    file: ReviewFile,
    clientId: string,
    pages: ReadonlyArray<PageUpload>,
    options: { readonly at?: ReadonlyArray<number>; readonly cleared?: ReadonlyArray<number> } = {},
  ) =>
    Effect.gen(function* () {
      const numbers = options.at ?? Arr.map(pages, (_, index) => index);

      const begun = yield* tablet().begin({
        ...announcement(file, clientId, numbers),
        cleared: Arr.map(options.cleared ?? [], (page) => ({ page })),
      });

      const { review } = yield* parsed(begun, ReviewAnswer);

      yield* Effect.forEach(
        pages,
        (page, index) => {
          const number = numbers[index] ?? index;

          return tablet().upload(review.id, number, {
            ...page,
            clientId: `${clientId}-p${number}`,
          });
        },
        ONE,
      );

      const submitted = yield* tablet().submit(review.id);

      return (yield* parsed(submitted, SubmitAnswer)).review;
    });

  const composites = () => h.app.db.sql.exec("SELECT * FROM ink_composites").toArray().length;

  it("draws white-ink pages red, long ink included, sends a repeated page once and caches every composite", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan;

        const review = yield* reviewed(file, "ink-review-1", [
          { clientId: "", image: blankPage(), ink: strokeAt(100) },
          { clientId: "", image: blankPage(), ink: strokeAt(100) },
          { clientId: "", image: blankPage(), ink: longStroke() },
        ]);

        const { content, data } = yield* annotations({ reviewId: review.id });
        const lines = texts(content);
        const images = labelled(content);

        // Four images: pages 1 and 3 each get context + handwriting detail; page 2 is identical to
        // page 1 so neither its context page nor its detail image is sent again.
        assert.equal(images.length, 4);

        const [first, firstDetail, third, thirdDetail] = images;

        assert.ok(
          first !== undefined &&
            firstDetail !== undefined &&
            third !== undefined &&
            thirdDetail !== undefined,
        );
        assert.match(
          first.label,
          new RegExp(
            `^Page 1 of ${file.pageCount} · "${LONG_PLAN.title}" v1 · review ${review.id} \\(annotation ann_`,
            "u",
          ),
        );
        assert.match(
          firstDetail.label,
          new RegExp(
            `^Handwriting detail of Page 1 of ${file.pageCount} · "${LONG_PLAN.title}" v1 · review ${review.id} \\(annotation ann_`,
            "u",
          ),
        );
        assert.match(third.label, new RegExp(`^Page 3 of ${file.pageCount} · `, "u"));
        assert.match(
          thirdDetail.label,
          new RegExp(`^Handwriting detail of Page 3 of ${file.pageCount} · `, "u"),
        );
        assert.ok(
          Arr.some(lines, (line) =>
            Str.startsWith(`Page 2 of ${file.pageCount} · "${LONG_PLAN.title}" v1`)(line)
              ? Str.includes("identical to page 1 (annotation ann_")(line)
              : false,
          ),
        );
        assert.ok(
          Arr.some(lines, (line) =>
            Str.startsWith(
              `Handwriting detail of Page 2 of ${file.pageCount} · "${LONG_PLAN.title}" v1`,
            )(line)
              ? Str.includes("identical to the handwriting detail of page 1 (annotation ann_")(line)
              : false,
          ),
        );

        // Every pixel along the stroke is red, and the page was blank before.
        assert.ok(
          Arr.every(
            Arr.makeBy(200, (dx) => 50 + dx),
            (x) => isInkRed(first.image, x, 100),
          ),
        );
        assert.ok(!isInkRed(first.image, 150, 200));
        assert.ok(isInkRed(third.image, 150, 200));
        assert.ok(inkRedPixels(third.image) > 1000);

        // Detail images are pure black-on-white (0 red pixels), cropped and upscaled.
        assert.equal(inkRedPixels(firstDetail.image), 0);
        assert.equal(inkRedPixels(thirdDetail.image), 0);
        assert.ok(darkPixels(firstDetail.image) > 500);
        assert.ok(darkPixels(thirdDetail.image) > 1000);
        assert.ok(
          firstDetail.image.width > 220,
          "detail crop upscales the stroke for crisp readability",
        );

        // The long ink is not shown inline, but it is drawn whole.
        const shown = yield* Schema.decodeUnknownEffect(Shown)(data);

        assert.deepEqual(shown.annotations[2]?.ink, { omitted: true, bytes: longStroke().length });
        assert.ok(longStroke().length > 20_000);

        // The legend says which red is ink, and does not claim the page has none of its own.
        const legend = Option.getOrThrow(
          Arr.findFirst(lines, (line) => Str.includes("in red (#E00000)")(line)),
        );

        assert.ok(Str.includes("handwriting detail")(legend));
        assert.ok(Str.includes("The page itself may also contain red")(legend));
        assert.ok(Str.includes("ask the user one short question")(legend));
        assert.ok(!Str.includes("never part of the page")(legend));
        assert.ok(
          Arr.some(lines, (line) =>
            Str.startsWith(
              `Review ${review.id} of "${LONG_PLAN.title}" v1, ${file.pageCount} pages: marked pages 1, 2, 3.`,
            )(line),
          ),
        );

        // Four cached entries (2 context composites + 2 detail images; pages 1 and 2 share both):
        // a second read draws nothing again.
        assert.equal(composites(), 4);

        const again = yield* annotations({ reviewId: review.id, status: "all" });

        assert.equal(composites(), 4);
        assert.deepEqual(
          Arr.map(labelled(again.content), ({ image }) => inkRedPixels(image)),
          Arr.map(images, ({ image }) => inkRedPixels(image)),
        );
      }),
    ));

  it("draws ink over 20000 UTF-16 units of astral characters whole, though it is not shown inline", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan;
        const ink = astralStroke(150);

        const review = yield* reviewed(file, "ink-astral", [
          { clientId: "", image: blankPage(), ink },
        ]);

        const { content, data } = yield* annotations({ reviewId: review.id });
        const [only] = labelled(content);

        // SQLite counts its characters under the inline limit; the agent's view counts its units.
        const [stored] = h.app.db.sql
          .exec<{ readonly n: number }>(
            "SELECT length(ink_json) AS n FROM prompts WHERE review_id = ?",
            review.id,
          )
          .toArray();

        assert.ok(stored !== undefined && stored.n < 20_000);
        assert.ok(ink.length > 20_000);

        const shown = yield* Schema.decodeUnknownEffect(Shown)(data);

        assert.deepEqual(shown.annotations[0]?.ink, { omitted: true, bytes: ink.length });
        assert.ok(only !== undefined);
        assert.ok(
          Arr.every(
            Arr.makeBy(200, (dx) => 50 + dx),
            (x) => isInkRed(only.image, x, 150),
          ),
        );
        assert.equal(composites(), 2);
      }),
    ));

  it("names pages changed and unchanged since the tablet's earlier review of the same revision", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan;

        const earlier = yield* reviewed(file, "ink-earlier-1", [
          { clientId: "", image: printedPage(10), ink: strokeAt(100) },
          { clientId: "", image: printedPage(20), ink: strokeAt(150) },
        ]);

        yield* annotations({ reviewId: earlier.id });

        const later = yield* reviewed(file, "ink-later-1", [
          { clientId: "", image: printedPage(10), ink: strokeAt(100) },
          { clientId: "", image: printedPage(20), ink: strokeAt(300) },
          { clientId: "", image: printedPage(30), ink: strokeAt(200) },
        ]);

        const { content } = yield* annotations({ reviewId: later.id });

        const labels = Arr.filter(
          Arr.map(labelled(content), ({ label }) => label),
          (label) => !isDetailLabel(label),
        );

        assert.match(labels[0] ?? "", new RegExp(`· unchanged since ${earlier.id} `, "u"));
        assert.match(labels[1] ?? "", new RegExp(`· changed since ${earlier.id} `, "u"));
        assert.match(labels[2] ?? "", new RegExp(`· new since ${earlier.id} `, "u"));
        assert.ok(
          Arr.some(texts(content), (line) =>
            Str.includes(
              `Compared with each page's latest state in the reviews this tablet sent before of the same revision (the latest is ${earlier.id}): changed pages 2; unchanged pages 1; newly marked pages 3.`,
            )(line),
          ),
        );
      }),
    ));

  it("compares each page with its own latest state: incremental reviews and erasures", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan;
        const first = { clientId: "", image: printedPage(10), ink: strokeAt(100) };
        const second = { clientId: "", image: printedPage(20), ink: strokeAt(150) };
        const firstChanged = { clientId: "", image: printedPage(10), ink: strokeAt(250) };

        // Page 1, then page 2 alone, then page 1 changed: changed since the review that marked it.
        const one = yield* reviewed(file, "incremental-1", [first], { at: [0] });
        const two = yield* reviewed(file, "incremental-2", [second], { at: [1] });
        const three = yield* reviewed(file, "incremental-3", [firstChanged], { at: [0] });

        yield* annotations({ reviewId: one.id });
        yield* annotations({ reviewId: two.id });

        const changed = Arr.map(
          labelled((yield* annotations({ reviewId: three.id })).content),
          (l) => l.label,
        );

        assert.match(changed[0] ?? "", new RegExp(`· changed since ${one.id} `, "u"));

        // Erased in a later review, then marked again: new since the review that erased it.
        const erased = yield* reviewed(file, "incremental-4", [], { cleared: [0] });
        const again = yield* reviewed(file, "incremental-5", [firstChanged], { at: [0] });

        const marked = Arr.map(
          labelled((yield* annotations({ reviewId: again.id })).content),
          (l) => l.label,
        );

        assert.match(marked[0] ?? "", new RegExp(`· new since ${erased.id} `, "u"));
        assert.notEqual(erased.id, three.id);
      }),
    ));

  it("sends the image as it is, with a line saying why, when the ink cannot be drawn", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan;

        const review = yield* reviewed(file, "ink-broken-1", [
          { clientId: "", image: printedPage(10), ink: '{"truncated":true}' },
        ]);

        const { content } = yield* annotations({ reviewId: review.id });
        const [only] = labelled(content);

        assert.ok(only !== undefined);
        assert.match(only.label, /the ink could not be drawn \(the tablet sent no strokes/u);
        assert.equal(inkRedPixels(only.image), 0);
        assert.equal(composites(), 0);
      }),
    ));

  it("answers with every note when stored ink is not JSON: that page as sent, with a line why", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan;

        const review = yield* reviewed(file, "ink-damaged-1", [
          { clientId: "", image: printedPage(10), ink: strokeAt(100) },
          { clientId: "", image: printedPage(30), ink: strokeAt(200) },
        ]);

        // Damaged after it was stored: written by a faulty tablet, or restored from a bad copy.
        h.app.db.sql.exec(
          "UPDATE prompts SET ink_json = ? WHERE review_id = ? AND review_page = 0",
          '{"strokes":[',
          review.id,
        );

        const { content, data } = yield* annotations({ reviewId: review.id });
        const shown = yield* Schema.decodeUnknownEffect(Shown)(data);
        const [damaged, intact] = labelled(content);

        const stroke = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
          strokeAt(200),
        );

        assert.deepEqual(
          Arr.map(shown.annotations, (note) => note.ink),
          [{ unreadable: true, bytes: 12 }, stroke],
        );
        assert.ok(damaged !== undefined && intact !== undefined);
        assert.match(damaged.label, /the ink could not be drawn/u);
        assert.equal(inkRedPixels(damaged.image), 0);
        assert.ok(inkRedPixels(intact.image) > 0, "the other page still has its ink drawn");
      }),
    ));

  it("sends a page note's image as the tablet captured it: only review pages get the ink drawn", () =>
    run(
      Effect.gen(function* () {
        const sent = yield* Effect.promise(() =>
          sendPrompt(
            h,
            {
              clientId: "ink-page-note-1",
              kind: "page",
              target: { pageKey: "pk_ink_page", projectKey: "locus" },
              page: { fileKind: "DOC", page: 0, width: WIDTH * 2, height: HEIGHT * 2 },
            },
            blankPage(),
            {
              ink: {
                coordSpace: "android_px",
                strokes: [
                  {
                    width: 6,
                    segments: [
                      [
                        [40, 200],
                        [260, 200],
                      ],
                    ],
                  },
                ],
              },
            },
          ),
        );

        assert.equal(sent.status, 202);

        const { content } = yield* annotations({});
        const [only] = labelled(content);

        assert.ok(only !== undefined);
        // The plugin draws the native strokes into the capture itself (plugin/test/e2e).
        assert.equal(inkRedPixels(only.image), 0);
      }),
    ));

  it("deduplicates identical handwriting details across distinct page backgrounds", () =>
    run(
      Effect.gen(function* () {
        const file = yield* shortPlan;
        const sharedInk = strokeAt(120);

        const review = yield* reviewed(file, "ink-dedup-detail", [
          { clientId: "", image: printedPage(10), ink: sharedInk },
          { clientId: "", image: printedPage(40), ink: sharedInk },
        ]);

        const { content } = yield* annotations({ reviewId: review.id });
        const images = labelled(content);
        const lines = texts(content);

        // Both distinct context pages are sent, while the identical detail is sent once.
        assert.equal(images.length, 3);
        assert.equal(Arr.filter(images, ({ label }) => !isDetailLabel(label)).length, 2);
        assert.equal(Arr.filter(images, ({ label }) => isDetailLabel(label)).length, 1);
        assert.ok(
          Arr.some(lines, (line) =>
            Str.startsWith(`Handwriting detail of Page 2 of ${file.pageCount}`)(line)
              ? Str.includes("identical to the handwriting detail of page 1")(line)
              : false,
          ),
        );
        // 2 context composites + 1 shared detail image.
        assert.equal(composites(), 3);
      }),
    ));

  it("ignores stale ink-composite-1 cache entries and serves fresh thin composites plus details", () =>
    run(
      Effect.gen(function* () {
        const file = yield* shortPlan;
        const ink = strokeAt(100);

        const review = yield* reviewed(file, "ink-cache-version", [
          { clientId: "", image: blankPage(), ink },
        ]);

        const [prompt] = h.app.db.sql
          .exec<{ readonly image_blob_id: string }>(
            "SELECT image_blob_id FROM prompts WHERE review_id = ?",
            review.id,
          )
          .toArray();

        assert.ok(prompt !== undefined);
        const blob = h.app.store.blobInfo(prompt.image_blob_id);
        assert.ok(blob !== undefined);

        // Plant a stale ink-composite-1 entry pointing to a blank white image.
        const staleKey = sha256(`ink-composite-1\n${blob.sha256}\n${sha256(ink)}\n0,0,1,1`);
        const staleBlobId = "blb_stale_v1";
        const now = yield* Clock.currentTimeMillis;

        h.app.db.sql.exec(
          "INSERT INTO blobs (id, mime, sha256, width, height, bytes, created_at) VALUES (?, 'image/png', ?, ?, ?, ?, ?)",
          staleBlobId,
          sha256("stale-v1"),
          WIDTH,
          HEIGHT,
          blankPage(),
          now,
        );
        h.app.db.sql.exec(
          "INSERT INTO ink_composites (key, blob_id, created_at) VALUES (?, ?, ?)",
          staleKey,
          staleBlobId,
          now,
        );

        assert.notEqual(COMPOSITE_VERSION, "ink-composite-1");

        const { content } = yield* annotations({ reviewId: review.id });
        const images = labelled(content);

        assert.equal(images.length, 2);
        const [context, detail] = images;
        assert.ok(context !== undefined && detail !== undefined);
        // Must have drawn fresh red ink (not returned the stale blank v1 cache entry).
        assert.ok(isInkRed(context.image, 150, 100));
        assert.equal(inkRedPixels(detail.image), 0);
        assert.ok(darkPixels(detail.image) > 200);
        // Stale v1 row + new v2 composite + new detail row.
        assert.equal(composites(), 3);
      }),
    ));

  it("rescues an old saved review (fat-baked PNG + fat stroke JSON) with a legible black-on-white detail and thin red overlay", () =>
    run(
      Effect.gen(function* () {
        const file = yield* shortPlan;

        // Simulate an old plugin that baked 14px-wide fat black ink onto the PNG and stored
        // width: 14 in ink_json for two closely spaced strokes (y = 100 and y = 116).
        const fatCanvas = new Canvas(WIDTH, HEIGHT);
        fatCanvas.line(50, 100, 230, 100, 7);
        fatCanvas.line(50, 116, 230, 116, 7);

        const fatInk =
          '{"coordSpace":"android_px","strokes":[{"width":14,"segments":[[[50,100],[230,100]]]},{"width":14,"segments":[[[50,116],[230,116]]]}]}';

        const review = yield* reviewed(file, "ink-old-fat-review", [
          { clientId: "", image: fatCanvas.png(), ink: fatInk },
        ]);

        const { content } = yield* annotations({ reviewId: review.id });
        const images = labelled(content);

        assert.equal(images.length, 2);
        const [context, detail] = images;
        assert.ok(context !== undefined && detail !== undefined);

        // Context red overlay is capped thin (~3px), NOT a 14px solid red band fusing y=100..116.
        assert.ok(isInkRed(context.image, 140, 100));
        assert.ok(isInkRed(context.image, 140, 116));
        assert.ok(
          !isInkRed(context.image, 140, 108),
          "gap between closely spaced strokes stays free of red blob fusion",
        );

        // Detail image is cropped, upscaled, pure black-on-white, with a clean white gap between
        // the two lines despite the stored width: 14 and the fat-baked PNG!
        assert.equal(inkRedPixels(detail.image), 0);
        assert.ok(detail.image.width > 500, "detail upscales the tight bounding box");

        const midX = Math.floor(detail.image.width / 2);
        const midY = Math.floor(detail.image.height / 2);
        const midAt = (midY * detail.image.width + midX) * 4;

        assert.ok(
          (detail.image.rgba[midAt] ?? 0) > 240,
          "midpoint between the two strokes is clean white on the detail image",
        );
        assert.ok(darkPixels(detail.image) > 500);
      }),
    ));

  it("still renders the handwriting detail when the base image exceeds compositable pixel limits", () =>
    run(
      Effect.gen(function* () {
        const file = yield* shortPlan;

        const review = yield* reviewed(file, "ink-oversized-base", [
          { clientId: "", image: printedPage(10), ink: strokeAt(100) },
        ]);

        // Pretend the stored PNG exceeds INK_LIMITS.maxPixels (8,000,000).
        h.app.db.sql.exec(
          "UPDATE blobs SET width = 4000, height = 3000 WHERE id IN (SELECT image_blob_id FROM prompts WHERE review_id = ?)",
          review.id,
        );

        const { content } = yield* annotations({ reviewId: review.id });
        const images = labelled(content);

        assert.equal(images.length, 2);
        const [context, detail] = images;
        assert.ok(context !== undefined && detail !== undefined);
        assert.match(context.label, /the ink could not be drawn \(the image is too large/u);
        assert.equal(inkRedPixels(context.image), 0);
        assert.equal(inkRedPixels(detail.image), 0);
        assert.ok(darkPixels(detail.image) > 200);
      }),
    ));

  it("omits unreadable off-page-only detail images from MCP responses", () =>
    run(
      Effect.gen(function* () {
        const file = yield* shortPlan;

        const review = yield* reviewed(file, "ink-off-page-only", [
          {
            clientId: "",
            image: printedPage(10),
            ink: '{"strokes":[{"width":2,"segments":[[[200000,600],[200020,600]]]}]}',
          },
        ]);

        const { content } = yield* annotations({ reviewId: review.id });
        const images = labelled(content);

        assert.equal(images.length, 1, "only context page is sent when detail has no in-page ink");
        assert.ok(
          !Str.includes("Handwriting detail")(images[0]?.label ?? ""),
          "no handwriting detail label emitted",
        );
      }),
    ));
});

const noteStrokes = (
  x0: number,
  y0: number,
  width = 180,
  height = 30,
): ReadonlyArray<InkStroke> => [
  {
    width: 2.9,
    segments: [
      [
        [x0, y0],
        [x0 + width * 0.4, y0 + height],
        [x0 + width * 0.7, y0],
        [x0 + width, y0 + height],
      ],
    ],
  },
];

const firstInkBandHeight = (width: number, height: number, pixels: Uint8Array): number => {
  const rowStride = width * 4;

  const rowHasInk = Arr.makeBy(height, (y) => {
    const row = pixels.subarray(y * rowStride, (y + 1) * rowStride);

    return row.some((channel, offset) => offset % 4 === 0 && channel < 128);
  });

  const start = rowHasInk.indexOf(true);

  if (start < 0) return 0;

  const rest = rowHasInk.slice(start);
  const gap = rest.indexOf(false);

  return gap < 0 ? rest.length : gap;
};

describe("stroke JSON and detail layout", () => {
  it("reads every shape the tablet has sent, and refuses what it cannot draw", () => {
    assert.equal(Result.getOrThrow(parseInk('{"strokes":[[[1,1],[2,3]]]}')).length, 1);
    assert.deepEqual(parseInk("not json"), parseInk("{"));
    assert.equal(parseInk('{"strokes":[]}')._tag, "Failure");
    assert.equal(
      parseInk(`{"strokes":[${Str.repeat(20_001)("[[1,1]],")}[[1,1]]]}`)._tag,
      "Failure",
    );
  });

  it("caps red overlay stroke width regardless of fat stored widths", () => {
    const fat = Result.getOrThrow(
      parseInk('{"strokes":[{"width":36,"segments":[[[100,100],[400,100]]]}]}'),
    );

    const svg = inkPaths(fat, IDENTITY_PLACEMENT, { width: 1184, height: 1578 });
    const match = /stroke-width="([\d.]+)"/u.exec(svg);

    assert.ok(match !== null);
    assert.ok(Number(match[1]) <= 3.1, `expected capped overlay width, got ${match[1]}`);
  });

  it("normalizes detail stroke width independently of stored width and collapses separated vertical bands", () => {
    const thin = Result.getOrThrow(
      parseInk('{"strokes":[{"width":2,"segments":[[[700,100],[1000,140]]]}]}'),
    );

    const fat = Result.getOrThrow(
      parseInk('{"strokes":[{"width":24,"segments":[[[700,100],[1000,140]]]}]}'),
    );

    const thinDetail = Option.getOrThrow(
      inkDetailLayout(thin, IDENTITY_PLACEMENT, Option.some({ width: 1184, height: 1578 })),
    );

    const fatDetail = Option.getOrThrow(
      inkDetailLayout(fat, IDENTITY_PLACEMENT, Option.some({ width: 1184, height: 1578 })),
    );

    assert.deepEqual(
      fatDetail,
      thinDetail,
      "detail output is completely independent of stored width",
    );
    assert.ok(fatDetail.size.width > 600, "tight small note is upscaled");
    assert.ok(fatDetail.size.width * fatDetail.size.height <= 4_000_000);
    assert.equal(DETAIL_VERSION, "ink-detail-2");

    // Two notes separated by a large empty vertical gap collapse into stacked bands with a divider.
    const separated = Result.getOrThrow(
      parseInk(
        '{"strokes":[{"width":14,"segments":[[[700,100],[1000,160]]]},{"width":14,"segments":[[[120,1320],[520,1400]]]}]}',
      ),
    );

    const stacked = Option.getOrThrow(
      inkDetailLayout(separated, IDENTITY_PLACEMENT, Option.some({ width: 1184, height: 1578 })),
    );

    assert.ok(Str.includes("<line ")(stacked.content), "separated bands get a divider rule");
    assert.ok(
      stacked.size.height < stacked.size.width,
      "empty middle gap was collapsed instead of producing a tall sparse sheet",
    );

    // Unclippable adversarial span without page bounds is skipped rather than emitting a sliver.
    const extreme = Result.getOrThrow(
      parseInk('{"strokes":[{"width":14,"segments":[[[0,0],[1000000,1000000]]]}]}'),
    );

    const extremeLayout = inkDetailLayout(extreme, IDENTITY_PLACEMENT);

    assert.ok(Option.isNone(extremeLayout));
  });

  it("keeps 5, 6, and 10 separated margin notes clearly magnified within pixel and size bounds", () => {
    const page = Option.some({ width: 1404, height: 1872 });

    Arr.forEach([5, 6, 10], (count) => {
      const strokes = Arr.flatMap(
        Arr.makeBy(count, (i) => i),
        (i) => noteStrokes(60 + (i % 2) * 700, 60 + i * Math.floor(1750 / count)),
      );

      const layout = Option.getOrThrow(inkDetailLayout(strokes, IDENTITY_PLACEMENT, page));

      assert.ok(layout.size.width <= 1568, `width ${layout.size.width} exceeds 1568 for ${count}`);
      assert.ok(
        layout.size.height <= 2400,
        `height ${layout.size.height} exceeds 2400 for ${count}`,
      );
      assert.ok(layout.size.width * layout.size.height <= 4_000_000);

      const rendered = new Resvg(detailSvg(layout.size, layout.content), {
        background: "#fff",
      }).render();

      const firstHeight = firstInkBandHeight(rendered.width, rendered.height, rendered.pixels);

      assert.ok(
        firstHeight >= 60,
        `expected first note magnified >= 2x (~60px+) for ${count} notes, got ${firstHeight}px`,
      );
    });
  });

  it("magnifies a short word even when a full-width underline sits directly beneath it", () => {
    const page = Option.some({ width: 1404, height: 1872 });

    const strokes: ReadonlyArray<InkStroke> = [
      ...noteStrokes(600, 900, 95, 30),
      {
        width: 2.9,
        segments: [
          [
            [40, 960],
            [1360, 960],
          ],
        ],
      },
    ];

    const layout = Option.getOrThrow(inkDetailLayout(strokes, IDENTITY_PLACEMENT, page));

    const rendered = new Resvg(detailSvg(layout.size, layout.content), {
      background: "#fff",
    }).render();

    const wordHeight = firstInkBandHeight(rendered.width, rendered.height, rendered.pixels);

    assert.ok(
      wordHeight >= 80,
      `expected word beside underline magnified well above 1x (~80px+), got ${wordHeight}px`,
    );
  });

  it("clips off-page stray points and skips unreadable slivers", () => {
    const page = Option.some({ width: 1404, height: 1872 });
    const words = noteStrokes(400, 600, 360, 30);
    const baseline = Option.getOrThrow(inkDetailLayout(words, IDENTITY_PLACEMENT, page));

    const offPageStrays: ReadonlyArray<InkStroke> = [
      { width: 2, segments: [[[200_000, 600]]] },
      { width: 2, segments: [[[400, 200_000]]] },
      { width: 2, segments: [[[1e308, 1e308]]] },
    ];

    Arr.forEach(offPageStrays, (stray) => {
      const cleaned = Option.getOrThrow(
        inkDetailLayout([...words, stray], IDENTITY_PLACEMENT, page),
      );

      assert.deepEqual(
        cleaned.size,
        baseline.size,
        "off-page stray point must not collapse detail dimensions",
      );
    });

    assert.ok(
      Option.isNone(
        inkDetailLayout([{ width: 2, segments: [[[200_000, 600]]] }], IDENTITY_PLACEMENT, page),
      ),
      "off-page-only ink produces no detail",
    );

    assert.ok(
      Option.isNone(
        inkDetailLayout(
          [
            {
              width: 2,
              segments: [
                [
                  [0, 0],
                  [200_000, 0],
                ],
              ],
            },
          ],
          IDENTITY_PLACEMENT,
        ),
      ),
      "unclippable unreadable sliver without page bounds returns none",
    );
  });

  it("lays out 20,000 strokes in near-linear time and matches banded SVG rendering", () => {
    const page = Option.some({ width: 1404, height: 1872 });

    const manyStrokes: ReadonlyArray<InkStroke> = Arr.makeBy(20_000, (i) => ({
      width: 2.5,
      segments: [
        [
          [(i * 7) % 1400, i % 1800],
          [((i * 7) % 1400) + 3, (i % 1800) + 3],
        ],
      ],
    }));

    const started = performance.now();
    const layout = Option.getOrThrow(inkDetailLayout(manyStrokes, IDENTITY_PLACEMENT, page));
    const elapsedMs = performance.now() - started;

    assert.ok(layout.size.width <= 1568 && layout.size.height <= 1568);
    assert.ok(
      elapsedMs < 2000,
      `expected 20k-stroke layout well under quadratic multi-second blowup, took ${elapsedMs.toFixed(0)}ms`,
    );

    // Banded detail rendering (BAND_ROWS = 936) matches whole-image rendering pixel-for-pixel.
    const bandedStrokes = Arr.flatMap(
      Arr.makeBy(6, (i) => i),
      (i) => noteStrokes(60, 60 + i * 300, 420, 30),
    );

    const multi = Option.getOrThrow(inkDetailLayout(bandedStrokes, IDENTITY_PLACEMENT, page));

    const whole = new Resvg(detailSvg(multi.size, multi.content), { background: "#fff" }).render()
      .pixels;

    const bandRows = 936;
    const bandCount = Math.ceil(multi.size.height / bandRows);

    const banded = Buffer.concat(
      Arr.makeBy(bandCount, (bandIndex) => {
        const top = bandIndex * bandRows;
        const rows = Math.min(bandRows, multi.size.height - top);

        return Buffer.from(
          new Resvg(detailSvg(multi.size, multi.content, { top, rows }), {
            background: "#fff",
          }).render().pixels,
        );
      }),
    );

    assert.equal(banded.length, whole.length);

    // Allow tiny-skia subpixel anti-aliasing jitter on diagonal strokes that cross a band seam,
    // while catching any shifted, clipped, or missing band content.
    const mismatched = whole.some((channel, i) => Math.abs(channel - (banded[i] ?? 0)) > 24);

    assert.equal(mismatched, false, "banded detail SVG render must match whole-image render");
  });
});
