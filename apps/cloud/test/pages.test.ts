import assert from "node:assert/strict";
import { it } from "node:test";
import { Effect, Option } from "effect";
import * as Str from "effect/String";

import {
  renderConsentPage,
  renderFullPage,
  renderSignInPage,
  renderWorkspacePage,
} from "../src/gateway/pages.ts";
import { SpaceId } from "../src/spaceId.ts";

it("renders sign-in, consent, workspace and full pages with expected security headers and content", () =>
  Effect.gen(function* () {
    const spaceId = SpaceId.make("7K2M9Q");

    const signIn = renderSignInPage({
      csrf: "csrf-sign-in",
      oauthQuery: Option.some("client_id=test&sig=abc"),
      error: Option.none(),
    });

    const signInHtml = yield* Effect.promise(() => signIn.text());

    assert.equal(signIn.status, 200);
    assert.ok(Str.includes("Continue with Google")(signInHtml));
    assert.ok(Str.includes('action="/signin/google"')(signInHtml));
    assert.doesNotMatch(signIn.headers.get("content-security-policy") ?? "", /form-action/u);
    assert.ok(!Str.includes("passkey")(Str.toLowerCase(signInHtml)));

    const consent = renderConsentPage({
      csrf: "csrf-consent",
      spaceId,
      userEmail: "alice@example.invalid",
      clientName: "Claude <Desktop>",
      redirectUri: "http://127.0.0.1:43210/cb",
      redirectHost: "127.0.0.1:43210",
      scope: "manual offline_access",
      oauthQuery: "client_id=abc&sig=xyz",
    });

    const consentHtml = yield* Effect.promise(() => consent.text());

    assert.equal(consent.status, 200);
    assert.ok(Str.includes("Claude &lt;Desktop&gt;")(consentHtml));
    assert.ok(Str.includes("http://127.0.0.1:43210/cb")(consentHtml));
    assert.doesNotMatch(consent.headers.get("content-security-policy") ?? "", /form-action/u);

    const workspace = renderWorkspacePage({
      csrf: "csrf-home",
      spaceId,
      label: "Studio",
      email: "alice@example.invalid",
      grants: [
        {
          consentId: "consent_1",
          clientId: "client_1",
          clientName: "Cursor",
          scopes: "manual offline_access",
        },
      ],
      mcpUrl: "https://manual.example/mcp",
      pluginUrl: Option.none(),
    });

    const workspaceHtml = yield* Effect.promise(() => workspace.text());

    assert.equal(workspace.status, 200);
    assert.ok(Str.includes("Studio")(workspaceHtml));
    assert.ok(Str.includes("alice@example.invalid")(workspaceHtml));
    assert.ok(Str.includes("Cursor")(workspaceHtml));
    assert.ok(Str.includes('action="/grants/revoke"')(workspaceHtml));
    assert.match(workspace.headers.get("content-security-policy") ?? "", /form-action 'self'/u);
    assert.ok(!Str.includes("Recovery key")(workspaceHtml));

    const full = renderFullPage();
    const fullHtml = yield* Effect.promise(() => full.text());

    assert.equal(full.status, 403);
    assert.ok(Str.includes("Manual is full for now")(fullHtml));
  }).pipe(Effect.runPromise));
