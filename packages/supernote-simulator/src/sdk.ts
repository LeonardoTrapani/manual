/**
 * In-memory Supernote device core + sn-plugin-lib module implementation.
 * Matches sn-plugin-lib@0.2.5 API signatures, parameter validation, ElementDataAccessor
 * (including its real `size() === -1` quirk when empty), permissions, notebooks/docs,
 * real PDF inspection/rendering, `.mark` sidecars, erasing, non-stroke elements, lasso
 * selection, file-type-scoped registered buttons, and lifecycle events.
 */

import { Effect, FiberSet, FileSystem, Option, Order, Path, Result, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import {
  applyErasePage,
  applyEraseStroke,
  applyEraseStrokePart,
  buildNonStrokeElement,
  collectErasedState,
  loadMarkSidecar,
  MarkError,
  maxNumInPage,
  normalizeStrokes,
  pageHasVisibleElements,
  saveMarkSidecar,
  StoredElementSchema,
  type MarkPageRecord,
} from "./marks.ts";
import {
  fitPdfPageToScreen,
  inspectPdfBytes,
  isPdfBytes,
  PdfError,
  renderPdfPageBytes,
  sha256Hex,
  type PdfDocumentInfo,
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

export { MarkError };

interface ApiResponse<T> {
  readonly success: boolean;
  readonly result?: T;
  readonly error?: { readonly code: number; readonly message: string };
}

interface SdkDataAccessor<T> {
  size(): Promise<number>;
  getRange(startIndex: number, count: number): Promise<ReadonlyArray<T>>;
}

interface SdkStroke {
  readonly penColor: number;
  readonly penType: number;
  readonly points: SdkDataAccessor<{ readonly x: number; readonly y: number }>;
  readonly flagDraw: SdkDataAccessor<boolean>;
  readonly eraseLineTrailNums: SdkDataAccessor<number>;
}

interface SdkElement {
  readonly uuid: string;
  readonly type: number;
  readonly pageNum: number;
  readonly layerNum: number;
  readonly numInPage: number;
  readonly thickness: number;
  readonly stroke?: SdkStroke;
  readonly geometry?: { readonly type: number; readonly rect?: Rect };
  readonly title?: {
    readonly X: number;
    readonly Y: number;
    readonly width: number;
    readonly height: number;
    readonly page: number;
    readonly style: number;
    readonly controlTrailNums: ReadonlyArray<number>;
  };
  readonly textBox?: {
    readonly textContentFull: string;
    readonly textRect: Rect;
    readonly fontSize: number;
  };
  readonly link?: {
    readonly category: number;
    readonly X: number;
    readonly Y: number;
    readonly width: number;
    readonly height: number;
    readonly page: number;
    readonly style: number;
    readonly linkType: number;
    readonly destPath: string;
    readonly destPage: number;
    readonly controlTrailNums: ReadonlyArray<number>;
  };
  readonly fiveStar?: { readonly page: number };
  readonly picture?: { readonly page: number };
  recycle(): void;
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

const PersistedDocJson = Schema.fromJsonString(
  Schema.Struct({ kind: Schema.Literal("DOC"), pageCount: Schema.Finite }),
);

interface ButtonListener {
  onButtonPress(event: { readonly id: number }): void;
}

interface ConfigButtonListener {
  onClick(): void;
}

interface PluginLifeListener {
  onMsg(msg: { readonly state: number }): void;
}

type LoadedDocMeta =
  | {
      readonly kind: "pdf";
      readonly bytes: Uint8Array;
      readonly sha256: string;
      readonly info: PdfDocumentInfo;
      readonly pageSizes: ReadonlyArray<PageSize>;
      readonly pageCount: number;
    }
  | {
      readonly kind: "legacy";
      readonly pages: Array<StoredPage>;
      readonly pageCount: number;
    };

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

function makeAccessor<T>(items: ReadonlyArray<T>): SdkDataAccessor<T> {
  return {
    size() {
      // Matches sn-plugin-lib@0.2.5 ElementDataAccessor.size(): returns -1 when empty.
      return Promise.resolve(items.length === 0 ? -1 : items.length);
    },
    getRange(startIndex, count) {
      return Promise.resolve(items.slice(startIndex, startIndex + count));
    },
  };
}

function ok<T>(result: T): ApiResponse<T> {
  return { success: true, result };
}

function fail<T>(code: number, message: string): ApiResponse<T> {
  return { success: false, error: { code, message } };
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
  readonly basePngPath?: string;
  readonly savedElements?: ReadonlyArray<StoredElement>;
  readonly hadMarks?: boolean;
}): StoredPage {
  const base: StoredPage = {
    width: params.width,
    height: params.height,
    savedElements: params.savedElements ?? [],
    unsavedElements: [],
  };

  return Object.assign(
    {},
    base,
    params.templatePath === undefined ? undefined : { templatePath: params.templatePath },
    params.basePngPath === undefined ? undefined : { basePngPath: params.basePngPath },
    params.hadMarks === undefined ? undefined : { hadMarks: params.hadMarks },
  );
}

interface RectBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly rect: Rect;
}

function rectBox(rect?: Rect): RectBox {
  const resolved: Rect = rect ?? { left: 0, top: 0, right: 100, bottom: 100 };

  return {
    left: resolved.left,
    top: resolved.top,
    width: Math.max(0, resolved.right - resolved.left),
    height: Math.max(0, resolved.bottom - resolved.top),
    rect: resolved,
  };
}

function buildSdkElement(
  el: StoredElement,
  page: number,
  onRecycle: (uuid: string) => void,
): SdkElement {
  const box = rectBox(el.rect);
  const isText = el.type === 500 || el.type === 501 || el.type === 502;

  const base: SdkElement = {
    uuid: el.uuid,
    type: el.type,
    pageNum: page,
    layerNum: 0,
    numInPage: el.numInPage,
    thickness: el.thickness,
    recycle() {
      onRecycle(el.uuid);
    },
  };

  if (el.type === 0) {
    return Object.assign({}, base, {
      stroke: {
        penColor: el.penColor,
        penType: el.penType,
        points: makeAccessor(Arr.map(el.points, (pt) => ({ x: pt.x, y: pt.y }))),
        flagDraw: makeAccessor(el.flagDraw),
        eraseLineTrailNums: makeAccessor(el.eraseLineTrailNums),
      } satisfies SdkStroke,
    });
  }

  if (el.type === 700) {
    return Object.assign({}, base, {
      geometry: Object.assign({ type: 0 }, el.rect === undefined ? undefined : { rect: el.rect }),
    });
  }

  if (el.type === 100) {
    return Object.assign({}, base, {
      title: {
        X: box.left,
        Y: box.top,
        width: box.width,
        height: box.height,
        page,
        style: 1,
        controlTrailNums: [],
      },
    });
  }

  if (isText) {
    return Object.assign({}, base, {
      textBox: {
        textContentFull: el.text ?? "",
        textRect: box.rect,
        fontSize: 24,
      },
    });
  }

  if (el.type === 600) {
    return Object.assign({}, base, {
      link: {
        category: 0,
        X: box.left,
        Y: box.top,
        width: box.width,
        height: box.height,
        page,
        style: 0,
        linkType: 0,
        destPath: el.text ?? "",
        destPage: 0,
        controlTrailNums: [],
      },
    });
  }

  if (el.type === 800) {
    return Object.assign({}, base, { fiveStar: { page } });
  }

  if (el.type === 200) {
    return Object.assign({}, base, { picture: { page } });
  }

  return base;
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
  private readonly docs = new Map<string, Array<StoredPage>>();
  private readonly pdfInfoCache = new Map<
    string,
    { readonly sha256: string; readonly info: PdfDocumentInfo }
  >();
  private readonly docMarksCache = new Map<string, Map<number, MarkPageRecord>>();
  private readonly lastViewedPages = new Map<string, number>();

  private readonly permissionPolicies = new Map<string, PermissionPolicy>(DEFAULT_PERMISSIONS);
  private readonly sessionGrantedOnce = new Set<string>();
  private readonly customPermissionHandlers = new Map<string, (desc?: string) => number>();

  private markPagesListsErasedPages: boolean;
  private currentFilePath = "";
  private currentPage = 0;
  private activeLasso: Option.Option<Rect> = Option.none();
  private pluginViewVisible = false;
  private strokeSeq = 0;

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
    this.pdfInfoCache.clear();
    this.docMarksCache.clear();
  }

  invalidateDocCache(filePath: string): void {
    this.pdfInfoCache.delete(filePath);
    this.docMarksCache.delete(filePath);
    this.docs.delete(filePath);
  }

  onFileMoved(fromPath: string, toPath: string): void {
    const note = this.notebooks.get(fromPath);

    if (note !== undefined) {
      this.notebooks.delete(fromPath);
      this.notebooks.set(toPath, note);
    }

    const doc = this.docs.get(fromPath);

    if (doc !== undefined) {
      this.docs.delete(fromPath);
      this.docs.set(toPath, doc);
    }

    const lastPage = this.lastViewedPages.get(fromPath);

    if (lastPage !== undefined) {
      this.lastViewedPages.delete(fromPath);
      this.lastViewedPages.set(toPath, lastPage);
    }

    this.pdfInfoCache.delete(fromPath);
    this.pdfInfoCache.delete(toPath);
    this.docMarksCache.delete(fromPath);
    this.docMarksCache.delete(toPath);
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

  loadDocMeta(
    filePath: string,
  ): Effect.Effect<Option.Option<LoadedDocMeta>, PdfError, FileSystem.FileSystem> {
    const { deviceType, docs, pdfInfoCache } = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));

      if (!exists) {
        docs.delete(filePath);
        pdfInfoCache.delete(filePath);

        return Option.none();
      }

      const bytes = yield* readBytesStream(filePath);

      if (isPdfBytes(bytes)) {
        const sha256 = yield* sha256Hex(bytes);
        const cached = pdfInfoCache.get(filePath);

        const info =
          cached !== undefined && cached.sha256 === sha256
            ? cached.info
            : yield* inspectPdfBytes(bytes);

        pdfInfoCache.set(filePath, { sha256, info });
        docs.delete(filePath);

        const screen = screenSizeForDevice(deviceType);

        const pageSizes = Arr.map(info.pages, (p) =>
          fitPdfPageToScreen(p.widthPt, p.heightPt, screen),
        );

        return Option.some({
          kind: "pdf",
          bytes,
          sha256,
          info,
          pageSizes,
          pageCount: info.pageCount,
        } satisfies LoadedDocMeta);
      }

      const cachedDoc = docs.get(filePath);

      if (cachedDoc !== undefined) {
        return Option.some({
          kind: "legacy",
          pages: cachedDoc,
          pageCount: cachedDoc.length,
        } satisfies LoadedDocMeta);
      }

      const text = new TextDecoder().decode(bytes);
      const parsedDocOpt = yield* Schema.decodeEffect(PersistedDocJson)(text).pipe(Effect.option);

      if (Option.isSome(parsedDocOpt)) {
        const fallback = screenSizeForDevice(deviceType);

        const pages = Arr.makeBy(parsedDocOpt.value.pageCount, () =>
          makeStoredPage({ width: fallback.width, height: fallback.height }),
        );

        docs.set(filePath, pages);

        return Option.some({
          kind: "legacy",
          pages,
          pageCount: pages.length,
        } satisfies LoadedDocMeta);
      }

      if (Str.endsWith(".pdf")(Str.toLowerCase(filePath))) {
        return yield* PdfError.make({
          message: `File "${filePath}" is not a valid PDF (missing %PDF- header)`,
        });
      }

      return Option.none();
    }).pipe(Effect.withSpan("SupernoteCore.loadDocMeta"));
  }

  loadDocMarks(
    filePath: string,
  ): Effect.Effect<Map<number, MarkPageRecord>, MarkError, FileSystem.FileSystem> {
    const { docMarksCache, docs } = this;

    return Effect.gen(function* () {
      const cached = docMarksCache.get(filePath);

      if (cached !== undefined) return cached;

      const loaded = yield* loadMarkSidecar(filePath);

      if (loaded.size === 0) {
        const legacyPages = docs.get(filePath);

        if (legacyPages !== undefined) {
          for (let i = 0; i < legacyPages.length; i += 1) {
            const p = legacyPages[i];

            if (p !== undefined && (p.savedElements.length > 0 || p.hadMarks === true)) {
              loaded.set(i, {
                elements: p.savedElements,
                hadMarks: p.hadMarks ?? p.savedElements.length > 0,
              });
            }
          }
        }
      }

      docMarksCache.set(filePath, loaded);

      return loaded;
    }).pipe(Effect.withSpan("SupernoteCore.loadDocMarks"));
  }

  getTotalPages(
    filePath: string,
  ): Effect.Effect<Option.Option<number>, PdfError, FileSystem.FileSystem> {
    const loadNote = (fp: string) => this.loadNotePages(fp);
    const loadDoc = (fp: string) => this.loadDocMeta(fp);

    return Effect.gen(function* () {
      if (isNotePath(filePath)) {
        const pagesOpt = yield* loadNote(filePath);

        return Option.map(pagesOpt, (pages) => pages.length);
      }

      const metaOpt = yield* loadDoc(filePath);

      return Option.map(metaOpt, (meta) => meta.pageCount);
    }).pipe(Effect.withSpan("SupernoteCore.getTotalPages"));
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
    const { deviceType, docs, pdfInfoCache, docMarksCache } = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fallback = screenSizeForDevice(deviceType);

      const list: Array<StoredPage> = Arr.map(pages, (p) =>
        makeStoredPage(
          p.basePngPath === undefined
            ? { width: p.size?.width ?? fallback.width, height: p.size?.height ?? fallback.height }
            : {
                width: p.size?.width ?? fallback.width,
                height: p.size?.height ?? fallback.height,
                basePngPath: p.basePngPath,
              },
        ),
      );

      pdfInfoCache.delete(filePath);
      docMarksCache.delete(filePath);
      docs.set(filePath, list);
      yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });

      const text = yield* Schema.encodeEffect(PersistedDocJson)({
        kind: "DOC",
        pageCount: list.length,
      });

      yield* fs.writeFileString(filePath, text);
    }).pipe(Effect.withSpan("SupernoteCore.createDocument"));
  }

  openFile(filePath: string, page = 0): void {
    this.currentFilePath = filePath;
    const resolvedPage = page < 0 ? (this.lastViewedPages.get(filePath) ?? 0) : page;
    this.currentPage = Math.max(0, resolvedPage);
    this.lastViewedPages.set(filePath, this.currentPage);
    this.activeLasso = Option.none();
  }

  goToPage(page: number): Effect.Effect<number, PdfError | MarkError, FileSystem.FileSystem> {
    const core = this;

    return Effect.gen(function* () {
      if (core.currentFilePath.length === 0) {
        return yield* MarkError.make({ message: "No file is open on the device" });
      }

      if (!Number.isInteger(page) || page < 0) {
        return yield* MarkError.make({ message: `Invalid page index: ${page}` });
      }

      const totalOpt = yield* core.getTotalPages(core.currentFilePath);

      if (Option.isNone(totalOpt)) {
        return yield* MarkError.make({
          message: `Open file "${core.currentFilePath}" was not found`,
        });
      }

      if (page >= totalOpt.value) {
        return yield* MarkError.make({
          message: `Page ${page} out of range (total pages: ${totalOpt.value})`,
        });
      }

      core.currentPage = page;
      core.lastViewedPages.set(core.currentFilePath, page);
      core.activeLasso = Option.none();
      core.notifyStateChange();

      return page;
    }).pipe(Effect.withSpan("SupernoteCore.goToPage"));
  }

  private nextSeq(): number {
    this.strokeSeq += 1;

    return this.strokeSeq;
  }

  private updateDocMarks(
    filePath: string,
    pageIndex: number,
    updater: (
      existing: ReadonlyArray<StoredElement>,
      pageSize: PageSize,
    ) => Effect.Effect<ReadonlyArray<StoredElement>, MarkError>,
  ): Effect.Effect<void, PdfError | MarkError, FileSystem.FileSystem | Path.Path> {
    const core = this;

    return Effect.gen(function* () {
      if (!Number.isInteger(pageIndex) || pageIndex < 0) {
        return yield* MarkError.make({ message: `Invalid page index: ${pageIndex}` });
      }

      const metaOpt = yield* core.loadDocMeta(filePath);
      const fallback = screenSizeForDevice(core.deviceType);
      let pageSize = fallback;

      if (Option.isSome(metaOpt)) {
        const meta = metaOpt.value;

        if (meta.kind === "pdf") {
          const pdfSize = meta.pageSizes[pageIndex];

          if (pdfSize === undefined) {
            return yield* PdfError.make({
              message: `PDF page ${pageIndex} out of range (document has ${meta.pageCount} pages)`,
            });
          }

          pageSize = pdfSize;
        } else {
          while (meta.pages.length <= pageIndex) {
            meta.pages.push(makeStoredPage({ width: fallback.width, height: fallback.height }));
          }

          const targetPage = meta.pages[pageIndex];

          if (targetPage !== undefined) {
            pageSize = { width: targetPage.width, height: targetPage.height };
          }
        }
      }

      const marks = yield* core.loadDocMarks(filePath);
      const existing = marks.get(pageIndex)?.elements ?? [];
      const updated = yield* updater(existing, pageSize);

      marks.set(pageIndex, {
        elements: updated,
        hadMarks: true,
      });

      const legacyPages = core.docs.get(filePath);

      if (legacyPages !== undefined) {
        const target = legacyPages[pageIndex];

        if (target !== undefined) {
          legacyPages[pageIndex] = { ...target, savedElements: updated, hadMarks: true };
        }
      }

      yield* saveMarkSidecar(filePath, marks);
    });
  }

  writeOn(
    filePath: string,
    pageIndex: number,
    input: WritableStrokes,
  ): Effect.Effect<void, PdfError | MarkError, FileSystem.FileSystem | Path.Path> {
    const core = this;

    return Effect.gen(function* () {
      if (!Number.isInteger(pageIndex) || pageIndex < 0) {
        return yield* MarkError.make({ message: `Invalid page index: ${pageIndex}` });
      }

      if (!isNotePath(filePath)) {
        yield* core.updateDocMarks(filePath, pageIndex, (existing, pageSize) => {
          const seq = core.nextSeq();

          const added = normalizeStrokes(input, pageSize, maxNumInPage(existing) + 1, `st_${seq}`);

          return Effect.succeed([...existing, ...added]);
        });

        return;
      }

      const existingOpt = yield* core.loadNotePages(filePath);
      const fallback = screenSizeForDevice(core.deviceType);

      const targetPages: Array<StoredPage> = Option.isSome(existingOpt)
        ? existingOpt.value
        : [makeStoredPage({ width: fallback.width, height: fallback.height })];

      if (Option.isNone(existingOpt)) {
        core.notebooks.set(filePath, targetPages);
      }

      while (targetPages.length <= pageIndex) {
        targetPages.push(makeStoredPage({ width: fallback.width, height: fallback.height }));
      }

      const page = targetPages[pageIndex];

      if (page === undefined) return;

      const seq = core.nextSeq();
      const allExisting = [...page.savedElements, ...page.unsavedElements];

      const added = normalizeStrokes(
        input,
        { width: page.width, height: page.height },
        maxNumInPage(allExisting) + 1,
        `st_${seq}`,
      );

      targetPages[pageIndex] = { ...page, unsavedElements: [...page.unsavedElements, ...added] };
    }).pipe(Effect.withSpan("SupernoteCore.writeOn"));
  }

  addNonStrokeElement(
    filePath: string,
    pageIndex: number,
    input: NonStrokeElementInput,
  ): Effect.Effect<void, PdfError | MarkError, FileSystem.FileSystem | Path.Path> {
    const core = this;

    return Effect.gen(function* () {
      if (!isNotePath(filePath)) {
        yield* core.updateDocMarks(filePath, pageIndex, (existing) => {
          const seq = core.nextSeq();
          const el = buildNonStrokeElement(input, maxNumInPage(existing) + 1, `ns_${seq}`);

          return Effect.succeed([...existing, el]);
        });

        return;
      }

      const pagesOpt = yield* core.loadNotePages(filePath);

      if (Option.isNone(pagesOpt) || pagesOpt.value[pageIndex] === undefined) {
        return yield* MarkError.make({
          message: `Note page ${pageIndex} not found in "${filePath}"`,
        });
      }

      const page = pagesOpt.value[pageIndex];
      const seq = core.nextSeq();
      const allExisting = [...page.savedElements, ...page.unsavedElements];
      const el = buildNonStrokeElement(input, maxNumInPage(allExisting) + 1, `ns_${seq}`);
      pagesOpt.value[pageIndex] = { ...page, unsavedElements: [...page.unsavedElements, el] };
    }).pipe(Effect.withSpan("SupernoteCore.addNonStrokeElement"));
  }

  eraseStroke(
    filePath: string,
    pageIndex: number,
    strokeSelector: number | string,
    mode: EraseRepresentation = "eraser_trail",
  ): Effect.Effect<void, PdfError | MarkError, FileSystem.FileSystem | Path.Path> {
    const core = this;

    return Effect.gen(function* () {
      if (!isNotePath(filePath)) {
        yield* core.updateDocMarks(filePath, pageIndex, (existing) =>
          applyEraseStroke(existing, strokeSelector, mode, `er_${core.nextSeq()}`),
        );

        return;
      }

      const pagesOpt = yield* core.loadNotePages(filePath);

      if (Option.isNone(pagesOpt) || pagesOpt.value[pageIndex] === undefined) {
        return yield* MarkError.make({
          message: `Note page ${pageIndex} not found in "${filePath}"`,
        });
      }

      const page = pagesOpt.value[pageIndex];
      const combined = [...page.savedElements, ...page.unsavedElements];

      const updated = yield* applyEraseStroke(
        combined,
        strokeSelector,
        mode,
        `er_${core.nextSeq()}`,
      );

      pagesOpt.value[pageIndex] = { ...page, savedElements: updated, unsavedElements: [] };
    }).pipe(Effect.withSpan("SupernoteCore.eraseStroke"));
  }

  eraseStrokePart(
    filePath: string,
    pageIndex: number,
    strokeSelector: number | string,
    range: StrokePartRange,
  ): Effect.Effect<void, PdfError | MarkError, FileSystem.FileSystem | Path.Path> {
    const core = this;

    return Effect.gen(function* () {
      if (!isNotePath(filePath)) {
        yield* core.updateDocMarks(filePath, pageIndex, (existing) =>
          applyEraseStrokePart(existing, strokeSelector, range),
        );

        return;
      }

      const pagesOpt = yield* core.loadNotePages(filePath);

      if (Option.isNone(pagesOpt) || pagesOpt.value[pageIndex] === undefined) {
        return yield* MarkError.make({
          message: `Note page ${pageIndex} not found in "${filePath}"`,
        });
      }

      const page = pagesOpt.value[pageIndex];
      const combined = [...page.savedElements, ...page.unsavedElements];
      const updated = yield* applyEraseStrokePart(combined, strokeSelector, range);
      pagesOpt.value[pageIndex] = { ...page, savedElements: updated, unsavedElements: [] };
    }).pipe(Effect.withSpan("SupernoteCore.eraseStrokePart"));
  }

  erasePage(
    filePath: string,
    pageIndex: number,
    mode: EraseRepresentation = "eraser_trail",
  ): Effect.Effect<void, PdfError | MarkError, FileSystem.FileSystem | Path.Path> {
    const core = this;

    return Effect.gen(function* () {
      if (!isNotePath(filePath)) {
        yield* core.updateDocMarks(filePath, pageIndex, (existing) =>
          Effect.succeed(applyErasePage(existing, mode, `er_${core.nextSeq()}`)),
        );

        return;
      }

      const pagesOpt = yield* core.loadNotePages(filePath);

      if (Option.isNone(pagesOpt) || pagesOpt.value[pageIndex] === undefined) {
        return yield* MarkError.make({
          message: `Note page ${pageIndex} not found in "${filePath}"`,
        });
      }

      const page = pagesOpt.value[pageIndex];
      const combined = [...page.savedElements, ...page.unsavedElements];
      const updated = applyErasePage(combined, mode, `er_${core.nextSeq()}`);
      pagesOpt.value[pageIndex] = { ...page, savedElements: updated, unsavedElements: [] };
    }).pipe(Effect.withSpan("SupernoteCore.erasePage"));
  }

  setLasso(rect: Rect): void {
    this.activeLasso = Option.some(rect);
  }

  clearLasso(): void {
    this.activeLasso = Option.none();
  }

  emitButtonPress(buttonId: number): void {
    const event = { id: buttonId };
    this.lastButtonEvent = Option.some(event);
    this.pluginViewVisible = true;

    for (const listener of this.buttonListeners.values()) {
      listener.onButtonPress(event);
    }

    this.notifyStateChange();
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
  ): Effect.Effect<RgbaImage, PdfError | MarkError, FileSystem.FileSystem> {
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

        if (page === undefined) return base;

        const elements = includeUnsaved
          ? [...page.savedElements, ...page.unsavedElements]
          : page.savedElements;

        return renderElementsOnImage(base, elements);
      }

      const metaOpt = yield* core.loadDocMeta(filePath);
      const marks = yield* core.loadDocMarks(filePath);
      const elements = marks.get(pageIndex)?.elements ?? [];

      if (Option.isSome(metaOpt) && metaOpt.value.kind === "pdf") {
        const pageSize = metaOpt.value.pageSizes[pageIndex];

        if (pageSize === undefined) {
          return yield* PdfError.make({
            message: `PDF page ${pageIndex} out of range (document has ${metaOpt.value.pageCount} pages)`,
          });
        }

        const base = yield* renderPdfPageBytes(metaOpt.value.bytes, pageIndex, pageSize);

        return renderElementsOnImage(base, elements);
      }

      const page =
        Option.isSome(metaOpt) && metaOpt.value.kind === "legacy"
          ? metaOpt.value.pages[pageIndex]
          : undefined;

      const fallback = screenSizeForDevice(core.deviceType);
      const width = page?.width ?? fallback.width;
      const height = page?.height ?? fallback.height;
      let base = createBlankRgba(width, height, 255);

      if (
        page?.basePngPath !== undefined &&
        (yield* fs.exists(page.basePngPath).pipe(Effect.orElseSucceed(() => false)))
      ) {
        const rawOpt = yield* fs.readFile(page.basePngPath).pipe(Effect.option);

        if (Option.isSome(rawOpt)) {
          const decoded = decodePng(rawOpt.value);

          base =
            decoded.width === width && decoded.height === height
              ? decoded
              : scaleRgba(decoded, width, height);
        }
      }

      const effectiveElements = elements.length > 0 ? elements : (page?.savedElements ?? []);

      return renderElementsOnImage(base, effectiveElements);
    }).pipe(Effect.withSpan("SupernoteCore.renderPageRgba"));
  }

  renderCleanDocRgba(
    filePath: string,
    pageIndex: number,
    targetSize: PageSize,
  ): Effect.Effect<RgbaImage, PdfError, FileSystem.FileSystem> {
    const core = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const metaOpt = yield* core.loadDocMeta(filePath);

      if (Option.isNone(metaOpt)) {
        return yield* PdfError.make({ message: `Document not found: ${filePath}` });
      }

      const meta = metaOpt.value;

      if (meta.kind === "pdf") {
        return yield* renderPdfPageBytes(meta.bytes, pageIndex, targetSize);
      }

      if (pageIndex < 0 || pageIndex >= meta.pages.length) {
        return yield* PdfError.make({
          message: `Document page ${pageIndex} out of range (document has ${meta.pages.length} pages)`,
        });
      }

      const page = meta.pages[pageIndex];

      if (
        page?.basePngPath !== undefined &&
        (yield* fs.exists(page.basePngPath).pipe(Effect.orElseSucceed(() => false)))
      ) {
        const rawOpt = yield* fs.readFile(page.basePngPath).pipe(Effect.option);

        if (Option.isSome(rawOpt)) {
          return scaleRgba(decodePng(rawOpt.value), targetSize.width, targetSize.height);
        }
      }

      return createBlankRgba(targetSize.width, targetSize.height, 255);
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
                  savedElements: [...p.savedElements, ...p.unsavedElements],
                  unsavedElements: [],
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

              const metaRes = yield* Effect.result(core.loadDocMeta(core.currentFilePath));

              if (Result.isFailure(metaRes)) {
                return fail(500, metaRes.failure.message);
              }

              if (Option.isNone(metaRes.success)) {
                return fail(404, "Document not found");
              }

              return ok(metaRes.success.value.pageCount);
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

              if (
                !Number.isInteger(page) ||
                page < 0 ||
                pngPath.length === 0 ||
                !Number.isInteger(size.width) ||
                !Number.isInteger(size.height) ||
                size.width < 1 ||
                size.width > 5120 ||
                size.height < 1 ||
                size.height > 5120 ||
                (type !== 0 && type !== 1)
              ) {
                return fail(100, "Invalid generateCurrentDocImage arguments");
              }

              if (core.currentFilePath.length === 0) {
                return fail(404, "No open document");
              }

              if (isNotePath(core.currentFilePath)) {
                return fail(400, "Current file is not a document");
              }

              const imgRes = yield* Effect.result(
                core.renderCleanDocRgba(core.currentFilePath, page, size),
              );

              if (Result.isFailure(imgRes)) {
                return fail(500, imgRes.failure.message);
              }

              yield* fs.makeDirectory(path.dirname(pngPath), { recursive: true });
              yield* fs.writeFile(pngPath, encodePng(imgRes.success));

              return ok(true);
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
          return runPromise(
            Effect.gen(function* () {
              if (notePath.length === 0 || !Number.isInteger(page) || page < 0) {
                return fail(100, "Invalid getPageSize arguments");
              }

              if (isNotePath(notePath)) {
                const pagesOpt = yield* core.loadNotePages(notePath);
                const target = Option.isSome(pagesOpt) ? pagesOpt.value[page] : undefined;

                if (target !== undefined) {
                  return ok({ width: target.width, height: target.height });
                }

                return ok(screenSizeForDevice(core.deviceType));
              }

              const metaRes = yield* Effect.result(core.loadDocMeta(notePath));

              if (Result.isFailure(metaRes)) {
                return fail(500, metaRes.failure.message);
              }

              if (Option.isNone(metaRes.success)) {
                return fail(404, "Document not found");
              }

              const meta = metaRes.success.value;

              if (meta.kind === "pdf") {
                const pdfSize = meta.pageSizes[page];

                if (pdfSize === undefined) {
                  return fail(
                    100,
                    `Page ${page} out of range (document has ${meta.pageCount} pages)`,
                  );
                }

                return ok(pdfSize);
              }

              const target = meta.pages[page];

              if (target !== undefined) {
                return ok({ width: target.width, height: target.height });
              }

              return ok(screenSizeForDevice(core.deviceType));
            }),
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
          return runPromise(
            Effect.gen(function* () {
              core.callLog.push(`getElementCounts:${page}:${notePath}`);

              if (notePath.length === 0 || !Number.isInteger(page) || page < 0) {
                return fail(100, "Invalid getElementCounts arguments");
              }

              if (isNotePath(notePath)) {
                const pagesOpt = yield* core.loadNotePages(notePath);

                if (Option.isNone(pagesOpt)) return fail(404, "Note not found");

                const target = pagesOpt.value[page];

                if (target === undefined) {
                  return fail(100, `Page ${page} out of range`);
                }

                return ok(target.savedElements.length);
              }

              const metaRes = yield* Effect.result(core.loadDocMeta(notePath));

              if (Result.isFailure(metaRes)) {
                return fail(500, metaRes.failure.message);
              }

              if (Option.isNone(metaRes.success)) {
                return fail(404, "Document not found");
              }

              if (page >= metaRes.success.value.pageCount) {
                return fail(
                  100,
                  `Page ${page} out of range (document has ${metaRes.success.value.pageCount} pages)`,
                );
              }

              const marksRes = yield* Effect.result(core.loadDocMarks(notePath));

              if (Result.isFailure(marksRes)) {
                return fail(500, marksRes.failure.message);
              }

              const count = marksRes.success.get(page)?.elements.length ?? 0;

              return ok(count);
            }),
          );
        },

        getElements(
          page: number,
          filePath: string,
        ): Promise<ApiResponse<ReadonlyArray<SdkElement>>> {
          return runPromise(
            Effect.gen(function* () {
              core.callLog.push(`getElements:${page}:${filePath}`);

              if (filePath.length === 0 || !Number.isInteger(page) || page < 0) {
                return fail(100, "Invalid getElements arguments");
              }

              if (isNotePath(filePath)) {
                const pagesOpt = yield* core.loadNotePages(filePath);

                const stored =
                  Option.isSome(pagesOpt) && pagesOpt.value[page] !== undefined
                    ? pagesOpt.value[page].savedElements
                    : [];

                return ok(
                  Arr.map(stored, (el) =>
                    buildSdkElement(el, page, (uuid) => {
                      core.recycledUuids.push(uuid);
                    }),
                  ),
                );
              }

              const metaRes = yield* Effect.result(core.loadDocMeta(filePath));

              if (Result.isFailure(metaRes)) {
                return fail(500, metaRes.failure.message);
              }

              if (Option.isNone(metaRes.success)) {
                return fail(404, "Document not found");
              }

              if (page >= metaRes.success.value.pageCount) {
                return fail(
                  100,
                  `Page ${page} out of range (document has ${metaRes.success.value.pageCount} pages)`,
                );
              }

              const marksRes = yield* Effect.result(core.loadDocMarks(filePath));

              if (Result.isFailure(marksRes)) {
                return fail(500, marksRes.failure.message);
              }

              const stored = marksRes.success.get(page)?.elements ?? [];

              return ok(
                Arr.map(stored, (el) =>
                  buildSdkElement(el, page, (uuid) => {
                    core.recycledUuids.push(uuid);
                  }),
                ),
              );
            }),
          );
        },

        getMarkPages(filePath: string): Promise<ApiResponse<ReadonlyArray<number>>> {
          return runPromise(
            Effect.gen(function* () {
              if (filePath.length === 0) {
                return fail(100, "Invalid getMarkPages arguments");
              }

              const marksRes = yield* Effect.result(core.loadDocMarks(filePath));

              if (Result.isFailure(marksRes)) {
                return fail(500, marksRes.failure.message);
              }

              const includeErased = core.getMarkPagesListsErasedPages();
              const sortedPages = Arr.sort([...marksRes.success.keys()], Order.Number);

              const marked = Arr.filter(sortedPages, (pageIdx) => {
                const record = marksRes.success.get(pageIdx);

                if (record === undefined) return false;

                return (
                  pageHasVisibleElements(record.elements) || (includeErased && record.hadMarks)
                );
              });

              return ok(marked);
            }),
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
          return runPromise(
            Effect.gen(function* () {
              core.callLog.push(`openFile:${filePath}:${page}`);

              if (filePath.length === 0 || !Number.isInteger(page) || page < -1) {
                return fail(100, "Invalid openFile arguments");
              }

              if (!isNotePath(filePath)) {
                const metaRes = yield* Effect.result(core.loadDocMeta(filePath));

                if (Result.isFailure(metaRes)) {
                  return fail(500, metaRes.failure.message);
                }

                if (Option.isNone(metaRes.success)) {
                  return fail(404, `File not found: ${filePath}`);
                }

                const pageCount = metaRes.success.value.pageCount;

                if (page >= pageCount) {
                  return fail(100, `Page ${page} out of range (document has ${pageCount} pages)`);
                }

                const targetPage =
                  page < 0
                    ? Math.min(core.lastViewedPages.get(filePath) ?? 0, Math.max(0, pageCount - 1))
                    : page;

                core.openFile(filePath, targetPage);
                core.notifyStateChange();

                return ok(true);
              }

              const noteExists =
                core.notebooks.has(filePath) ||
                (yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false)));

              if (!noteExists) {
                return fail(404, `File not found: ${filePath}`);
              }

              core.openFile(filePath, page);
              core.notifyStateChange();

              return ok(true);
            }),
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
