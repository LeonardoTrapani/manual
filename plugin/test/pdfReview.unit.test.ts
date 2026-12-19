import assert from "node:assert/strict";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";

import { makeUnmarkedDocPagePng } from "./pngCodec.ts";
import {
  makeErasedPageElements,
  makeFakePdfBytes,
  makeUnsupportedStarElement,
  openTestPlan,
  PLAN_ID,
  sha256Buf,
} from "./reviewFixtures.ts";

it("opens original mixed-size PDFs, reports the device count and keeps identical revisions separate", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { server, controller, host } = plan;
  const pdfBytes = Buffer.concat([Buffer.from("\n"), makeFakePdfBytes("guide")]);
  const documentId = "doc_guide";

  const file = server.registerRevision({
    kind: "pdf",
    documentId,
    sessionId: "ses_guide",
    title: "Field guide",
    revision: 1,
    latestRevision: 1,
    pdfBytes,
  });

  await controller.pairDevice(server.origin, "PAIR-1111");
  assert.ok(server.requests.some(({ path }) => path === "/v1/device/documents?kinds=plan,pdf"));

  const opened = await controller.openPlanForReview({ documentId, revision: 1 });
  assert.deepEqual(readFileSync(opened.path), pdfBytes);
  writeFileSync(opened.path + ".mark", "ink");
  host.currentFilePath = opened.path;
  host.pageSizeByPage[2] = { width: 1404, height: 993 };
  host.docPngFactory = () => makeUnmarkedDocPagePng(702, 497);
  plan.draw(2);
  assert.equal((await controller.sendReview()).outcome, "sent");
  assert.match(server.reviewBodies[0], /"pageCount":12/);
  assert.equal(server.pageUploads[0].height, 497);
  assert.match(server.pageUploads[0].ink, /\[50,100\]/);
  assert.equal((await controller.sendReview()).outcome, "already_sent");
  server.registerRevision({ ...file, revision: 2, latestRevision: 2, pdfBytes, pageCount: 12 });

  const next = await controller.openPlanForReview({ documentId, revision: 2 });
  assert.notEqual(opened.path, next.path);
  assert.deepEqual(readFileSync(opened.path), pdfBytes);
  assert.equal(readFileSync(opened.path + ".mark", "utf8"), "ink");
  host.currentFilePath = next.path;
  host.docTotalPages = 11;
  assert.equal((await controller.sendReview()).outcome, "file_changed");
  host.docTotalPages = 12;
  assert.equal((await controller.sendReview()).outcome, "sent");
  assert.deepEqual(
    server.submittedReviews.map((r) => r.revision),
    [1, 2],
  );
  assert.ok(server.requests.every(({ version }) => version === "0.1.0-alpha.5"));
});

it("queues image-free erasures, retries with the same IDs and recognizes redrawn ink", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { server, controller, host } = plan;
  plan.draw(2);
  plan.draw(7);
  assert.equal((await controller.sendReview()).outcome, "sent");
  plan.advance(1000);
  plan.clearPage(2);
  host.docElementsByPage[7] = makeErasedPageElements("erase");
  server.reviewBeginFault = () => "drop_after_commit";
  assert.equal((await controller.sendReview()).outcome, "queued_offline");
  server.reviewBeginFault = null;
  const restarted = await plan.restart();
  await restarted.flushOutbox(true);
  assert.equal(server.reviewBodies[1], server.reviewBodies[2]);
  assert.deepEqual(server.submittedReviews[1]?.cleared, [{ page: 2 }, { page: 7 }]);
  assert.deepEqual(server.submittedReviews[1]?.expected, []);
  assert.equal(server.pageUploads.length, 2);
  assert.equal((await restarted.sendReview()).outcome, "nothing_to_send");
  plan.draw(2);
  assert.equal((await restarted.sendReview()).outcome, "sent");
  assert.equal(server.pageUploads.length, 3);
});

