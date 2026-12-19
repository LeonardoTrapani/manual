// MCP tool for guided setup: manual_setup. Registered in src/mcp/tools.ts and src/mcp/server.ts
// with a single line each.

import { Context, Effect, Layer, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";

import { Database, type SpaceSql } from "../core/sql.ts";
import { type AppError, attempt } from "../core/errors.ts";
import { Repository, type Store } from "../core/store.ts";
import { PLUGIN_RELEASE } from "../protocol/device.ts";
import {
  HOME_RELEASE,
  OPEN_LATEST_RELEASE,
  pluginTier,
  type PluginTier,
  reportsAtLeast,
} from "../protocol/pluginVersion.ts";
import { decodeArgs, jsonToolResult, type ToolTextResult } from "../files/mcp.ts";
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
      'Start here when the user asks to set up Manual (Supernote Nomad or Manta, firmware 3.30.45 or later), and call it again after each step they report. Returns the real state of the workspace (plugin link and the version each paired tablet reports, paired tablets, sample document, pairing code) and `nextStep`, the one thing to relay or do now. A workspace has one pairing code at a time, valid 15 minutes: a call gives a new code only when none is active, and otherwise says when the active one was issued and expires, so give the user the code from your earlier answer again (Manual keeps only its digest). Pass {"newCode": true} only when the user says the code expired, was lost or was refused, or to pair another tablet: it replaces the active code. When a paired tablet reports the current plugin, never ask for the plugin download again. Never say the plugin is installed unless a tablet reported it.',
    inputSchema: {
      type: "object",
      properties: {
        newCode: {
          type: "boolean",
          description:
            "Replace the active pairing code with a new one: only when the user lost it, it expired or was refused, or to pair another tablet.",
        },
      },
      additionalProperties: false,
    },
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

/** The pairing code this answer gives: a new one, or the active one Manual can no longer show. */
interface Pairing {
  /** The code to type; none when the active code, given in an earlier answer, still works. */
  readonly code: Option.Option<string>;
  /** When the code of this answer, new or active, was issued and expires; none when there is none. */
  readonly active: Option.Option<{ readonly issuedAt: string; readonly expiresAt: string }>;
  /** Until when pairing is locked after too many wrong codes: no code works, none is given. */
  readonly lockedUntil: Option.Option<string>;
}

const issuedAtOf = (pairing: Pairing) =>
  Option.getOrNull(Option.map(pairing.active, (a) => a.issuedAt));

const expiresAtOf = (pairing: Pairing) =>
  Option.getOrNull(Option.map(pairing.active, (a) => a.expiresAt));

/**
 * Which plugin screens to describe: the current plugin's list of every document (Plugins > Manual,
 * newest first, with a ••• menu), the Open latest shortcut next to Home from 0.1.0-alpha.4, Home
 * alone from 0.1.0-alpha.3, or the Plans tab of a plugin before it.
 */
type PluginUi = "list" | "latest" | "home" | "plans";

/** Where a tablet whose plugin is not known yet, as at first pairing, enters a pairing code. */
const PAIR_ANY = `Open any notebook and tap Plugins > Manual. A new tablet on ${PLUGIN_RELEASE} or later opens on Pair with Manual; on earlier plugins tap Settings (the ⚙ button at the top).`;

/** Where a tablet whose plugin is known enters a pairing code. */
const pairOn = (ui: PluginUi) =>
  ui === "list"
    ? "Open any notebook and tap Plugins > Manual > ••• > Device; the server address is under Advanced there (a tablet that is not paired, or whose pairing was revoked, opens straight on Pair with Manual, which shows it)."
    : "Open any notebook, tap Plugins > Manual, then Settings (the ⚙ button at the top).";

const pairStep = (pairing: Pairing, origin: Option.Option<string>, route = PAIR_ANY) => {
  const server = Option.match(origin, {
    onNone: () =>
      "enter the https:// address where this Manual is reachable as the server URL (this server is not reachable from a tablet or this server does not know it: see docs/SETUP.md; http:// and local addresses are refused)",
    onSome: (url) => `check that the server URL is ${url}`,
  });

  if (Option.isSome(pairing.lockedUntil)) {
    return `Too many wrong pairing codes were tried, so pairing is locked until ${pairing.lockedUntil.value} UTC and no code works before then: ask the user to wait until then, and call manual_setup again for a new code.`;
  }

  const code = Option.match(pairing.code, {
    onNone: () =>
      `enter the pairing code you gave them earlier (issued ${issuedAtOf(pairing) ?? ""}, valid until ${expiresAtOf(pairing) ?? ""} UTC; if they no longer have it, call manual_setup with {"newCode": true})`,
    onSome: (typed) =>
      `enter the code ${typed} (it works once, until ${expiresAtOf(pairing) ?? ""} UTC, and replaces any code given before)`,
  });

  return `${route} Then ${server}, ${code} and tap Pair.`;
};

const numbered = (steps: ReadonlyArray<string>) =>
  Arr.join(
    Arr.map(steps, (step, index) => `${index + 1}. ${step}`),
    "\n",
  );

type Sample = Option.Option.Value<ReturnType<typeof findSample>>;

const listOpen = (title: string, revision: number) =>
  `tap Plugins > Manual and Open › next to "${title}" v${revision} (Plugins > Manual opens Manual's list of every document, newest first: "${title}  v${revision}  Open ›")`;

const homeOpen = (title: string, revision: number) =>
  `Plugins > Manual: Home shows the latest document, "${title}  v${revision}  Open ›" (earlier ones are under Documents); tap Open ›`;

/**
 * How the user opens a document's latest version on the tablet. Manual's list and Home check for
 * new versions by themselves; only the plugin before 0.1.0-alpha.3 had a Plans tab to refresh.
 */
const openLatest = (ui: PluginUi, title: string, revision: number) => {
  const shortcut = `open any notebook or PDF and tap Plugins > Open latest: it opens "${title}" v${revision} (if a list appears, tap "${title}", whatever its badge). If nothing opens, as when it was opened before,`;

  if (ui === "list") return `${shortcut} ${listOpen(title, revision)}`;

  if (ui === "latest") return `${shortcut} open ${homeOpen(title, revision)}`;

  return ui === "home"
    ? `open any notebook or PDF and tap ${homeOpen(title, revision)}`
    : `open Plugins > Manual > Plans, tap Refresh, and tap Open v${revision} PDF under "${title}" (or Open plan PDF, if that is what its button says)`;
};

/** How the user sends their handwriting, and what the tablet says afterwards. */
const sendReview = (ui: PluginUi, revision: number) => {
  const shows =
    ui === "list"
      ? `Manual's list then shows "Review of v${revision} sent" on the document's row`
      : `Manual's Home then shows "Review of v${revision} sent"`;

  const status = `${shows} (or "queued on this device" with Retry while offline), and "answered" once you reply`;

  if (ui === "list" || ui === "latest") {
    return `write on it by hand and tap Plugins > Send review once: a successful send leaves the PDF open. ${status}`;
  }

  return ui === "home"
    ? `write on it by hand and tap Plugins > Send review. ${status}`
    : "write on it by hand and tap Plugins > Send review";
};

/** What the red in page images is, and what to do when it is unclear. */
const RED_INK =
  "red marks are the user's handwriting, which Manual draws over the page; the document itself may also contain red, so when it is unclear which marks are handwriting or what a mark means, ask the user one short question";

const answerNote = (sample: Sample, ui: PluginUi) =>
  `The user's handwriting on "${sample.title}" is waiting for you. Call manual_annotations with {"sessionId": "${sample.sessionId}", "documentId": "${sample.documentId}", "status": "unresolved", "includePageImages": true}: ${RED_INK}. Apply what they wrote and answer with the next version: the sample is a section document, so use manual_update on documentId "${sample.documentId}" (manual_list with that documentId returns the current source), passing the ids of the annotations you addressed as "resolves". Then ask them to ${openLatest(ui, sample.title, sample.latestRevision + 1)}.`;

const tryPen = (sample: Sample, ui: PluginUi) =>
  `A Supernote is paired. Ask the user to ${openLatest(ui, sample.title, sample.latestRevision)}, then ${sendReview(ui, sample.latestRevision)}. When they say it is sent, call manual_setup again.`;

const publishFirst = (projectKey: string) =>
  `Manual is ready. Ask the user what they want to read on the Supernote. Hand it over as an ordinary PDF: one they have, or one you make with your own tools. Call manual_upload_pdf with projectKey "${projectKey}" (manual_list returns every project; when it has only this one, use it without asking, and never ask the user to choose or create a project); with a file system, PUT the file's bytes to its link, otherwise give the user the link to pick the file. Only if you cannot make a PDF, compose sections with manual_publish instead. When they say they sent notes, read them with manual_annotations.`;

const seeAnswer = (sample: Sample, ui: PluginUi) =>
  `The answer to the user's note is version ${sample.latestRevision} of "${sample.title}": if they have not yet, ask them to ${openLatest(ui, sample.title, sample.latestRevision)}. `;

/** What to do once a tablet is paired. The sample leads only while it is the only document. */
const afterPairing = (
  sample: Option.Option<Sample>,
  documents: number,
  projectKey: string,
  ui: PluginUi,
) => {
  const ready = { status: "ready", nextStep: publishFirst(projectKey) } as const;

  if (Option.isNone(sample)) return ready;

  const { latestRevision, unresolvedNotes } = sample.value;

  if (unresolvedNotes > 0) {
    return { status: "sample_note_waiting", nextStep: answerNote(sample.value, ui) } as const;
  }

  if (documents > 1) return ready;

  return latestRevision === 1
    ? ({ status: "needs_sample_note", nextStep: tryPen(sample.value, ui) } as const)
    : ({ status: "ready", nextStep: `${seeAnswer(sample.value, ui)}${ready.nextStep}` } as const);
};

const NEEDS_PROJECT = {
  status: "needs_project",
  nextStep:
    'This Manual has no project to file documents under. Ask the user to add one to "projects" in its config.json, for example {"key": "notes", "label": "Notes"}, and to restart Manual. Then call manual_setup again.',
} as const;

/**
 * The pairing code of this answer. A workspace has one active code (src/core/store.ts). While it
 * works, repeated calls give no new one (only its digest is stored, so it is described, not shown):
 * a new code comes only when none is active and no tablet is paired yet, or when asked for. One
 * transaction: the lock and the active code are read as the new code replaces them, and a new code
 * that fails leaves the code before active.
 */
const issuePairing = (
  db: SpaceSql,
  store: Store,
  wanted: { readonly newCode: boolean; readonly tabletsPaired: boolean },
): Pairing =>
  db.transactionSync((): Pairing => {
    const lockedUntil = store.pairingLockedUntil();

    // Locked, every code was revoked, and a new one could not pair before the lock ends.
    if (Option.isSome(lockedUntil))
      return { code: Option.none(), active: Option.none(), lockedUntil };

    const active = store.activePairingCode();

    if (!wanted.newCode && (Option.isSome(active) || wanted.tabletsPaired)) {
      return { code: Option.none(), active, lockedUntil };
    }

    const { code, issuedAt, expiresAt } = store.issuePairingCode();

    return {
      code: Option.some(code),
      active: Option.some({ issuedAt, expiresAt }),
      lockedUntil,
    };
  });

/** What the agent may do with this answer's pairing code. */
const pairingUse = (pairing: Pairing) => {
  if (Option.isSome(pairing.lockedUntil)) {
    return `Pairing is locked after too many wrong codes until ${pairing.lockedUntil.value} (UTC): no code works before then. Call manual_setup again after it for a new code.`;
  }

  if (Option.isSome(pairing.code)) {
    return "One tablet, once, until expiresAt. It replaces any code given before; repeated manual_setup calls keep it.";
  }

  return Option.match(pairing.active, {
    onNone: () =>
      'No code is active, and a paired tablet needs none. To pair another tablet or pair again, call manual_setup with {"newCode": true}.',
    onSome: ({ issuedAt, expiresAt }) =>
      `The code issued at ${issuedAt} still works until ${expiresAt} (UTC): give the user that code from your earlier answer again. Manual keeps only its digest, so it cannot show it. If they lost it, or it expired or was refused, call manual_setup with {"newCode": true}.`,
  });
};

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
        /** PLUGIN_RELEASE or later (src/protocol/pluginVersion.ts). */
        pluginCurrent: pluginTier(reported) === "current",
      };
    },
  );
};

