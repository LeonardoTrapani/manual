// Settings both Workers share.

/** Includes node:crypto, which the service uses for ids and digests. */
export const COMPATIBILITY = { date: "2026-11-01" };

/** Errors and warnings, without Cloudflare's own line per request and the headers it may carry. */
export const OBSERVABILITY = { enabled: true, logs: { enabled: true, invocationLogs: false } };
