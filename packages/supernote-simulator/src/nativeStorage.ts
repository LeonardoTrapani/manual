/**
 * Simulator implementation of NativeModules.ManualNativeStorage.
 * Mirrors plugin/android-native/src/io/manual/plugin/{PathGuard,OriginGuard,ManualHttpClient,ManualStorageModule}.java.
 * Verified against the compiled Java classes in test/conformance.test.ts.
 */

import { Effect, FiberSet, FileSystem, Option, Path, Predicate, Schema } from "effect";
import * as Arr from "effect/Array";
import type { HttpClient } from "effect/http";
import * as Rec from "effect/Record";
import * as Str from "effect/String";

import type { NetworkController } from "./network.ts";
import {
  compositeDocInk,
  decodePng,
  encodePng,
  isPngBytes,
  readPngDimensions,
  tileRgba,
} from "./png.ts";
import type { DrawableStroke } from "./types.ts";

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);

  return Buffer.from(bytes).toString("hex");
}

export const PLUGIN_ID = "manualnomad00001";

const PLUGINS_DIR_NAME = "plugins";

const PRIVATE_DATA_DIR_NAME = "data";

export const MAX_PRIVATE_TEXT_BYTES = 4 * 1024 * 1024;

export const MAX_DOWNLOAD_BYTES = 12 * 1024 * 1024;

export const MAX_JSON_REQUEST_BYTES = 256 * 1024;

export const MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024;

export const MAX_META_BYTES = 64 * 1024;

export const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;

export const MAX_UPLOAD_INK_BYTES = 512 * 1024;

export const MAX_TOTAL_UPLOAD_BYTES = 24 * 1024 * 1024;

export const MIN_TIMEOUT_MS = 1_000;

export const MAX_TIMEOUT_MS = 60_000;

export const DEFAULT_JSON_TIMEOUT_MS = 20_000;

export const DEFAULT_UPLOAD_TIMEOUT_MS = 30_000;

const ALLOWED_PUBLIC_SUBDIRS = new Set(["Note/Manual", "MyStyle/Manual", "Document/Manual"]);

/** ManualHttpClient.MAX_PDF_DOWNLOAD_BYTES. */
const MAX_PDF_DOWNLOAD_BYTES = 64 * 1024 * 1024;

/** ManualHttpClient.DEFAULT_PDF_DOWNLOAD_TIMEOUT_MS. */
const DEFAULT_PDF_DOWNLOAD_TIMEOUT_MS = 60_000;

const PDF_MAGIC = Buffer.from("%PDF-", "latin1");

const SHA256_HEX = /^[0-9a-fA-F]{64}$/u;

const sha256OfBytes = (bytes: Uint8Array): Effect.Effect<string, NativeModuleError> =>
  Effect.tryPromise({
    try: () => globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
    catch: mapError("HASH_ERROR"),
  }).pipe(Effect.map((digest) => Buffer.from(digest).toString("hex")));

const CRLF = Buffer.from("\r\n", "utf8");

export class NativeModuleError extends Schema.TaggedError<
  NativeModuleError,
  { readonly brand: unique symbol }
>()("NativeModuleError", {
  code: Schema.String,
  message: Schema.String,
}) {}

const failNative = (code: string, message: string): Effect.Effect<never, NativeModuleError> =>
  Effect.fail(NativeModuleError.make({ code, message }));

function redactSecret(message: string, secret?: string): string {
  if (secret === undefined || secret.length === 0) return message;

  return Str.replaceAll(secret, "[redacted]")(message);
}

function safeErrorMessage(cause: unknown, secret?: string): string {
  const base =
    Predicate.isError(cause) && cause.message.length > 0 ? cause.message : "Native error";

  return redactSecret(base, secret);
}

const isNativeModuleTag = Predicate.isTagged("NativeModuleError");

function isNativeError(cause: unknown): cause is NativeModuleError {
  return isNativeModuleTag(cause) && "code" in cause && Predicate.isString(cause.code);
}

const mapError =
  (code: string, secret?: string) =>
  (cause: unknown): NativeModuleError =>
    isNativeError(cause)
      ? cause
      : NativeModuleError.make({ code, message: safeErrorMessage(cause, secret) });

/** Mirrors Java File.getCanonicalFile(): resolves symlinks along deepest existing ancestor. */
export const canonicalizePath = (
  targetPath: string,
): Effect.Effect<string, NativeModuleError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const abs = path.resolve(targetPath);
    const missing: Array<string> = [];
    let cur = abs;

    while (!(yield* fs.exists(cur).pipe(Effect.orElseSucceed(() => false)))) {
      const parent = path.dirname(cur);

      if (parent === cur) break;

      missing.unshift(path.basename(cur));
      cur = parent;
    }

    const exists = yield* fs.exists(cur).pipe(Effect.orElseSucceed(() => false));

    const baseCanon = exists
      ? yield* fs.realPath(cur).pipe(Effect.mapError(mapError("HTTP_SECURITY_ERROR")))
      : cur;

    return missing.length > 0 ? path.resolve(baseCanon, ...missing) : baseCanon;
  }).pipe(Effect.withSpan("NativeStorage.canonicalizePath"));

function isInsideCanonical(canonicalRoot: string, canonicalTarget: string): boolean {
  const prefix = Str.endsWith("/")(canonicalRoot) ? canonicalRoot : `${canonicalRoot}/`;

  return Str.startsWith(prefix)(canonicalTarget);
}

