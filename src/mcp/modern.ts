// Modern MCP (protocol revision 2026-07-28) next to the legacy handshake (2025-03-26 to 2025-11-25).
// A modern request names its version in `params._meta` and the MCP-Protocol-Version header, needs no
// `initialize` and never has a session: the endpoint answers it statelessly, with the methods it
// already serves and the fields that revision adds to their results. Events (the inbox, its
// subscription, the GET stream, events/*) stay legacy-only. A request without a modern version is
// legacy and served exactly as before. Spec: modelcontextprotocol.io/specification/2026-07-28
// (basic/lifecycle, server/discover, basic/transports/streamable-http, server/utilities/caching).

import { Data, Effect, Option, Predicate, Schema } from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import * as Record from "effect/Record";
import * as Str from "effect/String";

/** The one modern revision served. */
const MODERN_VERSION = "2026-07-28";

/** The legacy revisions `initialize` negotiates, newest first. */
export const LEGACY_VERSIONS: ReadonlyArray<string> = ["2025-11-25", "2025-06-18", "2025-03-26"];

/**
 * Every version served, `server/discover`'s `supportedVersions` and -32022's `supported`: the
 * legacy ones are supported too (through `initialize`), as the lifecycle page's example lists them.
 */
const SUPPORTED_VERSIONS: ReadonlyArray<string> = [MODERN_VERSION, ...LEGACY_VERSIONS];

const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";

const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";

const HEADER_MISMATCH = -32020;

const UNSUPPORTED_VERSION = -32022;

const METHOD_NOT_FOUND = -32601;

/** Resource not found: -32002 before 2026-07-28, -32602 (Invalid params) from it. */
const OLD_RESOURCE_NOT_FOUND = -32002;

const INVALID_PARAMS = -32602;

/** Cacheable results change only with a deploy; the skill's (./skills.ts) use the same hint. */
const TTL_MS = 300_000;

/**
 * The methods a modern request may call; `true` when its result carries caching hints. Every
 * cacheable one is the same for every caller (one tool list, the skill and no inbox), so `public`.
 * No `ping` (removed in 2026-07-28), `initialize`, `resources/subscribe` or `events/*`.
 */
const MODERN_METHODS: Readonly<Record<string, boolean>> = {
  "server/discover": true,
  "tools/list": true,
  "tools/call": false,
  "resources/list": true,
  "resources/templates/list": true,
  "resources/read": true,
  "skills/list": true,
  "skills/get": true,
};

/** The body field `Mcp-Name` mirrors, for the methods that require it. */
const NAME_SOURCE: Readonly<Record<string, string>> = {
  "tools/call": "name",
  "resources/read": "uri",
  "prompts/get": "name",
};

/** Versions are dates: a header naming one from the first modern revision on is a modern one. */
const DATED = /^\d{4}-\d{2}-\d{2}$/u;

const isModernVersion = (version: string) => DATED.test(version) && version >= MODERN_VERSION;

const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";

const INVALID_REQUEST = -32600;

const RequestId = Schema.Union([Schema.String, Schema.Finite, Schema.Null]);

/** A modern request's id: "a string or integer ID", which "MUST NOT be null" (basic, Requests). */
const ModernId = Schema.Union([Schema.String, Schema.Int]);

/** A JSON-RPC response, as src/mcp/server.ts answers. */
interface Answer {
  readonly jsonrpc: "2.0";
  readonly id: typeof RequestId.Type;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: Schema.Json };
}

/** A refusal: without an id when the request's could not be read, as a modern error response is. */
interface Refusal {
  readonly jsonrpc: "2.0";
  readonly id?: typeof ModernId.Type;
  readonly error: { readonly code: number; readonly message: string; readonly data?: Schema.Json };
}

/** How the HTTP binding takes a request: as before, modern, or refused before any method runs. */
type Era = Data.TaggedEnum<{
  Legacy: {};
  Modern: {};
  Refused: { readonly status: 400; readonly answer: Refusal };
}>;

export const Era = Data.taggedEnum<Era>();

type Fields = Readonly<Record<string, Schema.Json>>;

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));

const fieldsOf = (value: Option.Option<Schema.Json>): Fields =>
  Option.getOrElse(Option.flatMap(value, decodeFields), () => ({}));

const SENTINEL_PREFIX = "=?base64?";

