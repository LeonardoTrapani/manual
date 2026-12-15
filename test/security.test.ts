import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { toAppError } from "../src/core/errors.ts";
import { locusWireframePng } from "./fixtures/synth.ts";
import { deviceGet, mcp, sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";

const meta = (
  clientId: string,
  target: Record<string, unknown> = { pageKey: "pk_sec", projectKey: "locus" },
) => ({
  clientId,
  kind: "page",
  target,
  page: { fileKind: "NOTE", page: 0 },
});

const pair = (h: Harness, code: string) =>
  fetch(`${h.url}/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName: "x" }),
  });

describe("security and validation", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });

  it("config refuses non-loopback binds", () => {
    assert.throws(() => resolveConfig({ host: "0.0.0.0" }), /loopback/);
    assert.throws(() => resolveConfig({ host: "100.64.0.1" }), /loopback/);
    assert.equal(resolveConfig({ host: "::1" }).host, "::1");
  });

  it("reserves zero for manual dispatch and rejects invalid intervals", () => {
    const config = (intervalMs: number) => resolveConfig({ dispatch: { intervalMs } });

    assert.equal(config(0).dispatchIntervalMs, 0);
    assert.throws(() => config(-1), /intervalMs/u);
    assert.throws(() => config(Infinity), /intervalMs/u);
  });

  it("keeps the original cause for logs without making it public error data", () => {
    const cause = new Error("storage failure");
    const error = toAppError(cause);

    assert.equal(error.cause, cause);
    assert.equal(error.details, undefined);
  });

  it("device API requires a device token; agent tokens are not accepted there", async () => {
    assert.equal((await fetch(`${h.url}/v1/device/projects`)).status, 401);

    const withAgent = await fetch(`${h.url}/v1/device/projects`, {
      headers: { authorization: `Bearer ${h.agentToken}` },
    });

    assert.equal(withAgent.status, 401);

    const bogus = await fetch(`${h.url}/v1/device/projects`, {
      headers: { authorization: "Bearer mnl_dev_nope" },
    });

    assert.equal(bogus.status, 401);
  });

  it("MCP requires an agent token; device tokens are not accepted there", async () => {
    assert.equal((await mcp(h, "tools/list", undefined, h.deviceToken)).status, 401);
    assert.equal((await mcp(h, "tools/list", undefined, "")).status, 401);

    const get = await fetch(`${h.url}/mcp`, {
      headers: { authorization: `Bearer ${h.agentToken}` },
    });

    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST");

    const cross = await fetch(`${h.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${h.agentToken}`,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

    assert.equal(cross.status, 403);
  });

  it("revoked credentials stop working", async () => {
    const { token, id } = h.app.store.createAgentToken("temp");
    assert.equal((await mcp(h, "ping", undefined, token)).status, 200);
    h.app.store.revokeCredential(id);
    assert.equal((await mcp(h, "ping", undefined, token)).status, 401);
  });

  it("pairing codes are single use and expire", async () => {
    const { code } = h.app.store.createPairingCode();
    assert.equal((await pair(h, code.toLowerCase())).status, 201, "case-insensitive");
    assert.equal((await pair(h, code)).status, 401, "single use");
    const { code: old } = h.app.store.createPairingCode();
    h.app.db.run("UPDATE pairing_codes SET expires_at = 0 WHERE used_at IS NULL");
    assert.equal((await pair(h, old)).status, 401, "expired");
  });

  it("a bound page never takes a note for another project (409, nothing stored)", async () => {
    const first = await sendPrompt(
      h,
      meta("c-p1-0001", { pageKey: "pk_p1", projectKey: "locus" }),
      locusWireframePng(),
    );

    assert.equal(first.status, 202);
    const count = () => h.app.db.get<{ n: number }>("SELECT count(*) AS n FROM prompts")!.n;
    const before = count();

    const other = await sendPrompt(
      h,
      meta("c-p1-0002", { pageKey: "pk_p1", projectKey: "atlas" }),
      locusWireframePng(),
    );

    assert.equal(other.status, 409);
    assert.equal(other.body.error.code, "page_project_conflict");
    assert.equal(count(), before);

    const same = await sendPrompt(
      h,
      meta("c-p1-0003", { pageKey: "pk_p1", projectKey: "locus" }),
      locusWireframePng(),
    );

    const none = await sendPrompt(h, meta("c-p1-0004", { pageKey: "pk_p1" }), locusWireframePng());
    assert.deepEqual([same.status, none.status], [202, 202]);
    assert.equal(same.body.prompt.sessionId, first.body.prompt.sessionId);
    assert.equal(none.body.prompt.sessionId, first.body.prompt.sessionId);
  });

  it("a pairing body that is not an object is a 422, not a crash", async () => {
    for (const body of ["null", "[]", '"code"', "7"]) {
      const r = await fetch(`${h.url}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });

      assert.equal(r.status, 422, body);
      assert.equal(
        ((await r.json()) as { error: { code: string } }).error.code,
        "invalid_pairing_request",
      );
    }
  });

  it("repeated pairing failures lock pairing and revoke outstanding codes", async () => {
    const { code } = h.app.store.createPairingCode();
    let last = 0;

    for (let i = 0; i < 12; i++) last = (await pair(h, `ZZZZ-ZZZ${i % 10}`)).status;
    assert.equal(last, 429);
    assert.equal((await pair(h, code)).status, 429);

    const row = h.app.db.get<{ n: number }>(
      "SELECT count(*) AS n FROM pairing_codes WHERE used_at IS NULL",
    )!;

    assert.equal(row.n, 0, "valid code was revoked");
  });

  it("only allowlisted projects can start threads", async () => {
    const r = await sendPrompt(
      h,
      meta("sec-proj-0001", { pageKey: "pk_x", projectKey: "secret" }),
      locusWireframePng(),
    );

    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "project_not_allowed");

    const missing = await sendPrompt(
      h,
      meta("sec-proj-0002", { pageKey: "pk_y" }),
      locusWireframePng(),
    );

    assert.equal(missing.status, 422);
    assert.equal(missing.body.error.code, "project_required");
  });

  it("page keys must be opaque: file paths and shell syntax are rejected", async () => {
    for (const pageKey of ["/storage/emulated/0/Note/a.note", "../../etc", "a;rm -rf", ""]) {
      const r = await sendPrompt(
        h,
        meta(`sec-path-${Buffer.from(pageKey).toString("hex").slice(0, 16).padEnd(8, "0")}`, {
          pageKey,
          projectKey: "locus",
        }),
        locusWireframePng(),
      );

      assert.equal(r.status, 422, pageKey);
    }
  });

  it("uploads must be PNG, within limits, and well-formed", async () => {
    const notPng = await sendPrompt(
      h,
      meta("sec-img-0001"),
      new TextEncoder().encode("GIF89a not a png"),
    );

    assert.equal(notPng.status, 415);
    const big = new Uint8Array(11 * 1024 * 1024);
    big.set(locusWireframePng().subarray(0, 33));
    const tooBig = await sendPrompt(h, meta("sec-img-0002"), big);
    assert.equal(tooBig.status, 413);

    const json = await fetch(`${h.url}/v1/device/prompts`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.deviceToken}`, "content-type": "application/json" },
      body: "{}",
    });

    assert.equal(json.status, 415);
    const badMeta = await sendPrompt(h, { clientId: "short" }, locusWireframePng());
    assert.equal(badMeta.status, 422);
    const badInk = new FormData();
    badInk.set("meta", JSON.stringify(meta("sec-ink-0001")));
    badInk.set("image", new Blob([locusWireframePng()], { type: "image/png" }), "a.png");
    badInk.set("ink", "{not json");

    const r = await fetch(`${h.url}/v1/device/prompts`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.deviceToken}` },
      body: badInk,
    });

    assert.equal(r.status, 400);
  });

  it("unknown documents, sections and tools fail cleanly", async () => {
    const r = await sendPrompt(
      h,
      meta("sec-doc-0001", { pageKey: "pk_d", documentId: "doc_missing" }),
      locusWireframePng(),
    );

    assert.equal(r.status, 404);
    assert.equal((await deviceGet(h, "/v1/device/documents/doc_missing")).status, 404);
    const unknown = await mcp(h, "tools/call", { name: "exec_shell", arguments: { cmd: "id" } });
    assert.equal(unknown.body.error.code, -32602);

    const bad = await tool(h, "manual_publish", {
      sessionId: "ses_missing",
      title: "x",
      sections: [{ title: "a", body: "" }],
    });

    assert.equal(bad.result.isError, true);
    assert.equal(bad.data.error, "not_found");
    const badId = await tool(h, "manual_list", { documentId: "../../etc/passwd" });
    assert.equal(badId.result.isError, true);
  });

  it("agents cannot resolve annotations from another session", async () => {
    const a = await sendPrompt(
      h,
      meta("sec-res-0001", { pageKey: "pk_ra", projectKey: "locus" }),
      locusWireframePng(),
    );

    const b = await sendPrompt(
      h,
      meta("sec-res-0002", { pageKey: "pk_rb", projectKey: "atlas" }),
      locusWireframePng(),
    );

    const r = await tool(h, "manual_publish", {
      sessionId: a.body.prompt.sessionId,
      title: "A",
      sections: [{ title: "s", body: "x" }],
      resolves: [b.body.prompt.id],
    });

    assert.equal(r.result.isError, true);
    assert.equal(r.data.error, "invalid_resolves");
    assert.equal(
      (await tool(h, "manual_list", { sessionId: a.body.prompt.sessionId })).data.documents.length,
      0,
      "rolled back",
    );
  });

  it("T3 receives no device-controlled arguments: fixed tools, the allowlisted project id, Manual's own text", async () => {
    await h.app.dispatcher.runOnce();
    const calls = h.t3.read().calls;
    assert.ok(calls.some((c) => c.tool === "t3_thread_launch"));

    for (const c of calls) {
      assert.ok(
        ["t3_thread_launch", "t3_thread_send", "t3_thread_read", "t3_thread_list"].includes(c.tool),
        c.tool,
      );

      if (c.tool === "t3_thread_launch") {
        assert.deepEqual(Object.keys(c.args).sort(), [
          "clientRequestId",
          "message",
          "projectId",
          "title",
        ]);
        assert.ok(["proj-locus", "proj-atlas"].includes(String(c.args.projectId)));
        assert.match(String(c.args.title), /^Nomad: (Locus|Atlas) \[ses_[A-Za-z0-9_-]+\]$/);
      }

      if (c.tool === "t3_thread_send") assert.equal(c.args.mode, "queue");
      assert.ok(!JSON.stringify(c.args).includes("pk_"), "page keys never reach T3");
    }
  });
});
