import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  BUTTON_ID_OPEN_LATEST,
  BUTTON_ID_SEND_PAGE,
  BUTTON_ID_SEND_REVIEW,
  HostActionQueue,
} from "../build/test-dist/bridge/eventBus.js";
import { ManualApiClient } from "../build/test-dist/core/apiClient.js";
import { ManualController, PERM_INTERNET } from "../build/test-dist/core/controller.js";
import type { NativeHttpBridge, PersistedState } from "../src/core/types";
import { makeNodeMultipartBuilder, makeSdkAccessor } from "./nodeAdapters.ts";
import { decodePng } from "./pngCodec.ts";
import {
  makeErasedPageElements,
  makeFakePdfBytes,
  makeUnsupportedStarElement,
  makeVisibleStroke,
  openTestPlan,
  PLAN_ID,
  startContractFakeServer,
  type OpenPlan,
} from "./reviewFixtures.ts";

const PLUGIN_ROOT = join(import.meta.dirname, "..");

async function withPlan(run: (plan: OpenPlan) => Promise<void>): Promise<void> {
  const plan = await openTestPlan();

  try {
    await run(plan);
  } finally {
    await plan.close();
  }
}

function statePath(plan: OpenPlan): string {
  return join(plan.storage.privateRoot, "state", "manual-state.json");
}

function readState(plan: OpenPlan): PersistedState {
  // SAFETY: the controller under test wrote this file.
  return JSON.parse(readFileSync(statePath(plan), "utf8")) as PersistedState;
}

/** Every file under Document/, with its hash. */
function documentFiles(plan: OpenPlan): Record<string, string> {
  const root = join(plan.storage.externalStorageDir, "Document");

  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);

        return [path, createHash("sha256").update(readFileSync(path)).digest("hex")];
      }),
  );
}

function reviewPosts(plan: OpenPlan): string[] {
  return plan.server.requests
    .filter((r) => r.method === "POST" && r.path.startsWith("/v1/device/reviews"))
    .map((r) => r.path);
}

describe("review: the user's files are read only", () => {
  it("leaves every file in Document/ byte for byte the same through send, queue, retry and dismiss", async () => {
    await withPlan(async (plan) => {
      writeFileSync(`${plan.path}.mark`, "synthetic ink sidecar");
      const before = documentFiles(plan);

      plan.draw(2);
      assert.equal((await plan.controller.sendReview()).outcome, "sent");

      plan.server.offline = true;
      plan.draw(3);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      plan.server.offline = false;
      await plan.controller.flushOutbox(true);

      plan.server.offline = true;
      plan.draw(4);
      const queued = await plan.controller.sendReview();
      assert.ok(queued.outboxItem);
      await plan.controller.dismissReviewOutboxItem(queued.outboxItem.clientId);

      assert.deepEqual(documentFiles(plan), before);
    });
  });
});

describe("review: opening a plan", () => {
  it("takes the next name when the device misses that a file is already there", async () => {
    await withPlan(async (plan) => {
      const edited = makeFakePdfBytes("changed by something else");
      writeFileSync(plan.path, edited);
      plan.host.exists = async () => false;

      const opened = await plan.controller.openPlanForReview({ documentId: PLAN_ID, revision: 1 });

      assert.match(opened.path, / \(2\)\.pdf$/);
      assert.deepEqual(readFileSync(plan.path), edited);
      assert.deepEqual(readFileSync(opened.path), plan.pdf);
    });
  });

  it("reopens the same copy offline after a cold start, also when asked for the latest", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      const restarted = await plan.restart();

      for (const revision of [1, "latest"] as const) {
        const opened = await restarted.openPlanForReview({ documentId: PLAN_ID, revision });
        assert.equal(opened.offline, true);
        assert.equal(opened.path, plan.path);
      }
    });
  });

  it("refuses an identity that the server gives for another PDF", async () => {
    await withPlan(async (plan) => {
      const state = readState(plan);
      const binding = Object.values(state.reviewFiles ?? {})[0];
      assert.ok(binding);
      const path = join(plan.storage.externalStorageDir, "Document", "Unknown.pdf");
      const bytes = makeFakePdfBytes("some other document");
      writeFileSync(path, bytes);
      // A Manual download whose binding was evicted can still use hash lookup. A private
      // local PDF would never send its hash without confirmation.
      state.localWrittenPdfs = {
        ...state.localWrittenPdfs,
        [path]: {
          sha256: createHash("sha256").update(bytes).digest("hex"),
          updatedAt: binding.updatedAt,
        },
      };
      writeFileSync(statePath(plan), JSON.stringify(state));
      const restarted = await plan.restart();
      plan.host.currentFilePath = path;
      plan.draw(2);
      plan.server.lookupAnswersWith = PLAN_ID;

      assert.equal((await restarted.sendReview()).outcome, "error");
      assert.deepEqual(reviewPosts(plan), []);
      assert.deepEqual(Object.keys(readState(plan).reviewFiles ?? {}), [binding.sha256]);
    });
  });
});

describe("review: what one page upload holds", () => {
  it("gives ink in the pixels of the uploaded image and draws the same strokes on it", async () => {
    await withPlan(async (plan) => {
      // Page pixels 1404 x 1872; the device renders 702 x 936.
      plan.draw(2, 400);
      assert.equal((await plan.controller.sendReview()).outcome, "sent");

      const upload = plan.server.pageUploads[0];
      assert.ok(upload);
      assert.deepEqual([upload.width, upload.height], [702, 936]);

      // SAFETY: the plugin under test built this ink JSON.
      const ink = JSON.parse(upload.ink) as { strokes: Array<{ segments: number[][][] }> };
      assert.deepEqual(ink.strokes[0]?.segments, [
        [
          [50, 200],
          [200, 200],
          [350, 200],
        ],
      ]);

      const image = decodePng(upload.image);
      const pixel = (x: number, y: number) => image.data[(y * image.width + x) * 4];
      assert.deepEqual([image.width, image.height], [702, 936]);
      assert.ok((pixel(200, 200) ?? 255) < 80, "the stroke is drawn where the ink says");
      assert.equal(pixel(200, 400), pixel(210, 420), "and not at the unscaled position");
    });
  });
});

describe("review: pages that cannot be read with certainty", () => {
  it("asks when the SDK lists fewer elements than it counts", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.draw(5);
      plan.host.elementCountsResponseOverride = (_path, page) => ({
        success: true,
        result: page === 5 ? 3 : page === 8 ? 1 : (plan.host.docElementsByPage[page]?.length ?? 0),
      });

      const asked = await plan.controller.sendReview();
      assert.equal(asked.outcome, "needs_confirmation");
      assert.deepEqual(asked.prompt?.readyPages, [2]);
      assert.deepEqual(
        asked.prompt?.unreadablePages.map(({ page, reason }) => [page, reason]),
        [
          [5, "incomplete_elements"],
          [8, "incomplete_elements"],
        ],
      );
    });
  });

  it("reads every page itself when getElementCounts is missing or fails", async () => {
    await withPlan(async (plan) => {
      plan.draw(6);
      plan.host.elementCountsResponseOverride = () => ({
        success: false,
        error: { code: 1, message: "unsupported" },
      });
      assert.deepEqual((await plan.controller.sendReview()).pages, [6]);

      plan.draw(7);
      Object.defineProperty(plan.host, "getElementCounts", { value: undefined });
      assert.deepEqual((await plan.controller.sendReview()).pages, [7]);
    });
  });

  it("asks for ink outside the page, and accepts a rounding error at the edge", async () => {
    await withPlan(async (plan) => {
      plan.draw(1, 1873);
      plan.draw(2, 1890);
      const asked = await plan.controller.sendReview();
      assert.deepEqual(asked.prompt?.readyPages, [1]);
      assert.deepEqual(
        asked.prompt?.unreadablePages.map(({ page, reason }) => [page, reason]),
        [[2, "coordinates_off_page"]],
      );
    });
  });

  it("shows the unreadable pages even when no other page is ready, and sends nothing", async () => {
    await withPlan(async (plan) => {
      plan.host.docElementsByPage[9] = [makeUnsupportedStarElement("star")];
      plan.host.docElementsByPage[7] = makeErasedPageElements("gone");

      const asked = await plan.controller.sendReview();
      assert.equal(asked.outcome, "needs_confirmation");
      assert.deepEqual(asked.prompt?.readyPages, []);
      assert.deepEqual(asked.prompt?.skippedPages, [7]);
      assert.deepEqual(
        asked.prompt?.unreadablePages.map((p) => p.page),
        [9],
      );

      assert.equal((await plan.controller.confirmReview()).outcome, "nothing_to_send");
      assert.deepEqual(plan.controller.getSnapshot().reviewNotice?.skippedPages, [7]);
      assert.deepEqual(reviewPosts(plan), []);
    });
  });

  it("reports erased pages when there is nothing to send, and sends nothing for an empty plan", async () => {
    await withPlan(async (plan) => {
      assert.equal((await plan.controller.sendReview()).outcome, "nothing_to_send");
      assert.deepEqual(plan.controller.getSnapshot().reviewNotice?.skippedPages, []);

      plan.host.docElementsByPage[7] = makeErasedPageElements("gone");
      assert.equal((await plan.controller.sendReview()).outcome, "nothing_to_send");
      assert.deepEqual(plan.controller.getSnapshot().reviewNotice?.skippedPages, [7]);
      assert.deepEqual(reviewPosts(plan), []);
    });
  });

  it("stops when the open PDF has another number of pages", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.host.docTotalPages = 11;
      assert.equal((await plan.controller.sendReview()).outcome, "file_changed");
      assert.deepEqual(reviewPosts(plan), []);
    });
  });
});

