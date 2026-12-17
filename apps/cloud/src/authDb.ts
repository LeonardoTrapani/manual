import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";

/**
 * Better Auth's database (users, sessions, accounts, JWKS, OAuth clients, consents and tokens) and
 * Manual's `user_spaces`. Better Auth migrates its own tables at deploy; `migrations/auth/` holds
 * Manual's, applied at deploy too (relative to `apps/cloud`, where Alchemy runs). `protect()` makes
 * Alchemy refuse a plan that would delete it.
 */
export const AuthDb = Cloudflare.D1.Database("AuthDb", { migrations: "./migrations/auth" }).pipe(
  Alchemy.RemovalPolicy.protect(),
);
