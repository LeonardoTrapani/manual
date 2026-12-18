import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { ManualConfig } from "../src/core/config.ts";
import { Database, type SpaceSql, type SqlBinding, type SqlRow } from "../src/core/sql.ts";
import { sha256 } from "../src/core/ids.ts";
import { Repository } from "../src/core/store.ts";
import { cursor, nodeDatabaseLayer } from "./fixtures/sqlite.ts";

/**
 * Status, submission, resolution and expiry of whole-plan reviews must not materialize staged
 * ink_json payloads in JS memory, and expiry must process stale reviews one at a time.
 */

const PAGES_PER_REVIEW = 8;

const INK_PAYLOAD_BYTES = 128 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;

const RowWithInk = Schema.Struct({ ink_json: Schema.String });

const largeInkFor = (tag: string) => {
  const prefix = `{"tag":"${tag}","pad":"`;
  const suffix = '"}';
  const fill = Str.repeat(Math.max(1, INK_PAYLOAD_BYTES - prefix.length - suffix.length))("x");

  return `${prefix}${fill}${suffix}`;
};

const makeInstrumentedLayer = () => {
  const stats = {
    active: false,
    inkBytesLoaded: 0,
    maxInkBytesPerQuery: 0,
    maxStaleReviewsQueryRows: 0,
  };

  const reset = () => {
    stats.inkBytesLoaded = 0;
    stats.maxInkBytesPerQuery = 0;
    stats.maxStaleReviewsQueryRows = 0;
  };

  /** One row a query's caller read, `seen` being what that query read so far. */
  const record = (sql: string, row: SqlRow, seen: { ink: number; rows: number }) => {
    if (!stats.active) return;

    const ink = Option.match(Schema.decodeUnknownOption(RowWithInk)(row), {
      onNone: () => 0,
      onSome: ({ ink_json }) => ink_json.length,
    });

    seen.ink += ink;
    seen.rows += 1;
    stats.inkBytesLoaded += ink;
    stats.maxInkBytesPerQuery = Math.max(stats.maxInkBytesPerQuery, seen.ink);

    if (Str.includes("FROM reviews WHERE state = 'uploading'")(sql)) {
      stats.maxStaleReviewsQueryRows = Math.max(stats.maxStaleReviewsQueryRows, seen.rows);
    }
  };

  const rawDb = Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-review-mem-" });

      return nodeDatabaseLayer(dir);
    }),
  );

  const instrumentedDb = Layer.effect(
    Database,
    Effect.map(Database, (inner): SpaceSql => ({
      transactionSync: inner.transactionSync,
      sql: {
        exec: <T extends SqlRow>(sql: string, ...params: ReadonlyArray<SqlBinding>) => {
          const read = inner.sql.exec<T>(sql, ...params);
          const seen = { ink: 0, rows: 0 };

          return cursor(read.toArray(), read.rowsWritten, (row) => record(sql, row, seen));
        },
      },
    })),
  ).pipe(Layer.provide(rawDb));

  const config = Layer.succeed(ManualConfig, {
    publicBaseUrl: Option.none(),
    projects: [{ key: "locus", label: "Locus" }],
  });

  const services = Repository.layer.pipe(
    Layer.provideMerge(instrumentedDb),
    Layer.provideMerge(config),
    Layer.provide(NodeServices.layer),
  );

  return { services, stats, reset };
};

