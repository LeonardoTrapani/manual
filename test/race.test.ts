import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HostError } from "../src/t3/host.ts";
import { LOCUS, makeControlledHost, type ControlledHost } from "./fixtures/controlledHost.ts";
import { locusWireframePng, moveTotalUpArrowPng } from "./fixtures/synth.ts";
import { deviceGet, sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";

const note = (clientId: string, projectKey?: string) => ({
  clientId,
  kind: "page",
  target: { pageKey: "pk_race", ...(projectKey ? { projectKey } : {}) },
  page: { fileKind: "NOTE", page: 0 },
});

/**
 * Wake-up races, driven deterministically: the host's start/send stop at a gate
 * while the test reads annotations or uploads notes, then the call completes.
 */
describe("races between a wake-up in flight, agent reads and new notes", () => {
  let h: Harness;
  let ch: ControlledHost;
  beforeEach(async () => {
    ch = makeControlledHost();
    h = await startHarness({ hostImpl: ch.host });
  });
  afterEach(async () => {
    await h.close();
  });

  const session = (id: string) => h.app.store.getSessionRow(id)!;

  const deliveries = () =>
    h.app.db
      .all<{ kind: string; state: string; reason: string | null }>(
        "SELECT kind, state, reason FROM deliveries ORDER BY created_at, rowid",
      )
      .map((d) => ({ ...d }));

  it("agent reads while start is in flight: the next note still wakes the thread", async () => {
    const r = await sendPrompt(h, note("race-0001", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    const gate = ch.pause("start");
    const run = h.app.dispatcher.runOnce(); // not awaited, like kick()
    await gate.reached.promise;
    // The new agent reads before `t3_thread_launch` has returned.
    const early = await tool(h, "manual_annotations", { sessionId, includePageImages: true });
    assert.equal(early.data.annotations.length, 1);
    gate.release.resolve({});
    await run;

    assert.equal(session(sessionId).wake_pending, 0, "no unread notes: the wake-up is not armed");
    assert.equal(session(sessionId).thread_id, "ct-1");

    ch.setState("ct-1", "idle");
    await sendPrompt(h, note("race-0002"), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("start"), 1);
    assert.equal(ch.count("send"), 1, "the follow-up note woke the same thread");
    assert.equal(ch.calls.find((c) => c.op === "send")!.threadId, "ct-1");
  });

  it("agent reads during send, then a note arrives before send returns: a follow-up wake-up is scheduled", async () => {
    const r = await sendPrompt(h, note("race-0101", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    await tool(h, "manual_annotations", { sessionId });
    ch.setState("ct-1", "idle");

    await sendPrompt(h, note("race-0102"), moveTotalUpArrowPng());
    const gate = ch.pause("send");
    const run = h.app.dispatcher.runOnce();
    await gate.reached.promise;
    await tool(h, "manual_annotations", { sessionId }); // reads race-0102 early
    const late = await sendPrompt(h, note("race-0103"), moveTotalUpArrowPng()); // joins the in-flight delivery
    assert.equal(late.status, 202);
    gate.release.resolve({});
    await run;

    assert.equal(ch.count("send"), 1);
    assert.equal(session(sessionId).wake_pending, 0);
    assert.deepEqual(
      deliveries().at(-1),
      { kind: "send", state: "held", reason: "agent_busy" },
      "follow-up waits for idle",
    );
    const view = (await deviceGet(h, `/v1/device/prompts/${late.body.prompt.id}`)).body.prompt;
    assert.equal(view.status, "queued");

    ch.setState("ct-1", "idle");
    h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 2, "race-0103 is not stranded");
    const { data } = await tool(h, "manual_annotations", { sessionId });
    assert.deepEqual(
      data.annotations.map((a: { id: string }) => a.id),
      [late.body.prompt.id],
    );
  });

  it("no early read: notes coalesce while the thread works, and are delivered with the unread wake-up", async () => {
    const r = await sendPrompt(h, note("race-0201", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    assert.equal(session(sessionId).wake_pending, 1);
    const extra = await sendPrompt(h, note("race-0202"), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 0, "the thread is busy with the unread wake-up");
    assert.equal(
      (await deviceGet(h, `/v1/device/prompts/${extra.body.prompt.id}`)).body.prompt.status,
      "queued",
    );
    const { data } = await tool(h, "manual_annotations", { sessionId });
    assert.equal(data.annotations.length, 2, "the agent reads this note with the wake-up");
    ch.setState("ct-1", "idle");
    h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 0, "already read: no empty wake-up");
    assert.deepEqual(deliveries().at(-1), { kind: "send", state: "sent", reason: "already_read" });
  });

  it("a turn that ended without reading its wake-up: the next gesture wakes the idle thread once", async () => {
    const r = await sendPrompt(h, note("race-0211", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    assert.equal(session(sessionId).wake_pending, 1);
    ch.setState("ct-1", "idle"); // interrupted: the turn is over, the notes are still unread
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 0, "no gesture, no wake-up of its own accord");
    const extra = await sendPrompt(h, note("race-0212"), moveTotalUpArrowPng());
    assert.equal(extra.status, 202);
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 1, "the explicit gesture recovers the stuck session");
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 1, "exactly once");
    const { data } = await tool(h, "manual_annotations", { sessionId });
    assert.equal(data.annotations.length, 2);
    assert.equal(session(sessionId).wake_pending, 0);
  });

  it("a held wake-up whose notes were read meanwhile is closed without a send", async () => {
    const r = await sendPrompt(h, note("race-0301", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    await tool(h, "manual_annotations", { sessionId });
    await sendPrompt(h, note("race-0302"), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce(); // thread busy: held
    assert.equal(deliveries().at(-1)!.reason, "agent_busy");
    await tool(h, "manual_annotations", { sessionId }); // the running turn picks it up itself
    ch.setState("ct-1", "idle");
    h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 0, "no empty wake-up");
    assert.deepEqual(deliveries().at(-1), { kind: "send", state: "sent", reason: "already_read" });
  });

  it("status failure and needs-input never send; recovery sends exactly once", async () => {
    const r = await sendPrompt(h, note("race-0401", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    await tool(h, "manual_annotations", { sessionId });
    ch.setState("ct-1", "needs_input");
    await sendPrompt(h, note("race-0402"), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(deliveries().at(-1)!.reason, "needs_input");
    ch.failStatus(
      HostError.make({
        code: "host_failed",
        message: "t3_thread_read failed",
        detail: "secret host output",
        ambiguous: false,
      }),
    );
    h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
    await h.app.dispatcher.runOnce();
    assert.equal(deliveries().at(-1)!.reason, "host_failed");
    assert.ok(
      !JSON.stringify((await deviceGet(h, `/v1/device/sessions/${sessionId}`)).body).includes(
        "secret host output",
      ),
    );
    assert.equal(ch.count("send"), 0);
    ch.failStatus(null);
    ch.setState("ct-1", "idle");
    h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
    await h.app.dispatcher.runOnce();
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 1);
  });

  const markerCount = (sessionText: string) =>
    ch.texts("ct-1").filter((t) => t.includes(sessionText)).length;

  const lastDeliveryId = () =>
    h.app.db.get<{ id: string }>(
      "SELECT id FROM deliveries ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )!.id;

  /** Sends one note and lets its wake-up fail ambiguously at the host, applied or not. */
  const ambiguousSend = async (clientId: string, apply: boolean) => {
    await sendPrompt(h, note(clientId), moveTotalUpArrowPng());
    const gate = ch.pause("send");
    const run = h.app.dispatcher.runOnce();
    await gate.reached.promise;
    gate.release.resolve({
      apply,
      fail: HostError.make({
        code: "host_timeout",
        message: "t3_thread_send timed out",
        ambiguous: true,
      }),
    });
    await run;
    assert.deepEqual(deliveries().at(-1), {
      kind: "send",
      state: "dispatching",
      reason: "host_timeout",
    });

    return `manual-delivery: ${lastDeliveryId()}`;
  };

  it("ambiguous send, same sign-in: the stored clientRequestId is replayed and T3's receipt prevents a duplicate", async () => {
    const r = await sendPrompt(h, note("race-0501", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    await tool(h, "manual_annotations", { sessionId });
    ch.setState("ct-1", "idle");

    // Applied, reply lost: the replay is answered from the receipt.
    let marker = await ambiguousSend("race-0502", true);
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("send"), 2, "one replay");
    assert.equal(markerCount(marker), 1, "no second message");
    assert.equal(deliveries().at(-1)!.state, "sent");
    const keys = ch.calls.filter((c) => c.op === "send").map((c) => c.namespace);
    assert.deepEqual(keys, ["ns-1", "ns-1"]);

    // Not applied: the replay applies it exactly once.
    await tool(h, "manual_annotations", { sessionId });
    ch.setState("ct-1", "idle");
    marker = await ambiguousSend("race-0503", false);
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("send"), 4);
    assert.equal(markerCount(marker), 1);
    assert.equal(deliveries().at(-1)!.state, "sent");
  });

  it("ambiguous send, then a new sign-in: the old key means nothing to T3, so only evidence decides", async () => {
    const r = await sendPrompt(h, note("race-0601", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    await tool(h, "manual_annotations", { sessionId });
    ch.setState("ct-1", "idle");

    // Not applied, thread unchanged: evidence of non-delivery, so exactly one new send under the new sign-in.
    let marker = await ambiguousSend("race-0602", false);
    ch.setNamespace("ns-2");
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("send"), 2);
    assert.equal(ch.calls.filter((c) => c.op === "send").at(-1)!.namespace, "ns-2");
    assert.equal(markerCount(marker), 1);
    assert.equal(deliveries().at(-1)!.state, "sent");

    // Not applied, but the user typed in the thread meanwhile: no proof either way, so no resend.
    await tool(h, "manual_annotations", { sessionId });
    ch.setState("ct-1", "idle");
    marker = await ambiguousSend("race-0603", false);
    ch.touch("ct-1");
    ch.setNamespace("ns-3");
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("send"), 3, "no blind retry");
    assert.deepEqual(deliveries().at(-1), {
      kind: "send",
      state: "failed",
      reason: "delivery_unconfirmed",
    });

    // Applied, then a new sign-in: the marker is in the thread, recovered without any send.
    ch.setState("ct-1", "idle");
    marker = await ambiguousSend("race-0604", true);
    ch.setNamespace("ns-4");
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("send"), 4);
    assert.equal(markerCount(marker), 1);
    assert.equal(deliveries().at(-1)!.state, "sent");
  });

  it("a replay that fails definitely stays unconfirmed: a later sign-in still goes through evidence", async () => {
    const r = await sendPrompt(h, note("race-0701", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    await tool(h, "manual_annotations", { sessionId });
    ch.setState("ct-1", "idle");
    const marker = await ambiguousSend("race-0702", true);
    // The replay is refused before reaching T3 (e.g. the sign-in was revoked meanwhile).
    const gate = ch.pause("send");
    const run = h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    await gate.reached.promise;
    gate.release.resolve({
      apply: false,
      fail: HostError.make({ code: "host_auth_required", message: "revoked", ambiguous: false }),
    });
    await run;

    const row = h.app.db.get<{ state: string; reason: string; unconfirmed: number }>(
      "SELECT state, reason, unconfirmed FROM deliveries ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )!;

    assert.deepEqual({ ...row }, { state: "held", reason: "host_auth_required", unconfirmed: 1 });
    ch.setNamespace("ns-2");
    h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 2, "no send under the new sign-in: the marker proves delivery");
    assert.equal(markerCount(marker), 1);
    assert.equal(deliveries().at(-1)!.state, "sent");
  });

  it("ambiguous start: the same sign-in replays the launch; after a new sign-in only a unique title match binds", async () => {
    const r = await sendPrompt(h, note("race-0801", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    let gate = ch.pause("start");
    let run = h.app.dispatcher.runOnce();
    await gate.reached.promise;
    gate.release.resolve({
      apply: true,
      fail: HostError.make({ code: "host_timeout", message: "timed out", ambiguous: true }),
    });
    await run;
    // A copy carrying the same session marker does not matter: the receipt names the thread.
    ch.addThread("ct-copy", LOCUS, `Nomad: Locus [${sessionId}] (copy)`);
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("start"), 2, "one replay");
    assert.equal(ch.threads.size, 2, "no second thread from Manual");
    assert.equal(session(sessionId).thread_id, "ct-1");

    const r2 = await sendPrompt(
      h,
      { ...note("race-0802"), target: { pageKey: "pk_race2", projectKey: "locus" } },
      locusWireframePng(),
    );

    const s2 = r2.body.prompt.sessionId as string;
    gate = ch.pause("start");
    run = h.app.dispatcher.runOnce();
    await gate.reached.promise;
    gate.release.resolve({
      apply: true,
      fail: HostError.make({ code: "host_timeout", message: "timed out", ambiguous: true }),
    });
    await run;
    // A copy with the same title but without the delivery marker is not evidence.
    ch.addThread("ct-copy2", LOCUS, `Nomad: Locus [${s2}] (copy)`);
    ch.setNamespace("ns-2");
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("start"), 3, "no launch under the new sign-in");

    const launched = [...ch.threads.entries()].find(
      ([, t]) => t.title === `Nomad: Locus [${s2}]`,
    )![0];

    assert.equal(
      session(s2).thread_id,
      launched,
      "bound by title + delivery marker, not by title alone",
    );

    // Two threads with the title and the marker (e.g. a fork): never guessed between.
    const r3 = await sendPrompt(
      h,
      { ...note("race-0803"), target: { pageKey: "pk_race3", projectKey: "locus" } },
      locusWireframePng(),
    );

    const s3 = r3.body.prompt.sessionId as string;
    gate = ch.pause("start");
    run = h.app.dispatcher.runOnce();
    await gate.reached.promise;
    gate.release.resolve({
      apply: true,
      fail: HostError.make({ code: "host_timeout", message: "timed out", ambiguous: true }),
    });
    await run;
    const real = [...ch.threads.entries()].find(([, t]) => t.title === `Nomad: Locus [${s3}]`)!;
    ch.addThread("ct-fork", LOCUS, `Nomad: Locus [${s3}] (fork)`);
    ch.threads.get("ct-fork")!.texts.push(...real[1].texts);
    ch.setNamespace("ns-3");
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(session(s3).thread_id, null, "not bound to a guess");
    assert.deepEqual(deliveries().at(-1), {
      kind: "start",
      state: "failed",
      reason: "delivery_unconfirmed",
    });
    assert.equal(session(s3).launch_blocked, 1);
    await sendPrompt(
      h,
      { ...note("race-0804"), target: { pageKey: "pk_race3" } },
      moveTotalUpArrowPng(),
    );
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("start"), 4, "the next note on that page never launches a second thread");
  });
});
