// What an uploaded PDF is checked for while its bytes stream past, and the one file a picker form
// sends. Both keep a bounded window of the bytes, never the whole file: a 50 MiB upload costs the
// same few kilobytes here as a small one (workerd gives an isolate 128 MB).

import { Option, Result } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { AppError } from "../core/errors.ts";
import { createSha256 } from "../core/ids.ts";

/** Where the header must start, and where the end-of-file marker must be. */
const HEADER_WINDOW = 1024;

const TAIL_WINDOW = 2048;

/** The most of one object's dictionary read for its type and count. */
const OBJECT_WINDOW = 64 * 1024;

/** Kept between pieces, so that a keyword cut in two is still found. */
const CARRY = 32;

/**
 * What the scan meets between objects: where an object (its number in the group) or a trailer
 * starts, an `endobj` or `endstream` that no object it read ends with, or a comment, read past
 * whole so that nothing written in it is taken for an object. Every token is bounded and an object
 * number starts after a non-digit, so a long run of digits or spaces costs each position a few
 * steps, not a backtrack over the whole run.
 */
const HEADER =
  /(?<!\d)(\d{1,10})\s{1,16}\d{1,5}\s{1,16}obj\b|\btrailer\b|\b(endobj|endstream)\b|%[^\r\n]*/gu;

/** Where a stream's data ends: the scan does not look inside it. */
const STREAM_END = /\bendstream\b/gu;

const LINE_END = /[\r\n]/gu;

const OBJECT_END = /\bendobj\b|\bstream\b|\bstartxref\b/gu;

/** The most `/Page` objects remembered: past it the count is left to the tablet. */
const MAX_PAGE_OBJECTS = 20_000;

/** PDF whitespace: NUL, tab, line feed, form feed, carriage return, space. */
const WHITESPACE = "\0\t\n\f\r ";

/** Characters that end a name or a word. */
const DELIMITERS = `${WHITESPACE}()<>[]{}/%`;

/** One token of a dictionary: comments and whitespace are not tokens. */
type Token =
  | { readonly kind: "open" | "close" | "openArray" | "closeArray" | "string" }
  | { readonly kind: "word"; readonly text: string }
  | {
      readonly kind: "name";
      /** With its `#xx` escapes decoded: `/Par#65nt` is `/Parent`. */
      readonly text: string;
      readonly escaped: boolean;
    };

/** A name's text with its `#xx` escapes decoded. */
const decodedName = (raw: string) => {
  const [first = "", ...escapes] = Str.split("#")(raw);

  return Arr.join(
    [
      first,
      ...Arr.map(escapes, (piece) => {
        const code = Number.parseInt(Str.slice(0, 2)(piece), 16);

        return Number.isNaN(code)
          ? `#${piece}`
          : `${String.fromCharCode(code)}${Str.slice(2)(piece)}`;
      }),
    ],
    "",
  );
};

/** Where the run of regular characters that starts at `from` ends. */
const regularEnd = (text: string, from: number) => {
  let at = from;

  while (at < text.length && !Str.includes(text[at] ?? "")(DELIMITERS)) at += 1;

  return at;
};

/** Where the literal string that opens at `from` ends (after its `)`), or -1 when it does not. */
const literalEnd = (text: string, from: number) => {
  let depth = 0;
  let at = from;

  while (at < text.length) {
    const char = text[at];

    if (char === "\\") at += 2;
    else {
      if (char === "(") depth += 1;

      if (char === ")") depth -= 1;

      at += 1;

      if (depth === 0) return at;
    }
  }

  return -1;
};

/**
 * The tokens of a dictionary's text, comments and strings read as such so that nothing in them is
 * taken for a key. None when a string does not end or a delimiter is out of place.
 */
