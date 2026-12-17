import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { ManualApiClient } from "../build/test-dist/core/apiClient.js";
import { ManualController } from "../build/test-dist/core/controller.js";
import { recentSends } from "../build/test-dist/ui/recentSends.js";
import type { PersistedState, Review } from "../src/core/types";
import { makeNodeMultipartBuilder, makeSdkAccessor } from "./nodeAdapters.ts";
import {
  makeErasedPageElements,
  makeFakePdfBytes,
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

describe("review round 2: P1 queued review lifecycle", () => {
  it("R2-01: does not duplicate an accepted page when submit reply is lost and status read fails before new ink", async () => {
    await withPlan(async (plan) => {
      let blockStatusReads = false;

      const makeController = async () => {
        const api = new ManualApiClient({
          allowLoopbackHttp: true,
          buildMultipartFile: makeNodeMultipartBuilder(),
          fetchImpl: async (input, init) => {
            const url = new URL(input);

            if (
              blockStatusReads &&
              (init?.method ?? "GET") === "GET" &&
              /^\/v1\/device\/reviews\/[^/]+$/u.test(url.pathname)
            ) {
              throw new Error("simulated status read failure");
            }

            return fetch(input, init);
          },
        });

        const ctrl = new ManualController(plan.host, plan.storage, api);
        await ctrl.init();

        return ctrl;
      };

      const ctrl = await makeController();

      // 1. Send page 0; server commits submit, but response is dropped.
      plan.draw(0, 200);
      let dropOnce = true;

      plan.server.reviewSubmitFault = () => {
        if (dropOnce) {
          dropOnce = false;

          return "drop_after_commit";
        }

        return null;
      };

      const first = await ctrl.sendReview();
      assert.equal(first.outcome, "queued_offline");
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(ctrl.getSnapshot().reviewOutbox.length, 1);

      // 2. Prevent status reconciliation, add ink on page 1, and send.
      blockStatusReads = true;
      plan.draw(1, 320);

      const second = await ctrl.sendReview();
      assert.equal(second.outcome, "sent");
      assert.deepEqual(second.pages, [1]);
      // Old submit-attempted review stays queued while status is unknown.
      assert.equal(ctrl.getSnapshot().reviewOutbox.length, 1);
      assert.deepEqual(submittedPageSets(plan), [[0], [1]]);

      // 3. Re-enable status reads and flush: old review reconciles as submitted, no duplicate [0].
      blockStatusReads = false;
      await ctrl.flushOutbox(true);

      assert.equal(ctrl.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[0], [1]]);
      assert.equal((await ctrl.sendReview()).outcome, "already_sent");
    });
  });

  it("R2-01: reconciles a submit-attempted review before deciding what is new when status read succeeds", async () => {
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
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // Add ink on page 1 and send while server is reachable: old [0] reconciles, only [1] is captured.
      plan.draw(1, 320);
      const second = await plan.controller.sendReview();
      assert.equal(second.outcome, "sent");
      assert.deepEqual(second.pages, [1]);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[0], [1]]);
    });
  });

  it("R2-01 neighbour: persists submitAttempted before submit leaves and survives kill before reply", async () => {
    await withPlan(async (plan) => {
      let persistedFlagBeforeSubmit = false;
      let abortBeforeSubmit = true;

      const api = new ManualApiClient({
        allowLoopbackHttp: true,
        buildMultipartFile: makeNodeMultipartBuilder(),
        fetchImpl: async (input, init) => {
          const url = new URL(input);

          if (abortBeforeSubmit && init?.method === "POST" && url.pathname.endsWith("/submit")) {
            const diskItem = readState(plan).reviewOutbox?.[0];
            persistedFlagBeforeSubmit = diskItem?.submitAttempted === true;
            abortBeforeSubmit = false;
            throw new Error("simulated process kill before submit reply");
          }

          return fetch(input, init);
        },
      });

      const ctrl = new ManualController(plan.host, plan.storage, api);
      await ctrl.init();

      plan.draw(0, 200);
      assert.equal((await ctrl.sendReview()).outcome, "queued_offline");
      assert.equal(persistedFlagBeforeSubmit, true);

      // Restart with status reads blocked, add ink on page 1, and send: [0] is preserved, [1] sent separately.
      const restartedApi = new ManualApiClient({
        allowLoopbackHttp: true,
        buildMultipartFile: makeNodeMultipartBuilder(),
        fetchImpl: async (input, init) => {
          const url = new URL(input);

          if (
            (init?.method ?? "GET") === "GET" &&
            /^\/v1\/device\/reviews\/[^/]+$/u.test(url.pathname)
          ) {
            throw new Error("status read unavailable");
          }

          return fetch(input, init);
        },
      });

      const restarted = new ManualController(plan.host, plan.storage, restartedApi);
      await restarted.init();

      plan.draw(1, 300);
      const next = await restarted.sendReview();
      assert.equal(next.outcome, "sent");
      assert.deepEqual(next.pages, [1]);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 1);
      assert.deepEqual(
        restarted.getSnapshot().reviewOutbox[0]?.pages.map((p) => p.page),
        [0],
      );
    });
  });

  it("R2-02: never replaces or drops queued pages from another copy of the identical PDF", async () => {
    await withPlan(async (plan) => {
      // Queue page 0 offline on copy A.
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      // Open another copy B of the identical PDF with independent ink on page 1.
      const copyBPath = join(plan.storage.externalStorageDir, "Document", "Copy B.pdf");
      writeFileSync(copyBPath, plan.pdf);
      plan.host.currentFilePath = copyBPath;
      plan.clearPage(0);
      plan.draw(1, 340);

      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 2);

      // Reconnect and flush: BOTH reviews [0] and [1] are delivered.
      plan.server.offline = false;
      await plan.controller.flushOutbox(true);

      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[0], [1]]);
    });
  });

  it("P1 neighbour: waiting unsubmitted review on same path updates changed, keeps unchanged, and drops erased pages", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 200);
      plan.draw(1, 300);
      plan.draw(2, 400);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // Change page 0, keep page 1 unchanged, erase page 2.
      plan.advance(1000);
      plan.draw(0, 500);
      plan.host.docElementsByPage[2] = makeErasedPageElements("erased-p2");

      const updated = await plan.controller.sendReview();
      assert.equal(updated.outcome, "queued_offline");
      assert.deepEqual(updated.pages, [0, 1]);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);
      assert.deepEqual(
        plan.controller.getSnapshot().reviewOutbox[0]?.pages.map((p) => p.page),
        [0, 1],
      );

      // Erase page 1 while leaving page 0 unchanged -> replaces with [0] only.
      plan.advance(1000);
      plan.host.docElementsByPage[1] = makeErasedPageElements("erased-p1");

      const pruned = await plan.controller.sendReview();
      assert.equal(pruned.outcome, "queued_offline");
      assert.deepEqual(pruned.pages, [0]);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      plan.server.offline = false;
      await plan.controller.flushOutbox(true);
      assert.deepEqual(submittedPageSets(plan), [[0]]);
    });
  });

  it("P1 neighbour: treats legacy queued items without sourcePath or with reviewId conservatively", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      // Simulate state saved by an older version without sourcePath.
      const disk = readState(plan);
      delete disk.reviewOutbox?.[0]?.sourcePath;
      delete disk.reviewOutbox?.[0]?.submitAttempted;
      writeFileSync(statePath(plan), JSON.stringify(disk));

      const restarted = await plan.restart();
      plan.draw(1, 300);

      // No stored path: must NOT replace and must NOT carry over page 0.
      const second = await restarted.sendReview();
      assert.equal(second.outcome, "queued_offline");
      assert.deepEqual(second.pages, [1]);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 2);
    });
  });
});

