// Browser-side test harness for Better Auth Google sign-in and OAuth 2.1 consent flows on
// workerd. Uses `NodeHttpClient.layerNodeHttp` with `Sec-Fetch-Mode: navigate` so
// `@better-auth/oauth-provider` issues genuine HTTP 302 browser redirects rather than JSON
// `{ redirect: true }` responses.

import assert from "node:assert/strict";
import { NodeHttpClient } from "@effect/platform-node";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { Context, Effect, Layer, Option, pipe, Record as Rec } from "effect";
import * as Arr from "effect/Array";
import { Cookies, HttpClient, HttpClientRequest, type HttpMethod } from "effect/http";
import * as Str from "effect/String";
import { AppError } from "manual/src/core/errors.ts";

export interface NavResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly location: Option.Option<string>;
}

export interface NavRequestOptions {
  readonly method?: HttpMethod.HttpMethod;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly mode?: "navigate" | "cors";
}

export interface BrowserJar {
  readonly send: (url: string, options?: NavRequestOptions) => Effect.Effect<NavResponse, AppError>;
  readonly cookieHeader: () => string;
  readonly clear: () => void;
}

/** Opens a cookie-jar browser client backed by `node:http` with real `Sec-Fetch-Mode` headers. */
export const openBrowserJar = Effect.gen(function* () {
  const clientCtx = yield* Layer.build(NodeHttpClient.layerNodeHttp);
  const client = Context.get(clientCtx, HttpClient.HttpClient);
  const cookies = new Map<string, string>();

  const ingest = (lines: ReadonlyArray<string>) => {
    for (const header of lines) {
      const pair = Str.trim(Str.split(";")(header)[0] ?? "");
      const eq = Str.indexOf("=")(pair);

      if (Option.isNone(eq) || eq.value <= 0) continue;

      const name = Str.takeLeft(pair, eq.value);
      const value = Str.slice(eq.value + 1)(pair);

      if (value === "" || Str.includes("max-age=0")(Str.toLowerCase(header))) {
        cookies.delete(name);
      } else {
        cookies.set(name, value);
      }
    }
  };

  const cookieHeader = () =>
    Arr.join("; ")(Arr.map([...cookies.entries()], ([key, value]) => `${key}=${value}`));

  const send = (
    url: string,
    options: NavRequestOptions = {},
  ): Effect.Effect<NavResponse, AppError> =>
    Effect.gen(function* () {
      const mode = options.mode ?? "navigate";
      const cookie = cookieHeader();

      let req = HttpClientRequest.make(options.method ?? "GET")(url).pipe(
        HttpClientRequest.setHeader("Sec-Fetch-Mode", mode),
      );

      if (mode === "navigate") {
        req = HttpClientRequest.setHeader(
          req,
          "Accept",
          "text/html,application/xhtml+xml,*/*;q=0.8",
        );
      }

      if (cookie.length > 0) {
        req = HttpClientRequest.setHeader(req, "Cookie", cookie);
      }

      if (options.headers !== undefined) {
        req = HttpClientRequest.setHeaders(req, options.headers);
      }

      if (options.body !== undefined) {
        const contentType =
          options.headers?.["Content-Type"] ?? options.headers?.["content-type"] ?? "text/plain";

        req = HttpClientRequest.bodyText(req, options.body, contentType);
      }

      const res = yield* client.execute(req).pipe(
        Effect.mapError(
          (cause) =>
            new AppError({
              status: 500,
              code: "browser_http_error",
              message: `HTTP request failed: ${url}`,
              cause,
            }),
        ),
      );

      const body = yield* res.text.pipe(
        Effect.mapError(
          (cause) =>
            new AppError({
              status: 500,
              code: "browser_body_error",
              message: "Body read failed",
              cause,
            }),
        ),
      );

      const setCookies = Cookies.toSetCookieHeaders(res.cookies);

      ingest(setCookies);

      const normalized = Rec.fromEntries(
        Arr.map(Rec.toEntries(res.headers), ([key, value]) => [key, String(value)] as const),
      );

      const location = Option.fromUndefinedOr(normalized.location);

      return {
        status: res.status,
        headers: normalized,
        body,
        location,
      };
    });

  return {
    send,
    cookieHeader,
    clear: () => {
      cookies.clear();
    },
  } satisfies BrowserJar;
});

