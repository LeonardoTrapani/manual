import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

// Real backend server & helpers (read-only import; backend code is never modified)
import { startHarness, tool, type Harness } from '../../test/helpers.ts';

import { ManualApiClient } from '../build/test-dist/core/apiClient.js';
import { ManualController } from '../build/test-dist/core/controller.js';
import { decodePng, makeSyntheticSketchPng, makeUnmarkedDocPagePng } from './pngCodec.ts';
import {
  FakeSupernoteHost,
  makeNodeMultipartBuilder,
  makeSdkAccessor,
  NodeNativeStorage,
} from './nodeAdapters.ts';

/**
 * Full reproducible end-to-end integration test against the real local Manual HTTP server
 * using synthetic data and fake T3 CLI:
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
describe('Manual plugin end-to-end against real local HTTP server', () => {
  let h: Harness;
  let tmpDir: string;
  let storage: NodeNativeStorage;
  let host: FakeSupernoteHost;
  let api: ManualApiClient;
  let controller: ManualController;
  let simulateOffline = false;

  let originalNotePath = '';
  let docFilePath = '';
  let sessionId = '';
  let documentId = '';
  let round1PromptId = '';

  before(async () => {
    h = await startHarness();
    tmpDir = mkdtempSync(join(tmpdir(), 'manual-plugin-e2e-'));
    storage = new NodeNativeStorage(join(tmpDir, 'files'), join(tmpDir, 'external'), {
      allowLoopbackHttp: true,
    });
    originalNotePath = join(storage.externalStorageDir, 'Note', 'LocusSketch.note');
    docFilePath = join(storage.externalStorageDir, 'Document', 'Brief.pdf');
    host = new FakeSupernoteHost(join(tmpDir, 'plugin'));
    host.notePngFactory = () => makeSyntheticSketchPng(702, 936);
    host.docPngFactory = () => makeUnmarkedDocPagePng(702, 936);
    host.lassoPngFactory = () => ({
      png: makeSyntheticSketchPng(400, 520),
      rect: { left: 100, top: 1200, right: 500, bottom: 1720 },
    });

    const guardedFetch = async (input: string, init?: RequestInit) => {
      if (simulateOffline) {
        throw new Error('ECONNREFUSED simulated offline');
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
  });

  after(async () => {
    await h.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('pairs with real /v1/pair and loads allowlisted projects without paths', async () => {
    const health = await controller.checkServerHealth(h.url);
    assert.equal(health.ok, true);

    const { code } = h.app.store.createPairingCode();
    const auth = await controller.pairDevice(h.url, code, 'Nomad E2E');
    assert.equal(auth.origin, h.url);
    assert.match(auth.deviceId, /^dev_/);
    assert.match(auth.token, /^mnl_dev_/);

    const snap = controller.getSnapshot();
    assert.deepEqual(snap.projects, [
      { key: 'locus', label: 'Locus' },
      { key: 'atlas', label: 'Atlas' },
    ]);
  });

  it('round 1: blank NOTE asks for project, saves note, sends PNG, and wakes a new thread', async () => {
    host.currentFilePath = originalNotePath;
    host.currentPage = 0;
    host.pageSize = { width: 1404, height: 1872 };

    // First tap on unbound blank page -> prompts for project from allowlist.
    const pick = await controller.sendGesture('page');
    assert.equal(pick.outcome, 'needs_project');
    assert.equal(pick.projects?.length, 2);

    // Choose allowlisted project "locus"
    host.callLog = [];
    const sent = await controller.sendGesture('page', { projectKey: 'locus' });
    assert.equal(sent.outcome, 'sent');
    assert.equal(sent.replayed, false);
    assert.ok(sent.prompt);
    round1PromptId = sent.prompt!.id;
    sessionId = sent.prompt!.sessionId;

    // Verify saveCurrentNote was called strictly BEFORE generateNotePng!
    const saveIdx = host.callLog.indexOf('saveCurrentNote');
    const pngIdx = host.callLog.indexOf('generateNotePng:0');
    assert.ok(saveIdx >= 0 && pngIdx > saveIdx, `expected saveCurrentNote before generateNotePng: ${host.callLog}`);

    // Dispatch wake-up to fake T3 and poll status
    await h.app.dispatcher.runOnce();
    await controller.pollOnce();
    const afterPoll = controller.getSnapshot();
    const p1 = afterPoll.activePrompts.find((p) => p.id === round1PromptId);
    assert.equal(p1?.status, 'delivered');

    // Agent reads image over MCP and verifies no text / no paths leaked
    const { result, data } = await tool(h, 'manual_annotations', { sessionId, includePageImages: true });
    assert.equal(data.annotations.length, 1);
    const ann = data.annotations[0];
    assert.equal(ann.id, round1PromptId);
    assert.equal(ann.text, null, 'no text recognition sent');
    assert.equal(ann.target, null, 'blank page prompt has no document target yet');
    assert.match(afterPoll.activePage!.pageKey, /^pk_[a-f0-9]{32}$/);
    assert.ok(!JSON.stringify(ann).includes('LocusSketch'), 'local note path must never be transmitted');
    const images = result.content.filter((c: { type: string }) => c.type === 'image');
    assert.equal(images.length, 1);

    // Repeat send on the same bound blank page skips project picker and reuses the same session
    h.t3.write((s) => {
      for (const t of Object.values(s.threads)) t.status = 'completed';
    });
    const followUpBlank = await controller.sendGesture('page');
    assert.equal(followUpBlank.outcome, 'sent');
    assert.equal(followUpBlank.prompt!.sessionId, sessionId);
    // Mark that follow-up seen so it doesn't interfere with round 2 assertions
    await tool(h, 'manual_annotations', { sessionId });

    // Agent publishes rev 1 with a tall section (so multi-page tiling triggers!) and a Total section
    const longLines = Array.from({ length: 42 }, (_, i) => `- Riga spesa ${i + 1}: voce dettagliata di esempio per superare 1872 px`).join('\n');
    const pub = await tool(h, 'manual_publish', {
      sessionId,
      title: 'Locus — schermata spese',
      resolves: [round1PromptId],
      sections: [
        { id: 'expenses', title: 'Elenco spese lungo', body: `${longLines}\n\n![Schizzo originale](annotation:${round1PromptId})` },
        { id: 'total', title: 'Totale', body: 'Footer fisso con Totale 1.750 EUR.' },
      ],
    });
    documentId = pub.data.documentId;
    assert.equal(pub.data.revision, 1);
  });

  it('polls rev 1, slices tall section into multi-page annotatable .note without touching originals', async () => {
    // Write a sentinel file at originalNotePath so we can prove it is never overwritten
    await host.makeDir(join(storage.externalStorageDir, 'Note'));
    writeFileSync(originalNotePath, 'USER_ORIGINAL_NOTE_DO_NOT_TOUCH', { flag: 'w' });

    await controller.pollOnce();
    const snap = controller.getSnapshot();
    assert.equal(snap.documents.length, 1);
    assert.equal(snap.activeRevisionView?.revision, 1);
    assert.equal(snap.activePrompts.find((p) => p.id === round1PromptId)?.status, 'resolved');

    // Open tall section -> must slice into >= 2 Nomad portrait template pages (1404x1872)
    const openedTall = await controller.openSectionForAnnotation({
      documentId,
      revision: 1,
      sectionId: 'expenses',
    });
    assert.equal(openedTall.reusedExisting, false);
    assert.ok(openedTall.pageCount >= 2, `tall section should slice into >= 2 pages, got ${openedTall.pageCount}`);
    assert.ok(openedTall.notePath.includes('/Note/Manual/'));
    assert.equal(readFileSync(originalNotePath, 'utf8'), 'USER_ORIGINAL_NOTE_DO_NOT_TOUCH');

    // Verify template tiles are exact 1404x1872 PNGs
    const createdRec = host.createdNotes.find((n) => n.notePath === openedTall.notePath);
    assert.ok(createdRec && createdRec.pages.length === openedTall.pageCount);
    for (const tilePath of createdRec!.pages) {
      const tileImg = decodePng(readFileSync(tilePath));
      assert.equal(tileImg.width, 1404);
      assert.equal(tileImg.height, 1872);
    }

    // Open Total section for round 2 annotation
    const openedTotal = await controller.openSectionForAnnotation({
      documentId,
      revision: 1,
      sectionId: 'total',
    });
    assert.equal(openedTotal.pageCount, 1);
    assert.equal(host.currentFilePath, openedTotal.notePath);
    assert.equal(host.currentPage, 0);
  });

  it('round 2: lasso on Total handles offline queue, idempotent retry, and receives rev 2 while preserving rev 1', async () => {
    h.t3.write((s) => {
      for (const t of Object.values(s.threads)) t.status = 'completed';
    });

    // Simulate network outage during explicit lasso send gesture
    simulateOffline = true;
    const queued = await controller.sendGesture('lasso');
    assert.equal(queued.outcome, 'queued_offline');
    assert.ok(queued.outboxItem);
    const savedClientId = queued.outboxItem!.clientId;
    assert.equal(controller.getSnapshot().outbox.length, 1);

    // Reload a fresh controller instance from private disk to prove outbox persistence survives restart!
    const reloaded = new ManualController(host, storage, api);
    await reloaded.init();
    assert.equal(reloaded.getSnapshot().outbox.length, 1);
    assert.equal(reloaded.getSnapshot().outbox[0]!.clientId, savedClientId);

    const savedOutboxItem = reloaded.getSnapshot().outbox[0]!;
    const savedImageBackup = join(tmpDir, 'replay-check-img.png');
    const savedPageBackup = join(tmpDir, 'replay-check-page.png');
    writeFileSync(savedImageBackup, readFileSync(savedOutboxItem.imageAbsPath));
    if (savedOutboxItem.pageAbsPath) {
      writeFileSync(savedPageBackup, readFileSync(savedOutboxItem.pageAbsPath));
    }

    // Put thread in waiting/needs_input BEFORE flushing round 2 so we also verify needs_input hold!
    h.t3.write((s) => {
      for (const t of Object.values(s.threads)) {
        t.status = 'waiting';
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
    const prompt2 = reloaded
      .getSnapshot()
      .activePrompts.find((p) => p.clientId === savedClientId);
    assert.ok(prompt2, 'prompt2 delivered from persisted outbox');
    assert.equal(prompt2!.sessionId, sessionId);
    assert.equal(prompt2!.documentId, documentId);
    assert.equal(prompt2!.revision, 1);
    assert.equal(prompt2!.sectionId, 'total');

    await h.app.dispatcher.runOnce();
    await reloaded.pollOnce();
    const heldPrompt = reloaded.getSnapshot().activePrompts.find((p) => p.id === prompt2!.id);
    assert.equal(heldPrompt?.status, 'held');
    assert.equal(heldPrompt?.reason, 'needs_input');

    // Once user answers in T3, dispatcher delivers automatically on the same thread
    h.t3.write((s) => {
      for (const t of Object.values(s.threads)) {
        t.status = 'completed';
        t.pendingRequestCount = 0;
      }
    });
    h.app.db.run('UPDATE deliveries SET next_attempt_at = 0');
    await h.app.dispatcher.runOnce();
    const calls = h.t3.read().calls;
    assert.equal(calls.filter((c) => c.argv[1] === 'start').length, 1, 'never starts a second thread');
    assert.ok(calls.filter((c) => c.argv[1] === 'send').length >= 1, 'resumes same thread via send');

    // Verify lasso rect + page context + no text received by MCP agent
    const { result, data } = await tool(h, 'manual_annotations', { sessionId, includePageImages: true });
    assert.equal(data.annotations.length, 1);
    const ann2 = data.annotations[0];
    assert.equal(ann2.id, prompt2!.id);
    assert.equal(ann2.text, null);
    assert.deepEqual(ann2.rect, { x: 100, y: 1200, width: 400, height: 520 });
    assert.deepEqual(ann2.page, { fileKind: 'NOTE', page: 0, width: 1404, height: 1872 });
    const imgs2 = result.content.filter((c: { type: string }) => c.type === 'image');
    assert.equal(imgs2.length, 2, 'lasso PNG + full page context PNG');

    // Agent publishes rev 2 resolving prompt2
    const src = await tool(h, 'manual_list', { documentId });
    const [exp, tot] = src.data.source.sections;
    const upd = await tool(h, 'manual_update', {
      documentId,
      baseRevision: 1,
      sections: [
        { ...tot, body: 'Totale 1.750 EUR spostato in cima.' },
        exp,
      ],
      resolves: [prompt2!.id],
      note: 'Totale spostato in alto',
    });
    assert.equal(upd.data.status, 'updated');
    assert.equal(upd.data.revision, 2);

    // Plugin polls and sees rev 2 on current section with previous rev 1 + ink + history intact
    await reloaded.refreshActivePage();
    await reloaded.pollOnce();
    const rev2Snap = reloaded.getSnapshot();
    assert.equal(rev2Snap.activeRevisionView?.revision, 2);
    assert.equal(rev2Snap.previousRevisionView?.revision, 1);
    assert.equal(rev2Snap.activePrompts.find((p) => p.id === prompt2!.id)?.status, 'resolved');
    assert.ok(rev2Snap.cachedPromptImages[prompt2!.id], 'sent ink image preserved locally');

    // Open rev 2 on a new note -> rev 1 note stays untouched!
    const r1Path = host.currentFilePath;
    const openedRev2 = await reloaded.openSectionForAnnotation({
      documentId,
      revision: 2,
      sectionId: 'total',
    });
    assert.notEqual(openedRev2.notePath, r1Path);
    assert.ok(existsSync(r1Path), 'rev 1 note must never be overwritten or deleted');
    assert.ok(existsSync(openedRev2.notePath), 'rev 2 note created separately');

    // Sync controller ref to reloaded state for remaining tests
    controller = reloaded;
  });

  it('sends a DOC page with composited ink strokes (no missing ink) to the real server', async () => {
    host.currentFilePath = docFilePath;
    host.currentPage = 2;
    host.pageSize = { width: 702, height: 936 };
    host.docElements = [
      {
        uuid: 'doc-s1',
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

    const res = await controller.sendGesture('page', { projectKey: 'atlas' });
    assert.equal(res.outcome, 'sent');
    assert.ok(res.prompt);

    const { result, data } = await tool(h, 'manual_annotations', { sessionId: res.prompt!.sessionId });
    assert.equal(data.annotations.length, 1);
    assert.equal(data.annotations[0].page.fileKind, 'DOC');
    assert.equal(data.annotations[0].page.page, 2);
    const imgBlock = result.content.find((c: { type: string }) => c.type === 'image');
    assert.ok(imgBlock);
    const receivedPng = decodePng(Buffer.from(imgBlock.data, 'base64'));
    // Pixel along our DOC stroke (300, 240) MUST be dark ink (not white)!
    const idx = (240 * receivedPng.width + 300) * 4;
    assert.ok(receivedPng.data[idx]! < 20, 'server received composited DOC ink pixels');
  });

  it('never retransmits queued outbox items to a different device/origin and handles 401 revocation', async () => {
    // Queue an item offline under current deviceId
    simulateOffline = true;
    const queued = await controller.sendGesture('page');
    assert.equal(queued.outcome, 'queued_offline');
    const oldDeviceId = controller.getSnapshot().auth!.deviceId;
    simulateOffline = false;

    // Pair a brand new deviceId -> old outbox item MUST be blocked and NEVER transmitted!
    const { code } = h.app.store.createPairingCode();
    const newAuth = await controller.pairDevice(h.url, code, 'Nomad Re-paired');
    assert.notEqual(newAuth.deviceId, oldDeviceId);

    await controller.flushOutbox(true);
    const snap = controller.getSnapshot();
    assert.equal(snap.outbox.length, 1);
    assert.equal(snap.outbox[0]!.state, 'blocked_origin_mismatch');

    // Clean up blocked item
    await controller.dismissOutboxItem(snap.outbox[0]!.id);
    assert.equal(controller.getSnapshot().outbox.length, 0);

    // Revoke new device token -> sendGesture must pause & mark auth.revoked
    h.app.store.revokeCredential(newAuth.deviceId);
    const revokedAttempt = await controller.sendGesture('page');
    assert.equal(revokedAttempt.outcome, 'auth_required');
    assert.equal(controller.getSnapshot().auth?.revoked, true);
  });
});
