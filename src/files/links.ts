// Short-lived, credential-bound download and one-time upload links under `/v1/files/<token>`.
// Tokens are 256-bit random secrets stored only as SHA-256 digests, routed by workspace via
// FileLinkRouter (Cloud appends `.<spaceId>`; the tests keep the bare token), expire after 10 minutes,
// and stop working immediately when the issuing credential is revoked.

import { Clock, Context, DateTime, Duration, Effect, Layer, Option, pipe, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { failWith, FILES_PATH, jsonResponse, NOSNIFF, releaseUnread } from "../api/web.ts";
import { Database, first, type SpaceSql, type SqlNull } from "../core/sql.ts";
import { AppError, attempt } from "../core/errors.ts";
import { newToken, sha256 } from "../core/ids.ts";
import { jsonText } from "../core/json.ts";
import { pdfFilename, type PdfTarget } from "../core/pdfs.ts";
import { Repository } from "../core/store.ts";
import { LIMITS } from "../protocol/device.ts";
import { DEFAULT_RESTORE_LIMITS, WorkspaceBackup } from "./backup.ts";
import { DocumentExporter } from "./export.ts";
import { PdfFiles } from "./pdfFiles.ts";
import { FORM_OVERHEAD_BYTES, multipartBoundary, pdfEmpty, pdfTooLarge } from "./pdfIntake.ts";
import { pdfPickerPage, type PdfPickerView } from "./pdfPicker.ts";

export { FILES_PATH };

const FILE_LINK_TTL = Duration.minutes(10);

const FILE_SECURITY_HEADERS = {
  ...NOSNIFF,
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
} as const;

/** What a pdf-upload link was issued for (src/core/pdfs.ts), as its payload keeps it. */
const PdfUploadTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("new"),
    title: Schema.String,
    sessionId: Schema.NullOr(Schema.String),
    projectKey: Schema.NullOr(Schema.String),
    resolves: Schema.String.pipe(Schema.Array, Schema.optionalKey),
    note: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("next"),
    documentId: Schema.String,
    baseRevision: Schema.Int,
    resolves: Schema.Array(Schema.String),
    note: Schema.NullOr(Schema.String),
  }),
]);

type PdfUploadTarget = typeof PdfUploadTarget.Type;

const FileLinkPayload = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("pdf"),
    documentId: Schema.String,
    revision: Schema.Int,
    // `original`: a PDF document's revision as it was uploaded.
    variant: Schema.Literals(["clean", "annotated", "original"]),
    filename: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("archive"),
    documentId: Schema.String,
    revision: Schema.optional(Schema.Int),
    filename: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("backup"),
    filename: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("restore"),
  }),
  Schema.Struct({
    kind: Schema.Literal("pdf-upload"),
    target: PdfUploadTarget,
  }),
]);

export type FileLinkPayload = typeof FileLinkPayload.Type;

type FileLinkRow = {
  readonly kind: FileLinkPayload["kind"];
  readonly credential_id: string;
  readonly payload_json: string;
  readonly expires_at: number;
  readonly used_at: number | SqlNull;
};

const decodePayload = Schema.decodeEffect(Schema.fromJsonString(FileLinkPayload));

const contentDisposition = (filename: string): string => {
  const safe = Str.replace(/[^A-Za-z0-9._-]/gu, "_")(filename);
  const encoded = encodeURIComponent(safe);

  return `attachment; filename="${safe}"; filename*=UTF-8''${encoded}`;
};

const invalidLink = failWith(401, "unauthorized", "A valid file link is required");

/**
 * What the picker page tells a person when Manual refuses: plain words by error code. The raw PUT
 * still answers an agent in JSON with the code and the technical message.
 */
