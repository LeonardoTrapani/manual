import React, { useMemo, useState } from "react";
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  basenameOf,
  describePromptStatus,
  selectSectionInkPath,
  selectSectionPrompts,
  selectSheetSection,
  type ControllerSnapshot,
} from "../core/controller";
import type { RecentNoteEntry } from "../core/types";
import { ReviewView, type ReviewActions } from "./ReviewView";
import { reviewStatus } from "./PlansView";
import { EINK, sharedStyles } from "./theme";

type PreviewTab = "latest" | "previous" | "ink" | "history";

function recentNoteLabel(snap: ControllerSnapshot, note: RecentNoteEntry): string {
  if (note.fileKind !== "DOC") return note.label;

  // An unrelated PDF can replace a download. Use the verified identity for the open file.
  const plan =
    snap.activePage?.filePath === note.notePath
      ? snap.reviewFile
      : snap.localPlans.find((local) => local.path === note.notePath);

  if (plan?.path !== note.notePath || !plan.title?.trim() || !plan.revision) return note.label;

  const filename = basenameOf(note.notePath);
  const suffix = note.label.startsWith(filename) ? note.label.slice(filename.length) : "";

  return `${plan.title} · v${plan.revision}${suffix}`;
}

interface SheetViewProps extends ReviewActions {
  snap: ControllerSnapshot;
  onSendPage: () => void;
  onSelectProject: (projectKey: string) => void;
  onContinueBinding: () => void;
  onCancelProjectPick: () => void;
  onDismissDocNotice: () => void;
  onOpenSectionNote: (params: {
    documentId: string;
    revision: number;
    sectionId: string;
    forceFreshCopy?: boolean;
  }) => void;
  onOpenRecentNote: (notePath: string) => void;
  onGoToSettings: () => void;
}

function OpenPlan({
  snap,
  onOpenPlan,
  onSendReview,
  onSendPage,
}: Pick<
  SheetViewProps,
  "snap" | "onOpenPlan" | "onSendReview" | "onSendPage"
>): React.JSX.Element | null {
  const file = snap.reviewFile;

  if (!file) return null;

  const status = file.documentId ? reviewStatus(snap, file.documentId) : null;

  const latest = Math.max(
    file.latestRevision,
    snap.documents.find((doc) => doc.id === file.documentId)?.latestRevision ?? file.revision,
  );

  const newer = latest > file.revision;

  return (
    <View style={sharedStyles.card}>
      <Text style={sharedStyles.eyebrow}>
        PDF{file.revision ? " · v" + file.revision : ""}
        {snap.activePage
          ? ` · Page ${snap.activePage.page + 1}${file.pageCount ? " of " + file.pageCount : ""}`
          : ""}
      </Text>
      <Text style={sharedStyles.sectionTitle}>{file.title}</Text>
      {status ? <Text style={sharedStyles.bodyText}>{status}</Text> : null}
      {newer ? (
        <View style={styles.newVersion}>
          <Text style={sharedStyles.bodyText}>
            v{latest} is available. Manual keeps this PDF and your ink.
          </Text>
          <View style={sharedStyles.row}>
            <Pressable
              style={[sharedStyles.primaryBtn, snap.busy && sharedStyles.disabledBtn]}
              disabled={snap.busy}
              onPress={() => onOpenPlan({ documentId: file.documentId, revision: latest })}
            >
              <Text style={sharedStyles.primaryBtnText}>Open v{latest} PDF</Text>
            </Pressable>
          </View>
          <View style={sharedStyles.divider} />
        </View>
      ) : null}
      <Text style={sharedStyles.bodyText}>Send all pages with new ink, or just this page.</Text>
      <View style={styles.spacer} />
      <View style={sharedStyles.row}>
        <Pressable
          style={[
            newer ? sharedStyles.secondaryBtn : sharedStyles.primaryBtn,
            snap.busy && sharedStyles.disabledBtn,
          ]}
          disabled={snap.busy}
          onPress={onSendReview}
        >
          <Text style={newer ? sharedStyles.secondaryBtnText : sharedStyles.primaryBtnText}>
            Send review
          </Text>
        </Pressable>
        <Pressable
          style={[sharedStyles.secondaryBtn, snap.busy && sharedStyles.disabledBtn]}
          disabled={snap.busy}
          onPress={onSendPage}
        >
          <Text style={sharedStyles.secondaryBtnText}>Send page</Text>
        </Pressable>
      </View>
    </View>
  );
}

