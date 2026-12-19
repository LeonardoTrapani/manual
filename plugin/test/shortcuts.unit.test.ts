import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";

import {
  BUTTON_ID_MANUAL,
  BUTTON_ID_OPEN_LATEST,
  BUTTON_ID_SEND_REVIEW,
  HostActionQueue,
} from "../build/test-dist/bridge/eventBus.js";
import { installShortcuts } from "../build/test-dist/bridge/shortcuts.js";
import { makeFakePdfBytes, openTestPlan, PLAN_ID } from "./reviewFixtures.ts";

async function session(t) {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  let clock = 0;
  const queue = new HostActionQueue(() => (clock += 500));
  installShortcuts(queue, plan.controller, plan.host);
  plan.draw(2);

  return { ...plan, queue };
}

function publishUpdate(server) {
  server.registerRevision({
    kind: "pdf",
    documentId: PLAN_ID,
    sessionId: "ses_open",
    title: PLAN_ID,
    revision: 2,
    latestRevision: 2,
    pageCount: 12,
    pdfBytes: makeFakePdfBytes("Updated"),
  });
}

function openedRevisions(storage) {
  const file = join(storage.privateRoot, "state/manual-state.json");

  return JSON.parse(readFileSync(file, "utf8")).openedRevisions;
}

it("delivers a cold Send once, even after Stop, without opening a view or starting a poll", async (t) => {
  const { queue, server, controller, host } = await session(t);
  queue.pushLifeState(3);
  const first = queue.pushButton(BUTTON_ID_SEND_REVIEW);
  await queue.pushButton(BUTTON_ID_SEND_REVIEW);
  await first;
  assert.equal(server.submittedReviews.length, 1);
  assert.equal(host.callLog.includes("showPluginView"), false);
  assert.equal(controller.getSnapshot().reviewNotice.outcome, "sent");
  const actions = [];
  queue.attach((action) => actions.push(action.type));
  assert.deepEqual(actions, ["life_state"]);
  const count = server.requests.length;
  await controller.pollOnce();
  assert.equal(server.requests.length, count);
});

it("queues offline and shows the saved pages once without replaying Send on mount", async (t) => {
  const { queue, server, controller, host } = await session(t);
  server.offline = true;
  await queue.pushButton(BUTTON_ID_SEND_REVIEW);
  assert.equal(host.callLog.at(-1), "showPluginView");
  const actions = [];
  queue.attach((action) => actions.push(action.panel.tab));
  assert.deepEqual(actions, ["sheet"]);
  const snap = controller.getSnapshot();
  assert.equal(snap.reviewNotice.outcome, "queued_offline");
  assert.deepEqual(snap.reviewNotice.pages, [2]);
  assert.equal(snap.reviewOutbox.length, 1);
  server.offline = false;
  controller.onForegroundSessionStart();
  await controller.flushOutbox(true);
  assert.equal(controller.getSnapshot().reviewNotice.outcome, "sent");
  assert.equal(server.submittedReviews.length, 1);
});