const SENTINEL_SUFFIX = "?=";

/** A header value as sent: plain, or Base64 in the `=?base64?…?=` sentinel; none when malformed. */
const headerText = (value: string): Option.Option<string> =>
  Str.startsWith(SENTINEL_PREFIX)(value) && Str.endsWith(SENTINEL_SUFFIX)(value)
    ? Option.getSuccess(
        Base64.decodeString(
          Str.slice(SENTINEL_PREFIX.length, value.length - SENTINEL_SUFFIX.length)(value),
        ),
      )
    : Option.some(value);

/** Every refusal is HTTP 400; -32600 has no status in the spec, and 400 is its malformed-request one. */
const refused = (
  id: Option.Option<typeof ModernId.Type>,
  code: number,
  message: string,
  data?: Schema.Json,
): Era => {
  const error = data === undefined ? { code, message } : { code, message, data };

  return Era.Refused({
    status: 400,
    answer: Option.match(id, {
      onNone: () => ({ jsonrpc: "2.0", error }),
      onSome: (value) => ({ jsonrpc: "2.0", id: value, error }),
    }),
  });
};

/** The standard request headers that must mirror the body (Mcp-Method, and Mcp-Name if it applies). */
const mirrored = (headers: Headers, method: string, params: Fields): Option.Option<string> => {
  const sentMethod = headers.get("mcp-method");

  if (sentMethod === null) return Option.some("the Mcp-Method header is required");

  if (sentMethod !== method) {
    return Option.some(`Mcp-Method header value '${sentMethod}' does not match the body's method`);
  }

  const field = Record.get(NAME_SOURCE, method);

  if (Option.isNone(field)) return Option.none();

  const value = Option.filter(Record.get(params, field.value), Predicate.isString);

  // Required for these methods whatever the body holds: a missing Mcp-Name is always a refusal.
  return Option.match(Option.fromNullOr(headers.get("mcp-name")), {
    onNone: () => Option.some(`the Mcp-Name header is required for ${method}`),
    onSome: (sent) =>
      Option.isSome(value) && Option.contains(headerText(sent), value.value)
        ? Option.none()
        : Option.some(`Mcp-Name header does not match params.${field.value}`),
  });
};

/**
 * The era of an HTTP request to /mcp, from its headers and JSON body.
 *
 * Legacy, served exactly as before: no `_meta` protocol version, or one of LEGACY_VERSIONS, and no
 * MCP-Protocol-Version header from 2026-07-28 on. Every other request is modern, and is checked in
 * this order, each refusal HTTP 400:
 *
 * 1. The envelope: `jsonrpc` "2.0", a string `method`, and for a request a string or integer id,
 *    never null (-32600).
 * 2. `_meta` names the protocol version (-32602): "A request missing any required field is
 *    malformed". Before the headers, since without that field there is nothing for the
 *    MCP-Protocol-Version header to mirror.
 * 3. The MCP-Protocol-Version header is there and equals `_meta`'s version (-32020).
 * 4. That version is served (-32022): unknown dates, non-dates and pre-2026 dates not in
 *    LEGACY_VERSIONS alike.
 * 5. `_meta` declares the client's capabilities (-32602), a 2026-07-28 requirement: checked once
 *    that version is known, so a client on another version is told to switch, not to fix fields.
 * 6. Mcp-Method mirrors the method, and Mcp-Name, required for tools/call, resources/read and
 *    prompts/get, the name or URI (-32020).
 *
 * A notification is held to the envelope only: the required `_meta` fields are per request, and
 * "header requirements for notification POSTs are not defined by this revision". It gets 202.
 */