/** Mirrors PathGuard.validateRelativePath. */
const validateRelativePath = (relPath: string): Effect.Effect<void, NativeModuleError> => {
  if (relPath.length === 0) {
    return failNative("HTTP_SECURITY_ERROR", "Relative path cannot be empty");
  }

  if (Str.includes("\0")(relPath) || Str.includes("\\")(relPath)) {
    return failNative("HTTP_SECURITY_ERROR", "Invalid character in relative path");
  }

  if (Str.startsWith("/")(relPath)) {
    return failNative("HTTP_SECURITY_ERROR", "Relative path must not be absolute");
  }

  for (const part of Str.split("/")(relPath)) {
    if (part.length === 0 || part === "." || part === "..") {
      return failNative("HTTP_SECURITY_ERROR", "Path traversal segment rejected");
    }
  }

  return Effect.void;
};

/** Mirrors PathGuard.resolveExpectedPluginDir. */
export const resolveExpectedPluginDir = (
  filesDir: string,
  pluginId: string,
): Effect.Effect<string, NativeModuleError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;

    if (Str.trim(pluginId).length === 0) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Plugin ID is required");
    }

    yield* validateRelativePath(pluginId);

    if (Str.includes("/")(pluginId)) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Plugin ID must be a single path segment");
    }

    const filesCanon = yield* canonicalizePath(filesDir);
    const pluginsDir = yield* canonicalizePath(path.join(filesCanon, PLUGINS_DIR_NAME));

    if (!isInsideCanonical(filesCanon, pluginsDir)) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Path escapes confined root");
    }

    const pluginDir = yield* canonicalizePath(path.join(pluginsDir, pluginId));

    if (!isInsideCanonical(pluginsDir, pluginDir)) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Path escapes confined root");
    }

    return pluginDir;
  }).pipe(Effect.withSpan("NativeStorage.resolveExpectedPluginDir"));

/** Mirrors PathGuard.resolveExpectedPluginDataRoot. */
export const resolveExpectedPluginDataRoot = (
  filesDir: string,
  pluginId: string,
): Effect.Effect<string, NativeModuleError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const pluginDir = yield* resolveExpectedPluginDir(filesDir, pluginId);
    const dataDir = yield* canonicalizePath(path.join(pluginDir, PRIVATE_DATA_DIR_NAME));

    if (!isInsideCanonical(pluginDir, dataDir)) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Path escapes confined root");
    }

    return dataDir;
  }).pipe(Effect.withSpan("NativeStorage.resolveExpectedPluginDataRoot"));

/** Mirrors PathGuard.resolveTrustedPrivateFile. */
export const resolveTrustedPrivateFile = (
  trustedPrivateRoot: string,
  requestedRootDir: string,
  relPath: string,
): Effect.Effect<string, NativeModuleError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;

    if (Str.trim(requestedRootDir).length === 0) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Private storage root is required");
    }

    if (Str.includes("\0")(requestedRootDir)) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Invalid character in root path");
    }

    yield* validateRelativePath(relPath);
    const trustedCanon = yield* canonicalizePath(trustedPrivateRoot);
    const reqCanon = yield* canonicalizePath(requestedRootDir);

    if (reqCanon !== trustedCanon) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Untrusted private storage root");
    }

    const target = yield* canonicalizePath(path.join(reqCanon, relPath));

    if (!isInsideCanonical(trustedCanon, target)) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Path escapes confined root");
    }

    return target;
  }).pipe(Effect.withSpan("NativeStorage.resolveTrustedPrivateFile"));

/** Mirrors PathGuard.resolveTrustedSourceFile. */
export const resolveTrustedSourceFile = (
  allowedRoots: ReadonlyArray<string>,
  srcAbsPath: string,
): Effect.Effect<string, NativeModuleError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    if (Str.trim(srcAbsPath).length === 0) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Source path is required");
    }

    if (Str.includes("\0")(srcAbsPath)) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Invalid character in source path");
    }

    if (allowedRoots.length === 0) {
      return yield* failNative("HTTP_SECURITY_ERROR", "No trusted source roots configured");
    }

    const srcCanon = yield* canonicalizePath(srcAbsPath);
    const canonRoots = yield* Effect.forEach(allowedRoots, canonicalizePath, { concurrency: 1 });

    if (Arr.some(canonRoots, (rootCanon) => isInsideCanonical(rootCanon, srcCanon))) {
      return srcCanon;
    }

    return yield* failNative("HTTP_SECURITY_ERROR", "Untrusted source file path");
  }).pipe(Effect.withSpan("NativeStorage.resolveTrustedSourceFile"));

/** Mirrors PathGuard.resolveTrustedPublicWorkspaceFile. */
export const resolveTrustedPublicWorkspaceFile = (params: {
  readonly trustedExternalRoot: string;
  readonly requestedExternalRoot?: string;
  readonly allowedSubdir: string;
  readonly relPath: string;
}): Effect.Effect<string, NativeModuleError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { trustedExternalRoot, requestedExternalRoot, allowedSubdir, relPath } = params;
    const trustedCanon = yield* canonicalizePath(trustedExternalRoot);

    if (requestedExternalRoot !== undefined && Str.trim(requestedExternalRoot).length > 0) {
      if (Str.includes("\0")(requestedExternalRoot)) {
        return yield* failNative("HTTP_SECURITY_ERROR", "Invalid character in external root");
      }

      const reqCanon = yield* canonicalizePath(requestedExternalRoot);

      if (reqCanon !== trustedCanon) {
        return yield* failNative("HTTP_SECURITY_ERROR", "Untrusted external storage root");
      }
    }

    if (!ALLOWED_PUBLIC_SUBDIRS.has(allowedSubdir)) {
      return yield* failNative(
        "HTTP_SECURITY_ERROR",
        `Disallowed workspace subdir: ${allowedSubdir}`,
      );
    }

    yield* validateRelativePath(relPath);
    const subRoot = yield* canonicalizePath(path.join(trustedCanon, allowedSubdir));
    const target = yield* canonicalizePath(path.join(subRoot, relPath));

    if (!isInsideCanonical(subRoot, target)) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Path escapes confined root");
    }

    return target;
  }).pipe(Effect.withSpan("NativeStorage.resolveTrustedPublicWorkspaceFile"));

