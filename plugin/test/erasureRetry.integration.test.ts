import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";

import { syntheticPdf } from "../../test/fixtures/pdfs.ts";
import { startHarness, tool } from "../../test/helpers.ts";
import {
  isManualApiError,
  ManualApiClient,
  type ManualApiError,
} from "../build/test-dist/core/apiClient.js";
import { ManualController } from "../build/test-dist/core/controller.js";
import { isErrorValue } from "../build/test-dist/core/errors.js";
import {
  readReviewFingerprints,
  writeReviewFingerprints,
} from "../build/test-dist/core/reviewFile.js";
import type { CreateReviewRequest, PersistedState, ReviewOutboxItem } from "../src/core/types";
import { FakeSupernoteHost, makeNodeMultipartBuilder, NodeNativeStorage } from "./nodeAdapters.ts";
import { makeUnmarkedDocPagePng } from "./pngCodec.ts";
import { makeVisibleStroke } from "./reviewFixtures.ts";

/** Send page 1, erase it, and draw on page 2. Each refusal comes from the real HTTP server. */
async function setupReview(t: TestContext) {
  const h = await startHarness();
  t.after(() => h.close());
  const { data } = await tool(h, "manual_upload_pdf", { title: "Test guide", projectKey: "locus" });

  const uploaded = await fetch(data.upload.url, {
    method: "PUT",
    body: syntheticPdf({ pages: 3 }),
    headers: { "content-type": "application/pdf" },
  });

  assert.equal(uploaded.status, 201);
  const { documentId } = await uploaded.json();

  const storage = new NodeNativeStorage(join(h.dir, "files"), join(h.dir, "external"), {
    allowLoopbackHttp: true,
  });

  const host = new FakeSupernoteHost(storage.pluginDir);
  host.docTotalPages = 3;
  host.docPngFactory = () => makeUnmarkedDocPagePng(702, 936);
  host.docElementsByPage[0] = [];
  host.docElementsByPage[1] = [makeVisibleStroke("first", 1, 200)];
  host.docElementsByPage[2] = [];

  const network = {
    offline: false,
    submitFault: "control",
    blockedSubmit: "",
    failures: 0,
  };

  let clock = Date.now();

  const api = new ManualApiClient({
    allowLoopbackHttp: true,
    buildMultipartFile: makeNodeMultipartBuilder(),
    fetchImpl: async (url, init) => {
      if (network.offline) throw new Error("Offline");

      if (network.submitFault !== "control" && url.endsWith("/submit")) {
        network.blockedSubmit ||= url;

        if (url === network.blockedSubmit) {
          network.failures++;

          if (network.submitFault === "ack") {
            const response = await fetch(url, init);
            await response.text();
          }

          throw new Error("Submit interrupted");
        }
      }

      return fetch(url, init);
    },
  });

  const controller = new ManualController(host, storage, api, () => clock);
  const auth = await controller.pairDevice(h.url, h.app.store.createPairingCode().code);
  const opened = await controller.openPlanForReview({ documentId, revision: 1 });
  host.currentFilePath = opened.path;
  host.currentPage = 1;
  const first = await controller.sendReview();
  assert.equal(first.outcome, "sent", first.message);
  assert.deepEqual(first.review?.received, [1]);
  host.docElementsByPage[1] = [];
  host.docElementsByPage[2] = [makeVisibleStroke("second", 1, 300)];
  clock += 1000;

  const disk = () => {
    // SAFETY: this test controller wrote the private state.
    return JSON.parse(
      readFileSync(join(storage.privateRoot, "state/manual-state.json"), "utf8"),
    ) as PersistedState;
  };

  const [binding] = Object.values(disk().reviewFiles ?? {});
  assert.ok(binding);
  const fp = binding.fingerprintsRelPath;
  const history = () => readReviewFingerprints(storage, storage.privateRoot, fp);
  const sent = await history();
  assert.ok(sent["1"]?.fingerprint);
  const creates: CreateReviewRequest[] = [];
  const errors: ManualApiError[] = [];
  const create = api.createReview.bind(api);

  api.createReview = async (account, body) => {
    creates.push(body);

    try {
      return await create(account, body);
    } catch (error) {
      if (isErrorValue(error) && isManualApiError(error)) errors.push(error);

      throw error;
    }
  };

  return {
    api,
    auth,
    controller,
    creates,
    disk,
    storage,
    errors,
    history,
    host,
    network,
    h,
    documentId,
    step(ms = 1000) {
      clock += ms;
    },
    restart: () => new ManualController(host, storage, api, () => clock),
    reconnect() {
      network.offline = false;
      network.submitFault = "control";
      clock += 60000;
    },
    // The tablet remembers a mark on page 0 absent from a restored server.
    addMissingMark: () =>
      writeReviewFingerprints(storage, storage.privateRoot, fp, { ...sent, "0": sent["1"] }),
  };
}

