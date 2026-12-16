// Workspace identity & OAuth 2.1 authority inside one Space Durable Object.
// Only SHA-256 digests of codes, tokens, sessions and recovery keys are stored.

import { DateTime, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import { Mac } from "effect/crypto";
import type { Db, SqlNull } from "manual/src/core/db.ts";
import { AppError } from "manual/src/core/errors.ts";
import { purgePrincipalSubscriptions } from "manual/src/core/eventLog.ts";
import { newId, newToken, randomBase64Url, sha256 } from "manual/src/core/ids.ts";

import {
  decodeClientId,
  OAUTH_SCOPE,
  redirectUriMatches,
  validateScope,
  verifyPkceS256,
} from "../oauth/client.ts";
import { pruneExpired } from "./expiry.ts";
import type { VerifiedPasskeyRegistration } from "./webauthn.ts";

const AUTH_CODE_TTL_MS = 60_000;

const ACCESS_TOKEN_TTL_SECONDS = 3600;

const ACCESS_TOKEN_TTL_MS = ACCESS_TOKEN_TTL_SECONDS * 1000;

const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;

export const SESSION_TTL_SECONDS = 15 * 60;

const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;

const CHALLENGE_TTL_MS = 5 * 60_000;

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

/** Also the answer for a workspace that does not exist: its id must not be probed. */
export const invalidRecovery = () =>
  new AppError({ status: 401, code: "invalid_recovery_key", message: "Recovery key is invalid" });

/** Also the answer for a workspace that does not exist: its id must not be probed. */
export const unknownPasskey = () =>
  new AppError({ status: 401, code: "unknown_passkey", message: "Passkey is not recognized" });

const createBrowserSession = (db: Db, now: number): string => {
  const session = newToken("ses");

  pruneExpired(db, now);
  db.run(
    "INSERT INTO browser_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)",
    sha256(session),
    now,
    now + SESSION_TTL_MS,
  );

  return session;
};

const insertPasskey = (
  db: Db,
  now: number,
  passkey: VerifiedPasskeyRegistration,
  label: string,
): void => {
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
    label,
    now,
  );
};

/** Makes the workspace's one recovery key; the previous one, if any, stops working. */
export const replaceRecoveryKey = (db: Db, now: number): string => {
  const recoveryKey = newToken("rec");

  db.run(
    `INSERT INTO recovery_keys (one, key_hash, created_at) VALUES (1, ?, ?)
     ON CONFLICT (one) DO UPDATE SET key_hash = excluded.key_hash, rotated_at = excluded.created_at`,
    sha256(recoveryKey),
    now,
  );

  return recoveryKey;
};

