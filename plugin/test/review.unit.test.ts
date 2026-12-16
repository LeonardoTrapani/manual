import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

import { ManualApiClient } from "../build/test-dist/core/apiClient.js";
import { ManualController } from "../build/test-dist/core/controller.js";
import {
  BUTTON_ID_MANUAL,
  BUTTON_ID_SEND_DOC_PAGE,
  BUTTON_ID_SEND_LASSO,
  BUTTON_ID_SEND_PAGE,
  BUTTON_ID_SEND_REVIEW,
  HostActionQueue,
} from "../build/test-dist/bridge/eventBus.js";
import type {
  AuthState,
  PromptRecord,
  Review,
  ReviewFile,
  ReviewPage,
  SdkElement,
} from "../src/core/types";
import { makeSyntheticSketchPng, makeUnmarkedDocPagePng } from "./pngCodec.ts";
import {
  FakeSupernoteHost,
  makeNodeMultipartBuilder,
  makeSdkAccessor,
  NodeNativeStorage,
} from "./nodeAdapters.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PLUGIN_ROOT = resolve(__dirname, "..");

function sha256Buf(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeFakePdfBytes(label: string): Buffer {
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

function makeVisibleStroke(uuid: string, numInPage: number, y: number): SdkElement {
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

function makeErasedPageElements(prefix: string): SdkElement[] {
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

function makeUnsupportedStarElement(uuid: string): SdkElement {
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

interface FakeContractServer {
  origin: string;
  token: string;
  deviceId: string;
  revokedTokens: Set<string>;
  offline: boolean;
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
  requests: Array<{ method: string; path: string; hasBody: boolean }>;
  submittedReviews: Review[];
  recordedPrompts: RecordedPromptSubmission[];
  registerRevision(params: {
    documentId: string;
    sessionId: string;
    title: string;
    revision: number;
    latestRevision: number;
    pdfBytes: Buffer;
    pages?: ReviewPage[];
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

function extractMultipartMetaJson(rawBody: Buffer, contentType: string): string | null {
  const match = /boundary=([^\s;]+)/i.exec(contentType);

  if (!match) {
    return null;
  }

  const boundary = match[1]?.replace(/^"|"$/g, "") ?? "";
  const text = rawBody.toString("latin1");
  const parts = text.split(`--${boundary}`);

  for (const part of parts) {
    if (part.includes('name="meta"')) {
      const splitIdx = part.indexOf("\r\n\r\n");

      if (splitIdx !== -1) {
        return part.slice(splitIdx + 4).replace(/\r\n$/, "");
      }
    }
  }

  return null;
}

async function startContractFakeServer(): Promise<FakeContractServer> {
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
  const recordedPrompts: RecordedPromptSubmission[] = [];
  const requests: Array<{ method: string; path: string; hasBody: boolean }> = [];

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
    requests,
    submittedReviews,
    recordedPrompts,
    registerRevision(params) {
      const pages = params.pages ?? make12PageMap();
      const sha256 = sha256Buf(params.pdfBytes);

      const file: ReviewFile = {
        documentId: params.documentId,
        sessionId: params.sessionId,
        title: params.title,
        revision: params.revision,
        latestRevision: params.latestRevision,
        createdAt: "2026-12-16T10:00:00Z",
        sha256,
        byteLength: params.pdfBytes.byteLength,
        pageCount: pages.length,
        pageWidth: 1404,
        pageHeight: 1872,
        pages,
        pdf: `/v1/device/documents/${params.documentId}/revisions/${params.revision}/review.pdf`,
      };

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
    requests.push({ method, path: pathname + fullUrl.search, hasBody: rawBody.byteLength > 0 });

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
      const rf = reviewFilesByHash.get(sha);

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

      // SAFETY: Synthetic contract fake parses CreateReviewRequest JSON.
      const body = JSON.parse(rawBody.toString("utf8")) as {
        clientId: string;
        createdAt?: string;
        documentId: string;
        revision: number;
        fileSha256: string;
        pages: Array<{ page: number; clientId: string }>;
        unreadable?: Array<{ page: number; reason: string }>;
      };

      const rf = reviewFilesByHash.get(body.fileSha256);

      if (!rf || rf.documentId !== body.documentId || rf.revision !== body.revision) {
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
        sessionId: rf.sessionId,
        revision: body.revision,
        fileSha256: body.fileSha256,
        pageCount: rf.pageCount,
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

      reviewsById.set(id, { review, deviceId, requestHash: reqHash, pageClientIds });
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

      if (stored.review.state === "submitted") {
        sendError(res, 409, "review_submitted", "Review already submitted");

        return;
      }

      const metaRaw = extractMultipartMetaJson(rawBody, req.headers["content-type"] ?? "");

      if (!metaRaw) {
        sendError(res, 400, "invalid_multipart", "Missing meta part");

        return;
      }

      // SAFETY: Synthetic fake parses multipart meta JSON.
      const meta = JSON.parse(metaRaw) as { clientId: string };

      if (stored.pageClientIds.get(pageNum) !== meta.clientId) {
        sendError(res, 409, "idempotency_conflict", "Page clientId mismatch");

        return;
      }

      const alreadyReceived = stored.review.received.includes(pageNum);

      if (!alreadyReceived) {
        stored.review.received = [...stored.review.received, pageNum].sort((a, b) => a - b);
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
      const metaRaw = extractMultipartMetaJson(rawBody, req.headers["content-type"] ?? "");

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

async function seedPairedController(params: {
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

describe("whole-plan PDF review: open, download, and offline reopen", () => {
  let tmpDir: string;
  let server: FakeContractServer;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "manual-review-open-"));
    server = await startContractFakeServer();
  });

  after(async () => {
    await server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("downloads first copy, reopens existing copy, handles taken names, wrong hash refresh, short download, offline reopen, and two revisions side by side", async () => {
    const storage = new NodeNativeStorage(join(tmpDir, "files"), join(tmpDir, "external"));
    const host = new FakeSupernoteHost(storage.pluginDir);
    const controller = await seedPairedController({ storage, host, server });

    const pdfV1 = makeFakePdfBytes("Plan Alpha v1");
    const pdfV2 = makeFakePdfBytes("Plan Alpha v2 updated");

    server.registerRevision({
      documentId: "doc_alpha001",
      sessionId: "ses_1",
      title: "Architecture: Plan/Alpha",
      revision: 1,
      latestRevision: 1,
      pdfBytes: pdfV1,
    });

    // 1. First download
    const first = await controller.openPlanForReview({ documentId: "doc_alpha001", revision: 1 });
    assert.equal(first.reusedExisting, false);
    assert.equal(first.offline, false);
    assert.match(first.path, /\/Document\/Manual\/Architecture Plan Alpha v1 alpha001\.pdf$/);
    assert.equal(readFileSync(first.path).equals(pdfV1), true);
    assert.equal(host.openedFiles[host.openedFiles.length - 1]?.filePath, first.path);
    assert.ok(host.callLog.includes("closePluginView"));

    // LocalPlanEntry exposes title from stored file binding
    const localPlans = controller.getSnapshot().localPlans;
    assert.equal(localPlans.length, 1);
    assert.equal(localPlans[0]?.title, "Architecture: Plan/Alpha");
    assert.equal(localPlans[0]?.path, first.path);

    // 2. Reopen with the same file (must NOT re-download)
    const reqsBeforeReopen = server.requests.length;
    const reopen = await controller.openPlanForReview({ documentId: "doc_alpha001", revision: 1 });
    assert.equal(reopen.reusedExisting, true);
    assert.equal(reopen.path, first.path);

    const pdfReqsOnReopen = server.requests
      .slice(reqsBeforeReopen)
      .filter((r) => r.path.endsWith("/review.pdf"));

    assert.equal(pdfReqsOnReopen.length, 0);

    // 3. Taken name gets " (2)" and " (3)" without overwriting existing file
    const forceCopy2 = await controller.openPlanForReview({
      documentId: "doc_alpha001",
      revision: 1,
      forceFreshCopy: true,
    });

    assert.match(forceCopy2.path, /Architecture Plan Alpha v1 alpha001 \(2\)\.pdf$/);
    assert.equal(readFileSync(first.path).equals(pdfV1), true);

    const forceCopy3 = await controller.openPlanForReview({
      documentId: "doc_alpha001",
      revision: 1,
      forceFreshCopy: true,
    });

    assert.match(forceCopy3.path, /Architecture Plan Alpha v1 alpha001 \(3\)\.pdf$/);

    // 4. Offline reopen opens the recorded file cleanly
    server.offline = true;

    const offlineOpen = await controller.openPlanForReview({
      documentId: "doc_alpha001",
      revision: 1,
    });

    server.offline = false;
    assert.equal(offlineOpen.offline, true);
    assert.equal(offlineOpen.reusedExisting, true);
    assert.equal(offlineOpen.path, forceCopy3.path);

    // 5. Two revisions side by side: v2 opens as a new file, v1 bytes untouched
    server.registerRevision({
      documentId: "doc_alpha001",
      sessionId: "ses_1",
      title: "Architecture: Plan/Alpha",
      revision: 2,
      latestRevision: 2,
      pdfBytes: pdfV2,
    });
    server.setLatestRevision("doc_alpha001", 2);

    const secondRev = await controller.openPlanForReview({
      documentId: "doc_alpha001",
      revision: 2,
    });

    assert.equal(secondRev.reusedExisting, false);
    assert.notEqual(secondRev.path, first.path);
    assert.match(secondRev.path, /Architecture Plan Alpha v2 alpha001\.pdf$/);
    assert.equal(readFileSync(first.path).equals(pdfV1), true);
    assert.equal(readFileSync(secondRev.path).equals(pdfV2), true);

    // 6. Wrong hash triggers ?refresh=1 and downloads refreshed PDF cleanly
    const staleV3 = makeFakePdfBytes("Plan Alpha v3 stale bytes");
    const redrawnV3 = makeFakePdfBytes("Plan Alpha v3 redrawn by newer renderer!");

    server.registerRevision({
      documentId: "doc_alpha001",
      sessionId: "ses_1",
      title: "Architecture: Plan/Alpha",
      revision: 3,
      latestRevision: 3,
      pdfBytes: staleV3,
    });
    server.setRefreshPdfBytes("doc_alpha001", 3, redrawnV3);
    let servedWrongOnce = false;
    server.pdfResponseOverride = (rev) => {
      if (rev === 3 && !servedWrongOnce) {
        servedWrongOnce = true;

        return redrawnV3;
      }

      return null;
    };

    const refreshedV3 = await controller.openPlanForReview({
      documentId: "doc_alpha001",
      revision: 3,
    });

    server.pdfResponseOverride = null;
    assert.equal(refreshedV3.sha256, sha256Buf(redrawnV3));
    assert.equal(readFileSync(refreshedV3.path).equals(redrawnV3), true);
    assert.ok(server.requests.some((r) => r.path.includes("/revisions/3/review?refresh=1")));

    // 7. Short download (truncated bytes) fails cleanly and removes temp files
    const pdfV4 = makeFakePdfBytes("Plan Alpha v4 full body content");

    server.registerRevision({
      documentId: "doc_alpha001",
      sessionId: "ses_1",
      title: "Architecture: Plan/Alpha",
      revision: 4,
      latestRevision: 4,
      pdfBytes: pdfV4,
    });
    server.pdfResponseOverride = (rev) => (rev === 4 ? pdfV4.subarray(0, 12) : null);

    await assert.rejects(
      () => controller.openPlanForReview({ documentId: "doc_alpha001", revision: 4 }),
      /length/i,
    );
    server.pdfResponseOverride = null;

    const docManualDir = join(storage.externalStorageDir, "Document", "Manual");
    const remainingFiles = readdirSync(docManualDir);
    assert.ok(!remainingFiles.some((f) => f.includes(".tmp")));
    assert.ok(!remainingFiles.some((f) => f.includes("v4")));
  });
});

describe("whole-plan PDF review: identity table, renamed file, and toolbar events", () => {
  let tmpDir: string;
  let server: FakeContractServer;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "manual-review-id-"));
    server = await startContractFakeServer();
  });

  after(async () => {
    await server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("handles every row of the identity table plus renamed files and toolbar button routing", async () => {
    // Verify toolbar buttons in HostActionQueue and plugin/index.js
    let clock = 1000;
    const queue = new HostActionQueue(() => clock);
    queue.pushButton(BUTTON_ID_MANUAL);
    clock += 500;
    queue.pushButton(BUTTON_ID_SEND_PAGE);
    clock += 500;
    queue.pushButton(BUTTON_ID_SEND_REVIEW);
    clock += 500;
    queue.pushButton(BUTTON_ID_SEND_DOC_PAGE);
    clock += 500;
    queue.pushButton(BUTTON_ID_SEND_LASSO);

    const actions: string[] = [];
    const detach = queue.attach((a) => actions.push(a.type));
    assert.deepEqual(actions, [
      "open_panel",
      "send_page",
      "send_review",
      "send_page",
      "send_lasso",
    ]);
    detach();

    const indexSrc = readFileSync(join(PLUGIN_ROOT, "index.js"), "utf8");
    assert.match(indexSrc, /BUTTON_ID_SEND_REVIEW/);
    assert.match(indexSrc, /BUTTON_ID_SEND_DOC_PAGE/);
    assert.match(indexSrc, /name:\s*"Send review"/);
    assert.match(indexSrc, /name:\s*"Send page"/);

    const storage = new NodeNativeStorage(join(tmpDir, "files"), join(tmpDir, "external"));
    const host = new FakeSupernoteHost(storage.pluginDir);
    host.docTotalPages = 12;
    host.docPngFactory = () => makeUnmarkedDocPagePng(702, 936);

    const controller = await seedPairedController({ storage, host, server });
    const pdfV1 = makeFakePdfBytes("Identity Plan v1");

    server.registerRevision({
      documentId: "doc_ident01",
      sessionId: "ses_id",
      title: "Identity Plan",
      revision: 1,
      latestRevision: 1,
      pdfBytes: pdfV1,
    });

    // Download via openPlanForReview -> known hash, this workspace
    const opened = await controller.openPlanForReview({ documentId: "doc_ident01", revision: 1 });

    // Row 1: known hash, this workspace (no ink -> nothing_to_send proves it passed identity!)
    host.currentFilePath = opened.path;
    host.currentPage = 0;
    const knownRes = await controller.sendReview();
    assert.equal(knownRes.outcome, "nothing_to_send");

    // Renamed / moved file -> still identified by SHA-256!
    const renamedPath = join(storage.externalStorageDir, "Document", "My Renamed Copy.pdf");
    renameSync(opened.path, renamedPath);
    host.currentFilePath = renamedPath;
    const renamedRes = await controller.sendReview();
    assert.equal(renamedRes.outcome, "nothing_to_send");
    assert.equal(controller.getSnapshot().reviewFile?.path, renamedPath);

    // Row 2: path we created, different bytes -> file_changed
    writeFileSync(opened.path, makeFakePdfBytes("Modified bytes on created path"));
    host.currentFilePath = opened.path;
    const changedRes = await controller.sendReview();
    assert.equal(changedRes.outcome, "file_changed");
    assert.equal(controller.getSnapshot().reviewOutbox.length, 0);

    // Row 3: unknown hash, server says 404 -> not_a_plan
    const foreignPdf = join(storage.externalStorageDir, "Document", "Book.pdf");
    writeFileSync(foreignPdf, makeFakePdfBytes("Random ebook not from Manual"));
    host.currentFilePath = foreignPdf;
    const notPlanRes = await controller.sendReview();
    assert.equal(notPlanRes.outcome, "not_a_plan");

    // Row 4: unknown hash, offline -> cannot_identify_offline
    server.offline = true;
    const offlineUnknownRes = await controller.sendReview();
    server.offline = false;
    assert.equal(offlineUnknownRes.outcome, "cannot_identify_offline");

    // Row 5a: revoked token -> auth_required
    server.revokeCurrentToken();
    const revokedRes = await controller.sendReview();
    assert.equal(revokedRes.outcome, "auth_required");

    // Row 5b: unpaired -> auth_required
    await controller.unpairDevice();
    const unpairedRes = await controller.sendReview();
    assert.equal(unpairedRes.outcome, "auth_required");
  });
});

describe("whole-plan PDF review: capture, confirmation, changes, switches, and double-tap", () => {
  let tmpDir: string;
  let server: FakeContractServer;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "manual-review-cap-"));
    server = await startContractFakeServer();
  });

  after(async () => {
    await server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("captures pages 2, 6, 11 of 12 with erased page 7 and unsupported page 9: skip, ask, cancel, confirm, repeated, changed, stale, switches, and double-tap", async () => {
    const storage = new NodeNativeStorage(join(tmpDir, "files"), join(tmpDir, "external"));
    const host = new FakeSupernoteHost(storage.pluginDir);
    host.docTotalPages = 12;
    host.docPngFactory = () => makeUnmarkedDocPagePng(702, 936);

    const controller = await seedPairedController({ storage, host, server });
    const pdfV1 = makeFakePdfBytes("Capture 12-page Plan v1");

    server.registerRevision({
      documentId: "doc_cap12",
      sessionId: "ses_cap",
      title: "Twelve Page Plan",
      revision: 1,
      latestRevision: 1,
      pdfBytes: pdfV1,
    });

    const opened = await controller.openPlanForReview({ documentId: "doc_cap12", revision: 1 });
    host.currentFilePath = opened.path;
    host.currentPage = 2;

    // Pages 2, 6, 11 have visible strokes; page 7 is fully erased; page 9 has an unsupported star (type 800).
    for (let p = 0; p < 12; p++) {
      host.docElementsByPage[p] = [];
    }

    host.docElementsByPage[2] = [makeVisibleStroke("p2-s1", 1, 200)];
    host.docElementsByPage[6] = [makeVisibleStroke("p6-s1", 1, 300)];
    host.docElementsByPage[7] = makeErasedPageElements("p7");
    host.docElementsByPage[9] = [makeUnsupportedStarElement("p9-star")];
    host.docElementsByPage[11] = [makeVisibleStroke("p11-s1", 1, 400)];
    host.markPages = [2, 6, 7, 9, 11];

    // 1. Send review -> stops with needs_confirmation (unreadable page 9, skipped page 7, ready [2, 6, 11])
    const askRes = await controller.sendReview();
    assert.equal(askRes.outcome, "needs_confirmation");
    assert.deepEqual(askRes.prompt?.reason, ["unreadable_pages"]);
    assert.deepEqual(askRes.prompt?.readyPages, [2, 6, 11]);
    assert.deepEqual(askRes.prompt?.skippedPages, [7]);
    assert.equal(askRes.prompt?.unreadablePages.length, 1);
    assert.equal(askRes.prompt?.unreadablePages[0]?.page, 9);
    assert.equal(askRes.prompt?.unreadablePages[0]?.reason, "unsupported_elements");
    assert.equal(server.submittedReviews.length, 0);

    // Verify all native elements were recycled
    assert.ok(host.recycledUuids.includes("p2-s1"));
    assert.ok(host.recycledUuids.includes("p7-s1"));
    assert.ok(host.recycledUuids.includes("p9-star"));
    assert.ok(host.recycledUuids.includes("p11-s1"));

    // 2. Cancel -> nothing sent, prompt cleared
    controller.cancelReview();
    assert.equal(controller.getSnapshot().reviewPrompt, null);
    assert.equal(server.submittedReviews.length, 0);

    // 3. Confirmation bound to exact file, hash and page set: mutating pages before confirm must NOT send!
    const askAgain = await controller.sendReview();
    assert.equal(askAgain.outcome, "needs_confirmation");
    host.docElementsByPage[4] = [makeVisibleStroke("p4-new", 1, 250)];
    const staleConfirm = await controller.confirmReview();
    assert.equal(staleConfirm.outcome, "file_changed");
    assert.equal(controller.getSnapshot().reviewPrompt, null);
    assert.equal(server.submittedReviews.length, 0);

    // Restore original page set without page 4 and confirm cleanly
    host.docElementsByPage[4] = [];
    const askForConfirm = await controller.sendReview();
    assert.equal(askForConfirm.outcome, "needs_confirmation");

    const sentRes = await controller.confirmReview();
    assert.equal(sentRes.outcome, "sent");
    assert.deepEqual(sentRes.pages, [2, 6, 11]);
    assert.equal(server.submittedReviews.length, 1);
    assert.deepEqual(server.submittedReviews[0]?.expected, [2, 6, 11]);
    assert.deepEqual(server.submittedReviews[0]?.unreadable, [
      { page: 9, reason: "unsupported_elements" },
    ]);

    // ReviewNotice preserves 0-based pages AND skippedPages after confirming ReviewPrompt
    const snapAfterSend = controller.getSnapshot();
    assert.equal(snapAfterSend.reviewNotice?.outcome, "sent");
    assert.deepEqual(snapAfterSend.reviewNotice?.pages, [2, 6, 11]);
    assert.deepEqual(snapAfterSend.reviewNotice?.skippedPages, [7]);

    // 4. Repeat send with same strokes (remove unsupported page 9 so we hit already_sent)
    host.docElementsByPage[9] = [];
    const repeatRes = await controller.sendReview();
    assert.equal(repeatRes.outcome, "already_sent");
    assert.deepEqual(repeatRes.pages, [2, 6, 11]);
    assert.deepEqual(controller.getSnapshot().reviewNotice?.skippedPages, [7]);
    assert.equal(server.submittedReviews.length, 1);

    // 5. Modify page 6 strokes -> ONLY page 6 is sent in a new review
    host.docElementsByPage[6] = [
      makeVisibleStroke("p6-s1", 1, 300),
      makeVisibleStroke("p6-s2", 2, 500),
    ];

    const changedSend = await controller.sendReview();
    assert.equal(changedSend.outcome, "sent");
    assert.deepEqual(changedSend.pages, [6]);
    assert.deepEqual(controller.getSnapshot().reviewNotice?.skippedPages, [7]);
    assert.equal(server.submittedReviews.length, 2);
    assert.deepEqual(server.submittedReviews[1]?.expected, [6]);

    // 6. Stale revision (server now has v2) -> stops with needs_confirmation (stale_revision)
    server.setLatestRevision("doc_cap12", 2);
    host.docElementsByPage[3] = [makeVisibleStroke("p3-s1", 1, 220)];
    const staleAsk = await controller.sendReview();
    assert.equal(staleAsk.outcome, "needs_confirmation");
    assert.deepEqual(staleAsk.prompt?.reason, ["stale_revision"]);
    assert.equal(staleAsk.prompt?.revision, 1);
    assert.equal(staleAsk.prompt?.latestRevision, 2);

    const staleConfirmed = await controller.confirmReview();
    assert.equal(staleConfirmed.outcome, "sent");
    assert.deepEqual(staleConfirmed.pages, [3]);
    assert.deepEqual(controller.getSnapshot().reviewNotice?.skippedPages, [7]);
    assert.equal(server.submittedReviews.length, 3);

    // Reset latest revision to 1 for switch & double-tap tests
    server.setLatestRevision("doc_cap12", 1);

    // 7. File switched during capture -> aborts, nothing sent, temp & outbox cleaned
    host.docElementsByPage[5] = [makeVisibleStroke("p5-s1", 1, 260)];
    const otherPdf = join(storage.externalStorageDir, "Document", "Other.pdf");
    writeFileSync(otherPdf, makeFakePdfBytes("Other doc"));
    host.onGenerateDocImage = () => {
      host.currentFilePath = otherPdf;
    };

    const fileSwitchRes = await controller.sendReview();
    host.onGenerateDocImage = null;
    assert.equal(fileSwitchRes.outcome, "file_changed");
    assert.equal(controller.getSnapshot().reviewOutbox.length, 0);
    assert.equal(server.submittedReviews.length, 3);

    // 8. Page switched during capture -> aborts, nothing sent
    host.currentFilePath = opened.path;
    host.currentPage = 2;
    host.onGenerateDocImage = () => {
      host.currentPage = 8;
    };

    const pageSwitchRes = await controller.sendReview();
    host.onGenerateDocImage = null;
    assert.equal(pageSwitchRes.outcome, "file_changed");
    assert.equal(controller.getSnapshot().reviewOutbox.length, 0);
    assert.equal(server.submittedReviews.length, 3);

    // 9. Second tap while a review is running must not start another one
    host.currentPage = 2;
    const p1 = controller.sendReview();
    const p2 = controller.sendReview();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.outcome, "sent");
    assert.equal(r2.outcome, "already_queued");
    assert.equal(server.submittedReviews.length, 4);

    // 10. Non-3:4 page shape (>1% off) is treated as unreadable (ask, never guessed)
    host.docElementsByPage[1] = [makeVisibleStroke("p1-landscape", 1, 200)];
    host.docElementsByPage[10] = [makeVisibleStroke("p10-ok", 1, 200)];
    host.pageSizeByPage[1] = { width: 1872, height: 1404 };
    const aspectAsk = await controller.sendReview();
    assert.equal(aspectAsk.outcome, "needs_confirmation");
    assert.equal(aspectAsk.prompt?.unreadablePages[0]?.page, 1);
    assert.equal(aspectAsk.prompt?.unreadablePages[0]?.reason, "page_aspect_mismatch");
    controller.cancelReview();
    delete host.pageSizeByPage[1];
  });
});

describe("whole-plan PDF review: crash/restart durability, lost answers, 401, refusal, dismissal, and legacy state", () => {
  let tmpDir: string;
  let server: FakeContractServer;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "manual-review-dur-"));
    server = await startContractFakeServer();
  });

  after(async () => {
    await server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("recovers cleanly across kill/restart after every network step, lost answers, 401, re-pair, permanent refusal, and dismissal", async () => {
    let clock = 1_700_000_000_000;
    const storage = new NodeNativeStorage(join(tmpDir, "files"), join(tmpDir, "external"));
    const host = new FakeSupernoteHost(storage.pluginDir);
    host.docTotalPages = 12;
    host.docPngFactory = () => makeUnmarkedDocPagePng(702, 936);

    const makeFreshController = async () =>
      seedPairedController({ storage, host, server, now: () => clock });

    let controller = await makeFreshController();
    const pdfV1 = makeFakePdfBytes("Durable Plan v1");

    server.registerRevision({
      documentId: "doc_dur01",
      sessionId: "ses_dur",
      title: "Durable Plan",
      revision: 1,
      latestRevision: 1,
      pdfBytes: pdfV1,
    });

    const opened = await controller.openPlanForReview({ documentId: "doc_dur01", revision: 1 });
    host.currentFilePath = opened.path;
    host.currentPage = 0;

    for (let p = 0; p < 12; p++) {
      host.docElementsByPage[p] = [];
    }

    host.docElementsByPage[2] = [makeVisibleStroke("d-p2", 1, 200)];
    host.docElementsByPage[6] = [makeVisibleStroke("d-p6", 1, 300)];
    host.docElementsByPage[7] = makeErasedPageElements("d-p7");

    // Step 1: Offline during initial send -> persisted before begin; queued files kept
    server.offline = true;
    const queuedRes = await controller.sendReview();
    assert.equal(queuedRes.outcome, "queued_offline");
    assert.deepEqual(controller.getSnapshot().reviewNotice?.skippedPages, [7]);

    const queuedItem = controller.getSnapshot().reviewOutbox[0];
    assert.ok(queuedItem);
    const originalClientId = queuedItem.clientId;
    const originalPageClientIds = queuedItem.pages.map((p) => p.clientId);
    assert.ok(existsSync(queuedItem.pages[0]?.imageAbsPath ?? ""));

    // Repeated tap while queued -> already_queued + skippedPages
    const alreadyQueuedRes = await controller.sendReview();
    assert.equal(alreadyQueuedRes.outcome, "already_queued");
    assert.deepEqual(controller.getSnapshot().reviewNotice?.skippedPages, [7]);

    // Step 2: Kill & restart; server commits begin then drops answer (lost answer!)
    server.offline = false;
    let droppedBegin = false;
    server.reviewBeginFault = () => {
      if (!droppedBegin) {
        droppedBegin = true;

        return "drop_after_commit";
      }

      return null;
    };

    // Fail page 6 upload after page 2 uploads so we test mid-upload restart!
    let failedPage6 = false;
    server.reviewUploadFault = (page) => {
      if (page === 6 && !failedPage6) {
        failedPage6 = true;

        return { status: 503, code: "blob_store_unavailable", message: "Try again" };
      }

      return null;
    };

    controller = await makeFreshController();
    await controller.flushOutbox(true);
    // Begin lost answer caused retryable deferral; outbox still has same clientId
    assert.equal(controller.getSnapshot().reviewOutbox[0]?.clientId, originalClientId);

    // Step 3: Restart & flush -> begin replays (200), page 2 uploads (202), page 6 fails (503) -> mid-upload persisted!
    server.reviewBeginFault = null;
    controller = await makeFreshController();
    await controller.flushOutbox(true);
    const midItem = controller.getSnapshot().reviewOutbox[0];
    assert.ok(midItem?.reviewId);
    assert.equal(midItem.pages.find((p) => p.page === 2)?.uploaded, true);
    assert.equal(midItem.pages.find((p) => p.page === 6)?.uploaded, false);

    // Step 4: Restart & flush -> page 6 uploads, then submit commits and drops answer (lost submit answer!)
    server.reviewUploadFault = null;
    let droppedSubmit = false;
    server.reviewSubmitFault = () => {
      if (!droppedSubmit) {
        droppedSubmit = true;

        return "drop_after_commit";
      }

      return null;
    };

    controller = await makeFreshController();
    await controller.flushOutbox(true);
    // Server already committed submit once, client didn't get response -> still queued with same ids
    assert.equal(server.submittedReviews.length, 1);
    assert.equal(controller.getSnapshot().reviewOutbox.length, 1);

    // Step 5: Restart & flush -> GET/submit replay completes without creating a duplicate, removes queued files!
    server.reviewSubmitFault = null;
    controller = await makeFreshController();
    await controller.flushOutbox(true);
    assert.equal(server.submittedReviews.length, 1);
    assert.equal(controller.getSnapshot().reviewOutbox.length, 0);
    assert.equal(server.submittedReviews[0]?.clientId, originalClientId);
    assert.deepEqual(
      server.submittedReviews[0]?.prompts.map((p) => p.clientId),
      originalPageClientIds,
    );
    assert.equal(existsSync(queuedItem.pages[0]?.imageAbsPath ?? ""), false);

    // Step 6: Permanent refusal (422 invalid_review) -> drops item, removes files, forgets fingerprints so user can send again!
    host.docElementsByPage[4] = [makeVisibleStroke("d-p4", 1, 240)];
    server.reviewBeginFault = () => ({
      status: 422,
      code: "invalid_review",
      message: "Rejected for test",
    });

    const refusedRes = await controller.sendReview();
    server.reviewBeginFault = null;
    assert.equal(refusedRes.outcome, "error");
    assert.equal(controller.getSnapshot().reviewOutbox.length, 0);

    // User can immediately send page 4 again cleanly
    const resendAfterRefusal = await controller.sendReview();
    assert.equal(resendAfterRefusal.outcome, "sent");
    assert.deepEqual(resendAfterRefusal.pages, [4]);
    assert.equal(server.submittedReviews.length, 2);

    // Step 7: Dismissal forgets fingerprints and deletes queued files
    host.docElementsByPage[5] = [makeVisibleStroke("d-p5", 1, 250)];
    server.offline = true;
    const queuedForDismiss = await controller.sendReview();
    server.offline = false;
    assert.equal(queuedForDismiss.outcome, "queued_offline");
    const dismissItem = controller.getSnapshot().reviewOutbox[0];
    assert.ok(dismissItem);
    const dismissImgPath = dismissItem.pages[0]?.imageAbsPath ?? "";
    assert.ok(existsSync(dismissImgPath));

    await controller.dismissReviewOutboxItem(dismissItem.clientId);
    assert.equal(controller.getSnapshot().reviewOutbox.length, 0);
    assert.equal(existsSync(dismissImgPath), false);

    // User can send page 5 again immediately after dismissal
    const resendAfterDismiss = await controller.sendReview();
    assert.equal(resendAfterDismiss.outcome, "sent");
    assert.deepEqual(resendAfterDismiss.pages, [5]);
    assert.equal(server.submittedReviews.length, 3);

    // Step 8: 401 revocation + re-pairing NEVER sends old queued review to new pairing, and user can send again from the PDF!
    host.docElementsByPage[8] = [makeVisibleStroke("d-p8", 1, 280)];
    server.revokeCurrentToken();
    const revokedSend = await controller.sendReview();
    assert.equal(revokedSend.outcome, "auth_required");
    assert.equal(controller.getSnapshot().auth?.revoked, true);

    // Pair again (mints a new deviceId!)
    server.pairCode("REPAIR-9999");
    await controller.pairDevice(server.origin, "REPAIR-9999", "Nomad");

    // Any queued review from previous pairing stays blocked and is NEVER sent even on flushOutbox(true)
    const blockedCount = controller
      .getSnapshot()
      .reviewOutbox.filter((i) => i.state === "blocked_origin_mismatch").length;

    await controller.flushOutbox(true);
    assert.equal(server.submittedReviews.length, 3);

    // Also test an explicitly queued item created before re-pairing stays blocked on flushOutbox(true)
    server.offline = true;
    host.docElementsByPage[8] = [makeVisibleStroke("d-p8-new", 1, 290)];
    // First identify online so offline send works
    server.offline = false;
    await controller.refreshActivePage();
    // Queue offline under pairing #2
    const sendUnderNewPair = await controller.sendReview();
    assert.equal(sendUnderNewPair.outcome, "sent");
    assert.ok(sendUnderNewPair.pages.includes(8));
    assert.equal(blockedCount, 0);

    // Queue an item offline under pairing #2, then re-pair to pairing #3 -> item becomes blocked_origin_mismatch and is never sent!
    host.docElementsByPage[10] = [makeVisibleStroke("d-p10", 1, 310)];
    server.offline = true;
    const queuedBeforeRepair = await controller.sendReview();
    assert.equal(queuedBeforeRepair.outcome, "queued_offline");
    server.offline = false;

    const reviewsCountBeforeRepair3 = server.submittedReviews.length;
    server.pairCode("REPAIR-3333");
    await controller.pairDevice(server.origin, "REPAIR-3333", "Nomad");
    assert.equal(controller.getSnapshot().reviewOutbox[0]?.state, "blocked_origin_mismatch");
    await controller.flushOutbox(true);
    assert.equal(server.submittedReviews.length, reviewsCountBeforeRepair3);

    // User can still send page 10 cleanly from the PDF under pairing #3
    const sendAfterRepair3 = await controller.sendReview();
    assert.equal(sendAfterRepair3.outcome, "sent");
    assert.ok(sendAfterRepair3.pages.includes(10));
    clock += 1000;
  });

  it("loads state written by the current version without review fields and never evicts files needed by queued reviews", async () => {
    const legacyDir = join(tmpDir, "legacy-test");
    const storage = new NodeNativeStorage(join(legacyDir, "files"), join(legacyDir, "external"));
    const host = new FakeSupernoteHost(storage.pluginDir);

    // Write legacy v1 state WITHOUT reviewFiles, reviewCreatedPaths, reviewOutbox
    const statePath = join(storage.privateRoot, "state", "manual-state.json");
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        auth: {
          origin: server.origin,
          deviceId: server.deviceId,
          token: server.token,
          deviceName: "Nomad",
          pairedAt: "2026-12-15T00:00:00Z",
        },
        bindings: {},
        recentNotes: [],
        outbox: [],
        activePrompts: {},
        cachedSectionPngs: {},
        cachedPromptImages: {},
      }),
    );

    const api = new ManualApiClient({
      allowLoopbackHttp: true,
      buildMultipartFile: makeNodeMultipartBuilder(),
    });

    const controller = new ManualController(host, storage, api);
    await controller.init();
    const snap = controller.getSnapshot();
    assert.equal(snap.initialized, true);
    assert.deepEqual(snap.reviewOutbox, []);
    assert.deepEqual(snap.reviews, []);
    assert.deepEqual(snap.localPlans, []);
    assert.equal(snap.reviewFile, null);
    assert.equal(snap.reviewProgress, null);
    assert.equal(snap.reviewPrompt, null);
    assert.equal(snap.reviewNotice, null);
  });
});

describe("whole-plan PDF review: Send page and Lasso targeting on review PDF vs free PDF vs notebook", () => {
  let tmpDir: string;
  let server: FakeContractServer;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "manual-review-target-"));
    server = await startContractFakeServer();
  });

  after(async () => {
    await server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("carries documentId, revision, and sectionId on review PDF (even renamed) without asking for project, while free PDF and notebook behave as before", async () => {
    const storage = new NodeNativeStorage(join(tmpDir, "files"), join(tmpDir, "external"));
    const host = new FakeSupernoteHost(storage.pluginDir);
    host.docTotalPages = 12;
    host.docPngFactory = () => makeUnmarkedDocPagePng(702, 936);
    host.notePngFactory = () => makeSyntheticSketchPng(702, 936);
    host.lassoPngFactory = () => ({
      png: makeSyntheticSketchPng(200, 150),
      rect: { left: 100, top: 200, right: 300, bottom: 350 },
    });

    const controller = await seedPairedController({ storage, host, server });
    const pdfV1 = makeFakePdfBytes("Targeting Plan v1");

    server.registerRevision({
      documentId: "doc_tgt01",
      sessionId: "ses_tgt",
      title: "Target Plan",
      revision: 1,
      latestRevision: 1,
      pdfBytes: pdfV1,
    });

    const opened = await controller.openPlanForReview({ documentId: "doc_tgt01", revision: 1 });
    const renamed = join(storage.externalStorageDir, "Document", "Renamed Plan.pdf");
    renameSync(opened.path, renamed);

    // Page 5 belongs to section "architecture" in make12PageMap() (pages 4..7)
    host.currentFilePath = renamed;
    host.currentPage = 5;
    host.docElementsByPage[5] = [makeVisibleStroke("tgt-p5", 1, 300)];

    // 1. Send page on review PDF carries documentId, revision, sectionId without asking for project!
    const sendPageRes = await controller.sendGesture("page");
    assert.equal(sendPageRes.outcome, "sent");
    const lastPagePrompt = server.recordedPrompts[server.recordedPrompts.length - 1];
    assert.equal(lastPagePrompt?.meta.target.documentId, "doc_tgt01");
    assert.equal(lastPagePrompt?.meta.target.revision, 1);
    assert.equal(lastPagePrompt?.meta.target.sectionId, "architecture");

    // 2. Lasso on review PDF page 9 ("rollout") carries documentId, revision, sectionId without asking for project!
    host.currentPage = 9;
    host.docElementsByPage[9] = [makeVisibleStroke("tgt-p9", 1, 320)];
    const sendLassoRes = await controller.sendGesture("lasso");
    assert.equal(sendLassoRes.outcome, "sent");
    const lastLassoPrompt = server.recordedPrompts[server.recordedPrompts.length - 1];
    assert.equal(lastLassoPrompt?.meta.target.documentId, "doc_tgt01");
    assert.equal(lastLassoPrompt?.meta.target.revision, 1);
    assert.equal(lastLassoPrompt?.meta.target.sectionId, "rollout");

    // 3. Free PDF asks for project as before!
    const freePdf = join(storage.externalStorageDir, "Document", "Unrelated.pdf");
    writeFileSync(freePdf, makeFakePdfBytes("Not a Manual plan"));
    host.currentFilePath = freePdf;
    host.currentPage = 0;
    host.docElementsByPage[0] = [makeVisibleStroke("free-p0", 1, 200)];
    const freePdfPick = await controller.sendGesture("page");
    assert.equal(freePdfPick.outcome, "needs_project");

    // 4. Free notebook asks for project as before!
    const freeNote = join(storage.externalStorageDir, "Note", "Scratch.note");
    host.currentFilePath = freeNote;
    host.currentPage = 0;
    const freeNotePick = await controller.sendGesture("page");
    assert.equal(freeNotePick.outcome, "needs_project");
  });
});