const tokensOf = (text: string): Option.Option<ReadonlyArray<Token>> => {
  const tokens: Array<Token> = [];
  let at = 0;

  while (at < text.length) {
    const char = text[at] ?? "";
    const next = text[at + 1] ?? "";

    if (Str.includes(char)(WHITESPACE)) {
      at += 1;
    } else if (char === "%") {
      while (at < text.length && text[at] !== "\r" && text[at] !== "\n") at += 1;

      // A comment runs to the end of its line: one that runs to the end of the text held the word
      // that ended it.
      if (at >= text.length) return Option.none();
    } else if (char === "(") {
      const end = literalEnd(text, at);

      if (end === -1) return Option.none();

      tokens.push({ kind: "string" });
      at = end;
    } else if (char === "<" && next === "<") {
      tokens.push({ kind: "open" });
      at += 2;
    } else if (char === ">" && next === ">") {
      tokens.push({ kind: "close" });
      at += 2;
    } else if (char === "<") {
      const end = Option.getOrElse(Str.indexOf(">")(Str.slice(at)(text)), () => -1);

      if (end === -1) return Option.none();

      tokens.push({ kind: "string" });
      at += end + 1;
    } else if (char === "[" || char === "{") {
      tokens.push({ kind: "openArray" });
      at += 1;
    } else if (char === "]" || char === "}") {
      tokens.push({ kind: "closeArray" });
      at += 1;
    } else if (char === "/") {
      const end = regularEnd(text, at + 1);

      const raw = Str.slice(at, end)(text);

      tokens.push({ kind: "name", text: decodedName(raw), escaped: Str.includes("#")(raw) });
      at = end;
    } else if (char === ")" || char === ">") {
      return Option.none();
    } else {
      const end = regularEnd(text, at);

      tokens.push({ kind: "word", text: Str.slice(at, end)(text) });
      at = end;
    }
  }

  return Option.some(tokens);
};

const INTEGER = /^\d{1,10}$/u;

/** What a value of the dictionary is, as far as a page tree root needs to know. */
type Value =
  | { readonly kind: "integer"; readonly value: number }
  | { readonly kind: "name"; readonly text: string }
  | { readonly kind: "other" };

/** The value that starts at token `at`, and the token after it; none when it is malformed. */
const valueAt = (
  tokens: ReadonlyArray<Token>,
  at: number,
): Option.Option<readonly [Value, number]> => {
  const token = tokens[at];

  if (token === undefined) return Option.none();

  if (token.kind === "open" || token.kind === "openArray") {
    // A nested dictionary or array, read past whole: nothing in it is the root's.
    let depth = 0;
    let index = at;

    while (index < tokens.length) {
      const kind = tokens[index]?.kind;

      if (kind === "open" || kind === "openArray") depth += 1;

      if (kind === "close" || kind === "closeArray") depth -= 1;

      index += 1;

      if (depth === 0) return Option.some([{ kind: "other" }, index]);
    }

    return Option.none();
  }

  if (token.kind === "name") return Option.some([{ kind: "name", text: token.text }, at + 1]);

  if (token.kind === "string") return Option.some([{ kind: "other" }, at + 1]);

  if (token.kind !== "word") return Option.none();

  const generation = tokens[at + 1];
  const reference = tokens[at + 2];

  // `n g R`: a reference, whatever stood between its tokens.
  if (
    INTEGER.test(token.text) &&
    generation?.kind === "word" &&
    INTEGER.test(generation.text) &&
    reference?.kind === "word" &&
    reference.text === "R"
  ) {
    return Option.some([{ kind: "other" }, at + 3]);
  }

  return INTEGER.test(token.text)
    ? Option.some([{ kind: "integer", value: Number(token.text) }, at + 1])
    : Option.some([{ kind: "other" }, at + 1]);
};

/** What a page tree root's own keys say: its type, whether it has a parent, and its count. */
interface PageTree {
  readonly type: Option.Option<string>;
  readonly parent: boolean;
  /** A plain positive integer given once; none for a reference, anything else, or two counts. */
  readonly count: Option.Option<number>;
}

/**
 * The top-level keys of an object's dictionary, read token by token. None when it is not read to
 * its end (cut off, or malformed): then nothing in it can be relied on.
 */
