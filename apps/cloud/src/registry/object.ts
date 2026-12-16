// The list of spaces, single-use invites, and short-lived WebAuthn challenges that exist before a
// workspace is chosen. Holds no passkey material, no workspace contents and no OAuth grants.

import * as Cloudflare from "@alchemy.run/cloudflare";
import { Clock, DateTime, Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { AppError, attempt } from "manual/src/core/errors.ts";
import { newId, newToken, randomBase64Url, sha256 } from "manual/src/core/ids.ts";

import { newSpaceId, SpaceId } from "../spaceId.ts";
import { Registry, type InviteRegistrationStart } from "./contract.ts";

const CHALLENGE_TTL_MS = 5 * 60_000;

const HOUR_MS = 60 * 60_000;

const MAX_ID_ATTEMPTS = 8;

const DEFAULT_WORKSPACE_LABEL = "Personal";

const SpaceRows = Schema.Array(
  Schema.Struct({ id: SpaceId, label: Schema.String, createdAt: Schema.Finite }),
);

const InviteRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    createdAt: Schema.Finite,
    expiresAt: Schema.Finite,
  }),
);

const InviteLookupRow = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  expiresAt: Schema.Finite,
  spaceId: Schema.NullOr(SpaceId),
  consumedAt: Schema.NullOr(Schema.Finite),
  revokedAt: Schema.NullOr(Schema.Finite),
});

const RegistrationChallengeRow = Schema.Struct({
  challenge: Schema.String,
  inviteId: Schema.String,
  spaceId: SpaceId,
  label: Schema.String,
});

const LoginChallengeRow = Schema.Struct({ challenge: Schema.String });

const unreadable = (cause: unknown) =>
  new AppError({ status: 500, code: "internal", message: "Internal error", cause });

const invalidInvite = () =>
  new AppError({
    status: 403,
    code: "invalid_invite",
    message: "Invite is invalid, used or expired",
  });

const invalidChallenge = () =>
  new AppError({
    status: 400,
    code: "invalid_challenge",
    message: "Passkey challenge is invalid, used or expired",
  });

const noFreeSpaceId = () =>
  new AppError({
    status: 503,
    code: "no_free_space_id",
    message: "No free space id was found; try again",
  });

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const randomChallenge = () => randomBase64Url(32);

const pickLabel = (requested: string, inviteLabel: string) => {
  const trimmed = Str.trim(requested);

  if (trimmed.length > 0) return Str.takeLeft(trimmed, 80);

  const fallback = Str.trim(inviteLabel);

  return fallback.length > 0 ? Str.takeLeft(fallback, 80) : DEFAULT_WORKSPACE_LABEL;
};

