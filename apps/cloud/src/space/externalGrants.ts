// Shadow OAuth grants in a Space Durable Object for agents authorized through Better Auth.
//
// Core Manual tables (`mcp_sessions`, `event_subscriptions`, `file_links`, `store.listCredentials`,
// `store.revokeCredential`) key per-agent state and liveness checks on `oauth_grants.id`. Mirroring
// Better Auth's `oauthConsent.id` into `oauth_grants` keeps every core table and inbox/event/file
// check working without altering core schemas or deleting existing data.

import { first, type SpaceSql } from "manual/src/core/sql.ts";

export interface ExternalOAuthGrantInput {
  readonly id: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly scope: string;
  readonly resource: string;
}

/**
 * Ensures an active shadow row exists in `oauth_grants` for a Better Auth consent id.
 *
 * Existing active rows update their client display name and scope; a previously revoked id is
 * never reactivated (Better Auth creates a fresh consent id after deletion/re-approval).
 */
export const ensureExternalOAuthGrant = (
  db: SpaceSql,
  now: number,
  input: ExternalOAuthGrantInput,
): void => {
  db.transactionSync(() => {
    const existing = first(
      db.sql.exec<{ readonly is_revoked: number }>(
        "SELECT CASE WHEN revoked_at IS NULL THEN 0 ELSE 1 END AS is_revoked FROM oauth_grants WHERE id = ?",
        input.id,
      ),
    );

    if (existing === undefined) {
      db.sql.exec(
        `INSERT INTO oauth_grants (id, client_id, client_name, scope, resource, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        input.id,
        input.clientId,
        input.clientName,
        input.scope,
        input.resource,
        now,
        now,
      );

      return;
    }

    if (existing.is_revoked === 0) {
      db.sql.exec(
        "UPDATE oauth_grants SET client_name = ?, scope = ?, last_used_at = ? WHERE id = ?",
        input.clientName,
        input.scope,
        now,
        input.id,
      );
    }
  });
};

/** Marks an active shadow grant as used right now; returns false if missing or revoked. */
export const touchActiveExternalOAuthGrant = (db: SpaceSql, now: number, id: string): boolean => {
  const result = db.sql.exec(
    "UPDATE oauth_grants SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL",
    now,
    id,
  );

  return result.rowsWritten > 0;
};
