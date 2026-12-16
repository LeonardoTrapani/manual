// An MCP client connected the way a person connects one: the server's 401 sends the official SDK to
// the sign-in pages, a passkey and the consent page answer, and the SDK exchanges the code.

import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Option } from "effect";
import { randomBase64Url } from "manual/src/core/ids.ts";

import {
  approveConsentInBrowser,
  type BrowserJar,
  createWorkspaceInBrowser,
  issueInvite,
  openBrowserJar,
  sdkProvider,
  signInInBrowser,
} from "./browser.ts";
import {
  createSoftwareAuthenticator,
  type SoftwareAuthenticator,
} from "./softwareAuthenticator.ts";

const REDIRECT_URI = "http://127.0.0.1:43210/callback";

/** Connects `name`; `signIn` gets the browser to a signed-in session, from the page it was sent to. */
const connected = <A, E, R>(
  url: string,
  name: string,
  signIn: (jar: BrowserJar, returnTo: string) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const state = randomBase64Url(16);
    const { box, provider } = sdkProvider(REDIRECT_URI, state, name);

    const transport = () =>
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { authProvider: provider });

    const refused = transport();

    yield* Effect.promise(() =>
      assert.rejects(new Client({ name, version: "1.0.0" }).connect(refused)),
    );

    const authorizeUrl = Option.getOrThrow(box.authUrl);
    const jar = yield* openBrowserJar;
    const signedIn = yield* signIn(jar, `${authorizeUrl.pathname}${authorizeUrl.search}`);
    const callback = yield* approveConsentInBrowser(url, jar, authorizeUrl);

    assert.equal(callback.searchParams.get("state"), state);
    yield* Effect.promise(() => refused.finishAuth(callback.searchParams.get("code") ?? ""));

    const client = yield* Effect.acquireRelease(
      Effect.promise(() => {
        const next = new Client({ name, version: "1.0.0" });

        return next.connect(transport()).then(() => next);
      }),
      (open) => Effect.promise(() => open.close()),
    );

    const accessToken = Option.getOrThrow(box.tokens).access_token;

    return { client, signedIn, accessToken };
  });

/** A new workspace, created from an invite with a new passkey while its first client connects. */
export const connectNewWorkspace = (url: string, label: string) =>
  Effect.gen(function* () {
    const invite = yield* issueInvite(url, label);
    const authenticator = createSoftwareAuthenticator();

    const { accessToken, client, signedIn } = yield* connected(url, label, (jar, returnTo) =>
      createWorkspaceInBrowser(url, jar, authenticator, invite.code, label, Option.some(returnTo)),
    );

    return { client, authenticator, space: signedIn.spaceId, accessToken };
  });

/** One more client of the workspace `authenticator` holds a passkey for. */
export const connectClient = (url: string, name: string, authenticator: SoftwareAuthenticator) =>
  Effect.map(
    connected(url, name, (jar, returnTo) =>
      signInInBrowser(url, jar, authenticator, Option.some(returnTo)),
    ),
    ({ client }) => client,
  );
