#!/usr/bin/env node
// The lint ratchet: `pnpm lint:strict` must pass on new code while existing code still carries debt.
// It lints the change (the working tree, or the index with --staged) and each reference commit with
// the change's own lint config, maps every error through `git diff` and fails on any error that a
// reference does not have, identical, on the same unchanged line. So new files, new or changed
// lines and rules that are clean today are held to the full config; untouched debt is reported.
//
// Usage: node tools/lint-ratchet/run.ts [--staged]   gate the working tree (or the index)
//        node tools/lint-ratchet/run.ts base         print the reference commit
//        node tools/lint-ratchet/run.ts integrity    run anti-slop integrity against it
//
// References, every one of which must already have the error:
// - primary: the merge base of HEAD with the target (LINT_RATCHET_TARGET, else BASE, else origin's
//   default branch, else main) when it has oxlint.config.ts. Before the target has one (bootstrap),
//   the first commit after that merge base that adds it. With neither, it stops (exit 2); it never
//   falls back to comparing HEAD with itself.
// - the previous push: LINT_RATCHET_PREVIOUS (CI sets the event's `before`), else the branch's
//   push or upstream ref, when it has the config, the branch tip descends from it and both share the merge
//   base with the target (a rebase or a merged target would make its diff unrelated).
// - HEAD, for --staged, so a commit cannot reintroduce what the previous commit fixed.
//
// A tree is linted once: cache.ts keeps the result of each reference and each index, so the next
// commit, or the push of a clean tree, compares with it instead of linting it again.
//
// Exit codes: 0 no new errors, 1 new errors, 2 the comparison could not run (fail closed).

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

import { isError } from "effect/Predicate";
import { z } from "zod";

import { cleanTree, lintKey, readLint, writeLint } from "./cache.ts";
import { judge, viewOf, type Diagnostic, type ReferenceView } from "./compare.ts";
import {
  git,
  gitTry,
  hasPath,
  isAncestor,
  isShallow,
  mergeBase,
  resolveCommit,
  splitNul,
  subjectOf,
} from "./git.ts";

const CONFIG = "oxlint.config.ts";

/** What decides how code is linted; a reference is linted with the change's copy of each. */
const LINT_CONFIG_PATHS = [
  CONFIG,
  "vite.config.ts",
  "tsconfig.base.json",
  "tsconfig.effect.json",
  "tools/oxlint",
];

/** Package directories whose node_modules a materialized tree borrows. */
const PACKAGE_GLOBS = ["apps", "packages"];

const TARGET_CANDIDATES = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];

const ZERO_SHA = /^0+$/u;

class RatchetError extends Error {
  override readonly name = "RatchetError";
}

interface Reference {
  readonly commit: string;
  readonly why: string;
}

interface Context {
  readonly root: string;
  readonly staged: boolean;
  readonly head: string | undefined;
}

const notice = (message: string): void => {
  console.log(`lint ratchet: ${message}`);
};

const ciWarning = (message: string): void => {
  if (process.env.GITHUB_ACTIONS === "true")
    console.log(`::warning title=lint ratchet::${message}`);
  else notice(message);
};

function target(root: string) {
  const explicit = [process.env.LINT_RATCHET_TARGET, process.env.BASE].find(
    (value) => value !== undefined && value.trim() !== "" && !ZERO_SHA.test(value.trim()),
  );

  for (const ref of explicit === undefined ? TARGET_CANDIDATES : [explicit.trim()]) {
    const commit = resolveCommit(root, ref);

    if (commit !== undefined) return { ref, commit };
  }

  const tried = explicit === undefined ? TARGET_CANDIDATES.join(", ") : explicit;

  throw new RatchetError(
    `no target branch to compare with (tried ${tried}); fetch it or set LINT_RATCHET_TARGET` +
      (isShallow(root) ? " (this clone is shallow: fetch the full history)" : ""),
  );
}

