import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ConfigProvider, Effect, Layer, Option, Result, Schema } from "effect";
import * as Str from "effect/String";
import { ManualApi } from "manual/src/api/handler.ts";
import { ServiceLayer } from "manual/src/api/layer.ts";
import { Blobs } from "manual/src/core/blobs.ts";
import { ManualConfig } from "manual/src/core/config.ts";
import { Database, type SqlPort, type SqlRow, type SqlValue } from "manual/src/core/db.ts";
import { DispatchSettings } from "manual/src/core/dispatcher.ts";
import { NoHost, ThreadBinder, ThreadWaker } from "manual/src/core/host.ts";
import { newId, newToken, sha256 } from "manual/src/core/ids.ts";
import { jsonText } from "manual/src/core/json.ts";
import { FileLinkRouter } from "manual/src/files/links.ts";
import { WebhookEvents } from "manual/src/mcp/events.ts";
import { SetupEnvironment } from "manual/src/onboarding/mcp.ts";
import { Rasterizer } from "manual/src/render/rasterizer.ts";
import { layoutSection } from "manual/src/render/render.ts";

import { DevPublicUrl, GatewayConfig, PluginUrl, PublicUrl, WorkerName } from "../src/config.ts";
import { sanitizeReturnTo } from "../src/gateway/httpUtils.ts";
import { renderConsentPage } from "../src/gateway/pages.ts";
import {
  decodeClientId,
  redirectUriMatches,
  registerDynamicClient,
  validateAuthorizeParams,
  verifyPkceS256,
} from "../src/oauth/client.ts";
import { SpaceId } from "../src/spaceId.ts";
import { browserSoftwareAuthenticatorInitScript } from "./fixtures/softwareAuthenticator.ts";

const isDecoded = <S extends Schema.Top & Schema.Decoder<string, never>>(
  schema: S,
  value: string,
) => Option.isSome(Schema.decodeOption(schema)(value));

/** In-memory SQLite port for testing real v5 -> v6 schema migration. */
const memorySqlPort = (raw: DatabaseSync): SqlPort => ({
  all: <T = SqlRow>(sql: string, ...params: ReadonlyArray<SqlValue>) =>
    // SAFETY: node:sqlite returns rows matching the query's selected columns; callers decode or narrow them.
    raw.prepare(sql).all(...params) as Array<T>,
  run: (sql: string, ...params: ReadonlyArray<SqlValue>) => raw.prepare(sql).run(...params),
  exec: (sql: string) => {
    raw.exec(sql);
  },
  tx: <T>(fn: () => T) => {
    if (raw.isTransaction) return fn();

    raw.exec("BEGIN");

    try {
      const value = fn();

      raw.exec("COMMIT");

      return value;
    } catch (error) {
      raw.exec("ROLLBACK");

      throw error;
    }
  },
  close: () => {
    raw.close();
  },
});

