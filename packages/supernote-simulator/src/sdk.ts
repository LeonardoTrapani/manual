/**
 * In-memory Supernote device core + sn-plugin-lib module implementation.
 * Matches sn-plugin-lib@0.2.5 API signatures, parameter validation, ElementDataAccessor
 * (including its real `size() === -1` quirk when empty), permissions, notebooks/docs,
 * `.mark` ink, lasso selection, registered buttons, and lifecycle events.
 */

import { Effect, FiberSet, FileSystem, Option, Path, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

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
import {
  isHandwritingSheet,
  type DeviceType,
  type PageSize,
  type PermissionName,
  type PermissionPolicy,
  type Rect,
  type RegisteredButton,
  type RgbaImage,
  type StoredElement,
  type StoredPage,
  type StrokeInput,
  type StrokePoint,
  type WritableStrokes,
} from "./types.ts";

interface ApiResponse<T> {
  readonly success: boolean;
  readonly result?: T;
  readonly error?: { readonly code: number; readonly message: string };
}

interface SdkDataAccessor<T> {
  size(): Promise<number>;
  getRange(startIndex: number, count: number): Promise<ReadonlyArray<T>>;
}

interface SdkElement {
  readonly uuid: string;
  readonly type: number;
  readonly numInPage: number;
  readonly thickness: number;
  readonly stroke: {
    readonly penColor: number;
    readonly penType: number;
    readonly points: SdkDataAccessor<{ readonly x: number; readonly y: number }>;
    readonly flagDraw: SdkDataAccessor<boolean>;
    readonly eraseLineTrailNums: SdkDataAccessor<number>;
  };
  recycle(): void;
}

const StrokePointSchema = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  pressure: Schema.optionalKey(Schema.Finite),
  tMs: Schema.optionalKey(Schema.Finite),
});

const StoredElementSchema = Schema.Struct({
  uuid: Schema.String,
  type: Schema.Finite,
  numInPage: Schema.Finite,
  thickness: Schema.Finite,
  penColor: Schema.Finite,
  penType: Schema.Finite,
  points: Schema.Array(StrokePointSchema),
  flagDraw: Schema.Array(Schema.Boolean),
  eraseLineTrailNums: Schema.Array(Schema.Finite),
});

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

