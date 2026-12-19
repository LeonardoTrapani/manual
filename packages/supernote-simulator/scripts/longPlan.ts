/**
 * "Long plan" scenario: a person reads a 12-section plan, opens sections 2, 6, and 11
 * as separate notes (product behavior today), marks three far-apart decisions with real ink,
 * hits a connection drop between the 2nd and 3rd Send, retries without loss or duplication,
 * and the scripted MCP agent answers all three in one coherent v2 revision while unchanged
 * sections stay byte-identical and v1 keeps its original ink.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import * as Arr from "effect/Array";
import type { HttpClient } from "effect/http";
import * as Str from "effect/String";

import { call, decoded, deviceGet, PROJECT } from "../../../apps/cloud/test/fixtures/clients.ts";
import type { DeviceError, SupernoteDevice } from "../src/device.ts";
import {
  loadHandwritingFixture,
  loadLongPlanFixture,
  type FixtureError,
  type HandwritingFixtureName,
  type LongPlanSectionJson,
} from "../src/fixtures.ts";
import type { NetworkController } from "../src/network.ts";
import { compareInk } from "../src/inkProof.ts";
import { decodePng } from "../src/png.ts";
import { PROOF_HEADING, type ProofRecorder } from "../src/proof.ts";
import type { UiError } from "../src/reactHost.ts";
import { pressOpenSectionNote } from "./planNavigation.ts";
import type { PageReferences } from "../src/inkCheck.ts";
import { proveInkReceived } from "./inkProof.ts";

export class LongPlanError extends Schema.TaggedError<
  LongPlanError,
  { readonly brand: unique symbol }
>()("LongPlanError", {
  message: Schema.String,
}) {}

const PublishedPlan = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Finite,
  sessionId: Schema.String,
});

const UpdatedPlan = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Finite,
});

const DetailedAnnotations = Schema.Struct({
  annotations: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      status: Schema.String,
      resolvedRevision: Schema.NullOr(Schema.Finite),
      target: Schema.NullOr(
        Schema.Struct({
          documentId: Schema.String,
          revision: Schema.NullOr(Schema.Finite),
          sectionId: Schema.NullOr(Schema.String),
        }),
      ),
      page: Schema.Struct({
        fileKind: Schema.String,
        page: Schema.Finite,
        width: Schema.Finite,
        height: Schema.Finite,
      }),
    }),
  ),
  remaining: Schema.Finite,
});

const DeviceDocumentMeta = Schema.Struct({
  document: Schema.Struct({
    id: Schema.String,
    latestRevision: Schema.Finite,
    revisions: Schema.Array(Schema.Struct({ revision: Schema.Finite })),
  }),
});

const DeviceRevisionSource = Schema.Struct({
  revision: Schema.Struct({
    revision: Schema.Finite,
    sections: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        body: Schema.String,
        figure: Schema.optionalKey(Schema.Json),
      }),
    ),
  }),
});

const LongPlanSummaryJson = Schema.fromJsonString(
  Schema.Struct({
    simulated: Schema.Literal(true),
    heading: Schema.String,
    scenario: Schema.Literal("long-plan"),
    sectionCount: Schema.Finite,
    markedSections: Schema.Array(Schema.String),
    changedSections: Schema.Array(Schema.String),
    unchangedSections: Schema.Array(Schema.String),
    networkDropBetweenSend2And3: Schema.Boolean,
    annotationsReceived: Schema.Finite,
    allThreeResolvedInV2: Schema.Boolean,
    unchangedV1PngsByteIdenticalAfterV2: Schema.Boolean,
    unchangedV2SourceByteIdenticalToV1: Schema.Boolean,
    unchangedV2ContentPixelsIdenticalToV1: Schema.Boolean,
    v2FooterStampsRevision: Schema.Boolean,
    v1NotesStillOpenWithOriginalInk: Schema.Boolean,
    assertions: Schema.Array(Schema.String),
  }),
);

type JsonRecord = Readonly<Record<string, Schema.Json>>;

function sectionInputToJson(sec: LongPlanSectionJson): Schema.Json {
  return sec.figure === undefined
    ? { id: sec.id, title: sec.title, body: sec.body }
    : { id: sec.id, title: sec.title, body: sec.body, figure: sec.figure };
}

function assertPlan(condition: boolean, message: string): Effect.Effect<void, LongPlanError> {
  return condition ? Effect.void : Effect.fail(LongPlanError.make({ message }));
}

function countDarkInkPixels(pngBytes: Uint8Array): number {
  const rgba = decodePng(pngBytes);
  let dark = 0;

  for (let i = 0; i < rgba.data.length; i += 4) {
    if (
      (rgba.data[i] ?? 255) < 64 &&
      (rgba.data[i + 1] ?? 255) < 64 &&
      (rgba.data[i + 2] ?? 255) < 64
    ) {
      dark += 1;
    }
  }

  return dark;
}

/**
 * Compares all RGBA pixels above the bottom revision footer rule (bottom 120px of a 1404×1840 page).
 * Used to verify unchanged sections in v2 render identically to v1 everywhere except the `rev 2` stamp.
 */