for (const delivery of ["live", "background"]) {
  it(`retries just the valid erasure and image in the same ${delivery} flush`, async (t) => {
    const plan = await setupReview(t);
    const { api, auth, controller, creates, errors } = plan;
    await plan.addMissingMark();
    plan.network.offline = delivery === "background";
    const result = await controller.sendReview();

    if (delivery === "background") {
      assert.equal(result.outcome, "queued_offline");
      plan.reconnect();
      await controller.pollOnce();
    } else {
      assert.equal(result.outcome, "sent", result.message);
    }

    assert.equal(creates.length, 2);
    assert.deepEqual(creates[0].cleared, [{ page: 0 }, { page: 1 }]);
    assert.equal(errors[0]?.code, "invalid_cleared");
    assert.deepEqual(errors[0]?.pages, [0]);
    assert.deepEqual(creates[1].cleared, [{ page: 1 }]);
    assert.notEqual(creates[0].clientId, creates[1].clientId);
    assert.notEqual(creates[0].pages[0].clientId, creates[1].pages[0].clientId);
    const snap = controller.getSnapshot();
    assert.deepEqual(snap.reviewOutbox, []);
    assert.deepEqual(snap.reviewRefusals, []);
    assert.equal(snap.reviewNotice?.outcome, "sent");
    assert.deepEqual(snap.reviewNotice?.clearedPages, [1]);
    const receipt = plan.disk().recentReviews?.[0];
    assert.ok(receipt);
    const submitted = await api.getReview(auth, receipt.id);
    assert.equal(submitted.state, "submitted");
    assert.deepEqual(submitted.received, [2]);
    assert.deepEqual(submitted.cleared, [{ page: 1 }]);
    const history = await plan.history();
    assert.equal(history["0"].fingerprint, "");
    assert.equal(history["1"].fingerprint, "");
    assert.ok(history["2"].fingerprint);
    assert.equal((await controller.sendReview()).outcome, "already_sent");
    assert.equal(creates.length, 2);
  });
}

it("reports a 409 on an erasure-only create and sends it once the page count is corrected", async (t) => {
  const { api, controller, creates, errors, history, host } = await setupReview(t);
  host.docElementsByPage[2] = [];
  const before = await history();
  const create = api.createReview;
  api.createReview = (auth, body) => create(auth, { ...body, pageCount: 4 });
  const result = await controller.sendReview();
  assert.equal(result.outcome, "error");
  assert.equal(errors[0]?.status, 409);
  assert.equal(errors[0]?.code, "page_count_mismatch");
  assert.equal(result.message, "Not sent: " + errors[0].message);
  assert.equal(controller.getSnapshot().reviewNotice?.message, result.message);
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].pages, []);
  assert.deepEqual(creates[0].cleared, [{ page: 1 }]);
  assert.deepEqual(await history(), before);
  assert.deepEqual(controller.getSnapshot().reviewOutbox, []);
  api.createReview = create;
  const corrected = await controller.sendReview();
  assert.equal(corrected.outcome, "sent");
  assert.equal(creates.length, 2);
  assert.deepEqual(corrected.review?.cleared, [{ page: 1 }]);
  assert.deepEqual(corrected.review?.received, []);
  assert.equal((await history())["1"].fingerprint, "");
});

it("preserves erasures when an unrelated page count conflict rejects both creates", async (t) => {
  const { api, controller, creates, errors, history } = await setupReview(t);
  const create = api.createReview;
  api.createReview = (auth, body) => create(auth, { ...body, pageCount: 4 });
  const result = await controller.sendReview();
  assert.equal(result.outcome, "error");
  assert.deepEqual(
    errors.map((e) => e.code),
    ["page_count_mismatch", "page_count_mismatch"],
  );
  assert.deepEqual(creates[0].cleared, [{ page: 1 }]);
  assert.equal(creates[1].cleared, undefined);
  assert.ok((await history())["1"].fingerprint);
  assert.deepEqual(controller.getSnapshot().reviewOutbox, []);
  api.createReview = create;
  const corrected = await controller.sendReview();
  assert.equal(corrected.outcome, "sent");
  assert.deepEqual(corrected.review?.cleared, [{ page: 1 }]);
  assert.deepEqual(corrected.review?.received, [2]);
});

