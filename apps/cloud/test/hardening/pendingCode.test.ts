import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect } from "effect";

import {
  authorizeClient,
  connectAgent,
  exchangeCode,
  mcpPing,
  requestCode,
} from "../fixtures/agents.ts";
import {
  createWorkspaceWithMockGoogle,
  openBrowserJar,
  revokeGrantInBrowser,
} from "../fixtures/browser.ts";
import { run, runningStack, stateDirectory } from "../fixtures/stack.ts";

const REDIRECT = "http://127.0.0.1:47501/callback";

describe("Revoking an agent ends its pending authorization codes", () => {
  it("refuses a code issued before the revoke, even after the client is approved again", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const url = yield* runningStack(dir);
        const jar = yield* openBrowserJar;

        yield* createWorkspaceWithMockGoogle(url, jar, "Alice");

        const first = yield* connectAgent(url, jar, "Pending Agent", 47501);

        // Already consented: the authorization endpoint hands out a code at once. Keep it unredeemed.
        const pending = yield* requestCode(url, jar, first.clientId, "Pending Agent", REDIRECT);

        yield* revokeGrantInBrowser(url, jar);

        const again = yield* authorizeClient(url, jar, first.clientId, "Pending Agent", REDIRECT);

        assert.equal((yield* mcpPing(url, again.accessToken)).status, 200);

        const replayed = yield* exchangeCode(url, first.clientId, REDIRECT, pending);

        assert.ok(
          replayed.status >= 400,
          `a code from before the revoke was redeemed (${replayed.status}): ${replayed.text}`,
        );
      }),
    ));
});
