import React, { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { ControllerSnapshot } from "../core/controller";
import type {
  OpenPlanForReviewParams,
  RefusedReviewDetail,
  ReviewNotice,
  ReviewProgress,
  ReviewPrompt,
} from "../core/types";
import { EINK, sharedStyles } from "./theme";

export interface ReviewActions {
  onSendReview: () => void;
  onRetryReview: () => void;
  onBackToPdf: () => void;
  onOpenPlan: (params: OpenPlanForReviewParams) => void;
  onConfirmReview: () => void;
  onCancelReview: () => void;
  onFinishReview: (destination: "sheet" | "plans" | "settings" | "outbox") => void;
}

interface ReviewProps extends ReviewActions {
  snap: ControllerSnapshot;
}

const progressLabels = {
  checking: "Checking…",
  capturing: "Collecting…",
  saving: "Saving…",
  sending: "Sending",
};

function Destination({
  pages,
  clearedPages,
  local,
}: {
  pages?: number[];
  clearedPages?: number[];
  local?: boolean;
}): React.JSX.Element | null {
  if (!pages?.length && !clearedPages?.length) return null;

  const label = pages?.length === 1 ? "Page " : "Pages ";
  const recipient = local ? "My workspace (private)" : "My workspace";

  return (
    <View style={styles.route}>
      {pages?.length ? (
        <Text style={styles.detail}>
          {label}
          {pageRanges(pages).join(", ")} → {recipient}
        </Text>
      ) : null}
      {clearedPages?.length ? (
        <Text style={styles.detail}>
          Erased · {pageRanges(clearedPages).join(", ")} → {recipient}
        </Text>
      ) : null}
    </View>
  );
}

function Progress({ step, pages, clearedPages }: ReviewProgress): React.JSX.Element {
  return (
    <>
      {pages?.length || clearedPages?.length ? (
        <Destination pages={pages} clearedPages={clearedPages} />
      ) : (
        <Text style={styles.detail}>My workspace</Text>
      )}
      <Text style={styles.status}>{progressLabels[step]}</Text>
    </>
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
              {item.title}
              {item.revision ? " · v" + item.revision : ""}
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
  const canSend = prompt.readyPages.length > 0 || Boolean(prompt.clearedPages?.length);
  const local = prompt.reason.includes("local");

  return (
    <>
      <View>
        <Text style={styles.heading}>
          {local
            ? prompt.title
            : canSend
              ? `Send this review of v${prompt.revision}?`
              : "No pages ready to send"}
        </Text>
        {!local ? <Text style={sharedStyles.bodyText}>{prompt.title}</Text> : null}
      </View>
      {stale ? (
        <Text style={sharedStyles.bodyText}>
          v{prompt.latestRevision} is available. Your notes apply to v{prompt.revision}.
        </Text>
      ) : null}
      <Pages label="Couldn’t read reliably" pages={unreadable} />
      <Pages label="Skipped because no ink remains" pages={prompt.skippedPages} />
      <Destination local={local} pages={prompt.readyPages} clearedPages={prompt.clearedPages} />
      <Text style={sharedStyles.bodyText}>
        {canSend && unreadable.length > 0
          ? "Manual will leave out the pages it couldn’t read.\n"
          : ""}
        {local
          ? canSend
            ? "Send the file name, SHA-256 digest, page count, and listed page images with ink. The original PDF stays on this device. Erasing local ink does not update earlier reviews."
            : "No pages ready to send."
          : "Your ink stays in the PDF."}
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

interface ResultProps extends Pick<
  ReviewActions,
  "onFinishReview" | "onRetryReview" | "onBackToPdf"
> {
  notice: ReviewNotice;
  revoked: boolean;
  busy: boolean;
  sending?: string;
  retry?: () => void;
  openCopy?: () => void;
}

function Result({
  notice,
  revoked,
  busy,
  sending,
  onBackToPdf,
  onFinishReview,
  onRetryReview,
  retry,
  openCopy,
}: ResultProps): React.JSX.Element {
  const { outcome, message } = notice;
  const queued = outcome === "queued_offline" || outcome === "already_queued";
  const settings = outcome === "auth_required" || outcome === "permission_denied";

  const failed =
    outcome === "error" || outcome === "file_changed" || outcome === "cannot_identify_offline";

  const retryAction = queued ? onRetryReview : failed ? (openCopy ?? retry) : undefined;
  const reason = message?.replace(/^Not sent: /, "");

  function statusLabel() {
    if (outcome === "sent") return "Sent";

    if (queued) return "Queued on this device";

    if (failed) return "Not sent: " + reason;

    if (outcome === "auth_required") {
      return revoked ? "Pair this device again" : "Pair this device in Settings";
    }

    return message;
  }

  if (outcome === "saved" || (queued && sending)) {
    return (
      <>
        <Destination pages={notice.pages} clearedPages={notice.clearedPages} />
        {sending ? <Text style={styles.status}>{sending}</Text> : null}
        <Text style={styles.detail}>Saved on this device.</Text>
        <View style={sharedStyles.row}>
          <Pressable style={sharedStyles.secondaryBtn} onPress={onBackToPdf}>
            <Text style={sharedStyles.secondaryBtnText}>Back to PDF</Text>
          </Pressable>
        </View>
      </>
    );
  }

  const status = statusLabel();

  return (
    <>
      <Destination pages={notice.pages} clearedPages={notice.clearedPages} />
      <View style={styles.row}>
        <Text style={[styles.detail, styles.flex]}>{status}</Text>
        {retryAction ? (
          <Pressable style={sharedStyles.secondaryBtn} disabled={busy} onPress={retryAction}>
            <Text style={sharedStyles.secondaryBtnText}>
              {openCopy ? "Open fresh copy" : "Retry"}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {queued && message && message !== status ? (
        <Text style={sharedStyles.bodyText}>{message}</Text>
      ) : null}
      {notice.unreadablePages?.length ? (
        <View>
          <Pages label="Not sent, unreadable" pages={notice.unreadablePages} />
          <Text style={sharedStyles.bodyText}>Use Lasso › Send on the unreadable pages.</Text>
        </View>
      ) : null}
      <View style={sharedStyles.row}>
        {settings || queued ? (
          <Pressable
            style={sharedStyles.secondaryBtn}
            onPress={() => onFinishReview(settings ? "settings" : "outbox")}
          >
            <Text style={sharedStyles.secondaryBtnText}>
              {settings ? "Open Settings" : "Open Outbox"}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          style={sharedStyles.secondaryBtn}
          onPress={queued ? onBackToPdf : () => onFinishReview("sheet")}
        >
          <Text style={sharedStyles.secondaryBtnText}>{queued ? "Back to PDF" : "Done"}</Text>
        </Pressable>
      </View>
    </>
  );
}

export function ReviewView({
  snap,
  onOpenPlan,
  onSendReview,
  onRetryReview,
  onConfirmReview,
  onCancelReview,
  onFinishReview,
  onBackToPdf,
}: ReviewProps): React.JSX.Element {
  const { reviewProgress, reviewPrompt, reviewNotice, reviewFile } = snap;

  const identifying = reviewProgress?.step === "checking" && !reviewProgress.total;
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

    const sending = snap.reviewOutbox.find(
      (item) => item.clientId === reviewNotice.clientId && item.state === "sending",
    );

    const total = sending?.pages.length ?? 0;
    const uploaded = sending?.pages.filter((page) => page.uploaded).length ?? 0;

    content = (
      <Result
        notice={reviewNotice}
        onBackToPdf={onBackToPdf}
        sending={
          !sending
            ? undefined
            : total > 1 && uploaded < total
              ? "Sending page " + (uploaded + 1) + " of " + total
              : "Sending"
        }
        revoked={Boolean(snap.auth?.revoked)}
        busy={snap.busy}
        onRetryReview={onRetryReview}
        onFinishReview={onFinishReview}
        retry={
          reviewFile &&
          (!reviewNotice.title ||
            (reviewFile.title === reviewNotice.title &&
              reviewFile.revision === reviewNotice.revision))
            ? onSendReview
            : undefined
        }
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
      <View style={styles.review}>
        {!reviewPrompt ? (
          <Text style={styles.heading}>
            {reviewNotice?.title
              ? reviewNotice.title + (reviewNotice.revision ? " · v" + reviewNotice.revision : "")
              : reviewFile && !reviewNotice && !identifying
                ? reviewFile.title + (reviewFile.revision ? " · v" + reviewFile.revision : "")
                : "Review"}
          </Text>
        ) : null}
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
  scroll: { padding: 24, paddingBottom: 32 },
  review: { gap: 16 },
  detail: { color: EINK.fg, fontSize: 20, lineHeight: 30 },
  status: { color: EINK.fg, fontSize: 22, fontWeight: "700" },
  flex: { flex: 1 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  route: { borderBottomWidth: 1.5, borderBottomColor: EINK.fg, paddingBottom: 18 },
  heading: { color: EINK.fg, fontSize: 25, fontWeight: "700", marginBottom: 6 },
  pages: { borderTopWidth: 1, borderTopColor: EINK.border, paddingTop: 12, gap: 4 },
  label: { color: EINK.fg, fontSize: 16, fontWeight: "700" },
  toggle: { alignSelf: "flex-start", minHeight: 44, justifyContent: "center" },
});
