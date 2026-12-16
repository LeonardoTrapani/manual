// Small HTTP helpers for Gateway browser and OAuth endpoints: cookies, CSRF, forms and redirects.

import { Effect, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import { Mac } from "effect/crypto";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { jsonResponse, NOSNIFF, readBody } from "manual/src/api/web.ts";
import { AppError } from "manual/src/core/errors.ts";
import { randomBase64Url } from "manual/src/core/ids.ts";

import type { PublicOriginInfo } from "../config.ts";

const MAX_FORM_BYTES = 32 * 1024;

/** Covers the longest valid `/authorize?...` (1024 client_id + 512 redirect_uri + 512 state + PKCE + resource, even worst-case percent-encoded). */
const RETURN_TO = /^\/authorize\?[^\r\n\\#]{1,8192}$/u;

const utf8 = (value: string) => new TextEncoder().encode(value);

const csrfCookieName = (info: PublicOriginInfo) =>
  info.isLoopback ? "manual_csrf" : "__Host-manual_csrf";

export const sessionCookieName = (info: PublicOriginInfo) =>
  info.isLoopback ? "manual_session" : "__Host-manual_session";

export const parseCookies = (request: Request): ReadonlyMap<string, string> => {
  const header = request.headers.get("cookie");

  if (header === null || header === "") return new Map();

  const entries = Arr.filterMap(Str.split(";")(header), (part) => {
    const trimmed = Str.trim(part);
    const idx = Str.indexOf("=")(trimmed);

    if (Option.isNone(idx) || idx.value <= 0) return Result.failVoid;

    const name = Str.trim(Str.takeLeft(trimmed, idx.value));
    const value = Str.trim(Str.slice(idx.value + 1)(trimmed));

    return name.length > 0 ? Result.succeed([name, value] as const) : Result.failVoid;
  });

  return new Map(entries);
};

export const formatCookie = (
  name: string,
  value: string,
  info: PublicOriginInfo,
  maxAgeSeconds: number,
): string => {
  const base = `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;

  return info.isLoopback ? base : `${base}; Secure`;
};

export const clearCookie = (name: string, info: PublicOriginInfo): string =>
  formatCookie(name, "", info, 0);

export interface CsrfState {
  readonly token: string;
  readonly setCookies: ReadonlyArray<string>;
}

/** Ensures a CSRF token exists in cookies; mints one and returns a `Set-Cookie` header if absent. */
export const ensureCsrf = (request: Request, info: PublicOriginInfo): CsrfState => {
  const name = csrfCookieName(info);
  const existing = parseCookies(request).get(name);

  if (existing !== undefined && existing.length >= 32) {
    return { token: existing, setCookies: [] };
  }

  const token = randomBase64Url(32);

  return { token, setCookies: [formatCookie(name, token, info, 3600)] };
};

/** Validates Origin (when present) and double-submit CSRF cookie in constant time. */
export const verifyCsrf = (
  request: Request,
  info: PublicOriginInfo,
  submittedToken: string,
): Effect.Effect<void, AppError> => {
  const origin = request.headers.get("origin");

  if (origin !== null && origin !== info.origin) {
    return Effect.fail(
      new AppError({ status: 403, code: "csrf_failed", message: "Cross-origin request rejected" }),
    );
  }

  const cookieToken = parseCookies(request).get(csrfCookieName(info));

  if (
    cookieToken === undefined ||
    cookieToken.length < 32 ||
    submittedToken.length === 0 ||
    !Mac.timingSafeEqual(utf8(cookieToken), utf8(submittedToken))
  ) {
    return Effect.fail(
      new AppError({
        status: 403,
        code: "csrf_failed",
        message: "Session check failed. Reload the page and try again.",
      }),
    );
  }

  return Effect.void;
};

/** Strictly validates `returnTo` as a relative `/authorize?...` path (blocks open redirects). */
export const sanitizeReturnTo = (raw: Option.Option<string>): Option.Option<string> =>
  Option.filter(raw, (value) => RETURN_TO.test(value));

export const readForm = (request: Request): Effect.Effect<URLSearchParams, AppError> =>
  Effect.map(
    readBody(request, MAX_FORM_BYTES),
    (bytes) => new URLSearchParams(new TextDecoder().decode(bytes)),
  );

/** RFC 6749 §5.2 / RFC 7591 §3.2.2 OAuth JSON error response. */
export const oauthJsonError = (error: string, description: string, status = 400) =>
  Effect.map(jsonResponse({ error, error_description: description }, status), (response) => {
    response.headers.set("Pragma", "no-cache");

    return response;
  });

/** OAuth 2.1 JSON success response (`Cache-Control: no-store`, `Pragma: no-cache`). */
export const oauthJsonOk = <A>(value: A, status = 200) =>
  Effect.map(jsonResponse(value, status), (response) => {
    response.headers.set("Pragma", "no-cache");

    return response;
  });

export const redirectResponse = (
  location: string,
  cookies: ReadonlyArray<string> = [],
): Response => {
  const headers = new Headers({
    ...NOSNIFF,
    Location: location,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });

  Arr.forEach(cookies, (cookie) => {
    headers.append("Set-Cookie", cookie);
  });

  return new Response(undefined, { status: 302, headers });
};

/** Appends query parameters to a verified OAuth redirect URI, always including `iss` (RFC 9207). */
export const oauthRedirect = (
  redirectUri: string,
  issuer: string,
  params: Readonly<Record<string, Option.Option<string>>>,
): Response => {
  const target = new URL(redirectUri);

  target.searchParams.set("iss", issuer);

  Arr.forEach(Rec.toEntries(params), ([key, value]) => {
    if (Option.isSome(value)) target.searchParams.set(key, value.value);
  });

  return redirectResponse(target.toString());
};

/** Decodes a JSON request body against a schema, turning schema issues into HTTP 422. */
export const decodeJsonBody = <S extends Schema.Top & Schema.Decoder<unknown>>(
  raw: Schema.Json,
  schema: S,
) =>
  Schema.decodeEffect(schema)(raw).pipe(
    Effect.mapError(
      (cause) => new AppError({ status: 422, code: "invalid_body", message: cause.message, cause }),
    ),
  );
