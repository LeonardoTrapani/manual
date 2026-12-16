// Workspace identity & OAuth 2.1 authority inside one Space Durable Object.
// Only SHA-256 digests of codes, tokens, sessions and recovery keys are stored.

import { DateTime, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import { Mac } from "effect/crypto";
import type { Db, SqlNull } from "manual/src/core/db.ts";
import { AppError } from "manual/src/core/errors.ts";
import { newId, newToken, randomBase64Url, sha256 } from "manual/src/core/ids.ts";

import {
  decodeClientId,
  OAUTH_SCOPE,
  redirectUriMatches,
  validateScope,
  verifyPkceS256,
} from "../oauth/client.ts";
import type { VerifiedPasskeyRegistration } from "./webauthn.ts";

const AUTH_CODE_TTL_MS = 60_000;

const ACCESS_TOKEN_TTL_SECONDS = 3600;

const ACCESS_TOKEN_TTL_MS = ACCESS_TOKEN_TTL_SECONDS * 1000;

const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;

export const SESSION_TTL_SECONDS = 15 * 60;

const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;

const RECOVERY_CHALLENGE_TTL_MS = 5 * 60_000;

const RECOVERY_WINDOW_MS = 15 * 60_000;

const RECOVERY_MAX_FAILURES = 5;

const TransportsSchema = Schema.String.pipe(Schema.Array, Schema.fromJsonString);

const encodeTransports = (transports: ReadonlyArray<string>) =>
  Option.getOrElse(Schema.encodeOption(TransportsSchema)(transports), () => "[]");

const utf8 = (value: string) => new TextEncoder().encode(value);

const iso = (ms: number | SqlNull): string | SqlNull =>
  ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ms));

export interface WorkspaceGrantSummary {
  readonly id: string;
  readonly clientName: string;
  readonly scope: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | SqlNull;
}

export interface SessionInfo {
  readonly label: string;
  readonly passkeyCount: number;
  readonly grants: ReadonlyArray<WorkspaceGrantSummary>;
}

interface StoredPasskeyRow {
  readonly id: string;
  readonly credential_id: string;
  readonly public_key: Uint8Array;
  readonly counter: number;
  readonly transports: string;
}

interface RecoveryRow {
  readonly key_hash: string;
  readonly failed_attempts: number;
  readonly window_started_at: number;
  readonly locked_until: number;
}

interface OAuthCodeRow {
  readonly client_id: string;
  readonly client_name: string;
  readonly redirect_uri: string;
  readonly code_challenge: string;
  readonly scope: string;
  readonly resource: string;
  readonly expires_at: number;
  readonly used_at: number | SqlNull;
  readonly grant_id: string | SqlNull;
}

interface OAuthRefreshRow {
  readonly grant_id: string;
  readonly expires_at: number;
  readonly rotated_at: number | SqlNull;
  readonly client_id: string;
  readonly scope: string;
  readonly resource: string;
  readonly revoked_at: number | SqlNull;
}

const oauthError = (code: string, message: string) => new AppError({ status: 400, code, message });

const invalidRecovery = () =>
  new AppError({ status: 401, code: "invalid_recovery_key", message: "Recovery key is invalid" });

const recoveryLocked = () =>
  new AppError({
    status: 429,
    code: "recovery_locked",
    message: "Too many failed recovery attempts. Try again later.",
  });

const createBrowserSession = (db: Db, now: number): string => {
  const session = newToken("ses");

  db.run("DELETE FROM browser_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL", now);
  db.run(
    "INSERT INTO browser_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)",
    sha256(session),
    now,
    now + SESSION_TTL_MS,
  );

  return session;
};

