import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pressable, SafeAreaView, StatusBar, StyleSheet, Text, View } from "react-native";
import { PluginManager } from "sn-plugin-lib";
import { ManualApiClient } from "./src/core/apiClient";
import { ManualController, type ControllerSnapshot } from "./src/core/controller";
import type { Arrival, OpenPlanForReviewParams } from "./src/core/types";
import { getErrorMessage } from "./src/core/errors";
import { REVOKED_REVIEW_MESSAGE } from "./src/core/reviewSend";
import { ArrivalChooser, HomeView, Menu } from "./src/ui/HomeView";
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

type Screen = "menu" | "latest" | "home" | "sheet" | "plans" | "outbox" | "settings";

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

  // Host actions start a new path. In-panel navigation keeps the caller for Back.
  const [path, setPath] = useState<Screen[]>(
    snap.reviewNotice || snap.reviewPrompt || snap.reviewProgress ? ["sheet"] : [],
  );

  const setScreen = useCallback((key: Screen) => {
    setPath(key === "home" ? [] : [key]);
  }, []);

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

        const revoked = controller.getSnapshot().auth?.revoked;
        const destination = revoked ? "settings" : panel.tab;

        if (revoked && panel.tab !== "settings") controller.setErrorBanner(REVOKED_REVIEW_MESSAGE);

        if (!revoked && panel.tab === "latest") setChoices(panel.choices);
        setScreen(destination);

        if (destination === "settings") setPermissions(await controller.checkPermissions());

        return;
      }

      if (action.type === "open_settings") {
        setScreen("settings");
        const perms = await controller.checkPermissions();
        setPermissions(perms);

        return;
      }

      if (action.type === "open_panel") {
        if (controller.getSnapshot().reviewPrompt?.reason.includes("local")) {
          await controller.cancelReview();
        }

        setScreen(controller.getSnapshot().auth?.revoked ? "settings" : "home");
        controller.clearBanner();
        await refreshOnOpen();
        setPermissions(await controller.checkPermissions());

        return;
      }

      if (action.type === "send_review") {
        controller.clearBanner();
        setScreen("sheet");
        await controller.sendReview({ returnWhenSaved: true });

        return;
      }

      if (action.type === "send_page") {
        setScreen("sheet");
        const res = await controller.sendGesture("page");

        if (res.outcome === "auth_required") {
          setScreen("settings");
        }

        return;
      }

      if (action.type === "send_lasso") {
        setScreen("sheet");
        const res = await controller.sendGesture("lasso");

        if (res.outcome === "auth_required") {
          setScreen("settings");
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
  }, [controller, setScreen]);

  const screen = !snap.auth ? "settings" : (path[path.length - 1] ?? "home");
  const authToken = snap.auth?.token ?? null;
  const authRevoked = Boolean(snap.auth?.revoked);

  useLayoutEffect(() => {
    if (authRevoked) setScreen("settings");
  }, [authRevoked, setScreen]);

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
  // result card must leave those refusals available on every screen.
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
      screen === "sheet" && !snap.reviewPrompt && !snap.reviewProgress && !hideError;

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
    screen,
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
        ? controller.openArrival(params, isCurrent, endPanelSession)
        : controller.openPlanForReview(params, isCurrent, endPanelSession);

    opening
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

        if (!current.auth?.revoked && (current.reviewPrompt || current.reviewNotice))
          navigate("sheet");
      })
      .catch((err) => controller.setErrorBanner(getErrorMessage(err, "Could not retry.")));
  };

  const settings = () => {
    navigate("settings");
    controller
      .checkPermissions()
      .then(setPermissions)
      .catch(() => {});
  };

  const navigate = (key: Screen) => {
    sessionGeneration.current++;

    if (screen === key) return;

    const leavingResult = screen === "sheet" && snap.reviewNotice;

    if (screen === "sheet") dismissReview();
    setPath((previous) => {
      // A dismissed result cannot be revisited. Its caller may already be the destination.
      const parents = leavingResult ? previous.slice(0, -1) : previous;

      return parents[parents.length - 1] === key ? parents : [...parents, key];
    });
  };

  const sendPage = () => {
    if (screen !== "sheet") dismissReview();
    navigate("sheet");
    controller.sendGesture("page", { expectedSlotKey: snap.activePage?.slotKey }).catch((err) => {
      controller.setErrorBanner(getErrorMessage(err, "Could not send page."));
    });
  };

  const back = () => {
    if (screen === "sheet") {
      if (snap.pendingProjectPick) controller.cancelProjectPick();
      dismissReview();
    }

    sessionGeneration.current++;
    setPath((previous) => previous.slice(0, -1));
  };

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar barStyle="dark-content" backgroundColor={EINK.bg} />

      <View style={styles.topBar}>
        <View style={styles.titleBlock}>
          <Text style={styles.brand}>Manual</Text>
          {isForeground && !authRevoked && screen === "home" && snap.homeSync ? (
            <Text style={styles.syncStatus}>{snap.homeSync}</Text>
          ) : null}
        </View>
        {snap.auth &&
          (screen === "home" ? (
            <Pressable
              accessibilityLabel="Menu"
              style={styles.headerBtn}
              onPress={() => navigate("menu")}
            >
              <Text style={styles.headerBtnText}>•••</Text>
            </Pressable>
          ) : (
            <Pressable style={[styles.headerBtn, styles.backButton]} onPress={back}>
              <Text style={styles.back}>‹ Back</Text>
            </Pressable>
          ))}
        <Pressable accessibilityLabel="Close" style={styles.headerBtn} onPress={handleClose}>
          <Text style={styles.headerBtnText}>✕</Text>
        </Pressable>
      </View>
      {openingPlan ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText} accessibilityLiveRegion="polite">
            Opening PDF…
          </Text>
        </View>
      ) : snap.banner &&
        !(
          screen === "settings" &&
          bannerText === "Open Plugins > Manual and pair this device first."
        ) &&
        !(
          authRevoked &&
          !(screen === "settings" && bannerText === REVOKED_REVIEW_MESSAGE) &&
          (bannerText?.startsWith("Token revoked:") || bannerText?.startsWith("Session revoked:"))
        ) &&
        !(screen === "sheet" && bannerText === snap.reviewNotice?.message && !snap.reviewPrompt) &&
        !(
          screen === "home" &&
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
        {screen === "latest" ? (
          <ArrivalChooser
            choices={choices}
            onOpen={handleOpenPlan}
            busy={openingPlan || snap.busy}
          />
        ) : null}

        {screen === "home" ? (
          <HomeView
            snap={snap}
            onOpen={handleOpenPlan}
            onReview={() => navigate("sheet")}
            onPair={settings}
            onRetry={retry}
            onOpenOutbox={() => navigate("outbox")}
          />
        ) : null}

        {screen === "menu" ? (
          <Menu
            onPage={!authRevoked && snap.activePage && !snap.busy ? sendPage : undefined}
            onEarlier={() => navigate("plans")}
            onDevice={settings}
          />
        ) : null}
        {screen === "sheet" ? (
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
            onCancelReview={back}
            onFinishReview={(destination) => {
              if (destination === "sheet") back();
              else navigate(destination);
            }}
            onSendReview={() => {
              controller
                .sendReview({ returnWhenSaved: true })
                .catch(() => controller.setErrorBanner("Could not send the review."));
            }}
            onSendPage={sendPage}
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
          />
        ) : null}

        {screen === "plans" ? (
          <PlansView
            snap={snap}
            onShowPage={() => {
              dismissReview();
              navigate("sheet");
            }}
            onRecentSends={() => navigate("outbox")}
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

        {screen === "outbox" ? (
          <OutboxView
            snap={snap}
            onReview={() => navigate("sheet")}
            onRetryAll={() => {
              controller
                .flushOutbox(true)
                .then(() => {
                  if (controller.getSnapshot().reviewPrompt) {
                    navigate("sheet");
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

        {screen === "settings" ? (
          <SettingsView
            snap={snap}
            permissions={permissions}
            onCheckHealth={async (origin) => {
              await controller.checkServerHealth(origin);
            }}
            onPair={async (origin, code, deviceName) => {
              await controller.pairDevice(origin, code, deviceName);
              setPermissions(await controller.checkPermissions());
              setScreen("home");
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
    paddingVertical: 6,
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
    paddingLeft: 2,
    justifyContent: "flex-start",
  },
  syncStatus: { fontSize: 17, color: EINK.fg },
  brand: { fontSize: 23, fontWeight: "700", color: EINK.fg },
  headerBtn: { width: 58, minHeight: 56, alignItems: "center", justifyContent: "center" },
  headerBtnText: { fontSize: 22, color: EINK.fg },
  backButton: { width: 76 },
  back: { fontSize: 17, fontWeight: "700", color: EINK.fg },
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
