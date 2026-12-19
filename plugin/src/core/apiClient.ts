import type {
  AuthState,
  CreateReviewRequest,
  DocumentDetail,
  DocumentSummary,
  DownloadedPdfResult,
  DownloadedPngResult,
  NativeHttpBridge,
  NativeHttpResponse,
  NativeStorageBridge,
  ProjectItem,
  PromptMeta,
  PromptRecord,
  Review,
  ReviewFile,
  ReviewPageUploadMeta,
  RevisionView,
  SessionView,
} from "./types";
import { normalizeOrigin, resolvePinnedUrl, type OriginOptions } from "./origin";
import { getErrorMessage, isErrorValue } from "./errors";

export class ManualApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly isNetworkError: boolean;
  readonly isAuthRevoked: boolean;
  readonly isRetryable: boolean;
  readonly missingPages?: number[];
  readonly pages?: number[];

  constructor(params: {
    status: number;
    code: string;
    message: string;
    isNetworkError?: boolean;
    missingPages?: number[];
    pages?: number[];
  }) {
    super(params.message);
    this.name = "ManualApiError";
    this.status = params.status;
    this.code = params.code;
    this.isNetworkError = Boolean(params.isNetworkError);
    this.isAuthRevoked = params.status === 401;
    this.isRetryable =
      this.isNetworkError ||
      params.status === 429 ||
      params.status >= 500 ||
      params.status === 408 ||
      (params.status >= 200 && params.status < 300);
    this.missingPages = params.missingPages;
    this.pages = params.pages;
  }
}

export function isManualApiError(value: Error | null | undefined): value is ManualApiError {
  if (!value) {
    return false;
  }

  return ManualApiError.prototype.isPrototypeOf(value);
}

export type FetchRequestInit = RequestInit & { redirect?: "follow" | "error" | "manual" };

export type FetchLike = (input: string, init?: FetchRequestInit) => Promise<Response>;

export type MultipartFileBuilder = (
  filePath: string,
  fileName: string,
) => Promise<unknown> | unknown;

export const REVIEW_FILE_TIMEOUT_MS = 120_000;

export interface ApiClientOptions extends OriginOptions {
  /** Native redirect-blocked HTTPS bridge (required in production Android builds). */
  nativeHttp?: NativeHttpBridge;
  /** Test-only fetch adapter (Node loopback / unit tests). */
  fetchImpl?: FetchLike;
  buildMultipartFile?: MultipartFileBuilder;
  timeoutMs?: number;
  reviewFileTimeoutMs?: number;
}

/** A file part as React Native's FormData takes it: a local file by URI. */
interface RnFilePart {
  readonly uri: string;
  readonly type: string;
  readonly name: string;
}

function defaultRnFilePart(filePath: string, fileName: string): RnFilePart {
  const uri = filePath.startsWith("file://") ? filePath : `file://${filePath}`;

  return { uri, type: "image/png", name: fileName };
}

function redactToken(text: string, token?: string): string {
  if (!token) {
    return text;
  }

  return text.split(token).join("[redacted]");
}

interface HttpErrorBody {
  code: string;
  message: string;
  missingPages?: number[];
  pages?: number[];
}

function pageNumbers(value?: number[]): number[] | undefined {
  return Array.isArray(value) ? value.filter((n) => Number.isInteger(n) && n >= 0) : undefined;
}

function parseErrorBodyText(status: number, bodyText: string): HttpErrorBody {
  if (bodyText) {
    try {
      // SAFETY: JSON.parse output is validated field-by-field before returning.
      const json = JSON.parse(bodyText) as {
        error?: {
          code?: string;
          message?: string;
          details?: { missing?: number[]; pages?: number[] };
        };
      };

      if (json?.error?.code) {
        return {
          code: String(json.error.code),
          message: String(json.error.message || json.error.code),
          missingPages: pageNumbers(json.error.details?.missing),
          pages: pageNumbers(json.error.details?.pages),
        };
      }
    } catch {
      // Non-JSON error body
    }
  }

  return { code: `http_${status}`, message: `HTTP error ${status}` };
}

