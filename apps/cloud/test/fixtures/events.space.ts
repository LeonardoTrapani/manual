// Test-only Space Durable Object for real workerd webhook tests: runs the exact production
// SpaceHost and egress validator, injecting only the HTTP transport to reach a local loopback
// receiver without weakening production code or adding any deployment flag.

import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { Config, Context, Effect, FiberSet, Layer, Result, Scope } from "effect";
import { FetchHttpClient, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppError } from "manual/src/core/errors.ts";
import { parseAllowedOrigins, type WebhookFetch } from "manual/src/mcp/eventEgress.ts";

import { Images } from "../../src/images.ts";
import { Renderer, type RenderJob } from "../../src/renderer/contract.ts";
import { Space } from "../../src/space/contract.ts";
import { SpaceHost } from "../../src/space/host.ts";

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

const receiverBase = Config.String("TEST_RECEIVER_URL").pipe(Effect.orDie);

const bindings = Effect.all(
  {
    images: Effect.flatMap(Layer.build(Cloudflare.R2.ReadWriteBucketBinding), (binding) =>
      Effect.provideContext(Cloudflare.R2.ReadWriteBucket(Images), binding),
    ),
    renderer: Cloudflare.Workers.bindWorker(Renderer),
    state: Cloudflare.DurableObjectState,
    origins: eventOrigins,
    receiverUrl: receiverBase,
  },
  { concurrency: 1 },
);

export default Space.make(
  Effect.map(bindings, ({ images, origins, receiverUrl, renderer, state }) =>
    Effect.gen(function* () {
      const runPromise = yield* FiberSet.makeRuntimePromise<RuntimeContext>();
      const baseFetch = yield* FetchHttpClient.Fetch;
      const bucket = yield* images.raw;
      const scope = yield* Scope.make();
      const { storage } = state.raw;

      const loopbackFetch: WebhookFetch = (validatedUrl, init) => {
        const parsed = new URL(validatedUrl);
        const mapped = `${receiverUrl}${parsed.pathname}${parsed.search}`;

        return baseFetch(mapped, init);
      };

      const services = yield* SpaceHost.layer({
        storage,
        alarm: storage,
        bucket,
        render: (job: RenderJob) => runPromise(renderer.render(job)),
        eventOrigins: origins,
        webhookFetch: loopbackFetch,
      }).pipe(Layer.buildWithScope(scope), Effect.orDie);

      const host = Context.get(services, SpaceHost);

      return {
        configure: host.configure,
        isProvisioned: () => host.isProvisioned,
        provisionWithPasskey: host.provisionWithPasskey,
        verifyPasskeyLogin: host.verifyPasskeyLogin,
        beginRecovery: host.beginRecovery,
        completeRecovery: host.completeRecovery,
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
        alarm: () => Effect.orDie(host.alarm),
      };
    }),
  ),
);
