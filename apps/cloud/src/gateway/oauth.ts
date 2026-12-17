// OAuth 2.1, passkey sign-in, invite creation and recovery routes on the Gateway Worker.
//
// The Gateway verifies nothing on its own: it parses the routing suffix, checks CSRF on browser
// forms, and delegates every passkey, recovery key, session, code and token decision to the
// workspace's Space Durable Object (or the Registry for invites and pre-routing challenges).

import { Clock, Context, Effect, Layer, Option, Result, Schema } from "effect";
import * as Str from "effect/String";
import { emptyResponse, failWith, jsonResponse, readJson } from "manual/src/api/web.ts";
import type { AppError } from "manual/src/core/errors.ts";
import { sha256 } from "manual/src/core/ids.ts";

import { GatewayConfig, LOOPBACK_HOSTS, type PublicOriginInfo } from "../config.ts";
import {
  canonicalAuthorizeReturnTo,
  decodeClientId,
  OAUTH_SCOPE,
  registerDynamicClient,
  validateAuthorizeParams,
  type OAuthFailure,
  type ValidatedAuthorizeRequest,
} from "../oauth/client.ts";
import type {
  ExchangeCodeInput,
  ExchangeRefreshInput,
  RevokeTokenInput,
} from "../space/contract.ts";
import {
  invalidRecovery,
  SESSION_TTL_SECONDS,
  unknownPasskey,
  type SessionInfo,
} from "../space/identity.ts";
import {
  buildAuthenticationOptions,
  buildRegistrationOptions,
  parseUserHandleSpaceId,
} from "../space/webauthn.ts";
import { parseToken, routedToken, type SpaceId } from "../spaceId.ts";
import {
  clearCookie,
  decodeJsonBody,
  ensureCsrf,
  formatCookie,
  oauthJsonError,
  oauthJsonOk,
  oauthRedirect,
  parseCookies,
  readForm,
  redirectResponse,
  sanitizeReturnTo,
  sessionCookieName,
  verifyCsrf,
} from "./httpUtils.ts";
import {
  renderConsentPage,
  renderCreatePage,
  renderErrorPage,
  renderNewRecoveryKeyPage,
  renderPrivacyPage,
  renderPublicHomePage,
  renderRecoveryPage,
  renderShowRecoveryKeyPage,
  renderSignInPage,
  renderTermsPage,
  renderWorkspacePage,
} from "./pages.ts";
import { Spaces } from "./spaces.ts";

const MAX_JSON_BYTES = 16 * 1024;

const INVALID_CODE = "Authorization code is invalid";

const INVALID_REFRESH_TOKEN = "Refresh token is invalid";

const RegisterOptionsBody = Schema.Struct({
  invite: Schema.NonEmptyString,
  label: Schema.optionalKey(Schema.String),
});

const RecoverOptionsBody = Schema.Struct({
  recoveryKey: Schema.NonEmptyString,
  removeOthers: Schema.optionalKey(Schema.Boolean),
});

interface ActiveSession {
  readonly space: SpaceId;
  readonly secret: string;
  readonly info: SessionInfo;
}

const optionalParam = (params: URLSearchParams, name: string): Option.Option<string> =>
  Option.filter(Option.fromNullOr(params.get(name)), (value) => value.length > 0);

const authorizeReturnTo = (req: ValidatedAuthorizeRequest) =>
  canonicalAuthorizeReturnTo({
    clientId: req.client.clientId,
    redirectUri: req.redirectUri,
    codeChallenge: req.codeChallenge,
    scope: req.scope,
    resource: req.resource,
    state: req.state,
  });

/** Accepts only a canonical same-origin `/authorize?...` whose OAuth parameters validate in full. */
const validateReturnTo = (
  raw: Option.Option<string>,
  expectedResource: string,
): Option.Option<string> =>
  Option.flatMap(sanitizeReturnTo(raw), (value) => {
    const params = new URLSearchParams(Str.slice("/authorize?".length)(value));
    const validated = validateAuthorizeParams(params, expectedResource);

    return Result.isSuccess(validated)
      ? Option.some(authorizeReturnTo(validated.success))
      : Option.none();
  });

