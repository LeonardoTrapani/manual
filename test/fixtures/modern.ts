// A small hand-rolled client for MCP protocol revision 2026-07-28 ("modern": the version in every
// request's `_meta` and the MCP-Protocol-Version header, no initialize, no session), and the checks
// a local Manual (test/mcp-modern.test.ts) and a Worker (apps/cloud/test/skills.test.ts) both pass.

import assert from "node:assert/strict";
import { Effect, Option, Predicate, Schema } from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import { FetchHttpClient } from "effect/http";
import * as Record from "effect/Record";

import { jsonText } from "../../src/core/json.ts";
import { assertSelfContained, repoSkill, SKILL_URI, SKILLS_EXTENSION } from "./skill.ts";

const MODERN = "2026-07-28";

const SUPPORTED = [MODERN, "2025-11-25", "2025-06-18", "2025-03-26"];

const SERVER_INFO = {
  "io.modelcontextprotocol/serverInfo": {
    name: "manual",
    title: "Manual (Supernote Nomad bridge)",
    version: "0.1.0",
  },
};

const CACHE = { resultType: "complete", ttlMs: 300_000, cacheScope: "public" } as const;

const INBOX = "manual://inbox";

/** One modern request: its method and params, and what a test changes of the spec's headers. */
interface ModernCall {
  readonly method: string;
  readonly params?: Readonly<Record<string, Schema.Json>>;
  /** Headers to set, over the ones the client sends. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Headers the client would send, left out. */
  readonly omit?: ReadonlyArray<string>;
  /** The `_meta` protocol version, when it is not the header's. */
  readonly version?: Schema.Json;
  /** `_meta` keys the client would send, left out. */
  readonly omitMeta?: ReadonlyArray<string>;
  /** Defaults to "2.0". */
  readonly jsonrpc?: string;
  /** Defaults to 1; a notification has none. */
  readonly id?: Option.Option<Schema.Json>;
  /** Defaults to the agent token. */
  readonly token?: Option.Option<string>;
}

const RpcError = Schema.Struct({
  code: Schema.Finite,
  message: Schema.String,
  data: Schema.optionalKey(Schema.Json),
});

const Envelope = Schema.Struct({
  id: Schema.optionalKey(Schema.Json),
  result: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  error: Schema.optionalKey(RpcError),
});

export interface Posted {
  readonly status: number;
  readonly sessionId: Option.Option<string>;
  readonly text: string;
  readonly answer: Option.Option<typeof Envelope.Type>;
}

/** The body field Mcp-Name mirrors, for the methods that need it. */
const NAMED: Readonly<Record<string, string>> = { "tools/call": "name", "resources/read": "uri" };

const mcpName = (call: ModernCall) =>
  Option.flatMap(Record.get(NAMED, call.method), (field) =>
    Option.flatMap(Option.fromUndefinedOr(call.params), (params) => Record.get(params, field)),
  );

/** Posts `call` to `url`/mcp as a modern client does, with `token` unless the call says otherwise. */
export const modernPost = (url: string, token: string) => (call: ModernCall) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch;
    const version = call.version ?? MODERN;

    const meta = Record.filter(
      {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": { name: "modern-test", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
      (_, key) => !Arr.contains(call.omitMeta ?? [], key),
    );

    const params = { ...call.params, _meta: meta };
    const envelope = { jsonrpc: call.jsonrpc ?? "2.0", method: call.method, params };

    const body = yield* jsonText(
      Option.match(call.id ?? Option.some(1), {
        onNone: () => envelope,
        onSome: (id) => ({ ...envelope, id }),
      }),
    );

    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MODERN,
      "mcp-method": call.method,
    });

    Option.map(call.token ?? Option.some(token), (bearer) =>
      headers.set("authorization", `Bearer ${bearer}`),
    );

    Option.map(Option.filter(mcpName(call), Predicate.isString), (name) =>
      headers.set("mcp-name", name),
    );

    for (const [name, value] of Record.toEntries(call.headers ?? {})) headers.set(name, value);

    for (const name of call.omit ?? []) headers.delete(name);

    const response = yield* Effect.promise(() =>
      fetch(`${url}/mcp`, { method: "POST", headers, body }),
    );

    const text = yield* Effect.promise(() => response.text());

    const answer =
      text === "" ? Option.none() : Schema.decodeOption(Schema.fromJsonString(Envelope))(text);

    return {
      status: response.status,
      sessionId: Option.fromNullOr(response.headers.get("mcp-session-id")),
      text,
      answer,
    } satisfies Posted;
  });

