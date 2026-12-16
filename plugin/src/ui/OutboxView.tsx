import React, { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { describePromptStatus, type ControllerSnapshot } from "../core/controller";
import { formatOutboxState } from "../core/outbox";
import type { ReviewOutboxItem } from "../core/types";
import { EINK, sharedStyles } from "./theme";

interface OutboxViewProps {
  snap: ControllerSnapshot;
  onRetryAll: () => void;
  onRemoveReview: (clientId: string) => void;
  onDismissOutboxItem: (id: string) => void;
}

const reviewState = {
  pending: "Manual will try again when you’re online.",
  sending: "Sending this review.",
  error: "Couldn’t send this review. Check your connection and try again.",
  blocked_origin_mismatch: "This review belongs to a different pairing. Manual can’t send it here.",
  auth_required: "Pair again in Settings, then send your review from the PDF.",
};

interface QueuedReviewProps extends Pick<OutboxViewProps, "onRemoveReview"> {
  review: ReviewOutboxItem;
  busy: boolean;
}

function QueuedReview({ review, busy, onRemoveReview }: QueuedReviewProps): React.JSX.Element {
  const [removing, setRemoving] = useState(false);
  const count = review.pages.length;

  return (
    <View style={styles.review}>
      <View style={sharedStyles.rowBetween}>
        <Text style={sharedStyles.eyebrow}>
          Review · v{review.revision} · {count} {count === 1 ? "page" : "pages"}
        </Text>
        <View style={sharedStyles.pill}>
          <Text style={sharedStyles.pillText}>{formatOutboxState(review.state)}</Text>
        </View>
      </View>
      <Text style={sharedStyles.sectionTitle}>{review.title}</Text>
      <Text style={sharedStyles.bodyText}>{reviewState[review.state]}</Text>
      {review.state === "sending" ? null : removing ? (
        <View style={styles.confirm}>
          <Text style={sharedStyles.bodyText}>
            Remove this review from Outbox? The PDF and your ink stay on this device.
          </Text>
          <View style={sharedStyles.row}>
            <Pressable
              style={[sharedStyles.secondaryBtn, busy && sharedStyles.disabledBtn]}
              disabled={busy}
              onPress={() => setRemoving(false)}
            >
              <Text style={sharedStyles.secondaryBtnText}>Cancel</Text>
            </Pressable>
            <Pressable
              style={[sharedStyles.secondaryBtn, busy && sharedStyles.disabledBtn]}
              disabled={busy}
              onPress={() => onRemoveReview(review.clientId)}
            >
              <Text style={sharedStyles.secondaryBtnText}>Remove</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={styles.btnRow}>
          <Pressable
            style={[sharedStyles.secondaryBtn, busy && sharedStyles.disabledBtn]}
            disabled={busy}
            onPress={() => setRemoving(true)}
          >
            <Text style={sharedStyles.secondaryBtnText}>Remove from outbox</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

export function OutboxView({
  snap,
  onRetryAll,
  onRemoveReview,
  onDismissOutboxItem,
}: OutboxViewProps): React.JSX.Element {
  const pending = snap.outbox.length + snap.reviewOutbox.length;

  const canRetry =
    snap.outbox.length > 0 ||
    snap.reviewOutbox.some((review) => review.state === "pending" || review.state === "error");

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      <View style={sharedStyles.card}>
        <View style={sharedStyles.rowBetween}>
          <View style={styles.flex1}>
            <Text style={sharedStyles.eyebrow}>Outbox</Text>
            <Text style={sharedStyles.sectionTitle}>
              {pending === 0
                ? "No pending sends"
                : `${pending} ${pending === 1 ? "pending send" : "pending sends"}`}
            </Text>
          </View>
          {canRetry ? (
            <Pressable
              style={[sharedStyles.primaryBtn, snap.busy && sharedStyles.disabledBtn]}
              disabled={snap.busy}
              onPress={onRetryAll}
            >
              <Text style={sharedStyles.primaryBtnText}>Retry now</Text>
            </Pressable>
          ) : null}
        </View>

        <Text style={sharedStyles.mutedText}>Manual retries only with the original pairing.</Text>
        {snap.reviewOutbox.map((review) => (
          <QueuedReview
            key={review.clientId}
            review={review}
            busy={snap.busy}
            onRemoveReview={onRemoveReview}
          />
        ))}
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
        <Text style={sharedStyles.eyebrow}>Recent sends</Text>
        {snap.activePrompts.length === 0 ? (
          <Text style={sharedStyles.mutedText}>No recent sends.</Text>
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
  review: { marginTop: 16, paddingTop: 14, borderTopWidth: 1, borderTopColor: EINK.border, gap: 4 },
  confirm: { gap: 10, marginTop: 10 },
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
