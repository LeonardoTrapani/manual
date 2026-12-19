/**
 * First use of Manual, as `manual_setup` leads it: pair a tablet with the returned code, then take
 * the sample document through one full round. The expired code has its own server, because only there
 * can the clock move past the code's fifteen minutes.
 */

import type { AddressInfo } from "node:net";

import { NodeRuntime, NodeServices } from "@effect/platform-node";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  Console,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient } from "effect/http";
import * as Str from "effect/String";
import { TestClock } from "effect/testing";

import { call, mcpClient } from "../../../apps/cloud/test/fixtures/clients.ts";
import { connectNewWorkspace } from "../../../apps/cloud/test/fixtures/oauthClient.ts";
import { runningStack, stateDirectory } from "../../../apps/cloud/test/fixtures/stack.ts";
import { ServiceLayer } from "../../../src/api/layer.ts";
import { Blobs } from "../../../src/core/blobs.ts";
import { ManualConfig } from "../../../src/core/config.ts";
import { Repository } from "../../../src/core/store.ts";
import { nodeDatabaseLayer } from "../../../test/fixtures/sqlite.ts";
import { FileLinkRouter } from "../../../src/files/links.ts";
import { nodeServer, NodeRequests } from "../../../test/fixtures/node/http.ts";
import { WebhookEvents } from "../../../src/mcp/events.ts";
import { SetupEnvironment } from "../../../src/onboarding/mcp.ts";
import { FIGURE_ITEMS, SAMPLE_DOCUMENT } from "../../../src/onboarding/sample.ts";
import { resvgRasterizerLayer } from "../../../test/fixtures/node/resvg.ts";
import { SetupAnswer, SetupResult } from "../../../test/fixtures/setup.ts";
import { PLUGIN_RELEASE } from "../../../src/protocol/device.ts";
import { pluginTier } from "../../../src/protocol/pluginVersion.ts";
import pluginConfig from "../../../plugin/PluginConfig.json" with { type: "json" };
import { SupernoteDevice } from "../src/device.ts";
import { NetworkController } from "../src/network.ts";
import { ProofRecorder } from "../src/proof.ts";
import type { StrokeInput } from "../src/types.ts";
import { renderUiPng } from "../src/uiCapture.ts";
import { showList } from "./planNavigation.ts";
import { proveInkReceived } from "./inkProof.ts";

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

export const manualSetup = (agent: Client, args: { readonly newCode?: boolean } = {}) =>
  call(agent, "manual_setup", args, SetupAnswer).pipe(
    Effect.mapBoth({ onSuccess: ({ data }) => data, onFailure: failed }),
  );

/** First use, explicit replacement and an expired code must all issue a usable code. */
export const setupWithCode = (agent: Client, args: { readonly newCode?: boolean } = {}) =>
  manualSetup(agent, args).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SetupResult)),
    Effect.mapError(failed),
    Effect.tap((answer) => check(answer.pairingCode.new, "Expected a newly issued code")),
  );

/** Asks for setup and insists on where it stands. */
const setupAt = (agent: Client, status: SetupAnswer["status"]) =>
  Effect.tap(manualSetup(agent), (setup) =>
    check(setup.status === status, `Expected manual_setup to say ${status}, got ${setup.status}`),
  );

const openPairing = (tablet: SupernoteDevice) =>
  Effect.gen(function* () {
    yield* tablet.waitForText("Pair with Manual");
    yield* tablet.tap("Advanced");
  });

const enterCode = (tablet: SupernoteDevice, origin: string, code: string, answer: RegExp) =>
  Effect.gen(function* () {
    yield* tablet.type("https://manual.example.com", origin);
    yield* tablet.type("HA6S-JSAY", code);
    yield* tablet.type("Nomad", "Nomad");
    yield* tablet.tap("Pair");
    yield* tablet.waitForText(answer);
  });

/**
 * What setup must say for the tier of the version the tablet reports (src/protocol/pluginVersion.ts):
 * the current plugin gets Open latest and the list and no download; alpha.4 and alpha.3 get Home and an optional
 * update; an older plugin, or one with no version, the Plans tab and an install.
 */
