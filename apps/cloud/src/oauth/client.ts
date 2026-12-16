// Stateless OAuth 2.1 client registration and parameter validation.
//
// Dynamic client registration runs before any workspace is chosen, so nothing is stored for
// unauthenticated callers: the `client_id` carries bounded, canonical metadata (`mc1_<base64url>`)
// that is decoded and re-validated on every authorization, token and revocation request.

import { Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import { Mac } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import * as Str from "effect/String";
import { sha256Base64Url } from "manual/src/core/ids.ts";

export const OAUTH_SCOPE = "manual";

const CLIENT_ID_PREFIX = "mc1_";

const MAX_CLIENT_ID_LENGTH = 1024;

const MAX_REDIRECT_URIS = 5;

const MAX_REDIRECT_URI_LENGTH = 512;

const MAX_CLIENT_NAME_LENGTH = 80;

const MAX_STATE_LENGTH = 512;

/** Loopback hosts allowed to use `http://` and variable ports per RFC 8252 §7.3. */
const RFC8252_LOOPBACK: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** RFC 3986 private-use scheme syntax (normalized to lowercase with trailing colon by `URL`). */
const CUSTOM_SCHEME = /^[a-z][a-z0-9+.-]{1,31}:$/u;

/** Rejects whitespace and ASCII control characters in redirect URIs. */
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007F]/u;

/** Characters safe in a CSP host-source path (never whitespace, `;`, `,`, quotes, or backslash). */
const SAFE_CSP_PATH = /^\/[A-Za-z0-9._~:/@!$&()*+=-]*$/u;

/** Defense-in-depth check that a CSP token can never inject another directive or source. */
const CSP_INJECTION_CHARS = /[\u0000-\u0020\u007F;,'"`\\]/u;

/**
 * Schemes that must never be accepted as private-use OAuth redirect URIs (executable, local file,
 * browser-internal, web, or messaging schemes).
 */
const FORBIDDEN_CUSTOM_SCHEMES: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "javascript:",
  "vbscript:",
  "data:",
  "file:",
  "blob:",
  "about:",
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "edge:",
  "moz-extension:",
  "safari-extension:",
  "safari-web-extension:",
  "view-source:",
  "filesystem:",
  "ws:",
  "wss:",
  "ftp:",
  "ftps:",
  "mailto:",
  "tel:",
  "sms:",
  "urn:",
  "cid:",
  "mid:",
  "intent:",
  "market:",
  "jar:",
  "wyciwyg:",
  "devtools:",
  "opera:",
  "brave:",
  "vivaldi:",
]);

/** Printable non-control characters for client display names. */
const PRINTABLE = /^[\u0020-\u007E\u00A0-\uFFFF]+$/u;

/** RFC 7636 PKCE code_verifier: 43..128 unreserved ASCII characters. */
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/u;

/** Base64url-encoded SHA-256 digest (43 characters, no padding). */
const PKCE_CHALLENGE_S256 = /^[A-Za-z0-9_-]{43}$/u;

export interface OAuthFailure {
  readonly error: string;
  readonly description: string;
}

const fail = (error: string, description: string): Result.Result<never, OAuthFailure> =>
  Result.fail({ error, description });

const isLoopbackRedirectUrl = (url: URL) =>
  url.protocol === "http:" && RFC8252_LOOPBACK.has(url.hostname);

const isCustomSchemeRedirectUrl = (url: URL) =>
  CUSTOM_SCHEME.test(url.protocol) &&
  !FORBIDDEN_CUSTOM_SCHEMES.has(url.protocol) &&
  (url.host.length > 0 || (url.pathname.length > 1 && url.pathname !== "//"));

