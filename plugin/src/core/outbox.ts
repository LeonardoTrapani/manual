import type {
  AuthState,
  NativeStorageBridge,
  OutboxItem,
  PersistedState,
  PromptRecord,
} from './types';
import { isSameOriginAndDevice } from './origin';
import { ManualApiClient, ManualApiError } from './apiClient';

const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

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
  constructor(
    private readonly api: ManualApiClient,
    private readonly storage: NativeStorageBridge,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async flush(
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

    const auth: AuthState | null = state.auth;
    if (!auth || auth.revoked) {
      return result;
    }

    const currentTime = this.now();
    const remaining: OutboxItem[] = [];
    let stopForAuth = false;

    for (const item of state.outbox) {
      if (stopForAuth) {
        remaining.push(item);
        continue;
      }

      // Security invariant: never retransmit queued items to a different origin or device.
      if (!isSameOriginAndDevice(item, auth)) {
        item.state = 'blocked_origin_mismatch';
        item.lastError =
          'Bloccato: elemento creato per un altro server o dispositivo. Non verrà ritrasmesso.';
        result.blockedOrigin.push(item);
        remaining.push(item);
        continue;
      }

      if (item.state === 'blocked_origin_mismatch') {
        result.blockedOrigin.push(item);
        remaining.push(item);
        continue;
      }

      if (!opts.forceAll && item.nextRetryAt > currentTime) {
        remaining.push(item);
        continue;
      }

      item.state = 'sending';
      try {
        const res = await this.api.sendPrompt(auth, {
          meta: item.meta,
          imagePath: item.imageAbsPath,
          pagePath: item.pageAbsPath,
          inkJson: item.inkJson,
        });

        // 202 (stored) or 200 (replayed): drop from queue and store prompt record.
        state.activePrompts[res.prompt.id] = res.prompt;
        // Preserve a local copy of the sent ink image so the revision screen can display it immediately.
        state.cachedPromptImages[res.prompt.id] = item.imageAbsPath;

        // Bind pageKey to sessionId on first send so repeat rounds reuse the same thread.
        const pageKey = item.meta.target.pageKey;
        const existingBinding = state.bindings[pageKey];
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

        if (item.pageRelPath) {
          await this.storage.deletePrivateFile(privateRoot, item.pageRelPath).catch(() => {});
        }
        result.sent.push({ item, prompt: res.prompt, replayed: res.replayed });
      } catch (err) {
        const apiErr =
          err instanceof ManualApiError
            ? err
            : new ManualApiError({
                status: 0,
                code: 'network_error',
                message: err instanceof Error ? err.message : 'Errore invio',
                isNetworkError: true,
              });

        item.lastHttpStatus = apiErr.status;
        item.lastError = apiErr.message;

        if (apiErr.isAuthRevoked) {
          auth.revoked = true;
          item.state = 'auth_required';
          item.nextRetryAt = currentTime;
          remaining.push(item);
          result.authRevoked = true;
          stopForAuth = true;
          continue;
        }

        if (apiErr.isRetryable) {
          item.attempts += 1;
          item.state = 'pending';
          item.nextRetryAt = currentTime + computeBackoffMs(item.attempts);
          remaining.push(item);
          result.deferred.push({ item, error: apiErr });
          continue;
        }

        // Permanent 4xx (except 401 and 429): drop from queue per PROTOCOL.md and report error.
        await this.storage.deletePrivateFile(privateRoot, item.imageRelPath).catch(() => {});
        if (item.pageRelPath) {
          await this.storage.deletePrivateFile(privateRoot, item.pageRelPath).catch(() => {});
        }
        result.dropped.push({ item, error: apiErr });
      }
    }

    state.outbox = remaining;
    await persist();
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
    await persist();
    return true;
  }
}
