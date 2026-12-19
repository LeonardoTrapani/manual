import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";

import { makeFakePdfBytes, openTestPlan, PLAN_ID } from "./reviewFixtures.ts";

async function setup(t) {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  plan.host.currentPage = 6;

  return plan;
}

function publish(plan, documentId = PLAN_ID, revision = 2, pageCount = 12) {
  return plan.server.registerRevision({
    kind: "pdf",
    documentId,
    sessionId: "ses_open",
    title: documentId,
    revision,
    latestRevision: revision,
    pageCount,
    pdfBytes: makeFakePdfBytes(documentId + revision),
  });
}

it("checks online once, opens the sole arrival at zero and stays put across restart", async (t) => {
  const plan = await setup(t);
  const { host, controller, server } = plan;
  assert.deepEqual(await controller.openLatest(), []);
  assert.equal(host.currentPage, 6);
  publish(plan, "doc_new", 1);
  const start = server.requests.length;
  await Promise.all([controller.openLatest(), controller.openLatest()]);
  assert.equal(server.requests.slice(start).filter((r) => r.path.includes("?kinds=")).length, 1);
  assert.equal(host.openedFiles.length, 2);
  assert.equal(host.currentPage, 0);
  assert.match(host.currentFilePath, /doc_new v1/);
  const restarted = await plan.restart();
  await restarted.openLatest();
  assert.equal(host.openedFiles.length, 2);
  server.offline = true;
  await assert.rejects(restarted.openLatest());
  assert.equal(host.openedFiles.length, 2);
});

it("resumes a verified revision, preserving the old PDF and orphan and attached ink", async (t) => {
  const plan = await setup(t);
  const old = plan.path + ".mark";
  const orphan = join(plan.path, "..", "doc_openplan v2 openplan.pdf.mark");
  writeFileSync(old, "old ink");
  writeFileSync(orphan, "orphan");
  publish(plan);
  await plan.controller.openLatest();
  assert.equal(plan.host.currentPage, 6);
  assert.match(plan.host.currentFilePath, /v2 openplan \(2\).pdf$/);
  assert.deepEqual(readFileSync(plan.path), plan.pdf);
  assert.equal(readFileSync(old, "utf8"), "old ink");
  assert.equal(readFileSync(orphan, "utf8"), "orphan");
  await plan.controller.openPlanForReview({ documentId: PLAN_ID, revision: 1 });
  await (await plan.restart()).openLatest();
  assert.equal(plan.host.currentFilePath, plan.path);
});

for (const reason of ["shorter", "unavailable", "changed", "copy"]) {
  it("falls back to page one when the source or index cannot be verified: " + reason, async (t) => {
    const plan = await setup(t);
    publish(plan, PLAN_ID, 2, reason === "shorter" ? 6 : 12);

    if (reason === "changed") writeFileSync(plan.path, makeFakePdfBytes("edited"));

    if (reason === "unavailable") plan.host.getCurrentPageNum = async () => ({ success: false });

    if (reason === "copy") {
      plan.host.currentFilePath = plan.path + ".copy.pdf";
      writeFileSync(plan.host.currentFilePath, plan.pdf);
    }

    await plan.controller.openLatest();
    assert.equal(plan.host.currentPage, 0);
    assert.match(plan.host.currentFilePath, /v2/);
  });
}

it("migrates only cached versions, offers a choice, and rejects stale choices after pairing", async (t) => {
  const plan = await setup(t);
  const statePath = join(plan.storage.privateRoot, "state/manual-state.json");
  const legacy = JSON.parse(readFileSync(statePath, "utf8"));
  delete legacy.openedRevisions;
  Object.values(legacy.reviewFiles)[0].latestRevision = 2;
  writeFileSync(statePath, JSON.stringify(legacy));
  const controller = await plan.restart();
  await controller.openLatest();
  assert.equal(plan.host.openedFiles.length, 1);
  publish(plan);
  publish(plan, "doc_two", 1);
  const choices = await controller.openLatest();
  assert.deepEqual(
    choices.map(({ title, revision, updated }) => [title, revision, updated]),
    [
      [PLAN_ID, 2, true],
      ["doc_two", 1, false],
    ],
  );
  assert.equal(plan.host.openedFiles.length, 1);
  await controller.openArrival(choices[0]);
  assert.equal(plan.host.currentPage, 6);
  await controller.pairDevice(plan.server.origin, "PAIR-1111");
  await assert.rejects(controller.openArrival(choices[1]), /list has changed/);
  assert.deepEqual(
    (await controller.openLatest()).map((choice) => choice.updated),
    [false, false],
  );
});

for (const entry of ["chooser", "Manual"]) {
  it(`closes ${entry} after SDK success even if the session changed during openFile`, async (t) => {
    const plan = await setup(t);
    const { host, controller } = plan;
    publish(plan);
    publish(plan, "doc_two", 1);
    const [choice] = await controller.openLatest();
    let current = true;
    const open = host.openFile.bind(host);

    host.openFile = async (...args) => {
      current = false;

      return open(...args);
    };

    host.callLog.length = 0;

    if (entry === "chooser") await controller.openArrival(choice, () => current);
    else await controller.openPlanForReview(choice, () => current);

    assert.match(host.currentFilePath, /v2/);
    assert.equal(host.callLog.filter((call) => call === "closePluginView").length, 1);
  });
}

for (const reason of ["permission", "hash", "identity", "SDK", "cancelled"]) {
  it("keeps an arrival available after failure and restart: " + reason, async (t) => {
    const plan = await setup(t);
    const { host, controller, server } = plan;
    publish(plan);
    const open = host.openFile;
    const metadata = controller.api.getReviewFile.bind(controller.api);

    if (reason === "SDK") host.openFile = async () => ({ success: true, result: false });

    if (reason === "permission") host.permissions["plugin.permission.FILE:WRITE"] = 0;

    if (reason === "hash") server.pdfResponseOverride = () => makeFakePdfBytes("wrong bytes");

    if (reason === "identity") {
      controller.api.getReviewFile = async (...args) => {
        const file = await metadata(...args);

        return metadata(args[0], file.documentId, 1);
      };
    }

    let current = true;

    if (reason === "cancelled") {
      controller.api.getReviewFile = async (...args) => {
        current = false;

        return metadata(...args);
      };
    }

    await assert.rejects(controller.openLatest(() => current));
    assert.equal(host.currentFilePath, plan.path);
    host.permissions["plugin.permission.FILE:WRITE"] = 2;
    server.pdfResponseOverride = null;
    host.openFile = open;
    await (await plan.restart()).openLatest();
    assert.match(host.currentFilePath, /v2/);
    assert.equal(host.currentPage, 6);
  });
}
