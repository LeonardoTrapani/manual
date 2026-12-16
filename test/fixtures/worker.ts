import assert from "node:assert/strict";
import { Effect, Layer, ManagedRuntime, Option, Schema } from "effect";
import { ManualApi } from "../../src/api/handler.ts";
import { ServiceLayer } from "../../src/api/layer.ts";
import { BlobStore } from "../../src/cloudflare/blobStore.ts";
import { durableObjectDatabaseLayer } from "../../src/cloudflare/durableObjectSql.ts";
import { R2Blobs } from "../../src/cloudflare/r2Blobs.ts";
import { ManualConfig, type ServiceConfig } from "../../src/core/config.ts";
import { DispatchSettings } from "../../src/core/dispatcher.ts";
import { NoHost, ThreadBinder, ThreadWaker } from "../../src/core/host.ts";
import { jsonText } from "../../src/core/json.ts";
import { Repository } from "../../src/core/store.ts";
import { FileLinkRouter } from "../../src/files/links.ts";
import { WebhookEvents, type WebhookEventsOptions } from "../../src/mcp/events.ts";
import { SetupEnvironment } from "../../src/onboarding/mcp.ts";
import { Rasterizer } from "../../src/render/rasterizer.ts";
import { layoutSection } from "../../src/render/render.ts";
import { durableObjectStorage, pngOfSize } from "./memory.ts";
import { memoryAlarm, memoryBucket } from "./r2.ts";

// Manual as a Worker composes it, without workerd: the portable handler, Durable-Object-shaped
// storage and an R2-shaped bucket, driven with Web Requests.

export const ORIGIN = "https://manual.example";

const config: ServiceConfig & { readonly pluginUrl: Option.Option<string> } = {
  publicBaseUrl: Option.some(ORIGIN),
  pluginUrl: Option.none(),
  projects: [{ key: "locus", label: "Locus", hostProject: Option.none() }],
};

/** Another rasterizer than resvg: the portable layout, "drawn" as a blank PNG of its height. */
const BlankRasterizer = Layer.succeed(Rasterizer, {
  sectionPng: (input) =>
    Effect.sync(() => {
      const bytes = pngOfSize(64);
      const { height, svg } = layoutSection(input, "monospace");

      assert.match(svg, /data:image\/png;base64,iVBORw0KGgo/u);
      new DataView(bytes.buffer).setUint32(20, height);

      return bytes;
    }),
  sectionLayout: (input) => layoutSection(input, "monospace"),
});

/**
 * The bindings of one Durable Object: its SQLite and alarm, and the bucket it shares. `settings`
 * replaces parts of its configuration; another host over the same `storage` is a later start of it.
 */
export const workerHost = (
  events?: Omit<WebhookEventsOptions, "alarm">,
  settings: Partial<typeof config> = {},
) => ({
  storage: durableObjectStorage(),
  bucket: memoryBucket(),
  alarm: memoryAlarm(),
  events,
  config: { ...config, ...settings },
});

type WorkerHost = ReturnType<typeof workerHost>;

/** The service as a Worker composes it: storage binding and configuration in, no T3 anywhere. */
const workerLayer = (host: WorkerHost) => {
  const platform = Layer.mergeAll(
    Layer.succeed(ManualConfig, host.config),
    Layer.succeed(DispatchSettings, { intervalMs: 0, staleDispatchMs: 30_000 }),
    Layer.succeed(ThreadWaker, NoHost),
    Layer.succeed(ThreadBinder, NoHost),
    FileLinkRouter.localLayer,
    SetupEnvironment.localLayer(host.config),
  );

  const blobs = R2Blobs.blobsLayer({ prefix: "spaces/TEST/blobs/", alarm: host.alarm }).pipe(
    Layer.provide(BlobStore.layer(host.bucket.binding)),
    Layer.provideMerge(durableObjectDatabaseLayer(host.storage)),
  );

  const events =
    host.events === undefined
      ? WebhookEvents.disabledLayer
      : WebhookEvents.layer({ ...host.events, alarm: host.alarm }).pipe(Layer.provide(blobs));

  return ServiceLayer.pipe(
    Layer.provideMerge(BlankRasterizer),
    Layer.provideMerge(Layer.mergeAll(platform, blobs, events)),
  );
};

type WorkerServices = Layer.Success<ReturnType<typeof workerLayer>>;

/** Runs `program` on a fresh Worker-shaped service, then releases it: the test's entry point. */
export const inWorker = <A, E>(
  program: Effect.Effect<A, E, WorkerServices>,
  host: WorkerHost = workerHost(),
) => {
  const runtime = ManagedRuntime.make(workerLayer(host));

  return runtime.runPromise(program).finally(() => runtime.dispose());
};

export const send = (path: string, init: RequestInit) =>
  Effect.flatMap(ManualApi, (api) => api.handle(new Request(`${ORIGIN}${path}`, init)));

export const bodyOf = <S extends Schema.Top & Schema.Decoder<unknown>>(
  response: Response,
  schema: S,
) =>
  Effect.flatMap(
    Effect.promise(() => response.json()),
    Schema.decodeUnknownEffect(schema),
  );

export const Failure = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

interface UploadOptions {
  readonly page?: Uint8Array;
  readonly projectKey?: string;
}

export const upload = (
  token: string,
  clientId: string,
  image: Uint8Array,
  { page, projectKey = "locus" }: UploadOptions = {},
) =>
  Effect.gen(function* () {
    const form = new FormData();

    const meta = yield* jsonText({
      clientId,
      kind: "page",
      target: { pageKey: `pk_${clientId}`, projectKey },
      page: { fileKind: "NOTE", page: 0 },
    });

    form.set("meta", meta);
    form.set("image", new Blob([image], { type: "image/png" }), "lasso.png");

    if (page !== undefined) form.set("page", new Blob([page], { type: "image/png" }), "page.png");

    return yield* send("/v1/device/prompts", {
      method: "POST",
      headers: bearer(token),
      body: form,
    });
  });

export const rpc = (token: string, name: string, args: Readonly<Record<string, Schema.Json>>) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });

    return yield* send("/mcp", {
      method: "POST",
      headers: { ...bearer(token), "content-type": "application/json", origin: ORIGIN },
      body,
    });
  });

/** Pairs a tablet and creates an agent token, both over the portable surface. */
export const credentials = Effect.gen(function* () {
  const store = yield* Repository;
  const { code } = store.createPairingCode();
  const body = yield* jsonText({ code, deviceName: "Nomad" });
  const response = yield* send("/v1/pair", { method: "POST", body });
  const paired = yield* bodyOf(response, Schema.Struct({ token: Schema.String }));

  return { device: paired.token, agent: store.createAgentToken("worker-agent").token };
});
