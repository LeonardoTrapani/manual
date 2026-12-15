// The connector's local state, in one SQLite file: who this installation is, and its side of every
// wake-up. The `sessions` and `deliveries` tables are a local Manual's own, so the dispatcher works
// on them unchanged: thread bindings, request keys, receipt namespaces and the evidence of an
// uncertain write live here and nowhere else. Notes do not: only how many are unread.

import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import { Database, type Db, type SqlNull } from "manual/src/core/db.ts";
import { attempt } from "manual/src/core/errors.ts";
import { newId } from "manual/src/core/ids.ts";
import { Repository, type DeliveryRow, type Store } from "manual/src/core/store.ts";
import type { WakeQueuePort } from "manual/src/core/wakeQueue.ts";
import {
  type Claim,
  Report,
  type ConnectorSession,
  type QueuedWake,
} from "manual/src/protocol/connector.ts";

import { ConnectorRefusal } from "./errors.ts";
import { Settings, type ConnectorSettings } from "./settings.ts";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS connector_installation (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    id TEXT NOT NULL,
    cloud_url TEXT NOT NULL,
    space TEXT NOT NULL,
    t3_url TEXT NOT NULL,
    -- The fence of the latest start the space confirmed, and the one it may not have confirmed yet.
    fence TEXT,
    next_fence TEXT
  );
  -- What \`link\` asked a space for, before any accepted: kept, so that a claim whose answer was lost is
  -- repeated as it was. It binds this directory to nothing.
  CREATE TABLE IF NOT EXISTS connector_claims (
    cloud_url TEXT NOT NULL,
    space TEXT NOT NULL,
    id TEXT NOT NULL,
    fence TEXT NOT NULL,
    PRIMARY KEY (cloud_url, space)
  );
  CREATE TABLE IF NOT EXISTS connector_projects (
    project_key TEXT PRIMARY KEY,
    t3_project TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS connector_unread (
    session_id TEXT PRIMARY KEY,
    unread INTEGER NOT NULL
  );
  -- The latest report the space accepted for a wake-up that is still open.
  CREATE TABLE IF NOT EXISTS connector_reports (
    delivery_id TEXT PRIMARY KEY,
    report TEXT NOT NULL
  );
  -- The sessions this ledger asked a permit for. One the space says is ours, and is not here, was
  -- worked by a copy of this ledger, or by a later state of it that was lost.
  CREATE TABLE IF NOT EXISTS connector_owned (
    session_id TEXT PRIMARY KEY
  );
`;

interface InstallationRow {
  readonly id: string;
  readonly cloud_url: string;
  readonly space: string;
  readonly t3_url: string;
  readonly fence: string | SqlNull;
  readonly next_fence: string | SqlNull;
}

type ClaimRow = Pick<InstallationRow, "id"> & { readonly fence: string };

type Claim = typeof Claim.Type;

interface ProjectRow {
  readonly project_key: string;
  readonly t3_project: string;
}

interface DeliveryState {
  readonly state: string;
  readonly reason: string | SqlNull;
  readonly unconfirmed: number;
  readonly thread_id: string | SqlNull;
  readonly launch_blocked: number;
}

interface UnsettledRow {
  readonly session_id: string;
  readonly project_key: string;
  readonly state: string;
  readonly reason: string | SqlNull;
  readonly launch_blocked: number;
}

const refuse = (message: string) => ConnectorRefusal.make({ message });

const notLinked = refuse("This machine is not linked to a space yet: run `connector link`");

const decodeReport = Schema.decodeUnknownOption(Report);

/** One text per different report, to tell a new one from the one the space has. */
const textOf = (report: Report) =>
  Arr.join(
    [
      report.state,
      report.reason ?? "-",
      String(report.unconfirmed),
      String(report.linked),
      String(report.launchBlocked),
    ],
    " ",
  );

/**
 * Another T3 is never accepted, not even by hand: thread ids, request keys and wake-ups in doubt are
 * all that T3's, and mean nothing, or another thread, anywhere else.
 */
