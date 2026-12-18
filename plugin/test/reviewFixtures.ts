import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ManualApiClient } from "../build/test-dist/core/apiClient.js";
import { ManualController } from "../build/test-dist/core/controller.js";
import type {
  AuthState,
  PromptRecord,
  Review,
  ReviewFile,
  ReviewPage,
  SdkElement,
} from "../src/core/types";
import { makeUnmarkedDocPagePng } from "./pngCodec.ts";
import {
  FakeSupernoteHost,
  makeNodeMultipartBuilder,
  makeSdkAccessor,
  NodeNativeStorage,
} from "./nodeAdapters.ts";

export function sha256Buf(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function makeFakePdfBytes(label: string): Buffer {
  return Buffer.from(`%PDF-1.4\n% Manual synthetic review PDF: ${label}\n%%EOF\n`, "utf8");
}

function make12PageMap(): ReviewPage[] {
  const sections = [
    { id: "overview", title: "Overview", count: 4 },
    { id: "architecture", title: "Architecture", count: 4 },
    { id: "rollout", title: "Rollout", count: 4 },
  ];

  const pages: ReviewPage[] = [];
  let page = 0;

  for (const sec of sections) {
    for (let sp = 0; sp < sec.count; sp++) {
      pages.push({
        page,
        sectionId: sec.id,
        sectionTitle: sec.title,
        sectionPage: sp,
        sectionPages: sec.count,
        sourceTop: sp * 1872,
        sourceHeight: 1872,
        pageTop: sp === 0 ? 0 : 40,
      });
      page += 1;
    }
  }

  return pages;
}

export function makeVisibleStroke(uuid: string, numInPage: number, y: number): SdkElement {
  return {
    uuid,
    type: 0,
    numInPage,
    thickness: 5,
    stroke: {
      penColor: 0x00,
      penType: 10,
      points: makeSdkAccessor([
        { x: 100, y },
        { x: 400, y },
        { x: 700, y },
      ]),
      flagDraw: makeSdkAccessor([true, true, true]),
      eraseLineTrailNums: makeSdkAccessor([]),
    },
  };
}

export function makeErasedPageElements(prefix: string): SdkElement[] {
  return [
    {
      uuid: `${prefix}-s1`,
      type: 0,
      numInPage: 1,
      thickness: 5,
      stroke: {
        penColor: 0x00,
        penType: 10,
        points: makeSdkAccessor([
          { x: 120, y: 200 },
          { x: 420, y: 200 },
        ]),
        flagDraw: makeSdkAccessor([true, true]),
        eraseLineTrailNums: makeSdkAccessor([]),
      },
    },
    {
      uuid: `${prefix}-e1`,
      type: 0,
      numInPage: 2,
      thickness: 10,
      stroke: {
        penColor: 0x00,
        penType: 10,
        points: makeSdkAccessor([
          { x: 120, y: 200 },
          { x: 420, y: 200 },
        ]),
        flagDraw: makeSdkAccessor([true, true]),
        eraseLineTrailNums: makeSdkAccessor([1]),
      },
    },
    {
      uuid: `${prefix}-s2`,
      type: 0,
      numInPage: 3,
      thickness: 5,
      stroke: {
        penColor: 0x00,
        penType: 10,
        points: makeSdkAccessor([
          { x: 120, y: 360 },
          { x: 420, y: 360 },
        ]),
        flagDraw: makeSdkAccessor([false, false]),
        eraseLineTrailNums: makeSdkAccessor([]),
      },
    },
  ];
}

export function makeUnsupportedStarElement(uuid: string): SdkElement {
  return {
    uuid,
    type: 800,
    numInPage: 1,
    thickness: 5,
    stroke: null,
  };
}

interface StoredFakeReview {
  review: Review;
  deviceId: string;
  requestHash: string;
  pageClientIds: Map<number, string>;
  pageHashes: Map<number, string>;
}

/** One page upload the server accepted or replayed. */
interface RecordedPageUpload {
  reviewId: string;
  page: number;
  clientId: string;
  width: number;
  height: number;
  ink: string;
  image: Buffer;
}

interface RecordedPromptSubmission {
  meta: {
    clientId: string;
    kind: string;
    target: {
      pageKey: string;
      projectKey?: string;
      documentId?: string;
      revision?: number;
      sectionId?: string;
    };
    page: { fileKind: string; page: number };
  };
}

interface FakeErrorBody {
  code: string;
  message: string;
  details?: { missing: number[] };
}

type FakeJsonBody =
  | { error: FakeErrorBody }
  | { deviceId: string; token: string; tokenType: string }
  | { projects: Array<{ key: string; label: string }> }
  | {
      documents: Array<{
        id: string;
        sessionId: string;
        title: string;
        latestRevision: number;
        createdAt: string;
        updatedAt: string;
      }>;
    }
  | { reviewFile: ReviewFile }
  | { review: Review; replayed?: boolean }
  | { reviews: Review[] }
  | { prompt: PromptRecord; replayed: boolean };

export interface FakeContractServer {
  origin: string;
  token: string;
  deviceId: string;
  revokedTokens: Set<string>;
  offline: boolean;
  clearedResponse?: "omit" | "ignore";
  pdfResponseOverride:
    | ((rev: number, reqCount: number) => Buffer | { status: number } | null)
    | null;
  reviewBeginFault:
    | (() => { status: number; code: string; message: string } | "drop_after_commit" | null)
    | null;
  reviewUploadFault:
    | ((
        page: number,
      ) => { status: number; code: string; message: string } | "drop_after_commit" | null)
    | null;
  reviewSubmitFault:
    | (() => { status: number; code: string; message: string } | "drop_after_commit" | null)
    | null;
  promptSubmitFault: (() => { status: number; code: string; message: string } | null) | null;
  /** A broken server: every lookup by hash answers with this plan, whatever was asked. */
  lookupAnswersWith: string | null;
  requests: Array<{ method: string; path: string; hasBody: boolean; version?: string }>;
  reviewBodies: string[];
  submittedReviews: Review[];
  pageUploads: RecordedPageUpload[];
  recordedPrompts: RecordedPromptSubmission[];
  /** What 7 quiet days do to unfinished reviews. */
  expireUnfinishedReviews(): void;
  /** What a restore does: a backup leaves unfinished reviews out. */
  dropUnfinishedReviews(): void;
  registerRevision(params: {
    documentId: string;
    sessionId: string;
    title: string;
    revision: number;
    latestRevision: number;
    pdfBytes: Buffer;
    pages?: ReviewPage[];
    kind?: "plan" | "pdf";
    pageCount?: number | null;
  }): ReviewFile;
  setLatestRevision(documentId: string, latestRevision: number): void;
  setRefreshPdfBytes(documentId: string, revision: number, pdfBytes: Buffer): void;
  pairCode(code: string): void;
  revokeCurrentToken(): void;
  close(): Promise<void>;
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];

  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return Buffer.concat(chunks);
}

