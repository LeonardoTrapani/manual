/**
 * First use of Manual, as `manual_setup` leads it: pair a tablet with the returned code, then take
 * the sample document through one full round. The expired code has its own server, because only there
 * can the clock move past the code's ten minutes.
 */

import type { AddressInfo } from "node:net";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { TestClock } from "effect/testing";

import { call, mcpClient } from "../../../apps/cloud/test/fixtures/clients.ts";
import { ServiceLayer } from "../../../src/api/layer.ts";
import { Blobs } from "../../../src/core/blobs.ts";
import { ManualConfig } from "../../../src/core/config.ts";
import { DispatchSettings } from "../../../src/core/dispatcher.ts";
import { NoHost, ThreadBinder, ThreadWaker } from "../../../src/core/host.ts";
import { Repository } from "../../../src/core/store.ts";
import { nodeDatabaseLayer } from "../../../src/db.ts";
import { FileLinkRouter } from "../../../src/files/links.ts";
import { nodeServer, NodeRequests } from "../../../src/http.ts";
import { WebhookEvents } from "../../../src/mcp/events.ts";
import { SetupEnvironment } from "../../../src/onboarding/mcp.ts";
import { FIGURE_ITEMS, SAMPLE_DOCUMENT } from "../../../src/onboarding/sample.ts";
import { resvgRasterizerLayer } from "../../../src/render/resvg.ts";
import { SetupResult } from "../../../test/fixtures/setup.ts";
import { SupernoteDevice } from "../src/device.ts";
import { compareInk } from "../src/inkProof.ts";
import { NetworkController } from "../src/network.ts";
import { decodePng } from "../src/png.ts";
import type { ProofRecorder } from "../src/proof.ts";
import type { StrokeInput } from "../src/types.ts";

/** Configuration only: nothing downloads it. */
export const PLUGIN_URL = "https://downloads.example/Manual.snplg";

const REFUSED = /Pairing code is invalid, used or expired/u;

export class OnboardingError extends Schema.TaggedError<
  OnboardingError,
  { readonly brand: unique symbol }
>()("OnboardingError", { message: Schema.String }) {}

const failed = (cause: unknown) => OnboardingError.make({ message: String(cause) });

const check = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.fail(OnboardingError.make({ message }));

export const manualSetup = (agent: Client) =>
  call(agent, "manual_setup", {}, SetupResult).pipe(
    Effect.mapBoth({ onSuccess: ({ data }) => data, onFailure: failed }),
  );

/** Asks for setup and insists on where it stands. */
const setupAt = (agent: Client, status: SetupResult["status"]) =>
  Effect.tap(manualSetup(agent), (setup) =>
    check(setup.status === status, `Expected manual_setup to say ${status}, got ${setup.status}`),
  );

const openSettings = (tablet: SupernoteDevice) =>
  Effect.gen(function* () {
    yield* tablet.waitForText("Settings");
    yield* tablet.tap("Settings");
    yield* tablet.waitForText("Connect Manual server");
  });

const enterCode = (tablet: SupernoteDevice, origin: string, code: string, answer: RegExp) =>
  Effect.gen(function* () {
    yield* tablet.type("https://machine.example.ts.net:8443", origin);
    yield* tablet.type("HA6S-JSAY", code);
    yield* tablet.type("Nomad", "Nomad");
    yield* tablet.tap("Pair");
    yield* tablet.waitForText(answer);
  });

const openSample = (tablet: SupernoteDevice, version: string) =>
  Effect.gen(function* () {
    const before = tablet.currentFile().filePath;

    yield* tablet.tap("Refresh");
    yield* tablet.tap(/^Plans/u);
    yield* tablet.waitForText(version);
    yield* tablet.tap(SAMPLE_DOCUMENT.title);
    yield* tablet.waitForText(`SECTIONS · REVISION ${version}`);
    yield* tablet.tap("Open & annotate");

    yield* tablet.waitFor(
      () => !tablet.core.isPluginViewVisible() && tablet.currentFile().filePath !== before,
      { label: `open the sample's ${version}` },
    );

    return tablet.currentFile().filePath;
  });