describe("review round 2: P2 several held reviews", () => {
  it("R2-03: preserves an open confirmation across poll/Retry, confirms by clientId, and rotates least-recently-shown across three held reviews", async () => {
    await withPlan(async (plan) => {
      const pdfB = makeFakePdfBytes("Plan B v1");
      const pdfC = makeFakePdfBytes("Plan C v1");

      plan.server.registerRevision({
        documentId: "doc_plan_b",
        sessionId: "ses_b",
        title: "Plan B",
        revision: 1,
        latestRevision: 1,
        pdfBytes: pdfB,
      });
      plan.server.registerRevision({
        documentId: "doc_plan_c",
        sessionId: "ses_c",
        title: "Plan C",
        revision: 1,
        latestRevision: 1,
        pdfBytes: pdfC,
      });

      const openedB = await plan.controller.openPlanForReview({
        documentId: "doc_plan_b",
        revision: 1,
      });

      const openedC = await plan.controller.openPlanForReview({
        documentId: "doc_plan_c",
        revision: 1,
      });

      // Queue A, B, C offline.
      plan.server.offline = true;
      plan.host.currentFilePath = plan.path;
      plan.draw(0, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.host.currentFilePath = openedB.path;
      plan.clearPage(0);
      plan.draw(1, 240);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.host.currentFilePath = openedC.path;
      plan.clearPage(1);
      plan.draw(2, 280);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 3);

      // Publish v2 for all three, reconnect, and poll: all three become held; A is shown first.
      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.setLatestRevision("doc_plan_b", 2);
      plan.server.setLatestRevision("doc_plan_c", 2);
      plan.server.offline = false;
      plan.advance(60_000);

      await plan.controller.pollOnce();
      assert.equal(plan.server.submittedReviews.length, 0);
      assert.equal(plan.controller.getSnapshot().reviewPrompt?.title, "Open plan");

      // Cancelling A makes the next Retry now show B (least recently shown).
      plan.controller.cancelReview();
      await plan.controller.flushOutbox(true);
      assert.equal(plan.controller.getSnapshot().reviewPrompt?.title, "Plan B");

      // Cancelling B makes the next Retry now show C.
      plan.controller.cancelReview();
      await plan.controller.flushOutbox(true);
      assert.equal(plan.controller.getSnapshot().reviewPrompt?.title, "Plan C");

      // Cancelling C cycles Retry now back to A.
      plan.controller.cancelReview();
      await plan.controller.flushOutbox(true);
      assert.equal(plan.controller.getSnapshot().reviewPrompt?.title, "Open plan");

      // Explicitly request B via Send review, then run pollOnce AND Retry now: B must stay open.
      plan.controller.cancelReview();
      plan.host.currentFilePath = openedB.path;
      plan.clearPage(2);
      plan.draw(1, 240);

      const reqB = await plan.controller.sendReview();
      assert.equal(reqB.outcome, "needs_confirmation");
      assert.equal(reqB.prompt?.title, "Plan B");

      await plan.controller.pollOnce();
      assert.equal(plan.controller.getSnapshot().reviewPrompt?.title, "Plan B");

      await plan.controller.flushOutbox(true);
      assert.equal(plan.controller.getSnapshot().reviewPrompt?.title, "Plan B");

      // Confirm acts strictly on B (by clientId), leaving A and C held.
      const confirmed = await plan.controller.confirmReview();
      assert.equal(confirmed.outcome, "sent");
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(plan.server.submittedReviews[0]?.documentId, "doc_plan_b");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 2);
    });
  });

  it("Opus R2-1: poll never covers a receipt or live confirmation, and a cancelled held review stays quiet across restart until Retry now", async () => {
    await withPlan(async (plan) => {
      const pdfB = makeFakePdfBytes("Plan B R2-1");

      plan.server.registerRevision({
        documentId: "doc_r2_1_b",
        sessionId: "ses_r2_1_b",
        title: "Plan B",
        revision: 1,
        latestRevision: 1,
        pdfBytes: pdfB,
      });

      const openedB = await plan.controller.openPlanForReview({
        documentId: "doc_r2_1_b",
        revision: 1,
      });

      // 1. Queue Plan A offline, then publish v2 of Plan A and reconnect so Plan A becomes held.
      plan.host.currentFilePath = plan.path;
      plan.host.currentPage = 0;
      plan.draw(0, 200);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;
      plan.advance(60_000);
      await plan.controller.pollOnce();
      assert.equal(plan.controller.getSnapshot().reviewPrompt?.title, "Open plan");

      // 2. Cancel Plan A, restart the plugin, and poll: Plan A must stay quiet across restart!
      await plan.controller.cancelReview();
      assert.equal(plan.controller.getSnapshot().reviewPrompt, null);

      const restarted = await plan.restart();
      plan.advance(60_000);
      await restarted.pollOnce();
      assert.equal(
        restarted.getSnapshot().reviewPrompt,
        null,
        "cancelled held review must stay quiet across restart on poll",
      );

      // 3. Tapping Retry now resurfaces the cancelled held review.
      await restarted.flushOutbox(true);
      assert.equal(restarted.getSnapshot().reviewPrompt?.title, "Open plan");

      // 4. Now leave Plan A uncancelled (dismissed=false), send Plan B so a "Review sent" receipt is on screen,
      // then poll: the poll must NOT overwrite the undismissed "Review sent" receipt!
      plan.host.currentFilePath = openedB.path;
      plan.host.currentPage = 0;
      plan.draw(0, 260);
      const sentB = await restarted.sendReview();
      assert.equal(sentB.outcome, "sent");
      assert.equal(restarted.getSnapshot().reviewNotice?.outcome, "sent");
      assert.equal(restarted.getSnapshot().reviewPrompt, null);

      plan.advance(60_000);
      await restarted.pollOnce();
      assert.equal(
        restarted.getSnapshot().reviewPrompt,
        null,
        "poll must not replace an undismissed Review sent receipt",
      );
      assert.equal(restarted.getSnapshot().reviewNotice?.outcome, "sent");

      // 5. While a live confirmation for Plan B (v2 published) is open, poll must not replace it.
      plan.server.setLatestRevision("doc_r2_1_b", 2);
      plan.draw(1, 320);
      const livePromptB = await restarted.sendReview();
      assert.equal(livePromptB.outcome, "needs_confirmation");
      assert.equal(restarted.getSnapshot().reviewPrompt?.title, "Plan B");

      plan.advance(60_000);
      await restarted.pollOnce();
      assert.equal(restarted.getSnapshot().reviewPrompt?.title, "Plan B");
    });
  });
});

