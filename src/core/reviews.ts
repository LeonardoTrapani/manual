// Whole-plan PDF reviews in the database. The device announces a review, uploads its pages one by one
// and submits it. Until then nothing but these tables knows of it; the submit turns every page into an
// ordinary annotation in one transaction, with one event for all of them.

import { DateTime, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";

import {
  ReviewPageSchema,
  SHA256_HEX,
  type ReviewCreateRequest,
  type ReviewPage,
  type ReviewPageMeta,
} from "../protocol/device.ts";
import type { StagedBlob } from "./blobs.ts";
import { first, type SpaceSql, type SqlNull } from "./sql.ts";
import type { DocSource } from "./document.ts";
import { AppError, conflict, notFound, unprocessable } from "./errors.ts";
import { CHANGED_PAGES_IN_EVENT, recordEvent } from "./eventLog.ts";
import { canonicalJson, newId, sha256 } from "./ids.ts";
import type { PromptRow, PromptSummaryRow } from "./store.ts";

/** An uploading review nobody touched for this long is over, and its pages are deleted. */
const REVIEW_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/** The most recent reviews the device gets in one list. */
const LISTED_REVIEWS = 20;

/** Max staged page rows deleted per batch during expiry, keeping memory bounded. */
const EXPIRY_PAGE_BATCH = 32;

type ReviewFileRow = {
  readonly sha256: string;
  readonly document_id: string;
  readonly revision: number;
  readonly byte_length: number;
  readonly page_count: number;
  readonly page_width: number;
  readonly page_height: number;
  readonly pages_json: string;
};

type ReviewRow = {
  readonly id: string;
  readonly device_id: string;
  readonly client_id: string;
  readonly request_hash: string;
  readonly state: "uploading" | "submitted" | "expired";
  readonly document_id: string;
  readonly session_id: string;
  readonly revision: number;
  readonly file_sha256: string;
  readonly page_count: number;
  /** The page map of the expected pages, as the server made it. */
  readonly pages_map_json: string;
  readonly expected_json: string;
  readonly unreadable_json: string;
  /** Pages erased since this tablet's earlier review of the same revision. */
  readonly cleared_json: string;
  readonly device_created_at: string | SqlNull;
  readonly created_at: number;
  readonly submitted_at: number | SqlNull;
};

/** What a review is of: a plan, a PDF an agent handed over, or a PDF only on the tablet. */
type ReviewedKind = "plan" | "pdf" | "local";

type ReviewPageMetaRow = {
  readonly client_id: string;
  readonly width: number;
  readonly height: number;
};

/** A review PDF the server made: what `review_files` records of it. */
export interface BuiltReviewFile {
  readonly sha256: string;
  readonly byteLength: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly pages: ReadonlyArray<ReviewPage>;
}

/** What identifies a page upload: the same values are the same upload, sent again. */
interface ReviewPageUpload {
  readonly deviceId: string;
  readonly reviewId: string;
  readonly page: number;
  readonly meta: ReviewPageMeta;
  readonly ink: Option.Option<string>;
  readonly image: Pick<StagedBlob, "sha256">;
}

/** What reviews need of the rest of the store. */
interface ReviewStorePorts<PromptView> {
  readonly requireRevision: (
    documentId: string,
    revision: number,
  ) => {
    readonly doc: {
      readonly id: string;
      readonly session_id: string;
      readonly latest_revision: number;
    };
    readonly row: { readonly revision: number; readonly created_at: number };
    readonly source: DocSource;
  };
  readonly putBlob: (blob: StagedBlob) => string;
  readonly promptView: (row: PromptSummaryRow) => PromptView;
  readonly unreadCount: (sessionId: string) => number;
  readonly documentKind: (documentId: string) => ReviewedKind;
  /** The uploaded PDF of a pdf document's revision: its digest, and its pages when known. */
  readonly pdfFile: (
    documentId: string,
    revision: number,
  ) => Option.Option<{ readonly sha256: string; readonly pageCount: number | SqlNull }>;
  /** The document that stands for a PDF only this tablet has, made the first time it is reviewed. */
  readonly localDocument: (
    deviceId: string,
    file: { readonly sha256: string; readonly title: string; readonly pageCount: number },
  ) => { readonly id: string; readonly session_id: string };
}

const pageMapOf = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(ReviewPageSchema)));

const ExpectedPage = Schema.Struct({ page: Schema.Int, clientId: Schema.String });

type ExpectedPage = typeof ExpectedPage.Type;

const expectedPagesOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ExpectedPage)),
);

const clearedOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ page: Schema.Int }))),
);

/** The pages a review says were erased; none in reviews from before `cleared` existed. */
const clearedPagesOf = (review: Pick<ReviewRow, "cleared_json">) =>
  Arr.map(stored(clearedOf(review.cleared_json)), ({ page }) => page);

const unreadablePagesOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ page: Schema.Int, reason: Schema.String }))),
);

/**
 * The pages a review changed, 1-based and ascending: those it marked, those it left out as
 * unreadable, and those it says were erased. Numbers only, for its event.
 */
const changedPagesOf = (
  review: Pick<ReviewRow, "expected_json" | "unreadable_json" | "cleared_json">,
) =>
  Arr.sort(
    Arr.dedupe(
      Arr.map(
        [
          ...Arr.map(stored(expectedPagesOf(review.expected_json)), ({ page }) => page),
          ...Arr.map(stored(unreadablePagesOf(review.unreadable_json)), ({ page }) => page),
          ...clearedPagesOf(review),
        ],
        (page) => page + 1,
      ),
    ),
    Order.Number,
  );

/** The value of a JSON column this module wrote itself. */
const stored = <A>(value: Option.Option<A>): A =>
  Option.getOrThrowWith(
    value,
    () => new AppError({ status: 500, code: "internal", message: "A stored review is damaged" }),
  );

/**
 * A review that only says which pages were erased, and that no agent has read: it counts as an
 * unread note in `manual_list`, the inbox and events. Columns of `reviews`, unqualified.
 */
export const UNSEEN_ERASURES =
  "state = 'submitted' AND expected_json = '[]' AND cleared_json != '[]' AND erasures_seen_at IS NULL";

/**
 * Gives the submitted reviews `which` picks places in the order reviews were submitted in, after
 * every number given before, in `order`. Migration 15 (migrations/0015_review_submission_order.sql)
 * holds it as it numbered the reviews then: `numberSubmitted("submitted_seq IS NULL", "submitted_at, rowid")`.
 */