function readMultipart(rawBody: Buffer, contentType: string): Map<string, Buffer> {
  const parts = new Map<string, Buffer>();
  const boundary = /boundary="?([^\s;"]+)/i.exec(contentType)?.[1];

  if (!boundary) {
    return parts;
  }

  // latin1 keeps one character per byte, so binary parts survive the split.
  for (const part of rawBody.toString("latin1").split(`--${boundary}`)) {
    const name = /name="([^"]+)"/.exec(part)?.[1];
    const bodyStart = part.indexOf("\r\n\r\n");

    if (name && bodyStart !== -1) {
      parts.set(name, Buffer.from(part.slice(bodyStart + 4, -2), "latin1"));
    }
  }

  return parts;
}

export async function startContractFakeServer(): Promise<FakeContractServer> {
  let pairSeq = 1;
  let reviewSeq = 1;
  let promptSeq = 1;
  let pdfReqCount = 0;

  const tokens = new Map<string, string>();
  const validCodes = new Set<string>(["PAIR-1111", "PAIR-2222"]);
  const revokedTokens = new Set<string>();
  const reviewFilesByKey = new Map<string, { file: ReviewFile; bytes: Buffer }>();
  const reviewFilesByHash = new Map<string, ReviewFile>();
  const refreshBytesByKey = new Map<string, Buffer>();
  const reviewsById = new Map<string, StoredFakeReview>();
  const reviewIdByClientKey = new Map<string, string>();
  const submittedReviews: Review[] = [];
  const pageUploads: RecordedPageUpload[] = [];
  const recordedPrompts: RecordedPromptSubmission[] = [];
  const requests: FakeContractServer["requests"] = [];

  const initialDeviceId = "dev_initial_1";
  const initialToken = "mnl_dev_initial_token";
  tokens.set(initialToken, initialDeviceId);

  const sendJson = (res: ServerResponse, status: number, body: FakeJsonBody) => {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": payload.byteLength,
    });
    res.end(payload);
  };

  const sendError = (
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
    missing?: number[],
  ) => {
    const errObj: FakeErrorBody = {
      code,
      message,
    };

    if (missing) {
      errObj.details = { missing };
    }

    sendJson(res, status, { error: errObj });
  };

  const stateObj: FakeContractServer = {
    origin: "",
    token: initialToken,
    deviceId: initialDeviceId,
    revokedTokens,
    offline: false,
    pdfResponseOverride: null,
    reviewBeginFault: null,
    reviewUploadFault: null,
    reviewSubmitFault: null,
    promptSubmitFault: null,
    lookupAnswersWith: null,
    requests,
    reviewBodies: [],
    submittedReviews,
    pageUploads,
    recordedPrompts,
    expireUnfinishedReviews() {
      for (const stored of reviewsById.values()) {
        if (stored.review.state === "uploading") {
          stored.review.state = "expired";
          stored.review.received = [];
          stored.review.missing = [...stored.review.expected];
          stored.pageHashes.clear();
        }
      }
    },
    dropUnfinishedReviews() {
      for (const [id, stored] of reviewsById) {
        if (stored.review.state !== "submitted") {
          reviewsById.delete(id);
          reviewIdByClientKey.delete(`${stored.deviceId}:${stored.review.clientId}`);
        }
      }
    },
    registerRevision(params) {
      const pages = params.kind === "pdf" ? [] : (params.pages ?? make12PageMap());
      const sha256 = sha256Buf(params.pdfBytes);

      const file: ReviewFile = {
        kind: params.kind,
        documentId: params.documentId,
        sessionId: params.sessionId,
        title: params.title,
        revision: params.revision,
        latestRevision: params.latestRevision,
        createdAt: "2026-12-16T10:00:00Z",
        sha256,
        byteLength: params.pdfBytes.byteLength,
        pageCount: params.kind === "pdf" ? (params.pageCount ?? null) : pages.length,
        pages,
        pdf: `/v1/device/documents/${params.documentId}/revisions/${params.revision}/review.pdf`,
      };

      if (params.kind === "pdf") {
        file.filename = "guide.pdf";
      } else {
        file.pageWidth = 1404;
        file.pageHeight = 1872;
      }

      reviewFilesByKey.set(`${params.documentId}:${params.revision}`, {
        file,
        bytes: Buffer.from(params.pdfBytes),
      });
      reviewFilesByHash.set(sha256, file);

      return file;
    },
    setLatestRevision(documentId, latestRevision) {
      for (const entry of reviewFilesByKey.values()) {
        if (entry.file.documentId === documentId) {
          entry.file.latestRevision = latestRevision;
        }
      }

      for (const rf of reviewFilesByHash.values()) {
        if (rf.documentId === documentId) {
          rf.latestRevision = latestRevision;
        }
      }
    },
    setRefreshPdfBytes(documentId, revision, pdfBytes) {
      refreshBytesByKey.set(`${documentId}:${revision}`, Buffer.from(pdfBytes));
    },
    pairCode(code) {
      validCodes.add(code);
    },
    revokeCurrentToken() {
      revokedTokens.add(stateObj.token);
    },
    async close() {
      await new Promise<void>((resClose) => server.close(() => resClose()));
    },
  };

  const authenticate = (req: IncomingMessage, res: ServerResponse): string | null => {
    const authHeader = req.headers.authorization ?? "";
    const tok = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";

    if (!tok || revokedTokens.has(tok) || !tokens.has(tok)) {
      sendError(res, 401, "unauthorized", "Invalid or revoked token");

      return null;
    }

    return tokens.get(tok) ?? null;
  };

  const server = createServer(async (req, res) => {
    if (stateObj.offline) {
      req.socket.destroy();

      return;
    }

    const method = req.method ?? "GET";
    const fullUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = fullUrl.pathname;
    const rawBody = await readBodyBuffer(req);
    requests.push({
      method,
      path: pathname + fullUrl.search,
      hasBody: rawBody.byteLength > 0,
      version: String(req.headers["x-manual-plugin-version"]),
    });

    if (method === "POST" && pathname === "/v1/pair") {
      // SAFETY: Synthetic test server parses JSON pairing body.
      const body = JSON.parse(rawBody.toString("utf8")) as { code?: string };

      if (!body.code || !validCodes.has(body.code)) {
        sendError(res, 401, "invalid_pairing_code", "Invalid pairing code");

        return;
      }

      validCodes.delete(body.code);
      pairSeq += 1;
      const newDevId = `dev_paired_${pairSeq}`;
      const newTok = `mnl_dev_tok_${pairSeq}`;
      tokens.set(newTok, newDevId);
      stateObj.deviceId = newDevId;
      stateObj.token = newTok;
      sendJson(res, 201, { deviceId: newDevId, token: newTok, tokenType: "Bearer" });

      return;
    }

    const deviceId = authenticate(req, res);

    if (!deviceId) {
      return;
    }

    if (method === "GET" && pathname === "/v1/device/projects") {
      sendJson(res, 200, { projects: [{ key: "locus", label: "Locus" }] });

      return;
    }

    if (method === "GET" && pathname === "/v1/device/documents") {
      const byDoc = new Map<
        string,
        {
          id: string;
          kind?: ReviewFile["kind"];
          sessionId: string;
          title: string;
          latestRevision: number;
          createdAt: string;
          updatedAt: string;
        }
      >();

      for (const entry of reviewFilesByKey.values()) {
        const f = entry.file;
        byDoc.set(f.documentId, {
          kind: f.kind,
          id: f.documentId,
          sessionId: f.sessionId,
          title: f.title,
          latestRevision: f.latestRevision,
          createdAt: f.createdAt,
          updatedAt: f.createdAt,
        });
      }

      sendJson(res, 200, { documents: Array.from(byDoc.values()) });

      return;
    }

    const reviewMetaMatch = /^\/v1\/device\/documents\/([^/]+)\/revisions\/([^/]+)\/review$/.exec(
      pathname,
    );

    if (method === "GET" && reviewMetaMatch) {
      const docId = decodeURIComponent(reviewMetaMatch[1] ?? "");
      const revToken = reviewMetaMatch[2] ?? "latest";
      const refresh = fullUrl.searchParams.get("refresh") === "1";

      let targetEntry: { file: ReviewFile; bytes: Buffer } | null = null;

      if (revToken === "latest") {
        for (const entry of reviewFilesByKey.values()) {
          if (entry.file.documentId === docId) {
            if (!targetEntry || entry.file.revision > targetEntry.file.revision) {
              targetEntry = entry;
            }
          }
        }
      } else {
        targetEntry = reviewFilesByKey.get(`${docId}:${Number(revToken)}`) ?? null;
      }

      if (!targetEntry) {
        sendError(res, 404, "not_found", "Review file not found");

        return;
      }

      if (refresh) {
        const refreshedBytes = refreshBytesByKey.get(`${docId}:${targetEntry.file.revision}`);

        if (refreshedBytes) {
          const newSha = sha256Buf(refreshedBytes);

          const refreshedFile: ReviewFile = {
            ...targetEntry.file,
            sha256: newSha,
            byteLength: refreshedBytes.byteLength,
          };

          targetEntry.file = refreshedFile;
          targetEntry.bytes = Buffer.from(refreshedBytes);
          reviewFilesByHash.set(newSha, refreshedFile);
        }
      }

      sendJson(res, 200, { reviewFile: targetEntry.file });

      return;
    }

    const reviewPdfMatch = /^\/v1\/device\/documents\/([^/]+)\/revisions\/(\d+)\/review\.pdf$/.exec(
      pathname,
    );

    if (method === "GET" && reviewPdfMatch) {
      const docId = decodeURIComponent(reviewPdfMatch[1] ?? "");
      const rev = Number(reviewPdfMatch[2]);
      const entry = reviewFilesByKey.get(`${docId}:${rev}`);

      if (!entry) {
        sendError(res, 404, "not_found", "PDF not found");

        return;
      }

      pdfReqCount += 1;
      const override = stateObj.pdfResponseOverride?.(rev, pdfReqCount) ?? null;

      if (override && !Buffer.isBuffer(override)) {
        res.writeHead(override.status, { Location: `${stateObj.origin}/redirected` });
        res.end();

        return;
      }

      const payload = override ?? entry.bytes;
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Length": payload.byteLength,
        ETag: `"${entry.file.sha256}"`,
        "X-Manual-SHA256": entry.file.sha256,
      });
      res.end(payload);

      return;
    }

    const lookupMatch = /^\/v1\/device\/review-files\/([a-fA-F0-9]{64})$/.exec(pathname);

    if (method === "GET" && lookupMatch) {
      const sha = (lookupMatch[1] ?? "").toLowerCase();

      const rf = stateObj.lookupAnswersWith
        ? [...reviewFilesByHash.values()].find((f) => f.documentId === stateObj.lookupAnswersWith)
        : reviewFilesByHash.get(sha);

      if (!rf) {
        sendError(res, 404, "not_found", "Not a review PDF of this workspace");

        return;
      }

      sendJson(res, 200, { reviewFile: rf });

      return;
    }

    if (method === "POST" && pathname === "/v1/device/reviews") {
      const fault = stateObj.reviewBeginFault?.() ?? null;

      if (fault && fault !== "drop_after_commit") {
        sendError(res, fault.status, fault.code, fault.message);

        return;
      }

      stateObj.reviewBodies.push(rawBody.toString("utf8"));

      // SAFETY: Synthetic contract fake parses CreateReviewRequest JSON.
      const body = JSON.parse(rawBody.toString("utf8")) as {
        clientId: string;
        createdAt?: string;
        source?: "local";
        title?: string;
        pageCount?: number;
        cleared?: Array<{ page: number }>;
        documentId: string;
        revision: number;
        fileSha256: string;
        pages: Array<{ page: number; clientId: string }>;
        unreadable?: Array<{ page: number; reason: string }>;
      };

      const rf = reviewFilesByKey.get([body.documentId, body.revision].join(":"))?.file;

      if (body.source === "local") {
        if (!body.title || !body.pageCount || "documentId" in body || "revision" in body) {
          sendError(res, 422, "invalid_review", "Invalid local PDF review");

          return;
        }
      } else if (
        !rf ||
        rf.sha256 !== body.fileSha256 ||
        (rf.kind === "pdf" &&
          (!body.pageCount || (rf.pageCount !== null && body.pageCount !== rf.pageCount)))
      ) {
        sendError(res, 409, "review_file_unknown", "Unknown review PDF hash for document/revision");

        return;
      }

      const clientKey = `${deviceId}:${body.clientId}`;
      const reqHash = sha256Buf(JSON.stringify(body));
      const existingId = reviewIdByClientKey.get(clientKey);

      if (existingId) {
        const stored = reviewsById.get(existingId);

        if (stored) {
          if (stored.requestHash !== reqHash) {
            sendError(res, 409, "idempotency_conflict", "clientId reused with different content");

            return;
          }

          if (stored.review.state === "expired") {
            stored.review.state = "uploading";
          }

          if (fault === "drop_after_commit") {
            req.socket.destroy();

            return;
          }

          sendJson(res, 200, { review: stored.review });

          return;
        }
      }

      const expectedPages = body.pages.map((p) => p.page).sort((a, b) => a - b);
      const id = `rvw_${reviewSeq}`;
      reviewSeq += 1;

      const review: Review = {
        id,
        clientId: body.clientId,
        state: "uploading",
        documentId: body.documentId,
        sessionId: rf?.sessionId ?? "ses_inbox",
        source: body.source,
        cleared:
          stateObj.clearedResponse === "omit"
            ? undefined
            : stateObj.clearedResponse === "ignore"
              ? []
              : body.cleared,
        revision: body.revision,
        fileSha256: body.fileSha256,
        pageCount: rf?.pageCount ?? body.pageCount,
        expected: expectedPages,
        received: [],
        missing: [...expectedPages],
        unreadable: body.unreadable ?? [],
        prompts: [],
        resolvedRevision: null,
        createdAt: body.createdAt ?? "2026-12-16T10:05:00Z",
        submittedAt: null,
      };

      const pageClientIds = new Map<number, string>();

      for (const p of body.pages) {
        pageClientIds.set(p.page, p.clientId);
      }

      reviewsById.set(id, {
        review,
        deviceId,
        requestHash: reqHash,
        pageClientIds,
        pageHashes: new Map(),
      });
      reviewIdByClientKey.set(clientKey, id);

      if (fault === "drop_after_commit") {
        req.socket.destroy();

        return;
      }

      sendJson(res, 201, { review });

      return;
    }

    const pageUploadMatch = /^\/v1\/device\/reviews\/([^/]+)\/pages\/(\d+)$/.exec(pathname);

    if (method === "POST" && pageUploadMatch) {
      const reviewId = decodeURIComponent(pageUploadMatch[1] ?? "");
      const pageNum = Number(pageUploadMatch[2]);
      const stored = reviewsById.get(reviewId);

      if (!stored || stored.deviceId !== deviceId) {
        sendError(res, 404, "not_found", "Review not found");

        return;
      }

      const fault = stateObj.reviewUploadFault?.(pageNum) ?? null;

      if (fault && fault !== "drop_after_commit") {
        sendError(res, fault.status, fault.code, fault.message);

        return;
      }

      const expectedClientId = stored.pageClientIds.get(pageNum);

      if (stored.review.state === "submitted" && !expectedClientId) {
        sendError(res, 409, "review_submitted", "Review already submitted");

        return;
      }

      if (stored.review.state === "expired") {
        sendError(res, 409, "review_expired", "Review has expired; begin it again");

        return;
      }

      const parts = readMultipart(rawBody, req.headers["content-type"] ?? "");
      const metaRaw = parts.get("meta")?.toString("utf8");
      const image = parts.get("image");

      if (!metaRaw || !image || image.byteLength === 0) {
        sendError(res, 422, "missing_image", "Missing meta or image part");

        return;
      }

      // SAFETY: the contract fake reads the page meta this plugin just serialized.
      const meta = JSON.parse(metaRaw) as {
        clientId: string;
        page: { width: number; height: number };
      };

      if (expectedClientId !== meta.clientId) {
        sendError(res, 422, "invalid_review", "Page or clientId is not part of this review");

        return;
      }

      const ink = parts.get("ink")?.toString("utf8") ?? "";
      const contentHash = sha256Buf(`${metaRaw}\n${ink}\n${sha256Buf(image)}`);
      const knownHash = stored.pageHashes.get(pageNum);
      const alreadyReceived = knownHash !== undefined;

      if (alreadyReceived && knownHash !== contentHash) {
        sendError(res, 409, "idempotency_conflict", "Page was uploaded with different content");

        return;
      }

      pageUploads.push({
        reviewId,
        page: pageNum,
        clientId: meta.clientId,
        width: meta.page.width,
        height: meta.page.height,
        ink,
        image,
      });

      if (!alreadyReceived) {
        stored.pageHashes.set(pageNum, contentHash);
        stored.review.received = [...stored.review.received, pageNum].sort((x, y) => x - y);
        stored.review.missing = stored.review.expected.filter(
          (p) => !stored.review.received.includes(p),
        );
      }

      if (fault === "drop_after_commit") {
        req.socket.destroy();

        return;
      }

      sendJson(res, alreadyReceived ? 200 : 202, { review: stored.review });

      return;
    }

    const submitMatch = /^\/v1\/device\/reviews\/([^/]+)\/submit$/.exec(pathname);

    if (method === "POST" && submitMatch) {
      if (rawBody.byteLength > 0) {
        sendError(res, 400, "bad_request", "POST /submit must have no body");

        return;
      }

      const reviewId = decodeURIComponent(submitMatch[1] ?? "");
      const stored = reviewsById.get(reviewId);

      if (!stored || stored.deviceId !== deviceId) {
        sendError(res, 404, "not_found", "Review not found");

        return;
      }

      const fault = stateObj.reviewSubmitFault?.() ?? null;

      if (fault && fault !== "drop_after_commit") {
        sendError(res, fault.status, fault.code, fault.message);

        return;
      }

      if (stored.review.state === "submitted") {
        if (fault === "drop_after_commit") {
          req.socket.destroy();

          return;
        }

        sendJson(res, 200, { review: stored.review, replayed: true });

        return;
      }

      if (stored.review.state === "expired") {
        sendError(res, 409, "review_expired", "Review has expired; begin it again");

        return;
      }

      if (stored.review.missing.length > 0) {
        sendError(res, 409, "review_incomplete", "Missing pages", stored.review.missing);

        return;
      }

      const rf = reviewFilesByHash.get(stored.review.fileSha256);
      const prompts: PromptRecord[] = [];

      for (const pageNum of stored.review.expected) {
        const pageEntry = rf?.pages.find((p) => p.page === pageNum);
        const pid = `ann_rvw_${promptSeq}`;
        promptSeq += 1;
        prompts.push({
          id: pid,
          clientId: stored.pageClientIds.get(pageNum) ?? `cid_${pageNum}`,
          kind: "page",
          status: "queued",
          reason: null,
          sessionId: stored.review.sessionId,
          documentId: stored.review.documentId,
          revision: stored.review.revision,
          sectionId: pageEntry?.sectionId ?? null,
          resolvedRevision: null,
          createdAt: "2026-12-16T10:10:00Z",
        });
      }

      stored.review.state = "submitted";
      stored.review.prompts = prompts;
      stored.review.submittedAt = "2026-12-16T10:10:00Z";
      submittedReviews.push({ ...stored.review });

      if (fault === "drop_after_commit") {
        req.socket.destroy();

        return;
      }

      sendJson(res, 200, { review: stored.review, replayed: false });

      return;
    }

    const getReviewMatch = /^\/v1\/device\/reviews\/([^/]+)$/.exec(pathname);

    if (method === "GET" && getReviewMatch) {
      const reviewId = decodeURIComponent(getReviewMatch[1] ?? "");
      const stored = reviewsById.get(reviewId);

      if (!stored || stored.deviceId !== deviceId) {
        sendError(res, 404, "not_found", "Review not found");

        return;
      }

      sendJson(res, 200, { review: stored.review });

      return;
    }

    if (method === "GET" && pathname === "/v1/device/reviews") {
      const docId = fullUrl.searchParams.get("documentId") ?? "";

      const list = Array.from(reviewsById.values())
        .filter((s) => s.deviceId === deviceId && s.review.documentId === docId)
        .map((s) => s.review)
        .reverse()
        .slice(0, 20);

      sendJson(res, 200, { reviews: list });

      return;
    }

    if (method === "POST" && pathname === "/v1/device/prompts") {
      const fault = stateObj.promptSubmitFault?.() ?? null;

      if (fault) {
        sendError(res, fault.status, fault.code, fault.message);

        return;
      }

      const metaRaw = readMultipart(rawBody, req.headers["content-type"] ?? "")
        .get("meta")
        ?.toString("utf8");

      if (!metaRaw) {
        sendError(res, 400, "invalid_multipart", "Missing meta");

        return;
      }

      // SAFETY: Synthetic test server parses PromptMeta JSON.
      const meta = JSON.parse(metaRaw) as RecordedPromptSubmission["meta"];
      recordedPrompts.push({ meta });
      const pid = `ann_prompt_${promptSeq}`;
      promptSeq += 1;

      const prompt: PromptRecord = {
        id: pid,
        clientId: meta.clientId,
        kind: meta.kind === "lasso" ? "lasso" : "page",
        status: "queued",
        reason: null,
        sessionId: "ses_1",
        documentId: meta.target.documentId ?? null,
        revision: meta.target.revision ?? null,
        sectionId: meta.target.sectionId ?? null,
        resolvedRevision: null,
        createdAt: "2026-12-16T10:15:00Z",
      };

      sendJson(res, 202, { prompt, replayed: false });

      return;
    }

    sendError(res, 404, "not_found", `Unhandled test route: ${method} ${pathname}`);
  });

  await new Promise<void>((resListen) => server.listen(0, "127.0.0.1", () => resListen()));
  const addr = server.address();

  if (!addr || Object.prototype.toString.call(addr) === "[object String]") {
    throw new Error("Could not determine fake server port");
  }

  // SAFETY: a TCP server's address is never a string; that case threw above.
  const port = (addr as { port: number }).port;
  stateObj.origin = `http://127.0.0.1:${port}`;

  return stateObj;
}

