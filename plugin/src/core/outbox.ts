import type {
  AuthState,
  NativeStorageBridge,
  OutboxItem,
  OutboxState,
  PersistedState,
  PromptRecord,
} from "./types";
import { getErrorMessage } from "./errors";
import { isSameOriginAndDevice } from "./origin";
import { ManualApiClient, ManualApiError } from "./apiClient";

const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

export function formatOutboxState(state: OutboxState): string {
  switch (state) {
    case "pending":
      return "Waiting";
    case "sending":
      return "Sending";
    case "error":
      return "Failed";
    case "blocked_origin_mismatch":
      return "Blocked";
    case "auth_required":
      return "Pair again";
    case "needs_confirmation":
      return "Confirm";
  }
}

export function computeBackoffMs(attempts: number): number {
  const idx = Math.max(0, Math.min(BACKOFF_MS.length - 1, attempts - 1));

  return BACKOFF_MS[idx];
}

export interface FlushResult {
  sent: Array<{ item: OutboxItem; prompt: PromptRecord; replayed: boolean }>;
  dropped: Array<{ item: OutboxItem; error: ManualApiError }>;
  deferred: Array<{ item: OutboxItem; error: ManualApiError }>;
  blockedOrigin: OutboxItem[];
  authRevoked: boolean;
}

/**
 * Durable offline outbox with strict origin/device binding, idempotent retries
 * (never regenerating clientId), and automatic 4xx vs 5xx/offline classification.
 */
export class OutboxManager {
  private flushChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: ManualApiClient,
    private readonly storage: NativeStorageBridge,
    private readonly now: () => number = () => Date.now(),
    private readonly canStart: () => boolean = () => true,
  ) {}

  async flush(
    state: PersistedState,
    privateRoot: string,
    persist: () => Promise<void>,
    opts: { forceAll?: boolean } = {},
  ): Promise<FlushResult> {
    const run = this.flushChain.then(() => this.flushUnlocked(state, privateRoot, persist, opts));
    this.flushChain = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  private async flushUnlocked(
    state: PersistedState,
    privateRoot: string,
    persist: () => Promise<void>,
    opts: { forceAll?: boolean } = {},
  ): Promise<FlushResult> {
    const result: FlushResult = {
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
    const snapshotIds = state.outbox.map((item) => item.id);
    let dirty = false;

    for (const itemId of snapshotIds) {
      if (!this.canStart()) break;

      const auth: AuthState | null = state.auth;

      if (!auth || auth.revoked) {
        break;
      }

      const item = state.outbox.find((x) => x.id === itemId);

      if (!item) {
        continue;
      }

      // Security invariant: never retransmit queued items to a different origin or device.
      if (!isSameOriginAndDevice(item, auth)) {
        if (item.state !== "blocked_origin_mismatch") {
          item.state = "blocked_origin_mismatch";
          item.lastError =
            "Blocked: created under a previous pairing or another server/device. It will not be transferred to the new account: remove it from the outbox and re-send from the original sheet.";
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
        const inkAbsPath = item.inkRelPath ? `${privateRoot}/${item.inkRelPath}` : undefined;
        let inkJson = item.inkJson;

        if (!inkJson && item.inkRelPath && !this.api.usesNativeHttp) {
          const loadedInk = await this.storage.readPrivateText(privateRoot, item.inkRelPath);

          if (loadedInk) {
            inkJson = loadedInk;
          }
        }

        const res = await this.api.sendPrompt(auth, {
          meta: item.meta,
          imagePath: item.imageAbsPath,
          pagePath: item.pageAbsPath,
          inkPath: inkAbsPath,
          inkJson,
        });

        // Remove ONLY this item by id so concurrently appended items are never overwritten or lost.
        const liveIdx = state.outbox.findIndex((x) => x.id === itemId);

        if (liveIdx !== -1) {
          state.outbox.splice(liveIdx, 1);
        }

        const sameAccountNow = state.auth !== null && isSameOriginAndDevice(item, state.auth);

        if (sameAccountNow) {
          // 202 (stored) or 200 (replayed): store prompt record and preserve local ink preview.
          state.activePrompts[res.prompt.id] = res.prompt;
          state.cachedPromptImages[res.prompt.id] = item.imageAbsPath;

          // Attach sessionId ONLY to the exact opaque pageKey binding so an old offline retry
          // can never re-bind a page slot that was reassigned to another project/session.
          const pageKey = item.meta.target.pageKey;
          const existingBinding = Object.values(state.bindings).find((b) => b.pageKey === pageKey);

          if (existingBinding) {
            existingBinding.sessionId = res.prompt.sessionId;
            existingBinding.updatedAt = new Date(this.now()).toISOString();
          }

          // Record promptId on matching recent note entry if present.
          if (existingBinding?.notePath) {
            const entry = state.recentNotes.find((n) => n.notePath === existingBinding.notePath);

            if (entry && !entry.promptIds.includes(res.prompt.id)) {
              entry.promptIds.unshift(res.prompt.id);
            }
          }
        } else {
          await this.storage.deletePrivateFile(privateRoot, item.imageRelPath).catch(() => {});
        }

        if (item.pageRelPath) {
          await this.storage.deletePrivateFile(privateRoot, item.pageRelPath).catch(() => {});
        }

        if (item.inkRelPath) {
          await this.storage.deletePrivateFile(privateRoot, item.inkRelPath).catch(() => {});
        }

        await persist();
        dirty = false;
        result.sent.push({ item, prompt: res.prompt, replayed: res.replayed });
      } catch (err) {
        const apiErr =
          err instanceof ManualApiError
            ? err
            : new ManualApiError({
                status: 0,
                code: "network_error",
                message: getErrorMessage(err, "Send failed"),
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
            "Token revoked: this send will not be transferred after re-pairing. Pair the device again and re-send from the original sheet.";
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

        // Permanent 4xx (except 401 and 429): remove ONLY this item by id and clean its files.
        const liveIdx = state.outbox.findIndex((x) => x.id === itemId);

        if (liveIdx !== -1) {
          state.outbox.splice(liveIdx, 1);
        }

        // Clean up any uncommitted local binding for this rejected pageKey.
        const rejectedPageKey = item.meta.target.pageKey;

        for (const [slotKey, b] of Object.entries(state.bindings)) {
          if (b.pageKey === rejectedPageKey && !b.sessionId) {
            delete state.bindings[slotKey];
          }
        }

        await this.storage.deletePrivateFile(privateRoot, item.imageRelPath).catch(() => {});

        if (item.pageRelPath) {
          await this.storage.deletePrivateFile(privateRoot, item.pageRelPath).catch(() => {});
        }

        if (item.inkRelPath) {
          await this.storage.deletePrivateFile(privateRoot, item.inkRelPath).catch(() => {});
        }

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
    itemId: string,
    persist: () => Promise<void>,
  ): Promise<boolean> {
    const idx = state.outbox.findIndex((x) => x.id === itemId);

    if (idx === -1) {
      return false;
    }

    const [removed] = state.outbox.splice(idx, 1);
    await this.storage.deletePrivateFile(privateRoot, removed.imageRelPath).catch(() => {});

    if (removed.pageRelPath) {
      await this.storage.deletePrivateFile(privateRoot, removed.pageRelPath).catch(() => {});
    }

    if (removed.inkRelPath) {
      await this.storage.deletePrivateFile(privateRoot, removed.inkRelPath).catch(() => {});
    }

    await persist();

    return true;
  }
}
