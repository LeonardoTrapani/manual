import { Clock, Context, DateTime, Effect, Layer, Option, Predicate } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { storedBlob, type BlobRow, type StagedBlob } from "./blobs.ts";
import { ManualConfig, type ProjectConfig, type ServiceConfig } from "./config.ts";
import { Database, first, type SpaceSql, type SqlNull } from "./sql.ts";
import {
  merge3,
  normalizeSource,
  parseTypeface,
  typefaceOf,
  withTypeface,
  type Conflict,
  type DocSource,
  type Section,
  type Typeface,
} from "./document.ts";
import { AppError, forbidden, notFound, unprocessable } from "./errors.ts";
import { purgePrincipalSubscriptions, recordEvent } from "./eventLog.ts";
import {
  canonicalJson,
  newId,
  newPairingCode,
  newToken,
  normalizePairingCode,
  sha256,
} from "./ids.ts";
import { PLUGIN_VERSION } from "../protocol/device.ts";
import { pdfTables } from "./pdfs.ts";
import { reviewTables, UNSEEN_ERASURES } from "./reviews.ts";

/**
 * Pairing. A code is 8 Crockford characters (40 bits), stored only as its SHA-256, used once, and
 * the workspace's only one: a new code revokes the earlier ones. It lives 15 minutes, long enough
 * to install the plugin and type it. Failed attempts are kept in SQLite, so a restart forgets none:
 * 10 in 10 minutes lock pairing (429) for the rest of the window and revoke the code, so guessing
 * one has at most a 10 in 2^40 chance.
 */
const PAIRING_TTL_MS = 15 * 60_000;

const PAIRING_WINDOW_MS = 10 * 60_000;

const PAIRING_MAX_FAILURES = 10;

type CredentialKind = "device" | "agent";

/** Validated device upload metadata (see docs/PROTOCOL.md). */
interface PromptMeta {
  readonly clientId: string;
  readonly kind: "page" | "lasso";
  readonly createdAt?: string | undefined;
  readonly target: {
    readonly pageKey: string;
    readonly projectKey?: string | undefined;
    readonly documentId?: string | undefined;
    readonly revision?: number | undefined;
    readonly sectionId?: string | undefined;
  };
  readonly page: {
    readonly fileKind: "NOTE" | "DOC";
    readonly page: number;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
  };
  readonly rect?:
    | { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    | undefined;
  readonly text?: string | undefined;
}

/** An agent asking to publish without a device-created session. */
interface AgentBinding {
  readonly projectKey: string;
  /** Agent credential that created the binding. */
  readonly agentId: string;
}

/** What identifies a device upload: the same values are the same upload, sent again. */
interface PromptUpload {
  readonly deviceId: string;
  readonly meta: PromptMeta;
  readonly ink: Option.Option<string>;
  readonly image: Pick<StagedBlob, "sha256">;
  readonly page: Option.Option<Pick<StagedBlob, "sha256">>;
}

type SessionRow = {
  id: string;
  project_key: string;
  title: string;
  created_at: number;
  updated_at: number;
};

export type PromptRow = {
  id: string;
  device_id: string;
  client_id: string;
  request_hash: string;
  session_id: string;
  kind: "page" | "lasso";
  document_id: string | null;
  revision: number | null;
  section_id: string | null;
  meta_json: string;
  ink_json: string | null;
  image_blob_id: string;
  page_blob_id: string | null;
  status: "received" | "delivered" | "seen" | "resolved";
  resolved_revision: number | null;
  device_created_at: string | null;
  created_at: number;
  /** The whole-plan review this is a page of, and the page's index in the PDF. */
  review_id: string | SqlNull;
  review_page: number | SqlNull;
};

/** Metadata of a prompt without its ink JSON or meta JSON payloads. */
export type PromptSummaryRow = Pick<
  PromptRow,
  | "id"
  | "client_id"
  | "kind"
  | "status"
  | "session_id"
  | "document_id"
  | "revision"
  | "section_id"
  | "resolved_revision"
  | "created_at"
>;

/** The columns of a `PromptSummaryRow`. */
const PROMPT_SUMMARY = `id, client_id, kind, status, session_id, document_id, revision, section_id,
  resolved_revision, created_at`;

/** Longer ink is left out of an annotation's view: only its length is read. */
const INK_SHOWN = 20_000;

/** The bytes of a SQL text in UTF-8: `length` of a BLOB, which a NUL does not end. */
const bytesOf = (text: string) => `length(CAST(${text} AS BLOB))`;

/** A SQL text with every byte of `bytes` taken out of it. */
const without = (text: string, bytes: ReadonlyArray<string>) =>
  Arr.reduce(bytes, text, (rest, byte) => `replace(${rest}, X'${byte}', '')`);

/** UTF-8 lead bytes of the characters past U+FFFF, which are two UTF-16 units. */
const LEADS_PAST_FFFF = ["F0", "F1", "F2", "F3", "F4"];

/** UTF-8 continuation bytes, 80 to BF: every byte of a character but its first. */
const CONTINUATIONS = Arr.map(Arr.range(0x80, 0xbf), (byte) => byte.toString(16));

/**
 * The length of a TEXT column as JavaScript counts it, in UTF-16 code units, without reading it
 * out. A character past U+FFFF is two units; in UTF-8 such a character, and only such a character,
 * starts with one of the bytes F0 to F4, and the bytes those take count its second unit. SQLite's
 * `length` counts the characters, but only up to a first NUL: a text with a NUL counts them by its
 * bytes instead, one for each byte that starts a character. `replace` cannot take a NUL out, and
 * the bytes are counted only then, as it takes a pass over the text for each continuation byte.
 */
export const utf16Length = (column: string) => {
  const pastFFFF = `${bytesOf(column)} - ${bytesOf(without(column, LEADS_PAST_FFFF))}`;

  return `(CASE WHEN instr(CAST(${column} AS BLOB), X'00') = 0 THEN length(${column})
    ELSE ${bytesOf(without(column, CONTINUATIONS))} END + ${pastFFFF})`;
};

/**
 * A note as an agent reads it. `ink` is its ink when that is within the limit, else only the
 * ink's length in UTF-16 units: ink over the limit never leaves SQLite.
 */
type AnnotationRow = Omit<PromptRow, "device_id" | "client_id" | "request_hash" | "ink_json"> & {
  readonly ink: string | number | SqlNull;
};

/**
 * Ink within the limit, or its length in UTF-16 units. A text has no more characters than units:
 * ink over the limit in characters is over it in units, without counting them to know it.
 */
const shownInk = (units: string) =>
  `CASE WHEN length(ink_json) > ${INK_SHOWN} OR ${units} > ${INK_SHOWN} THEN ${units}
   ELSE ink_json END`;

/** The columns of an `AnnotationRow`. */
const ANNOTATION = `id, session_id, kind, document_id, revision, section_id, meta_json, image_blob_id,
  page_blob_id, status, resolved_revision, device_created_at, created_at, review_id, review_page,
  ${shownInk(utf16Length("ink_json"))} AS ink`;

/** The images of an annotation, by blob id. */
export type AnnotationImages = Pick<PromptRow, "id" | "kind" | "image_blob_id" | "page_blob_id">;

/** A plan of sections the server renders, a PDF an agent handed over, or a tablet's own PDF. */
export type DocumentKind = "plan" | "pdf" | "local";

/** What a device lists unless it asks for other kinds. */
export const LISTED_KINDS: ReadonlyArray<DocumentKind> = ["plan", "pdf"];

/** What an agent lists: a local PDF's document too, which its reviews' notes belong to. */
export const ALL_KINDS: ReadonlyArray<DocumentKind> = ["plan", "pdf", "local"];

type DocumentRow = {
  id: string;
  session_id: string;
  title: string;
  kind: DocumentKind;
  latest_revision: number;
  created_at: number;
  updated_at: number;
};

type RevisionRow = {
  document_id: string;
  revision: number;
  base_revision: number | null;
  source_json: string;
  note: string | null;
  resolves_json: string;
  merged: number;
  created_at: number;
  request_hash: string | SqlNull;
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** `now` is the service's clock (Effect's Clock in the running service, so tests can move it). */
const makeStore = (db: SpaceSql, config: ServiceConfig, now: () => number) => {
  const project = (key: string): ProjectConfig | undefined =>
    Option.getOrUndefined(Arr.findFirst(config.projects, (p) => p.key === key));

  // ---------------------------------------------------------------- credentials

  /**
   * A new code, the only active one: the earlier codes stop working, and expired rows go so repeated
   * calls do not pile up. It joins the caller's transaction, which an insert that fails undoes whole:
   * the earlier code keeps working.
   */
  const issuePairingCode = () => {
    const code = newPairingCode();
    const t = now();

    db.sql.exec("DELETE FROM pairing_codes WHERE expires_at < ?", t);
    db.sql.exec("UPDATE pairing_codes SET used_at = ? WHERE used_at IS NULL", t);
    db.sql.exec(
      "INSERT INTO pairing_codes (code_hash, expires_at, created_at) VALUES (?, ?, ?)",
      sha256(normalizePairingCode(code)),
      t + PAIRING_TTL_MS,
      t,
    );

    return {
      code,
      issuedAt: DateTime.formatIso(DateTime.makeUnsafe(t)),
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(t + PAIRING_TTL_MS)),
    };
  };

