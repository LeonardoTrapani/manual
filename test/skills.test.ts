import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, type FileSystem, Result, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient } from "effect/http";
import * as Record from "effect/Record";

import { jsonText } from "../src/core/json.ts";
import { parseFrontmatter, skillOf } from "../src/mcp/skills.ts";
import {
  assertSelfContained,
  assertServesSkill,
  repoSkill,
  RpcEnvelope,
  SKILL_URI,
  SKILLS_EXTENSION,
} from "./fixtures/skill.ts";
import { startHarness, type Harness } from "./helpers.ts";

/**
 * The `manual` skill over MCP (the Skills extension, io.modelcontextprotocol/skills): served as the
 * repository's own SKILL.md, to every client, without changing anything for one that ignores it.
 */

const INBOX = "manual://inbox";

const Contents = Schema.Struct({
  contents: Schema.Array(
    Schema.Struct({
      uri: Schema.String,
      mimeType: Schema.optionalKey(Schema.String),
      text: Schema.optionalKey(Schema.String),
    }),
  ),
});

const harness = Effect.acquireRelease(
  Effect.promise(() => startHarness()),
  (h) => Effect.promise(() => h.close()),
);

const rpcOf = (h: Harness) => (method: string, params?: Schema.Json) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch;
    const body = yield* jsonText({ jsonrpc: "2.0", id: 1, method, params: params ?? {} });

    const response = yield* Effect.promise(() =>
      fetch(`${h.url}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${h.agentToken}`, "content-type": "application/json" },
        body,
      }),
    );

    const json = yield* Effect.promise(() => response.json());

    return yield* Schema.decodeUnknownEffect(RpcEnvelope)(json);
  });

/** The official SDK client, with or without events, closed with the scope. */
const sdkClient = (h: Harness, events: boolean) =>
  Effect.acquireRelease(
    Effect.promise(() => {
      const client = new Client({ name: "skills-test", version: "1.0.0" });
      const extra = events ? { "manual-events": "inbox" } : {};

      const transport = new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${h.agentToken}`, ...extra } },
      });

      return client.connect(transport).then(() => client);
    }),
    (client) => Effect.promise(() => client.close()),
  );

const readResource = (client: Client, uri: string) =>
  Effect.flatMap(
    Effect.promise(() => client.readResource({ uri })),
    Schema.decodeUnknownEffect(Contents),
  );

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem>) =>
  program.pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);

describe("The manual skill over MCP", () => {
  it("serves the repository's SKILL.md: listed, got, read, with its digest and frontmatter", () =>
    run(Effect.flatMap(harness, (h) => assertServesSkill(rpcOf(h)))));

  it("changes nothing for an SDK client that never uses the extension", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const repo = yield* repoSkill;
        const client = yield* sdkClient(h, false);
        const capabilities = client.getServerCapabilities();

        assert.deepEqual(capabilities?.["extensions"], { [SKILLS_EXTENSION]: {} });
        assert.deepEqual(capabilities?.resources, { listChanged: false });
        assertSelfContained(client.getInstructions() ?? "");

        const { tools } = yield* Effect.promise(() => client.listTools());
        const read = yield* readResource(client, SKILL_URI);

        assert.ok(Arr.some(tools, (listed) => listed.name === "manual_publish"));
        assert.deepEqual(read.contents, [
          { uri: SKILL_URI, mimeType: "text/markdown", text: repo.text },
        ]);
      }),
    ));

  it("keeps the inbox and its subscription for a client with events, next to the skill", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const repo = yield* repoSkill;
        const client = yield* sdkClient(h, true);

        assert.deepEqual(client.getServerCapabilities()?.resources, {
          subscribe: true,
          listChanged: false,
        });

        const { resources } = yield* Effect.promise(() => client.listResources());

        assert.deepEqual(
          Arr.map(resources, (resource) => resource.uri),
          [INBOX, SKILL_URI],
        );

        yield* Effect.promise(() => client.subscribeResource({ uri: INBOX }));

        const inbox = yield* readResource(client, INBOX);
        const skill = yield* readResource(client, SKILL_URI);

        assert.equal(inbox.contents[0]?.mimeType, "application/json");
        assert.equal(skill.contents[0]?.text, repo.text);
      }),
    ));
});

describe("The skill's frontmatter", () => {
  it("is every key of SKILL.md, as written", () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repoSkill;
        const skill = Result.getOrThrow(skillOf(repo.text));

        assert.deepEqual(skill, repo.skill);
        assert.deepEqual(Record.keys(skill.frontmatter), Record.keys(repo.frontmatter));
      }),
    ));

  it("reads YAML as YAML, and refuses what is not a named, described skill", () => {
    const parsed = (yaml: string) => parseFrontmatter(`---\n${yaml}\n---\n# Body\n`);

    assert.deepEqual(
      Result.getOrThrow(
        parsed(`name: manual\ndescription: 'It''s "here"'\nmetadata:\n  version: 2`),
      ),
      { name: "manual", description: `It's "here"`, metadata: { version: 2 } },
    );

    const refused = Arr.map(
      [
        "# No frontmatter\n",
        "---\n- a list\n---\n",
        "---\nname: [unclosed\n---\n",
        "---\nname: other\ndescription: x\n---\n",
        "---\nname: manual\n---\n",
      ],
      (text) => skillOf(text).pipe(Result.isFailure),
    );

    assert.deepEqual(refused, [true, true, true, true, true]);
  });
});
