import assert from "node:assert/strict";
import { it } from "node:test";
import { Effect, Option } from "effect";
import * as Str from "effect/String";

import { renderShowRecoveryKeyPage, renderWorkspacePage } from "../src/gateway/pages.ts";
import { SpaceId } from "../src/spaceId.ts";

it("uses the right passkey, grant and agent counts on workspace and recovery pages", () =>
  Effect.gen(function* () {
    const spaceId = SpaceId.make("7K2M9Q");

    for (const [count, passkey, grant, removed, connected] of [
      [0, "passkeys", "grants", "were", "agents remain"],
      [1, "passkey", "grant", "was", "agent remains"],
      [2, "passkeys", "grants", "were", "agents remain"],
    ] as const) {
      const recovery = (kind: "recovered" | "others_removed") =>
        renderShowRecoveryKeyPage({
          spaceId,
          recoveryKey: "test-key",
          returnTo: Option.none(),
          replaced: { kind, existingPasskeys: count, activeGrants: count },
        });

      const workspace = renderWorkspacePage({
        spaceId,
        label: "Studio",
        csrf: "test",
        passkeyCount: count,
        grants: [],
        mcpUrl: "https://manual.example/mcp",
        pluginUrl: Option.none(),
      });

      const home = yield* Effect.promise(() => workspace.text());
      const recovered = yield* Effect.promise(() => recovery("recovered").text());
      const lost = yield* Effect.promise(() => recovery("others_removed").text());
      const number = `<strong>${count}</strong>`;

      assert.ok(Str.includes(`<dt>${Str.capitalize(passkey)}</dt>`)(home));
      assert.ok(Str.includes(`${number} previous ${passkey} and`)(recovered));
      assert.ok(Str.includes(`${number} client ${grant} remain active`)(recovered));
      assert.ok(Str.includes(`${number} other ${passkey} ${removed} removed`)(lost));
      assert.ok(Str.includes(`${number} ${connected} connected`)(lost));
    }
  }).pipe(Effect.runPromise));