describe("review: native elements", () => {
  it("recycles every element it was given, once per read, whatever the page holds", async () => {
    await withPlan(async (plan) => {
      const given: string[] = [];
      plan.draw(1);
      plan.host.docElementsByPage[2] = makeErasedPageElements("erased");
      plan.host.docElementsByPage[3] = [
        makeVisibleStroke("before-star", 1, 200),
        makeUnsupportedStarElement("star"),
        makeVisibleStroke("after-star", 3, 300),
      ];
      plan.draw(4, 5000);
      plan.draw(5);
      plan.host.pageSizeByPage[5] = null;
      plan.host.onGetElements = (page) => {
        given.push(...(plan.host.docElementsByPage[page] ?? []).map((el) => el.uuid));

        if (page === 5) {
          // The user leaves the file while its last page is being read.
          plan.host.currentFilePath = "/elsewhere/other.pdf";
        }
      };

      assert.equal((await plan.controller.sendReview()).outcome, "file_changed");
      assert.equal(given.length, 9);
      assert.deepEqual([...plan.host.recycledUuids].sort(), [...given].sort());
    });
  });
});

describe("review: confirmation covers exactly what the user saw", () => {
  const changes: Array<[string, (plan: OpenPlan) => void | Promise<void>]> = [
    ["the bytes of the PDF", (plan) => writeFileSync(plan.path, makeFakePdfBytes("rewritten"))],
    [
      "the open file",
      (plan) => {
        plan.host.currentFilePath = join(plan.storage.externalStorageDir, "Document", "Else.pdf");
      },
    ],
    [
      "the open page",
      (plan) => {
        plan.host.currentPage = 4;
      },
    ],
    ["the ink of a ready page", (plan) => plan.draw(2, 900)],
    ["the set of ready pages", (plan) => plan.draw(4)],
    ["an unreadable page", (plan) => plan.clearPage(9)],
    [
      "the pairing",
      async (plan) => {
        plan.server.pairCode("AGAIN-1");
        await plan.controller.pairDevice(plan.server.origin, "AGAIN-1");
      },
    ],
  ];

  for (const [what, change] of changes) {
    it(`sends nothing when ${what} changed before the confirmation`, async () => {
      await withPlan(async (plan) => {
        plan.draw(2);
        plan.host.docElementsByPage[9] = [makeUnsupportedStarElement("star")];
        assert.equal((await plan.controller.sendReview()).outcome, "needs_confirmation");

        await change(plan);
        const confirmed = await plan.controller.confirmReview();

        assert.ok(["file_changed", "error"].includes(confirmed.outcome), confirmed.outcome);
        assert.deepEqual(reviewPosts(plan), []);
        assert.deepEqual(plan.outboxFiles(), []);
        assert.equal(plan.controller.getSnapshot().reviewPrompt, null);
      });
    });
  }

  it("sends nothing when the confirmation is tapped while a new pairing is still running", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.host.docElementsByPage[9] = [makeUnsupportedStarElement("star")];
      await plan.controller.sendReview();
      plan.server.pairCode("AGAIN-5");

      const pairing = plan.controller.pairDevice(plan.server.origin, "AGAIN-5");
      const confirmed = await plan.controller.confirmReview();
      await pairing;

      assert.equal(confirmed.outcome, "error");
      assert.deepEqual(reviewPosts(plan), []);
      assert.deepEqual(plan.outboxFiles(), []);
    });
  });

  it("has nothing to confirm after a cancel, and confirms only once", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.host.docElementsByPage[9] = [makeUnsupportedStarElement("star")];
      await plan.controller.sendReview();
      plan.controller.cancelReview();
      assert.equal((await plan.controller.confirmReview()).outcome, "error");
      assert.deepEqual(reviewPosts(plan), []);

      await plan.controller.sendReview();

      const [first, second] = await Promise.all([
        plan.controller.confirmReview(),
        plan.controller.confirmReview(),
      ]);

      assert.equal(first.outcome, "sent");
      assert.equal(second.outcome, "already_queued");
      assert.equal(plan.server.submittedReviews.length, 1);
    });
  });
});

describe("review: capture that fails or is interrupted", () => {
  it("notices bytes that change while pages are captured", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.host.onGenerateDocImage = () =>
        writeFileSync(plan.path, makeFakePdfBytes("annotating rewrote the file"));

      assert.equal((await plan.controller.sendReview()).outcome, "file_changed");
      assert.deepEqual(reviewPosts(plan), []);
      assert.deepEqual(plan.outboxFiles(), []);
    });
  });

  it("keeps nothing and sends nothing when the queue cannot be saved", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      const write = plan.storage.writePrivateText.bind(plan.storage);
      plan.storage.writePrivateText = async (root, rel, content) => {
        if (rel.startsWith("state/") && content.includes('"state":"pending"')) {
          throw new Error("disk full");
        }

        return write(root, rel, content);
      };

      assert.equal((await plan.controller.sendReview()).outcome, "error");
      assert.deepEqual(reviewPosts(plan), []);
      assert.deepEqual(plan.outboxFiles(), []);
      assert.deepEqual(plan.controller.getSnapshot().reviewOutbox, []);
    });
  });

  it("removes the copy of a page whose drawing failed halfway", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.draw(3);
      const composite = plan.storage.compositeDocInkPng.bind(plan.storage);
      let calls = 0;
      plan.storage.compositeDocInkPng = async (...args) => {
        const written = await composite(...args);
        calls += 1;

        if (calls === 2) {
          throw new Error("out of memory");
        }

        return written;
      };

      assert.equal((await plan.controller.sendReview()).outcome, "error");
      assert.deepEqual(plan.outboxFiles(), []);
      assert.deepEqual(reviewPosts(plan), []);
    });
  });
});

describe("review: the same ids until the server has it once", () => {
  const lostAnswers: Array<[string, (plan: OpenPlan, once: () => boolean) => void]> = [
    [
      "begin",
      ({ server }, once) => {
        server.reviewBeginFault = () => (once() ? "drop_after_commit" : null);
      },
    ],
    [
      "the first page",
      ({ server }, once) => {
        server.reviewUploadFault = (page) => (page === 2 && once() ? "drop_after_commit" : null);
      },
    ],
    [
      "the last page",
      ({ server }, once) => {
        server.reviewUploadFault = (page) => (page === 6 && once() ? "drop_after_commit" : null);
      },
    ],
    [
      "submit",
      ({ server }, once) => {
        server.reviewSubmitFault = () => (once() ? "drop_after_commit" : null);
      },
    ],
  ];

  for (const [step, breakStep] of lostAnswers) {
    it(`delivers one review when the answer to ${step} is lost and the plugin is killed`, async () => {
      await withPlan(async (plan) => {
        plan.draw(2);
        plan.draw(6);
        let fired = 0;
        breakStep(plan, () => ++fired === 1);

        const first = await plan.controller.sendReview();
        assert.equal(first.outcome, "queued_offline");
        assert.ok(first.outboxItem);
        assert.equal(plan.outboxFiles().length, 4, "image and ink of both pages are kept");

        const restarted = await plan.restart();
        await restarted.flushOutbox(true);

        assert.equal(plan.server.submittedReviews.length, 1);
        const review = plan.server.submittedReviews[0];
        assert.equal(review?.clientId, first.outboxItem.clientId);
        assert.deepEqual(
          review?.prompts.map((p) => p.clientId),
          first.outboxItem.pages.map((p) => p.clientId),
        );
        assert.deepEqual(restarted.getSnapshot().reviewOutbox, []);
        assert.deepEqual(plan.outboxFiles(), []);
        assert.equal((await restarted.sendReview()).outcome, "already_sent");
      });
    });
  }

  for (const how of ["expireUnfinishedReviews", "dropUnfinishedReviews"] as const) {
    it(`begins again with the same ids after the server ran ${how}`, async () => {
      await withPlan(async (plan) => {
        plan.draw(2);
        plan.draw(6);
        let refusals = 0;
        plan.server.reviewUploadFault = (page) =>
          page === 6 && ++refusals === 1
            ? { status: 503, code: "unavailable", message: "later" }
            : null;

        const first = await plan.controller.sendReview();
        assert.equal(first.outcome, "queued_offline");
        plan.server[how]();

        const restarted = await plan.restart();
        await restarted.flushOutbox(true);

        assert.equal(plan.server.submittedReviews.length, 1);
        assert.equal(plan.server.submittedReviews[0]?.clientId, first.outboxItem?.clientId);
        assert.deepEqual(plan.server.submittedReviews[0]?.received, [2, 6]);
        assert.deepEqual(plan.outboxFiles(), []);
      });
    });
  }

  it("begins again when the review expires between two requests", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.server.offline = true;
      await plan.controller.sendReview();
      plan.server.offline = false;
      let submits = 0;
      plan.server.reviewSubmitFault = () =>
        ++submits === 1 ? { status: 503, code: "unavailable", message: "later" } : null;
      await plan.controller.flushOutbox(true);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      plan.server.reviewSubmitFault = () => {
        plan.server.reviewSubmitFault = null;

        return { status: 409, code: "review_expired", message: "begin it again" };
      };

      await plan.controller.flushOutbox(true);

      assert.equal(plan.server.submittedReviews.length, 1);
      assert.deepEqual(plan.controller.getSnapshot().reviewOutbox, []);
    });
  });

  it("waits for the backoff on its own, and retries at once from Retry now", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.server.offline = true;
      const queued = await plan.controller.sendReview();
      plan.server.offline = false;

      await plan.controller.flushOutbox();
      assert.deepEqual(reviewPosts(plan), []);

      await plan.controller.flushOutbox(true);
      assert.equal(plan.server.submittedReviews[0]?.clientId, queued.outboxItem?.clientId);

      plan.draw(3);
      plan.server.offline = true;
      await plan.controller.sendReview();
      plan.server.offline = false;
      plan.advance(60 * 60 * 1000);
      await plan.controller.pollOnce();
      assert.equal(plan.server.submittedReviews.length, 2);
    });
  });

  it("takes a dismissed or refused review out of the saved queue before deleting its copies", async () => {
    await withPlan(async (plan) => {
      const inQueueAtDelete: number[] = [];
      const remove = plan.storage.deletePrivateFile.bind(plan.storage);
      plan.storage.deletePrivateFile = async (root, rel) => {
        if (rel.startsWith("outbox/")) {
          inQueueAtDelete.push(readState(plan).reviewOutbox?.length ?? 0);
        }

        return remove(root, rel);
      };

      plan.draw(2);
      plan.server.offline = true;
      const queued = await plan.controller.sendReview();
      assert.ok(queued.outboxItem);
      await plan.controller.dismissReviewOutboxItem(queued.outboxItem.clientId);
      plan.server.offline = false;

      plan.server.reviewBeginFault = () => ({
        status: 422,
        code: "invalid_review",
        message: "no",
      });
      assert.equal((await plan.controller.sendReview()).outcome, "error");

      assert.deepEqual(inQueueAtDelete, [0, 0, 0, 0]);
      assert.deepEqual(plan.outboxFiles(), []);
    });
  });

  it("never evicts the record of a file that a queued review needs", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.server.offline = true;
      await plan.controller.sendReview();

      const state = readState(plan);
      const own = Object.values(state.reviewFiles ?? {})[0];
      assert.ok(own);

      for (let i = 0; i < 70; i++) {
        const sha256 = i.toString(16).padStart(64, "0");
        state.reviewFiles = {
          ...state.reviewFiles,
          [sha256]: {
            ...own,
            sha256,
            documentId: `doc_other${i}`,
            localPath: `/other/${i}.pdf`,
            updatedAt: "2099-01-01T00:00:00Z",
          },
        };
      }

      writeFileSync(statePath(plan), JSON.stringify(state));
      plan.host.currentFilePath = "";
      const restarted = await plan.restart();
      await restarted.flushOutbox();
      plan.server.offline = false;
      await restarted.flushOutbox(true);

      const plans = restarted.getSnapshot().localPlans;
      assert.equal(plans.length, 60);
      assert.equal(plan.server.submittedReviews.length, 1);
    });
  });
});

