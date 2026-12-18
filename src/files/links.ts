// Short-lived, credential-bound download and one-time upload links under `/v1/files/<token>`.
// Tokens are 256-bit random secrets stored only as SHA-256 digests, routed by workspace via
// FileLinkRouter (Cloud appends `.<spaceId>`; the tests keep the bare token), expire after 10 minutes,
// and stop working immediately when the issuing credential is revoked.

import { Clock, Context, DateTime, Duration, Effect, Layer, Option, Schema } from "effect";
import * as Str from "effect/String";

import { failWith, FILES_PATH, jsonResponse, NOSNIFF } from "../api/web.ts";
import { Database, first, type SpaceSql, type SqlNull } from "../core/sql.ts";
import { AppError, attempt } from "../core/errors.ts";
import { newToken, sha256 } from "../core/ids.ts";
import { jsonText } from "../core/json.ts";
import { DEFAULT_RESTORE_LIMITS, WorkspaceBackup } from "./backup.ts";
import { DocumentExporter } from "./export.ts";

export { FILES_PATH };

const FILE_LINK_TTL = Duration.minutes(10);

const FILE_SECURITY_HEADERS = {
  ...NOSNIFF,
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
} as const;

const FileLinkPayload = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("pdf"),
    documentId: Schema.String,
    revision: Schema.Int,
    variant: Schema.Literals(["clean", "annotated"]),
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
]);

export type FileLinkPayload = typeof FileLinkPayload.Type;

type FileLinkRow = {
  readonly kind: "pdf" | "archive" | "backup" | "restore";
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
      kind TEXT NOT NULL CHECK (kind IN ('pdf', 'archive', 'backup', 'restore')),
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
      `SELECT f.kind, f.payload_json, f.expires_at, f.used_at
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

const consumeRestoreLink = (db: SpaceSql, tokenHash: string, now: number): boolean =>
  db.transactionSync(() => {
    const row = lookupActiveLink(db, tokenHash, now);

    if (Option.isNone(row) || row.value.kind !== "restore" || row.value.used_at !== null) {
      return false;
    }

    const updated = db.sql.exec(
      "UPDATE file_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
      now,
      tokenHash,
      now,
    );

    return updated.rowsWritten > 0;
  });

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

    const handleDownload = (payload: Exclude<FileLinkPayload, { readonly kind: "restore" }>) =>
      Effect.gen(function* () {
        if (payload.kind === "pdf") {
          const stream = yield* exporter.pdfStream(
            payload.documentId,
            payload.revision,
            payload.variant,
          );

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

    const handle = Effect.fn("FileLinks.handle")(function* (request: Request, token: string) {
      if (token.length === 0) return yield* invalidLink;

      const now = yield* Clock.currentTimeMillis;
      const tokenHash = sha256(token);
      const found = yield* attempt(() => lookupActiveLink(db, tokenHash, now));

      if (Option.isNone(found)) return yield* invalidLink;

      const row = found.value;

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

        const consumed = yield* attempt(() => consumeRestoreLink(db, tokenHash, now));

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
