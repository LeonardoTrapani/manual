import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { it } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { ManualApiError } from "../build/test-dist/core/apiClient.js";
import * as core from "../build/test-dist/core/controller.js";
import { openTestPlan } from "./reviewFixtures.ts";

const simulator = createRequire(
  new URL("../../packages/supernote-simulator/package.json", import.meta.url),
);

const React = simulator("react");

const renderer = simulator("react-test-renderer");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Run App's real navigation and dismissal handlers with the simulator's React instance.
function loadView(name, controller) {
  const file = new URL(
    name === "App" ? "../App.tsx" : "../src/ui/" + name + (name === "theme" ? ".ts" : ".tsx"),
    import.meta.url,
  );

  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    fileName: file.pathname,
    compilerOptions: {
      jsx: ts.JsxEmit.React,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });

  const exports = {};

  const require = (id) => {
    const key = id.split("/").at(-1);

    if (id === "react") return React;

    if (id === "react-native")
      return new Proxy(
        { StyleSheet: { create: (styles) => styles } },
        { get: (obj, prop) => obj[prop] ?? prop },
      );

    if (id === "sn-plugin-lib") return { PluginManager: controller.panel };

    if (key === "controller")
      return {
        ...core,
        ManualController: class {
          constructor() {
            return controller;
          }
        },
      };

    if (key === "eventBus") return { hostActionQueue: controller.events };

    if (key === "supernoteBridge") return new Proxy({}, { get: () => () => ({}) });

    if (key === "recentSends" || id.includes("/core/"))
      return createRequire(import.meta.url)(
        "../build/test-dist/" + (key === "recentSends" ? "ui/" : "core/") + key + ".js",
      );

    return loadView(key, controller);
  };

  compileFunction(outputText, ["exports", "require"])(exports, require);

  return exports;
}

const refused = [
  { title: "Plan A", revision: 2, pages: [0, 2], message: "Review rejected." },
  { title: "Plan D", revision: 6, pages: [8], message: "Plan archived." },
];

const held = ["Plan C", "Plan E"].map((title, i) => ({
  title,
  clientId: title,
  revision: 3,
  latestRevision: 5,
  pages: [4 + i],
  state: "needs_confirmation",
}));

async function mount(t, extra, overrides = () => ({})) {
  const controller = new core.ManualController({}, {}, {});

  let snap = {
    ...controller.getSnapshot(),
    auth: { deviceId: "tablet", origin: "https://manual.test" },
    initialized: true,
    reviewRefusals: refused,
    reviewOutbox: held.map((item) => ({ ...item, pages: item.pages.map((page) => ({ page })) })),
    reviewFile: { title: "Open PDF", revision: 9 },
    ...extra,
  };

  let emit;
  const actions = [];
  let dispatch;

  const update = (patch) => {
    snap = { ...snap, ...patch };
    emit?.(snap);
  };

  Object.assign(controller, {
    events: {
      attach(handler) {
        dispatch = handler;

        return () => {};
      },
    },
    getSnapshot: () => snap,
    subscribe: (fn) => {
      emit = fn;
      fn(snap);

      return () => {};
    },
    init: async () => {},
    panel: { closePluginView: async () => actions.push("close") },
    openPlanForReview: async (_params, _isCurrent, onOpened) => {
      actions.push("open");
      onOpened();
    },
    checkPermissions: async () => ({}),
    refreshActivePage: async () => {},
    pollOnce: async () => {},
    clearBanner: () => update({ banner: null }),
    setErrorBanner: (text) => update({ banner: { kind: "error", text } }),
    clearReviewRefusals: () => update({ reviewRefusals: [] }),
    clearReviewNotice: () =>
      update({
        reviewNotice: null,
        reviewRefusals: snap.reviewNotice?.outcome === "error" ? [] : snap.reviewRefusals,
      }),
    flushOutbox: async () => update({ reviewOutbox: [] }),
    ...overrides(update),
  });
  const App = loadView("App", controller).default;
  let tree;
  await React.act(async () => {
    tree = renderer.create(React.createElement(App));
  });
  t.after(() => React.act(() => tree.unmount()));
  const text = (node) => (node.children ? node.children.map(text).join("") : node);

  return {
    update: (patch) => React.act(async () => update(patch)),
    hostAction: (type, panel) => React.act(async () => dispatch({ type, panel })),
    inForeground: () => controller.inForeground,
    life: async (state) => {
      await React.act(async () => dispatch({ type: "life_state", state }));

      return controller.reviewDeliveryActive;
    },
    remount: async () => {
      await React.act(async () => tree.unmount());
      assert.equal(controller.reviewDeliveryActive, false);

      await React.act(async () => {
        tree = renderer.create(React.createElement(App));
      });

      return controller.reviewDeliveryActive;
    },
    text: () => text(tree.root),
    label: (value) => tree.root.findAllByType("Text").find((node) => text(node) === value),
    press: async (label, index = 0) =>
      React.act(async () => {
        const button = tree.root.findAllByType("Pressable").filter((node) => text(node) === label)[
          index
        ];

        assert.ok(button, label);
        await button.props.onPress();
      }),
    snapshot: () => snap,
    actions,
  };
}

it("keeps every refusal and hold alongside the reviewed plan's receipt", async (t) => {
  const ui = await mount(t, {
    reviewNotice: { outcome: "sent", title: "Plan B", revision: 4, pages: [1], held, refused },
  });

  assert.match(ui.text(), /Plan B · v4/);
  assert.doesNotMatch(ui.text(), /Open PDF/);
  assert.match(ui.text(), /Plan A · v2.*1, 3.*Review rejected/);
  assert.match(ui.text(), /Plan D · v6.*9.*Plan archived/);
  assert.match(ui.text(), /Plan C · v3 → v5.*5.*Plan E · v3 → v5.*6/);
  await ui.press("Dismiss refusals");
  assert.equal(ui.snapshot().reviewRefusals.length, 0);
  assert.doesNotMatch(ui.text(), /Plan A/);
  assert.match(ui.text(), /Page 2 → My workspaceSent/);
});

