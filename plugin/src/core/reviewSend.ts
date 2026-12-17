import type {
  ActiveReviewFile,
  AuthState,
  FileKind,
  NativeStorageBridge,
  PersistedState,
  Review,
  ReviewActionResult,
  ReviewFileBinding,
  ReviewNotice,
  ReviewOutboxItem,
  ReviewOutcome,
  ReviewProgress,
  ReviewPrompt,
  ReviewPromptReason,
  ReviewUnreadableDetail,
  SupernoteHostBridge,
} from "./types";
import type { ManualApiClient, ManualApiError } from "./apiClient";
import { generateClientId, normalizeDevicePath } from "./crypto";
import { getErrorMessage } from "./errors";
import { isSameOriginAndDevice } from "./origin";
import {
  captureReviewPagesToOutbox,
  cleanupReviewFiles,
  scanReviewPages,
  type ReviewScanResult,
  type ScannedReviewPage,
} from "./reviewCapture";
import { identifyOpenReviewPdf, readReviewFingerprints } from "./reviewFile";
import {
  collectActiveQueuedFingerprints,
  collectReplaceableQueuedPages,
  deleteReviewOutboxFiles,
  isReplaceableQueuedReview,
  type ReviewFlushResult,
  type ReviewOutboxManager,
} from "./reviewOutbox";

type BannerKind = "info" | "warn" | "error" | "ok";

const NOT_PAIRED = "Pair Nomad with an HTTPS Manual server in Settings first.";

const REVOKED = "Token revoked: pair Nomad again in Settings, then send again from the PDF.";

/** What the review flow needs from the controller, which owns state, permissions and the queue. */
export interface ReviewSenderDeps {
  host: SupernoteHostBridge;
  storage: NativeStorageBridge;
  api: ManualApiClient;
  outbox: ReviewOutboxManager;
  now: () => number;
  getState: () => PersistedState;
  getPrivateRoot: () => string;
  persist: () => Promise<void>;
  emit: () => void;
  setBusy: (busy: boolean) => void;
  showBanner: (kind: BannerKind, text: string) => void;
  hasReviewPermissions: () => Promise<boolean>;
  refreshOpenFile: () => Promise<{ filePath: string; page: number; fileKind: FileKind } | null>;
  knownLatestRevision: (documentId: string) => number;
  setReviewFile: (file: ActiveReviewFile) => void;
  onReviewSent: (review: Review) => void;
}

/** The exact file, hash, pages and pairing that one gesture is about. */
interface ReviewTarget {
  filePath: string;
  initialPage: number;
  fileSha256: string;
  binding: ReviewFileBinding;
}

interface LivePendingConfirmation extends ReviewTarget {
  kind: "live";
  origin: string;
  deviceId: string;
  latestRevision: number;
  readyPages: Array<{ page: number; fingerprint: string }>;
  unreadablePages: ReviewUnreadableDetail[];
}

interface QueuedPendingConfirmation {
  kind: "queued";
  clientId: string;
  origin: string;
  deviceId: string;
  latestRevision: number;
}

type PendingConfirmation = LivePendingConfirmation | QueuedPendingConfirmation;

type ReviewScan = Extract<ReviewScanResult, { status: "ok" }>;

interface OutcomeExtras extends Pick<ReviewActionResult, "review" | "outboxItem"> {
  banner: BannerKind;
  pages?: number[];
  skippedPages?: number[];
  unreadablePages?: number[];
}

function sameReadyPages(a: LivePendingConfirmation["readyPages"], b: ScannedReviewPage[]): boolean {
  return (
    a.length === b.length &&
    a.every((p, i) => p.page === b[i]?.page && p.fingerprint === b[i]?.fingerprint)
  );
}

function sameUnreadablePages(a: ReviewUnreadableDetail[], b: ReviewUnreadableDetail[]): boolean {
  return (
    a.length === b.length && a.every((p, i) => p.page === b[i]?.page && p.reason === b[i]?.reason)
  );
}

