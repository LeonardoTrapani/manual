/**
 * Shows what an agent reads of a review an old plugin sent: synthetic Nomad-sized pages whose ink
 * the device drew white on white, with correct stroke JSON. A throwaway in-process server (synthetic
 * data, no account) takes the review over HTTP, and the real MCP endpoint answers manual_annotations.
 * Writes every image it returns, and per page the count of red ink pixels before and after, to
 * <outDir>.
 *
 *   node scripts/ink-composite-proof.ts <outDir>
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, FileSystem, Layer, Path, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient } from "effect/http";

import { jsonText } from "../src/core/json.ts";
import { decodePngRgba, inkRedPixels } from "../test/fixtures/pngDecode.ts";
import {
  announcement,
  FileAnswer,
  LONG_PLAN,
  overHttp,
  parsed,
  ReviewAnswer,
  reviewRoutes,
} from "../test/fixtures/reviews.ts";
import { Canvas } from "../test/fixtures/synth.ts";
import { startHarness, tool } from "../test/helpers.ts";

const WIDTH = 1404;

const HEIGHT = 1872;

/** A printed page: a heading box and a few text lines, in black; the ink is not in it. */
const printedPage = (seed: number) => {
  const canvas = new Canvas(WIDTH, HEIGHT);

  canvas.rect(100, 120, 1204, 90, 2);

  Arr.forEach(Arr.range(0, 11), (line) => {
    canvas.line(100, 320 + line * 90, 900 + seed * 20, 320 + line * 90, 1);
  });

  return canvas.png();
};

type Segment = ReadonlyArray<readonly [number, number]>;

const circle = (cx: number, cy: number, r: number): Segment =>
  Arr.map(Arr.range(0, 72), (index): readonly [number, number] => {
    const angle = (index / 72) * 2 * Math.PI;

    return [Math.round(cx + r * Math.cos(angle)), Math.round(cy + r * 1.4 * Math.sin(angle))];
  });

const arrow: Segment = [
  [560, 420],
  [900, 300],
  [870, 340],
  [900, 300],
  [850, 300],
];

/** A scribble of many points: its JSON is longer than the 20000 characters shown inline. */
const scribble: Segment = Arr.map(Arr.range(0, 3999), (index): readonly [number, number] => [
  200 + Math.round(400 * Math.sin(index / 40) + index / 10),
  900 + Math.round(300 * Math.cos(index / 55)),
]);

/** Stroke JSON as buildReviewInkJson writes it, in the image's pixels. */
const inkJson = (segments: ReadonlyArray<Segment>) =>
  jsonText({
    coordSpace: "android_px",
    strokes: Arr.map(segments, (segment) => ({ width: 4.2, segments: [segment] })),
  });

const Item = Schema.Struct({
  type: Schema.String,
  text: Schema.optional(Schema.String),
  data: Schema.optional(Schema.String),
});

const Content = Schema.Struct({ content: Schema.Array(Item) });

const Published = Schema.Struct({ documentId: Schema.String });

class HarnessFailed extends Schema.TaggedError<HarnessFailed, { readonly brand: unique symbol }>()(
  "HarnessFailed",
  { cause: Schema.Defect() },
) {}

/** A promise of the test harness, its rejection a failure of the proof. */
const promised = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => HarnessFailed.make({ cause }) });

const proof = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    yield* fs.makeDirectory(dir, { recursive: true });

    const circled = yield* inkJson([circle(330, 420, 160), arrow]);

    const pages = [
      { name: "p1-circled-label", image: printedPage(1), ink: circled },
      { name: "p2-repeat-of-p1", image: printedPage(1), ink: circled },
      { name: "p3-long-ink", image: printedPage(3), ink: yield* inkJson([scribble]) },
    ];

    const h = yield* Effect.acquireRelease(
      promised(() => startHarness()),
      (started) => Effect.ignore(promised(() => started.close())),
    );

    const tablet = reviewRoutes(overHttp(h.url, h.deviceToken));

    const published = yield* promised(() =>
      tool(h, "manual_publish", { ...LONG_PLAN, projectKey: "locus" }),
    );

    const { documentId } = yield* Schema.decodeUnknownEffect(Published)(published.data);
    const fileAnswer = yield* tablet.file(documentId, "latest");
    const { reviewFile } = yield* parsed(fileAnswer, FileAnswer);
    const numbers = Arr.map(pages, (_, page) => page);

    const begun = yield* tablet.begin(announcement(reviewFile, "proof-review-1", numbers));
    const { review } = yield* parsed(begun, ReviewAnswer);

    yield* Effect.forEach(
      pages,
      (sent, page) =>
        Effect.andThen(
          fs.writeFile(path.join(dir, `sent-${sent.name}.png`), sent.image),
          tablet.upload(review.id, page, {
            clientId: `proof-review-1-p${page}`,
            image: sent.image,
            ink: sent.ink,
          }),
        ),
      { concurrency: 1 },
    );

    yield* tablet.submit(review.id);

    const answer = yield* promised(() => tool(h, "manual_annotations", { reviewId: review.id }));

    const { content } = yield* Schema.decodeUnknownEffect(Content)(answer.result);

    const images = Arr.filterMap(content, (item, index) => {
      const before = content[index - 1];

      return item.type === "image" && item.data !== undefined
        ? Result.succeed({ label: before?.text ?? "", bytes: Buffer.from(item.data, "base64") })
        : Result.failVoid;
    });

    const returned = yield* Effect.forEach(
      images,
      ({ bytes, label }, index) =>
        Effect.as(fs.writeFile(path.join(dir, `returned-${index + 1}.png`), bytes), {
          file: `returned-${index + 1}.png`,
          label,
          redInkPixels: inkRedPixels(decodePngRgba(bytes)),
        }),
      { concurrency: 1 },
    );

    const report = {
      scenario:
        "Old plugin review: Nomad-sized pages whose device-drawn ink is white on white, with correct stroke JSON. Page 2 repeats page 1; page 3's ink JSON is over 20000 characters.",
      reviewId: review.id,
      sent: Arr.map(pages, (sent) => ({
        file: `sent-${sent.name}.png`,
        inkChars: sent.ink.length,
        redInkPixels: inkRedPixels(decodePngRgba(sent.image)),
      })),
      returned,
      textLines: Arr.filterMap(content, (item) =>
        item.type === "text" ? Result.succeed(item.text ?? "") : Result.failVoid,
      ),
      cachedComposites: h.app.db.sql.exec("SELECT * FROM ink_composites").toArray().length,
    };

    const text = yield* jsonText(report);

    yield* fs.writeFileString(path.join(dir, "report.json"), `${text}\n`);
    yield* Console.log(text);
  });

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const [, , out = ""] = process.argv;

  if (out === "")
    return yield* Console.error("Usage: node scripts/ink-composite-proof.ts <outDir>");

  return yield* proof(path.resolve(out));
});

const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

NodeRuntime.runMain(program.pipe(Effect.scoped, Effect.provide(platform)));
