// The object store of a Worker host: images (lasso, page context, renders) go to R2, since a Durable
// Object's SQLite keeps values far below the 10 MiB the device protocol allows per image. Which
// object belongs to which row is decided in r2Blobs.ts; here are only the bucket's own failures.

import { Context, Duration, Effect, Layer, Option, Predicate, Schedule } from "effect";

import { AppError } from "../core/errors.ts";
import { LIMITS } from "../protocol/device.ts";

/** R2 reports a missing object (or a refused conditional put) as null. */
type R2Missing = null;

/** The part of an R2 bucket binding Manual uses. */
export interface R2BucketLike {
  put: (
    key: string,
    value: Uint8Array,
    options: {
      readonly httpMetadata: { readonly contentType: string };
      /** R2 refuses the object when its bytes do not have this digest. */
      readonly sha256: string;
    },
  ) => Promise<{ readonly key: string } | R2Missing>;
  get: (key: string) => Promise<R2ObjectLike | R2Missing>;
  /** Whether the object is there, without its body. */
  head: (key: string) => Promise<object | R2Missing>;
  /** Deletes every key, those already gone included. */
  delete: (keys: Array<string>) => Promise<void>;
}

interface R2ObjectLike {
  readonly httpMetadata?: { readonly contentType?: string };
  arrayBuffer: () => Promise<ArrayBuffer>;
}

interface ObjectBody {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

/**
 * R2 fails now and then under load. Every operation here is safe to repeat (one key, one value), so
 * a short blip never reaches the tablet; a longer outage does, as a 503 it retries on its own.
 */
const RETRY = Schedule.exponential(Duration.millis(50), 3).pipe(
  Schedule.jittered,
  Schedule.upTo({ times: 2 }),
);

const tooLarge = (bytes: number) =>
  new AppError({
    status: 413,
    code: "image_too_large",
    message: `A blob of ${bytes} bytes exceeds ${LIMITS.imageBytes} bytes`,
  });

const unavailable = (cause: unknown) =>
  new AppError({
    status: 503,
    code: "blob_store_unavailable",
    message: "Blob store failed",
    cause,
  });

const notStored = (key: string) =>
  new AppError({
    status: 503,
    code: "blob_store_unavailable",
    message: `Blob store did not write ${key}`,
  });

export class BlobStore extends Context.Service<
  BlobStore,
  {
    readonly put: (
      key: string,
      object: ObjectBody & { readonly sha256: string },
    ) => Effect.Effect<void, AppError>;
    readonly get: (key: string) => Effect.Effect<Option.Option<ObjectBody>, AppError>;
    readonly exists: (key: string) => Effect.Effect<boolean, AppError>;
    readonly remove: (keys: ReadonlyArray<string>) => Effect.Effect<void, AppError>;
  }
>()("manual/cloudflare/blobStore") {
  /** Blobs in `bucket`, each at most the protocol's image limit. */
  static readonly make = (bucket: R2BucketLike) =>
    Effect.sync(() => {
      const write = (key: string, object: ObjectBody & { readonly sha256: string }) =>
        Effect.tryPromise({
          try: () =>
            bucket.put(key, object.bytes, {
              httpMetadata: { contentType: object.mime },
              sha256: object.sha256,
            }),
          catch: unavailable,
        }).pipe(
          // R2 resolves with null when it did not write the object: never report that as stored.
          Effect.filterOrFail(Predicate.isNotNull, () => notStored(key)),
          Effect.retry(RETRY),
          Effect.asVoid,
        );

      const put = Effect.fn("BlobStore.put")(
        (key: string, object: ObjectBody & { readonly sha256: string }) =>
          object.bytes.byteLength > LIMITS.imageBytes
            ? Effect.fail(tooLarge(object.bytes.byteLength))
            : write(key, object),
      );

      const read = (key: string) =>
        Effect.gen(function* () {
          const found = yield* Effect.tryPromise({
            try: () => bucket.get(key),
            catch: unavailable,
          });

          const object = Option.fromNullOr(found);

          if (Option.isNone(object)) return Option.none<ObjectBody>();

          const buffer = yield* Effect.tryPromise({
            try: () => object.value.arrayBuffer(),
            catch: unavailable,
          });

          const mime = object.value.httpMetadata?.contentType ?? "application/octet-stream";

          return Option.some<ObjectBody>({ bytes: new Uint8Array(buffer), mime });
        });

      const get = Effect.fn("BlobStore.get")((key: string) => Effect.retry(read(key), RETRY));

      const exists = Effect.fn("BlobStore.exists")((key: string) =>
        Effect.tryPromise({ try: () => bucket.head(key), catch: unavailable }).pipe(
          Effect.map(Predicate.isNotNull),
          Effect.retry(RETRY),
        ),
      );

      const remove = Effect.fn("BlobStore.remove")((keys: ReadonlyArray<string>) =>
        Effect.tryPromise({ try: () => bucket.delete([...keys]), catch: unavailable }).pipe(
          Effect.retry(RETRY),
        ),
      );

      return { put, get, exists, remove };
    });

  static readonly layer = (bucket: R2BucketLike) => Layer.effect(this, this.make(bucket));
}
