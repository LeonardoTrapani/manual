import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Effect, Result } from "effect";
import {
  checkT3,
  contractProblems,
  failureOf,
  findThreadsByTitle,
  makeT3Host,
  statusFromThreadDetail,
  type AgentHost,
} from "../src/agentHost.ts";
import { resolveConfig, type AgentHostConfig } from "../src/config.ts";
import { loadT3Credential, loginT3 } from "../src/t3Auth.ts";
import { startFakeT3, type FakeT3 } from "./fixtures/fakeT3Mcp.ts";

type T3Config = Extract<AgentHostConfig, { kind: "t3" }>;

const fail = async <A>(e: Effect.Effect<A, any>) => {
  const r = await Effect.runPromise(Effect.result(e));
  assert.ok(Result.isFailure(r), "expected a failure");

  return r.failure as { code: string; ambiguous: boolean; message: string; detail?: string };
};

const ok = <A>(e: Effect.Effect<A, any>) => Effect.runPromise(e);

const toolCalls = (t3: FakeT3, tool: string) => t3.read().calls.filter((c) => c.tool === tool);

describe("T3 MCP sign-in (OAuth, `manual t3-login`)", () => {
  let t3: FakeT3;
  let dir: string;
  before(async () => {
    t3 = await startFakeT3();
    dir = mkdtempSync(join(tmpdir(), "manual-t3auth-"));
  });
  after(async () => {
    await t3.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("registers, authorizes with PKCE + state on a loopback callback, and saves a 0600 file bound to the endpoint", async () => {
    const file = join(dir, "a", "t3-oauth.json");
    let shown: URL | null = null;
    let callback = "";

    const r = await loginT3({
      endpoint: t3.url,
      file,
      timeoutMs: 5_000,
      onAuthorizationUrl: async (url, cb) => {
        shown = url;
        callback = cb;
        await t3.browse(url);
      },
    });

    assert.deepEqual(r.scopes, ["orchestration:read", "orchestration:operate"]);
    assert.equal(r.canWrite, true);
    const q = shown!.searchParams;
    assert.equal(shown!.origin, t3.origin);
    assert.equal(q.get("response_type"), "code");
    assert.equal(q.get("code_challenge_method"), "S256");
    assert.match(q.get("code_challenge")!, /^[A-Za-z0-9_-]{43}$/);
    assert.ok((q.get("state") ?? "").length >= 43, "a fresh, unguessable state");
    assert.equal(q.get("resource"), t3.url);
    assert.match(callback, /^http:\/\/127\.0\.0\.1:\d+\/callback\/[0-9a-f]{16}$/, "loopback only");
    assert.equal(q.get("redirect_uri"), callback);
    assert.equal(t3.oauth.registrations, 1, "dynamic client registration");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "a")).mode & 0o777, 0o700);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.endpoint, t3.url);
    const cred = await loadT3Credential(t3.url, file);
    assert.match(cred.namespace, /^t3:[0-9a-f]{32}$/);
    await assert.rejects(
      loadT3Credential(`${t3.origin}/other-mcp`, file),
      /is for .*run `manual t3-login`/,
      "bound to the endpoint",
    );
  });

  it("ignores a callback with the wrong state (CSRF) and completes with the right one", async () => {
    const file = join(dir, "csrf.json");

    const r = await loginT3({
      endpoint: t3.url,
      file,
      timeoutMs: 5_000,
      onAuthorizationUrl: async (url, cb) => {
        const forged = await fetch(`${cb}?code=attacker&state=forged`);
        assert.equal(forged.status, 400);

        const wrongPath = await fetch(
          `${cb.replace(/\/callback\/.*/, "/callback/0000")}?code=x&state=${url.searchParams.get("state")}`,
        );

        assert.equal(wrongPath.status, 404);
        const page = await t3.browse(url);
        assert.equal(page.status, 200);
      },
    });

    assert.equal(r.canWrite, true);
  });

  it("a refused approval, a mismatched issuer and a timeout fail without writing credentials", async () => {
    t3.options.approval = "deny";
    const denied = join(dir, "denied.json");
    await assert.rejects(
      loginT3({
        endpoint: t3.url,
        file: denied,
        timeoutMs: 5_000,
        onAuthorizationUrl: async (url) => void (await t3.browse(url)),
      }),
      /refused the sign-in: access_denied/,
    );
    t3.options.approval = "full-access";
    const issuerChecked = join(dir, "iss.json");
    await loginT3({
      endpoint: t3.url,
      file: issuerChecked,
      timeoutMs: 5_000,
      onAuthorizationUrl: async (url) => {
        const r = await fetch(url, { redirect: "manual" });
        const location = r.headers.get("location")!;
        const forged = new URL(location);
        forged.searchParams.set("iss", "https://evil.example");
        assert.equal(
          (await fetch(forged)).status,
          400,
          "RFC 9207: a response from another issuer is rejected",
        );
        assert.equal((await fetch(location)).status, 200);
      },
    });
    await assert.rejects(
      loginT3({ endpoint: t3.url, file: denied, timeoutMs: 200, onAuthorizationUrl: () => {} }),
      /No sign-in arrived within/,
    );
    assert.throws(() => statSync(denied));
  });

  it("refuses a credential file other users can read", async () => {
    const file = join(dir, "open.json");
    await loginT3({
      endpoint: t3.url,
      file,
      timeoutMs: 5_000,
      onAuthorizationUrl: async (url) => void (await t3.browse(url)),
    });
    chmodSync(file, 0o644);
    await assert.rejects(loadT3Credential(t3.url, file), /readable by other users/);
  });

  it("expiry: T3 issues no refresh token, so an expired sign-in holds until the next login", async () => {
    const file = join(dir, "exp.json");
    await loginT3({
      endpoint: t3.url,
      file,
      timeoutMs: 5_000,
      onAuthorizationUrl: async (url) => void (await t3.browse(url)),
    });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...saved, expiresAt: Date.now() - 1 }), { mode: 0o600 });
    await assert.rejects(loadT3Credential(t3.url, file), /expired: run `manual t3-login`/);
  });

  it("token refresh through the SDK when a server does issue refresh tokens (not T3's default)", async () => {
    t3.options.issueRefreshTokens = true;

    try {
      const file = join(dir, "refresh.json");
      await loginT3({
        endpoint: t3.url,
        file,
        timeoutMs: 5_000,
        onAuthorizationUrl: async (url) => void (await t3.browse(url)),
      });
      const first = await loadT3Credential(t3.url, file);
      const saved = JSON.parse(readFileSync(file, "utf8"));
      assert.ok(saved.tokens.refresh_token);
      writeFileSync(file, JSON.stringify({ ...saved, expiresAt: Date.now() - 1 }), { mode: 0o600 });
      const refreshed = await loadT3Credential(t3.url, file);
      assert.equal(t3.oauth.refreshes, 1);
      assert.notEqual(
        refreshed.namespace,
        first.namespace,
        "a new token is a new receipt namespace",
      );
      assert.equal(statSync(file).mode & 0o777, 0o600);
    } finally {
      t3.options.issueRefreshTokens = false;
    }
  });
});

