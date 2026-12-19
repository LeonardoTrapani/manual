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
import {
  bearer,
  bodyOf,
  Failure,
  inWorker,
  ORIGIN,
  rpc,
  send,
  workerHost,
} from "./fixtures/worker.ts";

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

const pairWith = (
  code: string,
  headers: Readonly<Record<string, string>> = {},
  deviceName = "Nomad",
) =>
  Effect.flatMap(jsonText({ code, deviceName }), (body) =>
    send("/v1/pair", { method: "POST", body, headers }),
  );

/** Pairs a tablet whose plugin reports `version`, and returns its device token. */
const pairReporting = (code: string, version: string, deviceName = "Nomad") =>
  Effect.flatMap(pairWith(code, { "X-Manual-Plugin-Version": version }, deviceName), (response) =>
    Effect.map(bodyOf(response, Schema.Struct({ token: Schema.String })), ({ token }) => token),
  );

/** A device request that reports `version`, as the plugin does on every one. */
const report = (token: string, version: string) =>
  send("/v1/device/sessions", {
    headers: { ...bearer(token), "X-Manual-Plugin-Version": version },
  });

/** Sets when a tablet was last seen, as its next request would. */
const seenAt = (deviceName: string, at: number) =>
  Effect.map(Database, (db) => {
    db.sql.exec(
      "UPDATE credentials SET last_used_at = ? WHERE kind = 'device' AND name = ?",
      at,
      deviceName,
    );
  });

/** Sets when the tablet reporting `version` was last seen: for tablets that share a name. */
const seenWith = (version: string, at: number) =>
  Effect.map(Database, (db) => {
    db.sql.exec(
      "UPDATE credentials SET last_used_at = ? WHERE kind = 'device' AND plugin_version = ?",
      at,
      version,
    );
  });

const NO_DOWNLOAD = /\b(download|install|downgrade)/iu;

/** The routes of plugins before 0.1.0-alpha.5, gone from its list of every document. */
const BEFORE_LIST = /\bHome\b|⚙|\bDocuments\b|\bSheet\b|Send page|\bOutbox\b|Refresh/u;

