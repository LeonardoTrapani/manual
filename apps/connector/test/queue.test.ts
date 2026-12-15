import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { call, mcpClient, operator } from "@manual/cloud/test/fixtures/clients.ts";
import { Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import type { HttpClient } from "effect/http";
import * as Str from "effect/String";
import type { Report } from "manual/src/protocol/connector.ts";

import { Connector } from "../src/connector.ts";
import { Space } from "../src/space.ts";
import {
  issueToken,
  later,
  machine,
  note,
  revoke,
  run,
  settle,
  shown,
  threads,
  wakes,
  world,
} from "./fixtures/world.ts";

/**
 * The space's queue and this machine's ledger, when they are not of the same mind: reports that come
 * late, wake-ups that ended or changed over there, projects that left, refusals, a start offline.
 */

const ONE = { concurrency: 1 } as const;

const Annotations = Schema.Struct({ annotations: Schema.Array(Schema.Unknown) });

const message = <A, R>(refused: Effect.Effect<A, { readonly message: string }, R>) =>
  Effect.map(Effect.flip(refused), (error) => error.message);

/** Something the test does while the cloud answers a connector. */
const meanwhile = <A, E>(program: Effect.Effect<A, E, HttpClient.HttpClient>) =>
  Effect.map(Effect.context<HttpClient.HttpClient>(), (context) => ({
    first: program.pipe(Effect.provideContext(context), Effect.orDie, Effect.asVoid),
  }));

/** An agent reads every note of the space. */
const readAll = (url: string, token: string) =>
  mcpClient(url, token).pipe(
    Effect.flatMap((agent) => call(agent, "manual_annotations", {}, Annotations)),
    Effect.scoped,
  );

/** T3 applies the next launch, and nobody hears of it. */
const losingLaunch = { failNext: "apply-then-hang", failTool: "t3_thread_launch" };

/** The one open wake-up of the space, reported as `as` says from outside the connector's own rounds. */
const reportAs = (as: Report) =>
  Effect.gen(function* () {
    const space = yield* Space;
    const open = yield* space.queue;
    const { id } = Option.getOrThrow(Arr.head(open));

    yield* space.report(id, as);

    return id;
  });

/** Two projects in the space, both mapped here. */
const twoProjects = { locus: "proj-locus", atlas: "proj-atlas" };

const addAtlas = (url: string, space: string) =>
  operator(url, "PUT", `/spaces/${space}`, {
    label: "Leo",
    projects: Arr.map(["locus", "atlas"], (key) => ({ key, label: key })),
  });

describe("Notes that arrive while `already_read` is on its way", () => {
  it("get a wake-up of their own, whichever attempt of the report arrives", () =>
    run(
      Effect.forEach(
        ["down", "lost"] as const,
        (how) =>
          Effect.gen(function* () {
            const { cloud, mac, space, t3 } = yield* world;

            yield* note(cloud.url, space.device, "page-0001");
            yield* readAll(cloud.url, space.agent);
            cloud.spoil(/\/report$/u, how);
            yield* message(mac.live(0));

            const { id } = yield* note(cloud.url, space.device, "page-0001", "note-0002");
            const before = yield* shown(cloud.url, space.device, id);

            yield* mac.live(3);

            const after = yield* shown(cloud.url, space.device, id);

            assert.ok(cloud.spoiled());
            assert.deepEqual(before, ["queued", null]);
            assert.deepEqual(after, ["delivered", null]);
            assert.deepEqual(wakes(t3), [1]);
          }),
        { ...ONE, discard: true },
      ),
    ));

  it("are not lost between the permit that counted none and the report", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        yield* note(cloud.url, space.device, "page-0001");

        const reading = yield* meanwhile(readAll(cloud.url, space.agent));

        const writing = yield* meanwhile(note(cloud.url, space.device, "page-0001", "note-0002"));

        cloud.spoil(/\/permit$/u, reading);
        cloud.spoil(/\/report$/u, writing);
        yield* mac.live(0);
        assert.deepEqual([cloud.spoiled(), wakes(t3)], [true, []]);

        yield* mac.live(1);
        assert.deepEqual(wakes(t3), [1]);

        // Read again, with nothing new: no wake-up is left.
        yield* readAll(cloud.url, space.agent);
        settle(t3);
        yield* mac.live();
        assert.deepEqual(wakes(t3), [1]);
      }),
    ));
});

