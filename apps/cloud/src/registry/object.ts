// The list of spaces. Keeps workspace ids unique across operator-created and Google-signed-up
// workspaces. Existing legacy tables (`invites`, `webauthn_challenges`) are never dropped.

import * as Cloudflare from "@alchemy.run/cloudflare";
import { Clock, Effect, Schema } from "effect";
import { AppError, attempt } from "manual/src/core/errors.ts";

import { SpaceId } from "../spaceId.ts";
import { Registry } from "./contract.ts";

const SpaceRows = Schema.Array(
  Schema.Struct({ id: SpaceId, label: Schema.String, createdAt: Schema.Finite }),
);

const unreadable = (cause: unknown) =>
  new AppError({ status: 500, code: "internal", message: "Internal error", cause });

export default Registry.make(
  Effect.map(Cloudflare.DurableObjectState, (state) =>
    Effect.gen(function* () {
      const { storage } = state.raw;
      const { sql } = storage;

      yield* Effect.orDie(
        attempt(() => {
          sql.exec(
            "CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL)",
          );
        }),
      );

      return {
        add: Effect.fn("Registry.add")(function* (id: SpaceId, label: string) {
          const now = yield* Clock.currentTimeMillis;

          return yield* attempt(() =>
            storage.transactionSync(() => {
              const added = sql
                .exec(
                  "INSERT INTO spaces (id, label, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id",
                  id,
                  label,
                  now,
                )
                .toArray();

              return added.length > 0;
            }),
          );
        }),
        rename: Effect.fn("Registry.rename")(function* (id: SpaceId, label: string) {
          const renamed = yield* attempt(() =>
            sql.exec("UPDATE spaces SET label = ? WHERE id = ? RETURNING id", label, id).toArray(),
          );

          return renamed.length > 0;
        }),
        remove: Effect.fn("Registry.remove")(function* (id: SpaceId) {
          const removed = yield* attempt(() =>
            sql.exec("DELETE FROM spaces WHERE id = ? RETURNING id", id).toArray(),
          );

          return removed.length > 0;
        }),
        list: Effect.fn("Registry.list")(function* () {
          const rows = yield* attempt(() =>
            sql
              .exec('SELECT id, label, created_at AS "createdAt" FROM spaces ORDER BY created_at')
              .toArray(),
          );

          return yield* Effect.mapError(Schema.decodeUnknownEffect(SpaceRows)(rows), unreadable);
        }),
      };
    }),
  ),
);
