// What Manual must serve of the `manual` skill through the MCP Skills extension, read from the
// repository's skills/manual/SKILL.md independently of src/mcp/skills.ts (its own line reader, Web
// Crypto's SHA-256), and the protocol checks that a local Manual (test/skills.test.ts) and a Worker
// (apps/cloud/test/skills.test.ts) both pass.

import assert from "node:assert/strict";
import { Effect, FileSystem, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import { Hex } from "effect/encoding";
import * as Record from "effect/Record";
import * as Str from "effect/String";

export const SKILL_URI = "skill://manual/SKILL.md";

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

const SKILL_FILE = `${import.meta.dirname}/../../skills/manual/SKILL.md`;

const QuotedString = Schema.fromJsonString(Schema.String);

/** This file's frontmatter: `key: value` lines, each value plain or a double-quoted string. */
const frontmatterOf = (text: string) => {
  const block = Arr.headNonEmpty(Str.split(text, "\n---\n"));
  const lines = Arr.drop(Str.split(block, "\n"), 1);

  return Effect.forEach(
    lines,
    (line) => {
      const [key = "", raw = ""] = Str.split(line, /: (.*)/su);

      const value = Str.startsWith('"')(raw)
        ? Schema.decodeEffect(QuotedString)(raw)
        : Effect.succeed(raw);

      return Effect.map(value, (decoded) => [key, decoded] as const);
    },
    { concurrency: 1 },
  ).pipe(Effect.map(Record.fromEntries));
};

/** The repository's SKILL.md: its bytes, its text, and the entry `skills/list` must give for it. */
export const repoSkill = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(SKILL_FILE);
  const text = yield* fs.readFileString(SKILL_FILE, "utf8");
  const frontmatter = yield* frontmatterOf(text);

  const digest = yield* Effect.map(
    Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)),
    (hash) => Hex.encode(new Uint8Array(hash)),
  );

  const skill = {
    uri: SKILL_URI,
    frontmatter,
    resources: [{ uri: SKILL_URI, digest: `sha256:${digest}`, size: bytes.byteLength }],
  };

  return { bytes, text, frontmatter, skill };
});

const RpcError = Schema.Struct({ code: Schema.Finite, message: Schema.String });

export const RpcEnvelope = Schema.Struct({
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(RpcError),
});

/** One JSON-RPC call to /mcp, decoded as an envelope. */
export type Rpc<E, R> = (
  method: string,
  params?: Schema.Json,
) => Effect.Effect<typeof RpcEnvelope.Type, E, R>;

const Initialized = Schema.Struct({
  capabilities: Schema.Struct({
    resources: Schema.Struct({ listChanged: Schema.Boolean }),
    extensions: Schema.Record(Schema.String, Schema.Json),
  }),
  instructions: Schema.String,
});

const Listed = Schema.Struct({
  resources: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
});

const CACHE = { resultType: "complete", ttlMs: 300_000, cacheScope: "public" } as const;

/** The instructions an agent without the extension gets: complete, and naming where the guide is. */
export const assertSelfContained = (instructions: string) => {
  assert.doesNotMatch(instructions, /Follow the `manual` skill\.?$/u);
  assert.match(instructions, /`manual` skill at skill:\/\/manual\/SKILL\.md/u);
  assert.match(instructions, /resources\/read/u);
  assert.match(instructions, /manual_setup/u);
  assert.ok(new TextEncoder().encode(instructions).byteLength <= 2048, "instructions stay short");
};

/** initialize, skills/list, skills/get, resources/list and resources/read of the skill. */
export const assertServesSkill = <E, R>(rpc: Rpc<E, R>) =>
  Effect.gen(function* () {
    const repo = yield* repoSkill;

    assert.deepEqual(new TextEncoder().encode(repo.text), new Uint8Array(repo.bytes));

    const init = yield* rpc("initialize", { protocolVersion: "2025-11-25" });

    const { capabilities, instructions } = yield* Schema.decodeUnknownEffect(Initialized)(
      init.result,
    );

    assert.deepEqual(capabilities.extensions[SKILLS_EXTENSION], {});
    assert.equal(capabilities.resources.listChanged, false);
    assertSelfContained(instructions);

    const listed = yield* rpc("skills/list", {});
    const paged = yield* rpc("skills/list", { cursor: "anything" });

    assert.deepEqual(listed.result, { ...CACHE, skills: [repo.skill] });
    assert.deepEqual(paged.result, listed.result, "one page: a cursor changes nothing");

    const got = yield* rpc("skills/get", { uri: SKILL_URI });

    assert.deepEqual(got.result, { ...CACHE, skill: repo.skill });

    const unknown = yield* rpc("skills/get", { uri: "skill://manual/other/SKILL.md" });
    const nameless = yield* rpc("skills/get", {});

    assert.equal(unknown.error?.code, -32602);
    assert.match(unknown.error?.message ?? "", /skill:\/\/manual\/other\/SKILL\.md/u);
    assert.equal(nameless.error?.code, -32602);

    const read = yield* rpc("resources/read", { uri: SKILL_URI });

    assert.deepEqual(read.result, {
      ...CACHE,
      contents: [{ uri: SKILL_URI, mimeType: "text/markdown", text: repo.text }],
    });

    const stray = yield* rpc("resources/read", { uri: "skill://manual/references/GUIDE.md" });

    assert.equal(stray.error?.code, -32602);

    const resources = yield* Effect.flatMap(rpc("resources/list", {}), (answer) =>
      Schema.decodeUnknownEffect(Listed)(answer.result),
    );

    const entry = Arr.findFirst(resources.resources, (resource) => resource["uri"] === SKILL_URI);

    assert.deepEqual(Option.getOrUndefined(entry), {
      uri: SKILL_URI,
      name: "manual",
      title: "Manual skill",
      description: repo.frontmatter["description"],
      mimeType: "text/markdown",
      size: repo.bytes.byteLength,
    });
  });
