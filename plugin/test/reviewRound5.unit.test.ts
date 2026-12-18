import assert from "node:assert/strict";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { PersistedState } from "../src/core/types";
import {
  makeErasedPageElements,
  makeFakePdfBytes,
  makeUnsupportedStarElement,
  openTestPlan,
  PLAN_ID,
  type OpenPlan,
} from "./reviewFixtures.ts";

async function withPlan(run: (plan: OpenPlan) => Promise<void>): Promise<void> {
  const plan = await openTestPlan();

  try {
    await run(plan);
  } finally {
    await plan.close();
  }
}

function statePath(plan: OpenPlan): string {
  return join(plan.storage.privateRoot, "state", "manual-state.json");
}

function readState(plan: OpenPlan): PersistedState {
  // SAFETY: the controller under test wrote this file.
  return JSON.parse(readFileSync(statePath(plan), "utf8")) as PersistedState;
}

function submittedPageSets(plan: OpenPlan): number[][] {
  return plan.server.submittedReviews.map((r) => [...r.expected].sort((a, b) => a - b));
}

describe("review round 5: V1 remove cross-copy trimming at flush time", () => {
  it("Astra R4-01: lost begin reply on overlapping copies never loses B's unique page or triggers idempotency_conflict", async () => {
    await withPlan(async (plan) => {
      const pathA = plan.path;
      const pathB = join(plan.storage.externalStorageDir, "Document", "Manual", "Plan Copy B.pdf");
      copyFileSync(pathA, pathB);

      // 1. Queue A [0] offline.
      plan.server.offline = true;
      plan.draw(0, 200);
      const sharedPage0 = plan.host.docElementsByPage[0];
      assert.ok(sharedPage0);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // 2. Open Copy B with identical ink on page 0 and unique ink on page 1.
      // Reconnect with reviewBeginFault returning drop_after_commit for every begin during Send B.
      plan.advance(1000);
      plan.host.currentFilePath = pathB;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = { 0: sharedPage0 };
      plan.draw(1, 300);
      await plan.controller.refreshActivePage();

      plan.server.offline = false;
      plan.server.reviewBeginFault = () => "drop_after_commit";

      const resB = await plan.controller.sendReview();
      assert.equal(resB.outcome, "queued_offline");

      // Both drafts must still have null reviewId because every begin reply was dropped.
      const outboxBeforeRestart = plan.controller.getSnapshot().reviewOutbox;
      assert.equal(outboxBeforeRestart.length, 2);
      assert.equal(outboxBeforeRestart[0]?.reviewId, null);
      assert.equal(outboxBeforeRestart[1]?.reviewId, null);

      // 3. Clear fault, restart offline, reconnect and force Retry.
      plan.server.reviewBeginFault = null;
      plan.server.offline = true;
      const restarted = await plan.restart();
      plan.server.offline = false;
      await restarted.flushOutbox(true);

      const snap = restarted.getSnapshot();
      assert.equal(snap.reviewOutbox.length, 0);
      assert.equal(snap.reviewRefusals.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[0], [0, 1]]);
    });
  });

  it("Astra R4-02: lost submit reply on overlapping copies delivers both drafts without loss or refusal", async () => {
    await withPlan(async (plan) => {
      const pathA = plan.path;
      const pathB = join(plan.storage.externalStorageDir, "Document", "Manual", "Plan Copy B.pdf");
      copyFileSync(pathA, pathB);

      // Queue A [0] and B [0, 1] offline with identical page 0.
      plan.server.offline = true;
      plan.draw(0, 200);
      const sharedPage0 = plan.host.docElementsByPage[0];
      assert.ok(sharedPage0);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.advance(1000);
      plan.host.currentFilePath = pathB;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = { 0: sharedPage0 };
      plan.draw(1, 300);
      await plan.controller.refreshActivePage();
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      // Restart, reconnect, drop only the first submit reply after commit, then force Retry twice.
      const restarted = await plan.restart();
      plan.server.offline = false;
      let dropFirstSubmit = true;
      plan.server.reviewSubmitFault = () => {
        if (dropFirstSubmit) {
          dropFirstSubmit = false;

          return "drop_after_commit";
        }

        return null;
      };

      await restarted.flushOutbox(true);
      await restarted.flushOutbox(true);

      const snap = restarted.getSnapshot();
      assert.equal(snap.reviewOutbox.length, 0);
      assert.equal(snap.reviewRefusals.length, 0);
      // Duplicate of identical page 0 across two copies is accepted and expected; nothing is lost.
      assert.deepEqual(submittedPageSets(plan), [[0], [0, 1]]);
    });
  });

  it("sends queued drafts exactly as captured across overlapping copies without flush-time pruning", async () => {
    await withPlan(async (plan) => {
      const pathA = plan.path;
      const pathB = join(plan.storage.externalStorageDir, "Document", "Manual", "Plan Copy B.pdf");
      copyFileSync(pathA, pathB);

      plan.server.offline = true;
      plan.draw(0, 200);
      const sharedPage0 = plan.host.docElementsByPage[0];
      assert.ok(sharedPage0);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.advance(1000);
      plan.host.currentFilePath = pathB;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = { 0: sharedPage0 };
      plan.draw(1, 300);
      await plan.controller.refreshActivePage();
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      const restarted = await plan.restart();
      plan.server.offline = false;
      await restarted.flushOutbox(true);

      const snap = restarted.getSnapshot();
      assert.equal(snap.reviewOutbox.length, 0);
      assert.equal(snap.reviewRefusals.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[0], [0, 1]]);
    });
  });

  it("Q1 partial-erase after a lost begin reply persists a fresh clientId and delivers remaining pages without conflict", async () => {
    // Path 1: Q1 partial-erase via reconcileReplaceableDraftsWithNoInk (stale confirmation opened & cancelled).
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 180);
      plan.draw(1, 260);
      const queued = await plan.controller.sendReview();
      assert.equal(queued.outcome, "queued_offline");
      assert.ok(queued.outboxItem);
      const oldClientId = queued.outboxItem.clientId;
      const oldPage1ClientId = queued.outboxItem.pages.find((p) => p.page === 1)?.clientId;
      assert.ok(oldPage1ClientId);

      // Reconnect with lost begin reply: server commits [0, 1] under oldClientId, client keeps reviewId: null.
      plan.server.offline = false;
      plan.server.reviewBeginFault = () => "drop_after_commit";
      await plan.controller.flushOutbox(true);
      assert.equal(plan.controller.getSnapshot().reviewOutbox[0]?.reviewId, null);
      assert.equal(plan.controller.getSnapshot().reviewOutbox[0]?.clientId, oldClientId);

      // Clear fault, publish v2, erase page 0, tap Send review -> opens stale prompt and trims draft to [1].
      plan.server.reviewBeginFault = null;
      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-p0-after-lost-begin");

      const prompted = await plan.controller.sendReview();
      assert.equal(prompted.outcome, "needs_confirmation");
      assert.deepEqual(prompted.pages, [1]);

      await plan.controller.cancelReview();
      const trimmed = plan.controller.getSnapshot().reviewOutbox[0];
      assert.ok(trimmed);
      assert.notEqual(trimmed.clientId, oldClientId);
      assert.equal(trimmed.reviewId, null);
      assert.equal(trimmed.submitAttempted, false);
      assert.deepEqual(
        trimmed.pages.map((p) => p.page),
        [1],
      );
      assert.equal(trimmed.pages[0]?.uploaded, false);
      assert.notEqual(trimmed.pages[0]?.clientId, oldPage1ClientId);

      // Restart, force Retry, confirm -> server receives [[1]] with zero refusals.
      const restarted = await plan.restart();
      await restarted.flushOutbox(true);
      const confirmed = await restarted.confirmReview();
      assert.equal(confirmed.outcome, "sent");
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);
      assert.equal(restarted.getSnapshot().reviewRefusals.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[1]]);
    });

    // Path 2: P1 replacement after a lost begin reply (erase page 0 offline and tap Send review).
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 180);
      plan.draw(1, 260);
      const queued = await plan.controller.sendReview();
      assert.equal(queued.outcome, "queued_offline");
      assert.ok(queued.outboxItem);
      const oldClientId = queued.outboxItem.clientId;

      plan.server.offline = false;
      plan.server.reviewBeginFault = () => "drop_after_commit";
      await plan.controller.flushOutbox(true);
      assert.equal(plan.controller.getSnapshot().reviewOutbox[0]?.reviewId, null);

      plan.server.reviewBeginFault = null;
      plan.server.offline = true;
      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-p0-p1-replace");

      const replaced = await plan.controller.sendReview();
      assert.equal(replaced.outcome, "queued_offline");
      const nextDraft = plan.controller.getSnapshot().reviewOutbox[0];
      assert.ok(nextDraft);
      assert.notEqual(nextDraft.clientId, oldClientId);
      assert.equal(nextDraft.reviewId, null);
      assert.equal(nextDraft.submitAttempted, false);

      const restarted = await plan.restart();
      plan.server.offline = false;
      await restarted.flushOutbox(true);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);
      assert.equal(restarted.getSnapshot().reviewRefusals.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[1]]);
    });
  });
});

