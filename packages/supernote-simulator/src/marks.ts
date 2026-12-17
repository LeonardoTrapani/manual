/**
 * Pen marks: the `.mark` sidecar of a DOC file, and writing and erasing on a page's element list.
 * The sidecar's name (`<docPath>.mark`) and JSON format are assumptions listed in the README.
 */

import { Effect, FileSystem, Option, Order, Path, Predicate, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { scaleHandwritingSheet } from "./fixtures.ts";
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

/**
 * Turns handwriting into page elements numbered from `firstNum`. A sheet is scaled from its own
 * size; its ids get the number as a prefix, so writing one sheet twice keeps every uuid unique.
 */
export function normalizeStrokes(
  input: WritableStrokes,
  targetPage: PageSize,
  firstNum: number,
): ReadonlyArray<StoredElement> {
  const strokes: ReadonlyArray<StrokeInput> = isHandwritingSheet(input)
    ? Arr.map(scaleHandwritingSheet(input, targetPage), (stroke, idx) => ({
        ...stroke,
        id: `st_${firstNum + idx}_${stroke.id ?? "stroke"}`,
      }))
    : input;

  return Arr.map(strokes, (stroke, idx): StoredElement => ({
    uuid: stroke.id ?? `st_${firstNum + idx}`,
    type: 0,
    numInPage: firstNum + idx,
    thickness: stroke.thickness ?? 7,
    penColor: stroke.penColor ?? 0x00,
    penType: stroke.penType ?? 1,
    points: stroke.points,
    flagDraw: stroke.flagDraw ?? Arr.map(stroke.points, () => true),
    eraseLineTrailNums: stroke.eraseLineTrailNums ?? [],
  }));
}

/** Appends elements; uuids identify elements for erasing, so a repeated one is refused. */
export function appendElements(
  existing: ReadonlyArray<StoredElement>,
  added: ReadonlyArray<StoredElement>,
): Effect.Effect<ReadonlyArray<StoredElement>, MarkError> {
  const uuids = new Set(Arr.map(existing, (el) => el.uuid));

  for (const el of added) {
    if (uuids.has(el.uuid)) {
      return Effect.fail(
        MarkError.make({ message: `The page already has an element "${el.uuid}"` }),
      );
    }

    uuids.add(el.uuid);
  }

  return Effect.succeed([...existing, ...added]);
}

export function buildNonStrokeElement(
  input: NonStrokeElementInput,
  numInPage: number,
): StoredElement {
  const base: StoredElement = {
    uuid: input.id ?? `el_${numInPage}_${input.type}`,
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

/**
 * The eraser's own trail: a stroke element that crosses what it erased. It has real points and a
 * black pen, so a plugin that draws it as ink shows a visible line instead of passing unnoticed.
 */
function makeEraserTrail(targets: ReadonlyArray<StoredElement>, numInPage: number): StoredElement {
  const points = Arr.flatMap(targets, ({ points: path }) =>
    Arr.filter([path[0], path[path.length - 1]], Predicate.isNotUndefined),
  );

  return {
    uuid: `er_${numInPage}`,
    type: 0,
    numInPage,
    thickness: 20,
    penColor: 0x00,
    penType: 1,
    points,
    flagDraw: Arr.map(points, () => true),
    eraseLineTrailNums: Arr.map(targets, (el) => el.numInPage),
  };
}

export function applyEraseStroke(
  elements: ReadonlyArray<StoredElement>,
  selector: number | string,
  mode: EraseRepresentation,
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

  return Effect.succeed([...elements, makeEraserTrail([target], maxNumInPage(elements) + 1)]);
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

  if (
    "startPoint" in range &&
    !(
      Number.isInteger(range.startPoint) &&
      Number.isInteger(range.endPoint) &&
      range.startPoint >= 0 &&
      range.endPoint > range.startPoint &&
      range.endPoint <= target.points.length
    )
  ) {
    return Effect.fail(
      MarkError.make({
        message: `Invalid stroke point range [${range.startPoint}, ${range.endPoint}) for stroke of length ${target.points.length}`,
      }),
    );
  }

  const isErased = (pt: StrokePoint, idx: number): boolean =>
    "startPoint" in range
      ? idx >= range.startPoint && idx < range.endPoint
      : pointInRect(pt, range.rect);

  if (!Arr.some(target.points, isErased)) {
    return Effect.fail(
      MarkError.make({ message: `No points of stroke "${String(selector)}" fell inside rect` }),
    );
  }

  const flagDraw = Arr.map(
    target.points,
    (pt, idx) => !isErased(pt, idx) && (target.flagDraw[idx] ?? true),
  );

  return Effect.succeed(
    Arr.map(elements, (el) => (el.uuid === target.uuid ? { ...el, flagDraw } : el)),
  );
}

export function applyErasePage(
  elements: ReadonlyArray<StoredElement>,
  mode: EraseRepresentation,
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
  const visible = Arr.filter(elements, (el) => isStrokeVisible(el, erasedNums, eraserUuids));

  return visible.length === 0
    ? elements
    : [...elements, makeEraserTrail(visible, maxNumInPage(elements) + 1)];
}