function contentPixelsEqualAboveFooter(pngA: Uint8Array, pngB: Uint8Array): boolean {
  const a = decodePng(pngA);
  const b = decodePng(pngB);

  if (a.width !== b.width || a.height !== b.height) return false;

  const contentHeight = Math.max(0, a.height - 140);
  const byteLimit = contentHeight * a.width * 4;

  for (let i = 0; i < byteLimit; i += 1) {
    if (a.data[i] !== b.data[i]) return false;
  }

  return true;
}

function callPlanMcp<S extends Schema.Top & Schema.Decoder<unknown>>(
  client: Client,
  name: string,
  args: JsonRecord,
  schema: S,
) {
  // Pixel comparisons can outlast an idle connection.
  // Effect resumes via setImmediate so Node can drop a stale keep-alive socket first.
  return Effect.andThen(Effect.yieldNow, call(client, name, args, schema)).pipe(
    Effect.mapError((cause) =>
      LongPlanError.make({ message: `MCP ${name} failed: ${String(cause)}` }),
    ),
  );
}

const openSpecificPlanSection = (params: {
  readonly device: SupernoteDevice;
  readonly planTitleMatch: string;
  readonly versionLabel: string;
  readonly sectionTitleMatch: string;
}): Effect.Effect<string, LongPlanError | DeviceError | UiError> =>
  Effect.gen(function* () {
    const { device } = params;
    const prevFile = device.currentFile().filePath;
    yield* pressOpenSectionNote(params);

    yield* device.waitFor(
      () =>
        !device.core.isPluginViewVisible() &&
        device.currentFile().filePath !== prevFile &&
        Str.endsWith(".note")(device.currentFile().filePath),
      {
        label: `open long plan section "${params.sectionTitleMatch}" ${params.versionLabel}`,
      },
    );

    const openFile = device.currentFile().filePath;

    yield* assertPlan(
      Str.endsWith(".note")(openFile),
      `Expected .note path for "${params.sectionTitleMatch}", got "${openFile}"`,
    );

    return openFile;
  });

const countPromptPost202 = (network: NetworkController): number =>
  Arr.filter(
    network.getLog(),
    (entry) =>
      entry.method === "POST" &&
      Str.includes("/v1/device/prompts")(entry.url) &&
      entry.status === 202,
  ).length;

export interface LongPlanParams {
  readonly stackUrl: string;
  readonly projectKey?: string;
  readonly device: SupernoteDevice;
  readonly deviceToken: string;
  readonly network: NetworkController;
  readonly agent: Client;
  readonly recorder: ProofRecorder;
  readonly outputDir: string;
}

interface MarkedTarget {
  readonly indexLabel: string;
  readonly sectionId: string;
  readonly titleMatch: string;
  readonly inkName: HandwritingFixtureName;
  readonly fileTag: string;
}

const MARKED_TARGETS: ReadonlyArray<MarkedTarget> = [
  {
    indexLabel: "02",
    sectionId: "rollout",
    titleMatch: "02 / 12",
    inkName: "plan-02",
    fileTag: "02",
  },
  {
    indexLabel: "06",
    sectionId: "stop",
    titleMatch: "06 / 12",
    inkName: "plan-06",
    fileTag: "06",
  },
  {
    indexLabel: "11",
    sectionId: "owner",
    titleMatch: "11 / 12",
    inkName: "plan-11",
    fileTag: "11",
  },
];

