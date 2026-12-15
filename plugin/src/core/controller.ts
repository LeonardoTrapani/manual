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
  SessionView,
  SupernoteHostBridge,
} from './types';
import { computePageKey, generateClientId, normalizeDevicePath, sanitizeFileToken } from './crypto';
import { extractDocPageInk, type DocInkExtractionBlocked } from './docInk';
import { ManualApiClient, ManualApiError } from './apiClient';
import { OutboxManager } from './outbox';

export const PERM_INTERNET = 'plugin.permission.INTERNET';
export const PERM_FILE_READ = 'plugin.permission.FILE:READ';
export const PERM_FILE_WRITE = 'plugin.permission.FILE:WRITE';

const STATE_REL_PATH = 'state/manual-state.json';

export interface ActivePageContext {
  filePath: string;
  fileName: string;
  fileKind: FileKind;
  page: number;
  pageKey: string;
  width: number;
  height: number;
  binding: PageBinding | null;
}

export interface PendingProjectPick {
  kind: PromptKind;
  context: ActivePageContext;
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
    | 'sent'
    | 'queued_offline'
    | 'needs_project'
    | 'blocked_doc_ink'
    | 'auth_required'
    | 'permission_denied'
    | 'error';
  prompt?: PromptRecord;
  replayed?: boolean;
  outboxItem?: OutboxItem;
  blockedDoc?: DocInkExtractionBlocked;
  projects?: ProjectItem[];
  message: string;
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
  cachedSectionPngs: PersistedState['cachedSectionPngs'];
  cachedPromptImages: PersistedState['cachedPromptImages'];
  pendingProjectPick: PendingProjectPick | null;
  blockedDocNotice: DocInkExtractionBlocked | null;
  banner: { kind: 'info' | 'warn' | 'error' | 'ok'; text: string } | null;
  busy: boolean;
}

function emptyState(): PersistedState {
  return {
    version: 1,
    auth: null,
    bindings: {},
    recentNotes: [],
    outbox: [],
    activePrompts: {},
    cachedSectionPngs: {},
    cachedPromptImages: {},
  };
}

export function detectFileKind(filePath: string): FileKind {
  return filePath.toLowerCase().endsWith('.note') ? 'NOTE' : 'DOC';
}