/** Crosses out the card's 3 and writes 5 above it. */
const PEN_EDIT: ReadonlyArray<StrokeInput> = [
  {
    id: "cross-a",
    points: [
      { x: 473, y: 318, pressure: 0.72 },
      { x: 513, y: 368, pressure: 0.78 },
    ],
  },
  {
    id: "cross-b",
    points: [
      { x: 513, y: 318, pressure: 0.72 },
      { x: 473, y: 368, pressure: 0.78 },
    ],
  },
  {
    id: "five",
    points: [
      { x: 520, y: 248, pressure: 0.75 },
      { x: 478, y: 248, pressure: 0.78 },
      { x: 476, y: 274, pressure: 0.8 },
      { x: 514, y: 276, pressure: 0.82 },
      { x: 516, y: 304, pressure: 0.78 },
      { x: 474, y: 306, pressure: 0.74 },
    ],
  },
];

/** The changed words of the answer, by the id of the figure's item. */
const ANSWER = new Map([
  ["reminder", "Remind me in 5 days"],
  ["hint", "Changed as you wrote. Your handwriting is still on version 1."],
]);

const answeredSections = Arr.map(SAMPLE_DOCUMENT.sections, (section) => ({
  ...section,
  body: "3 days is now 5 days. Mark this page again if you want another change.",
  figure: {
    ...section.figure,
    caption: "Changed from your handwritten note",
    [FIGURE_ITEMS]: Arr.map(section.figure[FIGURE_ITEMS], (item) =>
      item.type === "text" ? { ...item, text: ANSWER.get(item.id) ?? item.text } : item,
    ),
  },
}));

const Notes = Schema.Struct({ annotations: Schema.Array(Schema.Struct({ id: Schema.String })) });

const Revised = Schema.Struct({ revision: Schema.Finite });

interface FirstUse {
  readonly space: string;
  readonly origin: string;
  /** The answer to the workspace's first `manual_setup`. */
  readonly first: SetupResult;
  readonly agent: Client;
  readonly tablet: SupernoteDevice;
  readonly network: NetworkController;
  readonly recorder: ProofRecorder;
}

const pairTablet = ({ agent, first, origin, recorder, space, tablet }: FirstUse) =>
  Effect.gen(function* () {
    yield* check(first.status === "needs_pairing", `Expected needs_pairing, got ${first.status}`);
    yield* check(first.plugin.downloadUrl === PLUGIN_URL, "Expected the configured plugin link");

    const second = yield* setupAt(agent, "needs_pairing");

    yield* check(
      second.pairingCode.code !== first.pairingCode.code,
      "Expected a second manual_setup to add a code",
    );

    recorder.record({
      id: "manual-setup",
      title: "Sign in with OAuth and ask manual_setup, twice",
      actor: "agent",
      summary:
        "The agent signed in with a passkey and consent, then called manual_setup. A second call before pairing added another code.",
      assertions: [
        "Both answers say needs_pairing and carry the configured plugin link",
        "Each answer has a code of its own",
      ],
    });

    yield* openSettings(tablet);
    yield* enterCode(tablet, origin, `${space}-AAAA-BBBB`, REFUSED);
    yield* enterCode(tablet, origin, first.pairingCode.code, /Paired with/u);

    recorder.record({
      id: "pair-tablet-1",
      title: "Refuse a wrong code, then pair with the first one",
      actor: "tablet",
      summary:
        "The plugin's own Settings screen refused a wrong code, then paired with the code of the first manual_setup call.",
      assertions: [
        "Wrong code: invalid, used or expired",
        "The second manual_setup call left the first code working",
        `Registered toolbar & lasso buttons: ${tablet.registeredButtons().length}`,
      ],
    });
  });

const isDelivered = (entry: { readonly url: string; readonly status?: number }) =>
  Str.includes("/v1/device/prompts")(entry.url) && entry.status === 202;

