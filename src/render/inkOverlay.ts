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
export const DETAIL_VERSION = "ink-detail-2";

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
  /** Skip detail when effective scale is too small for handwriting to remain legible. */
  minLegibleScale: 0.25,
  /** Skip unreadable slivers where either output side is smaller than this many pixels. */
  minOutputSide: 24,
  /** Tolerance outside page bounds before a projected point is treated as an off-page stray. */
  minPageClipMargin: 32,
  pageClipMarginRatio: 0.05,
  minMargin: 24,
  maxMargin: 80,
  marginRatio: 0.05,
  minClusterGap: 120,
  clusterGapRatio: 0.12,
  horizontalGapRatio: 0.18,
  minRuleSpan: 360,
  ruleSpanRatio: 0.45,
  maxRuleThickness: 32,
  ruleAspectRatio: 0.06,
  maxClusters: 16,
  /** Require at least this magnification gain over a single crop before splitting into tiles. */
  clusterScaleGain: 1.15,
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
  readonly isRule: boolean;
}

const isFiniteBounds = (bounds: Bounds): boolean =>
  Number.isFinite(bounds.minX) &&
  Number.isFinite(bounds.minY) &&
  Number.isFinite(bounds.maxX) &&
  Number.isFinite(bounds.maxY) &&
  Number.isFinite(bounds.maxX - bounds.minX) &&
  Number.isFinite(bounds.maxY - bounds.minY);

const boundsOfSegments = (segments: ReadonlyArray<ReadonlyArray<Point>>): Option.Option<Bounds> => {
  const firstPoint = segments[0]?.[0];

  if (firstPoint === undefined) return Option.none();

  const initial: Bounds = {
    minX: firstPoint[0],
    minY: firstPoint[1],
    maxX: firstPoint[0],
    maxY: firstPoint[1],
  };

  const bounds = Arr.reduce(segments, initial, (segAcc, segment) =>
    Arr.reduce(segment, segAcc, (acc, [x, y]) => ({
      minX: x < acc.minX ? x : acc.minX,
      minY: y < acc.minY ? y : acc.minY,
      maxX: x > acc.maxX ? x : acc.maxX,
      maxY: y > acc.maxY ? y : acc.maxY,
    })),
  );

  return isFiniteBounds(bounds) ? Option.some(bounds) : Option.none();
};

const boundsOfBand = (strokes: ReadonlyArray<ProjectedStroke>): Option.Option<Bounds> =>
  Arr.matchLeft(strokes, {
    onEmpty: () => Option.none(),
    onNonEmpty: (first, rest) => {
      const bounds = Arr.reduce(rest, first.bounds, (acc, stroke) => ({
        minX: stroke.bounds.minX < acc.minX ? stroke.bounds.minX : acc.minX,
        minY: stroke.bounds.minY < acc.minY ? stroke.bounds.minY : acc.minY,
        maxX: stroke.bounds.maxX > acc.maxX ? stroke.bounds.maxX : acc.maxX,
        maxY: stroke.bounds.maxY > acc.maxY ? stroke.bounds.maxY : acc.maxY,
      }));

      return isFiniteBounds(bounds) ? Option.some(bounds) : Option.none();
    },
  });

const pageClipBounds = (pageSize: Option.Option<ImageSize>): Option.Option<Bounds> =>
  Option.flatMap(pageSize, (size) => {
    if (size.width <= 0 || size.height <= 0) return Option.none();

    const margin = Math.max(
      DETAIL_LIMITS.minPageClipMargin,
      Math.round(Math.min(size.width, size.height) * DETAIL_LIMITS.pageClipMarginRatio),
    );

    return Option.some({
      minX: -margin,
      minY: -margin,
      maxX: size.width + margin,
      maxY: size.height + margin,
    });
  });

const pointInside = ([x, y]: Point, box: Bounds): boolean =>
  Number.isFinite(x) &&
  Number.isFinite(y) &&
  x >= box.minX &&
  x <= box.maxX &&
  y >= box.minY &&
  y <= box.maxY;

