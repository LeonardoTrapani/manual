// Whole-plan reviews in the workspace backup (backup.ts): the submitted ones, and which of their pages
// each annotation is. A review still being uploaded is left out, and so is the record of review PDFs,
// which is made again on demand. Backups made before reviews existed have neither file nor fields.

import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";

import type { SpaceSql, SqlNull } from "../core/sql.ts";
import { AppError } from "../core/errors.ts";
import { ReviewPageSchema } from "../protocol/device.ts";

const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u));

const PageIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** What a prompt's record says of its review. */
export const ReviewOfPrompt = Schema.Struct({
  review_id: Id.pipe(Schema.NullOr, Schema.optionalKey),
  review_page: PageIndex.pipe(Schema.NullOr, Schema.optionalKey),
});

export const ReviewRecord = Schema.Struct({
  id: Id,
  device_id: Schema.String,
  client_id: Schema.String,
  request_hash: Schema.String,
  state: Schema.Literal("submitted"),
  document_id: Id,
  session_id: Id,
  revision: Positive,
  file_sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  page_count: Positive,
  pages_map_json: Schema.String,
  expected_json: Schema.String,
  unreadable_json: Schema.String,
  /** The pages the user erased; left out by backups made before reviews of PDFs. */
  cleared_json: Schema.optionalKey(Schema.String),
  device_created_at: Schema.NullOr(Schema.String),
  created_at: Schema.Finite,
  updated_at: Schema.Finite,
  submitted_at: Schema.Finite,
  /**
   * The review's place in the order reviews were submitted in, which the times can not always tell;
   * left out by backups made before reviews had one.
   */
  submitted_seq: Positive.pipe(Schema.NullOr, Schema.optionalKey),
  /**
   * When an agent read the pages a review only erased; null while unread. Left out by backups made
   * before it was kept, whose erasures come back unread.
   */
  erasures_seen_at: Schema.Finite.pipe(Schema.NullOr, Schema.optionalKey),
});

export type ReviewRecord = typeof ReviewRecord.Type;

interface ReviewedPrompt extends Schema.Schema.Type<typeof ReviewOfPrompt> {
  readonly id: string;
  readonly device_id: string;
  readonly client_id: string;
  readonly session_id: string;
  readonly document_id: string | SqlNull;
  readonly revision: number | SqlNull;
  readonly section_id: string | SqlNull;
}

/** One bounded batch of the records to back up, always in the same order. */
export const reviewRecords = (
  db: SpaceSql,
  offset: number,
  limit: number,
  maxBytes: number,
): ReadonlyArray<ReviewRecord> =>
  db.sql
    .exec<ReviewRecord>(
      `WITH page AS (
       SELECT rowid, created_at, id,
              length(CAST(pages_map_json AS BLOB))
                + length(CAST(expected_json AS BLOB))
                + length(CAST(unreadable_json AS BLOB))
                + length(CAST(cleared_json AS BLOB)) + 512 AS approx_bytes
         FROM reviews
        WHERE state = 'submitted'
        ORDER BY created_at, id
        LIMIT ? OFFSET ?
     ),
     sized AS (
       SELECT rowid,
              row_number() OVER (ORDER BY created_at, id) AS rn,
              sum(approx_bytes) OVER (
                ORDER BY created_at, id
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
              ) AS running_bytes
         FROM page
     )
     SELECT r.id, r.device_id, r.client_id, r.request_hash, r.state, r.document_id, r.session_id, r.revision,
            r.file_sha256, r.page_count, r.pages_map_json, r.expected_json, r.unreadable_json,
            r.cleared_json, r.device_created_at, r.created_at, r.updated_at, r.submitted_at,
            r.submitted_seq, r.erasures_seen_at
       FROM reviews r
       JOIN sized s ON s.rowid = r.rowid
      WHERE s.rn = 1 OR s.running_bytes <= ?
      ORDER BY s.rn`,
      limit,
      offset,
      maxBytes,
    )
    .toArray();

const invalid = (message: string, cause?: unknown) =>
  new AppError({ status: 422, code: "invalid_backup", message, cause });

const ReviewJson = Schema.Struct({
  pages_map_json: ReviewPageSchema.pipe(Schema.Array, Schema.fromJsonString),
  expected_json: Schema.Struct({ page: PageIndex, clientId: Schema.String }).pipe(
    Schema.Array,
    Schema.fromJsonString,
  ),
  unreadable_json: Schema.Struct({ page: PageIndex, reason: Schema.String }).pipe(
    Schema.Array,
    Schema.fromJsonString,
  ),
  cleared_json: Schema.Struct({ page: PageIndex }).pipe(
    Schema.Array,
    Schema.fromJsonString,
    Schema.optionalKey,
  ),
});

