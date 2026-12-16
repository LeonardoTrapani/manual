/**
 * Sidecar `.mark` persistence and element/erasing helpers for simulated DOC/PDF pages.
 * Sidecar naming (`<docPath>.mark`) and JSON format are documented simulator assumptions.
 */

import { Effect, FileSystem, Option, Order, Path, Predicate, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import {
  isHandwritingSheet,
  type EraseRepresentation,
  type NonStrokeElementInput,
  type PageSize,
  type Rect,
  type StoredElement,
  type StrokeInput,
  type StrokePartRange,
  type StrokePoint,
  type WritableStrokes,
} from "./types.ts";

export class MarkError extends Schema.TaggedError<MarkError, { readonly brand: unique symbol }>()(
  "MarkError",
  {
    message: Schema.String,
  },
) {}

const RectSchema = Schema.Struct({
  left: Schema.Finite,
  top: Schema.Finite,
  right: Schema.Finite,
  bottom: Schema.Finite,
});

const StrokePointSchema = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  pressure: Schema.optionalKey(Schema.Finite),
  tMs: Schema.optionalKey(Schema.Finite),
});

export const StoredElementSchema = Schema.Struct({
  uuid: Schema.String,
  type: Schema.Finite,
  numInPage: Schema.Finite,
  thickness: Schema.Finite,
  penColor: Schema.Finite,
  penType: Schema.Finite,
  points: Schema.Array(StrokePointSchema),
  flagDraw: Schema.Array(Schema.Boolean),
  eraseLineTrailNums: Schema.Array(Schema.Finite),
  rect: Schema.optionalKey(RectSchema),
  text: Schema.optionalKey(Schema.String),
});

const PersistedMarkPageSchema = Schema.Struct({
  page: Schema.Finite,
  elements: Schema.Array(StoredElementSchema),
  hadMarks: Schema.optionalKey(Schema.Boolean),
});

const PersistedMarkFileSchema = Schema.Struct({
  kind: Schema.Literal("MARK"),
  version: Schema.Literal(1),
  pages: Schema.Array(PersistedMarkPageSchema),
});

const PersistedMarkJson = Schema.fromJsonString(PersistedMarkFileSchema);

export interface MarkPageRecord {
  readonly elements: ReadonlyArray<StoredElement>;
  readonly hadMarks: boolean;
}

/** Returns the sidecar `.mark` file path for a document (assumption: `<docPath>.mark`). */
export function markSidecarPathFor(docPath: string): string {
  return `${docPath}.mark`;
}

export function loadMarkSidecar(
  docPath: string,
): Effect.Effect<Map<number, MarkPageRecord>, MarkError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sidecarPath = markSidecarPathFor(docPath);
    const exists = yield* fs.exists(sidecarPath).pipe(Effect.orElseSucceed(() => false));

    if (!exists) return new Map<number, MarkPageRecord>();

    const raw = yield* fs
      .readFileString(sidecarPath)
      .pipe(Effect.mapError((cause) => MarkError.make({ message: String(cause) })));

    const parsed = yield* Schema.decodeEffect(PersistedMarkJson)(raw).pipe(
      Effect.mapError((cause) =>
        MarkError.make({ message: `Corrupt mark sidecar ${sidecarPath}: ${String(cause)}` }),
      ),
    );

    const out = new Map<number, MarkPageRecord>();

    for (const entry of parsed.pages) {
      out.set(entry.page, {
        elements: entry.elements,
        hadMarks: entry.hadMarks ?? entry.elements.length > 0,
      });
    }

    return out;
  }).pipe(Effect.withSpan("Marks.loadMarkSidecar"));
}

export function saveMarkSidecar(
  docPath: string,
  pages: ReadonlyMap<number, MarkPageRecord>,
): Effect.Effect<void, MarkError, FileSystem.FileSystem | Path.Path> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sidecarPath = markSidecarPathFor(docPath);
    yield* fs
      .makeDirectory(path.dirname(sidecarPath), { recursive: true })
      .pipe(Effect.mapError((cause) => MarkError.make({ message: String(cause) })));

    const sortedPageNums = Arr.sort([...pages.keys()], Order.Number);

    const serializedPages = Arr.filterMap(sortedPageNums, (pageNum) => {
      const record = pages.get(pageNum);

      if (record === undefined) return Result.failVoid;

      return Result.succeed({
        page: pageNum,
        elements: record.elements,
        hadMarks: record.hadMarks,
      });
    });

    const json = yield* Schema.encodeEffect(PersistedMarkJson)({
      kind: "MARK",
      version: 1,
      pages: serializedPages,
    }).pipe(Effect.mapError((cause) => MarkError.make({ message: String(cause) })));

    yield* fs
      .writeFileString(sidecarPath, json)
      .pipe(Effect.mapError((cause) => MarkError.make({ message: String(cause) })));
  }).pipe(Effect.withSpan("Marks.saveMarkSidecar"));
}

