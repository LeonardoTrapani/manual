// MCP tool for guided setup: manual_setup. Registered in src/mcp/tools.ts and src/mcp/server.ts
// with a single line each.

import { Clock, Context, Effect, Layer, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { Database, type SpaceSql } from "../core/sql.ts";
import { type AppError, attempt } from "../core/errors.ts";
import { Repository, type Store } from "../core/store.ts";
import { PLUGIN_RELEASE } from "../protocol/device.ts";
import { jsonToolResult, type ToolTextResult } from "../files/mcp.ts";
import { findSample, publishSampleOnce } from "./sample.ts";

const CONTROL_OR_SPACE = /[\u0000-\u001f\u007f\s]/u;

const IPV4_DOTTED = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;

const IPV6_MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u;

const IPV6_MAPPED_DOTTED = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;

const IPV6_HEX_GROUP = /^[0-9a-f]{1,4}$/u;

const LOCAL_SUFFIXES: ReadonlyArray<string> = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
  ".private",
];

/** True for unspecified, loopback, link-local, or RFC 1918 private IPv4 octets. */
const isNonPublicIpv4 = (a: number, b: number): boolean =>
  a === 0 ||
  a === 10 ||
  a === 127 ||
  (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168);

/** True for unspecified, loopback, IPv4-mapped non-public, link-local (fe80::/10) or ULA (fc00::/7) IPv6. */
const isNonPublicIpv6 = (inner: string): boolean => {
  if (inner === "::1" || inner === "::") return true;

  const mappedHex = IPV6_MAPPED_HEX.exec(inner);

  if (mappedHex !== null) {
    const hi = Number.parseInt(mappedHex[1] ?? "0", 16);

    return isNonPublicIpv4((hi >> 8) & 0xff, hi & 0xff);
  }

  const mappedDotted = IPV6_MAPPED_DOTTED.exec(inner);

  if (mappedDotted !== null) {
    return isNonPublicIpv4(Number(mappedDotted[1]), Number(mappedDotted[2]));
  }

  const firstGroup = Str.split(":")(inner)[0] ?? "";

  if (!IPV6_HEX_GROUP.test(firstGroup)) return false;

  const first = Number.parseInt(firstGroup, 16);

  return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00;
};

/** True for loopback, unspecified, link-local, private/ULA, single-label, or special-use local hostnames. */
export const isLocalOrLoopbackHost = (hostname: string): boolean => {
  const lower = Str.toLowerCase(hostname);

  if (lower.length === 0 || Str.endsWith(".")(lower)) return true;

  if (lower === "localhost") return true;

  if (Str.startsWith("[")(lower) && Str.endsWith("]")(lower)) {
    return isNonPublicIpv6(Str.slice(1, -1)(lower));
  }

  const ipv4 = IPV4_DOTTED.exec(lower);

  if (ipv4 !== null) {
    return isNonPublicIpv4(Number(ipv4[1]), Number(ipv4[2]));
  }

  if (!Str.includes(".")(lower)) return true;

  return Arr.some(LOCAL_SUFFIXES, (suffix) => Str.endsWith(suffix)(lower));
};

/** Returns a canonical https:// origin only when a tablet can reach it (never http, loopback, or local names). */
export const tabletReachableOrigin = (raw: string): Option.Option<string> => {
  const trimmed = Str.trim(raw);

  if (trimmed.length === 0 || CONTROL_OR_SPACE.test(trimmed) || !URL.canParse(trimmed)) {
    return Option.none();
  }

  const url = new URL(trimmed);

  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    Str.includes("#")(trimmed) ||
    Str.includes("?")(trimmed) ||
    isLocalOrLoopbackHost(url.hostname)
  ) {
    return Option.none();
  }

  return Option.some(url.origin);
};