it("shows refusals during confirmation for another plan", async (t) => {
  const ui = await mount(t, {
    reviewPrompt: {
      title: "Plan B",
      revision: 4,
      latestRevision: 5,
      reason: ["stale_revision"],
      readyPages: [0],
      unreadablePages: [],
      skippedPages: [],
    },
    reviewNotice: { outcome: "needs_confirmation", held, refused },
  });

  assert.match(ui.text(), /Plan A · v2/);
  assert.match(ui.text(), /Plan B/);
  assert.match(ui.text(), /Plan E · v3 → v5/);
  assert.doesNotMatch(ui.text(), /Open PDF/);
});

it("preserves standalone refusals through Sheet and Retry without a prompt", async (t) => {
  const ui = await mount(t, {
    reviewNotice: { outcome: "error", message: "Review rejected.", refused, pages: [0] },
  });

  await ui.press("‹ Back");
  await ui.press("Open Outbox");
  assert.match(ui.text(), /Plan archived/);
  await ui.press("Review details");
  await ui.press("‹ Back");
  assert.ok(ui.label("Outbox"));
  await ui.press("‹ Back");
  await ui.press("Open Outbox");
  await ui.press("Retry now");
  assert.match(ui.text(), /No pending sends/);
  assert.match(ui.text(), /Plan archived/);
});

it("does not consume an error banner behind a confirmation", async (t) => {
  const ui = await mount(t, {
    reviewRefusals: [],
    banner: { kind: "error", text: "Rejected" },
    reviewNotice: { outcome: "error", message: "Rejected", pages: [] },
    reviewPrompt: {
      title: "Plan B",
      revision: 4,
      reason: [],
      readyPages: [1],
      unreadablePages: [],
      skippedPages: [],
    },
  });

  assert.match(ui.text(), /Rejected/);
});

it("labels recent sends with each review's own plan", async (t) => {
  const documents = ["Plan A", "Plan B"].map((title) => ({ title, id: title, latestRevision: 2 }));
  const activePrompts = documents.map((doc) => ({ id: doc.id, status: "queued" }));

  const reviews = documents.map((doc, i) => ({
    id: doc.id,
    state: "submitted",
    documentId: doc.id,
    revision: i + 1,
    received: [0],
    prompts: [activePrompts[i]],
    resolvedRevision: null,
  }));

  const ui = await mount(t, { documents, activePrompts, reviews, reviewRefusals: [] });
  await ui.press("Open Outbox");
  assert.match(ui.text(), /Review · Plan A v1 · 1 page.*Review · Plan B v2 · 1 page/);
});

it("dismisses a multi-review rejection summary together with its refusals", async (t) => {
  const message = "2 reviews rejected: Plan A v2, Plan D v6.";

  const ui = await mount(t, {
    banner: { kind: "error", text: message },
    reviewNotice: { outcome: "error", message, refused, pages: [0] },
  });

  await ui.press("Dismiss refusals");
  assert.doesNotMatch(ui.text(), /Plan archived|reviews rejected|Review rejected/);
});

it("gives Dismiss a full-size secondary button and clears the banner", async (t) => {
  const ui = await mount(t, { banner: { kind: "error", text: "Refresh failed" } });
  const button = ui.label("Dismiss").parent;
  assert.equal(button.type, "Pressable");
  const { secondaryBtn, secondaryBtnText } = loadView("theme", {}).sharedStyles;
  assert.equal(button.props.style.backgroundColor, secondaryBtn.backgroundColor);
  assert.equal(button.props.style.borderColor, secondaryBtn.borderColor);
  assert.deepEqual(ui.label("Dismiss").props.style, secondaryBtnText);
  assert.ok(button.props.style?.minHeight >= 46);
  assert.ok(button.props.style.paddingHorizontal >= 14);
  await ui.press("Dismiss");
  assert.equal(ui.snapshot().banner, null);
});

it("shows awaiting confirmation as plain status text in the Outbox", async (t) => {
  const ui = await mount(t, {});
  await ui.press("Open Outbox");
  const status = ui.label("Awaiting confirmation");
  assert.ok(status);
  assert.equal(status.parent.type, "View");
  assert.ok(!status.parent.props.style.borderWidth && !status.props.style.borderWidth);
});

it("explains when an earlier erasure holds a redraw in Outbox", async (t) => {
  const review = { title: "Plan", documentId: "doc_one", revision: 1 };

  const ui = await mount(t, {
    reviewOutbox: [
      {
        ...review,
        clientId: "erase",
        state: "sending",
        sequence: 1,
        pages: [],
        cleared: [{ page: 1 }],
      },
      { ...review, clientId: "redraw", state: "pending", sequence: 2, pages: [{ page: 1 }] },
    ],
  });

  await ui.press("Details");
  assert.ok(ui.label("Waiting for an earlier review of this page to finish."));
  assert.doesNotMatch(ui.text(), /when you’re online/);
});