type Post = ReturnType<typeof modernPost>;

/** The result of a call that must succeed: HTTP 200, no session, and `resultType: "complete"`. */
const resultOf = (post: Post, call: ModernCall) =>
  Effect.gen(function* () {
    const posted = yield* post(call);
    const answer = Option.getOrThrow(posted.answer);

    assert.equal(posted.status, 200, `${call.method}: ${posted.text}`);
    assert.ok(Option.isNone(posted.sessionId), `${call.method} mints no session`);
    assert.equal(answer.error, undefined, `${call.method}: ${posted.text}`);

    const result = answer.result ?? {};

    assert.equal(result["resultType"], "complete");
    assert.deepEqual(result["_meta"], SERVER_INFO, `${call.method} names the server`);

    return result;
  });

/** The error of a call that must fail, with its HTTP status. */
const errorOf = (post: Post, call: ModernCall) =>
  Effect.map(post(call), (posted) => {
    const error = Option.flatMap(posted.answer, (answer) => Option.fromUndefinedOr(answer.error));

    assert.ok(Option.isSome(error), `${call.method} fails: ${posted.text}`);
    assert.ok(Option.isNone(posted.sessionId));

    return { status: posted.status, ...error.value };
  });

const Tools = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) });

const Resources = Schema.Struct({ resources: Schema.Array(Schema.Struct({ uri: Schema.String })) });

const Contents = Schema.Struct({
  contents: Schema.Array(
    Schema.Struct({ uri: Schema.String, mimeType: Schema.String, text: Schema.String }),
  ),
});

const ToolResult = Schema.Struct({
  isError: Schema.optionalKey(Schema.Boolean),
  structuredContent: Schema.Struct({ projects: Schema.Json, sessions: Schema.Json }),
});

/**
 * A modern client's whole way through: discover, the skill (listed, got, read byte for byte), the
 * tools, a tool call; then every refusal the HTTP binding defines, and no session or inbox ever.
 */
