/**
 * Step 4 of the whole-plan review: the connection is cut in the middle of the page uploads, the
 * answer to the submit is lost after the server committed it, and the plugin process is killed and
 * started again from its files. One review and one revision must come out of it, and a review the
 * agent has not read in full must say so.
 */

import { Effect, type FileSystem, Option, type Path } from "effect";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import type { HttpClient } from "effect/http";
import * as Str from "effect/String";

import {
  overHttp,
  parsed,
  ReviewedNotes,
  reviewRoutes,
  ReviewsAnswer,
} from "../../../test/fixtures/reviews.ts";
import type { SupernoteDevice } from "../src/device.ts";
import {
  checkReceivedPage,
  countRequests,
  decodeJson,
  FIXTURE_OF_PAGE,
  MARKED_PAGES,
  openPlanPdf,
  publishPlan,
  reviewPlan,
  reviewRequests,
  sectionJson,
  Updated,
  type TabletAuth,
  type Workspace,
} from "./pdfReview.ts";
import { check, fail, type ReviewScenarioError, toScenarioError } from "./reviewEvidence.ts";

export const PLAN_B_TITLE = "RETRY DRILL / SYNC PLAN";

const POLL_PLAN_TITLE = "AUTO POLL / SYNC PLAN";

const DESTINATION = "→ My workspace";

export interface RecoveryResult {
  readonly reviewId: string;
  readonly pdfPath: string;
  readonly beginRequests: number;
  readonly uploadRequests: number;
  readonly submitRequests: number;
  /** Every device review request from the press of Send review on: method, path and outcome. */
  readonly trace: ReadonlyArray<string>;
}

