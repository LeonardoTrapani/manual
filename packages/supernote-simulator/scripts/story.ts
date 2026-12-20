/**
 * End-to-end Manual simulation story (`pnpm simulate`).
 * Runs the real unmodified Manual plugin inside SupernoteDevice against real workerd
 * (Durable Object SQLite + R2) and drives the scripted agent over the official MCP SDK client.
 */

import { fileURLToPath } from "node:url";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { DateTime, Effect, FileSystem, Option, Path, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import * as Rec from "effect/Record";
import * as Str from "effect/String";

import {
  call,
  deviceGet,
  operator,
  pair,
  pairingCode,
  request,
} from "../../../apps/cloud/test/fixtures/clients.ts";
import {
  connectClient,
  connectNewWorkspace,
} from "../../../apps/cloud/test/fixtures/oauthClient.ts";
import { runningStack, stateDirectory } from "../../../apps/cloud/test/fixtures/stack.ts";
import { cropReferences, proveInkReceived } from "./inkProof.ts";
import { runLongPlanScenario, type LongPlanError } from "./longPlan.ts";
import { pressOpenSectionNote } from "./planNavigation.ts";
import {
  setupWithCode,
  type OnboardingError,
  PLUGIN_URL,
  runExpiredCode,
  runFirstUse,
} from "./onboarding.ts";
import type { SetupResult } from "../../../test/fixtures/setup.ts";
import { SupernoteDevice, type DeviceError } from "../src/device.ts";
import {
  buildPlayerFixture,
  buildRolloutFixture,
  loadHandwritingFixture,
  PLAYER_LASSO_RECT,
  type FixtureError,
  type SectionFixture,
} from "../src/fixtures.ts";
import type { NativeModuleError } from "../src/nativeStorage.ts";
import { NetworkController } from "../src/network.ts";
import { compareInk } from "../src/inkProof.ts";
import { cropRgba, decodePng } from "../src/png.ts";
import { ProofRecorder, type ProofError, type ProofTimeline } from "../src/proof.ts";
import type { UiError } from "../src/reactHost.ts";
import type { RuntimeError } from "../src/runtime.ts";

export const DEFAULT_PINNED_ORIGIN = "https://manual.sim.local";

export class StoryError extends Schema.TaggedError<StoryError, { readonly brand: unique symbol }>()(
  "StoryError",
  {
    message: Schema.String,
  },
) {}

const Published = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Finite,
  sessionId: Schema.String,
});

const Updated = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Finite,
});

const ConflictResult = Schema.Struct({
  status: Schema.Literal("conflict"),
});

const AnnotationsResult = Schema.Struct({
  annotations: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
    }),
  ),
  remaining: Schema.Finite,
});

const SessionsList = Schema.Struct({
  sessions: Schema.Array(Schema.Struct({ sessionId: Schema.String })),
});

const PrivateStateJson = Schema.fromJsonString(
  Schema.Struct({
    auth: Schema.NullOr(
      Schema.Struct({
        deviceId: Schema.String,
        token: Schema.String,
        origin: Schema.String,
      }),
    ),
  }),
);

type JsonRecord = Readonly<Record<string, Schema.Json>>;

function sectionToJson(section: SectionFixture): Schema.Json {
  const figureEntries: ReadonlyArray<readonly [string, Schema.Json]> = [
    ["width", section.figure.width],
    ["height", section.figure.height],
    ["shapes", Arr.map(section.figure.primitives, (item): Schema.Json => ({ ...item }))],
  ];

  return {
    id: section.id,
    title: section.title,
    body: section.body,
    figure: Rec.fromEntries(figureEntries),
  };
}

/** `proveInkReceived` with the story's error. */
const proveStoryInk = (params: Parameters<typeof proveInkReceived>[0]) =>
  proveInkReceived(params).pipe(
    Effect.mapError((error) => StoryError.make({ message: error.message })),
  );

function assertStory(condition: boolean, message: string): Effect.Effect<void, StoryError> {
  return condition ? Effect.void : Effect.fail(StoryError.make({ message }));
}

function countDarkInkPixels(pngBytes: Uint8Array): number {
  const rgba = decodePng(pngBytes);
  let dark = 0;

  for (let i = 0; i < rgba.data.length; i += 4) {
    const r = rgba.data[i] ?? 255;
    const g = rgba.data[i + 1] ?? 255;
    const b = rgba.data[i + 2] ?? 255;

    if (r < 64 && g < 64 && b < 64) {
      dark += 1;
    }
  }

  return dark;
}

export interface ConnectedWorkspace {
  readonly spaceId: string;
  readonly pinnedOrigin: string;
  readonly projectKey: string;
  /** The answer to the workspace's first `manual_setup`, with its first pairing code. */
  readonly setup: SetupResult;
  readonly agent: Client;
  /** The first agent's bearer token, as OAuth issued it. */
  readonly agentToken: string;
  readonly createPairingCode: Effect.Effect<string, StoryError, HttpClient.HttpClient>;
  readonly createAgent: (
    name: string,
  ) => Effect.Effect<Client, StoryError, HttpClient.HttpClient | Scope.Scope>;
  readonly revokeCredential: (
    credentialId: string,
  ) => Effect.Effect<void, StoryError, HttpClient.HttpClient>;
  readonly fetchSectionPng: (params: {
    readonly deviceToken: string;
    readonly documentId: string;
    readonly revision: number;
    readonly sectionId: string;
  }) => Effect.Effect<Uint8Array, StoryError, HttpClient.HttpClient>;
}

/**
 * Single connection seam for provisioning a workspace, pairing codes, and MCP agents: mock Google
 * sign-in through Better Auth OAuth 2.1, and `manual_setup`, as a person's own agent does it.
 */