export default Registry.make(
  Effect.map(Cloudflare.DurableObjectState, (state) =>
    Effect.gen(function* () {
      const { storage } = state.raw;
      const { sql } = storage;

      yield* Effect.orDie(
        attempt(() => {
          sql.exec(
            "CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL)",
          );
          sql.exec(
            `CREATE TABLE IF NOT EXISTS invites (
              id TEXT PRIMARY KEY,
              code_hash TEXT NOT NULL UNIQUE,
              label TEXT NOT NULL DEFAULT '',
              created_at INTEGER NOT NULL,
              expires_at INTEGER NOT NULL,
              space_id TEXT UNIQUE,
              consumed_at INTEGER,
              revoked_at INTEGER
            )`,
          );
          sql.exec(
            `CREATE TABLE IF NOT EXISTS webauthn_challenges (
              id TEXT PRIMARY KEY,
              kind TEXT NOT NULL CHECK (kind IN ('register', 'login')),
              challenge TEXT NOT NULL,
              invite_id TEXT,
              space_id TEXT,
              label TEXT,
              expires_at INTEGER NOT NULL,
              used_at INTEGER,
              created_at INTEGER NOT NULL
            )`,
          );
        }),
      );

      const isIdTaken = (id: SpaceId) => {
        const existingSpace = sql.exec("SELECT 1 FROM spaces WHERE id = ? LIMIT 1", id).toArray();

        if (existingSpace.length > 0) return true;

        const reservedInvite = sql
          .exec("SELECT 1 FROM invites WHERE space_id = ? LIMIT 1", id)
          .toArray();

        return reservedInvite.length > 0;
      };

      const allocateSpaceId = (): Option.Option<SpaceId> =>
        Arr.findFirst(
          Arr.makeBy(MAX_ID_ATTEMPTS, () => newSpaceId()),
          (candidate) => !isIdTaken(candidate),
        );

      const pruneChallenges = (now: number) => {
        sql.exec(
          "DELETE FROM webauthn_challenges WHERE expires_at <= ? OR used_at IS NOT NULL",
          now,
        );
      };

      return {
        add: Effect.fn("Registry.add")(function* (id: SpaceId, label: string) {
          const now = yield* Clock.currentTimeMillis;

          return yield* attempt(() =>
            storage.transactionSync(() => {
              if (isIdTaken(id)) return false;

              const added = sql
                .exec(
                  "INSERT INTO spaces (id, label, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id",
                  id,
                  label,
                  now,
                )
                .toArray();

              return added.length > 0;
            }),
          );
        }),
        rename: Effect.fn("Registry.rename")(function* (id: SpaceId, label: string) {
          const renamed = yield* attempt(() =>
            sql.exec("UPDATE spaces SET label = ? WHERE id = ? RETURNING id", label, id).toArray(),
          );

          return renamed.length > 0;
        }),
        list: Effect.fn("Registry.list")(function* () {
          const rows = yield* attempt(() =>
            sql
              .exec('SELECT id, label, created_at AS "createdAt" FROM spaces ORDER BY created_at')
              .toArray(),
          );

          return yield* Effect.mapError(Schema.decodeUnknownEffect(SpaceRows)(rows), unreadable);
        }),
        createInvite: Effect.fn("Registry.createInvite")(function* (
          label: string,
          ttlHours: number,
        ) {
          const now = yield* Clock.currentTimeMillis;
          const id = newId("inv");
          const code = newToken("inv");
          const expiresAt = now + ttlHours * HOUR_MS;
          const cleanLabel = Str.takeLeft(Str.trim(label), 80);

          yield* attempt(() =>
            sql.exec(
              "INSERT INTO invites (id, code_hash, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
              id,
              sha256(code),
              cleanLabel,
              now,
              expiresAt,
            ),
          );

          return { id, code, label: cleanLabel, expiresAt: iso(expiresAt) };
        }),
        listInvites: Effect.fn("Registry.listInvites")(function* () {
          const now = yield* Clock.currentTimeMillis;

          const rows = yield* attempt(() =>
            sql
              .exec(
                `SELECT id, label, created_at AS "createdAt", expires_at AS "expiresAt"
                   FROM invites
                  WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
                  ORDER BY created_at DESC`,
                now,
              )
              .toArray(),
          );

          const decoded = yield* Effect.mapError(
            Schema.decodeUnknownEffect(InviteRows)(rows),
            unreadable,
          );

          return Arr.map(decoded, (row) => ({
            id: row.id,
            label: row.label,
            createdAt: iso(row.createdAt),
            expiresAt: iso(row.expiresAt),
          }));
        }),
        revokeInvite: Effect.fn("Registry.revokeInvite")(function* (id: string) {
          const now = yield* Clock.currentTimeMillis;

          const revoked = yield* attempt(() =>
            sql
              .exec(
                "UPDATE invites SET revoked_at = ? WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL RETURNING id",
                now,
                id,
              )
              .toArray(),
          );

          return revoked.length > 0;
        }),
        beginInviteRegistration: Effect.fn("Registry.beginInviteRegistration")(function* (
          codeHash: string,
          requestedLabel: string,
        ) {
          const now = yield* Clock.currentTimeMillis;

          type StartOutcome =
            | { readonly kind: "invalid" }
            | { readonly kind: "no_id" }
            | { readonly kind: "ok"; readonly value: InviteRegistrationStart };

          const outcome = yield* attempt(() =>
            storage.transactionSync((): StartOutcome => {
              pruneChallenges(now);

              const rows = sql
                .exec(
                  `SELECT id, label, expires_at AS "expiresAt", space_id AS "spaceId",
                          consumed_at AS "consumedAt", revoked_at AS "revokedAt"
                     FROM invites
                    WHERE code_hash = ? LIMIT 1`,
                  codeHash,
                )
                .toArray();

              const raw = Arr.head(rows);

              if (Option.isNone(raw)) return { kind: "invalid" };

              const invite = Schema.decodeUnknownOption(InviteLookupRow)(raw.value);

              if (Option.isNone(invite)) return { kind: "invalid" };

              const row = invite.value;

              if (row.consumedAt !== null || row.revokedAt !== null || row.expiresAt <= now) {
                return { kind: "invalid" };
              }

              const alreadyReserved = row.spaceId !== null;
              const allocated = row.spaceId !== null ? Option.some(row.spaceId) : allocateSpaceId();

              if (Option.isNone(allocated)) return { kind: "no_id" };

              const spaceId = allocated.value;

              if (!alreadyReserved) {
                sql.exec("UPDATE invites SET space_id = ? WHERE id = ?", spaceId, row.id);
              }

              const label = pickLabel(requestedLabel, row.label);
              const challengeId = newId("chg");
              const challenge = randomChallenge();

              sql.exec(
                `INSERT INTO webauthn_challenges
                   (id, kind, challenge, invite_id, space_id, label, expires_at, created_at)
                 VALUES (?, 'register', ?, ?, ?, ?, ?, ?)`,
                challengeId,
                challenge,
                row.id,
                spaceId,
                label,
                now + CHALLENGE_TTL_MS,
                now,
              );

              return {
                kind: "ok",
                value: {
                  inviteId: row.id,
                  spaceId,
                  challengeId,
                  challenge,
                  label,
                  alreadyReserved,
                },
              };
            }),
          );

          if (outcome.kind === "invalid") return yield* invalidInvite();

          if (outcome.kind === "no_id") return yield* noFreeSpaceId();

          return outcome.value;
        }),
        consumeRegistrationChallenge: Effect.fn("Registry.consumeRegistrationChallenge")(function* (
          challengeId: string,
          codeHash: string,
        ) {
          const now = yield* Clock.currentTimeMillis;

          const row = yield* attempt(() =>
            storage.transactionSync(() => {
              const updated = sql
                .exec(
                  `UPDATE webauthn_challenges
                      SET used_at = ?
                    WHERE id = ? AND kind = 'register' AND used_at IS NULL AND expires_at > ?
                RETURNING challenge, invite_id AS "inviteId", space_id AS "spaceId", label`,
                  now,
                  challengeId,
                  now,
                )
                .toArray();

              const head = Arr.head(updated);

              if (Option.isNone(head)) return Option.none();

              const decoded = Schema.decodeUnknownOption(RegistrationChallengeRow)(head.value);

              if (Option.isNone(decoded)) return Option.none();

              const validInvite = sql
                .exec(
                  `SELECT 1 FROM invites
                    WHERE id = ? AND code_hash = ? AND space_id = ?
                      AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
                    LIMIT 1`,
                  decoded.value.inviteId,
                  codeHash,
                  decoded.value.spaceId,
                  now,
                )
                .toArray();

              return validInvite.length > 0 ? decoded : Option.none();
            }),
          );

          return Option.isSome(row) ? row.value : yield* invalidChallenge();
        }),
        completeInvite: Effect.fn("Registry.completeInvite")(function* (
          inviteId: string,
          spaceId: SpaceId,
          label: string,
        ) {
          const now = yield* Clock.currentTimeMillis;

          yield* attempt(() =>
            storage.transactionSync(() => {
              sql.exec(
                "UPDATE invites SET consumed_at = ? WHERE id = ? AND space_id = ? AND consumed_at IS NULL",
                now,
                inviteId,
                spaceId,
              );
              sql.exec(
                "INSERT OR IGNORE INTO spaces (id, label, created_at) VALUES (?, ?, ?)",
                spaceId,
                label,
                now,
              );
            }),
          );
        }),
        beginPasskeyLogin: Effect.fn("Registry.beginPasskeyLogin")(function* () {
          const now = yield* Clock.currentTimeMillis;
          const challengeId = newId("chg");
          const challenge = randomChallenge();

          yield* attempt(() =>
            storage.transactionSync(() => {
              pruneChallenges(now);
              sql.exec(
                `INSERT INTO webauthn_challenges (id, kind, challenge, expires_at, created_at)
                 VALUES (?, 'login', ?, ?, ?)`,
                challengeId,
                challenge,
                now + CHALLENGE_TTL_MS,
                now,
              );
            }),
          );

          return { challengeId, challenge };
        }),
        consumePasskeyLoginChallenge: Effect.fn("Registry.consumePasskeyLoginChallenge")(function* (
          challengeId: string,
        ) {
          const now = yield* Clock.currentTimeMillis;

          const row = yield* attempt(() =>
            sql
              .exec(
                `UPDATE webauthn_challenges
                    SET used_at = ?
                  WHERE id = ? AND kind = 'login' AND used_at IS NULL AND expires_at > ?
              RETURNING challenge`,
                now,
                challengeId,
                now,
              )
              .toArray(),
          );

          const decoded = Option.flatMap(
            Arr.head(row),
            Schema.decodeUnknownOption(LoginChallengeRow),
          );

          return Option.isSome(decoded) ? decoded.value.challenge : yield* invalidChallenge();
        }),
      };
    }),
  ),
);
