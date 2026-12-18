// Plain workerd, without Alchemy: the only way to choose where a Worker's own `fetch` goes. Every
// outbound request of workerd.space.ts reaches one local HTTP server, whatever host it names, and
// the Worker's code and `fetch` stay as they are in production. workerd.sql.ts runs on it too: the
// Durable Object SQLite that migrations and transactions rely on, with nothing in between.

import { createRequire } from "node:module";
import { Effect, FileSystem, Option, Path, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import * as Record from "effect/Record";
import { ChildProcess } from "effect/process";
import { jsonText } from "manual/src/core/json.ts";
import { MIGRATION_RECORDS } from "manual/test/fixtures/sqlite.ts";
import { rolldown } from "vite/rolldown";

import { COMPATIBILITY } from "../../src/worker.ts";

/** The package (which has no types) exports the path of this platform's binary. */
const binary = Effect.map(
  Effect.suspend(() =>
    Schema.decodeUnknownEffect(Schema.Struct({ default: Schema.String }))(
      createRequire(import.meta.url)("workerd"),
    ),
  ),
  (workerd) => workerd.default,
);

/** The bundle's files: its entry, then the chunks it imports. */
const bundled = (directory: string, entry: string) =>
  Effect.acquireUseRelease(
    Effect.promise(() =>
      rolldown({
        input: `${import.meta.dirname}/${entry}`,
        external: [/^node:/u, /^cloudflare:/u],
        platform: "browser",
        resolve: { conditionNames: ["workerd", "worker", "import", "default"] },
        // The `manual` skill (manual/src/mcp/skillText.workerd.ts), a Text module as in production.
        moduleTypes: { ".md": "text" },
        logLevel: "silent",
      }),
    ),
    (bundle) =>
      Effect.map(
        Effect.promise(() => bundle.write({ dir: directory })),
        ({ output }) => Arr.map(output, ({ fileName }) => fileName),
      ),
    (bundle) => Effect.promise(() => bundle.close()),
  );

/** A Cap'n Proto string; nothing written here holds a quote of its own. */
const text = (value: string) => `"${value}"`;

/** The entry also exports what its chunks share, which workerd takes for handlers. */
const main = (entry: string, object: string) =>
  text(`export { ${object}, default } from './${entry}';`);

const module = (file: string) => `(name = ${text(file)}, esModule = embed ${text(file)})`;

/** Where its outbound requests go: a local server (its host), or nowhere. */
type Outbound = Option.Option<string>;

const config = (
  directory: string,
  files: Arr.NonEmptyReadonlyArray<string>,
  object: string,
  outbound: Outbound,
  bindings: ReadonlyArray<string>,
) => `
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .space),
    ${Option.match(outbound, { onNone: () => "", onSome: (receiver) => `(name = "receiver", external = (address = ${text(receiver)}, http = ())),` })}
    (name = "objects", disk = (path = ${text(directory)}, writable = true)),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);

const space :Workerd.Worker = (
  modules = [
    (name = "main.js", esModule = ${main(Arr.headNonEmpty(files), object)}),
    ${Arr.join(Arr.map(files, module), ", ")}
  ],
  compatibilityDate = ${text(COMPATIBILITY.date)},
  compatibilityFlags = [${Arr.join(Arr.map(COMPATIBILITY.flags, text), ", ")}],
  ${Option.isSome(outbound) ? `globalOutbound = "receiver",` : ""}
  bindings = [
    (name = "SPACE", durableObjectNamespace = ${text(object)}),
    (name = "MIGRATIONS", json = embed "migrations.json"),
    ${Arr.join(bindings, ", ")}
  ],
  durableObjectNamespaces = [
    (className = ${text(object)}, uniqueKey = ${text(object)}, enableSql = true),
  ],
  durableObjectStorage = (localDisk = "objects"),
);
`;

const Listening = Schema.fromJsonString(
  Schema.Struct({ event: Schema.Literal("listen"), port: Schema.Int }),
);

/**
 * Runs `entry`, whose Durable Object class is `object`, until the scope closes: its URL. Its
 * `MIGRATIONS` are the space's migration files, as Alchemy reads them; `files` are text bindings,
 * each a file's contents.
 */
const workerd = (
  entry: string,
  object: string,
  outbound: Outbound,
  bindings: ReadonlyArray<string> = [],
  files: Readonly<Record<string, string>> = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "manual-workerd-" });
    const file = path.join(directory, "config.capnp");

    const bundle = yield* bundled(directory, entry);
    const migrations = yield* jsonText(MIGRATION_RECORDS);

    yield* fs.writeFileString(path.join(directory, "migrations.json"), migrations);
    yield* Effect.forEach(
      Record.toEntries(files),
      ([name, from]) => fs.copyFile(from, path.join(directory, name)),
      { concurrency: 1 },
    );
    yield* fs.writeFileString(file, config(directory, bundle, object, outbound, bindings));

    const executable = yield* binary;

    const child = yield* ChildProcess.make(executable, ["serve", "--control-fd=3", file], {
      additionalFds: { fd3: { type: "output" } },
      stdout: "inherit",
      stderr: "inherit",
      forceKillAfter: "5 seconds",
    });

    const { port } = yield* child.getOutputFd(3).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.flatMap((line) => Schema.decodeEffect(Listening)(line)),
      Effect.timeout("30 seconds"),
    );

    return `http://127.0.0.1:${port}`;
  });

/** Runs the space until the scope closes: its URL. Its webhooks for `eventOrigin` reach `receiver`. */
export const workerdSpace = (eventOrigin: string, receiver: string) =>
  workerd("workerd.space.ts", "WorkerdSpace", Option.some(new URL(receiver).host), [
    `(name = "EVENT_ORIGIN", text = ${text(eventOrigin)})`,
  ]);

/** The database fixtures of the root package (manual/test/fixtures). */
const fixtures = `${import.meta.dirname}/../../../../test/fixtures`;

/** Runs workerd.sql.ts until the scope closes, with the database fixtures it loads: its URL. */
export const workerdSql = workerd(
  "workerd.sql.ts",
  "WorkerdSql",
  Option.none(),
  [
    `(name = "V7", text = embed "workspace-v7.sql")`,
    `(name = "V9", text = embed "workspace-v9.sql")`,
    `(name = "V13", text = embed "workspace-v13.sql")`,
    `(name = "V14", text = embed "workspace-v14.sql")`,
    `(name = "V15", text = embed "workspace-v15.sql")`,
  ],
  {
    "workspace-v7.sql": `${fixtures}/workspace-v7.sql`,
    "workspace-v9.sql": `${fixtures}/workspace-v9.sql`,
    "workspace-v13.sql": `${fixtures}/workspace-v13.sql`,
    "workspace-v14.sql": `${fixtures}/workspace-v14.sql`,
    "workspace-v15.sql": `${fixtures}/workspace-v15.sql`,
  },
);
