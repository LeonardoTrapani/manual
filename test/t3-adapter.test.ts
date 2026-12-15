import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Effect, Result } from "effect";
import { findThreadInProject, findThreadsByTitle, makeT3Host, statusFromT3Show, threadsFromT3List } from "../src/agentHost.ts";
import { makeFakeT3 } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "manual-t3-"));
const fake = makeFakeT3(dir);
const host = makeT3Host({ kind: "t3", command: fake.command, baseDir: "/opt/t3home", timeoutMs: 5_000 });

describe("T3 CLI adapter (documented `t3 thread` host scripts)", () => {
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("start: flags before positionals, message on stdin, threadId parsed from ThreadLaunchResult", async () => {
    const r = await Effect.runPromise(host.start({ project: "/srv/projects/locus", title: "Nomad: Locus [ses_1]", message: "hello\nmanual-delivery: dlv_1" }));
    assert.equal(r.threadId, "thread-1");
    const call = fake.read().calls[0]!;
    assert.deepEqual(call.argv, [
      "thread", "start", "--title", "Nomad: Locus [ses_1]", "--json", "--base-dir", "/opt/t3home", "/srv/projects/locus", "-",
    ]);
    assert.equal(call.stdin, "hello\nmanual-delivery: dlv_1");
  });

  it("send: queues to the thread with the message on stdin", async () => {
    const r = await Effect.runPromise(host.send({ threadId: "thread-1", message: "again" }));
    assert.equal((r.raw as { delivery: string }).delivery, "queued");
    assert.deepEqual(fake.read().calls[1]!.argv, ["thread", "send", "--json", "--base-dir", "/opt/t3home", "thread-1", "-"]);
  });

  it("status: reads OrchestratorMcpThreadDetail and user messages", async () => {
    const s = await Effect.runPromise(host.status("thread-1"));
    assert.equal(s.state, "busy");
    assert.deepEqual(s.recentUserTexts, ["hello\nmanual-delivery: dlv_1", "again"]);
    assert.ok(s.fingerprint && JSON.parse(s.fingerprint).itemCount === 2, "progress fingerprint from the thread detail");
  });

  it("listThreads: `t3 thread list --project <configured> --json`, title and exact-id lookups", async () => {
    assert.deepEqual(await Effect.runPromise(findThreadsByTitle(host, "/srv/projects/locus", "[ses_1]")), ["thread-1"]);
    assert.deepEqual(await Effect.runPromise(findThreadsByTitle(host, "/srv/projects/locus", "[ses_2]")), []);
    const hit = await Effect.runPromise(findThreadInProject(host, "/srv/projects/locus", "thread-1"));
    assert.deepEqual(hit, { threadId: "thread-1", title: "Nomad: Locus [ses_1]", archived: false });
    assert.equal(await Effect.runPromise(findThreadInProject(host, "/srv/projects/atlas", "thread-1")), null, "other project");
    assert.equal(await Effect.runPromise(findThreadInProject(host, "/srv/projects/locus", "thread-")), null, "exact match only");
    const call = fake.read().calls.at(-1)!;
    assert.deepEqual(call.argv, ["thread", "list", "--project", "/srv/projects/locus", "--json", "--base-dir", "/opt/t3home"]);
  });

  it("listThreads fails closed on output that is not the documented array", async () => {
    fake.write((s) => (s.failNext = "garbage"));
    const r = await Effect.runPromise(Effect.result(host.listThreads("/srv/projects/locus")));
    assert.ok(Result.isFailure(r) && r.failure.code === "host_invalid_output");
    assert.equal(threadsFromT3List({ threads: [] }), null);
    assert.equal(threadsFromT3List([{ threadId: 1, title: "x" }]), null);
    assert.deepEqual(threadsFromT3List([]), []);
  });

  it("maps official run statuses and pending requests", () => {
    const show = (thread: Record<string, unknown>) => statusFromT3Show({ thread, messages: [], error: null });
    for (const status of ["preparing", "queued", "starting", "running"]) assert.equal(show({ status, pendingRequestCount: 0 }).state, "busy");
    for (const status of ["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back"]) {
      assert.equal(show({ status, pendingRequestCount: 0 }).state, "idle");
    }
    assert.equal(show({ status: "waiting", pendingRequestCount: 0 }).state, "needs_input");
    assert.equal(show({ status: "running", pendingRequestCount: 1 }).state, "needs_input", "approvals count too");
    assert.equal(show({ status: "running", pendingRequestCount: 0, pendingQuestionRequestIds: ["r1"] }).state, "needs_input");
    assert.equal(statusFromT3Show("garbage").state, "unknown");
  });

  it("errors: missing binary is a definite failure; non-zero exit and timeout are ambiguous", async () => {
    const missing = makeT3Host({ kind: "t3", command: [join(dir, "no-such-t3")], baseDir: null, timeoutMs: 1_000 });
    const a = await Effect.runPromise(Effect.result(missing.send({ threadId: "t", message: "m" })));
    assert.ok(Result.isFailure(a) && a.failure.ambiguous === false);

    fake.write((s) => (s.failNext = "spawn-error-like"));
    const b = await Effect.runPromise(Effect.result(host.send({ threadId: "thread-1", message: "m" })));
    assert.ok(Result.isFailure(b) && b.failure.ambiguous === true);
    assert.ok(!b.failure.message.includes("server not running"), "stderr stays out of the safe message");
    assert.match(b.failure.detail ?? "", /server not running/);

    fake.write((s) => (s.failNext = "hang"));
    const quick = makeT3Host({ kind: "t3", command: fake.command, baseDir: null, timeoutMs: 300 });
    const c = await Effect.runPromise(Effect.result(quick.send({ threadId: "thread-1", message: "m" })));
    assert.ok(Result.isFailure(c) && c.failure.ambiguous === true && /timed out/.test(c.failure.message));
  });
});
