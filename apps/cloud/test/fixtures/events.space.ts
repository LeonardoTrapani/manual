// Test-only Space Durable Object for real workerd webhook tests: runs the exact production
// SpaceHost and egress validator, injecting only the HTTP transport to reach a local loopback
// receiver, and a storage failure when asked, without weakening production code or adding any
// deployment flag.

import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { Config, Context, Effect, FiberSet, Layer, Option, Result, Scope } from "effect";
import { FetchHttpClient, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Str from "effect/String";
import type { DurableObjectStorageLike } from "manual/src/cloudflare/durableObjectSql.ts";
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

/** Every statement containing it fails. Unset, storage is the Durable Object's own. */
const storageFault = Config.String("TEST_STORAGE_FAULT").pipe(Config.option, Effect.orDie);

const failingStorage = (
  storage: DurableObjectStorageLike,
  fault: Option.Option<string>,
): DurableObjectStorageLike => ({
  sql: {
    exec: (query, ...params) => {
      if (Option.exists(fault, (text) => Str.includes(text)(query))) {
        throw new Error("synthetic storage failure");
      }

      return storage.sql.exec(query, ...params);
    },
  },
  transactionSync: (closure) => storage.transactionSync(closure),
});

const bindings = Effect.all(
  {
    images: Effect.flatMap(Layer.build(Cloudflare.R2.ReadWriteBucketBinding), (binding) =>
      Effect.provideContext(Cloudflare.R2.ReadWriteBucket(Images), binding),
    ),
    renderer: Cloudflare.Workers.bindWorker(Renderer),
    state: Cloudflare.DurableObjectState,
    origins: eventOrigins,
    receiverUrl: receiverBase,
    fault: storageFault,
  },
  { concurrency: 1 },
);

export default Space.make(
  Effect.map(bindings, ({ fault, images, origins, receiverUrl, renderer, state }) =>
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
        storage: failingStorage(storage, fault),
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
        alarm: () => Effect.orDie(host.alarm),
      };
    }),
  ),
);
