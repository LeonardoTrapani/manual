import type { AddressInfo } from "node:net";
import { Effect, Layer, ManagedRuntime } from "effect";
import * as Str from "effect/String";

import { ServiceLayer } from "./api/layer.ts";
import { serviceConfig, type AppConfig } from "./config.ts";
import { Blobs } from "./core/blobs.ts";
import { ManualConfig } from "./core/config.ts";
import { Database } from "./core/db.ts";
import { Repository } from "./core/store.ts";
import { FileLinkRouter } from "./files/links.ts";
import { ReviewPdfOptions } from "./files/reviewPdf.ts";
import { nodeDatabaseLayer } from "./db.ts";
import { nodeServer, NodeRequests } from "./http.ts";
import { WebhookEvents } from "./mcp/events.ts";
import { SetupEnvironment } from "./onboarding/mcp.ts";
import { resvgRasterizerLayer } from "./render/resvg.ts";

// The Node composition root: the portable core, the MCP endpoint and the HTTP handler over
// node:sqlite, node:http and resvg.

export const makeApp = (config: AppConfig) => {
  const platform = Layer.mergeAll(
    Layer.succeed(ManualConfig, serviceConfig(config)),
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
  );

  const runtime = ManagedRuntime.make(layer);

  const parts = runtime.runSync(
    Effect.gen(function* () {
      return {
        db: yield* Database,
        store: yield* Repository,
        requests: yield* NodeRequests,
      };
    }),
  );

  const server = nodeServer(parts.requests.listener);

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

  const listen = () => runtime.runPromise(listening);

  const closing = Effect.callback<void>((resume) => {
    server.close(() => resume(Effect.void));
    server.closeAllConnections();
  });

  /** Stops accepting requests, then releases the service, the database last. */
  const close = () => runtime.runPromise(closing).then(() => runtime.dispose());

  return { config, db: parts.db, store: parts.store, server, listen, close };
};

export type App = ReturnType<typeof makeApp>;