const pageTreeOf = (dictionary: string): Option.Option<PageTree> =>
  Option.flatMap(tokensOf(dictionary), (tokens) => {
    if (tokens[0]?.kind !== "open") return Option.none();

    let type = Option.none<string>();
    let parent = false;
    const counts: Array<Value> = [];
    let at = 1;

    for (;;) {
      const key = tokens[at];

      if (key?.kind === "close") break;

      if (key?.kind !== "name") return Option.none();

      const value = valueAt(tokens, at + 1);

      if (Option.isNone(value)) return Option.none();

      const [read, next] = value.value;

      if (key.text === "/Type" && read.kind === "name") type = Option.some(read.text);

      if (key.text === "/Parent") parent = true;

      if (key.text === "/Count") counts.push(read);

      at = next;
    }

    const [only] = counts;

    const count =
      counts.length === 1 && only?.kind === "integer" && only.value > 0
        ? Option.some(only.value)
        : Option.none<number>();

    return Option.some({ type, parent, count });
  });

/** What the server learns of a PDF without keeping it. */
export interface PdfFacts {
  readonly sha256: string;
  readonly byteLength: number;
  /** Pages, when a bounded look at the file can tell; none for a page tree in object streams. */
  readonly pageCount: Option.Option<number>;
}

const refused = (status: number, code: string, message: string) =>
  new AppError({ status, code, message });

export const pdfTooLarge = (limit: number) =>
  refused(
    413,
    "pdf_too_large",
    `The PDF is larger than ${limit} bytes (${limit / 1024 / 1024} MiB)`,
  );

/** Nothing arrived. Said as plainly as the picker says it: a person may read this one too. */
export const pdfEmpty = () =>
  refused(422, "pdf_empty", "This file is empty. Choose a PDF and send it again.");

const notAPdf = () =>
  refused(415, "not_a_pdf", "This is not a PDF: its first 1024 bytes have no %PDF- header");

/** One byte per character, so that the PDF's ASCII keywords can be matched as text. */
const latin1 = (bytes: Uint8Array) =>
  Arr.join(
    Arr.map(Arr.range(0, Math.ceil(bytes.byteLength / 4096) - 1), (part) =>
      String.fromCharCode(...bytes.subarray(part * 4096, (part + 1) * 4096)),
    ),
    "",
  );

/** The bytes of an ASCII keyword. */
const ascii = (text: string) => new TextEncoder().encode(text);

const concat = (left: Uint8Array, right: Uint8Array) => {
  const joined = new Uint8Array(left.byteLength + right.byteLength);

  joined.set(left);
  joined.set(right, left.byteLength);

  return joined;
};

/** The last `size` bytes of `left` followed by `right`. */
const lastBytes = (left: Uint8Array, right: Uint8Array, size: number) =>
  right.byteLength >= size
    ? right.slice(right.byteLength - size)
    : concat(left.subarray(Math.max(0, left.byteLength - (size - right.byteLength))), right);

/** Where `needle` starts in `haystack` at `from` or after; -1 when it does not. */
const indexOfBytes = (haystack: Uint8Array, needle: Uint8Array, from = 0): number => {
  const first = needle[0];

  if (first === undefined) return from;

  const last = haystack.byteLength - needle.byteLength;

  for (let at = haystack.indexOf(first, from); at !== -1 && at <= last;) {
    let matched = 1;

    while (matched < needle.byteLength && haystack[at + matched] === needle[matched]) matched += 1;

    if (matched === needle.byteLength) return at;

    at = haystack.indexOf(first, at + 1);
  }

  return -1;
};

interface ObjectFacts {
  /**
   * The `/Count` of the latest page tree root (a `/Pages` without `/Parent`): none until one is
   * read, or when the latest one's count is indirect, missing or not positive.
   */
  lastRoot: Option.Option<Option.Option<number>>;
  /** Object numbers of `/Page` dictionaries: one object written again by an update counts once. */
  readonly pages: Set<string>;
  /** More `/Page` objects than are remembered: they no longer tell the count. */
  pagesOverflow: boolean;
  objectStreams: boolean;
  encrypted: boolean;
  /**
   * The scan may have been led astray (an object that ends inside a string or a comment, an
   * `endobj` or `endstream` out of place, a stream that does not end) or a page tree name is
   * escaped: the count is then left to the tablet, as a wrong one would refuse a valid PDF.
   */
  uncertain: boolean;
}

