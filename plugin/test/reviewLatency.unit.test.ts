import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";

import { openTestPlan, PLAN_ID } from "./reviewFixtures.ts";

const gesture = { returnWhenSaved: true };

for (const replace of [false, true]) {
  it(`reads the PDF for identity and post-capture integrity only (replaced: ${replace})`, async (t) => {
    const plan = await openTestPlan();
    t.after(() => plan.close());
    plan.draw(1);
    const hash = plan.storage.sha256File.bind(plan.storage);
    let reads = 0;

    plan.storage.sha256File = async (path) => {
      if (path === plan.path) reads++;

      return hash(path);
    };

    const render = plan.host.docPngFactory;

    plan.host.docPngFactory = (...args) => {
      if (replace) writeFileSync(plan.path, "%PDF-1.4 changed during capture");

      return render(...args);
    };

    const result = await plan.controller.sendReview();
    assert.equal(reads, 2);
    assert.equal(result.outcome, replace ? "file_changed" : "sent");
    assert.equal(plan.server.submittedReviews.length, replace ? 0 : 1);
    assert.deepEqual(plan.outboxFiles(), []);
  });
}

for (const kind of ["plan", undefined]) {
  it(`hands off a durable review before a held ${kind ?? "legacy"} lookup`, async (t) => {
    const plan = await openTestPlan(kind);
    t.after(() => plan.close());
    plan.draw(1);
    const { controller, storage } = plan;
    const api = controller.api;
    const lookup = api.lookupReviewFileByHash.bind(api);
    const held = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());

    api.lookupReviewFileByHash = async (...args) => {
      held.resolve();
      await gate.promise;

      return lookup(...args);
    };

    const first = controller.sendReview(gesture);
    assert.equal(controller.getSnapshot().reviewProgress?.step, "checking");
    assert.equal((await controller.sendReview(gesture)).outcome, "already_queued");
    await held.promise;

    try {
      const queued = controller.getSnapshot();
      const saved = readFileSync(join(storage.privateRoot, "state/manual-state.json"), "utf8");
      assert.equal(queued.busy, false);
      assert.equal((await controller.sendReview(gesture)).outcome, "already_queued");
      assert.equal(queued.reviewNotice?.outcome, "saved");
      assert.equal(queued.reviewOutbox[0].state, "sending");
      assert.equal((await first).outboxItem?.clientId, queued.reviewNotice?.clientId);
      assert.ok(saved.includes(queued.reviewNotice.clientId));
      assert.ok(plan.outboxFiles().length);
      assert.equal(plan.server.submittedReviews.length, 0);
    } finally {
      gate.resolve();
    }

    await controller.flushOutbox(false);
    assert.equal(controller.getSnapshot().reviewNotice?.outcome, "sent");
    assert.equal(plan.server.submittedReviews.length, 1);
  });
}

it("never resurfaces a dismissed receipt over a newer gesture while submit is held", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { controller } = plan;
  const api = controller.api;
  const submit = api.submitReview.bind(api);
  const held = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());

  api.submitReview = async (...args) => {
    held.resolve();
    await gate.promise;

    return submit(...args);
  };

  plan.draw(1);
  await controller.sendReview(gesture);
  await held.promise;
  controller.clearReviewNotice();
  const receipts: number[][] = [];

  const unsubscribe = controller.subscribe(({ reviewNotice }) => {
    if (reviewNotice?.outcome === "sent") receipts.push(reviewNotice.pages);
  });

  t.after(unsubscribe);
  plan.draw(2);
  const next = controller.sendReview(gesture);
  assert.equal(controller.getSnapshot().reviewProgress?.step, "checking");
  gate.resolve();
  await next;
  await controller.flushOutbox(false);
  assert.deepEqual(
    plan.server.submittedReviews.map((r) => r.received),
    [[1], [2]],
  );
  assert.ok(receipts.length);
  assert.ok(receipts.every((pages) => pages.length === 1 && pages[0] === 2));
});

it("resumes a paused handoff after restart and checks for a newer revision", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  plan.draw(2);
  const { controller, server } = plan;
  const api = controller.api;
  const lookup = api.lookupReviewFileByHash.bind(api);

  api.lookupReviewFileByHash = async (...args) => {
    const result = await lookup(...args);
    controller.onForegroundSessionEnd();

    return result;
  };

  await controller.sendReview(gesture);
  await controller.flushOutbox(false);
  assert.equal(server.pageUploads.length, 0);
  assert.equal(controller.getSnapshot().reviewOutbox[0].state, "pending");
  assert.equal(controller.getSnapshot().reviewNotice?.message, "Queued on this device");
  assert.equal(controller.getSnapshot().banner?.kind, "info");
  const resumed = await plan.restart();
  server.setLatestRevision(PLAN_ID, 2);
  await resumed.flushOutbox(true);
  assert.equal(resumed.getSnapshot().reviewOutbox[0].state, "needs_confirmation");
  assert.equal(server.pageUploads.length, 0);
  await resumed.confirmReview(gesture);
  await resumed.flushOutbox(false);
  assert.equal(server.submittedReviews.length, 1);
});

