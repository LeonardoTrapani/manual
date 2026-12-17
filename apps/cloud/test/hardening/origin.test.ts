import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect } from "effect";

import { connectAgent, mcpPing } from "../fixtures/agents.ts";
import { createWorkspaceWithMockGoogle, openBrowserJar } from "../fixtures/browser.ts";
import { run, runningStack, stateDirectory } from "../fixtures/stack.ts";

describe("A browser page's Origin on /mcp", () => {
  it("refuses a foreign page for an OAuth agent, as it does for a static token", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const url = yield* runningStack(dir);
        const jar = yield* openBrowserJar;

        yield* createWorkspaceWithMockGoogle(url, jar, "Alice");

        const agent = yield* connectAgent(url, jar, "Origin Agent", 47301);

        assert.equal((yield* mcpPing(url, agent.accessToken)).status, 200);
        assert.equal((yield* mcpPing(url, agent.accessToken, { origin: url })).status, 200);

        const foreign = yield* mcpPing(url, agent.accessToken, {
          origin: "https://attacker.example",
        });

        assert.equal(foreign.status, 403, foreign.text);
      }),
    ));
});
