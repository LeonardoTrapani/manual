// Standard Webhooks signing and verification helpers for MCP Events.
// Secrets are validated strictly (whsec_ + canonical base64 decoding to 24..64 bytes) and never
// appear in error messages or logs.

import { Effect, Result } from "effect";
import * as Arr from "effect/Array";
import { Mac } from "effect/crypto";
import { Base64 } from "effect/encoding";
import * as Str from "effect/String";

import { sha256 } from "../core/ids.ts";

const SECRET_PREFIX = "whsec_";

const MIN_SECRET_BYTES = 24;

const MAX_SECRET_BYTES = 64;

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

const utf8 = (text: string) => new TextEncoder().encode(text);

/** Decodes a `whsec_` signing secret; rejects malformed base64 or lengths outside 24..64 bytes. */
export const decodeWebhookSecret = (raw: string): Result.Result<Uint8Array, string> => {
  if (!Str.startsWith(SECRET_PREFIX)(raw)) {
    return Result.fail("Signing secret must start with whsec_");
  }

  const encoded = Str.slice(SECRET_PREFIX.length)(raw);

  if (encoded.length === 0 || !BASE64_PATTERN.test(encoded)) {
    return Result.fail("Signing secret must be valid standard base64");
  }

  const decoded = Base64.decode(encoded);

  if (Result.isFailure(decoded)) {
    return Result.fail("Signing secret must be valid standard base64");
  }

  // Re-encode to reject non-canonical padding bits.
  if (Base64.encode(decoded.success) !== encoded) {
    return Result.fail("Signing secret must be canonical standard base64");
  }

  if (
    decoded.success.byteLength < MIN_SECRET_BYTES ||
    decoded.success.byteLength > MAX_SECRET_BYTES
  ) {
    return Result.fail(
      `Signing secret must decode to between ${MIN_SECRET_BYTES} and ${MAX_SECRET_BYTES} bytes`,
    );
  }

  return Result.succeed(decoded.success);
};

/**
 * Standard Webhooks `webhook-signature` header value: `v1,<base64>`, space-separated when signing
 * with both a new and previous key during a secret rotation window.
 */
export const signWebhookPayload = (
  mac: (typeof Mac.Mac)["Service"],
  input: {
    readonly eventId: string;
    readonly timestampSeconds: number;
    readonly body: string;
    readonly secrets: ReadonlyArray<Uint8Array>;
  },
) => {
  const data = utf8(`${input.eventId}.${input.timestampSeconds}.${input.body}`);

  return Effect.forEach(
    input.secrets,
    (secret) =>
      Mac.key(Mac.hmacSha256, secret).pipe(
        Effect.flatMap((key) => mac.sign(key, data)),
        Effect.map((tag) => `v1,${Base64.encode(tag)}`),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((tags) => Arr.join(tags, " ")));
};

/** Constant-time equality over UTF-8 strings of arbitrary length. */
export const timingSafeStringEqual = (left: string, right: string): boolean => {
  const leftHash = utf8(sha256(left));
  const rightHash = utf8(sha256(right));

  return Mac.timingSafeEqual(leftHash, rightHash) && left.length === right.length;
};
