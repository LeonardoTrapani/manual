import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";

import type { SpaceId } from "./spaceId.ts";

/**
 * Every space's images, and the cache of drawn sections. Private: no public URL, no custom domain,
 * no presigned link; only the Durable Objects read it. `protect()` makes Alchemy refuse a plan that
 * would delete it.
 */
export const Images = Cloudflare.R2.Bucket("Images").pipe(Alchemy.RemovalPolicy.protect());

/** Where a space's objects are. A space builds its keys from its own id only. */
export const imagePrefix = (space: SpaceId) => `spaces/${space}/blobs/`;
