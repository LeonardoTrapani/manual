import { Option } from "effect";
import * as Arr from "effect/Array";

import { sha256 } from "../../src/core/ids.ts";
import type { R2BucketLike } from "../../src/cloudflare/blobStore.ts";
import type { AlarmLike } from "../../src/cloudflare/r2Blobs.ts";

interface MemoryObject {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

type Operation = "put" | "get" | "head" | "delete";

/**
 * An R2-shaped bucket in memory. `failNext` makes calls of an operation fail before they do
 * anything: the next ones, or those that follow `after` successful ones; `calls` counts every
 * attempt. Like R2, it refuses bytes that do not match the digest.
 */
export const memoryBucket = () => {
  const objects = new Map<string, MemoryObject>();
  const failures = new Map<Operation, { readonly after: number; readonly times: number }>();
  const calls = { put: 0, get: 0, head: 0, delete: 0 };

  const answer = <A>(operation: Operation, run: () => A): Promise<A> => {
    const { after, times } = failures.get(operation) ?? { after: 0, times: 0 };

    calls[operation] += 1;

    if (after > 0) failures.set(operation, { after: after - 1, times });

    if (after === 0 && times > 0) {
      failures.set(operation, { after, times: times - 1 });

      return Promise.reject(new Error(`R2 ${operation} failed (synthetic)`));
    }

    return Promise.resolve(run());
  };

  const binding: R2BucketLike = {
    put: (key, value, options) =>
      answer("put", () => {
        if (sha256(value) !== options.sha256) throw new Error("R2: the digest does not match");

        objects.set(key, { bytes: value, contentType: options.httpMetadata.contentType });

        return { key };
      }),
    get: (key) =>
      answer("get", () => {
        const found = objects.get(key);

        return found === undefined
          ? null
          : {
              httpMetadata: { contentType: found.contentType },
              arrayBuffer: () => Promise.resolve(new Uint8Array(found.bytes).buffer),
            };
      }),
    head: (key) => answer("head", () => (objects.has(key) ? {} : null)),
    delete: (keys) =>
      answer("delete", () => {
        for (const key of keys) objects.delete(key);
      }),
  };

  return {
    objects,
    calls,
    binding,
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