/** The first commit after `base` on HEAD's history that has the lint config. */
function bootstrapCommit(root: string, base: string): string | undefined {
  const commits = git(root, ["rev-list", "--reverse", "--topo-order", `${base}..HEAD`]).split("\n");

  return commits.find((commit) => commit !== "" && hasPath(root, commit, CONFIG));
}

function primaryReference(context: Context): Reference | "bootstrap-in-progress" {
  const { root } = context;

  if (context.head === undefined)
    throw new RatchetError("HEAD has no commit yet; commit the lint setup first");

  const { ref, commit } = target(root);
  const base = mergeBase(root, "HEAD", commit);

  if (base === undefined) {
    throw new RatchetError(
      `HEAD has no merge base with ${ref}` +
        (isShallow(root) ? ": this clone is shallow, fetch the full history (fetch-depth: 0)" : ""),
    );
  }

  if (hasPath(root, base, CONFIG)) return { commit: base, why: `merge base with ${ref}` };

  const first = bootstrapCommit(root, base);

  if (first !== undefined) {
    return {
      commit: first,
      why: `bootstrap: ${ref} has no ${CONFIG} yet, so the first commit after the merge base ${base.slice(0, 12)} that adds it`,
    };
  }

  // The commit being made now adds the config: it becomes the reference for every later change.
  if (context.staged && gitTry(root, ["cat-file", "-e", `:${CONFIG}`]).ok)
    return "bootstrap-in-progress";

  throw new RatchetError(
    `neither the merge base with ${ref} nor any commit after it has ${CONFIG}; commit the lint setup on its own first`,
  );
}

function previousPush(root: string): string | undefined {
  const fromCi = process.env.LINT_RATCHET_PREVIOUS?.trim() ?? "";

  if (fromCi !== "" && !ZERO_SHA.test(fromCi)) return fromCi;

  if (process.env.GITHUB_ACTIONS === "true") return undefined;

  for (const ref of ["@{push}", "@{upstream}"]) {
    if (resolveCommit(root, ref) !== undefined) return ref;
  }

  notice("the branch has no upstream yet, so there is no previous push to compare with");

  return undefined;
}

function extraReferences(context: Context, primary: Reference): ReadonlyArray<Reference> {
  const { root } = context;
  const extras: Array<Reference> = [];
  const previous = previousPush(root);

  if (previous !== undefined) {
    const commit = resolveCommit(root, previous);
    const targetCommit = target(root).commit;
    // GitHub checks out a synthetic merge. Its first parent is the target, so compare
    // branch ancestry at the PR tip instead. Still lint the actual merged tree.
    const tip = process.env.LINT_RATCHET_HEAD?.trim() || "HEAD";

    if (!isAncestor(root, tip, "HEAD"))
      throw new RatchetError(`branch tip ${tip} is missing from this checkout's history`);

    if (commit === undefined) {
      ciWarning(
        `previous push ${previous} is not in this clone (force-pushed or not fetched); not compared`,
      );
    } else if (!hasPath(root, commit, CONFIG)) {
      notice(`previous push ${commit.slice(0, 12)} has no ${CONFIG}; not compared`);
    } else if (
      !isAncestor(root, commit, tip) ||
      mergeBase(root, commit, targetCommit) !== mergeBase(root, tip, targetCommit)
    ) {
      ciWarning(
        `previous push ${commit.slice(0, 12)} was rebased or merged with the target since; not compared`,
      );
    } else {
      extras.push({ commit, why: `previous push (${previous})` });
    }
  }

  if (context.staged && context.head !== undefined && hasPath(root, context.head, CONFIG)) {
    extras.push({ commit: context.head, why: "HEAD" });
  }

  const seen = new Set([primary.commit]);

  return extras.filter((reference) => {
    if (seen.has(reference.commit)) return false;
    seen.add(reference.commit);

    return true;
  });
}