const pointFinite = ([x, y]: Point): boolean => Number.isFinite(x) && Number.isFinite(y);

const clipSegment = (
  points: ReadonlyArray<Point>,
  allowed: (point: Point) => boolean,
): ReadonlyArray<ReadonlyArray<Point>> => {
  if (points.length === 0) return [];

  if (Arr.every(points, allowed)) return [points];

  const flags = Arr.map(points, allowed);

  const starts = Arr.filterMap(flags, (ok, index) =>
    ok && !(flags[index - 1] ?? false) ? Result.succeed(index) : Result.failVoid,
  );

  const ends = Arr.filterMap(flags, (ok, index) =>
    ok && !(flags[index + 1] ?? false) ? Result.succeed(index + 1) : Result.failVoid,
  );

  return Arr.zipWith(starts, ends, (start, end) => points.slice(start, end));
};

const projectStrokes = (
  strokes: ReadonlyArray<InkStroke>,
  placement: InkPlacement,
  clip: Option.Option<Bounds>,
): ReadonlyArray<ProjectedStroke> => {
  const { offsetX, offsetY, scaleX, scaleY } = placement;

  const allowed = Option.match(clip, {
    onNone: () => pointFinite,
    onSome: (box) => (point: Point) => pointInside(point, box),
  });

  return Arr.filterMap(strokes, (stroke) => {
    const segments = Arr.flatMap(stroke.segments, (segment) =>
      clipSegment(
        Arr.map(segment, ([x, y]): Point => [(x - offsetX) * scaleX, (y - offsetY) * scaleY]),
        allowed,
      ),
    );

    const bounds = boundsOfSegments(segments);

    return Option.match(bounds, {
      onNone: () => Result.failVoid,
      onSome: (found) => Result.succeed({ segments, bounds: found }),
    });
  });
};

const padBand = (band: InkBand, isRule: boolean): PaddedBand => {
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
    isRule,
  };
};

const byMinY = Order.mapInput(Order.Number, (stroke: ProjectedStroke) => stroke.bounds.minY);

const byMinX = Order.mapInput(Order.Number, (stroke: ProjectedStroke) => stroke.bounds.minX);

interface AxisExtractor {
  readonly order: Order.Order<ProjectedStroke>;
  readonly startOf: (bounds: Bounds) => number;
  readonly endOf: (bounds: Bounds) => number;
}

const VERTICAL_AXIS: AxisExtractor = {
  order: byMinY,
  startOf: (bounds) => bounds.minY,
  endOf: (bounds) => bounds.maxY,
};

const HORIZONTAL_AXIS: AxisExtractor = {
  order: byMinX,
  startOf: (bounds) => bounds.minX,
  endOf: (bounds) => bounds.maxX,
};

const splitByAxis = (
  strokes: ReadonlyArray<ProjectedStroke>,
  gap: number,
  axis: AxisExtractor,
): ReadonlyArray<InkBand> => {
  if (strokes.length === 0) return [];

  const sorted = Arr.sort(strokes, axis.order);

  const runningMax = Arr.scan(sorted, -Infinity, (maxEnd, stroke) =>
    Math.max(maxEnd, axis.endOf(stroke.bounds)),
  );

  const splitIndices = Arr.filterMap(sorted, (stroke, index) =>
    index > 0 && axis.startOf(stroke.bounds) > (runningMax[index] ?? -Infinity) + gap
      ? Result.succeed(index)
      : Result.failVoid,
  );

  const starts = Arr.prepend(splitIndices, 0);
  const ends = Arr.append(splitIndices, sorted.length);

  return Arr.filterMap(
    Arr.zipWith(starts, ends, (start, end) => sorted.slice(start, end)),
    (group) =>
      Option.match(boundsOfBand(group), {
        onNone: () => Result.failVoid,
        onSome: (bounds) => Result.succeed({ bounds, strokes: group }),
      }),
  );
};

const splitVertical = (strokes: ReadonlyArray<ProjectedStroke>, gap: number) =>
  splitByAxis(strokes, gap, VERTICAL_AXIS);

