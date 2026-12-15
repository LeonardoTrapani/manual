import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

// Real backend server & helpers (read-only import; backend code is never modified)
import { startHarness, tool, type Harness } from "../../test/helpers.ts";

import { ManualApiClient } from "../build/test-dist/core/apiClient.js";
import { describePromptStatusIt, ManualController } from "../build/test-dist/core/controller.js";
import { makeUniqueFileToken } from "../build/test-dist/core/crypto.js";
import { decodePng, makeSyntheticSketchPng, makeUnmarkedDocPagePng } from "./pngCodec.ts";
import {
  FakeSupernoteHost,
  makeNodeMultipartBuilder,
  makeSdkAccessor,
  MANIFEST_PLUGIN_ID,
  NodeNativeStorage,
} from "./nodeAdapters.ts";

/**
 * Full reproducible end-to-end integration test against the real local Manual HTTP server
 * using synthetic data and local simulated T3 MCP OAuth server:
 *  - Pairing via real /v1/pair (one-time code)
 *  - Blank NOTE page -> allowlisted project picker -> saveCurrentNote + generateNotePng -> send
 *  - Agent reads real PNG over MCP -> publishes rev 1 with a tall section + Total section
 *  - Plugin polls -> caches section PNGs -> creates multi-page annotatable .note without overwriting originals
 *  - Round 2 Lasso on published section -> offline failure -> persisted private outbox retry (idempotent!)
 *  - Verifies lasso rect, page context, zero text, zero file paths, same thread resumed
 *  - Agent updates to rev 2 -> plugin polls and displays rev 2 while preserving rev 1 & recent notes
 *  - DOC page ink compositing send -> server receives PNG with overlaid ink
 *  - Origin/device mismatch safety: outbox items from an old device/origin are NEVER retransmitted
 *  - Token revocation (401): marks revoked and pauses outbox safely
 */
