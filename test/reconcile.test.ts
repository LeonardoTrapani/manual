import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Effect, Result } from "effect";
import { recoverSession } from "../src/dispatcher.ts";
import { locusWireframePng, moveTotalUpArrowPng } from "./fixtures/synth.ts";
import { deviceGet, sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";

/**
 * Wake-up reconciliation against the simulated T3 MCP server: mode ceilings,
 * lost launch replies, cross-sign-in evidence, retry bounds and recovery.
 */
const page = (clientId: string, pageKey: string, projectKey: string | null = "locus") => ({
  clientId,
  kind: "page",
  target: { pageKey, ...(projectKey ? { projectKey } : {}) },
  page: { fileKind: "NOTE", page: 0 },
});

const calls = (h: Harness, verb: string) => h.t3.read().calls.filter((c) => c.argv[1] === verb);
const makeDue = (h: Harness) => h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
const last = (h: Harness) =>
  ({
    ...h.app.db.get<{ id: string; kind: string; state: string; reason: string | null; unconfirmed: number; attempts: number; next_attempt_at: number }>(
      "SELECT id, kind, state, reason, unconfirmed, attempts, next_attempt_at FROM deliveries ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )!,
  });
const threadCount = (h: Harness) => Object.keys(h.t3.read().threads).length;
const markers = (h: Harness, threadId: string, deliveryId: string) =>
  h.t3.read().threads[threadId]!.messages.filter((m) => m.text.includes(`manual-delivery: ${deliveryId}`)).length;

describe("reconciliation and operator waits (simulated T3)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  /** The next write to `tool` is applied by T3 but its reply never arrives (300 ms timeout). */
  const loseNextReply = (tool: string, mode: "apply-then-hang" | "hang" = "apply-then-hang") => {
    (h.app.config.agentHost as { timeoutMs: number }).timeoutMs = 300;
    h.t3.write((s) => {
      s.failNext = mode;
      s.failTool = tool;
    });
  };

  const launched = async (clientId: string, pageKey: string) => {
    const r = await sendPrompt(h, page(clientId, pageKey), locusWireframePng());
    await h.app.dispatcher.runOnce();
    const sessionId = r.body.prompt.sessionId as string;
    await tool(h, "manual_annotations", { sessionId });
    return sessionId;
  };

  it("B1: a thread raised above Manual's Supervised approval is held as host_permission_denied, then resumes after a Full access sign-in", async () => {
    await h.close();
    h = await startHarness({ t3: { approval: "approval-required" } });
    const sessionId = await launched("c-esc-0001", "pk_esc");
    assert.equal(h.t3.read().threads["thread-1"]!.runtimeMode, "approval-required", "launched at Manual's ceiling");
    h.t3.write((s) => {
      s.threads["thread-1"]!.status = "completed";
      s.threads["thread-1"]!.runtimeMode = "full-access"; // the user raised it in T3
    });
    const r = await sendPrompt(h, page("c-esc-0002", "pk_esc", null), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    let d = last(h);
    assert.deepEqual([d.state, d.reason, d.unconfirmed], ["held", "host_permission_denied", 0], "a definite refusal, not an ambiguous loop");
    assert.ok(d.next_attempt_at > Date.now(), "rechecked later");
    assert.equal((await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt.reason, "host_permission_denied");
    assert.equal(markers(h, "thread-1", d.id), 0);

    makeDue(h);
    await h.app.dispatcher.runOnce();
    d = last(h);
    assert.deepEqual([d.state, d.reason, d.unconfirmed], ["held", "host_permission_denied", 0], "still waiting for the operator");

    h.t3.options.approval = "full-access";
    await h.login();
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(last(h).state, "sent", "a new sign-in with broader access is enough");
    assert.equal(markers(h, "thread-1", d.id), 1, "exactly one message");
    assert.equal((await tool(h, "manual_annotations", { sessionId })).data.annotations.length, 1);
  });

  it("B2: lost launch reply and the agent reads before reconciliation: the launch is replayed and bound, the next note goes to the same thread", async () => {
    loseNextReply("t3_thread_launch");
    const r = await sendPrompt(h, page("c-b2-0001", "pk_b2"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    assert.equal(last(h).state, "dispatching");
    // The launched agent reads its notes before Manual reconciles.
    assert.equal((await tool(h, "manual_annotations", { sessionId })).data.annotations.length, 1);
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "start").length, 2, "the same clientRequestId is replayed even though nothing is unread");
    assert.equal(h.app.store.getSessionRow(sessionId)!.thread_id, "thread-1", "the receipt's thread is bound");
    assert.equal(last(h).state, "sent");

    h.t3.write((s) => (s.threads["thread-1"]!.status = "completed"));
    await sendPrompt(h, page("c-b2-0002", "pk_b2", null), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(threadCount(h), 1, "no second thread");
    assert.equal(calls(h, "start").length, 2);
    assert.equal(calls(h, "send").length, 1);
  });

  it("B3: after a new sign-in a renamed launch is not taken as 'never launched': no second launch, then `manual recover` binds it", async () => {
    loseNextReply("t3_thread_launch");
    const r = await sendPrompt(h, page("c-b3-0001", "pk_b3"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    h.t3.write((s) => (s.threads["thread-1"]!.title = "Supernote sketch")); // the user renamed it
    await h.login();
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "start").length, 1, "no launch under the new sign-in");
    assert.deepEqual([last(h).state, last(h).reason], ["failed", "delivery_unconfirmed"]);
    assert.equal(h.app.store.getSessionRow(sessionId)!.launch_blocked, 1);

    // Same session, next note: kept, but never a second launch.
    const n2 = await sendPrompt(h, page("c-b3-0002", "pk_b3", null), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    await h.restart();
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "start").length, 1);
    assert.equal(threadCount(h), 1);
    const view = (await deviceGet(h, `/v1/device/prompts/${n2.body.prompt.id}`)).body.prompt;
    assert.deepEqual([view.status, view.reason], ["failed", "delivery_unconfirmed"]);

    // Recovery: a thread without this session's marker is refused; the real one is bound.
    h.t3.write((s) => {
      s.threads["thread-x"] = { threadId: "thread-x", title: `Nomad: Locus [${sessionId}]`, project: "proj-locus", status: "idle", pendingRequestCount: 0, messages: [] };
    });
    const forged = await Effect.runPromise(Effect.result(recoverSession(h.app.store, h.app.host, { sessionId, threadId: "thread-x" })));
    assert.ok(Result.isFailure(forged), "a title alone binds nothing");
    assert.equal(h.app.store.getSessionRow(sessionId)!.thread_id, null);
    const ok = await Effect.runPromise(recoverSession(h.app.store, h.app.host, { sessionId, threadId: "thread-1" }));
    assert.deepEqual(ok, { status: "bound", threadId: "thread-1", wakeScheduled: true });
    h.t3.write((s) => (s.threads["thread-1"]!.status = "completed"));
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1, "the kept notes go out to the recovered thread");
    assert.equal(calls(h, "start").length, 1);
    assert.equal((await tool(h, "manual_annotations", { sessionId })).data.annotations.length, 2);
  });

  it("B3: a launch that never applied, after a new sign-in: a forged title is no evidence either way, so nothing is launched until the operator decides", async () => {
    loseNextReply("t3_thread_launch", "hang");
    const r = await sendPrompt(h, page("c-b3-0101", "pk_b3b"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    h.t3.write((s) => {
      s.threads["thread-f"] = { threadId: "thread-f", title: `Nomad: Locus [${sessionId}]`, project: "proj-locus", status: "idle", pendingRequestCount: 0, messages: [{ role: "user", text: "hello" }] };
    });
    await h.login();
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "start").length, 1);
    assert.equal(h.app.store.getSessionRow(sessionId)!.thread_id, null, "the forged title is not bound");
    assert.deepEqual([last(h).state, last(h).reason], ["failed", "delivery_unconfirmed"]);
    const reads = calls(h, "read").map((c) => c.args.threadId);
    assert.ok(reads.every((id) => id === "thread-f"), "only threads titled for the session are opened");

    // The operator checked T3 (archived threads too) and found no launch: one new launch.
    assert.equal((await Effect.runPromise(recoverSession(h.app.store, h.app.host, { sessionId, threadId: null }))).status, "relaunch");
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "start").length, 2);
    assert.equal(last(h).state, "sent");
  });

  it("B3: a replay never follows a changed project mapping, and a replayed send re-checks the thread's project", async () => {
    loseNextReply("t3_thread_launch");
    await sendPrompt(h, page("c-b3-0201", "pk_b3c"), locusWireframePng());
    await h.app.dispatcher.runOnce();
    const locus = h.app.config.projects.find((p) => p.key === "locus") as { t3Project: string };
    locus.t3Project = "proj-atlas"; // config edited between the attempt and the replay
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "start").length, 1, "no replay toward another project");
    assert.deepEqual([last(h).state, last(h).reason], ["failed", "delivery_unconfirmed"]);
    locus.t3Project = "proj-locus";

    const sessionId = await launched("c-b3-0202", "pk_b3d");
    const threadId = h.app.store.getSessionRow(sessionId)!.thread_id!;
    h.t3.write((s) => (s.threads[threadId]!.status = "completed"));
    loseNextReply("t3_thread_send", "hang");
    await sendPrompt(h, page("c-b3-0203", "pk_b3d", null), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(last(h).state, "dispatching");
    h.t3.write((s) => (s.threads[threadId]!.project = "proj-atlas")); // moved out of the allowlisted project
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "send").length, 1, "the replay is not sent");
    assert.deepEqual([last(h).state, last(h).reason, last(h).unconfirmed], ["failed", "thread_not_sendable", 1]);
  });

  it("B4: a reconciliation that cannot sign in is held with host_auth_required and paced by nextAt", async () => {
    const sessionId = await launched("c-b4-0001", "pk_b4");
    h.t3.write((s) => (s.threads["thread-1"]!.status = "completed"));
    loseNextReply("t3_thread_send");
    await sendPrompt(h, page("c-b4-0002", "pk_b4", null), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    const id = last(h).id;
    await h.login();
    h.t3.revokeAll(); // the new sign-in is revoked before reconciliation reads the thread
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    const d = last(h);
    assert.deepEqual([d.state, d.reason, d.unconfirmed], ["held", "host_auth_required", 1]);
    assert.ok(d.next_attempt_at > Date.now());
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(last(h).state, "held", "not due yet: no busy loop");
    await h.login();
    makeDue(h);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "send").length, 1, "the marker proves delivery: nothing resent");
    assert.equal(markers(h, "thread-1", id), 1);
    assert.equal(last(h).state, "sent");
    assert.equal(h.app.store.getSessionRow(sessionId)!.thread_id, "thread-1");
  });

  it("B6: ambiguous outcomes are bounded by MAX_ATTEMPTS, replays included; an unconfirmed launch then blocks further launches", async () => {
    loseNextReply("t3_thread_launch");
    const r = await sendPrompt(h, page("c-b6-0001", "pk_b6"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    for (let i = 0; i < 12 && last(h).state === "dispatching"; i++) {
      loseNextReply("t3_thread_launch", "hang"); // every replay times out
      await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    }
    const d = last(h);
    assert.deepEqual([d.state, d.reason, d.attempts], ["failed", "delivery_unconfirmed", 10]);
    assert.equal(calls(h, "start").length, 10);
    assert.equal(h.app.store.getSessionRow(sessionId)!.launch_blocked, 1);
    await sendPrompt(h, page("c-b6-0002", "pk_b6", null), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(calls(h, "start").length, 10, "no later duplicate");
    assert.equal(threadCount(h), 1);
  });
});