const PLAIN_REFUSALS = new Map([
  ["not_a_pdf", "This file isn't a PDF. Choose a PDF and send it again."],
  ["pdf_empty", "This file is empty. Choose a PDF and send it again."],
  [
    "pdf_incomplete",
    "This PDF looks incomplete, perhaps cut short while it was saved or downloaded. Save it again, then send the new copy.",
  ],
  [
    "pdf_encrypted",
    "This PDF is protected by a password. Save a copy without the password, then send that copy.",
  ],
  [
    "pdf_too_large",
    `This PDF is too large. Manual takes files up to ${LIMITS.pdfBytes / 1024 / 1024} MB.`,
  ],
  ["pdf_missing", "No file was chosen. Choose a PDF, then tap Send."],
  ["bad_form", "The file didn't arrive complete. Choose it again and send it."],
  [
    "revision_conflict",
    "A newer version of this document arrived after this link was made. Ask your agent for a new link.",
  ],
  ["not_a_pdf_document", "This document can't take a PDF. Ask your agent for a new link."],
  ["invalid_title", "This link's document title can't be used. Ask your agent for a new link."],
  [
    "origin_not_allowed",
    "This file was sent from another website. Open the link your agent gave you and send it from there.",
  ],
]);

/** Words for a person on the picker page: a known refusal in plain words, else no internals. */
const plainRefusal = (error: AppError) =>
  Option.getOrElse(Option.fromUndefinedOr(PLAIN_REFUSALS.get(error.code)), () =>
    error.status >= 500
      ? "Something went wrong on Manual's side. Nothing was sent: try again in a minute."
      : "Manual can't take this file through this link. Ask your agent for a new link.",
  );

/** The media type of a Content-Type header, lower-cased, without its parameters. */
const mediaTypeOf = (contentType: string) =>
  pipe(
    Str.split(";")(contentType),
    Arr.head,
    Option.getOrElse(() => ""),
    Str.trim,
    Str.toLowerCase,
  );

/** A browser's form from this link's own page: no Origin (not a browser) or this very origin. */
const sameOrigin = (request: Request) =>
  Option.match(Option.fromNullOr(request.headers.get("origin")), {
    onNone: () => true,
    onSome: (origin) => origin === new URL(request.url).origin,
  });

const targetOf = (target: PdfUploadTarget): PdfTarget =>
  target.kind === "new"
    ? {
        ...target,
        sessionId: Option.fromNullOr(target.sessionId),
        projectKey: Option.fromNullOr(target.projectKey),
        resolves: target.resolves ?? [],
      }
    : target;

const pageResponse = (view: PdfPickerView, status: number) => {
  const page = pdfPickerPage(view);

  return new Response(page.html, { status, headers: page.headers });
};

/**
 * A media range's parameters Manual serves: none, or a charset of UTF-8, the only one it writes.
 * A range that asks for anything else is not a range for what Manual sends.
 */
const servedParameters = (parameters: ReadonlyArray<string>) =>
  Arr.every(parameters, (parameter) =>
    Arr.contains(["charset=utf-8", 'charset="utf-8"'], Str.replace(/\s+/gu, "")(parameter)),
  );

/** `text` cut at each `separator` that stands outside a quoted string (RFC 9110 5.6.4). */
const splitUnquoted =
  (separator: string) =>
  (text: string): ReadonlyArray<string> => {
    const parts: Array<string> = [];
    let start = 0;
    let quoted = false;
    let escaped = false;

    for (let at = 0; at < text.length; at += 1) {
      const char = text[at];

      if (escaped) escaped = false;
      else if (quoted && char === "\\") escaped = true;
      else if (char === '"') quoted = !quoted;
      else if (!quoted && char === separator) {
        parts.push(Str.slice(start, at)(text));
        start = at + 1;
      }
    }

    parts.push(Str.slice(start)(text));

    return parts;
  };

/**
 * How much a client wants `type`, by the most specific range of its Accept header that matches
 * (RFC 9110): an exact type with parameters, then without, then `major/*`, then `*\/*`.
 */
