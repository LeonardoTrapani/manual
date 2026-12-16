import type {
  AuthState,
  CreateReviewRequest,
  NativeStorageBridge,
  PersistedState,
  Review,
  ReviewOutboxItem,
  ReviewProgress,
} from "./types";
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
}

export function collectActiveQueuedFingerprints(
  state: PersistedState,
  auth: AuthState,
  fileSha256: string,
): Map<number, QueuedPageFingerprint> {
  const out = new Map<number, QueuedPageFingerprint>();

  for (const item of state.reviewOutbox ?? []) {
    if (!isSameOriginAndDevice(item, auth) || item.fileSha256 !== fileSha256) {
      continue;
    }

    if (item.state === "blocked_origin_mismatch" || item.state === "auth_required") {
      continue;
    }

    for (const p of item.pages) {
      const existing = out.get(p.page);

      if (!existing || existing.createdAt <= item.createdAt) {
        out.set(p.page, { fingerprint: p.fingerprint, createdAt: item.createdAt });
      }
    }
  }

  return out;
}

export async function deleteReviewOutboxFiles(
  storage: NativeStorageBridge,
  privateRoot: string,
  item: ReviewOutboxItem,
): Promise<void> {
  for (const p of item.pages) {
    if (p.imageRelPath) {
      await storage.deletePrivateFile(privateRoot, p.imageRelPath).catch(() => {});
    }

    if (p.inkRelPath) {
      await storage.deletePrivateFile(privateRoot, p.inkRelPath).catch(() => {});
    }
  }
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

  for (const p of item.pages) {
    p.uploaded = false;
  }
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

        pageItem.uploaded = true;
        syncUploadedFlagsFromServer(params.item, uploadRes.review);
        await params.persist();

        if (uploadRes.review.state === "submitted") {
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

  private async deliverOnce(params: DeliverReviewParams): Promise<DeliverReviewOutcome> {
    const { state, auth, item, privateRoot, persist, onProgress } = params;

    if (item.reviewId) {
      const existing = await this.api.getReview(auth, item.reviewId);

      if (existing.state === "submitted") {
        return { status: "submitted", review: existing, replayed: true };
      }

      if (existing.state === "expired") {
        forgetServerReview(item);
      } else {
        syncUploadedFlagsFromServer(item, existing);
      }
    }

    // Before beginning or submitting a queued review, check whether a newer revision now exists.
    const fresh = await this.api.lookupReviewFileByHash(auth, item.fileSha256);

    if (fresh && fresh.sha256 === item.fileSha256) {
      const localBinding = state.reviewFiles?.[item.fileSha256];

      if (localBinding && fresh.latestRevision > localBinding.latestRevision) {
        localBinding.latestRevision = fresh.latestRevision;
      }

      const confirmedUpTo = item.confirmedLatestRevision ?? item.revision;

      if (fresh.latestRevision > confirmedUpTo) {
        return { status: "stale", latestRevision: fresh.latestRevision };
      }
    }

    if (!item.reviewId) {
      const created = await this.api.createReview(auth, buildCreateReviewBody(item));
      item.reviewId = created.review.id;
      syncUploadedFlagsFromServer(item, created.review);
      await persist();

      if (created.review.state === "submitted") {
        return { status: "submitted", review: created.review, replayed: true };
      }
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

    try {
      const submitted = await this.api.submitReview(auth, reviewId);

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

        const submitted = await this.api.submitReview(auth, reviewId);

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
    }

    // The item leaves the queue only once everything before it is stored: a failure up to here keeps
    // it, and the next flush finds the review already submitted. Also prune any older queued items
    // for the same file and account that this delivered review supersedes.
    const superseded = (params.state.reviewOutbox ?? []).filter(
      (x) =>
        x.clientId !== params.item.clientId &&
        isSameOriginAndDevice(x, params.item) &&
        x.fileSha256 === params.item.fileSha256 &&
        x.state !== "blocked_origin_mismatch" &&
        x.state !== "auth_required" &&
        x.createdAt <= params.item.createdAt,
    );

    await this.removeItems(
      params.state,
      params.privateRoot,
      [params.item, ...superseded],
      params.persist,
    );
  }

  /**
   * Takes items out of the persisted queue, then deletes their copies. In this order a kill in
   * between can only leave unused files, never a dismissed, superseded, or refused review that is
   * sent later.
   */
  private async removeItems(
    state: PersistedState,
    privateRoot: string,
    items: ReviewOutboxItem[],
    persist: () => Promise<void>,
  ): Promise<void> {
    const removeIds = new Set(items.map((x) => x.clientId));
    const before = state.reviewOutbox ?? [];
    state.reviewOutbox = before.filter((x) => !removeIds.has(x.clientId));

    try {
      await persist();
    } catch (err) {
      state.reviewOutbox = before;
      throw err;
    }

    for (const item of items) {
      await deleteReviewOutboxFiles(this.storage, privateRoot, item);
    }
  }

  private async removeItem(
    state: PersistedState,
    privateRoot: string,
    item: ReviewOutboxItem,
    persist: () => Promise<void>,
  ): Promise<void> {
    await this.removeItems(state, privateRoot, [item], persist);
  }

  private async flushUnlocked(
    state: PersistedState,
    privateRoot: string,
    persist: () => Promise<void>,
    opts: { forceAll?: boolean; onProgress?: (progress: ReviewProgress) => void } = {},
  ): Promise<ReviewFlushResult> {
    const result: ReviewFlushResult = {
      sent: [],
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
