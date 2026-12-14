import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Schema } from "effect";

const ProjectKey = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,39}$/));

const ProjectEntry = Schema.Struct({
  /** Opaque key the device sends. Never a path. */
  key: ProjectKey,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  /** T3 project id or a path inside the project. Only ever read from this file. */
  t3Project: Schema.String.check(Schema.isMinLength(1)),
});

const T3Host = Schema.Struct({
  kind: Schema.Literal("t3"),
  /** argv prefix used to run the T3 CLI, e.g. ["t3"]. No shell is involved. */
  command: Schema.optional(Schema.Array(Schema.String)),
  /** Passed as --base-dir when set (T3CODE_HOME equivalent). */
  baseDir: Schema.optional(Schema.NullOr(Schema.String)),
  timeoutMs: Schema.optional(Schema.Number),
});

const NoHost = Schema.Struct({ kind: Schema.Literal("none") });

const ConfigFile = Schema.Struct({
  port: Schema.optional(Schema.Number),
  host: Schema.optional(Schema.String),
  dataDir: Schema.optional(Schema.String),
  publicBaseUrl: Schema.optional(Schema.NullOr(Schema.String)),
  projects: Schema.optional(Schema.Array(ProjectEntry)),
  agentHost: Schema.optional(Schema.Union([T3Host, NoHost])),
  dispatch: Schema.optional(Schema.Struct({ intervalMs: Schema.optional(Schema.Number) })),
  render: Schema.optional(
    Schema.Struct({
      fontFile: Schema.optional(Schema.NullOr(Schema.String)),
      fontFamily: Schema.optional(Schema.String),
    }),
  ),
});

export interface ProjectConfig {
  readonly key: string;
  readonly label: string;
  readonly t3Project: string;
}

export type AgentHostConfig =
  | { readonly kind: "t3"; readonly command: readonly string[]; readonly baseDir: string | null; readonly timeoutMs: number }
  | { readonly kind: "none" };

export interface AppConfig {
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  readonly publicBaseUrl: string | null;
  readonly projects: readonly ProjectConfig[];
  readonly agentHost: AgentHostConfig;
  /** 0 disables the background dispatch loop (tests drive it explicitly). */
  readonly dispatchIntervalMs: number;
  readonly render: { readonly fontFile: string | null; readonly fontFamily: string };
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export const defaultConfigPath = (): string =>
  process.env.MANUAL_CONFIG ?? join(homedir(), ".config", "manual", "config.json");

export const expandHome = (p: string): string => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

export const resolveConfig = (raw: unknown, baseDir = process.cwd()): AppConfig => {
  let file: typeof ConfigFile.Type;
  try {
    file = Schema.decodeUnknownSync(ConfigFile)(raw);
  } catch (e) {
    throw new Error(`Invalid config: ${String(e)}`);
  }
  const host = file.host ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) {
    throw new Error(`Invalid config: host must be a loopback address (127.0.0.1, ::1 or localhost), got ${host}`);
  }
  const port = file.port ?? 8787;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid config: port");
  const keys = new Set<string>();
  for (const p of file.projects ?? []) {
    if (keys.has(p.key)) throw new Error(`Invalid config: duplicate project key ${p.key}`);
    keys.add(p.key);
  }
  const dataDir = expandHome(file.dataDir ?? join(homedir(), ".local", "share", "manual"));
  const agentHost: AgentHostConfig =
    file.agentHost?.kind === "t3"
      ? {
          kind: "t3",
          command: file.agentHost.command && file.agentHost.command.length > 0 ? file.agentHost.command : ["t3"],
          baseDir: file.agentHost.baseDir ? expandHome(file.agentHost.baseDir) : null,
          timeoutMs: file.agentHost.timeoutMs ?? 60_000,
        }
      : { kind: "none" };
  const publicBaseUrl = file.publicBaseUrl ?? null;
  if (publicBaseUrl !== null && !/^https?:\/\/[^/]+$/.test(publicBaseUrl.replace(/\/$/, ""))) {
    throw new Error("Invalid config: publicBaseUrl must be an origin like https://host.tailnet.ts.net:8443");
  }
  return {
    port,
    host,
    dataDir: isAbsolute(dataDir) ? dataDir : resolve(baseDir, dataDir),
    publicBaseUrl: publicBaseUrl?.replace(/\/$/, "") ?? null,
    projects: file.projects ?? [],
    agentHost,
    dispatchIntervalMs: file.dispatch?.intervalMs ?? 15_000,
    render: {
      fontFile: file.render?.fontFile ? expandHome(file.render.fontFile) : null,
      fontFamily: file.render?.fontFamily ?? "monospace",
    },
  };
};

export const loadConfig = (path = defaultConfigPath()): AppConfig => {
  if (!existsSync(path)) throw new Error(`Config not found at ${path}. Run \`manual init\` first.`);
  return resolveConfig(JSON.parse(readFileSync(path, "utf8")), resolve(path, ".."));
};

export const exampleConfig = {
  port: 8787,
  host: "127.0.0.1",
  dataDir: "~/.local/share/manual",
  publicBaseUrl: null,
  projects: [{ key: "example", label: "Example project", t3Project: "~/code/example" }],
  agentHost: { kind: "t3", command: ["t3"], baseDir: null, timeoutMs: 60000 },
  dispatch: { intervalMs: 15000 },
  render: { fontFile: null, fontFamily: "monospace" },
};
