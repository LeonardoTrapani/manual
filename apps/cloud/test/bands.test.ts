import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Option, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { normalizeSource } from "manual/src/core/document.ts";
import { pngInfo } from "manual/src/render/png.ts";
import { layoutSection } from "manual/src/render/render.ts";

import { BAND_ROWS, CLOUD_LIMITS, FONT_FAMILY } from "../src/renderer/limits.ts";
import { encodePng, pngRows } from "manual/src/render/pngStream.ts";
import figureSection from "./fixtures/figureSection.json" with { type: "json" };

/**
 * The renderer draws a section a band at a time, to fit an isolate. These check, with the same resvg
 * and fonts but outside workerd, that nobody can tell.
 */

const bytesOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.readFile(`${import.meta.dirname}/../node_modules/${file}`);
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

const OPTIONS = {
  font: {
    fontBuffers: [
      await bytesOf("dejavu-fonts-ttf/ttf/DejaVuSansMono.ttf"),
      await bytesOf("dejavu-fonts-ttf/ttf/DejaVuSansMono-Bold.ttf"),
    ],
    defaultFontFamily: FONT_FAMILY,
    monospaceFamily: FONT_FAMILY,
  },
  background: "#ffffff",
};

class Unreadable extends Schema.TaggedError<Unreadable, { readonly brand: unique symbol }>()(
  "Unreadable",
  { cause: Schema.Defect() },
) {}

const draw = (svg: string) => new Uint8Array(new Resvg(svg, OPTIONS).render().pixels);

/** Longer than three bands; some hold a part of the figure, and some nothing of it. */
const longSection = () => {
  const body = Arr.join(
    Arr.makeBy(30, (line) => `${line}. ${figureSection.body}`),
    "\n\n",
  );

  const { sections } = normalizeSource("Fasce", [{ ...figureSection, body }]);

  return Option.getOrThrow(Arr.head(sections));
};

/** Pixels whose ink differs enough to see. */
const visiblyDifferent = (one: Uint8Array, other: Uint8Array) =>
  Arr.countBy(Array.from(one), (value, at) => Math.abs(value - (other[at] ?? 0)) > 32);

describe("A section drawn in bands", () => {
  before(() => bytesOf("@resvg/resvg-wasm/index_bg.wasm").then(initWasm));

  const layout = layoutSection(
    {
      docTitle: "Fasce",
      documentId: "doc_x",
      revision: 1,
      section: longSection(),
      annotationImage: () => null,
    },
    FONT_FAMILY,
    { limits: CLOUD_LIMITS, href: (id) => id },
  );

  const tops = Arr.filter(
    Arr.makeBy(Math.ceil(layout.height / BAND_ROWS), (band) => band * BAND_ROWS),
    (top) => top < layout.height,
  );

  const bands = () =>
    Arr.map(tops, (top) => draw(layout.band(top, Math.min(BAND_ROWS, layout.height - top))));

  it("looks the same as drawn whole, a figure across the edges included", () => {
    assert.ok(tops.length > 3, `${tops.length} bands`);

    const different = visiblyDifferent(Buffer.concat(bands()), draw(layout.svg));

    assert.ok(different < 50, `${different} channels differ`);
  });

  it("becomes one PNG with exactly the rows it was given", () =>
    Effect.gen(function* () {
      const rows = Arr.map(bands(), (pixels) => pngRows(pixels, layout.width));

      const png = yield* encodePng(
        { width: layout.width, height: layout.height },
        Stream.fromIterable(rows),
        (cause) => Unreadable.make({ cause }),
      );

      const size = Option.getOrThrow(pngInfo(png));

      assert.deepEqual([size.width, size.height], [layout.width, layout.height]);

      const view = Buffer.from(png);

      const data = Arr.unfold(8, (at) => {
        if (at >= view.byteLength) return Option.none();

        const length = view.readUInt32BE(at);
        const type = view.toString("latin1", at + 4, at + 8);
        const body = view.subarray(at + 8, at + 8 + length);

        return Option.some([{ type, body }, at + length + 12] as const);
      });

      const compressed = Arr.filter(data, ({ type }) => type === "IDAT");
      const inflated = inflateSync(Buffer.concat(Arr.map(compressed, ({ body }) => body)));

      assert.ok(inflated.equals(Buffer.concat(rows)));
    }).pipe(Effect.runPromise));

  it("fails as a whole when a band can not be drawn", () =>
    Effect.gen(function* () {
      const failure = yield* encodePng(
        { width: 1, height: 2 },
        Stream.concat(
          Stream.succeed(Uint8Array.of(0, 1, 2, 3)),
          Stream.fail(Unreadable.make({ cause: "band" })),
        ),
        (cause) => Unreadable.make({ cause }),
      ).pipe(Effect.flip);

      assert.equal(failure._tag, "Unreadable");
    }).pipe(Effect.runPromise));
});
