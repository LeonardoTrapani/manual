import type {
  DrawableStrokePayload,
  NativeStorageBridge,
  ReviewOutboxPageItem,
  ReviewUnreadableDetail,
  SupernoteHostBridge,
} from "./types";
import { generateClientId, normalizeDevicePath } from "./crypto";
import { buildReviewInkJson, inspectDocPageInk, isThreeByFourPage } from "./docInk";
import { getErrorMessage } from "./errors";
import type { SentPages } from "./reviewFile";
import { reviewSequenceOrZero, type QueuedPageFingerprint } from "./reviewOutbox";

export interface ScannedReviewPage {
  page: number;
  strokes: DrawableStrokePayload[];
  fingerprint: string;
  pageWidth: number;
  pageHeight: number;
}

export type ReviewScanResult =
  | {
      status: "ok";
      readyPages: ScannedReviewPage[];
      skippedPages: number[];
      conclusivelyNoInkPages: number[];
      skippedErasures: boolean;
      clearedPages: number[];
      unreadablePages: ReviewUnreadableDetail[];
      alreadySentPages: number[];
      alreadyQueuedPages: number[];
    }
  | {
      status: "file_changed";
      message: string;
    };

async function isOpenFileAndPageUnchanged(
  host: SupernoteHostBridge,
  expectedFilePath: string,
  expectedPage: number,
): Promise<boolean> {
  const pathResp = await host.getCurrentFilePath().catch(() => null);
  const pageResp = await host.getCurrentPageNum().catch(() => null);

  if (
    !pathResp?.success ||
    !pathResp.result ||
    !pageResp?.success ||
    !Number.isInteger(pageResp.result)
  ) {
    return false;
  }

  return (
    normalizeDevicePath(pathResp.result) === expectedFilePath && pageResp.result === expectedPage
  );
}

async function readMarkPagesBestEffort(
  host: SupernoteHostBridge,
  filePath: string,
  pageCount: number,
): Promise<Set<number>> {
  const marked = new Set<number>();
  const resp = await host.getMarkPages(filePath).catch(() => null);

  if (!resp?.success || !Array.isArray(resp.result)) {
    return marked;
  }

  for (const p of resp.result) {
    if (Number.isInteger(p) && p >= 0 && p < pageCount) {
      marked.add(p);
    }
  }

  return marked;
}

async function queryElementCountOrNull(
  host: SupernoteHostBridge,
  filePath: string,
  page: number,
): Promise<number | null> {
  if (!host.getElementCounts) {
    return null;
  }

  try {
    const resp = await host.getElementCounts(filePath, page);

    if (resp?.success && Number.isInteger(resp.result) && (resp.result ?? -1) >= 0) {
      return resp.result ?? null;
    }

    return null;
  } catch {
    return null;
  }
}

async function queryPageSizeOrNull(
  host: SupernoteHostBridge,
  filePath: string,
  page: number,
): Promise<{ width: number; height: number } | null> {
  const resp = await host.getPageSize(filePath, page).catch(() => null);

  if (
    resp?.success &&
    resp.result &&
    Number.isFinite(resp.result.width) &&
    Number.isFinite(resp.result.height) &&
    resp.result.width > 0 &&
    resp.result.height > 0
  ) {
    return { width: resp.result.width, height: resp.result.height };
  }

  return null;
}

