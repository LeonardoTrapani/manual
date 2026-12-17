// Thin Better Auth + Cloudflare D1 + MCP OAuth 2.1 boundary module.
//
// Isolates Better Auth's Promise/null callbacks and D1 SQL queries behind an Effect `AuthService`,
// keeping Gateway, AuthPages, Operator and unit tests pure Effect.

import { BetterAuth } from "@alchemy.run/better-auth";
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { D1Database } from "@cloudflare/workers-types";
import { mcp, requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { RuntimeContext } from "alchemy";
import { APIError } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import {
  Clock,
  Config,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { AppError } from "manual/src/core/errors.ts";
import { randomBase64Url, sha256 } from "manual/src/core/ids.ts";

import { AuthDb } from "../authDb.ts";
import {
  BetterAuthSecret,
  DCR_RATE_LIMIT_NAMESPACE,
  AUTH_CLEANUP_BATCH,
  AUTH_CLEANUP_CRON,
  DEFAULT_DCR_CLEANUP_TTL_MS,
  DEFAULT_DCR_RATE_LIMIT,
  DEFAULT_MAX_SIGNUPS,
  DevPublicUrl,
  LOOPBACK_HOSTS,
  NonEmptySecret,
  NonNegativeIntEnv,
  optionalConfig,
  PositiveIntEnv,
  SIGNUP_SLOT_GRACE_MS,
} from "../config.ts";
import type { ExternalOAuthGrantInput } from "../space/externalGrants.ts";
import { SpaceId } from "../spaceId.ts";
import { revokeInOrder } from "./grantRevocation.ts";
import { installMockGoogleFetch } from "./mockGoogle.ts";

const MANUAL_FULL_MESSAGE = "Manual is full for now";

const DCR_PATH = "/api/auth/oauth2/register";

const GOOGLE_CALLBACK_PATH = "/api/auth/callback/google";

/**
 * Better Auth routes nobody outside this Worker may call. `/signin/google` starts Google sign-in
 * through `sign-in/social` itself, with exactly the scopes below; called directly, it would take a
 * client's extra `scopes` or a raw Google ID token.
 */
const INTERNAL_ONLY_PATHS: ReadonlySet<string> = new Set(["/api/auth/sign-in/social"]);

/** The scopes the Google OAuth client is configured for, and the only ones Manual asks for. */
const GOOGLE_SCOPES: ReadonlyArray<string> = ["openid", "email", "profile"];

/** Cloudflare Rate Limit bindings count over 10 or 60 seconds. */
const DCR_RATE_LIMIT_PERIOD_SECONDS = 60;

interface AuthSession {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly image: Option.Option<string>;
}

export interface ActiveAgentGrant {
  readonly consentId: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly scopes: string;
}

interface ConsentRow {
  readonly id: string;
  readonly client_id: string;
  readonly scopes: string;
  readonly client_name: string;
}

/** Revokes the Space Durable Object's shadow grant for a consent. */
type ShadowRevoker = (grant: ExternalOAuthGrantInput) => Effect.Effect<void, AppError>;

interface OAuthClientInfo {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUris: ReadonlyArray<string>;
}

type UserSpaceOutcome =
  | { readonly kind: "ready"; readonly spaceId: SpaceId; readonly created: boolean }
  | { readonly kind: "full"; readonly limit: number };

type McpAuthOutcome =
  | {
      readonly kind: "authorized";
      readonly userId: string;
      readonly userName: string;
      readonly spaceId: SpaceId;
      readonly grant: ActiveAgentGrant;
    }
  | { readonly kind: "challenge"; readonly response: Response };

export interface AuthGateway {
  readonly handleAuth: (request: Request) => Effect.Effect<Response, AppError>;
  readonly getSession: (request: Request) => Effect.Effect<Option.Option<AuthSession>, AppError>;
  readonly startGoogleSignIn: (
    request: Request,
    oauthQuery: Option.Option<string>,
    callbackUrl: string,
  ) => Effect.Effect<Response, AppError>;
  readonly signOut: (request: Request, redirectTo: string) => Effect.Effect<Response, AppError>;
  readonly verifyOAuthQuery: (rawQuery: string) => Effect.Effect<boolean, AppError>;
  readonly lookupOAuthClient: (
    clientId: string,
  ) => Effect.Effect<Option.Option<OAuthClientInfo>, AppError>;
  readonly submitConsent: (
    request: Request,
    oauthQuery: string,
    accept: boolean,
  ) => Effect.Effect<
    { readonly redirectUrl: string; readonly grant: Option.Option<ActiveAgentGrant> },
    AppError
  >;
  readonly verifyMcpRequest: (request: Request) => Effect.Effect<McpAuthOutcome, AppError>;
  readonly lookupUserSpace: (userId: string) => Effect.Effect<Option.Option<SpaceId>, AppError>;
  readonly ensureUserSpace: (
    userId: string,
    allocateSpace: Effect.Effect<SpaceId, AppError>,
    releaseSpace: (space: SpaceId) => Effect.Effect<void, AppError>,
  ) => Effect.Effect<UserSpaceOutcome, AppError>;
  readonly listUserGrants: (
    userId: string,
  ) => Effect.Effect<ReadonlyArray<ActiveAgentGrant>, AppError>;
  /** Revokes a consent: `revokeShadow` first (it must be idempotent), then D1's rows. */
  readonly revokeUserGrant: (
    userId: string,
    consentId: string,
    revokeShadow: ShadowRevoker,
  ) => Effect.Effect<Option.Option<string>, AppError>;
  readonly revokeGrantBySpace: (
    spaceId: SpaceId,
    consentId: string,
    revokeShadow: ShadowRevoker,
  ) => Effect.Effect<boolean, AppError>;
  readonly deleteUserForSpace: (spaceId: SpaceId) => Effect.Effect<boolean, AppError>;
  readonly deleteUserById: (userId: string) => Effect.Effect<void, AppError>;
}

export class AuthService extends Context.Service<AuthService, AuthGateway>()(
  "@manual/cloud/gateway/betterAuth/AuthService",
) {}

const authFailure = (message: string) => (cause: unknown) =>
  new AppError({ status: 500, code: "auth_error", message, cause });

const JsonString = Schema.fromJsonString(Schema.Json);

const encodeJson = (value: Schema.Json) =>
  Schema.encodeEffect(JsonString)(value).pipe(Effect.mapError(authFailure("JSON encoding failed")));

const RedirectPayload = Schema.Struct({
  url: Schema.String,
}).pipe(Schema.fromJsonString);

const StringArrayJson = Schema.Array(Schema.String).pipe(Schema.fromJsonString);

const McpClaims = Schema.Struct({
  sub: Schema.optional(Schema.String),
  azp: Schema.optional(Schema.String),
  client_id: Schema.optional(Schema.String),
  iat: Schema.optional(Schema.Finite),
});

/**
 * Whether a token was issued under the consent on record, not an earlier one since revoked: JWT
 * `iat` has whole seconds, so it must be no earlier than the consent's creation second. Only a
 * token issued in the same second the consent was re-created could pass; a missing `iat` or an
 * unreadable creation time fails closed.
 */
const issuedUnderConsent = (iat: Option.Option<number>, consentCreatedAt: string | number) =>
  Option.exists(iat, (issued) =>
    Option.exists(
      DateTime.make(consentCreatedAt),
      (created) => issued >= Math.floor(DateTime.toEpochMillis(created) / 1000),
    ),
  );

type McpClaimsValue = typeof McpClaims.Type;

type VerifiedMcpExtraction =
  | { readonly kind: "claims"; readonly claims: McpClaimsValue }
  | { readonly kind: "challenge"; readonly response: Response };

const extractVerifiedMcpClaims = (
  authInstance: Parameters<typeof requireMcpAuth>[0],
  resourceUrl: string,
  request: Request,
): Promise<VerifiedMcpExtraction> => {
  let captured: Option.Option<McpClaimsValue> = Option.none();

  const protectedHandler = requireMcpAuth(
    authInstance,
    (_req, claims) => {
      captured = Schema.decodeOption(McpClaims)(claims);

      return Promise.resolve(new Response(null, { status: 204 }));
    },
    {
      resource: resourceUrl,
      requiredScopes: ["manual"],
      challengeScopes: ["manual", "offline_access"],
    },
  );

  return protectedHandler(request).then((response) =>
    Option.match(captured, {
      onNone: (): VerifiedMcpExtraction => ({ kind: "challenge", response }),
      onSome: (claims): VerifiedMcpExtraction => ({ kind: "claims", claims }),
    }),
  );
};

const isLoopbackOrigin = (origin: string): boolean => {
  if (!URL.canParse(origin)) return false;

  const url = new URL(origin);

  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
};

const d1Try = <A>(message: string, run: () => Promise<A>): Effect.Effect<A, AppError> =>
  Effect.tryPromise({ try: run, catch: authFailure(message) });

// ------------------------------------------------------------------ D1 queries

/**
 * The D1 binding, for the sign-up slot reservation in `databaseHooks.user.create.before`, which Better Auth
 * calls outside any Effect. Every request of an isolate sees the same binding, so each request
 * setting it again changes nothing.
 */
let signupDb: Option.Option<D1Database> = Option.none();

/** Who registers a client, by the address Cloudflare saw: one bucket for all when it is absent. */
const clientAddressKey = (request: Request): string => {
  const address = Str.trim(request.headers.get("cf-connecting-ip") ?? "");

  return sha256(address === "" ? "unknown" : address);
};

/** `user_spaces.space_id` of a slot reserved at sign-up whose workspace is not allocated yet. */
const PENDING_SPACE_PREFIX = "pending:";

/**
 * Takes a sign-up slot for a user about to be created, in one statement so concurrent sign-ups
 * cannot overshoot the cap: true if taken, false if the cap is full.
 */
const reserveSignupSlot = (
  db: D1Database,
  userId: string,
  nowMs: number,
  maxSignups: number,
): Promise<boolean> =>
  db
    .prepare(
      `INSERT OR IGNORE INTO user_spaces (user_id, space_id, created_at)
       SELECT ?1, ?2 || ?1, ?3
        WHERE (SELECT COUNT(*) FROM user_spaces) < ?4`,
    )
    .bind(userId, PENDING_SPACE_PREFIX, nowMs, maxSignups)
    .run()
    .then((res) => Number(res.meta.changes ?? 0) > 0);

/**
 * Frees sign-up slots whose user row never came (its insert failed after the reservation), once
 * they are older than the grace period. Only pending slots: a mapping to a real workspace stays.
 */
const cleanupOrphanSignupSlots = (db: D1Database, nowMs: number): Effect.Effect<void, AppError> =>
  Effect.asVoid(
    d1Try("Orphan sign-up slot cleanup failed", () =>
      db
        .prepare(
          `DELETE FROM user_spaces
            WHERE user_id IN (
              SELECT us.user_id FROM user_spaces us
               WHERE us.created_at <= ?
                 AND substr(us.space_id, 1, ?) = ?
                 AND NOT EXISTS (SELECT 1 FROM user u WHERE u.id = us.user_id)
               LIMIT ?)`,
        )
        .bind(
          nowMs - SIGNUP_SLOT_GRACE_MS,
          PENDING_SPACE_PREFIX.length,
          PENDING_SPACE_PREFIX,
          AUTH_CLEANUP_BATCH,
        )
        .run(),
    ),
  );

/**
 * Deletes dynamically registered clients past their TTL that hold no consent and no tokens, signed-in
 * owner or not. DCR is the only way clients get created (every other client endpoint is
 * disabled), so these are exactly the abandoned registrations. Each run deletes a bounded batch.
 */
const cleanupStaleDcrClients = (
  db: D1Database,
  ttlMs: number,
  nowMs: number,
): Effect.Effect<number, AppError> =>
  Effect.gen(function* () {
    const cutoffIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs - ttlMs));

    const deleted = yield* d1Try("Stale DCR client cleanup failed", () =>
      db
        .prepare(
          `DELETE FROM oauthClient
            WHERE clientId IN (
              SELECT cl.clientId FROM oauthClient cl
               WHERE cl.createdAt <= ?
                 AND NOT EXISTS (SELECT 1 FROM oauthConsent c WHERE c.clientId = cl.clientId)
                 AND NOT EXISTS (SELECT 1 FROM oauthRefreshToken r WHERE r.clientId = cl.clientId)
                 AND NOT EXISTS (SELECT 1 FROM oauthAccessToken a WHERE a.clientId = cl.clientId)
               LIMIT ?)`,
        )
        .bind(cutoffIso, AUTH_CLEANUP_BATCH)
        .run(),
    );

    yield* d1Try("Stale DCR resource cleanup failed", () =>
      db
        .prepare(
          `DELETE FROM oauthClientResource
            WHERE rowid IN (
              SELECT r.rowid FROM oauthClientResource r
               WHERE NOT EXISTS (SELECT 1 FROM oauthClient c WHERE c.clientId = r.clientId)
               LIMIT ?)`,
        )
        .bind(AUTH_CLEANUP_BATCH)
        .run(),
    );

    return Number(deleted.meta.changes ?? 0);
  });

