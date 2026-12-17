import type {
  AuthState,
  CreateReviewRequest,
  NativeStorageBridge,
  PersistedRecentReview,
  PersistedState,
  PromptRecord,
  Review,
  ReviewOutboxItem,
  ReviewOutboxPageItem,
  ReviewProgress,
  ReviewState,
} from "./types";
import { generateClientId, normalizeDevicePath } from "./crypto";
import { getErrorMessage, isErrorValue } from "./errors";
import { isSameOriginAndDevice } from "./origin";
import { isManualApiError, ManualApiClient, ManualApiError } from "./apiClient";
import { computeBackoffMs } from "./outbox";
import {
  readReviewFingerprints,
  reviewFingerprintsRelPath,
  writeReviewFingerprints,
} from "./reviewFile";

export interface ReviewFlushResult {
  sent: Array<{ item: ReviewOutboxItem; review: Review; replayed: boolean }>;
  alreadySent: ReviewOutboxItem[];
  dropped: Array<{ item: ReviewOutboxItem; error: ManualApiError }>;
  deferred: Array<{ item: ReviewOutboxItem; error: ManualApiError }>;
  needsConfirmation: ReviewOutboxItem[];
  newlyNeedsConfirmation: ReviewOutboxItem[];
  blockedOrigin: ReviewOutboxItem[];
  authRevoked: boolean;
}

export interface QueuedPageFingerprint {
  fingerprint: string;
  createdAt: string;
  replaceable: boolean;
}

/**
 * Queued review lifecycle (one rule for all outbox events):
 *
 * States of a queued ReviewOutboxItem:
 * - unsubmitted:      submit was never attempted (`!hasSubmitAttempted(item)`). Invisible to the
 *                     agent even if pages were staged on the server.
 * - submit_attempted: `submitAttempted` was persisted true before POST /submit left (or legacy
 *                     item with no flag and a server `reviewId`). The server may already have
 *                     accepted it.
 * - blocked:          `blocked_origin_mismatch` or `auth_required`. Never sent, never replaced.
 *
 * Events:
 * - conclusive scan, same path & hash (Send review or confirm):
 *     - unsubmitted item from the same path -> replaceable: current PDF ink is truth, even when no
 *       page is ready or confirmation is opened. Pages that now have no visible ink (empty or
 *       erased) are removed from the draft; a draft left with no pages is removed. Changed ink
 *       replaces the draft atomically on save with unchanged unsent pages carried over.
 *     - order for every removal/shrink: persist the outbox update + `pendingPrivateDeletes` FIRST,
 *       then delete private copies. A kill between the two leaves only orphan files, which
 *       `controller.init()` removes on restart.
 *     - submit_attempted / legacy / other-path item -> never replaced or modified; when pages now
 *       have no ink, leave it alone and report plainly that a saved review may already have been
 *       sent and stays in Outbox.
 * - new capture, another path (copy B of the same PDF):
 *     - "already queued" matching only counts drafts from the same `sourcePath` (or legacy drafts
 *       without `sourcePath`), so copy B captures its own draft and never depends on copy A's draft.
 *     - sent-ink matching (confirmed delivery per PDF hash) stays shared across copies.
 * - flush of a never-attempted draft before `begin`:
 *     - drop pages whose fingerprint is already in the per-hash sent record (e.g. delivered
 *       meanwhile by another copy); persist before deleting dropped copies. If no page is left,
 *       remove the draft and report it in `alreadySent`.
 * - lost answer / kill:
 *     - before submit -> stays unsubmitted; after `submitAttempted` is persisted -> stays
 *       submit_attempted and reconciles via GET before any resend.
 * - delivery:   record fingerprints (newest `createdAt` wins), remove ONLY that item.
 * - refusal:    definitive 4xx -> remove ONLY that item (no fingerprints written).
 * - dismissal:  user removes ONLY that item (no fingerprints written).
 * - re-pairing: items from the old `(origin, deviceId)` move to `blocked` and never mask new sends.
 */
export function hasSubmitAttempted(item: ReviewOutboxItem): boolean {
  if (item.submitAttempted === true) {
    return true;
  }

  if (item.submitAttempted === false) {
    return false;
  }

  return item.reviewId !== null;
}

export function isReplaceableQueuedReview(
  item: ReviewOutboxItem,
  auth: AuthState,
  fileSha256: string,
  filePath: string,
): boolean {
  if (!isSameOriginAndDevice(item, auth) || item.fileSha256 !== fileSha256) {
    return false;
  }

  if (item.state === "blocked_origin_mismatch" || item.state === "auth_required") {
    return false;
  }

  if (hasSubmitAttempted(item)) {
    return false;
  }

  if (!item.sourcePath) {
    return false;
  }

  return normalizeDevicePath(item.sourcePath) === normalizeDevicePath(filePath);
}