export async function seedPairedController(params: {
  storage: NodeNativeStorage;
  host: FakeSupernoteHost;
  server: FakeContractServer;
  now?: () => number;
}): Promise<ManualController> {
  const auth: AuthState = {
    origin: params.server.origin,
    deviceId: params.server.deviceId,
    token: params.server.token,
    deviceName: "Nomad",
    pairedAt: "2026-12-16T09:00:00Z",
    revoked: false,
  };

  const statePath = join(params.storage.privateRoot, "state", "manual-state.json");

  if (!existsSync(statePath)) {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        auth,
        lastAccount: { origin: auth.origin, deviceId: auth.deviceId },
        bindings: {},
        recentNotes: [],
        outbox: [],
        activePrompts: {},
        cachedSectionPngs: {},
        cachedPromptImages: {},
      }),
    );
  }

  const api = new ManualApiClient({
    allowLoopbackHttp: true,
    buildMultipartFile: makeNodeMultipartBuilder(),
  });

  const controller = new ManualController(params.host, params.storage, api, params.now);
  await controller.init();

  return controller;
}

/** A 12-page plan, downloaded and open on page 0, with its own server and storage. */
export interface OpenPlan {
  server: FakeContractServer;
  storage: NodeNativeStorage;
  host: FakeSupernoteHost;
  controller: ManualController;
  path: string;
  pdf: Buffer;
  downloadSecondCopy(): Promise<string>;
  /** Draws one visible stroke on a page, replacing what was there. */
  draw(page: number, y?: number): void;
  clearPage(page: number): void;
  /** The plugin killed and started again: only what was persisted survives. */
  restart(): Promise<ManualController>;
  /** Moves the plugin clock forward. */
  advance(ms: number): void;
  outboxFiles(): string[];
  close(): Promise<void>;
}

