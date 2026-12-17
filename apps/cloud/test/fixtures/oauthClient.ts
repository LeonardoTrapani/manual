// An MCP client connected the way a person connects one: the server's 401 sends the official SDK to
// discovery + DCR + `/api/auth/oauth2/authorize`, mock Google signs the person in, `/consent`
// approves the client, and the SDK exchanges the PKCE code for an OAuth 2.1 access token.

import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Option } from "effect";
import { randomBase64Url } from "manual/src/core/ids.ts";

import {
  approveConsentInBrowser,
  createWorkspaceWithMockGoogle,
  openBrowserJar,
  sdkProvider,
} from "./browser.ts";

const REDIRECT_URI = "http://127.0.0.1:43210/callback";

/** Connects `clientName` to the workspace belonging to synthetic Google user `userKey`. */
const connected = (url: string, clientName: string, userKey: string) =>
  Effect.gen(function* () {
    const state = randomBase64Url(16);
    const { box, provider } = sdkProvider(REDIRECT_URI, state, clientName);

    const transport = () =>
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { authProvider: provider });

    const refused = transport();

    yield* Effect.promise(() =>
      assert.rejects(new Client({ name: clientName, version: "1.0.0" }).connect(refused)),
    );

    const authorizeUrl = Option.getOrThrow(box.authUrl);
    const jar = yield* openBrowserJar;
    const { spaceId } = yield* createWorkspaceWithMockGoogle(url, jar, userKey);
    const callback = yield* approveConsentInBrowser(url, jar, authorizeUrl, clientName);

    assert.equal(callback.searchParams.get("state"), state);
    yield* Effect.promise(() => refused.finishAuth(callback.searchParams.get("code") ?? ""));

    const client = yield* Effect.acquireRelease(
      Effect.promise(() => {
        const next = new Client({ name: clientName, version: "1.0.0" });

        return next.connect(transport()).then(() => next);
      }),
      (open) => Effect.promise(() => open.close()),
    );

    const tokens = Option.getOrThrow(box.tokens);

    return {
      client,
      spaceId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? "",
      clientId: Option.getOrThrow(box.client).client_id,
      jar,
    };
  });

/** A new workspace, created via mock Google sign-in while its first MCP client connects. */
export const connectNewWorkspace = (url: string, label: string) =>
  Effect.gen(function* () {
    const { accessToken, client, clientId, jar, refreshToken, spaceId } = yield* connected(
      url,
      label,
      label,
    );

    return {
      client,
      userKey: label,
      space: spaceId,
      accessToken,
      refreshToken,
      clientId,
      jar,
    };
  });

/** One more MCP client connected to the workspace owned by synthetic Google user `userKey`. */
export const connectClient = (url: string, name: string, userKey: string) =>
  Effect.map(connected(url, name, userKey), ({ client }) => client);