/** Stores the workspace's first passkey, one-time recovery key digest, and initial browser session. */
export const storeInitialIdentity = (
  db: Db,
  now: number,
  passkey: VerifiedPasskeyRegistration,
): { readonly recoveryKey: string; readonly session: string } =>
  db.tx(() => {
    const recoveryKey = newToken("rec");

    db.run(
      `INSERT INTO passkeys
         (id, credential_id, public_key, counter, transports, device_type, backed_up, label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId("pky"),
      passkey.credentialId,
      passkey.publicKey,
      passkey.counter,
      encodeTransports(passkey.transports),
      passkey.deviceType,
      passkey.backedUp ? 1 : 0,
      "Passkey",
      now,
    );

    db.run(
      `INSERT OR REPLACE INTO recovery_keys
         (one, key_hash, created_at, rotated_at, failed_attempts, window_started_at, locked_until)
       VALUES (1, ?, ?, NULL, 0, 0, 0)`,
      sha256(recoveryKey),
      now,
    );

    const session = createBrowserSession(db, now);

    return { recoveryKey, session };
  });

export const findPasskeyByCredentialId = (
  db: Db,
  credentialId: string,
): Option.Option<{
  readonly rowId: string;
  readonly id: string;
  readonly publicKey: Uint8Array;
  readonly counter: number;
  readonly transports: ReadonlyArray<string>;
}> => {
  const row = db.get<StoredPasskeyRow>(
    "SELECT id, credential_id, public_key, counter, transports FROM passkeys WHERE credential_id = ?",
    credentialId,
  );

  if (row === undefined) return Option.none();

  const transports = Option.getOrElse(
    Schema.decodeOption(TransportsSchema)(row.transports),
    (): ReadonlyArray<string> => [],
  );

  return Option.some({
    rowId: row.id,
    id: row.credential_id,
    publicKey: row.public_key,
    counter: row.counter,
    transports,
  });
};

export const recordPasskeySignIn = (
  db: Db,
  now: number,
  rowId: string,
  newCounter: number,
): { readonly session: string } =>
  db.tx(() => {
    db.run(
      "UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?",
      newCounter,
      now,
      rowId,
    );

    return { session: createBrowserSession(db, now) };
  });

/**
 * Checks the recovery key against its stored digest and persists failed-attempt rate limiting in
 * its own committed transaction so a rejected attempt never rolls back its failure count.
 */
const checkRecoveryKey = (db: Db, now: number, recoveryKey: string): Option.Option<AppError> =>
  db.tx(() => {
    const row = db.get<RecoveryRow>(
      "SELECT key_hash, failed_attempts, window_started_at, locked_until FROM recovery_keys WHERE one = 1",
    );

    if (row === undefined) return Option.some(invalidRecovery());

    if (row.locked_until > now) return Option.some(recoveryLocked());

    const matches = Mac.timingSafeEqual(utf8(sha256(recoveryKey)), utf8(row.key_hash));

    if (matches) return Option.none();

    const sameWindow =
      row.window_started_at > 0 && now - row.window_started_at < RECOVERY_WINDOW_MS;

    const attempts = sameWindow ? row.failed_attempts + 1 : 1;
    const windowStart = sameWindow ? row.window_started_at : now;
    const lockedUntil = attempts >= RECOVERY_MAX_FAILURES ? now + RECOVERY_WINDOW_MS : 0;

    db.run(
      `UPDATE recovery_keys
          SET failed_attempts = ?, window_started_at = ?, locked_until = ?
        WHERE one = 1`,
      attempts,
      windowStart,
      lockedUntil,
    );

    return Option.some(lockedUntil > 0 ? recoveryLocked() : invalidRecovery());
  });

const activeCounts = (db: Db) => {
  const passkeys = db.get<{ count: number }>("SELECT count(*) AS count FROM passkeys");

  const grants = db.get<{ count: number }>(
    "SELECT count(*) AS count FROM oauth_grants WHERE revoked_at IS NULL",
  );

  return {
    existingPasskeys: Number(passkeys?.count ?? 0),
    activeGrants: Number(grants?.count ?? 0),
  };
};

/** Verifies the recovery key (rate-limited) and mints a single-use challenge to add a passkey. */
export const startRecoveryChallenge = (
  db: Db,
  now: number,
  recoveryKey: string,
): {
  readonly challengeId: string;
  readonly challenge: string;
  readonly excludeCredentialIds: ReadonlyArray<string>;
  readonly existingPasskeys: number;
  readonly activeGrants: number;
} => {
  const rejected = checkRecoveryKey(db, now, recoveryKey);

  if (Option.isSome(rejected)) throw rejected.value;

  return db.tx(() => {
    const challengeId = newId("chg");
    const challenge = randomBase64Url(32);

    db.run("DELETE FROM passkey_challenges WHERE expires_at <= ? OR used_at IS NOT NULL", now);
    db.run(
      `INSERT INTO passkey_challenges (id, kind, challenge, expires_at, created_at)
       VALUES (?, 'recover', ?, ?, ?)`,
      challengeId,
      challenge,
      now + RECOVERY_CHALLENGE_TTL_MS,
      now,
    );

    const existing = db.all<{ credential_id: string }>("SELECT credential_id FROM passkeys");
    const counts = activeCounts(db);

    return {
      challengeId,
      challenge,
      excludeCredentialIds: Arr.map(existing, (item) => item.credential_id),
      ...counts,
    };
  });
};

/** Atomically consumes the single-use recovery challenge after verifying the recovery key. */
export const consumeRecoveryChallenge = (
  db: Db,
  now: number,
  challengeId: string,
  recoveryKey: string,
): string => {
  const rejected = checkRecoveryKey(db, now, recoveryKey);

  if (Option.isSome(rejected)) throw rejected.value;

  return db.tx(() => {
    const row = db.get<{ challenge: string }>(
      `SELECT challenge FROM passkey_challenges
        WHERE id = ? AND kind = 'recover' AND used_at IS NULL AND expires_at > ?`,
      challengeId,
      now,
    );

    if (row === undefined) {
      throw new AppError({
        status: 400,
        code: "invalid_challenge",
        message: "Recovery passkey challenge is invalid, used or expired",
      });
    }

    db.run("UPDATE passkey_challenges SET used_at = ? WHERE id = ?", now, challengeId);

    return row.challenge;
  });
};

/**
 * Adds the newly verified passkey and rotates the recovery key in one transaction.
 * Does NOT revoke any existing passkeys or OAuth grants.
 */
export const finalizeRecoveryPasskey = (
  db: Db,
  now: number,
  recoveryKey: string,
  passkey: VerifiedPasskeyRegistration,
): {
  readonly recoveryKey: string;
  readonly session: string;
  readonly existingPasskeys: number;
  readonly activeGrants: number;
} => {
  const rejected = checkRecoveryKey(db, now, recoveryKey);

  if (Option.isSome(rejected)) throw rejected.value;

  return db.tx(() => {
    const duplicate = db.get<{ id: string }>(
      "SELECT id FROM passkeys WHERE credential_id = ?",
      passkey.credentialId,
    );

    if (duplicate !== undefined) {
      throw new AppError({
        status: 409,
        code: "passkey_exists",
        message: "That passkey is already registered for this workspace",
      });
    }

    const before = activeCounts(db);
    const nextRecoveryKey = newToken("rec");

    db.run(
      `INSERT INTO passkeys
         (id, credential_id, public_key, counter, transports, device_type, backed_up, label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId("pky"),
      passkey.credentialId,
      passkey.publicKey,
      passkey.counter,
      encodeTransports(passkey.transports),
      passkey.deviceType,
      passkey.backedUp ? 1 : 0,
      `Passkey ${before.existingPasskeys + 1}`,
      now,
    );

    db.run(
      `UPDATE recovery_keys
          SET key_hash = ?, rotated_at = ?, failed_attempts = 0, window_started_at = 0, locked_until = 0
        WHERE one = 1`,
      sha256(nextRecoveryKey),
      now,
    );

    const session = createBrowserSession(db, now);

    return {
      recoveryKey: nextRecoveryKey,
      session,
      existingPasskeys: before.existingPasskeys,
      activeGrants: before.activeGrants,
    };
  });
};