  /** A new code in a transaction of its own, for a caller with none (the operator). */
  const createPairingCode = () => db.transactionSync(issuePairingCode);

  /**
   * The workspace's one unused, unexpired pairing code, if any: when it was issued and when it
   * expires. Only its digest is stored, so the code itself cannot be shown again.
   */
  const activePairingCode = () =>
    Option.map(
      Option.fromNullishOr(
        first(
          db.sql.exec<{ created_at: number; expires_at: number }>(
            "SELECT created_at, expires_at FROM pairing_codes WHERE used_at IS NULL AND expires_at >= ? ORDER BY created_at DESC LIMIT 1",
            now(),
          ),
        ),
      ),
      (row) => ({
        issuedAt: DateTime.formatIso(DateTime.makeUnsafe(row.created_at)),
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(row.expires_at)),
      }),
    );

  const recentPairingFailures = (t: number) =>
    first(
      db.sql.exec<{ n: number }>(
        "SELECT count(*) AS n FROM pairing_failures WHERE at > ?",
        t - PAIRING_WINDOW_MS,
      ),
    )?.n ?? 0;

  /** True while too many pairing attempts failed lately: pairing waits, whatever the code. */
  const pairingLocked = () => recentPairingFailures(now()) >= PAIRING_MAX_FAILURES;

  /**
   * When the lock ends, while pairing is locked: when the failure that completes the limit leaves
   * the window. None when pairing is open.
   */
  const pairingLockedUntil = () =>
    Option.map(
      Option.fromUndefinedOr(
        first(
          db.sql.exec<{ readonly at: number }>(
            "SELECT at FROM pairing_failures WHERE at > ? ORDER BY at DESC LIMIT 1 OFFSET ?",
            now() - PAIRING_WINDOW_MS,
            PAIRING_MAX_FAILURES - 1,
          ),
        ),
      ),
      ({ at }) => DateTime.formatIso(DateTime.makeUnsafe(at + PAIRING_WINDOW_MS)),
    );

  /** Counts a failed attempt; at the limit, revokes the outstanding code. True when now locked. */
  const pairingFailed = () =>
    db.transactionSync(() => {
      const t = now();

      db.sql.exec("DELETE FROM pairing_failures WHERE at <= ?", t - PAIRING_WINDOW_MS);
      db.sql.exec("INSERT INTO pairing_failures (at) VALUES (?)", t);

      const locked = recentPairingFailures(t) >= PAIRING_MAX_FAILURES;

      if (locked) db.sql.exec("UPDATE pairing_codes SET used_at = ? WHERE used_at IS NULL", t);

      return locked;
    });

  /**
   * Remembers the plugin version a device reports, writing only when it changed. No header at all
   * forgets the version: every request of 0.1.0-alpha.3 and later sends one (the plugin's fetch and
   * all of its native connections), so a tablet without it runs an older plugin, downgraded
   * perhaps. A malformed or over-long header changes nothing: it says nothing reliable.
   */
  const notePluginVersion = (deviceId: string, version: Option.Option<string>) => {
    const write = (value: string | SqlNull) => {
      db.sql.exec(
        `UPDATE credentials SET plugin_version = ?, plugin_version_at = ?
        WHERE id = ? AND kind = 'device' AND plugin_version IS NOT ?`,
        value,
        now(),
        deviceId,
        value,
      );
    };

    Option.match(version, {
      onNone: () => write(null),
      onSome: (value) => (PLUGIN_VERSION.test(value) ? write(value) : undefined),
    });
  };

  const redeemPairingCode = (
    code: string,
    deviceName: string,
    pluginVersion: Option.Option<string> = Option.none(),
  ) =>
    db.transactionSync(() => {
      const t = now();
      const hash = sha256(normalizePairingCode(code));

      // Checked again here, where attempts are counted: requests that passed the first check while
      // their bodies were read must not be judged after the limit was reached.
      if (recentPairingFailures(t) >= PAIRING_MAX_FAILURES) {
        throw new AppError({
          status: 429,
          code: "pairing_locked",
          message: "Too many failed attempts. Create a new code later.",
        });
      }

      const row = first(
        db.sql.exec<{ expires_at: number; used_at: number | SqlNull }>(
          "SELECT expires_at, used_at FROM pairing_codes WHERE code_hash = ?",
          hash,
        ),
      );

      if (row === undefined || row.used_at !== null || row.expires_at < t) {
        throw new AppError({
          status: 401,
          code: "invalid_pairing_code",
          message: "Pairing code is invalid, used or expired",
        });
      }

      db.sql.exec("UPDATE pairing_codes SET used_at = ? WHERE code_hash = ?", t, hash);
      const id = newId("dev");
      const token = newToken("dev");
      db.sql.exec(
        "INSERT INTO credentials (id, kind, name, token_hash, created_at) VALUES (?, 'device', ?, ?, ?)",
        id,
        deviceName,
        sha256(token),
        t,
      );

      const pairedDeviceCount =
        first(
          db.sql.exec<{ n: number }>(
            "SELECT count(*) AS n FROM credentials WHERE kind = 'device' AND revoked_at IS NULL",
          ),
        )?.n ?? 1;

      recordEvent(db, t, {
        name: "device.paired",
        sessionId: Option.none(),
        documentId: Option.none(),
        data: { deviceId: id, pairedDeviceCount },
      });

      notePluginVersion(id, pluginVersion);

      return { deviceId: id, token };
    });

  const createAgentToken = (name: string) => {
    const id = newId("agt");
    const token = newToken("agt");
    db.sql.exec(
      "INSERT INTO credentials (id, kind, name, token_hash, created_at) VALUES (?, 'agent', ?, ?, ?)",
      id,
      name,
      sha256(token),
      now(),
    );

    return { id, token };
  };

  /** Returns the credential id when `token` is an active credential of `kind`. */
  const authenticate = (token: string, kind: CredentialKind): string | null => {
    const hash = sha256(token);
    const t = now();

    const row = first(
      db.sql.exec<{ id: string; kind: string }>(
        "SELECT id, kind FROM credentials WHERE token_hash = ? AND revoked_at IS NULL",
        hash,
      ),
    );

    // Only static credentials: tokens of the retired OAuth server stay in `oauth_access_tokens`
    // and open nothing.
    if (row?.kind !== kind) return null;

    db.sql.exec("UPDATE credentials SET last_used_at = ? WHERE id = ?", t, row.id);

    return row.id;
  };

  const listCredentials = () => {
    const staticCreds = Arr.map(
      db.sql
        .exec<{
          id: string;
          kind: string;
          name: string;
          created_at: number;
          last_used_at: number | SqlNull;
          revoked_at: number | SqlNull;
        }>(
          "SELECT id, kind, name, created_at, last_used_at, revoked_at FROM credentials ORDER BY created_at",
        )
        .toArray(),
      (r) => ({
        id: r.id,
        kind: r.kind,
        name: r.name,
        createdAt: iso(r.created_at),
        lastUsedAt: iso(r.last_used_at),
        revokedAt: iso(r.revoked_at),
      }),
    );

    const oauthGrants = Arr.map(
      db.sql
        .exec<{
          id: string;
          client_name: string;
          created_at: number;
          last_used_at: number | SqlNull;
          revoked_at: number | SqlNull;
        }>(
          "SELECT id, client_name, created_at, last_used_at, revoked_at FROM oauth_grants ORDER BY created_at",
        )
        .toArray(),
      (r) => ({
        id: r.id,
        kind: "oauth",
        name: r.client_name,
        createdAt: iso(r.created_at),
        lastUsedAt: iso(r.last_used_at),
        revokedAt: iso(r.revoked_at),
      }),
    );

    return [...staticCreds, ...oauthGrants];
  };

  /** The plugin version each paired device last reported, by credential id; none for old plugins. */
  const pluginVersions = () =>
    new Map(
      Arr.map(
        db.sql
          .exec<{ id: string; plugin_version: string | SqlNull }>(
            "SELECT id, plugin_version FROM credentials WHERE kind = 'device'",
          )
          .toArray(),
        (row) => [row.id, Option.fromNullOr(row.plugin_version)] as const,
      ),
    );

  const revokeCredential = (id: string) =>
    db.transactionSync(() => {
      const t = now();

      const r = db.sql.exec(
        "UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        t,
        id,
      );

      const g =
        r.rowsWritten > 0
          ? { rowsWritten: 0 }
          : db.sql.exec(
              "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
              t,
              id,
            );

      purgePrincipalSubscriptions(db, id);

      return r.rowsWritten > 0 || g.rowsWritten > 0;
    });

  // ---------------------------------------------------------------- blobs

  const putBlob = (blob: StagedBlob) => {
    db.sql.exec(
      "INSERT INTO blobs (id, mime, sha256, width, height, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      blob.id,
      blob.mime,
      blob.sha256,
      blob.width,
      blob.height,
      blob.inline,
      now(),
    );

    return blob.id;
  };

  const getBlob = (id: string) => {
    const row = first(
      db.sql.exec<BlobRow>("SELECT id, mime, bytes AS inline FROM blobs WHERE id = ?", id),
    );

    return row === undefined ? undefined : storedBlob(row);
  };

  /** A note's whole ink, as the tablet sent it: for drawing it, not for an agent's view of it. */
  const noteInk = (id: string) =>
    first(
      db.sql.exec<{ readonly ink_json: string | SqlNull }>(
        "SELECT ink_json FROM prompts WHERE id = ?",
        id,
      ),
    )?.ink_json;

  /** An image's row with what it is: its digest and size. */
  const blobInfo = (id: string) =>
    Option.getOrUndefined(
      Option.map(
        Option.fromUndefinedOr(
          first(
            db.sql.exec<
              BlobRow & {
                readonly sha256: string;
                readonly width: number | SqlNull;
                readonly height: number | SqlNull;
              }
            >(
              "SELECT id, mime, sha256, width, height, bytes AS inline FROM blobs WHERE id = ?",
              id,
            ),
          ),
        ),
        (row) => ({ ...storedBlob(row), sha256: row.sha256, width: row.width, height: row.height }),
      ),
    );

  /** The composite (src/mcp/inkComposites.ts) made under this key, if it was made. */
  const inkComposite = (key: string) => {
    const row = first(
      db.sql.exec<{ blob_id: string }>("SELECT blob_id FROM ink_composites WHERE key = ?", key),
    );

    return row === undefined ? undefined : getBlob(row.blob_id);
  };

  /** Caches a composite, in place of one whose bytes were lost. */
  const putInkComposite = (key: string, blob: StagedBlob) =>
    db.transactionSync(() => {
      const previous = inkComposite(key);
      db.sql.exec(
        "INSERT OR REPLACE INTO ink_composites (key, blob_id, created_at) VALUES (?, ?, ?)",
        key,
        putBlob(blob),
        now(),
      );

      if (previous !== undefined) db.sql.exec("DELETE FROM blobs WHERE id = ?", previous.id);
    });

  /**
   * Caches a drawing under `key`, which starts with `family` then `generation`: the family keeps at
   * most `keep` drawings of this generation, the oldest leave first, and none of another one. A
   * drawing that leaves takes its blob with it.
   */
  const putCappedComposite = (
    key: string,
    blob: StagedBlob,
    cap: { readonly family: string; readonly generation: string; readonly keep: number },
  ) =>
    db.transactionSync(() => {
      putInkComposite(key, blob);

      const current = `${cap.family}${cap.generation}`;

      const leaving = db.sql.exec<{ readonly key: string; readonly blob_id: string }>(
        `SELECT key, blob_id FROM ink_composites
          WHERE substr(key, 1, length(?)) = ? AND substr(key, 1, length(?)) != ?
         UNION ALL
         SELECT key, blob_id FROM (
           SELECT key, blob_id FROM ink_composites WHERE substr(key, 1, length(?)) = ?
            ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
        cap.family,
        cap.family,
        current,
        current,
        current,
        current,
        cap.keep,
      );

      for (const gone of leaving.toArray()) {
        db.sql.exec("DELETE FROM ink_composites WHERE key = ?", gone.key);
        db.sql.exec("DELETE FROM blobs WHERE id = ?", gone.blob_id);
      }
    });

  // ---------------------------------------------------------------- documents (read)

  const getDocumentRow = (id: string) =>
    first(db.sql.exec<DocumentRow>("SELECT * FROM documents WHERE id = ?", id));

  const getRevisionRow = (documentId: string, revision: number) =>
    first(
      db.sql.exec<RevisionRow>(
        "SELECT * FROM revisions WHERE document_id = ? AND revision = ?",
        documentId,
        revision,
      ),
    );

  // SAFETY: source_json is written only from a normalized source (publish and revise here), and a
  // restore checks each one with normalizeSource before it writes it. A restore keeps the JSON it
  // was given, so a section may hold `"figure": null`: readers treat it as no figure.
  const sourceOf = (row: RevisionRow): DocSource => JSON.parse(row.source_json) as DocSource;

  const requireRevision = (documentId: string, revision?: number) => {
    const doc = getDocumentRow(documentId) ?? notFound("Document");
    const rev = revision ?? doc.latest_revision;
    const row = getRevisionRow(documentId, rev) ?? notFound("Revision");

    return { doc, row, source: sourceOf(row) };
  };

  // ---------------------------------------------------------------- sessions

  const getSessionRow = (id: string) =>
    first(db.sql.exec<SessionRow>("SELECT * FROM sessions WHERE id = ?", id));

  // ---------------------------------------------------------------- prompts (device)

  /** A stored note waits for an agent to read it; `delivered` is only in rows of older versions. */
  const promptView = (p: PromptSummaryRow) => ({
    id: p.id,
    clientId: p.client_id,
    kind: p.kind,
    status: p.status === "received" ? "queued" : p.status,
    reason: null,
    sessionId: p.session_id,
    documentId: p.document_id,
    revision: p.revision,
    sectionId: p.section_id,
    resolvedRevision: p.resolved_revision,
    createdAt: iso(p.created_at),
  });

  const resolveTarget = (deviceId: string, meta: PromptMeta) => {
    const t = meta.target;

    if (t.documentId !== undefined && t.documentId !== "") {
      const doc = getDocumentRow(t.documentId) ?? notFound("Document");

      if (t.revision !== undefined) {
        const rev = getRevisionRow(doc.id, t.revision) ?? notFound("Revision");

        if (
          t.sectionId !== undefined &&
          t.sectionId !== "" &&
          !Arr.some(sourceOf(rev).sections, (s) => s.id === t.sectionId)
        )
          notFound("Section");
      } else if (t.sectionId !== undefined && t.sectionId !== "") {
        const rev = getRevisionRow(doc.id, doc.latest_revision) ?? notFound("Revision");

        if (!Arr.some(sourceOf(rev).sections, (s) => s.id === t.sectionId)) notFound("Section");
      }

      return {
        sessionId: doc.session_id,
        documentId: doc.id,
        revision: t.revision ?? doc.latest_revision,
        created: false,
      };
    }

    const bound = first(
      db.sql.exec<{ session_id: string }>(
        "SELECT session_id FROM page_bindings WHERE device_id = ? AND page_key = ?",
        deviceId,
        t.pageKey,
      ),
    );

    if (bound !== undefined) {
      const s = getSessionRow(bound.session_id) ?? notFound("Session");

      if (t.projectKey !== undefined && t.projectKey !== s.project_key) {
        // Never file a note under another project than the one the user picked.
        throw new AppError({
          status: 409,
          code: "page_project_conflict",
          message:
            "This page already belongs to a session of another project; use a new page for that project",
          details: { projectKey: s.project_key },
        });
      }

      return { sessionId: bound.session_id, documentId: null, revision: null, created: false };
    }

    if (t.projectKey === undefined || t.projectKey === "") {
      return unprocessable(
        "project_required",
        "A blank page needs target.projectKey from GET /v1/device/projects",
      );
    }

    const p =
      project(t.projectKey) ??
      forbidden("project_not_allowed", `Project ${t.projectKey} is not in the allowlist`);

    const id = newId("ses");
    const ts = now();
    db.sql.exec(
      "INSERT INTO sessions (id, project_key, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      p.key,
      `Nomad: ${p.label} [${id}]`,
      deviceId,
      ts,
      ts,
    );

    return { sessionId: id, documentId: null, revision: null, created: true };
  };

  const requestHashOf = (upload: PromptUpload) =>
    sha256(
      Arr.join(
        [
          canonicalJson(upload.meta),
          Option.getOrElse(upload.ink, () => ""),
          upload.image.sha256,
          Option.match(upload.page, { onNone: () => "", onSome: (page) => page.sha256 }),
        ],
        "\n",
      ),
    );

  /**
   * The note this upload already created, if it is a retry; a 409 when its clientId belongs to
   * another note. Lets a caller answer a retry before it stores any bytes again.
   */
  const replayedPrompt = (upload: PromptUpload) => {
    const existing = first(
      db.sql.exec<PromptRow>(
        "SELECT * FROM prompts WHERE device_id = ? AND client_id = ?",
        upload.deviceId,
        upload.meta.clientId,
      ),
    );

    if (existing === undefined) return undefined;

    if (existing.request_hash !== requestHashOf(upload)) {
      throw new AppError({
        status: 409,
        code: "idempotency_conflict",
        message: "clientId was already used for a different prompt",
      });
    }

    return { prompt: promptView(existing), replayed: true };
  };

  const createPrompt = (
    input: Omit<PromptUpload, "image" | "page"> & {
      readonly image: StagedBlob;
      readonly page: Option.Option<StagedBlob>;
    },
  ) =>
    db.transactionSync(() => {
      const { deviceId, meta } = input;
      const replayed = replayedPrompt(input);

      if (replayed !== undefined) return replayed;

      const target = resolveTarget(deviceId, meta);
      const ts = now();
      db.sql.exec(
        "INSERT OR IGNORE INTO page_bindings (device_id, page_key, session_id, created_at) VALUES (?, ?, ?, ?)",
        deviceId,
        meta.target.pageKey,
        target.sessionId,
        ts,
      );
      const id = newId("ann");
      db.sql.exec(
        `INSERT INTO prompts (id, device_id, client_id, request_hash, session_id, kind, document_id, revision, section_id,
           meta_json, ink_json, image_blob_id, page_blob_id, status, device_created_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)`,
        id,
        deviceId,
        meta.clientId,
        requestHashOf(input),
        target.sessionId,
        meta.kind,
        target.documentId,
        target.revision,
        meta.target.sectionId ?? null,
        JSON.stringify({ page: meta.page, rect: meta.rect ?? null, text: meta.text ?? null }),
        Option.getOrNull(input.ink),
        putBlob(input.image),
        Option.getOrNull(Option.map(input.page, putBlob)),
        meta.createdAt ?? null,
        ts,
      );
      db.sql.exec("UPDATE sessions SET updated_at = ? WHERE id = ?", ts, target.sessionId);

      recordEvent(db, ts, {
        name: "annotation.created",
        sessionId: Option.some(target.sessionId),
        documentId: Option.fromNullOr(target.documentId),
        data: {
          annotationId: id,
          sessionId: target.sessionId,
          deviceId,
          kind: meta.kind,
          documentId: target.documentId,
          revision: target.revision,
          sectionId: meta.target.sectionId ?? null,
          pendingAnnotations: unreadCount(target.sessionId),
        },
      });

      const row =
        first(db.sql.exec<PromptRow>("SELECT * FROM prompts WHERE id = ?", id)) ??
        notFound("Prompt");

      return { prompt: promptView(row), replayed: false };
    });

  const getPromptRow = (id: string) =>
    first(db.sql.exec<PromptRow>("SELECT * FROM prompts WHERE id = ?", id));

  const getPrompt = (id: string) => promptView(getPromptRow(id) ?? notFound("Prompt"));

  const promptImage = (id: string, which: "image" | "page") => {
    const p = getPromptRow(id) ?? notFound("Prompt");
    const blobId = which === "image" ? p.image_blob_id : p.page_blob_id;

    return (blobId !== null && blobId !== "" ? getBlob(blobId) : undefined) ?? notFound("Image");
  };

  const documentSummary = (d: DocumentRow) => ({
    id: d.id,
    sessionId: d.session_id,
    kind: d.kind,
    title: d.title,
    latestRevision: d.latest_revision,
    createdAt: iso(d.created_at),
    updatedAt: iso(d.updated_at),
  });

  /** `kind IN (…)` for these kinds, with one parameter each. */
  const kindIn = (kinds: ReadonlyArray<DocumentKind>) =>
    `kind IN (${Arr.join(
      Arr.map(kinds, () => "?"),
      ", ",
    )})`;

  const sessionView = (id: string, kinds: ReadonlyArray<DocumentKind> = LISTED_KINDS) => {
    const s = getSessionRow(id) ?? notFound("Session");

    const prompts = db.sql
      .exec<PromptSummaryRow>(
        `SELECT ${PROMPT_SUMMARY} FROM prompts WHERE session_id = ? ORDER BY created_at DESC LIMIT 50`,
        id,
      )
      .toArray();

    const docs = db.sql
      .exec<DocumentRow>(
        `SELECT * FROM documents WHERE session_id = ? AND ${kindIn(kinds)} ORDER BY created_at`,
        id,
        ...kinds,
      )
      .toArray();

    return {
      id: s.id,
      projectKey: s.project_key,
      projectLabel: project(s.project_key)?.label ?? s.project_key,
      title: s.title,
      documents: Arr.map(docs, documentSummary),
      prompts: Arr.map(prompts, promptView),
      createdAt: iso(s.created_at),
      updatedAt: iso(s.updated_at),
    };
  };

  const listDocuments = (sessionId?: string, kinds: ReadonlyArray<DocumentKind> = LISTED_KINDS) =>
    Arr.map(
      sessionId !== undefined && sessionId !== ""
        ? db.sql
            .exec<DocumentRow>(
              `SELECT * FROM documents WHERE session_id = ? AND ${kindIn(kinds)} ORDER BY updated_at DESC`,
              sessionId,
              ...kinds,
            )
            .toArray()
        : db.sql
            .exec<DocumentRow>(
              `SELECT * FROM documents WHERE ${kindIn(kinds)} ORDER BY updated_at DESC LIMIT 200`,
              ...kinds,
            )
            .toArray(),
      documentSummary,
    );

  const revisionList = (documentId: string) =>
    db.sql
      .exec<Omit<RevisionRow, "source_json">>(
        `SELECT document_id, revision, base_revision, note, resolves_json, merged, created_at
           FROM revisions WHERE document_id = ? ORDER BY revision`,
        documentId,
      )
      .toArray()
      .map((r) => ({
        revision: r.revision,
        baseRevision: r.base_revision,
        merged: r.merged === 1,
        note: r.note,
        // SAFETY: resolves_json is written from an array of annotation ids, and a restore decodes
        // each one as an array of strings before it writes it.
        resolves: JSON.parse(r.resolves_json) as string[],
        createdAt: iso(r.created_at),
      }));

  const documentDetail = (documentId: string) => {
    const doc = getDocumentRow(documentId) ?? notFound("Document");

    return { ...documentSummary(doc), revisions: revisionList(documentId) };
  };

  /** The notes on a document, without their ink or meta: a view of each, never their payloads. */
  const sectionAnnotations = (documentId: string) =>
    db.sql
      .exec<PromptSummaryRow>(
        `SELECT ${PROMPT_SUMMARY} FROM prompts WHERE document_id = ? ORDER BY created_at`,
        documentId,
      )
      .toArray();

  /**
   * The document standing for a PDF only this tablet has: one per file (by its digest), in a session
   * of its own like a blank page's, in the workspace's first allowlisted project. Its title follows
   * the name the user last confirmed.
   */
  const localDocument = (
    deviceId: string,
    file: { readonly sha256: string; readonly title: string; readonly pageCount: number },
  ) => {
    const known = first(
      db.sql.exec<{ readonly document_id: string }>(
        "SELECT document_id FROM local_files WHERE device_id = ? AND sha256 = ?",
        deviceId,
        file.sha256,
      ),
    );

    const t = now();
    const source = canonicalJson({ title: file.title, sections: [] });

    if (known !== undefined) {
      const doc = getDocumentRow(known.document_id) ?? notFound("Document");

      if (doc.title !== file.title) {
        db.sql.exec(
          "UPDATE documents SET title = ?, updated_at = ? WHERE id = ?",
          file.title,
          t,
          doc.id,
        );
        db.sql.exec(
          "UPDATE revisions SET source_json = ? WHERE document_id = ? AND revision = 1",
          source,
          doc.id,
        );
      }

      return doc;
    }

    const p =
      config.projects[0] ??
      unprocessable(
        "project_required",
        "Reviews of local PDFs go to the workspace's first allowlisted project, and it has none",
      );

    const sessionId = newId("ses");
    const id = newId("doc");

    db.sql.exec(
      "INSERT INTO sessions (id, project_key, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      sessionId,
      p.key,
      `Nomad: ${p.label} [${sessionId}]`,
      deviceId,
      t,
      t,
    );
    db.sql.exec(
      "INSERT INTO documents (id, session_id, title, latest_revision, created_at, updated_at, kind) VALUES (?, ?, ?, 1, ?, ?, 'local')",
      id,
      sessionId,
      file.title,
      t,
      t,
    );
    db.sql.exec(
      "INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at) VALUES (?, 1, NULL, ?, NULL, '[]', 0, ?)",
      id,
      source,
      t,
    );
    db.sql.exec(
      "INSERT INTO local_files (document_id, device_id, sha256, page_count, created_at) VALUES (?, ?, ?, ?, ?)",
      id,
      deviceId,
      file.sha256,
      file.pageCount,
      t,
    );

    return getDocumentRow(id) ?? notFound("Document");
  };

  const reviews = reviewTables(db, now, {
    requireRevision,
    putBlob,
    promptView,
    unreadCount: (sessionId) => unreadCount(sessionId),
    documentKind: (documentId) => (getDocumentRow(documentId) ?? notFound("Document")).kind,
    pdfFile: (documentId, revision) =>
      Option.map(Option.fromUndefinedOr(pdfs.fileRow(documentId, revision)), (row) => ({
        sha256: row.sha256,
        pageCount: row.page_count,
      })),
    localDocument,
  });

  // ---------------------------------------------------------------- agent side

  /** A section as the user saw it, its figure only when it has one. */
  const sectionAsSeen = (section: Section) => {
    const shown = { title: section.title, body: section.body };

    return Predicate.isNotNullish(section.figure) ? { ...shown, figure: section.figure } : shown;
  };

  const annotationView = (p: AnnotationRow) => {
    const meta = JSON.parse(p.meta_json) as { page: unknown; rect: unknown; text: string | null };
    let target: Record<string, unknown> | null = null;

    if (p.document_id !== null && p.document_id !== "") {
      const doc = getDocumentRow(p.document_id) ?? notFound("Document");
      const rev = p.revision === null ? undefined : getRevisionRow(p.document_id, p.revision);

      const section =
        p.section_id !== null && p.section_id !== "" && rev !== undefined
          ? Option.getOrUndefined(
              Arr.findFirst(sourceOf(rev).sections, (s) => s.id === p.section_id),
            )
          : undefined;

      target = {
        documentId: p.document_id,
        revision: p.revision,
        currentRevision: doc.latest_revision,
        stale: p.revision !== null && p.revision < doc.latest_revision,
        sectionId: p.section_id,
        // The section exactly as the user saw it when writing the note.
        sectionAtRevision: section === undefined ? null : sectionAsSeen(section),
      };
    }

    // Shown ink stays JSON text here; the MCP answer parses it (mcp/server.ts). `bytes` is its
    // length in UTF-16 units, as it always was.
    const ink = Predicate.isNumber(p.ink)
      ? { omitted: true, bytes: p.ink }
      : Option.getOrNull(Option.filter(Option.fromNullOr(p.ink), Str.isNonEmpty));

    const view = {
      id: p.id,
      kind: p.kind,
      status: p.status,
      sessionId: p.session_id,
      createdAt: iso(p.created_at),
      deviceCreatedAt: p.device_created_at,
      target,
      page: meta.page,
      rect: meta.rect,
      text: meta.text,
      ink,
      hasPageImage: p.page_blob_id !== null,
      resolvedRevision: p.resolved_revision,
    };

    return Option.match(reviews.pageOf(p), {
      onNone: () => view,
      onSome: (review) => ({ ...view, review }),
    });
  };

  /**
   * Annotations for the agent, oldest first, without changing anything: the caller reads their
   * images, then reports what it hands over with `markSeen`. A failure in between loses no note.
   */
  const agentAnnotations = (q: {
    readonly sessionId?: string | undefined;
    readonly documentId?: string | undefined;
    readonly reviewId?: Option.Option<string>;
    readonly after?: Option.Option<string>;
    /** pending: unread; unresolved: unread + seen but not resolved; all: history. */
    readonly status: "pending" | "unresolved" | "all";
    readonly limit: number;
    /** How many of the rows found fit in one answer, counted from the first. */
    readonly fitting: (rows: ReadonlyArray<AnnotationImages>) => number;
  }) =>
    db.transactionSync(() => {
      const where: string[] = [];
      const params: (string | number)[] = [];
      const sessionId = Option.fromUndefinedOr(q.sessionId);
      const documentId = Option.fromUndefinedOr(q.documentId);
      const reviewId = q.reviewId ?? Option.none();
      const after = q.after ?? Option.none();

      if (q.sessionId !== undefined && q.sessionId !== "") {
        if (getSessionRow(q.sessionId) === undefined) notFound("Session");
        where.push("session_id = ?");
        params.push(q.sessionId);
      }

      if (q.documentId !== undefined && q.documentId !== "") {
        if (getDocumentRow(q.documentId) === undefined) notFound("Document");
        where.push("document_id = ?");
        params.push(q.documentId);
      }

      if (Option.isSome(reviewId)) {
        const review =
          first(
            db.sql.exec<{
              readonly session_id: string;
              readonly document_id: string;
              readonly state: string;
            }>("SELECT session_id, document_id, state FROM reviews WHERE id = ?", reviewId.value),
          ) ?? notFound("Review");

        if (review.state !== "submitted") notFound("Review");

        if (Option.isSome(sessionId) && review.session_id !== sessionId.value) {
          unprocessable(
            "invalid_arguments",
            `Review ${reviewId.value} does not belong to session ${sessionId.value}`,
          );
        }

        if (Option.isSome(documentId) && review.document_id !== documentId.value) {
          unprocessable(
            "invalid_arguments",
            `Review ${reviewId.value} does not belong to document ${documentId.value}`,
          );
        }

        where.push("review_id = ?");
        params.push(reviewId.value);
      }

      if (Option.isSome(after)) {
        const cursor =
          first(
            db.sql.exec<{
              readonly rowid: number;
              readonly created_at: number;
              readonly review_id: string | SqlNull;
              readonly review_page: number | SqlNull;
              readonly session_id: string;
              readonly document_id: string | SqlNull;
            }>(
              "SELECT rowid, created_at, review_id, review_page, session_id, document_id FROM prompts WHERE id = ?",
              after.value,
            ),
          ) ?? notFound("Annotation");

        if (Option.isSome(sessionId) && cursor.session_id !== sessionId.value) {
          unprocessable(
            "invalid_arguments",
            `Annotation ${after.value} does not belong to session ${sessionId.value}`,
          );
        }

        if (Option.isSome(documentId) && cursor.document_id !== documentId.value) {
          unprocessable(
            "invalid_arguments",
            `Annotation ${after.value} does not belong to document ${documentId.value}`,
          );
        }

        if (Option.isSome(reviewId) && cursor.review_id !== reviewId.value) {
          unprocessable(
            "invalid_arguments",
            `Annotation ${after.value} does not belong to review ${reviewId.value}`,
          );
        }

        where.push(
          "(created_at, coalesce(review_id, ''), coalesce(review_page, -1), rowid) > (?, ?, ?, ?)",
        );
        params.push(
          cursor.created_at,
          cursor.review_id ?? "",
          cursor.review_page ?? -1,
          cursor.rowid,
        );
      }

      if (q.status === "pending") where.push("status IN ('received', 'delivered')");

      if (q.status === "unresolved") where.push("status IN ('received', 'delivered', 'seen')");
      const clause = where.length > 0 ? `WHERE ${Arr.join(where, " AND ")}` : "";

      const found = db.sql
        .exec<AnnotationRow>(
          // The pages of a review have one time: they stay together, in page order.
          `SELECT ${ANNOTATION} FROM prompts ${clause} ORDER BY created_at, coalesce(review_id, ''), coalesce(review_page, -1), rowid LIMIT ?`,
          ...params,
          q.limit,
        )
        .toArray();

      const total =
        first(db.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM prompts ${clause}`, ...params))
          ?.n ?? 0;

      const rows = found.slice(0, q.fitting(found));

      return { annotations: Arr.map(rows, annotationView), remaining: total - rows.length, rows };
    });

  /** Marks the unread ones of these annotations seen. */
  const markSeen = (ids: ReadonlyArray<string>) =>
    db.transactionSync(() => {
      const unread = Arr.flatMap(ids, (id) =>
        Arr.filter(
          Arr.fromNullishOr(
            first(
              db.sql.exec<Pick<PromptRow, "id" | "status">>(
                "SELECT id, status FROM prompts WHERE id = ?",
                id,
              ),
            ),
          ),
          (row) => row.status === "received" || row.status === "delivered",
        ),
      );

      const t = now();

      for (const r of unread)
        db.sql.exec("UPDATE prompts SET status = 'seen', seen_at = ? WHERE id = ?", t, r.id);
    });

  const pendingIn = (sessionId: string) =>
    Arr.map(
      db.sql
        .exec<{ id: string }>(
          "SELECT id FROM prompts WHERE session_id = ? AND status IN ('received', 'delivered') ORDER BY created_at",
          sessionId,
        )
        .toArray(),
      (r) => r.id,
    );

  const applyResolves = (
    sessionId: string,
    ids: readonly string[],
    documentId: string,
    revision: number,
  ) => {
    for (const id of ids) {
      const p = first(
        db.sql.exec<{ readonly session_id: string }>(
          "SELECT session_id FROM prompts WHERE id = ?",
          id,
        ),
      );

      if (p === undefined || p.session_id !== sessionId) {
        unprocessable(
          "invalid_resolves",
          `Annotation ${id} does not belong to session ${sessionId}`,
        );
      }
    }

    const t = now();

    for (const id of ids) {
      db.sql.exec(
        "UPDATE prompts SET status = 'resolved', resolved_revision = ?, resolved_at = ?, document_id = coalesce(document_id, ?) WHERE id = ?",
        revision,
        t,
        documentId,
        id,
      );
    }
  };

  const insertRevision = (
    documentId: string,
    revision: number,
    source: DocSource,
    extra: {
      base: number | null;
      note: string | null;
      resolves: readonly string[];
      merged: boolean;
      requestHash: Option.Option<string>;
    },
  ) =>
    db.sql.exec(
      "INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at, request_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      documentId,
      revision,
      extra.base,
      JSON.stringify(source),
      extra.note,
      JSON.stringify(extra.resolves),
      extra.merged ? 1 : 0,
      now(),
      Option.getOrNull(extra.requestHash),
    );

  const viewPath = (documentId: string, revision: number) =>
    `/v1/device/documents/${documentId}/revisions/${revision}`;

  /** A new session for a plan an agent publishes in an allowlisted project. */
  const bindAgentSession = (binding: AgentBinding): SessionRow => {
    const p =
      project(binding.projectKey) ??
      forbidden("project_not_allowed", `Project ${binding.projectKey} is not in the allowlist`);

    const id = newId("ses");
    const ts = now();
    db.sql.exec(
      "INSERT INTO sessions (id, project_key, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      p.key,
      `Manual: ${p.label} [${id}]`,
      binding.agentId,
      ts,
      ts,
    );

    return getSessionRow(id) ?? notFound("Session");
  };

  /** Refuses a session target a new document cannot go to: unknown, or not allowlisted. */
  const checkSession = (sessionId: Option.Option<string>, projectKey: Option.Option<string>) => {
    if (Option.isSome(sessionId)) {
      getSessionRow(sessionId.value) ?? notFound("Session");

      return;
    }

    if (Option.isNone(projectKey)) {
      unprocessable(
        "session_required",
        "Pass sessionId, or projectKey to publish in an allowlisted project",
      );

      return;
    }

    if (project(projectKey.value) === undefined) {
      forbidden("project_not_allowed", `Project ${projectKey.value} is not in the allowlist`);
    }
  };

  const pdfs = pdfTables(db, now, {
    putBlob,
    checkSession,
    sessionFor: (sessionId, projectKey, agentId) => {
      checkSession(sessionId, projectKey);

      return Option.match(sessionId, {
        onSome: (id) => id,
        onNone: () =>
          bindAgentSession({ projectKey: Option.getOrElse(projectKey, () => ""), agentId }).id,
      });
    },
    expandResolves: reviews.expandResolves,
    applyResolves,
    pendingIn,
  });

  type PublishInput = {
    readonly sessionId?: string | undefined;
    readonly binding?: AgentBinding | undefined;
    readonly actorId?: string;
    readonly title: unknown;
    readonly sections: unknown;
    readonly typeface?: unknown;
    readonly resolves: readonly string[];
    readonly note: string | null;
  };

  /** The rows of a new document, inside the caller's transaction. */
  const publishRows = (input: PublishInput) => {
    const source = withTypeface(normalizeSource(input.title, input.sections), parseTypeface(input));

    const session =
      input.sessionId !== undefined && input.sessionId !== ""
        ? (getSessionRow(input.sessionId) ?? notFound("Session"))
        : input.binding !== undefined
          ? bindAgentSession(input.binding)
          : unprocessable(
              "session_required",
              "Pass sessionId, or projectKey to publish in an allowlisted project",
            );

    const resolves = reviews.expandResolves(session.id, Option.none(), input.resolves);
    const id = newId("doc");
    const t = now();
    db.sql.exec(
      "INSERT INTO documents (id, session_id, title, latest_revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
      id,
      session.id,
      source.title,
      t,
      t,
    );
    insertRevision(id, 1, source, {
      base: null,
      note: input.note,
      resolves,
      merged: false,
      requestHash: Option.none(),
    });
    applyResolves(session.id, resolves, id, 1);

    recordEvent(db, t, {
      name: "document.updated",
      sessionId: Option.some(session.id),
      documentId: Option.some(id),
      data: {
        documentId: id,
        sessionId: session.id,
        revision: 1,
        sectionCount: source.sections.length,
        resolvedCount: resolves.length,
        merged: false,
        updatedByCredentialId: input.actorId ?? input.binding?.agentId ?? null,
      },
    });

    return {
      sessionId: session.id,
      documentId: id,
      revision: 1,
      typeface: typefaceOf(source),
      sections: Arr.map(source.sections, (s) => ({ id: s.id, title: s.title })),
      viewPath: viewPath(id, 1),
      pendingAnnotations: pendingIn(session.id),
    };
  };

  const publish = (input: PublishInput) => db.transactionSync(() => publishRows(input));

  type UpdateResult =
    | {
        readonly status: "updated";
        readonly documentId: string;
        readonly revision: number;
        readonly typeface: Typeface;
        readonly merged: boolean;
        readonly sections: readonly { id: string; title: string }[];
        readonly viewPath: string;
        readonly pendingAnnotations: readonly string[];
      }
    | {
        readonly status: "conflict";
        readonly documentId: string;
        readonly baseRevision: number;
        readonly currentRevision: number;
        readonly conflicts: readonly Conflict[];
      };

  const update = (input: {
    readonly documentId: string;
    readonly baseRevision: number;
    readonly actorId?: string;
    readonly title: unknown;
    readonly sections: unknown;
    readonly typeface?: unknown;
    readonly resolves: readonly string[];
    readonly note: string | null;
  }): UpdateResult =>
    db.transactionSync(() => {
      const doc = getDocumentRow(input.documentId) ?? notFound("Document");

      if (doc.kind !== "plan") {
        unprocessable(
          "pdf_document",
          `Document ${doc.id} is a PDF: hand over its next revision with manual_upload_pdf (documentId and baseRevision)`,
        );
      }

      const baseRow = getRevisionRow(doc.id, input.baseRevision) ?? notFound("Base revision");
      const base = sourceOf(baseRow);
      const requestedTypeface = parseTypeface(input);
      const fixedTypeface = typefaceOf(base);

      if (Option.isSome(requestedTypeface) && requestedTypeface.value !== fixedTypeface) {
        unprocessable(
          "typeface_immutable",
          `Document typeface is fixed at "${fixedTypeface}" and cannot be changed to "${requestedTypeface.value}"`,
        );
      }

      const requestHash = sha256(
        canonicalJson({
          documentId: doc.id,
          baseRevision: input.baseRevision,
          title: input.title,
          sections: input.sections,
          typeface: input.typeface,
          resolves: input.resolves,
          note: input.note,
        }),
      );

      const replayed = first(
        db.sql.exec<RevisionRow>(
          "SELECT * FROM revisions WHERE document_id = ? AND request_hash = ?",
          doc.id,
          requestHash,
        ),
      );

      if (replayed !== undefined) {
        const replayedSource = sourceOf(replayed);

        return {
          status: "updated",
          documentId: doc.id,
          revision: replayed.revision,
          typeface: typefaceOf(replayedSource),
          merged: replayed.merged === 1,
          sections: Arr.map(replayedSource.sections, ({ id, title }) => ({ id, title })),
          viewPath: viewPath(doc.id, replayed.revision),
          pendingAnnotations: pendingIn(doc.session_id),
        };
      }

      const ours = withTypeface(
        normalizeSource(input.title ?? base.title, input.sections),
        Option.fromUndefinedOr(base.typeface),
      );

      let next: DocSource = ours;
      let merged = false;

      if (input.baseRevision !== doc.latest_revision) {
        const current = sourceOf(
          getRevisionRow(doc.id, doc.latest_revision) ?? notFound("Revision"),
        );

        const m = merge3(base, current, ours);

        if (!m.ok) {
          return {
            status: "conflict",
            documentId: doc.id,
            baseRevision: input.baseRevision,
            currentRevision: doc.latest_revision,
            conflicts: m.conflicts,
          };
        }

        next = m.source;
        merged = true;
      }

      const resolves = reviews.expandResolves(doc.session_id, Option.some(doc.id), input.resolves);
      const revision = doc.latest_revision + 1;
      const ts = now();

      insertRevision(doc.id, revision, next, {
        base: input.baseRevision,
        note: input.note,
        resolves,
        merged,
        requestHash: Option.some(requestHash),
      });
      db.sql.exec(
        "UPDATE documents SET latest_revision = ?, title = ?, updated_at = ? WHERE id = ?",
        revision,
        next.title,
        ts,
        doc.id,
      );
      applyResolves(doc.session_id, resolves, doc.id, revision);

      recordEvent(db, ts, {
        name: "document.updated",
        sessionId: Option.some(doc.session_id),
        documentId: Option.some(doc.id),
        data: {
          documentId: doc.id,
          sessionId: doc.session_id,
          revision,
          sectionCount: next.sections.length,
          resolvedCount: resolves.length,
          merged,
          updatedByCredentialId: input.actorId ?? null,
        },
      });

      return {
        status: "updated",
        documentId: doc.id,
        revision,
        typeface: typefaceOf(next),
        merged,
        sections: Arr.map(next.sections, (s) => ({ id: s.id, title: s.title })),
        viewPath: viewPath(doc.id, revision),
        pendingAnnotations: pendingIn(doc.session_id),
      };
    });

  const listSessions = () =>
    Arr.map(
      db.sql
        .exec<SessionRow & { pending: number; seen: number }>(
          `SELECT s.*,
           (SELECT count(*) FROM prompts p WHERE p.session_id = s.id AND p.status IN ('received', 'delivered'))
             + (SELECT count(*) FROM reviews r WHERE r.session_id = s.id AND ${UNSEEN_ERASURES}) AS pending,
           (SELECT count(*) FROM prompts p WHERE p.session_id = s.id AND p.status = 'seen') AS seen
         FROM sessions s ORDER BY s.updated_at DESC LIMIT 100`,
        )
        .toArray(),
      (s) => ({
        sessionId: s.id,
        project: s.project_key,
        title: s.title,
        pendingAnnotations: s.pending,
        /** Read by an agent but not resolved yet (e.g. the turn was interrupted). */
        seenUnresolvedAnnotations: s.seen,
        documents: Arr.map(listDocuments(s.id, ALL_KINDS), (d) => ({
          documentId: d.id,
          kind: d.kind,
          title: d.title,
          latestRevision: d.latestRevision,
        })),
        updatedAt: iso(s.updated_at),
      }),
    );

  const agentDocument = (documentId: string, revision?: number) => {
    const { doc, row, source } = requireRevision(documentId, revision);

    const anns = Arr.map(sectionAnnotations(doc.id), (p) => ({
      id: p.id,
      sectionId: p.section_id,
      revision: p.revision,
      status: p.status,
      resolvedRevision: p.resolved_revision,
    }));

    const shared = {
      documentId: doc.id,
      sessionId: doc.session_id,
      kind: doc.kind,
      title: source.title,
      revision: row.revision,
      latestRevision: doc.latest_revision,
      revisions: revisionList(doc.id),
      annotations: anns,
    };

    if (doc.kind === "local") {
      return {
        ...shared,
        local: {
          note: "A PDF only on the user's tablet: Manual has the pages they marked and confirmed, never the file. Answer in a session message or a new document.",
        },
      };
    }

    if (doc.kind === "pdf") {
      const file = pdfs.file(doc.id, row.revision);

      return {
        ...shared,
        pdf: {
          sha256: file.sha256,
          byteLength: file.byteLength,
          pageCount: file.pageCount,
          filename: file.filename,
        },
      };
    }

    return { ...shared, typeface: typefaceOf(source), source };
  };

  // ---------------------------------------------------------------- device document views

  const revisionView = (documentId: string, revision: number) => {
    const { doc, row, source } = requireRevision(documentId, revision);
    const anns = sectionAnnotations(doc.id);

    return {
      documentId: doc.id,
      sessionId: doc.session_id,
      kind: doc.kind,
      title: source.title,
      typeface: typefaceOf(source),
      revision: row.revision,
      latestRevision: doc.latest_revision,
      createdAt: iso(row.created_at),
      sections: Arr.map(source.sections, (s: Section) => ({
        id: s.id,
        title: s.title,
        body: s.body,
        figure: s.figure ?? null,
        png: `/v1/device/documents/${doc.id}/revisions/${row.revision}/sections/${s.id}.png`,
        annotations: Arr.map(
          Arr.filter(anns, (a) => a.section_id === s.id),
          promptView,
        ),
      })),
    };
  };

  const getRender = (documentId: string, revision: number, sectionId: string) => {
    const r = first(
      db.sql.exec<{ blob_id: string }>(
        "SELECT blob_id FROM renders WHERE document_id = ? AND revision = ? AND section_id = ?",
        documentId,
        revision,
        sectionId,
      ),
    );

    return r === undefined ? undefined : getBlob(r.blob_id);
  };

  /** Caches a render, in place of one whose bytes were lost. */
  const putRender = (documentId: string, revision: number, sectionId: string, blob: StagedBlob) =>
    db.transactionSync(() => {
      const previous = getRender(documentId, revision, sectionId);
      db.sql.exec(
        "INSERT OR REPLACE INTO renders (document_id, revision, section_id, blob_id) VALUES (?, ?, ?, ?)",
        documentId,
        revision,
        sectionId,
        putBlob(blob),
      );

      if (previous !== undefined) db.sql.exec("DELETE FROM blobs WHERE id = ?", previous.id);
    });

  /** Image of an annotation of the same session, for `![](annotation:<id>)` blocks in documents. */
  const annotationImage = (id: string, sessionId: string) => {
    const p = getPromptRow(id);

    return p?.session_id === sessionId ? getBlob(p.image_blob_id) : undefined;
  };

  /** Unread notes of a session: unread annotations, and reviews that only erased pages. */
  const unreadCount = (sessionId: string) =>
    first(
      db.sql.exec<{ n: number }>(
        `SELECT (SELECT count(*) FROM prompts WHERE session_id = ? AND status IN ('received', 'delivered'))
            + (SELECT count(*) FROM reviews WHERE session_id = ? AND ${UNSEEN_ERASURES}) AS n`,
        sessionId,
        sessionId,
      ),
    )?.n ?? 0;

  /** Allowlisted projects as agents and devices may see them: key and label, never the configured path. */
  const listProjects = () => Arr.map(config.projects, (p) => ({ key: p.key, label: p.label }));

  return {
    project,
    listProjects,
    unreadCount,
    createPairingCode,
    issuePairingCode,
    activePairingCode,
    pairingLocked,
    pairingLockedUntil,
    pairingFailed,
    notePluginVersion,
    pluginVersions,
    redeemPairingCode,
    createAgentToken,
    authenticate,
    listCredentials,
    revokeCredential,
    replayedPrompt,
    createPrompt,
    getPrompt,
    promptImage,
    sessionView,
    getSessionRow,
    listDocuments,
    documentDetail,
    revisionView,
    requireRevision,
    getRender,
    putRender,
    annotationImage,
    reviews,
    pdfs,
    agentAnnotations,
    markSeen,
    getBlob,
    blobInfo,
    noteInk,
    inkComposite,
    putInkComposite,
    putCappedComposite,
    publish,
    publishRows,
    update,
    listSessions,
    agentDocument,
  };
};

export type Store = ReturnType<typeof makeStore>;

/** The store of the running service, on its database, configuration and clock. */
export class Repository extends Context.Service<Repository, Store>()(
  "manual/core/store/Repository",
  {
    make: Effect.gen(function* () {
      const db = yield* Database;
      const config = yield* ManualConfig;
      const clock = yield* Clock.Clock;

      return makeStore(db, config, () => clock.currentTimeMillisUnsafe());
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
