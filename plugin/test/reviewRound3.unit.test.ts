import assert from "node:assert/strict";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { describePromptStatus } from "../build/test-dist/core/controller.js";
import { recentSends } from "../build/test-dist/ui/recentSends.js";
import type { PersistedState, Review } from "../src/core/types";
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

function countSubmittedPages(plan: OpenPlan): Map<number, number> {
  const counts = new Map<number, number>();

  for (const review of plan.server.submittedReviews) {
    for (const page of review.expected) {
      counts.set(page, (counts.get(page) ?? 0) + 1);
    }
  }

  return counts;
}

describe("review round 3: Q1 erased ink must never leave the tablet", () => {
  it("Astra R3-01 (explicit eraser): removes single-page replaceable draft across restart and reconnect", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      const savedItem = plan.controller.getSnapshot().reviewOutbox[0];
      assert.ok(savedItem);
      const savedPage = savedItem.pages[0];
      assert.ok(savedPage?.inkRelPath);
      const imgPath = join(plan.storage.privateRoot, savedPage.imageRelPath);
      const inkPath = join(plan.storage.privateRoot, savedPage.inkRelPath);
      assert.equal(existsSync(imgPath), true);
      assert.equal(existsSync(inkPath), true);

      // Erase page 0 completely with explicit eraser elements and tap Send review.
      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-p0");

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "nothing_to_send");
      assert.match(res.message, /waiting review was removed/i);
      assert.match(res.message, /no longer have ink/i);
      assert.match(res.message, /nothing was sent/i);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);
      assert.equal(existsSync(imgPath), false);
      assert.equal(existsSync(inkPath), false);

      // Restart, reconnect, and force Retry: server must receive nothing.
      const restarted = await plan.restart();
      plan.server.offline = false;
      await restarted.flushOutbox(true);

      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(submittedPageSets(plan), []);
    });
  });

  it("Astra R3-01 (empty page instead of eraser elements): removes replaceable draft across restart and reconnect", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // Clear page 0 to an empty page (no elements at all).
      plan.advance(1000);
      plan.host.docElementsByPage[0] = [];

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "nothing_to_send");
      assert.match(res.message, /waiting review was removed/i);
      assert.match(res.message, /nothing was sent/i);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);

      const restarted = await plan.restart();
      plan.server.offline = false;
      await restarted.flushOutbox(true);

      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(submittedPageSets(plan), []);
    });
  });

  it("Opus R3-01: all pages erased sends nothing; only some pages erased sends only the remaining page across restart", async () => {
    // Part 1: all pages [0, 1] erased -> nothing sent.
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 180);
      plan.draw(1, 260);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-0");
      plan.host.docElementsByPage[1] = makeErasedPageElements("erased-1");

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "nothing_to_send");
      assert.match(res.message, /waiting review was removed/i);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);

      const restarted = await plan.restart();
      plan.server.offline = false;
      await restarted.flushOutbox(true);
      assert.deepEqual(submittedPageSets(plan), []);
    });

    // Part 2: only page 0 erased while page 1 stays -> only [1] arrives after restart and reconnect.
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 180);
      plan.draw(1, 260);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-0");

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "queued_offline");
      assert.deepEqual(res.pages, [1]);

      const restarted = await plan.restart();
      plan.server.offline = false;
      await restarted.flushOutbox(true);
      assert.deepEqual(submittedPageSets(plan), [[1]]);
    });
  });

  it("Q1: strips erased pages from replaceable draft even when stale confirmation is opened and cancelled", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 180);
      plan.draw(1, 260);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      // Publish v2, reconnect, erase page 0 while keeping page 1, tap Send review -> opens stale prompt.
      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;
      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-0-stale");

      const prompted = await plan.controller.sendReview();
      assert.equal(prompted.outcome, "needs_confirmation");
      assert.deepEqual(prompted.pages, [1]);

      // Cancel without confirming: erased page 0 must already be gone from the queued draft!
      await plan.controller.cancelReview();
      const outboxAfterCancel = plan.controller.getSnapshot().reviewOutbox;
      assert.equal(outboxAfterCancel.length, 1);
      assert.deepEqual(
        outboxAfterCancel[0]?.pages.map((p) => p.page),
        [1],
      );

      // Restart, Retry now, confirm -> server receives ONLY [1], never erased page 0.
      const restarted = await plan.restart();
      await restarted.flushOutbox(true);
      assert.equal(restarted.getSnapshot().reviewPrompt?.revision, 1);
      assert.deepEqual(restarted.getSnapshot().reviewPrompt?.readyPages, [1]);
      const confirmed = await restarted.confirmReview();
      assert.equal(confirmed.outcome, "sent");
      assert.deepEqual(submittedPageSets(plan), [[1]]);
    });
  });

  it("Q1: confirmReview reconciles a replaceable draft if its page was erased before confirming", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 180);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      // Publish v2, draw page 1, tap Send review -> opens stale confirmation for [0, 1].
      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;
      plan.advance(1000);
      plan.draw(1, 260);

      const prompted = await plan.controller.sendReview();
      assert.equal(prompted.outcome, "needs_confirmation");
      assert.deepEqual(prompted.pages, [0, 1]);

      // Before confirming, erase page 0 completely -> confirmReview stops and removes erased draft [0].
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-before-confirm");
      const confirmed = await plan.controller.confirmReview();
      assert.equal(confirmed.outcome, "file_changed");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);

      const restarted = await plan.restart();
      await restarted.flushOutbox(true);
      assert.deepEqual(submittedPageSets(plan), []);
    });
  });

  it("Q1: persists draft removal before deleting private copies and cleans up orphan files after a simulated kill", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      const item = plan.controller.getSnapshot().reviewOutbox[0];
      assert.ok(item);
      const firstPage = item.pages[0];
      assert.ok(firstPage?.inkRelPath);
      const imgRel = firstPage.imageRelPath;
      const inkRel = firstPage.inkRelPath;
      const imgAbs = join(plan.storage.privateRoot, imgRel);
      const inkAbs = join(plan.storage.privateRoot, inkRel);
      assert.equal(existsSync(imgAbs), true);
      assert.equal(existsSync(inkAbs), true);

      // Simulate a kill/failure right after persist() when deleting the draft's private files.
      const origDelete = plan.storage.deletePrivateFile.bind(plan.storage);
      let blockDeletes = true;
      let deleteSawPersistedEmptyOutbox = false;

      plan.storage.deletePrivateFile = async (rootDir, relPath) => {
        if (relPath === imgRel || relPath === inkRel) {
          const diskNow = readState(plan);

          if ((diskNow.reviewOutbox ?? []).length === 0) {
            deleteSawPersistedEmptyOutbox = true;
          }

          if (blockDeletes) {
            throw new Error("simulated kill between persist and delete");
          }
        }

        return origDelete(rootDir, relPath);
      };

      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-kill");

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "nothing_to_send");
      assert.equal(
        deleteSawPersistedEmptyOutbox,
        true,
        "outbox removal must persist BEFORE delete",
      );

      // On disk: outbox is already empty, while orphan copies still sit on disk.
      assert.equal((readState(plan).reviewOutbox ?? []).length, 0);
      assert.equal(existsSync(imgAbs), true);
      assert.equal(existsSync(inkAbs), true);

      // Restart with deletes working again: init() must clean up the orphan copies!
      blockDeletes = false;
      const restarted = await plan.restart();
      assert.equal(existsSync(imgAbs), false, "orphan PNG must be removed on restart");
      assert.equal(existsSync(inkAbs), false, "orphan ink JSON must be removed on restart");

      plan.server.offline = false;
      await restarted.flushOutbox(true);
      assert.deepEqual(submittedPageSets(plan), []);
    });
  });

  it("Q1: leaves non-replaceable drafts (submit-attempted, legacy, other-path) in Outbox and explains plainly", async () => {
    // 1. Submit-attempted draft (offline after lost submit reply)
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

      // Go offline so reconcileSubmitAttempted cannot confirm; erase page 0 and tap Send review.
      plan.server.offline = true;
      plan.advance(1000);
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-submitted");

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "nothing_to_send");
      assert.match(res.message, /saved review/i);
      assert.match(res.message, /may already have been sent/i);
      assert.match(res.message, /stays in Outbox/i);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);
    });

    // 2. Legacy draft (no sourcePath)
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
      plan.host.docElementsByPage[0] = makeErasedPageElements("erased-legacy");

      const res = await restarted.sendReview();
      assert.equal(res.outcome, "nothing_to_send");
      assert.match(res.message, /saved review/i);
      assert.match(res.message, /stays in Outbox/i);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 1);
    });

    // 3. Other-path draft (Copy A queued [0], open empty Copy B)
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

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "nothing_to_send");
      assert.match(res.message, /saved review/i);
      assert.match(res.message, /stays in Outbox/i);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);
    });
  });
});