function effectivePort(url: URL): number {
  if (url.port.length > 0) return Number(url.port);

  if (url.protocol === "https:") return 443;

  if (url.protocol === "http:") return 80;

  return -1;
}

/** Mirrors OriginGuard.validatePinnedHttpsUrl. */
export const validatePinnedHttpsUrl = (
  urlStr: string,
  expectedOrigin: string,
): Effect.Effect<URL, NativeModuleError> => {
  const hasBadChars = (s: string): boolean =>
    Str.includes("\r")(s) || Str.includes("\n")(s) || Str.includes("\0")(s);

  if (hasBadChars(urlStr) || hasBadChars(expectedOrigin)) {
    return failNative("HTTP_SECURITY_ERROR", "Malformed URI");
  }

  let target: URL;
  let expected: URL;

  try {
    target = new URL(urlStr);
    expected = new URL(expectedOrigin);
  } catch {
    return failNative("HTTP_SECURITY_ERROR", "Malformed URI");
  }

  if (expected.protocol !== "https:") {
    return failNative("HTTP_SECURITY_ERROR", "Only HTTPS origins are allowed");
  }

  if (
    expected.username.length > 0 ||
    expected.password.length > 0 ||
    target.username.length > 0 ||
    target.password.length > 0
  ) {
    return failNative("HTTP_SECURITY_ERROR", "Embedded URI credentials are forbidden");
  }

  if (expected.hostname.length === 0 || target.hostname.length === 0) {
    return failNative("HTTP_SECURITY_ERROR", "URI host is required");
  }

  if (target.protocol !== "https:") {
    return failNative("HTTP_SECURITY_ERROR", "Target URL must use HTTPS");
  }

  if (Str.toLowerCase(expected.hostname) !== Str.toLowerCase(target.hostname)) {
    return failNative("HTTP_SECURITY_ERROR", "Target host does not match pinned origin");
  }

  if (effectivePort(expected) !== effectivePort(target)) {
    return failNative("HTTP_SECURITY_ERROR", "Target port does not match pinned origin");
  }

  return Effect.succeed(target);
};

/** Mirrors ManualHttpClient.validateBearerToken. */
export const validateBearerToken = (
  bearerToken?: string,
): Effect.Effect<void, NativeModuleError> => {
  if (bearerToken === undefined) return Effect.void;

  if (
    Str.includes("\r")(bearerToken) ||
    Str.includes("\n")(bearerToken) ||
    Str.includes("\0")(bearerToken)
  ) {
    return failNative("HTTP_SECURITY_ERROR", "Invalid characters in authorization token");
  }

  return Effect.void;
};

function clampTimeout(timeoutMs: number, fallback: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fallback;

  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(timeoutMs)));
}

const writeAtomic = (
  target: string,
  data: Uint8Array,
  lockDown: boolean,
): Effect.Effect<void, NativeModuleError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.dirname(target);
    yield* fs
      .makeDirectory(parent, { recursive: true })
      .pipe(Effect.mapError(mapError("WRITE_ERROR")));
    const tmp = path.join(parent, `${path.basename(target)}.tmp.${randomHex(6)}`);

    yield* Effect.acquireUseRelease(
      fs
        .writeFile(tmp, data, lockDown ? { mode: 0o600 } : undefined)
        .pipe(Effect.mapError(mapError("WRITE_ERROR"))),
      () =>
        Effect.gen(function* () {
          yield* fs.rename(tmp, target);

          if (lockDown) {
            yield* fs.chmod(target, 0o600);
          }
        }).pipe(Effect.mapError(mapError("WRITE_ERROR"))),
      () => fs.remove(tmp, { force: true }).pipe(Effect.ignore),
    );
  }).pipe(Effect.withSpan("NativeStorage.writeAtomic"));

function partHeader(
  boundary: string,
  fieldName: string,
  contentType: string,
  fileName?: string,
): Buffer {
  const disposition =
    fileName === undefined
      ? `Content-Disposition: form-data; name="${fieldName}"\r\n`
      : `Content-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\n`;

  return Buffer.from(`--${boundary}\r\n${disposition}Content-Type: ${contentType}\r\n\r\n`, "utf8");
}

const readBoundedFile = (params: {
  readonly filePath: string;
  readonly maxBytes: number;
  readonly sizeErrorCode: string;
  readonly label: string;
}): Effect.Effect<Buffer, NativeModuleError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(params.filePath).pipe(Effect.orElseSucceed(() => false));

    if (!exists) {
      return yield* failNative("FILE_NOT_FOUND", `${params.label} file does not exist`);
    }

    const info = yield* fs.stat(params.filePath).pipe(Effect.mapError(mapError("READ_ERROR")));

    if (info.type !== "File") {
      return yield* failNative("FILE_NOT_FOUND", `${params.label} file does not exist`);
    }

    if (Number(info.size) > params.maxBytes) {
      return yield* failNative(
        params.sizeErrorCode,
        `${params.label} exceeds maximum allowed size`,
      );
    }

    const bytes = yield* fs.readFile(params.filePath).pipe(Effect.mapError(mapError("READ_ERROR")));

    return Buffer.from(bytes);
  }).pipe(Effect.withSpan("NativeStorage.readBoundedFile"));

