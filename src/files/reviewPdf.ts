// The review PDF: a whole plan as one normal PDF for Supernote's own viewer. Unlike the exported PDF
// (export.ts), whose pages are as tall as their section, every page here has the shape of the tablet,
// and belongs to exactly one section. Its page map says which rows of that section's image it shows.

import {
  Context,
  Deferred,
  Effect,
  Fiber,
  FiberSet,
  Layer,
  Option,
  Semaphore,
  Stream,
} from "effect";
import * as Arr from "effect/Array";

import { Blobs } from "../core/blobs.ts";
import { typefaceOf } from "../core/document.ts";
import { type AppError, attempt, toAppError } from "../core/errors.ts";
import { createSha256 } from "../core/ids.ts";
import type { BuiltReviewFile } from "../core/reviews.ts";
import { Repository, type Store } from "../core/store.ts";
import type { ReviewPage } from "../protocol/device.ts";
import { Rasterizer } from "../render/rasterizer.ts";
import type { TextRun } from "../render/render.ts";
import { sectionPngWithText } from "../render/sectionImages.ts";
import { inkOfRow, pageSlices, REVIEW_PAGE_HEIGHT, REVIEW_PAGE_WIDTH } from "./pageCuts.ts";
import { streamPdf, type PdfPageSpec } from "./pdf.ts";
import { parsePngChunks } from "./pngCodec.ts";
import { scanRows, slicePages, type PageSlice } from "./pngRows.ts";

/** Share of a run's size from its baseline up to the middle of its glyphs. */
const MIDDLE_OF_GLYPHS = 0.3;

/** Default global cap on concurrent cold review-PDF measurements (local Node server). */
const DEFAULT_MAX_CONCURRENT_MEASUREMENTS = 2;

/** The runs whose glyphs are on the slice, moved to its page. Rows on two pages take theirs along. */
const textOnPage = (runs: ReadonlyArray<TextRun>, slice: PageSlice): ReadonlyArray<TextRun> => {
  const shift = slice.pageTop - slice.sourceTop;

  const shown = Arr.filter(runs, (run) => {
    const middle = run.y - run.size * MIDDLE_OF_GLYPHS;

    return middle >= slice.sourceTop && middle < slice.sourceTop + slice.sourceHeight;
  });

  return Arr.map(shown, (run) => ({ ...run, y: run.y + shift }));
};

/** Reads one chunk from `reader`, cancelling `reader` immediately if `signal` aborts. */
const readChunk = (
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
  signal: AbortSignal,
): Promise<Option.Option<Uint8Array<ArrayBuffer>>> => {
  if (signal.aborted) {
    return reader.cancel("aborted").then(() => Option.none());
  }

  const onAbort = () => {
    void reader.cancel("aborted");
  };

  signal.addEventListener("abort", onAbort, { once: true });

  return reader
    .read()
    .then((next) => (next.done ? Option.none() : Option.some(next.value)))
    .finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
};

/** Reads the whole PDF one chunk at a time, cancelling the upstream stream on interruption. */
const digestOf = (pdf: ReadableStream<Uint8Array<ArrayBuffer>>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => pdf.getReader()),
    (reader) =>
      Effect.gen(function* () {
        const hash = createSha256();
        let byteLength = 0;

        for (;;) {
          const next = yield* Effect.tryPromise({
            try: (signal) => readChunk(reader, signal),
            catch: toAppError,
          });

          if (Option.isNone(next)) break;

          hash.update(next.value);
          byteLength += next.value.byteLength;
        }

        return { sha256: hash.digest("hex"), byteLength };
      }),
    (reader) =>
      Effect.tryPromise({
        try: () => reader.cancel("released"),
        catch: toAppError,
      }).pipe(
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            reader.releaseLock();
          }),
        ),
      ),
  );

/** Measures a section image: where its pages are cut, and whether it needs colour. */
const planOf = (png: ReturnType<typeof parsePngChunks>) => {
  const rows: Array<ReturnType<typeof inkOfRow>> = [];
  let gray = true;

  return scanRows(png, (row) => {
    rows.push(inkOfRow(row));

    for (let i = 0; gray && i < row.length; i += 3) {
      gray = row[i] === row[i + 1] && row[i] === row[i + 2];
    }
  }).then(() => ({ slices: pageSlices(rows), gray }));
};

