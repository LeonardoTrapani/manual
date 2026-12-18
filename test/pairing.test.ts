import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Exit, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { jsonText } from "../src/core/json.ts";
import { Database } from "../src/core/sql.ts";
import { Repository } from "../src/core/store.ts";
import { PLUGIN_RELEASE } from "../src/protocol/device.ts";
import { SetupResult } from "./fixtures/setup.ts";
import { bearer, bodyOf, Failure, inWorker, rpc, send, workerHost } from "./fixtures/worker.ts";

/**
 * Pairing a tablet: one code at a time, failed guesses counted where a restart cannot forget them,
 * and the plugin version each tablet reports, so the agent asks for a download only when needed.
 */

const ToolAnswer = Schema.Struct({ result: Schema.Struct({ structuredContent: SetupResult }) });

const ONE = { concurrency: 1 } as const;

const agentToken = Effect.map(Repository, (store) => store.createAgentToken("agent").token);

const setup = (agent: string) =>
  Effect.flatMap(rpc(agent, "manual_setup", {}), (response) =>
    Effect.map(bodyOf(response, ToolAnswer), (answer) => answer.result.structuredContent),
  );

const pairWith = (code: string, headers: Readonly<Record<string, string>> = {}) =>
  Effect.flatMap(jsonText({ code, deviceName: "Nomad" }), (body) =>
    send("/v1/pair", { method: "POST", body, headers }),
  );

const refusal = (response: Response) =>
  Effect.map(bodyOf(response, Failure), ({ error }) => [response.status, error.code] as const);

describe("pairing", () => {
  it("keeps one code at a time: a new one replaces the one before", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const first = yield* setup(agent);
        const second = yield* setup(agent);

        assert.notEqual(first.pairingCode.code, second.pairingCode.code);
        assert.ok(Str.includes("replaces any code given before")(second.nextStep));

        const stale = yield* Effect.flatMap(pairWith(first.pairingCode.code), refusal);
        const fresh = yield* pairWith(second.pairingCode.code);

        assert.deepEqual(stale, [401, "invalid_pairing_code"]);
        assert.equal(fresh.status, 201);
      }),
    ));

  it("keeps the earlier code working when a new one cannot be stored, from either entry point", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const store = yield* Repository;
        const db = yield* Database;
        const first = yield* setup(agent);

        db.sql.exec(
          "CREATE TRIGGER refuse_code BEFORE INSERT ON pairing_codes BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );

        // The operator's path, then manual_setup's: neither stores a code, nor revokes the earlier one.
        assert.throws(() => store.createPairingCode(), /refused/u);

        const refused = yield* Effect.exit(setup(agent));

        assert.ok(Exit.isFailure(refused));

        db.sql.exec("DROP TRIGGER refuse_code");

        const paired = yield* pairWith(first.pairingCode.code);

        assert.equal(paired.status, 201);
      }),
    ));

  it("locks pairing after 10 failed guesses, and a restart does not unlock it", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;

        yield* setup(agent);

        const guesses = yield* Effect.forEach(
          Arr.range(1, 10),
          () => Effect.flatMap(pairWith("0000-0000"), refusal),
          ONE,
        );

        assert.deepEqual(Arr.dedupe(guesses), [[401, "invalid_pairing_code"]]);

        return agent;
      }),
      host,
    ).then((agent) =>
      inWorker(
        Effect.gen(function* () {
          const { pairingCode } = yield* setup(agent);
          const locked = yield* Effect.flatMap(pairWith(pairingCode.code), refusal);

          assert.deepEqual(locked, [429, "pairing_locked"]);
        }),
        host,
      ),
    );
  });

  it("tells the agent which plugin each tablet runs, from the version it reports", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const { pairingCode } = yield* setup(agent);

        const paired = yield* pairWith(pairingCode.code, {
          "X-Manual-Plugin-Version": PLUGIN_RELEASE,
        });

        const { token } = yield* bodyOf(paired, Schema.Struct({ token: Schema.String }));
        const current = yield* setup(agent);

        assert.deepEqual(
          Arr.map(current.pairedTablets, ({ pluginVersion, pluginCurrent }) => [
            pluginVersion,
            pluginCurrent,
          ]),
          [[PLUGIN_RELEASE, true]],
        );
        assert.match(current.plugin.installed, /^current/u);
        assert.equal(current.plugin.current, PLUGIN_RELEASE);
        assert.ok(!Str.includes("older than")(current.nextStep));

        // Every device request reports it again; an odd value changes nothing.
        yield* send("/v1/device/sessions", {
          headers: { ...bearer(token), "X-Manual-Plugin-Version": "0.1.0-alpha.2" },
        });
        yield* send("/v1/device/sessions", {
          headers: { ...bearer(token), "X-Manual-Plugin-Version": "<script>" },
        });

        const older = yield* setup(agent);

        assert.deepEqual(
          Arr.map(older.pairedTablets, ({ pluginVersion }) => pluginVersion),
          ["0.1.0-alpha.2"],
        );
        assert.match(older.plugin.installed, /^outdated on "Nomad" \(0\.1\.0-alpha\.2\)/u);
      }),
    ));
});