for (const [name, state] of [
  ["Stop", 3],
  ["Unmount", 4],
  ["Destroy", 5],
  ["App detach", null],
] as const) {
  function interrupt({ queue, controller }) {
    if (state !== null) {
      queue.pushLifeState(state);
    } else {
      const detach = queue.attach(() => {});
      detach();
      controller.onForegroundSessionEnd();
    }
  }

  it(`shows the queued pages after ${name} during offline toolbar capture`, async (t) => {
    const plan = await session(t);
    const { host, server, controller, queue } = plan;
    server.offline = true;
    host.onGenerateDocImage = () => interrupt(plan);
    await queue.pushButton(BUTTON_ID_SEND_REVIEW);
    const panels = [];
    queue.attach((action) => {
      if (action.type === "shortcut_result") panels.push(action.panel.tab);
    });
    assert.deepEqual(panels, ["sheet"]);
    assert.equal(host.callLog.filter((call) => call === "showPluginView").length, 1);
    const snap = controller.getSnapshot();
    assert.equal(snap.reviewNotice.outcome, "queued_offline");
    assert.deepEqual(snap.reviewNotice.pages, [2]);
    assert.equal(snap.reviewOutbox.length, 1);
    assert.equal(server.submittedReviews.length, 0);
  });

  it(`finishes a toolbar upload once after ${name} without starting polling`, async (t) => {
    const plan = await session(t);
    const { host, server, controller, queue } = plan;
    const upload = controller.api.uploadReviewPage.bind(controller.api);

    controller.api.uploadReviewPage = async (...args) => {
      const result = await upload(...args);
      interrupt(plan);

      return result;
    };

    await queue.pushButton(BUTTON_ID_SEND_REVIEW);
    assert.equal(server.submittedReviews.length, 1);
    assert.equal(controller.getSnapshot().reviewNotice.outcome, "sent");
    assert.deepEqual(controller.getSnapshot().reviewOutbox, []);
    assert.equal(host.callLog.includes("showPluginView"), false);
    const count = server.requests.length;
    await controller.pollOnce();
    assert.equal(server.requests.length, count);
  });

  it(`keeps Open latest active across ${name} during download`, async (t) => {
    const plan = await session(t);
    const { host, storage, server, queue } = plan;
    host.currentPage = 3;
    publishUpdate(server);
    const download = storage.downloadPdfToPublic.bind(storage);

    storage.downloadPdfToPublic = async (args) => {
      interrupt(plan);

      return download(args);
    };

    host.callLog.length = 0;
    await queue.pushButton(BUTTON_ID_OPEN_LATEST);
    assert.match(host.currentFilePath, /v2/);
    assert.equal(host.currentPage, 3);
    assert.equal(host.callLog.includes("showPluginView"), false);
    assert.equal(host.callLog.includes("closePluginView"), false);
    await (await plan.restart()).openLatest();
    assert.equal(host.openedFiles.length, 2);
  });
}

it("shows a local privacy prompt before any request and never confirms by replay", async (t) => {
  const { queue, server, controller, host, path, pdf } = await session(t);
  host.currentFilePath = path + ".copy.pdf";
  writeFileSync(host.currentFilePath, pdf);
  const count = server.requests.length;
  await queue.pushButton(BUTTON_ID_SEND_REVIEW);
  assert.equal(host.callLog.at(-1), "showPluginView");
  const actions = [];
  queue.attach((action) => actions.push(action.panel.tab));
  assert.deepEqual(actions, ["sheet"]);
  assert.ok(controller.getSnapshot().reviewPrompt.reason.includes("local"));
  assert.deepEqual(controller.getSnapshot().reviewPrompt.readyPages, [2]);
  assert.equal(server.requests.length, count);
});

it("does not bring an old error over a newer Manual press", async (t) => {
  const { queue, server, host } = await session(t);
  server.offline = true;
  const send = queue.pushButton(BUTTON_ID_SEND_REVIEW);
  await queue.pushButton(BUTTON_ID_MANUAL);
  await send;
  assert.equal(host.callLog.includes("showPluginView"), false);
  const actions = [];
  queue.attach((action) => actions.push(action.type));
  assert.deepEqual(actions, ["open_panel"]);
});

it("waits for a chooser tap and starts at page one if the first path read fails", async (t) => {
  const { controller, host, server, storage, queue, path } = await session(t);
  host.currentPage = 3;
  publishUpdate(server);
  const read = host.getCurrentFilePath.bind(host);
  const download = t.mock.method(storage, "downloadPdfToPublic");

  host.getCurrentFilePath = async () => {
    host.getCurrentFilePath = read;

    return { success: false };
  };

  host.callLog.length = 0;
  await queue.pushButton(BUTTON_ID_OPEN_LATEST);
  assert.equal(download.mock.callCount(), 0);
  assert.equal(host.openedFiles.length, 1);
  assert.equal(host.currentFilePath, path);
  assert.deepEqual(openedRevisions(storage), { [PLAN_ID]: 1 });
  assert.equal(host.callLog.filter((call) => call === "showPluginView").length, 1);
  const panels = [];
  queue.attach((action) => panels.push(action.panel));
  assert.deepEqual(
    panels.map((panel) => panel.tab),
    ["latest"],
  );
  const { choices } = panels[0];
  assert.deepEqual(
    choices.map((choice) => choice.documentId),
    [PLAN_ID],
  );
  await controller.openArrival(choices[0]);
  assert.equal(download.mock.callCount(), 1);
  assert.match(host.currentFilePath, /v2/);
  assert.equal(host.currentPage, 0);
  assert.deepEqual(openedRevisions(storage), { [PLAN_ID]: 2 });
});

