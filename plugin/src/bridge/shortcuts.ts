import type { ManualController } from "../core/controller";
import { getErrorMessage, isOpenFileChangedError } from "../core/errors";
import type { SupernoteHostBridge } from "../core/types";
import type { HostActionQueue, Panel, Shortcut } from "./eventBus";

async function runShortcut(
  controller: ManualController,
  action: Shortcut,
  isCurrent: () => boolean,
): Promise<Panel | null> {
  controller.clearBanner();

  if (action === "open_latest") {
    const choices = await controller.openLatest(isCurrent);

    return choices.length ? { tab: "latest", choices } : null;
  }

  const result = await controller.sendFromToolbar(action);

  const snap = controller.getSnapshot();

  if (result.outcome === "sent" && !snap.reviewRefusals.length && !snap.reviewNotice?.held?.length)
    return null;

  return {
    tab: action === "send_page" && result.outcome === "auth_required" ? "settings" : "sheet",
  };
}

/** Installed before the SDK listener. Only navigation waits for a React component. */
export function installShortcuts(
  queue: HostActionQueue,
  controller: ManualController,
  host: Pick<SupernoteHostBridge, "showPluginView">,
): void {
  controller.onForegroundSessionEnd();
  queue.installShortcuts(
    async (action, isCurrent) => {
      let panel: Panel | null;

      try {
        panel = await runShortcut(controller, action, isCurrent);
      } catch (error) {
        if (!isCurrent() || isOpenFileChangedError(error)) return null;

        controller.setErrorBanner(getErrorMessage(error, "Could not finish this action."));
        panel = { tab: "home" };
      }

      if (!panel || !isCurrent()) return null;

      if (!(await host.showPluginView().catch(() => false))) {
        controller.setErrorBanner(
          "Could not display Manual. Open Manual to check your review or retry.",
        );

        return null;
      }

      return panel;
    },
    () => controller.onForegroundSessionEnd(),
  );
}
