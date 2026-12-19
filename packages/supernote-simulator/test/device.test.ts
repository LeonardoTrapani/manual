import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Match,
  Path,
  Option,
  Schema,
  type Scope,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Str from "effect/String";

import { SupernoteDevice } from "../src/device.ts";
import { loadHandwritingFixture } from "../src/fixtures.ts";
import { NetworkController } from "../src/network.ts";
import { createBlankRgba, decodePng, encodePng } from "../src/png.ts";

const platform = Layer.mergeAll(
  NodeServices.layer,
  NodeHttpServer.layerTest,
  FetchHttpClient.layer,
);

type TestEnv = Layer.Success<typeof platform> | Scope.Scope;

const runTest = <A, E>(eff: Effect.Effect<A, E, TestEnv>) =>
  eff.pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise);

function countDarkPixels(pngBytes: Uint8Array): number {
  const img = decodePng(pngBytes);
  let dark = 0;

  for (let i = 0; i < img.data.length; i += 4) {
    if (
      (img.data[i] ?? 255) < 64 &&
      (img.data[i + 1] ?? 255) < 64 &&
      (img.data[i + 2] ?? 255) < 64
    ) {
      dark += 1;
    }
  }

  return dark;
}

const readFileBytes = (filePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.stream(filePath).pipe(
      Stream.runFold(
        (): Array<Uint8Array> => [],
        (acc, chunk) => {
          acc.push(chunk);

          return acc;
        },
      ),
      Effect.map((chunks) => Buffer.concat(chunks)),
    );
  });

const startMiniServer = Effect.gen(function* () {
  const server = yield* HttpServer.HttpServer;
  const committedPaths: Array<string> = [];

  const handler = Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const pathname = Str.startsWith("http")(req.url) ? new URL(req.url).pathname : req.url;

    if (pathname === "/health" || pathname === "/v1/health") {
      return HttpServerResponse.text('{"ok":true}', {
        status: 200,
        contentType: "application/json",
      });
    }

    if (pathname === "/commit") {
      committedPaths.push(pathname);

      return HttpServerResponse.text('{"committed":true}', {
        status: 202,
        contentType: "application/json",
      });
    }

    return HttpServerResponse.text('{"error":{"code":"not_found"}}', {
      status: 404,
      contentType: "application/json",
    });
  });

  yield* server.serve(handler);

  const baseUrl = Match.value(server.address).pipe(
    Match.tags({
      InetAddressV4: (addr) => `http://127.0.0.1:${addr.port}`,
      InetAddressV6: (addr) => `http://127.0.0.1:${addr.port}`,
    }),
    Match.orElse(() => "http://127.0.0.1:0"),
  );

  return { baseUrl, committedPaths };
});

