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

/** The most of one object's dictionary read for an encryption dictionary. */
const OBJECT_WINDOW = 64 * 1024;

/** Kept between pieces, so that a keyword cut in two is still found. */
const CARRY = 32;

/**
 * What the encryption watch meets between objects: where an object or a trailer starts, or a
 * comment, read past whole. Every token is bounded and an object number starts after a non-digit,
 * so a long run of digits or spaces costs each position a few steps, not a backtrack over the run.
 */
const HEADER = /(?<!\d)\d{1,10}\s{1,16}\d{1,5}\s{1,16}obj\b|\btrailer\b|%[^\r\n]*/gu;

/** Where a stream's data ends, for the encryption watch: it does not look inside it. */
const STREAM_END = /\bendstream\b/gu;

const LINE_END = /[\r\n]/gu;

const OBJECT_END = /\bendobj\b|\bstream\b|\bstartxref\b/gu;

/** The most `/Page` objects remembered: past it the count is left to the tablet. */
const MAX_PAGE_OBJECTS = 20_000;

/** The deepest nesting of dictionaries and arrays read: deeper, the count is left to the tablet. */
const MAX_DEPTH = 64;

/** The longest name and word kept: a longer one is none that the count reads. */
const MAX_NAME = 128;

const MAX_WORD = 32;

const INTEGER = /^\d{1,10}$/u;

/** Names that say what a page tree is: escaped, they are not taken at their word. */
const TREE_NAMES = new Set(["/Type", "/Pages", "/Page", "/Parent", "/Count", "/Kids", "/Length"]);

/** Names of object and cross-reference streams: objects a plain read of the file does not see. */
const HIDDEN_OBJECTS = new Set(["/ObjStm", "/XRefStm", "/XRef"]);

/** Keywords of the file's structure: never a value in a dictionary. */
const STRUCTURE = new Set(["obj", "endobj", "stream", "endstream", "xref", "trailer", "startxref"]);

/** One token of the file: comments and whitespace are not tokens, but the `%%EOF` marker is. */
type Token =
  | { readonly kind: "open" | "close" | "openArray" | "closeArray" | "string" | "eof" }
  | { readonly kind: "integer"; readonly value: number }
  /** A keyword or a number that is no plain integer; empty when too long to be one read. */
  | { readonly kind: "word"; readonly text: string }
  /** With its `#xx` escapes decoded: `/Par#65nt` is `/Parent`. */
  | { readonly kind: "name"; readonly text: string };

/** What a key of an object's own dictionary holds, as far as the count needs to know. */
type Value =
  | { readonly kind: "integer"; readonly value: number }
  | { readonly kind: "name"; readonly text: string }
  | { readonly kind: "other" };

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

/** PDF whitespace: NUL, tab, line feed, form feed, carriage return, space. */
const isWhitespace = (byte: number) =>
  byte === 0 || byte === 9 || byte === 10 || byte === 12 || byte === 13 || byte === 32;

/** Whitespace, or one of `( ) < > [ ] { } / %`: what ends a name or a word. */
const isDelimiter = (byte: number) =>
  isWhitespace(byte) ||
  byte === 0x28 ||
  byte === 0x29 ||
  byte === 0x3c ||
  byte === 0x3e ||
  byte === 0x5b ||
  byte === 0x5d ||
  byte === 0x7b ||
  byte === 0x7d ||
  byte === 0x2f ||
  byte === 0x25;

const isHexDigit = (byte: number) =>
  (byte >= 0x30 && byte <= 0x39) ||
  (byte >= 0x41 && byte <= 0x46) ||
  (byte >= 0x61 && byte <= 0x66);

const isWord = (token: Token, text: string) => token.kind === "word" && token.text === text;

/** Where the file is, for its grammar: between objects, inside one, or past its trailer. */
type Place =
  | "top"
  | "generation"
  | "obj"
  | "body"
  | "afterBody"
  | "endstream"
  | "afterStream"
  | "xref"
  | "trailer"
  | "afterTrailer"
  | "startxref"
  | "eof"
  | "end";