describe("T3 MCP adapter (t3_thread_launch / send / read / list over streamable HTTP)", () => {
  let t3: FakeT3;
  let dir: string;
  let config: T3Config;
  let host: AgentHost;

  const login = () =>
    loginT3({
      endpoint: config.url,
      file: config.credentialsFile,
      timeoutMs: 5_000,
      onAuthorizationUrl: async (url) => void (await t3.browse(url)),
    });

  before(async () => {
    t3 = await startFakeT3();
    dir = mkdtempSync(join(tmpdir(), "manual-t3mcp-"));
    config = resolveConfig({
      dataDir: dir,
      agentHost: { kind: "t3", url: t3.url, timeoutMs: 5_000 },
    }).agentHost as T3Config;
    host = makeT3Host(config);
  });
  after(async () => {
    await t3.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("without a sign-in: every call fails as host_auth_required, nothing reaches T3", async () => {
    const e = await fail(host.namespace());
    assert.deepEqual([e.code, e.ambiguous], ["host_auth_required", false]);
    assert.equal(t3.read().calls.length, 0);
    await login();
  });

  it("start: t3_thread_launch with the allowlisted projectId and a stable clientRequestId", async () => {
    const ns = await ok(host.namespace());

    const r = await ok(
      host.start({
        project: "proj-locus",
        title: "Nomad: Locus [ses_1]",
        message: "hello\nmanual-delivery: dlv_1",
        requestKey: "manual:dlv_1",
        namespace: ns,
      }),
    );

    assert.equal(r.threadId, "thread-1");
    const [call] = toolCalls(t3, "t3_thread_launch");
    assert.deepEqual(call!.args, {
      projectId: "proj-locus",
      title: "Nomad: Locus [ses_1]",
      message: "hello\nmanual-delivery: dlv_1",
      clientRequestId: "manual:dlv_1",
    });

    // Same key, same sign-in: T3 answers from its receipt, no second thread.
    const again = await ok(
      host.start({
        project: "proj-locus",
        title: "Nomad: Locus [ses_1]",
        message: "hello\nmanual-delivery: dlv_1",
        requestKey: "manual:dlv_1",
        namespace: ns,
      }),
    );

    assert.equal(again.threadId, "thread-1");
    assert.equal(Object.keys(t3.read().threads).length, 1);
  });

  it("send: mode queue with clientRequestId; a retry under the same sign-in is not a second message", async () => {
    const ns = await ok(host.namespace());
    t3.write((s) => (s.threads["thread-1"]!.status = "completed"));
    await ok(
      host.send({
        threadId: "thread-1",
        message: "again",
        requestKey: "manual:dlv_2",
        namespace: ns,
      }),
    );
    await ok(
      host.send({
        threadId: "thread-1",
        message: "again",
        requestKey: "manual:dlv_2",
        namespace: ns,
      }),
    );
    const sends = toolCalls(t3, "t3_thread_send");
    assert.equal(sends.length, 2);

    for (const c of sends)
      assert.deepEqual(c.args, {
        threadId: "thread-1",
        message: "again",
        mode: "queue",
        clientRequestId: "manual:dlv_2",
      });
    assert.equal(
      t3.read().threads["thread-1"]!.messages.filter((m) => m.text === "again").length,
      1,
    );
  });

  it("a write is only made under the namespace the caller recorded", async () => {
    const e = await fail(
      host.send({
        threadId: "thread-1",
        message: "x",
        requestKey: "manual:dlv_3",
        namespace: "t3:stale",
      }),
    );

    assert.deepEqual([e.code, e.ambiguous], ["host_auth_required", false]);
    assert.equal(toolCalls(t3, "t3_thread_send").length, 2, "nothing sent");
  });

  it("status: t3_thread_read detail, project, readOnly and pending requests", async () => {
    t3.write((s) => (s.threads["thread-1"]!.status = "running"));
    const s = await ok(host.status("thread-1"));
    assert.deepEqual(
      [s.state, s.projectId, s.readOnly, s.archived],
      ["busy", "proj-locus", false, false],
    );
    assert.ok(s.fingerprint && JSON.parse(s.fingerprint).itemCount === 2);
    const read = toolCalls(t3, "t3_thread_read").at(-1)!;
    assert.deepEqual(read.args, {
      threadId: "thread-1",
      view: "messages",
      maxCharsPerItem: 20000,
      limit: 1,
    });
    t3.write((s) => {
      s.threads["thread-1"]!.status = "completed";
      s.threads["thread-1"]!.pendingRequestCount = 1;
    });
    assert.equal(
      (await ok(host.status("thread-1"))).state,
      "needs_input",
      "a pending approval counts",
    );
    t3.write((s) => (s.threads["thread-1"]!.pendingRequestCount = 0));
  });

  it("threadContains pages back through t3_thread_read (beforePosition = earlierPosition)", async () => {
    t3.write((s) => {
      const t = s.threads["thread-1"]!;
      t.messages.unshift({ role: "user", text: "manual-delivery: dlv_old" });

      for (let i = 0; i < 230; i++) t.messages.push({ role: "assistant", text: `filler ${i}` });
    });
    const before = toolCalls(t3, "t3_thread_read").length;
    assert.equal(await ok(host.threadContains("thread-1", "manual-delivery: dlv_old")), true);
    const pages = toolCalls(t3, "t3_thread_read").slice(before);
    assert.equal(pages.length, 3, "three pages of 100");
    assert.equal(pages[0]!.args.beforePosition, undefined);
    assert.equal(pages[1]!.args.beforePosition, 133);
    assert.equal(await ok(host.threadContains("thread-1", "manual-delivery: dlv_never")), false);
  });

  it("findThreads pages through t3_thread_list (titleContains, cursor) and checks every projectId", async () => {
    t3.write((s) => {
      for (let i = 0; i < 205; i++) {
        s.threads[`bulk-${i}`] = {
          threadId: `bulk-${i}`,
          title: `Chat ${i}${i === 204 ? " [ses_far]" : ""}`,
          project: "proj-locus",
          status: "completed",
          pendingRequestCount: 0,
          messages: [],
        };
      }
    });
    const before = toolCalls(t3, "t3_thread_list").length;
    assert.deepEqual(
      await ok(findThreadsByTitle(host, "proj-locus", "Chat")).then((l) => l.length),
      205,
    );
    assert.equal(toolCalls(t3, "t3_thread_list").length - before, 3);
    assert.deepEqual(await ok(findThreadsByTitle(host, "proj-locus", "[ses_far]")), ["bulk-204"]);
    assert.deepEqual(await ok(findThreadsByTitle(host, "proj-atlas", "[ses_far]")), []);
    const last = toolCalls(t3, "t3_thread_list").at(-1)!;
    assert.deepEqual(last.args, {
      projectId: "proj-atlas",
      titleContains: "[ses_far]",
      limit: 100,
    });
  });

  it("getThread: exact id in the configured project only", async () => {
    assert.deepEqual(await ok(host.getThread("proj-locus", "thread-1")), {
      threadId: "thread-1",
      title: "Nomad: Locus [ses_1]",
      archived: false,
      readOnly: false,
    });
    assert.equal(await ok(host.getThread("proj-atlas", "thread-1")), null, "other project");
    assert.equal(await ok(host.getThread("proj-locus", "thread-404")), null, "unknown thread");
  });

  it("contract: a hidden tool or a send without queue mode holds as host_unsupported, nothing sent", async () => {
    const ns = await ok(host.namespace());
    const sends = toolCalls(t3, "t3_thread_send").length;
    t3.options.dropQueueMode = true;

    let e = await fail(
      host.send({ threadId: "thread-1", message: "x", requestKey: "manual:dlv_4", namespace: ns }),
    );

    assert.deepEqual([e.code, e.ambiguous], ["host_unsupported", false]);
    assert.match(e.detail!, /no mode "queue"/);
    t3.options.dropQueueMode = false;
    t3.options.hiddenTools = ["t3_thread_launch"];
    e = await fail(
      host.start({
        project: "proj-locus",
        title: "t",
        message: "m",
        requestKey: "manual:dlv_5",
        namespace: ns,
      }),
    );
    assert.deepEqual([e.code, e.ambiguous], ["host_unsupported", false]);
    assert.match(e.detail!, /t3_thread_launch is not visible/);
    t3.options.hiddenTools = [];
    assert.equal(toolCalls(t3, "t3_thread_send").length, sends);
    assert.deepEqual(contractProblems([], ["t3_thread_read"]), [
      "t3_thread_read is not visible to this client",
    ]);
  });

  it("read-only approval: writes are refused before any call; reads still work", async () => {
    t3.options.approval = "read-only";
    const r = await login();
    t3.options.approval = "full-access";
    assert.equal(r.canWrite, false);
    const ns = await ok(host.namespace());
    const before = t3.read().calls.length;

    const e = await fail(
      host.send({ threadId: "thread-1", message: "x", requestKey: "manual:dlv_6", namespace: ns }),
    );

    assert.deepEqual([e.code, e.ambiguous], ["host_permission_denied", false]);
    assert.equal(t3.read().calls.length, before, "no tools/call at all");
    assert.equal((await ok(host.status("thread-1"))).projectId, "proj-locus");
    // A server-side refusal (scopes not stated, capability_denied) maps the same way.
    t3.write((s) => (s.failNext = "denied"));
    await login();
    const ns2 = await ok(host.namespace());

    const e2 = await fail(
      host.send({ threadId: "thread-1", message: "x", requestKey: "manual:dlv_6", namespace: ns2 }),
    );

    assert.deepEqual([e2.code, e2.ambiguous], ["host_permission_denied", false]);
  });

  it("a thread above the approved ceiling: runtime_mode_escalation_denied is a definite host_permission_denied", async () => {
    t3.options.approval = "approval-required"; // Supervised
    await login();
    t3.options.approval = "full-access";
    const ns = await ok(host.namespace());
    t3.write((s) => {
      s.threads["thread-1"]!.status = "completed";
      s.threads["thread-1"]!.runtimeMode = "full-access";
    });
    const before = t3.read().threads["thread-1"]!.messages.length;

    const e = await fail(
      host.send({
        threadId: "thread-1",
        message: "x",
        requestKey: "manual:dlv_esc",
        namespace: ns,
      }),
    );

    assert.deepEqual([e.code, e.ambiguous], ["host_permission_denied", false]);
    assert.ok(!e.message.includes("approval-required/default"), "T3's text stays in the detail");
    assert.equal(t3.read().threads["thread-1"]!.messages.length, before);
    // A thread at or below the ceiling still gets the message.
    t3.write((s) => (s.threads["thread-1"]!.runtimeMode = "approval-required"));
    await ok(
      host.send({
        threadId: "thread-1",
        message: "x",
        requestKey: "manual:dlv_esc",
        namespace: ns,
      }),
    );
    await login();
  });

  it("declared failures arrive as JSON text without structuredContent; pre-dispatch codes are definite, orchestration_error is not", async () => {
    const ns = await ok(host.namespace());

    for (const code of [
      "model_unavailable",
      "provider_unavailable",
      "target_required",
      "parent_not_active",
      "thread_credential_required",
      "invalid_request",
    ]) {
      t3.write((s) => (s.failNext = `code:${code}`));

      const e = await fail(
        host.start({
          project: "proj-locus",
          title: "t",
          message: "m",
          requestKey: `manual:dlv_${code}`,
          namespace: ns,
        }),
      );

      assert.deepEqual([code, e.code, e.ambiguous], [code, "host_failed", false]);
    }

    for (const code of ["runtime_mode_escalation_denied", "interaction_mode_escalation_denied"]) {
      t3.write((s) => (s.failNext = `code:${code}`));

      const e = await fail(
        host.start({
          project: "proj-locus",
          title: "t",
          message: "m",
          requestKey: `manual:dlv_${code}`,
          namespace: ns,
        }),
      );

      assert.deepEqual([code, e.code, e.ambiguous], [code, "host_permission_denied", false]);
    }

    t3.write((s) => (s.failNext = "code:orchestration_error"));

    const e = await fail(
      host.start({
        project: "proj-locus",
        title: "t",
        message: "m",
        requestKey: "manual:dlv_oe",
        namespace: ns,
      }),
    );

    assert.deepEqual([e.code, e.ambiguous], ["host_failed", true]);
    // Both encodings, and a failure raised as a bare message.
    const text = (t: string) => ({ isError: true, content: [{ type: "text", text: t }] });
    assert.equal(
      failureOf(
        text(
          JSON.stringify({
            _tag: "OrchestratorMcpFailure",
            code: "model_unavailable",
            message: "m",
          }),
        ),
      ).code,
      "model_unavailable",
    );
    assert.equal(
      failureOf({ ...text("m"), structuredContent: { code: "thread_not_found" } }).code,
      "thread_not_found",
    );
    assert.equal(
      failureOf(
        text(
          'Thread "t" runs in full-access/default, above this caller\'s approval-required/default limit.',
        ),
      ).code,
      "runtime_mode_escalation_denied",
    );
    assert.equal(
      failureOf(text("Child runtime mode full-access is broader than parent mode auto.")).code,
      "runtime_mode_escalation_denied",
    );
    assert.equal(failureOf(text("something else")).code, null);
  });

  it("a wedged T3 that never answers the session DELETE does not stall the call", async () => {
    t3.options.hangDelete = true;

    try {
      const quick = makeT3Host({ ...config, timeoutMs: 300 });
      const t0 = Date.now();
      // Bound the call itself: a stalled call fails here instead of hanging the run.
      const stalled = AbortSignal.timeout(3_000);
      const status = await Promise.race([
        ok(quick.status("thread-1")),
        once(stalled, "abort").then(() => assert.fail("the call stalled for 3 s")),
      ]);
      assert.equal(status.projectId, "proj-locus");
      assert.ok(Date.now() - t0 < 3_000, `closed within the bound (${Date.now() - t0} ms)`);
    } finally {
      t3.options.hangDelete = false;
    }
  });

  it("revoked sign-in (401) is host_auth_required and not ambiguous", async () => {
    t3.revokeAll();
    const ns = await ok(host.namespace());

    const e = await fail(
      host.send({ threadId: "thread-1", message: "x", requestKey: "manual:dlv_7", namespace: ns }),
    );

    assert.deepEqual([e.code, e.ambiguous], ["host_auth_required", false]);
    await login();
    const ns2 = await ok(host.namespace());
    t3.write((s) => (s.failNext = "unauthorized"));

    const e2 = await fail(
      host.send({ threadId: "thread-1", message: "x", requestKey: "manual:dlv_7", namespace: ns2 }),
    );

    assert.deepEqual([e2.code, e2.ambiguous], ["host_auth_required", false]);
  });

  it("errors: unreachable is definite; a lost reply or orchestration error after sending is ambiguous", async () => {
    const ns = await ok(host.namespace());
    const down = makeT3Host({ ...config, url: "http://127.0.0.1:9/mcp" });
    const e0 = await fail(down.status("thread-1"));
    assert.equal(e0.code, "host_auth_required", "credentials are bound to the configured endpoint");

    t3.write((s) => (s.failNext = "error"));

    const e1 = await fail(
      host.send({ threadId: "thread-1", message: "x", requestKey: "manual:dlv_8", namespace: ns }),
    );

    assert.deepEqual([e1.code, e1.ambiguous], ["host_failed", true]);
    assert.ok(!e1.message.includes("synthetic"), "host text stays out of the safe message");

    t3.write((s) => (s.failNext = "garbage"));
    const e2 = await fail(findThreadsByTitle(host, "proj-locus", "x"));
    assert.deepEqual([e2.code, e2.ambiguous], ["host_invalid_output", false]);

    const quick = makeT3Host({ ...config, timeoutMs: 300 });
    t3.write((s) => (s.failNext = "hang"));

    const e3 = await fail(
      quick.send({ threadId: "thread-1", message: "x", requestKey: "manual:dlv_9", namespace: ns }),
    );

    assert.deepEqual([e3.code, e3.ambiguous], ["host_timeout", true]);
  });

  it("T3 not running: host_unavailable, never ambiguous (nothing was sent)", async () => {
    const gone = await startFakeT3();
    const gdir = mkdtempSync(join(tmpdir(), "manual-t3gone-"));

    try {
      const c = resolveConfig({
        dataDir: gdir,
        agentHost: { kind: "t3", url: gone.url, timeoutMs: 2_000 },
      }).agentHost as T3Config;

      await loginT3({
        endpoint: c.url,
        file: c.credentialsFile,
        timeoutMs: 5_000,
        onAuthorizationUrl: async (url) => void (await gone.browse(url)),
      });
      await gone.close();
      const h2 = makeT3Host(c);
      const ns = await ok(h2.namespace());

      const e = await fail(
        h2.send({ threadId: "thread-1", message: "x", requestKey: "manual:dlv_x", namespace: ns }),
      );

      assert.deepEqual([e.code, e.ambiguous], ["host_unavailable", false]);
    } finally {
      rmSync(gdir, { recursive: true, force: true });
    }
  });

  it("a dropped socket (ECONNRESET, UND_ERR_SOCKET) is host_unavailable: definite before the tool call, ambiguous once the write went out", async () => {
    const ns = await ok(host.namespace());
    /** Drops the connection on the next request carrying this JSON-RPC method, like a pooled socket T3 had closed. */
    let drop: { method: "initialize" | "tools/call"; code: string } | null = null;

    const dropping: typeof fetch = async (input, init) => {
      const d = drop;

      if (d && typeof init?.body === "string" && init.body.includes(`"method":"${d.method}"`)) {
        drop = null;

        // During the tool call T3 reads and applies the request; only the reply is lost.
        if (d.method === "tools/call") await (await fetch(input, init)).arrayBuffer();
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("other side closed"), { code: d.code }),
        });
      }

      return fetch(input, init);
    };

    const flaky = makeT3Host(config, { fetch: dropping });

    const texts = (text: string) =>
      t3.read().threads["thread-1"]!.messages.filter((m) => m.text === text).length;

    for (const code of ["ECONNRESET", "UND_ERR_SOCKET"]) {
      t3.write((s) => (s.threads["thread-1"]!.status = "completed"));
      const sends = toolCalls(t3, "t3_thread_send").length;
      drop = { method: "initialize", code };

      const pre = await fail(
        flaky.send({
          threadId: "thread-1",
          message: `pre ${code}`,
          requestKey: `manual:dlv_pre_${code}`,
          namespace: ns,
        }),
      );

      assert.deepEqual(
        [pre.code, pre.ambiguous],
        ["host_unavailable", false],
        `${code} before the tool call`,
      );
      assert.equal(drop, null, "the drop happened");
      assert.equal(toolCalls(t3, "t3_thread_send").length, sends, "nothing reached T3");
      assert.equal(texts(`pre ${code}`), 0);

      drop = { method: "tools/call", code };

      const mid = await fail(
        flaky.send({
          threadId: "thread-1",
          message: `mid ${code}`,
          requestKey: `manual:dlv_mid_${code}`,
          namespace: ns,
        }),
      );

      assert.deepEqual(
        [mid.code, mid.ambiguous],
        ["host_unavailable", true],
        `${code} during the write`,
      );
      assert.equal(drop, null);
      assert.equal(texts(`mid ${code}`), 1, "the write was in fact applied");
    }
  });

  it("t3-check: read-only report of tools, scopes and configured project ids", async () => {
    const before = t3
      .read()
      .calls.filter((c) => c.tool === "t3_thread_send" || c.tool === "t3_thread_launch").length;

    const report = await checkT3(config, ["proj-locus", "proj-missing"]);
    assert.equal(report.canWrite, true);
    assert.deepEqual(report.projects, { "proj-locus": "Locus", "proj-missing": null });
    assert.deepEqual(
      report.available,
      { "proj-locus": "Locus", "proj-atlas": "Atlas" },
      "first setup: every id T3 lists",
    );
    assert.deepEqual(report.problems, ["project proj-missing is not a T3 project id"]);
    assert.equal(
      t3.read().calls.filter((c) => c.tool === "t3_thread_send" || c.tool === "t3_thread_launch")
        .length,
      before,
    );
  });

  it("never calls t3_pending_request", () => {
    assert.equal(toolCalls(t3, "t3_pending_request").length, 0);
  });

  it("maps run statuses, pending requests and missing fields", () => {
    const st = (thread: Record<string, unknown>) =>
      statusFromThreadDetail({ projectId: "p", pendingRequestCount: 0, ...thread });

    for (const status of ["preparing", "queued", "starting", "running"])
      assert.equal(st({ status }).state, "busy");

    for (const status of ["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back"])
      assert.equal(st({ status }).state, "idle");
    assert.equal(st({ status: "waiting" }).state, "needs_input");
    assert.equal(
      st({ status: "running", pendingRequestCount: 1 }).state,
      "needs_input",
      "approvals count too",
    );
    assert.equal(st({ status: "idle", pendingQuestionRequestIds: ["r1"] }).state, "needs_input");
    assert.equal(
      statusFromThreadDetail({ status: "idle", projectId: "p" }).state,
      "unknown",
      "no pendingRequestCount: fail closed",
    );
    assert.equal(st({ status: "idle", readOnly: true }).readOnly, true);
    assert.equal(statusFromThreadDetail("garbage").state, "unknown");
  });

  it("config: only https or loopback http endpoints; the CLI adapter keys are rejected", () => {
    assert.throws(
      () => resolveConfig({ agentHost: { kind: "t3", url: "http://192.168.1.5:3773/mcp" } }),
      /https/,
    );
    assert.throws(
      () => resolveConfig({ agentHost: { kind: "t3", url: "https://user:pw@t3.example/mcp" } }),
      /credentials/,
    );
    assert.throws(
      () => resolveConfig({ agentHost: { kind: "t3", command: ["t3"] } }),
      /were removed/,
    );

    const c = resolveConfig({
      dataDir: "/tmp/m",
      agentHost: { kind: "t3", url: "https://t3.example.ts.net/mcp/" },
    }).agentHost as T3Config;

    assert.equal(c.url, "https://t3.example.ts.net/mcp");
    assert.equal(c.credentialsFile, "/tmp/m/t3-oauth.json");
  });
});