it("uses version language for section history and bindings", () => {
  const sheet = readFileSync(new URL("../src/ui/SheetView.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(
    sheet,
    /\b(?:revision|rev) (?:v\{|RETURNED)|SECTION REVISION|previous revision\./i,
  );
});

it("renders core messages for erased waiting reviews, outbox notices, refusals, and the 200-page limit", async (t) => {
  const cases = [
    {
      outcome: "queued_offline",
      banner: "warn",
      message:
        "Delivery unconfirmed: this review is saved on this device and Manual will retry while it is open. Removing it from Outbox stops the retries, but can't recall pages that may already have been sent.",
      pages: [0, 1],
    },
    {
      outcome: "file_changed",
      banner: "warn",
      message:
        "The waiting review was updated because erased pages no longer have ink. Nothing was sent.",
      pages: [],
    },
    {
      outcome: "nothing_to_send",
      banner: "info",
      message:
        "The waiting review was removed because its pages no longer have ink. Nothing was sent.",
      pages: [],
    },
    {
      outcome: "nothing_to_send",
      banner: "info",
      message:
        "The waiting review was removed because its pages no longer have ink, and nothing was sent. A saved review of page 2 may already have been sent and stays in Outbox.",
      pages: [],
    },
    {
      outcome: "nothing_to_send",
      banner: "info",
      message:
        "Nothing new to send. A saved review of pages 2, 4 may already have been sent and stays in Outbox.",
      pages: [],
    },
    {
      outcome: "nothing_to_send",
      banner: "info",
      message: "Nothing new to send. A review of pages 1, 3 is still waiting in Outbox.",
      pages: [],
    },
    {
      outcome: "already_sent",
      banner: "info",
      message:
        "All annotated pages of this plan were already sent. A saved review of page 3 may already have been sent and stays in Outbox.",
      pages: [0],
    },
    {
      outcome: "already_sent",
      banner: "info",
      message:
        "All annotated pages of this plan were already sent. A review of page 2 is still waiting in Outbox.",
      pages: [0],
    },
    {
      outcome: "error",
      banner: "warn",
      message:
        "This review has 201 marked pages. Up to 200 can be sent at once. Use Send this page for some pages, or send before marking more.",
      pages: [],
    },
  ];

  for (const item of cases) {
    const ui = await mount(t, {
      reviewRefusals: [],
      banner: { kind: item.banner, text: item.message },
      reviewNotice: {
        outcome: item.outcome,
        title: "Plan B",
        revision: 4,
        message: item.message,
        pages: item.pages,
      },
    });

    assert.ok(ui.text().includes(item.message), item.message);
    assert.equal(ui.snapshot().banner, null);
  }

  const singleRefusal = {
    title: "Plan A",
    revision: 2,
    pages: [0],
    message: "Not sent: Plan archived.",
  };

  const refusedUi = await mount(t, {
    reviewRefusals: [singleRefusal],
    banner: {
      kind: "error",
      text: `${singleRefusal.title} v${singleRefusal.revision}: ${singleRefusal.message}`,
    },
    reviewNotice: {
      outcome: "error",
      title: singleRefusal.title,
      revision: singleRefusal.revision,
      message: singleRefusal.message,
      pages: singleRefusal.pages,
    },
  });

  assert.match(refusedUi.text(), /Not sent \(1\).*Not sent: Plan archived\./);
  assert.equal(refusedUi.snapshot().banner, null);
  await refusedUi.press("Dismiss refusals");
  assert.doesNotMatch(refusedUi.text(), /Not sent: Plan archived\./);
});

it("opens on the latest document and reports an answer only after resolution", async (t) => {
  const snapshot = {
    auth: { token: "fake" },
    reviewRefusals: [],
    reviewOutbox: [],
    documents: [
      { id: "doc1", title: "Field guide", latestRevision: 2, kind: "pdf" },
      { id: "doc2", title: "Older plan", latestRevision: 3 },
    ],
    reviews: [{ documentId: "doc1", revision: 1, state: "submitted", resolvedRevision: 2 }],
  };

  const home = await mount(t, snapshot);
  assert.match(home.text(), /Field guidev2Open ›Review of v1 answered/);
  assert.match(home.text(), /Older planv3Open ›/);
  assert.doesNotMatch(home.text(), /Home|Documents|Sheet|⚙|Plans|Refresh|Sections|Outbox|Project/);
  await home.press("•••");
  assert.ok(home.label("Earlier versions"));

  const queued = await mount(t, {
    ...snapshot,
    reviewOutbox: [
      { clientId: "queued", documentId: "doc1", revision: 2, pages: [], state: "pending" },
    ],
  });

  assert.match(queued.text(), /Review of v2 queued on this deviceRetry/);
  assert.doesNotMatch(queued.text(), /answered/);
  await queued.press("Retry");
  assert.equal(queued.snapshot().reviewOutbox.length, 0);
});

it("shows every local page and the private recipient before the send action", async (t) => {
  const ui = await mount(t, {
    reviewRefusals: [],
    reviewOutbox: [],
    reviewPrompt: {
      title: "My notes.pdf",
      reason: ["local"],
      readyPages: Array.from({ length: 14 }, (_, i) => i * 2),
      unreadablePages: [],
      skippedPages: [],
    },
  });

  assert.ok(
    ui.label("Pages 1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27 → My workspace (private)"),
  );
  assert.match(ui.text(), /file name, SHA-256 digest, page count, and listed page images with ink/);
  assert.match(ui.text(), /The original PDF stays on this device.*Send reviewCancel/);
  assert.match(ui.text(), /Erasing local ink does not update earlier reviews/);
  assert.doesNotMatch(ui.text(), /v0|Sent/);
});

it("routes a held review on Home to Outbox and reserves Retry for pending work", async (t) => {
  const item = { ...held[0], documentId: "doc1", pages: [{ page: 4 }] };

  const home = {
    auth: { token: "fake" },
    reviewRefusals: [],
    documents: [{ id: "doc1", title: "Field guide", latestRevision: 5 }],
  };

  const ui = await mount(t, { ...home, reviewOutbox: [item] });
  assert.match(ui.text(), /Review of v3 needs confirmation/);
  assert.equal(ui.label("Retry"), undefined);
  await ui.press("Open Outbox");
  assert.match(ui.text(), /Awaiting confirmation/);
  assert.ok(ui.label("Retry now"));

  const pending = await mount(t, { ...home, reviewOutbox: [{ ...item, state: "pending" }] });
  assert.ok(pending.label("Retry"));
  assert.equal(pending.label("Open Outbox"), undefined);
  await pending.press("Retry");
  assert.deepEqual(pending.snapshot().reviewOutbox, []);
});

it("shows Sending only while the matching queued item is sending", async (t) => {
  const notice = { outcome: "queued_offline", title: "Plan", clientId: "one", pages: [3] };

  const queued = await mount(t, {
    busy: true,
    reviewNotice: notice,
    reviewRefusals: [],
    reviewOutbox: [
      { clientId: "other", state: "sending", pages: [] },
      { clientId: "one", state: "pending", pages: [] },
    ],
  });

  assert.ok(queued.label("Queued on this device"));
  assert.equal(queued.label("Sending"), undefined);

  const sending = await mount(t, {
    busy: false,
    reviewNotice: notice,
    reviewRefusals: [],
    reviewOutbox: [{ clientId: "one", state: "sending", pages: [] }],
  });

  assert.ok(sending.label("Sending"));
  assert.equal(sending.label("Queued on this device"), undefined);
});

it("offers Back to PDF only after saving, and closes without reopening the document", async (t) => {
  for (const [step, text] of [
    ["checking", "Checking…"],
    ["capturing", "Collecting…"],
    ["saving", "Saving…"],
  ]) {
    const ui = await mount(t, {
      reviewRefusals: [],
      reviewProgress: { step, pages: step === "checking" ? undefined : [1], done: 0, total: 1 },
    });

    assert.ok(ui.label(text));
    assert.match(ui.text(), /My workspace/);
    assert.equal(ui.label("Back to PDF"), undefined);
    assert.equal(ui.label("Sent"), undefined);
  }

  const ui = await mount(t, {
    reviewRefusals: [],
    reviewNotice: {
      outcome: "saved",
      clientId: "review",
      title: "Guide",
      revision: 1,
      pages: [1, 3, 5],
    },
    reviewOutbox: [
      {
        clientId: "review",
        state: "sending",
        pages: [{ uploaded: true }, { uploaded: false }, { uploaded: false }],
      },
    ],
  });

  assert.match(
    ui.text(),
    /Guide · v1Pages 2, 4, 6 → My workspaceSending page 2 of 3Saved on this device\./,
  );
  assert.equal(ui.label("Sent"), undefined);
  assert.equal(ui.label("Retry"), undefined);
  await ui.press("Back to PDF");
  assert.deepEqual(ui.actions, ["close"]);
  assert.equal(ui.snapshot().reviewNotice, null);
  assert.equal(ui.snapshot().reviewOutbox.length, 1);
});

it("keeps Retry and Back to PDF available while delivery is paused", async (t) => {
  const ui = await mount(t, {
    reviewRefusals: [],
    reviewNotice: { outcome: "queued_offline", clientId: "review", title: "Guide", pages: [0] },
    reviewOutbox: [{ clientId: "review", state: "pending", pages: [{}] }],
  });

  assert.ok(ui.label("Queued on this device"));
  assert.ok(ui.label("Retry"));
  assert.ok(ui.label("Back to PDF"));
  assert.equal(ui.label("Sending"), undefined);
});

it("resumes delivery when the panel remounts with the same controller", async (t) => {
  const ui = await mount(t, {});
  assert.equal(await ui.remount(), true);
});

it("keeps the active delivery alive on host Stop only until Unmount or Destroy", async (t) => {
  const ui = await mount(t, {});
  assert.equal(await ui.life(3), true);
  assert.equal(await ui.life(4), false);
  assert.equal(await ui.life(2), true);
  assert.equal(await ui.life(5), false);
});

it("shows the small Home sync status with the document and an enabled Open button", async (t) => {
  const ui = await mount(t, {
    auth: { deviceId: "test" },
    documents: [{ id: "doc_guide", title: "Field guide", latestRevision: 1 }],
    reviewRefusals: [],
    reviewOutbox: [],
    homeSync: "Syncing…",
  });

  assert.match(ui.text(), /ManualSyncing…•••✕Field guidev1Open ›/);
  await ui.press("•••");
  assert.doesNotMatch(ui.text(), /Syncing…/);
  await ui.press("‹ Back");
  await ui.press("Open ›");
  assert.deepEqual(ui.actions, ["open"]);
  assert.doesNotMatch(ui.text(), /Syncing…/);
});

async function mountPollingPanel(t, overrides = {}) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let polls = 0;

  const ui = await mount(
    t,
    {
      auth: { deviceId: "tablet", origin: "https://manual.test", token: "synthetic" },
      documents: [{ id: "doc_guide", title: "Field guide", latestRevision: 1 }],
      reviewRefusals: [],
      reviewOutbox: [],
    },
    () => ({
      pollOnce: async (opts) => {
        if (!opts) polls++;
      },
      sendGesture: async () => ({ outcome: "sent" }),
      ...overrides,
    }),
  );

  return {
    ui,
    tick: () => {
      const before = polls;
      t.mock.timers.tick(6_000);

      return polls - before;
    },
  };
}

for (const type of ["send_page", "send_lasso", "open_settings"]) {
  it(`restarts polling for ${type} after Open without Stop`, async (t) => {
    const { ui, tick } = await mountPollingPanel(t);
    assert.equal(tick(), 1);
    await ui.press("Open ›");
    assert.equal(ui.inForeground(), false);
    assert.equal(tick(), 0);
    await ui.hostAction(type);
    assert.equal(ui.inForeground(), true);
    assert.equal(tick(), 1);
  });
}

it("ends polling on SDK open success even when the host restarted the panel", async (t) => {
  const sdk = Promise.withResolvers();

  const { ui, tick } = await mountPollingPanel(t, {
    openPlanForReview: async (_params, _isCurrent, onOpened) => {
      await sdk.promise;
      onOpened();
    },
  });

  await ui.press("Open ›");
  await ui.life(2);
  assert.equal(tick(), 1);
  await React.act(async () => sdk.resolve());
  assert.equal(ui.inForeground(), false);
  assert.equal(tick(), 0);
});

it("keeps polling for a Send that arrived during a pending Open", async (t) => {
  const opening = Promise.withResolvers();
  const sendReview = t.mock.fn(async () => ({ outcome: "saved" }));

  const { ui, tick } = await mountPollingPanel(t, {
    openPlanForReview: () => opening.promise,
    sendReview,
  });

  await ui.press("Open ›");
  await ui.hostAction("send_review");
  assert.equal(sendReview.mock.callCount(), 1);
  await React.act(async () => opening.resolve());
  assert.equal(tick(), 1);
  assert.equal(ui.inForeground(), true);
});

for (const entry of ["list", "review", "Earlier versions", "Device", "outbox"]) {
  it(`goes directly to Pair with Manual from ${entry} on revocation`, async (t) => {
    const ui = await mount(t, {
      homeSync: "Syncing…",
      documents: [{ id: "doc_guide", title: "Field guide", latestRevision: 1 }],
      reviewOutbox: entry === "outbox" ? [{ ...held[0], pages: [] }] : [],
      reviewRefusals: [],
      reviewNotice:
        entry === "review"
          ? { outcome: "sent", pages: [1], title: "Field guide", revision: 1 }
          : null,
    });

    if (entry === "Earlier versions" || entry === "Device") {
      await ui.press("•••");
      await ui.press(entry + "›");
    }

    if (entry === "outbox") await ui.press("Open Outbox");

    await ui.update({ auth: { origin: "https://manual.test", deviceId: "tablet", revoked: true } });
    assert.match(ui.text(), /Access was revoked/);
    assert.doesNotMatch(ui.text(), /Syncing…|Open ›|•••|Field guide/);
    assert.ok(ui.label("Pair with Manual"));
    assert.ok(ui.label("Pair"));
    assert.ok(ui.label("Device code"));
    assert.ok(ui.label("Server address · HTTPS"));
    await ui.press("‹ Back");
    assert.ok(ui.label("Access revoked"));
    assert.doesNotMatch(ui.text(), /Syncing…|Open ›|Field guide/);
    await ui.press("Pair again");
    assert.ok(ui.label("Pair with Manual"));
  });
}

for (const failure of ["offline", "503"]) {
  it(`does not show Token revoked when a poll fails (${failure})`, async (t) => {
    const plan = await openTestPlan();

    t.after(() => plan.close());

    if (failure === "offline") {
      plan.server.offline = true;
    } else {
      t.mock.method(plan.controller.api, "listDocuments", async () => {
        throw new ManualApiError({ status: 503, code: "unavailable", message: "Unavailable" });
      });
    }

    await plan.controller.pollOnce();
    const ui = await mount(t, plan.controller.getSnapshot());
    assert.equal(ui.snapshot().auth.revoked, false);
    assert.doesNotMatch(ui.text(), /Token revoked|Access was revoked/);
  });
}

it("clears Token revoked after a fresh pairing replaces the revoked login", async (t) => {
  const plan = await openTestPlan();
  const { controller, server } = plan;

  t.after(() => plan.close());
  server.revokeCurrentToken();
  await controller.pollOnce();
  const revoked = controller.getSnapshot();
  let refresh;

  const ui = await mount(t, revoked, (update) => {
    refresh = () => update(controller.getSnapshot());

    return {};
  });

  assert.match(ui.text(), /Access was revoked/);
  assert.match(revoked.banner.text, /^Token revoked: pair again in Manual/);
  server.pairCode("AGAIN-3");
  await controller.pairDevice(server.origin, "AGAIN-3");
  await React.act(async () => refresh());
  assert.notEqual(ui.snapshot().auth.deviceId, revoked.auth.deviceId);
  assert.doesNotMatch(ui.text(), /Token revoked|Access was revoked/);
});

it("keeps expanded sections readable but disables opening notes during a resume check", async (t) => {
  const check = Promise.withResolvers();
  let hold = false;

  const ui = await mount(
    t,
    {
      initialized: true,
      auth: { deviceId: "tablet", origin: "https://manual.test" },
      reviewOutbox: [],
      reviewRefusals: [],
      documents: [{ id: "doc_notes", title: "Field Notes", latestRevision: 1 }],
      activeRevisionView: {
        documentId: "doc_notes",
        revision: 1,
        sections: [{ id: "player", title: "Audio player", annotations: [] }],
      },
    },
    () => ({
      refreshActivePage: async () => {
        if (hold) await check.promise;
      },
    }),
  );

  await ui.press("•••");
  await ui.press("Earlier versions›");
  await ui.press("Sections");
  assert.ok(ui.label("Audio player"));
  await ui.life(3);
  hold = true;
  await ui.life(2);
  assert.ok(ui.label("Hide sections"));
  assert.ok(ui.label("Audio player"));
  assert.ok(ui.label("Checking for updates…"));
  assert.equal(ui.label("Open section note").parent.props.disabled, true);
  await React.act(async () => check.resolve());
  assert.equal(ui.label("Checking for updates…"), undefined);
  assert.equal(ui.label("Open section note").parent.props.disabled, false);
  await ui.press("Hide sections");
  assert.ok(ui.label("Sections"));
  assert.equal(ui.label("Audio player"), undefined);
});

it("waits for the opening check before offering a cached section note", async (t) => {
  const check = Promise.withResolvers();
  const opened = [];

  const plan = (revision) => ({
    documents: [{ id: "doc_notes", title: "Field Notes", latestRevision: revision }],
    activeRevisionView: {
      documentId: "doc_notes",
      revision,
      sections: [{ id: "player", title: "Audio player", annotations: [] }],
    },
  });

  const ui = await mount(
    t,
    {
      initialized: true,
      auth: { deviceId: "tablet", origin: "https://manual.test" },
      reviewOutbox: [],
      reviewRefusals: [],
      ...plan(1),
    },
    (update) => ({
      refreshActivePage: async () => {
        await check.promise;
        update(plan(2));
      },
      openSectionForAnnotation: async (params) => opened.push(params.revision),
    }),
  );

  await ui.press("•••");
  await ui.press("Earlier versions›");
  await ui.press("Sections");
  assert.ok(ui.label("Open ›"));
  assert.equal(Boolean(ui.label("Open section note")), false);
  await React.act(async () => check.resolve());
  assert.deepEqual(opened, []);
  await ui.press("Open section note");
  assert.deepEqual(opened, [2]);
});

it("loads the requested plan after the opening check refreshes a different note", async (t) => {
  const check = Promise.withResolvers();
  const selected = [];

  const ui = await mount(
    t,
    {
      initialized: true,
      auth: { deviceId: "tablet", origin: "https://manual.test" },
      reviewOutbox: [],
      reviewRefusals: [],
      documents: [{ id: "doc_launch", title: "Launch", latestRevision: 1 }],
    },
    (update) => ({
      refreshActivePage: async () => {
        await check.promise;
        update({ activeRevisionView: { documentId: "doc_other", revision: 1 } });
      },
      loadDocument: async (documentId) => {
        selected.push(documentId);
        update({
          activeRevisionView: {
            documentId,
            revision: 1,
            sections: [{ id: "drafts", title: "Offline drafts", annotations: [] }],
          },
        });
      },
    }),
  );

  await ui.press("•••");
  await ui.press("Earlier versions›");
  await ui.press("Sections");
  assert.deepEqual(selected, []);
  await React.act(async () => check.resolve());
  assert.deepEqual(selected, ["doc_launch"]);
  assert.ok(ui.label("Offline drafts"));
});

it("remembers a Sections tap while a send is finishing without starting work early", async (t) => {
  const selected = [];
  let release;

  const ui = await mount(
    t,
    {
      busy: true,
      reviewOutbox: [],
      reviewRefusals: [],
      documents: [{ id: "doc_launch", title: "Launch", latestRevision: 1 }],
    },
    (update) => {
      release = () => update({ busy: false });

      return { loadDocument: async (id) => selected.push(id) };
    },
  );

  await ui.press("•••");
  await ui.press("Earlier versions›");
  assert.ok(ui.label("Open ›").parent.props.disabled);
  assert.ok(!ui.label("Sections").parent.props.disabled);
  await ui.press("Sections");
  assert.ok(ui.label("Sections…"));
  assert.deepEqual(selected, []);
  await React.act(async () => release());
  assert.deepEqual(selected, ["doc_launch"]);
});

it("lists rapid arrivals by latest update, opens each ID and retains every previous version", async (t) => {
  const calls = [];
  const title = "Delivery architecture with detailed notes about the final delivery step";

  const docs = [
    { id: "emails", title: "Order emails", latestRevision: 1, updatedAt: "2026-01-01T10:00:01Z" },
    { id: "delivery", title, latestRevision: 2, updatedAt: "2026-01-01T10:00:02Z", kind: "pdf" },
    {
      id: "delivery",
      title: "First draft",
      latestRevision: 1,
      updatedAt: "2026-01-01T10:00:00Z",
      kind: "pdf",
    },
  ];

  const ui = await mount(t, { documents: docs, reviewOutbox: [], reviewRefusals: [] }, () => ({
    openPlanForReview: async (params) => calls.push(params),
  }));

  assert.equal(ui.text(), "Manual•••✕" + title + "v2Open ›Order emailsv1Open ›");
  assert.equal(ui.label(title).props.numberOfLines, undefined);
  await ui.press("Open ›");
  await ui.press("Open ›", 1);
  await ui.press("•••");
  assert.equal(ui.label("Send this page"), undefined);
  await ui.press("Earlier versions›");
  await ui.press("Open v1");
  assert.deepEqual(calls, [
    { documentId: "delivery", revision: 2 },
    { documentId: "emails", revision: 1 },
    { documentId: "delivery", revision: 1 },
  ]);
});

it("keeps local PDFs on a cold offline list and opens the saved revision", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  plan.server.offline = true;
  const controller = await plan.restart();
  await controller.pollOnce();
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.documents.length, 0);
  const local = snapshot.localPlans[0];
  let opening;

  const ui = await mount(t, snapshot, () => ({
    openPlanForReview: (params) => {
      opening = controller.openPlanForReview(params);

      return opening;
    },
  }));

  assert.ok(ui.label(local.title));
  await ui.press("Open ›");
  await React.act(async () => {
    const opened = await opening;
    assert.equal(opened.offline, true);
    assert.equal(opened.path, local.path);
  });
});

