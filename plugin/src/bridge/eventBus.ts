export const BUTTON_ID_MANUAL = 101;

export const BUTTON_ID_SEND_PAGE = 102;

export const BUTTON_ID_SEND_REVIEW = 103;

export const BUTTON_ID_SEND_DOC_PAGE = 104;

export const BUTTON_ID_SEND_LASSO = 201;

export type HostAction =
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

  constructor(private readonly now: () => number = () => Date.now()) {}

  pushButton(buttonId: number): void {
    const ts = this.now();
    const key = `btn:${buttonId}`;

    if (key === this.lastButtonKey && ts - this.lastButtonAt < 350) {
      return;
    }

    this.lastButtonKey = key;
    this.lastButtonAt = ts;

    if (buttonId === BUTTON_ID_SEND_PAGE || buttonId === BUTTON_ID_SEND_DOC_PAGE) {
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
    this.enqueue({ type: "open_settings", timestamp: this.now() });
  }

  pushLifeState(state: number): void {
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
        this.listener = null;
      }
    };
  }
}

export const hostActionQueue = new HostActionQueue();
