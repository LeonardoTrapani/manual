export type FileKind = "NOTE" | "DOC";

export type PromptKind = "page" | "lasso";

export type PromptStatus =
  | "queued"
  | "delivering"
  | "held"
  | "failed"
  | "delivered"
  | "seen"
  | "resolved";

export interface AuthState {
  origin: string;
  deviceId: string;
  token: string;
  deviceName: string;
  pairedAt: string;
  revoked?: boolean;
}

export interface ProjectItem {
  key: string;
  label: string;
}

export interface PromptTarget {
  pageKey: string;
  projectKey?: string;
  documentId?: string;
  revision?: number;
  sectionId?: string;
}

export interface PromptPageInfo {
  fileKind: FileKind;
  page: number;
  width?: number;
  height?: number;
}

export interface PromptRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PromptMeta {
  clientId: string;
  kind: PromptKind;
  createdAt?: string;
  target: PromptTarget;
  page: PromptPageInfo;
  rect?: PromptRect;
}

export interface PromptRecord {
  id: string;
  clientId: string;
  kind: PromptKind;
  status: PromptStatus;
  reason: string | null;
  sessionId: string;
  documentId: string | null;
  revision: number | null;
  sectionId: string | null;
  resolvedRevision: number | null;
  createdAt: string;
}

export interface DocumentSummary {
  kind?: "plan" | "pdf";
  id: string;
  sessionId: string;
  title: string;
  latestRevision: number;
  createdAt: string;
  updatedAt: string;
}

export interface RevisionSummary {
  kind?: "plan" | "pdf";
  revision: number;
  baseRevision: number | null;
  merged: boolean;
  note: string | null;
  resolves: string[];
  createdAt: string;
}

export interface DocumentDetail extends DocumentSummary {
  revisions: RevisionSummary[];
}

export interface SectionView {
  id: string;
  title: string;
  body: string;
  figure?: {
    width: number;
    height: number;
    caption?: string;
    shapes: unknown[];
  } | null;
  png: string;
  annotations: PromptRecord[];
}

export interface RevisionView {
  kind?: "plan" | "pdf";
  documentId: string;
  sessionId: string;
  title: string;
  revision: number;
  latestRevision: number;
  createdAt: string;
  sections: SectionView[];
}

