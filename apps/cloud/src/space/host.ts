// One space: the same service as a local Manual (devices, MCP, documents), on a Durable Object's
// SQLite and R2, plus the workspace's passkey, recovery key and OAuth 2.1 authority. It starts
// only once an operator or an invite has provisioned it.
//
// Notes queue in the `deliveries` table, and nothing here wakes an agent: the space's connector, if it
// has one, works that queue from next to the agent's host (docs/CONNECTOR.md). MCP clients read the
// notes with or without it.

import {
  Clock,
  Context,
  Deferred,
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
import { ManualApi } from "manual/src/api/handler.ts";
import { ServiceLayer } from "manual/src/api/layer.ts";
import { errorResponse } from "manual/src/api/web.ts";
import { BlobStore, type R2BucketLike } from "manual/src/cloudflare/blobStore.ts";
import { armAlarm } from "manual/src/cloudflare/alarm.ts";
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
import { defaultSpaceSettings, type SpaceSettings } from "../settings.ts";
import { routedPairingCode, routedToken, type SpaceId } from "../spaceId.ts";
import {
  SpaceMissing,
  type BeginNewRecoveryKeyInput,
  type BeginRecoveryInput,
  type CompleteNewRecoveryKeyInput,
  type CompleteRecoveryInput,
  type ExchangeCodeInput,
  type ExchangeRefreshInput,
  type IssueAuthCodeInput,
  type PasskeyLoginInput,
  type ProvisionWithPasskeyInput,
  type RevokeTokenInput,
  type SpaceOperations,
} from "./contract.ts";
import {
  consumeRecoveryChallenge,
  exchangeOAuthCode,
  exchangeOAuthRefresh,
  finalizeRecoveryPasskey,
  findPasskeyByCredentialId,
  issueOAuthCode,
  readSessionInfo,
  recordPasskeySignIn,
  revokeBrowserSession,
  revokeGrantBySession,
  revokeOAuthToken,
  startRecoveryChallenge,
  storeInitialIdentity,
  unknownPasskey,
} from "./identity.ts";
import {
  consumeNewRecoveryKeyChallenge,
  finishNewRecoveryKey,
  startNewRecoveryKey,
} from "./newRecoveryKey.ts";
import { remoteRasterizerLayer } from "./rasterizer.ts";
import { refuse } from "./refusal.ts";
import { readSpace, writeSpace, writeSpaceWith, type StoredSpace } from "./settingsTable.ts";
import {
  buildAuthenticationOptions,
  buildRegistrationOptions,
  decodeAuthenticationCredentialId,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
  type VerifiedPasskeyRegistration,
} from "./webauthn.ts";

export interface SpacePorts {
  readonly storage: DurableObjectStorageLike;
  readonly alarm: AlarmLike;
  readonly bucket: R2BucketLike;
  readonly render: (job: RenderJob) => Promise<Uint8Array>;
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

  return ConnectorApi.layer(id).pipe(
    Layer.provideMerge(ConnectorFeed.layer),
    Layer.provideMerge(ServiceLayer),
    Layer.provideMerge(platform),
  );
};

const timedOut = () =>
  new AppError({ status: 503, code: "request_timeout", message: "The request took too long" });

/** A request of this space's, to the service that runs it. */
type Handle = (typeof ManualApi)["Service"]["handle"];

type RunningSpace = {
  readonly stored: StoredSpace;
  readonly services: Context.Context<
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
    | "provisionWithPasskey"
    | "verifyPasskeyLogin"
    | "beginRecovery"
    | "completeRecovery"
    | "beginNewRecoveryKey"
    | "completeNewRecoveryKey"
    | "inspectSession"
    | "revokeSession"
    | "revokeGrantBySession"
    | "issueAuthCode"
    | "exchangeAuthCode"
    | "exchangeRefreshToken"
    | "revokeOAuthToken"
    | "createAgentToken"
    | "createConnectorToken"
    | "revokeCredential"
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
    const provisioning = yield* Semaphore.make(1);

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

    const fetch = Effect.fn("Space.fetch")((request: Request) =>
      Effect.flatMap(
        ScopedRef.get(running),
        Option.match({
          onNone: () => refuse(request),
          onSome: ({ services }) =>
            Str.startsWith(CONNECTOR_PATH)(new URL(request.url).pathname)
              ? Context.get(services, ConnectorApi).handle(request)
              : serve(Context.get(services, ManualApi).handle, request),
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

    /**
     * The workspace and its first passkey are written in one transaction, after the services (and so
     * the tables) exist: interrupted at any point before it, there is still no workspace, and the
     * same invite creates it.
     */
    const createSpace = Effect.fnUntraced(function* (
      space: StoredSpace,
      passkey: VerifiedPasskeyRegistration,
    ) {
      const current = yield* ScopedRef.get(running);

      if (Option.isSome(current)) {
        return yield* new AppError({
          status: 409,
          code: "space_already_exists",
          message: "Workspace was already created with this invite",
        });
      }

      const identity = yield* Deferred.make<ReturnType<typeof storeInitialIdentity>>();
      const now = yield* Clock.currentTimeMillis;

      const created = Effect.gen(function* () {
        const opened = yield* open(space);
        const db = Context.get(opened.services, Database);

        const stored = yield* writeSpaceWith(ports.storage, db, space, () =>
          storeInitialIdentity(db, now, passkey),
        ).pipe(Effect.mapError(toAppError));

        yield* Deferred.succeed(identity, stored);

        return Option.some(opened);
      });

      yield* ScopedRef.set(running, created);

      return yield* Deferred.await(identity);
    });

    const provisionWithPasskey = Effect.fn("Space.provisionWithPasskey")(function* (
      input: ProvisionWithPasskeyInput,
    ) {
      const verified = yield* verifyPasskeyRegistration({
        credentialJson: input.credentialJson,
        expectedChallenge: input.challenge,
        expectedOrigin: input.expectedOrigin,
        expectedRPID: input.expectedRPID,
      });

      const space = { id: input.spaceId, settings: defaultSpaceSettings(input.label) };

      // One at a time: whoever comes second finds the workspace there.
      return yield* provisioning.withPermits(1)(createSpace(space, verified));
    });

    /** The stored passkey that answered `input.challenge`. */
    const verifiedPasskey = Effect.fnUntraced(function* (input: PasskeyLoginInput) {
      const current = yield* active;
      const db = Context.get(current.services, Database);
      const credId = decodeAuthenticationCredentialId(input.credentialJson);

      if (Option.isNone(credId)) {
        return yield* new AppError({
          status: 400,
          code: "invalid_passkey",
          message: "Malformed passkey assertion",
        });
      }

      const storedPasskey = yield* attempt(() => findPasskeyByCredentialId(db, credId.value));

      if (Option.isNone(storedPasskey)) return yield* unknownPasskey();

      const { newCounter } = yield* verifyPasskeyAuthentication({
        credentialJson: input.credentialJson,
        expectedChallenge: input.challenge,
        expectedOrigin: input.expectedOrigin,
        expectedRPID: input.expectedRPID,
        expectedSpaceId: current.stored.id,
        storedCredential: storedPasskey.value,
      });

      return { rowId: storedPasskey.value.rowId, newCounter };
    });

    const verifyPasskeyLogin = Effect.fn("Space.verifyPasskeyLogin")(function* (
      input: PasskeyLoginInput,
    ) {
      const { newCounter, rowId } = yield* verifiedPasskey(input);

      return yield* withDb((db, now) => recordPasskeySignIn(db, now, rowId, newCounter));
    });

    const beginNewRecoveryKey = Effect.fn("Space.beginNewRecoveryKey")(function* (
      input: BeginNewRecoveryKeyInput,
    ) {
      const { challenge, challengeId } = yield* withDb((db, now) =>
        startNewRecoveryKey(db, now, input.sessionSecret),
      );

      const options = yield* buildAuthenticationOptions({ rpID: input.expectedRPID, challenge });

      return { challengeId, options };
    });

    const completeNewRecoveryKey = Effect.fn("Space.completeNewRecoveryKey")(function* ({
      challengeId,
      sessionSecret,
      ...answer
    }: CompleteNewRecoveryKeyInput) {
      const challenge = yield* withDb((db, now) =>
        consumeNewRecoveryKeyChallenge(db, now, sessionSecret, challengeId),
      );

      const passkey = yield* verifiedPasskey({ ...answer, challenge });

      return yield* withDb((db, now) => finishNewRecoveryKey(db, now, sessionSecret, passkey));
    });

    const beginRecovery = Effect.fn("Space.beginRecovery")(function* (input: BeginRecoveryInput) {
      const current = yield* active;
      const db = Context.get(current.services, Database);
      const now = yield* Clock.currentTimeMillis;

      const started = yield* attempt(() => startRecoveryChallenge(db, now, input.recoveryKey));

      const options = yield* buildRegistrationOptions({
        rpID: input.expectedRPID,
        spaceId: current.stored.id,
        label: current.stored.settings.label,
        challenge: started.challenge,
        // A device that holds a passkey about to be removed must be able to replace it.
        excludeCredentialIds: input.removeOthers ? [] : started.excludeCredentialIds,
      });

      return {
        challengeId: started.challengeId,
        options,
        existingPasskeys: started.existingPasskeys,
        activeGrants: started.activeGrants,
      };
    });

    const completeRecovery = Effect.fn("Space.completeRecovery")(function* (
      input: CompleteRecoveryInput,
    ) {
      const current = yield* active;
      const db = Context.get(current.services, Database);
      const now = yield* Clock.currentTimeMillis;

      const challenge = yield* attempt(() =>
        consumeRecoveryChallenge(db, now, input.challengeId, input.recoveryKey),
      );

      const verified = yield* verifyPasskeyRegistration({
        credentialJson: input.credentialJson,
        expectedChallenge: challenge,
        expectedOrigin: input.expectedOrigin,
        expectedRPID: input.expectedRPID,
      });

      const finishNow = yield* Clock.currentTimeMillis;

      return yield* attempt(() =>
        finalizeRecoveryPasskey(db, finishNow, {
          recoveryKey: input.recoveryKey,
          passkey: verified,
          removeOthers: input.removeOthers,
        }),
      );
    });

    const inspectSession = Effect.fn("Space.inspectSession")((sessionSecret: string) =>
      withDb((db, now, space) =>
        Option.getOrNull(readSessionInfo(db, now, sessionSecret, space.settings.label)),
      ),
    );

    const revokeSession = Effect.fn("Space.revokeSession")((sessionSecret: string) =>
      withDb((db, now) => revokeBrowserSession(db, now, sessionSecret)),
    );

    const revokeGrantBySessionOp = Effect.fn("Space.revokeGrantBySession")(function* (
      sessionSecret: string,
      grantId: string,
    ) {
      const revoked = yield* withDb((db, now) =>
        revokeGrantBySession(db, now, sessionSecret, grantId),
      );

      if (revoked) yield* notifyInbox;

      return revoked;
    });

    const issueAuthCode = Effect.fn("Space.issueAuthCode")((input: IssueAuthCodeInput) =>
      withDb((db, now) => issueOAuthCode(db, now, input)),
    );

    const exchangeAuthCode = Effect.fn("Space.exchangeAuthCode")(function* (
      input: ExchangeCodeInput,
    ) {
      const outcome = yield* withDb((db, now) =>
        exchangeOAuthCode(db, now, {
          code: input.code,
          clientId: input.clientId,
          redirectUri: input.redirectUri,
          codeVerifier: input.codeVerifier,
          resource: Option.fromUndefinedOr(input.resource),
        }),
      );

      if (outcome.kind === "revoked_and_failed") {
        yield* notifyInbox;

        return yield* outcome.error;
      }

      return outcome.tokens;
    });

    const exchangeRefreshToken = Effect.fn("Space.exchangeRefreshToken")(function* (
      input: ExchangeRefreshInput,
    ) {
      const outcome = yield* withDb((db, now) =>
        exchangeOAuthRefresh(db, now, {
          refreshToken: input.refreshToken,
          clientId: input.clientId,
          resource: Option.fromUndefinedOr(input.resource),
          scope: Option.fromUndefinedOr(input.scope),
        }),
      );

      if (outcome.kind === "revoked_and_failed") {
        yield* notifyInbox;

        return yield* outcome.error;
      }

      return outcome.tokens;
    });

    const revokeOAuthTokenOp = Effect.fn("Space.revokeOAuthToken")(function* (
      input: RevokeTokenInput,
    ) {
      const revoked = yield* withDb((db, now) =>
        revokeOAuthToken(db, now, {
          token: input.token,
          clientId: Option.fromUndefinedOr(input.clientId),
        }),
      );

      if (revoked) yield* notifyInbox;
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
      provisionWithPasskey,
      verifyPasskeyLogin,
      beginRecovery,
      completeRecovery,
      beginNewRecoveryKey,
      completeNewRecoveryKey,
      inspectSession,
      revokeSession,
      revokeGrantBySession: revokeGrantBySessionOp,
      issueAuthCode,
      exchangeAuthCode,
      exchangeRefreshToken,
      revokeOAuthToken: revokeOAuthTokenOp,
      createPairingCode: withStore((store) => store.createPairingCode()),
      createAgentToken: (name: string) => withStore((store) => store.createAgentToken(name)),
      createConnectorToken: (name: string) => Effect.flatMap(feed, ({ issue }) => issue(name)),
      listCredentials,
      revokeCredential,
    };
  });

  static readonly layer = (ports: SpacePorts) => Layer.effect(this, this.make(ports));
}
