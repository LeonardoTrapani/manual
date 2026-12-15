import { Context, Effect, Layer } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import RegistryLive from "../registry/object.ts";
import SpaceLive from "../space/object.ts";
import { COMPATIBILITY, OBSERVABILITY } from "../worker.ts";
import { GatewayWorker } from "./contract.ts";
import { Gateway } from "./gateway.ts";
import { Spaces } from "./spaces.ts";

const services = Gateway.layer.pipe(
  Layer.provide(Spaces.layer),
  Layer.provide([SpaceLive, RegistryLive]),
);

export default GatewayWorker.make(
  {
    main: import.meta.url,
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    // HTTPS only, at one address. Version previews would be more doors to the same data.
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
