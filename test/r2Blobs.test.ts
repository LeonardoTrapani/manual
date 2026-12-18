import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Effect, Order, Schema } from "effect";
import * as Arr from "effect/Array";
import { ANSWER_BYTES, R2Blobs } from "../src/cloudflare/r2Blobs.ts";
import { Database } from "../src/core/sql.ts";
import { pngOfSize } from "./fixtures/memory.ts";
import {
  bearer,
  bodyOf,
  credentials,
  Failure,
  inWorker,
  rpc,
  send,
  upload,
  workerHost,
} from "./fixtures/worker.ts";
import { testRuntime } from "./fixtures/r2.ts";

/**
 * Images in R2 and their rows in SQLite cannot commit together. Whatever fails in between, a note is
 * stored whole or not at all, a retry creates nothing twice, and no object stays without a row.
 */

const MIB = 1024 * 1024;

const Sent = Schema.Struct({
  prompt: Schema.Struct({ id: Schema.String, status: Schema.String, sessionId: Schema.String }),
  replayed: Schema.Boolean,
});

const Read = Schema.Struct({
  result: Schema.Struct({
    isError: Schema.optionalKey(Schema.Boolean),
    content: Schema.Array(Schema.Struct({ type: Schema.String })),
    structuredContent: Schema.optionalKey(
      Schema.Struct({
        annotations: Schema.Array(Schema.Struct({ id: Schema.String })),
        remaining: Schema.Finite,
      }),
    ),
  }),
});

const readNotes = (agent: string, args: Readonly<Record<string, Schema.Json>> = {}) =>
  Effect.flatMap(rpc(agent, "manual_annotations", args), (response) => bodyOf(response, Read)).pipe(
    Effect.map(({ result }) => result),
  );

const images = (content: ReadonlyArray<{ readonly type: string }>) =>
  Arr.filter(content, (item) => item.type === "image").length;

/** How many rows each table has. */
const counts = (...tables: ReadonlyArray<"prompts" | "sessions" | "blobs" | "r2_objects">) =>
  Effect.map(Database, (db) =>
    Arr.map(tables, (table) => db.sql.exec(`SELECT * FROM ${table}`).toArray().length),
  );

const failureOf = (response: Response) =>
  Effect.map(bodyOf(response, Failure), ({ error }) => [response.status, error.code] as const);