it("keeps an offline capture across restart and verifies its receipt on Retry", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  plan.draw(2);
  plan.server.offline = true;
  const queued = await plan.controller.sendReview(gesture);
  await plan.controller.flushOutbox(false);
  assert.equal(plan.controller.getSnapshot().reviewNotice?.outcome, "queued_offline");
  const resumed = await plan.restart();
  plan.server.offline = false;
  await resumed.flushOutbox(true);
  assert.equal(plan.server.submittedReviews[0].clientId, queued.outboxItem?.clientId);
  assert.equal(resumed.getSnapshot().reviewNotice?.outcome, "sent");
});

it("shows Checking before a slow poll releases the serialized capture", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  plan.draw(1);
  const { controller } = plan;
  const api = controller.api;
  const list = api.listDocuments.bind(api);
  const held = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());

  api.listDocuments = async (...args) => {
    held.resolve();
    await gate.promise;

    return list(...args);
  };

  const poll = controller.pollOnce();
  await held.promise;
  const next = controller.sendReview(gesture);
  assert.equal(controller.getSnapshot().reviewProgress?.step, "checking");
  assert.equal((await controller.sendReview(gesture)).outcome, "already_queued");
  gate.resolve();
  await poll;
  await next;
  await controller.flushOutbox(false);
  assert.equal(plan.server.submittedReviews.length, 1);
});

it("never delivers a saved review through a replacement pairing", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { controller, server } = plan;
  plan.draw(1);

  const off = controller.subscribe((snap) => {
    if (snap.reviewNotice?.outcome === "saved") {
      off();
      controller.onForegroundSessionEnd();
    }
  });

  await controller.sendReview(gesture);
  server.pairCode("OTHER-1");
  controller.onForegroundSessionStart();
  await controller.pairDevice(server.origin, "OTHER-1");
  await controller.flushOutbox(true);
  assert.equal(controller.getSnapshot().reviewOutbox[0].state, "blocked_origin_mismatch");
  assert.equal(server.pageUploads.length, 0);
});

it("retries a saved review immediately on Send during offline backoff", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { controller, server } = plan;
  plan.draw(2);
  server.offline = true;
  const first = await controller.sendReview(gesture);
  await controller.flushOutbox(false);
  assert.equal(controller.getSnapshot().reviewNotice?.outcome, "queued_offline");
  assert.equal(controller.getSnapshot().banner?.kind, "warn");
  assert.equal(server.submittedReviews.length, 0);
  server.offline = false;
  const next = await controller.sendReview(gesture);
  assert.equal(next.outboxItem?.clientId, first.outboxItem?.clientId);
  await controller.flushOutbox(false);
  assert.equal(controller.getSnapshot().reviewNotice?.outcome, "sent");
  assert.deepEqual(
    server.submittedReviews.map((r) => r.clientId),
    [first.outboxItem?.clientId],
  );
});

it("finishes a saved sheet when another flush has already recorded its receipt", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { controller, server } = plan;
  plan.draw(2);

  const off = controller.subscribe(({ reviewNotice }) => {
    if (reviewNotice?.outcome !== "saved") return;

    off();
    // A competing serialized delivery records its receipt without taking over the sheet.
    controller.runSerialized(async () => {
      const result = await controller.reviewOutbox.flush(
        controller.state,
        controller.privateRoot,
        () => controller.persist(),
      );

      for (const sent of result.sent) controller.upsertReview(sent.review);
    });
  });

  await controller.sendReview(gesture);
  await controller.flushOutbox(false);
  assert.equal(server.submittedReviews.length, 1);
  assert.equal(controller.getSnapshot().reviewOutbox.length, 0);
  assert.equal(controller.getSnapshot().reviewNotice?.outcome, "sent");
  assert.equal((await controller.sendReview(gesture)).outcome, "already_sent");
});

