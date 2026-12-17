import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  Config,
  Context,
  type Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpMethod,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";
import { randomBase64Url, sha256Base64Url } from "manual/src/core/ids.ts";
import { jsonText } from "manual/src/core/json.ts";
import { pngOfSize } from "manual/test/fixtures/memory.ts";
import { Webhook } from "standardwebhooks";

import { parseToken } from "../src/spaceId.ts";
import {
  call,
  decoded,
  operator,
  pair,
  Paired,
  pairingCode,
  sendNote,
} from "./fixtures/clients.ts";
import {
  approveConsentInBrowser,
  type BrowserJar,
  createWorkspaceInBrowser,
  decodeAnswer,
  extractInput,
  extractRecoveryKey,
  extractWorkspaceId,
  type HttpAnswer,
  issueInvite,
  LoginOptionsPayload,
  openBrowserJar,
  sdkProvider,
  manualHttp,
  postForm,
  postJson,
  RegisterOptionsPayload,
  signInInBrowser,
} from "./fixtures/browser.ts";
import {
  createSoftwareAuthenticator,
  type SoftwareAuthenticator,
} from "./fixtures/softwareAuthenticator.ts";
import { OPERATOR_TOKEN, runningStack, stateDirectory } from "./fixtures/stack.ts";

const manualPlatform = Layer.merge(
  NodeServices.layer,
  FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  ),
);

const runManual = <A, E>(
  program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient | NodeServices.NodeServices>,
) => program.pipe(Effect.scoped, Effect.provide(manualPlatform), Effect.runPromise);

/**
 * Full OAuth 2.1 + Passkey + Recovery + Invite suite on real workerd through the existing
 * Alchemy stack fixtures.
 */

const OPERATOR_SCRIPT = `${import.meta.dirname}/../scripts/operator.ts`;

const ListResult = Schema.Struct({
  host: Schema.String,
  projects: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String })),
  sessions: Schema.Array(Schema.Struct({ sessionId: Schema.String })),
});

const Published = Schema.Struct({ documentId: Schema.String, revision: Schema.Finite });

const RegisteredClient = Schema.Struct({ client_id: Schema.String });

const TokenPayload = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
});

const OAuthErrorPayload = Schema.Struct({ error: Schema.String });

const RecoverOptionsPayload = Schema.Struct({
  challengeId: Schema.String,
  existingPasskeys: Schema.Finite,
  activeGrants: Schema.Finite,
  options: Schema.Struct({
    challenge: Schema.String,
    excludeCredentials: Schema.Struct({ id: Schema.String }).pipe(Schema.Array, Schema.optionalKey),
    rp: Schema.Struct({ id: Schema.optionalKey(Schema.String) }),
    user: Schema.Struct({ id: Schema.String }),
  }),
});

const runOperatorCli = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const searchPath = yield* Config.String("PATH");

    const child = yield* ChildProcess.make(process.execPath, [OPERATOR_SCRIPT, ...args], {
      extendEnv: false,
      env: { PATH: searchPath, ...env },
      forceKillAfter: "5 seconds",
    });

    const output = yield* child.all.pipe(Stream.decodeText, Stream.mkString);
    const code = yield* child.exitCode;

    return { output: Str.trim(output), code };
  }).pipe(Effect.scoped);

