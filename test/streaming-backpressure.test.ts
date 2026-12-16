import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Resvg } from "@resvg/resvg-js";
import { Effect } from "effect";
import { streamPdf, type PdfPageSpec } from "../src/files/pdf.ts";
import { streamZip, type ZipWriteEntry } from "../src/files/zip.ts";

/**
 * Downloads are made as the client reads them: a paused reader stops the reads from storage, and a
 * cancelled one ends them. Each source counts how often it was asked for more.
 */

const ENTRIES = 200;

const KIB = 1024;

/** A source of `total` items that counts its pulls and notices a cancel. */
const counted = <A>(total: number, make: (index: number) => A) => {
  const seen = { pulls: 0, cancelled: false };

  const stream = new ReadableStream<A>(
    {
      pull: (controller) => {
        if (seen.pulls === total) return controller.close();

        controller.enqueue(make(seen.pulls));
        seen.pulls += 1;
      },
      cancel: () => {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );

  return { stream, seen };
};

/** Time for every pending read to run, if anything still drives them. */
const settle = Effect.sleep("50 millis");

const png = new Resvg(
  `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="32"/></svg>`,
)
  .render()
  .asPng();

describe("downloads follow the reader", () => {
  it("reads ZIP entries only as the archive is read, and stops on cancel", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const source = counted<ZipWriteEntry>(ENTRIES, (index) => ({
          path: `blobs/${index}.png`,
          bytes: new Uint8Array(64 * KIB),
        }));

        const archive = streamZip(source.stream);
        const reader = archive.getReader();
        const first = yield* Effect.promise(() => reader.read());

        assert.equal(first.done, false);
        yield* settle;
        assert.ok(source.seen.pulls <= 2, `${source.seen.pulls} entries read for one chunk`);

        yield* Effect.promise(() => reader.cancel("client gone"));
        yield* settle;
        const pulls = source.seen.pulls;

        yield* settle;
        assert.deepEqual([source.seen.cancelled, source.seen.pulls], [true, pulls]);
      }),
    ));

  it("reads a streamed ZIP entry only as the archive is read, and cancels it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const inner = counted(ENTRIES, () => new Uint8Array(64 * KIB));

        const entries = counted<ZipWriteEntry>(1, () => ({
          path: "documents/long.pdf",
          stream: inner.stream,
        }));

        const reader = streamZip(entries.stream).getReader();

        yield* Effect.promise(() => reader.read());
        yield* settle;
        assert.ok(inner.seen.pulls <= 3, `${inner.seen.pulls} chunks read for one`);

        yield* Effect.promise(() => reader.cancel("client gone"));
        yield* settle;
        assert.equal(inner.seen.cancelled, true);
      }),
    ));

  it("renders PDF pages only as the document is read, and stops on cancel", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const source = counted<PdfPageSpec>(ENTRIES, () => ({ kind: "image", png }));

        const document = streamPdf(
          { title: "Pages", subject: "Revision 1", keywords: "", createdAtMs: 0 },
          source.stream,
        );

        const reader = document.getReader();
        const next = yield* Effect.promise(() => reader.read());

        assert.equal(next.done, false);
        yield* settle;
        assert.ok(source.seen.pulls <= 2, `${source.seen.pulls} pages read for one chunk`);

        yield* Effect.promise(() => reader.cancel("client gone"));
        yield* settle;
        const pulls = source.seen.pulls;

        yield* settle;
        assert.deepEqual([source.seen.cancelled, source.seen.pulls], [true, pulls]);
      }),
    ));
});