const lookupActiveConsentRow = (
  db: D1Database,
  userId: string,
  clientId: string,
): Effect.Effect<Option.Option<ActiveAgentGrant>, AppError> =>
  Effect.gen(function* () {
    const row = yield* d1Try("Active consent lookup failed", () =>
      db
        .prepare(
          `SELECT c.id AS consent_id,
                  c.clientId AS client_id,
                  c.scopes AS scopes,
                  COALESCE(cl.name, c.clientId) AS client_name
             FROM oauthConsent c
             JOIN oauthClient cl ON cl.clientId = c.clientId
            WHERE c.userId = ? AND c.clientId = ?
            LIMIT 1`,
        )
        .bind(userId, clientId)
        .first<{
          readonly consent_id: string;
          readonly client_id: string;
          readonly scopes: string;
          readonly client_name: string;
        }>(),
    );

    if (row === null) return Option.none();

    return Option.some({
      consentId: row.consent_id,
      clientId: row.client_id,
      clientName: row.client_name,
      scopes: row.scopes,
    });
  });

const lookupSpaceForUser = (
  db: D1Database,
  userId: string,
): Effect.Effect<Option.Option<SpaceId>, AppError> =>
  Effect.gen(function* () {
    const row = yield* d1Try("User space lookup failed", () =>
      db
        .prepare("SELECT space_id FROM user_spaces WHERE user_id = ?")
        .bind(userId)
        .first<{ readonly space_id: string }>(),
    );

    if (row === null) return Option.none();

    return Schema.decodeOption(SpaceId)(row.space_id);
  });

