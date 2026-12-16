// What a space that does not exist answers. It must be, to the letter, what an existing one answers
// to an unknown credential, so that no one can tell which space ids are in use.

import { Effect, Option } from "effect";
import * as Str from "effect/String";
import { errorResponse, failWith, jsonResponse, releaseUnread } from "manual/src/api/web.ts";
import { FILES_PATH } from "manual/src/files/links.ts";
import { CONNECTOR_PATH } from "manual/src/protocol/connector.ts";

const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/u;

const unauthorized = (credential: string) =>
  failWith(401, "unauthorized", `A valid ${credential} is required`);

/** The MCP endpoint looks at the method and the origin before the token. */
const refuseMcp = (request: Request) =>
  Effect.gen(function* () {
    if (request.headers.get("manual-events") !== "inbox" && request.method !== "POST") {
      const response = yield* jsonResponse(
        { error: { code: "method_not_allowed", message: "Use POST" } },
        405,
      );

      response.headers.set("Allow", "POST");

      return response;
    }

    const origin = Option.fromNullOr(request.headers.get("origin"));

    return yield* Option.exists(origin, (value) => !LOOPBACK_ORIGIN.test(value))
      ? failWith(403, "origin_not_allowed", "Origin not allowed")
      : unauthorized("agent token");
  });

const refusal = (request: Request) => {
  const { pathname } = new URL(request.url);

  if (pathname === "/v1/pair") {
    return failWith(401, "invalid_pairing_code", "Pairing code is invalid, used or expired");
  }

  if (pathname === "/mcp") return refuseMcp(request);

  if (Str.startsWith(CONNECTOR_PATH)(pathname)) return unauthorized("connector token");

  if (Str.startsWith(FILES_PATH)(pathname)) return unauthorized("file link");

  return unauthorized("device token");
};

/** Never fails: every refusal is an HTTP response. */
export const refuse = (request: Request) =>
  refusal(request).pipe(
    Effect.catchCause((cause) => errorResponse(cause, request)),
    Effect.ensuring(releaseUnread(request)),
  );