const postTokenForm = (baseUrl: string, params: URLSearchParams) =>
  manualHttp(`${baseUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

const pingMcp = (baseUrl: string, token: string) =>
  Effect.flatMap(jsonText({ jsonrpc: "2.0", id: 1, method: "ping" }), (body) =>
    manualHttp(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body,
    }),
  );

/** Recovers a workspace through `/recover` with a new passkey, as the page's form does. */
const recoverInBrowser = (
  baseUrl: string,
  jar: BrowserJar,
  authenticator: SoftwareAuthenticator,
  recoveryKey: string,
  removeOthers: boolean,
  returnTo: Option.Option<string> = Option.none(),
) =>
  Effect.gen(function* () {
    const recoverPath = Option.match(returnTo, {
      onNone: () => "/recover",
      onSome: (target) => `/recover?returnTo=${encodeURIComponent(target)}`,
    });

    const page = yield* jar.send(`${baseUrl}${recoverPath}`);
    const csrf = extractInput(page.text, "csrf");

    const optRes = yield* postJson(jar, baseUrl, "/auth/recover/options", csrf, {
      recoveryKey,
      removeOthers,
    });

    assert.equal(optRes.status, 200);
    const optJson = yield* decodeAnswer(optRes, RecoverOptionsPayload);
    const credential = yield* authenticator.create(optJson.options, { origin: baseUrl });

    const answer = yield* postForm(
      jar,
      baseUrl,
      "/recover/complete",
      new URLSearchParams({
        csrf,
        recoveryKey,
        challengeId: optJson.challengeId,
        credential,
        removeOthers: removeOthers ? "yes" : "",
        returnTo: Option.getOrElse(returnTo, () => "/"),
      }),
    );

    return { answer, options: optJson.options };
  });

/** Whether `recoveryKey` opens recovery right now. Adds nothing and changes nothing. */
const recoveryKeyStatus = (baseUrl: string, recoveryKey: string) =>
  Effect.gen(function* () {
    const jar = yield* openBrowserJar;
    const page = yield* jar.send(`${baseUrl}/recover`);
    const csrf = extractInput(page.text, "csrf");

    const answer = yield* postJson(jar, baseUrl, "/auth/recover/options", csrf, { recoveryKey });

    return answer.status;
  });

const makePkce = () => {
  const verifier = randomBase64Url(48);
  const challenge = sha256Base64Url(verifier);

  return { verifier, challenge };
};

const registerClientDirect = (
  baseUrl: string,
  redirectUris: ReadonlyArray<string>,
  clientName = "Direct Test Client",
) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      client_name: clientName,
      redirect_uris: [...redirectUris],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });

    const res = yield* manualHttp(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });

    assert.equal(res.status, 201);

    return yield* decodeAnswer(res, RegisteredClient);
  });

describe("Manual Cloud identity & OAuth 2.1 on workerd", () => {
  const scope = Scope.makeUnsafe();
  const stack = { url: "" };

  before(() =>
    stateDirectory.pipe(
      Effect.flatMap(runningStack),
      Effect.tap((url) =>
        Effect.sync(() => {
          stack.url = url;
        }),
      ),
      Scope.provide(scope),
      Effect.provide(NodeServices.layer),
      Effect.runPromise,
    ),
  );

  after(() => Effect.runPromise(Scope.close(scope, Exit.void)));

  it("completes the official MCP SDK OAuth flow from 401 to tool call with passkey workspace creation", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const invite = yield* issueInvite(url, "SDK User");
        const jar = yield* openBrowserJar;
        const authenticator = createSoftwareAuthenticator();

        // 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate header
        const unauth = yield* manualHttp(`${url}/mcp`, { method: "POST", body: "{}" });

        assert.equal(unauth.status, 401);
        assert.equal(
          unauth.headers.get("www-authenticate"),
          `Bearer resource_metadata="${url}/.well-known/oauth-protected-resource/mcp"`,
        );

        // 2. Official MCP SDK OAuthClientProvider
        const expectedState = randomBase64Url(16);
        const redirectUri = "http://127.0.0.1:43210/callback";
        const { box, provider } = sdkProvider(redirectUri, expectedState);

        const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
          authProvider: provider,
        });

        const client = new Client({ name: "manual-oauth-sdk-test", version: "1.0.0" });

        // First connect hits 401 -> PRM -> AS metadata -> DCR -> redirects to /authorize
        const redirected = yield* Effect.promise(() =>
          client.connect(transport).then(
            () => false,
            () => true,
          ),
        );

        assert.equal(redirected, true, "SDK transport redirects on first connect");
        const capturedAuthUrl = Option.getOrThrow(box.authUrl);
        const registeredInfo = Option.getOrThrow(box.clientInfo);

        assert.ok(Str.startsWith("mc1_")(registeredInfo.client_id));

        // 3. Browser follows /authorize -> redirected to /signin?returnTo=/authorize?...
        const authRedirect = yield* jar.send(capturedAuthUrl.toString());

        assert.equal(authRedirect.status, 302);
        const signInLoc = authRedirect.headers.get("location") ?? "";

        assert.ok(Str.startsWith("/signin?returnTo=")(signInLoc));
        const returnTo = Option.fromNullOr(new URL(signInLoc, url).searchParams.get("returnTo"));

        // 4. User creates workspace with invite + ES256 passkey and sees recovery key once
        const created = yield* createWorkspaceInBrowser(
          url,
          jar,
          authenticator,
          invite.code,
          "Alpha Studio",
          returnTo,
        );

        // Verify strict security headers on the show-recovery-key page
        const csp = created.completeRes.headers.get("content-security-policy") ?? "";

        assert.match(csp, /frame-ancestors 'none'/u);
        assert.match(csp, /script-src 'nonce-[^']+'/u);
        assert.equal(created.completeRes.headers.get("referrer-policy"), "same-origin");
        assert.equal(created.completeRes.headers.get("cache-control"), "no-store");
        assert.equal(created.completeRes.headers.get("x-frame-options"), "DENY");

        // 5. User approves consent screen -> redirected to client with code, state, iss
        const callbackUrl = yield* approveConsentInBrowser(url, jar, capturedAuthUrl);

        assert.equal(callbackUrl.searchParams.get("state"), expectedState);
        assert.equal(callbackUrl.searchParams.get("iss"), url);
        const code = callbackUrl.searchParams.get("code") ?? "";

        assert.ok(Str.endsWith(`.${created.spaceId}`)(code));

        // 6. SDK finishes auth (exchanges code at /token) and reconnects cleanly
        yield* Effect.promise(() => transport.finishAuth(code));
        const savedTokens = Option.getOrThrow(box.tokens);

        assert.ok(Str.startsWith("mnl_oat_")(savedTokens.access_token));
        assert.ok(Str.startsWith("mnl_ort_")(savedTokens.refresh_token ?? ""));

        const authedTransport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
          authProvider: provider,
        });

        const authedClient = new Client({ name: "manual-oauth-sdk-test", version: "1.0.0" });

        yield* Effect.promise(() => authedClient.connect(authedTransport));

        try {
          // 7. Default workspace has project "Notes" and manual_list does not mention T3 as required
          const listed = yield* call(authedClient, "manual_list", {}, ListResult);

          assert.equal(listed.data.host, "none");
          assert.deepEqual(listed.data.projects, [{ key: "notes", label: "Notes" }]);

          const tools = yield* Effect.promise(() => authedClient.listTools());
          const listTool = Arr.findFirst(tools.tools, (tool) => tool.name === "manual_list");

          assert.ok(Option.isSome(listTool));
          assert.doesNotMatch(listTool.value.description ?? "", /T3/u);

          // 8. Can publish a document immediately under default "notes" project
          const pub = yield* call(
            authedClient,
            "manual_publish",
            {
              projectKey: "notes",
              title: "First OAuth Document",
              sections: [{ id: "s1", title: "Hello", body: "Published via OAuth 2.1." }],
            },
            Published,
          );

          assert.equal(pub.data.revision, 1);
        } finally {
          yield* Effect.promise(() => authedClient.close());
        }
      }),
    ));

  it("supports discoverable passkey sign-in, recovery key rotation without silent revocation, and no recovery lock-out", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const invite = yield* issueInvite(url, "Recovery Owner");
        const jar = yield* openBrowserJar;
        const auth1 = createSoftwareAuthenticator();

        const created = yield* createWorkspaceInBrowser(
          url,
          jar,
          auth1,
          invite.code,
          "Recovery Studio",
        );

        // Issue an OAuth grant so we can verify recovery does NOT silently revoke it
        const client = yield* registerClientDirect(
          url,
          ["http://127.0.0.1:44001/cb"],
          "Persistent Client",
        );

        const pkce = makePkce();
        const authUrl = new URL(`${url}/authorize`);

        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", client.client_id);
        authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:44001/cb");
        authUrl.searchParams.set("code_challenge", pkce.challenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        authUrl.searchParams.set("resource", `${url}/mcp`);

        const cb = yield* approveConsentInBrowser(url, jar, authUrl);

        const tokRes = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: cb.searchParams.get("code") ?? "",
            client_id: client.client_id,
            redirect_uri: "http://127.0.0.1:44001/cb",
            code_verifier: pkce.verifier,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(tokRes.status, 200);
        const tokens = yield* decodeAnswer(tokRes, TokenPayload);

        // Sign out and sign back in with discoverable passkey (userHandle routing)
        const home = yield* jar.send(`${url}/`);

        const signoutRes = yield* postForm(
          jar,
          url,
          "/signout",
          new URLSearchParams({ csrf: extractInput(home.text, "csrf") }),
        );

        assert.equal(signoutRes.status, 302);

        const freshJar = yield* openBrowserJar;
        const signedIn = yield* signInInBrowser(url, freshJar, auth1);

        assert.equal(signedIn.status, 302);
        assert.equal(signedIn.headers.get("location"), "/");

        const homeAfterSignIn = yield* freshJar.send(`${url}/`);

        assert.equal(homeAfterSignIn.status, 200);
        assert.equal(extractWorkspaceId(homeAfterSignIn.text), created.spaceId);

        // Recovery flow on a second authenticator (auth2)
        const recJar = yield* openBrowserJar;
        const recPage = yield* recJar.send(`${url}/recover`);
        const recCsrf = extractInput(recPage.text, "csrf");

        assert.match(recPage.text, /not revoked automatically/u);

        // Wrong recovery key is rejected
        const wrongRec = yield* postJson(recJar, url, "/auth/recover/options", recCsrf, {
          recoveryKey: `mnl_rec_wrong.${created.spaceId}`,
        });

        assert.equal(wrongRec.status, 401);

        // Valid recovery key adds passkey 2 and rotates the recovery key
        const recOptRes = yield* postJson(recJar, url, "/auth/recover/options", recCsrf, {
          recoveryKey: created.recoveryKey,
        });

        assert.equal(recOptRes.status, 200);
        const recOpt = yield* decodeAnswer(recOptRes, RecoverOptionsPayload);

        assert.equal(recOpt.existingPasskeys, 1);
        assert.equal(recOpt.activeGrants, 1);

        const auth2 = createSoftwareAuthenticator();
        const cred2 = yield* auth2.create(recOpt.options, { origin: url });

        const recComplete = yield* postForm(
          recJar,
          url,
          "/recover/complete",
          new URLSearchParams({
            csrf: recCsrf,
            recoveryKey: created.recoveryKey,
            challengeId: recOpt.challengeId,
            credential: cred2,
            returnTo: "/",
          }),
        );

        assert.equal(recComplete.status, 200);
        const rotatedKey = extractRecoveryKey(recComplete.text);

        assert.ok(Str.startsWith("mnl_rec_")(rotatedKey));
        assert.notEqual(rotatedKey, created.recoveryKey, "recovery key rotated on use");
        assert.match(recComplete.text, /id="recovery-impact"/u);
        assert.match(recComplete.text, /Nothing else was revoked automatically/u);

        // Old recovery key no longer works
        const reuseOldKey = yield* postJson(recJar, url, "/auth/recover/options", recCsrf, {
          recoveryKey: created.recoveryKey,
        });

        assert.equal(reuseOldKey.status, 401);

        // BOTH old passkey (auth1) and new passkey (auth2) still sign in
        const jarOld = yield* openBrowserJar;
        const jarNew = yield* openBrowserJar;
        const signInOld = yield* signInInBrowser(url, jarOld, auth1);
        const signInNew = yield* signInInBrowser(url, jarNew, auth2);

        assert.equal(signInOld.status, 302);
        assert.equal(signInNew.status, 302);

        // Existing OAuth grant STILL works on /mcp (nothing silently revoked)
        const mcpCheck = yield* pingMcp(url, tokens.access_token);

        assert.equal(mcpCheck.status, 200);

        // Wrong keys never lock the owner out, however many there are
        const attempts = yield* Effect.forEach(
          Arr.range(1, 12),
          (idx) =>
            postJson(recJar, url, "/auth/recover/options", recCsrf, {
              recoveryKey: `mnl_rec_bad_${idx}.${created.spaceId}`,
            }),
          { concurrency: 1 },
        );

        assert.deepEqual(
          Arr.map(attempts, (res) => res.status),
          Arr.replicate(401, 12),
        );

        const unlocked = yield* postJson(recJar, url, "/auth/recover/options", recCsrf, {
          recoveryKey: rotatedKey,
        });

        assert.equal(unlocked.status, 200);
      }),
    ));

  it("enforces refresh rotation, reuse detection, replay protection, revocation, and negative OAuth/WebAuthn checks", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const invite = yield* issueInvite(url, "Security Suite");
        const jar = yield* openBrowserJar;
        const authenticator = createSoftwareAuthenticator();

        const created = yield* createWorkspaceInBrowser(
          url,
          jar,
          authenticator,
          invite.code,
          "Sec Studio",
        );

        const client = yield* registerClientDirect(
          url,
          ["http://127.0.0.1:44002/cb"],
          "Sec Client",
        );

        const authorizeAndGetCode = (overrideRedirect = "http://127.0.0.1:44002/cb") =>
          Effect.gen(function* () {
            const pkce = makePkce();
            const authUrl = new URL(`${url}/authorize`);

            authUrl.searchParams.set("response_type", "code");
            authUrl.searchParams.set("client_id", client.client_id);
            authUrl.searchParams.set("redirect_uri", overrideRedirect);
            authUrl.searchParams.set("code_challenge", pkce.challenge);
            authUrl.searchParams.set("code_challenge_method", "S256");
            authUrl.searchParams.set("resource", `${url}/mcp`);
            const cb = yield* approveConsentInBrowser(url, jar, authUrl);

            return { code: cb.searchParams.get("code") ?? "", verifier: pkce.verifier };
          });

        // --- Refresh rotation & reuse detection ---
        const first = yield* authorizeAndGetCode();

        const tok1Res = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: first.code,
            client_id: client.client_id,
            redirect_uri: "http://127.0.0.1:44002/cb",
            code_verifier: first.verifier,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(tok1Res.status, 200);
        const tok1 = yield* decodeAnswer(tok1Res, TokenPayload);
        const rt1 = tok1.refresh_token ?? "";

        const rotRes = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: rt1,
            client_id: client.client_id,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(rotRes.status, 200);
        const tok2 = yield* decodeAnswer(rotRes, TokenPayload);

        assert.notEqual(tok2.refresh_token, rt1);

        // Reuse the old rotated refresh token -> 400 invalid_grant AND revokes entire grant!
        const reuseRes = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: rt1,
            client_id: client.client_id,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(reuseRes.status, 400);
        assert.equal((yield* decodeAnswer(reuseRes, OAuthErrorPayload)).error, "invalid_grant");

        const stoppedMcp = yield* pingMcp(url, tok2.access_token);

        assert.equal(stoppedMcp.status, 401);
        assert.match(stoppedMcp.headers.get("www-authenticate") ?? "", /resource_metadata=/u);

        // --- Replayed authorization code revokes its previously issued grant ---
        const second = yield* authorizeAndGetCode();

        const tokARes = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: second.code,
            client_id: client.client_id,
            redirect_uri: "http://127.0.0.1:44002/cb",
            code_verifier: second.verifier,
            resource: `${url}/mcp`,
          }),
        );

        const tokA = yield* decodeAnswer(tokARes, TokenPayload);

        const replayRes = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: second.code,
            client_id: client.client_id,
            redirect_uri: "http://127.0.0.1:44002/cb",
            code_verifier: second.verifier,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(replayRes.status, 400);
        assert.equal((yield* pingMcp(url, tokA.access_token)).status, 401);

        // --- Wrong verifier, wrong redirect_uri, wrong resource ---
        const third = yield* authorizeAndGetCode();

        const wrongVerifier = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: third.code,
            client_id: client.client_id,
            redirect_uri: "http://127.0.0.1:44002/cb",
            code_verifier: "wrong-verifier-that-is-at-least-43-characters-long-12345",
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(wrongVerifier.status, 400);

        const fourth = yield* authorizeAndGetCode("http://127.0.0.1:44099/cb");

        const wrongRedirAtToken = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: fourth.code,
            client_id: client.client_id,
            redirect_uri: "http://127.0.0.1:44002/cb",
            code_verifier: fourth.verifier,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(wrongRedirAtToken.status, 400);

        const fifth = yield* authorizeAndGetCode();

        const wrongResourceAtToken = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: fifth.code,
            client_id: client.client_id,
            redirect_uri: "http://127.0.0.1:44002/cb",
            code_verifier: fifth.verifier,
            resource: "https://other.example/mcp",
          }),
        );

        assert.equal(wrongResourceAtToken.status, 400);
        assert.equal(
          (yield* decodeAnswer(wrongResourceAtToken, OAuthErrorPayload)).error,
          "invalid_target",
        );

        // --- POST /revoke stops access token & refresh token immediately ---
        const sixth = yield* authorizeAndGetCode();

        const tokRevRes = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: sixth.code,
            client_id: client.client_id,
            redirect_uri: "http://127.0.0.1:44002/cb",
            code_verifier: sixth.verifier,
            resource: `${url}/mcp`,
          }),
        );

        const tokRev = yield* decodeAnswer(tokRevRes, TokenPayload);

        const revRes = yield* manualHttp(`${url}/revoke`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: tokRev.refresh_token ?? "" }).toString(),
        });

        assert.equal(revRes.status, 200);
        assert.equal((yield* pingMcp(url, tokRev.access_token)).status, 401);

        // --- Wrong WebAuthn origin, wrong/replayed challenge, missing UV, CSRF ---
        const badJar = yield* openBrowserJar;
        const signInPage = yield* badJar.send(`${url}/signin`);
        const signInCsrf = extractInput(signInPage.text, "csrf");

        const noCsrf = yield* badJar.send(`${url}/auth/passkey/login/options`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: url },
          body: "{}",
        });

        assert.equal(noCsrf.status, 403);

        const getLoginChallenge = Effect.flatMap(
          postJson(badJar, url, "/auth/passkey/login/options", signInCsrf, {}),
          (res) => decodeAnswer(res, LoginOptionsPayload),
        );

        // Wrong origin rejected
        const c1 = yield* getLoginChallenge;

        const wrongOriginCred = yield* authenticator.get(c1.options, {
          origin: "https://evil.example",
        });

        const wrongOriginRes = yield* postForm(
          badJar,
          url,
          "/signin/complete",
          new URLSearchParams({
            csrf: signInCsrf,
            challengeId: c1.challengeId,
            credential: wrongOriginCred,
            returnTo: "/",
          }),
        );

        assert.equal(wrongOriginRes.status, 400);

        // Replaying the same challengeId fails (single-use)
        const validForReplayed = yield* authenticator.get(c1.options, { origin: url });

        const replayedChallengeRes = yield* postForm(
          badJar,
          url,
          "/signin/complete",
          new URLSearchParams({
            csrf: signInCsrf,
            challengeId: c1.challengeId,
            credential: validForReplayed,
            returnTo: "/",
          }),
        );

        assert.equal(replayedChallengeRes.status, 400);

        // Wrong challenge bytes rejected
        const c2 = yield* getLoginChallenge;

        const wrongChallengeCred = yield* authenticator.get(
          { ...c2.options, challenge: randomBase64Url(32) },
          { origin: url },
        );

        const wrongChallengeRes = yield* postForm(
          badJar,
          url,
          "/signin/complete",
          new URLSearchParams({
            csrf: signInCsrf,
            challengeId: c2.challengeId,
            credential: wrongChallengeCred,
            returnTo: "/",
          }),
        );

        assert.equal(wrongChallengeRes.status, 400);

        // Missing UV flag (userVerified: false) rejected
        const c3 = yield* getLoginChallenge;
        const noUvCred = yield* authenticator.get(c3.options, { origin: url, userVerified: false });

        const noUvRes = yield* postForm(
          badJar,
          url,
          "/signin/complete",
          new URLSearchParams({
            csrf: signInCsrf,
            challengeId: c3.challengeId,
            credential: noUvCred,
            returnTo: "/",
          }),
        );

        assert.equal(noUvRes.status, 400);
        assert.equal(created.spaceId.length, 6);
      }),
    ));

  it("keeps two workspaces completely isolated and enforces single-use crash-safe invites", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const env = { MANUAL_CLOUD_URL: url, MANUAL_OPERATOR_TOKEN: OPERATOR_TOKEN };

        // Issue invite through the real `pnpm operator invite` CLI
        const inviteCli = yield* runOperatorCli(["invite", "CLI User"], env);

        assert.equal(inviteCli.code, 0, inviteCli.output);
        const invite1Code = Arr.headNonEmpty(Str.split(/\s+/u)(inviteCli.output));

        assert.ok(Str.startsWith("mnl_inv_")(invite1Code));

        const listedInvites = yield* runOperatorCli(["invites"], env);

        assert.equal(listedInvites.code, 0);
        assert.match(listedInvites.output, /CLI User/u);

        // No invite / fake invite -> refused
        const jarA = yield* openBrowserJar;
        const createPage = yield* jarA.send(`${url}/create`);
        const csrfA = extractInput(createPage.text, "csrf");

        const noInviteRes = yield* postJson(jarA, url, "/auth/passkey/register/options", csrfA, {
          invite: "mnl_inv_bogus_does_not_exist",
        });

        assert.equal(noInviteRes.status, 403);

        // Crash simulation between Registry reservation and Space provisioning:
        // Request options (reserves space_id), fail Space verification, then retry -> same spaceId!
        const firstOptRes = yield* postJson(jarA, url, "/auth/passkey/register/options", csrfA, {
          invite: invite1Code,
          label: "Workspace A",
        });

        assert.equal(firstOptRes.status, 200);
        const firstOpt = yield* decodeAnswer(firstOptRes, RegisterOptionsPayload);
        const reservedSpaceA = Buffer.from(firstOpt.options.user.id, "base64url").toString("utf8");
        const authA = createSoftwareAuthenticator();

        const badOriginCred = yield* authA.create(firstOpt.options, {
          origin: "https://wrong.example",
        });

        const failedComplete = yield* postForm(
          jarA,
          url,
          "/create/complete",
          new URLSearchParams({
            csrf: csrfA,
            invite: invite1Code,
            label: "Workspace A",
            challengeId: firstOpt.challengeId,
            credential: badOriginCred,
            returnTo: "/",
          }),
        );

        assert.equal(failedComplete.status, 400);

        // Retry with the same invite -> gets the EXACT SAME reserved spaceId!
        const retryCreated = yield* createWorkspaceInBrowser(
          url,
          jarA,
          authA,
          invite1Code,
          "Workspace A",
        );

        assert.equal(retryCreated.spaceId, reservedSpaceA, "retry reused exact reserved spaceId");

        // Reusing the now-consumed invite is rejected
        const usedInviteRes = yield* postJson(jarA, url, "/auth/passkey/register/options", csrfA, {
          invite: invite1Code,
          label: "Second Try",
        });

        assert.equal(usedInviteRes.status, 403);

        // Create Workspace B with a second invite
        const inviteB = yield* issueInvite(url, "Workspace B");
        const jarB = yield* openBrowserJar;
        const authB = createSoftwareAuthenticator();

        const spaceB = yield* createWorkspaceInBrowser(
          url,
          jarB,
          authB,
          inviteB.code,
          "Workspace B",
        );

        assert.notEqual(retryCreated.spaceId, spaceB.spaceId);

        // Issue an OAuth token in Workspace A
        const client = yield* registerClientDirect(
          url,
          ["http://127.0.0.1:44003/cb"],
          "Cross Client",
        );

        const pkce = makePkce();
        const authUrl = new URL(`${url}/authorize`);

        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", client.client_id);
        authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:44003/cb");
        authUrl.searchParams.set("code_challenge", pkce.challenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        authUrl.searchParams.set("resource", `${url}/mcp`);

        const cbA = yield* approveConsentInBrowser(url, jarA, authUrl);
        const codeA = cbA.searchParams.get("code") ?? "";

        // Swapping space suffix on authorization code -> rejected
        const swappedCode = `${Option.getOrThrow(parseToken(codeA)).secret}.${spaceB.spaceId}`;

        const swappedCodeRes = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: swappedCode,
            client_id: client.client_id,
            redirect_uri: "http://127.0.0.1:44003/cb",
            code_verifier: pkce.verifier,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(swappedCodeRes.status, 400);

        // Exchange valid codeA
        const tokARes = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: codeA,
            client_id: client.client_id,
            redirect_uri: "http://127.0.0.1:44003/cb",
            code_verifier: pkce.verifier,
            resource: `${url}/mcp`,
          }),
        );

        const tokA = yield* decodeAnswer(tokARes, TokenPayload);

        // Swapped access token & refresh token -> rejected
        const swappedAccess = `${Option.getOrThrow(parseToken(tokA.access_token)).secret}.${spaceB.spaceId}`;

        assert.equal((yield* pingMcp(url, swappedAccess)).status, 401);

        const swappedRefresh = `${Option.getOrThrow(parseToken(tokA.refresh_token ?? "")).secret}.${spaceB.spaceId}`;

        const swappedRefreshRes = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: swappedRefresh,
            client_id: client.client_id,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(swappedRefreshRes.status, 400);

        // Swapped recovery key -> rejected
        const recPageB = yield* jarB.send(`${url}/recover`);
        const recCsrfB = extractInput(recPageB.text, "csrf");
        const swappedRecKey = `${Option.getOrThrow(parseToken(retryCreated.recoveryKey)).secret}.${spaceB.spaceId}`;

        const swappedRecRes = yield* postJson(jarB, url, "/auth/recover/options", recCsrfB, {
          recoveryKey: swappedRecKey,
        });

        assert.equal(swappedRecRes.status, 401);

        // Swapped passkey userHandle (authA's key claiming spaceB's userHandle) -> rejected
        const signInPage = yield* jarB.send(`${url}/signin`);
        const signInCsrf = extractInput(signInPage.text, "csrf");
        const optBRes = yield* postJson(jarB, url, "/auth/passkey/login/options", signInCsrf, {});
        const optB = yield* decodeAnswer(optBRes, LoginOptionsPayload);

        const spoofedCred = yield* authA.get(optB.options, {
          origin: url,
          userHandle: Buffer.from(spaceB.spaceId, "utf8").toString("base64url"),
        });

        const spoofedLogin = yield* postForm(
          jarB,
          url,
          "/signin/complete",
          new URLSearchParams({
            csrf: signInCsrf,
            challengeId: optB.challengeId,
            credential: spoofedCred,
            returnTo: "/",
          }),
        );

        assert.equal(spoofedLogin.status, 401);
      }),
    ));

  it("never redirects to a client before a signed-in person decides", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const redirectUri = "https://client.example/cb";
        const client = yield* registerClientDirect(url, [redirectUri], "Open Redirect");

        const valid = {
          response_type: "code",
          client_id: client.client_id,
          redirect_uri: redirectUri,
          code_challenge: makePkce().challenge,
          code_challenge_method: "S256",
          resource: `${url}/mcp`,
          state: "s",
        };

        const invalid = [
          { ...valid, response_type: "token" },
          { ...valid, code_challenge_method: "plain" },
          { ...valid, code_challenge: "short" },
          { ...valid, scope: "admin" },
          { ...valid, resource: "https://other.example/mcp" },
          { ...valid, state: Str.repeat(513)("s") },
        ];

        const stranger = yield* openBrowserJar;

        for (const params of invalid) {
          const query = new URLSearchParams(params).toString();
          const answer = yield* stranger.send(`${url}/authorize?${query}`);

          assert.equal(answer.headers.get("location"), null, query);
          assert.equal(answer.status, 400);
          assert.match(answer.text, /id="error-title"/u);
        }

        // Nor from the form: a visitor with a CSRF token of their own is still a stranger.
        const signInPage = yield* stranger.send(`${url}/signin`);
        const csrf = extractInput(signInPage.text, "csrf");

        const denied = yield* postForm(
          stranger,
          url,
          "/authorize",
          new URLSearchParams({ ...valid, csrf, decision: "deny" }),
        );

        assert.deepEqual([denied.status, denied.headers.get("location")], [401, null]);

        // Signed in: an invalid request still gets the page, and "deny" reaches the client.
        const invite = yield* issueInvite(url, "Redirect Owner");
        const jar = yield* openBrowserJar;

        const created = yield* createWorkspaceInBrowser(
          url,
          jar,
          createSoftwareAuthenticator(),
          invite.code,
        );

        const decide = (params: Readonly<Record<string, string>>) =>
          postForm(
            jar,
            url,
            "/authorize",
            new URLSearchParams({ ...params, csrf: created.csrf, decision: "deny" }),
          );

        const rejected = yield* decide({ ...valid, resource: "https://other.example/mcp" });
        const declined = yield* decide(valid);
        const location = new URL(declined.headers.get("location") ?? "");

        assert.deepEqual([rejected.status, rejected.headers.get("location")], [400, null]);
        assert.equal(declined.status, 302);
        assert.equal(`${location.origin}${location.pathname}`, redirectUri);
        assert.equal(location.searchParams.get("error"), "access_denied");
      }),
    ));

  it("removes every other passkey and browser on request, and keeps connected agents", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const invite = yield* issueInvite(url, "Stolen Laptop");
        const stolenJar = yield* openBrowserJar;
        const stolen = createSoftwareAuthenticator();

        const created = yield* createWorkspaceInBrowser(
          url,
          stolenJar,
          stolen,
          invite.code,
          "Stolen Studio",
        );

        const redirectUri = "http://127.0.0.1:44004/cb";
        const client = yield* registerClientDirect(url, [redirectUri], "Kept Agent");
        const grant = yield* authorizeGrant(url, stolenJar, client.client_id, redirectUri);

        // Approved from the stolen browser, not redeemed yet: not a connected agent.
        const pending = makePkce();
        const pendingUrl = new URL(`${url}/authorize`);

        pendingUrl.search = new URLSearchParams({
          response_type: "code",
          client_id: client.client_id,
          redirect_uri: redirectUri,
          code_challenge: pending.challenge,
          code_challenge_method: "S256",
          resource: `${url}/mcp`,
        }).toString();

        const pendingCallback = yield* approveConsentInBrowser(url, stolenJar, pendingUrl);

        const safeJar = yield* openBrowserJar;
        const safe = createSoftwareAuthenticator();
        const recoverPage = yield* safeJar.send(`${url}/recover`);
        const checkbox = /<input[^>]*id="recover-remove-others"[^>]*>/u.exec(recoverPage.text);

        assert.ok(checkbox !== null, "the option is on the page");
        assert.doesNotMatch(checkbox[0], /checked/u);

        const { answer, options } = yield* recoverInBrowser(
          url,
          safeJar,
          safe,
          created.recoveryKey,
          true,
        );

        assert.equal(answer.status, 200);
        // A device that keeps a removed passkey must be able to make its replacement.
        assert.deepEqual(options.excludeCredentials ?? [], []);
        assert.match(answer.text, /id="recovery-impact"/u);
        assert.match(answer.text, /1<\/strong> agent remains connected/u);
        assert.match(answer.text, /href="\/#connected-clients"/u);

        const oldHome = yield* stolenJar.send(`${url}/`);

        const oldSignIn = yield* Effect.flatMap(openBrowserJar, (jar) =>
          signInInBrowser(url, jar, stolen),
        );

        const newSignIn = yield* Effect.flatMap(openBrowserJar, (jar) =>
          signInInBrowser(url, jar, safe),
        );

        const newHome = yield* safeJar.send(`${url}/`);

        assert.equal(oldHome.status, 200);
        assert.match(oldHome.text, /href="\/signin">Sign in</u);
        assert.doesNotMatch(oldHome.text, /id="workspace-id"/u);
        assert.equal(oldSignIn.status, 401);
        assert.equal(newSignIn.status, 302);
        assert.equal(newHome.status, 200);
        assert.equal(extractWorkspaceId(newHome.text), created.spaceId);
        assert.match(newHome.text, /id="workspace-passkeys">1</u);
        assert.match(newHome.text, /id="connected-clients"/u);

        assert.equal((yield* pingMcp(url, grant.access_token)).status, 200);

        const late = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: pendingCallback.searchParams.get("code") ?? "",
            client_id: client.client_id,
            redirect_uri: redirectUri,
            code_verifier: pending.verifier,
            resource: `${url}/mcp`,
          }),
        );

        const oldKeyStatus = yield* recoveryKeyStatus(url, created.recoveryKey);
        const newKeyStatus = yield* recoveryKeyStatus(url, extractRecoveryKey(answer.text));

        assert.equal(late.status, 400);
        assert.equal(oldKeyStatus, 401);
        assert.equal(newKeyStatus, 200);
      }),
    ));

  it("replaces the recovery key only with a passkey confirmation made for it", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const invite = yield* issueInvite(url, "Lost Response");
        const jar = yield* openBrowserJar;
        const authenticator = createSoftwareAuthenticator();

        const created = yield* createWorkspaceInBrowser(
          url,
          jar,
          authenticator,
          invite.code,
          "Key Studio",
        );

        const { csrf } = created;
        const home = yield* jar.send(`${url}/`);

        assert.match(home.text, /id="link-new-recovery-key"[^>]*href="\/recovery-key"/u);

        const keyPage = yield* jar.send(`${url}/recovery-key`);

        assert.equal(keyPage.status, 200);
        assert.match(keyPage.text, /id="new-recovery-key-btn"/u);

        const begin = (from: BrowserJar, token: string) =>
          Effect.flatMap(postJson(from, url, "/auth/recovery-key/options", token, {}), (answer) =>
            decodeAnswer(answer, LoginOptionsPayload),
          );

        const complete = (from: BrowserJar, token: string, challengeId: string, proof: string) =>
          postForm(
            from,
            url,
            "/recovery-key/complete",
            new URLSearchParams({ csrf: token, challengeId, credential: proof }),
          );

        // Signed out: no page, no challenge, no key.
        const stranger = yield* openBrowserJar;
        const strangerPage = yield* stranger.send(`${url}/signin`);
        const strangerCsrf = extractInput(strangerPage.text, "csrf");
        const closed = yield* stranger.send(`${url}/recovery-key`);

        const refused = yield* postJson(
          stranger,
          url,
          "/auth/recovery-key/options",
          strangerCsrf,
          {},
        );

        assert.deepEqual([closed.status, closed.headers.get("location")], [302, "/signin"]);
        assert.equal(refused.status, 401);

        // A stolen session alone: a sign-in's passkey answer does not confirm this action.
        const signInOptions = yield* Effect.flatMap(
          postJson(jar, url, "/auth/passkey/login/options", csrf, {}),
          (answer) => decodeAnswer(answer, LoginOptionsPayload),
        );

        const forSignIn = yield* authenticator.get(signInOptions.options, { origin: url });
        const first = yield* begin(jar, csrf);
        const wrongPurpose = yield* complete(jar, csrf, first.challengeId, forSignIn);

        assert.equal(wrongPurpose.status, 400);

        // Nor does a confirmation made in another browser's session.
        const otherJar = yield* openBrowserJar;

        yield* signInInBrowser(url, otherJar, authenticator);

        const otherHome = yield* otherJar.send(`${url}/`);
        const otherCsrf = extractInput(otherHome.text, "csrf");
        const second = yield* begin(jar, csrf);
        const forThisOne = yield* authenticator.get(second.options, { origin: url });
        const moved = yield* complete(otherJar, otherCsrf, second.challengeId, forThisOne);

        const keptKeyStatus = yield* recoveryKeyStatus(url, created.recoveryKey);

        assert.equal(moved.status, 400);
        assert.equal(keptKeyStatus, 200);

        // The owner: a new key, shown once, and the old one is gone.
        const third = yield* begin(jar, csrf);
        const proof = yield* authenticator.get(third.options, { origin: url });
        const replaced = yield* complete(jar, csrf, third.challengeId, proof);
        const newKey = extractRecoveryKey(replaced.text);

        const replacedKeyStatus = yield* recoveryKeyStatus(url, created.recoveryKey);
        const newKeyStatus = yield* recoveryKeyStatus(url, newKey);

        assert.equal(replaced.status, 200);
        assert.ok(Str.startsWith("mnl_rec_")(newKey));
        assert.equal(replacedKeyStatus, 401);
        assert.equal(newKeyStatus, 200);

        // Sending the form again neither shows the key nor makes another.
        const replayed = yield* complete(jar, csrf, third.challengeId, proof);

        const stillNewKeyStatus = yield* recoveryKeyStatus(url, newKey);

        assert.equal(replayed.status, 400);
        assert.equal(extractRecoveryKey(replayed.text), "");
        assert.equal(stillNewKeyStatus, 200);
      }),
    ));

  it("answers the same for a workspace that exists and one that does not", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const invite = yield* issueInvite(url, "Probed");
        const owner = createSoftwareAuthenticator();

        const ownerJar = yield* openBrowserJar;
        const created = yield* createWorkspaceInBrowser(url, ownerJar, owner, invite.code);
        const jar = yield* openBrowserJar;
        const signInPage = yield* jar.send(`${url}/signin`);
        const csrf = extractInput(signInPage.text, "csrf");
        const client = yield* registerClientDirect(url, ["http://127.0.0.1:44005/cb"]);

        const signIn = (space: string) =>
          Effect.gen(function* () {
            const stranger = createSoftwareAuthenticator();
            const user = { id: Buffer.from(space, "utf8").toString("base64url") };

            yield* stranger.create(
              { challenge: randomBase64Url(32), rp: {}, user },
              { origin: url },
            );

            return yield* signInInBrowser(url, jar, stranger);
          });

        const recoverComplete = (space: string) =>
          postForm(
            jar,
            url,
            "/recover/complete",
            new URLSearchParams({
              csrf,
              recoveryKey: `mnl_rec_wrong.${space}`,
              challengeId: "chg_x",
              credential: "{}",
            }),
          );

        const token = (fields: Readonly<Record<string, string>>) =>
          postTokenForm(url, new URLSearchParams({ client_id: client.client_id, ...fields }));

        const sent = (
          method: HttpMethod.HttpMethod,
          path: string,
          credential: string,
          headers: Readonly<Record<string, string>> = {},
        ) =>
          manualHttp(`${url}${path}`, {
            method,
            headers: { Authorization: `Bearer ${credential}`, ...headers },
          });

        const probes = [
          signIn,
          recoverComplete,
          (space: string) =>
            postJson(jar, url, "/auth/recover/options", csrf, {
              recoveryKey: `mnl_rec_wrong.${space}`,
            }),
          (space: string) =>
            token({
              grant_type: "authorization_code",
              code: `mnl_cod_wrong.${space}`,
              redirect_uri: "http://127.0.0.1:44005/cb",
              code_verifier: makePkce().verifier,
            }),
          (space: string) =>
            token({ grant_type: "refresh_token", refresh_token: `mnl_ort_wrong.${space}` }),
          (space: string) =>
            manualHttp(`${url}/revoke`, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ token: `mnl_oat_wrong.${space}` }).toString(),
            }),
          (space: string) =>
            manualHttp(`${url}/`, { headers: { Cookie: `manual_session=mnl_ses_wrong.${space}` } }),
          (space: string) => pingMcp(url, `mnl_oat_wrong.${space}`),
          (space: string) => sent("GET", "/mcp", `mnl_oat_wrong.${space}`),
          (space: string) =>
            sent("GET", "/mcp", `mnl_oat_wrong.${space}`, { "Manual-Events": "inbox" }),
          (space: string) =>
            sent("PUT", "/mcp", `mnl_oat_wrong.${space}`, { "Manual-Events": "inbox" }),
          (space: string) =>
            sent("POST", "/mcp", `mnl_oat_wrong.${space}`, { Origin: "https://evil.example" }),
          (space: string) => sent("GET", "/v1/device/projects", `mnl_dev_wrong.${space}`),
          (space: string) => sent("POST", "/v1/device/nothing", `mnl_dev_wrong.${space}`),
          (space: string) => sent("GET", "/v1/connector/deliveries", `mnl_con_wrong.${space}`),
          (space: string) => manualHttp(`${url}/v1/files/mnl_fil_wrong.${space}`),
          (space: string) =>
            Effect.flatMap(jsonText({ code: `${space}-AAAA-AAAA`, deviceName: "x" }), (body) =>
              manualHttp(`${url}/v1/pair`, { method: "POST", body }),
            ),
        ];

        /** What a caller sees, without what is random in every answer. */
        const seen = ({ headers, status, text }: HttpAnswer) => ({
          status,
          text: Str.replace(/nonce="[^"]*"/gu, "")(text),
          headers: Arr.filter(
            [...headers],
            ([name]) => !Arr.contains(["date", "content-security-policy", "set-cookie"], name),
          ),
        });

        const differences = yield* Effect.forEach(
          probes,
          (probe, index) =>
            Effect.gen(function* () {
              const known = yield* probe(created.spaceId);
              const unknown = yield* probe("ZZZZZZ");

              return { index, known: seen(known), unknown: seen(unknown) };
            }),
          { concurrency: 1 },
        );

        assert.deepEqual(
          Arr.map(differences, ({ index, known }) => ({ index, ...known })),
          Arr.map(differences, ({ index, unknown }) => ({ index, ...unknown })),
        );
      }),
    ));

  it("preserves OAuth continuation when switching workspace from consent via sign-in, invite creation, or recovery, and drops it on plain sign-out", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;

        const extractSignoutForm = (html: string) =>
          /<form[^>]*id="signout-form"[^>]*>([\s\S]*?)<\/form>/u.exec(html)?.[1] ?? "";

        const extractHref = (html: string, id: string) => {
          const raw =
            new RegExp(`id="${id}"[^>]*href="([^"]*)"|href="([^"]*)"[^>]*id="${id}"`, "u").exec(
              html,
            )?.[1] ??
            new RegExp(`href="([^"]*)"[^>]*id="${id}"`, "u").exec(html)?.[1] ??
            "";

          return Str.replaceAll("&amp;", "&")(raw);
        };

        const inviteA = yield* issueInvite(url, "Switch A");
        const inviteB = yield* issueInvite(url, "Switch B");
        const inviteC = yield* issueInvite(url, "Switch C");

        const authA = createSoftwareAuthenticator();
        const authB = createSoftwareAuthenticator();
        const authC = createSoftwareAuthenticator();

        const jar = yield* openBrowserJar;
        const wsA = yield* createWorkspaceInBrowser(url, jar, authA, inviteA.code, "Alpha Space");

        const setupJarB = yield* openBrowserJar;

        const wsB = yield* createWorkspaceInBrowser(
          url,
          setupJarB,
          authB,
          inviteB.code,
          "Beta Space",
        );

        const redirectUri = "http://127.0.0.1:44010/cb";
        const client = yield* registerClientDirect(url, [redirectUri], "Switch Client");

        const makeAuthorizeUrl = (state: string) => {
          const pkce = makePkce();
          const target = new URL(`${url}/authorize`);

          target.searchParams.set("response_type", "code");
          target.searchParams.set("client_id", client.client_id);
          target.searchParams.set("redirect_uri", redirectUri);
          target.searchParams.set("code_challenge", pkce.challenge);
          target.searchParams.set("code_challenge_method", "S256");
          target.searchParams.set("scope", "manual");
          target.searchParams.set("resource", `${url}/mcp`);
          target.searchParams.set("state", state);

          return { authUrl: target, verifier: pkce.verifier };
        };

        // 1. Switch from consent -> sign in to Workspace B -> fresh consent -> approve -> code for B
        const flow1 = makeAuthorizeUrl("switch-signin-state");
        const consentA = yield* jar.send(flow1.authUrl.toString());

        assert.equal(consentA.status, 200);
        assert.match(
          consentA.text,
          new RegExp(`id="consent-workspace"[^>]*>Alpha Space \\(${wsA.spaceId}\\)`, "u"),
        );

        const signoutForm1 = extractSignoutForm(consentA.text);
        const switchReturnTo1 = extractInput(signoutForm1, "returnTo");

        assert.ok(
          Str.startsWith("/authorize?")(switchReturnTo1),
          "consent signout carries returnTo",
        );

        const switchRes1 = yield* postForm(
          jar,
          url,
          "/signout",
          new URLSearchParams({
            csrf: extractInput(signoutForm1, "csrf"),
            returnTo: switchReturnTo1,
          }),
        );

        assert.equal(switchRes1.status, 302);
        const signInLoc1 = switchRes1.headers.get("location") ?? "";

        assert.ok(Str.startsWith("/signin?returnTo=")(signInLoc1), `got ${signInLoc1}`);
        const carried1 = Option.fromNullOr(new URL(signInLoc1, url).searchParams.get("returnTo"));

        assert.ok(Option.isSome(carried1));

        const signInRes1 = yield* signInInBrowser(url, jar, authB, carried1);

        assert.equal(signInRes1.status, 302);
        const resumedLoc1 = signInRes1.headers.get("location") ?? "";

        assert.ok(Str.startsWith("/authorize?")(resumedLoc1), `got ${resumedLoc1}`);

        // Resuming requires fresh consent in Workspace B (never auto-approved)
        const consentB = yield* jar.send(`${url}${resumedLoc1}`);

        assert.equal(consentB.status, 200);
        assert.match(
          consentB.text,
          new RegExp(`id="consent-workspace"[^>]*>Beta Space \\(${wsB.spaceId}\\)`, "u"),
        );
        assert.match(consentB.text, /id="consent-client-name"[^>]*>Switch Client</u);

        const cb1 = yield* approveConsentInBrowser(url, jar, new URL(resumedLoc1, url));

        assert.equal(cb1.searchParams.get("iss"), url);
        assert.equal(cb1.searchParams.get("state"), "switch-signin-state");
        const code1 = cb1.searchParams.get("code") ?? "";

        assert.ok(Str.endsWith(`.${wsB.spaceId}`)(code1));

        const tok1Res = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "authorization_code",
            code: code1,
            client_id: client.client_id,
            redirect_uri: redirectUri,
            code_verifier: flow1.verifier,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(tok1Res.status, 200);
        const tok1 = yield* decodeAnswer(tok1Res, TokenPayload);

        assert.ok(Str.endsWith(`.${wsB.spaceId}`)(tok1.access_token));
        assert.equal((yield* pingMcp(url, tok1.access_token)).status, 200);

        // 2. Switch from consent -> create Workspace C with invite -> fresh consent -> approve -> code for C
        const flow2 = makeAuthorizeUrl("switch-create-state");
        const consentB2 = yield* jar.send(flow2.authUrl.toString());
        const signoutForm2 = extractSignoutForm(consentB2.text);

        const switchRes2 = yield* postForm(
          jar,
          url,
          "/signout",
          new URLSearchParams({
            csrf: extractInput(signoutForm2, "csrf"),
            returnTo: extractInput(signoutForm2, "returnTo"),
          }),
        );

        assert.equal(switchRes2.status, 302);
        const signInPage2 = yield* jar.send(`${url}${switchRes2.headers.get("location") ?? ""}`);
        const createHref = extractHref(signInPage2.text, "link-create");

        assert.ok(Str.startsWith("/create?returnTo=")(createHref), `got ${createHref}`);
        const carried2 = Option.fromNullOr(new URL(createHref, url).searchParams.get("returnTo"));

        const wsC = yield* createWorkspaceInBrowser(
          url,
          jar,
          authC,
          inviteC.code,
          "Gamma Space",
          carried2,
        );

        const continueCreateHref = extractHref(wsC.recoveryHtml, "continue-btn");

        assert.ok(Str.startsWith("/authorize?")(continueCreateHref), `got ${continueCreateHref}`);

        const consentC = yield* jar.send(`${url}${continueCreateHref}`);

        assert.equal(consentC.status, 200);
        assert.match(
          consentC.text,
          new RegExp(`id="consent-workspace"[^>]*>Gamma Space \\(${wsC.spaceId}\\)`, "u"),
        );
        assert.match(consentC.text, /id="consent-client-name"[^>]*>Switch Client</u);

        const cb2 = yield* approveConsentInBrowser(url, jar, new URL(continueCreateHref, url));

        assert.equal(cb2.searchParams.get("iss"), url);
        assert.equal(cb2.searchParams.get("state"), "switch-create-state");
        assert.ok(Str.endsWith(`.${wsC.spaceId}`)(cb2.searchParams.get("code") ?? ""));

        // 3. Switch from consent -> recover Workspace A -> fresh consent -> approve -> code for A
        const flow3 = makeAuthorizeUrl("switch-recover-state");
        const consentC2 = yield* jar.send(flow3.authUrl.toString());
        const signoutForm3 = extractSignoutForm(consentC2.text);

        const switchRes3 = yield* postForm(
          jar,
          url,
          "/signout",
          new URLSearchParams({
            csrf: extractInput(signoutForm3, "csrf"),
            returnTo: extractInput(signoutForm3, "returnTo"),
          }),
        );

        assert.equal(switchRes3.status, 302);
        const signInPage3 = yield* jar.send(`${url}${switchRes3.headers.get("location") ?? ""}`);
        const recoverHref = extractHref(signInPage3.text, "link-recover");

        assert.ok(Str.startsWith("/recover?returnTo=")(recoverHref), `got ${recoverHref}`);
        const carried3 = Option.fromNullOr(new URL(recoverHref, url).searchParams.get("returnTo"));

        const authA2 = createSoftwareAuthenticator();

        const recovered = yield* recoverInBrowser(
          url,
          jar,
          authA2,
          wsA.recoveryKey,
          false,
          carried3,
        );

        assert.equal(recovered.answer.status, 200);
        const continueRecoverHref = extractHref(recovered.answer.text, "continue-btn");

        assert.ok(Str.startsWith("/authorize?")(continueRecoverHref), `got ${continueRecoverHref}`);

        const consentA2 = yield* jar.send(`${url}${continueRecoverHref}`);

        assert.equal(consentA2.status, 200);
        assert.match(
          consentA2.text,
          new RegExp(`id="consent-workspace"[^>]*>Alpha Space \\(${wsA.spaceId}\\)`, "u"),
        );
        assert.match(consentA2.text, /id="consent-client-name"[^>]*>Switch Client</u);

        const cb3 = yield* approveConsentInBrowser(url, jar, new URL(continueRecoverHref, url));

        assert.equal(cb3.searchParams.get("iss"), url);
        assert.equal(cb3.searchParams.get("state"), "switch-recover-state");
        assert.ok(Str.endsWith(`.${wsA.spaceId}`)(cb3.searchParams.get("code") ?? ""));

        // 4. Plain sign-out from workspace home drops continuation
        const home = yield* jar.send(`${url}/`);

        assert.equal(home.status, 200);
        assert.equal(extractInput(extractSignoutForm(home.text), "returnTo"), "");

        const plainSignout = yield* postForm(
          jar,
          url,
          "/signout",
          new URLSearchParams({ csrf: extractInput(extractSignoutForm(home.text), "csrf") }),
        );

        assert.deepEqual(
          [plainSignout.status, plainSignout.headers.get("location")],
          [302, "/signin"],
        );

        const afterPlainSignIn = yield* signInInBrowser(url, jar, authA2);

        assert.deepEqual(
          [afterPlainSignIn.status, afterPlainSignIn.headers.get("location")],
          [302, "/"],
        );
      }),
    ));

  it("refuses approving a stale consent form after the session switched to another workspace", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const inviteA = yield* issueInvite(url, "Consent Alpha");
        const inviteB = yield* issueInvite(url, "Consent Beta");
        const authA = createSoftwareAuthenticator();
        const authB = createSoftwareAuthenticator();
        const jar = yield* openBrowserJar;

        const wsA = yield* createWorkspaceInBrowser(url, jar, authA, inviteA.code, "Consent Alpha");
        const wsB = yield* createWorkspaceInBrowser(url, jar, authB, inviteB.code, "Consent Beta");

        // Switch jar back to Alpha so tab 1 opens consent showing Alpha.
        yield* signInInBrowser(url, jar, authA);

        const redirectUri = "http://127.0.0.1:44012/cb";
        const client = yield* registerClientDirect(url, [redirectUri], "Two Tab Client");
        const pkce = makePkce();
        const authUrl = new URL(`${url}/authorize`);

        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", client.client_id);
        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set("code_challenge", pkce.challenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        authUrl.searchParams.set("resource", `${url}/mcp`);
        authUrl.searchParams.set("state", "two-tab-state");

        // Tab 1 renders consent for Alpha.
        const consentAlpha = yield* jar.send(authUrl.toString());

        assert.equal(consentAlpha.status, 200);
        assert.match(
          consentAlpha.text,
          new RegExp(`id="consent-workspace"[^>]*>Consent Alpha \\(${wsA.spaceId}\\)`, "u"),
        );

        const staleForm = new URLSearchParams({
          csrf: extractInput(consentAlpha.text, "csrf"),
          space_id: extractInput(consentAlpha.text, "space_id"),
          response_type: "code",
          client_id: extractInput(consentAlpha.text, "client_id"),
          redirect_uri: extractInput(consentAlpha.text, "redirect_uri"),
          code_challenge: extractInput(consentAlpha.text, "code_challenge"),
          code_challenge_method: "S256",
          scope: extractInput(consentAlpha.text, "scope"),
          resource: extractInput(consentAlpha.text, "resource"),
          state: extractInput(consentAlpha.text, "state"),
          decision: "approve",
        });

        // Tab 2 switches the browser's active session cookie to Beta.
        const switched = yield* signInInBrowser(url, jar, authB);

        assert.equal(switched.status, 302);

        // Tab 1 submits its stale Alpha consent form: must NOT issue a Beta code; re-renders Beta consent.
        const staleApproval = yield* postForm(jar, url, "/authorize", staleForm);

        assert.equal(staleApproval.status, 200);
        assert.equal(staleApproval.headers.get("location"), null);
        assert.match(
          staleApproval.text,
          new RegExp(`id="consent-workspace"[^>]*>Consent Beta \\(${wsB.spaceId}\\)`, "u"),
        );
        assert.equal(extractInput(staleApproval.text, "space_id"), wsB.spaceId);

        // Approving the refreshed consent form for Beta succeeds and issues a Beta code.
        const refreshedForm = new URLSearchParams({
          csrf: extractInput(staleApproval.text, "csrf"),
          space_id: extractInput(staleApproval.text, "space_id"),
          response_type: "code",
          client_id: extractInput(staleApproval.text, "client_id"),
          redirect_uri: extractInput(staleApproval.text, "redirect_uri"),
          code_challenge: extractInput(staleApproval.text, "code_challenge"),
          code_challenge_method: "S256",
          scope: extractInput(staleApproval.text, "scope"),
          resource: extractInput(staleApproval.text, "resource"),
          state: extractInput(staleApproval.text, "state"),
          decision: "approve",
        });

        const approvedBeta = yield* postForm(jar, url, "/authorize", refreshedForm);

        assert.equal(approvedBeta.status, 302);
        const location = approvedBeta.headers.get("location");

        assert.ok(location !== null);
        const code = new URL(location).searchParams.get("code") ?? "";

        assert.ok(Str.endsWith(`.${wsB.spaceId}`)(code), `expected Beta code, got ${code}`);
      }),
    ));

  it("refuses tampered or external returnTo on sign-out, sign-in, invite creation, and recovery", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const invite = yield* issueInvite(url, "Tamper Owner");
        const invite2 = yield* issueInvite(url, "Tamper Create");
        const auth = createSoftwareAuthenticator();
        const jar = yield* openBrowserJar;
        const ws = yield* createWorkspaceInBrowser(url, jar, auth, invite.code, "Tamper Space");

        const redirectUri = "http://127.0.0.1:44011/cb";
        const client = yield* registerClientDirect(url, [redirectUri], "Legit Client");
        const pkce = makePkce();

        const tamperedAuthorize = (overrides: Readonly<Record<string, string>>) =>
          `/authorize?${new URLSearchParams({
            response_type: "code",
            client_id: client.client_id,
            redirect_uri: redirectUri,
            code_challenge: pkce.challenge,
            code_challenge_method: "S256",
            scope: "manual",
            resource: `${url}/mcp`,
            ...overrides,
          }).toString()}`;

        const badReturnTos = [
          "https://evil.example/authorize?a=1",
          "//evil.example/authorize?a=1",
          "/mcp",
          `${tamperedAuthorize({})}#frag`,
          tamperedAuthorize({ client_id: "mc1_invalid" }),
          tamperedAuthorize({ redirect_uri: "https://evil.example/cb" }),
          tamperedAuthorize({ code_challenge_method: "plain" }),
          tamperedAuthorize({ code_challenge: "short" }),
          tamperedAuthorize({ resource: "https://other.example/mcp" }),
          tamperedAuthorize({ scope: "admin" }),
        ];

        for (const bad of badReturnTos) {
          // 1. POST /signout drops tampered/external returnTo
          const home = yield* jar.send(`${url}/`);
          const csrf = extractInput(home.text, "csrf");

          const out = yield* postForm(
            jar,
            url,
            "/signout",
            new URLSearchParams({ csrf, returnTo: bad }),
          );

          assert.deepEqual([out.status, out.headers.get("location")], [302, "/signin"], bad);

          // 2. GET /signin?returnTo=<bad> drops it from hidden input and nav links
          const signInPage = yield* jar.send(`${url}/signin?returnTo=${encodeURIComponent(bad)}`);

          assert.equal(extractInput(signInPage.text, "returnTo"), "/", bad);
          assert.match(signInPage.text, /id="link-create" href="\/create"/u);
          assert.match(signInPage.text, /id="link-recover" href="\/recover"/u);

          // 3. POST /signin/complete ignores tampered/external returnTo and redirects to "/"
          const signedIn = yield* signInInBrowser(url, jar, auth, Option.some(bad));

          assert.deepEqual([signedIn.status, signedIn.headers.get("location")], [302, "/"], bad);
        }

        // 4. POST /create/complete and POST /recover/complete refuse tampered/external returnTo
        const externalBad = Option.some("https://evil.example/steal");

        const tamperedBad = Option.some(
          tamperedAuthorize({ redirect_uri: "https://evil.example/cb" }),
        );

        const createJar = yield* openBrowserJar;

        const createdBad = yield* createWorkspaceInBrowser(
          url,
          createJar,
          createSoftwareAuthenticator(),
          invite2.code,
          "Safe Created",
          tamperedBad,
        );

        assert.match(createdBad.recoveryHtml, /id="continue-btn"[^>]*href="\/"/u);

        const recoverJar = yield* openBrowserJar;

        const recoveredBad = yield* recoverInBrowser(
          url,
          recoverJar,
          createSoftwareAuthenticator(),
          ws.recoveryKey,
          false,
          externalBad,
        );

        assert.equal(recoveredBad.answer.status, 200);
        assert.match(recoveredBad.answer.text, /id="continue-btn"[^>]*href="\/"/u);
      }),
    ));
});