describe("review: what counts as already sent", () => {
  it("delivers a queued review when the user taps again online, and says it was sent", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.host.docElementsByPage[7] = makeErasedPageElements("gone");
      plan.server.offline = true;
      const queued = await plan.controller.sendReview();
      assert.equal((await plan.controller.sendReview()).outcome, "already_queued");
      plan.server.offline = false;

      const again = await plan.controller.sendReview();
      assert.equal(again.outcome, "sent");
      assert.deepEqual(again.pages, [2]);
      assert.deepEqual(plan.controller.getSnapshot().reviewNotice?.skippedPages, [7]);
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(plan.server.submittedReviews[0]?.clientId, queued.outboxItem?.clientId);
      assert.equal(
        plan.controller.getSnapshot().reviews[0]?.id,
        plan.server.submittedReviews[0]?.id,
      );
    });
  });

  it("sends ink again that went back to an older version while a newer one is queued", async () => {
    await withPlan(async (plan) => {
      plan.draw(2, 200);
      assert.equal((await plan.controller.sendReview()).outcome, "sent");
      plan.server.offline = true;
      plan.draw(2, 400);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.draw(2, 200);
      const back = await plan.controller.sendReview();
      assert.equal(back.outcome, "queued_offline");
      assert.deepEqual(back.pages, [2]);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);
    });
  });

  it("replaces an older queued review with a newer capture and remembers the newest ink", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(2, 200);
      await plan.controller.sendReview();
      plan.advance(1000);
      plan.draw(2, 400);
      await plan.controller.sendReview();
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);
      plan.server.offline = false;

      await plan.controller.flushOutbox(true);
      assert.equal(plan.server.submittedReviews.length, 1);

      assert.equal((await plan.controller.sendReview()).outcome, "already_sent");
    });
  });
});

describe("review: one pairing never sends for another", () => {
  it("blocks a queued review after re-pairing, and lets every page be sent again from the PDF", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      assert.equal((await plan.controller.sendReview()).outcome, "sent");
      plan.draw(3);
      plan.server.offline = true;
      const old = await plan.controller.sendReview();
      plan.server.offline = false;

      plan.server.pairCode("AGAIN-2");
      await plan.controller.pairDevice(plan.server.origin, "AGAIN-2");
      const restarted = await plan.restart();
      await restarted.flushOutbox(true);
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(restarted.getSnapshot().reviewOutbox[0]?.state, "blocked_origin_mismatch");

      const again = await restarted.sendReview();
      assert.equal(again.outcome, "sent");
      assert.deepEqual(again.pages, [2, 3]);
      assert.notEqual(plan.server.submittedReviews[1]?.clientId, old.outboxItem?.clientId);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 1);
    });
  });

  for (const foreign of [{ origin: "https://elsewhere.example" }, { deviceId: "dev_other" }]) {
    it(`blocks a saved review that has another ${Object.keys(foreign).join()}, even if saved as pending`, async () => {
      await withPlan(async (plan) => {
        plan.draw(2);
        plan.server.offline = true;
        await plan.controller.sendReview();
        plan.server.offline = false;

        const state = readState(plan);
        state.reviewOutbox = state.reviewOutbox?.map((item) => ({ ...item, ...foreign }));
        writeFileSync(statePath(plan), JSON.stringify(state));
        const restarted = await plan.restart();
        await restarted.flushOutbox(true);

        assert.deepEqual(reviewPosts(plan), []);
        assert.equal(restarted.getSnapshot().reviewOutbox[0]?.state, "blocked_origin_mismatch");
        assert.equal(plan.outboxFiles().length, 2, "the copies stay until the user removes them");
      });
    });
  }

  it("sends nothing about the old review to another server", async () => {
    await withPlan(async (plan) => {
      const other = await startContractFakeServer();

      try {
        plan.draw(2);
        plan.server.offline = true;
        await plan.controller.sendReview();
        plan.server.offline = false;
        other.pairCode("OTHER-1");
        await plan.controller.pairDevice(other.origin, "OTHER-1");
        await plan.controller.flushOutbox(true);
        await plan.controller.pollOnce();

        assert.deepEqual(reviewPosts(plan), []);
        assert.ok(other.requests.length > 0);
        assert.ok(!other.requests.some((r) => r.path.includes("/reviews")));
        assert.equal(
          plan.controller.getSnapshot().reviewOutbox[0]?.state,
          "blocked_origin_mismatch",
        );
      } finally {
        await other.close();
      }
    });
  });

  it("stops at a 401 in the middle of a review and keeps it blocked afterwards", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.draw(6);
      plan.server.reviewUploadFault = (page) => {
        if (page === 2) {
          plan.server.revokeCurrentToken();
        }

        return null;
      };

      const refused = await plan.controller.sendReview();
      assert.equal(refused.outcome, "auth_required");
      assert.equal(plan.controller.getSnapshot().auth?.revoked, true);

      plan.server.pairCode("AGAIN-3");
      await plan.controller.pairDevice(plan.server.origin, "AGAIN-3");
      await plan.controller.flushOutbox(true);
      assert.equal(plan.server.submittedReviews.length, 0);
      assert.equal(plan.controller.getSnapshot().reviewOutbox[0]?.state, "blocked_origin_mismatch");
    });
  });
});

