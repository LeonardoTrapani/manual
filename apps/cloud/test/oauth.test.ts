import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Option, Order, Record as Rec, Schema } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";
import { randomBase64Url, sha256Base64Url } from "manual/src/core/ids.ts";
import { jsonText } from "manual/src/core/json.ts";

import {
  approveConsentInBrowser,
  createWorkspaceWithMockGoogle,
  extractGrantIds,
  openBrowserJar,
  revokeGrantInBrowser,
  sdkProvider,
  signInWithMockGoogle,
} from "./fixtures/browser.ts";
import {
  call,
  decoded,
  deviceGet,
  mcpClient,
  operator,
  pair,
  Paired,
  pairingCode,
} from "./fixtures/clients.ts";
import { fireAuthCleanup } from "./fixtures/agents.ts";
import { run, runningStack, stateDirectory, withAuthD1 } from "./fixtures/stack.ts";

const SetupResult = Schema.Struct({
  workspace: Schema.Struct({
    name: Schema.String,
    projects: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String })),
  }),
});

const ProtectedResourceMetadata = Schema.Struct({
  resource: Schema.String,
  authorization_servers: Schema.Array(Schema.String),
});

const AuthServerMetadata = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.String,
  code_challenge_methods_supported: Schema.Array(Schema.String),
});

const RegisteredClient = Schema.Struct({
  client_id: Schema.String,
});

const CredentialsPayload = Schema.Struct({
  credentials: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      name: Schema.String,
    }),
  ),
});

const CreatedSpace = Schema.Struct({
  space: Schema.Struct({ id: Schema.String }),
});

const SpaceList = Schema.Struct({
  spaces: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const TokenCreated = Schema.Struct({
  token: Schema.String,
});

const dcrRegister = (
  url: string,
  name: string,
  redirectUri: string,
  extraHeaders: Readonly<Record<string, string>> = {},
) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      client_name: name,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "manual offline_access",
    });

    const req = Arr.reduce(
      Rec.toEntries(extraHeaders),
      HttpClientRequest.post(`${url}/api/auth/oauth2/register`).pipe(
        HttpClientRequest.bodyText(body, "application/json"),
      ),
      (acc, [key, value]) => HttpClientRequest.setHeader(acc, key, value),
    );

    const res = yield* HttpClient.execute(req);
    const text = yield* res.text;

    return { status: res.status, headers: res.headers, text };
  });