const readHeaderCsrf = (request: Request) => request.headers.get("x-csrf-token") ?? "";

const isOAuthErrorCode = (code: string) =>
  code === "invalid_request" ||
  code === "invalid_client" ||
  code === "invalid_grant" ||
  code === "unauthorized_client" ||
  code === "unsupported_grant_type" ||
  code === "invalid_scope" ||
  code === "invalid_target";

const isClientError = (error: AppError) => error.status < 500;

const isSpaceMissing = (error: AppError) => error.code === "space_not_found";

/** A workspace that does not exist answers as one that does not know the credential. */
const orWhenMissing =
  (same: () => AppError) =>
  <A>(effect: Effect.Effect<A, AppError>) =>
    Effect.catchIf(effect, isSpaceMissing, () => Effect.fail(same()));

const invalidRequestPage = (failure: OAuthFailure) =>
  renderErrorPage({
    title: "Invalid authorization request",
    message: failure.description,
    status: 400,
  });

const clientResult = <A>(effect: Effect.Effect<A, AppError>) =>
  effect.pipe(
    Effect.map(Result.succeed),
    Effect.catchIf(isClientError, (error) => error.pipe(Result.fail, Effect.succeed)),
  );

const exchangeCodeInput = (
  code: string,
  clientId: string,
  redirectUri: string,
  codeVerifier: string,
  resource: Option.Option<string>,
): ExchangeCodeInput =>
  Option.match(resource, {
    onNone: () => ({ code, clientId, redirectUri, codeVerifier }),
    onSome: (value) => ({ code, clientId, redirectUri, codeVerifier, resource: value }),
  });

const exchangeRefreshInput = (
  refreshToken: string,
  clientId: string,
  resource: Option.Option<string>,
  scope: Option.Option<string>,
): ExchangeRefreshInput => {
  const base = Option.match(resource, {
    onNone: (): ExchangeRefreshInput => ({ refreshToken, clientId }),
    onSome: (value): ExchangeRefreshInput => ({ refreshToken, clientId, resource: value }),
  });

  return Option.match(scope, {
    onNone: () => base,
    onSome: (value) => ({ ...base, scope: value }),
  });
};

const revokeInput = (token: string, clientId: Option.Option<string>): RevokeTokenInput =>
  Option.match(clientId, {
    onNone: () => ({ token }),
    onSome: (value) => ({ token, clientId: value }),
  });

export class OAuth extends Context.Service<
  OAuth,
  {
    /** Returns `Some(response)` if this request belongs to OAuth or identity pages, `None` otherwise. */
    readonly handle: (
      request: Request,
      workerUrl: Option.Option<string>,
    ) => Effect.Effect<Option.Option<Response>, AppError>;
    /** Resolves the canonical public origin info (for WWW-Authenticate headers on `/mcp`). */
    readonly publicInfo: (
      request: Request,
      workerUrl: Option.Option<string>,
    ) => Effect.Effect<PublicOriginInfo, AppError>;
  }
