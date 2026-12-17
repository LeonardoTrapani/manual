import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import {
  createWorkspaceWithMockGoogle,
  openBrowserJar,
  signInWithMockGoogle,
} from "../fixtures/browser.ts";
import { run, runningStack, stateDirectory, withAuthD1 } from "../fixtures/stack.ts";

describe("Google identity is the account id, never the email", () => {
  it("refuses a reassigned email under another Google account id instead of handing over the workspace", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const url = yield* runningStack(dir);

        const ownerJar = yield* openBrowserJar;
        const owner = yield* createWorkspaceWithMockGoogle(url, ownerJar, "Alice");

        // Same address, new Google `sub`: the address was given to someone else.
        const newcomerJar = yield* openBrowserJar;
        const newcomer = yield* signInWithMockGoogle(url, newcomerJar, "Alice#reassigned");

        assert.equal(newcomer.callbackStatus, 302);
        assert.ok(
          Str.includes("account_not_linked")(Option.getOrElse(newcomer.callbackLocation, () => "")),
          `expected an account_not_linked error, got ${Option.getOrElse(newcomer.callbackLocation, () => "no location")}`,
        );

        const session = yield* newcomerJar.send(`${url}/api/auth/get-session`, { mode: "cors" });

        assert.equal(Str.trim(session.body), "null", "the newcomer must get no session");

        const home = yield* newcomerJar.send(`${url}/`);

        assert.ok(
          !Str.includes(owner.spaceId)(home.body),
          "the newcomer must not see the workspace",
        );

        const rows = yield* withAuthD1(dir, (db) => ({
          users: Number(db.prepare("SELECT COUNT(*) AS n FROM user").get()?.n ?? -1),
          accounts: Number(db.prepare("SELECT COUNT(*) AS n FROM account").get()?.n ?? -1),
          sessions: Number(db.prepare("SELECT COUNT(*) AS n FROM session").get()?.n ?? -1),
          subs: Arr.map(
            db.prepare("SELECT accountId FROM account ORDER BY accountId").all(),
            (row) => String(row.accountId),
          ),
        }));

        assert.deepEqual(rows, {
          users: 1,
          accounts: 1,
          sessions: 1,
          subs: ["google-sub-alice"],
        });

        // The real owner still signs in to the same workspace.
        const againJar = yield* openBrowserJar;
        const again = yield* createWorkspaceWithMockGoogle(url, againJar, "Alice");

        assert.equal(again.spaceId, owner.spaceId);
      }),
    ));
});
