// Test-only Alchemy stack for real workerd webhook delivery tests against a local HTTP receiver.

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect, Layer } from "effect";

import { GatewayWorker } from "../../src/gateway/contract.ts";
import RendererLive from "../../src/renderer/worker.ts";
import TestGatewayLive from "./events.worker.ts";

const workers = Layer.provide(TestGatewayLive, RendererLive);

export default Alchemy.Stack(
  "ManualCloudEventsTest",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const services = yield* Layer.build(workers);
    const gateway = yield* GatewayWorker.pipe(Effect.provideContext(services));

    return { url: gateway.url };
  }),
);
