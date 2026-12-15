import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DrawableStrokePayload,
  NativeStorageBridge,
  SdkApiResponse,
  SdkDataAccessor,
  SdkElement,
  SdkLassoPreview,
  SdkRect,
  SupernoteHostBridge,
} from "../src/core/types";
import { createBlankRgba, decodePng, drawLineOnRgba, encodePng } from "./pngCodec.ts";

const MAX_PRIVATE_TEXT_BYTES = 4 * 1024 * 1024;

const __dirname = dirname(fileURLToPath(import.meta.url));

export const MANIFEST_PLUGIN_ID: string = JSON.parse(
  readFileSync(resolve(__dirname, "..", "PluginConfig.json"), "utf8"),
).pluginID;

/**
 * Mirrors Java File.getCanonicalFile(): resolves symlinks along the deepest
 * existing ancestor while normalizing any non-existent trailing segments.
 */
function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  const missing: string[] = [];
  let cur = abs;

  while (!existsSync(cur)) {
    const parent = dirname(cur);

    if (parent === cur) {
      break;
    }

    missing.unshift(basename(cur));
    cur = parent;
  }

  const baseCanon = existsSync(cur) ? realpathSync(cur) : cur;

  return missing.length > 0 ? resolve(baseCanon, ...missing) : baseCanon;
}

function ensureInside(rootDir: string, relPath: string): string {
  if (
    !relPath ||
    relPath.includes("\0") ||
    relPath.startsWith("/") ||
    relPath.includes("\\") ||
    relPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }

  const canonRoot = canonicalizePath(rootDir);
  const canonTarget = canonicalizePath(join(canonRoot, relPath));

  if (!canonTarget.startsWith(`${canonRoot}/`)) {
    throw new Error(`Path escapes root: ${canonTarget}`);
  }

  return canonTarget;
}

function isPngBuffer(buf: Buffer | Uint8Array): boolean {
  return (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[12] === 0x49 &&
    buf[13] === 0x48 &&
    buf[14] === 0x44 &&
    buf[15] === 0x52
  );
}

/**
 * Node implementation of NativeStorageBridge matching Android ManualStorageModule semantics:
 * - Private storage strictly confined to <filesDir>/plugins/<pluginID>/data (Supernote Default Accessible Scope)
 * - Canonical comparison of caller rootDir against expected SDK plugin data directory
 * - Source reads strictly confined to <filesDir>/plugins/<pluginID>/data (no foreign cache/external roots)
 * - 4MB private text cap, pinned origin downloads, real PNG compositing & tiling
 */
export class NodeNativeStorage implements NativeStorageBridge {
  readonly filesDir: string;
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly privateRoot: string;
  readonly externalStorageDir: string;
  private readonly opts: { allowLoopbackHttp?: boolean };

  constructor(
    filesDir: string,
    externalStorageDir: string,
    opts: { allowLoopbackHttp?: boolean; pluginId?: string } = { allowLoopbackHttp: true },
  ) {
    mkdirSync(filesDir, { recursive: true });
    mkdirSync(externalStorageDir, { recursive: true });
    this.filesDir = canonicalizePath(filesDir);
    this.pluginId = opts.pluginId ?? MANIFEST_PLUGIN_ID;
    this.pluginDir = canonicalizePath(join(this.filesDir, "plugins", this.pluginId));
    this.privateRoot = canonicalizePath(join(this.pluginDir, "data"));
    this.externalStorageDir = canonicalizePath(externalStorageDir);
    this.opts = opts;
    mkdirSync(this.pluginDir, { recursive: true });
  }

  private resolveTrustedPrivate(rootDir: string, relPath: string): string {
    if (!rootDir || !rootDir.trim()) {
      throw new Error("Private storage root is required");
    }

    if (rootDir.includes("\0")) {
      throw new Error("Invalid character in root path");
    }

    const reqRoot = canonicalizePath(rootDir);

    if (reqRoot !== this.privateRoot) {
      throw new Error(`Untrusted private storage root: ${rootDir}`);
    }

    const target = ensureInside(reqRoot, relPath);

    if (!target.startsWith(`${this.privateRoot}/`)) {
      throw new Error(`Path escapes trusted private root: ${target}`);
    }

    return target;
  }