describe("whole-plan review bounded memory", () => {
  it("avoids loading ink_json payloads during status, submit, resolve and expiry, and expires one review at a time", () => {
    const { reset, services, stats } = makeInstrumentedLayer();

    return Effect.gen(function* () {
      const store = yield* Repository;
      const db = yield* Database;
      const { code } = store.createPairingCode();
      const paired = store.redeemPairingCode(code, "Nomad");

      const published = store.publish({
        binding: { projectKey: "locus", agentId: "agent" },
        title: "Bounded Memory Plan",
        sections: Arr.makeBy(PAGES_PER_REVIEW, (index) => ({
          id: `sec-${index}`,
          title: `Section ${index}`,
          body: `Body ${index}.`,
        })),
        resolves: [],
        note: null,
      });

      const fileSha = sha256("bounded-memory-review-pdf");

      store.reviews.recordFile(published.documentId, 1, {
        sha256: fileSha,
        byteLength: 2048,
        pageWidth: 1404,
        pageHeight: 1872,
        pages: Arr.makeBy(PAGES_PER_REVIEW, (page) => ({
          page,
          sectionId: `sec-${page}`,
          sectionTitle: `Section ${page}`,
          sectionPage: 0,
          sectionPages: 1,
          sourceTop: 0,
          sourceHeight: 1872,
          pageTop: 0,
        })),
      });

      const pages = Arr.makeBy(PAGES_PER_REVIEW, (page) => page);

      const stageReview = (clientId: string) => {
        const { review } = store.reviews.begin(paired.deviceId, {
          clientId,
          documentId: published.documentId,
          revision: 1,
          fileSha256: fileSha,
          pages: Arr.map(pages, (page) => ({ page, clientId: `${clientId}-p${page}` })),
        });

        for (const page of pages) {
          const fakeBytes = new Uint8Array([137, 80, 78, 71, page]);

          store.reviews.addPage({
            deviceId: paired.deviceId,
            reviewId: review.id,
            page,
            meta: { clientId: `${clientId}-p${page}`, page: { width: 1404, height: 1872 } },
            ink: Option.some(largeInkFor(`${clientId}-p${page}`)),
            image: {
              id: `blb_${clientId}_p${page}`,
              mime: "image/png",
              sha256: sha256(`${clientId}-p${page}`),
              width: 1404,
              height: 1872,
              inline: fakeBytes,
            },
          });
        }

        return review.id;
      };

      const staleA = stageReview("stale-review-a");
      const staleB = stageReview("stale-review-b");
      const activeId = stageReview("active-review-c");

      // Age the two stale reviews past the 7-day expiry threshold.
      db.sql.exec(
        "UPDATE reviews SET updated_at = updated_at - ? WHERE id IN (?, ?)",
        8 * DAY_MS,
        staleA,
        staleB,
      );

      stats.active = true;

      // 1. Status reads (get + list) on uploading reviews must not load ink_json.
      reset();
      const uploadingView = store.reviews.get(paired.deviceId, activeId);
      const listedBefore = store.reviews.list(paired.deviceId, Option.some(published.documentId));

      assert.equal(uploadingView.received.length, PAGES_PER_REVIEW);
      assert.equal(listedBefore.length, 3);
      assert.equal(
        stats.inkBytesLoaded,
        0,
        `status loaded ${stats.inkBytesLoaded} bytes of ink_json`,
      );

      // 2. Submission must not load all staged ink_json payloads into JS memory.
      reset();
      const submitted = store.reviews.submit(paired.deviceId, activeId);

      assert.equal(submitted.review.state, "submitted");
      assert.equal(submitted.review.prompts.length, PAGES_PER_REVIEW);
      assert.equal(
        stats.inkBytesLoaded,
        0,
        `submit loaded ${stats.inkBytesLoaded} bytes of ink_json`,
      );

      // 3. Status reads after submission (reading prompts) must not load ink_json.
      reset();
      const submittedView = store.reviews.get(paired.deviceId, activeId);

      assert.equal(submittedView.prompts.length, PAGES_PER_REVIEW);
      assert.equal(
        stats.inkBytesLoaded,
        0,
        `post-submit get loaded ${stats.inkBytesLoaded} bytes of ink_json`,
      );

      // Verify ink_json was still copied intact into prompts by SQL.
      stats.active = false;

      const storedInks = db.sql
        .exec<{ readonly review_page: number; readonly ink_json: string }>(
          "SELECT review_page, ink_json FROM prompts WHERE review_id = ? ORDER BY review_page",
          activeId,
        )
        .toArray();

      assert.deepEqual(
        Arr.map(storedInks, ({ ink_json, review_page }) => [review_page, ink_json]),
        Arr.map(pages, (page) => [page, largeInkFor(`active-review-c-p${page}`)]),
      );

      // 4. Comparing a later review with this one reads each page's ink once, to make its digest,
      // one page at a time; once the digests are kept, comparing again reads no ink at all.
      const laterId = stageReview("later-review-d");

      store.reviews.submit(paired.deviceId, laterId);

      const laterPages = db.sql
        .exec<{ readonly id: string; readonly review_id: string; readonly review_page: number }>(
          "SELECT id, review_id, review_page FROM prompts WHERE review_id = ? ORDER BY review_page",
          laterId,
        )
        .toArray();

      stats.active = true;
      reset();

      const compared = store.reviews.reading(laterPages);

      assert.ok(
        stats.maxInkBytesPerQuery <= INK_PAYLOAD_BYTES,
        `a comparison query loaded ${stats.maxInkBytesPerQuery} bytes of ink_json`,
      );
      assert.ok(
        Arr.every(laterPages, ({ id }) =>
          Str.includes(`changed since ${activeId}`)(compared.labels.get(id) ?? ""),
        ),
      );

      reset();

      const again = store.reviews.reading(laterPages);

      assert.equal(
        stats.inkBytesLoaded,
        0,
        `a cached comparison loaded ${stats.inkBytesLoaded} bytes of ink_json`,
      );
      assert.deepEqual([...again.labels], [...compared.labels]);

      // 5. Resolving the review must not load ink_json.
      store.markSeen(Arr.map(submitted.review.prompts, ({ id }) => id));
      stats.active = true;
      reset();

      const updated = store.update({
        documentId: published.documentId,
        baseRevision: 1,
        title: "Bounded Memory Plan",
        sections: Arr.makeBy(PAGES_PER_REVIEW, (index) => ({
          id: `sec-${index}`,
          title: `Section ${index}`,
          body: `Updated body ${index}.`,
        })),
        resolves: [activeId],
        note: "Resolved review",
      });

      assert.equal(updated.status, "updated");
      assert.equal(
        stats.inkBytesLoaded,
        0,
        `resolve loaded ${stats.inkBytesLoaded} bytes of ink_json`,
      );

      // 6. Expiry must not load ink_json and must process stale reviews one at a time.
      reset();
      const expiredBlobs = store.reviews.expireStale();

      assert.equal(expiredBlobs, 2 * PAGES_PER_REVIEW);
      assert.equal(
        stats.inkBytesLoaded,
        0,
        `expireStale loaded ${stats.inkBytesLoaded} bytes of ink_json`,
      );
      assert.ok(
        stats.maxStaleReviewsQueryRows <= 1,
        `expireStale loaded ${stats.maxStaleReviewsQueryRows} stale reviews at once`,
      );
      assert.equal(store.reviews.get(paired.deviceId, staleA).state, "expired");
      assert.equal(store.reviews.get(paired.deviceId, staleB).state, "expired");
      assert.equal(db.sql.exec("SELECT page FROM review_pages").toArray().length, 0);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);
  });
});
