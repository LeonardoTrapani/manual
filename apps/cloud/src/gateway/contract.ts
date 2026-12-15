import * as Cloudflare from "@alchemy.run/cloudflare";

/** The public Worker, which also hosts both Durable Object classes. */
export class GatewayWorker extends Cloudflare.Worker<GatewayWorker, {}>()("Gateway") {}
