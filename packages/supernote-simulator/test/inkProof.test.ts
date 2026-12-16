// The ink proofs the Send scenarios run: both `proveInkReceived` (must pass the page as marked and
// fail when ink is missing, moved or on another page) and `compareInk`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Effect } from "effect";

import { cropReferences, proveInkReceived } from "../scripts/inkProof.ts";
import { SupernoteDevice } from "../src/device.ts";
import { compareInk } from "../src/inkProof.ts";
import { cloneRgba, createBlankRgba, encodePng } from "../src/png.ts";
import type { RgbaImage } from "../src/types.ts";
import { buildStreamPdfBytes, fillRectRgba, runTest } from "./pdfSupport.ts";

const twoPagePdf = Effect.suspend(() => {
  const figure = encodePng(
    fillRectRgba(createBlankRgba(400, 300), { left: 50, top: 50, right: 350, bottom: 250 }, 32),
  );

  return buildStreamPdfBytes("Ink proof", [
    { kind: "captioned", png: figure, heading: "Section 2", lines: ["Rollout."] },
    { kind: "captioned", png: figure, heading: "Section 6", lines: ["Stop conditions."] },
  ]);
});

/** A PDF with plan-02 ink on page 0 and plan-06 ink on page 1, and both pages' references. */
const markedPages = Effect.gen(function* () {
  const device = yield* SupernoteDevice.make();
  const bytes = yield* twoPagePdf;
  const pdfPath = yield* device.writeExternalFile("Document/Manual/plan.pdf", bytes);

  device.open(pdfPath, 0);
  yield* device.writeFixtureOn(0, "plan-02", pdfPath);
  yield* device.writeFixtureOn(1, "plan-06", pdfPath);

  const first = yield* device.renderPageReferences(0, pdfPath);
  const second = yield* device.renderPageReferences(1, pdfPath);

  return { first, second };
});

const refusedWith = (effect: ReturnType<typeof proveInkReceived>, fragment: string) =>
  Effect.map(Effect.flip(effect), (error) => {
    assert.match(error.message, new RegExp(fragment, "u"));
  });

describe("proveInkReceived", () => {
  it("passes the marked page, with all three controls refused", () =>
    runTest(
      Effect.gen(function* () {
        const { first, second } = yield* markedPages;

        const report = yield* proveInkReceived({
          label: "page 1",
          received: first.marked,
          references: first,
          otherPages: [second],
        });

        assert.ok(report.inkPixels > 0);
      }),
    ));

  it("fails on a missing stroke, on ink from another page, and on a page claimed as another", () =>
    runTest(
      Effect.gen(function* () {
        const { first, second } = yield* markedPages;

        yield* refusedWith(
          proveInkReceived({
            label: "blank",
            received: first.blank,
            references: first,
            otherPages: [],
          }),
          "blank: ink_missing",
        );

        yield* refusedWith(
          proveInkReceived({
            label: "wrong ink",
            received: second.marked,
            references: first,
            otherPages: [],
          }),
          "wrong ink: (ink_missing|page_differs)",
        );

        // The image of page 2 passes as page 2, but must not pass as page 1 too.
        yield* refusedWith(
          proveInkReceived({
            label: "claimed",
            received: second.marked,
            references: second,
            otherPages: [second],
          }),
          "claimed: the check against other page 1 passed",
        );
      }),
    ));

  it("proves a lasso crop against both references cut to the same rectangle", () =>
    runTest(
      Effect.gen(function* () {
        const { first } = yield* markedPages;
        const rect = { left: 0, top: 0, right: 1404, bottom: 936 };
        const cropped = yield* cropReferences(first, rect);

        yield* proveInkReceived({
          label: "crop",
          received: cropped.marked,
          references: cropped,
          otherPages: [],
        });

        yield* refusedWith(
          proveInkReceived({
            label: "crop",
            received: first.marked,
            references: cropped,
            otherPages: [],
          }),
          "crop: size_mismatch",
        );
      }),
    ));
});

/** `page` with a black square of `side` pixels at (`left`, `top`). */
const withSquare = (page: RgbaImage, left: number, top: number, side: number) => {
  const out = cloneRgba(page);

  for (let row = top; row < top + side; row += 1) {
    for (let col = left; col < left + side; col += 1) {
      out.data.fill(0, (row * out.width + col) * 4, (row * out.width + col) * 4 + 3);
    }
  }

  return out;
};

describe("compareInk", () => {
  const blank = createBlankRgba(200, 200);
  const inked = withSquare(blank, 20, 20, 30);

  it("accepts the inked page", () => {
    const check = compareInk(encodePng(inked), blank, inked);

    assert.equal(check.reached, true, check.detail);
    assert.equal(check.inkPixels, 900);
  });

  it("refuses the blank page, the strokes never saved", () => {
    const check = compareInk(encodePng(blank), blank, inked);

    assert.equal(check.reached, false);
    assert.equal(check.inked, 0);
  });

  it("refuses ink somewhere else on the page", () => {
    const check = compareInk(encodePng(withSquare(blank, 120, 120, 30)), blank, inked);

    assert.equal(check.reached, false);
    assert.equal(check.stray, 900);
  });

  it("refuses an image of another size", () => {
    const check = compareInk(encodePng(createBlankRgba(100, 100)), blank, inked);

    assert.equal(check.reached, false);
  });

  it("refuses a stray dot as handwriting", () => {
    const dot = withSquare(blank, 20, 20, 5);
    const check = compareInk(encodePng(dot), blank, dot);

    assert.equal(check.reached, false);
  });
});