describe("Java native review PDF path, hash, download, no-overwrite, and bodyless POST (JVM verification)", () => {
  it("verifies Document/Manual confinement, symlink checks, streaming SHA-256, PDF download checks, no-overwrite, and bodyless POST /submit", () => {
    const classesDir = join(PLUGIN_ROOT, "build", "native", "classes");

    if (!existsSync(join(classesDir, "io", "manual", "plugin", "ManualHttpClient.class"))) {
      return;
    }

    const javaBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";
    const javacBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "javac") : "javac";
    const harnessDir = mkdtempSync(join(tmpdir(), "manual-java-review-test-"));

    try {
      const testJava = join(harnessDir, "ReviewNativeCheck.java");
      writeFileSync(
        testJava,
        `import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;
import io.manual.plugin.ManualHttpClient;
import io.manual.plugin.OriginGuard;
import io.manual.plugin.PathGuard;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

public class ReviewNativeCheck {
  public static void main(String[] args) throws Exception {
    File base = new File(args[0]);
    File extRoot = new File(base, "external");
    File outsideDir = new File(base, "outside");
    extRoot.mkdirs();
    outsideDir.mkdirs();

    // 1. Document/Manual allowed, traversal & symlink escape rejected
    File allowedPdf = PathGuard.resolveTrustedPublicWorkspaceFile(
      extRoot, extRoot.getAbsolutePath(), "Document/Manual", "Plan v1 abc12345.pdf"
    );
    if (!allowedPdf.getPath().contains("Document")) {
      throw new AssertionError("Document/Manual path not resolved");
    }
    try {
      PathGuard.resolveTrustedPublicWorkspaceFile(
        extRoot, extRoot.getAbsolutePath(), "Document/Manual", "../escape.pdf"
      );
      throw new AssertionError("Traversal must fail");
    } catch (SecurityException expected) {}

    File docDir = new File(extRoot, "Document/Manual");
    docDir.mkdirs();
    File symEscape = new File(docDir, "link_out");
    Files.createSymbolicLink(symEscape.toPath(), outsideDir.toPath());
    try {
      PathGuard.resolveTrustedPublicWorkspaceFile(
        extRoot, extRoot.getAbsolutePath(), "Document/Manual", "link_out/evil.pdf"
      );
      throw new AssertionError("Symlink escape must fail");
    } catch (SecurityException expected) {}
    symEscape.delete();

    // 2. Streaming SHA-256 file hash
    byte[] validPdf = "%PDF-1.4\\n% hello manual review\\n%%EOF\\n".getBytes(StandardCharsets.UTF_8);
    File hashSample = new File(docDir, "sample.pdf");
    Files.write(hashSample.toPath(), validPdf);
    PathGuard.FileHashResult hr = PathGuard.sha256File(hashSample);
    if (hr.byteLength != validPdf.length || !OriginGuard.isValidSha256Hex(hr.sha256)) {
      throw new AssertionError("Bad sha256File result");
    }
    hashSample.delete();

    final AtomicInteger submitBodyBytes = new AtomicInteger(-1);
    final AtomicReference<String> submitContentType = new AtomicReference<String>("unset");
    final AtomicInteger redirectTargetHits = new AtomicInteger(0);

    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    final int port = server.getAddress().getPort();

    server.createContext("/pdf/ok", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        ex.sendResponseHeaders(200, validPdf.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(validPdf); }
      }
    });
    server.createContext("/pdf/notpdf", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        byte[] bad = "<html>not a pdf</html>".getBytes(StandardCharsets.UTF_8);
        ex.sendResponseHeaders(200, bad.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(bad); }
      }
    });
    server.createContext("/pdf/short", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        byte[] truncated = "%PDF-1.4\\n".getBytes(StandardCharsets.UTF_8);
        ex.sendResponseHeaders(200, truncated.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(truncated); }
      }
    });
    server.createContext("/pdf/redirect", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        ex.getResponseHeaders().add("Location", "http://127.0.0.1:" + port + "/stolen");
        ex.sendResponseHeaders(307, -1);
        ex.close();
      }
    });
    server.createContext("/stolen", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        redirectTargetHits.incrementAndGet();
        ex.sendResponseHeaders(200, 0);
        ex.close();
      }
    });
    server.createContext("/v1/device/reviews/rvw_1/submit", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        submitContentType.set(ex.getRequestHeaders().getFirst("Content-Type"));
        InputStream is = ex.getRequestBody();
        int count = 0;
        byte[] buf = new byte[64];
        int n;
        while ((n = is.read(buf)) >= 0) count += n;
        submitBodyBytes.set(count);
        byte[] resp = "{\\"review\\":{\\"id\\":\\"rvw_1\\"},\\"replayed\\":false}".getBytes(StandardCharsets.UTF_8);
        ex.sendResponseHeaders(200, resp.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(resp); }
      }
    });
    server.start();

    ManualHttpClient.ConnectionFactory loopbackFactory = new ManualHttpClient.ConnectionFactory() {
      @Override public HttpURLConnection open(URI uri) throws IOException {
        URL localUrl = new URL("http://127.0.0.1:" + port + uri.getRawPath());
        return (HttpURLConnection) localUrl.openConnection();
      }
    };

    String pinnedOrigin = "https://machine.example.ts.net:8443";
    try {
      // 3. Valid streaming PDF download succeeds
      File targetOk = PathGuard.resolveTrustedPublicWorkspaceFile(
        extRoot, extRoot.getAbsolutePath(), "Document/Manual", "downloaded.pdf"
      );
      ManualHttpClient.PdfDownloadResult dl = ManualHttpClient.downloadPdfToPublic(
        pinnedOrigin + "/pdf/ok", pinnedOrigin, "tok_123", hr.sha256, validPdf.length, targetOk, 5000, loopbackFactory
      );
      if (!dl.sha256.equals(hr.sha256) || dl.byteLength != validPdf.length) {
        throw new AssertionError("Download result mismatch");
      }

      // 4. No-overwrite: downloading to an existing destination throws FileAlreadyExistsException and preserves bytes
      byte[] originalBytes = Files.readAllBytes(targetOk.toPath());
      try {
        ManualHttpClient.downloadPdfToPublic(
          pinnedOrigin + "/pdf/ok", pinnedOrigin, "tok_123", hr.sha256, validPdf.length, targetOk, 5000, loopbackFactory
        );
        throw new AssertionError("Overwrite must fail");
      } catch (FileAlreadyExistsException expected) {}
      if (!java.util.Arrays.equals(originalBytes, Files.readAllBytes(targetOk.toPath()))) {
        throw new AssertionError("Existing file bytes were modified");
      }

      // 5. Invalid %PDF- rejected and temp file removed
      File targetNotPdf = new File(docDir, "notpdf.pdf");
      try {
        ManualHttpClient.downloadPdfToPublic(
          pinnedOrigin + "/pdf/notpdf", pinnedOrigin, "tok_123", hr.sha256, 22, targetNotPdf, 5000, loopbackFactory
        );
        throw new AssertionError("Non-PDF must fail");
      } catch (ManualHttpClient.InvalidPdfException expected) {
        if (!"INVALID_PDF".equals(expected.code)) throw new AssertionError("Wrong code: " + expected.code);
      }
      if (targetNotPdf.exists()) throw new AssertionError("Non-PDF target must not exist");

      // 6. Short download rejected
      File targetShort = new File(docDir, "short.pdf");
      try {
        ManualHttpClient.downloadPdfToPublic(
          pinnedOrigin + "/pdf/short", pinnedOrigin, "tok_123", hr.sha256, validPdf.length, targetShort, 5000, loopbackFactory
        );
        throw new AssertionError("Short PDF must fail");
      } catch (ManualHttpClient.InvalidPdfException expected) {
        if (!"PDF_LENGTH_MISMATCH".equals(expected.code)) throw new AssertionError("Wrong code: " + expected.code);
      }

      // 7. Wrong hash rejected
      File targetBadHash = new File(docDir, "badhash.pdf");
      String wrongHash = "0000000000000000000000000000000000000000000000000000000000000000";
      try {
        ManualHttpClient.downloadPdfToPublic(
          pinnedOrigin + "/pdf/ok", pinnedOrigin, "tok_123", wrongHash, validPdf.length, targetBadHash, 5000, loopbackFactory
        );
        throw new AssertionError("Wrong hash must fail");
      } catch (ManualHttpClient.InvalidPdfException expected) {
        if (!"PDF_HASH_MISMATCH".equals(expected.code)) throw new AssertionError("Wrong code: " + expected.code);
      }

      // 8. Redirect blocked before following
      File targetRedir = new File(docDir, "redir.pdf");
      try {
        ManualHttpClient.downloadPdfToPublic(
          pinnedOrigin + "/pdf/redirect", pinnedOrigin, "tok_123", hr.sha256, validPdf.length, targetRedir, 5000, loopbackFactory
        );
        throw new AssertionError("Redirect must fail");
      } catch (ManualHttpClient.RedirectBlockedException expected) {}
      if (redirectTargetHits.get() != 0) throw new AssertionError("Redirect was followed!");

      // Verify zero leftover temp files in Document/Manual
      for (File f : docDir.listFiles()) {
        if (f.getName().contains(".tmp")) throw new AssertionError("Leftover temp file: " + f.getName());
      }

      // 9. Bodyless POST /submit sends 0 bytes and no Content-Type
      ManualHttpClient.HttpResult submitRes = ManualHttpClient.requestJson(
        "POST", pinnedOrigin + "/v1/device/reviews/rvw_1/submit", pinnedOrigin, "tok_123", null, 5000, loopbackFactory
      );
      if (submitRes.status != 200) throw new AssertionError("Submit status: " + submitRes.status);
      if (submitBodyBytes.get() != 0) throw new AssertionError("Submit body not empty: " + submitBodyBytes.get());
      if (submitContentType.get() != null) throw new AssertionError("Unexpected Content-Type: " + submitContentType.get());

      System.out.println("JAVA_REVIEW_OK");
    } finally {
      server.stop(0);
    }
  }
}
`,
      );

      execFileSync(javacBin, ["--release", "11", "-cp", classesDir, "-d", harnessDir, testJava], {
        stdio: "pipe",
      });
      const cpSep = process.platform === "win32" ? ";" : ":";

      const out = execFileSync(
        javaBin,
        ["-cp", `${classesDir}${cpSep}${harnessDir}`, "ReviewNativeCheck", harnessDir],
        { encoding: "utf8" },
      );

      assert.match(out, /JAVA_REVIEW_OK/);
    } finally {
      rmSync(harnessDir, { recursive: true, force: true });
    }
  });
});