describe("SupernoteDevice simulator core", () => {
  it("draws dark pixels along the pen path in the real plugin's queued review PNG", () =>
    runTest(
      Effect.gen(function* () {
        const device = yield* SupernoteDevice.make();
        device.network.setOffline(true);
        const pdf = yield* device.createDocument("Document/Manual/line.pdf", [{}]);
        device.open(pdf);
        yield* device.writeOn(0, [
          {
            id: "black",
            thickness: 8,
            points: [
              { x: 100, y: 200 },
              { x: 400, y: 200 },
            ],
          },
        ]);
        const sha256 = yield* device.sha256(pdf);
        const { storage } = device;
        const account = { origin: "https://manual.sim.local", deviceId: "nomad" };

        const state = {
          version: 1,
          auth: { ...account, token: "synthetic", deviceName: "Nomad" },
          reviewFiles: {
            [sha256]: {
              ...account,
              sha256,
              localPath: pdf,
              title: "Line",
              pageCount: 1,
              revision: 1,
              latestRevision: 1,
              documentId: "doc_line",
              metaRelPath: "reviews/meta.json",
              fingerprintsRelPath: "reviews/fp.json",
            },
          },
        };

        const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(state);

        yield* Effect.promise(() =>
          storage.writePrivateText(storage.privateRoot, "state/manual-state.json", json),
        );
        yield* device.start();
        yield* device.pressToolbarButton("Send review");
        yield* device.waitForText(/(?:saved|Queued) on this device/u);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = path.join(storage.privateRoot, "outbox");
        const files = yield* fs.readDirectory(dir);
        const file = Arr.findFirst(files, Str.endsWith("_p0.png"));
        assert.ok(Option.isSome(file), device.text());
        const bytes = yield* readFileBytes(path.join(dir, file.value));
        const image = decodePng(bytes);

        for (let x = 110; x <= 390; x += 10) {
          const pixel = 4 * (200 * image.width + x);
          assert.deepEqual(
            [...image.data.slice(pixel, pixel + 4)],
            [0, 0, 0, 255],
            "black at " + x,
          );
        }
      }),
    ));

  it("models legacy unsigned black as a white stroke after getInt saturation", () =>
    runTest(
      Effect.gen(function* () {
        const device = yield* SupernoteDevice.make({ legacyUnsignedInk: true });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { storage } = device;
        const base = path.join(storage.privateRoot, "gray.png");
        yield* fs.makeDirectory(storage.privateRoot, { recursive: true });
        yield* fs.writeFile(base, encodePng(createBlankRgba(200, 100, 150)));

        const composite = yield* Effect.promise(() =>
          storage.compositeDocInkPng(
            base,
            [
              {
                segments: [
                  [
                    [20, 50],
                    [180, 50],
                  ],
                ],
                width: 6,
                color: -16777216,
                alpha: 255,
              },
            ],
            200,
            100,
            storage.privateRoot,
            "capture/legacy.png",
          ),
        );

        const bytes = yield* readFileBytes(composite.path);
        assert.equal(countDarkPixels(bytes), 0);
        const image = decodePng(bytes);
        let white = 0;

        for (let x = 20; x < 180; x++) {
          const pixel = 4 * (50 * image.width + x);

          if (
            (image.data[pixel] ?? 0) >= 250 &&
            (image.data[pixel + 1] ?? 0) >= 250 &&
            (image.data[pixel + 2] ?? 0) >= 250
          )
            white += 1;
        }

        assert.ok(white >= 152, "at least 95% of the stroke path must be white on gray");
      }),
    ));

  it("shows exact local pages without disclosing a digest or uploading on cancel", () =>
    runTest(
      Effect.gen(function* () {
        const device = yield* SupernoteDevice.make();
        const { storage, network } = device;
        network.setOffline(true);
        device.setIntervalsPaused(true);

        const auth = {
          token: "synthetic",
          deviceName: "Nomad",
          origin: "https://manual.sim.local",
          deviceId: "nomad",
        };

        const state = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          version: 1,
          auth,
        });

        yield* Effect.promise(() =>
          storage.writePrivateText(storage.privateRoot, "state/manual-state.json", state),
        );

        const path = yield* device.createDocument("Document/Reading notes.pdf", [
          { size: { width: 1324, height: 1872 } },
          {},
          { size: { width: 1404, height: 993 } },
        ]);

        device.open(path);

        for (const page of [0, 2]) {
          yield* device.writeOn(page, [
            {
              id: String(page),
              points: [
                { x: 120, y: 180 },
                { x: 160, y: 190 },
              ],
            },
          ]);
        }

        yield* device.start();
        yield* device.waitFor(
          () =>
            Arr.some(network.getLog(), (request) =>
              Str.includes("/v1/device/documents?kinds=plan,pdf")(request.url),
            ),
          { label: "startup poll requests plans and PDFs" },
        );
        network.clearLog();
        yield* device.pressToolbarButton("Send review");
        yield* device.waitForText("Pages 1, 3 → My workspace (private)");
        assert.match(device.text(), /Reading notes.pdf/);
        assert.deepEqual(network.getLog(), []);
        yield* device.emitLifeState(2);
        yield* device.waitFor(() => network.getLog().length > 0, { label: "foreground poll" });
        assert.match(device.text(), /Pages 1, 3/);
        network.clearLog();
        yield* device.tap("Cancel");
        assert.deepEqual(network.getLog(), []);

        yield* device.pressToolbarButton("Manual");
        yield* device.waitFor(() => network.getLog().length > 0, { label: "home after cancel" });
        network.clearLog();
        yield* device.pressToolbarButton("Send review");
        yield* device.waitForText("Pages 1, 3 → My workspace (private)");
        yield* device.emitLifeState(3);
        yield* device.pressToolbarButton("Manual");
        yield* device.waitForText("Your documents will appear here.");
        assert.doesNotMatch(device.text(), /Reading notes|Pages 1, 3/);
        yield* device.waitFor(() => network.getLog().length > 0, { label: "home poll" });

        for (const request of network.getLog()) {
          assert.match(request.url, /\/v1\/device\/documents\?kinds=plan,pdf$/u);
        }
      }),
    ));

  it("renders notebooks, pressure strokes, designer HandwritingSheet, and saveCurrentNote flush", () =>
    runTest(
      Effect.gen(function* () {
        const device = yield* SupernoteDevice.make({ name: "Nomad" });
        const notePath = yield* device.createNotebook("Note/Manual/sketch.note");
        device.open(notePath, 0);

        const blankPng = yield* device.renderPagePng(notePath, 0, true);
        assert.equal(countDarkPixels(blankPng), 0);

        const rolloutInk = yield* loadHandwritingFixture("rollout");
        yield* device.writeOn(0, rolloutInk, notePath);

        const unsavedCanvas = yield* device.renderPagePng(notePath, 0, true);
        const savedBeforeFlush = yield* device.renderPagePng(notePath, 0, false);

        assert.ok(countDarkPixels(unsavedCanvas) > 10_000, "handwriting strokes should be visible");
        assert.equal(
          countDarkPixels(savedBeforeFlush),
          0,
          "unsaved strokes wait for saveCurrentNote",
        );

        const snMod = yield* device.core.createSnPluginLibModule();
        const saveRes = yield* Effect.promise(() => snMod.PluginNoteAPI.saveCurrentNote());
        assert.equal(saveRes.success, true);

        const savedAfterFlush = yield* device.renderPagePng(notePath, 0, false);
        assert.equal(countDarkPixels(savedAfterFlush), countDarkPixels(unsavedCanvas));
      }),
    ));

  it("models DOC .mark ink, ElementDataAccessor size() === -1 quirk, eraser trails, and recycle()", () =>
    runTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const device = yield* SupernoteDevice.make({ name: "Nomad" });
        const basePngPath = path.join(device.storage.privateRoot, "capture/doc-base.png");
        yield* fs.makeDirectory(path.dirname(basePngPath), { recursive: true });
        yield* fs.writeFile(basePngPath, encodePng(createBlankRgba(702, 936, 255)));

        const docPath = yield* device.createDocument("Document/spec.pdf", [
          { basePngPath, size: { width: 1404, height: 1872 } },
        ]);

        device.open(docPath, 0);

        yield* device.writeOn(
          0,
          [
            {
              id: "doc-stroke-1",
              points: [
                { x: 100, y: 200, pressure: 0.7 },
                { x: 300, y: 200, pressure: 0.8 },
              ],
            },
          ],
          docPath,
        );

        const snMod = yield* device.core.createSnPluginLibModule();
        const markPages = yield* Effect.promise(() => snMod.PluginFileAPI.getMarkPages(docPath));
        assert.deepEqual(markPages.result, [0]);

        const elementsRes = yield* Effect.promise(() =>
          snMod.PluginFileAPI.getElements(0, docPath),
        );

        assert.equal(elementsRes.success, true);
        const first = elementsRes.result?.[0];
        assert.ok(first !== undefined && first.stroke !== null);
        const firstStroke = first.stroke;

        // Verify sn-plugin-lib's real ElementDataAccessor size() === -1 quirk on empty accessors
        const pointCount = yield* Effect.promise(() => firstStroke.points.size());
        const eraseCount = yield* Effect.promise(() => firstStroke.eraseLineTrailNums.size());
        assert.equal(pointCount, 2);
        assert.equal(eraseCount, -1);

        snMod.PluginCommAPI.recycleElement(first.uuid);
        assert.ok(Arr.contains(device.core.recycledUuids, first.uuid));

        const composited = yield* Effect.promise(() =>
          device.storage.compositeDocInkPng(
            basePngPath,
            [
              {
                segments: [
                  [
                    [100, 200],
                    [400, 200],
                  ],
                ],
                width: 8,
                color: 19,
                alpha: 255,
              },
            ],
            1404,
            1872,
            device.storage.privateRoot,
            "capture/doc-composited.png",
          ),
        );

        assert.equal(composited.width, 702);
        const compBytes = yield* readFileBytes(composited.path);
        assert.ok(countDarkPixels(compBytes) > 50, "composited DOC ink should draw visible pixels");
      }),
    ));

  it("supports permission policies: always, once, deny, deny_once", () =>
    runTest(
      Effect.gen(function* () {
        const device = yield* SupernoteDevice.make({ name: "Nomad" });
        const snMod = yield* device.core.createSnPluginLibModule();
        const perm = "plugin.permission.FILE:WRITE" as const;

        device.setPermission(perm, "deny");
        const denyHas = yield* Effect.promise(() => snMod.PluginManager.hasPermission(perm));
        const denyReq = yield* Effect.promise(() => snMod.PluginManager.requestPermission(perm));
        assert.equal(denyHas, 0);
        assert.equal(denyReq, 0);

        device.setPermission(perm, "deny_once");
        const denyOnce1 = yield* Effect.promise(() => snMod.PluginManager.requestPermission(perm));
        const denyOnce2 = yield* Effect.promise(() => snMod.PluginManager.requestPermission(perm));
        assert.equal(denyOnce1, 0);
        assert.equal(denyOnce2, 2);

        device.setPermission(perm, "once");
        const onceBefore = yield* Effect.promise(() => snMod.PluginManager.hasPermission(perm));
        const onceReq = yield* Effect.promise(() => snMod.PluginManager.requestPermission(perm));
        const onceAfter = yield* Effect.promise(() => snMod.PluginManager.hasPermission(perm));
        assert.equal(onceBefore, 0);
        assert.equal(onceReq, 1);
        assert.equal(onceAfter, 1);

        device.core.endForegroundSession();
        const onceExpired = yield* Effect.promise(() => snMod.PluginManager.hasPermission(perm));
        assert.equal(onceExpired, 0);
      }),
    ));

  it("keeps pairing usable without replacing unreadable saved data", () =>
    runTest(
      Effect.gen(function* () {
        const device = yield* SupernoteDevice.make({ name: "Nomad" });
        const { storage } = device;
        const path = "state/manual-state.json";
        const corrupt = "{broken";

        yield* Effect.promise(() => storage.writePrivateText(storage.privateRoot, path, corrupt));
        yield* device.start();
        yield* device.waitForText("Local state is corrupted");
        yield* device.tap("Dismiss");
        yield* device.waitForText("Pair with Manual");
        yield* device.waitForText("Couldn’t load saved settings. Reopen Manual to try again.");
        assert.equal(device.ui.findTextInputs()[0]?.value, "https://manual.leotrapani.com");
        yield* device.type("https://manual.example.com", "https://manual.sim.local");
        assert.equal(device.ui.findTextInputs()[1]?.placeholder, "HA6S-JSAY");

        const saved = yield* Effect.promise(() =>
          storage.readPrivateText(storage.privateRoot, path),
        );

        assert.equal(saved, corrupt);
      }),
    ));

  it("boots real plugin/index.js + App.tsx, handles cold restart keeping private storage, and checks HTTPS", () =>
    runTest(
      Effect.gen(function* () {
        const srv = yield* startMiniServer;
        const net = new NetworkController();
        net.mapOrigin("https://manual.sim.local", srv.baseUrl);

        const device = yield* SupernoteDevice.make({ name: "Nomad", network: net });
        device.setPermission("plugin.permission.FILE:WRITE", "once");
        yield* device.start();

        const buttons = device.registeredButtons();
        assert.ok(buttons.length >= 2, `Expected registered plugin buttons, got ${buttons.length}`);
        assert.deepEqual(
          Arr.map(
            Arr.filter(buttons, (b) => b.type === 1),
            (b) => [b.id, b.name, b.showType],
          ),
          [
            [105, "Open latest", 0],
            [103, "Send review", 0],
            [102, "Send review", 0],
            [101, "Manual", 1],
          ],
        );
        assert.ok(Arr.some(buttons, (b) => b.type === 2 && b.name === "Send"));

        yield* device.waitForText("Pair with Manual");
        assert.doesNotMatch(device.text(), /SUPERNOTE PERMISSIONS|Check HTTPS|Device ID|•••/);
        assert.equal(device.ui.findTextInputs().length, 2);
        yield* device.tap("Advanced");
        yield* device.waitForText("Always allowed");

        const requests = () =>
          Arr.filter(device.ui.findPressables(), (button) => button.label === "Request").length;

        assert.equal(requests(), 1);
        yield* device.tapWithin("Save PDFs and notes (FILE:WRITE)", "Request");
        yield* device.waitForText("Allowed this time");
        assert.equal(requests(), 0);

        assert.equal(device.ui.findTextInputs()[1]?.placeholder, "7K2M9Q-ABCD-EFGH");
        yield* device.type("https://manual.example.com", "https://manual.sim.local");
        assert.equal(device.ui.findTextInputs()[1]?.placeholder, "HA6S-JSAY");
        yield* device.tap("Check HTTPS");
        yield* device.waitForText("Manual server reachable over HTTPS.");

        yield* Effect.promise(() =>
          device.storage.writePrivateText(
            device.storage.privateRoot,
            "state/persisted.txt",
            "kept",
          ),
        );

        yield* device.emitLifeState(4);
        yield* device.kill();
        assert.equal(device.isRunning(), false);

        yield* device.start();
        assert.equal(device.isRunning(), true);

        const kept = yield* Effect.promise(() =>
          device.storage.readPrivateText(device.storage.privateRoot, "state/persisted.txt"),
        );

        assert.equal(kept, "kept");
      }),
    ));

  it("injects network faults: offline, 503, drop_after_commit, stall timeout, and Deferred gate", () =>
    runTest(
      Effect.gen(function* () {
        const srv = yield* startMiniServer;
        const net = new NetworkController();
        net.mapOrigin("https://manual.sim.local", srv.baseUrl);
        const device = yield* SupernoteDevice.make({ name: "Nomad", network: net });

        net.setOffline(true);

        const offlineErr = yield* Effect.tryPromise({
          try: () =>
            device.storage.requestJson(
              "GET",
              "https://manual.sim.local/health",
              "https://manual.sim.local",
              null,
              null,
              2000,
            ),
          catch: (cause) => String(cause),
        }).pipe(Effect.flip);

        assert.ok(Str.includes("offline")(Str.toLowerCase(offlineErr)));
        net.setOffline(false);

        net.addFault({ kind: "status", status: 503, pathMatch: "/health", remaining: 1 });

        const res503 = yield* Effect.promise(() =>
          device.storage.requestJson(
            "GET",
            "https://manual.sim.local/health",
            "https://manual.sim.local",
            null,
            null,
            2000,
          ),
        );

        assert.equal(res503.status, 503);

        net.addFault({ kind: "drop_after_commit", pathMatch: "/commit", remaining: 1 });

        const dropErr = yield* Effect.tryPromise({
          try: () =>
            device.storage.requestJson(
              "POST",
              "https://manual.sim.local/commit",
              "https://manual.sim.local",
              null,
              "{}",
              2000,
            ),
          catch: (cause) => String(cause),
        }).pipe(Effect.flip);

        assert.ok(Str.includes("dropped")(Str.toLowerCase(dropErr)));
        assert.equal(srv.committedPaths.length, 1, "server must have committed before drop");

        const gate = yield* Deferred.make<void>();
        let held = false;

        net.addFault({
          kind: "gate",
          pathMatch: "/health",
          gate,
          onHeld: () => {
            held = true;
          },
          remaining: 1,
        });

        const fiber = yield* Effect.forkChild(
          Effect.promise(() =>
            device.storage.requestJson(
              "GET",
              "https://manual.sim.local/health",
              "https://manual.sim.local",
              null,
              null,
              5000,
            ),
          ),
        );

        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate, undefined);
        const gatedRes = yield* Fiber.join(fiber);
        assert.equal(gatedRes.status, 200);
        assert.equal(held, true);
      }),
    ));
});
