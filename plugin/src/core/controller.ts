import type {
  ActiveReviewFile,
  Arrival,
  AuthState,
  DocumentDetail,
  DocumentSummary,
  FileKind,
  LocalPlanEntry,
  NativeStorageBridge,
  OpenPlanForReviewParams,
  OpenPlanForReviewResult,
  OutboxItem,
  PageBinding,
  PersistedRecentReview,
  PersistedState,
  ProjectItem,
  PromptKind,
  PromptMeta,
  PromptRecord,
  PromptRect,
  RecentNoteEntry,
  RefusedReviewDetail,
  Review,
  ReviewActionResult,
  ReviewNotice,
  ReviewOutboxItem,
  ReviewProgress,
  ReviewPrompt,
  RevisionView,
  SectionView,
  SessionView,
  SupernoteHostBridge,
} from "./types";
import {
  computePageSlotKey,
  generateClientId,
  generatePageKey,
  makeUniqueFileToken,
  normalizeDevicePath,
  utf8ByteLength,
} from "./crypto";
import { extractDocPageInk, type DocInkExtractionBlocked } from "./docInk";
import { getErrorMessage, isErrorValue, OpenFileChangedError } from "./errors";
import { isManualApiError, ManualApiClient, ManualApiError } from "./apiClient";
import { isSameOriginAndDevice } from "./origin";
import { OutboxManager } from "./outbox";
import { arrivals, openedRevisions, resumePage } from "./arrivals";
import { identifyOpenReviewPdf, prepareReviewPdf, prepareRecordedReviewPdf } from "./reviewFile";
import {
  assignReviewSequences,
  hydratePersistedRecentReview,
  isReviewSequence,
  isVerifiedSubmittedReview,
  normalizePersistedRecentReview,
  ReviewOutboxManager,
  toPersistedRecentReview,
} from "./reviewOutbox";
import { ReviewSender, toHeldReviewDetail } from "./reviewSend";

/** Whether a page's binding still holds, and whether the note's structure changed under it. */
export interface BindingCertainty {
  readonly bindingUncertain: boolean;
  readonly structureChanged: boolean;
}

/** Manual Cloud, pre-filled on a tablet that has never saved a server. */
export const MANUAL_CLOUD_ORIGIN = "https://manual.leotrapani.com";

/**
 * Manual Cloud's first address, pre-filled by 0.1.0-alpha.1. It still serves tablets, so a tablet
 * that saved it keeps it: nothing rewrites a saved server.
 */
export const LEGACY_CLOUD_ORIGIN = "https://manual.ciao-d0a.workers.dev";

/** Whether `origin` is Manual Cloud, at its current address or its first one. */
export const isManualCloudOrigin = (origin: string): boolean => {
  const trimmed = origin.trim();

  return trimmed === MANUAL_CLOUD_ORIGIN || trimmed === LEGACY_CLOUD_ORIGIN;
};

export const PREPARING_PLAN_PDF_MESSAGE = "Preparing plan PDF…";

export const PERM_INTERNET = "plugin.permission.INTERNET";

export const PERM_FILE_READ = "plugin.permission.FILE:READ";

export const PERM_FILE_WRITE = "plugin.permission.FILE:WRITE";

const STATE_REL_PATH = "state/manual-state.json";

export const MAX_PRIVATE_TEXT_BYTES = 4 * 1024 * 1024;

const MAX_PERSISTED_BINDINGS = 500;

const MAX_PERSISTED_PROMPTS = 120;

const MAX_CACHED_SECTION_PNGS = 100;

const MAX_CACHED_PROMPT_IMAGES = 60;

const MAX_PERSISTED_REVIEW_FILES = 60;

const MAX_PERSISTED_REVIEW_PATHS = 120;

const MAX_PERSISTED_RECENT_REVIEWS = 40;

export interface ActivePageContext {
  filePath: string;
  fileName: string;
  fileKind: FileKind;
  page: number;
  /** Local deterministic lookup slot key for (filePath, page). Never sent to server. */
  slotKey: string;
  /** Opaque random server pageKey when this slot is bound; null when unbound. */
  pageKey: string | null;
  /** Observed total page count for NOTE files via getNoteTotalPageNum, if available. */
  totalPages?: number;
  /** True when page identity is uncertain (free NOTE or altered structure) and requires confirmation. */
  bindingUncertain: boolean;
  /** True when NOTE page count changed from the recorded binding (or could not be verified). */
  structureChanged: boolean;
  width?: number;
  height?: number;
  binding: PageBinding | null;
}

export interface PendingProjectPick {
  kind: PromptKind;
  context: ActivePageContext;
  reason: "unbound" | "confirm_free_page" | "structure_changed";
  existingBinding: PageBinding | null;
}

export interface SendGestureOptions {
  /** Explicitly choose a project for a new page or new session (always generates a fresh opaque pageKey). */
  projectKey?: string;
  /** Explicitly confirm continuing the existing binding on an uncertain page/section. */
  continueBinding?: boolean;
  /** Guards against the active page slot changing while the destination picker was open. */
  expectedSlotKey?: string;
  /** Guards against the existing binding changing when confirming continuation. */
  expectedPageKey?: string;
}

export interface OpenSectionResult {
  notePath: string;
  pageCount: number;
  reusedExisting: boolean;
  revision: number;
  sectionId: string;
}

export interface SendGestureResult {
  outcome:
    | "sent"
    | "queued_offline"
    | "needs_project"
    | "blocked_doc_ink"
    | "auth_required"
    | "permission_denied"
    | "error";
  prompt?: PromptRecord;
  replayed?: boolean;
  outboxItem?: OutboxItem;
  blockedDoc?: DocInkExtractionBlocked;
  projects?: ProjectItem[];
  message: string;
}

export interface PollOptions {
  /**
   * Controls whether pollOnce may request INTERNET permission when missing:
   * - 'never' (default): silent check only (used by periodic foreground polling; never loops dialogs)
   * - 'once_per_session': requests at most once per foreground session on open/reopen
   * - 'always': requests on explicit user refresh taps
   */
  permissionPrompt?: "never" | "once_per_session" | "always";
}

export interface ControllerSnapshot {
  initialized: boolean;
  stateLoadFailed: boolean;
  privateRoot: string;
  externalRoot: string;
  auth: AuthState | null;
  pairingOrigin: string;
  activePage: ActivePageContext | null;
  projects: ProjectItem[];
  documents: DocumentSummary[];
  homeSync: "Syncing…" | "Offline" | "Sync failed" | null;
  activeDocumentDetail: DocumentDetail | null;
  activeRevisionView: RevisionView | null;
  previousRevisionView: RevisionView | null;
  activeSession: SessionView | null;
  outbox: (OutboxItem & { sourceTitle?: string })[];
  activePrompts: PromptRecord[];
  recentNotes: RecentNoteEntry[];
  cachedSectionPngs: PersistedState["cachedSectionPngs"];
  cachedPromptImages: PersistedState["cachedPromptImages"];
  pendingProjectPick: PendingProjectPick | null;
  blockedDocNotice: DocInkExtractionBlocked | null;
  reviewFile: ActiveReviewFile | null;
  reviewProgress: ReviewProgress | null;
  reviewPrompt: ReviewPrompt | null;
  reviewNotice: ReviewNotice | null;
  /** Undismissed refused queued reviews, kept apart from reviewPrompt and reviewNotice so neither can hide them. */
  reviewRefusals: RefusedReviewDetail[];
  reviewOutbox: ReviewOutboxItem[];
  reviews: Review[];
  localPlans: LocalPlanEntry[];
  banner: { kind: "info" | "warn" | "error" | "ok"; text: string } | null;
  busy: boolean;
}

function asRecordOrEmpty<T>(value: Record<string, T> | undefined): Record<string, T> {
  if (
    value !== null &&
    value !== undefined &&
    Object.prototype.toString.call(value) === "[object Object]"
  ) {
    return value;
  }

  return {};
}

function emptyState(): PersistedState {
  return {
    version: 1,
    auth: null,
    lastAccount: null,
    bindings: {},
    recentNotes: [],
    outbox: [],
    activePrompts: {},
    cachedSectionPngs: {},
    cachedPromptImages: {},
    reviewFiles: {},
    openedRevisions: {},
    reviewCreatedPaths: {},
    localWrittenPdfs: {},
    reviewOutbox: [],
    pendingPrivateDeletes: [],
    recentReviews: [],
  };
}

export function detectFileKind(filePath: string): FileKind {
  return filePath.toLowerCase().endsWith(".note") ? "NOTE" : "DOC";
}