const mcpPing = (url: string, bearer: string) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "manual_setup", arguments: {} },
    });

    const res = yield* HttpClient.execute(
      HttpClientRequest.post(`${url}/mcp`).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${bearer}`),
        HttpClientRequest.bodyText(body, "application/json"),
      ),
    );

    const text = yield* res.text;

    return { status: res.status, headers: res.headers, text };
  });

describe("Better Auth Google sign-in + MCP OAuth 2.1 on workerd", () => {
  it("runs official MCP SDK discovery/DCR/PKCE/consent/tool call, enforces hardening & zero Google tokens, revokes refresh tokens, deletes spaces, and keeps mnl_agt_ + pairing working", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const url = yield* runningStack(dir);

        // 1. Verify Protected Resource Metadata and Authorization Server Metadata.
        const prmRes = yield* HttpClient.execute(
          HttpClientRequest.get(`${url}/.well-known/oauth-protected-resource/mcp`),
        );

        assert.equal(prmRes.status, 200);

        const prmText = yield* prmRes.text;

        const prm = yield* Schema.decodeEffect(Schema.fromJsonString(ProtectedResourceMetadata))(
          prmText,
        );

        assert.equal(prm.resource, `${url}/mcp`);
        assert.ok(prm.authorization_servers.length >= 1);

        const asUrl = `${url}/.well-known/oauth-authorization-server/api/auth`;
        const asRes = yield* HttpClient.execute(HttpClientRequest.get(asUrl));

        assert.equal(asRes.status, 200);

        const asText = yield* asRes.text;

        const asMeta = yield* Schema.decodeEffect(Schema.fromJsonString(AuthServerMetadata))(
          asText,
        );

        assert.equal(asMeta.issuer, `${url}/api/auth`);
        assert.ok(Arr.contains(asMeta.code_challenge_methods_supported, "S256"));

        // 2. Verify PKCE S256 enforcement on authorize (missing challenge & plain rejected).
        const pkceClientRes = yield* dcrRegister(url, "PKCE Probe", "http://127.0.0.1:45555/cb");

        assert.equal(pkceClientRes.status, 201, pkceClientRes.text);

        const { client_id: pkceClientId } = yield* Schema.decodeEffect(
          Schema.fromJsonString(RegisteredClient),
        )(pkceClientRes.text);

        const jar = yield* openBrowserJar;
        const firstSignIn = yield* signInWithMockGoogle(url, jar, "Alice");

        assert.equal(firstSignIn.callbackStatus, 302);

        // Google is asked for exactly `openid email profile`, online: no refresh token, no forced
        // consent, no previously granted scopes, and the callback under `/api/auth`.
        const google = firstSignIn.googleAuthorizeUrl.searchParams;

        assert.deepEqual(Arr.sort(Str.split(" ")(google.get("scope") ?? ""), Order.String), [
          "email",
          "openid",
          "profile",
        ]);
        assert.equal(google.get("access_type"), null);
        assert.equal(google.get("prompt"), null);
        assert.equal(google.get("include_granted_scopes"), null);
        assert.equal(google.get("redirect_uri"), `${url}/api/auth/callback/google`);

        // Only `/signin/google` starts Google sign-in: a direct call could add scopes.
        const directSocial = yield* jar.send(`${url}/api/auth/sign-in/social`, {
          method: "POST",
          mode: "cors",
          headers: { "Content-Type": "application/json", Origin: url },
          body: '{"provider":"google","scopes":["https://www.googleapis.com/auth/drive"]}',
        });

        assert.equal(directSocial.status, 404);

        // The homepage's "Sign in with Google" link starts the same Google request.
        const linkJar = yield* openBrowserJar;
        const linkStart = yield* linkJar.send(`${url}/signin/google`);
        const linkGoogle = new URL(Option.getOrThrow(linkStart.location));

        assert.equal(linkStart.status, 302);
        assert.equal(linkGoogle.hostname, "accounts.google.com");
        assert.equal(linkGoogle.searchParams.get("scope"), google.get("scope"));
        assert.equal(linkGoogle.searchParams.get("access_type"), null);
        assert.equal(linkGoogle.searchParams.get("prompt"), null);
        assert.equal(linkGoogle.searchParams.get("include_granted_scopes"), null);
        assert.equal(
          linkGoogle.searchParams.get("redirect_uri"),
          `${url}/api/auth/callback/google`,
        );

        const missingPkce = new URL(asMeta.authorization_endpoint);

        missingPkce.searchParams.set("response_type", "code");
        missingPkce.searchParams.set("client_id", pkceClientId);
        missingPkce.searchParams.set("redirect_uri", "http://127.0.0.1:45555/cb");
        missingPkce.searchParams.set("scope", "manual");
        missingPkce.searchParams.set("resource", `${url}/mcp`);

        const missingPkceRes = yield* jar.send(missingPkce.toString());

        assert.ok(
          missingPkceRes.status >= 400 ||
            Str.includes("error=")(Option.getOrElse(missingPkceRes.location, () => "")),
          `expected missing PKCE to be rejected, got ${missingPkceRes.status}`,
        );

        const plainPkce = new URL(missingPkce.toString());

        plainPkce.searchParams.set("code_challenge", sha256Base64Url(randomBase64Url(32)));
        plainPkce.searchParams.set("code_challenge_method", "plain");

        const plainPkceRes = yield* jar.send(plainPkce.toString());

        assert.ok(
          plainPkceRes.status >= 400 ||
            Str.includes("error=")(Option.getOrElse(plainPkceRes.location, () => "")),
          `expected plain PKCE to be rejected, got ${plainPkceRes.status}`,
        );

        // 3. Hardening: `/api/auth/token` must be disabled (404) and `set-auth-jwt` absent.
        const disabledTokenRes = yield* jar.send(`${url}/api/auth/token`, { mode: "cors" });

        assert.equal(disabledTokenRes.status, 404, "GET /api/auth/token must be disabled");

        const sessionRes = yield* jar.send(`${url}/api/auth/get-session`, { mode: "cors" });

        assert.equal(sessionRes.status, 200);
        assert.equal(
          sessionRes.headers["set-auth-jwt"],
          undefined,
          "set-auth-jwt header must never be emitted",
        );

        // 4. Privacy: D1 `account` row stores NO Google access/refresh/ID tokens after sign-up AND
        //    after returning sign-in.
        const assertNoGoogleTokensStored = Effect.gen(function* () {
          const rows = yield* withAuthD1(dir, (db) =>
            db
              .prepare(
                `SELECT providerId, accessToken, refreshToken, idToken, accessTokenExpiresAt, refreshTokenExpiresAt, scope
                   FROM account
                  WHERE providerId = 'google'`,
              )
              .all(),
          );

          assert.equal(rows.length, 1);
          assert.equal(rows[0]?.accessToken, null, "Google accessToken must not be stored");
          assert.equal(rows[0]?.refreshToken, null, "Google refreshToken must not be stored");
          assert.equal(rows[0]?.idToken, null, "Google idToken must not be stored");
          assert.equal(rows[0]?.accessTokenExpiresAt, null);
          assert.equal(rows[0]?.refreshTokenExpiresAt, null);
          assert.equal(rows[0]?.scope, null, "Google's granted scope string must not be stored");
        });

        yield* assertNoGoogleTokensStored;

        // Nor the browser's address or user agent: the profile is all Manual keeps.
        const sessionDetails = yield* withAuthD1(dir, (db) =>
          db.prepare("SELECT ipAddress, userAgent FROM session").all(),
        );

        assert.ok(sessionDetails.length > 0);
        assert.ok(
          Arr.every(sessionDetails, (row) => row.ipAddress === "" && row.userAgent === ""),
          "sessions must store no IP address or user agent",
        );

        // Sign in a second time as returning user Alice and verify tokens remain null.
        const returningJar = yield* openBrowserJar;
        const returning = yield* signInWithMockGoogle(url, returningJar, "Alice");

        assert.equal(returning.callbackStatus, 302);

        yield* assertNoGoogleTokensStored;

        // 5. Full official `@modelcontextprotocol/sdk` flow:
        //    401 discovery -> DCR -> PKCE S256 -> consent -> token -> MCP tool call.
        const state = randomBase64Url(16);

        const { box, provider } = sdkProvider(
          "http://127.0.0.1:43219/callback",
          state,
          "SDK Agent Alpha",
        );

        const transport = () =>
          new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { authProvider: provider });

        const initial = transport();

        yield* Effect.promise(() =>
          assert.rejects(
            new Client({ name: "SDK Agent Alpha", version: "1.0.0" }).connect(initial),
          ),
        );

        const authUrl = Option.getOrThrow(box.authUrl);

        assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");

        // Load `/` first to verify workspace provisioning, then approve `/consent`.
        const homeBefore = yield* jar.send(`${url}/`);

        assert.equal(homeBefore.status, 200);

        const callback = yield* approveConsentInBrowser(url, jar, authUrl, "SDK Agent Alpha");

        assert.equal(callback.searchParams.get("state"), state);
        yield* Effect.promise(() => initial.finishAuth(callback.searchParams.get("code") ?? ""));

        const tokens = Option.getOrThrow(box.tokens);
        const clientId = Option.getOrThrow(box.client).client_id;

        assert.ok(tokens.access_token.length > 0);
        assert.ok((tokens.refresh_token ?? "").length > 0);

        const client = yield* Effect.acquireRelease(
          Effect.promise(() => {
            const c = new Client({ name: "SDK Agent Alpha", version: "1.0.0" });

            return c.connect(transport()).then(() => c);
          }),
          (open) => Effect.promise(() => open.close()),
        );

        const setup = yield* call(client, "manual_setup", {}, SetupResult);

        assert.equal(setup.data.workspace.name, "Alice");

        const homeAfter = yield* jar.send(`${url}/`);

        assert.equal(homeAfter.status, 200);
        assert.ok(Str.includes("SDK Agent Alpha")(homeAfter.body));

        const spaceId = yield* withAuthD1(dir, (db) => {
          const row = db.prepare("SELECT space_id FROM user_spaces LIMIT 1").get();

          return String(row?.space_id ?? "");
        });

        assert.ok(spaceId.length > 0);

        const grantIds = extractGrantIds(homeAfter.body);

        assert.equal(grantIds.length, 1);

        // Verify shadow grant exists in Space DO credentials.
        const credsBeforeRes = yield* operator(url, "GET", `/spaces/${spaceId}/credentials`);
        const credsBefore = yield* decoded(credsBeforeRes, CredentialsPayload);

        assert.ok(
          Arr.some(credsBefore.credentials, (c) => c.id === grantIds[0] && c.kind === "oauth"),
          "expected Space DO shadow grant for OAuth consent",
        );

        // 6. Coexistence: static `mnl_agt_` token and tablet pairing both work on the same space.
        const staticRes = yield* operator(url, "POST", `/spaces/${spaceId}/agent-tokens`, {
          name: "Static CLI",
        });

        assert.equal(staticRes.status, 201);

        const { token: staticAgentToken } = yield* decoded(staticRes, TokenCreated);

        assert.ok(Str.startsWith("mnl_agt_")(staticAgentToken));

        const staticClient = yield* mcpClient(url, staticAgentToken);
        const staticSetup = yield* call(staticClient, "manual_setup", {}, SetupResult);

        assert.equal(staticSetup.data.workspace.name, "Alice");

        const pCode = yield* pairingCode(url, spaceId);
        const pAns = yield* pair(url, pCode);

        assert.equal(pAns.status, 201);

        const paired = yield* decoded(pAns, Paired);
        const deviceRes = yield* deviceGet(url, paired.token, "/projects");

        assert.equal(deviceRes.status, 200);

        // 6b. A second Google user gets a workspace of their own, and nothing of Alice's.
        const bobJar = yield* openBrowserJar;
        const bob = yield* createWorkspaceWithMockGoogle(url, bobJar, "Bob");

        assert.notEqual(bob.spaceId, spaceId);
        assert.ok(!Str.includes("SDK Agent Alpha")(bob.workspaceHtml));

        const bobState = randomBase64Url(16);

        const { box: bobBox, provider: bobProvider } = sdkProvider(
          "http://127.0.0.1:43220/callback",
          bobState,
          "SDK Agent Bravo",
        );

        const bobTransport = () =>
          new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { authProvider: bobProvider });

        const bobInitial = bobTransport();

        yield* Effect.promise(() =>
          assert.rejects(
            new Client({ name: "SDK Agent Bravo", version: "1.0.0" }).connect(bobInitial),
          ),
        );

        const bobCallback = yield* approveConsentInBrowser(
          url,
          bobJar,
          Option.getOrThrow(bobBox.authUrl),
          "SDK Agent Bravo",
        );

        yield* Effect.promise(() =>
          bobInitial.finishAuth(bobCallback.searchParams.get("code") ?? ""),
        );

        const bobClient = yield* Effect.acquireRelease(
          Effect.promise(() => {
            const c = new Client({ name: "SDK Agent Bravo", version: "1.0.0" });

            return c.connect(bobTransport()).then(() => c);
          }),
          (open) => Effect.promise(() => open.close()),
        );

        const bobSetup = yield* call(bobClient, "manual_setup", {}, SetupResult);

        assert.equal(bobSetup.data.workspace.name, "Bob");

        // Bob can not revoke Alice's agent: the grant id names a consent of another user.
        yield* revokeGrantInBrowser(url, bobJar, grantIds[0]);

        const aliceStillIn = yield* call(client, "manual_setup", {}, SetupResult);

        assert.equal(aliceStillIn.data.workspace.name, "Alice");

        const bobCredsRes = yield* operator(url, "GET", `/spaces/${bob.spaceId}/credentials`);
        const bobCreds = yield* decoded(bobCredsRes, CredentialsPayload);

        assert.ok(!Arr.some(bobCreds.credentials, (c) => c.id === grantIds[0]));

        // 7. Revocation from workspace page MUST immediately block unexpired JWT on `/mcp`,
        //    kill `grant_type=refresh_token`, AND revoke the Space DO shadow grant.
        const revokedId = yield* revokeGrantInBrowser(url, jar, grantIds[0]);

        assert.equal(revokedId, grantIds[0]);

        const blockedMcp = yield* mcpPing(url, tokens.access_token);

        assert.equal(blockedMcp.status, 401, "unexpired JWT must fail immediately after revoke");

        const refreshAfterRevoke = yield* HttpClient.execute(
          HttpClientRequest.post(asMeta.token_endpoint).pipe(
            HttpClientRequest.bodyUrlParams(
              new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: tokens.refresh_token ?? "",
                client_id: clientId,
                resource: `${url}/mcp`,
              }),
            ),
          ),
        );

        assert.ok(
          refreshAfterRevoke.status >= 400,
          `expected revoked refresh_token to fail, got ${refreshAfterRevoke.status}`,
        );

        const credsAfterRes = yield* operator(url, "GET", `/spaces/${spaceId}/credentials`);
        const credsAfter = yield* decoded(credsAfterRes, CredentialsPayload);

        assert.ok(
          !Arr.some(credsAfter.credentials, (c) => c.id === revokedId),
          "revoked OAuth shadow grant must disappear from Space DO credentials",
        );

        // 8. Operator workspace deletion wipes Space DO, Registry, user_spaces, and Better Auth D1.
        const badDelete = yield* operator(url, "DELETE", `/spaces/${spaceId}`, {
          confirm: bob.spaceId,
        });

        assert.equal(badDelete.status, 422);

        const goodDelete = yield* operator(url, "DELETE", `/spaces/${spaceId}`, {
          confirm: spaceId,
        });

        assert.equal(goodDelete.status, 204);

        // Static token and device token for the deleted space no longer work, and the answer is
        // the one any unknown credential gets: nobody can tell the space existed.
        const deletedMcp = yield* mcpPing(url, staticAgentToken);

        assert.equal(deletedMcp.status, 401);

        const deletedDevice = yield* deviceGet(url, paired.token, "/projects");

        assert.equal(deletedDevice.status, 401);

        const listedRes = yield* operator(url, "GET", "/spaces");
        const listed = yield* decoded(listedRes, SpaceList);

        assert.deepEqual(
          Arr.map(listed.spaces, ({ id }) => id),
          [bob.spaceId],
        );

        // Verify Better Auth D1 tables for this user are completely emptied.
        const remainingCounts = yield* withAuthD1(dir, (db) => {
          const count = (table: string) =>
            Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0);

          return {
            user_spaces: count("user_spaces"),
            user: count("user"),
            session: count("session"),
            account: count("account"),
            oauthConsent: count("oauthConsent"),
            oauthRefreshToken: count("oauthRefreshToken"),
            oauthAccessToken: count("oauthAccessToken"),
          };
        });

        // Only Bob is left.
        assert.deepEqual(remainingCounts, {
          user_spaces: 1,
          user: 1,
          session: 1,
          account: 1,
          oauthConsent: 1,
          oauthRefreshToken: 1,
          oauthAccessToken: 0,
        });

        const aliceSession = yield* jar.send(`${url}/api/auth/get-session`, { mode: "cors" });

        assert.equal(Str.trim(aliceSession.body), "null");

        const bobAfter = yield* call(bobClient, "manual_setup", {}, SetupResult);

        assert.equal(bobAfter.data.workspace.name, "Bob");
      }),
    ));

  it("enforces the sign-up cap atomically, excludes operator-created fixture spaces, allows existing users, and frees slots on delete", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const url = yield* runningStack(dir, { env: { MANUAL_MAX_SIGNUPS: "3" } });

        // Create 2 synthetic operator spaces first — they MUST NOT count toward the cap.
        for (const label of ["Fixture One", "Fixture Two"]) {
          const res = yield* operator(url, "POST", "/spaces", {
            label,
            projects: [{ key: "notes", label: "Notes" }],
          });

          assert.equal(res.status, 201);
          yield* decoded(res, CreatedSpace);
        }

        // 3 Google sign-ups fill the cap cleanly.
        const createdSpaces: Array<string> = [];

        for (const userKey of ["CapUser1", "CapUser2", "CapUser3"]) {
          const jar = yield* openBrowserJar;
          const created = yield* createWorkspaceWithMockGoogle(url, jar, userKey);

          createdSpaces.push(created.spaceId);
        }

        assert.equal(new Set(createdSpaces).size, 3);

        // 4th Google user is rejected and redirected to `/full`.
        const fourthJar = yield* openBrowserJar;
        const fourth = yield* signInWithMockGoogle(url, fourthJar, "CapUser4");

        assert.equal(fourth.callbackStatus, 302);
        assert.equal(
          Option.getOrElse(fourth.callbackLocation, () => ""),
          "/full",
        );

        const fullPage = yield* fourthJar.send(`${url}/full`);

        assert.equal(fullPage.status, 403);
        assert.ok(Str.includes("Manual is full for now")(fullPage.body));

        const fourthSession = yield* fourthJar.send(`${url}/api/auth/get-session`, {
          mode: "cors",
        });

        assert.equal(Str.trim(fourthSession.body), "null");

        // The refused sign-up left nothing behind: no user, account or session row.
        const afterRefusal = yield* withAuthD1(dir, (db) => ({
          users: Number(db.prepare("SELECT COUNT(*) AS n FROM user").get()?.n ?? -1),
          spaces: Number(db.prepare("SELECT COUNT(*) AS n FROM user_spaces").get()?.n ?? -1),
          refused: Number(
            db.prepare("SELECT COUNT(*) AS n FROM user WHERE email LIKE 'capuser4%'").get()?.n ??
              -1,
          ),
        }));

        assert.deepEqual(afterRefusal, { users: 3, spaces: 3, refused: 0 });

        // Existing user (CapUser1) can still sign in cleanly while the cap is full!
        const returningJar = yield* openBrowserJar;
        const returning = yield* createWorkspaceWithMockGoogle(url, returningJar, "CapUser1");

        assert.equal(returning.spaceId, createdSpaces[0]);

        // Deleting CapUser3 frees a slot so CapUser4 can now sign up!
        const thirdSpace = createdSpaces[2] ?? "";

        const del = yield* operator(url, "DELETE", `/spaces/${thirdSpace}`, {
          confirm: thirdSpace,
        });

        assert.equal(del.status, 204);

        const retryJar = yield* openBrowserJar;
        const fourthOk = yield* createWorkspaceWithMockGoogle(url, retryJar, "CapUser4");

        assert.ok(fourthOk.spaceId.length > 0);
      }),
    ));

  it("rate-limits DCR per client address, and the cleanup cron prunes stale unconsented clients while keeping consented clients", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;

        const url = yield* runningStack(dir, {
          env: {
            MANUAL_DCR_RATE_LIMIT: "3",
            MANUAL_DCR_CLEANUP_TTL_MS: "60000",
          },
        });

        // 1. Register client A and consent it with a signed-in user.
        const regA = yield* dcrRegister(url, "Consented Client", "http://127.0.0.1:46001/cb", {
          "cf-connecting-ip": "198.51.100.10",
        });

        assert.equal(regA.status, 201, regA.text);

        const decodedA = yield* Schema.decodeEffect(Schema.fromJsonString(RegisteredClient))(
          regA.text,
        );

        const clientA = decodedA.client_id;

        const jar = yield* openBrowserJar;

        yield* createWorkspaceWithMockGoogle(url, jar, "CleanupOwner");

        const verifier = randomBase64Url(48);
        const authUrl = new URL(`${url}/api/auth/oauth2/authorize`);

        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", clientA);
        authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:46001/cb");
        authUrl.searchParams.set("code_challenge", sha256Base64Url(verifier));
        authUrl.searchParams.set("code_challenge_method", "S256");
        authUrl.searchParams.set("scope", "manual offline_access");
        authUrl.searchParams.set("resource", `${url}/mcp`);
        authUrl.searchParams.set("state", "st1");

        yield* approveConsentInBrowser(url, jar, authUrl, "Consented Client");

        // 2. Register client B without consenting it.
        const regB = yield* dcrRegister(url, "Abandoned Client", "http://127.0.0.1:46002/cb", {
          "cf-connecting-ip": "198.51.100.10",
        });

        assert.equal(regB.status, 201, regB.text);

        const decodedB = yield* Schema.decodeEffect(Schema.fromJsonString(RegisteredClient))(
          regB.text,
        );

        const clientB = decodedB.client_id;

        // Backdate BOTH clients in D1 past the 60s TTL to prove cleanup deletes only unconsented ones.
        const staleIso = "2020-01-01T00:00:00.000Z";

        yield* withAuthD1(dir, (db) => {
          db.prepare("UPDATE oauthClient SET createdAt = ? WHERE clientId IN (?, ?)").run(
            staleIso,
            clientA,
            clientB,
          );
        });

        // 3. The cleanup Cron Trigger fires; then a 3rd DCR call succeeds (at rate limit 3 per minute).
        yield* fireAuthCleanup(url);

        const regC = yield* dcrRegister(url, "Fresh Client", "http://127.0.0.1:46003/cb", {
          "cf-connecting-ip": "198.51.100.10",
        });

        assert.equal(regC.status, 201, regC.text);

        const decodedC = yield* Schema.decodeEffect(Schema.fromJsonString(RegisteredClient))(
          regC.text,
        );

        const clientC = decodedC.client_id;

        const remainingClients = yield* withAuthD1(dir, (db) =>
          Arr.map(db.prepare("SELECT clientId FROM oauthClient").all(), (row) =>
            String(row.clientId ?? ""),
          ),
        );

        assert.ok(Arr.contains(remainingClients, clientA), "consented client A must be preserved");
        assert.ok(
          !Arr.contains(remainingClients, clientB),
          "stale unconsented client B must be deleted",
        );
        assert.ok(Arr.contains(remainingClients, clientC), "fresh client C must exist");

        // 4. 4th DCR call from the same address within the minute is refused with 429 + Retry-After.
        const regD = yield* dcrRegister(url, "Rate Limited Client", "http://127.0.0.1:46004/cb", {
          "cf-connecting-ip": "198.51.100.10",
        });

        assert.equal(regD.status, 429, regD.text);
        assert.equal(regD.headers["retry-after"], "60");

        // Another address is counted on its own.
        const regE = yield* dcrRegister(url, "Other Address", "http://127.0.0.1:46005/cb", {
          "cf-connecting-ip": "203.0.113.7",
        });

        assert.equal(regE.status, 201, regE.text);
      }),
    ));
});