describe("review round 5: V2 truthful wording for non-replaceable drafts", () => {
  it("reports 'may already have been sent' ONLY for same-path submit-attempted drafts", async () => {
    await withPlan(async (plan) => {
      plan.draw(0, 200);
      let dropOnce = true;
      plan.server.reviewSubmitFault = () => {
        if (dropOnce) {
          dropOnce = false;

          return "drop_after_commit";
        }

        return null;
      };

      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.offline = true;
      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-attempted");

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "nothing_to_send");
      assert.equal(
        res.message,
        "Nothing new to send. A saved review of page 1 may already have been sent and stays in Outbox.",
      );
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);
    });
  });

  it("does not mention a draft belonging to another copy (other path)", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      const copyB = join(plan.storage.externalStorageDir, "Document", "Manual", "Plan Copy B.pdf");
      copyFileSync(plan.path, copyB);
      plan.host.currentFilePath = copyB;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = {};
      await plan.controller.refreshActivePage();

      // Empty Copy B: must say no handwritten notes found, never mention Copy A's draft.
      const emptyRes = await plan.controller.sendReview();
      assert.equal(emptyRes.outcome, "nothing_to_send");
      assert.equal(emptyRes.message, "No handwritten notes found on this plan.");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // Copy B with erased ink on page 0: must say no visible strokes left, never mention Copy A's draft.
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-copy-b");
      const erasedRes = await plan.controller.sendReview();
      assert.equal(erasedRes.outcome, "nothing_to_send");
      assert.equal(erasedRes.message, "No visible strokes left to send.");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);
    });
  });

  it("reports 'is still waiting in Outbox.' for a legacy unattempted draft of the same file", async () => {
    // Single page
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      const disk = readState(plan);
      delete disk.reviewOutbox?.[0]?.sourcePath;
      delete disk.reviewOutbox?.[0]?.submitAttempted;
      writeFileSync(statePath(plan), JSON.stringify(disk));

      const restarted = await plan.restart();
      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-legacy-one");

      const res = await restarted.sendReview();
      assert.equal(res.outcome, "nothing_to_send");
      assert.equal(
        res.message,
        "Nothing new to send. A review of page 1 is still waiting in Outbox.",
      );
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 1);
    });

    // Multiple pages
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 200);
      plan.draw(2, 300);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      const disk = readState(plan);
      delete disk.reviewOutbox?.[0]?.sourcePath;
      delete disk.reviewOutbox?.[0]?.submitAttempted;
      writeFileSync(statePath(plan), JSON.stringify(disk));

      const restarted = await plan.restart();
      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-legacy-p0");
      plan.host.docElementsByPage[2] = makeErasedPageElements("erased-legacy-p2");

      const res = await restarted.sendReview();
      assert.equal(res.outcome, "nothing_to_send");
      assert.equal(
        res.message,
        "Nothing new to send. A review of pages 1, 3 is still waiting in Outbox.",
      );
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 1);
    });
  });
});

