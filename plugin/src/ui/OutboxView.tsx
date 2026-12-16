import React from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { describePromptStatus, type ControllerSnapshot } from "../core/controller";
import { formatOutboxState } from "../core/outbox";
import { sharedStyles } from "./theme";

interface OutboxViewProps {
  snap: ControllerSnapshot;
  onRetryAll: () => void;
  onDismissOutboxItem: (id: string) => void;
}

export function OutboxView({
  snap,
  onRetryAll,
  onDismissOutboxItem,
}: OutboxViewProps): React.JSX.Element {
  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      <View style={sharedStyles.card}>
        <View style={sharedStyles.rowBetween}>
          <View style={styles.flex1}>
            <Text style={sharedStyles.eyebrow}>PRIVATE OFFLINE OUTBOX</Text>
            <Text style={sharedStyles.sectionTitle}>
              {snap.outbox.length === 0
                ? "No pending sends"
                : `${snap.outbox.length} ${snap.outbox.length === 1 ? "pending send" : "pending sends"}`}
            </Text>
          </View>
          {snap.outbox.length > 0 ? (
            <Pressable
              style={[sharedStyles.primaryBtn, snap.busy && sharedStyles.disabledBtn]}
              disabled={snap.busy}
              onPress={onRetryAll}
            >
              <Text style={sharedStyles.primaryBtnText}>Retry now</Text>
            </Pressable>
          ) : null}
        </View>

        <Text style={sharedStyles.mutedText}>
          Retries never create duplicate notes, and queued items are never sent to a different
          server or pairing than the one they were created for.
        </Text>

        {snap.outbox.map((item) => (
          <View key={item.id} style={[sharedStyles.subtleCard, styles.itemGap]}>
            <View style={sharedStyles.rowBetween}>
              <Text style={sharedStyles.bodyText}>
                {item.kind === "lasso" ? "Lasso" : "Page"} · {item.meta.page.fileKind} p.
                {item.meta.page.page + 1}
              </Text>
              <View style={sharedStyles.pill}>
                <Text style={sharedStyles.pillText}>{formatOutboxState(item.state)}</Text>
              </View>
            </View>
            <Text style={sharedStyles.mutedText}>
              Attempts: {item.attempts} · ID: {item.clientId.slice(0, 14)}…
            </Text>
            {item.lastError ? <Text style={sharedStyles.bodyText}>{item.lastError}</Text> : null}
            <View style={styles.btnRow}>
              <Pressable
                style={sharedStyles.secondaryBtn}
                onPress={() => onDismissOutboxItem(item.id)}
              >
                <Text style={sharedStyles.secondaryBtnText}>Remove from outbox</Text>
              </Pressable>
            </View>
          </View>
        ))}
      </View>

      <View style={sharedStyles.card}>
        <Text style={sharedStyles.eyebrow}>SERVER SEND STATUS</Text>
        {snap.activePrompts.length === 0 ? (
          <Text style={sharedStyles.mutedText}>No recent prompts recorded.</Text>
        ) : (
          snap.activePrompts.slice(0, 20).map((prompt) => {
            const desc = describePromptStatus(prompt);

            return (
              <View key={prompt.id} style={[sharedStyles.subtleCard, styles.itemGap]}>
                <View style={sharedStyles.rowBetween}>
                  <Text style={sharedStyles.bodyText}>
                    {prompt.kind === "lasso" ? "Lasso" : "Page"}
                    {prompt.sectionId ? ` · ${prompt.sectionId}` : ""}
                    {prompt.revision ? ` v${prompt.revision}` : ""}
                  </Text>
                  <View style={sharedStyles.pill}>
                    <Text style={sharedStyles.pillText}>{desc.label}</Text>
                  </View>
                </View>
                <Text style={sharedStyles.mutedText}>{desc.detail}</Text>
              </View>
            );
          })
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: 16,
    paddingBottom: 32,
  },
  flex1: {
    flex: 1,
  },
  itemGap: {
    marginTop: 10,
    marginBottom: 0,
  },
  btnRow: {
    marginTop: 8,
    flexDirection: "row",
  },
});