export function SheetView({
  snap,
  onConfirmReview,
  onRetryReview,
  onCancelReview,
  onFinishReview,
  onOpenPlan,
  onSendReview,
  onSendPage,
  onSelectProject,
  onContinueBinding,
  onCancelProjectPick,
  onDismissDocNotice,
  onOpenSectionNote,
  onOpenRecentNote,
  onGoToSettings,
}: SheetViewProps): React.JSX.Element {
  const [previewTab, setPreviewTab] = useState<PreviewTab>("latest");

  const page = snap.activePage;
  const binding = page?.binding ?? null;

  const latestRevision = snap.reviewFile ? null : snap.activeRevisionView;
  const previousRevision = snap.previousRevisionView;

  const sectionSelection = useMemo(
    () => selectSheetSection(latestRevision, binding),
    [latestRevision, binding],
  );

  const currentSection = sectionSelection.section;

  const previousSection = useMemo(() => {
    if (!previousRevision || !currentSection) return null;

    return previousRevision.sections.find((s) => s.id === currentSection.id) ?? null;
  }, [previousRevision, currentSection]);

  const latestCachedImg = currentSection ? snap.cachedSectionPngs[currentSection.png] : undefined;
  const prevCachedImg = previousSection ? snap.cachedSectionPngs[previousSection.png] : undefined;

  const sectionPrompts = useMemo(
    () => selectSectionPrompts(latestRevision, currentSection, snap.activePrompts),
    [currentSection, latestRevision, snap.activePrompts],
  );

  const latestInkPath = useMemo(
    () =>
      selectSectionInkPath(
        latestRevision,
        currentSection,
        snap.activePrompts,
        snap.cachedPromptImages,
      ),
    [currentSection, latestRevision, snap.activePrompts, snap.cachedPromptImages],
  );

  const hasNewerRevision = Boolean(
    binding?.revision && latestRevision && latestRevision.revision > binding.revision,
  );

  const previewHeight = (dims?: { width: number; height: number }): number => {
    if (!dims || dims.width <= 0) return 320;
    const ratio = dims.height / dims.width;

    return Math.max(200, Math.min(520, Math.round(420 * ratio)));
  };

  if (snap.reviewProgress || snap.reviewPrompt || snap.reviewNotice) {
    return (
      <ReviewView
        snap={snap}
        onOpenPlan={onOpenPlan}
        onSendReview={onSendReview}
        onRetryReview={onRetryReview}
        onConfirmReview={onConfirmReview}
        onCancelReview={onCancelReview}
        onFinishReview={onFinishReview}
      />
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      {!snap.auth || snap.auth.revoked ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>PAIRING REQUIRED</Text>
          <Text style={sharedStyles.sectionTitle}>Pair Nomad with Manual</Text>
          <Text style={sharedStyles.bodyText}>
            {snap.auth?.revoked
              ? "This device token was revoked on the server. Pair Nomad again with a new code; items from the old outbox are not transferred and must be re-sent from the original sheet."
              : "The drawing is the prompt. Pair this device over HTTPS with a one-time code to send pages or Lasso selections."}
          </Text>
          <View style={styles.spacer} />
          <Pressable style={sharedStyles.primaryBtn} onPress={onGoToSettings}>
            <Text style={sharedStyles.primaryBtnText}>Open Settings</Text>
          </Pressable>
        </View>
      ) : null}

      {snap.reviewFile ? (
        <OpenPlan
          snap={snap}
          onOpenPlan={onOpenPlan}
          onSendReview={onSendReview}
          onSendPage={onSendPage}
        />
      ) : (
        <View style={sharedStyles.card}>
          <View style={sharedStyles.rowBetween}>
            <View style={styles.flex1}>
              <Text style={sharedStyles.eyebrow}>CURRENT SHEET</Text>
              <Text style={sharedStyles.sectionTitle}>
                {page ? `${page.fileName} · page ${page.page + 1}` : "No sheet open"}
              </Text>
            </View>
            {page ? (
              <View style={sharedStyles.pill}>
                <Text style={sharedStyles.pillText}>{page.fileKind}</Text>
              </View>
            ) : null}
          </View>

          {binding ? (
            <Text style={sharedStyles.mutedText}>
              {binding.mode === "section"
                ? page?.structureChanged
                  ? `Section: ${binding.sectionTitle || binding.sectionId} · v${binding.revision} (structure changed: confirmation required)`
                  : `Section: ${binding.sectionTitle || binding.sectionId} · v${binding.revision}`
                : page?.fileKind === "NOTE"
                  ? `Previous project: ${binding.projectLabel || binding.projectKey || "linked"} · confirm destination on each Send`
                  : `Project: ${binding.projectLabel || binding.projectKey || "linked"} · same session each time you send this page`}
            </Text>
          ) : page ? (
            <Text style={sharedStyles.mutedText}>
              Choose a project the first time you send this page.
            </Text>
          ) : (
            <Text style={sharedStyles.mutedText}>
              Open a plan from Plans, or write in a notebook and tap Send.
            </Text>
          )}

          <View style={styles.spacer} />
          <View style={sharedStyles.row}>
            <Pressable
              style={[
                sharedStyles.primaryBtn,
                (!page || snap.busy || !snap.auth || snap.auth.revoked) && sharedStyles.disabledBtn,
              ]}
              disabled={!page || snap.busy || !snap.auth || snap.auth.revoked}
              onPress={onSendPage}
            >
              <Text style={sharedStyles.primaryBtnText}>
                {page?.fileKind === "NOTE" ? "Send" : "Send page"}
              </Text>
            </Pressable>
          </View>
          <Text style={[sharedStyles.mutedText, styles.hint]}>
            Manual only sends what you choose to share.
          </Text>
        </View>
      )}

      {snap.pendingProjectPick ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>
            {snap.pendingProjectPick.reason === "structure_changed"
              ? "STRUCTURE CHANGED"
              : snap.pendingProjectPick.existingBinding
                ? "CONFIRM DESTINATION"
                : "NEW PAGE"}
          </Text>
          <Text style={sharedStyles.sectionTitle}>
            {snap.pendingProjectPick.existingBinding
              ? "Where should this page go?"
              : "Choose a project"}
          </Text>
          <Text style={sharedStyles.mutedText}>
            {snap.pendingProjectPick.reason === "structure_changed"
              ? "The notebook page count changed (or could not be verified). Confirm continuing the previous destination or start a new session."
              : snap.pendingProjectPick.existingBinding
                ? "In a free notebook, page positions can shift on inserts or reorders. Confirm continuing the same session or choose a project for a new session."
                : "Only projects allowlisted by the server are shown (no local paths)."}
          </Text>
          <View style={styles.spacer} />
          {snap.pendingProjectPick.existingBinding ? (
            <>
              <Pressable style={sharedStyles.primaryBtn} onPress={onContinueBinding}>
                <Text style={sharedStyles.primaryBtnText}>
                  {snap.pendingProjectPick.existingBinding.mode === "section"
                    ? `Continue in section ${snap.pendingProjectPick.existingBinding.sectionTitle || snap.pendingProjectPick.existingBinding.sectionId} (v${snap.pendingProjectPick.existingBinding.revision})`
                    : `Continue in project ${snap.pendingProjectPick.existingBinding.projectLabel || snap.pendingProjectPick.existingBinding.projectKey || "previous"}`}
                </Text>
              </Pressable>
              <View style={styles.spacer} />
              <Text style={sharedStyles.mutedText}>Or select a project for a new session:</Text>
              <View style={styles.spacer} />
            </>
          ) : null}
          {snap.projects.length === 0 ? (
            <Text style={sharedStyles.bodyText}>No projects configured on the Manual server.</Text>
          ) : (
            snap.projects.map((proj) => (
              <Pressable
                key={proj.key}
                style={[sharedStyles.secondaryBtn, styles.projectRow]}
                onPress={() => onSelectProject(proj.key)}
              >
                <Text style={sharedStyles.sectionTitle}>{proj.label}</Text>
                <Text style={sharedStyles.mutedText}>{proj.key}</Text>
              </Pressable>
            ))
          )}
          <Pressable style={sharedStyles.secondaryBtn} onPress={onCancelProjectPick}>
            <Text style={sharedStyles.secondaryBtnText}>Cancel</Text>
          </Pressable>
        </View>
      ) : null}

      {snap.blockedDocNotice ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>DOC SEND BLOCKED FOR SAFETY</Text>
          <Text style={sharedStyles.sectionTitle}>Use Lasso on this document</Text>
          <Text style={sharedStyles.bodyText}>{snap.blockedDocNotice.userMessage}</Text>
          <View style={styles.spacer} />
          <Pressable style={sharedStyles.secondaryBtn} onPress={onDismissDocNotice}>
            <Text style={sharedStyles.secondaryBtnText}>Got it</Text>
          </Pressable>
        </View>
      ) : null}

      {latestRevision && sectionSelection.removedInRevision !== null ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>SECTION REMOVED</Text>
          <Text style={sharedStyles.sectionTitle}>
            Section removed in v{sectionSelection.removedInRevision}
          </Text>
          <Text style={sharedStyles.bodyText}>
            Section "{sectionSelection.removedSectionTitle || sectionSelection.removedSectionId}" is
            no longer in v{sectionSelection.removedInRevision} of {latestRevision.title}. Open the
            Plans tab to choose another section.
          </Text>
        </View>
      ) : null}

      {latestRevision && currentSection ? (
        <View style={sharedStyles.card}>
          <View style={sharedStyles.rowBetween}>
            <View style={styles.flex1}>
              <Text style={sharedStyles.eyebrow}>
                {hasNewerRevision ? "NEW VERSION AVAILABLE" : "SECTION VERSION"}
              </Text>
              <Text style={sharedStyles.sectionTitle}>
                {currentSection.title} · v{latestRevision.revision}
              </Text>
            </View>
            <View style={sharedStyles.pill}>
              <Text style={sharedStyles.pillText}>
                {hasNewerRevision
                  ? `v${binding?.revision} → v${latestRevision.revision}`
                  : `v${latestRevision.revision}`}
              </Text>
            </View>
          </View>

          <View style={[sharedStyles.row, styles.tabRow]}>
            {(
              [
                ["latest", `New v${latestRevision.revision}`],
                [
                  "previous",
                  previousSection ? `Original v${previousRevision?.revision}` : "Original",
                ],
                ["ink", "Ink"],
                ["history", "History"],
              ] satisfies Array<[PreviewTab, string]>
            ).map(([key, label]) => (
              <Pressable
                key={key}
                style={[styles.miniTab, previewTab === key && styles.miniTabActive]}
                onPress={() => setPreviewTab(key)}
              >
                <Text style={[styles.miniTabText, previewTab === key && styles.miniTabTextActive]}>
                  {label}
                </Text>
              </Pressable>
            ))}
          </View>

          {previewTab === "latest" ? (
            latestCachedImg ? (
              <View style={sharedStyles.imageFrame}>
                <Image
                  source={{ uri: `file://${latestCachedImg.path}` }}
                  style={{ width: "100%", height: previewHeight(latestCachedImg) }}
                  resizeMode="contain"
                />
              </View>
            ) : (
              <View style={sharedStyles.subtleCard}>
                <Text style={sharedStyles.bodyText}>
                  {currentSection.body ||
                    currentSection.figure?.caption ||
                    "Visual section (PNG preview not cached yet)."}
                </Text>
              </View>
            )
          ) : null}

          {previewTab === "previous" ? (
            prevCachedImg ? (
              <View style={sharedStyles.imageFrame}>
                <Image
                  source={{ uri: `file://${prevCachedImg.path}` }}
                  style={{ width: "100%", height: previewHeight(prevCachedImg) }}
                  resizeMode="contain"
                />
              </View>
            ) : previousSection ? (
              <View style={sharedStyles.subtleCard}>
                <Text style={sharedStyles.bodyText}>
                  {previousSection.body ||
                    previousSection.figure?.caption ||
                    "Visual section (PNG preview not cached yet)."}
                </Text>
              </View>
            ) : (
              <Text style={sharedStyles.mutedText}>This is the first version (v1).</Text>
            )
          ) : null}

          {previewTab === "ink" ? (
            latestInkPath ? (
              <View style={sharedStyles.imageFrame}>
                <Image
                  source={{ uri: `file://${latestInkPath}` }}
                  style={{ width: "100%", height: 320 }}
                  resizeMode="contain"
                />
              </View>
            ) : (
              <Text style={sharedStyles.mutedText}>No cached sent drawing for this section.</Text>
            )
          ) : null}

          {previewTab === "history" ? (
            <View>
              {(snap.activeDocumentDetail?.revisions ?? []).map((rev) => (
                <View key={rev.revision} style={sharedStyles.subtleCard}>
                  <View style={sharedStyles.rowBetween}>
                    <Text style={sharedStyles.bodyText}>v{rev.revision}</Text>
                    <Text style={sharedStyles.mutedText}>
                      {rev.resolves.length}{" "}
                      {rev.resolves.length === 1 ? "note resolved" : "notes resolved"}
                    </Text>
                  </View>
                  {rev.note ? <Text style={sharedStyles.mutedText}>{rev.note}</Text> : null}
                </View>
              ))}
              {sectionPrompts.map((p) => {
                const desc = describePromptStatus(p);

                return (
                  <View key={p.id} style={sharedStyles.subtleCard}>
                    <Text style={sharedStyles.bodyText}>
                      {p.kind === "lasso" ? "Lasso" : "Page"} · {desc.label}
                    </Text>
                    <Text style={sharedStyles.mutedText}>{desc.detail}</Text>
                  </View>
                );
              })}
            </View>
          ) : null}

          <View style={sharedStyles.row}>
            <Pressable
              style={[sharedStyles.primaryBtn, snap.busy && sharedStyles.disabledBtn]}
              disabled={snap.busy}
              onPress={() =>
                onOpenSectionNote({
                  documentId: latestRevision.documentId,
                  revision: latestRevision.revision,
                  sectionId: currentSection.id,
                })
              }
            >
              <Text style={sharedStyles.primaryBtnText}>
                Open v{latestRevision.revision} on new sheet
              </Text>
            </Pressable>
            <Pressable
              style={[sharedStyles.secondaryBtn, snap.busy && sharedStyles.disabledBtn]}
              disabled={snap.busy}
              onPress={() =>
                onOpenSectionNote({
                  documentId: latestRevision.documentId,
                  revision: latestRevision.revision,
                  sectionId: currentSection.id,
                  forceFreshCopy: true,
                })
              }
            >
              <Text style={sharedStyles.secondaryBtnText}>Fresh copy</Text>
            </Pressable>
          </View>
          <Text style={[sharedStyles.mutedText, styles.hint]}>
            Creates a dedicated note in Note/Manual without ever overwriting your original sheets.
          </Text>
        </View>
      ) : null}

      {snap.recentNotes.length > 0 ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>RECENT NOTES (NEVER OVERWRITTEN)</Text>
          {snap.recentNotes.slice(0, 6).map((note) => (
            <Pressable
              key={note.notePath}
              style={styles.recentRow}
              onPress={() => onOpenRecentNote(note.notePath)}
            >
              <View style={styles.flex1}>
                <Text style={sharedStyles.bodyText}>{recentNoteLabel(snap, note)}</Text>
                <Text style={sharedStyles.mutedText}>
                  {note.fileKind}
                  {note.revision ? ` · v${note.revision}` : ""}
                </Text>
              </View>
              <Text style={sharedStyles.secondaryBtnText}>Open →</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  newVersion: { gap: 8, marginTop: 6 },
  scroll: {
    padding: 16,
    paddingBottom: 32,
  },
  flex1: {
    flex: 1,
  },
  spacer: {
    height: 10,
  },
  hint: {
    marginTop: 8,
  },
  projectRow: {
    alignItems: "flex-start",
    marginBottom: 8,
  },
  tabRow: {
    marginTop: 10,
    marginBottom: 8,
  },
  miniTab: {
    borderWidth: 1,
    borderColor: EINK.border,
    borderRadius: 4,
    paddingHorizontal: 10,
    paddingVertical: 7,
    backgroundColor: EINK.bg,
  },
  miniTabActive: {
    backgroundColor: EINK.inverseBg,
  },
  miniTabText: {
    fontSize: 13,
    fontWeight: "600",
    color: EINK.fg,
  },
  miniTabTextActive: {
    color: EINK.inverseFg,
  },
  recentRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: EINK.hairline,
  },
});
