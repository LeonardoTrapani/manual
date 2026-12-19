import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pressable, SafeAreaView, StatusBar, StyleSheet, Text, View } from "react-native";
import { PluginManager } from "sn-plugin-lib";
import { ManualApiClient } from "./src/core/apiClient";
import { ManualController, type ControllerSnapshot } from "./src/core/controller";
import type { Arrival, OpenPlanForReviewParams } from "./src/core/types";
import { getErrorMessage } from "./src/core/errors";
import { ArrivalChooser, HomeView } from "./src/ui/HomeView";
import { hostActionQueue, type HostAction } from "./src/bridge/eventBus";
import {
  createNativeHttpBridge,
  createNativeStorageBridge,
  createSupernoteHostBridge,
} from "./src/runtime/supernoteBridge";
import { OutboxView } from "./src/ui/OutboxView";
import { PlansView } from "./src/ui/PlansView";
import { ReviewRefusals } from "./src/ui/ReviewView";
import { SettingsView } from "./src/ui/SettingsView";
import { SheetView } from "./src/ui/SheetView";
import { EINK, sharedStyles } from "./src/ui/theme";

type MainTab = "latest" | "home" | "sheet" | "plans" | "outbox" | "settings";

const FOREGROUND_POLL_MS = 6_000;

// One state writer for the SDK process, including presses before the first
// React mount and after the view has closed.
let sharedController: ManualController | undefined;

export function pluginController(): ManualController {
  if (!sharedController) {
    const host = createSupernoteHostBridge();
    const storage = createNativeStorageBridge();
    const nativeHttp = createNativeHttpBridge();
    const api = new ManualApiClient({ allowLoopbackHttp: false, nativeHttp });
    sharedController = new ManualController(host, storage, api);
  }

  return sharedController;
}