const resolveValidatedUploadPng = (
  trustedPrivateRoot: string,
  absPath: string,
  label: string,
): Effect.Effect<Buffer, NativeModuleError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const resolved = yield* resolveTrustedSourceFile([trustedPrivateRoot], absPath);
    const exists = yield* fs.exists(resolved).pipe(Effect.orElseSucceed(() => false));

    if (!exists) {
      return yield* failNative("FILE_NOT_FOUND", `${label} file does not exist`);
    }

    const info = yield* fs.stat(resolved).pipe(Effect.mapError(mapError("READ_ERROR")));

    if (info.type !== "File") {
      return yield* failNative("FILE_NOT_FOUND", `${label} file does not exist`);
    }

    const size = Number(info.size);

    if (size <= 0) {
      return yield* failNative("INVALID_PNG", `${label} file is empty`);
    }

    if (size > MAX_UPLOAD_IMAGE_BYTES) {
      return yield* failNative("PAYLOAD_TOO_LARGE", `${label} exceeds maximum allowed size`);
    }

    const raw = yield* fs.readFile(resolved).pipe(Effect.mapError(mapError("READ_ERROR")));
    const bytes = Buffer.from(raw);

    if (!isPngBytes(bytes)) {
      return yield* failNative("INVALID_PNG", `${label} is not a valid PNG`);
    }

    return bytes;
  }).pipe(Effect.withSpan("NativeStorage.resolveValidatedUploadPng"));

const NullableText = Schema.NullOr(Schema.String);

type NullableText = typeof NullableText.Type;

function fromNullableText(value: NullableText): Option.Option<string> {
  return Predicate.isString(value) ? Option.some(value) : Option.none();
}

export interface NativeStorageConfig {
  readonly filesDir: string;
  readonly externalStorageDir: string;
  readonly network: NetworkController;
  readonly pluginId?: string;
  readonly legacyUnsignedInk?: boolean;
}

export interface SimulatedManualNativeStorage {
  readonly filesDir: string;
  readonly pluginDir: string;
  readonly privateRoot: string;
  readonly externalStorageDir: string;
  getStorageRoots(): Promise<{ readonly externalStorageDir: string }>;
  readPrivateText(rootDir: string, relPath: string): Promise<NullableText>;
  writePrivateText(rootDir: string, relPath: string, content: string): Promise<boolean>;
  deletePrivateFile(rootDir: string, relPath: string): Promise<boolean>;
  copyFileToPrivate(
    srcAbsPath: string,
    rootDir: string,
    relPath: string,
  ): Promise<{ readonly path: string; readonly byteLength: number }>;
  fileInfo(absPath: string): Promise<{
    readonly exists: boolean;
    readonly byteLength: number;
    readonly isPng: boolean;
    readonly width?: number;
    readonly height?: number;
  }>;
  sha256File(absPath: string): Promise<{ readonly sha256: string; readonly byteLength: number }>;
  downloadPdfToPublic(
    url: string,
    bearerToken: string,
    expectedOrigin: string,
    expectedSha256: string,
    expectedByteLength: number,
    externalRoot: string,
    relPath: string,
    timeoutMs: number,
  ): Promise<{ readonly path: string; readonly sha256: string; readonly byteLength: number }>;
  downloadPngToPrivate(
    url: string,
    bearerToken: string,
    expectedOrigin: string,
    rootDir: string,
    relPath: string,
  ): Promise<{
    readonly path: string;
    readonly width: number;
    readonly height: number;
    readonly byteLength: number;
  }>;
  requestJson(
    method: string,
    url: string,
    expectedOrigin: string,
    bearerToken: NullableText,
    jsonBody: NullableText,
    timeoutMs: number,
  ): Promise<{ readonly status: number; readonly body: string }>;
  uploadPromptMultipart(
    url: string,
    expectedOrigin: string,
    bearerToken: NullableText,
    metaJson: string,
    imageAbsPath: string,
    imageFileName: string,
    pageAbsPath: NullableText,
    inkAbsPath: NullableText,
    timeoutMs: number,
  ): Promise<{ readonly status: number; readonly body: string }>;
  compositeDocInkPng(
    basePngPath: string,
    strokes: ReadonlyArray<DrawableStroke>,
    pageWidth: number,
    pageHeight: number,
    outRootDir: string,
    outRelPath: string,
  ): Promise<{
    readonly path: string;
    readonly width: number;
    readonly height: number;
    readonly byteLength: number;
  }>;
  prepareTemplateTiles(
    srcPngPath: string,
    targetWidth: number,
    targetHeight: number,
    externalRoot: string,
    baseRelPrefix: string,
  ): Promise<{
    readonly tiles: ReadonlyArray<string>;
    readonly width: number;
    readonly height: number;
    readonly sourceWidth: number;
    readonly sourceHeight: number;
    readonly pageCount: number;
  }>;
}

function buildRequestHeaders(params: {
  readonly accept: string;
  readonly bearerToken: Option.Option<string>;
  readonly contentType: Option.Option<string>;
}): Readonly<Record<string, string>> {
  const entries: Array<readonly [string, string]> = [
    ["Accept", params.accept],
    ["X-Manual-Plugin-Version", "0.1.0-alpha.4"],
  ];

  if (Option.isSome(params.bearerToken) && params.bearerToken.value.length > 0) {
    entries.push(["Authorization", `Bearer ${params.bearerToken.value}`]);
  }

  if (Option.isSome(params.contentType)) {
    entries.push(["Content-Type", params.contentType.value]);
  }

  return Rec.fromEntries(entries);
}

