// What the HTTP surfaces share (the service in handler.ts, the gateway in apps/cloud): bounded bodies,
// JSON answers and one error shape.

import { Cause, Clock, Effect, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { AppError, toAppError } from "../core/errors.ts";
import { jsonText, parseJson } from "../core/json.ts";

export const NOSNIFF = { "X-Content-Type-Options": "nosniff" } as const;

const BEARER = /^Bearer\s+(\S+)$/iu;

export const failWith = (status: number, code: string, message: string) =>
  Effect.fail(new AppError({ status, code, message }));

export const jsonResponse = <A>(value: A, status = 200) =>
  Effect.map(
    jsonText(value),
    (text) =>
      new Response(text, {
        status,
        headers: {
          ...NOSNIFF,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }),
  );

export const emptyResponse = (status: number) =>
  new Response(undefined, { status, headers: { ...NOSNIFF, "Content-Length": "0" } });

const tooLarge = (limit: number) =>
  new AppError({ status: 413, code: "payload_too_large", message: `Body exceeds ${limit} bytes` });

export const unreadable = (cause: unknown) =>
  new AppError({ status: 400, code: "bad_body", message: "Body could not be read", cause });

/**
 * What is read and dropped of a body's rest before an early answer goes. A body cancelled while its
 * sender is still writing makes workerd reset the connection, and the sender then sees the reset
 * instead of the answer. Past these bounds the body is cancelled anyway: it is not worth reading.
 */
const DRAIN_BYTES = 16 * 1024 * 1024;

/** How long a body's rest may hold an answer, its cancel included. */
const DRAIN_MILLIS = 5000;

/** Reads and drops what is left of a body, up to `budget` bytes. */
const drained = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  budget: number,
): Effect.Effect<void, AppError> =>
  Effect.tryPromise({ try: () => reader.read(), catch: unreadable }).pipe(
    Effect.flatMap((read) =>
      read.done || read.value.byteLength >= budget
        ? Effect.void
        : drained(reader, budget - read.value.byteLength),
    ),
  );

/**
 * Stops reading a body: a bounded rest is drained first, then it is cancelled. The cancel is always
 * asked for, but waited on only until the drain's deadline: a sender whose side never finishes
 * cancelling must not hold the answer.
 */
export const settle = (reader: ReadableStreamDefaultReader<Uint8Array>) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;

    yield* drained(reader, DRAIN_BYTES).pipe(Effect.timeout(DRAIN_MILLIS), Effect.ignore);

    const now = yield* Clock.currentTimeMillis;

    // Asked for as the wait starts, whatever is left of the deadline (none, after a full drain).
    yield* Effect.tryPromise({ try: () => reader.cancel(), catch: unreadable }).pipe(
      Effect.timeout(Math.max(0, started + DRAIN_MILLIS - now)),
      Effect.ignore,
    );
  }).pipe(Effect.ignore);

/** Stops reading a body no one has a reader of, judged when it runs: by then one may have taken it. */
const release = (body: ReadableStream<Uint8Array>) =>
  Effect.suspend(() => {
    if (body.locked) return Effect.void;

    const reader = body.getReader();

    return settle(reader).pipe(Effect.ensuring(Effect.sync(() => reader.releaseLock())));
  });

/** Releases a body no one read, as when the request was refused before needing it. */
export const releaseUnread = (request: Request) =>
  Effect.suspend(() =>
    Option.fromNullOr(request.body).pipe(
      Option.filter(() => !request.bodyUsed),
      Option.match({ onNone: () => Effect.void, onSome: release }),
    ),
  );

/** What was read so far: the first `size` bytes of `buffer`, which may have room to spare. */
interface Collected {
  readonly buffer: Uint8Array;
  readonly size: number;
}

/**
 * `sofar` followed by `chunk`, within `limit`. The room at least doubles when it runs out, so a
 * body costs time and memory in proportion to its size, however small its chunks are.
 */
const extend = (sofar: Collected, chunk: Uint8Array, limit: number): Collected => {
  const size = sofar.size + chunk.byteLength;

  if (size <= sofar.buffer.byteLength) {
    sofar.buffer.set(chunk, sofar.size);

    return { buffer: sofar.buffer, size };
  }

  const buffer = new Uint8Array(Math.min(limit, Math.max(size, 2 * sofar.buffer.byteLength)));

  buffer.set(sofar.buffer.subarray(0, sofar.size));
  buffer.set(chunk, sofar.size);

  return { buffer, size };
};

/** Reads the stream to its end, giving up (and releasing it) as soon as it exceeds `limit`. */
const collect = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  sofar: Collected,
): Effect.Effect<Uint8Array, AppError> =>
  Effect.tryPromise({
    try: () => reader.read(),
    catch: unreadable,
  }).pipe(
    Effect.flatMap((next) => {
      if (next.done) return Effect.succeed(sofar.buffer.subarray(0, sofar.size));

      if (sofar.size + next.value.byteLength > limit) {
        return Effect.andThen(settle(reader), Effect.fail(tooLarge(limit)));
      }

      return collect(reader, limit, extend(sofar, next.value, limit));
    }),
  );

/** The request body, at most `limit` bytes (413 beyond, whether declared or streamed). */
export const readBody = (request: Request, limit: number) => {
  const declared = Option.fromNullOr(request.headers.get("content-length")).pipe(
    Option.map(Number),
    // Only a hint, from the client: one that is no length is as good as none.
    Option.filter((length) => Number.isSafeInteger(length) && length >= 0),
    Option.getOrElse(() => 0),
  );

  return Option.fromNullOr(request.body).pipe(
    Option.match({
      onNone: () => Effect.succeed(new Uint8Array(0)),
      onSome: (body) =>
        declared > limit
          ? Effect.andThen(release(body), Effect.fail(tooLarge(limit)))
          : // Room for what was declared, at once: growing would hold a large body twice.
            collect(body.getReader(), limit, { buffer: new Uint8Array(declared), size: 0 }),
    }),
  );
};

const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

export const readJson = (request: Request, limit: number) =>
  Effect.flatMap(readBody(request, limit), (bytes) => parseJson(textOf(bytes)));

export const bearerToken = (request: Request) =>
  Option.fromNullOr(request.headers.get("authorization")).pipe(
    Option.flatMap(Str.match(BEARER)),
    Option.flatMap((match) => Arr.get(match, 1)),
  );

/** Where file links live: everything after it in a path is a live secret. */
export const FILES_PATH = "/v1/files/";

/**
 * What a log may say about a request's URL: its path, without the query, and with a file link's
 * token hidden. Credentials travel in headers and bodies, which are never logged.
 */
const loggedPath = (url: string) => {
  const { pathname } = new URL(url);

  return Str.startsWith(FILES_PATH)(pathname) ? `${FILES_PATH}[token]` : pathname;
};

export const errorResponse = (cause: Cause.Cause<AppError>, request: Request) => {
  const error = cause.pipe(Cause.squash, toAppError);
  const internal = error.status >= 500;

  const logged = internal
    ? Effect.logError("manual: request failed", request.method, loggedPath(request.url), cause)
    : Effect.void;

  const body = {
    error: {
      code: error.code,
      message: error.message,
      details: internal ? undefined : error.details,
    },
  };

  return logged.pipe(
    Effect.andThen(jsonResponse(body, error.status)),
    Effect.orElseSucceed(() => emptyResponse(500)),
  );
};