const unescapeHtml = (raw: string): string =>
  pipe(
    raw,
    Str.replaceAll("&amp;", "&"),
    Str.replaceAll("&quot;", '"'),
    Str.replaceAll("&#39;", "'"),
    Str.replaceAll("&lt;", "<"),
    Str.replaceAll("&gt;", ">"),
  );

export const extractInput = (html: string, name: string): string => {
  const escaped = Str.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")(name);
  const forward = new RegExp(`<input[^>]*name="${escaped}"[^>]*value="([^"]*)"`, "u").exec(html);

  if (forward?.[1] !== undefined) return unescapeHtml(forward[1]);

  const reverse = new RegExp(`<input[^>]*value="([^"]*)"[^>]*name="${escaped}"`, "u").exec(html);

  return unescapeHtml(reverse?.[1] ?? "");
};

export const extractWorkspaceId = (html: string): string =>
  Str.trim(/id="workspace-id"[^>]*>([^<]+)</u.exec(html)?.[1] ?? "");

export const extractGrantIds = (html: string): ReadonlyArray<string> => {
  const matches = [...Str.matchAll(/name="grantId"\s+value="([^"]+)"/gu)(html)];

  return Arr.getSomes(Arr.map(matches, (match) => Option.fromUndefinedOr(match[1])));
};

export const postForm = (
  jar: BrowserJar,
  baseUrl: string,
  path: string,
  fields: Readonly<Record<string, string>>,
) =>
  jar.send(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: baseUrl,
    },
    body: new URLSearchParams(fields).toString(),
  });

export interface MockGoogleSignInResult {
  readonly googleAuthorizeUrl: URL;
  readonly callbackStatus: number;
  readonly callbackLocation: Option.Option<string>;
}

export interface MockGoogleStart {
  readonly googleAuthorizeUrl: URL;
  /** The Google callback the mock provider would send the browser to. */
  readonly callbackUrl: URL;
}

/**
 * Starts the browser Google sign-in ceremony against the loopback mock Google interceptor:
 * `GET /signin[?oauthQuery]` -> `POST /signin/google` -> capture `accounts.google.com` authorize
 * URL (extracting `state`, `nonce`, `redirect_uri`) -> build `GET /api/auth/callback/google`.
 * Never contacts real Google.
 */
export const startMockGoogleSignIn = (
  baseUrl: string,
  jar: BrowserJar,
  userKey: string,
  oauthQuery: Option.Option<string> = Option.none(),
): Effect.Effect<MockGoogleStart, AppError> =>
  Effect.gen(function* () {
    const signInPath = Option.match(oauthQuery, {
      onNone: () => "/signin",
      onSome: (query) => `/signin?${query}`,
    });

    const page = yield* jar.send(`${baseUrl}${signInPath}`);

    assert.equal(page.status, 200, `GET ${signInPath} returned ${page.status}: ${page.body}`);

    const csrf = extractInput(page.body, "csrf");
    const hiddenOAuthQuery = extractInput(page.body, "oauth_query");

    assert.ok(csrf.length > 0, "expected CSRF token on /signin");

    const fields = hiddenOAuthQuery.length > 0 ? { csrf, oauth_query: hiddenOAuthQuery } : { csrf };

    const startRes = yield* postForm(jar, baseUrl, "/signin/google", fields);

    assert.equal(
      startRes.status,
      302,
      `POST /signin/google returned ${startRes.status}: ${startRes.body}`,
    );

    const googleLoc = Option.getOrThrow(startRes.location);
    const googleAuthorizeUrl = new URL(googleLoc);

    assert.equal(googleAuthorizeUrl.hostname, "accounts.google.com");

    const state = googleAuthorizeUrl.searchParams.get("state") ?? "";
    const nonce = googleAuthorizeUrl.searchParams.get("nonce") ?? "";
    const redirectUri = googleAuthorizeUrl.searchParams.get("redirect_uri") ?? "";

    assert.ok(state.length > 0, "expected OAuth state in Google authorize URL");
    assert.equal(redirectUri, `${baseUrl}/api/auth/callback/google`);

    const encodedUser = encodeURIComponent(userKey);

    const code =
      nonce.length > 0 ? `mock_code_${encodedUser}__nonce_${nonce}` : `mock_code_${encodedUser}`;

    const callbackUrl = new URL(redirectUri);

    callbackUrl.searchParams.set("code", code);
    callbackUrl.searchParams.set("state", state);

    return { googleAuthorizeUrl, callbackUrl };
  });

