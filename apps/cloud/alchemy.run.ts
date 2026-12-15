// Manual on Cloudflare, described with Alchemy (docs/CLOUD.md): one public HTTPS Worker, a Durable
// Object per space with its own SQLite, a private R2 bucket and a renderer only the spaces can call.
// It shares the service's code with a local Manual and nothing else: not the VPS stack in the
// repository's root, its state, its data or its credentials.

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect, Layer } from "effect";

import { GatewayWorker } from "./src/gateway/contract.ts";
import GatewayLive from "./src/gateway/worker.ts";
import RendererLive from "./src/renderer/worker.ts";

const workers = Layer.provide(GatewayLive, RendererLive);

export default Alchemy.Stack(
  "ManualCloud",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // Deleting the Worker deletes its Durable Objects: every note and document of every space.
    const services = yield* Layer.build(workers);

    const gateway = yield* GatewayWorker.pipe(
      Alchemy.RemovalPolicy.protect(),
      Effect.provideContext(services),
    );

    return { url: gateway.url };
  }),
);