const EVENTS_ORIGIN = "https://oauth-hooks.receiver.example";

const webhookSecret = (fill: number) => `whsec_${Base64.encode(new Uint8Array(32).fill(fill))}`;

const VerificationChallenge = Schema.Struct({
  type: Schema.Literal("verification"),
  challenge: Schema.String,
});

const decodeVerificationChallenge = Schema.decodeOption(
  Schema.fromJsonString(VerificationChallenge),
);

const SubscribeRpcEnvelope = Schema.Struct({
  result: Schema.Struct({
    id: Schema.String,
    refreshBefore: Schema.String,
    cursor: Schema.String,
  }),
});

const DeliveredEventPayload = Schema.Struct({
  eventId: Schema.String,
  name: Schema.String,
  data: Schema.Struct({
    annotationId: Schema.String,
  }),
});

const CredentialsEnvelope = Schema.Struct({
  credentials: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      name: Schema.String,
    }),
  ),
});

interface ReceivedWebhook {
  readonly path: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

const startWebhookReceiver = () =>
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<ReceivedWebhook>();
    const serverContext = yield* Layer.build(NodeHttpServer.layerTest);
    const server = Context.get(serverContext, HttpServer.HttpServer);

    const app = Effect.interruptible(
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* Effect.orElseSucceed(req.text, () => "");
        const entry: ReceivedWebhook = { path: req.url, body, headers: req.headers };

        yield* Queue.offer(received, entry);

        return yield* Option.match(decodeVerificationChallenge(body), {
          onSome: ({ challenge }) =>
            Effect.map(jsonText({ challenge }), (text) =>
              HttpServerResponse.text(text, { status: 200, contentType: "application/json" }),
            ),
          onNone: () =>
            Effect.succeed(
              HttpServerResponse.text('{"ok":true}', {
                status: 200,
                contentType: "application/json",
              }),
            ),
        }).pipe(Effect.orDie);
      }),
    );

    yield* server.serve(app);

    const port = Match.value(server.address).pipe(
      Match.tag("InetAddressV4", (addr) => addr.port),
      Match.tag("InetAddressV6", (addr) => addr.port),
      Match.orElse(() => 0),
    );

    const next = (timeout: Duration.Input = "15 seconds") =>
      Queue.take(received).pipe(Effect.timeoutOption(timeout));

    const takeNext = (timeout: Duration.Input = "15 seconds") =>
      Effect.map(next(timeout), Option.getOrThrow);

    const expectQuiet = (timeout: Duration.Input) =>
      Effect.map(next(timeout), (item) => {
        assert.ok(Option.isNone(item), "expected no further webhook deliveries");
      });

    return { url: `http://127.0.0.1:${port}`, next, takeNext, expectQuiet };
  });

