// What a caller of a removed feature is told, instead of a bare 404.

import { failWith } from "manual/src/api/web.ts";

/** Where the T3 connector (apps/connector) worked a space's queue. */
export const CONNECTOR_PATH = "/v1/connector/";

export const connectorRemoved = (origin: string) =>
  `T3 connector support was removed in 0.1.0-alpha.2. Connect T3 Code as a normal MCP client at ${origin}/mcp.`;

/** 410: the connector is gone for good, so a client that still asks should stop. */
export const refuseConnector = (origin: string) =>
  failWith(410, "connector_removed", connectorRemoved(origin));