describe("review round 2: P3 replaced-file safety across re-pairing", () => {
  it("R2-04: refuses replaced plan A after unpair and re-pair using an account-free bounded path record", async () => {
    await withPlan(async (plan) => {
      const pdfB = makeFakePdfBytes("Plan B v1");

      plan.server.registerRevision({
        documentId: "doc_b",
        sessionId: "ses_b",
        title: "Plan B",
        revision: 1,
        latestRevision: 1,
        pdfBytes: pdfB,
      });

      await plan.controller.openPlanForReview({ documentId: "doc_b", revision: 1 });

      // Replace plan A with plan B while keeping A's ink sidecar.
      writeFileSync(`${plan.path}.mark`, "plan A ink");
      writeFileSync(plan.path, pdfB);

      // Unpair and pair again to the same server.
      await plan.controller.unpairDevice();
      plan.server.pairCode("REPAIR-P3");
      await plan.controller.pairDevice(plan.server.origin, "REPAIR-P3");

      plan.host.currentFilePath = plan.path;
      plan.host.currentPage = 0;
      plan.draw(0, 220);

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "file_changed");
      assert.deepEqual(plan.server.submittedReviews, []);

      // Record holds no account data and is bounded in size.
      const disk = readState(plan);
      const record = disk.localWrittenPdfs?.[plan.path];
      assert.ok(record);
      assert.deepEqual(Object.keys(record).sort(), ["sha256", "updatedAt"]);

      for (let i = 0; i < 230; i++) {
        disk.localWrittenPdfs = {
          ...disk.localWrittenPdfs,
          [`/Document/Manual/old-${i}.pdf`]: {
            sha256: i.toString(16).padStart(64, "0"),
            updatedAt: `2020-01-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
          },
        };
      }

      writeFileSync(statePath(plan), JSON.stringify(disk));
      const restarted = await plan.restart();
      await restarted.refreshActivePage();
      const afterPrune = readState(plan);
      assert.ok(Object.keys(afterPrune.localWrittenPdfs ?? {}).length <= 200);
      assert.ok(afterPrune.localWrittenPdfs?.[plan.path]);
    });
  });
});

describe("review round 2: P4 strict submitted response verification", () => {
  it("R2-05: rejects non-submitted submit response, mismatched status read, and mismatched begin replay as outcome unknown", async () => {
    await withPlan(async (plan) => {
      let mode: "submit_uploading" | "status_mismatch" | "begin_mismatch" | "normal" =
        "submit_uploading";

      const api = new ManualApiClient({
        allowLoopbackHttp: true,
        buildMultipartFile: makeNodeMultipartBuilder(),
        fetchImpl: async (input, init) => {
          const url = new URL(input);
          const method = init?.method ?? "GET";

          if (
            mode === "submit_uploading" &&
            method === "POST" &&
            /^\/v1\/device\/reviews\/([^/]+)\/submit$/u.test(url.pathname)
          ) {
            // Substitute the GET status response (state: "uploading") without submitting.
            const getUrl = input.replace(/\/submit$/u, "");

            return fetch(getUrl, { method: "GET", headers: init?.headers });
          }

          const res = await fetch(input, init);

          if (
            mode === "status_mismatch" &&
            method === "GET" &&
            /^\/v1\/device\/reviews\/[^/]+$/u.test(url.pathname)
          ) {
            // SAFETY: test inspects fake server Review JSON.
            const body = (await res.json()) as { review?: Review };

            if (body.review) {
              body.review.state = "submitted";
              body.review.clientId = "wrong-client-id";
            }

            return new Response(JSON.stringify(body), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }

          if (
            mode === "begin_mismatch" &&
            method === "POST" &&
            url.pathname === "/v1/device/reviews"
          ) {
            // SAFETY: test inspects fake server Review JSON.
            const body = (await res.json()) as { review?: Review };

            if (body.review) {
              body.review.state = "submitted";
              body.review.expected = [99];
              body.review.received = [99];
              body.review.missing = [];
            }

            return new Response(JSON.stringify(body), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }

          return res;
        },
      });

      const ctrl = new ManualController(plan.host, plan.storage, api);
      await ctrl.init();

      // Case 1: POST /submit returns a 200 with state: "uploading" -> outcome unknown, keep queued.
      plan.draw(0, 200);
      const first = await ctrl.sendReview();
      assert.equal(first.outcome, "queued_offline");
      assert.equal(plan.server.submittedReviews.length, 0);
      assert.equal(ctrl.getSnapshot().reviewOutbox.length, 1);

      // Outbox page files must still exist on disk.
      const queuedAfterSubmit = readState(plan).reviewOutbox?.[0];
      assert.ok(queuedAfterSubmit);
      assert.equal(queuedAfterSubmit.pages.length, 1);
      assert.ok(
        existsSync(queuedAfterSubmit.pages[0]?.imageAbsPath ?? ""),
        "queued image file must be kept on outcome unknown",
      );

      // Case 2: GET /reviews/:id returns state: "submitted" with wrong clientId -> keep queued.
      mode = "status_mismatch";
      await ctrl.flushOutbox(true);
      assert.equal(plan.server.submittedReviews.length, 0);
      assert.equal(ctrl.getSnapshot().reviewOutbox.length, 1);

      // Also verify reconcileSubmitAttempted on a new sendReview tap ignores mismatched status read.
      const onTap = await ctrl.sendReview();
      assert.equal(onTap.outcome, "already_queued");
      assert.equal(ctrl.getSnapshot().reviewOutbox.length, 1);

      // Now let the genuine submit finish on Retry now.
      mode = "normal";
      await ctrl.flushOutbox(true);
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(ctrl.getSnapshot().reviewOutbox.length, 0);

      // Case 3: POST /reviews begin replay returns state: "submitted" with wrong expected pages -> keep queued.
      plan.draw(1, 300);
      mode = "begin_mismatch";
      const second = await ctrl.sendReview();
      assert.equal(second.outcome, "queued_offline");
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(ctrl.getSnapshot().reviewOutbox.length, 1);

      mode = "normal";
      await ctrl.flushOutbox(true);
      assert.equal(plan.server.submittedReviews.length, 2);
      assert.equal(ctrl.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(submittedPageSets(plan), [[0], [1]]);
    });
  });
});

describe("review round 2: P6 check latest revision directly before submit", () => {
  it("R2-09: holds live and queued sends when v2 is published during page upload before submit", async () => {
    await withPlan(async (plan) => {
      // Case 1: Live send — v2 appears during page 0 upload.
      let publishOnUpload = true;

      plan.server.reviewUploadFault = () => {
        if (publishOnUpload) {
          publishOnUpload = false;
          plan.server.setLatestRevision(PLAN_ID, 2);
        }

        return null;
      };

      plan.draw(0, 200);
      const live = await plan.controller.sendReview();
      assert.equal(live.outcome, "needs_confirmation");
      assert.equal(plan.server.submittedReviews.length, 0);
      assert.equal(plan.controller.getSnapshot().reviewPrompt?.revision, 1);
      assert.equal(plan.controller.getSnapshot().reviewPrompt?.latestRevision, 2);
      assert.equal(readState(plan).reviewOutbox?.[0]?.submitAttempted, false);

      // Confirming submits the already-uploaded review of v1 once.
      const confirmedLive = await plan.controller.confirmReview();
      assert.equal(confirmedLive.outcome, "sent");
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);

      // Case 2: Queued send — confirm v1 against known v2 while offline so it queues,
      // then v3 appears during page 1 upload on reconnect Retry now.
      plan.server.offline = true;
      plan.draw(1, 300);
      const stalePrompt = await plan.controller.sendReview();
      assert.equal(stalePrompt.outcome, "needs_confirmation");
      const queued = await plan.controller.confirmReview();
      assert.equal(queued.outcome, "queued_offline");

      plan.server.offline = false;
      let publishV3OnUpload = true;

      plan.server.reviewUploadFault = () => {
        if (publishV3OnUpload) {
          publishV3OnUpload = false;
          plan.server.setLatestRevision(PLAN_ID, 3);
        }

        return null;
      };

      await plan.controller.flushOutbox(true);
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(plan.controller.getSnapshot().reviewPrompt?.latestRevision, 3);
      assert.equal(readState(plan).reviewOutbox?.[0]?.submitAttempted, false);

      const confirmedV3 = await plan.controller.confirmReview();
      assert.equal(confirmedV3.outcome, "sent");
      assert.equal(plan.server.submittedReviews.length, 2);
      assert.deepEqual(submittedPageSets(plan), [[0], [1]]);
    });
  });
});

describe("review round 2: P7 keep sent-page fingerprints when evicting remembered PDFs", () => {
  it("R2-10: remembers already-sent pages when a PDF returns after eviction from reviewFiles", async () => {
    await withPlan(async (plan) => {
      // 1. Send page 0 of the original plan.
      plan.draw(0, 200);
      const first = await plan.controller.sendReview();
      assert.equal(first.outcome, "sent");
      assert.equal(plan.server.submittedReviews.length, 1);

      const originalSha = Object.keys(readState(plan).reviewFiles ?? {})[0];
      assert.ok(originalSha);

      // 2. Open another plan so the original plan is no longer open, then add >60 newer entries
      // to state.reviewFiles and trigger persistence/pruning so the original binding is evicted.
      plan.server.registerRevision({
        documentId: "doc_other_p7",
        sessionId: "ses_other_p7",
        title: "Other Plan",
        revision: 1,
        latestRevision: 1,
        pdfBytes: makeFakePdfBytes("Other Plan P7"),
      });

      const other = await plan.controller.openPlanForReview({
        documentId: "doc_other_p7",
        revision: 1,
      });

      const disk = readState(plan);
      const template = disk.reviewFiles?.[other.sha256];
      assert.ok(template);

      for (let i = 0; i < 65; i++) {
        const fakeSha = (i + 1).toString(16).padStart(64, "a");
        disk.reviewFiles = {
          ...disk.reviewFiles,
          [fakeSha]: {
            ...template,
            sha256: fakeSha,
            documentId: `doc_filler_${i}`,
            localPath: `/Document/Manual/filler-${i}.pdf`,
            metaRelPath: `reviews/meta/filler-${i}.json`,
            fingerprintsRelPath: `reviews/fingerprints/filler-${i}.json`,
            updatedAt: `2026-12-16T12:00:${String(i % 60).padStart(2, "0")}Z`,
          },
        };
      }

      if (disk.reviewFiles?.[originalSha]) {
        disk.reviewFiles[originalSha] = {
          ...disk.reviewFiles[originalSha],
          updatedAt: "2020-01-01T00:00:00Z",
        };
      }

      writeFileSync(statePath(plan), JSON.stringify(disk));
      const restarted = await plan.restart();
      await restarted.refreshActivePage();

      // Confirm the original PDF binding was indeed evicted from state.reviewFiles.
      assert.equal(readState(plan).reviewFiles?.[originalSha], undefined);

      // 3. Reopen the original PDF with unchanged ink and tap Send review:
      // it must rediscover its sent-pages record and return already_sent without duplicating.
      plan.host.currentFilePath = plan.path;
      plan.host.currentPage = 0;

      const second = await restarted.sendReview();
      assert.equal(second.outcome, "already_sent");
      assert.equal(plan.server.submittedReviews.length, 1);
    });
  });
});

describe("review round 2: P8 review notices carry title, revision, all refused, and all held", () => {
  it("R2-11 & Opus R2-3: reports a refused queued review alongside a successful send and names the sent plan on poll", async () => {
    await withPlan(async (plan) => {
      const pdfB = makeFakePdfBytes("Plan B P8");

      plan.server.registerRevision({
        documentId: "doc_p8_b",
        sessionId: "ses_p8_b",
        title: "Plan B",
        revision: 1,
        latestRevision: 1,
        pdfBytes: pdfB,
      });

      const openedB = await plan.controller.openPlanForReview({
        documentId: "doc_p8_b",
        revision: 1,
      });

      // 1. Queue Plan A offline, switch to Plan B, reject Plan A on begin while Plan B succeeds on sendReview().
      plan.host.currentFilePath = plan.path;
      plan.host.currentPage = 0;
      plan.draw(0, 200);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.host.currentFilePath = openedB.path;
      plan.host.currentPage = 0;
      plan.draw(0, 260);
      plan.server.offline = false;
      plan.advance(60_000);

      let rejectFirstBegin = true;

      plan.server.reviewBeginFault = () => {
        if (rejectFirstBegin) {
          rejectFirstBegin = false;

          return {
            status: 409,
            code: "review_file_unknown",
            message: "Unknown review PDF hash for document/revision",
          };
        }

        return null;
      };

      const sentB = await plan.controller.sendReview();
      assert.equal(sentB.outcome, "sent");

      const snapAfterSend = plan.controller.getSnapshot();
      assert.equal(snapAfterSend.reviewNotice?.outcome, "sent");
      assert.equal(snapAfterSend.reviewNotice?.title, "Plan B");
      assert.equal(snapAfterSend.reviewNotice?.revision, 1);
      assert.equal(snapAfterSend.reviewNotice?.refused?.length, 1);
      assert.equal(snapAfterSend.reviewNotice?.refused?.[0]?.title, "Open plan");
      assert.equal(snapAfterSend.reviewNotice?.refused?.[0]?.revision, 1);
      assert.deepEqual(snapAfterSend.reviewNotice?.refused?.[0]?.pages, [0]);
      assert.equal(
        snapAfterSend.reviewNotice?.refused?.[0]?.message,
        "Not sent: Unknown review PDF hash for document/revision",
      );
      assert.equal(snapAfterSend.reviewRefusals.length, 1);

      plan.controller.clearReviewRefusals();
      plan.controller.clearReviewNotice();

      // 2. Opus R2-3: poll delivers queued Plan A while Plan B is open -> receipt names Plan A, never Plan B.
      plan.host.currentFilePath = plan.path;
      plan.host.currentPage = 1;
      plan.draw(1, 300);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.host.currentFilePath = openedB.path;
      plan.host.currentPage = 0;
      await plan.controller.refreshActivePage();
      plan.controller.clearReviewNotice();
      plan.server.offline = false;
      plan.advance(60_000);
      await plan.controller.pollOnce();

      const pollSnap = plan.controller.getSnapshot();
      assert.equal(pollSnap.reviewNotice?.outcome, "sent");
      assert.equal(pollSnap.reviewNotice?.title, "Open plan");
      assert.equal(pollSnap.reviewNotice?.revision, 1);
    });
  });

  it("Opus R2-2 & N3: keeps every refusal apart from confirmation and receipt, and reports every held review in a flush", async () => {
    await withPlan(async (plan) => {
      const registerAndOpen = async (id: string, title: string) => {
        plan.server.registerRevision({
          documentId: id,
          sessionId: `ses_${id}`,
          title,
          revision: 1,
          latestRevision: 1,
          pdfBytes: makeFakePdfBytes(`PDF ${title}`),
        });

        return plan.controller.openPlanForReview({ documentId: id, revision: 1 });
      };

      const openedB = await registerAndOpen("doc_p8_held_b", "Plan B");
      const openedC = await registerAndOpen("doc_p8_held_c", "Plan C");
      const openedD = await registerAndOpen("doc_p8_ref_d", "Plan D");

      // Queue A (will be refused), B (will be held), C (will be held), D (will be refused) offline.
      plan.server.offline = true;

      plan.host.currentFilePath = plan.path;
      plan.host.currentPage = 0;
      plan.draw(0, 180);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.host.currentFilePath = openedB.path;
      plan.host.currentPage = 0;
      plan.draw(0, 220);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.host.currentFilePath = openedC.path;
      plan.host.currentPage = 0;
      plan.draw(0, 260);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.host.currentFilePath = openedD.path;
      plan.host.currentPage = 0;
      plan.draw(0, 300);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.setLatestRevision("doc_p8_held_b", 2);
      plan.server.setLatestRevision("doc_p8_held_c", 2);
      plan.server.offline = false;

      let rejectCount = 0;

      plan.server.reviewBeginFault = () => {
        if (rejectCount < 2) {
          rejectCount += 1;

          return {
            status: 422,
            code: "invalid_review",
            message: `Rejected review #${rejectCount}`,
          };
        }

        return null;
      };

      // Retry now: A and D are refused; B and C are held.
      await plan.controller.flushOutbox(true);
      const retrySnap = plan.controller.getSnapshot();

      // Confirmation opens for B without being wiped by the refusals.
      assert.equal(retrySnap.reviewPrompt?.title, "Plan B");
      // Other held reviews (excluding Plan B, whose confirmation is currently open) are reported.
      assert.deepEqual(
        retrySnap.reviewNotice?.held?.map((h) => h.title),
        ["Plan C"],
      );
      // Every refused review (both A and D) is reported in both reviewNotice.refused and reviewRefusals.
      assert.deepEqual(
        retrySnap.reviewNotice?.refused?.map((r) => r.title),
        ["Open plan", "Plan D"],
      );
      assert.deepEqual(
        retrySnap.reviewRefusals.map((r) => r.title),
        ["Open plan", "Plan D"],
      );
      // Banner shows refusal text (different from confirmation message so Sheet tab won't auto-clear it).
      assert.equal(retrySnap.banner?.kind, "error");
      assert.notEqual(retrySnap.banner?.text, retrySnap.reviewNotice?.message);

      // Confirming B delivers B and MUST NOT wipe the undismissed refusals of A and D!
      const confirmedB = await plan.controller.confirmReview();
      assert.equal(confirmedB.outcome, "sent");
      const afterConfirm = plan.controller.getSnapshot();
      assert.equal(afterConfirm.reviewNotice?.outcome, "sent");
      assert.equal(afterConfirm.reviewNotice?.title, "Plan B");
      assert.deepEqual(
        afterConfirm.reviewRefusals.map((r) => r.title),
        ["Open plan", "Plan D"],
      );
      assert.deepEqual(
        afterConfirm.reviewNotice?.refused?.map((r) => r.title),
        ["Open plan", "Plan D"],
      );

      plan.controller.clearReviewRefusals();
      assert.deepEqual(plan.controller.getSnapshot().reviewRefusals, []);
    });
  });
});

