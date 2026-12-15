import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { call, mcpClient } from "@manual/cloud/test/fixtures/clients.ts";
import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";

import { later, note, run, settle, shown, threads, wakes, world } from "./fixtures/world.ts";

/**
 * Cloud, connector and T3 together: the real gateway and spaces over HTTP, the connector's real
 * layers on a real directory, and a T3 that asks for OAuth. `mac.live()` is one life of the process.
 */

const Annotations = Schema.Struct({ annotations: Schema.Array(Schema.Unknown) });

const pages = (count: number) => Arr.makeBy(count, (index) => `page-${String(index + 1_000)}`);

describe("Waking threads", () => {
  it("starts one thread per session, and wakes the same one for later notes", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;
        const first = yield* note(cloud.url, space.device, "page-0001");

        yield* mac.live();

        const [thread] = threads(t3);

        assert.equal(thread?.project, "proj-locus");
        assert.match(thread?.messages[0]?.text ?? "", new RegExp(first.sessionId, "u"));
        assert.deepEqual(wakes(t3), [1]);

        // The agent talks to the cloud itself. Waking it marked nothing as read.
        const agent = yield* mcpClient(cloud.url, space.agent);
        const { data } = yield* call(agent, "manual_annotations", {}, Annotations);

        assert.equal(data.annotations.length, 1);

        settle(t3);
        yield* note(cloud.url, space.device, "page-0001", "note-0002");
        yield* mac.live();
        assert.deepEqual(wakes(t3), [2]);

        yield* mac.live(5);
        assert.deepEqual(wakes(t3), [2], "nothing new, nothing sent");
      }),
    ));

  it("finds every note of the days it was off, past one page of the queue", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        yield* Effect.forEach(pages(101), (page) => note(cloud.url, space.device, page), {
          concurrency: 1,
        });

        yield* mac.live(1);

        assert.deepEqual(wakes(t3), Arr.replicate(1, 101));
        assert.ok(Arr.some(cloud.exchanges, ({ request }) => /after=[1-9]/u.test(request)));

        yield* mac.live(1);
        assert.equal(threads(t3).length, 101);
      }),
    ));

  it("holds a wake-up while the thread is busy or asks something, then sends it there", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();

        const { id } = yield* note(cloud.url, space.device, "page-0001", "note-0002");

        const busy = yield* Effect.andThen(mac.live(), shown(cloud.url, space.device, id));

        settle(t3, { status: "running", pendingRequestCount: 1 });

        const asking = yield* Effect.andThen(mac.live(), shown(cloud.url, space.device, id));

        settle(t3, { status: "a-state-of-tomorrow" });

        const unknown = yield* Effect.andThen(mac.live(), shown(cloud.url, space.device, id));

        assert.deepEqual(
          [busy, asking, unknown],
          [
            ["queued", "agent_busy"],
            ["held", "needs_input"],
            ["held", "status_unknown"],
          ],
        );
        assert.deepEqual(wakes(t3), [1]);

        settle(t3);
        yield* mac.live();
        assert.deepEqual(wakes(t3), [2]);

        const writes = Arr.filter(t3.read().calls, ({ stdin }) => stdin !== null);
        const modes = Arr.map(writes, ({ args }) => args.mode);

        assert.deepEqual(modes, [undefined, "queue"], "one launch, one queued turn");
        assert.deepEqual(threads(t3)[0]?.answers ?? [], []);
      }),
    ));

  it("never sends to an archived, read-only or moved thread, nor starts another", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();

        const refused = yield* Effect.forEach(
          [{ archived: true }, { readOnly: true }, { project: "proj-atlas" }],
          (change, index) =>
            Effect.gen(function* () {
              settle(t3, { archived: false, readOnly: false, project: "proj-locus", ...change });

              const { id } = yield* note(cloud.url, space.device, "page-0001", `late-${index}000`);

              yield* mac.live();

              return yield* shown(cloud.url, space.device, id);
            }),
          { concurrency: 1 },
        );

        assert.deepEqual(refused, Arr.replicate(["failed", "thread_not_sendable"], 3));
        assert.deepEqual(wakes(t3), [1]);

        settle(t3, { archived: false, readOnly: false, project: "proj-locus" });
        yield* note(cloud.url, space.device, "page-0001", "late-9000");
        yield* mac.live();
        assert.deepEqual(wakes(t3), [2], "back in its project, it is woken for all of them");
      }),
    ));

  it("waits for a T3 that is off or signed out, however long", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        const down = yield* note(cloud.url, space.device, "page-0001");

        yield* Effect.promise(() => t3.switchOff());
        yield* mac.live(15);

        const off = yield* shown(cloud.url, space.device, down.id);

        yield* Effect.promise(() => t3.switchOn());
        t3.revokeAll();
        yield* mac.live(15);

        const out = yield* shown(cloud.url, space.device, down.id);

        assert.deepEqual(
          [off, out],
          [
            ["held", "host_unavailable"],
            ["held", "host_auth_required"],
          ],
        );

        yield* mac.login(t3);
        yield* mac.live();
        assert.deepEqual(wakes(t3), [1]);
      }),
    ));
});

