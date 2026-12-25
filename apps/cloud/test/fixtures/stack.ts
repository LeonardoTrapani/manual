// The stack of alchemy.run.ts on this machine: `alchemy dev` bundles the Workers and runs them in
// workerd, Cloudflare's own runtime, with local SQLite, D1, and R2. It gets an environment of its
// own, so it reads no Cloudflare credential and no Alchemy profile, and reports nothing.

import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import { NodeServices } from "@effect/platform-node";
import {
  Clock,
  Config,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  type Scope,
  Stream,
} from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";
import { sha256 } from "manual/src/core/ids.ts";

const CLOUD = `${import.meta.dirname}/../..`;

const ALCHEMY = `${CLOUD}/node_modules/alchemy/bin/cli.js`;

/**
 * Node's compiled code of the Alchemy CLI, kept between runs. Alchemy turns this cache on but puts it
 * in the temporary directory, which is new for each stack, so every start compiled the CLI again.
 * Node keys it by its own version and each file's content, so a stale entry is never used.
 */
const COMPILE_CACHE = `${CLOUD}/node_modules/.cache/node-compile`;

const OUTPUT = /\{ url: '(http:\/\/[^']+)' \}/u;

export const OPERATOR_TOKEN = "synthetic-operator-token-for-loopback-tests";

export const SYNTHETIC_BETTER_AUTH_SECRET = "synthetic-better-auth-secret-32-chars-minimum";

export const SYNTHETIC_GOOGLE_CLIENT_ID = "synthetic-google-client-id.apps.googleusercontent.com";

export const SYNTHETIC_GOOGLE_CLIENT_SECRET = "synthetic-google-client-secret-value";

const allocateEphemeralPort = Effect.callback<number>((resume) => {
  const server = net.createServer();

  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();

    const port =
      addr !== null && Predicate.isObject(addr) && "port" in addr && Predicate.isNumber(addr.port)
        ? addr.port
        : 19876;

    server.close(() => {
      resume(Effect.succeed(port));
    });
  });

  server.on("error", () => {
    resume(Effect.succeed(19876));
  });
});

/** An empty Alchemy directory. Its npm check is marked as done, so the run needs no network. */
export const stateDirectory = Effect.gen(function* () {
  const fsApi = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fsApi.makeTempDirectoryScoped({ prefix: "manual-cloud-" });
  const now = yield* Clock.currentTimeMillis;

  yield* fsApi.writeFileString(path.join(directory, "version-check.json"), `{"checkedAt":${now}}`);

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
    const hasCustomPublicUrl = options.env?.MANUAL_PUBLIC_URL !== undefined;
    const port = hasCustomPublicUrl ? 0 : yield* allocateEphemeralPort;

    const args =
      options.config === undefined
        ? [ALCHEMY, "dev", "--stage", "test"]
        : [ALCHEMY, "dev", "--stage", "test", options.config];

    const defaults = {
      PATH: searchPath,
      HOME: directory,
      TMPDIR: directory,
      CI: "true",
      DO_NOT_TRACK: "1",
      NODE_COMPILE_CACHE: COMPILE_CACHE,
      ALCHEMY_TELEMETRY_DISABLED: "1",
      ALCHEMY_HOME: directory,
      ALCHEMY_DIR: directory,
      MANUAL_OPERATOR_TOKEN_SHA256: sha256(OPERATOR_TOKEN),
      BETTER_AUTH_SECRET: SYNTHETIC_BETTER_AUTH_SECRET,
      GOOGLE_CLIENT_ID: SYNTHETIC_GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: SYNTHETIC_GOOGLE_CLIENT_SECRET,
      MANUAL_MOCK_GOOGLE: "1",
    };

    const withUrl = hasCustomPublicUrl
      ? defaults
      : { ...defaults, MANUAL_PUBLIC_URL: `http://localhost:${port}` };

    const env = options.env === undefined ? withUrl : { ...withUrl, ...options.env };

    const child = yield* ChildProcess.make(process.execPath, args, {
      cwd: CLOUD,
      extendEnv: false,
      env,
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

const collectSqliteFiles = (
  root: string,
): Effect.Effect<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fsApi = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const found: Array<string> = [];

    const visit = (dir: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entries = yield* fsApi
          .readDirectory(dir)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

        for (const name of entries) {
          const full = path.join(dir, name);
          const stat = yield* fsApi.stat(full).pipe(Effect.option);

          if (Option.isNone(stat)) continue;

          if (stat.value.type === "Directory") {
            yield* visit(full);
          } else if (stat.value.type === "File" && Str.endsWith(".sqlite")(name)) {
            found.push(full);
          }
        }
      });

    yield* visit(root);

    return found;
  });

/**
 * Locates the local Miniflare/workerd SQLite file backing `AuthDb` (the one containing Better
 * Auth's `user` and `account` tables) under `stateDirectory` and runs `fn` against it.
 */
export const withAuthD1 = <A>(directory: string, fn: (db: DatabaseSync) => A) =>
  Effect.gen(function* () {
    const candidates = yield* collectSqliteFiles(directory);

    for (const file of candidates) {
      const db = new DatabaseSync(file);

      try {
        const hasAccount = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'account'")
          .get();

        if (hasAccount !== undefined) {
          return fn(db);
        }
      } finally {
        db.close();
      }
    }

    return yield* Effect.die(
      new Error(
        `Could not locate AuthDb SQLite file under ${directory} (checked ${candidates.length} files)`,
      ),
    );
  });

/** Node, and the HTTP client of a plain tablet. */
const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

/** A test: runs `program`, then stops and removes everything it started. */
export const run = <A, E>(
  program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient | NodeServices.NodeServices>,
) => program.pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise);