describe("review round 3: Q2 a copy must never depend on another copy's draft", () => {
  it("Astra R3-02: copy B captures shared page 0 independently so editing copy A never loses page 0", async () => {
    await withPlan(async (plan) => {
      const pathA = plan.path;
      const pathB = join(plan.storage.externalStorageDir, "Document", "Manual", "Plan Copy B.pdf");
      copyFileSync(pathA, pathB);

      // 1. Offline: queue Copy A with page 0.
      plan.server.offline = true;
      plan.draw(0, 200);
      const savedElementsA0 = plan.host.docElementsByPage[0];
      assert.ok(savedElementsA0);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // 2. Open byte-identical Copy B with identical page 0 ink + page 1 ink, and Send review.
      plan.advance(1000);
      plan.host.currentFilePath = pathB;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = { 0: savedElementsA0 };
      plan.draw(1, 300);
      await plan.controller.refreshActivePage();

      const resB = await plan.controller.sendReview();
      assert.equal(resB.outcome, "queued_offline");
      assert.deepEqual(resB.pages, [0, 1], "Copy B must capture page 0 in its own draft");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 2);

      // 3. Return to Copy A, erase page 0, draw page 2, and Send review.
      plan.advance(1000);
      plan.host.currentFilePath = pathA;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = { 0: makeErasedPageElements("erased-a0") };
      plan.draw(2, 400);
      await plan.controller.refreshActivePage();

      const resA2 = await plan.controller.sendReview();
      assert.equal(resA2.outcome, "queued_offline");
      assert.deepEqual(resA2.pages, [2]);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 2);

      // 4. Restart, reconnect, and flush -> server receives page 0 EXACTLY ONCE, plus 1 and 2!
      const restarted = await plan.restart();
      plan.server.offline = false;
      await restarted.flushOutbox(true);

      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);
      const counts = countSubmittedPages(plan);
      assert.equal(counts.get(0), 1, "page 0 must arrive exactly once");
      assert.equal(counts.get(1), 1, "page 1 must arrive exactly once");
      assert.equal(counts.get(2), 1, "page 2 must arrive exactly once");
      assert.equal(counts.size, 3);
    });
  });

  it("Q2: dismissing copy A's draft never loses copy B's shared page 0", async () => {
    await withPlan(async (plan) => {
      const pathA = plan.path;
      const pathB = join(plan.storage.externalStorageDir, "Document", "Manual", "Plan Copy B.pdf");
      copyFileSync(pathA, pathB);

      plan.server.offline = true;
      plan.draw(0, 200);
      const sharedPage0 = plan.host.docElementsByPage[0];
      assert.ok(sharedPage0);
      const resA = await plan.controller.sendReview();
      assert.equal(resA.outcome, "queued_offline");
      assert.ok(resA.outboxItem);
      const draftAClientId = resA.outboxItem.clientId;

      plan.advance(1000);
      plan.host.currentFilePath = pathB;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = { 0: sharedPage0 };
      plan.draw(1, 300);
      await plan.controller.refreshActivePage();

      const resB = await plan.controller.sendReview();
      assert.equal(resB.outcome, "queued_offline");
      assert.deepEqual(resB.pages, [0, 1]);

      // Dismiss A instead of editing it.
      await plan.controller.dismissReviewOutboxItem(draftAClientId);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // Restart, reconnect, flush -> B still delivers [0, 1].
      const restarted = await plan.restart();
      plan.server.offline = false;
      await restarted.flushOutbox(true);

      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[0, 1]]);
    });
  });

  it("Q2: flush-time dedup drops pages already delivered by another copy and removes empty drafts as already_sent", async () => {
    // Part 1: A has [0], B has [0, 1] -> server receives [0] then [1] (page 0 once).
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

      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[0], [1]]);
    });

    // Part 2: A has [0], B has identical [0] -> A delivers [0], then flushing B alone removes B as already_sent.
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
      await plan.controller.refreshActivePage();
      const resB = await plan.controller.sendReview();
      assert.equal(resB.outcome, "queued_offline");
      assert.deepEqual(resB.pages, [0]);
      assert.ok(resB.outboxItem);
      const draftBId = resB.outboxItem.clientId;

      // Delay draft B's nextRetryAt so first flush delivers only A, then second flush hits B alone.
      const disk = readState(plan);
      const diskB = disk.reviewOutbox?.find((x) => x.clientId === draftBId);
      assert.ok(diskB);
      diskB.nextRetryAt = diskB.nextRetryAt + 600_000;
      writeFileSync(statePath(plan), JSON.stringify(disk));

      const restarted = await plan.restart();
      plan.advance(60_000);
      plan.server.offline = false;
      await restarted.flushOutbox(false);
      assert.deepEqual(submittedPageSets(plan), [[0]]);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 1);

      // Now force flush B alone: no page is left unsent -> removed and reported as already_sent.
      await restarted.flushOutbox(true);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[0]]);
      assert.equal(restarted.getSnapshot().reviewNotice?.outcome, "already_sent");
    });
  });
});