  private resolveTrustedSource(srcAbsPath: string): string {
    if (!srcAbsPath || !srcAbsPath.trim() || srcAbsPath.includes("\0")) {
      throw new Error("Source path is required");
    }

    const canon = canonicalizePath(srcAbsPath);

    if (!canon.startsWith(`${this.privateRoot}/`)) {
      throw new Error(`Untrusted source file path: ${srcAbsPath}`);
    }

    return canon;
  }

  async getStorageRoots() {
    return { externalStorageDir: this.externalStorageDir };
  }

  async readPrivateText(rootDir: string, relPath: string): Promise<string | null> {
    const target = this.resolveTrustedPrivate(rootDir, relPath);

    if (!existsSync(target)) return null;
    const buf = readFileSync(target);

    if (buf.byteLength > MAX_PRIVATE_TEXT_BYTES) {
      throw new Error("File exceeds maximum allowed size");
    }

    return buf.toString("utf8");
  }

  async writePrivateText(rootDir: string, relPath: string, content: string): Promise<boolean> {
    const bytes = Buffer.from(content ?? "", "utf8");

    if (bytes.byteLength > MAX_PRIVATE_TEXT_BYTES) {
      throw new Error("Private text exceeds maximum allowed size");
    }

    const target = this.resolveTrustedPrivate(rootDir, relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);

    return true;
  }

  async deletePrivateFile(rootDir: string, relPath: string): Promise<boolean> {
    const target = this.resolveTrustedPrivate(rootDir, relPath);

    if (existsSync(target)) {
      rmSync(target, { force: true });
    }

    return true;
  }

  async copyFileToPrivate(srcAbsPath: string, rootDir: string, relPath: string) {
    const src = this.resolveTrustedSource(srcAbsPath);

    if (!existsSync(src)) {
      throw new Error("Source file does not exist");
    }

    const srcBytes = readFileSync(src);

    if (!isPngBuffer(srcBytes)) {
      throw new Error("Source file is not a valid PNG");
    }

    const target = this.resolveTrustedPrivate(rootDir, relPath);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(src, target);

    return { path: target, byteLength: statSync(target).size };
  }

