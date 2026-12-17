import assert from "node:assert/strict";
import { it } from "node:test";

import { recentSends } from "../build/test-dist/ui/recentSends.js";
import { openTestPlan } from "./reviewFixtures.ts";

it("counts a review once before limiting history and keeps standalone sends separate", async () => {
  const plan = await openTestPlan();

  try {
    plan.draw(1);
    const { review } = await plan.controller.sendReview();
    assert.ok(review);
    const snap = plan.controller.getSnapshot();
    assert.equal(recentSends(snap)[0]?.title, "Review · Open plan v1 · 1 page");

    const prompt = review.prompts[0];
    const received = Array.from({ length: 21 }, (_, page) => page);
    const prompts = received.map((page) => ({ ...prompt, id: `review-page-${page}` }));
    const page = { ...prompt, id: "separate" };
    const lasso = { ...prompt, id: "selection", kind: "lasso" };

    const history = {
      ...snap,
      reviews: [{ ...review, received, prompts }],
      activePrompts: [...prompts, page, lasso],
    };

    const rows = recentSends(history);
    assert.deepEqual(
      rows.map((row) => row.id),
      [review.id, page.id, lasso.id],
    );
    assert.equal(rows[0].title, "Review · Open plan v1 · 21 pages");
    assert.ok(rows.every((row) => row.label === "Sent" && !row.detail));
    assert.match(rows[1].title, /^Page/);
    assert.match(rows[2].title, /^Lasso/);

    const blocked = { ...page, status: "delivering", reason: "host_auth_required" };
    const [action] = recentSends({ ...history, activePrompts: [blocked] });
    assert.equal(action.label, "T3 sign-in required");
    assert.match(action.detail, /manual t3-login/);

    const seen = prompts.map((p) => ({ ...p, status: "seen" }));
    const partial = [...seen.slice(1), prompts[0]];
    assert.equal(recentSends({ ...history, activePrompts: partial })[0].label, "Sent");
    assert.equal(recentSends({ ...history, activePrompts: seen })[0].label, "Read by agent");
  } finally {
    await plan.close();
  }
});
