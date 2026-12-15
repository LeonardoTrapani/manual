import React, { useEffect, useRef, useState } from "react";
import { Pressable, SafeAreaView, StatusBar, StyleSheet, Text, View } from "react-native";
import { PluginManager } from "sn-plugin-lib";
import { ManualApiClient } from "./src/core/apiClient";
import { ManualController, type ControllerSnapshot } from "./src/core/controller";
import { formatOriginHost } from "./src/core/origin";
import { hostActionQueue, type HostAction } from "./src/bridge/eventBus";
import {
  attachSupernoteListeners,
  createNativeHttpBridge,
  createNativeStorageBridge,
  createSupernoteHostBridge,
} from "./src/runtime/supernoteBridge";
import { OutboxView } from "./src/ui/OutboxView";
import { PlansView } from "./src/ui/PlansView";
import { SettingsView } from "./src/ui/SettingsView";
import { SheetView } from "./src/ui/SheetView";
import { EINK, sharedStyles } from "./src/ui/theme";

type MainTab = "sheet" | "plans" | "outbox" | "settings";

const FOREGROUND_POLL_MS = 6_000;

function App(): React.JSX.Element {
  const controllerRef = useRef<ManualController | null>(null);

  if (!controllerRef.current) {
    attachSupernoteListeners();
    const host = createSupernoteHostBridge();
    const storage = createNativeStorageBridge();
    const nativeHttp = createNativeHttpBridge();
    const api = new ManualApiClient({ allowLoopbackHttp: false, nativeHttp });
    controllerRef.current = new ManualController(host, storage, api);
  }

  const controller = controllerRef.current;

  const [snap, setSnap] = useState<ControllerSnapshot>(() => controller.getSnapshot());
  const [tab, setTab] = useState<MainTab>("sheet");
  const [isForeground, setIsForeground] = useState<boolean>(true);
  const [permissions, setPermissions] = useState({ internet: 0, fileRead: 0, fileWrite: 0 });

  useEffect(() => {
    const unsubscribe = controller.subscribe(setSnap);

    const handleAction = async (action: HostAction) => {
      if (action.type === "life_state") {
        // PluginLifeType: 2 = start (foreground), 3 = stop, 4 = unmounted, 5 = destroyed
        if (action.state === 2) {
          setIsForeground(true);
          await controller.refreshActivePage();
          await controller.pollOnce({ permissionPrompt: "once_per_session" });
          setPermissions(await controller.checkPermissions());
        } else if (action.state === 3 || action.state === 4 || action.state === 5) {
          setIsForeground(false);
          controller.onForegroundSessionEnd();
        }

        return;
      }

      if (action.type === "open_settings") {
        setTab("settings");
        const perms = await controller.checkPermissions();
        setPermissions(perms);

        return;
      }

      if (action.type === "open_panel") {
        setTab("sheet");
        await controller.refreshActivePage();
        await controller.pollOnce({ permissionPrompt: "once_per_session" });
        setPermissions(await controller.checkPermissions());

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
      handleAction(action).catch((err) => reportError(err, "Errore durante l’azione richiesta."));
    });

    (async () => {
      await controller.init();
      setPermissions(await controller.checkPermissions());
      await controller.refreshActivePage();
      await controller.pollOnce({ permissionPrompt: "once_per_session" });
      setPermissions(await controller.checkPermissions());
    })().catch((err) => reportError(err, "Impossibile inizializzare il plugin Manual."));

    return () => {
      detachQueue();
      unsubscribe();
    };
  }, [controller]);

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
        controller.setErrorBanner(
          err instanceof Error && err.message ? err.message : "Errore durante la sincronizzazione.",
        );
      });
    }, FOREGROUND_POLL_MS);

    return () => clearInterval(timer);
  }, [controller, isForeground, authToken, authRevoked]);

  const handleClose = () => {
    setIsForeground(false);
    controller.onForegroundSessionEnd();
    PluginManager.closePluginView().catch(() => {});
  };

  const handleManualRefresh = async () => {
    try {
      await controller.refreshActivePage();
      await controller.pollOnce({ permissionPrompt: "always" });
      setPermissions(await controller.checkPermissions());
    } catch (err) {
      controller.setErrorBanner(
        err instanceof Error && err.message ? err.message : "Impossibile aggiornare lo stato.",
      );
    }
  };

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar barStyle="dark-content" backgroundColor={EINK.bg} />

      <View style={styles.topBar}>
        <View style={styles.titleBlock}>
          <Text style={styles.brand}>Manual</Text>
          <Text style={styles.hostLabel} numberOfLines={1}>
            {snap.auth
              ? snap.auth.revoked
                ? "Token revocato"
                : formatOriginHost(snap.auth.origin)
              : "Non associato"}
          </Text>
        </View>
        <View style={sharedStyles.row}>
          <Pressable style={styles.headerBtn} onPress={handleManualRefresh}>
            <Text style={styles.headerBtnText}>Aggiorna</Text>
          </Pressable>
          <Pressable style={styles.closeBtn} onPress={handleClose}>
            <Text style={styles.closeBtnText}>✕</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.navBar}>
        {(
          [
            ["sheet", "Foglio"],
            ["plans", `Piani (${snap.documents.length})`],
            ["outbox", snap.outbox.length > 0 ? `Coda (${snap.outbox.length})` : "Coda"],
            ["settings", "Impostazioni"],
          ] as Array<[MainTab, string]>
        ).map(([key, label]) => (
          <Pressable
            key={key}
            style={[styles.navTab, tab === key && styles.navTabActive]}
            onPress={() => setTab(key)}
          >
            <Text style={[styles.navTabText, tab === key && styles.navTabTextActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>

      {snap.banner ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{snap.banner.text}</Text>
          <Pressable onPress={() => controller.clearBanner()}>
            <Text style={styles.bannerDismiss}>Chiudi</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.content}>
        {tab === "sheet" ? (
          <SheetView
            snap={snap}
            onSendPage={() => {
              controller.sendGesture("page").catch((err) => {
                controller.setErrorBanner(
                  err instanceof Error && err.message ? err.message : "Invio pagina non riuscito.",
                );
              });
            }}
            onSelectProject={(projectKey) => {
              const kind = snap.pendingProjectPick?.kind ?? "page";
              const expectedSlotKey = snap.pendingProjectPick?.context.slotKey;
              controller.sendGesture(kind, { projectKey, expectedSlotKey }).catch((err) => {
                controller.setErrorBanner(
                  err instanceof Error && err.message
                    ? err.message
                    : "Invio con progetto non riuscito.",
                );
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
                    err instanceof Error && err.message
                      ? err.message
                      : "Invio sul thread esistente non riuscito.",
                  );
                });
            }}
            onCancelProjectPick={() => controller.cancelProjectPick()}
            onDismissDocNotice={() => controller.clearBlockedDocNotice()}
            onOpenSectionNote={(params) => {
              controller.openSectionForAnnotation(params).catch((err) => {
                controller.setErrorBanner(
                  err instanceof Error ? err.message : "Impossibile aprire la sezione annotabile.",
                );
              });
            }}
            onOpenRecentNote={(notePath) => {
              controller.openRecentNote(notePath).catch((err) => {
                controller.setErrorBanner(
                  err instanceof Error ? err.message : "Impossibile aprire la nota selezionata.",
                );
              });
            }}
            onGoToSettings={() => setTab("settings")}
          />
        ) : null}

        {tab === "plans" ? (
          <PlansView
            snap={snap}
            onSelectDocument={(docId) => {
              controller.loadDocument(docId).catch((err) => {
                controller.setErrorBanner(
                  err instanceof Error && err.message
                    ? err.message
                    : "Impossibile caricare il piano.",
                );
              });
            }}
            onOpenSectionNote={(params) => {
              controller.openSectionForAnnotation(params).catch((err) => {
                controller.setErrorBanner(
                  err instanceof Error ? err.message : "Impossibile aprire la sezione annotabile.",
                );
              });
            }}
            onRefresh={() => {
              controller
                .pollOnce({ permissionPrompt: "always" })
                .then(async () => setPermissions(await controller.checkPermissions()))
                .catch((err) => {
                  controller.setErrorBanner(
                    err instanceof Error && err.message
                      ? err.message
                      : "Aggiornamento piani non riuscito.",
                  );
                });
            }}
          />
        ) : null}

        {tab === "outbox" ? (
          <OutboxView
            snap={snap}
            onRetryAll={() => {
              controller.flushOutbox(true).catch((err) => {
                controller.setErrorBanner(
                  err instanceof Error && err.message
                    ? err.message
                    : "Impossibile ritentare la coda.",
                );
              });
            }}
            onDismissOutboxItem={(id) => {
              controller.dismissOutboxItem(id).catch((err) => {
                controller.setErrorBanner(
                  err instanceof Error && err.message
                    ? err.message
                    : "Impossibile rimuovere dalla coda.",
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
              setTab("sheet");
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
    marginRight: 10,
  },
  brand: {
    fontSize: 22,
    fontWeight: "700",
    color: EINK.fg,
  },
  hostLabel: {
    fontSize: 12,
    color: EINK.muted,
    marginTop: 2,
  },
  headerBtn: {
    borderWidth: 1.5,
    borderColor: EINK.border,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 40,
    justifyContent: "center",
  },
  headerBtnText: {
    fontSize: 13,
    fontWeight: "700",
    color: EINK.fg,
  },
  closeBtn: {
    borderWidth: 1.5,
    borderColor: EINK.border,
    borderRadius: 6,
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  closeBtnText: {
    fontSize: 18,
    fontWeight: "700",
    color: EINK.fg,
  },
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
  navTabActive: {
    backgroundColor: EINK.inverseBg,
  },
  navTabText: {
    fontSize: 13,
    fontWeight: "700",
    color: EINK.fg,
  },
  navTabTextActive: {
    color: EINK.inverseFg,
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
  bannerDismiss: {
    fontSize: 13,
    fontWeight: "700",
    color: EINK.fg,
    textDecorationLine: "underline",
  },
  content: {
    flex: 1,
  },
});

export default App;
