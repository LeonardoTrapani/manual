import type {
  AuthState,
  DocumentDetail,
  DocumentSummary,
  DownloadedPngResult,
  NativeHttpBridge,
  NativeHttpResponse,
  NativeStorageBridge,
  ProjectItem,
  PromptMeta,
  PromptRecord,
  RevisionView,
  SessionView,
} from "./types";
import { normalizeOrigin, resolvePinnedUrl, type OriginOptions } from "./origin";

export class ManualApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly isNetworkError: boolean;
  readonly isAuthRevoked: boolean;
  readonly isRetryable: boolean;

  constructor(params: { status: number; code: string; message: string; isNetworkError?: boolean }) {
    super(params.message);
    this.name = "ManualApiError";
    this.status = params.status;
    this.code = params.code;
    this.isNetworkError = Boolean(params.isNetworkError);
    this.isAuthRevoked = params.status === 401;
    this.isRetryable =
      this.isNetworkError || params.status === 429 || params.status >= 500 || params.status === 408;
  }
}

export type FetchRequestInit = RequestInit & { redirect?: "follow" | "error" | "manual" };

export type FetchLike = (input: string, init?: FetchRequestInit) => Promise<Response>;

export type MultipartFileBuilder = (
  filePath: string,
  fileName: string,
) => Promise<unknown> | unknown;

export interface ApiClientOptions extends OriginOptions {
  /** Native redirect-blocked HTTPS bridge (required in production Android builds). */
  nativeHttp?: NativeHttpBridge;
  /** Test-only fetch adapter (Node loopback / unit tests). */
  fetchImpl?: FetchLike;
  buildMultipartFile?: MultipartFileBuilder;
  timeoutMs?: number;
}

function defaultRnFilePart(filePath: string, fileName: string): unknown {
  const uri = filePath.startsWith("file://") ? filePath : `file://${filePath}`;

  return { uri, type: "image/png", name: fileName };
}

function redactToken(text: string, token?: string): string {
  if (!token) {
    return text;
  }

  return text.split(token).join("[redacted]");
}

function parseErrorBodyText(status: number, bodyText: string): { code: string; message: string } {
  if (bodyText) {
    try {
      const json = JSON.parse(bodyText) as { error?: { code?: string; message?: string } };

      if (json?.error?.code) {
        return {
          code: String(json.error.code),
          message: String(json.error.message || json.error.code),
        };
      }
    } catch {
      // Non-JSON error body
    }
  }

  return { code: `http_${status}`, message: `Errore HTTP ${status}` };
}

async function parseErrorBody(res: Response): Promise<{ code: string; message: string }> {
  try {
    const text = await res.text();

    return parseErrorBodyText(res.status, text);
  } catch {
    return { code: `http_${res.status}`, message: `Errore HTTP ${res.status}` };
  }
}

function mapNativeHttpError(err: unknown, token?: string): ManualApiError {
  if (err instanceof ManualApiError) {
    return err;
  }

  const code =
    err &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";

  const rawMsg = err instanceof Error ? err.message : "Errore di rete";
  const safeMsg = redactToken(rawMsg, token);

  if (code === "HTTP_REDIRECT_BLOCKED" || /redirect blocked/i.test(safeMsg)) {
    return new ManualApiError({
      status: 302,
      code: "redirect_blocked",
      message: "Redirect bloccato per proteggere il token e i dati del dispositivo",
      isNetworkError: false,
    });
  }

  if (
    code === "HTTP_SECURITY_ERROR" ||
    code === "PAYLOAD_TOO_LARGE" ||
    code === "INVALID_PNG" ||
    code === "FILE_NOT_FOUND"
  ) {
    return new ManualApiError({
      status: code === "PAYLOAD_TOO_LARGE" ? 413 : 400,
      code: code.toLowerCase(),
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

function parseNativeHttpJson<T>(
  res: NativeHttpResponse,
  token?: string,
): { status: number; data: T } {
  if (res.status >= 300 && res.status < 400) {
    throw new ManualApiError({
      status: res.status,
      code: "redirect_blocked",
      message: "Redirect bloccato per proteggere il token e i dati del dispositivo",
    });
  }

  if (res.status < 200 || res.status >= 300) {
    const err = parseErrorBodyText(res.status, res.body);
    throw new ManualApiError({
      status: res.status,
      code: err.code,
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
      message: "Risposta JSON non valida dal server",
    });
  }
}

export class ManualApiClient {
  private readonly nativeHttp: NativeHttpBridge | null;
  private readonly fetchImpl: FetchLike | null;
  private readonly buildMultipartFile: MultipartFileBuilder;
  private readonly timeoutMs: number;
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
        "ManualApiClient richiede il trasporto nativo redirect-safe (nativeHttp) in produzione.",
      );
    }

    this.buildMultipartFile = opts.buildMultipartFile ?? defaultRnFilePart;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  get usesNativeHttp(): boolean {
    return this.nativeHttp !== null;
  }

  private async requestJson<T>(
    expectedOrigin: string,
    url: string,
    method: "GET" | "POST",
    opts: { body?: string; token?: string } = {},
  ): Promise<{ status: number; data: T }> {
    if (this.nativeHttp) {
      try {
        const res = await this.nativeHttp.requestJson(
          method,
          url,
          expectedOrigin,
          opts.token ?? null,
          opts.body ?? null,
          this.timeoutMs,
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
      {
        method,
        headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
      },
      opts.token,
    );
  }

  private async fetchJson<T>(
    url: string,
    init: RequestInit,
    token?: string,
  ): Promise<{ status: number; data: T }> {
    if (!this.fetchImpl) {
      throw new ManualApiError({
        status: 0,
        code: "transport_unavailable",
        message: "Trasporto HTTP di test non configurato",
      });
    }

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;

    try {
      const reqInit: FetchRequestInit = {
        ...init,
        redirect: "manual",
        signal: controller?.signal,
      };

      const res = await this.fetchImpl(url, reqInit);

      if (res.status >= 300 && res.status < 400) {
        throw new ManualApiError({
          status: res.status,
          code: "redirect_blocked",
          message: "Redirect bloccato per proteggere il token e i dati del dispositivo",
        });
      }

      if (!res.ok) {
        const err = await parseErrorBody(res);
        throw new ManualApiError({
          status: res.status,
          code: err.code,
          message: redactToken(err.message, token),
        });
      }

      const data = (await res.json()) as T;

      return { status: res.status, data };
    } catch (err) {
      if (err instanceof ManualApiError) {
        throw err;
      }

      const rawMsg = err instanceof Error ? err.message : "Errore di rete";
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
        message: "Risposta di associazione incompleta",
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
    form.append("image", imagePart as never);

    if (payload.pagePath) {
      const pagePart = await this.buildMultipartFile(payload.pagePath, "context-page.png");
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
    const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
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
}