const subscribeWebhook = (url: string, accessToken: string, callbackPath: string, secret: string) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      jsonrpc: "2.0",
      id: 1,
      method: "events/subscribe",
      params: {
        name: "annotation.created",
        delivery: { mode: "webhook", url: `${EVENTS_ORIGIN}${callbackPath}`, secret },
      },
    });

    const response = yield* HttpClient.execute(
      HttpClientRequest.post(`${url}/mcp`).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${accessToken}`),
        HttpClientRequest.setHeader("content-type", "application/json"),
        HttpClientRequest.bodyText(body),
      ),
    );

    const text = yield* response.text;

    assert.equal(response.status, 200, text);
    const parsed = yield* Schema.decodeEffect(Schema.fromJsonString(SubscribeRpcEnvelope))(text);

    return parsed.result;
  });

const notesPageNote = (clientId: string) => ({
  clientId,
  kind: "page" as const,
  target: { pageKey: `pk_${clientId}`, projectKey: "notes" },
  page: { fileKind: "NOTE" as const, page: 0 },
});

const authorizeGrant = (url: string, jar: BrowserJar, clientId: string, redirectUri: string) =>
  Effect.gen(function* () {
    const pkce = makePkce();
    const authUrl = new URL(`${url}/authorize`);

    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${url}/mcp`);

    const cb = yield* approveConsentInBrowser(url, jar, authUrl);

    const tokRes = yield* postTokenForm(
      url,
      new URLSearchParams({
        grant_type: "authorization_code",
        code: cb.searchParams.get("code") ?? "",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: pkce.verifier,
        resource: `${url}/mcp`,
      }),
    );

    assert.equal(tokRes.status, 200);

    return yield* decodeAnswer(tokRes, TokenPayload);
  });