/** Names that say what a page tree is: escaped, they are not taken at their word. */
const TREE_NAMES = new Set(["/Type", "/Pages", "/Page", "/Parent", "/Count", "/Kids"]);

/** What one object's dictionary (or a trailer, with no object number) says. */
const analyse = (facts: ObjectFacts, object: Option.Option<string>, dictionary: string) => {
  const tokens = tokensOf(dictionary);

  if (
    Option.isNone(tokens) ||
    Arr.some(
      tokens.value,
      (token) => token.kind === "name" && token.escaped && TREE_NAMES.has(token.text),
    )
  ) {
    facts.uncertain = true;
  }

  if (Option.isNone(object)) {
    if (/\/Encrypt\b/u.test(dictionary)) facts.encrypted = true;

    return;
  }

  if (/\/Type\s*\/XRef\b/u.test(dictionary) && /\/Encrypt\b/u.test(dictionary)) {
    facts.encrypted = true;
  }

  if (/\/Type\s*\/ObjStm\b/u.test(dictionary)) facts.objectStreams = true;

  if (/\/Type\s*\/Pages\b/u.test(dictionary)) {
    const tree = pageTreeOf(dictionary);

    // Not read to its end: a root, unless it names a parent, whose count is not told.
    if (Option.isNone(tree)) {
      if (!/\/Parent\b/u.test(dictionary)) facts.lastRoot = Option.some(Option.none());

      return;
    }

    if (Option.contains(tree.value.type, "/Pages")) {
      if (!tree.value.parent) facts.lastRoot = Option.some(tree.value.count);

      return;
    }

    // `/Type /Pages` only in a comment, a string or a nested dictionary: not a page tree.
  }

  if (/\/Type\s*\/Page\b/u.test(dictionary)) {
    if (facts.pages.size >= MAX_PAGE_OBJECTS) facts.pagesOverflow = true;
    else facts.pages.add(object.value);
  }
};

/**
 * Watches a PDF stream past: its digest, its length (refused past `maxBytes`), its header, its
 * end-of-file marker, an encryption dictionary (best effort) and its page count where a bounded
 * look at its objects tells it: the last page tree root's `/Count` (an incremental update writes
 * the root again), else the distinct `/Page` objects when no object stream can hide others. A root
 * whose count is indirect or not positive, or too many pages to remember, leave the count unknown:
 * the tablet's own count then applies.
 */
