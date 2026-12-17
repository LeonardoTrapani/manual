import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import type { ServiceConfig } from "./core/config.ts";
import { tabletReachableUrl } from "./onboarding/mcp.ts";
import { ProjectKey } from "./protocol/device.ts";

const ProjectEntry = Schema.Struct({
  /** Opaque key the device sends. Never a path. */
  key: ProjectKey,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  /** Removed with T3 support: read only to refuse it. */
  t3Project: Schema.optional(Schema.Unknown),
});

/** Where `manual_setup` sends people for Manual.snplg. */
const PluginUrl = Schema.String.check(
  Schema.makeFilter((raw: string) => Option.isSome(tabletReachableUrl(raw)), {
    message: "pluginUrl must be an https:// URL on a non-local host",
  }),
);

const ConfigFile = Schema.Struct({
  port: Schema.optional(Schema.Number),
  host: Schema.optional(Schema.String),
  dataDir: Schema.optional(Schema.String),
  publicBaseUrl: Schema.optional(Schema.NullOr(Schema.String)),
  pluginUrl: PluginUrl.pipe(Schema.NullOr, Schema.optional),
  projects: Schema.optional(Schema.Array(ProjectEntry)),
  /** Removed with T3 support: read only to refuse it. */
  agentHost: Schema.optional(Schema.Struct({ kind: Schema.optional(Schema.Unknown) })),
  render: Schema.optional(
    Schema.Struct({
      fontFile: Schema.optional(Schema.NullOr(Schema.String)),
      fontFamily: Schema.optional(Schema.String),
    }),
  ),
});

export interface RenderConfig {
  readonly fontFile: Option.Option<string>;
  readonly fontFamily: string;
}

/** `config.json`, validated: what the core runs on, and what only this Node service needs. */
export interface AppConfig extends ServiceConfig {
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  readonly pluginUrl: Option.Option<string>;
  readonly render: RenderConfig;
}

/** The part of the configuration the core may see: no path, endpoint or credentials file. */
export const serviceConfig = (config: AppConfig): ServiceConfig => ({
  publicBaseUrl: config.publicBaseUrl,
  projects: config.projects,
});

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export const defaultConfigPath = (): string =>
  process.env.MANUAL_CONFIG ?? join(homedir(), ".config", "manual", "config.json");

export const expandHome = (p: string): string =>
  p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;

export const resolveConfig = (raw: unknown, baseDir = process.cwd()): AppConfig => {
  let file: typeof ConfigFile.Type;

  try {
    file = Schema.decodeUnknownSync(ConfigFile)(raw);
  } catch (e) {
    throw new Error(`Invalid config: ${String(e)}`);
  }

  // A config.json written for T3 asks for something that is gone: say so, never ignore it.
  if (
    (file.agentHost !== undefined && file.agentHost.kind !== "none") ||
    Arr.some(file.projects ?? [], (project) => project.t3Project !== undefined)
  ) {
    throw new Error(
      "Invalid config: T3 connector support was removed in 0.1.0-alpha.2. Remove agentHost and t3Project, and connect T3 Code as a normal MCP client at this server's /mcp URL.",
    );
  }

  const host = file.host ?? "127.0.0.1";

  if (!LOOPBACK.has(host)) {
    throw new Error(
      `Invalid config: host must be a loopback address (127.0.0.1, ::1 or localhost), got ${host}`,
    );
  }

  const port = file.port ?? 8787;

  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid config: port");
  const keys = new Set<string>();

  for (const p of file.projects ?? []) {
    if (keys.has(p.key)) throw new Error(`Invalid config: duplicate project key ${p.key}`);
    keys.add(p.key);
  }

  const dataDirRaw = expandHome(file.dataDir ?? join(homedir(), ".local", "share", "manual"));
  const dataDir = isAbsolute(dataDirRaw) ? dataDirRaw : resolve(baseDir, dataDirRaw);

  const publicBaseUrl = file.publicBaseUrl ?? null;

  if (publicBaseUrl !== null && !/^https?:\/\/[^/]+$/.test(publicBaseUrl.replace(/\/$/, ""))) {
    throw new Error(
      "Invalid config: publicBaseUrl must be an origin like https://host.tailnet.ts.net:8443",
    );
  }

  return {
    port,
    host,
    dataDir,
    pluginUrl: Option.fromNullishOr(file.pluginUrl),
    publicBaseUrl: Option.map(Option.fromNullOr(publicBaseUrl), Str.replace(/\/$/u, "")),
    projects: Arr.map(file.projects ?? [], (project) => ({
      key: project.key,
      label: project.label,
    })),
    render: {
      fontFile: Option.fromNullishOr(file.render?.fontFile).pipe(
        Option.filter(Str.isNonEmpty),
        Option.map(expandHome),
      ),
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
  projects: [{ key: "example", label: "Example project" }],
  render: { fontFile: null, fontFamily: "monospace" },
};