it("keeps local files private until confirmation and uploads just the listed pages", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { host, server, storage, controller } = plan;
  const bytes = makeFakePdfBytes("local private original");
  const path = join(storage.externalStorageDir, "Document", "My file.pdf");
  writeFileSync(path, bytes);
  host.currentFilePath = path;
  host.pageSize = { width: 1000, height: 600 };
  host.docPngFactory = () => makeUnmarkedDocPagePng(1000, 600);
  host.docElementsByPage[5] = [makeUnsupportedStarElement("omitted")];
  plan.draw(2);
  const before = server.requests.length;
  const first = await controller.sendReview();
  assert.equal(first.outcome, "needs_confirmation");
  assert.deepEqual(first.prompt?.readyPages, [2]);
  assert.ok(first.prompt?.reason.includes("local"));
  controller.cancelReview();
  await controller.sendReview();
  plan.draw(7);
  assert.equal((await controller.confirmReview()).outcome, "file_changed");

  const second = await controller.sendReview();
  assert.deepEqual(second.prompt?.readyPages, [2, 7]);
  assert.equal(server.requests.length, before);
  assert.deepEqual(plan.outboxFiles(), []);
  server.offline = true;
  assert.equal((await controller.confirmReview()).outcome, "queued_offline");
  server.offline = false;
  const restarted = await plan.restart();
  await restarted.flushOutbox(true);
  const body = server.reviewBodies[0];
  assert.match(body, /"source":"local"/);
  assert.match(body, /"title":"My file.pdf"/);
  assert.ok(body.includes(sha256Buf(bytes)));
  assert.doesNotMatch(body, /documentId|revision|Document\/|unreadable|private original/);
  assert.deepEqual(
    server.pageUploads.map((p) => p.page),
    [2, 7],
  );
  assert.ok(server.pageUploads.every((p) => p.image.subarray(1, 4).toString() === "PNG"));
  assert.ok(
    server.requests.slice(before).every(({ path }) => path.startsWith("/v1/device/reviews")),
  );
  assert.deepEqual(readFileSync(path), bytes);
});

it("keeps a private copy separate from the registered plan even with an identical digest", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { host, server, controller, storage } = plan;
  const copy = join(storage.externalStorageDir, "Document", "Private copy.pdf");
  writeFileSync(copy, plan.pdf);
  host.currentFilePath = copy;
  plan.draw(2);
  const before = server.requests.length;
  await controller.refreshActivePage();
  const result = await controller.sendReview();
  assert.equal(result.outcome, "needs_confirmation");
  assert.deepEqual(result.prompt?.reason, ["local"]);
  assert.deepEqual(result.prompt?.readyPages, [2]);
  assert.equal(server.requests.length, before);
  controller.cancelReview();
  host.currentFilePath = plan.path;
  assert.equal((await controller.sendReview()).outcome, "sent");
  const renamed = join(storage.externalStorageDir, "Document", "Renamed.pdf");
  renameSync(plan.path, renamed);
  host.currentFilePath = renamed;
  plan.draw(3);
  assert.equal((await controller.sendReview()).outcome, "sent");
  host.currentFilePath = copy;
  assert.equal((await controller.sendReview()).outcome, "needs_confirmation");
  assert.equal((await controller.confirmReview()).outcome, "sent");
  const count = server.requests.length;
  plan.clearPage(2);
  plan.clearPage(3);
  const empty = await controller.sendReview();
  assert.equal(empty.outcome, "nothing_to_send");
  assert.match(empty.message, /Erasing local ink does not update earlier reviews/);
  assert.equal(server.requests.length, count);
});

it("sends only new image pages on legacy servers and never offers an erasure-only review", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { server, controller } = plan;
  plan.draw(2);
  assert.equal((await controller.sendReview()).outcome, "sent");
  plan.clearPage(2);
  plan.draw(3);
  assert.equal((await controller.sendReview()).outcome, "sent");
  assert.doesNotMatch(server.reviewBodies[1], /"cleared"/);
  assert.deepEqual(server.submittedReviews[1].expected, [3]);
  plan.clearPage(3);

  const result = await controller.sendReview();
  assert.equal(result.outcome, "nothing_to_send");
  assert.equal(result.message, "No new marks to share.");
  assert.equal(server.reviewBodies.length, 2);
  assert.deepEqual(controller.getSnapshot().reviewOutbox, []);
});

for (const mode of ["omit", "ignore"]) {
  it("finishes a mixed review when a server will " + mode + " erasures on replay", async (t) => {
    const plan = await openTestPlan("plan");
    t.after(() => plan.close());
    const { server, controller } = plan;
    plan.draw(2);
    assert.equal((await controller.sendReview()).outcome, "sent");
    plan.clearPage(2);
    plan.draw(3);
    server.clearedResponse = mode;
    server.reviewSubmitFault = () => "drop_after_commit";
    assert.equal((await controller.sendReview()).outcome, "queued_offline");
    assert.match(server.reviewBodies[1], /"cleared":\[\{"page":2\}\]/);
    server.reviewSubmitFault = null;
    await controller.flushOutbox(true);
    const snap = controller.getSnapshot();
    assert.deepEqual(snap.reviewOutbox, []);
    assert.equal(snap.reviewNotice?.outcome, "sent");
    assert.deepEqual(snap.reviewNotice?.pages, [3]);
    assert.deepEqual(snap.reviewNotice?.clearedPages ?? [], []);
    assert.equal((await controller.sendReview()).outcome, "already_sent");
    assert.equal(server.reviewBodies.length, 2);
    assert.equal(server.pageUploads.length, 2);
  });
}