type Tablet = ReturnType<typeof pairedTablets>[number];

const tierOf = (tablet: Tablet) => pluginTier(Option.fromNullOr(tablet.pluginVersion));

/** The screens of a tablet's plugin; a version this server does not recognise gets the Plans tab. */
const uiOf = (tablet: Tablet): PluginUi => {
  switch (tierOf(tablet)) {
    case "current":
      return "list";
    case "supported":
      return reportsAtLeast(Option.fromNullOr(tablet.pluginVersion), OPEN_LATEST_RELEASE)
        ? "latest"
        : "home";
    case "legacy":
    case "unrecognised":
      return "plans";
  }
};

/** How well a tablet's plugin works, for a tie between tablets seen at the same time. */
const RANK: Readonly<Record<PluginTier, number>> = {
  current: 3,
  supported: 2,
  unrecognised: 1,
  legacy: 0,
};

/** When a tablet was last seen: its last request, else its pairing. ISO times order as text. */
const lastSeen = (tablet: Tablet) => tablet.lastUsedAt ?? tablet.pairedAt ?? "";

const InUseOrder: Order.Order<Tablet> = Order.combine(
  Order.mapInput(Order.String, lastSeen),
  Order.mapInput(Order.Number, (tablet: Tablet) => RANK[tierOf(tablet)]),
);

