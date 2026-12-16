import type { Db } from "manual/src/core/db.ts";

/**
 * Deletes what has expired. It runs whenever something new is issued, so nothing piles up.
 *
 * A refresh token that was already exchanged stays, however old, for as long as its family can be
 * refreshed: presenting it again is how a theft shows. The authorization code a family came from
 * stays as long, for the same reason.
 */
export const pruneExpired = (db: Db, now: number): void => {
  db.run("DELETE FROM browser_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL", now);
  db.run("DELETE FROM passkey_challenges WHERE expires_at <= ? OR used_at IS NOT NULL", now);
  db.run("DELETE FROM oauth_access_tokens WHERE expires_at <= ?", now);
  db.run(
    `DELETE FROM oauth_refresh_tokens
      WHERE grant_id NOT IN (SELECT grant_id FROM oauth_refresh_tokens WHERE expires_at > ?)`,
    now,
  );
  db.run(
    `DELETE FROM oauth_codes
      WHERE expires_at <= ?
        AND (grant_id IS NULL OR grant_id NOT IN (SELECT grant_id FROM oauth_refresh_tokens))`,
    now,
  );
};
