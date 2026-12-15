import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as Option from "effect/Option";

import { judge, mapLine, parsePatch, unquotePath, viewOf, type Diagnostic } from "./compare.ts";

const error = (path: string, line: number, code = "anti-slop(no-instanceof)"): Diagnostic => ({
  path,
  line,
  column: 3,
  code,
  message: `${code} message`,
  severity: "error",
});

const patchOf = (...lines: ReadonlyArray<string>): string => `${lines.join("\n")}\n`;

// src/a.ts: line 2 changed, two lines inserted after old line 5, old line 9 deleted.
const EDIT = patchOf(
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -2 +2 @@",
  "-old",
  "+new",
  "@@ -5,0 +6,2 @@",
  "+added one",
  "+added two",
  "@@ -9 +10,0 @@",
  "-gone",
);

describe("lint ratchet: line mapping", () => {
  const [file] = parsePatch(EDIT);
  const hunks = file?.hunks ?? [];

  it("maps unchanged lines through insertions and deletions, and not changed ones", () => {
    assert.deepEqual(mapLine(hunks, 1), Option.some(1));
    assert.deepEqual(mapLine(hunks, 2), Option.none());
    assert.deepEqual(mapLine(hunks, 5), Option.some(5));
    assert.deepEqual(mapLine(hunks, 6), Option.none());
    assert.deepEqual(mapLine(hunks, 7), Option.none());
    assert.deepEqual(mapLine(hunks, 8), Option.some(6));
    assert.deepEqual(mapLine(hunks, 10), Option.some(8));
    assert.deepEqual(mapLine(hunks, 11), Option.some(10));
  });

  it("distinguishes file headers from hunk content in paths with spaces", () => {
    const path = "src/my file.ts";

    const patch = patchOf(
      `diff --git a/${path} b/${path}`,
      `--- a/${path}\t`,
      `+++ b/${path}\t`,
      "@@ -1 +1 @@",
      "--- old SQL comment",
      "+++ x;",
      "@@ -4 +4 @@",
      "-old",
      "+new",
    );

    const diagnostics = [error(path, 1), error(path, 2), error(path, 4)];
    const verdict = judge(diagnostics, [viewOf(patch, [], diagnostics)]);

    assert.deepEqual(
      verdict.blocking.map((item) => item.line),
      [1, 4],
    );
    assert.deepEqual(
      verdict.debt.map((item) => item.line),
      [2],
    );
  });

  it("reads renames, added files and quoted paths", () => {
    const files = parsePatch(
      patchOf(
        "diff --git a/old.ts b/new.ts",
        "similarity index 90%",
        "rename from old.ts",
        "rename to new.ts",
        "--- a/old.ts",
        "+++ b/new.ts",
        "@@ -3 +3 @@",
        "diff --git a/added.ts b/added.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/added.ts",
        "@@ -0,0 +1,4 @@",
      ),
    );

    assert.deepEqual(
      files.map((file) => [file.oldPath, file.newPath]),
      [
        [Option.some("old.ts"), Option.some("new.ts")],
        [Option.none(), Option.some("added.ts")],
      ],
    );

    assert.equal(unquotePath('"a/caf\\303\\251 \\"x\\".ts"'), 'a/café "x".ts');
  });
});

describe("lint ratchet: judging errors against references", () => {
  const reference = viewOf(
    EDIT,
    [],
    [error("src/a.ts", 8), error("src/a.ts", 2), error("src/b.ts", 4)],
  );

  it("keeps an identical error on an unchanged line as debt", () => {
    const verdict = judge([error("src/a.ts", 10), error("src/b.ts", 4)], [reference]);
    assert.equal(verdict.blocking.length, 0);
    assert.equal(verdict.debt.length, 2);
  });

  it("blocks errors on new or changed lines, in new files, of clean rules and new on unchanged lines", () => {
    const withNewFile = viewOf(EDIT, ["src/new.ts"], reference.diagnostics);

    const verdict = judge(
      [
        error("src/a.ts", 2),
        error("src/a.ts", 6),
        error("src/new.ts", 1),
        error("src/b.ts", 4, "typescript(no-explicit-any)"),
        error("src/b.ts", 5),
      ],
      [withNewFile],
    );

    assert.deepEqual(
      verdict.blocking.map((diagnostic) => `${diagnostic.path}:${diagnostic.line}`),
      ["src/a.ts:2", "src/a.ts:6", "src/b.ts:4", "src/b.ts:5", "src/new.ts:1"],
    );
  });

  it("blocks an error that any reference lacks, and duplicates beyond the reference's count", () => {
    const fixedSince = viewOf("", [], []);
    assert.equal(judge([error("src/b.ts", 4)], [reference, fixedSince]).blocking.length, 1);
    assert.equal(
      judge([error("src/b.ts", 4), error("src/b.ts", 4)], [reference]).blocking.length,
      1,
    );
  });

  it("blocks every error when there is no reference, and ignores warnings", () => {
    assert.equal(judge([error("src/b.ts", 4)], []).blocking.length, 1);

    const warning: Diagnostic = { ...error("src/b.ts", 9), severity: "warning" };
    assert.deepEqual(judge([warning], [reference]), { blocking: [], debt: [] });
  });
});
