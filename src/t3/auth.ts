import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import {
  auth,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

/**
 * OAuth for Manual's T3 MCP client. T3 Code (apps/server/src/auth/McpOAuth.ts)
 * offers RFC 9728 / RFC 8414 discovery, dynamic client registration, PKCE S256
 * public clients and `authorization_code` tokens (30 days, no refresh token).
 * The flow is the official SDK's `auth()`; this module adds the loopback
 * callback (state, `iss`, timeout), and stores the result in one 0600 file
 * bound to the configured endpoint. Nothing here opens a browser.
 */

const T3_SCOPES = ["orchestration:read", "orchestration:operate"] as const;

export const OPERATE_SCOPE = "orchestration:operate";

interface CredentialFile {
  readonly version: 1;
  /** The MCP endpoint these credentials were issued for. Any other endpoint ignores them. */
  readonly endpoint: string;
  readonly client: OAuthClientInformationMixed;
  readonly tokens: OAuthTokens;
  readonly discovery: OAuthDiscoveryState | null;
  /** Epoch ms; null when the server sent no `expires_in`. */
  readonly expiresAt: number | null;
  readonly obtainedAt: number;
}

export interface T3Credential {
  readonly accessToken: string;
  /**
   * Receipt namespace: T3 keys a clientRequestId by the OAuth session that sent
   * it (`client:<sessionId>`). One access token is one session, so a new token
   * (new login, or a refresh) is a new namespace in which earlier keys are unknown.
   */
  readonly namespace: string;
  /** Granted scopes, or null when the token response named none. */
  readonly scopes: readonly string[] | null;
  readonly expiresAt: number | null;
}

/** No usable credential: an operator has to run `manual t3-login`. Never retried by itself. */
export class T3AuthRequired extends Error {
  constructor(message: string) {
    super(message);
    this.name = "T3AuthRequired";
  }
}

const namespaceOf = (endpoint: string, token: string) =>
  `t3:${createHash("sha256").update(`${endpoint}\n${token}`).digest("hex").slice(0, 32)}`;

const parseScopes = (scope: string | undefined): readonly string[] | null =>
  scope === undefined ? null : scope.split(" ").filter((s) => s.length > 0);

const readFile = (file: string): CredentialFile | null => {
  if (!existsSync(file)) return null;
  const mode = statSync(file).mode & 0o777;

  if ((mode & 0o077) !== 0) {
    throw new T3AuthRequired(
      `${file} is readable by other users (mode ${mode.toString(8)}); refusing to use it. Run \`manual t3-login\` again.`,
    );
  }

  const parsed = JSON.parse(readFileSync(file, "utf8")) as CredentialFile;

  if (parsed?.version !== 1 || typeof parsed.tokens?.access_token !== "string") return null;

  return parsed;
};

/** Atomic write, mode 0600 from creation (never briefly wider), directory 0700. */
const writeFile = (file: string, data: CredentialFile) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;

  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw e;
  }
};

const expiresAtOf = (tokens: OAuthTokens, now: number) =>
  typeof tokens.expires_in === "number" ? now + tokens.expires_in * 1000 : null;

const toCredential = (endpoint: string, f: CredentialFile): T3Credential => ({
  accessToken: f.tokens.access_token,
  namespace: namespaceOf(endpoint, f.tokens.access_token),
  scopes: parseScopes(f.tokens.scope),
  expiresAt: f.expiresAt,
});

/** Refresh this long before expiry, so a write never starts with a token about to lapse. */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * The credential the next T3 call uses. Re-read on every call, so a
 * `manual t3-login` in another process takes effect without a restart. An
 * expired token is refreshed through the SDK when the server issued a refresh
 * token; T3 issues none, so expiry means a new login.
 */
