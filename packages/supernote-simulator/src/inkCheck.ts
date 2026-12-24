/**
 * Checks that the handwriting on a page is in the image an agent received, where it was drawn.
 *
 * The received image is compared with the page without ink and with its ink, after scaling both to
 * its size. Tolerances: antialiasing and stroke thickness may move an edge by 0.25% of the image
 * width (at least 2 px, so 4 px on a 1404 px page), and brightness may differ by the contrasts below.
 * No pixel may fall outside them, so one missing dot is enough to fail.
 *
 * Ink within that tolerance of a part of the page already as dark as ink (or, for white ink, as
 * light) is excused, since a thinner stroke may run there unseen. So at least half of the ink must
 * lie elsewhere, where its absence shows: otherwise the page without its ink would pass too.
 */

import { Effect, Schema } from "effect";

import { decodePng, scaleRgba } from "./png.ts";
import type { PageSize, Rect, RgbaImage } from "./types.ts";

const TOLERANCE_OF_WIDTH = 0.0025;

const MIN_TOLERANCE_PX = 2;

/** Smaller images lose thin strokes, so they cannot prove anything. */
const MIN_SCALE = 0.5;

const MAX_SCALE = 2;

const MAX_ROUNDING_PX = 2;

/**
 * Share of the ink that must lie away from parts of the page as dark as ink (or, for white ink, as
 * light), so that the check can tell the marked page from the page without it. Thin ink on a black
 * button, all of it within the tolerance of black, has none; ink on paper has nearly all of it.
 */
const MIN_VISIBLE_SHARE = 0.5;

/** Brightness change (0 to 255) from which a pixel of the marked page counts as ink. */
const REFERENCE_CONTRAST = 64;

/** Brightness change, in the same direction, that the received image must show for that ink. */
const RECEIVED_CONTRAST = 32;

/** Brightness difference allowed between the received and the marked page. */
const PAGE_CONTRAST = 64;

export class InkCheckError extends Schema.TaggedError<
  InkCheckError,
  { readonly brand: unique symbol }
>()("InkCheckError", {
  reason: Schema.Literals([
    "unreadable_image",
    "size_mismatch",
    "no_ink_in_reference",
    "ink_hidden",
    "ink_missing",
    "page_differs",
  ]),
  message: Schema.String,
}) {}

export interface PageReferences {
  readonly blank: Uint8Array;
  readonly marked: Uint8Array;
}

export interface InkCheckReport {
  readonly inkPixels: number;
  /** Ink pixels away from the dark parts of the page, so checked without an excuse. */
  readonly visibleInkPixels: number;
  readonly tolerancePx: number;
}

interface GrayImage extends PageSize {
  readonly data: Uint8Array;
}

interface LocalRange {
  readonly low: Uint8Array;
  readonly high: Uint8Array;
}

const at = (data: Uint8Array, index: number): number => data[index] ?? 0;

function decodeImage(name: string, png: Uint8Array): Effect.Effect<RgbaImage, InkCheckError> {
  return Effect.try({
    try: () => decodePng(png),
    catch: (cause) =>
      InkCheckError.make({
        reason: "unreadable_image",
        message: `The ${name} image cannot be read: ${String(cause)}`,
      }),
  });
}

/** Brightness of each pixel on white paper. */
function toGray(img: RgbaImage): GrayImage {
  const data = new Uint8Array(img.width * img.height);

  for (let i = 0; i < data.length; i += 1) {
    const src = i * 4;
    const alpha = at(img.data, src + 3) / 255;

    const brightness =
      0.299 * at(img.data, src) + 0.587 * at(img.data, src + 1) + 0.114 * at(img.data, src + 2);

    data[i] = Math.round(brightness * alpha + 255 * (1 - alpha));
  }

  return { width: img.width, height: img.height, data };
}

/**
 * Highest value within `radius` of each pixel along one axis. Each pass joins two runs of pixels that
 * are already joined, so a window of 9 takes four passes instead of nine comparisons per pixel.
 */