describe("review round 5: V3 offline receipt explains how to cancel a waiting review", () => {
  const EXPECTED_OFFLINE_RECEIPT =
    "Delivery unconfirmed: this review is saved on this device and Manual will retry while it is open. Removing it from Outbox stops the retries, but can't recall pages that may already have been sent.";

  it("includes the take-back sentence on captureAndSend queued_offline receipt", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 200);

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "queued_offline");
      assert.equal(res.message, EXPECTED_OFFLINE_RECEIPT);
      assert.equal(plan.controller.getSnapshot().reviewNotice?.message, EXPECTED_OFFLINE_RECEIPT);
    });
  });

  it("includes the take-back sentence on confirmQueuedStale queued_offline receipt", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;
      await plan.controller.flushOutbox(true);
      assert.ok(plan.controller.getSnapshot().reviewPrompt);

      plan.server.offline = true;
      const confirmed = await plan.controller.confirmReview();
      assert.equal(confirmed.outcome, "queued_offline");
      assert.equal(confirmed.message, EXPECTED_OFFLINE_RECEIPT);
      assert.equal(plan.controller.getSnapshot().reviewNotice?.message, EXPECTED_OFFLINE_RECEIPT);
    });
  });
});

describe("review round 5: V4 confirming after erasing explains draft removal or update", () => {
  it("reports the Q1 removal sentence when confirm removes a waiting draft and no ink remains", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 180);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      // Publish v2, modify page 0, tap Send review -> opens stale confirmation for [0].
      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;
      plan.advance(1000);
      plan.draw(0, 320);

      const prompted = await plan.controller.sendReview();
      assert.equal(prompted.outcome, "needs_confirmation");
      assert.deepEqual(prompted.pages, [0]);

      // Erase page 0 completely before confirming.
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-all-before-confirm");
      const confirmed = await plan.controller.confirmReview();
      assert.equal(confirmed.outcome, "nothing_to_send");
      assert.equal(
        confirmed.message,
        "The waiting review was removed because its pages no longer have ink. Nothing was sent.",
      );
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);
    });
  });

  it("reports the Q1 removal sentence when confirm removes a waiting draft while another new page remains", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 180);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;
      plan.advance(1000);
      plan.draw(1, 260);

      const prompted = await plan.controller.sendReview();
      assert.equal(prompted.outcome, "needs_confirmation");
      assert.deepEqual(prompted.pages, [0, 1]);

      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-p0-keep-p1");
      const confirmed = await plan.controller.confirmReview();
      assert.equal(confirmed.outcome, "file_changed");
      assert.equal(
        confirmed.message,
        "The waiting review was removed because its pages no longer have ink. Nothing was sent.",
      );
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);
    });
  });

  it("reports draft update when confirm trims erased pages from a multi-page waiting draft", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 180);
      plan.draw(1, 260);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;
      plan.advance(1000);
      plan.draw(2, 340);

      const prompted = await plan.controller.sendReview();
      assert.equal(prompted.outcome, "needs_confirmation");
      assert.deepEqual(prompted.pages, [0, 1, 2]);

      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-p0-trim-draft");
      const confirmed = await plan.controller.confirmReview();
      assert.equal(confirmed.outcome, "file_changed");
      assert.equal(
        confirmed.message,
        "The waiting review was updated because erased pages no longer have ink. Nothing was sent.",
      );
      assert.deepEqual(
        plan.controller.getSnapshot().reviewOutbox[0]?.pages.map((p) => p.page),
        [1],
      );
    });
  });
});

