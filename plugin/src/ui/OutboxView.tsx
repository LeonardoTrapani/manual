import React from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { describePromptStatusIt, type ControllerSnapshot } from "../core/controller";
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
            <Text style={sharedStyles.eyebrow}>CODA PRIVATA OFFLINE</Text>
            <Text style={sharedStyles.sectionTitle}>
              {snap.outbox.length === 0
                ? "Nessun invio in sospeso"
                : `${snap.outbox.length} invio/i in coda`}
            </Text>
          </View>
          {snap.outbox.length > 0 ? (
            <Pressable
              style={[sharedStyles.primaryBtn, snap.busy && sharedStyles.disabledBtn]}
              disabled={snap.busy}
              onPress={onRetryAll}
            >
              <Text style={sharedStyles.primaryBtnText}>Riprova ora</Text>
            </Pressable>
          ) : null}
        </View>

        <Text style={sharedStyles.mutedText}>
          Ogni invio mantiene lo stesso clientId per retry idempotenti e non viene mai trasmesso ad
          un server o dispositivo diverso da quello di creazione.
        </Text>

        {snap.outbox.map((item) => (
          <View key={item.id} style={[sharedStyles.subtleCard, styles.itemGap]}>
            <View style={sharedStyles.rowBetween}>
              <Text style={sharedStyles.bodyText}>
                {item.kind === "lasso" ? "Lazo" : "Pagina"} · {item.meta.page.fileKind} p.
                {item.meta.page.page + 1}
              </Text>
              <View style={sharedStyles.pill}>
                <Text style={sharedStyles.pillText}>{item.state}</Text>
              </View>
            </View>
            <Text style={sharedStyles.mutedText}>
              Tentativi: {item.attempts} · ID: {item.clientId.slice(0, 14)}…
            </Text>
            {item.lastError ? <Text style={sharedStyles.bodyText}>{item.lastError}</Text> : null}
            <View style={styles.btnRow}>
              <Pressable
                style={sharedStyles.secondaryBtn}
                onPress={() => onDismissOutboxItem(item.id)}
              >
                <Text style={sharedStyles.secondaryBtnText}>Rimuovi dalla coda</Text>
              </Pressable>
            </View>
          </View>
        ))}
      </View>

      <View style={sharedStyles.card}>
        <Text style={sharedStyles.eyebrow}>STATO INVII SUL SERVER</Text>
        {snap.activePrompts.length === 0 ? (
          <Text style={sharedStyles.mutedText}>Nessun prompt recente registrato.</Text>
        ) : (
          snap.activePrompts.slice(0, 20).map((prompt) => {
            const desc = describePromptStatusIt(prompt);

            return (
              <View key={prompt.id} style={[sharedStyles.subtleCard, styles.itemGap]}>
                <View style={sharedStyles.rowBetween}>
                  <Text style={sharedStyles.bodyText}>
                    {prompt.kind === "lasso" ? "Lazo" : "Pagina"}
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