/**
 * Links `source`'s packages into `destination`. A workspace package (apps/cloud's `manual`) is linked
 * to the tree's own copy: the link pnpm made leads to the working tree, whose types are not this
 * tree's.
 */
function linkPackages(from: string, into: string, source: string, destination: string): void {
  mkdirSync(destination, { recursive: true });

  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const path = join(source, entry.name);
    const link = join(destination, entry.name);

    if (entry.isDirectory() && entry.name.startsWith("@")) {
      linkPackages(from, into, path, link);
      continue;
    }

    const real = relative(from, realpathSync(path));
    const inWorkspace = !real.startsWith("..") && !real.split("/").includes("node_modules");
    symlinkSync(inWorkspace ? join(into, real) : path, link);
  }
}

function borrowNodeModules(root: string, into: string): void {
  const from = realpathSync(root);
  const packages = [".", "plugin"];

  for (const parent of PACKAGE_GLOBS) {
    const dir = join(from, parent);

    if (existsSync(dir)) for (const name of readdirSync(dir)) packages.push(join(parent, name));
  }

  for (const pkg of packages) {
    const source = join(from, pkg, "node_modules");
    const destination = join(into, pkg, "node_modules");

    if (existsSync(source) && existsSync(join(into, pkg)) && !existsSync(destination))
      linkPackages(from, into, source, destination);
  }
}

function overlayConfig(from: string, into: string): void {
  for (const path of LINT_CONFIG_PATHS) {
    const destination = join(into, path);
    rmSync(destination, { recursive: true, force: true });

    if (existsSync(join(from, path))) {
      mkdirSync(dirname(destination), { recursive: true });
      cpSync(join(from, path), destination, { recursive: true });
    }
  }
}

function extractCommit(root: string, commit: string, into: string): void {
  const archive = join(into, "..", `${commit}.tar`);
  const fd = openSync(archive, "w");

  try {
    const result = spawnSync("git", ["archive", "--format=tar", commit], {
      cwd: root,
      stdio: ["ignore", fd, "pipe"],
    });

    if (result.error !== undefined || result.status !== 0)
      throw new RatchetError(`git archive ${commit} failed`);
  } finally {
    closeSync(fd);
  }

  mkdirSync(into, { recursive: true });

  const untar = spawnSync("tar", ["-xf", archive, "-C", into], {
    stdio: ["ignore", "ignore", "pipe"],
  });

  if (untar.error !== undefined || untar.status !== 0)
    throw new RatchetError(`unpacking ${commit} failed`);
  rmSync(archive, { force: true });
}

function extractIndex(root: string, into: string): void {
  mkdirSync(into, { recursive: true });
  git(root, ["checkout-index", "--all", `--prefix=${into}/`]);
}

// The part of oxlint's JSON report the ratchet reads.
const LintReport = z.object({
  diagnostics: z.array(
    z.object({
      code: z.string().default(""),
      message: z.string(),
      severity: z.enum(["error", "warning"]),
      filename: z.string().default(""),
      labels: z
        .array(z.object({ span: z.object({ line: z.number(), column: z.number() }) }))
        .default([]),
    }),
  ),
});

function parseReport(text: string, tree: string): ReadonlyArray<Diagnostic> {
  const parsed = z
    .string()
    .transform((value, context) => {
      try {
        return JSON.parse(value);
      } catch {
        context.addIssue({ code: "custom", message: "not JSON" });

        return z.NEVER;
      }
    })
    .pipe(LintReport)
    .safeParse(text);

  if (!parsed.success) {
    throw new RatchetError(
      `lint report in ${tree} is unreadable: ${z.prettifyError(parsed.error)}`,
    );
  }

  return parsed.data.diagnostics.map((entry) => ({
    path: entry.filename,
    line: entry.labels[0]?.span.line ?? 0,
    column: entry.labels[0]?.span.column ?? 0,
    code: entry.code,
    message: entry.message,
    severity: entry.severity,
  }));
}

