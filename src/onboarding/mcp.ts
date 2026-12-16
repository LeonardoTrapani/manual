// MCP tool for guided setup: manual_setup. Registered in src/mcp/tools.ts and src/mcp/server.ts
// with a single line each.

import { Clock, Context, Effect, Layer, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { Database, type Db } from "../core/db.ts";
import { type AppError, attempt } from "../core/errors.ts";
import { Repository, type Store } from "../core/store.ts";
import { jsonToolResult, type ToolTextResult } from "../files/mcp.ts";
import { findSample, publishSampleOnce } from "./sample.ts";

export const SETUP_TOOLS = [
  {
    name: "manual_setup",
    title: "Set up Manual",
    description:
      "Start here when the user asks to set up Manual, and call it again after each step they report. Takes no arguments. Returns the real state of the workspace (Supernote plugin link, paired tablets, sample document, a one-time pairing code with its expiry) and `nextStep`, the one thing to relay or do now. It is safe to repeat: every call adds a new code, and earlier codes still work until they are used or expire. Manual sees paired tablets only, so never tell the user that the plugin is installed.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
] as const;

interface SetupPlatform {
  /** The workspace's name, where workspaces have one (Manual Cloud). */
  readonly workspaceName: Option.Option<string>;
  readonly pluginUrl: Option.Option<string>;
  /** The https origin a tablet pairs with, if this server knows it. */
  readonly tabletOrigin: (requestOrigin: string) => Option.Option<string>;
  /** A pairing code as the tablet's owner types it. */
  readonly formatPairingCode: (code: string) => string;
}

/** What only the platform knows about setup: Manual Cloud and a local Manual each provide theirs. */
export class SetupEnvironment extends Context.Service<SetupEnvironment, SetupPlatform>()(
  "manual/onboarding/mcp/SetupEnvironment",
) {
  static readonly make = (environment: SetupPlatform) => Effect.succeed(environment);

  static readonly layer = (environment: SetupPlatform) =>
    Layer.effect(this, this.make(environment));

  /** A local Manual listens on loopback, where no tablet reaches it: only `publicBaseUrl` counts. */
  static readonly localLayer = (config: {
    readonly publicBaseUrl: Option.Option<string>;
    readonly pluginUrl: Option.Option<string>;
  }) =>
    this.layer({
      workspaceName: Option.none(),
      pluginUrl: config.pluginUrl,
      tabletOrigin: () => Option.filter(config.publicBaseUrl, Str.startsWith("https://")),
      formatPairingCode: (code) => code,
    });
}

const SOURCE_BUILD =
  "build it from source (docs/SETUP.md in https://github.com/LeonardoTrapani/manual)";

const installSteps = (pluginUrl: Option.Option<string>): ReadonlyArray<string> => [
  Option.match(pluginUrl, {
    onNone: () =>
      `Get Manual.snplg. No download link is configured on this server: ask whoever runs it for the file, or ${SOURCE_BUILD}.`,
    onSome: (url) =>
      `Download Manual.snplg from ${url} (the configured link; Manual has not checked that it works). If it does not open, ${SOURCE_BUILD}.`,
  }),
  "Copy Manual.snplg into the Supernote's MyStyle folder, by USB or Supernote sync.",
  "On the Supernote, open Settings > Apps > Plugins, tap Select Plugin Package, choose Manual.snplg and tap Install.",
];

type Pairing = ReturnType<Store["createPairingCode"]>;

const pairStep = ({ code, expiresAt }: Pairing, origin: Option.Option<string>) => {
  const server = Option.match(origin, {
    onNone: () =>
      "enter the https:// address where this Manual is reachable as the server URL (this server does not know it: see docs/SETUP.md; http:// is refused)",
    onSome: (url) => `check that the server URL is ${url}`,
  });

  return `Open a notebook, tap Plugins > Manual > Settings, ${server}, enter the code ${code} and tap Pair. The code works once, until ${expiresAt} (UTC).`;
};

const numbered = (steps: ReadonlyArray<string>) =>
  Arr.join(
    Arr.map(steps, (step, index) => `${index + 1}. ${step}`),
    "\n",
  );

type Sample = Option.Option.Value<ReturnType<typeof findSample>>;

const answerNote = (sample: Sample) =>
  `The user's handwriting on "${sample.title}" is waiting for you. Call manual_annotations with {"sessionId": "${sample.sessionId}", "status": "unresolved", "includePageImages": true}, apply what they wrote, and publish it with manual_update on documentId "${sample.documentId}" (manual_list with that documentId returns the current source). Then ask them to tap Refresh under Plugins > Manual > Plans and open version ${sample.latestRevision + 1}.`;

const tryPen = (sample: Sample) =>
  `A Supernote is paired. Ask the user to open Plugins > Manual > Plans, tap Refresh, open "${sample.title}", tap Open & annotate, change the card by hand and tap Plugins > Send. When they say it is sent, call manual_setup again.`;

const publishFirst = (projectKey: string) =>
  `Manual is ready. Ask the user what they want to read on the Supernote and publish it with manual_publish (projectKey "${projectKey}"; manual_list returns every project). When they say they sent notes, read them with manual_annotations.`;

const seeAnswer = (sample: Sample) =>
  `The answer to the user's note is version ${sample.latestRevision} of "${sample.title}": ask them to tap Refresh under Plugins > Manual > Plans and open it, if they have not yet. `;

/** What to do once a tablet is paired. The sample leads only while it is the only document. */
const afterPairing = (sample: Option.Option<Sample>, documents: number, projectKey: string) => {
  const ready = { status: "ready", nextStep: publishFirst(projectKey) } as const;

  if (Option.isNone(sample)) return ready;

  const { latestRevision, unresolvedNotes } = sample.value;

  if (unresolvedNotes > 0) {
    return { status: "sample_note_waiting", nextStep: answerNote(sample.value) } as const;
  }

  if (documents > 1) return ready;

  return latestRevision === 1
    ? ({ status: "needs_sample_note", nextStep: tryPen(sample.value) } as const)
    : ({ status: "ready", nextStep: `${seeAnswer(sample.value)}${ready.nextStep}` } as const);
};

const NEEDS_PROJECT = {
  status: "needs_project",
  nextStep:
    'This Manual has no project to file documents under. Ask the user to add one to "projects" in its config.json, for example {"key": "notes", "label": "Notes"}, and to restart Manual. Then call manual_setup again.',
} as const;

/**
 * A new code on every call, never a replacement: only digests are stored, so an earlier code can not
 * be shown again, and revoking it would break the one the user may be typing. Expired rows go, so
 * repeated calls do not pile up.
 */
const issuePairing = (db: Db, store: Store, now: number) => {
  db.run("DELETE FROM pairing_codes WHERE expires_at < ?", now);

  return store.createPairingCode();
};

const pairedTablets = (store: Store) =>
  Arr.map(
    Arr.filter(
      store.listCredentials(),
      (credential) => credential.kind === "device" && credential.revokedAt === null,
    ),
    ({ createdAt, lastUsedAt, name }) => ({ name, pairedAt: createdAt, lastUsedAt }),
  );

export class SetupTools extends Context.Service<
  SetupTools,
  {
    readonly dispatch: (
      name: string,
      args: Option.Option<unknown>,
      context: { readonly agentId: string; readonly baseUrl: string },
    ) => Option.Option<Effect.Effect<ToolTextResult, AppError>>;
  }
>()("manual/onboarding/mcp/SetupTools", {
  make: Effect.gen(function* () {
    const db = yield* Database;
    const store = yield* Repository;
    const environment = yield* SetupEnvironment;

    // The service starts before it answers, so the sample is there for the first request.
    yield* Effect.sync(() => publishSampleOnce(db, store));

    const setup = Effect.fn("SetupTools.setup")(function* (requestOrigin: string) {
      const now = yield* Clock.currentTimeMillis;
      const tabletOrigin = environment.tabletOrigin(requestOrigin);

      const found = yield* attempt(() => ({
        projects: store.listProjects(),
        tablets: pairedTablets(store),
        sample: findSample(db),
        documents: store.listDocuments().length,
        issued: issuePairing(db, store, now),
      }));

      const pairing = { ...found.issued, code: environment.formatPairingCode(found.issued.code) };
      const steps = installSteps(environment.pluginUrl);
      const project = Arr.head(found.projects);

      const progress = Option.match(project, {
        onNone: () => NEEDS_PROJECT,
        onSome: ({ key }) =>
          found.tablets.length > 0
            ? afterPairing(found.sample, found.documents, key)
            : {
                status: "needs_pairing",
                nextStep: `Relay these steps to the user. If the Manual plugin is already on the Supernote, only the last one is left.\n${numbered([...steps, pairStep(pairing, tabletOrigin)])}\nWhen they say it is paired, call manual_setup again.`,
              },
      });

      return yield* jsonToolResult({
        ...progress,
        workspace: {
          ready: Option.isSome(project),
          name: Option.getOrNull(environment.workspaceName),
          serverUrl: Option.getOrNull(tabletOrigin),
          projects: found.projects,
        },
        plugin: {
          installed: "unknown (Manual sees paired tablets only)",
          downloadUrl: Option.getOrNull(environment.pluginUrl),
          installSteps: steps,
        },
        pairedTablets: found.tablets,
        pairingCode: {
          ...pairing,
          use: "One tablet, once. With a tablet already paired, it is only for another one, or for pairing again after a reinstall.",
        },
        sampleDocument: Option.getOrNull(found.sample),
      });
    });

    return {
      dispatch: (name, _args, { baseUrl }) =>
        name === "manual_setup" ? Option.some(setup(baseUrl)) : Option.none(),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