const describesOpen = (answer: SetupAnswer, version: string) => {
  const said = answer.nextStep;
  const reported = Option.fromNullOr(answer.pairedTablets[0]?.pluginVersion ?? null);
  const tier = pluginTier(reported);
  const current = answer.pairedTablets[0]?.pluginCurrent === (tier === "current");

  const documentRow =
    Str.includes(`${SAMPLE_DOCUMENT.title}  ${version}  Open ›`)(said) &&
    !/Open (?:plan|v[0-9]+) PDF|tap Refresh|Plans/u.test(said);

  const plans =
    Str.includes(`install Manual.snplg ${PLUGIN_RELEASE}`)(said) &&
    Str.includes(
      `open Plugins > Manual > Plans, tap Refresh, and tap Open ${version} PDF under "${SAMPLE_DOCUMENT.title}"`,
    )(said) &&
    !Str.includes("Open latest")(said);

  switch (tier) {
    case "current":
      return (
        current &&
        documentRow &&
        Str.includes(
          `tap Plugins > Manual and Open › next to "${SAMPLE_DOCUMENT.title}" ${version}`,
        )(said) &&
        Str.includes("list of every document, newest first")(said) &&
        !Str.includes("Home")(said) &&
        Str.includes("Plugins > Open latest")(said) &&
        !/\b(?:download|install|downgrade)/iu.test(said)
      );
    case "supported":
      return (
        current &&
        documentRow &&
        Str.includes("Home")(said) &&
        Str.includes("tap Open ›")(said) &&
        (answer.pairedTablets[0]?.pluginVersion === "0.1.0-alpha.4"
          ? Str.includes("Plugins > Open latest")(said) &&
            Str.includes(`Manual.snplg ${PLUGIN_RELEASE} adds a list of every document`)(said)
          : Str.includes(`Manual.snplg ${PLUGIN_RELEASE} adds the Plugins > Open latest`)(said)) &&
        Str.includes("Optional, mention it at most once")(said) &&
        Str.includes("is up to the user")(said) &&
        !/cannot review PDFs|first ask the user to install|ask the user to install|\bmust\b/u.test(
          said,
        )
      );
    case "legacy":
      return current && plans && Str.includes("cannot review PDFs")(said);
    case "unrecognised":
      return current && plans && !Str.includes("older than")(said);
  }
};