export const numberSubmitted = (which: string, order: string) => `
  UPDATE reviews SET submitted_seq = numbered.seq
    FROM (SELECT rowid AS rid,
                 (SELECT last FROM review_sequence) + row_number() OVER (ORDER BY ${order}) AS seq
            FROM reviews WHERE state = 'submitted' AND ${which}) AS numbered
   WHERE reviews.rowid = numbered.rid;
  UPDATE review_sequence SET last = max(last, (SELECT coalesce(max(submitted_seq), 0) FROM reviews));
`;

/**
 * Numbers the reviews a restore just wrote, the only ones in a workspace that was empty, after every
 * number given before. A backup that keeps each review's place gives back its order exactly; one
 * from before it kept them leaves `submitted_seq` empty, and the times of submission decide.
 */
export const NUMBER_RESTORED_REVIEWS = numberSubmitted(
  "1",
  "submitted_seq IS NULL, submitted_seq, submitted_at, rowid",
);

/** Erasure-only reviews in one answer of `manual_annotations`. */
const ERASURES_PER_ANSWER = 50;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const isoOrNull = (ms: number | SqlNull): string | SqlNull => (ms === null ? null : iso(ms));

const isReviewId = Str.startsWith("rvw_");

const isUnread = (row: Pick<PromptRow, "status">) =>
  row.status === "received" || row.status === "delivered";

const isResolved = (row: Pick<PromptRow, "status" | "resolved_revision">) =>
  row.status === "resolved" || row.resolved_revision !== null;

const byPage = Order.mapInput(Order.Number, (entry: { readonly page: number }) => entry.page);

const hasRepeats = (values: ReadonlyArray<string | number>) => new Set(values).size < values.length;

/** The request with its pages in page order, so that their order in the body means nothing. */
const normalized = (body: ReviewCreateRequest) => {
  const pages = Arr.sort(body.pages, byPage);
  const unreadable = Arr.sort(body.unreadable ?? [], byPage);
  const cleared = Arr.sort(body.cleared ?? [], byPage);
  const named = Arr.map([...pages, ...unreadable, ...cleared], (entry) => entry.page);

  if (hasRepeats(named)) return unprocessable("invalid_review", "A page is named twice");

  if (pages.length === 0 && cleared.length === 0) {
    return unprocessable("invalid_review", "A review names a marked page, or an erased one");
  }

  if (hasRepeats(Arr.map(pages, (entry) => entry.clientId))) {
    return unprocessable("invalid_review", "Two pages have the same clientId");
  }

  const { createdAt, documentId, fileSha256, pageCount, revision, source, title } = body;

  // Fields older tablets never send stay out of the hash, so that their retries match.
  const hash = sha256(
    canonicalJson({
      createdAt: createdAt ?? null,
      documentId,
      revision,
      source,
      title,
      pageCount,
      fileSha256,
      pages,
      unreadable,
      cleared: body.cleared === undefined ? undefined : cleared,
    }),
  );

  return { pages, unreadable, cleared, lastPage: Math.max(...named), hash };
};

const uploadHash = ({ image, ink, meta }: ReviewPageUpload) =>
  sha256(Arr.join([canonicalJson(meta), Option.getOrElse(ink, () => ""), image.sha256], "\n"));

const incomplete = (message: string, missing: ReadonlyArray<number>) =>
  new AppError({ status: 409, code: "review_incomplete", message, details: { missing } });