>()("@manual/cloud/gateway/oauth", {
  make: Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const spaces = yield* Spaces;

    const publicInfo = Effect.fn("OAuth.publicInfo")(function* (
      request: Request,
      workerUrl: Option.Option<string>,
    ) {
      const info = yield* config.resolve(workerUrl);
      const host = new URL(request.url).hostname;

      if (info.isLoopback && !LOOPBACK_HOSTS.has(host)) {
        return yield* failWith(
          403,
          "loopback_only",
          "Loopback configuration cannot serve remote hosts",
        );
      }

      return info;
    });

    const loadSession = Effect.fn("OAuth.loadSession")(function* (
      request: Request,
      info: PublicOriginInfo,
    ): Effect.fn.Return<Option.Option<ActiveSession>, AppError> {
      const raw = parseCookies(request).get(sessionCookieName(info));

      if (raw === undefined || raw === "") return Option.none();

      const routed = parseToken(raw);

      if (Option.isNone(routed)) return Option.none();

      const { secret, space } = routed.value;

      const inspected = yield* spaces
        .inspectSession(space, secret)
        .pipe(Effect.catchIf(isSpaceMissing, () => Effect.succeedNone));

      return Option.map(inspected, (sessionInfo) => ({ space, secret, info: sessionInfo }));
    });

    // ------------------------------------------------------------------ Discovery

    const protectedResource = (info: PublicOriginInfo) =>
      oauthJsonOk({
        resource: info.resourceUrl,
        authorization_servers: [info.origin],
        scopes_supported: [OAUTH_SCOPE],
        bearer_methods_supported: ["header"],
        resource_name: "Manual",
      });

    const authorizationServer = (info: PublicOriginInfo) =>
      oauthJsonOk({
        issuer: info.origin,
        authorization_endpoint: `${info.origin}/authorize`,
        token_endpoint: `${info.origin}/token`,
        registration_endpoint: `${info.origin}/register`,
        revocation_endpoint: `${info.origin}/revoke`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: [OAUTH_SCOPE],
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: false,
      });

    // ------------------------------------------------------------------ Dynamic Registration

    const register = Effect.fn("OAuth.register")(function* (request: Request) {
      const body = yield* readJson(request, MAX_JSON_BYTES).pipe(
        Effect.orElseSucceed((): Schema.Json => null),
      );

      if (body === null) {
        return yield* oauthJsonError(
          "invalid_client_metadata",
          "Registration body must be valid JSON",
        );
      }

      const registered = registerDynamicClient(body);

      if (Result.isFailure(registered)) {
        return yield* oauthJsonError(registered.failure.error, registered.failure.description);
      }

      const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const client = registered.success;

      return yield* oauthJsonOk(
        {
          client_id: client.clientId,
          client_name: client.clientName,
          redirect_uris: client.redirectUris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          scope: OAUTH_SCOPE,
          client_id_issued_at: issuedAt,
        },
        201,
      );
    });

    // ------------------------------------------------------------------ Authorize

    const authorizeGet = Effect.fn("OAuth.authorizeGet")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const url = new URL(request.url);
      const validated = validateAuthorizeParams(url.searchParams, info.resourceUrl);

      if (Result.isFailure(validated)) return invalidRequestPage(validated.failure);

      const session = yield* loadSession(request, info);
      const csrf = ensureCsrf(request, info);
      const req = validated.success;

      if (Option.isNone(session)) {
        const returnTo = authorizeReturnTo(req);

        return redirectResponse(
          `/signin?returnTo=${encodeURIComponent(returnTo)}`,
          csrf.setCookies,
        );
      }

      return renderConsentPage({
        csrf: csrf.token,
        spaceId: session.value.space,
        workspaceLabel: session.value.info.label,
        clientId: req.client.clientId,
        clientName: req.client.clientName,
        redirectUri: req.redirectUri,
        redirectHost: req.redirectHost,
        codeChallenge: req.codeChallenge,
        scope: req.scope,
        resource: req.resource,
        state: req.state,
        cookies: csrf.setCookies,
      });
    });

    const authorizePost = Effect.fn("OAuth.authorizePost")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      const validated = validateAuthorizeParams(form, info.resourceUrl);

      if (Result.isFailure(validated)) return invalidRequestPage(validated.failure);

      const req = validated.success;

      const session = yield* loadSession(request, info);

      if (Option.isNone(session)) {
        return renderErrorPage({
          title: "Session expired",
          message: "Your sign-in session expired. Restart authorization from your MCP client.",
          status: 401,
        });
      }

      if (form.get("decision") !== "approve") {
        return oauthRedirect(req.redirectUri, info.origin, {
          error: Option.some("access_denied"),
          error_description: Option.some("The workspace owner denied the request"),
          state: req.state,
        });
      }

      if (form.get("space_id") !== session.value.space) {
        const csrf = ensureCsrf(request, info);

        return renderConsentPage({
          csrf: csrf.token,
          spaceId: session.value.space,
          workspaceLabel: session.value.info.label,
          clientId: req.client.clientId,
          clientName: req.client.clientName,
          redirectUri: req.redirectUri,
          redirectHost: req.redirectHost,
          codeChallenge: req.codeChallenge,
          scope: req.scope,
          resource: req.resource,
          state: req.state,
          cookies: csrf.setCookies,
        });
      }

      const issued = yield* spaces.issueAuthCode(session.value.space, {
        sessionSecret: session.value.secret,
        clientId: req.client.clientId,
        redirectUri: req.redirectUri,
        codeChallenge: req.codeChallenge,
        scope: req.scope,
        resource: req.resource,
      });

      return oauthRedirect(req.redirectUri, info.origin, {
        code: Option.some(routedToken(issued.code, session.value.space)),
        state: req.state,
      });
    });

    // ------------------------------------------------------------------ Token & Revoke

    /** `unknown`: what a workspace says to a code or token that is not its own. */
    const mapSpaceTokenError = (unknown: string) => (error: AppError) => {
      if (isSpaceMissing(error)) return oauthJsonError("invalid_grant", unknown);

      if (isOAuthErrorCode(error.code)) {
        return oauthJsonError(error.code, error.message);
      }

      return Effect.fail(error);
    };

    const tokenGrantCode = Effect.fn("OAuth.tokenGrantCode")(function* (form: URLSearchParams) {
      const codeParam = form.get("code") ?? "";
      const clientId = form.get("client_id") ?? "";
      const redirectUri = form.get("redirect_uri") ?? "";
      const codeVerifier = form.get("code_verifier") ?? "";
      const resource = optionalParam(form, "resource");

      if (Option.isNone(decodeClientId(clientId))) {
        return yield* oauthJsonError("invalid_client", "Unknown or malformed client_id");
      }

      if (codeParam === "" || redirectUri === "" || codeVerifier === "") {
        return yield* oauthJsonError(
          "invalid_request",
          "code, redirect_uri and code_verifier are required",
        );
      }

      const routed = parseToken(codeParam);

      if (Option.isNone(routed)) {
        return yield* oauthJsonError("invalid_grant", INVALID_CODE);
      }

      const { secret, space } = routed.value;

      return yield* spaces
        .exchangeAuthCode(
          space,
          exchangeCodeInput(secret, clientId, redirectUri, codeVerifier, resource),
        )
        .pipe(
          Effect.flatMap((tokens) =>
            oauthJsonOk({
              access_token: routedToken(tokens.accessToken, space),
              token_type: "Bearer",
              expires_in: tokens.expiresIn,
              refresh_token: routedToken(tokens.refreshToken, space),
              scope: tokens.scope,
            }),
          ),
          Effect.catch(mapSpaceTokenError(INVALID_CODE)),
        );
    });

    const tokenGrantRefresh = Effect.fn("OAuth.tokenGrantRefresh")(function* (
      form: URLSearchParams,
    ) {
      const refreshParam = form.get("refresh_token") ?? "";
      const clientId = form.get("client_id") ?? "";
      const resource = optionalParam(form, "resource");
      const scope = optionalParam(form, "scope");

      if (Option.isNone(decodeClientId(clientId))) {
        return yield* oauthJsonError("invalid_client", "Unknown or malformed client_id");
      }

      if (refreshParam === "") {
        return yield* oauthJsonError("invalid_request", "refresh_token is required");
      }

      const routed = parseToken(refreshParam);

      if (Option.isNone(routed)) {
        return yield* oauthJsonError("invalid_grant", INVALID_REFRESH_TOKEN);
      }

      const { secret, space } = routed.value;

      return yield* spaces
        .exchangeRefreshToken(space, exchangeRefreshInput(secret, clientId, resource, scope))
        .pipe(
          Effect.flatMap((tokens) =>
            oauthJsonOk({
              access_token: routedToken(tokens.accessToken, space),
              token_type: "Bearer",
              expires_in: tokens.expiresIn,
              refresh_token: routedToken(tokens.refreshToken, space),
              scope: tokens.scope,
            }),
          ),
          Effect.catch(mapSpaceTokenError(INVALID_REFRESH_TOKEN)),
        );
    });

    const tokenEndpoint = Effect.fn("OAuth.token")(function* (request: Request) {
      const form = yield* readForm(request);
      const grantType = form.get("grant_type") ?? "";

      switch (grantType) {
        case "authorization_code":
          return yield* tokenGrantCode(form);
        case "refresh_token":
          return yield* tokenGrantRefresh(form);
        default:
          return yield* oauthJsonError(
            "unsupported_grant_type",
            "Only authorization_code and refresh_token are supported",
          );
      }
    });

    const revokeEndpoint = Effect.fn("OAuth.revoke")(function* (request: Request) {
      const form = yield* readForm(request);
      const rawToken = form.get("token") ?? "";
      const clientId = optionalParam(form, "client_id");

      if (rawToken === "") {
        return yield* oauthJsonError("invalid_request", "token is required");
      }

      const routed = parseToken(rawToken);

      if (Option.isNone(routed)) return emptyResponse(200);

      const { secret, space } = routed.value;

      yield* spaces
        .revokeOAuthToken(space, revokeInput(secret, clientId))
        .pipe(Effect.catchIf(isSpaceMissing, () => Effect.void));

      return emptyResponse(200);
    });

    // ------------------------------------------------------------------ Passkey Sign-In

    const passkeyLoginOptions = Effect.fn("OAuth.passkeyLoginOptions")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      yield* verifyCsrf(request, info, readHeaderCsrf(request));

      const started = yield* spaces.beginPasskeyLogin;

      const options = yield* buildAuthenticationOptions({
        rpID: info.rpId,
        challenge: started.challenge,
      });

      return yield* jsonResponse({ challengeId: started.challengeId, options });
    });

    const signInComplete = Effect.fn("OAuth.signInComplete")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      const returnTo = validateReturnTo(Option.fromNullOr(form.get("returnTo")), info.resourceUrl);
      const csrf = ensureCsrf(request, info);
      const challengeId = form.get("challengeId") ?? "";
      const credentialJson = form.get("credential") ?? "";

      const renderFailure = (message: string, status: number) =>
        renderSignInPage({
          csrf: csrf.token,
          returnTo,
          error: Option.some(message),
          cookies: csrf.setCookies,
          status,
        });

      const spaceId = parseUserHandleSpaceId(credentialJson);

      if (Option.isNone(spaceId) || challengeId === "") {
        return renderFailure("Passkey could not be matched to a workspace.", 400);
      }

      const challenge = yield* spaces.consumePasskeyLoginChallenge(challengeId).pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.code === "invalid_challenge",
          () => Effect.succeedNone,
        ),
      );

      if (Option.isNone(challenge)) {
        return renderFailure("Sign-in challenge expired or was already used. Try again.", 400);
      }

      const verified = yield* clientResult(
        spaces
          .verifyPasskeyLogin(spaceId.value, {
            challenge: challenge.value,
            expectedOrigin: info.origin,
            expectedRPID: info.rpId,
            credentialJson,
          })
          .pipe(orWhenMissing(unknownPasskey)),
      );

      if (Result.isFailure(verified)) {
        return renderFailure(verified.failure.message, verified.failure.status);
      }

      const sessionCookie = formatCookie(
        sessionCookieName(info),
        routedToken(verified.success.session, spaceId.value),
        info,
        SESSION_TTL_SECONDS,
      );

      return redirectResponse(
        Option.getOrElse(returnTo, () => "/"),
        [...csrf.setCookies, sessionCookie],
      );
    });

    // ------------------------------------------------------------------ Invite Creation

    const passkeyRegisterOptions = Effect.fn("OAuth.passkeyRegisterOptions")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      yield* verifyCsrf(request, info, readHeaderCsrf(request));

      const raw = yield* readJson(request, MAX_JSON_BYTES);
      const input = yield* decodeJsonBody(raw, RegisterOptionsBody);
      const inviteCode = Str.trim(input.invite);
      const requestedLabel = input.label ?? "";
      const started = yield* spaces.beginInviteRegistration(sha256(inviteCode), requestedLabel);

      if (started.alreadyReserved) {
        const provisioned = yield* spaces.isProvisioned(started.spaceId);

        if (provisioned) {
          yield* spaces.completeInvite(started.inviteId, started.spaceId, started.label);

          return yield* failWith(403, "invalid_invite", "Invite is invalid, used or expired");
        }
      }

      const options = yield* buildRegistrationOptions({
        rpID: info.rpId,
        spaceId: started.spaceId,
        label: started.label,
        challenge: started.challenge,
        excludeCredentialIds: [],
      });

      return yield* jsonResponse({ challengeId: started.challengeId, options });
    });

    const createComplete = Effect.fn("OAuth.createComplete")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      const returnTo = validateReturnTo(Option.fromNullOr(form.get("returnTo")), info.resourceUrl);
      const csrf = ensureCsrf(request, info);
      const inviteCode = Str.trim(form.get("invite") ?? "");
      const challengeId = form.get("challengeId") ?? "";
      const credentialJson = form.get("credential") ?? "";

      const renderFailure = (message: string, status: number) =>
        renderCreatePage({
          csrf: csrf.token,
          returnTo,
          error: Option.some(message),
          cookies: csrf.setCookies,
          status,
        });

      if (inviteCode === "" || challengeId === "" || credentialJson === "") {
        return renderFailure("Missing invite or passkey details.", 400);
      }

      const consumed = yield* clientResult(
        spaces.consumeRegistrationChallenge(challengeId, sha256(inviteCode)),
      );

      if (Result.isFailure(consumed)) {
        return renderFailure(consumed.failure.message, consumed.failure.status);
      }

      const { challenge, inviteId, label, spaceId } = consumed.success;

      const created = yield* clientResult(
        spaces.provisionWithPasskey(spaceId, {
          spaceId,
          label,
          challenge,
          expectedOrigin: info.origin,
          expectedRPID: info.rpId,
          credentialJson,
        }),
      );

      if (Result.isFailure(created)) {
        if (created.failure.code === "space_already_exists") {
          yield* spaces
            .completeInvite(inviteId, spaceId, label)
            .pipe(Effect.catch((cause) => Effect.logWarning("invite heal failed", cause)));
        }

        return renderFailure(created.failure.message, created.failure.status);
      }

      // Workspace is already durable; even if completeInvite fails transiently, retries heal it.
      yield* spaces
        .completeInvite(inviteId, spaceId, label)
        .pipe(Effect.catch((cause) => Effect.logWarning("completeInvite failed", cause)));

      const sessionCookie = formatCookie(
        sessionCookieName(info),
        routedToken(created.success.session, spaceId),
        info,
        SESSION_TTL_SECONDS,
      );

      return renderShowRecoveryKeyPage({
        spaceId,
        recoveryKey: routedToken(created.success.recoveryKey, spaceId),
        returnTo,
        cookies: [...csrf.setCookies, sessionCookie],
      });
    });

    // ------------------------------------------------------------------ Recovery

    const recoverOptions = Effect.fn("OAuth.recoverOptions")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      yield* verifyCsrf(request, info, readHeaderCsrf(request));

      const raw = yield* readJson(request, MAX_JSON_BYTES);
      const input = yield* decodeJsonBody(raw, RecoverOptionsBody);
      const routed = parseToken(Str.trim(input.recoveryKey));

      if (Option.isNone(routed)) {
        return yield* invalidRecovery();
      }

      const { secret, space } = routed.value;

      const started = yield* spaces
        .beginRecovery(space, {
          recoveryKey: secret,
          expectedRPID: info.rpId,
          removeOthers: input.removeOthers ?? false,
        })
        .pipe(orWhenMissing(invalidRecovery));

      return yield* jsonResponse(started);
    });

    const recoverComplete = Effect.fn("OAuth.recoverComplete")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      const returnTo = validateReturnTo(Option.fromNullOr(form.get("returnTo")), info.resourceUrl);
      const csrf = ensureCsrf(request, info);
      const rawKey = Str.trim(form.get("recoveryKey") ?? "");
      const challengeId = form.get("challengeId") ?? "";
      const credentialJson = form.get("credential") ?? "";
      const removeOthers = form.get("removeOthers") === "yes";

      const renderFailure = (message: string, status: number) =>
        renderRecoveryPage({
          csrf: csrf.token,
          returnTo,
          error: Option.some(message),
          cookies: csrf.setCookies,
          status,
        });

      const routed = parseToken(rawKey);

      if (Option.isNone(routed) || challengeId === "" || credentialJson === "") {
        return renderFailure(invalidRecovery().message, 401);
      }

      const { secret, space } = routed.value;

      const recovered = yield* clientResult(
        spaces
          .completeRecovery(space, {
            challengeId,
            recoveryKey: secret,
            expectedOrigin: info.origin,
            expectedRPID: info.rpId,
            credentialJson,
            removeOthers,
          })
          .pipe(orWhenMissing(invalidRecovery)),
      );

      if (Result.isFailure(recovered)) {
        return renderFailure(recovered.failure.message, recovered.failure.status);
      }

      const sessionCookie = formatCookie(
        sessionCookieName(info),
        routedToken(recovered.success.session, space),
        info,
        SESSION_TTL_SECONDS,
      );

      return renderShowRecoveryKeyPage({
        spaceId: space,
        recoveryKey: routedToken(recovered.success.recoveryKey, space),
        returnTo,
        replaced: {
          kind: removeOthers ? "others_removed" : "recovered",
          existingPasskeys: recovered.success.existingPasskeys,
          activeGrants: recovered.success.activeGrants,
        },
        cookies: [...csrf.setCookies, sessionCookie],
      });
    });

    // ------------------------------------------------------------------ New recovery key

    const newRecoveryKeyPage = Effect.fn("OAuth.newRecoveryKeyPage")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const session = yield* loadSession(request, info);
      const csrf = ensureCsrf(request, info);

      if (Option.isNone(session)) return redirectResponse("/signin", csrf.setCookies);

      return renderNewRecoveryKeyPage({
        csrf: csrf.token,
        error: Option.none(),
        cookies: csrf.setCookies,
      });
    });

    const newRecoveryKeyOptions = Effect.fn("OAuth.newRecoveryKeyOptions")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      yield* verifyCsrf(request, info, readHeaderCsrf(request));

      const session = yield* loadSession(request, info);

      if (Option.isNone(session)) return yield* failWith(401, "unauthorized", "Sign in required");

      const started = yield* spaces.beginNewRecoveryKey(session.value.space, {
        sessionSecret: session.value.secret,
        expectedRPID: info.rpId,
      });

      return yield* jsonResponse(started);
    });

    const newRecoveryKeyComplete = Effect.fn("OAuth.newRecoveryKeyComplete")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      const session = yield* loadSession(request, info);

      if (Option.isNone(session)) return redirectResponse("/signin");

      const { secret, space } = session.value;

      const replaced = yield* clientResult(
        spaces.completeNewRecoveryKey(space, {
          sessionSecret: secret,
          challengeId: form.get("challengeId") ?? "",
          expectedOrigin: info.origin,
          expectedRPID: info.rpId,
          credentialJson: form.get("credential") ?? "",
        }),
      );

      if (Result.isFailure(replaced)) {
        const csrf = ensureCsrf(request, info);

        return renderNewRecoveryKeyPage({
          csrf: csrf.token,
          error: Option.some(replaced.failure.message),
          cookies: csrf.setCookies,
          status: replaced.failure.status,
        });
      }

      return renderShowRecoveryKeyPage({
        spaceId: space,
        recoveryKey: routedToken(replaced.success.recoveryKey, space),
        returnTo: Option.none(),
        replaced: { kind: "key_only" },
      });
    });

    // ------------------------------------------------------------------ Workspace Home & Sign-out

    const homePage = Effect.fn("OAuth.homePage")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const session = yield* loadSession(request, info);

      if (Option.isNone(session)) return renderPublicHomePage();

      const csrf = ensureCsrf(request, info);

      return renderWorkspacePage({
        csrf: csrf.token,
        spaceId: session.value.space,
        label: session.value.info.label,
        passkeyCount: session.value.info.passkeyCount,
        grants: session.value.info.grants,
        mcpUrl: info.resourceUrl,
        pluginUrl: info.pluginUrl,
        cookies: csrf.setCookies,
      });
    });

    const signOut = Effect.fn("OAuth.signOut")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      const raw = parseCookies(request).get(sessionCookieName(info));
      const routed = raw === undefined ? Option.none() : parseToken(raw);

      if (Option.isSome(routed)) {
        yield* spaces
          .revokeSession(routed.value.space, routed.value.secret)
          .pipe(Effect.catchIf(isSpaceMissing, () => Effect.void));
      }

      const returnTo = validateReturnTo(Option.fromNullOr(form.get("returnTo")), info.resourceUrl);

      const location = Option.match(returnTo, {
        onNone: () => "/signin",
        onSome: (target) => `/signin?returnTo=${encodeURIComponent(target)}`,
      });

      return redirectResponse(location, [clearCookie(sessionCookieName(info), info)]);
    });

    const revokeGrant = Effect.fn("OAuth.revokeGrant")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      const session = yield* loadSession(request, info);

      if (Option.isNone(session)) return redirectResponse("/signin");

      const grantId = form.get("grantId") ?? "";

      if (grantId !== "") {
        yield* spaces.revokeGrantBySession(session.value.space, session.value.secret, grantId);
      }

      return redirectResponse("/");
    });

    // ------------------------------------------------------------------ Router

    const dispatch = (
      method: string,
      pathname: string,
      request: Request,
      info: PublicOriginInfo,
    ): Option.Option<Effect.Effect<Response, AppError>> => {
      const url = new URL(request.url);

      const returnTo = validateReturnTo(
        Option.fromNullOr(url.searchParams.get("returnTo")),
        info.resourceUrl,
      );

      const key = `${method} ${pathname}`;

      switch (key) {
        case "GET /.well-known/oauth-protected-resource/mcp":
        case "GET /.well-known/oauth-protected-resource":
          return Option.some(protectedResource(info));
        case "GET /.well-known/oauth-authorization-server":
          return Option.some(authorizationServer(info));
        case "POST /register":
          return Option.some(register(request));
        case "GET /authorize":
          return Option.some(authorizeGet(request, info));
        case "POST /authorize":
          return Option.some(authorizePost(request, info));
        case "POST /token":
          return Option.some(tokenEndpoint(request));
        case "POST /revoke":
          return Option.some(revokeEndpoint(request));
        case "GET /":
          return Option.some(homePage(request, info));
        case "GET /privacy":
          return Option.some(Effect.sync(renderPrivacyPage));
        case "GET /terms":
          return Option.some(Effect.sync(renderTermsPage));
        case "GET /signin": {
          const csrf = ensureCsrf(request, info);

          const page = renderSignInPage({
            csrf: csrf.token,
            returnTo,
            error: Option.none(),
            cookies: csrf.setCookies,
          });

          return Option.some(Effect.succeed(page));
        }

        case "POST /auth/passkey/login/options":
          return Option.some(passkeyLoginOptions(request, info));
        case "POST /signin/complete":
          return Option.some(signInComplete(request, info));
        case "GET /create": {
          const csrf = ensureCsrf(request, info);

          const page = renderCreatePage({
            csrf: csrf.token,
            returnTo,
            error: Option.none(),
            cookies: csrf.setCookies,
          });

          return Option.some(Effect.succeed(page));
        }

        case "POST /auth/passkey/register/options":
          return Option.some(passkeyRegisterOptions(request, info));
        case "POST /create/complete":
          return Option.some(createComplete(request, info));
        case "GET /recover": {
          const csrf = ensureCsrf(request, info);

          const page = renderRecoveryPage({
            csrf: csrf.token,
            returnTo,
            error: Option.none(),
            cookies: csrf.setCookies,
          });

          return Option.some(Effect.succeed(page));
        }

        case "POST /auth/recover/options":
          return Option.some(recoverOptions(request, info));
        case "POST /recover/complete":
          return Option.some(recoverComplete(request, info));
        case "GET /recovery-key":
          return Option.some(newRecoveryKeyPage(request, info));
        case "POST /auth/recovery-key/options":
          return Option.some(newRecoveryKeyOptions(request, info));
        case "POST /recovery-key/complete":
          return Option.some(newRecoveryKeyComplete(request, info));
        case "POST /signout":
          return Option.some(signOut(request, info));
        case "POST /grants/revoke":
          return Option.some(revokeGrant(request, info));
        default:
          return Option.none();
      }
    };

    const handle = Effect.fn("OAuth.handle")(function* (
      request: Request,
      workerUrl: Option.Option<string>,
    ) {
      const { pathname } = new URL(request.url);
      const info = yield* publicInfo(request, workerUrl);

      return yield* Effect.transposeOption(dispatch(request.method, pathname, request, info));
    });

    return { handle, publicInfo };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