it("leaves all fingerprints unchanged on a 422 during page upload after create", async (t) => {
  const { api, controller, creates, history } = await setupReview(t);
  const upload = api.uploadReviewPage.bind(api);
  const before = await history();
  api.uploadReviewPage = (auth, review, _page, payload) => upload(auth, review, 0, payload);
  const result = await controller.sendReview();
  assert.equal(result.outcome, "error");
  assert.match(result.message, /not one of the review/);
  assert.equal(creates.length, 1);
  assert.deepEqual(await history(), before);
  api.uploadReviewPage = upload;
  const corrected = await controller.sendReview();
  assert.equal(corrected.outcome, "sent");
  assert.deepEqual(corrected.review?.cleared, [{ page: 1 }]);
});

it("stops after one replacement and remembers only the rejected erasure", async (t) => {
  const plan = await setupReview(t);
  const { api, controller, creates, errors, history } = plan;
  await plan.addMissingMark();
  const create = api.createReview;
  api.createReview = (auth, body) =>
    create(auth, creates.length ? { ...body, pageCount: 4 } : body);
  assert.equal((await controller.sendReview()).outcome, "error");
  await controller.flushOutbox(true);
  assert.deepEqual(
    errors.map((e) => e.code),
    ["invalid_cleared", "page_count_mismatch"],
  );
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[1].cleared, [{ page: 1 }]);
  const pages = await history();
  assert.equal(pages["0"].fingerprint, "");
  assert.ok(pages["1"].fingerprint);
  assert.equal(pages["2"], undefined);
});

it("discards a refused erasure-only draft as information without an empty create", async (t) => {
  const plan = await setupReview(t);
  const { controller, creates, host } = plan;
  await plan.addMissingMark();
  host.docElementsByPage[1] = [makeVisibleStroke("first", 1, 200)];
  host.docElementsByPage[2] = [];
  const result = await controller.sendReview();
  assert.equal(result.outcome, "nothing_to_send", result.message);
  assert.equal(result.message, "No new marks to share.");
  assert.deepEqual(controller.getSnapshot().reviewRefusals, []);
  assert.deepEqual(controller.getSnapshot().reviewOutbox, []);
  assert.equal(creates.length, 1);
  assert.equal((await plan.history())["0"].fingerprint, "");
});

it("persists the replacement before sending and cannot trim erasures again after a restart", async (t) => {
  const plan = await setupReview(t);
  const { controller, api, creates, disk, network } = plan;
  await plan.addMissingMark();
  const create = api.createReview;
  let savedBeforeRetry: ReviewOutboxItem | undefined;

  api.createReview = (auth, body) => {
    if (creates.length === 1) {
      savedBeforeRetry = disk().reviewOutbox?.[0];
      network.offline = true;
    }

    return create(auth, body);
  };

  const result = await controller.sendReview();
  assert.equal(result.outcome, "queued_offline");
  assert.deepEqual(controller.getSnapshot().reviewNotice?.clearedPages, [1]);
  assert.ok(savedBeforeRetry?.retriedCleared);
  assert.equal(savedBeforeRetry.clientId, creates[1].clientId);
  assert.equal(savedBeforeRetry.pages[0].clientId, creates[1].pages[0].clientId);
  assert.equal(savedBeforeRetry.pages[0].uploaded, false);
  assert.deepEqual(savedBeforeRetry.cleared, [{ page: 1 }]);

  plan.reconnect();
  api.createReview = (auth, body) => create(auth, { ...body, pageCount: 4 });
  const restarted = plan.restart();
  await restarted.flushOutbox(true);
  assert.equal(creates.length, 3);
  assert.equal(creates[2].clientId, creates[1].clientId);
  assert.deepEqual(creates[2].cleared, [{ page: 1 }]);
  assert.deepEqual(restarted.getSnapshot().reviewOutbox, []);
  assert.ok((await plan.history())["1"].fingerprint);
});