/** The tablet in use: the one seen last; of two seen at once, the one whose plugin works best. */
const inUse = (tablets: ReadonlyArray<Tablet>): Option.Option<Tablet> =>
  Arr.isReadonlyArrayNonEmpty(tablets) ? Option.some(Arr.max(tablets, InUseOrder)) : Option.none();

/** The screens setup describes: the tablet in use's, or the Plans tab with no tablet paired. */
const leadingUi = (tablets: ReadonlyArray<Tablet>): PluginUi =>
  Option.match(inUse(tablets), { onNone: (): PluginUi => "plans", onSome: uiOf });

/** A tablet as setup names it: its name, which two tablets may share, and what its plugin reports. */
const label = (tablet: Tablet) =>
  tierOf(tablet) === "unrecognised"
    ? `"${tablet.name}" (reports "${tablet.pluginVersion ?? ""}")`
    : `"${tablet.name}" (${tablet.pluginVersion ?? `older than ${HOME_RELEASE}`})`;

/**
 * With a tablet paired, a new code asked for is for another tablet, or for pairing again. Each paired
 * tablet whose version is known gets only its own plugin's route, the one in use first, named with
 * its version too, since tablets may share a name; another tablet, or one whose version this server
 * does not recognise, gets the route that holds on any.
 */
