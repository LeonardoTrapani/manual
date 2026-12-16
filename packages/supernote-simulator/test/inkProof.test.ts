import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { compareInk } from "../src/inkProof.ts";
import { cloneRgba, createBlankRgba, encodePng } from "../src/png.ts";
import type { RgbaImage } from "../src/types.ts";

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
