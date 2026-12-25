import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";

import { Option } from "effect";
import * as Arr from "effect/Array";

import { paeth, type ParsedPng } from "../src/files/pngCodec.ts";
import { scanRows } from "../src/files/pngRows.ts";

const WIDTH = 23;

const HEIGHT = 15;

const STRIDE = WIDTH * 3;

/** What each PNG filter (its index) adds to a byte. */
const PREDICTORS = [
  () => 0,
  (left: number) => left,
  (_left: number, above: number) => above,
  (left: number, above: number) => Math.floor((left + above) / 2),
  paeth,
];

/** Repeatable samples that use the whole range. */
const SAMPLES = Uint8Array.from(
  { length: STRIDE * HEIGHT },
  (_, index) => (index * 73 + (index % 11) * 41 + (index >> 4) * 97) % 256,
);

const sampleAt = (x: number, y: number): number =>
  x < 0 || y < 0 ? 0 : (SAMPLES[y * STRIDE + x] ?? 0);

/** SAMPLES as an RGB PNG whose rows have the filters `filterOf` names, encoded as if known. */
const filtered = (filterOf: (y: number) => number): ParsedPng => {
  const raw = new Uint8Array((STRIDE + 1) * HEIGHT);

  for (let y = 0; y < HEIGHT; y += 1) {
    const filter = filterOf(y);

    raw[y * (STRIDE + 1)] = filter;

    for (let x = 0; x < STRIDE; x += 1) {
      const predicted =
        PREDICTORS[filter]?.(sampleAt(x - 3, y), sampleAt(x, y - 1), sampleAt(x - 3, y - 1)) ?? 0;

      raw[y * (STRIDE + 1) + 1 + x] = sampleAt(x, y) - predicted;
    }
  }

  return {
    width: WIDTH,
    height: HEIGHT,
    bitDepth: 8,
    colorType: 2,
    compression: 0,
    filter: 0,
    interlace: 0,
    palette: Option.none(),
    trns: Option.none(),
    idat: deflateSync(raw),
  };
};

describe("PNG rows", () => {
  for (const filter of Arr.range(0, PREDICTORS.length - 1)) {
    it(`undoes filter ${filter} on the first row and on the rows after any other filter`, () => {
      const rows: Array<ReadonlyArray<number>> = [];

      return scanRows(
        filtered((y) => (y % 2 === 0 ? filter : (y >> 1) % PREDICTORS.length)),
        (row) => rows.push([...row]),
      ).then(() => assert.deepEqual(rows.flat(), [...SAMPLES]));
    });
  }

  it("refuses a filter that PNG does not have", () =>
    assert.rejects(
      scanRows(
        filtered(() => 5),
        () => undefined,
      ),
      /Invalid PNG filter 5/u,
    ));
});
