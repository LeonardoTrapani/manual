import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentHost } from "../src/t3/host.ts";
import { makeApp, type App } from "../src/app.ts";
import { resolveConfig } from "../src/config.ts";
import { loginT3 } from "../src/t3/auth.ts";
import {
  DEFAULT_PROJECTS,
  startFakeT3,
  type FakeT3,
  type FakeT3Options,
} from "./fixtures/fakeT3Mcp.ts";

export type { FakeT3State } from "./fixtures/fakeT3Mcp.ts";

export const PROJECTS = [
  { key: "locus", label: "Locus", t3Project: DEFAULT_PROJECTS[0]!.id },
  { key: "atlas", label: "Atlas", t3Project: DEFAULT_PROJECTS[1]!.id },
];

export interface Harness {
  app: App;
  url: string;
  dir: string;
  /** The local T3 MCP test server (OAuth + tools), shared across restarts. */
  t3: FakeT3;
  deviceToken: string;
  agentToken: string;
  /** Runs `manual t3-login` against the test server, the test acting as the user's browser. */
  login: () => Promise<Awaited<ReturnType<typeof loginT3>>>;
  restart: () => Promise<void>;
  close: () => Promise<void>;
}

export const startHarness = async (
  opts: {
    host?: "t3" | "none";
    timeoutMs?: number;
    hostImpl?: AgentHost;
    t3?: Partial<FakeT3Options>;
    login?: boolean;
    /** The allowlist; a project without `t3Project` is read by polling only. */
    projects?: ReadonlyArray<{ key: string; label: string; t3Project?: string }>;
    /** Optional rasterizer font override (e.g. DejaVu Sans Mono for deterministic proofs). */
    render?: { fontFamily?: string; fontFile?: string };
    /** Fills the data directory, which does not exist yet, before Manual first opens it. */
    seed?: (dataDir: string) => Promise<void>;
    /** Keep the sample document a new workspace starts with. Without it, the workspace has no documents. */
    sample?: boolean;
  } = {},
): Promise<Harness> => {
  const dir = mkdtempSync(join(tmpdir(), "manual-test-"));
  const t3 = await startFakeT3(opts.t3);

  const baseConfig = {
    port: 0,
    dataDir: join(dir, "data"),
    projects: opts.projects ?? PROJECTS,
    agentHost:
      (opts.host ?? "t3") === "t3"
        ? { kind: "t3" as const, url: t3.url, timeoutMs: opts.timeoutMs ?? 10_000 }
        : { kind: "none" as const },
    dispatch: { intervalMs: 0 },
  };

  const config = resolveConfig(
    opts.render === undefined ? baseConfig : { ...baseConfig, render: opts.render },
  );

  const h = { dir, t3 } as Harness;
  h.login = () => {
    if (config.agentHost.kind !== "t3") throw new Error("no T3 host configured");

    return loginT3({
      endpoint: config.agentHost.url,
      file: config.agentHost.credentialsFile,
      timeoutMs: 10_000,
      onAuthorizationUrl: async (url) => void (await t3.browse(url)),
    });
  };

  if (config.agentHost.kind === "t3" && opts.login !== false) await h.login();

  const boot = async () => {
    h.app = makeApp(config, opts.hostImpl ? { host: opts.hostImpl } : {});
    h.url = (await h.app.listen()).url;
  };

  await opts.seed?.(config.dataDir);
  await boot();

  if (opts.sample !== true) {
    // As if someone removed it: the event log keeps it from coming back on restart.
    h.app.db.tx(() => {
      const sessions = "SELECT id FROM sessions WHERE created_by = 'sample'";
      const documents = `SELECT id FROM documents WHERE session_id IN (${sessions})`;

      h.app.db.run(`DELETE FROM renders WHERE document_id IN (${documents})`);
      h.app.db.run(`DELETE FROM revisions WHERE document_id IN (${documents})`);
      h.app.db.run(`DELETE FROM documents WHERE session_id IN (${sessions})`);
      h.app.db.run(`DELETE FROM deliveries WHERE session_id IN (${sessions})`);
      h.app.db.run(`DELETE FROM sessions WHERE created_by = 'sample'`);
    });
  }

  const { code } = h.app.store.createPairingCode();

  const paired = await fetch(`${h.url}/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName: "Nomad test" }),
  }).then((r) => r.json() as Promise<{ token: string }>);

  h.deviceToken = paired.token;
  h.agentToken = h.app.store.createAgentToken("test-agent").token;
  h.restart = async () => {
    await h.app.close();
    await boot();
  };

  h.close = async () => {
    await h.app.close();
    await t3.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return h;
};

export const deviceGet = async (h: Harness, path: string) => {
  const r = await fetch(`${h.url}${path}`, {
    headers: { authorization: `Bearer ${h.deviceToken}` },
  });

  return {
    status: r.status,
    body: (r.headers.get("content-type")?.includes("json")
      ? await r.json()
      : new Uint8Array(await r.arrayBuffer())) as any,
    headers: r.headers,
  };
};

export const sendPrompt = async (
  h: Harness,
  meta: Record<string, unknown>,
  image: Uint8Array,
  extra: { page?: Uint8Array; ink?: unknown; token?: string } = {},
) => {
  const form = new FormData();
  form.set("meta", JSON.stringify(meta));
  form.set("image", new Blob([image], { type: "image/png" }), "lasso.png");

  if (extra.page) form.set("page", new Blob([extra.page], { type: "image/png" }), "page.png");

  if (extra.ink !== undefined) form.set("ink", JSON.stringify(extra.ink));

  const r = await fetch(`${h.url}/v1/device/prompts`, {
    method: "POST",
    headers: { authorization: `Bearer ${extra.token ?? h.deviceToken}` },
    body: form,
  });

  return { status: r.status, body: (await r.json()) as any };
};

let rpcId = 0;

export const mcp = async (h: Harness, method: string, params?: unknown, token = h.agentToken) => {
  const r = await fetch(`${h.url}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(
      method.startsWith("notifications/")
        ? { jsonrpc: "2.0", method, params }
        : { jsonrpc: "2.0", id: ++rpcId, method, params },
    ),
  });

  return { status: r.status, body: r.status === 202 ? null : ((await r.json()) as any) };
};

/** Calls an MCP tool and returns { result, data } where data is the parsed first text block. */
export const tool = async (h: Harness, name: string, args: Record<string, unknown>) => {
  const r = await mcp(h, "tools/call", { name, arguments: args });

  if (r.body.error) throw new Error(`rpc error ${JSON.stringify(r.body.error)}`);
  const result = r.body.result;

  return { result, data: JSON.parse(result.content[0].text) };
};