it("keeps unmatched drafts actionable, with safe local removal after re-pair", async (t) => {
  const draft = {
    ...held[0],
    title: "Shipping schedule",
    documentId: "absent",
    state: "pending",
    pages: [{ page: 0 }],
  };

  const removed = [];
  const retry = t.mock.fn(async () => {});

  const ui = await mount(t, { reviewOutbox: [draft], reviewRefusals: [] }, () => ({
    flushOutbox: retry,
    dismissReviewOutboxItem: async (id) => removed.push(id),
  }));

  assert.match(ui.text(), /Shipping schedule · Review of v3 queued on this deviceRetry/);
  await ui.press("Retry");
  assert.deepEqual(retry.mock.calls[0].arguments, [true]);
  await ui.update({ reviewOutbox: [{ ...draft, state: "blocked_origin_mismatch" }] });
  assert.match(ui.text(), /blocked after pairing again/);
  assert.equal(ui.label("Retry"), undefined);
  await ui.press("Details");
  assert.equal(ui.label("Retry now"), undefined);
  await ui.press("Remove from outbox");
  assert.match(ui.text(), /PDF and your ink stay on this device/);
  await ui.press("Cancel");
  assert.deepEqual(removed, []);
  await ui.press("Remove from outbox");
  await ui.press("Remove");
  assert.deepEqual(removed, [draft.clientId]);
  assert.equal(retry.mock.callCount(), 1);
});

