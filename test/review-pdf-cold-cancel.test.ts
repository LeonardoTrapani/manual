import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Resvg } from "@resvg/resvg-js";
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";
import { makeApp } from "../src/app.ts";
import { resolveConfig } from "../src/config.ts";
import { ManualApi } from "../src/api/handler.ts";
import { ServiceLayer } from "../src/api/layer.ts";
import { Blobs } from "../src/core/blobs.ts";
import { ManualConfig } from "../src/core/config.ts";
import { DispatchSettings } from "../src/core/dispatcher.ts";
import { NoHost, ThreadBinder, ThreadWaker } from "../src/core/host.ts";
import { Repository } from "../src/core/store.ts";
import { nodeDatabaseLayer } from "../src/db.ts";
import { FileLinkRouter } from "../src/files/links.ts";
import { ReviewPdf, ReviewPdfOptions } from "../src/files/reviewPdf.ts";
import { WebhookEvents } from "../src/mcp/events.ts";
import { SetupEnvironment } from "../src/onboarding/mcp.ts";
import { Rasterizer } from "../src/render/rasterizer.ts";
import { layoutSection } from "../src/render/render.ts";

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
  readonly maxActive: () => number;
  readonly startedFor: (documentId: string) => number;
  readonly atSection: (n: number) => Effect.Effect<void>;
}

