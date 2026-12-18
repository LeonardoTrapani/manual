// The space's PDF engine is the renderer Worker's (../renderer/pdfium.ts): the space streams it the
// stored PDF and gets the pages' PNGs back. PDFium's WebAssembly memory stays in that isolate.

import { Effect, Layer } from "effect";
import { AppError } from "manual/src/core/errors.ts";
import { PdfPageRenderer, type PdfPagesJob } from "manual/src/render/pdfPages.ts";

import type { DrawPdfPages } from "../renderer/contract.ts";

const unavailable = (cause: unknown) =>
  new AppError({
    status: 503,
    code: "render_unavailable",
    message: "The pages could not be drawn; try again later",
    cause,
  });

/** Pages drawn by `draw` (the renderer Worker, over RPC); its refusals become the agent's errors. */
export const remotePdfPagesLayer = (draw: DrawPdfPages) =>
  Layer.succeed(PdfPageRenderer, {
    draw: Effect.fn("PdfPageRenderer.draw")(function* (job: PdfPagesJob) {
      // A failed call or a broken renderer is unavailable, whatever broke.
      const answer = yield* Effect.suspend(() => draw(job)).pipe(
        Effect.mapError(unavailable),
        Effect.catchDefect((defect) => Effect.fail(unavailable(defect))),
      );

      if (answer.drawn) return answer.pages;

      return yield* new AppError({
        status: answer.status,
        code: answer.code,
        message: answer.message,
      });
    }),
  });