it("seeds the sequence from page receipts after a downgrade loses the counter", async (t) => {
  const plan = await setupReview(t);
  const { host, disk, storage, history } = plan;
  host.docElementsByPage[2] = [];

  for (let i = 2; i <= 6; i++) {
    plan.step();
    host.docElementsByPage[1] = [makeVisibleStroke("first", 1, 200 + i)];
    assert.equal((await plan.controller.sendReview()).outcome, "sent");
  }

  const ink = (await history())["1"];
  assert.equal(ink.sequence, 6);
  const state = disk();
  assert.deepEqual(state.reviewOutbox, []);
  delete state.reviewSequences;
  await storage.writePrivateText(
    storage.privateRoot,
    "state/manual-state.json",
    JSON.stringify(state),
  );

  const restarted = plan.restart();
  host.docElementsByPage[1] = [];
  assert.equal((await restarted.sendReview()).outcome, "sent");
  const erased = (await history())["1"];
  assert.equal(erased.fingerprint, "");
  assert.equal(erased.sequence, 7);

  host.docElementsByPage[1] = [makeVisibleStroke("first", 1, 206)];
  const restored = await restarted.sendReview();
  assert.equal(restored.outcome, "sent");
  assert.deepEqual(restored.review?.received, [1]);
  assert.equal((await history())["1"].fingerprint, ink.fingerprint);
  assert.equal((await history())["1"].sequence, 8);
});

it("keeps a damaged older erasure ahead of a valid redraw after restart", async (t) => {
  const plan = await setupReview(t);
  const { host, network, storage, disk, history, h } = plan;
  host.docElementsByPage[2] = [];
  network.submitFault = "request";
  assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
  plan.step();
  host.docElementsByPage[1] = [makeVisibleStroke("first", 1, 500)];
  assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

  const state = disk();
  const [erase, redraw] = state.reviewOutbox ?? [];
  assert.ok(erase.submitAttempted);
  assert.equal(redraw.sequence, 3);
  delete erase.sequence;
  await storage.writePrivateText(
    storage.privateRoot,
    "state/manual-state.json",
    JSON.stringify(state),
  );

  const restarted = plan.restart();
  await restarted.pollOnce();
  const waiting = restarted.getSnapshot().reviewOutbox;
  plan.reconnect();
  await restarted.pollOnce();

  const order = h.app.db.sql
    .exec<{ action: string }>(
      "SELECT CASE WHEN expected_json = '[]' THEN 'erase' ELSE 'ink' END AS action FROM reviews WHERE state='submitted' ORDER BY submitted_at, rowid",
    )
    .toArray();

  assert.deepEqual(
    order.map((entry) => entry.action),
    ["ink", "erase", "ink"],
  );
  assert.deepEqual(waiting, [
    { ...erase, sequence: 4 },
    { ...redraw, sequence: 5 },
  ]);
  assert.deepEqual(disk().reviewOutbox, []);
  assert.equal((await history())["1"].sequence, 5);
  assert.equal((await restarted.sendReview()).outcome, "already_sent");
});

