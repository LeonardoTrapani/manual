import type {
  AuthState,
  DocumentDetail,
  DocumentSummary,
  FileKind,
  NativeStorageBridge,
  OutboxItem,
  PageBinding,
  PersistedState,
  ProjectItem,
  PromptKind,
  PromptMeta,
  PromptRecord,
  PromptRect,
  RecentNoteEntry,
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
import { ManualApiClient, ManualApiError } from "./apiClient";
import { isSameOriginAndDevice } from "./origin";
import { OutboxManager } from "./outbox";

export const PERM_INTERNET = "plugin.permission.INTERNET";

export const PERM_FILE_READ = "plugin.permission.FILE:READ";

export const PERM_FILE_WRITE = "plugin.permission.FILE:WRITE";

const STATE_REL_PATH = "state/manual-state.json";

export const MAX_PRIVATE_TEXT_BYTES = 4 * 1024 * 1024;

const MAX_PERSISTED_BINDINGS = 500;

const MAX_PERSISTED_PROMPTS = 120;

const MAX_CACHED_SECTION_PNGS = 100;

const MAX_CACHED_PROMPT_IMAGES = 60;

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
  banner: { kind: "info" | "warn" | "error" | "ok"; text: string } | null;
  busy: boolean;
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

function describeOperatorHostReasonIt(reason: string | null): {
  label: string;
  detail: string;
  tone: "info" | "warn" | "error" | "ok";
} | null {
  if (reason === "host_auth_required") {
    return {
      label: "Accesso T3 richiesto",
      detail:
        "Accesso a T3 mancante, scaduto o revocato sul server. Esegui `manual t3-login` (e verifica con `manual t3-check`) sul computer: nessun OAuth T3 sul tablet. La consegna riprenderà in automatico.",
      tone: "warn",
    };
  }

  if (reason === "host_permission_denied") {
    return {
      label: "Permessi T3 insufficienti",
      detail:
        "Accesso a T3 approvato in sola lettura o senza permessi di invio. Esegui `manual t3-login` e controlla con `manual t3-check` sul computer: nessun OAuth T3 sul tablet. La consegna riprenderà in automatico.",
      tone: "warn",
    };
  }

  if (reason === "host_unsupported") {
    return {
      label: "T3 non compatibile",
      detail:
        "T3 sul computer non supporta gli strumenti o la modalità coda richiesti da Manual. Verifica con `manual t3-check` sul computer e aggiorna T3 (nessun OAuth T3 sul tablet).",
      tone: "warn",
    };
  }

  return null;
}

export function describePromptStatusIt(prompt: PromptRecord): {
  label: string;
  detail: string;
  tone: "info" | "warn" | "error" | "ok";
} {
  switch (prompt.status) {
    case "queued":
      if (prompt.reason === "agent_busy") {
        return {
          label: "Agente occupato",
          detail:
            "L’agente sta lavorando: riceverà questa nota insieme alle altre in attesa appena il thread torna libero.",
          tone: "info",
        };
      }

      return {
        label: "In coda",
        detail: "Salvato sul server, in attesa di svegliare l’agente.",
        tone: "info",
      };
    case "delivering": {
      const operatorWait = describeOperatorHostReasonIt(prompt.reason);

      if (operatorWait) {
        return operatorWait;
      }

      if (prompt.reason === "reconcile_pending") {
        return {
          label: "Verifica consegna",
          detail: "Verifica dello stato del risveglio dopo un’interruzione.",
          tone: "info",
        };
      }

      return {
        label: "Invio all’agente",
        detail: "Risveglio del thread in corso.",
        tone: "info",
      };
    }

    case "held": {
      const operatorWait = describeOperatorHostReasonIt(prompt.reason);

      if (operatorWait) {
        return operatorWait;
      }

      if (prompt.reason === "needs_input") {
        return {
          label: "In attesa di risposta",
          detail:
            "Il thread attende una risposta o approvazione in T3. Manual non risponde al posto tuo: rispondi in T3 e riprenderà in automatico.",
          tone: "warn",
        };
      }

      if (prompt.reason === "agent_busy") {
        return {
          label: "Agente occupato",
          detail: "Il thread è occupato: Manual consegnerà la nota appena torna libero.",
          tone: "info",
        };
      }

      if (prompt.reason === "status_unknown") {
        return {
          label: "Stato thread incerto",
          detail:
            "Lo stato del thread non è determinabile: nessun invio alla cieca, nuovo controllo automatico.",
          tone: "warn",
        };
      }

      if (prompt.reason === "host_timeout") {
        return {
          label: "Timeout host",
          detail: "L’host agente ha superato il tempo limite. Nuovo tentativo automatico.",
          tone: "warn",
        };
      }

      if (prompt.reason === "host_unavailable") {
        return {
          label: "Host non raggiungibile",
          detail: "Host agente non raggiungibile. Nuovo tentativo automatico.",
          tone: "warn",
        };
      }

      if (prompt.reason === "host_failed" || prompt.reason === "host_invalid_output") {
        return {
          label: "Errore host",
          detail: `Errore temporaneo dell’host agente (${prompt.reason}). Nuovo tentativo automatico.`,
          tone: "warn",
        };
      }

      return {
        label: "In pausa",
        detail: prompt.reason
          ? `Consegna in pausa (${prompt.reason}). Nuovo tentativo automatico.`
          : "Consegna in pausa, riproverà in automatico.",
        tone: "warn",
      };
    }

    case "failed":
      if (prompt.reason === "thread_not_sendable") {
        return {
          label: "Thread non scrivibile",
          detail:
            "Il thread T3 è in sola lettura, archiviato, rimosso o fuori dal progetto configurato: nessun messaggio è stato inviato.",
          tone: "error",
        };
      }

      if (prompt.reason === "delivery_unconfirmed") {
        return {
          label: "Consegna non confermata",
          detail:
            "Risveglio interrotto senza conferma certa: non reinviato alla cieca. La nota resta non letta e arriverà con il prossimo invio.",
          tone: "error",
        };
      }

      if (prompt.reason === "project_not_configured") {
        return {
          label: "Progetto rimosso",
          detail: "Il progetto non è più configurato sul server Manual.",
          tone: "error",
        };
      }

      if (prompt.reason === "thread_already_bound") {
        return {
          label: "Thread già associato",
          detail: "Il thread T3 è già collegato a un’altra sessione Manual.",
          tone: "error",
        };
      }

      return {
        label: "Non consegnato",
        detail: prompt.reason
          ? `Consegna fallita (${prompt.reason}). La nota resta non letta: il prossimo invio sveglierà l’agente con tutte le note in sospeso.`
          : "Consegna fallita dopo vari tentativi. Il prossimo invio consegnerà anche questa nota.",
        tone: "error",
      };
    case "delivered":
      return {
        label: "Consegnato",
        detail: "L’agente è stato svegliato.",
        tone: "info",
      };
    case "seen":
      return {
        label: "Letto dall’agente",
        detail: "L’agente ha visto il tuo disegno e sta preparando la revisione.",
        tone: "info",
      };
    case "resolved":
      return {
        label: prompt.resolvedRevision ? `Risolto in v${prompt.resolvedRevision}` : "Risolto",
        detail: prompt.resolvedRevision
          ? `Modifica applicata nella revisione v${prompt.resolvedRevision}.`
          : "Modifica applicata dall’agente.",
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
  private banner: ControllerSnapshot["banner"] = null;
  private busy = false;

  private readonly outbox: OutboxManager;
  private readonly listeners = new Set<(snap: ControllerSnapshot) => void>();

  constructor(
    private readonly host: SupernoteHostBridge,
    private readonly storage: NativeStorageBridge,
    private readonly api: ManualApiClient,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.outbox = new OutboxManager(api, storage, now);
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
      banner: this.banner,
      busy: this.busy,
    };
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
  }

  private async persist(): Promise<void> {
    if (!this.privateRoot || !this.initialized || this.stateLoadFailed) {
      throw new Error(
        "Stato locale non inizializzato o illeggibile: scrittura bloccata per proteggere i dati salvati.",
      );
    }

    await this.pruneStateForPersistence();
    const serialized = JSON.stringify(this.state);

    if (utf8ByteLength(serialized) > MAX_PRIVATE_TEXT_BYTES) {
      throw new Error(
        "Lo stato locale supera il limite massimo di 4 MB e non può essere salvato in modo sicuro.",
      );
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
      throw new Error(
        "Directory privata del plugin (PluginManager.getPluginDirPath) non disponibile.",
      );
    }

    const normalizedPluginDir = normalizeDevicePath(rawPluginDir).replace(/\/+$/, "");

    if (!normalizedPluginDir || normalizedPluginDir === "/") {
      throw new Error("Percorso della directory privata del plugin non valido.");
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
      const detail = err instanceof Error ? err.message : "errore di lettura";
      const msg = `Impossibile leggere lo stato locale (${detail}). I dati salvati non sono stati azzerati.`;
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
          "Stato locale corrotto: caricamento bloccato per evitare di sovrascrivere coda o associazioni.";

        this.setBanner("error", msg);
        throw new Error(msg);
      }

      if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
        this.stateLoadFailed = true;

        const msg =
          "Versione dello stato locale non supportata: caricamento bloccato per proteggere i dati.";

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

  async ensurePermission(permission: string, rationaleIt: string): Promise<boolean> {
    const current = await this.host.hasPermission(permission).catch(() => 0);

    if (current > 0) {
      return true;
    }

    const granted = await this.host.requestPermission(permission, rationaleIt).catch(() => 0);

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

    this.state.bindings = {};
    this.state.activePrompts = {};
    this.state.cachedSectionPngs = {};
    this.state.cachedPromptImages = {};
    this.state.recentNotes = [];

    this.projects = [];
    this.documents = [];
    this.activeDocumentDetail = null;
    this.activeRevisionView = null;
    this.previousRevisionView = null;
    this.activeSession = null;
    this.pendingProjectPick = null;
    this.blockedDocNotice = null;

    if (this.activePage) {
      this.activePage = { ...this.activePage, binding: null };
    }
  }

  async pairDevice(rawOrigin: string, code: string, deviceName = "Nomad"): Promise<AuthState> {
    await this.init();

    return this.runSerialized(async () => {
      const hasNet = await this.ensurePermission(
        PERM_INTERNET,
        "Manual richiede l’accesso alla rete HTTPS per associare il dispositivo al server.",
      );

      if (!hasNet) {
        throw new Error("Permesso di rete negato. Abilita INTERNET nelle impostazioni del plugin.");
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
              "Bloccato: creato prima della riassociazione o su un altro server/dispositivo. Non verrà trasferito al nuovo account: rimuovilo dalla coda e reinvia dal foglio originale.";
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

          syncWarning =
            err instanceof Error ? err.message : "impossibile sincronizzare progetti/piani";
        }

        if (syncWarning) {
          this.setBanner(
            "warn",
            `Associato a ${auth.origin.replace(/^https?:\/\//i, "")}, ma sincronizzazione iniziale non riuscita (${syncWarning}).`,
          );
        } else {
          this.setBanner("ok", `Associato a ${auth.origin.replace(/^https?:\/\//i, "")}`);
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

      if (this.activePage) {
        this.activePage = { ...this.activePage, binding: null };
      }

      await this.persist();
      this.setBanner(
        "info",
        "Dispositivo dissociato. Gli invii in coda non verranno ritrasmessi a un altro server.",
      );
    });
  }

  async checkServerHealth(
    rawOrigin: string,
  ): Promise<{ ok: boolean; name: string; version: string }> {
    const hasNet = await this.ensurePermission(
      PERM_INTERNET,
      "Manual richiede la rete HTTPS per verificare la connessione al server.",
    );

    if (!hasNet) {
      throw new Error("Permesso INTERNET necessario per verificare il server.");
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

    this.recordRecentNote({
      notePath: filePath,
      fileKind,
      label: binding?.sectionTitle
        ? `${binding.docTitle ?? "Piano"} · ${binding.sectionTitle} (v${binding.revision ?? 1})`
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
   * Handles explicit user send gesture ("Invia" sidebar button or Lasso "Invia" button).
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
      const msg = "Associa prima il Nomad a un server Manual HTTPS in Impostazioni.";
      this.setBanner("warn", msg);

      return { outcome: "auth_required", message: msg };
    }

    if (this.state.auth.revoked) {
      const msg =
        "Token revocato: riassocia il dispositivo in Impostazioni e poi reinvia dal foglio originale.";

      this.setBanner("error", msg);

      return { outcome: "auth_required", message: msg };
    }

    const hasRead = await this.ensurePermission(
      PERM_FILE_READ,
      "Manual legge la pagina corrente per acquisire il tuo disegno.",
    );

    const hasNet = await this.ensurePermission(
      PERM_INTERNET,
      "Manual invia il tuo disegno al server Manual via HTTPS.",
    );

    if (!hasRead || !hasNet) {
      const msg = "Permessi FILE:READ e INTERNET necessari per inviare il disegno.";
      this.setBanner("error", msg);

      return { outcome: "permission_denied", message: msg };
    }

    const ctx = await this.refreshActivePageUnlocked();

    if (!ctx) {
      const msg = "Apri una nota o un documento prima di premere Invia.";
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
        "La pagina attiva è cambiata durante la scelta della destinazione. Riprova Invia sulla pagina desiderata.";

      this.setBanner("warn", msg);

      return { outcome: "error", message: msg };
    }

    if (opts.continueBinding && opts.projectKey) {
      const msg = "Scelta destinazione non valida: scegli se continuare o avviare un nuovo thread.";
      this.setBanner("error", msg);

      return { outcome: "error", message: msg };
    }

    const binding = ctx.binding;

    if (opts.continueBinding) {
      const expectedBindingPageKey = opts.expectedPageKey ?? pendingPick?.existingBinding?.pageKey;

      if (!binding || (expectedBindingPageKey && binding.pageKey !== expectedBindingPageKey)) {
        this.pendingProjectPick = null;

        const msg =
          "L’associazione precedente di questa pagina non è più disponibile. Scegli di nuovo il progetto.";

        this.setBanner("warn", msg);

        return { outcome: "error", message: msg };
      }
    }

    const needsDecision =
      (!binding && !opts.projectKey) ||
      (Boolean(binding) && ctx.bindingUncertain && !opts.projectKey && !opts.continueBinding);

    if (needsDecision) {
      try {
        this.projects = await this.api.listProjects(this.state.auth);
      } catch (err) {
        if (err instanceof ManualApiError && err.isAuthRevoked) {
          this.state.auth.revoked = true;
          await this.persist();

          const msg =
            "Sessione revocata: riassocia il Nomad in Impostazioni e poi reinvia dal foglio originale.";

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
          ? "Scegli il progetto per questa nuova pagina."
          : reason === "structure_changed"
            ? "Struttura del quaderno modificata: conferma se continuare nel thread precedente o sceglierne uno nuovo."
            : "Conferma la destinazione della pagina libera (continua nello stesso progetto o avvia un nuovo thread).";

      return {
        outcome: "needs_project",
        projects: [...this.projects],
        message: pickMessage,
      };
    }

    if (opts.projectKey) {
      const allowed = this.projects.some((p) => p.key === opts.projectKey);

      if (this.projects.length > 0 && !allowed) {
        const msg = "Progetto non presente nella allowlist del server.";
        this.setBanner("error", msg);

        return { outcome: "error", message: msg };
      }
    }

    // NOTE capture calls PluginNoteAPI.saveCurrentNote(), which requires FILE:WRITE even after
    // a previous "Allow this time only" permission session has expired.
    if (ctx.fileKind === "NOTE") {
      const hasWrite = await this.ensurePermission(
        PERM_FILE_WRITE,
        "Manual salva la nota corrente prima di acquisire i tuoi tratti più recenti.",
      );

      if (!hasWrite) {
        const msg =
          "Permesso FILE:WRITE necessario per salvare la nota corrente prima di inviarla.";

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
          const msg = "Impossibile preparare la cartella temporanea di acquisizione.";
          this.setBanner("error", msg);

          return { outcome: "error", message: msg };
        }

        try {
          const previewResp = await this.host.generateLassoPreview(captureLassoPath);

          if (!previewResp?.success || !previewResp.result?.imagePath) {
            const msg = previewResp?.error?.message || "Seleziona prima i tratti con il Lazo.";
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

          const msg = pageCapture.errorMessage || "Acquisizione pagina non riuscita.";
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
          "La pagina attiva è cambiata durante l’acquisizione. Invio annullato per evitare di inviare il file sbagliato.";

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

      const effectivePageKey = startingNewThread
        ? generatePageKey()
        : (binding?.pageKey ?? generatePageKey());

      const target: PromptMeta["target"] = {
        pageKey: effectivePageKey,
      };

      if (startingNewThread && opts.projectKey) {
        target.projectKey = opts.projectKey;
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
          ? "Già ricevuto dal server."
          : "Disegno inviato. In attesa dell’agente…";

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
          "Token revocato: riassocia il Nomad in Impostazioni e reinvia dal foglio originale (la vecchia coda resta bloccata e non viene trasferita al nuovo account).";

        this.setBanner("error", msg);

        return { outcome: "auth_required", outboxItem, message: msg };
      }

      const dropped = flush.dropped.find((d) => d.item.clientId === clientId);

      if (dropped) {
        const msg = `Invio rifiutato (${dropped.error.code}): ${dropped.error.message}`;
        this.setBanner("error", msg);

        return { outcome: "error", message: msg };
      }

      const msg = "Server non raggiungibile: salvato nella coda privata, riproverà in automatico.";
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
      return { ok: false, errorMessage: "Impossibile creare la directory di acquisizione." };
    }

    const suffix = role === "primary" ? "image" : "page";
    const destRel = `outbox/${clientId}_${suffix}.png`;

    if (ctx.fileKind === "NOTE") {
      const saveResp = await this.host.saveCurrentNote();

      if (!saveResp?.success) {
        return {
          ok: false,
          errorMessage: saveResp?.error?.message || "Impossibile salvare la nota corrente.",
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
            errorMessage: pngResp?.error?.message || "Impossibile esportare la pagina NOTE in PNG.",
          };
        }

        const info = await this.storage.fileInfo(rawPng);

        if (!info.exists || !info.isPng) {
          return { ok: false, errorMessage: "PNG generato dalla nota non valido." };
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
              "Impossibile leggere le dimensioni reali della pagina DOC. Seleziona i segni con il Lazo e premi Invia dal menu Lazo.",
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
          errorMessage:
            docResp?.error?.message || "Impossibile generare immagine della pagina DOC.",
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
          "Manual richiede la rete HTTPS per ritentare gli invii in coda.",
        );

        if (!hasNet) {
          this.setBanner("warn", "Permesso INTERNET necessario per inviare gli elementi in coda.");

          return;
        }

        this.pollNetPromptedThisSession = false;
      }

      const res = await this.outbox.flush(this.state, this.privateRoot, () => this.persist(), {
        forceAll,
      });

      if (res.sent.length > 0) {
        this.setBanner("ok", `${res.sent.length} invio/i consegnato/i dalla coda.`);
      } else if (res.authRevoked) {
        this.setBanner(
          "error",
          "Token revocato: riassocia il dispositivo in Impostazioni e reinvia dal foglio originale (la vecchia coda resta bloccata).",
        );
      } else if (res.dropped.length > 0) {
        this.setBanner("error", `Invio rifiutato: ${res.dropped[0]!.error.message}`);
      } else if (res.blockedOrigin.length > 0) {
        this.setBanner(
          "warn",
          "Alcuni invii in coda appartengono a una precedente associazione o altro server e restano bloccati: rimuovili e reinvia dal foglio originale.",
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
          "Manual richiede la rete HTTPS per sincronizzare aggiornamenti e coda con il server.",
        )
        .catch(() => 0);

      if (granted === 1 || granted === 2) {
        this.pollNetPromptedThisSession = false;
      } else {
        this.pollNetPromptedThisSession = true;
        this.setBanner(
          "warn",
          "Permesso INTERNET necessario per sincronizzare aggiornamenti e coda. Tocca Aggiorna o abilitalo in Impostazioni.",
        );

        return;
      }
    }

    // 1. Flush any ready outbox retries.
    await this.outbox.flush(this.state, this.privateRoot, () => this.persist());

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
        (sessionId ? docs.find((d) => d.sessionId === sessionId)?.id : undefined) ??
        existingActiveDoc;

      if (targetDocId) {
        await this.loadDocumentUnlocked(targetDocId, binding?.revision);
      } else {
        this.activeDocumentDetail = null;
        this.activeRevisionView = null;
        this.previousRevisionView = null;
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
            "Dispositivo revocato sul server. Riassocia in Impostazioni; eventuali invii in coda andranno reinviati dal foglio originale.",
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
          "Manual richiede la rete HTTPS per aprire il piano dal server.",
        );

        if (!hasNet) {
          throw new Error("Permesso INTERNET necessario per caricare il piano.");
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

    // Also cache section PNGs for the previous revision so "Originale" preview works after reopen.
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
      throw new Error("Non associato");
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
      throw new Error("Associa il dispositivo prima di aprire un piano.");
    }

    const hasRead = await this.ensurePermission(
      PERM_FILE_READ,
      "Manual legge la cartella dedicata Note/Manual per aprire la revisione.",
    );

    const hasWrite = await this.ensurePermission(
      PERM_FILE_WRITE,
      "Manual crea una nuova nota dedicata in Note/Manual senza mai sovrascrivere i tuoi file originali.",
    );

    if (!hasRead || !hasWrite) {
      throw new Error("Permessi FILE:READ e FILE:WRITE richiesti per creare il foglio annotabile.");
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
        throw new Error("Sezione non trovata nella revisione selezionata.");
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
            throw new Error(opened?.error?.message || "Impossibile aprire la nota esistente.");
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
        throw new Error("Impossibile creare la cartella Note/Manual per il piano.");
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
        throw new Error("Preparazione template PNG non riuscita.");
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
            "Impossibile creare la nota annotabile con il template PNG della sezione.",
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
            inserted?.error?.message || `Impossibile inserire la pagina ${i + 1} della sezione.`,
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
          "Verifica multipagina fallita: la nota creata non ha il numero di pagine previsto e non verrà associata.",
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
        throw new Error(opened?.error?.message || "Nota creata, ma impossibile aprirla.");
      }

      await this.host.closePluginView().catch(() => {});

      this.setBanner(
        "ok",
        `Aperto ${section.title} v${params.revision} (${tilesRes.tiles.length} ${tilesRes.tiles.length === 1 ? "pagina" : "pagine"})`,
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
        throw new Error(res?.error?.message || "Impossibile aprire la nota selezionata.");
      }

      await this.host.closePluginView().catch(() => {});
    });
  }
}
