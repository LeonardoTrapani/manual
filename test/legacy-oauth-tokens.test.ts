import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Clock, Effect, Layer, Option } from "effect";
import { durableObjectDatabaseLayer } from "../src/cloudflare/durableObjectSql.ts";
import { ManualConfig } from "../src/core/config.ts";
import { Database } from "../src/core/db.ts";
import { sha256 } from "../src/core/ids.ts";
import { Repository } from "../src/core/store.ts";
import { durableObjectStorage } from "./fixtures/memory.ts";

/**
 * Tokens of the retired bespoke OAuth server stay in `oauth_access_tokens` (no data is deleted),
 * but they no longer authenticate anyone: agents are static `mnl_agt_` credentials here.
 */

const services = Repository.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(ManualConfig, { publicBaseUrl: Option.none(), projects: [] }),
      durableObjectDatabaseLayer(durableObjectStorage()),
    ),
  ),
);

describe("legacy OAuth access tokens", () => {
  it("no longer authenticate an agent, while static agent tokens still do", () =>
    Effect.gen(function* () {
      const store = yield* Repository;
      const db = yield* Database;
      const now = yield* Clock.currentTimeMillis;
      const legacy = "mnl_oat_legacy-token-from-the-retired-server";

      db.run(
        "INSERT INTO oauth_grants (id, client_id, client_name, scope, resource, created_at) VALUES ('grt_legacy', 'client', 'Legacy Client', 'mcp', 'https://manual.example/mcp', ?)",
        now,
      );
      db.run(
        "INSERT INTO oauth_access_tokens (token_hash, grant_id, expires_at, created_at) VALUES (?, 'grt_legacy', ?, ?)",
        sha256(legacy),
        now + 3_600_000,
        now,
      );

      assert.equal(store.authenticate(legacy, "agent"), null);

      const { id, token } = store.createAgentToken("Static CLI");

      assert.equal(store.authenticate(token, "agent"), id);
    }).pipe(Effect.provide(services), Effect.runPromise));
});
