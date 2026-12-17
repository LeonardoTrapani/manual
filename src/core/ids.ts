import { createHash, randomBytes } from "node:crypto";
import { pipe } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const newId = (prefix: string): string =>
  `${prefix}_${randomBytes(9).toString("base64url")}`;

/** A tablet's token, an agent's, a file link's, or an operator, invite, OAuth, recovery or session secret. */
export const newToken = (
  kind: "dev" | "agt" | "opr" | "fil" | "inv" | "cod" | "oat" | "ort" | "rec" | "ses",
): string => `mnl_${kind}_${randomBytes(32).toString("base64url")}`;

/** `length` random Crockford base32 characters, 5 bits each. */
export const newCrockford = (length: number): string =>
  Arr.join(
    Arr.map(Arr.fromIterable(randomBytes(length)), (byte) => CROCKFORD[byte & 31] ?? ""),
    "",
  );

/** 8 Crockford base32 characters (40 bits), shown as XXXX-XXXX. */
export const newPairingCode = (): string => `${newCrockford(4)}-${newCrockford(4)}`;

export const normalizePairingCode = (code: string): string =>
  pipe(
    code,
    Str.toUpperCase,
    Str.replace(/[^0-9A-Z]/g, ""),
    Str.replace(/O/g, "0"),
    Str.replace(/[IL]/g, "1"),
  );

export const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export const createSha256 = () => createHash("sha256");

export const sha256Base64Url = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("base64url");

export const randomBase64Url = (byteLength: number): string =>
  randomBytes(byteLength).toString("base64url");

export const randomBase64 = (byteLength: number): string =>
  randomBytes(byteLength).toString("base64");

/** Stable JSON (sorted keys) so idempotency hashes do not depend on key order. */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";

  if (Arr.isArray(value))
    return `[${Arr.join(
      Arr.map(value, (item) => canonicalJson(item)),
      ",",
    )}]`;

  // SAFETY: `value` is an object that is neither null nor an array (checked above), so it reads as
  // the record of its own keys.
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
};
