// The tablet's strokes drawn over the page image it sent, for the agent. The plugin draws its own
// copy of the ink into that image, but plugins before 0.1.0-alpha.3 drew it white (an unsigned
// colour saturated at the JS→Java bridge), so the agent saw a blank page. The stroke JSON next to
// the image is always right: drawing it again, in one colour, shows every mark whatever the image
// holds. Pure: the SVG goes to the platform's Rasterizer (resvg, native or WebAssembly).

import { Option, Order, Predicate, Result, Schema } from "effect";
import * as Arr from "effect/Array";

/** Bumped whenever the drawing changes, so that cached composites are made again. */
export const COMPOSITE_VERSION = "ink-composite-2";

/** Bumped whenever the black-on-white handwriting detail changes, so cached details rebuild. */
export const DETAIL_VERSION = "ink-detail-1";

/**
 * The ink colour. It is drawn over the unchanged page, which may hold red of its own (a chart, a
 * highlight), so the agent is told to ask the user when a mark is unclear (src/mcp/server.ts).
 */
const INK_COLOUR = "#E00000";

const DETAIL_COLOUR = "#000000";

const DIVIDER_COLOUR = "#D4D4D4";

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

const DEFAULT_WIDTH = 2.5;

const MIN_WIDTH = 1.5;

/** Minimum upper cap for red overlay strokes on small pages, so marks stay crisp and visible. */
const OVERLAY_MIN_CAP = 3.0;

/**
 * Page-relative cap for red overlay strokes (~3.0 px on a 1184 px page, ~3.4 px on a 1404 px page).
 * Prevents fat stored widths from older plugins from fusing words into red blobs.
 */
const OVERLAY_WIDTH_RATIO = 0.0024;

const DETAIL_LIMITS = {
  /** Target long side in pixels: matches PDF_PAGE_RENDER.longSide for vision models. */
  targetLongSide: 1568,
  /** Maximum height when stacking separated handwriting clusters vertically. */
  maxStackedHeight: 2400,
  /** Maximum rendered pixels of a detail image (well under INK_LIMITS.maxPixels). */
  maxPixels: 4_000_000,
  /** Maximum upscale factor so tiny marks stay sharp without exploding into empty space. */
  maxScale: 3.5,
  minMargin: 24,
  maxMargin: 80,
  marginRatio: 0.05,
  minClusterGap: 120,
  clusterGapRatio: 0.12,
  maxClusters: 4,
  stackGain: 0.7,
  dividerGap: 20,
  minStroke: 1.8,
  maxStroke: 3.0,
  strokeScaleSlope: 0.35,
} as const;

interface InkDetailLayout {
  readonly size: ImageSize;
  readonly content: string;
}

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

const maxOverlayWidth = (size: ImageSize) =>
  Math.max(OVERLAY_MIN_CAP, Math.min(size.width, size.height) * OVERLAY_WIDTH_RATIO);

const drawnWidth = (stroke: InkStroke, placement: InkPlacement, maxWidth: number) =>
  coordinate(
    Math.min(
      maxWidth,
      Math.max(MIN_WIDTH, (stroke.width * (placement.scaleX + placement.scaleY)) / 2),
    ),
  );