const splitHorizontal = (strokes: ReadonlyArray<ProjectedStroke>, gap: number) =>
  splitByAxis(strokes, gap, HORIZONTAL_AXIS);

const isLongRule = (stroke: ProjectedStroke, referenceSpan: number): boolean => {
  const width = stroke.bounds.maxX - stroke.bounds.minX;
  const height = stroke.bounds.maxY - stroke.bounds.minY;

  const minRuleSpan = Math.max(
    DETAIL_LIMITS.minRuleSpan,
    Math.round(referenceSpan * DETAIL_LIMITS.ruleSpanRatio),
  );

  const horizontalRule =
    width >= minRuleSpan &&
    height <= Math.max(DETAIL_LIMITS.maxRuleThickness, width * DETAIL_LIMITS.ruleAspectRatio);

  const verticalRule =
    height >= minRuleSpan &&
    width <= Math.max(DETAIL_LIMITS.maxRuleThickness, height * DETAIL_LIMITS.ruleAspectRatio);

  return horizontalRule || verticalRule;
};

interface TaggedBand {
  readonly band: InkBand;
  readonly isRule: boolean;
}

const byReadingOrder = Order.combine(
  Order.mapInput(Order.Number, (entry: TaggedBand) => entry.band.bounds.minY),
  Order.mapInput(Order.Number, (entry: TaggedBand) => entry.band.bounds.minX),
);

const clusterPass = (
  regular: ReadonlyArray<ProjectedStroke>,
  rules: ReadonlyArray<ProjectedStroke>,
  verticalGap: number,
  horizontalGap: number,
): ReadonlyArray<TaggedBand> => {
  const regularClusters = Arr.flatMap(splitVertical(regular, verticalGap), (band) => {
    const columns = splitHorizontal(band.strokes, horizontalGap);

    if (columns.length <= 1) return [{ band, isRule: false } satisfies TaggedBand];

    return Arr.flatMap(columns, (column) =>
      Arr.map(splitVertical(column.strokes, verticalGap), (sub): TaggedBand => ({
        band: sub,
        isRule: false,
      })),
    );
  });

  const ruleClusters = Arr.map(splitVertical(rules, verticalGap), (band): TaggedBand => ({
    band,
    isRule: true,
  }));

  return Arr.sort(Arr.appendAll(regularClusters, ruleClusters), byReadingOrder);
};

const chooseClusters = (
  projected: ReadonlyArray<ProjectedStroke>,
  allBounds: Bounds,
  pageSize: Option.Option<ImageSize>,
): ReadonlyArray<PaddedBand> => {
  const single = padBand({ bounds: allBounds, strokes: projected }, false);

  const referenceSpan = Option.match(pageSize, {
    onNone: () => Math.max(allBounds.maxX - allBounds.minX, allBounds.maxY - allBounds.minY),
    onSome: (size) => Math.min(size.width, size.height),
  });

  const verticalGap = Math.max(
    DETAIL_LIMITS.minClusterGap,
    Math.round(referenceSpan * DETAIL_LIMITS.clusterGapRatio),
  );

  const horizontalGap = Math.max(
    DETAIL_LIMITS.minClusterGap,
    Math.round(referenceSpan * DETAIL_LIMITS.horizontalGapRatio),
  );

  const [rules, regular] = Arr.partition(projected, (stroke) =>
    isLongRule(stroke, referenceSpan) ? Result.succeed(stroke) : Result.fail(stroke),
  );

  const firstPass = clusterPass(regular, rules, verticalGap, horizontalGap);

  const clusters =
    firstPass.length <= DETAIL_LIMITS.maxClusters
      ? firstPass
      : clusterPass(regular, rules, verticalGap * 2, horizontalGap * 2);

  if (clusters.length <= 1 || clusters.length > DETAIL_LIMITS.maxClusters) return [single];

  return Arr.map(clusters, ({ band, isRule }) => padBand(band, isRule));
};

interface TileTransform {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly scale: number;
  readonly leftOffset: number;
  readonly topOffset: number;
}