describe("Lost answers and restarts", () => {
  const STEPS = [
    /^POST .*\/claim$/u,
    /^GET .*\/deliveries/u,
    /^POST .*\/permit$/u,
    /^POST .*\/report$/u,
  ];

  /** Loses the answer to each step in turn, each in a life of its own that ends right after. */
  const troubled = (how: "lost" | "down") =>
    Effect.gen(function* () {
      const { cloud, mac, space, t3 } = yield* world;

      const trouble = Effect.forEach(
        STEPS,
        (step) => {
          cloud.spoil(step, how);

          return Effect.andThen(Effect.ignore(mac.live(0)), later);
        },
        { concurrency: 1, discard: true },
      ).pipe(Effect.andThen(Effect.sync(() => assert.ok(cloud.spoiled()))));

      yield* note(cloud.url, space.device, "page-0001");
      yield* trouble;
      yield* mac.live();
      assert.deepEqual(wakes(t3), [1]);

      settle(t3);

      const { id } = yield* note(cloud.url, space.device, "page-0001", "note-0002");

      yield* trouble;
      yield* mac.live();
      assert.deepEqual(wakes(t3), [2]);

      const status = yield* shown(cloud.url, space.device, id);

      assert.deepEqual(status, ["delivered", null]);
    });

  it("wakes exactly once when the space applies a step and its answer is lost", () =>
    run(troubled("lost")));

  it("wakes exactly once when the space does not hear a step", () => run(troubled("down")));

  it("wakes exactly once when T3 starts or wakes a thread and its answer is lost", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        const losing = (tool: string) =>
          t3.write((state) =>
            Object.assign(state, { failNext: "apply-then-hang", failTool: tool }),
          );

        yield* note(cloud.url, space.device, "page-0001");
        losing("t3_thread_launch");
        // This life ends with the launch in doubt; the next one settles it.
        yield* mac.live(0);

        const [doubt] = yield* mac.waiting;

        assert.equal(doubt?.state, "dispatching");
        yield* mac.live(0);

        const after = yield* mac.waiting;

        assert.deepEqual(after, []);
        assert.deepEqual(wakes(t3), [1]);

        settle(t3);
        yield* note(cloud.url, space.device, "page-0001", "note-0002");
        losing("t3_thread_send");
        yield* mac.live(0);
        yield* mac.live(0);
        assert.deepEqual(wakes(t3), [2]);
      }),
    ));

  it("recognizes its launch by the marker after a new T3 sign-in, where receipts are unknown", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        yield* note(cloud.url, space.device, "page-0001");
        t3.write((state) =>
          Object.assign(state, { failNext: "apply-then-hang", failTool: "t3_thread_launch" }),
        );
        yield* mac.live(0);
        yield* mac.login(t3);
        yield* mac.live();
        assert.deepEqual(wakes(t3), [1]);

        settle(t3);
        yield* note(cloud.url, space.device, "page-0001", "note-0002");
        yield* mac.live();
        assert.deepEqual(wakes(t3), [2]);
      }),
    ));

  it("sends nothing for notes an agent read while the wake-up waited", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;
        const { id } = yield* note(cloud.url, space.device, "page-0001");
        const agent = yield* mcpClient(cloud.url, space.agent);

        yield* call(agent, "manual_annotations", {}, Annotations);
        yield* mac.live();

        const status = yield* shown(cloud.url, space.device, id);

        assert.deepEqual([threads(t3).length, status[0]], [0, "seen"]);
      }),
    ));
});
