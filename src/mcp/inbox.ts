// Optional events for MCP clients (docs/EVENTS.md). A client that asks for them (the `Manual-Events`
// header) gets an MCP session, the `manual://inbox` resource and, once subscribed to it, a
// `notifications/resources/updated` on its SSE stream when a note arrives. Everyone else keeps the
// stateless endpoint, and pulling works for everyone: an event only says when to pull.
//
// Nothing is delivered through an event, so nothing is lost with one: a stream that opens says
// whether there are unread notes newer than the last event the client received.

import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  HashMap,
  Layer,
  Option,
  PubSub,
  Ref,
  Stream,
} from "effect";
import * as Arr from "effect/Array";

import { Database, first, type SqlNull } from "../core/sql.ts";
import { attempt } from "../core/errors.ts";
import { newId } from "../core/ids.ts";
import { jsonText } from "../core/json.ts";

export const INBOX_URI = "manual://inbox";

/** A quiet stream says it is alive, and learns that its credential was revoked, this often. */
const KEEP_ALIVE = Duration.seconds(20);

const SESSION_IDLE = Duration.days(7);

/** The most recent sessions an agent credential keeps; a client that lost one initializes again. */
const SESSIONS_PER_AGENT = 8;

const PAGE = 100;

const UNREAD = "status IN ('received', 'delivered')";

type InboxRow = {
  readonly cursor: number;
  readonly session_id: string;
  readonly project_key: string;
  readonly unread: number;
};

type LatestRow = {
  readonly latest: number | SqlNull;
};

type SessionRow = {
  readonly subscribed: number;
};

/** A moment at which a stream looks at the inbox. */
type Look = "beat" | "change";

const updated = (latest: number) =>
  Effect.map(
    jsonText({
      jsonrpc: "2.0",
      method: "notifications/resources/updated",
      params: { uri: INBOX_URI },
    }),
    (data) => `id: ${latest}\nevent: message\ndata: ${data}\n\n`,
  );

