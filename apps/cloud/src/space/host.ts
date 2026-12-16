// One space: the same service as a local Manual (devices, MCP, documents), on a Durable Object's
// SQLite and R2. It starts only once an operator has configured it.
//
// Notes queue in the `deliveries` table, and nothing here wakes an agent: the space's connector, if it
// has one, works that queue from next to the agent's host (docs/CONNECTOR.md). MCP clients read the
// notes with or without it.

import { Context, Duration, Effect, Layer, Option, Result, ScopedRef, Semaphore } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { ConnectorApi } from "manual/src/api/connector.ts";
import { ManualApi } from "manual/src/api/handler.ts";
import { ServiceLayer } from "manual/src/api/layer.ts";
import { errorResponse, releaseUnread } from "manual/src/api/web.ts";
import { BlobStore, type R2BucketLike } from "manual/src/cloudflare/blobStore.ts";
import {
  durableObjectDatabaseLayer,
  type DurableObjectStorageLike,
} from "manual/src/cloudflare/durableObjectSql.ts";
import { R2Blobs, type AlarmLike } from "manual/src/cloudflare/r2Blobs.ts";
import { ManualConfig } from "manual/src/core/config.ts";
import { ConnectorFeed } from "manual/src/core/connectorFeed.ts";
import { DispatchSettings } from "manual/src/core/dispatcher.ts";
import { AppError, attempt, toAppError } from "manual/src/core/errors.ts";
import { NoHost, ThreadBinder, ThreadWaker } from "manual/src/core/host.ts";
import { Repository, type Store } from "manual/src/core/store.ts";
import { FileLinkRouter } from "manual/src/files/links.ts";
import type { WebhookFetch } from "manual/src/mcp/eventEgress.ts";
import { WebhookEvents } from "manual/src/mcp/events.ts";
import { Inbox } from "manual/src/mcp/inbox.ts";
import { CONNECTOR_PATH } from "manual/src/protocol/connector.ts";

import { imagePrefix } from "../images.ts";
import type { RenderJob } from "../renderer/contract.ts";
import type { SpaceSettings } from "../settings.ts";
import { routedToken, type SpaceId } from "../spaceId.ts";
import { SpaceMissing, type SpaceOperations } from "./contract.ts";
import { remoteRasterizerLayer } from "./rasterizer.ts";
import { readSpace, writeSpace, type StoredSpace } from "./settingsTable.ts";

export interface SpacePorts {
  readonly storage: DurableObjectStorageLike;
  readonly alarm: AlarmLike;
  readonly bucket: R2BucketLike;
  readonly render: (job: RenderJob) => Promise<Uint8Array>;
  readonly eventOrigins?: ReadonlySet<string>;
  readonly webhookFetch?: WebhookFetch;
}

/** No dispatcher runs: an interval of 0 leaves every delivery in the table. */
const PULL_ONLY = { intervalMs: 0, staleDispatchMs: 0 };

/**
 * Routes that hold an image, or several, in memory. One runs at a time: each may take tens of
 * megabytes of the isolate's 128. Everything else answers alongside.
 */
const HEAVY = /^\/mcp$|^\/v1\/device\/prompts$|\/(?:image|page)$|\.png$/u;

/** Past it the caller gives up too (the tablet after 30 s), and the next one must not wait. */
const HEAVY_TIMEOUT = Duration.seconds(60);

const serviceLayer = (ports: SpacePorts, { id, settings }: StoredSpace) => {
  const blobs = R2Blobs.blobsLayer({ prefix: imagePrefix(id), alarm: ports.alarm }).pipe(
    Layer.provide(BlobStore.layer(ports.bucket)),
    Layer.provideMerge(durableObjectDatabaseLayer(ports.storage)),
  );

  const config = {
    // No browser calls a space, so no page's origin is allowed.
    publicBaseUrl: Option.none(),
    projects: Arr.map(settings.projects, (project) => ({
      ...project,
      hostProject: Option.none(),
    })),
  };

  const events = WebhookEvents.layer({
    allowedOrigins: ports.eventOrigins ?? new Set<string>(),
    alarm: ports.alarm,
    webhookFetch: Option.fromUndefinedOr(ports.webhookFetch),
  }).pipe(Layer.provide(blobs));

  const platform = Layer.mergeAll(
    Layer.succeed(ManualConfig, config),
    Layer.succeed(DispatchSettings, PULL_ONLY),
    Layer.succeed(ThreadWaker, NoHost),
    Layer.succeed(ThreadBinder, NoHost),
    FileLinkRouter.layer((secret) => routedToken(secret, id)),
    remoteRasterizerLayer(ports.render),
    blobs,
    events,
  );

  return ConnectorApi.layer(id).pipe(
    Layer.provideMerge(ConnectorFeed.layer),
    Layer.provideMerge(ServiceLayer),
    Layer.provideMerge(platform),
  );
};

/** The same answers as an unknown credential gets: a space id can not be probed. */
const refusal = (request: Request) =>
  new URL(request.url).pathname === "/v1/pair"
    ? new AppError({
        status: 401,
        code: "invalid_pairing_code",
        message: "Pairing code is invalid, used or expired",
      })
    : new AppError({ status: 401, code: "unauthorized", message: "A valid token is required" });

