// Test-only Space Durable Object for real workerd webhook tests: runs the exact production
// SpaceHost and egress validator, injecting only the HTTP transport to reach a local loopback
// receiver, and a storage failure when asked, without weakening production code or adding any
// deployment flag.

import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Config, Context, Effect, Layer, Option, Result, Scope } from "effect";
import { FetchHttpClient, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Str from "effect/String";
import { AppError } from "manual/src/core/errors.ts";
import type { SpaceSql, SqlBinding, SqlRow } from "manual/src/core/sql.ts";
import { parseAllowedOrigins, type WebhookFetch } from "manual/src/mcp/eventEgress.ts";

import { Images } from "../../src/images.ts";
import { Renderer, type RenderJob } from "../../src/renderer/contract.ts";
import { Space } from "../../src/space/contract.ts";
import { SpaceHost } from "../../src/space/host.ts";
import { applied, spaceMigrations } from "../../src/space/migrations.ts";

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

const failingStorage = (storage: SpaceSql, fault: Option.Option<string>): SpaceSql => ({
  sql: {
    exec: <T extends SqlRow>(query: string, ...params: ReadonlyArray<SqlBinding>) => {
      if (Option.exists(fault, (text) => Str.includes(text)(query))) {
        throw new Error("synthetic storage failure");
      }

      return storage.sql.exec<T>(query, ...params);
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
    // The renderer's stub finds its service binding in this record at each call, which its type
    // does not say (Alchemy's bindWorker): its calls are given it, as Alchemy's bucket binding does.
    env: Cloudflare.Workers.WorkerEnvironment,
    state: Cloudflare.DurableObjectState,
    migrations: spaceMigrations,
    origins: eventOrigins,
    receiverUrl: receiverBase,
    fault: storageFault,
  },
  { concurrency: 1 },
);

export default Space.make(
  Effect.map(bindings, (bound) =>
    Effect.gen(function* () {
      const { env, fault, images, migrations, origins, receiverUrl, renderer, state } = bound;
      const runtime = yield* RuntimeContext;
      const baseFetch = yield* FetchHttpClient.Fetch;
      const scope = yield* Scope.make();
      const { storage } = state.raw;

      const loopbackFetch: WebhookFetch = (validatedUrl, init) => {
        const parsed = new URL(validatedUrl);
        const mapped = `${receiverUrl}${parsed.pathname}${parsed.search}`;

        return baseFetch(mapped, init);
      };

      const services = yield* SpaceHost.layer({
        storage: failingStorage(storage, fault),
        migrations: yield* applied(migrations),
        alarm: storage,
        bucket: images,
        runtime,
        render: (job: RenderJob) =>
          renderer
            .render(job)
            .pipe(Effect.provideService(Cloudflare.Workers.WorkerEnvironment, env)),
        eventOrigins: origins,
        webhookFetch: loopbackFetch,
      }).pipe(Layer.buildWithScope(scope), Effect.orDie);

      const host = Context.get(services, SpaceHost);

      return {
        configure: host.configure,
        isProvisioned: () => host.isProvisioned,
        ensureOAuthGrant: host.ensureOAuthGrant,
        createPairingCode: () => host.createPairingCode,
        createAgentToken: host.createAgentToken,
        listCredentials: () => host.listCredentials,
        revokeCredential: host.revokeCredential,
        destroy: host.destroy,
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