describe("review round 2: P9 ambiguous eraser trail references fail closed", () => {
  it("R2-13: marks a page unreadable when an eraser trail number matches more than one stroke (Send review and Send page)", async () => {
    await withPlan(async (plan) => {
      plan.draw(0, 200);

      // Page 1 has two non-eraser strokes sharing numInPage: 1 plus an eraser referencing [1].
      plan.host.docElementsByPage[1] = [
        {
          uuid: "stroke-dup-1a",
          type: 0,
          numInPage: 1,
          thickness: 5,
          stroke: {
            penColor: 0x00,
            penType: 10,
            points: makeSdkAccessor([
              { x: 100, y: 100 },
              { x: 200, y: 200 },
            ]),
            flagDraw: makeSdkAccessor([true, true]),
            eraseLineTrailNums: makeSdkAccessor([]),
          },
        },
        {
          uuid: "stroke-dup-1b",
          type: 0,
          numInPage: 1,
          thickness: 5,
          stroke: {
            penColor: 0x00,
            penType: 10,
            points: makeSdkAccessor([
              { x: 300, y: 300 },
              { x: 400, y: 400 },
            ]),
            flagDraw: makeSdkAccessor([true, true]),
            eraseLineTrailNums: makeSdkAccessor([]),
          },
        },
        {
          uuid: "eraser-dup-1",
          type: 0,
          numInPage: 2,
          thickness: 10,
          stroke: {
            penColor: 0x00,
            penType: 10,
            points: makeSdkAccessor([]),
            flagDraw: makeSdkAccessor([]),
            eraseLineTrailNums: makeSdkAccessor([1]),
          },
        },
      ];

      // Send review must mark page 1 unreadable and ask the user (nothing sent automatically).
      const reviewRes = await plan.controller.sendReview();
      assert.equal(reviewRes.outcome, "needs_confirmation");
      assert.deepEqual(reviewRes.prompt?.readyPages, [0]);
      assert.deepEqual(
        reviewRes.prompt?.unreadablePages.map((u) => u.page),
        [1],
      );
      assert.equal(plan.server.submittedReviews.length, 0);

      await plan.controller.cancelReview();

      // Send page on page 1 must also block instead of silently erasing both strokes.
      plan.host.currentPage = 1;
      const pageRes = await plan.controller.sendGesture("page");
      assert.equal(pageRes.outcome, "blocked_doc_ink");
      assert.equal(pageRes.blockedDoc?.reason, "incomplete_erase_trails");
      assert.equal(plan.server.recordedPrompts.length, 0);
    });
  });
});