const buildMultipartBody = (params: {
  readonly privateRoot: string;
  readonly metaJson: string;
  readonly imageAbsPath: string;
  readonly imageFileName: string;
  readonly pageOpt: Option.Option<string>;
  readonly inkOpt: Option.Option<string>;
}): Effect.Effect<
  { readonly boundary: string; readonly body: Buffer },
  NativeModuleError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    if (params.metaJson.length === 0) {
      return yield* failNative("HTTP_SECURITY_ERROR", "Prompt metadata JSON is required");
    }

    const metaBytes = Buffer.from(params.metaJson, "utf8");

    if (metaBytes.byteLength > MAX_META_BYTES) {
      return yield* failNative("PAYLOAD_TOO_LARGE", "Prompt metadata exceeds maximum allowed size");
    }

    const imageBytes = yield* resolveValidatedUploadPng(
      params.privateRoot,
      params.imageAbsPath,
      "Prompt image",
    );

    const safeImageName = params.imageFileName === "lasso.png" ? "lasso.png" : "page.png";

    let pageBytes: Option.Option<Buffer> = Option.none();

    if (Option.isSome(params.pageOpt) && params.pageOpt.value.length > 0) {
      const loadedPage = yield* resolveValidatedUploadPng(
        params.privateRoot,
        params.pageOpt.value,
        "Context page image",
      );

      pageBytes = Option.some(loadedPage);
    }

    let inkBytes: Option.Option<Buffer> = Option.none();

    if (Option.isSome(params.inkOpt) && params.inkOpt.value.length > 0) {
      const inkPath = yield* resolveTrustedSourceFile([params.privateRoot], params.inkOpt.value);

      const loadedInk = yield* readBoundedFile({
        filePath: inkPath,
        maxBytes: MAX_UPLOAD_INK_BYTES,
        sizeErrorCode: "PAYLOAD_TOO_LARGE",
        label: "Ink payload",
      });

      inkBytes = Option.some(loadedInk);
    }

    const boundary = `----ManualBoundary${randomHex(16)}`;

    const chunks: Array<Buffer> = [
      partHeader(boundary, "meta", "application/json; charset=utf-8"),
      metaBytes,
      CRLF,
      partHeader(boundary, "image", "image/png", safeImageName),
      imageBytes,
      CRLF,
    ];

    if (Option.isSome(pageBytes)) {
      chunks.push(
        partHeader(boundary, "page", "image/png", "context-page.png"),
        pageBytes.value,
        CRLF,
      );
    }

    if (Option.isSome(inkBytes)) {
      chunks.push(
        partHeader(boundary, "ink", "application/json; charset=utf-8"),
        inkBytes.value,
        CRLF,
      );
    }

    chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
    const body = Buffer.concat(chunks);

    if (body.byteLength > MAX_TOTAL_UPLOAD_BYTES) {
      return yield* failNative(
        "PAYLOAD_TOO_LARGE",
        `Total multipart upload exceeds maximum allowed size (${MAX_TOTAL_UPLOAD_BYTES} bytes)`,
      );
    }

    return { boundary, body };
  });

