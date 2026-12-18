import type { R2 } from "@alchemy.run/cloudflare";
import { R2Error } from "@alchemy.run/cloudflare/R2/BucketTypes";
import { type BaseRuntimeContext, RuntimeContext } from "alchemy/RuntimeContext";
import { DateTime, Effect, Option, Predicate, Stream } from "effect";
import * as Arr from "effect/Array";

import { sha256 } from "../../src/core/ids.ts";
import type { AlarmLike } from "../../src/cloudflare/r2Blobs.ts";

interface MemoryObject {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

type Operation = "put" | "get" | "head" | "delete";

type PutValue = Parameters<R2.WriteBucketClient["put"]>[1];

/** R2 answers a put it did not write with null. */
type NotWritten = null;

/** A failed R2 call, as Alchemy's client reports one. */
export const r2Failure = (message: string) => new R2Error({ message, cause: new Error(message) });

/**
 * The runtime context Alchemy's bucket client requires of every call. A Durable Object gets the one
 * its event runs in; a test gets this one, which holds nothing.
 */
export const testRuntime: BaseRuntimeContext = {
  Type: "test",
  id: "test",
  env: {},
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
};

/** The bytes of a put, which the test buckets take as a byte view only. */
export const putBytes = (value: PutValue) =>
  ArrayBuffer.isView(value)
    ? Effect.succeed(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
    : Effect.fail(r2Failure("the test bucket takes bytes only"));

/** The content type a put names, if it names one in a record. */
export const putContentType = (options: Option.Option<R2.PutOptions>) =>
  Option.getOrElse(
    Option.flatMap(options, ({ httpMetadata }) =>
      Predicate.hasProperty(httpMetadata, "contentType") &&
      Predicate.isString(httpMetadata.contentType)
        ? Option.some(httpMetadata.contentType)
        : Option.none(),
    ),
    () => "application/octet-stream",
  );

/** Like R2, the put is refused when the bytes do not have the digest it names. */
export const checkDigest = (bytes: Uint8Array, options: Option.Option<R2.PutOptions>) =>
  Option.exists(options, ({ sha256: digest }) => digest !== undefined && digest !== sha256(bytes))
    ? Effect.fail(r2Failure("R2: the digest does not match"))
    : Effect.void;

/** The metadata R2 answers for an object. */
export const objectOf = (key: string, size: number, contentType: string): R2.R2Object => ({
  key,
  version: key,
  size,
  etag: key,
  httpEtag: `"${key}"`,
  checksums: { toJSON: () => ({}) },
  uploaded: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
  httpMetadata: { contentType },
  storageClass: "Standard",
  writeHttpMetadata: () => Effect.void,
});

/** An object with its body, as R2 answers a get. */
export const objectBodyOf = (
  key: string,
  bytes: Uint8Array,
  contentType: string,
): R2.ObjectBody => ({
  ...objectOf(key, bytes.byteLength, contentType),
  body: Stream.make(bytes),
  bodyUsed: false,
  arrayBuffer: () => Effect.succeed(new Uint8Array(bytes).buffer),
  bytes: () => Effect.succeed(new Uint8Array(bytes)),
  text: () => Effect.succeed(new TextDecoder().decode(bytes)),
  json: () => Effect.fail(r2Failure("the test bucket does not parse JSON")),
  blob: () => Effect.fail(r2Failure("the test bucket has no Blob")),
});

/**
 * An R2-shaped bucket in memory, called as Alchemy's client is: every call requires the runtime
 * context. `failNext` makes calls of an operation fail before they do anything: the next ones, or
 * those that follow `after` successful ones; `calls` counts every attempt. Like R2, it refuses bytes
 * that do not match the digest. `refuseNext` makes the next puts answer null without writing, as R2
 * does and Alchemy's client passes on whatever its put's type says; `afterPut` runs after each write.
 */
export const memoryBucket = () => {
  const objects = new Map<string, MemoryObject>();
  const failures = new Map<Operation, { readonly after: number; readonly times: number }>();
  const calls = { put: 0, get: 0, head: 0, delete: 0 };
  const refusals = { put: 0 };
  const hooks = { afterPut: Effect.void };

  const answer = <A>(operation: Operation, run: Effect.Effect<A, R2.R2Error>) =>
    Effect.andThen(
      RuntimeContext,
      Effect.suspend(() => {
        const { after, times } = failures.get(operation) ?? { after: 0, times: 0 };

        calls[operation] += 1;

        if (after > 0) failures.set(operation, { after: after - 1, times });

        if (after === 0 && times > 0) {
          failures.set(operation, { after, times: times - 1 });

          return Effect.fail(r2Failure(`R2 ${operation} failed (synthetic)`));
        }

        return run;
      }),
    );

  // The client's own overloads: a conditional put may answer null, an unconditional one says it
  // cannot, which is what a refused put breaks.
  function put(
    key: string,
    value: PutValue,
    options: R2.PutOptions & { onlyIf: R2.Conditional | Headers },
  ): Effect.Effect<R2.R2Object | NotWritten, R2.R2Error, RuntimeContext>;
  function put(
    key: string,
    value: PutValue,
    options?: R2.PutOptions,
  ): Effect.Effect<R2.R2Object, R2.R2Error, RuntimeContext>;
  function put(key: string, value: PutValue, options?: R2.PutOptions) {
    return answer(
      "put",
      Effect.gen(function* () {
        if (refusals.put > 0) {
          refusals.put -= 1;

          return null;
        }

        const bytes = yield* putBytes(value);
        const contentType = putContentType(Option.fromUndefinedOr(options));

        yield* checkDigest(bytes, Option.fromUndefinedOr(options));
        objects.set(key, { bytes, contentType });
        yield* hooks.afterPut;

        return objectOf(key, bytes.byteLength, contentType);
      }),
    );
  }

  const binding = {
    put,
    get: (key: string) =>
      answer(
        "get",
        Effect.sync(() =>
          Option.getOrNull(
            Option.map(Option.fromUndefinedOr(objects.get(key)), ({ bytes, contentType }) =>
              objectBodyOf(key, bytes, contentType),
            ),
          ),
        ),
      ),
    head: (key: string) =>
      answer(
        "head",
        Effect.sync(() =>
          Option.getOrNull(
            Option.map(Option.fromUndefinedOr(objects.get(key)), ({ bytes, contentType }) =>
              objectOf(key, bytes.byteLength, contentType),
            ),
          ),
        ),
      ),
    delete: (keys: string | Array<string>) =>
      answer(
        "delete",
        Effect.sync(() => {
          for (const key of Arr.ensure(keys)) objects.delete(key);
        }),
      ),
  };

  return {
    objects,
    calls,
    binding,
    hooks,
    refuseNext: (times: number) => {
      refusals.put = times;
    },
    failNext: (operation: Operation, times: number, { after = 0 }: { after?: number } = {}) =>
      failures.set(operation, { after, times }),
  };
};

/** A Durable Object's alarm: the time it is set to, if any. */
export const memoryAlarm = (): AlarmLike => {
  const times = new Set<number>();

  return {
    getAlarm: () => Promise.resolve(Option.getOrNull(Arr.head(Arr.fromIterable(times)))),
    setAlarm: (at) => {
      times.clear();
      times.add(at);

      return Promise.resolve();
    },
  };
};
