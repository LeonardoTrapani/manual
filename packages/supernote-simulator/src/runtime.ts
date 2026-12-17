/**
 * Isolated per-boot plugin module loader.
 * Transpiles and executes the real unmodified plugin/index.js, plugin/App.tsx, and plugin/src/**
 * in a fresh module cache per device boot, replacing ONLY `sn-plugin-lib` and `react-native`
 * (which provides `NativeModules.ManualNativeStorage`). Tracks all timers on an Effect FiberSet
 * so process death cleanly interrupts every timeout and interval.
 */

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

import * as React from "react";
import {
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schedule,
  Schema,
  Scope,
} from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import ts from "typescript";

import type { SimulatedManualNativeStorage } from "./nativeStorage.ts";
import { createReactNativeModule, type ComponentProviderRegistry } from "./reactNative.ts";
import type { SupernoteDeviceCore } from "./sdk.ts";

export class RuntimeError extends Schema.TaggedError<
  RuntimeError,
  { readonly brand: unique symbol }
>()("RuntimeError", {
  message: Schema.String,
}) {}

const localRequire = createRequire(import.meta.url);

// SAFETY: react/jsx-runtime is a CommonJS entry exported by the pinned react@19.0.0 dependency.
const reactJsxRuntime = localRequire("react/jsx-runtime") as {
  readonly jsx: (...args: ReadonlyArray<never>) => React.JSX.Element;
  readonly jsxs: (...args: ReadonlyArray<never>) => React.JSX.Element;
  readonly Fragment: typeof React.Fragment;
};

const JsonFile = Schema.fromJsonString(Schema.Unknown);

const transpileCache = new Map<string, string>();

function transpilePluginSource(filePath: string, source: string): string {
  const key = `${filePath}:${source.length}`;
  const cached = transpileCache.get(key);

  if (cached !== undefined) return cached;

  const isTsx = Str.endsWith(".tsx")(filePath) || Str.endsWith(".jsx")(filePath);

  const output = ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: isTsx ? ts.JsxEmit.ReactJSX : ts.JsxEmit.Preserve,
      esModuleInterop: true,
      allowJs: true,
    },
  });

  transpileCache.set(key, output.outputText);

  return output.outputText;
}

const RESOLVE_EXTENSIONS: ReadonlyArray<string> = [".ts", ".tsx", ".js", ".jsx", ".json"];

const IGNORED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  "build",
  "android-native",
  "test",
]);

type PreloadedFile =
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "json"; readonly value: unknown }
  | { readonly kind: "asset" };

const readPreloadedEntry = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  full: string,
): Effect.Effect<Option.Option<readonly [string, PreloadedFile]>, RuntimeError> =>
  Effect.gen(function* () {
    const ext = Str.toLowerCase(path.extname(full));

    if (ext === ".png" || ext === ".jpg" || ext === ".jpeg") {
      return Option.some([full, { kind: "asset" }] as const);
    }

    if (ext === ".json") {
      const text = yield* fs.readFileString(full);
      const value = yield* Schema.decodeEffect(JsonFile)(text);

      return Option.some([full, { kind: "json", value }] as const);
    }

    if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx") {
      const text = yield* fs.readFileString(full);

      return Option.some([full, { kind: "code", text }] as const);
    }

    return Option.none();
  }).pipe(Effect.mapError((cause) => RuntimeError.make({ message: String(cause) })));

const preloadPluginTree = (
  pluginRoot: string,
): Effect.Effect<
  ReadonlyMap<string, PreloadedFile>,
  RuntimeError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const walk = (
      dir: string,
    ): Effect.Effect<ReadonlyArray<readonly [string, PreloadedFile]>, RuntimeError> =>
      Effect.gen(function* () {
        const entries = yield* fs
          .readDirectory(dir)
          .pipe(Effect.mapError((cause) => RuntimeError.make({ message: String(cause) })));

        const allowed = Arr.filter(entries, (name) => !IGNORED_DIRS.has(name));

        const nested = yield* Effect.forEach(
          allowed,
          (name) =>
            Effect.gen(function* () {
              const full = path.join(dir, name);

              const stat = yield* fs
                .stat(full)
                .pipe(Effect.mapError((cause) => RuntimeError.make({ message: String(cause) })));

              if (stat.type === "Directory") {
                return yield* walk(full);
              }

              if (stat.type === "File") {
                const entry = yield* readPreloadedEntry(fs, path, full);

                return Option.isSome(entry) ? [entry.value] : [];
              }

              return [];
            }),
          { concurrency: 1 },
        );

        return Arr.flatten(nested);
      });

    const pairs = yield* walk(pluginRoot);

    return new Map(pairs);
  }).pipe(Effect.withSpan("PluginRuntime.preloadPluginTree"));

function resolvePreloadedFile(
  path: Path.Path,
  files: ReadonlyMap<string, PreloadedFile>,
  fromDir: string,
  specifier: string,
): string {
  const base = path.resolve(fromDir, specifier);

  if (files.has(base)) return base;

  for (const ext of RESOLVE_EXTENSIONS) {
    const candidate = `${base}${ext}`;

    if (files.has(candidate)) return candidate;
  }

  for (const ext of RESOLVE_EXTENSIONS) {
    const indexCandidate = path.join(base, `index${ext}`);

    if (files.has(indexCandidate)) return indexCandidate;
  }

  throw RuntimeError.make({
    message: `Cannot resolve plugin module "${specifier}" from "${fromDir}"`,
  });
}

interface CjsModuleBox {
  exports: Record<string, never> | React.ComponentType | { readonly uri: string };
}

