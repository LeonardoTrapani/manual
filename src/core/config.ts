// The configuration the core runs on, whatever the platform. The platform reads and validates its
// own and passes on only this: the core never sees a file path or a credential.

import { Context, type Option } from "effect";

export interface ProjectConfig {
  /** Opaque key the device and agents send. Never a path. */
  readonly key: string;
  readonly label: string;
}

export interface ServiceConfig {
  /** The origin clients reach the service at, when it is not only loopback. */
  readonly publicBaseUrl: Option.Option<string>;
  readonly projects: ReadonlyArray<ProjectConfig>;
}

/** The validated configuration of the running service. */
export class ManualConfig extends Context.Service<ManualConfig, ServiceConfig>()(
  "manual/core/config/ManualConfig",
) {}
