import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient } from "effect/http";
import { jsonText } from "manual/src/core/json.ts";
import {
  assertServesSkill,
  repoSkill,
  RpcEnvelope,
  SKILL_URI,
} from "manual/test/fixtures/skill.ts";
import {
  assertModernNeedsCredential,
  assertServesModern,
  modernPost,
} from "manual/test/fixtures/modern.ts";

import { mcpClient, provisioned } from "./fixtures/clients.ts";
import { run, runningStack, stateDirectory } from "./fixtures/stack.ts";

/**
 * The `manual` skill from the Worker alchemy.run.ts deploys: the repository's SKILL.md, bundled as a
 * Text module, served through a space's /mcp exactly as a local Manual serves it.
 */

const rpcOf = (url: string, token: string) => (method: string, params?: Schema.Json) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch;
    const body = yield* jsonText({ jsonrpc: "2.0", id: 1, method, params: params ?? {} });

    const response = yield* Effect.promise(() =>
      fetch(`${url}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
      }),
    );

    assert.equal(response.status, 200);

    const json = yield* Effect.promise(() => response.json());

    return yield* Schema.decodeUnknownEffect(RpcEnvelope)(json);
  });

describe("The manual skill on workerd", () => {
  it("serves the bundled SKILL.md, and tools and the skill to a plain SDK client", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const space = yield* provisioned(url, "Skills");

        yield* assertServesSkill(rpcOf(url, space.agent));

        const repo = yield* repoSkill;
        const client = yield* mcpClient(url, space.agent);
        const { tools } = yield* Effect.promise(() => client.listTools());
        const read = yield* Effect.promise(() => client.readResource({ uri: SKILL_URI }));

        assert.ok(Arr.some(tools, (tool) => tool.name === "manual_annotations"));
        assert.deepEqual(read.contents, [
          { uri: SKILL_URI, mimeType: "text/markdown", text: repo.text },
        ]);
      }),
    ));

  it("serves a modern (2026-07-28) client statelessly through the gateway, as a local Manual", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const space = yield* provisioned(url, "Modern");

        yield* assertServesModern(modernPost(url, space.agent));
        yield* assertModernNeedsCredential(url);
      }),
    ));
});
