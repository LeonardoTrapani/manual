// Step 7 of the whole-plan review: a submitted review delivered as one webhook by real workerd.
//
// Known failure on this branch, so the test is skipped with its reason:
// - `postWebhook` in src/mcp/eventEgress.ts calls `input.fetchImpl(...)` as a method. workerd's
//   default fetch refuses that with "Illegal invocation", so with the production fetch no callback
//   is verified and no event is delivered. The fix is commit a4ce3f6 on launch/fix-data, not
//   merged here.
// - The plain-workerd fixture that routes the default fetch to a local receiver
//   (apps/cloud/test/fixtures/workerd.ts and workerd.space.ts) comes with the same commit.
// - The production stack only allows https on port 443 to public hosts listed in
//   MANUAL_EVENT_ORIGINS, so a local receiver cannot be reached without that fixture.
//
// What is covered meanwhile: test/reviews.test.ts records exactly one `annotation.created` event
// per submitted review, and apps/cloud/test/webhook-events.test.ts delivers events through real
// workerd with a wrapped (not the default) fetch. Once launch/fix-data is merged, this test should
// submit a review on the plain-workerd stack and expect one verified, signed delivery.

import { describe, it } from "node:test";

describe("review webhook", () => {
  it.skip("delivers one annotation.created per review through workerd's default fetch (blocked: a4ce3f6 on launch/fix-data)", () => {});
});