export const connect = (params: {
  readonly stackUrl: string;
  readonly network: NetworkController;
  readonly label: string;
  readonly pinnedOrigin?: string;
}): Effect.Effect<ConnectedWorkspace, StoryError, HttpClient.HttpClient | Scope.Scope> =>
  Effect.gen(function* () {
    const pinnedOrigin = params.pinnedOrigin ?? DEFAULT_PINNED_ORIGIN;
    params.network.mapOrigin(pinnedOrigin, params.stackUrl);

    const {
      accessToken,
      client: agent,
      space: spaceId,
      userKey,
    } = yield* connectNewWorkspace(params.stackUrl, params.label);

    const setup = yield* setupWithCode(agent);

    const project = yield* Effect.fromOption(Arr.head(setup.workspace.projects));

    return {
      spaceId,
      pinnedOrigin,
      projectKey: project.key,
      setup,
      agent,
      agentToken: accessToken,
      createPairingCode: pairingCode(params.stackUrl, spaceId).pipe(
        Effect.mapError((cause) => StoryError.make({ message: String(cause) })),
      ),
      createAgent: (name: string) =>
        connectClient(params.stackUrl, name, userKey).pipe(
          Effect.mapError((cause) => StoryError.make({ message: String(cause) })),
        ),
      revokeCredential: (credentialId: string) =>
        Effect.gen(function* () {
          const res = yield* operator(
            params.stackUrl,
            "DELETE",
            `/spaces/${spaceId}/credentials/${encodeURIComponent(credentialId)}`,
          );

          yield* assertStory(
            res.status >= 200 && res.status < 300,
            `Expected revoke 2xx, got HTTP ${res.status}`,
          );
        }).pipe(Effect.mapError((cause) => StoryError.make({ message: String(cause) }))),
      fetchSectionPng: (req) =>
        Effect.gen(function* () {
          const res = yield* deviceGet(
            params.stackUrl,
            req.deviceToken,
            `/documents/${req.documentId}/revisions/${req.revision}/sections/${req.sectionId}.png`,
          );

          yield* assertStory(
            res.status === 200,
            `Expected section PNG HTTP 200, got HTTP ${res.status}`,
          );

          return res.bytes;
        }).pipe(Effect.mapError((cause) => StoryError.make({ message: String(cause) }))),
    } satisfies ConnectedWorkspace;
  }).pipe(
    Effect.mapError((cause) => StoryError.make({ message: String(cause) })),
    Effect.withSpan("Story.connect"),
  );

const readPairedAuth = (device: SupernoteDevice) =>
  Effect.gen(function* () {
    const raw = yield* Effect.tryPromise({
      try: () =>
        device.storage.readPrivateText(device.storage.privateRoot, "state/manual-state.json"),
      catch: (cause) => StoryError.make({ message: String(cause) }),
    });

    yield* assertStory(
      raw !== null,
      `${device.name} state/manual-state.json not found after pairing`,
    );

    const state = yield* Schema.decodeEffect(PrivateStateJson)(raw ?? "").pipe(
      Effect.mapError((cause) => StoryError.make({ message: String(cause) })),
    );

    yield* assertStory(state.auth !== null, `${device.name} auth missing in state.json`);

    return state.auth ?? { deviceId: "", token: "", origin: "" };
  });

const pairDeviceViaUi = (params: {
  readonly device: SupernoteDevice;
  readonly origin: string;
  readonly code: string;
  readonly deviceName: string;
}): Effect.Effect<
  { readonly deviceId: string; readonly token: string; readonly origin: string },
  StoryError | DeviceError | UiError
> =>
  Effect.gen(function* () {
    const { device } = params;
    yield* device.waitForText("Pair with Manual");
    yield* device.tap("Advanced");
    yield* device.type("https://manual.example.com", params.origin);
    yield* device.type("HA6S-JSAY", params.code);
    yield* device.type("Nomad", params.deviceName);
    yield* device.tap("Pair");
    yield* device.waitForText(/Paired with/u);

    return yield* readPairedAuth(device);
  });

const openPlanSection = (params: {
  readonly device: SupernoteDevice;
  readonly planTitleMatch: string;
  readonly sectionTitle: string;
  readonly versionLabel: string;
}): Effect.Effect<string, StoryError | DeviceError | UiError> =>
  Effect.gen(function* () {
    const { device } = params;
    const prevFile = device.currentFile().filePath;
    yield* pressOpenSectionNote({
      device,
      planTitleMatch: params.planTitleMatch,
      versionLabel: params.versionLabel,
      sectionTitleMatch: params.sectionTitle,
    });

    yield* device.waitFor(
      () =>
        !device.core.isPluginViewVisible() &&
        device.currentFile().filePath !== prevFile &&
        Str.endsWith(".note")(device.currentFile().filePath),
      {
        label: `open ${params.planTitleMatch} ${params.versionLabel} canvas`,
      },
    );

    const openFile = device.currentFile().filePath;
    yield* assertStory(
      Str.endsWith(".note")(openFile),
      `Expected open .note file, got "${openFile}"`,
    );

    return openFile;
  });

function callMcp<S extends Schema.Top & Schema.Decoder<unknown>>(
  client: Client,
  name: string,
  args: JsonRecord,
  schema: S,
) {
  // Pixel comparisons can outlast an idle connection.
  // Effect resumes via setImmediate so Node can drop a stale keep-alive socket first.
  return Effect.andThen(Effect.yieldNow, call(client, name, args, schema)).pipe(
    Effect.mapError((cause) =>
      StoryError.make({ message: `MCP ${name} failed: ${String(cause)}` }),
    ),
  );
}

