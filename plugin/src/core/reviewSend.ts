import type {
  ActiveReviewFile,
  AuthState,
  FileKind,
  HeldReviewDetail,
  NativeStorageBridge,
  PersistedState,
  RefusedReviewDetail,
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
import {
  identifyOpenReviewPdf,
  readReviewFingerprints,
  reviewFingerprintsRelPath,
} from "./reviewFile";
import {
  assignReviewSequences,
  collectActiveQueuedFingerprints,
  collectNonReplaceableDraftPagesWithNoInk,
  collectReplaceableQueuedPages,
  collectReviewOutboxFileRelPaths,
  deletePendingPrivateFiles,
  isReplaceableQueuedReview,
  queuePendingPrivateDeletes,
  reconcileReplaceableDraftsWithNoInk,
  type NonReplaceableErasedPages,
  type ReviewFlushResult,
  type ReviewOutboxManager,
} from "./reviewOutbox";

type BannerKind = "info" | "warn" | "error" | "ok";

const NOT_PAIRED = "Open Plugins > Manual and pair this device first.";

export const REVOKED_REVIEW_MESSAGE =
  "Token revoked: pair Nomad again in Manual, then send again from the PDF.";

const QUEUED_OFFLINE_MESSAGE =
  "Delivery unconfirmed: this review is saved on this device and Manual will retry while it is open. Removing it from Outbox stops the retries, but can't recall pages that may already have been sent.";

/** Server limit on pages (and unreadable entries) per whole-plan review (src/protocol/device.ts:92). */
export const MAX_REVIEW_PAGES = 200;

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

function localReviewTitle(path: string): string {
  const name = path.split("/").pop() || "Document.pdf";
  let title = "";

  // The API counts UTF-16 units. Append whole code points within that limit.
  for (const char of name) {
    if (title.length + char.length > 200) break;
    title += char;
  }

  return title;
}

/** The exact file, hash, pages and pairing that one gesture is about. */
interface ReviewTarget {
  filePath: string;
  initialPage: number;
  fileSha256: string;
  binding: Pick<
    ReviewFileBinding,
    | "title"
    | "documentId"
    | "revision"
    | "latestRevision"
    | "kind"
    | "supportsErasures"
    | "fingerprintsRelPath"
  > & {
    pageCount: number;
    source?: "local";
  };
}

interface LivePendingConfirmation extends ReviewTarget {
  kind: "live";
  origin: string;
  deviceId: string;
  latestRevision: number;
  clearedPages: number[];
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
  title?: string;
  revision?: number;
  pages?: number[];
  skippedPages?: number[];
  unreadablePages?: number[];
  held?: HeldReviewDetail[];
}

function formatRefusalMessage(error: ManualApiError): string {
  const detail = error.message.trim();

  if (!detail || detail === error.code || /^HTTP error \d+$/i.test(detail)) {
    return "Not sent: the server refused this review. Reopen Manual and send again.";
  }

  return `Not sent: ${detail}`;
}

function formatPagesPhrase(pages: number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);

  if (sorted.length === 1 && sorted[0] !== undefined) {
    return `page ${sorted[0] + 1}`;
  }

  return `pages ${sorted.map((p) => p + 1).join(", ")}`;
}

export function toRefusedReviewDetail(
  item: ReviewOutboxItem,
  error: ManualApiError,
): RefusedReviewDetail {
  return {
    title: item.title,
    revision: item.revision,
    pages: item.pages.map((p) => p.page),
    message: formatRefusalMessage(error),
  };
}

export function toHeldReviewDetail(item: ReviewOutboxItem): HeldReviewDetail {
  const latestRevision = item.latestRevision ?? item.revision + 1;

  return {
    clientId: item.clientId,
    title: item.title,
    revision: item.revision,
    latestRevision,
    pages: item.pages.map((p) => p.page),
    message: `A newer version (v${latestRevision}) exists; this review is about v${item.revision}.`,
  };
}

function cloneRefusals(refused: RefusedReviewDetail[]): RefusedReviewDetail[] {
  return refused.map((r) => ({ ...r, pages: [...r.pages] }));
}

function cloneHeld(held: HeldReviewDetail[]): HeldReviewDetail[] {
  return held.map((h) => ({ ...h, pages: [...h.pages] }));
}

