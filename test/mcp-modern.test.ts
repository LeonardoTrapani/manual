import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, type FileSystem, Schema, type Scope } from "effect";
import { FetchHttpClient } from "effect/http";

import { jsonText } from "../src/core/json.ts";
import { startHarness, type Harness } from "./helpers.ts";
import { assertModernNeedsCredential, assertServesModern, modernPost } from "./fixtures/modern.ts";

/**
 * MCP protocol revision 2026-07-28 ("modern": per-request `_meta`, no initialize, no session) next
 * to the legacy handshake, on one /mcp: a modern request is served statelessly, a legacy one as
 * before.
 */

const harness = Effect.acquireRelease(
  Effect.promise(() => startHarness()),
  (h) => Effect.promise(() => h.close()),
);

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem>) =>
  program.pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);

const Answer = Schema.Struct({
  result: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Finite })),
});

/** A legacy JSON-RPC call, with the headers a legacy client sends. */
const legacy = (h: Harness, body: Schema.Json, headers: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch;
    const text = yield* jsonText(body);

    const response = yield* Effect.promise(() =>
      fetch(`${h.url}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${h.agentToken}`,
          "content-type": "application/json",
          ...headers,
        },
        body: text,
      }),
    );

    const json = yield* Effect.promise(() => response.json());
    const answer = yield* Schema.decodeUnknownEffect(Answer)(json);

    return { status: response.status, session: response.headers.get("mcp-session-id"), answer };
  });

describe("MCP 2026-07-28 next to the legacy handshake", () => {
  it("serves a modern client statelessly: discover, the skill, the tools, and every refusal", () =>
    run(Effect.flatMap(harness, (h) => assertServesModern(modernPost(h.url, h.agentToken)))));

  it("refuses a modern request without a credential exactly as a legacy one", () =>
    run(Effect.flatMap(harness, (h) => assertModernNeedsCredential(h.url))));

  it("answers legacy requests as before, with a legacy version in the header or in _meta", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;

        const init = yield* legacy(h, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "t", version: "1" },
          },
        });

        assert.deepEqual([init.status, init.session], [200, null]);
        assert.equal(init.answer.result?.["protocolVersion"], "2025-11-25");
        assert.equal(init.answer.result?.["resultType"], undefined);

        const versioned = { "mcp-protocol-version": "2025-11-25" };
        const ping = yield* legacy(h, { jsonrpc: "2.0", id: 2, method: "ping" }, versioned);

        const metaPing = yield* legacy(
          h,
          {
            jsonrpc: "2.0",
            id: 3,
            method: "ping",
            params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" } },
          },
          versioned,
        );

        const inbox = yield* legacy(
          h,
          { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "manual://inbox" } },
          versioned,
        );

        assert.deepEqual([ping.status, ping.answer.result], [200, {}]);
        assert.deepEqual([metaPing.status, metaPing.answer.result], [200, {}]);
        assert.deepEqual([inbox.status, inbox.answer.error?.code], [200, -32002]);
      }),
    ));
});