interface ExpectedPageSpec {
  readonly clientId: string;
  /** None for a review of a PDF document or a local PDF, whose pages are no sections. */
  readonly sectionId: string | SqlNull;
}

/** The expected per-page contract (clientId + sectionId) for each page of a review. */
const pagesOf = (row: ReviewRecord) =>
  Effect.gen(function* () {
    const json = yield* Schema.decodeEffect(ReviewJson)(row).pipe(
      Effect.mapError((cause) => invalid(`Review ${row.id}: ${cause.message}`, cause)),
    );

    const expected = Arr.map(json.expected_json, ({ page }) => page);
    const expectedClientIds = Arr.map(json.expected_json, ({ clientId }) => clientId);
    const mapped = Arr.map(json.pages_map_json, ({ page }) => page);
    const expectedSet = new Set(expected);
    const mappedSet = new Set(mapped);
    const sectionless = mapped.length === 0;

    const cleared = json.cleared_json ?? [];

    if (expected.length === 0 && cleared.length === 0) {
      return yield* invalid(`Review ${row.id} has no pages`);
    }

    if (expectedSet.size !== expected.length) {
      return yield* invalid(`Review ${row.id} lists duplicate expected pages`);
    }

    if (new Set(expectedClientIds).size !== expectedClientIds.length) {
      return yield* invalid(`Review ${row.id} lists duplicate page clientIds`);
    }

    if (
      !sectionless &&
      (mappedSet.size !== mapped.length ||
        mappedSet.size !== expectedSet.size ||
        Arr.some(expected, (page) => !mappedSet.has(page)))
    ) {
      return yield* invalid(`Review ${row.id} maps other pages than it expects`);
    }

    if (Arr.some(expected, (page) => page >= row.page_count)) {
      return yield* invalid(`Review ${row.id} names a page outside page_count`);
    }

    const sectionByPage = new Map<number, string>(
      Arr.map(json.pages_map_json, ({ page, sectionId }) => [page, sectionId] as const),
    );

    const pages = new Map<number, ExpectedPageSpec>();

    for (const { clientId, page } of json.expected_json) {
      const sectionId = sectionless ? null : sectionByPage.get(page);

      if (sectionId === undefined) {
        return yield* invalid(`Review ${row.id} maps other pages than it expects`);
      }

      pages.set(page, { clientId, sectionId });
    }

    return pages;
  });

/**
 * Validates restored reviews one row at a time: each is of a revision in the backup, and has
 * exactly one annotation for each of its pages, matching its announced client id, mapped section,
 * revision, document, session and device.
 */
export const createReviewChecker = (revisionKeys: ReadonlySet<string>) => {
  /** The pages no annotation was seen for yet, by review. */
  const waiting = new Map<
    string,
    {
      readonly session: string;
      readonly document: string;
      readonly revision: number;
      readonly device: string;
      readonly pages: Map<number, ExpectedPageSpec>;
    }
  >();

  const addReview = (row: ReviewRecord) =>
    Effect.gen(function* () {
      if (waiting.has(row.id)) return yield* invalid(`Duplicate review id ${row.id}`);

      if (!revisionKeys.has(`${row.document_id}#${row.revision}`)) {
        return yield* invalid(`Review ${row.id} is of a revision that is not in the backup`);
      }

      const pages = yield* pagesOf(row);

      waiting.set(row.id, {
        session: row.session_id,
        document: row.document_id,
        revision: row.revision,
        device: row.device_id,
        pages,
      });
    });

  const checkPrompt = (row: ReviewedPrompt) => {
    const reviewId = row.review_id ?? null;
    const page = row.review_page ?? null;

    if (reviewId === null && page === null) return Effect.void;

    const review = waiting.get(reviewId ?? "");
    const expected = page === null ? undefined : review?.pages.get(page);

    if (
      review === undefined ||
      expected === undefined ||
      review.session !== row.session_id ||
      review.document !== row.document_id ||
      review.revision !== row.revision ||
      review.device !== row.device_id ||
      expected.clientId !== row.client_id ||
      expected.sectionId !== row.section_id ||
      page === null ||
      !review.pages.delete(page)
    ) {
      return Effect.fail(invalid(`Prompt ${row.id} does not match its review page`));
    }

    return Effect.void;
  };

  const finish = () => {
    for (const [id, { pages }] of waiting) {
      if (pages.size > 0) {
        return Effect.fail(invalid(`Review ${id} has fewer annotations than pages`));
      }
    }

    return Effect.void;
  };

  return { addReview, checkPrompt, finish };
};