describe("review round 2: P10 recent sends group reviews across all plans", () => {
  it("Opus N1: keeps Plan A's multi-page review grouped in recentSends after opening Plan B and after restart", async () => {
    await withPlan(async (plan) => {
      const pdfB = makeFakePdfBytes("Plan B N1");

      plan.server.registerRevision({
        documentId: "doc_n1_b",
        sessionId: "ses_n1_b",
        title: "Plan B",
        revision: 1,
        latestRevision: 1,
        pdfBytes: pdfB,
      });

      // 1. Send a 3-page review on Plan A.
      plan.draw(0, 180);
      plan.draw(1, 240);
      plan.draw(2, 300);
      const sentA = await plan.controller.sendReview();
      assert.equal(sentA.outcome, "sent");
      assert.ok(sentA.review);

      // 2. Open Plan B (so Plan A is no longer the open document).
      const openedB = await plan.controller.openPlanForReview({
        documentId: "doc_n1_b",
        revision: 1,
      });

      plan.host.currentFilePath = openedB.path;
      plan.host.currentPage = 0;
      await plan.controller.refreshActivePage();

      const snapOnB = plan.controller.getSnapshot();
      const rowsOnB = recentSends(snapOnB);
      assert.equal(rowsOnB.length, 1);
      assert.equal(rowsOnB[0]?.id, sentA.review.id);
      assert.equal(rowsOnB[0]?.title, "Review · Open plan v1 · 3 pages");

      // 3. Restart offline while Plan B is open: Plan A's review must STILL stay grouped with title & revision!
      plan.server.offline = true;
      const restarted = await plan.restart();
      await restarted.refreshActivePage();

      const snapAfterRestart = restarted.getSnapshot();
      const rowsAfterRestart = recentSends(snapAfterRestart);
      assert.equal(rowsAfterRestart.length, 1);
      assert.equal(rowsAfterRestart[0]?.id, sentA.review.id);
      assert.equal(rowsAfterRestart[0]?.title, "Review · Open plan v1 · 3 pages");
    });
  });
});

