// Cases in which a simulator that is too kind would let the plugin pass for the wrong reason.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";

import { Effect, FileSystem, Path } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";

import { SupernoteDevice } from "../src/device.ts";
import { markSidecarPathFor } from "../src/marks.ts";
import { createBlankRgba, encodePng } from "../src/png.ts";
import type { EraseRepresentation, StrokeInput } from "../src/types.ts";
import {
  buildStreamPdfBytes,
  countDarkPixelsInRect,
  fillRectRgba,
  makeThreePageTestPdf,
  readFileBytes,
  runTest,
} from "./pdfSupport.ts";

const HALF_PAGE = { width: 702, height: 936 };

function line(id: string, y: number, x1 = 600, x2 = 800): StrokeInput {
  return {
    id,
    points: [
      { x: x1, y },
      { x: x2, y },
    ],
  };
}

/** A well-formed one-page PDF with the given content stream, resources and extra objects (from 5). */
function rawPdf(content: string, resources: string, extra: ReadonlyArray<string> = []): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 336.96 449.28] /Contents 4 0 R /Resources << ${resources} >> >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ...extra,
  ];

  let body = "%PDF-1.7\n";
  const offsets: Array<string> = [];

  for (const [index, object] of objects.entries()) {
    offsets.push(`${Str.padStart(10, "0")(String(body.length))} 00000 n \n`);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }

  const size = objects.length + 1;

  return new Uint8Array(
    Buffer.from(
      `${body}xref\n0 ${size}\n0000000000 65535 f \n${Arr.join(offsets, "")}` +
        `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF`,
      "latin1",
    ),
  );
}

function imagePdf(filter: string, data: Buffer): Uint8Array {
  return rawPdf("q 200 0 0 200 50 100 cm /Im0 Do Q", "/XObject << /Im0 5 0 R >>", [
    `<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 ` +
      `/Filter /${filter} /Length ${data.length} >>\nstream\n${data.toString("latin1")}\nendstream`,
  ]);
}

const readPng = (filePath: string) => Effect.orDie(readFileBytes(filePath));

/** A Nomad with the three-page PDF of `pdfSupport.ts` open, and its SDK module. */
const openTestPdf = Effect.gen(function* () {
  const device = yield* SupernoteDevice.make();
  const bytes = yield* makeThreePageTestPdf;
  const pdfPath = yield* device.writeExternalFile("Document/Manual/plan.pdf", bytes);
  const sn = yield* device.core.createSnPluginLibModule();
  device.open(pdfPath, 0);

  return { device, pdfPath, sn };
});

