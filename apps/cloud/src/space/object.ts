// The Durable Object around a space: bindings in, Effects out.

import * as Cloudflare from "@alchemy.run/cloudflare";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { type BaseRuntimeContext, RuntimeContext } from "alchemy/RuntimeContext";
import { Config, Context, Effect, Layer, Option, Result, Scope } from "effect";
import * as Arr from "effect/Array";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppError } from "manual/src/core/errors.ts";
import { parseAllowedOrigins } from "manual/src/mcp/eventEgress.ts";

import { DevPublicUrl, optionalConfig, PluginUrl } from "../config.ts";
import { Images } from "../images.ts";
import type { PdfPagesJob } from "manual/src/render/pdfPages.ts";
import { Renderer, type RenderJob } from "../renderer/contract.ts";
import type { SpaceId } from "../spaceId.ts";
import { Space } from "./contract.ts";
import { SpaceHost } from "./host.ts";
import { applied, spaceMigrations } from "./migrations.ts";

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

const destroyFailure = (cause: unknown) =>
  new AppError({ status: 503, code: "destroy_failed", message: "Could not delete space", cause });

const deleteAllSpaceR2Objects = (
  bucket: Cloudflare.R2.ReadWriteBucketClient,
  space: SpaceId,
): Effect.Effect<void, AppError, RuntimeContext> =>
  Effect.gen(function* () {
    const prefix = `spaces/${space}/`;
    let cursor: Option.Option<string> = Option.none();

    for (;;) {
      const currentCursor = cursor;

      const page = yield* bucket.list(
        Option.match(currentCursor, {
          onNone: () => ({ prefix }),
          onSome: (value) => ({ prefix, cursor: value }),
        }),
      );

      if (page.objects.length > 0) {
        const keys = Arr.map(page.objects, (object) => object.key);

        yield* bucket.delete(keys);
      }

      if (!page.truncated) break;

      cursor = Option.some(page.cursor);
    }
  }).pipe(Effect.mapError(destroyFailure));

const destroyDurableStorage = (
  storage: DurableObjectStorage,
  bucket: Cloudflare.R2.ReadWriteBucketClient,
  runtime: BaseRuntimeContext,
  space: SpaceId,
): Effect.Effect<void, AppError> =>
  Effect.gen(function* () {
    yield* deleteAllSpaceR2Objects(bucket, space).pipe(
      Effect.provideService(RuntimeContext, runtime),
    );

    yield* Effect.tryPromise({
      try: () => storage.deleteAlarm(),
      catch: destroyFailure,
    });

    yield* Effect.tryPromise({
      try: () => storage.deleteAll(),
      catch: destroyFailure,
    });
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
    pluginUrl: Effect.orDie(optionalConfig(PluginUrl, "MANUAL_PLUGIN_URL")),
    publicOrigin: Effect.orDie(optionalConfig(DevPublicUrl, "MANUAL_PUBLIC_URL")),
  },
  { concurrency: 1 },
);

export default Space.make(
  Effect.map(bindings, (bound) =>
    Effect.gen(function* () {
      const { env, images, migrations, origins, pluginUrl, publicOrigin, renderer, state } = bound;
      // The space outlives every event: its R2 calls run in the context it opened in.
      const runtime = yield* RuntimeContext;
      const scope = yield* Scope.make();
      const { storage } = state.raw;

      const services = yield* SpaceHost.layer({
        storage,
        migrations: yield* applied(migrations),
        alarm: storage,
        bucket: images,
        runtime,
        render: (job: RenderJob) =>
          renderer
            .render(job)
            .pipe(Effect.provideService(Cloudflare.Workers.WorkerEnvironment, env)),
        drawPdfPages: (job: PdfPagesJob) =>
          renderer
            .drawPdfPages(job)
            .pipe(Effect.provideService(Cloudflare.Workers.WorkerEnvironment, env)),
        destroyStorage: (space) => destroyDurableStorage(storage, images, runtime, space),
        eventOrigins: origins,
        pluginUrl,
        publicOrigin,
        waitUntil: (promise) => state.raw.waitUntil(promise),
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
        // A failed sweep dies, so that Cloudflare runs the alarm again.
        alarm: () => Effect.orDie(host.alarm),
      };
    }),
  ),
);
