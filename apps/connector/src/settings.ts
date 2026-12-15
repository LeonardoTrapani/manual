// The connector's own configuration file. It has the shape of a local Manual's `config.json`, plus the
// cloud's address, and like it stays on this machine: which T3 project a key wakes is never sent.

import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect";
import { resolveConfig, type AgentHostConfig } from "manual/src/config.ts";
import type { ProjectConfig } from "manual/src/core/config.ts";

import { ConnectorRefusal } from "./errors.ts";

const isLoopback = (url: URL) => url.hostname === "127.0.0.1" || url.hostname === "localhost";

/** The connector's token opens the queue, so it only ever travels over HTTPS. */
const CloudUrl = Schema.URLFromString.check(
  Schema.makeFilter((url: URL) => url.protocol === "https:" || isLoopback(url), {
    message: "cloud.url must be https://",
  }),
  Schema.makeFilter((url: URL) => url.href === `${url.origin}/`, {
    message: "cloud.url must be an origin, without a path",
  }),
);

const SettingsFile = Schema.Struct({
  cloud: Schema.Struct({ url: CloudUrl }),
  dataDir: Schema.String.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("~/.local/share/manual-connector")),
  ),
  projects: Schema.Array(
    Schema.Struct({ key: Schema.String, label: Schema.String, t3Project: Schema.String }),
  ).check(Schema.isMinLength(1)),
  agentHost: Schema.Struct({
    kind: Schema.Literal("t3"),
    url: Schema.String,
    timeoutMs: Schema.optionalKey(Schema.Finite),
  }),
  dispatch: Schema.Struct({
    intervalMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1_000)),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ intervalMs: 15_000 }))),
});

const SettingsText = Schema.fromJsonString(SettingsFile);

export interface ConnectorSettings {
  /** The Worker's origin. */
  readonly cloud: string;
  readonly dataDir: string;
  /** Every one with its T3 project. */
  readonly projects: ReadonlyArray<ProjectConfig>;
  readonly t3: Extract<AgentHostConfig, { kind: "t3" }>;
  readonly intervalMs: number;
}

const invalid = (cause: { readonly message: string }) =>
  ConnectorRefusal.make({ message: cause.message, cause });

const unreadable = (file: string) => (cause: { readonly message: string }) =>
  ConnectorRefusal.make({
    message: `Cannot read ${file}: write it first (docs/CONNECTOR.md)`,
    cause,
  });

const settingsOf = Effect.fnUntraced(function* (text: string, directory: string) {
  const file = yield* Effect.mapError(Schema.decodeEffect(SettingsText)(text), invalid);

  // The rest is checked as a local Manual checks it: T3's address, keys, labels.
  const config = yield* Effect.try({
    try: () =>
      resolveConfig(
        { dataDir: file.dataDir, projects: file.projects, agentHost: file.agentHost },
        directory,
      ),
    catch: (cause) => ConnectorRefusal.make({ message: String(cause), cause }),
  });

  if (config.agentHost.kind !== "t3") {
    return yield* ConnectorRefusal.make({ message: "agentHost.kind must be t3" });
  }

  return {
    cloud: file.cloud.url.origin,
    dataDir: config.dataDir,
    projects: config.projects,
    t3: config.agentHost,
    intervalMs: file.dispatch.intervalMs,
  } satisfies ConnectorSettings;
});

export class Settings extends Context.Service<Settings, ConnectorSettings>()(
  "@manual/connector/settings",
) {
  static readonly make = Effect.fn("Settings.make")(function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* Effect.mapError(fs.readFileString(file), unreadable(file));

    return yield* settingsOf(text, path.dirname(path.resolve(file)));
  });

  static readonly layer = (file: string) => Layer.effect(this, this.make(file));
}