export function collectActiveQueuedFingerprints(
  state: PersistedState,
  auth: AuthState,
  fileSha256: string,
  filePath: string,
): Map<number, QueuedPageFingerprint> {
  const out = new Map<number, QueuedPageFingerprint>();
  const targetPath = normalizeDevicePath(filePath);

  for (const item of state.reviewOutbox ?? []) {
    if (!isSameOriginAndDevice(item, auth) || item.fileSha256 !== fileSha256) {
      continue;
    }

    if (item.state === "blocked_origin_mismatch" || item.state === "auth_required") {
      continue;
    }

    // Q2: A copy must never depend on another copy's draft.
    if (item.sourcePath && normalizeDevicePath(item.sourcePath) !== targetPath) {
      continue;
    }

    const replaceable = isReplaceableQueuedReview(item, auth, fileSha256, filePath);

    for (const p of item.pages) {
      const existing = out.get(p.page);

      if (!existing || existing.createdAt <= item.createdAt) {
        out.set(p.page, { fingerprint: p.fingerprint, createdAt: item.createdAt, replaceable });
      }
    }
  }

  return out;
}

export function collectReplaceableQueuedPages(
  state: PersistedState,
  auth: AuthState,
  fileSha256: string,
  filePath: string,
): Set<number> {
  const out = new Set<number>();

  for (const item of state.reviewOutbox ?? []) {
    if (!isReplaceableQueuedReview(item, auth, fileSha256, filePath)) {
      continue;
    }

    for (const p of item.pages) {
      out.add(p.page);
    }
  }

  return out;
}

export function collectReviewOutboxFileRelPaths(pages: ReviewOutboxPageItem[]): string[] {
  const relPaths: string[] = [];

  for (const p of pages) {
    if (p.imageRelPath) {
      relPaths.push(p.imageRelPath);
    }

    if (p.inkRelPath) {
      relPaths.push(p.inkRelPath);
    }
  }

  return relPaths;
}

export function queuePendingPrivateDeletes(state: PersistedState, relPaths: string[]): void {
  if (relPaths.length === 0) {
    return;
  }

  const existing = new Set<string>(state.pendingPrivateDeletes ?? []);

  for (const rel of relPaths) {
    if (rel) {
      existing.add(rel);
    }
  }

  state.pendingPrivateDeletes = [...existing];
}

export async function deletePendingPrivateFiles(
  storage: NativeStorageBridge,
  privateRoot: string,
  state: PersistedState,
  relPaths: string[],
): Promise<boolean> {
  if (relPaths.length === 0) {
    return false;
  }

  const deleted = new Set<string>();

  for (const rel of relPaths) {
    if (!rel) {
      continue;
    }

    try {
      await storage.deletePrivateFile(privateRoot, rel);
      deleted.add(rel);
    } catch {
      // Keep in pendingPrivateDeletes so startup orphan cleanup retries after restart.
    }
  }

  if (deleted.size === 0 || !state.pendingPrivateDeletes?.length) {
    return false;
  }

  const beforeLen = state.pendingPrivateDeletes.length;
  state.pendingPrivateDeletes = state.pendingPrivateDeletes.filter((rel) => !deleted.has(rel));

  return state.pendingPrivateDeletes.length !== beforeLen;
}

export interface ReconcileReplaceableDraftsResult {
  removedDrafts: ReviewOutboxItem[];
  updatedDrafts: ReviewOutboxItem[];
  affectedClientIds: string[];
}

/**
 * Reconciles every replaceable queued draft of `(auth, fileSha256, filePath)` against pages that
 * a conclusive scan proved have no visible ink (empty or erased).
 * Persists the outbox change and `pendingPrivateDeletes` BEFORE deleting private copies.
 */
export async function reconcileReplaceableDraftsWithNoInk(params: {
  state: PersistedState;
  auth: AuthState;
  fileSha256: string;
  filePath: string;
  conclusivelyNoInkPages: Set<number>;
  storage: NativeStorageBridge;
  privateRoot: string;
  persist: () => Promise<void>;
}): Promise<ReconcileReplaceableDraftsResult> {
  const beforeOutbox = params.state.reviewOutbox ?? [];

  if (params.conclusivelyNoInkPages.size === 0 || beforeOutbox.length === 0) {
    return { removedDrafts: [], updatedDrafts: [], affectedClientIds: [] };
  }

  const nextOutbox: ReviewOutboxItem[] = [];
  const removedDrafts: ReviewOutboxItem[] = [];
  const updatedDrafts: ReviewOutboxItem[] = [];
  const affectedClientIds: string[] = [];
  const relPathsToDelete: string[] = [];

  for (const item of beforeOutbox) {
    if (!isReplaceableQueuedReview(item, params.auth, params.fileSha256, params.filePath)) {
      nextOutbox.push(item);
      continue;
    }

    const erasedPages = item.pages.filter((p) => params.conclusivelyNoInkPages.has(p.page));

    if (erasedPages.length === 0) {
      nextOutbox.push(item);
      continue;
    }

    const keptPages = item.pages.filter((p) => !params.conclusivelyNoInkPages.has(p.page));
    relPathsToDelete.push(...collectReviewOutboxFileRelPaths(erasedPages));
    affectedClientIds.push(item.clientId);

    if (keptPages.length === 0) {
      removedDrafts.push(item);
    } else {
      const updated: ReviewOutboxItem = {
        ...item,
        clientId: generateClientId(),
        reviewId: null,
        submitAttempted: false,
        pages: keptPages.map((p) => ({ ...p, uploaded: false })),
      };

      updatedDrafts.push(updated);
      nextOutbox.push(updated);
    }
  }

  if (removedDrafts.length === 0 && updatedDrafts.length === 0) {
    return { removedDrafts: [], updatedDrafts: [], affectedClientIds: [] };
  }

  const beforePendingDeletes = (params.state.pendingPrivateDeletes ?? []).slice();
  params.state.reviewOutbox = nextOutbox;
  queuePendingPrivateDeletes(params.state, relPathsToDelete);

  try {
    await params.persist();
  } catch (err) {
    params.state.reviewOutbox = beforeOutbox;
    params.state.pendingPrivateDeletes = beforePendingDeletes;
    throw err;
  }

  const clearedPending = await deletePendingPrivateFiles(
    params.storage,
    params.privateRoot,
    params.state,
    relPathsToDelete,
  );

  if (clearedPending) {
    await params.persist().catch(() => {});
  }

  return { removedDrafts, updatedDrafts, affectedClientIds };
}