/** Builds a genuine v5 Manual database (migrations 1..5 only) with an existing `mnl_agt_` token. */
const createV5Database = () => {
  const raw = new DatabaseSync(":memory:");

  raw.exec(`
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    CREATE TABLE credentials (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('device', 'agent')),
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    );
    CREATE TABLE pairing_codes (
      code_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE blobs (
      id TEXT PRIMARY KEY,
      mime TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      bytes BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      title TEXT NOT NULL,
      thread_id TEXT,
      wake_pending INTEGER NOT NULL DEFAULT 0,
      agent_state TEXT,
      agent_state_at INTEGER,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      launch_blocked INTEGER NOT NULL DEFAULT 0,
      wake_owner TEXT,
      wake_linked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE page_bindings (
      device_id TEXT NOT NULL,
      page_key TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      created_at INTEGER NOT NULL,
      PRIMARY KEY (device_id, page_key)
    );
    CREATE TABLE documents (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      title TEXT NOT NULL,
      latest_revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE revisions (
      document_id TEXT NOT NULL REFERENCES documents(id),
      revision INTEGER NOT NULL,
      base_revision INTEGER,
      source_json TEXT NOT NULL,
      note TEXT,
      resolves_json TEXT NOT NULL DEFAULT '[]',
      merged INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (document_id, revision)
    );
    CREATE TABLE renders (
      document_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      section_id TEXT NOT NULL,
      blob_id TEXT NOT NULL REFERENCES blobs(id),
      PRIMARY KEY (document_id, revision, section_id)
    );
    CREATE TABLE prompts (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      kind TEXT NOT NULL CHECK (kind IN ('page', 'lasso')),
      document_id TEXT,
      revision INTEGER,
      section_id TEXT,
      meta_json TEXT NOT NULL,
      ink_json TEXT,
      image_blob_id TEXT NOT NULL REFERENCES blobs(id),
      page_blob_id TEXT REFERENCES blobs(id),
      status TEXT NOT NULL CHECK (status IN ('received', 'delivered', 'seen', 'resolved')),
      resolved_revision INTEGER,
      device_created_at TEXT,
      created_at INTEGER NOT NULL,
      seen_at INTEGER,
      resolved_at INTEGER,
      UNIQUE (device_id, client_id)
    );
    CREATE TABLE deliveries (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      kind TEXT NOT NULL CHECK (kind IN ('start', 'send')),
      state TEXT NOT NULL CHECK (state IN ('pending', 'dispatching', 'held', 'sent', 'failed')),
      reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      host_result TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      consumed_at INTEGER,
      fingerprint TEXT,
      request_key TEXT,
      request_namespace TEXT,
      unconfirmed INTEGER NOT NULL DEFAULT 0,
      request_target TEXT
    );
    CREATE TABLE connectors (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER,
      installation TEXT,
      fence TEXT,
      one INTEGER NOT NULL DEFAULT 1 CHECK (one = 1)
    );
    CREATE TABLE mcp_sessions (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      subscribed INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER NOT NULL
    );
    INSERT INTO schema_version (version) VALUES (1), (2), (3), (4), (5);
  `);

  const legacyToken = newToken("agt");

  raw
    .prepare(
      "INSERT INTO credentials (id, kind, name, token_hash, created_at) VALUES (?, 'agent', 'legacy-agent', ?, ?)",
    )
    .run(newId("agt"), sha256(legacyToken), 1_700_000_000_000);

  return { raw, legacyToken };
};