describe("review round 2: P11 cap review at server limit of 200 pages", () => {
  it("Opus N2: refuses a review with more than 200 inked pages without saving or sending anything", async () => {
    await withPlan(async (plan) => {
      const pageCount = 205;

      const pages = Array.from({ length: pageCount }, (_, i) => ({
        page: i,
        sectionId: `sec_${i}`,
        sectionTitle: `Section ${i}`,
      }));

      plan.server.registerRevision({
        documentId: "doc_huge_n2",
        sessionId: "ses_huge_n2",
        title: "Huge Plan",
        revision: 1,
        latestRevision: 1,
        pdfBytes: makeFakePdfBytes("Huge Plan 205 pages"),
        pages,
      });

      const opened = await plan.controller.openPlanForReview({
        documentId: "doc_huge_n2",
        revision: 1,
      });

      plan.host.currentFilePath = opened.path;
      plan.host.currentPage = 0;
      plan.host.docTotalPages = pageCount;

      for (let i = 0; i < 201; i++) {
        plan.draw(i, 120 + (i % 50));
      }

      const requestsBefore = plan.server.requests.length;
      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "error");
      assert.match(res.message, /200/);
      assert.match(res.message, /Send page for some pages/i);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);
      assert.equal(plan.outboxFiles().length, 0);
      assert.equal(plan.server.submittedReviews.length, 0);
      assert.equal(
        plan.server.requests
          .slice(requestsBefore)
          .filter((r) => r.method === "POST" && r.path === "/v1/device/reviews").length,
        0,
      );
    });
  });
});