/**
 * The grammar of a plain PDF, read token by token: objects, one cross-reference table, one trailer,
 * one `startxref` and one `%%EOF` at the end. It knows the page count only when the file holds
 * exactly that: one page tree root with a direct `/Count` that agrees with its `/Page` objects.
 * Anything else, such as an incremental update, an object stream or a token out of place, ends the
 * reading, and the count is then the tablet's.
 */
const pageTree = () => {
  let place: Place = "top";
  let objectNumber = 0;
  const stack: Array<"dict" | "array"> = [];
  let entry: "key" | "value" | "integer" | "reference" = "key";
  let key = "";
  let integer = 0;
  let trailers = 0;

  // The current object's own dictionary.
  let dictionary = false;
  let type = Option.none<string>();
  let types = 0;
  let parent = false;
  let counts: Array<Value> = [];
  let lengths: Array<Value> = [];

  let roots = 0;
  let rootCount = Option.none<number>();
  const pages = new Set<number>();
  let streamLength = 0;

  const fresh = () => {
    dictionary = false;
    type = Option.none();
    types = 0;
    parent = false;
    counts = [];
    lengths = [];
    entry = "key";
  };

  const record = (value: Value) => {
    if (key === "/Type") {
      types += 1;

      if (value.kind === "name") type = Option.some(value.text);
    }

    if (key === "/Parent") parent = true;

    if (key === "/Count") counts.push(value);

    if (key === "/Length") lengths.push(value);

    entry = "key";
  };

  /** The object's value, or the trailer's dictionary, is read whole. */
  const valueDone = () => {
    place = place === "trailer" ? "afterTrailer" : "afterBody";

    return true;
  };

  /** One token of an object's value, or of the trailer's dictionary. */
  const value = (token: Token): boolean => {
    const depth = stack.length;

    if (depth === 0) {
      if (token.kind === "open") {
        stack.push("dict");
        dictionary = true;
        entry = "key";

        return true;
      }

      if (place === "trailer") return false;

      if (token.kind === "openArray") {
        stack.push("array");

        return true;
      }

      if (
        token.kind === "close" ||
        token.kind === "closeArray" ||
        token.kind === "eof" ||
        (token.kind === "word" && (STRUCTURE.has(token.text) || token.text === "R"))
      ) {
        return false;
      }

      return valueDone();
    }

    // The object's own dictionary: its keys, each with one value.
    if (depth === 1 && stack[0] === "dict") {
      if (entry === "key") {
        if (token.kind === "name") {
          key = token.text;
          entry = "value";

          return true;
        }

        if (token.kind !== "close") return false;

        stack.pop();

        return valueDone();
      }

      if (entry === "integer") {
        if (token.kind === "integer") {
          entry = "reference";

          return true;
        }

        record({ kind: "integer", value: integer });

        return value(token);
      }

      if (entry === "reference") {
        if (!isWord(token, "R")) return false;

        record({ kind: "other" });

        return true;
      }

      if (token.kind === "open" || token.kind === "openArray") {
        stack.push(token.kind === "open" ? "dict" : "array");

        return true;
      }

      if (token.kind === "integer") {
        integer = token.value;
        entry = "integer";

        return true;
      }

      if (token.kind === "name") {
        record({ kind: "name", text: token.text });

        return true;
      }

      if (
        token.kind === "string" ||
        (token.kind === "word" && !STRUCTURE.has(token.text) && token.text !== "R")
      ) {
        record({ kind: "other" });

        return true;
      }

      return false;
    }

    // Inside a nested dictionary or an array: only its brackets matter, and nothing in it is the
    // object's own.
    if (token.kind === "open" || token.kind === "openArray") {
      if (depth >= MAX_DEPTH) return false;

      stack.push(token.kind === "open" ? "dict" : "array");

      return true;
    }

    if (token.kind === "close" || token.kind === "closeArray") {
      if (stack[depth - 1] !== (token.kind === "close" ? "dict" : "array")) return false;

      stack.pop();

      if (stack.length === 0) return valueDone();

      if (stack.length === 1 && stack[0] === "dict") record({ kind: "other" });

      return true;
    }

    return token.kind !== "eof" && !(token.kind === "word" && STRUCTURE.has(token.text));
  };

  const objectDone = () => {
    if (types > 1) return false;

    if (Option.contains(type, "/Pages") && !parent) {
      const [only] = counts;

      roots += 1;
      rootCount =
        counts.length === 1 && only?.kind === "integer" && only.value > 0
          ? Option.some(only.value)
          : Option.none();
    }

    if (Option.contains(type, "/Page")) {
      if (pages.has(objectNumber) || pages.size >= MAX_PAGE_OBJECTS) return false;

      pages.add(objectNumber);
    }

    place = "top";

    return true;
  };

  const trailer = () => {
    trailers += 1;
    fresh();
    place = "trailer";

    return trailers === 1;
  };

  /** Takes the next token: false when the file is not one whose pages are counted. */
  const step = (token: Token): boolean => {
    if (token.kind === "name" && HIDDEN_OBJECTS.has(token.text)) return false;

    switch (place) {
      case "top": {
        if (token.kind === "integer") {
          objectNumber = token.value;
          place = "generation";

          return true;
        }

        if (isWord(token, "xref")) {
          place = "xref";

          return true;
        }

        return isWord(token, "trailer") && trailer();
      }

      case "generation": {
        place = "obj";

        return token.kind === "integer";
      }

      case "obj": {
        fresh();
        place = "body";

        return isWord(token, "obj");
      }

      case "body":
      case "trailer": {
        return value(token);
      }

      case "afterBody": {
        if (isWord(token, "endobj")) return objectDone();

        const [length] = lengths;

        if (!isWord(token, "stream") || lengths.length !== 1 || length?.kind !== "integer") {
          return false;
        }

        streamLength = length.value;
        place = "endstream";

        return dictionary;
      }

      case "endstream": {
        place = "afterStream";

        return isWord(token, "endstream");
      }

      case "afterStream": {
        return isWord(token, "endobj") && objectDone();
      }

      case "xref": {
        if (isWord(token, "trailer")) return trailer();

        return token.kind === "integer" || isWord(token, "n") || isWord(token, "f");
      }

      case "afterTrailer": {
        place = "startxref";

        return isWord(token, "startxref");
      }

      case "startxref": {
        place = "eof";

        return token.kind === "integer";
      }

      case "eof": {
        place = "end";

        return token.kind === "eof";
      }

      case "end": {
        return false;
      }
    }
  };

  /** The pages, when the whole file was read and holds one root whose count its pages agree with. */
  const count = () =>
    place === "end" && roots === 1 && Option.contains(rootCount, pages.size)
      ? rootCount
      : Option.none<number>();

  return { step, count, streamLength: () => streamLength };
};