/** The strokes as SVG paths in the image's pixels, one colour, thin legible widths. */
export const inkPaths = (
  strokes: ReadonlyArray<InkStroke>,
  placement: InkPlacement,
  size: ImageSize,
): string => {
  const maxWidth = maxOverlayWidth(size);

  return `<g fill="none" stroke="${INK_COLOUR}" stroke-linecap="round" stroke-linejoin="round">${Arr.join(
    Arr.map(
      strokes,
      (stroke) =>
        `<path stroke-width="${drawnWidth(stroke, placement, maxWidth)}" d="${Arr.join(
          Arr.map(stroke.segments, (segment) => pathOf(segment, placement)),
          "",
        )}"/>`,
    ),
    "",
  )}</g>`;
};

interface Bounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

interface ProjectedStroke {
  readonly segments: ReadonlyArray<ReadonlyArray<Point>>;
  readonly bounds: Bounds;
}

interface InkBand {
  readonly bounds: Bounds;
  readonly strokes: ReadonlyArray<ProjectedStroke>;
}

interface PaddedBand {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly strokes: ReadonlyArray<ProjectedStroke>;
}

const unionBounds = (left: Bounds, right: Bounds): Bounds => ({
  minX: Math.min(left.minX, right.minX),
  minY: Math.min(left.minY, right.minY),
  maxX: Math.max(left.maxX, right.maxX),
  maxY: Math.max(left.maxY, right.maxY),
});

const boundsOfPoints = (points: ReadonlyArray<Point>): Option.Option<Bounds> =>
  Arr.matchLeft(points, {
    onEmpty: () => Option.none(),
    onNonEmpty: ([firstX, firstY], rest) => {
      const initial: Bounds = { minX: firstX, minY: firstY, maxX: firstX, maxY: firstY };

      return Option.some(
        Arr.reduce(rest, initial, (acc, [x, y]) => ({
          minX: Math.min(acc.minX, x),
          minY: Math.min(acc.minY, y),
          maxX: Math.max(acc.maxX, x),
          maxY: Math.max(acc.maxY, y),
        })),
      );
    },
  });

const projectStrokes = (
  strokes: ReadonlyArray<InkStroke>,
  placement: InkPlacement,
): ReadonlyArray<ProjectedStroke> =>
  Arr.filterMap(strokes, (stroke) => {
    const segments = Arr.map(stroke.segments, (segment) =>
      Arr.map(segment, ([x, y]): Point => [
        (x - placement.offsetX) * placement.scaleX,
        (y - placement.offsetY) * placement.scaleY,
      ]),
    );

    const bounds = boundsOfPoints(Arr.flatten(segments));

    return Option.match(bounds, {
      onNone: () => Result.failVoid,
      onSome: (found) => Result.succeed({ segments, bounds: found }),
    });
  });

const padBand = (band: InkBand): PaddedBand => {
  const span = Math.max(band.bounds.maxX - band.bounds.minX, band.bounds.maxY - band.bounds.minY);

  const margin = Math.max(
    DETAIL_LIMITS.minMargin,
    Math.min(DETAIL_LIMITS.maxMargin, Math.round(span * DETAIL_LIMITS.marginRatio)),
  );

  return {
    left: band.bounds.minX - margin,
    top: band.bounds.minY - margin,
    width: Math.max(1, band.bounds.maxX - band.bounds.minX + margin * 2),
    height: Math.max(1, band.bounds.maxY - band.bounds.minY + margin * 2),
    strokes: band.strokes,
  };
};

const byTopEdge = Order.mapInput(Order.Number, (stroke: ProjectedStroke) => stroke.bounds.minY);

const verticalBands = (
  strokes: ReadonlyArray<ProjectedStroke>,
  gap: number,
): ReadonlyArray<InkBand> => {
  const sorted = Arr.sort(strokes, byTopEdge);
  const empty: ReadonlyArray<InkBand> = [];

  return Arr.reduce(sorted, empty, (groups, stroke) =>
    Arr.matchRight(groups, {
      onEmpty: () => [{ bounds: stroke.bounds, strokes: [stroke] }],
      onNonEmpty: (init, last) =>
        stroke.bounds.minY <= last.bounds.maxY + gap
          ? Arr.append(init, {
              bounds: unionBounds(last.bounds, stroke.bounds),
              strokes: Arr.append(last.strokes, stroke),
            })
          : Arr.append(groups, { bounds: stroke.bounds, strokes: [stroke] }),
    }),
  );
};

const chooseBands = (
  projected: ReadonlyArray<ProjectedStroke>,
  allBounds: Bounds,
  pageSize: Option.Option<ImageSize>,
): ReadonlyArray<PaddedBand> => {
  const single = padBand({ bounds: allBounds, strokes: projected });

  const referenceSpan = Option.match(pageSize, {
    onNone: () => Math.max(allBounds.maxX - allBounds.minX, allBounds.maxY - allBounds.minY),
    onSome: (size) => Math.min(size.width, size.height),
  });

  const gap = Math.max(
    DETAIL_LIMITS.minClusterGap,
    Math.round(referenceSpan * DETAIL_LIMITS.clusterGapRatio),
  );

  const bands = verticalBands(projected, gap);

  if (bands.length <= 1 || bands.length > DETAIL_LIMITS.maxClusters) return [single];

  const padded = Arr.map(bands, padBand);
  const stackedHeight = Arr.reduce(padded, 0, (sum, band) => sum + band.height);

  return stackedHeight < single.height * DETAIL_LIMITS.stackGain ? padded : [single];
};

interface BandTransform {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly scale: number;
  readonly topOffset: number;
}

const detailPathOf = (segment: ReadonlyArray<Point>, transform: BandTransform) => {
  const at = ([x, y]: Point) =>
    `${coordinate((x - transform.offsetX) * transform.scale)} ${coordinate(
      transform.topOffset + (y - transform.offsetY) * transform.scale,
    )}`;

  const [first, ...rest] = segment;

  if (first === undefined) return "";

  const tail = rest.length === 0 ? [at(first)] : Arr.map(rest, at);

  return `M${at(first)}L${Arr.join(tail, " ")}`;
};

interface PositionedBands {
  readonly top: number;
  readonly paths: ReadonlyArray<string>;
  readonly dividers: ReadonlyArray<string>;
}

const renderDetailBands = (
  bands: ReadonlyArray<PaddedBand>,
  scale: number,
  outWidth: number,
): string => {
  const strokeWidth = coordinate(
    Math.min(
      DETAIL_LIMITS.maxStroke,
      Math.max(
        DETAIL_LIMITS.minStroke,
        DETAIL_LIMITS.minStroke + DETAIL_LIMITS.strokeScaleSlope * scale,
      ),
    ),
  );

  const initial: PositionedBands = { top: 0, paths: [], dividers: [] };

  const positioned = Arr.reduce(bands, initial, (acc, band, index) => {
    const dividerY = coordinate(acc.top - DETAIL_LIMITS.dividerGap / 2);

    const dividers =
      index === 0
        ? acc.dividers
        : Arr.append(
            acc.dividers,
            `<line x1="16" y1="${dividerY}" x2="${Math.max(16, outWidth - 16)}" y2="${dividerY}" stroke="${DIVIDER_COLOUR}" stroke-width="1"/>`,
          );

    const transform: BandTransform = {
      offsetX: band.left,
      offsetY: band.top,
      scale,
      topOffset: acc.top,
    };

    const bandPaths = Arr.flatMap(band.strokes, (stroke) =>
      Arr.map(stroke.segments, (segment) => detailPathOf(segment, transform)),
    );

    return {
      top: acc.top + band.height * scale + DETAIL_LIMITS.dividerGap,
      paths: Arr.appendAll(acc.paths, bandPaths),
      dividers,
    };
  });

  return `${Arr.join(positioned.dividers, "")}<g fill="none" stroke="${DETAIL_COLOUR}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${Arr.join(
    Arr.map(positioned.paths, (pathData) => `<path d="${pathData}"/>`),
    "",
  )}</g>`;
};

/**
 * Tight, high-resolution, black-on-white handwriting layout from stored strokes, independent of the
 * stored stroke widths. Widely separated vertical note regions collapse into stacked bands so empty
 * page space does not shrink the writing.
 */
export const inkDetailLayout = (
  strokes: ReadonlyArray<InkStroke>,
  placement: InkPlacement,
  pageSize: Option.Option<ImageSize> = Option.none(),
): Option.Option<InkDetailLayout> => {
  const projected = projectStrokes(strokes, placement);

  return Arr.matchLeft(projected, {
    onEmpty: () => Option.none(),
    onNonEmpty: (first, rest) => {
      const allBounds = Arr.reduce(rest, first.bounds, (acc, stroke) =>
        unionBounds(acc, stroke.bounds),
      );

      const bands = chooseBands(projected, allBounds, pageSize);
      const sourceWidth = Arr.reduce(bands, 1, (max, band) => Math.max(max, band.width));
      const sourceHeight = Arr.reduce(bands, 0, (sum, band) => sum + band.height);
      const dividerTotal = (bands.length - 1) * DETAIL_LIMITS.dividerGap;

      const maxHeight =
        bands.length > 1 ? DETAIL_LIMITS.maxStackedHeight : DETAIL_LIMITS.targetLongSide;

      const availableHeight = Math.max(1, maxHeight - dividerTotal);

      const scale = Math.min(
        DETAIL_LIMITS.maxScale,
        DETAIL_LIMITS.targetLongSide / sourceWidth,
        availableHeight / Math.max(1, sourceHeight),
        Math.sqrt(
          DETAIL_LIMITS.maxPixels / Math.max(1, sourceWidth * (sourceHeight + dividerTotal)),
        ),
      );

      const outWidth = Math.max(1, Math.round(sourceWidth * scale));
      const outHeight = Math.max(1, Math.round(sourceHeight * scale + dividerTotal));
      const content = renderDetailBands(bands, scale, outWidth);

      return Option.some({ size: { width: outWidth, height: outHeight }, content });
    },
  });
};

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

/**
 * The SVG of rows `top` to `top + rows` of a black-on-white handwriting detail. Without a band it
 * is the whole image.
 */
export const detailSvg = (
  size: ImageSize,
  content: string,
  band: { readonly top: number; readonly rows: number } = { top: 0, rows: size.height },
) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${band.rows}" viewBox="0 ${band.top} ${size.width} ${band.rows}"><rect width="${size.width}" height="${size.height}" fill="#ffffff"/>${content}</svg>`;

/** Whether an image this size may be composited at all. */
export const compositable = (size: ImageSize) =>
  size.width > 0 && size.height > 0 && size.width * size.height <= INK_LIMITS.maxPixels;