/** Returns an https:// URL only when it is non-local and has no credentials or fragment. */
export const tabletReachableUrl = (raw: string): Option.Option<string> => {
  const trimmed = Str.trim(raw);

  if (
    trimmed.length === 0 ||
    trimmed.length > 2048 ||
    CONTROL_OR_SPACE.test(trimmed) ||
    Str.includes("#")(trimmed) ||
    !URL.canParse(trimmed)
  ) {
    return Option.none();
  }

  const url = new URL(trimmed);

  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    isLocalOrLoopbackHost(url.hostname)
  ) {
    return Option.none();
  }

  return Option.some(trimmed);
};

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

/** What only the platform knows about setup: Manual Cloud provides it, and so do the tests. */
export class SetupEnvironment extends Context.Service<SetupEnvironment, SetupPlatform>()(
  "manual/onboarding/mcp/SetupEnvironment",
) {
  static readonly make = (environment: SetupPlatform) => Effect.succeed(environment);

  static readonly layer = (environment: SetupPlatform) =>
    Layer.effect(this, this.make(environment));

  /** A Manual on loopback, as in the tests, is reached by no tablet: only `publicBaseUrl` counts. */
  static readonly localLayer = (config: {
    readonly publicBaseUrl: Option.Option<string>;
    readonly pluginUrl: Option.Option<string>;
  }) =>
    this.layer({
      workspaceName: Option.none(),
      pluginUrl: Option.flatMap(config.pluginUrl, tabletReachableUrl),
      tabletOrigin: () => Option.flatMap(config.publicBaseUrl, tabletReachableOrigin),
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
  "On the Supernote, open Settings > Apps > Plugins, tap Select Plugin Package, choose Manual.snplg, tap Install, and make sure Manual is enabled.",
];

type Pairing = ReturnType<Store["createPairingCode"]>;

const pairStep = ({ code, expiresAt }: Pairing, origin: Option.Option<string>) => {
  const server = Option.match(origin, {
    onNone: () =>
      "enter the https:// address where this Manual is reachable as the server URL (this server is not reachable from a tablet or this server does not know it: see docs/SETUP.md; http:// and local addresses are refused)",
    onSome: (url) => `check that the server URL is ${url}`,
  });

  return `Open a notebook, tap Plugins > Manual > Settings, ${server}, enter the code ${code} and tap Pair. The code works once, until ${expiresAt} (UTC), and replaces any code given before.`;
};

const numbered = (steps: ReadonlyArray<string>) =>
  Arr.join(
    Arr.map(steps, (step, index) => `${index + 1}. ${step}`),
    "\n",
  );

type Sample = Option.Option.Value<ReturnType<typeof findSample>>;

const answerNote = (sample: Sample) =>
  `The user's handwriting on "${sample.title}" is waiting for you. Call manual_annotations with {"sessionId": "${sample.sessionId}", "documentId": "${sample.documentId}", "status": "unresolved", "includePageImages": true}, apply what they wrote, and publish it with manual_update on documentId "${sample.documentId}", passing the ids of the annotations you addressed as "resolves" (manual_list with that documentId returns the current source). Then ask them to tap Refresh under Plugins > Manual > Plans and open version ${sample.latestRevision + 1} of "${sample.title}": tap Open v${sample.latestRevision + 1} PDF, or Open plan PDF if that is what its button says.`;

const tryPen = (sample: Sample) =>
  `A Supernote is paired. Ask the user to open Plugins > Manual > Plans, tap Refresh, tap Open plan PDF under "${sample.title}", write on it by hand and tap Plugins > Send review. When they say it is sent, call manual_setup again.`;

const publishFirst = (projectKey: string) =>
  `Manual is ready. Ask the user what they want to read on the Supernote and publish it with manual_publish (projectKey "${projectKey}"; manual_list returns every project). When they say they sent notes, read them with manual_annotations.`;

const seeAnswer = (sample: Sample) =>
  `The answer to the user's note is version ${sample.latestRevision} of "${sample.title}": ask them to tap Refresh under Plugins > Manual > Plans and tap Open v${sample.latestRevision} PDF (or Open plan PDF, if that is what its button says), if they have not yet. `;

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
 * A new code on every call: only digests are stored, so an earlier code can not be shown again. It
 * replaces the earlier ones (one active code per workspace, src/core/store.ts), so relay only the
 * newest. Expired rows go, so repeated calls do not pile up; in the transaction that issues the
 * code, so both happen or neither.
 */
const issuePairing = (db: SpaceSql, store: Store, now: number) =>
  db.transactionSync(() => {
    db.sql.exec("DELETE FROM pairing_codes WHERE expires_at < ?", now);

    return store.createPairingCode();
  });

const pairedTablets = (store: Store) => {
  const versions = store.pluginVersions();

  return Arr.map(
    Arr.filter(
      store.listCredentials(),
      (credential) => credential.kind === "device" && credential.revokedAt === null,
    ),
    ({ createdAt, id, lastUsedAt, name }) => {
      const reported = Option.flatten(Option.fromUndefinedOr(versions.get(id)));

      return {
        name,
        pairedAt: createdAt,
        lastUsedAt,
        /** What its plugin last reported; null for a plugin older than 0.1.0-alpha.3. */
        pluginVersion: Option.getOrNull(reported),
        pluginCurrent: Option.contains(reported, PLUGIN_RELEASE),
      };
    },
  );
};

type Tablet = ReturnType<typeof pairedTablets>[number];

/** Asks for the current plugin first when a paired tablet runs an older one. */
const withPluginUpdate = <P extends { readonly status: string; readonly nextStep: string }>(
  progress: P,
  tablets: ReadonlyArray<Tablet>,
): P =>
  Arr.every(tablets, (tablet) => tablet.pluginCurrent)
    ? progress
    : {
        ...progress,
        nextStep: `A paired tablet runs a Manual plugin older than ${PLUGIN_RELEASE}, which cannot review PDFs: ask the user to install Manual.snplg ${PLUGIN_RELEASE} (plugin.installSteps; no new pairing needed). ${progress.nextStep}`,
      };

/** What the paired tablets say of the plugin, so the agent asks for a download only when needed. */
const pluginStatus = (tablets: ReadonlyArray<Tablet>) => {
  if (tablets.length === 0) return "unknown (no tablet is paired)";

  return Arr.every(tablets, (tablet) => tablet.pluginCurrent)
    ? `current: every paired tablet reports ${PLUGIN_RELEASE}, so skip the download`
    : `outdated on ${Arr.join(
        Arr.map(
          Arr.filter(tablets, (tablet) => !tablet.pluginCurrent),
          (tablet) => `"${tablet.name}" (${tablet.pluginVersion ?? "older than 0.1.0-alpha.3"})`,
        ),
        ", ",
      )}: ask the user to install Manual.snplg ${PLUGIN_RELEASE} with installSteps; pairing stays`;
};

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

      const tabletOrigin = Option.flatMap(
        environment.tabletOrigin(requestOrigin),
        tabletReachableOrigin,
      );

      const pluginUrl = Option.flatMap(environment.pluginUrl, tabletReachableUrl);

      const found = yield* attempt(() => ({
        projects: store.listProjects(),
        tablets: pairedTablets(store),
        sample: findSample(db),
        documents: store.listDocuments().length,
        issued: issuePairing(db, store, now),
      }));

      const pairing = { ...found.issued, code: environment.formatPairingCode(found.issued.code) };
      const steps = installSteps(pluginUrl);
      const project = Arr.head(found.projects);

      const progress = Option.match(project, {
        onNone: () => NEEDS_PROJECT,
        onSome: ({ key }) =>
          found.tablets.length > 0
            ? withPluginUpdate(afterPairing(found.sample, found.documents, key), found.tablets)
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
          current: PLUGIN_RELEASE,
          installed: pluginStatus(found.tablets),
          downloadUrl: Option.getOrNull(pluginUrl),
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
