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

/** T3 tool calls by verb: start (t3_thread_launch), send, read, list, pending_request. */
const calls = (h: Harness, verb: string) => h.t3.read().calls.filter((c) => c.argv[1] === verb);

/** Moves every held delivery's retry time into the past. */
const makeDue = (h: Harness) =>
  h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");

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

    const r = await sendPrompt(
      h,
      { ...page("c-start-0002"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );

    assert.equal(r.body.prompt.sessionId, sessionId, "page binding routes without projectKey");
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "start").length, 1);
    assert.equal(calls(h, "send").length, 1);
  });

  it("busy thread: notes wait until it is idle, then go out as one wake-up", async () => {
    const sessionId = await startSession();

    // Thread is still running (the test server keeps status "running" after the launch):
    // Manual waits for idle, so every note made meanwhile goes out as one wake-up.
    const first = await sendPrompt(
      h,
      { ...page("c-busy-0001"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );

    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0, "nothing sent to a running thread");
    const view = (await deviceGet(h, `/v1/device/prompts/${first.body.prompt.id}`)).body.prompt;
    assert.deepEqual([view.status, view.reason], ["queued", "agent_busy"]);

    // Two more notes while it is busy: still one outstanding wake-up.
    await sendPrompt(
      h,
      { ...page("c-busy-0002"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );
    await sendPrompt(
      h,
      { ...page("c-busy-0003"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0);
    assert.equal(
      h.app.db.get<{ n: number }>("SELECT count(*) AS n FROM deliveries WHERE state = 'held'")!.n,
      1,
    );

    setStatus(h, "completed");
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1, "one wake-up for the three notes");

    const { data } = await tool(h, "manual_annotations", { sessionId, includePageImages: true });
    assert.equal(data.annotations.length, 3, "the agent gets all pending notes at once");

    // After the agent consumed the wake-up, a new note wakes it again once idle.
    setStatus(h, "completed");
    await sendPrompt(
      h,
      { ...page("c-busy-0004"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 2);
  });

  it("status errors and unknown states fail closed and never reach the device as raw stderr", async () => {
    const sessionId = await startSession();
    setStatus(h, "completed");
    h.t3.write((s) => (s.failNext = "error")); // t3_thread_read answers with a declared orchestration_error

    const r = await sendPrompt(
      h,
      { ...page("c-stat-0001"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );

    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0);
    const p = (await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt;
    assert.deepEqual([p.status, p.reason], ["held", "host_failed"]);
    const session = (await deviceGet(h, `/v1/device/sessions/${sessionId}`)).body.session;
    assert.ok(!JSON.stringify(session).includes("synthetic"), "host text is not exposed");
    assert.ok(!JSON.stringify(session).includes("proj-locus"), "T3 project ids are not exposed");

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

  it("a question raised between the status read and the send: queued as a new turn, never taken as the answer", async () => {
    const sessionId = await startSession();
    h.t3.write((s) => {
      s.threads["thread-1"]!.status = "completed";
      s.threads["thread-1"]!.pendingQuestion = true; // raised by the running turn at the moment of the send
    });

    const r = await sendPrompt(
      h,
      { ...page("c-race-q001"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );

    await h.app.dispatcher.runOnce();
    const sends = calls(h, "send");
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.args.mode, "queue");
    const t = h.t3.read().threads["thread-1"]!;
    assert.equal(t.answers, undefined, "the question was not answered");
    assert.equal(t.pendingRequestCount, 1, "it still waits for the user");
    assert.equal(t.queued?.length, 1, "the wake-up waits behind the active turn");
    assert.equal(calls(h, "pending_request").length, 0, "Manual never calls t3_pending_request");
    const d = lastDelivery(h);
    assert.deepEqual([d.state, d.reason], ["sent", null]);
    assert.equal(
      (await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt.status,
      "delivered",
    );
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1, "never repeated");
    assert.equal((await tool(h, "manual_annotations", { sessionId })).data.annotations.length, 1);
  });

  it("needs input: never answers the question; holds and delivers once the thread is free", async () => {
    const sessionId = await startSession();
    h.t3.write((s) => {
      s.threads["thread-1"]!.status = "waiting";
      s.threads["thread-1"]!.pendingRequestCount = 1;
    });

    const r = await sendPrompt(
      h,
      { ...page("c-ask-0001"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );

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
    assert.equal(
      (await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt.status,
      "delivered",
    );
  });

  /** The next write is applied by T3 but its reply never arrives (300 ms timeout). */
  const loseNextReply = (tool = "t3_thread_send") => {
    (h.app.config.agentHost as { timeoutMs: number }).timeoutMs = 300;
    h.t3.write((s) => {
      s.failNext = "apply-then-hang";
      s.failTool = tool;
    });
  };

  const markerMessages = (h: Harness, deliveryId: string) =>
    h.t3
      .read()
      .threads["thread-1"]!.messages.filter((m) =>
        m.text.includes(`manual-delivery: ${deliveryId}`),
      ).length;

  const lastDeliveryId = (h: Harness) =>
    h.app.db.get<{ id: string }>(
      "SELECT id FROM deliveries ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )!.id;

  it("lost reply, then a restart: the same clientRequestId is replayed under the same sign-in, one message", async () => {
    await startSession();
    setStatus(h, "completed");
    loseNextReply();
    await sendPrompt(
      h,
      { ...page("c-crash-0001"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1);
    assert.equal(
      lastDelivery(h).state,
      "dispatching",
      "unknown outcome is kept, not retried blindly",
    );
    const id = lastDeliveryId(h);

    await h.restart(); // boot reconciles every dispatching row
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    const sends = calls(h, "send");
    assert.equal(sends.length, 2, "one replay");
    assert.equal(sends[0]!.args.clientRequestId, `manual:${id}`);
    assert.equal(
      sends[1]!.args.clientRequestId,
      `manual:${id}`,
      "the stored key, across the restart",
    );
    assert.equal(sends[0]!.namespace, sends[1]!.namespace);
    assert.equal(
      markerMessages(h, id),
      1,
      "T3's receipt answered the replay: no duplicate message",
    );
    assert.equal(lastDelivery(h).state, "sent");
  });

  it("lost reply, then a new sign-in: the marker in the thread proves delivery, nothing is resent", async () => {
    await startSession();
    setStatus(h, "completed");
    loseNextReply();
    await sendPrompt(
      h,
      { ...page("c-crash-0011"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );
    await h.app.dispatcher.runOnce();
    const id = lastDeliveryId(h);
    await h.login(); // `manual t3-login` again: a new OAuth session, a new receipt namespace
    await h.restart();
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 1, "no send under a namespace where the key is unknown");
    assert.equal(markerMessages(h, id), 1);

    const after = h.app.db.get<{ state: string; host_result: string }>(
      "SELECT state, host_result FROM deliveries WHERE id = ?",
      id,
    )!;

    assert.equal(after.state, "sent");
    assert.match(after.host_result, /recovered/);
  });

  it("no reply and nothing applied, then a new sign-in: the unmoved thread proves non-delivery, one new send", async () => {
    await startSession();
    setStatus(h, "completed");
    (h.app.config.agentHost as { timeoutMs: number }).timeoutMs = 300;
    h.t3.write((s) => {
      s.failNext = "hang";
      s.failTool = "t3_thread_send";
    });
    await sendPrompt(
      h,
      { ...page("c-crash-0021"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );
    await h.app.dispatcher.runOnce();
    const id = lastDeliveryId(h);
    assert.equal(markerMessages(h, id), 0);
    await h.login();
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    const sends = calls(h, "send");
    assert.equal(sends.length, 2);
    assert.notEqual(sends[0]!.namespace, sends[1]!.namespace);
    assert.equal(markerMessages(h, id), 1, "delivered exactly once");
    assert.equal(lastDelivery(h).state, "sent");
  });

  it("crash before send: the thread did not move since the snapshot, so it resends exactly once", async () => {
    await startSession();
    setStatus(h, "completed");
    await sendPrompt(
      h,
      { ...page("c-crash-0002"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );
    // Simulate a process that died after marking `dispatching` (with the pre-send snapshot) but before calling the host.
    const before = await Effect.runPromise(h.app.host.status("thread-1"));
    h.app.db.run(
      "UPDATE deliveries SET state = 'dispatching', updated_at = 0, fingerprint = ? WHERE state = 'pending'",
      before.fingerprint,
    );
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 1);
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 1);
  });

  it("ambiguous outcome without evidence of non-delivery: never resent blindly", async () => {
    const sessionId = await startSession();
    setStatus(h, "completed");

    const r = await sendPrompt(
      h,
      { ...page("c-crash-0003"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );

    // Dispatching with a stale snapshot (the thread moved on) and no marker among the latest messages.
    h.app.db.run(
      "UPDATE deliveries SET state = 'dispatching', updated_at = 0, fingerprint = 'stale' WHERE state = 'pending'",
    );
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 0, "no resend");
    assert.deepEqual(
      [lastDelivery(h).state, lastDelivery(h).reason],
      ["failed", "delivery_unconfirmed"],
    );
    assert.equal(
      (await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt.reason,
      "delivery_unconfirmed",
    );

    // The note is not lost: the next note wakes the agent, which then reads both.
    await sendPrompt(
      h,
      { ...page("c-crash-0004"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1);
    assert.equal((await tool(h, "manual_annotations", { sessionId })).data.annotations.length, 2);
  });

  it("lost reply on launch: the replay returns the same thread; after a new sign-in it is found by its title", async () => {
    loseNextReply("t3_thread_launch");
    const r = await sendPrompt(h, page("c-hang-0001", "pk_hang"), locusWireframePng());
    await h.app.dispatcher.runOnce();
    assert.equal(lastDelivery(h).state, "dispatching");
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "start").length, 2, "one replay of the launch");
    assert.equal(Object.keys(h.t3.read().threads).length, 1, "one thread");
    assert.equal(h.app.store.getSessionRow(r.body.prompt.sessionId)!.thread_id, "thread-1");

    loseNextReply("t3_thread_launch");
    const r2 = await sendPrompt(h, page("c-hang-0002", "pk_hang2"), locusWireframePng());
    await h.app.dispatcher.runOnce();
    await h.login();
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "start").length, 3, "no launch under the new sign-in");
    assert.equal(Object.keys(h.t3.read().threads).length, 2);
    assert.equal(
      h.app.store.getSessionRow(r2.body.prompt.sessionId)!.thread_id,
      "thread-2",
      "found by [sessionId] in the title",
    );
  });

  it("sign-in missing, read-only or revoked: wake-ups are held (no attempt counted) and resume after `manual t3-login`", async () => {
    await h.close();
    h = await startHarness({ login: false });
    const r = await sendPrompt(h, page("c-auth-0001", "pk_auth"), locusWireframePng());
    await h.app.dispatcher.runOnce();
    assert.equal(h.t3.read().calls.length, 0, "nothing reaches T3 without a sign-in");

    let d = h.app.db.get<{ state: string; reason: string; attempts: number }>(
      "SELECT state, reason, attempts FROM deliveries",
    )!;

    assert.deepEqual({ ...d }, { state: "held", reason: "host_auth_required", attempts: 0 });
    assert.equal(
      (await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt.reason,
      "host_auth_required",
    );

    // Approved as "Read only": the status can be read, the send is refused before it is made.
    h.t3.options.approval = "read-only";
    await h.login();
    h.t3.options.approval = "full-access";
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "start").length, 0);
    d = h.app.db.get<{ state: string; reason: string; attempts: number }>(
      "SELECT state, reason, attempts FROM deliveries",
    )!;
    assert.deepEqual([d.state, d.reason], ["held", "host_permission_denied"]);

    await h.login();
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "start").length, 1, "resumed after a full sign-in");
    assert.equal(
      (await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt.status,
      "delivered",
    );

    // Revoked in T3 → held again; a new login resumes.
    const sessionId = r.body.prompt.sessionId;
    await tool(h, "manual_annotations", { sessionId });
    setStatus(h, "completed");
    h.t3.revokeAll();
    await sendPrompt(
      h,
      { ...page("c-auth-0002"), target: { pageKey: "pk_auth" } },
      moveTotalUpArrowPng(),
    );
    await h.app.dispatcher.runOnce();
    assert.deepEqual(
      [lastDelivery(h).state, lastDelivery(h).reason],
      ["held", "host_auth_required"],
    );
    await h.login();
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1);
    assert.equal(lastDelivery(h).state, "sent");
  });

  it("T3 without the needed tools or queue mode: held as host_unsupported, nothing sent", async () => {
    await startSession();
    setStatus(h, "completed");
    h.t3.options.dropQueueMode = true;
    await sendPrompt(
      h,
      { ...page("c-drift-0001"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0);
    assert.deepEqual([lastDelivery(h).state, lastDelivery(h).reason], ["held", "host_unsupported"]);
    h.t3.options.dropQueueMode = false;
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1);
  });

  it("a read-only subagent or a thread moved out of the project is never sent to", async () => {
    await startSession();
    h.t3.write((s) => {
      s.threads["thread-1"]!.status = "completed";
      s.threads["thread-1"]!.readOnly = true;
    });
    await sendPrompt(
      h,
      { ...page("c-ro-0001"), target: { pageKey: "pk_page" } },
      moveTotalUpArrowPng(),
    );
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 0);
    assert.deepEqual(
      [lastDelivery(h).state, lastDelivery(h).reason],
      ["failed", "thread_not_sendable"],
    );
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