describe("review round 3: Q3 plain wording, no internal codes, open held omitted, version not revision", () => {
  it("formats refusal messages as 'Not sent: <server message>' and uses a plain fallback when no message is given", async () => {
    await withPlan(async (plan) => {
      plan.draw(0, 200);

      // 1. Live refusal with server message: no internal code, starts with "Not sent: ".
      plan.server.reviewBeginFault = () => ({
        status: 422,
        code: "plan_archived",
        message: "This plan has been archived.",
      });

      const resWithMsg = await plan.controller.sendReview();
      assert.equal(resWithMsg.outcome, "error");
      assert.equal(resWithMsg.message, "Not sent: This plan has been archived.");
      assert.doesNotMatch(resWithMsg.message, /plan_archived|Review rejected/);
      assert.equal(
        plan.controller.getSnapshot().reviewRefusals[0]?.message,
        "Not sent: This plan has been archived.",
      );
      plan.controller.clearReviewRefusals();

      // 2. Live refusal with empty server message: plain actionable sentence, never a bare code.
      plan.server.reviewBeginFault = () => ({
        status: 422,
        code: "plan_archived",
        message: "",
      });

      const resNoMsg = await plan.controller.sendReview();
      assert.equal(resNoMsg.outcome, "error");
      assert.match(resNoMsg.message, /^Not sent: /);
      assert.doesNotMatch(resNoMsg.message, /plan_archived|Review rejected/);
      assert.match(resNoMsg.message, /Refresh/i);
      plan.controller.clearReviewRefusals();

      // 3. Queued refusal triggered via repeated Send review (already_queued path).
      plan.server.reviewBeginFault = null;
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.offline = false;
      plan.server.reviewBeginFault = () => ({
        status: 422,
        code: "plan_archived",
        message: "This plan has been archived.",
      });

      const resAlreadyQueued = await plan.controller.sendReview();
      assert.equal(resAlreadyQueued.outcome, "error");
      assert.equal(resAlreadyQueued.message, "Not sent: This plan has been archived.");
      assert.doesNotMatch(resAlreadyQueued.message, /plan_archived|Review rejected/);
    });
  });

  it("uses actionable 200-page limit copy for both marked pages and unreadable pages", async () => {
    await withPlan(async (plan) => {
      const pageCount = 205;

      const pages = Array.from({ length: pageCount }, (_, i) => ({
        page: i,
        sectionId: `sec_${i}`,
        sectionTitle: `Section ${i}`,
      }));

      plan.server.registerRevision({
        documentId: "doc_q3_205",
        sessionId: "ses_q3_205",
        title: "Huge Plan",
        revision: 1,
        latestRevision: 1,
        pdfBytes: makeFakePdfBytes("Huge Q3 Plan"),
        pages,
      });

      const opened = await plan.controller.openPlanForReview({
        documentId: "doc_q3_205",
        revision: 1,
      });

      plan.host.currentFilePath = opened.path;
      plan.host.currentPage = 0;
      plan.host.docTotalPages = pageCount;
      plan.host.docElementsByPage = {};

      for (let p = 0; p < 205; p++) {
        plan.draw(p, 150);
      }

      const markedRes = await plan.controller.sendReview();
      assert.equal(markedRes.outcome, "error");
      assert.equal(
        markedRes.message,
        "This review has 205 marked pages. Up to 200 can be sent at once. Use Send page for some pages, or send before marking more.",
      );

      // Unreadable variant: 205 unreadable pages.
      plan.host.docElementsByPage = {};

      for (let p = 0; p < 205; p++) {
        plan.host.docElementsByPage[p] = [makeUnsupportedStarElement(`u_${p}`)];
      }

      const unreadableRes = await plan.controller.sendReview();
      assert.equal(unreadableRes.outcome, "error");
      assert.equal(
        unreadableRes.message,
        "This review has 205 unreadable pages. Up to 200 can be sent at once. Use Send page for some pages, or send before marking more.",
      );
    });
  });

  it("omits the currently open confirmation from notice.held and uses 'version' (never 'revision') in copy", async () => {
    await withPlan(async (plan) => {
      plan.server.registerRevision({
        documentId: "doc_q3_b",
        sessionId: "ses_q3_b",
        title: "Plan B",
        revision: 1,
        latestRevision: 1,
        pdfBytes: makeFakePdfBytes("Plan B Q3"),
      });

      // Single held review: open confirmation for Open plan must NOT repeat itself in notice.held.
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;
      await plan.controller.flushOutbox(true);

      const singleSnap = plan.controller.getSnapshot();
      assert.equal(singleSnap.reviewPrompt?.title, "Open plan");
      assert.equal(singleSnap.reviewNotice?.held, undefined);
      assert.match(singleSnap.reviewNotice?.message ?? "", /newer version \(v2\)/i);
      assert.doesNotMatch(singleSnap.reviewNotice?.message ?? "", /revision/i);

      // Add a second held review (Plan B): open confirmation still omits itself and lists only the other held review.
      await plan.controller.cancelReview();

      const openedB = await plan.controller.openPlanForReview({
        documentId: "doc_q3_b",
        revision: 1,
      });

      plan.host.currentFilePath = openedB.path;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = {};
      plan.server.offline = true;
      plan.draw(0, 240);

      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.setLatestRevision("doc_q3_b", 2);
      plan.server.offline = false;
      await plan.controller.flushOutbox(true);

      const twoSnap = plan.controller.getSnapshot();
      assert.ok(twoSnap.reviewPrompt);
      const openTitle = twoSnap.reviewPrompt.title;
      const otherTitle = openTitle === "Open plan" ? "Plan B" : "Open plan";
      assert.deepEqual(
        twoSnap.reviewNotice?.held?.map((h) => h.title),
        [otherTitle],
      );
      assert.match(twoSnap.reviewNotice?.held?.[0]?.message ?? "", /newer version \(v2\)/i);
      assert.doesNotMatch(twoSnap.reviewNotice?.held?.[0]?.message ?? "", /revision/i);

      // Resolved prompt status uses "version", never "revision".
      const resolvedDesc = describePromptStatus({
        id: "p_1",
        clientId: "c_1",
        kind: "page",
        status: "resolved",
        reason: null,
        sessionId: "ses_1",
        documentId: PLAN_ID,
        revision: 1,
        sectionId: "sec_0",
        resolvedRevision: 2,
        createdAt: "2026-12-16T10:00:00Z",
      });

      assert.match(resolvedDesc.detail ?? "", /version v2/i);
      assert.doesNotMatch(resolvedDesc.detail ?? "", /revision/i);
    });
  });
});

