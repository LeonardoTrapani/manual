import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Option } from "effect";
import { AppError } from "manual/src/core/errors.ts";

import { revokeInOrder } from "../src/gateway/grantRevocation.ts";

/** D1's consent and token rows, and the Space Durable Object's shadow grant, as plain state. */
const world = () => {
  const state = { consent: true, refreshTokens: 2, shadowActive: true, shadowFailures: 1 };

  const steps = {
    find: Effect.sync(() => (state.consent ? Option.some("consent-1") : Option.none<string>())),
    revokeShadow: () =>
      Effect.suspend(() => {
        if (state.shadowFailures > 0) {
          state.shadowFailures -= 1;

          return Effect.fail(
            new AppError({ status: 503, code: "space_unavailable", message: "Synthetic outage" }),
          );
        }

        state.shadowActive = false;

        return Effect.void;
      }),
    deleteRows: () =>
      Effect.sync(() => {
        state.consent = false;
        state.refreshTokens = 0;
      }),
  };

  return { state, steps };
};

describe("Revoking an agent's grant", () => {
  it("leaves D1 untouched when the Space RPC fails, so a retry still finds the consent and finishes", () =>
    Effect.gen(function* () {
      const { state, steps } = world();

      const failed = yield* Effect.result(revokeInOrder(steps));

      assert.equal(failed._tag, "Failure");
      assert.deepEqual(state, {
        consent: true,
        refreshTokens: 2,
        shadowActive: true,
        shadowFailures: 0,
      });

      const retried = yield* revokeInOrder(steps);

      assert.deepEqual(retried, Option.some("consent-1"));
      assert.deepEqual(state, {
        consent: false,
        refreshTokens: 0,
        shadowActive: false,
        shadowFailures: 0,
      });

      // Once done, a further retry finds nothing to do.
      const again = yield* revokeInOrder(steps);

      assert.deepEqual(again, Option.none());
    }).pipe(Effect.runPromise));
});
