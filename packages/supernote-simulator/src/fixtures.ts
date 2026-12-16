/**
 * Story fixtures: English rollout plan (v1/v2) and audio player (v1/v2) section figures
 * plus loader for the original designer handwriting JSON fixtures (rollout.json, player.json).
 */

import { fileURLToPath } from "node:url";

import { Effect, FileSystem, Path, Schema } from "effect";
import * as Arr from "effect/Array";

import type { HandwritingSheet, PageSize, Rect, StrokeInput, StrokePoint } from "./types.ts";

interface RectPrimitive {
  readonly type: "rect";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fill: string;
  readonly stroke: string;
  readonly radius: number;
  readonly strokeWidth: number;
}

interface LinePrimitive {
  readonly type: "line";
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly strokeWidth: number;
  readonly stroke: string;
}

interface EllipsePrimitive {
  readonly type: "ellipse";
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly fill: string;
  readonly stroke: string;
  readonly strokeWidth: number;
}

interface TextPrimitive {
  readonly type: "text";
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly size: number;
  readonly weight: "bold" | "normal";
  readonly anchor: "start" | "middle" | "end";
  readonly fill: string;
}

export type FigurePrimitive = RectPrimitive | LinePrimitive | EllipsePrimitive | TextPrimitive;

export interface SectionFixture {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly figure: {
    readonly width: number;
    readonly height: number;
    readonly primitives: ReadonlyArray<FigurePrimitive>;
  };
}

export interface DocumentFixture {
  readonly docTitle: string;
  readonly section: SectionFixture;
}

export class FixtureError extends Schema.TaggedError<
  FixtureError,
  { readonly brand: unique symbol }
>()("FixtureError", {
  message: Schema.String,
}) {}

const HandwritingPointSchema = Schema.Tuple([
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
]);

const HandwritingStrokeSchema = Schema.Struct({
  id: Schema.String,
  points: Schema.Array(HandwritingPointSchema),
});

const HandwritingSheetJson = Schema.fromJsonString(
  Schema.Struct({
    width: Schema.Finite,
    height: Schema.Finite,
    strokes: Schema.Array(HandwritingStrokeSchema),
  }),
);

function mkRect(params: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fill?: string;
  readonly radius?: number;
  readonly stroke?: string;
  readonly strokeWidth?: number;
}): RectPrimitive {
  return {
    type: "rect",
    x: params.x,
    y: params.y,
    width: params.width,
    height: params.height,
    fill: params.fill ?? "white",
    radius: params.radius ?? 0,
    stroke: params.stroke ?? "black",
    strokeWidth: params.strokeWidth ?? 3,
  };
}

function mkLine(params: {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly strokeWidth?: number;
  readonly stroke?: string;
}): LinePrimitive {
  return {
    type: "line",
    x1: params.x1,
    y1: params.y1,
    x2: params.x2,
    y2: params.y2,
    strokeWidth: params.strokeWidth ?? 3,
    stroke: params.stroke ?? "black",
  };
}

function mkCircle(params: {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly fill?: string;
  readonly stroke?: string;
  readonly strokeWidth?: number;
}): EllipsePrimitive {
  return {
    type: "ellipse",
    cx: params.cx,
    cy: params.cy,
    rx: params.r,
    ry: params.r,
    fill: params.fill ?? "none",
    stroke: params.stroke ?? "black",
    strokeWidth: params.strokeWidth ?? 3,
  };
}

function mkText(params: {
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly size?: number;
  readonly bold?: boolean;
  readonly anchor?: "start" | "middle" | "end";
  readonly fill?: string;
}): TextPrimitive {
  return {
    type: "text",
    x: params.x,
    y: params.y,
    text: params.text,
    size: params.size ?? 42,
    weight: params.bold === true ? "bold" : "normal",
    anchor: params.anchor ?? "start",
    fill: params.fill ?? "black",
  };
}

