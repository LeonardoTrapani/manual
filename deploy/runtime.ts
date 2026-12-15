// How the container is confined, shared by the stack (alchemy.run.ts) and the local smoke test
// (test/docker.smoke.ts) so both run the same thing. The user (uid 1000) and the health check
// belong to the image (Dockerfile).

/** Only the data volume and /tmp are writable; no capability, no privilege gain. */
export const CONFINEMENT = {
  readOnlyRootFilesystem: true,
  capDrop: ["ALL"],
  noNewPrivileges: true,
  init: true,
  memory: "1g",
  pidsLimit: 256,
} as const;

export const TMP = { path: "/tmp", size: "64m" } as const;

/** Ports of Manual's bridge network are published on loopback even when a publish names no address. */
export const LOOPBACK_BRIDGE = {
  "com.docker.network.bridge.host_binding_ipv4": "127.0.0.1",
} as const;
