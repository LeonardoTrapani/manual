import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer, Match, Path, type Scope, Stream } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Str from "effect/String";

import { streamPdf, type PdfPageSpec } from "../../../src/files/pdf.ts";
import { SupernoteDevice } from "../src/device.ts";
import { loadHandwritingFixture, scaleHandwritingSheet } from "../src/fixtures.ts";
import { markSidecarPathFor } from "../src/marks.ts";
import { NetworkController } from "../src/network.ts";
import { PdfError, sha256Hex } from "../src/pdf.ts";
import { createBlankRgba, decodePng, encodePng } from "../src/png.ts";
import type { Rect, RgbaImage } from "../src/types.ts";

const platform = Layer.mergeAll(
  NodeServices.layer,
  NodeHttpServer.layerTest,
  FetchHttpClient.layer,
);

type TestEnv = Layer.Success<typeof platform> | Scope.Scope;

const runTest = <A, E>(eff: Effect.Effect<A, E, TestEnv>) =>
  eff.pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise);

function fillRectRgba(img: RgbaImage, rect: Rect, gray: number): RgbaImage {
  const left = Math.max(0, Math.min(img.width, Math.round(rect.left)));
  const top = Math.max(0, Math.min(img.height, Math.round(rect.top)));
  const right = Math.max(left, Math.min(img.width, Math.round(rect.right)));
  const bottom = Math.max(top, Math.min(img.height, Math.round(rect.bottom)));

  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const idx = (y * img.width + x) * 4;
      img.data[idx] = gray;
      img.data[idx + 1] = gray;
      img.data[idx + 2] = gray;
      img.data[idx + 3] = 255;
    }
  }

  return img;
}

function countDarkPixelsInRect(pngBytes: Uint8Array, rect?: Rect): number {
  const img = decodePng(pngBytes);
  const left = rect === undefined ? 0 : Math.max(0, Math.round(rect.left));
  const top = rect === undefined ? 0 : Math.max(0, Math.round(rect.top));
  const right = rect === undefined ? img.width : Math.min(img.width, Math.round(rect.right));
  const bottom = rect === undefined ? img.height : Math.min(img.height, Math.round(rect.bottom));
  let dark = 0;

  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const idx = (y * img.width + x) * 4;

      if (
        (img.data[idx] ?? 255) < 64 &&
        (img.data[idx + 1] ?? 255) < 64 &&
        (img.data[idx + 2] ?? 255) < 64
      ) {
        dark += 1;
      }
    }
  }

  return dark;
}

function buildStreamPdfBytes(
  title: string,
  pages: ReadonlyArray<PdfPageSpec>,
): Effect.Effect<Uint8Array, PdfError> {
  const readable = streamPdf(
    {
      title,
      subject: "Simulator test PDF",
      keywords: "sim-test",
      createdAtMs: 1_700_000_000_000,
    },
    new ReadableStream<PdfPageSpec>({
      start(controller) {
        for (const page of pages) {
          controller.enqueue(page);
        }

        controller.close();
      },
    }),
  );

  return Stream.fromReadableStream({
    evaluate: () => readable,
    onError: (cause) => PdfError.make({ message: String(cause) }),
  }).pipe(
    Stream.runFold(
      (): Array<Uint8Array> => [],
      (acc, chunk) => {
        acc.push(chunk);

        return acc;
      },
    ),
    Effect.map((chunks) => new Uint8Array(Buffer.concat(chunks))),
  );
}

function makeThreePageTestPdf(): Effect.Effect<Uint8Array, PdfError> {
  // Page 0: exact 3:4 Nomad page (1404x1872) with a dark square in the top-left quadrant.
  const page0 = fillRectRgba(
    createBlankRgba(1404, 1872, 255),
    { left: 120, top: 160, right: 480, bottom: 520 },
    16,
  );

  // Page 1: landscape 4:3 page (1404x1053) with a dark square in the bottom-right quadrant.
  const page1 = fillRectRgba(
    createBlankRgba(1404, 1053, 255),
    { left: 900, top: 600, right: 1260, bottom: 920 },
    16,
  );

  // Page 2: captioned page with visible Helvetica heading, text, rule, border, and embedded PNG.
  const page2Thumb = fillRectRgba(
    createBlankRgba(400, 300, 255),
    { left: 50, top: 50, right: 350, bottom: 250 },
    32,
  );

  return buildStreamPdfBytes("Whole-plan review test", [
    { kind: "image", png: encodePng(page0) },
    { kind: "image", png: encodePng(page1) },
    {
      kind: "captioned",
      png: encodePng(page2Thumb),
      heading: "Section 3: Rollout verification",
      lines: ["Ensure the rendered PDF page contains real text and vector geometry."],
    },
  ]);
}

