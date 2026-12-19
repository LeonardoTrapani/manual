/**
 * Supernote device core + sn-plugin-lib module implementation.
 * Matches sn-plugin-lib@0.2.5 API signatures, parameter validation, element shapes, permissions,
 * notebooks, lasso selection, buttons by open file type, and lifecycle events.
 * DOC files keep no state in memory: every read goes to the PDF and its `.mark` sidecar on disk.
 */

import { Effect, FiberSet, FileSystem, Option, Order, Path, Result, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import {
  appendElements,
  applyErasePage,
  applyEraseStroke,
  applyEraseStrokePart,
  buildNonStrokeElement,
  collectErasedState,
  loadMarkSidecar,
  MarkError,
  markSidecarPathFor,
  maxNumInPage,
  normalizeStrokes,
  pageHasVisibleElements,
  saveMarkSidecar,
  StoredElementSchema,
} from "./marks.ts";
import {
  fitPdfPageToScreen,
  inspectPdfBytes,
  isPdfBytes,
  PdfError,
  renderPdfPageBytes,
  sha256Hex,
} from "./pdf.ts";
import {
  cloneRgba,
  createBlankRgba,
  cropRgba,
  decodePng,
  drawStrokeOnRgba,
  encodePng,
  mapSupernotePenStyle,
  scaleRgba,
} from "./png.ts";
import { NativeElementCache, type SdkElement } from "./sdkElement.ts";
import type {
  DeviceType,
  EraseRepresentation,
  FileAppType,
  NonStrokeElementInput,
  PageSize,
  PermissionName,
  PermissionPolicy,
  Rect,
  RegisteredButton,
  RgbaImage,
  StoredElement,
  StoredPage,
  StrokePartRange,
  StrokePoint,
  WritableStrokes,
} from "./types.ts";

/** The file an SDK call or a person's action names is not on the device. */
class FileMissingError extends Schema.TaggedError<
  FileMissingError,
  { readonly brand: unique symbol }
>()("FileMissingError", {
  message: Schema.String,
}) {}

type DocError = FileMissingError | PdfError | MarkError;

interface ApiResponse<T> {
  readonly success: boolean;
  readonly result?: T;
  readonly error?: { readonly code: number; readonly message: string };
}

const PersistedNotePageSchema = Schema.Struct({
  width: Schema.Finite,
  height: Schema.Finite,
  templatePath: Schema.optionalKey(Schema.String),
  elements: Schema.Array(StoredElementSchema),
});

const PersistedNoteFileSchema = Schema.Struct({
  kind: Schema.Literal("NOTE"),
  pages: Schema.Array(PersistedNotePageSchema),
});

const PersistedNoteJson = Schema.fromJsonString(PersistedNoteFileSchema);

const DocPageSchema = Schema.Struct({
  width: Schema.Finite,
  height: Schema.Finite,
  basePngPath: Schema.optionalKey(Schema.String),
});

/** The stand-in file that `createDocument` writes for tests that need no real PDF. */
const PersistedDocJson = Schema.fromJsonString(
  Schema.Struct({ kind: Schema.Literal("DOC"), pages: Schema.Array(DocPageSchema) }),
);

type DocPage = typeof DocPageSchema.Type;

interface ButtonListener {
  onButtonPress(event: { readonly id: number }): void | Promise<void>;
}

interface ConfigButtonListener {
  onClick(): void;
}

interface PluginLifeListener {
  onMsg(msg: { readonly state: number }): void;
}

interface LoadedDoc {
  readonly pages: ReadonlyArray<DocPage>;
  readonly pdfBytes: Option.Option<Uint8Array>;
}

const ALLOWED_APP_TYPES = new Set(["NOTE", "DOC"]);

const DEFAULT_PERMISSIONS: ReadonlyArray<readonly [PermissionName, PermissionPolicy]> = [
  ["plugin.permission.INTERNET", "always"],
  ["plugin.permission.FILE:READ", "always"],
  ["plugin.permission.FILE:WRITE", "always"],
  ["plugin.permission.FILE:DELETE", "always"],
];

/** Default screen size for Nomad (4) vs Manta (5). */
export function screenSizeForDevice(deviceType: DeviceType): PageSize {
  return deviceType === 5 ? { width: 1920, height: 2560 } : { width: 1404, height: 1872 };
}

function isNotePath(filePath: string): boolean {
  return Str.endsWith(".note")(Str.toLowerCase(filePath));
}

function ok<T>(result: T): ApiResponse<T> {
  return { success: true, result };
}

function fail<T>(code: number, message: string): ApiResponse<T> {
  return { success: false, error: { code, message } };
}

/** `APIError` code of sn-plugin-lib@0.2.5 for a parameter that `verifyParams` rejects. */
const PARAM_ERROR = 107;

function pathProblem(param: string, value: string): Option.Option<string> {
  return Str.trim(value).length === 0
    ? Option.some(`${param} cannot be an empty string`)
    : Option.none();
}

function integerProblem(
  param: string,
  value: number,
  min: number,
  max = Number.POSITIVE_INFINITY,
): Option.Option<string> {
  if (!Number.isFinite(value)) return Option.some(`${param} must be a valid number`);

  if (!Number.isInteger(value)) return Option.some(`${param} must be an integer`);

  if (value < min) return Option.some(`${param} must be >= ${min}`);

  return value > max ? Option.some(`${param} must be <= ${max}`) : Option.none();
}

/** Answers like the library: the first rejected parameter, else the result or the host's error. */
function respond<A, R>(
  problems: ReadonlyArray<Option.Option<string>>,
  run: Effect.Effect<A, DocError, R>,
): Effect.Effect<ApiResponse<A>, never, R> {
  const problem = Option.firstSomeOf(problems);

  if (Option.isSome(problem)) return Effect.succeed(fail(PARAM_ERROR, problem.value));

  return run.pipe(
    Effect.map((result): ApiResponse<A> => ok(result)),
    Effect.catchTag("FileMissingError", (error) => Effect.succeed(fail<A>(404, error.message))),
    Effect.catch((error) => Effect.succeed(fail<A>(500, error.message))),
  );
}

function readBytesStream(
  filePath: string,
): Effect.Effect<Uint8Array, PdfError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.stream(filePath).pipe(
      Stream.runFold(
        (): Array<Uint8Array> => [],
        (acc, chunk) => {
          acc.push(chunk);

          return acc;
        },
      ),
      Effect.mapBoth({
        onSuccess: (chunks): Uint8Array => Buffer.concat(chunks),
        onFailure: (cause) =>
          PdfError.make({ message: `Failed to read "${filePath}": ${String(cause)}` }),
      }),
    );
  });
}