/** The whole mock Google sign-in: {@link startMockGoogleSignIn}, then its callback. */
export const signInWithMockGoogle = (
  baseUrl: string,
  jar: BrowserJar,
  userKey: string,
  oauthQuery: Option.Option<string> = Option.none(),
): Effect.Effect<MockGoogleSignInResult, AppError> =>
  Effect.gen(function* () {
    const { callbackUrl, googleAuthorizeUrl } = yield* startMockGoogleSignIn(
      baseUrl,
      jar,
      userKey,
      oauthQuery,
    );

    const cbRes = yield* jar.send(callbackUrl.toString());

    return {
      googleAuthorizeUrl,
      callbackStatus: cbRes.status,
      callbackLocation: cbRes.location,
    };
  });

/**
 * Signs in via mock Google and loads `GET /` so the user's Space is provisioned, returning the
 * workspace `spaceId` and workspace page HTML.
 */
export const createWorkspaceWithMockGoogle = (
  baseUrl: string,
  jar: BrowserJar,
  userKey: string,
): Effect.Effect<{ readonly spaceId: string; readonly workspaceHtml: string }, AppError> =>
  Effect.gen(function* () {
    const signIn = yield* signInWithMockGoogle(baseUrl, jar, userKey);

    assert.equal(signIn.callbackStatus, 302, "expected 302 from /api/auth/callback/google");

    const homeLoc = Option.getOrElse(signIn.callbackLocation, () => "/");
    const homeUrl = new URL(homeLoc, baseUrl).toString();
    const home = yield* jar.send(homeUrl);

    assert.equal(home.status, 200, `GET ${homeUrl} returned ${home.status}: ${home.body}`);

    const spaceId = extractWorkspaceId(home.body);

    assert.ok(spaceId.length > 0, `expected workspace-id on /: ${home.body}`);

    return { spaceId, workspaceHtml: home.body };
  });

/**
 * Follows an `/api/auth/oauth2/authorize?...` URL with a signed-in `jar`, renders `/consent`,
 * verifies it names the client and redirect URI, submits approval, and returns the callback URL.
 */
