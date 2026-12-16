// The stack of alchemy.run.ts on this machine: `alchemy dev` bundles the Workers and runs them in
// workerd, Cloudflare's own runtime, with local SQLite and R2. It gets an environment of its own, so
// it reads no Cloudflare credential and no Alchemy profile, and reports nothing.

import { NodeServices } from "@effect/platform-node";
import { Clock, Config, Effect, FileSystem, Layer, Option, Path, type Scope, Stream } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";
import { sha256 } from "manual/src/core/ids.ts";

const CLOUD = `${import.meta.dirname}/../..`;

const ALCHEMY = `${CLOUD}/node_modules/alchemy/bin/cli.js`;

const OUTPUT = /\{ url: '(http:\/\/[^']+)' \}/u;

export const OPERATOR_TOKEN = "synthetic-operator-token-for-loopback-tests";

/** An empty Alchemy directory. Its npm check is marked as done, so the run needs no network. */
export const stateDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "manual-cloud-" });
  const now = yield* Clock.currentTimeMillis;

  yield* fs.writeFileString(path.join(directory, "version-check.json"), `{"checkedAt":${now}}`);

  return directory;
});

export interface StackOptions {
  readonly config?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** Runs the stack until the scope closes; its data stays in `directory`. The public Worker's URL. */
export const runningStack = (directory: string, options: StackOptions = {}) =>
  Effect.gen(function* () {
    const searchPath = yield* Config.String("PATH");

    const args =
      options.config === undefined
        ? [ALCHEMY, "dev", "--stage", "test"]
        : [ALCHEMY, "dev", "--stage", "test", options.config];

    const child = yield* ChildProcess.make(process.execPath, args, {
      cwd: CLOUD,
      extendEnv: false,
      env: {
        PATH: searchPath,
        HOME: directory,
        TMPDIR: directory,
        CI: "true",
        DO_NOT_TRACK: "1",
        ALCHEMY_TELEMETRY_DISABLED: "1",
        ALCHEMY_HOME: directory,
        ALCHEMY_DIR: directory,
        MANUAL_OPERATOR_TOKEN_SHA256: sha256(OPERATOR_TOKEN),
        ...options.env,
      },
      forceKillAfter: "10 seconds",
    });

    const url = yield* child.all.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.map((line) =>
        Option.flatMap(Str.match(OUTPUT)(line), ([, found]) => Option.fromUndefinedOr(found)),
      ),
      Stream.filter(Option.isSome),
      Stream.runHead,
      Effect.map(Option.flatten),
      Effect.timeout("90 seconds"),
    );

    return Option.getOrThrow(url);
  });

/** Node, and the HTTP client of a plain tablet. */
const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

/** A test: runs `program`, then stops and removes everything it started. */
export const run = <A, E>(
  program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient | NodeServices.NodeServices>,
) => program.pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise);
