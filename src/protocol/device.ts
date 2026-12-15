// The device protocol (docs/PROTOCOL.md) as schemas and limits. The Nomad plugin and any host of
// the service (Node today, a Worker later) share these: an upload valid here is valid everywhere.

import { Schema } from "effect";

const MIB = 1024 * 1024;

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
} as const;

export const ProjectKey = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,39}$/u));

const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u));

const Finite = Schema.Number.check(Schema.isFinite());

/** `meta` of `POST /v1/device/prompts`. */
export const PromptMeta = Schema.Struct({
  clientId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/u)),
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

/** Body of `POST /v1/pair`. */
export const PairRequest = Schema.Struct({
  code: Schema.String,
  deviceName: Schema.String.check(Schema.isMaxLength(80)),
});

/** Paths the device reads, with their parameters. */
export const DeviceRoute = {
  prompt: /^\/v1\/device\/prompts\/([\w-]+)$/u,
  promptImage: /^\/v1\/device\/prompts\/([\w-]+)\/(image|page)$/u,
  session: /^\/v1\/device\/sessions\/([\w-]+)$/u,
  document: /^\/v1\/device\/documents\/([\w-]+)$/u,
  revision: /^\/v1\/device\/documents\/([\w-]+)\/revisions\/(latest|\d+)$/u,
  sectionPng: /^\/v1\/device\/documents\/([\w-]+)\/revisions\/(\d+)\/sections\/([\w-]+)\.png$/u,
} as const;