it("offers a page action only for the current page and sends only on explicit tap", async (t) => {
  const send = t.mock.fn(async () => ({ outcome: "sent" }));

  const ui = await mount(
    t,
    {
      activePage: { fileKind: "DOC", slotKey: "slot", page: 0 },
      reviewFile: null,
      reviewOutbox: [],
      reviewRefusals: [],
    },
    () => ({ sendGesture: send }),
  );

  await ui.press("•••");
  assert.equal(send.mock.callCount(), 0);
  await ui.press("Send this page›");
  assert.deepEqual(send.mock.calls[0].arguments, ["page", { expectedSlotKey: "slot" }]);
  await ui.press("‹ Back");
  assert.ok(ui.label("Earlier versions"));
  assert.equal(send.mock.callCount(), 1);
});

it("keeps read receipts in Recent sends and only reports an answer with a resolved revision", async (t) => {
  const review = {
    id: "review",
    documentId: "emails",
    revision: 1,
    state: "submitted",
    prompts: [{ id: "one", status: "queued" }],
    received: [0],
    resolvedRevision: null,
  };

  const ui = await mount(t, {
    documents: [{ id: "emails", title: "Order emails", latestRevision: 2 }],
    reviewOutbox: [],
    reviewRefusals: [],
    reviews: [review],
  });

  assert.ok(ui.label("Review of v1 sent"));
  const sent = ui.label("Review of v1 sent").children.join("");
  await ui.update({ activePrompts: [{ id: "one", status: "seen" }] });
  assert.ok(ui.label("Review of v1 sent"));
  assert.equal(ui.label("Review of v1 answered"), undefined);
  await ui.press("Review of v1 sent");
  assert.ok(ui.label("Read by agent"));
  const read = ui.label("Read by agent").children.join("");
  await ui.press("‹ Back");
  await ui.update({ activePrompts: [{ id: "one", status: "resolved" }] });
  assert.ok(ui.label("Review of v1 sent"));
  assert.equal(ui.label("Review of v1 answered"), undefined);
  await ui.update({ reviews: [{ ...review, resolvedRevision: 2 }] });
  assert.ok(ui.label("Review of v1 answered"));
  const answered = ui.label("Review of v1 answered").children.join("");

  for (const path of ["../../docs/SETUP.md", "../../skills/manual/SKILL.md"]) {
    const guide = readFileSync(new URL(path, import.meta.url), "utf8").replace(/\s+/gu, " ");

    assert.ok(
      guide.includes(
        `The document row shows **${sent}** until a reply changes it to **${answered}**.`,
      ),
      path,
    );
    assert.ok(guide.includes(`Tap the status to see **${read}** in **Recent sends**.`), path);
  }
});

