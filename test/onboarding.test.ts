import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Clock, Effect, FileSystem, Option, Result, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";

import { appConfig, nodeApp } from "./fixtures/node/app.ts";
import { Database } from "../src/core/sql.ts";
import { normalizeSource } from "../src/core/document.ts";
import { jsonText } from "../src/core/json.ts";
import { Repository } from "../src/core/store.ts";
import { tabletReachableUrl } from "../src/onboarding/mcp.ts";
import { SAMPLE_DOCUMENT } from "../src/onboarding/sample.ts";
import { layoutSection } from "../src/render/render.ts";
import { pngOfSize } from "./fixtures/memory.ts";
import { MIGRATION_RECORDS } from "./fixtures/sqlite.ts";
import { SetupAnswer, SetupResult } from "./fixtures/setup.ts";
import { bearer, bodyOf, inWorker, ORIGIN, rpc, send, workerHost } from "./fixtures/worker.ts";

const PLUGIN_URL = "https://downloads.example/Manual.snplg";

const ToolAnswer = Schema.Struct({ result: Schema.Struct({ structuredContent: SetupAnswer }) });

const agentToken = Effect.map(Repository, (store) => store.createAgentToken("agent").token);

const setup = (agent: string, args: { readonly newCode?: boolean } = {}) =>
  Effect.gen(function* () {
    const response = yield* rpc(agent, "manual_setup", args);
    const answer = yield* bodyOf(response, ToolAnswer);

    return answer.result.structuredContent;
  });

/** The code an answer issued: only an answer that made a new one shows it. */
const issued = (answer: SetupAnswer) =>
  Option.getOrThrow(Option.fromNullOr(answer.pairingCode.code));

/** A setup call that must issue a code, and that code. */
const newCodeFrom = (agent: string, args: { readonly newCode?: boolean } = {}) =>
  Effect.map(setup(agent, args), issued);

const pairWith = (code: string) =>
  Effect.gen(function* () {
    const body = yield* jsonText({ code, deviceName: "Nomad" });

    return yield* send("/v1/pair", { method: "POST", body });
  });

const pairedToken = (code: string) =>
  Effect.gen(function* () {
    const response = yield* pairWith(code);

    assert.equal(response.status, 201);

    return (yield* bodyOf(response, Schema.Struct({ token: Schema.String }))).token;
  });

const titles = Effect.map(Repository, (store) =>
  Arr.map(store.listDocuments(), (document) => document.title),
);

const titlesIn = (host: ReturnType<typeof workerHost>) =>
  Effect.promise(() => inWorker(titles, host));

const removeEverything = Effect.map(Database, (db) =>
  db.transactionSync(() => {
    db.sql.exec("DELETE FROM revisions");
    db.sql.exec("DELETE FROM documents");
    db.sql.exec("DELETE FROM sessions");
  }),
);

