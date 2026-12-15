// The Durable Object around a space: bindings in, Effects out.

import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { Context, Effect, FiberSet, Layer, Scope } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { Images } from "../images.ts";
import { Renderer, type RenderJob } from "../renderer/contract.ts";
import { Space } from "./contract.ts";
import { SpaceHost } from "./host.ts";

const bindings = Effect.all(
  {
    images: Effect.flatMap(Layer.build(Cloudflare.R2.ReadWriteBucketBinding), (binding) =>
      Effect.provideContext(Cloudflare.R2.ReadWriteBucket(Images), binding),
    ),
    renderer: Cloudflare.Workers.bindWorker(Renderer),
    state: Cloudflare.DurableObjectState,
  },
  { concurrency: 1 },
);

export default Space.make(
  Effect.map(bindings, ({ images, renderer, state }) =>
    Effect.gen(function* () {
      const runPromise = yield* FiberSet.makeRuntimePromise<RuntimeContext>();
      const bucket = yield* images.raw;
      const scope = yield* Scope.make();
      const { storage } = state.raw;

      const services = yield* SpaceHost.layer({
        storage,
        alarm: storage,
        bucket,
        render: (job: RenderJob) => runPromise(renderer.render(job)),
      }).pipe(Layer.buildWithScope(scope), Effect.orDie);

      const host = Context.get(services, SpaceHost);

      return {
        configure: host.configure,
        createPairingCode: () => host.createPairingCode,
        createAgentToken: host.createAgentToken,
        createConnectorToken: host.createConnectorToken,
        listCredentials: () => host.listCredentials,
        revokeCredential: host.revokeCredential,
        fetch: HttpServerRequest.HttpServerRequest.pipe(
          Effect.flatMap(HttpServerRequest.toWeb),
          Effect.flatMap(host.fetch),
          Effect.map((response) => HttpServerResponse.fromWeb(response)),
        ),
        // A failed sweep dies, so that Cloudflare runs the alarm again.
        alarm: () => Effect.orDie(host.alarm),
      };
    }),
  ),
);