const sameHost = (row: InstallationRow, settings: ConnectorSettings) =>
  row.t3_url === settings.t3.url
    ? Effect.void
    : refuse(
        `This data directory wakes T3 at ${row.t3_url}, not ${settings.t3.url}, so nothing was sent. Undo it, or hand over to a new installation with its own dataDir and connector token (docs/CONNECTOR.md)`,
      );

/** What changed between the recorded projects and the configured ones, in words. */
const differences = (recorded: ReadonlyArray<ProjectRow>, settings: ConnectorSettings) => {
  const configured = new Map(
    Arr.map(settings.projects, (project) => [
      project.key,
      Option.getOrElse(project.hostProject, () => "none"),
    ]),
  );

  const moved = Arr.filter(
    recorded,
    (project) => configured.get(project.project_key) !== project.t3_project,
  );

  return Arr.map(
    moved,
    (project) =>
      `project ${project.project_key} woke T3 project ${project.t3_project} and now ${configured.get(project.project_key) ?? "nothing"}`,
  );
};

/** Who this installation is, and what it is bound to. */
const identity = (db: Db, settings: ConnectorSettings) => {
  const row = attempt(() =>
    Option.fromUndefinedOr(db.get<InstallationRow>("SELECT * FROM connector_installation")),
  );

  const bound = Effect.flatMap(
    row,
    Option.match({ onNone: () => notLinked, onSome: (found) => Effect.succeed(found) }),
  );

  const projects = attempt(() => db.all<ProjectRow>("SELECT * FROM connector_projects"));

  const recordProjects = () => {
    db.run("DELETE FROM connector_projects");

    Arr.forEach(settings.projects, (project) => {
      db.run(
        "INSERT INTO connector_projects (project_key, t3_project) VALUES (?, ?)",
        project.key,
        Option.getOrElse(project.hostProject, () => "none"),
      );
    });
  };

  /** The installation, if the configuration still says what it was bound to. */
  const verified = Effect.gen(function* () {
    const found = yield* bound;

    if (found.cloud_url !== settings.cloud) {
      return yield* refuse(
        `This data directory belongs to ${found.cloud_url}, not ${settings.cloud}: use another dataDir for another cloud`,
      );
    }

    yield* sameHost(found, settings);

    const recorded = yield* projects;
    const changes = differences(recorded, settings);

    if (Arr.isReadonlyArrayNonEmpty(changes)) {
      return yield* refuse(
        `The configuration changed where threads are woken, so nothing was sent: ${Arr.join(changes, "; ")}. Undo it, or accept it with \`connector rebind\``,
      );
    }

    // A project that was never mapped is new, not moved.
    yield* attempt(() => db.tx(recordProjects));

    return found;
  });

  const rebind = Effect.gen(function* () {
    const found = yield* bound;

    yield* sameHost(found, settings);

    const recorded = yield* projects;
    const changes = differences(recorded, settings);

    yield* attempt(() => db.tx(recordProjects));

    return changes;
  });

  /** The claim of this start: written before it is sent, so a lost answer is asked for again. */
  const claim = Effect.gen(function* () {
    const found = yield* verified;

    const next = yield* attempt(() =>
      db.tx(() => {
        const fence = Option.getOrElse(Option.fromNullOr(found.next_fence), () => newId("fen"));

        db.run("UPDATE connector_installation SET next_fence = ?", fence);

        return fence;
      }),
    );

    return Option.match(Option.fromNullOr(found.fence), {
      onNone: (): Claim => ({ installation: found.id, next }),
      onSome: (previous): Claim => ({ installation: found.id, previous, next }),
    });
  });

  const claimed = (fence: string) =>
    attempt(() =>
      db.run("UPDATE connector_installation SET fence = ?, next_fence = NULL", fence),
    ).pipe(Effect.asVoid);

  /** The claim of a directory that belongs to no space yet. The same one, however often it is tried. */
  const firstClaim = (space: string) =>
    attempt(() =>
      db.tx((): Claim => {
        const kept = db.get<ClaimRow>(
          "SELECT id, fence FROM connector_claims WHERE cloud_url = ? AND space = ?",
          settings.cloud,
          space,
        );

        if (kept !== undefined) return { installation: kept.id, next: kept.fence };

        const first = { installation: newId("ins"), next: newId("fen") };

        db.run(
          "INSERT INTO connector_claims (cloud_url, space, id, fence) VALUES (?, ?, ?, ?)",
          settings.cloud,
          space,
          first.installation,
          first.next,
        );

        return first;
      }),
    );

  /** What `link` claims `space` with. The directory belongs to it only once it was `linked`. */
  const linking = (space: string) =>
    Effect.flatMap(
      row,
      Option.match({
        onNone: () => firstClaim(space),
        onSome: (found) =>
          found.space === space && found.cloud_url === settings.cloud
            ? claim
            : refuse(
                `This data directory belongs to space ${found.space} at ${found.cloud_url}: use another dataDir for another space`,
              ),
      }),
    );

  /** The space accepted the claim: binds this directory to it, for good, the first time. */
  const linked = (space: string, { installation, next }: Claim) =>
    Effect.flatMap(
      row,
      Option.match({
        onSome: () => claimed(next),
        onNone: () =>
          attempt(() =>
            db.tx(() => {
              db.run(
                "INSERT INTO connector_installation (one, id, cloud_url, space, t3_url, fence) VALUES (1, ?, ?, ?, ?, ?)",
                installation,
                settings.cloud,
                space,
                settings.t3.url,
                next,
              );
              db.run("DELETE FROM connector_claims");
              recordProjects();
            }),
          ),
      }),
    );

  /** What every request of the running connector carries. */
  const credentials = Effect.flatMap(row, (found) =>
    Option.match(
      Option.flatMap(found, ({ fence, id }) =>
        Option.map(Option.fromNullOr(fence), (current) => ({ installation: id, fence: current })),
      ),
      { onNone: () => notLinked, onSome: (found) => Effect.succeed(found) },
    ),
  );

  return { verified, rebind, claim, claimed, linking, linked, credentials };
};

