// One space: the same service as a local Manual (devices, MCP, documents), on a Durable Object's
// SQLite and R2. It starts once an operator or a Google sign-up has provisioned it.
//
// Notes queue in the `deliveries` table, and nothing here wakes an agent: the space's connector, if it
// has one, works that queue from next to the agent's host (docs/CONNECTOR.md). MCP clients read the
// notes with or without it.

import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Result,
  ScopedRef,
  Semaphore,
} from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { ConnectorApi } from "manual/src/api/connector.ts";
import { AgentMcpApi, ManualApi } from "manual/src/api/handler.ts";
import { ServiceLayer } from "manual/src/api/layer.ts";
import { errorResponse, jsonResponse } from "manual/src/api/web.ts";
import { armAlarm } from "manual/src/cloudflare/alarm.ts";
import { BlobStore, type R2BucketLike } from "manual/src/cloudflare/blobStore.ts";
import {
  durableObjectDatabaseLayer,
  type DurableObjectStorageLike,
} from "manual/src/cloudflare/durableObjectSql.ts";
import {
  makeR2BlobsCoordination,
  R2Blobs,
  type AlarmLike,
  type R2BlobsCoordination,
} from "manual/src/cloudflare/r2Blobs.ts";
import { ManualConfig } from "manual/src/core/config.ts";
import { ConnectorFeed } from "manual/src/core/connectorFeed.ts";
import { Database, type Db } from "manual/src/core/db.ts";
import { DispatchSettings } from "manual/src/core/dispatcher.ts";
import { AppError, attempt, toAppError } from "manual/src/core/errors.ts";
import { NoHost, ThreadBinder, ThreadWaker } from "manual/src/core/host.ts";
import { Repository, type Store } from "manual/src/core/store.ts";
import { makeRestoreLease, RestoreLease, type RestoreLeaseState } from "manual/src/files/backup.ts";
import { FileLinkRouter } from "manual/src/files/links.ts";
import { ReviewPdfKeepAlive, ReviewPdfOptions } from "manual/src/files/reviewPdf.ts";
import type { WebhookFetch } from "manual/src/mcp/eventEgress.ts";
import { WebhookEvents } from "manual/src/mcp/events.ts";
import { Inbox } from "manual/src/mcp/inbox.ts";
import {
  SetupEnvironment,
  tabletReachableOrigin,
  tabletReachableUrl,
} from "manual/src/onboarding/mcp.ts";
import { CONNECTOR_PATH } from "manual/src/protocol/connector.ts";

import { imagePrefix } from "../images.ts";
import type { RenderJob } from "../renderer/contract.ts";
import type { SpaceSettings } from "../settings.ts";
import { routedPairingCode, routedToken, type SpaceId } from "../spaceId.ts";
import { INTERNAL_AGENT_HEADER, SpaceMissing, type SpaceOperations } from "./contract.ts";
import {
  ensureExternalOAuthGrant,
  touchActiveExternalOAuthGrant,
  type ExternalOAuthGrantInput,
} from "./externalGrants.ts";
import { remoteRasterizerLayer } from "./rasterizer.ts";
import { refuse } from "./refusal.ts";
import { readSpace, writeSpace, type StoredSpace } from "./settingsTable.ts";

