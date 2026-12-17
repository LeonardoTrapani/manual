// MCP OAuth clients for the hardening tests, without the MCP SDK: dynamic registration, PKCE S256
// authorization through the browser jar's consent, the token exchange, and a tool call.

import assert from "node:assert/strict";
import { Effect, Record as Rec, Schema } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest } from "effect/http";
import { randomBase64Url, sha256Base64Url } from "manual/src/core/ids.ts";
import { jsonText } from "manual/src/core/json.ts";

import { AUTH_CLEANUP_CRON } from "../../src/config.ts";
import { approveConsentInBrowser, type BrowserJar } from "./browser.ts";

const RegisteredClient = Schema.Struct({ client_id: Schema.String });

const IssuedTokens = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optional(Schema.String),
});

export interface AgentTokens {
  readonly clientId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
}

/** `POST /api/auth/oauth2/register` (RFC 7591) for a public PKCE client. */
export const dcrRegister = (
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

/** A code the authorization endpoint issued, with the PKCE verifier that redeems it. */
export interface PendingCode {
  readonly code: string;
  readonly verifier: string;
}

/** Authorizes `clientId` as the jar's signed-in user, approving consent if asked, up to the code. */
export const requestCode = (
  url: string,
  jar: BrowserJar,
  clientId: string,
  clientName: string,
  redirectUri: string,
) =>
  Effect.gen(function* () {
    const verifier = randomBase64Url(48);
    const authUrl = new URL(`${url}/api/auth/oauth2/authorize`);

    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", sha256Base64Url(verifier));
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("scope", "manual offline_access");
    authUrl.searchParams.set("resource", `${url}/mcp`);
    authUrl.searchParams.set("state", randomBase64Url(12));

    const callback = yield* approveConsentInBrowser(url, jar, authUrl, clientName);
    const code = callback.searchParams.get("code") ?? "";

    assert.ok(code.length > 0, `expected an authorization code in ${callback.toString()}`);

    return { code, verifier } satisfies PendingCode;
  });

/** Redeems a code at the token endpoint; the raw answer. */
export const exchangeCode = (
  url: string,
  clientId: string,
  redirectUri: string,
  pending: PendingCode,
) =>
  Effect.gen(function* () {
    const res = yield* HttpClient.execute(
      HttpClientRequest.post(`${url}/api/auth/oauth2/token`).pipe(
        HttpClientRequest.bodyUrlParams(
          new URLSearchParams({
            grant_type: "authorization_code",
            code: pending.code,
            redirect_uri: redirectUri,
            client_id: clientId,
            code_verifier: pending.verifier,
            resource: `${url}/mcp`,
          }),
        ),
      ),
    );

    const text = yield* res.text;

    return { status: res.status, text };
  });

/** Authorizes `clientId` as the jar's signed-in user, approving consent, and exchanges the code. */
export const authorizeClient = (
  url: string,
  jar: BrowserJar,
  clientId: string,
  clientName: string,
  redirectUri: string,
) =>
  Effect.gen(function* () {
    const pending = yield* requestCode(url, jar, clientId, clientName, redirectUri);
    const res = yield* exchangeCode(url, clientId, redirectUri, pending);

    assert.equal(res.status, 200, `token exchange returned ${res.status}: ${res.text}`);

    const issued = yield* Schema.decodeEffect(Schema.fromJsonString(IssuedTokens))(res.text);

    return {
      clientId,
      accessToken: issued.access_token,
      refreshToken: issued.refresh_token ?? "",
    } satisfies AgentTokens;
  });

/** Registers a new client and authorizes it as the jar's signed-in user. */
export const connectAgent = (url: string, jar: BrowserJar, clientName: string, port: number) =>
  Effect.gen(function* () {
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const registered = yield* dcrRegister(url, clientName, redirectUri);

    assert.equal(registered.status, 201, registered.text);

    const { client_id: clientId } = yield* Schema.decodeEffect(
      Schema.fromJsonString(RegisteredClient),
    )(registered.text);

    return yield* authorizeClient(url, jar, clientId, clientName, redirectUri);
  });

/** One `tools/call manual_setup` on `/mcp` with `bearer`, and optional extra headers. */
export const mcpPing = (
  url: string,
  bearer: string,
  extraHeaders: Readonly<Record<string, string>> = {},
) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "manual_setup", arguments: {} },
    });

    const req = Arr.reduce(
      Rec.toEntries(extraHeaders),
      HttpClientRequest.post(`${url}/mcp`).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${bearer}`),
        HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
        HttpClientRequest.bodyText(body, "application/json"),
      ),
      (acc, [key, value]) => HttpClientRequest.setHeader(acc, key, value),
    );

    const res = yield* HttpClient.execute(req);
    const text = yield* res.text;

    return { status: res.status, text };
  });

/** Fires the Gateway's auth cleanup Cron Trigger through local dev's manual trigger route. */
export const fireAuthCleanup = (url: string) =>
  Effect.gen(function* () {
    const trigger = new URL(`${url}/cdn-cgi/handler/scheduled`);

    trigger.searchParams.set("cron", AUTH_CLEANUP_CRON);

    const res = yield* HttpClient.execute(HttpClientRequest.get(trigger.toString()));

    assert.ok(res.status < 400, `scheduled trigger answered ${res.status}`);
  });
