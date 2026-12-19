import React from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { ControllerSnapshot } from "../core/controller";
import type { Arrival, OpenPlanForReviewParams, OutboxState } from "../core/types";
import { availablePlans, reviewStatus } from "./PlansView";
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
  onPair: () => void;
  onRetry: () => void;
  onOpenOutbox: () => void;
  onReview: () => void;
}

const states: Record<OutboxState, string> = {
  pending: "queued on this device",
  sending: "sending",
  error: "failed",
  auth_required: "needs pairing",
  needs_confirmation: "needs confirmation",
  blocked_origin_mismatch: "blocked after pairing again",
};

export function HomeView({
  snap,
  onOpen,
  onPair,
  onRetry,
  onOpenOutbox,
  onReview,
}: HomeProps): React.JSX.Element {
  const plans = availablePlans(snap);
  const visible = new Set(plans.map((plan) => plan.documentId));

  const pending = [
    ...snap.reviewOutbox.map((item) => ({
      id: "review-" + item.clientId,
      documentId: item.documentId,
      title: item.title,
      label: item.source === "local" ? "Review" : "Review of v" + item.revision,
      state: item.state,
    })),
    ...snap.outbox.map((item) => ({
      id: "page-" + item.id,
      documentId: item.meta.target.documentId,
      title:
        item.sourceTitle ||
        item.meta.target.sectionId ||
        item.meta.target.projectKey ||
        item.meta.target.documentId ||
        (item.meta.page.fileKind === "NOTE" ? "Notebook" : "Document"),
      label: (item.kind === "lasso" ? "Selection on page " : "Page ") + (item.meta.page.page + 1),
      state: item.state,
    })),
  ];

  const rows = new Map<string | undefined, React.JSX.Element[]>();

  for (const { id, documentId, state, title, label } of pending) {
    const target =
      documentId && visible.has(documentId) && state !== "blocked_origin_mismatch"
        ? documentId
        : undefined;

    const items = rows.get(target) ?? [];
    items.push(
      <View key={id} style={styles.statusRow}>
        <Text style={[styles.status, styles.flex]}>
          {!target && title ? title + " · " : ""}
          {label} {states[state]}
        </Text>
        {!snap.auth?.revoked && (state === "pending" || state === "error") ? (
          <Pressable style={sharedStyles.secondaryBtn} onPress={onRetry} disabled={snap.busy}>
            <Text style={sharedStyles.secondaryBtnText}>Retry</Text>
          </Pressable>
        ) : null}
        <Pressable style={styles.open} onPress={onOpenOutbox}>
          <Text style={sharedStyles.secondaryBtnText}>
            {state === "needs_confirmation" ? "Open Outbox" : "Details"}
          </Text>
        </Pressable>
      </View>,
    );
    rows.set(target, items);
  }

  return (
    <ScrollView contentContainerStyle={styles.body}>
      {snap.auth?.revoked ? (
        <View style={styles.statusRow}>
          <Text style={[styles.status, styles.flex]}>Access revoked</Text>
          <Pressable style={sharedStyles.secondaryBtn} onPress={onPair}>
            <Text style={sharedStyles.secondaryBtnText}>Pair again</Text>
          </Pressable>
        </View>
      ) : null}
      {rows.get(undefined)}
      {plans.map(({ documentId, title, revision }) => {
        const waiting = rows.get(documentId);
        const status = waiting ? null : reviewStatus(snap, documentId);

        return (
          <View key={documentId} style={styles.document}>
            <View style={styles.row}>
              <Text style={[styles.title, styles.flex]}>{title}</Text>
              <Text style={styles.version}>v{revision}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={"Open " + title + " v" + revision}
                style={styles.open}
                disabled={snap.busy}
                onPress={() => onOpen({ documentId, revision })}
              >
                <Text style={styles.action}>Open ›</Text>
              </Pressable>
            </View>
            {waiting}
            {status ? (
              <Pressable style={styles.open} onPress={onOpenOutbox}>
                <Text style={styles.status}>{status}</Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
      {!plans.length && !pending.length ? (
        <Text style={styles.status}>Your documents will appear here.</Text>
      ) : null}
      {snap.reviewNotice || snap.reviewPrompt || snap.reviewProgress ? (
        <Pressable style={styles.open} onPress={onReview}>
          <Text style={styles.action}>Review details</Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}

export function Menu({
  onPage,
  onEarlier,
  onDevice,
}: {
  onPage?: () => void;
  onEarlier: () => void;
  onDevice: () => void;
}): React.JSX.Element {
  const item = (label: string, onPress: () => void) => (
    <Pressable accessibilityRole="button" onPress={onPress} style={[styles.row, styles.choice]}>
      <Text style={[styles.title, styles.flex]}>{label}</Text>
      <Text style={styles.action}>›</Text>
    </Pressable>
  );

  return (
    <ScrollView contentContainerStyle={styles.body}>
      {onPage ? item("Send this page", onPage) : null}
      {item("Earlier versions", onEarlier)}
      {item("Device", onDevice)}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  body: { paddingHorizontal: 17, paddingBottom: 18 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 68, paddingVertical: 6 },
  statusRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 6 },
  document: { borderBottomWidth: 1, borderBottomColor: EINK.hairline },
  choice: { minHeight: 57, borderBottomWidth: 1, borderBottomColor: EINK.hairline },
  flex: { flex: 1 },
  title: { color: EINK.fg, fontSize: 18, lineHeight: 23, fontWeight: "700" },
  action: { color: EINK.fg, fontSize: 17, fontWeight: "700" },
  version: { color: EINK.fg, fontSize: 16 },
  status: { color: EINK.fg, fontSize: 16, lineHeight: 22 },
  open: { minHeight: 50, justifyContent: "center" },
});