export class Inbox extends Context.Service<Inbox>()("manual/mcp/inbox", {
  make: Effect.gen(function* () {
    const db = yield* Database;
    const changes = yield* PubSub.sliding<Look>(1);
    /** The stream each session has open: a newer one replaces it. */
    const streams = yield* Ref.make(HashMap.empty<string, string>());

    // A stream outlives the request that opened it. It must not outlive this service: whoever
    // replaces it (a space with new settings) hears of the notes, and knows of no stream here.
    const stopped = yield* Deferred.make<void>();

    yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));

    const changed = PubSub.publish(changes, "change").pipe(
      Effect.asVoid,
      Effect.withSpan("Inbox.changed"),
    );

    const sessionOf = (agentId: string, id: string) =>
      attempt(() =>
        Option.fromUndefinedOr(
          first(
            db.sql.exec<SessionRow>(
              `SELECT m.subscribed FROM mcp_sessions m
             WHERE m.id = ? AND m.agent_id = ?
               AND (
                 EXISTS (SELECT 1 FROM credentials c WHERE c.id = m.agent_id AND c.revoked_at IS NULL)
                 OR EXISTS (SELECT 1 FROM oauth_grants g WHERE g.id = m.agent_id AND g.revoked_at IS NULL)
               )`,
              id,
              agentId,
            ),
          ),
        ),
      );

    const start = Effect.fn("Inbox.start")(function* (agentId: string) {
      const now = yield* Clock.currentTimeMillis;

      return yield* attempt(() =>
        db.transactionSync(() => {
          const id = newId("mcp");

          db.sql.exec(
            "INSERT INTO mcp_sessions (id, agent_id, last_used_at) VALUES (?, ?, ?)",
            id,
            agentId,
            now,
          );
          db.sql.exec(
            `DELETE FROM mcp_sessions WHERE last_used_at < ? OR (agent_id = ? AND id NOT IN
               (SELECT id FROM mcp_sessions WHERE agent_id = ? ORDER BY last_used_at DESC, rowid DESC LIMIT ?))`,
            now - Duration.toMillis(SESSION_IDLE),
            agentId,
            agentId,
            SESSIONS_PER_AGENT,
          );

          return id;
        }),
      );
    });

    /** Whether `id` is a session of this agent's; using it keeps it. */
    const resume = Effect.fn("Inbox.resume")(function* (agentId: string, id: string) {
      const now = yield* Clock.currentTimeMillis;
      const found = yield* sessionOf(agentId, id);

      if (Option.isNone(found)) return false;

      yield* attempt(() =>
        db.sql.exec("UPDATE mcp_sessions SET last_used_at = ? WHERE id = ?", now, id),
      );

      return true;
    });

    const subscribe = (id: string, subscribed: boolean) =>
      attempt(() =>
        db.sql.exec("UPDATE mcp_sessions SET subscribed = ? WHERE id = ?", subscribed ? 1 : 0, id),
      ).pipe(Effect.andThen(changed), Effect.withSpan("Inbox.subscribe"));

    const end = (id: string) =>
      attempt(() => db.sql.exec("DELETE FROM mcp_sessions WHERE id = ?", id)).pipe(
        Effect.andThen(changed),
        Effect.withSpan("Inbox.end"),
      );

    /** One page of the sessions with unread notes, oldest note first. Reading marks nothing seen. */
    const read = Effect.fn("Inbox.read")((after: number) =>
      attempt(() => {
        const rows = db.sql
          .exec<InboxRow>(
            `SELECT min(p.rowid) AS cursor, p.session_id, s.project_key, count(*) AS unread
           FROM prompts p JOIN sessions s ON s.id = p.session_id
           WHERE p.${UNREAD} GROUP BY p.session_id HAVING min(p.rowid) > ?
           ORDER BY min(p.rowid) LIMIT ?`,
            after,
            PAGE + 1,
          )
          .toArray();

        const shown = Arr.take(rows, PAGE);

        const sessions = Arr.map(shown, (row) => ({
          sessionId: row.session_id,
          project: row.project_key,
          pendingAnnotations: row.unread,
        }));

        return Option.match(
          Option.filter(Arr.last(shown), () => rows.length > shown.length),
          {
            onNone: () => ({ sessions }),
            onSome: ({ cursor }) => ({ sessions, next: `${INBOX_URI}?after=${cursor}` }),
          },
        );
      }),
    );

    const latestUnread = attempt(
      () =>
        first(db.sql.exec<LatestRow>(`SELECT max(rowid) AS latest FROM prompts WHERE ${UNREAD}`))
          ?.latest ?? 0,
    );

    /** What a look adds to a stream: text, nothing, or (none) its end. */
    const look = Effect.fnUntraced(function* (
      stream: { readonly agentId: string; readonly id: string; readonly connection: string },
      last: number,
      moment: Look,
    ) {
      const session = yield* sessionOf(stream.agentId, stream.id);
      const open = yield* Effect.map(Ref.get(streams), HashMap.get(stream.id));

      if (Option.isNone(session) || !Option.contains(open, stream.connection)) {
        return [last, [Option.none<string>()]] as const;
      }

      const latest = session.value.subscribed === 1 ? yield* latestUnread : 0;

      if (latest > last) {
        const text = yield* updated(latest);

        return [latest, [Option.some(text)]] as const;
      }

      return [last, moment === "beat" ? [Option.some(": keep-alive\n\n")] : []] as const;
    });

    /** The session's SSE stream. `since` is the last event the client says it received. */
    const stream = (agentId: string, id: string, since: number) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const connection = yield* Effect.sync(() => newId("str"));
          const subscription = yield* PubSub.subscribe(changes);

          yield* Ref.update(streams, HashMap.set(id, connection));
          yield* Effect.addFinalizer(() =>
            Ref.update(streams, (open) =>
              Option.contains(HashMap.get(open, id), connection) ? HashMap.remove(open, id) : open,
            ),
          );
          // The stream this one replaces notices now.
          yield* changed;

          const beats = Stream.tick(KEEP_ALIVE).pipe(Stream.map((): Look => "beat"));

          return Stream.fromSubscription(subscription).pipe(
            Stream.merge(beats),
            Stream.mapAccumEffect(
              () => since,
              (last, moment) => look({ agentId, id, connection }, last, moment),
            ),
            Stream.takeWhile(Option.isSome),
            Stream.map((text) => text.value),
            Stream.interruptWhen(Deferred.await(stopped)),
            Stream.encodeText,
          );
        }),
      );

    return { changed, start, resume, subscribe, end, read, stream };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