export function maxNumInPage(elements: ReadonlyArray<StoredElement>): number {
  let maxNum = 0;

  for (const el of elements) {
    if (el.numInPage > maxNum) maxNum = el.numInPage;
  }

  return maxNum;
}

export function normalizeStrokes(
  input: WritableStrokes,
  targetPage: PageSize,
  nextNumStart: number,
  uuidPrefix: string,
): ReadonlyArray<StoredElement> {
  if (isHandwritingSheet(input)) {
    const scaleX = input.width > 0 ? targetPage.width / input.width : 1;
    const scaleY = input.height > 0 ? targetPage.height / input.height : scaleX;
    const scale = Math.min(scaleX, scaleY);

    return Arr.map(input.strokes, (stroke, idx): StoredElement => {
      const points = Arr.map(stroke.points, ([x, y, pressure, tMs]): StrokePoint => ({
        x: x * scale,
        y: y * scale,
        pressure,
        tMs,
      }));

      return {
        uuid: stroke.id.length > 0 ? `${uuidPrefix}_${stroke.id}` : `${uuidPrefix}_${idx}`,
        type: 0,
        numInPage: nextNumStart + idx,
        thickness: (stroke.thickness ?? 7) * scale,
        penColor: stroke.penColor ?? 0x00,
        penType: stroke.penType ?? 1,
        points,
        flagDraw: Arr.map(points, () => true),
        eraseLineTrailNums: [],
      };
    });
  }

  return Arr.map(input, (stroke: StrokeInput, idx): StoredElement => ({
    uuid: stroke.id ?? `${uuidPrefix}_${idx}`,
    type: 0,
    numInPage: nextNumStart + idx,
    thickness: stroke.thickness ?? 7,
    penColor: stroke.penColor ?? 0x00,
    penType: stroke.penType ?? 1,
    points: stroke.points,
    flagDraw: stroke.flagDraw ?? Arr.map(stroke.points, () => true),
    eraseLineTrailNums: stroke.eraseLineTrailNums ?? [],
  }));
}

export function buildNonStrokeElement(
  input: NonStrokeElementInput,
  numInPage: number,
  uuidPrefix: string,
): StoredElement {
  const base: StoredElement = {
    uuid: input.id ?? `${uuidPrefix}_el_${input.type}`,
    type: input.type,
    numInPage,
    thickness: 0,
    penColor: 0x00,
    penType: 0,
    points: [],
    flagDraw: [],
    eraseLineTrailNums: [],
  };

  return Object.assign(
    {},
    base,
    input.rect === undefined ? undefined : { rect: input.rect },
    input.text === undefined ? undefined : { text: input.text },
  );
}

export interface ErasedState {
  readonly erasedNums: ReadonlySet<number>;
  readonly eraserUuids: ReadonlySet<string>;
}

export function collectErasedState(elements: ReadonlyArray<StoredElement>): ErasedState {
  const erasedNums = new Set<number>();
  const eraserUuids = new Set<string>();

  for (const el of elements) {
    if (el.type === 0 && el.eraseLineTrailNums.length > 0) {
      eraserUuids.add(el.uuid);

      for (const num of el.eraseLineTrailNums) {
        erasedNums.add(num);
      }
    }
  }

  return { erasedNums, eraserUuids };
}

function isStrokeVisible(
  el: StoredElement,
  erasedNums: ReadonlySet<number>,
  eraserUuids: ReadonlySet<string>,
): boolean {
  if (el.type !== 0) return false;

  if (eraserUuids.has(el.uuid) || erasedNums.has(el.numInPage)) return false;

  for (let i = 0; i < el.points.length; i += 1) {
    if (el.flagDraw[i] ?? true) return true;
  }

  return false;
}

export function pageHasVisibleElements(elements: ReadonlyArray<StoredElement>): boolean {
  const { erasedNums, eraserUuids } = collectErasedState(elements);

  for (const el of elements) {
    if (el.type !== 0) return true;

    if (isStrokeVisible(el, erasedNums, eraserUuids)) return true;
  }

  return false;
}

function matchesSelector(el: StoredElement, selector: number | string): boolean {
  if (el.type !== 0 || el.eraseLineTrailNums.length > 0) return false;

  if (Predicate.isNumber(selector)) return el.numInPage === selector;

  return el.uuid === selector || Str.endsWith(`_${selector}`)(el.uuid);
}

