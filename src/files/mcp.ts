// MCP tools for owning pages and workspaces: manual_export, manual_backup, manual_restore.
// Registered in src/mcp/tools.ts and src/mcp/server.ts with a single line each.

import { Context, Effect, Layer, Option, Schema } from "effect";

import { ManualConfig } from "../core/config.ts";
import { AppError, attempt } from "../core/errors.ts";
import { jsonText } from "../core/json.ts";
import { Repository } from "../core/store.ts";
import { LIMITS } from "../protocol/device.ts";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  DEFAULT_RESTORE_LIMITS,
  HOSTED_RESTORE_UPLOAD_BYTES,
  WorkspaceBackup,
} from "./backup.ts";
import { DocumentExporter } from "./export.ts";
import { FileLinks } from "./links.ts";

export const FILE_TOOLS = [
  {
    name: "manual_upload_pdf",
    title: "Hand a PDF to the Nomad",
    description:
      "The default way to put anything on the user's Supernote: a PDF they have, or an ordinary PDF you make with your own tools when you write the document yourself (manual_publish, composed sections, is only a fallback when you cannot make one). Returns a one-time upload link, valid for 10 minutes, that turns one PDF into a Manual document: revision 1 of a new document (title, plus sessionId, or an allowlisted projectKey from manual_list), or the next revision of a PDF document (documentId and baseRevision = its latest revision, with resolves listing the annotation or review ids it addresses, and note). Resolving any annotation of a review resolves the whole review: when any page of a review has an ambiguous mark, ask the user one short question and pass none of that review's ids (its rvw_… id or any of its annotation ids) in resolves until they clarify and a version addresses it. When manual_list returns exactly one project key (the default workspace), use it without asking: never ask the user to choose or create a project. Ask only when several keys exist and the context does not decide. If you have a file system, send the file itself: `curl -sS -T file.pdf -H 'Content-Type: application/pdf' '<url>'` (a raw PUT); the JSON answer gives documentId, revision, pageCount, sha256 and byteLength, or an error code with details. If you have none, give the user the link: it opens a page with one PDF picker and a Send button, and the user sees the result there. The link is only for that PUT or for the user: never open or fetch it yourself. Never put a PDF's bytes or base64 in tool arguments or chat, never download a PDF from a URL for this, and never clone a repository to make one. One PDF up to 50 MiB; encrypted or password-protected PDFs are refused. Every revision stays as uploaded, byte for byte, and older ones stay downloadable with manual_export. A failed upload changes nothing and the link stays usable until it expires. The tablet does not download a new revision by itself: if it still shows the older version, or a review you expected has not come, tell the user to open Plugins > Manual, let it sync, and tap Open next to the new version when it appears. A review still queued on the tablet may pause while the plugin is not in the foreground: the user checks the network and reopens Manual, taps Retry only if needed, and does not send it again.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          maxLength: 200,
          description: "Title of a new document. Omit it with documentId.",
        },
        sessionId: { type: "string", description: "A session id (`ses_…`) to answer." },
        projectKey: {
          type: "string",
          description: "Allowlisted project key (manual_list), when there is no sessionId.",
        },
        documentId: {
          type: "string",
          description: "A PDF document (`doc_…`) whose next revision this PDF is.",
        },
        baseRevision: {
          type: "integer",
          minimum: 1,
          description: "With documentId: the revision you revised, which must be its latest.",
        },
        resolves: {
          type: "array",
          items: { type: "string" },
          maxItems: 200,
          description:
            "Annotation ids (`ann_…`) or review ids (`rvw_…`) this PDF addresses: of its document's session with documentId, or of sessionId for a new document (as for a review of a PDF only on the tablet). Leave out notes whose meaning you asked the user about and that this revision does not address yet.",
        },
        note: {
          type: "string",
          maxLength: 2000,
          description: "Short change note shown in the revision history.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
  {
    name: "manual_export",
    title: "Export a document as PDF or ZIP archive",
    description:
      'Returns short-lived download links for a document. format "pdf" returns both a clean PDF (every section as a lossless Nomad-sized page with a searchable text layer) and an annotated PDF (showing handwritten notes inline where full-page captures or provably aligned lassos exist, and captioned pages otherwise). format "archive" returns a ZIP with every revision\'s source JSON, section PNGs, notes with original images, original ink JSON byte for byte, both PDFs, and a SHA-256 manifest.',
    inputSchema: {
      type: "object",
      required: ["documentId", "format"],
      properties: {
        documentId: { type: "string" },
        revision: {
          type: "integer",
          minimum: 1,
          description:
            'Revision to export. Defaults to latest for "pdf", or all revisions for "archive".',
        },
        format: { type: "string", enum: ["pdf", "archive"] },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "manual_backup",
    title: "Back up the whole workspace",
    description:
      "Returns a short-lived download link for a streaming ZIP backup of the whole workspace (sessions, documents, all revisions, section PNGs, notes, statuses, ids, original ink JSON byte for byte, and a versioned SHA-256 manifest). Uploaded PDFs are included byte for byte; PDFs only on a tablet never were in Manual. Never includes credentials, passkeys, recovery keys, OAuth grants/tokens, pairing codes, or event secrets. Warns if the estimated archive exceeds the 100 MB single-request upload limit of manual_restore on hosted Manual Cloud.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "manual_restore",
    title: "Restore a workspace from backup",
    description:
      "Returns a one-time upload link (PUT/POST, up to 100 MB per request on hosted Manual Cloud / Cloudflare Free & Pro) to restore a workspace backup ZIP into an empty workspace (an untouched sample document does not count). Everything in the archive (manifest version, SHA-256 digests, sizes, counts, path names, schemas and references) is validated before anything becomes visible; a failed or interrupted upload leaves the workspace empty and reusable. Never modifies the workspace's sign-in or credentials.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
] as const;

const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const ExportArgs = Schema.Struct({
  documentId: Schema.NonEmptyString,
  revision: Revision.pipe(Schema.NullOr, Schema.optional),
  format: Schema.Literals(["pdf", "archive"]),
});

const EmptyArgs = Schema.Struct({});

const UploadPdfArgs = Schema.Struct({
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  sessionId: Schema.optional(Schema.NonEmptyString),
  projectKey: Schema.optional(Schema.NonEmptyString),
  documentId: Schema.optional(Schema.NonEmptyString),
  baseRevision: Schema.optional(Revision),
  resolves: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(200))),
  note: Schema.optional(Schema.String.check(Schema.isMaxLength(2000))),
});

const invalidArguments = (message: string) =>
  new AppError({ status: 400, code: "invalid_arguments", message });

/** What the arguments ask the link to make: a new document, or the next revision of one. */
const uploadTargetOf = (args: typeof UploadPdfArgs.Type) => {
  const note = args.note ?? null;

  if (args.documentId !== undefined) {
    if (args.title !== undefined || args.sessionId !== undefined || args.projectKey !== undefined) {
      return Effect.fail(
        invalidArguments(
          "With documentId, pass baseRevision (and resolves, note): a revision keeps its document's title and session",
        ),
      );
    }

    if (args.baseRevision === undefined) {
      return Effect.fail(
        invalidArguments("With documentId, pass baseRevision: its latest revision"),
      );
    }

    return Effect.succeed({
      kind: "next" as const,
      documentId: args.documentId,
      baseRevision: args.baseRevision,
      resolves: args.resolves ?? [],
      note,
    });
  }

  if (args.title === undefined) {
    return Effect.fail(
      invalidArguments(
        "Pass title (and sessionId or projectKey) for a new document, or documentId",
      ),
    );
  }

  if (args.baseRevision !== undefined) {
    return Effect.fail(
      invalidArguments("baseRevision goes with documentId, for a document's next revision"),
    );
  }

  // Two competing targets: refused, as manual_publish does, rather than one silently chosen.
  if (args.sessionId !== undefined && args.projectKey !== undefined) {
    return Effect.fail(invalidArguments("Pass either sessionId or projectKey, not both"));
  }

  return Effect.succeed({
    kind: "new" as const,
    title: args.title,
    sessionId: args.sessionId ?? null,
    projectKey: args.projectKey ?? null,
    resolves: args.resolves ?? [],
    note,
  });
};

export interface ToolTextResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly structuredContent: Readonly<Record<string, Schema.Json>>;
}

export const jsonToolResult = <A extends Readonly<Record<string, Schema.Json>>>(value: A) =>
  Effect.map(jsonText(value), (text): ToolTextResult => ({
    content: [{ type: "text", text }],
    structuredContent: value,
  }));

export const decodeArgs = <S extends Schema.Decoder<unknown>>(
  schema: S & Schema.Decoder<S["Type"], never>,
  raw: Option.Option<unknown>,
) =>
  Schema.decodeUnknownEffect(schema)(Option.getOrElse(raw, () => ({}))).pipe(
    Effect.mapError(
      (cause) =>
        new AppError({ status: 400, code: "invalid_arguments", message: cause.message, cause }),
    ),
  );

export class FileTools extends Context.Service<
  FileTools,
  {
    readonly dispatch: (
      name: string,
      args: Option.Option<unknown>,
      context: { readonly agentId: string; readonly baseUrl: string },
    ) => Option.Option<Effect.Effect<ToolTextResult, AppError>>;
  }
>()("manual/files/mcp/FileTools", {
  make: Effect.gen(function* () {
    const config = yield* ManualConfig;
    const exporter = yield* DocumentExporter;
    const backup = yield* WorkspaceBackup;
    const links = yield* FileLinks;

    const store = yield* Repository;

    const resolveBaseUrl = (requestBaseUrl: string) =>
      Option.getOrElse(config.publicBaseUrl, () => requestBaseUrl);

    const runUploadPdf = Effect.fn("FileTools.uploadPdf")(function* (
      rawArgs: Option.Option<unknown>,
      agentId: string,
      requestBaseUrl: string,
    ) {
      const args = yield* decodeArgs(UploadPdfArgs, rawArgs);
      const target = yield* uploadTargetOf(args);

      const becomes = yield* attempt(() =>
        store.pdfs.describe(
          target.kind === "new"
            ? {
                ...target,
                sessionId: Option.fromNullOr(target.sessionId),
                projectKey: Option.fromNullOr(target.projectKey),
              }
            : target,
        ),
      );

      const link = yield* links.issue(agentId, resolveBaseUrl(requestBaseUrl), {
        kind: "pdf-upload",
        target,
      });

      return yield* jsonToolResult({
        becomes: {
          documentId: target.kind === "next" ? target.documentId : null,
          title: becomes.title,
          revision: becomes.revision,
        },
        expiresAt: link.expiresAt,
        oneTime: true,
        maxBytes: LIMITS.pdfBytes,
        upload: {
          url: link.url,
          method: "PUT",
          contentType: "application/pdf",
          example: `curl -sS -T file.pdf -H 'Content-Type: application/pdf' '${link.url}'`,
          description:
            "With a file system: PUT the PDF's bytes to this URL. The JSON answer gives documentId, revision, pageCount, sha256 and byteLength.",
        },
        picker: {
          url: link.url,
          description:
            "Without a file system: give the user this link. It opens a page with one PDF picker and a Send button; nothing else, no sign-in.",
        },
      });
    });

    const runExport = Effect.fn("FileTools.export")(function* (
      rawArgs: Option.Option<unknown>,
      agentId: string,
      requestBaseUrl: string,
    ) {
      const input = yield* decodeArgs(ExportArgs, rawArgs);
      const rev = input.revision ?? undefined;
      const baseUrl = resolveBaseUrl(requestBaseUrl);
      const detail = yield* attempt(() => store.documentDetail(input.documentId));

      if (detail.kind === "local") {
        return yield* new AppError({
          status: 422,
          code: "local_document",
          message: `Document ${detail.id} is a PDF that stays on the user's tablet: Manual never had the file, only the pages the user confirmed sending, which manual_get shows with their notes`,
        });
      }

      if (detail.kind === "pdf") {
        if (input.format !== "pdf") {
          return yield* new AppError({
            status: 422,
            code: "pdf_document",
            message: `Document ${detail.id} is a PDF: export it with format "pdf", which returns the file as it was uploaded`,
          });
        }

        const file = yield* attempt(() =>
          store.pdfs.reviewFile(detail.id, rev ?? detail.latestRevision),
        );

        const link = yield* links.issue(agentId, baseUrl, {
          kind: "pdf",
          documentId: file.documentId,
          revision: file.revision,
          variant: "original",
          filename: file.filename,
        });

        return yield* jsonToolResult({
          documentId: file.documentId,
          title: file.title,
          revision: file.revision,
          format: "pdf",
          expiresAt: link.expiresAt,
          file: {
            url: link.url,
            filename: file.filename,
            contentType: "application/pdf",
            sha256: file.sha256,
            byteLength: file.byteLength,
            pageCount: file.pageCount,
            description: "The PDF of this revision exactly as it was uploaded",
          },
        });
      }

      const summary = yield* exporter.describe(input.documentId, rev);

      if (input.format === "pdf") {
        const cleanLink = yield* links.issue(agentId, baseUrl, {
          kind: "pdf",
          documentId: summary.documentId,
          revision: summary.revision,
          variant: "clean",
          filename: summary.cleanFilename,
        });

        const annotatedLink = yield* links.issue(agentId, baseUrl, {
          kind: "pdf",
          documentId: summary.documentId,
          revision: summary.revision,
          variant: "annotated",
          filename: summary.annotatedFilename,
        });

        return yield* jsonToolResult({
          documentId: summary.documentId,
          title: summary.title,
          revision: summary.revision,
          format: "pdf",
          sections: summary.sectionCount,
          notesOnRevision: summary.noteCountForRevision,
          expiresAt: cleanLink.expiresAt,
          files: {
            clean: {
              url: cleanLink.url,
              filename: summary.cleanFilename,
              contentType: "application/pdf",
              cachedSourceBytes: summary.cachedCleanBytes,
              description: `Clean PDF (${summary.sectionCount} section page(s), Nomad-sized lossless PNGs with searchable text layer)`,
            },
            annotated: {
              url: annotatedLink.url,
              filename: summary.annotatedFilename,
              contentType: "application/pdf",
              cachedSourceBytes: summary.cachedAnnotatedBytes,
              description: `Annotated PDF (${summary.sectionCount} section(s), ${summary.noteCountForRevision} note(s) shown inline or on captioned pages)`,
            },
          },
        });
      }

      const archiveLink = yield* links.issue(agentId, baseUrl, {
        kind: "archive",
        documentId: summary.documentId,
        revision: rev,
        filename: summary.archiveFilename,
      });

      return yield* jsonToolResult({
        documentId: summary.documentId,
        title: summary.title,
        revisions: [...summary.revisions],
        format: "archive",
        notes: summary.totalNoteCount,
        expiresAt: archiveLink.expiresAt,
        file: {
          url: archiveLink.url,
          filename: summary.archiveFilename,
          contentType: "application/zip",
          cachedSourceBytes: summary.cachedArchiveBytes,
          description: `Document archive ZIP (${summary.revisions.length} revision(s), source JSON, section PNGs, ${summary.totalNoteCount} note(s) with original images and ink JSON, clean and annotated PDFs, SHA-256 manifest)`,
        },
      });
    });

    const runBackup = Effect.fn("FileTools.backup")(function* (
      rawArgs: Option.Option<unknown>,
      agentId: string,
      requestBaseUrl: string,
    ) {
      yield* decodeArgs(EmptyArgs, rawArgs);
      const baseUrl = resolveBaseUrl(requestBaseUrl);
      const summary = yield* backup.describe;
      const filename = "manual-workspace-backup.zip";
      const link = yield* links.issue(agentId, baseUrl, { kind: "backup", filename });

      const exceedsRestoreUploadLimit = summary.estimatedBytes > HOSTED_RESTORE_UPLOAD_BYTES;
      const estimatedMb = (summary.estimatedBytes / 1_000_000).toFixed(1);

      const restoreWarning = exceedsRestoreUploadLimit
        ? `Estimated backup size (~${estimatedMb} MB) exceeds the 100 MB single-request upload limit for manual_restore on hosted Manual Cloud (Cloudflare Free and Pro plans reject larger request bodies with HTTP 413 before reaching the Worker). Download and keep this backup safely, but manual_restore on hosted Manual Cloud will refuse archives above 100 MB.`
        : undefined;

      const basePayload = {
        format: summary.format,
        version: summary.version,
        expiresAt: link.expiresAt,
        counts: summary.counts,
        blobBytes: summary.blobBytes,
        inkBytes: summary.inkBytes,
        metadataBytes: summary.metadataBytes,
        estimatedBytes: summary.estimatedBytes,
        restoreUploadLimitBytes: HOSTED_RESTORE_UPLOAD_BYTES,
        exceedsRestoreUploadLimit,
        file: {
          url: link.url,
          filename,
          contentType: "application/zip",
          description: `Streaming workspace backup ZIP (${summary.counts.documents} document(s), ${summary.counts.revisions} revision(s), ${summary.counts.prompts} note(s), ${summary.counts.blobs} PNG blob(s); excludes credentials, passkeys, recovery keys, OAuth grants/tokens, pairing codes and event secrets)`,
        },
      };

      const payload =
        restoreWarning === undefined ? basePayload : { ...basePayload, restoreWarning };

      return yield* jsonToolResult(payload);
    });

    const runRestore = Effect.fn("FileTools.restore")(function* (
      rawArgs: Option.Option<unknown>,
      agentId: string,
      requestBaseUrl: string,
    ) {
      yield* decodeArgs(EmptyArgs, rawArgs);
      const empty = yield* backup.isEmpty;

      if (!empty) {
        return yield* new AppError({
          status: 409,
          code: "workspace_not_empty",
          message: "Restore is only allowed into an empty workspace",
        });
      }

      const baseUrl = resolveBaseUrl(requestBaseUrl);
      const link = yield* links.issue(agentId, baseUrl, { kind: "restore" });

      return yield* jsonToolResult({
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        expiresAt: link.expiresAt,
        oneTime: true,
        upload: {
          url: link.url,
          method: "PUT",
          contentType: "application/zip",
          maxBytes: DEFAULT_RESTORE_LIMITS.maxCompressedBytes,
          description:
            "One-time upload link (PUT or POST, up to 100 MB on hosted Manual Cloud / Cloudflare Free & Pro) for a workspace backup ZIP; accepted only while this workspace remains empty",
        },
      });
    });

    const dispatch = (
      name: string,
      args: Option.Option<unknown>,
      context: { readonly agentId: string; readonly baseUrl: string },
    ) => {
      switch (name) {
        case "manual_upload_pdf":
          return Option.some(runUploadPdf(args, context.agentId, context.baseUrl));
        case "manual_export":
          return Option.some(runExport(args, context.agentId, context.baseUrl));
        case "manual_backup":
          return Option.some(runBackup(args, context.agentId, context.baseUrl));
        case "manual_restore":
          return Option.some(runRestore(args, context.agentId, context.baseUrl));
        default:
          return Option.none();
      }
    };

    return { dispatch };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
