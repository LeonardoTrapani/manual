// Pure part of the lint ratchet: map lines through a unified diff and match diagnostics against a
// reference. No I/O, so compare.test.ts covers it directly.

import * as Option from "effect/Option";

export interface Hunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
}

/** One file of `git diff -U0 -M <ref>`: where it was in the reference and which lines changed. */
export interface FilePatch {
  /** Path in the reference, or none for a file the reference does not have. */
  readonly oldPath: Option.Option<string>;
  /** Path now, or none for a deleted file. */
  readonly newPath: Option.Option<string>;
  readonly hunks: ReadonlyArray<Hunk>;
}

export interface Diagnostic {
  readonly path: string;
  /** 1-based; 0 when the tool gave no location. */
  readonly line: number;
  readonly column: number;
  readonly code: string;
  readonly message: string;
  readonly severity: "error" | "warning";
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

const count = (value: string | undefined): number => (value === undefined ? 1 : Number(value));

/** Undo git's C-style quoting of a path (`"a/caf\303\251.ts"`). */
export function unquotePath(raw: string): string {
  if (!raw.startsWith('"')) return raw;

  const escapes = new Map([
    ["n", 10],
    ["t", 9],
    ['"', 34],
    ["\\", 92],
    ["a", 7],
    ["b", 8],
    ["f", 12],
    ["r", 13],
    ["v", 11],
  ]);

  const bytes: Array<number> = [];
  const body = raw.slice(1, -1);
  let index = 0;

  while (index < body.length) {
    const char = body.charAt(index);

    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      index += 1;
      continue;
    }

    const next = body.charAt(index + 1);
    const octal = /^[0-7]{3}/u.exec(body.slice(index + 1));

    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      index += 4;
      continue;
    }

    bytes.push(escapes.get(next) ?? next.charCodeAt(0));
    index += 2;
  }

  return Buffer.from(bytes).toString("utf8");
}

/** `--- a/x`, `+++ b/x` or `/dev/null`, with the `a/` or `b/` prefix removed. */
function patchPath(line: string, prefix: string): Option.Option<string> {
  const raw = unquotePath(line.slice(4).replace(/\t$/u, ""));

  if (raw === "/dev/null") return Option.none();

  return Option.some(raw.startsWith(prefix) ? raw.slice(prefix.length) : raw);
}

/** Parses `git diff -U0 -M --src-prefix=a/ --dst-prefix=b/` output. */
export function parsePatch(patch: string): ReadonlyArray<FilePatch> {
  const files: Array<FilePatch> = [];

  let current:
    | { oldPath: Option.Option<string>; newPath: Option.Option<string>; hunks: Array<Hunk> }
    | undefined;

  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = { oldPath: Option.none(), newPath: Option.none(), hunks: [] };
      files.push(current);
      continue;
    }

    if (current === undefined) continue;

    const hunk = HUNK.exec(line);

    if (hunk !== null) {
      current.hunks.push({
        oldStart: Number(hunk[1]),
        oldCount: count(hunk[2]),
        newStart: Number(hunk[3]),
        newCount: count(hunk[4]),
      });
      continue;
    }

    // An added "++ x" or removed SQL comment can look like a file header inside a hunk.
    if (current.hunks.length > 0) continue;

    if (line.startsWith("rename from ")) current.oldPath = Option.some(unquotePath(line.slice(12)));
    else if (line.startsWith("rename to "))
      current.newPath = Option.some(unquotePath(line.slice(10)));
    else if (line.startsWith("--- ")) current.oldPath = patchPath(line, "a/");
    else if (line.startsWith("+++ ")) current.newPath = patchPath(line, "b/");
  }

  return files;
}

/**
 * The reference line a current line was copied from unchanged, or none when the line is new or
 * modified. Hunks come from `-U0`, in order.
 */
export function mapLine(hunks: ReadonlyArray<Hunk>, line: number): Option.Option<number> {
  let delta = 0;

  for (const hunk of hunks) {
    const pureDeletion = hunk.newCount === 0;

    if (pureDeletion ? line <= hunk.newStart : line < hunk.newStart) break;

    if (!pureDeletion && line < hunk.newStart + hunk.newCount) return Option.none();
    delta += hunk.oldCount - hunk.newCount;
  }

  return Option.some(line + delta);
}