export interface BootedPluginProcess {
  readonly appName: string;
  readonly RootComponent: React.ComponentType;
  readonly dispose: Effect.Effect<void>;
}

export const defaultPluginRoot = Effect.map(Path.Path, (path) =>
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugin"),
);

export const bootPluginProcess = Effect.fn("PluginRuntime.boot")(function* (params: {
  readonly pluginRoot?: string;
  readonly core: SupernoteDeviceCore;
  readonly nativeStorage: SimulatedManualNativeStorage;
  readonly isIntervalsPaused?: () => boolean;
}) {
  const path = yield* Path.Path;

  const pluginRoot =
    params.pluginRoot === undefined ? yield* defaultPluginRoot : path.resolve(params.pluginRoot);

  const files = yield* preloadPluginTree(pluginRoot);
  const processScope = yield* Scope.make();
  const runTimer = yield* FiberSet.makeRuntime<never>().pipe(Scope.provide(processScope));
  const snModule = yield* Scope.provide(params.core.createSnPluginLibModule(), processScope);
  const registry: ComponentProviderRegistry = { components: new Map() };
  const rnModule = createReactNativeModule(params.nativeStorage, registry);
  const timersById = new Map<number, Fiber.Fiber<void>>();
  let nextTimerId = 1;
  let disposed = false;

  const trackedSetTimeout = (fn: () => void, ms = 0): number => {
    if (disposed) return 0;

    const id = nextTimerId;
    nextTimerId += 1;

    const fiber = Duration.millis(Math.max(0, ms)).pipe(
      Effect.sleep,
      Effect.andThen(
        Effect.sync(() => {
          timersById.delete(id);

          if (!disposed) fn();
        }),
      ),
      runTimer,
    );

    timersById.set(id, fiber);

    return id;
  };

  const trackedSetInterval = (fn: () => void, ms = 0): number => {
    if (disposed) return 0;

    const id = nextTimerId;
    nextTimerId += 1;
    const delay = Duration.millis(Math.max(1, ms));
    const isIntervalsPaused = params.isIntervalsPaused ?? (() => false);

    const fiber = delay.pipe(
      Effect.sleep,
      Effect.andThen(
        Effect.sync(() => {
          if (!disposed && !isIntervalsPaused()) fn();
        }),
      ),
      Effect.repeat(Schedule.forever),
      Effect.asVoid,
      runTimer,
    );

    timersById.set(id, fiber);

    return id;
  };

  const trackedClearTimer = (id: number): void => {
    const fiber = timersById.get(id);

    if (fiber !== undefined) {
      timersById.delete(id);
      fiber.pipe(Fiber.interrupt, runTimer);
    }
  };

  const moduleCache = new Map<string, CjsModuleBox>();

  const loadModule = (absPath: string): CjsModuleBox["exports"] => {
    const cached = moduleCache.get(absPath);

    if (cached !== undefined) return cached.exports;

    const entry = files.get(absPath);

    if (entry === undefined) {
      throw RuntimeError.make({ message: `Plugin file not preloaded: ${absPath}` });
    }

    if (entry.kind === "asset") {
      const asset = { uri: `file://${absPath}` };
      moduleCache.set(absPath, { exports: asset });

      return asset;
    }

    if (entry.kind === "json") {
      // SAFETY: plugin JSON files (e.g. app.json) are static plain records consumed by plugin/index.js.
      const parsed = entry.value as CjsModuleBox["exports"];
      moduleCache.set(absPath, { exports: parsed });

      return parsed;
    }

    // SAFETY: CommonJS module.exports starts as an empty record populated when the compiled module runs.
    const box: CjsModuleBox = { exports: {} as CjsModuleBox["exports"] };
    moduleCache.set(absPath, box);
    const modDir = path.dirname(absPath);

    const moduleRequire = (specifier: string) => {
      if (specifier === "react") return React;

      if (specifier === "react/jsx-runtime") return reactJsxRuntime;

      if (specifier === "react-native") return rnModule;

      if (specifier === "sn-plugin-lib") return snModule;

      if (Str.startsWith(".")(specifier)) {
        return loadModule(resolvePreloadedFile(path, files, modDir, specifier));
      }

      throw RuntimeError.make({
        message: `Unsupported external plugin import "${specifier}" in "${absPath}"`,
      });
    };

    const code = transpilePluginSource(absPath, entry.text);

    const compiled = compileFunction(
      code,
      [
        "require",
        "exports",
        "module",
        "__filename",
        "__dirname",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
      ],
      { filename: absPath },
    );

    compiled(
      moduleRequire,
      box.exports,
      box,
      absPath,
      modDir,
      trackedSetTimeout,
      trackedClearTimer,
      trackedSetInterval,
      trackedClearTimer,
    );

    return box.exports;
  };

  loadModule(path.join(pluginRoot, "index.js"));
  const firstEntry = Option.fromUndefinedOr(registry.components.entries().next().value);

  if (Option.isNone(firstEntry)) {
    yield* Scope.close(processScope, Exit.void);

    return yield* RuntimeError.make({
      message:
        "plugin/index.js did not register a root component via AppRegistry.registerComponent",
    });
  }

  const [appName, provider] = firstEntry.value;
  const RootComponent = provider();

  if (!Predicate.isFunction(RootComponent)) {
    yield* Scope.close(processScope, Exit.void);

    return yield* RuntimeError.make({
      message: `Registered component "${appName}" is not a valid React component`,
    });
  }

  const dispose = Effect.gen(function* () {
    disposed = true;
    timersById.clear();
    moduleCache.clear();
    yield* Scope.close(processScope, Exit.void);
  });

  return { appName, RootComponent, dispose } satisfies BootedPluginProcess;
});
