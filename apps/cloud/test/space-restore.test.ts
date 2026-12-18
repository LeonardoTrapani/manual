import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Deferred, Effect, Exit, Fiber, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { jsonText } from "manual/src/core/json.ts";
import type { SqlBinding, SqlRow } from "manual/src/core/sql.ts";
import { WorkspaceBackup } from "manual/src/files/backup.ts";
import { pngOfSize } from "manual/test/fixtures/memory.ts";
import { testRuntime } from "manual/test/fixtures/r2.ts";
import { migrationsOf } from "manual/test/fixtures/sqlite.ts";
import { credentials, inWorker, rpc, upload, workerHost } from "manual/test/fixtures/worker.ts";

import { defaultSpaceSettings } from "../src/settings.ts";
import { SpaceHost, type SpacePorts } from "../src/space/host.ts";
import { newSpaceId } from "../src/spaceId.ts";

/**
 * Reconfiguring a workspace mid-restore must keep the active restore's staging rows, restore lock
 * and R2 blob holds intact rather than turning an upload into a silent empty restore.
 */

const centralDirectory = (zip: Uint8Array) =>
  new DataView(zip.buffer, zip.byteOffset, zip.byteLength).getUint32(zip.byteLength - 6, true);

const gated = (zip: Uint8Array, gate: Deferred.Deferred<void>) => {
  const cut = centralDirectory(zip);

  return Stream.make(zip.slice(0, cut)).pipe(
    Stream.concat(
      Stream.unwrap(
        gate.pipe(
          Deferred.await,
          Effect.map(() => Stream.make(zip.slice(cut))),
        ),
      ),
    ),
    Stream.toReadableStreamEffect<Uint8Array>(),
  );
};

const RestoreLinkPayload = Schema.Struct({
  result: Schema.Struct({
    structuredContent: Schema.Struct({
      upload: Schema.Struct({ url: Schema.String }),
    }),
  }),
});

const makeTextBackup = () =>
  inWorker(
    Effect.gen(function* () {
      const { agent } = yield* credentials;

      yield* rpc(agent, "manual_publish", {
        projectKey: "locus",
        title: "Keep",
        sections: [{ title: "Real data", body: "real text" }],
      });

      const stream = yield* Effect.flatMap(WorkspaceBackup, (service) => service.backupStream);

      return yield* Effect.promise(() => new Response(stream).bytes());
    }),
  );

const makeImageBackup = () =>
  inWorker(
    Effect.gen(function* () {
      const { device } = yield* credentials;

      yield* upload(device, "reconfig-img-1", pngOfSize(4096));

      const stream = yield* Effect.flatMap(WorkspaceBackup, (service) => service.backupStream);

      return yield* Effect.promise(() => new Response(stream).bytes());
    }),
  );

const requestRestoreUrl = (
  host: (typeof SpaceHost)["Service"],
  agentToken: string,
  spaceId: string,
) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "manual_restore", arguments: {} },
    });

    const res = yield* host.fetch(
      new Request("https://manual.test/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${agentToken}`,
          "content-type": "application/json",
        },
        body,
      }),
    );

    const raw = yield* Effect.promise(() => res.json());
    const parsed = yield* Schema.decodeUnknownEffect(RestoreLinkPayload)(raw);

    return Str.replace(`.${spaceId}`, "")(parsed.result.structuredContent.upload.url);
  });