for (const outcome of ["refused", "emptied", "stale refusal", "unrelated banner"]) {
  it(`resolves the saved review after a competing poll (${outcome})`, async (t) => {
    const plan = await openTestPlan("plan");
    t.after(() => plan.close());
    const { controller, server } = plan;
    plan.draw(2);

    if (outcome === "refused" || outcome === "stale refusal") {
      server.reviewBeginFault = () => ({
        status: 422,
        code: "invalid_review",
        message: "Invalid review pages",
      });
    }

    if (outcome === "stale refusal") {
      assert.equal((await controller.sendReview()).outcome, "error");
      server.reviewBeginFault = null;
    }

    if (outcome !== "refused") {
      assert.equal((await controller.sendReview()).outcome, "sent");
      plan.clearPage(2);
      // A rollback leaves the erasure-only review with no supported pages.
      server.registerRevision({
        documentId: PLAN_ID,
        title: "Open plan",
        sessionId: "ses_open",
        revision: 1,
        latestRevision: 1,
        pdfBytes: plan.pdf,
      });
    }

    if (outcome === "unrelated banner") {
      const list = controller.api.listDocuments.bind(controller.api);

      controller.api.listDocuments = async (...args) => {
        controller.setErrorBanner("A separate prompt was refused.");

        return list(...args);
      };
    }

    let poll: Promise<void> | undefined;

    const off = controller.subscribe(({ reviewProgress }) => {
      if (reviewProgress?.step !== "saving") return;

      off();
      poll = controller.pollOnce();
    });

    assert.equal((await controller.sendReview(gesture)).outcome, "saved");
    assert.ok(poll);
    await poll;
    await controller.flushOutbox(false);
    const snap = controller.getSnapshot();
    assert.deepEqual(snap.reviewOutbox, []);
    assert.equal(server.submittedReviews.length, outcome === "refused" ? 0 : 1);
    assert.notEqual(snap.reviewNotice?.outcome, "queued_offline");

    if (outcome === "refused") {
      assert.equal(snap.reviewNotice, null);
      assert.equal(snap.banner?.kind, "error");
      assert.match(snap.banner?.text, /Not sent: Invalid review pages/);
      assert.equal(snap.reviewRefusals.length, 1);
    } else {
      assert.equal(snap.reviewNotice?.message, "This queued review is no longer in Outbox.");
      assert.equal(snap.banner?.kind, "warn");
      assert.equal(snap.reviewRefusals.length, outcome === "stale refusal" ? 1 : 0);
    }
  });
}

for (const state of ["Stop", "Unmount"]) {
  it(`${state} during held submit preserves exactly one review on resume`, async (t) => {
    const plan = await openTestPlan("plan");
    t.after(() => plan.close());
    const { controller, server, storage } = plan;
    plan.draw(2);
    const submit = controller.api.submitReview.bind(controller.api);
    const held = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    let submits = 0;

    controller.api.submitReview = async (...args) => {
      submits++;
      const receipt = await submit(...args);
      held.resolve();
      await gate.promise;

      return receipt;
    };

    const saved = await controller.sendReview(gesture);
    await held.promise;
    controller.onForegroundSessionEnd({ suspended: state === "Unmount" });
    gate.resolve();
    await controller.flushOutbox(false);
    const hidden = controller.getSnapshot();
    const disk = readFileSync(join(storage.privateRoot, "state/manual-state.json"), "utf8");

    if (state === "Unmount") {
      assert.equal(hidden.reviewOutbox.length, 1);
      assert.equal(hidden.reviewOutbox[0].submitAttempted, true);
      assert.ok(disk.includes(saved.outboxItem.clientId));
      assert.notEqual(hidden.reviewNotice?.outcome, "sent");
    } else {
      assert.deepEqual(hidden.reviewOutbox, []);
      assert.equal(hidden.reviewNotice?.outcome, "sent");
    }

    controller.onForegroundSessionStart();
    await controller.pollOnce({ permissionPrompt: "once_per_session" });
    assert.equal(submits, 1);
    assert.deepEqual(
      server.submittedReviews.map((review) => review.clientId),
      [saved.outboxItem.clientId],
    );
    assert.deepEqual(controller.getSnapshot().reviewOutbox, []);
    assert.equal(controller.getSnapshot().reviewNotice?.outcome, "sent");
  });
}

it("Stop finishes only the active review and leaves the next queued until resume", async (t) => {
  const plan = await openTestPlan("plan");
  t.after(() => plan.close());
  const { controller, server } = plan;
  const copy = await plan.downloadSecondCopy();
  server.offline = true;
  plan.draw(1);
  assert.equal((await controller.sendReview()).outcome, "queued_offline");
  plan.host.currentFilePath = copy;
  plan.clearPage(1);
  plan.draw(2);
  assert.equal((await controller.sendReview()).outcome, "queued_offline");
  assert.equal(controller.getSnapshot().reviewOutbox.length, 2);
  server.offline = false;
  const upload = controller.api.uploadReviewPage.bind(controller.api);

  controller.api.uploadReviewPage = async (...args) => {
    const result = await upload(...args);
    controller.onForegroundSessionEnd({ suspended: false });
    controller.api.uploadReviewPage = upload;

    return result;
  };

  await controller.flushOutbox(true);
  assert.equal(server.submittedReviews.length, 1);
  assert.equal(controller.getSnapshot().reviewOutbox.length, 1);
  controller.onForegroundSessionStart();
  await controller.pollOnce({ permissionPrompt: "once_per_session" });
  assert.equal(server.submittedReviews.length, 2);
  assert.deepEqual(controller.getSnapshot().reviewOutbox, []);
});
