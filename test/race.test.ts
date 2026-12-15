import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HostError } from "../src/agentHost.ts";
import { makeControlledHost, type ControlledHost } from "./fixtures/controlledHost.ts";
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
    h.app.db.all<{ kind: string; state: string; reason: string | null }>(
      "SELECT kind, state, reason FROM deliveries ORDER BY created_at, rowid",
    ).map((d) => ({ ...d }));

  it("agent reads while start is in flight: the next note still wakes the thread", async () => {
    const r = await sendPrompt(h, note("race-0001", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    const gate = ch.pause("start");
    const run = h.app.dispatcher.runOnce(); // not awaited, like kick()
    await gate.reached.promise;
    // The new agent reads before `t3 thread start` has returned.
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
    assert.deepEqual(deliveries().at(-1), { kind: "send", state: "held", reason: "agent_busy" }, "follow-up waits for idle");
    const view = (await deviceGet(h, `/v1/device/prompts/${late.body.prompt.id}`)).body.prompt;
    assert.equal(view.status, "queued");

    ch.setState("ct-1", "idle");
    h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 2, "race-0103 is not stranded");
    const { data } = await tool(h, "manual_annotations", { sessionId });
    assert.deepEqual(data.annotations.map((a: { id: string }) => a.id), [late.body.prompt.id]);
  });

  it("no early read: notes coalesce until the agent reads the wake-up", async () => {
    const r = await sendPrompt(h, note("race-0201", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    assert.equal(session(sessionId).wake_pending, 1);
    ch.setState("ct-1", "idle");
    const extra = await sendPrompt(h, note("race-0202"), moveTotalUpArrowPng());
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 0, "the agent will read this note with the unread wake-up");
    assert.equal((await deviceGet(h, `/v1/device/prompts/${extra.body.prompt.id}`)).body.prompt.status, "queued");
    const { data } = await tool(h, "manual_annotations", { sessionId });
    assert.equal(data.annotations.length, 2);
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
    ch.failStatus(new HostError({ code: "host_failed", message: "t3 thread show exited with 1", detail: "secret stderr", ambiguous: false }));
    h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
    await h.app.dispatcher.runOnce();
    assert.equal(deliveries().at(-1)!.reason, "host_failed");
    assert.ok(!JSON.stringify((await deviceGet(h, `/v1/device/sessions/${sessionId}`)).body).includes("secret stderr"));
    assert.equal(ch.count("send"), 0);
    ch.failStatus(null);
    ch.setState("ct-1", "idle");
    h.app.db.run("UPDATE deliveries SET next_attempt_at = 0 WHERE state = 'held'");
    await h.app.dispatcher.runOnce();
    await h.app.dispatcher.runOnce();
    assert.equal(ch.count("send"), 1);
  });

  it("ambiguous send: resend only when the thread provably did not move", async () => {
    const r = await sendPrompt(h, note("race-0501", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    await h.app.dispatcher.runOnce();
    await tool(h, "manual_annotations", { sessionId });
    ch.setState("ct-1", "idle");
    const ambiguous = new HostError({ code: "host_timeout", message: "t3 thread send timed out", ambiguous: true });

    // Not applied, thread unchanged: evidence of non-delivery, so exactly one resend.
    await sendPrompt(h, note("race-0502"), moveTotalUpArrowPng());
    let gate = ch.pause("send");
    let run = h.app.dispatcher.runOnce();
    await gate.reached.promise;
    gate.release.resolve({ apply: false, fail: ambiguous });
    await run;
    assert.deepEqual(deliveries().at(-1), { kind: "send", state: "dispatching", reason: "host_timeout" });
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("send"), 2);
    assert.equal(deliveries().at(-1)!.state, "sent");

    // Not applied, but the user typed in the thread meanwhile: no proof either way, so no resend.
    await tool(h, "manual_annotations", { sessionId });
    ch.setState("ct-1", "idle");
    await sendPrompt(h, note("race-0503"), moveTotalUpArrowPng());
    gate = ch.pause("send");
    run = h.app.dispatcher.runOnce();
    await gate.reached.promise;
    gate.release.resolve({ apply: false, fail: ambiguous });
    await run;
    ch.touch("ct-1");
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("send"), 3, "no blind retry");
    assert.deepEqual(deliveries().at(-1), { kind: "send", state: "failed", reason: "delivery_unconfirmed" });

    // Applied, then the call failed: the marker is found, the delivery is recovered without a resend.
    await sendPrompt(h, note("race-0504"), moveTotalUpArrowPng());
    gate = ch.pause("send");
    run = h.app.dispatcher.runOnce();
    await gate.reached.promise;
    gate.release.resolve({ apply: true, fail: ambiguous });
    await run;
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("send"), 4);
    assert.equal(deliveries().at(-1)!.state, "sent");
  });

  it("ambiguous start: binds only a unique match, never guesses between several", async () => {
    const r = await sendPrompt(h, note("race-0601", "locus"), locusWireframePng());
    const sessionId = r.body.prompt.sessionId as string;
    const gate = ch.pause("start");
    const run = h.app.dispatcher.runOnce();
    await gate.reached.promise;
    gate.release.resolve({ apply: true, fail: new HostError({ code: "host_timeout", message: "timed out", ambiguous: true }) });
    await run;
    // A second thread carrying the same session marker (e.g. a copy) makes the match ambiguous.
    ch.addThread("ct-copy", "/srv/projects/locus", `Nomad: Locus [${sessionId}] (copy)`);
    await h.app.dispatcher.runOnce({ staleDispatchMs: 0 });
    assert.equal(ch.count("start"), 1, "no second start");
    assert.equal(session(sessionId).thread_id, null, "not bound to a guess");
    assert.deepEqual(deliveries().at(-1), { kind: "start", state: "failed", reason: "delivery_unconfirmed" });
  });
});