describe("Wake-ups the space does not confirm", () => {
  it("are not acted on, though an earlier round took them in", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();
        yield* note(cloud.url, space.device, "page-0001", "note-0002");
        // Held: the thread is busy.
        yield* mac.live();
        settle(t3);

        yield* Effect.forEach(
          // It is in the queue as something else, and then not at all.
          [Str.replaceAll('"locus"', '"atlas"'), () => '{"deliveries":[]}'],
          (how) => {
            cloud.spoil(/^GET .*\/deliveries/u, how);

            // Long enough for it to be due.
            return Effect.andThen(later, mac.live(0));
          },
          ONE,
        );

        assert.ok(cloud.spoiled());
        assert.deepEqual(wakes(t3), [1]);

        yield* mac.live();
        assert.deepEqual(wakes(t3), [2], "once confirmed again, it goes out once");
      }),
    ));

  it("are let go when they ended there, and leave a doubt only if they may have been written", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        const ended = {
          state: "failed",
          reason: "host_failed",
          unconfirmed: false,
          linked: false,
          launchBlocked: false,
        } as const;

        yield* note(cloud.url, space.device, "page-0001");
        yield* Effect.promise(() => t3.switchOff());
        yield* mac.live();

        const [held] = yield* mac.waiting;

        yield* mac.process(reportAs(ended));
        yield* Effect.promise(() => t3.switchOn());
        yield* mac.live();

        const certain = yield* mac.waiting;

        assert.equal(held?.state, "held");
        assert.deepEqual([certain, wakes(t3)], [[], []]);

        t3.write((state) => Object.assign(state, losingLaunch));

        const { sessionId } = yield* note(cloud.url, space.device, "page-0002");

        yield* mac.live(0);
        yield* mac.process(reportAs(ended));
        yield* note(cloud.url, space.device, "page-0002", "note-0002");
        yield* mac.live();

        const doubtful = yield* mac.waiting;

        assert.deepEqual(
          Arr.map(doubtful, (wake) => [wake.session_id, wake.launch_blocked]),
          [[sessionId, 1]],
        );
        assert.deepEqual(wakes(t3), [1], "the thread it may have started gets no twin");
      }),
    ));
});

describe("A project that is not mapped any more", () => {
  it("ends the wake-ups this machine held, and leaves the others to who pulls", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        yield* addAtlas(cloud.url, space.space);

        const held = yield* note(cloud.url, space.device, "page-0001");

        yield* Effect.promise(() => t3.switchOff());
        yield* mac.live();
        yield* Effect.promise(() => t3.switchOn());
        yield* mac.configure({
          cloud: cloud.url,
          t3: t3.url,
          projects: { atlas: "proj-atlas" },
        });
        yield* mac.rebind;

        const other = yield* note(cloud.url, space.device, "page-0002");

        yield* mac.live();

        const statuses = yield* Effect.forEach(
          [held, other],
          ({ id }) => shown(cloud.url, space.device, id),
          ONE,
        );

        const waiting = yield* mac.waiting;

        assert.deepEqual(statuses, [
          ["failed", "project_not_configured"],
          ["queued", null],
        ]);
        assert.deepEqual([waiting, wakes(t3)], [[], []]);
      }),
    ));

  it("never starts again a launch in doubt, not even once the project is back", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        yield* addAtlas(cloud.url, space.space);
        t3.write((state) => Object.assign(state, losingLaunch));

        const { id, sessionId } = yield* note(cloud.url, space.device, "page-0001");

        yield* mac.live(0);
        yield* mac.configure({
          cloud: cloud.url,
          t3: t3.url,
          projects: { atlas: "proj-atlas" },
        });
        yield* mac.rebind;
        yield* mac.live(0);

        const gone = yield* shown(cloud.url, space.device, id);

        yield* mac.configure({ cloud: cloud.url, t3: t3.url, projects: twoProjects });
        yield* note(cloud.url, space.device, "page-0001", "note-0002");
        yield* mac.live();
        assert.deepEqual(gone, ["failed", "project_not_configured"]);
        assert.deepEqual(wakes(t3), [1]);

        const [thread] = threads(t3);

        settle(t3);
        yield* mac.recover(sessionId, Option.fromUndefinedOr(thread?.threadId));
        yield* mac.live();
        assert.deepEqual(wakes(t3), [2]);
      }),
    ));
});