export function basenameOf(filePath: string): string {
  const normalized = normalizeDevicePath(filePath);
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function targetScreenPixels(deviceType: number): { width: number; height: number } {
  // 5 = A5X2 (Manta): 1920x2560; 4 = A6X2 (Nomad) & others: 1404x1872
  if (deviceType === 5) {
    return { width: 1920, height: 2560 };
  }
  return { width: 1404, height: 1872 };
}

export function describePromptStatusIt(prompt: PromptRecord): {
  label: string;
  detail: string;
  tone: 'info' | 'warn' | 'error' | 'ok';
} {
  switch (prompt.status) {
    case 'queued':
      return {
        label: 'In coda',
        detail: 'Salvato sul server, in attesa di svegliare l’agente.',
        tone: 'info',
      };
    case 'delivering':
      return {
        label: 'Invio all’agente',
        detail: 'Risveglio del thread in corso.',
        tone: 'info',
      };
    case 'held':
      if (prompt.reason === 'needs_input') {
        return {
          label: 'In attesa di risposta',
          detail:
            'Il thread attende una risposta o approvazione in T3. Manual non risponde al posto tuo: rispondi in T3 e riprenderà in automatico.',
          tone: 'warn',
        };
      }
      return {
        label: 'In pausa',
        detail: prompt.reason
          ? `Host non raggiungibile (${prompt.reason}). Nuovo tentativo automatico.`
          : 'Consegna in pausa, riproverà in automatico.',
        tone: 'warn',
      };
    case 'failed':
      return {
        label: 'Non consegnato',
        detail: prompt.reason
          ? `Consegna fallita (${prompt.reason}). Invia un nuovo disegno.`
          : 'Consegna fallita dopo vari tentativi. Invia un nuovo disegno.',
        tone: 'error',
      };
    case 'delivered':
      return {
        label: 'Consegnato',
        detail: 'L’agente è stato svegliato.',
        tone: 'info',
      };
    case 'seen':
      return {
        label: 'Letto dall’agente',
        detail: 'L’agente ha visto il tuo disegno e sta preparando la revisione.',
        tone: 'info',
      };
    case 'resolved':
      return {
        label: prompt.resolvedRevision ? `Risolto in v${prompt.resolvedRevision}` : 'Risolto',
        detail: prompt.resolvedRevision
          ? `Modifica applicata nella revisione v${prompt.resolvedRevision}.`
          : 'Modifica applicata dall’agente.',
        tone: 'ok',
      };
  }
}

export class ManualController {
  private state: PersistedState = emptyState();
  private privateRoot = '';
  private externalRoot = '/storage/emulated/0';
  private initialized = false;
  private activePage: ActivePageContext | null = null;
  private projects: ProjectItem[] = [];
  private documents: DocumentSummary[] = [];
  private activeDocumentDetail: DocumentDetail | null = null;
  private activeRevisionView: RevisionView | null = null;
  private previousRevisionView: RevisionView | null = null;
  private activeSession: SessionView | null = null;
  private pendingProjectPick: PendingProjectPick | null = null;
  private blockedDocNotice: DocInkExtractionBlocked | null = null;
  private banner: ControllerSnapshot['banner'] = null;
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

  private setBanner(kind: 'info' | 'warn' | 'error' | 'ok', text: string): void {
    this.banner = { kind, text };
    this.emit();
  }

  setErrorBanner(text: string): void {
    this.setBanner('error', text);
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

  private async persist(): Promise<void> {
    if (!this.privateRoot) {
      return;
    }
    await this.storage.writePrivateText(
      this.privateRoot,
      STATE_REL_PATH,
      JSON.stringify(this.state, null, 2),
    );
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    const roots = await this.storage.getStorageRoots();
    const pluginDir = await this.host.getPluginDirPath().catch(() => null);
    this.privateRoot =
      pluginDir && pluginDir.trim().length > 0
        ? normalizeDevicePath(pluginDir)
        : `${normalizeDevicePath(roots.filesDir)}/manual_plugin`;
    this.externalRoot = normalizeDevicePath(roots.externalStorageDir || '/storage/emulated/0');

    const raw = await this.storage.readPrivateText(this.privateRoot, STATE_REL_PATH).catch(() => null);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        if (parsed && parsed.version === 1) {
          this.state = {
            version: 1,
            auth: parsed.auth ?? null,
            bindings: parsed.bindings ?? {},
            recentNotes: Array.isArray(parsed.recentNotes) ? parsed.recentNotes : [],
            outbox: Array.isArray(parsed.outbox) ? parsed.outbox : [],
            activePrompts: parsed.activePrompts ?? {},
            cachedSectionPngs: parsed.cachedSectionPngs ?? {},
            cachedPromptImages: parsed.cachedPromptImages ?? {},
          };
        }
      } catch {
        this.state = emptyState();
      }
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

  async pairDevice(rawOrigin: string, code: string, deviceName = 'Nomad'): Promise<AuthState> {
    await this.init();
    const hasNet = await this.ensurePermission(
      PERM_INTERNET,
      'Manual richiede l’accesso alla rete HTTPS per associare il dispositivo al server.',
    );
    if (!hasNet) {
      throw new Error('Permesso di rete negato. Abilita INTERNET nelle impostazioni del plugin.');
    }

    this.busy = true;
    this.emit();
    try {
      const auth = await this.api.pair(rawOrigin, code, deviceName);
      this.state.auth = auth;

      // Mark any outbox items from an earlier origin/device as permanently blocked (never retransmit).
      for (const item of this.state.outbox) {
        if (item.origin !== auth.origin || item.deviceId !== auth.deviceId) {
          item.state = 'blocked_origin_mismatch';
          item.lastError =
            'Bloccato: creato su un altro server o dispositivo. Rimuovilo manualmente.';
        } else if (item.state === 'auth_required') {
          item.state = 'pending';
          item.nextRetryAt = this.now();
        }
      }

      await this.persist();
      this.projects = await this.api.listProjects(auth).catch(() => []);
      this.documents = await this.api.listDocuments(auth).catch(() => []);
      this.setBanner('ok', `Associato a ${auth.origin.replace(/^https?:\/\//i, '')}`);
      return auth;
    } finally {
      this.busy = false;
      this.emit();
    }
  }

  async unpairDevice(): Promise<void> {
    await this.init();
    this.state.auth = null;
    this.projects = [];
    this.documents = [];
    this.activeDocumentDetail = null;
    this.activeRevisionView = null;
    this.previousRevisionView = null;
    this.activeSession = null;
    await this.persist();
    this.setBanner('info', 'Dispositivo dissociato. Gli invii in coda non verranno ritrasmessi a un altro server.');
  }

  async checkServerHealth(rawOrigin: string): Promise<{ ok: boolean; name: string; version: string }> {
    const hasNet = await this.ensurePermission(
      PERM_INTERNET,
      'Manual richiede la rete HTTPS per verificare la connessione al server.',
    );
    if (!hasNet) {
      throw new Error('Permesso INTERNET necessario per verificare il server.');
    }
    return this.api.checkHealth(rawOrigin);
  }

  async refreshActivePage(): Promise<ActivePageContext | null> {
    await this.init();
    const pathResp = await this.host.getCurrentFilePath();
    const pageResp = await this.host.getCurrentPageNum();
    if (!pathResp?.success || !pathResp.result || !pageResp?.success || typeof pageResp.result !== 'number') {
      this.activePage = null;
      this.emit();
      return null;
    }

    const filePath = normalizeDevicePath(pathResp.result);
    const page = pageResp.result;
    const fileKind = detectFileKind(filePath);
    const pageKey = computePageKey(filePath, page);

    let width = 1404;
    let height = 1872;
    const sizeResp = await this.host.getPageSize(filePath, page).catch(() => null);
    if (sizeResp?.success && sizeResp.result && sizeResp.result.width > 0 && sizeResp.result.height > 0) {
      width = sizeResp.result.width;
      height = sizeResp.result.height;
    }

    const binding = this.state.bindings[pageKey] ?? null;
    this.activePage = {
      filePath,
      fileName: basenameOf(filePath),
      fileKind,
      page,
      pageKey,
      width,
      height,
      binding,
    };

    this.recordRecentNote({
      notePath: filePath,
      fileKind,
      label: binding?.sectionTitle
        ? `${binding.docTitle ?? 'Piano'} · ${binding.sectionTitle} (v${binding.revision ?? 1})`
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
  async sendGesture(
    kind: PromptKind,
    opts: { projectKey?: string } = {},
  ): Promise<SendGestureResult> {
    await this.init();
    this.blockedDocNotice = null;

    if (!this.state.auth) {
      const msg = 'Associa prima il Nomad a un server Manual HTTPS in Impostazioni.';
      this.setBanner('warn', msg);
      return { outcome: 'auth_required', message: msg };
    }
    if (this.state.auth.revoked) {
      const msg = 'Token revocato: riassocia il dispositivo in Impostazioni.';
      this.setBanner('error', msg);
      return { outcome: 'auth_required', message: msg };
    }

    const hasRead = await this.ensurePermission(
      PERM_FILE_READ,
      'Manual legge la pagina corrente per acquisire il tuo disegno.',
    );
    const hasNet = await this.ensurePermission(
      PERM_INTERNET,
      'Manual invia il tuo disegno al server Manual via HTTPS.',
    );
    if (!hasRead || !hasNet) {
      const msg = 'Permessi FILE:READ e INTERNET necessari per inviare il disegno.';
      this.setBanner('error', msg);
      return { outcome: 'permission_denied', message: msg };
    }

    const ctx = await this.refreshActivePage();
    if (!ctx) {
      const msg = 'Apri una nota o un documento prima di premere Invia.';
      this.setBanner('warn', msg);
      return { outcome: 'error', message: msg };
    }

    const binding = ctx.binding;
    const needsProject = !binding && !opts.projectKey;
    if (needsProject) {
      try {
        this.projects = await this.api.listProjects(this.state.auth);
      } catch (err) {
        if (err instanceof ManualApiError && err.isAuthRevoked) {
          this.state.auth.revoked = true;
          await this.persist();
          const msg = 'Sessione revocata: riassocia il Nomad in Impostazioni.';
          this.setBanner('error', msg);
          return { outcome: 'auth_required', message: msg };
        }
        // Keep cached projects if offline
      }
      this.pendingProjectPick = { kind, context: ctx };
      this.emit();
      return {
        outcome: 'needs_project',
        projects: [...this.projects],
        message: 'Scegli il progetto per questa nuova pagina.',
      };
    }

    if (opts.projectKey) {
      const allowed = this.projects.some((p) => p.key === opts.projectKey);
      if (this.projects.length > 0 && !allowed) {
        const msg = 'Progetto non presente nella allowlist del server.';
        this.setBanner('error', msg);
        return { outcome: 'error', message: msg };
      }
    }

    this.pendingProjectPick = null;
    this.busy = true;
    this.emit();

    try {
      const clientId = generateClientId();
      let imageRelPath = `outbox/${clientId}_image.png`;
      let imageAbsPath = '';
      let pageRelPath: string | undefined;
      let pageAbsPath: string | undefined;
      let rect: PromptRect | undefined;
      let inkJson: string | undefined;

      if (kind === 'lasso') {
        const captureLassoPath = `${this.privateRoot}/capture/${clientId}_lasso.png`;
        await this.host.makeDir(`${this.privateRoot}/capture`).catch(() => {});

        const previewResp = await this.host.generateLassoPreview(captureLassoPath);
        if (!previewResp?.success || !previewResp.result?.imagePath) {
          const msg = previewResp?.error?.message || 'Seleziona prima i tratti con il Lazo.';
          this.setBanner('error', msg);
          return { outcome: 'error', message: msg };
        }

        const lassoRectResp = await this.host.getLassoRect().catch(() => null);
        const rawRect = lassoRectResp?.success && lassoRectResp.result ? lassoRectResp.result : previewResp.result.rect;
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

        // Capture full page context PNG without text recognition.
        const pageCapture = await this.capturePagePng(ctx, clientId, 'context');
        if (pageCapture.ok) {
          pageRelPath = pageCapture.relPath;
          pageAbsPath = pageCapture.absPath;
          inkJson = pageCapture.inkJson;
        }
      } else {
        const pageCapture = await this.capturePagePng(ctx, clientId, 'primary');
        if (!pageCapture.ok) {
          if (pageCapture.blockedDoc) {
            this.blockedDocNotice = pageCapture.blockedDoc;
            this.setBanner('warn', pageCapture.blockedDoc.userMessage);
            return {
              outcome: 'blocked_doc_ink',
              blockedDoc: pageCapture.blockedDoc,
              message: pageCapture.blockedDoc.userMessage,
            };
          }
          const msg = pageCapture.errorMessage || 'Acquisizione pagina non riuscita.';
          this.setBanner('error', msg);
          return { outcome: 'error', message: msg };
        }
        imageRelPath = pageCapture.relPath;
        imageAbsPath = pageCapture.absPath;
        inkJson = pageCapture.inkJson;
      }

      // Build target: never include local file paths or recognized text.
      const target: PromptMeta['target'] = {
        pageKey: ctx.pageKey,
      };
      if (binding?.mode === 'section' && binding.documentId && binding.revision && binding.sectionId) {
        target.documentId = binding.documentId;
        target.revision = binding.revision;
        target.sectionId = binding.sectionId;
      } else if (binding?.mode === 'page' && !binding.sessionId && binding.projectKey) {
        target.projectKey = binding.projectKey;
      } else if (!binding && opts.projectKey) {
        target.projectKey = opts.projectKey;
      }

      const meta: PromptMeta = {
        clientId,
        kind,
        createdAt: new Date(this.now()).toISOString(),
        target,
        page: {
          fileKind: ctx.fileKind,
          page: ctx.page,
          width: ctx.width,
          height: ctx.height,
        },
        ...(rect ? { rect } : {}),
      };

      // Persist binding immediately for new blank page so offline retries remember projectKey.
      if (!binding && opts.projectKey) {
        this.state.bindings[ctx.pageKey] = {
          pageKey: ctx.pageKey,
          mode: 'page',
          fileKind: ctx.fileKind,
          page: ctx.page,
          notePath: ctx.filePath,
          projectKey: opts.projectKey,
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
        inkJson,
        createdAt: meta.createdAt!,
        attempts: 0,
        nextRetryAt: this.now(),
        state: 'pending',
      };

      // Step 1: persist durably to private outbox BEFORE network send.
      this.state.outbox.push(outboxItem);
      await this.persist();

      // Step 2: attempt immediate delivery.
      const flush = await this.outbox.flush(this.state, this.privateRoot, () => this.persist(), {
        forceAll: true,
      });

      const delivered = flush.sent.find((s) => s.item.clientId === clientId);
      if (delivered) {
        await this.refreshActivePage();
        const msg = delivered.replayed
          ? 'Già ricevuto dal server.'
          : 'Disegno inviato. In attesa dell’agente…';
        this.setBanner('ok', msg);
        return {
          outcome: 'sent',
          prompt: delivered.prompt,
          replayed: delivered.replayed,
          message: msg,
        };
      }

      if (flush.authRevoked) {
        const msg = 'Token revocato: riassocia il Nomad. Il disegno è al sicuro nella coda locale.';
        this.setBanner('error', msg);
        return { outcome: 'auth_required', outboxItem, message: msg };
      }

      const dropped = flush.dropped.find((d) => d.item.clientId === clientId);
      if (dropped) {
        const msg = `Invio rifiutato (${dropped.error.code}): ${dropped.error.message}`;
        this.setBanner('error', msg);
        return { outcome: 'error', message: msg };
      }

      const msg = 'Server non raggiungibile: salvato nella coda privata, riproverà in automatico.';
      this.setBanner('warn', msg);
      return { outcome: 'queued_offline', outboxItem, message: msg };
    } finally {
      this.busy = false;
      this.emit();
    }
  }

  private async capturePagePng(
    ctx: ActivePageContext,
    clientId: string,
    role: 'primary' | 'context',
  ): Promise<
    | { ok: true; relPath: string; absPath: string; inkJson?: string }
    | { ok: false; blockedDoc?: DocInkExtractionBlocked; errorMessage?: string }
  > {
    const captureDir = `${this.privateRoot}/capture`;
    await this.host.makeDir(captureDir).catch(() => {});
    const suffix = role === 'primary' ? 'image' : 'page';
    const destRel = `outbox/${clientId}_${suffix}.png`;

    if (ctx.fileKind === 'NOTE') {
      const saveResp = await this.host.saveCurrentNote();
      if (!saveResp?.success) {
        return {
          ok: false,
          errorMessage: saveResp?.error?.message || 'Impossibile salvare la nota corrente.',
        };
      }
      const rawPng = `${captureDir}/${clientId}_note_${suffix}.png`;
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
          errorMessage: pngResp?.error?.message || 'Impossibile esportare la pagina NOTE in PNG.',
        };
      }
      const info = await this.storage.fileInfo(rawPng);
      if (!info.exists || !info.isPng) {
        return { ok: false, errorMessage: 'PNG generato dalla nota non valido.' };
      }
      const copied = await this.storage.copyFileToPrivate(rawPng, this.privateRoot, destRel);
      return { ok: true, relPath: destRel, absPath: copied.path };
    }

    // DOC path: generateCurrentDocImage may omit handwriting ink.
    const basePng = `${captureDir}/${clientId}_doc_base_${suffix}.png`;
    const docResp = await this.host.generateCurrentDocImage(
      ctx.page,
      basePng,
      { width: Math.min(5120, Math.max(1, Math.round(ctx.width))), height: Math.min(5120, Math.max(1, Math.round(ctx.height))) },
      0,
    );
    if (!docResp?.success || !docResp.result) {
      return {
        ok: false,
        errorMessage: docResp?.error?.message || 'Impossibile generare immagine della pagina DOC.',
      };
    }

    const ink = await extractDocPageInk(this.host, ctx.filePath, ctx.page, {
      width: ctx.width,
      height: ctx.height,
    });

    if (!ink.ok) {
      // For primary full-page DOC send, block and propose Lasso (generateLassoPreview).
      if (role === 'primary') {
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
    };
  }

  async flushOutbox(forceAll = false): Promise<void> {
    await this.init();
    const res = await this.outbox.flush(this.state, this.privateRoot, () => this.persist(), {
      forceAll,
    });
    if (res.sent.length > 0) {
      this.setBanner('ok', `${res.sent.length} invio/i consegnato/i dalla coda.`);
    } else if (res.authRevoked) {
      this.setBanner('error', 'Token revocato: riassocia il dispositivo in Impostazioni.');
    } else if (res.dropped.length > 0) {
      this.setBanner('error', `Invio rifiutato: ${res.dropped[0].error.message}`);
    } else if (res.blockedOrigin.length > 0) {
      this.setBanner(
        'warn',
        'Alcuni invii in coda appartengono a un altro server/dispositivo e sono bloccati.',
      );
    }
    this.emit();
  }

  async dismissOutboxItem(itemId: string): Promise<void> {
    await this.init();
    await this.outbox.dismissItem(this.state, this.privateRoot, itemId, () => this.persist());
    this.emit();
  }

  /**
   * Active foreground poll: retries outbox, updates prompt statuses, refreshes session & documents,
   * and fetches latest + previous revision details for the active page/document.
   */
  async pollOnce(): Promise<void> {
    await this.init();
    const auth = this.state.auth;
    if (!auth || auth.revoked) {
      return;
    }

    const hasNet = await this.host.hasPermission(PERM_INTERNET).catch(() => 0);
    if (hasNet <= 0) {
      return;
    }

    // 1. Flush any ready outbox retries.
    await this.outbox.flush(this.state, this.privateRoot, () => this.persist());
    if (auth.revoked) {
      this.emit();
      return;
    }

    try {
      // 2. Refresh non-terminal prompt statuses.
      const pendingPrompts = Object.values(this.state.activePrompts).filter(
        (p) => p.status !== 'resolved' && p.status !== 'failed',
      );
      for (const p of pendingPrompts) {
        const updated = await this.api.getPrompt(auth, p.id).catch(() => null);
        if (updated) {
          this.state.activePrompts[updated.id] = updated;
        }
      }

      // 3. Refresh documents list.
      const docs = await this.api.listDocuments(auth);
      this.documents = docs;

      // 4. Refresh session & active document if current page is bound.
      const binding = this.activePage?.binding ?? null;
      const sessionId = binding?.sessionId;
      if (sessionId) {
        this.activeSession = await this.api.getSession(auth, sessionId).catch(() => this.activeSession);
        if (this.activeSession) {
          for (const p of this.activeSession.prompts) {
            this.state.activePrompts[p.id] = p;
          }
        }
      }

      const targetDocId =
        binding?.documentId ??
        (sessionId ? docs.find((d) => d.sessionId === sessionId)?.id : undefined) ??
        this.activeDocumentDetail?.id;

      if (targetDocId) {
        await this.loadDocument(targetDocId, binding?.revision);
      }

      await this.persist();
      this.emit();
    } catch (err) {
      if (err instanceof ManualApiError && err.isAuthRevoked) {
        auth.revoked = true;
        await this.persist();
        this.setBanner('error', 'Dispositivo revocato sul server. Riassocia in Impostazioni.');
      }
    }
  }

  async loadDocument(documentId: string, compareRevision?: number): Promise<RevisionView | null> {
    await this.init();
    const auth = this.state.auth;
    if (!auth || auth.revoked) {
      return null;
    }

    const detail = await this.api.getDocument(auth, documentId);
    const latest = await this.api.getRevision(auth, documentId, 'latest');
    this.activeDocumentDetail = detail;
    this.activeRevisionView = latest;

    if (compareRevision && compareRevision !== latest.revision) {
      this.previousRevisionView = await this.api
        .getRevision(auth, documentId, compareRevision)
        .catch(() => null);
    } else if (latest.revision > 1) {
      this.previousRevisionView = await this.api
        .getRevision(auth, documentId, latest.revision - 1)
        .catch(() => null);
    } else {
      this.previousRevisionView = null;
    }

    // Download & cache section PNGs for the latest revision (immutable by URL).
    for (const section of latest.sections) {
      await this.ensureSectionPngCached(documentId, latest.revision, section.id, section.png).catch(
        () => {},
      );
      // Cache sent ink images for annotations on this section when missing locally.
      for (const ann of section.annotations.slice(0, 3)) {
        if (!this.state.cachedPromptImages[ann.id]) {
          const rel = `history/prompt_${sanitizeFileToken(ann.id)}.png`;
          const dl = await this.api
            .downloadSectionPng(auth, `/v1/device/prompts/${encodeURIComponent(ann.id)}/image`, this.storage, this.privateRoot, rel)
            .catch(() => null);
          if (dl) {
            this.state.cachedPromptImages[ann.id] = dl.path;
          }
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
    const auth = this.state.auth;
    if (!auth || auth.revoked) {
      throw new Error('Non associato');
    }
    const existing = this.state.cachedSectionPngs[relativePngUrl];
    if (existing) {
      const info = await this.storage.fileInfo(existing.path);
      if (info.exists && info.isPng) {
        return existing;
      }
    }

    const relPath = `sections/${sanitizeFileToken(documentId)}_r${revision}_${sanitizeFileToken(sectionId)}.png`;
    const dl = await this.api.downloadSectionPng(
      auth,
      relativePngUrl,
      this.storage,
      this.privateRoot,
      relPath,
    );
    const entry = { path: dl.path, width: dl.width, height: dl.height };
    this.state.cachedSectionPngs[relativePngUrl] = entry;
    await this.persist();
    return entry;
  }

  /**
   * Turns a published document section PNG into a real annotatable Supernote .note file
   * in a dedicated Note/Manual/<docId>/ folder (never overwriting user originals).
   * Handles tall sections by slicing into multi-page Nomad/Manta templates.
   */
  async openSectionForAnnotation(params: {
    documentId: string;
    revision: number;
    sectionId: string;
    forceFreshCopy?: boolean;
  }): Promise<OpenSectionResult> {
    await this.init();
    const auth = this.state.auth;
    if (!auth || auth.revoked) {
      throw new Error('Associa il dispositivo prima di aprire un piano.');
    }

    const hasRead = await this.ensurePermission(
      PERM_FILE_READ,
      'Manual legge la cartella dedicata Note/Manual per aprire la revisione.',
    );
    const hasWrite = await this.ensurePermission(
      PERM_FILE_WRITE,
      'Manual crea una nuova nota dedicata in Note/Manual senza mai sovrascrivere i tuoi file originali.',
    );
    if (!hasRead || !hasWrite) {
      throw new Error('Permessi FILE:READ e FILE:WRITE richiesti per creare il foglio annotabile.');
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
        throw new Error('Sezione non trovata nella revisione selezionata.');
      }

      const cachedPng = await this.ensureSectionPngCached(
        params.documentId,
        params.revision,
        params.sectionId,
        section.png,
      );

      const safeDoc = sanitizeFileToken(params.documentId, 'doc');
      const safeSec = sanitizeFileToken(params.sectionId, 'section');
      const noteDir = `${this.externalRoot}/Note/Manual/${safeDoc}`;
      await this.host.makeDir(noteDir);

      // Pick a non-destructive path: reuse existing note for this exact revision unless forceFreshCopy is set.
      let notePath = `${noteDir}/${safeSec}_r${params.revision}.note`;
      const alreadyExists = await this.host.exists(notePath);
      if (alreadyExists && !params.forceFreshCopy) {
        const existingPk = computePageKey(notePath, 0);
        const existingBinding = this.state.bindings[existingPk];
        if (!existingBinding) {
          this.state.bindings[existingPk] = {
            pageKey: existingPk,
            mode: 'section',
            fileKind: 'NOTE',
            page: 0,
            notePath,
            sessionId: revView.sessionId,
            documentId: params.documentId,
            revision: params.revision,
            sectionId: params.sectionId,
            docTitle: revView.title,
            sectionTitle: section.title,
            pageIndex: 0,
            pageCount: 1,
            updatedAt: new Date(this.now()).toISOString(),
          };
          await this.persist();
        }
        const opened = await this.host.openFile(notePath, 0);
        if (!opened?.success) {
          throw new Error(opened?.error?.message || 'Impossibile aprire la nota esistente.');
        }
        await this.host.closePluginView().catch(() => {});
        return {
          notePath,
          pageCount: existingBinding?.pageCount ?? 1,
          reusedExisting: true,
          revision: params.revision,
          sectionId: params.sectionId,
        };
      }

      if (alreadyExists && params.forceFreshCopy) {
        let copyNum = 2;
        while (await this.host.exists(`${noteDir}/${safeSec}_r${params.revision}_c${copyNum}.note`)) {
          copyNum++;
        }
        notePath = `${noteDir}/${safeSec}_r${params.revision}_c${copyNum}.note`;
      }

      const deviceType = await this.host.getDeviceType().catch(() => 4);
      const screen = targetScreenPixels(deviceType);
      const tilePrefix = `${safeDoc}_r${params.revision}_${safeSec}`;

      const tilesRes = await this.storage.prepareTemplateTiles(
        cachedPng.path,
        screen.width,
        screen.height,
        this.externalRoot,
        tilePrefix,
      );
      if (!tilesRes.tiles || tilesRes.tiles.length === 0) {
        throw new Error('Preparazione template PNG non riuscita.');
      }

      const created = await this.host.createNote({
        notePath,
        template: tilesRes.tiles[0],
        mode: 0,
        isPortrait: true,
      });
      if (!created?.success || !created.result) {
        throw new Error(
          created?.error?.message ||
            'Impossibile creare la nota annotabile con il template PNG della sezione.',
        );
      }

      for (let i = 1; i < tilesRes.tiles.length; i++) {
        const inserted = await this.host.insertNotePage({
          notePath,
          page: i,
          template: tilesRes.tiles[i],
        });
        if (!inserted?.success || !inserted.result) {
          throw new Error(
            inserted?.error?.message || `Impossibile inserire la pagina ${i + 1} della sezione.`,
          );
        }
      }

      // Bind every page of the newly created note to (documentId, revision, sectionId).
      const nowIso = new Date(this.now()).toISOString();
      for (let i = 0; i < tilesRes.tiles.length; i++) {
        const pk = computePageKey(notePath, i);
        this.state.bindings[pk] = {
          pageKey: pk,
          mode: 'section',
          fileKind: 'NOTE',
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
          updatedAt: nowIso,
        };
      }

      this.recordRecentNote({
        notePath,
        fileKind: 'NOTE',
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
        throw new Error(opened?.error?.message || 'Nota creata, ma impossibile aprirla.');
      }
      await this.host.closePluginView().catch(() => {});

      this.setBanner(
        'ok',
        `Aperto ${section.title} v${params.revision} (${tilesRes.tiles.length} ${tilesRes.tiles.length === 1 ? 'pagina' : 'pagine'})`,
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
    const res = await this.host.openFile(notePath, page);
    if (!res?.success) {
      throw new Error(res?.error?.message || 'Impossibile aprire la nota selezionata.');
    }
    await this.host.closePluginView().catch(() => {});
  }
}