export async function scanReviewPages(params: {
  host: SupernoteHostBridge;
  filePath: string;
  initialPage: number;
  pageCount: number;
  sentFingerprints: SentPages;
  kind?: "plan" | "pdf";
  includeErasures: boolean;
  queuedFingerprints: Map<number, QueuedPageFingerprint>;
  replaceableQueuedPages?: Set<number>;
  carryOverReplaceablePages?: Set<number>;
  onProgress?: (done: number, total: number) => void;
}): Promise<ReviewScanResult> {
  const expectedFilePath = normalizeDevicePath(params.filePath);
  const totalResp = await params.host.getCurrentTotalPages().catch(() => null);

  if (
    !totalResp?.success ||
    !Number.isInteger(totalResp.result) ||
    totalResp.result !== params.pageCount
  ) {
    return {
      status: "file_changed",
      message: "The open PDF page count does not match the recorded plan.",
    };
  }

  const markedPages = await readMarkPagesBestEffort(
    params.host,
    expectedFilePath,
    params.pageCount,
  );

  const readyPages: ScannedReviewPage[] = [];
  const replaceableUnsentPages: ScannedReviewPage[] = [];
  const visiblePages = new Set<number>();
  const skippedPages: number[] = [];
  const conclusivelyNoInkPages: number[] = [];
  const unreadablePages: ReviewUnreadableDetail[] = [];
  const alreadySentPages: number[] = [];
  const alreadyQueuedPages: number[] = [];

  for (let page = 0; page < params.pageCount; page++) {
    params.onProgress?.(page, params.pageCount);

    if (!(await isOpenFileAndPageUnchanged(params.host, expectedFilePath, params.initialPage))) {
      return {
        status: "file_changed",
        message: "The open file or page changed while checking annotations. Nothing was sent.",
      };
    }

    const elemCount = await queryElementCountOrNull(params.host, expectedFilePath, page);

    if (elemCount === 0 && !markedPages.has(page)) {
      conclusivelyNoInkPages.push(page);
      continue;
    }

    const pageSize = await queryPageSizeOrNull(params.host, expectedFilePath, page);

    const inspection = await inspectDocPageInk(
      params.host,
      expectedFilePath,
      page,
      pageSize,
      elemCount,
      params.kind,
    );

    if (inspection.status === "empty") {
      conclusivelyNoInkPages.push(page);

      if (markedPages.has(page)) {
        skippedPages.push(page);
      }

      continue;
    }

    if (inspection.status === "erased") {
      conclusivelyNoInkPages.push(page);
      skippedPages.push(page);
      continue;
    }

    if (inspection.status === "unreadable") {
      unreadablePages.push({
        page,
        reason: inspection.reason,
        message: inspection.message,
      });
      continue;
    }

    visiblePages.add(page);

    // A queued review newer than what was sent takes precedence; an older queued entry never hides
    // a newer delivered review.
    const sent = params.sentFingerprints[String(page)];
    const rawQueued = params.queuedFingerprints.get(page);

    const queued =
      rawQueued && rawQueued.sequence > reviewSequenceOrZero(sent?.sequence)
        ? rawQueued
        : undefined;

    if (queued && queued.fingerprint === inspection.fingerprint) {
      alreadyQueuedPages.push(page);

      // Carry over only pages from an unsubmitted, same-path queued review that will be replaced.
      if (queued.replaceable && sent?.fingerprint !== inspection.fingerprint && pageSize) {
        replaceableUnsentPages.push({
          page,
          strokes: inspection.strokes,
          fingerprint: inspection.fingerprint,
          pageWidth: pageSize.width,
          pageHeight: pageSize.height,
        });
      }

      continue;
    }

    if (!queued && sent?.fingerprint === inspection.fingerprint) {
      alreadySentPages.push(page);
      continue;
    }

    // A visible page always has a size: without one the inspection is "unreadable".
    if (!pageSize) {
      continue;
    }

    readyPages.push({
      page,
      strokes: inspection.strokes,
      fingerprint: inspection.fingerprint,
      pageWidth: pageSize.width,
      pageHeight: pageSize.height,
    });
  }

  params.onProgress?.(params.pageCount, params.pageCount);

  if (!(await isOpenFileAndPageUnchanged(params.host, expectedFilePath, params.initialPage))) {
    return {
      status: "file_changed",
      message: "The open file or page changed while checking annotations. Nothing was sent.",
    };
  }

  // A newer capture on the same path replaces an unsubmitted queued review: carry over its
  // unchanged unsent pages whenever another page changed or a previously queued page was erased.
  const hasErasedReplaceablePage = Array.from(params.replaceableQueuedPages ?? []).some(
    (p) => !visiblePages.has(p),
  );

  const carryOverSet = params.carryOverReplaceablePages;

  const clearedPages: number[] = [];
  const queuedClears: number[] = [];
  let skippedErasures = false;

  for (const page of conclusivelyNoInkPages) {
    const sent = params.sentFingerprints[String(page)];

    if (!sent?.fingerprint) continue;

    if (!params.includeErasures) {
      skippedErasures = true;
      continue;
    }

    const queued = params.queuedFingerprints.get(page);

    if (queued?.fingerprint === "" && queued.sequence > reviewSequenceOrZero(sent.sequence)) {
      if (queued.replaceable) queuedClears.push(page);
      alreadyQueuedPages.push(page);
    } else {
      clearedPages.push(page);
    }
  }

  const carriedPages =
    readyPages.length > 0 || hasErasedReplaceablePage || clearedPages.length > 0
      ? replaceableUnsentPages
      : carryOverSet
        ? replaceableUnsentPages.filter((p) => carryOverSet.has(p.page))
        : [];

  if (carriedPages.length > 0) {
    const carriedSet = new Set(carriedPages.map((p) => p.page));
    readyPages.push(...carriedPages);
    readyPages.sort((a, b) => a.page - b.page);

    const remainingQueued = alreadyQueuedPages.filter((p) => !carriedSet.has(p));
    alreadyQueuedPages.length = 0;
    alreadyQueuedPages.push(...remainingQueued);
  }

  if (readyPages.length || clearedPages.length) {
    clearedPages.push(...queuedClears);
    clearedPages.sort((a, b) => a - b);
  }

  return {
    status: "ok",
    readyPages,
    skippedPages,
    conclusivelyNoInkPages,
    skippedErasures,
    clearedPages,
    unreadablePages,
    alreadySentPages,
    alreadyQueuedPages,
  };
}

