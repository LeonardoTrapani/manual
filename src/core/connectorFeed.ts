// The cloud's side of a connector: who may work this space's queue, and how. The queue is the
// `deliveries` table, as for a dispatcher in the same process; a connector reads it without changing
// it, asks before each write to its host, and reports how each wake-up ended.
//
// One connector at a time, and one installation per connector. An installation proves at every start
// that it is the same one, with all it knew: otherwise it could launch threads that already exist.

import { Clock, Context, DateTime, Effect, Layer, Option } from "effect";
import * as Arr from "effect/Array";

import {
  Claim,
  DELIVERY_SETTLED,
  PAGE_LIMIT,
  SESSION_LAUNCH_BLOCKED,
  SESSION_OWNED_ELSEWHERE,
  type ConnectorSession,
  type QueuedWake,
  type Report,
} from "../protocol/connector.ts";
import { Database, type Db, type SqlNull } from "./db.ts";
import { attempt, conflict, notFound } from "./errors.ts";
import { newId, newToken, sha256 } from "./ids.ts";
import { Repository, type Store } from "./store.ts";

interface ConnectorRow {
  readonly id: string;
  readonly installation: string | SqlNull;
  readonly fence: string | SqlNull;
}

interface QueueRow {
  readonly cursor: number;
  readonly id: string;
  readonly session_id: string;
  readonly project_key: string;
  readonly wake_owner: string | SqlNull;
  readonly wake_linked: number;
  readonly unread: number;
}

interface ConnectorCredentialRow {
  readonly id: string;
  readonly name: string;
  readonly created_at: number;
  readonly last_used_at: number | SqlNull;
  readonly revoked_at: number | SqlNull;
}

const OPEN = "('pending', 'dispatching', 'held')";

const UNREAD =
  "(SELECT count(*) FROM prompts p WHERE p.session_id = s.id AND p.status IN ('received', 'delivered'))";

const iso = (time: number | SqlNull) =>
  Option.fromNullOr(time).pipe(
    Option.map((ms) => DateTime.formatIso(DateTime.makeUnsafe(ms))),
    Option.getOrNull,
  );

const ownerOf = (owner: string | SqlNull, installation: string): QueuedWake["owner"] =>
  Option.match(Option.fromNullOr(owner), {
    onNone: () => "none",
    onSome: (id) => (id === installation ? "you" : "other"),
  });

const superseded = () =>
  conflict(
    "connector_superseded",
    "This installation is a copy or an old backup of the one that works the queue, or another start replaced it",
  );