export const eraOf = (headers: Headers, json: Schema.Json): Era => {
  const body = fieldsOf(Option.some(json));
  const params = fieldsOf(Record.get(body, "params"));
  const meta = fieldsOf(Record.get(params, "_meta"));
  const claim = Record.get(meta, VERSION_KEY);
  const header = Option.fromNullOr(headers.get("mcp-protocol-version"));

  const modern =
    Option.exists(claim, (version) => !Arr.contains(LEGACY_VERSIONS, version)) ||
    Option.exists(header, isModernVersion);

  if (!modern) return Era.Legacy();

  const sentId = Record.get(body, "id");
  const id = Option.flatMap(sentId, Schema.decodeUnknownOption(ModernId));
  const method = Option.filter(Record.get(body, "method"), Predicate.isString);
  const request = Option.isSome(sentId);

  if (
    !Option.contains(Record.get(body, "jsonrpc"), "2.0") ||
    Option.isNone(method) ||
    (request && Option.isNone(id))
  ) {
    return refused(
      id,
      INVALID_REQUEST,
      'Invalid Request: jsonrpc must be "2.0", method a string, and a request id a string or integer',
    );
  }

  if (!request) return Era.Modern();

  if (Option.isNone(claim)) {
    return refused(id, INVALID_PARAMS, `Invalid params: params._meta lacks "${VERSION_KEY}"`);
  }

  if (Option.isNone(header)) {
    return refused(
      id,
      HEADER_MISMATCH,
      "Header mismatch: the MCP-Protocol-Version header is required",
    );
  }

  if (!Option.contains(claim, header.value)) {
    return refused(
      id,
      HEADER_MISMATCH,
      `Header mismatch: MCP-Protocol-Version header value '${header.value}' does not match params._meta["${VERSION_KEY}"]`,
    );
  }

  if (header.value !== MODERN_VERSION) {
    return refused(id, UNSUPPORTED_VERSION, "Unsupported protocol version", {
      supported: [...SUPPORTED_VERSIONS],
      requested: header.value,
    });
  }

  if (!Option.exists(Record.get(meta, CLIENT_CAPABILITIES_KEY), Predicate.isObject)) {
    return refused(
      id,
      INVALID_PARAMS,
      `Invalid params: params._meta lacks "${CLIENT_CAPABILITIES_KEY}", an object`,
    );
  }

  return Option.match(mirrored(headers, method.value, params), {
    onNone: () => Era.Modern(),
    onSome: (reason) => refused(id, HEADER_MISMATCH, `Header mismatch: ${reason}`),
  });
};

/** The HTTP status of a modern answer: an unknown method is 404, as the HTTP binding requires. */
export const statusOf = (answer: Answer) => (answer.error?.code === METHOD_NOT_FOUND ? 404 : 200);

/** What `server/discover` describes besides the versions: the endpoint's capabilities and identity. */
interface Discovery {
  readonly capabilities: object;
  readonly instructions: string;
  readonly serverInfo: Schema.Json;
}

const Call = Schema.Struct({ id: RequestId, method: Schema.String });

/**
 * A modern request's answer: `server/discover` here; every other allowed method from `legacy`, the
 * endpoint's own answer without a session, completed with `resultType`, caching hints where the
 * revision requires them and the server's identity in `_meta`; any other method -32601.
 */
export const answerModern =
  (discovery: Discovery) =>
  <E, R>(
    body: Schema.Json,
    legacy: Effect.Effect<Option.Option<Answer>, E, R>,
  ): Effect.Effect<Option.Option<Answer>, E, R> => {
    const call = Schema.decodeUnknownOption(Call)(body);

    // A notification, or a malformed call, gets what it always got.
    if (Option.isNone(call)) return legacy;

    const { id, method } = call.value;

    const complete = (answer: Answer): Answer => {
      if (answer.error !== undefined) {
        return answer.error.code === OLD_RESOURCE_NOT_FOUND
          ? { ...answer, error: { ...answer.error, code: INVALID_PARAMS } }
          : answer;
      }

      // As answered, never re-decoded: a tool's structured content stays exactly what it was.
      const result = Predicate.isObject(answer.result) ? answer.result : {};
      const ownMeta = Predicate.isObject(result["_meta"]) ? result["_meta"] : {};
      const hints = MODERN_METHODS[method] === true ? { ttlMs: TTL_MS, cacheScope: "public" } : {};

      const meta = { ...ownMeta, [SERVER_INFO_KEY]: discovery.serverInfo };

      return { ...answer, result: { resultType: "complete", ...hints, ...result, _meta: meta } };
    };

    if (method === "server/discover") {
      const result = {
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: discovery.capabilities,
        instructions: discovery.instructions,
      };

      return Effect.succeedSome(complete({ jsonrpc: "2.0", id, result }));
    }

    if (!Record.has(MODERN_METHODS, method)) {
      const error = { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` };

      return Effect.succeedSome<Answer>({ jsonrpc: "2.0", id, error });
    }

    return Effect.map(legacy, Option.map(complete));
  };
