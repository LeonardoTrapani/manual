// The blob port for a Worker host: images (lasso, page context, renders) go to R2, since a Durable
// Object's SQLite keeps values far below the 10 MiB the device protocol allows per image.

import { Context, Effect, Layer, Option } from "effect";

import { AppError } from "../core/errors.ts";
import { LIMITS } from "../protocol/device.ts";

/** R2 reports a missing object (or a refused conditional put) as null. */
type R2Missing = null;

/** The part of an R2 bucket binding Manual uses. */
export interface R2BucketLike {
  put: (
    key: string,
    value: Uint8Array,
    options: { readonly httpMetadata: { readonly contentType: string } },
  ) => Promise<{ readonly key: string } | R2Missing>;
  get: (key: string) => Promise<R2ObjectLike | R2Missing>;
}

interface R2ObjectLike {
  readonly httpMetadata?: { readonly contentType?: string };
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export interface StoredBlob {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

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
    readonly put: (key: string, blob: StoredBlob) => Effect.Effect<void, AppError>;
    readonly get: (key: string) => Effect.Effect<Option.Option<StoredBlob>, AppError>;
  }
>()("manual/cloudflare/blobStore") {
  /** Blobs in `bucket`, each at most the protocol's image limit. */
  static readonly make = (bucket: R2BucketLike) =>
    Effect.sync(() => {
      const put = Effect.fn("BlobStore.put")(function* (key: string, blob: StoredBlob) {
        if (blob.bytes.byteLength > LIMITS.imageBytes)
          return yield* tooLarge(blob.bytes.byteLength);

        const stored = yield* Effect.tryPromise({
          try: () => bucket.put(key, blob.bytes, { httpMetadata: { contentType: blob.mime } }),
          catch: unavailable,
        });

        // R2 resolves with null when it did not write the object: never report that as stored.
        if (Option.isNone(Option.fromNullOr(stored))) return yield* notStored(key);
      });

      const get = Effect.fn("BlobStore.get")(function* (key: string) {
        const found = yield* Effect.tryPromise({ try: () => bucket.get(key), catch: unavailable });
        const object = Option.fromNullOr(found);

        if (Option.isNone(object)) return Option.none<StoredBlob>();

        const buffer = yield* Effect.tryPromise({
          try: () => object.value.arrayBuffer(),
          catch: unavailable,
        });

        const mime = object.value.httpMetadata?.contentType ?? "application/octet-stream";

        return Option.some<StoredBlob>({ bytes: new Uint8Array(buffer), mime });
      });

      return { put, get };
    });

  static readonly layer = (bucket: R2BucketLike) => Layer.effect(this, this.make(bucket));
}