describe("SpaceHost reconfigure mid-restore", () => {
  it("preserves a text-only restore and its lock across SpaceHost.configure", () =>
    makeTextBackup().then((zip) => {
      const { storage, alarm, bucket } = workerHost();
      const staged = Deferred.makeUnsafe<void>();
      let insertedRows = 0;

      const originalExec = storage.sql.exec;

      const wrappedStorage: SpacePorts["storage"] = {
        transactionSync: storage.transactionSync,
        sql: {
          exec: <T extends SqlRow>(query: string, ...bindings: ReadonlyArray<SqlBinding>) => {
            const result = originalExec<T>(query, ...bindings);

            if (Str.includes("INSERT INTO restore_staged_rows")(query)) {
              insertedRows += 1;

              // Text-only backup has 2 sessions, 2 documents, 2 revisions = 6 rows.
              if (insertedRows >= 6) Deferred.doneUnsafe(staged, Exit.void);
            }

            return result;
          },
        },
      };

      const ports: SpacePorts = {
        storage: wrappedStorage,
        migrations: migrationsOf(storage),
        alarm,
        bucket: bucket.binding,
        runtime: testRuntime,
        render: () => Effect.die("unused"),
      };

      return Effect.gen(function* () {
        const host = yield* SpaceHost;
        const id = newSpaceId();

        yield* host.configure(id, defaultSpaceSettings("First"));
        const agent = yield* host.createAgentToken("test");
        const firstUrl = yield* requestRestoreUrl(host, agent.token, id);
        const secondUrl = yield* requestRestoreUrl(host, agent.token, id);

        const gate = yield* Deferred.make<void>();
        const body = yield* gated(zip, gate);

        const uploadInit: RequestInit & { readonly duplex: "half" } = {
          method: "PUT",
          body,
          duplex: "half",
        };

        const first = yield* Effect.forkChild(host.fetch(new Request(firstUrl, uploadInit)));

        yield* Deferred.await(staged);

        // Reconfigure the workspace while the first restore is mid-upload.
        yield* host.configure(id, defaultSpaceSettings("Renamed"));

        const stagedAfter = storage.sql
          .exec("SELECT count(*) AS n FROM restore_staged_rows")
          .toArray();

        assert.equal(Number(stagedAfter[0]?.n ?? 0), 6, "reconfigure must not drop active staging");

        // A second restore on the rebuilt services must still be rejected while the first runs.
        const concurrent = yield* host.fetch(new Request(secondUrl, { method: "PUT", body: zip }));

        assert.equal(concurrent.status, 409);

        yield* Deferred.succeed(gate, undefined);
        const response = yield* Fiber.join(first);

        assert.equal(response.status, 200);

        const titles = Arr.map(
          storage.sql.exec("SELECT title FROM documents ORDER BY title").toArray(),
          (row) => String(row.title),
        );

        assert.deepEqual(titles, ["Keep", "Welcome to Manual"]);
      }).pipe(Effect.scoped, Effect.provide(SpaceHost.layer(ports)), Effect.runPromise);
    }));

  it("keeps R2 blob holds across SpaceHost.configure so an alarm sweep does not delete staged images", () =>
    makeImageBackup().then((zip) => {
      const { storage, alarm, bucket } = workerHost();
      const stagedBlob = Deferred.makeUnsafe<void>();

      const originalPut = bucket.binding.put;

      bucket.binding.put = (key, value, options) =>
        originalPut(key, value, options).pipe(
          Effect.tap(() => Deferred.done(stagedBlob, Exit.void)),
        );

      const ports: SpacePorts = {
        storage,
        migrations: migrationsOf(storage),
        alarm,
        bucket: bucket.binding,
        runtime: testRuntime,
        render: () => Effect.die("unused"),
      };

      return Effect.gen(function* () {
        const host = yield* SpaceHost;
        const id = newSpaceId();

        yield* host.configure(id, defaultSpaceSettings("First"));
        const agent = yield* host.createAgentToken("test");
        const uploadUrl = yield* requestRestoreUrl(host, agent.token, id);

        const gate = yield* Deferred.make<void>();
        const body = yield* gated(zip, gate);

        const uploadInit: RequestInit & { readonly duplex: "half" } = {
          method: "PUT",
          body,
          duplex: "half",
        };

        const first = yield* Effect.forkChild(host.fetch(new Request(uploadUrl, uploadInit)));

        yield* Deferred.await(stagedBlob);

        // Reconfigure mid-upload, age r2_objects past 15 minutes, and trigger the alarm sweep.
        yield* host.configure(id, defaultSpaceSettings("Renamed"));
        storage.sql.exec("UPDATE r2_objects SET created_at = created_at - 960000");
        yield* host.alarm;

        assert.equal(
          bucket.objects.size,
          1,
          "rebuilt R2Blobs must still hold the active restore's blob",
        );

        yield* Deferred.succeed(gate, undefined);
        const response = yield* Fiber.join(first);

        assert.equal(response.status, 200);
        assert.equal(bucket.objects.size, 1);
      }).pipe(Effect.scoped, Effect.provide(SpaceHost.layer(ports)), Effect.runPromise);
    }));
});
