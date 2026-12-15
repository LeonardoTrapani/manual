import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const SKILL = readFileSync(
  fileURLToPath(new URL("../skills/manual/SKILL.md", import.meta.url)),
  "utf8",
);

const run = (...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

describe("manual install-skill", () => {
  const dir = mkdtempSync(join(tmpdir(), "manual-skill-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("installs into an empty skills directory and is idempotent", () => {
    const skills = join(dir, "fresh");
    const r = run("install-skill", skills);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(skills, "manual", "SKILL.md"), "utf8"), SKILL);
    const again = run("install-skill", skills);
    assert.equal(again.status, 0);
    assert.match(again.stdout, /already up to date/);
  });

  it("never overwrites an existing, different skill", () => {
    const skills = join(dir, "existing");
    mkdirSync(join(skills, "manual"), { recursive: true });
    writeFileSync(join(skills, "manual", "SKILL.md"), "my own manual skill\n");
    const r = run("install-skill", skills);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /nothing was written/);
    assert.equal(readFileSync(join(skills, "manual", "SKILL.md"), "utf8"), "my own manual skill\n");
  });

  it("the skill triggers only on the structured wake-up or an explicit request", () => {
    // The value contains ": " (manual-wake: v1), so it must be a quoted scalar: a JSON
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
    assert.match(description, /"manual-wake: v1"/);
    assert.match(description, /"manual-session:"/);
    assert.match(description, /explicitly asks/);
    assert.match(description, /Do not use it because a message merely mentions the Nomad/);
    assert.match(SKILL, /t3_thread_configure/);
    assert.match(SKILL, /"includePageImages": true/);
    assert.match(SKILL, /"status": "unresolved"/);
  });
});
