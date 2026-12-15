import { DatabaseSync } from "node:sqlite";
import type { DurableObjectStorageLike } from "../../src/cloudflare/durableObjectSql.ts";
import { stagedBlob, uploadedImage } from "../../src/core/blobs.ts";

const FORBIDDEN = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b/iu;

/** SqlStorage over node:sqlite, refusing what a Durable Object refuses. */
export const durableObjectStorage = (): DurableObjectStorageLike => {
  const raw = new DatabaseSync(":memory:");

  const changes = () => Number(raw.prepare("SELECT changes() AS n").get()?.n ?? 0);

  return {
    sql: {
      exec: (query, ...bindings) => {
        if (FORBIDDEN.test(query)) throw new Error(`Durable Object SQL refuses: ${query}`);

        const statement = raw.prepare(query);

        if (statement.columns().length > 0) {
          const rows = statement.all(...bindings);

          return { toArray: () => rows, rowsWritten: 0 };
        }

        if (bindings.length === 0) raw.exec(query);
        else statement.run(...bindings);

        return { toArray: () => [], rowsWritten: changes() };
      },
    },
    transactionSync: (closure) => {
      raw.exec("BEGIN");

      try {
        const result = closure();

        raw.exec("COMMIT");

        return result;
      } catch (cause) {
        raw.exec("ROLLBACK");
        throw cause;
      }
    },
  };
};

/** A PNG header padded to `size` bytes: the service reads its dimensions, never its pixels. */
export const pngOfSize = (size: number) => {
  const bytes = new Uint8Array(size);

  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  bytes.set([0, 0, 2, 0, 0, 0, 2, 0, 8], 16);

  return bytes;
};

/** `bytes` as a stored image: the store keeps its size and bytes as given. */
export const inlineImage = (bytes: Uint8Array) =>
  stagedBlob(uploadedImage({ bytes, width: 512, height: 512 }), bytes);