function formatRefusalsBanner(refused: RefusedReviewDetail[]): string {
  if (refused.length === 1 && refused[0]) {
    const only = refused[0];

    return `${only.title} v${only.revision}: ${only.message}`;
  }

  const summary = refused.map((r) => `${r.title} v${r.revision}`).join(", ");

  return `${refused.length} reviews rejected: ${summary}.`;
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
  const ready = prompt.readyPages.length + (prompt.clearedPages?.length ?? 0);

  if (ready === 0) {
    return `${marked} cannot be read reliably, and no other page is ready to send. Select your notes with Lasso and tap Send.`;
  }

  const stale = prompt.reason.includes("stale_revision")
    ? `A newer version (v${prompt.latestRevision}) exists; this review is about v${prompt.revision}. `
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
  refusals: RefusedReviewDetail[] = [];
  private pending: PendingConfirmation | null = null;
  private dismissedQueuedPrompts = new Set<string>();
  private queuedPromptShownOrder = new Map<string, number>();
  private queuedPromptSeq = 0;
  private running = false;
  private returnWhenSaved = false;
  private sendingPages?: number[];
  private clearingPages?: number[];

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

    const { outcome, clientId } = this.notice;

    return (
      outcome === "queued_offline" && newlyHeldItems.some((item) => item.clientId === clientId)
    );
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
    this.refusals = [];
    this.pending = null;
    this.dismissedQueuedPrompts.clear();
    this.queuedPromptShownOrder.clear();
    this.queuedPromptSeq = 0;
  }

  pauseDelivery(): void {
    if (this.notice?.outcome === "saved") {
      this.notice = { ...this.notice, outcome: "queued_offline", message: "Queued on this device" };
    }
  }

  clearNotice(): void {
    const wasStandaloneError = this.notice?.outcome === "error" && this.prompt === null;
    this.notice = null;

    if (wasStandaloneError) {
      this.refusals = [];
    }
  }

  clearRefusals(): void {
    this.refusals = [];

    if (this.notice) {
      delete this.notice.refused;

      if (this.notice.refusedAfterSave) this.notice.refusedAfterSave = false;
    }
  }

  recordDroppedReviews(
    dropped: Array<{ item: ReviewOutboxItem; error: ManualApiError }>,
  ): RefusedReviewDetail[] {
    if (dropped.length === 0) {
      return [];
    }

    const added = dropped.map(({ item, error }) => toRefusedReviewDetail(item, error));
    this.refusals = [...this.refusals, ...added];

    // The notice also carries older refusals. Only a new drop for its own ID
    // can explain why the saved item disappeared before delivery took over.
    const notice = this.notice;

    if (
      notice?.refusedAfterSave === false &&
      dropped.some(({ item }) => item.clientId === notice.clientId)
    ) {
      notice.refusedAfterSave = true;
    }

    return added;
  }

  /** Attaches every refusal and held item from a flush without replacing an active prompt or receipt. */
  attachFlushMetadata(opts: { held?: HeldReviewDetail[]; hasNewRefusals?: boolean }): void {
    if (this.notice) {
      if (this.refusals.length > 0) {
        this.notice.refused = cloneRefusals(this.refusals);
      }

      if (opts.held) {
        const openClientId = this.pending?.kind === "queued" ? this.pending.clientId : null;

        const filteredHeld = openClientId
          ? opts.held.filter((h) => h.clientId !== openClientId)
          : opts.held;

        if (filteredHeld.length > 0) {
          this.notice.held = cloneHeld(filteredHeld);
        } else {
          delete this.notice.held;
        }
      }
    }

    if (opts.hasNewRefusals && this.refusals.length > 0) {
      this.deps.showBanner("error", formatRefusalsBanner(this.refusals));
    }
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
    }

    return dismissedClientId;
  }

  /**
   * Picks the least-recently-shown eligible held review and opens its confirmation, without ever
   * replacing an already-open confirmation.
   */
  promptNextHeldReview(
    heldItems: ReviewOutboxItem[],
    opts: { force?: boolean; allHeld?: HeldReviewDetail[] } = {},
  ): { result: ReviewActionResult; clearedPersistedDismissal: boolean } | null {
    if (this.running || this.prompt !== null || heldItems.length === 0) {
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

    const allHeld = opts.allHeld ?? heldItems.map((h) => toHeldReviewDetail(h));
    const result = this.promptForQueuedStale(chosen, { force: opts.force, allHeld });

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
    opts: { force?: boolean; allHeld?: HeldReviewDetail[] } = {},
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
      clearedPages: item.cleared?.map((p) => p.page),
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

    const notice: ReviewNotice = {
      outcome: "needs_confirmation",
      title: item.title,
      revision: item.revision,
      message,
      pages: [...prompt.readyPages],
    };

    if (this.refusals.length > 0) {
      notice.refused = cloneRefusals(this.refusals);
    }

    const otherHeld = (opts.allHeld ?? []).filter((h) => h.clientId !== item.clientId);

    if (otherHeld.length > 0) {
      notice.held = cloneHeld(otherHeld);
    }

    this.notice = notice;
    this.pending = {
      kind: "queued",
      clientId: item.clientId,
      origin: item.origin,
      deviceId: item.deviceId,
      latestRevision,
    };

    if (this.refusals.length > 0) {
      this.deps.showBanner("error", formatRefusalsBanner(this.refusals));
    } else {
      this.deps.showBanner("warn", message);
    }

    this.deps.emit();

    return { outcome: "needs_confirmation", message, pages: [...prompt.readyPages], prompt };
  }

  onSending(item: ReviewOutboxItem, previousClientId: string): void {
    if (this.notice?.clientId === previousClientId && previousClientId !== item.clientId) {
      this.notice = {
        ...this.notice,
        clientId: item.clientId,
        clearedPages: item.cleared?.map((p) => p.page),
      };
    }

    this.deps.emit();
  }

  reportNoNewMarks(item: ReviewOutboxItem, held: HeldReviewDetail[]): ReviewActionResult {
    this.clearingPages = undefined;

    return this.finish("nothing_to_send", "No new marks to share.", {
      banner: "info",
      title: item.title,
      revision: item.revision,
      held,
    });
  }

  /** Updates the review notice and banner when a queued review is delivered asynchronously. */
  reportDeliveredQueuedReview(
    item: ReviewOutboxItem,
    opts: { held?: HeldReviewDetail[]; cleared?: Review["cleared"] } = {},
  ): void {
    const pages = item.pages.map((p) => p.page);
    const message = `Review of v${item.revision} sent (${pages.length} ${pages.length === 1 ? "page" : "pages"}). Ask your agent, “Read my notes and revise the plan.”`;

    this.progress = null;

    const notice: ReviewNotice = {
      outcome: "sent",
      clearedPages: opts.cleared?.map((p) => p.page),
      title: item.title,
      revision: item.revision,
      message,
      pages,
    };

    if (item.unreadable.length > 0) {
      notice.unreadablePages = item.unreadable.map((u) => u.page);
    }

    if (this.refusals.length > 0) {
      notice.refused = cloneRefusals(this.refusals);
    }

    if (opts.held && opts.held.length > 0) {
      notice.held = cloneHeld(opts.held);
    }

    this.notice = notice;

    if (this.refusals.length > 0) {
      this.deps.showBanner("error", formatRefusalsBanner(this.refusals));
    } else {
      this.deps.showBanner("ok", message);
    }
  }

  /** Surfaces one or more permanently rejected queued reviews truthfully while keeping the user's ink. */
  reportDroppedQueuedReviews(
    dropped: Array<{ item: ReviewOutboxItem; error: ManualApiError }>,
    opts: { held?: HeldReviewDetail[] } = {},
  ): void {
    const first = dropped[0];

    if (!first) {
      return;
    }

    const pages = first.item.pages.map((p) => p.page);

    const message =
      dropped.length === 1
        ? formatRefusalMessage(first.error)
        : formatRefusalsBanner(this.refusals);

    this.progress = null;

    const notice: ReviewNotice = {
      outcome: "error",
      title: first.item.title,
      revision: first.item.revision,
      message,
      pages,
      refused: cloneRefusals(this.refusals),
    };

    if (opts.held && opts.held.length > 0) {
      notice.held = cloneHeld(opts.held);
    }

    this.notice = notice;
    this.deps.showBanner("error", message);
  }

  send(
    serialize: (fn: () => Promise<ReviewActionResult>) => Promise<ReviewActionResult>,
    returnWhenSaved: boolean,
    expectedPath?: string,
  ): Promise<ReviewActionResult> {
    return this.runOnce(serialize, () => this.sendOpenFile(expectedPath), returnWhenSaved);
  }

  confirm(
    serialize: (fn: () => Promise<ReviewActionResult>) => Promise<ReviewActionResult>,
    returnWhenSaved: boolean,
  ): Promise<ReviewActionResult> {
    // Read before the screen is cleared: the tap is about what it showed.
    const pending = this.pending;

    return this.runOnce(serialize, () => this.confirmPending(pending), returnWhenSaved);
  }

  /** One gesture at a time. The old result disappears at the tap, not when the queue gets to it. */
  private async runOnce(
    serialize: (fn: () => Promise<ReviewActionResult>) => Promise<ReviewActionResult>,
    work: () => Promise<ReviewActionResult>,
    returnWhenSaved: boolean,
  ): Promise<ReviewActionResult> {
    if (this.running || this.notice?.outcome === "saved") {
      return { outcome: "already_queued", message: "A review is already running.", pages: [] };
    }

    this.running = true;
    this.returnWhenSaved = returnWhenSaved;
    this.sendingPages = undefined;
    this.clearingPages = undefined;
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
    this.progress = {
      step,
      done,
      total,
      pages: this.sendingPages,
      clearedPages: this.clearingPages,
    };
    this.deps.emit();
  }

  private finish(
    outcome: ReviewOutcome,
    message: string,
    extras: OutcomeExtras,
  ): ReviewActionResult {
    const { banner, title, revision, skippedPages, unreadablePages, held, ...result } = extras;
    const pages = extras.pages?.slice() ?? [];

    this.progress = null;

    const notice: ReviewNotice = {
      outcome,
      message,
      pages,
      clientId: extras.outboxItem?.clientId,
      clearedPages:
        outcome === "sent"
          ? extras.review?.cleared?.map((p) => p.page)
          : (extras.outboxItem?.cleared?.map((p) => p.page) ?? this.clearingPages),
    };

    if (outcome === "saved") notice.refusedAfterSave = false;

    if (title !== undefined) {
      notice.title = title;
    }

    if (revision !== undefined) {
      notice.revision = revision;
    }

    if (skippedPages) {
      notice.skippedPages = [...skippedPages];
    }

    if (unreadablePages?.length) {
      notice.unreadablePages = unreadablePages;
    }

    if (this.refusals.length > 0) {
      notice.refused = cloneRefusals(this.refusals);
    }

    if (held && held.length > 0) {
      notice.held = cloneHeld(held);
    }

    this.notice = notice;

    if (this.refusals.length > 0 && outcome !== "error") {
      this.deps.showBanner("error", formatRefusalsBanner(this.refusals));
    } else {
      this.deps.showBanner(banner, message);
    }

    return { ...result, outcome, message, pages };
  }

  private async checkAccess(): Promise<{ auth: AuthState } | { refused: ReviewActionResult }> {
    const auth = this.deps.getState().auth;

    if (!auth || auth.revoked) {
      return {
        refused: this.finish("auth_required", auth ? REVOKED_REVIEW_MESSAGE : NOT_PAIRED, {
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

  private async sendOpenFile(expectedPath?: string): Promise<ReviewActionResult> {
    const access = await this.checkAccess();

    if ("refused" in access) {
      return access.refused;
    }

    const { auth } = access;
    const open = await this.deps.refreshOpenFile();

    if (expectedPath && expectedPath !== open?.filePath) {
      return this.finish("file_changed", "The open PDF changed. Nothing was sent.", {
        banner: "warn",
      });
    }

    if (!open || open.fileKind !== "DOC" || !/\.pdf$/i.test(open.filePath)) {
      return this.finish(
        "not_a_plan",
        open
          ? "Open a PDF to send its marked pages. In a notebook, Send review sends the current page."
          : "Open a PDF before tapping Send review.",
        { banner: "warn" },
      );
    }

    const identity = await identifyOpenReviewPdf({
      host: this.deps.host,
      auth,
      filePath: open.filePath,
      storage: this.deps.storage,
      api: this.deps.api,
      state: this.deps.getState(),
      privateRoot: this.deps.getPrivateRoot(),
      persist: this.deps.persist,
      now: this.deps.now,
      allowServerLookup: true,
      localFallback: true,
      // A verified local plan can be captured now. Delivery checks freshness
      // before creating the review and again before submitting it.
      refreshLatestFromServer: !this.returnWhenSaved,
    });

    if (identity.status !== "identified" && identity.status !== "local") {
      const serious = identity.status === "auth_required" || identity.status === "error";

      return this.finish(identity.status, identity.message, { banner: serious ? "error" : "warn" });
    }

    const { sha256 } = identity;
    const total = await this.deps.host.getCurrentTotalPages().catch(() => null);
    const pageCount = total?.result;

    if (
      !total?.success ||
      !pageCount ||
      !Number.isSafeInteger(pageCount) ||
      pageCount < 1 ||
      (identity.status === "identified" &&
        identity.binding.pageCount !== null &&
        identity.binding.pageCount !== pageCount)
    ) {
      return this.finish("file_changed", "Could not verify the PDF page count. Nothing was sent.", {
        banner: "warn",
      });
    }

    // Local targets exist only for this gesture. Never register one as a Manual download.
    const binding: ReviewTarget["binding"] =
      identity.status === "local"
        ? {
            kind: "pdf",
            source: "local",
            title: localReviewTitle(open.filePath),
            documentId: "",
            revision: 0,
            latestRevision: 0,
            pageCount,
            fingerprintsRelPath: reviewFingerprintsRelPath(auth, "local_" + sha256),
          }
        : { ...identity.binding, pageCount };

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

    const reconciled =
      binding.source === "local" || this.returnWhenSaved
        ? { reconciled: [], authRevoked: false }
        : await this.deps.outbox.reconcileSubmitAttempted(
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
      return this.finish("auth_required", REVOKED_REVIEW_MESSAGE, { banner: "error" });
    }

    const scan = await this.scan(auth, target);

    if (scan.status === "file_changed") {
      return this.finish("file_changed", scan.message, { banner: "warn" });
    }

    const noInkSet = new Set(scan.conclusivelyNoInkPages);

    const overLimit = this.checkPageLimit(target, scan);

    if (overLimit) {
      await this.reconcileReplaceableDrafts(auth, target, noInkSet);

      return overLimit;
    }

    const reason: ReviewPromptReason[] = [];

    if (binding.source === "local" && (scan.readyPages.length || scan.unreadablePages.length)) {
      reason.push("local");
    }

    if ((scan.readyPages.length || scan.clearedPages.length) && latestRevision > binding.revision) {
      reason.push("stale_revision");
    }

    if (scan.unreadablePages.length > 0) {
      reason.push("unreadable_pages");
    }

    if (reason.length > 0) {
      await this.reconcileReplaceableDrafts(auth, target, noInkSet);

      return this.ask(auth, target, scan, reason, latestRevision);
    }

    if (scan.readyPages.length === 0 && !scan.clearedPages.length) {
      const reconciledDrafts = await this.reconcileReplaceableDrafts(auth, target, noInkSet);

      const nonReplaceableErased = collectNonReplaceableDraftPagesWithNoInk(
        this.deps.getState(),
        auth,
        target.fileSha256,
        target.filePath,
        noInkSet,
      );

      return this.reportNothingNew(target, scan, {
        reconciledReviews: reconciled.reconciled,
        removedDraftCount: reconciledDrafts.removedDrafts.length,
        nonReplaceableErased,
      });
    }

    return this.captureAndSend(auth, target, scan);
  }

  private async reconcileReplaceableDrafts(
    auth: AuthState,
    target: ReviewTarget,
    conclusivelyNoInkPages: Set<number>,
  ) {
    const res = await reconcileReplaceableDraftsWithNoInk({
      state: this.deps.getState(),
      auth,
      fileSha256: target.fileSha256,
      filePath: target.filePath,
      conclusivelyNoInkPages,
      storage: this.deps.storage,
      privateRoot: this.deps.getPrivateRoot(),
      persist: this.deps.persist,
    });

    for (const cid of res.affectedClientIds) {
      this.clearQueuedPrompt(cid);
    }

    return res;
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

    const scan = await this.scan(auth, pending, new Set(pending.readyPages.map((p) => p.page)));

    if (scan.status === "file_changed") {
      return this.finish("file_changed", scan.message, { banner: "warn" });
    }

    const noInkSet = new Set(scan.conclusivelyNoInkPages);

    if (
      !sameReadyPages(pending.readyPages, scan.readyPages) ||
      pending.clearedPages.join(",") !== scan.clearedPages.join(",") ||
      !sameUnreadablePages(pending.unreadablePages, scan.unreadablePages)
    ) {
      const reconciledDrafts = await this.reconcileReplaceableDrafts(auth, pending, noInkSet);

      if (reconciledDrafts.removedDrafts.length > 0 || reconciledDrafts.updatedDrafts.length > 0) {
        const message =
          reconciledDrafts.removedDrafts.length > 0 && reconciledDrafts.updatedDrafts.length === 0
            ? "The waiting review was removed because its pages no longer have ink. Nothing was sent."
            : "The waiting review was updated because erased pages no longer have ink. Nothing was sent.";

        const outcome: ReviewOutcome =
          scan.readyPages.length === 0 && reconciledDrafts.updatedDrafts.length === 0
            ? "nothing_to_send"
            : "file_changed";

        return this.finish(outcome, message, {
          banner: outcome === "nothing_to_send" ? "info" : "warn",
          title: pending.binding.title,
          revision: pending.binding.revision,
          skippedPages: scan.skippedPages,
        });
      }

      return this.finish("file_changed", `The annotated pages changed. ${startOver}`, {
        banner: "warn",
      });
    }

    if (scan.readyPages.length === 0 && !scan.clearedPages.length) {
      const reconciledDrafts = await this.reconcileReplaceableDrafts(auth, pending, noInkSet);

      return this.finish(
        "nothing_to_send",
        reconciledDrafts.removedDrafts.length > 0
          ? "The waiting review was removed because its pages no longer have ink. Nothing was sent."
          : "No page of this plan is ready to send.",
        {
          banner: "info",
          title: pending.binding.title,
          revision: pending.binding.revision,
          skippedPages: scan.skippedPages,
        },
      );
    }

    const overLimit = this.checkPageLimit(pending, scan);

    if (overLimit) {
      await this.reconcileReplaceableDrafts(auth, pending, noInkSet);

      return overLimit;
    }

    return this.captureAndSend(auth, pending, scan, pending.latestRevision);
  }

  private checkPageLimit(target: ReviewTarget, scan: ReviewScan): ReviewActionResult | null {
    if (scan.readyPages.length + scan.clearedPages.length > MAX_REVIEW_PAGES) {
      return this.finish(
        "error",
        `This review has ${scan.readyPages.length} marked pages. Up to ${MAX_REVIEW_PAGES} can be sent at once. Use Send this page for some pages, or send before marking more.`,
        {
          banner: "warn",
          title: target.binding.title,
          revision: target.binding.revision,
          pages: scan.readyPages.map((p) => p.page),
          skippedPages: scan.skippedPages,
          unreadablePages: scan.unreadablePages.map((u) => u.page),
        },
      );
    }

    if (scan.unreadablePages.length > MAX_REVIEW_PAGES) {
      return this.finish(
        "error",
        `This review has ${scan.unreadablePages.length} unreadable pages. Up to ${MAX_REVIEW_PAGES} can be sent at once. Use Send this page for some pages, or send before marking more.`,
        {
          banner: "warn",
          title: target.binding.title,
          revision: target.binding.revision,
          pages: scan.readyPages.map((p) => p.page),
          skippedPages: scan.skippedPages,
          unreadablePages: scan.unreadablePages.map((u) => u.page),
        },
      );
    }

    return null;
  }

  reportMissingQueuedReview(): ReviewActionResult {
    return this.finish("error", "This queued review is no longer in Outbox.", { banner: "warn" });
  }

  private async confirmQueuedStale(
    pending: QueuedPendingConfirmation,
  ): Promise<ReviewActionResult> {
    const state = this.deps.getState();
    const item = (state.reviewOutbox ?? []).find((x) => x.clientId === pending.clientId);

    if (!item) {
      return this.reportMissingQueuedReview();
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
    this.sendingPages = pages;
    this.clearingPages = item.cleared?.map((p) => p.page);

    if (this.returnWhenSaved) return this.saved(item);

    this.showProgress("sending", 0, pages.length);
    const flush = await this.flush();
    const allHeld = flush.needsConfirmation.map((h) => toHeldReviewDetail(h));

    if (flush.noNewMarks.includes(item)) {
      return this.reportNoNewMarks(item, allHeld);
    }

    const delivered = flush.sent.find((s) => s.item === item || s.item.clientId === item.clientId);

    if (delivered) {
      return this.finish(
        "sent",
        `Review of v${item.revision} sent (${pages.length} ${pages.length === 1 ? "page" : "pages"}). Ask your agent, “Read my notes and revise the plan.”`,
        {
          banner: "ok",
          title: item.title,
          revision: item.revision,
          pages,
          unreadablePages: item.unreadable.map((u) => u.page),
          held: allHeld,
          review: delivered.review,
        },
      );
    }

    const heldAgain = flush.needsConfirmation.find(
      (h) => h === item || h.clientId === item.clientId,
    );

    if (heldAgain) {
      return (
        this.promptForQueuedStale(heldAgain, { force: true, allHeld }) ??
        this.finish("needs_confirmation", "A newer version is available.", {
          banner: "warn",
          title: item.title,
          revision: item.revision,
          pages,
          held: allHeld,
        })
      );
    }

    if (flush.authRevoked) {
      return this.finish("auth_required", REVOKED_REVIEW_MESSAGE, {
        banner: "error",
        title: item.title,
        revision: item.revision,
        pages,
        held: allHeld,
        outboxItem: item,
      });
    }

    const refused = flush.dropped.find((d) => d.item === item || d.item.clientId === item.clientId);

    if (refused) {
      return this.finish("error", formatRefusalMessage(refused.error), {
        banner: "error",
        title: item.title,
        revision: item.revision,
        pages,
        held: allHeld,
      });
    }

    const waiting = flush.waiting.includes(item);

    return this.finish(
      "queued_offline",
      waiting ? "Queued on this device" : QUEUED_OFFLINE_MESSAGE,
      {
        banner: waiting ? "info" : "warn",
        title: item.title,
        revision: item.revision,
        pages,
        held: allHeld,
        outboxItem: item,
      },
    );
  }

  private async scan(
    auth: AuthState,
    target: ReviewTarget,
    carryOverReplaceablePages?: Set<number>,
  ): Promise<ReviewScanResult> {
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
      kind: target.binding.kind,
      includeErasures:
        target.binding.source !== "local" &&
        (target.binding.kind === "pdf" || target.binding.supportsErasures === true),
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
      carryOverReplaceablePages,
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
      clearedPages: scan.clearedPages,
      readyPages: scan.readyPages.map((p) => p.page),
      skippedPages: scan.skippedPages,
      unreadablePages: scan.unreadablePages,
    };

    const message = confirmationMessage(prompt);

    this.progress = null;
    this.prompt = prompt;

    const notice: ReviewNotice = {
      outcome: "needs_confirmation",
      title: prompt.title,
      revision: prompt.revision,
      message,
      pages: [...prompt.readyPages],
    };

    if (this.refusals.length > 0) {
      notice.refused = cloneRefusals(this.refusals);
    }

    this.notice = notice;
    this.pending = {
      kind: "live",
      ...target,
      origin: auth.origin,
      deviceId: auth.deviceId,
      latestRevision,
      clearedPages: scan.clearedPages,
      readyPages: scan.readyPages.map((p) => ({ page: p.page, fingerprint: p.fingerprint })),
      unreadablePages: scan.unreadablePages,
    };
    this.deps.emit();

    return { outcome: "needs_confirmation", message, pages: [...prompt.readyPages], prompt };
  }

  private async flush(detached = false): Promise<ReviewFlushResult> {
    const flush = await this.deps.outbox.flush(
      this.deps.getState(),
      this.deps.getPrivateRoot(),
      this.deps.persist,
      {
        // A Send gesture retries immediately, including any earlier reviews it waits for.
        forceAll: true,
        onProgress: detached
          ? () => this.deps.emit()
          : ({ step, done, total }) => this.showProgress(step, done, total),
      },
    );

    for (const sent of flush.sent) {
      this.deps.onReviewSent(sent.review);
    }

    if (flush.dropped.length > 0) {
      this.recordDroppedReviews(flush.dropped);
    }

    return flush;
  }

  /** Every visible page was already sent or is still queued, or there is no ink at all. */
  private async reportNothingNew(
    target: ReviewTarget,
    scan: ReviewScan,
    opts: {
      reconciledReviews?: Review[];
      removedDraftCount?: number;
      nonReplaceableErased?: NonReplaceableErasedPages;
    } = {},
  ): Promise<ReviewActionResult> {
    const { binding, fileSha256 } = target;
    const normalizedPath = normalizeDevicePath(target.filePath);
    const { skippedPages } = scan;
    const reconciledReviews = opts.reconciledReviews ?? [];
    const removedDraftCount = opts.removedDraftCount ?? 0;

    const nonReplaceableErased = opts.nonReplaceableErased ?? {
      submitAttemptedPages: [],
      legacyWaitingPages: [],
    };

    const matchSamePathOrHash = <T extends ReviewOutboxItem>(items: T[]): T | undefined =>
      items.find(
        (h) =>
          h.fileSha256 === fileSha256 &&
          h.sourcePath !== undefined &&
          normalizeDevicePath(h.sourcePath) === normalizedPath,
      ) ?? items.find((h) => h.fileSha256 === fileSha256);

    if (scan.alreadyQueuedPages.length > 0) {
      const pages = scan.alreadyQueuedPages;

      if (this.returnWhenSaved) {
        const queued = matchSamePathOrHash(this.deps.getState().reviewOutbox ?? []);

        if (queued?.state === "pending") return this.saved(queued, skippedPages);
      }

      if (binding.source === "local") {
        return this.finish("already_queued", "Queued on this device", {
          outboxItem: matchSamePathOrHash(this.deps.getState().reviewOutbox ?? []),
          banner: "info",
          title: binding.title,
          pages,
        });
      }

      this.showProgress("sending", 0, pages.length);
      const flush = await this.flush();
      const allHeld = flush.needsConfirmation.map((h) => toHeldReviewDetail(h));

      if (flush.authRevoked) {
        return this.finish("auth_required", REVOKED_REVIEW_MESSAGE, {
          banner: "error",
          title: binding.title,
          revision: binding.revision,
          pages,
          held: allHeld,
        });
      }

      const waiting = matchSamePathOrHash(flush.waiting);

      if (waiting) {
        return this.finish("already_queued", "Queued on this device", {
          outboxItem: waiting,
          banner: "info",
          title: binding.title,
          revision: binding.revision,
          pages,
          held: allHeld,
        });
      }

      const unchanged = matchSamePathOrHash(flush.noNewMarks);

      if (unchanged) {
        return this.reportNoNewMarks(unchanged, allHeld);
      }

      const held = matchSamePathOrHash(flush.needsConfirmation);

      if (held) {
        const prompted = this.promptForQueuedStale(held, { force: true, allHeld });

        if (prompted) {
          return prompted;
        }
      }

      const refused =
        flush.dropped.find(
          (d) =>
            d.item.fileSha256 === fileSha256 &&
            d.item.sourcePath !== undefined &&
            normalizeDevicePath(d.item.sourcePath) === normalizedPath,
        ) ?? flush.dropped.find((d) => d.item.fileSha256 === fileSha256);

      if (refused) {
        return this.finish("error", formatRefusalMessage(refused.error), {
          banner: "error",
          title: binding.title,
          revision: binding.revision,
          pages,
          held: allHeld,
        });
      }

      const isDeferred =
        flush.deferred.some(
          (d) =>
            d.item.fileSha256 === fileSha256 &&
            d.item.sourcePath !== undefined &&
            normalizeDevicePath(d.item.sourcePath) === normalizedPath,
        ) || flush.deferred.some((d) => d.item.fileSha256 === fileSha256);

      if (isDeferred) {
        return this.finish(
          "already_queued",
          "These pages are already queued. Manual keeps retrying until they are delivered.",
          {
            outboxItem: matchSamePathOrHash(flush.deferred.map((entry) => entry.item)),
            banner: "info",
            title: binding.title,
            revision: binding.revision,
            pages,
            skippedPages,
            held: allHeld,
          },
        );
      }

      const sentEntry =
        flush.sent
          .filter(
            (s) =>
              s.item.fileSha256 === fileSha256 &&
              s.item.sourcePath !== undefined &&
              normalizeDevicePath(s.item.sourcePath) === normalizedPath,
          )
          .pop() ?? flush.sent.filter((s) => s.item.fileSha256 === fileSha256).pop();

      return this.finish(
        "sent",
        "Your queued review was delivered. Ask your agent, “Read my notes and revise the plan.”",
        {
          banner: "ok",
          title: sentEntry?.item.title ?? binding.title,
          revision: sentEntry?.item.revision ?? binding.revision,
          pages,
          skippedPages,
          unreadablePages: sentEntry?.item.unreadable.map((u) => u.page),
          held: allHeld,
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
          title: binding.title,
          revision: lastReconciled?.revision ?? binding.revision,
          pages: lastReconciled ? [...lastReconciled.expected] : scan.alreadySentPages,
          skippedPages,
          unreadablePages: lastReconciled?.unreadable.map((u) => u.page),
          review: lastReconciled,
        },
      );
    }

    const nonReplaceableNotes: string[] = [];

    if (nonReplaceableErased.submitAttemptedPages.length > 0) {
      nonReplaceableNotes.push(
        `A saved review of ${formatPagesPhrase(nonReplaceableErased.submitAttemptedPages)} may already have been sent and stays in Outbox.`,
      );
    }

    if (nonReplaceableErased.legacyWaitingPages.length > 0) {
      nonReplaceableNotes.push(
        `A review of ${formatPagesPhrase(nonReplaceableErased.legacyWaitingPages)} is still waiting in Outbox.`,
      );
    }

    const nonReplaceableNote = nonReplaceableNotes.join(" ");

    if (removedDraftCount > 0) {
      const msg = nonReplaceableNote
        ? `The waiting review was removed because its pages no longer have ink, and nothing was sent. ${nonReplaceableNote}`
        : "The waiting review was removed because its pages no longer have ink. Nothing was sent.";

      return this.finish("nothing_to_send", msg, {
        banner: "info",
        title: binding.title,
        revision: binding.revision,
        skippedPages,
      });
    }

    if (scan.skippedErasures && binding.source !== "local" && !nonReplaceableNote) {
      return this.finish("nothing_to_send", "No new marks to share.", {
        banner: "info",
        title: binding.title,
        revision: binding.revision,
        skippedPages,
      });
    }

    if (scan.alreadySentPages.length > 0) {
      if (binding.source === "local") {
        return this.finish("already_sent", "These marked pages were already sent.", {
          banner: "info",
          title: binding.title,
          pages: scan.alreadySentPages,
        });
      }

      return this.finish(
        "already_sent",
        nonReplaceableNote
          ? `All annotated pages of this plan were already sent. ${nonReplaceableNote}`
          : "All annotated pages of this plan were already sent.",
        {
          banner: "info",
          title: binding.title,
          revision: binding.revision,
          pages: scan.alreadySentPages,
          skippedPages,
        },
      );
    }

    if (binding.source === "local") {
      return this.finish(
        "nothing_to_send",
        "No new marks to share. Erasing local ink does not update earlier reviews.",
        { banner: "info", title: binding.title, skippedPages },
      );
    }

    return this.finish(
      "nothing_to_send",
      nonReplaceableNote
        ? `Nothing new to send. ${nonReplaceableNote}`
        : skippedPages.length > 0
          ? "No visible strokes left to send."
          : "No handwritten notes found on this plan.",
      {
        banner: "info",
        title: binding.title,
        revision: binding.revision,
        skippedPages,
      },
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

    this.sendingPages = scan.readyPages.map((p) => p.page);
    this.clearingPages = scan.clearedPages;
    this.showProgress("capturing", 0, scan.readyPages.length);

    const capture = await captureReviewPagesToOutbox({
      host: this.deps.host,
      storage: this.deps.storage,
      privateRoot: this.deps.getPrivateRoot(),
      filePath: target.filePath,
      initialPage: target.initialPage,
      expectedSha256: fileSha256,
      kind: binding.kind,
      reviewClientId: clientId,
      readyPages: scan.readyPages,
      onProgress: (done, total) => this.showProgress("capturing", done, total),
    });

    if (!capture.ok) {
      if (capture.outcome === "error") {
        await this.reconcileReplaceableDrafts(
          auth,
          target,
          new Set(scan.conclusivelyNoInkPages),
        ).catch(() => {});
      }

      return this.finish(capture.outcome, capture.message, {
        title: binding.title,
        revision: binding.revision,
        pages: this.sendingPages,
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
      kind: binding.kind,
      source: binding.source,
      fingerprintsRelPath: binding.fingerprintsRelPath,
      cleared: scan.clearedPages.map((page) => ({ page })),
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
    const beforePendingDeletes = (state.pendingPrivateDeletes ?? []).slice();

    const superseded = before.filter((x) =>
      isReplaceableQueuedReview(x, auth, fileSha256, target.filePath),
    );

    const supersededRelPaths = superseded.flatMap((oldItem) =>
      collectReviewOutboxFileRelPaths(oldItem.pages),
    );

    const remaining = before.filter((x) => !superseded.includes(x));
    await assignReviewSequences(state, [outboxItem], this.deps.storage, this.deps.getPrivateRoot());
    state.reviewOutbox = [...remaining, outboxItem];
    queuePendingPrivateDeletes(state, supersededRelPaths);

    try {
      await this.deps.persist();
    } catch (err) {
      state.reviewOutbox = before;
      state.pendingPrivateDeletes = beforePendingDeletes;
      await cleanupReviewFiles(
        this.deps.storage,
        this.deps.getPrivateRoot(),
        capture.createdRelPaths,
      );
      throw err;
    }

    const clearedPending = await deletePendingPrivateFiles(
      this.deps.storage,
      this.deps.getPrivateRoot(),
      state,
      supersededRelPaths,
    );

    if (clearedPending) {
      await this.deps.persist().catch(() => {});
    }

    if (this.returnWhenSaved) return this.saved(outboxItem, skippedPages);

    this.showProgress("sending", 0, capture.pages.length);

    return this.finishDelivery(outboxItem, await this.flush(), skippedPages);
  }

  private saved(item: ReviewOutboxItem, skippedPages?: number[]): ReviewActionResult {
    return this.finish("saved", "Saved on this device", {
      banner: "info",
      title: item.title,
      revision: item.revision,
      pages: item.pages.map((page) => page.page),
      skippedPages,
      outboxItem: item,
    });
  }

  async deliverSaved(item: ReviewOutboxItem): Promise<void> {
    const flush = await this.flush(true);

    // Every receipt is persisted even after dismissal. Only the gesture that
    // owns this sheet may replace its notice or ask for confirmation here.
    if (this.running || this.notice?.clientId !== item.clientId) return;

    this.finishDelivery(item, flush, this.notice.skippedPages);
  }

  private finishDelivery(
    outboxItem: ReviewOutboxItem,
    flush: ReviewFlushResult,
    skippedPages?: number[],
  ): ReviewActionResult {
    const { clientId, title, revision } = outboxItem;
    const pages = outboxItem.pages.map((page) => page.page);
    const allHeld = flush.needsConfirmation.map((h) => toHeldReviewDetail(h));

    if (flush.noNewMarks.includes(outboxItem)) {
      return this.reportNoNewMarks(outboxItem, allHeld);
    }

    const delivered = flush.sent.find((s) => s.item === outboxItem || s.item.clientId === clientId);

    if (delivered) {
      return this.finish(
        "sent",
        `Review of v${revision} sent (${pages.length} ${pages.length === 1 ? "page" : "pages"}). Ask your agent, “Read my notes and revise the plan.”`,
        {
          banner: "ok",
          title,
          revision,
          pages,
          skippedPages,
          unreadablePages: outboxItem.unreadable.map(({ page }) => page),
          held: allHeld,
          review: delivered.review,
        },
      );
    }

    if (flush.authRevoked) {
      return this.finish("auth_required", REVOKED_REVIEW_MESSAGE, {
        banner: "error",
        title,
        revision,
        pages,
        held: allHeld,
        outboxItem,
      });
    }

    const refused = flush.dropped.find(
      (d) => d.item === outboxItem || d.item.clientId === clientId,
    );

    if (refused) {
      return this.finish("error", formatRefusalMessage(refused.error), {
        banner: "error",
        title,
        revision,
        pages,
        held: allHeld,
      });
    }

    const held = flush.needsConfirmation.find((h) => h === outboxItem || h.clientId === clientId);

    if (held) {
      const prompted = this.promptForQueuedStale(held, { force: true, allHeld });

      if (prompted) {
        return prompted;
      }
    }

    const waiting =
      flush.waiting.includes(outboxItem) ||
      (flush.paused && !flush.deferred.some(({ item }) => item === outboxItem));

    return this.finish(
      "queued_offline",
      waiting ? "Queued on this device" : QUEUED_OFFLINE_MESSAGE,
      {
        banner: waiting ? "info" : "warn",
        title,
        revision,
        pages,
        skippedPages,
        held: allHeld,
        outboxItem,
      },
    );
  }
}
