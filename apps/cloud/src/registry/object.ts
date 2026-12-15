// The list of spaces, in one Durable Object: it makes space ids unique and lets the operator see
// them. Only the operator's routes use it, never a device or an agent.

import * as Cloudflare from "@alchemy.run/cloudflare";
import { Clock, Effect, Schema } from "effect";
import { AppError, attempt } from "manual/src/core/errors.ts";

import { SpaceId } from "../spaceId.ts";
import { Registry } from "./contract.ts";

const Rows = Schema.Array(
  Schema.Struct({ id: SpaceId, label: Schema.String, createdAt: Schema.Finite }),
);

const unreadable = (cause: unknown) =>
  new AppError({ status: 500, code: "internal", message: "Internal error", cause });

export default Registry.make(
  Effect.map(Cloudflare.DurableObjectState, (state) =>
    Effect.gen(function* () {
      const { sql } = state.raw.storage;

      yield* Effect.orDie(
        attempt(() =>
          sql.exec(
            "CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL)",
          ),
        ),
      );

      return {
        add: Effect.fn("Registry.add")(function* (id: SpaceId, label: string) {
          const now = yield* Clock.currentTimeMillis;

          const added = yield* attempt(() =>
            sql
              .exec(
                "INSERT INTO spaces (id, label, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id",
                id,
                label,
                now,
              )
              .toArray(),
          );

          return added.length > 0;
        }),
        rename: Effect.fn("Registry.rename")(function* (id: SpaceId, label: string) {
          const renamed = yield* attempt(() =>
            sql.exec("UPDATE spaces SET label = ? WHERE id = ? RETURNING id", label, id).toArray(),
          );

          return renamed.length > 0;
        }),
        list: Effect.fn("Registry.list")(function* () {
          const rows = yield* attempt(() =>
            sql
              .exec('SELECT id, label, created_at AS "createdAt" FROM spaces ORDER BY created_at')
              .toArray(),
          );

          return yield* Effect.mapError(Schema.decodeUnknownEffect(Rows)(rows), unreadable);
        }),
      };
    }),
  ),
);