export const createManualNativeStorage = Effect.fn("NativeStorage.create")(function* (
  config: NativeStorageConfig,
) {
  const fs = yield* FileSystem.FileSystem;

  const runPromise = yield* FiberSet.makeRuntimePromise<
    FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
  >();

  yield* fs
    .makeDirectory(config.filesDir, { recursive: true })
    .pipe(Effect.mapError(mapError("ROOTS_ERROR")));
  yield* fs
    .makeDirectory(config.externalStorageDir, { recursive: true })
    .pipe(Effect.mapError(mapError("ROOTS_ERROR")));

  const filesDir = yield* canonicalizePath(config.filesDir);
  const pluginId = config.pluginId ?? PLUGIN_ID;
  const pluginDir = yield* resolveExpectedPluginDir(filesDir, pluginId);
  const privateRoot = yield* resolveExpectedPluginDataRoot(filesDir, pluginId);
  const externalStorageDir = yield* canonicalizePath(config.externalStorageDir);

  yield* fs
    .makeDirectory(pluginDir, { recursive: true })
    .pipe(Effect.mapError(mapError("ROOTS_ERROR")));

  const { network } = config;

  const api: SimulatedManualNativeStorage = {
    filesDir,
    pluginDir,
    privateRoot,
    externalStorageDir,

    getStorageRoots() {
      return runPromise(Effect.succeed({ externalStorageDir }));
    },

    readPrivateText(rootDir, relPath) {
      return runPromise(
        Effect.gen(function* () {
          const target = yield* resolveTrustedPrivateFile(privateRoot, rootDir, relPath);
          const exists = yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false));

          if (!exists) return null;

          const info = yield* fs.stat(target).pipe(Effect.mapError(mapError("READ_ERROR")));

          if (info.type !== "File") return null;

          const bytes = yield* readBoundedFile({
            filePath: target,
            maxBytes: MAX_PRIVATE_TEXT_BYTES,
            sizeErrorCode: "READ_ERROR",
            label: "File",
          });

          return bytes.toString("utf8");
        }),
      );
    },

    writePrivateText(rootDir, relPath, content) {
      return runPromise(
        Effect.gen(function* () {
          const bytes = Buffer.from(content, "utf8");

          if (bytes.byteLength > MAX_PRIVATE_TEXT_BYTES) {
            return yield* failNative(
              "WRITE_TOO_LARGE",
              `Private text exceeds maximum allowed size (${MAX_PRIVATE_TEXT_BYTES} bytes)`,
            );
          }

          const target = yield* resolveTrustedPrivateFile(privateRoot, rootDir, relPath);
          yield* writeAtomic(target, bytes, true);

          return true;
        }),
      );
    },

    deletePrivateFile(rootDir, relPath) {
      return runPromise(
        Effect.gen(function* () {
          const target = yield* resolveTrustedPrivateFile(privateRoot, rootDir, relPath);
          yield* fs.remove(target, { force: true }).pipe(Effect.mapError(mapError("DELETE_ERROR")));

          return true;
        }),
      );
    },

    copyFileToPrivate(srcAbsPath, rootDir, relPath) {
      return runPromise(
        Effect.gen(function* () {
          const src = yield* resolveTrustedSourceFile([privateRoot], srcAbsPath);

          const bytes = yield* readBoundedFile({
            filePath: src,
            maxBytes: MAX_DOWNLOAD_BYTES,
            sizeErrorCode: "COPY_ERROR",
            label: "Source file",
          });

          if (!isPngBytes(bytes)) {
            return yield* failNative("INVALID_PNG", "Source file is not a valid PNG");
          }

          const target = yield* resolveTrustedPrivateFile(privateRoot, rootDir, relPath);
          yield* writeAtomic(target, bytes, true);

          return { path: target, byteLength: bytes.byteLength };
        }),
      );
    },

    fileInfo(absPath) {
      return runPromise(
        Effect.gen(function* () {
          if (absPath.length === 0) {
            return { exists: false, byteLength: 0, isPng: false };
          }

          const canon = yield* resolveTrustedSourceFile([privateRoot], absPath);
          const exists = yield* fs.exists(canon).pipe(Effect.orElseSucceed(() => false));

          if (!exists) {
            return { exists: false, byteLength: 0, isPng: false };
          }

          const info = yield* fs.stat(canon).pipe(Effect.mapError(mapError("INFO_ERROR")));

          if (info.type !== "File") {
            return { exists: false, byteLength: 0, isPng: false };
          }

          const bytes = yield* fs.readFile(canon).pipe(Effect.mapError(mapError("INFO_ERROR")));
          const dims = readPngDimensions(bytes);

          if (Option.isNone(dims)) {
            return { exists: true, byteLength: bytes.byteLength, isPng: false };
          }

          return {
            exists: true,
            byteLength: bytes.byteLength,
            isPng: true,
            width: dims.value.width,
            height: dims.value.height,
          };
        }),
      );
    },

    sha256File(absPath) {
      return runPromise(
        Effect.gen(function* () {
          const canon = yield* resolveTrustedSourceFile(
            [privateRoot, externalStorageDir],
            absPath,
          ).pipe(
            Effect.mapError((err) =>
              NativeModuleError.make({ code: "HASH_SECURITY_ERROR", message: err.message }),
            ),
          );

          const exists = yield* fs.exists(canon).pipe(Effect.orElseSucceed(() => false));

          const info = exists
            ? yield* fs.stat(canon).pipe(Effect.mapError(mapError("HASH_ERROR")))
            : undefined;

          if (info?.type !== "File") {
            return yield* failNative("FILE_NOT_FOUND", "File does not exist");
          }

          const bytes = yield* fs.readFile(canon).pipe(Effect.mapError(mapError("HASH_ERROR")));

          return { sha256: yield* sha256OfBytes(bytes), byteLength: bytes.byteLength };
        }),
      );
    },

    downloadPdfToPublic(
      urlStr,
      bearerToken,
      expectedOrigin,
      expectedSha256,
      expectedByteLength,
      externalRoot,
      relPath,
      timeoutMs,
    ) {
      return runPromise(
        Effect.gen(function* () {
          const path = yield* Path.Path;

          const target = yield* resolveTrustedPublicWorkspaceFile({
            trustedExternalRoot: externalStorageDir,
            requestedExternalRoot: externalRoot,
            allowedSubdir: "Document/Manual",
            relPath,
          });

          yield* validateBearerToken(bearerToken);
          yield* validatePinnedHttpsUrl(urlStr, expectedOrigin);

          if (!SHA256_HEX.test(expectedSha256)) {
            return yield* failNative(
              "HTTP_SECURITY_ERROR",
              "Expected SHA-256 hex digest is required",
            );
          }

          const expectedLength = Math.round(expectedByteLength);

          if (expectedLength < 5 || expectedLength > MAX_PDF_DOWNLOAD_BYTES) {
            return yield* failNative(
              "PAYLOAD_TOO_LARGE",
              `Expected PDF byte length is out of allowed bounds (5..${MAX_PDF_DOWNLOAD_BYTES})`,
            );
          }

          yield* fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.mapError(mapError("DOWNLOAD_ERROR", bearerToken)));

          if (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false))) {
            return yield* failNative("FILE_ALREADY_EXISTS", "Destination PDF already exists");
          }

          const res = yield* network
            .send({
              method: "GET",
              url: urlStr,
              headers: buildRequestHeaders({
                accept: "application/pdf",
                bearerToken: Option.some(bearerToken),
                contentType: Option.none(),
              }),
              timeoutMs: clampTimeout(timeoutMs, DEFAULT_PDF_DOWNLOAD_TIMEOUT_MS),
            })
            .pipe(Effect.mapError(mapError("DOWNLOAD_ERROR", bearerToken)));

          if (res.status >= 300 && res.status < 400) {
            return yield* failNative(
              "HTTP_REDIRECT_BLOCKED",
              "Redirect blocked to protect device token",
            );
          }

          if (res.status !== 200) {
            return yield* failNative(
              `HTTP_${res.status}`,
              `PDF download failed with HTTP ${res.status}`,
            );
          }

          if (res.body.byteLength > MAX_PDF_DOWNLOAD_BYTES) {
            return yield* failNative("PAYLOAD_TOO_LARGE", "PDF exceeds 64 MiB download limit");
          }

          const body = Buffer.from(res.body);

          if (!body.subarray(0, 1024).includes(PDF_MAGIC)) {
            return yield* failNative("INVALID_PDF", "Missing PDF header");
          }

          if (body.byteLength !== expectedLength) {
            return yield* failNative(
              "PDF_LENGTH_MISMATCH",
              `Downloaded PDF length (${body.byteLength}) does not match expected length (${expectedLength})`,
            );
          }

          const sha256 = yield* sha256OfBytes(body);

          if (sha256 !== Str.toLowerCase(expectedSha256)) {
            return yield* failNative(
              "PDF_HASH_MISMATCH",
              "Downloaded PDF SHA-256 does not match the expected digest",
            );
          }

          // PathGuard.moveIfAbsent: a temporary file next to the target, moved only into a free name.
          const tmp = path.join(path.dirname(target), `.manual_dl_${randomHex(6)}.tmp`);
          yield* Effect.acquireUseRelease(
            fs.writeFile(tmp, body).pipe(Effect.mapError(mapError("DOWNLOAD_ERROR"))),
            () =>
              Effect.gen(function* () {
                if (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false))) {
                  return yield* failNative("FILE_ALREADY_EXISTS", "Destination PDF already exists");
                }

                // A hard link fails when the name is taken, so an existing file is never replaced.
                yield* fs.link(tmp, target).pipe(Effect.mapError(mapError("FILE_ALREADY_EXISTS")));
              }),
            () => fs.remove(tmp, { force: true }).pipe(Effect.ignore),
          );

          return { path: target, sha256, byteLength: body.byteLength };
        }),
      );
    },

    downloadPngToPrivate(urlStr, bearerToken, expectedOrigin, rootDir, relPath) {
      return runPromise(
        Effect.gen(function* () {
          yield* validateBearerToken(bearerToken);
          yield* validatePinnedHttpsUrl(urlStr, expectedOrigin);
          const target = yield* resolveTrustedPrivateFile(privateRoot, rootDir, relPath);

          const headers = buildRequestHeaders({
            accept: "image/png",
            bearerToken: Option.some(bearerToken),
            contentType: Option.none(),
          });

          const res = yield* network
            .send({
              method: "GET",
              url: urlStr,
              headers,
              timeoutMs: DEFAULT_UPLOAD_TIMEOUT_MS,
            })
            .pipe(Effect.mapError(mapError("DOWNLOAD_ERROR", bearerToken)));

          if (res.status >= 300 && res.status < 400) {
            return yield* failNative(
              "HTTP_REDIRECT_BLOCKED",
              "Redirect blocked to protect device token",
            );
          }

          if (res.status !== 200) {
            return yield* failNative(
              `HTTP_${res.status}`,
              `Download failed with HTTP ${res.status}`,
            );
          }

          if (res.body.byteLength > MAX_DOWNLOAD_BYTES) {
            return yield* failNative("PAYLOAD_TOO_LARGE", "Payload exceeds size limit");
          }

          const dims = readPngDimensions(res.body);

          if (Option.isNone(dims)) {
            return yield* failNative("INVALID_PNG", "Downloaded payload is not a valid PNG");
          }

          yield* writeAtomic(target, res.body, true);

          return {
            path: target,
            width: dims.value.width,
            height: dims.value.height,
            byteLength: res.body.byteLength,
          };
        }),
      );
    },

    requestJson(method, urlStr, expectedOrigin, bearerToken, jsonBody, timeoutMs) {
      const tokenOpt = fromNullableText(bearerToken);
      const bodyOpt = fromNullableText(jsonBody);
      const secret = Option.getOrUndefined(tokenOpt);

      return runPromise(
        Effect.gen(function* () {
          const normalizedMethod = Str.toUpperCase(Str.trim(method));

          if (normalizedMethod !== "GET" && normalizedMethod !== "POST") {
            return yield* failNative(
              "HTTP_SECURITY_ERROR",
              `Unsupported HTTP method: ${normalizedMethod}`,
            );
          }

          const httpMethod: "GET" | "POST" = normalizedMethod === "POST" ? "POST" : "GET";

          yield* validateBearerToken(secret);
          yield* validatePinnedHttpsUrl(urlStr, expectedOrigin);

          let bodyBytes: Option.Option<Buffer> = Option.none();

          if (normalizedMethod === "POST" && Option.isSome(bodyOpt)) {
            const encoded = Buffer.from(bodyOpt.value, "utf8");

            if (encoded.byteLength > MAX_JSON_REQUEST_BYTES) {
              return yield* failNative(
                "PAYLOAD_TOO_LARGE",
                `JSON request body exceeds maximum size (${MAX_JSON_REQUEST_BYTES} bytes)`,
              );
            }

            bodyBytes = Option.some(encoded);
          } else if (
            normalizedMethod !== "POST" &&
            Option.isSome(bodyOpt) &&
            bodyOpt.value.length > 0
          ) {
            return yield* failNative(
              "HTTP_SECURITY_ERROR",
              `Request body is not allowed for ${normalizedMethod}`,
            );
          }

          const headers = buildRequestHeaders({
            accept: "application/json",
            bearerToken: tokenOpt,
            contentType: Option.isSome(bodyBytes)
              ? Option.some("application/json; charset=utf-8")
              : Option.none(),
          });

          const rawReq = Option.isSome(bodyBytes)
            ? {
                method: httpMethod,
                url: urlStr,
                headers,
                body: bodyBytes.value,
                timeoutMs: clampTimeout(timeoutMs, DEFAULT_JSON_TIMEOUT_MS),
              }
            : {
                method: httpMethod,
                url: urlStr,
                headers,
                timeoutMs: clampTimeout(timeoutMs, DEFAULT_JSON_TIMEOUT_MS),
              };

          const res = yield* network
            .send(rawReq)
            .pipe(Effect.mapError(mapError("HTTP_NETWORK_ERROR", secret)));

          if (res.status >= 300 && res.status < 400) {
            return yield* failNative(
              "HTTP_REDIRECT_BLOCKED",
              `Redirect blocked (HTTP ${res.status}) to protect device token and payload`,
            );
          }

          if (res.body.byteLength > MAX_JSON_RESPONSE_BYTES) {
            return yield* failNative(
              "PAYLOAD_TOO_LARGE",
              "HTTP response exceeds maximum allowed size",
            );
          }

          return { status: res.status, body: new TextDecoder().decode(res.body) };
        }),
      );
    },

    uploadPromptMultipart(
      urlStr,
      expectedOrigin,
      bearerToken,
      metaJson,
      imageAbsPath,
      imageFileName,
      pageAbsPath,
      inkAbsPath,
      timeoutMs,
    ) {
      const tokenOpt = fromNullableText(bearerToken);
      const pageOpt = fromNullableText(pageAbsPath);
      const inkOpt = fromNullableText(inkAbsPath);
      const secret = Option.getOrUndefined(tokenOpt);

      return runPromise(
        Effect.gen(function* () {
          yield* validateBearerToken(secret);
          yield* validatePinnedHttpsUrl(urlStr, expectedOrigin);

          const { boundary, body } = yield* buildMultipartBody({
            privateRoot,
            metaJson,
            imageAbsPath,
            imageFileName,
            pageOpt,
            inkOpt,
          });

          const headers = buildRequestHeaders({
            accept: "application/json",
            bearerToken: tokenOpt,
            contentType: Option.some(`multipart/form-data; boundary=${boundary}`),
          });

          const res = yield* network
            .send({
              method: "POST",
              url: urlStr,
              headers,
              body,
              timeoutMs: clampTimeout(timeoutMs, DEFAULT_UPLOAD_TIMEOUT_MS),
            })
            .pipe(Effect.mapError(mapError("HTTP_NETWORK_ERROR", secret)));

          if (res.status >= 300 && res.status < 400) {
            return yield* failNative(
              "HTTP_REDIRECT_BLOCKED",
              `Redirect blocked (HTTP ${res.status}) to protect device token and payload`,
            );
          }

          if (res.body.byteLength > MAX_JSON_RESPONSE_BYTES) {
            return yield* failNative(
              "PAYLOAD_TOO_LARGE",
              "HTTP response exceeds maximum allowed size",
            );
          }

          return { status: res.status, body: new TextDecoder().decode(res.body) };
        }),
      );
    },

    compositeDocInkPng(basePngPath, strokes, pageWidth, pageHeight, outRootDir, outRelPath) {
      return runPromise(
        Effect.gen(function* () {
          if (pageWidth <= 0 || pageHeight <= 0) {
            return yield* failNative("INVALID_SIZE", "Page dimensions must be positive");
          }

          const src = yield* resolveTrustedSourceFile([privateRoot], basePngPath);

          const srcBytes = yield* readBoundedFile({
            filePath: src,
            maxBytes: MAX_DOWNLOAD_BYTES,
            sizeErrorCode: "COMPOSITE_ERROR",
            label: "Base DOC PNG",
          });

          if (!isPngBytes(srcBytes)) {
            return yield* failNative("INVALID_PNG", "Base DOC file is not a valid PNG");
          }

          const decoded = decodePng(srcBytes);

          // Older JS passed unsigned ARGB. Let the same simulated getInt conversion handle both.
          const bridgeStrokes =
            config.legacyUnsignedInk === true
              ? Arr.map(strokes, (stroke) => ({ ...stroke, color: stroke.color >>> 0 }))
              : strokes;

          const composited = compositeDocInk(decoded, bridgeStrokes, {
            width: pageWidth,
            height: pageHeight,
          });

          const encoded = encodePng(composited);
          const outPath = yield* resolveTrustedPrivateFile(privateRoot, outRootDir, outRelPath);
          yield* writeAtomic(outPath, encoded, true);

          return {
            path: outPath,
            width: composited.width,
            height: composited.height,
            byteLength: encoded.byteLength,
          };
        }),
      );
    },

    prepareTemplateTiles(srcPngPath, targetWidth, targetHeight, externalRoot, baseRelPrefix) {
      return runPromise(
        Effect.gen(function* () {
          const tw = Math.round(targetWidth);
          const th = Math.round(targetHeight);

          if (tw <= 0 || th <= 0) {
            return yield* failNative("INVALID_SIZE", "Target tile size must be positive");
          }

          const src = yield* resolveTrustedSourceFile([privateRoot], srcPngPath);

          const srcBytes = yield* readBoundedFile({
            filePath: src,
            maxBytes: MAX_DOWNLOAD_BYTES,
            sizeErrorCode: "TILE_ERROR",
            label: "Section PNG",
          });

          if (!isPngBytes(srcBytes)) {
            return yield* failNative("INVALID_PNG", "Section file is not a valid PNG");
          }

          const decoded = decodePng(srcBytes);
          const tileImgs = tileRgba(decoded, tw, th);

          const tilePaths = yield* Effect.forEach(
            tileImgs,
            (tileImg, i) =>
              Effect.gen(function* () {
                const outPath = yield* resolveTrustedPublicWorkspaceFile({
                  trustedExternalRoot: externalStorageDir,
                  requestedExternalRoot: externalRoot,
                  allowedSubdir: "MyStyle/Manual",
                  relPath: `${baseRelPrefix}_p${i}.png`,
                });

                yield* writeAtomic(outPath, encodePng(tileImg), false);

                return outPath;
              }),
            { concurrency: 1 },
          );

          return {
            tiles: tilePaths,
            width: tw,
            height: th,
            sourceWidth: decoded.width,
            sourceHeight: decoded.height,
            pageCount: tilePaths.length,
          };
        }),
      );
    },
  };

  return api;
});