describe("Stateless OAuth client metadata and config validation", () => {
  it("encodes, re-validates and rejects malformed self-contained client_ids", () => {
    const registered = registerDynamicClient({
      client_name: "Claude Desktop",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:4123/cb"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "manual",
    });

    assert.ok(Result.isSuccess(registered));
    const decoded = decodeClientId(registered.success.clientId);

    assert.ok(Option.isSome(decoded));
    assert.equal(decoded.value.clientName, "Claude Desktop");
    assert.equal(
      redirectUriMatches(decoded.value.redirectUris, "https://claude.ai/api/mcp/auth_callback"),
      true,
    );
    assert.equal(
      redirectUriMatches(decoded.value.redirectUris, "https://claude.ai/api/mcp/other"),
      false,
    );
    // RFC 8252 §7.3 loopback port flexibility
    assert.equal(redirectUriMatches(decoded.value.redirectUris, "http://127.0.0.1:59999/cb"), true);
    assert.equal(
      redirectUriMatches(decoded.value.redirectUris, "http://127.0.0.1:59999/other"),
      false,
    );

    // Rejects confidential clients, plain http non-loopback, javascript:, fragments, unknown scopes
    const badInputs = [
      { redirect_uris: ["http://evil.example/cb"] },
      { redirect_uris: ["javascript:alert(1)"] },
      { redirect_uris: ["https://claude.ai/cb#frag"] },
      {
        redirect_uris: ["https://claude.ai/cb"],
        token_endpoint_auth_method: "client_secret_basic",
      },
      { redirect_uris: ["https://claude.ai/cb"], scope: "admin" },
    ];

    for (const input of badInputs) {
      const outcome = registerDynamicClient(input);

      assert.ok(Result.isFailure(outcome));
    }

    // Tampered or oversized client_ids are rejected on every decode
    const badJsonId = decodeClientId("mc1_not-valid-json");
    const longId = decodeClientId(`mc1_${Str.repeat(1100)("a")}`);

    assert.ok(Option.isNone(badJsonId));
    assert.ok(Option.isNone(longId));
  });

  it("enforces PKCE S256 and resource indicator validation", () => {
    const registered = registerDynamicClient({
      client_name: "Test Client",
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    });

    assert.ok(Result.isSuccess(registered));

    const verifier = Str.repeat(64)("a");

    const params = new URLSearchParams({
      response_type: "code",
      client_id: registered.success.clientId,
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: "https://manual.example.com/mcp",
      scope: "manual",
    });

    const validAuth = validateAuthorizeParams(params, "https://manual.example.com/mcp");

    assert.ok(Result.isSuccess(validAuth));

    // Wrong resource -> invalid_target
    const wrongResource = new URLSearchParams(params);

    wrongResource.set("resource", "https://other.example.com/mcp");
    const resErr = validateAuthorizeParams(wrongResource, "https://manual.example.com/mcp");

    assert.ok(Result.isFailure(resErr));
    assert.equal(resErr.failure.error, "invalid_target");

    // Plain PKCE -> rejected
    const plainPkce = new URLSearchParams(params);

    plainPkce.set("code_challenge_method", "plain");
    const plainErr = validateAuthorizeParams(plainPkce, "https://manual.example.com/mcp");

    assert.ok(Result.isFailure(plainErr));

    // Wrong redirect_uri -> rejected
    const wrongRedirect = new URLSearchParams(params);

    wrongRedirect.set("redirect_uri", "https://attacker.example/cb");
    const redirErr = validateAuthorizeParams(wrongRedirect, "https://manual.example.com/mcp");

    assert.ok(Result.isFailure(redirErr));
    assert.equal(redirErr.failure.error, "invalid_redirect_uri");

    // RFC 7636 known test vector
    assert.equal(
      verifyPkceS256(
        "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      ),
      true,
    );
    assert.equal(verifyPkceS256(verifier, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"), false);
    assert.match(browserSoftwareAuthenticatorInitScript(), /navigator.*credentials/u);
  });

  it("validates deployment variables and refuses loopback outside alchemy dev", () => {
    assert.equal(isDecoded(PublicUrl, "https://manual.ciao-d0a.workers.dev"), true);
    assert.equal(isDecoded(PublicUrl, "https://manual.ciao-d0a.workers.dev/"), false);
    assert.equal(isDecoded(PublicUrl, "https://manual.ciao-d0a.workers.dev/mcp"), false);
    assert.equal(isDecoded(PublicUrl, "http://localhost:1338"), false);
    assert.equal(isDecoded(PublicUrl, "https://127.0.0.2"), false);
    assert.equal(isDecoded(PublicUrl, "https://0.0.0.0"), false);
    assert.equal(isDecoded(PublicUrl, "https://[::1]"), false);
    assert.equal(isDecoded(PublicUrl, "https://my-mac.local"), false);
    assert.equal(isDecoded(PublicUrl, "https://macbook"), false);
    assert.equal(isDecoded(PublicUrl, "https://manual.internal"), false);
    assert.equal(isDecoded(DevPublicUrl, "http://localhost:1338"), true);
    assert.equal(isDecoded(DevPublicUrl, "http://127.0.0.1:1338"), true);
    assert.equal(isDecoded(WorkerName, "manual"), true);
    assert.equal(isDecoded(WorkerName, "Manual_Bad"), false);
    assert.equal(
      isDecoded(
        PluginUrl,
        "https://github.com/LeonardoTrapani/manual/releases/download/v0.1.0-alpha.1/Manual.snplg",
      ),
      true,
    );
    assert.equal(isDecoded(PluginUrl, "http://example.com/Manual.snplg"), false);
    assert.equal(isDecoded(PluginUrl, "https://localhost:8443/Manual.snplg"), false);
    assert.equal(isDecoded(PluginUrl, "https://127.0.0.1/Manual.snplg"), false);
    assert.equal(isDecoded(PluginUrl, "https://my-mac.local/Manual.snplg"), false);

    return Effect.gen(function* () {
      const cfg = yield* GatewayConfig;

      const prodLoopback = yield* cfg
        .resolve(Option.some("https://manual.ciao-d0a.workers.dev"))
        .pipe(Effect.result);

      assert.ok(Result.isFailure(prodLoopback));
    }).pipe(
      Effect.provide(
        GatewayConfig.layer.pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ MANUAL_PUBLIC_URL: "http://localhost:1338" }),
            ),
          ),
        ),
      ),
      Effect.runPromise,
    );
  });

  it("refuses missing MANUAL_PUBLIC_URL outside alchemy dev", () =>
    Effect.gen(function* () {
      const cfg = yield* GatewayConfig;

      const missingInProd = yield* cfg
        .resolve(Option.some("https://manual.ciao-d0a.workers.dev"))
        .pipe(Effect.result);

      assert.ok(Result.isFailure(missingInProd));
    }).pipe(
      Effect.provide(
        GatewayConfig.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
        ),
      ),
      Effect.runPromise,
    ));

  it("migrates a v5 database to v8 while keeping existing mnl_agt_ tokens working", () => {
    const { legacyToken, raw } = createV5Database();

    const platform = Layer.mergeAll(
      Database.layer(Effect.sync(() => memorySqlPort(raw))),
      Layer.succeed(ManualConfig, {
        publicBaseUrl: Option.none(),
        projects: [{ key: "notes", label: "Notes", hostProject: Option.none() }],
      }),
      Layer.succeed(DispatchSettings, { intervalMs: 0, staleDispatchMs: 0 }),
      Layer.succeed(ThreadWaker, NoHost),
      Layer.succeed(ThreadBinder, NoHost),
      FileLinkRouter.localLayer,
      SetupEnvironment.localLayer({ publicBaseUrl: Option.none(), pluginUrl: Option.none() }),
      WebhookEvents.disabledLayer,
      Layer.succeed(Blobs, {
        stage: () => Effect.die("unused"),
        stageWithId: () => Effect.die("unused"),
        missing: () => Effect.die("unused"),
        load: () => Effect.succeedNone,
        storedSize: () => Option.none(),
        fitting: (items) => items.length,
        scheduleSweep: Effect.void,
      }),
      Layer.succeed(Rasterizer, {
        sectionPng: () => Effect.die("unused"),
        sectionLayout: (input) => layoutSection(input, "monospace"),
      }),
    );

    return Effect.gen(function* () {
      const db = yield* Database;
      const api = yield* ManualApi;

      const version = db.get<{ version: number }>(
        "SELECT max(version) AS version FROM schema_version",
      );

      assert.equal(Number(version?.version), 8);

      const rpcBody = yield* jsonText({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "manual_list", arguments: {} },
      });

      const req = new Request("https://manual.example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${legacyToken}`,
        },
        body: rpcBody,
      });

      const res = yield* api.handle(req);

      assert.equal(res.status, 200);
      const body = yield* Effect.promise(() => res.text());

      assert.match(body, /"label":"Notes"/u);
      assert.doesNotMatch(body, /T3/u);
    }).pipe(
      Effect.scoped,
      Effect.provide(ServiceLayer.pipe(Layer.provideMerge(platform))),
      Effect.runPromise,
    );
  });

  it("supports safe private-use custom redirect schemes with exact match only and blocks dangerous schemes", () => {
    const cursorUri = "cursor://anysphere.cursor-mcp/oauth/callback";
    const reverseDnsUri = "com.example.app:/oauth/callback";

    const registered = registerDynamicClient({
      client_name: "Cursor",
      redirect_uris: [
        "http://localhost:8787/callback",
        "https://www.cursor.com/agents/mcp/oauth/callback",
        cursorUri,
        reverseDnsUri,
      ],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "manual",
    });

    assert.ok(Result.isSuccess(registered));
    assert.equal(redirectUriMatches(registered.success.redirectUris, cursorUri), true);
    assert.equal(redirectUriMatches(registered.success.redirectUris, reverseDnsUri), true);
    // Custom schemes require exact match only (no path/host/port/case flexibility)
    assert.equal(
      redirectUriMatches(
        registered.success.redirectUris,
        "cursor://anysphere.cursor-mcp/oauth/other",
      ),
      false,
    );
    assert.equal(
      redirectUriMatches(registered.success.redirectUris, "cursor://evil/oauth/callback"),
      false,
    );
    assert.equal(
      redirectUriMatches(
        registered.success.redirectUris,
        "cursor://anysphere.cursor-mcp:9999/oauth/callback",
      ),
      false,
    );

    const dangerousUris = [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "blob:https://example.com/123",
      "about:blank",
      "chrome://settings",
      "chrome-extension://abcdefghijklmnop/cb",
      "moz-extension://1234/cb",
      "intent://scan/#Intent;scheme=zxing;end",
      "ws://evil.example/cb",
      "ftp://evil.example/cb",
      "mailto:user@example.com",
      "cursor://anysphere.cursor-mcp/cb#frag",
      "cursor://user:pass@anysphere.cursor-mcp/cb",
      "cursor://",
      "cursor://anysphere.cursor-mcp/cb with-space",
    ];

    for (const badUri of dangerousUris) {
      const outcome = registerDynamicClient({ redirect_uris: [badUri] });

      assert.ok(Result.isFailure(outcome), `expected ${badUri} to be rejected`);
    }
  });

  it("escapes HTML in client names and redirect URIs on the consent page and omits form-action cleanly", () =>
    Effect.gen(function* () {
      const evilName = `<form action="https://evil.example"><script>alert('x')</script>&"ok"`;
      const evilRedirect = `https://client.example/cb?a=1&b=<b>x</b>&c="q"&d='s'`;

      const response = renderConsentPage({
        csrf: "csrf-token-value",
        spaceId: SpaceId.make("7K2M9Q"),
        workspaceLabel: "Studio",
        clientId: "mc1_test",
        clientName: evilName,
        redirectUri: evilRedirect,
        redirectHost: "client.example",
        codeChallenge: Str.repeat(43)("c"),
        scope: "manual",
        resource: "https://manual.example/mcp",
        state: Option.some("st_1"),
      });

      const csp = response.headers.get("content-security-policy") ?? "";

      assert.match(csp, /default-src 'none'/u);
      assert.match(csp, /style-src 'nonce-[^']+'/u);
      assert.match(csp, /base-uri 'none'/u);
      assert.match(csp, /frame-ancestors 'none'/u);
      assert.doesNotMatch(csp, /script-src/u);
      assert.doesNotMatch(csp, /connect-src/u);
      assert.doesNotMatch(csp, /form-action/u);
      assert.equal(response.headers.get("referrer-policy"), "same-origin");

      const html = yield* Effect.promise(() => response.text());

      assert.doesNotMatch(html, /<script>/u);
      assert.doesNotMatch(html, /<form action="https:\/\/evil\.example"/u);
      assert.ok(
        Str.includes(
          "&lt;form action=&quot;https://evil.example&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;&quot;ok&quot;",
        )(html),
      );
      assert.ok(
        Str.includes(
          "https://client.example/cb?a=1&amp;b=&lt;b&gt;x&lt;/b&gt;&amp;c=&quot;q&quot;&amp;d=&#39;s&#39;",
        )(html),
      );
    }).pipe(Effect.runPromise));

  it("preserves the longest valid /authorize returnTo across sign-in while blocking open redirects", () => {
    const prefix = "https://client.example/";
    const maxRedirect = `${prefix}${Str.repeat(512 - prefix.length)("r")}`;
    const maxState = Str.repeat(512)("s");
    const maxClientId = `mc1_${Str.repeat(1020)("a")}`;
    const challenge = Str.repeat(43)("c");

    const params = new URLSearchParams({
      response_type: "code",
      client_id: maxClientId,
      redirect_uri: maxRedirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "manual",
      resource: "https://manual.example.workers.dev/mcp",
      state: maxState,
    });

    const maxReturnTo = `/authorize?${params.toString()}`;

    assert.ok(maxReturnTo.length > 2048, `expected >2048 chars, got ${maxReturnTo.length}`);
    assert.deepEqual(sanitizeReturnTo(Option.some(maxReturnTo)), Option.some(maxReturnTo));

    // Open redirects and malformed paths remain blocked
    const rejectedReturnTos = [
      "https://evil.example/authorize?a=1",
      "//evil.example/authorize?a=1",
      "/signin?a=1",
      "/authorize?a=1\r\nX-Injected: 1",
    ];

    for (const candidate of rejectedReturnTos) {
      const sanitized = sanitizeReturnTo(Option.some(candidate));

      assert.ok(Option.isNone(sanitized), `expected ${candidate} to be rejected`);
    }
  });
});
