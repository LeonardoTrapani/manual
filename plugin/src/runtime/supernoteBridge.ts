import { NativeModules } from "react-native";
import {
  FileUtils,
  PluginCommAPI,
  PluginDocAPI,
  PluginFileAPI,
  PluginManager,
  PluginNoteAPI,
} from "sn-plugin-lib";
import type {
  DrawableStrokePayload,
  NativeHttpBridge,
  NativeHttpResponse,
  NativeStorageBridge,
  SdkApiResponse,
  SdkElement,
  SdkLassoPreview,
  SdkRect,
  SupernoteHostBridge,
} from "../core/types";
import { hostActionQueue } from "../bridge/eventBus";

let listenersAttached = false;

/**
 * Registers Supernote button, config-button, and lifecycle listeners at module load
 * so cold-start taps are captured before React finishes mounting, while warm-start
 * taps flow straight through the same singleton queue.
 *
 * Intentionally NEVER registers EventType.PEN_UP or MOTION_EVENT: Manual sends only
 * on an explicit user gesture (toolbar button or lasso button).
 */
export function attachSupernoteListeners(): void {
  if (listenersAttached) {
    return;
  }

  listenersAttached = true;

  PluginManager.registerButtonListener({
    onButtonPress(event: { id?: number }) {
      if (typeof event?.id === "number") {
        return hostActionQueue.pushButton(event.id);
      }
    },
  });

  PluginManager.registerConfigButtonListener({
    onClick() {
      hostActionQueue.pushConfigButton();
    },
  });

  PluginManager.registerPluginLifeListener({
    onMsg(msg: unknown) {
      // SAFETY: `state` is read as unknown, and taken as a number only after its typeof.
      const state =
        typeof msg === "number"
          ? msg
          : typeof (msg as { state?: unknown })?.state === "number"
            ? (msg as { state: number }).state
            : -1;

      if (state >= 0) {
        hostActionQueue.pushLifeState(state);
      }
    },
  });
}

function asApiResponse<T>(raw: unknown): SdkApiResponse<T> {
  if (raw && typeof raw === "object" && "success" in raw) {
    return raw as SdkApiResponse<T>;
  }

  return { success: false, error: { code: -1, message: "Invalid SDK response" } };
}

export function createSupernoteHostBridge(): SupernoteHostBridge {
  return {
    getPluginDirPath: () => PluginManager.getPluginDirPath(),
    getDeviceType: () => PluginManager.getDeviceType(),
    hasPermission: (permission) => PluginManager.hasPermission(permission),
    requestPermission: (permission, desc) => PluginManager.requestPermission(permission, desc),
    showPluginView: () => PluginManager.showPluginView(),
    closePluginView: () => PluginManager.closePluginView(),
    getCurrentFilePath: async () => asApiResponse<string>(await PluginCommAPI.getCurrentFilePath()),
    getCurrentPageNum: async () => asApiResponse<number>(await PluginCommAPI.getCurrentPageNum()),
    getCurrentTotalPages: async () =>
      asApiResponse<number>(await PluginDocAPI.getCurrentTotalPages()),
    getNoteTotalPageNum: async (notePath) =>
      asApiResponse<number>(await PluginFileAPI.getNoteTotalPageNum(notePath)),
    getPageSize: async (notePath, page) =>
      asApiResponse<{ width: number; height: number }>(
        await PluginFileAPI.getPageSize(notePath, page),
      ),
    saveCurrentNote: async () => asApiResponse<boolean>(await PluginNoteAPI.saveCurrentNote()),
    generateNotePng: async (params) =>
      asApiResponse<boolean>(await PluginFileAPI.generateNotePng(params)),
    generateCurrentDocImage: async (page, pngPath, size, type) =>
      asApiResponse<boolean>(await PluginDocAPI.generateCurrentDocImage(page, pngPath, size, type)),
    getElementCounts: async (notePath, page) =>
      asApiResponse<number>(await PluginFileAPI.getElementCounts(notePath, page)),
    getElements: async (page, notePath) =>
      asApiResponse<SdkElement[]>(await PluginFileAPI.getElements(page, notePath)),
    getMarkPages: async (filePath) =>
      asApiResponse<number[]>(await PluginFileAPI.getMarkPages(filePath)),
    recycleElement: (uuid) => PluginCommAPI.recycleElement(uuid),
    generateLassoPreview: async (imagePath) =>
      asApiResponse<SdkLassoPreview>(await PluginCommAPI.generateLassoPreview(imagePath)),
    getLassoRect: async () => asApiResponse<SdkRect>(await PluginCommAPI.getLassoRect()),
    createNote: async (params) => asApiResponse<boolean>(await PluginFileAPI.createNote(params)),
    insertNotePage: async (params) =>
      asApiResponse<boolean>(await PluginFileAPI.insertNotePage(params)),
    openFile: async (filePath, page) =>
      asApiResponse<boolean>(await PluginFileAPI.openFile(filePath, page)),
    exists: (filePath) => FileUtils.exists(filePath),
    makeDir: (dirPath) => FileUtils.makeDir(dirPath),
  };
}

