import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect } from "effect";

import { authorizeClient, connectAgent, mcpPing } from "../fixtures/agents.ts";
import {
  createWorkspaceWithMockGoogle,
  openBrowserJar,
  revokeGrantInBrowser,
} from "../fixtures/browser.ts";
import { run, runningStack, stateDirectory } from "../fixtures/stack.ts";

describe("An access token is bound to the consent it was issued under", () => {
  it("keeps a token issued before a revoke dead after the same client is authorized again", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const url = yield* runningStack(dir);
        const jar = yield* openBrowserJar;

        yield* createWorkspaceWithMockGoogle(url, jar, "Alice");

        const first = yield* connectAgent(url, jar, "Rebound Agent", 47101);

        assert.equal((yield* mcpPing(url, first.accessToken)).status, 200);

        yield* revokeGrantInBrowser(url, jar);

        assert.equal((yield* mcpPing(url, first.accessToken)).status, 401);

        // Tokens carry whole seconds: a later second for the new consent.
        yield* Effect.sleep("1100 millis");

        const second = yield* authorizeClient(
          url,
          jar,
          first.clientId,
          "Rebound Agent",
          "http://127.0.0.1:47101/callback",
        );

        assert.equal((yield* mcpPing(url, second.accessToken)).status, 200);
        assert.equal(
          (yield* mcpPing(url, first.accessToken)).status,
          401,
          "a token from the revoked consent must stay dead under the new one",
        );
      }),
    ));
});