const withAnotherTablet = <P extends { readonly status: string; readonly nextStep: string }>(
  progress: P,
  pairing: Pairing,
  origin: Option.Option<string>,
  tablets: ReadonlyArray<Tablet>,
): P => {
  if (Option.isNone(pairing.code)) return progress;

  const known = Arr.filter(
    Arr.sort(tablets, Order.flip(InUseOrder)),
    (tablet) => tierOf(tablet) !== "unrecognised",
  );

  const again = tablets.length === 1 ? "this one" : "a paired one";

  const routes = Arr.map(known, (tablet) =>
    tablets.length === 1
      ? `This one ("${tablet.name}"): ${pairOn(uiOf(tablet))}`
      : `${label(tablet)}: ${pairOn(uiOf(tablet))}`,
  );

  const route = Arr.isReadonlyArrayEmpty(routes)
    ? `To pair another tablet, or ${again} again: ${PAIR_ANY}`
    : `To pair another tablet, or ${again} again. ${Arr.join(routes, " ")} Another tablet: ${PAIR_ANY}`;

  return {
    ...progress,
    nextStep: `${pairStep(pairing, origin, route)} A tablet without the Manual plugin needs plugin.installSteps first. Otherwise: ${progress.nextStep}`,
  };
};

const ORDERED: ReadonlyArray<PluginTier> = ["current", "supported", "unrecognised", "legacy"];