/** One D1 batch (a transaction): the user, their sessions, account, consents, tokens and mapping. */
const deleteBetterAuthUserRows = (db: D1Database, userId: string): Effect.Effect<void, AppError> =>
  d1Try("Could not delete Better Auth user rows", () =>
    db.batch([
      db.prepare("DELETE FROM oauthAccessToken WHERE userId = ?").bind(userId),
      db.prepare("DELETE FROM oauthRefreshToken WHERE userId = ?").bind(userId),
      db.prepare("DELETE FROM oauthConsent WHERE userId = ?").bind(userId),
      db
        .prepare(
          `DELETE FROM oauthClientResource
            WHERE clientId IN (SELECT clientId FROM oauthClient WHERE userId = ?)`,
        )
        .bind(userId),
      db.prepare("DELETE FROM oauthClient WHERE userId = ?").bind(userId),
      db.prepare("DELETE FROM session WHERE userId = ?").bind(userId),
      db.prepare("DELETE FROM account WHERE userId = ?").bind(userId),
      db.prepare("DELETE FROM user WHERE id = ?").bind(userId),
      db.prepare("DELETE FROM user_spaces WHERE user_id = ?").bind(userId),
    ]),
  ).pipe(Effect.asVoid);

const parseRedirectUris = (raw: string): ReadonlyArray<string> =>
  Option.getOrElse(Schema.decodeOption(StringArrayJson)(raw), () =>
    Arr.filter(Str.split(",")(raw), (value) => value.length > 0),
  );