for (const mode of ["request", "ack", "control", "restart", "clock"]) {
  it(`orders ink, erasure and redraw through the HTTP server (${mode})`, async (t) => {
    const plan = await setupReview(t);
    const { host, disk, network, history, h } = plan;
    let { controller } = plan;
    const interrupted = mode === "request" || mode === "restart";
    host.docElementsByPage[2] = [];

    if (mode === "clock") plan.step(-61000);

    if (interrupted) network.submitFault = "request";

    if (mode === "ack") network.submitFault = "ack";

    const erase = await controller.sendReview();
    const [older] = disk().reviewOutbox ?? [];
    assert.equal(erase.outcome, interrupted || mode === "ack" ? "queued_offline" : "sent");

    if (mode === "clock") {
      assert.equal((await history())["1"].fingerprint, "");
      controller = plan.restart();
    }

    plan.step();
    host.docElementsByPage[1] = [makeVisibleStroke("first", 1, mode === "clock" ? 200 : 500)];
    const redraw = await controller.sendReview();
    assert.equal(redraw.outcome, interrupted ? "queued_offline" : "sent");

    if (interrupted) {
      const queued = disk().reviewOutbox ?? [];
      assert.equal(queued.length, 2);
      assert.equal(network.failures, 2);
      assert.equal(queued[0].clientId, older.clientId);
      assert.equal(queued[0].reviewId, older.reviewId);
      assert.deepEqual(queued[0].cleared, [{ page: 1 }]);
      assert.deepEqual(queued[0].pages, []);
      assert.equal(queued[0].submitAttempted, true);
      assert.equal(queued[1].reviewId, null);
      assert.equal(queued[1].attempts, 0);
      assert.equal(queued[0].sequence, 2);
      assert.equal(queued[1].sequence, 3);
      assert.equal(redraw.message, "Queued on this device");
      assert.equal(controller.getSnapshot().reviewNotice?.clientId, queued[1].clientId);
      assert.equal(plan.creates.length, 1);

      if (mode === "restart") controller = plan.restart();

      // The redraw is due immediately. The older erase is still in backoff.
      await controller.pollOnce();
      assert.equal(network.failures, 2);
      assert.equal(plan.creates.length, 1);
      assert.equal(disk().reviewOutbox?.length, 2);
    }

    plan.reconnect();
    await controller.pollOnce();
    assert.deepEqual(disk().reviewOutbox, []);

    const order = h.app.db.sql
      .exec<{ action: string }>(
        "SELECT CASE WHEN expected_json = '[]' THEN 'erase' ELSE 'ink' END AS action FROM reviews WHERE state='submitted' ORDER BY submitted_at, rowid",
      )
      .toArray();

    assert.deepEqual(
      order.map((entry) => entry.action),
      ["ink", "erase", "ink"],
    );
    assert.ok((await history())["1"].fingerprint);
    assert.equal((await history())["1"].sequence, 3);
    assert.equal((await controller.sendReview()).outcome, "already_sent");
    assert.equal(plan.creates.length, 2);
  });
}

for (const target of ["a separate page", "another document", "another revision"]) {
  it(`allows a review on ${target} while a submit is unresolved`, async (t) => {
    const { controller, host, network, documentId, h } = await setupReview(t);
    host.docElementsByPage[2] = [];
    network.submitFault = "request";
    const erase = await controller.sendReview();
    assert.equal(erase.outcome, "queued_offline");
    const page = target === "a separate page" ? 2 : 1;

    if (target !== "a separate page") {
      const args =
        target === "another document"
          ? { title: "Other", projectKey: "locus" }
          : { documentId, baseRevision: 1 };

      const { data } = await tool(h, "manual_upload_pdf", args);

      const response = await fetch(data.upload.url, {
        method: "PUT",
        body: syntheticPdf({ pages: 3 }),
        headers: { "content-type": "application/pdf" },
      });

      assert.equal(response.status, 201);
      const next = await response.json();

      const opened = await controller.openPlanForReview({
        documentId: next.documentId,
        revision: next.revision,
      });

      host.currentFilePath = opened.path;
    }

    host.docElementsByPage[page] = [makeVisibleStroke("other", 1, 600)];
    const sent = await controller.sendReview();
    assert.equal(sent.outcome, "sent", sent.message);
    assert.deepEqual(sent.review?.received, [page]);
    const queue = controller.getSnapshot().reviewOutbox;
    assert.equal(queue.length, 1);
    assert.equal(queue[0].clientId, erase.outboxItem?.clientId);
  });
}

it("pauses during pre-submit freshness without marking the review attempted", async (t) => {
  const { api, controller, disk } = await setupReview(t);
  const lookup = api.getReviewFile.bind(api);
  const submit = api.submitReview.bind(api);
  let lookups = 0;
  let submits = 0;

  api.getReviewFile = async (...args) => {
    const file = await lookup(...args);

    if (++lookups === 2) controller.onForegroundSessionEnd();

    return file;
  };

  api.submitReview = async (...args) => {
    submits++;

    return submit(...args);
  };

  const result = await controller.sendReview({ returnWhenSaved: true });
  assert.equal(result.outcome, "saved");
  await controller.flushOutbox(false);
  assert.equal(lookups, 2);
  assert.equal(submits, 0);
  const item = disk().reviewOutbox?.[0];
  assert.ok(item?.reviewId);
  assert.equal(item.submitAttempted, false);
  assert.equal(item.state, "pending");
  controller.onForegroundSessionStart();
  await controller.flushOutbox(false);
  assert.equal(submits, 1);
  assert.deepEqual(disk().reviewOutbox, []);
  assert.equal(controller.getSnapshot().reviewNotice?.outcome, "sent");
});