describe("review: what the screens rely on", () => {
  it("accepts a review before initialization and keeps its progress on a second press", async () => {
    await withPlan(async (plan) => {
      plan.draw(0);
      plan.host.docElementsByPage[7] = makeErasedPageElements("gone");

      const api = new ManualApiClient({
        allowLoopbackHttp: true,
        buildMultipartFile: makeNodeMultipartBuilder(),
      });

      const cold = new ManualController(plan.host, plan.storage, api);

      const first = cold.sendReview();
      const startup = cold.init();
      const second = await cold.sendReview();
      assert.equal(second.outcome, "already_queued");
      assert.equal(cold.getSnapshot().reviewProgress?.step, "checking");
      assert.equal(cold.getSnapshot().reviewNotice, null);

      await startup;
      assert.equal((await first).outcome, "sent");

      const { reviewNotice, reviewProgress } = cold.getSnapshot();
      assert.equal(reviewProgress, null);
      assert.equal(reviewNotice?.outcome, "sent");
      assert.deepEqual(reviewNotice?.pages, [0]);
      assert.deepEqual(reviewNotice?.skippedPages, [7]);
      assert.equal(plan.server.submittedReviews.length, 1);
    });
  });

  it("clears the old prompt at the tap and never shows a result together with progress", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.host.docElementsByPage[9] = [makeUnsupportedStarElement("star")];
      await plan.controller.sendReview();
      assert.ok(plan.controller.getSnapshot().reviewPrompt);

      const steps = new Set<string>();

      const unsubscribe = plan.controller.subscribe((snap) => {
        if (snap.reviewProgress) {
          steps.add(snap.reviewProgress.step);
          assert.equal(snap.reviewPrompt, null);
          assert.equal(snap.reviewNotice, null);
        }
      });

      plan.clearPage(9);
      const running = plan.controller.sendReview();
      const atTap = plan.controller.getSnapshot();
      assert.equal(atTap.reviewPrompt, null);
      assert.equal(atTap.reviewNotice, null);
      assert.equal(atTap.reviewProgress?.step, "checking");

      assert.equal((await running).outcome, "sent");
      assert.deepEqual([...steps], ["checking", "capturing", "saving", "sending"]);
      const done = plan.controller.getSnapshot();
      assert.equal(done.reviewProgress, null);
      assert.equal(done.busy, false);
      unsubscribe();
    });
  });

  it("knows the title of a plan after an offline cold start", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      const restarted = await plan.restart();
      assert.deepEqual(restarted.getSnapshot().localPlans, [
        {
          documentId: PLAN_ID,
          revision: 1,
          path: plan.path,
          title: "Open plan",
          kind: "plan",
          updatedAt: Object.values(readState(plan).reviewFiles)[0].updatedAt,
        },
      ]);
    });
  });

  it("says which permission outcome stopped it, before reading any ink", async () => {
    await withPlan(async (plan) => {
      plan.draw(2);
      plan.host.permissions["plugin.permission.FILE:READ"] = -1;
      plan.host.requestPermissionHandler = () => -1;
      plan.host.callLog = [];
      assert.equal((await plan.controller.sendReview()).outcome, "permission_denied");
      assert.ok(!plan.host.callLog.some((call) => call.startsWith("getElements")));
    });
  });

  it("keeps a queued prompt and bindings from the current version, then adds the review fields", async () => {
    await withPlan(async (plan) => {
      const state = readState(plan);
      delete state.reviewFiles;
      delete state.reviewCreatedPaths;
      delete state.reviewOutbox;
      state.outbox = [
        {
          id: "old-1",
          clientId: "old-client-1",
          origin: "https://elsewhere.example",
          deviceId: "dev_old",
          meta: {
            clientId: "old-client-1",
            kind: "page",
            target: { pageKey: "pk_old", projectKey: "locus" },
            page: { fileKind: "NOTE", page: 0 },
          },
          imageRelPath: "outbox/old-client-1_image.png",
          imageAbsPath: `${plan.storage.privateRoot}/outbox/old-client-1_image.png`,
          createdAt: "2026-12-01T00:00:00Z",
          attempts: 0,
          nextRetryAt: 0,
          state: "pending",
        },
      ];
      writeFileSync(statePath(plan), JSON.stringify(state));

      const restarted = await plan.restart();
      await restarted.refreshActivePage();
      plan.draw(2);
      assert.equal((await restarted.sendReview()).outcome, "sent");

      const saved = readState(plan);
      assert.equal(saved.outbox[0]?.id, "old-1");
      assert.equal(Object.keys(saved.reviewFiles ?? {}).length, 1);
    });
  });

  it("adds the plan and section to Send page when only the server still knows the file", async () => {
    await withPlan(async (plan) => {
      plan.server.pairCode("AGAIN-4");
      await plan.controller.pairDevice(plan.server.origin, "AGAIN-4");
      plan.host.currentPage = 5;
      plan.draw(5);

      assert.equal((await plan.controller.sendGesture("page")).outcome, "sent");
      const { target } = plan.server.recordedPrompts[0]?.meta ?? {};
      assert.equal(target?.documentId, PLAN_ID);
      assert.equal(target?.revision, 1);
      assert.equal(target?.sectionId, "architecture");
      assert.equal(target?.projectKey, undefined);
    });
  });
});

describe("review: native toolbar", () => {
  it("registers just Open latest, Send review and Manual for each sidebar and keeps Lasso", () => {
    const source = readFileSync(join(PLUGIN_ROOT, "index.js"), "utf8");

    const buttons = [
      ...source.matchAll(/registerButton\((\d), (\[[^\]]*\]), \{\s*id: (\w+),\s*name: "([^"]+)"/g),
    ].map(([, type, files, id, name]) => `${type} ${files} ${id} ${name}`);

    assert.deepEqual(buttons, [
      '1 ["NOTE", "DOC"] BUTTON_ID_OPEN_LATEST Open latest',
      '1 ["DOC"] BUTTON_ID_SEND_REVIEW Send review',
      '1 ["NOTE"] BUTTON_ID_SEND_PAGE Send review',
      '1 ["NOTE", "DOC"] BUTTON_ID_MANUAL Manual',
      '2 ["NOTE", "DOC"] BUTTON_ID_SEND_LASSO Send',
    ]);
    assert.deepEqual(
      [...source.matchAll(/showType: (\d)/g)].map((match) => match[1]),
      ["0", "0", "0", "1", "1"],
    );
    assert.deepEqual(
      [BUTTON_ID_SEND_PAGE, BUTTON_ID_SEND_REVIEW, BUTTON_ID_OPEN_LATEST],
      [102, 103, 105],
    );
  });

  it("turns one press into one send_review, also before the app has mounted", () => {
    let clock = 1000;
    const queue = new HostActionQueue(() => clock);
    const seen: string[] = [];

    queue.pushButton(BUTTON_ID_SEND_REVIEW);
    clock += 20;
    queue.pushButton(BUTTON_ID_SEND_REVIEW);
    queue.attach((action) => seen.push(action.type));
    assert.deepEqual(seen, ["send_review"]);

    clock += 1000;
    queue.pushButton(BUTTON_ID_SEND_REVIEW);
    assert.deepEqual(seen, ["send_review", "send_review"]);
  });
});