const answerSample = ({ agent, network, recorder, tablet }: FirstUse) =>
  Effect.gen(function* () {
    const paired = yield* setupAt(agent, "needs_sample_note");
    const sample = yield* Effect.mapError(Effect.fromNullishOr(paired.sampleDocument), failed);

    yield* check(
      Str.includes(`tap Open plan PDF under "${sample.title}"`)(paired.nextStep) &&
        Str.includes("Plugins > Send review")(paired.nextStep) &&
        !/Plugins > Send(?! review)/u.test(paired.nextStep),
      `Expected needs_sample_note nextStep to name Open plan PDF and Plugins > Send review, got: ${paired.nextStep}`,
    );
    const firstNote = yield* openSample(tablet, "v1");
    const blank = yield* tablet.renderPagePng(firstNote, 0, true);

    recorder.record({
      id: "open-sample-v1",
      title: "Open the sample document",
      actor: "tablet",
      summary: "The new workspace already had one document, and the tablet opened it.",
      imageFile: "00a-sample-v1.png",
      pngBytes: blank,
      assertions: ["manual_setup says needs_sample_note", "Version 1 opened in its own .note"],
    });

    yield* tablet.writeOn(0, PEN_EDIT, firstNote);

    const marked = yield* tablet.renderPagePng(firstNote, 0, true);

    yield* tablet.tap("Send");
    yield* tablet.waitFor(() => Arr.some(network.getLog(), isDelivered), {
      label: "deliver the note on the sample",
    });
    const waiting = yield* setupAt(agent, "sample_note_waiting");

    yield* check(
      Str.includes('"resolves"')(waiting.nextStep) &&
        Str.includes("Open v2 PDF")(waiting.nextStep) &&
        Str.includes("Open plan PDF")(waiting.nextStep),
      `Expected sample_note_waiting nextStep to name resolves, Open v2 PDF and Open plan PDF, got: ${waiting.nextStep}`,
    );

    recorder.record({
      id: "mark-sample",
      title: "Cross out 3, write 5 and send",
      actor: "tablet",
      summary: "The sample's own exercise, done by pen and sent from the toolbar.",
      imageFile: "00b-sample-v1-marked.png",
      pngBytes: marked,
      assertions: ["The note was stored (HTTP 202)", "manual_setup says sample_note_waiting"],
    });

    const notes = yield* call(
      agent,
      "manual_annotations",
      { sessionId: sample.sessionId, status: "unresolved", includePageImages: true },
      Notes,
    ).pipe(Effect.mapError(failed));

    const received = yield* Effect.mapError(Effect.fromOption(Arr.head(notes.images)), failed);
    const inkCheck = compareInk(received, decodePng(blank), decodePng(marked));

    yield* check(inkCheck.reached, `Agent's sample page lacks the handwriting: ${inkCheck.detail}`);

    const revised = yield* call(
      agent,
      "manual_update",
      {
        documentId: sample.documentId,
        baseRevision: sample.latestRevision,
        resolves: Arr.map(notes.data.annotations, ({ id }) => id),
        note: "3 days is now 5 days",
        sections: answeredSections,
      },
      Revised,
    ).pipe(Effect.mapError(failed));

    yield* check(notes.data.annotations.length === 1, "Expected one note on the sample");
    yield* check(revised.data.revision === 2, "Expected the answer to be version 2");

    recorder.record({
      id: "answer-sample",
      title: "Read the note and publish version 2",
      actor: "agent",
      summary: "The agent called what manual_setup named: manual_annotations, then manual_update.",
      imageFile: "00c-sample-agent-received.png",
      pngBytes: received,
      assertions: [
        "One handwritten note, with its page image",
        `Agent's page matches the marked page, not the blank one: ${inkCheck.detail}`,
        "Version 2 resolves the note",
      ],
    });

    const secondNote = yield* openSample(tablet, "v2");
    const kept = yield* tablet.renderPagePng(firstNote, 0, true);

    yield* check(secondNote !== firstNote, "Expected version 2 in a .note of its own");
    yield* check(Buffer.from(kept).equals(marked), "Expected the handwriting kept on version 1");
    const ready = yield* setupAt(agent, "ready");

    yield* check(
      Str.includes("Open v2 PDF")(ready.nextStep) && Str.includes("Open plan PDF")(ready.nextStep),
      `Expected ready nextStep to name Open v2 PDF and Open plan PDF, got: ${ready.nextStep}`,
    );

    recorder.record({
      id: "open-sample-v2",
      title: "See the answer on the tablet",
      actor: "tablet",
      summary: "After Refresh the tablet opened version 2, which says 5 days.",
      imageFile: "00d-sample-v2.png",
      pngBytes: yield* tablet.renderPagePng(secondNote, 0, true),
      assertions: ["Version 1 kept its handwriting", "manual_setup says ready"],
    });
  });

