// The check that handwriting reached the agent, on the images it must accept and those it must not.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Effect } from "effect";
import * as Arr from "effect/Array";

import { SupernoteDevice } from "../src/device.ts";
import { loadHandwritingFixture, scaleHandwritingSheet } from "../src/fixtures.ts";
import { checkInkReceived, type InkCheckError, type PageReferences } from "../src/inkCheck.ts";
import {
  compositeDocInk,
  createBlankRgba,
  cropRgba,
  decodePng,
  encodePng,
  mapSupernotePenStyle,
} from "../src/png.ts";
import type { PageSize, RgbaImage, StrokeInput } from "../src/types.ts";
import { buildStreamPdfBytes, fillRectRgba, readFileBytes, runTest } from "./pdfSupport.ts";

/** Two pages that differ only in their text. */
const makeTextPdf = Effect.suspend(() => {
  const figure = encodePng(
    fillRectRgba(createBlankRgba(400, 300), { left: 50, top: 50, right: 350, bottom: 250 }, 32),
  );

  return buildStreamPdfBytes("Ink check", [
    {
      kind: "captioned",
      png: figure,
      heading: "Section 2: Rollout",
      lines: ["Start with one in twenty users."],
    },
    {
      kind: "captioned",
      png: figure,
      heading: "Section 6: Stop conditions",
      lines: ["Roll back when errors double within an hour."],
    },
  ]);
});

/** Draws strokes over a page image as the plugin does: one thickness per stroke, no pressure. */
function drawAsPlugin(
  base: RgbaImage,
  strokes: ReadonlyArray<StrokeInput>,
  pageSize: PageSize,
  shiftPx = 0,
): Uint8Array {
  const drawable = Arr.map(strokes, (stroke) => ({
    ...mapSupernotePenStyle(stroke.penColor ?? 0, stroke.penType ?? 1, stroke.thickness ?? 7),
    segments: [Arr.map(stroke.points, ({ x, y }): [number, number] => [x + shiftPx, y + shiftPx])],
  }));

  return encodePng(compositeDocInk(base, drawable, pageSize));
}

/** A device with the two-page PDF open, page 0 carrying plan-02, and what the plugin would send. */
const openMarkedPdf = Effect.gen(function* () {
  const device = yield* SupernoteDevice.make();
  const bytes = yield* makeTextPdf;
  const pdfPath = yield* device.writeExternalFile("Document/Manual/plan.pdf", bytes);
  device.open(pdfPath, 0);
  yield* device.writeFixtureOn(0, "plan-02");

  const sn = yield* device.core.createSnPluginLibModule();
  const references = yield* device.renderPageReferences(0);
  const { width, height } = decodePng(references.blank);
  const pageSize = { width, height };

  const cleanPage = (page: number, size: PageSize) =>
    Effect.gen(function* () {
      const pngPath = device.resolveExternalPath("clean.png");

      const answer = yield* Effect.promise(() =>
        sn.PluginDocAPI.generateCurrentDocImage(page, pngPath, size, 0),
      );

      assert.equal(answer.success, true);

      const png = yield* Effect.orDie(readFileBytes(pngPath));

      return decodePng(png);
    });

  const strokesOf = (name: "plan-02" | "plan-06" | "plan-11") =>
    Effect.map(loadHandwritingFixture(name), (sheet) => scaleHandwritingSheet(sheet, pageSize));

  return { device, references, pageSize, cleanPage, strokesOf };
});

const assertRejected = (
  reason: InkCheckError["reason"],
  sent: Uint8Array,
  references: PageReferences,
  label = "",
) =>
  checkInkReceived(sent, references).pipe(
    Effect.flip,
    Effect.map((error) => {
      assert.equal(error.reason, reason, `${label} ${error.message}`);
    }),
  );

