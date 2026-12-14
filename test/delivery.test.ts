import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { locusWireframePng, moveTotalUpArrowPng } from "./fixtures/synth.ts";
import { deviceGet, sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";

const page = (clientId: string, pageKey = "pk_page", extra: Record<string, unknown> = {}) => ({
  clientId,
  kind: "page",
  target: { pageKey, projectKey: "locus", ...extra },
  page: { fileKind: "NOTE", page: 0 },
});

const calls = (h: Harness, sub: string) => h.t3.read().calls.filter((c) => c.argv[1] === sub);

/** Moves every held delivery's retry time into the past. */
const makeDue = (h: Harness) => h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");

describe("delivery: busy, needs input, idempotency and recovery", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const startSession = async () => {
    const r = await sendPrompt(h, page("c-start-0001"), locusWireframePng());
    await h.app.dispatcher.runOnce();
    await tool(h, "manual_annotations", { sessionId: r.body.prompt.sessionId });
    return r.body.prompt.sessionId as string;
  };

  it("repeat drawings on the same blank page reuse the session and thread", async () => {
    const sessionId = await startSession();
    const r = await sendPrompt(h, { ...page("c-start-0002"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    assert.equal(r.body.prompt.sessionId, sessionId, "page binding routes without projectKey");
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "start").length, 1);
    assert.equal(calls(h, "send").length, 1);
  });

  it("busy thread: the note is queued as its next turn and later notes coalesce into one wake-up", async () => {
    const sessionId = await startSession();
    // Thread is still running (fake keeps status "running" after start).
    await sendPrompt(h, { ...page("c-busy-0001"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1);

    // Two more notes before the agent read the first wake-up: no extra sends.
    await sendPrompt(h, { ...page("c-busy-0002"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await sendPrompt(h, { ...page("c-busy-0003"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1, "coalesced while the wake-up is unread");

    const { data } = await tool(h, "manual_annotations", { sessionId });
    assert.equal(data.annotations.length, 3, "the agent gets all pending notes at once");

    // After the agent consumed the wake-up, a new note wakes it again.
    await sendPrompt(h, { ...page("c-busy-0004"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 2);
  });

  it("needs input: never answers the question; holds and delivers once the thread is free", async () => {
    const sessionId = await startSession();
    h.t3.write((s) => {
      s.threads["thread-1"]!.status = "waiting";
      s.threads["thread-1"]!.pendingRequestCount = 1;
    });
    const r = await sendPrompt(h, { ...page("c-ask-0001"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0, "nothing sent to a thread waiting for input");
    const p = await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`);
    assert.equal(p.body.prompt.status, "held");
    assert.equal(p.body.prompt.reason, "needs_input");
    const s = await deviceGet(h, `/v1/device/sessions/${sessionId}`);
    assert.equal(s.body.session.agent.state, "needs_input");

    // Still waiting on retry: still nothing sent.
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0);

    h.t3.write((s) => {
      s.threads["thread-1"]!.status = "completed";
      s.threads["thread-1"]!.pendingRequestCount = 0;
    });
    makeDue(h);
    await h.app.dispatcher.runOnce();
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1, "delivered exactly once");
    assert.equal((await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt.status, "delivered");
  });

  it("crash after send: reconciliation finds the marker and does not resend", async () => {
    await startSession();
    h.t3.write((s) => {
      s.threads["thread-1"]!.status = "completed";
      s.failNext = "exit-after-send";
    });
    await sendPrompt(h, { ...page("c-crash-0001"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1);
    const d = h.app.db.get<{ state: string }>("SELECT state FROM deliveries ORDER BY created_at DESC, rowid DESC LIMIT 1")!;
    assert.equal(d.state, "dispatching", "unknown outcome is kept, not retried blindly");

    await h.restart(); // boot reconciles every dispatching row
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 1, "no duplicate message");
    const after = h.app.db.get<{ state: string; host_result: string }>(
      "SELECT state, host_result FROM deliveries ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )!;
    assert.equal(after.state, "sent");
    assert.match(after.host_result, /recovered/);
  });

  it("crash before send: reconciliation resends exactly once", async () => {
    await startSession();
    await sendPrompt(h, { ...page("c-crash-0002"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    // Simulate a process that died after marking `dispatching` but before calling the host.
    h.app.db.run("UPDATE deliveries SET state = 'dispatching', updated_at = 0 WHERE state = 'pending'");
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 1);
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 1);
  });

  it("crash during start: the thread is found by its session title instead of starting a second one", async () => {
    h.t3.write((s) => {
      s.failNext = "hang";
    });
    await h.restart();
    // Use a very short timeout so the start call is cut off and stays ambiguous.
    (h.app.config.agentHost as { timeoutMs: number }).timeoutMs = 300;
    const r = await sendPrompt(h, page("c-hang-0001", "pk_hang"), locusWireframePng());
    await h.app.dispatcher.runOnce();
    // The hanging fake never created a thread; emulate T3 having created it anyway.
    h.t3.write((s) => {
      s.threads["thread-9"] = {
        threadId: "thread-9",
        title: `Nomad: Locus [${r.body.prompt.sessionId}]`,
        project: "/srv/projects/locus",
        status: "running",
        pendingRequestCount: 0,
        messages: [],
      };
    });
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "start").length, 1, "start attempted once");
    const s = h.app.store.getSessionRow(r.body.prompt.sessionId)!;
    assert.equal(s.thread_id, "thread-9");
  });

  it("idempotency survives restarts; reusing a clientId for different content is rejected", async () => {
    const img = locusWireframePng();
    const first = await sendPrompt(h, page("c-idem-0001"), img);
    await h.restart();
    const replay = await sendPrompt(h, page("c-idem-0001"), img);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.prompt.id, first.body.prompt.id);
    const clash = await sendPrompt(h, page("c-idem-0001"), moveTotalUpArrowPng());
    assert.equal(clash.status, 409);
    assert.equal(clash.body.error.code, "idempotency_conflict");
  });

  it("host 'none': prompts wait for any MCP agent polling manual_list/manual_annotations", async () => {
    await h.close();
    h = await startHarness({ host: "none" });
    const r = await sendPrompt(h, page("c-none-0001"), locusWireframePng());
    await h.app.dispatcher.runOnce();
    assert.equal(h.t3.read().calls.length, 0);
    const { data } = await tool(h, "manual_list", {});
    assert.equal(data.sessions[0].sessionId, r.body.prompt.sessionId);
    assert.equal(data.sessions[0].pendingAnnotations, 1);
    const anns = await tool(h, "manual_annotations", {});
    assert.equal(anns.data.annotations.length, 1);
  });
});
