import { CloudflareD1 } from "@alchemy.run/better-auth/CloudflareD1";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { Context, Effect, Layer, Option } from "effect";
import * as Str from "effect/String";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { AuthDb } from "../authDb.ts";
import {
  DevPublicUrl,
  LOOPBACK_HOSTS,
  loopbackPortOf,
  optionalConfig,
  WorkerName,
} from "../config.ts";
import RegistryLive from "../registry/object.ts";
import SpaceLive from "../space/object.ts";
import { COMPATIBILITY, OBSERVABILITY } from "../worker.ts";
import { AuthService, BetterAuthRuntime } from "./betterAuth.ts";
import { GatewayWorker } from "./contract.ts";
import { Gateway } from "./gateway.ts";
import { Spaces } from "./spaces.ts";

const services = Layer.merge(
  Gateway.layer.pipe(Layer.provide(Spaces.layer), Layer.provide([SpaceLive, RegistryLive])),
  BetterAuthRuntime.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        CloudflareD1(AuthDb),
        Cloudflare.D1.QueryDatabaseBinding,
        Cloudflare.RateLimitBinding,
        Cloudflare.Workers.CronEventSourceLive,
      ),
    ),
  ),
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

/** From this folder to the repository root, where skills/ is: Markdown bundled as a string. */
const SKILL_RULE = { type: "Text", globs: ["../../../../skills/**/*.md"] } as const;

export const gatewayWorkerProps = Effect.gen(function* () {
  const alchemy = yield* Effect.serviceOption(AlchemyContext);
  const isDev = Option.exists(alchemy, (ctx) => ctx.dev);
  const workerName = yield* optionalConfig(WorkerName, "MANUAL_WORKER_NAME");
  const publicUrl = yield* optionalConfig(DevPublicUrl, "MANUAL_PUBLIC_URL");
  const domain = isDev ? Option.none<string>() : Option.flatMap(publicUrl, customDomainOf);
  const devPort = isDev ? Option.flatMap(publicUrl, loopbackPortOf) : Option.none<number>();

  const dev = Option.match(devPort, {
    onNone: () => ({ host: "localhost" }),
    onSome: (port) => ({ host: "localhost", port }),
  });

  const base = {
    main: import.meta.url,
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    // HTTPS only, at one address. Version previews would be more doors to the same data.
    workersDev: { enabled: true, previewsEnabled: false },
    dev,
    // The `manual` skill, served over MCP as the repository's own file (manual/src/mcp/skills.ts).
    rules: [SKILL_RULE],
  };

  const withName = Option.match(workerName, {
    onNone: () => base,
    onSome: (name) => ({ ...base, name }),
  });

  return Option.match(domain, {
    onNone: () => withName,
    onSome: (customDomain) => ({ ...withName, domain: customDomain }),
  });
});

export default GatewayWorker.make(
  gatewayWorkerProps,
  Effect.gen(function* () {
    const selfUrl = yield* Cloudflare.Worker.URL;
    const context = yield* Layer.build(services);
    const gateway = Context.get(context, Gateway);
    const authRuntime = Context.get(context, BetterAuthRuntime);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* Effect.flatMap(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.toWeb,
        );

        const workerUrl = yield* selfUrl;
        const auth = yield* authRuntime.forRequest;

        const response = yield* gateway
          .handle(request, Option.some(workerUrl))
          .pipe(Effect.provideService(AuthService, auth));

        return HttpServerResponse.fromWeb(response);
      }),
    };
  }),
);
