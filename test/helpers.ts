import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentHost } from "../src/agentHost.ts";
import { makeApp, type App } from "../src/app.ts";
import { resolveConfig } from "../src/config.ts";

export const FAKE_T3 = fileURLToPath(new URL("./fixtures/fake-t3.mjs", import.meta.url));

export interface FakeT3State {
  nextId: number;
  threads: Record<
    string,
    {
      threadId: string;
      title: string;
      project: string;
      status: string;
      pendingRequestCount: number;
      messages: { role: string; text: string }[];
      archived?: boolean;
      /** A question raised by the agent; `send` answers it (like the real CLI). */
      pendingQuestion?: boolean;
      answers?: string[];
    }
  >;
  calls: { argv: string[]; stdin: string | null }[];
  failNext: string | null;
}

export const makeFakeT3 = (dir: string) => {
  const path = join(dir, "fake-t3-state.json");
  const initial: FakeT3State = { nextId: 0, threads: {}, calls: [], failNext: null };
  writeFileSync(path, JSON.stringify(initial));
  return {
    command: [process.execPath, FAKE_T3, path],
    read: (): FakeT3State => JSON.parse(readFileSync(path, "utf8")),
    write: (fn: (s: FakeT3State) => void) => {
      const s = JSON.parse(readFileSync(path, "utf8")) as FakeT3State;
      fn(s);
      writeFileSync(path, JSON.stringify(s));
    },
  };
};

export const PROJECTS = [
  { key: "locus", label: "Locus", t3Project: "/srv/projects/locus" },
  { key: "atlas", label: "Atlas", t3Project: "/srv/projects/atlas" },
];

export interface Harness {
  app: App;
  url: string;
  dir: string;
  t3: ReturnType<typeof makeFakeT3>;
  deviceToken: string;
  agentToken: string;
  restart: () => Promise<void>;
  close: () => Promise<void>;
}

export const startHarness = async (
  opts: { host?: "t3" | "none"; timeoutMs?: number; hostImpl?: AgentHost } = {},
): Promise<Harness> => {
  const dir = mkdtempSync(join(tmpdir(), "manual-test-"));
  const t3 = makeFakeT3(dir);
  const config = resolveConfig({
    port: 0,
    dataDir: join(dir, "data"),
    projects: PROJECTS,
    agentHost:
      (opts.host ?? "t3") === "t3"
        ? { kind: "t3", command: t3.command, timeoutMs: opts.timeoutMs ?? 10_000 }
        : { kind: "none" },
    dispatch: { intervalMs: 0 },
  });
  const h = { dir, t3 } as Harness;
  const boot = async () => {
    h.app = makeApp(config, opts.hostImpl ? { host: opts.hostImpl } : {});
    h.url = (await h.app.listen()).url;
  };
  await boot();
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
  const r = await fetch(`${h.url}${path}`, { headers: { authorization: `Bearer ${h.deviceToken}` } });
  return { status: r.status, body: (r.headers.get("content-type")?.includes("json") ? await r.json() : new Uint8Array(await r.arrayBuffer())) as any, headers: r.headers };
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
      method.startsWith("notifications/") ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: ++rpcId, method, params },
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
