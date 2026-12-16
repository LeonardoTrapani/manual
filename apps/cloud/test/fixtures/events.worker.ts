// Test-only Gateway Worker using events.space.ts so local workerd can reach the test's loopback
// HTTP receiver without weakening production COMPATIBILITY (global_fetch_strictly_public).

import { Context, Effect, Layer } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { GatewayWorker } from "../../src/gateway/contract.ts";
import { Gateway } from "../../src/gateway/gateway.ts";
import { Spaces } from "../../src/gateway/spaces.ts";
import RegistryLive from "../../src/registry/object.ts";
import { OBSERVABILITY } from "../../src/worker.ts";
import TestSpaceLive from "./events.space.ts";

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
    dev: { host: "127.0.0.1" },
  },
  Effect.gen(function* () {
    const context = yield* Layer.build(services);
    const gateway = Context.get(context, Gateway);

    return {
      fetch: HttpServerRequest.HttpServerRequest.pipe(
        Effect.flatMap(HttpServerRequest.toWeb),
        Effect.flatMap(gateway.handle),
        Effect.map((response) => HttpServerResponse.fromWeb(response)),
      ),
    };
  }),
);