export const PLAN_ID = "doc_openplan";

export async function openTestPlan(kind?: "plan"): Promise<OpenPlan> {
  const dir = mkdtempSync(join(tmpdir(), "manual-review-"));
  const server = await startContractFakeServer();
  const storage = new NodeNativeStorage(join(dir, "files"), join(dir, "external"));
  const host = new FakeSupernoteHost(storage.pluginDir);
  const pdf = makeFakePdfBytes(`Open plan ${dir}`);
  let clock = 1_790_000_000_000;

  host.docTotalPages = 12;
  // Half the page size on purpose: image pixels and stroke pixels are not the same space.
  host.docPngFactory = () => makeUnmarkedDocPagePng(702, 936);

  for (let page = 0; page < 12; page++) {
    host.docElementsByPage[page] = [];
  }

  server.registerRevision({
    kind,
    documentId: PLAN_ID,
    sessionId: "ses_open",
    title: "Open plan",
    revision: 1,
    latestRevision: 1,
    pdfBytes: pdf,
  });

  const start = () => seedPairedController({ storage, host, server, now: () => clock });
  const controller = await start();
  const opened = await controller.openPlanForReview({ documentId: PLAN_ID, revision: 1 });

  host.currentFilePath = opened.path;
  host.currentPage = 0;

  const plan: OpenPlan = {
    server,
    storage,
    host,
    controller,
    path: opened.path,
    pdf,
    async downloadSecondCopy() {
      // A sync replaces the first file. Download a fresh copy using the real controller,
      // then let the sync restore the first original. Both paths are registered by Manual.
      writeFileSync(opened.path, makeFakePdfBytes("Replaced"));

      try {
        const second = await plan.controller.openPlanForReview({
          documentId: PLAN_ID,
          revision: 1,
        });

        return second.path;
      } finally {
        writeFileSync(opened.path, pdf);
        host.currentFilePath = opened.path;
      }
    },
    draw(page, y = 200) {
      host.docElementsByPage[page] = [makeVisibleStroke(`p${page}-y${y}`, 1, y)];
    },
    clearPage(page) {
      host.docElementsByPage[page] = [];
    },
    async restart() {
      plan.controller = await start();

      return plan.controller;
    },
    advance(ms) {
      clock += ms;
    },
    outboxFiles() {
      const outbox = join(storage.privateRoot, "outbox");

      return existsSync(outbox) ? readdirSync(outbox).sort() : [];
    },
    async close() {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };

  return plan;
}
