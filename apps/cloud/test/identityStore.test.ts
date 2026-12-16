import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Layer, Option, Result } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { durableObjectDatabaseLayer } from "manual/src/cloudflare/durableObjectSql.ts";
import { Database, type Db } from "manual/src/core/db.ts";
import { randomBase64Url, sha256, sha256Base64Url } from "manual/src/core/ids.ts";
import { durableObjectStorage } from "manual/test/fixtures/memory.ts";
import { memoryAlarm, memoryBucket } from "manual/test/fixtures/r2.ts";

import { registerDynamicClient } from "../src/oauth/client.ts";
import { SpaceHost } from "../src/space/host.ts";
import {
  exchangeOAuthCode,
  exchangeOAuthRefresh,
  finalizeRecoveryPasskey,
  findPasskeyByCredentialId,
  issueOAuthCode,
  readSessionInfo,
  recordPasskeySignIn,
  revokeGrantBySession,
  startRecoveryChallenge,
  storeInitialIdentity,
  type TokenExchangeOutcome,
} from "../src/space/identity.ts";
import type { VerifiedPasskeyRegistration } from "../src/space/webauthn.ts";
import { newSpaceId } from "../src/spaceId.ts";
import { createSoftwareAuthenticator } from "./fixtures/softwareAuthenticator.ts";

/** The identity tables over time, which a running Worker can not skip: what stays, and for how long. */

const MINUTE = 60_000;

const DAY = 24 * 60 * MINUTE;

const START = 1_800_000_000_000;

const REDIRECT = "https://client.example/cb";

const RESOURCE = "https://manual.example/mcp";

const VERIFIER = Str.repeat(64)("v");

const passkey = (credentialId: string): VerifiedPasskeyRegistration => ({
  credentialId,
  publicKey: Uint8Array.of(1, 2, 3),
  counter: 0,
  transports: ["internal"],
  deviceType: "singleDevice",
  backedUp: false,
});

const withDatabase = (test: (db: Db) => void) =>
  Effect.map(Database, test).pipe(
    Effect.provide(durableObjectDatabaseLayer(durableObjectStorage())),
    Effect.runPromise,
  );

const count = (db: Db, table: string) =>
  Number(db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)?.n ?? 0);

const tokensOf = (outcome: TokenExchangeOutcome) => {
  assert.equal(outcome.kind, "issued");

  return outcome.tokens;
};

const registered = registerDynamicClient({ client_name: "Agent", redirect_uris: [REDIRECT] });

const { clientId } = Result.getOrThrow(registered);

const approve = (db: Db, now: number, sessionSecret: string) =>
  issueOAuthCode(db, now, {
    sessionSecret,
    clientId,
    redirectUri: REDIRECT,
    codeChallenge: sha256Base64Url(VERIFIER),
    scope: "manual",
    resource: RESOURCE,
  }).code;

const redeem = (db: Db, now: number, code: string) =>
  exchangeOAuthCode(db, now, {
    code,
    clientId,
    redirectUri: REDIRECT,
    codeVerifier: VERIFIER,
    resource: Option.none(),
  });

const refresh = (db: Db, now: number, refreshToken: string) =>
  exchangeOAuthRefresh(db, now, {
    refreshToken,
    clientId,
    resource: Option.none(),
    scope: Option.none(),
  });

const activeGrants = (db: Db) =>
  Number(
    db.get<{ n: number }>("SELECT count(*) AS n FROM oauth_grants WHERE revoked_at IS NULL")?.n ??
      0,
  );