export function collectNonReplaceableDraftPagesWithNoInk(
  state: PersistedState,
  auth: AuthState,
  fileSha256: string,
  filePath: string,
  conclusivelyNoInkPages: Set<number>,
): number[] {
  if (conclusivelyNoInkPages.size === 0) {
    return [];
  }

  const pages = new Set<number>();

  for (const item of state.reviewOutbox ?? []) {
    if (!isSameOriginAndDevice(item, auth) || item.fileSha256 !== fileSha256) {
      continue;
    }

    if (item.state === "blocked_origin_mismatch" || item.state === "auth_required") {
      continue;
    }

    if (isReplaceableQueuedReview(item, auth, fileSha256, filePath)) {
      continue;
    }

    for (const p of item.pages) {
      if (conclusivelyNoInkPages.has(p.page)) {
        pages.add(p.page);
      }
    }
  }

  return [...pages].sort((a, b) => a - b);
}

export function toPersistedRecentReview(
  review: Review,
  opts: { title?: string; activePromptIds?: Set<string> } = {},
): PersistedRecentReview {
  const pages = review.received.length > 0 ? [...review.received] : [...review.expected];

  const summary: PersistedRecentReview = {
    id: review.id,
    documentId: review.documentId,
    revision: review.revision,
    pages,
    state: review.state,
    createdAt: review.createdAt,
    submittedAt: review.submittedAt,
  };

  if (opts.title?.trim()) {
    summary.title = opts.title.trim();
  }

  if (review.resolvedRevision !== null) {
    summary.resolvedRevision = review.resolvedRevision;
  }

  const rawPromptIds = review.prompts.map((p) => p.id).filter(Boolean);
  const activeIds = opts.activePromptIds;

  const promptIds = activeIds ? rawPromptIds.filter((id) => activeIds.has(id)) : rawPromptIds;

  if (promptIds.length > 0) {
    summary.promptIds = promptIds;
  }

  return summary;
}

export type PersistedRecentReviewInput = PersistedRecentReview | Review;

function isValidReviewState(value: ReviewState | undefined): value is ReviewState {
  return value === "uploading" || value === "submitted" || value === "expired";
}

function toIntegerPages(value: number[] | undefined): number[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((n) => Number.isInteger(n) && n >= 0);
}

export function normalizePersistedRecentReview(
  raw: PersistedRecentReviewInput | null | undefined,
): { summary: PersistedRecentReview; legacyPrompts: PromptRecord[] } | null {
  if (!raw || !raw.id || !raw.documentId || !Number.isInteger(raw.revision)) {
    return null;
  }

  if (!isValidReviewState(raw.state)) {
    return null;
  }

  let pages: number[] = [];

  if ("pages" in raw && Array.isArray(raw.pages)) {
    pages = toIntegerPages(raw.pages);
  } else if ("received" in raw && Array.isArray(raw.received)) {
    pages = toIntegerPages(raw.received);
  } else if ("expected" in raw && Array.isArray(raw.expected)) {
    pages = toIntegerPages(raw.expected);
  }

  const legacyPrompts: PromptRecord[] =
    "prompts" in raw && Array.isArray(raw.prompts)
      ? raw.prompts.filter((p) => Boolean(p && p.id))
      : [];

  const promptIds =
    "promptIds" in raw && Array.isArray(raw.promptIds)
      ? raw.promptIds.filter((id) => Boolean(id))
      : legacyPrompts.map((p) => p.id);

  const summary: PersistedRecentReview = {
    id: raw.id,
    documentId: raw.documentId,
    revision: raw.revision,
    pages,
    state: raw.state,
    createdAt: raw.createdAt || "",
    submittedAt: raw.submittedAt ?? null,
  };

  if ("title" in raw && raw.title && raw.title.trim()) {
    summary.title = raw.title.trim();
  }

  if (
    raw.resolvedRevision !== undefined &&
    raw.resolvedRevision !== null &&
    Number.isInteger(raw.resolvedRevision)
  ) {
    summary.resolvedRevision = raw.resolvedRevision;
  }

  if (promptIds.length > 0) {
    summary.promptIds = promptIds;
  }

  return { summary, legacyPrompts };
}