describe("review: audit regression guards", () => {
  it("refuses as file_changed when plan A's PDF is replaced with previously downloaded plan B", async () => {
    await withPlan(async (plan) => {
      const planBPdf = makeFakePdfBytes("Other Plan B v1");
      plan.server.registerRevision({
        documentId: "doc_other",
        sessionId: "sess_other",
        title: "Other Plan B",
        revision: 1,
        latestRevision: 1,
        pdfBytes: planBPdf,
      });

      const openedB = await plan.controller.openPlanForReview({
        documentId: "doc_other",
        revision: 1,
      });

      // Replace plan A's PDF with previously downloaded plan B's bytes, leaving A's ink sidecar.
      writeFileSync(`${plan.path}.mark`, "plan A ink sidecar");
      writeFileSync(plan.path, planBPdf);
      plan.host.currentFilePath = plan.path;
      plan.host.currentPage = 0;
      plan.draw(2);

      const res = await plan.controller.sendReview();
      assert.equal(res.outcome, "file_changed");
      assert.deepEqual(plan.server.submittedReviews, []);
      assert.deepEqual(reviewPosts(plan), []);
      assert.equal(readFileSync(`${plan.path}.mark`, "utf8"), "plan A ink sidecar");

      // Plan B's own binding must still point to plan B's path, not plan A's path.
      const state = readState(plan);

      const bBinding = Object.values(state.reviewFiles ?? {}).find(
        (b) => b.documentId === "doc_other",
      );

      assert.equal(bBinding?.localPath, openedB.path);

      // Also verify a moved/renamed plan A (recorded via reviewFiles.localPath, not reviewCreatedPaths).
      const movedA = join(plan.storage.externalStorageDir, "Document", "Moved Plan A.pdf");
      unlinkSync(plan.path);
      writeFileSync(movedA, plan.pdf);
      plan.host.currentFilePath = movedA;
      plan.host.docElementsByPage = {};
      assert.equal((await plan.controller.sendReview()).outcome, "nothing_to_send");

      writeFileSync(movedA, planBPdf);
      plan.draw(2);
      const movedRes = await plan.controller.sendReview();
      assert.equal(movedRes.outcome, "file_changed");
      assert.deepEqual(plan.server.submittedReviews, []);
    });
  });

  it("does not reuse an old DOC binding on Send page after the PDF bytes are replaced", async () => {
    await withPlan(async (plan) => {
      plan.host.currentPage = 0;
      plan.draw(0);

      const first = await plan.controller.sendGesture("page");
      assert.equal(first.outcome, "sent");
      assert.equal(plan.server.recordedPrompts.length, 1);
      assert.equal(plan.server.recordedPrompts[0]?.meta.target.documentId, PLAN_ID);

      // Replace the review PDF with an unrelated PDF and send the same page again.
      writeFileSync(plan.path, makeFakePdfBytes("Unrelated replacement PDF"));

      const second = await plan.controller.sendGesture("page");
      assert.equal(second.outcome, "needs_project");
      assert.equal(plan.server.recordedPrompts.length, 1);

      // Explicitly choosing a project sends to that project, never the old plan document.
      const chosen = await plan.controller.sendGesture("page", { projectKey: "locus" });
      assert.equal(chosen.outcome, "sent");
      assert.equal(plan.server.recordedPrompts.length, 2);
      assert.equal(plan.server.recordedPrompts[1]?.meta.target.documentId, undefined);
      assert.equal(plan.server.recordedPrompts[1]?.meta.target.projectKey, "locus");

      // Replacing a free-bound PDF must also invalidate its page binding before reuse.
      writeFileSync(plan.path, makeFakePdfBytes("Second unrelated replacement PDF"));

      const third = await plan.controller.sendGesture("page");
      assert.equal(third.outcome, "needs_project");
      assert.equal(plan.server.recordedPrompts.length, 2);
    });
  });

  it("treats a truncated HTTP 200 submit response as outcome unknown and reconciles without creating a second review", async () => {
    await withPlan(async (plan) => {
      let truncateNextSubmit = true;
      const buildMultipart = makeNodeMultipartBuilder();

      const makeNativeHttp = (): NativeHttpBridge => ({
        async requestJson(method, url, _expectedOrigin, bearerToken, jsonBody) {
          const headers = new Headers({ Accept: "application/json" });

          if (bearerToken) {
            headers.set("Authorization", `Bearer ${bearerToken}`);
          }

          if (jsonBody !== null) {
            headers.set("Content-Type", "application/json");
          }

          const reqInit: RequestInit = { method, headers };

          if (jsonBody !== null) {
            reqInit.body = jsonBody;
          }

          const res = await fetch(url, reqInit);

          const text = await res.text();

          if (truncateNextSubmit && method === "POST" && url.endsWith("/submit") && res.ok) {
            truncateNextSubmit = false;

            return { status: res.status, body: text.slice(0, Math.floor(text.length / 2)) };
          }

          return { status: res.status, body: text };
        },
        async uploadPromptMultipart(
          url,
          _expectedOrigin,
          bearerToken,
          metaJson,
          imageAbsPath,
          imageFileName,
          _pageAbsPath,
          inkAbsPath,
        ) {
          const form = new FormData();
          form.append("meta", metaJson);
          const imagePart = await buildMultipart(imageAbsPath, imageFileName);
          // SAFETY: Node FormData accepts the File returned by makeNodeMultipartBuilder.
          form.append("image", imagePart as never);

          if (inkAbsPath) {
            form.append("ink", readFileSync(inkAbsPath, "utf8"));
          }

          const headers = new Headers({ Accept: "application/json" });

          if (bearerToken) {
            headers.set("Authorization", `Bearer ${bearerToken}`);
          }

          const res = await fetch(url, { method: "POST", headers, body: form });

          return { status: res.status, body: await res.text() };
        },
      });

      const startNative = async () => {
        const api = new ManualApiClient({
          allowLoopbackHttp: true,
          nativeHttp: makeNativeHttp(),
        });

        const ctrl = new ManualController(plan.host, plan.storage, api);
        await ctrl.init();

        return ctrl;
      };

      const firstController = await startNative();
      plan.draw(2);

      const first = await firstController.sendReview();
      assert.equal(first.outcome, "queued_offline");
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(firstController.getSnapshot().reviewOutbox.length, 1);

      const restarted = await startNative();
      const second = await restarted.sendReview();
      assert.equal(second.outcome, "sent");
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);

      const third = await restarted.sendReview();
      assert.equal(third.outcome, "already_sent");
      assert.equal(plan.server.submittedReviews.length, 1);
    });
  });

  it("supersedes still-queued older ink with a newer capture and never uploads superseded queued ink after delivery", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(2, 200);
      plan.draw(5, 300);

      const queuedA = await plan.controller.sendReview();
      assert.equal(queuedA.outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      plan.advance(1000);
      const restarted = await plan.restart();
      // Edit page 2 to newer ink B while keeping page 5 intact, then reconnect.
      plan.draw(2, 400);
      plan.server.offline = false;

      let begins = 0;

      plan.server.reviewBeginFault = () => {
        begins += 1;

        if (begins === 1 && restarted.getSnapshot().reviewOutbox.length > 1) {
          return { status: 503, code: "unavailable", message: "older review retry failed" };
        }

        return null;
      };

      const sentB = await restarted.sendReview();
      assert.equal(sentB.outcome, "sent");
      assert.deepEqual(sentB.pages, [2, 5]);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.deepEqual(plan.outboxFiles(), []);

      // Sending unchanged B again must be already_sent and never upload superseded A or a duplicate B.
      const repeatB = await restarted.sendReview();
      assert.equal(repeatB.outcome, "already_sent");
      assert.equal(plan.server.submittedReviews.length, 1);

      const uploadedYs = (page: number) =>
        plan.server.pageUploads
          .filter((u) => u.page === page)
          .map((u) => {
            // SAFETY: the plugin wrote this ink JSON payload.
            const parsed = JSON.parse(u.ink) as { strokes: Array<{ segments: number[][][] }> };

            return parsed.strokes[0]?.segments[0]?.[0]?.[1];
          });

      assert.deepEqual(uploadedYs(2), [200]);

      // Separate copies retain their own drafts, but overlapping ink must arrive in capture order.
      const copyB = await plan.downloadSecondCopy();

      plan.server.offline = true;
      plan.draw(3, 200);
      assert.equal((await restarted.sendReview()).outcome, "queued_offline");

      plan.advance(1000);
      plan.host.currentFilePath = copyB;
      plan.draw(3, 600);
      assert.equal((await restarted.sendReview()).outcome, "queued_offline");
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 2);

      plan.server.offline = false;
      let legacyBegins = 0;

      plan.server.reviewBeginFault = () =>
        ++legacyBegins === 1
          ? { status: 503, code: "unavailable", message: "older item deferred" }
          : null;

      await restarted.flushOutbox(true);
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 2);
      assert.equal(legacyBegins, 1);
      assert.deepEqual(uploadedYs(3), []);

      // Deliver both exactly once. The server and the local record agree on the newest ink.
      await restarted.flushOutbox(true);
      assert.equal(restarted.getSnapshot().reviewOutbox.length, 0);
      assert.deepEqual(uploadedYs(3), [100, 300]);
      assert.equal((await restarted.sendReview()).outcome, "already_sent");
      assert.equal(plan.server.submittedReviews.length, 3);
    });
  });

  for (const damaged of [
    null,
    { fingerprint: "old", sequence: "x" },
    { fingerprint: "old", sequence: Number.MAX_SAFE_INTEGER },
  ]) {
    it(`seeds from the valid receipt beside a damaged entry (${JSON.stringify(damaged)})`, async () => {
      await withPlan(async (plan) => {
        plan.draw(1);
        assert.equal((await plan.controller.sendReview()).outcome, "sent");
        const state = readState(plan);
        const [file] = Object.values(state.reviewFiles ?? {});
        const path = join(plan.storage.privateRoot, file.fingerprintsRelPath);
        const receipts = JSON.parse(readFileSync(path, "utf8"));
        receipts["1"].sequence = 4;
        receipts["0"] = damaged;
        writeFileSync(path, JSON.stringify(receipts));
        delete state.reviewSequences;
        writeFileSync(statePath(plan), JSON.stringify(state));
        const restarted = await plan.restart();
        plan.draw(0);
        const result = await restarted.sendReview();
        assert.equal(result.outcome, "sent", result.message);
        assert.deepEqual(result.review?.received, [0]);
        assert.equal(JSON.parse(readFileSync(path, "utf8"))["0"].sequence, 5);
        assert.deepEqual(Object.values(readState(plan).reviewSequences ?? {}), [5]);
      });
    });
  }

  it("removes invalid persisted counters on load and migrates an old queue despite damaged receipts", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(2);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      const state = readState(plan);
      const old = state.reviewOutbox?.[0];
      assert.ok(old?.fingerprintsRelPath);
      delete old.sequence;
      const [key] = Object.keys(state.reviewSequences ?? {});

      // JSON serializes a non-finite counter as null.
      const reviewSequences = {
        [key]: Number.NaN,
        broken: null,
        wrong: "9",
        negative: -1,
        fractional: 1.5,
        valid: 0,
      };

      writeFileSync(statePath(plan), JSON.stringify({ ...state, reviewSequences }));
      await plan.storage.writePrivateText(
        plan.storage.privateRoot,
        old.fingerprintsRelPath,
        JSON.stringify({
          0: null,
          1: { fingerprint: "", sequence: 4 },
          2: { fingerprint: "old", sequence: "x" },
          3: { fingerprint: "", sequence: Number.MAX_SAFE_INTEGER + 1 },
        }),
      );

      const restarted = await plan.restart();
      const [migrated] = restarted.getSnapshot().reviewOutbox;
      assert.equal(migrated.sequence, 5);
      assert.equal(migrated.clientId, old.clientId);
      assert.deepEqual(migrated.pages, old.pages);
      assert.equal((await restarted.sendReview()).outcome, "already_queued");
      assert.deepEqual(readState(plan).reviewSequences, { [key]: 5, valid: 0 });
      plan.server.offline = false;
      await restarted.flushOutbox(true);
      assert.equal((await restarted.sendReview()).outcome, "already_sent");
    });
  });

  it("renumbers only the damaged revision in saved order above its last receipt", async () => {
    await withPlan(async (plan) => {
      plan.server.offline = true;
      plan.draw(1);
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      const state = readState(plan);
      const original = state.reviewOutbox?.[0];
      assert.ok(original?.fingerprintsRelPath);
      const unrelated = { ...original, revision: 2, sequence: 14, clientId: "other" };
      const damaged = { ...original, sequence: Number.MAX_SAFE_INTEGER, clientId: "later" };
      state.reviewOutbox = [original, unrelated, damaged];
      await plan.storage.writePrivateText(
        plan.storage.privateRoot,
        original.fingerprintsRelPath,
        JSON.stringify({ 0: { fingerprint: "", sequence: 4 } }),
      );
      writeFileSync(statePath(plan), JSON.stringify(state));

      const restarted = await plan.restart();
      assert.deepEqual(restarted.getSnapshot().reviewOutbox, [
        { ...original, sequence: 5 },
        unrelated,
        { ...damaged, sequence: 6 },
      ]);
    });
  });

  it("keeps a legacy uncertain submit immutable ahead of newer ink after restart", async () => {
    await withPlan(async (plan) => {
      plan.draw(2, 200);
      plan.server.reviewSubmitFault = () => ({
        status: 503,
        code: "unavailable",
        message: "Submit unavailable",
      });

      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      const state = readState(plan);
      const first = state.reviewOutbox?.[0];
      assert.ok(first?.submitAttempted);
      delete first.sequence;
      delete state.reviewSequences;
      writeFileSync(statePath(plan), JSON.stringify(state));
      const original = readFileSync(first.pages[0].imageAbsPath);
      plan.advance(-60000);
      const restarted = await plan.restart();
      plan.draw(2, 500);
      const result = await restarted.sendReview();
      assert.equal(result.outcome, "queued_offline");
      assert.equal(result.message, "Queued on this device");
      const [old, next] = readState(plan).reviewOutbox ?? [];
      assert.equal(old.sequence, 1);
      assert.equal(next.sequence, 2);
      assert.equal(old.clientId, first.clientId);
      assert.equal(old.reviewId, first.reviewId);
      assert.deepEqual(old.pages, first.pages);
      assert.deepEqual(readFileSync(old.pages[0].imageAbsPath), original);
      assert.equal(plan.server.reviewBodies.length, 1);
      plan.server.reviewSubmitFault = null;
      await restarted.flushOutbox(true);
      assert.deepEqual(
        plan.server.submittedReviews.map((review) => review.clientId),
        [old.clientId, next.clientId],
      );
      assert.equal((await restarted.sendReview()).outcome, "already_sent");
    });
  });

  it("holds an offline queued v1 review for stale confirmation when v2 exists on reconnect", async () => {
    await withPlan(async (plan) => {
      writeFileSync(`${plan.path}.mark`, "v1 offline ink sidecar");
      plan.draw(2, 240);
      plan.server.offline = true;

      const queued = await plan.controller.sendReview();
      assert.equal(queued.outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewPrompt, null);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // Server publishes v2 while tablet is offline; tablet reconnects and polls.
      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;
      plan.advance(10_000);

      await plan.controller.pollOnce();

      assert.equal(plan.server.submittedReviews.length, 0);
      const heldSnap = plan.controller.getSnapshot();
      assert.equal(heldSnap.reviewOutbox.length, 1);
      assert.equal(heldSnap.reviewOutbox[0]?.state, "needs_confirmation");
      assert.deepEqual(heldSnap.reviewPrompt?.reason, ["stale_revision"]);
      assert.equal(heldSnap.reviewPrompt?.revision, 1);
      assert.equal(heldSnap.reviewPrompt?.latestRevision, 2);
      assert.deepEqual(heldSnap.reviewPrompt?.readyPages, [2]);
      assert.equal(readFileSync(`${plan.path}.mark`, "utf8"), "v1 offline ink sidecar");
      assert.equal(plan.outboxFiles().length, 2);

      // Cancelling keeps the queued draft and ink held, and later polls must not auto-submit it.
      plan.controller.cancelReview();
      assert.equal(plan.controller.getSnapshot().reviewPrompt, null);
      plan.advance(10_000);
      await plan.controller.pollOnce();
      assert.equal(plan.server.submittedReviews.length, 0);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 1);

      // Tapping Send review again surfaces the same stale confirmation.
      const recheck = await plan.controller.sendReview();
      assert.equal(recheck.outcome, "needs_confirmation");
      assert.equal(recheck.prompt?.revision, 1);
      assert.equal(recheck.prompt?.latestRevision, 2);
      assert.equal(plan.server.submittedReviews.length, 0);

      // Explicit confirmation submits the held v1 review once.
      const confirmed = await plan.controller.confirmReview();
      assert.equal(confirmed.outcome, "sent");
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(plan.server.submittedReviews[0]?.revision, 1);
      assert.equal(plan.controller.getSnapshot().reviewOutbox.length, 0);
      assert.equal(plan.controller.getSnapshot().reviewPrompt, null);
      assert.equal(readFileSync(`${plan.path}.mark`, "utf8"), "v1 offline ink sidecar");
    });
  });

  it("fails closed when points are missing with visibility flags set or eraser trail references are invalid", async () => {
    await withPlan(async (plan) => {
      // Case 1: stroke with 0 returned points but 3 visible flags must be unreadable, never erased.
      plan.draw(0);
      plan.host.docElementsByPage[1] = [
        {
          uuid: "zero-pts-visible-flags",
          type: 0,
          numInPage: 1,
          thickness: 5,
          stroke: {
            penColor: 0x00,
            penType: 10,
            points: makeSdkAccessor([]),
            flagDraw: makeSdkAccessor([true, true, true]),
            eraseLineTrailNums: makeSdkAccessor([]),
          },
        },
      ];

      const zeroPts = await plan.controller.sendReview();
      assert.equal(zeroPts.outcome, "needs_confirmation");
      assert.deepEqual(zeroPts.prompt?.readyPages, [0]);
      assert.deepEqual(
        zeroPts.prompt?.unreadablePages.map((u) => u.page),
        [1],
      );
      assert.deepEqual(plan.server.submittedReviews, []);

      // Case 2: erased stroke with an invalid trail number (NaN) must fail closed, never be sent.
      plan.host.docElementsByPage[1] = [
        makeVisibleStroke("bad-num", Number.NaN, 260),
        {
          uuid: "eraser-valid-ref",
          type: 0,
          numInPage: 2,
          thickness: 10,
          stroke: {
            penColor: 0x00,
            penType: 10,
            points: makeSdkAccessor([
              { x: 100, y: 260 },
              { x: 700, y: 260 },
            ]),
            flagDraw: makeSdkAccessor([true, true]),
            eraseLineTrailNums: makeSdkAccessor([1]),
          },
        },
      ];

      const invalidStrokeNum = await plan.controller.sendReview();
      assert.equal(invalidStrokeNum.outcome, "needs_confirmation");
      assert.deepEqual(invalidStrokeNum.prompt?.readyPages, [0]);
      assert.deepEqual(
        invalidStrokeNum.prompt?.unreadablePages.map((u) => u.page),
        [1],
      );
      assert.deepEqual(plan.server.submittedReviews, []);

      // Case 3: eraser with a negative or unmatched trail reference must fail closed.
      for (const badRef of [-1, 999, 1.5]) {
        plan.host.docElementsByPage[1] = [
          makeVisibleStroke("s-good", 1, 260),
          {
            uuid: `eraser-bad-ref-${badRef}`,
            type: 0,
            numInPage: 2,
            thickness: 10,
            stroke: {
              penColor: 0x00,
              penType: 10,
              points: makeSdkAccessor([
                { x: 100, y: 260 },
                { x: 700, y: 260 },
              ]),
              flagDraw: makeSdkAccessor([true, true]),
              eraseLineTrailNums: makeSdkAccessor([badRef]),
            },
          },
        ];

        const invalidRef = await plan.controller.sendReview();
        assert.equal(invalidRef.outcome, "needs_confirmation");
        assert.deepEqual(invalidRef.prompt?.readyPages, [0]);
        assert.deepEqual(
          invalidRef.prompt?.unreadablePages.map((u) => u.page),
          [1],
        );
      }

      assert.deepEqual(plan.server.submittedReviews, []);
    });
  });

  it("surfaces dropped and delivered queued reviews on automatic poll while keeping ink on device", async () => {
    await withPlan(async (plan) => {
      // Part A: offline send, stay on Sheet, Wi-Fi returns -> automatic poll updates reviewNotice to sent.
      writeFileSync(`${plan.path}.mark`, "poll ink sidecar");
      plan.draw(2, 220);
      plan.server.offline = true;

      const queued = await plan.controller.sendReview();
      assert.equal(queued.outcome, "queued_offline");
      assert.equal(plan.controller.getSnapshot().reviewNotice?.outcome, "queued_offline");

      plan.server.offline = false;
      plan.advance(10_000);
      await plan.controller.pollOnce();

      const deliveredSnap = plan.controller.getSnapshot();
      assert.equal(deliveredSnap.reviewOutbox.length, 0);
      assert.equal(deliveredSnap.reviewNotice?.outcome, "sent");
      assert.deepEqual(deliveredSnap.reviewNotice?.pages, [2]);

      assert.match(deliveredSnap.reviewNotice?.message ?? "", /Read my notes and revise the plan/);

      assert.equal(deliveredSnap.banner?.kind, "ok");
      assert.match(deliveredSnap.banner?.text ?? "", /Read my notes and revise the plan/);

      // Part 7: restart with queued ink and 409 review_file_unknown -> poll surfaces notice & banner, ink stays.
      plan.draw(3, 300);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      const restarted = await plan.restart();
      plan.server.offline = false;
      plan.advance(10_000);

      plan.server.reviewBeginFault = () => ({
        status: 409,
        code: "review_file_unknown",
        message: "Unknown review PDF hash for document/revision",
      });

      await restarted.pollOnce();

      const droppedSnap = restarted.getSnapshot();
      assert.equal(droppedSnap.reviewOutbox.length, 0);
      assert.equal(droppedSnap.reviewNotice?.outcome, "error");
      assert.deepEqual(droppedSnap.reviewNotice?.pages, [3]);
      assert.equal(
        droppedSnap.reviewNotice?.message,
        "Not sent: Unknown review PDF hash for document/revision",
      );
      assert.equal(droppedSnap.banner?.kind, "error");
      assert.equal(
        droppedSnap.banner?.text,
        "Not sent: Unknown review PDF hash for document/revision",
      );
      assert.equal(readFileSync(`${plan.path}.mark`, "utf8"), "poll ink sidecar");
    });
  });

  it("surfaces delivered review outcome on Retry now while preserving banner for non-review sends", async () => {
    await withPlan(async (plan) => {
      // Queued review delivered via Retry now -> reviewNotice + banner match Send review delivered outcome.
      plan.draw(2, 240);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.offline = false;
      await plan.controller.flushOutbox(true);

      const reviewSnap = plan.controller.getSnapshot();
      assert.equal(reviewSnap.reviewOutbox.length, 0);
      assert.equal(reviewSnap.reviewNotice?.outcome, "sent");
      assert.deepEqual(reviewSnap.reviewNotice?.pages, [2]);

      assert.match(reviewSnap.reviewNotice?.message ?? "", /Read my notes and revise the plan/);

      assert.equal(reviewSnap.banner?.kind, "ok");
      assert.match(reviewSnap.banner?.text ?? "", /Read my notes and revise the plan/);

      // Non-review send delivered via Retry now -> keeps existing "1 send delivered from outbox." banner.
      plan.controller.clearReviewNotice();
      plan.host.currentPage = 4;
      plan.draw(4, 300);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendGesture("page")).outcome, "queued_offline");

      plan.server.offline = false;
      await plan.controller.flushOutbox(true);

      const promptSnap = plan.controller.getSnapshot();
      assert.equal(promptSnap.outbox.length, 0);
      assert.equal(promptSnap.banner?.kind, "ok");
      assert.equal(promptSnap.banner?.text, "1 send delivered from outbox.");
    });
  });
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((r) => {
    resolve = r;
  });

  return { promise, resolve };
}