export type CaptureReviewPagesResult =
  | {
      ok: true;
      pages: ReviewOutboxPageItem[];
      createdRelPaths: string[];
    }
  | {
      ok: false;
      outcome: "file_changed" | "error";
      message: string;
    };

export async function cleanupReviewFiles(
  storage: NativeStorageBridge,
  privateRoot: string,
  relPaths: string[],
): Promise<void> {
  for (const rel of relPaths) {
    await storage.deletePrivateFile(privateRoot, rel).catch(() => {});
  }
}

export async function captureReviewPagesToOutbox(params: {
  host: SupernoteHostBridge;
  storage: NativeStorageBridge;
  privateRoot: string;
  filePath: string;
  initialPage: number;
  expectedSha256: string;
  kind?: "plan" | "pdf";
  reviewClientId: string;
  readyPages: ScannedReviewPage[];
  onProgress?: (done: number, total: number) => void;
}): Promise<CaptureReviewPagesResult> {
  const expectedFilePath = normalizeDevicePath(params.filePath);
  const captureDir = `${params.privateRoot}/capture`;
  const mkOk = await params.host.makeDir(captureDir).catch(() => false);

  if (!mkOk) {
    return {
      ok: false,
      outcome: "error",
      message: "Could not prepare temporary capture directory.",
    };
  }

  const capturedPages: ReviewOutboxPageItem[] = [];
  const createdRelPaths: string[] = [];

  try {
    for (let i = 0; i < params.readyPages.length; i++) {
      const entry = params.readyPages[i];

      if (!entry) {
        continue;
      }

      params.onProgress?.(i, params.readyPages.length);

      const pageClientId = generateClientId();
      const baseRel = `capture/${params.reviewClientId}_p${entry.page}_base.png`;
      const baseAbs = `${params.privateRoot}/${baseRel}`;
      const imageRelPath = `outbox/rvw_${params.reviewClientId}_p${entry.page}.png`;
      const inkRelPath = `outbox/rvw_${params.reviewClientId}_p${entry.page}_ink.json`;

      const scale = Math.min(1, 5120 / Math.max(entry.pageWidth, entry.pageHeight));
      const renderWidth = Math.max(1, Math.round(entry.pageWidth * scale));
      const renderHeight = Math.max(1, Math.round(entry.pageHeight * scale));

      let compositedWidth = renderWidth;
      let compositedHeight = renderHeight;
      let imageAbsPath = "";

      try {
        const docResp = await params.host.generateCurrentDocImage(
          entry.page,
          baseAbs,
          { width: renderWidth, height: renderHeight },
          0,
        );

        if (!docResp?.success || !docResp.result) {
          await cleanupReviewFiles(params.storage, params.privateRoot, createdRelPaths);

          return {
            ok: false,
            outcome: "error",
            message:
              docResp?.error?.message || `Could not render page ${entry.page + 1} of the PDF.`,
          };
        }

        // Listed before it is written, so a failed write leaves nothing behind.
        createdRelPaths.push(imageRelPath);

        const composited = await params.storage.compositeDocInkPng(
          baseAbs,
          entry.strokes,
          entry.pageWidth,
          entry.pageHeight,
          params.privateRoot,
          imageRelPath,
        );

        if (params.kind !== "pdf" && !isThreeByFourPage(composited.width, composited.height)) {
          await cleanupReviewFiles(params.storage, params.privateRoot, createdRelPaths);

          return {
            ok: false,
            outcome: "error",
            message: `Rendered page ${entry.page + 1} shape is not 3:4. Nothing was sent.`,
          };
        }

        compositedWidth = composited.width;
        compositedHeight = composited.height;
        imageAbsPath = composited.path;
      } finally {
        await params.storage.deletePrivateFile(params.privateRoot, baseRel).catch(() => {});
      }

      createdRelPaths.push(inkRelPath);

      await params.storage.writePrivateText(
        params.privateRoot,
        inkRelPath,
        buildReviewInkJson(
          entry.strokes,
          { width: entry.pageWidth, height: entry.pageHeight },
          { width: compositedWidth, height: compositedHeight },
        ),
      );

      // Verify after EVERY page that the open file and page did not change during capture.
      if (!(await isOpenFileAndPageUnchanged(params.host, expectedFilePath, params.initialPage))) {
        await cleanupReviewFiles(params.storage, params.privateRoot, createdRelPaths);

        return {
          ok: false,
          outcome: "file_changed",
          message: "The open file or page changed during capture. Nothing was sent.",
        };
      }

      const capturedPage: ReviewOutboxPageItem = {
        page: entry.page,
        clientId: pageClientId,
        imageRelPath,
        imageAbsPath,
        inkRelPath,
        width: compositedWidth,
        height: compositedHeight,
        fingerprint: entry.fingerprint,
        uploaded: false,
      };

      capturedPages.push(capturedPage);
    }

    params.onProgress?.(params.readyPages.length, params.readyPages.length);

    // Final integrity check: file hash on disk must still match what was identified.
    const finalHash = await params.storage.sha256File(expectedFilePath).catch(() => null);

    if (!finalHash || finalHash.sha256 !== params.expectedSha256) {
      await cleanupReviewFiles(params.storage, params.privateRoot, createdRelPaths);

      return {
        ok: false,
        outcome: "file_changed",
        message: "The PDF bytes changed during capture. Nothing was sent.",
      };
    }

    return {
      ok: true,
      pages: capturedPages,
      createdRelPaths,
    };
  } catch (err) {
    await cleanupReviewFiles(params.storage, params.privateRoot, createdRelPaths);

    return {
      ok: false,
      outcome: "error",
      message: getErrorMessage(err, "Could not capture annotated review pages."),
    };
  }
}