describe("review round 5: V5 surviving-mutant coverage", () => {
  it("confirms a waiting draft directly after erasing one of its pages and sends the rest (kills carry-over mutant)", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 180);
      plan.draw(1, 260);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;
      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-p0-direct-confirm");

      const prompted = await plan.controller.sendReview();
      assert.equal(prompted.outcome, "needs_confirmation");
      assert.deepEqual(prompted.pages, [1]);

      // Confirm directly (without cancelling and using Retry now).
      const confirmed = await plan.controller.confirmReview();
      assert.equal(confirmed.outcome, "sent");
      assert.deepEqual(confirmed.pages, [1]);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[1]]);
    });
  });

  it("omits the open held review via promptForQueuedStale's own otherHeld filter (not masked by attachFlushMetadata)", async () => {
    await withPlan(async (plan) => {
      plan.server.registerRevision({
        documentId: "doc_v5_b",
        sessionId: "ses_v5_b",
        title: "Plan B",
        revision: 1,
        latestRevision: 1,
        pdfBytes: makeFakePdfBytes("Plan B V5"),
      });

      // 1. Single held review opened via sendReview() on already-queued pages (calls promptForQueuedStale directly).
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;

      const singlePrompt = await plan.controller.sendReview();
      assert.equal(singlePrompt.outcome, "needs_confirmation");
      const singleSnap = plan.controller.getSnapshot();
      assert.equal(singleSnap.reviewPrompt?.title, "Open plan");
      assert.equal(singleSnap.reviewNotice?.held, undefined);

      // 2. Two held reviews: cancel, queue Plan B offline, publish v2 for Plan B, tap sendReview() on Open plan.
      await plan.controller.cancelReview();

      const openedB = await plan.controller.openPlanForReview({
        documentId: "doc_v5_b",
        revision: 1,
      });

      plan.host.currentFilePath = openedB.path;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = {};
      plan.server.offline = true;
      plan.draw(0, 240);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.setLatestRevision("doc_v5_b", 2);
      plan.server.offline = false;

      // Return to Open plan with its unchanged queued page 0 and tap sendReview().
      plan.host.currentFilePath = plan.path;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = {};
      plan.draw(0, 200);
      await plan.controller.refreshActivePage();

      const twoPrompt = await plan.controller.sendReview();
      assert.equal(twoPrompt.outcome, "needs_confirmation");
      const twoSnap = plan.controller.getSnapshot();
      assert.equal(twoSnap.reviewPrompt?.title, "Open plan");
      assert.deepEqual(
        twoSnap.reviewNotice?.held?.map((h) => h.title),
        ["Plan B"],
      );
    });
  });

  it("reconciles a replaceable draft when confirmPending reaches scan.readyPages.length === 0 after erasing", async () => {
    await withPlan(async (plan) => {
      // 1. Queue replaceable draft [0] offline.
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // 2. Add an unreadable star element on page 1 while leaving page 0 unchanged.
      // sendReview() sees readyPages: [] (page 0 is alreadyQueued) and unreadablePages: [1],
      // so it opens an unreadable-only confirmation while draft [0] stays in Outbox.
      plan.advance(1000);
      plan.host.docElementsByPage[1] = [makeUnsupportedStarElement("star-p1")];

      const prompted = await plan.controller.sendReview();
      assert.equal(prompted.outcome, "needs_confirmation");
      assert.deepEqual(prompted.pages, []);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // 3. Erase page 0 before confirming, keeping page 1 unreadable.
      // sameReadyPages([], []) and sameUnreadablePages([1], [1]) both stay true,
      // so confirmPending hits the scan.readyPages.length === 0 reconcile branch!
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-p0-zero-ready");
      const confirmed = await plan.controller.confirmReview();
      assert.equal(confirmed.outcome, "nothing_to_send");
      assert.equal(
        confirmed.message,
        "The waiting review was removed because its pages no longer have ink. Nothing was sent.",
      );
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);

      // Restart, reconnect, force Retry: erased page 0 must never leave the tablet.
      const restarted = await plan.restart();
      plan.server.offline = false;
      await restarted.flushOutbox(true);
      assert.deepEqual(submittedPageSets(plan), []);
    });
  });
});