const validateRedirectUri = (raw: string): Option.Option<URL> => {
  if (
    raw.length === 0 ||
    raw.length > MAX_REDIRECT_URI_LENGTH ||
    CONTROL_OR_SPACE.test(raw) ||
    !URL.canParse(raw)
  ) {
    return Option.none();
  }

  const url = new URL(raw);

  if (url.username !== "" || url.password !== "" || url.hash !== "") return Option.none();

  if (url.protocol === "https:") {
    return RFC8252_LOOPBACK.has(url.hostname) || Str.endsWith(".localhost")(url.hostname)
      ? Option.none()
      : Option.some(url);
  }

  if (url.protocol === "http:") {
    return isLoopbackRedirectUrl(url) ? Option.some(url) : Option.none();
  }

  return isCustomSchemeRedirectUrl(url) ? Option.some(url) : Option.none();
};

/**
 * Builds a single CSP `form-action` source token for an already-validated redirect URI.
 *
 * - For `https:` / loopback `http:`: exact `<origin><pathname>` when the path contains only
 *   CSP-safe characters, otherwise `<origin>` so a crafted path can never inject a directive.
 * - For private-use custom schemes (e.g. `cursor://…`): `<scheme>:` (CSP scheme-source), which
 *   Chromium requires for custom-scheme redirect targets.
 */
export const cspFormActionSource = (redirectUri: string): Option.Option<string> => {
  const parsed = validateRedirectUri(redirectUri);

  if (Option.isNone(parsed)) return Option.none();

  const url = parsed.value;

  if (url.protocol === "https:" || isLoopbackRedirectUrl(url)) {
    const candidate = SAFE_CSP_PATH.test(url.pathname)
      ? `${url.origin}${url.pathname}`
      : url.origin;

    return CSP_INJECTION_CHARS.test(candidate) ? Option.none() : Option.some(candidate);
  }

  if (isCustomSchemeRedirectUrl(url)) {
    return CSP_INJECTION_CHARS.test(url.protocol) ? Option.none() : Option.some(url.protocol);
  }

  return Option.none();
};

const redirectDisplayHost = (url: URL, raw: string): string => {
  if (url.protocol === "https:" || url.protocol === "http:") return url.host;

  return url.host.length > 0 ? `${url.protocol}//${url.host}` : raw;
};

const RedirectUri = Schema.String.check(
  Schema.makeFilter((value: string) => Option.isSome(validateRedirectUri(value)), {
    message:
      "redirect_uri must be an https:// URL, an RFC 8252 loopback http:// URL, or a safe private-use URI scheme",
  }),
);

const ClientName = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_CLIENT_NAME_LENGTH),
  Schema.isPattern(PRINTABLE),
);

const EncodedClientPayload = Schema.Struct({
  v: Schema.Literal(1),
  n: ClientName,
  r: Schema.Array(RedirectUri).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_REDIRECT_URIS)),
});

export interface OAuthClient {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUris: ReadonlyArray<string>;
}

const RegistrationRequest = Schema.Struct({
  redirect_uris: Schema.Array(Schema.String).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_REDIRECT_URIS),
  ),
  client_name: Schema.optionalKey(Schema.String),
  token_endpoint_auth_method: Schema.optionalKey(Schema.String),
  grant_types: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  response_types: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  scope: Schema.optionalKey(Schema.String),
});

const EncodedClientJson = Schema.fromJsonString(EncodedClientPayload);

const ALLOWED_GRANTS: ReadonlySet<string> = new Set(["authorization_code", "refresh_token"]);

export const validateScope = (
  scope: Option.Option<string>,
): Result.Result<string, OAuthFailure> => {
  if (Option.isNone(scope)) return Result.succeed(OAUTH_SCOPE);

  const tokens = Arr.filter(Str.split(/\s+/u)(Str.trim(scope.value)), (token) => token.length > 0);

  if (tokens.length === 0) return Result.succeed(OAUTH_SCOPE);

  if (!Arr.every(tokens, (token) => token === OAUTH_SCOPE)) {
    return fail("invalid_scope", `Only the "${OAUTH_SCOPE}" scope is supported`);
  }

  return Result.succeed(OAUTH_SCOPE);
};