const openSample = (tablet: SupernoteDevice, recorder: ProofRecorder, version: "v1" | "v2") =>
  Effect.gen(function* () {
    const before = tablet.currentFile().filePath;
    const label = `${SAMPLE_DOCUMENT.title} ${version} Open ›`;

    yield* tablet.emitLifeState(2);
    yield* showList(tablet);
    yield* tablet.waitForText(label, 30_000);

    if (version === "v2") yield* tablet.waitForText("Review of v1 answered", 30_000);

    recorder.record({
      id: `sample-home-${version}`,
      title: `Manual shows ${version}`,
      actor: "tablet",
      summary: "The latest document appears automatically in Manual.",
      imageFile: `home-${version}.png`,
      pngBytes: renderUiPng(tablet.ui, { title: "Nomad · Manual" }),
      assertions: [label],
    });

    yield* tablet.tapWithin(SAMPLE_DOCUMENT.title, "Open ›");
    yield* tablet.waitFor(
      () =>
        !tablet.core.isPluginViewVisible() &&
        tablet.currentFile().filePath !== before &&
        Str.endsWith(".pdf")(tablet.currentFile().filePath),
      { label: `open the sample's ${version}`, timeoutMs: 60_000 },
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

const pairTablet = ({ agent, first, origin, recorder, space, tablet, network }: FirstUse) =>
  Effect.gen(function* () {
    yield* check(first.status === "needs_pairing", `Expected needs_pairing, got ${first.status}`);
    yield* check(first.plugin.downloadUrl === PLUGIN_URL, "Expected the configured plugin link");

    const second = yield* setupAt(agent, "needs_pairing");
    const active = second.pairingCode;

    yield* check(
      !active.new &&
        active.code === null &&
        active.issuedAt === first.pairingCode.issuedAt &&
        active.expiresAt === first.pairingCode.expiresAt &&
        !Str.includes(first.pairingCode.code)(second.nextStep) &&
        second.plugin.downloadUrl === PLUGIN_URL,
      "A repeated setup call should preserve the active code and show only its dates",
    );

    const replacement = yield* setupWithCode(agent, { newCode: true });

    yield* check(
      replacement.status === "needs_pairing" &&
        replacement.pairingCode.code !== first.pairingCode.code,
      "An explicit replacement should issue a different code",
    );

    recorder.record({
      id: "manual-setup",
      title: "Keep one code until the user asks for a replacement",
      actor: "agent",
      summary:
        "After OAuth sign-in, checking setup again kept the original code active. Requesting a replacement issued a new one.",
      assertions: [
        "The second call returned the same issue and expiry times without exposing the code",
        "Only the explicit newCode request replaced the active code",
      ],
    });

    yield* openPairing(tablet);
    yield* enterCode(tablet, origin, `${space}-AAAA-BBBB`, REFUSED);
    yield* enterCode(tablet, origin, first.pairingCode.code, REFUSED);
    yield* enterCode(tablet, origin, replacement.pairingCode.code, /Paired with/u);

    const attempts = Arr.filter(network.getLog(), (r) => Str.endsWith("/v1/pair")(r.url));

    yield* check(
      attempts.length === 3 &&
        attempts[0]?.status === 401 &&
        attempts[1]?.status === 401 &&
        attempts[2]?.status === 201,
      "Expected two refused pairing attempts followed by a successful pairing",
    );

    recorder.record({
      id: "pair-tablet-1",
      title: "Pair the tablet with the replacement code",
      actor: "tablet",
      summary:
        "The pairing screen refused a wrong code and the replaced code, then accepted the new one.",
      assertions: [
        "The tablet rejected both invalid codes and paired with the latest code",
        `Registered toolbar & lasso buttons: ${tablet.registeredButtons().length}`,
      ],
    });
  });

const isDelivered = (entry: { readonly url: string; readonly status?: number }) =>
  Str.endsWith("/submit")(entry.url) && entry.status === 200;

const answerSample = ({ agent, network, recorder, tablet }: FirstUse) =>
  Effect.gen(function* () {
    const paired = yield* setupAt(agent, "needs_sample_note");
    const sample = yield* Effect.mapError(Effect.fromNullishOr(paired.sampleDocument), failed);

    yield* check(
      // The version the simulated plugin reports: its own, from plugin/PluginConfig.json.
      paired.pairedTablets[0]?.pluginVersion === pluginConfig.versionName &&
        !paired.pairingCode.new &&
        paired.pairingCode.code === null &&
        paired.pairingCode.issuedAt === null &&
        paired.pairingCode.expiresAt === null &&
        describesOpen(paired, "v1") &&
        Str.includes("Plugins > Send review")(paired.nextStep) &&
        !/Plugins > Send(?! review)/u.test(paired.nextStep),
      `Expected setup instructions and Plugins > Send review after pairing, got: ${paired.nextStep}`,
    );
    yield* check(
      Str.includes(
        "Tap Plugins > Manual. The newest document is at the top: Welcome to Manual v2. Tap Open ›.",
      )(SAMPLE_DOCUMENT.sections[0].body),
      "The sample should lead back to Manual for v2",
    );

    const firstPdf = yield* openSample(tablet, recorder, "v1");
    const blank = yield* tablet.renderPagePng(firstPdf, 0, true);

    recorder.record({
      id: "open-sample-v1",
      title: "Open the sample document",
      actor: "tablet",
      summary: "The new workspace already had one document, and the tablet opened it.",
      imageFile: "00a-sample-v1.png",
      pngBytes: blank,
      assertions: ["manual_setup says needs_sample_note", "Version 1 opened in its own PDF"],
    });

    yield* tablet.writeOn(0, PEN_EDIT, firstPdf);

    const marked = yield* tablet.renderPagePng(firstPdf, 0, true);

    yield* tablet.pressToolbarButton("Send review");
    yield* tablet.waitFor(() => Arr.some(network.getLog(), isDelivered), {
      label: "deliver the note on the sample",
    });
    yield* check(!tablet.core.isPluginViewVisible(), "Send leaves the sample PDF open");
    yield* tablet.pressToolbarButton("Manual");
    yield* tablet.waitForText("Review of v1 sent");
    yield* tablet.tap("Review details");
    yield* tablet.waitForText("Sent", 60_000);
    yield* tablet.waitForText("Page 1 → My workspace");
    const waiting = yield* setupAt(agent, "sample_note_waiting");

    yield* check(
      Str.includes('"resolves"')(waiting.nextStep) && describesOpen(waiting, "v2"),
      `Expected sample_note_waiting to name resolves and Open › in Manual for v2, got: ${waiting.nextStep}`,
    );

    recorder.record({
      id: "mark-sample",
      title: "Cross out 3, write 5 and send",
      actor: "tablet",
      summary: "The sample's own exercise, done by pen and sent from the toolbar.",
      imageFile: "00b-sample-v1-marked.png",
      pngBytes: marked,
      assertions: ["The review was submitted (HTTP 200)", "manual_setup says sample_note_waiting"],
    });

    const notes = yield* call(
      agent,
      "manual_annotations",
      { sessionId: sample.sessionId, status: "unresolved", includePageImages: true },
      Notes,
    ).pipe(Effect.mapError(failed));

    const received = yield* Effect.mapError(Effect.fromOption(Arr.head(notes.images)), failed);

    const inkCheck = yield* proveInkReceived({
      label: "Welcome to Manual",
      received,
      references: { blank, marked },
      otherPages: [],
    }).pipe(Effect.mapError(failed));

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
        `The agent saw the pen edit at its original position (${inkCheck.inkPixels} ink pixels). Blank and shifted pages failed the comparison.`,
        "Version 2 resolves the note",
      ],
    });

    const secondPdf = yield* openSample(tablet, recorder, "v2");
    const kept = yield* tablet.renderPagePng(firstPdf, 0, true);

    yield* check(secondPdf !== firstPdf, "Expected version 2 in a PDF of its own");
    yield* check(Buffer.from(kept).equals(marked), "Expected the handwriting kept on version 1");
    const ready = yield* setupAt(agent, "ready");

    yield* check(
      describesOpen(ready, "v2") && Str.includes("manual_upload_pdf")(ready.nextStep),
      `Expected ready to name Open › in Manual for v2 and manual_upload_pdf, got: ${ready.nextStep}`,
    );

    recorder.record({
      id: "open-sample-v2",
      title: "See the answer on the tablet",
      actor: "tablet",
      summary: "The tablet opened version 2 from Manual. The card now says 5 days.",
      imageFile: "00d-sample-v2.png",
      pngBytes: yield* tablet.renderPagePng(secondPdf, 0, true),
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
      projects: [{ key: "notes", label: "Notes" }],
    };

    const platform = Layer.mergeAll(
      nodeDatabaseLayer(path.join(directory, "data")),
      Layer.succeed(ManualConfig, config),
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

    const later = Effect.provide(TestClock.adjust("16 minutes"), services);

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

  const expired = yield* setupWithCode(agent);
  yield* check(expired.status === "needs_pairing", "Expected an unpaired tablet");

  yield* later;
  yield* tablet.start();
  yield* openPairing(tablet);
  yield* enterCode(tablet, origin, expired.pairingCode.code, REFUSED);

  const fresh = yield* setupWithCode(agent);
  yield* check(
    fresh.status === "needs_pairing" && fresh.pairingCode.code !== expired.pairingCode.code,
    "Expected a replacement after expiry",
  );

  yield* enterCode(tablet, origin, fresh.pairingCode.code, /Paired with/u);

  recorder.record({
    id: "expired-pairing-code",
    title: "Refuse an expired code, then pair with a new one",
    actor: "tablet",
    summary:
      "On a self-hosted Manual the clock moved 16 minutes past manual_setup. The code was refused, and the next manual_setup call gave one that paired.",
    assertions: [
      "Expired code: invalid, used or expired",
      "The code of a new manual_setup call paired the same tablet",
    ],
  });
});

/** Run the onboarding scenes on their own, without starting the rest of the simulation. */
if (import.meta.main) {
  const onboarding = Effect.gen(function* () {
    const output = process.argv[2];

    if (output === undefined || output === "")
      return yield* failed("Usage: node onboarding.ts evidence-dir");

    const directory = yield* stateDirectory;
    const url = yield* runningStack(directory, { env: { MANUAL_PLUGIN_URL: PLUGIN_URL } });
    const { client: agent, space } = yield* connectNewWorkspace(url, "Onboarding");
    const first = yield* setupWithCode(agent);
    const origin = "https://manual.sim.local";
    const network = new NetworkController();
    const recorder = new ProofRecorder();
    const tablet = yield* SupernoteDevice.make({ name: "Nomad", deviceType: 4, network });

    network.mapOrigin(origin, url);
    yield* tablet.start();
    yield* runFirstUse({ space, origin, first, agent, tablet, network, recorder });
    yield* runExpiredCode(recorder);

    const now = yield* DateTime.now;
    const proof = yield* recorder.writeTo(output, DateTime.formatIso(now));

    yield* Console.log(`Onboarding · ${proof.timeline.stepCount} steps · ${proof.timelinePath}`);
  });

  onboarding.pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}