describe("OAuth grants and MCP webhook events on workerd", () => {
  it("keeps an OAuth grant's event subscription across token rotation and stops deliveries on revoke, reuse, or operator revoke", () =>
    runManual(
      Effect.gen(function* () {
        const receiver = yield* startWebhookReceiver();
        const dir = yield* stateDirectory;

        const url = yield* runningStack(dir, {
          config: "test/fixtures/events.stack.ts",
          env: {
            MANUAL_EVENT_ORIGINS: EVENTS_ORIGIN,
            TEST_RECEIVER_URL: receiver.url,
          },
        });

        const invite = yield* issueInvite(url, "Events Owner");
        const jar = yield* openBrowserJar;
        const authenticator = createSoftwareAuthenticator();

        const created = yield* createWorkspaceInBrowser(
          url,
          jar,
          authenticator,
          invite.code,
          "Events Space",
        );

        const code = yield* pairingCode(url, created.spaceId);
        const paired = yield* Effect.flatMap(pair(url, code), (answer) => decoded(answer, Paired));
        const deviceToken = paired.token;

        // Grant 1: subscribe -> refresh token -> still owns same subscription & receives event -> /revoke stops it
        const client1 = yield* registerClientDirect(
          url,
          ["http://127.0.0.1:44101/cb"],
          "Events Client 1",
        );

        const grant1 = yield* authorizeGrant(
          url,
          jar,
          client1.client_id,
          "http://127.0.0.1:44101/cb",
        );

        const secret1 = webhookSecret(11);
        const sub1 = yield* subscribeWebhook(url, grant1.access_token, "/grant1", secret1);
        const challenge1 = yield* receiver.takeNext();

        assert.equal(challenge1.path, "/grant1");

        // Rotate access + refresh token for grant 1
        const rotated1Res = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: grant1.refresh_token ?? "",
            client_id: client1.client_id,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(rotated1Res.status, 200);
        const rotated1 = yield* decodeAnswer(rotated1Res, TokenPayload);

        assert.notEqual(rotated1.access_token, grant1.access_token);

        // Renewing with the rotated access token proves the principal is the stable grant ID
        const renewed1 = yield* subscribeWebhook(url, rotated1.access_token, "/grant1", secret1);

        assert.equal(
          renewed1.id,
          sub1.id,
          "subscription principal must be the grant, not the token",
        );

        // Upload note -> grant 1 still receives the signed webhook after token rotation
        yield* sendNote(url, deviceToken, {
          meta: notesPageNote("oauth-evt-1"),
          image: pngOfSize(64),
        });

        const delivered1 = yield* receiver.takeNext();

        assert.equal(delivered1.path, "/grant1");
        const verified1 = new Webhook(secret1).verify(delivered1.body, delivered1.headers);
        const event1 = yield* Schema.decodeUnknownEffect(DeliveredEventPayload)(verified1);

        assert.equal(event1.name, "annotation.created");

        // Revoke grant 1 via POST /revoke -> future notes must NOT be delivered
        const revoke1 = yield* HttpClient.execute(
          HttpClientRequest.post(`${url}/revoke`).pipe(
            HttpClientRequest.bodyUrlParams(
              new URLSearchParams({
                token: rotated1.access_token,
                client_id: client1.client_id,
              }),
            ),
          ),
        );

        assert.equal(revoke1.status, 200);
        assert.equal((yield* pingMcp(url, rotated1.access_token)).status, 401);

        yield* sendNote(url, deviceToken, {
          meta: notesPageNote("oauth-evt-2"),
          image: pngOfSize(64),
        });
        yield* receiver.expectQuiet("1500 millis");

        // Grant 2: subscribe -> refresh token -> replay old refresh token (reuse detection) -> purged
        const client2 = yield* registerClientDirect(
          url,
          ["http://127.0.0.1:44102/cb"],
          "Events Client 2",
        );

        const grant2 = yield* authorizeGrant(
          url,
          jar,
          client2.client_id,
          "http://127.0.0.1:44102/cb",
        );

        const secret2 = webhookSecret(22);

        yield* subscribeWebhook(url, grant2.access_token, "/grant2", secret2);
        assert.equal((yield* receiver.takeNext()).path, "/grant2");

        const rotated2Res = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: grant2.refresh_token ?? "",
            client_id: client2.client_id,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(rotated2Res.status, 200);
        const rotated2 = yield* decodeAnswer(rotated2Res, TokenPayload);

        // Replay old refresh token -> triggers reuse detection and revokes grant + purges subscription
        const reuse2Res = yield* postTokenForm(
          url,
          new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: grant2.refresh_token ?? "",
            client_id: client2.client_id,
            resource: `${url}/mcp`,
          }),
        );

        assert.equal(reuse2Res.status, 400);
        assert.equal((yield* pingMcp(url, rotated2.access_token)).status, 401);

        yield* sendNote(url, deviceToken, {
          meta: notesPageNote("oauth-evt-3"),
          image: pngOfSize(64),
        });
        yield* receiver.expectQuiet("1500 millis");

        // Grant 3: subscribe -> revoked by operator DELETE /credentials/:grantId -> purged
        const client3 = yield* registerClientDirect(
          url,
          ["http://127.0.0.1:44103/cb"],
          "Events Client 3",
        );

        const grant3 = yield* authorizeGrant(
          url,
          jar,
          client3.client_id,
          "http://127.0.0.1:44103/cb",
        );

        const secret3 = webhookSecret(33);

        yield* subscribeWebhook(url, grant3.access_token, "/grant3", secret3);
        assert.equal((yield* receiver.takeNext()).path, "/grant3");

        const credsRes = yield* operator(url, "GET", `/spaces/${created.spaceId}/credentials`);
        const { credentials } = yield* decoded(credsRes, CredentialsEnvelope);

        const grant3Cred = Option.getOrThrow(
          Arr.findFirst(
            credentials,
            (cred) => cred.kind === "oauth" && cred.name === "Events Client 3",
          ),
        );

        const opRevoke = yield* operator(
          url,
          "DELETE",
          `/spaces/${created.spaceId}/credentials/${grant3Cred.id}`,
        );

        assert.equal(opRevoke.status, 204);
        assert.equal((yield* pingMcp(url, grant3.access_token)).status, 401);

        yield* sendNote(url, deviceToken, {
          meta: notesPageNote("oauth-evt-4"),
          image: pngOfSize(64),
        });
        yield* receiver.expectQuiet("1500 millis");
      }),
    ));
});