describe("checkInkReceived", () => {
  it("accepts the plugin's drawing of every plan fixture, also when it is scaled", () =>
    runTest(
      Effect.gen(function* () {
        const { device, pageSize, cleanPage, strokesOf } = yield* openMarkedPdf;

        for (const name of ["plan-02", "plan-06", "plan-11"] as const) {
          const strokes = yield* strokesOf(name);
          yield* device.erasePage(0, { mode: "remove" });
          yield* device.writeFixtureOn(0, name);
          const references = yield* device.renderPageReferences(0);

          for (const scale of [0.5, 0.73, 1, 1.37]) {
            const page = yield* cleanPage(0, {
              width: Math.round(pageSize.width * scale),
              height: Math.round(pageSize.height * scale),
            });

            const sent = drawAsPlugin(page, strokes, pageSize);
            const report = yield* checkInkReceived(sent, references);
            assert.ok(report.inkPixels > 1000, `${name} at ${scale}: ${report.inkPixels} px`);
          }
        }
      }),
    ));

  it("rejects the page without ink, also with another background", () =>
    runTest(
      Effect.gen(function* () {
        const { references, pageSize, cleanPage } = yield* openMarkedPdf;
        const page0 = yield* cleanPage(0, pageSize);
        const page1 = yield* cleanPage(1, pageSize);
        const gray = createBlankRgba(pageSize.width, pageSize.height, 235);
        const dark = createBlankRgba(pageSize.width, pageSize.height, 60);

        yield* assertRejected("ink_missing", references.blank, references);
        yield* assertRejected("ink_missing", encodePng(page0), references);
        yield* assertRejected("ink_missing", encodePng(page1), references);
        yield* assertRejected("ink_missing", encodePng(gray), references);

        // A page dark enough to hide the strokes has "ink" everywhere, and is still not the page.
        yield* assertRejected("page_differs", encodePng(dark), references);
      }),
    ));

  it("rejects another page's ink, and the right ink on another page", () =>
    runTest(
      Effect.gen(function* () {
        const { references, pageSize, cleanPage, strokesOf } = yield* openMarkedPdf;
        const own = yield* strokesOf("plan-02");
        const other = yield* strokesOf("plan-06");
        const page0 = yield* cleanPage(0, pageSize);
        const page1 = yield* cleanPage(1, pageSize);
        const otherInk = drawAsPlugin(page0, other, pageSize);
        const otherPage = drawAsPlugin(page1, own, pageSize);
        const bothInks = drawAsPlugin(page0, [...own, ...other], pageSize);

        yield* assertRejected("ink_missing", otherInk, references);
        yield* assertRejected("page_differs", otherPage, references);
        yield* assertRejected("page_differs", bothInks, references);
      }),
    ));

  it("rejects an image that lacks any single stroke, however short", () =>
    runTest(
      Effect.gen(function* () {
        const { references, pageSize, cleanPage, strokesOf } = yield* openMarkedPdf;
        const strokes = yield* strokesOf("plan-02");
        const page = yield* cleanPage(0, pageSize);

        for (const [index, stroke] of strokes.entries()) {
          const rest = Arr.filter(strokes, (_, other) => other !== index);
          const sent = drawAsPlugin(page, rest, pageSize);
          yield* assertRejected("ink_missing", sent, references, `without ${String(stroke.id)}:`);
        }
      }),
    ));

  it("rejects ink that was erased before sending, in every form of erasing", () =>
    runTest(
      Effect.gen(function* () {
        const { device, pageSize, cleanPage, strokesOf } = yield* openMarkedPdf;
        const strokes = yield* strokesOf("plan-02");
        const page = yield* cleanPage(0, pageSize);
        const complete = drawAsPlugin(page, strokes, pageSize);
        const withoutFirst = drawAsPlugin(page, strokes.slice(1), pageSize);

        for (const mode of ["eraser_trail", "flag_draw", "remove"] as const) {
          yield* device.erasePage(0, { mode: "remove" });
          yield* device.writeOn(0, strokes);
          yield* device.eraseStroke(0, strokes[0]?.id ?? "", { mode });
          const oneErased = yield* device.renderPageReferences(0);
          yield* assertRejected("page_differs", complete, oneErased, mode);
          yield* checkInkReceived(withoutFirst, oneErased);

          yield* device.erasePage(0, { mode });
          const allErased = yield* device.renderPageReferences(0);
          yield* assertRejected("no_ink_in_reference", complete, allErased, mode);
          yield* assertRejected("no_ink_in_reference", allErased.blank, allErased, mode);
        }
      }),
    ));

  it("accepts strokes 2 px off and rejects them 8 px off", () =>
    runTest(
      Effect.gen(function* () {
        const { references, pageSize, cleanPage, strokesOf } = yield* openMarkedPdf;
        const strokes = yield* strokesOf("plan-02");
        const page = yield* cleanPage(0, pageSize);

        yield* checkInkReceived(drawAsPlugin(page, strokes, pageSize, 2), references);

        for (const shift of [-8, 8, 60]) {
          const sent = drawAsPlugin(page, strokes, pageSize, shift);
          yield* assertRejected("ink_missing", sent, references, `${shift} px off:`);
        }
      }),
    ));

  it("works on a lasso crop of both references, and rejects images it cannot compare", () =>
    runTest(
      Effect.gen(function* () {
        const { references, pageSize } = yield* openMarkedPdf;
        const { blank, marked } = references;
        const half = { left: 0, top: 0, right: pageSize.width, bottom: pageSize.height / 2 };
        const crop = (png: Uint8Array) => encodePng(cropRgba(decodePng(png), half));
        const cropped = { blank: crop(blank), marked: crop(marked) };
        const tiny = encodePng(createBlankRgba(100, 133));

        yield* checkInkReceived(cropped.marked, cropped);
        yield* assertRejected("ink_missing", cropped.blank, cropped);
        yield* assertRejected("size_mismatch", cropped.marked, references);
        yield* assertRejected("size_mismatch", tiny, references);
        yield* assertRejected("unreadable_image", marked.subarray(0, 2000), references);
      }),
    ));

  it("accepts a thinner stroke that runs hidden under black text, and still rejects missing ink", () =>
    runTest(
      Effect.gen(function* () {
        // A black bar stands for a bold heading. The tablet draws the stroke 11 px wide, so it shows
        // just above the bar; the plugin draws it 5 px wide, inside the bar, where no ink can show.
        const page = () =>
          fillRectRgba(
            createBlankRgba(1404, 400),
            { left: 400, top: 140, right: 1000, bottom: 180 },
            0,
          );

        const stroke = (top: number, bottom: number) =>
          encodePng(fillRectRgba(page(), { left: 100, top, right: 1300, bottom }, 0));

        const references = { blank: encodePng(page()), marked: stroke(138, 149) };

        yield* checkInkReceived(stroke(141, 146), references);
        yield* assertRejected("ink_missing", references.blank, references, "no stroke:");
        yield* assertRejected("ink_missing", stroke(151, 156), references, "10 px off:");
      }),
    ));

  it("refuses ink that hides beside black, which the page without it would also pass", () =>
    runTest(
      Effect.gen(function* () {
        // A black button with white letters 6 px wide, every 40 px: a 2 px stroke across it shows
        // only on the letters, each within the 4 px tolerance of black, where ink is excused.
        const button = () => {
          let page = fillRectRgba(
            createBlankRgba(1404, 400),
            { left: 200, top: 100, right: 1200, bottom: 300 },
            0,
          );

          for (let left = 240; left < 1160; left += 40) {
            page = fillRectRgba(page, { left, top: 140, right: left + 6, bottom: 260 }, 255);
          }

          return page;
        };

        const stroke = (left: number, right: number) =>
          encodePng(fillRectRgba(button(), { left, top: 200, right, bottom: 202 }, 20));

        const onButton = { blank: encodePng(button()), marked: stroke(300, 1100) };

        yield* assertRejected("ink_hidden", onButton.marked, onButton);
        yield* assertRejected("ink_hidden", onButton.blank, onButton);

        // The same stroke carried on across the paper on both sides can be checked, and is.
        const ontoPaper = { blank: encodePng(button()), marked: stroke(20, 1380) };
        const report = yield* checkInkReceived(ontoPaper.marked, ontoPaper);
        assert.ok(
          report.visibleInkPixels >= report.inkPixels / 2,
          `${report.visibleInkPixels} of ${report.inkPixels} px visible`,
        );
        yield* assertRejected("ink_missing", ontoPaper.blank, ontoPaper);
      }),
    ));

  it("maps pen and marker thicknesses monotonically across all ranges", () => {
    const sweep = [0.5, 1, 5, 9, 10, 19, 20, 50, 99, 100, 200, 400, 655, 1000, 5000];

    Arr.forEach(
      [
        { penType: 10, min: 1.6, max: 3.6 },
        { penType: 11, min: 6, max: 16 },
      ],
      ({ max, min, penType }) => {
        const widths = Arr.map(
          sweep,
          (thickness) => mapSupernotePenStyle(0, penType, thickness).width,
        );

        Arr.reduce(widths, 0, (prev, width, index) => {
          assert.ok(width >= min && width <= max, `out-of-range width ${width}`);
          assert.ok(
            width >= prev,
            `non-monotonic width at thickness=${sweep[index]}: ${width} < ${prev}`,
          );

          return width;
        });
      },
    );
  });
});