// A normal run takes seconds; a hung type-aware lint must not hang a hook or CI job forever.
const LINT_TIMEOUT_MS = Number(process.env.LINT_RATCHET_TIMEOUT_MS ?? 300_000);

interface LintRun {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** Runs the lint in its own process group, so a timeout kills effect-tsgo, vp, oxlint and tsrs. */
function runLint(bin: string, tree: string, reportFd: number): Promise<LintRun> {
  if (!Number.isInteger(LINT_TIMEOUT_MS) || LINT_TIMEOUT_MS <= 0 || LINT_TIMEOUT_MS > 2_147_483_647)
    throw new RatchetError("LINT_RATCHET_TIMEOUT_MS must be an integer from 1 to 2147483647");

  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["--tsrs-lint", "vp", "lint", "--format", "json"], {
      cwd: tree,
      stdio: ["ignore", reportFd, "pipe"],
      env: { ...process.env, NO_COLOR: "1" },
      detached: true,
    });

    const stderr: Array<Buffer> = [];
    let stderrBytes = 0;
    let timedOut = false;

    const killGroup = (): void => {
      if (child.pid === undefined) return;

      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (cause) {
        // The group may have exited between the timeout and the signal.
        if (!isError(cause) || !("code" in cause) || cause.code !== "ESRCH") reject(cause);
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, LINT_TIMEOUT_MS);

    child.stderr?.on("data", (chunk: Buffer) => {
      // Keep the first 1 MiB of stderr for the error message; the report goes to a file.
      if (stderrBytes < 1024 * 1024) stderr.push(chunk);
      stderrBytes += chunk.length;
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new RatchetError(`lint could not run: ${error.message}`));
    });

    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stderr: Buffer.concat(stderr).toString("utf8").trim(), timedOut });
    });
  });
}

/** Lints a tree checked out on its own, unless its lint is stored. No key: nothing is stored. */
async function lintOnce(
  root: string,
  key: string | undefined,
  lint: () => Promise<ReadonlyArray<Diagnostic>>,
): Promise<ReadonlyArray<Diagnostic>> {
  const stored = key === undefined ? undefined : readLint(root, key);

  if (stored !== undefined) return stored;

  const diagnostics = await lint();

  if (key !== undefined) writeLint(root, key, diagnostics);

  return diagnostics;
}

/** Lints a tree with its own config; any run that does not end in a parsed report throws. */
async function lintTree(
  root: string,
  tree: string,
  scratch: string,
): Promise<ReadonlyArray<Diagnostic>> {
  const bin = join(root, "node_modules", ".bin", "effect-tsgo");

  if (!existsSync(bin)) throw new RatchetError("effect-tsgo is not installed; run pnpm install");

  const report = join(scratch, `${basename(tree)}.json`);
  const fd = openSync(report, "w");
  let result: LintRun;

  try {
    result = await runLint(bin, tree, fd);
  } finally {
    closeSync(fd);
  }

  if (result.timedOut) {
    throw new RatchetError(
      `lint did not finish within ${LINT_TIMEOUT_MS} ms in ${tree} (LINT_RATCHET_TIMEOUT_MS)`,
    );
  }

  if (result.status !== 0 && result.status !== 1) {
    throw new RatchetError(
      `lint exited with ${String(result.status ?? result.signal)} in ${tree}\n${result.stderr}`,
    );
  }

  const list = parseReport(readFileSync(report, "utf8"), tree);

  if (result.status === 1 && !list.some((diagnostic) => diagnostic.severity === "error")) {
    throw new RatchetError(`lint failed without reporting an error in ${tree}\n${result.stderr}`);
  }

  return list;
}

