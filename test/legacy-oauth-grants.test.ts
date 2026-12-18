import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Context, Effect, Layer, Option } from "effect";
import * as Arr from "effect/Array";
import { durableObjectDatabaseLayer } from "../src/cloudflare/durableObjectSql.ts";
import { Database } from "../src/core/db.ts";
import { recordEvent } from "../src/core/eventLog.ts";
import { durableObjectStorage } from "./fixtures/memory.ts";

/** Better Auth ids are 32 alphanumeric characters; the retired OAuth server's were `grt_…`. */
const SHADOW_GRANT = "b7Qk2mVxN4pL9sRt6YwZ1cHa3eFg5jKd";

const LEGACY_GRANT = "grt_legacyGrant01";

const subscribe = (principal: string, id: string) =>
  `INSERT INTO event_subscriptions (id, principal_id, name, arguments_json, callback_url, secret, created_at, updated_at)
   VALUES ('${id}', '${principal}', 'device.paired', '{}', 'https://hooks.example/${id}', 'whsec', 1, 1)`;

describe("grants of the retired OAuth server", () => {
  it("are revoked when a database from before is opened, so their event subscriptions deliver nothing", () =>
    Effect.gen(function* () {
      const storage = durableObjectStorage();

      /** Opens the same storage again, as a Space does after a restart, running any migration due. */
      const open = Effect.map(Layer.build(durableObjectDatabaseLayer(storage)), (context) =>
        Context.get(context, Database),
      );

      // A database as it was before: one legacy grant and one Better Auth shadow grant, both live,
      // each with an event subscription.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* open;

          Arr.forEach([LEGACY_GRANT, SHADOW_GRANT], (id) => {
            db.run(
              "INSERT INTO oauth_grants (id, client_id, client_name, scope, resource, created_at) VALUES (?, 'client', 'Client', 'manual', 'https://manual.example/mcp', 1)",
              id,
            );
          });

          db.exec(subscribe(LEGACY_GRANT, "sub_legacy"));
          db.exec(subscribe(SHADOW_GRANT, "sub_shadow"));
          db.run("DELETE FROM schema_version WHERE version = 9");
        }),
      );

      const after = yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* open;

          recordEvent(db, 2, {
            name: "device.paired",
            sessionId: Option.none(),
            documentId: Option.none(),
            data: { deviceId: "dev_1", pairedDeviceCount: 1 },
          });

          const revoked = db.all<{ readonly id: string; readonly revoked: number }>(
            "SELECT id, revoked_at IS NOT NULL AS revoked FROM oauth_grants ORDER BY id",
          );

          const deliveries = db.all<{ readonly subscription_id: string }>(
            "SELECT subscription_id FROM event_deliveries ORDER BY subscription_id",
          );

          return { revoked, deliveries };
        }),
      );

      assert.deepEqual(
        Arr.map(after.revoked, ({ id, revoked }) => [id, Number(revoked)]),
        [
          [SHADOW_GRANT, 0],
          [LEGACY_GRANT, 1],
        ],
      );
      assert.deepEqual(
        Arr.map(after.deliveries, ({ subscription_id }) => subscription_id),
        ["sub_shadow"],
      );
    }).pipe(Effect.runPromise));
});
