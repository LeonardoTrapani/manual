#!/usr/bin/env node
/**
 * Whole-plan PDF review on the simulated Nomad (`pnpm simulate:review [evidence-dir]`).
 * Writes PNGs of the plugin UI and the PDF pages, and the agent's MCP transcript.
 */

import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { runReviewScenarios } from "./reviewScenarios.ts";

const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const program = Effect.gen(function* () {
  const dir = process.argv[2];
  const result = yield* runReviewScenarios(dir === undefined ? {} : { evidenceDir: dir });

  yield* Console.log(
    `Whole-plan review: ${result.pageCount} PDF pages, evidence in ${result.evidenceDir}`,
  );
});

program.pipe(Effect.scoped, Effect.provide(platform), NodeRuntime.runMain);
