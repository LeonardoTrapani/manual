import assert from "node:assert/strict";
import { createSecureServer } from "node:http2";
import { describe, it } from "node:test";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Context, Effect, FileSystem, Layer, Match, Option, Path, Queue, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";
import { randomBase64Url, sha256Base64Url } from "manual/src/core/ids.ts";
import { jsonText } from "manual/src/core/json.ts";
import { chromium, type Page } from "playwright-core";

import { runningStack, stateDirectory } from "./fixtures/stack.ts";

/**
 * Real headless Chromium end-to-end test against real workerd pages.
 *
 * Drives the actual HTML pages, buttons, forms, mock Google sign-in redirect interception, CSP
 * directives, Referrer-Policy, cross-origin OAuth redirects (loopback, cross-origin HTTPS over
 * real TLS with a 308 hop, and `cursor://`), deny, revoke, sign-out, returning sign-in, and the
 * sign-up capacity cap page (`/full`). Never contacts real Google.
 */

const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const RegisteredClient = Schema.Struct({
  client_id: Schema.String,
});

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  token_type: Schema.Literal("Bearer"),
  expires_in: Schema.Finite,
  scope: Schema.String,
});

interface CallbackHit {
  readonly url: URL;
  readonly referer: Option.Option<string>;
}

const makePkce = () => {
  const verifier = randomBase64Url(48);

  return { verifier, challenge: sha256Base64Url(verifier) };
};

const portOf = (address: (typeof HttpServer.HttpServer)["Service"]["address"]) =>
  Match.value(address).pipe(
    Match.tag("InetAddressV4", (addr) => addr.port),
    Match.tag("InetAddressV6", (addr) => addr.port),
    Match.orElse(() => 0),
  );

const callbackApp = (baseOrigin: string, bodyText: string, hits: Queue.Queue<CallbackHit>) =>
  Effect.interruptible(
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const target = new URL(req.url, baseOrigin);

      yield* Queue.offer(hits, {
        url: target,
        referer: Option.fromUndefinedOr(req.headers.referer),
      });

      return HttpServerResponse.text(bodyText, { status: 200, contentType: "text/plain" });
    }),
  );

const startHttpCallback = () =>
  Effect.gen(function* () {
    const hits = yield* Queue.unbounded<CallbackHit>();
    const serverContext = yield* Layer.build(NodeHttpServer.layerTest);
    const server = Context.get(serverContext, HttpServer.HttpServer);

    yield* server.serve(callbackApp("http://127.0.0.1", "LOOPBACK_CALLBACK_OK", hits));
    const port = portOf(server.address);

    return { port, url: `http://127.0.0.1:${port}/cb`, hits };
  });

const startHttpsCallback = (
  host: string,
  extraRoutes: (target: URL) => Option.Option<HttpServerResponse.HttpServerResponse> = () =>
    Option.none(),
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-tls-" });
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");

    const proc = yield* ChildProcess.make(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        `/CN=${host}`,
      ],
      { forceKillAfter: "5 seconds" },
    );

    const code = yield* proc.exitCode;

    assert.equal(code, 0, "openssl self-signed cert generation failed");

    const key = yield* fs.readFileString(keyPath);
    const cert = yield* fs.readFileString(certPath);
    const hits = yield* Queue.unbounded<CallbackHit>();

    const server = yield* NodeHttpServer.make(
      () => createSecureServer({ key, cert, allowHTTP1: true }),
      { host: "127.0.0.1", port: 0 },
    );

    const app = Effect.interruptible(
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const target = new URL(req.url, `https://${host}`);

        yield* Queue.offer(hits, {
          url: target,
          referer: Option.fromUndefinedOr(req.headers.referer),
        });

        return Option.getOrElse(extraRoutes(target), () =>
          HttpServerResponse.text("HTTPS_CALLBACK_OK", {
            status: 200,
            contentType: "text/plain",
          }),
        );
      }),
    );

    yield* server.serve(app);
    const port = portOf(server.address);

    return {
      port,
      origin: `https://${host}:${port}`,
      url: `https://${host}:${port}/oauth/cb`,
      hits,
    };
  });

/** The next hit on `pathname`, skipping the others this callback server saw before it. */
const takeHitAt = (hits: Queue.Queue<CallbackHit>, pathname: string) =>
  Queue.take(hits).pipe(Effect.repeat({ until: (hit) => hit.url.pathname === pathname }));

const registerClient = (baseUrl: string, redirectUris: ReadonlyArray<string>, clientName: string) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      client_name: clientName,
      redirect_uris: [...redirectUris],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "manual offline_access",
    });

    const response = yield* HttpClient.execute(
      HttpClientRequest.post(`${baseUrl}/api/auth/oauth2/register`).pipe(
        HttpClientRequest.bodyText(body, "application/json"),
      ),
    );

    const text = yield* response.text;

    assert.equal(response.status, 201, text);

    return yield* Schema.decodeEffect(Schema.fromJsonString(RegisteredClient))(text);
  });