for (const refusal of [
  { status: 400, code: "invalid_request", message: "Invalid request body" },
  { status: 409, code: "conflict", message: "Request conflict" },
  { status: 422, code: "invalid_request", message: "Invalid request body" },
  { status: 422, code: "invalid_cleared", message: "No prior marks on this device." },
]) {
  it(`retries a mixed review once without erasures after ${refusal.status} ${refusal.code}`, async (t) => {
    const plan = await openTestPlan("plan");
    t.after(() => plan.close());
    const { server, controller } = plan;
    plan.draw(2);
    assert.equal((await controller.sendReview()).outcome, "sent");
    plan.clearPage(2);
    plan.draw(3);
    let attempts = 0;
    server.reviewBeginFault = () => (++attempts === 1 ? refusal : null);
    const result = await controller.sendReview();
    assert.equal(result.outcome, "sent");
    assert.equal(attempts, 2);
    assert.deepEqual(controller.getSnapshot().reviewOutbox, []);
    assert.deepEqual(controller.getSnapshot().reviewRefusals, []);
    await controller.flushOutbox(true);
    assert.equal(server.reviewBodies.length, 2);
    assert.equal((await controller.sendReview()).outcome, "already_sent");
    assert.doesNotMatch(server.reviewBodies[1], /"cleared"/);
    assert.deepEqual(server.submittedReviews[1].expected, [3]);
  });
}

it("preserves an erasure-only draft's history when invalid_cleared has no page numbers", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { controller, server } = plan;
  plan.draw(2);
  assert.equal((await controller.sendReview()).outcome, "sent");
  plan.clearPage(2);
  server.reviewBeginFault = () => ({
    status: 422,
    code: "invalid_cleared",
    message: "No prior marks on this device.",
  });

  const result = await controller.sendReview();
  assert.equal(result.outcome, "error");
  assert.equal(result.message, "Not sent: No prior marks on this device.");
  assert.deepEqual(controller.getSnapshot().reviewOutbox, []);
  server.reviewBeginFault = null;
  const corrected = await controller.sendReview();
  assert.deepEqual(corrected.review?.cleared, [{ page: 2 }]);
  assert.deepEqual(corrected.review?.expected, []);
});

it("never labels an ignored erasure-only submission as sent", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  plan.draw(2);
  await plan.controller.sendReview();
  plan.clearPage(2);
  plan.server.clearedResponse = "ignore";
  const result = await plan.controller.sendReview();
  assert.equal(result.outcome, "error");
  assert.match(result.message, /did not record/);
  assert.deepEqual(plan.controller.getSnapshot().reviewOutbox, []);
  assert.equal(plan.server.reviewBodies.length, 2);
  plan.server.clearedResponse = undefined;
  const restored = await plan.controller.sendReview();
  assert.equal(restored.outcome, "sent");
  assert.deepEqual(restored.review?.cleared, [{ page: 2 }]);
});

it("polls and delivers previously authorized work while a private PDF awaits confirmation", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { server, controller, storage, host } = plan;
  plan.draw(2);
  server.offline = true;
  assert.equal((await controller.sendReview()).outcome, "queued_offline");
  plan.advance(60000);
  const bytes = makeFakePdfBytes("private copy");
  const path = join(storage.externalStorageDir, "Document", "Private.pdf");
  writeFileSync(path, bytes);
  host.currentFilePath = path;
  plan.draw(7);
  assert.equal((await controller.sendReview()).outcome, "needs_confirmation");
  server.offline = false;
  const before = server.requests.length;
  await controller.pollOnce();
  const snap = controller.getSnapshot();
  assert.deepEqual(snap.reviewPrompt?.readyPages, [2, 7]);
  assert.deepEqual(snap.reviewOutbox, []);
  assert.ok(snap.documents.some(({ id }) => id === PLAN_ID));
  assert.deepEqual(
    server.pageUploads.map((p) => p.page),
    [2],
  );
  assert.ok(
    server.requests.slice(before).every((request) => !request.path.includes(sha256Buf(bytes))),
  );
  assert.ok(
    server.reviewBodies.every(
      (body) => !body.includes("Private.pdf") && !body.includes(sha256Buf(bytes)),
    ),
  );
});

