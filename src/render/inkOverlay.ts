// The tablet's strokes drawn over the page image it sent, for the agent. The plugin draws its own
// copy of the ink into that image, but plugins before 0.1.0-alpha.3 drew it white (an unsigned
// colour saturated at the JS→Java bridge), so the agent saw a blank page. The stroke JSON next to
// the image is always right: drawing it again, in one colour, shows every mark whatever the image
// holds. Pure: the SVG goes to the platform's Rasterizer (resvg, native or WebAssembly).

import { Option, Predicate, Result, Schema } from "effect";
import * as Arr from "effect/Array";

/** Bumped whenever the drawing changes, so that cached composites are made again. */
export const COMPOSITE_VERSION = "ink-composite-1";

/**
 * The ink colour. It is drawn over the unchanged page, which may hold red of its own (a chart, a
 * highlight), so the agent is told to ask the user when a mark is unclear (src/mcp/server.ts).
 */
const INK_COLOUR = "#E00000";

const INK_LIMITS = {
  /** Stroke JSON longer than this is not parsed: the protocol accepts 512 KiB per upload. */
  maxChars: 1024 * 1024,
  maxStrokes: 20_000,
  maxPoints: 250_000,
  /** Images larger than this are sent as they are: the renderer decodes one whole, 4 bytes a pixel. */
  maxPixels: 8_000_000,
} as const;

type Point = readonly [number, number];

export interface InkStroke {
  readonly width: number;
  readonly segments: ReadonlyArray<ReadonlyArray<Point>>;
}

