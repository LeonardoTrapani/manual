// The configuration the core runs on, whatever the platform. The platform reads and validates its
// own (the Node CLI reads `config.json` in src/config.ts) and passes on only this: the core never
// sees a file path, an endpoint or where a host's credentials are.

import { Context, type Option } from "effect";

export interface ProjectConfig {
  /** Opaque key the device and agents send. Never a path. */
  readonly key: string;
  readonly label: string;
  /**
   * The agent host's own id of the project whose threads a note wakes. None: no host wakes it, so
   * its notes wait for `manual_annotations`. Without a host (`NoHost`) it is never used.
   */
  readonly hostProject: Option.Option<string>;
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
