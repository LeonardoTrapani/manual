// Settings both Workers share.

/** Includes node:crypto (ids and digests) and blocks outbound fetch to non-public addresses. */
export const COMPATIBILITY = {
  date: "2026-11-01",
  flags: ["global_fetch_strictly_public"],
};

/** Errors and warnings, without Cloudflare's own line per request and the headers it may carry. */
export const OBSERVABILITY = { enabled: true, logs: { enabled: true, invocationLogs: false } };