function normalizeStrokes(
  input: WritableStrokes,
  targetPage: PageSize,
  nextNumStart: number,
  uuidPrefix: string,
): ReadonlyArray<StoredElement> {
  if (isHandwritingSheet(input)) {
    // Top-left aligned uniform width scaling: 1404x1426 ink fits 1:1 on top of a 1404x1872 template page.
    const scale = input.width > 0 ? targetPage.width / input.width : 1;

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

function renderElementsOnImage(base: RgbaImage, elements: ReadonlyArray<StoredElement>): RgbaImage {
  const out = cloneRgba(base);
  const erased = new Set<number>();
  const eraserUuids = new Set<string>();

  for (const el of elements) {
    if (el.eraseLineTrailNums.length > 0) {
      eraserUuids.add(el.uuid);

      for (const num of el.eraseLineTrailNums) {
        erased.add(num);
      }
    }
  }

  for (const el of elements) {
    if (eraserUuids.has(el.uuid) || erased.has(el.numInPage)) continue;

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
}): StoredPage {
  if (params.templatePath !== undefined) {
    return {
      width: params.width,
      height: params.height,
      templatePath: params.templatePath,
      savedElements: params.savedElements ?? [],
      unsavedElements: [],
    };
  }

  if (params.basePngPath !== undefined) {
    return {
      width: params.width,
      height: params.height,
      basePngPath: params.basePngPath,
      savedElements: params.savedElements ?? [],
      unsavedElements: [],
    };
  }

  return {
    width: params.width,
    height: params.height,
    savedElements: params.savedElements ?? [],
    unsavedElements: [],
  };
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
  private readonly permissionPolicies = new Map<string, PermissionPolicy>(DEFAULT_PERMISSIONS);
  private readonly sessionGrantedOnce = new Set<string>();
  private readonly customPermissionHandlers = new Map<string, (desc?: string) => number>();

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
  }) {
    this.pluginDir = params.pluginDir;
    this.externalStorageDir = params.externalStorageDir;
    this.deviceType = params.deviceType ?? 4;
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
    const { deviceType, docs } = this;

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
    this.currentPage = Math.max(0, page);
    this.activeLasso = Option.none();
  }

  writeOn(filePath: string, pageIndex: number, input: WritableStrokes) {
    const { deviceType, notebooks, docs } = this;
    const loadNote = (fp: string) => this.loadNotePages(fp);

    const nextStrokeSeq = () => {
      this.strokeSeq += 1;

      return this.strokeSeq;
    };

    return Effect.gen(function* () {
      const isNote = Str.endsWith(".note")(Str.toLowerCase(filePath));

      const existingOpt = isNote
        ? yield* loadNote(filePath)
        : Option.fromUndefinedOr(docs.get(filePath));

      const fallback = screenSizeForDevice(deviceType);

      const targetPages: Array<StoredPage> = Option.isSome(existingOpt)
        ? existingOpt.value
        : [makeStoredPage({ width: fallback.width, height: fallback.height })];

      if (Option.isNone(existingOpt)) {
        if (isNote) notebooks.set(filePath, targetPages);
        else docs.set(filePath, targetPages);
      }

      while (targetPages.length <= pageIndex) {
        targetPages.push(makeStoredPage({ width: fallback.width, height: fallback.height }));
      }

      const page = targetPages[pageIndex];

      if (page === undefined) return;

      const seq = nextStrokeSeq();
      const existingCount = page.savedElements.length + page.unsavedElements.length;

      const added = normalizeStrokes(
        input,
        { width: page.width, height: page.height },
        existingCount + 1,
        `st_${seq}`,
      );

      targetPages[pageIndex] = isNote
        ? { ...page, unsavedElements: [...page.unsavedElements, ...added] }
        : { ...page, savedElements: [...page.savedElements, ...added] };
    }).pipe(Effect.withSpan("SupernoteCore.writeOn"));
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

  renderPageRgba(filePath: string, pageIndex: number, includeUnsaved: boolean) {
    const { deviceType, docs } = this;
    const loadNote = (fp: string) => this.loadNotePages(fp);

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const isNote = Str.endsWith(".note")(Str.toLowerCase(filePath));

      const pagesOpt = isNote
        ? yield* loadNote(filePath)
        : Option.fromUndefinedOr(docs.get(filePath));

      const page = Option.isSome(pagesOpt) ? pagesOpt.value[pageIndex] : undefined;
      const fallback = screenSizeForDevice(deviceType);
      const width = page?.width ?? fallback.width;
      const height = page?.height ?? fallback.height;

      let base = createBlankRgba(width, height, 255);
      const bgPath = isNote ? page?.templatePath : page?.basePngPath;

      if (
        bgPath !== undefined &&
        (yield* fs.exists(bgPath).pipe(Effect.orElseSucceed(() => false)))
      ) {
        const rawOpt = yield* fs.readFile(bgPath).pipe(Effect.option);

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
    }).pipe(Effect.withSpan("SupernoteCore.renderPageRgba"));
  }

  renderCleanDocRgba(filePath: string, pageIndex: number, targetSize: PageSize) {
    const { docs } = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pages = docs.get(filePath);
      const page = pages?.[pageIndex];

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

              const pageImg = yield* core.renderPageRgba(
                core.currentFilePath,
                core.currentPage,
                true,
              );

              const cropped = cropRgba(pageImg, rect);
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

              if (
                core.currentFilePath.length === 0 ||
                !Str.endsWith(".note")(Str.toLowerCase(core.currentFilePath))
              ) {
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

              const img = yield* core.renderCleanDocRgba(core.currentFilePath, page, size);
              yield* fs.makeDirectory(path.dirname(pngPath), { recursive: true });
              yield* fs.writeFile(pngPath, encodePng(img));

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
              const isNote = Str.endsWith(".note")(Str.toLowerCase(notePath));

              const pagesOpt = isNote
                ? yield* core.loadNotePages(notePath)
                : Option.fromUndefinedOr(core.docs.get(notePath));

              const target = Option.isSome(pagesOpt) ? pagesOpt.value[page] : undefined;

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

              const base = yield* core.renderPageRgba(params.notePath, params.page, false);

              const scaled =
                params.times === 2 ? scaleRgba(base, base.width * 2, base.height * 2) : base;

              yield* fs.makeDirectory(path.dirname(params.pngPath), { recursive: true });
              yield* fs.writeFile(params.pngPath, encodePng(scaled));

              return ok(true);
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
              const isNote = Str.endsWith(".note")(Str.toLowerCase(filePath));

              const pagesOpt = isNote
                ? yield* core.loadNotePages(filePath)
                : Option.fromUndefinedOr(core.docs.get(filePath));

              const stored =
                Option.isSome(pagesOpt) && pagesOpt.value[page] !== undefined
                  ? pagesOpt.value[page].savedElements
                  : [];

              const elements = Arr.map(stored, (el): SdkElement => ({
                uuid: el.uuid,
                type: el.type,
                numInPage: el.numInPage,
                thickness: el.thickness,
                stroke: {
                  penColor: el.penColor,
                  penType: el.penType,
                  points: makeAccessor(Arr.map(el.points, (pt) => ({ x: pt.x, y: pt.y }))),
                  flagDraw: makeAccessor(el.flagDraw),
                  eraseLineTrailNums: makeAccessor(el.eraseLineTrailNums),
                },
                recycle() {
                  core.recycledUuids.push(el.uuid);
                },
              }));

              return ok(elements);
            }),
          );
        },

        getMarkPages(filePath: string): Promise<ApiResponse<ReadonlyArray<number>>> {
          const pages = core.docs.get(filePath) ?? [];

          const marked = Arr.filterMap(pages, (p, i) =>
            p.savedElements.length > 0 ? Result.succeed(i) : Result.failVoid,
          );

          return Promise.resolve(ok(marked));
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
          core.openFile(filePath, page < 0 ? 0 : page);
          core.notifyStateChange();

          return Promise.resolve(ok(true));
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