describe("review round 3: Q4 poll records refusals in reviewRefusals", () => {
  it("Opus R3-06: records a refusal found by pollOnce in reviewRefusals even while another notice is on screen", async () => {
    await withPlan(async (plan) => {
      plan.server.registerRevision({
        documentId: "doc_q4_b",
        sessionId: "ses_q4_b",
        title: "Plan B",
        revision: 1,
        latestRevision: 1,
        pdfBytes: makeFakePdfBytes("Plan B Q4"),
      });

      // 1. Queue Open plan offline.
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      // 2. Advance past backoff, reconnect with server refusing Open plan, and run pollOnce() (NOT flushOutbox).
      plan.advance(60_000);
      plan.server.offline = false;
      plan.server.reviewBeginFault = () => ({
        status: 422,
        code: "plan_archived",
        message: "This plan has been archived.",
      });

      await plan.controller.pollOnce();

      const snap = plan.controller.getSnapshot();
      assert.equal(snap.reviewOutbox.length, 0);
      assert.equal(snap.reviewRefusals.length, 1);
      assert.equal(snap.reviewRefusals[0]?.title, "Open plan");
      assert.equal(snap.reviewRefusals[0]?.revision, 1);
      assert.deepEqual(snap.reviewRefusals[0]?.pages, [0]);
      assert.equal(snap.reviewRefusals[0]?.message, "Not sent: This plan has been archived.");
      assert.equal(snap.reviewNotice?.refused?.length, 1);

      // 3. Also test when an undismissed receipt is already on screen during pollOnce().
      plan.controller.clearReviewRefusals();
      plan.controller.clearReviewNotice();
      plan.server.reviewBeginFault = null;

      const openedB = await plan.controller.openPlanForReview({
        documentId: "doc_q4_b",
        revision: 1,
      });

      // Queue Open plan again offline while Plan B will be sent live.
      plan.host.currentFilePath = plan.path;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = {};
      plan.server.offline = true;
      plan.draw(1, 220);
      const queuedA = await plan.controller.sendReview();
      assert.equal(queuedA.outcome, "queued_offline");

      // Reconnect: during Plan B's live send, Open plan fails transiently (503) so it stays queued
      // while Plan B succeeds and leaves an undismissed "sent" receipt on screen.
      plan.server.offline = false;
      plan.host.currentFilePath = openedB.path;
      plan.host.currentPage = 0;
      plan.host.docElementsByPage = {};
      plan.draw(0, 260);
      await plan.controller.refreshActivePage();

      let failFirstBegin = true;
      plan.server.reviewBeginFault = () => {
        if (failFirstBegin) {
          failFirstBegin = false;

          return { status: 503, code: "unavailable", message: "Temporary outage" };
        }

        return null;
      };

      const sentB = await plan.controller.sendReview();
      assert.equal(sentB.outcome, "sent");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // Advance clock so queuedA is ready, refuse it on pollOnce() while Plan B's receipt is on screen.
      plan.advance(120_000);
      plan.server.reviewBeginFault = () => ({
        status: 422,
        code: "plan_archived",
        message: "This plan has been archived.",
      });

      await plan.controller.pollOnce();

      const snap2 = plan.controller.getSnapshot();
      assert.equal(snap2.reviewNotice?.outcome, "sent");
      assert.equal(snap2.reviewNotice?.title, "Plan B");
      assert.equal(snap2.reviewRefusals.length, 1);
      assert.equal(snap2.reviewRefusals[0]?.title, "Open plan");
      assert.equal(snap2.reviewNotice?.refused?.length, 1);
    });
  });
});