/** The space's queue, mirrored. */
const mirror = (db: Db, store: Store, now: () => number) => {
  const unreadCount = (sessionId: string) =>
    db.get<{ readonly unread: number }>(
      "SELECT unread FROM connector_unread WHERE session_id = ?",
      sessionId,
    )?.unread ?? 0;

  const setUnread = (sessionId: string, unread: number) =>
    db.run(
      "INSERT OR REPLACE INTO connector_unread (session_id, unread) VALUES (?, ?)",
      sessionId,
      unread,
    );

  const own = (sessionId: string) =>
    db.run("INSERT OR IGNORE INTO connector_owned (session_id) VALUES (?)", sessionId);

  const isOwn = (sessionId: string) =>
    db.get("SELECT 1 FROM connector_owned WHERE session_id = ?", sessionId) !== undefined;

  /** Adds the session if it is new here. */
  const addSession = (session: {
    readonly id: string;
    readonly projectKey: string;
    readonly launchBlocked: boolean;
  }) => {
    const label = store.project(session.projectKey)?.label ?? session.projectKey;
    const time = now();

    db.run(
      `INSERT OR IGNORE INTO sessions (id, project_key, title, launch_blocked, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'connector', ?, ?)`,
      session.id,
      session.projectKey,
      `Nomad: ${label} [${session.id}]`,
      session.launchBlocked ? 1 : 0,
      time,
      time,
    );
  };

  /** Whatever thread the session has now, this ledger can not say which: a thread it had is let go. */
  const block = (sessionId: string) =>
    db.run("UPDATE sessions SET launch_blocked = 1, thread_id = NULL WHERE id = ?", sessionId);

  const knows = (deliveryId: string) => store.getDelivery(deliveryId) !== undefined;

  /** The wake-ups the space confirmed in this round: the only ones the dispatcher sees. */
  const confirmed = new Set<string>();

  const confirm = (deliveryIds: ReadonlyArray<string>) => {
    confirmed.clear();
    Arr.forEach(deliveryIds, (id) => confirmed.add(id));
  };

  const dueDeliveries: Store["dueDeliveries"] = (...args) =>
    Arr.filter(store.dueDeliveries(...args), ({ id }) => confirmed.has(id));

  /**
   * Lets go of the wake-ups that wait here and not in the space's whole queue, `open`: they ended
   * there without this ledger. One that may have been written stays in doubt, and with it a session
   * without a thread; the others leave no trace.
   */
  const release = (open: ReadonlyArray<string>) =>
    db.tx(() => {
      const waiting = db.all<DeliveryRow>(
        "SELECT * FROM deliveries WHERE state IN ('pending', 'dispatching', 'held')",
      );

      const gone = Arr.filter(waiting, ({ id }) => !Arr.contains(open, id));

      Arr.forEach(gone, ({ id, state, unconfirmed }) => {
        if (state === "dispatching" || unconfirmed === 1) {
          store.setDelivery(id, "failed", { reason: "delivery_unconfirmed", unconfirmed: true });
        } else {
          db.run("DELETE FROM deliveries WHERE id = ?", id);
        }
      });
    });

  /** Takes a wake-up in, or says why it can not be trusted. Taking it in again changes nothing. */
  const take = (wake: QueuedWake) =>
    db.tx((): Option.Option<string> => {
      const session = Option.fromUndefinedOr(store.getSessionRow(wake.sessionId));
      const delivery = Option.fromUndefinedOr(store.getDelivery(wake.id));

      if (Option.exists(session, (known) => known.project_key !== wake.projectKey)) {
        return Option.some(`session ${wake.sessionId} moved to another project`);
      }

      if (Option.exists(delivery, (known) => known.session_id !== wake.sessionId)) {
        return Option.some(`delivery ${wake.id} moved to another session`);
      }

      addSession({ id: wake.sessionId, projectKey: wake.projectKey, launchBlocked: false });

      // It may have a thread this ledger does not know: another installation's, or one from a copy or
      // a lost state of this one. It is never launched again: it waits for `connector recover`.
      if (wake.owner === "other") {
        block(wake.sessionId);
      } else if (wake.linked || (wake.owner === "you" && !isOwn(wake.sessionId))) {
        db.run(
          "UPDATE sessions SET launch_blocked = 1 WHERE id = ? AND thread_id IS NULL",
          wake.sessionId,
        );
      }

      const time = now();

      db.run(
        `INSERT OR IGNORE INTO deliveries (id, session_id, kind, state, request_key, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, 'start', 'pending', ?, ?, ?, ?)`,
        wake.id,
        wake.sessionId,
        `manual:${wake.id}`,
        time,
        time,
        time,
      );
      setUnread(wake.sessionId, wake.unread);

      return Option.none();
    });

  /** What the space should know about a wake-up that is open there; none when it already does. */
  const dueReport = (deliveryId: string): Option.Option<Report> => {
    const row = Option.fromUndefinedOr(
      db.get<DeliveryState>(
        `SELECT d.state, d.reason, d.unconfirmed, s.thread_id, s.launch_blocked
         FROM deliveries d JOIN sessions s ON s.id = d.session_id WHERE d.id = ?`,
        deliveryId,
      ),
    );

    const accepted = Option.fromUndefinedOr(
      db.get<{ readonly report: string }>(
        "SELECT report FROM connector_reports WHERE delivery_id = ?",
        deliveryId,
      ),
    );

    return Option.flatMap(row, (current) =>
      decodeReport({
        state: current.state,
        unconfirmed: current.unconfirmed === 1,
        linked: current.thread_id !== null,
        launchBlocked: current.launch_blocked === 1,
        ...Option.match(Option.fromNullOr(current.reason), {
          onNone: () => ({}),
          onSome: (reason) => ({ reason }),
        }),
      }),
    ).pipe(
      // Still open there although it ended here: the report, or its answer, was lost.
      Option.filter(
        (report) =>
          report.state !== "held" ||
          !Option.exists(accepted, (known) => known.report === textOf(report)),
      ),
    );
  };

  const reported = (deliveryId: string, report: Report) =>
    db.run(
      "INSERT OR REPLACE INTO connector_reports (delivery_id, report) VALUES (?, ?)",
      deliveryId,
      textOf(report),
    );

  /**
   * Before a permit is asked for: from then on the session may be ours over there, and the report the
   * space accepted last is out of date.
   */
  const asking = (deliveryId: string, sessionId: string) =>
    db.tx(() => {
      own(sessionId);
      db.run("DELETE FROM connector_reports WHERE delivery_id = ?", deliveryId);
    });

  /** Wake-ups that wait or need a person. */
  const unsettled = () =>
    db.all<UnsettledRow>(
      `SELECT d.session_id, s.project_key, d.state, d.reason, s.launch_blocked
       FROM deliveries d JOIN sessions s ON s.id = d.session_id
       WHERE d.state IN ('pending', 'dispatching', 'held')
          OR (s.launch_blocked = 1 AND d.rowid = (SELECT max(rowid) FROM deliveries WHERE session_id = s.id))
       ORDER BY d.created_at`,
    );

  return {
    unreadCount,
    setUnread,
    addSession,
    block,
    knows,
    confirm,
    dueDeliveries,
    release,
    take,
    dueReport,
    reported,
    asking,
    own,
    unsettled,
  };
};