export const assertServesModern = (post: Post) =>
  Effect.gen(function* () {
    const repo = yield* repoSkill;

    const discovered = yield* resultOf(post, { method: "server/discover" });

    assert.deepEqual(discovered["supportedVersions"], SUPPORTED);
    assert.deepEqual(discovered["capabilities"], {
      tools: { listChanged: false },
      resources: { listChanged: false },
      extensions: { [SKILLS_EXTENSION]: {} },
    });
    assert.deepEqual([discovered["ttlMs"], discovered["cacheScope"]], [CACHE.ttlMs, "public"]);
    assertSelfContained(`${discovered["instructions"]}`);

    const listed = yield* resultOf(post, { method: "skills/list" });
    const got = yield* resultOf(post, { method: "skills/get", params: { uri: SKILL_URI } });

    assert.deepEqual(listed, { ...CACHE, skills: [repo.skill], _meta: SERVER_INFO });
    assert.deepEqual(got, { ...CACHE, skill: repo.skill, _meta: SERVER_INFO });

    const read = yield* resultOf(post, { method: "resources/read", params: { uri: SKILL_URI } });
    const { contents } = yield* Schema.decodeUnknownEffect(Contents)(read);

    assert.deepEqual([read["ttlMs"], read["cacheScope"]], [CACHE.ttlMs, "public"]);
    assert.deepEqual(
      Arr.map(contents, (file) => [file.uri, file.mimeType]),
      [[SKILL_URI, "text/markdown"]],
    );
    assert.deepEqual(new TextEncoder().encode(contents[0]?.text), new Uint8Array(repo.bytes));

    // An Mcp-Name a client had to Base64-encode is decoded before it is compared.
    const sentinel = `=?base64?${Base64.encode(SKILL_URI)}?=`;

    const encoded = yield* resultOf(post, {
      method: "resources/read",
      params: { uri: SKILL_URI },
      headers: { "mcp-name": sentinel },
    });

    assert.deepEqual(encoded, read);

    const resources = yield* resultOf(post, { method: "resources/list" });
    const templates = yield* resultOf(post, { method: "resources/templates/list" });

    assert.deepEqual(
      Arr.map((yield* Schema.decodeUnknownEffect(Resources)(resources)).resources, (r) => r.uri),
      [SKILL_URI],
    );
    assert.deepEqual(templates, { ...CACHE, resourceTemplates: [], _meta: SERVER_INFO });

    const tools = yield* resultOf(post, { method: "tools/list" });
    const listedTools = yield* Schema.decodeUnknownEffect(Tools)(tools);

    assert.deepEqual([tools["ttlMs"], tools["cacheScope"]], [CACHE.ttlMs, "public"]);
    assert.ok(Arr.some(listedTools.tools, (tool) => tool.name === "manual_list"));

    const called = yield* resultOf(post, {
      method: "tools/call",
      params: { name: "manual_list", arguments: {} },
    });

    const toolResult = yield* Schema.decodeUnknownEffect(ToolResult)(called);

    assert.notEqual(toolResult.isError, true);
    assert.equal(called["ttlMs"], undefined, "a tool call is not cacheable");

    // Refusals.
    const unsupported = yield* errorOf(post, {
      method: "tools/list",
      version: "2099-01-01",
      headers: { "mcp-protocol-version": "2099-01-01" },
    });

    assert.deepEqual(unsupported, {
      status: 400,
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: SUPPORTED, requested: "2099-01-01" },
    });

    const mismatches = yield* Effect.forEach(
      [
        { method: "tools/list", version: "2099-01-01" },
        { method: "tools/list", omit: ["mcp-protocol-version"] },
        { method: "tools/list", omit: ["mcp-method"] },
        { method: "tools/list", headers: { "mcp-method": "resources/list" } },
        { method: "tools/call", params: { name: "manual_list" }, omit: ["mcp-name"] },
        { method: "resources/read", params: { uri: SKILL_URI }, headers: { "mcp-name": INBOX } },
      ] satisfies ReadonlyArray<ModernCall>,
      (call) => Effect.map(errorOf(post, call), (error) => [error.status, error.code]),
      { concurrency: 1 },
    );

    assert.deepEqual(mismatches, Arr.replicate([400, -32020], 6));

    const unknown = yield* Effect.forEach(
      ["ping", "initialize", "prompts/list", "resources/subscribe", "events/list", "no/such"],
      (method) =>
        Effect.map(errorOf(post, { method, params: { uri: INBOX } }), (error) => [
          error.status,
          error.code,
        ]),
      { concurrency: 1 },
    );

    assert.deepEqual(unknown, Arr.replicate([404, -32601], 6));

    const strayRead = yield* errorOf(post, {
      method: "resources/read",
      params: { uri: "skill://manual/other/SKILL.md" },
    });

    const strayGet = yield* errorOf(post, {
      method: "skills/get",
      params: { uri: "skill://manual/other/SKILL.md" },
    });

    assert.deepEqual([strayRead.status, strayRead.code], [200, -32602]);
    assert.deepEqual([strayGet.status, strayGet.code], [200, -32602]);

    // No session and no inbox, whatever events header or session id the request carries.
    const asEvents = { "manual-events": "inbox", "mcp-session-id": "ses_not_minted" };

    const inbox = yield* errorOf(post, {
      method: "resources/read",
      params: { uri: INBOX },
      headers: asEvents,
    });

    const eventful = yield* resultOf(post, { method: "resources/list", headers: asEvents });

    assert.deepEqual([inbox.status, inbox.code], [200, -32602]);
    assert.deepEqual(eventful, resources);

    const notified = yield* post({ method: "notifications/initialized", id: Option.none() });

    assert.deepEqual(
      [notified.status, notified.text, Option.isNone(notified.sessionId)],
      [202, "", true],
    );

    yield* assertRefusesMalformed(post);
  });

const statusAndCode = (post: Post) => (call: ModernCall) =>
  Effect.map(errorOf(post, call), (error) => [error.status, error.code]);

const ALL = [
  "io.modelcontextprotocol/protocolVersion",
  "io.modelcontextprotocol/clientCapabilities",
];

/**
 * What src/mcp/modern.ts refuses before any method runs, in its order: the envelope (-32600), a
 * missing `_meta` version (-32602), the version header (-32020), the version (-32022), missing
 * client capabilities (-32602), then Mcp-Method and Mcp-Name (-32020). Every refusal is HTTP 400.
 */