describe("review round 3: Q5 compact recentReviews without prompt records", () => {
  it("Opus R3-07: persists compact recentReviews without prompt records and still loads legacy full Review objects", async () => {
    await withPlan(async (plan) => {
      plan.draw(0, 180);
      plan.draw(1, 240);
      const sent = await plan.controller.sendReview();
      assert.equal(sent.outcome, "sent");
      assert.ok(sent.review);

      // Inspect persisted state on disk: NO prompts field / no PromptRecord objects.
      const disk = readState(plan);
      assert.equal(disk.recentReviews?.length, 1);

      const persisted = disk.recentReviews?.[0];
      assert.ok(persisted);
      assert.equal(persisted.id, sent.review.id);
      assert.equal(persisted.documentId, PLAN_ID);
      assert.equal(persisted.revision, 1);
      assert.equal(persisted.title, "Open plan");
      assert.deepEqual(persisted.pages, [0, 1]);
      assert.equal(persisted.state, "submitted");
      assert.ok(persisted.createdAt.length > 0);
      assert.ok(persisted.submittedAt && persisted.submittedAt.length > 0);
      assert.equal("prompts" in persisted, false, "recentReviews must NOT persist prompt records");

      // Restart offline: snap.reviews and recentSends grouping still work.
      plan.server.offline = true;
      const restarted = await plan.restart();
      const snapAfterRestart = restarted.getSnapshot();
      assert.equal(snapAfterRestart.reviews.length, 1);
      assert.deepEqual(snapAfterRestart.reviews[0]?.received, [0, 1]);
      assert.equal(recentSends(snapAfterRestart).length, 1);
      assert.equal(recentSends(snapAfterRestart)[0]?.title, "Review · Open plan v1 · 2 pages");

      // Legacy migration: write an older state with a full Review object (including prompts, no pages/title).
      const legacyReview: Review = {
        ...sent.review,
        prompts: sent.review.prompts,
      };

      const legacyPayload = {
        ...readState(plan),
        recentReviews: [legacyReview],
      };

      writeFileSync(statePath(plan), JSON.stringify(legacyPayload));

      const migrated = await plan.restart();
      const migratedSnap = migrated.getSnapshot();
      assert.equal(migratedSnap.reviews.length, 1);
      assert.equal(migratedSnap.reviews[0]?.id, sent.review.id);
      assert.deepEqual(migratedSnap.reviews[0]?.received, [0, 1]);
      assert.equal(recentSends(migratedSnap).length, 1);
      assert.equal(recentSends(migratedSnap)[0]?.title, "Review · Open plan v1 · 2 pages");

      // Next persist compacts the legacy entry on disk (no prompts field left).
      await migrated.refreshActivePage();
      await migrated.clearBanner();
      plan.server.offline = false;
      await migrated.pollOnce();

      const compactedDisk = readState(plan);
      assert.equal(compactedDisk.recentReviews?.length, 1);

      const compactedEntry = compactedDisk.recentReviews?.[0];
      assert.ok(compactedEntry);
      assert.equal("prompts" in compactedEntry, false);
      assert.deepEqual(compactedEntry.pages, [0, 1]);
    });
  });
});