function App(): React.JSX.Element {
  const controller = pluginController();
  const [choices, setChoices] = useState<Arrival[]>([]);
  const [snap, setSnap] = useState<ControllerSnapshot>(() => controller.getSnapshot());

  const [tab, setTab] = useState<MainTab>(
    snap.reviewNotice || snap.reviewPrompt || snap.reviewProgress ? "sheet" : "home",
  );

  const [openingCheck, setOpeningCheck] = useState<Promise<void> | null>(null);
  const [openingPlan, setOpeningPlan] = useState(false);
  const [isForeground, setIsForeground] = useState<boolean>(true);
  const sessionGeneration = useRef(0);
  const [permissions, setPermissions] = useState({ internet: 0, fileRead: 0, fileWrite: 0 });

  useEffect(() => {
    const startPanelSession = () => {
      sessionGeneration.current++;
      controller.onForegroundSessionStart();
      setIsForeground(true);
    };

    // A buffered host stop, if present, takes precedence when the queue attaches.
    startPanelSession();
    const unsubscribe = controller.subscribe(setSnap);

    // A cached section can still point at the previous note while a resume
    // refresh is queued behind a poll. Keep PDF actions independent of it.
    const refreshOnOpen = async () => {
      const check = controller.refreshOnOpen();

      setOpeningCheck(check);

      try {
        await check;
      } finally {
        setOpeningCheck((current) => (current === check ? null : current));
      }
    };

    const handleAction = async (action: HostAction) => {
      if (action.type === "life_state") {
        // PluginLifeType: 2 = start (foreground), 3 = stop, 4 = unmounted, 5 = destroyed
        if (action.state === 2) {
          startPanelSession();
          await refreshOnOpen();
          setPermissions(await controller.checkPermissions());
        } else if (action.state === 3 || action.state === 4 || action.state === 5) {
          sessionGeneration.current++;
          setIsForeground(false);
          controller.onForegroundSessionEnd({ suspended: action.state !== 3 });
        }

        return;
      }

      startPanelSession();

      if (action.type === "shortcut_result") {
        const { panel } = action;

        if (panel.tab === "latest") setChoices(panel.choices);
        setTab(panel.tab);

        if (panel.tab === "settings") setPermissions(await controller.checkPermissions());

        return;
      }

      if (action.type === "open_settings") {
        setTab("settings");
        const perms = await controller.checkPermissions();
        setPermissions(perms);

        return;
      }

      if (action.type === "open_panel") {
        if (controller.getSnapshot().reviewPrompt?.reason.includes("local")) {
          await controller.cancelReview();
        }

        setTab("home");
        controller.clearBanner();
        await refreshOnOpen();
        setPermissions(await controller.checkPermissions());

        return;
      }

      if (action.type === "send_review") {
        controller.clearBanner();
        setTab("sheet");
        await controller.sendReview({ returnWhenSaved: true });

        return;
      }

      if (action.type === "send_page") {
        setTab("sheet");
        const res = await controller.sendGesture("page");

        if (res.outcome === "auth_required") {
          setTab("settings");
        }

        return;
      }

      if (action.type === "send_lasso") {
        setTab("sheet");
        const res = await controller.sendGesture("lasso");

        if (res.outcome === "auth_required") {
          setTab("settings");
        }
      }
    };

    const reportError = (err: unknown, fallback: string) => {
      controller.setErrorBanner(err instanceof Error && err.message ? err.message : fallback);
    };

    const detachQueue = hostActionQueue.attach((action) => {
      handleAction(action).catch((err) => reportError(err, "Action failed."));
    });

    (async () => {
      try {
        await controller.init();
      } catch {
        // The controller already reported the load error. Permissions are still available.
        setPermissions(await controller.checkPermissions());

        return;
      }

      setPermissions(await controller.checkPermissions());
      await refreshOnOpen();
      setPermissions(await controller.checkPermissions());
    })().catch((err) => reportError(err, "Could not initialize the Manual plugin."));

    return () => {
      sessionGeneration.current++;
      detachQueue();
      unsubscribe();
      controller.onForegroundSessionEnd();
    };
  }, [controller]);

  const pending = snap.outbox.length + snap.reviewOutbox.length;
  const authToken = snap.auth?.token ?? null;
  const authRevoked = Boolean(snap.auth?.revoked);

  // Foreground-only polling: active strictly while plugin view is mounted and foreground.
  // Depends on primitive authToken/authRevoked rather than snap.auth object identity.
  useEffect(() => {
    if (!isForeground || !authToken || authRevoked) {
      return;
    }

    const timer = setInterval(() => {
      controller.pollOnce().catch((err) => {
        controller.setErrorBanner(getErrorMessage(err, "Sync failed."));
      });
    }, FOREGROUND_POLL_MS);

    return () => clearInterval(timer);
  }, [controller, isForeground, authToken, authRevoked]);

  // clearReviewNotice also clears refusals for standalone errors. Closing the
  // result card must leave those refusals available on every tab.
  const [closedError, setClosedError] = useState<string | null>(null);

  const error =
    snap.reviewNotice?.outcome === "error" && snap.reviewRefusals.length
      ? snap.reviewNotice.message
      : null;

  const hideError = error !== null && closedError === error;
  const bannerText = snap.banner?.text;

  const summaryPrefix = `${snap.reviewRefusals.length} reviews rejected:`;

  const refusalSummary =
    snap.reviewRefusals.length > 0 &&
    (snap.reviewRefusals.some(
      (item) => bannerText === `${item.title} v${item.revision}: ${item.message}`,
    ) ||
      bannerText?.startsWith(summaryPrefix));

  useLayoutEffect(() => {
    if (closedError !== error) setClosedError(null);

    const showingResult =
      tab === "sheet" && !snap.reviewPrompt && !snap.reviewProgress && !hideError;

    if (
      refusalSummary ||
      (showingResult &&
        bannerText &&
        bannerText === snap.reviewNotice?.message &&
        (snap.banner?.kind !== "error" || snap.reviewNotice.outcome === "error"))
    ) {
      controller.clearBanner();
    }
  }, [
    controller,
    tab,
    bannerText,
    snap.reviewNotice?.message,
    snap.reviewNotice?.outcome,
    snap.reviewPrompt,
    snap.reviewProgress,
    snap.banner?.kind,
    refusalSummary,
    closedError,
    error,
    hideError,
  ]);

  const dismissRefusals = () => {
    controller.clearReviewRefusals();

    if (
      hideError ||
      (error &&
        (snap.reviewRefusals.some((item) => item.message === error) ||
          error.startsWith(summaryPrefix)))
    ) {
      controller.clearReviewNotice();
    }
  };

  const dismissReview = () => {
    if (snap.reviewPrompt) controller.cancelReview();

    if (error) setClosedError(error);
    else if (snap.reviewNotice) controller.clearReviewNotice();
  };

  const endPanelSession = () => {
    setIsForeground(false);
    controller.onForegroundSessionEnd({ suspended: false });
  };

  const handleClose = () => {
    sessionGeneration.current++;
    dismissReview();
    endPanelSession();
    PluginManager.closePluginView().catch(() => {});
  };

  const handleOpenPlan = (params: OpenPlanForReviewParams | Arrival) => {
    if (openingPlan) return;

    const generation = sessionGeneration.current;
    setOpeningPlan(true);
    const isCurrent = () => generation === sessionGeneration.current;

    const opening =
      "updated" in params
        ? controller.openArrival(params, isCurrent)
        : controller.openPlanForReview(params, isCurrent);

    opening
      .then(() => {
        // The host may omit Stop or start a new session before close resolves.
        if (generation === sessionGeneration.current) endPanelSession();
      })
      .catch((err) => {
        if (isCurrent())
          controller.setErrorBanner(getErrorMessage(err, "Could not open this PDF."));
      })
      .finally(() => setOpeningPlan(false));
  };

  const retry = () => {
    controller
      .flushOutbox(true)
      .then(() => {
        const current = controller.getSnapshot();

        if (current.reviewPrompt || current.reviewNotice) setTab("sheet");
      })
      .catch((err) => controller.setErrorBanner(getErrorMessage(err, "Could not retry.")));
  };

  const settings = () => {
    sessionGeneration.current++;

    if (tab === "sheet") dismissReview();
    setTab("settings");
    controller
      .checkPermissions()
      .then(setPermissions)
      .catch(() => {});
  };

  const navigate = (key: MainTab) => {
    sessionGeneration.current++;

    if (tab === "sheet" && key !== tab) dismissReview();
    setTab(key);
  };

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar barStyle="dark-content" backgroundColor={EINK.bg} />

      <View style={styles.topBar}>
        <Pressable style={styles.titleBlock} onPress={() => navigate("home")}>
          <Text style={styles.brand}>Manual</Text>
          {isForeground && !authRevoked && tab === "home" && snap.homeSync ? (
            <Text style={styles.syncStatus}>{snap.homeSync}</Text>
          ) : null}
        </Pressable>
        <Pressable accessibilityLabel="Settings" style={styles.headerBtn} onPress={settings}>
          <Text style={styles.headerBtnText}>⚙</Text>
        </Pressable>
        <Pressable accessibilityLabel="Close" style={styles.headerBtn} onPress={handleClose}>
          <Text style={styles.headerBtnText}>✕</Text>
        </Pressable>
      </View>
      {authRevoked ? (
        <Pressable
          accessibilityRole="button"
          style={[styles.banner, { minHeight: 52 }]}
          onPress={settings}
        >
          <Text style={sharedStyles.sectionTitle} accessibilityLiveRegion="polite">
            Token revoked
          </Text>
          <Text style={sharedStyles.secondaryBtnText}>Pair again ›</Text>
        </Pressable>
      ) : null}
      {tab === "settings" || tab === "outbox" || tab === "plans" || snap.reviewRefusals.length ? (
        <View style={styles.navBar}>
          <Pressable style={styles.navTab} onPress={() => navigate("home")}>
            <Text style={styles.navTabText}>Home</Text>
          </Pressable>
          <Pressable style={styles.navTab} onPress={() => navigate("plans")}>
            <Text style={styles.navTabText}>Documents</Text>
          </Pressable>
          <Pressable style={styles.navTab} onPress={() => navigate("sheet")}>
            <Text style={styles.navTabText}>Sheet</Text>
          </Pressable>
          <Pressable style={styles.navTab} onPress={() => navigate("outbox")}>
            <Text style={styles.navTabText}>{pending ? "Outbox (" + pending + ")" : "Outbox"}</Text>
          </Pressable>
        </View>
      ) : null}

      {openingPlan ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText} accessibilityLiveRegion="polite">
            Opening PDF…
          </Text>
        </View>
      ) : snap.banner &&
        !(tab === "sheet" && bannerText === snap.reviewNotice?.message && !snap.reviewPrompt) &&
        !(
          tab === "home" &&
          snap.banner.kind === "ok" &&
          !snap.banner.text.startsWith("Paired with")
        ) ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>
            {snap.reviewNotice?.title &&
            bannerText === snap.reviewNotice.message &&
            snap.banner.kind !== "error"
              ? `${snap.reviewNotice.title} · ${snap.banner.text}`
              : snap.banner.text}
          </Text>
          <Pressable
            accessibilityRole="button"
            style={styles.dismissBtn}
            onPress={() => controller.clearBanner()}
          >
            <Text style={sharedStyles.secondaryBtnText}>Dismiss</Text>
          </Pressable>
        </View>
      ) : null}

      <ReviewRefusals items={snap.reviewRefusals} onDismiss={dismissRefusals} />
      <View style={styles.content}>
        {tab === "latest" ? (
          <ArrivalChooser
            choices={choices}
            onOpen={handleOpenPlan}
            busy={openingPlan || snap.busy}
          />
        ) : null}

        {tab === "home" ? (
          <HomeView
            snap={snap}
            onOpen={handleOpenPlan}
            onSettings={settings}
            onRetry={retry}
            onOpenOutbox={() => navigate("outbox")}
          />
        ) : null}

        {tab === "sheet" ? (
          <SheetView
            snap={hideError ? { ...snap, reviewNotice: null } : snap}
            onOpenPlan={handleOpenPlan}
            onRetryReview={retry}
            onBackToPdf={handleClose}
            onConfirmReview={() => {
              controller
                .confirmReview({ returnWhenSaved: true })
                .catch(() => controller.setErrorBanner("Could not send the review."));
            }}
            onCancelReview={() => navigate("home")}
            onFinishReview={(destination) => {
              dismissReview();
              setTab(destination === "sheet" ? "home" : destination);
            }}
            onSendReview={() => {
              controller
                .sendReview({ returnWhenSaved: true })
                .catch(() => controller.setErrorBanner("Could not send the review."));
            }}
            onSendPage={() => {
              controller.sendGesture("page").catch((err) => {
                controller.setErrorBanner(getErrorMessage(err, "Could not send page."));
              });
            }}
            onSelectProject={(projectKey) => {
              const kind = snap.pendingProjectPick?.kind ?? "page";
              const expectedSlotKey = snap.pendingProjectPick?.context.slotKey;
              controller.sendGesture(kind, { projectKey, expectedSlotKey }).catch((err) => {
                controller.setErrorBanner(getErrorMessage(err, "Could not send to project."));
              });
            }}
            onContinueBinding={() => {
              const kind = snap.pendingProjectPick?.kind ?? "page";
              const expectedSlotKey = snap.pendingProjectPick?.context.slotKey;
              const expectedPageKey = snap.pendingProjectPick?.existingBinding?.pageKey;
              controller
                .sendGesture(kind, { continueBinding: true, expectedSlotKey, expectedPageKey })
                .catch((err) => {
                  controller.setErrorBanner(
                    getErrorMessage(err, "Could not send to existing session."),
                  );
                });
            }}
            onCancelProjectPick={() => controller.cancelProjectPick()}
            onDismissDocNotice={() => controller.clearBlockedDocNotice()}
            onOpenSectionNote={(params) => {
              controller.openSectionForAnnotation(params).catch((err) => {
                controller.setErrorBanner(
                  getErrorMessage(err, "Could not open section for annotation."),
                );
              });
            }}
            onOpenRecentNote={(notePath) => {
              controller.openRecentNote(notePath).catch((err) => {
                controller.setErrorBanner(getErrorMessage(err, "Could not open selected note."));
              });
            }}
            onGoToSettings={() => setTab("settings")}
          />
        ) : null}

        {tab === "plans" ? (
          <PlansView
            snap={snap}
            checkingSections={openingCheck !== null}
            onSelectDocument={(docId) => {
              controller.loadDocument(docId).catch((err) => {
                controller.setErrorBanner(getErrorMessage(err, "Could not load plan."));
              });
            }}
            onOpenSectionNote={(params) => {
              controller.openSectionForAnnotation(params).catch((err) => {
                controller.setErrorBanner(
                  getErrorMessage(err, "Could not open section for annotation."),
                );
              });
            }}
            onOpenPlan={handleOpenPlan}
          />
        ) : null}

        {tab === "outbox" ? (
          <OutboxView
            snap={snap}
            onRetryAll={() => {
              controller
                .flushOutbox(true)
                .then(() => {
                  if (controller.getSnapshot().reviewPrompt) {
                    setTab("sheet");
                  }
                })
                .catch((err) => {
                  controller.setErrorBanner(getErrorMessage(err, "Could not retry outbox."));
                });
            }}
            onRemoveReview={(clientId) => {
              controller.dismissReviewOutboxItem(clientId).catch(() => {
                controller.setErrorBanner("Could not remove the review from Outbox.");
              });
            }}
            onDismissOutboxItem={(id) => {
              controller.dismissOutboxItem(id).catch((err) => {
                controller.setErrorBanner(
                  err instanceof Error && err.message
                    ? err.message
                    : "Could not remove item from outbox.",
                );
              });
            }}
          />
        ) : null}

        {tab === "settings" ? (
          <SettingsView
            snap={snap}
            permissions={permissions}
            onCheckHealth={async (origin) => {
              await controller.checkServerHealth(origin);
            }}
            onPair={async (origin, code, deviceName) => {
              await controller.pairDevice(origin, code, deviceName);
              setPermissions(await controller.checkPermissions());
              setTab("home");
            }}
            onUnpair={async () => {
              await controller.unpairDevice();
            }}
            onRequestPermission={async (perm, rationale) => {
              await controller.ensurePermission(perm, rationale);
              setPermissions(await controller.checkPermissions());
            }}
          />
        ) : null}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: EINK.bg,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1.5,
    borderBottomColor: EINK.border,
    backgroundColor: EINK.bg,
  },
  titleBlock: {
    flex: 1,
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingLeft: 8,
  },
  syncStatus: { fontSize: 17, color: EINK.fg },
  brand: { fontSize: 26, fontWeight: "700", color: EINK.fg },
  headerBtn: { width: 58, minHeight: 56, alignItems: "center", justifyContent: "center" },
  headerBtnText: { fontSize: 28, color: EINK.fg },
  navBar: {
    flexDirection: "row",
    borderBottomWidth: 1.5,
    borderBottomColor: EINK.border,
    backgroundColor: EINK.surface,
  },
  navTab: {
    flex: 1,
    minHeight: 46,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
    borderRightWidth: 1,
    borderRightColor: EINK.hairline,
  },

  navTabText: {
    fontSize: 13,
    fontWeight: "700",
    color: EINK.fg,
  },

  dismissBtn: {
    ...sharedStyles.secondaryBtn,
    minHeight: sharedStyles.primaryBtn.minHeight,
    paddingHorizontal: sharedStyles.primaryBtn.paddingHorizontal,
    paddingVertical: sharedStyles.primaryBtn.paddingVertical,
  },
  banner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1.5,
    borderBottomColor: EINK.border,
    backgroundColor: EINK.surfaceStrong,
  },
  bannerText: {
    flex: 1,
    fontSize: 14,
    fontWeight: "600",
    color: EINK.fg,
  },
  content: {
    flex: 1,
  },
});

export default App;
