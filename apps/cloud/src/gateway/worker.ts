import * as Cloudflare from "@alchemy.run/cloudflare";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { Context, Effect, Layer, Option } from "effect";
import * as Str from "effect/String";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { DevPublicUrl, LOOPBACK_HOSTS, optionalConfig, WorkerName } from "../config.ts";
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

const customDomainOf = (publicUrl: string): Option.Option<string> => {
  const { hostname, protocol } = new URL(publicUrl);

  return protocol !== "https:" ||
    LOOPBACK_HOSTS.has(hostname) ||
    hostname === "workers.dev" ||
    Str.endsWith(".workers.dev")(hostname)
    ? Option.none()
    : Option.some(hostname);
};

export const gatewayWorkerProps = Effect.gen(function* () {
  const alchemy = yield* Effect.serviceOption(AlchemyContext);
  const isDev = Option.exists(alchemy, (ctx) => ctx.dev);
  const workerName = yield* optionalConfig(WorkerName, "MANUAL_WORKER_NAME");

  const publicUrl = isDev
    ? Option.none<string>()
    : yield* optionalConfig(DevPublicUrl, "MANUAL_PUBLIC_URL");

  const domain = Option.flatMap(publicUrl, customDomainOf);

  return {
    main: import.meta.url,
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    // HTTPS only, at one address. Version previews would be more doors to the same data.
    workersDev: { enabled: true, previewsEnabled: false },
    dev: { host: "localhost" },
    ...Option.match(workerName, {
      onNone: () => ({}),
      onSome: (name) => ({ name }),
    }),
    ...Option.match(domain, {
      onNone: () => ({}),
      onSome: (customDomain) => ({ domain: customDomain }),
    }),
  };
});

export default GatewayWorker.make(
  gatewayWorkerProps,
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
