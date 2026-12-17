import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest } from "effect/http";

import { connectAgent, mcpPing } from "../fixtures/agents.ts";
import {
  createWorkspaceWithMockGoogle,
  extractGrantIds,
  openBrowserJar,
  revokeGrantInBrowser,
} from "../fixtures/browser.ts";
import { run, runningStack, stateDirectory, withAuthD1 } from "../fixtures/stack.ts";

/** Better Auth endpoints Manual does not use that change consents, clients, tokens or accounts. */
const ALTERNATE_MUTATIONS = [
  "/oauth2/delete-consent",
  "/oauth2/update-consent",
  "/oauth2/create-client",
  "/oauth2/update-client",
  "/oauth2/delete-client",
  "/oauth2/client/rotate-secret",
  "/admin/oauth2/create-client",
  "/admin/oauth2/update-client",
  "/unlink-account",
  "/update-user",
];

describe("Revoking an agent has one complete path", () => {
  it("refuses Better Auth's own consent, client and account mutations, and Manual's revoke leaves no usable token row", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const url = yield* runningStack(dir);
        const jar = yield* openBrowserJar;

        yield* createWorkspaceWithMockGoogle(url, jar, "Alice");

        const agent = yield* connectAgent(url, jar, "Revoked Agent", 47201);
        const home = yield* jar.send(`${url}/`);
        const [consentId = ""] = extractGrantIds(home.body);

        assert.ok(consentId.length > 0);

        // Each is refused, even for the signed-in owner with a valid body.
        const statuses = yield* Effect.forEach(
          ALTERNATE_MUTATIONS,
          (path) =>
            Effect.map(
              jar.send(`${url}/api/auth${path}`, {
                method: "POST",
                mode: "cors",
                headers: { "Content-Type": "application/json", Origin: url },
                // Ids are base64url, so they need no escaping.
                body: `{"id":"${consentId}","client_id":"${agent.clientId}","name":"x"}`,
              }),
              (res) => [path, res.status] as const,
            ),
          { concurrency: 1 },
        );

        assert.deepEqual(
          statuses,
          Arr.map(ALTERNATE_MUTATIONS, (path) => [path, 404] as const),
        );

        // The consent survived those calls, and the agent still works.
        assert.equal((yield* mcpPing(url, agent.accessToken)).status, 200);

        yield* revokeGrantInBrowser(url, jar, consentId);

        const left = yield* withAuthD1(dir, (db) => {
          const count = (table: string) =>
            Number(
              db
                .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE clientId = ?`)
                .get(agent.clientId)?.n ?? -1,
            );

          return {
            oauthConsent: count("oauthConsent"),
            oauthRefreshToken: count("oauthRefreshToken"),
            oauthAccessToken: count("oauthAccessToken"),
          };
        });

        assert.deepEqual(left, { oauthConsent: 0, oauthRefreshToken: 0, oauthAccessToken: 0 });

        const refreshed = yield* HttpClient.execute(
          HttpClientRequest.post(`${url}/api/auth/oauth2/token`).pipe(
            HttpClientRequest.bodyUrlParams(
              new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: agent.refreshToken,
                client_id: agent.clientId,
                resource: `${url}/mcp`,
              }),
            ),
          ),
        );

        assert.ok(refreshed.status >= 400, `refresh after revoke answered ${refreshed.status}`);
        assert.equal((yield* mcpPing(url, agent.accessToken)).status, 401);
      }),
    ));
});
