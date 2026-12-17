#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { runSimulationStory } from "./story.ts";

const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const program = Effect.gen(function* () {
  const result = yield* runSimulationStory();

  yield* Console.log(
    `Simulated ${result.timeline.stepCount} steps (${result.imagePaths.length} PNGs).`,
  );
  yield* Console.log(`Proof HTML: ${result.indexHtmlPath}`);
  yield* Console.log(`Timeline:   ${result.timelinePath}`);
});

program.pipe(Effect.scoped, Effect.provide(platform), NodeRuntime.runMain);
