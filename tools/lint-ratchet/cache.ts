// Finished lints, kept in the repository's shared git directory, so every worktree reuses them. The
// same commits are linted over and over: the merge base by each run on a branch, and HEAD by the
// commit after the one whose index had that very tree. Only trees checked out on their own
// are stored: everything their lint reads is in the key.

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import type { Diagnostic } from "./compare.ts";
import { git, gitTry } from "./git.ts";

/** Raise it when the ratchet reads or runs the lint in another way. */
const VERSION = 1;

const KEEP_MS = 14 * 24 * 60 * 60 * 1000;

/** What pnpm really installed, which can differ from the lockfile of the commit. */
const INSTALLED = ["node_modules/.pnpm/lock.yaml", "plugin/node_modules/.pnpm/lock.yaml"];

const Diagnostics = z.array(
  z.object({
    path: z.string(),
    line: z.number(),
    column: z.number(),
    code: z.string(),
    message: z.string(),
    severity: z.enum(["error", "warning"]),
  }),
);

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * Names the lint of `tree` (a git tree or commit) with the lint config of `configTree`: the content
 * of both, the installed packages, and the platform.
 */
export function lintKey(
  root: string,
  tree: string,
  configTree: string,
  configPaths: ReadonlyArray<string>,
): string {
  const installed = INSTALLED.map((path) => {
    const file = join(root, path);

    return existsSync(file) ? digest(readFileSync(file, "utf8")) : "none";
  });

  return digest(
    JSON.stringify([
      VERSION,
      git(root, ["rev-parse", "--verify", `${tree}^{tree}`]).trim(),
      git(root, ["ls-tree", "--full-tree", configTree, "--", ...configPaths]),
      installed,
      process.version,
      process.platform,
      process.arch,
    ]),
  );
}

function directory(root: string): string {
  const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();

  return join(common, "lint-ratchet");
}

/** The stored lint, or undefined when there is none that can be read: lint again. */
export function readLint(root: string, key: string): ReadonlyArray<Diagnostic> | undefined {
  const file = join(directory(root), `${key}.json`);

  if (!existsSync(file)) return undefined;

  try {
    return Diagnostics.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

/** Stores a finished lint and drops the old ones. Runs in parallel never see half a file. */
export function writeLint(
  root: string,
  key: string,
  diagnostics: ReadonlyArray<Diagnostic>,
  now: number = Date.now(),
): void {
  const into = directory(root);
  mkdirSync(into, { recursive: true });

  for (const name of readdirSync(into)) {
    const file = join(into, name);
    const stat = statSync(file, { throwIfNoEntry: false });

    if (stat !== undefined && now - stat.mtimeMs > KEEP_MS) rmSync(file, { force: true });
  }

  const partial = join(into, `${key}.${randomUUID()}.tmp`);
  writeFileSync(partial, JSON.stringify(diagnostics));
  renameSync(partial, join(into, `${key}.json`));
}

/** The tree of HEAD when the working tree is exactly that, untracked files included. */
export function cleanTree(root: string): string | undefined {
  if (git(root, ["status", "--porcelain"]).trim() !== "") return undefined;

  const head = gitTry(root, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"]);

  return head.ok ? head.stdout.trim() : undefined;
}