describe("review: outbox retry busy state and coalescing", () => {
  it("coalesces two Retry now taps into one flush and one set of requests, even while queued behind other work", async () => {
    await withPlan(async (plan) => {
      plan.draw(2, 220);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      // Keep the server failing with 503 so an uncoalesced second flush would make a second POST.
      plan.server.offline = false;
      plan.server.reviewBeginFault = () => ({
        status: 503,
        code: "unavailable",
        message: "Temporary outage",
      });
      plan.server.requests.length = 0;

      // Part 1: block the serialized queue with a slow refreshActivePage(), then tap Retry twice.
      const queueGate = deferred();
      const origGetCurrentFilePath = plan.host.getCurrentFilePath.bind(plan.host);
      let blockNextPathRead = true;

      plan.host.getCurrentFilePath = async () => {
        if (blockNextPathRead) {
          blockNextPathRead = false;
          await queueGate.promise;
        }

        return origGetCurrentFilePath();
      };

      const blocker = plan.controller.refreshActivePage();
      const firstTap = plan.controller.flushOutbox(true);
      const busyOnFirstTap = plan.controller.getSnapshot().busy;

      const secondTap = plan.controller.flushOutbox(true);
      queueGate.resolve();
      await Promise.all([blocker, firstTap, secondTap]);

      assert.equal(reviewPosts(plan).length, 1, "waiting Retry taps must coalesce into one flush");
      assert.equal(
        busyOnFirstTap,
        true,
        "busy must turn true immediately on tap even while waiting in runSerialized",
      );
      assert.equal(plan.controller.getSnapshot().busy, false);

      // Part 2: tap Retry twice while the first retry is actively running inside runSerialized.
      plan.server.requests.length = 0;
      const permGate = deferred();
      const origHasPermission = plan.host.hasPermission.bind(plan.host);
      let internetChecks = 0;

      plan.host.hasPermission = async (perm) => {
        if (perm === PERM_INTERNET) {
          internetChecks += 1;

          if (internetChecks === 1) {
            await permGate.promise;
          }
        }

        return origHasPermission(perm);
      };

      const runningTap = plan.controller.flushOutbox(true);
      assert.equal(plan.controller.getSnapshot().busy, true);
      const duplicateTap = plan.controller.flushOutbox(true);
      permGate.resolve();
      await Promise.all([runningTap, duplicateTap]);

      assert.equal(internetChecks, 1, "second tap during active retry must not queue a new flush");
      assert.equal(reviewPosts(plan).length, 1, "only one set of review requests should be sent");
      assert.equal(plan.controller.getSnapshot().busy, false);
    });
  });

  it("sets busy true during Retry now and clears it on success, missing permission, network error, and thrown error", async () => {
    await withPlan(async (plan) => {
      // 1. Success path.
      plan.draw(2, 220);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      plan.server.offline = false;

      const gate = deferred();
      const origHasPermission = plan.host.hasPermission.bind(plan.host);
      let blockOnce = true;

      plan.host.hasPermission = async (perm) => {
        if (perm === PERM_INTERNET && blockOnce) {
          blockOnce = false;
          await gate.promise;
        }

        return origHasPermission(perm);
      };

      const busyTrail: boolean[] = [];
      const unsubscribe = plan.controller.subscribe((snap) => busyTrail.push(snap.busy));

      try {
        const retry = plan.controller.flushOutbox(true);
        assert.equal(plan.controller.getSnapshot().busy, true);
        gate.resolve();
        await retry;

        assert.equal(plan.controller.getSnapshot().busy, false);
        assert.equal(plan.server.submittedReviews.length, 1);
        assert.ok(busyTrail.includes(true), "busy should be emitted as true during retry");
      } finally {
        unsubscribe();
        plan.host.hasPermission = origHasPermission;
      }

      // 2. Missing INTERNET permission path.
      plan.draw(3, 240);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      plan.server.offline = false;

      plan.host.permissions[PERM_INTERNET] = 0;
      const permGate = deferred();
      const origRequestPermission = plan.host.requestPermission.bind(plan.host);

      plan.host.requestPermission = async (perm, rationale) => {
        if (perm === PERM_INTERNET) {
          await permGate.promise;

          return 0;
        }

        return origRequestPermission(perm, rationale);
      };

      const missingPermSnapshots: Array<{ busy: boolean; banner?: string }> = [];

      const unsubPerm = plan.controller.subscribe((snap) =>
        missingPermSnapshots.push({ busy: snap.busy, banner: snap.banner?.text }),
      );

      try {
        const retry = plan.controller.flushOutbox(true);
        assert.equal(plan.controller.getSnapshot().busy, true);
        permGate.resolve();
        await retry;

        assert.equal(plan.controller.getSnapshot().busy, false);

        const warningSnap = missingPermSnapshots.find((s) =>
          s.banner?.includes("INTERNET permission is required"),
        );

        assert.ok(warningSnap, "missing permission warning banner should be emitted");
        assert.equal(
          warningSnap.busy,
          false,
          "busy must be false when missing-permission banner appears",
        );
      } finally {
        unsubPerm();
        plan.host.requestPermission = origRequestPermission;
        plan.host.permissions[PERM_INTERNET] = 2;
      }

      // 3. Network error path (server offline).
      plan.server.offline = true;
      const netTrail: boolean[] = [];
      const unsubNet = plan.controller.subscribe((snap) => netTrail.push(snap.busy));

      try {
        await plan.controller.flushOutbox(true);
        assert.ok(netTrail.includes(true), "busy should turn true on offline retry");
        assert.equal(plan.controller.getSnapshot().busy, false);
      } finally {
        unsubNet();
        plan.server.offline = false;
      }

      // 4. Thrown error path (persist fails mid-flush).
      const origWritePrivateText = plan.storage.writePrivateText.bind(plan.storage);
      plan.storage.writePrivateText = async () => {
        throw new Error("disk full during retry");
      };

      try {
        await assert.rejects(() => plan.controller.flushOutbox(true), /disk full during retry/);
        assert.equal(
          plan.controller.getSnapshot().busy,
          false,
          "busy must clear after thrown error",
        );
      } finally {
        plan.storage.writePrivateText = origWritePrivateText;
      }
    });
  });

  it("clears busy before a held review's confirmation appears so confirmation is immediately usable", async () => {
    await withPlan(async (plan) => {
      plan.draw(2, 220);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");

      plan.server.registerRevision({
        documentId: PLAN_ID,
        sessionId: "ses_open",
        title: "Open plan",
        revision: 2,
        latestRevision: 2,
        pdfBytes: makeFakePdfBytes("v2 while offline"),
      });
      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;

      let sawBusyDuringRetry = false;
      const promptSnapshots: Array<{ busy: boolean; title: string }> = [];

      const unsubscribe = plan.controller.subscribe((snap) => {
        if (snap.busy) {
          sawBusyDuringRetry = true;
        }

        if (snap.reviewPrompt) {
          promptSnapshots.push({ busy: snap.busy, title: snap.reviewPrompt.title });
        }
      });

      try {
        await plan.controller.flushOutbox(true);
      } finally {
        unsubscribe();
      }

      assert.equal(
        sawBusyDuringRetry,
        true,
        "Retry now must set busy while checking queued review",
      );
      assert.ok(promptSnapshots.length > 0, "held stale review confirmation prompt must appear");
      assert.ok(
        promptSnapshots.every((s) => s.busy === false),
        `busy must already be false when confirmation appears, got ${JSON.stringify(promptSnapshots)}`,
      );
      assert.equal(plan.controller.getSnapshot().busy, false);

      const confirmed = await plan.controller.confirmReview();
      assert.equal(confirmed.outcome, "sent");
      assert.equal(plan.server.submittedReviews.length, 1);
      assert.equal(plan.controller.getSnapshot().busy, false);
    });
  });

  it("keeps automatic poll and flushOutbox(false) silent (busy stays false) while flushOutbox(true) sets busy", async () => {
    await withPlan(async (plan) => {
      // Automatic poll stays silent.
      plan.draw(2, 220);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      plan.server.offline = false;
      plan.advance(10_000);

      const pollBusy: boolean[] = [];
      const unsubPoll = plan.controller.subscribe((snap) => pollBusy.push(snap.busy));

      try {
        await plan.controller.pollOnce();
      } finally {
        unsubPoll();
      }

      assert.ok(
        pollBusy.every((b) => b === false),
        "pollOnce must never set busy",
      );
      assert.equal(plan.server.submittedReviews.length, 1);

      // Silent flushOutbox(false) stays silent.
      plan.draw(3, 240);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      plan.server.offline = false;
      plan.advance(10_000);

      const silentFlushBusy: boolean[] = [];
      const unsubSilent = plan.controller.subscribe((snap) => silentFlushBusy.push(snap.busy));

      try {
        await plan.controller.flushOutbox(false);
      } finally {
        unsubSilent();
      }

      assert.ok(
        silentFlushBusy.every((b) => b === false),
        "flushOutbox(false) must never set busy",
      );
      assert.equal(plan.server.submittedReviews.length, 2);

      // Contrast: user retry flushOutbox(true) DOES set busy.
      plan.draw(4, 260);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      plan.server.offline = false;

      const userRetryBusy: boolean[] = [];
      const unsubUser = plan.controller.subscribe((snap) => userRetryBusy.push(snap.busy));

      try {
        await plan.controller.flushOutbox(true);
      } finally {
        unsubUser();
      }

      assert.ok(userRetryBusy.includes(true), "flushOutbox(true) must set busy");
      assert.equal(plan.controller.getSnapshot().busy, false);
      assert.equal(plan.server.submittedReviews.length, 3);
    });
  });

  it("lets Send review and Send page pressed during a retry finish with their own results without busy clobber", async () => {
    await withPlan(async (plan) => {
      // Queue page 2 offline, reconnect, draw page 3.
      plan.draw(2, 220);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      plan.server.offline = false;
      plan.draw(3, 260);

      const retryGate = deferred();
      const origHasPermission = plan.host.hasPermission.bind(plan.host);
      let pausedFirstRetryCheck = false;

      plan.host.hasPermission = async (perm) => {
        if (perm === PERM_INTERNET && !pausedFirstRetryCheck) {
          pausedFirstRetryCheck = true;
          await retryGate.promise;
        }

        return origHasPermission(perm);
      };

      try {
        const retryPromise = plan.controller.flushOutbox(true);
        assert.equal(plan.controller.getSnapshot().busy, true);

        // Press Send review while retry is in flight.
        const reviewPromise = plan.controller.sendReview();
        // Press Send page too while retry and Send review are queued.
        plan.host.currentPage = 4;
        plan.draw(4, 300);
        const pagePromise = plan.controller.sendGesture("page");

        retryGate.resolve();

        const [, reviewResult, pageResult] = await Promise.all([
          retryPromise,
          reviewPromise,
          pagePromise,
        ]);

        assert.equal(reviewResult.outcome, "sent");
        assert.deepEqual(reviewResult.pages, [3, 4]);
        assert.equal(pageResult.outcome, "sent");
        assert.equal(plan.server.submittedReviews.length, 2);
        assert.equal(plan.server.recordedPrompts.length, 1);
        assert.equal(plan.controller.getSnapshot().busy, false);
      } finally {
        plan.host.hasPermission = origHasPermission;
      }

      // Also verify a held stale prompt from an in-flight retry does not leak onto a queued Send review.
      plan.draw(5, 320);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      plan.server.registerRevision({
        documentId: PLAN_ID,
        sessionId: "ses_open",
        title: "Open plan",
        revision: 2,
        latestRevision: 2,
        pdfBytes: makeFakePdfBytes("v2 stale during sendReview"),
      });
      plan.server.setLatestRevision(PLAN_ID, 2);
      plan.server.offline = false;

      const staleGate = deferred();
      let pausedStaleCheck = false;

      plan.host.hasPermission = async (perm) => {
        if (perm === PERM_INTERNET && !pausedStaleCheck) {
          pausedStaleCheck = true;
          await staleGate.promise;
        }

        return origHasPermission(perm);
      };

      try {
        const retryPromise = plan.controller.flushOutbox(true);
        // Switch away to a notebook before pressing Send review so Send review returns not_a_plan.
        plan.host.currentFilePath = "/storage/emulated/0/Note/scratch.note";
        const reviewPromise = plan.controller.sendReview();
        staleGate.resolve();

        const [, reviewResult] = await Promise.all([retryPromise, reviewPromise]);
        assert.equal(reviewResult.outcome, "not_a_plan");
        assert.equal(
          plan.controller.getSnapshot().reviewPrompt,
          null,
          "stale prompt from finished retry must not linger after queued Send review runs",
        );
        assert.equal(plan.controller.getSnapshot().busy, false);
      } finally {
        plan.host.hasPermission = origHasPermission;
      }
    });
  });

  it("keeps busy true across a handoff when Retry now is queued behind another busy operation", async () => {
    await withPlan(async (plan) => {
      plan.draw(2, 220);
      plan.server.offline = true;
      assert.equal((await plan.controller.sendReview()).outcome, "queued_offline");
      plan.server.offline = false;

      // Pause sendGesture("page") after it sets busy=true (during DOC page image export).
      const captureReached = deferred();
      const captureGate = deferred();
      const origGenerateDocImage = plan.host.generateCurrentDocImage.bind(plan.host);
      let pausedCapture = false;

      plan.host.generateCurrentDocImage = async (page, pngPath) => {
        if (!pausedCapture) {
          pausedCapture = true;
          captureReached.resolve();
          await captureGate.promise;
        }

        return origGenerateDocImage(page, pngPath);
      };

      const retryReached = deferred();
      const retryGate = deferred();
      const origHasPermission = plan.host.hasPermission.bind(plan.host);
      let pausedRetry = false;

      plan.host.hasPermission = async (perm) => {
        if (perm === PERM_INTERNET && pausedCapture && !pausedRetry) {
          pausedRetry = true;
          retryReached.resolve();
          await retryGate.promise;
        }

        return origHasPermission(perm);
      };

      plan.host.currentPage = 4;
      plan.draw(4, 300);

      const busyDuringHandoff: boolean[] = [];
      let tracking = false;

      const unsubscribe = plan.controller.subscribe((snap) => {
        if (tracking) {
          busyDuringHandoff.push(snap.busy);
        }
      });

      let retryPromise: Promise<void> | null = null;

      try {
        const sendPromise = plan.controller.sendGesture("page");
        await captureReached.promise;
        assert.equal(plan.controller.getSnapshot().busy, true);

        // Tap Retry now while sendGesture is busy; track busy until retry itself starts.
        tracking = true;
        retryPromise = plan.controller.flushOutbox(true);
        captureGate.resolve();
        const sendResult = await sendPromise;
        assert.equal(sendResult.outcome, "sent");

        // sendGesture finished, but retry is still blocked on retryGate -> busy must STILL be true!
        await retryReached.promise;

        const busyWhileRetryBlocked = plan.controller.getSnapshot().busy;
        tracking = false;
        retryGate.resolve();
        await retryPromise;

        assert.equal(
          busyWhileRetryBlocked,
          true,
          "first operation finishing must not clear busy while queued retry is still running",
        );
        assert.ok(
          busyDuringHandoff.every((b) => b === true),
          `busy dipped to false during handoff: ${JSON.stringify(busyDuringHandoff)}`,
        );
        assert.equal(plan.controller.getSnapshot().busy, false);
        assert.equal(plan.server.submittedReviews.length, 1);
      } finally {
        captureGate.resolve();
        retryGate.resolve();
        await retryPromise?.catch(() => {});
        unsubscribe();
        plan.host.generateCurrentDocImage = origGenerateDocImage;
        plan.host.hasPermission = origHasPermission;
      }
    });
  });
});
