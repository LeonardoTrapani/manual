import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { it } from "node:test";

import { openTestPlan, PLAN_ID } from "./reviewFixtures.ts";

const reopen = { permissionPrompt: "once_per_session" } as const;

function holdList(controller) {
  const list = controller.api.listDocuments.bind(controller.api);
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();

  controller.api.listDocuments = async (...args) => {
    const docs = await list(...args);
    controller.api.listDocuments = list;
    started.resolve();
    await gate.promise;

    return docs;
  };

  return { started: started.promise, release: gate.resolve };
}

it("refreshes the active page when joining an in-flight opening check", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { controller, host } = plan;
  await controller.refreshActivePage();
  const held = holdList(controller);
  t.after(held.release);
  const first = controller.pollOnce(reopen);
  await held.started;
  host.currentPage = 4;
  const joined = controller.refreshOnOpen();
  held.release();
  await Promise.all([first, joined]);
  assert.equal(controller.getSnapshot().activePage?.page, 4);
});

it("a permission-prompting poll cannot restart delivery after Unmount", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { controller, server } = plan;
  controller.onForegroundSessionEnd();
  const requests = server.requests.length;
  await controller.pollOnce(reopen);
  assert.equal(controller.reviewDeliveryActive, false);
  assert.equal(server.requests.length, requests);
});

it("keeps the previous document usable during a held reopen check and never auto-opens v2", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { controller, server } = plan;
  await controller.pollOnce();
  server.setLatestRevision(PLAN_ID, 2);
  writeFileSync(plan.path + ".mark", "synthetic strokes");
  const held = holdList(controller);
  t.after(held.release);
  const check = controller.pollOnce(reopen);
  await held.started;

  try {
    const home = controller.getSnapshot();
    assert.equal(home.homeSync, "Syncing…");
    assert.equal(home.documents[0].latestRevision, 1);
    assert.equal(home.busy, false);
    const opened = await controller.openPlanForReview({ documentId: PLAN_ID, revision: 1 });
    assert.equal(opened.path, plan.path);
    assert.equal(controller.getSnapshot().homeSync, "Syncing…");
  } finally {
    held.release();
    await check;
  }

  assert.equal(controller.getSnapshot().homeSync, null);
  assert.equal(controller.getSnapshot().documents[0].latestRevision, 2);
  assert.equal(controller.getSnapshot().reviewFile?.revision, 1);
  assert.deepEqual(readFileSync(plan.path), plan.pdf);
  assert.equal(readFileSync(plan.path + ".mark", "utf8"), "synthetic strokes");
});

for (const suspended of [true, false]) {
  it(`ignores the old check after ${suspended ? "Unmount" : "Stop"} and starts a fresh one on resume`, async (t) => {
    const plan = await openTestPlan("plan");
    t.after(() => plan.close());
    const { controller, server } = plan;
    const first = holdList(controller);
    t.after(first.release);
    const old = controller.pollOnce(reopen);
    await first.started;
    controller.onForegroundSessionEnd({ suspended });

    try {
      assert.equal(controller.getSnapshot().homeSync, null);
      const requests = server.requests.length;
      await controller.pollOnce();
      assert.equal(server.requests.length, requests);
      server.setLatestRevision(PLAN_ID, 2);
      controller.onForegroundSessionStart();
      const second = holdList(controller);
      t.after(second.release);
      const current = controller.pollOnce(reopen);
      await second.started;
      first.release();
      await old;
      assert.equal(controller.getSnapshot().homeSync, "Syncing…");
      second.release();
      await current;
      assert.equal(controller.getSnapshot().homeSync, null);
      assert.equal(controller.getSnapshot().documents[0].latestRevision, 2);
    } finally {
      first.release();
      await old;
    }
  });
}

it("never displays Syncing on regular foreground polls or while unpaired", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { controller } = plan;
  const seen = new Set();
  t.after(controller.subscribe(({ homeSync }) => seen.add(homeSync)));
  await controller.pollOnce();
  await controller.pollOnce();
  await controller.unpairDevice();
  await controller.pollOnce(reopen);
  assert.deepEqual([...seen], [null]);
});

for (const error of ["Offline", "Sync failed"]) {
  it(`ends the Home update with ${error} and clears it on a successful silent poll`, async (t) => {
    const plan = await openTestPlan("plan");
    t.after(() => plan.close());
    const { controller, server } = plan;
    await controller.pollOnce();
    const list = controller.api.listDocuments;

    if (error === "Offline") {
      server.offline = true;
    } else {
      controller.api.listDocuments = async () => {
        throw new Error("Rejected");
      };
    }

    await controller.pollOnce(reopen);
    assert.equal(controller.getSnapshot().homeSync, error);
    assert.equal(controller.getSnapshot().documents[0].latestRevision, 1);
    controller.api.listDocuments = list;
    server.offline = false;
    await controller.pollOnce();
    assert.equal(controller.getSnapshot().homeSync, null);
  });
}

it("discards a late Home response when a different tablet pairing takes over", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { controller, server } = plan;
  const held = holdList(controller);
  t.after(held.release);
  const old = controller.refreshOnOpen();
  await held.started;

  try {
    server.setLatestRevision(PLAN_ID, 2);
    server.pairCode("OTHER-1");
    await controller.pairDevice(server.origin, "OTHER-1");
  } finally {
    held.release();
    await old;
  }

  assert.equal(controller.getSnapshot().homeSync, null);
  assert.equal(controller.getSnapshot().documents[0].latestRevision, 2);
});
