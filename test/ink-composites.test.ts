import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Effect, Option, Result, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Str from "effect/String";

import { parseInk } from "../src/render/inkOverlay.ts";
import { decodePngRgba, inkRedPixels, isInkRed } from "./fixtures/pngDecode.ts";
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

        // Two images: the second page looks exactly like the first, so it is named, not sent.
        assert.equal(images.length, 2);

        const [first, third] = images;

        assert.ok(first !== undefined && third !== undefined);
        assert.match(
          first.label,
          new RegExp(
            `^Page 1 of ${file.pageCount} · "${LONG_PLAN.title}" v1 · review ${review.id} \\(annotation ann_`,
            "u",
          ),
        );
        assert.match(third.label, new RegExp(`^Page 3 of ${file.pageCount} · `, "u"));
        assert.ok(
          Arr.some(lines, (line) =>
            Str.startsWith(`Page 2 of ${file.pageCount} · "${LONG_PLAN.title}" v1`)(line)
              ? Str.includes("identical to page 1 (annotation ann_")(line)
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

        // The long ink is not shown inline, but it is drawn whole.
        const shown = yield* Schema.decodeUnknownEffect(Shown)(data);

        assert.deepEqual(shown.annotations[2]?.ink, { omitted: true, bytes: longStroke().length });
        assert.ok(longStroke().length > 20_000);

        // The legend says which red is ink, and does not claim the page has none of its own.
        const legend = Option.getOrThrow(
          Arr.findFirst(lines, (line) => Str.includes("in red (#E00000)")(line)),
        );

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

        // Two composites (pages 1 and 2 are one): a second read draws nothing again.
        assert.equal(composites(), 2);

        const again = yield* annotations({ reviewId: review.id, status: "all" });

        assert.equal(composites(), 2);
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
        assert.equal(composites(), 1);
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
        const labels = Arr.map(labelled(content), ({ label }) => label);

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
});

describe("stroke JSON", () => {
  it("reads every shape the tablet has sent, and refuses what it cannot draw", () => {
    assert.equal(Result.getOrThrow(parseInk('{"strokes":[[[1,1],[2,3]]]}')).length, 1);
    assert.deepEqual(parseInk("not json"), parseInk("{"));
    assert.equal(parseInk('{"strokes":[]}')._tag, "Failure");
    assert.equal(
      parseInk(`{"strokes":[${Str.repeat(20_001)("[[1,1]],")}[[1,1]]]}`)._tag,
      "Failure",
    );
  });
});