/** The change compared with one reference: its diff, its untracked files and the reference's errors. */
async function view(
  context: Context,
  subjectTree: string,
  configTree: string | undefined,
  reference: Reference,
  scratch: string,
): Promise<ReferenceView> {
  const { root } = context;

  const key =
    configTree === undefined
      ? undefined
      : lintKey(root, reference.commit, configTree, LINT_CONFIG_PATHS);

  const errors = await lintOnce(root, key, () => {
    const tree = join(scratch, reference.commit);
    extractCommit(root, reference.commit, tree);
    overlayConfig(subjectTree, tree);
    borrowNodeModules(root, tree);

    return lintTree(root, tree, scratch);
  });

  const diffArgs = [
    "diff",
    "-U0",
    "-M",
    "--no-color",
    "--no-ext-diff",
    "--src-prefix=a/",
    "--dst-prefix=b/",
  ];

  const patch = git(
    root,
    context.staged ? [...diffArgs, "--cached", reference.commit] : [...diffArgs, reference.commit],
  );

  const untracked = context.staged
    ? []
    : splitNul(git(root, ["ls-files", "-z", "--others", "--exclude-standard"]));

  return viewOf(patch, untracked, errors);
}

const areaOf = (path: string): string => {
  const [top = "", next] = path.split("/");

  return top === "plugin" && next !== undefined ? `plugin/${next}` : top;
};

function tally(
  diagnostics: ReadonlyArray<Diagnostic>,
  keyOf: (diagnostic: Diagnostic) => string,
): ReadonlyArray<[string, number]> {
  const counts = new Map<string, number>();

  for (const diagnostic of diagnostics)
    counts.set(keyOf(diagnostic), (counts.get(keyOf(diagnostic)) ?? 0) + 1);

  return [...counts].toSorted(
    ([leftKey, left], [rightKey, right]) => right - left || leftKey.localeCompare(rightKey),
  );
}

function report(
  blocking: ReadonlyArray<Diagnostic>,
  debt: ReadonlyArray<Diagnostic>,
  references: ReadonlyArray<Reference>,
): void {
  const github = process.env.GITHUB_ACTIONS === "true";

  for (const diagnostic of blocking) {
    const where = `${diagnostic.path}:${diagnostic.line}:${diagnostic.column}`;
    console.log(`  ${where}  ${diagnostic.code}\n      ${diagnostic.message}`);

    if (github) {
      console.log(
        `::error file=${diagnostic.path},line=${diagnostic.line},col=${diagnostic.column},title=${diagnostic.code}::${diagnostic.message}`,
      );
    }
  }

  const byRule = tally(debt, (diagnostic) => diagnostic.code);
  const byArea = tally(debt, (diagnostic) => areaOf(diagnostic.path));
  notice(
    `${blocking.length} new error(s); ${debt.length} existing error(s) of debt left (pnpm lint:strict lists them)`,
  );

  if (debt.length > 0)
    console.log(`  debt by area: ${byArea.map(([area, n]) => `${area} ${n}`).join(", ")}`);

  const summary = process.env.GITHUB_STEP_SUMMARY;

  if (summary === undefined || summary === "") return;

  const lines = [
    "## Lint ratchet",
    "",
    `References: ${references.map((reference) => `\`${reference.commit.slice(0, 12)}\` (${reference.why})`).join(", ")}`,
    "",
    `**${blocking.length}** new error(s). **${debt.length}** existing error(s) of debt left.`,
    "",
    "| Debt by area | Errors |",
    "| --- | ---: |",
    ...byArea.map(([area, n]) => `| ${area} | ${n} |`),
    "",
    "| Debt by rule | Errors |",
    "| --- | ---: |",
    ...byRule.map(([rule, n]) => `| \`${rule}\` | ${n} |`),
    "",
  ];

  appendFileSync(summary, `${lines.join("\n")}\n`);
}

/**
 * Lints the change. The working tree can hold ignored files that its lint reads, so its result is
 * never stored; a clean one takes the result of the commit it is, if there is one.
 */