describe("manual_setup", () => {
  it("leads from an unpaired tablet to the answered sample, telling only what it can see", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const start = yield* setup(agent);

        assert.equal(start.status, "needs_pairing");
        assert.deepEqual(start.pairedTablets, []);
        assert.match(start.plugin.installed, /^unknown/u);
        assert.ok(Str.includes(issued(start))(start.nextStep));
        assert.ok(Str.includes(start.pairingCode.expiresAt ?? "")(start.nextStep));
        assert.ok(Str.includes("Settings (the ⚙ button at the top)")(start.nextStep));
        // No tablet has reported a version yet: the route holds on any plugin.
        assert.ok(
          Str.includes(
            "Open any notebook and tap Plugins > Manual. A new tablet on 0.1.0-alpha.5 or later opens on Pair with Manual; on earlier plugins tap Settings (the ⚙ button at the top). Then",
          )(start.nextStep),
        );
        assert.ok(!Str.includes("•••")(start.nextStep));
        assert.ok(Str.includes(ORIGIN)(start.nextStep));

        const tablet = yield* pairedToken(issued(start));
        const paired = yield* setup(agent);
        const sample = Option.getOrThrow(Option.fromNullOr(paired.sampleDocument));

        assert.equal(paired.status, "needs_sample_note");
        assert.equal(paired.pairedTablets[0]?.name, "Nomad");
        // This tablet's plugin says no version: it is older than the one that reviews PDFs.
        assert.match(paired.plugin.installed, /^outdated on "Nomad"/u);
        assert.equal(paired.pairedTablets[0]?.pluginVersion, null);
        assert.ok(Str.includes("older than 0.1.0-alpha.3")(paired.nextStep));
        assert.ok(Str.includes(sample.title)(paired.nextStep));
        // Only for such a tablet does setup describe the old plugin's Plans tab.
        assert.ok(Str.includes("Plans, tap Refresh")(paired.nextStep));
        assert.ok(Str.includes(`tap Open v1 PDF under "${sample.title}"`)(paired.nextStep));
        assert.ok(!Str.includes("Open ›")(paired.nextStep));
        assert.ok(Str.includes("Plugins > Send review")(paired.nextStep));
        assert.doesNotMatch(paired.nextStep, /\bannotate\b/iu);
        assert.doesNotMatch(paired.nextStep, /Plugins > Send(?! review)/u);

        const form = new FormData();

        const meta = yield* jsonText({
          clientId: "sample-note-1",
          kind: "page",
          target: {
            pageKey: "pk_sample",
            documentId: sample.documentId,
            revision: 1,
            sectionId: "try-it",
          },
          page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
        });

        form.set("meta", meta);
        form.set("image", new Blob([pngOfSize(64)], { type: "image/png" }), "page.png");

        const sent = yield* send("/v1/device/prompts", {
          method: "POST",
          headers: bearer(tablet),
          body: form,
        });

        assert.equal(sent.status, 202);
        const waiting = yield* setup(agent);

        assert.equal(waiting.status, "sample_note_waiting");
        assert.ok(Str.includes(sample.sessionId)(waiting.nextStep));
        assert.ok(Str.includes('"resolves"')(waiting.nextStep));
        assert.ok(Str.includes("Open v2 PDF")(waiting.nextStep));
        assert.ok(Str.includes("Open plan PDF")(waiting.nextStep));

        // Read but not answered yet, as after an interrupted turn: it still waits.
        const read = yield* rpc(agent, "manual_annotations", { sessionId: sample.sessionId });

        const notes = yield* bodyOf(
          read,
          Schema.Struct({
            result: Schema.Struct({
              structuredContent: Schema.Struct({
                annotations: Schema.Array(Schema.Struct({ id: Schema.String })),
              }),
            }),
          }),
        );

        assert.equal((yield* setup(agent)).status, "sample_note_waiting");

        yield* rpc(agent, "manual_update", {
          documentId: sample.documentId,
          baseRevision: 1,
          resolves: Arr.map(notes.result.structuredContent.annotations, ({ id }) => id),
          sections: [{ id: "try-it", title: "Try a pen edit", body: "Remind me in 5 days" }],
        });

        const answered = yield* setup(agent);

        assert.equal(answered.status, "ready");
        assert.match(answered.nextStep, /version 2 of "Welcome to Manual"/u);
        // PDFs first, in the one project there is, without asking the user to choose one.
        assert.ok(Str.includes("Hand it over as an ordinary PDF")(answered.nextStep));
        assert.ok(
          Str.includes(`projectKey "${answered.workspace.projects[0]?.key ?? ""}"`)(
            answered.nextStep,
          ),
        );
        assert.ok(Str.includes("use it without asking")(answered.nextStep));
        assert.ok(
          Str.includes("never ask the user to choose or create a project")(answered.nextStep),
        );
        assert.ok(Str.includes("Open v2 PDF")(answered.nextStep));
        assert.ok(Str.includes("Open plan PDF")(answered.nextStep));

        // A second tablet, or the same one after a reinstall, pairs without an operator.
        // Status calls give no new code. A second tablet, or the same one after a reinstall, asks for
        // one and pairs without an operator.
        assert.equal(answered.pairingCode.code, null);
        const another = yield* newCodeFrom(agent, { newCode: true });

        yield* pairedToken(another);
        assert.equal((yield* setup(agent)).pairedTablets.length, 2);
      }),
    ));

  it("counts and fetches unresolved notes for the sample document only", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const start = yield* setup(agent);
        const tablet = yield* pairedToken(issued(start));
        const sample = Option.getOrThrow(Option.fromNullOr(start.sampleDocument));

        const publishedRes = yield* rpc(agent, "manual_publish", {
          sessionId: sample.sessionId,
          title: "My real plan",
          sections: [{ id: "one", title: "One", body: "Keep me" }],
        });

        const published = yield* bodyOf(
          publishedRes,
          Schema.Struct({
            result: Schema.Struct({
              structuredContent: Schema.Struct({ documentId: Schema.String }),
            }),
          }),
        );

        const otherDocId = published.result.structuredContent.documentId;

        const sendNoteFor = (clientId: string, documentId: string, sectionId: string) =>
          Effect.gen(function* () {
            const form = new FormData();

            const meta = yield* jsonText({
              clientId,
              kind: "page",
              target: { pageKey: `pk_${clientId}`, documentId, revision: 1, sectionId },
              page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
            });

            form.set("meta", meta);
            form.set("image", new Blob([pngOfSize(64)], { type: "image/png" }), "page.png");

            const sent = yield* send("/v1/device/prompts", {
              method: "POST",
              headers: bearer(tablet),
              body: form,
            });

            assert.equal(sent.status, 202);
          });

        // A note on another document in the sample's session must not trigger sample_note_waiting.
        yield* sendNoteFor("other-doc-note", otherDocId, "one");

        const afterOther = yield* setup(agent);
        const sampleAfterOther = Option.getOrThrow(Option.fromNullOr(afterOther.sampleDocument));

        assert.equal(sampleAfterOther.unresolvedNotes, 0);
        assert.equal(afterOther.status, "ready");
        assert.ok(!Str.includes(sample.title)(afterOther.nextStep));

        // A note on the sample itself triggers sample_note_waiting and filters manual_annotations by documentId.
        yield* sendNoteFor("sample-doc-note", sample.documentId, "try-it");

        const waiting = yield* setup(agent);
        const sampleWaiting = Option.getOrThrow(Option.fromNullOr(waiting.sampleDocument));

        assert.equal(sampleWaiting.unresolvedNotes, 1);
        assert.equal(waiting.status, "sample_note_waiting");
        assert.ok(Str.includes(`"documentId": "${sample.documentId}"`)(waiting.nextStep));

        const readSample = yield* rpc(agent, "manual_annotations", {
          sessionId: sample.sessionId,
          documentId: sample.documentId,
          status: "unresolved",
          includePageImages: true,
        });

        const found = yield* bodyOf(
          readSample,
          Schema.Struct({
            result: Schema.Struct({
              structuredContent: Schema.Struct({
                annotations: Schema.Array(
                  Schema.Struct({
                    id: Schema.String,
                    target: Schema.Struct({ documentId: Schema.NullOr(Schema.String) }),
                  }),
                ),
              }),
            }),
          }),
        );

        assert.equal(found.result.structuredContent.annotations.length, 1);
        assert.equal(
          found.result.structuredContent.annotations[0]?.target.documentId,
          sample.documentId,
        );
        // Updating without passing resolves leaves the sample note open (and bumps the version).
        yield* rpc(agent, "manual_update", {
          documentId: sample.documentId,
          baseRevision: 1,
          sections: [{ id: "try-it", title: "Try a pen edit", body: "Remind me in 5 days" }],
        });

        const stillWaiting = yield* setup(agent);

        assert.equal(stillWaiting.status, "sample_note_waiting");
        assert.ok(Str.includes('"resolves"')(stillWaiting.nextStep));
        assert.ok(Str.includes("Open v3 PDF")(stillWaiting.nextStep));
        assert.ok(Str.includes("Open plan PDF")(stillWaiting.nextStep));

        // Passing resolves clears sample_note_waiting and moves setup to ready.
        yield* rpc(agent, "manual_update", {
          documentId: sample.documentId,
          baseRevision: 2,
          resolves: Arr.map(found.result.structuredContent.annotations, ({ id }) => id),
          sections: [{ id: "try-it", title: "Try a pen edit", body: "Remind me in 5 days." }],
        });

        const resolved = yield* setup(agent);

        assert.equal(resolved.status, "ready");
      }),
    ));

  it("is safe to repeat: one code, given once, kept until used, and none stored readably", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const first = yield* newCodeFrom(agent);
        const again = yield* setup(agent);

        assert.equal(again.pairingCode.code, null);

        const stored = yield* Effect.flatMap(Database, (db) =>
          jsonText(db.sql.exec("SELECT * FROM pairing_codes").toArray()),
        );

        assert.ok(
          !Str.includes(first)(stored) && !Str.includes(Str.replace("-", "")(first))(stored),
        );
        assert.equal((yield* pairWith("AAAA-BBBB")).status, 401);

        // The repeated call replaced nothing: the first code pairs, once.
        yield* pairedToken(first);
        assert.equal((yield* pairWith(first)).status, 401);
      }),
    ));

  it("refuses an expired code, forgets it, and hands out one that works", () =>
    inWorker(
      Effect.gen(function* () {
        const agent = yield* agentToken;
        const db = yield* Database;
        const expired = yield* newCodeFrom(agent);

        db.sql.exec("UPDATE pairing_codes SET expires_at = 0");
        assert.equal((yield* pairWith(expired)).status, 401);

        const fresh = yield* newCodeFrom(agent);

        assert.equal(db.sql.exec("SELECT code_hash FROM pairing_codes").toArray().length, 1);
        yield* pairedToken(fresh);
      }),
    ));

  it("gives the configured plugin link without promising it, and says plainly when there is none", () =>
    Effect.gen(function* () {
      const [without, configured] = yield* Effect.all(
        [
          Effect.promise(() => inWorker(Effect.flatMap(agentToken, setup))),
          Effect.promise(() =>
            inWorker(
              Effect.flatMap(agentToken, setup),
              workerHost(undefined, { pluginUrl: Option.some(PLUGIN_URL) }),
            ),
          ),
        ],
        { concurrency: 2 },
      );

      assert.equal(without.plugin.downloadUrl, null);
      assert.match(without.nextStep, /No download link is configured on this server/u);
      assert.equal(configured.plugin.downloadUrl, PLUGIN_URL);
      assert.ok(Str.includes(PLUGIN_URL)(configured.nextStep));
      assert.match(configured.nextStep, /has not checked that it works/u);
    }).pipe(Effect.runPromise));

  it("works on a local Manual with its own settings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-setup-" });

      const settings = appConfig({
        dataDir,
        projects: [{ key: "demo", label: "Demo" }],
        pluginUrl: Option.some(PLUGIN_URL),
      });

      const app = yield* Effect.acquireRelease(
        Effect.promise(() => nodeApp(settings)),
        (running) => Effect.promise(() => running.close()),
      );

      const { url } = yield* Effect.promise(() => app.listen());
      const { token } = app.store.createAgentToken("agent");

      const client = yield* Effect.acquireRelease(
        Effect.sync(() => new Client({ name: "setup", version: "1.0.0" })),
        (connected) => Effect.promise(() => connected.close()),
      );

      const answer = yield* Effect.promise(() =>
        client
          .connect(
            new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
              requestInit: { headers: bearer(token) },
            }),
          )
          .then(() => client.callTool({ name: "manual_setup" })),
      );

      const result = yield* Schema.decodeUnknownEffect(SetupResult)(answer.structuredContent);

      assert.equal(result.status, "needs_pairing");
      assert.equal(result.plugin.downloadUrl, PLUGIN_URL);
      // No publicBaseUrl: loopback is no address for a tablet, so none is made up.
      assert.equal(result.workspace.serverUrl, null);
      assert.ok(!Str.includes("127.0.0.1")(result.nextStep));
      assert.match(result.nextStep, /this server does not know it/u);
      assert.match(result.nextStep, /not reachable from a tablet/u);
      assert.match(result.pairingCode.code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/u);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise));

  it("refuses loopback, local-name and http addresses as tablet URLs and plugin links on local Manual", () =>
    Effect.gen(function* () {
      const unreachableOrigins = [
        "http://manual.example",
        "http://127.0.0.1:8787",
        "http://localhost:8787",
        "https://localhost:8443",
        "https://sub.localhost:8443",
        "https://127.0.0.1:8443",
        "https://127.0.0.2:8443",
        "https://0.0.0.0:8443",
        "https://0.0.0.1:8443",
        "https://169.254.1.1:8443",
        "https://169.254.169.254",
        "https://10.0.0.1:8443",
        "https://172.16.0.1:8443",
        "https://172.31.255.254:8443",
        "https://192.168.1.1:8443",
        "https://[::1]:8443",
        "https://[fe80::1]:8443",
        "https://[febf::1]:8443",
        "https://[fc00::1]:8443",
        "https://[fd12:3456::1]:8443",
        "https://[::ffff:169.254.1.1]:8443",
        "https://[::ffff:10.0.0.1]:8443",
        "https://[::ffff:192.168.1.1]:8443",
        "https://my-mac.local:8443",
        "https://macbook:8443",
        "https://manual.internal:8443",
        "https://manual.lan:8443",
      ];

      const callSetup = Effect.gen(function* () {
        const agent = yield* agentToken;

        const body = yield* jsonText({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "manual_setup", arguments: {} },
        });

        const response = yield* send("/mcp", {
          method: "POST",
          headers: { ...bearer(agent), "content-type": "application/json" },
          body,
        });

        return (yield* bodyOf(response, ToolAnswer)).result.structuredContent;
      });

      for (const badOrigin of unreachableOrigins) {
        const result = yield* Effect.promise(() =>
          inWorker(callSetup, workerHost(undefined, { publicBaseUrl: Option.some(badOrigin) })),
        );

        assert.equal(result.workspace.serverUrl, null, `expected null serverUrl for ${badOrigin}`);
        assert.ok(
          !Str.includes(badOrigin)(result.nextStep),
          `expected nextStep not to include ${badOrigin}`,
        );
        assert.match(result.nextStep, /not reachable from a tablet/u);
        assert.match(result.nextStep, /docs\/SETUP\.md/u);
        assert.match(issued(result), /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/u);
      }

      const reachable = yield* Effect.promise(() =>
        inWorker(
          callSetup,
          workerHost(undefined, {
            publicBaseUrl: Option.some("https://mac.tailnet.ts.net:8443"),
          }),
        ),
      );

      assert.equal(reachable.workspace.serverUrl, "https://mac.tailnet.ts.net:8443");
      assert.ok(Str.includes("https://mac.tailnet.ts.net:8443")(reachable.nextStep));

      for (const badPluginUrl of [
        "http://downloads.example/Manual.snplg",
        "https://localhost:8443/Manual.snplg",
        "https://127.0.0.1/Manual.snplg",
        "https://169.254.1.1/Manual.snplg",
        "https://[fe80::1]/Manual.snplg",
        "https://[fc00::1]/Manual.snplg",
        "https://10.0.0.1/Manual.snplg",
        "https://192.168.1.1/Manual.snplg",
        "https://my-mac.local/Manual.snplg",
      ]) {
        assert.ok(
          Option.isNone(tabletReachableUrl(badPluginUrl)),
          `expected ${badPluginUrl} to be rejected`,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise));
});