/** An HTTP call of the story, its failure reported as the story's. */
const http = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.mapError(effect, (cause) => StoryError.make({ message: String(cause) }));

const ToolReply = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  ),
});

/** A tool call the server must refuse: whether it did, and how many images it gave anyway. */
const refusedMcp = (client: Client, name: string, args: JsonRecord) =>
  Effect.tryPromise({
    try: () => client.callTool({ name, arguments: args }),
    catch: (cause) => StoryError.make({ message: `MCP ${name} failed: ${String(cause)}` }),
  }).pipe(
    Effect.flatMap((raw) => http(Schema.decodeUnknownEffect(ToolReply)(raw))),
    Effect.map((reply) => ({
      refused: reply.isError === true,
      images: Arr.filter(reply.content, (item) => item.type === "image").length,
      text: Arr.join(
        Arr.map(reply.content, (item) => item.text ?? `[${item.type}]`),
        " ",
      ),
    })),
  );

/** The same credential with another space after its last separator: routed there instead. */
const reroute = (credential: string, from: string, to: string, separator: "." | "-") =>
  separator === "."
    ? Str.endsWith(`.${from}`)(credential)
      ? `${Str.slice(0, -from.length)(credential)}${to}`
      : ""
    : Str.startsWith(`${from}-`)(credential)
      ? `${to}${Str.slice(from.length)(credential)}`
      : "";

/** The JWT with the first character of its signature changed, or "" without a signature. */
const forgeSignature = (jwt: string) =>
  Option.match(Str.lastIndexOf(".")(jwt), {
    onNone: () => "",
    onSome: (dot) => {
      const signature = Str.slice(dot + 1)(jwt);

      if (signature === "") return "";

      const first = Str.startsWith("A")(signature) ? "B" : "A";

      return `${Str.slice(0, dot + 1)(jwt)}${first}${Str.slice(1)(signature)}`;
    },
  });

export interface SimulationOptions {
  readonly outputDir?: string;
}

export interface SimulationResult {
  readonly outputDir: string;
  readonly timelinePath: string;
  readonly indexHtmlPath: string;
  readonly imagePaths: ReadonlyArray<string>;
  readonly timeline: ProofTimeline;
}

const defaultOutputDir = Effect.map(Path.Path, (path) =>
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "..",
    "output",
    "simulator",
  ),
);

