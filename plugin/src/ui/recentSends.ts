import { describePromptStatus, type ControllerSnapshot } from "../core/controller";
import type { PromptRecord, Review } from "../core/types";

interface RecentSend {
  id: string;
  title: string;
  label: string;
  detail?: string;
}

type History = Pick<ControllerSnapshot, "activePrompts" | "reviews" | "documents" | "localPlans">;

function singleSend(prompt: PromptRecord): RecentSend {
  const kind = prompt.kind === "lasso" ? "Lasso" : "Page";
  const section = prompt.sectionId ? ` · ${prompt.sectionId}` : "";
  const version = prompt.revision ? ` v${prompt.revision}` : "";

  const described = describePromptStatus(prompt);
  const status = described.label === "Queued" ? { label: "Sent" } : described;

  return { id: prompt.id, title: kind + section + version, ...status };
}

function reviewSend(snap: History, review: Review, read: Set<string>): RecentSend {
  const title =
    review.title ||
    snap.documents.find((doc) => doc.id === review.documentId)?.title ||
    snap.localPlans.find((plan) => plan.documentId === review.documentId)?.title;

  const count = review.received.length;
  const pages = `${count} ${count === 1 ? "page" : "pages"}`;

  const allRead =
    review.resolvedRevision !== null ||
    review.prompts.every((p) => read.has(p.id) || p.status === "seen" || p.status === "resolved");

  return {
    id: review.id,
    title:
      review.source === "local"
        ? `Review · ${title ?? "PDF"} · ${pages}`
        : `Review · ${title ? title + " " : ""}v${review.revision} · ${pages}`,
    label: allRead ? "Read by agent" : "Sent",
  };
}

export function recentSends(snap: History): RecentSend[] {
  const membership = new Map<string, Review>();

  for (const review of snap.reviews) {
    if (review.state !== "submitted") continue;

    for (const prompt of review.prompts) membership.set(prompt.id, review);
  }

  const read = new Set(
    snap.activePrompts
      .filter((p) => p.status === "seen" || p.status === "resolved")
      .map((p) => p.id),
  );

  // Keep the controller's newest-first order and count a whole review as one send.
  const rows: RecentSend[] = [];
  const shown = new Set<string>();

  for (const prompt of snap.activePrompts) {
    const review = membership.get(prompt.id);

    if (!review) {
      rows.push(singleSend(prompt));
    } else if (!shown.has(review.id)) {
      rows.push(reviewSend(snap, review, read));
      shown.add(review.id);
    }

    if (rows.length === 20) break;
  }

  return rows;
}
