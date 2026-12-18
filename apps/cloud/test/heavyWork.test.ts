import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { jsonText } from "manual/src/core/json.ts";
import { memorySpace } from "manual/test/fixtures/sqlite.ts";
import { memoryAlarm, memoryBucket, testRuntime } from "manual/test/fixtures/r2.ts";
import { Canvas } from "manual/test/fixtures/synth.ts";

import { RenderFailed, type Render } from "../src/renderer/contract.ts";
import { SpaceHost } from "../src/space/host.ts";
import { newSpaceId } from "../src/spaceId.ts";

/**
 * One request with images at a time per space: a section being drawn holds the permit. MCP calls
 * that read no images answer meanwhile; reading notes with their images waits for it.
 */

const ORIGIN = "https://manual.example";

const sectionPng = new Uint8Array(new Canvas(1404, 1872).png());

const Published = Schema.Struct({
  result: Schema.Struct({ structuredContent: Schema.Struct({ documentId: Schema.String }) }),
});

const Failure = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });

const decodeJson = <S extends Schema.Top & Schema.Decoder<unknown>>(
  response: Response,
  schema: S,
) =>
  Effect.flatMap(
    Effect.promise(() => response.json()),
    Schema.decodeUnknownEffect(schema),
  );

const mcp = (agent: string, name: string, args: Readonly<Record<string, Schema.Json>>) =>
  Effect.gen(function* () {
    const host = yield* SpaceHost;

    const body = yield* jsonText({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });

    return yield* host.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" },
        body,
      }),
    );
  });

/** A configured space with a paired tablet, an agent and one published section. */
const space = Effect.gen(function* () {
  const host = yield* SpaceHost;

  yield* host.configure(newSpaceId(), {
    label: "Heavy",
    projects: [{ key: "locus", label: "Locus" }],
  });

  const { token: agent } = yield* host.createAgentToken("agent");
  const { code } = yield* host.createPairingCode;
  const pairBody = yield* jsonText({ code, deviceName: "Nomad" });

  const paired = yield* host.fetch(
    new Request(`${ORIGIN}/v1/pair`, { method: "POST", body: pairBody }),
  );

  const { token: device } = yield* decodeJson(paired, Schema.Struct({ token: Schema.String }));

  const published = yield* mcp(agent, "manual_publish", {
    projectKey: "locus",
    title: "Plan",
    sections: [{ id: "one", title: "One", body: "Drawn while the permit is held." }],
  });

  const { result } = yield* decodeJson(published, Published);
  const png = `${ORIGIN}/v1/device/documents/${result.structuredContent.documentId}/revisions/1/sections/one.png`;

  return { agent, device, png };
});

const run = <A, E>(render: Render, program: Effect.Effect<A, E, SpaceHost>) =>
  program.pipe(
    Effect.provide(
      SpaceHost.layer({
        ...memorySpace(),
        alarm: memoryAlarm(),
        bucket: memoryBucket().binding,
        runtime: testRuntime,
        render,
      }).pipe(Layer.orDie),
    ),
    Effect.runPromise,
  );

describe("the space's permit for requests with images", () => {
  it("answers MCP calls without images while a section is drawn; notes with images and PDF pages wait", () => {
    const drawing = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();

    // The renderer Worker, over RPC: an Effect, here held until the test releases it.
    const render: Render = () =>
      Effect.andThen(
        Deferred.succeed(drawing, undefined),
        Effect.as(Deferred.await(release), sectionPng),
      );

    return run(
      render,
      Effect.gen(function* () {
        const host = yield* SpaceHost;
        const { agent, device, png } = yield* space;

        const section = yield* Effect.forkChild(
          host.fetch(new Request(png, { headers: { authorization: `Bearer ${device}` } })),
        );

        yield* Deferred.await(drawing);

        // Light: answered while the section holds the permit.
        const listed = yield* mcp(agent, "manual_list", {}).pipe(Effect.timeout("5 seconds"));

        assert.equal(listed.status, 200);

        // Notes without their images, the whole history included: light too.
        const metadata = yield* mcp(agent, "manual_annotations", {
          status: "all",
          includeImages: false,
        }).pipe(Effect.timeout("5 seconds"));

        assert.equal(metadata.status, 200);

        // Heavy: waits for the permit, images asked for or left to their default.
        const notes = yield* Effect.forkChild(mcp(agent, "manual_annotations", {}));

        const withImages = yield* Effect.forkChild(
          mcp(agent, "manual_annotations", { status: "all", includeImages: true }),
        );

        // PDF pages are always drawn images: heavy whatever the call asks.
        const pages = yield* Effect.forkChild(
          mcp(agent, "manual_read_pages", { documentId: "doc_none", revision: 1, pages: [1] }),
        );

        yield* Effect.sleep("200 millis");
        assert.equal(notes.pollUnsafe(), undefined, "reading images waited for the permit");
        assert.equal(withImages.pollUnsafe(), undefined, "asking for images waited for it too");
        assert.equal(pages.pollUnsafe(), undefined, "reading PDF pages waited for it too");

        yield* Deferred.succeed(release, undefined);

        const drawn = yield* Fiber.join(section);
        const read = yield* Fiber.join(notes);
        const readWithImages = yield* Fiber.join(withImages);
        const readPages = yield* Fiber.join(pages);

        assert.deepEqual(
          [drawn.status, read.status, readWithImages.status, readPages.status],
          [200, 200, 200, 200],
        );
      }),
    );
  });

  it("answers 503 render_unavailable when the renderer fails or its call does", () => {
    const failures: ReadonlyArray<Render> = [
      () => Effect.fail(RenderFailed.make({ message: "resvg failed", cause: "synthetic" })),
      // A failed call over RPC (the binding, the transport) arrives as anything at all.
      () => Effect.die(new Error("RPC call to render failed")),
    ];

    return Effect.forEach(
      failures,
      (render) =>
        Effect.promise(() =>
          run(
            render,
            Effect.gen(function* () {
              const host = yield* SpaceHost;
              const { device, png } = yield* space;

              const response = yield* host.fetch(
                new Request(png, { headers: { authorization: `Bearer ${device}` } }),
              );

              const { error } = yield* decodeJson(response, Failure);

              assert.deepEqual([response.status, error.code], [503, "render_unavailable"]);
            }),
          ),
        ),
      { concurrency: 1, discard: true },
    ).pipe(Effect.runPromise);
  });
});