/** Keeps none of Google's tokens, nor the scope string Google granted with them. */
const stripAccountTokens = <T extends Record<string, unknown>>(account: T) =>
  Promise.resolve({
    data: {
      ...account,
      accessToken: null,
      refreshToken: null,
      idToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      scope: null,
    },
  });

/** Blanks what Better Auth would keep beyond the profile: Manual stores no IP or user agent. */
const stripSessionClientDetails = <T extends Record<string, unknown>>(session: T) =>
  Promise.resolve({ data: { ...session, ipAddress: "", userAgent: "" } });

const dcrRateLimitResponse = (retryAfterSeconds: number): Effect.Effect<Response, AppError> =>
  encodeJson({
    error: "too_many_requests",
    error_description: "Dynamic client registration rate limit exceeded",
  }).pipe(
    Effect.map(
      (body) =>
        new Response(body, {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "Retry-After": String(retryAfterSeconds),
          },
        }),
    ),
  );

// ------------------------------------------------------------------ Init-phase service

/**
 * Initializes Better Auth + `AuthDb` inside the Worker Init phase (registering the D1 binding,
 * deploy-time schema migration Action, and `secret_text` Worker secrets), exposing a per-request
 * `AuthService` factory bound to each execution's `RuntimeContext`.
 */
export class BetterAuthRuntime extends Context.Service<
  BetterAuthRuntime,
  {
    readonly forRequest: Effect.Effect<AuthGateway, never, RuntimeContext>;
  }
