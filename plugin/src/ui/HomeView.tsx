import React from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { ControllerSnapshot } from "../core/controller";
import type { Arrival, OpenPlanForReviewParams } from "../core/types";
import { availablePlans, reviewStatus, waitingReview } from "./PlansView";
import { EINK, sharedStyles } from "./theme";

export function ArrivalChooser({
  choices,
  onOpen,
  busy,
}: {
  choices: Arrival[];
  onOpen: (choice: Arrival) => void;
  busy: boolean;
}): React.JSX.Element {
  return (
    <ScrollView contentContainerStyle={styles.body}>
      {choices.map((choice) => (
        <Pressable
          key={choice.documentId}
          accessibilityRole="button"
          disabled={busy}
          style={[styles.row, styles.choice]}
          onPress={() => onOpen(choice)}
        >
          <Text style={[styles.title, styles.flex]}>{choice.title}</Text>
          <Text style={styles.status}>
            {choice.updated ? "Updated · v" + choice.revision : "New"}
          </Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

interface HomeProps {
  snap: ControllerSnapshot;
  onOpen: (params: OpenPlanForReviewParams) => void;
  onSettings: () => void;
  onRetry: () => void;
  onOpenOutbox: () => void;
}

export function HomeView({
  snap,
  onOpen,
  onSettings,
  onRetry,
  onOpenOutbox,
}: HomeProps): React.JSX.Element {
  const latest = availablePlans(snap)[0];
  const status = latest && reviewStatus(snap, latest.documentId);

  const waiting = latest && waitingReview(snap, latest.documentId);

  return (
    <ScrollView contentContainerStyle={styles.body}>
      {!snap.auth || snap.auth.revoked ? (
        <View style={styles.empty}>
          <Text style={styles.title}>
            {snap.auth?.revoked ? "Pair this device again" : "Connect to My workspace"}
          </Text>
          <Pressable onPress={onSettings} style={sharedStyles.primaryBtn}>
            <Text style={sharedStyles.primaryBtnText}>Settings</Text>
          </Pressable>
        </View>
      ) : latest ? (
        <View>
          <View style={styles.row}>
            <Text style={[styles.title, styles.flex]}>{latest.title}</Text>
            <Text style={styles.version}>v{latest.revision}</Text>
            <Pressable
              style={styles.open}
              disabled={snap.busy}
              onPress={() => onOpen({ documentId: latest.documentId, revision: latest.revision })}
            >
              <Text style={styles.title}>Open ›</Text>
            </Pressable>
          </View>
          {status ? (
            <View style={styles.row}>
              <Text style={[styles.status, styles.flex]}>{status}</Text>
              {waiting?.state === "needs_confirmation" ? (
                <Pressable style={sharedStyles.secondaryBtn} onPress={onOpenOutbox}>
                  <Text style={sharedStyles.secondaryBtnText}>Open Outbox</Text>
                </Pressable>
              ) : null}
              {waiting?.state === "pending" ? (
                <Pressable style={sharedStyles.secondaryBtn} onPress={onRetry} disabled={snap.busy}>
                  <Text style={sharedStyles.secondaryBtnText}>Retry</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : (
        <Text style={styles.status}>Your latest document will appear here.</Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  body: { paddingHorizontal: 24, paddingVertical: 18 },
  row: { flexDirection: "row", alignItems: "center", gap: 18 },
  choice: { minHeight: 76, borderBottomWidth: 1, borderBottomColor: EINK.hairline },
  empty: { gap: 20, alignItems: "flex-start" },
  flex: { flex: 1 },
  title: { color: EINK.fg, fontSize: 24, lineHeight: 34, fontWeight: "700" },
  version: { color: EINK.fg, fontSize: 22 },
  status: { color: EINK.fg, fontSize: 19, lineHeight: 28 },
  open: { minHeight: 60, justifyContent: "center", paddingLeft: 12 },
});
