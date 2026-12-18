// What an uploaded PDF is checked for while its bytes stream past, and the one file a picker form
// sends. Neither keeps the file: a few kilobytes of its bytes at a time, and for the page count
// the objects of its page tree, at most 20,000 of them and 20,000 `/Kids` entries: about 6 MiB at
// those caps, whatever the names in them (workerd gives an isolate 128 MB).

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

/**
 * The most objects of a page tree kept, and the most `/Kids` entries read in all: past either, the
 * count is left to the tablet.
 */
const MAX_TREE_ENTRIES = 20_000;

/** The deepest nesting of dictionaries and arrays read: deeper, the count is left to the tablet. */
const MAX_DEPTH = 64;

/** The longest name and word kept: a longer one is none that the count reads. */
const MAX_NAME = 128;

const MAX_WORD = 32;

const INTEGER = /^\d{1,10}$/u;

/** Names that say what a page tree is: escaped, they are not taken at their word. */
const TREE_NAMES = new Set([
  "/Type",
  "/Catalog",
  "/Root",
  "/Pages",
  "/Page",
  "/Parent",
  "/Count",
  "/Kids",
  "/Length",
]);

/** Names of object and cross-reference streams: objects a plain read of the file does not see. */
const HIDDEN_OBJECTS = new Set(["/ObjStm", "/XRefStm", "/XRef"]);

/** Keywords of the file's structure: never a value in a dictionary. */
const STRUCTURE = new Set(["obj", "endobj", "stream", "endstream", "xref", "trailer", "startxref"]);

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

const isInteger = (token: Token, value: number) =>
  token.kind === "integer" && token.value === value;

/** One token of the file: comments and whitespace are not tokens, but the `%%EOF` marker is. */
type Token =
  | { readonly kind: "open" | "close" | "openArray" | "closeArray" | "string" | "eof" }
  | { readonly kind: "integer"; readonly value: number }
  /** A keyword or a number that is no plain integer; empty when too long to be one read. */
  | { readonly kind: "word"; readonly text: string }
  /** With its `#xx` escapes decoded: `/Par#65nt` is `/Parent`. Empty when too long to be read. */
  | { readonly kind: "name"; readonly text: string };

interface Reference {
  readonly number: number;
  readonly generation: number;
}

/** What a key of an object's own dictionary holds, as far as the page tree needs to know. */
type Value =
  | { readonly kind: "integer"; readonly value: number }
  | { readonly kind: "name"; readonly text: string }
  | { readonly kind: "reference"; readonly reference: Reference }
  /** An array of references and nothing else, as `/Kids` is. */
  | { readonly kind: "references"; readonly references: ReadonlyArray<Reference> }
  | { readonly kind: "other" };

/** The keys of an object's own dictionary, or the trailer's, that the page tree is read from. */
const TREE_KEYS = new Set(["/Type", "/Kids", "/Count", "/Pages", "/Length", "/Root", "/Prev"]);

/** The types of the objects a page tree is made of: no other object is kept. */
const TREE_TYPES = new Set(["/Catalog", "/Pages", "/Page"]);

/** The most keys of the dictionaries open at once, each kept to find one given twice. */
const MAX_OPEN_KEYS = 4096;

/**
 * An object of the page tree, as written: where it starts, and only what the walk reads of it, so
 * that each kept object costs a few dozen bytes beside its share of the `/Kids` entries.
 */
interface TreeObject {
  readonly generation: number;
  readonly offset: number;
  readonly type: string;
  /** A stream: PDF.js takes no stream for a catalog, a node or a page. */
  readonly stream: boolean;
  readonly kids: Option.Option<ReadonlyArray<Reference>>;
  readonly count: Option.Option<number>;
  readonly pages: Option.Option<Value>;
}

/** A cross-reference table entry: where the reader looks for an object. */
interface XrefEntry {
  readonly offset: number;
  readonly generation: number;
  readonly used: boolean;
}

type Frame =
  | {
      readonly kind: "dict";
      entry: "key" | "value" | "integer" | "reference";
      key: string;
      integer: number;
      generation: number;
      readonly keys: Set<string>;
    }
  | {
      readonly kind: "array";
      /** The references of a `/Kids` array, while it holds nothing else; none otherwise. */
      kids: Option.Option<Array<Reference>>;
      pending: Array<number>;
    };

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
  | "xrefCount"
  | "xrefOffset"
  | "xrefGeneration"
  | "xrefUse"
  | "trailer"
  | "afterTrailer"
  | "startxref"
  | "eof"
  | "end";

