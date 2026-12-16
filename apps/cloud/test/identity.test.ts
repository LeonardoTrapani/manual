import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  Config,
  Context,
  type Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  pipe,
  Predicate,
  Queue,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import {
  Cookies,
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
  type HttpMethod,
} from "effect/http";
import { ChildProcess } from "effect/process";
import * as Rec from "effect/Record";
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

interface SdkProviderBox {
  clientInfo: Option.Option<OAuthClientInformationMixed>;
  tokens: Option.Option<OAuthTokens>;
  verifier: string;
  authUrl: Option.Option<URL>;
}

const makeSdkProvider = (redirectUri: string, expectedState: string) => {
  const box: SdkProviderBox = {
    clientInfo: Option.none(),
    tokens: Option.none(),
    verifier: "",
    authUrl: Option.none(),
  };

  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return redirectUri;
    },
    get clientMetadata(): OAuthClientMetadata {
      return {
        client_name: "Official SDK MCP Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      };
    },
    state: () => expectedState,
    clientInformation: () => Option.getOrUndefined(box.clientInfo),
    saveClientInformation: (info) => {
      box.clientInfo = Option.some(info);
    },
    tokens: () => Option.getOrUndefined(box.tokens),
    saveTokens: (tokens) => {
      box.tokens = Option.some(tokens);
    },
    redirectToAuthorization: (authUrl) => {
      box.authUrl = Option.some(authUrl);
    },
    saveCodeVerifier: (v) => {
      box.verifier = v;
    },
    codeVerifier: () => box.verifier,
  };

  return { provider, box };
};

/**
 * Full OAuth 2.1 + Passkey + Recovery + Invite suite on real workerd through the existing
 * Alchemy stack fixtures.
 */

const OPERATOR_SCRIPT = `${import.meta.dirname}/../scripts/operator.ts`;

const InviteCreated = Schema.Struct({
  invite: Schema.Struct({ id: Schema.String, code: Schema.String, expiresAt: Schema.String }),
});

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

const RegisterOptionsPayload = Schema.Struct({
  challengeId: Schema.String,
  options: Schema.Struct({
    challenge: Schema.String,
    rp: Schema.Struct({ id: Schema.optionalKey(Schema.String) }),
    user: Schema.Struct({ id: Schema.String }),
  }),
});

const RecoverOptionsPayload = Schema.Struct({
  challengeId: Schema.String,
  existingPasskeys: Schema.Finite,
  activeGrants: Schema.Finite,
  options: Schema.Struct({
    challenge: Schema.String,
    rp: Schema.Struct({ id: Schema.optionalKey(Schema.String) }),
    user: Schema.Struct({ id: Schema.String }),
  }),
});

const LoginOptionsPayload = Schema.Struct({
  challengeId: Schema.String,
  options: Schema.Struct({
    challenge: Schema.String,
    rpId: Schema.optionalKey(Schema.String),
  }),
});

interface HttpAnswer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

const decodeAnswer = <S extends Schema.Top & Schema.Decoder<unknown>>(
  answer: HttpAnswer,
  schema: S,
) => Schema.decodeEffect(Schema.fromJsonString(schema))(answer.text);

/** Executes one HTTP request with redirect: "manual" so 302 redirects and Set-Cookie headers stay visible. */
const manualHttp = (
  url: string,
  options: {
    readonly method?: HttpMethod.HttpMethod;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    let req = HttpClientRequest.make(options.method ?? "GET")(url);

    if (options.headers !== undefined) req = HttpClientRequest.setHeaders(req, options.headers);

    if (options.body !== undefined) req = HttpClientRequest.bodyText(req, options.body);

    const res = yield* client.execute(req);
    const text = yield* res.text;
    const headers = new Headers();

    for (const [k, v] of Rec.toEntries(res.headers)) {
      if (Predicate.isString(v)) headers.set(k, v);
    }

    // Preserve multiple Set-Cookie values from Effect's Cookies object.
    const rawCookies = Cookies.toSetCookieHeaders(res.cookies);

    headers.delete("set-cookie");
    Arr.forEach(rawCookies, (line) => {
      headers.append("set-cookie", line);
    });

    return { status: res.status, headers, text } satisfies HttpAnswer;
  });