const isSessionActive = (db: Db, now: number, sessionSecret: string): boolean => {
  const row = db.get<{ token_hash: string }>(
    `SELECT token_hash FROM browser_sessions
      WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
    sha256(sessionSecret),
    now,
  );

  return row !== undefined;
};

export const readSessionInfo = (
  db: Db,
  now: number,
  sessionSecret: string,
  label: string,
): Option.Option<SessionInfo> => {
  if (!isSessionActive(db, now, sessionSecret)) return Option.none();

  const passkeys = db.get<{ count: number }>("SELECT count(*) AS count FROM passkeys");

  const grantRows = db.all<{
    id: string;
    client_name: string;
    scope: string;
    created_at: number;
    last_used_at: number | SqlNull;
  }>(
    `SELECT id, client_name, scope, created_at, last_used_at
       FROM oauth_grants
      WHERE revoked_at IS NULL
      ORDER BY created_at DESC`,
  );

  return Option.some({
    label,
    passkeyCount: Number(passkeys?.count ?? 0),
    grants: Arr.map(grantRows, (row) => ({
      id: row.id,
      clientName: row.client_name,
      scope: row.scope,
      createdAt: iso(row.created_at) ?? "",
      lastUsedAt: iso(row.last_used_at),
    })),
  });
};

export const revokeBrowserSession = (db: Db, now: number, sessionSecret: string): void => {
  db.run(
    "UPDATE browser_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
    now,
    sha256(sessionSecret),
  );
};

export const revokeGrantBySession = (
  db: Db,
  now: number,
  sessionSecret: string,
  grantId: string,
): boolean => {
  if (!isSessionActive(db, now, sessionSecret)) {
    throw new AppError({ status: 401, code: "unauthorized", message: "Sign in required" });
  }

  const res = db.run(
    "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    now,
    grantId,
  );

  return Number(res.changes) > 0;
};

/** Issues a single-use 60-second OAuth authorization code after verifying the browser session. */
export const issueOAuthCode = (
  db: Db,
  now: number,
  input: {
    readonly sessionSecret: string;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly scope: string;
    readonly resource: string;
  },
): { readonly code: string } =>
  db.tx(() => {
    if (!isSessionActive(db, now, input.sessionSecret)) {
      throw new AppError({ status: 401, code: "unauthorized", message: "Sign in required" });
    }

    const client = decodeClientId(input.clientId);

    if (
      Option.isNone(client) ||
      !redirectUriMatches(client.value.redirectUris, input.redirectUri)
    ) {
      throw oauthError("invalid_client", "Client metadata is invalid");
    }

    const scope = validateScope(Option.some(input.scope));

    if (Result.isFailure(scope)) throw oauthError(scope.failure.error, scope.failure.description);

    const code = newToken("cod");

    db.run(
      `INSERT INTO oauth_codes
         (code_hash, client_id, client_name, redirect_uri, code_challenge, scope, resource, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sha256(code),
      client.value.clientId,
      client.value.clientName,
      input.redirectUri,
      input.codeChallenge,
      scope.success,
      input.resource,
      now + AUTH_CODE_TTL_MS,
      now,
    );

    return { code };
  });