export const pdfScanner = (maxBytes: number) => {
  const hash = createSha256();

  const facts: ObjectFacts = {
    lastRoot: Option.none(),
    pages: new Set(),
    pagesOverflow: false,
    objectStreams: false,
    encrypted: false,
    uncertain: false,
  };

  let byteLength = 0;
  let head = new Uint8Array(0);
  let tail = new Uint8Array(0);
  let carry = "";
  // How much of the carried object's dictionary was already searched for its end: a dictionary
  // that arrives in many small pieces is searched once, not again with every piece.
  let searched = 0;
  // Inside a stream's data, which is read past to its `endstream`; then its `endobj` is due.
  let inStream = false;
  let endobjDue = false;
  // Inside a comment that went on past the last piece: read past to the end of its line.
  let inComment = false;

  /** Where `pattern` next matches in `text` at or after `from`. */
  const next = (pattern: RegExp, text: string, from: number) => {
    pattern.lastIndex = from;

    return pattern.exec(text);
  };

  const scan = (incoming: string, final: boolean) => {
    const text = carry + incoming;
    const resume = searched;
    let at = 0;

    searched = 0;
    carry = "";

    for (;;) {
      if (inComment) {
        const end = next(LINE_END, text, at);

        if (end === null) return;

        inComment = false;
        at = end.index;
      }

      if (inStream) {
        const end = next(STREAM_END, text, at);

        if (end === null) {
          // A stream that never ends: what follows it can not be told.
          if (final) facts.uncertain = true;
          else carry = Str.slice(Math.max(at, text.length - CARRY))(text);

          return;
        }

        inStream = false;
        endobjDue = true;
        at = end.index + end[0].length;
      }

      const header = next(HEADER, text, at);

      if (header === null) {
        if (!final) carry = Str.slice(Math.max(at, text.length - CARRY))(text);
        else if (endobjDue) facts.uncertain = true;

        return;
      }

      const found = header[0];

      if (Str.startsWith("%")(found)) {
        if (header.index + found.length >= text.length && !final) {
          inComment = true;

          return;
        }

        at = header.index + found.length;
        continue;
      }

      if (header[2] !== undefined) {
        // A stream object's own `endobj` is due once; any other was not where the scan thought.
        if (header[2] === "endobj" && endobjDue) endobjDue = false;
        else facts.uncertain = true;

        at = header.index + found.length;
        continue;
      }

      if (endobjDue) {
        facts.uncertain = true;
        endobjDue = false;
      }

      const start = header.index + found.length;
      const rest = Str.slice(start, start + OBJECT_WINDOW)(text);
      const object = Option.fromUndefinedOr(header[1]);

      OBJECT_END.lastIndex = header.index === 0 ? Math.max(0, resume - CARRY) : 0;

      const end = OBJECT_END.exec(rest);

      if (end !== null) {
        analyse(facts, object, Str.slice(0, end.index)(rest));
        at = start + end.index + end[0].length;
        inStream = end[0] === "stream";
      } else if (rest.length >= OBJECT_WINDOW || final) {
        analyse(facts, object, rest);
        at = start + rest.length;
      } else {
        carry = Str.slice(header.index)(text);
        searched = rest.length;

        return;
      }
    }
  };

  /** Takes the next piece; a refusal as soon as the upload cannot be a PDF within the limit. */
  const push = (bytes: Uint8Array): Option.Option<AppError> => {
    if (byteLength + bytes.byteLength > maxBytes) return Option.some(pdfTooLarge(maxBytes));

    hash.update(bytes);
    byteLength += bytes.byteLength;

    if (head.byteLength < HEADER_WINDOW) {
      head = concat(head, bytes.subarray(0, HEADER_WINDOW - head.byteLength));

      if (head.byteLength >= HEADER_WINDOW && indexOfBytes(head, ascii("%PDF-")) === -1) {
        return Option.some(notAPdf());
      }
    }

    tail = lastBytes(tail, bytes, TAIL_WINDOW);
    scan(latin1(bytes), false);

    return Option.none();
  };

  /** What the whole file was, or why it is refused. */
  const finish = (): Result.Result<PdfFacts, AppError> => {
    if (byteLength === 0) {
      return Result.fail(pdfEmpty());
    }

    if (indexOfBytes(head, ascii("%PDF-")) === -1) return Result.fail(notAPdf());

    if (indexOfBytes(tail, ascii("%%EOF")) === -1) {
      return Result.fail(
        refused(
          422,
          "pdf_incomplete",
          "The PDF is cut short: its last 2048 bytes have no %%EOF marker",
        ),
      );
    }

    scan("", true);

    if (facts.encrypted) {
      return Result.fail(
        refused(
          422,
          "pdf_encrypted",
          "The PDF is encrypted or password-protected: save a copy without a password and send that",
        ),
      );
    }

    const fromObjects =
      facts.objectStreams || facts.pagesOverflow || facts.pages.size === 0
        ? Option.none<number>()
        : Option.some(facts.pages.size);

    return Result.succeed({
      sha256: hash.digest("hex"),
      byteLength,
      pageCount: facts.uncertain
        ? Option.none()
        : Option.match(facts.lastRoot, {
            onNone: () => fromObjects,
            onSome: (count) => count,
          }),
    });
  };

  return { push, finish };
};

const CRLF = ascii("\r\n");

const HEADERS_END = ascii("\r\n\r\n");

/** What a form may add around the PDF itself: its boundaries, part headers and other fields. */
export const FORM_OVERHEAD_BYTES = 64 * 1024;

/** The most a part's headers may take. */
const PART_HEADERS_BYTES = 8 * 1024;

