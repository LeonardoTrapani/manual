import { Schema } from "effect";

const Nullable = Schema.NullOr(Schema.String);

/** What `manual_setup` answers. */
export const SetupResult = Schema.Struct({
  status: Schema.Literals([
    "needs_project",
    "needs_pairing",
    "needs_sample_note",
    "sample_note_waiting",
    "ready",
  ]),
  nextStep: Schema.String,
  workspace: Schema.Struct({
    ready: Schema.Boolean,
    name: Nullable,
    serverUrl: Nullable,
    projects: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String })),
  }),
  plugin: Schema.Struct({
    current: Schema.String,
    installed: Schema.String,
    downloadUrl: Nullable,
    installSteps: Schema.Array(Schema.String),
  }),
  pairedTablets: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      pairedAt: Schema.String,
      pluginVersion: Nullable,
      pluginCurrent: Schema.Boolean,
    }),
  ),
  pairingCode: Schema.Struct({
    code: Schema.String,
    expiresAt: Schema.String,
    use: Schema.String,
  }),
  sampleDocument: Schema.NullOr(
    Schema.Struct({
      documentId: Schema.String,
      sessionId: Schema.String,
      title: Schema.String,
      latestRevision: Schema.Finite,
      unresolvedNotes: Schema.Finite,
    }),
  ),
});

export type SetupResult = typeof SetupResult.Type;