export const loadT3Credential = async (
  endpoint: string,
  file: string,
  fetchFn?: typeof fetch,
): Promise<T3Credential> => {
  const f = readFile(file);

  if (!f) throw new T3AuthRequired("Not signed in to T3: run `manual t3-login`.");

  if (f.endpoint !== endpoint) {
    throw new T3AuthRequired(
      `The saved T3 sign-in is for ${f.endpoint}, not ${endpoint}: run \`manual t3-login\`.`,
    );
  }

  if (f.expiresAt === null || f.expiresAt - EXPIRY_MARGIN_MS > Date.now())
    return toCredential(endpoint, f);

  if (!f.tokens.refresh_token)
    throw new T3AuthRequired("The T3 sign-in expired: run `manual t3-login`.");
  let saved: CredentialFile | null = null;

  const provider: OAuthClientProvider = {
    // A refresh must never fall through to an interactive flow.
    get redirectUrl() {
      return "http://127.0.0.1/manual-refresh-only";
    },
    get clientMetadata() {
      return { redirect_uris: ["http://127.0.0.1/manual-refresh-only"] };
    },
    clientInformation: () => f.client,
    saveClientInformation: () => {},
    tokens: () => f.tokens,
    saveTokens: (tokens) => {
      const now = Date.now();
      saved = {
        ...f,
        tokens: { refresh_token: f.tokens.refresh_token, ...tokens },
        expiresAt: expiresAtOf(tokens, now),
        obtainedAt: now,
      };
    },
    discoveryState: () => f.discovery ?? undefined,
    saveDiscoveryState: () => {},
    redirectToAuthorization: () => {
      throw new T3AuthRequired(
        "The T3 sign-in expired and could not be refreshed: run `manual t3-login`.",
      );
    },
    saveCodeVerifier: () => {},
    codeVerifier: () => {
      throw new T3AuthRequired("No sign-in in progress.");
    },
  };

  try {
    await auth(provider, { serverUrl: endpoint, ...(fetchFn ? { fetchFn } : {}) });
  } catch (e) {
    if (e instanceof T3AuthRequired) throw e;
    throw new T3AuthRequired(
      `Refreshing the T3 sign-in failed (${e instanceof Error ? e.message : String(e)}): run \`manual t3-login\`.`,
    );
  }

  if (!saved)
    throw new T3AuthRequired("Refreshing the T3 sign-in returned no token: run `manual t3-login`.");
  writeFile(file, saved);

  return toCredential(endpoint, saved);
};

export interface LoginOptions {
  readonly endpoint: string;
  readonly file: string;
  /** How long to wait for the browser to come back to the loopback callback. */
  readonly timeoutMs: number;
  /** Shows the authorization URL to the operator. Manual never opens a browser itself. */
  readonly onAuthorizationUrl: (url: URL, callback: string) => void | Promise<void>;
  readonly clientName?: string;
  readonly fetchFn?: typeof fetch;
}

export interface LoginResult {
  readonly scopes: readonly string[] | null;
  readonly expiresAt: number | null;
  readonly canWrite: boolean;
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);

  return x.length === y.length && timingSafeEqual(x, y);
};

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;margin:3rem"><h1>${title}</h1><p>${body}</p></body>`;

const sameIssuer = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/**
 * Waits for exactly one valid redirect on the loopback listener: right path,
 * the `state` this login generated (CSRF), and, when the server sends one, the
 * expected `iss` (RFC 9207). Anything else is answered 400 and ignored.
 */