const qualityOf = (accept: string, type: string) => {
  const [major] = Str.split("/")(type);

  const ranges = Arr.map(splitUnquoted(",")(accept), (part) => {
    const [range = "", ...rest] = Arr.map(splitUnquoted(";")(part), (piece) =>
      Str.toLowerCase(Str.trim(piece)),
    );

    // The media type's own parameters come before q; what follows q extends the range.
    const q = Arr.findFirstIndex(rest, Str.startsWith("q="));
    const parameters = Option.match(q, { onNone: () => rest, onSome: (at) => Arr.take(rest, at) });

    const weight = pipe(
      q,
      Option.flatMap((at) => Arr.get(rest, at)),
      Option.map((parameter) => Number(Str.slice(2)(parameter))),
      Option.getOrElse(() => 1),
    );

    // A weight that is no weight from 0 to 1 says nothing, and neither does a range for what
    // Manual does not serve: either is passed over.
    return {
      range,
      specific: parameters.length > 0,
      weight: weight >= 0 && weight <= 1 && servedParameters(parameters) ? weight : -1,
    };
  });

  const weightOf = (range: string) =>
    pipe(
      Arr.filter(ranges, (entry) => entry.range === range && entry.weight >= 0),
      (matching) =>
        Arr.findFirst(matching, (entry) => entry.specific).pipe(
          Option.orElse(() => Arr.head(matching)),
        ),
      Option.map((entry) => entry.weight),
    );

  return pipe(
    weightOf(type),
    Option.orElse(() => weightOf(`${major ?? ""}/*`)),
    Option.orElse(() => weightOf("*/*")),
    Option.getOrElse(() => 0),
  );
};

/**
 * A browser opening a link, or sending the picker's form: a GET or a form POST whose Accept
 * header prefers HTML to JSON. An agent or a script asks for JSON, for anything (a tie goes to
 * JSON), or for nothing, and gets JSON; a PUT is always an agent's.
 */
const wantsPage = (request: Request) => {
  const form =
    request.method === "POST" &&
    mediaTypeOf(request.headers.get("content-type") ?? "") === "multipart/form-data";

  return (
    (request.method === "GET" || form) &&
    Option.exists(Option.fromNullOr(request.headers.get("accept")), (accept) => {
      const html = qualityOf(accept, "text/html");

      return html > 0 && html > qualityOf(accept, "application/json");
    })
  );
};

/**
 * What a link answers when it is expired, used, revoked or unknown: a plain page for a person who
 * opened it, the JSON 401 for everyone else. The Cloud gateway and a space that does not exist
 * answer with it too, so that a link to no space looks like any other dead link.
 */
export const deadFileLink = (request: Request) =>
  wantsPage(request)
    ? Effect.succeed(
        pageResponse(
          { kind: "unavailable", message: "This link has expired or was already used." },
          401,
        ),
      )
    : invalidLink;

const notAllowed = (allow: string) =>
  Effect.map(
    jsonResponse({ error: { code: "method_not_allowed", message: `Use ${allow}` } }, 405),
    (response) => {
      response.headers.set("Allow", allow);
      response.headers.set("Referrer-Policy", "no-referrer");

      return response;
    },
  );

/** The length a request says its body has, when it says one. */
const declaredLength = (request: Request) =>
  Option.fromNullOr(request.headers.get("content-length")).pipe(
    Option.map(Number),
    Option.filter((length) => Number.isSafeInteger(length) && length >= 0),
  );

/** Formats a raw file token for public URLs (Cloud appends `.<spaceId>`; the tests leave it as-is). */
export class FileLinkRouter extends Context.Service<
  FileLinkRouter,
  { readonly formatToken: (secret: string) => string }
>()("manual/files/links/FileLinkRouter") {
  static readonly make = (formatToken: (secret: string) => string) =>
    Effect.succeed({ formatToken });

  static readonly layer = (formatToken: (secret: string) => string) =>
    Layer.effect(this, this.make(formatToken));

  static readonly localLayer = this.layer((secret) => secret);
}

const ensureLinksTable = (db: SpaceSql): void => {
  db.sql.exec(`
    CREATE TABLE IF NOT EXISTS file_links (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('pdf', 'archive', 'backup', 'restore', 'pdf-upload')),
      credential_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS file_links_expires ON file_links(expires_at);
  `);
};

const lookupActiveLink = (
  db: SpaceSql,
  tokenHash: string,
  now: number,
): Option.Option<FileLinkRow> => {
  const row = first(
    db.sql.exec<FileLinkRow>(
      `SELECT f.kind, f.credential_id, f.payload_json, f.expires_at, f.used_at
       FROM file_links f
      WHERE f.token_hash = ?
        AND f.expires_at > ?
        AND (
          EXISTS (
            SELECT 1 FROM credentials c
             WHERE c.id = f.credential_id
               AND c.kind = 'agent'
               AND c.revoked_at IS NULL
          )
          OR EXISTS (
            SELECT 1 FROM oauth_grants g
             WHERE g.id = f.credential_id
               AND g.revoked_at IS NULL
          )
        )`,
      tokenHash,
      now,
    ),
  );

  return Option.fromUndefinedOr(row);
};

