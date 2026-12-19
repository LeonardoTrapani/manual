// The device protocol (docs/PROTOCOL.md) as schemas and limits. The Nomad plugin and any host of
// the service (Node today, a Worker later) share these: an upload valid here is valid everywhere.

import { Schema } from "effect";

const MIB = 1024 * 1024;

/**
 * The plugin release this server is built for: Manual.snplg of GitHub release v0.1.0-alpha.5, whose
 * Plugins > Manual opens one list of every document. Setup compares what each tablet reports with
 * it (src/protocol/pluginVersion.ts).
 */
export const PLUGIN_RELEASE = "0.1.0-alpha.5";

/** Sent by the plugin on every /v1/device/* request and on /v1/pair: its versionName. */
export const PLUGIN_VERSION_HEADER = "X-Manual-Plugin-Version";

/** What a reported version may look like; anything else is ignored. */
export const PLUGIN_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/u;

export const LIMITS = {
  /** A whole multipart upload: image, page context, ink and metadata. */
  uploadBytes: 24 * MIB,
  /** One PNG (lasso image or page context). */
  imageBytes: 10 * MIB,
  inkBytes: 512 * 1024,
  /** An MCP request body. */
  jsonBytes: 2 * MIB,
  /** A pairing request body. */
  pairBytes: 4096,
  /** A PDF an agent hands over (src/files/pdfFiles.ts). */
  pdfBytes: 50 * MIB,
} as const;

export const ProjectKey = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,39}$/u));

const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u));

const ClientId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/u));

const NonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Finite = Schema.Number.check(Schema.isFinite());

const PosFinite = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0));

const UnreadableReason = Schema.String.check(Schema.isPattern(/^[a-z_]{1,40}$/u));

/** `meta` of `POST /v1/device/prompts`. */
export const PromptMeta = Schema.Struct({
  clientId: ClientId,
  kind: Schema.Literals(["page", "lasso"]),
  createdAt: Schema.optional(Schema.String.check(Schema.isMaxLength(40))),
  target: Schema.Struct({
    // Opaque and path-free: the plugin hashes note path + page into this key.
    pageKey: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u)),
    projectKey: Schema.optional(ProjectKey),
    documentId: Schema.optional(Id),
    revision: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    sectionId: Schema.optional(Id),
  }),
  page: Schema.Struct({
    fileKind: Schema.Literals(["NOTE", "DOC"]),
    page: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    width: Schema.optional(Finite),
    height: Schema.optional(Finite),
  }),
  rect: Schema.optional(
    Schema.Struct({
      x: Finite,
      y: Finite,
      width: Finite,
      height: Finite,
    }),
  ),
  text: Schema.optional(Schema.String.check(Schema.isMaxLength(4000))),
});

export type PromptMeta = typeof PromptMeta.Type;

/** One 1404x1872 page in a review PDF, mapped back to its section image rows. */
export const ReviewPageSchema = Schema.Struct({
  page: NonNegInt,
  sectionId: Schema.String,
  sectionTitle: Schema.String,
  sectionPage: NonNegInt,
  sectionPages: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  sourceTop: NonNegInt,
  sourceHeight: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  pageTop: NonNegInt,
});

export type ReviewPage = typeof ReviewPageSchema.Type;

/** A SHA-256 digest as Manual writes and restores it: 64 lowercase hex digits. */
export const SHA256_HEX = /^[0-9a-f]{64}$/u;

/**
 * Body of `POST /v1/device/reviews`: a review of a Manual document (documentId and revision), or of
 * a PDF that is only on the tablet (`source: "local"`, its confirmed `title` and `pageCount`).
 */
export const ReviewCreateRequest = Schema.Struct({
  clientId: ClientId,
  createdAt: Schema.optional(Schema.String.check(Schema.isMaxLength(40))),
  documentId: Schema.optional(Id),
  revision: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  source: Schema.optional(Schema.Literal("local")),
  title: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  /** The tablet's own count of the file's pages. */
  pageCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  fileSha256: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  /** Pages that had ink in this tablet's earlier review of the same revision and have none now. */
  cleared: Schema.optional(
    Schema.Array(Schema.Struct({ page: NonNegInt })).check(Schema.isMaxLength(200)),
  ),
  /** The marked pages; none when the review only says which pages were erased (`cleared`). */
  pages: Schema.Array(
    Schema.Struct({
      page: NonNegInt,
      clientId: ClientId,
    }),
  ).check(Schema.isMaxLength(200)),
  unreadable: Schema.optional(
    Schema.Array(
      Schema.Struct({
        page: NonNegInt,
        reason: UnreadableReason,
      }),
    ).check(Schema.isMaxLength(200)),
  ),
});

export type ReviewCreateRequest = typeof ReviewCreateRequest.Type;

/** `meta` of `POST /v1/device/reviews/{id}/pages/{page}`. */
export const ReviewPageMeta = Schema.Struct({
  clientId: ClientId,
  page: Schema.Struct({
    width: PosFinite,
    height: PosFinite,
  }),
});

export type ReviewPageMeta = typeof ReviewPageMeta.Type;

/** Body of `POST /v1/pair`. */
export const PairRequest = Schema.Struct({
  code: Schema.String,
  deviceName: Schema.String.check(Schema.isMaxLength(80)),
});

/** Paths the device reads and writes, with their parameters. */
export const DeviceRoute = {
  prompt: /^\/v1\/device\/prompts\/([\w-]+)$/u,
  promptImage: /^\/v1\/device\/prompts\/([\w-]+)\/(image|page)$/u,
  session: /^\/v1\/device\/sessions\/([\w-]+)$/u,
  document: /^\/v1\/device\/documents\/([\w-]+)$/u,
  revision: /^\/v1\/device\/documents\/([\w-]+)\/revisions\/(latest|\d+)$/u,
  reviewFile: /^\/v1\/device\/documents\/([\w-]+)\/revisions\/(latest|\d+)\/review$/u,
  reviewPdf: /^\/v1\/device\/documents\/([\w-]+)\/revisions\/(\d+)\/review\.pdf$/u,
  /** The PDF of a pdf document's revision, as the agent uploaded it. */
  originalPdf: /^\/v1\/device\/documents\/([\w-]+)\/revisions\/(\d+)\/original\.pdf$/u,
  reviewFileByHash: /^\/v1\/device\/review-files\/([\w-]+)$/u,
  reviews: /^\/v1\/device\/reviews$/u,
  review: /^\/v1\/device\/reviews\/([\w-]+)$/u,
  reviewPage: /^\/v1\/device\/reviews\/([\w-]+)\/pages\/(\d+)$/u,
  reviewSubmit: /^\/v1\/device\/reviews\/([\w-]+)\/submit$/u,
  sectionPng: /^\/v1\/device\/documents\/([\w-]+)\/revisions\/(\d+)\/sections\/([\w-]+)\.png$/u,
} as const;