describe("SupernoteDevice fidelity on PDF documents", () => {
  it("fails instead of drawing a blank or black area when PDF content cannot be read", () =>
    runTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const device = yield* SupernoteDevice.make();
        const sn = yield* device.core.createSnPluginLibModule();
        const black = deflateSync(Buffer.alloc(64, 0));

        const render = (name: string, bytes: Uint8Array) =>
          Effect.gen(function* () {
            const pdfPath = yield* device.writeExternalFile(`Document/${name}.pdf`, bytes);
            const outPath = path.join(device.storage.privateRoot, `capture/${name}.png`);
            device.open(pdfPath, 0);

            const res = yield* Effect.promise(() =>
              sn.PluginDocAPI.generateCurrentDocImage(0, outPath, HALF_PAGE, 0),
            );

            return { res, outPath, written: yield* fs.exists(outPath) };
          });

        const good = yield* render("good", imagePdf("FlateDecode", black));
        assert.equal(good.res.success, true);
        const goodPng = yield* readPng(good.outPath);
        assert.ok(countDarkPixelsInRect(goodPng) > 100_000);

        const damaged = {
          truncated: imagePdf("FlateDecode", black.subarray(0, 4)),
          garbage: imagePdf("FlateDecode", Buffer.from("garbagegarbage")),
          jpeg: imagePdf("DCTDecode", Buffer.from("not a jpeg at all")),
          filter: imagePdf("NopeDecode", Buffer.from("xxxx")),
          missingImage: rawPdf("/Nope Do", ""),
          missingFont: rawPdf("BT /F1 24 Tf 50 200 Td (Hello) Tj ET", ""),
        };

        for (const [name, bytes] of Rec.toEntries(damaged)) {
          const { res, written } = yield* render(name, bytes);

          assert.equal(res.success, false, `${name} must not draw`);
          assert.match(res.error?.message ?? "", /cannot be drawn/u, name);
          assert.equal(written, false, `${name} must not leave an image`);
        }
      }),
    ));

  it("draws visible PDF text and leaves the invisible text layer out", () =>
    runTest(
      Effect.gen(function* () {
        const device = yield* SupernoteDevice.make();
        const white = encodePng(createBlankRgba(1404, 1872, 255));

        const bytes = yield* buildStreamPdfBytes("Text", [
          { kind: "captioned", png: white, heading: "Rollout", lines: ["Visible words."] },
          {
            kind: "image",
            png: white,
            textRuns: [{ text: "invisible → 日本", x: 100, y: 300, size: 60, anchor: "start" }],
          },
        ]);

        const pdfPath = yield* device.writeExternalFile("Document/text.pdf", bytes);
        const caption = yield* device.renderPagePng(pdfPath, 0);
        const layered = yield* device.renderPagePng(pdfPath, 1);
        const heading = { left: 60, top: 60, right: 700, bottom: 130 };

        assert.ok(countDarkPixelsInRect(caption, heading) > 300, "the heading is drawn");
        assert.equal(countDarkPixelsInRect(layered), 0, "the text layer stays invisible");
      }),
    ));

  it("rejects parameters as sn-plugin-lib does and reports missing files and pages", () =>
    runTest(
      Effect.gen(function* () {
        const { device, pdfPath, sn } = yield* openTestPdf;
        const missing = device.resolveExternalPath("Document/missing.pdf");
        const out = device.resolveExternalPath("out.png");

        const codes = yield* Effect.promise(() =>
          Promise.all([
            sn.PluginFileAPI.getPageSize(pdfPath, 0.5),
            sn.PluginFileAPI.getElements(-1, pdfPath),
            sn.PluginFileAPI.getMarkPages(" "),
            sn.PluginFileAPI.openFile(pdfPath, -2),
            sn.PluginDocAPI.generateCurrentDocImage(0, out, { width: 5121, height: 10 }, 0),
            sn.PluginFileAPI.getPageSize(missing, 0),
            sn.PluginFileAPI.getMarkPages(missing),
            sn.PluginFileAPI.openFile(missing, 0),
            sn.PluginFileAPI.getElementCounts(pdfPath, 3),
            sn.PluginFileAPI.openFile(pdfPath, 3),
            sn.PluginDocAPI.generateCurrentDocImage(3, out, HALF_PAGE, 0),
          ]),
        );

        assert.deepEqual(
          Arr.map(codes, (res) => res.error?.code),
          [107, 107, 107, 107, 107, 404, 404, 404, 500, 500, 500],
        );
        assert.equal(device.currentFile().filePath, pdfPath, "a failed openFile changes nothing");
      }),
    ));

  it("hands out elements by a new uuid per read, with no recycle() and no data after recycling", () =>
    runTest(
      Effect.gen(function* () {
        const { device, pdfPath, sn } = yield* openTestPdf;
        yield* device.writeOn(0, [line("s1", 300)]);

        const read = Effect.promise(() => sn.PluginFileAPI.getElements(0, pdfPath)).pipe(
          Effect.map((res) => res.result?.[0]),
        );

        const first = yield* read;
        const second = yield* read;
        assert.ok(first?.stroke && second?.stroke);
        assert.notEqual(first.uuid, second.uuid);
        assert.equal(first.numInPage, second.numInPage);
        assert.equal("recycle" in first, false);

        const firstPoints = first.stroke.points;
        const secondPoints = second.stroke.points;
        sn.PluginCommAPI.recycleElement(first.uuid);

        const sizes = yield* Effect.promise(() =>
          Promise.all([firstPoints.size(), secondPoints.size()]),
        );

        const afterRecycle = yield* Effect.promise(() => firstPoints.getRange(0, 2));
        assert.deepEqual(sizes, [-1, 2]);
        assert.deepEqual(afterRecycle, []);
      }),
    ));

  it("gives each non-stroke element the typed field of sn-plugin-lib and no other", () =>
    runTest(
      Effect.gen(function* () {
        const { device, pdfPath, sn } = yield* openTestPdf;
        const rect = { left: 10, top: 20, right: 110, bottom: 220 };

        const fields = [
          [100, "title"],
          [200, "picture"],
          [500, "textBox"],
          [501, "textBox"],
          [502, "textBox"],
          [600, "link"],
          [700, "geometry"],
          [800, "fiveStar"],
        ] as const;

        for (const [type] of fields) {
          yield* device.addNonStrokeElement(1, { type, rect, text: "x" });
        }

        const res = yield* Effect.promise(() => sn.PluginFileAPI.getElements(1, pdfPath));
        const elements = res.result ?? [];
        assert.equal(elements.length, fields.length);

        for (const [index, [type, field]] of fields.entries()) {
          const element = elements[index];
          assert.ok(element);
          const { stroke, title, picture, textBox, link, geometry, fiveStar } = element;
          const typed = { stroke, title, picture, textBox, link, geometry, fiveStar };

          assert.equal(element.type, type);
          assert.deepEqual(Rec.keys(Rec.filter(typed, (value) => value !== null)), [field]);
        }

        assert.equal(elements[1]?.picture?.picturePath, "x");
        assert.equal(elements[7]?.fiveStar?.points.length, 5);
      }),
    ));

  it("keeps PDF ink only in the sidecar, and only for a PDF page that exists", () =>
    runTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { device, pdfPath, sn } = yield* openTestPdf;
        const missing = device.resolveExternalPath("Document/missing.pdf");

        const noFile = yield* device.writeOn(0, [line("s1", 300)], missing).pipe(Effect.flip);
        const noPage = yield* device.writeOn(3, [line("s1", 300)]).pipe(Effect.flip);
        assert.match(noFile.message, /not found/u);
        assert.match(noPage.message, /out of range/u);

        const inked = yield* Effect.filter([missing, pdfPath], (file) =>
          fs.exists(markSidecarPathFor(file)),
        );

        assert.deepEqual(inked, []);

        yield* device.writeOn(0, [line("s1", 300)]);
        const repeated = yield* device.writeOn(0, [line("s1", 400)]).pipe(Effect.flip);
        assert.match(repeated.message, /already has/u);

        // The running device reads the file, not a copy in memory
        yield* fs.remove(markSidecarPathFor(pdfPath));
        const count = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, 0));
        assert.equal(count.result, 0);

        yield* fs.writeFileString(markSidecarPathFor(pdfPath), "not json");
        const corrupt = yield* Effect.promise(() => sn.PluginFileAPI.getElements(0, pdfPath));
        assert.equal(corrupt.success, false);
      }),
    ));

  it("never lists a page that had no ink, and draws nothing of erased strokes in any representation", () =>
    runTest(
      Effect.gen(function* () {
        const { device, pdfPath, sn } = yield* openTestPdf;
        device.setMarkPagesListsErasedPages(true);

        const marks = Effect.promise(() => sn.PluginFileAPI.getMarkPages(pdfPath));
        const clean = yield* device.renderPagePng(pdfPath, 0);
        const modes: ReadonlyArray<EraseRepresentation> = ["eraser_trail", "flag_draw", "remove"];

        for (const mode of modes) yield* device.erasePage(0, { mode });

        const untouched = yield* marks;
        assert.deepEqual(untouched.result, []);

        for (const [index, mode] of modes.entries()) {
          yield* device.writeOn(0, [line(`a${index}`, 700), line(`b${index}`, 900)]);
          yield* device.eraseStroke(0, `a${index}`, { mode });
          const half = yield* device.renderPagePng(pdfPath, 0);
          assert.notDeepEqual(half, clean, `${mode} keeps the other stroke`);

          yield* device.erasePage(0, { mode });
          const erased = yield* device.renderPagePng(pdfPath, 0);
          const listed = yield* marks;
          assert.deepEqual(erased, clean, mode);
          assert.deepEqual(listed.result, [0]);
        }
      }),
    ));

  it("gives an eraser trail real points across what it erased", () =>
    runTest(
      Effect.gen(function* () {
        const { device, pdfPath, sn } = yield* openTestPdf;
        yield* device.writeOn(0, [line("s1", 700), line("s2", 900)]);
        yield* device.eraseStroke(0, "s2");

        const res = yield* Effect.promise(() => sn.PluginFileAPI.getElements(0, pdfPath));
        const trail = res.result?.[2]?.stroke;
        assert.ok(trail);

        const points = yield* Effect.promise(() => trail.points.getRange(0, 10));
        const erased = yield* Effect.promise(() => trail.eraseLineTrailNums.getRange(0, 10));
        assert.deepEqual(erased, [2]);
        assert.deepEqual(points, [
          { x: 600, y: 900 },
          { x: 800, y: 900 },
        ]);
        assert.notEqual(trail.penColor, 0xfe, "a trail drawn by mistake must be visible");
      }),
    ));

  it("keeps erasures on a NOTE unsaved until saveCurrentNote", () =>
    runTest(
      Effect.gen(function* () {
        const device = yield* SupernoteDevice.make();
        const sn = yield* device.core.createSnPluginLibModule();
        const notePath = yield* device.createNotebook("Note/sketch.note");
        device.open(notePath, 0);

        const count = Effect.promise(() => sn.PluginFileAPI.getElementCounts(notePath, 0)).pipe(
          Effect.map((res) => res.result),
        );

        const save = Effect.promise(() => sn.PluginNoteAPI.saveCurrentNote());

        yield* device.writeOn(0, [line("s1", 300), line("s2", 400)]);
        yield* device.eraseStroke(0, "s1", { mode: "remove" });
        const beforeSave = yield* count;
        yield* save;
        const afterSave = yield* count;

        yield* device.erasePage(0, { mode: "remove" });
        const beforeSecondSave = yield* count;
        yield* save;
        const afterSecondSave = yield* count;

        // Each change reaches the file, and so the plugin, only with the save
        assert.deepEqual([beforeSave, afterSave, beforeSecondSave, afterSecondSave], [0, 1, 1, 0]);
      }),
    ));

  it("never overwrites a file or adopts a leftover sidecar when moving, and reopens a shorter PDF safely", () =>
    runTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { device, pdfPath, sn } = yield* openTestPdf;
        yield* device.writeOn(0, [line("s1", 300)]);
        const taken = yield* device.writeExternalFile("Document/taken.pdf", new Uint8Array([1]));
        const before = yield* device.sha256(taken);

        const overFile = yield* device.moveFile(pdfPath, taken).pipe(Effect.flip);
        assert.match(overFile.message, /already exists/u);
        const after = yield* device.sha256(taken);
        assert.equal(after, before);

        const orphan = device.resolveExternalPath("Document/orphan.pdf");
        yield* fs.writeFileString(markSidecarPathFor(orphan), "someone else's ink");
        const overInk = yield* device.moveFile(pdfPath, orphan).pipe(Effect.flip);
        assert.match(overInk.message, /already exists/u);
        const kept = yield* fs.exists(pdfPath);
        assert.equal(kept, true, "a refused move leaves the file in place");

        yield* device.goToPage(2);

        const shorter = yield* buildStreamPdfBytes("Short", [
          { kind: "image", png: encodePng(createBlankRgba(1404, 1872, 255)) },
        ]);

        yield* device.replaceFile(pdfPath, shorter);
        yield* Effect.promise(() => sn.PluginFileAPI.openFile(pdfPath, -1));
        assert.equal(device.currentFile().page, 0);

        // The old ink is still there, over other content: the plugin has to notice by the hash
        const count = yield* Effect.promise(() => sn.PluginFileAPI.getElementCounts(pdfPath, 0));
        assert.equal(count.result, 1);
      }),
    ));

  it("keeps createDocument pages after a reboot and fails when their image is gone", () =>
    runTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "sim-doc-" });
        const device = yield* SupernoteDevice.make({ rootDir });
        const basePngPath = device.resolveExternalPath("base.png");

        const base = fillRectRgba(
          createBlankRgba(702, 936, 255),
          { left: 100, top: 100, right: 300, bottom: 300 },
          0,
        );

        yield* device.writeExternalFile("base.png", encodePng(base));
        const size = { width: 1404, height: 1872 };
        const docPath = yield* device.createDocument("Document/doc.pdf", [{ basePngPath, size }]);
        yield* device.writeOn(0, [line("s1", 1500)], docPath);

        const rebooted = yield* SupernoteDevice.make({ rootDir });
        const png = yield* rebooted.renderPagePng(docPath, 0);
        assert.ok(countDarkPixelsInRect(png) > 100_000, "the page image survives");

        yield* fs.remove(basePngPath);
        const gone = yield* rebooted.renderPagePng(docPath, 0).pipe(Effect.flip);
        assert.match(gone.message, /base\.png/u);

        yield* rebooted.createDocument("Document/doc.pdf");
        const inked = yield* fs.exists(markSidecarPathFor(docPath));
        assert.equal(inked, false, "a new document is clean");
      }),
    ));

  it("keeps the plugin view closed for a button registered with showType 0", () =>
    runTest(
      Effect.gen(function* () {
        const { device, sn } = yield* openTestPdf;

        yield* Effect.promise(() =>
          sn.PluginManager.registerButton(1, ["DOC"], { id: 1, name: "Quiet", showType: 0 }),
        );
        yield* Effect.promise(() =>
          sn.PluginManager.registerButton(1, ["DOC"], { id: 2, name: "Panel" }),
        );

        yield* device.pressToolbarButton("Quiet");
        assert.equal(device.core.isPluginViewVisible(), false);

        yield* device.pressToolbarButton("Panel");
        assert.equal(device.core.isPluginViewVisible(), true);
      }),
    ));
});
