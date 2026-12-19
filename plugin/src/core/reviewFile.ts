import type {
  AuthState,
  CreatedReviewPathRecord,
  NativeStorageBridge,
  OpenPlanForReviewResult,
  PersistedState,
  ReviewFile,
  ReviewFileBinding,
  ReviewPage,
  SupernoteHostBridge,
} from "./types";
import { normalizeDevicePath, sha256Hex } from "./crypto";
import { getErrorMessage, isErrorValue } from "./errors";
import { isSameOriginAndDevice } from "./origin";
import { isManualApiError, ManualApiClient } from "./apiClient";

const MAX_TITLE_CHARS = 48;

const MAX_COLLISION_RETRIES = 6;

const MAX_FILENAME_COPIES = 500;

interface ReviewAccount {
  origin: string;
  deviceId: string;
}

/**
 * Private per-file records belong to one pairing. What an older pairing sent must never make the
 * same PDF look "already sent" to a new one.
 */
function reviewRecordToken(account: ReviewAccount, sha256: string): string {
  const owner = sha256Hex(`${account.origin}\n${account.deviceId}`).slice(0, 12);

  return `${owner}_${sha256.slice(0, 32)}`;
}

function reviewMetaRelPath(account: ReviewAccount, sha256: string): string {
  return `reviews/meta_${reviewRecordToken(account, sha256)}.json`;
}

export function reviewFingerprintsRelPath(account: ReviewAccount, sha256: string): string {
  return `reviews/fp_${reviewRecordToken(account, sha256)}.json`;
}

function formatReadableTitle(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim();

  if (!cleaned) {
    return "Plan";
  }

  // Cut by code point: half a surrogate pair is not a valid file name.
  return Array.from(cleaned).slice(0, MAX_TITLE_CHARS).join("").trim() || "Plan";
}

function formatShortDocToken(documentId: string): string {
  const stripped = documentId.startsWith("doc_") ? documentId.slice(4) : documentId;
  const alnum = stripped.replace(/[^A-Za-z0-9_-]+/g, "");

  if (alnum.length >= 6) {
    return alnum.slice(0, 8);
  }

  return sha256Hex(documentId).slice(0, 8);
}

function buildReviewPdfFilename(
  title: string,
  revision: number,
  documentId: string,
  copyNum = 1,
): string {
  const readableTitle = formatReadableTitle(title);
  const token = formatShortDocToken(documentId);
  const base = `${readableTitle} v${revision} ${token}`;

  if (copyNum <= 1) {
    return `${base}.pdf`;
  }

  return `${base} (${copyNum}).pdf`;
}

async function writeReviewPageMap(
  storage: NativeStorageBridge,
  privateRoot: string,
  relPath: string,
  pages: ReviewPage[],
): Promise<void> {
  await storage.writePrivateText(privateRoot, relPath, JSON.stringify(pages));
}