const detailPathOf = (segment: ReadonlyArray<Point>, transform: TileTransform) => {
  const { leftOffset, offsetX, offsetY, scale, topOffset } = transform;

  const at = ([x, y]: Point) =>
    `${coordinate(leftOffset + (x - offsetX) * scale)} ${coordinate(
      topOffset + (y - offsetY) * scale,
    )}`;

  const [first, ...rest] = segment;

  if (first === undefined) return "";

  const tail = rest.length === 0 ? [at(first)] : Arr.map(rest, at);

  return `M${at(first)}L${Arr.join(tail, " ")}`;
};

interface ScaledTile {
  readonly band: PaddedBand;
  readonly scale: number;
  readonly width: number;
  readonly height: number;
}

interface Shelf {
  readonly tiles: ReadonlyArray<ScaledTile>;
  readonly width: number;
  readonly height: number;
}

interface PlacedTile {
  readonly band: PaddedBand;
  readonly scale: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface PlacedSheet {
  readonly size: ImageSize;
  readonly tiles: ReadonlyArray<PlacedTile>;
  readonly dividers: ReadonlyArray<string>;
  readonly shrink: number;
  readonly minScale: number;
  readonly maxContentScale: number;
}

const placeSingle = (band: PaddedBand): PlacedSheet => {
  const scale = Math.min(
    DETAIL_LIMITS.maxScale,
    DETAIL_LIMITS.targetLongSide / Math.max(1, band.width),
    DETAIL_LIMITS.targetLongSide / Math.max(1, band.height),
    Math.sqrt(DETAIL_LIMITS.maxPixels / Math.max(1, band.width * band.height)),
  );

  const outWidth = Math.max(1, Math.round(band.width * scale));
  const outHeight = Math.max(1, Math.round(band.height * scale));

  return {
    size: { width: outWidth, height: outHeight },
    tiles: [{ band, scale, left: 0, top: 0, width: outWidth, height: outHeight }],
    dividers: [],
    shrink: 1,
    minScale: scale,
    maxContentScale: scale,
  };
};

interface PositionedRow {
  readonly left: number;
  readonly tiles: ReadonlyArray<PlacedTile>;
  readonly dividers: ReadonlyArray<string>;
}

const positionShelfTiles = (
  shelf: Shelf,
  shelfTop: number,
  shrink: number,
  shelfHeight: number,
): PositionedRow => {
  const initial: PositionedRow = { left: 0, tiles: [], dividers: [] };

  return Arr.reduce(shelf.tiles, initial, (acc, tile, index) => {
    const scale = tile.scale * shrink;
    const width = tile.width * shrink;
    const height = tile.height * shrink;
    const dividerX = coordinate(acc.left - DETAIL_LIMITS.dividerGap / 2);
    const lineTop = coordinate(shelfTop + Math.min(12, shelfHeight * 0.1));
    const lineBottom = coordinate(shelfTop + shelfHeight - Math.min(12, shelfHeight * 0.1));

    const dividers =
      index === 0
        ? acc.dividers
        : Arr.append(
            acc.dividers,
            `<line x1="${dividerX}" y1="${lineTop}" x2="${dividerX}" y2="${Math.max(lineTop, lineBottom)}" stroke="${DIVIDER_COLOUR}" stroke-width="1"/>`,
          );

    return {
      left: acc.left + width + DETAIL_LIMITS.dividerGap,
      tiles: Arr.append(acc.tiles, {
        band: tile.band,
        scale,
        left: acc.left,
        top: shelfTop,
        width,
        height,
      }),
      dividers,
    };
  });
};

type ShelfDivider =
  | { readonly kind: "horizontal"; readonly y: number }
  | { readonly kind: "vertical"; readonly svg: string };

interface PositionedShelves {
  readonly top: number;
  readonly maxWidth: number;
  readonly tiles: ReadonlyArray<PlacedTile>;
  readonly dividers: ReadonlyArray<ShelfDivider>;
}

const groupIntoShelves = (
  clusters: ReadonlyArray<PaddedBand>,
  maxTileWidth: number,
): ReadonlyArray<Shelf> => {
  const scaled = Arr.map(clusters, (band): ScaledTile => {
    const widthCap = band.width > maxTileWidth ? DETAIL_LIMITS.targetLongSide : maxTileWidth;

    const scale = Math.min(
      DETAIL_LIMITS.maxScale,
      widthCap / Math.max(1, band.width),
      DETAIL_LIMITS.targetLongSide / Math.max(1, band.height),
    );

    return { band, scale, width: band.width * scale, height: band.height * scale };
  });

  const emptyShelves: ReadonlyArray<Shelf> = [];

  return Arr.reduce(scaled, emptyShelves, (rows, tile) =>
    Arr.matchRight(rows, {
      onEmpty: () => [{ tiles: [tile], width: tile.width, height: tile.height }],
      onNonEmpty: (init, last) =>
        last.width + DETAIL_LIMITS.dividerGap + tile.width <= DETAIL_LIMITS.targetLongSide
          ? Arr.append(init, {
              tiles: Arr.append(last.tiles, tile),
              width: last.width + DETAIL_LIMITS.dividerGap + tile.width,
              height: Math.max(last.height, tile.height),
            })
          : Arr.append(rows, { tiles: [tile], width: tile.width, height: tile.height }),
    }),
  );
};

const packShelves = (clusters: ReadonlyArray<PaddedBand>, maxTileWidth: number): PlacedSheet => {
  const shelves = groupIntoShelves(clusters, maxTileWidth);
  const rawWidth = Arr.reduce(shelves, 1, (max, shelf) => Math.max(max, shelf.width));
  const contentHeight = Arr.reduce(shelves, 0, (sum, shelf) => sum + shelf.height);
  const dividerTotal = (shelves.length - 1) * DETAIL_LIMITS.dividerGap;

  const pixelHeightCap = Math.floor(DETAIL_LIMITS.maxPixels / Math.max(1, Math.ceil(rawWidth))) - 1;

  const availableHeight = Math.max(
    1,
    Math.min(DETAIL_LIMITS.maxStackedHeight, pixelHeightCap) - dividerTotal,
  );

  const shrink = Math.min(1, availableHeight / Math.max(1, contentHeight));
  const initial: PositionedShelves = { top: 0, maxWidth: 1, tiles: [], dividers: [] };

  const placed = Arr.reduce(shelves, initial, (acc, shelf, index) => {
    const shelfHeight = shelf.height * shrink;
    const row = positionShelfTiles(shelf, acc.top, shrink, shelfHeight);
    const rowWidth = Math.max(1, row.left - DETAIL_LIMITS.dividerGap);

    const rowDividers = Arr.map(row.dividers, (svg): ShelfDivider => ({ kind: "vertical", svg }));

    const horizontal: ShelfDivider = {
      kind: "horizontal",
      y: coordinate(acc.top - DETAIL_LIMITS.dividerGap / 2),
    };

    return {
      top: acc.top + shelfHeight + DETAIL_LIMITS.dividerGap,
      maxWidth: Math.max(acc.maxWidth, rowWidth),
      tiles: Arr.appendAll(acc.tiles, row.tiles),
      dividers:
        index === 0
          ? Arr.appendAll(acc.dividers, rowDividers)
          : Arr.appendAll(Arr.append(acc.dividers, horizontal), rowDividers),
    };
  });

  const outWidth = Math.max(1, Math.min(DETAIL_LIMITS.targetLongSide, Math.round(placed.maxWidth)));

  const outHeight = Math.max(
    1,
    Math.min(DETAIL_LIMITS.maxStackedHeight, Math.round(placed.top - DETAIL_LIMITS.dividerGap)),
  );

  const dividers = Arr.map(placed.dividers, (entry) =>
    entry.kind === "horizontal"
      ? `<line x1="16" y1="${entry.y}" x2="${Math.max(16, outWidth - 16)}" y2="${entry.y}" stroke="${DIVIDER_COLOUR}" stroke-width="1"/>`
      : entry.svg,
  );

  const minScale = Arr.reduce(placed.tiles, Infinity, (min, tile) => Math.min(min, tile.scale));

  const nonRuleTiles = Arr.filter(placed.tiles, (tile) => !tile.band.isRule);
  const scoredTiles = nonRuleTiles.length > 0 ? nonRuleTiles : placed.tiles;

  const maxContentScale = Arr.reduce(scoredTiles, 0, (max, tile) => Math.max(max, tile.scale));

  return {
    size: { width: outWidth, height: outHeight },
    tiles: placed.tiles,
    dividers,
    shrink,
    minScale,
    maxContentScale,
  };
};

const detailStrokeWidth = (scale: number) =>
  coordinate(
    Math.min(
      DETAIL_LIMITS.maxStroke,
      Math.max(
        DETAIL_LIMITS.minStroke,
        DETAIL_LIMITS.minStroke + DETAIL_LIMITS.strokeScaleSlope * scale,
      ),
    ),
  );

const renderPlacedSheet = (sheet: PlacedSheet): string => {
  const groups = Arr.map(sheet.tiles, (tile) => {
    const transform: TileTransform = {
      offsetX: tile.band.left,
      offsetY: tile.band.top,
      scale: tile.scale,
      leftOffset: tile.left,
      topOffset: tile.top,
    };

    const paths = Arr.flatMap(tile.band.strokes, (stroke) =>
      Arr.map(stroke.segments, (segment) => `<path d="${detailPathOf(segment, transform)}"/>`),
    );

    return `<g fill="none" stroke="${DETAIL_COLOUR}" stroke-width="${detailStrokeWidth(tile.scale)}" stroke-linecap="round" stroke-linejoin="round">${Arr.join(paths, "")}</g>`;
  });

  return `${Arr.join(sheet.dividers, "")}${Arr.join(groups, "")}`;
};

const isLegibleSheet = (sheet: PlacedSheet): boolean =>
  Number.isFinite(sheet.size.width) &&
  Number.isFinite(sheet.size.height) &&
  sheet.size.width >= DETAIL_LIMITS.minOutputSide &&
  sheet.size.height >= DETAIL_LIMITS.minOutputSide &&
  sheet.size.width * sheet.size.height <= DETAIL_LIMITS.maxPixels &&
  sheet.maxContentScale >= DETAIL_LIMITS.minLegibleScale;

/**
 * Tight, high-resolution, black-on-white handwriting layout from stored strokes, independent of the
 * stored stroke widths. Off-page stray points are clipped when page bounds are known, separated
 * note clusters pack onto magnified shelves, and unreadable slivers are omitted.
 */
export const inkDetailLayout = (
  strokes: ReadonlyArray<InkStroke>,
  placement: InkPlacement,
  pageSize: Option.Option<ImageSize> = Option.none(),
): Option.Option<InkDetailLayout> => {
  const projected = projectStrokes(strokes, placement, pageClipBounds(pageSize));
  const allBounds = boundsOfBand(projected);

  return Option.flatMap(allBounds, (bounds) => {
    const singleBand = padBand({ bounds, strokes: projected }, false);
    const singleSheet = placeSingle(singleBand);
    const clusters = chooseClusters(projected, bounds, pageSize);

    const chosen = (() => {
      if (clusters.length <= 1) return singleSheet;

      const natural = packShelves(clusters, DETAIL_LIMITS.targetLongSide);

      const twoColumnWidth = Math.floor(
        (DETAIL_LIMITS.targetLongSide - DETAIL_LIMITS.dividerGap) / 2,
      );

      const packed =
        natural.shrink < 1
          ? (() => {
              const twoCol = packShelves(clusters, twoColumnWidth);

              return twoCol.minScale > natural.minScale ? twoCol : natural;
            })()
          : natural;

      return packed.maxContentScale > singleSheet.maxContentScale * DETAIL_LIMITS.clusterScaleGain
        ? packed
        : singleSheet;
    })();

    if (!isLegibleSheet(chosen)) return Option.none();

    return Option.some({ size: chosen.size, content: renderPlacedSheet(chosen) });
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
