import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Clock, Effect, Fiber, Layer, ManagedRuntime, Option } from "effect";
import * as Arr from "effect/Array";
import { TestClock } from "effect/testing";
import { durableObjectDatabaseLayer } from "../src/cloudflare/durableObjectSql.ts";
import { ManualConfig, type ServiceConfig } from "../src/core/config.ts";
import { Dispatcher, DispatchSettings } from "../src/core/dispatcher.ts";
import { HostError, NoHost, ThreadWaker, type WakeHost } from "../src/core/host.ts";
import { Repository } from "../src/core/store.ts";
import { durableObjectStorage, inlineImage, pngOfSize } from "./fixtures/memory.ts";

/**
 * The dispatcher on a virtual clock: paced passes, exponential retries, and concurrent requests
 * that coalesce without a second launch. The host is a fake; the queue is the real store.
 */

const INTERVAL_MS = 15_000;

const config: ServiceConfig = {
  publicBaseUrl: Option.none(),
  projects: [{ key: "locus", label: "Locus", hostProject: Option.some("proj-locus") }],
};

const services = (host: WakeHost, intervalMs: number) =>
  Dispatcher.layer.pipe(
    Layer.provideMerge(Repository.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(ManualConfig, config),
        Layer.succeed(DispatchSettings, { intervalMs, staleDispatchMs: 60_000 }),
        Layer.succeed(ThreadWaker, host),
        durableObjectDatabaseLayer(durableObjectStorage()),
      ),
    ),
    Layer.provideMerge(TestClock.layer()),
  );

/** Runs `program` on the dispatcher over `host`, then releases it: the test's entry point. */
const runOn = <A, E>(
  host: WakeHost,
  intervalMs: number,
  program: Effect.Effect<A, E, Dispatcher | Repository>,
) => {
  const runtime = ManagedRuntime.make(services(host, intervalMs));

  return runtime.runPromise(program).finally(() => runtime.dispose());
};

/** A note on a new page: it starts a session, whose wake-up launches a thread. */
const writeNote = (clientId: string) =>
  Effect.gen(function* () {
    const store = yield* Repository;
    const { code } = store.createPairingCode();
    const { deviceId } = store.redeemPairingCode(code, "Nomad");

    return store.createPrompt({
      deviceId,
      meta: {
        clientId,
        kind: "page",
        target: { pageKey: `pk_${clientId}`, projectKey: "locus" },
        page: { fileKind: "NOTE", page: 0 },
      },
      ink: Option.none(),
      image: inlineImage(pngOfSize(64)),
      page: Option.none(),
    });
  });

const started = {
  threadId: Option.some("thread-1"),
  projectId: Option.some("proj-locus"),
  receipt: {},
};

const unavailable = HostError.make({
  code: "host_unavailable",
  message: "synthetic outage",
  ambiguous: false,
});

describe("dispatcher on a virtual clock", () => {
  it("retries a definite failure on later paced passes, backing off, until the host is back", () => {
    const attempts: Array<number> = [];

    const host: WakeHost = {
      ...NoHost,
      kind: "t3",
      start: () =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;

          attempts.push(now);

          return attempts.length < 4 ? yield* unavailable : started;
        }),
    };

    const program = Effect.gen(function* () {
      const dispatcher = yield* Dispatcher;

      yield* writeNote("clock-0001");
      yield* dispatcher.start;

      yield* Effect.forEach(Arr.range(1, 20), () => TestClock.adjust(INTERVAL_MS), {
        concurrency: 1,
      });

      // Boot pass, then one backoff per failure (15 s, 30 s, 60 s); the fourth attempt succeeds.
      assert.deepEqual(attempts, [0, 15_000, 45_000, 105_000]);
    });

    return runOn(host, INTERVAL_MS, program);
  });

  it("coalesces requests made during a pass: every one settles, with a single launch", () => {
    const gate = Promise.withResolvers<void>();

    let launches = 0;

    const host: WakeHost = {
      ...NoHost,
      kind: "t3",
      start: () =>
        Effect.promise(() => {
          launches += 1;

          return gate.promise;
        }).pipe(Effect.as(started)),
    };

    const program = Effect.gen(function* () {
      const dispatcher = yield* Dispatcher;

      yield* writeNote("clock-0002");

      const first = yield* Effect.forkChild(dispatcher.runOnce(Option.none()));

      yield* Effect.yieldNow;

      const rest = yield* Effect.forEach(
        Arr.range(1, 5),
        () => dispatcher.runOnce(Option.some(0)),
        {
          concurrency: "unbounded",
        },
      ).pipe(Effect.forkChild);

      yield* Effect.yieldNow;
      gate.resolve();
      yield* Fiber.join(first);
      yield* Fiber.join(rest);
      assert.equal(launches, 1);
    });

    return runOn(host, 0, program);
  });
});