function spreadHighest(
  data: Uint8Array,
  size: PageSize,
  radius: number,
  axis: "x" | "y",
): Uint8Array {
  const { width, height } = size;
  const step = axis === "x" ? 1 : width;
  const window = 2 * radius + 1;
  // The highest value from each pixel onwards, as far as the passes so far reach.
  const onwards = new Uint8Array(data);
  let reach = 1;

  while (reach < window) {
    const shift = Math.min(reach, window - reach);
    const lastX = axis === "x" ? width - shift : width;
    const lastY = axis === "y" ? height - shift : height;

    for (let y = 0; y < lastY; y += 1) {
      for (let i = y * width; i < y * width + lastX; i += 1) {
        const next = at(onwards, i + shift * step);

        if (next > at(onwards, i)) onwards[i] = next;
      }
    }

    reach += shift;
  }

  // A window starts `radius` before its pixel, or at the edge, where it is that much shorter.
  const result = new Uint8Array(data.length);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const before = axis === "x" ? x : y;

      if (before >= radius) {
        result[index] = at(onwards, index - radius * step);
        continue;
      }

      const after = Math.min(radius, axis === "x" ? width - 1 - x : height - 1 - y);
      let highest = 0;

      for (let i = index - before * step; i <= index + after * step; i += step)
        highest = Math.max(highest, at(data, i));

      result[index] = highest;
    }
  }

  return result;
}

/** Highest value in the square of `radius` around each pixel. */
export function localHighest(data: Uint8Array, size: PageSize, radius: number): Uint8Array {
  return spreadHighest(spreadHighest(data, size, radius, "x"), size, radius, "y");
}

/** Lowest and highest value in the square of `radius` around each pixel. */
export function localRange(data: Uint8Array, size: PageSize, radius: number): LocalRange {
  const inverted = data.map((value) => 255 - value);

  return {
    low: localHighest(inverted, size, radius).map((value) => 255 - value),
    high: localHighest(data, size, radius),
  };
}

function isOutside(value: number, low: number, high: number): boolean {
  return value < low - PAGE_CONTRAST || value > high + PAGE_CONTRAST;
}

/** Marks with 1 the pixels that are darker (or, for white ink, lighter) than the blank page. */
function inkMask(
  img: GrayImage,
  blank: GrayImage,
  contrast: number,
  ink: "dark" | "white",
): Uint8Array {
  const sign = ink === "dark" ? -1 : 1;

  return img.data.map((value, i) => ((value - at(blank.data, i)) * sign >= contrast ? 1 : 0));
}

/** Marks with 1 the pixels too dark (or, for white ink, too light) on the blank page to show ink. */
function hiddenMask(blank: GrayImage, ink: "dark" | "white"): Uint8Array {
  return blank.data.map((value) =>
    (ink === "dark" ? value < RECEIVED_CONTRAST : value > 255 - RECEIVED_CONTRAST) ? 1 : 0,
  );
}

class PixelTally {
  count = 0;
  private area: Rect = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  private readonly width: number;

  constructor(width: number) {
    this.width = width;
  }

  add(index: number): void {
    const x = index % this.width;
    const y = Math.floor(index / this.width);
    this.count += 1;
    this.area = {
      left: Math.min(this.area.left, x),
      top: Math.min(this.area.top, y),
      right: Math.max(this.area.right, x),
      bottom: Math.max(this.area.bottom, y),
    };
  }

  describe(): string {
    const { left, top, right, bottom } = this.area;

    return `${this.count} px between (${left}, ${top}) and (${right}, ${bottom})`;
  }
}

