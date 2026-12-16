// Strict outbound egress policy for MCP Event callbacks (Contract B).
//
// Callbacks go only to exact https origins listed in MANUAL_EVENT_ORIGINS. On top of the allowlist:
// https on port 443 only, no userinfo or fragment, no IP literals or local names, manual redirects
// (refusing every 3xx), bounded timeouts and a small response cap. No environment flag weakens or
// disables these checks; tests inject an alternate WebhookFetch implementation directly.

import { Duration, Effect, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

const EgressReasonSchema = Schema.Literals([
  "invalid_url",
  "insecure_scheme",
  "port_not_allowed",
  "userinfo_not_allowed",
  "fragment_not_allowed",
  "ip_literal_not_allowed",
  "local_host_not_allowed",
  "origin_not_allowed",
  "redirect_not_allowed",
  "timeout",
  "network_error",
  "response_too_large",
]);

export type EgressReason = typeof EgressReasonSchema.Type;

export class EgressError extends Schema.TaggedError<
  EgressError,
  { readonly brand: unique symbol }
>()("EgressError", {
  reason: EgressReasonSchema,
  message: Schema.String,
  status: Schema.optionalKey(Schema.Finite),
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

/** Injectable fetch function; production passes Effect's default `FetchHttpClient.Fetch`. */
export type WebhookFetch = (url: string, init: RequestInit) => Promise<Response>;

const MAX_URL_LENGTH = 2048;

const CONTROL_OR_SPACE = /[\u0000-\u001f\u007f\s]/u;

const IPV4_LITERAL = /^\d+\.\d+\.\d+\.\d+$/u;

const ALL_DIGITS = /^\d+$/u;

const LOCAL_SUFFIXES: ReadonlyArray<string> = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
  ".private",
];

const authorityOf = (rawUrl: string): Option.Option<string> =>
  Option.map(Str.indexOf("://")(rawUrl), (afterScheme) => {
    const rest = Str.slice(afterScheme + 3)(rawUrl);

    return Option.match(Str.search(/[/?#]/u)(rest), {
      onNone: () => rest,
      onSome: (slash) => Str.slice(0, slash)(rest),
    });
  });

const isIpLiteral = (hostname: string): boolean => {
  if (Str.startsWith("[")(hostname) || Str.includes(":")(hostname)) return true;

  if (IPV4_LITERAL.test(hostname)) return true;

  const labels = Str.split(".")(hostname);
  const last = Arr.last(labels);

  return Option.exists(last, (label) => ALL_DIGITS.test(label));
};

const isLocalHost = (hostname: string): boolean => {
  if (hostname.length === 0 || Str.endsWith(".")(hostname)) return true;

  if (hostname === "localhost" || !Str.includes(".")(hostname)) return true;

  return Arr.some(LOCAL_SUFFIXES, (suffix) => Str.endsWith(suffix)(hostname));
};

const parseUrl = (raw: string): Option.Option<URL> =>
  Result.getSuccess(Result.try(() => new URL(raw)));

const checkRawAndStructure = (rawUrl: string): Result.Result<URL, EgressReason> => {
  if (rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH || CONTROL_OR_SPACE.test(rawUrl)) {
    return Result.fail("invalid_url");
  }

  // Check raw string so empty `#` fragments and bare `@` userinfo are caught before URL normalization.
  if (Str.includes("#")(rawUrl)) return Result.fail("fragment_not_allowed");

  const parsed = parseUrl(rawUrl);

  if (Option.isNone(parsed)) return Result.fail("invalid_url");

  const url = parsed.value;

  if (url.protocol !== "https:") return Result.fail("insecure_scheme");

  const authority = authorityOf(rawUrl);

  if (
    url.username.length > 0 ||
    url.password.length > 0 ||
    Option.exists(authority, Str.includes("@"))
  ) {
    return Result.fail("userinfo_not_allowed");
  }

  if (url.port.length > 0 || Option.exists(authority, Str.endsWith(":"))) {
    return Result.fail("port_not_allowed");
  }

  const hostname = Str.toLowerCase(url.hostname);

  if (isIpLiteral(hostname)) return Result.fail("ip_literal_not_allowed");

  if (isLocalHost(hostname)) return Result.fail("local_host_not_allowed");

  return Result.succeed(url);
};

/** Validates one origin entry from `MANUAL_EVENT_ORIGINS` and returns its canonical `https://host`. */
const validateAllowedOrigin = (rawOrigin: string): Result.Result<string, EgressReason> => {
  const checked = checkRawAndStructure(rawOrigin);

  if (Result.isFailure(checked)) return Result.fail(checked.failure);

  const url = checked.success;

  if (url.pathname !== "/" || url.search.length > 0 || Str.endsWith("/")(rawOrigin)) {
    return Result.fail("invalid_url");
  }

  return Result.succeed(url.origin);
};

/**
 * Parses `MANUAL_EVENT_ORIGINS` (comma-separated exact https origins). Empty returns an empty set
 * (MCP Events disabled). Any invalid entry fails startup rather than being silently ignored.
 */
export const parseAllowedOrigins = (raw: string): Result.Result<ReadonlySet<string>, string> => {
  if (Str.trim(raw).length === 0) return Result.succeed(new Set<string>());

  const entries = Arr.map(Str.split(",")(raw), Str.trim);
  const origins = new Set<string>();

  for (const entry of entries) {
    if (entry.length === 0) {
      return Result.fail("MANUAL_EVENT_ORIGINS contains an empty entry");
    }

    const valid = validateAllowedOrigin(entry);

    if (Result.isFailure(valid)) {
      return Result.fail(`Invalid origin in MANUAL_EVENT_ORIGINS (${valid.failure})`);
    }

    origins.add(valid.success);
  }

  return Result.succeed(origins);
};

/** Validates a callback URL against all Contract B rules and the explicit allowed-origin list. */
export const validateCallbackUrl = (
  rawUrl: string,
  allowedOrigins: ReadonlySet<string>,
): Result.Result<string, EgressReason> => {
  const checked = checkRawAndStructure(rawUrl);

  if (Result.isFailure(checked)) return Result.fail(checked.failure);

  const url = checked.success;

  if (!allowedOrigins.has(url.origin)) return Result.fail("origin_not_allowed");

  return Result.succeed(url.toString());
};

const reasonMessage = (reason: EgressReason): string => {
  switch (reason) {
    case "invalid_url":
      return "Callback URL is not a valid URL";
    case "insecure_scheme":
      return "Callback URL must use https";
    case "port_not_allowed":
      return "Callback URL must use default HTTPS port 443";
    case "userinfo_not_allowed":
      return "Callback URL must not contain credentials";
    case "fragment_not_allowed":
      return "Callback URL must not contain a fragment";
    case "ip_literal_not_allowed":
      return "Callback URL must not use an IP address";
    case "local_host_not_allowed":
      return "Callback URL must not target a local hostname";
    case "origin_not_allowed":
      return "Callback origin is not in MANUAL_EVENT_ORIGINS";
    case "redirect_not_allowed":
      return "Callback redirects are not allowed";
    case "timeout":
      return "Callback request timed out";
    case "network_error":
      return "Callback request failed";
    case "response_too_large":
      return "Callback response exceeded size limit";
  }
};

const networkError = (cause: unknown) =>
  EgressError.make({
    reason: "network_error",
    message: reasonMessage("network_error"),
    cause,
  });

const cancelSource = (source: { readonly cancel: () => Promise<void> }) =>
  Effect.tryPromise({ try: () => source.cancel(), catch: networkError }).pipe(Effect.ignore);

const cancelBody = (response: Response) =>
  Option.fromNullOr(response.body).pipe(
    Option.match({
      onNone: () => Effect.void,
      onSome: cancelSource,
    }),
  );

const collectChunks = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  chunks: ReadonlyArray<Uint8Array>,
  total: number,
): Effect.Effect<string, EgressError> =>
  Effect.tryPromise({ try: () => reader.read(), catch: networkError }).pipe(
    Effect.flatMap((next) => {
      if (next.done) {
        const merged = new Uint8Array(total);

        Arr.reduce(chunks, 0, (offset, chunk) => {
          merged.set(chunk, offset);

          return offset + chunk.byteLength;
        });

        return Effect.succeed(new TextDecoder().decode(merged));
      }

      const nextTotal = total + next.value.byteLength;

      if (nextTotal > limit) {
        return Effect.andThen(
          cancelSource(reader),
          Effect.fail(
            EgressError.make({
              reason: "response_too_large",
              message: reasonMessage("response_too_large"),
            }),
          ),
        );
      }

      return collectChunks(reader, limit, Arr.append(chunks, next.value), nextTotal);
    }),
  );

const readBoundedText = (response: Response, limit: number): Effect.Effect<string, EgressError> =>
  Option.fromNullOr(response.body).pipe(
    Option.match({
      onNone: () => Effect.succeed(""),
      onSome: (stream) =>
        Effect.acquireUseRelease(
          Effect.sync(() => stream.getReader()),
          (reader) => collectChunks(reader, limit, [], 0),
          (reader) => Effect.sync(() => reader.releaseLock()),
        ),
    }),
  );

export interface WebhookPostRequest {
  readonly url: string;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeout: Duration.Duration;
  readonly maxResponseBytes: number;
  readonly readResponseBody: boolean;
  readonly fetchImpl: WebhookFetch;
}

export interface WebhookPostResponse {
  readonly status: number;
  readonly body: string;
}

/** Sends one signed POST request through the strict egress rules, refusing redirects and capping body size. */
export const postWebhook = Effect.fn("EventEgress.postWebhook")(function* (
  input: WebhookPostRequest,
) {
  const validated = validateCallbackUrl(input.url, input.allowedOrigins);

  if (Result.isFailure(validated)) {
    return yield* EgressError.make({
      reason: validated.failure,
      message: reasonMessage(validated.failure),
    });
  }

  // Called on its own: workerd's fetch refuses to run as a method of another object.
  const { fetchImpl } = input;

  const run = Effect.tryPromise({
    try: (signal) =>
      fetchImpl(validated.success, {
        method: "POST",
        redirect: "manual",
        headers: input.headers,
        body: input.body,
        signal,
      }),
    catch: networkError,
  }).pipe(
    Effect.flatMap((response) => {
      if (response.status >= 300 && response.status < 400) {
        return Effect.andThen(
          cancelBody(response),
          Effect.fail(
            EgressError.make({
              reason: "redirect_not_allowed",
              message: reasonMessage("redirect_not_allowed"),
              status: response.status,
            }),
          ),
        );
      }

      if (!input.readResponseBody) {
        return Effect.as(cancelBody(response), {
          status: response.status,
          body: "",
        } satisfies WebhookPostResponse);
      }

      return Effect.map(
        readBoundedText(response, input.maxResponseBytes),
        (body): WebhookPostResponse => ({ status: response.status, body }),
      );
    }),
  );

  return yield* run.pipe(
    Effect.timeoutOrElse({
      duration: input.timeout,
      orElse: () =>
        Effect.fail(EgressError.make({ reason: "timeout", message: reasonMessage("timeout") })),
    }),
  );
});