const makeHarness = (delayMs: number, maxConcurrentMeasurements?: number) => {
  let started = 0;
  let completed = 0;
  let interrupted = 0;
  let active = 0;
  let maxActive = 0;
  const startedByDoc = new Map<string, number>();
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
    maxConcurrentMeasurements === undefined
      ? Layer.empty
      : Layer.succeed(ReviewPdfOptions, { maxConcurrentMeasurements }),
    Layer.succeed(Rasterizer, {
      sectionPng: (input) =>
        Effect.gen(function* () {
          started += 1;
          active += 1;
          maxActive = Math.max(maxActive, active);
          startedByDoc.set(input.documentId, (startedByDoc.get(input.documentId) ?? 0) + 1);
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
          Effect.ensuring(
            Effect.sync(() => {
              active -= 1;
            }),
          ),
        ),
      sectionLayout: (input) => layoutSection(input, "monospace"),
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
    maxActive: () => maxActive,
    startedFor: (documentId: string) => startedByDoc.get(documentId) ?? 0,
    atSection: (n: number) => Deferred.await(gateFor(n)),
  };

  return { services, probe };
};

const publishPlan = (
  store: (typeof Repository)["Service"],
  sections = SECTIONS,
  title = "Single Flight Plan",
) =>
  store.publish({
    binding: { projectKey: "locus", threadId: null, agentId: "agent" },
    title,
    sections: Arr.makeBy(sections, (index) => ({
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

  it("defaults to one concurrent measurement across distinct plans while keeping per-(document, revision) single-flight", () => {
    const { probe, services } = makeHarness(40);
    const PLAN_SECTIONS = 6;

    return Effect.gen(function* () {
      const store = yield* Repository;
      const api = yield* ManualApi;
      const { code } = store.createPairingCode();
      const paired = store.redeemPairingCode(code, "Nomad");
      const headers = { authorization: `Bearer ${paired.token}` };

      const planA = publishPlan(store, PLAN_SECTIONS, "Serialized Plan A");
      const planB = publishPlan(store, PLAN_SECTIONS, "Serialized Plan B");
      const urlA = `https://manual.example/v1/device/documents/${planA.documentId}/revisions/1/review`;
      const urlB = `https://manual.example/v1/device/documents/${planB.documentId}/revisions/1/review`;

      const responses = yield* Effect.all(
        [
          api.handle(new Request(urlA, { headers })),
          api.handle(new Request(urlA, { headers })),
          api.handle(new Request(urlB, { headers })),
          api.handle(new Request(urlB, { headers })),
        ],
        { concurrency: "unbounded" },
      );

      assert.deepEqual(
        Arr.map(responses, (res) => res.status),
        [200, 200, 200, 200],
      );
      assert.equal(
        probe.maxActive(),
        1,
        `expected default limit 1 to serialize distinct plans, got ${probe.maxActive()}`,
      );
      assert.equal(
        probe.startedFor(planA.documentId),
        PLAN_SECTIONS,
        "plan A must run once across concurrent callers",
      );
      assert.equal(
        probe.startedFor(planB.documentId),
        PLAN_SECTIONS,
        "plan B must run once across concurrent callers",
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);
  });

  it("honors ReviewPdfOptions.maxConcurrentMeasurements = 2 across distinct plans while keeping per-(document, revision) single-flight", () => {
    const { probe, services } = makeHarness(40, 2);
    const PLAN_SECTIONS = 8;

    return Effect.gen(function* () {
      const store = yield* Repository;
      const api = yield* ManualApi;
      const { code } = store.createPairingCode();
      const paired = store.redeemPairingCode(code, "Nomad");
      const headers = { authorization: `Bearer ${paired.token}` };

      const plan1 = publishPlan(store, PLAN_SECTIONS, "Plan 1");
      const plan2 = publishPlan(store, PLAN_SECTIONS, "Plan 2");
      const plan3 = publishPlan(store, PLAN_SECTIONS, "Plan 3");
      const plans = [plan1, plan2, plan3];

      const requestOf = (documentId: string) =>
        api.handle(
          new Request(
            `https://manual.example/v1/device/documents/${documentId}/revisions/1/review`,
            { headers },
          ),
        );

      // Two concurrent callers for Plan 1 alongside Plan 2 and Plan 3.
      const responses = yield* Effect.all(
        [
          requestOf(plan1.documentId),
          requestOf(plan1.documentId),
          requestOf(plan2.documentId),
          requestOf(plan3.documentId),
        ],
        { concurrency: "unbounded" },
      );

      assert.deepEqual(
        Arr.map(responses, (res) => res.status),
        [200, 200, 200, 200],
      );
      assert.equal(
        probe.maxActive(),
        2,
        `expected configured limit 2 across 3 distinct plans, got ${probe.maxActive()}`,
      );

      for (const plan of plans) {
        assert.equal(
          probe.startedFor(plan.documentId),
          PLAN_SECTIONS,
          `${plan.documentId} must run once across concurrent callers`,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);
  });

  it("wires the Node app (makeApp) to prepare one plan at a time while keeping per-(document, revision) single-flight", () => {
    const ReviewFileBody = Schema.Struct({
      reviewFile: Schema.Struct({
        documentId: Schema.String,
        revision: Schema.Finite,
        sha256: Schema.String,
        pageCount: Schema.Finite,
      }),
    });

    const PLAN_SECTIONS = 6;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const client = yield* HttpClient.HttpClient;
      const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-node-app-w1-" });

      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          makeApp(
            resolveConfig({
              port: 0,
              host: "127.0.0.1",
              dataDir,
              projects: [{ key: "locus", label: "Locus" }],
              agentHost: { kind: "none" },
              dispatch: { intervalMs: 0 },
            }),
          ),
        ),
        (running) => Effect.promise(() => running.close()),
      );

      const { url } = yield* Effect.promise(() => app.listen());
      const { code } = app.store.createPairingCode();
      const paired = app.store.redeemPairingCode(code, "Nomad");

      const planA = publishPlan(app.store, PLAN_SECTIONS, "Node App Plan A");
      const planB = publishPlan(app.store, PLAN_SECTIONS, "Node App Plan B");

      const fetchReview = (documentId: string) =>
        HttpClientRequest.get(`${url}/v1/device/documents/${documentId}/revisions/1/review`).pipe(
          HttpClientRequest.bearerToken(paired.token),
          client.execute,
          Effect.flatMap((res) =>
            Effect.map(
              Effect.flatMap(res.json, Schema.decodeUnknownEffect(ReviewFileBody)),
              (body) => ({ status: res.status, body }),
            ),
          ),
        );

      const [resA1, resA2, resB] = yield* Effect.all(
        [
          fetchReview(planA.documentId),
          fetchReview(planA.documentId),
          fetchReview(planB.documentId),
        ],
        { concurrency: "unbounded" },
      );

      assert.deepEqual([resA1.status, resA2.status, resB.status], [200, 200, 200]);
      assert.equal(resA1.body.reviewFile.sha256, resA2.body.reviewFile.sha256);
      assert.equal(resA1.body.reviewFile.pageCount, PLAN_SECTIONS);
      assert.equal(resB.body.reviewFile.pageCount, PLAN_SECTIONS);

      // With maxConcurrentMeasurements = 1, one plan renders all of its sections before the other starts.
      const renderOrder = app.db.all<{ readonly document_id: string }>(
        "SELECT document_id FROM renders WHERE document_id IN (?, ?) ORDER BY rowid",
        planA.documentId,
        planB.documentId,
      );

      assert.equal(renderOrder.length, PLAN_SECTIONS * 2);

      const { transitions } = Arr.reduce(
        renderOrder,
        { prev: Option.none<string>(), transitions: 0 },
        (acc, row) => ({
          prev: Option.some(row.document_id),
          transitions:
            Option.isSome(acc.prev) && acc.prev.value !== row.document_id
              ? acc.transitions + 1
              : acc.transitions,
        }),
      );

      const renderedDocs = Arr.join(
        Arr.map(renderOrder, (r) => r.document_id),
        ", ",
      );

      assert.equal(
        transitions,
        1,
        `expected Node app to serialize distinct plan measurements without interleaving sections, got ${transitions} transitions (${renderedDocs})`,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
      Effect.runPromise,
    );
  });
});
