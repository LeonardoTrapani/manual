import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Resvg } from "@resvg/resvg-js";
import { Deferred, Effect, Fiber, FileSystem, Layer, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { ManualApi } from "../src/api/handler.ts";
import { ServiceLayer } from "../src/api/layer.ts";
import { Blobs } from "../src/core/blobs.ts";
import { ManualConfig } from "../src/core/config.ts";
import { DispatchSettings } from "../src/core/dispatcher.ts";
import { NoHost, ThreadBinder, ThreadWaker } from "../src/core/host.ts";
import { Repository } from "../src/core/store.ts";
import { nodeDatabaseLayer } from "../src/db.ts";
import { FileLinkRouter } from "../src/files/links.ts";
import { ReviewPdf } from "../src/files/reviewPdf.ts";
import { WebhookEvents } from "../src/mcp/events.ts";
import { SetupEnvironment } from "../src/onboarding/mcp.ts";
import { Rasterizer } from "../src/render/rasterizer.ts";

/**
 * S4 (Opus R2-5): review PDF metadata measurement runs single-flight per (documentId, revision) and
 * finishes + records even after a requesting client disconnects, so subsequent taps join the in-flight
 * work or hit the recorded file immediately. Streaming PDF bytes still stops immediately on cancel.
 */

const SECTIONS = 24;

const sectionPng = new Resvg(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1404" height="1872"><rect width="1404" height="1872" fill="#fff"/></svg>`,
)
  .render()
  .asPng();

interface Probe {
  readonly started: () => number;
  readonly completed: () => number;
  readonly interrupted: () => number;
  readonly atSection: (n: number) => Effect.Effect<void>;
}

const makeHarness = (delayMs: number) => {
  let started = 0;
  let completed = 0;
  let interrupted = 0;
  const gates = new Map<number, Deferred.Deferred<void>>();

  const gateFor = (n: number) => {
    const existing = gates.get(n);

    if (existing !== undefined) return existing;

    const created = Deferred.makeUnsafe<void>();

    gates.set(n, created);

    return created;
  };

  const database = Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-review-s4-" });

      return nodeDatabaseLayer(dir);
    }),
  );

  const platform = Layer.mergeAll(
    database,
    Layer.succeed(ManualConfig, {
      publicBaseUrl: Option.none(),
      projects: [{ key: "locus", label: "Locus", hostProject: Option.none() }],
    }),
    Layer.succeed(DispatchSettings, { intervalMs: 0, staleDispatchMs: 0 }),
    Layer.succeed(ThreadWaker, NoHost),
    Layer.succeed(ThreadBinder, NoHost),
    FileLinkRouter.localLayer,
    SetupEnvironment.localLayer({ publicBaseUrl: Option.none(), pluginUrl: Option.none() }),
    WebhookEvents.disabledLayer,
    Blobs.inlineLayer,
    Layer.succeed(Rasterizer, {
      sectionPng: () =>
        Effect.gen(function* () {
          started += 1;
          const current = started;
          const gate = gates.get(current);

          if (gate !== undefined) yield* Deferred.succeed(gate, undefined);

          yield* Effect.sleep(`${delayMs} millis`);
          completed += 1;

          return sectionPng;
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted += 1;
            }),
          ),
        ),
    }),
  ).pipe(Layer.provide(NodeServices.layer));

  const services = ManualApi.layer.pipe(
    Layer.provideMerge(ServiceLayer),
    Layer.provideMerge(platform),
  );

  const probe: Probe = {
    started: () => started,
    completed: () => completed,
    interrupted: () => interrupted,
    atSection: (n: number) => Deferred.await(gateFor(n)),
  };

  return { services, probe };
};

const publishPlan = (store: (typeof Repository)["Service"]) =>
  store.publish({
    binding: { projectKey: "locus", threadId: null, agentId: "agent" },
    title: "Single Flight Plan",
    sections: Arr.makeBy(SECTIONS, (index) => ({
      id: `sec-${index + 1}`,
      title: `Section ${index + 1}`,
      body: `Body of section ${index + 1}.`,
    })),
    resolves: [],
    note: null,
  });

