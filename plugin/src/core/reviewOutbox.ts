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
  blockedOrigin: ReviewOutboxItem[];
  authRevoked: boolean;
}

export function collectActiveQueuedFingerprints(
  state: PersistedState,
  auth: AuthState,
  fileSha256: string,
): Map<number, string> {
  const out = new Map<number, string>();

  for (const item of state.reviewOutbox ?? []) {
    if (!isSameOriginAndDevice(item, auth) || item.fileSha256 !== fileSha256) {
      continue;
    }

    if (item.state === "blocked_origin_mismatch" || item.state === "auth_required") {
      continue;
    }

    for (const p of item.pages) {
      out.set(p.page, p.fingerprint);
    }
  }

  return out;
}

async function deleteReviewOutboxFiles(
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

  private async deliverSingleReview(params: {
    auth: AuthState;
    item: ReviewOutboxItem;
    privateRoot: string;
    persist: () => Promise<void>;
    onProgress?: (progress: ReviewProgress) => void;
  }): Promise<{ review: Review; replayed: boolean }> {
    const { auth, item, privateRoot, persist, onProgress } = params;

    if (item.reviewId) {
      const existing = await this.api.getReview(auth, item.reviewId);

      if (existing.state === "submitted") {
        return { review: existing, replayed: true };
      }

      if (existing.state === "expired") {
        item.reviewId = null;

        for (const p of item.pages) {
          p.uploaded = false;
        }
      } else {
        syncUploadedFlagsFromServer(item, existing);
      }
    }

    if (!item.reviewId) {
      const created = await this.api.createReview(auth, buildCreateReviewBody(item));
      item.reviewId = created.review.id;
      syncUploadedFlagsFromServer(item, created.review);
      await persist();

      if (created.review.state === "submitted") {
        return { review: created.review, replayed: true };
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
      return { review: uploadOutcome.alreadySubmittedReview, replayed: true };
    }

    try {
      const submitted = await this.api.submitReview(auth, reviewId);

      return { review: submitted.review, replayed: submitted.replayed };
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
          return { review: retryUpload.alreadySubmittedReview, replayed: true };
        }

        const submitted = await this.api.submitReview(auth, reviewId);

        return { review: submitted.review, replayed: submitted.replayed };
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
    const queue = params.state.reviewOutbox ?? [];
    const liveIdx = queue.findIndex((x) => x.clientId === params.item.clientId);

    if (liveIdx !== -1) {
      queue.splice(liveIdx, 1);
      params.state.reviewOutbox = queue;
    }

    const sameAccountNow =
      params.state.auth !== null && isSameOriginAndDevice(params.item, params.state.auth);

    if (sameAccountNow) {
      const fpRel =
        params.state.reviewFiles?.[params.item.fileSha256]?.fingerprintsRelPath ??
        reviewFingerprintsRelPath(params.item.fileSha256);

      const existingFps = await readReviewFingerprints(this.storage, params.privateRoot, fpRel);

      for (const p of params.item.pages) {
        existingFps[String(p.page)] = p.fingerprint;
      }

      await writeReviewFingerprints(this.storage, params.privateRoot, fpRel, existingFps);

      for (const prompt of params.review.prompts) {
        params.state.activePrompts[prompt.id] = prompt;
      }
    }

    await deleteReviewOutboxFiles(this.storage, params.privateRoot, params.item);
    await params.persist();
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

      if (!opts.forceAll && item.nextRetryAt > currentTime) {
        continue;
      }

      item.state = "sending";

      try {
        const delivered = await this.deliverSingleReview({
          auth,
          item,
          privateRoot,
          persist,
          onProgress: opts.onProgress,
        });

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

        if (apiErr.isRetryable) {
          item.attempts += 1;
          item.state = "pending";
          item.nextRetryAt = currentTime + computeBackoffMs(item.attempts);
          result.deferred.push({ item, error: apiErr });
          await persist();
          dirty = false;
          continue;
        }

        const liveQueue = state.reviewOutbox ?? [];
        const liveIdx = liveQueue.findIndex((x) => x.clientId === clientId);

        if (liveIdx !== -1) {
          liveQueue.splice(liveIdx, 1);
          state.reviewOutbox = liveQueue;
        }

        await deleteReviewOutboxFiles(this.storage, privateRoot, item);
        await persist();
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
    const queue = state.reviewOutbox ?? [];
    const idx = queue.findIndex((x) => x.clientId === clientId);

    if (idx === -1) {
      return false;
    }

    const removedList = queue.splice(idx, 1);
    state.reviewOutbox = queue;
    const removed = removedList[0];

    if (removed) {
      await deleteReviewOutboxFiles(this.storage, privateRoot, removed);
    }

    await persist();

    return true;
  }
}