>()("@manual/cloud/gateway/betterAuth/BetterAuthRuntime", {
  make: Effect.gen(function* () {
    const publicUrlOpt = yield* optionalConfig(DevPublicUrl, "MANUAL_PUBLIC_URL");

    if (Option.isNone(publicUrlOpt)) {
      return yield* Effect.die(
        "MANUAL_PUBLIC_URL is required: Better Auth's issuer, Google callback and MCP resource derive from it",
      );
    }

    const publicUrl = publicUrlOpt.value;
    const loopback = isLoopbackOrigin(publicUrl);

    // Worker secrets (`secret_text`), read from the deploy's environment: a missing one stops it.
    const betterAuthSecret = yield* Config.schema(BetterAuthSecret, "BETTER_AUTH_SECRET");
    const googleClientId = yield* Config.schema(NonEmptySecret, "GOOGLE_CLIENT_ID");
    const googleClientSecret = yield* Config.schema(NonEmptySecret, "GOOGLE_CLIENT_SECRET");

    const maxSignupsOpt = yield* optionalConfig(PositiveIntEnv, "MANUAL_MAX_SIGNUPS");
    const maxSignups = Option.getOrElse(maxSignupsOpt, () => DEFAULT_MAX_SIGNUPS);

    const dcrRateLimitOpt = yield* optionalConfig(PositiveIntEnv, "MANUAL_DCR_RATE_LIMIT");
    const dcrRateLimit = Option.getOrElse(dcrRateLimitOpt, () => DEFAULT_DCR_RATE_LIMIT);

    const dcrCleanupTtlOpt = yield* optionalConfig(NonNegativeIntEnv, "MANUAL_DCR_CLEANUP_TTL_MS");
    const dcrCleanupTtlMs = Option.getOrElse(dcrCleanupTtlOpt, () => DEFAULT_DCR_CLEANUP_TTL_MS);

    const mockGoogleFlag = yield* Config.String("MANUAL_MOCK_GOOGLE").pipe(Config.withDefault(""));
    const enableMockGoogle = loopback && mockGoogleFlag === "1";

    const resourceUrl = `${publicUrl}/mcp`;
    const authDb = yield* AuthDb;
    const d1Client = yield* Cloudflare.D1.QueryDatabase(authDb);

    // Per client address, counted by Cloudflare at the edge: no D1 write for a refused request.
    const dcrLimiter = yield* Cloudflare.RateLimit("DCR_RATE_LIMIT", {
      namespaceId: DCR_RATE_LIMIT_NAMESPACE,
      simple: { limit: dcrRateLimit, period: DCR_RATE_LIMIT_PERIOD_SECONDS },
    });

    const auth = yield* BetterAuth({
      basePath: "/api/auth",
      baseURL: publicUrl,
      trustedOrigins: [publicUrl],
      secret: betterAuthSecret,
      // Official OAuth provider mode hardening: no session-to-JWT `/api/auth/token`, and none of the
      // endpoints that would use or link stored provider tokens. Clients come only from DCR and
      // consents change only through the consent page and Manual's own revoke, so every other
      // client, consent and account mutation is closed. `/oauth2/revoke` stays: a client may drop
      // its own token (RFC 7009).
      disabledPaths: [
        "/token",
        "/get-access-token",
        "/refresh-token",
        "/link-social",
        "/unlink-account",
        "/update-user",
        "/oauth2/create-client",
        "/oauth2/get-client",
        "/oauth2/get-clients",
        "/oauth2/update-client",
        "/oauth2/delete-client",
        "/oauth2/client/rotate-secret",
        "/oauth2/client/rotate-keys",
        "/oauth2/get-consent",
        "/oauth2/get-consents",
        "/oauth2/update-consent",
        "/oauth2/delete-consent",
        "/admin/oauth2/create-client",
        "/admin/oauth2/update-client",
        "/admin/oauth2/resources",
      ],
      account: {
        // Returning Google sign-ins never rewrite the account row.
        updateAccountOnSignIn: false,
        // A person is their Google account id (`sub`), never their email: an address given to
        // another Google account (a reassigned Workspace email) is refused, not handed the
        // previous owner's user and workspace.
        accountLinking: { enabled: false, disableImplicitLinking: true },
      },
      socialProviders: {
        google: {
          clientId: Redacted.value(googleClientId),
          clientSecret: Redacted.value(googleClientSecret),
          // Exactly `openid email profile`. Online access: no `accessType`, no `prompt`, so Google
          // issues no refresh token, and no `include_granted_scopes`.
          disableDefaultScope: true,
          scope: [...GOOGLE_SCOPES],
          includeGrantedScopes: false,
        },
      },
      databaseHooks: {
        user: {
          create: {
            // The cap is enforced here, before Better Auth stores the user: the user's id is
            // chosen now and its slot taken atomically, so a sign-up past the cap stores nothing
            // and gets no session. `ensureUserSpace` fills the slot with a workspace later.
            before: (user) =>
              Option.match(signupDb, {
                onNone: () =>
                  Promise.reject(
                    new APIError("SERVICE_UNAVAILABLE", { message: "Sign-up is unavailable" }),
                  ),
                onSome: (db) => {
                  const id = randomBase64Url(24);

                  return reserveSignupSlot(
                    db,
                    id,
                    DateTime.toEpochMillis(DateTime.nowUnsafe()),
                    maxSignups,
                  ).then((reserved) => {
                    if (!reserved) {
                      throw new APIError("FORBIDDEN", { message: MANUAL_FULL_MESSAGE });
                    }

                    return { data: { ...user, id } };
                  });
                },
              }),
          },
        },
        account: {
          create: { before: stripAccountTokens },
          update: { before: stripAccountTokens },
        },
        session: {
          create: { before: stripSessionClientDetails },
        },
      },
      plugins: [
        // Suppress `set-auth-jwt` response header on `/get-session` while keeping JWKS signing
        // active for `@better-auth/mcp` OAuth 2.1 JWT access tokens.
        jwt({ disableSettingJwtHeader: true }),
        mcp({
          resource: resourceUrl,
          loginPage: "/signin",
          consentPage: "/consent",
          scopes: ["manual", "offline_access"],
          grantTypes: ["authorization_code", "refresh_token"],
          allowDynamicClientRegistration: true,
          allowUnauthenticatedClientRegistration: true,
          clientRegistrationDefaultApplicationType: "infer",
          clientRegistrationRequirePKCE: true,
          resourceSeedScope: "process",
        }),
      ],
    });

    const forRequest: Effect.Effect<AuthGateway, never, RuntimeContext> = Effect.gen(function* () {
      if (enableMockGoogle) {
        installMockGoogleFetch(Redacted.value(googleClientId), Redacted.value(googleClientSecret));
      }

      const rawAuth = yield* auth.auth;
      const d1 = yield* d1Client.raw;

      const limiter = yield* dcrLimiter.raw;

      signupDb = Option.some(d1);

      const handleAuth = Effect.fn("AuthService.handleAuth")(function* (request: Request) {
        const { pathname } = new URL(request.url);

        if (INTERNAL_ONLY_PATHS.has(pathname)) {
          return new Response("Not Found", { status: 404 });
        }

        if (pathname === DCR_PATH && request.method === "POST") {
          const { success } = yield* Effect.tryPromise({
            try: () => limiter.limit({ key: clientAddressKey(request) }),
            catch: authFailure("DCR rate limit check failed"),
          });

          if (!success) return yield* dcrRateLimitResponse(DCR_RATE_LIMIT_PERIOD_SECONDS);
        }

        const response = yield* Effect.tryPromise({
          try: () => rawAuth.handler(request),
          catch: authFailure("Better Auth handler failed"),
        });

        if (pathname === GOOGLE_CALLBACK_PATH && response.status === 403) {
          const bodyText = yield* Effect.tryPromise({
            try: () => response.clone().text(),
            catch: authFailure("Could not read callback response"),
          });

          if (Str.includes(MANUAL_FULL_MESSAGE)(bodyText)) {
            return new Response(null, {
              status: 302,
              headers: {
                Location: "/full",
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
              },
            });
          }
        }

        return response;
      });

      const getSession = Effect.fn("AuthService.getSession")(function* (request: Request) {
        const result = yield* Effect.tryPromise({
          try: () => rawAuth.api.getSession({ headers: request.headers }),
          catch: authFailure("Session lookup failed"),
        });

        if (result === null) return Option.none<AuthSession>();

        const image =
          Predicate.isString(result.user.image) && result.user.image.length > 0
            ? Option.some(result.user.image)
            : Option.none<string>();

        return Option.some<AuthSession>({
          userId: result.user.id,
          email: result.user.email,
          name: result.user.name,
          image,
        });
      });

      const startGoogleSignIn = Effect.fn("AuthService.startGoogleSignIn")(function* (
        request: Request,
        oauthQuery: Option.Option<string>,
        callbackUrl: string,
      ) {
        const payload =
          Option.isSome(oauthQuery) && oauthQuery.value.length > 0
            ? { provider: "google", callbackURL: callbackUrl, oauth_query: oauthQuery.value }
            : { provider: "google", callbackURL: callbackUrl };

        const body = yield* encodeJson(payload);

        const innerReq = new Request(`${publicUrl}/api/auth/sign-in/social`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: publicUrl,
            Cookie: request.headers.get("cookie") ?? "",
          },
          body,
        });

        const innerRes = yield* Effect.tryPromise({
          try: () => rawAuth.handler(innerReq),
          catch: authFailure("Google sign-in initiation failed"),
        });

        const text = yield* Effect.tryPromise({
          try: () => innerRes.text(),
          catch: authFailure("Could not read Google sign-in response"),
        });

        const parsed = Schema.decodeOption(RedirectPayload)(text);

        if (!innerRes.ok || Option.isNone(parsed)) {
          return yield* new AppError({
            status: innerRes.status >= 400 ? innerRes.status : 502,
            code: "google_signin_failed",
            message: "Could not start Google sign-in",
          });
        }

        const headers = new Headers({
          Location: parsed.value.url,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        });

        for (const cookie of innerRes.headers.getSetCookie()) {
          headers.append("Set-Cookie", cookie);
        }

        return new Response(null, { status: 302, headers });
      });

      const signOut = Effect.fn("AuthService.signOut")(function* (
        request: Request,
        redirectTo: string,
      ) {
        const innerReq = new Request(`${publicUrl}/api/auth/sign-out`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: publicUrl,
            Cookie: request.headers.get("cookie") ?? "",
          },
          body: "{}",
        });

        const innerRes = yield* Effect.tryPromise({
          try: () => rawAuth.handler(innerReq),
          catch: authFailure("Sign-out failed"),
        });

        const headers = new Headers({
          Location: redirectTo,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        });

        for (const cookie of innerRes.headers.getSetCookie()) {
          headers.append("Set-Cookie", cookie);
        }

        return new Response(null, { status: 302, headers });
      });

      const verifyOAuthQuery = Effect.fn("AuthService.verifyOAuthQuery")(function* (
        rawQuery: string,
      ) {
        const authCtx = yield* Effect.tryPromise({
          try: () => rawAuth.$context,
          catch: authFailure("OAuth context load failed"),
        });

        return yield* Effect.tryPromise({
          try: () => verifyOAuthQueryParams(rawQuery, authCtx.secret),
          catch: authFailure("OAuth query verification failed"),
        });
      });

      const lookupOAuthClient = Effect.fn("AuthService.lookupOAuthClient")(function* (
        clientId: string,
      ) {
        const row = yield* d1Try("OAuth client lookup failed", () =>
          d1
            .prepare(
              "SELECT clientId, COALESCE(name, clientId) AS name, redirectUris FROM oauthClient WHERE clientId = ?",
            )
            .bind(clientId)
            .first<{
              readonly clientId: string;
              readonly name: string;
              readonly redirectUris: string;
            }>(),
        );

        if (row === null) return Option.none<OAuthClientInfo>();

        return Option.some<OAuthClientInfo>({
          clientId: row.clientId,
          clientName: row.name,
          redirectUris: parseRedirectUris(row.redirectUris),
        });
      });

      const submitConsent = Effect.fn("AuthService.submitConsent")(function* (
        request: Request,
        oauthQuery: string,
        accept: boolean,
      ) {
        const session = yield* getSession(request);
        const body = yield* encodeJson({ accept, oauth_query: oauthQuery });

        const innerReq = new Request(`${publicUrl}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: publicUrl,
            Cookie: request.headers.get("cookie") ?? "",
          },
          body,
        });

        const innerRes = yield* Effect.tryPromise({
          try: () => rawAuth.handler(innerReq),
          catch: authFailure("OAuth consent submission failed"),
        });

        const text = yield* Effect.tryPromise({
          try: () => innerRes.text(),
          catch: authFailure("Could not read consent response"),
        });

        const parsed = Schema.decodeOption(RedirectPayload)(text);

        if (!innerRes.ok || Option.isNone(parsed)) {
          return yield* new AppError({
            status: innerRes.status >= 400 ? innerRes.status : 400,
            code: "consent_failed",
            message: "Could not complete authorization consent",
          });
        }

        const clientId = new URLSearchParams(oauthQuery).get("client_id") ?? "";

        const grant =
          accept && Option.isSome(session) && clientId !== ""
            ? yield* lookupActiveConsentRow(d1, session.value.userId, clientId)
            : Option.none<ActiveAgentGrant>();

        return { redirectUrl: parsed.value.url, grant };
      });

      const verifyMcpRequest = Effect.fn("AuthService.verifyMcpRequest")(function* (
        request: Request,
      ): Effect.fn.Return<McpAuthOutcome, AppError> {
        const extracted = yield* Effect.tryPromise({
          try: () => extractVerifiedMcpClaims(rawAuth, resourceUrl, request),
          catch: authFailure("MCP token verification failed"),
        });

        if (extracted.kind === "challenge") return extracted;

        const userId = extracted.claims.sub ?? "";
        const clientId = extracted.claims.azp ?? extracted.claims.client_id ?? "";

        const row =
          userId === "" || clientId === ""
            ? null
            : yield* d1Try("Active OAuth consent lookup failed", () =>
                d1
                  .prepare(
                    `SELECT u.id AS user_id,
                            u.name AS user_name,
                            us.space_id AS space_id,
                            c.id AS consent_id,
                            c.clientId AS client_id,
                            c.scopes AS scopes,
                            c.createdAt AS consent_created_at,
                            COALESCE(cl.name, c.clientId) AS client_name
                       FROM user u
                       JOIN user_spaces us ON us.user_id = u.id
                       JOIN oauthConsent c ON c.userId = u.id AND c.clientId = ?
                       JOIN oauthClient cl ON cl.clientId = c.clientId
                      WHERE u.id = ?
                      LIMIT 1`,
                  )
                  .bind(clientId, userId)
                  .first<{
                    readonly user_id: string;
                    readonly user_name: string;
                    readonly space_id: string;
                    readonly consent_id: string;
                    readonly client_id: string;
                    readonly scopes: string;
                    readonly consent_created_at: string | number;
                    readonly client_name: string;
                  }>(),
              );

        const decodedSpace =
          row === null ? Option.none<SpaceId>() : Schema.decodeOption(SpaceId)(row.space_id);

        // A token from a revoked consent stays signed and unexpired; it must not ride on the
        // client's newer consent.
        if (
          row === null ||
          Option.isNone(decodedSpace) ||
          !issuedUnderConsent(Option.fromUndefinedOr(extracted.claims.iat), row.consent_created_at)
        ) {
          const body = yield* encodeJson({
            jsonrpc: "2.0",
            error: { code: -32000, message: "OAuth consent revoked or workspace missing" },
            id: null,
          });

          const revoked = new Response(body, {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${publicUrl}/.well-known/oauth-protected-resource/mcp"`,
            },
          });

          return { kind: "challenge", response: revoked };
        }

        return {
          kind: "authorized",
          userId: row.user_id,
          userName: row.user_name,
          spaceId: decodedSpace.value,
          grant: {
            consentId: row.consent_id,
            clientId: row.client_id,
            clientName: row.client_name,
            scopes: row.scopes,
          },
        };
      });

      const lookupUserSpace = Effect.fn("AuthService.lookupUserSpace")((userId: string) =>
        lookupSpaceForUser(d1, userId),
      );

      const ensureUserSpace = Effect.fn("AuthService.ensureUserSpace")(function* (
        userId: string,
        allocateSpace: Effect.Effect<SpaceId, AppError>,
        releaseSpace: (space: SpaceId) => Effect.Effect<void, AppError>,
      ): Effect.fn.Return<UserSpaceOutcome, AppError> {
        const slot = yield* d1Try("User space lookup failed", () =>
          d1
            .prepare("SELECT space_id FROM user_spaces WHERE user_id = ?")
            .bind(userId)
            .first<{ readonly space_id: string }>(),
        );

        if (slot !== null) {
          const existing = Schema.decodeOption(SpaceId)(slot.space_id);

          if (Option.isSome(existing)) {
            return { kind: "ready", spaceId: existing.value, created: false };
          }

          // The slot reserved at sign-up: give it a workspace. Only one request fills it.
          const allocated = yield* allocateSpace;

          const filled = yield* Effect.map(
            d1Try("Workspace allocation failed", () =>
              d1
                .prepare("UPDATE user_spaces SET space_id = ? WHERE user_id = ? AND space_id = ?")
                .bind(allocated, userId, slot.space_id)
                .run(),
            ),
            (res) => Number(res.meta.changes ?? 0) > 0,
          ).pipe(Effect.tapError(() => releaseSpace(allocated).pipe(Effect.ignore)));

          if (filled) return { kind: "ready", spaceId: allocated, created: true };

          yield* releaseSpace(allocated).pipe(Effect.ignore);

          const filledByOther = yield* lookupUserSpace(userId);

          if (Option.isSome(filledByOther)) {
            return { kind: "ready", spaceId: filledByOther.value, created: false };
          }

          return yield* new AppError({
            status: 503,
            code: "workspace_pending",
            message: "Your workspace is still being set up; reload in a moment",
          });
        }

        // A user without a slot (signed up before slots were reserved at sign-up) takes one now,
        // under the same cap.
        const candidate = yield* allocateSpace;
        const nowMs = yield* Clock.currentTimeMillis;

        const inserted = yield* Effect.gen(function* () {
          const res = yield* d1Try("Workspace allocation failed", () =>
            d1
              .prepare(
                `INSERT OR IGNORE INTO user_spaces (user_id, space_id, created_at)
                 SELECT ?, ?, ?
                 WHERE (SELECT COUNT(*) FROM user_spaces) < ?`,
              )
              .bind(userId, candidate, nowMs, maxSignups)
              .run(),
          );

          return Number(res.meta.changes ?? 0) > 0;
        }).pipe(Effect.tapError(() => releaseSpace(candidate).pipe(Effect.ignore)));

        if (inserted) {
          return { kind: "ready", spaceId: candidate, created: true };
        }

        // Either another request created this user's space concurrently, or the cap is full.
        yield* releaseSpace(candidate).pipe(Effect.ignore);

        const raced = yield* lookupUserSpace(userId);

        if (Option.isSome(raced)) {
          return { kind: "ready", spaceId: raced.value, created: false };
        }

        return { kind: "full", limit: maxSignups };
      });

      const listUserGrants = Effect.fn("AuthService.listUserGrants")(function* (userId: string) {
        const rows = yield* d1Try("Could not list OAuth grants", () =>
          d1
            .prepare(
              `SELECT c.id AS consent_id,
                      c.clientId AS client_id,
                      c.scopes AS scopes,
                      COALESCE(cl.name, c.clientId) AS client_name
                 FROM oauthConsent c
                 JOIN oauthClient cl ON cl.clientId = c.clientId
                WHERE c.userId = ?
                ORDER BY c.createdAt DESC`,
            )
            .bind(userId)
            .all<{
              readonly consent_id: string;
              readonly client_id: string;
              readonly scopes: string;
              readonly client_name: string;
            }>(),
        );

        return Arr.map(rows.results, (row): ActiveAgentGrant => ({
          consentId: row.consent_id,
          clientId: row.client_id,
          clientName: row.client_name,
          scopes: row.scopes,
        }));
      });

      const revokeConsent = (
        userId: string,
        consentId: string,
        revokeShadow: ShadowRevoker,
      ): Effect.Effect<Option.Option<string>, AppError> =>
        Effect.map(
          revokeInOrder<ConsentRow, AppError, never>({
            find: Effect.map(
              d1Try("Could not look up OAuth consent", () =>
                d1
                  .prepare(
                    `SELECT c.id AS id,
                            c.clientId AS client_id,
                            c.scopes AS scopes,
                            COALESCE(cl.name, c.clientId) AS client_name
                       FROM oauthConsent c
                       LEFT JOIN oauthClient cl ON cl.clientId = c.clientId
                      WHERE c.id = ? AND c.userId = ?`,
                  )
                  .bind(consentId, userId)
                  .first<ConsentRow>(),
              ),
              (row) => Option.fromNullishOr(row),
            ),
            revokeShadow: (consent) =>
              revokeShadow({
                id: consent.id,
                clientId: consent.client_id,
                clientName: consent.client_name,
                scope: consent.scopes,
                resource: resourceUrl,
              }),
            // Token rows are deleted, not marked revoked: the refresh grant replays a rotated
            // response for a `revoked` row within its reuse window.
            deleteRows: (consent) =>
              Effect.asVoid(
                d1Try("Could not revoke OAuth grant", () =>
                  d1.batch([
                    d1
                      .prepare("DELETE FROM oauthConsent WHERE id = ? AND userId = ?")
                      .bind(consent.id, userId),
                    d1
                      .prepare("DELETE FROM oauthAccessToken WHERE userId = ? AND clientId = ?")
                      .bind(userId, consent.client_id),
                    d1
                      .prepare("DELETE FROM oauthRefreshToken WHERE userId = ? AND clientId = ?")
                      .bind(userId, consent.client_id),
                    // Codes issued but not yet redeemed: one redeemed after a new approval would
                    // mint a token under the new consent.
                    d1
                      .prepare(
                        `DELETE FROM verification
                          WHERE json_valid(value)
                            AND json_extract(value, '$.type') = 'authorization_code'
                            AND json_extract(value, '$.userId') = ?
                            AND json_extract(value, '$.query.client_id') = ?`,
                      )
                      .bind(userId, consent.client_id),
                  ]),
                ),
              ),
          }),
          Option.map((consent) => consent.id),
        );

      const revokeUserGrant = Effect.fn("AuthService.revokeUserGrant")(
        (userId: string, consentId: string, revokeShadow: ShadowRevoker) =>
          revokeConsent(userId, consentId, revokeShadow),
      );

      const revokeGrantBySpace = Effect.fn("AuthService.revokeGrantBySpace")(function* (
        spaceId: SpaceId,
        consentId: string,
        revokeShadow: ShadowRevoker,
      ) {
        const mapping = yield* d1Try("Could not look up workspace owner", () =>
          d1
            .prepare("SELECT user_id FROM user_spaces WHERE space_id = ?")
            .bind(spaceId)
            .first<{ readonly user_id: string }>(),
        );

        if (mapping === null) return false;

        const revoked = yield* revokeConsent(mapping.user_id, consentId, revokeShadow);

        return Option.isSome(revoked);
      });

      const deleteUserForSpace = Effect.fn("AuthService.deleteUserForSpace")(function* (
        spaceId: SpaceId,
      ) {
        const mapping = yield* d1Try("Could not look up workspace owner", () =>
          d1
            .prepare("SELECT user_id FROM user_spaces WHERE space_id = ?")
            .bind(spaceId)
            .first<{ readonly user_id: string }>(),
        );

        if (mapping === null) return false;

        yield* deleteBetterAuthUserRows(d1, mapping.user_id);

        return true;
      });

      const deleteUserById = Effect.fn("AuthService.deleteUserById")((userId: string) =>
        deleteBetterAuthUserRows(d1, userId),
      );

      return {
        handleAuth,
        getSession,
        startGoogleSignIn,
        signOut,
        verifyOAuthQuery,
        lookupOAuthClient,
        submitConsent,
        verifyMcpRequest,
        lookupUserSpace,
        ensureUserSpace,
        listUserGrants,
        revokeUserGrant,
        revokeGrantBySpace,
        deleteUserForSpace,
        deleteUserById,
      } satisfies AuthGateway;
    });

    // The Gateway's Cron Trigger prunes abandoned dynamic clients and orphaned sign-up slots; a
    // failed run waits for the next.
    yield* Cloudflare.Workers.cron(AUTH_CLEANUP_CRON, () =>
      Effect.gen(function* () {
        const d1 = yield* d1Client.raw;
        const nowMs = yield* Clock.currentTimeMillis;

        yield* cleanupStaleDcrClients(d1, dcrCleanupTtlMs, nowMs);
        yield* cleanupOrphanSignupSlots(d1, nowMs);
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Auth cleanup failed", cause)),
        Effect.withSpan("BetterAuthRuntime.cleanup"),
      ),
    );

    return { forRequest };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
