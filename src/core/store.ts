import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import type { StagedBlob, StoredBlob } from "./blobs.ts";
import { ManualConfig, type ProjectConfig, type ServiceConfig } from "./config.ts";
import { Database, type Db, type SqlNull } from "./db.ts";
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
import { reviewTables } from "./reviews.ts";

const PAIRING_TTL_MS = 10 * 60_000;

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

/** An agent thread asking to publish without a device-created session. */
interface AgentBinding {
  readonly projectKey: string;
  /** Host thread id, already verified against the project's thread list; null only without a host. */
  readonly threadId: string | null;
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

interface SessionRow {
  id: string;
  project_key: string;
  title: string;
  thread_id: string | null;
  wake_pending: number;
  /** 1: an unidentified launch may exist; never launch again for this session (see `manual recover`). */
  launch_blocked: number;
  /** Manual Cloud: the connector installation allowed to wake the session's thread, if any. */
  wake_owner: string | SqlNull;
  /** Manual Cloud: 1 when that installation has a thread for the session. */
  wake_linked: number;
  agent_state: string | null;
  agent_state_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface PromptRow {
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
}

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

/** The images of an annotation, by blob id. */
export type AnnotationImages = Pick<PromptRow, "id" | "kind" | "image_blob_id" | "page_blob_id">;

export interface DeliveryRow {
  id: string;
  session_id: string;
  kind: "start" | "send";
  state: "pending" | "dispatching" | "held" | "sent" | "failed";
  reason: string | null;
  attempts: number;
  next_attempt_at: number;
  consumed_at: number | null;
  fingerprint: string | null;
  /** clientRequestId sent with every attempt of this wake-up. */
  request_key: string;
  request_namespace: string | null;
  /** T3 project (launch) or thread (send) the latest attempt wrote to. */
  request_target: string | null;
  unconfirmed: number;
  created_at: number;
  updated_at: number;
}

/**
 * Device-visible delivery reasons. A fixed vocabulary: host stderr, paths and
 * other diagnostics stay in the server log.
 */
export type DeliveryReason =
  | "needs_input"
  | "agent_busy"
  | "status_unknown"
  | "host_unavailable"
  | "host_timeout"
  | "host_failed"
  | "host_invalid_output"
  | "host_auth_required"
  | "host_permission_denied"
  | "host_unsupported"
  | "thread_not_sendable"
  | "delivery_unconfirmed"
  | "reconcile_pending"
  | "project_not_configured"
  | "thread_already_bound"
  | "already_read";

interface DocumentRow {
  id: string;
  session_id: string;
  title: string;
  latest_revision: number;
  created_at: number;
  updated_at: number;
}

interface RevisionRow {
  document_id: string;
  revision: number;
  base_revision: number | null;
  source_json: string;
  note: string | null;
  resolves_json: string;
  merged: number;
  created_at: number;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

const StoredResolves = Schema.String.pipe(Schema.Array, Schema.fromJsonString);

const SectionWithId = Schema.Struct({ id: Schema.NonEmptyString });

/** `now` is the service's clock (Effect's Clock in the running service, so tests can move it). */
const makeStore = (db: Db, config: ServiceConfig, now: () => number) => {
  const project = (key: string): ProjectConfig | undefined =>
    config.projects.find((p) => p.key === key);

  // ---------------------------------------------------------------- credentials

  const createPairingCode = () => {
    const code = newPairingCode();
    const t = now();
    db.run(
      "INSERT INTO pairing_codes (code_hash, expires_at, created_at) VALUES (?, ?, ?)",
      sha256(normalizePairingCode(code)),
      t + PAIRING_TTL_MS,
      t,
    );

    return { code, expiresAt: iso(t + PAIRING_TTL_MS)! };
  };

  /** Invalidates every outstanding pairing code (used after too many failed attempts). */
  const revokePairingCodes = () =>
    db.run("UPDATE pairing_codes SET used_at = ? WHERE used_at IS NULL", now());

  const redeemPairingCode = (code: string, deviceName: string) =>
    db.tx(() => {
      const t = now();
      const hash = sha256(normalizePairingCode(code));

      const row = db.get<{ expires_at: number; used_at: number | null }>(
        "SELECT expires_at, used_at FROM pairing_codes WHERE code_hash = ?",
        hash,
      );

      if (!row || row.used_at !== null || row.expires_at < t) {
        throw new AppError({
          status: 401,
          code: "invalid_pairing_code",
          message: "Pairing code is invalid, used or expired",
        });
      }

      db.run("UPDATE pairing_codes SET used_at = ? WHERE code_hash = ?", t, hash);
      const id = newId("dev");
      const token = newToken("dev");
      db.run(
        "INSERT INTO credentials (id, kind, name, token_hash, created_at) VALUES (?, 'device', ?, ?, ?)",
        id,
        deviceName,
        sha256(token),
        t,
      );

      const pairedDeviceCount =
        db.get<{ n: number }>(
          "SELECT count(*) AS n FROM credentials WHERE kind = 'device' AND revoked_at IS NULL",
        )?.n ?? 1;

      recordEvent(db, t, {
        name: "device.paired",
        sessionId: Option.none(),
        documentId: Option.none(),
        data: { deviceId: id, pairedDeviceCount },
      });

      return { deviceId: id, token };
    });

  const createAgentToken = (name: string) => {
    const id = newId("agt");
    const token = newToken("agt");
    db.run(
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

    const row = db.get<{ id: string; kind: string }>(
      "SELECT id, kind FROM credentials WHERE token_hash = ? AND revoked_at IS NULL",
      hash,
    );

    if (row !== undefined) {
      if (row.kind !== kind) return null;

      db.run("UPDATE credentials SET last_used_at = ? WHERE id = ?", t, row.id);

      return row.id;
    }

    if (kind !== "agent") return null;

    const grant = db.get<{ grant_id: string }>(
      `SELECT t.grant_id
         FROM oauth_access_tokens t
         JOIN oauth_grants g ON g.id = t.grant_id
        WHERE t.token_hash = ? AND t.expires_at > ? AND g.revoked_at IS NULL`,
      hash,
      t,
    );

    if (grant === undefined) return null;

    db.run("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?", t, grant.grant_id);

    return grant.grant_id;
  };

  const listCredentials = () => {
    const staticCreds = Arr.map(
      db.all<{
        id: string;
        kind: string;
        name: string;
        created_at: number;
        last_used_at: number | SqlNull;
        revoked_at: number | SqlNull;
      }>(
        "SELECT id, kind, name, created_at, last_used_at, revoked_at FROM credentials ORDER BY created_at",
      ),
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
      db.all<{
        id: string;
        client_name: string;
        created_at: number;
        last_used_at: number | SqlNull;
        revoked_at: number | SqlNull;
      }>(
        "SELECT id, client_name, created_at, last_used_at, revoked_at FROM oauth_grants ORDER BY created_at",
      ),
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

  const revokeCredential = (id: string) =>
    db.tx(() => {
      const t = now();

      const r = db.run(
        "UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        t,
        id,
      );

      const g =
        Number(r.changes) > 0
          ? { changes: 0 }
          : db.run(
              "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
              t,
              id,
            );

      purgePrincipalSubscriptions(db, id);

      return Number(r.changes) > 0 || Number(g.changes) > 0;
    });

  // ---------------------------------------------------------------- blobs

  const putBlob = (blob: StagedBlob) => {
    db.run(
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

  const getBlob = (id: string) =>
    db.get<StoredBlob>("SELECT id, mime, bytes AS inline FROM blobs WHERE id = ?", id);

  // ---------------------------------------------------------------- documents (read)

  const getDocumentRow = (id: string) =>
    db.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", id);

  const getRevisionRow = (documentId: string, revision: number) =>
    db.get<RevisionRow>(
      "SELECT * FROM revisions WHERE document_id = ? AND revision = ?",
      documentId,
      revision,
    );

  const sourceOf = (row: RevisionRow): DocSource => JSON.parse(row.source_json) as DocSource;

  const requireRevision = (documentId: string, revision?: number) => {
    const doc = getDocumentRow(documentId) ?? notFound("Document");
    const rev = revision ?? doc.latest_revision;
    const row = getRevisionRow(documentId, rev) ?? notFound("Revision");

    return { doc, row, source: sourceOf(row) };
  };

  // ---------------------------------------------------------------- sessions & wake scheduling

  const getSessionRow = (id: string) =>
    db.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", id);

  /**
   * Ensures exactly one outstanding wake-up per session. A new note joins an
   * outstanding delivery. Otherwise follow-ups wait silently while the agent
   * has an unread wake-up, except for an explicit gesture on the device: it
   * always gets a delivery, which the dispatcher holds while the thread is
   * busy, closes as `already_read` once the agent has read everything, and
   * sends only when the thread is idle with notes still unread (the turn ended
   * or was interrupted without reading the last wake-up).
   *
   * A session whose launch could not be confirmed gets no new delivery: its
   * notes are kept, and a second launch would risk a second thread.
   */
  const scheduleWake = (sessionId: string, explicit = false): boolean => {
    const session = getSessionRow(sessionId)!;

    const open = db.get<{ id: string }>(
      "SELECT id FROM deliveries WHERE session_id = ? AND state IN ('pending', 'dispatching', 'held') LIMIT 1",
      sessionId,
    );

    if (open) return false;

    if (session.thread_id === null && session.launch_blocked === 1) return false;

    if (session.wake_pending === 1 && !explicit) return false;
    const t = now();
    const id = newId("dlv");
    db.run(
      "INSERT INTO deliveries (id, session_id, kind, state, request_key, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)",
      id,
      sessionId,
      session.thread_id ? "send" : "start",
      `manual:${id}`,
      t,
      t,
      t,
    );

    return true;
  };

  const latestDelivery = (sessionId: string) =>
    db.get<DeliveryRow>(
      "SELECT * FROM deliveries WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      sessionId,
    );

  // ---------------------------------------------------------------- prompts (device)

  const promptView = (p: PromptSummaryRow) => {
    let status: string = p.status;
    let reason: string | null = null;

    if (p.status === "received") {
      const d = latestDelivery(p.session_id);

      if (!d || d.state === "pending" || d.state === "sent") status = "queued";
      else if (d.state === "dispatching") status = "delivering";
      else if (d.state === "held" && d.reason === "agent_busy") {
        // The agent is working: the note goes out with the next wake-up once it is idle.
        status = "queued";
        reason = d.reason;
      } else {
        status = d.state; // held | failed
        reason = d.reason;
      }
    }

    return {
      id: p.id,
      clientId: p.client_id,
      kind: p.kind,
      status,
      reason,
      sessionId: p.session_id,
      documentId: p.document_id,
      revision: p.revision,
      sectionId: p.section_id,
      resolvedRevision: p.resolved_revision,
      createdAt: iso(p.created_at),
    };
  };

  const resolveTarget = (deviceId: string, meta: PromptMeta) => {
    const t = meta.target;

    if (t.documentId) {
      const doc = getDocumentRow(t.documentId) ?? notFound("Document");

      if (t.revision !== undefined) {
        const rev = getRevisionRow(doc.id, t.revision) ?? notFound("Revision");

        if (t.sectionId && !sourceOf(rev).sections.some((s) => s.id === t.sectionId))
          notFound("Section");
      } else if (t.sectionId) {
        const rev = getRevisionRow(doc.id, doc.latest_revision)!;

        if (!sourceOf(rev).sections.some((s) => s.id === t.sectionId)) notFound("Section");
      }

      return {
        sessionId: doc.session_id,
        documentId: doc.id,
        revision: t.revision ?? doc.latest_revision,
        created: false,
      };
    }

    const bound = db.get<{ session_id: string }>(
      "SELECT session_id FROM page_bindings WHERE device_id = ? AND page_key = ?",
      deviceId,
      t.pageKey,
    );

    if (bound) {
      const s = getSessionRow(bound.session_id)!;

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

    if (!t.projectKey) {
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
    db.run(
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
    const existing = db.get<PromptRow>(
      "SELECT * FROM prompts WHERE device_id = ? AND client_id = ?",
      upload.deviceId,
      upload.meta.clientId,
    );

    if (existing === undefined) return undefined;

    if (existing.request_hash !== requestHashOf(upload)) {
      throw new AppError({
        status: 409,
        code: "idempotency_conflict",
        message: "clientId was already used for a different prompt",
      });
    }

    return { prompt: promptView(existing), replayed: true, wakeScheduled: false };
  };

  const createPrompt = (
    input: Omit<PromptUpload, "image" | "page"> & {
      readonly image: StagedBlob;
      readonly page: Option.Option<StagedBlob>;
    },
  ) =>
    db.tx(() => {
      const { deviceId, meta } = input;
      const replayed = replayedPrompt(input);

      if (replayed !== undefined) return replayed;

      const target = resolveTarget(deviceId, meta);
      const ts = now();
      db.run(
        "INSERT OR IGNORE INTO page_bindings (device_id, page_key, session_id, created_at) VALUES (?, ?, ?, ?)",
        deviceId,
        meta.target.pageKey,
        target.sessionId,
        ts,
      );
      const id = newId("ann");
      db.run(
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
      db.run("UPDATE sessions SET updated_at = ? WHERE id = ?", ts, target.sessionId);
      const wakeScheduled = scheduleWake(target.sessionId, true);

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

      const row = db.get<PromptRow>("SELECT * FROM prompts WHERE id = ?", id)!;

      return { prompt: promptView(row), replayed: false, wakeScheduled };
    });

  const getPromptRow = (id: string) => db.get<PromptRow>("SELECT * FROM prompts WHERE id = ?", id);

  const getPrompt = (id: string) => promptView(getPromptRow(id) ?? notFound("Prompt"));

  const promptImage = (id: string, which: "image" | "page") => {
    const p = getPromptRow(id) ?? notFound("Prompt");
    const blobId = which === "image" ? p.image_blob_id : p.page_blob_id;

    return (blobId ? getBlob(blobId) : undefined) ?? notFound("Image");
  };

  const documentSummary = (d: DocumentRow) => ({
    id: d.id,
    sessionId: d.session_id,
    title: d.title,
    latestRevision: d.latest_revision,
    createdAt: iso(d.created_at),
    updatedAt: iso(d.updated_at),
  });

  const sessionView = (id: string) => {
    const s = getSessionRow(id) ?? notFound("Session");

    const prompts = db.all<PromptRow>(
      "SELECT * FROM prompts WHERE session_id = ? ORDER BY created_at DESC LIMIT 50",
      id,
    );

    const docs = db.all<DocumentRow>(
      "SELECT * FROM documents WHERE session_id = ? ORDER BY created_at",
      id,
    );

    const d = latestDelivery(id);

    return {
      id: s.id,
      projectKey: s.project_key,
      projectLabel: project(s.project_key)?.label ?? s.project_key,
      title: s.title,
      threadLinked: s.thread_id !== null || s.wake_linked === 1,
      agent: {
        state: s.agent_state ?? "unknown",
        observedAt: iso(s.agent_state_at),
        delivery: d ? { state: d.state, reason: d.reason, attempts: d.attempts } : null,
      },
      documents: docs.map(documentSummary),
      prompts: prompts.map(promptView),
      createdAt: iso(s.created_at),
      updatedAt: iso(s.updated_at),
    };
  };

  const listDocuments = (sessionId?: string) =>
    (sessionId
      ? db.all<DocumentRow>(
          "SELECT * FROM documents WHERE session_id = ? ORDER BY updated_at DESC",
          sessionId,
        )
      : db.all<DocumentRow>("SELECT * FROM documents ORDER BY updated_at DESC LIMIT 200")
    ).map(documentSummary);

  const revisionList = (documentId: string) =>
    db
      .all<RevisionRow>(
        "SELECT * FROM revisions WHERE document_id = ? ORDER BY revision",
        documentId,
      )
      .map((r) => ({
        revision: r.revision,
        baseRevision: r.base_revision,
        merged: r.merged === 1,
        note: r.note,
        resolves: JSON.parse(r.resolves_json) as string[],
        createdAt: iso(r.created_at),
      }));

  const documentDetail = (documentId: string) => {
    const doc = getDocumentRow(documentId) ?? notFound("Document");

    return { ...documentSummary(doc), revisions: revisionList(documentId) };
  };

  const sectionAnnotations = (documentId: string) =>
    db.all<PromptRow>(
      "SELECT * FROM prompts WHERE document_id = ? ORDER BY created_at",
      documentId,
    );

  const reviews = reviewTables(db, now, {
    requireRevision,
    putBlob,
    promptView,
    scheduleWake,
    unreadCount: (sessionId) => unreadCount(sessionId),
  });

  // ---------------------------------------------------------------- agent side

  const annotationView = (p: PromptRow) => {
    const meta = JSON.parse(p.meta_json) as { page: unknown; rect: unknown; text: string | null };
    let target: Record<string, unknown> | null = null;

    if (p.document_id) {
      const doc = getDocumentRow(p.document_id)!;
      const rev = p.revision === null ? undefined : getRevisionRow(p.document_id, p.revision);

      const section =
        p.section_id && rev ? sourceOf(rev).sections.find((s) => s.id === p.section_id) : undefined;

      target = {
        documentId: p.document_id,
        revision: p.revision,
        currentRevision: doc.latest_revision,
        stale: p.revision !== null && p.revision < doc.latest_revision,
        sectionId: p.section_id,
        // The section exactly as the user saw it when writing the note.
        sectionAtRevision: section
          ? {
              title: section.title,
              body: section.body,
              ...(section.figure ? { figure: section.figure } : {}),
            }
          : null,
      };
    }

    let ink: unknown = null;

    if (p.ink_json)
      ink =
        p.ink_json.length <= 20_000
          ? JSON.parse(p.ink_json)
          : { omitted: true, bytes: p.ink_json.length };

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
    db.tx(() => {
      const where: string[] = [];
      const params: (string | number)[] = [];
      const sessionId = Option.fromUndefinedOr(q.sessionId);
      const documentId = Option.fromUndefinedOr(q.documentId);
      const reviewId = q.reviewId ?? Option.none();
      const after = q.after ?? Option.none();

      if (q.sessionId) {
        if (!getSessionRow(q.sessionId)) notFound("Session");
        where.push("session_id = ?");
        params.push(q.sessionId);
      }

      if (q.documentId) {
        if (!getDocumentRow(q.documentId)) notFound("Document");
        where.push("document_id = ?");
        params.push(q.documentId);
      }

      if (Option.isSome(reviewId)) {
        const review =
          db.get<{
            readonly session_id: string;
            readonly document_id: string;
            readonly state: string;
          }>("SELECT session_id, document_id, state FROM reviews WHERE id = ?", reviewId.value) ??
          notFound("Review");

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
          db.get<{
            readonly rowid: number;
            readonly created_at: number;
            readonly review_id: string | SqlNull;
            readonly review_page: number | SqlNull;
            readonly session_id: string;
            readonly document_id: string | SqlNull;
          }>(
            "SELECT rowid, created_at, review_id, review_page, session_id, document_id FROM prompts WHERE id = ?",
            after.value,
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
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";

      const found = db.all<PromptRow>(
        // The pages of a review have one time: they stay together, in page order.
        `SELECT * FROM prompts ${clause} ORDER BY created_at, coalesce(review_id, ''), coalesce(review_page, -1), rowid LIMIT ?`,
        ...params,
        q.limit,
      );

      const total = db.get<{ n: number }>(
        `SELECT count(*) AS n FROM prompts ${clause}`,
        ...params,
      )!.n;

      const rows = found.slice(0, q.fitting(found));

      return { annotations: Arr.map(rows, annotationView), remaining: total - rows.length, rows };
    });

  /** Marks the unread ones of these annotations seen and consumes their sessions' wake-ups. */
  const markSeen = (ids: ReadonlyArray<string>) =>
    db.tx(() => {
      const unread = Arr.flatMap(ids, (id) =>
        Arr.filter(
          Arr.fromNullishOr(getPromptRow(id)),
          (row) => row.status === "received" || row.status === "delivered",
        ),
      );

      if (unread.length === 0) return;
      const t = now();
      const sessions = new Set(Arr.map(unread, (row) => row.session_id));

      for (const r of unread)
        db.run("UPDATE prompts SET status = 'seen', seen_at = ? WHERE id = ?", t, r.id);

      for (const s of sessions) {
        db.run("UPDATE sessions SET wake_pending = 0 WHERE id = ?", s);
        // A wake-up still in flight (or written, then held for reconciliation) was answered early:
        // markSent must not re-arm wake_pending for it.
        db.run(
          "UPDATE deliveries SET consumed_at = ? WHERE session_id = ? AND (state = 'dispatching' OR (state = 'held' AND unconfirmed = 1))",
          t,
          s,
        );

        if (unreadCount(s) > 0) scheduleWake(s);
      }
    });

  const pendingIn = (sessionId: string) =>
    db
      .all<{ id: string }>(
        "SELECT id FROM prompts WHERE session_id = ? AND status IN ('received', 'delivered') ORDER BY created_at",
        sessionId,
      )
      .map((r) => r.id);

  const applyResolves = (
    sessionId: string,
    ids: readonly string[],
    documentId: string,
    revision: number,
  ) => {
    for (const id of ids) {
      const p = db.get<{ readonly session_id: string }>(
        "SELECT session_id FROM prompts WHERE id = ?",
        id,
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
      db.run(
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
    },
  ) =>
    db.run(
      "INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      documentId,
      revision,
      extra.base,
      JSON.stringify(source),
      extra.note,
      JSON.stringify(extra.resolves),
      extra.merged ? 1 : 0,
      now(),
    );

  const viewPath = (documentId: string, revision: number) =>
    `/v1/device/documents/${documentId}/revisions/${revision}`;

  /**
   * Session for a plan published from an agent thread that has none yet. The
   * caller has already verified with the host that `threadId` belongs to the
   * project's configured host project. One session per thread: a second plan
   * from the same thread joins the existing session.
   */
  const bindAgentSession = (binding: AgentBinding): SessionRow => {
    const p =
      project(binding.projectKey) ??
      forbidden("project_not_allowed", `Project ${binding.projectKey} is not in the allowlist`);

    if (binding.threadId) {
      const existing = db.get<SessionRow>(
        "SELECT * FROM sessions WHERE thread_id = ?",
        binding.threadId,
      );

      if (existing) {
        if (existing.project_key !== p.key)
          forbidden("thread_project_mismatch", "This thread belongs to another project's session");

        return existing;
      }
    }

    const id = newId("ses");
    const ts = now();
    db.run(
      "INSERT INTO sessions (id, project_key, title, thread_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      p.key,
      `Manual: ${p.label} [${id}]`,
      binding.threadId,
      binding.agentId,
      ts,
      ts,
    );

    return getSessionRow(id)!;
  };

  const publish = (input: {
    readonly sessionId?: string | undefined;
    readonly binding?: AgentBinding | undefined;
    readonly actorId?: string;
    readonly title: unknown;
    readonly sections: unknown;
    readonly typeface?: unknown;
    readonly resolves: readonly string[];
    readonly note: string | null;
  }) =>
    db.tx(() => {
      const source = withTypeface(
        normalizeSource(input.title, input.sections),
        parseTypeface(input),
      );

      const session = input.sessionId
        ? (getSessionRow(input.sessionId) ?? notFound("Session"))
        : input.binding
          ? bindAgentSession(input.binding)
          : unprocessable(
              "session_required",
              "Pass sessionId, or threadId + projectKey to publish from an agent thread",
            );

      const resolves = reviews.expandResolves(session.id, Option.none(), input.resolves);
      const id = newId("doc");
      const t = now();
      db.run(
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
        sections: source.sections.map((s) => ({ id: s.id, title: s.title })),
        viewPath: viewPath(id, 1),
        pendingAnnotations: pendingIn(session.id),
      };
    });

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
    db.tx(() => {
      const doc = getDocumentRow(input.documentId) ?? notFound("Document");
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

      const ours = withTypeface(
        normalizeSource(input.title ?? base.title, input.sections),
        Option.fromUndefinedOr(base.typeface),
      );

      const alignAutoIds = (candidate: DocSource): DocSource => {
        if (!Arr.isArray(input.sections) || candidate.sections.length !== ours.sections.length) {
          return ours;
        }

        const rawSections = input.sections;
        const baseIds = new Set(Arr.map(base.sections, (section) => section.id));

        const sections = Arr.map(ours.sections, (section, index) => {
          const candidateId = Arr.get(candidate.sections, index).pipe(
            Option.map((entry) => entry.id),
          );

          const hasCallerId = Arr.get(rawSections, index).pipe(
            Option.flatMap(Schema.decodeUnknownOption(SectionWithId)),
            Option.isSome,
          );

          return !hasCallerId && Option.isSome(candidateId) && !baseIds.has(candidateId.value)
            ? { ...section, id: candidateId.value }
            : section;
        });

        return withTypeface({ title: ours.title, sections }, Option.fromUndefinedOr(ours.typeface));
      };

      if (input.baseRevision !== doc.latest_revision) {
        const candidates = db.all<RevisionRow>(
          "SELECT * FROM revisions WHERE document_id = ? AND revision > ? AND base_revision = ? ORDER BY revision DESC",
          doc.id,
          input.baseRevision,
          input.baseRevision,
        );

        const replayResolves =
          candidates.length > 0
            ? reviews.expandResolvesForReplay(doc.session_id, doc.id, input.resolves)
            : Option.none();

        if (Option.isSome(replayResolves)) {
          const expectedResolves = canonicalJson(replayResolves.value);

          for (const candidate of candidates) {
            if (candidate.note !== input.note) continue;

            const resolvesMatch = Option.match(
              Schema.decodeOption(StoredResolves)(candidate.resolves_json),
              {
                onNone: () => false,
                onSome: (stored) => canonicalJson(stored) === expectedResolves,
              },
            );

            if (!resolvesMatch) continue;

            const candidateSource = sourceOf(candidate);
            const candidateJson = canonicalJson(candidateSource);
            let sourceMatches = false;

            if (candidate.merged === 0) {
              sourceMatches = canonicalJson(alignAutoIds(candidateSource)) === candidateJson;
            } else {
              const prev = getRevisionRow(doc.id, candidate.revision - 1);

              if (prev !== undefined) {
                const m = merge3(base, sourceOf(prev), ours);

                sourceMatches = m.ok && canonicalJson(m.source) === candidateJson;
              }
            }

            if (sourceMatches) {
              return {
                status: "updated",
                documentId: doc.id,
                revision: candidate.revision,
                typeface: typefaceOf(candidateSource),
                merged: candidate.merged === 1,
                sections: Arr.map(candidateSource.sections, ({ id, title }) => ({ id, title })),
                viewPath: viewPath(doc.id, candidate.revision),
                pendingAnnotations: pendingIn(doc.session_id),
              };
            }
          }
        }
      }

      let next: DocSource = ours;
      let merged = false;

      if (input.baseRevision !== doc.latest_revision) {
        const current = sourceOf(getRevisionRow(doc.id, doc.latest_revision)!);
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
      });
      db.run(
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
        sections: next.sections.map((s) => ({ id: s.id, title: s.title })),
        viewPath: viewPath(doc.id, revision),
        pendingAnnotations: pendingIn(doc.session_id),
      };
    });

  const listSessions = () =>
    db
      .all<SessionRow & { pending: number; seen: number }>(
        `SELECT s.*,
           (SELECT count(*) FROM prompts p WHERE p.session_id = s.id AND p.status IN ('received', 'delivered')) AS pending,
           (SELECT count(*) FROM prompts p WHERE p.session_id = s.id AND p.status = 'seen') AS seen
         FROM sessions s ORDER BY s.updated_at DESC LIMIT 100`,
      )
      .map((s) => ({
        sessionId: s.id,
        project: s.project_key,
        title: s.title,
        threadId: s.thread_id,
        pendingAnnotations: s.pending,
        /** Read by an agent but not resolved yet (e.g. the turn was interrupted). */
        seenUnresolvedAnnotations: s.seen,
        documents: listDocuments(s.id).map((d) => ({
          documentId: d.id,
          title: d.title,
          latestRevision: d.latestRevision,
        })),
        updatedAt: iso(s.updated_at),
      }));

  const agentDocument = (documentId: string, revision?: number) => {
    const { doc, row, source } = requireRevision(documentId, revision);

    const anns = sectionAnnotations(doc.id).map((p) => ({
      id: p.id,
      sectionId: p.section_id,
      revision: p.revision,
      status: p.status,
      resolvedRevision: p.resolved_revision,
    }));

    return {
      documentId: doc.id,
      sessionId: doc.session_id,
      title: source.title,
      typeface: typefaceOf(source),
      revision: row.revision,
      latestRevision: doc.latest_revision,
      source,
      revisions: revisionList(doc.id),
      annotations: anns,
    };
  };

  // ---------------------------------------------------------------- device document views

  const revisionView = (documentId: string, revision: number) => {
    const { doc, row, source } = requireRevision(documentId, revision);
    const anns = sectionAnnotations(doc.id);

    return {
      documentId: doc.id,
      sessionId: doc.session_id,
      title: source.title,
      typeface: typefaceOf(source),
      revision: row.revision,
      latestRevision: doc.latest_revision,
      createdAt: iso(row.created_at),
      sections: source.sections.map((s: Section) => ({
        id: s.id,
        title: s.title,
        body: s.body,
        figure: s.figure ?? null,
        png: `/v1/device/documents/${doc.id}/revisions/${row.revision}/sections/${s.id}.png`,
        annotations: anns.filter((a) => a.section_id === s.id).map(promptView),
      })),
    };
  };

  const getRender = (documentId: string, revision: number, sectionId: string) => {
    const r = db.get<{ blob_id: string }>(
      "SELECT blob_id FROM renders WHERE document_id = ? AND revision = ? AND section_id = ?",
      documentId,
      revision,
      sectionId,
    );

    return r ? getBlob(r.blob_id) : undefined;
  };

  /** Caches a render, in place of one whose bytes were lost. */
  const putRender = (documentId: string, revision: number, sectionId: string, blob: StagedBlob) =>
    db.tx(() => {
      const previous = getRender(documentId, revision, sectionId);
      db.run(
        "INSERT OR REPLACE INTO renders (document_id, revision, section_id, blob_id) VALUES (?, ?, ?, ?)",
        documentId,
        revision,
        sectionId,
        putBlob(blob),
      );

      if (previous !== undefined) db.run("DELETE FROM blobs WHERE id = ?", previous.id);
    });

  /** Image of an annotation of the same session, for `![](annotation:<id>)` blocks in documents. */
  const annotationImage = (id: string, sessionId: string) => {
    const p = getPromptRow(id);

    return p?.session_id === sessionId ? getBlob(p.image_blob_id) : undefined;
  };

  // ---------------------------------------------------------------- deliveries (dispatcher)

  const dueDeliveries = (t: number, staleDispatchMs: number) =>
    db.all<DeliveryRow>(
      `SELECT * FROM deliveries
       WHERE (state IN ('pending', 'held') AND next_attempt_at <= ?)
          OR (state = 'dispatching' AND updated_at <= ?)
       ORDER BY created_at`,
      t,
      t - staleDispatchMs,
    );

  const setDelivery = (
    id: string,
    state: DeliveryRow["state"],
    fields: {
      reason?: DeliveryReason | null;
      nextAt?: number;
      attempt?: boolean;
      /** Counts a replay of an unconfirmed write as an attempt, keeping its receipt window. */
      replayAttempt?: boolean;
      /** Gives back the attempt counted for a write that was refused pending the operator. */
      refundAttempt?: boolean;
      hostResult?: unknown;
      fingerprint?: string | null;
      /** Namespace the write about to be made (or replayed) runs under. */
      namespace?: string | undefined;
      /** T3 project (launch) or thread (send) the write about to be made goes to. */
      target?: string;
      unconfirmed?: boolean;
    } = {},
  ) => {
    db.run(
      `UPDATE deliveries SET state = ?, reason = ?, next_attempt_at = coalesce(?, next_attempt_at),
         attempts = max(0, attempts + ? - ?), host_result = coalesce(?, host_result),
         consumed_at = CASE WHEN ? THEN NULL ELSE consumed_at END,
         fingerprint = CASE WHEN ? THEN ? ELSE fingerprint END,
         request_namespace = coalesce(?, request_namespace),
         request_target = coalesce(?, request_target),
         unconfirmed = coalesce(?, unconfirmed),
         updated_at = ? WHERE id = ?`,
      state,
      fields.reason ?? null,
      fields.nextAt ?? null,
      fields.attempt || fields.replayAttempt ? 1 : 0,
      fields.refundAttempt ? 1 : 0,
      fields.hostResult === undefined ? null : JSON.stringify(fields.hostResult),
      // A new attempt starts a new receipt window.
      fields.attempt ? 1 : 0,
      fields.fingerprint !== undefined ? 1 : 0,
      fields.fingerprint ?? null,
      fields.namespace ?? null,
      fields.target ?? null,
      fields.unconfirmed === undefined ? null : fields.unconfirmed ? 1 : 0,
      now(),
      id,
    );

    if (state === "failed") {
      // A wake-up that ends without knowing whether its launch created a thread
      // blocks further launches for the session (a second one could duplicate it).
      db.run(
        `UPDATE sessions SET launch_blocked = 1
          WHERE thread_id IS NULL
            AND id = (SELECT session_id FROM deliveries WHERE id = ? AND (reason = 'delivery_unconfirmed' OR unconfirmed = 1))`,
        id,
      );
    }
  };

  const unreadCount = (sessionId: string) =>
    db.get<{ n: number }>(
      "SELECT count(*) AS n FROM prompts WHERE session_id = ? AND status IN ('received', 'delivered')",
      sessionId,
    )!.n;

  /**
   * Records a delivered wake-up. wake_pending (which suppresses further
   * wake-ups) is only armed when the agent still has notes to read from this
   * wake-up. If the agent already read the session while the call was in
   * flight, notes that arrived after that read get a wake-up of their own.
   */
  const markSent = (
    delivery: DeliveryRow,
    threadId: string | null,
    hostResult: unknown,
    reason: DeliveryReason | null = null,
  ): { readonly rescheduled: boolean } =>
    db.tx(() => {
      if (threadId) {
        const other = db.get<{ id: string }>(
          "SELECT id FROM sessions WHERE thread_id = ? AND id != ?",
          threadId,
          delivery.session_id,
        );

        if (other) {
          setDelivery(delivery.id, "failed", {
            reason: "thread_already_bound",
            hostResult,
            unconfirmed: false,
          });

          return { rescheduled: false };
        }

        db.run(
          "UPDATE sessions SET thread_id = coalesce(thread_id, ?) WHERE id = ?",
          threadId,
          delivery.session_id,
        );
      }

      setDelivery(delivery.id, "sent", { hostResult, reason, unconfirmed: false });
      const consumed = getDelivery(delivery.id)?.consumed_at ?? null;

      if (unreadCount(delivery.session_id) === 0) {
        db.run("UPDATE sessions SET wake_pending = 0 WHERE id = ?", delivery.session_id);

        return { rescheduled: false };
      }

      if (consumed !== null) {
        db.run("UPDATE sessions SET wake_pending = 0 WHERE id = ?", delivery.session_id);

        return { rescheduled: scheduleWake(delivery.session_id) };
      }

      db.run("UPDATE sessions SET wake_pending = 1 WHERE id = ?", delivery.session_id);
      db.run(
        "UPDATE prompts SET status = 'delivered' WHERE session_id = ? AND status = 'received'",
        delivery.session_id,
      );

      return { rescheduled: false };
    });

  /**
   * Ends a wake-up because every note was read when someone looked. That may have been a while ago
   * (a connector's report, sent again): notes that arrived since joined this wake-up, nobody was told
   * of them, and they get one of their own.
   */
  const closeRead = (delivery: DeliveryRow) =>
    db.tx(() => {
      setDelivery(delivery.id, "sent", { reason: "already_read", unconfirmed: false });
      db.run("UPDATE sessions SET wake_pending = 0 WHERE id = ?", delivery.session_id);

      if (unreadCount(delivery.session_id) > 0) scheduleWake(delivery.session_id);
    });

  const recordAgentState = (sessionId: string, state: string) =>
    db.run(
      "UPDATE sessions SET agent_state = ?, agent_state_at = ? WHERE id = ?",
      state,
      now(),
      sessionId,
    );

  const getDelivery = (id: string) =>
    db.get<DeliveryRow>("SELECT * FROM deliveries WHERE id = ?", id);

  /** Every delivery id of a session (their markers prove which thread got a wake-up). */
  const sessionDeliveryIds = (sessionId: string) =>
    db
      .all<{ id: string }>(
        "SELECT id FROM deliveries WHERE session_id = ? ORDER BY created_at, rowid",
        sessionId,
      )
      .map((r) => r.id);

  /**
   * Why `manual recover` must not touch a session now, or null. Only a session
   * whose launch was left unconfirmed (launch_blocked) and that has no wake-up
   * in progress can be settled: otherwise the operator's decision could race a
   * delivery that is still binding or launching.
   */
  const recoverRefusal = (sessionId: string): AppError | null => {
    const s = getSessionRow(sessionId);

    if (!s) return new AppError({ status: 404, code: "not_found", message: "Session not found" });

    if (s.thread_id !== null)
      return new AppError({
        status: 409,
        code: "session_bound",
        message: `Session ${sessionId} is already bound to a thread`,
      });

    if (s.launch_blocked !== 1) {
      return new AppError({
        status: 409,
        code: "nothing_to_recover",
        message: `Session ${sessionId} has no unconfirmed launch to recover; nothing was changed`,
      });
    }

    const open = db.get<{ state: string }>(
      "SELECT state FROM deliveries WHERE session_id = ? AND state IN ('pending', 'dispatching', 'held') LIMIT 1",
      sessionId,
    );

    if (open) {
      return new AppError({
        status: 409,
        code: "delivery_in_progress",
        message: `Session ${sessionId} has a wake-up in progress (${open.state}); nothing was changed. Retry once it has ended.`,
      });
    }

    return null;
  };

  /**
   * Operator recovery of a session whose launch was not confirmed (`manual recover`).
   * `threadId`: bind the thread the caller verified in T3; null: the operator
   * checked T3 and there is no such thread, so launching again is allowed.
   * Either way unread notes get a wake-up.
   */
  const recoverSession = (sessionId: string, threadId: string | null) =>
    db.tx(() => {
      const refusal = recoverRefusal(sessionId);

      if (refusal) throw refusal;

      if (threadId !== null) {
        const other = db.get<{ id: string }>(
          "SELECT id FROM sessions WHERE thread_id = ?",
          threadId,
        );

        if (other)
          throw new AppError({
            status: 409,
            code: "thread_already_bound",
            message: `Thread ${threadId} belongs to session ${other.id}`,
          });
      }

      db.run(
        "UPDATE sessions SET thread_id = ?, launch_blocked = 0, wake_pending = 0, updated_at = ? WHERE id = ?",
        threadId,
        now(),
        sessionId,
      );
      // Uncertain launches of this session are settled by the operator's decision.
      db.run(
        "UPDATE deliveries SET unconfirmed = 0, updated_at = ? WHERE session_id = ? AND state = 'failed'",
        now(),
        sessionId,
      );

      return { wakeScheduled: unreadCount(sessionId) > 0 && scheduleWake(sessionId, true) };
    });

  /** Allowlisted projects as agents and devices may see them: key and label, never the configured path. */
  const listProjects = () => config.projects.map((p) => ({ key: p.key, label: p.label }));

  return {
    project,
    listProjects,
    unreadCount,
    createPairingCode,
    revokePairingCodes,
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
    agentAnnotations,
    markSeen,
    getBlob,
    publish,
    update,
    listSessions,
    agentDocument,
    dueDeliveries,
    setDelivery,
    markSent,
    closeRead,
    recordAgentState,
    getDelivery,
    sessionDeliveryIds,
    recoverSession,
    recoverRefusal,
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
