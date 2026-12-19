import type { Arrival } from "../core/types";

export const BUTTON_ID_MANUAL = 101;

export const BUTTON_ID_SEND_PAGE = 102;

export const BUTTON_ID_SEND_REVIEW = 103;

export const BUTTON_ID_SEND_DOC_PAGE = 104;

export const BUTTON_ID_OPEN_LATEST = 105;

export const BUTTON_ID_SEND_LASSO = 201;

export type Shortcut = "open_latest" | "send_review" | "send_page";

const shortcuts = new Map<number, Shortcut>([
  [BUTTON_ID_OPEN_LATEST, "open_latest"],
  [BUTTON_ID_SEND_REVIEW, "send_review"],
  [BUTTON_ID_SEND_PAGE, "send_page"],
]);

export type Panel = { tab: "home" | "sheet" | "settings" } | { tab: "latest"; choices: Arrival[] };

export type HostAction =
  | { type: "shortcut_result"; panel: Panel; timestamp: number }
  | { type: "open_latest"; timestamp: number }
  | { type: "open_panel"; timestamp: number }
  | { type: "send_page"; timestamp: number }
  | { type: "send_review"; timestamp: number }
  | { type: "send_lasso"; timestamp: number }
  | { type: "open_settings"; timestamp: number }
  | { type: "life_state"; state: number; timestamp: number };

export type HostActionListener = (action: HostAction) => void;

/**
 * Buffers Supernote button, config-button, and lifecycle events arriving on cold start
 * (before React mounts) and dispatches immediately on warm start.
 * Deduplicates rapid duplicate button emissions within a short window.
 */
export class HostActionQueue {
  private pending: HostAction[] = [];
  private listener: HostActionListener | null = null;
  private lastButtonKey = "";
  private lastButtonAt = 0;

  private shortcut?: (action: Shortcut, isCurrent: () => boolean) => Promise<Panel | null>;
  private onSuspend?: () => void;
  private generation = 0;
  private running = false;

  constructor(private readonly now: () => number = () => Date.now()) {}

  installShortcuts(handler: NonNullable<HostActionQueue["shortcut"]>, onSuspend: () => void): void {
    this.onSuspend = onSuspend;
    this.shortcut = handler;
  }

  async pushButton(buttonId: number): Promise<void> {
    const ts = this.now();
    const key = `btn:${buttonId}`;

    if (key === this.lastButtonKey && ts - this.lastButtonAt < 350) {
      return;
    }

    this.lastButtonKey = key;
    this.lastButtonAt = ts;

    const shortcut = shortcuts.get(buttonId);

    if (shortcut && this.shortcut) {
      if (this.running) return;
      this.running = true;
      const generation = ++this.generation;
      const isCurrent = () => generation === this.generation;

      try {
        const panel = await this.shortcut(shortcut, isCurrent);

        if (panel && isCurrent()) {
          this.enqueue({ type: "shortcut_result", panel, timestamp: ts });
        }
      } finally {
        this.running = false;
      }

      return;
    }

    this.generation++;

    if (buttonId === BUTTON_ID_OPEN_LATEST) {
      this.enqueue({ type: "open_latest", timestamp: ts });
    } else if (buttonId === BUTTON_ID_SEND_PAGE || buttonId === BUTTON_ID_SEND_DOC_PAGE) {
      this.enqueue({ type: "send_page", timestamp: ts });
    } else if (buttonId === BUTTON_ID_SEND_REVIEW) {
      this.enqueue({ type: "send_review", timestamp: ts });
    } else if (buttonId === BUTTON_ID_SEND_LASSO) {
      this.enqueue({ type: "send_lasso", timestamp: ts });
    } else if (buttonId === BUTTON_ID_MANUAL) {
      this.enqueue({ type: "open_panel", timestamp: ts });
    }
  }

  pushConfigButton(): void {
    this.generation++;
    this.enqueue({ type: "open_settings", timestamp: this.now() });
  }

  pushLifeState(state: number): void {
    if (state === 3 || state === 4 || state === 5) this.generation++;

    if (!this.listener && (state === 4 || state === 5)) this.onSuspend?.();

    this.enqueue({ type: "life_state", state, timestamp: this.now() });
  }

  private enqueue(action: HostAction): void {
    if (this.listener) {
      this.listener(action);

      return;
    }

    this.pending.push(action);

    if (this.pending.length > 20) {
      this.pending.shift();
    }
  }

  attach(listener: HostActionListener): () => void {
    this.listener = listener;
    const queued = this.pending.splice(0, this.pending.length);

    for (const action of queued) {
      listener(action);
    }

    return () => {
      if (this.listener === listener) {
        this.generation++;
        this.listener = null;
      }
    };
  }
}

export const hostActionQueue = new HostActionQueue();