/** Tokens and installations: who is the connector. */
const identities = (db: Db, now: () => number) => {
  const active = (where: string, value: string) =>
    Option.fromUndefinedOr(
      db.get<ConnectorRow>(
        `SELECT id, installation, fence FROM connectors WHERE ${where} = ? AND revoked_at IS NULL`,
        value,
      ),
    );

  const issue = (name: string) =>
    db.tx(() => {
      const current = db.get("SELECT id FROM connectors WHERE revoked_at IS NULL");

      if (current !== undefined) {
        conflict(
          "connector_exists",
          "This space already has a connector: revoke it first, so that two never wake the same threads",
        );
      }

      const id = newId("con");
      const token = newToken("con");

      db.run(
        "INSERT INTO connectors (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)",
        id,
        name,
        sha256(token),
        now(),
      );

      return { id, token };
    });

  const authenticate = (token: string) =>
    Option.map(active("token_hash", sha256(token)), (row) => {
      db.run("UPDATE connectors SET last_used_at = ? WHERE id = ?", now(), row.id);

      return row.id;
    });

  /**
   * Starts an installation: the first one takes the connector for good, a later start must know the
   * fence of the one before. Repeating a claim whose answer was lost changes nothing.
   */
  const claim = (connectorId: string, { installation, next, previous }: typeof Claim.Type) =>
    db.tx(() => {
      const row = Option.getOrElse(active("id", connectorId), () => notFound("Connector"));

      if (row.installation !== null && row.installation !== installation) {
        conflict(
          "connector_bound_elsewhere",
          "Another installation holds this connector: revoke it and issue a new token to replace it",
        );
      }

      if (row.fence === next) return;

      if (row.fence !== null && row.fence !== previous) superseded();

      db.run(
        "UPDATE connectors SET installation = ?, fence = ? WHERE id = ?",
        installation,
        next,
        connectorId,
      );
    });

  /** Refuses a request that is not from the latest start of the connector's installation. */
  const check = (connectorId: string, installation: string, fence: string) => {
    const row = Option.getOrElse(active("id", connectorId), () => notFound("Connector"));

    if (row.installation !== installation || row.fence !== fence) superseded();
  };

  const list = () =>
    Arr.map(
      db.all<ConnectorCredentialRow>(
        "SELECT id, name, created_at, last_used_at, revoked_at FROM connectors ORDER BY created_at",
      ),
      (row) => ({
        id: row.id,
        kind: "connector",
        name: row.name,
        createdAt: iso(row.created_at),
        lastUsedAt: iso(row.last_used_at),
        revokedAt: iso(row.revoked_at),
      }),
    );

  const revoke = (id: string) =>
    Number(
      db.run("UPDATE connectors SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", now(), id)
        .changes,
    ) > 0;

  return { issue, authenticate, claim, check, list, revoke };
};

/** The queue, as the installation `installation` sees and changes it. */
const queue = (db: Db, store: Store) => {
  const sessionOf = (id: string) => store.getSessionRow(id) ?? notFound("Session");

  const deliveryOf = (id: string) => store.getDelivery(id) ?? notFound("Delivery");

  const page = (installation: string, after: number) => {
    const rows = db.all<QueueRow>(
      `SELECT d.rowid AS cursor, d.id, d.session_id, s.project_key, s.wake_owner, s.wake_linked,
         ${UNREAD} AS unread
       FROM deliveries d JOIN sessions s ON s.id = d.session_id
       WHERE d.state IN ${OPEN} AND d.rowid > ? ORDER BY d.rowid LIMIT ?`,
      after,
      PAGE_LIMIT + 1,
    );

    const shown = Arr.take(rows, PAGE_LIMIT);

    const deliveries = Arr.map(shown, (row): QueuedWake => ({
      id: row.id,
      sessionId: row.session_id,
      projectKey: row.project_key,
      unread: row.unread,
      owner: ownerOf(row.wake_owner, installation),
      linked: row.wake_linked === 1,
    }));

    return Option.match(
      Option.filter(Arr.last(shown), () => rows.length > shown.length),
      { onNone: () => ({ deliveries }), onSome: ({ cursor }) => ({ deliveries, next: cursor }) },
    );
  };

  /**
   * Allows one write to the host, and records it first: from here on the session belongs to this
   * installation, and an agent that reads the notes meanwhile is remembered.
   */
  const permit = (installation: string, id: string, replay: boolean) =>
    db.tx(() => {
      const delivery = deliveryOf(id);

      if (delivery.state === "sent" || delivery.state === "failed") {
        conflict(DELIVERY_SETTLED, `Delivery ${id} has already ended`);
      }

      const { launch_blocked: blocked, wake_owner: owner } = sessionOf(delivery.session_id);

      if (ownerOf(owner, installation) === "other") {
        conflict(
          SESSION_OWNED_ELSEWHERE,
          "Another installation may have started this session's thread: recover it first",
        );
      }

      if (blocked === 1) {
        conflict(
          SESSION_LAUNCH_BLOCKED,
          "A launch for this session was never confirmed: recover it first",
        );
      }

      db.run("UPDATE sessions SET wake_owner = ? WHERE id = ?", installation, delivery.session_id);
      store.setDelivery(id, "dispatching", {
        attempt: !replay,
        replayAttempt: replay,
        unconfirmed: true,
      });

      return { unread: store.unreadCount(delivery.session_id) };
    });

  /** Records what became of a wake-up. Repeating a report whose answer was lost changes nothing. */
  const report = (id: string, { launchBlocked, linked, reason, state, unconfirmed }: Report) =>
    db.tx(() => {
      const delivery = deliveryOf(id);

      if (delivery.state === state && state !== "held") return;

      if (delivery.state === "sent" || delivery.state === "failed") {
        conflict(DELIVERY_SETTLED, `Delivery ${id} has already ended otherwise`);
      }

      const noteSession = () =>
        db.run(
          "UPDATE sessions SET wake_linked = ?, launch_blocked = ? WHERE id = ?",
          linked ? 1 : 0,
          launchBlocked ? 1 : 0,
          delivery.session_id,
        );

      if (state !== "sent") {
        store.setDelivery(id, state, { reason: reason ?? null, unconfirmed });
        noteSession();

        return;
      }

      // Before the wake-up ends: whether another one may follow it depends on these.
      noteSession();

      if (reason === "already_read") {
        store.closeRead(delivery);
      } else {
        store.markSent(delivery, null, undefined, reason ?? null);
      }
    });

  const session = (installation: string, id: string): ConnectorSession => {
    const row = sessionOf(id);

    return {
      id: row.id,
      projectKey: row.project_key,
      unread: store.unreadCount(id),
      owner: ownerOf(row.wake_owner, installation),
      launchBlocked: row.launch_blocked === 1,
      deliveries: store.sessionDeliveryIds(id),
    };
  };

  /** The operator settled, next to the host, what an unconfirmed launch left. */
  const recover = (installation: string, id: string, linked: boolean) =>
    db.tx(() => {
      const row = sessionOf(id);

      // Already applied: the answer was lost.
      if (
        row.launch_blocked === 0 &&
        row.wake_owner === installation &&
        row.wake_linked === (linked ? 1 : 0)
      ) {
        return { wakeScheduled: false };
      }

      const recovered = store.recoverSession(id, null);

      db.run(
        "UPDATE sessions SET wake_owner = ?, wake_linked = ? WHERE id = ?",
        installation,
        linked ? 1 : 0,
        id,
      );

      return recovered;
    });

  return { page, permit, report, session, recover };
};

