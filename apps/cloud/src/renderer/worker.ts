import { Effect } from "effect";

import { Renderer, RenderFailed, type RenderJob } from "./contract.ts";
import { COMPATIBILITY, OBSERVABILITY } from "../worker.ts";

const notLoaded = (cause: unknown) =>
  RenderFailed.make({ message: "resvg could not be loaded", cause });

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

    return {
      // The space only learns that it failed; why is logged here.
      render: (job: RenderJob) =>
        Effect.flatMap(resvg, (module) => module.draw(job)).pipe(
          Effect.tapCause((cause) => Effect.logError("manual: render failed", cause)),
        ),
    };
  }),
);
