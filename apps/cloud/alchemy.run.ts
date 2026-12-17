// Manual on Cloudflare, described with Alchemy (docs/CLOUD.md): one public HTTPS Worker, a D1
// database for Better Auth + user-to-space mapping, a Durable Object per space with its own SQLite,
// a private R2 bucket and a renderer only the spaces can call. It shares the service's code with a
// local Manual and nothing else: not the VPS stack in the repository's root, its state, its data or
// its credentials.

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { Config, Effect, Layer, Option } from "effect";

import {
  BetterAuthSecret,
  DevPublicUrl,
  NonEmptySecret,
  NonNegativeIntEnv,
  optionalConfig,
  PluginUrl,
  PositiveIntEnv,
  PublicUrl,
  WorkerName,
} from "./src/config.ts";
import { GatewayWorker } from "./src/gateway/contract.ts";
import GatewayLive from "./src/gateway/worker.ts";
import RendererLive from "./src/renderer/worker.ts";

const workers = Layer.provide(GatewayLive, RendererLive);

const requireSecret = <A>(schema: Config.Config<A>, name: string, description: string) =>
  Config.option(schema).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.die(`${name} is required for deployment (${description})`),
        onSome: () => Effect.void,
      }),
    ),
  );

const validateDeployConfig = Effect.gen(function* () {
  const alchemy = yield* Effect.serviceOption(AlchemyContext);
  const isDev = Option.exists(alchemy, (ctx) => ctx.dev);

  yield* optionalConfig(WorkerName, "MANUAL_WORKER_NAME");
  yield* optionalConfig(PluginUrl, "MANUAL_PLUGIN_URL");
  yield* optionalConfig(PositiveIntEnv, "MANUAL_MAX_SIGNUPS");
  yield* optionalConfig(PositiveIntEnv, "MANUAL_DCR_RATE_LIMIT");
  yield* optionalConfig(NonNegativeIntEnv, "MANUAL_DCR_CLEANUP_TTL_MS");

  if (isDev) {
    yield* optionalConfig(DevPublicUrl, "MANUAL_PUBLIC_URL");

    return;
  }

  const publicUrl = yield* optionalConfig(PublicUrl, "MANUAL_PUBLIC_URL");

  if (Option.isNone(publicUrl)) {
    return yield* Effect.die(
      "MANUAL_PUBLIC_URL is required for deployment (canonical https:// origin)",
    );
  }

  yield* requireSecret(
    Config.schema(BetterAuthSecret, "BETTER_AUTH_SECRET"),
    "BETTER_AUTH_SECRET",
    "at least 32 characters",
  );
  yield* requireSecret(
    Config.schema(NonEmptySecret, "GOOGLE_CLIENT_ID"),
    "GOOGLE_CLIENT_ID",
    "Google OAuth client ID",
  );
  yield* requireSecret(
    Config.schema(NonEmptySecret, "GOOGLE_CLIENT_SECRET"),
    "GOOGLE_CLIENT_SECRET",
    "Google OAuth client secret",
  );
});

export default Alchemy.Stack(
  "ManualCloud",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    yield* validateDeployConfig;

    // Deleting the Worker deletes its Durable Objects: every note and document of every space.
    const services = yield* Layer.build(workers);

    const gateway = yield* GatewayWorker.pipe(
      Alchemy.RemovalPolicy.protect(),
      Effect.provideContext(services),
    );

    return { url: gateway.url };
  }),
);