it("skips a cleared queued result when returning from Open Outbox, even from Review details", async (t) => {
  const reviewNotice = {
    outcome: "queued_offline",
    title: "Order emails",
    revision: 1,
    pages: [0],
  };

  const ui = await mount(t, {
    documents: [{ id: "emails", title: "Order emails", latestRevision: 1 }],
    reviewOutbox: [
      {
        clientId: "one",
        documentId: "emails",
        revision: 1,
        pages: [{ page: 0 }],
        title: "Order emails",
        state: "pending",
      },
    ],
    reviewRefusals: [],
    reviewNotice,
  });

  assert.ok(ui.label("Queued on this device"));
  await ui.press("Open Outbox");
  assert.ok(ui.label("Outbox"));
  assert.equal(ui.snapshot().reviewNotice, null);
  await ui.press("‹ Back");
  assert.ok(ui.label("•••"));
  assert.ok(ui.label("Review of v1 queued on this device"));
  assert.doesNotMatch(ui.text(), /Send this page|CURRENT SHEET|Open PDF/);
  await ui.press("Details");
  await ui.update({ reviewNotice });
  await ui.press("Review details");
  await ui.press("Open Outbox");
  assert.ok(ui.label("Outbox"));
  assert.equal(ui.snapshot().reviewNotice, null);
  await ui.press("‹ Back");
  assert.ok(ui.label("•••"));
  assert.ok(ui.label("Review of v1 queued on this device"));
});

