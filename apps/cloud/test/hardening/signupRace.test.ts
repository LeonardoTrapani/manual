import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { fireAuthCleanup } from "../fixtures/agents.ts";
import { openBrowserJar, startMockGoogleSignIn } from "../fixtures/browser.ts";
import { run, runningStack, stateDirectory, withAuthD1 } from "../fixtures/stack.ts";

const RACERS = ["Racer One", "Racer Two", "Racer Three", "Racer Four"];

describe("The sign-up cap under concurrent Google callbacks", () => {
  it("lets exactly one of several simultaneous sign-ups through a cap of 1, leaving nothing of the others", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const url = yield* runningStack(dir, { env: { MANUAL_MAX_SIGNUPS: "1" } });

        const started = yield* Effect.forEach(
          RACERS,
          (name) =>
            Effect.gen(function* () {
              const jar = yield* openBrowserJar;
              const { callbackUrl } = yield* startMockGoogleSignIn(url, jar, name);

              return { jar, callbackUrl };
            }),
          { concurrency: 1 },
        );

        const callbacks = yield* Effect.forEach(
          started,
          ({ callbackUrl, jar }) => jar.send(callbackUrl.toString()),
          { concurrency: "unbounded" },
        );

        const locations = Arr.map(callbacks, (res) => Option.getOrElse(res.location, () => ""));

        assert.deepEqual(
          Arr.map(callbacks, (res) => res.status),
          Arr.map(RACERS, () => 302),
        );
        assert.equal(
          Arr.filter(locations, (location) => location === "/full").length,
          RACERS.length - 1,
          `expected all but one sign-up sent to /full, got ${Arr.join(locations, ", ")}`,
        );

        const sessions = yield* Effect.forEach(
          started,
          ({ jar }) => jar.send(`${url}/api/auth/get-session`, { mode: "cors" }),
          { concurrency: 1 },
        );

        assert.equal(
          Arr.filter(sessions, (res) => Str.trim(res.body) !== "null").length,
          1,
          "only the winner may hold a session",
        );

        const rows = yield* withAuthD1(dir, (db) => {
          const count = (table: string) =>
            Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? -1);

          return {
            user: count("user"),
            account: count("account"),
            session: count("session"),
            user_spaces: count("user_spaces"),
          };
        });

        assert.deepEqual(rows, { user: 1, account: 1, session: 1, user_spaces: 1 });

        // A slot taken by a sign-up whose user row never came (its insert failed) is freed by the
        // cleanup schedule, and freeing it again changes nothing.
        yield* withAuthD1(dir, (db) => {
          db.prepare(
            "INSERT INTO user_spaces (user_id, space_id, created_at) VALUES ('ghost', 'pending:ghost', 0)",
          ).run();
        });

        yield* fireAuthCleanup(url);
        yield* fireAuthCleanup(url);

        const slots = yield* withAuthD1(dir, (db) =>
          Arr.map(db.prepare("SELECT user_id FROM user_spaces").all(), (row) =>
            String(row.user_id),
          ),
        );

        assert.equal(slots.length, 1);
        assert.ok(!Arr.contains(slots, "ghost"), "the orphaned slot must be freed");
      }),
    ));
});