const timedOut = () =>
  new AppError({ status: 503, code: "request_timeout", message: "The request took too long" });

/** A request of this space's, to the service that runs it. */
type Handle = (typeof ManualApi)["Service"]["handle"];

/**
 * The space this Durable Object is, running once it is configured. Its services live as long as the
 * layer's scope: the object in memory, not one event.
 */
export class SpaceHost extends Context.Service<
  SpaceHost,
  Pick<
    SpaceOperations,
    "configure" | "createAgentToken" | "createConnectorToken" | "revokeCredential"
  > & {
    readonly createPairingCode: ReturnType<SpaceOperations["createPairingCode"]>;
    readonly listCredentials: ReturnType<SpaceOperations["listCredentials"]>;
    /** Never fails: every error is an HTTP response. */
    readonly fetch: (request: Request) => Effect.Effect<Response>;
    readonly alarm: Effect.Effect<void, AppError>;
  }
>()("@manual/cloud/space/host/SpaceHost") {
  static readonly make = Effect.fn("SpaceHost.make")(function* (ports: SpacePorts) {
    const start = (space: Option.Option<StoredSpace>) =>
      Option.map(space, (stored) => serviceLayer(ports, stored)).pipe(
        Option.map(Layer.build),
        Effect.transposeOption,
      );

    const stored = yield* Effect.mapError(readSpace(ports.storage), toAppError);
    const running = yield* stored.pipe(start, ScopedRef.fromAcquire);
    const heavy = yield* Semaphore.make(1);

    const serve = (handle: Handle, request: Request) =>
      HEAVY.test(new URL(request.url).pathname)
        ? handle(request).pipe(
            Effect.timeoutOrElse({
              duration: HEAVY_TIMEOUT,
              orElse: () => Effect.fail(timedOut()),
            }),
            heavy.withPermits(1),
            Effect.catchCause((cause) => errorResponse(cause, request)),
          )
        : handle(request);

    const refuse = (request: Request) =>
      Effect.fail(refusal(request)).pipe(
        Effect.catchCause((cause) => errorResponse(cause, request)),
        Effect.ensuring(releaseUnread(request)),
      );

    const fetch = Effect.fn("Space.fetch")((request: Request) =>
      Effect.flatMap(
        ScopedRef.get(running),
        Option.match({
          onNone: () => refuse(request),
          onSome: (services) =>
            Str.startsWith(CONNECTOR_PATH)(new URL(request.url).pathname)
              ? Context.get(services, ConnectorApi).handle(request)
              : serve(Context.get(services, ManualApi).handle, request),
        }),
      ),
    );

    const services = Effect.flatMap(
      ScopedRef.get(running),
      Option.match({
        onNone: () => Effect.fail(SpaceMissing.make()),
        onSome: (context) => Effect.succeed(context),
      }),
    );

    const withStore = <A>(use: (store: Store) => A) =>
      Effect.flatMap(services, (context) => attempt(() => use(Context.get(context, Repository))));

    const feed = Effect.map(services, (context) => Context.get(context, ConnectorFeed));

    const listCredentials = Effect.gen(function* () {
      const own = yield* withStore((store) => store.listCredentials());
      const connectors = yield* Effect.flatMap(feed, ({ list }) => list);

      return Arr.filter([...own, ...connectors], ({ revokedAt }) => revokedAt === null);
    });

    const revokeCredential = Effect.fn("Space.revokeCredential")(function* (id: string) {
      const own = yield* withStore((store) => store.revokeCredential(id));

      if (!own) return yield* Effect.flatMap(feed, ({ revoke }) => revoke(id));

      // An event stream it has open ends now, not at its next sign of life.
      yield* Effect.flatMap(services, (context) => Context.get(context, Inbox).changed);

      return true;
    });

    const configure = Effect.fn("Space.configure")(function* (
      id: SpaceId,
      settings: SpaceSettings,
    ) {
      const space = { id, settings };

      yield* Effect.mapError(writeSpace(ports.storage, space), toAppError);
      yield* ScopedRef.set(running, start(Option.some(space)));
    });

    const alarm = Effect.flatMap(
      ScopedRef.get(running),
      Option.match({
        onNone: () => Effect.void,
        onSome: (context) =>
          Effect.gen(function* () {
            // Both jobs share the Durable Object alarm; neither may starve or block the other.
            const blobsResult = yield* Effect.result(Context.get(context, R2Blobs).sweep);
            const eventsResult = yield* Effect.result(Context.get(context, WebhookEvents).onAlarm);

            if (Result.isFailure(blobsResult)) return yield* blobsResult.failure;

            if (Result.isFailure(eventsResult)) return yield* eventsResult.failure;
          }),
      }),
    );

    return {
      fetch,
      alarm,
      configure,
      createPairingCode: withStore((store) => store.createPairingCode()),
      createAgentToken: (name: string) => withStore((store) => store.createAgentToken(name)),
      createConnectorToken: (name: string) => Effect.flatMap(feed, ({ issue }) => issue(name)),
      listCredentials,
      revokeCredential,
    };
  });

  static readonly layer = (ports: SpacePorts) => Layer.effect(this, this.make(ports));
}