/** Tiny Effect-backed cookie jar mimicking a real browser on loopback. */
const makeBrowserJar = Effect.gen(function* () {
  const store = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

  const capture = (headers: Headers) =>
    Ref.update(store, (current) => {
      const next = new Map(current);

      for (const line of headers.getSetCookie()) {
        const [pair = ""] = Str.split(";")(line);
        const idx = Str.indexOf("=")(pair);

        if (Option.isNone(idx) || idx.value <= 0) continue;

        const name = Str.trim(Str.takeLeft(pair, idx.value));
        const value = Str.trim(Str.slice(idx.value + 1)(pair));

        if (value === "" || /Max-Age=0/iu.test(line)) next.delete(name);
        else next.set(name, value);
      }

      return next;
    });

  const send = (
    url: string,
    options: {
      readonly method?: HttpMethod.HttpMethod;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string;
    } = {},
  ) =>
    Effect.gen(function* () {
      const cookies = yield* Ref.get(store);

      const cookieHeader = Arr.join(
        Arr.map([...cookies.entries()], ([k, v]) => `${k}=${v}`),
        "; ",
      );

      const baseHeaders = options.headers ?? {};

      const headers: Readonly<Record<string, string>> =
        cookieHeader === "" ? baseHeaders : { ...baseHeaders, Cookie: cookieHeader };

      const answer = yield* manualHttp(url, { ...options, headers });

      yield* capture(answer.headers);

      return answer;
    });

  return { send };
});

type BrowserJar = Effect.Success<typeof makeBrowserJar>;

const extractInput = (html: string, name: string): string => {
  const re = new RegExp(
    `name="${name}"[^>]*value="([^"]*)"|value="([^"]*)"[^>]*name="${name}"`,
    "u",
  );

  const m = re.exec(html);
  const raw = m?.[1] ?? m?.[2] ?? "";

  return pipe(raw, Str.replaceAll("&amp;", "&"), Str.replaceAll("&quot;", '"'));
};

const extractRecoveryKey = (html: string): string => {
  const m = /data-recovery-key="([^"]+)"/u.exec(html);

  return m?.[1] ?? "";
};

const extractWorkspaceId = (html: string): string => {
  const m = /id="workspace-id"[^>]*>([^<]+)</u.exec(html);

  return Str.trim(m?.[1] ?? "");
};

const issueInvite = (url: string, label = "Alpha") =>
  operator(url, "POST", "/invites", { label }).pipe(
    Effect.flatMap((answer) => decoded(answer, InviteCreated)),
    Effect.map(({ invite }) => invite),
  );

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

const postForm = (jar: BrowserJar, baseUrl: string, path: string, params: URLSearchParams) =>
  jar.send(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: baseUrl },
    body: params.toString(),
  });

const postJson = (
  jar: BrowserJar,
  baseUrl: string,
  path: string,
  csrf: string,
  payload: Schema.Json,
) =>
  Effect.flatMap(jsonText(payload), (body) =>
    jar.send(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
        Origin: baseUrl,
      },
      body,
    }),
  );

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

/** Creates a workspace through the real `/create` HTML page + passkey endpoints. */
const createWorkspaceInBrowser = (
  baseUrl: string,
  jar: BrowserJar,
  authenticator: SoftwareAuthenticator,
  inviteCode: string,
  label = "My Studio",
  returnTo: Option.Option<string> = Option.none(),
) =>
  Effect.gen(function* () {
    const createPath = Option.match(returnTo, {
      onNone: () => "/create",
      onSome: (target) => `/create?returnTo=${encodeURIComponent(target)}`,
    });

    const page = yield* jar.send(`${baseUrl}${createPath}`);

    assert.equal(page.status, 200);
    const csrf = extractInput(page.text, "csrf");

    assert.ok(csrf.length >= 32, "CSRF token rendered on /create");

    const optRes = yield* postJson(jar, baseUrl, "/auth/passkey/register/options", csrf, {
      invite: inviteCode,
      label,
    });

    assert.equal(optRes.status, 200);
    const optJson = yield* decodeAnswer(optRes, RegisterOptionsPayload);
    const credentialJson = yield* authenticator.create(optJson.options, { origin: baseUrl });

    const completeForm = new URLSearchParams({
      csrf,
      invite: inviteCode,
      label,
      challengeId: optJson.challengeId,
      credential: credentialJson,
      returnTo: Option.getOrElse(returnTo, () => "/"),
    });

    const completeRes = yield* postForm(jar, baseUrl, "/create/complete", completeForm);

    assert.equal(completeRes.status, 200);
    const recoveryKey = extractRecoveryKey(completeRes.text);
    const spaceId = extractWorkspaceId(completeRes.text);

    assert.ok(Str.startsWith("mnl_rec_")(recoveryKey), "recovery key shown once on completion");
    assert.match(spaceId, /^[0-9A-HJKMNP-TV-Z]{6}$/u);

    return { spaceId, recoveryKey, recoveryHtml: completeRes.text, csrf, completeRes };
  });