interface PageLayers {
  readonly blank: RgbaImage;
  readonly marked: RgbaImage;
}

function renderElementsOnImage(base: RgbaImage, elements: ReadonlyArray<StoredElement>): RgbaImage {
  const out = cloneRgba(base);
  const { erasedNums, eraserUuids } = collectErasedState(elements);

  for (const el of elements) {
    if (el.type !== 0 || eraserUuids.has(el.uuid) || erasedNums.has(el.numInPage)) continue;

    const style = mapSupernotePenStyle(el.penColor, el.penType, el.thickness);
    let segment: Array<StrokePoint> = [];

    for (let i = 0; i < el.points.length; i += 1) {
      const pt = el.points[i];
      const visible = el.flagDraw[i] ?? true;

      if (pt === undefined || !visible) {
        if (segment.length > 0) {
          drawStrokeOnRgba(out, segment, style);
          segment = [];
        }

        continue;
      }

      segment.push(pt);
    }

    if (segment.length > 0) {
      drawStrokeOnRgba(out, segment, style);
    }
  }

  return out;
}

function makeStoredPage(params: {
  readonly width: number;
  readonly height: number;
  readonly templatePath?: string;
  readonly savedElements?: ReadonlyArray<StoredElement>;
}): StoredPage {
  const saved = params.savedElements ?? [];

  return Object.assign(
    {},
    {
      width: params.width,
      height: params.height,
      savedElements: saved,
      canvasElements: saved,
    } satisfies StoredPage,
    params.templatePath === undefined ? undefined : { templatePath: params.templatePath },
  );
}

export interface CurrentFileRef {
  readonly filePath: string;
  readonly page: number;
}

export class SupernoteDeviceCore {
  readonly pluginDir: string;
  readonly externalStorageDir: string;
  readonly deviceType: DeviceType;
  readonly callLog: Array<string> = [];
  readonly recycledUuids: Array<string> = [];
  readonly requestedPermissions: Array<string> = [];

  private readonly notebooks = new Map<string, Array<StoredPage>>();
  /** Page sizes by the SHA-256 of the PDF, so replaced bytes are always inspected again. */
  private readonly pdfPagesBySha = new Map<string, ReadonlyArray<DocPage>>();
  private readonly elementCache = new NativeElementCache();
  private readonly lastViewedPages = new Map<string, number>();

  private readonly permissionPolicies = new Map<string, PermissionPolicy>(DEFAULT_PERMISSIONS);
  private readonly sessionGrantedOnce = new Set<string>();
  private readonly customPermissionHandlers = new Map<string, (desc?: string) => number>();

  private markPagesListsErasedPages: boolean;
  private currentFilePath = "";
  private currentPage = 0;
  private activeLasso: Option.Option<Rect> = Option.none();
  private pluginViewVisible = false;

  private readonly registeredButtons = new Map<number, RegisteredButton>();
  private configButtonRegistered = false;
  private readonly buttonListeners = new Map<number, ButtonListener>();
  private readonly configListeners = new Map<number, ConfigButtonListener>();
  private readonly lifeListeners = new Map<number, PluginLifeListener>();
  private listenerIdSeq = 0;
  private lastButtonEvent: Option.Option<{ readonly id: number }> = Option.none();
  private lastConfigEvent = false;
  private lastLifeEvent: Option.Option<{ readonly state: number }> = Option.none();

  private readonly stateListeners = new Set<() => void>();

  constructor(params: {
    readonly pluginDir: string;
    readonly externalStorageDir: string;
    readonly deviceType?: DeviceType;
    readonly markPagesListsErasedPages?: boolean;
  }) {
    this.pluginDir = params.pluginDir;
    this.externalStorageDir = params.externalStorageDir;
    this.deviceType = params.deviceType ?? 4;
    this.markPagesListsErasedPages = params.markPagesListsErasedPages ?? false;
  }

  setMarkPagesListsErasedPages(enabled: boolean): void {
    this.markPagesListsErasedPages = enabled;
  }