const labels = (tablets: ReadonlyArray<Tablet>, tier: PluginTier) =>
  Arr.join(
    Arr.map(
      Arr.filter(tablets, (tablet) => tierOf(tablet) === tier),
      label,
    ),
    ", ",
  );

/** What each other paired tablet needs, for an aside the agent mentions only if it is used. */
const aside = (others: ReadonlyArray<Tablet>) => {
  const notes: Readonly<Record<PluginTier, string>> = {
    current: `runs ${PLUGIN_RELEASE} or later; never ask it to install or downgrade`,
    supported: `reviews PDFs; updating to ${PLUGIN_RELEASE} is optional`,
    legacy: `cannot review PDFs until Manual.snplg ${PLUGIN_RELEASE} is installed`,
    unrecognised: `a version this server does not recognise; installing Manual.snplg ${PLUGIN_RELEASE} is the safe step`,
  };

  const parts = Arr.filter(
    Arr.map(ORDERED, (tier) => {
      const named = labels(others, tier);

      return named === "" ? "" : `${named}: ${notes[tier]}`;
    }),
    (part) => part !== "",
  );

  return parts.length === 0
    ? ""
    : ` (aside: ${Arr.join(parts, "; ")}; mention it only if the user uses that tablet)`;
};

/**
 * Scoped to the tablet in use: asks it for the current plugin first only when it cannot review
 * PDFs, offers the update as optional when it can, and never asks a current one for a download.
 */
const withPluginUpdate = <P extends { readonly status: string; readonly nextStep: string }>(
  progress: P,
  tablets: ReadonlyArray<Tablet>,
): P =>
  Option.match(inUse(tablets), {
    onNone: () => progress,
    onSome: (tablet): P => {
      const used = `The tablet in use ("${tablet.name}")`;

      switch (tierOf(tablet)) {
        case "current":
          return progress;
        case "supported":
          return {
            ...progress,
            nextStep:
              uiOf(tablet) === "latest"
                ? `${progress.nextStep} Optional, mention it at most once, never as a requirement: the Manual plugin on the tablet in use ("${tablet.name}") already reviews PDFs and has Plugins > Open latest, and Manual.snplg ${PLUGIN_RELEASE} adds a list of every document in Manual; updating is optional and keeps pairing (plugin.installSteps), and is up to the user.`
                : `${progress.nextStep} Optional, mention it at most once: the Manual plugin on the tablet in use ("${tablet.name}") already reviews PDFs, and Manual.snplg ${PLUGIN_RELEASE} adds the Plugins > Open latest shortcut, a one-tap Plugins > Send review and a list of every document in Manual; updating (plugin.installSteps) keeps pairing and is up to the user.`,
          };
        case "legacy":
          return {
            ...progress,
            nextStep: `${used} runs a Manual plugin older than ${HOME_RELEASE}, which cannot review PDFs: first ask the user to install Manual.snplg ${PLUGIN_RELEASE} (plugin.installSteps; no new pairing needed). Until they do, the old plugin's screens apply: ${progress.nextStep}`,
          };
        case "unrecognised":
          return {
            ...progress,
            nextStep: `${used} reports a Manual plugin version this server does not recognise: ask the user to install Manual.snplg ${PLUGIN_RELEASE} (plugin.installSteps; no new pairing needed). Until they do, describe the Plans screens of plugins before ${HOME_RELEASE}: ${progress.nextStep}`,
          };
      }
    },
  });