export function basenameOf(filePath: string): string {
  const normalized = normalizeDevicePath(filePath);
  const idx = normalized.lastIndexOf("/");

  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/** A device's screen, in pixels. */
export interface ScreenPixels {
  readonly width: number;
  readonly height: number;
}

export function targetScreenPixels(deviceType: number): ScreenPixels {
  // 5 = A5X2 (Manta): 1920x2560; 4 = A6X2 (Nomad) & others: 1404x1872
  if (deviceType === 5) {
    return { width: 1920, height: 2560 };
  }

  return { width: 1404, height: 1872 };
}

export interface PromptStatusDescription {
  label: string;
  detail: string;
  tone: "info" | "warn" | "error" | "ok";
}

export function describePromptStatus(prompt: PromptRecord): PromptStatusDescription {
  switch (prompt.status) {
    // `delivering` and `held` come only from servers older than 0.1.0-alpha.2, which woke T3 threads.
    case "queued":
    case "delivering":
    case "held":
      return {
        label: "Queued",
        detail: "Saved on the server. Your agent reads it when you ask, or when an event tells it.",
        tone: "info",
      };
    case "failed":
      return {
        label: "Not delivered",
        detail: prompt.reason
          ? `Delivery failed (${prompt.reason}). The note remains unread and is still available on the server.`
          : "Delivery failed. The note remains unread and is still available on the server.",
        tone: "error",
      };
    case "delivered":
      return {
        label: "Delivered",
        detail: "Saved on the server and available for the agent to read.",
        tone: "info",
      };
    case "seen":
      return {
        label: "Seen by agent",
        detail: "The agent read your drawing.",
        tone: "info",
      };
    case "resolved":
      return {
        label: prompt.resolvedRevision ? `Resolved in v${prompt.resolvedRevision}` : "Resolved",
        detail: prompt.resolvedRevision
          ? `Changes applied in version v${prompt.resolvedRevision}.`
          : "Changes applied by the agent.",
        tone: "ok",
      };
  }
}

/**
 * Selects prompts strictly belonging to the given document & section (newest first),
 * never leaking prompts from a different document.
 */
export function selectSectionPrompts(
  latestRevision: RevisionView | null,
  currentSection: SectionView | null,
  activePrompts: PromptRecord[],
): PromptRecord[] {
  if (!latestRevision || !currentSection) {
    return [];
  }

  const activeById = new Map<string, PromptRecord>();

  for (const p of activePrompts) {
    activeById.set(p.id, p);
  }

  const merged = new Map<string, PromptRecord>();

  for (const ann of currentSection.annotations) {
    merged.set(ann.id, activeById.get(ann.id) ?? ann);
  }

  for (const p of activePrompts) {
    if (p.documentId === latestRevision.documentId && p.sectionId === currentSection.id) {
      merged.set(p.id, p);
    }
  }

  return Array.from(merged.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Selects the newest local ink image belonging strictly to the viewed section/document
 * (or the originating blank-page prompt of the exact same session). Never returns ink
 * from a different document or session.
 */
export function selectSectionInkPath(
  latestRevision: RevisionView | null,
  currentSection: SectionView | null,
  activePrompts: PromptRecord[],
  cachedPromptImages: Record<string, string>,
): string | null {
  if (!latestRevision || !currentSection) {
    return null;
  }

  const sectionPrompts = selectSectionPrompts(latestRevision, currentSection, activePrompts);

  for (const p of sectionPrompts) {
    const localPath = cachedPromptImages[p.id];

    if (localPath) {
      return localPath;
    }
  }

  // Allow fallback ONLY to an initial blank-page prompt from the exact same session (documentId === null).
  const sameSessionInitial = activePrompts
    .filter((p) => p.sessionId === latestRevision.sessionId && p.documentId === null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  for (const p of sameSessionInitial) {
    const localPath = cachedPromptImages[p.id];

    if (localPath) {
      return localPath;
    }
  }

  return null;
}

export interface SheetSectionSelection {
  section: SectionView | null;
  removedInRevision: number | null;
  removedSectionId: string | null;
  removedSectionTitle: string | null;
}

/**
 * Resolves the section to show in SheetView for the current revision and page binding.
 * Never falls back to sections[0] if the bound section was removed in latestRevision.
 */
export function selectSheetSection(
  latestRevision: RevisionView | null,
  binding: PageBinding | null,
): SheetSectionSelection {
  if (!latestRevision) {
    return {
      section: null,
      removedInRevision: null,
      removedSectionId: null,
      removedSectionTitle: null,
    };
  }

  if (binding?.sectionId) {
    const matched = latestRevision.sections.find((s) => s.id === binding.sectionId) ?? null;

    if (matched) {
      return {
        section: matched,
        removedInRevision: null,
        removedSectionId: null,
        removedSectionTitle: null,
      };
    }

    return {
      section: null,
      removedInRevision: latestRevision.revision,
      removedSectionId: binding.sectionId,
      removedSectionTitle: binding.sectionTitle ?? null,
    };
  }

  return {
    section: latestRevision.sections[0] ?? null,
    removedInRevision: null,
    removedSectionId: null,
    removedSectionTitle: null,
  };
}

/**
 * Evaluates whether a local slot binding's identity is trustworthy for one-tap send.
 * - Dedicated Manual section notes (`mode === 'section'`) keep one-tap send while
 *   `getNoteTotalPageNum` matches the exact created `pageCount` and page index is in bounds;
 *   if altered or unreadable, identity is marked uncertain.
 * - Free Supernote `.note` notebooks (`mode === 'page'`, `fileKind === 'NOTE'`) have no stable
 *   SDK pageId and can be inserted, removed, moved, or reordered even at constant page count,
 *   so identity is always uncertain and requires visible destination confirmation.
 * - Fixed-page DOC files (PDF/EPUB) keep one-tap send once bound.
 */
export function evaluateBindingCertainty(
  fileKind: FileKind,
  page: number,
  totalPages: number | undefined,
  binding: PageBinding | null,
): BindingCertainty {
  if (!binding) {
    return { bindingUncertain: false, structureChanged: false };
  }

  if (fileKind !== "NOTE") {
    return { bindingUncertain: false, structureChanged: false };
  }

  if (binding.mode === "section") {
    const expected = binding.pageCount;

    const intact =
      typeof expected === "number" &&
      expected >= 1 &&
      typeof totalPages === "number" &&
      totalPages === expected &&
      page >= 0 &&
      page < expected;

    return {
      bindingUncertain: !intact,
      structureChanged: !intact,
    };
  }

  // Free NOTE notebook: always confirm destination (protects insert/delete/move/reorder at equal page count).
  const expectedNotePages = binding.noteTotalPages;

  const structureChanged =
    typeof totalPages !== "number" ||
    (typeof expectedNotePages === "number" && totalPages !== expectedNotePages);

  return {
    bindingUncertain: true,
    structureChanged,
  };
}

function formatSendPageRefusalMessage(error: ManualApiError): string {
  const detail = error.message.trim();

  if (!detail || detail === error.code || /^HTTP error \d+$/i.test(detail)) {
    return "Not sent: the server refused this page. Reopen Manual and send again.";
  }

  return `Not sent: ${detail}`;
}

export function getLatestSectionAnnotation(
  section: SectionView,
  activePrompts: PromptRecord[],
): PromptRecord | null {
  if (section.annotations.length === 0) {
    return null;
  }

  const activeById = new Map<string, PromptRecord>();

  for (const p of activePrompts) {
    activeById.set(p.id, p);
  }

  const sorted = section.annotations
    .map((ann) => activeById.get(ann.id) ?? ann)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return sorted[0] ?? null;
}

export class ManualController {
  private state: PersistedState = emptyState();
  private privateRoot = "";
  private externalRoot = "/storage/emulated/0";
  private initialized = false;
  private stateLoadFailed = false;
  private initPromise: Promise<void> | null = null;
  private opChain: Promise<void> = Promise.resolve();
  private pollEpoch = 0;
  private homeSync: ControllerSnapshot["homeSync"] = null;
  private pollPromise: Promise<void> | null = null;
  private pollPromiseIncludesPrompt = false;
  private pollNetPromptedThisSession = false;
  private activePage: ActivePageContext | null = null;
  private projects: ProjectItem[] = [];
  private documents: DocumentSummary[] = [];
  private activeDocumentDetail: DocumentDetail | null = null;
  private activeRevisionView: RevisionView | null = null;
  private previousRevisionView: RevisionView | null = null;
  private activeSession: SessionView | null = null;
  private pendingProjectPick: PendingProjectPick | null = null;
  private blockedDocNotice: DocInkExtractionBlocked | null = null;
  private reviewFile: ActiveReviewFile | null = null;
  private reviews: Review[] = [];
  private banner: ControllerSnapshot["banner"] = null;
  private busyCount = 0;
  private reviewDeliveryActive = true;
  private inForeground = true;
  private toolbarSend = false;
  private releaseReviewBusy: ((emitOnRelease?: boolean) => void) | null = null;
  private retryFlushPromise: Promise<void> | null = null;

  private readonly outbox: OutboxManager;
  private readonly reviewOutbox: ReviewOutboxManager;
  private readonly reviewSender: ReviewSender;
  private readonly listeners = new Set<(snap: ControllerSnapshot) => void>();

  constructor(
    private readonly host: SupernoteHostBridge,
    private readonly storage: NativeStorageBridge,
    private readonly api: ManualApiClient,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.outbox = new OutboxManager(api, storage, now, () => this.inForeground || this.toolbarSend);
    this.reviewOutbox = new ReviewOutboxManager(
      api,
      storage,
      now,
      (item, previousClientId) => this.reviewSender.onSending(item, previousClientId),
      () => this.reviewDeliveryActive || this.toolbarSend,
      () => this.inForeground || this.toolbarSend,
    );
    this.reviewSender = new ReviewSender({
      host,
      storage,
      api,
      outbox: this.reviewOutbox,
      now,
      getState: () => this.state,
      getPrivateRoot: () => this.privateRoot,
      persist: () => this.persist(),
      emit: () => this.emit(),
      setBusy: (busy) => {
        if (busy) {
          if (!this.releaseReviewBusy) {
            this.releaseReviewBusy = this.beginBusy(false);
          }
        } else {
          const release = this.releaseReviewBusy;
          this.releaseReviewBusy = null;
          release?.(false);
        }
      },
      showBanner: (kind, text) => this.setBanner(kind, text),
      hasReviewPermissions: () => this.ensureReviewPermissions(),
      refreshOpenFile: () => this.refreshActivePageUnlocked({ identifyForReview: false }),
      knownLatestRevision: (documentId) =>
        this.documents.find((d) => d.id === documentId)?.latestRevision ?? 0,
      setReviewFile: (file) => {
        this.reviewFile = file;
      },
      onReviewSent: (review) => this.upsertReview(review),
    });
  }

  private beginBusy(emit = true): (emitOnRelease?: boolean) => void {
    this.busyCount += 1;
    let released = false;

    if (emit && this.busyCount === 1) {
      this.emit();
    }

    return (emitOnRelease = true) => {
      if (released) {
        return;
      }

      released = true;
      this.busyCount = Math.max(0, this.busyCount - 1);

      if (emitOnRelease && this.busyCount === 0) {
        this.emit();
      }
    };
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn);
    this.opChain = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  subscribe(listener: (snap: ControllerSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());

    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): ControllerSnapshot {
    const prompts = Object.values(this.state.activePrompts).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );

    const { progress, prompt, notice } = this.reviewSender;

    // Join local titles by the original page key. Never persist them in send metadata.
    const bindings = new Map(
      this.state.outbox.length
        ? Object.values(this.state.bindings).map((binding) => [binding.pageKey, binding] as const)
        : [],
    );

    return {
      initialized: this.initialized,
      stateLoadFailed: this.stateLoadFailed,
      privateRoot: this.privateRoot,
      externalRoot: this.externalRoot,
      auth: this.state.auth ? { ...this.state.auth } : null,
      pairingOrigin:
        this.state.auth?.origin ?? this.state.lastAccount?.origin ?? MANUAL_CLOUD_ORIGIN,
      activePage: this.activePage ? { ...this.activePage } : null,
      projects: [...this.projects],
      documents: [...this.documents],
      homeSync: this.homeSync,
      activeDocumentDetail: this.activeDocumentDetail,
      activeRevisionView: this.activeRevisionView,
      previousRevisionView: this.previousRevisionView,
      activeSession: this.activeSession,
      outbox: this.state.outbox.map((item) => {
        const binding =
          this.state.auth && isSameOriginAndDevice(item, this.state.auth)
            ? bindings.get(item.meta.target.pageKey)
            : undefined;

        return binding
          ? {
              ...item,
              sourceTitle:
                binding.docTitle?.trim() ||
                binding.projectLabel?.trim() ||
                basenameOf(binding.notePath),
            }
          : { ...item };
      }),
      activePrompts: prompts,
      recentNotes: [...this.state.recentNotes],
      cachedSectionPngs: { ...this.state.cachedSectionPngs },
      cachedPromptImages: { ...this.state.cachedPromptImages },
      pendingProjectPick: this.pendingProjectPick,
      blockedDocNotice: this.blockedDocNotice,
      reviewFile: this.reviewFile ? { ...this.reviewFile } : null,
      reviewProgress: progress ? { ...progress } : null,
      reviewPrompt: prompt
        ? {
            ...prompt,
            reason: [...prompt.reason],
            readyPages: [...prompt.readyPages],
            clearedPages: prompt.clearedPages?.slice(),
            skippedPages: [...prompt.skippedPages],
            unreadablePages: prompt.unreadablePages.map((u) => ({ ...u })),
          }
        : null,
      reviewNotice: notice
        ? {
            ...notice,
            pages: [...notice.pages],
            skippedPages: notice.skippedPages ? [...notice.skippedPages] : undefined,
            unreadablePages: notice.unreadablePages ? [...notice.unreadablePages] : undefined,
            refused: notice.refused
              ? notice.refused.map((r) => ({ ...r, pages: [...r.pages] }))
              : undefined,
            held: notice.held ? notice.held.map((h) => ({ ...h, pages: [...h.pages] })) : undefined,
          }
        : null,
      reviewRefusals: this.reviewSender.refusals.map((r) => ({ ...r, pages: [...r.pages] })),
      reviewOutbox: (this.state.reviewOutbox ?? []).map((item) => ({
        ...item,
        state:
          !this.reviewDeliveryActive && !this.toolbarSend && item.state === "sending"
            ? "pending"
            : item.state,
        pages: item.pages.map((p) => ({ ...p })),
        cleared: item.cleared?.map((p) => ({ ...p })),
        unreadable: item.unreadable.map((u) => ({ ...u })),
      })),
      reviews: [...this.reviews],
      localPlans: this.getLocalPlans(),
      banner: this.banner,
      busy: this.busyCount > 0,
    };
  }

  private getLocalPlans(): LocalPlanEntry[] {
    const auth = this.state.auth;

    if (!auth) {
      return [];
    }

    const entries = Object.values(this.state.reviewFiles ?? {});
    const out: LocalPlanEntry[] = [];

    for (const entry of entries) {
      if (isSameOriginAndDevice(entry, auth) && entry.localPath) {
        out.push({
          documentId: entry.documentId,
          revision: entry.revision,
          path: entry.localPath,
          createdAt: entry.createdAt,
          kind: entry.kind,
          title: entry.title,
        });
      }
    }

    return out;
  }

  private emit(): void {
    const snap = this.getSnapshot();

    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private setBanner(kind: "info" | "warn" | "error" | "ok", text: string): void {
    this.banner = { kind, text };
    this.emit();
  }

  setErrorBanner(text: string): void {
    this.setBanner("error", text);
  }

  clearBanner(): void {
    this.banner = null;
    this.emit();
  }

  clearBlockedDocNotice(): void {
    this.blockedDocNotice = null;
    this.emit();
  }

  clearReviewNotice(): void {
    this.reviewSender.clearNotice();
    this.emit();
  }

  clearReviewRefusals(): void {
    this.reviewSender.clearRefusals();
    this.emit();
  }

  async cancelReview(): Promise<void> {
    const dismissedQueuedId = this.reviewSender.cancel();
    this.emit();

    if (dismissedQueuedId && this.initialized && !this.stateLoadFailed) {
      await this.runSerialized(() => this.persist()).catch(() => {});
    }
  }

  cancelProjectPick(): void {
    this.pendingProjectPick = null;
    this.emit();
  }

  private collectOutboxProtectedPaths(): Set<string> {
    const protectedPaths = new Set<string>();

    for (const item of this.state.outbox) {
      if (item.imageAbsPath) protectedPaths.add(normalizeDevicePath(item.imageAbsPath));

      if (item.pageAbsPath) protectedPaths.add(normalizeDevicePath(item.pageAbsPath));
    }

    for (const reviewItem of this.state.reviewOutbox ?? []) {
      for (const p of reviewItem.pages) {
        if (p.imageAbsPath) {
          protectedPaths.add(normalizeDevicePath(p.imageAbsPath));
        }

        if (p.inkRelPath && this.privateRoot) {
          protectedPaths.add(normalizeDevicePath(`${this.privateRoot}/${p.inkRelPath}`));
        }
      }
    }

    return protectedPaths;
  }

  private privateRelPathFromAbs(absPath: string): string | null {
    if (!this.privateRoot || !absPath) {
      return null;
    }

    const normRoot = normalizeDevicePath(this.privateRoot).replace(/\/+$/, "");
    const normTarget = normalizeDevicePath(absPath);
    const prefix = `${normRoot}/`;

    if (!normTarget.startsWith(prefix)) {
      return null;
    }

    return normTarget.slice(prefix.length);
  }

  private async tryDeleteUnreferencedPrivateFile(
    absPath: string,
    protectedPaths: Set<string>,
  ): Promise<void> {
    const norm = normalizeDevicePath(absPath);

    if (protectedPaths.has(norm)) {
      return;
    }

    const rel = this.privateRelPathFromAbs(norm);

    if (!rel) {
      return;
    }

    await this.storage.deletePrivateFile(this.privateRoot, rel).catch(() => {});
  }

  private async pruneStateForPersistence(): Promise<void> {
    const protectedPaths = this.collectOutboxProtectedPaths();

    // Offload any legacy inline inkJson from outbox items into dedicated private files.
    for (const item of this.state.outbox) {
      if (item.inkJson) {
        const inkRel = item.inkRelPath || `outbox/${item.clientId}_ink.json`;
        await this.storage.writePrivateText(this.privateRoot, inkRel, item.inkJson);
        item.inkRelPath = inkRel;
        delete item.inkJson;
      }
    }

    // Cap activePrompts while always keeping non-terminal prompts.
    const allPrompts = Object.values(this.state.activePrompts);

    if (allPrompts.length > MAX_PERSISTED_PROMPTS) {
      const nonTerminal = allPrompts.filter(
        (p) => p.status !== "resolved" && p.status !== "failed",
      );

      const terminal = allPrompts
        .filter((p) => p.status === "resolved" || p.status === "failed")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const keepIds = new Set<string>(nonTerminal.map((p) => p.id));

      for (const p of terminal) {
        if (keepIds.size >= MAX_PERSISTED_PROMPTS) break;
        keepIds.add(p.id);
      }

      for (const p of allPrompts) {
        if (!keepIds.has(p.id)) {
          delete this.state.activePrompts[p.id];
        }
      }
    }

    // Cap cachedPromptImages while retaining images for current prompts & outbox.
    const promptImgEntries = Object.entries(this.state.cachedPromptImages);

    if (promptImgEntries.length > MAX_CACHED_PROMPT_IMAGES) {
      const keepPromptIds = new Set<string>(
        Object.values(this.state.activePrompts)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, MAX_CACHED_PROMPT_IMAGES)
          .map((p) => p.id),
      );

      for (const [pid, imgPath] of promptImgEntries) {
        if (!keepPromptIds.has(pid)) {
          delete this.state.cachedPromptImages[pid];
          await this.tryDeleteUnreferencedPrivateFile(imgPath, protectedPaths);
        }
      }
    }

    // Cap cachedSectionPngs while retaining PNGs for active & previous revisions.
    const sectionPngEntries = Object.entries(this.state.cachedSectionPngs);

    if (sectionPngEntries.length > MAX_CACHED_SECTION_PNGS) {
      const activeUrls = new Set<string>();

      for (const s of this.activeRevisionView?.sections ?? []) {
        activeUrls.add(s.png);
      }

      for (const s of this.previousRevisionView?.sections ?? []) {
        activeUrls.add(s.png);
      }

      const evictable = sectionPngEntries.filter(([url]) => !activeUrls.has(url));
      const excess = sectionPngEntries.length - MAX_CACHED_SECTION_PNGS;

      for (const [url, info] of evictable.slice(0, Math.max(0, excess))) {
        delete this.state.cachedSectionPngs[url];
        await this.tryDeleteUnreferencedPrivateFile(info.path, protectedPaths);
      }
    }

    // Cap bindings while preserving active page slot, active file pages, and outbox-referenced pageKeys.
    const bindingEntries = Object.entries(this.state.bindings);

    if (bindingEntries.length > MAX_PERSISTED_BINDINGS) {
      const protectedSlots = new Set<string>();
      const protectedPageKeys = new Set<string>();

      if (this.activePage) {
        protectedSlots.add(this.activePage.slotKey);
      }

      for (const item of this.state.outbox) {
        protectedPageKeys.add(item.meta.target.pageKey);
      }

      const evictable = bindingEntries
        .filter(
          ([slotKey, b]) =>
            !protectedSlots.has(slotKey) &&
            !protectedPageKeys.has(b.pageKey) &&
            b.notePath !== this.activePage?.filePath,
        )
        .sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));

      const excess = bindingEntries.length - MAX_PERSISTED_BINDINGS;

      for (const [slotKey] of evictable.slice(0, Math.max(0, excess))) {
        delete this.state.bindings[slotKey];
      }
    }

    if (this.state.recentNotes.length > 25) {
      this.state.recentNotes.length = 25;
    }

    // Cap reviewFiles while never evicting what a queued review or active file needs.
    const reviewFilesMap = this.state.reviewFiles ?? {};
    const reviewFileEntries = Object.entries(reviewFilesMap);

    if (reviewFileEntries.length > MAX_PERSISTED_REVIEW_FILES) {
      const protectedHashes = new Set<string>();

      for (const item of this.state.reviewOutbox ?? []) {
        protectedHashes.add(item.fileSha256);
      }

      const pendingHash = this.reviewSender.pendingFileSha256;

      if (pendingHash) {
        protectedHashes.add(pendingHash);
      }

      const evictable = reviewFileEntries
        .filter(
          ([, b]) =>
            !protectedHashes.has(b.sha256) &&
            b.localPath !== this.reviewFile?.path &&
            b.localPath !== this.activePage?.filePath,
        )
        .sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));

      const excess = reviewFileEntries.length - MAX_PERSISTED_REVIEW_FILES;

      for (let i = 0; i < Math.min(excess, evictable.length); i++) {
        const entry = evictable[i];

        if (!entry) {
          continue;
        }

        const [sha, binding] = entry;
        delete reviewFilesMap[sha];

        if (this.privateRoot) {
          // Keep binding.fingerprintsRelPath so if this PDF comes back after eviction it still
          // remembers which pages were already sent.
          await this.tryDeleteUnreferencedPrivateFile(
            `${this.privateRoot}/${binding.metaRelPath}`,
            protectedPaths,
          );
        }
      }
    }

    const createdPathsMap = this.state.reviewCreatedPaths ?? {};
    const createdPathEntries = Object.entries(createdPathsMap);

    if (createdPathEntries.length > MAX_PERSISTED_REVIEW_PATHS) {
      const protectedHashes = new Set<string>();

      for (const item of this.state.reviewOutbox ?? []) {
        protectedHashes.add(item.fileSha256);
      }

      const evictable = createdPathEntries
        .filter(
          ([path, rec]) =>
            !protectedHashes.has(rec.sha256) &&
            path !== this.reviewFile?.path &&
            path !== this.activePage?.filePath,
        )
        .sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));

      const excess = createdPathEntries.length - MAX_PERSISTED_REVIEW_PATHS;

      for (let i = 0; i < Math.min(excess, evictable.length); i++) {
        const entry = evictable[i];

        if (entry) {
          delete createdPathsMap[entry[0]];
        }
      }
    }

    const writtenPdfsMap = this.state.localWrittenPdfs ?? {};
    const writtenPdfEntries = Object.entries(writtenPdfsMap);

    if (writtenPdfEntries.length > MAX_PERSISTED_REVIEW_PATHS) {
      const protectedHashes = new Set<string>();
      const protectedFilePaths = new Set<string>();

      for (const item of this.state.reviewOutbox ?? []) {
        protectedHashes.add(item.fileSha256);

        if (item.sourcePath) {
          protectedFilePaths.add(normalizeDevicePath(item.sourcePath));
        }
      }

      const evictable = writtenPdfEntries
        .filter(
          ([path, rec]) =>
            !protectedHashes.has(rec.sha256) &&
            !protectedFilePaths.has(path) &&
            path !== this.reviewFile?.path &&
            path !== this.activePage?.filePath,
        )
        .sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));

      const excess = writtenPdfEntries.length - MAX_PERSISTED_REVIEW_PATHS;

      for (let i = 0; i < Math.min(excess, evictable.length); i++) {
        const entry = evictable[i];

        if (entry) {
          delete writtenPdfsMap[entry[0]];
        }
      }
    }

    // Keep recentReviews compact: no prompt records, and drop promptIds no longer in activePrompts.
    if (Array.isArray(this.state.recentReviews) && this.state.recentReviews.length > 0) {
      const activeIds = new Set(Object.keys(this.state.activePrompts));
      const compacted: PersistedRecentReview[] = [];

      for (const raw of this.state.recentReviews) {
        const normalized = normalizePersistedRecentReview(raw);

        if (!normalized) {
          continue;
        }

        const { summary } = normalized;

        if (summary.promptIds) {
          const keptIds = summary.promptIds.filter((id) => activeIds.has(id));

          if (keptIds.length > 0) {
            summary.promptIds = keptIds;
          } else {
            delete summary.promptIds;
          }
        }

        compacted.push(summary);

        if (compacted.length >= MAX_PERSISTED_RECENT_REVIEWS) {
          break;
        }
      }

      this.state.recentReviews = compacted;
    }
  }

  private async cleanupPendingPrivateDeletes(): Promise<void> {
    const pending = this.state.pendingPrivateDeletes ?? [];

    if (!this.privateRoot || pending.length === 0) {
      return;
    }

    const protectedPaths = this.collectOutboxProtectedPaths();
    const normRoot = normalizeDevicePath(this.privateRoot).replace(/\/+$/, "");
    const stillPending: string[] = [];

    for (const rel of pending) {
      if (!rel) {
        continue;
      }

      const normAbs = normalizeDevicePath(`${normRoot}/${rel}`);

      if (protectedPaths.has(normAbs)) {
        continue;
      }

      try {
        await this.storage.deletePrivateFile(this.privateRoot, rel);
      } catch {
        stillPending.push(rel);
      }
    }

    if (stillPending.length !== pending.length) {
      this.state.pendingPrivateDeletes = stillPending;
      await this.persist().catch(() => {});
    }
  }

  private async persist(): Promise<void> {
    if (!this.privateRoot || !this.initialized || this.stateLoadFailed) {
      throw new Error(
        "Local state is uninitialized or unreadable: write blocked to protect saved data.",
      );
    }

    await this.pruneStateForPersistence();
    const serialized = JSON.stringify(this.state);

    if (utf8ByteLength(serialized) > MAX_PRIVATE_TEXT_BYTES) {
      throw new Error("Local state exceeds the 4 MB limit and cannot be saved safely.");
    }

    if (!(await this.storage.writePrivateText(this.privateRoot, STATE_REL_PATH, serialized))) {
      throw new Error("Could not save Manual state.");
    }
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.doInit().catch((err) => {
      this.initPromise = null;
      this.stateLoadFailed = true;
      this.setBanner("error", getErrorMessage(err, "Could not load saved settings."));
      throw err;
    });

    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    const rawPluginDir = await this.host.getPluginDirPath();

    if (!rawPluginDir || !rawPluginDir.trim()) {
      throw new Error("Plugin private directory (PluginManager.getPluginDirPath) is unavailable.");
    }

    const normalizedPluginDir = normalizeDevicePath(rawPluginDir).replace(/\/+$/, "");

    if (!normalizedPluginDir || normalizedPluginDir === "/") {
      throw new Error("Invalid plugin private directory path.");
    }

    // Confine all private state inside Supernote's Default Accessible Scope: files/plugins/<pluginID>/data.
    this.privateRoot = `${normalizedPluginDir}/data`;

    const roots = await this.storage.getStorageRoots();
    this.externalRoot = normalizeDevicePath(roots?.externalStorageDir || "/storage/emulated/0");

    let raw: string | null;

    try {
      raw = await this.storage.readPrivateText(this.privateRoot, STATE_REL_PATH);
    } catch (err) {
      const detail = getErrorMessage(err, "read error");
      throw new Error(`Could not read local state (${detail}). Saved data was not cleared.`);
    }

    if (raw !== null) {
      let parsed: Partial<PersistedState>;

      try {
        parsed = JSON.parse(raw) as Partial<PersistedState>;
      } catch {
        throw new Error(
          "Local state is corrupted: load blocked to avoid overwriting the outbox or bindings.",
        );
      }

      if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
        throw new Error("Unsupported local state version: load blocked to protect saved data.");
      }

      const auth = parsed.auth ?? null;

      const lastAccount =
        parsed.lastAccount ?? (auth ? { origin: auth.origin, deviceId: auth.deviceId } : null);

      const rawBindings =
        parsed.bindings && typeof parsed.bindings === "object" ? parsed.bindings : {};

      const normalizedBindings: Record<string, PageBinding> = {};

      for (const [key, b] of Object.entries(rawBindings)) {
        if (!b || typeof b !== "object") continue;

        const slotKey =
          typeof b.notePath === "string" && typeof b.page === "number"
            ? computePageSlotKey(b.notePath, b.page)
            : key;

        normalizedBindings[slotKey] = {
          ...b,
          slotKey,
        };
      }

      const rawRecentReviews = Array.isArray(parsed.recentReviews) ? parsed.recentReviews : [];

      const normalizedRecent: Array<{
        summary: PersistedRecentReview;
        legacyPrompts: PromptRecord[];
      }> = [];

      for (const entry of rawRecentReviews) {
        const normalized = normalizePersistedRecentReview(entry);

        if (normalized) {
          normalizedRecent.push(normalized);
        }

        if (normalizedRecent.length >= MAX_PERSISTED_RECENT_REVIEWS) {
          break;
        }
      }

      const activePrompts =
        parsed.activePrompts && !Array.isArray(parsed.activePrompts) ? parsed.activePrompts : {};

      this.state = {
        version: 1,
        auth,
        lastAccount,
        bindings: normalizedBindings,
        recentNotes: Array.isArray(parsed.recentNotes) ? parsed.recentNotes : [],
        outbox: Array.isArray(parsed.outbox) ? parsed.outbox : [],
        activePrompts,
        cachedSectionPngs:
          parsed.cachedSectionPngs && typeof parsed.cachedSectionPngs === "object"
            ? parsed.cachedSectionPngs
            : {},
        cachedPromptImages:
          parsed.cachedPromptImages && typeof parsed.cachedPromptImages === "object"
            ? parsed.cachedPromptImages
            : {},
        reviewFiles: asRecordOrEmpty(parsed.reviewFiles),
        openedRevisions: openedRevisions(parsed),
        reviewCreatedPaths: asRecordOrEmpty(parsed.reviewCreatedPaths),
        localWrittenPdfs: asRecordOrEmpty(parsed.localWrittenPdfs),
        reviewOutbox: Array.isArray(parsed.reviewOutbox) ? parsed.reviewOutbox : [],
        reviewSequences: Object.fromEntries(
          Object.entries(asRecordOrEmpty(parsed.reviewSequences)).filter(([, sequence]) =>
            isReviewSequence(sequence),
          ),
        ),
        pendingPrivateDeletes: Array.isArray(parsed.pendingPrivateDeletes)
          ? parsed.pendingPrivateDeletes.filter((p) => Boolean(p))
          : [],
        recentReviews: normalizedRecent.map((n) => n.summary),
      };

      const queue = this.state.reviewOutbox ?? [];

      for (const item of queue) {
        // An in-flight request did not survive process death. Preserve its IDs and
        // submitAttempted flag so the next delivery checks the original receipt.
        if (item.state === "sending") item.state = "pending";
      }

      await assignReviewSequences(this.state, queue, this.storage, this.privateRoot);

      this.reviews = normalizedRecent.map((n) =>
        hydratePersistedRecentReview(n.summary, activePrompts, n.legacyPrompts),
      );

      // Seed the account-free written-PDF safety record from older persisted state if absent.
      const seededWritten = this.state.localWrittenPdfs ?? {};

      for (const [path, rec] of Object.entries(this.state.reviewCreatedPaths ?? {})) {
        if (!seededWritten[path] && rec?.sha256) {
          seededWritten[path] = { sha256: rec.sha256, updatedAt: rec.updatedAt };
        }
      }

      this.state.localWrittenPdfs = seededWritten;
    }

    if (this.stateLoadFailed) {
      this.banner = null;
      this.stateLoadFailed = false;
    }

    this.initialized = true;
    await this.cleanupPendingPrivateDeletes();
    this.emit();
  }

  async checkPermissions(): Promise<{ internet: number; fileRead: number; fileWrite: number }> {
    const [internet, fileRead, fileWrite] = await Promise.all([
      this.host.hasPermission(PERM_INTERNET).catch(() => 0),
      this.host.hasPermission(PERM_FILE_READ).catch(() => 0),
      this.host.hasPermission(PERM_FILE_WRITE).catch(() => 0),
    ]);

    return { internet, fileRead, fileWrite };
  }

  async ensurePermission(permission: string, rationale: string): Promise<boolean> {
    const current = await this.host.hasPermission(permission).catch(() => 0);

    if (current > 0) {
      return true;
    }

    const granted = await this.host.requestPermission(permission, rationale).catch(() => 0);

    return granted === 1 || granted === 2;
  }

  private async invalidateAccountDataKeepingOutbox(): Promise<void> {
    const protectedPaths = this.collectOutboxProtectedPaths();

    for (const info of Object.values(this.state.cachedSectionPngs)) {
      await this.tryDeleteUnreferencedPrivateFile(info.path, protectedPaths);
    }

    for (const imgPath of Object.values(this.state.cachedPromptImages)) {
      await this.tryDeleteUnreferencedPrivateFile(imgPath, protectedPaths);
    }

    for (const binding of Object.values(this.state.reviewFiles ?? {})) {
      if (this.privateRoot) {
        await this.tryDeleteUnreferencedPrivateFile(
          `${this.privateRoot}/${binding.metaRelPath}`,
          protectedPaths,
        );
        await this.tryDeleteUnreferencedPrivateFile(
          `${this.privateRoot}/${binding.fingerprintsRelPath}`,
          protectedPaths,
        );
      }
    }

    this.state.bindings = {};
    this.state.activePrompts = {};
    this.state.cachedSectionPngs = {};
    this.state.cachedPromptImages = {};
    this.state.recentNotes = [];
    this.state.reviewFiles = {};
    this.state.openedRevisions = {};
    this.state.reviewCreatedPaths = {};
    this.state.recentReviews = [];

    this.projects = [];
    this.documents = [];
    this.activeDocumentDetail = null;
    this.activeRevisionView = null;
    this.previousRevisionView = null;
    this.activeSession = null;
    this.pendingProjectPick = null;
    this.blockedDocNotice = null;
    this.reviewFile = null;
    this.reviewSender.reset();
    this.reviews = [];

    if (this.activePage) {
      this.activePage = { ...this.activePage, binding: null };
    }
  }

  async pairDevice(rawOrigin: string, code: string, deviceName = "Nomad"): Promise<AuthState> {
    await this.init();

    return this.runSerialized(async () => {
      const hasNet = await this.ensurePermission(
        PERM_INTERNET,
        "Manual needs HTTPS network access to pair this device with the server.",
      );

      if (!hasNet) {
        throw new Error(
          "Network permission denied. Enable INTERNET in Manual > ••• > Device > Advanced.",
        );
      }

      const releaseBusy = this.beginBusy(false);
      this.emit();

      try {
        const auth = await this.api.pair(rawOrigin, code, deviceName);
        const prevIdentity = this.state.auth ?? this.state.lastAccount ?? null;
        const accountChanged = prevIdentity !== null && !isSameOriginAndDevice(prevIdentity, auth);

        // Protect outbox items from any other origin/device BEFORE touching other state.
        // Pairing always mints a brand-new deviceId on the server, so queued items from a
        // previous/revoked pairing are NEVER transferred to the new account.
        for (const item of this.state.outbox) {
          if (!isSameOriginAndDevice(item, auth)) {
            item.state = "blocked_origin_mismatch";
            item.lastError =
              "Blocked: created before re-pairing or on another server/device. It will not be transferred to the new account: remove it from the outbox and re-send from the original sheet.";
          }
        }

        for (const reviewItem of this.state.reviewOutbox ?? []) {
          if (!isSameOriginAndDevice(reviewItem, auth)) {
            reviewItem.state = "blocked_origin_mismatch";
            reviewItem.lastError =
              "Blocked: created before re-pairing or on another workspace. It will not be transferred to the new account: remove it from the outbox and send again from the PDF.";
          }
        }

        // Invalidate bindings/caches/prompts/active views when switching origin or deviceId.
        if (accountChanged) {
          await this.invalidateAccountDataKeepingOutbox();
        }

        this.cancelPoll();
        this.state.auth = auth;
        this.state.lastAccount = { origin: auth.origin, deviceId: auth.deviceId };

        await this.persist();

        let syncWarning: string | null = null;

        try {
          this.projects = await this.api.listProjects(auth);
          this.documents = await this.api.listDocuments(auth);
        } catch (err) {
          if (err instanceof ManualApiError && err.isAuthRevoked) {
            auth.revoked = true;
            await this.persist();
            throw err;
          }

          syncWarning = getErrorMessage(err, "could not sync projects/plans");
        }

        if (syncWarning) {
          this.setBanner(
            "warn",
            `Paired with ${auth.origin.replace(/^https?:\/\//i, "")}, but initial sync failed (${syncWarning}).`,
          );
        } else {
          this.setBanner("ok", `Paired with ${auth.origin.replace(/^https?:\/\//i, "")}`);
        }

        return auth;
      } finally {
        releaseBusy(false);
        this.emit();
      }
    });
  }

  async unpairDevice(): Promise<void> {
    await this.init();

    return this.runSerialized(async () => {
      if (this.state.auth) {
        this.state.lastAccount = {
          origin: this.state.auth.origin,
          deviceId: this.state.auth.deviceId,
        };
      }

      this.cancelPoll();
      this.state.auth = null;
      this.projects = [];
      this.documents = [];
      this.activeDocumentDetail = null;
      this.activeRevisionView = null;
      this.previousRevisionView = null;
      this.activeSession = null;
      this.pendingProjectPick = null;
      this.blockedDocNotice = null;
      this.reviewFile = null;
      this.reviewSender.reset();
      this.reviews = [];
      this.state.recentReviews = [];

      if (this.activePage) {
        this.activePage = { ...this.activePage, binding: null };
      }

      await this.persist();
      this.setBanner("info", "Device unpaired. Queued items will not be sent to another server.");
    });
  }

  async checkServerHealth(
    rawOrigin: string,
  ): Promise<{ ok: boolean; name: string; version: string }> {
    const hasNet = await this.ensurePermission(
      PERM_INTERNET,
      "Manual needs HTTPS network access to check the server connection.",
    );

    if (!hasNet) {
      throw new Error("INTERNET permission is required to check the server.");
    }

    return this.api.checkHealth(rawOrigin);
  }

  async refreshActivePage(): Promise<ActivePageContext | null> {
    await this.init();

    return this.runSerialized(() => this.refreshActivePageUnlocked());
  }

  private async refreshActivePageUnlocked({
    identifyForReview = true,
  } = {}): Promise<ActivePageContext | null> {
    const pathResp = await this.host.getCurrentFilePath();
    const pageResp = await this.host.getCurrentPageNum();

    if (
      !pathResp?.success ||
      !pathResp.result ||
      !pageResp?.success ||
      typeof pageResp.result !== "number"
    ) {
      this.activePage = null;
      this.reviewFile = null;
      this.emit();

      return null;
    }

    const filePath = normalizeDevicePath(pathResp.result);
    const page = pageResp.result;
    const fileKind = detectFileKind(filePath);
    const slotKey = computePageSlotKey(filePath, page);

    // Do NOT guess 1404x1872 when getPageSize fails; leave width/height undefined.
    let width: number | undefined;
    let height: number | undefined;
    const sizeResp = await this.host.getPageSize(filePath, page).catch(() => null);

    if (
      sizeResp?.success &&
      sizeResp.result &&
      Number.isFinite(sizeResp.result.width) &&
      Number.isFinite(sizeResp.result.height) &&
      sizeResp.result.width > 0 &&
      sizeResp.result.height > 0
    ) {
      width = sizeResp.result.width;
      height = sizeResp.result.height;
    }

    let totalPages: number | undefined;

    if (fileKind === "NOTE") {
      const totalResp = await this.host.getNoteTotalPageNum(filePath).catch(() => null);

      if (
        totalResp?.success &&
        typeof totalResp.result === "number" &&
        Number.isInteger(totalResp.result) &&
        totalResp.result >= 1
      ) {
        totalPages = totalResp.result;
      }
    }

    let binding: PageBinding | null = this.state.bindings[slotKey] ?? null;

    if (fileKind === "DOC" && binding?.fileSha256) {
      const hashed = await this.storage.sha256File(filePath).catch(() => null);

      if (!hashed || hashed.sha256 !== binding.fileSha256) {
        binding = null;
      }
    }

    const { bindingUncertain, structureChanged } = evaluateBindingCertainty(
      fileKind,
      page,
      totalPages,
      binding,
    );

    // Clear stale document/session views if the user switched to a page bound to another document/session.
    if (binding?.documentId && this.activeDocumentDetail?.id !== binding.documentId) {
      this.activeDocumentDetail = null;
      this.activeRevisionView = null;
      this.previousRevisionView = null;
    }

    if (binding?.sessionId && this.activeSession && this.activeSession.id !== binding.sessionId) {
      this.activeSession = null;

      if (this.activeDocumentDetail && this.activeDocumentDetail.sessionId !== binding.sessionId) {
        this.activeDocumentDetail = null;
        this.activeRevisionView = null;
        this.previousRevisionView = null;
      }
    }

    this.activePage = {
      filePath,
      fileName: basenameOf(filePath),
      fileKind,
      page,
      slotKey,
      pageKey: binding?.pageKey ?? null,
      totalPages,
      bindingUncertain,
      structureChanged,
      width,
      height,
      binding,
    };

    // Send review verifies this same open path immediately, then checks the PDF again after capture.
    if (identifyForReview && fileKind === "DOC" && this.state.auth && !this.state.auth.revoked) {
      const passiveId = await identifyOpenReviewPdf({
        host: this.host,
        auth: this.state.auth,
        filePath,
        storage: this.storage,
        api: this.api,
        state: this.state,
        privateRoot: this.privateRoot,
        persist: () => this.persist(),
        now: this.now,
        allowServerLookup: false,
      }).catch(() => null);

      if (passiveId && passiveId.status === "identified") {
        const docSummary = this.documents.find((d) => d.id === passiveId.binding.documentId);

        const latestRev = Math.max(
          passiveId.binding.latestRevision,
          docSummary?.latestRevision ?? passiveId.binding.latestRevision,
        );

        if (
          this.activeDocumentDetail &&
          this.activeDocumentDetail.id !== passiveId.binding.documentId
        ) {
          this.activeDocumentDetail = null;
          this.activeRevisionView = null;
          this.previousRevisionView = null;
        }

        this.reviewFile = {
          path: filePath,
          title: passiveId.binding.title,
          documentId: passiveId.binding.documentId,
          revision: passiveId.binding.revision,
          latestRevision: latestRev,
          pageCount: passiveId.binding.pageCount,
        };
      } else {
        this.reviewFile = null;

        if (passiveId?.status === "file_changed" && this.activePage.binding?.mode === "section") {
          this.activePage = { ...this.activePage, pageKey: null, binding: null };
        }
      }
    } else {
      this.reviewFile = null;
    }

    this.recordRecentNote({
      notePath: filePath,
      fileKind,
      label: binding?.sectionTitle
        ? `${binding.docTitle ?? "Plan"} · ${binding.sectionTitle} (v${binding.revision ?? 1})`
        : `${basenameOf(filePath)} · p.${page + 1}`,
      documentId: binding?.documentId,
      revision: binding?.revision,
      sectionId: binding?.sectionId,
      sessionId: binding?.sessionId,
      lastOpenedAt: new Date(this.now()).toISOString(),
      promptIds: [],
    });

    await this.persist();
    this.emit();

    return this.activePage;
  }

  private async isActivePageStill(expected: ActivePageContext): Promise<boolean> {
    const pathResp = await this.host.getCurrentFilePath().catch(() => null);
    const pageResp = await this.host.getCurrentPageNum().catch(() => null);

    if (
      !pathResp?.success ||
      !pathResp.result ||
      !pageResp?.success ||
      typeof pageResp.result !== "number"
    ) {
      return false;
    }

    const currentPath = normalizeDevicePath(pathResp.result);

    return currentPath === expected.filePath && pageResp.result === expected.page;
  }

  private recordRecentNote(entry: RecentNoteEntry): void {
    const existing = this.state.recentNotes.find((r) => r.notePath === entry.notePath);

    if (existing) {
      existing.lastOpenedAt = entry.lastOpenedAt;

      if (entry.label) existing.label = entry.label;

      if (entry.documentId) existing.documentId = entry.documentId;

      if (entry.revision) existing.revision = entry.revision;

      if (entry.sectionId) existing.sectionId = entry.sectionId;

      if (entry.sessionId) existing.sessionId = entry.sessionId;
    } else {
      this.state.recentNotes.unshift(entry);

      if (this.state.recentNotes.length > 25) {
        this.state.recentNotes.length = 25;
      }
    }
  }

  /**
   * Handles explicit user send gesture ("Send" sidebar button or Lasso "Send" button).
   * Never invoked on individual pen strokes or approvals.
   */
  async sendGesture(kind: PromptKind, opts: SendGestureOptions = {}): Promise<SendGestureResult> {
    await this.init();

    return this.runSerialized(() => this.sendGestureUnlocked(kind, opts));
  }

  private async sendGestureUnlocked(
    kind: PromptKind,
    opts: SendGestureOptions = {},
  ): Promise<SendGestureResult> {
    this.blockedDocNotice = null;
    const pendingPick = this.pendingProjectPick;

    if (!this.state.auth) {
      const msg = "Open Plugins > Manual and pair this device first.";
      this.setBanner("warn", msg);

      return { outcome: "auth_required", message: msg };
    }

    if (this.state.auth.revoked) {
      const msg =
        "Token revoked: pair this device again in Manual, then re-send from the original sheet.";

      this.setBanner("error", msg);

      return { outcome: "auth_required", message: msg };
    }

    const hasRead = await this.ensurePermission(
      PERM_FILE_READ,
      "Manual reads the current page to capture your drawing.",
    );

    const hasNet = await this.ensurePermission(
      PERM_INTERNET,
      "Manual sends your drawing to the Manual server over HTTPS.",
    );

    if (!hasRead || !hasNet) {
      const msg = "FILE:READ and INTERNET permissions are required to send your drawing.";
      this.setBanner("error", msg);

      return { outcome: "permission_denied", message: msg };
    }

    const ctx = await this.refreshActivePageUnlocked();

    if (!ctx) {
      const msg = "Open a note or document before sending.";
      this.setBanner("warn", msg);

      return { outcome: "error", message: msg };
    }

    const isConfirmingChoice = Boolean(opts.projectKey || opts.continueBinding);

    // Block if the active page changed between destination picker opening and confirmation.
    const expectedSlotKey =
      opts.expectedSlotKey ?? (isConfirmingChoice ? pendingPick?.context.slotKey : undefined);

    if (
      (expectedSlotKey && ctx.slotKey !== expectedSlotKey) ||
      (isConfirmingChoice &&
        pendingPick &&
        (ctx.filePath !== pendingPick.context.filePath || ctx.page !== pendingPick.context.page))
    ) {
      this.pendingProjectPick = null;

      const msg =
        isConfirmingChoice || this.toolbarSend
          ? "The active page changed while choosing a destination. Return to the page you want and try again."
          : "The page changed. Go to the page you want and tap ••• > Send this page again.";

      this.setBanner("warn", msg);

      return { outcome: "error", message: msg };
    }

    if (opts.continueBinding && opts.projectKey) {
      const msg =
        "Invalid destination choice: either continue the existing session or start a new one.";

      this.setBanner("error", msg);

      return { outcome: "error", message: msg };
    }

    let reviewPageBinding: {
      documentId: string;
      revision: number;
      sectionId: string;
      sessionId: string;
      docTitle: string;
      sectionTitle: string;
      pageCount: number;
      fileSha256: string;
    } | null = null;

    let currentDocSha256: string | null = null;

    if (ctx.fileKind === "DOC") {
      currentDocSha256 =
        (await this.storage.sha256File(ctx.filePath).catch(() => null))?.sha256 ?? null;
    }

    if (ctx.fileKind === "DOC" && !opts.projectKey && !opts.continueBinding) {
      const idRes = await identifyOpenReviewPdf({
        host: this.host,
        auth: this.state.auth,
        filePath: ctx.filePath,
        storage: this.storage,
        api: this.api,
        state: this.state,
        privateRoot: this.privateRoot,
        persist: () => this.persist(),
        now: this.now,
        allowServerLookup: true,
      }).catch(() => null);

      if (idRes && idRes.status === "auth_required") {
        this.setBanner("error", idRes.message);

        return { outcome: "auth_required", message: idRes.message };
      }

      if (idRes && idRes.status === "identified") {
        currentDocSha256 = idRes.sha256;

        this.reviewFile = {
          path: ctx.filePath,
          title: idRes.binding.title,
          documentId: idRes.binding.documentId,
          revision: idRes.binding.revision,
          latestRevision: idRes.binding.latestRevision,
          pageCount: idRes.binding.pageCount,
        };

        const pageEntry = idRes.pages.find((p) => p.page === ctx.page) ?? null;

        if (pageEntry) {
          reviewPageBinding = {
            documentId: idRes.binding.documentId,
            revision: idRes.binding.revision,
            sectionId: pageEntry.sectionId,
            sessionId: idRes.binding.sessionId,
            docTitle: idRes.binding.title,
            sectionTitle: pageEntry.sectionTitle,
            pageCount: idRes.binding.pageCount ?? idRes.pages.length,
            fileSha256: idRes.sha256,
          };
        }
      }
    }

    let binding = ctx.binding;

    if (ctx.fileKind === "DOC" && binding) {
      const hashMismatch =
        Boolean(binding.fileSha256) &&
        (!currentDocSha256 || currentDocSha256 !== binding.fileSha256);

      const unverifiedSection = binding.mode === "section" && !reviewPageBinding;

      if (hashMismatch || unverifiedSection) {
        binding = null;
      }
    }

    if (opts.continueBinding) {
      const expectedBindingPageKey = opts.expectedPageKey ?? pendingPick?.existingBinding?.pageKey;

      if (!binding || (expectedBindingPageKey && binding.pageKey !== expectedBindingPageKey)) {
        this.pendingProjectPick = null;

        const msg =
          "The previous binding for this page is no longer available. Choose a project again.";

        this.setBanner("warn", msg);

        return { outcome: "error", message: msg };
      }
    }

    const needsDecision =
      !reviewPageBinding &&
      ((!binding && !opts.projectKey) ||
        (Boolean(binding) && ctx.bindingUncertain && !opts.projectKey && !opts.continueBinding));

    if (needsDecision) {
      try {
        this.projects = await this.api.listProjects(this.state.auth);
      } catch (err) {
        if (err instanceof ManualApiError && err.isAuthRevoked) {
          this.state.auth.revoked = true;
          await this.persist();

          const msg =
            "Session revoked: pair Nomad again in Manual, then re-send from the original sheet.";

          this.setBanner("error", msg);

          return { outcome: "auth_required", message: msg };
        }
        // Keep cached projects if offline
      }

      const reason: PendingProjectPick["reason"] = !binding
        ? "unbound"
        : ctx.structureChanged
          ? "structure_changed"
          : "confirm_free_page";

      this.pendingProjectPick = {
        kind,
        context: ctx,
        reason,
        existingBinding: binding,
      };
      this.emit();

      const pickMessage =
        reason === "unbound"
          ? "Choose a project for this new page."
          : reason === "structure_changed"
            ? "Notebook structure changed: confirm continuing the previous session or choose a new one."
            : "Confirm destination for this free page (continue the same session or start a new one).";

      return {
        outcome: "needs_project",
        projects: [...this.projects],
        message: pickMessage,
      };
    }

    if (opts.projectKey) {
      const allowed = this.projects.some((p) => p.key === opts.projectKey);

      if (this.projects.length > 0 && !allowed) {
        const msg = "Project is not in the server allowlist.";
        this.setBanner("error", msg);

        return { outcome: "error", message: msg };
      }
    }

    // NOTE capture calls PluginNoteAPI.saveCurrentNote(), which requires FILE:WRITE even after
    // a previous "Allow this time only" permission session has expired.
    if (ctx.fileKind === "NOTE") {
      const hasWrite = await this.ensurePermission(
        PERM_FILE_WRITE,
        "Manual saves the current note before capturing your latest strokes.",
      );

      if (!hasWrite) {
        const msg = "FILE:WRITE permission is required to save the current note before sending.";

        this.setBanner("error", msg);

        return { outcome: "permission_denied", message: msg };
      }
    }

    this.pendingProjectPick = null;
    const releaseBusy = this.beginBusy(false);
    this.emit();

    const clientId = generateClientId();
    let imageRelPath = `outbox/${clientId}_image.png`;
    let imageAbsPath = "";
    let pageRelPath: string | undefined;
    let pageAbsPath: string | undefined;
    let inkRelPath: string | undefined;
    let rect: PromptRect | undefined;
    let inkJson: string | undefined;
    let capturedWidth = ctx.width;
    let capturedHeight = ctx.height;
    let committedToOutbox = false;

    const cleanupUncommittedOutboxFiles = async () => {
      if (committedToOutbox) return;

      if (imageAbsPath) {
        await this.storage.deletePrivateFile(this.privateRoot, imageRelPath).catch(() => {});
      }

      if (pageRelPath) {
        await this.storage.deletePrivateFile(this.privateRoot, pageRelPath).catch(() => {});
      }

      if (inkRelPath) {
        await this.storage.deletePrivateFile(this.privateRoot, inkRelPath).catch(() => {});
      }
    };

    try {
      if (kind === "lasso") {
        const captureLassoRel = `capture/${clientId}_lasso.png`;
        const captureLassoPath = `${this.privateRoot}/${captureLassoRel}`;
        const mkOk = await this.host.makeDir(`${this.privateRoot}/capture`);

        if (!mkOk) {
          const msg = "Could not prepare temporary capture directory.";
          this.setBanner("error", msg);

          return { outcome: "error", message: msg };
        }

        try {
          const previewResp = await this.host.generateLassoPreview(captureLassoPath);

          if (!previewResp?.success || !previewResp.result?.imagePath) {
            const msg = previewResp?.error?.message || "Select strokes with Lasso first.";
            this.setBanner("error", msg);

            return { outcome: "error", message: msg };
          }

          const lassoRectResp = await this.host.getLassoRect().catch(() => null);

          const rawRect =
            lassoRectResp?.success && lassoRectResp.result
              ? lassoRectResp.result
              : previewResp.result.rect;

          if (rawRect) {
            rect = {
              x: Math.round(rawRect.left),
              y: Math.round(rawRect.top),
              width: Math.max(1, Math.round(rawRect.right - rawRect.left)),
              height: Math.max(1, Math.round(rawRect.bottom - rawRect.top)),
            };
          }

          const copiedLasso = await this.storage.copyFileToPrivate(
            previewResp.result.imagePath,
            this.privateRoot,
            imageRelPath,
          );

          imageAbsPath = copiedLasso.path;
        } finally {
          await this.storage.deletePrivateFile(this.privateRoot, captureLassoRel).catch(() => {});
        }

        // Capture full page context PNG without text recognition (when page size / capture is available).
        const pageCapture = await this.capturePagePng(ctx, clientId, "context");

        if (pageCapture.ok) {
          pageRelPath = pageCapture.relPath;
          pageAbsPath = pageCapture.absPath;
          inkJson = pageCapture.inkJson;

          if (!capturedWidth && pageCapture.width) capturedWidth = pageCapture.width;

          if (!capturedHeight && pageCapture.height) capturedHeight = pageCapture.height;
        }
      } else {
        const pageCapture = await this.capturePagePng(ctx, clientId, "primary");

        if (!pageCapture.ok) {
          if (pageCapture.blockedDoc) {
            this.blockedDocNotice = pageCapture.blockedDoc;
            this.setBanner("warn", pageCapture.blockedDoc.userMessage);

            return {
              outcome: "blocked_doc_ink",
              blockedDoc: pageCapture.blockedDoc,
              message: pageCapture.blockedDoc.userMessage,
            };
          }

          const msg = pageCapture.errorMessage || "Could not capture page.";
          this.setBanner("error", msg);

          return { outcome: "error", message: msg };
        }

        imageRelPath = pageCapture.relPath;
        imageAbsPath = pageCapture.absPath;
        inkJson = pageCapture.inkJson;

        if (!capturedWidth && pageCapture.width) capturedWidth = pageCapture.width;

        if (!capturedHeight && pageCapture.height) capturedHeight = pageCapture.height;
      }

      // Guard against page/file switches during asynchronous capture so we never send a different file.
      const docHashUnchanged =
        ctx.fileKind !== "DOC" ||
        !currentDocSha256 ||
        (await this.storage.sha256File(ctx.filePath).catch(() => null))?.sha256 ===
          currentDocSha256;

      if (!(await this.isActivePageStill(ctx)) || !docHashUnchanged) {
        await cleanupUncommittedOutboxFiles();

        const msg =
          "The active page changed during capture. Send canceled to avoid sending the wrong file.";

        this.setBanner("error", msg);

        return { outcome: "error", message: msg };
      }

      // Store ink payload in a dedicated private file instead of bloating manual-state.json.
      if (inkJson) {
        inkRelPath = `outbox/${clientId}_ink.json`;
        await this.storage.writePrivateText(this.privateRoot, inkRelPath, inkJson);
      }

      // Build target: never include local file paths or recognized text.
      // Any explicit projectKey choice starts a fresh opaque random pageKey (never reusing an old index key).
      const startingNewSession = Boolean(opts.projectKey);

      const reuseReviewSlotKey =
        reviewPageBinding &&
        binding &&
        binding.mode === "section" &&
        binding.documentId === reviewPageBinding.documentId &&
        binding.revision === reviewPageBinding.revision &&
        binding.sectionId === reviewPageBinding.sectionId
          ? binding.pageKey
          : null;

      const effectivePageKey = startingNewSession
        ? generatePageKey()
        : reviewPageBinding
          ? (reuseReviewSlotKey ?? generatePageKey())
          : (binding?.pageKey ?? generatePageKey());

      const target: PromptMeta["target"] = {
        pageKey: effectivePageKey,
      };

      if (startingNewSession && opts.projectKey) {
        target.projectKey = opts.projectKey;
      } else if (reviewPageBinding) {
        target.documentId = reviewPageBinding.documentId;
        target.revision = reviewPageBinding.revision;
        target.sectionId = reviewPageBinding.sectionId;
      } else if (
        binding?.mode === "section" &&
        binding.documentId &&
        binding.revision &&
        binding.sectionId
      ) {
        target.documentId = binding.documentId;
        target.revision = binding.revision;
        target.sectionId = binding.sectionId;
      } else if (binding?.mode === "page" && !binding.sessionId && binding.projectKey) {
        target.projectKey = binding.projectKey;
      }

      const pageAt = { fileKind: ctx.fileKind, page: ctx.page };

      const pageMeta: PromptMeta["page"] =
        capturedWidth && capturedHeight
          ? { ...pageAt, width: capturedWidth, height: capturedHeight }
          : pageAt;

      const createdAt = new Date(this.now()).toISOString();
      const unmarked = { clientId, kind, createdAt, target, page: pageMeta };
      const meta: PromptMeta = rect ? { ...unmarked, rect } : unmarked;

      // Update local slot binding (rolled back if persist fails).
      const previousSlotBinding = this.state.bindings[ctx.slotKey];

      if (startingNewSession && opts.projectKey) {
        const matchedProj = this.projects.find((p) => p.key === opts.projectKey);

        const nextBinding: PageBinding = {
          pageKey: effectivePageKey,
          slotKey: ctx.slotKey,
          mode: "page",
          fileKind: ctx.fileKind,
          page: ctx.page,
          notePath: ctx.filePath,
          projectKey: opts.projectKey,
          projectLabel: matchedProj?.label,
          noteTotalPages: ctx.totalPages,
          updatedAt: new Date(this.now()).toISOString(),
        };

        if (ctx.fileKind === "DOC" && currentDocSha256) {
          nextBinding.fileSha256 = currentDocSha256;
        }

        this.state.bindings[ctx.slotKey] = nextBinding;
      } else if (reviewPageBinding) {
        this.state.bindings[ctx.slotKey] = {
          pageKey: effectivePageKey,
          slotKey: ctx.slotKey,
          mode: "section",
          fileKind: "DOC",
          page: ctx.page,
          notePath: ctx.filePath,
          sessionId: reviewPageBinding.sessionId,
          documentId: reviewPageBinding.documentId,
          revision: reviewPageBinding.revision,
          sectionId: reviewPageBinding.sectionId,
          docTitle: reviewPageBinding.docTitle,
          sectionTitle: reviewPageBinding.sectionTitle,
          pageIndex: ctx.page,
          pageCount: reviewPageBinding.pageCount,
          fileSha256: reviewPageBinding.fileSha256,
          updatedAt: new Date(this.now()).toISOString(),
        };
      } else if (opts.continueBinding && binding && binding.mode === "page") {
        const nextBinding: PageBinding = {
          ...binding,
          slotKey: ctx.slotKey,
          noteTotalPages: ctx.totalPages ?? binding.noteTotalPages,
          updatedAt: new Date(this.now()).toISOString(),
        };

        if (ctx.fileKind === "DOC" && currentDocSha256) {
          nextBinding.fileSha256 = currentDocSha256;
        }

        this.state.bindings[ctx.slotKey] = nextBinding;
      }

      const outboxItem: OutboxItem = {
        id: clientId,
        clientId,
        origin: this.state.auth.origin,
        deviceId: this.state.auth.deviceId,
        kind,
        meta,
        imageRelPath,
        imageAbsPath,
        pageRelPath,
        pageAbsPath,
        inkRelPath,
        createdAt,
        attempts: 0,
        nextRetryAt: this.now(),
        state: "pending",
      };

      // Step 1: persist durably to private outbox BEFORE network send.
      this.state.outbox.push(outboxItem);

      try {
        await this.persist();
        committedToOutbox = true;
      } catch (persistErr) {
        const idx = this.state.outbox.findIndex((x) => x.id === outboxItem.id);

        if (idx !== -1) {
          this.state.outbox.splice(idx, 1);
        }

        if (previousSlotBinding) {
          this.state.bindings[ctx.slotKey] = previousSlotBinding;
        } else {
          delete this.state.bindings[ctx.slotKey];
        }

        await cleanupUncommittedOutboxFiles();
        throw persistErr;
      }

      // Step 2: attempt immediate delivery.
      const flush = await this.outbox.flush(this.state, this.privateRoot, () => this.persist(), {
        forceAll: true,
      });

      const delivered = flush.sent.find((s) => s.item.clientId === clientId);

      if (delivered) {
        await this.refreshActivePageUnlocked();

        const msg = delivered.replayed
          ? "Already received by the server."
          : "Drawing sent. Ask your agent to review it.";

        this.setBanner("ok", msg);

        return {
          outcome: "sent",
          prompt: delivered.prompt,
          replayed: delivered.replayed,
          message: msg,
        };
      }

      if (flush.authRevoked) {
        const msg =
          "Token revoked: pair Nomad again in Manual and re-send from the original sheet (the old outbox stays blocked and is not transferred to the new account).";

        this.setBanner("error", msg);

        return { outcome: "auth_required", outboxItem, message: msg };
      }

      const dropped = flush.dropped.find((d) => d.item.clientId === clientId);

      if (dropped) {
        const msg = formatSendPageRefusalMessage(dropped.error);
        this.setBanner("error", msg);

        return { outcome: "error", message: msg };
      }

      const msg = "Server unreachable: saved to private outbox and will retry automatically.";
      this.setBanner("warn", msg);

      return { outcome: "queued_offline", outboxItem, message: msg };
    } catch (err) {
      await cleanupUncommittedOutboxFiles();
      throw err;
    } finally {
      releaseBusy(false);
      this.emit();
    }
  }

  private async capturePagePng(
    ctx: ActivePageContext,
    clientId: string,
    role: "primary" | "context",
  ): Promise<
    | {
        ok: true;
        relPath: string;
        absPath: string;
        inkJson?: string;
        width?: number;
        height?: number;
      }
    | { ok: false; blockedDoc?: DocInkExtractionBlocked; errorMessage?: string }
  > {
    const captureDir = `${this.privateRoot}/capture`;
    const mkOk = await this.host.makeDir(captureDir);

    if (!mkOk) {
      return { ok: false, errorMessage: "Could not create capture directory." };
    }

    const suffix = role === "primary" ? "image" : "page";
    const destRel = `outbox/${clientId}_${suffix}.png`;

    if (ctx.fileKind === "NOTE") {
      const saveResp = await this.host.saveCurrentNote();

      if (!saveResp?.success) {
        return {
          ok: false,
          errorMessage: saveResp?.error?.message || "Could not save the current note.",
        };
      }

      const rawRel = `capture/${clientId}_note_${suffix}.png`;
      const rawPng = `${this.privateRoot}/${rawRel}`;

      try {
        const pngResp = await this.host.generateNotePng({
          notePath: ctx.filePath,
          page: ctx.page,
          times: 1,
          pngPath: rawPng,
          type: 1,
        });

        if (!pngResp?.success || !pngResp.result) {
          return {
            ok: false,
            errorMessage: pngResp?.error?.message || "Could not export NOTE page to PNG.",
          };
        }

        const info = await this.storage.fileInfo(rawPng);

        if (!info.exists || !info.isPng) {
          return { ok: false, errorMessage: "Generated note PNG is invalid." };
        }

        const copied = await this.storage.copyFileToPrivate(rawPng, this.privateRoot, destRel);

        return {
          ok: true,
          relPath: destRel,
          absPath: copied.path,
          width: info.width,
          height: info.height,
        };
      } finally {
        await this.storage.deletePrivateFile(this.privateRoot, rawRel).catch(() => {});
      }
    }

    // DOC path: never guess page size if getPageSize failed.
    if (
      !ctx.width ||
      !ctx.height ||
      !Number.isFinite(ctx.width) ||
      !Number.isFinite(ctx.height) ||
      ctx.width <= 0 ||
      ctx.height <= 0
    ) {
      if (role === "primary") {
        return {
          ok: false,
          blockedDoc: {
            ok: false,
            reason: "invalid_page_size",
            suggestLasso: true,
            userMessage:
              "Could not read the actual DOC page dimensions. Select your marks with Lasso and tap Send from the Lasso toolbar.",
          },
        };
      }

      // For optional lasso page context, skip generating a guessed-size base DOC image.
      return { ok: false };
    }

    // DOC path: generateCurrentDocImage may omit handwriting ink.
    const baseRel = `capture/${clientId}_doc_base_${suffix}.png`;
    const basePng = `${this.privateRoot}/${baseRel}`;

    try {
      const docResp = await this.host.generateCurrentDocImage(
        ctx.page,
        basePng,
        {
          width: Math.min(5120, Math.max(1, Math.round(ctx.width))),
          height: Math.min(5120, Math.max(1, Math.round(ctx.height))),
        },
        0,
      );

      if (!docResp?.success || !docResp.result) {
        return {
          ok: false,
          errorMessage: docResp?.error?.message || "Could not render DOC page image.",
        };
      }

      const ink = await extractDocPageInk(this.host, ctx.filePath, ctx.page, {
        width: ctx.width,
        height: ctx.height,
      });

      if (!ink.ok) {
        // For primary full-page DOC send, block and propose Lasso (generateLassoPreview).
        if (role === "primary") {
          return { ok: false, blockedDoc: ink };
        }

        // For optional lasso page context, attach the base DOC page cleanly if ink extraction was inconclusive.
        const copiedBase = await this.storage.copyFileToPrivate(basePng, this.privateRoot, destRel);

        return { ok: true, relPath: destRel, absPath: copiedBase.path };
      }

      const composited = await this.storage.compositeDocInkPng(
        basePng,
        ink.strokes,
        ctx.width,
        ctx.height,
        this.privateRoot,
        destRel,
      );

      return {
        ok: true,
        relPath: destRel,
        absPath: composited.path,
        inkJson: ink.inkJson,
        width: composited.width,
        height: composited.height,
      };
    } finally {
      await this.storage.deletePrivateFile(this.privateRoot, baseRel).catch(() => {});
    }
  }

  flushOutbox(forceAll = false): Promise<void> {
    if (!forceAll) {
      return this.init().then(() => this.runSerialized(() => this.flushOutboxUnlocked(false)));
    }

    if (this.retryFlushPromise) {
      return this.retryFlushPromise;
    }

    const wasBusy = this.busyCount > 0;
    const releaseBusy = this.beginBusy(false);
    let run!: Promise<void>;

    const finishRetry = (emitOnRelease: boolean) => {
      if (this.retryFlushPromise === run) {
        this.retryFlushPromise = null;
      }

      releaseBusy(emitOnRelease);
    };

    run = (async () => {
      try {
        await this.init();
        await this.runSerialized(async () => {
          try {
            await this.flushOutboxUnlocked(true, () => finishRetry(false));
          } finally {
            finishRetry(true);
          }
        });
      } finally {
        finishRetry(true);
      }
    })();

    this.retryFlushPromise = run;

    if (!wasBusy) {
      this.emit();
    }

    return run;
  }

  private async flushOutboxUnlocked(
    forceAll: boolean,
    onBeforeSurface?: () => void,
  ): Promise<void> {
    if (forceAll && this.state.auth && !this.state.auth.revoked) {
      const hasNet = await this.ensurePermission(
        PERM_INTERNET,
        "Manual needs HTTPS network access to retry queued sends.",
      );

      if (!hasNet) {
        onBeforeSurface?.();
        this.setBanner("warn", "INTERNET permission is required to send queued items.");

        return;
      }

      this.pollNetPromptedThisSession = false;
    }

    const res = await this.outbox.flush(this.state, this.privateRoot, () => this.persist(), {
      forceAll,
    });

    const reviewRes = await this.reviewOutbox.flush(
      this.state,
      this.privateRoot,
      () => this.persist(),
      { forceAll },
    );

    for (const sentReview of reviewRes.sent) {
      this.upsertReview(sentReview.review);
    }

    onBeforeSurface?.();

    if (reviewRes.dropped.length > 0) {
      this.reviewSender.recordDroppedReviews(reviewRes.dropped);
    }

    const allHeld = reviewRes.needsConfirmation.map((h) => toHeldReviewDetail(h));

    const promptedHeld = this.reviewSender.promptNextHeldReview(reviewRes.needsConfirmation, {
      force: forceAll,
      allHeld,
    });

    if (promptedHeld?.clearedPersistedDismissal) {
      await this.persist();
    }

    const promptActive =
      this.reviewSender.isRunning() || this.reviewSender.hasOpenPrompt() || Boolean(promptedHeld);

    const lastDeliveredReview = reviewRes.sent[reviewRes.sent.length - 1];
    const hasDroppedReviews = reviewRes.dropped.length > 0;
    const anyAuthRevoked = res.authRevoked || reviewRes.authRevoked;
    const anyBlockedOrigin = res.blockedOrigin.length + reviewRes.blockedOrigin.length > 0;

    if (promptActive) {
      this.reviewSender.attachFlushMetadata({
        held: allHeld,
        hasNewRefusals: hasDroppedReviews,
      });
    } else if (lastDeliveredReview) {
      this.reviewSender.reportDeliveredQueuedReview(lastDeliveredReview.item, {
        held: allHeld,
        cleared: lastDeliveredReview.review.cleared,
      });
    } else if (hasDroppedReviews) {
      this.reviewSender.reportDroppedQueuedReviews(reviewRes.dropped, { held: allHeld });
    } else if (reviewRes.noNewMarks[0]) {
      this.reviewSender.reportNoNewMarks(reviewRes.noNewMarks[0], allHeld);
    } else if (res.sent.length > 0) {
      this.setBanner(
        "ok",
        `${res.sent.length} ${res.sent.length === 1 ? "send" : "sends"} delivered from outbox.`,
      );
    } else if (anyAuthRevoked) {
      this.setBanner(
        "error",
        "Token revoked: pair this device again in Manual and re-send from the original sheet (the old outbox stays blocked).",
      );
    } else if (res.dropped[0]) {
      this.setBanner("error", formatSendPageRefusalMessage(res.dropped[0].error));
    } else if (anyBlockedOrigin) {
      this.setBanner(
        "warn",
        "Some outbox items belong to a previous pairing or another server and remain blocked: remove them and re-send from the original sheet.",
      );
    }

    this.emit();
  }

  async dismissOutboxItem(itemId: string): Promise<void> {
    await this.init();

    return this.runSerialized(async () => {
      await this.outbox.dismissItem(this.state, this.privateRoot, itemId, () => this.persist());
      this.emit();
    });
  }

  /**
   * Resets per-session reopen permission tracking when the plugin leaves foreground
   * so reopening after an expired one-time permission session prompts cleanly once.
   */
  onForegroundSessionEnd({ suspended = true } = {}): void {
    this.pollNetPromptedThisSession = false;
    this.inForeground = false;
    this.cancelPoll();

    // Unmount and Destroy pause panel delivery. A toolbar gesture owns its
    // delivery until its serialized work finishes, even without a panel.
    if (suspended) {
      this.reviewDeliveryActive = false;

      if (!this.toolbarSend) this.reviewSender.pauseDelivery();
    }

    this.emit();
  }

  onForegroundSessionStart(): void {
    this.inForeground = true;
    this.reviewDeliveryActive = true;
    this.emit();
  }

  private cancelPoll(): void {
    this.pollEpoch++;
    this.homeSync = null;
    this.pollPromise = null;
    this.pollPromiseIncludesPrompt = false;
  }

  async refreshOnOpen(): Promise<void> {
    const epoch = this.pollEpoch;
    await this.init();

    if (epoch !== this.pollEpoch || !this.inForeground) return;

    await Promise.all([
      this.pollOnce({ permissionPrompt: "once_per_session" }),
      this.refreshActivePage(),
    ]);
  }

  /** Coalesce duplicate opens and interval ticks within one foreground session. */
  async pollOnce(opts: PollOptions = {}): Promise<void> {
    const promptMode = opts.permissionPrompt ?? "never";
    const opening = promptMode === "once_per_session";

    const epoch = this.pollEpoch;
    await this.init();

    if (epoch !== this.pollEpoch || !this.inForeground) return;

    while (this.pollPromise) {
      if (promptMode === "never" || (opening && this.pollPromiseIncludesPrompt)) {
        return this.pollPromise;
      }

      await this.pollPromise.catch(() => {});

      if (epoch !== this.pollEpoch) return;
    }

    const auth = this.state.auth;

    if (!auth || auth.revoked) return;

    const current = () => epoch === this.pollEpoch && this.state.auth === auth;
    this.pollPromiseIncludesPrompt = promptMode !== "never";

    // Keep outbox writes serialized. The read-only Home request can wait for
    // the network without locking Open or Send. Discard replies after close or pairing.
    this.pollPromise = this.runSerialized(async () => {
      if (!current() || auth.revoked) return;

      const ready = await this.preparePoll(auth, promptMode, current);

      if (!ready || !current()) return;

      if (opening) return { update: this.updateDocuments(auth, current, true) };

      await this.updateDocuments(auth, current, false);
    })
      .then((work) => work?.update)
      .finally(() => {
        if (!current()) return;

        this.pollPromise = null;
        this.pollPromiseIncludesPrompt = false;

        if (this.homeSync === "Syncing…") {
          this.homeSync = "Sync failed";
          this.emit();
        }
      });

    if (opening) {
      this.homeSync = "Syncing…";
      this.emit();
    }

    return this.pollPromise;
  }

  private async preparePoll(
    auth: AuthState,
    promptMode: "never" | "once_per_session" | "always",
    current: () => boolean,
  ): Promise<boolean> {
    const currentNet = await this.host.hasPermission(PERM_INTERNET).catch(() => 0);

    if (!current()) return false;

    if (currentNet > 0) {
      this.pollNetPromptedThisSession = false;
    } else {
      if (promptMode === "never") {
        return false;
      }

      if (promptMode === "once_per_session" && this.pollNetPromptedThisSession) {
        return false;
      }

      const granted = await this.host
        .requestPermission(
          PERM_INTERNET,
          "Manual needs HTTPS network access to sync updates and the outbox with the server.",
        )
        .catch(() => 0);

      if (!current()) return false;

      if (granted === 1 || granted === 2) {
        this.pollNetPromptedThisSession = false;
      } else {
        this.pollNetPromptedThisSession = true;
        this.setBanner(
          "warn",
          "INTERNET permission is required to sync updates and the outbox. Enable it in Manual > ••• > Device > Advanced.",
        );

        return false;
      }
    }

    // 1. Flush any ready outbox retries (prompts and whole-plan reviews).
    const forceAll = promptMode === "once_per_session";

    const outboxFlush = await this.outbox.flush(
      this.state,
      this.privateRoot,
      () => this.persist(),
      {
        forceAll,
      },
    );

    if (!current()) return false;

    const reviewFlush = await this.reviewOutbox.flush(
      this.state,
      this.privateRoot,
      () => this.persist(),
      { forceAll },
    );

    for (const sentReview of reviewFlush.sent) {
      this.upsertReview(sentReview.review);
    }

    if (reviewFlush.dropped.length > 0) {
      this.reviewSender.recordDroppedReviews(reviewFlush.dropped);
    }

    const allHeld = reviewFlush.needsConfirmation.map((h) => toHeldReviewDetail(h));

    const canPollPrompt =
      current() &&
      this.busyCount === 0 &&
      this.reviewSender.canPollPromptHeldReview(reviewFlush.newlyNeedsConfirmation);

    const promptedHeld = canPollPrompt
      ? this.reviewSender.promptNextHeldReview(reviewFlush.needsConfirmation, { allHeld })
      : null;

    const promptActive =
      this.reviewSender.isRunning() || this.reviewSender.hasOpenPrompt() || Boolean(promptedHeld);

    const hasDroppedReviews = reviewFlush.dropped.length > 0;
    const lastDeliveredReview = reviewFlush.sent[reviewFlush.sent.length - 1];

    const hasUndismissedFinalNotice =
      this.reviewSender.notice !== null && this.reviewSender.notice.outcome !== "queued_offline";

    if (promptActive) {
      this.reviewSender.attachFlushMetadata({
        held: allHeld,
        hasNewRefusals: hasDroppedReviews,
      });
    } else if (lastDeliveredReview) {
      this.reviewSender.reportDeliveredQueuedReview(lastDeliveredReview.item, {
        held: allHeld,
        cleared: lastDeliveredReview.review.cleared,
      });
    } else if (hasDroppedReviews) {
      if (hasUndismissedFinalNotice) {
        this.reviewSender.attachFlushMetadata({ held: allHeld, hasNewRefusals: true });
      } else {
        this.reviewSender.reportDroppedQueuedReviews(reviewFlush.dropped, { held: allHeld });
      }
    } else if (reviewFlush.authRevoked || outboxFlush.authRevoked) {
      this.setBanner(
        "error",
        "Token revoked: pair this device again in Manual and re-send from the original sheet (the old outbox stays blocked).",
      );
    } else if (outboxFlush.dropped[0]) {
      this.setBanner("error", formatSendPageRefusalMessage(outboxFlush.dropped[0].error));
    } else if (reviewFlush.noNewMarks[0] && !hasUndismissedFinalNotice) {
      this.reviewSender.reportNoNewMarks(reviewFlush.noNewMarks[0], allHeld);
    } else if (allHeld.length > 0) {
      this.reviewSender.attachFlushMetadata({ held: allHeld, hasNewRefusals: false });
    }

    if (!current() || auth.revoked) {
      this.emit();

      return false;
    }

    return true;
  }

  private async updateDocuments(
    auth: AuthState,
    current: () => boolean,
    outsideQueue: boolean,
  ): Promise<void> {
    const apply = (work: () => Promise<void>) => (outsideQueue ? this.runSerialized(work) : work());

    try {
      const docs = await this.api.listDocuments(auth);

      await apply(async () => {
        if (!current() || auth.revoked) return;

        this.homeSync = null;
        await this.publishDocuments(auth, docs, current);
      });
    } catch (err) {
      if (!current()) return;

      const apiError = isErrorValue(err) && isManualApiError(err) ? err : null;

      if (apiError?.isAuthRevoked) {
        await apply(async () => {
          if (!current()) return;

          auth.revoked = true;
          await this.persist();
          this.setBanner(
            "error",
            "Token revoked: pair again in Manual, then re-send any queued items from the original sheet.",
          );
        });

        return;
      }

      if (this.homeSync === "Syncing…") {
        this.homeSync = apiError?.isNetworkError ? "Offline" : "Sync failed";
        this.emit();

        return;
      }

      if (!apiError) throw err;
    }
  }

  private async publishDocuments(
    auth: AuthState,
    docs: DocumentSummary[],
    current: () => boolean,
  ): Promise<void> {
    this.documents = docs;
    this.emit();

    if (current() && docs[0]) {
      await this.refreshReviews(auth, docs[0].id);
      this.emit();
    }

    // 2. Refresh non-terminal prompt statuses (never swallow 401 revocation).
    const pendingPrompts = Object.values(this.state.activePrompts).filter(
      (p) => p.status !== "resolved" && p.status !== "failed",
    );

    for (const p of pendingPrompts) {
      if (!current()) return;

      try {
        const updated = await this.api.getPrompt(auth, p.id);
        this.state.activePrompts[updated.id] = updated;
      } catch (err) {
        if (isErrorValue(err) && isManualApiError(err) && err.isAuthRevoked) {
          throw err;
        }
        // Transient per-prompt read failure: continue refreshing remaining state.
      }
    }

    if (!current()) return;

    if (this.reviewFile) {
      const matchedDoc = docs.find((d) => d.id === this.reviewFile?.documentId);

      if (matchedDoc) {
        this.reviewFile = {
          ...this.reviewFile,
          title: matchedDoc.title,
          latestRevision: Math.max(this.reviewFile.latestRevision, matchedDoc.latestRevision),
        };
      }
    }

    // 4. Refresh session & active document scoped strictly to active page/session.
    const binding = this.activePage?.binding ?? null;
    const sessionId = binding?.sessionId;

    if (sessionId) {
      try {
        this.activeSession = await this.api.getSession(auth, sessionId);

        for (const p of this.activeSession.prompts) {
          this.state.activePrompts[p.id] = p;
        }
      } catch (err) {
        if (isErrorValue(err) && isManualApiError(err) && err.isAuthRevoked) {
          throw err;
        }
      }
    } else {
      this.activeSession = null;
    }

    if (!current()) return;

    const activeDetail = this.activeDocumentDetail;

    const existingActiveDoc =
      activeDetail &&
      docs.some((d) => d.id === activeDetail.id) &&
      (!sessionId || activeDetail.sessionId === sessionId)
        ? activeDetail.id
        : undefined;

    const targetDocId =
      binding?.documentId ??
      this.reviewFile?.documentId ??
      (sessionId ? docs.find((d) => d.sessionId === sessionId)?.id : undefined) ??
      existingActiveDoc;

    if (targetDocId && docs.find((doc) => doc.id === targetDocId)?.kind !== "pdf") {
      await this.loadDocumentUnlocked(
        targetDocId,
        binding?.revision ?? this.reviewFile?.revision,
        targetDocId === docs[0]?.id,
        current,
      );
    } else {
      this.activeDocumentDetail = null;
      this.activeRevisionView = null;
      this.previousRevisionView = null;
      await this.persist();
      this.emit();
    }
  }

  async loadDocument(documentId: string, compareRevision?: number): Promise<RevisionView | null> {
    await this.init();

    return this.runSerialized(async () => {
      if (this.state.auth && !this.state.auth.revoked) {
        const hasNet = await this.ensurePermission(
          PERM_INTERNET,
          "Manual needs HTTPS network access to load the plan from the server.",
        );

        if (!hasNet) {
          throw new Error("INTERNET permission is required to load the plan.");
        }

        this.pollNetPromptedThisSession = false;
      }

      return this.loadDocumentUnlocked(documentId, compareRevision);
    });
  }

  private async loadDocumentUnlocked(
    documentId: string,
    compareRevision?: number,
    reviewsAlreadyFetched = false,
    current: () => boolean = () => true,
  ): Promise<RevisionView | null> {
    const auth = this.state.auth;

    if (!auth || auth.revoked) {
      return null;
    }

    const detail = await this.api.getDocument(auth, documentId);

    if (!current()) return null;

    const latest = await this.api.getRevision(auth, documentId, "latest");

    if (!current()) return null;

    this.activeDocumentDetail = detail;
    this.activeRevisionView = latest;

    if (compareRevision && compareRevision !== latest.revision) {
      try {
        this.previousRevisionView = await this.api.getRevision(auth, documentId, compareRevision);
      } catch (err) {
        if (err instanceof ManualApiError && err.isAuthRevoked) throw err;
        this.previousRevisionView = null;
      }
    } else if (latest.revision > 1) {
      try {
        this.previousRevisionView = await this.api.getRevision(
          auth,
          documentId,
          latest.revision - 1,
        );
      } catch (err) {
        if (err instanceof ManualApiError && err.isAuthRevoked) throw err;
        this.previousRevisionView = null;
      }
    } else {
      this.previousRevisionView = null;
    }

    // Download & cache section PNGs for the latest revision (immutable by URL).
    for (const section of latest.sections ?? []) {
      if (!current()) return null;

      try {
        await this.ensureSectionPngCachedUnlocked(
          documentId,
          latest.revision,
          section.id,
          section.png,
          false,
        );
      } catch (err) {
        if (err instanceof ManualApiError && err.isAuthRevoked) throw err;
      }

      // Cache newest sent ink images for annotations on this section when missing locally.
      const newestAnnotations = [...section.annotations]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 3);

      for (const ann of newestAnnotations) {
        if (!current()) return null;

        if (!this.state.cachedPromptImages[ann.id]) {
          const rel = `history/prompt_${makeUniqueFileToken(ann.id, "prompt")}.png`;

          try {
            const dl = await this.api.downloadSectionPng(
              auth,
              `/v1/device/prompts/${encodeURIComponent(ann.id)}/image`,
              this.storage,
              this.privateRoot,
              rel,
            );

            this.state.cachedPromptImages[ann.id] = dl.path;
          } catch (err) {
            if (err instanceof ManualApiError && err.isAuthRevoked) throw err;
          }
        }
      }
    }

    // Also cache section PNGs for the previous revision so "Original" preview works after reopen.
    if (this.previousRevisionView) {
      for (const prevSection of this.previousRevisionView.sections ?? []) {
        if (!current()) return null;

        try {
          await this.ensureSectionPngCachedUnlocked(
            documentId,
            this.previousRevisionView.revision,
            prevSection.id,
            prevSection.png,
            false,
          );
        } catch (err) {
          if (err instanceof ManualApiError && err.isAuthRevoked) throw err;
        }
      }
    }

    if (!current()) return null;

    if (!reviewsAlreadyFetched) await this.refreshReviews(auth, documentId);

    await this.persist();
    this.emit();

    return latest;
  }

  private async refreshReviews(auth: AuthState, documentId: string): Promise<void> {
    // Refresh reviews list for the active document and merge with other plans' recent reviews.
    try {
      const freshDocReviews = await this.api.listReviews(auth, documentId);
      const otherDocReviews = this.reviews.filter((r) => r.documentId !== documentId);
      this.reviews = [...freshDocReviews, ...otherDocReviews].slice(
        0,
        MAX_PERSISTED_RECENT_REVIEWS,
      );

      const existingTitles = new Map<string, string>();

      for (const rec of this.state.recentReviews ?? []) {
        if (rec.title) {
          existingTitles.set(rec.id, rec.title);
        }
      }

      const activeIds = new Set(Object.keys(this.state.activePrompts));

      this.state.recentReviews = this.reviews
        .filter((r) => r.state === "submitted")
        .slice(0, MAX_PERSISTED_RECENT_REVIEWS)
        .map((r) =>
          toPersistedRecentReview(r, {
            title: this.resolveReviewTitle(r.documentId) ?? existingTitles.get(r.id),
            activePromptIds: activeIds,
          }),
        );
    } catch (err) {
      if (isErrorValue(err) && isManualApiError(err) && err.isAuthRevoked) {
        throw err;
      }

      // Unreachable or too old a server: keep what is known.
    }
  }

  async ensureSectionPngCached(
    documentId: string,
    revision: number,
    sectionId: string,
    relativePngUrl: string,
  ): Promise<{ path: string; width: number; height: number }> {
    await this.init();

    return this.runSerialized(() =>
      this.ensureSectionPngCachedUnlocked(documentId, revision, sectionId, relativePngUrl, true),
    );
  }

  private async ensureSectionPngCachedUnlocked(
    documentId: string,
    revision: number,
    sectionId: string,
    relativePngUrl: string,
    persistNow: boolean,
  ): Promise<{ path: string; width: number; height: number }> {
    const auth = this.state.auth;

    if (!auth || auth.revoked) {
      throw new Error("Not paired");
    }

    const existing = this.state.cachedSectionPngs[relativePngUrl];

    if (existing) {
      const info = await this.storage.fileInfo(existing.path).catch(() => null);

      if (info && info.exists && info.isPng) {
        return existing;
      }

      delete this.state.cachedSectionPngs[relativePngUrl];
    }

    const relPath = `sections/${makeUniqueFileToken(documentId, "doc")}_r${revision}_${makeUniqueFileToken(sectionId, "section")}.png`;

    const dl = await this.api.downloadSectionPng(
      auth,
      relativePngUrl,
      this.storage,
      this.privateRoot,
      relPath,
    );

    const entry = { path: dl.path, width: dl.width, height: dl.height };
    this.state.cachedSectionPngs[relativePngUrl] = entry;

    if (persistNow) {
      await this.persist();
    }

    return entry;
  }

  /**
   * Finds a previously created, completely bound, and verified multi-page note for this
   * exact (documentId, revision, sectionId, sessionId). Never returns unknown, partial,
   * or mismatched files.
   */
  private async findVerifiedBoundSectionNote(params: {
    documentId: string;
    revision: number;
    sectionId: string;
    sessionId: string;
  }): Promise<{ notePath: string; pageCount: number } | null> {
    const pageZeroCandidates = Object.values(this.state.bindings)
      .filter(
        (b): b is PageBinding & { pageCount: number } =>
          b.mode === "section" &&
          b.page === 0 &&
          b.documentId === params.documentId &&
          b.revision === params.revision &&
          b.sectionId === params.sectionId &&
          b.sessionId === params.sessionId &&
          typeof b.pageCount === "number" &&
          b.pageCount >= 1,
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    for (const candidate of pageZeroCandidates) {
      const { notePath } = candidate;
      const expectedPages = candidate.pageCount;

      const fileExists = await this.host.exists(notePath).catch(() => false);

      if (!fileExists) {
        continue;
      }

      // Verify every page 0..expectedPages-1 has an intact matching binding.
      let allPagesBound = true;

      for (let i = 0; i < expectedPages; i++) {
        const slotKey = computePageSlotKey(notePath, i);
        const pb = this.state.bindings[slotKey];

        if (
          !pb ||
          !pb.pageKey ||
          pb.mode !== "section" ||
          pb.notePath !== notePath ||
          pb.documentId !== params.documentId ||
          pb.revision !== params.revision ||
          pb.sectionId !== params.sectionId ||
          pb.sessionId !== params.sessionId ||
          pb.pageIndex !== i ||
          pb.pageCount !== expectedPages
        ) {
          allPagesBound = false;
          break;
        }
      }

      if (!allPagesBound) {
        continue;
      }

      // Verify on-disk note actually contains the exact expectedPages count (reject truncated or page-altered notes).
      const totalPagesResp = await this.host.getNoteTotalPageNum(notePath).catch(() => null);

      if (
        !totalPagesResp?.success ||
        typeof totalPagesResp.result !== "number" ||
        totalPagesResp.result !== expectedPages
      ) {
        continue;
      }

      return { notePath, pageCount: expectedPages };
    }

    return null;
  }

  /**
   * Turns a published document section PNG into a real annotatable Supernote .note file
   * in a dedicated Note/Manual/<docKey>/ folder (never overwriting user originals).
   * Handles tall sections by slicing into multi-page Nomad/Manta templates.
   */
  async openSectionForAnnotation(params: {
    documentId: string;
    revision: number;
    sectionId: string;
    forceFreshCopy?: boolean;
  }): Promise<OpenSectionResult> {
    await this.init();

    return this.runSerialized(() => this.openSectionForAnnotationUnlocked(params));
  }

  private async openSectionForAnnotationUnlocked(params: {
    documentId: string;
    revision: number;
    sectionId: string;
    forceFreshCopy?: boolean;
  }): Promise<OpenSectionResult> {
    const auth = this.state.auth;

    if (!auth || auth.revoked) {
      throw new Error("Pair this device before opening a plan.");
    }

    const hasRead = await this.ensurePermission(
      PERM_FILE_READ,
      "Manual reads the dedicated Note/Manual folder to open the version.",
    );

    const hasWrite = await this.ensurePermission(
      PERM_FILE_WRITE,
      "Manual creates a new dedicated note in Note/Manual without ever overwriting your original files.",
    );

    if (!hasRead || !hasWrite) {
      throw new Error(
        "FILE:READ and FILE:WRITE permissions are required to create the annotatable sheet.",
      );
    }

    const releaseBusy = this.beginBusy(false);
    this.emit();

    try {
      const revView =
        this.activeRevisionView &&
        this.activeRevisionView.documentId === params.documentId &&
        this.activeRevisionView.revision === params.revision
          ? this.activeRevisionView
          : await this.api.getRevision(auth, params.documentId, params.revision);

      const section = revView.sections.find((s) => s.id === params.sectionId);

      if (!section) {
        throw new Error("Section not found in the selected version.");
      }

      // Reuse ONLY a verified, completely bound note created by this account for this exact section & revision.
      if (!params.forceFreshCopy) {
        const verified = await this.findVerifiedBoundSectionNote({
          documentId: params.documentId,
          revision: params.revision,
          sectionId: params.sectionId,
          sessionId: revView.sessionId,
        });

        if (verified) {
          const opened = await this.host.openFile(verified.notePath, 0);

          if (!opened?.success) {
            throw new Error(opened?.error?.message || "Could not open the existing note.");
          }

          await this.host.closePluginView().catch(() => {});

          return {
            notePath: verified.notePath,
            pageCount: verified.pageCount,
            reusedExisting: true,
            revision: params.revision,
            sectionId: params.sectionId,
          };
        }
      }

      const cachedPng = await this.ensureSectionPngCachedUnlocked(
        params.documentId,
        params.revision,
        params.sectionId,
        section.png,
        true,
      );

      // Use collision-free unique tokens (safe for IDs up to 64+ chars and case-insensitive FS).
      const uniqueDoc = makeUniqueFileToken(params.documentId, "doc");
      const uniqueSec = makeUniqueFileToken(params.sectionId, "section");
      const noteDir = `${this.externalRoot}/Note/Manual/${uniqueDoc}`;
      const mkDirOk = await this.host.makeDir(noteDir);

      if (!mkDirOk) {
        throw new Error("Could not create the Note/Manual folder for the plan.");
      }

      // Never overwrite or reuse any unknown/partial file already on disk: pick a fresh non-existing path.
      let notePath = `${noteDir}/${uniqueSec}_r${params.revision}.note`;

      if (await this.host.exists(notePath)) {
        let copyNum = 2;

        while (
          await this.host.exists(`${noteDir}/${uniqueSec}_r${params.revision}_c${copyNum}.note`)
        ) {
          copyNum++;
        }

        notePath = `${noteDir}/${uniqueSec}_r${params.revision}_c${copyNum}.note`;
      }

      const deviceType = await this.host.getDeviceType().catch(() => 4);
      const screen = targetScreenPixels(deviceType);
      const tilePrefix = `${uniqueDoc}_r${params.revision}_${uniqueSec}`;

      const tilesRes = await this.storage.prepareTemplateTiles(
        cachedPng.path,
        screen.width,
        screen.height,
        this.externalRoot,
        tilePrefix,
      );

      // The native module may answer without tiles at all: that is no tiles too.
      const [firstTile, ...moreTiles] = tilesRes.tiles ?? [];

      if (firstTile === undefined) {
        throw new Error("Could not prepare template PNGs.");
      }

      const created = await this.host.createNote({
        notePath,
        template: firstTile,
        mode: 0,
        isPortrait: true,
      });

      if (!created?.success || !created.result) {
        throw new Error(
          created?.error?.message ||
            "Could not create annotatable note with the section PNG template.",
        );
      }

      let pageIndex = 0;

      for (const template of moreTiles) {
        pageIndex += 1;

        const inserted = await this.host.insertNotePage({
          notePath,
          page: pageIndex,
          template,
        });

        if (!inserted?.success || !inserted.result) {
          throw new Error(
            inserted?.error?.message || `Could not insert page ${pageIndex + 1} of the section.`,
          );
        }
      }

      // Verify all expected pages exist in the created note before binding it.
      const totalPagesResp = await this.host.getNoteTotalPageNum(notePath).catch(() => null);

      if (
        !totalPagesResp?.success ||
        typeof totalPagesResp.result !== "number" ||
        totalPagesResp.result !== tilesRes.tiles.length
      ) {
        throw new Error(
          "Multi-page verification failed: the created note does not have the expected page count and will not be bound.",
        );
      }

      // Bind every page of the newly created note to (documentId, revision, sectionId)
      // with its own fresh opaque random pageKey (never derived from path#index).
      const nowIso = new Date(this.now()).toISOString();

      for (let i = 0; i < tilesRes.tiles.length; i++) {
        const slotKey = computePageSlotKey(notePath, i);
        const pageKey = generatePageKey();
        this.state.bindings[slotKey] = {
          pageKey,
          slotKey,
          mode: "section",
          fileKind: "NOTE",
          page: i,
          notePath,
          sessionId: revView.sessionId,
          documentId: params.documentId,
          revision: params.revision,
          sectionId: params.sectionId,
          docTitle: revView.title,
          sectionTitle: section.title,
          pageIndex: i,
          pageCount: tilesRes.tiles.length,
          noteTotalPages: tilesRes.tiles.length,
          updatedAt: nowIso,
        };
      }

      this.recordRecentNote({
        notePath,
        fileKind: "NOTE",
        label: `${revView.title} · ${section.title} (v${params.revision})`,
        documentId: params.documentId,
        revision: params.revision,
        sectionId: params.sectionId,
        sessionId: revView.sessionId,
        lastOpenedAt: nowIso,
        promptIds: [],
      });

      await this.persist();

      const opened = await this.host.openFile(notePath, 0);

      if (!opened?.success) {
        throw new Error(opened?.error?.message || "Note created, but could not be opened.");
      }

      await this.host.closePluginView().catch(() => {});

      this.setBanner(
        "ok",
        `Opened ${section.title} v${params.revision} (${tilesRes.tiles.length} ${tilesRes.tiles.length === 1 ? "page" : "pages"})`,
      );

      return {
        notePath,
        pageCount: tilesRes.tiles.length,
        reusedExisting: false,
        revision: params.revision,
        sectionId: params.sectionId,
      };
    } finally {
      releaseBusy(false);
      this.emit();
    }
  }

  async openRecentNote(notePath: string, page = 0): Promise<void> {
    await this.init();

    return this.runSerialized(async () => {
      const res = await this.host.openFile(notePath, page);

      if (!res?.success) {
        throw new Error(res?.error?.message || "Could not open the selected note.");
      }

      await this.host.closePluginView().catch(() => {});
    });
  }

  private resolveReviewTitle(documentId: string): string | undefined {
    const doc = this.documents.find((d) => d.id === documentId);

    if (doc?.title) {
      return doc.title;
    }

    if (this.reviewFile && this.reviewFile.documentId === documentId && this.reviewFile.title) {
      return this.reviewFile.title;
    }

    for (const file of Object.values(this.state.reviewFiles ?? {})) {
      if (file.documentId === documentId && file.title) {
        return file.title;
      }
    }

    return undefined;
  }

  private upsertReview(review: Review): void {
    const others = this.reviews.filter((r) => r.id !== review.id);
    this.reviews = [review, ...others].slice(0, MAX_PERSISTED_RECENT_REVIEWS);

    if (review.state === "submitted") {
      const existingEntry = (this.state.recentReviews ?? []).find((r) => r.id === review.id);
      const persistedOthers = (this.state.recentReviews ?? []).filter((r) => r.id !== review.id);

      const compact = toPersistedRecentReview(review, {
        title: this.resolveReviewTitle(review.documentId) ?? existingEntry?.title,
        activePromptIds: new Set(Object.keys(this.state.activePrompts)),
      });

      this.state.recentReviews = [compact, ...persistedOthers].slice(
        0,
        MAX_PERSISTED_RECENT_REVIEWS,
      );
    }
  }

  private async ensureReviewPermissions(): Promise<boolean> {
    const hasRead = await this.ensurePermission(
      PERM_FILE_READ,
      "Manual reads the open plan PDF and its strokes to send your review.",
    );

    const hasNet = await this.ensurePermission(
      PERM_INTERNET,
      "Manual sends your review over HTTPS to the Manual server.",
    );

    return hasRead && hasNet;
  }

  private opening = false;

  private async withOpenLock<T>(
    work: (auth: AuthState) => Promise<T>,
    { allowRecorded = false } = {},
  ): Promise<T> {
    if (this.opening) throw new Error("Already opening a PDF.");
    this.opening = true;

    try {
      await this.init();

      return await this.runSerialized(async () => {
        const auth = this.state.auth;

        if (!auth || (auth.revoked && !allowRecorded))
          throw new Error("Pair this device before opening a plan.");

        return work(auth);
      });
    } finally {
      this.opening = false;
    }
  }

  /** Only a toolbar gesture checks for arrivals. Polls never call this method. */
  async openLatest(isCurrent: () => boolean = () => true): Promise<Arrival[]> {
    if (this.opening) return [];

    const original = this.host
      .getCurrentFilePath()
      .then((file) => (file?.success && file.result?.trim() ? file.result : null))
      .catch(() => null);

    return this.withOpenLock(async (auth) => {
      if (
        !(await this.ensurePermission(PERM_INTERNET, "Manual checks for new PDFs and revisions."))
      ) {
        throw new Error("INTERNET permission is required to check for new documents.");
      }

      try {
        this.documents = await this.api.listDocuments(auth);
      } catch (error) {
        if (isErrorValue(error) && isManualApiError(error) && error.isAuthRevoked) {
          auth.revoked = true;
          await this.persist();
        }

        throw error;
      }

      this.emit();
      const choices = arrivals(this.documents, this.state.openedRevisions ?? {}, auth);

      if (!choices.length) return [];

      const initialPath = await original;

      if (!initialPath) {
        return choices.map((choice) => ({ ...choice, startAtFirstPage: true }));
      }

      if (choices.length > 1 || !isCurrent()) return choices;

      await this.openPdf(auth, choices[0], { kind: "shortcut", initialPath }, isCurrent);

      return [];
    });
  }

  async openArrival(
    choice: Arrival,
    isCurrent: () => boolean = () => true,
    onOpened?: () => void,
  ): Promise<OpenPlanForReviewResult> {
    return this.withOpenLock(async (auth) => {
      if (
        !isSameOriginAndDevice(auth, choice) ||
        (this.state.openedRevisions?.[choice.documentId] ?? 0) >= choice.revision
      ) {
        throw new Error("This list has changed. Tap Open latest again.");
      }

      return this.openPdf(
        auth,
        choice,
        { kind: "explicit", resume: !choice.startAtFirstPage, onOpened },
        isCurrent,
      );
    });
  }

  async openPlanForReview(
    params: OpenPlanForReviewParams,
    isCurrent: () => boolean = () => true,
    onOpened?: () => void,
  ): Promise<OpenPlanForReviewResult> {
    return this.withOpenLock(
      (auth) =>
        this.openPdf(auth, params, { kind: "explicit", resume: false, onOpened }, isCurrent),
      // Only a specific saved revision can be opened without current access.
      // "latest" still requires an authorized server lookup.
      { allowRecorded: params.revision !== undefined && params.revision !== "latest" },
    );
  }

  private async openPdf(
    auth: AuthState,
    params: OpenPlanForReviewParams,
    entry:
      | { kind: "shortcut"; initialPath: string }
      | { kind: "explicit"; resume: boolean; onOpened?: () => void },
    isCurrent: () => boolean,
  ): Promise<OpenPlanForReviewResult> {
    const hasRead = await this.ensurePermission(
      PERM_FILE_READ,
      "Manual checks Document/Manual for an existing copy of this plan.",
    );

    const hasWrite = await this.ensurePermission(
      PERM_FILE_WRITE,
      "Manual saves the plan PDF in Document/Manual and never overwrites a file there.",
    );

    if (!hasRead || !hasWrite) {
      throw new Error("FILE:READ and FILE:WRITE permissions are required to open the plan PDF.");
    }

    const hasNet =
      !auth.revoked &&
      (await this.ensurePermission(PERM_INTERNET, "Manual downloads the plan PDF over HTTPS."));

    const releaseBusy = this.beginBusy(false);
    this.setBanner("info", PREPARING_PLAN_PDF_MESSAGE);

    try {
      const source = {
        auth,
        host: this.host,
        storage: this.storage,
        state: this.state,
        documentId: params.documentId,
        revision: params.revision ?? "latest",
      } as const;

      const result = hasNet
        ? await prepareReviewPdf({
            ...source,
            api: this.api,
            privateRoot: this.privateRoot,
            externalRoot: this.externalRoot,
            persist: () => this.persist(),
            now: this.now,
          })
        : await prepareRecordedReviewPdf(source);

      if (!result) {
        if (auth.revoked)
          throw new Error("No verified copy on this device. Pair again to download this PDF.");

        throw new Error("INTERNET permission is required to download the plan PDF.");
      }

      const page =
        entry.kind === "explicit" && !entry.resume
          ? 0
          : await resumePage(result, this.state, auth, this.host, this.storage);

      if (entry.kind === "shortcut") {
        const current = await this.host.getCurrentFilePath().catch(() => null);

        if (!current) {
          throw new Error("Could not confirm the open file. Tap Open latest again.");
        }

        if (!current.success || current.result !== entry.initialPath) {
          throw new OpenFileChangedError();
        }
      }

      if (!isCurrent()) throw new Error("Opening cancelled.");

      const opened = await this.host.openFile(result.path, page);

      if (!opened?.success || opened.result !== true) {
        throw new Error(opened?.error?.message || "Could not open this PDF.");
      }

      const versions = (this.state.openedRevisions ??= {});
      const previous = versions[result.documentId] ?? 0;

      try {
        if (result.revision > previous) {
          versions[result.documentId] = result.revision;
          await this.persist();
        }
      } catch (error) {
        versions[result.documentId] = previous;
        throw error;
      } finally {
        // The SDK already switched files. End the panel even if it reported
        // a lifecycle change during openFile or the receipt could not be saved.
        if (entry.kind === "explicit") {
          entry.onOpened?.();
          await this.host.closePluginView().catch(() => {});
        }
      }

      this.reviewFile = {
        path: result.path,
        title:
          Object.values(this.state.reviewFiles ?? {}).find((file) => file.localPath === result.path)
            ?.title ?? "",
        documentId: result.documentId,
        revision: result.revision,
        latestRevision: result.latestRevision,
        pageCount: result.pageCount,
      };

      this.setBanner(
        "ok",
        result.offline
          ? `Opened plan v${result.revision} from this device.`
          : result.reusedExisting
            ? `Reopened plan v${result.revision}.`
            : `Downloaded and opened plan v${result.revision}.`,
      );

      return result;
    } catch (err) {
      if (this.banner?.text === PREPARING_PLAN_PDF_MESSAGE) {
        this.banner = null;
      }

      throw err;
    } finally {
      releaseBusy(false);
      this.emit();
    }
  }

  /** A non-visual gesture can deliver its outbox without starting a foreground poll. */
  async sendFromToolbar(
    action: "send_page" | "send_review",
  ): Promise<ReviewActionResult | SendGestureResult> {
    // A cold start or an earlier outbox write may delay capture. Bind the tap
    // to the file under the pen before joining the serialized operation queue.
    const [file, page] = await Promise.all([
      this.host.getCurrentFilePath().catch(() => null),
      action === "send_page" ? this.host.getCurrentPageNum().catch(() => null) : null,
    ]);

    const path = file?.success && file.result ? normalizeDevicePath(file.result) : undefined;
    await this.init();

    const deliver = async <T>(work: () => Promise<T>) => {
      this.toolbarSend = true;

      try {
        return await work();
      } finally {
        this.toolbarSend = false;
      }
    };

    if (action === "send_page") {
      if (!path || detectFileKind(path) !== "NOTE" || !page?.success || page.result === undefined) {
        throw new Error("Open a notebook page and tap Send review again.");
      }

      const expectedSlotKey = computePageSlotKey(path, page.result);

      if (this.reviewSender.prompt) await this.cancelReview();
      this.clearReviewNotice();

      return this.runSerialized(() =>
        deliver(() => this.sendGestureUnlocked("page", { expectedSlotKey })),
      );
    }

    if (!path)
      throw new Error("Could not verify the open PDF. Nothing was sent. Try Send review again.");

    return this.reviewSender.send((work) => this.runSerialized(() => deliver(work)), false, path);
  }

  /** Send review gesture. A second call during capture starts nothing. */
  async sendReview({ returnWhenSaved = false } = {}): Promise<ReviewActionResult> {
    return this.reviewGesture("send", returnWhenSaved);
  }

  /** Sends what the open confirmation shows, or nothing if any of it changed. */
  async confirmReview({ returnWhenSaved = false } = {}): Promise<ReviewActionResult> {
    return this.reviewGesture("confirm", returnWhenSaved);
  }

  private async reviewGesture(
    action: "send" | "confirm",
    returnWhenSaved: boolean,
  ): Promise<ReviewActionResult> {
    const result = await this.reviewSender[action](
      (work) => this.init().then(() => this.runSerialized(work)),
      returnWhenSaved,
    );

    const item = result.outboxItem;

    if (returnWhenSaved && item && result.outcome === "saved") {
      // Retain a single writer for capture, delivery, polling and pairing. A new
      // gesture can publish Checking immediately, even while this request waits.
      this.runSerialized(async () => {
        if (!this.state.reviewOutbox?.includes(item)) {
          // A serialized flush may have finished between capture and this handoff.
          const notice = this.reviewSender.notice;

          if (
            notice?.clientId !== item.clientId ||
            (notice.outcome !== "saved" && notice.outcome !== "queued_offline")
          ) {
            return;
          }

          const receipt = this.reviews.find((review) =>
            isVerifiedSubmittedReview(item, review, item.reviewId),
          );

          if (receipt) {
            this.reviewSender.reportDeliveredQueuedReview(item, { cleared: receipt.cleared });
          } else if (notice.refusedAfterSave) {
            // Leave the competing poll's refusal visible.
            this.reviewSender.clearNotice();
          } else {
            this.reviewSender.reportMissingQueuedReview();
          }

          this.emit();

          return;
        }

        if (!this.inForeground) {
          this.reviewSender.pauseDelivery();
          this.emit();

          return;
        }

        await this.reviewSender.deliverSaved(item);
        this.emit();
      }).catch((err) => {
        if (this.reviewSender.notice?.clientId === item.clientId) {
          this.reviewSender.pauseDelivery();
          this.setErrorBanner(getErrorMessage(err, "Could not send this review."));
        }
      });
    }

    return result;
  }

  async dismissReviewOutboxItem(clientId: string): Promise<void> {
    await this.init();

    return this.runSerialized(async () => {
      await this.reviewOutbox.dismissItem(this.state, this.privateRoot, clientId, () =>
        this.persist(),
      );
      this.reviewSender.clearQueuedPrompt(clientId);
      this.emit();
    });
  }
}
