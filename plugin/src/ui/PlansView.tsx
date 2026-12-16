import React from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  describePromptStatus,
  getLatestSectionAnnotation,
  type ControllerSnapshot,
} from "../core/controller";
import { EINK, sharedStyles } from "./theme";

interface PlansViewProps {
  snap: ControllerSnapshot;
  onSelectDocument: (documentId: string) => void;
  onOpenSectionNote: (params: {
    documentId: string;
    revision: number;
    sectionId: string;
    forceFreshCopy?: boolean;
  }) => void;
  onRefresh: () => void;
}

export function PlansView({
  snap,
  onSelectDocument,
  onOpenSectionNote,
  onRefresh,
}: PlansViewProps): React.JSX.Element {
  const rev = snap.activeRevisionView;

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      <View style={[sharedStyles.rowBetween, styles.headerRow]}>
        <Text style={sharedStyles.sectionTitle}>Published plans</Text>
        <Pressable style={sharedStyles.secondaryBtn} onPress={onRefresh}>
          <Text style={sharedStyles.secondaryBtnText}>Refresh</Text>
        </Pressable>
      </View>

      {snap.documents.length === 0 ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.bodyText}>
            No published plans yet. Ask your agent to publish a document, or draw on a page and tap
            Send to start a session.
          </Text>
        </View>
      ) : (
        snap.documents.map((doc) => {
          const isSelected = rev?.documentId === doc.id;

          return (
            <Pressable
              key={doc.id}
              style={[sharedStyles.card, isSelected && styles.selectedCard]}
              onPress={() => onSelectDocument(doc.id)}
            >
              <View style={sharedStyles.rowBetween}>
                <Text style={[sharedStyles.sectionTitle, styles.flex1]}>{doc.title}</Text>
                <View style={sharedStyles.pill}>
                  <Text style={sharedStyles.pillText}>v{doc.latestRevision}</Text>
                </View>
              </View>
              <Text style={sharedStyles.mutedText}>Updated: {doc.updatedAt}</Text>
            </Pressable>
          );
        })
      )}

      {rev ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>SECTIONS · REVISION v{rev.revision}</Text>
          <Text style={sharedStyles.sectionTitle}>{rev.title}</Text>
          <View style={sharedStyles.divider} />
          {rev.sections.map((section) => {
            const latestAnn = getLatestSectionAnnotation(section, snap.activePrompts);
            const status = latestAnn ? describePromptStatus(latestAnn) : null;

            return (
              <View key={section.id} style={sharedStyles.subtleCard}>
                <View style={sharedStyles.rowBetween}>
                  <Text style={[sharedStyles.sectionTitle, styles.flex1]}>{section.title}</Text>
                  {status ? (
                    <View style={sharedStyles.pill}>
                      <Text style={sharedStyles.pillText}>{status.label}</Text>
                    </View>
                  ) : null}
                </View>
                <Text style={sharedStyles.mutedText} numberOfLines={3}>
                  {section.body || section.figure?.caption || "Contains a vector figure"}
                </Text>
                <View style={styles.btnRow}>
                  <Pressable
                    style={[sharedStyles.primaryBtn, snap.busy && sharedStyles.disabledBtn]}
                    disabled={snap.busy}
                    onPress={() =>
                      onOpenSectionNote({
                        documentId: rev.documentId,
                        revision: rev.revision,
                        sectionId: section.id,
                      })
                    }
                  >
                    <Text style={sharedStyles.primaryBtnText}>Open & annotate</Text>
                  </Pressable>
                </View>
              </View>
            );
          })}
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: 16,
    paddingBottom: 32,
  },
  headerRow: {
    marginBottom: 12,
  },
  flex1: {
    flex: 1,
  },
  selectedCard: {
    borderWidth: 2.5,
    borderColor: EINK.fg,
  },
  btnRow: {
    marginTop: 10,
    flexDirection: "row",
    gap: 8,
  },
});