/** The plugin on the tablet in use, then what the others need: a download only where needed. */
const pluginStatus = (tablets: ReadonlyArray<Tablet>) =>
  Option.match(inUse(tablets), {
    onNone: () => "unknown (no tablet is paired)",
    onSome: (tablet) => {
      const others = aside(Arr.filter(tablets, (other) => other !== tablet));

      switch (tierOf(tablet)) {
        case "current":
          return `current: ${label(tablet)} runs ${PLUGIN_RELEASE} or later, so never ask for the download or install again on that tablet, and never suggest a downgrade${others}`;
        case "supported":
          return uiOf(tablet) === "latest"
            ? `supported, update optional, on ${label(tablet)}: it reviews PDFs from Home and Open latest; installing Manual.snplg ${PLUGIN_RELEASE} with installSteps is optional, never required (it adds a list of every document); pairing stays${others}`
            : `supported, update optional, on ${label(tablet)}: it reviews PDFs from Home; installing Manual.snplg ${PLUGIN_RELEASE} with installSteps is optional (it adds Open latest, a one-tap Send review and a list of every document); pairing stays${others}`;
        case "unrecognised":
          return `unrecognised on ${label(tablet)}: ask the user to install Manual.snplg ${PLUGIN_RELEASE} with installSteps; pairing stays${others}`;
        case "legacy":
          return `outdated on ${label(tablet)}: ask the user to install Manual.snplg ${PLUGIN_RELEASE} with installSteps; pairing stays${others}`;
      }
    },
  });

const SetupArgs = Schema.Struct({ newCode: Schema.optionalKey(Schema.Boolean) });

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

    const setup = Effect.fn("SetupTools.setup")(function* (
      requestOrigin: string,
      rawArgs: Option.Option<unknown>,
    ) {
      const args = yield* decodeArgs(SetupArgs, rawArgs);

      const tabletOrigin = Option.flatMap(
        environment.tabletOrigin(requestOrigin),
        tabletReachableOrigin,
      );

      const pluginUrl = Option.flatMap(environment.pluginUrl, tabletReachableUrl);

      const found = yield* attempt(() => {
        const tablets = pairedTablets(store);

        return {
          projects: store.listProjects(),
          tablets,
          sample: findSample(db),
          documents: store.listDocuments().length,
          issued: issuePairing(db, store, {
            newCode: args.newCode === true,
            tabletsPaired: tablets.length > 0,
          }),
        };
      });

      const pairing: Pairing = {
        ...found.issued,
        code: Option.map(found.issued.code, environment.formatPairingCode),
      };

      const ui = leadingUi(found.tablets);
      const steps = installSteps(pluginUrl);
      const project = Arr.head(found.projects);

      const progress = Option.match(project, {
        onNone: () => NEEDS_PROJECT,
        onSome: ({ key }) =>
          found.tablets.length > 0
            ? withPluginUpdate(
                withAnotherTablet(
                  afterPairing(found.sample, found.documents, key, ui),
                  pairing,
                  tabletOrigin,
                  found.tablets,
                ),
                found.tablets,
              )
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
          code: Option.getOrNull(pairing.code),
          issuedAt: issuedAtOf(pairing),
          expiresAt: expiresAtOf(pairing),
          new: Option.isSome(pairing.code),
          lockedUntil: Option.getOrNull(pairing.lockedUntil),
          use: pairingUse(pairing),
        },
        sampleDocument: Option.getOrNull(found.sample),
      });
    });

    return {
      dispatch: (name, args, { baseUrl }) =>
        name === "manual_setup" ? Option.some(setup(baseUrl, args)) : Option.none(),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
