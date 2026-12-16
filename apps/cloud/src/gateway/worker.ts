import * as Cloudflare from "@alchemy.run/cloudflare";
import { Context, Effect, Layer, Option } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { optionalConfig, WorkerName } from "../config.ts";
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

const props = Effect.gen(function* () {
  const workerName = yield* optionalConfig(WorkerName, "MANUAL_WORKER_NAME");

  const base = {
    main: import.meta.url,
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    // HTTPS only, at one address. Version previews would be more doors to the same data.
    workersDev: { enabled: true, previewsEnabled: false },
    dev: { host: "localhost" },
  };

  return Option.match(workerName, {
    onNone: () => base,
    onSome: (name) => ({ ...base, name }),
  });
});

export default GatewayWorker.make(
  props,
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
        const response = yield* gateway.handle(request, Option.some(workerUrl));

        return HttpServerResponse.fromWeb(response);
      }),
    };
  }),
);