  async fileInfo(absPath: string) {
    if (!absPath) {
      return { exists: false, byteLength: 0, isPng: false };
    }

    const canon = this.resolveTrustedSource(absPath);

    if (!existsSync(canon)) {
      return { exists: false, byteLength: 0, isPng: false };
    }

    const buf = readFileSync(canon);
    const isPng = isPngBuffer(buf);

    if (!isPng) {
      return { exists: true, byteLength: buf.length, isPng: false };
    }

    return {
      exists: true,
      byteLength: buf.length,
      isPng: true,
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }

  async downloadPngToPrivate(
    url: string,
    bearerToken: string,
    expectedOrigin: string,
    rootDir: string,
    relPath: string,
  ) {
    const parsedUrl = new URL(url);
    const parsedExpected = new URL(expectedOrigin);

    if (parsedUrl.origin !== parsedExpected.origin) {
      throw new Error("Target origin does not match pinned origin");
    }

    if (parsedUrl.protocol !== "https:" && !this.opts.allowLoopbackHttp) {
      throw new Error("HTTPS required");
    }

    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: "image/png",
      },
    });

    if (res.status >= 300 && res.status < 400) {
      throw new Error("Redirect blocked to protect device token");
    }

    if (!res.ok) {
      throw new Error(`HTTP_${res.status}`);
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    const decoded = decodePng(bytes);
    const target = this.resolveTrustedPrivate(rootDir, relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);

    return {
      path: target,
      width: decoded.width,
      height: decoded.height,
      byteLength: bytes.byteLength,
    };
  }

  async compositeDocInkPng(
    basePngPath: string,
    strokes: DrawableStrokePayload[],
    pageWidth: number,
    pageHeight: number,
    outRootDir: string,
    outRelPath: string,
  ) {
    const src = this.resolveTrustedSource(basePngPath);
    const img = decodePng(readFileSync(src));
    const sx = img.width / pageWidth;
    const sy = img.height / pageHeight;
    const avgScale = (sx + sy) / 2;

    for (const stroke of strokes) {
      for (const seg of stroke.segments) {
        if (seg.length === 1) {
          const [x, y] = seg[0]!;
          drawLineOnRgba(
            img,
            x * sx,
            y * sy,
            x * sx,
            y * sy,
            stroke.color,
            stroke.alpha,
            stroke.width * avgScale,
          );
        } else {
          for (let i = 1; i < seg.length; i++) {
            const [x0, y0] = seg[i - 1]!;
            const [x1, y1] = seg[i]!;
            drawLineOnRgba(
              img,
              x0 * sx,
              y0 * sy,
              x1 * sx,
              y1 * sy,
              stroke.color,
              stroke.alpha,
              stroke.width * avgScale,
            );
          }
        }
      }
    }

    const outPath = this.resolveTrustedPrivate(outRootDir, outRelPath);
    mkdirSync(dirname(outPath), { recursive: true });
    const encoded = encodePng(img);
    writeFileSync(outPath, encoded);

    return {
      path: outPath,
      width: img.width,
      height: img.height,
      byteLength: encoded.byteLength,
    };
  }

  async prepareTemplateTiles(
    srcPngPath: string,
    targetWidth: number,
    targetHeight: number,
    externalRoot: string,
    baseRelPrefix: string,
  ) {
    const src = decodePng(readFileSync(this.resolveTrustedSource(srcPngPath)));

    if (canonicalizePath(externalRoot) !== this.externalStorageDir) {
      throw new Error(`Untrusted external storage root: ${externalRoot}`);
    }

    const tw = Math.round(targetWidth);
    const th = Math.round(targetHeight);
    const overlap = 32;
    const step = Math.max(1, th - overlap);

    const tiles: string[] = [];
    let y = 0;
    let pageIdx = 0;

    while (y < src.height || pageIdx === 0) {
      const tile = createBlankRgba(tw, th, 255);
      const copyH = Math.min(th, Math.max(0, src.height - y));
      const copyW = Math.min(tw, src.width);

      for (let row = 0; row < copyH; row++) {
        for (let col = 0; col < copyW; col++) {
          const sIdx = ((y + row) * src.width + col) * 4;
          const dIdx = (row * tw + col) * 4;
          tile.data[dIdx] = src.data[sIdx]!;
          tile.data[dIdx + 1] = src.data[sIdx + 1]!;
          tile.data[dIdx + 2] = src.data[sIdx + 2]!;
          tile.data[dIdx + 3] = src.data[sIdx + 3]!;
        }
      }

      const outPath = ensureInside(
        join(this.externalStorageDir, "MyStyle", "Manual"),
        `${baseRelPrefix}_p${pageIdx}.png`,
      );

      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, encodePng(tile));
      tiles.push(outPath);

      if (y + th >= src.height) break;
      y += step;
      pageIdx++;
    }

    return {
      tiles,
      width: tw,
      height: th,
      sourceWidth: src.width,
      sourceHeight: src.height,
      pageCount: tiles.length,
    };
  }
}

/**
 * Simulates sn-plugin-lib@0.2.5 ElementDataAccessor, including its real SDK quirk:
 * `size()` returns -1 when the list is empty (0 elements).
 */
export function makeSdkAccessor<T>(items: T[]): SdkDataAccessor<T> {
  return {
    async size(): Promise<number> {
      return items.length === 0 ? -1 : items.length;
    },
    async getRange(startIndex: number, count: number): Promise<T[]> {
      return items.slice(startIndex, startIndex + count);
    },
  };
}