describe("A permit that is refused", () => {
  it("stops the connector when the refusal is about the connector", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* world;

        yield* note(cloud.url, space.device, "page-0001");
        yield* note(cloud.url, space.device, "page-0002");

        const revoking = yield* meanwhile(revoke(cloud.url, space.space, token.id));

        cloud.spoil(/\/permit$/u, revoking);

        const stopped = yield* message(mac.live(0));

        const asked = Arr.filter(cloud.exchanges, ({ request }) => /\/permit$/u.test(request));

        assert.match(stopped, /valid connector token/u);
        assert.deepEqual([asked.length, wakes(t3)], [1, []]);
      }),
    ));

  it("is refused for a session whose launch is in doubt, which then waits for `recover`", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;
        const { id, sessionId } = yield* note(cloud.url, space.device, "page-0001");

        // The space knows of a doubt this ledger does not have.
        const refused = yield* mac.process(
          Effect.gen(function* () {
            const delivery = yield* reportAs({
              state: "held",
              unconfirmed: true,
              linked: false,
              launchBlocked: true,
            });

            return yield* message((yield* Space).permit(delivery, false));
          }),
        );

        yield* mac.live();

        const status = yield* shown(cloud.url, space.device, id);

        assert.match(refused, /never confirmed: recover it first/u);
        assert.deepEqual(status, ["failed", "delivery_unconfirmed"]);
        assert.deepEqual(wakes(t3), []);

        yield* mac.recover(sessionId, Option.none());
        yield* mac.live();
        assert.deepEqual(wakes(t3), [1]);
      }),
    ));

  it("stops replaying an uncertain launch when the space requires recovery", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;
        const { id } = yield* note(cloud.url, space.device, "page-0001");

        t3.write((state) => Object.assign(state, losingLaunch));
        yield* mac.live(0);
        yield* mac.process(
          reportAs({ state: "held", unconfirmed: true, linked: false, launchBlocked: true }),
        );
        yield* mac.live(3);

        const status = yield* shown(cloud.url, space.device, id);

        assert.deepEqual(status, ["failed", "delivery_unconfirmed"]);
        assert.deepEqual(wakes(t3), [1]);
      }),
    ));

  it("hands a session back to a machine that had it before, through `recover`", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* world;
        const { sessionId } = yield* note(cloud.url, space.device, "page-0001");

        yield* mac.live();
        settle(t3);
        yield* revoke(cloud.url, space.space, token.id);

        const second = yield* issueToken(cloud.url, space.space);
        const vps = yield* machine({ cloud: cloud.url, t3: t3.url });

        yield* vps.link(second.token);
        yield* vps.login(t3);
        yield* note(cloud.url, space.device, "page-0001", "note-0002");
        yield* vps.live();
        yield* vps.recover(sessionId, Option.none());
        yield* vps.live();
        settle(t3);
        assert.deepEqual(wakes(t3), [1, 1], "the other machine started a thread of its own");
        yield* revoke(cloud.url, space.space, second.id);

        const third = yield* issueToken(cloud.url, space.space);

        yield* mac.link(third.token);

        const { id } = yield* note(cloud.url, space.device, "page-0001", "note-0003");

        yield* mac.live();

        const doubtful = yield* shown(cloud.url, space.device, id);
        const [, current] = threads(t3);

        yield* mac.recover(sessionId, Option.fromUndefinedOr(current?.threadId));
        yield* mac.live();
        assert.deepEqual(doubtful, ["failed", "delivery_unconfirmed"]);
        assert.deepEqual(wakes(t3), [1, 2]);
      }),
    ));
});

describe("A start without the space", () => {
  it("settles what an earlier process left in doubt in its first real round, whenever that is", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        yield* note(cloud.url, space.device, "page-0001");
        t3.write((state) => Object.assign(state, losingLaunch));
        yield* mac.live(0);

        const offline = yield* mac.process(
          Effect.gen(function* () {
            const connector = yield* Connector;

            yield* connector.connect;
            cloud.spoil(/^GET .*\/deliveries/u, "down");

            const failed = yield* message(connector.round);

            // Not a minute later: at once.
            yield* connector.round;

            return failed;
          }),
        );

        const waiting = yield* mac.waiting;

        assert.match(offline, /answered 503/u);
        assert.deepEqual([waiting, wakes(t3)], [[], [1]]);
      }),
    ));
});