describe("The sample document", () => {
  it("is in a new workspace before anyone asks, and fits one page", () =>
    inWorker(
      Effect.gen(function* () {
        const store = yield* Repository;
        const [sample] = store.listDocuments();
        const [section] = normalizeSource(SAMPLE_DOCUMENT.title, SAMPLE_DOCUMENT.sections).sections;

        assert.equal(sample?.title, SAMPLE_DOCUMENT.title);
        assert.ok(section !== undefined);
        assert.ok(Str.includes("Plugins > Send review")(section.body));
        assert.ok(Str.includes("Welcome to Manual v2. Tap Open ›")(section.body));
        // True on every plugin that reviews PDFs: Home before 0.1.0-alpha.5, the list from it.
        assert.ok(
          Str.includes("Tap Plugins > Manual. The newest document is at the top")(section.body),
        );
        assert.ok(!Str.includes("Home")(section.body));
        assert.ok(!Str.includes("Documents")(section.body));
        assert.ok(!Str.includes("Refresh")(section.body));
        assert.ok(!Str.includes("Open plan PDF")(section.body));
        assert.ok(Str.includes("Read my notes and revise the plan.")(section.body));
        assert.doesNotMatch(section.body, /Plugins > Send(?! review)/u);
        assert.doesNotMatch(section.body, /\bannotate\b/iu);
        assert.ok(Str.includes("Send review")(section.figure?.caption ?? ""));

        const { height } = layoutSection(
          {
            documentId: sample.id,
            docTitle: sample.title,
            revision: 1,
            section,
            annotationImage: () => null,
          },
          "monospace",
        );

        assert.ok(height <= 1872, `${height} px is more than one Nomad page`);
      }),
    ));

  it("never joins documents that were there before it", () =>
    Effect.gen(function* () {
      const host = workerHost();

      // A workspace from before the sample, and from before the event log.
      const older = Effect.gen(function* () {
        const db = yield* Database;
        const store = yield* Repository;

        yield* removeEverything;
        store.publish({
          binding: { projectKey: "locus", agentId: "agt_old" },
          title: "Rollout plan",
          sections: [{ title: "Plan", body: "Start small" }],
          resolves: [],
          note: null,
        });
        db.sql.exec("DELETE FROM events");
      });

      yield* Effect.promise(() => inWorker(older, host));

      const present = yield* titlesIn(host);

      assert.deepEqual(present, ["Rollout plan"]);
    }).pipe(Effect.runPromise));

  it("stays away once removed, even after the event log forgot it", () =>
    Effect.gen(function* () {
      const host = workerHost();

      yield* Effect.promise(() => inWorker(removeEverything, host));

      const removed = yield* titlesIn(host);

      assert.deepEqual(removed, []);

      const forget = Effect.map(Database, (db) => {
        db.sql.exec("UPDATE event_state SET pruned_through_seq = (SELECT max(seq) FROM events)");
        db.sql.exec("DELETE FROM events");
      });

      yield* Effect.promise(() => inWorker(forget, host));

      const later = Effect.gen(function* () {
        const { sampleDocument, status } = yield* Effect.flatMap(agentToken, setup);

        return { sampleDocument, status, titles: yield* titles };
      });

      const found = yield* Effect.promise(() => inWorker(later, host));

      assert.deepEqual(found, {
        sampleDocument: null,
        status: "needs_pairing",
        titles: [],
      });
    }).pipe(Effect.runPromise));

  it("waits for a first project, which manual_setup asks for", () =>
    Effect.gen(function* () {
      const empty = workerHost(undefined, { projects: [] });

      const asked = yield* Effect.promise(() => inWorker(Effect.flatMap(agentToken, setup), empty));

      assert.equal(asked.status, "needs_project");
      assert.equal(asked.workspace.ready, false);
      assert.equal(asked.sampleDocument, null);

      const present = yield* titlesIn({ ...workerHost(), storage: empty.storage });

      assert.deepEqual(present, ["Welcome to Manual"]);
    }).pipe(Effect.runPromise));

  it("is published once when several processes start on a new workspace at the same moment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const script = fileURLToPath(new URL("./fixtures/firstStart.ts", import.meta.url));

      const startTogether = (dataDir: string) =>
        Effect.gen(function* () {
          const startAt = (yield* Clock.currentTimeMillis) + 1500;

          const results = yield* Effect.forEach(
            Arr.range(1, 4),
            (index) =>
              Effect.gen(function* () {
                const child = yield* ChildProcess.make(
                  process.execPath,
                  [script, dataDir, String(startAt)],
                  { forceKillAfter: "5 seconds" },
                );

                const { code, stderr } = yield* Effect.all(
                  {
                    stderr: child.stderr.pipe(Stream.decodeText, Stream.mkString),
                    code: child.exitCode,
                  },
                  { concurrency: 2 },
                );

                return { index, code: Number(code), stderr: Str.trim(stderr) };
              }),
            { concurrency: "unbounded" },
          );

          const failures = Arr.filterMap(results, ({ code, index, stderr }) =>
            code === 0
              ? Result.failVoid
              : Result.succeed(`child ${index} exited ${code}:\n${stderr}`),
          );

          assert.deepEqual(
            Arr.map(results, ({ code }) => code),
            [0, 0, 0, 0],
            Arr.join(failures, "\n\n"),
          );

          const after = yield* Effect.acquireRelease(
            Effect.promise(() => nodeApp(appConfig({ dataDir }))),
            (app) => Effect.promise(() => app.close()),
          );

          assert.equal(after.store.listDocuments().length, 1);

          // Each migration ran once, whichever process got to it.
          const history = after.db.sql
            .exec<{ name: string }>('SELECT name FROM "__alchemy_migrations" ORDER BY id')
            .toArray();

          assert.deepEqual(
            Arr.map(history, ({ name }) => name),
            Arr.map(MIGRATION_RECORDS, ({ name }) => name),
          );
        });

      // 1) A brand-new data directory with no database file yet.
      const freshDir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-first-start-fresh-" });

      yield* startTogether(freshDir);

      // 2) An existing database that has the schema, but no sample yet (no project earlier).
      const existingDir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-first-start-" });
      const empty = yield* Effect.promise(() => nodeApp(appConfig({ dataDir: existingDir })));

      yield* Effect.promise(() => empty.close());
      yield* startTogether(existingDir);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise));
});