/** Rollout plan fixture ("Ship offline drafts"): v1 = 100% on day one; v2 = 5% to start + stop rule. */
export function buildRolloutFixture(revision: 1 | 2): DocumentFixture {
  const isV2 = revision === 2;

  const dividers = Arr.makeBy(19, (idx) => {
    const x = 8 + (1235 * (idx + 1)) / 20;

    return mkLine({
      x1: x,
      y1: 138,
      x2: x,
      y2: 188,
      strokeWidth: 3,
      stroke: isV2 ? "gray" : "white",
    });
  });

  const rows: ReadonlyArray<readonly [string, string]> = isV2
    ? [
        ["09:00", "Enable for 5%"],
        ["10:00", "Check sync errors"],
        ["11:00", "Expand to 25% if healthy"],
      ]
    : [
        ["09:00", "Enable for everyone"],
        ["10:00", "Check sync errors"],
        ["11:00", "Publish release notes"],
      ];

  const rowItems: ReadonlyArray<FigurePrimitive> = Arr.flatMap(rows, ([time, label], i) => {
    const y = 475 + i * 121;

    return [
      mkText({ x: 8, y, text: time, size: 44, bold: true }),
      mkText({ x: 258, y, text: label, size: 48 }),
      mkLine({ x1: 7, y1: y + 35, x2: 1250, y2: y + 35, strokeWidth: 2, stroke: "gray" }),
    ];
  });

  const primitives: ReadonlyArray<FigurePrimitive> = [
    mkText({ x: 6, y: 85, text: isV2 ? "5%" : "100%", size: 92, bold: true }),
    mkText({
      x: isV2 ? 190 : 300,
      y: 83,
      text: isV2 ? "of users to start" : "of users on day one",
      size: 48,
    }),
    mkRect({ x: 8, y: 137, width: 1235, height: 52, fill: "white", radius: 8 }),
    mkRect({ x: 8, y: 137, width: isV2 ? 62 : 1235, height: 52, fill: "black", radius: 8 }),
    ...dividers,
    mkText({ x: 6, y: 357, text: "ROLLOUT", size: 34, bold: true }),
    mkLine({ x1: 6, y1: 388, x2: 1253, y2: 388, strokeWidth: 3 }),
    ...rowItems,
    mkRect({ x: 6, y: 814, width: 1244, height: 231, fill: "white", radius: 12, strokeWidth: 3 }),
    mkText({
      x: 42,
      y: 886,
      text: isV2 ? "MOBILE TEAM   ·   STOP RULE" : "OWNER",
      size: 35,
      bold: true,
    }),
    mkText({
      x: 42,
      y: 979,
      text: isV2 ? "Pause if errors exceed 1%." : "Mobile team on call.",
      size: 49,
      bold: true,
    }),
  ];

  return {
    docTitle: "RELEASE PLAN     /     NOTES FOR iOS",
    section: {
      id: "rollout",
      title: "Ship offline drafts",
      body: "",
      figure: { width: 1260, height: 1100, primitives },
    },
  };
}

/** Field-recording audio player fixture ("Loop a field recording"): v1 = no loop; v2 = loop 0:35 — 1:22. */
export function buildPlayerFixture(revision: 1 | 2): DocumentFixture {
  const isV2 = revision === 2;
  const loopLeft = 393;
  const loopRight = 831;

  const grooves = Arr.makeBy(14, (i) =>
    mkCircle({
      cx: 240,
      cy: 262,
      r: 151 - i * 8,
      fill: "none",
      stroke: i % 3 === 0 ? "white" : "gray",
      strokeWidth: i % 3 === 0 ? 3 : 2,
    }),
  );

  const waveBars = Arr.makeBy(101, (i) => {
    const x = 72 + i * 11.16;

    const dy = Math.round(
      8 +
        ((1 + Math.sin(i * 0.27)) * 0.5 * 47 + 45 * Math.abs(Math.cos(i * 0.13))) *
          (0.4 + 0.68 * Math.sin(i * 18.2) ** 2),
    );

    const stroke = isV2 && x > loopLeft && x < loopRight ? "white" : "black";

    return mkLine({ x1: x, y1: 662 - dy, x2: x, y2: 662 + dy, strokeWidth: 7, stroke });
  });

  const loopHighlight: ReadonlyArray<FigurePrimitive> = isV2
    ? [
        mkRect({
          x: loopLeft,
          y: 543,
          width: loopRight - loopLeft,
          height: 239,
          fill: "black",
          radius: 6,
        }),
      ]
    : [];

  const loopHandles: ReadonlyArray<FigurePrimitive> = isV2
    ? [
        mkLine({ x1: loopLeft, y1: 522, x2: loopLeft, y2: 795, strokeWidth: 6 }),
        mkCircle({ cx: loopLeft, cy: 530, r: 12, fill: "black" }),
        mkLine({ x1: loopRight, y1: 522, x2: loopRight, y2: 795, strokeWidth: 6 }),
        mkCircle({ cx: loopRight, cy: 530, r: 12, fill: "black" }),
        mkText({ x: 612, y: 847, text: "0:35 — 1:22", size: 41, bold: true, anchor: "middle" }),
      ]
    : [];

  const footerRight: ReadonlyArray<FigurePrimitive> = isV2
    ? [
        mkRect({ x: 841, y: 932, width: 355, height: 100, fill: "black", radius: 50 }),
        mkText({
          x: 1018,
          y: 995,
          text: "Loop on",
          size: 42,
          bold: true,
          anchor: "middle",
          fill: "white",
        }),
      ]
    : [mkText({ x: 1194, y: 989, text: "•••", size: 54, bold: true, anchor: "end" })];

  const primitives: ReadonlyArray<FigurePrimitive> = [
    mkRect({ x: 4, y: 22, width: 1252, height: 1060, fill: "white", radius: 44, strokeWidth: 4 }),
    mkRect({ x: 60, y: 82, width: 360, height: 360, fill: "black", radius: 26 }),
    ...grooves,
    mkCircle({ cx: 240, cy: 262, r: 56, fill: "white" }),
    mkCircle({ cx: 240, cy: 262, r: 11, fill: "black" }),
    mkText({ x: 477, y: 162, text: "FIELD TAPE   /   07", size: 34 }),
    mkText({ x: 472, y: 264, text: "Rain on glass", size: 78, bold: true }),
    mkText({ x: 477, y: 337, text: "Kyoto, 05:12 AM", size: 42 }),
    mkText({ x: 477, y: 411, text: "02:00   ·   Stereo", size: 32 }),
    mkLine({ x1: 60, y1: 486, x2: 1200, y2: 486, strokeWidth: 2 }),
    ...loopHighlight,
    ...waveBars,
    ...loopHandles,
    mkText({ x: 62, y: 847, text: "0:00", size: 34 }),
    mkText({ x: 1196, y: 847, text: "2:00", size: 34, anchor: "end" }),
    mkLine({ x1: 58, y1: 891, x2: 1202, y2: 891, strokeWidth: 2 }),
    mkRect({ x: 62, y: 932, width: 232, height: 100, fill: "black", radius: 50 }),
    mkLine({ x1: 124, y1: 964, x2: 124, y2: 1000, strokeWidth: 9, stroke: "white" }),
    mkLine({ x1: 145, y1: 964, x2: 145, y2: 1000, strokeWidth: 9, stroke: "white" }),
    mkText({ x: 170, y: 994, text: "Pause", size: 31, bold: true, fill: "white" }),
    mkText({ x: 337, y: 994, text: "1.0×", size: 36, bold: true }),
    ...footerRight,
  ];

  return {
    docTitle: "FIELD NOTES     /     AUDIO PLAYER",
    section: {
      id: "player",
      title: "Loop a field recording",
      body: "",
      figure: { width: 1260, height: 1100, primitives },
    },
  };
}