describe("Identity storage", () => {
  it("deletes expired codes, tokens, challenges and sessions as the workspace is used", () =>
    withDatabase((db) => {
      const owner = storeInitialIdentity(db, START, passkey("one"));

      startRecoveryChallenge(db, START, owner.recoveryKey);
      // One approval never redeemed, one that is.
      approve(db, START, owner.session);
      tokensOf(redeem(db, START, approve(db, START, owner.session)));

      const tables = [
        "passkey_challenges",
        "browser_sessions",
        "oauth_codes",
        "oauth_access_tokens",
        "oauth_refresh_tokens",
      ];

      const before = Arr.map(tables, (table) => count(db, table));

      assert.deepEqual(before, [1, 1, 2, 1, 1]);

      // Signed in again after everything has expired: only the new session is left.
      const row = Option.getOrThrow(findPasskeyByCredentialId(db, "one"));

      recordPasskeySignIn(db, START + 31 * DAY, row.rowId, 1);

      const after = Arr.map(tables, (table) => count(db, table));

      assert.deepEqual(after, [0, 1, 0, 0, 0]);
    }));

  it("keeps one access token per connected agent, and still catches its oldest refresh token", () =>
    withDatabase((db) => {
      const owner = storeInitialIdentity(db, START, passkey("one"));
      const code = approve(db, START, owner.session);
      const first = tokensOf(redeem(db, START, code));

      // Refreshed every 10 days for 60: the first token expired long ago.
      const last = Arr.reduce(Arr.range(1, 6), first, (tokens, step) =>
        tokensOf(refresh(db, START + step * 10 * DAY, tokens.refreshToken)),
      );

      const now = START + 60 * DAY + MINUTE;

      assert.equal(count(db, "oauth_access_tokens"), 1);
      assert.equal(activeGrants(db), 1);

      const reused = refresh(db, now, first.refreshToken);

      assert.equal(reused.kind, "revoked_and_failed");
      assert.equal(activeGrants(db), 0);
      assert.throws(() => refresh(db, now, last.refreshToken), /expired or revoked/u);
    }));

  it("still catches an authorization code used twice while its agent is connected", () =>
    withDatabase((db) => {
      const owner = storeInitialIdentity(db, START, passkey("one"));
      const code = approve(db, START, owner.session);
      const { refreshToken } = tokensOf(redeem(db, START, code));

      tokensOf(refresh(db, START + 20 * DAY, refreshToken));

      const replayed = redeem(db, START + 20 * DAY + MINUTE, code);

      assert.equal(replayed.kind, "revoked_and_failed");
      assert.equal(activeGrants(db), 0);
    }));

  it("opens no session for a passkey that was removed while it was being checked", () =>
    withDatabase((db) => {
      storeInitialIdentity(db, START, passkey("one"));

      const { rowId } = Option.getOrThrow(findPasskeyByCredentialId(db, "one"));

      db.run("DELETE FROM passkeys");

      assert.throws(() => recordPasskeySignIn(db, START, rowId, 1), { code: "unknown_passkey" });
      assert.equal(count(db, "browser_sessions"), 1);
    }));

  it("removes nothing when a recovery that removes the other passkeys fails midway", () =>
    withDatabase((db) => {
      const owner = storeInitialIdentity(db, START, passkey("one"));

      db.exec(
        "CREATE TRIGGER broken BEFORE INSERT ON browser_sessions BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
      );

      assert.throws(
        () =>
          finalizeRecoveryPasskey(db, START, {
            recoveryKey: owner.recoveryKey,
            passkey: passkey("two"),
            removeOthers: true,
          }),
        /synthetic/u,
      );

      const key = db.get<{ key_hash: string }>("SELECT key_hash FROM recovery_keys");

      assert.ok(findPasskeyByCredentialId(db, "one").pipe(Option.isSome));
      assert.ok(findPasskeyByCredentialId(db, "two").pipe(Option.isNone));
      assert.equal(count(db, "browser_sessions"), 1);
      assert.equal(key?.key_hash, sha256(owner.recoveryKey));
    }));

  it("does not count expired OAuth grants as connected clients in workspace info or recovery", () =>
    withDatabase((db) => {
      const owner = storeInitialIdentity(db, START, passkey("one"));
      const code = approve(db, START, owner.session);

      tokensOf(redeem(db, START, code));

      // After access token expiry (2h) the refresh token is still live, so the grant stays connected.
      const row = Option.getOrThrow(findPasskeyByCredentialId(db, "one"));
      const twoHours = START + 2 * 60 * MINUTE;
      const midSession = recordPasskeySignIn(db, twoHours, row.rowId, 1);
      const midInfo = Option.getOrThrow(readSessionInfo(db, twoHours, midSession.session, "Test"));

      assert.equal(midInfo.grants.length, 1);
      assert.equal(startRecoveryChallenge(db, twoHours, owner.recoveryKey).activeGrants, 1);

      // After 31 days without refresh both tokens have expired: not connected before or after sign-in.
      const expiredAt = START + 31 * DAY;

      assert.equal(startRecoveryChallenge(db, expiredAt, owner.recoveryKey).activeGrants, 0);

      const laterSession = recordPasskeySignIn(db, expiredAt, row.rowId, 2);

      const laterInfo = Option.getOrThrow(
        readSessionInfo(db, expiredAt, laterSession.session, "Test"),
      );

      assert.equal(laterInfo.grants.length, 0);
      assert.equal(startRecoveryChallenge(db, expiredAt, owner.recoveryKey).activeGrants, 0);
      assert.equal(count(db, "oauth_grants"), 0);

      // A live grant issued afterward is counted and can still be revoked from the workspace session.
      const freshCode = approve(db, expiredAt, laterSession.session);

      tokensOf(redeem(db, expiredAt, freshCode));

      const freshInfo = Option.getOrThrow(
        readSessionInfo(db, expiredAt, laterSession.session, "Test"),
      );

      assert.equal(freshInfo.grants.length, 1);
      const grantId = freshInfo.grants[0]?.id ?? "";

      assert.equal(revokeGrantBySession(db, expiredAt, laterSession.session, grantId), true);
      assert.equal(
        Option.getOrThrow(readSessionInfo(db, expiredAt, laterSession.session, "Test")).grants
          .length,
        0,
      );
      assert.equal(startRecoveryChallenge(db, expiredAt, owner.recoveryKey).activeGrants, 0);
    }));
});