describe("images in R2", () => {
  it("repeats a failed write on its own: the tablet never sees a short blip", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const { device } = yield* credentials;

        host.bucket.failNext("put", 2);
        const sent = yield* upload(device, "blip-0001", pngOfSize(64));

        assert.equal(sent.status, 202);
        assert.equal(host.bucket.calls.put, 3);
        assert.equal(host.bucket.objects.size, 1);
      }),
      host,
    );
  });

  it("stores nothing during an outage; the same upload then succeeds once, and replays", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const { device } = yield* credentials;
        const before = yield* counts("prompts", "sessions");

        host.bucket.failNext("put", 3);
        const down = yield* upload(device, "outage-0001", pngOfSize(64));

        const downFailure = yield* failureOf(down);

        assert.deepEqual(downFailure, [503, "blob_store_unavailable"]);
        const after = yield* counts("prompts", "sessions");

        assert.deepEqual(after, before);

        const sent = yield* upload(device, "outage-0001", pngOfSize(64));
        const first = yield* bodyOf(sent, Sent);

        assert.deepEqual(
          [sent.status, first.replayed, first.prompt.status],
          [202, false, "queued"],
        );

        const writes = host.bucket.calls.put;
        const again = yield* upload(device, "outage-0001", pngOfSize(64));
        const second = yield* bodyOf(again, Sent);

        assert.deepEqual([again.status, second.replayed], [200, true]);
        assert.equal(second.prompt.id, first.prompt.id);

        const other = yield* upload(device, "outage-0001", pngOfSize(65));

        const otherFailure = yield* failureOf(other);

        assert.deepEqual(otherFailure, [409, "idempotency_conflict"]);
        assert.equal(host.bucket.calls.put, writes, "neither answer wrote to R2");
        const [prompts] = yield* counts("prompts");

        assert.deepEqual([prompts, host.bucket.objects.size], [1, 1]);
      }),
      host,
    );
  });

  it("commits no note when R2 answers null for its image: the object was not written", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const { device } = yield* credentials;
        const before = yield* counts("prompts", "blobs");

        host.bucket.refuseNext(3);
        const refused = yield* upload(device, "null-0001", pngOfSize(64));
        const failure = yield* failureOf(refused);

        assert.deepEqual(failure, [503, "blob_store_unavailable"]);

        const after = yield* counts("prompts", "blobs");

        assert.deepEqual(after, before);
        assert.equal(host.bucket.objects.size, 0);
      }),
      host,
    );
  });

  it("creates one note from the same upload sent twice at once", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const { device } = yield* credentials;
        const send = upload(device, "twice-0001", pngOfSize(64));
        const answers = yield* Effect.all([send, send], { concurrency: "unbounded" });

        const bodies = yield* Effect.forEach(answers, (answer) => bodyOf(answer, Sent), {
          concurrency: 1,
        });

        assert.deepEqual(
          Arr.sort(
            Arr.map(answers, (answer) => answer.status),
            Order.Number,
          ),
          [200, 202],
        );
        assert.equal(Arr.dedupe(Arr.map(bodies, (body) => body.prompt.id)).length, 1);
        const [blobs] = yield* counts("blobs");

        assert.deepEqual([blobs, host.bucket.objects.size], [1, 1]);
      }),
      host,
    );
  });

  it("keeps no lasso image when the page image fails", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const { device } = yield* credentials;
        const withPage = { page: pngOfSize(128) };

        host.bucket.failNext("put", 3, { after: 1 });
        const half = yield* upload(device, "half-0001", pngOfSize(64), withPage);

        assert.equal(half.status, 503);
        assert.equal(host.bucket.objects.size, 0);
      }),
      host,
    );
  });

  it("deletes the image of a refused note, or leaves it to the alarm when R2 is down", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const { device } = yield* credentials;
        const unknown = { projectKey: "elsewhere" };
        const refused = yield* upload(device, "refused-0001", pngOfSize(64), unknown);

        const refusedFailure = yield* failureOf(refused);

        assert.deepEqual(refusedFailure, [403, "project_not_allowed"]);
        assert.equal(host.bucket.objects.size, 0);

        host.bucket.failNext("delete", 3);
        const leaked = yield* upload(device, "refused-0002", pngOfSize(64), unknown);

        assert.equal(leaked.status, 403);
        assert.equal(host.bucket.objects.size, 1);
        const alarm = yield* Effect.promise(host.alarm.getAlarm);

        assert.notEqual(alarm, null);

        const { sweep } = yield* R2Blobs;
        const kept = yield* upload(device, "kept-0001", pngOfSize(64));

        yield* sweep;
        assert.equal(host.bucket.objects.size, 2, "too young: a request may still commit it");

        const db = yield* Database;

        db.sql.exec("UPDATE r2_objects SET created_at = 0");
        yield* sweep;

        assert.equal(kept.status, 202);
        assert.equal(host.bucket.objects.size, 1, "the stored note keeps its image");
        const recorded = yield* counts("r2_objects");

        assert.deepEqual(recorded, [1]);
      }),
      host,
    );
  });

  it("leaves notes unread when their images cannot be read", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const { agent, device } = yield* credentials;

        yield* upload(device, "unread-0001", pngOfSize(64));
        host.bucket.failNext("get", 3);
        const failed = yield* readNotes(agent);

        assert.equal(failed.isError, true);

        const read = yield* readNotes(agent);

        assert.equal(images(read.content), 1);

        const after = yield* readNotes(agent);

        assert.equal(after.structuredContent?.annotations.length, 0);
      }),
      host,
    );
  });

  it("splits large notes over several answers, and never splits one note", () =>
    inWorker(
      Effect.gen(function* () {
        const { agent, device } = yield* credentials;
        const largest = { page: pngOfSize(ANSWER_BYTES) };

        yield* upload(device, "large-0001", pngOfSize(4 * MIB));
        yield* upload(device, "large-0002", pngOfSize(4 * MIB));
        yield* upload(device, "large-0003", pngOfSize(ANSWER_BYTES), largest);

        const answer = Effect.map(readNotes(agent, { includePageImages: true }), (read) => [
          images(read.content),
          read.structuredContent?.remaining,
        ]);

        const answers = yield* Effect.all([answer, answer, answer], { concurrency: 1 });

        assert.deepEqual(answers, [
          [2, 1],
          [2, 0],
          [0, 0],
        ]);
      }),
    ));

  it("draws a section again when its cached render is lost, or could not be cached", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const { agent, device } = yield* credentials;

        const sent = yield* Effect.flatMap(
          upload(device, "cache-0001", pngOfSize(64)),
          (response) => bodyOf(response, Sent),
        );

        const published = yield* rpc(agent, "manual_publish", {
          sessionId: sent.prompt.sessionId,
          title: "Plan",
          sections: [{ id: "one", title: "One", body: `![note](annotation:${sent.prompt.id})` }],
        });

        const { result } = yield* bodyOf(
          published,
          Schema.Struct({
            result: Schema.Struct({
              structuredContent: Schema.Struct({ documentId: Schema.String }),
            }),
          }),
        );

        const path = `/v1/device/documents/${result.structuredContent.documentId}/revisions/1/sections/one.png`;
        const section = Effect.map(send(path, { headers: bearer(device) }), ({ status }) => status);

        host.bucket.failNext("put", 3);
        const uncached = yield* section;

        assert.equal(uncached, 200);
        assert.equal(host.bucket.objects.size, 1, "only the note's own image");

        const cached = yield* section;

        assert.equal(cached, 200);
        assert.equal(host.bucket.objects.size, 2);

        const note = Arr.take(Arr.fromIterable(host.bucket.objects.keys()), 1);
        const render = Arr.difference(Arr.fromIterable(host.bucket.objects.keys()), note);

        yield* Effect.provideService(
          host.bucket.binding.delete(render),
          RuntimeContext,
          testRuntime,
        );

        const redrawn = yield* section;
        const stored = yield* counts("blobs");

        assert.equal(redrawn, 200);
        assert.equal(host.bucket.objects.size, 2);
        assert.deepEqual(stored, [2]);
      }),
      host,
    );
  });
});