describe("review round 5: V6 Send page refusals use plain 'Not sent: ...' wording", () => {
  it("formats live Send page refusal with server message and plain fallback without error codes", async () => {
    await withPlan(async (plan) => {
      plan.draw(0, 200);

      // With server message
      plan.server.promptSubmitFault = () => ({
        status: 422,
        code: "plan_archived",
        message: "This plan has been archived.",
      });

      const resWithMsg = await plan.controller.sendGesture("page");
      assert.equal(resWithMsg.outcome, "error");
      assert.equal(resWithMsg.message, "Not sent: This plan has been archived.");
      assert.equal(
        plan.controller.getSnapshot().banner?.text,
        "Not sent: This plan has been archived.",
      );
      assert.doesNotMatch(resWithMsg.message, /Send rejected|plan_archived/);

      // With empty server message -> plain fallback, never bare code
      plan.server.promptSubmitFault = () => ({
        status: 422,
        code: "plan_archived",
        message: "",
      });

      const resNoMsg = await plan.controller.sendGesture("page");
      assert.equal(resNoMsg.outcome, "error");
      assert.equal(
        resNoMsg.message,
        "Not sent: the server refused this page. Reopen Manual and send again.",
      );
      assert.doesNotMatch(resNoMsg.message, /Send rejected|plan_archived/);
    });
  });

  it("formats queued Send page refusals on flushOutbox and pollOnce as 'Not sent: ...'", async () => {
    // 1. flushOutbox(true)
    await withPlan(async (plan) => {
      plan.draw(0, 200);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendGesture("page")).outcome, "queued_offline");

      plan.server.offline = false;
      plan.server.promptSubmitFault = () => ({
        status: 422,
        code: "plan_archived",
        message: "This plan has been archived.",
      });

      await plan.controller.flushOutbox(true);
      assert.equal(plan.controller.getSnapshot().outbox.length, 0);
      assert.equal(
        plan.controller.getSnapshot().banner?.text,
        "Not sent: This plan has been archived.",
      );
    });

    // 2. pollOnce()
    await withPlan(async (plan) => {
      plan.draw(0, 200);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendGesture("page")).outcome, "queued_offline");

      plan.advance(60_000);
      plan.server.offline = false;
      plan.server.promptSubmitFault = () => ({
        status: 422,
        code: "plan_archived",
        message: "This plan has been archived.",
      });

      await plan.controller.pollOnce();
      assert.equal(plan.controller.getSnapshot().outbox.length, 0);
      assert.equal(
        plan.controller.getSnapshot().banner?.text,
        "Not sent: This plan has been archived.",
      );
    });
  });
});
