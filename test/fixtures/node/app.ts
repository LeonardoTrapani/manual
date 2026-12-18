import type { AddressInfo } from "node:net";
import { Effect, Layer, ManagedRuntime, Option } from "effect";
import * as Str from "effect/String";

import { ServiceLayer } from "../../../src/api/layer.ts";
import { Blobs } from "../../../src/core/blobs.ts";
import { ManualConfig, type ServiceConfig } from "../../../src/core/config.ts";
import { Database } from "../../../src/core/sql.ts";
import { Repository } from "../../../src/core/store.ts";
import { FileLinkRouter } from "../../../src/files/links.ts";
import { ReviewPdfOptions } from "../../../src/files/reviewPdf.ts";
import { nodeDatabaseLayer } from "../sqlite.ts";
import { nodeServer, NodeRequests } from "./http.ts";
import { WebhookEvents } from "../../../src/mcp/events.ts";
import { PdfReadDeadline } from "../../../src/mcp/pageReader.ts";
import { PdfPageRenderer } from "../../../src/render/pdfPages.ts";
import { SetupEnvironment } from "../../../src/onboarding/mcp.ts";
import { pdfiumPagesLayer } from "./pdfium.ts";
import { resvgRasterizerLayer, type RenderConfig } from "./resvg.ts";

// The portable core, the MCP endpoint and the HTTP handler over node:sqlite, node:http and resvg,
// in the test process: what the tests, the plugin's end-to-end tests and the simulator drive.
// Manual runs on Cloudflare (apps/cloud); this is not a server to deploy.

/** What the core runs on, and what only this composition needs. */
export interface AppConfig extends ServiceConfig {
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  readonly pluginUrl: Option.Option<string>;
  readonly render: RenderConfig;
  /** Another PDF engine than PDFium, and a shorter budget per manual_read_pages call. */
  readonly readPages?: {
    readonly renderer?: Layer.Layer<PdfPageRenderer>;
    readonly deadlineMillis?: number;
  };
}

/** A configuration on a free loopback port, with no public URL or plugin link unless given. */
export const appConfig = (
  config: Pick<AppConfig, "dataDir"> & Partial<Omit<AppConfig, "dataDir">>,
): AppConfig => ({
  port: 0,
  host: "127.0.0.1",
  publicBaseUrl: Option.none(),
  pluginUrl: Option.none(),
  projects: [],
  render: { fontFile: Option.none(), fontFamily: "monospace" },
  ...config,
});

/** Builds the service (its database included) and returns it, not yet listening. */
export const nodeApp = (config: AppConfig) => {
  const platform = Layer.mergeAll(
    Layer.succeed(ManualConfig, { publicBaseUrl: config.publicBaseUrl, projects: config.projects }),
    nodeDatabaseLayer(config.dataDir),
    Blobs.inlineLayer,
    FileLinkRouter.localLayer,
    // Measuring is CPU-bound on one thread, so preparing one plan at a time avoids slowing both.
    Layer.succeed(ReviewPdfOptions, { maxConcurrentMeasurements: 1 }),
    SetupEnvironment.localLayer(config),
    WebhookEvents.disabledLayer,
    Layer.succeed(
      PdfReadDeadline,
      config.readPages?.deadlineMillis ?? PdfReadDeadline.defaultValue(),
    ),
  );

  const layer = NodeRequests.layer.pipe(
    Layer.provideMerge(ServiceLayer),
    Layer.provideMerge(
      Layer.mergeAll(
        resvgRasterizerLayer(config.render),
        config.readPages?.renderer ?? pdfiumPagesLayer,
      ),
    ),
    Layer.provideMerge(platform),
  );

  const runtime = ManagedRuntime.make(layer);

  return runtime.runPromise(
    Effect.gen(function* () {
      const db = yield* Database;
      const store = yield* Repository;
      const server = nodeServer((yield* NodeRequests).listener);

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

      return { config, db, store, server, listen, close };
    }),
  );
};

export type App = Awaited<ReturnType<typeof nodeApp>>;