const makeFeed = Effect.gen(function* () {
  const db = yield* Database;
  const store = yield* Repository;
  const clock = yield* Clock.Clock;
  const who = identities(db, () => clock.currentTimeMillisUnsafe());
  const work = queue(db, store);

  return {
    issue: (name: string) => attempt(() => who.issue(name)),
    list: attempt(who.list),
    revoke: (id: string) => attempt(() => who.revoke(id)),
    authenticate: (token: string) => attempt(() => who.authenticate(token)),
    claim: (connectorId: string, claim: typeof Claim.Type) =>
      attempt(() => who.claim(connectorId, claim)),
    /** The queue, for a request of the connector's latest start only. */
    worker: (connectorId: string, installation: string, fence: string) => {
      const checked = <A>(run: () => A) =>
        attempt(() =>
          db.tx(() => {
            who.check(connectorId, installation, fence);

            return run();
          }),
        );

      return {
        page: (after: number) => checked(() => work.page(installation, after)),
        permit: (id: string, replay: boolean) =>
          checked(() => work.permit(installation, id, replay)),
        report: (id: string, report: Report) => checked(() => work.report(id, report)),
        session: (id: string) => checked(() => work.session(installation, id)),
        recover: (id: string, linked: boolean) =>
          checked(() => work.recover(installation, id, linked)),
      };
    },
  };
});

export class ConnectorFeed extends Context.Service<ConnectorFeed>()("manual/core/connectorFeed", {
  make: makeFeed,
}) {
  static readonly layer = Layer.effect(this, this.make);
}
