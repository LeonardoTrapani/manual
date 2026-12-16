/**
 * High-level scenario API for driving a simulated Supernote device running the real Manual plugin.
 * Reads like a person's actions: device.open(...), device.writeOn(page, strokes), device.lasso(rect),
 * device.tap("Send"), device.kill(), device.start().
 */

import { Duration, Effect, FileSystem, Option, Path, Predicate, Schema, Scope } from "effect";
import * as Arr from "effect/Array";
import type { HttpClient } from "effect/http";
import * as Str from "effect/String";

import {
  createManualNativeStorage,
  type NativeModuleError,
  type SimulatedManualNativeStorage,
} from "./nativeStorage.ts";
import { NetworkController } from "./network.ts";
import { encodePng } from "./png.ts";
import { HeadlessReactHost, UiError } from "./reactHost.ts";
import { bootPluginProcess, type BootedPluginProcess, type RuntimeError } from "./runtime.ts";
import { SupernoteDeviceCore } from "./sdk.ts";
import type {
  DeviceType,
  PageSize,
  PermissionName,
  PermissionPolicy,
  Rect,
  RegisteredButton,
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
        externalStorageDir: path.join(baseDir, "external"),
        network,
      });

      const core = new SupernoteDeviceCore({
        pluginDir: storage.pluginDir,
        externalStorageDir: storage.externalStorageDir,
        deviceType: opts.deviceType ?? 4,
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

    return Effect.gen(function* () {
      if (isBooted()) {
        yield* kill();
      }

      core.resetPluginProcess();

      const bootParams = Option.isSome(pluginRoot)
        ? { pluginRoot: pluginRoot.value, core, nativeStorage: storage }
        : { core, nativeStorage: storage };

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

  resolveExternalPath(pathOrRelative: string): string {
    return this.path.isAbsolute(pathOrRelative)
      ? pathOrRelative
      : this.path.join(this.storage.externalStorageDir, pathOrRelative);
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

  open(pathOrRelative: string, page = 0): string {
    const absPath = this.resolveExternalPath(pathOrRelative);
    this.core.openFile(absPath, page);

    return absPath;
  }

  currentFile(): { readonly filePath: string; readonly page: number } {
    return this.core.getCurrentFile();
  }

  /**
   * Draws handwriting strokes onto a page of the currently open file (or a specified file).
   * Accepts both the designer HandwritingSheet JSON `{ width, height, strokes: [{ id, points: [[x,y,p,t]] }] }`
   * and an array of StrokeInput objects.
   */
  writeOn(page: number, strokes: WritableStrokes, filePath?: string) {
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

    return this.core.writeOn(target, page, strokes);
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

  /** Presses a Supernote sidebar (type 1) or lasso (type 2) button registered by plugin/index.js. */
  pressButton(
    idOrName: number | string,
    buttonType?: 1 | 2 | 3,
  ): Effect.Effect<void, DeviceError | UiError> {
    const { core, ui } = this;

    return Effect.gen(function* () {
      const buttons = core.getRegisteredButtons();

      const matched = Predicate.isNumber(idOrName)
        ? Arr.findFirst(buttons, (b) => b.id === idOrName)
        : Arr.findFirst(
            buttons,
            (b) =>
              Str.toLowerCase(b.name) === Str.toLowerCase(idOrName) &&
              (buttonType === undefined || b.type === buttonType),
          );

      if (Option.isNone(matched)) {
        return yield* DeviceError.make({
          message: `No registered Supernote button matching "${String(idOrName)}"`,
        });
      }

      core.emitButtonPress(matched.value.id);
      yield* ui.flush();
    }).pipe(Effect.withSpan("SupernoteDevice.pressButton"));
  }

  pressToolbarButton(name: string): Effect.Effect<void, DeviceError | UiError> {
    return this.pressButton(name, 1);
  }

  pressLassoButton(name: string): Effect.Effect<void, DeviceError | UiError> {
    return this.pressButton(name, 2);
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
   * Taps a visible UI button in App.tsx by label; if the label is `"Send"` and the plugin panel
   * is closed (user is writing on the canvas), presses the registered Supernote toolbar Send button.
   */
  tap(labelOrPattern: string | RegExp): Effect.Effect<void, DeviceError | UiError> {
    if (Predicate.isString(labelOrPattern) && !this.core.isPluginViewVisible()) {
      const lower = Str.toLowerCase(labelOrPattern);

      if (lower === "send") return this.pressToolbarButton("Send");

      if (lower === "manual") return this.pressToolbarButton("Manual");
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

  renderPagePng(filePath?: string, page?: number, includeUnsaved = true) {
    const current = this.core.getCurrentFile();

    const targetPath =
      filePath === undefined ? current.filePath : this.resolveExternalPath(filePath);

    const targetPage = page ?? current.page;

    return Effect.map(this.core.renderPageRgba(targetPath, targetPage, includeUnsaved), encodePng);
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
