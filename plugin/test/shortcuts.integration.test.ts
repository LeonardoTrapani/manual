import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { SupernoteDevice } from "../../packages/supernote-simulator/src/device.ts";
import { bootPluginProcess } from "../../packages/supernote-simulator/src/runtime.ts";
import { pairTablet } from "../../packages/supernote-simulator/scripts/pdfReview.ts";
import { syntheticPdf } from "../../test/fixtures/pdfs.ts";
import { startHarness, tool } from "../../test/helpers.ts";

async function publish(h, title, documentId?) {
  const target = documentId ? { documentId, baseRevision: 1 } : { title, projectKey: "locus" };
  const { data } = await tool(h, "manual_upload_pdf", target);

  const response = await fetch(data.upload.url, {
    method: "PUT",
    body: syntheticPdf({ pages: 4, firstPageText: title }),
    headers: { "content-type": "application/pdf" },
  });

  assert.equal(response.status, 201);

  return response.json();
}

it("simulator: cold toolbar → real workspace → review → same-page v2 → chooser, offline and restart", async (t) => {
  const h = await startHarness();
  t.after(() => h.close());

  await Effect.gen(function* () {
    const device = yield* SupernoteDevice.make();
    const { core, storage, network, ui } = device;
    const origin = "https://manual.sim.local";

    const disk = () =>
      JSON.parse(readFileSync(join(storage.privateRoot, "state/manual-state.json"), "utf8"));

    const cold = () =>
      Effect.gen(function* () {
        yield* device.kill();

        return yield* Effect.acquireRelease(
          bootPluginProcess({ core, nativeStorage: storage, isIntervalsPaused: () => true }),
          (process) => process.dispose,
        );
      });

    const press = (id: number, lifeState?: number) =>
      Effect.promise(() => {
        const actions = core.emitButtonPress(id);

        if (lifeState !== undefined) core.emitLifeState(lifeState);

        return Promise.all(actions);
      });

    network.mapOrigin(origin, h.url);
    device.setIntervalsPaused(true);
    device.open(yield* device.createNotebook("Note/start.note"));
    yield* device.start();
    yield* pairTablet(device, origin, h.app.store.createPairingCode().code);
    yield* cold();

    const sidebar = () => device.visibleButtons(1).map(({ name, showType }) => [name, showType]);

    const expected = [
      ["Open latest", 0],
      ["Send review", 0],
      ["Manual", 1],
    ];

    assert.deepEqual(sidebar(), expected);
    yield* press(105);
    assert.match(device.currentFile().filePath, /start.note$/);
    assert.equal(core.isPluginViewVisible(), false);

    const notebook = yield* cold();
    const beforeNote = network.getLog().length;
    yield* press(102, 4); // Unmount while the notebook destination is being checked.
    assert.equal(core.isPluginViewVisible(), true);
    yield* ui.mount(notebook.RootComponent);
    yield* device.waitForText("NEW PAGE");
    assert.match(device.text(), /Choose a project.*Locus locus.*Atlas atlas/);
    assert.equal(
      network
        .getLog()
        .slice(beforeNote)
        .some((entry) => entry.method === "POST"),
      false,
    );

    const first = yield* Effect.promise(() => publish(h, "Trail guide"));
    yield* cold();
    yield* press(105);
    const v1 = device.currentFile().filePath;
    assert.match(v1, /Trail guide v1/);
    assert.equal(device.currentFile().page, 0);
    assert.deepEqual(sidebar(), expected);
    assert.equal(disk().openedRevisions[first.documentId], 1);
    yield* device.goToPage(2);
    yield* device.writeOn(2, [
      {
        id: "pen",
        points: [
          { x: 100, y: 150 },
          { x: 260, y: 170 },
        ],
      },
    ]);
    const ink = readFileSync(v1 + ".mark");

    yield* cold();
    assert.equal(ui.isMounted(), false);
    yield* press(103, 5); // Destroy the panel while Send is in flight.
    assert.equal(core.isPluginViewVisible(), false);
    assert.equal(ui.isMounted(), false);
    assert.deepEqual(disk().reviewOutbox, []);
    assert.deepEqual(disk().recentReviews[0].pages, [2]);
    assert.equal(
      network.getLog().filter((entry) => entry.url.endsWith("/submit") && entry.status === 200)
        .length,
      1,
    );

    yield* Effect.promise(() => publish(h, "Revised", first.documentId));
    yield* press(105, 3); // Stop during the check for v2.
    const v2 = device.currentFile();
    assert.match(v2.filePath, /v2/);
    assert.equal(v2.page, 2);
    assert.deepEqual(readFileSync(v1 + ".mark"), ink);
    assert.equal(core.isPluginViewVisible(), false);

    yield* cold();
    const start = network.getLog().length;
    yield* press(105);
    assert.equal(network.getLog().length, start + 1);
    assert.deepEqual(device.currentFile(), v2);
    assert.equal(core.isPluginViewVisible(), false);

    const problem = yield* cold();
    network.setOffline(true);
    yield* press(105);
    assert.equal(core.isPluginViewVisible(), true);
    assert.deepEqual(device.currentFile(), v2);
    yield* ui.mount(problem.RootComponent);
    yield* device.waitForText(/offline|network|connect/i);

    network.setOffline(false);
    yield* Effect.promise(() => publish(h, "Birds"));
    yield* Effect.promise(() => publish(h, "Trees"));
    const chooser = yield* cold();
    yield* press(105);
    assert.equal(core.isPluginViewVisible(), true);
    assert.deepEqual(device.currentFile(), v2);
    yield* ui.mount(chooser.RootComponent);
    yield* device.waitForText("Birds");
    assert.match(device.text(), /Trees/);
    assert.equal(device.text().match(/New/g)?.length, 2);
    assert.doesNotMatch(device.text(), /Refresh|Open ›/);
    yield* device.tap(/Birds/);
    yield* device.waitFor(() => !core.isPluginViewVisible(), { label: "chooser opened Birds" });
    assert.match(device.currentFile().filePath, /Birds v1/);
    assert.equal(device.currentFile().page, 0);

    const single = yield* cold();
    core.openFile(""); // The SDK cannot identify the current file.
    const beforeCheck = network.getLog().length;
    yield* press(105);
    assert.equal(network.getLog().length, beforeCheck + 1);
    assert.equal(core.isPluginViewVisible(), true);
    yield* ui.mount(single.RootComponent);
    yield* device.waitForText("Trees");
    assert.equal(device.text().match(/New/g)?.length, 1);
    assert.doesNotMatch(device.text(), /Birds|Refresh|Open ›/);
    yield* device.tap(/Trees/);
    yield* device.waitFor(() => !core.isPluginViewVisible(), { label: "chooser opened Trees" });
    assert.match(device.currentFile().filePath, /Trees v1/);
    assert.equal(device.currentFile().page, 0);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
    Effect.runPromise,
  );
});

it("simulator: rapid arrivals, earlier PDF, offline restart and revoked pairing preserve the draft", async (t) => {
  const h = await startHarness();
  t.after(() => h.close());
  const first = await publish(h, "Order emails");

  await Effect.gen(function* () {
    const device = yield* SupernoteDevice.make();
    const { core, network } = device;
    const origin = "https://manual.sim.local";
    network.mapOrigin(origin, h.url);
    device.setIntervalsPaused(true);
    device.open(yield* device.createNotebook("Note/start.note"));
    yield* device.start();
    yield* device.waitForText("Pair with Manual");
    assert.doesNotMatch(device.text(), /•••|Settings|Check HTTPS/);
    const auth = yield* pairTablet(device, origin, h.app.store.createPairingCode().code);
    yield* device.waitForText("Order emails v1 Open ›");
    assert.doesNotMatch(device.text(), /Delivery architecture/);
    yield* Effect.promise(() => publish(h, "Delivery architecture"));
    device.setIntervalsPaused(false);
    yield* device.waitForText("Delivery architecture v1 Open ›", 16_000);
    assert.match(device.text(), /Delivery architecture v1 Open › Order emails v1 Open ›/);
    yield* Effect.promise(() => publish(h, "Order emails revised", first.documentId));
    yield* device.waitForText("Order emails v2 Open ›", 16_000);
    device.setIntervalsPaused(true);
    assert.match(device.text(), /Order emails v2 Open › Delivery architecture v1 Open ›/);
    assert.equal(device.text().match(/Order emails/g)?.length, 1);
    assert.doesNotMatch(device.text(), /Home|Sheet|Documents|Outbox|⚙/);

    yield* device.tap("•••");
    yield* device.tap("Earlier versions");
    yield* device.tapWithin("Order emails", "Open v1");
    yield* device.waitFor(() => !core.isPluginViewVisible(), { label: "earlier PDF opened" });
    assert.match(device.currentFile().filePath, /Order emails v1/);
    yield* device.pressToolbarButton("Manual");
    yield* device.waitForText("•••");
    yield* device.tapWithin("Delivery architecture", "Open ›");
    yield* device.waitFor(() => !core.isPluginViewVisible(), { label: "second PDF opened" });
    const path = device.currentFile().filePath;
    assert.match(path, /Delivery architecture v1/);
    yield* device.writeOn(0, [
      {
        id: "pen",
        points: [
          { x: 100, y: 150 },
          { x: 260, y: 170 },
        ],
      },
    ]);
    const ink = readFileSync(path + ".mark");
    network.setOffline(true);
    yield* device.pressToolbarButton("Send review");
    yield* device.waitForText("Queued on this device");
    yield* device.tap("‹ Back");
    yield* device.waitForText("Review of v1 queued on this device");
    yield* device.kill();
    yield* device.start();
    yield* device.waitForText("Offline");
    assert.match(
      device.text(),
      /Delivery architecture v1 Open › Review of v1 queued on this device Retry/,
    );
    yield* device.tapWithin("Order emails", "Open ›");
    yield* device.waitFor(() => !core.isPluginViewVisible(), { label: "offline copy opened" });
    assert.match(device.currentFile().filePath, /Order emails v1/);

    h.app.store.revokeCredential(auth.deviceId);
    network.setOffline(false);
    yield* device.pressToolbarButton("Manual");
    yield* device.waitForText("Access was revoked");
    assert.match(device.text(), /Pair with Manual/);
    network.clearLog();
    yield* device.tap("‹ Back");
    yield* device.waitForText("Access revoked");
    assert.match(
      device.text(),
      /Pair again.*Delivery architecture v1 Open ›.*Order emails v1 Open ›/,
    );
    assert.doesNotMatch(device.text(), /Retry|Order emails v2/);
    yield* device.tap("Details");
    assert.doesNotMatch(device.text(), /Retry now/);
    yield* device.tap("Remove from outbox");
    yield* device.waitForText("The PDF and your ink stay on this device.");
    yield* device.tap("Cancel");
    yield* device.tap("‹ Back");
    yield* device.tapWithin("Delivery architecture", "Open ›");
    yield* device.waitFor(() => !core.isPluginViewVisible(), {
      label: "revoked local copy opened",
    });
    assert.equal(device.currentFile().filePath, path);
    assert.deepEqual(readFileSync(path + ".mark"), ink);
    // The host ignores duplicate toolbar events for 350 ms. This is a new human press.
    yield* Effect.sleep("400 millis");
    yield* device.pressToolbarButton("Manual");
    yield* device.waitForText("Access was revoked");
    yield* device.tap("‹ Back");
    yield* device.tap("Pair again");
    yield* device.waitForText("Pair with Manual");

    for (const action of ["Send review", "Open latest"]) {
      yield* device.tap("✕");
      yield* device.waitFor(() => !core.isPluginViewVisible(), {
        label: "closed before " + action,
      });
      yield* device.pressToolbarButton(action);
      yield* device.waitForText("Pair with Manual");
      yield* device.waitForText(
        "Token revoked: pair Nomad again in Manual, then send again from the PDF.",
      );
      assert.doesNotMatch(device.text(), /Open ›|Open Device/);
      yield* device.tap("‹ Back");
      yield* device.waitForText("Access revoked");
      assert.match(device.text(), /Delivery architecture v1 Open ›/);
      assert.doesNotMatch(device.text(), /Token revoked:|Retry/);
      assert.deepEqual(network.getLog(), []);
    }

    yield* device.tap("Pair again");
    yield* device.waitForText("Pair with Manual");
    assert.deepEqual(network.getLog(), []);
    const replacement = yield* pairTablet(device, origin, h.app.store.createPairingCode().code);
    assert.notEqual(replacement.deviceId, auth.deviceId);
    yield* device.waitForText("blocked after pairing again");
    yield* device.tap("Details");
    assert.doesNotMatch(device.text(), /Retry now/);
    yield* device.tap("Remove from outbox");
    yield* device.waitForText("The PDF and your ink stay on this device.");
    yield* device.tap(/^Remove$/u);
    yield* device.waitForText("No pending sends");
    assert.deepEqual(readFileSync(path + ".mark"), ink);
    assert.deepEqual(
      network
        .getLog()
        .flatMap((entry) => (entry.method === "POST" ? [new URL(entry.url).pathname] : [])),
      ["/v1/pair"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
    Effect.runPromise,
  );
});
