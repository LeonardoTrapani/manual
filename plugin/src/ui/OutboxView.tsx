import React, { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { ControllerSnapshot } from "../core/controller";
import { formatOutboxState } from "../core/outbox";
import { waitsForEarlierReview } from "../core/reviewOutbox";
import type { ReviewOutboxItem } from "../core/types";
import { pageRanges } from "./ReviewView";
import { recentSends } from "./recentSends";
import { EINK, sharedStyles } from "./theme";

interface OutboxViewProps {
  snap: ControllerSnapshot;
  onReview: () => void;
  onRetryAll: () => void;
  onRemoveReview: (clientId: string) => void;
  onDismissOutboxItem: (id: string) => void;
}

const reviewState = {
  pending: "Manual will try again when you’re online.",
  sending: "Sending this review.",
  error: "Couldn’t send this review. Check your connection and try again.",
  blocked_origin_mismatch: "This review belongs to a different pairing. Manual can’t send it here.",
  auth_required: "Pair again in Manual, then send your review from the PDF.",
  needs_confirmation:
    "A newer version is available. Tap Retry now to open the next confirmation — this review won’t be sent until you confirm.",
};

interface QueuedReviewProps extends Pick<OutboxViewProps, "onRemoveReview"> {
  review: ReviewOutboxItem;
  waiting: boolean;
  busy: boolean;
}

function QueuedReview({
  review,
  waiting,
  busy,
  onRemoveReview,
}: QueuedReviewProps): React.JSX.Element {
  const [removing, setRemoving] = useState(false);
  const count = review.pages.length;

  return (
    <View style={styles.review}>
      <View style={sharedStyles.rowBetween}>
        <Text style={sharedStyles.eyebrow}>
          Review{review.source === "local" ? "" : " · v" + review.revision} · {count}{" "}
          {count === 1 ? "page" : "pages"}
        </Text>
        {review.state === "needs_confirmation" ? (
          <Text style={sharedStyles.bodyText}>Awaiting confirmation</Text>
        ) : (
          <View style={sharedStyles.pill}>
            <Text style={sharedStyles.pillText}>{formatOutboxState(review.state)}</Text>
          </View>
        )}
      </View>
      <Text style={sharedStyles.sectionTitle}>{review.title}</Text>
      {review.cleared?.length ? (
        <Text style={sharedStyles.bodyText}>
          Erased · {pageRanges(review.cleared.map((p) => p.page)).join(", ")}
        </Text>
      ) : null}
      {review.state === "needs_confirmation" ? (
        <Text style={sharedStyles.bodyText}>
          v{review.revision}
          {review.latestRevision ? ` → v${review.latestRevision}` : ""} · Pages{" "}
          {pageRanges(review.pages.map((item) => item.page)).join(", ")}
        </Text>
      ) : null}
      <Text style={sharedStyles.bodyText}>
        {waiting
          ? "Waiting for an earlier review of this page to finish."
          : reviewState[review.state]}
      </Text>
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
  onReview,
  onRetryAll,
  onRemoveReview,
  onDismissOutboxItem,
}: OutboxViewProps): React.JSX.Element {
  const recent = recentSends(snap);
  const pending = snap.outbox.length + snap.reviewOutbox.length;

  const canRetry =
    snap.outbox.some((item) => item.state === "pending" || item.state === "error") ||
    snap.reviewOutbox.some(
      (review) =>
        review.state === "pending" ||
        review.state === "error" ||
        review.state === "needs_confirmation",
    );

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
          {canRetry && !snap.auth?.revoked ? (
            <Pressable
              style={[sharedStyles.primaryBtn, snap.busy && sharedStyles.disabledBtn]}
              disabled={snap.busy}
              onPress={onRetryAll}
            >
              <Text style={sharedStyles.primaryBtnText}>Retry now</Text>
            </Pressable>
          ) : null}
        </View>

        {snap.reviewNotice || snap.reviewPrompt || snap.reviewProgress ? (
          <Pressable style={sharedStyles.secondaryBtn} onPress={onReview}>
            <Text style={sharedStyles.secondaryBtnText}>Review details</Text>
          </Pressable>
        ) : null}
        <Text style={sharedStyles.mutedText}>Manual retries only with the original pairing.</Text>
        {snap.reviewOutbox.map((review) => (
          <QueuedReview
            key={review.clientId}
            review={
              snap.auth?.revoked && review.state !== "blocked_origin_mismatch"
                ? { ...review, state: "auth_required" }
                : review
            }
            waiting={review.state === "pending" && waitsForEarlierReview(snap.reviewOutbox, review)}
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
                style={[sharedStyles.secondaryBtn, snap.busy && sharedStyles.disabledBtn]}
                disabled={snap.busy}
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
        {recent.length === 0 ? <Text style={sharedStyles.mutedText}>No recent sends.</Text> : null}
        {recent.map(({ id, title, label, detail }) => (
          <View key={id} style={[sharedStyles.subtleCard, styles.itemGap]}>
            <View style={sharedStyles.rowBetween}>
              <Text style={[sharedStyles.bodyText, styles.flex1]}>{title}</Text>
              <View style={sharedStyles.pill}>
                <Text style={sharedStyles.pillText}>{label}</Text>
              </View>
            </View>
            {detail ? <Text style={sharedStyles.mutedText}>{detail}</Text> : null}
          </View>
        ))}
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
