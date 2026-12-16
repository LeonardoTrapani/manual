// A person's browser against the sign-in pages, with the test-only software authenticator as their
// passkey, and the official SDK's OAuth client behind it.

import assert from "node:assert/strict";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { Effect, Option, pipe, Predicate, Ref, Schema } from "effect";
import * as Arr from "effect/Array";
import {
  Cookies,
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpMethod,
} from "effect/http";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { jsonText } from "manual/src/core/json.ts";

import { decoded, operator } from "./clients.ts";
import type { SoftwareAuthenticator } from "./softwareAuthenticator.ts";

export interface SdkProviderBox {
  clientInfo: Option.Option<OAuthClientInformationMixed>;
  tokens: Option.Option<OAuthTokens>;
  verifier: string;
  authUrl: Option.Option<URL>;
}

export const sdkProvider = (
  redirectUri: string,
  expectedState: string,
  clientName = "Official SDK MCP Client",
) => {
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
        client_name: clientName,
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

export const InviteCreated = Schema.Struct({
  invite: Schema.Struct({ id: Schema.String, code: Schema.String, expiresAt: Schema.String }),
});

export const RegisterOptionsPayload = Schema.Struct({
  challengeId: Schema.String,
  options: Schema.Struct({
    challenge: Schema.String,
    rp: Schema.Struct({ id: Schema.optionalKey(Schema.String) }),
    user: Schema.Struct({ id: Schema.String }),
  }),
});

export const LoginOptionsPayload = Schema.Struct({
  challengeId: Schema.String,
  options: Schema.Struct({
    challenge: Schema.String,
    rpId: Schema.optionalKey(Schema.String),
  }),
});

export interface HttpAnswer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

export const decodeAnswer = <S extends Schema.Top & Schema.Decoder<unknown>>(
  answer: HttpAnswer,
  schema: S,
) => Schema.decodeEffect(Schema.fromJsonString(schema))(answer.text);

/** Executes one HTTP request with redirect: "manual" so 302 redirects and Set-Cookie headers stay visible. */
export const manualHttp = (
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
  }).pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));

/** Tiny Effect-backed cookie jar mimicking a real browser on loopback. */
export const openBrowserJar = Effect.gen(function* () {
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

export type BrowserJar = Effect.Success<typeof openBrowserJar>;

export const extractInput = (html: string, name: string): string => {
  const re = new RegExp(
    `name="${name}"[^>]*value="([^"]*)"|value="([^"]*)"[^>]*name="${name}"`,
    "u",
  );

  const m = re.exec(html);
  const raw = m?.[1] ?? m?.[2] ?? "";

  return pipe(raw, Str.replaceAll("&amp;", "&"), Str.replaceAll("&quot;", '"'));
};

export const extractRecoveryKey = (html: string): string => {
  const m = /data-recovery-key="([^"]+)"/u.exec(html);

  return m?.[1] ?? "";
};

export const extractWorkspaceId = (html: string): string => {
  const m = /id="workspace-id"[^>]*>([^<]+)</u.exec(html);

  return Str.trim(m?.[1] ?? "");
};

export const issueInvite = (url: string, label = "Alpha") =>
  operator(url, "POST", "/invites", { label }).pipe(
    Effect.flatMap((answer) => decoded(answer, InviteCreated)),
    Effect.map(({ invite }) => invite),
  );

export const postForm = (jar: BrowserJar, baseUrl: string, path: string, params: URLSearchParams) =>
  jar.send(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: baseUrl },
    body: params.toString(),
  });

export const postJson = (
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

/** Creates a workspace through the real `/create` HTML page + passkey endpoints. */
export const createWorkspaceInBrowser = (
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
export const signInInBrowser = (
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
export const approveConsentInBrowser = (baseUrl: string, jar: BrowserJar, authorizeUrl: URL) =>
  Effect.gen(function* () {
    const res = yield* jar.send(authorizeUrl.toString());

    assert.equal(res.status, 200);
    assert.match(res.text, /id="consent-title"/u);
    assert.match(res.text, /id="consent-client-name"/u);
    assert.match(res.text, /id="consent-redirect-host"/u);

    const form = new URLSearchParams({
      csrf: extractInput(res.text, "csrf"),
      space_id: extractInput(res.text, "space_id"),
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