export interface IssuedOAuthTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
  readonly scope: string;
}

export type TokenExchangeOutcome =
  | { readonly kind: "issued"; readonly tokens: IssuedOAuthTokens }
  | { readonly kind: "revoked_and_failed"; readonly error: AppError };

/** Exchanges a single-use authorization code; replaying a used code revokes its issued grant. */
export const exchangeOAuthCode = (
  db: Db,
  now: number,
  input: {
    readonly code: string;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeVerifier: string;
    readonly resource: Option.Option<string>;
  },
): TokenExchangeOutcome =>
  db.tx(() => {
    const client = decodeClientId(input.clientId);

    if (Option.isNone(client)) {
      throw oauthError("invalid_client", "Unknown or malformed client_id");
    }

    const hash = sha256(input.code);

    const row = db.get<OAuthCodeRow>(
      `SELECT client_id, client_name, redirect_uri, code_challenge, scope, resource,
              expires_at, used_at, grant_id
         FROM oauth_codes WHERE code_hash = ?`,
      hash,
    );

    if (row === undefined) throw oauthError("invalid_grant", "Authorization code is invalid");

    if (row.used_at !== null) {
      if (row.grant_id !== null) {
        db.run(
          "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
          now,
          row.grant_id,
        );
      }

      return {
        kind: "revoked_and_failed",
        error: oauthError("invalid_grant", "Authorization code has already been used"),
      };
    }

    if (row.expires_at <= now) {
      db.run("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?", now, hash);

      return {
        kind: "revoked_and_failed",
        error: oauthError("invalid_grant", "Authorization code has expired"),
      };
    }

    if (row.client_id !== input.clientId || row.redirect_uri !== input.redirectUri) {
      db.run("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?", now, hash);

      return {
        kind: "revoked_and_failed",
        error: oauthError("invalid_grant", "Client or redirect_uri mismatch"),
      };
    }

    if (Option.exists(input.resource, (value) => value !== row.resource)) {
      return {
        kind: "revoked_and_failed",
        error: oauthError("invalid_target", "resource does not match the authorization request"),
      };
    }

    if (!verifyPkceS256(input.codeVerifier, row.code_challenge)) {
      db.run("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?", now, hash);

      return {
        kind: "revoked_and_failed",
        error: oauthError("invalid_grant", "PKCE code_verifier is invalid"),
      };
    }

    const grantId = newId("grt");
    const accessToken = newToken("oat");
    const refreshToken = newToken("ort");

    db.run(
      `INSERT INTO oauth_grants (id, client_id, client_name, scope, resource, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      grantId,
      row.client_id,
      row.client_name,
      row.scope,
      row.resource,
      now,
      now,
    );

    db.run(
      "UPDATE oauth_codes SET used_at = ?, grant_id = ? WHERE code_hash = ?",
      now,
      grantId,
      hash,
    );

    db.run(
      "INSERT INTO oauth_access_tokens (token_hash, grant_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
      sha256(accessToken),
      grantId,
      now + ACCESS_TOKEN_TTL_MS,
      now,
    );

    db.run(
      "INSERT INTO oauth_refresh_tokens (token_hash, grant_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
      sha256(refreshToken),
      grantId,
      now + REFRESH_TOKEN_TTL_MS,
      now,
    );

    return {
      kind: "issued",
      tokens: {
        accessToken,
        refreshToken,
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        scope: row.scope,
      },
    };
  });

/** Rotates a refresh token; replaying an already-rotated token revokes the entire grant. */
export const exchangeOAuthRefresh = (
  db: Db,
  now: number,
  input: {
    readonly refreshToken: string;
    readonly clientId: string;
    readonly resource: Option.Option<string>;
    readonly scope: Option.Option<string>;
  },
): TokenExchangeOutcome =>
  db.tx(() => {
    const client = decodeClientId(input.clientId);

    if (Option.isNone(client)) {
      throw oauthError("invalid_client", "Unknown or malformed client_id");
    }

    const hash = sha256(input.refreshToken);

    const row = db.get<OAuthRefreshRow>(
      `SELECT r.grant_id, r.expires_at, r.rotated_at, g.client_id, g.scope, g.resource, g.revoked_at
         FROM oauth_refresh_tokens r
         JOIN oauth_grants g ON g.id = r.grant_id
        WHERE r.token_hash = ?`,
      hash,
    );

    if (row === undefined) throw oauthError("invalid_grant", "Refresh token is invalid");

    if (row.client_id !== input.clientId) {
      throw oauthError("invalid_grant", "Refresh token does not belong to this client");
    }

    if (Option.exists(input.resource, (value) => value !== row.resource)) {
      throw oauthError("invalid_target", "resource does not match the grant");
    }

    const checkedScope = validateScope(input.scope);

    if (Result.isFailure(checkedScope)) {
      throw oauthError(checkedScope.failure.error, checkedScope.failure.description);
    }

    if (row.rotated_at !== null) {
      db.run(
        "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        now,
        row.grant_id,
      );

      return {
        kind: "revoked_and_failed",
        error: oauthError("invalid_grant", "Refresh token reuse detected; grant revoked"),
      };
    }

    if (row.revoked_at !== null || row.expires_at <= now) {
      throw oauthError("invalid_grant", "Refresh token is expired or revoked");
    }

    const accessToken = newToken("oat");
    const nextRefreshToken = newToken("ort");

    db.run("UPDATE oauth_refresh_tokens SET rotated_at = ? WHERE token_hash = ?", now, hash);

    db.run(
      "INSERT INTO oauth_refresh_tokens (token_hash, grant_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
      sha256(nextRefreshToken),
      row.grant_id,
      now + REFRESH_TOKEN_TTL_MS,
      now,
    );

    db.run(
      "INSERT INTO oauth_access_tokens (token_hash, grant_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
      sha256(accessToken),
      row.grant_id,
      now + ACCESS_TOKEN_TTL_MS,
      now,
    );

    db.run("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?", now, row.grant_id);

    return {
      kind: "issued",
      tokens: {
        accessToken,
        refreshToken: nextRefreshToken,
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        scope: OAUTH_SCOPE,
      },
    };
  });

/** Revokes the grant owning an access or refresh token. Returns true if an active grant was revoked. */
export const revokeOAuthToken = (
  db: Db,
  now: number,
  input: { readonly token: string; readonly clientId: Option.Option<string> },
): boolean =>
  db.tx(() => {
    const hash = sha256(input.token);

    const fromAccess = db.get<{ grant_id: string; client_id: string }>(
      `SELECT t.grant_id, g.client_id
         FROM oauth_access_tokens t
         JOIN oauth_grants g ON g.id = t.grant_id
        WHERE t.token_hash = ?`,
      hash,
    );

    const match =
      fromAccess ??
      db.get<{ grant_id: string; client_id: string }>(
        `SELECT r.grant_id, g.client_id
           FROM oauth_refresh_tokens r
           JOIN oauth_grants g ON g.id = r.grant_id
          WHERE r.token_hash = ?`,
        hash,
      );

    if (match === undefined) return false;

    if (Option.exists(input.clientId, (cid) => cid !== match.client_id)) return false;

    const updated = db.run(
      "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      now,
      match.grant_id,
    );

    return Number(updated.changes) > 0;
  });