const assertRefusesMalformed = (post: Post) =>
  Effect.gen(function* () {
    const refusal = statusAndCode(post);

    // A request without a required `_meta` field is malformed (-32602), even with a modern
    // header: a missing version is that, not a header mismatch.
    const missing = yield* Effect.forEach(
      [
        { method: "tools/call", params: { name: "manual_list" }, omitMeta: [ALL[1] ?? ""] },
        { method: "server/discover", omitMeta: [ALL[1] ?? ""] },
        { method: "tools/list", omitMeta: [ALL[0] ?? ""] },
        { method: "tools/list", omitMeta: ALL },
        { method: "tools/list", version: { not: "a string" }, omitMeta: [ALL[1] ?? ""] },
      ] satisfies ReadonlyArray<ModernCall>,
      refusal,
      { concurrency: 1 },
    );

    assert.deepEqual(missing, [
      [400, -32602],
      [400, -32602],
      [400, -32602],
      [400, -32602],
      // A version that is not a string cannot equal the header: that is checked first.
      [400, -32020],
    ]);

    // Any `_meta` version but the legacy ones is the modern path: unknown dates, a day before
    // 2026-07-28, non-dates; unsupported once the header agrees, a mismatch while it does not.
    const versions = yield* Effect.forEach(
      ["1900-01-01", "2026-07-27", "2024-11-05", "draft"],
      (version) =>
        Effect.map(
          errorOf(post, {
            method: "server/discover",
            version,
            headers: { "mcp-protocol-version": version },
          }),
          (error) => [error.status, error.code, error.data],
        ),
      { concurrency: 1 },
    );

    assert.deepEqual(
      versions,
      Arr.map(["1900-01-01", "2026-07-27", "2024-11-05", "draft"], (requested) => [
        400,
        -32022,
        { supported: SUPPORTED, requested },
      ]),
    );

    const disagreeing = yield* refusal({ method: "tools/list", version: "2026-07-27" });

    assert.deepEqual(disagreeing, [400, -32020]);

    // The envelope, for every method: JSON-RPC 2.0, and an id that is a string or an integer.
    const envelopes = yield* Effect.forEach(
      [
        { method: "server/discover", jsonrpc: "1.0" },
        { method: "tools/list", jsonrpc: "1.0" },
        { method: "server/discover", id: Option.some(null) },
        { method: "skills/list", id: Option.some(null) },
        { method: "tools/list", id: Option.some(1.5) },
      ] satisfies ReadonlyArray<ModernCall>,
      (call) =>
        Effect.map(post(call), (posted) => {
          const answer = Option.getOrThrow(posted.answer);

          return [posted.status, answer.error?.code, answer.id ?? "no id"];
        }),
      { concurrency: 1 },
    );

    assert.deepEqual(envelopes, [
      [400, -32600, 1],
      [400, -32600, 1],
      [400, -32600, "no id"],
      [400, -32600, "no id"],
      [400, -32600, "no id"],
    ]);

    const asText = yield* resultOf(post, { method: "tools/list", id: Option.some("req-7") });

    assert.equal(asText["resultType"], "complete", "a string id is a request id");

    // Mcp-Name is required for these methods, whether or not the body has the name or URI.
    const unnamed = yield* Effect.forEach(
      [
        { method: "tools/call", omit: ["mcp-name"] },
        { method: "tools/call", params: { arguments: {} }, omit: ["mcp-name"] },
        { method: "resources/read", omit: ["mcp-name"] },
        { method: "tools/call", headers: { "mcp-name": "manual_list" } },
      ] satisfies ReadonlyArray<ModernCall>,
      refusal,
      { concurrency: 1 },
    );

    assert.deepEqual(unnamed, Arr.replicate([400, -32020], 4));

    // A notification needs no `_meta` fields: they are required on requests.
    const bare = yield* post({
      method: "notifications/initialized",
      id: Option.none(),
      omitMeta: ALL,
    });

    assert.deepEqual([bare.status, bare.text], [202, ""]);
  });

/** Without a credential, a modern request is refused exactly as a legacy one is. */
export const assertModernNeedsCredential = (url: string) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch;
    const anonymous = yield* modernPost(url, "")({ method: "tools/list", token: Option.none() });
    const body = yield* jsonText({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

    const legacy = yield* Effect.promise(() =>
      fetch(`${url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    );

    const legacyText = yield* Effect.promise(() => legacy.text());

    assert.equal(anonymous.status, 401);
    assert.deepEqual([anonymous.status, anonymous.text], [legacy.status, legacyText]);
  });