function confirmationMessage(prompt: ReviewPrompt): string {
  const unreadable = prompt.unreadablePages.length;
  const marked = `${unreadable} marked ${unreadable === 1 ? "page" : "pages"}`;
  const ready = prompt.readyPages.length;

  if (ready === 0) {
    return `${marked} cannot be read reliably, and no other page is ready to send. Select your notes with Lasso and tap Send.`;
  }

  const stale = prompt.reason.includes("stale_revision")
    ? `A newer revision (v${prompt.latestRevision}) exists; this review is about v${prompt.revision}. `
    : "";

  const left = unreadable > 0 ? `${marked} cannot be read and would be left out. ` : "";

  return `${stale}${left}Confirm to send ${ready} ${ready === 1 ? "page" : "pages"}.`;
}

/**
 * The "Send review" gesture: identify the open PDF, scan its pages, ask when something is uncertain,
 * capture, queue, send. The controller runs it inside its own serialization.
 */
export class ReviewSender {
  progress: ReviewProgress | null = null;
  prompt: ReviewPrompt | null = null;
  notice: ReviewNotice | null = null;
  private pending: PendingConfirmation | null = null;
  private dismissedQueuedPrompts = new Set<string>();
  private queuedPromptShownOrder = new Map<string, number>();
  private queuedPromptSeq = 0;
  private queuedNoticeClientId: string | null = null;
  private running = false;

  constructor(private readonly deps: ReviewSenderDeps) {}