describe("review.pdf single-flight measurement and streaming cancellation", () => {
  it("finishes and records review metadata after client abort, and lets a second tap join without restarting", () => {
    const { probe, services } = makeHarness(20);
    const controller = new AbortController();

    return Effect.gen(function* () {
      const store = yield* Repository;
      const api = yield* ManualApi;
      const { code } = store.createPairingCode();
      const paired = store.redeemPairingCode(code, "Nomad");
      const published = publishPlan(store);
      const url = `https://manual.example/v1/device/documents/${published.documentId}/revisions/1/review`;
      const headers = { authorization: `Bearer ${paired.token}` };

      assert.equal(Option.isNone(store.reviews.latestFile(published.documentId, 1)), true);

      // Tap 1 starts measuring, then disconnects while section 2 is rendering.
      const tap1 = yield* Effect.forkChild(
        api.handle(new Request(url, { headers, signal: controller.signal })),
      );

      yield* probe.atSection(2);
      controller.abort();

      const r1 = yield* Fiber.join(tap1);

      assert.equal(r1.status, 499);

      // Tap 2 arrives while the single-flight measurement is still running and joins it.
      const r2 = yield* api.handle(new Request(url, { headers }));

      assert.equal(r2.status, 200);
      assert.equal(
        probe.interrupted(),
        0,
        "client abort must not interrupt background measurement",
      );
      assert.equal(
        probe.started(),
        SECTIONS,
        `expected single-flight measurement of exactly ${SECTIONS} sections, got ${probe.started()}`,
      );
      assert.equal(
        Option.isSome(store.reviews.latestFile(published.documentId, 1)),
        true,
        "measurement must record review_files even after first client disconnected",
      );

      // Tap 3 hits the recorded file with zero extra renders.
      const r3 = yield* api.handle(new Request(url, { headers }));

      assert.equal(r3.status, 200);
      assert.equal(probe.started(), SECTIONS);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);
  });

  it("runs measurement at most once per (document, revision) across concurrent cold requests", () => {
    const { probe, services } = makeHarness(15);

    return Effect.gen(function* () {
      const store = yield* Repository;
      const api = yield* ManualApi;
      const { code } = store.createPairingCode();
      const paired = store.redeemPairingCode(code, "Nomad");
      const published = publishPlan(store);
      const url = `https://manual.example/v1/device/documents/${published.documentId}/revisions/1/review`;
      const headers = { authorization: `Bearer ${paired.token}` };

      const responses = yield* Effect.all(
        [
          api.handle(new Request(url, { headers })),
          api.handle(new Request(url, { headers })),
          api.handle(new Request(url, { headers })),
        ],
        { concurrency: "unbounded" },
      );

      assert.deepEqual(
        Arr.map(responses, (res) => res.status),
        [200, 200, 200],
      );
      assert.equal(
        probe.started(),
        SECTIONS,
        `expected 3 concurrent requests to rasterize ${SECTIONS} sections once, got ${probe.started()}`,
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);
  });

  it("cancels ReviewPdf.measure directly on fiber interruption (such as service shutdown)", () => {
    const { probe, services } = makeHarness(40);

    return Effect.gen(function* () {
      const store = yield* Repository;
      const reviewPdf = yield* ReviewPdf;
      const published = publishPlan(store);

      const fiber = yield* Effect.forkChild(reviewPdf.measure(published.documentId, 1));

      yield* probe.atSection(2);
      yield* Fiber.interrupt(fiber);
      yield* Effect.sleep("150 millis");

      const afterInterrupt = probe.started();

      assert.ok(
        probe.interrupted() >= 1,
        "expected measure interruption to cancel upstream rasterizer",
      );
      assert.ok(
        afterInterrupt < SECTIONS,
        `expected interrupt before all ${SECTIONS} sections, got ${afterInterrupt}`,
      );

      yield* Effect.sleep("150 millis");
      assert.equal(probe.started(), afterInterrupt, "rendering continued after fiber interrupt");
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);
  });

  it("cancels an active warm-cache review.pdf stream when the reader cancels and runs upstream finalizer", () => {
    const { probe, services } = makeHarness(80);

    return Effect.gen(function* () {
      const store = yield* Repository;
      const api = yield* ManualApi;
      const { code } = store.createPairingCode();
      const paired = store.redeemPairingCode(code, "Nomad");
      const published = publishPlan(store);

      store.reviews.recordFile(published.documentId, 1, {
        sha256: Str.repeat(64)("b"),
        byteLength: 1024,
        pageWidth: 1404,
        pageHeight: 1872,
        pages: Arr.makeBy(SECTIONS, (index) => ({
          page: index,
          sectionId: `sec-${index + 1}`,
          sectionTitle: `Section ${index + 1}`,
          sectionPage: 0,
          sectionPages: 1,
          sourceTop: 0,
          sourceHeight: 1872,
          pageTop: 0,
        })),
      });

      const response = yield* api.handle(
        new Request(
          `https://manual.example/v1/device/documents/${published.documentId}/revisions/1/review.pdf`,
          { headers: { authorization: `Bearer ${paired.token}` } },
        ),
      );

      assert.equal(response.status, 200);
      assert.ok(response.body !== null);

      const reader = response.body.getReader();

      const pumping = Effect.gen(function* () {
        for (;;) {
          const next = yield* Effect.promise(() => reader.read());

          if (next.done) break;
        }
      });

      const pumpFiber = yield* Effect.forkChild(pumping);

      yield* probe.atSection(2);
      yield* Effect.promise(() => reader.cancel("client gone"));
      yield* Fiber.join(pumpFiber);
      yield* Effect.sleep("180 millis");

      const afterCancel = probe.started();

      assert.ok(
        probe.interrupted() >= 1,
        "expected reader.cancel to run the upstream source finalizer and interrupt rendering",
      );
      assert.ok(
        afterCancel < SECTIONS,
        `expected cancel before all ${SECTIONS} sections, got ${afterCancel}`,
      );

      yield* Effect.sleep("180 millis");
      assert.equal(probe.started(), afterCancel, "rendering continued after reader cancel");
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);
  });

  it("proves the warm-cache cancel assertion fails when cancel is swallowed by a no-op wrapper", () => {
    const { probe, services } = makeHarness(80);

    return Effect.gen(function* () {
      const store = yield* Repository;
      const api = yield* ManualApi;
      const { code } = store.createPairingCode();
      const paired = store.redeemPairingCode(code, "Nomad");
      const published = publishPlan(store);

      store.reviews.recordFile(published.documentId, 1, {
        sha256: Str.repeat(64)("c"),
        byteLength: 1024,
        pageWidth: 1404,
        pageHeight: 1872,
        pages: Arr.makeBy(SECTIONS, (index) => ({
          page: index,
          sectionId: `sec-${index + 1}`,
          sectionTitle: `Section ${index + 1}`,
          sectionPage: 0,
          sectionPages: 1,
          sourceTop: 0,
          sourceHeight: 1872,
          pageTop: 0,
        })),
      });

      const response = yield* api.handle(
        new Request(
          `https://manual.example/v1/device/documents/${published.documentId}/revisions/1/review.pdf`,
          { headers: { authorization: `Bearer ${paired.token}` } },
        ),
      );

      assert.ok(response.body !== null);

      const inner = response.body.getReader();

      const brokenWrapper = new ReadableStream<Uint8Array>({
        pull: (controller) =>
          inner.read().then((chunk) => {
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
          }),
        cancel: () => undefined,
      });

      const reader = brokenWrapper.getReader();

      const pumpFiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          for (;;) {
            const next = yield* Effect.promise(() => reader.read());

            if (next.done) break;
          }
        }),
      );

      yield* probe.atSection(2);
      yield* Effect.promise(() => reader.cancel("client gone"));
      yield* Fiber.join(pumpFiber);
      yield* Effect.sleep("120 millis");

      assert.equal(probe.interrupted(), 0);

      yield* Effect.promise(() => inner.cancel("cleanup"));
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);
  });
});