interface MadePage {
  readonly entry: Omit<ReviewPage, "page">;
  readonly spec: PdfPageSpec;
}

type ReviewFileView = ReturnType<Store["reviews"]["recordFile"]>;

/** Optional platform keep-alive hook (e.g. Cloudflare DurableObjectState.waitUntil). */
export class ReviewPdfKeepAlive extends Context.Service<
  ReviewPdfKeepAlive,
  { readonly waitUntil: (promise: Promise<unknown>) => void }
>()("manual/files/reviewPdf/ReviewPdfKeepAlive") {}

/** Optional platform concurrency option for cold review-PDF measurements (defaults to 2 on Node). */
export class ReviewPdfOptions extends Context.Service<
  ReviewPdfOptions,
  { readonly maxConcurrentMeasurements: number }
>()("manual/files/reviewPdf/ReviewPdfOptions") {}

export class ReviewPdf extends Context.Service<
  ReviewPdf,
  {
    /** The PDF of a revision. The same revision gives the same bytes while its renders are kept. */
    readonly stream: (
      documentId: string,
      revision: number,
    ) => Effect.Effect<ReadableStream<Uint8Array<ArrayBuffer>>, AppError>;
    /** Makes the PDF without keeping it: its page map, hash and length. */
    readonly measure: (
      documentId: string,
      revision: number,
    ) => Effect.Effect<BuiltReviewFile, AppError>;
    /**
     * Returns the recorded review file, or runs a single-flight background measurement per
     * `(documentId, revision)` that finishes and records even if the caller disconnects.
     */
    readonly prepare: (
      documentId: string,
      revision: number,
      refresh: boolean,
    ) => Effect.Effect<ReviewFileView, AppError>;
  }
