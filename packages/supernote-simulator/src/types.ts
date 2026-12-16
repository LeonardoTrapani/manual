/** Shared types for the Supernote device simulator. */

import * as Arr from "effect/Array";

export type DeviceType = 4 | 5;

export type FileAppType = "NOTE" | "DOC";

export type EraseRepresentation = "eraser_trail" | "flag_draw" | "remove";

export type NonStrokeElementType = 100 | 200 | 500 | 501 | 502 | 600 | 700 | 800;

export interface NonStrokeElementInput {
  readonly id?: string;
  readonly type: NonStrokeElementType;
  readonly rect?: Rect;
  readonly text?: string;
}

export type StrokePartRange =
  | { readonly startPoint: number; readonly endPoint: number }
  | { readonly rect: Rect };

export type PermissionName =
  | "plugin.permission.INTERNET"
  | "plugin.permission.FILE:READ"
  | "plugin.permission.FILE:WRITE"
  | "plugin.permission.FILE:DELETE";

export type PermissionPolicy = "always" | "once" | "deny" | "deny_once";

export interface StrokePoint {
  readonly x: number;
  readonly y: number;
  readonly pressure?: number;
  readonly tMs?: number;
}

/** `[x, y, pressure (0..1), tMs]` in page pixels, matching the designer handwriting schema. */
export type HandwritingPointTuple = readonly [number, number, number, number];

export interface HandwritingStroke {
  readonly id: string;
  readonly points: ReadonlyArray<HandwritingPointTuple>;
  readonly penColor?: number;
  readonly penType?: number;
  readonly thickness?: number;
}

/** Portable handwriting data format shared across film, README, and simulator. */
export interface HandwritingSheet {
  readonly width: number;
  readonly height: number;
  readonly strokes: ReadonlyArray<HandwritingStroke>;
}

export interface StrokeInput {
  readonly id?: string;
  readonly points: ReadonlyArray<StrokePoint>;
  readonly penColor?: number;
  readonly penType?: number;
  readonly thickness?: number;
  readonly flagDraw?: ReadonlyArray<boolean>;
  readonly eraseLineTrailNums?: ReadonlyArray<number>;
}

export type WritableStrokes = HandwritingSheet | ReadonlyArray<StrokeInput>;

export interface Rect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface PageSize {
  readonly width: number;
  readonly height: number;
}

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface DrawableStroke {
  readonly color: number;
  readonly width: number;
  readonly alpha: number;
  readonly segments: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
}

export interface RegisteredButton {
  readonly id: number;
  readonly type: 1 | 2 | 3;
  readonly appTypes: ReadonlyArray<string>;
  readonly name: string;
  readonly icon?: string;
  readonly editDataTypes?: ReadonlyArray<number>;
  readonly showType?: number;
  readonly enabled: boolean;
}

export interface StoredElement {
  readonly uuid: string;
  readonly type: number;
  readonly numInPage: number;
  readonly thickness: number;
  readonly penColor: number;
  readonly penType: number;
  readonly points: ReadonlyArray<StrokePoint>;
  readonly flagDraw: ReadonlyArray<boolean>;
  readonly eraseLineTrailNums: ReadonlyArray<number>;
  readonly rect?: Rect;
  readonly text?: string;
}

export interface StoredPage {
  readonly width: number;
  readonly height: number;
  readonly templatePath?: string;
  /** What the note file holds; `saveCurrentNote` copies the canvas here. */
  readonly savedElements: ReadonlyArray<StoredElement>;
  /** What the person sees, including strokes and erasures that are not saved yet. */
  readonly canvasElements: ReadonlyArray<StoredElement>;
}

export interface NetworkRequestRecord {
  readonly method: string;
  readonly url: string;
  readonly resolvedUrl: string;
  readonly status?: number;
  readonly fault?: string;
  readonly durationMs: number;
}

export function isHandwritingSheet(value: WritableStrokes): value is HandwritingSheet {
  return !Arr.isArray(value);
}