/** The part of a re-pairing step about the tablet in use, before the one about another tablet. */
const thisOne = (nextStep: string) =>
  Option.getOrThrow(Arr.get(Str.split("Another tablet: ")(nextStep), 0));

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

  it("gives a re-pairing tablet only its own plugin's route, and another tablet one for any", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const code = yield* newCodeFrom(agent);
        const token = yield* pairReporting(code, PLUGIN_RELEASE);
        const forAnyPlugin = `Another tablet: Open any notebook and tap Plugins > Manual. A new tablet on ${PLUGIN_RELEASE} or later opens on Pair with Manual; on earlier plugins tap Settings (the ⚙ button at the top). Then`;

        // alpha.5: the ••• menu's Device screen; an unpaired or revoked tablet opens on Pair with Manual.
        const list = yield* setup(agent, { newCode: true });

        assert.ok(Str.includes(issued(list))(list.nextStep));
        assert.ok(
          Str.startsWith(
            'To pair another tablet, or this one again. This one ("Nomad"): Open any notebook and tap Plugins > Manual > ••• > Device; the server address is under Advanced there (a tablet that is not paired, or whose pairing was revoked, opens straight on Pair with Manual, which shows it).',
          )(list.nextStep),
        );
        assert.ok(Str.includes(forAnyPlugin)(list.nextStep));
        assert.doesNotMatch(thisOne(list.nextStep), BEFORE_LIST);
        // On alpha.5's Device screen the server address is read-only until Advanced is expanded.
        assert.ok(Str.includes("the server address is under Advanced there")(list.nextStep));
        assert.ok(
          Str.includes(
            `the server address is under Advanced there (a tablet that is not paired, or whose pairing was revoked, opens straight on Pair with Manual, which shows it).`,
          )(list.nextStep),
        );
        assert.ok(Str.includes(`Then check that the server URL is ${ORIGIN}`)(list.nextStep));

        // alpha.4 and alpha.3: Settings, the ⚙ button; no ••• menu.
        for (const version of ["0.1.0-alpha.4", "0.1.0-alpha.3"]) {
          yield* report(token, version);
          const settings = yield* setup(agent, { newCode: true });

          assert.ok(
            Str.startsWith(
              'To pair another tablet, or this one again. This one ("Nomad"): Open any notebook, tap Plugins > Manual, then Settings (the ⚙ button at the top). Another tablet:',
            )(settings.nextStep),
            version,
          );
          assert.ok(!Str.includes("•••")(thisOne(settings.nextStep)), version);
          assert.ok(!Str.includes("Pair with Manual")(thisOne(settings.nextStep)), version);
          assert.ok(Str.includes(forAnyPlugin)(settings.nextStep), version);
        }

        // A version this server does not recognise: the route that holds on any plugin, alone.
        yield* report(token, "nightly");
        const odd = yield* setup(agent, { newCode: true });

        assert.ok(
          Str.includes(
            `To pair another tablet, or this one again: Open any notebook and tap Plugins > Manual. A new tablet on ${PLUGIN_RELEASE} or later opens on Pair with Manual; on earlier plugins tap Settings (the ⚙ button at the top). Then`,
          )(odd.nextStep),
        );
        assert.ok(!Str.includes("This one")(odd.nextStep));
      }),
    ));

  it("gives every paired tablet whose plugin is known its own route, whichever is in use", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;

        const listRoute =
          "Open any notebook and tap Plugins > Manual > ••• > Device; the server address is under Advanced there (a tablet that is not paired, or whose pairing was revoked, opens straight on Pair with Manual, which shows it).";

        const settingsRoute =
          "Open any notebook, tap Plugins > Manual, then Settings (the ⚙ button at the top).";

        const fieldCode = yield* newCodeFrom(agent);

        yield* pairReporting(fieldCode, "0.1.0-alpha.4", "Field");

        const nomadCode = yield* newCodeFrom(agent, { newCode: true });

        yield* pairReporting(nomadCode, PLUGIN_RELEASE, "Nomad");

        const orders = [
          // alpha.4 used last, the paired alpha.5 tablet the other one.
          { field: 2_000, nomad: 1_000, first: "Field" },
          // alpha.5 used last, the paired alpha.4 tablet the other one.
          { field: 3_000, nomad: 4_000, first: "Nomad" },
        ] as const;

        for (const { field, nomad, first } of orders) {
          yield* seenAt("Field", field);
          yield* seenAt("Nomad", nomad);

          const again = yield* setup(agent, { newCode: true });
          const known = thisOne(again.nextStep);

          const routes =
            first === "Field"
              ? `"Field" (0.1.0-alpha.4): ${settingsRoute} "Nomad" (${PLUGIN_RELEASE}): ${listRoute}`
              : `"Nomad" (${PLUGIN_RELEASE}): ${listRoute} "Field" (0.1.0-alpha.4): ${settingsRoute}`;

          assert.ok(
            Str.startsWith(
              `To pair another tablet, or a paired one again. ${routes} Another tablet:`,
            )(again.nextStep),
            first,
          );
          // The alpha.5 tablet is paired: no Pair with Manual screen to wait for, no ⚙ to tap.
          assert.ok(!Str.includes(`"Nomad" (${PLUGIN_RELEASE}): ${settingsRoute}`)(known), first);
          assert.ok(
            !Str.includes(
              `"Nomad" (${PLUGIN_RELEASE}): Open any notebook and tap Plugins > Manual.`,
            )(known),
          );
          assert.doesNotMatch(listRoute, BEFORE_LIST);
          assert.equal(Str.split("⚙")(known).length, 2, first);
          // The alpha.4 tablet has no ••• menu.
          assert.ok(!Str.includes(`"Field" (0.1.0-alpha.4): ${listRoute}`)(known), first);
          assert.equal(Str.split("•••")(known).length, 2, first);
          // Only a tablet not paired yet gets the route that holds on any plugin.
          assert.ok(
            Str.includes(
              `Another tablet: Open any notebook and tap Plugins > Manual. A new tablet on ${PLUGIN_RELEASE} or later opens on Pair with Manual;`,
            )(again.nextStep),
            first,
          );
          assert.doesNotMatch(again.nextStep, /downgrade/iu);
        }
      }),
    ));

  it("tells tablets that share a name apart by their version, whichever is in use", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;

        // Both keep the plugin's default name.
        const firstCode = yield* newCodeFrom(agent);

        yield* pairReporting(firstCode, "0.1.0-alpha.4");

        const secondCode = yield* newCodeFrom(agent, { newCode: true });

        yield* pairReporting(secondCode, PLUGIN_RELEASE);

        const older = `"Nomad" (0.1.0-alpha.4): Open any notebook, tap Plugins > Manual, then Settings (the ⚙ button at the top).`;

        const current = `"Nomad" (${PLUGIN_RELEASE}): Open any notebook and tap Plugins > Manual > ••• > Device; the server address is under Advanced there`;

        for (const [olderAt, currentAt, first] of [
          [2_000, 1_000, older],
          [3_000, 4_000, current],
        ] as const) {
          yield* seenWith("0.1.0-alpha.4", olderAt);
          yield* seenWith(PLUGIN_RELEASE, currentAt);

          const again = yield* setup(agent, { newCode: true });
          const known = thisOne(again.nextStep);

          assert.deepEqual(
            Arr.map(again.pairedTablets, ({ name }) => name),
            ["Nomad", "Nomad"],
          );
          assert.ok(
            Str.startsWith(`To pair another tablet, or a paired one again. ${first}`)(
              again.nextStep,
            ),
            first,
          );
          assert.ok(Str.includes(older)(known), first);
          assert.ok(Str.includes(current)(known), first);
          // No bare "Nomad" route that could be either tablet.
          assert.ok(!Str.includes('"Nomad":')(known), first);
        }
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
        assert.equal(PLUGIN_RELEASE, "0.1.0-alpha.5");
        assert.ok(!Str.includes("older than")(current.nextStep));
        assert.doesNotMatch(current.nextStep, NO_DOWNLOAD);
        assert.ok(Str.includes("Plugins > Open latest")(current.nextStep));
        // alpha.5 opens Manual's list of every document: no Home, Documents, ⚙ or Sheet.
        assert.ok(
          Str.includes(
            'If nothing opens, as when it was opened before, tap Plugins > Manual and Open › next to "Welcome to Manual" v1 (Plugins > Manual opens Manual\'s list of every document, newest first: "Welcome to Manual  v1  Open ›")',
          )(current.nextStep),
        );
        assert.ok(
          Str.includes(
            'Manual\'s list then shows "Review of v1 sent" on the document\'s row (or "queued on this device" with Retry while offline), and "answered" once you reply',
          )(current.nextStep),
        );
        assert.doesNotMatch(current.nextStep, BEFORE_LIST);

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
        assert.ok(
          Str.includes("older than 0.1.0-alpha.3, which cannot review PDFs")(older.nextStep),
        );
        assert.ok(Str.includes("Plans, tap Refresh")(older.nextStep));
        assert.ok(!Str.includes("Open latest")(older.nextStep));
      }),
    ));

  it("sorts what a tablet reports into current, supported, legacy or unrecognised", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const firstCode = yield* newCodeFrom(agent);
        const token = yield* pairReporting(firstCode, "0.1.0-alpha.3");

        // alpha.3 has Home and reviews PDFs: the update is only offered.
        const supported = yield* setup(agent);

        assert.equal(supported.pairedTablets[0]?.pluginCurrent, false);
        assert.match(supported.plugin.installed, /^supported, update optional, on "Nomad"/u);
        assert.ok(Str.includes("is optional")(supported.plugin.installed));
        assert.equal(supported.status, "needs_sample_note");
        assert.ok(Str.includes("Optional, mention it at most once")(supported.nextStep));
        assert.ok(
          Str.includes(`Manual.snplg ${PLUGIN_RELEASE} adds the Plugins > Open latest`)(
            supported.nextStep,
          ),
        );
        assert.ok(
          Str.includes(
            `Manual.snplg ${PLUGIN_RELEASE} adds the Plugins > Open latest shortcut, a one-tap Plugins > Send review and a list of every document in Manual; updating (plugin.installSteps) keeps pairing and is up to the user.`,
          )(supported.nextStep),
        );
        assert.equal(
          supported.plugin.installed,
          `supported, update optional, on "Nomad" (0.1.0-alpha.3): it reviews PDFs from Home; installing Manual.snplg ${PLUGIN_RELEASE} with installSteps is optional (it adds Open latest, a one-tap Send review and a list of every document); pairing stays`,
        );
        // alpha.3's own screens: Home and Open ›, no Open latest shortcut, no list.
        assert.ok(
          Str.includes(
            'Ask the user to open any notebook or PDF and tap Plugins > Manual: Home shows the latest document, "Welcome to Manual  v1  Open ›"',
          )(supported.nextStep),
        );
        assert.ok(!Str.includes("tap Plugins > Open latest")(supported.nextStep));
        assert.ok(!Str.includes("•••")(supported.nextStep));
        assert.ok(Str.includes("Open ›")(supported.nextStep));
        assert.ok(Str.includes("Review of v1 sent")(supported.nextStep));

        for (const said of [supported.nextStep, supported.plugin.installed]) {
          assert.ok(!Str.includes("cannot review PDFs")(said), said);
          assert.ok(!Str.includes("older than")(said), said);
          assert.ok(!Str.includes("Plans")(said), said);
          assert.ok(!Str.includes("Refresh")(said), said);
        }

        // alpha.4 has Open latest next to Home and reviews PDFs: the update stays optional.
        yield* report(token, "0.1.0-alpha.4");
        const openLatest = yield* setup(agent);

        assert.equal(openLatest.pairedTablets[0]?.pluginVersion, "0.1.0-alpha.4");
        assert.equal(openLatest.pairedTablets[0]?.pluginCurrent, false);
        assert.equal(openLatest.status, "needs_sample_note");
        assert.equal(
          openLatest.plugin.installed,
          `supported, update optional, on "Nomad" (0.1.0-alpha.4): it reviews PDFs from Home and Open latest; installing Manual.snplg ${PLUGIN_RELEASE} with installSteps is optional, never required (it adds a list of every document); pairing stays`,
        );
        assert.ok(
          Str.includes(
            `Optional, mention it at most once, never as a requirement: the Manual plugin on the tablet in use ("Nomad") already reviews PDFs and has Plugins > Open latest, and Manual.snplg ${PLUGIN_RELEASE} adds a list of every document in Manual; updating is optional and keeps pairing (plugin.installSteps), and is up to the user.`,
          )(openLatest.nextStep),
        );
        // Its own screens: Open latest, then Home as the fallback; not alpha.5's list or menu.
        assert.ok(
          Str.includes(
            'Ask the user to open any notebook or PDF and tap Plugins > Open latest: it opens "Welcome to Manual" v1',
          )(openLatest.nextStep),
        );
        assert.ok(
          Str.includes(
            'If nothing opens, as when it was opened before, open Plugins > Manual: Home shows the latest document, "Welcome to Manual  v1  Open ›" (earlier ones are under Documents); tap Open ›',
          )(openLatest.nextStep),
        );
        assert.ok(
          Str.includes(
            'tap Plugins > Send review once: a successful send leaves the PDF open. Manual\'s Home then shows "Review of v1 sent"',
          )(openLatest.nextStep),
        );
        assert.ok(!Str.includes("•••")(openLatest.nextStep));
        assert.ok(!Str.includes("list of every document, newest first")(openLatest.nextStep));
        assert.ok(!Str.includes("adds the Plugins > Open latest")(openLatest.nextStep));

        for (const said of [openLatest.nextStep, openLatest.plugin.installed]) {
          assert.ok(!Str.includes("cannot review PDFs")(said), said);
          assert.ok(!Str.includes("older than")(said), said);
          assert.ok(!Str.includes("first ask the user to install")(said), said);
          assert.ok(!Str.includes("Plans")(said), said);
          assert.ok(!Str.includes("Refresh")(said), said);
          assert.doesNotMatch(said, /downgrade/iu);
        }

        // The release and anything later is current: never a download, never a downgrade.
        for (const version of [
          PLUGIN_RELEASE,
          "0.1.0-alpha.5",
          "0.1.0-alpha.10",
          "0.1.0",
          "0.2.0",
        ]) {
          yield* report(token, version);
          const current = yield* setup(agent);

          assert.equal(current.pairedTablets[0]?.pluginVersion, version);
          assert.equal(current.pairedTablets[0]?.pluginCurrent, true, version);
          assert.match(current.plugin.installed, /^current: .*never ask for the download/u);
          assert.ok(
            Str.includes(`"Nomad" (${version}) runs ${PLUGIN_RELEASE} or later`)(
              current.plugin.installed,
            ),
          );
          assert.ok(!Str.includes("install Manual.snplg")(current.plugin.installed));
          assert.ok(!Str.includes("aside")(current.plugin.installed));
          assert.doesNotMatch(current.nextStep, NO_DOWNLOAD);
          assert.ok(Str.includes("Plugins > Open latest")(current.nextStep));
          assert.ok(Str.includes('tap "Welcome to Manual", whatever its badge')(current.nextStep));
          assert.ok(
            Str.includes(
              'If nothing opens, as when it was opened before, tap Plugins > Manual and Open › next to "Welcome to Manual" v1',
            )(current.nextStep),
          );
          assert.ok(
            Str.includes(
              'Plugins > Manual opens Manual\'s list of every document, newest first: "Welcome to Manual  v1  Open ›"',
            )(current.nextStep),
          );
          assert.ok(
            Str.includes("Manual's list then shows \"Review of v1 sent\" on the document's row")(
              current.nextStep,
            ),
          );
          assert.ok(!Str.includes("Refresh")(current.nextStep));
          assert.doesNotMatch(current.nextStep, BEFORE_LIST);
        }

        // A version that is not semver is neither current nor called older.
        for (const version of ["nightly", "0.1.0-alpha.03", "1.2"]) {
          yield* report(token, version);
          const unknown = yield* setup(agent);

          assert.equal(unknown.pairedTablets[0]?.pluginVersion, version);
          assert.equal(unknown.pairedTablets[0]?.pluginCurrent, false, version);
          assert.equal(
            unknown.plugin.installed,
            `unrecognised on "Nomad" (reports "${version}"): ask the user to install Manual.snplg ${PLUGIN_RELEASE} with installSteps; pairing stays`,
          );
          assert.ok(Str.includes("does not recognise")(unknown.nextStep));
          assert.ok(Str.includes(`install Manual.snplg ${PLUGIN_RELEASE}`)(unknown.nextStep));
          assert.ok(Str.includes("Plans, tap Refresh")(unknown.nextStep));
          assert.ok(!Str.includes("older than")(unknown.nextStep));
          assert.ok(!Str.includes("cannot review PDFs")(unknown.nextStep));
          assert.ok(!Str.includes("Open latest")(unknown.nextStep));
        }

        // Back to a version before alpha.3: legacy again, as before.
        yield* report(token, "0.1.0-alpha.2");
        const legacy = yield* setup(agent);

        assert.match(legacy.plugin.installed, /^outdated on "Nomad" \(0\.1\.0-alpha\.2\)/u);
        assert.ok(Str.includes("cannot review PDFs")(legacy.nextStep));
      }),
    ));

  it("describes the tablet in use and names what each other tablet needs in an aside", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;

        // A legacy tablet (no version) and one on alpha.3, used later: the update is optional.
        const oldCode = yield* newCodeFrom(agent);

        assert.equal((yield* pairWith(oldCode, {}, "Old")).status, 201);

        const homeCode = yield* newCodeFrom(agent, { newCode: true });

        yield* pairReporting(homeCode, "0.1.0-alpha.3", "Home");
        yield* seenAt("Old", 1_000);
        yield* seenAt("Home", 2_000);

        const supported = yield* setup(agent);

        assert.equal(
          supported.plugin.installed,
          `supported, update optional, on "Home" (0.1.0-alpha.3): it reviews PDFs from Home; installing Manual.snplg ${PLUGIN_RELEASE} with installSteps is optional (it adds Open latest, a one-tap Send review and a list of every document); pairing stays (aside: "Old" (older than 0.1.0-alpha.3): cannot review PDFs until Manual.snplg ${PLUGIN_RELEASE} is installed; mention it only if the user uses that tablet)`,
        );
        assert.ok(Str.includes('the tablet in use ("Home")')(supported.nextStep));
        assert.ok(!Str.includes("cannot review PDFs")(supported.nextStep));
        assert.ok(!Str.includes("Plans")(supported.nextStep));

        // A current tablet used last, and an unrecognised one: the current one leads.
        const newCode = yield* newCodeFrom(agent, { newCode: true });

        yield* pairReporting(newCode, "0.2.0", "New");

        const oddCode = yield* newCodeFrom(agent, { newCode: true });

        yield* pairReporting(oddCode, "nightly", "Odd");
        yield* seenAt("Odd", 2_500);
        yield* seenAt("New", 3_000);

        const current = yield* setup(agent);

        assert.deepEqual(
          Arr.map(current.pairedTablets, ({ pluginCurrent }) => pluginCurrent),
          [false, false, true, false],
        );
        assert.equal(
          current.plugin.installed,
          `current: "New" (0.2.0) runs ${PLUGIN_RELEASE} or later, so never ask for the download or install again on that tablet, and never suggest a downgrade (aside: "Home" (0.1.0-alpha.3): reviews PDFs; updating to ${PLUGIN_RELEASE} is optional; "Odd" (reports "nightly"): a version this server does not recognise; installing Manual.snplg ${PLUGIN_RELEASE} is the safe step; "Old" (older than 0.1.0-alpha.3): cannot review PDFs until Manual.snplg ${PLUGIN_RELEASE} is installed; mention it only if the user uses that tablet)`,
        );
        assert.ok(Str.includes("Plugins > Open latest")(current.nextStep));
        assert.ok(Str.includes("Manual's list of every document")(current.nextStep));
        assert.doesNotMatch(current.nextStep, BEFORE_LIST);
        assert.ok(!Str.includes("Optional")(current.nextStep));
        assert.doesNotMatch(current.nextStep, NO_DOWNLOAD);

        // The legacy tablet used since, the current one before it: the legacy one needs the plugin.
        yield* seenAt("Old", 4_000);

        const legacy = yield* setup(agent);

        assert.equal(
          legacy.plugin.installed,
          `outdated on "Old" (older than 0.1.0-alpha.3): ask the user to install Manual.snplg ${PLUGIN_RELEASE} with installSteps; pairing stays (aside: "New" (0.2.0): runs ${PLUGIN_RELEASE} or later; never ask it to install or downgrade; "Home" (0.1.0-alpha.3): reviews PDFs; updating to ${PLUGIN_RELEASE} is optional; "Odd" (reports "nightly"): a version this server does not recognise; installing Manual.snplg ${PLUGIN_RELEASE} is the safe step; mention it only if the user uses that tablet)`,
        );
        assert.ok(
          Str.startsWith(
            `The tablet in use ("Old") runs a Manual plugin older than 0.1.0-alpha.3, which cannot review PDFs: first ask the user to install Manual.snplg ${PLUGIN_RELEASE}`,
          )(legacy.nextStep),
        );
        assert.ok(Str.includes("Plans, tap Refresh")(legacy.nextStep));
        assert.ok(!Str.includes("Open latest")(legacy.nextStep));

        // And back: the current tablet used last leads again, with no download.
        yield* seenAt("New", 5_000);

        const again = yield* setup(agent);

        assert.match(again.plugin.installed, /^current: "New" \(0\.2\.0\)/u);
        assert.ok(Str.includes("Plugins > Open latest")(again.nextStep));
        assert.doesNotMatch(again.nextStep, NO_DOWNLOAD);

        // Two tablets seen at the same moment: the one whose plugin works best leads.
        yield* seenAt("Odd", 5_000);
        assert.match((yield* setup(agent)).plugin.installed, /^current: "New"/u);
        yield* seenAt("Old", 6_000);
        yield* seenAt("Home", 6_000);
        assert.match(
          (yield* setup(agent)).plugin.installed,
          /^supported, update optional, on "Home"/u,
        );
      }),
    ));

  it("forgets the version when a tablet's requests stop reporting one, as a downgrade does", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const code = yield* newCodeFrom(agent);
        const token = yield* pairReporting(code, PLUGIN_RELEASE);

        assert.match((yield* setup(agent)).plugin.installed, /^current/u);

        // A plugin before 0.1.0-alpha.3 sends no header; every later one sends it on every request.
        yield* send("/v1/device/sessions", { headers: bearer(token) });

        const downgraded = yield* setup(agent);

        assert.deepEqual(
          Arr.map(downgraded.pairedTablets, ({ pluginVersion, pluginCurrent }) => [
            pluginVersion,
            pluginCurrent,
          ]),
          [[null, false]],
        );
        assert.match(
          downgraded.plugin.installed,
          /^outdated on "Nomad" \(older than 0\.1\.0-alpha\.3\)/u,
        );
        assert.ok(Str.includes("cannot review PDFs")(downgraded.nextStep));
        assert.ok(Str.includes("Plans, tap Refresh")(downgraded.nextStep));
        assert.ok(!Str.includes("Open latest")(downgraded.nextStep));

        // A malformed or over-long header says nothing reliable: it changes nothing.
        yield* report(token, PLUGIN_RELEASE);
        yield* report(token, `${PLUGIN_RELEASE}.${Str.repeat(40)("a")}`);
        yield* report(token, "<script>");

        const kept = yield* setup(agent);

        assert.equal(kept.pairedTablets[0]?.pluginVersion, PLUGIN_RELEASE);
        assert.equal(kept.pairedTablets[0]?.pluginCurrent, true);
      }),
    ));

  it("never asks the tablet in use for the plugin again once it runs the current one", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;

        // An old tablet first, which reports no version, then a current one, the one in use.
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
        assert.ok(
          Str.includes(
            `(aside: "Nomad" (older than 0.1.0-alpha.3): cannot review PDFs until Manual.snplg ${PLUGIN_RELEASE} is installed;`,
          )(mixed.plugin.installed),
        );

        for (const said of [mixed.nextStep, mixed.status]) {
          assert.ok(!Str.includes("Manual.snplg")(said), said);
          assert.ok(!Str.includes("older than")(said), said);
          assert.doesNotMatch(said, /\b(download|install)/iu);
        }

        // The current tablet's screens: Open latest, or Home and Open ›, never the old Plans tab.
        assert.equal(mixed.status, "needs_sample_note");
        assert.ok(Str.includes("Plugins > Open latest")(mixed.nextStep));
        assert.ok(Str.includes("Open ›")(mixed.nextStep));
        assert.ok(Str.includes("Review of v1 sent")(mixed.nextStep));
        assert.ok(!Str.includes("Refresh")(mixed.nextStep));
        assert.ok(!Str.includes("Open plan PDF")(mixed.nextStep));
      }),
    ));
});