/** Validates RFC 7591 dynamic registration metadata and returns a stateless self-contained client. */
export const registerDynamicClient = (
  body: Schema.Json,
): Result.Result<OAuthClient, OAuthFailure> => {
  const parsed = Schema.decodeUnknownOption(RegistrationRequest)(body);

  if (Option.isNone(parsed)) {
    return fail("invalid_client_metadata", "Registration body must include 1 to 5 redirect_uris");
  }

  const input = parsed.value;
  const redirectUris = Arr.dedupe(input.redirect_uris);

  if (!Arr.every(redirectUris, (uri) => Option.isSome(validateRedirectUri(uri)))) {
    return fail(
      "invalid_redirect_uri",
      "Each redirect_uri must be an https:// URL, an RFC 8252 loopback http:// URL, or a safe private-use URI scheme without fragment or credentials",
    );
  }

  if (
    input.token_endpoint_auth_method !== undefined &&
    input.token_endpoint_auth_method !== "none"
  ) {
    return fail(
      "invalid_client_metadata",
      'Only public clients (token_endpoint_auth_method "none") are supported',
    );
  }

  if (input.grant_types !== undefined) {
    const grants = input.grant_types;

    if (
      !Arr.contains(grants, "authorization_code") ||
      !Arr.every(grants, (grant) => ALLOWED_GRANTS.has(grant))
    ) {
      return fail(
        "invalid_client_metadata",
        "grant_types must include authorization_code and only authorization_code / refresh_token",
      );
    }
  }

  if (
    input.response_types !== undefined &&
    (input.response_types.length !== 1 || input.response_types[0] !== "code")
  ) {
    return fail("invalid_client_metadata", 'response_types must be ["code"]');
  }

  const scope = validateScope(Option.fromUndefinedOr(input.scope));

  if (Result.isFailure(scope)) return fail(scope.failure.error, scope.failure.description);

  const firstUri = redirectUris[0] ?? "";
  const firstParsed = new URL(firstUri);
  const firstHost = redirectDisplayHost(firstParsed, firstUri);

  const rawName =
    input.client_name === undefined || Str.trim(input.client_name) === ""
      ? firstHost
      : input.client_name;

  const decodedName = Schema.decodeOption(ClientName)(rawName);

  if (Option.isNone(decodedName)) {
    return fail(
      "invalid_client_metadata",
      `client_name must be 1 to ${MAX_CLIENT_NAME_LENGTH} printable characters`,
    );
  }

  const payload = Schema.encodeOption(EncodedClientJson)({
    v: 1,
    n: decodedName.value,
    r: [...redirectUris],
  });

  if (Option.isNone(payload)) {
    return fail("invalid_client_metadata", "Client metadata could not be encoded");
  }

  const encoded = `${CLIENT_ID_PREFIX}${Base64Url.encode(new TextEncoder().encode(payload.value))}`;

  if (encoded.length > MAX_CLIENT_ID_LENGTH) {
    return fail("invalid_client_metadata", "Client metadata exceeds the maximum allowed size");
  }

  return Result.succeed({
    clientId: encoded,
    clientName: decodedName.value,
    redirectUris,
  });
};

/** Decodes and fully re-validates a self-contained `client_id` on every use. */
export const decodeClientId = (clientId: string): Option.Option<OAuthClient> => {
  if (
    clientId.length === 0 ||
    clientId.length > MAX_CLIENT_ID_LENGTH ||
    !Str.startsWith(CLIENT_ID_PREFIX)(clientId)
  ) {
    return Option.none();
  }

  const decodedBytes = Base64Url.decode(Str.slice(CLIENT_ID_PREFIX.length)(clientId));

  if (Result.isFailure(decodedBytes)) return Option.none();

  return Option.flatMap(
    Schema.decodeOption(EncodedClientJson)(new TextDecoder().decode(decodedBytes.success)),
    ({ n, r }) => Option.some({ clientId, clientName: n, redirectUris: r }),
  );
};

