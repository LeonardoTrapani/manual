import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Layer, Schema } from "effect";
import * as Arr from "effect/Array";
import { jsonText } from "manual/src/core/json.ts";
import { durableObjectStorage } from "manual/test/fixtures/memory.ts";
import { memoryAlarm, memoryBucket } from "manual/test/fixtures/r2.ts";
import { Canvas } from "manual/test/fixtures/synth.ts";

import { SpaceHost, type SpacePorts } from "../src/space/host.ts";
import { newSpaceId } from "../src/spaceId.ts";

const ORIGIN = "https://manual.example";

const SECTIONS = 6;

const sectionPng = new Uint8Array(new Canvas(1404, 1872).png());

const RpcPublished = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
    ),
  }),
});

const PublishedDoc = Schema.Struct({ documentId: Schema.String, revision: Schema.Finite });

const ReviewFileResponse = Schema.Struct({
  reviewFile: Schema.Struct({
    documentId: Schema.String,
    revision: Schema.Finite,
    sha256: Schema.String,
    pageCount: Schema.Finite,
  }),
});

const decodeJson = <S extends Schema.Top & Schema.Decoder<unknown>>(
  response: Response,
  schema: S,
) =>
  Effect.flatMap(
    Effect.promise(() => response.json()),
    Schema.decodeUnknownEffect(schema),
  );

describe("SpaceHost review-PDF measurement concurrency", () => {
  it("limits concurrent cold measurements to 1 per space while keeping same-(document, revision) single-flight", () => {
    let active = 0;
    let maxActive = 0;
    let started = 0;

    const ports: SpacePorts = {
      storage: durableObjectStorage(),
      alarm: memoryAlarm(),
      bucket: memoryBucket().binding,
      render: () =>
        Effect.gen(function* () {
          active += 1;
          started += 1;
          maxActive = Math.max(maxActive, active);
          yield* Effect.sleep("40 millis");

          return sectionPng;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              active -= 1;
            }),
          ),
          Effect.runPromise,
        ),
    };

    const publish = (host: (typeof SpaceHost)["Service"], agentToken: string, title: string) =>
      Effect.gen(function* () {
        const body = yield* jsonText({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "manual_publish",
            arguments: {
              projectKey: "locus",
              title,
              sections: Arr.makeBy(SECTIONS, (index) => ({
                id: `sec-${index + 1}`,
                title: `Section ${index + 1}`,
                body: `Synthetic body ${index + 1}.`,
              })),
            },
          },
        });

        const res = yield* host.fetch(
          new Request(`${ORIGIN}/mcp`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${agentToken}`,
              "content-type": "application/json",
            },
            body,
          }),
        );

        assert.equal(res.status, 200);

        const rpc = yield* decodeJson(res, RpcPublished);
        const text = rpc.result.content[0]?.text;

        assert.ok(text !== undefined, "expected JSON text from manual_publish");

        return yield* Schema.decodeEffect(Schema.fromJsonString(PublishedDoc))(text);
      });

    return Effect.gen(function* () {
      const host = yield* SpaceHost;
      const spaceId = newSpaceId();

      yield* host.configure(spaceId, {
        label: "Cloud Concurrency",
        projects: [{ key: "locus", label: "Locus" }],
      });

      const { token: agentToken } = yield* host.createAgentToken("agent");
      const { code } = yield* host.createPairingCode;
      const pairBody = yield* jsonText({ code, deviceName: "Nomad" });

      const pairRes = yield* host.fetch(
        new Request(`${ORIGIN}/v1/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: pairBody,
        }),
      );

      assert.equal(pairRes.status, 201);

      const { token: deviceToken } = yield* decodeJson(
        pairRes,
        Schema.Struct({ token: Schema.String }),
      );

      const planA = yield* publish(host, agentToken, "Cloud Plan A");
      const planB = yield* publish(host, agentToken, "Cloud Plan B");
      const headers = { authorization: `Bearer ${deviceToken}` };
      const urlA = `${ORIGIN}/v1/device/documents/${planA.documentId}/revisions/1/review`;
      const urlB = `${ORIGIN}/v1/device/documents/${planB.documentId}/revisions/1/review`;

      // Two concurrent calls for Plan A (single-flight) plus one concurrent call for distinct Plan B.
      const [resA1, resA2, resB] = yield* Effect.all(
        [
          host.fetch(new Request(urlA, { headers })),
          host.fetch(new Request(urlA, { headers })),
          host.fetch(new Request(urlB, { headers })),
        ],
        { concurrency: "unbounded" },
      );

      assert.deepEqual([resA1.status, resA2.status, resB.status], [200, 200, 200]);

      const [fileA1, fileA2, fileB] = yield* Effect.all(
        [
          decodeJson(resA1, ReviewFileResponse),
          decodeJson(resA2, ReviewFileResponse),
          decodeJson(resB, ReviewFileResponse),
        ],
        { concurrency: 1 },
      );

      assert.equal(fileA1.reviewFile.pageCount, SECTIONS);
      assert.equal(fileA2.reviewFile.sha256, fileA1.reviewFile.sha256);
      assert.equal(fileB.reviewFile.pageCount, SECTIONS);
      assert.equal(
        maxActive,
        1,
        `expected SpaceHost to cap concurrent measurements at 1 per space, got ${maxActive}`,
      );
      assert.equal(
        started,
        SECTIONS * 2,
        `expected each plan to rasterize once (${SECTIONS * 2} total sections), got ${started}`,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(SpaceHost.layer(ports).pipe(Layer.orDie)),
      Effect.runPromise,
    );
  });
});
