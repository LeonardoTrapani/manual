// An `AuthService` for test Workers that serve spaces, devices and static agent tokens only: no
// Google account, no OAuth client, so every Better Auth question has the answer "none".

import { Effect, Option } from "effect";

import type { AuthGateway } from "../../src/gateway/betterAuth.ts";

const notFound = () => Effect.succeed(new Response(null, { status: 404 }));

export const noAuth: AuthGateway = {
  handleAuth: notFound,
  getSession: () => Effect.succeedNone,
  startGoogleSignIn: notFound,
  signOut: notFound,
  verifyOAuthQuery: () => Effect.succeed(false),
  lookupOAuthClient: () => Effect.succeedNone,
  submitConsent: () => Effect.succeed({ redirectUrl: "/", grant: Option.none() }),
  verifyMcpRequest: () =>
    Effect.succeed({ kind: "challenge", response: new Response(null, { status: 401 }) }),
  lookupUserSpace: () => Effect.succeedNone,
  ensureUserSpace: () => Effect.succeed({ kind: "full", limit: 0 }),
  listUserGrants: () => Effect.succeed([]),
  revokeUserGrant: () => Effect.succeedNone,
  revokeGrantBySpace: () => Effect.succeed(false),
  deleteUserForSpace: () => Effect.succeed(false),
  deleteUserById: () => Effect.void,
};