/**
 * Spends a one-time link of `kind`: false when it is no longer active, or was spent already. It runs
 * in its caller's transaction: the PDF it lets in commits with it, and a restore opens its own.
 */
const consumeLink = (
  db: SpaceSql,
  tokenHash: string,
  now: number,
  kind: "restore" | "pdf-upload",
): boolean => {
  const row = lookupActiveLink(db, tokenHash, now);

  if (Option.isNone(row) || row.value.kind !== kind || row.value.used_at !== null) {
    return false;
  }

  const updated = db.sql.exec(
    "UPDATE file_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
    now,
    tokenHash,
    now,
  );

  return updated.rowsWritten > 0;
};

export interface IssuedLink {
  readonly url: string;
  readonly expiresAt: string;
}

export class FileLinks extends Context.Service<
  FileLinks,
  {
    /** Creates a short-lived hashed link bound to `credentialId` and returns its public URL. */
    readonly issue: (
      credentialId: string,
      baseUrl: string,
      payload: FileLinkPayload,
    ) => Effect.Effect<IssuedLink, AppError>;
    /** Serves `GET /v1/files/<token>` downloads and `PUT`/`POST /v1/files/<token>` restores. */
    readonly handle: (request: Request, token: string) => Effect.Effect<Response, AppError>;
  }