function compareInk(
  images: { readonly received: GrayImage; readonly blank: GrayImage; readonly marked: GrayImage },
  tolerancePx: number,
): Effect.Effect<InkCheckReport, InkCheckError> {
  const { received, blank, marked } = images;
  const missing = new PixelTally(received.width);
  const different = new PixelTally(received.width);
  const isInk = new Uint8Array(received.data.length);
  let inkPixels = 0;
  let visibleInkPixels = 0;

  for (const ink of ["dark", "white"] as const) {
    const expected = inkMask(marked, blank, REFERENCE_CONTRAST, ink);

    if (!expected.includes(1)) continue;

    // Where the page is already as dark as ink (or, for white ink, as light), a stroke cannot show.
    // A thinner received stroke may run there unseen while the marked page's wider one shows beside it.
    const hidden = hiddenMask(blank, ink);

    const receivedInk = inkMask(received, blank, RECEIVED_CONTRAST, ink).map((value, i) =>
      Math.max(value, at(hidden, i)),
    );

    const found = localHighest(receivedInk, received, tolerancePx);
    const excused = localHighest(hidden, received, tolerancePx);

    for (let i = 0; i < expected.length; i += 1) {
      if (at(expected, i) === 0) continue;

      isInk[i] = 1;
      inkPixels += 1;

      if (at(excused, i) === 0) visibleInkPixels += 1;

      if (at(found, i) === 0) missing.add(i);
    }
  }

  if (inkPixels === 0) {
    return Effect.fail(
      InkCheckError.make({
        reason: "no_ink_in_reference",
        message: "The marked page shows no ink, so there is nothing to look for",
      }),
    );
  }

  // Excused ink proves nothing: an image without it passes too.
  if (visibleInkPixels < inkPixels * MIN_VISIBLE_SHARE) {
    return Effect.fail(
      InkCheckError.make({
        reason: "ink_hidden",
        message:
          `Of ${inkPixels} px of ink, only ${visibleInkPixels} px lie away from parts of the page ` +
          "as dark as ink, so a page without it cannot be told apart",
      }),
    );
  }

  if (missing.count > 0) {
    return Effect.fail(
      InkCheckError.make({
        reason: "ink_missing",
        message: `Of ${inkPixels} px of ink, the received image lacks ${missing.describe()}`,
      }),
    );
  }

  const receivedRange = localRange(received.data, received, tolerancePx);
  const markedRange = localRange(marked.data, received, tolerancePx);
  const blankRange = localRange(blank.data, received, tolerancePx);
  const nearInk = localHighest(isInk, received, tolerancePx);

  // Thinner or thicker strokes open or close small gaps where they cross. So a pixel may have any
  // value between paper and ink, and near ink a closed gap is no loss; the ink was checked above.
  for (let i = 0; i < isInk.length; i += 1) {
    const isAdded = isOutside(
      at(received.data, i),
      Math.min(at(markedRange.low, i), at(blankRange.low, i)),
      Math.max(at(markedRange.high, i), at(blankRange.high, i)),
    );

    const isLost =
      at(nearInk, i) === 0 &&
      isOutside(at(marked.data, i), at(receivedRange.low, i), at(receivedRange.high, i));

    if (isAdded || isLost) different.add(i);
  }

  if (different.count > 0) {
    return Effect.fail(
      InkCheckError.make({
        reason: "page_differs",
        message: `The received image is not the marked page: ${different.describe()} differ`,
      }),
    );
  }

  return Effect.succeed({ inkPixels, visibleInkPixels, tolerancePx });
}

/**
 * Succeeds when `received` is the marked page: every visible stroke where it was drawn, nothing
 * else added, and the same page behind it. For a lasso image, crop both references first.
 */
export function checkInkReceived(
  received: Uint8Array,
  references: PageReferences,
): Effect.Effect<InkCheckReport, InkCheckError> {
  return Effect.gen(function* () {
    const image = yield* decodeImage("received", received);
    const blank = yield* decodeImage("blank", references.blank);
    const marked = yield* decodeImage("marked", references.marked);
    const scale = image.width / marked.width;
    const isSamePage = blank.width === marked.width && blank.height === marked.height;
    const hasSameProportions = Math.abs(image.height - marked.height * scale) <= MAX_ROUNDING_PX;

    if (!isSamePage || !hasSameProportions || scale < MIN_SCALE || scale > MAX_SCALE) {
      return yield* InkCheckError.make({
        reason: "size_mismatch",
        message:
          `Cannot compare ${image.width}x${image.height} received with ` +
          `${blank.width}x${blank.height} blank and ${marked.width}x${marked.height} marked`,
      });
    }

    return yield* compareInk(
      {
        received: toGray(image),
        blank: toGray(scaleRgba(blank, image.width, image.height)),
        marked: toGray(scaleRgba(marked, image.width, image.height)),
      },
      Math.max(MIN_TOLERANCE_PX, Math.round(image.width * TOLERANCE_OF_WIDTH)),
    );
  }).pipe(Effect.withSpan("InkCheck.checkInkReceived"));
}