const readFileBytes = (filePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.stream(filePath).pipe(
      Stream.runFold(
        (): Array<Uint8Array> => [],
        (acc, chunk) => {
          acc.push(chunk);

          return acc;
        },
      ),
      Effect.map((chunks) => new Uint8Array(Buffer.concat(chunks))),
    );
  });

const startFaultTestServer = Effect.gen(function* () {
  const server = yield* HttpServer.HttpServer;
  const received: Array<{ readonly method: string; readonly pathname: string }> = [];

  const handler = Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const pathname = Str.startsWith("http")(req.url) ? new URL(req.url).pathname : req.url;
    received.push({ method: req.method, pathname });

    if (pathname === "/health") {
      return HttpServerResponse.text('{"ok":true}', {
        status: 200,
        contentType: "application/json",
      });
    }

    if (Str.startsWith("/v1/device/reviews")(pathname)) {
      return HttpServerResponse.text('{"accepted":true}', {
        status: 202,
        contentType: "application/json",
      });
    }

    return HttpServerResponse.text('{"error":"not_found"}', {
      status: 404,
      contentType: "application/json",
    });
  });

  yield* server.serve(handler);

  const baseUrl = Match.value(server.address).pipe(
    Match.tags({
      InetAddressV4: (addr) => `http://127.0.0.1:${addr.port}`,
      InetAddressV6: (addr) => `http://127.0.0.1:${addr.port}`,
    }),
    Match.orElse(() => "http://127.0.0.1:0"),
  );

  return { baseUrl, received };
});

