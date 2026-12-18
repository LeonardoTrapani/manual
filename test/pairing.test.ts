import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Clock, Effect, Exit, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { jsonText } from "../src/core/json.ts";
import { Database } from "../src/core/sql.ts";
import { Repository } from "../src/core/store.ts";
import { PLUGIN_RELEASE } from "../src/protocol/device.ts";
import { SetupAnswer } from "./fixtures/setup.ts";
import { bearer, bodyOf, Failure, inWorker, rpc, send, workerHost } from "./fixtures/worker.ts";

/**
 * Pairing a tablet: one code at a time, failed guesses counted where a restart cannot forget them,
 * and the plugin version each tablet reports, so the agent asks for a download only when needed.
 */

const ToolAnswer = Schema.Struct({ result: Schema.Struct({ structuredContent: SetupAnswer }) });

const ONE = { concurrency: 1 } as const;

const agentToken = Effect.map(Repository, (store) => store.createAgentToken("agent").token);

const setup = (agent: string, args: { readonly newCode?: boolean } = {}) =>
  Effect.flatMap(rpc(agent, "manual_setup", args), (response) =>
    Effect.map(bodyOf(response, ToolAnswer), (answer) => answer.result.structuredContent),
  );

/** The code an answer issued: only an answer that made a new one shows it. */
const issued = (answer: SetupAnswer) => {
  assert.equal(answer.pairingCode.new, true);

  return Option.getOrThrow(Option.fromNullOr(answer.pairingCode.code));
};

/** A setup call that must issue a code, and that code. */
const newCodeFrom = (agent: string, args: { readonly newCode?: boolean } = {}) =>
  Effect.map(setup(agent, args), issued);

const pairWith = (code: string, headers: Readonly<Record<string, string>> = {}) =>
  Effect.flatMap(jsonText({ code, deviceName: "Nomad" }), (body) =>
    send("/v1/pair", { method: "POST", body, headers }),
  );

const refusal = (response: Response) =>
  Effect.map(bodyOf(response, Failure), ({ error }) => [response.status, error.code] as const);

const unusedCodes = Effect.map(
  Database,
  (db) => db.sql.exec("SELECT code_hash FROM pairing_codes WHERE used_at IS NULL").toArray().length,
);

