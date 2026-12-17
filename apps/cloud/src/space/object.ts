// The Durable Object around a space: bindings in, Effects out.

import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { Config, Context, Effect, FiberSet, Layer, Result, Scope } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppError } from "manual/src/core/errors.ts";
import { parseAllowedOrigins } from "manual/src/mcp/eventEgress.ts";

import { DevPublicUrl, optionalConfig, PluginUrl } from "../config.ts";
import { Images } from "../images.ts";
import { Renderer, type RenderJob } from "../renderer/contract.ts";
import { Space } from "./contract.ts";
import { SpaceHost } from "./host.ts";

const eventOrigins = Config.String("MANUAL_EVENT_ORIGINS").pipe(
  Config.withDefault(""),
  Effect.flatMap((raw) => {
    const parsed = parseAllowedOrigins(raw);

    return Result.isSuccess(parsed)
      ? Effect.succeed(parsed.success)
      : Effect.fail(
          new AppError({ status: 500, code: "invalid_event_origins", message: parsed.failure }),
        );
  }),
  Effect.orDie,
);

const bindings = Effect.all(
  {
    images: Effect.flatMap(Layer.build(Cloudflare.R2.ReadWriteBucketBinding), (binding) =>
      Effect.provideContext(Cloudflare.R2.ReadWriteBucket(Images), binding),
    ),
    renderer: Cloudflare.Workers.bindWorker(Renderer),
    state: Cloudflare.DurableObjectState,
    origins: eventOrigins,
    pluginUrl: Effect.orDie(optionalConfig(PluginUrl, "MANUAL_PLUGIN_URL")),
    publicOrigin: Effect.orDie(optionalConfig(DevPublicUrl, "MANUAL_PUBLIC_URL")),
  },
  { concurrency: 1 },
);

export default Space.make(
  Effect.map(bindings, ({ images, origins, pluginUrl, publicOrigin, renderer, state }) =>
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
        eventOrigins: origins,
        pluginUrl,
        publicOrigin,
        waitUntil: (promise) => state.raw.waitUntil(promise),
      }).pipe(Layer.buildWithScope(scope), Effect.orDie);

      const host = Context.get(services, SpaceHost);

      return {
        configure: host.configure,
        isProvisioned: () => host.isProvisioned,
        provisionWithPasskey: host.provisionWithPasskey,
        verifyPasskeyLogin: host.verifyPasskeyLogin,
        beginRecovery: host.beginRecovery,
        completeRecovery: host.completeRecovery,
        beginNewRecoveryKey: host.beginNewRecoveryKey,
        completeNewRecoveryKey: host.completeNewRecoveryKey,
        inspectSession: host.inspectSession,
        revokeSession: host.revokeSession,
        revokeGrantBySession: host.revokeGrantBySession,
        issueAuthCode: host.issueAuthCode,
        exchangeAuthCode: host.exchangeAuthCode,
        exchangeRefreshToken: host.exchangeRefreshToken,
        revokeOAuthToken: host.revokeOAuthToken,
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