describe("review round 2: P12 mutant-killing guards (A2b, A6c)", () => {
  it("Opus N5 (A2b): cancels Send page when DOC PDF bytes change mid-capture while path and page stay the same", async () => {
    await withPlan(async (plan) => {
      plan.draw(0, 220);

      // Overwrite plan.path bytes during capture while keeping currentFilePath and currentPage identical.
      let mutatedDuringCapture = false;

      plan.host.onGenerateDocImage = () => {
        if (!mutatedDuringCapture) {
          mutatedDuringCapture = true;
          writeFileSync(plan.path, makeFakePdfBytes("Replaced mid-capture PDF"));
        }
      };

      const res = await plan.controller.sendGesture("page");
      assert.equal(mutatedDuringCapture, true);
      assert.equal(res.outcome, "error");
      assert.match(res.message, /changed during capture/i);
      assert.equal(plan.server.recordedPrompts.length, 0);
      assert.equal(plan.controller.getSnapshot().outbox.length, 0);
    });
  });

  it("Opus N5 (A6c): blocks Send page in extractDocPageInk on missing eraser trail target or invalid stroke numInPage", async () => {
    await withPlan(async (plan) => {
      plan.host.currentPage = 1;

      // Case 1: eraser references trail 99, which does not match any non-eraser stroke.
      plan.host.docElementsByPage[1] = [
        {
          uuid: "stroke-valid-1",
          type: 0,
          numInPage: 1,
          thickness: 5,
          stroke: {
            penColor: 0x00,
            penType: 10,
            points: makeSdkAccessor([
              { x: 100, y: 120 },
              { x: 300, y: 120 },
            ]),
            flagDraw: makeSdkAccessor([true, true]),
            eraseLineTrailNums: makeSdkAccessor([]),
          },
        },
        {
          uuid: "eraser-missing-target",
          type: 0,
          numInPage: 2,
          thickness: 10,
          stroke: {
            penColor: 0x00,
            penType: 10,
            points: makeSdkAccessor([]),
            flagDraw: makeSdkAccessor([]),
            eraseLineTrailNums: makeSdkAccessor([99]),
          },
        },
      ];

      const missingTarget = await plan.controller.sendGesture("page");
      assert.equal(missingTarget.outcome, "blocked_doc_ink");
      assert.equal(missingTarget.blockedDoc?.reason, "incomplete_erase_trails");
      assert.equal(plan.server.recordedPrompts.length, 0);

      // Case 2: non-eraser stroke with invalid numInPage (NaN) alongside an eraser referencing [1].
      plan.host.docElementsByPage[1] = [
        {
          uuid: "stroke-valid-target",
          type: 0,
          numInPage: 1,
          thickness: 5,
          stroke: {
            penColor: 0x00,
            penType: 10,
            points: makeSdkAccessor([
              { x: 100, y: 120 },
              { x: 300, y: 120 },
            ]),
            flagDraw: makeSdkAccessor([true, true]),
            eraseLineTrailNums: makeSdkAccessor([]),
          },
        },
        {
          uuid: "stroke-invalid-num",
          type: 0,
          numInPage: Number.NaN,
          thickness: 5,
          stroke: {
            penColor: 0x00,
            penType: 10,
            points: makeSdkAccessor([
              { x: 120, y: 200 },
              { x: 320, y: 200 },
            ]),
            flagDraw: makeSdkAccessor([true, true]),
            eraseLineTrailNums: makeSdkAccessor([]),
          },
        },
        {
          uuid: "eraser-ref-1",
          type: 0,
          numInPage: 3,
          thickness: 10,
          stroke: {
            penColor: 0x00,
            penType: 10,
            points: makeSdkAccessor([]),
            flagDraw: makeSdkAccessor([]),
            eraseLineTrailNums: makeSdkAccessor([1]),
          },
        },
      ];

      const invalidNum = await plan.controller.sendGesture("page");
      assert.equal(invalidNum.outcome, "blocked_doc_ink");
      assert.equal(invalidNum.blockedDoc?.reason, "incomplete_erase_trails");
      assert.equal(plan.server.recordedPrompts.length, 0);
    });
  });
});

