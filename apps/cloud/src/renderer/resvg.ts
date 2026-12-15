// resvg compiled to WebAssembly, with its own font: a Worker has neither native modules nor system
// fonts. Only the renderer Worker loads this module, and only inside workerd: Node cannot import
// these files, so the stack (alchemy.run.ts) must not reach it statically.

import { initWasm, Resvg } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import bold from "dejavu-fonts-ttf/ttf/DejaVuSansMono-Bold.ttf";
import regular from "dejavu-fonts-ttf/ttf/DejaVuSansMono.ttf";
import { Effect, Stream } from "effect";
import * as Arr from "effect/Array";

import { RenderFailed, type RenderImage, type RenderJob } from "./contract.ts";
import { FONT_FAMILY } from "./limits.ts";
import { encodePng, pngRows } from "./png.ts";

const OPTIONS = {
  font: {
    fontBuffers: [new Uint8Array(regular), new Uint8Array(bold)],
    defaultFontFamily: FONT_FAMILY,
    monospaceFamily: FONT_FAMILY,
  },
  background: "#ffffff",
};

const failed = (cause: unknown) =>
  RenderFailed.make({ message: "resvg could not draw the section", cause });

/** Runs `use` on something in WebAssembly memory, then frees it: the memory itself never shrinks. */
const freeing = <A extends { readonly free: () => void }, B>(make: () => A, use: (made: A) => B) =>
  Effect.acquireUseRelease(
    Effect.try({ try: make, catch: failed }),
    (made) => Effect.try({ try: () => use(made), catch: failed }),
    (made) => Effect.sync(() => made.free()),
  );

const pixelsOf = (svg: string, images: ReadonlyArray<RenderImage>) =>
  freeing(
    () => new Resvg(svg, OPTIONS),
    (resvg) => {
      Arr.forEach(images, ({ href, png }) => resvg.resolveImage(href, png));

      const image = resvg.render();
      const { pixels } = image;

      image.free();

      return pixels;
    },
  );

/** Draws the job a band at a time and returns its PNG. */
export const draw = Effect.fn("Resvg.draw")(({ bands, images, width }: RenderJob) =>
  encodePng(
    { width, height: Arr.reduce(bands, 0, (height, band) => height + band.rows) },
    Stream.mapEffect(Stream.fromIterable(bands), ({ svg }) =>
      Effect.map(pixelsOf(svg, images), (pixels) => pngRows(pixels, width)),
    ),
    failed,
  ),
);

/** Compiled once per isolate. */
export const load = Effect.tryPromise({ try: () => initWasm(resvgWasm), catch: failed });
