import { normalizeDevicePath } from "./crypto";
import { isSameOriginAndDevice } from "./origin";
import type {
  Arrival,
  AuthState,
  DocumentSummary,
  NativeStorageBridge,
  OpenPlanForReviewResult,
  PersistedState,
  SupernoteHostBridge,
} from "./types";

// Alpha.3 kept download records, but no open receipts. Import those records only
// once. In particular a failed alpha.4 open also leaves a cached file on disk.
export function openedRevisions(state: Partial<PersistedState>) {
  const versions: Record<string, number> = {};
  const account = state.auth ?? state.lastAccount;

  if (state.openedRevisions !== undefined) {
    for (const [id, revision] of Object.entries(state.openedRevisions)) {
      if (Number.isSafeInteger(revision) && revision > 0) versions[id] = revision;
    }
  } else if (account) {
    for (const file of [
      ...Object.values(state.reviewFiles ?? {}),
      ...Object.values(state.reviewCreatedPaths ?? {}),
    ]) {
      if (
        file &&
        isSameOriginAndDevice(file, account) &&
        file.documentId &&
        Number.isSafeInteger(file.revision) &&
        file.revision > 0
      ) {
        versions[file.documentId] = Math.max(versions[file.documentId] ?? 0, file.revision);
      }
    }
  }

  return versions;
}

export function arrivals(
  docs: DocumentSummary[],
  versions: Record<string, number>,
  { origin, deviceId }: AuthState,
): Arrival[] {
  return docs.flatMap(({ id, title, latestRevision }) => {
    const seen = versions[id] ?? 0;

    return latestRevision > seen
      ? [{ documentId: id, title, revision: latestRevision, updated: seen > 0, origin, deviceId }]
      : [];
  });
}

/** Only an intact, registered earlier revision at this exact path can supply a page. */
export async function resumePage(
  target: OpenPlanForReviewResult,
  state: PersistedState,
  auth: AuthState,
  host: SupernoteHostBridge,
  storage: NativeStorageBridge,
): Promise<number> {
  if (target.revision <= 1 || !target.pageCount) return 0;

  const current = await host.getCurrentFilePath().catch(() => null);

  if (!current?.success || !current.result) return 0;

  const path = normalizeDevicePath(current.result);

  const source =
    state.reviewCreatedPaths?.[path] ??
    Object.values(state.reviewFiles ?? {}).find((file) => file.localPath === path);

  if (
    !source ||
    !isSameOriginAndDevice(source, auth) ||
    source.documentId !== target.documentId ||
    source.revision >= target.revision
  )
    return 0;

  const bytes = await storage.sha256File(path).catch(() => null);

  if (bytes?.sha256 !== source.sha256) return 0;

  const page = await host.getCurrentPageNum().catch(() => null);
  const index = page?.result;
  const check = await host.getCurrentFilePath().catch(() => null);

  return check?.success &&
    check.result === current.result &&
    page?.success &&
    index !== undefined &&
    Number.isSafeInteger(index) &&
    index >= 0 &&
    index < target.pageCount
    ? index
    : 0;
}