describe("SupernoteDevice real PDF, marks, erasing, buttons, and network faults", () => {
  it("opens real streamPdf bytes as DOC, reports fitted page sizes, turns pages, renders real content, and fails loudly on bad PDFs", () =>
    runTest(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const pdfBytes = yield* makeThreePageTestPdf();

        const nomad = yield* SupernoteDevice.make({ name: "Nomad", deviceType: 4 });
        const pdfPath = yield* nomad.writeExternalFile("Document/Manual/plan v1.pdf", pdfBytes);
        const sn = yield* nomad.core.createSnPluginLibModule();

        // Open via PluginFileAPI.openFile and verify current file/page + total pages
        const openRes = yield* Effect.promise(() => sn.PluginFileAPI.openFile(pdfPath, 0));
        assert.equal(openRes.success, true);

        const curPath = yield* Effect.promise(() => sn.PluginCommAPI.getCurrentFilePath());
        const curPage = yield* Effect.promise(() => sn.PluginCommAPI.getCurrentPageNum());
        const totalPages = yield* Effect.promise(() => sn.PluginDocAPI.getCurrentTotalPages());
        assert.equal(curPath.result, pdfPath);
        assert.equal(curPage.result, 0);
        assert.equal(totalPages.result, 3);

        // User page turning
        const pageAfterNext = yield* nomad.nextPage();
        assert.equal(pageAfterNext, 1);

        const pageNumAfterNext = yield* Effect.promise(() => sn.PluginCommAPI.getCurrentPageNum());
        assert.equal(pageNumAfterNext.result, 1);

        const pageAfterGoTo = yield* nomad.goToPage(2);
        assert.equal(pageAfterGoTo, 2);

        const pageNumAfterGoTo = yield* Effect.promise(() => sn.PluginCommAPI.getCurrentPageNum());
        assert.equal(pageNumAfterGoTo.result, 2);

        const pageAfterPrev = yield* nomad.previousPage();
        assert.equal(pageAfterPrev, 1);

        // Out-of-range page turn fails loudly
        const badTurn = yield* nomad.goToPage(3).pipe(Effect.flip);
        assert.ok(Str.includes("out of range")(badTurn.message));

        // openFile with page -1 restores last viewed page (1)
        const reopenRes = yield* Effect.promise(() => sn.PluginFileAPI.openFile(pdfPath, -1));
        assert.equal(reopenRes.success, true);

        const pageNumAfterReopen = yield* Effect.promise(() =>
          sn.PluginCommAPI.getCurrentPageNum(),
        );

        assert.equal(pageNumAfterReopen.result, 1);

        // Page sizes fitted to Nomad screen (1404x1872)
        const size0 = yield* Effect.promise(() => sn.PluginFileAPI.getPageSize(pdfPath, 0));
        const size1 = yield* Effect.promise(() => sn.PluginFileAPI.getPageSize(pdfPath, 1));
        assert.deepEqual(size0.result, { width: 1404, height: 1872 });
        assert.deepEqual(size1.result, { width: 1404, height: 1053 });

        // Manta (deviceType 5, 1920x2560) fits the exact same 3:4 page to full 1920x2560
        const manta = yield* SupernoteDevice.make({ name: "Manta", deviceType: 5 });
        const mantaPdf = yield* manta.writeExternalFile("Document/Manual/plan v1.pdf", pdfBytes);
        const mantaSn = yield* manta.core.createSnPluginLibModule();

        const mantaSize0 = yield* Effect.promise(() =>
          mantaSn.PluginFileAPI.getPageSize(mantaPdf, 0),
        );

        const mantaSize1 = yield* Effect.promise(() =>
          mantaSn.PluginFileAPI.getPageSize(mantaPdf, 1),
        );

        assert.deepEqual(mantaSize0.result, { width: 1920, height: 2560 });
        assert.deepEqual(mantaSize1.result, { width: 1920, height: 1440 });

        // Render any page of the open PDF at requested size and confirm real PDF content pixels
        const out0 = path.join(nomad.storage.privateRoot, "capture/p0.png");
        const out1 = path.join(nomad.storage.privateRoot, "capture/p1.png");
        const out2 = path.join(nomad.storage.privateRoot, "capture/p2.png");

        const gen0 = yield* Effect.promise(() =>
          sn.PluginDocAPI.generateCurrentDocImage(0, out0, { width: 702, height: 936 }, 0),
        );

        const gen1 = yield* Effect.promise(() =>
          sn.PluginDocAPI.generateCurrentDocImage(1, out1, { width: 702, height: 526 }, 0),
        );

        const gen2 = yield* Effect.promise(() =>
          sn.PluginDocAPI.generateCurrentDocImage(2, out2, { width: 702, height: 936 }, 0),
        );

        assert.equal(gen0.success, true);
        assert.equal(gen1.success, true);
        assert.equal(gen2.success, true);

        const p0Bytes = yield* readFileBytes(out0);
        const p1Bytes = yield* readFileBytes(out1);
        const p2Bytes = yield* readFileBytes(out2);

        assert.equal(decodePng(p0Bytes).width, 702);
        assert.equal(decodePng(p0Bytes).height, 936);

        // Page 0 dark square is in top-left (60..240, 80..260 at half scale), NOT bottom-right.
        assert.ok(
          countDarkPixelsInRect(p0Bytes, { left: 60, top: 80, right: 240, bottom: 260 }) > 20_000,
          "page 0 should draw top-left dark block from PDF content",
        );

        assert.equal(
          countDarkPixelsInRect(p0Bytes, { left: 450, top: 600, right: 680, bottom: 900 }),
          0,
          "page 0 bottom-right should stay white",
        );

        // Page 1 dark square is in bottom-right (450..630, 300..460 at half scale), NOT top-left.
        assert.ok(
          countDarkPixelsInRect(p1Bytes, { left: 450, top: 300, right: 630, bottom: 460 }) > 20_000,
          "page 1 should draw bottom-right dark block from PDF content",
        );

        assert.equal(
          countDarkPixelsInRect(p1Bytes, { left: 20, top: 20, right: 200, bottom: 200 }),
          0,
          "page 1 top-left should stay white",
        );

        // Page 2 captioned page draws real text + embedded image
        assert.ok(
          countDarkPixelsInRect(p2Bytes) > 5_000,
          "page 2 captioned PDF should draw visible content",
        );

        // Corrupt / unparseable PDF fails loudly — never draws a placeholder
        const corruptPdf = yield* nomad.writeExternalFile(
          "Document/Manual/corrupt.pdf",
          new TextEncoder().encode("%PDF-1.7\nthis is truncated garbage without xref\n"),
        );

        const openCorrupt = yield* Effect.promise(() => sn.PluginFileAPI.openFile(corruptPdf, 0));
        assert.equal(openCorrupt.success, false);

        nomad.open(corruptPdf, 0);
        const corruptTotal = yield* Effect.promise(() => sn.PluginDocAPI.getCurrentTotalPages());
        assert.equal(corruptTotal.success, false);

        const corruptImgPath = path.join(nomad.storage.privateRoot, "capture/corrupt.png");

        const corruptGen = yield* Effect.promise(() =>
          sn.PluginDocAPI.generateCurrentDocImage(
            0,
            corruptImgPath,
            { width: 400, height: 400 },
            0,
          ),
        );

        assert.equal(corruptGen.success, false);

        const corruptRenderErr = yield* nomad.renderPagePng(corruptPdf, 0).pipe(Effect.flip);
        assert.ok(corruptRenderErr.message.length > 0);
      }),
    ));

  it("stores PDF pen marks in a separate .mark sidecar surviving restarts without altering PDF bytes", () =>
    runTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "sim-pdf-restart-" });
        const pdfBytes = yield* makeThreePageTestPdf();
        const expectedSha = yield* sha256Hex(pdfBytes);

        const device1 = yield* SupernoteDevice.make({ name: "Nomad", rootDir });
        const pdfPath = yield* device1.writeExternalFile("Document/Manual/plan.pdf", pdfBytes);
        const initialSha = yield* device1.sha256(pdfPath);
        const sidecarBefore = yield* fs.exists(markSidecarPathFor(pdfPath));
        assert.equal(initialSha, expectedSha);
        assert.equal(sidecarBefore, false);

        device1.open(pdfPath, 0);

        yield* device1.writeOn(0, [
          {
            id: "margin-note",
            points: [
              { x: 900, y: 200, pressure: 0.7 },
              { x: 1100, y: 200, pressure: 0.7 },
            ],
          },
        ]);

        yield* device1.writeOn(2, [
          {
            id: "page2-check",
            points: [
              { x: 200, y: 400, pressure: 0.6 },
              { x: 320, y: 480, pressure: 0.6 },
            ],
          },
        ]);

        // Sidecar exists, PDF bytes are untouched
        const sidecarAfter = yield* fs.exists(markSidecarPathFor(pdfPath));
        const shaAfterMarks = yield* device1.sha256(pdfPath);
        assert.equal(sidecarAfter, true);
        assert.equal(shaAfterMarks, expectedSha);

        // Plugin restart (clears in-memory mark & PDF caches)
        yield* device1.start();
        yield* device1.restart();
        const sn1 = yield* device1.core.createSnPluginLibModule();

        const marksAfterRestart = yield* Effect.promise(() =>
          sn1.PluginFileAPI.getMarkPages(pdfPath),
        );

        const countAfterRestart = yield* Effect.promise(() =>
          sn1.PluginFileAPI.getElementCounts(pdfPath, 0),
        );

        assert.deepEqual(marksAfterRestart.result, [0, 2]);
        assert.equal(countAfterRestart.result, 1);

        // Full device reboot (brand-new SupernoteDevice instance over the same rootDir)
        const device2 = yield* SupernoteDevice.make({ name: "Nomad", rootDir });
        const sn2 = yield* device2.core.createSnPluginLibModule();
        const shaAfterReboot = yield* device2.sha256(pdfPath);

        const marksAfterReboot = yield* Effect.promise(() =>
          sn2.PluginFileAPI.getMarkPages(pdfPath),
        );

        assert.equal(shaAfterReboot, expectedSha);
        assert.deepEqual(marksAfterReboot.result, [0, 2]);

        const elsAfterReboot = yield* Effect.promise(() =>
          sn2.PluginFileAPI.getElements(0, pdfPath),
        );

        assert.equal(elsAfterReboot.success, true);
        assert.equal(elsAfterReboot.result?.length, 1);
        assert.equal(elsAfterReboot.result?.[0]?.uuid, "margin-note");
      }),
    ));

  it("supports whole-stroke, partial-stroke, and full-page erasing across all three representations and the getMarkPages setting", () =>
    runTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "sim-erase-" });
        const pdfBytes = yield* makeThreePageTestPdf();

        const device = yield* SupernoteDevice.make({
          name: "Nomad",
          rootDir,
          markPagesListsErasedPages: false,
        });

        const pdfPath = yield* device.writeExternalFile("Document/Manual/erase.pdf", pdfBytes);
        const beforeSha = yield* device.sha256(pdfPath);
        device.open(pdfPath, 0);

        // Page 0: three strokes for whole-stroke + partial-stroke erasing
        yield* device.writeOn(0, [
          {
            id: "s-trail",
            points: [
              { x: 600, y: 200 },
              { x: 800, y: 200 },
            ],
          },
          {
            id: "s-flag",
            points: [
              { x: 600, y: 300 },
              { x: 800, y: 300 },
            ],
          },
          {
            id: "s-part",
            points: [
              { x: 600, y: 400 },
              { x: 650, y: 400 },
              { x: 700, y: 400 },
              { x: 750, y: 400 },
              { x: 800, y: 400 },
            ],
          },
        ]);

        // Erase s-trail via eraser_trail, s-flag via flag_draw, and middle of s-part via range + rect
        yield* device.eraseStroke(0, "s-trail", { mode: "eraser_trail" });
        yield* device.eraseStroke(0, "s-flag", { mode: "flag_draw" });
        yield* device.eraseStrokePart(0, "s-part", { startPoint: 1, endPoint: 3 });

        yield* device.eraseStrokePart(0, "s-part", {
          rect: { left: 790, top: 390, right: 810, bottom: 410 },
        });

        const sn = yield* device.core.createSnPluginLibModule();
        const els0 = yield* Effect.promise(() => sn.PluginFileAPI.getElements(0, pdfPath));
        const count0 = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, 0));
        assert.equal(els0.success, true);
        // 3 original strokes + 1 eraser trail element = 4
        assert.equal(els0.result?.length, 4);
        assert.equal(count0.result, 4);

        const eraserEl = els0.result?.[3];
        assert.ok(eraserEl !== undefined && eraserEl.stroke !== undefined);
        const eraserStroke = eraserEl.stroke;
        const eraserSize = yield* Effect.promise(() => eraserStroke.eraseLineTrailNums.size());

        const eraserNums = yield* Effect.promise(() =>
          eraserStroke.eraseLineTrailNums.getRange(0, 1),
        );

        assert.equal(eraserSize, 1);
        assert.deepEqual(eraserNums, [1]);

        const flagEl = els0.result?.[1];
        assert.ok(flagEl !== undefined && flagEl.stroke !== undefined);
        const flagStroke = flagEl.stroke;
        const flagsAllFalse = yield* Effect.promise(() => flagStroke.flagDraw.getRange(0, 2));
        assert.deepEqual(flagsAllFalse, [false, false]);

        const partEl = els0.result?.[2];
        assert.ok(partEl !== undefined && partEl.stroke !== undefined);
        const partStroke = partEl.stroke;
        const partialFlags = yield* Effect.promise(() => partStroke.flagDraw.getRange(0, 5));
        assert.deepEqual(partialFlags, [true, false, false, true, false]);

        // Page 1: erase whole page via eraser_trail; Page 2: erase whole page via remove
        yield* device.writeOn(1, [
          {
            id: "p1-only",
            points: [
              { x: 100, y: 100 },
              { x: 300, y: 100 },
            ],
          },
        ]);

        yield* device.writeOn(2, [
          {
            id: "p2-only",
            points: [
              { x: 100, y: 100 },
              { x: 300, y: 100 },
            ],
          },
        ]);

        yield* device.erasePage(1, { mode: "eraser_trail" });
        yield* device.erasePage(2, { mode: "remove" });

        // With markPagesListsErasedPages = false, only page 0 (still has visible part of s-part) is listed
        const marksFalse = yield* Effect.promise(() => sn.PluginFileAPI.getMarkPages(pdfPath));
        const els2 = yield* Effect.promise(() => sn.PluginFileAPI.getElements(2, pdfPath));
        const count2 = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, 2));
        assert.deepEqual(marksFalse.result, [0]);
        assert.deepEqual(els2.result, []);
        assert.equal(count2.result, 0);

        // Toggle markPagesListsErasedPages = true: pages 1 and 2 appear in getMarkPages too
        device.setMarkPagesListsErasedPages(true);
        const marksTrue = yield* Effect.promise(() => sn.PluginFileAPI.getMarkPages(pdfPath));
        assert.deepEqual(marksTrue.result, [0, 1, 2]);

        // Survives full reboot when enabled on the rebooted device
        const rebooted = yield* SupernoteDevice.make({
          name: "Nomad",
          rootDir,
          markPagesListsErasedPages: true,
        });

        const rebootSn = yield* rebooted.core.createSnPluginLibModule();

        const rebootMarks = yield* Effect.promise(() =>
          rebootSn.PluginFileAPI.getMarkPages(pdfPath),
        );

        const rebootCount2 = yield* Effect.promise(() =>
          rebootSn.PluginFileAPI.getElementCounts(pdfPath, 2),
        );

        assert.deepEqual(rebootMarks.result, [0, 1, 2]);
        assert.equal(rebootCount2.result, 0);

        // Erasing page 0 via flag_draw clears its last visible stroke too
        yield* rebooted.erasePage(0, { mode: "flag_draw", filePath: pdfPath });
        rebooted.setMarkPagesListsErasedPages(false);

        const finalMarks = yield* Effect.promise(() =>
          rebootSn.PluginFileAPI.getMarkPages(pdfPath),
        );

        const afterSha = yield* rebooted.sha256(pdfPath);

        assert.deepEqual(finalMarks.result, []);
        assert.equal(afterSha, beforeSha);
      }),
    ));

  it("supports non-stroke elements (e.g. type 700 geometry) and PluginFileAPI.getElementCounts", () =>
    runTest(
      Effect.gen(function* () {
        const pdfBytes = yield* makeThreePageTestPdf();
        const device = yield* SupernoteDevice.make({ name: "Nomad" });
        const pdfPath = yield* device.writeExternalFile("Document/Manual/geo.pdf", pdfBytes);
        const beforeSha = yield* device.sha256(pdfPath);
        device.open(pdfPath, 1);

        yield* device.addNonStrokeElement(1, {
          id: "box-geo",
          type: 700,
          rect: { left: 100, top: 100, right: 400, bottom: 300 },
        });

        yield* device.addNonStrokeElement(1, {
          id: "note-text",
          type: 500,
          text: "Typed comment",
          rect: { left: 450, top: 100, right: 900, bottom: 220 },
        });

        const sn = yield* device.core.createSnPluginLibModule();

        // getElementCounts(notePath, page) matches sn-plugin-lib@0.2.5 parameter order & validation
        const count0 = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, 0));
        const count1 = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, 1));
        const badEmpty = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts("", 0));
        const badNeg = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, -1));
        const badOob = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, 99));

        assert.equal(count0.result, 0);
        assert.equal(count1.result, 2);
        assert.equal(badEmpty.success, false);
        assert.equal(badNeg.success, false);
        assert.equal(badOob.success, false);

        const elsRes = yield* Effect.promise(() => sn.PluginFileAPI.getElements(1, pdfPath));
        assert.equal(elsRes.success, true);
        const geo = elsRes.result?.[0];
        const txt = elsRes.result?.[1];
        assert.ok(geo !== undefined && txt !== undefined);
        assert.equal(geo.type, 700);
        assert.equal(geo.stroke, undefined);
        assert.ok(geo.geometry !== undefined);
        assert.equal(txt.type, 500);
        assert.equal(txt.stroke, undefined);
        assert.equal(txt.textBox?.textContentFull, "Typed comment");

        geo.recycle();
        assert.ok(Arr.contains(device.core.recycledUuids, "box-geo"));

        const marks = yield* Effect.promise(() => sn.PluginFileAPI.getMarkPages(pdfPath));
        const afterSha = yield* device.sha256(pdfPath);
        assert.deepEqual(marks.result, [1]);
        assert.equal(afterSha, beforeSha);
      }),
    ));

  it("supports external file actions: move/rename with sidecar, replace PDF bytes, and SHA-256", () =>
    runTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pdfV1 = yield* makeThreePageTestPdf();

        const pdfV2 = yield* buildStreamPdfBytes("Replacement 1-page PDF", [
          {
            kind: "image",
            png: encodePng(
              fillRectRgba(
                createBlankRgba(1404, 1872, 255),
                { left: 500, top: 800, right: 900, bottom: 1200 },
                10,
              ),
            ),
          },
        ]);

        const device = yield* SupernoteDevice.make({ name: "Nomad" });
        const origPath = yield* device.writeExternalFile("Document/Manual/plan v1.pdf", pdfV1);
        const v1Sha = yield* device.sha256(origPath);
        const expectedV1Sha = yield* sha256Hex(pdfV1);
        assert.equal(v1Sha, expectedV1Sha);

        device.open(origPath, 0);

        yield* device.writeOn(0, [
          {
            id: "kept-after-move",
            points: [
              { x: 100, y: 100 },
              { x: 250, y: 100 },
            ],
          },
        ]);

        // Move/rename PDF together with its .mark sidecar
        const movedPath = yield* device.moveFile(
          "Document/Manual/plan v1.pdf",
          "Document/Archive/renamed-plan.pdf",
        );

        const origExists = yield* fs.exists(origPath);
        const origMarkExists = yield* fs.exists(markSidecarPathFor(origPath));
        const movedExists = yield* fs.exists(movedPath);
        const movedMarkExists = yield* fs.exists(markSidecarPathFor(movedPath));
        const movedSha = yield* device.sha256(movedPath);

        assert.equal(origExists, false);
        assert.equal(origMarkExists, false);
        assert.equal(movedExists, true);
        assert.equal(movedMarkExists, true);
        assert.equal(movedSha, v1Sha);

        device.open(movedPath, 0);
        const sn = yield* device.core.createSnPluginLibModule();

        const totalBeforeReplace = yield* Effect.promise(() =>
          sn.PluginDocAPI.getCurrentTotalPages(),
        );

        const countAfterMove = yield* Effect.promise(() =>
          sn.PluginFileAPI.getElementCounts(movedPath, 0),
        );

        assert.equal(totalBeforeReplace.result, 3);
        assert.equal(countAfterMove.result, 1);

        // Replace PDF bytes outside the plugin: hash & page count update, sidecar stays untouched
        yield* device.replaceFile(movedPath, pdfV2);
        const v2Sha = yield* device.sha256(movedPath);
        const expectedV2Sha = yield* sha256Hex(pdfV2);

        const totalAfterReplace = yield* Effect.promise(() =>
          sn.PluginDocAPI.getCurrentTotalPages(),
        );

        const sidecarStillExists = yield* fs.exists(markSidecarPathFor(movedPath));

        assert.notEqual(v2Sha, v1Sha);
        assert.equal(v2Sha, expectedV2Sha);
        assert.equal(totalAfterReplace.result, 1);
        assert.equal(sidecarStillExists, true);
      }),
    ));

  it("scopes toolbar and lasso button presses by open file type (NOTE vs DOC) and supports multiple sidebar buttons", () =>
    runTest(
      Effect.gen(function* () {
        const pdfBytes = yield* makeThreePageTestPdf();
        const device = yield* SupernoteDevice.make({ name: "Nomad" });
        const sn = yield* device.core.createSnPluginLibModule();

        const pressed: Array<number> = [];
        sn.PluginManager.registerButtonListener({
          onButtonPress(event) {
            pressed.push(event.id);
          },
        });

        yield* Effect.promise(() =>
          sn.PluginManager.registerButton(1, ["NOTE", "DOC"], { id: 101, name: "Manual" }),
        );

        yield* Effect.promise(() =>
          sn.PluginManager.registerButton(1, ["NOTE"], { id: 102, name: "Send" }),
        );

        yield* Effect.promise(() =>
          sn.PluginManager.registerButton(1, ["DOC"], { id: 103, name: "Send review" }),
        );

        yield* Effect.promise(() =>
          sn.PluginManager.registerButton(1, ["DOC"], { id: 104, name: "Send page" }),
        );

        yield* Effect.promise(() =>
          sn.PluginManager.registerButton(2, ["NOTE", "DOC"], { id: 201, name: "Send" }),
        );

        const pdfPath = yield* device.writeExternalFile("Document/Manual/plan.pdf", pdfBytes);
        const notePath = yield* device.createNotebook("Note/Manual/sketch.note");

        // Open DOC: sees Manual (101), Send review (103), Send page (104), NOT Send (102)
        device.open(pdfPath, 0);

        assert.deepEqual(
          Arr.map(device.visibleButtons(1), (b) => b.id),
          [101, 103, 104],
        );

        yield* device.pressToolbarButton("Send review");
        yield* device.pressToolbarButton(104);
        yield* device.pressToolbarButton("Manual");
        yield* device.pressLassoButton("Send");
        yield* device.pressLassoButton(201);
        assert.deepEqual(pressed, [103, 104, 101, 201, 201]);

        const noteOnlyByLabel = yield* device.pressToolbarButton("Send").pipe(Effect.flip);
        assert.ok(Str.includes("DOC")(noteOnlyByLabel.message));

        const noteOnlyById = yield* device.pressToolbarButton(102).pipe(Effect.flip);
        assert.ok(Str.includes("DOC")(noteOnlyById.message));

        // Open NOTE: sees Manual (101), Send (102), NOT Send review (103) or Send page (104)
        device.open(notePath, 0);

        assert.deepEqual(
          Arr.map(device.visibleButtons(1), (b) => b.id),
          [101, 102],
        );

        pressed.length = 0;
        yield* device.pressToolbarButton("Send");
        yield* device.pressToolbarButton(101);
        assert.deepEqual(pressed, [102, 101]);

        const docOnlyOnNote = yield* device.pressToolbarButton("Send review").pipe(Effect.flip);
        assert.ok(Str.includes("NOTE")(docOnlyOnNote.message));
      }),
    ));

  it("supports network faults: drop_before_send, drop_after_commit, and cut_after N matching requests", () =>
    runTest(
      Effect.gen(function* () {
        const srv = yield* startFaultTestServer;
        const net = new NetworkController();
        net.mapOrigin("https://manual.sim.local", srv.baseUrl);
        const device = yield* SupernoteDevice.make({ name: "Nomad", network: net });

        // 1. drop_before_send: request never reaches server
        net.dropBeforeSend({ pathMatch: "/v1/device/reviews", method: "POST", remaining: 1 });

        const beforeErr = yield* Effect.tryPromise({
          try: () =>
            device.storage.requestJson(
              "POST",
              "https://manual.sim.local/v1/device/reviews",
              "https://manual.sim.local",
              null,
              "{}",
              2000,
            ),
          catch: (cause) => String(cause),
        }).pipe(Effect.flip);

        assert.ok(Str.includes("before reaching server")(beforeErr));
        assert.equal(srv.received.length, 0, "dropped-before-send request must not reach server");

        // 2. drop_after_commit: server handles request, answer is dropped
        net.dropAfterCommit({ pathMatch: "/v1/device/reviews", method: "POST", remaining: 1 });

        const afterErr = yield* Effect.tryPromise({
          try: () =>
            device.storage.requestJson(
              "POST",
              "https://manual.sim.local/v1/device/reviews/r1/submit",
              "https://manual.sim.local",
              null,
              "{}",
              2000,
            ),
          catch: (cause) => String(cause),
        }).pipe(Effect.flip);

        assert.ok(Str.includes("after server committed")(afterErr));
        assert.equal(srv.received.length, 1, "drop_after_commit must reach server first");

        // 3. cut_after(2) on matching /pages/ POSTs: 2 matching POSTs + non-matching GET succeed, then connection cuts
        srv.received.length = 0;
        net.cutAfter(2, { pathMatch: "/pages/", method: "POST" });

        const healthRes = yield* Effect.promise(() =>
          device.storage.requestJson(
            "GET",
            "https://manual.sim.local/health",
            "https://manual.sim.local",
            null,
            null,
            2000,
          ),
        );

        assert.equal(healthRes.status, 200);
        assert.equal(net.isOffline(), false);

        const p0 = yield* Effect.promise(() =>
          device.storage.requestJson(
            "POST",
            "https://manual.sim.local/v1/device/reviews/r1/pages/0",
            "https://manual.sim.local",
            null,
            "{}",
            2000,
          ),
        );

        const p1 = yield* Effect.promise(() =>
          device.storage.requestJson(
            "POST",
            "https://manual.sim.local/v1/device/reviews/r1/pages/1",
            "https://manual.sim.local",
            null,
            "{}",
            2000,
          ),
        );

        assert.equal(p0.status, 202);
        assert.equal(p1.status, 202);
        assert.equal(
          net.isOffline(),
          true,
          "connection must be cut right after 2 matching requests",
        );

        const p2Err = yield* Effect.tryPromise({
          try: () =>
            device.storage.requestJson(
              "POST",
              "https://manual.sim.local/v1/device/reviews/r1/pages/2",
              "https://manual.sim.local",
              null,
              "{}",
              2000,
            ),
          catch: (cause) => String(cause),
        }).pipe(Effect.flip);

        assert.ok(Str.includes("offline")(Str.toLowerCase(p2Err)));
        assert.equal(srv.received.length, 3, "3rd page upload must not reach server after cut");

        // Reconnect and verify traffic resumes
        net.setOffline(false);

        const p2Ok = yield* Effect.promise(() =>
          device.storage.requestJson(
            "POST",
            "https://manual.sim.local/v1/device/reviews/r1/pages/2",
            "https://manual.sim.local",
            null,
            "{}",
            2000,
          ),
        );

        assert.equal(p2Ok.status, 202);
      }),
    ));

  it("writes plan-02, plan-06, and plan-11 handwriting fixtures on PDF pages scaled from their own page size", () =>
    runTest(
      Effect.gen(function* () {
        const pdfBytes = yield* makeThreePageTestPdf();
        const nomad = yield* SupernoteDevice.make({ name: "Nomad", deviceType: 4 });
        const pdfPath = yield* nomad.writeExternalFile("Document/Manual/longplan.pdf", pdfBytes);
        const origSha = yield* nomad.sha256(pdfPath);
        nomad.open(pdfPath, 0);

        const cleanPage1Png = yield* nomad.renderPagePng(pdfPath, 1);
        const cleanPage1Dark = countDarkPixelsInRect(cleanPage1Png);

        yield* nomad.writeFixtureOn(0, "plan-02");
        yield* nomad.writeFixtureOn(1, "plan-06");
        yield* nomad.writeFixtureOn(2, "plan-11");

        const sn = yield* nomad.core.createSnPluginLibModule();
        const plan02 = yield* loadHandwritingFixture("plan-02");
        const plan06 = yield* loadHandwritingFixture("plan-06");
        const plan11 = yield* loadHandwritingFixture("plan-11");

        const count0 = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, 0));
        const count1 = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, 1));
        const count2 = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, 2));

        assert.equal(count0.result, plan02.strokes.length);
        assert.equal(count1.result, plan06.strokes.length);
        assert.equal(count2.result, plan11.strokes.length);

        // Verify page 1 (landscape 1404x1053) scaled plan-06 (1404x1840) down uniformly by 1053/1840
        const expectedScale1 = Math.min(1404 / plan06.width, 1053 / plan06.height);
        const els1 = yield* Effect.promise(() => sn.PluginFileAPI.getElements(1, pdfPath));
        const firstEl1 = els1.result?.[0];
        assert.ok(firstEl1 !== undefined && firstEl1.stroke !== undefined);
        const firstStroke1 = firstEl1.stroke;
        const pts1 = yield* Effect.promise(() => firstStroke1.points.getRange(0, 1));
        const expectedFirstPt = plan06.strokes[0]?.points[0];
        assert.ok(pts1[0] !== undefined && expectedFirstPt !== undefined);
        assert.ok(Math.abs(pts1[0].x - expectedFirstPt[0] * expectedScale1) < 1e-6);
        assert.ok(Math.abs(pts1[0].y - expectedFirstPt[1] * expectedScale1) < 1e-6);

        // Ink pixels are visibly drawn on top of page 1's PDF content while PDF bytes stay untouched
        const inkedPage1Png = yield* nomad.renderPagePng(pdfPath, 1);

        assert.ok(
          countDarkPixelsInRect(inkedPage1Png) > cleanPage1Dark + 1_000,
          "scaled plan-06 fixture should draw visible ink on PDF page 1",
        );

        const afterSha = yield* nomad.sha256(pdfPath);
        assert.equal(afterSha, origSha);

        // Verify scaleHandwritingSheet scales up cleanly for Manta (1920x2560)
        const scaledManta = scaleHandwritingSheet(plan02, { width: 1920, height: 2560 });
        const expectedMantaScale = 1920 / plan02.width;
        const firstOrig = plan02.strokes[0]?.points[0];
        const firstScaled = scaledManta[0]?.points[0];
        assert.ok(firstOrig !== undefined && firstScaled !== undefined);
        assert.ok(Math.abs(firstScaled.x - firstOrig[0] * expectedMantaScale) < 1e-6);
        assert.ok(Math.abs(firstScaled.y - firstOrig[1] * expectedMantaScale) < 1e-6);
      }),
    ));
});
