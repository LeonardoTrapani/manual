import React, { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { ControllerSnapshot } from "../core/controller";
import type {
  OpenPlanForReviewParams,
  RefusedReviewDetail,
  ReviewNotice,
  ReviewOutcome,
  ReviewProgress,
  ReviewPrompt,
} from "../core/types";
import { EINK, sharedStyles } from "./theme";

export interface ReviewActions {
  onSendReview: () => void;
  onOpenPlan: (params: OpenPlanForReviewParams) => void;
  onConfirmReview: () => void;
  onCancelReview: () => void;
  onFinishReview: (destination: "sheet" | "plans" | "settings" | "outbox") => void;
}

interface ReviewProps extends ReviewActions {
  snap: ControllerSnapshot;
}

const progressLabels = {
  checking: "Checking the PDF",
  capturing: "Collecting pages with ink",
  saving: "Saving the review on this device",
  sending: "Sending the review",
};

function Progress({ step, done, total }: ReviewProgress): React.JSX.Element {
  return (
    <View>
      <Text style={styles.heading}>{progressLabels[step]}</Text>
      {total > 0 ? (
        <Text style={sharedStyles.bodyText}>
          {done} of {total} complete
        </Text>
      ) : null}
    </View>
  );
}

// Convert zero-based device pages to the numbers readers see in the PDF.
export function pageRanges(pages: number[]): string[] {
  const ordered = [...new Set(pages)].sort((a, b) => a - b);
  const ranges: string[] = [];

  for (let i = 0; i < ordered.length; i++) {
    const first = ordered[i] + 1;

    while (ordered[i + 1] === ordered[i] + 1) i++;

    const last = ordered[i] + 1;

    ranges.push(first === last ? String(first) : `${first}–${last}`);
  }

  return ranges;
}

export function ReviewRefusals({
  items,
  onDismiss,
}: {
  items: RefusedReviewDetail[];
  onDismiss: () => void;
}): React.JSX.Element | null {
  if (!items.length) return null;

  return (
    <View style={styles.refusals}>
      <View style={sharedStyles.rowBetween}>
        <Text style={styles.label}>Not sent ({items.length})</Text>
        <Pressable style={sharedStyles.secondaryBtn} onPress={onDismiss}>
          <Text style={sharedStyles.secondaryBtnText}>Dismiss refusals</Text>
        </Pressable>
      </View>
      <ScrollView style={styles.refusalList} persistentScrollbar>
        {items.map((item, index) => (
          <View key={index} style={styles.refusal}>
            <Text style={styles.label}>
              {item.title} · v{item.revision}
            </Text>
            {item.pages.length ? (
              <Text style={sharedStyles.bodyText}>Pages · {pageRanges(item.pages).join(", ")}</Text>
            ) : null}
            <Text style={sharedStyles.bodyText}>{item.message}</Text>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

interface PagesProps {
  label: string;
  pages: number[];
}

function Pages({ label, pages }: PagesProps): React.JSX.Element | null {
  const [expanded, setExpanded] = useState(false);

  if (!pages.length) return null;

  const ranges = pageRanges(pages);
  const long = ranges.length > 12;

  return (
    <View style={styles.pages}>
      <Text style={styles.label}>
        {label} · {pages.length} {pages.length === 1 ? "page" : "pages"}
      </Text>
      <Text style={sharedStyles.bodyText}>
        {long && !expanded ? `${ranges.slice(0, 12).join(", ")}…` : ranges.join(", ")}
      </Text>
      {long ? (
        <Pressable
          style={styles.toggle}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
        >
          <Text style={sharedStyles.secondaryBtnText}>
            {expanded ? "Show fewer" : `Show all ${pages.length} pages`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

interface ConfirmationProps extends Pick<ReviewActions, "onConfirmReview" | "onCancelReview"> {
  prompt: ReviewPrompt;
  busy: boolean;
}

function Confirmation({
  prompt,
  busy,
  onConfirmReview,
  onCancelReview,
}: ConfirmationProps): React.JSX.Element {
  const stale = prompt.reason.includes("stale_revision");
  const unreadable = prompt.unreadablePages.map((entry) => entry.page);
  const canSend = prompt.readyPages.length > 0;

  return (
    <>
      <View>
        <Text style={styles.heading}>
          {canSend ? `Send this review of v${prompt.revision}?` : "No pages ready to send"}
        </Text>
        <Text style={sharedStyles.bodyText}>{prompt.title}</Text>
      </View>
      {stale ? (
        <Text style={sharedStyles.bodyText}>
          v{prompt.latestRevision} is available. Your notes apply to v{prompt.revision}.
        </Text>
      ) : null}
      <Pages label="Couldn’t read reliably" pages={unreadable} />
      <Pages label="Skipped because no ink remains" pages={prompt.skippedPages} />
      <Pages label="Ready to send" pages={prompt.readyPages} />
      <Text style={sharedStyles.bodyText}>
        {canSend && unreadable.length > 0
          ? "Manual will leave out the pages it couldn’t read.\n"
          : ""}
        If you cancel, nothing changes. Your ink stays in the PDF.
      </Text>
      <View style={sharedStyles.row}>
        {canSend ? (
          <Pressable
            style={[sharedStyles.primaryBtn, busy && sharedStyles.disabledBtn]}
            disabled={busy}
            onPress={onConfirmReview}
          >
            <Text style={sharedStyles.primaryBtnText}>Send review</Text>
          </Pressable>
        ) : null}
        <Pressable
          style={[sharedStyles.secondaryBtn, busy && sharedStyles.disabledBtn]}
          disabled={busy}
          onPress={onCancelReview}
        >
          <Text style={sharedStyles.secondaryBtnText}>Cancel</Text>
        </Pressable>
      </View>
    </>
  );
}

interface ResultCopy {
  title: string;
  detail?: string;
  pages?: string;
  next?: "outbox" | "settings" | "plans";
}

const results: Record<ReviewOutcome, ResultCopy> = {
  sent: {
    title: "Review sent",
    detail: "Ask your agent, “Read my notes and revise the plan.”",
    pages: "Sent",
  },
  queued_offline: {
    title: "Review saved on this device",
    detail: "Manual will try again when you’re online.",
    pages: "Waiting to send",
    next: "outbox",
  },
  needs_confirmation: {
    title: "Review needs confirmation",
    detail: "Nothing was sent. Tap Send review again to check the pages.",
  },
  nothing_to_send: {
    title: "No visible ink",
    detail: "Nothing was sent. Write on the PDF, then tap Send review.",
  },
  already_sent: {
    title: "Review already sent",
    detail: "Your ink hasn’t changed. Manual didn’t send it again.",
    pages: "Already sent",
  },
  already_queued: {
    title: "Review already in Outbox",
    detail: "Manual will retry the saved review. You don’t need to send it again.",
    pages: "In Outbox",
    next: "outbox",
  },
  file_changed: {
    title: "Review stopped",
    next: "plans",
  },
  not_a_plan: {
    title: "This isn’t a Manual plan",
    detail:
      "Nothing was sent. Use Send page for a PDF page, Send for a notebook page, or Lasso › Send for a selection.",
  },
  cannot_identify_offline: {
    title: "Can’t check this PDF offline",
    detail:
      "Nothing was sent. Your ink stays in the PDF. Connect to Wi-Fi and tap Send review again.",
  },
  auth_required: {
    title: "Pair this device again",
    detail: "Open Settings to pair with Manual, then send your review from the PDF.",
    next: "settings",
  },
  permission_denied: {
    title: "Manual needs permission",
    detail: "Check file and internet access in Settings, then tap Send review again.",
    next: "settings",
  },
  error: {
    title: "Couldn’t finish the review",
  },
};

const nextLabel = { plans: "Open Plans", settings: "Open Settings", outbox: "Open Outbox" };

interface ResultProps extends Pick<ReviewActions, "onFinishReview"> {
  notice: ReviewNotice;
  revoked: boolean;
  hasQueuedReview: boolean;
  retry?: () => void;
  openCopy?: () => void;
}

function Result({
  notice,
  revoked,
  hasQueuedReview,
  onFinishReview,
  retry,
  openCopy,
}: ResultProps): React.JSX.Element {
  const { title, detail, pages, next } = results[notice.outcome];

  return (
    <>
      <View>
        <Text style={styles.heading}>
          {notice.outcome === "auth_required" && !revoked ? "Pair this device in Settings" : title}
        </Text>
        <Text style={sharedStyles.bodyText}>{detail ?? notice.message}</Text>
      </View>
      {pages ? <Pages label={pages} pages={notice.pages} /> : null}
      {notice.unreadablePages?.length ? (
        <View>
          <Pages label="Not sent, unreadable" pages={notice.unreadablePages} />
          <Text style={sharedStyles.bodyText}>Use Lasso › Send on the unreadable pages.</Text>
        </View>
      ) : null}
      {notice.skippedPages ? (
        <Pages label="Skipped because no ink remains" pages={notice.skippedPages} />
      ) : null}
      <View style={sharedStyles.row}>
        {retry || openCopy ? (
          <Pressable style={sharedStyles.primaryBtn} onPress={retry ?? openCopy}>
            <Text style={sharedStyles.primaryBtnText}>
              {retry ? "Send review again" : "Open fresh copy"}
            </Text>
          </Pressable>
        ) : next && (next !== "outbox" || hasQueuedReview) ? (
          <Pressable style={sharedStyles.primaryBtn} onPress={() => onFinishReview(next)}>
            <Text style={sharedStyles.primaryBtnText}>{nextLabel[next]}</Text>
          </Pressable>
        ) : null}
        <Pressable style={sharedStyles.secondaryBtn} onPress={() => onFinishReview("sheet")}>
          <Text style={sharedStyles.secondaryBtnText}>Done</Text>
        </Pressable>
      </View>
    </>
  );
}

export function ReviewView({
  snap,
  onOpenPlan,
  onSendReview,
  onConfirmReview,
  onCancelReview,
  onFinishReview,
}: ReviewProps): React.JSX.Element {
  const { reviewProgress, reviewPrompt, reviewNotice, reviewFile } = snap;

  let content = null;

  if (reviewProgress) {
    content = <Progress {...reviewProgress} />;
  } else if (reviewPrompt) {
    content = (
      <Confirmation
        prompt={reviewPrompt}
        busy={snap.busy}
        onConfirmReview={onConfirmReview}
        onCancelReview={onCancelReview}
      />
    );
  } else if (reviewNotice) {
    // A changed page or annotation still has a verified plan. Only a mismatched
    // download loses its identity while retaining a known local path.
    const changed = reviewNotice.outcome === "file_changed";

    const original =
      changed && !reviewFile
        ? snap.localPlans.find((plan) => plan.path === snap.activePage?.filePath)
        : undefined;

    content = (
      <Result
        notice={reviewNotice}
        revoked={Boolean(snap.auth?.revoked)}
        hasQueuedReview={snap.reviewOutbox.length > 0}
        onFinishReview={onFinishReview}
        retry={changed && reviewFile ? onSendReview : undefined}
        openCopy={
          original
            ? () => {
                onFinishReview("sheet");
                onOpenPlan({
                  documentId: original.documentId,
                  revision: original.revision,
                });
              }
            : undefined
        }
      />
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      <View style={[sharedStyles.card, styles.review]}>
        <Text style={sharedStyles.eyebrow}>
          {!reviewPrompt && reviewNotice?.title
            ? reviewNotice.title +
              (reviewNotice.revision == null ? "" : ` · v${reviewNotice.revision}`)
            : reviewFile && !reviewPrompt && !reviewNotice
              ? `${reviewFile.title} · v${reviewFile.revision}`
              : "Plan review"}
        </Text>
        {content}
        {reviewNotice?.held?.map((item) => (
          <View key={item.clientId} style={styles.pages}>
            <Text style={styles.label}>
              {item.title} · v{item.revision} → v{item.latestRevision}
            </Text>
            <Text style={sharedStyles.bodyText}>
              Awaiting confirmation · Pages {pageRanges(item.pages).join(", ")}
            </Text>
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  refusals: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1.5,
    borderBottomColor: EINK.border,
  },
  refusalList: { maxHeight: 180, flexGrow: 0 },
  refusal: { paddingVertical: 6 },
  scroll: { padding: 16, paddingBottom: 32 },
  review: { gap: 14, padding: 20 },
  heading: { color: EINK.fg, fontSize: 22, fontWeight: "700", marginBottom: 6 },
  pages: { borderTopWidth: 1, borderTopColor: EINK.border, paddingTop: 12, gap: 4 },
  label: { color: EINK.fg, fontSize: 16, fontWeight: "700" },
  toggle: { alignSelf: "flex-start", minHeight: 44, justifyContent: "center" },
});
