import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pngOfSize } from "manual/test/fixtures/memory.ts";
import { PLUGIN_RELEASE, PLUGIN_VERSION_HEADER } from "manual/src/protocol/device.ts";
import { SetupAnswer, SetupResult } from "manual/test/fixtures/setup.ts";

import {
  call,
  createSpace,
  decoded,
  deviceGet,
  mcpClient,
  operator,
  pair,
  Paired,
  sendNote,
} from "./fixtures/clients.ts";
import { connectNewWorkspace } from "./fixtures/oauthClient.ts";
import { run, runningStack, stateDirectory } from "./fixtures/stack.ts";

const PLUGIN_URL = "https://downloads.example/Manual.snplg";

const Documents = Schema.Struct({
  documents: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
});

const Annotations = Schema.Struct({
  annotations: Schema.Array(Schema.Struct({ id: Schema.String })),
});

describe("Setting up a hosted workspace", () => {
  it("goes from a Google sign-up to the answered sample with nothing but MCP and the tablet", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory, { env: { MANUAL_PLUGIN_URL: PLUGIN_URL } });
        const { client, space } = yield* connectNewWorkspace(url, "Studio");
        const setup = Effect.map(call(client, "manual_setup", {}, SetupAnswer), ({ data }) => data);

        // Two first requests at once: one sample, and one code of this workspace, given once.
        const [one, other] = yield* Effect.all([setup, setup], { concurrency: 2 });
        const [first, second] = one.pairingCode.new ? [one, other] : [other, one];
        const code = Option.getOrThrow(Option.fromNullOr(first.pairingCode.code));

        assert.equal(first.status, "needs_pairing");
        assert.deepEqual(first.workspace, {
          ready: true,
          name: "Studio",
          serverUrl: null,
          projects: [{ key: "notes", label: "Notes" }],
        });
        assert.ok(!Str.includes("localhost")(first.nextStep));
        assert.ok(!Str.includes("127.0.0.1")(first.nextStep));
        assert.ok(!Str.includes(url)(first.nextStep));
        assert.match(first.nextStep, /not reachable from a tablet/u);
        assert.match(first.nextStep, /docs\/SETUP\.md/u);
        assert.equal(first.plugin.downloadUrl, PLUGIN_URL);
        assert.ok(Str.startsWith(`${space}-`)(code));
        assert.ok(Str.includes(code)(first.nextStep));
        assert.equal(second.pairingCode.new, false);
        assert.equal(second.pairingCode.code, null);
        assert.equal(second.pairingCode.expiresAt, first.pairingCode.expiresAt);
        assert.ok(!Str.includes(code)(second.nextStep));
        assert.equal((yield* pair(url, `${space}-AAAA-BBBB`)).status, 401);

        // One active code per workspace: asked for, a new one replaces it.
        const latest = yield* Effect.map(
          call(client, "manual_setup", { newCode: true }, SetupResult),
          ({ data }) => data,
        );

        assert.equal((yield* pair(url, code)).status, 401);

        // Through the gateway, which rebuilds the request: the plugin's version must come along.
        const answer = yield* pair(url, latest.pairingCode.code, {
          [PLUGIN_VERSION_HEADER]: PLUGIN_RELEASE,
        });

        const tablet = yield* decoded(answer, Paired);

        const reported = (answered: SetupAnswer) =>
          Arr.map(answered.pairedTablets, ({ pluginVersion, pluginCurrent }) => [
            pluginVersion,
            pluginCurrent,
          ]);

        // Pairing alone carried it: no device request has reported it yet.
        const justPaired = yield* setup;

        assert.deepEqual(reported(justPaired), [[PLUGIN_RELEASE, true]]);

        // As the plugin does, every device request reports its version again.
        const listed = yield* deviceGet(url, tablet.token, "/documents", {
          [PLUGIN_VERSION_HEADER]: PLUGIN_RELEASE,
        });

        const { documents } = yield* decoded(listed, Documents);

        assert.deepEqual(
          Arr.map(documents, ({ title }) => title),
          ["Welcome to Manual"],
        );

        const paired = yield* setup;
        const sample = Option.getOrThrow(Option.fromNullOr(paired.sampleDocument));

        assert.deepEqual(
          Arr.map(paired.pairedTablets, ({ pluginVersion, pluginCurrent }) => [
            pluginVersion,
            pluginCurrent,
          ]),
          [[PLUGIN_RELEASE, true]],
        );
        assert.match(paired.plugin.installed, /^current/u);

        assert.equal(paired.status, "needs_sample_note");

        yield* sendNote(url, tablet.token, {
          meta: {
            clientId: "sample-note-1",
            kind: "page",
            target: {
              pageKey: "pk_sample",
              documentId: sample.documentId,
              revision: 1,
              sectionId: "try-it",
            },
            page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
          },
          image: pngOfSize(64),
        });

        const waiting = yield* setup;

        assert.equal(waiting.status, "sample_note_waiting");
        // The multipart upload reported the version too: the tablet is still current.
        assert.deepEqual(reported(waiting), [[PLUGIN_RELEASE, true]]);

        const notes = yield* call(
          client,
          "manual_annotations",
          { sessionId: sample.sessionId },
          Annotations,
        );

        yield* call(
          client,
          "manual_update",
          {
            documentId: sample.documentId,
            baseRevision: 1,
            resolves: Arr.map(notes.data.annotations, ({ id }) => id),
            sections: [{ id: "try-it", title: "Try a pen edit", body: "Remind me in 5 days" }],
          },
          Schema.Struct({ revision: Schema.Literal(2) }),
        );

        assert.equal((yield* setup).status, "ready");
      }),
    ));

  it("says plainly that no plugin link is configured, and serves an operator's workspace too", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const space = yield* createSpace(url, "Operated");

        const issued = yield* operator(url, "POST", `/spaces/${space}/agent-tokens`, {
          name: "agent",
        });

        const { token } = yield* decoded(issued, Schema.Struct({ token: Schema.String }));
        const client = yield* mcpClient(url, token);
        const { data } = yield* call(client, "manual_setup", {}, SetupResult);

        assert.equal(data.plugin.downloadUrl, null);
        assert.match(data.nextStep, /No download link is configured on this server/u);
        assert.equal(data.sampleDocument?.title, "Welcome to Manual");
      }),
    ));

  it("gives the server URL only when MANUAL_PUBLIC_URL is a tablet-reachable https origin", () =>
    run(
      Effect.gen(function* () {
        const publicDir = yield* stateDirectory;
        const publicOrigin = "https://manual.example.com";

        const publicUrl = yield* runningStack(publicDir, {
          env: { MANUAL_PUBLIC_URL: publicOrigin, MANUAL_PLUGIN_URL: PLUGIN_URL },
        });

        const publicSpace = yield* createSpace(publicUrl, "Hosted");

        const publicIssued = yield* operator(
          publicUrl,
          "POST",
          `/spaces/${publicSpace}/agent-tokens`,
          { name: "agent" },
        );

        const publicToken = (yield* decoded(publicIssued, Schema.Struct({ token: Schema.String })))
          .token;

        const publicClient = yield* mcpClient(publicUrl, publicToken);
        const publicSetup = yield* call(publicClient, "manual_setup", {}, SetupResult);

        assert.equal(publicSetup.data.workspace.serverUrl, publicOrigin);
        assert.ok(Str.includes(publicOrigin)(publicSetup.data.nextStep));
        assert.ok(Str.startsWith(`${publicSpace}-`)(publicSetup.data.pairingCode.code));

        const loopbackDir = yield* stateDirectory;

        const loopbackUrl = yield* runningStack(loopbackDir, {
          env: { MANUAL_PUBLIC_URL: "http://localhost:1338" },
        });

        const loopbackSpace = yield* createSpace(loopbackUrl, "LocalDev");

        const loopbackIssued = yield* operator(
          loopbackUrl,
          "POST",
          `/spaces/${loopbackSpace}/agent-tokens`,
          { name: "agent" },
        );

        const loopbackToken = (yield* decoded(
          loopbackIssued,
          Schema.Struct({ token: Schema.String }),
        )).token;

        const loopbackClient = yield* mcpClient(loopbackUrl, loopbackToken);
        const loopbackSetup = yield* call(loopbackClient, "manual_setup", {}, SetupResult);

        assert.equal(loopbackSetup.data.workspace.serverUrl, null);
        assert.ok(!Str.includes("localhost")(loopbackSetup.data.nextStep));
        assert.match(loopbackSetup.data.nextStep, /not reachable from a tablet/u);
        assert.match(loopbackSetup.data.nextStep, /docs\/SETUP\.md/u);
        assert.ok(Str.startsWith(`${loopbackSpace}-`)(loopbackSetup.data.pairingCode.code));
      }),
    ));
});