/** Lasso rectangle around the bracketed waveform segment and "loop this bit" ink on the player page. */
export const PLAYER_LASSO_RECT: Rect = {
  left: 420,
  top: 740,
  right: 1150,
  bottom: 1300,
};

export interface LongPlanSectionJson {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly figure?: Schema.Json;
}

export interface LongPlanFixture {
  readonly title: string;
  readonly sections: ReadonlyArray<LongPlanSectionJson>;
}

const LongPlanFixtureJson = Schema.fromJsonString(
  Schema.Struct({
    title: Schema.String,
    sections: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        body: Schema.String,
        figure: Schema.optionalKey(Schema.Json),
      }),
    ),
  }),
);

export type HandwritingFixtureName = "rollout" | "player" | "plan-02" | "plan-06" | "plan-11";

/** Loads a designer HandwritingSheet JSON from packages/supernote-simulator/fixtures/<name>.json. */
export const loadHandwritingFixture = (
  name: HandwritingFixtureName,
): Effect.Effect<HandwritingSheet, FixtureError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const fixturesDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "fixtures",
    );

    const filePath = path.join(fixturesDir, `${name}.json`);
    const raw = yield* fs.readFileString(filePath);
    const decoded = yield* Schema.decodeEffect(HandwritingSheetJson)(raw);

    return decoded;
  }).pipe(Effect.mapError((cause) => FixtureError.make({ message: String(cause) })));

/**
 * Scales a `HandwritingSheet` uniformly from its own `width x height` into `targetSize`
 * while preserving aspect ratio (with optional top-left offset), returning `StrokeInput` strokes.
 */
export function scaleHandwritingSheet(
  sheet: HandwritingSheet,
  targetSize: PageSize,
  opts: { readonly offsetX?: number; readonly offsetY?: number } = {},
): ReadonlyArray<StrokeInput> {
  const scaleX = sheet.width > 0 ? targetSize.width / sheet.width : 1;
  const scaleY = sheet.height > 0 ? targetSize.height / sheet.height : scaleX;
  const scale = Math.min(scaleX, scaleY);
  const offsetX = opts.offsetX ?? 0;
  const offsetY = opts.offsetY ?? 0;

  return Arr.map(sheet.strokes, (stroke): StrokeInput => {
    const points = Arr.map(stroke.points, ([x, y, pressure, tMs]): StrokePoint => ({
      x: x * scale + offsetX,
      y: y * scale + offsetY,
      pressure,
      tMs,
    }));

    return {
      id: stroke.id,
      points,
      thickness: (stroke.thickness ?? 7) * scale,
      penColor: stroke.penColor ?? 0x00,
      penType: stroke.penType ?? 1,
    };
  });
}

/** Loads the 12-section long plan fixture (v1 or v2) from fixtures/longplan/v<rev>.json. */
export const loadLongPlanFixture = (
  revision: 1 | 2,
): Effect.Effect<LongPlanFixture, FixtureError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const fixturesDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "fixtures",
      "longplan",
    );

    const filePath = path.join(fixturesDir, `v${revision}.json`);
    const raw = yield* fs.readFileString(filePath);
    const decoded = yield* Schema.decodeEffect(LongPlanFixtureJson)(raw);

    return decoded;
  }).pipe(Effect.mapError((cause) => FixtureError.make({ message: String(cause) })));