describe("pairing", () => {
  it("gives no routine new code: a repeated call says when the active one was issued and expires", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const first = yield* setup(agent);
        const code = issued(first);
        const again = yield* setup(agent);

        assert.equal(again.status, "needs_pairing");
        assert.equal(again.pairingCode.code, null);
        assert.equal(again.pairingCode.new, false);
        assert.equal(again.pairingCode.issuedAt, first.pairingCode.issuedAt);
        assert.equal(again.pairingCode.expiresAt, first.pairingCode.expiresAt);
        assert.ok(
          Str.includes("give the user that code from your earlier answer")(again.pairingCode.use),
        );
        assert.ok(Str.includes('{"newCode": true}')(again.pairingCode.use));
        assert.ok(Str.includes("you gave them earlier")(again.nextStep));
        assert.ok(Str.includes(first.pairingCode.expiresAt ?? "")(again.nextStep));
        assert.ok(!Str.includes(code)(again.nextStep));
        const unused1 = yield* unusedCodes;

        assert.equal(unused1, 1);

        // The earlier code still pairs: nothing replaced it.
        assert.equal((yield* pairWith(code)).status, 201);
      }),
    ));

  it("keeps one code at a time: newCode replaces the active one", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const first = yield* newCodeFrom(agent);
        const replaced = yield* setup(agent, { newCode: true });
        const second = issued(replaced);

        assert.notEqual(first, second);
        assert.ok(Str.includes("replaces any code given before")(replaced.nextStep));
        const unused2 = yield* unusedCodes;

        assert.equal(unused2, 1);

        const stale = yield* Effect.flatMap(pairWith(first), refusal);
        const fresh = yield* pairWith(second);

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
        const first = yield* newCodeFrom(agent);

        db.sql.exec(
          "CREATE TRIGGER refuse_code BEFORE INSERT ON pairing_codes BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );

        // The operator's path, then manual_setup's when asked for a new code: neither stores a code,
        // nor revokes the earlier one.
        assert.throws(() => store.createPairingCode(), /refused/u);

        const refused = yield* Effect.exit(setup(agent, { newCode: true }));

        assert.ok(Exit.isFailure(refused));

        db.sql.exec("DROP TRIGGER refuse_code");

        const paired = yield* pairWith(first);

        assert.equal(paired.status, 201);
      }),
    ));

  it("mints after expiry, and with a tablet paired only when asked", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const db = yield* Database;
        const expired = yield* newCodeFrom(agent);

        db.sql.exec("UPDATE pairing_codes SET expires_at = 0");

        const fresh = yield* newCodeFrom(agent);

        assert.notEqual(fresh, expired);
        assert.equal((yield* pairWith(fresh)).status, 201);

        // Paired: status calls give no code, and none is waiting to be guessed.
        const paired = yield* setup(agent);

        assert.equal(paired.pairingCode.code, null);
        assert.equal(paired.pairingCode.expiresAt, null);
        assert.ok(Str.includes('{"newCode": true}')(paired.pairingCode.use));
        assert.equal((yield* setup(agent)).pairingCode.code, null);
        const unused3 = yield* unusedCodes;

        assert.equal(unused3, 0);

        // Another tablet: asked for, a code comes, with the steps to pair it.
        const another = yield* setup(agent, { newCode: true });
        const code = issued(another);

        assert.ok(Str.includes(`To pair another tablet, or this one again`)(another.nextStep));
        assert.ok(Str.includes(code)(another.nextStep));
        assert.equal((yield* pairWith(code)).status, 201);
        assert.equal((yield* setup(agent)).pairedTablets.length, 2);
      }),
    ));

  it("refuses arguments other than newCode", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const response = yield* rpc(agent, "manual_setup", { newCode: "yes" });
        const text = yield* Effect.promise(() => response.text());

        assert.ok(Str.includes("invalid_arguments")(text));
        const unused4 = yield* unusedCodes;

        assert.equal(unused4, 0);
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
          // Setup says until when, and gives no code that could not pair before then.
          const locked = yield* setup(agent, { newCode: true });
          const until = Option.getOrThrow(Option.fromNullOr(locked.pairingCode.lockedUntil));

          assert.equal(locked.pairingCode.code, null);
          assert.ok(Str.includes(`locked until ${until}`)(locked.nextStep));
          assert.ok(Str.includes(until)(locked.pairingCode.use));
          const now = yield* Clock.currentTimeMillis;

          assert.ok(Date.parse(until) > now);

          const refused = yield* Effect.flatMap(pairWith("0000-0000"), refusal);

          assert.deepEqual(refused, [429, "pairing_locked"]);
        }),
        host,
      ),
    );
  });

  it("counts concurrent guesses where they are judged: never more than the limit", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const db = yield* Database;

        yield* setup(agent);

        // All pass the first check while their bodies are read; the redemption checks again.
        const guesses = yield* Effect.forEach(
          Arr.range(1, 14),
          () => Effect.flatMap(pairWith("0000-0000"), refusal),
          { concurrency: "unbounded" },
        );

        const wrong = Arr.filter(guesses, ([status]) => status === 401).length;

        assert.equal(wrong, 10);
        assert.equal(guesses.length - wrong, 4);
        assert.ok(Arr.every(guesses, ([status]) => status === 401 || status === 429));
        assert.equal(db.sql.exec("SELECT 1 FROM pairing_failures").toArray().length, 10);
      }),
    ));

  it("tells the agent which plugin each tablet runs, from the version it reports", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const firstCode = yield* newCodeFrom(agent);

        const paired = yield* pairWith(firstCode, {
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
        assert.ok(Str.includes(`install Manual.snplg ${PLUGIN_RELEASE}`)(older.nextStep));
      }),
    ));

  it("never asks for the plugin again once any paired tablet runs the current one", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;

        // An old tablet first, which reports no version, then a current one.
        const oldCode = yield* newCodeFrom(agent);

        assert.equal((yield* pairWith(oldCode)).status, 201);

        const onlyOld = yield* setup(agent);

        assert.match(onlyOld.plugin.installed, /^outdated/u);
        assert.ok(Str.includes("Manual.snplg")(onlyOld.nextStep));

        const code = yield* newCodeFrom(agent, { newCode: true });

        assert.equal(
          (yield* pairWith(code, { "X-Manual-Plugin-Version": PLUGIN_RELEASE })).status,
          201,
        );

        const mixed = yield* setup(agent);

        assert.deepEqual(
          Arr.map(mixed.pairedTablets, ({ pluginCurrent }) => pluginCurrent),
          [false, true],
        );
        assert.match(mixed.plugin.installed, /^current: .*never ask for the download/u);
        assert.ok(Str.includes("aside")(mixed.plugin.installed));

        for (const said of [mixed.nextStep, mixed.status]) {
          assert.ok(!Str.includes("Manual.snplg")(said), said);
          assert.ok(!Str.includes("older than")(said), said);
          assert.doesNotMatch(said, /\b(download|install)/iu);
        }

        // The current tablet's screens: Home and Open ›, never the old Plans tab.
        assert.equal(mixed.status, "needs_sample_note");
        assert.ok(Str.includes("Open ›")(mixed.nextStep));
        assert.ok(Str.includes("Review of v1 sent")(mixed.nextStep));
        assert.ok(!Str.includes("Refresh")(mixed.nextStep));
        assert.ok(!Str.includes("Open plan PDF")(mixed.nextStep));
      }),
    ));
});