/** Runs the complete end-to-end story and writes proof PNGs, timeline.json, and index.html. */
export const runSimulationStory = (
  opts: SimulationOptions = {},
): Effect.Effect<
  SimulationResult,
  | StoryError
  | OnboardingError
  | LongPlanError
  | DeviceError
  | UiError
  | RuntimeError
  | NativeModuleError
  | FixtureError
  | ProofError,
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | Scope.Scope
> =>
  Effect.gen(function* () {
    const outputDir = opts.outputDir ?? (yield* defaultOutputDir);
    const recorder = new ProofRecorder();
    const rolloutInk = yield* loadHandwritingFixture("rollout");
    const playerInk = yield* loadHandwritingFixture("player");

    const dir = yield* stateDirectory.pipe(
      Effect.mapError((cause) => StoryError.make({ message: String(cause) })),
    );

    const stackUrl = yield* runningStack(dir, {
      env: { MANUAL_PLUGIN_URL: PLUGIN_URL },
    }).pipe(Effect.mapError((cause) => StoryError.make({ message: String(cause) })));

    const netA = new NetworkController();
    const wsA = yield* connect({ stackUrl, network: netA, label: "Workspace A" });

    // ---- Scene 1: manual_setup, pairing via pairing screen, and the sample's full round ----
    const tablet1 = yield* SupernoteDevice.make({ name: "Nomad", deviceType: 4, network: netA });
    yield* tablet1.start();

    yield* runFirstUse({
      space: wsA.spaceId,
      origin: wsA.pinnedOrigin,
      first: wsA.setup,
      agent: wsA.agent,
      tablet: tablet1,
      network: netA,
      recorder,
    });

    const auth1 = yield* readPairedAuth(tablet1);

    yield* runExpiredCode(recorder);

    // ---- Scene 2: Agent publishes Rollout Plan v1; tablet opens & annotates ----
    const rolloutV1 = buildRolloutFixture(1);

    const pubRollout = yield* callMcp(
      wsA.agent,
      "manual_publish",
      {
        projectKey: wsA.projectKey,
        title: rolloutV1.docTitle,
        sections: [sectionToJson(rolloutV1.section)],
      },
      Published,
    );

    const rolloutV1ServerPng = yield* wsA.fetchSectionPng({
      deviceToken: auth1.token,
      documentId: pubRollout.data.documentId,
      revision: 1,
      sectionId: "rollout",
    });

    const rolloutV1NotePath = yield* openPlanSection({
      device: tablet1,
      planTitleMatch: "RELEASE PLAN",
      sectionTitle: "Ship offline drafts",
      versionLabel: "v1",
    });

    const step01Png = yield* tablet1.renderPagePng(rolloutV1NotePath, 0, true);

    recorder.record({
      id: "open-rollout-v1",
      title: "Open rollout plan v1 (100% on day one)",
      actor: "tablet",
      summary:
        "Agent published v1 via MCP manual_publish. Tablet downloaded section PNG, prepared Nomad template tiles, and opened a dedicated .note.",
      imageFile: "01-rollout-v1.png",
      pngBytes: step01Png,
      assertions: [
        "Published revision v1 via official MCP SDK client",
        "Tablet created dedicated .note in Note/Manual/ and closed plugin panel to canvas",
      ],
    });

    // ---- Scene 3: Handwrite "5% first!", go offline, tap Send, kill & cold restart, come back online ----
    yield* tablet1.writeOn(0, rolloutInk, rolloutV1NotePath);
    const step02Png = yield* tablet1.renderPagePng(rolloutV1NotePath, 0, true);
    const rolloutRefs = yield* tablet1.renderPageReferences(0, rolloutV1NotePath);

    recorder.record({
      id: "handwrite-rollout-ink",
      title: 'Handwrite "5% first!" and "when do we stop?" on v1',
      actor: "tablet",
      summary:
        "Applied the 28-stroke designer HandwritingSheet with pressure data directly to the open .note page.",
      imageFile: "02-rollout-v1-annotated.png",
      pngBytes: step02Png,
      assertions: [
        `Wrote ${rolloutInk.strokes.length} pressure strokes onto page 0`,
        "Rendered page reflects handwriting strokes on top of template",
      ],
    });

    netA.setOffline(true);
    yield* tablet1.pressToolbarButton("Send review");
    yield* tablet1.waitFor(() => tablet1.core.isPluginViewVisible(), { label: "queued note" });
    yield* tablet1.tap("‹ Back");
    yield* tablet1.waitForText("queued on this device");

    yield* tablet1.kill();

    yield* tablet1.withIntervalsPaused(
      Effect.gen(function* () {
        const restartLogStart = netA.getLog().length;

        yield* tablet1.start();
        yield* tablet1.waitForText("queued on this device");
        yield* tablet1.waitFor(
          () =>
            Arr.some(
              Arr.drop(netA.getLog(), restartLogStart),
              (entry) =>
                entry.fault === "offline" && Str.includes("/v1/device/documents")(entry.url),
            ),
          { label: "startup poll finished while offline" },
        );

        yield* tablet1.tap(/^Details$/u);
        yield* tablet1.waitForText("1 pending send");
        yield* tablet1.waitFor(
          () => {
            const retryBtn = tablet1.ui.findPressable("Retry now");

            return Option.isSome(retryBtn) && !retryBtn.value.disabled;
          },
          { label: "Retry now button enabled" },
        );
        netA.setOffline(false);
        yield* tablet1.tap("Retry now");
        yield* tablet1.waitForText("No pending sends");
      }),
    );

    recorder.record({
      id: "offline-kill-restart-flush",
      title: "Offline send, plugin process kill, cold start, online flush",
      actor: "network",
      summary:
        "Tapped Send while offline (queued in private outbox), killed and cold-started the plugin process, restored network, and flushed Outbox via Retry now.",
      assertions: [
        "Offline Send queued 1 item in private outbox without data loss",
        "One queued note persisted across full process kill and cold start",
        "Online Retry now delivered the note and cleared the outbox",
      ],
    });

    // ---- Scene 4: Agent reads image & publishes v2 (5%) ----
    const rolloutAnns = yield* callMcp(
      wsA.agent,
      "manual_annotations",
      { sessionId: pubRollout.data.sessionId, includePageImages: true },
      AnnotationsResult,
    );

    yield* assertStory(
      rolloutAnns.data.annotations.length === 1,
      `Expected exactly 1 rollout annotation, got ${rolloutAnns.data.annotations.length}`,
    );

    const receivedRolloutImg = rolloutAnns.images[0];
    yield* assertStory(receivedRolloutImg !== undefined, "Agent did not receive rollout PNG image");

    yield* proveStoryInk({
      label: "rollout Send",
      received: receivedRolloutImg ?? new Uint8Array(),
      references: rolloutRefs,
      otherPages: [],
    });

    // The page the agent got must be the inked one: a page sent before its strokes were saved is a
    // valid PNG of the blank template.
    const rolloutInkCheck = compareInk(
      receivedRolloutImg ?? step01Png,
      decodePng(step01Png),
      decodePng(step02Png),
    );

    yield* assertStory(
      rolloutInkCheck.reached,
      `Agent's rollout page lacks the handwriting: ${rolloutInkCheck.detail}`,
    );

    const rolloutV2 = buildRolloutFixture(2);

    const updRollout = yield* callMcp(
      wsA.agent,
      "manual_update",
      {
        documentId: pubRollout.data.documentId,
        baseRevision: 1,
        resolves: [rolloutAnns.data.annotations[0]?.id ?? ""],
        sections: [sectionToJson(rolloutV2.section)],
        note: "Start at 5% and add 1% error stop rule",
      },
      Updated,
    );

    yield* assertStory(
      updRollout.data.revision === 2,
      `Expected revision 2, got ${updRollout.data.revision}`,
    );

    recorder.record({
      id: "agent-reads-and-publishes-v2",
      title: "Agent reads handwritten page and publishes v2 (5%)",
      actor: "agent",
      summary:
        "Scripted MCP agent fetched the single delivered annotation PNG, resolved it, and published revision v2 with 5% rollout and stop rule.",
      imageFile: "03-agent-received-rollout.png",
      pngBytes: receivedRolloutImg ?? step02Png,
      assertions: [
        "Note arrived exactly once (annotations.length === 1)",
        `Agent's page matches the inked page, not the blank one: ${rolloutInkCheck.detail}`,
        "manual_update advanced document to revision v2",
      ],
    });

    // ---- Scene 5: Tablet shows v2; v1 is byte-identical & keeps its ink ----
    const rolloutV2NotePath = yield* openPlanSection({
      device: tablet1,
      planTitleMatch: "RELEASE PLAN",
      sectionTitle: "Ship offline drafts",
      versionLabel: "v2",
    });

    const step04Png = yield* tablet1.renderPagePng(rolloutV2NotePath, 0, true);

    const rolloutV1ServerPngAfter = yield* wsA.fetchSectionPng({
      deviceToken: auth1.token,
      documentId: pubRollout.data.documentId,
      revision: 1,
      sectionId: "rollout",
    });

    yield* assertStory(
      Buffer.from(rolloutV1ServerPngAfter).equals(Buffer.from(rolloutV1ServerPng)),
      "Server v1 PNG bytes changed after publishing v2",
    );

    const rolloutV1PreservedPng = yield* tablet1.renderPagePng(rolloutV1NotePath, 0, true);

    yield* assertStory(
      countDarkInkPixels(rolloutV1PreservedPng) > countDarkInkPixels(step01Png),
      "v1 .note lost its handwritten ink after v2 was opened",
    );

    yield* assertStory(
      rolloutV2NotePath !== rolloutV1NotePath,
      "v2 overwrote the v1 .note path instead of creating a new revision file",
    );

    recorder.record({
      id: "tablet-shows-v2-and-v1-preserved",
      title: "Tablet opens v2 while v1 stays byte-identical with its ink",
      actor: "tablet",
      summary:
        "Tablet refreshed, opened v2 in a separate .note file, while v1 on the server stayed byte-identical and the v1 .note kept all handwritten strokes.",
      imageFile: "04-rollout-v2.png",
      pngBytes: step04Png,
      assertions: [
        "Tablet displayed and opened revision v2 (5% of users to start)",
        "Server v1 PNG is byte-for-byte identical before and after v2 publish",
        "Original v1 .note file on tablet still preserves its handwritten ink",
      ],
    });

    recorder.record({
      id: "rollout-v1-ink-preserved",
      title: "Preserved v1 .note still holds handwritten ink",
      actor: "tablet",
      summary:
        "Re-rendered the untouched v1 .note from tablet storage to confirm v2 did not overwrite or strip previous annotations.",
      imageFile: "05-rollout-v1-preserved.png",
      pngBytes: rolloutV1PreservedPng,
      assertions: ["v1 .note path distinct from v2 .note path", "Dark ink pixel count preserved"],
    });

    // ---- Scene 6: Lasso round (Field-recording audio player) ----
    const playerV1 = buildPlayerFixture(1);

    const pubPlayer = yield* callMcp(
      wsA.agent,
      "manual_publish",
      {
        projectKey: wsA.projectKey,
        title: playerV1.docTitle,
        sections: [sectionToJson(playerV1.section)],
      },
      Published,
    );

    const playerV1NotePath = yield* openPlanSection({
      device: tablet1,
      planTitleMatch: "FIELD NOTES",
      sectionTitle: "Loop a field recording",
      versionLabel: "v1",
    });

    const step06Png = yield* tablet1.renderPagePng(playerV1NotePath, 0, true);

    recorder.record({
      id: "open-player-v1",
      title: "Open audio player v1 for lasso round",
      actor: "tablet",
      summary: "Agent published the field-recording player v1; tablet opened it on the canvas.",
      imageFile: "06-player-v1.png",
      pngBytes: step06Png,
      assertions: ["Audio player v1 rendered and opened on Nomad"],
    });

    yield* tablet1.writeOn(0, playerInk, playerV1NotePath);
    const step07Png = yield* tablet1.renderPagePng(playerV1NotePath, 0, true);
    const playerRefs = yield* tablet1.renderPageReferences(0, playerV1NotePath);

    recorder.record({
      id: "handwrite-player-ink",
      title: 'Handwrite brackets and "loop this bit" on waveform',
      actor: "tablet",
      summary: "Applied the 16-stroke designer player HandwritingSheet onto the waveform section.",
      imageFile: "07-player-v1-annotated.png",
      pngBytes: step07Png,
      assertions: [`Wrote ${playerInk.strokes.length} pressure strokes onto player v1`],
    });

    const committedBeforeLasso = Arr.filter(
      netA.getLog(),
      (entry) => Str.includes("/v1/device/prompts")(entry.url) && entry.status === 202,
    ).length;

    tablet1.lasso(PLAYER_LASSO_RECT);
    yield* tablet1.pressLassoButton("Send");

    yield* tablet1.waitFor(
      () =>
        Arr.filter(
          netA.getLog(),
          (entry) => Str.includes("/v1/device/prompts")(entry.url) && entry.status === 202,
        ).length > committedBeforeLasso,
      { label: "lasso upload committed" },
    );

    const playerAnns = yield* callMcp(
      wsA.agent,
      "manual_annotations",
      { sessionId: pubPlayer.data.sessionId, includePageImages: true },
      AnnotationsResult,
    );

    yield* assertStory(
      playerAnns.data.annotations.length === 1 && playerAnns.data.annotations[0]?.kind === "lasso",
      `Expected 1 lasso annotation, got ${String(playerAnns.data.annotations.length)}`,
    );

    const lassoCropImg = playerAnns.images[0];
    yield* assertStory(lassoCropImg !== undefined, "Agent did not receive lasso crop PNG");
    yield* assertStory(
      playerAnns.images.length >= 2,
      "Agent did not receive full-page context PNG",
    );

    const lassoRefs = yield* cropReferences(playerRefs, PLAYER_LASSO_RECT).pipe(
      Effect.mapError((error) => StoryError.make({ message: error.message })),
    );

    yield* proveStoryInk({
      label: "lasso crop",
      received: lassoCropImg ?? new Uint8Array(),
      references: lassoRefs,
      otherPages: [],
    });

    yield* proveStoryInk({
      label: "lasso page context",
      received: playerAnns.images[1] ?? new Uint8Array(),
      references: playerRefs,
      otherPages: [rolloutRefs],
    });

    yield* proveStoryInk({
      label: "rollout Send, against the player page",
      received: receivedRolloutImg ?? new Uint8Array(),
      references: rolloutRefs,
      otherPages: [playerRefs],
    });

    const playerBlank = decodePng(step06Png);
    const playerInked = decodePng(step07Png);

    const lassoInkCheck = compareInk(
      lassoCropImg ?? step06Png,
      cropRgba(playerBlank, PLAYER_LASSO_RECT),
      cropRgba(playerInked, PLAYER_LASSO_RECT),
    );

    yield* assertStory(
      lassoInkCheck.reached,
      `Agent's lasso crop lacks the handwriting: ${lassoInkCheck.detail}`,
    );

    const contextInkCheck = compareInk(playerAnns.images[1] ?? step06Png, playerBlank, playerInked);

    yield* assertStory(
      contextInkCheck.reached,
      `Agent's lasso page context lacks the handwriting: ${contextInkCheck.detail}`,
    );

    recorder.record({
      id: "agent-receives-lasso-crop",
      title: "Agent receives lasso crop + full-page context",
      actor: "agent",
      summary:
        "Pressed registered Supernote lasso Send button. Agent received the cropped lasso PNG alongside the full page context image.",
      imageFile: "08-player-lasso-crop.png",
      pngBytes: lassoCropImg ?? step07Png,
      assertions: [
        'Annotation kind === "lasso"',
        `Received ${playerAnns.images.length} images (lasso crop + full page context)`,
        `Lasso crop matches the inked crop, not the blank one: ${lassoInkCheck.detail}`,
        `Page context matches the inked page, not the blank one: ${contextInkCheck.detail}`,
      ],
    });

    const playerV2 = buildPlayerFixture(2);

    const updPlayer = yield* callMcp(
      wsA.agent,
      "manual_update",
      {
        documentId: pubPlayer.data.documentId,
        baseRevision: 1,
        resolves: [playerAnns.data.annotations[0]?.id ?? ""],
        sections: [sectionToJson(playerV2.section)],
        note: "Add 0:35 — 1:22 loop range and Loop on pill",
      },
      Updated,
    );

    yield* assertStory(
      updPlayer.data.revision === 2,
      `Expected player v2, got ${updPlayer.data.revision}`,
    );

    const playerV2NotePath = yield* openPlanSection({
      device: tablet1,
      planTitleMatch: "FIELD NOTES",
      sectionTitle: "Loop a field recording",
      versionLabel: "v2",
    });

    const step09Png = yield* tablet1.renderPagePng(playerV2NotePath, 0, true);

    recorder.record({
      id: "open-player-v2",
      title: "Tablet opens audio player v2 (Loop on, 0:35 — 1:22)",
      actor: "tablet",
      summary:
        "Agent updated the player with loop handles and Loop on button; tablet refreshed and opened v2.",
      imageFile: "09-player-v2.png",
      pngBytes: step09Png,
      assertions: ["Player updated to v2 and opened on Nomad"],
    });

    // ---- Scene 7: Transient 503 + response lost after server committed (idempotent replay) ----
    // A tick on the paper left of v2's black "Loop on" pill: drawn on the pill, thin ink hides in
    // it, and the ink check cannot tell the page from one without it.
    yield* tablet1.writeOn(
      0,
      [
        {
          id: "followup-check",
          points: [
            { x: 780, y: 1205, pressure: 0.7 },
            { x: 815, y: 1245, pressure: 0.8 },
            { x: 880, y: 1170, pressure: 0.65 },
          ],
        },
      ],
      playerV2NotePath,
    );

    const replayRefs = yield* tablet1.withIntervalsPaused(
      Effect.gen(function* () {
        const refs = yield* tablet1.renderPageReferences(0, playerV2NotePath);

        netA.addFault({
          kind: "status",
          status: 503,
          pathMatch: "/v1/device/prompts",
          remaining: 1,
        });

        yield* tablet1.pressToolbarButton("Send review");
        yield* tablet1.waitFor(() => tablet1.core.isPluginViewVisible(), { label: "queued note" });
        yield* tablet1.tap("‹ Back");
        yield* tablet1.waitForText("queued on this device");

        yield* tablet1.tap(/^Details$/u);
        yield* tablet1.waitForText("1 pending send");
        yield* tablet1.waitFor(
          () => {
            const retryBtn = tablet1.ui.findPressable("Retry now");

            return Option.isSome(retryBtn) && !retryBtn.value.disabled;
          },
          { label: "Retry now button enabled" },
        );

        netA.addFault({
          kind: "drop_after_commit",
          pathMatch: "/v1/device/prompts",
          remaining: 1,
        });
        yield* tablet1.tap("Retry now");

        yield* tablet1.waitFor(
          () => Arr.some(netA.getLog(), (entry) => entry.fault === "drop_after_commit"),
          { label: "drop_after_commit fault hit" },
        );

        yield* tablet1.waitFor(
          () => {
            const retryBtn = tablet1.ui.findPressable("Retry now");

            return Option.isSome(retryBtn) && !retryBtn.value.disabled;
          },
          { label: "Retry now re-enabled after drop_after_commit" },
        );
        yield* tablet1.tap("Retry now");
        yield* tablet1.waitForText("No pending sends");

        return refs;
      }),
    );

    const replayAnns = yield* callMcp(
      wsA.agent,
      "manual_annotations",
      { sessionId: pubPlayer.data.sessionId, status: "pending", includePageImages: true },
      AnnotationsResult,
    );

    yield* assertStory(
      replayAnns.data.annotations.length === 1,
      `Expected exactly 1 note after 503 + drop_after_commit replay, got ${replayAnns.data.annotations.length}`,
    );

    const replayDeliveredPng = replayAnns.images[0] ?? step09Png;

    yield* proveStoryInk({
      label: "Send after 503 and lost answer",
      received: replayDeliveredPng,
      references: replayRefs,
      otherPages: [playerRefs],
    });

    recorder.record({
      id: "fault-503-and-drop-after-commit",
      title: "Transient 503 and response dropped after server committed",
      actor: "network",
      summary:
        "First Send hit HTTP 503; first retry reached workerd (202 committed) before the response dropped; second retry replayed the same clientId and delivered exactly one note.",
      imageFile: "10-idempotent-replay.png",
      pngBytes: replayDeliveredPng,
      assertions: [
        "HTTP 503 queued item without loss",
        "drop_after_commit left item queued after workerd committed 202",
        "Final retry replayed idempotently: agent received exactly 1 annotation",
      ],
    });

    // ---- Scene 8: Second tablet in same workspace ----
    const code2 = yield* wsA.createPairingCode;
    const tablet2 = yield* SupernoteDevice.make({ name: "Manta", deviceType: 5, network: netA });
    yield* tablet2.start();

    const auth2 = yield* pairDeviceViaUi({
      device: tablet2,
      origin: wsA.pinnedOrigin,
      code: code2,
      deviceName: "Manta",
    });

    yield* tablet2.emitLifeState(2);
    yield* tablet2.waitForText("•••");
    yield* tablet2.waitForText("RELEASE PLAN");
    yield* tablet2.waitForText("FIELD NOTES");

    recorder.record({
      id: "second-tablet-same-workspace",
      title: "Second tablet (Manta) pairs and sees both plans",
      actor: "tablet-2",
      summary:
        "Paired a second simulated Supernote Manta into Workspace A; it immediately listed both v2 documents.",
      assertions: [
        "Manta paired independently with its own credential",
        "Manual lists both RELEASE PLAN v2 and FIELD NOTES v2",
      ],
    });

    // ---- Scene 9: Second workspace isolation ----
    const netB = new NetworkController();

    const wsB = yield* connect({
      stackUrl,
      network: netB,
      label: "Workspace B",
      pinnedOrigin: "https://manual-b.sim.local",
    });

    const tabletB = yield* SupernoteDevice.make({ name: "Nomad B", deviceType: 4, network: netB });
    yield* tabletB.start();

    const authB = yield* pairDeviceViaUi({
      device: tabletB,
      origin: wsB.pinnedOrigin,
      code: wsB.setup.pairingCode.code,
      deviceName: "Nomad B",
    });

    yield* tabletB.emitLifeState(2);
    yield* tabletB.waitForText("•••");
    yield* tabletB.waitForText("Welcome to Manual");

    const wsBSessions = yield* callMcp(wsB.agent, "manual_list", {}, SessionsList);

    yield* assertStory(
      wsBSessions.data.sessions.length === 1 &&
        wsBSessions.data.sessions[0]?.sessionId === wsB.setup.sampleDocument?.sessionId &&
        !Str.includes("RELEASE PLAN")(tabletB.text()),
      "Expected Workspace B to see no session but its own sample's",
    );

    // Workspace A's ids, tried with Workspace B's own credentials.
    const foreignNotes = yield* refusedMcp(wsB.agent, "manual_annotations", {
      sessionId: pubRollout.data.sessionId,
      includePageImages: true,
    });

    yield* assertStory(
      foreignNotes.refused && foreignNotes.images === 0,
      `Workspace B's agent read Workspace A's session: ${foreignNotes.text}`,
    );

    const foreignUpdate = yield* refusedMcp(wsB.agent, "manual_update", {
      documentId: pubRollout.data.documentId,
      baseRevision: 2,
      sections: [{ id: "rollout", title: "Ship offline drafts", body: "Written from B." }],
      note: "Workspace B writing to Workspace A's document",
    });

    yield* assertStory(
      foreignUpdate.refused,
      `Workspace B's agent updated Workspace A's document: ${foreignUpdate.text}`,
    );

    const rolloutSectionPath = `/documents/${pubRollout.data.documentId}/revisions/1/sections/rollout.png`;
    const foreignSection = yield* http(deviceGet(stackUrl, authB.token, rolloutSectionPath));

    yield* assertStory(
      foreignSection.status === 404,
      `Workspace B's tablet asked for Workspace A's section: HTTP ${foreignSection.status}`,
    );

    const foreignRevoke = yield* http(
      operator(
        stackUrl,
        "DELETE",
        `/spaces/${wsB.spaceId}/credentials/${encodeURIComponent(auth1.deviceId)}`,
      ),
    );

    yield* assertStory(
      foreignRevoke.status === 404,
      `Revoking Workspace A's tablet in Workspace B answered HTTP ${foreignRevoke.status}`,
    );

    // Workspace A's tablet token and pairing code, routed to Workspace B: each is unknown there, and
    // still works in Workspace A. An agent's OAuth token names its user, not a space, so it cannot be
    // routed; a forged one is refused.
    const tabletTokenInB = reroute(auth1.token, wsA.spaceId, wsB.spaceId, ".");
    const forgedAgentToken = forgeSignature(wsA.agentToken);
    const codeInA = yield* wsA.createPairingCode;
    const codeInB = reroute(codeInA, wsA.spaceId, wsB.spaceId, "-");

    yield* assertStory(
      tabletTokenInB !== "" && forgedAgentToken !== "" && codeInB !== "",
      "Workspace A's credentials do not have the expected shape",
    );

    const tabletInB = yield* http(deviceGet(stackUrl, tabletTokenInB, rolloutSectionPath));
    const tabletInA = yield* http(deviceGet(stackUrl, auth1.token, rolloutSectionPath));

    yield* assertStory(
      tabletInB.status === 401 && tabletInA.status === 200,
      `Workspace A's tablet token in B: HTTP ${tabletInB.status}; in A: HTTP ${tabletInA.status}`,
    );

    const mcpForged = yield* http(
      request(`${stackUrl}/mcp`, {
        method: "POST",
        token: forgedAgentToken,
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
      }),
    );

    yield* assertStory(
      mcpForged.status === 401,
      `Workspace A's agent token with a forged signature: HTTP ${mcpForged.status}`,
    );

    const pairedInB = yield* http(pair(stackUrl, codeInB));

    yield* assertStory(
      pairedInB.status >= 400 && pairedInB.status < 500,
      `Workspace A's pairing code in B: HTTP ${pairedInB.status}`,
    );

    const pairedInA = yield* http(pair(stackUrl, codeInA));

    yield* assertStory(
      pairedInA.status >= 200 && pairedInA.status < 300,
      `Workspace A's pairing code in A: HTTP ${pairedInA.status}`,
    );

    recorder.record({
      id: "second-workspace-isolation",
      title: "Second workspace sees nothing from Workspace A",
      actor: "workspace-b",
      summary:
        "Provisioned an isolated Workspace B with its own tablet and MCP agent; neither saw Workspace A's plans or sessions, and none of Workspace A's ids or credentials worked from Workspace B.",
      assertions: [
        "Workspace B tablet shows its own sample document",
        "Workspace B MCP agent sees no session but its own sample's",
        "Workspace B's agent is refused Workspace A's session and document, with no images",
        "Workspace B's tablet gets 404 for Workspace A's section",
        "Revoking Workspace A's tablet from Workspace B answers 404; the tablet keeps working",
        "Workspace A's tablet token, agent token and pairing code are refused when routed to Workspace B",
      ],
    });

    // ---- Scene 10: Revoked device ----
    yield* wsA.revokeCredential(auth2.deviceId);
    yield* tablet2.emitLifeState(2);
    yield* tablet2.waitForText("Access was revoked");
    yield* tablet2.waitForText("Pair with Manual");

    recorder.record({
      id: "revoked-device",
      title: "Revoked device is locked out on next refresh",
      actor: "operator",
      summary:
        "Operator revoked Manta's credential in workerd; on returning to Manual the plugin immediately marked the token revoked.",
      assertions: [
        'Manta opens Pair with Manual and displays "Access was revoked"',
        "Revoked credential cannot access workspace",
      ],
    });

    // ---- Scene 11: Denied permission ----
    const countPromptUploads = () =>
      Arr.filter(
        netA.getLog(),
        (e) => e.method === "POST" && Str.includes("/v1/device/prompts")(e.url),
      ).length;

    const promptsBeforeDeny = countPromptUploads();

    tablet1.setPermission("plugin.permission.FILE:WRITE", "deny_once");
    tablet1.open(rolloutV2NotePath, 0);
    yield* tablet1.pressToolbarButton("Send review");
    yield* tablet1.waitForText("FILE:WRITE permission is required");

    yield* assertStory(
      countPromptUploads() === promptsBeforeDeny,
      "Denied permission still triggered an HTTP upload",
    );

    tablet1.setPermission("plugin.permission.FILE:WRITE", "deny");
    yield* tablet1.pressToolbarButton("Send review");
    yield* tablet1.waitForText("FILE:WRITE permission is required");

    yield* assertStory(
      countPromptUploads() === promptsBeforeDeny,
      "Persistent denied permission triggered an HTTP upload",
    );

    tablet1.setPermission("plugin.permission.FILE:WRITE", "always");

    recorder.record({
      id: "denied-permission",
      title: "Denied FILE:WRITE permission blocks Send cleanly",
      actor: "tablet",
      summary:
        "Denied FILE:WRITE (both deny_once and persistent deny); Send reported a permission error without sending any HTTP request.",
      assertions: [
        "deny_once and persistent deny both surface clear permission error in UI",
        "Zero HTTP upload attempts made while permission denied",
      ],
    });

    // ---- Scene 12: Conflict between two agents ----
    const agent2 = yield* wsA.createAgent("Workspace A-agent-2");

    const conflict = yield* callMcp(
      agent2,
      "manual_update",
      {
        documentId: pubRollout.data.documentId,
        baseRevision: 1,
        sections: [
          {
            id: "rollout",
            title: "Ship offline drafts",
            body: "Competing 50% rollout from second agent.",
          },
        ],
        note: "Stale concurrent edit from second agent",
      },
      ConflictResult,
    );

    yield* assertStory(
      conflict.data.status === "conflict",
      `Expected conflict status, got ${conflict.data.status}`,
    );

    recorder.record({
      id: "agent-conflict",
      title: "Conflict between two agents on stale baseRevision",
      actor: "agent-2",
      summary:
        "Second MCP agent attempted manual_update with stale baseRevision 1 while document was already at v2; workerd returned status: conflict.",
      assertions: ['Second agent manual_update returned { status: "conflict" }'],
    });

    // ---- Scene 13: Long plan (12 sections, 3 far-apart marks, drop before Send #3, coherent v2) ----
    yield* runLongPlanScenario({
      stackUrl,
      projectKey: wsA.projectKey,
      device: tablet1,
      deviceToken: auth1.token,
      network: netA,
      agent: wsA.agent,
      recorder,
      outputDir,
    });

    const now = yield* DateTime.now;
    const generatedAt = DateTime.formatIso(now);

    return yield* recorder.writeTo(outputDir, generatedAt);
  }).pipe(Effect.withSpan("Story.runSimulation"));