async function parseErrorBody(res: Response): Promise<HttpErrorBody> {
  try {
    const text = await res.text();

    return parseErrorBodyText(res.status, text);
  } catch {
    return { code: `http_${res.status}`, message: `HTTP error ${res.status}` };
  }
}

function mapNativeHttpError(err: unknown, token?: string): ManualApiError {
  if (err instanceof ManualApiError) {
    return err;
  }

  // SAFETY: `code` is read only after `"code" in err`, and taken as a string only after its typeof.
  const code =
    err &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";

  const rawMsg = getErrorMessage(err, "Network error");
  const safeMsg = redactToken(rawMsg, token);

  if (code === "HTTP_REDIRECT_BLOCKED" || /redirect blocked/i.test(safeMsg)) {
    return new ManualApiError({
      status: 302,
      code: "redirect_blocked",
      message: "Redirect blocked to protect device token and data",
      isNetworkError: false,
    });
  }

  if (
    code === "HTTP_SECURITY_ERROR" ||
    code === "PAYLOAD_TOO_LARGE" ||
    code === "INVALID_PNG" ||
    code === "INVALID_PDF" ||
    code === "PDF_LENGTH_MISMATCH" ||
    code === "PDF_HASH_MISMATCH" ||
    code === "FILE_ALREADY_EXISTS" ||
    code === "FILE_NOT_FOUND"
  ) {
    return new ManualApiError({
      status: code === "PAYLOAD_TOO_LARGE" ? 413 : code === "FILE_ALREADY_EXISTS" ? 409 : 400,
      code: code.toLowerCase(),
      message: safeMsg,
      isNetworkError: false,
    });
  }

  const httpMatch = /^HTTP_(\d{3})$/.exec(code);

  if (httpMatch) {
    const httpStatus = Number(httpMatch[1]);

    return new ManualApiError({
      status: httpStatus,
      code: `http_${httpStatus}`,
      message: safeMsg,
      isNetworkError: false,
    });
  }

  return new ManualApiError({
    status: 0,
    code: "network_error",
    message: safeMsg,
    isNetworkError: true,
  });
}

/** A decoded answer and its HTTP status. */
interface JsonAnswer<T> {
  readonly status: number;
  readonly data: T;
}

function parseNativeHttpJson<T>(res: NativeHttpResponse, token?: string): JsonAnswer<T> {
  if (res.status >= 300 && res.status < 400) {
    throw new ManualApiError({
      status: res.status,
      code: "redirect_blocked",
      message: "Redirect blocked to protect device token and data",
    });
  }

  if (res.status < 200 || res.status >= 300) {
    const err = parseErrorBodyText(res.status, res.body);
    throw new ManualApiError({
      status: res.status,
      ...err,
      message: redactToken(err.message, token),
    });
  }

  try {
    const data = JSON.parse(res.body) as T;

    return { status: res.status, data };
  } catch {
    throw new ManualApiError({
      status: res.status,
      code: "invalid_json",
      message: "Invalid JSON response from server",
      isNetworkError: true,
    });
  }
}

function requireReviewFromBody(
  status: number,
  data: { review?: Review } | null | undefined,
): Review {
  if (!data?.review?.id) {
    throw new ManualApiError({
      status,
      code: "invalid_json",
      message: "Incomplete review response from server",
      isNetworkError: true,
    });
  }

  return data.review;
}

export class ManualApiClient {
  private readonly nativeHttp: NativeHttpBridge | null;
  private readonly fetchImpl: FetchLike | null;
  private readonly buildMultipartFile: MultipartFileBuilder;
  private readonly timeoutMs: number;
  private readonly reviewFileTimeoutMs: number;
  private readonly originOpts: OriginOptions;

  constructor(opts: ApiClientOptions = {}) {
    this.originOpts = { allowLoopbackHttp: Boolean(opts.allowLoopbackHttp) };
    this.nativeHttp = opts.nativeHttp ?? null;

    if (this.nativeHttp) {
      this.fetchImpl = null;
    } else if (opts.fetchImpl) {
      this.fetchImpl = opts.fetchImpl;
    } else if (this.originOpts.allowLoopbackHttp) {
      // Loopback test mode only; never allowed in production (allowLoopbackHttp === false).
      this.fetchImpl = (url, init) => fetch(url, init);
    } else {
      throw new Error(
        "ManualApiClient requires the redirect-safe native transport (nativeHttp) in production.",
      );
    }

    this.buildMultipartFile = opts.buildMultipartFile ?? defaultRnFilePart;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.reviewFileTimeoutMs =
      opts.reviewFileTimeoutMs ?? Math.max(this.timeoutMs, REVIEW_FILE_TIMEOUT_MS);
  }

