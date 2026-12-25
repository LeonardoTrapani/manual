// The pixel loops that every image the simulator reads goes through, against their plain definitions.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";

import * as Arr from "effect/Array";

import { localRange } from "../src/inkCheck.ts";
import { createBlankRgba, decodePng, encodePng } from "../src/png.ts";

/** Repeatable bytes that use the whole range. */
const noise = (length: number, seed: number): Uint8Array => {
  let state = seed;

  return Uint8Array.from({ length }, () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;

    return state >>> 24;
  });
};

const paeth = (left: number, above: number, corner: number): number => {
  const estimate = left + above - corner;

  // The first of the nearest wins, as the PNG specification says.
  return Arr.reduce([above, corner], left, (best, value) =>
    Math.abs(estimate - value) < Math.abs(estimate - best) ? value : best,
  );
};

/** What each PNG filter (its index) adds to a byte. */
const PREDICTORS = [
  () => 0,
  (left: number) => left,
  (_left: number, above: number) => above,
  (left: number, above: number) => Math.floor((left + above) / 2),
  paeth,
];

const COLOR_TYPES = [
  { colorType: 6, bpp: 4, rgba: ([r = 0, g = 0, b = 0, a = 0]: Uint8Array) => [r, g, b, a] },
  { colorType: 2, bpp: 3, rgba: ([r = 0, g = 0, b = 0]: Uint8Array) => [r, g, b, 255] },
  { colorType: 4, bpp: 2, rgba: ([gray = 0, a = 0]: Uint8Array) => [gray, gray, gray, a] },
  { colorType: 0, bpp: 1, rgba: ([gray = 0]: Uint8Array) => [gray, gray, gray, 255] },
];

/** A PNG of `pixels` whose rows take the filters in turn. */
function filteredPng(pixels: Uint8Array, size: { width: number; height: number }, bpp: number) {
  const stride = size.width * bpp;
  const raw = new Uint8Array((stride + 1) * size.height);

  for (let y = 0; y < size.height; y += 1) {
    const filter = y % PREDICTORS.length;
    raw[y * (stride + 1)] = filter;

    for (let i = 0; i < stride; i += 1) {
      const index = y * stride + i;
      const left = i >= bpp ? (pixels[index - bpp] ?? 0) : 0;
      const above = y > 0 ? (pixels[index - stride] ?? 0) : 0;
      const corner = i >= bpp && y > 0 ? (pixels[index - stride - bpp] ?? 0) : 0;
      const predicted = PREDICTORS[filter]?.(left, above, corner) ?? 0;
      raw[y * (stride + 1) + 1 + i] = (pixels[index] ?? 0) - predicted;
    }
  }

  return deflateSync(raw);
}

describe("decodePng", () => {
  for (const { bpp, colorType, rgba } of COLOR_TYPES) {
    it(`undoes every row filter for colour type ${colorType}`, () => {
      for (const size of [
        { width: 1, height: 1 },
        { width: 3, height: 11 },
        { width: 41, height: 12 },
      ]) {
        const pixels = noise(size.width * size.height * bpp, 7);
        const body = filteredPng(pixels, size, bpp);
        // The signature and header (33 bytes) of a PNG of this size, with another colour type.
        const header = encodePng(createBlankRgba(size.width, size.height)).subarray(0, 33);
        header[25] = colorType;
        const idat = Buffer.alloc(8);
        idat.writeUInt32BE(body.length, 0);
        idat.write("IDAT", 4, "ascii");

        const { data } = decodePng(Buffer.concat([header, idat, body, Buffer.alloc(4)]));

        const expected = Arr.flatMap(Arr.range(0, size.width * size.height - 1), (index) =>
          rgba(pixels.subarray(index * bpp, (index + 1) * bpp)),
        );

        assert.deepEqual([...data], expected);
      }
    });
  }
});

describe("localRange", () => {
  it("is the lowest and highest value of the square around each pixel, cut at the edges", () => {
    for (const size of [
      { width: 1, height: 1 },
      { width: 2, height: 9 },
      { width: 23, height: 17 },
    ]) {
      const data = noise(size.width * size.height, 11);

      for (const radius of [1, 2, 3, 4, 7]) {
        const range = localRange(data, size, radius);

        for (let y = 0; y < size.height; y += 1) {
          for (let x = 0; x < size.width; x += 1) {
            const around: Array<number> = [];

            for (
              let v = Math.max(0, y - radius);
              v <= Math.min(size.height - 1, y + radius);
              v += 1
            )
              for (
                let u = Math.max(0, x - radius);
                u <= Math.min(size.width - 1, x + radius);
                u += 1
              )
                around.push(data[v * size.width + u] ?? 0);

            const index = y * size.width + x;
            assert.deepEqual(
              [range.low[index], range.high[index]],
              [Math.min(...around), Math.max(...around)],
              `radius ${radius} at (${x}, ${y})`,
            );
          }
        }
      }
    }
  });
});
