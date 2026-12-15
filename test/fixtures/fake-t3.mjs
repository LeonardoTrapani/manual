#!/usr/bin/env node
// Stand-in for the `t3` CLI. Mirrors the JSON shapes printed by the official
// apps/server/src/cli/thread.ts (start: ThreadLaunchResult, send:
// OrchestratorMcpThreadSendResult, show: {thread, messages, error},
// list: OrchestratorMcpThreadListItem[]). State lives in the JSON file given as
// the first argument; every invocation is appended to state.calls.
import { readFileSync, writeFileSync } from "node:fs";

const [statePath, ...argv] = process.argv.slice(2);
const state = JSON.parse(readFileSync(statePath, "utf8"));
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));
const stdin = () => {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
};

if (argv.includes("--help")) {
  console.log("USAGE\n  t3 thread <sub> [flags]\nFLAGS\n  --json  Print JSON instead of text.");
  process.exit(0);
}

const [, sub] = argv;
const flags = {};
const positionals = [];
for (let i = 2; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--json") flags.json = true;
  else if (a.startsWith("--")) flags[a.slice(2)] = argv[++i];
  else positionals.push(a);
}
const input = positionals.at(-1) === "-" ? stdin() : null;
state.calls.push({ argv, stdin: input });

const fail = state.failNext;
if (fail === "spawn-error-like") {
  state.failNext = null;
  save();
  console.error("Error: server not running");
  process.exit(1);
}
if (fail === "garbage") {
  // Exit 0 with output that is not the documented JSON.
  state.failNext = null;
  save();
  console.log("Thread list unavailable (maintenance)");
  process.exit(0);
}
if (fail === "hang") {
  state.failNext = null;
  save();
  setTimeout(() => {}, 60_000);
} else {
  const detail = (t) => ({
    threadId: t.threadId,
    projectId: "project-fake",
    title: t.title,
    createdBy: "user",
    creationSource: "cli",
    status: t.status,
    latestRunId: `run-${t.messages.length}`,
    activeRunId: t.status === "running" ? `run-${t.messages.length}` : null,
    providerInstanceId: "claude",
    model: "fake-model",
    runtimeMode: "full-access",
    interactionMode: "default",
    linkedPullRequest: null,
    titleRegeneration: null,
    branch: null,
    worktreePath: null,
    parentThreadId: null,
    relationshipToParent: null,
    readOnly: false,
    runCount: t.messages.length,
    itemCount: t.messages.length,
    pendingRequestCount: t.pendingRequestCount ?? 0,
    archived: t.archived ?? false,
    settled: false,
    settledAt: null,
    snoozed: false,
    snoozedUntil: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  });

  if (sub === "start") {
    const threadId = `thread-${++state.nextId}`;
    state.threads[threadId] = {
      threadId,
      title: flags.title,
      project: positionals[0],
      status: "running",
      pendingRequestCount: 0,
      messages: [{ role: "user", text: input }],
    };
    save();
    console.log(JSON.stringify({ threadId, projectId: "project-fake", runId: `run-1` }));
  } else if (sub === "send") {
    const t = state.threads[positionals[0]];
    if (!t) {
      console.error(`Thread ${positionals[0]} not found`);
      process.exit(1);
    }
    if (t.pendingQuestion) {
      // Like the real CLI: a thread waiting on a question gets the message as its answer.
      t.pendingQuestion = false;
      t.pendingRequestCount = 0;
      (t.answers ??= []).push(input);
      save();
      console.log(JSON.stringify({ threadId: t.threadId, requestId: "req-1", delivery: "answered" }));
      process.exit(0);
    }
    t.messages.push({ role: "user", text: input });
    const delivery = t.status === "running" ? "queued" : "started";
    if (t.status !== "running") t.status = "running";
    save();
    if (fail === "exit-after-send") {
      state.failNext = null;
      save();
      console.error("connection lost");
      process.exit(1);
    }
    console.log(
      JSON.stringify({
        threadId: t.threadId,
        messageId: `msg-${t.messages.length}`,
        runId: `run-${t.messages.length}`,
        status: delivery === "queued" ? "queued" : "starting",
        delivery,
      }),
    );
  } else if (sub === "show") {
    const t = state.threads[positionals[0]];
    if (!t) {
      console.error(`Thread ${positionals[0]} not found`);
      process.exit(1);
    }
    save();
    console.log(
      JSON.stringify({
        thread: detail(t),
        messages: t.messages.slice(-Number(flags.messages ?? 10)).map((m, i) => ({ role: m.role, runId: `run-${i}`, text: m.text })),
        error: null,
      }),
    );
  } else if (sub === "list") {
    save();
    const list = Object.values(state.threads)
      .filter((t) => t.project === flags.project)
      .map((t) => ({ ...detail(t), waitingForInput: (t.pendingRequestCount ?? 0) > 0 }));
    console.log(JSON.stringify(list));
  } else {
    console.error(`unknown subcommand ${sub}`);
    process.exit(2);
  }
}