describe("review round 2: P13 long-plan review metadata timeout and progress text", () => {
  it("Opus R2-5 (plugin): gives getReviewFile a 120s timeout and shows preparing-plan progress while opening", async () => {
    // 1. Native HTTP timeout check: getReviewFile gets 120_000 ms while regular JSON keeps 20_000 ms.
    const seenTimeouts: Array<{ url: string; timeoutMs: number }> = [];

    const stubNativeHttp = {
      async requestJson(
        _method: "GET" | "POST",
        url: string,
        _expectedOrigin: string,
        _bearerToken: string | null,
        _jsonBody: string | null,
        timeoutMs: number,
      ) {
        seenTimeouts.push({ url, timeoutMs });

        if (url.endsWith("/review")) {
          return {
            status: 200,
            body: JSON.stringify({
              reviewFile: {
                documentId: "doc_1",
                sessionId: "ses_1",
                title: "Long Plan",
                revision: 1,
                latestRevision: 1,
                sha256: "a".repeat(64),
                byteLength: 100,
                pageCount: 1,
                pageWidth: 1404,
                pageHeight: 1872,
                pages: [{ page: 0, sectionId: "s0", sectionTitle: "S0" }],
                pdf: "/v1/device/documents/doc_1/revisions/1/review.pdf",
                createdAt: "2026-12-16T10:00:00Z",
              },
            }),
          };
        }

        return { status: 200, body: JSON.stringify({ documents: [] }) };
      },
      async uploadPromptMultipart() {
        return { status: 200, body: "{}" };
      },
    };

    const nativeApi = new ManualApiClient({
      allowLoopbackHttp: false,
      nativeHttp: stubNativeHttp,
    });

    const auth = {
      origin: "https://manual.example.test",
      deviceId: "dev_1",
      token: "tok_1",
      deviceName: "Nomad",
      pairedAt: "2026-12-16T10:00:00Z",
      revoked: false,
    };

    await nativeApi.listDocuments(auth);
    await nativeApi.getReviewFile(auth, "doc_1", 1);

    assert.equal(seenTimeouts[0]?.timeoutMs, 20_000);
    assert.equal(seenTimeouts[1]?.timeoutMs, 120_000);

    // 2. Fetch transport: getReviewFile outlives a short default JSON timeout, and openPlanForReview
    // reports "Preparing plan PDF…" while metadata is being prepared.
    await withPlan(async (plan) => {
      let releaseMeta!: () => void;

      const metaGate = new Promise<void>((resolve) => {
        releaseMeta = resolve;
      });

      let metaStarted!: () => void;

      const metaStartedPromise = new Promise<void>((resolve) => {
        metaStarted = resolve;
      });

      const slowApi = new ManualApiClient({
        allowLoopbackHttp: true,
        timeoutMs: 40,
        buildMultipartFile: makeNodeMultipartBuilder(),
        fetchImpl: async (input, init) => {
          const url = new URL(input);

          if (/\/revisions\/[^/]+\/review$/u.test(url.pathname)) {
            metaStarted();
            await metaGate;
          }

          return fetch(input, init);
        },
      });

      const ctrl = new ManualController(plan.host, plan.storage, slowApi);
      await ctrl.init();

      plan.server.registerRevision({
        documentId: "doc_slow_p13",
        sessionId: "ses_slow_p13",
        title: "Long Plan",
        revision: 1,
        latestRevision: 1,
        pdfBytes: makeFakePdfBytes("Long Plan P13"),
      });

      const openPromise = ctrl.openPlanForReview({ documentId: "doc_slow_p13", revision: 1 });
      await metaStartedPromise;

      const duringOpen = ctrl.getSnapshot();
      assert.equal(duringOpen.busy, true);
      assert.equal(duringOpen.banner?.kind, "info");
      assert.equal(duringOpen.banner?.text, "Preparing plan PDF…");

      // Wait longer than the 40 ms default JSON timeout so getReviewFile proves it uses its own 120s timeout.
      await new Promise((resolve) => setTimeout(resolve, 90));
      releaseMeta();

      const opened = await openPromise;
      assert.equal(opened.documentId, "doc_slow_p13");
    });
  });
});