function makeEraserTrailElement(
  targetNums: ReadonlyArray<number>,
  numInPage: number,
  uuid: string,
): StoredElement {
  return {
    uuid,
    type: 0,
    numInPage,
    thickness: 20,
    penColor: 0xfe,
    penType: 1,
    points: [],
    flagDraw: [],
    eraseLineTrailNums: targetNums,
  };
}

export function applyEraseStroke(
  elements: ReadonlyArray<StoredElement>,
  selector: number | string,
  mode: EraseRepresentation,
  eraserUuid: string,
): Effect.Effect<ReadonlyArray<StoredElement>, MarkError> {
  const targetOpt = Arr.findFirst(elements, (el) => matchesSelector(el, selector));

  if (Option.isNone(targetOpt)) {
    return Effect.fail(
      MarkError.make({ message: `No stroke matching "${String(selector)}" on page` }),
    );
  }

  const target = targetOpt.value;

  if (mode === "remove") {
    return Effect.succeed(Arr.filter(elements, (el) => el.uuid !== target.uuid));
  }

  if (mode === "flag_draw") {
    return Effect.succeed(
      Arr.map(elements, (el) =>
        el.uuid === target.uuid ? { ...el, flagDraw: Arr.map(el.points, () => false) } : el,
      ),
    );
  }

  const nextNum = maxNumInPage(elements) + 1;
  const eraserEl = makeEraserTrailElement([target.numInPage], nextNum, eraserUuid);

  return Effect.succeed([...elements, eraserEl]);
}

function pointInRect(pt: StrokePoint, rect: Rect): boolean {
  return pt.x >= rect.left && pt.x <= rect.right && pt.y >= rect.top && pt.y <= rect.bottom;
}

export function applyEraseStrokePart(
  elements: ReadonlyArray<StoredElement>,
  selector: number | string,
  range: StrokePartRange,
): Effect.Effect<ReadonlyArray<StoredElement>, MarkError> {
  const targetOpt = Arr.findFirst(elements, (el) => matchesSelector(el, selector));

  if (Option.isNone(targetOpt)) {
    return Effect.fail(
      MarkError.make({ message: `No stroke matching "${String(selector)}" on page` }),
    );
  }

  const target = targetOpt.value;
  let erasedCount = 0;

  if ("startPoint" in range) {
    if (
      !Number.isInteger(range.startPoint) ||
      !Number.isInteger(range.endPoint) ||
      range.startPoint < 0 ||
      range.endPoint <= range.startPoint ||
      range.endPoint > target.points.length
    ) {
      return Effect.fail(
        MarkError.make({
          message: `Invalid stroke point range [${range.startPoint}, ${range.endPoint}) for stroke of length ${target.points.length}`,
        }),
      );
    }

    const updatedFlags = Arr.map(target.points, (_, idx) => {
      if (idx >= range.startPoint && idx < range.endPoint) {
        erasedCount += 1;

        return false;
      }

      return target.flagDraw[idx] ?? true;
    });

    return Effect.succeed(
      Arr.map(elements, (el) => (el.uuid === target.uuid ? { ...el, flagDraw: updatedFlags } : el)),
    );
  }

  const updatedFlags = Arr.map(target.points, (pt, idx) => {
    if (pointInRect(pt, range.rect)) {
      erasedCount += 1;

      return false;
    }

    return target.flagDraw[idx] ?? true;
  });

  if (erasedCount === 0) {
    return Effect.fail(
      MarkError.make({ message: `No points of stroke "${String(selector)}" fell inside rect` }),
    );
  }

  return Effect.succeed(
    Arr.map(elements, (el) => (el.uuid === target.uuid ? { ...el, flagDraw: updatedFlags } : el)),
  );
}

export function applyErasePage(
  elements: ReadonlyArray<StoredElement>,
  mode: EraseRepresentation,
  eraserUuid: string,
): ReadonlyArray<StoredElement> {
  if (mode === "remove") {
    return Arr.filter(elements, (el) => el.type !== 0);
  }

  if (mode === "flag_draw") {
    return Arr.map(elements, (el) =>
      el.type === 0 && el.eraseLineTrailNums.length === 0
        ? { ...el, flagDraw: Arr.map(el.points, () => false) }
        : el,
    );
  }

  const { erasedNums, eraserUuids } = collectErasedState(elements);

  const visibleNums = Arr.filterMap(elements, (el) =>
    isStrokeVisible(el, erasedNums, eraserUuids) ? Result.succeed(el.numInPage) : Result.failVoid,
  );

  if (visibleNums.length === 0) return elements;

  const nextNum = maxNumInPage(elements) + 1;
  const eraserEl = makeEraserTrailElement(visibleNums, nextNum, eraserUuid);

  return [...elements, eraserEl];
}
