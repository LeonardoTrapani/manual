import { Effect } from "effect";

import type { PdfPagesJob } from "manual/src/render/pdfPages.ts";

import { Renderer, RenderFailed, type RenderJob } from "./contract.ts";
import { COMPATIBILITY, OBSERVABILITY } from "../worker.ts";

const notLoaded = (cause: unknown) =>
  RenderFailed.make({ message: "resvg could not be loaded", cause });

const pdfiumNotLoaded = (cause: unknown) =>
  RenderFailed.make({ message: "PDFium could not be loaded", cause });

export default Renderer.make(
  {
    main: import.meta.url,
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    // Reached only through the space's service binding.
    workersDev: false,
    // From this folder to the repository root, where pnpm keeps the font package.
    rules: [{ type: "Data", globs: ["../../../../**/*.ttf"] }],
  },
  Effect.gen(function* () {
    const resvg = yield* Effect.cached(
      Effect.tryPromise({ try: () => import("./resvg.ts"), catch: notLoaded }).pipe(
        Effect.tap((module) => module.load),
      ),
    );

    // Loaded on the first PDF page asked for: a Worker that only draws sections never compiles it.
    const pdfium = yield* Effect.cached(
      Effect.tryPromise({ try: () => import("./pdfium.ts"), catch: pdfiumNotLoaded }),
    );

    return {
      // The space only learns that it failed; why is logged here.
      render: (job: RenderJob) =>
        Effect.flatMap(resvg, (module) => module.draw(job)).pipe(
          Effect.tapCause((cause) => Effect.logError("manual: render failed", cause)),
        ),
      drawPdfPages: (job: PdfPagesJob) =>
        Effect.flatMap(pdfium, (module) => module.draw(job)).pipe(
          Effect.tapCause((cause) => Effect.logError("manual: PDF pages not drawn", cause)),
        ),
    };
  }),
);