/**
 * The grammar of a plain PDF, read token by token: objects, one cross-reference table, one trailer,
 * one `startxref` and one `%%EOF` at the end. Every dictionary is read strictly (a key given twice
 * ends the reading), and of the objects only those of the page tree are kept, by type: a catalog,
 * its nodes and its pages. The count is then walked as a reader finds it, from the trailer's
 * `/Root` through the catalog's `/Pages` and every `/Kids`, each object where the cross-reference
 * table says it is: the pages reached, when every node's direct `/Count` agrees with them.
 * Anything else ends the reading, and the count is then the tablet's.
 */
const pageTree = () => {
  let place: Place = "top";
  let objectNumber = 0;
  let objectGeneration = 0;
  let objectOffset = 0;
  const stack: Array<Frame> = [];
  let openKeys = 0;
  let trailers = 0;
  let kidsTotal = 0;

  // The current object's, or the trailer's, own dictionary: the keys the tree is read from.
  let dictionary = false;
  let own = new Map<string, Value>();

  const objects = new Map<number, TreeObject>();
  const xref = new Map<number, XrefEntry>();
  let xrefAt = -1;
  let startxref = -1;
  let root = Option.none<Value>();
  let streamLength = 0;

  // The subsection of the cross-reference table being read.
  let subsections = 0;
  let xrefNumber = 0;
  let xrefLeft = 0;
  let entryOffset = 0;
  let entryGeneration = 0;

  const fresh = () => {
    dictionary = false;
    own = new Map();
  };

  const top = () => stack[stack.length - 1];

  /** The object's value, or the trailer's dictionary, is read whole. */
  const valueDone = () => {
    place = place === "trailer" ? "afterTrailer" : "afterBody";

    return true;
  };

  /** A value of the dictionary on top is read whole: its own key's, kept when the tree needs it. */
  const completed = (value: Value) => {
    const frame = top();

    if (frame?.kind !== "dict") return true;

    if (stack.length === 1 && TREE_KEYS.has(frame.key)) own.set(frame.key, value);

    frame.entry = "key";

    return true;
  };

  const pushDict = () => {
    if (stack.length >= MAX_DEPTH) return false;

    if (stack.length === 0) dictionary = true;

    stack.push({ kind: "dict", entry: "key", key: "", integer: 0, generation: 0, keys: new Set() });

    return true;
  };

  const pushArray = (kids: boolean) => {
    if (stack.length >= MAX_DEPTH) return false;

    stack.push({ kind: "array", kids: kids ? Option.some([]) : Option.none(), pending: [] });

    return true;
  };

  const pop = () => {
    const frame = stack.pop();

    if (frame === undefined) return false;

    let value: Value = { kind: "other" };

    if (frame.kind === "dict") openKeys -= frame.keys.size;
    else if (Option.isSome(frame.kids) && frame.pending.length === 0) {
      value = { kind: "references", references: frame.kids.value };
    }

    if (stack.length === 0) return valueDone();

    return completed(value);
  };

  /** Whether a word may stand as a value: not a keyword of the file's structure. */
  const plainWord = (token: Token) =>
    token.kind === "word" && !STRUCTURE.has(token.text) && token.text !== "R";

  /** One token of an object's value, or of the trailer's dictionary. */
  const value = (token: Token): boolean => {
    const frame = top();

    if (frame === undefined) {
      if (token.kind === "open") return pushDict();

      if (place === "trailer") return false;

      if (token.kind === "openArray") return pushArray(false);

      return (
        (token.kind === "integer" ||
          token.kind === "name" ||
          token.kind === "string" ||
          plainWord(token)) &&
        valueDone()
      );
    }

    if (frame.kind === "dict") {
      switch (frame.entry) {
        case "key": {
          if (token.kind === "close") return pop();

          // A key given twice, or one too long to tell from another: which holds can not be told.
          // A linearization dictionary lets PDF.js count from it instead of the page tree.
          if (
            token.kind !== "name" ||
            token.text === "" ||
            token.text === "/Linearized" ||
            frame.keys.has(token.text) ||
            openKeys >= MAX_OPEN_KEYS
          ) {
            return false;
          }

          frame.keys.add(token.text);
          openKeys += 1;
          frame.key = token.text;
          frame.entry = "value";

          return true;
        }

        case "integer": {
          if (token.kind === "integer") {
            frame.generation = token.value;
            frame.entry = "reference";

            return true;
          }

          completed({ kind: "integer", value: frame.integer });

          return value(token);
        }

        case "reference": {
          return (
            isWord(token, "R") &&
            completed({
              kind: "reference",
              reference: { number: frame.integer, generation: frame.generation },
            })
          );
        }

        case "value": {
          if (token.kind === "open") return pushDict();

          if (token.kind === "openArray")
            return pushArray(stack.length === 1 && frame.key === "/Kids");

          if (token.kind === "integer") {
            frame.integer = token.value;
            frame.entry = "integer";

            return true;
          }

          if (token.kind === "name") return completed({ kind: "name", text: token.text });

          return (token.kind === "string" || plainWord(token)) && completed({ kind: "other" });
        }
      }
    }

    if (token.kind === "closeArray") return pop();

    // A `/Kids` array keeps its references while it holds nothing else.
    if (Option.isSome(frame.kids)) {
      const kids = frame.kids.value;

      if (token.kind === "integer" && frame.pending.length < 2) {
        frame.pending.push(token.value);

        return true;
      }

      if (isWord(token, "R") && frame.pending.length === 2) {
        const [number = 0, generation = 0] = frame.pending;

        kidsTotal += 1;
        kids.push({ number, generation });
        frame.pending = [];

        return kidsTotal <= MAX_TREE_ENTRIES;
      }

      frame.kids = Option.none();
    }

    if (token.kind === "open") return pushDict();

    if (token.kind === "openArray") return pushArray(false);

    return (
      token.kind === "integer" ||
      token.kind === "name" ||
      token.kind === "string" ||
      isWord(token, "R") ||
      plainWord(token)
    );
  };

  const objectDone = (stream: boolean) => {
    const type = own.get("/Type");
    const kids = own.get("/Kids");
    const count = own.get("/Count");
    const pages = own.get("/Pages");

    // Only the objects a page tree is made of are kept, each with only what the walk reads: any
    // other on the way ends the walk, and so does an indirect /Kids or /Count, kept as none.
    if (type?.kind === "name" && TREE_TYPES.has(type.text)) {
      if (objects.has(objectNumber) || objects.size >= MAX_TREE_ENTRIES) return false;

      objects.set(objectNumber, {
        generation: objectGeneration,
        offset: objectOffset,
        type: type.text,
        stream,
        kids: kids?.kind === "references" ? Option.some(kids.references) : Option.none(),
        count: count?.kind === "integer" ? Option.some(count.value) : Option.none(),
        pages: pages?.kind === "reference" ? Option.some(pages) : Option.none(),
      });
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

  /** Takes the next token, which starts at byte `start`: false when the file is not plain. */
  const step = (token: Token, start: number): boolean => {
    if (token.kind === "name" && HIDDEN_OBJECTS.has(token.text)) return false;

    switch (place) {
      case "top": {
        if (token.kind === "integer") {
          objectNumber = token.value;
          objectOffset = start;
          place = "generation";

          return true;
        }

        if (isWord(token, "xref")) {
          xrefAt = start;
          place = "xref";

          return true;
        }

        return false;
      }

      case "generation": {
        objectGeneration = token.kind === "integer" ? token.value : 0;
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
        if (isWord(token, "endobj")) return objectDone(false);

        const length = own.get("/Length");

        if (!isWord(token, "stream") || !dictionary || length?.kind !== "integer") return false;

        streamLength = length.value;
        place = "endstream";

        return true;
      }

      case "endstream": {
        place = "afterStream";

        return isWord(token, "endstream");
      }

      case "afterStream": {
        return isWord(token, "endobj") && objectDone(true);
      }

      case "xref": {
        if (isWord(token, "trailer")) return trailer();

        // One subsection, from object 0: PDF.js renumbers some others, and then finds objects
        // where this reading does not.
        subsections += 1;
        xrefNumber = 0;
        place = "xrefCount";

        return isInteger(token, 0) && subsections === 1;
      }

      case "xrefCount": {
        xrefLeft = token.kind === "integer" ? token.value : 0;
        place = xrefLeft === 0 ? "xref" : "xrefOffset";

        return token.kind === "integer";
      }

      case "xrefOffset": {
        entryOffset = token.kind === "integer" ? token.value : 0;
        place = "xrefGeneration";

        return token.kind === "integer";
      }

      case "xrefGeneration": {
        entryGeneration = token.kind === "integer" ? token.value : 0;
        place = "xrefUse";

        return token.kind === "integer";
      }

      case "xrefUse": {
        if (!isWord(token, "f") && (xrefNumber === 0 || !isWord(token, "n"))) return false;

        // Entries are kept only for the page tree's objects: they are the ones the walk resolves.
        if (objects.has(xrefNumber)) {
          if (xref.has(xrefNumber)) return false;

          xref.set(xrefNumber, {
            offset: entryOffset,
            generation: entryGeneration,
            used: isWord(token, "n"),
          });
        }

        xrefNumber += 1;
        xrefLeft -= 1;
        place = xrefLeft === 0 ? "xref" : "xrefOffset";

        return true;
      }

      case "afterTrailer": {
        root = Option.fromUndefinedOr(own.get("/Root"));
        place = "startxref";

        return isWord(token, "startxref") && !own.has("/Prev");
      }

      case "startxref": {
        startxref = token.kind === "integer" ? token.value : -1;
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

  /** The object a reference names, where the cross-reference table says a reader finds it. */
  const resolve = (named: Option.Option<Value>): Option.Option<TreeObject> => {
    const value = Option.getOrUndefined(named);

    if (value?.kind !== "reference") return Option.none();

    const { number, generation } = value.reference;
    const object = objects.get(number);
    const entry = xref.get(number);

    return object !== undefined &&
      !object.stream &&
      entry !== undefined &&
      entry.used &&
      object.generation === generation &&
      entry.generation === generation &&
      entry.offset === object.offset
      ? Option.some(object)
      : Option.none();
  };

  /**
   * The pages under a node, each node reached once, its `/Count` direct and in agreement with
   * them; none for anything else.
   */
  const pagesUnder = (
    node: TreeObject,
    depth: number,
    reached: Set<TreeObject>,
  ): Option.Option<number> => {
    if (depth > MAX_DEPTH || reached.has(node)) return Option.none();

    reached.add(node);

    if (node.type === "/Page") return Option.some(1);

    if (node.type !== "/Pages" || Option.isNone(node.kids) || Option.isNone(node.count)) {
      return Option.none();
    }

    let pages = 0;

    for (const kid of node.kids.value) {
      const under = Option.flatMap(
        resolve(Option.some({ kind: "reference", reference: kid })),
        (object) => pagesUnder(object, depth + 1, reached),
      );

      if (Option.isNone(under)) return Option.none();

      pages += under.value;
    }

    return pages === node.count.value ? Option.some(pages) : Option.none();
  };

  /** The pages a reader reaches from the trailer, when the whole file was read as a plain PDF. */
  const count = () => {
    if (place !== "end" || startxref !== xrefAt) return Option.none<number>();

    return Option.flatMap(resolve(root), (catalog) => {
      const pagesRoot = resolve(catalog.pages);

      return catalog.type === "/Catalog"
        ? Option.flatMap(pagesRoot, (node) =>
            node.type === "/Pages"
              ? Option.filter(pagesUnder(node, 0, new Set()), (pages) => pages > 0)
              : Option.none(),
          )
        : Option.none();
    });
  };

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
 * most one end of line. Linear in the bytes; beside the page tree's objects that {@link pageTree}
 * keeps (about 6 MiB at its caps), a few kilobytes whatever their number.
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

  // Where the token being read starts, in bytes from the start of the file.
  let start = 0;
  let consumed = 0;

  const emit = (token: Token) => {
    if (!tree.step(token, start)) failed = true;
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
          start = consumed + at;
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

    consumed += bytes.byteLength;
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

/** The keyword that names the cross-reference table PDF.js starts from. */
const STARTXREF = ascii("startxref");

/**
 * How often `startxref` stands in `bytes`. A piece's first bytes are searched again with the end
 * of the one before, so one cut in two is found; one that fits in neither is in only one search.
 */
const occurrences = (bytes: Uint8Array) => {
  let found = 0;

  for (
    let at = indexOfBytes(bytes, STARTXREF);
    at !== -1;
    at = indexOfBytes(bytes, STARTXREF, at + 1)
  ) {
    found += 1;
  }

  return found;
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
  // Every `startxref` in the bytes, in comments, strings and streams too: PDF.js may take any of
  // them for the file's, so a count is given only when the one the grammar reads is the only one.
  let startxrefs = 0;
  let beforePiece = new Uint8Array(0);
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
    startxrefs += occurrences(concat(beforePiece, bytes.subarray(0, STARTXREF.byteLength - 1)));
    startxrefs += occurrences(bytes);
    beforePiece = lastBytes(beforePiece, bytes, STARTXREF.byteLength - 1);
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
      pageCount: startxrefs === 1 ? counter.finish() : Option.none(),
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
