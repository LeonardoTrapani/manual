// PDF documents in the database. A PDF an agent hands over is kept as it came, byte for byte, in
// blobs of at most PDF_CHUNK_BYTES each (an R2 object of a Worker takes at most 10 MiB, and a
// Durable Object's SQLite far less): one immutable revision per file, read back in order.

import { DateTime, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { storedBlob, type BlobRow, type StagedBlob } from "./blobs.ts";
import { first, type SpaceSql, type SqlNull } from "./sql.ts";
import { AppError, conflict, notFound, unprocessable } from "./errors.ts";
import { recordEvent } from "./eventLog.ts";
import { canonicalJson, newId } from "./ids.ts";

/** Bytes of one stored piece of a PDF: under any object store's limit, and little to hold. */
export const PDF_CHUNK_BYTES = 4 * 1024 * 1024;

/** What a pdf-upload link was issued for: a new document, or the next revision of one. */
export type PdfTarget =
  | {
      readonly kind: "new";
      readonly title: string;
      readonly sessionId: Option.Option<string>;
      readonly projectKey: Option.Option<string>;
      /** Notes of the session this new document answers, as for manual_publish. */
      readonly resolves: ReadonlyArray<string>;
      readonly note: string | SqlNull;
    }
  | {
      readonly kind: "next";
      readonly documentId: string;
      readonly baseRevision: number;
      readonly resolves: ReadonlyArray<string>;
      readonly note: string | SqlNull;
    };

/** A checked upload, its pieces staged and not yet stored. */
export interface ReceivedPdf {
  readonly sha256: string;
  readonly byteLength: number;
  readonly pageCount: Option.Option<number>;
  readonly filename: string;
  readonly chunks: ReadonlyArray<StagedBlob>;
}

type PdfFileRow = {
  readonly document_id: string;
  readonly revision: number;
  readonly sha256: string;
  readonly byte_length: number;
  readonly page_count: number | SqlNull;
  readonly filename: string;
  readonly created_at: number;
};

type DocRow = {
  readonly id: string;
  readonly session_id: string;
  readonly title: string;
  readonly kind: string;
  readonly latest_revision: number;
};

/** What PDF documents need of the rest of the store. */
interface PdfStorePorts {
  readonly putBlob: (blob: StagedBlob) => string;
  /** Refuses a session target a new document cannot go to. */
  readonly checkSession: (
    sessionId: Option.Option<string>,
    projectKey: Option.Option<string>,
  ) => void;
  /** The session a new document goes to: the one named, or a new one of an allowlisted project. */
  readonly sessionFor: (
    sessionId: Option.Option<string>,
    projectKey: Option.Option<string>,
    agentId: string,
  ) => string;
  readonly expandResolves: (
    sessionId: string,
    documentId: Option.Option<string>,
    ids: ReadonlyArray<string>,
  ) => ReadonlyArray<string>;
  readonly applyResolves: (
    sessionId: string,
    ids: ReadonlyArray<string>,
    documentId: string,
    revision: number,
  ) => void;
  readonly pendingIn: (sessionId: string) => ReadonlyArray<string>;
}

/** A document title: one line, at most 200 characters. */
const pdfTitle = (title: string) => {
  const trimmed = Str.trim(Str.replace(/\s+/gu, " ")(title));

  return trimmed.length === 0 || trimmed.length > 200
    ? unprocessable("invalid_title", "A title has 1 to 200 characters")
    : trimmed;
};

/** A file name a download may carry: the title's, without characters a file system refuses. */
export const pdfFilename = (title: string, revision: number) => {
  const safe = Str.slice(0, 120)(Str.trim(Str.replace(/[^\p{L}\p{N} ._-]+/gu, " ")(title)));

  return `${safe.length === 0 ? "Document" : safe} v${revision}.pdf`;
};

/** A PDF revision has no sections: its source says only its title. */
const sourceJson = (title: string) => canonicalJson({ title, sections: [] });

export const pdfTables = (db: SpaceSql, now: () => number, ports: PdfStorePorts) => {
  const docRow = (id: string) =>
    first(
      db.sql.exec<DocRow>(
        "SELECT id, session_id, title, kind, latest_revision FROM documents WHERE id = ?",
        id,
      ),
    ) ?? notFound("Document");

  const requirePdfDocument = (id: string) => {
    const doc = docRow(id);

    return doc.kind === "pdf"
      ? doc
      : unprocessable(
          "not_a_pdf_document",
          `Document ${id} is a plan of sections: change it with manual_update`,
        );
  };

  /** Refuses a target that cannot become a revision now, before any byte is read. */
  const check = (target: PdfTarget) => {
    if (target.kind === "new") {
      pdfTitle(target.title);
      ports.checkSession(target.sessionId, target.projectKey);

      return;
    }

    const doc = requirePdfDocument(target.documentId);

    if (target.baseRevision !== doc.latest_revision) {
      conflict(
        "revision_conflict",
        `Document ${doc.id} is at revision ${doc.latest_revision}, not ${target.baseRevision}: read it again with manual_list and ask for a new link`,
      );
    }
  };

  /** What a target becomes: the document's title and the revision the PDF will be. */
  const describe = (target: PdfTarget) => {
    check(target);

    return target.kind === "new"
      ? { title: pdfTitle(target.title), revision: 1 }
      : { title: docRow(target.documentId).title, revision: target.baseRevision + 1 };
  };

  const fileRow = (documentId: string, revision: number) =>
    first(
      db.sql.exec<PdfFileRow>(
        "SELECT * FROM pdf_files WHERE document_id = ? AND revision = ?",
        documentId,
        revision,
      ),
    );

  /** The stored PDF of a revision, with the blob of each piece in order. */
  const file = (documentId: string, revision: number) => {
    const row = fileRow(documentId, revision) ?? notFound("PDF");

    const chunks = Arr.map(
      db.sql
        .exec<BlobRow>(
          `SELECT b.id, b.mime, b.bytes AS inline FROM pdf_chunks c JOIN blobs b ON b.id = c.blob_id
          WHERE c.document_id = ? AND c.revision = ? ORDER BY c.part`,
          documentId,
          revision,
        )
        .toArray(),
      storedBlob,
    );

    return {
      documentId: row.document_id,
      revision: row.revision,
      sha256: row.sha256,
      byteLength: row.byte_length,
      pageCount: row.page_count,
      filename: row.filename,
      createdAt: row.created_at,
      chunks,
    };
  };

  const insertFile = (documentId: string, revision: number, pdf: ReceivedPdf, t: number) => {
    db.sql.exec(
      `INSERT INTO pdf_files (document_id, revision, sha256, byte_length, page_count, filename, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      documentId,
      revision,
      pdf.sha256,
      pdf.byteLength,
      Option.getOrNull(pdf.pageCount),
      pdf.filename,
      t,
    );
    Arr.forEach(pdf.chunks, (chunk, part) =>
      db.sql.exec(
        "INSERT INTO pdf_chunks (document_id, revision, part, blob_id) VALUES (?, ?, ?, ?)",
        documentId,
        revision,
        part,
        ports.putBlob(chunk),
      ),
    );
  };

  const newDocument = (target: Extract<PdfTarget, { kind: "new" }>, actorId: string, t: number) => {
    const title = pdfTitle(target.title);
    const sessionId = ports.sessionFor(target.sessionId, target.projectKey, actorId);
    const resolves = ports.expandResolves(sessionId, Option.none(), target.resolves);
    const id = newId("doc");

    db.sql.exec(
      "INSERT INTO documents (id, session_id, title, latest_revision, created_at, updated_at, kind) VALUES (?, ?, ?, 1, ?, ?, 'pdf')",
      id,
      sessionId,
      title,
      t,
      t,
    );

    return { documentId: id, sessionId, title, revision: 1, base: null, resolves };
  };

  const nextRevision = (target: Extract<PdfTarget, { kind: "next" }>, t: number) => {
    const doc = requirePdfDocument(target.documentId);
    const revision = doc.latest_revision + 1;
    const resolves = ports.expandResolves(doc.session_id, Option.some(doc.id), target.resolves);

    db.sql.exec(
      "UPDATE documents SET latest_revision = ?, updated_at = ? WHERE id = ?",
      revision,
      t,
      doc.id,
    );

    return {
      documentId: doc.id,
      sessionId: doc.session_id,
      title: doc.title,
      revision,
      base: target.baseRevision,
      resolves,
    };
  };

  /**
   * Stores a received PDF as what its link was issued for, in one transaction with `consume`, which
   * spends the link: a refused or failed upload leaves nothing and the link as it was.
   */
  const commit = (input: {
    readonly target: PdfTarget;
    readonly actorId: string;
    readonly pdf: ReceivedPdf;
    readonly consume: () => boolean;
  }) =>
    db.transactionSync(() => {
      const { actorId, pdf, target } = input;

      // The link first: an upload that lost the race for it learns nothing of the document. A
      // refusal after it rolls the transaction back, the spent link with it.
      if (!input.consume()) {
        throw new AppError({
          status: 401,
          code: "unauthorized",
          message: "A valid file link is required",
        });
      }

      check(target);

      const t = now();

      const written =
        target.kind === "new" ? newDocument(target, actorId, t) : nextRevision(target, t);

      db.sql.exec(
        "INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
        written.documentId,
        written.revision,
        written.base,
        sourceJson(written.title),
        target.note,
        canonicalJson(written.resolves),
        t,
      );
      insertFile(written.documentId, written.revision, pdf, t);
      ports.applyResolves(
        written.sessionId,
        written.resolves,
        written.documentId,
        written.revision,
      );

      recordEvent(db, t, {
        name: "document.updated",
        sessionId: Option.some(written.sessionId),
        documentId: Option.some(written.documentId),
        data: {
          documentId: written.documentId,
          sessionId: written.sessionId,
          revision: written.revision,
          sectionCount: 0,
          resolvedCount: written.resolves.length,
          merged: false,
          updatedByCredentialId: actorId,
        },
      });

      return {
        documentId: written.documentId,
        sessionId: written.sessionId,
        title: written.title,
        revision: written.revision,
        sha256: pdf.sha256,
        byteLength: pdf.byteLength,
        pageCount: Option.getOrNull(pdf.pageCount),
        filename: pdf.filename,
        resolved: written.resolves,
        pendingAnnotations: ports.pendingIn(written.sessionId),
      };
    });

  /** What a tablet reads before it opens a revision: the PDF's digest, size, pages and address. */
  const reviewFile = (documentId: string, revision: number) => {
    const doc = requirePdfDocument(documentId);
    const row = fileRow(doc.id, revision) ?? notFound("Revision");

    return {
      kind: "pdf" as const,
      documentId: doc.id,
      sessionId: doc.session_id,
      title: doc.title,
      revision: row.revision,
      latestRevision: doc.latest_revision,
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(row.created_at)),
      sha256: row.sha256,
      byteLength: row.byte_length,
      pageCount: row.page_count,
      filename: row.filename,
      pages: [],
      pdf: `/v1/device/documents/${doc.id}/revisions/${row.revision}/original.pdf`,
    };
  };

  /** The uploaded PDF with these bytes, newest first: a tablet finds a Manual PDF by its digest. */
  const reviewFileByHash = (hash: string) =>
    Option.map(
      Option.fromUndefinedOr(
        first(
          db.sql.exec<{ document_id: string; revision: number }>(
            "SELECT document_id, revision FROM pdf_files WHERE sha256 = ? ORDER BY created_at DESC LIMIT 1",
            hash,
          ),
        ),
      ),
      (row) => reviewFile(row.document_id, row.revision),
    );

  return {
    check,
    describe,
    file,
    fileRow,
    reviewFile,
    reviewFileByHash,
    commit,
    requirePdfDocument,
  };
};
