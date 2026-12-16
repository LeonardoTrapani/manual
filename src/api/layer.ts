// Every service of a running Manual as one layer, portable: no file, socket, native module or host
// in here. A platform provides the database, the blobs' bytes, the configuration, the dispatch settings, the host
// ports (ThreadWaker, ThreadBinder) and the Rasterizer; see src/app.ts for Node. The only Node
// built-in left in the graph is node:crypto (src/core/ids.ts and document.ts, with the Buffers it
// returns), which a Worker provides under the `nodejs_compat` flag.

import { Layer } from "effect";

import { Dispatcher } from "../core/dispatcher.ts";
import { Repository } from "../core/store.ts";
import { WorkspaceBackup } from "../files/backup.ts";
import { DocumentExporter } from "../files/export.ts";
import { FileLinks } from "../files/links.ts";
import { FileTools } from "../files/mcp.ts";
import { ReviewPdf } from "../files/reviewPdf.ts";
import { Inbox } from "../mcp/inbox.ts";
import { McpEndpoint } from "../mcp/server.ts";
import { SetupTools } from "../onboarding/mcp.ts";
import { ManualApi } from "./handler.ts";

export const ServiceLayer = ManualApi.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(Dispatcher.layer, McpEndpoint.layer)),
  Layer.provideMerge(Layer.mergeAll(FileTools.layer, SetupTools.layer)),
  Layer.provideMerge(FileLinks.layer),
  Layer.provideMerge(
    Layer.mergeAll(DocumentExporter.layer, WorkspaceBackup.layer, ReviewPdf.layer),
  ),
  Layer.provideMerge(Inbox.layer),
  Layer.provideMerge(Repository.layer),
);