export function hydratePersistedRecentReview(
  summary: PersistedRecentReview,
  activePrompts: Record<string, PromptRecord>,
  legacyPrompts: PromptRecord[] = [],
): Review {
  const legacyById = new Map<string, PromptRecord>();

  for (const p of legacyPrompts) {
    legacyById.set(p.id, p);
  }

  const prompts: PromptRecord[] = [];
  const seen = new Set<string>();

  for (const id of summary.promptIds ?? []) {
    if (seen.has(id)) {
      continue;
    }

    const prompt = activePrompts[id] ?? legacyById.get(id);

    if (prompt) {
      prompts.push(prompt);
      seen.add(id);
    }
  }

  return {
    id: summary.id,
    clientId: "",
    state: summary.state,
    documentId: summary.documentId,
    sessionId: prompts[0]?.sessionId ?? "",
    revision: summary.revision,
    fileSha256: "",
    pageCount: summary.pages.length,
    expected: [...summary.pages],
    received: [...summary.pages],
    missing: [],
    unreadable: [],
    prompts,
    resolvedRevision: summary.resolvedRevision ?? null,
    createdAt: summary.createdAt,
    submittedAt: summary.submittedAt,
  };
}

/**
 * The server no longer knows this unfinished review: it expired, or the workspace was restored from
 * a backup, which leaves unfinished reviews out. Beginning again with the same ids is safe.
 */
function mustBeginAgain(err: ManualApiError): boolean {
  return err.status === 404 || err.code === "review_expired";
}

function forgetServerReview(item: ReviewOutboxItem): void {
  item.reviewId = null;
  item.submitAttempted = false;

  for (const p of item.pages) {
    p.uploaded = false;
  }
}

function sameSortedPages(actual: number[], expectedSorted: number[]): boolean {
  if (!Array.isArray(actual) || actual.length !== expectedSorted.length) {
    return false;
  }

  const sortedActual = [...actual].sort((a, b) => a - b);

  for (let i = 0; i < expectedSorted.length; i++) {
    if (sortedActual[i] !== expectedSorted[i]) {
      return false;
    }
  }

  return true;
}

function matchesReviewIdentity(
  item: ReviewOutboxItem,
  review: Review,
  expectedReviewId: string | null,
): boolean {
  if (!review.id) {
    return false;
  }

  if (expectedReviewId && review.id !== expectedReviewId) {
    return false;
  }

  return (
    review.clientId === item.clientId &&
    review.fileSha256 === item.fileSha256 &&
    review.documentId === item.documentId &&
    review.revision === item.revision
  );
}

function isVerifiedSubmittedReview(
  item: ReviewOutboxItem,
  review: Review,
  expectedReviewId: string | null,
): boolean {
  if (review.state !== "submitted") {
    return false;
  }

  if (!matchesReviewIdentity(item, review, expectedReviewId)) {
    return false;
  }

  if (!Array.isArray(review.missing) || review.missing.length > 0) {
    return false;
  }

  const expectedPages = item.pages.map((p) => p.page).sort((a, b) => a - b);

  return (
    sameSortedPages(review.expected, expectedPages) &&
    sameSortedPages(review.received, expectedPages)
  );
}

function unexpectedReviewResponseError(detail: string): ManualApiError {
  return new ManualApiError({
    status: 200,
    code: "invalid_json",
    message: detail,
    isNetworkError: true,
  });
}

function syncUploadedFlagsFromServer(item: ReviewOutboxItem, review: Review): void {
  const missingSet = new Set<number>(review.missing);
  const receivedSet = new Set<number>(review.received);

  for (const p of item.pages) {
    p.uploaded = receivedSet.has(p.page) && !missingSet.has(p.page);
  }
}

function buildCreateReviewBody(item: ReviewOutboxItem): CreateReviewRequest {
  const body: CreateReviewRequest = {
    clientId: item.clientId,
    createdAt: item.createdAt,
    documentId: item.documentId,
    revision: item.revision,
    fileSha256: item.fileSha256,
    pages: item.pages.map((p) => ({ page: p.page, clientId: p.clientId })),
  };

  if (item.unreadable.length > 0) {
    body.unreadable = item.unreadable;
  }

  return body;
}

interface DeliverReviewParams {
  state: PersistedState;
  auth: AuthState;
  item: ReviewOutboxItem;
  privateRoot: string;
  persist: () => Promise<void>;
  onProgress?: (progress: ReviewProgress) => void;
}

type DeliverReviewOutcome =
  | { status: "submitted"; review: Review; replayed: boolean }
  | { status: "stale"; latestRevision: number };