const exchangeCode = (
  baseUrl: string,
  params: {
    readonly code: string;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly verifier: string;
  },
) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(
      HttpClientRequest.post(`${baseUrl}/api/auth/oauth2/token`).pipe(
        HttpClientRequest.bodyUrlParams(
          new URLSearchParams({
            grant_type: "authorization_code",
            code: params.code,
            client_id: params.clientId,
            redirect_uri: params.redirectUri,
            code_verifier: params.verifier,
            resource: `${baseUrl}/mcp`,
          }),
        ),
      ),
    );

    const text = yield* response.text;

    assert.equal(response.status, 200, text);

    return yield* Schema.decodeEffect(Schema.fromJsonString(TokenResponse))(text);
  });

const pingMcp = (baseUrl: string, accessToken: string) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "manual_list", arguments: {} },
    });

    const response = yield* HttpClient.execute(
      HttpClientRequest.post(`${baseUrl}/mcp`).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${accessToken}`),
        HttpClientRequest.bodyText(body, "application/json"),
      ),
    );

    return response.status;
  });

const buildAuthorizeUrl = (
  baseUrl: string,
  input: {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly challenge: string;
    readonly state: string;
  },
) => {
  const url = new URL(`${baseUrl}/api/auth/oauth2/authorize`);

  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", "manual offline_access");
  url.searchParams.set("resource", `${baseUrl}/mcp`);
  url.searchParams.set("state", input.state);

  return url.toString();
};

const assertPageSecurityHeaders = (
  headers: Readonly<Record<string, string>>,
  expect: {
    readonly formAction: Option.Option<string>;
  },
) => {
  const csp = headers["content-security-policy"] ?? "";

  assert.equal(headers["referrer-policy"], "same-origin");
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["x-frame-options"], "DENY");
  assert.equal(headers["x-content-type-options"], "nosniff");
  assert.match(csp, /default-src 'none'/u);
  assert.match(csp, /frame-ancestors 'none'/u);
  assert.match(csp, /base-uri 'none'/u);

  Option.match(expect.formAction, {
    onNone: () => {
      assert.doesNotMatch(csp, /form-action/u);
    },
    onSome: (expected) => {
      assert.ok(
        Str.includes(`form-action ${expected}`)(csp),
        `expected CSP form-action "${expected}" in: ${csp}`,
      );
    },
  });
};

/**
 * Intercepts `POST /signin/google` responses in Chromium before the browser follows the `302`
 * redirect to `accounts.google.com`, preserving every `Set-Cookie` header from workerd while
 * rewriting `Location` straight back to `/api/auth/callback/google?code=mock_code_<user>&state=<state>`.
 * Combined with `--host-resolver-rules` mapping `accounts.google.com` to loopback, Chromium never
 * contacts real Google.
 */
const interceptMockGoogle = (page: Page, getUser: () => string) =>
  Effect.promise(() =>
    page.route("**/signin/google", (route) =>
      route.fetch({ maxRedirects: 0 }).then((response) => {
        const location = response.headers().location ?? "";
        const target = new URL(location);

        assert.equal(target.hostname, "accounts.google.com");

        const state = target.searchParams.get("state") ?? "";
        const nonce = target.searchParams.get("nonce") ?? "";
        const redirectUri = target.searchParams.get("redirect_uri") ?? "";
        const encodedUser = encodeURIComponent(getUser());

        const code =
          nonce.length > 0
            ? `mock_code_${encodedUser}__nonce_${nonce}`
            : `mock_code_${encodedUser}`;

        const cb = new URL(redirectUri);

        cb.searchParams.set("code", code);
        cb.searchParams.set("state", state);

        return route.fulfill({
          response,
          status: 302,
          headers: {
            ...response.headers(),
            location: cb.toString(),
          },
        });
      }),
    ),
  );

describe("Real Chromium walkthrough against workerd", () => {
  it("completes Google sign-in, loopback & https & cursor callbacks, deny, revoke, sign-out, returning sign-in, and full cap page", () =>
    Effect.gen(function* () {
      const HTTPS_CLIENT_HOST = "oauth-client.test";
      const HTTPS_HOP_HOST = "oauth-hop.test";
      const dir = yield* stateDirectory;
      const url = yield* runningStack(dir, { env: { MANUAL_MAX_SIGNUPS: "1" } });
      const loopbackCb = yield* startHttpCallback();
      const httpsHopCb = yield* startHttpsCallback(HTTPS_HOP_HOST);

      const httpsCb = yield* startHttpsCallback(HTTPS_CLIENT_HOST, (target) => {
        if (target.pathname === "/oauth/hop") {
          return Option.some(
            HttpServerResponse.empty({
              status: 308,
              headers: { location: `${httpsHopCb.origin}/oauth/done${target.search}` },
            }),
          );
        }

        if (target.pathname === "/oauth/to-cursor") {
          return Option.some(
            HttpServerResponse.empty({
              status: 302,
              headers: {
                location: `cursor://anysphere.cursor-mcp/oauth/callback${target.search}`,
              },
            }),
          );
        }

        return Option.none();
      });

      const loopbackClient = yield* registerClient(url, [loopbackCb.url], "Loopback Agent");
      const hopRedirectUri = `${httpsCb.origin}/oauth/hop`;
      const toCursorRedirectUri = `${httpsCb.origin}/oauth/to-cursor`;

      const httpsClient = yield* registerClient(
        url,
        [httpsCb.url, hopRedirectUri, toCursorRedirectUri],
        "Cloud Agent",
      );

      const browser = yield* Effect.acquireRelease(
        Effect.promise(() =>
          chromium.launch({
            headless: true,
            args: [
              `--host-resolver-rules=MAP ${HTTPS_CLIENT_HOST} 127.0.0.1, MAP ${HTTPS_HOP_HOST} 127.0.0.1, MAP accounts.google.com 127.0.0.1`,
            ],
          }),
        ),
        (launched) => Effect.promise(() => launched.close()),
      );

      const context = yield* Effect.acquireRelease(
        Effect.promise(() => browser.newContext({ ignoreHTTPSErrors: true })),
        (ctx) => Effect.promise(() => ctx.close()),
      );

      const page = yield* Effect.promise(() => context.newPage());
      let currentUser = "Browser Alice";

      yield* interceptMockGoogle(page, () => currentUser);

      // 1. Signed out, `/` is the public homepage; its sign-in link leads to `/signin`, which omits
      //    CSP `form-action` so the Google redirect succeeds in Chromium.
      const homeRes = yield* Effect.promise(() => page.goto(`${url}/`));

      assert.ok(homeRes !== null);
      assert.equal(homeRes.status(), 200);
      assert.equal(new URL(page.url()).pathname, "/");

      const [signInRes] = yield* Effect.promise(() =>
        Promise.all([
          page.waitForResponse((response) => new URL(response.url()).pathname === "/signin"),
          page.getByRole("link", { name: "Sign in" }).click(),
        ]),
      );

      assert.equal(new URL(page.url()).pathname, "/signin");
      assertPageSecurityHeaders(signInRes.headers(), { formAction: Option.none() });

      // 2. Click "Continue with Google" -> intercepted Google callback -> `/` workspace page.
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForURL((u) => u.pathname === "/"),
          page.getByRole("button", { name: "Continue with Google" }).click(),
        ]),
      );

      const workspaceBody = yield* Effect.promise(() => page.content());

      assert.ok(Str.includes("Browser Alice")(workspaceBody));
      assert.ok(Str.includes("browser-alice@synthetic.invalid")(workspaceBody));

      const homeCheck = yield* Effect.promise(() => page.reload());

      assert.ok(homeCheck !== null);
      assertPageSecurityHeaders(homeCheck.headers(), { formAction: Option.some("'self'") });

      // 3. Loopback OAuth flow in real Chromium: authorize -> `/consent` -> Approve -> loopback cb.
      const loopbackPkce = makePkce();
      const loopbackState = randomBase64Url(12);

      const consentRes = yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: loopbackClient.client_id,
            redirectUri: loopbackCb.url,
            challenge: loopbackPkce.challenge,
            state: loopbackState,
          }),
        ),
      );

      assert.ok(consentRes !== null);
      assert.equal(new URL(page.url()).pathname, "/consent");
      assertPageSecurityHeaders(consentRes.headers(), { formAction: Option.none() });

      const consentHtml = yield* Effect.promise(() => page.content());

      assert.ok(Str.includes("Loopback Agent")(consentHtml));
      assert.ok(Str.includes(loopbackCb.url)(consentHtml));

      yield* Effect.promise(() =>
        Promise.all([
          page.waitForURL((u) => Str.startsWith(loopbackCb.url)(u.href)),
          page.getByRole("button", { name: "Approve" }).click(),
        ]),
      );

      const loopbackHit = yield* Queue.take(loopbackCb.hits);

      assert.equal(loopbackHit.url.searchParams.get("state"), loopbackState);
      assert.ok(Option.isNone(loopbackHit.referer), "no Referer sent across origins");

      const loopbackTokens = yield* exchangeCode(url, {
        code: loopbackHit.url.searchParams.get("code") ?? "",
        clientId: loopbackClient.client_id,
        redirectUri: loopbackCb.url,
        verifier: loopbackPkce.verifier,
      });

      const loopbackMcpStatus = yield* pingMcp(url, loopbackTokens.access_token);

      assert.equal(loopbackMcpStatus, 200);

      // 4. Cross-origin HTTPS callback with 308 hop in real Chromium.
      const hopPkce = makePkce();
      const hopState = randomBase64Url(12);

      yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: httpsClient.client_id,
            redirectUri: hopRedirectUri,
            challenge: hopPkce.challenge,
            state: hopState,
          }),
        ),
      );

      assert.equal(new URL(page.url()).pathname, "/consent");

      yield* Effect.promise(() =>
        Promise.all([
          page.waitForURL((u) => Str.startsWith(`${httpsHopCb.origin}/oauth/done`)(u.href)),
          page.getByRole("button", { name: "Approve" }).click(),
        ]),
      );

      const hopHit = yield* Queue.take(httpsHopCb.hits);

      assert.equal(hopHit.url.searchParams.get("state"), hopState);

      const hopTokens = yield* exchangeCode(url, {
        code: hopHit.url.searchParams.get("code") ?? "",
        clientId: httpsClient.client_id,
        redirectUri: hopRedirectUri,
        verifier: hopPkce.verifier,
      });

      const hopMcpStatus = yield* pingMcp(url, hopTokens.access_token);

      assert.equal(hopMcpStatus, 200);

      // 5. Deny on `/consent` redirects with `error=access_denied`.
      const denyClient = yield* registerClient(url, [httpsCb.url], "Denied Agent");
      const denyPkce = makePkce();
      const denyState = randomBase64Url(12);

      yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: denyClient.client_id,
            redirectUri: httpsCb.url,
            challenge: denyPkce.challenge,
            state: denyState,
          }),
        ),
      );

      assert.equal(new URL(page.url()).pathname, "/consent");

      yield* Effect.promise(() =>
        Promise.all([
          page.waitForURL((u) => Str.startsWith(httpsCb.url)(u.href)),
          page.getByRole("button", { name: "Deny" }).click(),
        ]),
      );

      // The same server saw step 4's `/oauth/hop`: the deny is the hit on the client's callback.
      const denyHit = yield* takeHitAt(httpsCb.hits, new URL(httpsCb.url).pathname);

      assert.equal(denyHit.url.searchParams.get("error"), "access_denied");
      assert.equal(denyHit.url.searchParams.get("state"), denyState);

      // 6. Revoke on `/` immediately kills the active OAuth token on `/mcp`.
      yield* Effect.promise(() => page.goto(`${url}/`));

      const revokeButtons = page.getByRole("button", { name: "Revoke" });
      const countBefore = yield* Effect.promise(() => revokeButtons.count());

      assert.ok(
        countBefore >= 2,
        `expected at least 2 grants on workspace page, got ${countBefore}`,
      );

      for (let i = 0; i < countBefore; i += 1) {
        yield* Effect.promise(() =>
          Promise.all([
            page.waitForURL((u) => u.pathname === "/"),
            page.getByRole("button", { name: "Revoke" }).first().click(),
          ]),
        );
      }

      const revokedLoopbackStatus = yield* pingMcp(url, loopbackTokens.access_token);
      const revokedHopStatus = yield* pingMcp(url, hopTokens.access_token);

      assert.equal(revokedLoopbackStatus, 401);
      assert.equal(revokedHopStatus, 401);

      // 7. Sign out from `/` -> returns to `/signin`.
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForURL((u) => u.pathname === "/signin"),
          page.getByRole("button", { name: "Sign out" }).click(),
        ]),
      );

      // 8. Existing user Alice can still sign back in while MANUAL_MAX_SIGNUPS=1 is full.
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForURL((u) => u.pathname === "/"),
          page.getByRole("button", { name: "Continue with Google" }).click(),
        ]),
      );

      yield* Effect.promise(() =>
        Promise.all([
          page.waitForURL((u) => u.pathname === "/signin"),
          page.getByRole("button", { name: "Sign out" }).click(),
        ]),
      );

      // 9. Second user Bob hits the capacity cap and lands on `/full` ("Manual is full for now").
      currentUser = "Browser Bob";

      yield* Effect.promise(() =>
        Promise.all([
          page.waitForURL((u) => u.pathname === "/full"),
          page.getByRole("button", { name: "Continue with Google" }).click(),
        ]),
      );

      const fullHtml = yield* Effect.promise(() => page.content());

      assert.ok(Str.includes("Manual is full for now")(fullHtml));
    }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise));
});
