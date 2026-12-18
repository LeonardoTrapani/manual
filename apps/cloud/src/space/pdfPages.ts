// The space's PDF engine is the renderer Worker's (../renderer/pdfium.ts): the space streams it the
// stored PDF and gets the pages' PNGs back. PDFium's WebAssembly memory stays in that isolate.

import { Effect, Layer } from "effect";
import { AppError } from "manual/src/core/errors.ts";
import { PdfPageRenderer, type PdfPagesJob } from "manual/src/render/pdfPages.ts";

import type { PdfPagesAnswer } from "../renderer/contract.ts";

const unavailable = (cause: unknown) =>
  new AppError({
    status: 503,
    code: "render_unavailable",
    message: "The pages could not be drawn; try again later",
    cause,
  });

/** Pages drawn by `draw` (the renderer Worker); its refusals become the agent's errors. */
export const remotePdfPagesLayer = (draw: (job: PdfPagesJob) => Promise<PdfPagesAnswer>) =>
  Layer.succeed(PdfPageRenderer, {
    draw: Effect.fn("PdfPageRenderer.draw")(function* (job: PdfPagesJob) {
      const answer = yield* Effect.tryPromise({ try: () => draw(job), catch: unavailable });

      if (answer.drawn) return answer.pages;

      return yield* new AppError({
        status: answer.status,
        code: answer.code,
        message: answer.message,
      });
    }),
  });