export class ReviewOutboxManager {
  private flushChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: ManualApiClient,
    private readonly storage: NativeStorageBridge,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * Reconciles any submit-attempted queued reviews for this file before a new scan decides what is
   * new. Only reviews confirmed as submitted are finalized and removed; anything else stays queued.
   */
  async reconcileSubmitAttempted(
    state: PersistedState,
    auth: AuthState,
    fileSha256: string,
    privateRoot: string,
    persist: () => Promise<void>,
  ): Promise<{ reconciled: Review[]; authRevoked: boolean }> {
    const run = this.flushChain.then(async () => {
      const reconciled: Review[] = [];
      let authRevoked = false;

      const candidates = (state.reviewOutbox ?? []).filter(
        (item) =>
          isSameOriginAndDevice(item, auth) &&
          item.fileSha256 === fileSha256 &&
          item.state !== "blocked_origin_mismatch" &&
          item.state !== "auth_required" &&
          hasSubmitAttempted(item) &&
          item.reviewId !== null,
      );

      for (const item of candidates) {
        if (!item.reviewId) {
          continue;
        }

        try {
          const existing = await this.api.getReview(auth, item.reviewId);

          if (isVerifiedSubmittedReview(item, existing, item.reviewId)) {
            await this.finalizeSubmittedReview({
              state,
              privateRoot,
              item,
              review: existing,
              persist,
            });
            reconciled.push(existing);
          }
        } catch (err) {
          if (isErrorValue(err) && isManualApiError(err) && err.isAuthRevoked) {
            if (state.auth && isSameOriginAndDevice(item, state.auth)) {
              state.auth.revoked = true;
            }

            item.state = "auth_required";
            item.lastError =
              "Token revoked: this queued review will not be transferred after re-pairing. Pair again and send again from the PDF.";
            await persist();
            authRevoked = true;
            break;
          }
          // Status unknown (offline, 5xx, 404, etc.): keep the item intact in the outbox.
        }
      }

      return { reconciled, authRevoked };
    });

    this.flushChain = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  async flush(
    state: PersistedState,
    privateRoot: string,
    persist: () => Promise<void>,
    opts: { forceAll?: boolean; onProgress?: (progress: ReviewProgress) => void } = {},
  ): Promise<ReviewFlushResult> {
    const run = this.flushChain.then(() => this.flushUnlocked(state, privateRoot, persist, opts));
    this.flushChain = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  private async uploadMissingPages(params: {
    auth: AuthState;
    item: ReviewOutboxItem;
    reviewId: string;
    privateRoot: string;
    persist: () => Promise<void>;
    onProgress?: (progress: ReviewProgress) => void;
  }): Promise<{ alreadySubmittedReview: Review | null }> {
    const total = params.item.pages.length;

    for (const pageItem of params.item.pages) {
      if (pageItem.uploaded) {
        continue;
      }

      const doneCount = params.item.pages.filter((p) => p.uploaded).length;
      params.onProgress?.({ step: "sending", done: doneCount, total });

      const inkAbsPath = pageItem.inkRelPath
        ? `${params.privateRoot}/${pageItem.inkRelPath}`
        : undefined;

      let inkJson: string | undefined;

      if (pageItem.inkRelPath && !this.api.usesNativeHttp) {
        const loadedInk = await this.storage.readPrivateText(
          params.privateRoot,
          pageItem.inkRelPath,
        );

        if (loadedInk) {
          inkJson = loadedInk;
        }
      }

      try {
        const uploadRes = await this.api.uploadReviewPage(
          params.auth,
          params.reviewId,
          pageItem.page,
          {
            meta: {
              clientId: pageItem.clientId,
              page: { width: pageItem.width, height: pageItem.height },
            },
            imagePath: pageItem.imageAbsPath,
            inkPath: inkAbsPath,
            inkJson,
          },
        );

        if (!matchesReviewIdentity(params.item, uploadRes.review, params.reviewId)) {
          throw unexpectedReviewResponseError(
            "Server returned an unexpected review during page upload; keeping review queued.",
          );
        }

        pageItem.uploaded = true;
        syncUploadedFlagsFromServer(params.item, uploadRes.review);
        await params.persist();

        if (uploadRes.review.state === "submitted") {
          if (!isVerifiedSubmittedReview(params.item, uploadRes.review, params.reviewId)) {
            throw unexpectedReviewResponseError(
              "Server reported submitted review with mismatched pages or identity; keeping review queued.",
            );
          }

          return { alreadySubmittedReview: uploadRes.review };
        }
      } catch (err) {
        if (
          isErrorValue(err) &&
          isManualApiError(err) &&
          err.status === 409 &&
          err.code === "review_submitted"
        ) {
          const submitted = await this.api.getReview(params.auth, params.reviewId);

          if (!isVerifiedSubmittedReview(params.item, submitted, params.reviewId)) {
            throw unexpectedReviewResponseError(
              "Server status read did not confirm submitted review; keeping review queued.",
            );
          }

          return { alreadySubmittedReview: submitted };
        }

        throw err;
      }
    }

    params.onProgress?.({ step: "sending", done: total, total });

    return { alreadySubmittedReview: null };
  }

  private async deliverSingleReview(params: DeliverReviewParams): Promise<DeliverReviewOutcome> {
    const knownReviewId = params.item.reviewId;

    try {
      return await this.deliverOnce(params);
    } catch (err) {
      if (knownReviewId && isErrorValue(err) && isManualApiError(err) && mustBeginAgain(err)) {
        forgetServerReview(params.item);

        return this.deliverOnce(params);
      }

      throw err;
    }
  }

  private async checkRevisionFreshness(
    state: PersistedState,
    auth: AuthState,
    item: ReviewOutboxItem,
  ): Promise<number | null> {
    const fresh = await this.api.lookupReviewFileByHash(auth, item.fileSha256);

    if (fresh && fresh.sha256 === item.fileSha256) {
      const localBinding = state.reviewFiles?.[item.fileSha256];

      if (localBinding && fresh.latestRevision > localBinding.latestRevision) {
        localBinding.latestRevision = fresh.latestRevision;
      }

      const confirmedUpTo = item.confirmedLatestRevision ?? item.revision;

      if (fresh.latestRevision > confirmedUpTo) {
        return fresh.latestRevision;
      }
    }

    return null;
  }

  private async deliverOnce(params: DeliverReviewParams): Promise<DeliverReviewOutcome> {
    const { state, auth, item, privateRoot, persist, onProgress } = params;

    if (item.reviewId) {
      const existing = await this.api.getReview(auth, item.reviewId);

      if (!matchesReviewIdentity(item, existing, item.reviewId)) {
        throw unexpectedReviewResponseError(
          "Server status read returned an unexpected review; keeping review queued.",
        );
      }

      if (existing.state === "submitted") {
        if (!isVerifiedSubmittedReview(item, existing, item.reviewId)) {
          throw unexpectedReviewResponseError(
            "Server status read did not match expected review pages; keeping review queued.",
          );
        }

        return { status: "submitted", review: existing, replayed: true };
      }

      if (existing.state === "expired") {
        forgetServerReview(item);
      } else {
        syncUploadedFlagsFromServer(item, existing);
      }
    }

    // Before beginning a review, check whether a newer revision now exists.
    const staleBeforeBegin = await this.checkRevisionFreshness(state, auth, item);

    if (staleBeforeBegin !== null) {
      return { status: "stale", latestRevision: staleBeforeBegin };
    }

    if (!item.reviewId) {
      const created = await this.api.createReview(auth, buildCreateReviewBody(item));

      if (!matchesReviewIdentity(item, created.review, null)) {
        throw unexpectedReviewResponseError(
          "Server returned an unexpected review on begin; keeping review queued.",
        );
      }

      if (created.review.state === "submitted") {
        if (!isVerifiedSubmittedReview(item, created.review, created.review.id)) {
          throw unexpectedReviewResponseError(
            "Server begin replay did not match expected review pages; keeping review queued.",
          );
        }

        item.reviewId = created.review.id;
        syncUploadedFlagsFromServer(item, created.review);
        await persist();

        return { status: "submitted", review: created.review, replayed: true };
      }

      item.reviewId = created.review.id;
      syncUploadedFlagsFromServer(item, created.review);
      await persist();
    }

    const reviewId = item.reviewId;

    if (!reviewId) {
      throw new ManualApiError({
        status: 500,
        code: "invalid_review_response",
        message: "Server did not return a review id.",
      });
    }

    const uploadOutcome = await this.uploadMissingPages({
      auth,
      item,
      reviewId,
      privateRoot,
      persist,
      onProgress,
    });

    if (uploadOutcome.alreadySubmittedReview) {
      return { status: "submitted", review: uploadOutcome.alreadySubmittedReview, replayed: true };
    }

    // Check latest revision again directly before submit (for both live and queued sends).
    const staleBeforeSubmit = await this.checkRevisionFreshness(state, auth, item);

    if (staleBeforeSubmit !== null) {
      return { status: "stale", latestRevision: staleBeforeSubmit };
    }

    try {
      // Persist submitAttempted BEFORE the first submit request leaves so a kill or lost reply
      // never lets a later capture silently replace a review the server may have accepted.
      if (!item.submitAttempted) {
        item.submitAttempted = true;
        await persist();
      }

      const submitted = await this.api.submitReview(auth, reviewId);

      if (!isVerifiedSubmittedReview(item, submitted.review, reviewId)) {
        throw unexpectedReviewResponseError(
          "Server submit response did not confirm submitted review; keeping review queued.",
        );
      }

      return { status: "submitted", review: submitted.review, replayed: submitted.replayed };
    } catch (err) {
      if (
        isErrorValue(err) &&
        isManualApiError(err) &&
        err.status === 409 &&
        err.code === "review_incomplete"
      ) {
        const missing = err.missingPages ?? [];

        if (missing.length > 0) {
          const missingSet = new Set<number>(missing);

          for (const p of item.pages) {
            if (missingSet.has(p.page)) {
              p.uploaded = false;
            }
          }
        } else {
          const current = await this.api.getReview(auth, reviewId);

          if (!matchesReviewIdentity(item, current, reviewId)) {
            throw unexpectedReviewResponseError(
              "Server status read returned an unexpected review; keeping review queued.",
            );
          }

          syncUploadedFlagsFromServer(item, current);
        }

        const retryUpload = await this.uploadMissingPages({
          auth,
          item,
          reviewId,
          privateRoot,
          persist,
          onProgress,
        });

        if (retryUpload.alreadySubmittedReview) {
          return {
            status: "submitted",
            review: retryUpload.alreadySubmittedReview,
            replayed: true,
          };
        }

        const staleBeforeRetrySubmit = await this.checkRevisionFreshness(state, auth, item);

        if (staleBeforeRetrySubmit !== null) {
          return { status: "stale", latestRevision: staleBeforeRetrySubmit };
        }

        if (!item.submitAttempted) {
          item.submitAttempted = true;
          await persist();
        }

        const submitted = await this.api.submitReview(auth, reviewId);

        if (!isVerifiedSubmittedReview(item, submitted.review, reviewId)) {
          throw unexpectedReviewResponseError(
            "Server submit response did not confirm submitted review; keeping review queued.",
          );
        }

        return { status: "submitted", review: submitted.review, replayed: submitted.replayed };
      }

      throw err;
    }
  }

  private async finalizeSubmittedReview(params: {
    state: PersistedState;
    privateRoot: string;
    item: ReviewOutboxItem;
    review: Review;
    persist: () => Promise<void>;
  }): Promise<void> {
    const sameAccountNow =
      params.state.auth !== null && isSameOriginAndDevice(params.item, params.state.auth);

    if (sameAccountNow) {
      const fpRel =
        params.state.reviewFiles?.[params.item.fileSha256]?.fingerprintsRelPath ??
        reviewFingerprintsRelPath(params.item, params.item.fileSha256);

      const sentPages = await readReviewFingerprints(this.storage, params.privateRoot, fpRel);

      for (const p of params.item.pages) {
        const known = sentPages[String(p.page)];

        // An older review can arrive after a newer one; it must not hide what was sent last.
        if (!known || known.reviewedAt <= params.item.createdAt) {
          sentPages[String(p.page)] = {
            fingerprint: p.fingerprint,
            reviewedAt: params.item.createdAt,
          };
        }
      }

      await writeReviewFingerprints(this.storage, params.privateRoot, fpRel, sentPages);

      for (const prompt of params.review.prompts) {
        params.state.activePrompts[prompt.id] = prompt;
      }

      const existingReviews = params.state.recentReviews ?? [];
      const otherReviews = existingReviews.filter((r) => r.id !== params.review.id);

      const compact = toPersistedRecentReview(params.review, {
        title: params.item.title,
        activePromptIds: new Set(Object.keys(params.state.activePrompts)),
      });

      params.state.recentReviews = [compact, ...otherReviews].slice(0, 40);
    }

    // The item leaves the queue only once everything before it is stored: a failure up to here keeps
    // it, and the next flush finds the review already submitted. Delivery removes ONLY this item.
    await this.removeItem(params.state, params.privateRoot, params.item, params.persist);
  }

  /**
   * Takes an item out of the persisted queue, then deletes its copies. In this order a kill in
   * between can only leave unused files, which startup orphan cleanup removes from `pendingPrivateDeletes`.
   */
  private async removeItem(
    state: PersistedState,
    privateRoot: string,
    item: ReviewOutboxItem,
    persist: () => Promise<void>,
  ): Promise<void> {
    const before = state.reviewOutbox ?? [];
    const beforePendingDeletes = (state.pendingPrivateDeletes ?? []).slice();
    const relPaths = collectReviewOutboxFileRelPaths(item.pages);

    state.reviewOutbox = before.filter((x) => x.clientId !== item.clientId);
    queuePendingPrivateDeletes(state, relPaths);

    try {
      await persist();
    } catch (err) {
      state.reviewOutbox = before;
      state.pendingPrivateDeletes = beforePendingDeletes;
      throw err;
    }

    const clearedPending = await deletePendingPrivateFiles(
      this.storage,
      privateRoot,
      state,
      relPaths,
    );

    if (clearedPending) {
      await persist().catch(() => {});
    }
  }

  /**
   * Q2: Before `begin` of a never-attempted draft, drops pages whose fingerprint is already in the
   * per-hash sent record (delivered meanwhile by another copy). Removes the draft if no page is left.
   */
  private async pruneAlreadySentPagesBeforeBegin(params: {
    state: PersistedState;
    auth: AuthState;
    item: ReviewOutboxItem;
    privateRoot: string;
    persist: () => Promise<void>;
  }): Promise<"unchanged" | "pruned" | "removed_all"> {
    const { state, auth, item, privateRoot, persist } = params;

    if (hasSubmitAttempted(item) || !isSameOriginAndDevice(item, auth)) {
      return "unchanged";
    }

    const fpRel =
      state.reviewFiles?.[item.fileSha256]?.fingerprintsRelPath ??
      reviewFingerprintsRelPath(item, item.fileSha256);

    const sentPages = await readReviewFingerprints(this.storage, privateRoot, fpRel);

    const isDeliveredMeanwhile = (p: ReviewOutboxPageItem): boolean => {
      const sent = sentPages[String(p.page)];

      if (!sent || sent.fingerprint !== p.fingerprint) {
        return false;
      }

      return !p.sentReviewedAtAtCapture || sent.reviewedAt > p.sentReviewedAtAtCapture;
    };

    const alreadySentPages = item.pages.filter(isDeliveredMeanwhile);

    if (alreadySentPages.length === 0) {
      return "unchanged";
    }

    const remainingPages = item.pages.filter((p) => !isDeliveredMeanwhile(p));

    if (remainingPages.length === 0) {
      await this.removeItem(state, privateRoot, item, persist);

      return "removed_all";
    }

    const beforePages = item.pages;
    const beforeReviewId = item.reviewId;
    const beforeClientId = item.clientId;
    const beforeSubmitAttempted = item.submitAttempted;
    const beforePendingDeletes = (state.pendingPrivateDeletes ?? []).slice();
    const relPathsToDelete = collectReviewOutboxFileRelPaths(alreadySentPages);

    if (item.reviewId !== null) {
      forgetServerReview(item);
      item.clientId = generateClientId();
      item.pages = remainingPages.map((p) => ({ ...p, uploaded: false }));
    } else {
      item.pages = remainingPages;
    }

    queuePendingPrivateDeletes(state, relPathsToDelete);

    try {
      await persist();
    } catch (err) {
      item.pages = beforePages;
      item.reviewId = beforeReviewId;
      item.clientId = beforeClientId;
      item.submitAttempted = beforeSubmitAttempted;
      state.pendingPrivateDeletes = beforePendingDeletes;
      throw err;
    }

    const clearedPending = await deletePendingPrivateFiles(
      this.storage,
      privateRoot,
      state,
      relPathsToDelete,
    );

    if (clearedPending) {
      await persist().catch(() => {});
    }

    return "pruned";
  }

  private async flushUnlocked(
    state: PersistedState,
    privateRoot: string,
    persist: () => Promise<void>,
    opts: { forceAll?: boolean; onProgress?: (progress: ReviewProgress) => void } = {},
  ): Promise<ReviewFlushResult> {
    const result: ReviewFlushResult = {
      sent: [],
      alreadySent: [],
      dropped: [],
      deferred: [],
      needsConfirmation: [],
      newlyNeedsConfirmation: [],
      blockedOrigin: [],
      authRevoked: false,
    };

    if (!state.auth || state.auth.revoked) {
      return result;
    }

    const currentTime = this.now();
    const queue = state.reviewOutbox ?? [];
    const snapshotClientIds = queue.map((item) => item.clientId);
    let dirty = false;

    for (const clientId of snapshotClientIds) {
      const auth: AuthState | null = state.auth;

      if (!auth || auth.revoked) {
        break;
      }

      const item = (state.reviewOutbox ?? []).find((x) => x.clientId === clientId);

      if (!item) {
        continue;
      }

      if (!isSameOriginAndDevice(item, auth)) {
        if (item.state !== "blocked_origin_mismatch") {
          item.state = "blocked_origin_mismatch";
          item.lastError =
            "Blocked: created under a previous pairing or another workspace. Remove it from the outbox and send again from the PDF.";
          dirty = true;
        }

        result.blockedOrigin.push(item);
        continue;
      }

      if (item.state === "blocked_origin_mismatch") {
        result.blockedOrigin.push(item);
        continue;
      }

      if (item.state === "needs_confirmation") {
        result.needsConfirmation.push(item);
        continue;
      }

      if (!opts.forceAll && item.nextRetryAt > currentTime) {
        continue;
      }

      const pruned = await this.pruneAlreadySentPagesBeforeBegin({
        state,
        auth,
        item,
        privateRoot,
        persist,
      });

      if (pruned === "removed_all") {
        dirty = false;
        result.alreadySent.push(item);
        continue;
      }

      item.state = "sending";

      try {
        const delivered = await this.deliverSingleReview({
          state,
          auth,
          item,
          privateRoot,
          persist,
          onProgress: opts.onProgress,
        });

        if (delivered.status === "stale") {
          item.state = "needs_confirmation";
          item.latestRevision = delivered.latestRevision;
          item.lastError = `v${delivered.latestRevision} is available. Confirm before sending this review of v${item.revision}.`;
          await persist();
          dirty = false;
          result.needsConfirmation.push(item);
          result.newlyNeedsConfirmation.push(item);
          continue;
        }

        await this.finalizeSubmittedReview({
          state,
          privateRoot,
          item,
          review: delivered.review,
          persist,
        });

        dirty = false;
        result.sent.push({ item, review: delivered.review, replayed: delivered.replayed });
      } catch (err) {
        const apiErr =
          isErrorValue(err) && isManualApiError(err)
            ? err
            : new ManualApiError({
                status: 0,
                code: "network_error",
                message: getErrorMessage(err, "Review send failed"),
                isNetworkError: true,
              });

        item.lastHttpStatus = apiErr.status;
        item.lastError = apiErr.message;

        if (apiErr.isAuthRevoked) {
          if (state.auth && isSameOriginAndDevice(item, state.auth)) {
            state.auth.revoked = true;
          }

          item.state = "auth_required";
          item.lastError =
            "Token revoked: this queued review will not be transferred after re-pairing. Pair again and send again from the PDF.";
          item.nextRetryAt = currentTime;
          result.authRevoked = true;
          await persist();
          dirty = false;
          break;
        }

        const outcomeUnknown =
          apiErr.isRetryable ||
          apiErr.code === "invalid_json" ||
          (apiErr.status >= 200 && apiErr.status < 300);

        if (outcomeUnknown) {
          item.attempts += 1;
          item.state = "pending";
          item.nextRetryAt = currentTime + computeBackoffMs(item.attempts);
          result.deferred.push({ item, error: apiErr });
          await persist();
          dirty = false;
          continue;
        }

        await this.removeItem(state, privateRoot, item, persist);
        dirty = false;
        result.dropped.push({ item, error: apiErr });
      }
    }

    if (dirty) {
      await persist();
    }

    return result;
  }

  async dismissItem(
    state: PersistedState,
    privateRoot: string,
    clientId: string,
    persist: () => Promise<void>,
  ): Promise<boolean> {
    const item = (state.reviewOutbox ?? []).find((x) => x.clientId === clientId);

    if (!item) {
      return false;
    }

    await this.removeItem(state, privateRoot, item, persist);

    return true;
  }
}