export interface SessionView {
  id: string;
  projectKey: string;
  projectLabel: string;
  title: string | null;
  documents: DocumentSummary[];
  prompts: PromptRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface PageBinding {
  /** Opaque random server-side pageKey bound to a session (never derived from path#index). */
  pageKey: string;
  /** Local lookup slot key for (notePath, page). */
  slotKey?: string;
  mode: "page" | "section";
  fileKind: FileKind;
  page: number;
  notePath: string;
  projectKey?: string;
  projectLabel?: string;
  sessionId?: string;
  documentId?: string;
  revision?: number;
  sectionId?: string;
  docTitle?: string;
  sectionTitle?: string;
  pageIndex?: number;
  pageCount?: number;
  /** Observed total page count of a .note file when this binding was created/confirmed. */
  noteTotalPages?: number;
  /** Observed SHA-256 of a DOC file when this binding was created/verified. */
  fileSha256?: string;
  updatedAt: string;
}

export interface RecentNoteEntry {
  notePath: string;
  fileKind: FileKind;
  label: string;
  documentId?: string;
  revision?: number;
  sectionId?: string;
  sessionId?: string;
  lastOpenedAt: string;
  promptIds: string[];
}

export type OutboxState =
  | "pending"
  | "sending"
  | "error"
  | "blocked_origin_mismatch"
  | "auth_required"
  | "needs_confirmation";

export interface OutboxItem {
  id: string;
  clientId: string;
  origin: string;
  deviceId: string;
  kind: PromptKind;
  meta: PromptMeta;
  imageRelPath: string;
  imageAbsPath: string;
  pageRelPath?: string;
  pageAbsPath?: string;
  inkRelPath?: string;
  /** Legacy inline ink JSON (kept optional only for migrating pre-existing state). */
  inkJson?: string;
  createdAt: string;
  attempts: number;
  nextRetryAt: number;
  state: OutboxState;
  lastError?: string;
  lastHttpStatus?: number;
}

export interface CachedImageInfo {
  path: string;
  width: number;
  height: number;
}

export interface ReviewPage {
  page: number;
  sectionId: string;
  sectionTitle: string;
  sectionPage: number;
  sectionPages: number;
  sourceTop: number;
  sourceHeight: number;
  pageTop: number;
}

export interface ReviewFile {
  kind?: "plan" | "pdf";
  documentId: string;
  sessionId: string;
  title: string;
  revision: number;
  latestRevision: number;
  createdAt: string;
  sha256: string;
  byteLength: number;
  pageCount: number | null;
  pageWidth?: number;
  pageHeight?: number;
  filename?: string;
  pages: ReviewPage[];
  pdf: string;
}

export type ReviewState = "uploading" | "submitted" | "expired";

export interface ReviewUnreadablePage {
  page: number;
  reason: string;
}

export interface Review {
  title?: string;
  source?: "local" | "manual";
  cleared?: Array<{ page: number }>;
  id: string;
  clientId: string;
  state: ReviewState;
  documentId: string;
  sessionId: string;
  revision: number;
  fileSha256: string;
  pageCount: number;
  expected: number[];
  received: number[];
  missing: number[];
  unreadable: ReviewUnreadablePage[];
  prompts: PromptRecord[];
  resolvedRevision: number | null;
  createdAt: string;
  submittedAt: string | null;
}

export type CreateReviewRequest = (
  | { source: "local"; title: string; pageCount: number }
  | { documentId: string; revision: number; pageCount?: number }
) & {
  cleared?: Array<{ page: number }>;
  clientId: string;
  createdAt?: string;
  fileSha256: string;
  pages: Array<{ page: number; clientId: string }>;
  unreadable?: ReviewUnreadablePage[];
};

export interface ReviewPageUploadMeta {
  clientId: string;
  page: {
    width: number;
    height: number;
  };
}

export type ReviewOutcome =
  | "saved"
  | "sent"
  | "queued_offline"
  | "needs_confirmation"
  | "nothing_to_send"
  | "already_sent"
  | "already_queued"
  | "file_changed"
  | "not_a_plan"
  | "cannot_identify_offline"
  | "auth_required"
  | "permission_denied"
  | "error";

export interface ActiveReviewFile {
  path: string;
  title: string;
  documentId: string;
  revision: number;
  latestRevision: number;
  pageCount: number | null;
}

export type ReviewProgressStep = "checking" | "capturing" | "saving" | "sending";

export interface ReviewProgress {
  pages?: number[];
  clearedPages?: number[];
  step: ReviewProgressStep;
  done: number;
  total: number;
}

export type ReviewPromptReason = "local" | "stale_revision" | "unreadable_pages";

export interface ReviewUnreadableDetail {
  page: number;
  reason: string;
  message: string;
}

export interface ReviewPrompt {
  reason: ReviewPromptReason[];
  title: string;
  revision: number;
  latestRevision: number;
  clearedPages?: number[];
  readyPages: number[];
  skippedPages: number[];
  unreadablePages: ReviewUnreadableDetail[];
}

export interface RefusedReviewDetail {
  title: string;
  revision: number;
  pages: number[];
  message: string;
}

export interface HeldReviewDetail {
  clientId: string;
  title: string;
  revision: number;
  latestRevision: number;
  pages: number[];
  message: string;
}

export interface ReviewNotice {
  clientId?: string;
  clearedPages?: number[];
  outcome: ReviewOutcome;
  message: string;
  pages: number[];
  /** Plan title this notice is about (never the open file unless they are the same). */
  title?: string;
  /** Plan revision this notice is about (never the open file unless they are the same). */
  revision?: number;
  skippedPages?: number[];
  unreadablePages?: number[];
  /** Every refused queued review from this flush or still undismissed, kept even alongside a success or confirmation. */
  refused?: RefusedReviewDetail[];
  /** A flush refused this specific review after its saved notice appeared. */
  refusedAfterSave?: boolean;
  /** Every queued review held for stale-revision confirmation in this flush. */
  held?: HeldReviewDetail[];
}

export interface LocalPlanEntry {
  /** Server creation time of this revision, independent of local file activity. */
  createdAt: string;
  kind?: "plan" | "pdf";
  documentId: string;
  revision: number;
  path: string;
  title?: string;
}

export interface ReviewOutboxPageItem {
  page: number;
  clientId: string;
  imageRelPath: string;
  imageAbsPath: string;
  inkRelPath?: string;
  width: number;
  height: number;
  fingerprint: string;
  uploaded: boolean;
}

export interface ReviewOutboxItem {
  /** Private capture order within this document revision. Absent on legacy drafts. */
  sequence?: number;
  source?: "local";
  cleared?: Array<{ page: number }>;
  fingerprintsRelPath?: string;
  kind?: "plan" | "pdf";
  clientId: string;
  reviewId: string | null;
  origin: string;
  deviceId: string;
  documentId: string;
  title: string;
  revision: number;
  fileSha256: string;
  /** Normalized device path of the PDF this review was captured from (absent in older state). */
  sourcePath?: string;
  /** Persisted true before the first POST /submit leaves; absent with reviewId !== null counts as true. */
  submitAttempted?: boolean;
  /** A refused create has already had its one retry with fewer erasures. */
  retriedCleared?: boolean;
  pageCount: number;
  pages: ReviewOutboxPageItem[];
  unreadable: ReviewUnreadablePage[];
  createdAt: string;
  attempts: number;
  nextRetryAt: number;
  state: OutboxState;
  latestRevision?: number;
  confirmedLatestRevision?: number;
  /** Persisted when the user cancels a held review's confirmation; keeps polls quiet across restarts until Retry now. */
  stalePromptDismissed?: boolean;
  lastError?: string;
  lastHttpStatus?: number;
}

export interface ReviewFileBinding {
  /** Older clients defaulted missing kinds to plan, so kind alone is ambiguous on disk. */
  supportsErasures?: boolean;
  kind?: "plan" | "pdf";
  sha256: string;
  origin: string;
  deviceId: string;
  documentId: string;
  sessionId: string;
  title: string;
  revision: number;
  latestRevision: number;
  byteLength: number;
  pageCount: number | null;
  pageWidth?: number;
  pageHeight?: number;
  localPath: string;
  metaRelPath: string;
  fingerprintsRelPath: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreatedReviewPathRecord {
  sha256: string;
  origin: string;
  deviceId: string;
  documentId: string;
  revision: number;
  updatedAt: string;
}

export interface LocalWrittenPdfRecord {
  sha256: string;
  updatedAt: string;
}

export interface Arrival {
  documentId: string;
  revision: number;
  title: string;
  updated: boolean;
  /** The shortcut could not identify the reader's file at tap time. */
  startAtFirstPage?: boolean;
  origin: string;
  deviceId: string;
}

export interface OpenPlanForReviewParams {
  documentId: string;
  revision?: number | "latest";
  /**
   * Asked for after `file_changed`. It needs no special path: a changed file is never reused, and an
   * intact copy is always reopened, because it holds the user's ink.
   */
  forceFreshCopy?: boolean;
}

export interface OpenPlanForReviewResult {
  path: string;
  documentId: string;
  revision: number;
  latestRevision: number;
  pageCount: number | null;
  sha256: string;
  reusedExisting: boolean;
  offline: boolean;
}

export interface ReviewActionResult {
  outcome: ReviewOutcome;
  message: string;
  pages: number[];
  review?: Review;
  outboxItem?: ReviewOutboxItem;
  prompt?: ReviewPrompt;
}

export interface PersistedRecentReview {
  source?: "local" | "manual";
  id: string;
  documentId: string;
  revision: number;
  title?: string;
  pages: number[];
  state: ReviewState;
  createdAt: string;
  submittedAt: string | null;
  resolvedRevision?: number | null;
  /** Prompt IDs still present in activePrompts (never PromptRecord objects), so recentSends stays grouped offline. */
  promptIds?: string[];
}

export interface PersistedState {
  version: 1;
  auth: AuthState | null;
  lastAccount?: { origin: string; deviceId: string } | null;
  bindings: Record<string, PageBinding>;
  recentNotes: RecentNoteEntry[];
  outbox: OutboxItem[];
  activePrompts: Record<string, PromptRecord>;
  cachedSectionPngs: Record<string, CachedImageInfo>;
  cachedPromptImages: Record<string, string>;
  reviewFiles?: Record<string, ReviewFileBinding>;
  /** Highest SDK-confirmed open per document in this pairing, independent of file eviction. */
  openedRevisions?: Record<string, number>;
  reviewCreatedPaths?: Record<string, CreatedReviewPathRecord>;
  /** Account-free safety record: path -> SHA-256 that Manual wrote there. Survives re-pairing. */
  localWrittenPdfs?: Record<string, LocalWrittenPdfRecord>;
  reviewOutbox?: ReviewOutboxItem[];
  /** Last allocated sequence per paired document revision, including dismissed drafts. */
  reviewSequences?: Record<string, number>;
  /** Private relative paths scheduled for deletion after an outbox mutation persisted; cleaned on startup if a kill interrupted deletion. */
  pendingPrivateDeletes?: string[];
  /** Compact summaries of recent submitted reviews across all plans (no prompt records). */
  recentReviews?: PersistedRecentReview[];
}

export interface StorageRoots {
  externalStorageDir: string;
}

export interface FileInfoResult {
  exists: boolean;
  byteLength: number;
  isPng: boolean;
  width?: number;
  height?: number;
}

export interface DownloadedPngResult {
  path: string;
  width: number;
  height: number;
  byteLength: number;
}

export interface FileHashResult {
  sha256: string;
  byteLength: number;
}

export interface DownloadedPdfResult {
  path: string;
  sha256: string;
  byteLength: number;
}

export interface DrawableStrokePayload {
  color: number;
  width: number;
  alpha: number;
  segments: Array<Array<[number, number]>>;
}

export interface TemplateTilesResult {
  tiles: string[];
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  pageCount: number;
}

export interface NativeHttpResponse {
  status: number;
  body: string;
}

export interface NativeHttpBridge {
  requestJson(
    method: "GET" | "POST",
    url: string,
    expectedOrigin: string,
    bearerToken: string | null,
    jsonBody: string | null,
    timeoutMs: number,
  ): Promise<NativeHttpResponse>;
  uploadPromptMultipart(
    url: string,
    expectedOrigin: string,
    bearerToken: string | null,
    metaJson: string,
    imageAbsPath: string,
    imageFileName: string,
    pageAbsPath: string | null,
    inkAbsPath: string | null,
    timeoutMs: number,
  ): Promise<NativeHttpResponse>;
}

export interface NativeStorageBridge {
  getStorageRoots(): Promise<StorageRoots>;
  readPrivateText(rootDir: string, relPath: string): Promise<string | null>;
  writePrivateText(rootDir: string, relPath: string, content: string): Promise<boolean>;
  deletePrivateFile(rootDir: string, relPath: string): Promise<boolean>;
  copyFileToPrivate(
    srcAbsPath: string,
    rootDir: string,
    relPath: string,
  ): Promise<{ path: string; byteLength: number }>;
  fileInfo(absPath: string): Promise<FileInfoResult>;
  sha256File(absPath: string): Promise<FileHashResult>;
  downloadPngToPrivate(
    url: string,
    bearerToken: string,
    expectedOrigin: string,
    rootDir: string,
    relPath: string,
  ): Promise<DownloadedPngResult>;
  downloadPdfToPublic(params: {
    url: string;
    bearerToken: string;
    expectedOrigin: string;
    expectedSha256: string;
    expectedByteLength: number;
    externalRoot: string;
    relPath: string;
    timeoutMs?: number;
  }): Promise<DownloadedPdfResult>;
  compositeDocInkPng(
    basePngPath: string,
    strokes: DrawableStrokePayload[],
    pageWidth: number,
    pageHeight: number,
    outRootDir: string,
    outRelPath: string,
  ): Promise<DownloadedPngResult>;
  prepareTemplateTiles(
    srcPngPath: string,
    targetWidth: number,
    targetHeight: number,
    externalRoot: string,
    baseRelPrefix: string,
  ): Promise<TemplateTilesResult>;
}

export interface SdkApiResponse<T> {
  success: boolean;
  result?: T;
  error?: { code?: number; message?: string };
}

export interface SdkPoint {
  x: number;
  y: number;
}

export interface SdkRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface SdkDataAccessor<T> {
  size(): Promise<number>;
  getRange(startIndex: number, count: number): Promise<T[]>;
}

export interface SdkStroke {
  penColor: number;
  penType: number;
  points: SdkDataAccessor<SdkPoint>;
  flagDraw?: SdkDataAccessor<boolean>;
  eraseLineTrailNums?: SdkDataAccessor<number>;
}

export interface SdkElement {
  uuid: string;
  type: number;
  numInPage: number;
  thickness?: number;
  status?: number;
  stroke?: SdkStroke | null;
  recycle?: () => Promise<void> | void;
}

export interface SdkLassoPreview {
  imagePath: string;
  rect: SdkRect;
  rotateDegree?: number;
}

export interface SupernoteHostBridge {
  getPluginDirPath(): Promise<string | null | undefined>;
  getDeviceType(): Promise<number>;
  hasPermission(permission: string): Promise<number>;
  requestPermission(permission: string, desc?: string): Promise<number>;
  showPluginView(): Promise<boolean>;
  closePluginView(): Promise<boolean>;
  getCurrentFilePath(): Promise<SdkApiResponse<string>>;
  getCurrentPageNum(): Promise<SdkApiResponse<number>>;
  getCurrentTotalPages(): Promise<SdkApiResponse<number>>;
  getNoteTotalPageNum(notePath: string): Promise<SdkApiResponse<number>>;
  getPageSize(
    notePath: string,
    page: number,
  ): Promise<SdkApiResponse<{ width: number; height: number }>>;
  saveCurrentNote(): Promise<SdkApiResponse<boolean>>;
  generateNotePng(params: {
    notePath: string;
    page: number;
    times: number;
    pngPath: string;
    type: number;
  }): Promise<SdkApiResponse<boolean>>;
  generateCurrentDocImage(
    page: number,
    pngPath: string,
    size: { width: number; height: number },
    type: number,
  ): Promise<SdkApiResponse<boolean>>;
  getElementCounts?(notePath: string, page: number): Promise<SdkApiResponse<number>>;
  getElements(page: number, notePath: string): Promise<SdkApiResponse<SdkElement[]>>;
  getMarkPages(filePath: string): Promise<SdkApiResponse<number[]>>;
  recycleElement(uuid: string): void;
  generateLassoPreview(imagePath: string): Promise<SdkApiResponse<SdkLassoPreview>>;
  getLassoRect(): Promise<SdkApiResponse<SdkRect>>;
  createNote(params: {
    notePath: string;
    template: string;
    mode: number;
    isPortrait: boolean;
  }): Promise<SdkApiResponse<boolean>>;
  insertNotePage(params: {
    notePath: string;
    page: number;
    template: string;
  }): Promise<SdkApiResponse<boolean>>;
  openFile(filePath: string, page: number): Promise<SdkApiResponse<boolean>>;
  exists(filePath: string): Promise<boolean>;
  makeDir(dirPath: string): Promise<boolean>;
}
