import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSpace, operator, provisioned } from "@manual/cloud/test/fixtures/clients.ts";
import { Effect, FileSystem, Path } from "effect";
import * as Str from "effect/String";

import { localCloud } from "./fixtures/cloud.ts";
import { fakeT3, issueToken, machine, note, revoke, run, wakes, world } from "./fixtures/world.ts";

/** `connector link`: what a failed attempt leaves behind, and what it must not. */

const message = <A, R>(refused: Effect.Effect<A, { readonly message: string }, R>) =>
  Effect.map(Effect.flip(refused), (error) => error.message);

/** A token of the right shape for `space` that no space ever issued. */
const invented = (space: string) => `mnl_con_${Str.repeat(43)("A")}.${space}`;

/** A space, and a machine that never linked to any. */
const unlinked = Effect.gen(function* () {
  const cloud = yield* localCloud;
  const t3 = yield* fakeT3();
  const space = yield* provisioned(cloud.url, "Leo");
  const { token } = yield* issueToken(cloud.url, space.space);
  const mac = yield* machine({ cloud: cloud.url, t3: t3.url });

  yield* mac.login(t3);

  return { cloud, mac, space, t3, token };
});

describe("Linking", () => {
  it("uses the same trimmed token for the first claim and for a retry", () =>
    run(
      Effect.gen(function* () {
        const { mac, space, token } = yield* unlinked;

        const first = yield* mac.link(` ${token} \n`);
        const retry = yield* mac.link(token);

        assert.deepEqual([first, retry], [space.space, space.space]);
      }),
    ));

  it("keeps the token that works when the new one does not", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const saved = fs.readFileString(path.join(mac.dataDir, "cloud-token"));
        const before = yield* saved;
        const refused = yield* message(mac.link(invented(space.space)));
        const after = yield* saved;

        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();

        assert.match(refused, /valid connector token/u);
        assert.equal(after, before);
        assert.deepEqual(wakes(t3), [1]);
      }),
    ));

  it("is not bound by attempts that failed: a token of nobody, a space without the project", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* unlinked;
        const bare = yield* createSpace(cloud.url, "Other");

        yield* operator(cloud.url, "PUT", `/spaces/${bare}`, {
          label: "Other",
          projects: [{ key: "casa", label: "Casa" }],
        });

        const foreign = yield* issueToken(cloud.url, bare);
        const nobody = yield* message(mac.link(invented(bare)));
        const without = yield* message(mac.link(foreign.token));
        const still = yield* message(mac.live(0));

        yield* mac.link(token);
        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();

        assert.match(nobody, /valid connector token/u);
        assert.match(without, /has no project locus/u);
        assert.match(still, /not linked to a space yet/u);
        assert.deepEqual(wakes(t3), [1]);

        // Now it belongs to one space, for good.
        const moved = yield* message(mac.link(foreign.token));

        assert.match(moved, /belongs to space/u);
      }),
    ));

  it("repeats a claim whose answer was lost, the first time and when the token is renewed", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* unlinked;

        cloud.spoil(/\/claim$/u, "lost");

        const lost = yield* message(mac.link(token));

        // Something else is tried in between: the first claim is still this machine's.
        yield* message(mac.link(invented("000000")));
        yield* mac.link(token);
        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();

        const listed = yield* operator(cloud.url, "GET", `/spaces/${space.space}/credentials`);

        const [id = ""] = /con_[\w-]{12}/u.exec(new TextDecoder().decode(listed.bytes)) ?? [];

        yield* revoke(cloud.url, space.space, id);

        const next = yield* issueToken(cloud.url, space.space);

        cloud.spoil(/\/claim$/u, "lost");
        yield* message(mac.link(next.token));
        yield* mac.link(next.token);
        yield* note(cloud.url, space.device, "page-0002");
        yield* mac.live();

        assert.match(lost, /answered 503/u);
        assert.ok(cloud.spoiled());
        assert.deepEqual(wakes(t3), [1, 1]);
      }),
    ));
});
