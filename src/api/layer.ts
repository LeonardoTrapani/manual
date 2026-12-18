// Every service of a running Manual as one layer, portable: no file, socket or native module in
// here. A platform provides the database, the blobs' bytes, the configuration and the Rasterizer;
// see apps/cloud/src/space/host.ts for a Durable Object. The only Node
// built-in left in the graph is node:crypto (src/core/ids.ts and document.ts, with the Buffers it
// returns), which a Worker provides under the `nodejs_compat` flag.

import { Layer } from "effect";

import { Repository } from "../core/store.ts";
import { WorkspaceBackup } from "../files/backup.ts";
import { DocumentExporter } from "../files/export.ts";
import { FileLinks } from "../files/links.ts";
import { FileTools } from "../files/mcp.ts";
import { PdfFiles } from "../files/pdfFiles.ts";
import { ReviewPdf } from "../files/reviewPdf.ts";
import { Inbox } from "../mcp/inbox.ts";
import { InkComposites } from "../mcp/inkComposites.ts";
import { PdfPageReader } from "../mcp/pageReader.ts";
import { McpEndpoint } from "../mcp/server.ts";
import { SetupTools } from "../onboarding/mcp.ts";
import { ManualApi } from "./handler.ts";

export const ServiceLayer = ManualApi.layer.pipe(
  Layer.provideMerge(McpEndpoint.layer),
  Layer.provideMerge(Layer.mergeAll(InkComposites.layer, PdfPageReader.layer)),
  Layer.provideMerge(Layer.mergeAll(FileTools.layer, SetupTools.layer)),
  Layer.provideMerge(FileLinks.layer),
  Layer.provideMerge(
    Layer.mergeAll(DocumentExporter.layer, WorkspaceBackup.layer, ReviewPdf.layer, PdfFiles.layer),
  ),
  Layer.provideMerge(Inbox.layer),
  Layer.provideMerge(Repository.layer),
);