export interface SpacePorts {
  readonly storage: DurableObjectStorageLike;
  readonly alarm: AlarmLike;
  readonly bucket: R2BucketLike;
  readonly render: (job: RenderJob) => Promise<Uint8Array>;
  readonly destroyStorage?: (space: SpaceId) => Effect.Effect<void, AppError>;
  readonly eventOrigins?: ReadonlySet<string>;
  readonly webhookFetch?: WebhookFetch;
  readonly pluginUrl?: Option.Option<string>;
  readonly publicOrigin?: Option.Option<string>;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/** No dispatcher runs: an interval of 0 leaves every delivery in the table. */
const PULL_ONLY = { intervalMs: 0, staleDispatchMs: 0 };

/**
 * Routes that hold an image, or several, in memory. One runs at a time: each may take tens of
 * megabytes of the isolate's 128. Everything else answers alongside. File links (`/v1/files/`) stay
 * out: their downloads follow the client's pace and hold about one entry, and their restores one
 * entry and one at a time, so a slow transfer must not hold this permit or meet its timeout.
 */
const HEAVY = /^\/mcp$|^\/v1\/device\/prompts$|\/(?:image|page|pages\/\d+|review\.pdf)$|\.png$/u;

const REVIEW_META = /\/revisions\/(?:\d+|latest)\/review$/u;

/** Past it the caller gives up too (the tablet after 30 s), and the next one must not wait. */
const HEAVY_TIMEOUT = Duration.seconds(60);

/** Long plans can take over a minute to prepare; matches the plugin's review-file timeout. */
const REVIEW_META_TIMEOUT = Duration.seconds(120);

interface SharedSpaceState {
  readonly restoreLease: RestoreLeaseState;
  readonly blobCoordination: R2BlobsCoordination;
}

const serviceLayer = (
  ports: SpacePorts,
  { id, settings }: StoredSpace,
  shared: SharedSpaceState,
) => {
  const blobs = R2Blobs.blobsLayer({
    prefix: imagePrefix(id),
    alarm: ports.alarm,
    coordination: shared.blobCoordination,
  }).pipe(
    Layer.provide(BlobStore.layer(ports.bucket)),
    Layer.provideMerge(durableObjectDatabaseLayer(ports.storage)),
  );

  const config = {
    // No browser calls a space directly, so no page's origin is allowed.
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

  const keepAlive =
    ports.waitUntil === undefined
      ? Layer.empty
      : Layer.succeed(ReviewPdfKeepAlive, { waitUntil: ports.waitUntil });

  const platform = Layer.mergeAll(
    Layer.succeed(ManualConfig, config),
    Layer.succeed(DispatchSettings, PULL_ONLY),
    Layer.succeed(ThreadWaker, NoHost),
    Layer.succeed(ThreadBinder, NoHost),
    Layer.succeed(RestoreLease, shared.restoreLease),
    FileLinkRouter.layer((secret) => routedToken(secret, id)),
    SetupEnvironment.layer({
      workspaceName: Option.some(settings.label),
      pluginUrl: Option.flatMap(ports.pluginUrl ?? Option.none(), tabletReachableUrl),
      tabletOrigin: (requestOrigin) =>
        Option.flatMap(
          Option.orElse(ports.publicOrigin ?? Option.none(), () => Option.some(requestOrigin)),
          tabletReachableOrigin,
        ),
      formatPairingCode: (code) => routedPairingCode(code, id),
    }),
    remoteRasterizerLayer(ports.render),
    blobs,
    events,
    keepAlive,
    // One plan at a time per space: the Durable Object isolate has a 128 MB memory limit.
    Layer.succeed(ReviewPdfOptions, { maxConcurrentMeasurements: 1 }),
  );

  return Layer.mergeAll(ConnectorApi.layer(id), AgentMcpApi.layer).pipe(
    Layer.provideMerge(ConnectorFeed.layer),
    Layer.provideMerge(ServiceLayer),
    Layer.provideMerge(platform),
  );
};

const timedOut = () =>
  new AppError({ status: 503, code: "request_timeout", message: "The request took too long" });

/** A request of this space's, to the service that runs it. */
type Handle = (request: Request) => Effect.Effect<Response>;

type RunningSpace = {
  readonly stored: StoredSpace;
  readonly services: Context.Context<
    | AgentMcpApi
    | ConnectorApi
    | ConnectorFeed
    | ManualApi
    | Repository
    | Inbox
    | WebhookEvents
    | R2Blobs
    | Database
  >;
};

/**
 * The space this Durable Object is, running once it is configured. Its services live as long as the
 * layer's scope: the object in memory, not one event.
 */
export class SpaceHost extends Context.Service<
  SpaceHost,
  Pick<
    SpaceOperations,
    | "configure"
    | "ensureOAuthGrant"
    | "createAgentToken"
    | "createConnectorToken"
    | "revokeCredential"
    | "destroy"
  > & {
    readonly isProvisioned: ReturnType<SpaceOperations["isProvisioned"]>;
    readonly createPairingCode: ReturnType<SpaceOperations["createPairingCode"]>;
    readonly listCredentials: ReturnType<SpaceOperations["listCredentials"]>;
    /** Never fails: every error is an HTTP response. */
    readonly fetch: (request: Request) => Effect.Effect<Response>;
    readonly alarm: Effect.Effect<void, AppError>;
  }
>()("@manual/cloud/space/host/SpaceHost") {
  static readonly make = Effect.fn("SpaceHost.make")(function* (ports: SpacePorts) {
    const shared: SharedSpaceState = {
      restoreLease: makeRestoreLease(),
      blobCoordination: makeR2BlobsCoordination(),
    };

    const open = (stored: StoredSpace) =>
      Effect.map(Layer.build(serviceLayer(ports, stored, shared)), (services): RunningSpace => ({
        stored,
        services,
      }));

    const start = (space: Option.Option<StoredSpace>) =>
      Effect.transposeOption(Option.map(space, open));

    const stored = yield* Effect.mapError(readSpace(ports.storage), toAppError);
    const running = yield* stored.pipe(start, ScopedRef.fromAcquire);
    const heavy = yield* Semaphore.make(1);

    const serve = (handle: Handle, request: Request) => {
      const pathname = new URL(request.url).pathname;

      if (REVIEW_META.test(pathname)) {
        return handle(request).pipe(
          Effect.timeoutOrElse({
            duration: REVIEW_META_TIMEOUT,
            orElse: () => Effect.fail(timedOut()),
          }),
          Effect.catchCause((cause) => errorResponse(cause, request)),
        );
      }

      return HEAVY.test(pathname)
        ? handle(request).pipe(
            Effect.timeoutOrElse({
              duration: HEAVY_TIMEOUT,
              orElse: () => Effect.fail(timedOut()),
            }),
            heavy.withPermits(1),
            Effect.catchCause((cause) => errorResponse(cause, request)),
          )
        : handle(request);
    };

    const handleAuthenticatedMcp = (
      services: RunningSpace["services"],
      request: Request,
      agentId: string,
    ) =>
      Effect.gen(function* () {
        const db = Context.get(services, Database);
        const now = yield* Clock.currentTimeMillis;
        const activeGrant = yield* attempt(() => touchActiveExternalOAuthGrant(db, now, agentId));

        if (!activeGrant) {
          return yield* jsonResponse(
            { error: { code: "unauthorized", message: "A valid agent token is required" } },
            401,
          );
        }

        const api = Context.get(services, AgentMcpApi);

        return yield* serve((req) => api.handle(req, agentId), request);
      }).pipe(Effect.catchCause((cause) => errorResponse(cause, request)));

    const fetch = Effect.fn("Space.fetch")((request: Request) =>
      Effect.flatMap(
        ScopedRef.get(running),
        Option.match({
          onNone: () => refuse(request),
          onSome: ({ services }) => {
            const { pathname } = new URL(request.url);

            if (Str.startsWith(CONNECTOR_PATH)(pathname)) {
              return Context.get(services, ConnectorApi).handle(request);
            }

            const externalAgent = Option.filter(
              Option.fromNullOr(request.headers.get(INTERNAL_AGENT_HEADER)),
              (value) => value.length > 0 && request.headers.get("authorization") === null,
            );

            if (pathname === "/mcp" && Option.isSome(externalAgent)) {
              return handleAuthenticatedMcp(services, request, externalAgent.value);
            }

            return serve(Context.get(services, ManualApi).handle, request);
          },
        }),
      ),
    );

    const active = Effect.flatMap(
      ScopedRef.get(running),
      Option.match({
        onNone: () => Effect.fail(SpaceMissing.make()),
        onSome: (space) => Effect.succeed(space),
      }),
    );

    const withStore = <A>(use: (store: Store) => A) =>
      Effect.flatMap(active, ({ services }) =>
        attempt(() => use(Context.get(services, Repository))),
      );

    const withDb = <A>(use: (db: Db, now: number, space: StoredSpace) => A) =>
      Effect.gen(function* () {
        const current = yield* active;
        const now = yield* Clock.currentTimeMillis;

        return yield* attempt(() =>
          use(Context.get(current.services, Database), now, current.stored),
        );
      });

    const notifyInbox = Effect.flatMap(
      active,
      ({ services }) => Context.get(services, Inbox).changed,
    );

    const feed = Effect.map(active, ({ services }) => Context.get(services, ConnectorFeed));

    const listCredentials = Effect.gen(function* () {
      const own = yield* withStore((store) => store.listCredentials());
      const connectors = yield* Effect.flatMap(feed, ({ list }) => list);

      return Arr.filter([...own, ...connectors], ({ revokedAt }) => revokedAt === null);
    });

    const revokeCredential = Effect.fn("Space.revokeCredential")(function* (id: string) {
      const own = yield* withStore((store) => store.revokeCredential(id));

      if (!own) return yield* Effect.flatMap(feed, ({ revoke }) => revoke(id));

      // An event stream it has open ends now, not at its next sign of life.
      yield* notifyInbox;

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

    const isProvisioned = Effect.map(ScopedRef.get(running), Option.isSome);

    const ensureOAuthGrant = Effect.fn("Space.ensureOAuthGrant")((input: ExternalOAuthGrantInput) =>
      withDb((db, now) => ensureExternalOAuthGrant(db, now, input)),
    );

    const destroy = Effect.fn("Space.destroy")(function* (space: SpaceId) {
      yield* ScopedRef.set(running, Effect.succeed(Option.none<RunningSpace>()));

      if (ports.destroyStorage !== undefined) {
        yield* ports.destroyStorage(space);
      }
    });

    const alarm = Effect.flatMap(
      ScopedRef.get(running),
      Option.match({
        onNone: () => Effect.void,
        onSome: ({ services }) =>
          Effect.gen(function* () {
            const { reviews } = Context.get(services, Repository);

            // These jobs share the Durable Object alarm; none may starve or block another. Expired
            // reviews come first: the sweep then deletes their images.
            const expired = yield* Effect.result(attempt(reviews.expireStale));
            const blobsResult = yield* Effect.result(Context.get(services, R2Blobs).sweep);
            const eventsResult = yield* Effect.result(Context.get(services, WebhookEvents).onAlarm);

            const nextExpiry = yield* Effect.result(
              Effect.flatMap(
                attempt(reviews.nextExpiry),
                Option.match({
                  onNone: () => Effect.void,
                  onSome: (at) => armAlarm(ports.alarm, at),
                }),
              ),
            );

            if (Result.isFailure(expired)) return yield* expired.failure;

            if (Result.isFailure(nextExpiry)) return yield* nextExpiry.failure;

            if (Result.isFailure(blobsResult)) return yield* blobsResult.failure;

            if (Result.isFailure(eventsResult)) return yield* eventsResult.failure;
          }),
      }),
    );

    return {
      fetch,
      alarm,
      configure,
      isProvisioned,
      ensureOAuthGrant,
      createPairingCode: withStore((store) => store.createPairingCode()),
      createAgentToken: (name: string) => withStore((store) => store.createAgentToken(name)),
      createConnectorToken: (name: string) => Effect.flatMap(feed, ({ issue }) => issue(name)),
      listCredentials,
      revokeCredential,
      destroy,
    };
  });

  static readonly layer = (ports: SpacePorts) => Layer.effect(this, this.make(ports));
}