describe("Creating a workspace on failing storage", () => {
  it("leaves nothing behind, and the same invitation finishes the job after a restart", () =>
    runManual(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const config = "test/fixtures/events.stack.ts";
        const receiver = { TEST_RECEIVER_URL: "http://127.0.0.1:9" };
        const authenticator = createSoftwareAuthenticator();

        // The passkey's row can not be written: where a crash would leave a workspace without one.
        const code = yield* Effect.scoped(
          Effect.gen(function* () {
            const url = yield* runningStack(dir, {
              config,
              env: { ...receiver, TEST_STORAGE_FAULT: "INSERT INTO passkeys" },
            });

            const invite = yield* issueInvite(url, "Interrupted");
            const jar = yield* openBrowserJar;
            const page = yield* jar.send(`${url}/create`);
            const csrf = extractInput(page.text, "csrf");

            const started = yield* Effect.flatMap(
              postJson(jar, url, "/auth/passkey/register/options", csrf, { invite: invite.code }),
              (answer) => decodeAnswer(answer, RegisterOptionsPayload),
            );

            const credential = yield* authenticator.create(started.options, { origin: url });

            const failed = yield* postForm(
              jar,
              url,
              "/create/complete",
              new URLSearchParams({
                csrf,
                invite: invite.code,
                challengeId: started.challengeId,
                credential,
              }),
            );

            assert.equal(failed.status, 500);

            return invite.code;
          }),
        );

        const url = yield* runningStack(dir, { config, env: receiver });
        const jar = yield* openBrowserJar;
        const created = yield* createWorkspaceInBrowser(url, jar, authenticator, code);
        const home = yield* jar.send(`${url}/`);

        assert.equal(home.status, 200);
        assert.equal(extractWorkspaceId(home.text), created.spaceId);
      }),
    ));
});
