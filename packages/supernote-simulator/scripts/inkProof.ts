/**
 * The ink check of a scenario that sends ink: the image the agent received must be the page as the
 * user marked it, and three wrong images must be refused, so a pass is not an accident of the
 * tolerance: the page without its ink, the same ink moved by 8 px, and the image checked against
 * another page that also carries ink.
 */

import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";

import {
  checkInkReceived,
  type InkCheckError,
  type InkCheckReport,
  type PageReferences,
} from "../src/inkCheck.ts";
import { cropRgba, decodePng, encodePng } from "../src/png.ts";
import type { Rect, RgbaImage } from "../src/types.ts";

export class InkProofError extends Schema.TaggedError<
  InkProofError,
  { readonly brand: unique symbol }
>()("InkProofError", {
  message: Schema.String,
}) {}

/** How far the "moved" control shifts the ink, beyond the 2 px the check tolerates. */
const MOVED_PX = 8;

const decoded = (name: string, png: Uint8Array) =>
  Effect.try({
    try: () => decodePng(png),
    catch: (cause) => InkProofError.make({ message: `${name}: ${String(cause)}` }),
  });

/** Both references cut to the lasso rectangle, as the device cuts the lasso image. */
export const cropReferences = (references: PageReferences, rect: Rect) =>
  Effect.gen(function* () {
    const blank = yield* decoded("blank", references.blank);
    const marked = yield* decoded("marked", references.marked);

    return {
      blank: new Uint8Array(encodePng(cropRgba(blank, rect))),
      marked: new Uint8Array(encodePng(cropRgba(marked, rect))),
    } satisfies PageReferences;
  });

const samePixel = (a: RgbaImage, b: RgbaImage, offset: number) =>
  a.data[offset] === b.data[offset] &&
  a.data[offset + 1] === b.data[offset + 1] &&
  a.data[offset + 2] === b.data[offset + 2];

/** The marked page with every ink pixel moved `MOVED_PX` right and down: same ink, wrong place. */
const movedInk = (references: PageReferences) =>
  Effect.gen(function* () {
    const blank = yield* decoded("blank", references.blank);
    const marked = yield* decoded("marked", references.marked);
    const data = new Uint8Array(blank.data);

    for (let y = 0; y + MOVED_PX < blank.height; y += 1) {
      for (let x = 0; x + MOVED_PX < blank.width; x += 1) {
        const from = (y * blank.width + x) * 4;

        if (!samePixel(blank, marked, from)) {
          const to = ((y + MOVED_PX) * blank.width + x + MOVED_PX) * 4;

          data.set(marked.data.subarray(from, from + 4), to);
        }
      }
    }

    return new Uint8Array(encodePng({ width: blank.width, height: blank.height, data }));
  });

const refused = (
  label: string,
  control: string,
  image: Uint8Array,
  references: PageReferences,
  reasons: ReadonlyArray<InkCheckError["reason"]>,
) =>
  Effect.gen(function* () {
    const outcome = yield* Effect.result(checkInkReceived(image, references));

    if (Result.isSuccess(outcome)) {
      return yield* InkProofError.make({
        message: `${label}: the ${control} passed the ink check`,
      });
    }

    if (!Arr.contains(reasons, outcome.failure.reason)) {
      return yield* InkProofError.make({
        message: `${label}: the ${control} failed with ${outcome.failure.reason}, not ${Arr.join(reasons, " or ")}`,
      });
    }
  });

/**
 * Proves the received image carries the user's ink where it was drawn. `otherPages` are references
 * of other pages with ink, of the same size; each must refuse the image.
 */
export const proveInkReceived = (params: {
  readonly label: string;
  readonly received: Uint8Array;
  readonly references: PageReferences;
  readonly otherPages: ReadonlyArray<PageReferences>;
}): Effect.Effect<InkCheckReport, InkProofError> =>
  Effect.gen(function* () {
    const { label, received, references } = params;

    const report = yield* checkInkReceived(received, references).pipe(
      Effect.mapError((error) =>
        InkProofError.make({ message: `${label}: ${error.reason}: ${error.message}` }),
      ),
    );

    yield* refused(label, "page without ink", references.blank, references, ["ink_missing"]);

    const moved = yield* movedInk(references);

    yield* refused(label, `ink moved ${MOVED_PX} px`, moved, references, [
      "ink_missing",
      "page_differs",
    ]);

    yield* Effect.forEach(
      params.otherPages,
      (other, index) =>
        refused(label, `check against other page ${index + 1}`, received, other, [
          "ink_missing",
          "page_differs",
        ]),
      { concurrency: 1 },
    );

    return report;
  });