export const reviewTables = <PromptView>(
  db: SpaceSql,
  now: () => number,
  ports: ReviewStorePorts<PromptView>,
) => {
  // ---------------------------------------------------------------- the PDF files

  const fileView = (file: ReviewFileRow) => {
    const { doc, row, source } = ports.requireRevision(file.document_id, file.revision);

    return {
      documentId: doc.id,
      sessionId: doc.session_id,
      title: source.title,
      revision: row.revision,
      latestRevision: doc.latest_revision,
      createdAt: iso(row.created_at),
      sha256: file.sha256,
      byteLength: file.byte_length,
      pageCount: file.page_count,
      pageWidth: file.page_width,
      pageHeight: file.page_height,
      pages: stored(pageMapOf(file.pages_json)),
      pdf: `/v1/device/documents/${doc.id}/revisions/${row.revision}/review.pdf`,
    };
  };

  const fileByHash = (hash: string) =>
    fileView(
      first(db.sql.exec<ReviewFileRow>("SELECT * FROM review_files WHERE sha256 = ?", hash)) ??
        notFound("Review file"),
    );

  /** The file recorded last for the revision, if it was ever made. */
  const latestFile = (documentId: string, revision: number) =>
    Option.map(
      Option.fromUndefinedOr(
        first(
          db.sql.exec<ReviewFileRow>(
            "SELECT * FROM review_files WHERE document_id = ? AND revision = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
            documentId,
            revision,
          ),
        ),
      ),
      fileView,
    );

  /** Records a file next to the revision's older ones, which tablets may still hold. */
  const recordFile = (documentId: string, revision: number, built: BuiltReviewFile) => {
    db.sql.exec(
      `INSERT INTO review_files
         (sha256, document_id, revision, byte_length, page_count, page_width, page_height, pages_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (sha256) DO UPDATE SET created_at = excluded.created_at`,
      built.sha256,
      documentId,
      revision,
      built.byteLength,
      built.pages.length,
      built.pageWidth,
      built.pageHeight,
      canonicalJson(built.pages),
      now(),
    );

    return fileByHash(built.sha256);
  };

  // ---------------------------------------------------------------- reading reviews

  const reviewRow = (id: string) =>
    first(db.sql.exec<ReviewRow>("SELECT * FROM reviews WHERE id = ?", id));

  /** Another device's review does not exist for this one. */
  const ownReview = (deviceId: string, id: string): ReviewRow =>
    first(
      db.sql.exec<ReviewRow>("SELECT * FROM reviews WHERE id = ? AND device_id = ?", id, deviceId),
    ) ?? notFound("Review");

  const promptsOf = (reviewId: string) =>
    db.sql
      .exec<PromptSummaryRow>(
        `SELECT id, client_id, kind, status, session_id, document_id, revision, section_id,
              resolved_revision, created_at
         FROM prompts WHERE review_id = ? ORDER BY review_page`,
        reviewId,
      )
      .toArray();

  const uploadedPageNumbers = (reviewId: string) =>
    Arr.map(
      db.sql
        .exec<{ readonly page: number }>(
          "SELECT page FROM review_pages WHERE review_id = ? ORDER BY page",
          reviewId,
        )
        .toArray(),
      ({ page }) => page,
    );

  const view = (review: ReviewRow) => {
    const submitted = review.state === "submitted";
    const prompts = submitted ? promptsOf(review.id) : [];
    const expected = Arr.map(stored(expectedPagesOf(review.expected_json)), ({ page }) => page);

    const received = submitted ? expected : uploadedPageNumbers(review.id);

    const revisions = Arr.filterMap(prompts, (prompt) =>
      Result.fromNullishOr(prompt.resolved_revision, () => undefined),
    );

    const resolved = revisions.length > 0 && revisions.length === prompts.length;

    const local = ports.documentKind(review.document_id) === "local";

    return {
      id: review.id,
      clientId: review.client_id,
      state: review.state,
      /** "local" for a PDF only the tablet has; "manual" for a document Manual sent. */
      source: local ? "local" : "manual",
      title: titleOf(review),
      documentId: review.document_id,
      sessionId: review.session_id,
      revision: review.revision,
      fileSha256: review.file_sha256,
      pageCount: review.page_count,
      expected,
      received,
      missing: Arr.difference(expected, received),
      unreadable: stored(unreadablePagesOf(review.unreadable_json)),
      cleared: Arr.map(clearedPagesOf(review), (page) => ({ page })),
      prompts: Arr.map(prompts, ports.promptView),
      resolvedRevision: resolved ? Math.max(...revisions) : null,
      createdAt: iso(review.created_at),
      submittedAt: isoOrNull(review.submitted_at),
    };
  };

  const get = (deviceId: string, id: string) => view(ownReview(deviceId, id));

  /** The device's reviews, of one document or of all, newest first. */
  const list = (deviceId: string, documentId: Option.Option<string>) =>
    Arr.map(
      db.sql
        .exec<ReviewRow>(
          `SELECT * FROM reviews WHERE device_id = ? AND document_id = coalesce(?, document_id)
          ORDER BY created_at DESC, rowid DESC LIMIT ?`,
          deviceId,
          Option.getOrNull(documentId),
          LISTED_REVIEWS,
        )
        .toArray(),
      view,
    );

  // ---------------------------------------------------------------- expiry

  /**
   * Ends the uploading reviews whose time is up and returns how many images that deleted. Only their
   * rows: bytes kept elsewhere are orphans from then on (see `Blobs.scheduleSweep`).
   */
  const expireStale = (): number =>
    db.transactionSync(() => {
      const t = now();
      const cutoff = t - REVIEW_EXPIRY_MS;
      let deleted = 0;

      for (;;) {
        const stale = first(
          db.sql.exec<{ readonly id: string }>(
            "SELECT id FROM reviews WHERE state = 'uploading' AND updated_at <= ? LIMIT 1",
            cutoff,
          ),
        );

        if (stale === undefined) return deleted;

        for (;;) {
          const batch = db.sql
            .exec<{ readonly page: number; readonly image_blob_id: string }>(
              "SELECT page, image_blob_id FROM review_pages WHERE review_id = ? ORDER BY page LIMIT ?",
              stale.id,
              EXPIRY_PAGE_BATCH,
            )
            .toArray();

          if (batch.length === 0) break;

          for (const { image_blob_id, page } of batch) {
            db.sql.exec(
              "DELETE FROM review_pages WHERE review_id = ? AND page = ?",
              stale.id,
              page,
            );
            db.sql.exec("DELETE FROM blobs WHERE id = ?", image_blob_id);
            deleted += 1;
          }
        }

        db.sql.exec(
          "UPDATE reviews SET state = 'expired', updated_at = ? WHERE id = ?",
          t,
          stale.id,
        );
      }
    });

  /** When the next uploading review that holds images expires, if nobody touches it. */
  const nextExpiry = () =>
    Option.map(
      Option.fromNullishOr(
        first(
          db.sql.exec<{ readonly at: number | SqlNull }>(
            `SELECT min(updated_at) AS at FROM reviews
            WHERE state = 'uploading' AND id IN (SELECT review_id FROM review_pages)`,
          ),
        )?.at,
      ),
      (touched) => touched + REVIEW_EXPIRY_MS,
    );

  // ---------------------------------------------------------------- sending one

  /** A page becomes a prompt with its own clientId, which no other prompt of the device may have. */
  const requireUnusedClientId = (deviceId: string, { clientId, page }: ExpectedPage) => {
    const taken = first(
      db.sql.exec(
        "SELECT 1 FROM prompts WHERE device_id = ? AND client_id = ?",
        deviceId,
        clientId,
      ),
    );

    if (taken === undefined) return;

    conflict(
      "idempotency_conflict",
      `The clientId of page ${page} was already used for another prompt`,
    );
  };

  const touch = (id: string) =>
    db.sql.exec("UPDATE reviews SET state = 'uploading', updated_at = ? WHERE id = ?", now(), id);

  /** The tablet's page count, checked against the server's when both are known. */
  const pagesOf = (server: number | SqlNull, device: Option.Option<number>) => {
    if (server === null) {
      return Option.getOrElse(device, () =>
        unprocessable(
          "page_count_required",
          "The server could not count this PDF's pages: send pageCount, the tablet's own count",
        ),
      );
    }

    if (Option.exists(device, (count) => count !== server)) {
      return conflict(
        "page_count_mismatch",
        `The PDF has ${server} pages, not ${Option.getOrElse(device, () => server)}: the tablet's file is not this revision`,
      );
    }

    return server;
  };

  /** What a review is of: its document, session, revision, file and pages, by its source. */
  const reviewTarget = (deviceId: string, body: ReviewCreateRequest) => {
    if (body.source === "local") {
      if (body.documentId !== undefined || body.revision !== undefined) {
        return unprocessable(
          "invalid_review",
          "A review of a local PDF has no documentId or revision",
        );
      }

      if (body.title === undefined || body.pageCount === undefined) {
        return unprocessable(
          "invalid_review",
          "A review of a local PDF names its title and pageCount",
        );
      }

      // The digest becomes a row a backup carries and a restore checks: it is checked as restore
      // checks it, before anything is written.
      if (!SHA256_HEX.test(body.fileSha256)) {
        return unprocessable(
          "invalid_review",
          "A local PDF's fileSha256 is its SHA-256 in 64 lowercase hex digits",
        );
      }

      const doc = ports.localDocument(deviceId, {
        sha256: body.fileSha256,
        title: body.title,
        pageCount: body.pageCount,
      });

      return {
        documentId: doc.id,
        sessionId: doc.session_id,
        revision: 1,
        fileSha256: body.fileSha256,
        pageCount: body.pageCount,
        pageMap: [],
      };
    }

    if (body.documentId === undefined || body.revision === undefined) {
      return unprocessable(
        "invalid_review",
        'Name documentId and revision, or send source "local" for a PDF that is only on the tablet',
      );
    }

    const { doc } = ports.requireRevision(body.documentId, body.revision);
    const kind = ports.documentKind(doc.id);

    if (kind === "local") {
      return unprocessable(
        "invalid_review",
        'A local PDF is reviewed with source "local", its title and fileSha256',
      );
    }

    if (kind === "pdf") {
      const pdf = Option.getOrElse(
        Option.filter(
          ports.pdfFile(doc.id, body.revision),
          (file) => file.sha256 === body.fileSha256,
        ),
        () =>
          conflict(
            "review_file_unknown",
            "fileSha256 is not the PDF of this document and revision",
          ),
      );

      return {
        documentId: doc.id,
        sessionId: doc.session_id,
        revision: body.revision,
        fileSha256: pdf.sha256,
        pageCount: pagesOf(pdf.pageCount, Option.fromUndefinedOr(body.pageCount)),
        pageMap: [],
      };
    }

    const file =
      first(
        db.sql.exec<ReviewFileRow>(
          "SELECT * FROM review_files WHERE sha256 = ? AND document_id = ? AND revision = ?",
          body.fileSha256,
          doc.id,
          body.revision,
        ),
      ) ??
      conflict(
        "review_file_unknown",
        "fileSha256 is not a review PDF of this document and revision",
      );

    return {
      documentId: doc.id,
      sessionId: doc.session_id,
      revision: body.revision,
      fileSha256: file.sha256,
      pageCount: pagesOf(file.page_count, Option.fromUndefinedOr(body.pageCount)),
      pageMap: stored(pageMapOf(file.pages_json)),
    };
  };

  /**
   * Whether a page has no ink to erase: in this device's submitted reviews of the document and
   * revision, the newest that marked the page or erased it did not mark it (or there is none).
   */
  const notMarkedBefore = (
    deviceId: string,
    documentId: string,
    revision: number,
    page: number,
  ) => {
    const latest = first(
      db.sql.exec<{ readonly marked: number }>(
        `SELECT EXISTS (SELECT 1 FROM prompts p WHERE p.review_id = r.id AND p.review_page = ?) AS marked
         FROM reviews r
        WHERE r.device_id = ? AND r.document_id = ? AND r.revision = ? AND r.state = 'submitted'
          AND (EXISTS (SELECT 1 FROM prompts p WHERE p.review_id = r.id AND p.review_page = ?)
               OR EXISTS (SELECT 1 FROM json_each(r.cleared_json) c WHERE json_extract(c.value, '$.page') = ?))
        ORDER BY r.submitted_at DESC, r.rowid DESC LIMIT 1`,
        page,
        deviceId,
        documentId,
        revision,
        page,
        page,
      ),
    );

    return latest?.marked !== 1;
  };

  /** Announces a review. The same request again is the same review, reopened if it had expired. */
  const begin = (deviceId: string, body: ReviewCreateRequest) =>
    db.transactionSync(() => {
      const request = normalized(body);

      const existing = first(
        db.sql.exec<ReviewRow>(
          "SELECT * FROM reviews WHERE device_id = ? AND client_id = ?",
          deviceId,
          body.clientId,
        ),
      );

      if (existing !== undefined) {
        if (existing.request_hash !== request.hash) {
          return conflict("idempotency_conflict", "clientId was already used for another review");
        }

        if (existing.state !== "submitted") touch(existing.id);

        return { review: get(deviceId, existing.id), replayed: true };
      }

      const target = reviewTarget(deviceId, body);

      if (request.lastPage >= target.pageCount) {
        return unprocessable("invalid_review", `The PDF has ${target.pageCount} pages`);
      }

      for (const page of request.pages) requireUnusedClientId(deviceId, page);

      const unmarked = Arr.filter(request.cleared, ({ page }) =>
        notMarkedBefore(deviceId, target.documentId, target.revision, page),
      );

      if (Arr.isReadonlyArrayNonEmpty(unmarked)) {
        const numbers = Arr.map(unmarked, ({ page }) => page);
        const many = numbers.length > 1;

        return unprocessable(
          "invalid_cleared",
          `${many ? "Pages" : "Page"} ${pageList(numbers)} had no earlier marks from this tablet to erase`,
          { pages: numbers },
        );
      }

      const expected = new Set(Arr.map(request.pages, ({ page }) => page));
      const pageMap = Arr.filter(target.pageMap, ({ page }) => expected.has(page));
      const id = newId("rvw");
      const t = now();

      db.sql.exec(
        `INSERT INTO reviews
           (id, device_id, client_id, request_hash, state, document_id, session_id, revision, file_sha256,
            page_count, pages_map_json, expected_json, unreadable_json, cleared_json, device_created_at,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        deviceId,
        body.clientId,
        request.hash,
        target.documentId,
        target.sessionId,
        target.revision,
        target.fileSha256,
        target.pageCount,
        canonicalJson(pageMap),
        canonicalJson(request.pages),
        canonicalJson(request.unreadable),
        canonicalJson(request.cleared),
        body.createdAt ?? null,
        t,
        t,
      );

      return { review: get(deviceId, id), replayed: false };
    });

  /**
   * The review, if this page is already in it; a conflict if it is there with other content. Lets a
   * caller answer a retry before it stores any bytes again.
   */
  const replayedPage = (upload: ReviewPageUpload) => {
    const { deviceId, meta, page, reviewId } = upload;
    const review = ownReview(deviceId, reviewId);

    const expected = Arr.findFirst(
      stored(expectedPagesOf(review.expected_json)),
      (entry) => entry.page === page,
    );

    if (review.state === "expired") {
      throw incomplete("The review expired: begin it again", view(review).missing);
    }

    if (Option.isNone(expected)) {
      return review.state === "submitted"
        ? conflict("review_submitted", `The review was submitted without page ${page}`)
        : unprocessable("invalid_review", `Page ${page} is not one of the review's pages`);
    }

    if (expected.value.clientId !== meta.clientId) {
      return unprocessable("invalid_review", `clientId is not the one announced for page ${page}`);
    }

    const existing = first(
      db.sql.exec<{ readonly request_hash: string }>(
        review.state === "submitted"
          ? "SELECT request_hash FROM prompts WHERE review_id = ? AND review_page = ?"
          : "SELECT request_hash FROM review_pages WHERE review_id = ? AND page = ?",
        reviewId,
        page,
      ),
    );

    if (existing === undefined) return Option.none();

    return existing.request_hash === uploadHash(upload)
      ? Option.some(view(review))
      : conflict("idempotency_conflict", `Page ${page} was already uploaded with other content`);
  };

  const addPage = (upload: Omit<ReviewPageUpload, "image"> & { readonly image: StagedBlob }) =>
    db.transactionSync(() => {
      const replayed = replayedPage(upload);

      if (Option.isSome(replayed)) return { review: replayed.value, replayed: true };

      db.sql.exec(
        `INSERT INTO review_pages
           (review_id, page, client_id, request_hash, width, height, ink_json, image_blob_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        upload.reviewId,
        upload.page,
        upload.meta.clientId,
        uploadHash(upload),
        upload.meta.page.width,
        upload.meta.page.height,
        Option.getOrNull(upload.ink),
        ports.putBlob(upload.image),
        now(),
      );
      touch(upload.reviewId);

      return { review: get(upload.deviceId, upload.reviewId), replayed: false };
    });

  /** Makes one uploaded page an annotation, copying ink_json and image_blob_id inside SQL. */
  const promptFrom = (review: ReviewRow, page: number, sectionId: string | SqlNull, t: number) => {
    const uploaded = first(
      db.sql.exec<ReviewPageMetaRow>(
        "SELECT client_id, width, height FROM review_pages WHERE review_id = ? AND page = ?",
        review.id,
        page,
      ),
    );

    if (uploaded === undefined) {
      throw new AppError({
        status: 500,
        code: "internal",
        message: "A staged review page is missing",
      });
    }

    requireUnusedClientId(review.device_id, { page, clientId: uploaded.client_id });

    const id = newId("ann");

    db.sql.exec(
      `INSERT INTO prompts
         (id, device_id, client_id, request_hash, session_id, kind, document_id, revision, section_id,
          meta_json, ink_json, image_blob_id, status, device_created_at, created_at, review_id, review_page)
       SELECT ?, ?, client_id, request_hash, ?, 'page', ?, ?, ?, ?, ink_json, image_blob_id,
              'received', ?, ?, ?, ?
         FROM review_pages WHERE review_id = ? AND page = ?`,
      id,
      review.device_id,
      review.session_id,
      review.document_id,
      review.revision,
      sectionId,
      canonicalJson({
        page: {
          fileKind: "DOC",
          page,
          width: uploaded.width,
          height: uploaded.height,
        },
        rect: null,
        text: null,
      }),
      review.device_created_at,
      t,
      review.id,
      page,
      review.id,
      page,
    );

    return { id, sectionId };
  };

  /** Hands the whole review over, or nothing of it. Once it is submitted this changes nothing. */
  const submit = (deviceId: string, reviewId: string) =>
    db.transactionSync(() => {
      const review = ownReview(deviceId, reviewId);

      if (review.state === "submitted") {
        return { review: view(review), replayed: true };
      }

      const { missing } = view(review);

      if (missing.length > 0) throw incomplete("Pages of the review are missing", missing);

      const t = now();
      const pageMap = stored(pageMapOf(review.pages_map_json));

      // A plan's pages belong to its sections; a PDF's pages to no section.
      const sections: ReadonlyArray<{
        readonly page: number;
        readonly sectionId: string | SqlNull;
      }> =
        pageMap.length > 0
          ? pageMap
          : Arr.map(stored(expectedPagesOf(review.expected_json)), ({ page }) => ({
              page,
              sectionId: null,
            }));

      // Every expected page is staged; copy them one by one without pulling ink_json into JS.
      const prompts = Arr.map(sections, ({ page, sectionId }) =>
        promptFrom(review, page, sectionId, t),
      );

      db.sql.exec("DELETE FROM review_pages WHERE review_id = ?", reviewId);
      db.sql.exec(
        "UPDATE reviews SET state = 'submitted', submitted_at = ?, updated_at = ? WHERE id = ?",
        t,
        t,
        reviewId,
      );
      // Its place in the order reviews were submitted in: the inbox follows it, not when it began.
      db.sql.exec("UPDATE review_sequence SET last = last + 1");
      db.sql.exec(
        "UPDATE reviews SET submitted_seq = (SELECT last FROM review_sequence) WHERE id = ?",
        reviewId,
      );
      db.sql.exec("UPDATE sessions SET updated_at = ? WHERE id = ?", t, review.session_id);

      // One event for the review: it names the first page, and its reader gets all of them. A review
      // that only says which pages were erased has no page to name: its event names the review.
      // Optional fields, added to the published schema later, name the review and every page it
      // changed (1-based, erasures included): numbers only, and only here, once, on acceptance.
      const named = Option.orElse(
        Option.map(Arr.head(prompts), (first) => ({ id: first.id, sectionId: first.sectionId })),
        () =>
          Option.some({ id: review.id, sectionId: null }).pipe(
            Option.filter(() => clearedPagesOf(review).length > 0),
          ),
      );

      const changed = changedPagesOf(review);

      for (const first of Option.toArray(named)) {
        recordEvent(db, t, {
          name: "annotation.created",
          sessionId: Option.some(review.session_id),
          documentId: Option.some(review.document_id),
          data: {
            annotationId: first.id,
            sessionId: review.session_id,
            deviceId,
            kind: "page",
            documentId: review.document_id,
            revision: review.revision,
            sectionId: first.sectionId,
            pendingAnnotations: ports.unreadCount(review.session_id),
            reviewId: review.id,
            changedPages: Arr.take(changed, CHANGED_PAGES_IN_EVENT),
            changedPageCount: changed.length,
          },
        });
      }

      return { review: get(deviceId, reviewId), replayed: false };
    });

  // ---------------------------------------------------------------- agent side

  /** Which review an annotation is a page of, and what that page showed. */
  const pageOf = (prompt: Pick<PromptRow, "review_id" | "review_page">) =>
    Option.gen(function* () {
      const id = yield* Option.fromNullOr(prompt.review_id);
      const review = yield* Option.fromUndefinedOr(reviewRow(id));
      const pageMap = stored(pageMapOf(review.pages_map_json));
      const unreadable = stored(unreadablePagesOf(review.unreadable_json));

      // A PDF's pages are no sections: the page number is all there is to say.
      if (Arr.isReadonlyArrayEmpty(pageMap)) {
        const pages = Arr.map(stored(expectedPagesOf(review.expected_json)), ({ page }) => page);
        const page = yield* Arr.findFirst(pages, (page) => page === prompt.review_page);

        return { id, page, pageCount: review.page_count, pages, unreadable };
      }

      const source = yield* Arr.findFirst(pageMap, ({ page }) => page === prompt.review_page);

      return {
        id,
        page: source.page,
        pageCount: review.page_count,
        pages: Arr.map(pageMap, ({ page }) => page),
        unreadable,
        source,
      };
    });

  /** The reviews these annotations belong to, and how much of each is in this answer or unread. */
  const summaries = (answered: ReadonlyArray<Pick<PromptRow, "review_id">>) => {
    const ids = Arr.filterMap(answered, (prompt) =>
      Result.fromNullishOr(prompt.review_id, () => undefined),
    );

    return Arr.filterMap(Arr.dedupe(ids), (id) =>
      Result.map(
        Result.fromNullishOr(reviewRow(id), () => undefined),
        (review) => {
          const prompts = promptsOf(id);

          return {
            id,
            documentId: review.document_id,
            revision: review.revision,
            annotationIds: Arr.map(prompts, (prompt) => prompt.id),
            returned: Arr.filter(ids, (other) => other === id).length,
            unread: Arr.filter(prompts, isUnread).length,
            unreadable: stored(unreadablePagesOf(review.unreadable_json)),
          };
        },
      ),
    );
  };

  const annotationsOf = (
    sessionId: string,
    documentId: Option.Option<string>,
    reviewId: string,
  ) => {
    const review = reviewRow(reviewId);

    // A review is answered by its own document's next revision. A local PDF's has none Manual could
    // revise: a new document in that review's own session answers it instead.
    const answeredBy = (reviewed: string) =>
      Option.match(documentId, {
        onSome: (answer) => answer === reviewed,
        onNone: () =>
          first(
            db.sql.exec<{ readonly kind: string }>(
              "SELECT kind FROM documents WHERE id = ?",
              reviewed,
            ),
          )?.kind === "local",
      });

    const prompts =
      review !== undefined && review.session_id === sessionId && answeredBy(review.document_id)
        ? Arr.filter(
            promptsOf(reviewId),
            (prompt) =>
              prompt.session_id === sessionId && prompt.document_id === review.document_id,
          )
        : [];

    if (prompts.length === 0) {
      return unprocessable(
        "invalid_resolves",
        Option.isSome(documentId)
          ? `Review ${reviewId} does not belong to document ${documentId.value} in session ${sessionId}`
          : `Review ${reviewId} can only be resolved by an update to its own document, or, for a local PDF, by a new document in the review's own session (pass its sessionId)`,
      );
    }

    const unread = Arr.filter(prompts, isUnread);

    if (unread.length > 0) {
      return unprocessable(
        "review_unread",
        `${unread.length} of ${prompts.length} pages of review ${reviewId} are unread: read them with manual_annotations first`,
        { reviewId, unread: Arr.map(unread, (prompt) => prompt.id) },
      );
    }

    const resolved = Arr.filter(prompts, isResolved);

    if (resolved.length > 0) {
      const revisions = Arr.filterMap(resolved, (prompt) =>
        Result.fromNullishOr(prompt.resolved_revision, () => undefined),
      );

      throw new AppError({
        status: 409,
        code: "review_already_resolved",
        message: `Review ${reviewId} was already resolved`,
        details: {
          reviewId,
          resolvedRevision: revisions.length > 0 ? Math.max(...revisions) : null,
        },
      });
    }

    return Arr.map(prompts, (prompt) => prompt.id);
  };

  const reviewIdOf = (id: string): Option.Option<string> =>
    isReviewId(id)
      ? Option.some(id)
      : Option.fromNullishOr(
          first(
            db.sql.exec<{ readonly review_id: string | SqlNull }>(
              "SELECT review_id FROM prompts WHERE id = ?",
              id,
            ),
          )?.review_id,
        );

  /**
   * `resolves` with every review id — and every annotation id belonging to a review — replaced by
   * all annotations of that review, enforcing the same review rules for both.
   */
  const expandResolves = (
    sessionId: string,
    documentId: Option.Option<string>,
    ids: ReadonlyArray<string>,
  ) =>
    Arr.dedupe(
      Arr.flatMap(ids, (id) =>
        Option.match(reviewIdOf(id), {
          onNone: () => [id],
          onSome: (reviewId) => annotationsOf(sessionId, documentId, reviewId),
        }),
      ),
    );

  /** Warnings for any mentioned review whose full page set is not present in this answer. */
  const incompleteWarnings = (
    answered: ReadonlyArray<Pick<PromptRow, "id" | "review_id" | "review_page">>,
    status: "pending" | "unresolved" | "all",
  ): ReadonlyArray<string> => {
    const reviewIds = Arr.dedupe(
      Arr.filterMap(answered, (prompt) => Result.fromNullishOr(prompt.review_id, () => undefined)),
    );

    return Arr.filterMap(reviewIds, (id) => {
      const prompts = db.sql
        .exec<{
          readonly id: string;
          readonly review_page: number;
          readonly status: PromptRow["status"];
        }>(
          "SELECT id, review_page, status FROM prompts WHERE review_id = ? ORDER BY review_page",
          id,
        )
        .toArray();

      if (prompts.length === 0) return Result.failVoid;

      const returnedRows = Arr.filter(answered, (prompt) => prompt.review_id === id);
      const returnedIds = new Set(Arr.map(returnedRows, (prompt) => prompt.id));
      const missing = Arr.filter(prompts, (prompt) => !returnedIds.has(prompt.id));

      if (missing.length === 0) return Result.failVoid;

      const lastReturned = Arr.last(returnedRows);

      if (Option.isNone(lastReturned)) return Result.failVoid;

      const lastPage = lastReturned.value.review_page ?? -1;
      const missingPages = Arr.map(missing, (prompt) => prompt.review_page);
      const pageList = Arr.join(Arr.map(missingPages, String), ", ");
      const missingAfter = Arr.filter(missing, (prompt) => prompt.review_page > lastPage);
      const missingBefore = Arr.filter(missing, (prompt) => prompt.review_page < lastPage);
      const unread = Arr.filter(prompts, isUnread).length;
      const followStatus = status === "all" ? "all" : "unresolved";

      if (
        status === "pending" &&
        missingAfter.length > 0 &&
        missingBefore.length === 0 &&
        Arr.every(missingAfter, isUnread)
      ) {
        return Result.succeed(
          `Review ${id} is not complete: ${missing.length} of its ${prompts.length} pages are missing from this answer (pages ${pageList}; ${unread} unread). Call manual_annotations({"reviewId":"${id}"}) until every page is read before you revise the document.`,
        );
      }

      const nextCall = `manual_annotations({"reviewId":"${id}","status":"${followStatus}","after":"${lastReturned.value.id}"})`;
      const startCall = `manual_annotations({"reviewId":"${id}","status":"${followStatus}"})`;

      if (missingAfter.length > 0 && missingBefore.length === 0) {
        return Result.succeed(
          `Review ${id} is not complete: ${missing.length} of its ${prompts.length} pages are missing from this answer (pages ${pageList}). Call ${nextCall} to read the rest before you revise the document.`,
        );
      }

      if (missingAfter.length > 0) {
        return Result.succeed(
          `Review ${id} is not complete: ${missing.length} of its ${prompts.length} pages are missing from this answer (pages ${pageList}). Call ${nextCall} for the next pages, or ${startCall} to read from the start.`,
        );
      }

      return Result.succeed(
        `Review ${id} is not complete: ${missing.length} of its ${prompts.length} pages are missing from this answer (pages ${pageList}). Call ${startCall} to read from the start.`,
      );
    });
  };

  // ---------------------------------------------------------------- what the agent is told

  /**
   * What a note's page is made of: its image's digest and its ink's. Computed once and kept, so that
   * comparing review pages never holds more than one page's ink, and once kept reads none. Submission
   * copies the ink inside SQL without reading it, so the digest is made here, on the first comparison.
   */
  const contentSha = (promptId: string): Option.Option<string> =>
    Option.gen(function* () {
      const row = yield* Option.fromUndefinedOr(
        first(
          db.sql.exec<{
            readonly content_sha256: string | SqlNull;
            readonly image_sha256: string | SqlNull;
          }>(
            `SELECT p.content_sha256, b.sha256 AS image_sha256
             FROM prompts p LEFT JOIN blobs b ON b.id = p.image_blob_id WHERE p.id = ?`,
            promptId,
          ),
        ),
      );

      if (row.content_sha256 !== null) return row.content_sha256;

      const imageSha = yield* Option.fromNullOr(row.image_sha256);

      const ink = first(
        db.sql.exec<{ readonly ink_json: string | SqlNull }>(
          "SELECT ink_json FROM prompts WHERE id = ?",
          promptId,
        ),
      )?.ink_json;

      const content = sha256(`${imageSha}\n${sha256(ink ?? "")}`);

      db.sql.exec("UPDATE prompts SET content_sha256 = ? WHERE id = ?", content, promptId);

      return content;
    });

  /** The review the same device submitted last before this one, of the same document revision. */
  const earlierReview = (review: ReviewRow): Option.Option<string> =>
    Option.map(
      Option.fromUndefinedOr(
        first(
          db.sql.exec<{ readonly id: string }>(
            `SELECT id FROM reviews
            WHERE device_id = ? AND document_id = ? AND revision = ? AND state = 'submitted' AND id <> ?
              AND (submitted_at < ? OR (submitted_at = ? AND rowid < (SELECT rowid FROM reviews WHERE id = ?)))
            ORDER BY submitted_at DESC, rowid DESC LIMIT 1`,
            review.device_id,
            review.document_id,
            review.revision,
            review.id,
            review.submitted_at ?? 0,
            review.submitted_at ?? 0,
            review.id,
          ),
        ),
      ),
      ({ id }) => id,
    );

  const titleOf = (review: ReviewRow) =>
    Result.getOrElse(
      Result.try(() => ports.requireRevision(review.document_id, review.revision).source.title),
      () => review.document_id,
    );

  /**
   * One page compared with its latest state before this review: the newest earlier review of the
   * same device, document and revision that marked the page or erased it. Reviews are incremental,
   * so that is not always the review just before: page 1 changed after a review of page 2 alone is
   * changed since the review that marked it, and a page marked after it was erased is new again.
   */
  const sinceEarlier = (
    review: ReviewRow,
    page: number,
    sha: Option.Option<string>,
  ): Option.Option<{ readonly kind: "changed" | "unchanged" | "new"; readonly since: string }> => {
    const prior = first(
      db.sql.exec<{ readonly id: string; readonly prompt_id: string | SqlNull }>(
        `SELECT r.id,
              (SELECT p.id FROM prompts p WHERE p.review_id = r.id AND p.review_page = ?) AS prompt_id
         FROM reviews r
        WHERE r.device_id = ? AND r.document_id = ? AND r.revision = ? AND r.state = 'submitted'
          AND r.id <> ?
          AND (r.submitted_at < ? OR (r.submitted_at = ? AND r.rowid < (SELECT rowid FROM reviews WHERE id = ?)))
          AND (EXISTS (SELECT 1 FROM prompts p WHERE p.review_id = r.id AND p.review_page = ?)
               OR EXISTS (SELECT 1 FROM json_each(r.cleared_json) c WHERE json_extract(c.value, '$.page') = ?))
        ORDER BY r.submitted_at DESC, r.rowid DESC LIMIT 1`,
        page,
        review.device_id,
        review.document_id,
        review.revision,
        review.id,
        review.submitted_at ?? 0,
        review.submitted_at ?? 0,
        review.id,
        page,
        page,
      ),
    );

    if (prior === undefined) {
      return Option.map(earlierReview(review), (since) => ({ kind: "new" as const, since }));
    }

    // Erased there: marking it now is new ink, not a change.
    if (prior.prompt_id === null) return Option.some({ kind: "new", since: prior.id });

    const same = Option.isSome(sha) && Option.contains(contentSha(prior.prompt_id), sha.value);

    return Option.some({ kind: same ? "unchanged" : "changed", since: prior.id });
  };

  const pageList = (pages: ReadonlyArray<number>) =>
    pages.length === 0
      ? "none"
      : Arr.join(
          Arr.map(pages, (page) => `${page + 1}`),
          ", ",
        );

  /**
   * For each review these notes belong to: a line before each page image naming it for a person
   * (`Page 3 of 12 · "Title" v1 · review rvw_… · changed since rvw_…`, pages counted from 1), and
   * one summary of the whole review: its marked pages, and how they compare with the review the
   * same device sent before of the same revision.
   */
  const reading = (
    answered: ReadonlyArray<Pick<PromptRow, "id" | "review_id" | "review_page">>,
  ) => {
    const labels = new Map<string, string>();
    const summaries: Array<string> = [];

    const ids = Arr.dedupe(
      Arr.filterMap(answered, (prompt) => Result.fromNullishOr(prompt.review_id, () => undefined)),
    );

    for (const id of ids) {
      const review = reviewRow(id);

      if (review === undefined) continue;

      const title = titleOf(review);
      const earlier = earlierReview(review);

      const pages = Arr.map(
        db.sql
          .exec<{ readonly id: string; readonly review_page: number }>(
            "SELECT id, review_page FROM prompts WHERE review_id = ? ORDER BY review_page",
            id,
          )
          .toArray(),
        (prompt) => ({
          ...prompt,
          since: sinceEarlier(review, prompt.review_page, contentSha(prompt.id)),
        }),
      );

      const local = ports.documentKind(review.document_id) === "local";
      const doc = local ? `the local PDF "${title}"` : `"${title}" v${review.revision}`;
      const head = `${local ? `"${title}" (local PDF)` : doc} · review ${id}`;

      for (const page of pages) {
        const compared = Option.match(page.since, {
          onNone: () => "",
          onSome: ({ kind, since }) => ` · ${kind} since ${since}`,
        });

        labels.set(
          page.id,
          `Page ${page.review_page + 1} of ${review.page_count} · ${head}${compared}`,
        );
      }

      const marked = Arr.map(pages, (page) => page.review_page);
      const unreadable = stored(unreadablePagesOf(review.unreadable_json));

      const comparison = Option.match(earlier, {
        onNone: () => "",
        onSome: (other) => {
          const by = (kind: "changed" | "unchanged" | "new") =>
            Arr.filterMap(pages, (page) =>
              Option.exists(page.since, (since) => since.kind === kind)
                ? Result.succeed(page.review_page)
                : Result.failVoid,
            );

          return ` Compared with each page's latest state in the reviews this tablet sent before of the same revision (the latest is ${other}): changed pages ${pageList(by("changed"))}; unchanged pages ${pageList(by("unchanged"))}; newly marked pages ${pageList(by("new"))}.`;
        },
      });

      const left =
        unreadable.length === 0
          ? ""
          : ` The tablet could not read pages ${pageList(Arr.map(unreadable, ({ page }) => page))}: ask the user about them.`;

      const cleared = clearedPagesOf(review);

      const erased =
        cleared.length === 0
          ? ""
          : ` Erased pages ${pageList(cleared)}: they had ink in the review this tablet sent before of the same ${local ? "file" : "revision"}, and have none now.`;

      const shared = local
        ? ` The file is only on the user's tablet: they confirmed sending only these pages, as images with their ink, and Manual never had the PDF itself.`
        : "";

      summaries.push(
        `Review ${id} of ${doc}, ${review.page_count} pages: marked pages ${pageList(marked)}.${comparison}${erased}${left}${shared}`,
      );
    }

    return { labels, summaries };
  };

  /**
   * Reviews that only say which pages were erased: no annotation carries them, so the agent reads
   * them here, with a line saying what changed, in the order they were submitted, 50 at a time.
   * `pending` gives the unread ones and marks them read; `unresolved` also the ones read already
   * whose document has no newer revision since (after an interrupted turn); `all` every one, and
   * marks nothing. `after` (an erasure's review id) continues behind it. `remaining` counts the
   * ones left out; `next`, for `unresolved` and `all`, is the `after` that reads them.
   */
  const erasures = (scope: {
    readonly sessionId: Option.Option<string>;
    readonly documentId: Option.Option<string>;
    readonly reviewId: Option.Option<string>;
    readonly status: "pending" | "unresolved" | "all";
    readonly after: Option.Option<string>;
  }) => {
    const which = {
      pending: "r.erasures_seen_at IS NULL",
      unresolved:
        "(r.erasures_seen_at IS NULL OR NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = r.document_id AND d.latest_revision > r.revision))",
      all: "1 = 1",
    }[scope.status];

    const cursor = Option.map(
      scope.after,
      (id) =>
        first(
          db.sql.exec<{ readonly seq: number; readonly rowid: number }>(
            `SELECT coalesce(submitted_seq, 0) AS seq, rowid FROM reviews
          WHERE id = ? AND state = 'submitted' AND expected_json = '[]' AND cleared_json != '[]'`,
            id,
          ),
        ) ?? notFound("Review"),
    );

    const clause = `FROM reviews r
        WHERE r.state = 'submitted' AND r.expected_json = '[]' AND r.cleared_json != '[]'
          AND ${which}
          AND (? IS NULL OR r.session_id = ?)
          AND (? IS NULL OR r.document_id = ?)
          AND (? IS NULL OR r.id = ?)
          AND (? IS NULL OR (coalesce(r.submitted_seq, 0), r.rowid) > (?, ?))`;

    const params = [
      ...Arr.flatMap([scope.sessionId, scope.documentId, scope.reviewId], (value) => [
        Option.getOrNull(value),
        Option.getOrNull(value),
      ]),
      ...Option.match(cursor, {
        onNone: () => [null, null, null],
        onSome: ({ rowid, seq }) => [1, seq, rowid],
      }),
    ];

    const rows = db.sql
      .exec<ReviewRow>(
        `SELECT r.* ${clause} ORDER BY coalesce(r.submitted_seq, 0), r.rowid LIMIT ?`,
        ...params,
        ERASURES_PER_ANSWER,
      )
      .toArray();

    const total =
      first(db.sql.exec<{ readonly n: number }>(`SELECT count(*) AS n ${clause}`, ...params))?.n ??
      0;

    if (scope.status !== "all") {
      Arr.forEach(rows, (review) =>
        db.sql.exec(
          "UPDATE reviews SET erasures_seen_at = ? WHERE id = ? AND erasures_seen_at IS NULL",
          now(),
          review.id,
        ),
      );
    }

    const remaining = total - rows.length;

    const next =
      scope.status !== "pending" && remaining > 0
        ? Option.map(Arr.last(rows), (review) => review.id)
        : Option.none();

    const found = Arr.map(rows, (review) => {
      const local = ports.documentKind(review.document_id) === "local";
      const title = titleOf(review);
      const pages = clearedPagesOf(review);
      const doc = local ? `"${title}" (local PDF)` : `"${title}" v${review.revision}`;

      return {
        reviewId: review.id,
        documentId: review.document_id,
        revision: review.revision,
        cleared: pages,
        line: `${doc} · review ${review.id}: the user erased pages ${pageList(pages)}. They had ink in this tablet's earlier review of the same ${local ? "file" : "revision"} and have none now; no page image comes with this, and nothing else changed.`,
      };
    });

    return { found, remaining, next };
  };

  return {
    reading,
    erasures,
    fileByHash,
    latestFile,
    recordFile,
    get,
    list,
    expireStale,
    nextExpiry,
    begin,
    replayedPage,
    addPage,
    submit,
    pageOf,
    summaries,
    incompleteWarnings,
    expandResolves,
  };
};
