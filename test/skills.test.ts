import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, FileSystem, Option, Result, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient } from "effect/http";
import * as Record from "effect/Record";
import * as Str from "effect/String";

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

describe("What an agent is told, with or without the skill", () => {
  it("describes the current tablet, PDFs first, one reused code, one project used silently, and red ink honestly", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* repoSkill;
        const copy = yield* fs.readFileString("agent-plugin/skills/manual/SKILL.md", "utf8");
        const client = yield* sdkClient(h, false);
        const instructions = client.getInstructions() ?? "";
        const { tools } = yield* Effect.promise(() => client.listTools());

        const described = (name: string) =>
          Option.getOrThrow(
            Arr.findFirst(tools, (tool) => tool.name === name).pipe(
              Option.flatMap((tool) => Option.fromUndefinedOr(tool.description)),
            ),
          );

        const has = (text: string, ...parts: ReadonlyArray<string>) =>
          Arr.forEach(parts, (part) => assert.ok(Str.includes(part)(text), `missing: ${part}`));

        assert.equal(copy, repo.text, "agent-plugin's copy is synced (pnpm agent-plugin:sync)");

        for (const text of [
          repo.text,
          instructions,
          ...Arr.map(tools, (t) => t.description ?? ""),
        ]) {
          assert.ok(!Str.includes("Refresh")(text));
          assert.ok(!Str.includes("Open plan PDF")(text));
          assert.ok(!Str.includes("always the user's ink")(text));
          assert.ok(!Str.includes("then has v2")(text), "no promise that v2 arrives by itself");
          assert.ok(!Str.includes("checks for new versions by itself")(text));
        }

        // The tablet fetches a new version when the user syncs Manual: say so, and how to retry.
        has(
          repo.text,
          "does not download v2 by itself",
          "let it sync, and tap **Open** next to\n    v2",
          "tap **Retry** only if needed, and do not send it again",
          "not in the foreground",
        );
        has(
          instructions,
          "Nothing downloads to the tablet by itself",
          "lets it sync and taps Open",
        );

        has(
          repo.text,
          "**Plugins > Manual** lists every document, newest first",
          "<title>  vN  Open ›",
          "Review of v1 sent",
        );
        has(repo.text, '{"newCode": true}', "one pairing code at a time");
        has(repo.text, "**A PDF is the default**", "**Optional compatibility path.**");
        has(
          repo.text,
          "exactly one project key",
          "never ask the user\n   to choose or create a project",
        );
        has(repo.text, "Red marks are the user's\nhandwriting", "may also contain red");
        has(repo.text, "A local PDF's erasures never reach you", "`pairingCode.lockedUntil`");

        has(instructions, "newCode", "make one with your own tools", "only a fallback");
        has(instructions, "the page may hold red too", "one short question");

        has(
          described("manual_upload_pdf"),
          "The default way",
          "curl -sS -T",
          "give the user the link",
          "never open or fetch it yourself",
          "Never put a PDF's bytes",
          "exactly one project key",
          "never ask the user to choose or create a project",
          "does not download a new revision by itself",
          "let it sync, and tap Open next to the new version",
          "taps Retry only if needed, and does not send it again",
        );
        has(
          described("manual_publish"),
          "Optional compatibility path",
          "manual_upload_pdf",
          "exactly one project key",
          "never ask the user to choose or create a project",
        );
        has(
          described("manual_annotations"),
          "red marks are the user's handwriting",
          "may also contain red",
          "one short question",
          "unresolved",
        );
        has(described("manual_setup"), "one pairing code at a time", '{"newCode": true}');

        // One note resolved is the whole review resolved: an ambiguous page holds back all of it.
        has(
          repo.text,
          "Resolving any annotation of a review resolves the whole review",
          "pass **none** of that review's ids",
        );
        has(
          instructions,
          "pass none of that review's ids in resolves",
          "resolves the whole review",
        );
        assert.ok(
          Buffer.byteLength(instructions) < 2048,
          "the server instructions stay under 2 KB",
        );
        Arr.forEach(["manual_upload_pdf", "manual_update", "manual_annotations"], (name) =>
          has(described(name), "none of that review's ids", "resolves the whole review"),
        );
        has(described("manual_annotations"), "erasuresNext");

        // Notes and erasures page on their own: no `next` does not end the erasures.
        const { description: afterOf } = yield* Arr.findFirst(
          tools,
          (tool) => tool.name === "manual_annotations",
        ).pipe(
          Option.flatMap((tool) => Option.fromUndefinedOr(tool.inputSchema.properties?.["after"])),
          Option.getOrUndefined,
          Schema.decodeUnknownEffect(Schema.Struct({ description: Schema.String })),
        );

        // The skill as one line: Markdown wraps its sentences anywhere.
        const flat = Str.replace(/\s+/gu, " ")(repo.text);

        has(flat, "`erasuresNext` as `after`", "No `next` does not mean no more erasures");

        // alpha.4's shortcut, alpha.3's Home kept for older tablets, and no downgrade either way.
        has(
          flat,
          "tap **Plugins > Open latest** for v2",
          "Plugins > Manual > ••• > Send this page",
          "Plugins > Manual > ••• > Earlier versions",
          "Plugins > Manual > ••• > Device",
          "Pair with Manual",
          "The document row shows **Review of v1 sent** until a reply changes it to **Review of v1 answered**.",
          "Tap the status to see **Read by agent** in **Recent sends**.",
          "Review of v1 queued on this device",
          "Updating from 0.1.0-alpha.4 is optional",
          "On alpha.4, **Plugins > Open latest** still works. Home shows the latest document",
          "**Sheet > Send page**",
          "**Outbox** and **Documents**",
          "On alpha.3, use **Plugins > Manual > Open ›** on Home",
          "it downloads only when the user taps **Open latest**, a title in its list, or **Open ›**",
          "These rules hold per tablet.",
          "install the release, even when another paired tablet is current",
          "never suggest a downgrade",
          "0.1.0-alpha.3 already reviews PDFs: updating it is optional",
        );
        has(
          instructions,
          "the user taps Plugins > Open latest (alpha.4+), or opens Plugins > Manual",
        );
        assert.ok(!Str.includes("until `next` is absent)")(flat), "no stop at the end of `next`");
        has(instructions, "erasuresNext");
        has(described("manual_annotations"), "its `erasuresNext` for erasures");
        has(afterOf, "erasuresNext", "rvw_");
      }),
    ));
});