  get usesNativeHttp(): boolean {
    return this.nativeHttp !== null;
  }

  private async requestJson<T>(
    expectedOrigin: string,
    url: string,
    method: "GET" | "POST",
    opts: { body?: string; token?: string; timeoutMs?: number } = {},
  ): Promise<JsonAnswer<T>> {
    const reqTimeoutMs = opts.timeoutMs ?? this.timeoutMs;

    if (this.nativeHttp) {
      try {
        const res = await this.nativeHttp.requestJson(
          method,
          url,
          expectedOrigin,
          opts.token ?? null,
          opts.body ?? null,
          reqTimeoutMs,
        );

        return parseNativeHttpJson<T>(res, opts.token);
      } catch (err) {
        throw mapNativeHttpError(err, opts.token);
      }
    }

    const headers: Record<string, string> = { Accept: "application/json" };

    if (opts.token) {
      headers.Authorization = `Bearer ${opts.token}`;
    }

    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    return this.fetchJson<T>(
      url,
      opts.body === undefined ? { method, headers } : { method, headers, body: opts.body },
      opts.token,
      reqTimeoutMs,
    );
  }

  private async fetchJson<T>(
    url: string,
    init: RequestInit,
    token?: string,
    timeoutMs?: number,
  ): Promise<JsonAnswer<T>> {
    if (!this.fetchImpl) {
      throw new ManualApiError({
        status: 0,
        code: "transport_unavailable",
        message: "Test HTTP transport not configured",
      });
    }

    const effectiveTimeoutMs = timeoutMs ?? this.timeoutMs;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), effectiveTimeoutMs) : null;

    try {
      const reqInit: FetchRequestInit = {
        ...init,
        headers: { ...init.headers, "X-Manual-Plugin-Version": "0.1.0-alpha.4" },
        redirect: "manual",
        signal: controller?.signal,
      };

      const res = await this.fetchImpl(url, reqInit);

      if (res.status >= 300 && res.status < 400) {
        throw new ManualApiError({
          status: res.status,
          code: "redirect_blocked",
          message: "Redirect blocked to protect device token and data",
        });
      }

      if (!res.ok) {
        const err = await parseErrorBody(res);
        throw new ManualApiError({
          status: res.status,
          ...err,
          message: redactToken(err.message, token),
        });
      }

      const data = (await res.json()) as T;

      return { status: res.status, data };
    } catch (err) {
      if (err instanceof ManualApiError) {
        throw err;
      }

      const rawMsg = getErrorMessage(err, "Network error");
      throw new ManualApiError({
        status: 0,
        code: "network_error",
        message: redactToken(rawMsg, token),
        isNetworkError: true,
      });
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private authHeaders(auth: AuthState, extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${auth.token}`,
      ...extra,
    };
  }

  async checkHealth(rawOrigin: string): Promise<{ ok: boolean; name: string; version: string }> {
    const origin = normalizeOrigin(rawOrigin, this.originOpts);
    const url = resolvePinnedUrl(origin, "/v1/health", this.originOpts);

    const { data } = await this.requestJson<{ ok: boolean; name: string; version: string }>(
      origin,
      url,
      "GET",
    );

    return data;
  }

  async pair(rawOrigin: string, code: string, deviceName: string): Promise<AuthState> {
    const origin = normalizeOrigin(rawOrigin, this.originOpts);
    const url = resolvePinnedUrl(origin, "/v1/pair", this.originOpts);
    const trimmedCode = code.trim();
    const trimmedName = (deviceName.trim() || "Nomad").slice(0, 80);

    const { data } = await this.requestJson<{
      deviceId: string;
      token: string;
      tokenType: string;
    }>(origin, url, "POST", {
      body: JSON.stringify({ code: trimmedCode, deviceName: trimmedName }),
    });

    if (!data?.deviceId || !data?.token) {
      throw new ManualApiError({
        status: 500,
        code: "invalid_pair_response",
        message: "Incomplete pairing response",
      });
    }

    return {
      origin,
      deviceId: data.deviceId,
      token: data.token,
      deviceName: trimmedName,
      pairedAt: new Date().toISOString(),
      revoked: false,
    };
  }

  async listProjects(auth: AuthState): Promise<ProjectItem[]> {
    const url = resolvePinnedUrl(auth.origin, "/v1/device/projects", this.originOpts);

    const { data } = await this.requestJson<{ projects: ProjectItem[] }>(auth.origin, url, "GET", {
      token: auth.token,
    });

    return Array.isArray(data.projects) ? data.projects : [];
  }

  async sendPrompt(
    auth: AuthState,
    payload: {
      meta: PromptMeta;
      imagePath: string;
      pagePath?: string;
      inkPath?: string;
      inkJson?: string;
    },
  ): Promise<{ prompt: PromptRecord; replayed: boolean; status: number }> {
    const url = resolvePinnedUrl(auth.origin, "/v1/device/prompts", this.originOpts);
    const imageFileName = payload.meta.kind === "lasso" ? "lasso.png" : "page.png";

    if (this.nativeHttp) {
      try {
        const res = await this.nativeHttp.uploadPromptMultipart(
          url,
          auth.origin,
          auth.token,
          JSON.stringify(payload.meta),
          payload.imagePath,
          imageFileName,
          payload.pagePath ?? null,
          payload.inkPath ?? null,
          Math.max(this.timeoutMs, 30_000),
        );

        const parsed = parseNativeHttpJson<{ prompt: PromptRecord; replayed: boolean }>(
          res,
          auth.token,
        );

        return {
          prompt: parsed.data.prompt,
          replayed: Boolean(parsed.data.replayed),
          status: parsed.status,
        };
      } catch (err) {
        throw mapNativeHttpError(err, auth.token);
      }
    }

    const form = new FormData();
    form.append("meta", JSON.stringify(payload.meta));

    const imagePart = await this.buildMultipartFile(payload.imagePath, imageFileName);
    // SAFETY: React Native's FormData takes a file part object, which the DOM's types do not know.
    form.append("image", imagePart as never);

    if (payload.pagePath) {
      const pagePart = await this.buildMultipartFile(payload.pagePath, "context-page.png");
      // SAFETY: React Native's FormData takes a file part object, which the DOM's types do not know.
      form.append("page", pagePart as never);
    }

    if (payload.inkJson) {
      form.append("ink", payload.inkJson);
    }

    const { status, data } = await this.fetchJson<{ prompt: PromptRecord; replayed: boolean }>(
      url,
      {
        method: "POST",
        headers: this.authHeaders(auth, { Accept: "application/json" }),
        body: form,
      },
      auth.token,
    );

    return { prompt: data.prompt, replayed: Boolean(data.replayed), status };
  }

  async getPrompt(auth: AuthState, promptId: string): Promise<PromptRecord> {
    const url = resolvePinnedUrl(
      auth.origin,
      `/v1/device/prompts/${encodeURIComponent(promptId)}`,
      this.originOpts,
    );

    const { data } = await this.requestJson<{ prompt: PromptRecord }>(auth.origin, url, "GET", {
      token: auth.token,
    });

    return data.prompt;
  }

  async getSession(auth: AuthState, sessionId: string): Promise<SessionView> {
    const url = resolvePinnedUrl(
      auth.origin,
      `/v1/device/sessions/${encodeURIComponent(sessionId)}`,
      this.originOpts,
    );

    const { data } = await this.requestJson<{ session: SessionView }>(auth.origin, url, "GET", {
      token: auth.token,
    });

    return data.session;
  }

  async listDocuments(auth: AuthState, sessionId?: string): Promise<DocumentSummary[]> {
    const query =
      "?kinds=plan,pdf" + (sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : "");

    const url = resolvePinnedUrl(auth.origin, `/v1/device/documents${query}`, this.originOpts);

    const { data } = await this.requestJson<{ documents: DocumentSummary[] }>(
      auth.origin,
      url,
      "GET",
      { token: auth.token },
    );

    return Array.isArray(data.documents) ? data.documents : [];
  }

  async getDocument(auth: AuthState, documentId: string): Promise<DocumentDetail> {
    const url = resolvePinnedUrl(
      auth.origin,
      `/v1/device/documents/${encodeURIComponent(documentId)}`,
      this.originOpts,
    );

    const { data } = await this.requestJson<{ document: DocumentDetail }>(auth.origin, url, "GET", {
      token: auth.token,
    });

    return data.document;
  }

  async getRevision(
    auth: AuthState,
    documentId: string,
    revision: number | "latest",
  ): Promise<RevisionView> {
    const revToken = revision === "latest" ? "latest" : String(revision);

    const url = resolvePinnedUrl(
      auth.origin,
      `/v1/device/documents/${encodeURIComponent(documentId)}/revisions/${revToken}`,
      this.originOpts,
    );

    const { data } = await this.requestJson<{ revision: RevisionView }>(auth.origin, url, "GET", {
      token: auth.token,
    });

    return data.revision;
  }

  async downloadSectionPng(
    auth: AuthState,
    relativePngPath: string,
    storage: NativeStorageBridge,
    privateRoot: string,
    destRelPath: string,
  ): Promise<DownloadedPngResult> {
    const url = resolvePinnedUrl(auth.origin, relativePngPath, this.originOpts);

    return storage.downloadPngToPrivate(url, auth.token, auth.origin, privateRoot, destRelPath);
  }

  async getReviewFile(
    auth: AuthState,
    documentId: string,
    revision: number | "latest",
    opts: { refresh?: boolean } = {},
  ): Promise<ReviewFile> {
    const revToken = revision === "latest" ? "latest" : String(revision);
    const query = opts.refresh ? "?refresh=1" : "";

    const url = resolvePinnedUrl(
      auth.origin,
      `/v1/device/documents/${encodeURIComponent(documentId)}/revisions/${revToken}/review${query}`,
      this.originOpts,
    );

    const { data } = await this.requestJson<{ reviewFile: ReviewFile }>(auth.origin, url, "GET", {
      token: auth.token,
      timeoutMs: this.reviewFileTimeoutMs,
    });

    const file = data.reviewFile;
    const prefix = `/v1/device/documents/${encodeURIComponent(documentId)}/revisions/${file.revision}/`;

    if (
      file.documentId !== documentId ||
      !Number.isSafeInteger(file.revision) ||
      file.revision < 1 ||
      (revision !== "latest" && file.revision !== revision) ||
      (file.pdf !== prefix + "review.pdf" && file.pdf !== prefix + "original.pdf")
    ) {
      throw new Error("The server returned a different document or version.");
    }

    return file;
  }

  async lookupReviewFileByHash(auth: AuthState, sha256: string): Promise<ReviewFile | null> {
    const url = resolvePinnedUrl(
      auth.origin,
      `/v1/device/review-files/${encodeURIComponent(sha256)}`,
      this.originOpts,
    );

    try {
      const { data } = await this.requestJson<{ reviewFile: ReviewFile }>(auth.origin, url, "GET", {
        token: auth.token,
      });

      return data.reviewFile;
    } catch (err) {
      if (isErrorValue(err) && isManualApiError(err) && err.status === 404) {
        return null;
      }

      throw err;
    }
  }

  async downloadReviewPdf(
    auth: AuthState,
    params: {
      relativePdfPath: string;
      expectedSha256: string;
      expectedByteLength: number;
      storage: NativeStorageBridge;
      externalRoot: string;
      relPath: string;
    },
  ): Promise<DownloadedPdfResult> {
    const url = resolvePinnedUrl(auth.origin, params.relativePdfPath, this.originOpts);

    try {
      return await params.storage.downloadPdfToPublic({
        url,
        bearerToken: auth.token,
        expectedOrigin: auth.origin,
        expectedSha256: params.expectedSha256,
        expectedByteLength: params.expectedByteLength,
        externalRoot: params.externalRoot,
        relPath: params.relPath,
        timeoutMs: Math.max(this.timeoutMs, 60_000),
      });
    } catch (err) {
      throw mapNativeHttpError(err, auth.token);
    }
  }

  async createReview(
    auth: AuthState,
    request: CreateReviewRequest,
  ): Promise<{ review: Review; status: number; replayed: boolean }> {
    const url = resolvePinnedUrl(auth.origin, "/v1/device/reviews", this.originOpts);

    const { status, data } = await this.requestJson<{ review?: Review }>(auth.origin, url, "POST", {
      token: auth.token,
      body: JSON.stringify(request),
    });

    return { review: requireReviewFromBody(status, data), status, replayed: status === 200 };
  }

  async uploadReviewPage(
    auth: AuthState,
    reviewId: string,
    page: number,
    payload: {
      meta: ReviewPageUploadMeta;
      imagePath: string;
      inkPath?: string;
      inkJson?: string;
    },
  ): Promise<{ review: Review; status: number; replayed: boolean }> {
    const url = resolvePinnedUrl(
      auth.origin,
      `/v1/device/reviews/${encodeURIComponent(reviewId)}/pages/${page}`,
      this.originOpts,
    );

    if (this.nativeHttp) {
      try {
        const res = await this.nativeHttp.uploadPromptMultipart(
          url,
          auth.origin,
          auth.token,
          JSON.stringify(payload.meta),
          payload.imagePath,
          "page.png",
          null,
          payload.inkPath ?? null,
          Math.max(this.timeoutMs, 30_000),
        );

        const parsed = parseNativeHttpJson<{ review?: Review }>(res, auth.token);

        return {
          review: requireReviewFromBody(parsed.status, parsed.data),
          status: parsed.status,
          replayed: parsed.status === 200,
        };
      } catch (err) {
        throw mapNativeHttpError(err, auth.token);
      }
    }

    const form = new FormData();
    form.append("meta", JSON.stringify(payload.meta));
    const imagePart = await this.buildMultipartFile(payload.imagePath, "page.png");
    // SAFETY: React Native / Node FormData accepts File or RN multipart descriptor from buildMultipartFile.
    form.append("image", imagePart as never);

    if (payload.inkJson) {
      form.append("ink", payload.inkJson);
    }

    const { status, data } = await this.fetchJson<{ review?: Review }>(
      url,
      {
        method: "POST",
        headers: this.authHeaders(auth, { Accept: "application/json" }),
        body: form,
      },
      auth.token,
    );

    return { review: requireReviewFromBody(status, data), status, replayed: status === 200 };
  }

  async submitReview(
    auth: AuthState,
    reviewId: string,
  ): Promise<{ review: Review; replayed: boolean; status: number }> {
    const url = resolvePinnedUrl(
      auth.origin,
      `/v1/device/reviews/${encodeURIComponent(reviewId)}/submit`,
      this.originOpts,
    );

    const { status, data } = await this.requestJson<{ review?: Review; replayed?: boolean }>(
      auth.origin,
      url,
      "POST",
      { token: auth.token },
    );

    return {
      review: requireReviewFromBody(status, data),
      replayed: Boolean(data?.replayed),
      status,
    };
  }

  async getReview(auth: AuthState, reviewId: string): Promise<Review> {
    const url = resolvePinnedUrl(
      auth.origin,
      `/v1/device/reviews/${encodeURIComponent(reviewId)}`,
      this.originOpts,
    );

    const { status, data } = await this.requestJson<{ review?: Review }>(auth.origin, url, "GET", {
      token: auth.token,
    });

    return requireReviewFromBody(status, data);
  }

  async listReviews(auth: AuthState, documentId: string): Promise<Review[]> {
    const url = resolvePinnedUrl(
      auth.origin,
      `/v1/device/reviews?documentId=${encodeURIComponent(documentId)}`,
      this.originOpts,
    );

    const { data } = await this.requestJson<{ reviews: Review[] }>(auth.origin, url, "GET", {
      token: auth.token,
    });

    return Array.isArray(data.reviews) ? data.reviews : [];
  }
}
