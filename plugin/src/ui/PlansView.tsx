import React, { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  basenameOf,
  describePromptStatus,
  getLatestSectionAnnotation,
  type ControllerSnapshot,
} from "../core/controller";
import type { OpenPlanForReviewParams, RevisionView } from "../core/types";
import { sharedStyles } from "./theme";

interface PlansViewProps {
  snap: ControllerSnapshot;
  onSelectDocument: (documentId: string) => void;
  onOpenPlan: (params: OpenPlanForReviewParams) => void;
  onOpenSectionNote: (params: {
    documentId: string;
    revision: number;
    sectionId: string;
    forceFreshCopy?: boolean;
  }) => void;
}

interface Plan {
  documentId: string;
  title: string;
  revision: number;
  saved: Set<number>;
}

// The server list can be empty on a cold start offline. Keep downloaded versions reachable.
export function availablePlans(snap: ControllerSnapshot): Plan[] {
  const plans = new Map<string, Plan>();

  for (const doc of snap.documents) {
    plans.set(doc.id, {
      documentId: doc.id,
      title: doc.title,
      revision: doc.latestRevision,
      saved: new Set(),
    });
  }

  for (const local of snap.localPlans) {
    const { documentId, revision, path } = local;
    const title = local.title?.trim() || basenameOf(path);
    const plan = plans.get(documentId);

    if (plan) {
      plan.saved.add(revision);

      if (revision > plan.revision) {
        plan.revision = revision;
        plan.title = title;
      }
    } else {
      plans.set(documentId, {
        documentId,
        title,
        revision,
        saved: new Set([revision]),
      });
    }
  }

  return [...plans.values()];
}

export function reviewStatus(snap: ControllerSnapshot, documentId: string): string | null {
  const review = snap.reviews.find((r) => r.documentId === documentId && r.state === "submitted");

  if (!review) return null;

  return review.resolvedRevision === null
    ? `Review of v${review.revision} sent. Ask your agent, “Read my notes and revise the plan.”`
    : `Your agent answered your review of v${review.revision} in v${review.resolvedRevision}.`;
}

interface SectionProps extends Pick<PlansViewProps, "snap" | "onOpenSectionNote"> {
  revision: RevisionView;
}

function Sections({ snap, revision, onOpenSectionNote }: SectionProps): React.JSX.Element {
  return (
    <View>
      {revision.sections.map((section) => {
        const annotation = getLatestSectionAnnotation(section, snap.activePrompts);

        return (
          <View key={section.id}>
            <View style={sharedStyles.divider} />
            <View style={sharedStyles.rowBetween}>
              <View style={styles.flex1}>
                <Text style={sharedStyles.sectionTitle}>{section.title}</Text>
                <Text style={sharedStyles.mutedText} numberOfLines={3}>
                  {section.body || section.figure?.caption || "Figure"}
                </Text>
                {annotation ? (
                  <Text style={sharedStyles.pillText}>
                    {describePromptStatus(annotation).label}
                  </Text>
                ) : null}
              </View>
              <Pressable
                style={[sharedStyles.secondaryBtn, snap.busy && sharedStyles.disabledBtn]}
                disabled={snap.busy}
                onPress={() =>
                  onOpenSectionNote({
                    documentId: revision.documentId,
                    revision: revision.revision,
                    sectionId: section.id,
                  })
                }
              >
                <Text style={sharedStyles.secondaryBtnText}>Open section note</Text>
              </Pressable>
            </View>
          </View>
        );
      })}
    </View>
  );
}

export function PlansView({
  snap,
  onSelectDocument,
  onOpenPlan,
  onOpenSectionNote,
}: PlansViewProps): React.JSX.Element {
  const [expanded, setExpanded] = useState<string | null>(null);
  const plans = availablePlans(snap);
  const rev = snap.activeRevisionView;

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      {plans.length === 0 ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.sectionTitle}>No plans yet</Text>
          <Text style={sharedStyles.bodyText}>
            Ask your agent to publish a plan, then tap Refresh.
          </Text>
        </View>
      ) : (
        <View style={styles.intro}>
          <Text style={sharedStyles.sectionTitle}>Review a plan</Text>
          <Text style={sharedStyles.bodyText}>
            Write on any pages in the PDF. Tap Send review in the Supernote toolbar when you’re
            done.
          </Text>
        </View>
      )}

      {plans.map(({ documentId, revision, title, saved }) => {
        const current = rev?.documentId === documentId && rev.revision === revision;
        const visible = expanded === documentId && current;
        const earlier = [...saved].filter((v) => v < revision).sort((a, b) => b - a);
        const status = reviewStatus(snap, documentId);

        return (
          <View key={documentId} style={[sharedStyles.card, styles.plan]}>
            <View>
              <Text style={sharedStyles.eyebrow}>
                v{revision}
                {saved.has(revision) ? " · On this device" : ""}
              </Text>
              <Text style={sharedStyles.sectionTitle}>{title}</Text>
              {status ? <Text style={sharedStyles.bodyText}>{status}</Text> : null}
            </View>
            <View style={sharedStyles.row}>
              <Pressable
                style={[sharedStyles.primaryBtn, snap.busy && sharedStyles.disabledBtn]}
                disabled={snap.busy}
                onPress={() => onOpenPlan({ documentId, revision })}
              >
                <Text style={sharedStyles.primaryBtnText}>
                  {earlier.length ? `Open v${revision} PDF` : "Open plan PDF"}
                </Text>
              </Pressable>
              <Pressable
                style={[sharedStyles.secondaryBtn, snap.busy && sharedStyles.disabledBtn]}
                disabled={snap.busy}
                accessibilityState={{ expanded: visible }}
                onPress={() => {
                  setExpanded(visible ? null : documentId);

                  if (!current) onSelectDocument(documentId);
                }}
              >
                <Text style={sharedStyles.secondaryBtnText}>
                  {visible ? "Hide sections" : "Sections"}
                </Text>
              </Pressable>
            </View>
            {earlier.length > 0 ? (
              <View style={sharedStyles.row}>
                <Text style={sharedStyles.mutedText}>Manual keeps earlier PDFs and their ink.</Text>
                {earlier.map((v) => (
                  <Pressable
                    key={v}
                    style={[sharedStyles.secondaryBtn, snap.busy && sharedStyles.disabledBtn]}
                    disabled={snap.busy}
                    onPress={() => onOpenPlan({ documentId, revision: v })}
                  >
                    <Text style={sharedStyles.secondaryBtnText}>Open v{v}</Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            {visible ? (
              <Sections snap={snap} revision={rev} onOpenSectionNote={onOpenSectionNote} />
            ) : null}
          </View>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 16, paddingBottom: 32 },
  intro: { marginBottom: 16 },
  plan: { gap: 10 },
  flex1: { flex: 1 },
});
