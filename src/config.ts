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
  /**
   * T3 project id (`t3_project_list`). Only ever read from this file; the only project Manual
   * launches threads in. Omitted: no thread wakes for the project, MCP clients poll its notes.
   */
  t3Project: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).pipe(
    Schema.optional,
  ),
});

const T3Host = Schema.Struct({
  kind: Schema.Literal("t3"),
  /** T3 Code MCP endpoint (Settings → Sharing & access → MCP URL): https, or http on localhost. */
  url: Schema.String,
  timeoutMs: Schema.optional(Schema.Number),
});

const NoHost = Schema.Struct({ kind: Schema.Literal("none") });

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
  agentHost: Schema.optional(Schema.Union([T3Host, NoHost])),
  dispatch: Schema.optional(
    Schema.Struct({
      intervalMs: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
  ),
  render: Schema.optional(
    Schema.Struct({
      fontFile: Schema.optional(Schema.NullOr(Schema.String)),
      fontFamily: Schema.optional(Schema.String),
    }),
  ),
});

export type AgentHostConfig =
  | {
      readonly kind: "t3";
      /** Normalized MCP endpoint URL. */
      readonly url: string;
      readonly timeoutMs: number;
      /** OAuth credentials of `manual t3-login` (mode 0600, bound to `url`). */
      readonly credentialsFile: string;
    }
  | { readonly kind: "none" };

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
  readonly agentHost: AgentHostConfig;
  /** 0 disables the background dispatch loop (tests drive it explicitly). */
  readonly dispatchIntervalMs: number;
  readonly render: RenderConfig;
}

/** The part of the configuration the core may see: no path, endpoint or credentials file. */
export const serviceConfig = (config: AppConfig): ServiceConfig => ({
  publicBaseUrl: config.publicBaseUrl,
  projects: config.projects,
});

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

const LOOPBACK_URL_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * The T3 MCP endpoint: https, or plain http only on a loopback host (T3's own
 * OAuth rule; a LAN/Tailscale http address cannot complete OAuth). No
 * credentials, query or fragment in the URL.
 */
const normalizeT3Url = (raw: string): string => {
  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid config: agentHost.url is not a URL`);
  }

  const ok =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_URL_HOSTS.has(url.hostname));

  if (!ok)
    throw new Error(
      "Invalid config: agentHost.url must be https://…, or http:// on localhost, 127.0.0.1 or [::1]",
    );

  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    raw.includes("#") ||
    raw.includes("?")
  ) {
    throw new Error(
      "Invalid config: agentHost.url must not contain credentials, a query or a fragment",
    );
  }

  return url.href.replace(/\/+$/, "");
};

export const defaultConfigPath = (): string =>
  process.env.MANUAL_CONFIG ?? join(homedir(), ".config", "manual", "config.json");

export const expandHome = (p: string): string =>
  p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;

export const resolveConfig = (raw: unknown, baseDir = process.cwd()): AppConfig => {
  const rawHost = (raw as { agentHost?: Record<string, unknown> } | null)?.agentHost;

  if (rawHost && typeof rawHost === "object" && ("command" in rawHost || "baseDir" in rawHost)) {
    throw new Error(
      "Invalid config: agentHost.command/baseDir (the `t3` CLI adapter) were removed. Set agentHost.url to the T3 MCP URL and run `manual t3-login` (see README).",
    );
  }

  let file: typeof ConfigFile.Type;

  try {
    file = Schema.decodeUnknownSync(ConfigFile)(raw);
  } catch (e) {
    throw new Error(`Invalid config: ${String(e)}`);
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
  const timeoutMs = file.agentHost?.kind === "t3" ? (file.agentHost.timeoutMs ?? 60_000) : 0;

  if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
    throw new Error("Invalid config: agentHost.timeoutMs");

  const agentHost: AgentHostConfig =
    file.agentHost?.kind === "t3"
      ? {
          kind: "t3",
          url: normalizeT3Url(file.agentHost.url),
          timeoutMs,
          credentialsFile: join(dataDir, "t3-oauth.json"),
        }
      : { kind: "none" };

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
      hostProject: Option.fromUndefinedOr(project.t3Project),
    })),
    agentHost,
    dispatchIntervalMs: file.dispatch?.intervalMs ?? 15_000,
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
  projects: [
    {
      key: "example",
      label: "Example project",
      t3Project: "<T3 project id from `manual t3-check`>",
    },
  ],
  agentHost: { kind: "t3", url: "http://localhost:3773/mcp", timeoutMs: 60000 },
  dispatch: { intervalMs: 15000 },
  render: { fontFile: null, fontFamily: "monospace" },
};