interface RawNativeStorageModule {
  getStorageRoots(): Promise<{ externalStorageDir: string }>;
  readPrivateText(rootDir: string, relPath: string): Promise<string | null>;
  writePrivateText(rootDir: string, relPath: string, content: string): Promise<boolean>;
  deletePrivateFile(rootDir: string, relPath: string): Promise<boolean>;
  copyFileToPrivate(
    srcAbsPath: string,
    rootDir: string,
    relPath: string,
  ): Promise<{ path: string; byteLength: number }>;
  fileInfo(absPath: string): Promise<{
    exists: boolean;
    byteLength: number;
    isPng: boolean;
    width?: number;
    height?: number;
  }>;
  sha256File(absPath: string): Promise<{ sha256: string; byteLength: number }>;
  downloadPngToPrivate(
    url: string,
    bearerToken: string,
    expectedOrigin: string,
    rootDir: string,
    relPath: string,
  ): Promise<{ path: string; width: number; height: number; byteLength: number }>;
  downloadPdfToPublic(
    url: string,
    bearerToken: string,
    expectedOrigin: string,
    expectedSha256: string,
    expectedByteLength: number,
    externalRoot: string,
    relPath: string,
    timeoutMs: number,
  ): Promise<{ path: string; sha256: string; byteLength: number }>;
  requestJson(
    method: "GET" | "POST",
    url: string,
    expectedOrigin: string,
    bearerToken: string | null,
    jsonBody: string | null,
    timeoutMs: number,
  ): Promise<NativeHttpResponse>;
  uploadPromptMultipart(
    url: string,
    expectedOrigin: string,
    bearerToken: string | null,
    metaJson: string,
    imageAbsPath: string,
    imageFileName: string,
    pageAbsPath: string | null,
    inkAbsPath: string | null,
    timeoutMs: number,
  ): Promise<NativeHttpResponse>;
  compositeDocInkPng(
    basePngPath: string,
    strokes: DrawableStrokePayload[],
    pageWidth: number,
    pageHeight: number,
    outRootDir: string,
    outRelPath: string,
  ): Promise<{ path: string; width: number; height: number; byteLength: number }>;
  prepareTemplateTiles(
    srcPngPath: string,
    targetWidth: number,
    targetHeight: number,
    externalRoot: string,
    baseRelPrefix: string,
  ): Promise<{
    tiles: string[];
    width: number;
    height: number;
    sourceWidth: number;
    sourceHeight: number;
    pageCount: number;
  }>;
}

function requireNativeModule(): RawNativeStorageModule {
  // SAFETY: ManualNativeStorage is the module this plugin's own native package registers; a missing
  // module is checked below.
  const mod = NativeModules.ManualNativeStorage as RawNativeStorageModule | undefined;

  if (!mod) {
    throw new Error(
      "Native module ManualNativeStorage is not loaded. Check app.npk and reactPackages in PluginConfig.json.",
    );
  }

  return mod;
}

export function createNativeStorageBridge(): NativeStorageBridge {
  return {
    getStorageRoots: () => requireNativeModule().getStorageRoots(),
    readPrivateText: (rootDir, relPath) => requireNativeModule().readPrivateText(rootDir, relPath),
    writePrivateText: (rootDir, relPath, content) =>
      requireNativeModule().writePrivateText(rootDir, relPath, content),
    deletePrivateFile: (rootDir, relPath) =>
      requireNativeModule().deletePrivateFile(rootDir, relPath),
    copyFileToPrivate: (srcAbsPath, rootDir, relPath) =>
      requireNativeModule().copyFileToPrivate(srcAbsPath, rootDir, relPath),
    fileInfo: (absPath) => requireNativeModule().fileInfo(absPath),
    sha256File: (absPath) => requireNativeModule().sha256File(absPath),
    downloadPngToPrivate: (url, bearerToken, expectedOrigin, rootDir, relPath) =>
      requireNativeModule().downloadPngToPrivate(
        url,
        bearerToken,
        expectedOrigin,
        rootDir,
        relPath,
      ),
    downloadPdfToPublic: (params) =>
      requireNativeModule().downloadPdfToPublic(
        params.url,
        params.bearerToken,
        params.expectedOrigin,
        params.expectedSha256,
        params.expectedByteLength,
        params.externalRoot,
        params.relPath,
        params.timeoutMs ?? 60_000,
      ),
    compositeDocInkPng: (basePngPath, strokes, pageWidth, pageHeight, outRootDir, outRelPath) =>
      requireNativeModule().compositeDocInkPng(
        basePngPath,
        strokes,
        pageWidth,
        pageHeight,
        outRootDir,
        outRelPath,
      ),
    prepareTemplateTiles: (srcPngPath, targetWidth, targetHeight, externalRoot, baseRelPrefix) =>
      requireNativeModule().prepareTemplateTiles(
        srcPngPath,
        targetWidth,
        targetHeight,
        externalRoot,
        baseRelPrefix,
      ),
  };
}

export function createNativeHttpBridge(): NativeHttpBridge {
  return {
    requestJson: (method, url, expectedOrigin, bearerToken, jsonBody, timeoutMs) =>
      requireNativeModule().requestJson(
        method,
        url,
        expectedOrigin,
        bearerToken,
        jsonBody,
        timeoutMs,
      ),
    uploadPromptMultipart: (
      url,
      expectedOrigin,
      bearerToken,
      metaJson,
      imageAbsPath,
      imageFileName,
      pageAbsPath,
      inkAbsPath,
      timeoutMs,
    ) =>
      requireNativeModule().uploadPromptMultipart(
        url,
        expectedOrigin,
        bearerToken,
        metaJson,
        imageAbsPath,
        imageFileName,
        pageAbsPath,
        inkAbsPath,
        timeoutMs,
      ),
  };
}