it("limits local titles to 200 UTF-16 units without splitting a pair", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { controller, host, storage, server } = plan;
  const name = "a" + "😀".repeat(100) + ".pdf";
  host.currentFilePath = join(storage.externalStorageDir, "Document", name);
  // Avoid the test filesystem's shorter byte limit on a single path component.
  storage.sha256File = async () => ({ sha256: sha256Buf("synthetic"), byteLength: 123 });
  plan.draw(2);
  const result = await controller.sendReview();
  assert.equal(result.prompt?.title, "a" + "😀".repeat(99));
  assert.equal((await controller.confirmReview()).outcome, "sent");
  assert.ok(server.reviewBodies[0].includes('"title":"' + result.prompt.title + '"'));
});

it("polls the active plan's reviews only once when it is also the newest document", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { controller, server } = plan;
  controller.api.getDocument = async () => ({ id: PLAN_ID });
  controller.api.getRevision = async () => ({ documentId: PLAN_ID, revision: 1, sections: [] });
  await controller.refreshActivePage();
  const before = server.requests.length;
  await controller.pollOnce();
  assert.equal(controller.getSnapshot().activeRevisionView?.documentId, PLAN_ID);

  const requests = server.requests
    .slice(before)
    .filter(({ path }) => path === "/v1/device/reviews?documentId=" + PLAN_ID);

  assert.equal(requests.length, 1);
});

it("rechecks erasure support for offline drafts and persists a new id for a changed request", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { controller, server } = plan;
  plan.draw(2);
  assert.equal((await controller.sendReview()).outcome, "sent");
  server.offline = true;
  plan.clearPage(2);
  plan.draw(3);
  const queued = await controller.sendReview();
  assert.equal(queued.outcome, "queued_offline");
  const original = queued.outboxItem?.clientId;
  assert.ok(original);
  assert.deepEqual(queued.outboxItem?.cleared, [{ page: 2 }]);

  server.registerRevision({
    documentId: PLAN_ID,
    title: "Open plan",
    sessionId: "ses_open",
    revision: 1,
    latestRevision: 1,
    pdfBytes: plan.pdf,
  });

  server.offline = false;
  server.reviewBeginFault = () => "drop_after_commit";
  const sendingIds = new Set();

  const unsubscribe = controller.subscribe(({ reviewNotice, reviewOutbox }) => {
    const [active] = reviewOutbox;

    if (active?.state === "sending" && reviewNotice?.clientId === active.clientId) {
      sendingIds.add(active.clientId);
    }
  });

  await controller.flushOutbox(true);
  unsubscribe();
  const replacement = controller.getSnapshot().reviewOutbox[0];
  assert.ok(replacement);
  assert.notEqual(replacement.clientId, original);
  assert.ok(sendingIds.has(replacement.clientId));
  assert.equal(controller.getSnapshot().reviewNotice?.clientId, replacement.clientId);
  assert.deepEqual(controller.getSnapshot().reviewNotice?.clearedPages, []);
  assert.doesNotMatch(server.reviewBodies[1], /"cleared"/);
  server.reviewBeginFault = null;
  await (await plan.restart()).flushOutbox(true);
  assert.equal(server.reviewBodies[1], server.reviewBodies[2]);
  assert.deepEqual(server.submittedReviews[1].expected, [3]);
});

for (const trigger of ["poll", "retry"]) {
  it(`treats a queued erasure as information after rollback on ${trigger}`, async (t) => {
    const plan = await openTestPlan("plan");
    t.after(() => plan.close());
    const { controller, server } = plan;
    plan.draw(2);
    assert.equal((await controller.sendReview()).outcome, "sent");
    server.offline = true;
    plan.clearPage(2);
    assert.equal((await controller.sendReview()).outcome, "queued_offline");

    server.registerRevision({
      documentId: PLAN_ID,
      title: "Open plan",
      sessionId: "ses_open",
      revision: 1,
      latestRevision: 1,
      pdfBytes: plan.pdf,
    });

    server.offline = false;
    plan.advance(60000);

    if (trigger === "poll") {
      await controller.pollOnce();
    } else {
      await controller.flushOutbox(true);
    }

    const snap = controller.getSnapshot();
    assert.equal(snap.reviewNotice?.outcome, "nothing_to_send");
    assert.equal(snap.reviewNotice?.message, "No new marks to share.");
    assert.deepEqual(snap.reviewOutbox, []);
    assert.deepEqual(snap.reviewRefusals, []);
    assert.equal(server.reviewBodies.length, 1);
  });
}
