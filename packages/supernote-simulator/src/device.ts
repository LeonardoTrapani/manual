/**
 * High-level scenario API for driving a simulated Supernote device running the real Manual plugin.
 * Reads like a person's actions: device.open(...), device.writeOn(page, strokes), device.lasso(rect),
 * device.tap("Send"), device.kill(), device.start().
 */

import {
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
  Scope,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import type { HttpClient } from "effect/http";
import * as Str from "effect/String";

import {
  loadHandwritingFixture,
  type FixtureError,
  type HandwritingFixtureName,
} from "./fixtures.ts";
import type { PageReferences } from "./inkCheck.ts";
import { markSidecarPathFor } from "./marks.ts";
import {
  createManualNativeStorage,
  type NativeModuleError,
  type SimulatedManualNativeStorage,
} from "./nativeStorage.ts";
import { NetworkController } from "./network.ts";
import { sha256Hex } from "./pdf.ts";
import { encodePng } from "./png.ts";
import { HeadlessReactHost, UiError } from "./reactHost.ts";
import { bootPluginProcess, type BootedPluginProcess, type RuntimeError } from "./runtime.ts";
import { SupernoteDeviceCore } from "./sdk.ts";
import type {
  DeviceType,
  EraseRepresentation,
  NonStrokeElementInput,
  PageSize,
  PermissionName,
  PermissionPolicy,
  Rect,
  RegisteredButton,
  StrokePartRange,
  WritableStrokes,
} from "./types.ts";

export class DeviceError extends Schema.TaggedError<
  DeviceError,
  { readonly brand: unique symbol }
>()("DeviceError", {
  message: Schema.String,
}) {}

export interface SupernoteDeviceOptions {
  readonly name?: string;
  readonly deviceType?: DeviceType;
  readonly network?: NetworkController;
  readonly rootDir?: string;
  readonly pluginRoot?: string;
  /** Replay the unsigned Android colour values sent by older plugins. */
  readonly legacyUnsignedInk?: boolean;
  readonly markPagesListsErasedPages?: boolean;
}

function toDeviceError(cause: { readonly message: string } | unknown): DeviceError {
  if (Predicate.isObject(cause) && "message" in cause && Predicate.isString(cause.message)) {
    return DeviceError.make({ message: cause.message });
  }

  return DeviceError.make({ message: String(cause) });
}

export class SupernoteDevice {
  readonly name: string;
  readonly network: NetworkController;
  readonly storage: SimulatedManualNativeStorage;
  readonly core: SupernoteDeviceCore;
  readonly ui: HeadlessReactHost;

  private readonly path: Path.Path;
  private readonly pluginRoot: Option.Option<string>;
  private process: Option.Option<BootedPluginProcess> = Option.none();
  private intervalsPaused = false;

  private constructor(params: {
    readonly name: string;
    readonly network: NetworkController;
    readonly storage: SimulatedManualNativeStorage;
    readonly core: SupernoteDeviceCore;
    readonly path: Path.Path;
    readonly pluginRoot: Option.Option<string>;
  }) {
    this.name = params.name;
    this.network = params.network;
    this.storage = params.storage;
    this.core = params.core;
    this.ui = new HeadlessReactHost();
    this.path = params.path;
    this.pluginRoot = params.pluginRoot;
  }

  /** Creates a scoped simulated Supernote device with isolated files and external storage. */
  static make(
    opts: SupernoteDeviceOptions = {},
  ): Effect.Effect<
    SupernoteDevice,
    NativeModuleError | DeviceError,
    FileSystem.FileSystem | Path.Path | HttpClient.HttpClient | Scope.Scope
  > {
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const network = opts.network ?? new NetworkController();

      const baseDir =
        opts.rootDir ??
        (yield* fs
          .makeTempDirectoryScoped({ prefix: "supernote-sim-" })
          .pipe(Effect.mapError((cause) => DeviceError.make({ message: String(cause) }))));

      const storage = yield* createManualNativeStorage({
        filesDir: path.join(baseDir, "files"),
        legacyUnsignedInk: opts.legacyUnsignedInk ?? false,
        externalStorageDir: path.join(baseDir, "external"),
        network,
      });

      const core = new SupernoteDeviceCore({
        pluginDir: storage.pluginDir,
        externalStorageDir: storage.externalStorageDir,
        deviceType: opts.deviceType ?? 4,
        markPagesListsErasedPages: opts.markPagesListsErasedPages ?? false,
      });

      const device = new SupernoteDevice({
        name: opts.name ?? "Nomad",
        network,
        storage,
        core,
        path,
        pluginRoot: Option.fromUndefinedOr(opts.pluginRoot),
      });

      yield* Effect.addFinalizer(() => device.kill().pipe(Effect.ignore));

      return device;
    }).pipe(Effect.withSpan("SupernoteDevice.make"));
  }

  /** Cold-starts the plugin process: runs plugin/index.js and mounts App.tsx. */
  start(): Effect.Effect<void, UiError | RuntimeError, FileSystem.FileSystem | Path.Path> {
    const { core, storage, ui, pluginRoot } = this;
    const isBooted = () => Option.isSome(this.process);

    const setProcess = (next: Option.Option<BootedPluginProcess>) => {
      this.process = next;
    };

    const kill = () => this.kill();
    const isIntervalsPaused = () => this.intervalsPaused;

    return Effect.gen(function* () {
      if (isBooted()) {
        yield* kill();
      }

      core.resetPluginProcess();

      const bootParams = Option.isSome(pluginRoot)
        ? { pluginRoot: pluginRoot.value, core, nativeStorage: storage, isIntervalsPaused }
        : { core, nativeStorage: storage, isIntervalsPaused };

      const booted = yield* bootPluginProcess(bootParams);
      setProcess(Option.some(booted));
      core.setPluginViewVisible(true);
      yield* ui.mount(booted.RootComponent);
    }).pipe(Effect.withSpan("SupernoteDevice.start"));
  }

  /** Kills the plugin process (unmounts React, cancels timers, wipes in-memory state; keeps storage). */
  kill(): Effect.Effect<void, UiError> {
    const { core, ui } = this;
    const currentOpt = this.process;

    const clearProcess = () => {
      this.process = Option.none();
    };

    return Effect.gen(function* () {
      yield* ui.unmount();

      if (Option.isSome(currentOpt)) {
        clearProcess();
        yield* currentOpt.value.dispose;
      }

      core.resetPluginProcess();
    }).pipe(Effect.withSpan("SupernoteDevice.kill"));
  }

  restart(): Effect.Effect<void, UiError | RuntimeError, FileSystem.FileSystem | Path.Path> {
    return Effect.andThen(this.kill(), () => this.start());
  }

  isRunning(): boolean {
    return Option.isSome(this.process) && this.ui.isMounted();
  }

  /** Pauses or resumes plugin `setInterval` timers (such as the foreground poll) without cancelling them. */
  setIntervalsPaused(paused: boolean): void {
    this.intervalsPaused = paused;
  }

  /** Runs `effect` with plugin `setInterval` timers paused, restoring the previous state afterwards. */
  withIntervalsPaused<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = this.intervalsPaused;
        this.intervalsPaused = true;

        return previous;
      }),
      () => effect,
      (previous) =>
        Effect.sync(() => {
          this.intervalsPaused = previous;
        }),
    );
  }

  setMarkPagesListsErasedPages(enabled: boolean): void {
    this.core.setMarkPagesListsErasedPages(enabled);
  }

  getMarkPagesListsErasedPages(): boolean {
    return this.core.getMarkPagesListsErasedPages();
  }

  resolveExternalPath(pathOrRelative: string): string {
    return this.path.isAbsolute(pathOrRelative)
      ? pathOrRelative
      : this.path.join(this.storage.externalStorageDir, pathOrRelative);
  }

  private resolveTargetFile(filePath?: string): Effect.Effect<string, DeviceError> {
    const target =
      filePath === undefined
        ? this.core.getCurrentFile().filePath
        : this.resolveExternalPath(filePath);

    if (target.length === 0) {
      return Effect.fail(
        DeviceError.make({
          message: "No file is open on the device; pass filePath or call device.open() first",
        }),
      );
    }

    return Effect.succeed(target);
  }

  createNotebook(
    pathOrRelative: string,
    pages: ReadonlyArray<{ readonly templatePath?: string; readonly size?: PageSize }> = [{}],
  ) {
    const absPath = this.resolveExternalPath(pathOrRelative);

    return Effect.as(this.core.createNotebook(absPath, pages), absPath);
  }

  createDocument(
    pathOrRelative: string,
    pages: ReadonlyArray<{ readonly basePngPath?: string; readonly size?: PageSize }> = [{}],
  ) {
    const absPath = this.resolveExternalPath(pathOrRelative);

    return Effect.as(this.core.createDocument(absPath, pages), absPath);
  }

  /** Writes raw bytes (such as a real PDF) to external storage outside the plugin. */
  writeExternalFile(
    pathOrRelative: string,
    bytes: Uint8Array,
  ): Effect.Effect<string, DeviceError, FileSystem.FileSystem | Path.Path> {
    const absPath = this.resolveExternalPath(pathOrRelative);
    const { core } = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(absPath), { recursive: true });
      yield* fs.writeFile(absPath, bytes);
      core.onFileWritten(absPath);

      return absPath;
    }).pipe(Effect.mapError(toDeviceError), Effect.withSpan("SupernoteDevice.writeExternalFile"));
  }

  /**
   * Renames or moves a file in external storage outside the plugin, with its `.mark` sidecar when
   * there is one (unless `includeSidecar: false`). Like a file manager it never overwrites: a taken
   * name, or a sidecar waiting there that would lend the file someone else's ink, is an error.
   * A file that was open stays open under its old path until `open` is called again.
   */
  moveFile(
    fromPathOrRelative: string,
    toPathOrRelative: string,
    opts: { readonly includeSidecar?: boolean } = {},
  ): Effect.Effect<string, DeviceError, FileSystem.FileSystem | Path.Path> {
    const fromAbs = this.resolveExternalPath(fromPathOrRelative);
    const toAbs = this.resolveExternalPath(toPathOrRelative);
    const { core } = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const exists = yield* fs.exists(fromAbs);

      if (!exists) {
        return yield* DeviceError.make({ message: `Source file not found: ${fromAbs}` });
      }

      for (const taken of [toAbs, markSidecarPathFor(toAbs)]) {
        if (yield* fs.exists(taken)) {
          return yield* DeviceError.make({ message: `Target already exists: ${taken}` });
        }
      }

      yield* fs.makeDirectory(path.dirname(toAbs), { recursive: true });
      yield* fs.rename(fromAbs, toAbs);

      if (opts.includeSidecar !== false) {
        const fromMark = markSidecarPathFor(fromAbs);
        const markExists = yield* fs.exists(fromMark);

        if (markExists) {
          yield* fs.rename(fromMark, markSidecarPathFor(toAbs));
        }
      }

      core.onFileMoved(fromAbs, toAbs);

      return toAbs;
    }).pipe(Effect.mapError(toDeviceError), Effect.withSpan("SupernoteDevice.moveFile"));
  }

  /**
   * Replaces an existing file's bytes outside the plugin, as a sync or USB copy does, and leaves
   * any `.mark` sidecar untouched.
   */
  replaceFile(
    pathOrRelative: string,
    bytes: Uint8Array,
  ): Effect.Effect<string, DeviceError, FileSystem.FileSystem | Path.Path> {
    const absPath = this.resolveExternalPath(pathOrRelative);
    const { core } = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const exists = yield* fs.exists(absPath);

      if (!exists) {
        return yield* DeviceError.make({ message: `Target file not found: ${absPath}` });
      }

      yield* fs.writeFile(absPath, bytes);
      core.onFileWritten(absPath);

      return absPath;
    }).pipe(Effect.mapError(toDeviceError), Effect.withSpan("SupernoteDevice.replaceFile"));
  }

  /** Computes the lowercase hex SHA-256 digest of a file in external storage (or absolute path). */
  sha256(pathOrRelative: string): Effect.Effect<string, DeviceError, FileSystem.FileSystem> {
    const absPath = this.resolveExternalPath(pathOrRelative);

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      const chunks = yield* fs.stream(absPath).pipe(
        Stream.runFold(
          (): Array<Uint8Array> => [],
          (acc, chunk) => {
            acc.push(chunk);

            return acc;
          },
        ),
      );

      return yield* sha256Hex(Buffer.concat(chunks));
    }).pipe(Effect.mapError(toDeviceError), Effect.withSpan("SupernoteDevice.sha256"));
  }

  open(pathOrRelative: string, page = 0): string {
    const absPath = this.resolveExternalPath(pathOrRelative);
    this.core.openFile(absPath, page);

    return absPath;
  }

  /** Turns the currently open document or notebook to the given 0-based page index. */
  goToPage(page: number): Effect.Effect<number, DeviceError, FileSystem.FileSystem> {
    return this.core.goToPage(page).pipe(Effect.mapError(toDeviceError));
  }

  /** Turns forward by one page in the currently open file. */
  nextPage(): Effect.Effect<number, DeviceError, FileSystem.FileSystem> {
    return this.goToPage(this.core.getCurrentFile().page + 1);
  }

  /** Turns backward by one page in the currently open file. */
  previousPage(): Effect.Effect<number, DeviceError, FileSystem.FileSystem> {
    return this.goToPage(this.core.getCurrentFile().page - 1);
  }

  currentFile(): { readonly filePath: string; readonly page: number } {
    return this.core.getCurrentFile();
  }

  /**
   * Draws handwriting strokes onto a page of the currently open file (or a specified file).
   * Accepts both the designer HandwritingSheet JSON `{ width, height, strokes: [{ id, points: [[x,y,p,t]] }] }`
   * and an array of StrokeInput objects.
   */
  writeOn(
    page: number,
    strokes: WritableStrokes,
    filePath?: string,
  ): Effect.Effect<void, DeviceError, FileSystem.FileSystem | Path.Path> {
    const { core } = this;

    return Effect.flatMap(this.resolveTargetFile(filePath), (target) =>
      core.writeOn(target, page, strokes).pipe(Effect.mapError(toDeviceError)),
    );
  }

  /**
   * Loads a named handwriting fixture (`plan-02`, `plan-06`, `plan-11`, `rollout`, `player`)
   * and writes it onto `page`, scaled from the fixture's own dimensions to the page's size.
   */
  writeFixtureOn(
    page: number,
    fixtureName: HandwritingFixtureName,
    filePath?: string,
  ): Effect.Effect<void, DeviceError | FixtureError, FileSystem.FileSystem | Path.Path> {
    return Effect.flatMap(loadHandwritingFixture(fixtureName), (sheet) =>
      this.writeOn(page, sheet, filePath),
    ).pipe(Effect.withSpan("SupernoteDevice.writeFixtureOn"));
  }

  /** Adds a non-stroke element (e.g. type 700 geometry, 500 text, 100 title) to a page. */
  addNonStrokeElement(
    page: number,
    element: NonStrokeElementInput,
    filePath?: string,
  ): Effect.Effect<void, DeviceError, FileSystem.FileSystem | Path.Path> {
    const { core } = this;

    return Effect.flatMap(this.resolveTargetFile(filePath), (target) =>
      core.addNonStrokeElement(target, page, element).pipe(Effect.mapError(toDeviceError)),
    );
  }

  /** Erases one whole stroke by `numInPage` or `uuid`/stroke id using the chosen representation. */
  eraseStroke(
    page: number,
    strokeSelector: number | string,
    opts: { readonly mode?: EraseRepresentation; readonly filePath?: string } = {},
  ): Effect.Effect<void, DeviceError, FileSystem.FileSystem | Path.Path> {
    const { core } = this;

    return Effect.flatMap(this.resolveTargetFile(opts.filePath), (target) =>
      core
        .eraseStroke(target, page, strokeSelector, opts.mode ?? "eraser_trail")
        .pipe(Effect.mapError(toDeviceError)),
    );
  }

  /** Erases part of a stroke via `flagDraw` by point index range `[startPoint, endPoint)` or `rect`. */
  eraseStrokePart(
    page: number,
    strokeSelector: number | string,
    range: StrokePartRange,
    opts: { readonly filePath?: string } = {},
  ): Effect.Effect<void, DeviceError, FileSystem.FileSystem | Path.Path> {
    const { core } = this;

    return Effect.flatMap(this.resolveTargetFile(opts.filePath), (target) =>
      core
        .eraseStrokePart(target, page, strokeSelector, range)
        .pipe(Effect.mapError(toDeviceError)),
    );
  }

  /** Erases every stroke on a page using `eraser_trail`, `flag_draw`, or `remove`. */
  erasePage(
    page: number,
    opts: { readonly mode?: EraseRepresentation; readonly filePath?: string } = {},
  ): Effect.Effect<void, DeviceError, FileSystem.FileSystem | Path.Path> {
    const { core } = this;

    return Effect.flatMap(this.resolveTargetFile(opts.filePath), (target) =>
      core
        .erasePage(target, page, opts.mode ?? "eraser_trail")
        .pipe(Effect.mapError(toDeviceError)),
    );
  }

  lasso(rect: Rect): void {
    this.core.setLasso(rect);
  }

  clearLasso(): void {
    this.core.clearLasso();
  }

  setPermission(permission: PermissionName, policy: PermissionPolicy): void {
    this.core.setPermission(permission, policy);
  }

  registeredButtons(): ReadonlyArray<RegisteredButton> {
    return this.core.getRegisteredButtons();
  }

  /** Returns registered buttons visible for the currently open file type (`NOTE` or `DOC`). */
  visibleButtons(buttonType?: 1 | 2 | 3): ReadonlyArray<RegisteredButton> {
    return this.core.getVisibleButtons(buttonType);
  }

  /**
   * Presses a Supernote sidebar (type 1), lasso (type 2), or text (type 3) button registered for
   * the currently open file type (`NOTE` or `DOC`), matching by button id or label.
   */
  pressButton(
    idOrName: number | string,
    buttonType?: 1 | 2 | 3,
  ): Effect.Effect<void, DeviceError | UiError> {
    const { core, ui } = this;

    return Effect.gen(function* () {
      const fileTypeOpt = core.currentFileType();

      if (Option.isNone(fileTypeOpt)) {
        return yield* DeviceError.make({
          message: `No file is open on the device; open a NOTE or DOC before pressing "${String(idOrName)}"`,
        });
      }

      const buttons = core.getVisibleButtons(buttonType);

      const matched = Predicate.isNumber(idOrName)
        ? Arr.findFirst(buttons, (b) => b.id === idOrName)
        : Arr.findFirst(buttons, (b) => Str.toLowerCase(b.name) === Str.toLowerCase(idOrName));

      if (Option.isNone(matched)) {
        const available = Arr.join(
          Arr.map(buttons, (b) => `${b.name}(${b.id})`),
          ", ",
        );

        return yield* DeviceError.make({
          message: `No registered Supernote button matching "${String(idOrName)}" for open ${fileTypeOpt.value} file (available: ${available.length > 0 ? available : "none"})`,
        });
      }

      core.emitButtonPress(matched.value.id);
      yield* ui.flush();
    }).pipe(Effect.withSpan("SupernoteDevice.pressButton"));
  }

  pressToolbarButton(idOrName: number | string): Effect.Effect<void, DeviceError | UiError> {
    return this.pressButton(idOrName, 1);
  }

  pressLassoButton(idOrName: number | string): Effect.Effect<void, DeviceError | UiError> {
    return this.pressButton(idOrName, 2);
  }

  pressConfigButton(): Effect.Effect<void, UiError> {
    const { core, ui } = this;

    return Effect.gen(function* () {
      core.emitConfigButtonPress();
      yield* ui.flush();
    });
  }

  emitLifeState(state: number): Effect.Effect<void, UiError> {
    const { core, ui } = this;

    return Effect.gen(function* () {
      core.emitLifeState(state);
      yield* ui.flush();
    });
  }

  /**
   * Taps a visible UI button in App.tsx by label; when the plugin panel is closed (user is viewing
   * the canvas), presses a matching Supernote sidebar button for the open file type.
   */
  tap(labelOrPattern: string | RegExp): Effect.Effect<void, DeviceError | UiError> {
    if (Predicate.isString(labelOrPattern) && !this.core.isPluginViewVisible()) {
      const lower = Str.toLowerCase(labelOrPattern);

      const matchingToolbar = Arr.findFirst(
        this.visibleButtons(1),
        (b) => Str.toLowerCase(b.name) === lower,
      );

      if (Option.isSome(matchingToolbar)) {
        return this.pressToolbarButton(matchingToolbar.value.id);
      }

      if (lower === "send" || lower === "manual") {
        return this.pressToolbarButton(labelOrPattern);
      }
    }

    return this.ui.press(labelOrPattern);
  }

  tapWithin(containerText: string, labelOrPattern: string | RegExp): Effect.Effect<void, UiError> {
    return this.ui.pressWithin(containerText, labelOrPattern);
  }

  type(fieldPlaceholderOrLabel: string, value: string): Effect.Effect<void, UiError> {
    return this.ui.typeText(fieldPlaceholderOrLabel, value);
  }

  text(): string {
    return this.ui.textContent();
  }

  renderPagePng(
    filePath?: string,
    page?: number,
    includeUnsaved = true,
  ): Effect.Effect<Buffer, DeviceError, FileSystem.FileSystem> {
    const current = this.core.getCurrentFile();

    const targetPath =
      filePath === undefined ? current.filePath : this.resolveExternalPath(filePath);

    const targetPage = page ?? current.page;

    return this.core
      .renderPageRgba(targetPath, targetPage, includeUnsaved)
      .pipe(Effect.mapBoth({ onSuccess: encodePng, onFailure: toDeviceError }));
  }

  /**
   * Draws a page of the open file (or of `filePath`) without its ink and with it, as PNGs of the
   * same size: the references of `checkInkReceived`.
   */
  renderPageReferences(
    page: number,
    filePath?: string,
  ): Effect.Effect<PageReferences, DeviceError, FileSystem.FileSystem> {
    const { core } = this;

    return Effect.flatMap(this.resolveTargetFile(filePath), (target) =>
      core.renderPageLayers(target, page, true).pipe(
        Effect.mapBoth({
          onSuccess: ({ blank, marked }) => ({
            blank: encodePng(blank),
            marked: encodePng(marked),
          }),
          onFailure: toDeviceError,
        }),
      ),
    );
  }

  /**
   * Waits reactively on UI commits, device events, and network activity until `predicate` holds.
   * Uses event subscriptions rather than polling loops.
   */
  waitFor(
    predicate: () => boolean,
    opts: { readonly timeoutMs?: number; readonly label?: string } = {},
  ): Effect.Effect<void, DeviceError | UiError> {
    const timeoutMs = opts.timeoutMs ?? 10_000;
    const label = opts.label ?? "condition";
    const { ui, core, network } = this;

    return Effect.gen(function* () {
      yield* ui.flush();

      if (predicate()) return;

      const waitEffect = Effect.callback<void>((resume) => {
        let settled = false;

        const check = (): void => {
          if (settled) return;

          if (predicate()) {
            settled = true;
            unsubUi();
            unsubCore();
            unsubNet();
            resume(Effect.void);
          }
        };

        const unsubUi = ui.onCommit(check);
        const unsubCore = core.onStateChange(check);
        const unsubNet = network.onActivity(check);

        check();

        return Effect.sync(() => {
          settled = true;
          unsubUi();
          unsubCore();
          unsubNet();
        });
      });

      const result = yield* waitEffect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));

      if (Option.isNone(result)) {
        yield* ui.flush();

        if (predicate()) return;

        return yield* DeviceError.make({
          message: `Timed out after ${timeoutMs}ms waiting for ${label}\nScreen text: ${ui.textContent()}`,
        });
      }

      yield* ui.flush();
    }).pipe(Effect.withSpan("SupernoteDevice.waitFor"));
  }

  waitForText(
    pattern: string | RegExp,
    timeoutMs = 10_000,
  ): Effect.Effect<void, DeviceError | UiError> {
    const matches = (): boolean => {
      const content = this.text();

      return Predicate.isString(pattern) ? Str.includes(pattern)(content) : pattern.test(content);
    };

    return this.waitFor(matches, { timeoutMs, label: `text ${String(pattern)}` });
  }
}
