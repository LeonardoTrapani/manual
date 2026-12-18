import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, Option, Stream } from "effect";
import * as Arr from "effect/Array";

import { PDF_PAGE_LIMITS, PDF_PAGE_RENDER } from "../src/render/pdfPages.ts";
import { diagramPdf, imagePdf } from "./fixtures/diagramPdf.ts";
import {
  compiledPdfium,
  type Instantiate,
  instantiateNative,
  nodePdfiumEngine,
} from "./fixtures/node/pdfium.ts";

/**
 * The PDF engine's own bounds, measured on the real PDFium build: the memory it may hold, and what
 * a failed start leaves behind.
 */

const run = <A, E>(program: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  program.pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

const jobOf = (pdf: Uint8Array, pages: ReadonlyArray<number>) => ({
  pdf: Stream.toReadableStream(Stream.make(pdf)),
  byteLength: pdf.byteLength,
  pages,
  longSide: PDF_PAGE_RENDER.longSide,
});

describe("the PDFium engine", () => {
  it("never lets PDFium's memory grow past its bound, also where Emscripten would grow by a fifth", () =>
    run(
      Effect.gen(function* () {
        const wasm = yield* compiledPdfium;
        const heaps: Array<() => number> = [];

        const instantiate: Instantiate = (module, imports) =>
          instantiateNative(module, imports).then((instance) => {
            heaps.push(() => instance.exports.memory.buffer.byteLength);

            return instance;
          });

        const engine = nodePdfiumEngine(wasm, instantiate);

        // Images of these sizes take PDFium's memory close to the bound, where growing by a fifth
        // would pass it (3400 × 2720 reached 65.6 MiB unbounded).
        const sizes = [
          [2400, 1920],
          [3300, 2640],
          [3400, 2720],
          [3500, 2800],
        ] as const;

        yield* Effect.forEach(
          sizes,
          ([width, height]) =>
            engine.draw(jobOf(imagePdf({ width, height }), [0, 1])).pipe(Effect.ignore),
          { concurrency: 1, discard: true },
        );

        const largest = Math.max(...Arr.map(heaps, (heap) => heap()));

        assert.ok(heaps.length > 0);
        assert.ok(
          largest <= PDF_PAGE_LIMITS.heapBytes,
          `PDFium's memory reached ${largest} bytes, past ${PDF_PAGE_LIMITS.heapBytes}`,
        );
      }),
    ));

  it("fails a call whose instance could not be made, and makes a new one for the next call", () =>
    run(
      Effect.gen(function* () {
        const wasm = yield* compiledPdfium;
        const attempts = { made: 0 };

        const instantiate: Instantiate = (module, imports) => {
          attempts.made += 1;

          return attempts.made === 1
            ? Promise.reject(new RangeError("synthetic: out of memory"))
            : instantiateNative(module, imports);
        };

        const engine = nodePdfiumEngine(wasm, instantiate);
        const pdf = diagramPdf({ pages: 2 });

        const first = yield* engine.draw(jobOf(pdf, [0])).pipe(
          Effect.flip,
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die("the failed start never ended the call"),
          }),
        );

        assert.equal(first.code, "render_unavailable");

        const second = yield* engine.draw(jobOf(pdf, [1]));

        assert.equal(second.drawn.length, 1);
        assert.equal(attempts.made, 2);
      }),
    ));

  it("gives its one job slot back when a call is given up, so the next call draws", () =>
    run(
      Effect.gen(function* () {
        const wasm = yield* compiledPdfium;
        const engine = nodePdfiumEngine(wasm);
        const pdf = diagramPdf({ pages: 1 });

        // A transfer that never ends holds the engine until the caller gives up.
        const stalled = {
          pdf: Stream.toReadableStream(Stream.never),
          byteLength: pdf.byteLength,
          pages: [0],
          longSide: PDF_PAGE_RENDER.longSide,
        };

        const given = yield* engine.draw(stalled).pipe(Effect.timeoutOption("300 millis"));

        assert.ok(Option.isNone(given));

        const next = yield* engine.draw(jobOf(pdf, [0])).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die("the given-up call kept the engine"),
          }),
        );

        assert.equal(next.drawn.length, 1);
      }),
    ));

  it("gives up on its own on a transfer that never ends: cancels it, answers render_timeout, draws next", () =>
    run(
      Effect.gen(function* () {
        const wasm = yield* compiledPdfium;
        // The renderer's own deadline, short here: in the Worker no caller can interrupt it.
        const engine = nodePdfiumEngine(wasm, instantiateNative, { deadlineMillis: 2000 });
        const pdf = diagramPdf({ pages: 1 });
        const transfer = { cancelled: false };

        const stalled = {
          pdf: Stream.toReadableStream(
            Stream.never.pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  transfer.cancelled = true;
                }),
              ),
            ),
          ),
          byteLength: pdf.byteLength,
          pages: [0],
          longSide: PDF_PAGE_RENDER.longSide,
        };

        const stopped = yield* engine.draw(stalled).pipe(
          Effect.flip,
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die("the engine waited on the transfer for ever"),
          }),
        );

        assert.equal(stopped.code, "render_timeout");
        assert.ok(transfer.cancelled, "the stalled transfer is cancelled");

        const next = yield* engine.draw(jobOf(pdf, [0]));

        assert.equal(next.drawn.length, 1);
      }),
    ));

  it("frees its job slot at the deadline even when cancelling the transfer never settles", () =>
    run(
      Effect.gen(function* () {
        const wasm = yield* compiledPdfium;
        const engine = nodePdfiumEngine(wasm, instantiateNative, { deadlineMillis: 2000 });
        const pdf = diagramPdf({ pages: 1 });
        const transfer = { cancelAsked: false };
        const context = yield* Effect.context<never>();
        const runHere = Effect.runPromiseWith(context);

        // Nothing ever comes, and a cancel is never answered.
        const stuck = new ReadableStream<Uint8Array>({
          pull: () => runHere(Effect.never),
          cancel: () => {
            transfer.cancelAsked = true;

            return runHere(Effect.never);
          },
        });

        const stopped = yield* engine
          .draw({ pdf: stuck, byteLength: pdf.byteLength, pages: [0], longSide: 1568 })
          .pipe(
            Effect.flip,
            Effect.timeoutOrElse({
              duration: "10 seconds",
              orElse: () => Effect.die("the engine waited for the cancel for ever"),
            }),
          );

        assert.equal(stopped.code, "render_timeout");
        assert.ok(transfer.cancelAsked, "the transfer was asked to cancel");

        const next = yield* engine.draw(jobOf(pdf, [0])).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die("the unanswered cancel kept the engine"),
          }),
        );

        assert.equal(next.drawn.length, 1);
      }),
    ));
});
