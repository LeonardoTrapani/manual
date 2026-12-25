import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { cleanTree, lintKey, readLint, writeLint } from "./cache.ts";
import type { Diagnostic } from "./compare.ts";
import { git } from "./git.ts";

const CONFIG = ["oxlint.config.ts"];

const found: ReadonlyArray<Diagnostic> = [
  { path: "a.ts", line: 1, column: 2, code: "rule", message: "message", severity: "error" },
];

const DAY_MS = 24 * 60 * 60 * 1000;

describe("lint ratchet: stored lints", () => {
  const root = mkdtempSync(join(tmpdir(), "manual-lint-cache-"));
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);

  const commit = (): string => {
    git(root, ["add", "-A"]);
    git(root, [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "change",
    ]);

    return git(root, ["rev-parse", "HEAD"]).trim();
  };

  after(() => rmSync(root, { recursive: true, force: true }));

  git(root, ["init", "-q"]);
  write(".gitignore", "node_modules/\n");
  write("a.ts", "one");
  write("oxlint.config.ts", "strict");
  const first = commit();

  it("names an index and the commit made from it alike, and tells other code and config apart", () => {
    write("a.ts", "two");
    git(root, ["add", "-A"]);
    const index = git(root, ["write-tree"]).trim();
    const staged = lintKey(root, index, index, CONFIG);
    const second = commit();
    assert.equal(lintKey(root, second, second, CONFIG), staged);
    assert.notEqual(lintKey(root, first, first, CONFIG), staged);

    write("oxlint.config.ts", "stricter");
    const third = commit();
    assert.notEqual(lintKey(root, second, third, CONFIG), staged);
  });

  it("asks for a new lint when other packages are installed", () => {
    const before = lintKey(root, first, first, CONFIG);
    mkdirSync(join(root, "node_modules/.pnpm"), { recursive: true });
    write("node_modules/.pnpm/lock.yaml", "other");
    assert.notEqual(lintKey(root, first, first, CONFIG), before);
  });

  it("returns what was stored, and nothing for an unknown or damaged entry", () => {
    assert.equal(readLint(root, "known"), undefined);
    writeLint(root, "known", found);
    assert.deepEqual(readLint(root, "known"), found);
    writeFileSync(join(root, ".git/lint-ratchet/known.json"), '[{"path":');
    assert.equal(readLint(root, "known"), undefined);
  });

  it("drops lints older than two weeks", () => {
    writeLint(root, "old", found);
    writeLint(root, "new", found, Date.now() + 15 * DAY_MS);
    assert.deepEqual(readdirSync(join(root, ".git/lint-ratchet")), ["new.json"]);
  });

  it("knows a clean working tree from one with changed or untracked files", () => {
    assert.equal(cleanTree(root), git(root, ["rev-parse", "HEAD^{tree}"]).trim());
    write("b.ts", "untracked");
    assert.equal(cleanTree(root), undefined);
  });
});
