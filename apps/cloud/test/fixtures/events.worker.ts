// Test-only Gateway Worker using events.space.ts so local workerd can reach the test's loopback
// HTTP receiver without weakening production COMPATIBILITY (global_fetch_strictly_public).

import * as Cloudflare from "@alchemy.run/cloudflare";
import { Context, Effect, Layer, Option } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { AuthService } from "../../src/gateway/betterAuth.ts";
import { GatewayWorker } from "../../src/gateway/contract.ts";
import { Gateway } from "../../src/gateway/gateway.ts";
import { Spaces } from "../../src/gateway/spaces.ts";
import RegistryLive from "../../src/registry/object.ts";
import { OBSERVABILITY } from "../../src/worker.ts";
import TestSpaceLive from "./events.space.ts";
import { noAuth } from "./noAuth.ts";

const services = Gateway.layer.pipe(
  Layer.provide(Spaces.layer),
  Layer.provide([TestSpaceLive, RegistryLive]),
);

export default GatewayWorker.make(
  {
    main: import.meta.url,
    compatibility: { date: "2026-11-01" },
    observability: OBSERVABILITY,
    workersDev: { enabled: true, previewsEnabled: false },
    dev: { host: "localhost" },
    // From this folder to the repository root, where the `manual` skill is (see SKILL_RULE).
    rules: [{ type: "Text", globs: ["../../../../skills/**/*.md"] }],
  },
  Effect.gen(function* () {
    const selfUrl = yield* Cloudflare.Worker.URL;
    const context = yield* Layer.build(services);
    const gateway = Context.get(context, Gateway);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* Effect.flatMap(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.toWeb,
        );

        const workerUrl = yield* selfUrl;

        const response = yield* gateway
          .handle(request, Option.some(workerUrl))
          .pipe(Effect.provideService(AuthService, noAuth));

        return HttpServerResponse.fromWeb(response);
      }),
    };
  }),
);
