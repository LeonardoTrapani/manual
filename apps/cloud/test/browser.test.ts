import assert from "node:assert/strict";
import { createSecureServer } from "node:http2";
import { describe, it } from "node:test";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Path,
  Queue,
  Result,
  Schema,
} from "effect";
import * as Arr from "effect/Array";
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
import { chromium } from "playwright-core";

import { decoded, operator } from "./fixtures/clients.ts";
import { browserSoftwareAuthenticatorInitScript } from "./fixtures/softwareAuthenticator.ts";
import { runningStack, stateDirectory } from "./fixtures/stack.ts";

/**
 * Real headless Chromium end-to-end test against real workerd pages.
 *
 * Drives the actual HTML pages, buttons, forms, WebAuthn ceremonies (via
 * `browserSoftwareAuthenticatorInitScript`), CSP directives, Referrer-Policy, and cross-origin
 * OAuth redirects (loopback on a random port, cross-origin HTTPS over real TLS, and `cursor://`).
 */

const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const InviteCreated = Schema.Struct({
  invite: Schema.Struct({ id: Schema.String, code: Schema.String }),
});

const RegisteredClient = Schema.Struct({
  client_id: Schema.String,
  client_name: Schema.String,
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

const registerClient = (baseUrl: string, redirectUris: ReadonlyArray<string>, clientName: string) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      client_name: clientName,
      redirect_uris: [...redirectUris],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "manual",
    });

    const response = yield* HttpClient.execute(
      HttpClientRequest.post(`${baseUrl}/register`).pipe(
        HttpClientRequest.setHeader("content-type", "application/json"),
        HttpClientRequest.bodyText(body),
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
      HttpClientRequest.post(`${baseUrl}/token`).pipe(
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
        HttpClientRequest.setHeader("content-type", "application/json"),
        HttpClientRequest.bodyText(body),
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
  const url = new URL(`${baseUrl}/authorize`);

  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", "manual");
  url.searchParams.set("resource", `${baseUrl}/mcp`);
  url.searchParams.set("state", input.state);

  return url.toString();
};

const assertPageSecurityHeaders = (
  headers: Readonly<Record<string, string>>,
  expect: {
    readonly connectSelf: boolean;
    readonly formAction: Option.Option<string>;
    readonly hasScript: boolean;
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

  if (expect.hasScript) {
    assert.match(csp, /script-src 'nonce-[^']+'/u);
  } else {
    assert.doesNotMatch(csp, /script-src/u);
  }

  if (expect.connectSelf) {
    assert.match(csp, /connect-src 'self'/u);
  } else {
    assert.doesNotMatch(csp, /connect-src/u);
  }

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

describe("Real Chromium walkthrough against workerd", () => {
  it("completes create, long returnTo, loopback & https & cursor callbacks, deny, revoke, signout, signin, recover, and CSRF/Origin checks", () =>
    Effect.gen(function* () {
      const HTTPS_CLIENT_HOST = "oauth-client.test";
      const HTTPS_HOP_HOST = "oauth-hop.test";
      const dir = yield* stateDirectory;
      const url = yield* runningStack(dir);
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

      const inviteAnswer = yield* operator(url, "POST", "/invites", { label: "Browser Alice" });
      const { invite } = yield* decoded(inviteAnswer, InviteCreated);

      // Register loopback client with extra long redirect URLs so client_id is ~900 chars.
      const paddingA = Str.repeat(160)("a");
      const paddingB = Str.repeat(160)("b");

      const loopbackClient = yield* registerClient(
        url,
        [
          "http://127.0.0.1:1/cb",
          `https://pad-one.example/${paddingA}`,
          `https://pad-two.example/${paddingB}`,
        ],
        "Loopback Agent",
      );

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
              `--host-resolver-rules=MAP ${HTTPS_CLIENT_HOST} 127.0.0.1, MAP ${HTTPS_HOP_HOST} 127.0.0.1`,
            ],
          }),
        ),
        (launched) => Effect.promise(() => launched.close()),
      );

      const context = yield* Effect.acquireRelease(
        Effect.promise(() => browser.newContext({ ignoreHTTPSErrors: true })),
        (ctx) => Effect.promise(() => ctx.close()),
      );

      yield* Effect.promise(() => context.addInitScript(browserSoftwareAuthenticatorInitScript()));

      const page = yield* Effect.promise(() => context.newPage());
      const consoleErrors: Array<string> = [];

      const capturedHeaders: Array<{
        readonly page: string;
        readonly headers: Readonly<Record<string, string>>;
        readonly expect: {
          readonly connectSelf: boolean;
          readonly formAction: Option.Option<string>;
          readonly hasScript: boolean;
        };
      }> = [];

      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      // --- 1. Start from a maximally long /authorize (> 2048 chars), create workspace with invite ---
      const pkce1 = makePkce();
      const longState = `st_${Str.repeat(509)("s")}`;
      const longRedirect = `${loopbackCb.url}?p=${Str.repeat(460)("q")}`;

      const longStateClient = yield* registerClient(
        url,
        [
          `http://127.0.0.1:1/cb?p=${Str.repeat(460)("q")}`,
          `https://pad-three.example/${Str.repeat(120)("c")}`,
        ],
        "Long ReturnTo Agent",
      );

      const veryLongAuthorizeUrl = buildAuthorizeUrl(url, {
        clientId: longStateClient.client_id,
        redirectUri: longRedirect,
        challenge: pkce1.challenge,
        state: longState,
      });

      const veryLongPathAndQuery = `${new URL(veryLongAuthorizeUrl).pathname}${new URL(veryLongAuthorizeUrl).search}`;

      assert.ok(
        veryLongPathAndQuery.length > 2048,
        `expected >2048 char authorize URL, got ${veryLongPathAndQuery.length}`,
      );

      const signinResp = yield* Effect.promise(() => page.goto(veryLongAuthorizeUrl));

      assert.ok(signinResp !== null);
      assert.equal(new URL(page.url()).pathname, "/signin");
      capturedHeaders.push({
        page: "GET /signin",
        headers: signinResp.headers(),
        expect: { connectSelf: true, formAction: Option.some("'self'"), hasScript: true },
      });

      // Click through to /create preserving returnTo
      const [createResp] = yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation(), page.click("#link-create")]),
      );

      assert.ok(createResp !== null);
      assert.equal(new URL(page.url()).pathname, "/create");
      capturedHeaders.push({
        page: "GET /create",
        headers: createResp.headers(),
        expect: { connectSelf: true, formAction: Option.some("'self'"), hasScript: true },
      });

      yield* Effect.promise(() => page.fill("#invite-code", invite.code));
      yield* Effect.promise(() => page.fill("#workspace-label", "Browser Studio"));

      const [showRecoveryResp] = yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#passkey-create-btn"),
        ]),
      );

      assert.ok(showRecoveryResp !== null);
      assert.equal(showRecoveryResp.status(), 200);
      capturedHeaders.push({
        page: "POST /create/complete (show-recovery-key)",
        headers: showRecoveryResp.headers(),
        expect: { connectSelf: false, formAction: Option.some("'self'"), hasScript: true },
      });

      const initialRecoveryKey =
        (yield* Effect.promise(() => page.locator("#recovery-key").textContent())) ?? "";

      assert.ok(Str.startsWith("mnl_rec_")(initialRecoveryKey));

      yield* Effect.promise(() => page.check("#recovery-saved-checkbox"));

      // Continuing from show-recovery-key MUST return to the >2048-char /authorize consent page!
      const [consentResp] = yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#continue-btn")]),
      );

      assert.ok(consentResp !== null);
      assert.equal(new URL(page.url()).pathname, "/authorize");
      capturedHeaders.push({
        page: "GET /authorize (loopback consent)",
        headers: consentResp.headers(),
        expect: { connectSelf: false, formAction: Option.none(), hasScript: false },
      });

      const consentClientText = yield* Effect.promise(() =>
        page.locator("#consent-client-name").textContent(),
      );

      assert.equal(consentClientText, "Long ReturnTo Agent");

      const permissions = yield* Effect.promise(() =>
        page.locator("#consent-permissions li").allTextContents(),
      );

      assert.deepEqual(permissions, [
        "View projects, sessions, documents and revision history",
        "Read handwritten notes and view ink and full-page images",
        "Publish and update documents and mark notes as seen or resolved",
        "Export documents as PDFs or full archives",
        "Download a backup of the entire workspace",
        "Use a one-time upload link to restore a backup only if this workspace is empty",
        "Check workspace status, see paired tablets and create one-time codes to pair new tablets",
        "Subscribe to inbox updates for unread notes",
        "Subscribe to activity notifications at approved sites if webhooks are enabled",
      ]);

      // --- 2. Approve loopback callback on random port ---
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#consent-approve-btn"),
        ]),
      );

      const hit1 = yield* Queue.take(loopbackCb.hits).pipe(Effect.timeout("10 seconds"));

      assert.ok(Option.isNone(hit1.referer), "no Referer may be sent to loopback callback");
      assert.equal(hit1.url.searchParams.get("iss"), url);
      assert.equal(hit1.url.searchParams.get("state"), longState);
      const code1 = hit1.url.searchParams.get("code") ?? "";

      assert.ok(Str.startsWith("mnl_cod_")(code1));

      const tokens1 = yield* exchangeCode(url, {
        code: code1,
        clientId: longStateClient.client_id,
        redirectUri: longRedirect,
        verifier: pkce1.verifier,
      });

      const mcpStatus1 = yield* pingMcp(url, tokens1.access_token);

      assert.equal(mcpStatus1, 200);

      // --- 3. Deny an agent ---
      const pkceDeny = makePkce();

      yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: loopbackClient.client_id,
            redirectUri: loopbackCb.url,
            challenge: pkceDeny.challenge,
            state: "deny-state",
          }),
        ),
      );
      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#consent-deny-btn")]),
      );

      const deniedHit = yield* Queue.take(loopbackCb.hits).pipe(Effect.timeout("10 seconds"));

      assert.ok(Option.isNone(deniedHit.referer));
      assert.equal(deniedHit.url.searchParams.get("error"), "access_denied");
      assert.equal(deniedHit.url.searchParams.get("iss"), url);
      assert.equal(deniedHit.url.searchParams.get("state"), "deny-state");

      // --- 4. Approve a cross-origin HTTPS callback over real TLS ---
      const pkceHttps = makePkce();

      const httpsAuthResp = yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: httpsClient.client_id,
            redirectUri: httpsCb.url,
            challenge: pkceHttps.challenge,
            state: "https-state",
          }),
        ),
      );

      assert.ok(httpsAuthResp !== null);
      capturedHeaders.push({
        page: "GET /authorize (https consent)",
        headers: httpsAuthResp.headers(),
        expect: { connectSelf: false, formAction: Option.none(), hasScript: false },
      });

      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#consent-approve-btn"),
        ]),
      );

      const httpsHit = yield* Queue.take(httpsCb.hits).pipe(Effect.timeout("10 seconds"));

      assert.ok(Option.isNone(httpsHit.referer), "no Referer may be sent to cross-origin HTTPS");
      assert.equal(httpsHit.url.searchParams.get("iss"), url);
      assert.equal(httpsHit.url.searchParams.get("state"), "https-state");
      const httpsCode = httpsHit.url.searchParams.get("code") ?? "";

      const httpsTokens = yield* exchangeCode(url, {
        code: httpsCode,
        clientId: httpsClient.client_id,
        redirectUri: httpsCb.url,
        verifier: pkceHttps.verifier,
      });

      const httpsMcpStatus = yield* pingMcp(url, httpsTokens.access_token);

      assert.equal(httpsMcpStatus, 200);

      // --- 4b. Approve an HTTPS callback that 308-forwards to a second origin (like www.cursor.com -> cursor.com) ---
      const pkceHop = makePkce();

      yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: httpsClient.client_id,
            redirectUri: hopRedirectUri,
            challenge: pkceHop.challenge,
            state: "hop-state",
          }),
        ),
      );

      const hopNav = yield* Effect.tryPromise({
        try: () =>
          Promise.all([
            page.waitForNavigation({ timeout: 5_000 }),
            page.click("#consent-approve-btn"),
          ]),
        catch: String,
      }).pipe(Effect.result);

      assert.ok(
        Result.isSuccess(hopNav),
        `308 cross-origin hop failed (consoleErrors=${Arr.join(consoleErrors, " | ")})`,
      );

      const hopFirstHit = yield* Queue.take(httpsCb.hits).pipe(Effect.timeout("5 seconds"));

      assert.equal(hopFirstHit.url.pathname, "/oauth/hop");
      assert.ok(Option.isNone(hopFirstHit.referer));

      const hopSecondHit = yield* Queue.take(httpsHopCb.hits).pipe(Effect.timeout("5 seconds"));

      assert.equal(hopSecondHit.url.pathname, "/oauth/done");
      assert.equal(hopSecondHit.url.searchParams.get("iss"), url);
      assert.equal(hopSecondHit.url.searchParams.get("state"), "hop-state");

      const hopTokens = yield* exchangeCode(url, {
        code: hopSecondHit.url.searchParams.get("code") ?? "",
        clientId: httpsClient.client_id,
        redirectUri: hopRedirectUri,
        verifier: pkceHop.verifier,
      });

      const hopMcpStatus = yield* pingMcp(url, hopTokens.access_token);

      assert.equal(hopMcpStatus, 200);

      // --- 4c. Approve an HTTPS callback that 302-forwards to a private-use scheme (cursor://) ---
      const pkceForwardCursor = makePkce();

      yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: httpsClient.client_id,
            redirectUri: toCursorRedirectUri,
            challenge: pkceForwardCursor.challenge,
            state: "forward-cursor-state",
          }),
        ),
      );

      const [forwardCursorRes] = yield* Effect.promise(() =>
        Promise.all([
          page.waitForResponse(
            (res) =>
              res.request().method() === "GET" &&
              new URL(res.url()).pathname === "/oauth/to-cursor",
          ),
          page.click("#consent-approve-btn"),
        ]),
      );

      assert.equal(forwardCursorRes.status(), 302);
      const forwardCursorHit = yield* Queue.take(httpsCb.hits).pipe(Effect.timeout("5 seconds"));

      assert.equal(forwardCursorHit.url.pathname, "/oauth/to-cursor");
      assert.ok(Option.isNone(forwardCursorHit.referer));
      yield* Effect.sleep("200 millis");
      assert.deepEqual(
        consoleErrors,
        [],
        `unexpected CSP/console errors after forwarding to cursor://: ${Arr.join(consoleErrors, " | ")}`,
      );

      // --- 4d. Consent page renders HTML special chars in client_name and redirect_uri as plain text ---
      const htmlClientName = `<b>Evil & "Agent"</b><script>window.__xss=1</script>`;
      const htmlRedirectUri = `${httpsCb.url}?tag=<b>x</b>&q="1"&s='2'`;
      const htmlClient = yield* registerClient(url, [htmlRedirectUri], htmlClientName);
      const pkceHtml = makePkce();

      yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: htmlClient.client_id,
            redirectUri: htmlRedirectUri,
            challenge: pkceHtml.challenge,
            state: "html-escape-state",
          }),
        ),
      );

      const renderedName = yield* Effect.promise(() =>
        page.locator("#consent-client-name").textContent(),
      );

      const renderedUri = yield* Effect.promise(() =>
        page.locator("#consent-redirect-uri").textContent(),
      );

      const injectedBoldCount = yield* Effect.promise(() =>
        page.locator("#consent-client-name b, #consent-redirect-uri b").count(),
      );

      const injectedScriptCount = yield* Effect.promise(() => page.locator("script").count());

      assert.equal(renderedName, htmlClientName);
      assert.equal(renderedUri, htmlRedirectUri);
      assert.equal(injectedBoldCount, 0);
      assert.equal(injectedScriptCount, 0);

      // --- 5. Approve a private-use custom scheme callback (cursor://) ---
      const cursorUri = "cursor://anysphere.cursor-mcp/oauth/callback";
      const cursorClient = yield* registerClient(url, [cursorUri], "Cursor");
      const pkceCursor = makePkce();

      const cursorConsentResp = yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: cursorClient.client_id,
            redirectUri: cursorUri,
            challenge: pkceCursor.challenge,
            state: "cursor-state",
          }),
        ),
      );

      assert.ok(cursorConsentResp !== null);
      capturedHeaders.push({
        page: "GET /authorize (cursor consent)",
        headers: cursorConsentResp.headers(),
        expect: { connectSelf: false, formAction: Option.none(), hasScript: false },
      });

      const cursorRedirectText = yield* Effect.promise(() =>
        page.locator("#consent-redirect-uri").textContent(),
      );

      assert.equal(cursorRedirectText, cursorUri);

      const [cursorAuthorizeRes] = yield* Effect.promise(() =>
        Promise.all([
          page.waitForResponse(
            (res) =>
              res.request().method() === "POST" && new URL(res.url()).pathname === "/authorize",
          ),
          page.click("#consent-approve-btn"),
        ]),
      );

      assert.equal(cursorAuthorizeRes.status(), 302);
      const cursorLocation = cursorAuthorizeRes.headers()["location"] ?? "";

      assert.ok(Str.startsWith(`${cursorUri}?`)(cursorLocation), cursorLocation);
      const cursorParsed = new URL(cursorLocation);

      assert.equal(cursorParsed.searchParams.get("iss"), url);
      assert.equal(cursorParsed.searchParams.get("state"), "cursor-state");

      const cursorTokens = yield* exchangeCode(url, {
        code: cursorParsed.searchParams.get("code") ?? "",
        clientId: cursorClient.client_id,
        redirectUri: cursorUri,
        verifier: pkceCursor.verifier,
      });

      const cursorMcpStatus = yield* pingMcp(url, cursorTokens.access_token);

      assert.equal(cursorMcpStatus, 200);

      // --- 6. Workspace home: revoke a grant, verify token stops, then sign out ---
      const homeResp = yield* Effect.promise(() => page.goto(`${url}/`));

      assert.ok(homeResp !== null);
      capturedHeaders.push({
        page: "GET / (workspace home)",
        headers: homeResp.headers(),
        expect: { connectSelf: false, formAction: Option.some("'self'"), hasScript: false },
      });

      const grantItemsBefore = yield* Effect.promise(() =>
        page.locator("#workspace-grants .manual-grant-item").count(),
      );

      assert.equal(grantItemsBefore, 4);

      const longGrantRevokeBtn = page.getByRole("button", {
        name: "Revoke Long ReturnTo Agent",
        exact: true,
      });

      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), longGrantRevokeBtn.click()]),
      );

      const grantItemsAfter = yield* Effect.promise(() =>
        page.locator("#workspace-grants .manual-grant-item").count(),
      );

      assert.equal(grantItemsAfter, 3);
      const revokedStatus = yield* pingMcp(url, tokens1.access_token);

      assert.equal(revokedStatus, 401);

      // Sign out via the real form button
      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#signout-btn")]),
      );
      assert.equal(new URL(page.url()).pathname, "/signin");

      // --- 7. Sign in with discoverable passkey ---
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#passkey-signin-btn"),
        ]),
      );
      assert.equal(new URL(page.url()).pathname, "/");
      const titleText = yield* Effect.promise(() => page.locator("#workspace-title").textContent());

      assert.equal(titleText, "Browser Studio");

      // Sign out again so we can test recovery from signed-out state
      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#signout-btn")]),
      );
      assert.equal(new URL(page.url()).pathname, "/signin");

      // --- 8. Recover workspace with recovery key -> adds passkey #2 & rotates key ---
      const [recoverResp] = yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation(), page.click("#link-recover")]),
      );

      assert.ok(recoverResp !== null);
      assert.equal(new URL(page.url()).pathname, "/recover");
      capturedHeaders.push({
        page: "GET /recover",
        headers: recoverResp.headers(),
        expect: { connectSelf: true, formAction: Option.some("'self'"), hasScript: true },
      });

      yield* Effect.promise(() => page.fill("#recovery-key-input", initialRecoveryKey));

      const [recoveredResp] = yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#passkey-recover-btn"),
        ]),
      );

      assert.ok(recoveredResp !== null);
      assert.equal(recoveredResp.status(), 200);

      const rotatedKey =
        (yield* Effect.promise(() => page.locator("#recovery-key").textContent())) ?? "";

      assert.ok(Str.startsWith("mnl_rec_")(rotatedKey));
      assert.notEqual(rotatedKey, initialRecoveryKey);

      const impactText =
        (yield* Effect.promise(() => page.locator("#recovery-impact").textContent())) ?? "";

      assert.match(impactText, /Nothing else was revoked automatically/u);

      yield* Effect.promise(() => page.check("#recovery-saved-checkbox"));
      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#continue-btn")]),
      );
      assert.equal(new URL(page.url()).pathname, "/");

      const passkeyCount = yield* Effect.promise(() =>
        page.locator("#workspace-passkeys").textContent(),
      );

      assert.equal(passkeyCount, "2");

      // --- 8b. Create a new recovery key from the workspace page, confirmed with the passkey ---
      const [newKeyResp] = yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation(), page.click("#link-new-recovery-key")]),
      );

      assert.ok(newKeyResp !== null);
      assert.equal(new URL(page.url()).pathname, "/recovery-key");
      capturedHeaders.push({
        page: "GET /recovery-key",
        headers: newKeyResp.headers(),
        expect: { connectSelf: true, formAction: Option.some("'self'"), hasScript: true },
      });

      const [newKeyShownResp] = yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#new-recovery-key-btn"),
        ]),
      );

      assert.ok(newKeyShownResp !== null);
      assert.equal(newKeyShownResp.status(), 200);
      capturedHeaders.push({
        page: "POST /recovery-key/complete (show-recovery-key)",
        headers: newKeyShownResp.headers(),
        expect: { connectSelf: false, formAction: Option.some("'self'"), hasScript: true },
      });

      const chosenKey =
        (yield* Effect.promise(() => page.locator("#recovery-key").textContent())) ?? "";

      assert.ok(Str.startsWith("mnl_rec_")(chosenKey));
      assert.notEqual(chosenKey, rotatedKey);

      // --- 8c. A lost device: the option is off until chosen, and leaves one passkey ---
      yield* Effect.promise(() => page.goto(`${url}/recover`));

      const removeOthers = page.getByLabel("A device was lost or stolen", { exact: false });

      const checkedAtFirst = yield* Effect.promise(() => removeOthers.isChecked());

      assert.equal(checkedAtFirst, false);

      yield* Effect.promise(() => page.fill("#recovery-key-input", chosenKey));
      yield* Effect.promise(() => removeOthers.check());
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#passkey-recover-btn"),
        ]),
      );

      const removedText =
        (yield* Effect.promise(() => page.locator("#recovery-impact").textContent())) ?? "";

      assert.match(removedText, /2 other passkeys were removed/u);

      // Where agents are disconnected opens beside the page, which still shows the key.
      const [workspaceTab] = yield* Effect.promise(() =>
        Promise.all([context.waitForEvent("page"), page.click("#recovery-agents-link")]),
      );

      yield* Effect.promise(() => workspaceTab.waitForLoadState());

      const remaining = yield* Effect.promise(() =>
        workspaceTab.locator("#workspace-passkeys").textContent(),
      );

      const agentsListed = yield* Effect.promise(() =>
        workspaceTab.locator("#connected-clients .manual-grant-item").count(),
      );

      assert.equal(remaining, "1");
      assert.equal(agentsListed, 3);
      const keyStillShown = yield* Effect.promise(() => page.locator("#recovery-key").isVisible());

      assert.ok(keyStillShown);
      yield* Effect.promise(() => workspaceTab.close());

      // --- 9. Protection stays: foreign Origin, Origin: null, and missing/wrong CSRF are rejected ---
      const cookies = yield* Effect.promise(() => context.cookies(url));

      const cookieHeader = Arr.join(
        Arr.map(cookies, (cookie) => `${cookie.name}=${cookie.value}`),
        "; ",
      );

      const csrfCookie = Arr.findFirst(cookies, (cookie) => cookie.name === "manual_csrf");

      const csrfValue = Option.getOrElse(
        Option.map(csrfCookie, (cookie) => cookie.value),
        () => "",
      );

      assert.ok(csrfValue.length >= 32);

      const postSignout = (headers: Readonly<Record<string, string>>, csrf: string) =>
        HttpClient.execute(
          HttpClientRequest.post(`${url}/signout`).pipe(
            HttpClientRequest.setHeaders({ cookie: cookieHeader, ...headers }),
            HttpClientRequest.bodyUrlParams(new URLSearchParams({ csrf })),
          ),
        );

      const foreignOriginRes = yield* postSignout({ origin: "https://evil.example" }, csrfValue);
      const nullOriginRes = yield* postSignout({ origin: "null" }, csrfValue);
      const wrongCsrfRes = yield* postSignout({ origin: url }, "wrong-csrf-token");
      const emptyCsrfRes = yield* postSignout({ origin: url }, "");

      assert.equal(foreignOriginRes.status, 403);
      assert.equal(nullOriginRes.status, 403);
      assert.equal(wrongCsrfRes.status, 403);
      assert.equal(emptyCsrfRes.status, 403);

      // Assert exact security headers captured across every visited page
      for (const entry of capturedHeaders) {
        assertPageSecurityHeaders(entry.headers, entry.expect);
      }

      // Zero CSP or runtime console errors across the entire real Chromium walkthrough
      assert.deepEqual(
        consoleErrors,
        [],
        `unexpected browser console errors: ${Arr.join(consoleErrors, " | ")}`,
      );
    }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise));

  it("continues an OAuth authorize request across workspace switch via invite creation, sign-in, and recovery in Chromium", () =>
    Effect.gen(function* () {
      const dir = yield* stateDirectory;
      const url = yield* runningStack(dir);
      const loopbackCb = yield* startHttpCallback();

      const inviteA = yield* Effect.flatMap(
        operator(url, "POST", "/invites", { label: "Switch Alpha" }),
        (res) => decoded(res, InviteCreated),
      );

      const inviteB = yield* Effect.flatMap(
        operator(url, "POST", "/invites", { label: "Switch Beta" }),
        (res) => decoded(res, InviteCreated),
      );

      const client = yield* registerClient(url, ["http://127.0.0.1:1/cb"], "Switch Chromium Agent");

      const browser = yield* Effect.acquireRelease(
        Effect.promise(() => chromium.launch({ headless: true })),
        (launched) => Effect.promise(() => launched.close()),
      );

      const context = yield* Effect.acquireRelease(
        Effect.promise(() => browser.newContext()),
        (ctx) => Effect.promise(() => ctx.close()),
      );

      yield* Effect.promise(() => context.addInitScript(browserSoftwareAuthenticatorInitScript()));

      const page = yield* Effect.promise(() => context.newPage());
      const consoleErrors: Array<string> = [];

      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      // Create Workspace A first
      yield* Effect.promise(() => page.goto(`${url}/create`));
      yield* Effect.promise(() => page.fill("#invite-code", inviteA.invite.code));
      yield* Effect.promise(() => page.fill("#workspace-label", "Alpha Workspace"));
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#passkey-create-btn"),
        ]),
      );

      const spaceA = Str.trim(
        (yield* Effect.promise(() => page.locator("#workspace-id").textContent())) ?? "",
      );

      yield* Effect.promise(() => page.check("#recovery-saved-checkbox"));
      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#continue-btn")]),
      );

      // 1. Switch from consent (Workspace A) -> create Workspace B with invite -> approve -> code for B
      const pkceCreate = makePkce();

      yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: client.client_id,
            redirectUri: loopbackCb.url,
            challenge: pkceCreate.challenge,
            state: "chromium-switch-create",
          }),
        ),
      );

      const consentA = yield* Effect.promise(() =>
        page.locator("#consent-workspace").textContent(),
      );

      assert.equal(consentA, `Alpha Workspace (${spaceA})`);

      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#signout-btn")]),
      );
      assert.equal(new URL(page.url()).pathname, "/signin");
      assert.ok(
        Str.startsWith("/authorize?")(new URL(page.url()).searchParams.get("returnTo") ?? ""),
      );

      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#link-create")]),
      );
      assert.equal(new URL(page.url()).pathname, "/create");

      yield* Effect.promise(() => page.fill("#invite-code", inviteB.invite.code));
      yield* Effect.promise(() => page.fill("#workspace-label", "Beta Workspace"));
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#passkey-create-btn"),
        ]),
      );

      const spaceB = Str.trim(
        (yield* Effect.promise(() => page.locator("#workspace-id").textContent())) ?? "",
      );

      const recoveryKeyB =
        (yield* Effect.promise(() => page.locator("#recovery-key").textContent())) ?? "";

      yield* Effect.promise(() => page.check("#recovery-saved-checkbox"));
      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#continue-btn")]),
      );
      assert.equal(new URL(page.url()).pathname, "/authorize");

      const consentBWorkspace = yield* Effect.promise(() =>
        page.locator("#consent-workspace").textContent(),
      );

      const consentBClient = yield* Effect.promise(() =>
        page.locator("#consent-client-name").textContent(),
      );

      assert.equal(consentBWorkspace, `Beta Workspace (${spaceB})`);
      assert.equal(consentBClient, "Switch Chromium Agent");

      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#consent-approve-btn"),
        ]),
      );

      const createHit = yield* Queue.take(loopbackCb.hits).pipe(Effect.timeout("10 seconds"));

      assert.equal(createHit.url.searchParams.get("iss"), url);
      assert.equal(createHit.url.searchParams.get("state"), "chromium-switch-create");
      const createCode = createHit.url.searchParams.get("code") ?? "";

      assert.ok(Str.endsWith(`.${spaceB}`)(createCode));

      const createTokens = yield* exchangeCode(url, {
        code: createCode,
        clientId: client.client_id,
        redirectUri: loopbackCb.url,
        verifier: pkceCreate.verifier,
      });

      const createMcpStatus = yield* pingMcp(url, createTokens.access_token);

      assert.equal(createMcpStatus, 200);

      // 2. Switch from consent (Workspace B) -> sign in to Workspace A -> approve -> code for A
      const pkceSignIn = makePkce();

      yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: client.client_id,
            redirectUri: loopbackCb.url,
            challenge: pkceSignIn.challenge,
            state: "chromium-switch-signin",
          }),
        ),
      );

      const consentBeforeSignIn = yield* Effect.promise(() =>
        page.locator("#consent-workspace").textContent(),
      );

      assert.equal(consentBeforeSignIn, `Beta Workspace (${spaceB})`);

      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#signout-btn")]),
      );
      assert.equal(new URL(page.url()).pathname, "/signin");
      assert.ok(
        Str.startsWith("/authorize?")(new URL(page.url()).searchParams.get("returnTo") ?? ""),
      );

      // Pick Workspace A's passkey in the test software authenticator (newest-first lookup).
      const spaceAB64u = Buffer.from(spaceA, "utf8").toString("base64url");

      const StoredCreds = Schema.Array(
        Schema.StructWithRest(Schema.Struct({ userHandle: Schema.String }), [
          Schema.Record(Schema.String, Schema.Json),
        ]),
      );

      const rawCredsValue = yield* Effect.promise(() =>
        page.evaluate('window.localStorage.getItem("__manual_sw_authenticator_creds__")'),
      );

      const rawCreds = yield* Schema.decodeUnknownEffect(Schema.NullOr(Schema.String))(
        rawCredsValue,
      );

      const decodedCreds = yield* Schema.decodeEffect(Schema.fromJsonString(StoredCreds))(
        rawCreds ?? "[]",
      );

      const reordered = [
        ...Arr.filter(decodedCreds, (item) => item.userHandle !== spaceAB64u),
        ...Arr.filter(decodedCreds, (item) => item.userHandle === spaceAB64u),
      ];

      const encodedCreds = yield* jsonText(reordered);
      const encodedLiteral = yield* jsonText(encodedCreds);

      yield* Effect.promise(() =>
        page.evaluate(
          `window.localStorage.setItem("__manual_sw_authenticator_creds__", ${encodedLiteral})`,
        ),
      );

      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#passkey-signin-btn"),
        ]),
      );
      assert.equal(new URL(page.url()).pathname, "/authorize");

      const consentAWorkspace = yield* Effect.promise(() =>
        page.locator("#consent-workspace").textContent(),
      );

      const consentAClient = yield* Effect.promise(() =>
        page.locator("#consent-client-name").textContent(),
      );

      assert.equal(consentAWorkspace, `Alpha Workspace (${spaceA})`);
      assert.equal(consentAClient, "Switch Chromium Agent");

      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#consent-approve-btn"),
        ]),
      );

      const signInHit = yield* Queue.take(loopbackCb.hits).pipe(Effect.timeout("10 seconds"));

      assert.equal(signInHit.url.searchParams.get("iss"), url);
      assert.equal(signInHit.url.searchParams.get("state"), "chromium-switch-signin");
      const signInCode = signInHit.url.searchParams.get("code") ?? "";

      assert.ok(Str.endsWith(`.${spaceA}`)(signInCode));

      const signInTokens = yield* exchangeCode(url, {
        code: signInCode,
        clientId: client.client_id,
        redirectUri: loopbackCb.url,
        verifier: pkceSignIn.verifier,
      });

      const signInMcpStatus = yield* pingMcp(url, signInTokens.access_token);

      assert.equal(signInMcpStatus, 200);

      // 3. Switch from consent (Workspace A) -> recover Workspace B -> approve -> code for B
      const pkceRecover = makePkce();

      yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: client.client_id,
            redirectUri: loopbackCb.url,
            challenge: pkceRecover.challenge,
            state: "chromium-switch-recover",
          }),
        ),
      );
      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#signout-btn")]),
      );
      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#link-recover")]),
      );
      assert.equal(new URL(page.url()).pathname, "/recover");

      yield* Effect.promise(() => page.fill("#recovery-key-input", recoveryKeyB));
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#passkey-recover-btn"),
        ]),
      );
      yield* Effect.promise(() => page.check("#recovery-saved-checkbox"));
      yield* Effect.promise(() =>
        Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.click("#continue-btn")]),
      );
      assert.equal(new URL(page.url()).pathname, "/authorize");

      const consentRecoverWorkspace = yield* Effect.promise(() =>
        page.locator("#consent-workspace").textContent(),
      );

      const consentRecoverClient = yield* Effect.promise(() =>
        page.locator("#consent-client-name").textContent(),
      );

      assert.equal(consentRecoverWorkspace, `Beta Workspace (${spaceB})`);
      assert.equal(consentRecoverClient, "Switch Chromium Agent");

      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#consent-approve-btn"),
        ]),
      );

      const recoverHit = yield* Queue.take(loopbackCb.hits).pipe(Effect.timeout("10 seconds"));

      assert.equal(recoverHit.url.searchParams.get("iss"), url);
      assert.equal(recoverHit.url.searchParams.get("state"), "chromium-switch-recover");
      const recoverCode = recoverHit.url.searchParams.get("code") ?? "";

      assert.ok(Str.endsWith(`.${spaceB}`)(recoverCode));

      const recoverTokens = yield* exchangeCode(url, {
        code: recoverCode,
        clientId: client.client_id,
        redirectUri: loopbackCb.url,
        verifier: pkceRecover.verifier,
      });

      const recoverMcpStatus = yield* pingMcp(url, recoverTokens.access_token);

      assert.equal(recoverMcpStatus, 200);

      // 4. Two-tab workspace switch: tab 1 shows consent for Beta, tab 2 switches to Alpha,
      // approving in tab 1 must NOT issue an Alpha code and instead re-renders consent for Alpha.
      const pkceTwoTab = makePkce();

      yield* Effect.promise(() =>
        page.goto(
          buildAuthorizeUrl(url, {
            clientId: client.client_id,
            redirectUri: loopbackCb.url,
            challenge: pkceTwoTab.challenge,
            state: "chromium-two-tab",
          }),
        ),
      );

      const consentBetaBeforeSwitch = yield* Effect.promise(() =>
        page.locator("#consent-workspace").textContent(),
      );

      assert.equal(consentBetaBeforeSwitch, `Beta Workspace (${spaceB})`);

      const tab2 = yield* Effect.promise(() => context.newPage());

      yield* Effect.promise(() => tab2.goto(`${url}/`));
      yield* Effect.promise(() =>
        Promise.all([tab2.waitForNavigation({ timeout: 10_000 }), tab2.click("#signout-btn")]),
      );

      // Reorder credentials so Workspace A's passkey is chosen in tab 2.
      const rawCreds2Value = yield* Effect.promise(() =>
        tab2.evaluate('window.localStorage.getItem("__manual_sw_authenticator_creds__")'),
      );

      const rawCreds2 = yield* Schema.decodeUnknownEffect(Schema.NullOr(Schema.String))(
        rawCreds2Value,
      );

      const decodedCreds2 = yield* Schema.decodeEffect(Schema.fromJsonString(StoredCreds))(
        rawCreds2 ?? "[]",
      );

      const reordered2 = [
        ...Arr.filter(decodedCreds2, (item) => item.userHandle !== spaceAB64u),
        ...Arr.filter(decodedCreds2, (item) => item.userHandle === spaceAB64u),
      ];

      const encodedCreds2 = yield* jsonText(reordered2);
      const encodedLiteral2 = yield* jsonText(encodedCreds2);

      yield* Effect.promise(() =>
        tab2.evaluate(
          `window.localStorage.setItem("__manual_sw_authenticator_creds__", ${encodedLiteral2})`,
        ),
      );
      yield* Effect.promise(() =>
        Promise.all([
          tab2.waitForNavigation({ timeout: 10_000 }),
          tab2.click("#passkey-signin-btn"),
        ]),
      );
      yield* Effect.promise(() => tab2.close());

      // Now submit stale Beta consent in tab 1: must stay on /authorize and show Alpha instead of redirecting.
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#consent-approve-btn"),
        ]),
      );

      assert.equal(new URL(page.url()).origin, new URL(url).origin);
      assert.equal(new URL(page.url()).pathname, "/authorize");

      const consentAlphaRefreshed = yield* Effect.promise(() =>
        page.locator("#consent-workspace").textContent(),
      );

      assert.equal(consentAlphaRefreshed, `Alpha Workspace (${spaceA})`);

      // Approving the refreshed Alpha consent page succeeds with an Alpha code.
      yield* Effect.promise(() =>
        Promise.all([
          page.waitForNavigation({ timeout: 10_000 }),
          page.click("#consent-approve-btn"),
        ]),
      );

      const twoTabHit = yield* Queue.take(loopbackCb.hits).pipe(Effect.timeout("10 seconds"));

      assert.equal(twoTabHit.url.searchParams.get("state"), "chromium-two-tab");
      assert.ok(Str.endsWith(`.${spaceA}`)(twoTabHit.url.searchParams.get("code") ?? ""));

      assert.deepEqual(
        consoleErrors,
        [],
        `unexpected browser console errors: ${Arr.join(consoleErrors, " | ")}`,
      );
    }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise));
});