/** The boundary of a `multipart/form-data` content type. */
export const multipartBoundary = (contentType: string): Option.Option<string> =>
  Option.flatMap(
    Str.match(/^multipart\/form-data\s*;.*\bboundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))/iu)(
      contentType,
    ),
    (match) => Option.fromUndefinedOr(match[1] ?? match[2]),
  );

const decodedComponent = Option.liftThrowable(decodeURIComponent);

/** The file name a part's Content-Disposition gives, without any folder. */
const fileNameOf = (headers: string) =>
  Option.map(
    Option.orElse(
      Option.map(Str.match(/filename\*=UTF-8''([^;\r\n]+)/iu)(headers), (match) =>
        Option.getOrElse(decodedComponent(match[1] ?? ""), () => ""),
      ),
      () => Option.map(Str.match(/filename="([^"\r\n]*)"/iu)(headers), (match) => match[1] ?? ""),
    ),
    (name) => Arr.last(Str.split(/[\\/]/u)(name)).pipe(Option.getOrElse(() => "")),
  );

const malformed = (message: string) => refused(400, "bad_form", message);

type PartState = "preamble" | "after" | "headers" | "file" | "skip" | "done";

/**
 * Reads the part named `file` out of a `multipart/form-data` body as it streams past, holding back
 * only what could be the start of the next boundary. Every other part is dropped unread.
 */
export const multipartFile = (boundary: string) => {
  const delimiter = ascii(`\r\n--${boundary}`);
  // The first boundary has no line break before it: one is assumed.
  let pending = CRLF;
  let state: PartState = "preamble";
  let filename: Option.Option<string> = Option.none();
  let found = false;
  let complete = false;

  /** Takes the next piece of the body: the file bytes in it, or why the form is refused. */
  const push = (chunk: Uint8Array): Result.Result<ReadonlyArray<Uint8Array>, AppError> => {
    let buffer = concat(pending, chunk);
    const out: Array<Uint8Array> = [];

    pending = new Uint8Array(0);

    for (;;) {
      if (state === "done") return Result.succeed(out);

      if (state === "after") {
        if (buffer.byteLength < 2) {
          pending = buffer;

          return Result.succeed(out);
        }

        if (buffer[0] === 45 && buffer[1] === 45) {
          state = "done";

          return Result.succeed(out);
        }

        if (buffer[0] !== 13 || buffer[1] !== 10)
          return Result.fail(malformed("A form boundary is malformed"));

        buffer = buffer.subarray(2);
        state = "headers";
        continue;
      }

      if (state === "headers") {
        const end = indexOfBytes(buffer, HEADERS_END);

        if (end === -1) {
          if (buffer.byteLength > PART_HEADERS_BYTES) {
            return Result.fail(malformed("A form part's headers are too long"));
          }

          pending = buffer;

          return Result.succeed(out);
        }

        const headers = latin1(buffer.subarray(0, end));
        const isFile = !found && /\bname="file"/iu.test(headers);

        if (isFile) {
          found = true;
          filename = fileNameOf(headers);
        }

        buffer = buffer.subarray(end + HEADERS_END.byteLength);
        state = isFile ? "file" : "skip";
        continue;
      }

      const at = indexOfBytes(buffer, delimiter);

      if (at === -1) {
        const keep = Math.min(buffer.byteLength, delimiter.byteLength - 1);
        const body = buffer.subarray(0, buffer.byteLength - keep);

        if (state === "file" && body.byteLength > 0) out.push(body);

        pending = buffer.slice(buffer.byteLength - keep);

        return Result.succeed(out);
      }

      if (state === "file") {
        if (at > 0) out.push(buffer.subarray(0, at));

        complete = true;
      }

      buffer = buffer.subarray(at + delimiter.byteLength);
      state = "after";
    }
  };

  /** Whether the form held a whole file part. */
  const finish = (): Result.Result<void, AppError> =>
    complete
      ? Result.void
      : Result.fail(
          found
            ? malformed("The form ended before the file did")
            : refused(422, "pdf_missing", "The form has no file: choose a PDF and send it"),
        );

  return { push, finish, filename: () => filename };
};