/** Stores the workspace's first passkey, one-time recovery key digest, and initial browser session. */
export const storeInitialIdentity = (
  db: Db,
  now: number,
  passkey: VerifiedPasskeyRegistration,
): { readonly recoveryKey: string; readonly session: string } =>
  db.tx(() => {
    insertPasskey(db, now, passkey, "Passkey");

    const recoveryKey = replaceRecoveryKey(db, now);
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

/** The passkey may have been removed while its answer was being verified: then it opens nothing. */
export const recordPasskeyUse = (db: Db, now: number, rowId: string, newCounter: number): void => {
  const used = db.run(
    "UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?",
    newCounter,
    now,
    rowId,
  );

  if (Number(used.changes) === 0) throw unknownPasskey();
};

export const recordPasskeySignIn = (
  db: Db,
  now: number,
  rowId: string,
  newCounter: number,
): { readonly session: string } =>
  db.tx(() => {
    recordPasskeyUse(db, now, rowId, newCounter);

    return { session: createBrowserSession(db, now) };
  });

/**
 * Wrong keys are not counted: 256 random bits can not be guessed, and a lock would let anyone who
 * knows the workspace's id keep its owner out.
 */
const requireRecoveryKey = (db: Db, recoveryKey: string): void => {
  const row = db.get<{ key_hash: string }>("SELECT key_hash FROM recovery_keys WHERE one = 1");

  if (row === undefined || !Mac.timingSafeEqual(utf8(sha256(recoveryKey)), utf8(row.key_hash))) {
    throw invalidRecovery();
  }
};

/** Every challenge of the recovery key, whichever way it is replaced, is of the one kind stored. */
export const issueChallenge = (db: Db, now: number) => {
  const challengeId = newId("chg");
  const challenge = randomBase64Url(32);

  pruneExpired(db, now);
  db.run(
    `INSERT INTO passkey_challenges (id, kind, challenge, expires_at, created_at)
     VALUES (?, 'recover', ?, ?, ?)`,
    challengeId,
    challenge,
    now + CHALLENGE_TTL_MS,
    now,
  );

  return { challengeId, challenge };
};

export const consumeChallenge = (db: Db, now: number, challengeId: string): string => {
  const row = db.get<{ challenge: string }>(
    "SELECT challenge FROM passkey_challenges WHERE id = ? AND used_at IS NULL AND expires_at > ?",
    challengeId,
    now,
  );

  if (row === undefined) {
    throw new AppError({
      status: 400,
      code: "invalid_challenge",
      message: "Passkey challenge is invalid, used or expired",
    });
  }

  db.run("UPDATE passkey_challenges SET used_at = ? WHERE id = ?", now, challengeId);

  return row.challenge;
};

const USABLE_GRANT_SQL = `g.revoked_at IS NULL
  AND (
    EXISTS (SELECT 1 FROM oauth_access_tokens t WHERE t.grant_id = g.id AND t.expires_at > ?)
    OR EXISTS (
      SELECT 1 FROM oauth_refresh_tokens r
       WHERE r.grant_id = g.id AND r.rotated_at IS NULL AND r.expires_at > ?
    )
  )`;

const activeCounts = (db: Db, now: number) => {
  const passkeys = db.get<{ count: number }>("SELECT count(*) AS count FROM passkeys");

  const grants = db.get<{ count: number }>(
    `SELECT count(*) AS count FROM oauth_grants g WHERE ${USABLE_GRANT_SQL}`,
    now,
    now,
  );

  return {
    existingPasskeys: Number(passkeys?.count ?? 0),
    activeGrants: Number(grants?.count ?? 0),
  };
};

/** Verifies the recovery key and mints a single-use challenge to add a passkey. */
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
} =>
  db.tx(() => {
    requireRecoveryKey(db, recoveryKey);

    const issued = issueChallenge(db, now);
    const existing = db.all<{ credential_id: string }>("SELECT credential_id FROM passkeys");
    const counts = activeCounts(db, now);

    return {
      ...issued,
      excludeCredentialIds: Arr.map(existing, (item) => item.credential_id),
      ...counts,
    };
  });

/** Atomically consumes the single-use recovery challenge after verifying the recovery key. */
export const consumeRecoveryChallenge = (
  db: Db,
  now: number,
  challengeId: string,
  recoveryKey: string,
): string =>
  db.tx(() => {
    requireRecoveryKey(db, recoveryKey);

    return consumeChallenge(db, now, challengeId);
  });

/**
 * What a lost or stolen device could still use to get in: its passkey, its browser session, and an
 * approval it gave that no client has redeemed. Agents already connected are left alone.
 */
const removeAccess = (db: Db): void => {
  db.run("DELETE FROM passkeys");
  db.run("DELETE FROM browser_sessions");
  db.run("DELETE FROM passkey_challenges");
  db.run("DELETE FROM oauth_codes WHERE used_at IS NULL");
};

/**
 * Adds the newly verified passkey and rotates the recovery key in one transaction. With
 * `removeOthers`, the other passkeys and every browser session go in that transaction too. Never
 * revokes an OAuth grant.
 */
export const finalizeRecoveryPasskey = (
  db: Db,
  now: number,
  input: {
    readonly recoveryKey: string;
    readonly passkey: VerifiedPasskeyRegistration;
    readonly removeOthers: boolean;
  },
): {
  readonly recoveryKey: string;
  readonly session: string;
  readonly existingPasskeys: number;
  readonly activeGrants: number;
} =>
  db.tx(() => {
    requireRecoveryKey(db, input.recoveryKey);

    const duplicate = db.get<{ id: string }>(
      "SELECT id FROM passkeys WHERE credential_id = ?",
      input.passkey.credentialId,
    );

    if (duplicate !== undefined) {
      throw new AppError({
        status: 409,
        code: "passkey_exists",
        message: "That passkey is already registered for this workspace",
      });
    }

    const before = activeCounts(db, now);

    if (input.removeOthers) removeAccess(db);

    insertPasskey(
      db,
      now,
      input.passkey,
      input.removeOthers ? "Passkey" : `Passkey ${before.existingPasskeys + 1}`,
    );

    const recoveryKey = replaceRecoveryKey(db, now);
    const session = createBrowserSession(db, now);

    return { recoveryKey, session, ...before };
  });

const isSessionActive = (db: Db, now: number, sessionSecret: string): boolean => {
  const row = db.get<{ token_hash: string }>(
    `SELECT token_hash FROM browser_sessions
      WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
    sha256(sessionSecret),
    now,
  );

  return row !== undefined;
};

export const requireSession = (db: Db, now: number, sessionSecret: string): void => {
  if (!isSessionActive(db, now, sessionSecret)) {
    throw new AppError({ status: 401, code: "unauthorized", message: "Sign in required" });
  }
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
    `SELECT g.id, g.client_name, g.scope, g.created_at, g.last_used_at
       FROM oauth_grants g
      WHERE ${USABLE_GRANT_SQL}
      ORDER BY g.created_at DESC`,
    now,
    now,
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

const revokeGrantAndSubscriptions = (db: Db, now: number, grantId: string): boolean => {
  const updated = db.run(
    "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    now,
    grantId,
  );

  purgePrincipalSubscriptions(db, grantId);

  return Number(updated.changes) > 0;
};

export const revokeGrantBySession = (
  db: Db,
  now: number,
  sessionSecret: string,
  grantId: string,
): boolean =>
  db.tx(() => {
    requireSession(db, now, sessionSecret);

    return revokeGrantAndSubscriptions(db, now, grantId);
  });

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
    requireSession(db, now, input.sessionSecret);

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

    pruneExpired(db, now);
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
        revokeGrantAndSubscriptions(db, now, row.grant_id);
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
    pruneExpired(db, now);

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
      revokeGrantAndSubscriptions(db, now, row.grant_id);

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
    pruneExpired(db, now);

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

    return revokeGrantAndSubscriptions(db, now, match.grant_id);
  });
