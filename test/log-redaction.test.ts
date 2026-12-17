import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Cause, Effect, Logger } from "effect";
import * as Arr from "effect/Array";
import { errorResponse } from "../src/api/web.ts";
import { AppError } from "../src/core/errors.ts";

/** A failed request is logged with its path, never with a live file link's token or a query. */

const TOKEN = "fil_9QvJx2LrT7nWcYp4sKdA";

const QUERY_SECRET = "qs_Hk3mZr8Vw2";

describe("request logs", () => {
  it("hides a file link's token and the query when a request fails", () => {
    const lines = Array.of<string>();

    const collector = Logger.make((options) => {
      const message = Arr.map(Arr.ensure(options.message), (part) =>
        Cause.isCause(part) ? Cause.pretty(part) : String(part),
      );

      lines.push(Arr.join([...message, Cause.pretty(options.cause)], " "));
    });

    const request = new Request(`https://manual.example/v1/files/${TOKEN}?k=${QUERY_SECRET}`);

    const failed = Cause.fail(
      new AppError({ status: 500, code: "internal", message: "R2 went away" }),
    );

    return Effect.runPromise(
      errorResponse(failed, request).pipe(
        Effect.provideService(Logger.CurrentLoggers, new Set([collector])),
        Effect.map((response) => {
          assert.equal(response.status, 500);
          assert.equal(lines.length, 1);
          assert.match(lines[0] ?? "", /GET \/v1\/files\/\[token\]/u);
          assert.doesNotMatch(lines[0] ?? "", new RegExp(`${TOKEN}|${QUERY_SECRET}`, "u"));
        }),
      ),
    );
  });
});