async function lintSubject(
  context: Context,
  subjectTree: string,
  staged: string | undefined,
  scratch: string,
): Promise<ReadonlyArray<Diagnostic>> {
  const { root } = context;
  const lint = () => lintTree(root, subjectTree, scratch);

  if (staged !== undefined)
    return lintOnce(root, lintKey(root, staged, staged, LINT_CONFIG_PATHS), lint);

  const clean = cleanTree(root);

  const stored =
    clean === undefined
      ? undefined
      : readLint(root, lintKey(root, clean, clean, LINT_CONFIG_PATHS));

  return stored ?? lint();
}

/** The tree whose lint config this run uses, or undefined when that config is not in git as it is. */
function configTreeOf(context: Context, staged: string | undefined): string | undefined {
  if (staged !== undefined) return staged;

  const changed = git(context.root, ["status", "--porcelain", "--", ...LINT_CONFIG_PATHS]);

  return changed.trim() === "" ? context.head : undefined;
}

async function gate(context: Context): Promise<number> {
  const primary = primaryReference(context);

  if (primary === "bootstrap-in-progress") {
    notice(
      `bootstrap: this commit adds ${CONFIG} and becomes the reference for later changes; run pnpm lint:strict for the full list`,
    );

    return 0;
  }

  const references = [primary, ...extraReferences(context, primary)];

  for (const reference of references)
    notice(`reference ${subjectOf(context.root, reference.commit)} — ${reference.why}`);

  const cleanHead =
    context.head === primary.commit && git(context.root, ["status", "--porcelain"]).trim() === "";

  if (cleanHead)
    notice(
      "HEAD is the reference itself (the bootstrap commit): nothing changed since, nothing to compare",
    );

  const scratch = mkdtempSync(join(tmpdir(), "manual-lint-ratchet-"));

  try {
    const { root } = context;
    const subjectTree = context.staged ? join(scratch, "index") : root;
    const staged = context.staged ? git(root, ["write-tree"]).trim() : undefined;
    const configTree = configTreeOf(context, staged);

    if (context.staged) {
      extractIndex(root, subjectTree);
      borrowNodeModules(root, subjectTree);
    }

    const views: Array<ReferenceView> = [];

    // One at a time: each lint already uses every core.
    for (const reference of references)
      views.push(await view(context, subjectTree, configTree, reference, scratch));

    const { blocking, debt } = judge(
      await lintSubject(context, subjectTree, staged, scratch),
      views,
    );

    report(blocking, debt, references);

    return blocking.length > 0 ? 1 : 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function integrity(context: Context): number {
  const primary = primaryReference(context);

  if (primary === "bootstrap-in-progress") return 0;
  notice(`integrity against ${subjectOf(context.root, primary.commit)} — ${primary.why}`);

  const result = spawnSync(
    process.execPath,
    [join(context.root, "tools/oxlint/anti-slop/integrity/run.ts"), "--base", primary.commit],
    { cwd: context.root, stdio: "inherit" },
  );

  if (result.error !== undefined)
    throw new RatchetError(`integrity could not run: ${result.error.message}`);

  return result.status ?? 2;
}

async function main(args: ReadonlyArray<string>): Promise<number> {
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const head = resolveCommit(root, "HEAD");
  const [command = "gate", ...rest] = args;
  const staged = command === "--staged" || rest.includes("--staged");
  const context: Context = { root, staged, head };

  if (command === "base") {
    const primary = primaryReference(context);

    if (primary === "bootstrap-in-progress") throw new RatchetError("no committed reference yet");
    console.log(primary.commit);

    return 0;
  }

  if (command === "integrity") return integrity(context);

  if (command === "gate" || command === "--staged") return gate(context);
  console.error("usage: node tools/lint-ratchet/run.ts [--staged | base | integrity]");

  return 2;
}

try {
  process.exit(await main(process.argv.slice(2)));
} catch (error) {
  console.error(`lint ratchet: ${isError(error) ? error.message : String(error)}`);
  process.exit(2);
}