describe("Manual plugin end-to-end against real local HTTP server", () => {
  let h: Harness;
  let tmpDir: string;
  let storage: NodeNativeStorage;
  let host: FakeSupernoteHost;
  let api: ManualApiClient;
  let controller: ManualController;
  let simulateOffline = false;
  let slowPromptGate: Promise<void> | null = null;
  // Called when a prompt POST reaches slowPromptGate, so a test can wait until it is in flight.
  let onPromptGated: (() => void) | null = null;
  let promptPostCount = 0;

  let originalNotePath = "";
  let docFilePath = "";
  let sessionId = "";
  let documentId = "";
  let round1PromptId = "";

  before(async () => {
    h = await startHarness();
    tmpDir = mkdtempSync(join(tmpdir(), "manual-plugin-e2e-"));
    storage = new NodeNativeStorage(join(tmpDir, "files"), join(tmpDir, "external"), {
      allowLoopbackHttp: true,
    });
    originalNotePath = join(storage.externalStorageDir, "Note", "LocusSketch.note");
    docFilePath = join(storage.externalStorageDir, "Document", "Brief.pdf");
    host = new FakeSupernoteHost(storage.pluginDir);
    host.notePngFactory = () => makeSyntheticSketchPng(702, 936);
    host.docPngFactory = () => makeUnmarkedDocPagePng(702, 936);
    host.lassoPngFactory = () => ({
      png: makeSyntheticSketchPng(400, 520),
      rect: { left: 100, top: 1200, right: 500, bottom: 1720 },
    });

    const guardedFetch = async (input: string, init?: RequestInit) => {
      if (simulateOffline) {
        throw new Error("ECONNREFUSED simulated offline");
      }

      if (input.endsWith("/v1/device/prompts") && init?.method === "POST") {
        promptPostCount += 1;

        if (slowPromptGate) {
          onPromptGated?.();
          await slowPromptGate;
        }
      }

      return fetch(input, init);
    };

    api = new ManualApiClient({
      allowLoopbackHttp: true,
      fetchImpl: guardedFetch,
      buildMultipartFile: makeNodeMultipartBuilder(),
    });
    controller = new ManualController(host, storage, api);
    await controller.init();
    assert.equal(controller.getSnapshot().privateRoot, storage.privateRoot);
    assert.ok(
      controller.getSnapshot().privateRoot.endsWith(`/plugins/${MANIFEST_PLUGIN_ID}/data`),
      "privateRoot must be confined inside files/plugins/<pluginID>/data",
    );
  });

  after(async () => {
    await h.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("pairs with real /v1/pair and loads allowlisted projects without paths", async () => {
    const health = await controller.checkServerHealth(h.url);
    assert.equal(health.ok, true);

    const { code } = h.app.store.createPairingCode();
    const auth = await controller.pairDevice(h.url, code, "Nomad E2E");
    assert.equal(auth.origin, h.url);
    assert.match(auth.deviceId, /^dev_/);
    assert.match(auth.token, /^mnl_dev_/);

    const snap = controller.getSnapshot();
    assert.deepEqual(snap.projects, [
      { key: "locus", label: "Locus" },
      { key: "atlas", label: "Atlas" },
    ]);
  });

  it("round 1: blank NOTE asks for project, saves note, sends PNG, and wakes a new thread", async () => {
    host.currentFilePath = originalNotePath;
    host.currentPage = 0;
    host.pageSize = { width: 1404, height: 1872 };

    // First tap on unbound blank page -> prompts for project from allowlist.
    const pick = await controller.sendGesture("page");
    assert.equal(pick.outcome, "needs_project");
    assert.equal(pick.projects?.length, 2);

    // Choose allowlisted project "locus"
    host.callLog = [];
    const sent = await controller.sendGesture("page", { projectKey: "locus" });
    assert.equal(sent.outcome, "sent");
    assert.equal(sent.replayed, false);
    assert.ok(sent.prompt);
    round1PromptId = sent.prompt!.id;
    sessionId = sent.prompt!.sessionId;

    // Verify saveCurrentNote was called strictly BEFORE generateNotePng!
    const saveIdx = host.callLog.indexOf("saveCurrentNote");
    const pngIdx = host.callLog.indexOf("generateNotePng:0");
    assert.ok(
      saveIdx >= 0 && pngIdx > saveIdx,
      `expected saveCurrentNote before generateNotePng: ${host.callLog}`,
    );

    // Dispatch wake-up to fake T3 and poll status
    await h.app.dispatcher.runOnce();
    await controller.pollOnce();
    const afterPoll = controller.getSnapshot();
    const p1 = afterPoll.activePrompts.find((p) => p.id === round1PromptId);
    assert.equal(p1?.status, "delivered");

    // Agent reads image over MCP and verifies no text / no paths leaked
    const { result, data } = await tool(h, "manual_annotations", {
      sessionId,
      includePageImages: true,
    });

    assert.equal(data.annotations.length, 1);
    const ann = data.annotations[0];
    assert.equal(ann.id, round1PromptId);
    assert.equal(ann.text, null, "no text recognition sent");
    assert.equal(ann.target, null, "blank page prompt has no document target yet");
    assert.match(afterPoll.activePage!.pageKey, /^pk_[a-f0-9]{32}$/);
    assert.ok(
      !JSON.stringify(ann).includes("LocusSketch"),
      "local note path must never be transmitted",
    );
    const images = result.content.filter((c: { type: string }) => c.type === "image");
    assert.equal(images.length, 1);

    // Repeat send on a bound free .note asks visible destination confirmation (no silent auto-send,
    // protecting against page insert/delete/move/reorder), and confirming "Continua" reuses the same session!
    h.t3.write((s) => {
      for (const t of Object.values(s.threads)) t.status = "completed";
    });
    const confirmFree = await controller.sendGesture("page");
    assert.equal(confirmFree.outcome, "needs_project");
    assert.equal(controller.getSnapshot().pendingProjectPick?.existingBinding?.projectKey, "locus");

    const followUpBlank = await controller.sendGesture("page", {
      continueBinding: true,
      expectedSlotKey: controller.getSnapshot().pendingProjectPick?.context.slotKey,
      expectedPageKey: controller.getSnapshot().pendingProjectPick?.existingBinding?.pageKey,
    });

    assert.equal(followUpBlank.outcome, "sent");
    assert.equal(followUpBlank.prompt!.sessionId, sessionId);
    // Mark that follow-up seen so it doesn't interfere with round 2 assertions
    await tool(h, "manual_annotations", { sessionId });

    // Agent publishes rev 1 with a tall section (so multi-page tiling triggers!) and a Total section
    const longLines = Array.from(
      { length: 42 },
      (_, i) => `- Riga spesa ${i + 1}: voce dettagliata di esempio per superare 1872 px`,
    ).join("\n");

    const pub = await tool(h, "manual_publish", {
      sessionId,
      title: "Locus — schermata spese",
      resolves: [round1PromptId],
      sections: [
        {
          id: "expenses",
          title: "Elenco spese lungo",
          body: `${longLines}\n\n![Schizzo originale](annotation:${round1PromptId})`,
        },
        { id: "total", title: "Totale", body: "Footer fisso con Totale 1.750 EUR." },
      ],
    });

    documentId = pub.data.documentId;
    assert.equal(pub.data.revision, 1);
  });

  it("polls rev 1, slices tall section into multi-page annotatable .note without touching originals", async () => {
    // Write a sentinel file at originalNotePath so we can prove it is never overwritten
    await host.makeDir(join(storage.externalStorageDir, "Note"));
    writeFileSync(originalNotePath, "USER_ORIGINAL_NOTE_DO_NOT_TOUCH", { flag: "w" });

    await controller.pollOnce();
    const snap = controller.getSnapshot();
    assert.equal(snap.documents.length, 1);
    assert.equal(snap.activeRevisionView?.revision, 1);
    assert.equal(snap.activePrompts.find((p) => p.id === round1PromptId)?.status, "resolved");

    // Open tall section -> must slice into >= 2 Nomad portrait template pages (1404x1872)
    const openedTall = await controller.openSectionForAnnotation({
      documentId,
      revision: 1,
      sectionId: "expenses",
    });

    assert.equal(openedTall.reusedExisting, false);
    assert.ok(
      openedTall.pageCount >= 2,
      `tall section should slice into >= 2 pages, got ${openedTall.pageCount}`,
    );
    assert.ok(openedTall.notePath.includes("/Note/Manual/"));
    assert.equal(readFileSync(originalNotePath, "utf8"), "USER_ORIGINAL_NOTE_DO_NOT_TOUCH");

    // Verify template tiles are exact 1404x1872 PNGs
    const createdRec = host.createdNotes.find((n) => n.notePath === openedTall.notePath);
    assert.ok(createdRec && createdRec.pages.length === openedTall.pageCount);

    for (const tilePath of createdRec!.pages) {
      const tileImg = decodePng(readFileSync(tilePath));
      assert.equal(tileImg.width, 1404);
      assert.equal(tileImg.height, 1872);
    }

    // Verify multi-page tall section keeps one-tap Invia on page 1 (second page) in the same thread!
    host.currentFilePath = openedTall.notePath;
    host.currentPage = 1;
    h.t3.write((s) => {
      for (const t of Object.values(s.threads)) t.status = "completed";
    });
    const tallPage2Send = await controller.sendGesture("page");
    assert.equal(
      tallPage2Send.outcome,
      "sent",
      "multi-page section note page 2 keeps one-tap Invia",
    );
    assert.equal(tallPage2Send.prompt!.sessionId, sessionId);
    assert.equal(tallPage2Send.prompt!.sectionId, "expenses");
    await tool(h, "manual_annotations", { sessionId });

    // Open Total section for round 2 annotation
    const openedTotal = await controller.openSectionForAnnotation({
      documentId,
      revision: 1,
      sectionId: "total",
    });

    assert.equal(openedTotal.pageCount, 1);
    assert.equal(host.currentFilePath, openedTotal.notePath);
    assert.equal(host.currentPage, 0);
  });

  it("round 2: lasso on Total handles offline queue, idempotent retry, and receives rev 2 while preserving rev 1", async () => {
    h.t3.write((s) => {
      for (const t of Object.values(s.threads)) t.status = "completed";
    });

    // Simulate network outage during explicit lasso send gesture
    simulateOffline = true;
    const queued = await controller.sendGesture("lasso");
    assert.equal(queued.outcome, "queued_offline");
    assert.ok(queued.outboxItem);
    const savedClientId = queued.outboxItem!.clientId;
    assert.equal(controller.getSnapshot().outbox.length, 1);

    // Reload a fresh controller instance from private disk (with concurrent init() calls!)
    // to prove outbox persistence survives restart and concurrent init() is serialized.
    const reloaded = new ManualController(host, storage, api);
    await Promise.all([reloaded.init(), reloaded.init(), reloaded.init()]);
    assert.equal(reloaded.getSnapshot().outbox.length, 1);
    assert.equal(reloaded.getSnapshot().outbox[0]!.clientId, savedClientId);

    const savedOutboxItem = reloaded.getSnapshot().outbox[0]!;
    const savedImageBackup = join(tmpDir, "replay-check-img.png");
    const savedPageBackup = join(tmpDir, "replay-check-page.png");
    writeFileSync(savedImageBackup, readFileSync(savedOutboxItem.imageAbsPath));

    if (savedOutboxItem.pageAbsPath) {
      writeFileSync(savedPageBackup, readFileSync(savedOutboxItem.pageAbsPath));
    }

    // Put thread in waiting/needs_input BEFORE flushing round 2 so we also verify needs_input hold!
    h.t3.write((s) => {
      for (const t of Object.values(s.threads)) {
        t.status = "waiting";
        t.pendingRequestCount = 1;
      }
    });

    // Network comes back -> flush sends using the EXACT SAME clientId
    simulateOffline = false;
    await reloaded.flushOutbox(true);
    assert.equal(reloaded.getSnapshot().outbox.length, 0);

    // Verify server idempotency (200 replayed: true) when exact same clientId & payload is retried
    const replay = await api.sendPrompt(reloaded.getSnapshot().auth!, {
      meta: savedOutboxItem.meta,
      imagePath: savedImageBackup,
      pagePath: savedOutboxItem.pageAbsPath ? savedPageBackup : undefined,
      inkJson: savedOutboxItem.inkJson,
    });

    assert.equal(replay.status, 200);
    assert.equal(replay.replayed, true);
    const prompt2 = reloaded.getSnapshot().activePrompts.find((p) => p.clientId === savedClientId);
    assert.ok(prompt2, "prompt2 delivered from persisted outbox");
    assert.equal(prompt2!.sessionId, sessionId);
    assert.equal(prompt2!.documentId, documentId);
    assert.equal(prompt2!.revision, 1);
    assert.equal(prompt2!.sectionId, "total");

    await h.app.dispatcher.runOnce();
    await reloaded.pollOnce();
    const heldPrompt = reloaded.getSnapshot().activePrompts.find((p) => p.id === prompt2!.id);
    assert.equal(heldPrompt?.status, "held");
    assert.equal(heldPrompt?.reason, "needs_input");

    // Once user answers in T3, dispatcher delivers automatically on the same thread
    h.t3.write((s) => {
      for (const t of Object.values(s.threads)) {
        t.status = "completed";
        t.pendingRequestCount = 0;
      }
    });
    h.app.db.run("UPDATE deliveries SET next_attempt_at = 0");
    await h.app.dispatcher.runOnce();
    const calls = h.t3.read().calls;
    assert.equal(
      calls.filter((c) => c.argv[1] === "start").length,
      1,
      "never starts a second thread",
    );
    assert.ok(
      calls.filter((c) => c.argv[1] === "send").length >= 1,
      "resumes same thread via send",
    );

    // Verify lasso rect + page context + no text received by MCP agent
    const { result, data } = await tool(h, "manual_annotations", {
      sessionId,
      includePageImages: true,
    });

    assert.equal(data.annotations.length, 1);
    const ann2 = data.annotations[0];
    assert.equal(ann2.id, prompt2!.id);
    assert.equal(ann2.text, null);
    assert.deepEqual(ann2.rect, { x: 100, y: 1200, width: 400, height: 520 });
    assert.deepEqual(ann2.page, { fileKind: "NOTE", page: 0, width: 1404, height: 1872 });
    const imgs2 = result.content.filter((c: { type: string }) => c.type === "image");
    assert.equal(imgs2.length, 2, "lasso PNG + full page context PNG");

    // Verify one-tap resend from the same unaltered dedicated section note stays in the exact same thread!
    h.t3.write((s) => {
      for (const t of Object.values(s.threads)) t.status = "completed";
    });
    const resendSection = await reloaded.sendGesture("page");
    assert.equal(
      resendSection.outcome,
      "sent",
      "unaltered dedicated section note keeps one-tap Invia",
    );
    assert.equal(resendSection.prompt!.sessionId, sessionId, "section resend stays in same thread");
    assert.equal(resendSection.prompt!.documentId, documentId);
    assert.equal(resendSection.prompt!.sectionId, "total");
    await tool(h, "manual_annotations", { sessionId });

    // Agent publishes rev 2 resolving prompt2
    const src = await tool(h, "manual_list", { documentId });
    const [exp, tot] = src.data.source.sections;

    const upd = await tool(h, "manual_update", {
      documentId,
      baseRevision: 1,
      sections: [{ ...tot, body: "Totale 1.750 EUR spostato in cima." }, exp],
      resolves: [prompt2!.id],
      note: "Totale spostato in alto",
    });

    assert.equal(upd.data.status, "updated");
    assert.equal(upd.data.revision, 2);

    // Plugin polls and sees rev 2 on current section with previous rev 1 + ink + history intact
    await reloaded.refreshActivePage();
    await reloaded.pollOnce();
    const rev2Snap = reloaded.getSnapshot();
    assert.equal(rev2Snap.activeRevisionView?.revision, 2);
    assert.equal(rev2Snap.previousRevisionView?.revision, 1);
    assert.equal(rev2Snap.activePrompts.find((p) => p.id === prompt2!.id)?.status, "resolved");
    assert.ok(rev2Snap.cachedPromptImages[prompt2!.id], "sent ink image preserved locally");

    // Reopen fresh controller: poll caches BOTH rev 2 and previous rev 1 section PNGs
    const reopened = new ManualController(host, storage, api);
    await reopened.init();
    await reopened.refreshActivePage();
    await reopened.pollOnce();
    const reopenedSnap = reopened.getSnapshot();
    const rev2Total = reopenedSnap.activeRevisionView?.sections.find((s) => s.id === "total");
    const rev1Total = reopenedSnap.previousRevisionView?.sections.find((s) => s.id === "total");
    assert.ok(
      rev2Total && reopenedSnap.cachedSectionPngs[rev2Total.png],
      "latest rev 2 PNG cached",
    );
    assert.ok(
      rev1Total && reopenedSnap.cachedSectionPngs[rev1Total.png],
      "previous rev 1 PNG cached on reopen",
    );

    // Open rev 2 on a new note -> rev 1 note stays untouched!
    const r1Path = host.currentFilePath;

    const openedRev2 = await reopened.openSectionForAnnotation({
      documentId,
      revision: 2,
      sectionId: "total",
    });

    assert.notEqual(openedRev2.notePath, r1Path);
    assert.ok(existsSync(r1Path), "rev 1 note must never be overwritten or deleted");
    assert.ok(existsSync(openedRev2.notePath), "rev 2 note created separately");

    // Sync controller ref to reopened state for remaining tests
    controller = reopened;
  });

  it("sends a DOC page with composited ink strokes (no missing ink), cleans capture PNGs, and offloads ink JSON", async () => {
    host.currentFilePath = docFilePath;
    host.currentPage = 2;
    host.pageSize = { width: 702, height: 936 };
    host.docElements = [
      {
        uuid: "doc-s1",
        type: 0,
        numInPage: 1,
        thickness: 6,
        stroke: {
          penColor: 0x00,
          penType: 10,
          points: makeSdkAccessor([
            { x: 120, y: 240 },
            { x: 520, y: 240 },
          ]),
          flagDraw: makeSdkAccessor([true, true]),
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
    ];

    // Queue offline first to verify ink JSON is stored in outbox/*_ink.json instead of manual-state.json
    simulateOffline = true;
    const queuedDoc = await controller.sendGesture("page", { projectKey: "atlas" });
    assert.equal(queuedDoc.outcome, "queued_offline");
    assert.ok(queuedDoc.outboxItem?.inkRelPath, "ink payload stored in dedicated private file");
    assert.equal(queuedDoc.outboxItem?.inkJson, undefined, "ink payload not inlined in state");
    const stateText = readFileSync(join(storage.privateRoot, "state", "manual-state.json"), "utf8");
    assert.ok(
      !stateText.includes("android_px"),
      "heavy ink JSON must not accumulate inside manual-state.json",
    );

    // Temporary capture PNGs must be cleaned up immediately after capture
    const captureDir = join(storage.privateRoot, "capture");
    const leftoverCaptures = existsSync(captureDir) ? readdirSync(captureDir) : [];
    assert.deepEqual(leftoverCaptures, [], "no temporary capture PNGs left behind");

    // Now deliver and verify server received composited DOC ink pixels
    simulateOffline = false;
    await controller.flushOutbox(true);

    const sentPrompt = controller
      .getSnapshot()
      .activePrompts.find((p) => p.clientId === queuedDoc.outboxItem!.clientId);

    assert.ok(sentPrompt);

    const { result, data } = await tool(h, "manual_annotations", {
      sessionId: sentPrompt!.sessionId,
    });

    assert.equal(data.annotations.length, 1);
    assert.equal(data.annotations[0].page.fileKind, "DOC");
    assert.equal(data.annotations[0].page.page, 2);
    const imgBlock = result.content.find((c: { type: string }) => c.type === "image");
    assert.ok(imgBlock);
    const receivedPng = decodePng(Buffer.from(imgBlock.data, "base64"));
    // Pixel along our DOC stroke (300, 240) MUST be dark ink (not white)!
    const idx = (240 * receivedPng.width + 300) * 4;
    assert.ok(receivedPng.data[idx]! < 20, "server received composited DOC ink pixels");
  });

  it("refuses to guess DOC page size when getPageSize fails, blocks full-page send, and allows Lasso", async () => {
    host.currentFilePath = join(storage.externalStorageDir, "Document", "UnknownSize.pdf");
    host.currentPage = 0;
    host.pageSizeError = "native getPageSize failed";

    const blocked = await controller.sendGesture("page", { projectKey: "atlas" });
    assert.equal(blocked.outcome, "blocked_doc_ink");
    assert.equal(blocked.blockedDoc?.reason, "invalid_page_size");
    assert.equal(blocked.blockedDoc?.suggestLasso, true);

    // Lasso on the same DOC succeeds without guessing page width/height
    const lassoSent = await controller.sendGesture("lasso", { projectKey: "atlas" });
    host.pageSizeError = null;
    host.pageSize = { width: 1404, height: 1872 };
    assert.equal(lassoSent.outcome, "sent");
    assert.ok(lassoSent.prompt);

    const { data } = await tool(h, "manual_annotations", {
      sessionId: lassoSent.prompt!.sessionId,
    });

    assert.equal(data.annotations.length, 1);
    assert.equal(data.annotations[0].page.width, undefined, "must not invent guessed width");
    assert.equal(data.annotations[0].page.height, undefined, "must not invent guessed height");
  });

  it("blocks sends when active page changes between project pick and send, or mid-capture", async () => {
    const pageA = join(storage.externalStorageDir, "Note", "PageA.note");
    const pageB = join(storage.externalStorageDir, "Note", "PageB.note");
    host.currentFilePath = pageA;
    host.currentPage = 0;

    // 1. User opens project pick on PageA, then flips to PageB before picking project -> blocked!
    const pick = await controller.sendGesture("page");
    assert.equal(pick.outcome, "needs_project");
    host.currentFilePath = pageB;
    const mismatch = await controller.sendGesture("page", { projectKey: "locus" });
    assert.equal(mismatch.outcome, "error");
    assert.match(mismatch.message, /cambiata/i);
    assert.equal(controller.getSnapshot().outbox.length, 0);

    // 2. Page switches mid-capture (during generateNotePng) -> blocked, temp & outbox files cleaned!
    host.currentFilePath = pageA;
    host.currentPage = 0;
    host.onGenerateNotePng = () => {
      host.currentFilePath = pageB;
      host.currentPage = 1;
    };

    const midSwitch = await controller.sendGesture("page", { projectKey: "locus" });
    host.onGenerateNotePng = null;
    assert.equal(midSwitch.outcome, "error");
    assert.match(midSwitch.message, /cambiata durante l’acquisizione/i);
    assert.equal(controller.getSnapshot().outbox.length, 0);
    const captureDir = join(storage.privateRoot, "capture");
    assert.deepEqual(existsSync(captureDir) ? readdirSync(captureDir) : [], []);
  });

  it("serializes slow network poll/flush with concurrent gesture without duplicates or lost items", async () => {
    const slowNote = join(storage.externalStorageDir, "Note", "SlowNet.note");
    host.currentFilePath = slowNote;
    host.currentPage = 0;

    // Queue item 1 offline
    simulateOffline = true;
    const q1 = await controller.sendGesture("page", { projectKey: "locus" });
    assert.equal(q1.outcome, "queued_offline");
    simulateOffline = false;

    // Gate POST /v1/device/prompts to simulate a >6s slow network request
    let releaseGate!: () => void;
    slowPromptGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const postsBefore = promptPostCount;
    const promptGated = new Promise<void>((resolve) => {
      onPromptGated = resolve;
    });

    // Start pollOnce (flushes item 1, blocks on slow network)
    const p1 = controller.pollOnce();
    // Second overlapping poll tick while first is in flight
    const p2 = controller.pollOnce();
    // User triggers a second confirmed gesture while poll is still flushing item 1!
    const g2 = controller.sendGesture("page", { continueBinding: true });

    // Once item 1's POST is held at the gate, release it so everything completes in serialized order
    await promptGated;
    onPromptGated = null;
    releaseGate();
    slowPromptGate = null;

    const [, , g2Res] = await Promise.all([p1, p2, g2]);
    assert.equal(g2Res.outcome, "sent");
    assert.equal(controller.getSnapshot().outbox.length, 0);
    // Exactly 2 POSTs total (item 1 + item 2): zero duplicates, zero lost items!
    assert.equal(promptPostCount - postsBefore, 2);
  });

  it("uses unique keys for long section IDs and never reuses unknown or partial multi-page notes", async () => {
    const prefix = "s".repeat(50);
    const secA = `${prefix}_variant_one1`;
    const secB = `${prefix}_variant_two2`;

    const longBody = Array.from(
      { length: 42 },
      (_, i) => `- Punto ${i + 1}: contenuto lungo per multipagina`,
    ).join("\n");

    const pubLong = await tool(h, "manual_publish", {
      sessionId,
      title: "Sezioni Lunghe",
      sections: [
        { id: secA, title: "Variante Uno", body: longBody },
        { id: secB, title: "Variante Due", body: "Breve sezione B" },
      ],
    });

    const longDocId = pubLong.data.documentId;

    // 1. Place an UNKNOWN/UNBOUND file at the expected base note path for secB -> must NEVER be reused or overwritten!
    const uniqueDoc = makeUniqueFileToken(longDocId, "doc");
    const uniqueSecB = makeUniqueFileToken(secB, "section");
    const noteDir = join(storage.externalStorageDir, "Note", "Manual", uniqueDoc);
    mkdirSync(noteDir, { recursive: true });
    const foreignPath = join(noteDir, `${uniqueSecB}_r1.note`);
    writeFileSync(foreignPath, "FOREIGN_UNBOUND_NOTE_DO_NOT_REUSE", "utf8");

    const openedB = await controller.openSectionForAnnotation({
      documentId: longDocId,
      revision: 1,
      sectionId: secB,
    });

    assert.equal(openedB.reusedExisting, false);
    assert.notEqual(openedB.notePath, foreignPath, "must never reuse unknown unbound file");
    assert.equal(readFileSync(foreignPath, "utf8"), "FOREIGN_UNBOUND_NOTE_DO_NOT_REUSE");

    // 2. Simulate partial multi-page creation failure on secA (fails at insertNotePage page 1)
    host.failInsertNotePageAt = 1;
    await assert.rejects(
      () =>
        controller.openSectionForAnnotation({
          documentId: longDocId,
          revision: 1,
          sectionId: secA,
        }),
      /Impossibile inserire la pagina 2|Simulated insertNotePage failure/,
    );
    host.failInsertNotePageAt = null;

    // Next open of secA must NOT reuse the partial 1-page note left on disk; must create complete multi-page note
    const openedA = await controller.openSectionForAnnotation({
      documentId: longDocId,
      revision: 1,
      sectionId: secA,
    });

    assert.equal(openedA.reusedExisting, false);
    assert.ok(openedA.pageCount >= 2, "complete multi-page note created");
    assert.notEqual(openedA.notePath, openedB.notePath, "64-char section IDs never collide");

    // Reopening secA now reuses the verified multi-page note!
    const reopenedA = await controller.openSectionForAnnotation({
      documentId: longDocId,
      revision: 1,
      sectionId: secA,
    });

    assert.equal(reopenedA.reusedExisting, true);
    assert.equal(reopenedA.notePath, openedA.notePath);
    assert.equal(reopenedA.pageCount, openedA.pageCount);
  });

  it("re-pairing to a different device invalidates old account state while keeping outbox protected, and handles 401 revocation", async () => {
    // Queue an item offline under current deviceId
    host.currentFilePath = docFilePath;
    host.currentPage = 2;
    simulateOffline = true;
    const queued = await controller.sendGesture("page");
    assert.equal(queued.outcome, "queued_offline");
    const oldDeviceId = controller.getSnapshot().auth!.deviceId;
    const protectedOutboxImage = queued.outboxItem!.imageAbsPath;
    assert.ok(existsSync(protectedOutboxImage));
    simulateOffline = false;

    // Pair a brand new deviceId -> old outbox item MUST be blocked and NEVER transmitted,
    // AND old bindings/prompts/cached PNGs/active views MUST be invalidated!
    const { code } = h.app.store.createPairingCode();
    const newAuth = await controller.pairDevice(h.url, code, "Nomad Re-paired");
    assert.notEqual(newAuth.deviceId, oldDeviceId);

    await controller.flushOutbox(true);
    const snap = controller.getSnapshot();
    assert.equal(snap.outbox.length, 1);
    assert.equal(snap.outbox[0]!.state, "blocked_origin_mismatch");
    assert.ok(existsSync(protectedOutboxImage), "protected outbox image must remain intact");
    assert.equal(snap.activePrompts.length, 0, "old account prompts invalidated");
    assert.equal(
      Object.keys(snap.cachedSectionPngs).length,
      0,
      "old cached section PNGs invalidated",
    );
    assert.equal(
      Object.keys(snap.cachedPromptImages).length,
      0,
      "old cached prompt images invalidated",
    );
    assert.equal(snap.activeDocumentDetail, null, "old active document cleared");
    assert.equal(snap.activeRevisionView, null, "old active revision cleared");
    assert.equal(snap.activeSession, null, "old active session cleared");
    assert.equal(snap.activePage?.binding ?? null, null, "old page binding cleared");

    // Clean up blocked item
    await controller.dismissOutboxItem(snap.outbox[0]!.id);
    assert.equal(controller.getSnapshot().outbox.length, 0);

    // Revoke new device token -> sendGesture must pause, mark auth.revoked, and clearly instruct
    // in Italian to re-pair and re-send from the original sheet (old queue is never transferred).
    h.app.store.revokeCredential(newAuth.deviceId);
    const revokedAttempt = await controller.sendGesture("page", { projectKey: "atlas" });
    assert.equal(revokedAttempt.outcome, "auth_required");
    assert.match(revokedAttempt.message, /reinvia dal foglio originale/i);
    assert.match(revokedAttempt.message, /vecchia coda resta bloccata/i);
    assert.equal(controller.getSnapshot().auth?.revoked, true);
    assert.equal(controller.getSnapshot().outbox.length, 1);
    assert.equal(controller.getSnapshot().outbox[0]!.state, "auth_required");
    assert.match(
      controller.getSnapshot().outbox[0]!.lastError ?? "",
      /reinvia dal foglio originale/i,
    );

    // Re-pairing after 401 ALWAYS mints a new deviceId: old outbox item MUST stay blocked
    // (never auto-transferred to the new account) with clear Italian guidance!
    const { code: codeAfterRevoke } = h.app.store.createPairingCode();
    const repairedAuth = await controller.pairDevice(h.url, codeAfterRevoke, "Nomad After Revoke");
    assert.notEqual(repairedAuth.deviceId, newAuth.deviceId);
    const afterRepairSnap = controller.getSnapshot();
    assert.equal(afterRepairSnap.outbox.length, 1);
    assert.equal(afterRepairSnap.outbox[0]!.state, "blocked_origin_mismatch");
    assert.match(afterRepairSnap.outbox[0]!.lastError ?? "", /reinvia dal foglio originale/i);
    await controller.flushOutbox(true);
    assert.equal(
      controller.getSnapshot().outbox.length,
      1,
      "blocked item from revoked pairing must NEVER be transmitted to the new account",
    );
    await controller.dismissOutboxItem(afterRepairSnap.outbox[0]!.id);
    assert.equal(controller.getSnapshot().outbox.length, 0);
  });

  it("P1: protects free notebook insert at index 0, equal-page-count reorder, offline retry isolation, and altered section notes", async () => {
    // 1. Free notebook bound at page 0 to project A ("locus") with 1 page
    const freeBook = join(storage.externalStorageDir, "Note", "MultiProjectBook.note");
    host.currentFilePath = freeBook;
    host.currentPage = 0;
    host.noteTotalPagesByPath[freeBook] = 1;

    const firstPick = await controller.sendGesture("page");
    assert.equal(firstPick.outcome, "needs_project");
    assert.equal(controller.getSnapshot().pendingProjectPick?.reason, "unbound");

    const sentA = await controller.sendGesture("page", { projectKey: "locus" });
    assert.equal(sentA.outcome, "sent");
    const sessionA = sentA.prompt!.sessionId;
    const pageKeyA = controller.getSnapshot().activePage!.pageKey;
    assert.ok(pageKeyA && /^pk_[a-f0-9]{32}$/.test(pageKeyA));

    // 2. Insert a brand-new blank page at index 0 (old page 0 shifts to index 1, totalPages becomes 2).
    // Tapping Invia MUST NOT auto-send to A; user chooses project B ("atlas") and gets a fresh opaque pageKey
    // with ZERO 409 page_project_conflict!
    host.noteTotalPagesByPath[freeBook] = 2;
    const afterInsert = await controller.sendGesture("page");
    assert.equal(
      afterInsert.outcome,
      "needs_project",
      "must NOT auto-send to project A after insert at index 0",
    );
    assert.equal(controller.getSnapshot().pendingProjectPick?.reason, "structure_changed");
    assert.equal(controller.getSnapshot().pendingProjectPick?.existingBinding?.projectKey, "locus");

    const sentB = await controller.sendGesture("page", {
      projectKey: "atlas",
      expectedSlotKey: controller.getSnapshot().pendingProjectPick?.context.slotKey,
    });

    assert.equal(
      sentB.outcome,
      "sent",
      "choosing B on inserted page 0 must succeed without 409 page_project_conflict",
    );
    const sessionB = sentB.prompt!.sessionId;
    const pageKeyB = controller.getSnapshot().activePage!.pageKey;
    assert.notEqual(sessionB, sessionA, "project B must start its own session");
    assert.notEqual(pageKeyB, pageKeyA, "project B must use a brand-new opaque pageKey");

    // 3. Reorder at equal page count (totalPages remains 2): tapping Invia STILL prompts visibly!
    const afterReorder = await controller.sendGesture("page");
    assert.equal(
      afterReorder.outcome,
      "needs_project",
      "equal-page-count reorder must still confirm visibly",
    );
    assert.equal(controller.getSnapshot().pendingProjectPick?.reason, "confirm_free_page");
    assert.equal(controller.getSnapshot().pendingProjectPick?.existingBinding?.projectKey, "atlas");

    // Confirming "Continua nel progetto B" stays on sessionB with pageKeyB
    const continuedB = await controller.sendGesture("page", {
      continueBinding: true,
      expectedSlotKey: controller.getSnapshot().pendingProjectPick?.context.slotKey,
      expectedPageKey: pageKeyB!,
    });

    assert.equal(continuedB.outcome, "sent");
    assert.equal(continuedB.prompt!.sessionId, sessionB);

    // 3b. Simulate local binding eviction on freeBook page 0: missing binding must ask for project
    // and generate a fresh random pageKey (never reusing an old server-bound key / zero 409 conflict!)
    const stateFilePath = join(storage.privateRoot, "state", "manual-state.json");

    const persisted = JSON.parse(readFileSync(stateFilePath, "utf8")) as {
      bindings: Record<string, { pageKey: string }>;
    };

    const slotOfFreeBook0 = controller.getSnapshot().activePage!.slotKey;
    delete persisted.bindings[slotOfFreeBook0];
    writeFileSync(stateFilePath, JSON.stringify(persisted), "utf8");
    const afterEvictCtrl = new ManualController(host, storage, api);
    await afterEvictCtrl.init();
    const evictPick = await afterEvictCtrl.sendGesture("page");
    assert.equal(evictPick.outcome, "needs_project");
    assert.equal(afterEvictCtrl.getSnapshot().pendingProjectPick?.reason, "unbound");

    const evictSent = await afterEvictCtrl.sendGesture("page", {
      projectKey: "locus",
      expectedSlotKey: slotOfFreeBook0,
    });

    assert.equal(
      evictSent.outcome,
      "sent",
      "after eviction, picking another project must not hit 409",
    );
    assert.notEqual(afterEvictCtrl.getSnapshot().activePage?.pageKey, pageKeyB);
    assert.notEqual(afterEvictCtrl.getSnapshot().activePage?.pageKey, pageKeyA);
    controller = afterEvictCtrl;

    // 4. Unchanged offline retry ("retry invariato") binds its sessionId cleanly
    const retryNote = join(storage.externalStorageDir, "Note", "OfflineRetryUnchanged.note");
    host.currentFilePath = retryNote;
    host.currentPage = 0;
    host.noteTotalPagesByPath[retryNote] = 1;
    simulateOffline = true;
    const queuedUnchanged = await controller.sendGesture("page", { projectKey: "locus" });
    assert.equal(queuedUnchanged.outcome, "queued_offline");
    const unchangedPageKey = queuedUnchanged.outboxItem!.meta.target.pageKey;
    simulateOffline = false;
    await controller.flushOutbox(true);
    await controller.refreshActivePage();
    assert.equal(controller.getSnapshot().activePage?.pageKey, unchangedPageKey);
    assert.ok(
      controller.getSnapshot().activePage?.binding?.sessionId,
      "unchanged retry attaches sessionId",
    );

    // 5. Old offline retry MUST NOT re-bind slot 0 after user inserted a page and chose project B
    const raceBook = join(storage.externalStorageDir, "Note", "OfflineInsertRace.note");
    host.currentFilePath = raceBook;
    host.currentPage = 0;
    host.noteTotalPagesByPath[raceBook] = 1;
    simulateOffline = true;
    const queuedRaceA = await controller.sendGesture("page", { projectKey: "locus" });
    assert.equal(queuedRaceA.outcome, "queued_offline");
    const raceKeyA = queuedRaceA.outboxItem!.meta.target.pageKey;

    // While still offline, user inserts a page at index 0 and sends new page 0 to project B
    host.noteTotalPagesByPath[raceBook] = 2;
    const racePick = await controller.sendGesture("page");
    assert.equal(racePick.outcome, "needs_project");

    const queuedRaceB = await controller.sendGesture("page", {
      projectKey: "atlas",
      expectedSlotKey: controller.getSnapshot().pendingProjectPick?.context.slotKey,
    });

    assert.equal(queuedRaceB.outcome, "queued_offline");
    const raceKeyB = queuedRaceB.outboxItem!.meta.target.pageKey;
    assert.notEqual(raceKeyB, raceKeyA);

    // Reconnect & flush both items: A succeeds on A's session without clobbering slot 0 (which stays bound to B)!
    simulateOffline = false;
    await controller.flushOutbox(true);
    await controller.refreshActivePage();
    const raceBinding = controller.getSnapshot().activePage?.binding;
    assert.equal(
      raceBinding?.pageKey,
      raceKeyB,
      "old retry for A must not overwrite slot 0 binding for B",
    );
    assert.equal(raceBinding?.projectKey, "atlas");

    const promptRaceA = controller
      .getSnapshot()
      .activePrompts.find((p) => p.clientId === queuedRaceA.outboxItem!.clientId);

    const promptRaceB = controller
      .getSnapshot()
      .activePrompts.find((p) => p.clientId === queuedRaceB.outboxItem!.clientId);

    assert.ok(promptRaceA && promptRaceB);
    assert.notEqual(promptRaceA!.sessionId, promptRaceB!.sessionId);
    assert.equal(raceBinding?.sessionId, promptRaceB!.sessionId);

    // 6. Dedicated Manual section note: unaltered keeps one-tap & same thread; altered structure blocks auto-send
    const pubSec = await tool(h, "manual_publish", {
      sessionId: sessionA,
      title: "Piano Verifica Struttura",
      sections: [
        { id: "overview", title: "Panoramica", body: "Contenuto breve per verifica struttura." },
      ],
    });

    const secDocId = pubSec.data.documentId;

    const openedSec = await controller.openSectionForAnnotation({
      documentId: secDocId,
      revision: 1,
      sectionId: "overview",
    });

    assert.equal(openedSec.pageCount, 1);

    // Unaltered dedicated section note: one-tap Invia sends directly to sessionA!
    const oneTapSec = await controller.sendGesture("page");
    assert.equal(oneTapSec.outcome, "sent");
    assert.equal(oneTapSec.prompt!.sessionId, sessionA);

    // Alter section note structure (user inserts an extra page -> totalPages becomes 2 != 1):
    // one-tap MUST stop and require visible confirmation, and reopening must NOT reuse the altered note!
    host.noteTotalPagesByPath[openedSec.notePath] = 2;
    const alteredSec = await controller.sendGesture("page");
    assert.equal(alteredSec.outcome, "needs_project", "altered section note must not auto-send");
    assert.equal(controller.getSnapshot().pendingProjectPick?.reason, "structure_changed");
    assert.equal(controller.getSnapshot().pendingProjectPick?.existingBinding?.mode, "section");

    const reopenedFresh = await controller.openSectionForAnnotation({
      documentId: secDocId,
      revision: 1,
      sectionId: "overview",
    });

    assert.equal(reopenedFresh.reusedExisting, false, "altered section note must not be reused");
    assert.notEqual(reopenedFresh.notePath, openedSec.notePath);
  });

  it("surfaces real server held host_auth_required with computer t3-login / t3-check guidance", async () => {
    const { code } = h.app.store.createPairingCode();
    await controller.pairDevice(h.url, code, "Nomad T3 Auth Check");

    const authCheckNote = join(storage.externalStorageDir, "Note", "T3AuthHeld.note");
    host.currentFilePath = authCheckNote;
    host.currentPage = 0;

    h.t3.revokeAll();
    const sent = await controller.sendGesture("page", { projectKey: "locus" });
    assert.equal(sent.outcome, "sent");
    await h.app.dispatcher.runOnce();
    await controller.pollOnce();

    const p = controller.getSnapshot().activePrompts.find((x) => x.id === sent.prompt!.id);
    assert.equal(p?.status, "held");
    assert.equal(p?.reason, "host_auth_required");
    const desc = describePromptStatusIt(p!);
    assert.equal(desc.label, "Accesso T3 richiesto");
    assert.match(desc.detail, /t3-login/);
    assert.match(desc.detail, /t3-check/);
    assert.match(desc.detail, /nessun OAuth T3 sul tablet/i);
  });
});