it("returns from Open Device to the list after dismissing a revoked result", async (t) => {
  const ui = await mount(t, {
    auth: { deviceId: "tablet", revoked: true },
    reviewNotice: { outcome: "auth_required", title: "Order emails", revision: 1, pages: [] },
    reviewRefusals: [],
    reviewOutbox: [],
  });

  assert.ok(ui.label("Pair with Manual"));
  await ui.press("‹ Back");
  await ui.press("Review details");
  assert.ok(ui.label("Pair this device again"));
  await ui.press("Open Device");
  assert.ok(ui.label("Pair with Manual"));
  assert.equal(ui.snapshot().reviewNotice, null);
  await ui.press("‹ Back");
  assert.ok(ui.label("Access revoked"));
  assert.ok(ui.label("•••"));
  assert.doesNotMatch(ui.text(), /Send this page|CURRENT SHEET|Open PDF|Review details/);
});

for (const tab of ["sheet", "latest"]) {
  it(
    "routes an already revoked " + tab + " shortcut to pairing with the original banner",
    async (t) => {
      const ui = await mount(t, {
        auth: { deviceId: "tablet", revoked: true },
        reviewRefusals: [],
        reviewOutbox: [],
      });

      await ui.press("‹ Back");
      await ui.hostAction("shortcut_result", {
        tab,
        choices: [{ documentId: "delivery", title: "Delivery architecture" }],
      });
      assert.ok(ui.label("Pair with Manual"));
      assert.ok(
        ui.label("Token revoked: pair Nomad again in Manual, then send again from the PDF."),
      );
      assert.doesNotMatch(ui.text(), /Delivery architecture|Open PDF|Send this page/);
      await ui.press("‹ Back");
      assert.ok(ui.label("Access revoked"));
      assert.equal(ui.label("‹ Back"), undefined);
      assert.doesNotMatch(ui.text(), /Token revoked:/);
    },
  );
}

it("returns to Earlier versions after Recent sends and Current page and notes", async (t) => {
  const ui = await mount(t, {
    activePrompts: [{ id: "one", status: "seen", kind: "page" }],
    reviewOutbox: [],
    reviewRefusals: [],
  });

  await ui.press("•••");
  await ui.press("Earlier versions›");
  await ui.press("Recent sends");
  assert.ok(ui.label("Outbox"));
  await ui.press("‹ Back");
  assert.ok(ui.label("Earlier versions"));
  await ui.press("Current page and notes");
  assert.ok(ui.label("Open PDF"));
  await ui.press("‹ Back");
  assert.ok(ui.label("Earlier versions"));
  await ui.press("‹ Back");
  assert.ok(ui.label("Device"));
  await ui.press("‹ Back");
  assert.ok(ui.label("•••"));
});

it("orders server, saved and newer local revisions by publication, even after reopening an older PDF", () => {
  const { availablePlans } = loadView("PlansView", {});
  const first = "2026-01-01T10:00:00Z";
  const last = "2026-01-01T10:00:01Z";

  const localPlans = [
    { documentId: "emails", title: "Order emails", revision: 1, createdAt: first, updatedAt: last },
    {
      documentId: "delivery",
      title: "Delivery architecture",
      revision: 2,
      createdAt: last,
      updatedAt: first,
    },
  ];

  const documents = [
    { id: "emails", title: "Order emails", latestRevision: 1, updatedAt: first },
    { id: "delivery", title: "Delivery architecture", latestRevision: 2, updatedAt: last },
  ];

  for (const online of [
    documents,
    [],
    documents.slice(0, 1),
    documents.slice(1),
    [documents[0], { ...documents[1], latestRevision: 1, updatedAt: first }],
  ]) {
    assert.deepEqual(
      availablePlans({ localPlans, documents: online }).map(({ documentId, revision }) => [
        documentId,
        revision,
      ]),
      [
        ["delivery", 2],
        ["emails", 1],
      ],
    );
  }
});

