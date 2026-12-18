import React, { useEffect, useState } from "react";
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
  checkingSections: boolean;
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

export function waitingReview(snap: ControllerSnapshot, documentId: string) {
  return snap.reviewOutbox.find(
    (item) => item.documentId === documentId && item.state !== "blocked_origin_mismatch",
  );
}

export function reviewStatus(snap: ControllerSnapshot, documentId: string): string | null {
  const waiting = waitingReview(snap, documentId);

  if (waiting) {
    const name = "Review of v" + waiting.revision;

    if (waiting.state === "needs_confirmation") return name + " needs confirmation";

    if (waiting.state === "auth_required") return "Not sent: pair this device again";

    if (waiting.state === "sending") return name + " sending";

    return name + " queued on this device";
  }

  const review = snap.reviews.find((r) => r.documentId === documentId && r.state === "submitted");

  if (!review) return null;

  return (
    "Review of v" + review.revision + (review.resolvedRevision == null ? " sent" : " answered")
  );
}

interface SectionProps extends Pick<
  PlansViewProps,
  "snap" | "checkingSections" | "onOpenSectionNote"
> {
  revision: RevisionView;
}

function Sections({
  snap,
  revision,
  checkingSections,
  onOpenSectionNote,
}: SectionProps): React.JSX.Element {
  const disabled = checkingSections || snap.busy;

  return (
    <View>
      {checkingSections ? <Text style={sharedStyles.mutedText}>Checking for updates…</Text> : null}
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
                style={[sharedStyles.secondaryBtn, disabled && sharedStyles.disabledBtn]}
                disabled={disabled}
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
  checkingSections,
  onSelectDocument,
  onOpenPlan,
  onOpenSectionNote,
}: PlansViewProps): React.JSX.Element {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [requested, setRequested] = useState<string | null>(null);
  const plans = availablePlans(snap);
  const rev = snap.activeRevisionView;
  const requestedRevision = plans.find((plan) => plan.documentId === requested)?.revision;

  // Resolve the tap against the refreshed list. A check can replace the
  // active note, so loading sections before it finishes loses the selection.
  useEffect(() => {
    if (!requested || checkingSections || snap.busy) return;

    setRequested(null);

    if (requestedRevision === undefined) return;

    setExpanded(requested);

    if (rev?.documentId !== requested || rev.revision !== requestedRevision) {
      onSelectDocument(requested);
    }
  }, [checkingSections, onSelectDocument, requested, requestedRevision, rev, snap.busy]);

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      {plans.length === 0 ? <Text style={sharedStyles.bodyText}>No documents yet</Text> : null}
      {plans.map(({ documentId, revision, title, saved }) => {
        const current = rev?.documentId === documentId && rev.revision === revision;
        const visible = expanded === documentId && current;
        const sectionsLabel = requested === documentId ? "Sections…" : "Sections";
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
                <Text style={sharedStyles.primaryBtnText}>Open ›</Text>
              </Pressable>
              {snap.documents.find((doc) => doc.id === documentId)?.kind !== "pdf" ? (
                <Pressable
                  style={sharedStyles.secondaryBtn}
                  accessibilityState={{ expanded: visible }}
                  onPress={() => {
                    setRequested(visible ? null : documentId);

                    if (visible) setExpanded(null);
                  }}
                >
                  <Text style={sharedStyles.secondaryBtnText}>
                    {visible ? "Hide sections" : sectionsLabel}
                  </Text>
                </Pressable>
              ) : null}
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
              <Sections
                snap={snap}
                checkingSections={checkingSections}
                revision={rev}
                onOpenSectionNote={onOpenSectionNote}
              />
            ) : null}
          </View>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 16, paddingBottom: 32 },

  plan: { gap: 10 },
  flex1: { flex: 1 },
});
