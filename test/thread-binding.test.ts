import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { moveTotalUpArrowPng } from "./fixtures/synth.ts";
import { deviceGet, mcp, sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";

const SECTIONS = [
  { id: "goal", title: "Goal", body: "Ship the expenses screen." },
  { id: "steps", title: "Steps", body: "1. Data model\n2. List view\n3. Total" },
];

const calls = (h: Harness, verb: string) => h.t3.read().calls.filter((c) => c.argv[1] === verb);

/**
 * A plan published from an ordinary, already running T3 thread (no Manual
 * session yet): the user explicitly asked the agent for Manual. The server
 * verifies the thread with `t3_thread_read` (project, archived, readOnly),
 * binds it, and the user's note on the plan wakes exactly that thread.
 */
describe("publishing from an existing T3 thread", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
    h.t3.write((s) => {
      const thread = (threadId: string, project: string, extra: Record<string, unknown> = {}) => ({
        threadId,
        title: `Chat ${threadId}`,
        project,
        status: "completed",
        pendingRequestCount: 0,
        messages: [
          { role: "user", text: "Let's plan the expenses screen. Put the plan on manual." },
        ],
        ...extra,
      });

      s.threads["thread-77"] = thread("thread-77", "proj-locus");
      s.threads["thread-88"] = thread("thread-88", "proj-atlas");
      s.threads["thread-99"] = thread("thread-99", "proj-locus", { archived: true });
      s.threads["thread-sub"] = thread("thread-sub", "proj-locus", { readOnly: true });
    });
  });
  after(async () => {
    await h.close();
  });

  const publish = (args: Record<string, unknown>) =>
    tool(h, "manual_publish", { title: "Expenses plan", sections: SECTIONS, ...args });

  it("manual_list exposes the host kind and allowlisted projects (keys and labels, no paths)", async () => {
    const { data } = await tool(h, "manual_list", {});
    assert.equal(data.host, "t3");
    assert.deepEqual(data.projects, [
      { key: "locus", label: "Locus" },
      { key: "atlas", label: "Atlas" },
    ]);
    assert.ok(!JSON.stringify(data).includes("proj-"), "T3 project ids stay on the server");
  });

  it("rejects every binding it cannot prove, before or without writing anything", async () => {
    const before = await tool(h, "manual_list", {});

    const expectError = async (args: Record<string, unknown>, code: string) => {
      const r = await publish(args);
      assert.equal(r.result.isError, true, JSON.stringify(args));
      assert.equal(r.data.error, code, JSON.stringify(args));
    };

    await expectError({}, "session_required");
    await expectError({ projectKey: "secret", threadId: "thread-77" }, "project_not_allowed");
    await expectError({ projectKey: "locus" }, "thread_required");
    await expectError({ projectKey: "locus", threadId: "--project" }, "invalid_thread_id");
    await expectError(
      { projectKey: "locus", threadId: "thread 77; rm -rf /" },
      "invalid_thread_id",
    );
    await expectError(
      { sessionId: "ses_x", projectKey: "locus", threadId: "thread-77" },
      "invalid_arguments",
    );
    await expectError(
      {
        projectKey: "locus",
        threadId: "thread-77",
        sections: [{ title: "x", body: "", figure: { width: 10, height: 10, shapes: [] } }],
      },
      "invalid_figure",
    );
    assert.equal(h.t3.read().calls.length, 0, "nothing above reached the host");

    await expectError({ projectKey: "locus", threadId: "thread-88" }, "thread_not_in_project"); // an Atlas thread
    await expectError({ projectKey: "atlas", threadId: "thread-77" }, "thread_not_in_project"); // a Locus thread
    await expectError({ projectKey: "locus", threadId: "thread-404" }, "thread_not_in_project");
    await expectError({ projectKey: "locus", threadId: "thread-7" }, "thread_not_in_project"); // prefix only
    await expectError({ projectKey: "locus", threadId: "thread-99" }, "thread_archived");
    await expectError({ projectKey: "locus", threadId: "thread-sub" }, "thread_read_only");
    h.t3.write((s) => (s.failNext = "error"));
    await expectError({ projectKey: "locus", threadId: "thread-77" }, "host_unavailable");
    h.t3.write((s) => (s.failNext = "garbage"));
    await expectError({ projectKey: "locus", threadId: "thread-77" }, "host_unavailable");

    // Only reads, with the agent's thread id as the only argument it controls.
    for (const c of h.t3.read().calls) {
      assert.equal(c.tool, "t3_thread_read");
      assert.deepEqual(Object.keys(c.args).sort(), [
        "limit",
        "maxCharsPerItem",
        "threadId",
        "view",
      ]);
    }

    assert.equal(
      (await mcp(h, "tools/list", undefined, h.deviceToken)).status,
      401,
      "device tokens cannot use MCP",
    );
    const { data } = await tool(h, "manual_list", {});
    assert.deepEqual(data.sessions, before.data.sessions, "no session or document was created");
    assert.equal(h.app.db.get<{ n: number }>("SELECT count(*) AS n FROM documents")?.n, 0);
    assert.equal(calls(h, "start").length + calls(h, "send").length, 0);
  });

  let sessionId = "";
  let documentId = "";

  it("binds a verified thread and publishes the plan", async () => {
    const r = await publish({ projectKey: "locus", threadId: "thread-77" });
    assert.equal(r.result.isError, undefined);
    sessionId = r.data.sessionId;
    documentId = r.data.documentId;
    assert.equal(r.data.revision, 1);
    const row = h.app.store.getSessionRow(sessionId)!;
    assert.equal(row.thread_id, "thread-77");
    assert.equal(row.project_key, "locus");
    assert.equal(row.wake_pending, 0);
    assert.equal(calls(h, "start").length, 0);

    // The same thread publishing again joins its session; another project is still refused.
    const again = await publish({
      projectKey: "locus",
      threadId: "thread-77",
      title: "Expenses plan, part 2",
    });

    assert.equal(again.data.sessionId, sessionId);
    const wrong = await publish({ projectKey: "atlas", threadId: "thread-77" });
    assert.equal(wrong.data.error, "thread_not_in_project");
  });

  it("the device sees the plan; a note on it wakes exactly that thread, without a new start", async () => {
    const docs = await deviceGet(h, "/v1/device/documents");
    assert.ok(docs.body.documents.some((d: { id: string }) => d.id === documentId));
    const view = await deviceGet(h, `/v1/device/documents/${documentId}/revisions/latest`);
    assert.deepEqual(
      view.body.revision.sections.map((s: { id: string }) => s.id),
      ["goal", "steps"],
    );

    const r = await sendPrompt(
      h,
      {
        clientId: "bind-note-0001",
        kind: "lasso",
        target: { pageKey: "pk_plan_steps", documentId, revision: 1, sectionId: "steps" },
        page: { fileKind: "NOTE", page: 1, width: 1404, height: 1872 },
        rect: { x: 80, y: 600, width: 400, height: 520 },
      },
      moveTotalUpArrowPng(),
    );

    assert.equal(r.status, 202);
    assert.equal(r.body.prompt.sessionId, sessionId);
    await h.app.dispatcher.runOnce();
    assert.equal(calls(h, "start").length, 0, "no new thread");
    const sends = calls(h, "send");
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.args.threadId, "thread-77");
    assert.equal(sends[0]!.args.mode, "queue");
    assert.match(sends[0]!.stdin!, /^manual-wake: v1$/m);
    assert.match(sends[0]!.stdin!, new RegExp(`^manual-session: ${sessionId}$`, "m"));
    assert.match(sends[0]!.stdin!, /"includePageImages": true/);

    const { data } = await tool(h, "manual_annotations", { sessionId, includePageImages: true });
    assert.equal(data.annotations.length, 1);
    assert.equal(data.annotations[0].target.sectionId, "steps");
    assert.equal(data.annotations[0].text, null);

    const upd = await tool(h, "manual_update", {
      documentId,
      baseRevision: 1,
      sections: [SECTIONS[0], { ...SECTIONS[1], body: "1. Data model\n2. Total\n3. List view" }],
      resolves: [r.body.prompt.id],
      note: "Total before the list",
    });

    assert.equal(upd.data.revision, 2);
    assert.equal(
      (await deviceGet(h, `/v1/device/prompts/${r.body.prompt.id}`)).body.prompt.status,
      "resolved",
    );
  });
});

describe("publishing without a host (agentHost none)", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness({ host: "none" });
  });
  after(async () => {
    await h.close();
  });

  it("accepts an allowlisted project alone; refuses a thread it cannot verify", async () => {
    const refused = await tool(h, "manual_publish", {
      projectKey: "locus",
      threadId: "thread-1",
      title: "P",
      sections: SECTIONS,
    });

    assert.equal(refused.data.error, "thread_binding_unavailable");

    const ok = await tool(h, "manual_publish", {
      projectKey: "locus",
      title: "P",
      sections: SECTIONS,
    });

    assert.equal(ok.data.revision, 1);
    assert.equal(h.app.store.getSessionRow(ok.data.sessionId)!.thread_id, null);
    assert.equal((await tool(h, "manual_list", {})).data.host, "none");
    assert.equal(h.t3.read().calls.length, 0);
  });
});
