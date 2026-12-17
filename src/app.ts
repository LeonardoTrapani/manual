import type { AddressInfo } from "node:net";
import { Effect, Layer, ManagedRuntime, Option } from "effect";
import * as Str from "effect/String";

import { ServiceLayer } from "./api/layer.ts";
import { serviceConfig, type AppConfig } from "./config.ts";
import { Blobs } from "./core/blobs.ts";
import { ManualConfig } from "./core/config.ts";
import { Database } from "./core/db.ts";
import { DispatchSettings, Dispatcher } from "./core/dispatcher.ts";
import { Repository } from "./core/store.ts";
import { FileLinkRouter } from "./files/links.ts";
import { ReviewPdfOptions } from "./files/reviewPdf.ts";
import { nodeDatabaseLayer } from "./db.ts";
import { nodeServer, NodeRequests } from "./http.ts";
import { WebhookEvents } from "./mcp/events.ts";
import { SetupEnvironment } from "./onboarding/mcp.ts";
import { resvgRasterizerLayer } from "./render/resvg.ts";
import { agentHostLayer, agentHostFor, type AgentHost } from "./t3/host.ts";

// The Node composition root: the portable core, the MCP endpoint and the HTTP handler over
// node:sqlite, node:http and resvg, with the configured agent host (T3, none, or a test fake).

export interface AppOptions {
  /** Override the host adapter (tests inject a fake). */
  readonly host?: AgentHost;
}

const settingsOf = (config: AppConfig) => {
  const timeoutMs = config.agentHost.kind === "t3" ? config.agentHost.timeoutMs : 0;

  return {
    intervalMs: config.dispatchIntervalMs,
    // One host write is initialize + tools/list + the call, each bounded by timeoutMs.
    staleDispatchMs: 3 * timeoutMs + 30_000,
  };
};

export const makeApp = (config: AppConfig, options: AppOptions = {}) => {
  const host = options.host ?? agentHostFor(config.agentHost);

  const platform = Layer.mergeAll(
    Layer.succeed(ManualConfig, serviceConfig(config)),
    Layer.succeed(DispatchSettings, settingsOf(config)),
    nodeDatabaseLayer(config.dataDir),
    Blobs.inlineLayer,
    FileLinkRouter.localLayer,
    // Measuring is CPU-bound on one thread, so preparing one plan at a time avoids slowing both.
    Layer.succeed(ReviewPdfOptions, { maxConcurrentMeasurements: 1 }),
    SetupEnvironment.localLayer(config),
    WebhookEvents.disabledLayer,
  );

  const layer = NodeRequests.layer.pipe(
    Layer.provideMerge(ServiceLayer),
    Layer.provideMerge(resvgRasterizerLayer(config.render)),
    Layer.provideMerge(platform),
    Layer.provide(agentHostLayer(host)),
  );

  const runtime = ManagedRuntime.make(layer);

  const parts = runtime.runSync(
    Effect.gen(function* () {
      return {
        db: yield* Database,
        store: yield* Repository,
        engine: yield* Dispatcher,
        requests: yield* NodeRequests,
      };
    }),
  );

  const server = nodeServer(parts.requests.listener);

  const dispatcher = {
    /** One pass; `staleDispatchMs: 0` reconciles every interrupted write now. */
    runOnce: (pass: { readonly staleDispatchMs?: number } = {}) =>
      runtime.runPromise(parts.engine.runOnce(Option.fromUndefinedOr(pass.staleDispatchMs))),
  };

  const listening = Effect.callback<{ readonly url: string; readonly port: number }, Error>(
    (resume) => {
      server.once("error", (cause: Error) => resume(Effect.fail(cause)));

      server.listen(config.port, config.host, () => {
        // SAFETY: a server listening on a host and port reports an AddressInfo, never a pipe name.
        const { port } = server.address() as AddressInfo;
        const name = Str.includes(":")(config.host) ? `[${config.host}]` : config.host;

        resume(Effect.succeed({ url: `http://${name}:${port}`, port }));
      });
    },
  );

  const listen = () => runtime.runPromise(Effect.tap(listening, () => parts.engine.start));

  const closing = Effect.callback<void>((resume) => {
    server.close(() => resume(Effect.void));
    server.closeAllConnections();
  });

  /** Stops accepting requests, then releases the service: dispatcher first, database last. */
  const close = () => runtime.runPromise(closing).then(() => runtime.dispose());

  return { config, db: parts.db, store: parts.store, host, dispatcher, server, listen, close };
};

export type App = ReturnType<typeof makeApp>;
