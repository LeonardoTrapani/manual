// PDF documents' bytes: received from an upload link into blobs as they stream in, and read back
// exactly as they came. Neither direction holds more than one piece (PDF_CHUNK_BYTES) and the bytes
// in flight, whatever the file's size.

import { Context, Effect, Layer, Option, type Scope, Stream } from "effect";
import * as Arr from "effect/Array";

import { unreadable } from "../api/web.ts";
import { Blobs, type StagedBlob } from "../core/blobs.ts";
import { AppError, attempt } from "../core/errors.ts";
import { sha256 } from "../core/ids.ts";
import { PDF_CHUNK_BYTES, type ReceivedPdf } from "../core/pdfs.ts";
import { Repository } from "../core/store.ts";
import { LIMITS } from "../protocol/device.ts";
import { multipartFile, pdfScanner } from "./pdfIntake.ts";

const PDF = "application/pdf";

/** The first `size` bytes of `pieces`, and what is left of them. */
const takeBytes = (pieces: ReadonlyArray<Uint8Array>, size: number) => {
  const taken = new Uint8Array(size);
  let filled = 0;
  let index = 0;

  for (; index < pieces.length && filled < size; index += 1) {
    const piece = pieces[index] ?? new Uint8Array(0);
    const part = piece.subarray(0, size - filled);

    taken.set(part, filled);
    filled += part.byteLength;

    if (part.byteLength < piece.byteLength) {
      return { taken, rest: [piece.subarray(part.byteLength), ...Arr.drop(pieces, index + 1)] };
    }
  }

  return { taken, rest: Arr.drop(pieces, index) };
};

/** Cuts the bytes it is given into pieces of PDF_CHUNK_BYTES, the last one shorter. */
const chunker = () => {
  let pending: ReadonlyArray<Uint8Array> = [];
  let pendingBytes = 0;

  /** The whole pieces `bytes` completes. */
  const push = (bytes: Uint8Array): ReadonlyArray<Uint8Array> => {
    const full: Array<Uint8Array> = [];

    pending = [...pending, bytes];
    pendingBytes += bytes.byteLength;

    while (pendingBytes >= PDF_CHUNK_BYTES) {
      const { rest, taken } = takeBytes(pending, PDF_CHUNK_BYTES);

      pending = rest;
      pendingBytes -= PDF_CHUNK_BYTES;
      full.push(taken);
    }

    return full;
  };

  /** What is left at the end, if anything. */
  const last = () =>
    pendingBytes > 0 ? Option.some(takeBytes(pending, pendingBytes).taken) : Option.none();

  return { push, last };
};

export class PdfFiles extends Context.Service<
  PdfFiles,
  {
    /**
     * Reads an upload to its end: the PDF itself, or the `file` part of a form when `boundary` is
     * given. Its pieces are staged in the scope, for a row the same scope commits.
     */
    readonly receive: (
      body: ReadableStream<Uint8Array>,
      boundary: Option.Option<string>,
    ) => Effect.Effect<
      Omit<ReceivedPdf, "filename"> & { readonly filename: Option.Option<string> },
      AppError,
      Scope.Scope
    >;
    /** The stored bytes of a revision, as they were uploaded, and what the server knows of them. */
    readonly stream: (
      documentId: string,
      revision: number,
    ) => Effect.Effect<
      {
        readonly sha256: string;
        readonly byteLength: number;
        readonly filename: string;
        readonly body: ReadableStream<Uint8Array>;
      },
      AppError
    >;
  }
>()("manual/files/pdfFiles", {
  make: Effect.gen(function* () {
    const blobs = yield* Blobs;
    const store = yield* Repository;

    const stage = (bytes: Uint8Array) =>
      blobs.stage({ bytes, width: 0, height: 0, sha256: sha256(bytes), mime: PDF });

    const receive = Effect.fn("PdfFiles.receive")(function* (
      body: ReadableStream<Uint8Array>,
      boundary: Option.Option<string>,
    ) {
      const scanner = pdfScanner(LIMITS.pdfBytes);
      const form = Option.map(boundary, multipartFile);
      const pieces = chunker();
      const chunks: Array<StagedBlob> = [];

      const reader = yield* Effect.acquireRelease(
        Effect.sync(() => body.getReader()),
        (opened) =>
          Effect.tryPromise({ try: () => opened.cancel(), catch: unreadable }).pipe(
            Effect.ignore,
            Effect.ensuring(Effect.sync(() => opened.releaseLock())),
          ),
      );

      const keep = (piece: Uint8Array) =>
        Effect.gen(function* () {
          const refusal = scanner.push(piece);

          if (Option.isSome(refusal)) return yield* refusal.value;

          const staged = yield* Effect.forEach(pieces.push(piece), stage, { concurrency: 1 });

          chunks.push(...staged);
        });

      for (;;) {
        const next = yield* Effect.tryPromise({ try: () => reader.read(), catch: unreadable });

        if (next.done) break;

        const read = Option.isSome(form)
          ? yield* Effect.fromResult(form.value.push(next.value))
          : [next.value];

        yield* Effect.forEach(read, keep, { concurrency: 1, discard: true });
      }

      if (Option.isSome(form)) yield* Effect.fromResult(form.value.finish());

      const facts = yield* Effect.fromResult(scanner.finish());
      const last = yield* Effect.transposeOption(Option.map(pieces.last(), stage));

      return {
        ...facts,
        filename: Option.flatMap(form, (parser) => parser.filename()),
        chunks: Option.match(last, { onNone: () => chunks, onSome: (chunk) => [...chunks, chunk] }),
      };
    });

    const stream = Effect.fn("PdfFiles.stream")(function* (documentId: string, revision: number) {
      const file = yield* attempt(() => store.pdfs.file(documentId, revision));

      const lost = new AppError({
        status: 503,
        code: "pdf_unavailable",
        message: `The bytes of ${documentId} v${revision} are not available right now`,
      });

      const body = yield* Stream.toReadableStreamEffect(
        Stream.fromIterable(file.chunks).pipe(
          Stream.mapEffect((chunk) =>
            Effect.flatMap(blobs.load(chunk), (bytes) =>
              Effect.fromOption(bytes).pipe(Effect.mapError(() => lost)),
            ),
          ),
        ),
        { strategy: { highWaterMark: 0 } },
      );

      return { sha256: file.sha256, byteLength: file.byteLength, filename: file.filename, body };
    });

    return { receive, stream };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