/** Where the reading of bytes is: between tokens, inside one, or inside a stream's data. */
type Lexing =
  | "space"
  | "comment"
  | "name"
  | "word"
  | "literal"
  | "hex"
  | "lt"
  | "gt"
  | "streamLine"
  | "streamLineFeed"
  | "data"
  | "dataLine"
  | "dataLineFeed";

/**
 * Reads a PDF's bytes as they stream past into tokens for {@link pageTree}, holding only the token
 * being read: comments are whitespace, strings are read past with their nesting and escapes, and a
 * stream's data is skipped by its direct `/Length`, after which `endstream` must stand, after at
 * most one end of line. Linear in the bytes, and a few kilobytes whatever their number.
 */
const pageCounter = () => {
  const tree = pageTree();
  let lexing: Lexing = "space";
  let failed = false;
  let text = "";
  let long = false;
  let depth = 0;
  let escaped = false;
  let remaining = 0;
  // Right after a stream's data and its end of line: `endstream` must start here.
  let mustStart = false;

  const emit = (token: Token) => {
    if (!tree.step(token)) failed = true;
  };

  const endWord = () => {
    const word = long ? "" : text;

    emit(
      INTEGER.test(word) ? { kind: "integer", value: Number(word) } : { kind: "word", text: word },
    );
    lexing = "space";
  };

  const endName = () => {
    const name = long ? "" : decodedName(text);

    // A page tree name written with escapes is not taken at its word.
    if (Str.includes("#")(text) && TREE_NAMES.has(name)) failed = true;
    else emit({ kind: "name", text: name });

    lexing = "space";
  };

  const endComment = () => {
    if (!long && /^%%EOF[\t ]*$/u.test(text)) emit({ kind: "eof" });

    lexing = "space";
  };

  /** Starts the token that `byte` opens, between tokens. */
  const begin = (byte: number) => {
    if (isWhitespace(byte)) return;

    text = String.fromCharCode(byte);
    long = false;

    if (byte === 0x25) lexing = "comment";
    else if (byte === 0x28) {
      lexing = "literal";
      depth = 1;
      escaped = false;
    } else if (byte === 0x3c) lexing = "lt";
    else if (byte === 0x3e) lexing = "gt";
    else if (byte === 0x5b) emit({ kind: "openArray" });
    else if (byte === 0x5d) emit({ kind: "closeArray" });
    else if (byte === 0x2f) lexing = "name";
    else if (byte === 0x29 || byte === 0x7b || byte === 0x7d) failed = true;
    else lexing = "word";
  };

  const append = (byte: number, max: number) => {
    if (text.length < max) text += String.fromCharCode(byte);
    else long = true;
  };

  const push = (bytes: Uint8Array) => {
    let at = 0;

    while (at < bytes.byteLength && !failed) {
      if (lexing === "data") {
        const taken = Math.min(remaining, bytes.byteLength - at);

        remaining -= taken;
        at += taken;

        if (remaining === 0) lexing = "dataLine";

        continue;
      }

      const byte = bytes[at] ?? 0;

      switch (lexing) {
        case "space": {
          if (mustStart && (isWhitespace(byte) || byte === 0x25)) failed = true;

          mustStart = false;
          begin(byte);
          at += 1;
          break;
        }

        case "comment": {
          if (byte === 10 || byte === 13) endComment();
          else append(byte, MAX_WORD);

          at += 1;
          break;
        }

        case "name":
        case "word": {
          if (isDelimiter(byte)) {
            if (lexing === "name") endName();
            else {
              const stream = !long && text === "stream";

              endWord();

              if (stream && !failed) {
                // `stream` ends its line with CRLF or LF, and its data starts right after.
                lexing = "streamLine";
              }
            }
          } else {
            append(byte, lexing === "name" ? MAX_NAME : MAX_WORD);
            at += 1;
          }

          break;
        }

        case "streamLine":
        case "streamLineFeed": {
          if (byte === 13 && lexing === "streamLine") lexing = "streamLineFeed";
          else if (byte === 10) {
            remaining = tree.streamLength();
            lexing = remaining === 0 ? "dataLine" : "data";
          } else failed = true;

          at += 1;
          break;
        }

        case "dataLine":
        case "dataLineFeed": {
          // At most one end of line before `endstream`.
          const line = byte === 10 || (byte === 13 && lexing === "dataLine");

          mustStart = true;

          if (byte === 13 && lexing === "dataLine") lexing = "dataLineFeed";
          else lexing = "space";

          if (line) at += 1;

          break;
        }

        case "literal": {
          if (escaped) escaped = false;
          else if (byte === 0x5c) escaped = true;
          else if (byte === 0x28) depth += 1;
          else if (byte === 0x29) depth -= 1;

          if (depth === 0) {
            emit({ kind: "string" });
            lexing = "space";
          }

          at += 1;
          break;
        }

        case "hex": {
          if (byte === 0x3e) {
            emit({ kind: "string" });
            lexing = "space";
          } else if (!isHexDigit(byte) && !isWhitespace(byte)) failed = true;

          at += 1;
          break;
        }

        case "lt": {
          if (byte === 0x3c) {
            emit({ kind: "open" });
            lexing = "space";
            at += 1;
          } else lexing = "hex";

          break;
        }

        case "gt": {
          if (byte === 0x3e) emit({ kind: "close" });
          else failed = true;

          lexing = "space";
          at += 1;
          break;
        }
      }
    }
  };

  /** The page count, when the file was read to its end as a plain PDF. */
  const finish = () => {
    if (lexing === "word") endWord();
    else if (lexing === "name") endName();
    else if (lexing === "comment") endComment();

    return failed || lexing !== "space" ? Option.none<number>() : tree.count();
  };

  return { push, finish };
};