  hasOpenPrompt(): boolean {
    return this.prompt !== null;
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * A background poll may surface a held review's confirmation only when no send is running,
   * no confirmation is open, and no undismissed result is on screen (other than a waiting
   * queued_offline status for a review that just transitioned to held in this poll).
   */
  canPollPromptHeldReview(newlyHeldItems: ReviewOutboxItem[]): boolean {
    if (this.running || this.prompt !== null) {
      return false;
    }

    if (this.notice === null) {
      return true;
    }

    if (
      this.notice.outcome === "queued_offline" &&
      this.queuedNoticeClientId !== null &&
      newlyHeldItems.some((item) => item.clientId === this.queuedNoticeClientId)
    ) {
      return true;
    }

    return false;
  }

  /** The file a confirmation is waiting for, which must not be evicted meanwhile. */
  get pendingFileSha256(): string | null {
    return this.pending?.kind === "live" ? this.pending.fileSha256 : null;
  }

  /** Another pairing, or none: nothing on screen may refer to the old one. */
  reset(): void {
    this.progress = null;
    this.prompt = null;
    this.notice = null;
    this.pending = null;
    this.dismissedQueuedPrompts.clear();
    this.queuedPromptShownOrder.clear();
    this.queuedPromptSeq = 0;
    this.queuedNoticeClientId = null;
  }

  clearNotice(): void {
    this.notice = null;
    this.queuedNoticeClientId = null;
  }

  clearQueuedPrompt(clientId: string): void {
    this.dismissedQueuedPrompts.delete(clientId);
    this.queuedPromptShownOrder.delete(clientId);

    if (this.pending?.kind === "queued" && this.pending.clientId === clientId) {
      this.prompt = null;
      this.pending = null;

      if (this.notice?.outcome === "needs_confirmation") {
        this.notice = null;
      }
    }
  }

  cancel(): string | null {
    let dismissedClientId: string | null = null;

    if (this.pending?.kind === "queued") {
      dismissedClientId = this.pending.clientId;
      this.dismissedQueuedPrompts.add(dismissedClientId);

      const stored = (this.deps.getState().reviewOutbox ?? []).find(
        (x) => x.clientId === dismissedClientId,
      );

      if (stored) {
        stored.stalePromptDismissed = true;
      }
    }

    this.prompt = null;
    this.pending = null;

    if (this.notice?.outcome === "needs_confirmation") {
      this.notice = null;
      this.queuedNoticeClientId = null;
    }

    return dismissedClientId;
  }

  /**
   * Picks the least-recently-shown eligible held review and opens its confirmation, without ever
   * replacing an already-open confirmation.
   */
  promptNextHeldReview(
    heldItems: ReviewOutboxItem[],
    opts: { force?: boolean } = {},
  ): { result: ReviewActionResult; clearedPersistedDismissal: boolean } | null {
    if (this.prompt !== null || heldItems.length === 0) {
      return null;
    }

    const candidates = opts.force
      ? heldItems
      : heldItems.filter(
          (item) => !item.stalePromptDismissed && !this.dismissedQueuedPrompts.has(item.clientId),
        );

    if (candidates.length === 0) {
      return null;
    }

    let chosen = candidates[0];
    let chosenOrder = chosen ? (this.queuedPromptShownOrder.get(chosen.clientId) ?? 0) : 0;

    for (let i = 1; i < candidates.length; i++) {
      const candidate = candidates[i];

      if (!candidate) {
        continue;
      }

      const order = this.queuedPromptShownOrder.get(candidate.clientId) ?? 0;

      if (order < chosenOrder) {
        chosen = candidate;
        chosenOrder = order;
      }
    }

    if (!chosen) {
      return null;
    }

    const wasDismissed = Boolean(chosen.stalePromptDismissed);
    const result = this.promptForQueuedStale(chosen, opts);

    if (!result) {
      return null;
    }

    return {
      result,
      clearedPersistedDismissal: Boolean(opts.force && wasDismissed),
    };
  }

  /** Surfaces the same stale-revision confirmation for a queued review held on reconnect. */
  promptForQueuedStale(
    item: ReviewOutboxItem,
    opts: { force?: boolean } = {},
  ): ReviewActionResult | null {
    if (this.prompt !== null) {
      return null;
    }

    if (opts.force) {
      this.dismissedQueuedPrompts.delete(item.clientId);
      item.stalePromptDismissed = false;
    } else if (item.stalePromptDismissed || this.dismissedQueuedPrompts.has(item.clientId)) {
      return null;
    }

    const latestRevision = item.latestRevision ?? item.revision + 1;

    const prompt: ReviewPrompt = {
      reason: ["stale_revision"],
      title: item.title,
      revision: item.revision,
      latestRevision,
      readyPages: item.pages.map((p) => p.page),
      skippedPages: [],
      unreadablePages: item.unreadable.map((u) => ({
        page: u.page,
        reason: u.reason,
        message: "Page could not be read reliably.",
      })),
    };

    const message = confirmationMessage(prompt);

    this.queuedPromptSeq += 1;
    this.queuedPromptShownOrder.set(item.clientId, this.queuedPromptSeq);
    this.progress = null;
    this.prompt = prompt;
    this.queuedNoticeClientId = null;
    this.notice = { outcome: "needs_confirmation", message, pages: [...prompt.readyPages] };
    this.pending = {
      kind: "queued",
      clientId: item.clientId,
      origin: item.origin,
      deviceId: item.deviceId,
      latestRevision,
    };
    this.deps.showBanner("warn", message);
    this.deps.emit();

    return { outcome: "needs_confirmation", message, pages: [...prompt.readyPages], prompt };
  }

  /** Updates the review notice and banner when a queued review is delivered asynchronously. */
  reportDeliveredQueuedReview(item: ReviewOutboxItem): void {
    const pages = item.pages.map((p) => p.page);
    const message = `Review of v${item.revision} sent (${pages.length} ${pages.length === 1 ? "page" : "pages"}). Ask your agent, “Read my notes and revise the plan.”`;

    this.progress = null;
    this.queuedNoticeClientId = null;
    this.notice = { outcome: "sent", message, pages };

    if (item.unreadable.length > 0) {
      this.notice.unreadablePages = item.unreadable.map((u) => u.page);
    }

    this.deps.showBanner("ok", message);
  }

  /** Surfaces a permanently rejected queued review truthfully while keeping the user's ink. */
  reportDroppedQueuedReview(item: ReviewOutboxItem, error: ManualApiError): void {
    const pages = item.pages.map((p) => p.page);
    const message = `Review rejected (${error.code}): ${error.message}`;

    this.progress = null;
    this.queuedNoticeClientId = null;
    this.notice = { outcome: "error", message, pages };
    this.deps.showBanner("error", message);
  }

  send(
    serialize: (fn: () => Promise<ReviewActionResult>) => Promise<ReviewActionResult>,
  ): Promise<ReviewActionResult> {
    return this.runOnce(serialize, () => this.sendOpenFile());
  }

  confirm(
    serialize: (fn: () => Promise<ReviewActionResult>) => Promise<ReviewActionResult>,
  ): Promise<ReviewActionResult> {
    // Read before the screen is cleared: the tap is about what it showed.
    const pending = this.pending;

    return this.runOnce(serialize, () => this.confirmPending(pending));
  }

  /** One gesture at a time. The old result disappears at the tap, not when the queue gets to it. */
  private async runOnce(
    serialize: (fn: () => Promise<ReviewActionResult>) => Promise<ReviewActionResult>,
    work: () => Promise<ReviewActionResult>,
  ): Promise<ReviewActionResult> {
    if (this.running) {
      return { outcome: "already_queued", message: "A review is already running.", pages: [] };
    }

    this.running = true;
    this.prompt = null;
    this.pending = null;
    this.notice = null;
    this.showProgress("checking", 0, 0);

    try {
      return await serialize(async () => {
        this.deps.setBusy(true);
        this.prompt = null;
        this.pending = null;
        this.notice = null;
        this.showProgress("checking", 0, 0);

        try {
          return await work();
        } finally {
          this.deps.setBusy(false);
        }
      });
    } catch (err) {
      return this.finish("error", getErrorMessage(err, "Could not finish the review."), {
        banner: "error",
      });
    } finally {
      this.running = false;
      this.progress = null;
      this.deps.emit();
    }
  }

  private showProgress(step: ReviewProgress["step"], done: number, total: number): void {
    this.progress = { step, done, total };
    this.deps.emit();
  }

  private finish(
    outcome: ReviewOutcome,
    message: string,
    extras: OutcomeExtras,
  ): ReviewActionResult {
    const { banner, skippedPages, unreadablePages, ...result } = extras;
    const pages = extras.pages?.slice() ?? [];

    this.progress = null;
    this.queuedNoticeClientId =
      outcome === "queued_offline" && extras.outboxItem ? extras.outboxItem.clientId : null;
    this.notice = { outcome, message, pages };

    if (skippedPages) {
      this.notice.skippedPages = [...skippedPages];
    }

    if (unreadablePages?.length) {
      this.notice.unreadablePages = unreadablePages;
    }

    this.deps.showBanner(banner, message);

    return { ...result, outcome, message, pages };
  }

  private async checkAccess(): Promise<{ auth: AuthState } | { refused: ReviewActionResult }> {
    const auth = this.deps.getState().auth;

    if (!auth || auth.revoked) {
      return {
        refused: this.finish("auth_required", auth ? REVOKED : NOT_PAIRED, {
          banner: auth ? "error" : "warn",
        }),
      };
    }

    if (!(await this.deps.hasReviewPermissions())) {
      return {
        refused: this.finish(
          "permission_denied",
          "FILE:READ and INTERNET permissions are required to send a review.",
          { banner: "error" },
        ),
      };
    }

    return { auth };
  }

  private async sendOpenFile(): Promise<ReviewActionResult> {
    const access = await this.checkAccess();

    if ("refused" in access) {
      return access.refused;
    }

    const { auth } = access;
    const open = await this.deps.refreshOpenFile();

    if (!open || open.fileKind !== "DOC") {
      return this.finish(
        "not_a_plan",
        open
          ? "Send review works on plan PDFs. On notebooks, use Send for a page or Lasso › Send for a selection."
          : "Open a plan PDF before tapping Send review.",
        { banner: "warn" },
      );
    }

    const identity = await identifyOpenReviewPdf({
      auth,
      filePath: open.filePath,
      storage: this.deps.storage,
      api: this.deps.api,
      state: this.deps.getState(),
      privateRoot: this.deps.getPrivateRoot(),
      persist: this.deps.persist,
      now: this.deps.now,
      allowServerLookup: true,
      refreshLatestFromServer: true,
    });

    if (identity.status !== "identified") {
      const serious = identity.status === "auth_required" || identity.status === "error";

      return this.finish(identity.status, identity.message, { banner: serious ? "error" : "warn" });
    }

    const { binding, sha256 } = identity;

    const latestRevision = Math.max(
      binding.latestRevision,
      this.deps.knownLatestRevision(binding.documentId),
    );

    this.deps.setReviewFile({
      path: open.filePath,
      title: binding.title,
      documentId: binding.documentId,
      revision: binding.revision,
      latestRevision,
      pageCount: binding.pageCount,
    });

    const target: ReviewTarget = {
      filePath: open.filePath,
      initialPage: open.page,
      fileSha256: sha256,
      binding,
    };

    const reconciled = await this.deps.outbox.reconcileSubmitAttempted(
      this.deps.getState(),
      auth,
      sha256,
      this.deps.getPrivateRoot(),
      this.deps.persist,
    );

    for (const review of reconciled.reconciled) {
      this.deps.onReviewSent(review);
    }

    if (reconciled.authRevoked) {
      return this.finish("auth_required", REVOKED, { banner: "error" });
    }

    const scan = await this.scan(auth, target);

    if (scan.status === "file_changed") {
      return this.finish("file_changed", scan.message, { banner: "warn" });
    }

    const reason: ReviewPromptReason[] = [];

    if (scan.readyPages.length > 0 && latestRevision > binding.revision) {
      reason.push("stale_revision");
    }

    if (scan.unreadablePages.length > 0) {
      reason.push("unreadable_pages");
    }

    if (reason.length > 0) {
      return this.ask(auth, target, scan, reason, latestRevision);
    }

    if (scan.readyPages.length === 0) {
      return this.reportNothingNew(target, scan, reconciled.reconciled);
    }

    return this.captureAndSend(auth, target, scan);
  }

  private async confirmPending(pending: PendingConfirmation | null): Promise<ReviewActionResult> {
    if (!pending) {
      return this.finish("error", "No review is waiting for confirmation.", { banner: "warn" });
    }

    const access = await this.checkAccess();

    if ("refused" in access) {
      return access.refused;
    }

    const { auth } = access;
    const startOver = "Nothing was sent. Tap Send review again to start over.";

    if (!isSameOriginAndDevice(pending, auth)) {
      return this.finish("error", `This device was paired again. ${startOver}`, { banner: "warn" });
    }

    if (pending.kind === "queued") {
      return this.confirmQueuedStale(pending);
    }

    const pathResp = await this.deps.host.getCurrentFilePath().catch(() => null);
    const pageResp = await this.deps.host.getCurrentPageNum().catch(() => null);

    if (
      !pathResp?.success ||
      !pathResp.result ||
      normalizeDevicePath(pathResp.result) !== pending.filePath ||
      !pageResp?.success ||
      pageResp.result !== pending.initialPage
    ) {
      return this.finish("file_changed", `The open file or page changed. ${startOver}`, {
        banner: "warn",
      });
    }

    const hashed = await this.deps.storage.sha256File(pending.filePath).catch(() => null);

    if (hashed?.sha256 !== pending.fileSha256) {
      return this.finish("file_changed", `The PDF changed. ${startOver}`, { banner: "warn" });
    }

    const scan = await this.scan(auth, pending);

    if (scan.status === "file_changed") {
      return this.finish("file_changed", scan.message, { banner: "warn" });
    }

    if (
      !sameReadyPages(pending.readyPages, scan.readyPages) ||
      !sameUnreadablePages(pending.unreadablePages, scan.unreadablePages)
    ) {
      return this.finish("file_changed", `The annotated pages changed. ${startOver}`, {
        banner: "warn",
      });
    }

    if (scan.readyPages.length === 0) {
      return this.finish("nothing_to_send", "No page of this plan is ready to send.", {
        banner: "info",
        skippedPages: scan.skippedPages,
      });
    }

    return this.captureAndSend(auth, pending, scan, pending.latestRevision);
  }

  private async confirmQueuedStale(
    pending: QueuedPendingConfirmation,
  ): Promise<ReviewActionResult> {
    const state = this.deps.getState();
    const item = (state.reviewOutbox ?? []).find((x) => x.clientId === pending.clientId);

    if (!item) {
      return this.finish("error", "This queued review is no longer in Outbox.", { banner: "warn" });
    }

    item.confirmedLatestRevision = Math.max(
      item.confirmedLatestRevision ?? item.revision,
      pending.latestRevision,
    );
    item.state = "pending";
    item.nextRetryAt = this.deps.now();
    delete item.lastError;
    this.dismissedQueuedPrompts.delete(item.clientId);
    await this.deps.persist();

    const pages = item.pages.map((p) => p.page);
    this.showProgress("sending", 0, pages.length);
    const flush = await this.flush();
    const delivered = flush.sent.find((s) => s.item.clientId === item.clientId);

    if (delivered) {
      return this.finish(
        "sent",
        `Review of v${item.revision} sent (${pages.length} ${pages.length === 1 ? "page" : "pages"}). Ask your agent, “Read my notes and revise the plan.”`,
        {
          banner: "ok",
          pages,
          unreadablePages: item.unreadable.map((u) => u.page),
          review: delivered.review,
        },
      );
    }

    const heldAgain = flush.needsConfirmation.find((h) => h.clientId === item.clientId);

    if (heldAgain) {
      return (
        this.promptForQueuedStale(heldAgain, { force: true }) ??
        this.finish("needs_confirmation", "A newer revision is available.", {
          banner: "warn",
          pages,
        })
      );
    }

    if (flush.authRevoked) {
      return this.finish("auth_required", REVOKED, { banner: "error", pages, outboxItem: item });
    }

    const refused = flush.dropped.find((d) => d.item.clientId === item.clientId);

    if (refused) {
      return this.finish(
        "error",
        `Review rejected (${refused.error.code}): ${refused.error.message}`,
        { banner: "error", pages },
      );
    }

    return this.finish(
      "queued_offline",
      "Server unreachable: the review is saved on this device and will retry automatically.",
      { banner: "warn", pages, outboxItem: item },
    );
  }

  private async scan(auth: AuthState, target: ReviewTarget): Promise<ReviewScanResult> {
    const sentFingerprints = await readReviewFingerprints(
      this.deps.storage,
      this.deps.getPrivateRoot(),
      target.binding.fingerprintsRelPath,
    );

    return scanReviewPages({
      host: this.deps.host,
      filePath: target.filePath,
      initialPage: target.initialPage,
      pageCount: target.binding.pageCount,
      sentFingerprints,
      queuedFingerprints: collectActiveQueuedFingerprints(
        this.deps.getState(),
        auth,
        target.fileSha256,
        target.filePath,
      ),
      replaceableQueuedPages: collectReplaceableQueuedPages(
        this.deps.getState(),
        auth,
        target.fileSha256,
        target.filePath,
      ),
      onProgress: (done, total) => this.showProgress("checking", done, total),
    });
  }

  private ask(
    auth: AuthState,
    target: ReviewTarget,
    scan: ReviewScan,
    reason: ReviewPromptReason[],
    latestRevision: number,
  ): ReviewActionResult {
    const prompt: ReviewPrompt = {
      reason,
      title: target.binding.title,
      revision: target.binding.revision,
      latestRevision,
      readyPages: scan.readyPages.map((p) => p.page),
      skippedPages: scan.skippedPages,
      unreadablePages: scan.unreadablePages,
    };

    const message = confirmationMessage(prompt);

    this.progress = null;
    this.prompt = prompt;
    this.notice = { outcome: "needs_confirmation", message, pages: [...prompt.readyPages] };
    this.pending = {
      kind: "live",
      ...target,
      origin: auth.origin,
      deviceId: auth.deviceId,
      latestRevision,
      readyPages: scan.readyPages.map((p) => ({ page: p.page, fingerprint: p.fingerprint })),
      unreadablePages: scan.unreadablePages,
    };
    this.deps.emit();

    return { outcome: "needs_confirmation", message, pages: [...prompt.readyPages], prompt };
  }

  private async flush(): Promise<ReviewFlushResult> {
    const flush = await this.deps.outbox.flush(
      this.deps.getState(),
      this.deps.getPrivateRoot(),
      this.deps.persist,
      {
        forceAll: true,
        onProgress: ({ step, done, total }) => this.showProgress(step, done, total),
      },
    );

    for (const sent of flush.sent) {
      this.deps.onReviewSent(sent.review);
    }

    return flush;
  }

  /** Every visible page was already sent or is still queued, or there is no ink at all. */
  private async reportNothingNew(
    target: ReviewTarget,
    scan: ReviewScan,
    reconciledReviews: Review[] = [],
  ): Promise<ReviewActionResult> {
    const { fileSha256 } = target;
    const normalizedPath = normalizeDevicePath(target.filePath);
    const { skippedPages } = scan;

    if (scan.alreadyQueuedPages.length > 0) {
      const pages = scan.alreadyQueuedPages;
      this.showProgress("sending", 0, pages.length);
      const flush = await this.flush();

      if (flush.authRevoked) {
        return this.finish("auth_required", REVOKED, { banner: "error", pages });
      }

      const held =
        flush.needsConfirmation.find(
          (h) =>
            h.fileSha256 === fileSha256 &&
            h.sourcePath !== undefined &&
            normalizeDevicePath(h.sourcePath) === normalizedPath,
        ) ?? flush.needsConfirmation.find((h) => h.fileSha256 === fileSha256);

      if (held) {
        const prompted = this.promptForQueuedStale(held, { force: true });

        if (prompted) {
          return prompted;
        }
      }

      const refused = flush.dropped.find((d) => d.item.fileSha256 === fileSha256);

      if (refused) {
        return this.finish("error", `Review rejected (${refused.error.code}).`, {
          banner: "error",
          pages,
        });
      }

      if (flush.deferred.some((d) => d.item.fileSha256 === fileSha256)) {
        return this.finish(
          "already_queued",
          "These pages are already queued. Manual keeps retrying until they are delivered.",
          { banner: "info", pages, skippedPages },
        );
      }

      const sentEntry = flush.sent.filter((s) => s.item.fileSha256 === fileSha256).pop();

      return this.finish(
        "sent",
        "Your queued review was delivered. Ask your agent, “Read my notes and revise the plan.”",
        {
          banner: "ok",
          pages,
          skippedPages,
          unreadablePages: sentEntry?.item.unreadable.map((u) => u.page),
          review: sentEntry?.review,
        },
      );
    }

    if (reconciledReviews.length > 0) {
      const lastReconciled = reconciledReviews[reconciledReviews.length - 1];

      return this.finish(
        "sent",
        "Your queued review was delivered. Ask your agent, “Read my notes and revise the plan.”",
        {
          banner: "ok",
          pages: lastReconciled ? [...lastReconciled.expected] : scan.alreadySentPages,
          skippedPages,
          unreadablePages: lastReconciled?.unreadable.map((u) => u.page),
          review: lastReconciled,
        },
      );
    }

    if (scan.alreadySentPages.length > 0) {
      return this.finish("already_sent", "All annotated pages of this plan were already sent.", {
        banner: "info",
        pages: scan.alreadySentPages,
        skippedPages,
      });
    }

    return this.finish(
      "nothing_to_send",
      skippedPages.length > 0
        ? "No visible strokes left to send."
        : "No handwritten notes found on this plan.",
      { banner: "info", skippedPages },
    );
  }

  private async captureAndSend(
    auth: AuthState,
    target: ReviewTarget,
    scan: ReviewScan,
    confirmedLatestRevision?: number,
  ): Promise<ReviewActionResult> {
    const { binding, fileSha256 } = target;
    const { skippedPages } = scan;
    const clientId = generateClientId();

    this.showProgress("capturing", 0, scan.readyPages.length);

    const capture = await captureReviewPagesToOutbox({
      host: this.deps.host,
      storage: this.deps.storage,
      privateRoot: this.deps.getPrivateRoot(),
      filePath: target.filePath,
      initialPage: target.initialPage,
      expectedSha256: fileSha256,
      reviewClientId: clientId,
      readyPages: scan.readyPages,
      onProgress: (done, total) => this.showProgress("capturing", done, total),
    });

    if (!capture.ok) {
      return this.finish(capture.outcome, capture.message, {
        banner: capture.outcome === "file_changed" ? "warn" : "error",
      });
    }

    this.showProgress("saving", 0, 1);

    const outboxItem: ReviewOutboxItem = {
      clientId,
      reviewId: null,
      origin: auth.origin,
      deviceId: auth.deviceId,
      documentId: binding.documentId,
      title: binding.title,
      revision: binding.revision,
      fileSha256,
      sourcePath: normalizeDevicePath(target.filePath),
      submitAttempted: false,
      pageCount: binding.pageCount,
      pages: capture.pages,
      unreadable: scan.unreadablePages.map(({ page, reason }) => ({ page, reason })),
      createdAt: new Date(this.deps.now()).toISOString(),
      attempts: 0,
      nextRetryAt: this.deps.now(),
      state: "pending",
    };

    if (confirmedLatestRevision !== undefined) {
      outboxItem.confirmedLatestRevision = confirmedLatestRevision;
    }

    // Durable before any network call: from here on a kill only delays the review.
    // Replace only unsubmitted queued reviews captured from the exact same path and file hash.
    const state = this.deps.getState();
    const before = state.reviewOutbox ?? [];

    const superseded = before.filter((x) =>
      isReplaceableQueuedReview(x, auth, fileSha256, target.filePath),
    );

    const remaining = before.filter((x) => !superseded.includes(x));
    state.reviewOutbox = [...remaining, outboxItem];

    try {
      await this.deps.persist();
    } catch (err) {
      state.reviewOutbox = before;
      await cleanupReviewFiles(
        this.deps.storage,
        this.deps.getPrivateRoot(),
        capture.createdRelPaths,
      );
      throw err;
    }

    for (const oldItem of superseded) {
      await deleteReviewOutboxFiles(this.deps.storage, this.deps.getPrivateRoot(), oldItem);
    }

    const pages = capture.pages.map((p) => p.page);
    this.showProgress("sending", 0, pages.length);
    const flush = await this.flush();
    const delivered = flush.sent.find((s) => s.item.clientId === clientId);

    if (delivered) {
      return this.finish(
        "sent",
        `Review of v${binding.revision} sent (${pages.length} ${pages.length === 1 ? "page" : "pages"}). Ask your agent, “Read my notes and revise the plan.”`,
        {
          banner: "ok",
          pages,
          skippedPages,
          unreadablePages: scan.unreadablePages.map(({ page }) => page),
          review: delivered.review,
        },
      );
    }

    if (flush.authRevoked) {
      return this.finish("auth_required", REVOKED, { banner: "error", pages, outboxItem });
    }

    const refused = flush.dropped.find((d) => d.item.clientId === clientId);

    if (refused) {
      return this.finish(
        "error",
        `Review rejected (${refused.error.code}): ${refused.error.message}`,
        { banner: "error", pages },
      );
    }

    const held = flush.needsConfirmation.find((h) => h.clientId === clientId);

    if (held) {
      const prompted = this.promptForQueuedStale(held, { force: true });

      if (prompted) {
        return prompted;
      }
    }

    return this.finish(
      "queued_offline",
      "Server unreachable: the review is saved on this device and will retry automatically.",
      { banner: "warn", pages, skippedPages, outboxItem },
    );
  }
}