export class FakeSupernoteHost implements SupernoteHostBridge {
  pluginDir: string;
  deviceType = 4; // Nomad
  permissions: Record<string, number> = {
    "plugin.permission.INTERNET": 2,
    "plugin.permission.FILE:READ": 2,
    "plugin.permission.FILE:WRITE": 2,
  };
  currentFilePath = "";
  currentPage = 0;
  pageSize: { width: number; height: number } | null = { width: 1404, height: 1872 };
  pageSizeError: string | null = null;
  markPagesResponseOverride: SdkApiResponse<number[]> | null = null;
  noteTotalPagesByPath: Record<string, number> = {};
  failInsertNotePageAt: number | null = null;
  onGenerateNotePng: (() => void) | null = null;
  onGenerateLassoPreview: (() => void) | null = null;

  notePngFactory: (notePath: string, page: number) => Buffer = () => Buffer.alloc(0);
  docPngFactory: (page: number) => Buffer = () => Buffer.alloc(0);
  lassoPngFactory: () => { png: Buffer; rect: SdkRect } = () => ({
    png: Buffer.alloc(0),
    rect: { left: 100, top: 200, right: 500, bottom: 720 },
  });

  docElements: SdkElement[] = [];
  docElementsResponseOverride: SdkApiResponse<SdkElement[]> | null = null;
  markPages: number[] = [];

  callLog: string[] = [];
  requestedPermissions: string[] = [];
  requestPermissionHandler: ((permission: string, desc?: string) => number) | null = null;
  createdNotes: Array<{ notePath: string; pages: string[] }> = [];
  openedFiles: Array<{ filePath: string; page: number }> = [];
  recycledUuids: string[] = [];

  constructor(pluginDir: string) {
    this.pluginDir = pluginDir;

    if (pluginDir) {
      mkdirSync(pluginDir, { recursive: true });
    }
  }

  async getPluginDirPath() {
    return this.pluginDir;
  }

  async getDeviceType() {
    return this.deviceType;
  }

  async hasPermission(permission: string) {
    return this.permissions[permission] ?? 0;
  }

  async requestPermission(permission: string, desc?: string) {
    this.requestedPermissions.push(permission);

    const val = this.requestPermissionHandler
      ? this.requestPermissionHandler(permission, desc)
      : (this.permissions[permission] ?? 2);

    if (val >= 0) {
      this.permissions[permission] = val;
    }

    return val;
  }

  async showPluginView() {
    this.callLog.push("showPluginView");

    return true;
  }

  async closePluginView() {
    this.callLog.push("closePluginView");

    return true;
  }

  async getCurrentFilePath() {
    if (!this.currentFilePath)
      return { success: false, error: { code: 404, message: "No open file" } };

    return { success: true, result: this.currentFilePath };
  }

  async getCurrentPageNum() {
    return { success: true, result: this.currentPage };
  }

  async getNoteTotalPageNum(notePath: string) {
    if (Object.prototype.hasOwnProperty.call(this.noteTotalPagesByPath, notePath)) {
      return { success: true, result: this.noteTotalPagesByPath[notePath]! };
    }

    const rec = this.createdNotes.find((n) => n.notePath === notePath);

    if (rec) {
      return { success: true, result: rec.pages.length };
    }

    if (existsSync(notePath)) {
      try {
        const parsed = JSON.parse(readFileSync(notePath, "utf8")) as { pages?: unknown[] };

        if (Array.isArray(parsed?.pages)) {
          return { success: true, result: parsed.pages.length };
        }
      } catch {
        // Unknown or binary file on disk: pretend single page or unreadable
      }

      return { success: true, result: 1 };
    }

    return { success: false, error: { code: 404, message: "Note not found" } };
  }

  async getPageSize() {
    if (this.pageSizeError || !this.pageSize) {
      return {
        success: false,
        error: { code: 500, message: this.pageSizeError || "getPageSize failed" },
      };
    }

    return { success: true, result: { ...this.pageSize } };
  }

  async saveCurrentNote() {
    this.callLog.push("saveCurrentNote");

    if ((this.permissions["plugin.permission.FILE:WRITE"] ?? 0) <= 0) {
      return {
        success: false,
        error: { code: 403, message: "FILE:WRITE permission required for saveCurrentNote" },
      };
    }

    return { success: true, result: true };
  }