/** Signs into an existing workspace through `/signin` + discoverable passkey. */
const signInInBrowser = (
  baseUrl: string,
  jar: BrowserJar,
  authenticator: SoftwareAuthenticator,
  returnTo: Option.Option<string> = Option.none(),
) =>
  Effect.gen(function* () {
    const signInPath = Option.match(returnTo, {
      onNone: () => "/signin",
      onSome: (target) => `/signin?returnTo=${encodeURIComponent(target)}`,
    });

    const page = yield* jar.send(`${baseUrl}${signInPath}`);

    assert.equal(page.status, 200);
    const csrf = extractInput(page.text, "csrf");
    const optRes = yield* postJson(jar, baseUrl, "/auth/passkey/login/options", csrf, {});

    assert.equal(optRes.status, 200);
    const optJson = yield* decodeAnswer(optRes, LoginOptionsPayload);
    const credentialJson = yield* authenticator.get(optJson.options, { origin: baseUrl });

    const form = new URLSearchParams({
      csrf,
      challengeId: optJson.challengeId,
      credential: credentialJson,
      returnTo: Option.getOrElse(returnTo, () => "/"),
    });

    return yield* postForm(jar, baseUrl, "/signin/complete", form);
  });

/** Approves the consent screen at `authorizeUrl` with a signed-in `BrowserJar`. */
const approveConsentInBrowser = (baseUrl: string, jar: BrowserJar, authorizeUrl: URL) =>
  Effect.gen(function* () {
    const res = yield* jar.send(authorizeUrl.toString());

    assert.equal(res.status, 200);
    assert.match(res.text, /id="consent-title"/u);
    assert.match(res.text, /id="consent-client-name"/u);
    assert.match(res.text, /id="consent-redirect-host"/u);

    const form = new URLSearchParams({
      csrf: extractInput(res.text, "csrf"),
      response_type: "code",
      client_id: extractInput(res.text, "client_id"),
      redirect_uri: extractInput(res.text, "redirect_uri"),
      code_challenge: extractInput(res.text, "code_challenge"),
      code_challenge_method: "S256",
      scope: extractInput(res.text, "scope"),
      resource: extractInput(res.text, "resource"),
      decision: "approve",
    });

    const state = extractInput(res.text, "state");

    if (state !== "") form.set("state", state);

    const approved = yield* postForm(jar, baseUrl, "/authorize", form);

    assert.equal(approved.status, 302);
    const location = approved.headers.get("location");

    assert.ok(location !== null);

    return new URL(location);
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
        const jar = yield* makeBrowserJar;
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
        const { box, provider } = makeSdkProvider(redirectUri, expectedState);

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
        assert.equal(created.completeRes.headers.get("referrer-policy"), "no-referrer");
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

  it("supports discoverable passkey sign-in, recovery key rotation without silent revocation, and rate limiting", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const invite = yield* issueInvite(url, "Recovery Owner");
        const jar = yield* makeBrowserJar;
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

        const freshJar = yield* makeBrowserJar;
        const signedIn = yield* signInInBrowser(url, freshJar, auth1);

        assert.equal(signedIn.status, 302);
        assert.equal(signedIn.headers.get("location"), "/");

        const homeAfterSignIn = yield* freshJar.send(`${url}/`);

        assert.equal(homeAfterSignIn.status, 200);
        assert.equal(extractWorkspaceId(homeAfterSignIn.text), created.spaceId);

        // Recovery flow on a second authenticator (auth2)
        const recJar = yield* makeBrowserJar;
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
        const jarOld = yield* makeBrowserJar;
        const jarNew = yield* makeBrowserJar;
        const signInOld = yield* signInInBrowser(url, jarOld, auth1);
        const signInNew = yield* signInInBrowser(url, jarNew, auth2);

        assert.equal(signInOld.status, 302);
        assert.equal(signInNew.status, 302);

        // Existing OAuth grant STILL works on /mcp (nothing silently revoked)
        const mcpCheck = yield* pingMcp(url, tokens.access_token);

        assert.equal(mcpCheck.status, 200);

        // Rate limiting: 4 more failed attempts (5 total with reuseOldKey) lock recovery (429)
        const attempts = yield* Effect.forEach(
          Arr.range(1, 4),
          (idx) =>
            postJson(recJar, url, "/auth/recover/options", recCsrf, {
              recoveryKey: `mnl_rec_bad_${idx}.${created.spaceId}`,
            }),
          { concurrency: 1 },
        );

        assert.ok(Arr.every(attempts, (res) => res.status === 401 || res.status === 429));

        const locked = yield* postJson(recJar, url, "/auth/recover/options", recCsrf, {
          recoveryKey: rotatedKey,
        });

        assert.equal(locked.status, 429);
      }),
    ));

  it("enforces refresh rotation, reuse detection, replay protection, revocation, and negative OAuth/WebAuthn checks", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const invite = yield* issueInvite(url, "Security Suite");
        const jar = yield* makeBrowserJar;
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
        const badJar = yield* makeBrowserJar;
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
        const jarA = yield* makeBrowserJar;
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
        const jarB = yield* makeBrowserJar;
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
        const jar = yield* makeBrowserJar;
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