  getMarkPagesListsErasedPages(): boolean {
    return this.markPagesListsErasedPages;
  }

  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);

    return () => {
      this.stateListeners.delete(listener);
    };
  }

  notifyStateChange(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }

  resetPluginProcess(): void {
    this.registeredButtons.clear();
    this.configButtonRegistered = false;
    this.buttonListeners.clear();
    this.configListeners.clear();
    this.lifeListeners.clear();
    this.lastButtonEvent = Option.none();
    this.lastConfigEvent = false;
    this.lastLifeEvent = Option.none();
    this.pluginViewVisible = false;
    this.sessionGrantedOnce.clear();
    this.elementCache.clear();
  }

  /** Forgets the canvas of a note whose file was written from outside. */
  onFileWritten(filePath: string): void {
    this.notebooks.delete(filePath);
  }

  onFileMoved(fromPath: string, toPath: string): void {
    const note = this.notebooks.get(fromPath);

    if (note !== undefined) {
      this.notebooks.delete(fromPath);
      this.notebooks.set(toPath, note);
    }

    const lastPage = this.lastViewedPages.get(fromPath);

    if (lastPage !== undefined) {
      this.lastViewedPages.delete(fromPath);
      this.lastViewedPages.set(toPath, lastPage);
    }
  }

  setPermission(permission: PermissionName, policy: PermissionPolicy): void {
    this.permissionPolicies.set(permission, policy);
    this.customPermissionHandlers.delete(permission);

    if (policy !== "once") {
      this.sessionGrantedOnce.delete(permission);
    }
  }

  setPermissionHandler(permission: PermissionName, handler: (desc?: string) => number): void {
    this.customPermissionHandlers.set(permission, handler);
  }

  hasPermissionSync(permission: string): number {
    const policy = this.permissionPolicies.get(permission) ?? "deny";

    if (policy === "always") return 2;

    if (policy === "once") return this.sessionGrantedOnce.has(permission) ? 1 : 0;

    return 0;
  }

  requestPermissionSync(permission: string, desc?: string): number {
    this.requestedPermissions.push(permission);
    const custom = this.customPermissionHandlers.get(permission);

    if (custom !== undefined) {
      const code = custom(desc);

      if (code === 2) {
        this.permissionPolicies.set(permission, "always");
      } else if (code === 1) {
        this.permissionPolicies.set(permission, "once");
        this.sessionGrantedOnce.add(permission);
      }

      return code;
    }

    const policy = this.permissionPolicies.get(permission) ?? "deny";

    if (policy === "always") return 2;

    if (policy === "once") {
      this.sessionGrantedOnce.add(permission);

      return 1;
    }

    if (policy === "deny_once") {
      this.permissionPolicies.set(permission, "always");

      return 0;
    }

    return 0;
  }

  endForegroundSession(): void {
    this.sessionGrantedOnce.clear();
  }

  getRegisteredButtons(): ReadonlyArray<RegisteredButton> {
    return [...this.registeredButtons.values()];
  }

  currentFileType(): Option.Option<FileAppType> {
    if (this.currentFilePath.length === 0) return Option.none();

    return Option.some(isNotePath(this.currentFilePath) ? "NOTE" : "DOC");
  }

  getVisibleButtons(buttonType?: 1 | 2 | 3): ReadonlyArray<RegisteredButton> {
    const fileTypeOpt = this.currentFileType();

    if (Option.isNone(fileTypeOpt)) return [];

    const fileType = fileTypeOpt.value;

    return Arr.filter(
      [...this.registeredButtons.values()],
      (b) =>
        b.enabled &&
        b.appTypes.includes(fileType) &&
        (buttonType === undefined || b.type === buttonType),
    );
  }

  isConfigButtonRegistered(): boolean {
    return this.configButtonRegistered;
  }

  isPluginViewVisible(): boolean {
    return this.pluginViewVisible;
  }

  setPluginViewVisible(visible: boolean): void {
    this.pluginViewVisible = visible;
    this.notifyStateChange();
  }

  getCurrentFile(): CurrentFileRef {
    return { filePath: this.currentFilePath, page: this.currentPage };
  }

  persistNoteToDisk(filePath: string, pages: ReadonlyArray<StoredPage>) {
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });

      const serialized = yield* Schema.encodeEffect(PersistedNoteJson)({
        kind: "NOTE",
        pages: Arr.map(pages, (p) =>
          p.templatePath === undefined
            ? { width: p.width, height: p.height, elements: p.savedElements }
            : {
                width: p.width,
                height: p.height,
                templatePath: p.templatePath,
                elements: p.savedElements,
              },
        ),
      });

      yield* fs.writeFileString(filePath, serialized);
    }).pipe(Effect.withSpan("SupernoteCore.persistNoteToDisk"));
  }

  loadNotePages(
    filePath: string,
  ): Effect.Effect<Option.Option<Array<StoredPage>>, never, FileSystem.FileSystem> {
    const { notebooks } = this;

    return Effect.gen(function* () {
      const cached = notebooks.get(filePath);

      if (cached !== undefined) return Option.some(cached);

      const fs = yield* FileSystem.FileSystem;
      const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));

      if (!exists) return Option.none();

      const textOpt = yield* fs.readFileString(filePath).pipe(Effect.option);

      if (Option.isNone(textOpt)) return Option.none();

      const parsedOpt = yield* Schema.decodeEffect(PersistedNoteJson)(textOpt.value).pipe(
        Effect.option,
      );

      if (Option.isNone(parsedOpt)) return Option.none();

      const loaded: Array<StoredPage> = Arr.map(parsedOpt.value.pages, (p) =>
        makeStoredPage(
          p.templatePath === undefined
            ? { width: p.width, height: p.height, savedElements: p.elements }
            : {
                width: p.width,
                height: p.height,
                templatePath: p.templatePath,
                savedElements: p.elements,
              },
        ),
      );

      notebooks.set(filePath, loaded);

      return Option.some(loaded);
    }).pipe(Effect.withSpan("SupernoteCore.loadNotePages"));
  }

  /** Reads a DOC from disk: a real PDF, or the stand-in file that `createDocument` writes. */
  loadDoc(
    filePath: string,
  ): Effect.Effect<LoadedDoc, FileMissingError | PdfError, FileSystem.FileSystem> {
    const { deviceType, pdfPagesBySha } = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));

      if (!exists) {
        return yield* FileMissingError.make({ message: `File not found: ${filePath}` });
      }

      const bytes = yield* readBytesStream(filePath);

      if (!isPdfBytes(bytes)) {
        const stored = yield* Schema.decodeEffect(PersistedDocJson)(
          new TextDecoder().decode(bytes),
        ).pipe(
          Effect.mapError((cause) =>
            PdfError.make({
              message: `"${filePath}" is not a PDF (no %PDF- header): ${String(cause)}`,
            }),
          ),
        );

        return { pages: stored.pages, pdfBytes: Option.none() } satisfies LoadedDoc;
      }

      const sha256 = yield* sha256Hex(bytes);
      const known = pdfPagesBySha.get(sha256);

      if (known !== undefined) {
        return { pages: known, pdfBytes: Option.some(bytes) } satisfies LoadedDoc;
      }

      const info = yield* inspectPdfBytes(bytes);
      const screen = screenSizeForDevice(deviceType);

      const pages: ReadonlyArray<DocPage> = Arr.map(info.pages, (p) =>
        fitPdfPageToScreen(p.widthPt, p.heightPt, screen),
      );

      pdfPagesBySha.set(sha256, pages);

      return { pages, pdfBytes: Option.some(bytes) } satisfies LoadedDoc;
    }).pipe(Effect.withSpan("SupernoteCore.loadDoc"));
  }

  private loadDocPage(filePath: string, pageIndex: number) {
    return Effect.flatMap(this.loadDoc(filePath), (doc) => {
      const page = doc.pages[pageIndex];

      return page === undefined
        ? Effect.fail(
            PdfError.make({
              message: `Page ${pageIndex} out of range ("${filePath}" has ${doc.pages.length} pages)`,
            }),
          )
        : Effect.succeed({ page, pdfBytes: doc.pdfBytes });
    });
  }

  /** The saved elements of a page, as the SDK's file APIs see them. */
  private loadSavedElements(
    filePath: string,
    pageIndex: number,
  ): Effect.Effect<ReadonlyArray<StoredElement>, DocError, FileSystem.FileSystem> {
    const core = this;

    return Effect.gen(function* () {
      if (isNotePath(filePath)) {
        const pagesOpt = yield* core.loadNotePages(filePath);

        return Option.isSome(pagesOpt) ? (pagesOpt.value[pageIndex]?.savedElements ?? []) : [];
      }

      yield* core.loadDocPage(filePath, pageIndex);
      const marks = yield* loadMarkSidecar(filePath);

      return marks.get(pageIndex)?.elements ?? [];
    });
  }

  private loadPageCount(
    filePath: string,
  ): Effect.Effect<number, FileMissingError | PdfError, FileSystem.FileSystem> {
    if (!isNotePath(filePath)) {
      return Effect.map(this.loadDoc(filePath), (doc) => doc.pages.length);
    }

    return Effect.flatMap(this.loadNotePages(filePath), (pagesOpt) =>
      Option.isSome(pagesOpt)
        ? Effect.succeed(pagesOpt.value.length)
        : Effect.fail(FileMissingError.make({ message: `File not found: ${filePath}` })),
    );
  }

  createNotebook(
    filePath: string,
    pages: ReadonlyArray<{ readonly templatePath?: string; readonly size?: PageSize }>,
  ) {
    const { deviceType, notebooks } = this;

    const persist = (fp: string, list: ReadonlyArray<StoredPage>) =>
      this.persistNoteToDisk(fp, list);

    return Effect.gen(function* () {
      const fallback = screenSizeForDevice(deviceType);

      const list: Array<StoredPage> = Arr.map(pages, (p) =>
        makeStoredPage(
          p.templatePath === undefined
            ? { width: p.size?.width ?? fallback.width, height: p.size?.height ?? fallback.height }
            : {
                width: p.size?.width ?? fallback.width,
                height: p.size?.height ?? fallback.height,
                templatePath: p.templatePath,
              },
        ),
      );

      notebooks.set(filePath, list);
      yield* persist(filePath, list);
    }).pipe(Effect.withSpan("SupernoteCore.createNotebook"));
  }

  createDocument(
    filePath: string,
    pages: ReadonlyArray<{ readonly basePngPath?: string; readonly size?: PageSize }>,
  ) {
    const { deviceType } = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fallback = screenSizeForDevice(deviceType);

      yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });

      const text = yield* Schema.encodeEffect(PersistedDocJson)({
        kind: "DOC",
        pages: Arr.map(pages, ({ size = fallback, basePngPath }): DocPage =>
          basePngPath === undefined
            ? { width: size.width, height: size.height }
            : { width: size.width, height: size.height, basePngPath },
        ),
      });

      yield* fs.writeFileString(filePath, text);
      // A new document has no ink, even where an older file of that name had some.
      yield* fs.remove(markSidecarPathFor(filePath), { force: true });
    }).pipe(Effect.withSpan("SupernoteCore.createDocument"));
  }

  openFile(filePath: string, page = 0): void {
    this.currentFilePath = filePath;
    const resolvedPage = page < 0 ? (this.lastViewedPages.get(filePath) ?? 0) : page;
    this.currentPage = Math.max(0, resolvedPage);
    this.lastViewedPages.set(filePath, this.currentPage);
    this.activeLasso = Option.none();
  }

  goToPage(page: number): Effect.Effect<number, DocError, FileSystem.FileSystem> {
    const core = this;

    return Effect.gen(function* () {
      if (core.currentFilePath.length === 0) {
        return yield* MarkError.make({ message: "No file is open on the device" });
      }

      const total = yield* core.loadPageCount(core.currentFilePath);

      if (!Number.isInteger(page) || page < 0 || page >= total) {
        return yield* MarkError.make({
          message: `Page ${page} out of range (total pages: ${total})`,
        });
      }

      core.currentPage = page;
      core.lastViewedPages.set(core.currentFilePath, page);
      core.activeLasso = Option.none();
      core.notifyStateChange();

      return page;
    }).pipe(Effect.withSpan("SupernoteCore.goToPage"));
  }

  /** Writing on a notebook that does not exist yet starts it, and adds pages up to `pageIndex`. */
  private growNotebook(filePath: string, pageIndex: number) {
    const { deviceType, notebooks } = this;

    return Effect.map(this.loadNotePages(filePath), (pagesOpt) => {
      const pages = Option.getOrElse(pagesOpt, (): Array<StoredPage> => []);

      while (pages.length <= pageIndex) {
        pages.push(makeStoredPage(screenSizeForDevice(deviceType)));
      }

      notebooks.set(filePath, pages);
    });
  }

  /**
   * Applies a person's change to the elements of one page. On a DOC it goes straight to the
   * sidecar and never to the PDF; on a NOTE it stays on the canvas until `saveCurrentNote`.
   */
  private updatePage(
    filePath: string,
    pageIndex: number,
    change: (
      elements: ReadonlyArray<StoredElement>,
      pageSize: PageSize,
    ) => Effect.Effect<ReadonlyArray<StoredElement>, MarkError>,
  ): Effect.Effect<void, DocError, FileSystem.FileSystem | Path.Path> {
    const core = this;

    return Effect.gen(function* () {
      if (isNotePath(filePath)) {
        const pagesOpt = yield* core.loadNotePages(filePath);
        const pages = Option.getOrElse(pagesOpt, (): Array<StoredPage> => []);
        const page = pages[pageIndex];

        if (page === undefined) {
          return yield* MarkError.make({
            message: `Note page ${pageIndex} not found in "${filePath}"`,
          });
        }

        pages[pageIndex] = { ...page, canvasElements: yield* change(page.canvasElements, page) };

        return;
      }

      const { page } = yield* core.loadDocPage(filePath, pageIndex);
      const marks = yield* loadMarkSidecar(filePath);
      const before = marks.get(pageIndex);
      const elements = yield* change(before?.elements ?? [], page);

      // Erasing a page that never had a mark leaves it unmarked.
      if (before === undefined && elements.length === 0) return;

      marks.set(pageIndex, { elements, hadMarks: true });
      yield* saveMarkSidecar(filePath, marks);
    });
  }

  writeOn(
    filePath: string,
    pageIndex: number,
    input: WritableStrokes,
  ): Effect.Effect<void, DocError, FileSystem.FileSystem | Path.Path> {
    const grow = isNotePath(filePath) ? this.growNotebook(filePath, pageIndex) : Effect.void;

    return Effect.andThen(grow, () =>
      this.updatePage(filePath, pageIndex, (elements, pageSize) =>
        appendElements(elements, normalizeStrokes(input, pageSize, maxNumInPage(elements) + 1)),
      ),
    ).pipe(Effect.withSpan("SupernoteCore.writeOn"));
  }

  addNonStrokeElement(
    filePath: string,
    pageIndex: number,
    input: NonStrokeElementInput,
  ): Effect.Effect<void, DocError, FileSystem.FileSystem | Path.Path> {
    return this.updatePage(filePath, pageIndex, (elements) =>
      appendElements(elements, [buildNonStrokeElement(input, maxNumInPage(elements) + 1)]),
    ).pipe(Effect.withSpan("SupernoteCore.addNonStrokeElement"));
  }

  eraseStroke(
    filePath: string,
    pageIndex: number,
    strokeSelector: number | string,
    mode: EraseRepresentation,
  ): Effect.Effect<void, DocError, FileSystem.FileSystem | Path.Path> {
    return this.updatePage(filePath, pageIndex, (elements) =>
      applyEraseStroke(elements, strokeSelector, mode),
    ).pipe(Effect.withSpan("SupernoteCore.eraseStroke"));
  }

  eraseStrokePart(
    filePath: string,
    pageIndex: number,
    strokeSelector: number | string,
    range: StrokePartRange,
  ): Effect.Effect<void, DocError, FileSystem.FileSystem | Path.Path> {
    return this.updatePage(filePath, pageIndex, (elements) =>
      applyEraseStrokePart(elements, strokeSelector, range),
    ).pipe(Effect.withSpan("SupernoteCore.eraseStrokePart"));
  }

  erasePage(
    filePath: string,
    pageIndex: number,
    mode: EraseRepresentation,
  ): Effect.Effect<void, DocError, FileSystem.FileSystem | Path.Path> {
    return this.updatePage(filePath, pageIndex, (elements) =>
      Effect.succeed(applyErasePage(elements, mode)),
    ).pipe(Effect.withSpan("SupernoteCore.erasePage"));
  }

  setLasso(rect: Rect): void {
    this.activeLasso = Option.some(rect);
  }

  clearLasso(): void {
    this.activeLasso = Option.none();
  }

  emitButtonPress(buttonId: number) {
    const event = { id: buttonId };
    this.lastButtonEvent = Option.some(event);

    // `showType` 0 runs the button without the plugin's view; the default is 1.
    if (this.registeredButtons.get(buttonId)?.showType !== 0) this.pluginViewVisible = true;

    // Normal taps are fire-and-forget. A headless test can also await completion
    // when there is no UI commit or file switch to observe.
    const actions = Arr.map(Arr.fromIterable(this.buttonListeners.values()), (listener) =>
      listener.onButtonPress(event),
    );

    this.notifyStateChange();

    return actions;
  }

  emitConfigButtonPress(): void {
    this.lastConfigEvent = true;
    this.pluginViewVisible = true;

    for (const listener of this.configListeners.values()) {
      listener.onClick();
    }

    this.notifyStateChange();
  }

  emitLifeState(state: number): void {
    const msg = { state };
    this.lastLifeEvent = Option.some(msg);

    if (state === 3 || state === 4 || state === 5) {
      this.endForegroundSession();
    }

    for (const listener of this.lifeListeners.values()) {
      listener.onMsg(msg);
    }

    this.notifyStateChange();
  }

  renderPageRgba(
    filePath: string,
    pageIndex: number,
    includeUnsaved: boolean,
  ): Effect.Effect<RgbaImage, DocError, FileSystem.FileSystem> {
    return this.renderPageLayers(filePath, pageIndex, includeUnsaved).pipe(
      Effect.map(({ marked }) => marked),
    );
  }

  /** Draws a page without its ink and with it. Only strokes are drawn, no other elements. */
  renderPageLayers(
    filePath: string,
    pageIndex: number,
    includeUnsaved: boolean,
  ): Effect.Effect<PageLayers, DocError, FileSystem.FileSystem> {
    const core = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      if (isNotePath(filePath)) {
        const pagesOpt = yield* core.loadNotePages(filePath);
        const page = Option.isSome(pagesOpt) ? pagesOpt.value[pageIndex] : undefined;
        const fallback = screenSizeForDevice(core.deviceType);
        const width = page?.width ?? fallback.width;
        const height = page?.height ?? fallback.height;

        let base = createBlankRgba(width, height, 255);

        if (
          page?.templatePath !== undefined &&
          (yield* fs.exists(page.templatePath).pipe(Effect.orElseSucceed(() => false)))
        ) {
          const rawOpt = yield* fs.readFile(page.templatePath).pipe(Effect.option);

          if (Option.isSome(rawOpt)) {
            const decoded = decodePng(rawOpt.value);

            base =
              decoded.width === width && decoded.height === height
                ? decoded
                : scaleRgba(decoded, width, height);
          }
        }

        if (page === undefined) return { blank: base, marked: base };

        const drawn = includeUnsaved ? page.canvasElements : page.savedElements;

        return { blank: base, marked: renderElementsOnImage(base, drawn) };
      }

      const { page } = yield* core.loadDocPage(filePath, pageIndex);
      const base = yield* core.renderCleanDocRgba(filePath, pageIndex, page);
      const elements = yield* core.loadSavedElements(filePath, pageIndex);

      return { blank: base, marked: renderElementsOnImage(base, elements) };
    }).pipe(Effect.withSpan("SupernoteCore.renderPageLayers"));
  }

  /** Draws a DOC page without ink. A page image that cannot be read is an error, not a blank page. */
  private renderCleanDocRgba(
    filePath: string,
    pageIndex: number,
    targetSize: PageSize,
  ): Effect.Effect<RgbaImage, FileMissingError | PdfError, FileSystem.FileSystem> {
    const core = this;

    return Effect.gen(function* () {
      const { page, pdfBytes } = yield* core.loadDocPage(filePath, pageIndex);

      if (Option.isSome(pdfBytes)) {
        return yield* renderPdfPageBytes(pdfBytes.value, pageIndex, targetSize);
      }

      if (page.basePngPath === undefined) {
        return createBlankRgba(targetSize.width, targetSize.height, 255);
      }

      const png = yield* readBytesStream(page.basePngPath);

      const image = yield* Effect.try({
        try: () => decodePng(png),
        catch: (cause) =>
          PdfError.make({ message: `Cannot draw "${page.basePngPath}": ${String(cause)}` }),
      });

      return scaleRgba(image, targetSize.width, targetSize.height);
    }).pipe(Effect.withSpan("SupernoteCore.renderCleanDocRgba"));
  }

  /** Builds the `sn-plugin-lib` module object for one plugin process boot. */
  createSnPluginLibModule() {
    const core = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runPromise = yield* FiberSet.makeRuntimePromise<FileSystem.FileSystem | Path.Path>();

      const PluginManager = {
        init(): Promise<void> {
          core.callLog.push("PluginManager.init");

          return Promise.resolve();
        },

        registerButtonListener(listener: ButtonListener) {
          const id = core.listenerIdSeq;
          core.listenerIdSeq += 1;
          core.buttonListeners.set(id, listener);

          if (Option.isSome(core.lastButtonEvent)) {
            listener.onButtonPress(core.lastButtonEvent.value);
          }

          return { id, listener, remove: () => core.buttonListeners.delete(id) };
        },

        registerConfigButtonListener(listener: ConfigButtonListener) {
          const id = core.listenerIdSeq;
          core.listenerIdSeq += 1;
          core.configListeners.set(id, listener);

          if (core.lastConfigEvent) {
            listener.onClick();
          }

          return { id, listener, remove: () => core.configListeners.delete(id) };
        },

        registerPluginLifeListener(listener: PluginLifeListener) {
          const id = core.listenerIdSeq;
          core.listenerIdSeq += 1;
          core.lifeListeners.set(id, listener);

          if (Option.isSome(core.lastLifeEvent)) {
            listener.onMsg(core.lastLifeEvent.value);
          }

          return {
            id,
            event: "plugin_life",
            listener,
            remove: () => core.lifeListeners.delete(id),
          };
        },

        registerButton(
          type: number,
          appTypes: ReadonlyArray<string>,
          button: {
            readonly id: number;
            readonly name: string;
            readonly icon?: string;
            readonly editDataTypes?: ReadonlyArray<number>;
            readonly showType?: number;
          },
        ): Promise<boolean> {
          if (!Number.isInteger(type) || (type !== 1 && type !== 2 && type !== 3)) {
            return Promise.reject(
              new Error(
                "Button type must be an integer: 1 (sidebar), 2 (lasso toolbar), or 3 (document selection toolbar).",
              ),
            );
          }

          const uniqueTypes: Array<string> = [];

          for (const raw of appTypes) {
            const v = Str.toUpperCase(Str.trim(raw));

            if (!ALLOWED_APP_TYPES.has(v)) {
              return Promise.reject(
                new Error(`Unsupported app type: ${raw}. Supported values: NOTE, DOC`),
              );
            }

            if (!uniqueTypes.includes(v)) uniqueTypes.push(v);
          }

          const registered: RegisteredButton = {
            id: button.id,
            type,
            appTypes: uniqueTypes,
            name: button.name,
            enabled: true,
          };

          const withOptionals: RegisteredButton = Object.assign(
            {},
            registered,
            button.icon === undefined ? undefined : { icon: button.icon },
            button.editDataTypes === undefined
              ? undefined
              : { editDataTypes: button.editDataTypes },
            button.showType === undefined ? undefined : { showType: button.showType },
          );

          core.registeredButtons.set(button.id, withOptionals);

          return Promise.resolve(true);
        },

        unregisterButton(id: number): Promise<boolean> {
          return Promise.resolve(core.registeredButtons.delete(id));
        },

        registerConfigButton(): Promise<boolean> {
          core.configButtonRegistered = true;

          return Promise.resolve(true);
        },

        getPluginDirPath(): Promise<string> {
          return Promise.resolve(core.pluginDir);
        },

        getDeviceType(): Promise<number> {
          return Promise.resolve(core.deviceType);
        },

        hasPermission(permission: string): Promise<number> {
          if (permission.length === 0) {
            return Promise.reject(
              new Error("hasPermission: permission must be a non-empty string"),
            );
          }

          return Promise.resolve(core.hasPermissionSync(permission));
        },

        requestPermission(permission: string, desc?: string): Promise<number> {
          if (permission.length === 0) {
            return Promise.reject(
              new Error("requestPermission: permission must be a non-empty string"),
            );
          }

          return Promise.resolve(core.requestPermissionSync(permission, desc));
        },

        showPluginView(): Promise<boolean> {
          core.callLog.push("showPluginView");
          core.pluginViewVisible = true;
          core.notifyStateChange();

          return Promise.resolve(true);
        },

        closePluginView(): Promise<boolean> {
          core.callLog.push("closePluginView");
          core.pluginViewVisible = false;
          core.notifyStateChange();

          return Promise.resolve(true);
        },
      };

      const PluginCommAPI = {
        getCurrentFilePath(): Promise<ApiResponse<string>> {
          if (core.currentFilePath.length === 0) {
            return Promise.resolve(fail(404, "No open file"));
          }

          return Promise.resolve(ok(core.currentFilePath));
        },

        getCurrentPageNum(): Promise<ApiResponse<number>> {
          if (core.currentFilePath.length === 0) {
            return Promise.resolve(fail(404, "No open file"));
          }

          return Promise.resolve(ok(core.currentPage));
        },

        recycleElement(uuid: string): void {
          core.recycledUuids.push(uuid);
          core.elementCache.recycle(uuid);
        },

        getLassoRect(): Promise<ApiResponse<Rect>> {
          core.callLog.push("getLassoRect");

          if (Option.isNone(core.activeLasso)) {
            return Promise.resolve(fail(404, "No active lasso selection"));
          }

          return Promise.resolve(ok(core.activeLasso.value));
        },

        generateLassoPreview(imagePath: string): Promise<
          ApiResponse<{
            readonly imagePath: string;
            readonly rect: Rect;
            readonly rotateDegree: number;
          }>
        > {
          return runPromise(
            Effect.gen(function* () {
              core.callLog.push("generateLassoPreview");

              if (Option.isNone(core.activeLasso)) {
                return fail(404, "Select strokes with Lasso first.");
              }

              if (core.currentFilePath.length === 0) {
                return fail(404, "No open file");
              }

              const rect = core.activeLasso.value;

              const pageImgResult = yield* Effect.result(
                core.renderPageRgba(core.currentFilePath, core.currentPage, true),
              );

              if (Result.isFailure(pageImgResult)) {
                return fail(500, pageImgResult.failure.message);
              }

              const cropped = cropRgba(pageImgResult.success, rect);
              yield* fs.makeDirectory(path.dirname(imagePath), { recursive: true });
              yield* fs.writeFile(imagePath, encodePng(cropped));

              return ok({ imagePath, rect, rotateDegree: 0 });
            }),
          );
        },
      };

      const PluginNoteAPI = {
        saveCurrentNote(): Promise<ApiResponse<boolean>> {
          return runPromise(
            Effect.gen(function* () {
              core.callLog.push("saveCurrentNote");

              if (core.hasPermissionSync("plugin.permission.FILE:WRITE") <= 0) {
                return fail(403, "FILE:WRITE permission required for saveCurrentNote");
              }

              if (core.currentFilePath.length === 0 || !isNotePath(core.currentFilePath)) {
                return ok(true);
              }

              const pagesOpt = yield* core.loadNotePages(core.currentFilePath);

              if (Option.isSome(pagesOpt)) {
                const flushed = Arr.map(pagesOpt.value, (p): StoredPage => ({
                  ...p,
                  savedElements: p.canvasElements,
                }));

                core.notebooks.set(core.currentFilePath, flushed);
                yield* core.persistNoteToDisk(core.currentFilePath, flushed);
              }

              return ok(true);
            }),
          );
        },
      };

      const PluginDocAPI = {
        getCurrentTotalPages(): Promise<ApiResponse<number>> {
          return runPromise(
            Effect.gen(function* () {
              core.callLog.push("getCurrentTotalPages");

              if (core.currentFilePath.length === 0) {
                return fail(404, "No open document");
              }

              if (isNotePath(core.currentFilePath)) {
                return fail(400, "Current file is not a document");
              }

              return yield* respond([], core.loadPageCount(core.currentFilePath));
            }),
          );
        },

        generateCurrentDocImage(
          page: number,
          pngPath: string,
          size: PageSize,
          type: number,
        ): Promise<ApiResponse<boolean>> {
          return runPromise(
            Effect.gen(function* () {
              core.callLog.push(`generateCurrentDocImage:${page}`);

              if (core.currentFilePath.length === 0) {
                return fail(404, "No open document");
              }

              if (isNotePath(core.currentFilePath)) {
                return fail(400, "Current file is not a document");
              }

              const draw = Effect.gen(function* () {
                const image = yield* core.renderCleanDocRgba(core.currentFilePath, page, size);

                yield* fs.makeDirectory(path.dirname(pngPath), { recursive: true });
                yield* fs.writeFile(pngPath, encodePng(image));

                return true;
              }).pipe(
                Effect.catchTag("PlatformError", (cause) =>
                  Effect.fail(PdfError.make({ message: `Cannot write image: ${String(cause)}` })),
                ),
              );

              return yield* respond(
                [
                  integerProblem("generateCurrentDocImage.page", page, 0),
                  integerProblem("generateCurrentDocImage.size.width", size.width, 1, 5120),
                  integerProblem("generateCurrentDocImage.size.height", size.height, 1, 5120),
                  integerProblem("generateCurrentDocImage.type", type, 0, 1),
                ],
                draw,
              );
            }),
          );
        },
      };

      const PluginFileAPI = {
        getNoteTotalPageNum(notePath: string): Promise<ApiResponse<number>> {
          return runPromise(
            Effect.gen(function* () {
              const pagesOpt = yield* core.loadNotePages(notePath);

              if (Option.isSome(pagesOpt)) return ok(pagesOpt.value.length);

              const exists = yield* fs.exists(notePath).pipe(Effect.orElseSucceed(() => false));

              if (exists) return ok(1);

              return fail(404, "Note not found");
            }),
          );
        },

        getPageSize(notePath: string, page: number): Promise<ApiResponse<PageSize>> {
          const readSize = Effect.gen(function* () {
            if (isNotePath(notePath)) {
              const pagesOpt = yield* core.loadNotePages(notePath);
              const target = Option.isSome(pagesOpt) ? pagesOpt.value[page] : undefined;
              const { width, height } = target ?? screenSizeForDevice(core.deviceType);

              return { width, height };
            }

            const { width, height } = (yield* core.loadDocPage(notePath, page)).page;

            return { width, height };
          });

          return runPromise(
            respond(
              [
                pathProblem("getPageSize.notePath", notePath),
                integerProblem("getPageSize.page", page, 0),
              ],
              readSize,
            ),
          );
        },

        generateNotePng(params: {
          readonly notePath: string;
          readonly page: number;
          readonly times: number;
          readonly pngPath: string;
          readonly type: number;
        }): Promise<ApiResponse<boolean>> {
          return runPromise(
            Effect.gen(function* () {
              core.callLog.push(`generateNotePng:${params.page}`);

              if (!Str.endsWith(".png")(Str.toLowerCase(params.pngPath))) {
                return fail(107, "pngPath must end with .png");
              }

              const baseRes = yield* Effect.result(
                core.renderPageRgba(params.notePath, params.page, false),
              );

              if (Result.isFailure(baseRes)) {
                return fail(500, baseRes.failure.message);
              }

              const base = baseRes.success;

              const scaled =
                params.times === 2 ? scaleRgba(base, base.width * 2, base.height * 2) : base;

              yield* fs.makeDirectory(path.dirname(params.pngPath), { recursive: true });
              yield* fs.writeFile(params.pngPath, encodePng(scaled));

              return ok(true);
            }),
          );
        },

        getElementCounts(notePath: string, page: number): Promise<ApiResponse<number>> {
          core.callLog.push(`getElementCounts:${page}:${notePath}`);

          return runPromise(
            respond(
              [
                pathProblem("getElementCounts.notePath", notePath),
                integerProblem("getElementCounts.page", page, 0),
              ],
              Effect.map(core.loadSavedElements(notePath, page), (elements) => elements.length),
            ),
          );
        },

        getElements(
          page: number,
          notePath: string,
        ): Promise<ApiResponse<ReadonlyArray<SdkElement>>> {
          core.callLog.push(`getElements:${page}:${notePath}`);

          return runPromise(
            respond(
              [
                integerProblem("getElements.page", page, 0),
                pathProblem("getElements.notePath", notePath),
              ],
              Effect.map(core.loadSavedElements(notePath, page), (elements) =>
                core.elementCache.readPage(elements, page),
              ),
            ),
          );
        },

        getMarkPages(filePath: string): Promise<ApiResponse<ReadonlyArray<number>>> {
          const readMarkedPages = Effect.gen(function* () {
            yield* core.loadDoc(filePath);
            const marks = yield* loadMarkSidecar(filePath);
            const listsErased = core.getMarkPagesListsErasedPages();

            const marked = Arr.filter(
              [...marks],
              ([, { elements, hadMarks }]) =>
                pageHasVisibleElements(elements) || (listsErased && hadMarks),
            );

            return Arr.sort(
              Arr.map(marked, ([page]) => page),
              Order.Number,
            );
          });

          return runPromise(
            respond([pathProblem("getMarkPages.filePath", filePath)], readMarkedPages),
          );
        },

        createNote(params: {
          readonly notePath: string;
          readonly template: string;
          readonly mode: number;
          readonly isPortrait: boolean;
        }): Promise<ApiResponse<boolean>> {
          return runPromise(
            Effect.gen(function* () {
              core.callLog.push(`createNote:${params.notePath}`);

              const exists = yield* fs
                .exists(params.template)
                .pipe(Effect.orElseSucceed(() => false));

              if (!exists) {
                return fail(802, "Background template file does not exist!");
              }

              const size = screenSizeForDevice(core.deviceType);

              const pageSize = params.isPortrait
                ? size
                : { width: size.height, height: size.width };

              yield* core.createNotebook(params.notePath, [
                { templatePath: params.template, size: pageSize },
              ]);

              return ok(true);
            }),
          );
        },

        insertNotePage(params: {
          readonly notePath: string;
          readonly page: number;
          readonly template: string;
        }): Promise<ApiResponse<boolean>> {
          return runPromise(
            Effect.gen(function* () {
              core.callLog.push(`insertNotePage:${params.page}`);

              const exists = yield* fs
                .exists(params.template)
                .pipe(Effect.orElseSucceed(() => false));

              if (!exists) {
                return fail(802, "Background template file does not exist!");
              }

              const pagesOpt = yield* core.loadNotePages(params.notePath);

              if (Option.isNone(pagesOpt)) {
                return fail(404, "Note not found");
              }

              const size = screenSizeForDevice(core.deviceType);

              const nextPage = makeStoredPage({
                width: size.width,
                height: size.height,
                templatePath: params.template,
              });

              const updated = [...pagesOpt.value];
              updated.splice(Math.min(params.page, updated.length), 0, nextPage);
              core.notebooks.set(params.notePath, updated);
              yield* core.persistNoteToDisk(params.notePath, updated);

              return ok(true);
            }),
          );
        },

        openFile(filePath: string, page: number): Promise<ApiResponse<boolean>> {
          core.callLog.push(`openFile:${filePath}:${page}`);

          const open = Effect.gen(function* () {
            const total = yield* core.loadPageCount(filePath);

            if (page >= total) {
              return yield* PdfError.make({
                message: `Page ${page} out of range ("${filePath}" has ${total} pages)`,
              });
            }

            const lastViewed = core.lastViewedPages.get(filePath) ?? 0;
            core.openFile(filePath, page < 0 ? Math.min(lastViewed, total - 1) : page);
            core.notifyStateChange();

            return true;
          });

          return runPromise(
            respond(
              [
                pathProblem("openFile.filePath", filePath),
                integerProblem("openFile.page", page, -1),
              ],
              open,
            ),
          );
        },
      };

      const FileUtils = {
        exists(filePath: string): Promise<boolean> {
          return runPromise(fs.exists(filePath).pipe(Effect.orElseSucceed(() => false)));
        },
        makeDir(dirPath: string): Promise<boolean> {
          return runPromise(
            fs.makeDirectory(dirPath, { recursive: true }).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
          );
        },
      };

      return {
        PluginManager,
        PluginCommAPI,
        PluginFileAPI,
        PluginNoteAPI,
        PluginDocAPI,
        FileUtils,
      };
    }).pipe(Effect.withSpan("SupernoteCore.createSnPluginLibModule"));
  }
}
