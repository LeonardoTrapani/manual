import type {
  ActiveReviewFile,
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
  PersistedState,
  ProjectItem,
  PromptKind,
  PromptMeta,
  PromptRecord,
  PromptRect,
  RecentNoteEntry,
  Review,
  ReviewActionResult,
  ReviewFileBinding,
  ReviewNotice,
  ReviewOutboxItem,
  ReviewPage,
  ReviewProgress,
  ReviewPrompt,
  ReviewPromptReason,
  ReviewUnreadableDetail,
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
import { getErrorMessage, isErrorValue } from "./errors";
import { isManualApiError, ManualApiClient, ManualApiError } from "./apiClient";
import { isSameOriginAndDevice } from "./origin";
import { OutboxManager } from "./outbox";
import {
  captureReviewPagesToOutbox,
  cleanupReviewFiles,
  scanReviewPages,
  type ScannedReviewPage,
} from "./reviewCapture";
import {
  findLocalReviewFileForRevision,
  identifyOpenReviewPdf,
  openPlanForReviewFile,
  readReviewFingerprints,
  readReviewPageMap,
} from "./reviewFile";
import { collectActiveQueuedFingerprints, ReviewOutboxManager } from "./reviewOutbox";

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

interface PendingReviewConfirmation {
  filePath: string;
  initialPage: number;
  fileSha256: string;
  binding: ReviewFileBinding;
  latestRevision: number;
  readyPages: number[];
  skippedPages: number[];
  unreadablePages: ReviewUnreadableDetail[];
  pageFingerprints: Map<number, string>;
}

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
  /** Explicitly choose a project for a new page or new thread (always generates a fresh opaque pageKey). */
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
  privateRoot: string;
  externalRoot: string;
  auth: AuthState | null;
  activePage: ActivePageContext | null;
  projects: ProjectItem[];
  documents: DocumentSummary[];
  activeDocumentDetail: DocumentDetail | null;
  activeRevisionView: RevisionView | null;
  previousRevisionView: RevisionView | null;
  activeSession: SessionView | null;
  outbox: OutboxItem[];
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
    reviewCreatedPaths: {},
    reviewOutbox: [],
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

export function targetScreenPixels(deviceType: number): { width: number; height: number } {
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

function describeOperatorHostReason(reason: string | null): PromptStatusDescription | null {
  if (reason === "host_auth_required") {
    return {
      label: "T3 sign-in required",
      detail:
        "T3 sign-in is missing, expired, or revoked on the server. Run `manual t3-login` (and verify with `manual t3-check`) on your computer: there is no T3 OAuth on the tablet. Delivery will resume automatically.",
      tone: "warn",
    };
  }

  if (reason === "host_permission_denied") {
    return {
      label: "T3 permissions insufficient",
      detail:
        "T3 access was approved read-only or without send permissions. Run `manual t3-login` and verify with `manual t3-check` on your computer: there is no T3 OAuth on the tablet. Delivery will resume automatically.",
      tone: "warn",
    };
  }

  if (reason === "host_unsupported") {
    return {
      label: "T3 incompatible",
      detail:
        "T3 on your computer does not support the tools or queue mode required by Manual. Check with `manual t3-check` on your computer and update T3 (no T3 OAuth on the tablet).",
      tone: "warn",
    };
  }

  return null;
}

export function describePromptStatus(prompt: PromptRecord): PromptStatusDescription {
  switch (prompt.status) {
    case "queued":
      if (prompt.reason === "agent_busy") {
        return {
          label: "Agent busy",
          detail:
            "The agent is busy and will receive this note with any others waiting as soon as the thread is free.",
          tone: "info",
        };
      }

      return {
        label: "Queued",
        detail: "Saved on the server, waiting for delivery.",
        tone: "info",
      };
    case "delivering": {
      const operatorWait = describeOperatorHostReason(prompt.reason);

      if (operatorWait) {
        return operatorWait;
      }

      if (prompt.reason === "reconcile_pending") {
        return {
          label: "Verifying delivery",
          detail: "Checking wake-up status after an interruption.",
          tone: "info",
        };
      }

      return {
        label: "Sending to agent",
        detail: "Waking the thread.",
        tone: "info",
      };
    }

    case "held": {
      const operatorWait = describeOperatorHostReason(prompt.reason);

      if (operatorWait) {
        return operatorWait;
      }

      if (prompt.reason === "needs_input") {
        return {
          label: "Waiting for reply",
          detail:
            "The thread is waiting for a reply or approval in T3. Manual does not answer on your behalf: reply in T3 and delivery will resume automatically.",
          tone: "warn",
        };
      }

      if (prompt.reason === "agent_busy") {
        return {
          label: "Agent busy",
          detail: "The thread is busy; Manual will deliver this note as soon as it is free.",
          tone: "info",
        };
      }

      if (prompt.reason === "status_unknown") {
        return {
          label: "Thread status uncertain",
          detail: "Thread status could not be determined: no blind resend, retrying automatically.",
          tone: "warn",
        };
      }

      if (prompt.reason === "host_timeout") {
        return {
          label: "Host timeout",
          detail: "The agent host timed out. Retrying automatically.",
          tone: "warn",
        };
      }

      if (prompt.reason === "host_unavailable") {
        return {
          label: "Host unreachable",
          detail: "Agent host is unreachable. Retrying automatically.",
          tone: "warn",
        };
      }

      if (prompt.reason === "host_failed" || prompt.reason === "host_invalid_output") {
        return {
          label: "Host error",
          detail: `Temporary agent host error (${prompt.reason}). Retrying automatically.`,
          tone: "warn",
        };
      }

      return {
        label: "Paused",
        detail: prompt.reason
          ? `Delivery paused (${prompt.reason}). Retrying automatically.`
          : "Delivery paused; retrying automatically.",
        tone: "warn",
      };
    }

    case "failed":
      if (prompt.reason === "thread_not_sendable") {
        return {
          label: "Thread not writable",
          detail:
            "The T3 thread is read-only, archived, deleted, or outside the configured project: no message was sent.",
          tone: "error",
        };
      }

      if (prompt.reason === "delivery_unconfirmed") {
        return {
          label: "Delivery unconfirmed",
          detail:
            "Wake-up was interrupted without confirmation and was not resent blindly. The note stays unread; run `manual recover` on your computer if the session remains blocked.",
          tone: "error",
        };
      }

      if (prompt.reason === "project_not_configured") {
        return {
          label: "Project removed",
          detail: "This project is no longer configured on the Manual server.",
          tone: "error",
        };
      }

      if (prompt.reason === "thread_already_bound") {
        return {
          label: "Thread already bound",
          detail: "This T3 thread is already linked to another Manual session.",
          tone: "error",
        };
      }

      return {
        label: "Not delivered",
        detail: prompt.reason
          ? `Delivery failed (${prompt.reason}). The note remains unread and is still available on the server.`
          : "Delivery failed after multiple attempts. The note remains unread and is still available on the server.",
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
          ? `Changes applied in revision v${prompt.resolvedRevision}.`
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
): { bindingUncertain: boolean; structureChanged: boolean } {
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
  private activeReviewPages: ReviewPage[] = [];
  private reviewProgress: ReviewProgress | null = null;
  private reviewPrompt: ReviewPrompt | null = null;
  private pendingReviewConfirmation: PendingReviewConfirmation | null = null;
  private reviewNotice: ReviewNotice | null = null;
  private reviews: Review[] = [];
  private reviewInFlight = false;
  private banner: ControllerSnapshot["banner"] = null;
  private busy = false;

  private readonly outbox: OutboxManager;
  private readonly reviewOutbox: ReviewOutboxManager;
  private readonly listeners = new Set<(snap: ControllerSnapshot) => void>();

  constructor(
    private readonly host: SupernoteHostBridge,
    private readonly storage: NativeStorageBridge,
    private readonly api: ManualApiClient,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.outbox = new OutboxManager(api, storage, now);
    this.reviewOutbox = new ReviewOutboxManager(api, storage, now);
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

    return {
      initialized: this.initialized,
      privateRoot: this.privateRoot,
      externalRoot: this.externalRoot,
      auth: this.state.auth ? { ...this.state.auth } : null,
      activePage: this.activePage ? { ...this.activePage } : null,
      projects: [...this.projects],
      documents: [...this.documents],
      activeDocumentDetail: this.activeDocumentDetail,
      activeRevisionView: this.activeRevisionView,
      previousRevisionView: this.previousRevisionView,
      activeSession: this.activeSession,
      outbox: this.state.outbox.map((item) => ({ ...item })),
      activePrompts: prompts,
      recentNotes: [...this.state.recentNotes],
      cachedSectionPngs: { ...this.state.cachedSectionPngs },
      cachedPromptImages: { ...this.state.cachedPromptImages },
      pendingProjectPick: this.pendingProjectPick,
      blockedDocNotice: this.blockedDocNotice,
      reviewFile: this.reviewFile ? { ...this.reviewFile } : null,
      reviewProgress: this.reviewProgress ? { ...this.reviewProgress } : null,
      reviewPrompt: this.reviewPrompt
        ? {
            ...this.reviewPrompt,
            reason: [...this.reviewPrompt.reason],
            readyPages: [...this.reviewPrompt.readyPages],
            skippedPages: [...this.reviewPrompt.skippedPages],
            unreadablePages: this.reviewPrompt.unreadablePages.map((u) => ({ ...u })),
          }
        : null,
      reviewNotice: this.reviewNotice
        ? {
            ...this.reviewNotice,
            pages: [...this.reviewNotice.pages],
            skippedPages: this.reviewNotice.skippedPages
              ? [...this.reviewNotice.skippedPages]
              : undefined,
          }
        : null,
      reviewOutbox: (this.state.reviewOutbox ?? []).map((item) => ({
        ...item,
        pages: item.pages.map((p) => ({ ...p })),
        unreadable: item.unreadable.map((u) => ({ ...u })),
      })),
      reviews: [...this.reviews],
      localPlans: this.getLocalPlans(),
      banner: this.banner,
      busy: this.busy,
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
    this.reviewNotice = null;
    this.emit();
  }

  cancelReview(): void {
    this.reviewPrompt = null;
    this.pendingReviewConfirmation = null;

    if (this.reviewNotice?.outcome === "needs_confirmation") {
      this.reviewNotice = null;
    }

    this.emit();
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

      const binding = this.state.reviewFiles?.[reviewItem.fileSha256];

      if (binding && this.privateRoot) {
        protectedPaths.add(normalizeDevicePath(`${this.privateRoot}/${binding.metaRelPath}`));
        protectedPaths.add(
          normalizeDevicePath(`${this.privateRoot}/${binding.fingerprintsRelPath}`),
        );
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

      for (let i = 0; i < Math.min(excess, evictable.length); i++) {
        const [url, info] = evictable[i]!;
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

      for (let i = 0; i < Math.min(excess, evictable.length); i++) {
        delete this.state.bindings[evictable[i]![0]];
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

      if (this.pendingReviewConfirmation) {
        protectedHashes.add(this.pendingReviewConfirmation.fileSha256);
      }

      const evictable = reviewFileEntries
        .filter(
          ([sha, b]) =>
            !protectedHashes.has(sha) &&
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

    await this.storage.writePrivateText(this.privateRoot, STATE_REL_PATH, serialized);
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.doInit().finally(() => {
      if (!this.initialized) {
        this.initPromise = null;
      }
    });

    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    this.stateLoadFailed = false;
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
      this.stateLoadFailed = true;
      const detail = getErrorMessage(err, "read error");
      const msg = `Could not read local state (${detail}). Saved data was not cleared.`;
      this.setBanner("error", msg);
      throw new Error(msg);
    }

    if (raw !== null) {
      let parsed: Partial<PersistedState>;

      try {
        parsed = JSON.parse(raw) as Partial<PersistedState>;
      } catch {
        this.stateLoadFailed = true;

        const msg =
          "Local state is corrupted: load blocked to avoid overwriting the outbox or bindings.";

        this.setBanner("error", msg);
        throw new Error(msg);
      }

      if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
        this.stateLoadFailed = true;

        const msg = "Unsupported local state version: load blocked to protect saved data.";

        this.setBanner("error", msg);
        throw new Error(msg);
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

      this.state = {
        version: 1,
        auth,
        lastAccount,
        bindings: normalizedBindings,
        recentNotes: Array.isArray(parsed.recentNotes) ? parsed.recentNotes : [],
        outbox: Array.isArray(parsed.outbox) ? parsed.outbox : [],
        activePrompts:
          parsed.activePrompts && typeof parsed.activePrompts === "object"
            ? parsed.activePrompts
            : {},
        cachedSectionPngs:
          parsed.cachedSectionPngs && typeof parsed.cachedSectionPngs === "object"
            ? parsed.cachedSectionPngs
            : {},
        cachedPromptImages:
          parsed.cachedPromptImages && typeof parsed.cachedPromptImages === "object"
            ? parsed.cachedPromptImages
            : {},
        reviewFiles: asRecordOrEmpty(parsed.reviewFiles),
        reviewCreatedPaths: asRecordOrEmpty(parsed.reviewCreatedPaths),
        reviewOutbox: Array.isArray(parsed.reviewOutbox) ? parsed.reviewOutbox : [],
      };
    }

    this.initialized = true;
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
    this.state.reviewCreatedPaths = {};

    this.projects = [];
    this.documents = [];
    this.activeDocumentDetail = null;
    this.activeRevisionView = null;
    this.previousRevisionView = null;
    this.activeSession = null;
    this.pendingProjectPick = null;
    this.blockedDocNotice = null;
    this.reviewFile = null;
    this.activeReviewPages = [];
    this.reviewPrompt = null;
    this.pendingReviewConfirmation = null;
    this.reviewProgress = null;
    this.reviewNotice = null;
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
        throw new Error("Network permission denied. Enable INTERNET in plugin settings.");
      }

      this.busy = true;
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
        this.busy = false;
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
      this.activeReviewPages = [];
      this.reviewPrompt = null;
      this.pendingReviewConfirmation = null;
      this.reviewProgress = null;
      this.reviewNotice = null;
      this.reviews = [];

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

  private async refreshActivePageUnlocked(): Promise<ActivePageContext | null> {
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
      this.activeReviewPages = [];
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

    const binding = this.state.bindings[slotKey] ?? null;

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

    if (fileKind === "DOC" && this.state.auth && !this.state.auth.revoked) {
      const passiveId = await identifyOpenReviewPdf({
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
          this.reviews = [];
        }

        this.reviewFile = {
          path: filePath,
          title: passiveId.binding.title,
          documentId: passiveId.binding.documentId,
          revision: passiveId.binding.revision,
          latestRevision: latestRev,
          pageCount: passiveId.binding.pageCount,
        };
        this.activeReviewPages = passiveId.pages;
      } else {
        this.reviewFile = null;
        this.activeReviewPages = [];
      }
    } else {
      this.reviewFile = null;
      this.activeReviewPages = [];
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
      const msg = "Pair Nomad with an HTTPS Manual server in Settings first.";
      this.setBanner("warn", msg);

      return { outcome: "auth_required", message: msg };
    }

    if (this.state.auth.revoked) {
      const msg =
        "Token revoked: pair this device again in Settings, then re-send from the original sheet.";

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
      const msg = "Open a note or document before tapping Send.";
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
        "The active page changed while choosing a destination. Tap Send again on the page you want.";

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
    } | null = null;

    if (ctx.fileKind === "DOC" && !opts.projectKey && !opts.continueBinding) {
      const idRes = await identifyOpenReviewPdf({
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
        this.reviewFile = {
          path: ctx.filePath,
          title: idRes.binding.title,
          documentId: idRes.binding.documentId,
          revision: idRes.binding.revision,
          latestRevision: idRes.binding.latestRevision,
          pageCount: idRes.binding.pageCount,
        };
        this.activeReviewPages = idRes.pages;

        const pageEntry = idRes.pages.find((p) => p.page === ctx.page) ?? null;

        if (pageEntry) {
          reviewPageBinding = {
            documentId: idRes.binding.documentId,
            revision: idRes.binding.revision,
            sectionId: pageEntry.sectionId,
            sessionId: idRes.binding.sessionId,
            docTitle: idRes.binding.title,
            sectionTitle: pageEntry.sectionTitle,
            pageCount: idRes.binding.pageCount,
          };
        }
      }
    }

    const binding = ctx.binding;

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
            "Session revoked: pair Nomad again in Settings, then re-send from the original sheet.";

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
    this.busy = true;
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
      if (!(await this.isActivePageStill(ctx))) {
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
      const startingNewThread = Boolean(opts.projectKey);

      const reuseReviewSlotKey =
        reviewPageBinding &&
        binding &&
        binding.mode === "section" &&
        binding.documentId === reviewPageBinding.documentId &&
        binding.revision === reviewPageBinding.revision &&
        binding.sectionId === reviewPageBinding.sectionId
          ? binding.pageKey
          : null;

      const effectivePageKey = startingNewThread
        ? generatePageKey()
        : reviewPageBinding
          ? (reuseReviewSlotKey ?? generatePageKey())
          : (binding?.pageKey ?? generatePageKey());

      const target: PromptMeta["target"] = {
        pageKey: effectivePageKey,
      };

      if (startingNewThread && opts.projectKey) {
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

      const pageMeta: PromptMeta["page"] = {
        fileKind: ctx.fileKind,
        page: ctx.page,
        ...(capturedWidth && capturedHeight
          ? { width: capturedWidth, height: capturedHeight }
          : {}),
      };

      const meta: PromptMeta = {
        clientId,
        kind,
        createdAt: new Date(this.now()).toISOString(),
        target,
        page: pageMeta,
        ...(rect ? { rect } : {}),
      };

      // Update local slot binding (rolled back if persist fails).
      const previousSlotBinding = this.state.bindings[ctx.slotKey];

      if (startingNewThread && opts.projectKey) {
        const matchedProj = this.projects.find((p) => p.key === opts.projectKey);
        this.state.bindings[ctx.slotKey] = {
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
          updatedAt: new Date(this.now()).toISOString(),
        };
      } else if (opts.continueBinding && binding && binding.mode === "page") {
        this.state.bindings[ctx.slotKey] = {
          ...binding,
          slotKey: ctx.slotKey,
          noteTotalPages: ctx.totalPages ?? binding.noteTotalPages,
          updatedAt: new Date(this.now()).toISOString(),
        };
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
        createdAt: meta.createdAt!,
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
          : "Drawing sent. Waiting for agent…";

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
          "Token revoked: pair Nomad again in Settings and re-send from the original sheet (the old outbox stays blocked and is not transferred to the new account).";

        this.setBanner("error", msg);

        return { outcome: "auth_required", outboxItem, message: msg };
      }

      const dropped = flush.dropped.find((d) => d.item.clientId === clientId);

      if (dropped) {
        const msg = `Send rejected (${dropped.error.code}): ${dropped.error.message}`;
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
      this.busy = false;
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

  async flushOutbox(forceAll = false): Promise<void> {
    await this.init();

    return this.runSerialized(async () => {
      if (forceAll && this.state.auth && !this.state.auth.revoked) {
        const hasNet = await this.ensurePermission(
          PERM_INTERNET,
          "Manual needs HTTPS network access to retry queued sends.",
        );

        if (!hasNet) {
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
        this.upsertActiveDocumentReview(sentReview.review);
      }

      const totalSent = res.sent.length + reviewRes.sent.length;
      const firstDropped = res.dropped[0] ?? reviewRes.dropped[0];
      const anyAuthRevoked = res.authRevoked || reviewRes.authRevoked;
      const anyBlockedOrigin = res.blockedOrigin.length + reviewRes.blockedOrigin.length > 0;

      if (totalSent > 0) {
        this.setBanner(
          "ok",
          `${totalSent} ${totalSent === 1 ? "send" : "sends"} delivered from outbox.`,
        );
      } else if (anyAuthRevoked) {
        this.setBanner(
          "error",
          "Token revoked: pair this device again in Settings and re-send from the original sheet (the old outbox stays blocked).",
        );
      } else if (firstDropped) {
        this.setBanner("error", `Send rejected: ${firstDropped.error.message}`);
      } else if (anyBlockedOrigin) {
        this.setBanner(
          "warn",
          "Some outbox items belong to a previous pairing or another server and remain blocked: remove them and re-send from the original sheet.",
        );
      }

      this.emit();
    });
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
  onForegroundSessionEnd(): void {
    this.pollNetPromptedThisSession = false;
  }

  /**
   * Active foreground poll: serialized with gestures/re-pairing and coalesced across
   * overlapping interval ticks so slow networks (>6s) never duplicate or clobber state.
   */
  async pollOnce(opts: PollOptions = {}): Promise<void> {
    await this.init();
    const promptMode = opts.permissionPrompt ?? "never";

    while (this.pollPromise) {
      if (
        promptMode === "never" ||
        (promptMode === "once_per_session" && this.pollPromiseIncludesPrompt)
      ) {
        return this.pollPromise;
      }

      await this.pollPromise.catch(() => {});
    }

    this.pollPromiseIncludesPrompt = promptMode !== "never";
    this.pollPromise = this.runSerialized(() => this.doPollOnce(promptMode)).finally(() => {
      this.pollPromise = null;
      this.pollPromiseIncludesPrompt = false;
    });

    return this.pollPromise;
  }

  private async doPollOnce(promptMode: "never" | "once_per_session" | "always"): Promise<void> {
    const auth = this.state.auth;

    if (!auth || auth.revoked) {
      return;
    }

    const currentNet = await this.host.hasPermission(PERM_INTERNET).catch(() => 0);

    if (currentNet > 0) {
      this.pollNetPromptedThisSession = false;
    } else {
      if (promptMode === "never") {
        return;
      }

      if (promptMode === "once_per_session" && this.pollNetPromptedThisSession) {
        return;
      }

      const granted = await this.host
        .requestPermission(
          PERM_INTERNET,
          "Manual needs HTTPS network access to sync updates and the outbox with the server.",
        )
        .catch(() => 0);

      if (granted === 1 || granted === 2) {
        this.pollNetPromptedThisSession = false;
      } else {
        this.pollNetPromptedThisSession = true;
        this.setBanner(
          "warn",
          "INTERNET permission is required to sync updates and the outbox. Tap Refresh or enable it in Settings.",
        );

        return;
      }
    }

    // 1. Flush any ready outbox retries (prompts and whole-plan reviews).
    await this.outbox.flush(this.state, this.privateRoot, () => this.persist());

    const reviewFlush = await this.reviewOutbox.flush(this.state, this.privateRoot, () =>
      this.persist(),
    );

    for (const sentReview of reviewFlush.sent) {
      this.upsertActiveDocumentReview(sentReview.review);
    }

    if (
      !this.state.auth ||
      this.state.auth.revoked ||
      !isSameOriginAndDevice(auth, this.state.auth)
    ) {
      this.emit();

      return;
    }

    try {
      // 2. Refresh non-terminal prompt statuses (never swallow 401 revocation).
      const pendingPrompts = Object.values(this.state.activePrompts).filter(
        (p) => p.status !== "resolved" && p.status !== "failed",
      );

      for (const p of pendingPrompts) {
        try {
          const updated = await this.api.getPrompt(auth, p.id);
          this.state.activePrompts[updated.id] = updated;
        } catch (err) {
          if (err instanceof ManualApiError && err.isAuthRevoked) {
            throw err;
          }
          // Transient per-prompt read failure: continue refreshing remaining state.
        }
      }

      // 3. Refresh documents list.
      const docs = await this.api.listDocuments(auth);
      this.documents = docs;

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
          if (err instanceof ManualApiError && err.isAuthRevoked) {
            throw err;
          }
        }
      } else {
        this.activeSession = null;
      }

      const existingActiveDoc =
        this.activeDocumentDetail &&
        docs.some((d) => d.id === this.activeDocumentDetail!.id) &&
        (!sessionId || this.activeDocumentDetail.sessionId === sessionId)
          ? this.activeDocumentDetail.id
          : undefined;

      const targetDocId =
        binding?.documentId ??
        this.reviewFile?.documentId ??
        (sessionId ? docs.find((d) => d.sessionId === sessionId)?.id : undefined) ??
        existingActiveDoc;

      if (targetDocId) {
        await this.loadDocumentUnlocked(
          targetDocId,
          binding?.revision ?? this.reviewFile?.revision,
        );
      } else {
        this.activeDocumentDetail = null;
        this.activeRevisionView = null;
        this.previousRevisionView = null;
        this.reviews = [];
        await this.persist();
        this.emit();
      }
    } catch (err) {
      if (err instanceof ManualApiError && err.isAuthRevoked) {
        if (this.state.auth && isSameOriginAndDevice(auth, this.state.auth)) {
          this.state.auth.revoked = true;
          await this.persist();
          this.setBanner(
            "error",
            "Device revoked on the server. Pair again in Settings; any queued items must be re-sent from the original sheet.",
          );
        }

        return;
      }

      if (err instanceof ManualApiError) {
        // Transient network / server error during background poll: keep existing state intact.
        return;
      }

      // Propagate non-API errors (e.g., local storage/state errors) with a readable message.
      throw err;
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
  ): Promise<RevisionView | null> {
    const auth = this.state.auth;

    if (!auth || auth.revoked) {
      return null;
    }

    const detail = await this.api.getDocument(auth, documentId);
    const latest = await this.api.getRevision(auth, documentId, "latest");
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
    for (const section of latest.sections) {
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
      for (const prevSection of this.previousRevisionView.sections) {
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

    // Refresh reviews list for the active document (newest first).
    try {
      this.reviews = await this.api.listReviews(auth, documentId);
    } catch (err) {
      if (isErrorValue(err) && isManualApiError(err) && err.isAuthRevoked) {
        throw err;
      }

      this.reviews = [];
    }

    await this.persist();
    this.emit();

    return latest;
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
        (b) =>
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
      const expectedPages = candidate.pageCount!;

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
      "Manual reads the dedicated Note/Manual folder to open the revision.",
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

    this.busy = true;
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
        throw new Error("Section not found in the selected revision.");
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

      if (!tilesRes.tiles || tilesRes.tiles.length === 0) {
        throw new Error("Could not prepare template PNGs.");
      }

      const created = await this.host.createNote({
        notePath,
        template: tilesRes.tiles[0]!,
        mode: 0,
        isPortrait: true,
      });

      if (!created?.success || !created.result) {
        throw new Error(
          created?.error?.message ||
            "Could not create annotatable note with the section PNG template.",
        );
      }

      for (let i = 1; i < tilesRes.tiles.length; i++) {
        const inserted = await this.host.insertNotePage({
          notePath,
          page: i,
          template: tilesRes.tiles[i]!,
        });

        if (!inserted?.success || !inserted.result) {
          throw new Error(
            inserted?.error?.message || `Could not insert page ${i + 1} of the section.`,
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
      this.busy = false;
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

  private upsertActiveDocumentReview(review: Review): void {
    const activeDocId = this.activeDocumentDetail?.id ?? this.reviewFile?.documentId ?? null;

    if (!activeDocId || review.documentId !== activeDocId) {
      return;
    }

    const filtered = this.reviews.filter((r) => r.id !== review.id);
    this.reviews = [review, ...filtered].slice(0, 20);
  }

  private setReviewOutcome(
    outcome: ReviewActionResult["outcome"],
    message: string,
    pages: number[],
    bannerKind?: "info" | "warn" | "error" | "ok",
    skippedPages?: number[],
  ): ReviewActionResult {
    const notice: ReviewNotice = { outcome, message, pages: [...pages] };

    if (skippedPages !== undefined) {
      notice.skippedPages = [...skippedPages];
    }

    this.reviewNotice = notice;

    if (bannerKind) {
      this.banner = { kind: bannerKind, text: message };
    }

    this.emit();

    return { outcome, message, pages: [...pages] };
  }

  async openPlanForReview(params: OpenPlanForReviewParams): Promise<OpenPlanForReviewResult> {
    await this.init();

    return this.runSerialized(async () => {
      const auth = this.state.auth;

      if (!auth || auth.revoked) {
        throw new Error("Pair this device before opening a plan.");
      }

      const hasRead = await this.ensurePermission(
        PERM_FILE_READ,
        "Manual checks Document/Manual for an existing copy of this plan.",
      );

      const hasWrite = await this.ensurePermission(
        PERM_FILE_WRITE,
        "Manual saves a read-only plan PDF in Document/Manual without ever overwriting existing files.",
      );

      if (!hasRead || !hasWrite) {
        throw new Error("FILE:READ and FILE:WRITE permissions are required to open the plan PDF.");
      }

      const hasNet = await this.ensurePermission(
        PERM_INTERNET,
        "Manual downloads the plan PDF over HTTPS.",
      );

      const revision = params.revision ?? "latest";
      this.busy = true;
      this.emit();

      try {
        if (!hasNet) {
          const local = findLocalReviewFileForRevision(
            this.state,
            auth,
            params.documentId,
            revision,
          );

          if (local && local.localPath) {
            const exists = await this.host.exists(local.localPath).catch(() => false);

            const hashed = exists
              ? await this.storage.sha256File(local.localPath).catch(() => null)
              : null;

            if (hashed && hashed.sha256 === local.sha256) {
              const opened = await this.host.openFile(local.localPath, 0);

              if (!opened?.success) {
                throw new Error(opened?.error?.message || "Could not open the cached plan PDF.");
              }

              await this.host.closePluginView().catch(() => {});

              this.reviewFile = {
                path: local.localPath,
                title: local.title,
                documentId: local.documentId,
                revision: local.revision,
                latestRevision: local.latestRevision,
                pageCount: local.pageCount,
              };
              this.activeReviewPages =
                (await readReviewPageMap(this.storage, this.privateRoot, local.metaRelPath)) ?? [];

              return {
                path: local.localPath,
                documentId: local.documentId,
                revision: local.revision,
                latestRevision: local.latestRevision,
                pageCount: local.pageCount,
                sha256: local.sha256,
                reusedExisting: true,
                offline: true,
              };
            }
          }

          throw new Error("INTERNET permission is required to download the plan PDF.");
        }

        const result = await openPlanForReviewFile({
          auth,
          host: this.host,
          storage: this.storage,
          api: this.api,
          state: this.state,
          privateRoot: this.privateRoot,
          externalRoot: this.externalRoot,
          persist: () => this.persist(),
          now: this.now,
          documentId: params.documentId,
          revision,
          forceFreshCopy: params.forceFreshCopy,
        });

        const stored = this.state.reviewFiles?.[result.sha256];

        if (stored) {
          this.reviewFile = {
            path: result.path,
            title: stored.title,
            documentId: stored.documentId,
            revision: stored.revision,
            latestRevision: stored.latestRevision,
            pageCount: stored.pageCount,
          };
          this.activeReviewPages =
            (await readReviewPageMap(this.storage, this.privateRoot, stored.metaRelPath)) ?? [];
        }

        const bannerMsg = result.offline
          ? `Opened cached plan v${result.revision} offline.`
          : result.reusedExisting
            ? `Reopened plan v${result.revision}.`
            : `Downloaded and opened plan v${result.revision}.`;

        this.setBanner("ok", bannerMsg);

        return result;
      } finally {
        this.busy = false;
        this.emit();
      }
    });
  }

  async sendReview(): Promise<ReviewActionResult> {
    if (this.reviewInFlight) {
      return {
        outcome: "already_queued",
        message: "A review is already running.",
        pages: [],
      };
    }

    this.reviewInFlight = true;

    try {
      await this.init();

      return await this.runSerialized(() => this.sendReviewUnlocked());
    } finally {
      this.reviewInFlight = false;
    }
  }

  async confirmReview(): Promise<ReviewActionResult> {
    if (this.reviewInFlight) {
      return {
        outcome: "already_queued",
        message: "A review is already running.",
        pages: [],
      };
    }

    this.reviewInFlight = true;

    try {
      await this.init();

      return await this.runSerialized(() => this.confirmReviewUnlocked());
    } finally {
      this.reviewInFlight = false;
    }
  }

  private async sendReviewUnlocked(): Promise<ReviewActionResult> {
    this.reviewPrompt = null;
    this.pendingReviewConfirmation = null;
    this.reviewNotice = null;
    this.emit();
    this.reviewNotice = null;
    this.emit();

    const auth = this.state.auth;

    if (!auth) {
      return this.setReviewOutcome(
        "auth_required",
        "Pair Nomad with an HTTPS Manual server in Settings first.",
        [],
        "warn",
      );
    }

    if (auth.revoked) {
      return this.setReviewOutcome(
        "auth_required",
        "Token revoked: pair Nomad again in Settings, then send again from the PDF.",
        [],
        "error",
      );
    }

    const hasRead = await this.ensurePermission(
      PERM_FILE_READ,
      "Manual reads the open plan PDF and its strokes to send your review.",
    );

    const hasNet = await this.ensurePermission(
      PERM_INTERNET,
      "Manual sends your review over HTTPS to the Manual server.",
    );

    if (!hasRead || !hasNet) {
      return this.setReviewOutcome(
        "permission_denied",
        "FILE:READ and INTERNET permissions are required to send a review.",
        [],
        "error",
      );
    }

    const pathResp = await this.host.getCurrentFilePath().catch(() => null);
    const pageResp = await this.host.getCurrentPageNum().catch(() => null);

    if (
      !pathResp?.success ||
      !pathResp.result ||
      !pageResp?.success ||
      !Number.isInteger(pageResp.result)
    ) {
      return this.setReviewOutcome(
        "not_a_plan",
        "Open a plan PDF before tapping Send review.",
        [],
        "warn",
      );
    }

    const filePath = normalizeDevicePath(pathResp.result);
    const initialPage = pageResp.result ?? 0;

    if (detectFileKind(filePath) !== "DOC") {
      return this.setReviewOutcome(
        "not_a_plan",
        "Send review works on plan PDFs. Use Send or Lasso on notebooks.",
        [],
        "warn",
      );
    }

    this.busy = true;
    this.reviewProgress = { step: "checking", done: 0, total: 1 };
    this.emit();

    try {
      const identity = await identifyOpenReviewPdf({
        auth,
        filePath,
        storage: this.storage,
        api: this.api,
        state: this.state,
        privateRoot: this.privateRoot,
        persist: () => this.persist(),
        now: this.now,
        allowServerLookup: true,
        refreshLatestFromServer: true,
      });

      if (identity.status !== "identified") {
        const bannerKind =
          identity.status === "auth_required" || identity.status === "error" ? "error" : "warn";

        return this.setReviewOutcome(identity.status, identity.message, [], bannerKind);
      }

      const { binding, pages: pageMap, sha256 } = identity;
      const docSummary = this.documents.find((d) => d.id === binding.documentId);

      const effectiveLatestRevision = Math.max(
        binding.latestRevision,
        docSummary?.latestRevision ?? binding.latestRevision,
      );

      this.reviewFile = {
        path: filePath,
        title: binding.title,
        documentId: binding.documentId,
        revision: binding.revision,
        latestRevision: effectiveLatestRevision,
        pageCount: binding.pageCount,
      };
      this.activeReviewPages = pageMap;

      const sentFingerprints = await readReviewFingerprints(
        this.storage,
        this.privateRoot,
        binding.fingerprintsRelPath,
      );

      const queuedFingerprints = collectActiveQueuedFingerprints(this.state, auth, sha256);

      const scan = await scanReviewPages({
        host: this.host,
        filePath,
        initialPage,
        pageCount: binding.pageCount,
        sentFingerprints,
        queuedFingerprints,
        onProgress: (done, total) => {
          this.reviewProgress = { step: "checking", done, total };
          this.emit();
        },
      });

      if (scan.status === "file_changed") {
        return this.setReviewOutcome("file_changed", scan.message, [], "warn");
      }

      const readyPageNums = scan.readyPages.map((p) => p.page);

      if (scan.readyPages.length === 0) {
        if (scan.unreadablePages.length > 0) {
          const msg =
            "The only marked pages contain annotations that cannot be read reliably. Use Lasso on those pages instead.";

          return this.setReviewOutcome("nothing_to_send", msg, [], "warn", scan.skippedPages);
        }

        if (scan.alreadyQueuedPages.length > 0) {
          this.reviewProgress = {
            step: "sending",
            done: 0,
            total: scan.alreadyQueuedPages.length,
          };
          this.emit();

          const retryFlush = await this.reviewOutbox.flush(
            this.state,
            this.privateRoot,
            () => this.persist(),
            { forceAll: true },
          );

          for (const sentItem of retryFlush.sent) {
            this.upsertActiveDocumentReview(sentItem.review);
          }

          if (retryFlush.authRevoked) {
            return this.setReviewOutcome(
              "auth_required",
              "Token revoked: pair Nomad again in Settings, then send again from the PDF.",
              scan.alreadyQueuedPages,
              "error",
            );
          }

          const msg =
            retryFlush.sent.length > 0
              ? "Your queued review was retried and delivered."
              : "These annotated pages are already queued to send. Retrying delivery now.";

          return this.setReviewOutcome(
            "already_queued",
            msg,
            scan.alreadyQueuedPages,
            "info",
            scan.skippedPages,
          );
        }

        if (scan.alreadySentPages.length > 0) {
          return this.setReviewOutcome(
            "already_sent",
            "All annotated pages on this plan have already been sent.",
            scan.alreadySentPages,
            "info",
            scan.skippedPages,
          );
        }

        const msg =
          scan.skippedPages.length > 0
            ? "No visible strokes left to send (erased pages were skipped)."
            : "No handwritten notes found on this plan.";

        return this.setReviewOutcome("nothing_to_send", msg, [], "info", scan.skippedPages);
      }

      const reasons: ReviewPromptReason[] = [];

      if (effectiveLatestRevision > binding.revision) {
        reasons.push("stale_revision");
      }

      if (scan.unreadablePages.length > 0) {
        reasons.push("unreadable_pages");
      }

      if (reasons.length > 0) {
        const prompt: ReviewPrompt = {
          reason: reasons,
          title: binding.title,
          revision: binding.revision,
          latestRevision: effectiveLatestRevision,
          readyPages: readyPageNums,
          skippedPages: scan.skippedPages,
          unreadablePages: scan.unreadablePages,
        };

        const fpMap = new Map<number, string>();

        for (const p of scan.readyPages) {
          fpMap.set(p.page, p.fingerprint);
        }

        this.reviewPrompt = prompt;
        this.pendingReviewConfirmation = {
          filePath,
          initialPage,
          fileSha256: sha256,
          binding,
          latestRevision: effectiveLatestRevision,
          readyPages: readyPageNums,
          skippedPages: scan.skippedPages,
          unreadablePages: scan.unreadablePages,
          pageFingerprints: fpMap,
        };

        const msg =
          reasons.includes("stale_revision") && reasons.includes("unreadable_pages")
            ? `Plan v${binding.revision} is behind v${effectiveLatestRevision}, and ${scan.unreadablePages.length} marked page(s) cannot be read. Confirm to send ${readyPageNums.length} ready page(s).`
            : reasons.includes("stale_revision")
              ? `A newer revision (v${effectiveLatestRevision}) exists. Confirm to send your review of v${binding.revision}.`
              : `${scan.unreadablePages.length} marked page(s) cannot be read reliably. Confirm to send ${readyPageNums.length} ready page(s) without them.`;

        this.reviewNotice = { outcome: "needs_confirmation", message: msg, pages: readyPageNums };
        this.emit();

        return { outcome: "needs_confirmation", message: msg, pages: readyPageNums, prompt };
      }

      return await this.commitAndSendReview({
        auth,
        binding,
        filePath,
        initialPage,
        fileSha256: sha256,
        readyPages: scan.readyPages,
        skippedPages: scan.skippedPages,
        unreadablePages: scan.unreadablePages,
      });
    } finally {
      this.reviewProgress = null;
      this.busy = false;
      this.emit();
    }
  }

  private async confirmReviewUnlocked(): Promise<ReviewActionResult> {
    const pending = this.pendingReviewConfirmation;

    if (!pending) {
      return this.setReviewOutcome("error", "No review is waiting for confirmation.", [], "warn");
    }

    this.reviewPrompt = null;
    this.pendingReviewConfirmation = null;
    this.reviewNotice = null;
    this.emit();

    const auth = this.state.auth;

    if (!auth || auth.revoked) {
      return this.setReviewOutcome(
        "auth_required",
        "Pair Nomad with an HTTPS Manual server in Settings first.",
        [],
        "error",
      );
    }

    const hasRead = await this.ensurePermission(
      PERM_FILE_READ,
      "Manual reads the open plan PDF and its strokes to send your review.",
    );

    const hasNet = await this.ensurePermission(
      PERM_INTERNET,
      "Manual sends your review over HTTPS to the Manual server.",
    );

    if (!hasRead || !hasNet) {
      return this.setReviewOutcome(
        "permission_denied",
        "FILE:READ and INTERNET permissions are required to send a review.",
        [],
        "error",
      );
    }

    this.busy = true;
    this.reviewProgress = { step: "checking", done: 0, total: pending.binding.pageCount };
    this.emit();

    try {
      const pathResp = await this.host.getCurrentFilePath().catch(() => null);
      const pageResp = await this.host.getCurrentPageNum().catch(() => null);

      if (
        !pathResp?.success ||
        !pathResp.result ||
        normalizeDevicePath(pathResp.result) !== pending.filePath ||
        !pageResp?.success ||
        pageResp.result !== pending.initialPage
      ) {
        return this.setReviewOutcome(
          "file_changed",
          "The open file or page changed before confirmation. Tap Send review again to start over.",
          [],
          "warn",
        );
      }

      const currentHash = await this.storage.sha256File(pending.filePath).catch(() => null);

      if (!currentHash || currentHash.sha256 !== pending.fileSha256) {
        return this.setReviewOutcome(
          "file_changed",
          "The PDF bytes changed before confirmation. Tap Send review again to start over.",
          [],
          "warn",
        );
      }

      const sentFingerprints = await readReviewFingerprints(
        this.storage,
        this.privateRoot,
        pending.binding.fingerprintsRelPath,
      );

      const queuedFingerprints = collectActiveQueuedFingerprints(
        this.state,
        auth,
        pending.fileSha256,
      );

      const scan = await scanReviewPages({
        host: this.host,
        filePath: pending.filePath,
        initialPage: pending.initialPage,
        pageCount: pending.binding.pageCount,
        sentFingerprints,
        queuedFingerprints,
        onProgress: (done, total) => {
          this.reviewProgress = { step: "checking", done, total };
          this.emit();
        },
      });

      if (scan.status === "file_changed") {
        return this.setReviewOutcome("file_changed", scan.message, [], "warn");
      }

      const readyChanged =
        scan.readyPages.length !== pending.readyPages.length ||
        scan.readyPages.some(
          (p, i) =>
            p.page !== pending.readyPages[i] ||
            pending.pageFingerprints.get(p.page) !== p.fingerprint,
        );

      const unreadableChanged =
        scan.unreadablePages.length !== pending.unreadablePages.length ||
        scan.unreadablePages.some(
          (u, i) =>
            u.page !== pending.unreadablePages[i]?.page ||
            u.reason !== pending.unreadablePages[i]?.reason,
        );

      if (readyChanged || unreadableChanged) {
        return this.setReviewOutcome(
          "file_changed",
          "Annotated pages changed before confirmation. Tap Send review again to start over.",
          [],
          "warn",
        );
      }

      return await this.commitAndSendReview({
        auth,
        binding: pending.binding,
        filePath: pending.filePath,
        initialPage: pending.initialPage,
        fileSha256: pending.fileSha256,
        readyPages: scan.readyPages,
        skippedPages: scan.skippedPages,
        unreadablePages: scan.unreadablePages,
      });
    } finally {
      this.reviewProgress = null;
      this.busy = false;
      this.emit();
    }
  }

  private async commitAndSendReview(params: {
    auth: AuthState;
    binding: ReviewFileBinding;
    filePath: string;
    initialPage: number;
    fileSha256: string;
    readyPages: ScannedReviewPage[];
    skippedPages: number[];
    unreadablePages: ReviewUnreadableDetail[];
  }): Promise<ReviewActionResult> {
    const reviewClientId = generateClientId();
    const pageNums = params.readyPages.map((p) => p.page);

    this.reviewProgress = { step: "capturing", done: 0, total: params.readyPages.length };
    this.emit();

    const capture = await captureReviewPagesToOutbox({
      host: this.host,
      storage: this.storage,
      privateRoot: this.privateRoot,
      filePath: params.filePath,
      initialPage: params.initialPage,
      expectedSha256: params.fileSha256,
      reviewClientId,
      readyPages: params.readyPages,
      onProgress: (done, total) => {
        this.reviewProgress = { step: "capturing", done, total };
        this.emit();
      },
    });

    if (!capture.ok) {
      return this.setReviewOutcome(
        capture.outcome,
        capture.message,
        [],
        capture.outcome === "file_changed" ? "warn" : "error",
      );
    }

    this.reviewProgress = { step: "saving", done: 0, total: 1 };
    this.emit();

    const outboxItem: ReviewOutboxItem = {
      clientId: reviewClientId,
      reviewId: null,
      origin: params.auth.origin,
      deviceId: params.auth.deviceId,
      documentId: params.binding.documentId,
      title: params.binding.title,
      revision: params.binding.revision,
      fileSha256: params.fileSha256,
      pageCount: params.binding.pageCount,
      pages: capture.pages,
      unreadable: params.unreadablePages.map((u) => ({ page: u.page, reason: u.reason })),
      createdAt: new Date(this.now()).toISOString(),
      attempts: 0,
      nextRetryAt: this.now(),
      state: "pending",
    };

    if (!this.state.reviewOutbox) {
      this.state.reviewOutbox = [];
    }

    this.state.reviewOutbox.push(outboxItem);

    try {
      await this.persist();
    } catch (persistErr) {
      const idx = this.state.reviewOutbox.findIndex((x) => x.clientId === reviewClientId);

      if (idx !== -1) {
        this.state.reviewOutbox.splice(idx, 1);
      }

      await cleanupReviewFiles(this.storage, this.privateRoot, capture.createdRelPaths);

      return this.setReviewOutcome(
        "error",
        getErrorMessage(persistErr, "Could not save review to outbox."),
        [],
        "error",
      );
    }

    this.reviewProgress = { step: "sending", done: 0, total: capture.pages.length };
    this.emit();

    const flush = await this.reviewOutbox.flush(
      this.state,
      this.privateRoot,
      () => this.persist(),
      {
        forceAll: true,
        onProgress: (progress) => {
          this.reviewProgress = progress;
          this.emit();
        },
      },
    );

    const delivered = flush.sent.find((s) => s.item.clientId === reviewClientId);

    if (delivered) {
      this.upsertActiveDocumentReview(delivered.review);

      const msg =
        pageNums.length === 1
          ? "Review sent (1 page). Waiting for agent…"
          : `Review sent (${pageNums.length} pages). Waiting for agent…`;

      this.reviewNotice = {
        outcome: "sent",
        message: msg,
        pages: [...pageNums],
        skippedPages: [...params.skippedPages],
      };
      this.banner = { kind: "ok", text: msg };
      this.emit();

      return { outcome: "sent", message: msg, pages: [...pageNums], review: delivered.review };
    }

    if (flush.authRevoked) {
      const msg =
        "Token revoked: pair Nomad again in Settings and send again from the PDF (the queued review will not be transferred).";

      this.reviewNotice = { outcome: "auth_required", message: msg, pages: [...pageNums] };
      this.banner = { kind: "error", text: msg };
      this.emit();

      return { outcome: "auth_required", message: msg, pages: [...pageNums], outboxItem };
    }

    const dropped = flush.dropped.find((d) => d.item.clientId === reviewClientId);

    if (dropped) {
      const msg = `Review rejected (${dropped.error.code}): ${dropped.error.message}`;

      return this.setReviewOutcome("error", msg, pageNums, "error");
    }

    const msg = "Server unreachable: review saved to private outbox and will retry automatically.";
    this.reviewNotice = {
      outcome: "queued_offline",
      message: msg,
      pages: [...pageNums],
      skippedPages: [...params.skippedPages],
    };
    this.banner = { kind: "warn", text: msg };
    this.emit();

    return { outcome: "queued_offline", message: msg, pages: [...pageNums], outboxItem };
  }

  async dismissReviewOutboxItem(clientId: string): Promise<void> {
    await this.init();

    return this.runSerialized(async () => {
      await this.reviewOutbox.dismissItem(this.state, this.privateRoot, clientId, () =>
        this.persist(),
      );
      this.emit();
    });
  }
}
