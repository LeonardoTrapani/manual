/**
 * Step 5 of the whole-plan review: the gestures that must send nothing, or only what changed.
 *
 * Every refused case checks that no review was begun, no page uploaded and nothing submitted, and
 * that the PDF and its `.mark` ink file are byte for byte what they were (the user's draft stays).
 */

import { Clock, Effect, FileSystem, Option, type Path, type Scope } from "effect";
import * as Arr from "effect/Array";
import type { HttpClient } from "effect/http";
import * as Str from "effect/String";

import { mcpClient, PROJECT, provisioned } from "../../../apps/cloud/test/fixtures/clients.ts";
import {
  overHttp,
  parsed,
  ReviewedNotes,
  reviewRoutes,
  ReviewsAnswer,
} from "../../../test/fixtures/reviews.ts";
import { SupernoteDevice } from "../src/device.ts";
import { markSidecarPathFor } from "../src/marks.ts";
import {
  checkReceivedPage,
  countRequests,
  decodeJson,
  openPlanPdf,
  publishPlan,
  readTabletFile,
  reviewPlan,
  reviewRequests,
  sectionJson,
  Updated,
  type TabletAuth,
  type Workspace,
} from "./pdfReview.ts";
import { check, fail, type ReviewScenarioError, toScenarioError } from "./reviewEvidence.ts";

/** Display page 7: the page marked after the first review was sent and answered. */
const CHANGED_PAGE = 6;

const isLookup = (url: string, method: string) =>
  method === "GET" && Str.includes("/v1/device/review-files/")(new URL(url).pathname);