/** Exact match for HTTPS redirects; port-flexible match for RFC 8252 loopback HTTP redirects. */
export const redirectUriMatches = (
  registered: ReadonlyArray<string>,
  requested: string,
): boolean => {
  const reqUrl = validateRedirectUri(requested);

  if (Option.isNone(reqUrl)) return false;

  return Arr.some(registered, (candidate) => {
    if (candidate === requested) return true;

    const regUrl = validateRedirectUri(candidate);

    if (Option.isNone(regUrl)) return false;

    if (!isLoopbackRedirectUrl(regUrl.value) || !isLoopbackRedirectUrl(reqUrl.value)) return false;

    return (
      regUrl.value.hostname === reqUrl.value.hostname &&
      regUrl.value.pathname === reqUrl.value.pathname &&
      regUrl.value.search === reqUrl.value.search
    );
  });
};

export interface ValidatedAuthorizeRequest {
  readonly client: OAuthClient;
  readonly redirectUri: string;
  readonly redirectHost: string;
  readonly codeChallenge: string;
  readonly scope: string;
  readonly resource: string;
  readonly state: Option.Option<string>;
}

export type AuthorizeError =
  | { readonly kind: "page"; readonly error: string; readonly description: string }
  | {
      readonly kind: "redirect";
      readonly redirectUri: string;
      readonly state: Option.Option<string>;
      readonly error: string;
      readonly description: string;
    };

/**
 * Validates `/authorize` parameters per OAuth 2.1 + RFC 8707.
 *
 * Invalid `client_id` or `redirect_uri` ALWAYS returns `{ kind: "page" }` so the server never
 * redirects to an unverified URI.
 */
export const validateAuthorizeParams = (
  params: URLSearchParams,
  expectedResource: string,
): Result.Result<ValidatedAuthorizeRequest, AuthorizeError> => {
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const client = decodeClientId(clientId);

  if (Option.isNone(client)) {
    return Result.fail({
      kind: "page",
      error: "invalid_client",
      description: "Unknown or malformed client_id",
    });
  }

  if (!redirectUriMatches(client.value.redirectUris, redirectUri)) {
    return Result.fail({
      kind: "page",
      error: "invalid_redirect_uri",
      description: "redirect_uri does not match the registered client",
    });
  }

  const rawState = Option.fromNullOr(params.get("state"));
  const state = Option.filter(rawState, (value) => value.length > 0);

  if (Option.exists(state, (value) => value.length > MAX_STATE_LENGTH)) {
    return Result.fail({
      kind: "redirect",
      redirectUri,
      state: Option.none(),
      error: "invalid_request",
      description: "state parameter is too long",
    });
  }

  const redirectFail = (error: string, description: string): Result.Result<never, AuthorizeError> =>
    Result.fail({ kind: "redirect", redirectUri, state, error, description });

  if (params.get("response_type") !== "code") {
    return redirectFail("unsupported_response_type", 'response_type must be "code"');
  }

  if (params.get("code_challenge_method") !== "S256") {
    return redirectFail("invalid_request", "PKCE S256 code_challenge_method is required");
  }

  const codeChallenge = params.get("code_challenge") ?? "";

  if (!PKCE_CHALLENGE_S256.test(codeChallenge)) {
    return redirectFail("invalid_request", "A valid S256 code_challenge is required");
  }

  const scopeResult = validateScope(Option.fromNullOr(params.get("scope")));

  if (Result.isFailure(scopeResult)) {
    return redirectFail(scopeResult.failure.error, scopeResult.failure.description);
  }

  const rawResource = Option.fromNullOr(params.get("resource"));

  if (Option.exists(rawResource, (value) => value !== expectedResource)) {
    return redirectFail("invalid_target", "resource does not match this MCP server");
  }

  return Result.succeed({
    client: client.value,
    redirectUri,
    redirectHost: redirectDisplayHost(new URL(redirectUri), redirectUri),
    codeChallenge,
    scope: scopeResult.success,
    resource: expectedResource,
    state,
  });
};

/** Verifies RFC 7636 PKCE S256 in constant time. */
export const verifyPkceS256 = (verifier: string, expectedChallenge: string): boolean => {
  if (!PKCE_VERIFIER.test(verifier) || !PKCE_CHALLENGE_S256.test(expectedChallenge)) return false;

  const computed = sha256Base64Url(verifier);
  const encoder = new TextEncoder();

  return Mac.timingSafeEqual(encoder.encode(computed), encoder.encode(expectedChallenge));
};