>()("manual/files/reviewPdf", {
  make: Effect.gen(function* () {
    const images = {
      store: yield* Repository,
      blobs: yield* Blobs,
      rasterizer: yield* Rasterizer,
    };

    const fibers = yield* FiberSet.make<void>();
    const runPromise = yield* FiberSet.makeRuntimePromise();
    const options = yield* Effect.serviceOption(ReviewPdfOptions);

    const configuredLimit = Option.match(options, {
      onNone: () => DEFAULT_MAX_CONCURRENT_MEASUREMENTS,
      onSome: ({ maxConcurrentMeasurements }) => maxConcurrentMeasurements,
    });

    const maxConcurrent = Number.isFinite(configuredLimit)
      ? Math.max(1, Math.floor(configuredLimit))
      : DEFAULT_MAX_CONCURRENT_MEASUREMENTS;

    const measurePermits = yield* Semaphore.make(maxConcurrent);
    const keepAlive = yield* Effect.serviceOption(ReviewPdfKeepAlive);
    const inFlight = new Map<string, Deferred.Deferred<ReviewFileView, AppError>>();
    const keyLocks = new Map<string, { readonly lock: Semaphore.Semaphore; refs: number }>();

    const withKeyLock =
      (key: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const existing = keyLocks.get(key);

            if (existing !== undefined) {
              existing.refs += 1;

              return existing;
            }

            const entry = { lock: Semaphore.makeUnsafe(1), refs: 1 };

            keyLocks.set(key, entry);

            return entry;
          }),
          ({ lock }) => lock.withPermits(1)(effect),
          (entry) =>
            Effect.sync(() => {
              entry.refs -= 1;

              if (entry.refs === 0 && keyLocks.get(key) === entry) keyLocks.delete(key);
            }),
        );

    const make = (
      documentId: string,
      revision: number,
      onPage: (entry: Omit<ReviewPage, "page">) => void,
    ) =>
      Effect.gen(function* () {
        const { doc, row, source } = yield* attempt(() =>
          images.store.requireRevision(documentId, revision),
        );

        const sectionPages = (section: (typeof source.sections)[number]) =>
          Effect.gen(function* () {
            const drawn = yield* sectionPngWithText(images, {
              documentId: doc.id,
              revision: row.revision,
              docTitle: source.title,
              typeface: typefaceOf(source),
              sessionId: doc.session_id,
              section,
            });

            const png = yield* attempt(() => parsePngChunks(drawn.png));
            const plan = yield* Effect.tryPromise({ try: () => planOf(png), catch: toAppError });

            const format = {
              width: REVIEW_PAGE_WIDTH,
              height: REVIEW_PAGE_HEIGHT,
              gray: plan.gray,
            };

            const pages = Stream.fromReadableStream({
              evaluate: () => slicePages(png, plan.slices, format),
              onError: toAppError,
            });

            return Stream.zipWith(
              pages,
              Stream.fromIterable(Arr.map(plan.slices, (slice, index) => ({ slice, index }))),
              (page, { index, slice }): MadePage => ({
                entry: {
                  sectionId: section.id,
                  sectionTitle: section.title,
                  sectionPage: index,
                  sectionPages: plan.slices.length,
                  ...slice,
                },
                spec: { kind: "image", png: page, textRuns: textOnPage(drawn.textRuns, slice) },
              }),
            );
          });

        const pages = yield* Stream.toReadableStreamEffect(
          Stream.fromIterable(source.sections).pipe(
            Stream.flatMap((section) => Stream.unwrap(sectionPages(section)), { concurrency: 1 }),
            Stream.map(({ entry, spec }) => {
              onPage(entry);

              return spec;
            }),
          ),
        );

        return streamPdf(
          {
            title: source.title,
            subject: `Revision ${row.revision} (review)`,
            keywords: `documentId=${doc.id}, revision=${row.revision}, variant=review`,
            createdAtMs: row.created_at,
          },
          pages,
        );
      });

    const measure = Effect.fn("ReviewPdf.measure")(function* (
      documentId: string,
      revision: number,
    ) {
      const pages: Array<ReviewPage> = [];

      const pdf = yield* make(documentId, revision, (entry) => {
        pages.push({ page: pages.length, ...entry });
      });

      const digest = yield* digestOf(pdf);

      return {
        ...digest,
        pageWidth: REVIEW_PAGE_WIDTH,
        pageHeight: REVIEW_PAGE_HEIGHT,
        pages,
      };
    });

    const prepare = Effect.fn("ReviewPdf.prepare")(function* (
      documentId: string,
      revision: number,
      refresh: boolean,
    ) {
      if (!refresh) {
        const recorded = yield* attempt(() =>
          images.store.reviews.latestFile(documentId, revision),
        );

        if (Option.isSome(recorded)) return recorded.value;
      }

      const key = `${documentId}#${revision}`;
      const existing = inFlight.get(key);

      if (existing !== undefined) return yield* Deferred.await(existing);

      // Fail fast on missing document/revision before starting background work.
      yield* attempt(() => images.store.requireRevision(documentId, revision));

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const slot = yield* Effect.sync(() => {
            const current = inFlight.get(key);

            if (current !== undefined) return { created: false as const, done: current };

            const done = Deferred.makeUnsafe<ReviewFileView, AppError>();

            inFlight.set(key, done);

            return { created: true as const, done };
          });

          if (!slot.created) return yield* restore(Deferred.await(slot.done));

          const clearInFlight = Effect.sync(() => {
            if (inFlight.get(key) === slot.done) inFlight.delete(key);
          });

          const task = Effect.gen(function* () {
            const built = yield* measure(documentId, revision);

            return yield* attempt(() =>
              images.store.reviews.recordFile(documentId, revision, built),
            );
          }).pipe(
            measurePermits.withPermits(1),
            withKeyLock(key),
            Effect.exit,
            Effect.flatMap((exit) =>
              clearInFlight.pipe(Effect.andThen(Deferred.done(slot.done, exit))),
            ),
            Effect.asVoid,
            Effect.ensuring(clearInFlight),
          );

          const fiber = yield* FiberSet.run(fibers)(task);

          if (Option.isSome(keepAlive)) {
            const awaited = Fiber.await(fiber);

            keepAlive.value.waitUntil(runPromise(awaited));
          }

          return yield* restore(Deferred.await(slot.done));
        }),
      );
    });

    return {
      stream: Effect.fn("ReviewPdf.stream")((documentId: string, revision: number) =>
        make(documentId, revision, () => undefined),
      ),
      measure,
      prepare,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