/** A one-page PDF that no Manual workspace published, sized like a review page (3:4). */
export const unrelatedPdf = (line: string): Uint8Array => {
  const content = `BT /F1 18 Tf 36 400 Td (${line}) Tj ET`;

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 336.96 449.28] /Contents 4 0 R " +
      "/Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];

  let body = "%PDF-1.4\n";
  const offsets: Array<number> = [];

  for (const [index, object] of objects.entries()) {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }

  const xref = body.length;

  const rows = Arr.map(offsets, (offset) => `${Str.padStart(10, "0")(String(offset))} 00000 n \n`);

  body +=
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${Arr.join(rows, "")}` +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  return new TextEncoder().encode(body);
};

/** The PDF hash and the `.mark` bytes of a file, the latter `None` when it has no ink file. */
interface Draft {
  readonly pdf: string;
  readonly mark: Option.Option<Uint8Array>;
}

const draftOf = (device: SupernoteDevice, pdfPath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const markPath = device.resolveExternalPath(markSidecarPathFor(pdfPath));
    const pdf = yield* device.sha256(pdfPath);
    const hasMark = yield* fs.exists(markPath);

    const mark = hasMark ? yield* Effect.asSome(fs.readFile(markPath)) : Option.none<Uint8Array>();

    return { pdf, mark } satisfies Draft;
  }).pipe(Effect.mapError(toScenarioError));

const sameDraft = (before: Draft, after: Draft) =>
  before.pdf === after.pdf &&
  Option.makeEquivalence((a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b)))(
    before.mark,
    after.mark,
  );

interface NoSubmission {
  readonly ws: Workspace;
  readonly device: SupernoteDevice;
  readonly pdfPath: string;
  /** The result title the plugin must show. */
  readonly title: string;
  readonly name: string;
  readonly caption: string;
  /** How many hash lookups the gesture may make. */
  readonly lookups: number;
}

/**
 * `HostActionQueue` deduplicates repeated presses of the same toolbar button id within 350 ms
 * (`Date.now()`). Wait explicitly past that window before pressing `Send review` (button 103)
 * again on the same device so back-to-back cases like `emptyCase` -> `repeatCase` never flake.
 */
const HOST_ACTION_DEBOUNCE_CLEAR_MS = 400;

const lastSendReviewPressByDevice = new WeakMap<SupernoteDevice, number>();

const pressSendReview = (device: SupernoteDevice) =>
  Effect.gen(function* () {
    const previous = lastSendReviewPressByDevice.get(device);

    if (previous !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      const remainingMs = HOST_ACTION_DEBOUNCE_CLEAR_MS - (now - previous);

      if (remainingMs > 0) {
        yield* Effect.sleep(`${remainingMs} millis`);
      }
    }

    const pressedAt = yield* Clock.currentTimeMillis;
    lastSendReviewPressByDevice.set(device, pressedAt);
    yield* device.pressToolbarButton(103);
  });

/**
 * Presses Send review on an open file and expects the plugin to stop with `title`: nothing begun,
 * uploaded or submitted, and the PDF and its ink unchanged.
 */
const expectNoSubmission = (params: NoSubmission) =>
  Effect.gen(function* () {
    const { ws, device, pdfPath } = params;
    const { network } = ws;

    device.open(pdfPath);

    const before = yield* draftOf(device, pdfPath);
    const logStart = network.getLog().length;

    yield* pressSendReview(device);
    yield* device.waitForText(params.title, 60_000);
    yield* ws.evidence.ui(
      device,
      params.name,
      params.caption,
      `Plugin pauses with "${params.title}" and leaves the PDF and ink untouched`,
    );

    const begun = countRequests(network, logStart, reviewRequests.isBegin);
    const uploaded = countRequests(network, logStart, reviewRequests.isPageUpload);
    const submitted = countRequests(network, logStart, reviewRequests.isSubmit);
    const lookups = countRequests(network, logStart, isLookup);

    yield* check(
      begun === 0 && uploaded === 0 && submitted === 0,
      `${params.name}: sent ${begun} begin, ${uploaded} uploads, ${submitted} submits`,
    );

    yield* check(
      lookups <= params.lookups,
      `${params.name}: ${lookups} hash lookups, at most ${params.lookups}`,
    );

    const after = yield* draftOf(device, pdfPath);

    yield* check(sameDraft(before, after), `${params.name}: the PDF or its ink changed`);

    if (params.name === "unpaired" || params.name === "revoked") {
      yield* device.waitForText("Pair with Manual");
      yield* device.tap("✕");
    } else {
      yield* device.tap(Str.includes("(private)")(params.title) ? "Cancel" : "Done");
    }

    return { name: params.name, title: params.title, lookups };
  });

export interface CaseResult {
  readonly name: string;
  readonly title: string;
  readonly lookups: number;
}

export const runReviewCases = (params: {
  readonly ws: Workspace;
  readonly device: SupernoteDevice;
  readonly tablet: TabletAuth;
  readonly main: {
    readonly documentId: string;
    readonly sessionId: string;
    readonly v1Path: string;
    readonly v2Path: string;
  };
  readonly retriedPdfPath: string;
  readonly revokeTablet: Effect.Effect<void, ReviewScenarioError, HttpClient.HttpClient>;
}): Effect.Effect<
  ReadonlyArray<CaseResult>,
  ReviewScenarioError,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient | Scope.Scope
> =>
  Effect.gen(function* () {
    const { ws, device, tablet, main } = params;
    const { evidence, network } = ws;
    const routes = reviewRoutes(overHttp(ws.stackUrl, tablet.token));
    const results: Array<CaseResult> = [];

    evidence.setScene("cases");

    // Empty review: v2 as downloaded, without ink.
    const emptyCase = yield* expectNoSubmission({
      ws,
      device,
      pdfPath: main.v2Path,
      title: "No handwritten notes found",
      name: "empty",
      caption: "Send review on a PDF without ink",
      lookups: 1,
    });

    results.push(emptyCase);

    // The same ink again: nothing new to send.
    const repeatCase = yield* expectNoSubmission({
      ws,
      device,
      pdfPath: main.v1Path,
      title: "were already sent",
      name: "repeat",
      caption: "Send review again without new ink",
      lookups: 1,
    });

    results.push(repeatCase);

    // New ink on v1 while v2 exists: the plugin asks before sending to the older revision.
    yield* device.writeFixtureOn(CHANGED_PAGE, "plan-06", main.v1Path);

    const changedRefs = yield* device.renderPageReferences(CHANGED_PAGE, main.v1Path);
    const beforeAsk = yield* draftOf(device, main.v1Path);
    const askStart = network.getLog().length;

    device.open(main.v1Path);
    yield* pressSendReview(device);
    yield* device.waitForText("Send this review of v1?", 60_000);
    yield* device.waitForText("v2 is available. Your notes apply to v1.");
    yield* evidence.ui(
      device,
      "stale-confirm",
      "New ink on v1 after v2: confirmation",
      "Plugin asks for confirmation before sending 1 newly marked page on stale v1 while v2 exists",
    );

    yield* check(
      Str.includes("Page 7 → My workspace")(device.text()),
      "the confirmation lists only the changed page",
    );

    yield* device.tap("Cancel");

    const afterCancel = yield* draftOf(device, main.v1Path);

    yield* check(
      countRequests(network, askStart, reviewRequests.isBegin) === 0,
      "nothing begun before the confirmation",
    );

    yield* check(sameDraft(beforeAsk, afterCancel), "cancel keeps the PDF and its ink");

    results.push({ name: "stale-cancel", title: "Send this review of v1?", lookups: 0 });

    yield* pressSendReview(device);
    yield* device.waitForText("Send this review of v1?", 60_000);
    yield* device.tap("Send review");
    yield* device.waitForText("Sent", 60_000);
    yield* evidence.ui(
      device,
      "changed-sent",
      "Confirmed: only the changed page is sent",
      "After confirmation, plugin sends only the 1 newly marked page (7) and shows 'Sent'",
    );

    yield* check(
      countRequests(network, askStart, reviewRequests.isBegin) === 1 &&
        countRequests(network, askStart, reviewRequests.isPageUpload) === 1 &&
        countRequests(network, askStart, reviewRequests.isSubmit) === 1,
      "one begin, one page upload, one submit for the changed page",
    );

    const listed = yield* Effect.flatMap(routes.list(main.documentId), (answer) =>
      parsed(answer, ReviewsAnswer),
    );

    const changed = Arr.filter(listed.reviews, (review) => review.resolvedRevision === null);

    yield* check(listed.reviews.length === 2, `document has ${listed.reviews.length} reviews`);

    yield* check(
      changed.length === 1 && Arr.join(Arr.map(changed[0]?.expected ?? [], String), ",") === "6",
      "the new review holds page 7 only",
    );

    const notesAnswer = yield* evidence.call(ws.agent, "manual_annotations", {
      sessionId: main.sessionId,
      includePageImages: true,
    });

    const notes = yield* decodeJson(notesAnswer.text, ReviewedNotes);

    yield* check(
      notes.annotations.length === 1 && notes.annotations[0]?.review?.page === CHANGED_PAGE,
      "the agent gets one new annotation, on page 7",
    );

    const received = notesAnswer.pageImages[0];

    if (received === undefined) return yield* fail("no image of the changed page");

    // Display page 2 carries the first review's ink: the page 7 image must not pass as page 2.
    const page2Refs = yield* device.renderPageReferences(1, main.v1Path);

    yield* checkReceivedPage({
      received,
      references: changedRefs,
      otherPages: [page2Refs],
      label: "changed page 7",
    });
    results.push({ name: "changed", title: "Sent", lookups: 0 });
    yield* device.tap("Done");

    // The downloaded plan PDF edited in place, then replaced by another file.
    const retried = yield* readTabletFile(device, params.retriedPdfPath);
    const edited = Buffer.concat([Buffer.from(retried), Buffer.from("\n% edited on the tablet\n")]);

    yield* device.replaceFile(params.retriedPdfPath, edited);

    const editedCase = yield* expectNoSubmission({
      ws,
      device,
      pdfPath: params.retriedPdfPath,
      title: "Not sent:",
      name: "edited",
      caption: "Send review on a plan PDF edited after download",
      lookups: 0,
    });

    results.push(editedCase);

    yield* device.replaceFile(params.retriedPdfPath, unrelatedPdf("Replaced by a sync"));

    const replacedCase = yield* expectNoSubmission({
      ws,
      device,
      pdfPath: params.retriedPdfPath,
      title: "Not sent:",
      name: "replaced",
      caption: "Send review on a plan PDF replaced by another file",
      lookups: 0,
    });

    results.push(replacedCase);

    // A PDF Manual never published: both online and offline it needs consent before sending anything.
    const unrelatedPath = yield* device.writeExternalFile(
      "Document/Other/Reading notes.pdf",
      unrelatedPdf("Reading notes, not a plan"),
    );

    yield* device.writeFixtureOn(0, "plan-02", unrelatedPath);

    network.setOffline(true);

    const unrelatedOfflineCase = yield* expectNoSubmission({
      ws,
      device,
      pdfPath: unrelatedPath,
      title: "Page 1 → My workspace (private)",
      name: "unrelated-offline",
      caption: "Send review offline on a PDF Manual does not know",
      lookups: 0,
    });

    results.push(unrelatedOfflineCase);

    network.setOffline(false);

    const unrelatedCase = yield* expectNoSubmission({
      ws,
      device,
      pdfPath: unrelatedPath,
      title: "Page 1 → My workspace (private)",
      name: "unrelated",
      caption: "Send review on a PDF Manual does not know",
      lookups: 0,
    });

    results.push(unrelatedCase);

    // A review PDF of another workspace is not a plan of this one.
    const other = yield* provisioned(ws.stackUrl, "Other workspace").pipe(
      Effect.mapError(toScenarioError),
    );

    const otherAgent = yield* mcpClient(ws.stackUrl, other.agent).pipe(
      Effect.mapError(toScenarioError),
    );

    const otherPlan = yield* reviewPlan(1, "OTHER WORKSPACE PLAN");

    const otherPublished = yield* publishPlan(
      { ...ws, agent: otherAgent, projectKey: PROJECT.key },
      otherPlan,
    );

    const otherRoutes = reviewRoutes(overHttp(ws.stackUrl, other.device));
    const otherPdf = yield* otherRoutes.pdf(otherPublished.documentId, 1);

    yield* check(otherPdf.status === 200, `other workspace review.pdf HTTP ${otherPdf.status}`);

    const otherPath = yield* device.writeExternalFile(
      "Document/Other/Shared plan.pdf",
      otherPdf.bytes,
    );

    yield* device.writeFixtureOn(1, "plan-02", otherPath);

    const otherWorkspaceCase = yield* expectNoSubmission({
      ws,
      device,
      pdfPath: otherPath,
      title: "Page 2 → My workspace (private)",
      name: "other-workspace",
      caption: "Send review on another workspace's plan PDF",
      lookups: 0,
    });

    results.push(otherWorkspaceCase);

    // A second tablet that was never paired, with a copy of this workspace's plan PDF.
    const unpaired = yield* SupernoteDevice.make({ name: "Nomad 2", deviceType: 4, network });

    yield* unpaired.start();

    const copy = yield* readTabletFile(device, main.v1Path);
    const copyPath = yield* unpaired.writeExternalFile("Document/Manual/Plan copy.pdf", copy);

    yield* unpaired.writeFixtureOn(1, "plan-02", copyPath);

    const unpairedCase = yield* expectNoSubmission({
      ws,
      device: unpaired,
      pdfPath: copyPath,
      title: "Pair with Manual",
      name: "unpaired",
      caption: "Send review on a tablet that was never paired",
      lookups: 0,
    });

    results.push(unpairedCase);

    // Offline queued review held as stale when v2 arrives before reconnect: confirm path via poll
    // and Outbox Retry now.
    const staleTitle = "STALE QUEUE / LAUNCH PLAN";
    const stalePlan1 = yield* reviewPlan(1, staleTitle);
    const stalePublished = yield* publishPlan(ws, stalePlan1);

    const staleV1Path = yield* openPlanPdf({
      device,
      evidence,
      planTitleMatch: staleTitle,
      versionLabel: "v1",
      button: "Open ›",
    });

    yield* device.writeFixtureOn(1, "plan-02", staleV1Path);

    network.setOffline(true);
    yield* pressSendReview(device);
    yield* device.waitForText("Queued on this device", 60_000);

    const stalePlan2 = yield* reviewPlan(2, staleTitle);

    const staleUpdated = yield* evidence.call(ws.agent, "manual_update", {
      documentId: stalePublished.documentId,
      baseRevision: 1,
      sections: Arr.map(stalePlan2.sections, sectionJson),
      note: "Updated while the tablet was offline.",
    });

    const staleV2 = yield* decodeJson(staleUpdated.text, Updated);

    yield* check(staleV2.revision === 2, `stale queue revision ${staleV2.revision}`);

    network.setOffline(false);
    yield* device.waitForText("Send this review of v1?", 30_000);
    yield* device.waitForText("v2 is available. Your notes apply to v1.");
    yield* evidence.ui(
      device,
      "stale-queued-confirm",
      "Held stale queued review: confirmation prompt",
      "Reconnect holds an offline queued v1 review when v2 exists and surfaces the confirmation prompt",
    );

    yield* device.tap("Cancel");

    const beforeConfirm = yield* Effect.flatMap(routes.list(stalePublished.documentId), (answer) =>
      parsed(answer, ReviewsAnswer),
    );

    yield* check(
      beforeConfirm.reviews.length === 0,
      "held stale queued review is not submitted before confirmation",
    );

    yield* device.waitForText("Review of v1 needs confirmation");
    yield* device.tap("Open Outbox");
    yield* device.waitForText(
      "A newer version is available. Tap Retry now to open the next confirmation — this review won’t be sent until you confirm.",
      10_000,
    );

    const heldOutboxText = device.text();

    yield* check(
      Str.includes("Awaiting confirmation")(heldOutboxText) &&
        Str.includes("Retry now")(heldOutboxText),
      "Outbox shows Awaiting confirmation and Retry now for the held stale queued review",
    );
    yield* evidence.ui(
      device,
      "stale-queued-outbox",
      "Held stale queued review in Outbox",
      "Outbox displays the held stale review with Awaiting confirmation and Retry now",
    );

    yield* device.tap("Retry now");
    yield* device.waitForText("Send this review of v1?", 30_000);
    yield* device.waitForText("v2 is available. Your notes apply to v1.");

    const confirmBtn = device.ui.findPressable("Send review");

    yield* check(
      Option.isSome(confirmBtn) && !confirmBtn.value.disabled,
      "Send review confirmation button is enabled immediately after Retry now opens the prompt",
    );
    yield* device.tap("Send review");
    yield* device.waitForText("Sent", 60_000);

    const staleSentText = device.text();

    yield* check(
      Str.includes("→ My workspace")(staleSentText),
      "confirmed held stale review ends with the workspace destination",
    );
    yield* check(
      !Str.includes("Queued on this device")(staleSentText),
      "confirmed held stale review clears 'Queued on this device'",
    );
    yield* evidence.ui(
      device,
      "stale-queued-sent",
      "Held stale queued review confirmed and sent",
      "Confirming the held stale review from Outbox delivers it and shows 'Sent'",
    );

    const afterConfirm = yield* Effect.flatMap(routes.list(stalePublished.documentId), (answer) =>
      parsed(answer, ReviewsAnswer),
    );

    yield* check(
      afterConfirm.reviews.length === 1 &&
        afterConfirm.reviews[0]?.state === "submitted" &&
        afterConfirm.reviews[0]?.revision === 1,
      "confirmed held stale review submitted once on revision 1",
    );
    yield* device.tap("Done");

    results.push({ name: "stale-queued", title: "Send this review of v1?", lookups: 0 });

    // Last: the operator revokes this tablet. New ink must stay on the tablet.
    yield* params.revokeTablet;
    yield* device.writeFixtureOn(8, "plan-11", main.v1Path);

    const revokedCase = yield* expectNoSubmission({
      ws,
      device,
      pdfPath: main.v1Path,
      title: "Access was revoked",
      name: "revoked",
      caption: "Send review after the tablet was revoked",
      lookups: 1,
    });

    results.push(revokedCase);

    return results;
  }).pipe(Effect.mapError(toScenarioError));
