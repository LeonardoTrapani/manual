import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Effect } from "effect";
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

const setStatus = (h: Harness, status: string) =>
  h.t3.write((s) => {
    for (const t of Object.values(s.threads)) t.status = status;
  });

const lastDelivery = (h: Harness) =>
  h.app.db.get<{ state: string; reason: string | null; host_result: string | null }>(
    "SELECT state, reason, host_result FROM deliveries ORDER BY created_at DESC, rowid DESC LIMIT 1",
  )!;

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
    setStatus(h, "completed");
    const r = await sendPrompt(h, { ...page("c-start-0002"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    assert.equal(r.body.prompt.sessionId, sessionId, "page binding routes without projectKey");
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "start").length, 1);
    assert.equal(calls(h, "send").length, 1);
  });

  it("busy thread: notes wait until it is idle, then go out as one wake-up", async () => {
    const sessionId = await startSession();
    // Thread is still running (fake keeps status "running" after start): sending now could
    // land as the answer to a question the running turn raises, so Manual holds.
    const first = await sendPrompt(h, { ...page("c-busy-0001"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0, "nothing sent to a running thread");
    const view = (await deviceGet(h, `/v1/device/prompts/${first.body.prompt.id}`)).body.prompt;
    assert.deepEqual([view.status, view.reason], ["queued", "agent_busy"]);

    // Two more notes while it is busy: still one outstanding wake-up.
    await sendPrompt(h, { ...page("c-busy-0002"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await sendPrompt(h, { ...page("c-busy-0003"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0);
    assert.equal(h.app.db.get<{ n: number }>("SELECT count(*) AS n FROM deliveries WHERE state = 'held'")!.n, 1);

    setStatus(h, "completed");
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1, "one wake-up for the three notes");

    const { data } = await tool(h, "manual_annotations", { sessionId, includePageImages: true });
    assert.equal(data.annotations.length, 3, "the agent gets all pending notes at once");

    // After the agent consumed the wake-up, a new note wakes it again once idle.
    setStatus(h, "completed");
    await sendPrompt(h, { ...page("c-busy-0004"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 2);
  });

  it("status errors and unknown states fail closed and never reach the device as raw stderr", async () => {
    const sessionId = await startSession();
    setStatus(h, "completed");
    h.t3.write((s) => (s.failNext = "spawn-error-like")); // `t3 thread show` exits 1 with a message on stderr
    const r = await sendPrompt(h, { ...page("c-stat-0001"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0);
    const p = (await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt;
    assert.deepEqual([p.status, p.reason], ["held", "host_failed"]);
    const session = (await deviceGet(h, `/v1/device/sessions/${sessionId}`)).body.session;
    assert.ok(!JSON.stringify(session).includes("server not running"), "stderr is not exposed");
    assert.ok(!JSON.stringify(session).includes("/srv/projects"), "paths are not exposed");

    setStatus(h, "mystery-state");
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0, "unknown host state: no send");
    assert.equal(lastDelivery(h).reason, "status_unknown");

    setStatus(h, "idle");
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1);
  });

  it("a question raised after the idle check: the answered send is recorded, never repeated", async () => {
    await startSession();
    h.t3.write((s) => {
      s.threads["thread-1"]!.status = "completed";
      s.threads["thread-1"]!.pendingQuestion = true; // not visible to `show` yet: the race window
    });
    await sendPrompt(h, { ...page("c-race-q001"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1);
    const d = lastDelivery(h);
    assert.deepEqual([d.state, d.reason], ["sent", "answered_pending_question"]);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1);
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
    const d = lastDelivery(h);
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

  it("crash before send: the thread did not move since the snapshot, so it resends exactly once", async () => {
    await startSession();
    setStatus(h, "completed");
    await sendPrompt(h, { ...page("c-crash-0002"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    // Simulate a process that died after marking `dispatching` (with the pre-send snapshot) but before calling the host.
    const before = await Effect.runPromise(h.app.host.status("thread-1"));
    h.app.db.run("UPDATE deliveries SET state = 'dispatching', updated_at = 0, fingerprint = ? WHERE state = 'pending'", before.fingerprint);
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 1);
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 1);
  });

  it("ambiguous outcome without evidence of non-delivery: never resent blindly", async () => {
    const sessionId = await startSession();
    setStatus(h, "completed");
    const r = await sendPrompt(h, { ...page("c-crash-0003"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    // Dispatching with a stale snapshot (the thread moved on) and no marker among the latest messages.
    h.app.db.run("UPDATE deliveries SET state = 'dispatching', updated_at = 0, fingerprint = 'stale' WHERE state = 'pending'");
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 0, "no resend");
    assert.deepEqual([lastDelivery(h).state, lastDelivery(h).reason], ["failed", "delivery_unconfirmed"]);
    assert.equal((await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt.reason, "delivery_unconfirmed");

    // The note is not lost: the next note wakes the agent, which then reads both.
    await sendPrompt(h, { ...page("c-crash-0004"), target: { pageKey: "pk_page" } }, moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1);
    assert.equal((await tool(h, "manual_annotations", { sessionId })).data.annotations.length, 2);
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