/** Where a current file was in the reference, and how its lines map; none for a new file. */
interface FileMapping {
  readonly oldPath: string;
  readonly hunks: ReadonlyArray<Hunk>;
}

export interface ReferenceView {
  /** Files the diff touches, keyed by current path. */
  readonly patches: ReadonlyMap<string, FileMapping | "new">;
  /** Current paths that exist only in the subject: untracked or added. */
  readonly newFiles: ReadonlySet<string>;
  readonly diagnostics: ReadonlyArray<Diagnostic>;
}

export function viewOf(
  patch: string,
  untracked: ReadonlyArray<string>,
  diagnostics: ReadonlyArray<Diagnostic>,
): ReferenceView {
  const patches = new Map<string, FileMapping | "new">();

  for (const file of parsePatch(patch)) {
    if (Option.isNone(file.newPath)) continue;
    patches.set(
      file.newPath.value,
      Option.isSome(file.oldPath) ? { oldPath: file.oldPath.value, hunks: file.hunks } : "new",
    );
  }

  return { patches, newFiles: new Set(untracked), diagnostics };
}

const keyOf = (path: string, line: number, diagnostic: Diagnostic): string =>
  JSON.stringify([path, line, diagnostic.column, diagnostic.code, diagnostic.message]);

/** The key the diagnostic would have in the reference, or none when its line is new or changed. */
function referenceKey(view: ReferenceView, diagnostic: Diagnostic): Option.Option<string> {
  if (view.newFiles.has(diagnostic.path)) return Option.none();

  const mapping = view.patches.get(diagnostic.path);

  if (mapping === "new") return Option.none();

  if (mapping === undefined)
    return Option.some(keyOf(diagnostic.path, diagnostic.line, diagnostic));

  if (diagnostic.line === 0) return Option.some(keyOf(mapping.oldPath, 0, diagnostic));

  return Option.map(mapLine(mapping.hunks, diagnostic.line), (line) =>
    keyOf(mapping.oldPath, line, diagnostic),
  );
}

export interface Verdict {
  /** Errors on new or changed lines, in new files, of clean rules, or absent from a reference. */
  readonly blocking: ReadonlyArray<Diagnostic>;
  /** Errors that every reference already had on the same unchanged line. */
  readonly debt: ReadonlyArray<Diagnostic>;
}

const byLocation = (left: Diagnostic, right: Diagnostic): number =>
  left.path.localeCompare(right.path) ||
  left.line - right.line ||
  left.column - right.column ||
  left.code.localeCompare(right.code) ||
  left.message.localeCompare(right.message);

function errorCounts(view: ReferenceView): Map<string, number> {
  const counts = new Map<string, number>();

  for (const diagnostic of view.diagnostics) {
    if (diagnostic.severity !== "error") continue;
    const key = keyOf(diagnostic.path, diagnostic.line, diagnostic);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return counts;
}

/** An error passes only when every reference has the identical error on the same unchanged line. */
export function judge(
  current: ReadonlyArray<Diagnostic>,
  views: ReadonlyArray<ReferenceView>,
): Verdict {
  const remaining = views.map(errorCounts);
  const blocking: Array<Diagnostic> = [];
  const debt: Array<Diagnostic> = [];

  const errors = current
    .filter((diagnostic) => diagnostic.severity === "error")
    .toSorted(byLocation);

  for (const diagnostic of errors) {
    const keys = views.map((view) => referenceKey(view, diagnostic));

    const known =
      views.length > 0 &&
      keys.every((key, index) => Option.isSome(key) && (remaining[index]?.get(key.value) ?? 0) > 0);

    if (!known) {
      blocking.push(diagnostic);
      continue;
    }

    keys.forEach((key, index) => {
      const counts = remaining[index];

      if (Option.isSome(key) && counts !== undefined)
        counts.set(key.value, (counts.get(key.value) ?? 1) - 1);
    });

    debt.push(diagnostic);
  }

  return { blocking, debt };
}