export class Ledger extends Context.Service<Ledger>()("@manual/connector/ledger", {
  make: Effect.gen(function* () {
    const db = yield* Database;
    const store = yield* Repository;
    const settings = yield* Settings;
    const clock = yield* Clock.Clock;

    yield* attempt(() => db.exec(SCHEMA));

    const local = mirror(db, store, () => clock.currentTimeMillisUnsafe());

    /** The dispatcher's queue: this ledger, as far as the space confirms it. */
    const queue: WakeQueuePort = {
      ...store,
      unreadCount: local.unreadCount,
      dueDeliveries: local.dueDeliveries,
    };

    return {
      ...identity(db, settings),
      queue,
      knows: (deliveryId: string) => attempt(() => local.knows(deliveryId)),
      release: (open: ReadonlyArray<string>) => attempt(() => local.release(open)),
      take: (wake: QueuedWake) => attempt(() => local.take(wake)),
      confirm: (deliveryIds: ReadonlyArray<string>) =>
        Effect.sync(() => local.confirm(deliveryIds)).pipe(Effect.withSpan("Ledger.confirm")),
      block: (sessionId: string) =>
        attempt(() => local.block(sessionId)).pipe(Effect.asVoid, Effect.withSpan("Ledger.block")),
      setUnread: (sessionId: string, unread: number) =>
        attempt(() => local.setUnread(sessionId, unread)).pipe(
          Effect.asVoid,
          Effect.withSpan("Ledger.setUnread"),
        ),
      dueReport: (deliveryId: string) => attempt(() => local.dueReport(deliveryId)),
      reported: (deliveryId: string, report: Report) =>
        attempt(() => local.reported(deliveryId, report)).pipe(
          Effect.asVoid,
          Effect.withSpan("Ledger.reported"),
        ),
      asking: (deliveryId: string, sessionId: string) =>
        attempt(() => local.asking(deliveryId, sessionId)).pipe(Effect.withSpan("Ledger.asking")),
      unsettled: attempt(local.unsettled),
      /** A session `recover` is about: known from now on, and never launched by itself. */
      adopt: (session: ConnectorSession) =>
        attempt(() =>
          local.addSession({
            id: session.id,
            projectKey: session.projectKey,
            launchBlocked: true,
          }),
        ),
      /** A session `recover` settled: whatever thread it has is the one this ledger says. */
      own: (sessionId: string) =>
        attempt(() => local.own(sessionId)).pipe(Effect.asVoid, Effect.withSpan("Ledger.own")),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
