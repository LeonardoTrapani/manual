// Modern MCP (protocol revision 2026-07-28) next to the legacy handshake (2025-03-26 to 2025-11-25).
// A modern request names its version in `params._meta` and the MCP-Protocol-Version header, needs no
// `initialize` and never has a session: the endpoint answers it statelessly, with the methods it
// already serves and the fields that revision adds to their results. Events (the inbox, its
// subscription, the GET stream, events/*) stay legacy-only. A request without a modern version is
// legacy and served exactly as before. Spec: modelcontextprotocol.io/specification/2026-07-28
// (basic/lifecycle, server/discover, basic/transports/streamable-http, server/utilities/caching).

import { Data, Effect, Option, Predicate, Schema } from "effect";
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

/** Versions are dates: one before the first modern revision is a handshake (legacy) version. */
const DATED = /^\d{4}-\d{2}-\d{2}$/u;

const isLegacyVersion = (version: Schema.Json) =>
  Predicate.isString(version) && DATED.test(version) && version < MODERN_VERSION;

const isModernVersion = (version: string) => DATED.test(version) && version >= MODERN_VERSION;

const RequestId = Schema.Union([Schema.String, Schema.Finite, Schema.Null]);

/** A JSON-RPC response, as src/mcp/server.ts answers. */
interface Answer {
  readonly jsonrpc: "2.0";
  readonly id: typeof RequestId.Type;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: Schema.Json };
}

/** How the HTTP binding takes a request: as before, modern, or refused before any method runs. */
type Era = Data.TaggedEnum<{
  Legacy: {};
  Modern: {};
  Refused: { readonly status: 400; readonly answer: Answer };
}>;

export const Era = Data.taggedEnum<Era>();

type Fields = Readonly<Record<string, Schema.Json>>;

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));

const fieldsOf = (value: Option.Option<Schema.Json>): Fields =>
  Option.getOrElse(Option.flatMap(value, decodeFields), () => ({}));

const idOf = (body: Fields) =>
  Option.getOrNull(Option.flatMap(Record.get(body, "id"), Schema.decodeUnknownOption(RequestId)));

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

const refused = (
  id: typeof RequestId.Type,
  code: number,
  message: string,
  data?: Schema.Json,
): Era =>
  Era.Refused({
    status: 400,
    answer: {
      jsonrpc: "2.0",
      id,
      error: data === undefined ? { code, message } : { code, message, data },
    },
  });

/** The standard request headers that must mirror the body (Mcp-Method, and Mcp-Name if it applies). */
const mirrored = (headers: Headers, body: Fields, params: Fields): Option.Option<string> => {
  const method = Option.getOrNull(Record.get(body, "method"));
  const sentMethod = headers.get("mcp-method");

  if (sentMethod === null) return Option.some("the Mcp-Method header is required");

  if (sentMethod !== method) {
    return Option.some(`Mcp-Method header value '${sentMethod}' does not match the body's method`);
  }

  const field = Option.flatMap(Option.liftPredicate(method, Predicate.isString), (name) =>
    Record.get(NAME_SOURCE, name),
  );

  if (Option.isNone(field)) return Option.none();

  const value = Option.filter(Record.get(params, field.value), Predicate.isString);
  const sent = Option.map(Option.fromNullOr(headers.get("mcp-name")), headerText);

  return Option.match(sent, {
    onNone: () => Option.map(value, () => `the Mcp-Name header is required for ${sentMethod}`),
    onSome: (text) =>
      Option.isSome(value) && Option.contains(text, value.value)
        ? Option.none()
        : Option.some(`Mcp-Name header does not match params.${field.value}`),
  });
};

/**
 * The era of an HTTP request to /mcp, from its headers and JSON body. Modern when `params._meta`
 * names a version that is not a legacy one, or the MCP-Protocol-Version header names a modern one;
 * then the header and `_meta` must agree (-32020), the version must be served (-32022), and a
 * request's Mcp-Method and Mcp-Name must mirror its body (-32020). All three refusals are HTTP 400.
 */
export const eraOf = (headers: Headers, json: Schema.Json): Era => {
  const body = fieldsOf(Option.some(json));
  const params = fieldsOf(Record.get(body, "params"));
  const claim = Record.get(fieldsOf(Record.get(params, "_meta")), VERSION_KEY);
  const header = Option.fromNullOr(headers.get("mcp-protocol-version"));

  const modern =
    Option.exists(claim, (version) => !isLegacyVersion(version)) ||
    Option.exists(header, isModernVersion);

  if (!modern) return Era.Legacy();

  const id = idOf(body);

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

  // A notification carries no header requirements in 2026-07-28; it is accepted (202) as before.
  if (!Record.has(body, "id")) return Era.Modern();

  return Option.match(mirrored(headers, body, params), {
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
