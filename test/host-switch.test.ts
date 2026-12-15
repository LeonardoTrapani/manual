import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { makeApp } from "../src/app.ts";
import { locusWireframePng } from "./fixtures/synth.ts";
import { sendPrompt, startHarness, type Harness } from "./helpers.ts";

/**
 * A wake-up whose write may have reached T3 survives a restart without a host: Manual does not
 * settle it as sent (which would allow a second launch), it holds it until T3 is back and the
 * replay of the same clientRequestId reconciles it. New sessions keep working by polling.
 */

const Delivery = Schema.Struct({
  session_id: Schema.String,
  state: Schema.String,
  reason: Schema.NullOr(Schema.String),
  unconfirmed: Schema.Finite,
});

const Sent = Schema.Struct({
  body: Schema.Struct({ prompt: Schema.Struct({ sessionId: Schema.String }) }),
});

const Session = Schema.Struct({ thread_id: Schema.NullOr(Schema.String) });

const deliveryOf = (h: Harness, sessionId: string) =>
  Schema.decodeUnknownEffect(Delivery)(
    h.app.db.get(
      "SELECT session_id, state, reason, unconfirmed FROM deliveries WHERE session_id = ?",
      sessionId,
    ),
  );

const threadOf = (h: Harness, sessionId: string) =>
  Effect.map(
    Schema.decodeUnknownEffect(Session)(
      h.app.db.get("SELECT thread_id FROM sessions WHERE id = ?", sessionId),
    ),
    (session) => session.thread_id,
  );

const note = (h: Harness, clientId: string, projectKey: string) =>
  Effect.flatMap(
    Effect.promise(() =>
      sendPrompt(
        h,
        {
          clientId,
          kind: "page",
          target: { pageKey: `pk_${clientId}`, projectKey },
          page: { fileKind: "NOTE", page: 0 },
        },
        locusWireframePng(),
      ),
    ),
    Schema.decodeUnknownEffect(Sent),
  );

const launches = (h: Harness) =>
  Arr.filter(h.t3.read().calls, (call) => call.tool === "t3_thread_launch").length;

/** Restarts the service on the same data directory, with `agentHost` none. */
const restartWithoutHost = (h: Harness) =>
  Effect.gen(function* () {
    const config = h.app.config;

    yield* Effect.promise(() => h.app.close());
    h.app = makeApp({ ...config, agentHost: { kind: "none" } });

    const listening = yield* Effect.promise(() => h.app.listen());

    h.url = listening.url;
  });

/** Changes the host project of "locus" in the live configuration, as an operator's edit would. */
const mapLocus = (h: Harness, hostProject: Option.Option<string>) =>
  Effect.sync(() => {
    const project = Arr.findFirst(h.app.config.projects, ({ key }) => key === "locus");

    Object.assign(Option.getOrThrow(project), { hostProject });
  });

describe("switching the agent host off and on again", () => {
  it("in a mixed setup, keeps the unconfirmed launch of a project unmapped from the host", () =>
    Effect.gen(function* () {
      const h = yield* Effect.acquireRelease(
        Effect.promise(() => startHarness({ timeoutMs: 300 })),
        (harness) => Effect.promise(() => harness.close()),
      );

      h.t3.write((state) => {
        state.failNext = "apply-then-hang";
        state.failTool = "t3_thread_launch";
      });

      const first = yield* note(h, "unmap-0001", "locus");
      const sessionId = first.body.prompt.sessionId;

      yield* Effect.promise(() => h.app.dispatcher.runOnce());
      yield* mapLocus(h, Option.none());
      yield* Effect.promise(() => h.app.dispatcher.runOnce({ staleDispatchMs: 0 }));

      const held = yield* deliveryOf(h, sessionId);

      assert.deepEqual(
        [held.state, held.reason, held.unconfirmed],
        ["held", "reconcile_pending", 1],
      );

      // The other project still wakes T3 meanwhile.
      const other = yield* note(h, "unmap-0002", "atlas");

      yield* Effect.promise(() => h.app.dispatcher.runOnce());
      assert.ok((yield* threadOf(h, other.body.prompt.sessionId)) !== null);

      yield* mapLocus(h, Option.some("proj-locus"));
      h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
      yield* Effect.promise(() => h.app.dispatcher.runOnce({ staleDispatchMs: 0 }));

      assert.equal((yield* deliveryOf(h, sessionId)).state, "sent");
      assert.equal(Rec.size(h.t3.read().threads), 2, "one thread per session");
    }).pipe(Effect.scoped, Effect.runPromise));

  it("keeps an unconfirmed launch unsettled without a host, then reconciles it with no second thread", () =>
    Effect.gen(function* () {
      const h = yield* Effect.acquireRelease(
        Effect.promise(() => startHarness({ timeoutMs: 300 })),
        (harness) => Effect.promise(() => harness.close()),
      );

      // The launch is applied by T3, but its reply never arrives.
      h.t3.write((state) => {
        state.failNext = "apply-then-hang";
        state.failTool = "t3_thread_launch";
      });

      const first = yield* note(h, "switch-0001", "locus");
      const sessionId = first.body.prompt.sessionId;

      yield* Effect.promise(() => h.app.dispatcher.runOnce());
      assert.equal((yield* deliveryOf(h, sessionId)).state, "dispatching");
      assert.equal(launches(h), 1);

      yield* restartWithoutHost(h);
      yield* Effect.promise(() => h.app.dispatcher.runOnce({ staleDispatchMs: 0 }));
      yield* Effect.promise(() => h.app.dispatcher.runOnce({ staleDispatchMs: 0 }));

      const held = yield* deliveryOf(h, sessionId);

      assert.deepEqual(
        [held.state, held.reason, held.unconfirmed],
        ["held", "reconcile_pending", 1],
      );

      // A new session without a host is settled for polling, as before.
      const fresh = yield* note(h, "switch-0002", "atlas");

      yield* Effect.promise(() => h.app.dispatcher.runOnce());
      assert.equal((yield* deliveryOf(h, fresh.body.prompt.sessionId)).state, "sent");

      yield* Effect.promise(() => h.restart());
      h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
      yield* Effect.promise(() => h.app.dispatcher.runOnce({ staleDispatchMs: 0 }));

      assert.equal(Rec.size(h.t3.read().threads), 1, "no second thread");
      const thread = yield* threadOf(h, sessionId);

      assert.equal(thread, "thread-1", "the replayed receipt binds the thread");
      assert.equal((yield* deliveryOf(h, sessionId)).state, "sent");
    }).pipe(Effect.scoped, Effect.runPromise));
});