/** How stroke coordinates map to image pixels: `(x - offsetX) * scaleX`. */
export interface InkPlacement {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export const IDENTITY_PLACEMENT: InkPlacement = { offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1 };

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/** Why strokes could not be drawn, in words for the agent. */
export type InkRefusal = string;

const DEFAULT_WIDTH = 3;

const MIN_WIDTH = 1.5;

const MAX_WIDTH = 48;

type Json = Schema.Json;

type JsonObject = { readonly [key: string]: Json };

const jsonOf = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** A JSON array: its items are JSON, which `Arr.isArray` alone does not say. */
const isList = (value: Json): value is ReadonlyArray<Json> => Arr.isArray(value);

const isObject = (value: Json): value is JsonObject =>
  value !== null && Predicate.isObject(value) && !isList(value);

const asObject = (value: Json): Option.Option<JsonObject> =>
  isObject(value) ? Option.some(value) : Option.none();

const asList = (value: Option.Option<Json>): ReadonlyArray<Json> =>
  Option.getOrElse(Option.filter(value, isList), () => []);

const field = (fields: JsonObject, key: string): Option.Option<Json> =>
  Option.fromUndefinedOr(fields[key]);

const finite = (value: Option.Option<Json>): Option.Option<number> =>
  Option.flatMap(value, (number) =>
    Predicate.isNumber(number) && Number.isFinite(number) ? Option.some(number) : Option.none(),
  );

const pointOf = (value: Json): Option.Option<Point> => {
  if (isList(value)) {
    return Option.zipWith(finite(Arr.get(value, 0)), finite(Arr.get(value, 1)), (x, y): Point => [
      x,
      y,
    ]);
  }

  return Option.flatMap(asObject(value), (point) =>
    Option.zipWith(finite(field(point, "x")), finite(field(point, "y")), (x, y): Point => [x, y]),
  );
};

/**
 * A stroke's segments: as buildReviewInkJson writes it (`{width, segments}`), as one list of points
 * (`{points}`), or a bare list of points.
 */
const segmentsOf = (stroke: Json): ReadonlyArray<Json> =>
  isList(stroke)
    ? [stroke]
    : Option.match(asObject(stroke), {
        onNone: () => [],
        onSome: (fields) =>
          Option.match(Option.filter(field(fields, "segments"), isList), {
            onNone: () => [asList(field(fields, "points"))],
            onSome: (segments) => segments,
          }),
      });

const widthOf = (stroke: Json) =>
  Option.getOrElse(
    finite(Option.flatMap(asObject(stroke), (fields) => field(fields, "width"))),
    () => DEFAULT_WIDTH,
  );

/**
 * The strokes of the stored ink JSON, bounded: too long, not JSON, a shape this does not know, or
 * no point at all is a refusal saying why, never an exception.
 */
export const parseInk = (json: string): Result.Result<ReadonlyArray<InkStroke>, InkRefusal> => {
  if (json.length > INK_LIMITS.maxChars) {
    return Result.fail(`the stroke data is too long to draw (${json.length} characters)`);
  }

  const parsed = jsonOf(json);

  if (Option.isNone(parsed)) return Result.fail("the stroke data is not valid JSON");

  const root = asObject(parsed.value);

  if (Option.exists(root, (fields) => Option.contains(field(fields, "truncated"), true))) {
    return Result.fail("the tablet sent no strokes for it (they were over its size limit)");
  }

  const rawStrokes = Option.filter(
    Option.match(root, {
      onNone: () => Option.some(parsed.value),
      onSome: (fields) => field(fields, "strokes"),
    }),
    isList,
  );

  if (Option.isNone(rawStrokes)) return Result.fail("the stroke data has no strokes list");

  const listed = rawStrokes.value;

  if (listed.length > INK_LIMITS.maxStrokes) {
    return Result.fail(`the stroke data has too many strokes (${listed.length})`);
  }

  const strokes: Array<InkStroke> = [];
  let points = 0;

  for (const raw of listed) {
    const segments: Array<ReadonlyArray<Point>> = [];

    for (const rawSegment of segmentsOf(raw)) {
      const pointsOf = asList(Option.some(rawSegment));

      points += pointsOf.length;

      if (points > INK_LIMITS.maxPoints) {
        return Result.fail(`the stroke data has too many points (over ${INK_LIMITS.maxPoints})`);
      }

      const segment = Arr.getSomes(Arr.map(pointsOf, pointOf));

      if (segment.length > 0) segments.push(segment);
    }

    if (segments.length > 0) strokes.push({ width: widthOf(raw), segments });
  }

  return strokes.length > 0 ? Result.succeed(strokes) : Result.fail("the stroke data is empty");
};

const coordinate = (value: number) => Math.round(value * 10) / 10;

const pathOf = (segment: ReadonlyArray<Point>, placement: InkPlacement) => {
  const at = ([x, y]: Point) =>
    `${coordinate((x - placement.offsetX) * placement.scaleX)} ${coordinate(
      (y - placement.offsetY) * placement.scaleY,
    )}`;

  const [first, ...rest] = segment;

  if (first === undefined) return "";

  // A lone point is a dot: a zero-length line with round caps.
  const tail = rest.length === 0 ? [at(first)] : Arr.map(rest, at);

  return `M${at(first)}L${Arr.join(tail, " ")}`;
};

const drawnWidth = (stroke: InkStroke, placement: InkPlacement) =>
  coordinate(
    Math.min(
      MAX_WIDTH,
      Math.max(MIN_WIDTH, (stroke.width * (placement.scaleX + placement.scaleY)) / 2),
    ),
  );

/** The strokes as SVG paths in the image's pixels, one colour, round caps and joins. */
export const inkPaths = (strokes: ReadonlyArray<InkStroke>, placement: InkPlacement): string =>
  `<g fill="none" stroke="${INK_COLOUR}" stroke-linecap="round" stroke-linejoin="round">${Arr.join(
    Arr.map(
      strokes,
      (stroke) =>
        `<path stroke-width="${drawnWidth(stroke, placement)}" d="${Arr.join(
          Arr.map(stroke.segments, (segment) => pathOf(segment, placement)),
          "",
        )}"/>`,
    ),
    "",
  )}</g>`;

/**
 * The SVG of rows `top` to `top + rows` of the composite: the image at `imageHref` under the paths.
 * Without a band it is the whole image.
 */
export const compositeSvg = (
  size: ImageSize,
  imageHref: string,
  paths: string,
  band: { readonly top: number; readonly rows: number } = { top: 0, rows: size.height },
) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${band.rows}" viewBox="0 ${band.top} ${size.width} ${band.rows}"><image href="${imageHref}" x="0" y="0" width="${size.width}" height="${size.height}" preserveAspectRatio="none"/>${paths}</svg>`;

/** Whether an image this size may be composited at all. */
export const compositable = (size: ImageSize) =>
  size.width > 0 && size.height > 0 && size.width * size.height <= INK_LIMITS.maxPixels;
