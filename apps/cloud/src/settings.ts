// What the operator decides about a space. Everything else in it belongs to its devices and agents.

import { Schema } from "effect";
import * as Arr from "effect/Array";
import { ProjectKey } from "manual/src/protocol/device.ts";

const MAX_PROJECTS = 50;

const Label = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(80));

const Project = Schema.Struct({ key: ProjectKey, label: Label });

/** The one project every new self-serve workspace starts with, so nothing needs configuring. */
export const DEFAULT_PROJECTS: ReadonlyArray<typeof Project.Type> = [
  { key: ProjectKey.make("notes"), label: "Notes" },
];

export const defaultSpaceSettings = (label: string): SpaceSettings => ({
  label,
  projects: [...DEFAULT_PROJECTS],
});

const uniqueKeys = Schema.makeFilter(
  (projects: ReadonlyArray<typeof Project.Type>) =>
    Arr.dedupe(Arr.map(projects, (project) => project.key)).length === projects.length,
  { message: "project keys must be unique" },
);

export const SpaceSettings = Schema.Struct({
  label: Label,
  /** The allowlist a blank page or an agent may file a session under. */
  projects: Schema.Array(Project).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_PROJECTS),
    uniqueKeys,
  ),
});

export type SpaceSettings = typeof SpaceSettings.Type;

/** A name the operator gives a credential, to recognize it when revoking. */
export const CredentialName = Schema.Struct({ name: Label });
