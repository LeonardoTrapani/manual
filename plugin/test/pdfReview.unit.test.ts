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
  assert.ok(server.requests.every(({ version }) => version === "0.1.0-alpha.3"));
});

it("queues image-free erasures, retries with the same IDs and recognizes redrawn ink", async (t) => {
  const plan = await openTestPlan();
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
