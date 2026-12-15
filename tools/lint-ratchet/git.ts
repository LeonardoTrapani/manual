import { spawnSync } from "node:child_process";

// Diffs and file lists of a large tree stay well under this; past it git's output is cut and the
// ratchet stops instead of judging a partial diff.
const MAX_OUTPUT = 512 * 1024 * 1024;

class GitError extends Error {
  override readonly name = "GitError";
}

export interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs git; throws only when git could not run or its output overflowed. */
export function gitTry(cwd: string, args: ReadonlyArray<string>): GitResult {
  const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_OUTPUT,
  });

  if (result.error !== undefined)
    throw new GitError(`git ${args.join(" ")}: ${result.error.message}`);

  return { ok: result.status === 0, stdout: result.stdout, stderr: result.stderr };
}

/** Runs git and returns its stdout; throws when it fails. */
export function git(cwd: string, args: ReadonlyArray<string>): string {
  const result = gitTry(cwd, args);

  if (!result.ok) throw new GitError(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);

  return result.stdout;
}

export const resolveCommit = (cwd: string, ref: string): string | undefined => {
  const result = gitTry(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);

  return result.ok ? result.stdout.trim() : undefined;
};

export const hasPath = (cwd: string, commit: string, path: string): boolean =>
  gitTry(cwd, ["cat-file", "-e", `${commit}:${path}`]).ok;

export const isAncestor = (cwd: string, ancestor: string, commit: string): boolean =>
  gitTry(cwd, ["merge-base", "--is-ancestor", ancestor, commit]).ok;

export const mergeBase = (cwd: string, left: string, right: string): string | undefined => {
  const result = gitTry(cwd, ["merge-base", left, right]);

  return result.ok ? result.stdout.trim() : undefined;
};

export const isShallow = (cwd: string): boolean =>
  gitTry(cwd, ["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true";

export const subjectOf = (cwd: string, commit: string): string =>
  git(cwd, ["log", "-1", "--format=%h %s", commit]).trim();

/** NUL-separated git output as a list, without the trailing empty entry. */
export const splitNul = (output: string): ReadonlyArray<string> =>
  output.split("\0").filter((entry) => entry !== "");