function publishOther(server) {
  server.registerRevision({
    documentId: "doc_other",
    sessionId: "ses_other",
    title: "Other",
    revision: 1,
    latestRevision: 1,
    pdfBytes: Buffer.from("%PDF-1.4\n%%EOF\n"),
  });
}

it("does not switch files when the reader moves on during a download", async (t) => {
  const { controller, host, server, storage, queue } = await session(t);
  publishOther(server);
  const download = storage.downloadPdfToPublic.bind(storage);

  storage.downloadPdfToPublic = async (args) => {
    host.currentFilePath = "/another.note";

    return download(args);
  };

  host.callLog.length = 0;
  await queue.pushButton(BUTTON_ID_OPEN_LATEST);
  assert.equal(host.currentFilePath, "/another.note");
  assert.equal(host.openedFiles.length, 1);
  assert.equal(host.callLog.includes("showPluginView"), false);
  assert.equal(controller.getSnapshot().banner, null);
  assert.deepEqual(openedRevisions(storage), { [PLAN_ID]: 1 });
  await controller.openLatest();
  assert.match(host.currentFilePath, /Other v1/);
});

for (const outcome of ["throws", "returns success: false"]) {
  it(`keeps the PDF unopened when the post-download path check ${outcome}`, async (t) => {
    const { controller, host, server, storage, queue, path } = await session(t);
    publishOther(server);
    const download = storage.downloadPdfToPublic.bind(storage);

    storage.downloadPdfToPublic = async (args) => {
      const result = await download(args);

      host.getCurrentFilePath = async () => {
        if (outcome === "throws") throw new Error("SDK unavailable");

        return { success: false };
      };

      return result;
    };

    host.callLog.length = 0;
    await queue.pushButton(BUTTON_ID_OPEN_LATEST);
    assert.equal(host.currentFilePath, path);
    assert.equal(host.openedFiles.length, 1);
    assert.deepEqual(openedRevisions(storage), { [PLAN_ID]: 1 });
    const panels = [];
    queue.attach((action) => panels.push(action.panel.tab));
    const failed = outcome === "throws";
    assert.deepEqual(panels, failed ? ["home"] : []);
    assert.equal(host.callLog.includes("showPluginView"), failed);
    assert.deepEqual(
      controller.getSnapshot().banner,
      failed
        ? { kind: "error", text: "Could not confirm the open file. Tap Open latest again." }
        : null,
    );
  });
}

it("cannot send a different registered PDF if the file switches before capture", async (t) => {
  const { queue, server, controller, host } = await session(t);
  const original = host.currentFilePath;
  publishOther(server);
  const other = await controller.openPlanForReview({ documentId: "doc_other" });
  host.currentFilePath = original;
  const sending = queue.pushButton(BUTTON_ID_SEND_REVIEW);
  host.currentFilePath = other.path;
  await sending;
  assert.equal(controller.getSnapshot().reviewNotice.outcome, "file_changed");
  assert.equal(server.submittedReviews.length, 0);
});

it("refuses a cold send if the SDK cannot identify the file at tap time", async (t) => {
  const { queue, server, host } = await session(t);
  const read = host.getCurrentFilePath.bind(host);

  host.getCurrentFilePath = async () => {
    host.getCurrentFilePath = read;

    return { success: false };
  };

  await queue.pushButton(BUTTON_ID_SEND_REVIEW);
  assert.equal(host.callLog.at(-1), "showPluginView");
  assert.equal(server.submittedReviews.length, 0);
});
