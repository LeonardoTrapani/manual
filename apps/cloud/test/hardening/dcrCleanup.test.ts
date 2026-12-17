import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Order, Schema } from "effect";
import * as Arr from "effect/Array";

import { connectAgent, dcrRegister, fireAuthCleanup } from "../fixtures/agents.ts";
import { createWorkspaceWithMockGoogle, openBrowserJar } from "../fixtures/browser.ts";
import { run, runningStack, stateDirectory, withAuthD1 } from "../fixtures/stack.ts";

const RegisteredClient = Schema.Struct({ client_id: Schema.String });

describe("Stale dynamic registrations", () => {
  it("are pruned on the Gateway's schedule, signed-in or not, while consented clients stay", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const url = yield* runningStack(dir, { env: { MANUAL_DCR_CLEANUP_TTL_MS: "60000" } });
        const jar = yield* openBrowserJar;

        yield* createWorkspaceWithMockGoogle(url, jar, "Cleanup Owner");

        const consented = yield* connectAgent(url, jar, "Consented Client", 47401);

        // A registration sent with the owner's session cookie: Better Auth records it as theirs.
        const owned = yield* dcrRegister(url, "Owned Abandoned", "http://127.0.0.1:47402/cb", {
          cookie: jar.cookieHeader(),
          origin: url,
        });

        const anonymous = yield* dcrRegister(
          url,
          "Anonymous Abandoned",
          "http://127.0.0.1:47403/cb",
        );

        assert.equal(owned.status, 201, owned.text);
        assert.equal(anonymous.status, 201, anonymous.text);

        const decode = Schema.decodeEffect(Schema.fromJsonString(RegisteredClient));
        const ownedId = (yield* decode(owned.text)).client_id;
        const anonymousId = (yield* decode(anonymous.text)).client_id;

        const ownedUser = yield* withAuthD1(dir, (db) =>
          db.prepare("SELECT userId FROM oauthClient WHERE clientId = ?").get(ownedId),
        );

        assert.notEqual(ownedUser?.userId ?? null, null, "the signed-in registration has an owner");

        yield* withAuthD1(dir, (db) => {
          db.prepare("UPDATE oauthClient SET createdAt = ?").run("2020-01-01T00:00:00.000Z");
        });

        const clientIds = withAuthD1(dir, (db) =>
          Arr.map(db.prepare("SELECT clientId FROM oauthClient ORDER BY clientId").all(), (row) =>
            String(row.clientId),
          ),
        );

        const before = yield* clientIds;

        assert.deepEqual(
          before,
          Arr.sort([consented.clientId, ownedId, anonymousId], Order.String),
        );

        // No registration arrives: only the schedule runs.
        yield* fireAuthCleanup(url);

        const remaining = yield* clientIds;

        assert.deepEqual(remaining, [consented.clientId]);
      }),
    ));
});