async function readReviewPageMap(
  storage: NativeStorageBridge,
  privateRoot: string,
  relPath: string,
): Promise<ReviewPage[] | null> {
  const raw = await storage.readPrivateText(privateRoot, relPath).catch(() => null);

  if (!raw) {
    return null;
  }

  try {
    // SAFETY: Parsed JSON is validated to be an array of ReviewPage records.
    const parsed = JSON.parse(raw) as ReviewPage[];

    if (!Array.isArray(parsed)) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

/** The ink last sent from one page, and when that review was made. */
export interface SentPageInk {
  fingerprint: string;
  reviewedAt: string;
  sequence?: number;
}

export type SentPages = Record<string, SentPageInk>;

export async function readReviewFingerprints(
  storage: NativeStorageBridge,
  privateRoot: string,
  relPath: string,
): Promise<SentPages> {
  const raw = await storage.readPrivateText(privateRoot, relPath).catch(() => null);

  if (!raw) {
    return {};
  }

  try {
    // SAFETY: only writeReviewFingerprints writes this private file; anything but an object is dropped.
    const parsed = JSON.parse(raw) as SentPages;

    if (!parsed || Object.prototype.toString.call(parsed) !== "[object Object]") {
      return {};
    }

    return parsed;
  } catch {
    return {};
  }
}

export async function writeReviewFingerprints(
  storage: NativeStorageBridge,
  privateRoot: string,
  relPath: string,
  fingerprints: SentPages,
): Promise<void> {
  await storage.writePrivateText(privateRoot, relPath, JSON.stringify(fingerprints));
}

function findLocalReviewFileForRevision(
  state: PersistedState,
  auth: AuthState,
  documentId: string,
  revision: number | "latest",
): ReviewFileBinding | null {
  const entries = Object.values(state.reviewFiles ?? {});
  const matches: ReviewFileBinding[] = [];

  for (const entry of entries) {
    if (!isSameOriginAndDevice(entry, auth)) {
      continue;
    }

    if (entry.documentId !== documentId) {
      continue;
    }

    if (revision !== "latest" && entry.revision !== revision) {
      continue;
    }

    matches.push(entry);
  }

  if (matches.length === 0) {
    return null;
  }

  matches.sort((a, b) => {
    if (b.revision !== a.revision) {
      return b.revision - a.revision;
    }

    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return matches[0] ?? null;
}

// Original PDFs can be byte-identical across documents and revisions. Keep their ink separate.
// Plans retain the legacy SHA key and fingerprint filename for upgrades.
function reviewKey(file: Pick<ReviewFile, "kind" | "documentId" | "revision" | "sha256">): string {
  return file.kind === "pdf"
    ? sha256Hex([file.documentId, file.revision, file.sha256].join("/"))
    : file.sha256;
}

function buildReviewFileBinding(params: {
  reviewFile: ReviewFile;
  auth: AuthState;
  localPath: string;
  nowIso: string;
}): ReviewFileBinding {
  return {
    kind: params.reviewFile.kind ?? "plan",
    supportsErasures: params.reviewFile.kind !== undefined,
    sha256: params.reviewFile.sha256,
    origin: params.auth.origin,
    deviceId: params.auth.deviceId,
    documentId: params.reviewFile.documentId,
    sessionId: params.reviewFile.sessionId,
    title: params.reviewFile.title,
    revision: params.reviewFile.revision,
    latestRevision: params.reviewFile.latestRevision,
    byteLength: params.reviewFile.byteLength,
    pageCount: params.reviewFile.pageCount,
    pageWidth: params.reviewFile.pageWidth,
    pageHeight: params.reviewFile.pageHeight,
    localPath: normalizeDevicePath(params.localPath),
    metaRelPath: reviewMetaRelPath(params.auth, reviewKey(params.reviewFile)),
    fingerprintsRelPath: reviewFingerprintsRelPath(params.auth, reviewKey(params.reviewFile)),
    createdAt: params.reviewFile.createdAt,
    updatedAt: params.nowIso,
  };
}

async function pickFreeReviewFilename(params: {
  host: SupernoteHostBridge;
  externalRoot: string;
  title: string;
  revision: number;
  documentId: string;
  startCopy: number;
}): Promise<{ relPath: string; copyNum: number }> {
  const dir = `${normalizeDevicePath(params.externalRoot).replace(/\/+$/, "")}/Document/Manual`;

  for (let copyNum = params.startCopy; copyNum <= MAX_FILENAME_COPIES; copyNum++) {
    const relPath = buildReviewPdfFilename(
      params.title,
      params.revision,
      params.documentId,
      copyNum,
    );

    const absPath = `${dir}/${relPath}`;

    // The native move protects the PDF if its lookup fails. It cannot protect
    // orphaned ink, so either sidecar lookup must abort on error.
    // Java File.exists() can return false for unreadable paths, so openPdf
    // checks FILE permissions first.
    if (
      !(await params.host.exists(absPath).catch(() => false)) &&
      !(await params.host.exists(absPath + ".mark")) &&
      !(await params.host.exists(absPath.slice(0, -4) + ".mark"))
    ) {
      return { relPath, copyNum };
    }
  }

  throw new Error("Document/Manual already has too many copies of this plan.");
}

async function tryReuseExistingLocalPdf(params: {
  state: PersistedState;
  auth: AuthState;
  reviewFile: ReviewFile;
  host: SupernoteHostBridge;
  storage: NativeStorageBridge;
  privateRoot: string;
  persist: () => Promise<void>;
  nowIso: string;
}): Promise<OpenPlanForReviewResult | null> {
  const existing = params.state.reviewFiles?.[reviewKey(params.reviewFile)];

  if (!existing || !isSameOriginAndDevice(existing, params.auth) || !existing.localPath) {
    return null;
  }

  if (
    existing.documentId !== params.reviewFile.documentId ||
    existing.revision !== params.reviewFile.revision ||
    existing.sha256 !== params.reviewFile.sha256
  ) {
    throw new Error("The cached PDF belongs to another document or version.");
  }

  const exists = await params.host.exists(existing.localPath).catch(() => false);

  if (!exists) {
    return null;
  }

  const hashed = await params.storage.sha256File(existing.localPath).catch(() => null);

  if (!hashed || hashed.sha256 !== params.reviewFile.sha256) {
    return null;
  }

  existing.supportsErasures = params.reviewFile.kind !== undefined;
  existing.latestRevision = params.reviewFile.latestRevision;
  existing.title = params.reviewFile.title;
  existing.updatedAt = params.nowIso;

  const existingPages = await readReviewPageMap(
    params.storage,
    params.privateRoot,
    existing.metaRelPath,
  );

  if (!existingPages) {
    await writeReviewPageMap(
      params.storage,
      params.privateRoot,
      existing.metaRelPath,
      params.reviewFile.pages,
    );
  }

  await params.persist();

  return {
    path: existing.localPath,
    documentId: params.reviewFile.documentId,
    revision: params.reviewFile.revision,
    latestRevision: params.reviewFile.latestRevision,
    pageCount: params.reviewFile.pageCount,
    sha256: params.reviewFile.sha256,
    reusedExisting: true,
    offline: false,
  };
}

/** Verifies a recorded review PDF without any network call, or returns null when none is intact. */
export async function prepareRecordedReviewPdf(params: {
  state: PersistedState;
  auth: AuthState;
  documentId: string;
  revision: number | "latest";
  host: SupernoteHostBridge;
  storage: NativeStorageBridge;
}): Promise<OpenPlanForReviewResult | null> {
  const candidate = findLocalReviewFileForRevision(
    params.state,
    params.auth,
    params.documentId,
    params.revision,
  );

  if (!candidate || !candidate.localPath) {
    return null;
  }

  const exists = await params.host.exists(candidate.localPath).catch(() => false);

  if (!exists) {
    return null;
  }

  const hashed = await params.storage.sha256File(candidate.localPath).catch(() => null);

  if (!hashed || hashed.sha256 !== candidate.sha256) {
    return null;
  }

  return {
    path: candidate.localPath,
    documentId: candidate.documentId,
    revision: candidate.revision,
    latestRevision: candidate.latestRevision,
    pageCount: candidate.pageCount,
    sha256: candidate.sha256,
    reusedExisting: true,
    offline: true,
  };
}

export async function prepareReviewPdf(params: {
  auth: AuthState;
  host: SupernoteHostBridge;
  storage: NativeStorageBridge;
  api: ManualApiClient;
  state: PersistedState;
  privateRoot: string;
  externalRoot: string;
  persist: () => Promise<void>;
  now: () => number;
  documentId: string;
  revision: number | "latest";
}): Promise<OpenPlanForReviewResult> {
  const nowIso = new Date(params.now()).toISOString();
  let reviewFile: ReviewFile;

  try {
    reviewFile = await params.api.getReviewFile(params.auth, params.documentId, params.revision);
  } catch (err) {
    if (isErrorValue(err) && isManualApiError(err)) {
      if (err.isAuthRevoked) {
        params.auth.revoked = true;
        await params.persist();
        throw err;
      }

      if (err.isRetryable) {
        const offlineResult = await prepareRecordedReviewPdf({
          state: params.state,
          auth: params.auth,
          documentId: params.documentId,
          revision: params.revision,
          host: params.host,
          storage: params.storage,
        });

        if (offlineResult) {
          return offlineResult;
        }
      }
    }

    throw err;
  }

  if (
    reviewFile.documentId !== params.documentId ||
    (params.revision !== "latest" && reviewFile.revision !== params.revision)
  ) {
    throw new Error("The requested PDF version does not match.");
  }

  // An intact copy holds the user's ink, so it always wins over a new download.
  const reused = await tryReuseExistingLocalPdf({
    state: params.state,
    auth: params.auth,
    reviewFile,
    host: params.host,
    storage: params.storage,
    privateRoot: params.privateRoot,
    persist: params.persist,
    nowIso,
  });

  if (reused) {
    return reused;
  }

  const docDir = `${normalizeDevicePath(params.externalRoot).replace(/\/+$/, "")}/Document/Manual`;
  await params.host.makeDir(docDir).catch(() => false);

  let activeFile = reviewFile;
  let refreshed = false;
  let copyNum = 1;
  let downloadedPath = "";

  for (let attempt = 0; attempt < MAX_COLLISION_RETRIES; attempt++) {
    const candidate = await pickFreeReviewFilename({
      host: params.host,
      externalRoot: params.externalRoot,
      title: activeFile.title,
      revision: activeFile.revision,
      documentId: activeFile.documentId,
      startCopy: copyNum,
    });

    copyNum = candidate.copyNum;

    try {
      const dl = await params.api.downloadReviewPdf(params.auth, {
        relativePdfPath: activeFile.pdf,
        expectedSha256: activeFile.sha256,
        expectedByteLength: activeFile.byteLength,
        storage: params.storage,
        externalRoot: params.externalRoot,
        relPath: candidate.relPath,
      });

      if (
        normalizeDevicePath(dl.path) !== `${docDir}/${candidate.relPath}` ||
        dl.sha256 !== activeFile.sha256 ||
        dl.byteLength !== activeFile.byteLength
      ) {
        throw new Error("Could not verify the downloaded PDF.");
      }

      downloadedPath = normalizeDevicePath(dl.path);
      break;
    } catch (err) {
      if (isErrorValue(err) && isManualApiError(err)) {
        if (err.isAuthRevoked) {
          params.auth.revoked = true;
          await params.persist();
          throw err;
        }

        if (err.code === "file_already_exists") {
          copyNum += 1;
          continue;
        }

        if (
          !refreshed &&
          (err.code === "pdf_hash_mismatch" || err.code === "pdf_length_mismatch")
        ) {
          refreshed = true;
          activeFile = await params.api.getReviewFile(
            params.auth,
            params.documentId,
            activeFile.revision,
            { refresh: true },
          );

          const reusedAfterRefresh = await tryReuseExistingLocalPdf({
            state: params.state,
            auth: params.auth,
            reviewFile: activeFile,
            host: params.host,
            storage: params.storage,
            privateRoot: params.privateRoot,
            persist: params.persist,
            nowIso,
          });

          if (reusedAfterRefresh) {
            return reusedAfterRefresh;
          }

          continue;
        }
      }

      throw err;
    }
  }

  if (!downloadedPath) {
    throw new Error("Could not find a free filename in Document/Manual for the review PDF.");
  }

  const binding = buildReviewFileBinding({
    reviewFile: activeFile,
    auth: params.auth,
    localPath: downloadedPath,
    nowIso,
  });

  await writeReviewPageMap(
    params.storage,
    params.privateRoot,
    binding.metaRelPath,
    activeFile.pages,
  );

  if (!params.state.reviewFiles) {
    params.state.reviewFiles = {};
  }

  if (!params.state.reviewCreatedPaths) {
    params.state.reviewCreatedPaths = {};
  }

  if (!params.state.localWrittenPdfs) {
    params.state.localWrittenPdfs = {};
  }

  params.state.reviewFiles[reviewKey(binding)] = binding;
  params.state.reviewCreatedPaths[binding.localPath] = {
    sha256: binding.sha256,
    origin: params.auth.origin,
    deviceId: params.auth.deviceId,
    documentId: binding.documentId,
    revision: binding.revision,
    updatedAt: nowIso,
  };
  params.state.localWrittenPdfs[binding.localPath] = {
    sha256: binding.sha256,
    updatedAt: nowIso,
  };

  await params.persist();

  return {
    path: binding.localPath,
    documentId: binding.documentId,
    revision: binding.revision,
    latestRevision: binding.latestRevision,
    pageCount: binding.pageCount,
    sha256: binding.sha256,
    reusedExisting: false,
    offline: false,
  };
}

export type ReviewPdfIdentityResult =
  | { status: "local"; sha256: string }
  | {
      status: "identified";
      binding: ReviewFileBinding;
      pages: ReviewPage[];
      sha256: string;
    }
  | {
      status: "file_changed";
      message: string;
      previousRecord?: CreatedReviewPathRecord;
    }
  | {
      status: "not_a_plan";
      message: string;
    }
  | {
      status: "cannot_identify_offline";
      message: string;
    }
  | {
      status: "auth_required";
      message: string;
    }
  | {
      status: "error";
      message: string;
    };

export async function identifyOpenReviewPdf(params: {
  auth: AuthState | null;
  filePath: string;
  storage: NativeStorageBridge;
  api: ManualApiClient;
  state: PersistedState;
  privateRoot: string;
  persist: () => Promise<void>;
  now: () => number;
  host: Pick<SupernoteHostBridge, "exists">;
  allowServerLookup: boolean;
  localFallback?: boolean;
  refreshLatestFromServer?: boolean;
}): Promise<ReviewPdfIdentityResult> {
  if (!params.auth) {
    return {
      status: "auth_required",
      message: "Pair Nomad with an HTTPS Manual server in Settings first.",
    };
  }

  if (params.auth.revoked) {
    return {
      status: "auth_required",
      message: "Token revoked: pair Nomad again in Settings, then send again from the PDF.",
    };
  }

  const normalizedPath = normalizeDevicePath(params.filePath);
  let sha256: string;

  try {
    const hashed = await params.storage.sha256File(normalizedPath);
    sha256 = hashed.sha256;
  } catch (err) {
    return {
      status: "error",
      message: getErrorMessage(err, "Could not read the open PDF file."),
    };
  }

  const auth = params.auth;
  const nowIso = new Date(params.now()).toISOString();
  const createdRec = params.state.reviewCreatedPaths?.[normalizedPath];

  if (createdRec && isSameOriginAndDevice(createdRec, auth) && createdRec.sha256 !== sha256) {
    return {
      status: "file_changed",
      message:
        "This PDF has changed since download. Open a fresh copy from Documents or use Send page.",
      previousRecord: createdRec,
    };
  }

  const writtenRec = params.state.localWrittenPdfs?.[normalizedPath];

  if (writtenRec && writtenRec.sha256 !== sha256) {
    return {
      status: "file_changed",
      message:
        "This PDF has changed since download. Open a fresh copy from Documents or use Send page.",
    };
  }

  const boundAtPath = Object.values(params.state.reviewFiles ?? {}).find(
    (entry) =>
      isSameOriginAndDevice(entry, auth) &&
      entry.localPath === normalizedPath &&
      entry.sha256 !== sha256,
  );

  if (boundAtPath) {
    return {
      status: "file_changed",
      message:
        "This PDF has changed since download. Open a fresh copy from Documents or use Send page.",
    };
  }

  const matches = Object.values(params.state.reviewFiles ?? {}).filter(
    (file) => file.sha256 === sha256 && isSameOriginAndDevice(file, auth),
  );

  let local =
    matches.find((file) => file.localPath === normalizedPath) ??
    matches.find(
      (file) => file.documentId === createdRec?.documentId && file.revision === createdRec.revision,
    );

  // A digest identifies the PDF bytes, never the annotations in a separate .mark.
  // Recover a moved legacy plan only when the old path is known to have disappeared.
  if (!local && !createdRec && !writtenRec && matches.length) {
    const previous = matches[0];

    if (
      matches.length !== 1 ||
      previous.kind === "pdf" ||
      (await params.host.exists(previous.localPath).catch(() => true)) !== false
    ) {
      return { status: "local", sha256 };
    }

    local = previous;
  }

  if (local && isSameOriginAndDevice(local, params.auth)) {
    let dirty = false;

    if (local.localPath !== normalizedPath) {
      local.localPath = normalizedPath;
      local.updatedAt = nowIso;
      dirty = true;
    }

    let pages = await readReviewPageMap(params.storage, params.privateRoot, local.metaRelPath);

    if (
      local.kind !== "pdf" &&
      params.allowServerLookup &&
      (params.refreshLatestFromServer || !pages)
    ) {
      try {
        const fresh = await params.api.lookupReviewFileByHash(params.auth, sha256);

        if (fresh) {
          const supportsErasures = fresh.kind !== undefined;

          if (
            fresh.latestRevision !== local.latestRevision ||
            fresh.title !== local.title ||
            local.supportsErasures !== supportsErasures
          ) {
            local.supportsErasures = supportsErasures;
            local.latestRevision = fresh.latestRevision;
            local.title = fresh.title;
            local.updatedAt = nowIso;
            dirty = true;
          }

          if (!pages) {
            pages = fresh.pages;
            await writeReviewPageMap(params.storage, params.privateRoot, local.metaRelPath, pages);
          }
        }
      } catch (err) {
        if (isErrorValue(err) && isManualApiError(err) && err.isAuthRevoked) {
          params.auth.revoked = true;
          await params.persist();

          return {
            status: "auth_required",
            message: "Token revoked: pair Nomad again in Settings, then send again from the PDF.",
          };
        }
        // Offline or transient failure: continue using the verified local binding.
      }
    }

    if (dirty) {
      await params.persist();
    }

    return {
      status: "identified",
      binding: local,
      pages: pages ?? [],
      sha256,
    };
  }

  // An unknown file is private. Even its digest may leave only after confirmation.
  if (params.localFallback && !writtenRec && !createdRec) {
    return { status: "local", sha256 };
  }

  if (!params.allowServerLookup) {
    return {
      status: "cannot_identify_offline",
      message: "Cannot identify this PDF while offline. Your ink is untouched.",
    };
  }

  try {
    const remote =
      createdRec && isSameOriginAndDevice(createdRec, auth)
        ? await params.api.getReviewFile(auth, createdRec.documentId, createdRec.revision)
        : await params.api.lookupReviewFileByHash(params.auth, sha256);

    if (!remote && params.localFallback) {
      return { status: "local", sha256 };
    }

    if (!remote) {
      return {
        status: "not_a_plan",
        message:
          "This PDF is not a Manual plan for this workspace. Use Send page for the whole page or Lasso › Send for a selection.",
      };
    }

    if (remote.sha256 !== sha256) {
      return {
        status: "error",
        message: "The server answered for a different PDF. Nothing was sent.",
      };
    }

    const binding = buildReviewFileBinding({
      reviewFile: remote,
      auth: params.auth,
      localPath: normalizedPath,
      nowIso,
    });

    await writeReviewPageMap(params.storage, params.privateRoot, binding.metaRelPath, remote.pages);

    if (!params.state.reviewFiles) {
      params.state.reviewFiles = {};
    }

    params.state.reviewFiles[reviewKey(binding)] = binding;
    await params.persist();

    return {
      status: "identified",
      binding,
      pages: remote.pages,
      sha256,
    };
  } catch (err) {
    if (isErrorValue(err) && isManualApiError(err)) {
      if (err.isAuthRevoked) {
        params.auth.revoked = true;
        await params.persist();

        return {
          status: "auth_required",
          message: "Token revoked: pair Nomad again in Settings, then send again from the PDF.",
        };
      }

      if (err.isRetryable) {
        return {
          status: "cannot_identify_offline",
          message:
            "Cannot identify this PDF while offline. Your ink is untouched — try again when connected.",
        };
      }

      return {
        status: "error",
        message: err.message,
      };
    }

    return {
      status: "cannot_identify_offline",
      message:
        "Cannot identify this PDF while offline. Your ink is untouched — try again when connected.",
    };
  }
}
