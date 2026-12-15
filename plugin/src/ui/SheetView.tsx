import React, { useMemo, useState } from "react";
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  describePromptStatusIt,
  selectSectionInkPath,
  selectSectionPrompts,
  selectSheetSection,
  type ControllerSnapshot,
} from "../core/controller";
import { EINK, sharedStyles } from "./theme";

type PreviewTab = "latest" | "previous" | "ink" | "history";

interface SheetViewProps {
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

export function SheetView({
  snap,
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

  const latestRevision = snap.activeRevisionView;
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

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      {!snap.auth || snap.auth.revoked ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>ASSOCIAZIONE RICHIESTA</Text>
          <Text style={sharedStyles.sectionTitle}>Collega il Nomad a Manual</Text>
          <Text style={sharedStyles.bodyText}>
            {snap.auth?.revoked
              ? "Il token del dispositivo è stato revocato sul server. Riassocia il Nomad con un nuovo codice; gli invii della vecchia coda non vengono trasferiti e vanno reinviati dal foglio originale."
              : "Il disegno è il prompt. Associa questo dispositivo tramite HTTPS e codice monouso per inviare pagine o selezioni Lazo."}
          </Text>
          <View style={styles.spacer} />
          <Pressable style={sharedStyles.primaryBtn} onPress={onGoToSettings}>
            <Text style={sharedStyles.primaryBtnText}>Apri Impostazioni</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={sharedStyles.card}>
        <View style={sharedStyles.rowBetween}>
          <View style={styles.flex1}>
            <Text style={sharedStyles.eyebrow}>FOGLIO CORRENTE</Text>
            <Text style={sharedStyles.sectionTitle}>
              {page ? `${page.fileName} · pagina ${page.page + 1}` : "Nessun foglio aperto"}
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
                ? `Sezione: ${binding.sectionTitle || binding.sectionId} · rev v${binding.revision} (struttura modificata: conferma richiesta)`
                : `Sezione: ${binding.sectionTitle || binding.sectionId} · rev v${binding.revision}`
              : page?.fileKind === "NOTE"
                ? `Progetto precedente: ${binding.projectLabel || binding.projectKey || "associato"} · conferma destinazione a ogni Invia`
                : `Progetto: ${binding.projectLabel || binding.projectKey || "associato"} · stesso thread ad ogni nuovo invio`}
          </Text>
        ) : page ? (
          <Text style={sharedStyles.mutedText}>
            Pagina nuova: al primo Invia sceglierai il progetto dall’allowlist.
          </Text>
        ) : (
          <Text style={sharedStyles.mutedText}>
            Apri una nota o un documento, disegna e tocca Invia dalla barra o dal Lazo.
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
              {snap.busy ? "Invio in corso…" : "Invia pagina ↗"}
            </Text>
          </Pressable>
        </View>
        <Text style={[sharedStyles.mutedText, styles.hint]}>
          Manual invia solo su tuo gesto esplicito (pagina o Lazo), mai ad ogni singolo tratto.
        </Text>
      </View>

      {snap.pendingProjectPick ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>
            {snap.pendingProjectPick.reason === "structure_changed"
              ? "STRUTTURA MODIFICATA"
              : snap.pendingProjectPick.existingBinding
                ? "CONFERMA DESTINAZIONE"
                : "NUOVA PAGINA"}
          </Text>
          <Text style={sharedStyles.sectionTitle}>
            {snap.pendingProjectPick.existingBinding
              ? "Dove vuoi inviare questa pagina?"
              : "Scegli il progetto"}
          </Text>
          <Text style={sharedStyles.mutedText}>
            {snap.pendingProjectPick.reason === "structure_changed"
              ? "Il numero di pagine del quaderno è cambiato (o non verificabile): conferma se continuare nella destinazione precedente o avviare un nuovo thread."
              : snap.pendingProjectPick.existingBinding
                ? "Su un quaderno libero l’identità della pagina può cambiare con inserimenti o riordini: conferma se continuare nello stesso progetto oppure scegli un progetto per un nuovo thread."
                : "Sono mostrati solo i progetti consentiti dal server (nessun percorso locale)."}
          </Text>
          <View style={styles.spacer} />
          {snap.pendingProjectPick.existingBinding ? (
            <>
              <Pressable style={sharedStyles.primaryBtn} onPress={onContinueBinding}>
                <Text style={sharedStyles.primaryBtnText}>
                  {snap.pendingProjectPick.existingBinding.mode === "section"
                    ? `Continua nella sezione ${snap.pendingProjectPick.existingBinding.sectionTitle || snap.pendingProjectPick.existingBinding.sectionId} (v${snap.pendingProjectPick.existingBinding.revision})`
                    : `Continua nel progetto ${snap.pendingProjectPick.existingBinding.projectLabel || snap.pendingProjectPick.existingBinding.projectKey || "precedente"}`}
                </Text>
              </Pressable>
              <View style={styles.spacer} />
              <Text style={sharedStyles.mutedText}>
                Oppure seleziona un progetto per un nuovo thread:
              </Text>
              <View style={styles.spacer} />
            </>
          ) : null}
          {snap.projects.length === 0 ? (
            <Text style={sharedStyles.bodyText}>
              Nessun progetto configurato sul server Manual.
            </Text>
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
            <Text style={sharedStyles.secondaryBtnText}>Annulla</Text>
          </Pressable>
        </View>
      ) : null}

      {snap.blockedDocNotice ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>INVIO DOC BLOCCATO PER SICUREZZA</Text>
          <Text style={sharedStyles.sectionTitle}>Usa il Lazo su questo documento</Text>
          <Text style={sharedStyles.bodyText}>{snap.blockedDocNotice.userMessage}</Text>
          <View style={styles.spacer} />
          <Pressable style={sharedStyles.secondaryBtn} onPress={onDismissDocNotice}>
            <Text style={sharedStyles.secondaryBtnText}>Ho capito</Text>
          </Pressable>
        </View>
      ) : null}

      {latestRevision && sectionSelection.removedInRevision !== null ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>SEZIONE RIMOSSA</Text>
          <Text style={sharedStyles.sectionTitle}>
            Sezione rimossa in v{sectionSelection.removedInRevision}
          </Text>
          <Text style={sharedStyles.bodyText}>
            La sezione «{sectionSelection.removedSectionTitle || sectionSelection.removedSectionId}»
            non è più presente nella revisione v{sectionSelection.removedInRevision} di{" "}
            {latestRevision.title}. Apri la scheda Piani per scegliere un’altra sezione.
          </Text>
        </View>
      ) : null}

      {latestRevision && currentSection ? (
        <View style={sharedStyles.card}>
          <View style={sharedStyles.rowBetween}>
            <View style={styles.flex1}>
              <Text style={sharedStyles.eyebrow}>
                {hasNewerRevision ? "NUOVA REVISIONE TORNATA" : "REVISIONE SULLA SEZIONE"}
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
                ["latest", `Nuova v${latestRevision.revision}`],
                [
                  "previous",
                  previousSection ? `Originale v${previousRevision?.revision}` : "Originale",
                ],
                ["ink", "Inchiostro"],
                ["history", "Storia"],
              ] as Array<[PreviewTab, string]>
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
                    "Sezione grafica (anteprima PNG non ancora in cache)."}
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
                    "Sezione grafica (anteprima PNG non ancora in cache)."}
                </Text>
              </View>
            ) : (
              <Text style={sharedStyles.mutedText}>
                Questa è la prima versione (v1): nessuna revisione precedente.
              </Text>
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
              <Text style={sharedStyles.mutedText}>
                Nessun disegno inviato in cache per questa sezione.
              </Text>
            )
          ) : null}

          {previewTab === "history" ? (
            <View>
              {(snap.activeDocumentDetail?.revisions ?? []).map((rev) => (
                <View key={rev.revision} style={sharedStyles.subtleCard}>
                  <View style={sharedStyles.rowBetween}>
                    <Text style={sharedStyles.bodyText}>Revisione v{rev.revision}</Text>
                    <Text style={sharedStyles.mutedText}>{rev.resolves.length} note risolte</Text>
                  </View>
                  {rev.note ? <Text style={sharedStyles.mutedText}>{rev.note}</Text> : null}
                </View>
              ))}
              {sectionPrompts.map((p) => {
                const desc = describePromptStatusIt(p);

                return (
                  <View key={p.id} style={sharedStyles.subtleCard}>
                    <Text style={sharedStyles.bodyText}>
                      {p.kind === "lasso" ? "Lazo" : "Pagina"} · {desc.label}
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
                Apri v{latestRevision.revision} su nuovo foglio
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
              <Text style={sharedStyles.secondaryBtnText}>Copia pulita</Text>
            </Pressable>
          </View>
          <Text style={[sharedStyles.mutedText, styles.hint]}>
            Crea una nota dedicata in Note/Manual senza mai sovrascrivere i tuoi fogli originali.
          </Text>
        </View>
      ) : null}

      {snap.recentNotes.length > 0 ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>NOTE RECENTI (MAI SOVRASCRITTE)</Text>
          {snap.recentNotes.slice(0, 6).map((note) => (
            <Pressable
              key={note.notePath}
              style={styles.recentRow}
              onPress={() => onOpenRecentNote(note.notePath)}
            >
              <View style={styles.flex1}>
                <Text style={sharedStyles.bodyText}>{note.label}</Text>
                <Text style={sharedStyles.mutedText}>
                  {note.fileKind}
                  {note.revision ? ` · v${note.revision}` : ""}
                </Text>
              </View>
              <Text style={sharedStyles.secondaryBtnText}>Apri →</Text>
            </Pressable>
          ))}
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
