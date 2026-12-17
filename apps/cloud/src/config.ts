// Deployment variables for Manual Cloud (docs/CLOUD.md): validated at deploy and startup so a bad
// origin, Worker name or plugin link stops early instead of issuing broken OAuth metadata or links.

import { Config, Context, Effect, Layer, Option, Schema } from "effect";
import * as Str from "effect/String";
import { AppError } from "manual/src/core/errors.ts";
import { isLocalOrLoopbackHost, tabletReachableUrl } from "manual/src/onboarding/mcp.ts";

/** Where `alchemy dev` serves the Worker. Cloudflare never routes a request for these names. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);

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

/** Production public origin: canonical https:// origin, never loopback or local, no trailing slash or path. */
export const PublicUrl = Schema.Trim.check(
  Schema.makeFilter(
    (raw: string) =>
      Option.exists(
        parseOrigin(raw),
        (url) => url.protocol === "https:" && !isLocalOrLoopbackHost(url.hostname),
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
          (url.protocol === "https:" && !isLocalOrLoopbackHost(url.hostname)) ||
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
  Schema.makeFilter((raw: string) => Option.isSome(tabletReachableUrl(raw)), {
    message: "MANUAL_PLUGIN_URL must be a non-local https:// URL without credentials or fragment",
  }),
);

/** Better Auth signing secret (at least 32 characters). */
export const BetterAuthSecret = Schema.RedactedFromValue(
  Schema.String.check(Schema.isMinLength(32)),
);

/** Non-empty redacted OAuth client credential. */
export const NonEmptySecret = Schema.RedactedFromValue(Schema.NonEmptyString);

/** Default maximum number of Better Auth sign-ups (synthetic/operator spaces excluded). */
export const DEFAULT_MAX_SIGNUPS = 25;

/** Default dynamic client registrations allowed per client address per minute. */
export const DEFAULT_DCR_RATE_LIMIT = 5;

/**
 * The Cloudflare Rate Limit namespace counting dynamic client registrations. It must be unique
 * among the rate limit bindings of the Cloudflare account.
 */
export const DCR_RATE_LIMIT_NAMESPACE = 7301;

/** Default age before unconsented dynamically registered clients are pruned (24 hours). */
export const DEFAULT_DCR_CLEANUP_TTL_MS = 24 * 60 * 60 * 1000;

/** Rows one auth cleanup run deletes at most, per table. */
export const AUTH_CLEANUP_BATCH = 100;

/** How long a sign-up's reserved slot may wait for its user row before the cleanup frees it. */
export const SIGNUP_SLOT_GRACE_MS = 10 * 60 * 1000;

/**
 * When the Gateway prunes what registration and sign-up leave behind: dynamically registered clients
 * past their TTL with no consent, and sign-up slots whose user row never came. Every 30 minutes, at
 * most `AUTH_CLEANUP_BATCH` rows per table.
 */
export const AUTH_CLEANUP_CRON = "*/30 * * * *";

/** Positive integer read from an env string (e.g. `MANUAL_MAX_SIGNUPS`). */
export const PositiveIntEnv = Schema.FiniteFromString.pipe(
  Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
);

/** Non-negative integer read from an env string (e.g. `MANUAL_DCR_CLEANUP_TTL_MS`). */
export const NonNegativeIntEnv = Schema.FiniteFromString.pipe(
  Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
);

/** Extracts a loopback port from `MANUAL_PUBLIC_URL` when running under `alchemy dev`. */
export const loopbackPortOf = (raw: string): Option.Option<number> => {
  if (!URL.canParse(raw)) return Option.none();

  const url = new URL(raw);

  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.port === "") {
    return Option.none();
  }

  const parsed = Number(url.port);

  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536
    ? Option.some(parsed)
    : Option.none();
};

/** Reads an optional environment variable, treating an empty string as absent. */
export const optionalConfig = <S extends Schema.Top & Schema.Decoder<unknown, never>>(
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
  readonly hostname: string;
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
    hostname: url.hostname,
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