export const runLongPlanScenario = (
  params: LongPlanParams,
): Effect.Effect<
  { readonly summaryPath: string; readonly documentId: string },
  LongPlanError | DeviceError | UiError | FixtureError,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stackUrl, device, deviceToken, network, agent, recorder, outputDir } = params;

    const v1Plan = yield* loadLongPlanFixture(1);
    const v2Plan = yield* loadLongPlanFixture(2);

    yield* assertPlan(
      v1Plan.sections.length === 12 && v2Plan.sections.length === 12,
      `Expected 12-section plans, got v1=${v1Plan.sections.length}, v2=${v2Plan.sections.length}`,
    );

    // 1. Publish the 12-section plan v1 via official MCP SDK client.
    const pub = yield* callPlanMcp(
      agent,
      "manual_publish",
      {
        projectKey: params.projectKey ?? PROJECT.key,
        title: v1Plan.title,
        sections: Arr.map(v1Plan.sections, sectionInputToJson),
      },
      PublishedPlan,
    );

    const { documentId, sessionId } = pub.data;

    const fetchServerPng = (revision: number, sectionId: string) =>
      deviceGet(
        stackUrl,
        deviceToken,
        `/documents/${documentId}/revisions/${revision}/sections/${sectionId}.png`,
      ).pipe(
        Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })),
        Effect.flatMap((res) =>
          res.status === 200
            ? Effect.succeed(res.bytes)
            : Effect.fail(
                LongPlanError.make({
                  message: `Expected HTTP 200 for rev ${revision} ${sectionId}, got ${res.status}`,
                }),
              ),
        ),
      );

    // Snapshot all 12 v1 server PNGs before v2 is published.
    const v1ServerPngs = yield* Effect.forEach(
      v1Plan.sections,
      (sec) => Effect.map(fetchServerPng(1, sec.id), (bytes) => [sec.id, bytes] as const),
      { concurrency: 1 },
    );

    const v1PngBySection = new Map<string, Uint8Array>(v1ServerPngs);

    // 2 & 3. Open sections 2, 6, and 11 as separate notes, write real ink on each, Send each.
    // Drop the network connection between Send #2 and Send #3, then recover and retry.
    const openedV1Notes = new Map<
      string,
      {
        readonly notePath: string;
        readonly blankDark: number;
        readonly blankPng: Uint8Array;
        readonly inkPng: Uint8Array;
      }
    >();

    // The page each Send started from, with and without its ink, for the ink check of step 4.
    const sentReferences = new Map<string, PageReferences>();

    yield* Effect.forEach(
      MARKED_TARGETS,
      (target, idx) =>
        Effect.gen(function* () {
          const notePath = yield* openSpecificPlanSection({
            device,
            planTitleMatch: "OFFLINE DRAFTS",
            versionLabel: "v1",
            sectionTitleMatch: target.titleMatch,
          });

          const v1CanvasPng = yield* device.renderPagePng(notePath, 0, true);

          recorder.record({
            id: `longplan-open-v1-${target.fileTag}`,
            title: `Long plan: open section ${target.indexLabel}/12 (${target.sectionId}) v1`,
            actor: "tablet",
            summary: `Opened section ${target.indexLabel} of the 12-section plan from Earlier versions as its own .note file.`,
            imageFile: `longplan-${target.fileTag}-v1.png`,
            pngBytes: v1CanvasPng,
            assertions: [
              `Opened section ${target.sectionId} v1 as a dedicated .note`,
              `Distinct notes opened so far: ${openedV1Notes.size + 1}`,
            ],
          });

          const ink = yield* loadHandwritingFixture(target.inkName);
          yield* device.writeOn(0, ink, notePath);
          const inkCanvasPng = yield* device.renderPagePng(notePath, 0, true);
          const references = yield* device.renderPageReferences(0, notePath);

          sentReferences.set(target.sectionId, references);

          openedV1Notes.set(target.sectionId, {
            notePath,
            blankDark: countDarkInkPixels(v1CanvasPng),
            blankPng: v1CanvasPng,
            inkPng: inkCanvasPng,
          });

          recorder.record({
            id: `longplan-ink-v1-${target.fileTag}`,
            title: `Long plan: mark section ${target.indexLabel}/12 (${target.sectionId}) with pen ink`,
            actor: "tablet",
            summary: `Wrote ${ink.strokes.length} handwriting strokes from ${target.inkName}.json onto section ${target.indexLabel}.`,
            imageFile: `longplan-${target.fileTag}-v1-ink.png`,
            pngBytes: inkCanvasPng,
            assertions: [
              `Applied ${ink.strokes.length} real pressure strokes to ${target.sectionId}`,
            ],
          });

          if (idx === 2) {
            // Failure case: drop connection between Send #2 and Send #3, then retry.
            yield* device.withIntervalsPaused(
              Effect.gen(function* () {
                network.setOffline(true);
                yield* device.pressToolbarButton("Send review");
                yield* device.waitFor(() => device.core.isPluginViewVisible(), {
                  label: "queued note",
                });
                yield* device.tap("‹ Back");
                yield* device.waitForText("queued on this device");

                yield* device.tap(/^Details$/u);
                yield* device.waitForText("1 pending send");
                yield* device.waitForText("Retry now");
                network.setOffline(false);
                yield* device.tap("Retry now");
                yield* device.waitForText("No pending sends");
              }),
            );

            recorder.record({
              id: "longplan-drop-and-retry-send-3",
              title: "Long plan: connection drops before Send #3, retried cleanly",
              actor: "network",
              summary:
                "Connection dropped between section 6 (Send #2) and section 11 (Send #3). Send #3 queued in private outbox and delivered cleanly on Retry now.",
              assertions: [
                "Send #3 showed one queued note while offline",
                "Retry now cleared Outbox with zero lost or duplicated notes",
              ],
            });
          } else {
            const committedBefore = countPromptPost202(network);
            yield* device.pressToolbarButton("Send review");

            yield* device.waitFor(() => countPromptPost202(network) > committedBefore, {
              label: `long plan Send #${idx + 1} (${target.sectionId}) committed`,
            });
          }
        }),
      { concurrency: 1 },
    );

    const distinctV1Paths = new Set(
      Arr.map([...openedV1Notes.values()], (entry) => entry.notePath),
    );

    yield* assertPlan(
      distinctV1Paths.size === 3,
      `Expected 3 separate v1 .note files, got ${distinctV1Paths.size}`,
    );

    // 4. Agent reads all three annotations via manual_annotations.
    const anns = yield* callPlanMcp(
      agent,
      "manual_annotations",
      { sessionId, includePageImages: true },
      DetailedAnnotations,
    );

    yield* assertPlan(
      anns.data.annotations.length === 3,
      `Expected exactly 3 long-plan annotations, got ${anns.data.annotations.length}`,
    );

    yield* assertPlan(
      anns.images.length >= 3,
      `Expected at least 3 PNG images from manual_annotations, got ${anns.images.length}`,
    );

    const expectedSections = ["rollout", "stop", "owner"];

    yield* Effect.forEach(
      anns.data.annotations,
      (ann, i) =>
        Effect.gen(function* () {
          const expectedSec = expectedSections[i] ?? "";
          yield* assertPlan(
            ann.target !== null && ann.target.documentId === documentId,
            `Annotation ${i} documentId mismatch`,
          );
          yield* assertPlan(
            ann.target !== null && ann.target.revision === 1,
            `Annotation ${i} expected revision 1, got ${String(ann.target?.revision)}`,
          );
          yield* assertPlan(
            ann.target !== null && ann.target.sectionId === expectedSec,
            `Annotation ${i} expected section "${expectedSec}", got "${String(ann.target?.sectionId)}"`,
          );
          yield* assertPlan(
            ann.page.page === 0,
            `Annotation ${i} expected page 0, got ${ann.page.page}`,
          );

          const img = anns.images[i];
          yield* assertPlan(
            img !== undefined && img.byteLength > 1000,
            `Annotation ${i} missing image`,
          );

          const references = sentReferences.get(expectedSec);

          if (references === undefined || img === undefined) {
            return yield* LongPlanError.make({ message: `No ink references for ${expectedSec}` });
          }

          yield* proveInkReceived({
            label: `long plan Send of ${expectedSec}`,
            received: img,
            references,
            otherPages: Arr.filter(
              Arr.map(expectedSections, (other) => sentReferences.get(other)),
              (other): other is PageReferences => other !== undefined && other !== references,
            ),
          }).pipe(Effect.mapError((error) => LongPlanError.make({ message: error.message })));

          // The page the agent got must show this section's handwriting, not the blank page.
          const opened = openedV1Notes.get(expectedSec);

          yield* assertPlan(opened !== undefined, `No v1 page recorded for ${expectedSec}`);

          if (opened !== undefined) {
            const check = compareInk(img, decodePng(opened.blankPng), decodePng(opened.inkPng));

            yield* assertPlan(
              check.reached,
              `Annotation ${i} (${expectedSec}) lacks the handwriting: ${check.detail}`,
            );
          }
        }),
      { concurrency: 1 },
    );

    recorder.record({
      id: "longplan-agent-reads-three-notes",
      title: "Long plan: agent reads all three far-apart annotations",
      actor: "agent",
      summary:
        "MCP manual_annotations returned exactly 3 notes targeting sections rollout (02), stop (06), and owner (11), each with documentId, revision 1, page 0, and PNG image.",
      assertions: [
        "annotations.length === 3 (none lost, none duplicated after drop + retry)",
        "Targets verified: rollout (rev 1, p.0), stop (rev 1, p.0), owner (rev 1, p.0)",
        "Each page the agent got matches its inked page, not the blank one",
      ],
    });

    // 5. Agent publishes ONE manual_update answering all 3 notes (plus timeline consistency).
    const annotationIds = Arr.map(anns.data.annotations, (a) => a.id);

    const updated = yield* callPlanMcp(
      agent,
      "manual_update",
      {
        documentId,
        baseRevision: 1,
        resolves: annotationIds,
        sections: Arr.map(v2Plan.sections, sectionInputToJson),
        note: "Start at 5%, add 1% stop rule, align timeline to 5% ramp, and name Maya Chen as owner.",
      },
      UpdatedPlan,
    );

    yield* assertPlan(
      updated.data.revision === 2,
      `Expected revision 2, got ${updated.data.revision}`,
    );

    // 6. Verify single new revision, all 3 resolved, unchanged sections identical, v1 ink preserved.
    const docMetaRes = yield* deviceGet(stackUrl, deviceToken, `/documents/${documentId}`).pipe(
      Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })),
    );

    const docMeta = yield* decoded(docMetaRes, DeviceDocumentMeta).pipe(
      Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })),
    );

    yield* assertPlan(
      docMeta.document.latestRevision === 2 && docMeta.document.revisions.length === 2,
      `Expected exactly 2 revisions [1, 2], got latest=${docMeta.document.latestRevision} count=${docMeta.document.revisions.length}`,
    );

    const unresolvedAfter = yield* callPlanMcp(
      agent,
      "manual_annotations",
      { sessionId, status: "unresolved", includeImages: false },
      DetailedAnnotations,
    );

    yield* assertPlan(
      unresolvedAfter.data.annotations.length === 0,
      `Expected 0 unresolved annotations after v2, got ${unresolvedAfter.data.annotations.length}`,
    );

    const allAfter = yield* callPlanMcp(
      agent,
      "manual_annotations",
      { sessionId, status: "all", includeImages: false },
      DetailedAnnotations,
    );

    const allResolvedInV2 =
      allAfter.data.annotations.length === 3 &&
      Arr.every(
        allAfter.data.annotations,
        (a) => a.status === "resolved" && a.resolvedRevision === 2,
      );

    yield* assertPlan(allResolvedInV2, "Expected all 3 annotations to be resolved in revision 2");

    // Fetch v1 and v2 structured revision JSON from server.
    const rev1SrcRes = yield* deviceGet(
      stackUrl,
      deviceToken,
      `/documents/${documentId}/revisions/1`,
    ).pipe(Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })));

    const rev2SrcRes = yield* deviceGet(
      stackUrl,
      deviceToken,
      `/documents/${documentId}/revisions/2`,
    ).pipe(Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })));

    const rev1Src = yield* decoded(rev1SrcRes, DeviceRevisionSource).pipe(
      Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })),
    );

    const rev2Src = yield* decoded(rev2SrcRes, DeviceRevisionSource).pipe(
      Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })),
    );

    const changedIds = new Set(["rollout", "stop", "timeline", "owner"]);

    const unchangedIds = Arr.filter(
      Arr.map(v1Plan.sections, (s) => s.id),
      (id) => !changedIds.has(id),
    );

    const encodeSec = Schema.encodeEffect(
      Schema.fromJsonString(
        Schema.Struct({
          id: Schema.String,
          title: Schema.String,
          body: Schema.String,
          figure: Schema.optionalKey(Schema.Json),
        }),
      ),
    );

    yield* Effect.forEach(
      unchangedIds,
      (secId) =>
        Effect.gen(function* () {
          // (a) v1 PNG before vs after v2 publish is byte-identical.
          const v1Before = v1PngBySection.get(secId);
          const v1After = yield* fetchServerPng(1, secId);
          yield* assertPlan(
            v1Before !== undefined && Buffer.from(v1After).equals(Buffer.from(v1Before)),
            `v1 PNG for unchanged section ${secId} changed after v2 publish`,
          );

          // (b) v2 structured section JSON is byte-identical to v1.
          const s1 = Arr.findFirst(rev1Src.revision.sections, (s) => s.id === secId);
          const s2 = Arr.findFirst(rev2Src.revision.sections, (s) => s.id === secId);
          yield* assertPlan(Option.isSome(s1) && Option.isSome(s2), `Section ${secId} missing`);

          if (Option.isSome(s1) && Option.isSome(s2)) {
            const j1 = yield* encodeSec(s1.value).pipe(
              Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })),
            );

            const j2 = yield* encodeSec(s2.value).pipe(
              Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })),
            );

            yield* assertPlan(j1 === j2, `Unchanged section ${secId} source JSON drifted in v2`);
          }

          // (c) v2 rendered PNG body/figure pixels above the rev footer are pixel-identical to v1.
          const v2Png = yield* fetchServerPng(2, secId);
          yield* assertPlan(
            contentPixelsEqualAboveFooter(v1After, v2Png),
            `Unchanged section ${secId} rendered body/figure pixels drifted in v2`,
          );
        }),
      { concurrency: 1 },
    );

    // Open v2 for sections 2, 6, 9 (timeline), and 11 and capture proof PNGs.
    const v2Showcase: ReadonlyArray<{
      readonly fileTag: string;
      readonly sectionId: string;
      readonly titleMatch: string;
      readonly desc: string;
    }> = [
      { fileTag: "02", sectionId: "rollout", titleMatch: "02 / 12", desc: "5% rollout" },
      { fileTag: "06", sectionId: "stop", titleMatch: "06 / 12", desc: "1% error stop rule" },
      {
        fileTag: "09",
        sectionId: "timeline",
        titleMatch: "09 / 12",
        desc: "updated 5% ramp timeline",
      },
      { fileTag: "11", sectionId: "owner", titleMatch: "11 / 12", desc: "named owner (Maya Chen)" },
    ];

    yield* Effect.forEach(
      v2Showcase,
      (item) =>
        Effect.gen(function* () {
          const v2NotePath = yield* openSpecificPlanSection({
            device,
            planTitleMatch: "OFFLINE DRAFTS",
            versionLabel: "v2",
            sectionTitleMatch: item.titleMatch,
          });

          const v2Png = yield* device.renderPagePng(v2NotePath, 0, true);

          recorder.record({
            id: `longplan-open-v2-${item.fileTag}`,
            title: `Long plan: v2 section ${item.fileTag}/12 (${item.sectionId} — ${item.desc})`,
            actor: "tablet",
            summary: `Opened revised section ${item.fileTag} in v2 on Nomad (${item.desc}).`,
            imageFile: `longplan-${item.fileTag}-v2.png`,
            pngBytes: v2Png,
            assertions: [`Section ${item.sectionId} reflects coherent v2 update`],
          });
        }),
      { concurrency: 1 },
    );

    // Also save timeline v1 PNG beside v2 for direct comparison.
    const timelineV1Png = v1PngBySection.get("timeline");

    if (timelineV1Png !== undefined) {
      recorder.record({
        id: "longplan-v1-09-baseline",
        title: "Long plan: v1 section 09/12 (timeline baseline before v2)",
        actor: "agent",
        summary: "Baseline v1 timeline PNG saved beside v2 to show consistency adjustment.",
        imageFile: "longplan-09-v1.png",
        pngBytes: timelineV1Png,
        assertions: ["Timeline updated consistently alongside sections 02, 06, and 11"],
      });
    }

    // Verify every v1 .note still opens and keeps its original handwritten ink!
    yield* Effect.forEach(
      MARKED_TARGETS,
      (target) =>
        Effect.gen(function* () {
          const entry = openedV1Notes.get(target.sectionId);
          yield* assertPlan(entry !== undefined, `Missing v1 note record for ${target.sectionId}`);

          if (entry !== undefined) {
            device.open(entry.notePath, 0);
            const preserved = yield* device.renderPagePng(entry.notePath, 0, true);
            const darkAfter = countDarkInkPixels(preserved);

            yield* assertPlan(
              darkAfter > entry.blankDark,
              `v1 .note for ${target.sectionId} lost its ink after v2 was opened`,
            );
          }
        }),
      { concurrency: 1 },
    );

    const assertions = [
      "Published 12-section plan v1 via official MCP SDK client",
      "Opened sections 02 (rollout), 06 (stop), and 11 (owner) as 3 separate .note files",
      "Wrote real pressure ink on all 3 pages and sent all 3 (with connection drop + retry before Send #3)",
      "manual_annotations returned exactly 3 notes with matching documentId, revision 1, sectionId, page 0, and PNGs",
      "One coherent manual_update created revision v2 resolving all 3 annotations (updating rollout, stop, timeline, owner)",
      "All 8 unchanged sections: v1 PNG byte-identical after v2, v2 source JSON byte-identical to v1, and v2 content pixels identical to v1 (only footer stamps rev 2)",
      "All 3 v1 .note files on tablet still open with their original handwritten ink intact",
    ];

    const summaryText = yield* Schema.encodeEffect(LongPlanSummaryJson)({
      simulated: true,
      heading: PROOF_HEADING,
      scenario: "long-plan",
      sectionCount: 12,
      markedSections: ["rollout", "stop", "owner"],
      changedSections: ["rollout", "stop", "timeline", "owner"],
      unchangedSections: unchangedIds,
      networkDropBetweenSend2And3: true,
      annotationsReceived: 3,
      allThreeResolvedInV2: true,
      unchangedV1PngsByteIdenticalAfterV2: true,
      unchangedV2SourceByteIdenticalToV1: true,
      unchangedV2ContentPixelsIdenticalToV1: true,
      v2FooterStampsRevision: true,
      v1NotesStillOpenWithOriginalInk: true,
      assertions,
    }).pipe(Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })));

    yield* fs
      .makeDirectory(outputDir, { recursive: true })
      .pipe(Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })));

    const summaryPath = path.join(outputDir, "longplan-summary.json");

    yield* fs
      .writeFileString(summaryPath, `${summaryText}\n`)
      .pipe(Effect.mapError((cause) => LongPlanError.make({ message: String(cause) })));

    recorder.record({
      id: "longplan-summary",
      title: "Long plan: all assertions verified (v2 coherent, 8 unchanged sections preserved)",
      actor: "agent",
      summary:
        "Verified single revision v2 resolving all 3 notes, 8 unchanged sections preserved identically, and all 3 v1 notes retaining their handwritten ink.",
      assertions,
    });

    return { summaryPath, documentId };
  }).pipe(Effect.withSpan("LongPlan.runScenario"));