describe("Creating a workspace", () => {
  it("happens once when the same invitation completes twice at once", () => {
    const storage = durableObjectStorage();
    const spaceId = newSpaceId();
    const expectedOrigin = "https://manual.example";
    const expectedRPID = "manual.example";

    const ports = {
      storage,
      alarm: memoryAlarm(),
      bucket: memoryBucket().binding,
      render: () => Promise.reject(new Error("no renderer here")),
    };

    /** One browser's finished passkey ceremony, ready to send. */
    const prepare = Effect.gen(function* () {
      const challenge = randomBase64Url(32);
      const user = { id: Buffer.from(spaceId, "utf8").toString("base64url") };

      const credentialJson = yield* createSoftwareAuthenticator().create(
        { challenge, rp: { id: expectedRPID }, user },
        { origin: expectedOrigin },
      );

      return { spaceId, label: "Twice", challenge, expectedOrigin, expectedRPID, credentialJson };
    });

    return Effect.gen(function* () {
      const host = yield* SpaceHost;
      const inputs = yield* Effect.all([prepare, prepare], { concurrency: 1 });

      // Both requests are in flight before either is verified.
      const outcomes = yield* Effect.forEach(
        inputs,
        (input) => Effect.result(host.provisionWithPasskey(input)),
        { concurrency: "unbounded" },
      );

      const [created, ...others] = Arr.getSuccesses(outcomes);

      assert.ok(created !== undefined);
      assert.deepEqual(others, []);
      assert.deepEqual(
        Arr.map(Arr.getFailures(outcomes), ({ code }) => code),
        ["space_already_exists"],
      );

      const [row] = storage.sql.exec("SELECT count(*) AS n FROM passkeys").toArray();

      const recovery = yield* host.beginRecovery({
        recoveryKey: created.recoveryKey,
        expectedRPID,
        removeOthers: false,
      });

      assert.equal(row?.["n"], 1);
      assert.equal(recovery.existingPasskeys, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(SpaceHost.layer(ports).pipe(Layer.orDie)),
      Effect.runPromise,
    );
  });
});
