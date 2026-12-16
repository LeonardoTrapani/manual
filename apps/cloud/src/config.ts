// Deployment variables for Manual Cloud (docs/CLOUD.md): validated at deploy and startup so a bad
// origin, Worker name or plugin link stops early instead of issuing broken OAuth metadata or passkeys.

import { Config, Context, Effect, Layer, Option, Schema } from "effect";
import * as Str from "effect/String";
import { AppError } from "manual/src/core/errors.ts";

/** Where `alchemy dev` serves the Worker. Cloudflare never routes a request for these names. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);

const isLoopbackHostname = (hostname: string) =>
  LOOPBACK_HOSTS.has(hostname) || hostname === "[::1]" || Str.endsWith(".localhost")(hostname);

const isCanonicalOrigin = (raw: string, url: URL) =>
  url.username === "" &&
  url.password === "" &&
  url.pathname === "/" &&
  url.search === "" &&
  url.hash === "" &&
  url.origin === raw;

const parseOrigin = (raw: string): Option.Option<URL> => {
  if (!URL.canParse(raw)) return Option.none();

  const url = new URL(raw);

  return isCanonicalOrigin(raw, url) ? Option.some(url) : Option.none();
};

/** Production public origin: canonical https:// origin, never loopback, no trailing slash or path. */
export const PublicUrl = Schema.Trim.check(
  Schema.makeFilter(
    (raw: string) =>
      Option.exists(
        parseOrigin(raw),
        (url) => url.protocol === "https:" && !isLoopbackHostname(url.hostname),
      ),
    {
      message:
        "MANUAL_PUBLIC_URL must be a canonical https:// origin without path, query, credentials or trailing slash",
    },
  ),
);

/** Development public origin: production https:// origin, or loopback http:// under `alchemy dev`. */
export const DevPublicUrl = Schema.Trim.check(
  Schema.makeFilter(
    (raw: string) =>
      Option.exists(
        parseOrigin(raw),
        (url) =>
          (url.protocol === "https:" && !isLoopbackHostname(url.hostname)) ||
          (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)),
      ),
    {
      message:
        "MANUAL_PUBLIC_URL must be a canonical https:// origin (or http://localhost / http://127.0.0.1 under alchemy dev)",
    },
  ),
);

/** Optional stable Cloudflare Worker script name (e.g. `manual` -> `https://manual.<account>.workers.dev`). */
export const WorkerName = Schema.Trim.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,52}[a-z0-9])?$/u),
);

/** Optional https:// link to Manual.snplg for onboarding and workspace pages. */
export const PluginUrl = Schema.Trim.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter(
    (raw: string) => {
      if (!URL.canParse(raw)) return false;

      const url = new URL(raw);

      return (
        url.protocol === "https:" && url.username === "" && url.password === "" && url.hash === ""
      );
    },
    { message: "MANUAL_PLUGIN_URL must be an https:// URL without credentials or fragment" },
  ),
);

/** Reads an optional environment variable, treating an empty string as absent. */
export const optionalConfig = <S extends Schema.Top & Schema.Decoder<string, never>>(
  schema: S,
  name: string,
) =>
  Config.option(Config.String(name)).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<S["Type"]>()),
        onSome: (raw) =>
          Str.trim(raw) === ""
            ? Effect.succeed(Option.none<S["Type"]>())
            : Schema.decodeEffect(schema)(raw).pipe(
                Effect.mapBoth({
                  onSuccess: Option.some,
                  onFailure: (cause) => new Config.ConfigError(cause),
                }),
              ),
      }),
    ),
  );

export interface PublicOriginInfo {
  readonly origin: string;
  readonly rpId: string;
  readonly isLoopback: boolean;
  readonly resourceUrl: string;
  readonly resourceMetadataUrl: string;
  readonly pluginUrl: Option.Option<string>;
}

const isLoopbackUrl = (raw: string): Option.Option<string> => {
  if (!URL.canParse(raw)) return Option.none();

  const url = new URL(raw);

  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)
    ? Option.some(url.origin)
    : Option.none();
};

const originInfoOf = (origin: string, pluginUrl: Option.Option<string>): PublicOriginInfo => {
  const url = new URL(origin);

  return {
    origin: url.origin,
    rpId: url.hostname,
    isLoopback: url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname),
    resourceUrl: `${url.origin}/mcp`,
    resourceMetadataUrl: `${url.origin}/.well-known/oauth-protected-resource/mcp`,
    pluginUrl,
  };
};

const misconfigured = (message: string) =>
  new AppError({ status: 500, code: "misconfigured_public_url", message });

/**
 * Runtime public origin and links for the Gateway.
 *
 * Production deploys require `MANUAL_PUBLIC_URL` (canonical `https://`). Under `alchemy dev`,
 * Alchemy injects a loopback `WORKER_URL`, which is the only condition that permits a loopback
 * `MANUAL_PUBLIC_URL` or falls back to that loopback origin when `MANUAL_PUBLIC_URL` is omitted.
 */
export class GatewayConfig extends Context.Service<
  GatewayConfig,
  {
    readonly resolve: (
      workerUrl: Option.Option<string>,
    ) => Effect.Effect<PublicOriginInfo, AppError>;
  }
>()("@manual/cloud/config/GatewayConfig", {
  make: Effect.gen(function* () {
    const rawPublicUrl = yield* optionalConfig(DevPublicUrl, "MANUAL_PUBLIC_URL");
    const pluginUrl = yield* optionalConfig(PluginUrl, "MANUAL_PLUGIN_URL");

    const resolve = Effect.fn("GatewayConfig.resolve")(function* (
      workerUrl: Option.Option<string>,
    ) {
      const loopbackFallback = Option.flatMap(workerUrl, isLoopbackUrl);
      const allowLoopback = Option.isSome(loopbackFallback);

      if (Option.isSome(rawPublicUrl)) {
        const schema = allowLoopback ? DevPublicUrl : PublicUrl;
        const decoded = Schema.decodeOption(schema)(rawPublicUrl.value);

        if (Option.isNone(decoded)) {
          return yield* misconfigured(
            "MANUAL_PUBLIC_URL must be a canonical https:// origin in production",
          );
        }

        return originInfoOf(decoded.value, pluginUrl);
      }

      if (Option.isSome(loopbackFallback)) {
        return originInfoOf(loopbackFallback.value, pluginUrl);
      }

      return yield* misconfigured("MANUAL_PUBLIC_URL is required");
    });

    return { resolve };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
