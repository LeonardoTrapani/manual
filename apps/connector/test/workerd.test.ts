import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { call, mcpClient, provisioned } from "@manual/cloud/test/fixtures/clients.ts";
import { runningStack, stateDirectory } from "@manual/cloud/test/fixtures/stack.ts";
import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
import { TestClock } from "effect/testing";

import {
  fakeT3,
  issueToken,
  machine,
  note,
  revoke,
  run,
  settle,
  shown,
  wakes,
} from "./fixtures/world.ts";

/** The connector against the Worker on workerd: the routes, the migration and the queue as deployed. */

const Annotations = Schema.Struct({ annotations: Schema.Array(Schema.Unknown) });

describe("The connector and the Worker on workerd", () => {
  it("wakes a thread, wakes it again, and stops when its token is revoked", () =>
    run(
      Effect.gen(function* () {
        const url = yield* stateDirectory.pipe(Effect.flatMap(runningStack), TestClock.withLive);
        const t3 = yield* fakeT3();
        const space = yield* provisioned(url, "Leo");
        const { id, token } = yield* issueToken(url, space.space);
        const mac = yield* machine({ cloud: url, t3: t3.url });

        yield* mac.link(token);
        yield* mac.login(t3);

        const first = yield* note(url, space.device, "page-0001");

        yield* mac.live(0);

        const woken = yield* shown(url, space.device, first.id);
        const agent = yield* mcpClient(url, space.agent);
        const { data } = yield* call(agent, "manual_annotations", {}, Annotations);

        settle(t3);
        yield* note(url, space.device, "page-0001", "note-0002");
        yield* mac.live(0);

        const revoked = yield* revoke(url, space.space, id);

        settle(t3);
        yield* note(url, space.device, "page-0001", "note-0003");

        const refused = yield* Effect.flip(mac.live(0));

        assert.deepEqual(Arr.make(woken[0], data.annotations.length), ["delivered", 1]);
        assert.equal(revoked.status, 204);
        assert.match(refused.message, /valid connector token/u);
        assert.deepEqual(wakes(t3), [2]);
      }),
    ));
});
