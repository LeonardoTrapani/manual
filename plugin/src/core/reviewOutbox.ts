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
import { generateClientId, normalizeDevicePath, sha256Hex } from "./crypto";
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
  noNewMarks: ReviewOutboxItem[];
  dropped: Array<{ item: ReviewOutboxItem; error: ManualApiError }>;
  deferred: Array<{ item: ReviewOutboxItem; error: ManualApiError }>;
  waiting: ReviewOutboxItem[];
  paused: boolean;
  needsConfirmation: ReviewOutboxItem[];
  newlyNeedsConfirmation: ReviewOutboxItem[];
  blockedOrigin: ReviewOutboxItem[];
  authRevoked: boolean;
}

export interface NonReplaceableErasedPages {
  submitAttemptedPages: number[];
  legacyWaitingPages: number[];
}

export interface QueuedPageFingerprint {
  fingerprint: string;
  sequence: number;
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
 * Invariant for editing an unsubmitted draft:
 * - Whenever the page set or content of a never-submitted draft changes (P1 replacement, Q1
 *   removal of erased pages, or any other edit), persist a fresh `clientId` (and fresh page
 *   `clientId`s), `reviewId: null`, `submitAttempted: false`, and reset `uploaded: false` BEFORE
 *   anything is uploaded — also when `reviewId` is null because a previous `begin` reply was lost.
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
 *     - submit_attempted item from the same path (or legacy submit-attempted item) -> never
 *       replaced or modified; when pages now have no ink, leave it alone and report plainly that a
 *       saved review may already have been sent and stays in Outbox.
 *     - legacy unattempted item of the same file (no `sourcePath`) -> never replaced or modified;
 *       when pages now have no ink, report plainly that a review is still waiting in Outbox.
 *     - other-path item (another copy of the PDF) -> never replaced, modified, or mentioned.
 * - new capture, another path (copy B of the same PDF):
 *     - "already queued" matching only counts drafts from the same `sourcePath` (or legacy drafts
 *       without `sourcePath`), so copy B captures its own draft and never depends on copy A's draft.
 *     - sent-ink matching (confirmed delivery per PDF hash) stays shared across copies at capture time.
 * - flush:
 *     - every queued draft is sent exactly as captured (no cross-copy trimming at flush time).
 *     - accepted consequence: when two copies of one PDF both wait in Outbox with identical ink on
 *       a page, that page can reach the agent twice, in two reviews. Nothing is lost.
 * - lost answer / kill:
 *     - before submit -> stays unsubmitted; after `submitAttempted` is persisted -> stays
 *       submit_attempted and reconciles via GET before any resend.
 * - delivery:   overlapping pages follow capture sequence, including erasures. Other pages
 *               can proceed independently. Only the newest receipt for each page counts.
 * - refusal:    retry a refused create once without rejected erasures, with fresh ids.
 *               Other definitive 4xx remove ONLY that item and leave fingerprints untouched.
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

// Empty fingerprint is a tombstone. It keeps older late receipts from restoring erased ink.
function reviewFingerprints(item: ReviewOutboxItem) {
  return [...item.pages, ...(item.cleared ?? []).map(({ page }) => ({ page, fingerprint: "" }))];
}

function revisionKey(item: ReviewOutboxItem): string {
  const document = item.source === "local" ? item.fileSha256 : item.documentId;

  return JSON.stringify([item.origin, item.deviceId, item.source, document, item.revision]);
}

/** Old or damaged private records may have no usable order. Never coerce strings or null. */
export function isReviewSequence(value: number | undefined): value is number {
  // Number.isSafeInteger rejects all non-numbers before the range comparison.
  return (
    value !== undefined &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value < Number.MAX_SAFE_INTEGER
  );
}

export function reviewSequenceOrZero(value: number | undefined): number {
  return isReviewSequence(value) ? value : 0;
}

function fingerprintPath(state: PersistedState, item: ReviewOutboxItem): string {
  return (
    item.fingerprintsRelPath ??
    state.reviewFiles?.[item.fileSha256]?.fingerprintsRelPath ??
    reviewFingerprintsRelPath(item, item.fileSha256)
  );
}

/** Allocate a new capture or restore the outbox in its saved order. */
export async function assignReviewSequences(
  state: PersistedState,
  items: ReviewOutboxItem[],
  storage: NativeStorageBridge,
  privateRoot: string,
): Promise<void> {
  const sequences = (state.reviewSequences ??= {});
  const revisions = new Map<string, ReviewOutboxItem[]>();

  for (const item of items) {
    const key = sha256Hex(revisionKey(item));
    const group = revisions.get(key) ?? [];
    group.push(item);
    revisions.set(key, group);
  }

  for (const [key, group] of revisions) {
    let last = reviewSequenceOrZero(sequences[key]);

    if (group.every((item) => isReviewSequence(item.sequence))) {
      for (const item of group) {
        last = Math.max(last, reviewSequenceOrZero(item.sequence));
      }
    } else {
      // A damaged earlier erase must not move behind a valid redraw. Start the
      // entire revision above both the saved counter and its surviving receipts.
      const paths = new Set(group.map((item) => fingerprintPath(state, item)));

      for (const path of paths) {
        const sent = await readReviewFingerprints(storage, privateRoot, path);

        for (const receipt of Object.values(sent)) {
          last = Math.max(last, reviewSequenceOrZero(receipt?.sequence));
        }
      }

      for (const item of group) {
        last += 1;
        item.sequence = last;
      }
    }

    sequences[key] = last;
  }
}

export function waitsForEarlierReview(queue: ReviewOutboxItem[], item: ReviewOutboxItem): boolean {
  const key = revisionKey(item);
  const pages = new Set(reviewFingerprints(item).map((p) => p.page));

  return queue.some(
    (other) =>
      reviewSequenceOrZero(other.sequence) < reviewSequenceOrZero(item.sequence) &&
      revisionKey(other) === key &&
      (other.pages.some((p) => pages.has(p.page)) || other.cleared?.some((p) => pages.has(p.page))),
  );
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

    for (const p of reviewFingerprints(item)) {
      const existing = out.get(p.page);

      const sequence = reviewSequenceOrZero(item.sequence);

      if (!existing || existing.sequence < sequence) {
        out.set(p.page, { fingerprint: p.fingerprint, sequence, replaceable });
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

    if (keptPages.length === 0 && !item.cleared?.length) {
      removedDrafts.push(item);
    } else {
      const updated: ReviewOutboxItem = {
        ...item,
        clientId: generateClientId(),
        reviewId: null,
        submitAttempted: false,
        pages: keptPages.map((p) => ({ ...p, clientId: generateClientId(), uploaded: false })),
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
): NonReplaceableErasedPages {
  if (conclusivelyNoInkPages.size === 0) {
    return { submitAttemptedPages: [], legacyWaitingPages: [] };
  }

  const targetPath = normalizeDevicePath(filePath);
  const submitAttempted = new Set<number>();
  const legacyWaiting = new Set<number>();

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

    // Drafts belonging to another copy (different path) are untouched and not mentioned.
    if (item.sourcePath && normalizeDevicePath(item.sourcePath) !== targetPath) {
      continue;
    }

    const bucket = hasSubmitAttempted(item) ? submitAttempted : legacyWaiting;

    for (const p of item.pages) {
      if (conclusivelyNoInkPages.has(p.page)) {
        bucket.add(p.page);
      }
    }
  }

  const submitAttemptedPages = [...submitAttempted].sort((a, b) => a - b);

  const legacyWaitingPages = [...legacyWaiting]
    .filter((p) => !submitAttempted.has(p))
    .sort((a, b) => a - b);

  return { submitAttemptedPages, legacyWaitingPages };
}

export function toPersistedRecentReview(
  review: Review,
  opts: { title?: string; activePromptIds?: Set<string> } = {},
): PersistedRecentReview {
  const pages = review.received.length > 0 ? [...review.received] : [...review.expected];

  const summary: PersistedRecentReview = {
    id: review.id,
    source: review.source,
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
  if (
    !raw ||
    !raw.id ||
    (!raw.documentId && raw.source !== "local") ||
    !Number.isInteger(raw.revision)
  ) {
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
    source: raw.source,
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
    source: summary.source,
    title: summary.title,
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
    (item.source === "local"
      ? (review.source === "local" || (review.documentId == null && review.revision == null)) &&
        review.pageCount === item.pageCount
      : review.documentId === item.documentId && review.revision === item.revision)
  );
}

export function isVerifiedSubmittedReview(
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

  // Legacy servers omit cleared. Newer ones may ignore erasures without prior marks.
  // Never accept extra erasures, duplicate entries or a different set of image pages.
  if (review.cleared !== undefined) {
    if (!Array.isArray(review.cleared)) return false;

    const requested = new Set(item.cleared?.map((p) => p.page));

    for (const entry of review.cleared) {
      if (!requested.delete(entry?.page)) return false;
    }
  }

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
  const common = {
    clientId: item.clientId,
    createdAt: item.createdAt,
    fileSha256: item.fileSha256,
    pages: item.pages.map((p) => ({ page: p.page, clientId: p.clientId })),
  };

  if (item.source === "local") {
    return { ...common, source: item.source, title: item.title, pageCount: item.pageCount };
  }

  const body: CreateReviewRequest = {
    ...common,
    documentId: item.documentId,
    revision: item.revision,
  };

  if (item.kind === "pdf") {
    body.pageCount = item.pageCount;
  }

  if (item.cleared?.length) {
    body.cleared = item.cleared;
  }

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

type ReviewDeliveryStop = { status: "no_new_marks" } | { status: "stale"; latestRevision: number };

type DeliverReviewOutcome =
  | { status: "submitted"; review: Review; replayed: boolean }
  | ReviewDeliveryStop;

export class ReviewOutboxManager {
  private flushChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: ManualApiClient,
    private readonly storage: NativeStorageBridge,
    private readonly now: () => number = () => Date.now(),
    private readonly onSending?: (item: ReviewOutboxItem, previousClientId: string) => void,
    private readonly canDeliver: () => boolean = () => true,
    private readonly canStart: () => boolean = () => true,
  ) {}

  private requireMounted(): void {
    if (!this.canDeliver()) {
      throw new ManualApiError({
        status: 0,
        code: "review_paused",
        message: "Queued on this device",
        isNetworkError: true,
      });
    }
  }

  private get deliveryApi(): ManualApiClient {
    this.requireMounted();

    return this.api;
  }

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
        if (!this.canStart()) break;

        if (!item.reviewId) {
          continue;
        }

        try {
          const existing = await this.deliveryApi.getReview(auth, item.reviewId);
          this.requireMounted();

          if (isVerifiedSubmittedReview(item, existing, item.reviewId)) {
            await this.finalizeSubmittedReview({
              state,
              privateRoot,
              item,
              review: existing,
              persist,
            });

            if (item.pages.length || existing.cleared?.length) reconciled.push(existing);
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
        const uploadRes = await this.deliveryApi.uploadReviewPage(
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
          const submitted = await this.deliveryApi.getReview(params.auth, params.reviewId);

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
    persist: () => Promise<void>,
  ): Promise<ReviewDeliveryStop | null> {
    if (item.source === "local") return null;

    const fresh =
      item.kind === "pdf"
        ? await this.deliveryApi.getReviewFile(auth, item.documentId, item.revision)
        : await this.deliveryApi.lookupReviewFileByHash(auth, item.fileSha256);

    if (fresh && fresh.sha256 === item.fileSha256) {
      // A server can be rolled back while a draft waits offline. Never send it
      // an erasure-only body or change a request that may already be submitted.
      if (!fresh.kind && item.cleared?.length && !item.reviewId && !hasSubmitAttempted(item)) {
        if (!item.pages.length) {
          return { status: "no_new_marks" };
        }

        item.cleared = [];
        await this.renewDraftIds(item, persist);
      }

      const localBinding = Object.values(state.reviewFiles ?? {}).find(
        (file) => file.documentId === item.documentId && file.revision === item.revision,
      );

      if (localBinding && fresh.latestRevision > localBinding.latestRevision) {
        localBinding.latestRevision = fresh.latestRevision;
      }

      const confirmedUpTo = item.confirmedLatestRevision ?? item.revision;

      if (fresh.latestRevision > confirmedUpTo) {
        return { status: "stale", latestRevision: fresh.latestRevision };
      }
    }

    return null;
  }

  private async renewDraftIds(item: ReviewOutboxItem, persist: () => Promise<void>): Promise<void> {
    const previousClientId = item.clientId;
    item.clientId = generateClientId();
    item.submitAttempted = false;
    item.pages = item.pages.map((p) => ({ ...p, clientId: generateClientId(), uploaded: false }));
    await persist();
    this.onSending?.(item, previousClientId);
  }

  private async beginReview({ auth, item, state, privateRoot, persist }: DeliverReviewParams) {
    try {
      return await this.deliveryApi.createReview(auth, buildCreateReviewBody(item));
    } catch (err) {
      // Only a refused create can change the request. A later upload or submit failure
      // says nothing about whether the server would accept the erasures.
      if (
        !isErrorValue(err) ||
        !isManualApiError(err) ||
        ![400, 409, 422].includes(err.status) ||
        item.reviewId ||
        hasSubmitAttempted(item) ||
        item.retriedCleared ||
        !item.cleared?.length
      ) {
        throw err;
      }

      const invalid =
        err.code === "invalid_cleared" && err.pages?.length ? new Set(err.pages) : null;

      // Without a rejected page list, only retry if there is ink to send on its own.
      if (!invalid && !item.pages.length) throw err;

      const dropped = item.cleared.filter(({ page }) => !invalid || invalid.has(page));

      if (!dropped.length) {
        throw err;
      }

      const remaining = invalid ? item.cleared.filter(({ page }) => !invalid.has(page)) : [];
      const rejected = { ...item, pages: [], cleared: dropped };

      if (invalid) {
        await this.recordFingerprints(state, privateRoot, rejected);

        if (!item.pages.length && !remaining.length) return null;
      }

      item.cleared = remaining;
      item.retriedCleared = true;
      await this.renewDraftIds(item, persist);

      const created = await this.deliveryApi.createReview(auth, buildCreateReviewBody(item));

      // A generic refusal may instead concern the PDF itself. Keep erasures available
      // if the replacement request fails for the same reason.
      if (!invalid) {
        await this.recordFingerprints(state, privateRoot, rejected);
      }

      return created;
    }
  }

  private async submit({ auth, item, persist }: DeliverReviewParams, reviewId: string) {
    // Persist before the request can leave. If suspension interrupts this write,
    // restore only the flag we just set. The pause handler saves it with the draft.
    if (!item.submitAttempted && this.canDeliver()) {
      const previous = item.submitAttempted;
      item.submitAttempted = true;
      await persist();

      if (!this.canDeliver()) item.submitAttempted = previous;
    }

    return this.deliveryApi.submitReview(auth, reviewId);
  }

  private async deliverOnce(params: DeliverReviewParams): Promise<DeliverReviewOutcome> {
    const { state, auth, item, privateRoot, persist, onProgress } = params;

    if (item.reviewId) {
      const existing = await this.deliveryApi.getReview(auth, item.reviewId);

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
    const stopBeforeBegin = await this.checkRevisionFreshness(state, auth, item, persist);

    if (stopBeforeBegin !== null) {
      return stopBeforeBegin;
    }

    if (!item.reviewId) {
      const created = await this.beginReview(params);

      if (!created) return { status: "no_new_marks" };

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
    const stopBeforeSubmit = await this.checkRevisionFreshness(state, auth, item, persist);

    if (stopBeforeSubmit !== null) {
      return stopBeforeSubmit;
    }

    try {
      const submitted = await this.submit(params, reviewId);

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
          const current = await this.deliveryApi.getReview(auth, reviewId);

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

        const stopBeforeRetrySubmit = await this.checkRevisionFreshness(state, auth, item, persist);

        if (stopBeforeRetrySubmit !== null) {
          return stopBeforeRetrySubmit;
        }

        const submitted = await this.submit(params, reviewId);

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

  private async recordFingerprints(
    state: PersistedState,
    privateRoot: string,
    item: ReviewOutboxItem,
  ): Promise<void> {
    const fpRel = fingerprintPath(state, item);
    const sentPages = await readReviewFingerprints(this.storage, privateRoot, fpRel);
    const sequence = reviewSequenceOrZero(item.sequence);

    for (const p of reviewFingerprints(item)) {
      const known = sentPages[String(p.page)];

      // An older review can arrive after a newer one; it must not hide what was sent last.
      if (reviewSequenceOrZero(known?.sequence) <= sequence) {
        sentPages[String(p.page)] = {
          fingerprint: p.fingerprint,
          reviewedAt: item.createdAt,
          sequence,
        };
      }
    }

    await writeReviewFingerprints(this.storage, privateRoot, fpRel, sentPages);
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
      if (params.item.source === "local") {
        // Local responses have no document or revision. Use the same private history key
        // as the outbox and never include it in the serialized request.
        params.review.source = "local";
        params.review.title = params.item.title;
        params.review.documentId = params.item.documentId;
        params.review.revision = params.item.revision;
      }

      await this.recordFingerprints(params.state, params.privateRoot, params.item);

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

  private async flushUnlocked(
    state: PersistedState,
    privateRoot: string,
    persist: () => Promise<void>,
    opts: { forceAll?: boolean; onProgress?: (progress: ReviewProgress) => void } = {},
  ): Promise<ReviewFlushResult> {
    const result: ReviewFlushResult = {
      sent: [],
      noNewMarks: [],
      dropped: [],
      deferred: [],
      waiting: [],
      paused: false,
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
      if (!this.canStart() || !this.canDeliver()) {
        result.paused = true;
        break;
      }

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

      // Check the live queue, including earlier items skipped for backoff. A completed
      // predecessor has already left it, so its successor can run in this same flush.
      if (waitsForEarlierReview(state.reviewOutbox ?? [], item)) {
        result.waiting.push(item);
        continue;
      }

      if (!opts.forceAll && item.nextRetryAt > currentTime) {
        continue;
      }

      item.state = "sending";
      this.onSending?.(item, clientId);

      try {
        const delivered = await this.deliverSingleReview({
          state,
          auth,
          item,
          privateRoot,
          persist,
          onProgress: opts.onProgress,
        });

        // A late response after Unmount must leave the durable draft intact.
        // On resume its original ID lets us verify the receipt without resubmitting.
        this.requireMounted();

        if (delivered.status === "no_new_marks") {
          await this.removeItem(state, privateRoot, item, persist);
          dirty = false;
          result.noNewMarks.push(item);
          continue;
        }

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

        if (!item.pages.length && item.cleared?.length && !delivered.review.cleared?.length) {
          throw new ManualApiError({
            status: 422,
            code: "ignored_cleared",
            message: "The server did not record the erased pages.",
          });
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

        if (!this.canDeliver() || (apiErr.status === 0 && apiErr.code === "review_paused")) {
          result.paused = true;
          item.state = "pending";
          item.nextRetryAt = currentTime;
          await persist();
          dirty = false;
          break;
        }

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