export const approveConsentInBrowser = (
  baseUrl: string,
  jar: BrowserJar,
  authorizeUrl: URL,
  expectedClientName?: string,
): Effect.Effect<URL, AppError> =>
  Effect.gen(function* () {
    const authRes = yield* jar.send(authorizeUrl.toString());

    assert.equal(authRes.status, 302, `authorize returned ${authRes.status}: ${authRes.body}`);

    let nextLoc = Option.getOrThrow(authRes.location);

    // If Better Auth already sent us directly to the client callback (already consented), return it.
    if (Str.startsWith("http://127.0.0.1")(nextLoc) && !Str.startsWith(baseUrl)(nextLoc)) {
      return new URL(nextLoc);
    }

    let consentUrl = new URL(nextLoc, baseUrl);
    let consentPage = yield* jar.send(consentUrl.toString());

    // If redirected once more (e.g. /consent), follow once.
    if (consentPage.status === 302 && Option.isSome(consentPage.location)) {
      nextLoc = consentPage.location.value;
      consentUrl = new URL(nextLoc, baseUrl);
      consentPage = yield* jar.send(consentUrl.toString());
    }

    assert.equal(
      consentPage.status,
      200,
      `consent page returned ${consentPage.status}: ${consentPage.body}`,
    );

    if (expectedClientName !== undefined) {
      assert.ok(
        Str.includes(expectedClientName)(consentPage.body),
        `expected consent page to name client "${expectedClientName}"`,
      );
    }

    const csrf = extractInput(consentPage.body, "csrf");
    const oauthQuery = extractInput(consentPage.body, "oauth_query");

    assert.ok(csrf.length > 0, "expected CSRF token on /consent");
    assert.ok(oauthQuery.length > 0, "expected signed oauth_query on /consent");

    const approved = yield* postForm(jar, baseUrl, "/consent", {
      csrf,
      oauth_query: oauthQuery,
      decision: "approve",
    });

    assert.equal(
      approved.status,
      302,
      `POST /consent returned ${approved.status}: ${approved.body}`,
    );

    const callbackLocation = Option.getOrThrow(approved.location);

    return new URL(callbackLocation);
  });

/** Revokes a grant from the workspace page (`GET /` -> `POST /grants/revoke`). */
export const revokeGrantInBrowser = (
  baseUrl: string,
  jar: BrowserJar,
  grantId?: string,
): Effect.Effect<string, AppError> =>
  Effect.gen(function* () {
    const home = yield* jar.send(`${baseUrl}/`);

    assert.equal(home.status, 200, `GET / returned ${home.status}: ${home.body}`);

    const csrf = extractInput(home.body, "csrf");
    const ids = extractGrantIds(home.body);
    const target = grantId ?? ids[0] ?? "";

    assert.ok(target.length > 0, "expected at least one grantId on workspace page");

    const revoked = yield* postForm(jar, baseUrl, "/grants/revoke", {
      csrf,
      grantId: target,
    });

    assert.equal(revoked.status, 302, `POST /grants/revoke returned ${revoked.status}`);

    return target;
  });

export interface SdkProviderBox {
  client: Option.Option<OAuthClientInformationMixed>;
  tokens: Option.Option<OAuthTokens>;
  verifier: Option.Option<string>;
  authUrl: Option.Option<URL>;
}

export interface SdkProviderPair {
  readonly provider: OAuthClientProvider;
  readonly box: SdkProviderBox;
}

/** An in-memory `@modelcontextprotocol/sdk` `OAuthClientProvider` for workerd tests. */
export const sdkProvider = (
  redirectUrl: string,
  state: string,
  clientName: string,
): SdkProviderPair => {
  const box: SdkProviderBox = {
    client: Option.none(),
    tokens: Option.none(),
    verifier: Option.none(),
    authUrl: Option.none(),
  };

  const clientMetadata: OAuthClientMetadata = {
    client_name: clientName,
    redirect_uris: [redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "manual offline_access",
  };

  const provider: OAuthClientProvider = {
    redirectUrl,
    clientMetadata,
    state: () => state,
    clientInformation: () => Option.getOrUndefined(box.client),
    saveClientInformation: (info) => {
      box.client = Option.some(info);
    },
    tokens: () => Option.getOrUndefined(box.tokens),
    saveTokens: (tokens) => {
      box.tokens = Option.some(tokens);
    },
    redirectToAuthorization: (authUrl) => {
      box.authUrl = Option.some(authUrl);
    },
    saveCodeVerifier: (verifier) => {
      box.verifier = Option.some(verifier);
    },
    codeVerifier: () => Option.getOrThrow(box.verifier),
  };

  return { provider, box };
};