/** What the server learns of a PDF without keeping it. */
export interface PdfFacts {
  readonly sha256: string;
  readonly byteLength: number;
  /** Pages, for a plain PDF whose page tree a strict read can tell; none for any other. */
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

/**
 * Whether an object's dictionary (or a trailer's, with no object number) names an encryption
 * dictionary: a trailer that does, or a cross-reference stream's. Best effort, as an encrypted PDF
 * is refused for the person's sake, not the server's.
 */
const encrypts = (object: boolean, dictionary: string) =>
  /\/Encrypt\b/u.test(dictionary) && (!object || /\/Type\s*\/XRef\b/u.test(dictionary));

/**
 * Watches a PDF stream past: its digest, its length (refused past `maxBytes`), its header, its
 * end-of-file marker, an encryption dictionary (best effort) and its page count, which is known
 * only for a plain PDF (see {@link pageTree}): for any other the tablet's own count applies, as a
 * wrong count is worse than none.
 */
export const pdfScanner = (maxBytes: number) => {
  const hash = createSha256();
  const counter = pageCounter();
  let encrypted = false;
  let byteLength = 0;
  let head = new Uint8Array(0);
  let tail = new Uint8Array(0);
  let carry = "";
  // How much of the carried object's dictionary was already searched for its end: a dictionary
  // that arrives in many small pieces is searched once, not again with every piece.
  let searched = 0;
  // Inside a stream's data, which is read past to its `endstream`.
  let inStream = false;
  // Inside a comment that went on past the last piece: read past to the end of its line.
  let inComment = false;

  /** Where `pattern` next matches in `text` at or after `from`. */
  const next = (pattern: RegExp, text: string, from: number) => {
    pattern.lastIndex = from;

    return pattern.exec(text);
  };

  /** Looks for an encryption dictionary in the objects and trailers that the text holds. */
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
          if (!final) carry = Str.slice(Math.max(at, text.length - CARRY))(text);

          return;
        }

        inStream = false;
        at = end.index + end[0].length;
      }

      const header = next(HEADER, text, at);

      if (header === null) {
        if (!final) carry = Str.slice(Math.max(at, text.length - CARRY))(text);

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

      const start = header.index + found.length;
      const rest = Str.slice(start, start + OBJECT_WINDOW)(text);
      const object = found !== "trailer";

      OBJECT_END.lastIndex = header.index === 0 ? Math.max(0, resume - CARRY) : 0;

      const end = OBJECT_END.exec(rest);

      if (end !== null) {
        if (encrypts(object, Str.slice(0, end.index)(rest))) encrypted = true;

        at = start + end.index + end[0].length;
        inStream = end[0] === "stream";
      } else if (rest.length >= OBJECT_WINDOW || final) {
        if (encrypts(object, rest)) encrypted = true;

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
    counter.push(bytes);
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

    if (encrypted) {
      return Result.fail(
        refused(
          422,
          "pdf_encrypted",
          "The PDF is encrypted or password-protected: save a copy without a password and send that",
        ),
      );
    }

    return Result.succeed({
      sha256: hash.digest("hex"),
      byteLength,
      pageCount: counter.finish(),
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
