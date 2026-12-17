import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

const BIN = fileURLToPath(new URL("../bin/manual.js", import.meta.url));

const SKILL = await Effect.runPromise(
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(fileURLToPath(new URL("../skills/manual/SKILL.md", import.meta.url))),
  ).pipe(Effect.provide(NodeServices.layer)),
);

describe("manual", () => {
  it("tells whoever starts the removed Node server where Manual runs now", () => {
    const removed = Arr.map([["serve"], ["t3-login"], ["install-skill", "skills"]], (args) =>
      spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8" }),
    );

    assert.deepEqual(
      Arr.map(removed, ({ status }) => status),
      [1, 1, 1],
    );
    assert.ok(
      Arr.every(removed, ({ stderr }) =>
        Str.includes(
          "The Node standalone server was removed. Self-host on your own Cloudflare account: see docs/SETUP.md.",
        )(stderr),
      ),
    );
  });

  it("the skill triggers only on a Manual event or an explicit request", () => {
    // The value contains ": " (for example: …), so it must be a quoted scalar: a JSON
    // string on one line is a valid YAML double-quoted scalar.
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(SKILL)![1]!;
    assert.deepEqual(
      frontmatter.split("\n").map((l) => l.split(":")[0]),
      ["name", "description"],
      "two single-line keys",
    );
    const raw = /^description: (.*)$/m.exec(frontmatter)![1]!;
    assert.ok(
      raw.startsWith('"') && raw.endsWith('"'),
      "the description is a double-quoted scalar",
    );
    const description = JSON.parse(raw) as string;
    assert.equal(typeof description, "string");
    assert.match(description, /MCP event from the Manual server, such as "annotation.created"/);
    assert.doesNotMatch(SKILL, /T3|threadId|manual-wake/);
    assert.match(description, /explicitly asks/);
    assert.match(description, /Do not use it because a message merely mentions the Nomad/);
    assert.match(SKILL, /"includePageImages": true/);
    assert.match(SKILL, /"status": "unresolved"/);
  });
});