  async generateNotePng(params: {
    notePath: string;
    page: number;
    times: number;
    pngPath: string;
    type: number;
  }) {
    this.callLog.push(`generateNotePng:${params.page}`);

    if (this.onGenerateNotePng) {
      this.onGenerateNotePng();
    }

    mkdirSync(dirname(params.pngPath), { recursive: true });
    writeFileSync(params.pngPath, this.notePngFactory(params.notePath, params.page));

    return { success: true, result: true };
  }

  async generateCurrentDocImage(page: number, pngPath: string) {
    this.callLog.push(`generateCurrentDocImage:${page}`);
    mkdirSync(dirname(pngPath), { recursive: true });
    writeFileSync(pngPath, this.docPngFactory(page));

    return { success: true, result: true };
  }

  async getElements(page: number, notePath: string) {
    this.callLog.push(`getElements:${page}:${notePath}`);

    if (this.docElementsResponseOverride) {
      return this.docElementsResponseOverride;
    }

    return { success: true, result: this.docElements };
  }

  async getMarkPages() {
    if (this.markPagesResponseOverride) {
      return this.markPagesResponseOverride;
    }

    return { success: true, result: [...this.markPages] };
  }

  recycleElement(uuid: string) {
    this.recycledUuids.push(uuid);
  }

  async generateLassoPreview(imagePath: string): Promise<SdkApiResponse<SdkLassoPreview>> {
    this.callLog.push("generateLassoPreview");

    if (this.onGenerateLassoPreview) {
      this.onGenerateLassoPreview();
    }

    const { png, rect } = this.lassoPngFactory();
    mkdirSync(dirname(imagePath), { recursive: true });
    writeFileSync(imagePath, png);

    return { success: true, result: { imagePath, rect, rotateDegree: 0 } };
  }

  async getLassoRect(): Promise<SdkApiResponse<SdkRect>> {
    this.callLog.push("getLassoRect");

    return { success: true, result: this.lassoPngFactory().rect };
  }

  async createNote(params: {
    notePath: string;
    template: string;
    mode: number;
    isPortrait: boolean;
  }) {
    this.callLog.push(`createNote:${params.notePath}`);

    if (!existsSync(params.template)) {
      return {
        success: false,
        error: { code: 802, message: "Background template file does not exist!" },
      };
    }

    mkdirSync(dirname(params.notePath), { recursive: true });
    writeFileSync(
      params.notePath,
      JSON.stringify({ template: params.template, pages: [params.template] }),
    );
    this.createdNotes.push({ notePath: params.notePath, pages: [params.template] });

    return { success: true, result: true };
  }

  async insertNotePage(params: { notePath: string; page: number; template: string }) {
    this.callLog.push(`insertNotePage:${params.page}`);

    if (this.failInsertNotePageAt !== null && params.page === this.failInsertNotePageAt) {
      return { success: false, error: { code: 500, message: "Simulated insertNotePage failure" } };
    }

    if (!existsSync(params.template)) {
      return {
        success: false,
        error: { code: 802, message: "Background template file does not exist!" },
      };
    }

    const rec = this.createdNotes.find((n) => n.notePath === params.notePath);

    if (rec) {
      rec.pages.push(params.template);
      writeFileSync(params.notePath, JSON.stringify({ template: rec.pages[0], pages: rec.pages }));
    }

    return { success: true, result: true };
  }

  async openFile(filePath: string, page: number) {
    this.callLog.push(`openFile:${filePath}:${page}`);
    this.openedFiles.push({ filePath, page });
    this.currentFilePath = filePath;
    this.currentPage = Math.max(0, page);

    return { success: true, result: true };
  }

  async exists(filePath: string) {
    return existsSync(filePath);
  }

  async makeDir(dirPath: string) {
    mkdirSync(dirPath, { recursive: true });

    return true;
  }
}

export function makeNodeMultipartBuilder() {
  return (filePath: string, fileName: string) => {
    const bytes = readFileSync(filePath);

    return new File([bytes], fileName, { type: "image/png" });
  };
}
