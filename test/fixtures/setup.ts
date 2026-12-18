import { Schema } from "effect";

const Nullable = Schema.NullOr(Schema.String);

/** What `manual_setup` answers when it issues a new pairing code, as a first call does. */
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
    issuedAt: Schema.String,
    expiresAt: Schema.String,
    new: Schema.Boolean,
    lockedUntil: Nullable,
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

/**
 * Any `manual_setup` answer. While a code is active, or once a tablet is paired, a repeated call
 * gives no new code: `code` is null, and `issuedAt` and `expiresAt` describe the active one, if any.
 */
export const SetupAnswer = Schema.Struct({
  ...SetupResult.fields,
  pairingCode: Schema.Struct({
    code: Nullable,
    issuedAt: Nullable,
    expiresAt: Nullable,
    new: Schema.Boolean,
    lockedUntil: Nullable,
    use: Schema.String,
  }),
});

export type SetupAnswer = typeof SetupAnswer.Type;
