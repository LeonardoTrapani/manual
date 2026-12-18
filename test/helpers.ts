import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option } from "effect";
import { appConfig, nodeApp, type App, type AppConfig } from "./fixtures/node/app.ts";

export const PROJECTS = [
  { key: "locus", label: "Locus" },
  { key: "atlas", label: "Atlas" },
];

export interface Harness {
  app: App;
  url: string;
  dir: string;
  deviceToken: string;
  agentToken: string;
  restart: () => Promise<void>;
  close: () => Promise<void>;
}

export const startHarness = async (
  opts: {
    /** The allowlist. */
    projects?: ReadonlyArray<{ key: string; label: string }>;
    /** Optional rasterizer font override (e.g. DejaVu Sans Mono for deterministic proofs). */
    render?: { fontFamily?: string; fontFile?: string };
    /** Fills the data directory, which does not exist yet, before Manual first opens it. */
    seed?: (dataDir: string) => Promise<void>;
    /** Keep the sample document a new workspace starts with. Without it, the workspace has no documents. */
    sample?: boolean;
    /** Another PDF engine, and a shorter budget per manual_read_pages call. */
    readPages?: AppConfig["readPages"];
  } = {},
): Promise<Harness> => {
  const dir = mkdtempSync(join(tmpdir(), "manual-test-"));

  const base = appConfig({
    dataDir: join(dir, "data"),
    projects: opts.projects ?? PROJECTS,
    render: {
      fontFile: Option.fromUndefinedOr(opts.render?.fontFile),
      fontFamily: opts.render?.fontFamily ?? "monospace",
    },
  });

  const config = Option.match(Option.fromUndefinedOr(opts.readPages), {
    onNone: () => base,
    onSome: (readPages): AppConfig => ({ ...base, readPages }),
  });

  // SAFETY: boot() sets app and url, and pairing the tokens, before the harness is returned.
  const h = { dir } as Harness;

  const boot = async () => {
    h.app = await nodeApp(config);
    h.url = (await h.app.listen()).url;
  };

  await opts.seed?.(config.dataDir);
  await boot();

  if (opts.sample !== true) {
    // As if someone removed it: the event log keeps it from coming back on restart.
    h.app.db.transactionSync(() => {
      const sessions = "SELECT id FROM sessions WHERE created_by = 'sample'";
      const documents = `SELECT id FROM documents WHERE session_id IN (${sessions})`;

      h.app.db.sql.exec(`DELETE FROM renders WHERE document_id IN (${documents})`);
      h.app.db.sql.exec(`DELETE FROM revisions WHERE document_id IN (${documents})`);
      h.app.db.sql.exec(`DELETE FROM documents WHERE session_id IN (${sessions})`);
      h.app.db.sql.exec(`DELETE FROM deliveries WHERE session_id IN (${sessions})`);
      h.app.db.sql.exec(`DELETE FROM sessions WHERE created_by = 'sample'`);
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
