// What differs when Manual runs in its container (Dockerfile, alchemy.run.ts): it listens on every
// interface of the container, because a published port never reaches the container's own loopback.
// That is only safe behind Docker's isolation, so the bind is not a setting: config.json still
// accepts loopback addresses only, and the container's command (`manual serve-container`) refuses to
// start anywhere the wider bind would reach a real network.

import { Result, Schema } from "effect";
import * as Arr from "effect/Array";

import type { AppConfig } from "./config.ts";

/** Fixed inside the image; the stack and the Dockerfile mount and publish exactly these. */
export const CONTAINER = {
  port: 8787,
  dataDir: "/data",
  configFile: "/config/config.json",
} as const;

export class ContainerRefusal extends Schema.TaggedError<
  ContainerRefusal,
  { readonly brand: unique symbol }
>()("ContainerRefusal", { message: Schema.String }) {}

const refuse = (message: string) => Result.fail(ContainerRefusal.make({ message }));

/** `config` as the container serves it, or why it cannot: the port and the volume are fixed. */
export const containerConfig = (config: AppConfig): Result.Result<AppConfig, ContainerRefusal> => {
  if (config.port !== CONTAINER.port)
    return refuse(`Invalid container config: port must be ${CONTAINER.port}, the published port`);

  if (config.dataDir !== CONTAINER.dataDir)
    return refuse(
      `Invalid container config: dataDir must be ${CONTAINER.dataDir}, the mounted volume; anything written elsewhere is lost on the next update`,
    );

  return Result.succeed({ ...config, host: "0.0.0.0" });
};

/** The network as the process sees it. */
export interface NetworkView {
  /** Docker marks every container's root with a file. */
  readonly dockerMarker: boolean;
  /** Docker's default bridge is visible: this is the machine's network namespace. */
  readonly dockerBridge: boolean;
  /** IPv4 addresses that are not loopback. */
  readonly addresses: ReadonlyArray<string>;
}

const PRIVATE_IPV4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u;

/** Succeeds only in a container with its own network: not on a Mac, nor with `--network host`. */
export const requireIsolation = (view: NetworkView): Result.Result<void, ContainerRefusal> => {
  if (!view.dockerMarker)
    return refuse("serve-container only runs in Manual's container; use `manual serve` here");

  if (view.dockerBridge || !Arr.every(view.addresses, (address) => PRIVATE_IPV4.test(address)))
    return refuse(
      "serve-container would listen on this machine's own network: run the container on its own bridge network, not with --network host",
    );

  return Result.void;
};