const waitForCallback = (
  server: Server,
  path: string,
  state: string,
  issuer: () => string | undefined,
  timeoutMs: number,
) =>
  new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `No sign-in arrived within ${Math.round(timeoutMs / 1000)} s; run \`manual t3-login\` again.`,
          ),
        ),
      timeoutMs,
    );

    server.once("close", () => {
      clearTimeout(timer);
      reject(new Error("The sign-in was abandoned."));
    });
    server.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      const reply = (status: number, title: string, body: string) => {
        res.writeHead(status, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(page(title, body));
      };

      if (req.method !== "GET" || url.pathname !== path) return reply(404, "Not found", "");
      const got = url.searchParams.get("state");

      if (!got || !safeEqual(got, state))
        return reply(
          400,
          "Sign-in rejected",
          "This response does not belong to the sign-in Manual started.",
        );
      const iss = url.searchParams.get("iss");
      const expected = issuer();

      if (iss !== null && expected !== undefined && !sameIssuer(iss, expected)) {
        return reply(
          400,
          "Sign-in rejected",
          "The response came from an unexpected authorization server.",
        );
      }

      clearTimeout(timer);
      const error = url.searchParams.get("error");

      if (error) {
        reply(400, "Sign-in not completed", "T3 did not approve Manual. You can close this tab.");

        return reject(new Error(`T3 refused the sign-in: ${error}`));
      }

      const code = url.searchParams.get("code");

      if (!code) {
        reply(400, "Sign-in not completed", "The response carried no authorization code.");

        return reject(new Error("The sign-in response carried no authorization code."));
      }

      reply(200, "Manual is signed in to T3", "You can close this tab.");
      resolve(code);
    });
  });

/**
 * `manual t3-login`: dynamic registration, PKCE authorization with a fresh
 * `state`, loopback callback on 127.0.0.1 (random port; T3 matches loopback
 * redirects without the port), code exchange, then the 0600 credential file.
 */
export const loginT3 = async (opts: LoginOptions): Promise<LoginResult> => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  const callbackPath = `/callback/${randomBytes(8).toString("hex")}`;
  const redirectUrl = `http://127.0.0.1:${port}${callbackPath}`;
  const state = randomBytes(32).toString("base64url");
  let client: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier: string | undefined;
  let discovery: OAuthDiscoveryState | undefined;
  let authorizationUrl: URL | undefined;

  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return redirectUrl;
    },
    get clientMetadata() {
      return {
        client_name: opts.clientName ?? "Manual (Supernote bridge)",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: T3_SCOPES.join(" "),
      };
    },
    state: () => state,
    clientInformation: () => client,
    saveClientInformation: (c) => {
      client = c;
    },
    // A login always asks again: it never reuses or refreshes older tokens.
    tokens: () => undefined,
    saveTokens: (t) => {
      tokens = t;
    },
    discoveryState: () => discovery,
    saveDiscoveryState: (d) => {
      discovery = d;
    },
    redirectToAuthorization: (url) => {
      authorizationUrl = url;
    },
    saveCodeVerifier: (v) => {
      verifier = v;
    },
    codeVerifier: () => {
      if (!verifier) throw new Error("No PKCE verifier");

      return verifier;
    },
  };

  const common = { serverUrl: opts.endpoint, ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}) };

  try {
    const started = await auth(provider, { ...common, scope: T3_SCOPES.join(" ") });

    if (started !== "REDIRECT" || !authorizationUrl)
      throw new Error("T3 did not start an authorization flow.");
    const target = authorizationUrl as URL;
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);

    if (!(target.protocol === "https:" || (target.protocol === "http:" && loopback))) {
      throw new Error(
        `Refusing a sign-in page at ${target.origin}: it must be https, or http on localhost.`,
      );
    }

    const code = waitForCallback(
      server,
      callbackPath,
      state,
      () => discovery?.authorizationServerUrl,
      opts.timeoutMs,
    );

    code.catch(() => {}); // awaited below; a failure before that must not surface as unhandled
    await opts.onAuthorizationUrl(target, redirectUrl);
    await auth(provider, { ...common, authorizationCode: await code });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  if (!tokens || !client) throw new Error("T3 returned no token.");
  const now = Date.now();

  const file: CredentialFile = {
    version: 1,
    endpoint: opts.endpoint,
    client,
    tokens,
    discovery: discovery ?? null,
    expiresAt: expiresAtOf(tokens, now),
    obtainedAt: now,
  };

  writeFile(opts.file, file);
  const scopes = parseScopes(tokens.scope);

  return {
    scopes,
    expiresAt: file.expiresAt,
    canWrite: scopes === null || scopes.includes(OPERATE_SCOPE),
  };
};
