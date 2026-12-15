import type { AddressInfo } from "node:net";
import { Layer, ManagedRuntime } from "effect";
import { AgentHostService, makeAgentHost, type AgentHost } from "./agentHost.ts";
import type { AppConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { makeDispatcher } from "./dispatcher.ts";
import { makeHttpServer } from "./http.ts";
import { ConfigService, DispatcherService, StoreService } from "./services.ts";
import { makeStore } from "./store.ts";

export interface AppOptions {
  /** Override the host adapter (tests inject a fake). */
  readonly host?: AgentHost;
}

export const makeApp = (config: AppConfig, options: AppOptions = {}) => {
  const db = openDb(config.dataDir);
  const store = makeStore(db, config);
  const host = options.host ?? makeAgentHost(config.agentHost);
  const timeoutMs = config.agentHost.kind === "t3" ? config.agentHost.timeoutMs : 0;

  const dispatcher = makeDispatcher(store, host, {
    intervalMs: config.dispatchIntervalMs,
    // One host write is initialize + tools/list + the call, each bounded by timeoutMs.
    staleDispatchMs: 3 * timeoutMs + 30_000,
  });

  const layer = Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(StoreService, store),
    Layer.succeed(DispatcherService, dispatcher),
    Layer.succeed(AgentHostService, host),
  );

  const runtime = ManagedRuntime.make(layer);
  const server = makeHttpServer(runtime);

  const listen = () =>
    new Promise<{ url: string; port: number }>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => {
        const { port } = server.address() as AddressInfo;
        const host = config.host.includes(":") ? `[${config.host}]` : config.host;
        dispatcher.start();
        resolve({ url: `http://${host}:${port}`, port });
      });
    });

  const close = async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await dispatcher.stop();
    await runtime.dispose();
    db.close();
  };

  return { config, db, store, host, dispatcher, server, listen, close };
};

export type App = ReturnType<typeof makeApp>;