export const runInterruptedReview = (params: {
  readonly ws: Workspace;
  readonly device: SupernoteDevice;
  readonly tablet: TabletAuth;
}): Effect.Effect<
  RecoveryResult,
  ReviewScenarioError,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const { ws, device, tablet } = params;
    const { evidence, network } = ws;
    const routes = reviewRoutes(overHttp(ws.stackUrl, tablet.token));

    evidence.setScene("interrupt");

    const plan = yield* reviewPlan(1, PLAN_B_TITLE);
    const published = yield* publishPlan(ws, plan);

    const pdfPath = yield* openPlanPdf({
      device,
      evidence,
      planTitleMatch: PLAN_B_TITLE,
      versionLabel: "v1",
      button: "Open ›",
    });

    yield* Effect.forEach(
      MARKED_PAGES,
      (page) => device.writeFixtureOn(page, FIXTURE_OF_PAGE[page] ?? "plan-02", pdfPath),
      { concurrency: 1 },
    );

    const references = yield* Effect.forEach(
      MARKED_PAGES,
      (page) => device.renderPageReferences(page, pdfPath),
      { concurrency: 1 },
    );

    const logStart = network.getLog().length;

    // The connection drops after the first page upload reached the server.
    network.cutAfter(1, { pathMatch: "/pages/", method: "POST" });
    yield* device.pressToolbarButton(103);
    yield* device.waitForText("Queued on this device", 60_000);
    yield* evidence.ui(
      device,
      "queued",
      "Connection cut mid-upload: review saved on the device",
      "Plugin shows 'Queued on this device' when connection drops after first page upload",
    );

    yield* check(
      countRequests(network, logStart, reviewRequests.isSubmit) === 0,
      "nothing submitted while the connection is cut",
    );

    const partial = yield* Effect.flatMap(routes.list(published.documentId), (answer) =>
      parsed(answer, ReviewsAnswer),
    );

    yield* check(
      partial.reviews.length === 1 &&
        partial.reviews[0]?.state === "uploading" &&
        (partial.reviews[0]?.received.length ?? 0) === 1,
      "the server holds one uploading review with one page",
    );

    // An uploading review is invisible to the agent: nothing can present it as complete.
    const before = yield* evidence.call(ws.agent, "manual_annotations", {
      sessionId: published.sessionId,
      status: "all",
    });

    const seenBefore = yield* decodeJson(before.text, ReviewedNotes);

    yield* check(
      seenBefore.annotations.length === 0 && seenBefore.reviews.length === 0,
      "the agent sees nothing of an uploading review",
    );

    // Kill the plugin, keep it offline across cold start so the startup poll cannot consume the
    // drop_after_commit fault, and pause foreground poll intervals until the manual retries finish.
    yield* device.kill();
    network.clearFaults();
    network.setOffline(true);

    yield* device.withIntervalsPaused(
      Effect.gen(function* () {
        const restartLogStart = network.getLog().length;

        yield* device.start();
        yield* device.waitForText("queued on this device", 30_000);
        yield* device.waitFor(
          () =>
            Arr.some(
              Arr.drop(network.getLog(), restartLogStart),
              (entry) =>
                entry.fault === "offline" && Str.includes("/v1/device/documents")(entry.url),
            ),
          { label: "startup poll finished while offline" },
        );
        yield* evidence.ui(
          device,
          "restarted",
          "Plugin restarted from disk: review still queued",
          "After process kill and cold start, plugin restores persisted queued status from disk",
        );
        yield* device.tap(/^Details$/u);
        yield* device.waitForText("1 pending send");
        yield* device.waitFor(
          () => {
            const retryBtn = device.ui.findPressable("Retry now");

            return Option.isSome(retryBtn) && !retryBtn.value.disabled;
          },
          { label: "Retry now button enabled" },
        );
        yield* evidence.ui(
          device,
          "outbox",
          "Outbox with the queued review",
          "Outbox lists the saved review with Retry now available after restart",
        );

        network.setOffline(false);
        network.dropAfterCommit({ pathMatch: "/submit", method: "POST", remaining: 1 });
        yield* device.tap("Retry now");

        yield* device.waitFor(
          () => Arr.some(network.getLog(), (entry) => entry.fault === "drop_after_commit"),
          { label: "submit committed and its answer lost", timeoutMs: 60_000 },
        );

        yield* device.waitFor(
          () => {
            const retryBtn = device.ui.findPressable("Retry now");

            return Option.isSome(retryBtn) && !retryBtn.value.disabled;
          },
          { label: "Retry now re-enabled after drop_after_commit" },
        );
        yield* evidence.ui(
          device,
          "retry",
          "Answer lost after the server committed: still queued",
          "When submit response is lost after commit, Outbox keeps the review for an idempotent retry",
        );
        yield* device.tap("Retry now");
        yield* device.waitForText("No pending sends", 60_000);
      }),
    );

    const outboxAfterRetry = device.text();
    const groupedRetryTitle = `Review · ${PLAN_B_TITLE} v1 · 3 pages`;

    yield* check(
      Str.split(groupedRetryTitle)(outboxAfterRetry).length === 2,
      `Outbox shows exactly one grouped review entry "${groupedRetryTitle}"`,
    );

    yield* check(
      !Str.includes("Saved on the server, waiting for delivery.")(outboxAfterRetry),
      "Outbox groups the delivered review instead of listing individual queued page rows",
    );

    yield* evidence.ui(
      device,
      "flushed",
      "Retry delivered the same review: Outbox empty",
      "Idempotent retry clears Outbox without duplicating the committed review and shows one grouped Recent sends entry",
    );

    yield* device.tap("Review details");
    yield* device.waitForText("Sent", 10_000);

    const retryReceiptText = device.text();

    yield* check(
      Str.includes(DESTINATION)(retryReceiptText),
      "Retry now receipt shows the workspace destination",
    );
    yield* check(
      !Str.includes("Queued on this device")(retryReceiptText),
      "Retry now receipt leaves no 'Queued on this device' text behind",
    );
    yield* evidence.ui(
      device,
      "retry-receipt",
      "Retry delivered: Sent receipt",
      "Retry now ends on the review screen with 'Sent', the workspace destination, and no 'Queued on this device' text",
    );
    yield* device.tap("Done");

    const listed = yield* Effect.flatMap(routes.list(published.documentId), (answer) =>
      parsed(answer, ReviewsAnswer),
    );

    const review = listed.reviews[0];

    if (review === undefined) return yield* fail("no review after the retries");

    yield* check(listed.reviews.length === 1, `server holds ${listed.reviews.length} reviews`);
    yield* check(review.state === "submitted", `review is ${review.state}`);
    yield* check(review.prompts.length === 3, `review has ${review.prompts.length} prompts`);

    // A review the agent has not read in full says so and cannot be answered.
    evidence.setScene("interrupt-agent");

    const first = yield* evidence.call(ws.agent, "manual_annotations", {
      sessionId: published.sessionId,
      limit: 1,
      includePageImages: true,
    });

    const firstNotes = yield* decodeJson(first.text, ReviewedNotes);
    const firstSet = firstNotes.reviews[0];

    yield* check(
      firstNotes.reviews.length === 1 &&
        firstSet?.id === review.id &&
        firstSet.returned === 1 &&
        firstSet.unread === 2 &&
        firstNotes.remaining === 2,
      "a cut answer reports the review as partial: 1 returned, 2 unread",
    );

    yield* check(
      Arr.some(first.texts, (text) => Str.includes(`Review ${review.id} is not complete`)(text)),
      "the answer tells the agent the review is not complete",
    );

    const plan2 = yield* reviewPlan(2, PLAN_B_TITLE);

    const refused = yield* evidence.call(ws.agent, "manual_update", {
      documentId: published.documentId,
      baseRevision: 1,
      resolves: [review.id],
      sections: Arr.map(plan2.sections, sectionJson),
      note: "Too early: part of the review is unread.",
    });

    yield* check(
      refused.isError && Str.includes("review_unread")(Arr.join(refused.texts, "\n")),
      `resolving a partly read review is refused: ${refused.text}`,
    );

    const rest = yield* evidence.call(ws.agent, "manual_annotations", {
      sessionId: published.sessionId,
      includePageImages: true,
    });

    const restNotes = yield* decodeJson(rest.text, ReviewedNotes);

    yield* check(
      restNotes.annotations.length === 2 && restNotes.remaining === 0,
      "the rest of the review arrives",
    );

    const images = [...first.pageImages, ...rest.pageImages];

    yield* Effect.forEach(
      MARKED_PAGES,
      (page, index) =>
        Effect.gen(function* () {
          const received = images[index];
          const refs = references[index];

          if (received === undefined || refs === undefined) {
            return yield* fail(`no image for page ${page}`);
          }

          yield* checkReceivedPage({
            received,
            references: refs,
            otherPages: Arr.filter(references, (_, other) => other !== index),
            label: `retried page ${page + 1}`,
          });
        }),
      { concurrency: 1 },
    );

    const updated = yield* evidence.call(ws.agent, "manual_update", {
      documentId: published.documentId,
      baseRevision: 1,
      resolves: [review.id],
      sections: Arr.map(plan2.sections, sectionJson),
      note: "Answers the retried review.",
    });

    const v2 = yield* decodeJson(updated.text, Updated);

    yield* check(v2.revision === 2, `revision ${v2.revision}`);

    const after = yield* Effect.flatMap(routes.list(published.documentId), (answer) =>
      parsed(answer, ReviewsAnswer),
    );

    yield* check(
      after.reviews.length === 1 && after.reviews[0]?.resolvedRevision === 2,
      "still one review, resolved by the one new revision",
    );

    const recoveryResult: RecoveryResult = {
      reviewId: review.id,
      pdfPath,
      beginRequests: countRequests(network, logStart, reviewRequests.isBegin),
      uploadRequests: countRequests(network, logStart, reviewRequests.isPageUpload),
      submitRequests: countRequests(network, logStart, reviewRequests.isSubmit),
      trace: Arr.filterMap(Arr.drop(network.getLog(), logStart), (entry) => {
        const path = new URL(entry.url).pathname;

        return Str.includes("/v1/device/review")(path)
          ? Result.succeed(`${entry.method} ${path} ${entry.fault ?? String(entry.status)}`)
          : Result.failVoid;
      }),
    };

    // Automatic foreground poll delivery: queue a review offline while staying on the review screen, then
    // reconnect and verify the automatic poll replaces "Queued on this device" with "Sent".
    evidence.setScene("poll");

    const pollPlan = yield* reviewPlan(1, POLL_PLAN_TITLE);
    const pollPublished = yield* publishPlan(ws, pollPlan);

    const pollPdfPath = yield* openPlanPdf({
      device,
      evidence,
      planTitleMatch: POLL_PLAN_TITLE,
      versionLabel: "v1",
      button: "Open ›",
    });

    yield* device.writeFixtureOn(1, "plan-02", pollPdfPath);

    network.setOffline(true);
    yield* device.pressToolbarButton(103);
    yield* device.waitForText("Queued on this device", 60_000);
    yield* check(
      Str.includes("Queued on this device")(device.text()),
      "offline review shows 'Queued on this device' before automatic poll delivers it",
    );

    network.setOffline(false);
    yield* device.waitForText("Sent", 30_000);

    const pollReceiptText = device.text();

    yield* check(
      Str.includes(DESTINATION)(pollReceiptText),
      "automatic poll receipt shows the workspace destination",
    );
    yield* check(
      !Str.includes("Queued on this device")(pollReceiptText),
      "automatic poll receipt clears 'Queued on this device'",
    );
    yield* check(
      !Str.includes("Retry")(pollReceiptText),
      "automatic poll receipt removes the retry button",
    );
    yield* evidence.ui(
      device,
      "poll-receipt",
      "Automatic poll delivered: Sent receipt",
      "Automatic foreground poll delivers the queued review and updates the review screen to 'Sent' with the workspace destination and no 'Queued on this device'",
    );

    yield* device.tap("‹ Back");
    yield* device.tapWithin(POLL_PLAN_TITLE, /Review of v1 (sent|read by agent)/u);
    yield* device.waitForText("No pending sends", 10_000);

    const outboxAfterPoll = device.text();
    const groupedPollTitle = `Review · ${POLL_PLAN_TITLE} v1 · 1 page`;

    yield* check(
      Str.split(groupedPollTitle)(outboxAfterPoll).length === 2,
      `Outbox shows exactly one grouped review entry "${groupedPollTitle}" after poll delivery`,
    );
    yield* evidence.ui(
      device,
      "poll-outbox",
      "Outbox after automatic poll: one grouped review entry",
      "Outbox shows No pending sends and one grouped Recent sends entry for the poll-delivered review",
    );

    const pollListed = yield* Effect.flatMap(routes.list(pollPublished.documentId), (answer) =>
      parsed(answer, ReviewsAnswer),
    );

    yield* check(
      pollListed.reviews.length === 1 && pollListed.reviews[0]?.state === "submitted",
      "automatic poll submitted exactly one review",
    );

    return recoveryResult;
  }).pipe(Effect.mapError(toScenarioError));