/** From the first `manual_setup` to the answered sample. The tablet stays paired. */
export const runFirstUse = (use: FirstUse) =>
  Effect.andThen(pairTablet(use), answerSample(use)).pipe(Effect.withSpan("Onboarding.firstUse"));

/** A local Manual on a clock that only moves when told to, and an agent connected to it. */
const clockedManual = (origin: string) =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* files.makeTempDirectoryScoped({ prefix: "manual-sim-expiry-" });

    const config = {
      publicBaseUrl: Option.some(origin),
      pluginUrl: Option.some(PLUGIN_URL),
      projects: [{ key: "notes", label: "Notes", hostProject: Option.none() }],
    };

    const platform = Layer.mergeAll(
      nodeDatabaseLayer(path.join(directory, "data")),
      Layer.succeed(ManualConfig, config),
      Layer.succeed(DispatchSettings, { intervalMs: 0, staleDispatchMs: 0 }),
      Layer.succeed(ThreadWaker, NoHost),
      Layer.succeed(ThreadBinder, NoHost),
      Blobs.inlineLayer,
      FileLinkRouter.localLayer,
      SetupEnvironment.localLayer(config),
      WebhookEvents.disabledLayer,
    );

    const services = yield* NodeRequests.layer.pipe(
      Layer.provideMerge(ServiceLayer),
      Layer.provide(resvgRasterizerLayer({ fontFamily: "monospace", fontFile: Option.none() })),
      Layer.provideMerge(platform),
      Layer.provideMerge(TestClock.layer()),
      Layer.build,
    );

    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof nodeServer>>((resume) => {
        const opening = nodeServer(Context.get(services, NodeRequests).listener);

        opening.listen(0, "127.0.0.1", () => resume(Effect.succeed(opening)));
      }),
      (open) =>
        Effect.callback<void>((resume) => {
          open.close(() => resume(Effect.void));
          open.closeAllConnections();
        }),
    );

    // SAFETY: a server listening on a host and port reports an AddressInfo, never a pipe name.
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    const { token } = Context.get(services, Repository).createAgentToken("expiry");
    const agent = yield* mcpClient(url, token);

    const later = Effect.provide(TestClock.adjust("11 minutes"), services);

    return { url, agent, later };
  }).pipe(Effect.mapError(failed));

/** A code that ran out is refused on the tablet, and asking again is all it takes. */
export const runExpiredCode = Effect.fn("Onboarding.expiredCode")(function* (
  recorder: ProofRecorder,
) {
  const origin = "https://manual-expiry.sim.local";
  const { agent, later, url } = yield* clockedManual(origin);
  const network = new NetworkController();
  const tablet = yield* SupernoteDevice.make({ name: "Late Nomad", deviceType: 4, network });

  network.mapOrigin(origin, url);

  const expired = yield* setupAt(agent, "needs_pairing");

  yield* later;
  yield* tablet.start();
  yield* openSettings(tablet);
  yield* enterCode(tablet, origin, expired.pairingCode.code, REFUSED);

  const fresh = yield* setupAt(agent, "needs_pairing");

  yield* enterCode(tablet, origin, fresh.pairingCode.code, /Paired with/u);

  recorder.record({
    id: "expired-pairing-code",
    title: "Refuse an expired code, then pair with a new one",
    actor: "tablet",
    summary:
      "On a self-hosted Manual the clock moved 11 minutes past manual_setup. The code was refused, and the next manual_setup call gave one that paired.",
    assertions: [
      "Expired code: invalid, used or expired",
      "The code of a new manual_setup call paired the same tablet",
    ],
  });
});