it("opens only a verified local copy after revocation without contacting the server", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { controller, server } = plan;
  server.revokeCurrentToken();
  await controller.pollOnce();
  const requests = server.requests.length;
  const snapshot = controller.getSnapshot();
  const [recorded] = snapshot.localPlans;
  let opening;

  const ui = await mount(t, snapshot, () => ({
    openPlanForReview: (params) => {
      opening = controller.openPlanForReview(params);

      return opening;
    },
  }));

  assert.ok(ui.label("Pair with Manual"));
  assert.match(ui.text(), /Access was revoked/);
  assert.equal(ui.label("Open ›"), undefined);
  await ui.press("‹ Back");
  assert.ok(ui.label("Access revoked"));
  assert.ok(ui.label(recorded.title));
  await ui.press("Open ›");
  await React.act(async () => {
    const opened = await opening;
    assert.equal(opened.path, recorded.path);
    assert.equal(opened.offline, true);
  });
  await assert.rejects(
    controller.openPlanForReview({ documentId: recorded.documentId, revision: 2 }),
    /No verified copy/,
  );
  await assert.rejects(controller.openLatest(), /Pair this device/);
  assert.equal(server.requests.length, requests);
});

it("shows a local filename or destination on an unmatched page and selection without changing send metadata", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { controller } = plan;
  const target = { pageKey: "page", projectKey: "locus" };
  const page = { fileKind: "NOTE", page: 2 };
  const meta = { target, page };
  controller.state.bindings.slot = { pageKey: "page", notePath: "/Note/Shipping schedule.note" };
  controller.state.bindings.other = {
    pageKey: "other",
    projectLabel: "Delivery",
    notePath: "/Note/start.note",
  };
  const { deviceId, origin } = controller.getSnapshot().auth;
  controller.state.outbox = [
    { deviceId, origin, id: "one", state: "pending", kind: "page", meta },
    {
      deviceId,
      origin,
      id: "two",
      state: "pending",
      kind: "lasso",
      meta: { page, target: { pageKey: "other", sectionId: "opaque-section" } },
    },
    {
      deviceId: "old-tablet",
      origin,
      id: "three",
      state: "blocked_origin_mismatch",
      kind: "page",
      meta: {
        page,
        target: {
          pageKey: "other",
          sectionId: "opaque-section",
          projectKey: "opaque-project",
          documentId: "opaque-document",
        },
      },
    },
    {
      deviceId,
      origin,
      id: "four",
      state: "pending",
      kind: "lasso",
      meta: { page, target: { pageKey: "unbound", projectKey: "opaque-project" } },
    },
  ];

  const ui = await mount(t, controller.getSnapshot());
  assert.match(ui.text(), /Shipping schedule.note · Page 3 queued on this deviceRetry/);
  assert.match(ui.text(), /Delivery · Selection on page 3 queued on this deviceRetry/);
  assert.match(ui.text(), /Unlisted document · Page 3 blocked after pairing again/);
  assert.match(ui.text(), /Unlisted document · Selection on page 3 queued on this deviceRetry/);
  assert.doesNotMatch(ui.text(), /opaque-section|opaque-project|opaque-document/);
  assert.deepEqual(Object.keys(meta), ["target", "page"]);
  assert.equal(JSON.stringify(controller.state.outbox).includes("Shipping schedule"), false);
});

it("explains how to retry the menu action if the page changed before capture", async (t) => {
  const plan = await openTestPlan();
  t.after(() => plan.close());
  const { controller, host } = plan;
  const expectedSlotKey = (await controller.refreshActivePage()).slotKey;
  host.currentPage++;
  const result = await controller.sendGesture("page", { expectedSlotKey });
  assert.equal(result.outcome, "error");
  assert.equal(
    result.message,
    "The page changed. Go to the page you want and tap ••• > Send this page again.",
  );
  assert.deepEqual(controller.getSnapshot().outbox, []);
});

it("suppresses the redundant shortcut banner on first pairing but keeps other errors visible", async (t) => {
  const ui = await mount(t, {
    auth: null,
    banner: { kind: "warn", text: "Open Plugins > Manual and pair this device first." },
  });

  assert.ok(ui.label("Pair with Manual"));
  assert.doesNotMatch(ui.text(), /Open Plugins|‹ Back/);
  await ui.update({ banner: { kind: "error", text: "Network unavailable" } });
  assert.ok(ui.label("Network unavailable"));
});

it("matches every published ••• path in docs and the skill to a rendered menu button", async (t) => {
  const docs = new URL("../../docs/", import.meta.url);

  const files = [
    ...readdirSync(docs, { recursive: true })
      .filter((name) => /\.mdx?$/u.test(name))
      .map((name) => new URL(name, docs)),
    new URL("../../skills/manual/SKILL.md", import.meta.url),
  ];

  const paths = new Set();

  for (const file of files) {
    const text = readFileSync(file, "utf8").replace(/\s+/gu, " ");

    for (const match of text.matchAll(/Plugins > Manual > ••• > ([^*`.,;:()\n]+)/gu))
      paths.add(match[1].trim());
  }

  assert.ok(paths.size >= 3);

  const ui = await mount(t, {
    activePage: { fileKind: "DOC", slotKey: "slot", page: 0 },
    reviewOutbox: [],
    reviewRefusals: [],
  });

  await ui.press("•••");

  for (const path of paths) {
    const [item, ...nested] = path.split(" > ");
    assert.equal(ui.label(item)?.parent.type, "Pressable", path);

    if (nested.length) {
      assert.equal(item, "Device");
      await ui.press("Device›");

      for (const label of nested) {
        assert.equal(ui.label(label)?.parent.type, "Pressable", path);
        await ui.press(label);
      }

      await ui.press("‹ Back");
    }
  }
});