>()("manual/files/links/FileLinks", {
  make: Effect.gen(function* () {
    const db = yield* Database;
    const exporter = yield* DocumentExporter;
    const backup = yield* WorkspaceBackup;
    const router = yield* FileLinkRouter;
    const store = yield* Repository;
    const pdfFiles = yield* PdfFiles;

    yield* attempt(() => ensureLinksTable(db));

    const issue = Effect.fn("FileLinks.issue")(function* (
      credentialId: string,
      baseUrl: string,
      payload: FileLinkPayload,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const expiresAtMs = now + Duration.toMillis(FILE_LINK_TTL);
      const secret = newToken("fil");
      const tokenHash = sha256(secret);
      const payloadJson = yield* jsonText(payload);

      yield* attempt(() =>
        db.transactionSync(() => {
          db.sql.exec("DELETE FROM file_links WHERE expires_at <= ?", now);
          db.sql.exec(
            `INSERT INTO file_links (token_hash, kind, credential_id, payload_json, expires_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            tokenHash,
            payload.kind,
            credentialId,
            payloadJson,
            expiresAtMs,
            now,
          );
        }),
      );

      const trimmedBase = Str.endsWith("/")(baseUrl) ? Str.slice(0, -1)(baseUrl) : baseUrl;

      return {
        url: `${trimmedBase}${FILES_PATH}${router.formatToken(secret)}`,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
      } satisfies IssuedLink;
    });

    const handleDownload = (
      payload: Exclude<FileLinkPayload, { readonly kind: "restore" | "pdf-upload" }>,
    ) =>
      Effect.gen(function* () {
        if (payload.kind === "pdf" && payload.variant === "original") {
          const original = yield* pdfFiles.stream(payload.documentId, payload.revision);

          return new Response(original.body, {
            status: 200,
            headers: {
              ...FILE_SECURITY_HEADERS,
              "Content-Type": "application/pdf",
              "Content-Length": String(original.byteLength),
              "Content-Disposition": contentDisposition(payload.filename),
              ETag: `"${original.sha256}"`,
              "X-Manual-SHA256": original.sha256,
            },
          });
        }

        if (payload.kind === "pdf") {
          const variant = payload.variant === "original" ? "clean" : payload.variant;
          const stream = yield* exporter.pdfStream(payload.documentId, payload.revision, variant);

          return new Response(stream, {
            status: 200,
            headers: {
              ...FILE_SECURITY_HEADERS,
              "Content-Type": "application/pdf",
              "Content-Disposition": contentDisposition(payload.filename),
            },
          });
        }

        if (payload.kind === "archive") {
          const stream = yield* exporter.archiveStream(payload.documentId, payload.revision);

          return new Response(stream, {
            status: 200,
            headers: {
              ...FILE_SECURITY_HEADERS,
              "Content-Type": "application/zip",
              "Content-Disposition": contentDisposition(payload.filename),
            },
          });
        }

        const stream = yield* backup.backupStream;

        return new Response(stream, {
          status: 200,
          headers: {
            ...FILE_SECURITY_HEADERS,
            "Content-Type": "application/zip",
            "Content-Disposition": contentDisposition(payload.filename),
          },
        });
      });

    /** Reads the PDF and stores it as what the link was issued for, spending the link with it. */
    const receivePdf = (
      request: Request,
      row: FileLinkRow,
      target: PdfTarget,
      boundary: Option.Option<string>,
      tokenHash: string,
    ) =>
      Effect.gen(function* () {
        const becomes = yield* attempt(() => store.pdfs.describe(target));
        const limit = LIMITS.pdfBytes + (Option.isSome(boundary) ? FORM_OVERHEAD_BYTES : 0);

        if (Option.exists(declaredLength(request), (length) => length > limit)) {
          return yield* pdfTooLarge(LIMITS.pdfBytes);
        }

        const body = yield* Effect.fromOption(Option.fromNullOr(request.body)).pipe(
          Effect.mapError(pdfEmpty),
        );

        return yield* Effect.scoped(
          Effect.gen(function* () {
            const received = yield* pdfFiles.receive(body, boundary);
            const now = yield* Clock.currentTimeMillis;

            return yield* attempt(() =>
              store.pdfs.commit({
                target,
                actorId: row.credential_id,
                pdf: { ...received, filename: pdfFilename(becomes.title, becomes.revision) },
                consume: () => consumeLink(db, tokenHash, now, "pdf-upload"),
              }),
            );
          }),
        );
      });

    /**
     * A pdf-upload link: GET shows the picker, a multipart/form-data POST sends its file (both
     * answered as pages), and a PUT of the bytes with Content-Type application/pdf sends the PDF and
     * is answered in JSON. Every other method and content type is refused before a byte is read, so
     * a form envelope can never be stored as the PDF. Either upload from another site's page is
     * refused too; a request without Origin (curl, an agent) is not a browser's and stays allowed.
     */
    const handlePdfUpload = (
      request: Request,
      row: FileLinkRow,
      payload: PdfUploadTarget,
      tokenHash: string,
    ) =>
      Effect.gen(function* () {
        const target = targetOf(payload);
        const contentType = request.headers.get("content-type") ?? "";
        const media = mediaTypeOf(contentType);
        const form = request.method === "POST" && media === "multipart/form-data";
        const browser = request.method === "GET" || form;

        const refusedPage = (error: AppError) =>
          pageResponse(
            {
              kind: "refused",
              message: plainRefusal(error),
              retry: error.status !== 401 && error.status !== 409 && error.status < 500,
            },
            error.status,
          );

        if (request.method === "GET") {
          return yield* attempt(() => store.pdfs.describe(target)).pipe(
            Effect.map((becomes) =>
              pageResponse(
                {
                  kind: "choose",
                  title: becomes.title,
                  revision: becomes.revision,
                  maxBytes: LIMITS.pdfBytes,
                  expiresAt: DateTime.formatIso(DateTime.makeUnsafe(row.expires_at)),
                },
                200,
              ),
            ),
            Effect.catch((error) => Effect.succeed(error.pipe(refusedPage))),
          );
        }

        if (request.method !== "PUT" && request.method !== "POST") {
          yield* releaseUnread(request);

          return yield* notAllowed("GET, PUT, POST");
        }

        if (!form && !(request.method === "PUT" && media === "application/pdf")) {
          yield* releaseUnread(request);

          return yield* failWith(
            415,
            "unsupported_media_type",
            request.method === "PUT"
              ? "PUT the PDF's bytes with Content-Type: application/pdf"
              : "POST is for the picker page's form (multipart/form-data); PUT the PDF's bytes with Content-Type: application/pdf",
          );
        }

        // A browser page of another site may send neither the form nor the bytes; a request without
        // Origin (curl, an agent) is no browser's.
        if (!sameOrigin(request)) {
          yield* releaseUnread(request);

          const foreign = new AppError({
            status: 403,
            code: "origin_not_allowed",
            message: "A page of another site may not send a PDF here",
          });

          return form ? refusedPage(foreign) : yield* foreign;
        }

        const boundary = form ? multipartBoundary(contentType) : Option.none<string>();

        const stored = (
          form && Option.isNone(boundary)
            ? failWith(400, "bad_form", "The form has no multipart boundary")
            : receivePdf(request, row, target, boundary, tokenHash)
        ).pipe(Effect.tapError(() => releaseUnread(request)));

        // The link expired or was spent while the PDF was read: answered as any dead link is.
        const dead = (error: AppError) => error.status === 401 && error.code === "unauthorized";

        if (!browser) {
          const result = yield* stored;
          const response = yield* jsonResponse(result, 201);

          response.headers.set("Referrer-Policy", "no-referrer");

          return response;
        }

        return yield* stored.pipe(
          Effect.map((result) =>
            pageResponse(
              {
                kind: "sent",
                title: result.title,
                revision: result.revision,
                pageCount: Option.fromNullOr(result.pageCount),
                byteLength: result.byteLength,
              },
              201,
            ),
          ),
          Effect.catch((error) =>
            dead(error) ? deadFileLink(request) : Effect.succeed(error.pipe(refusedPage)),
          ),
        );
      });

    const handle = Effect.fn("FileLinks.handle")(function* (request: Request, token: string) {
      if (token.length === 0) return yield* deadFileLink(request);

      const now = yield* Clock.currentTimeMillis;
      const tokenHash = sha256(token);
      const found = yield* attempt(() => lookupActiveLink(db, tokenHash, now));

      if (Option.isNone(found)) return yield* deadFileLink(request);

      const row = found.value;

      // Spent: answered as any dead link is, before its kind or the method is looked at, so that
      // nothing tells a used link from an expired or unknown one.
      if (row.used_at !== null) {
        yield* releaseUnread(request);

        return yield* deadFileLink(request);
      }

      const payload = yield* decodePayload(row.payload_json).pipe(
        Effect.mapError(
          (cause) =>
            new AppError({
              status: 500,
              code: "internal",
              message: "Invalid file link state",
              cause,
            }),
        ),
      );

      if (payload.kind === "pdf-upload") {
        return yield* handlePdfUpload(request, row, payload.target, tokenHash);
      }

      if (payload.kind === "restore") {
        if (request.method !== "PUT" && request.method !== "POST") {
          const response = yield* jsonResponse(
            { error: { code: "method_not_allowed", message: "Use PUT or POST" } },
            405,
          );

          response.headers.set("Allow", "PUT, POST");
          response.headers.set("Referrer-Policy", "no-referrer");

          return response;
        }

        const consumed = yield* attempt(() =>
          db.transactionSync(() => consumeLink(db, tokenHash, now, "restore")),
        );

        if (!consumed) return yield* invalidLink;

        const empty = yield* backup.isEmpty;

        if (!empty) {
          return yield* failWith(
            409,
            "workspace_not_empty",
            "Restore is only allowed into an empty workspace",
          );
        }

        const body = Option.fromNullOr(request.body);

        if (Option.isNone(body)) {
          return yield* failWith(
            400,
            "bad_body",
            "Upload a workspace backup ZIP in the request body",
          );
        }

        const restored = yield* backup.restore(body.value, DEFAULT_RESTORE_LIMITS);
        const response = yield* jsonResponse(restored, 200);

        response.headers.set("Referrer-Policy", "no-referrer");

        return response;
      }

      if (request.method !== "GET") {
        const response = yield* jsonResponse(
          { error: { code: "method_not_allowed", message: "Use GET" } },
          405,
        );

        response.headers.set("Allow", "GET");
        response.headers.set("Referrer-Policy", "no-referrer");

        return response;
      }

      return yield* handleDownload(payload);
    });

    return { issue, handle };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
