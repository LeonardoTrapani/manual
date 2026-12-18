// Optional events for MCP clients (docs/EVENTS.md). A client that asks for them (the `Manual-Events`
// header) gets an MCP session, the `manual://inbox` resource and, once subscribed to it, a
// `notifications/resources/updated` on its SSE stream when a note arrives. Everyone else keeps the
// stateless endpoint, and pulling works for everyone: an event only says when to pull.
//
// Nothing is delivered through an event, so nothing is lost with one: a stream that opens says
// whether there are unread notes newer than the last event the client received. Unread notes are
// unread annotations and reviews that only say which pages were erased (UNSEEN_ERASURES): an event's
// id names the newest of each, as `<annotation rowid>` or `<annotation rowid>-q<submitted_seq>`, the
// erasure's place in the order reviews were submitted in (a review begun first may come later).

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
import { UNSEEN_ERASURES } from "../core/reviews.ts";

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
  readonly note: number | SqlNull;
  readonly erasure: number | SqlNull;
};

/**
 * The newest unread annotation (its rowid) and erasure-only review (its submitted_seq) a stream told
 * of; 0 for none.
 */
export interface InboxCursor {
  readonly note: number;
  readonly erasure: number;
}

const NO_CURSOR: InboxCursor = { note: 0, erasure: 0 };

const CURSOR = /^(\d{1,15})(?:-(q?)(\d{1,15}))?$/u;

/**
 * A `Last-Event-ID`: an id this stream sent, or one from an older Manual. Only `-q<n>` is a place
 * in the order of submissions; a bare `-<n>` was a review's rowid, which says nothing of that order,
 * so its erasure part starts again from 0: an erasure is told once more rather than never.
 */
export const parseInboxCursor = (raw: Option.Option<string>): InboxCursor =>
  Option.match(
    Option.flatMapNullishOr(raw, (text) => CURSOR.exec(text)),
    {
      onNone: () => NO_CURSOR,
      onSome: (match) => ({
        note: Number(match[1]),
        erasure: match[2] === "q" ? Number(match[3] ?? "0") : 0,
      }),
    },
  );

const formatCursor = ({ erasure, note }: InboxCursor) =>
  erasure === 0 ? `${note}` : `${note}-q${erasure}`;

type SessionRow = {
  readonly subscribed: number;
};

/** A moment at which a stream looks at the inbox. */
type Look = "beat" | "change";

const updated = (latest: InboxCursor) =>
  Effect.map(
    jsonText({
      jsonrpc: "2.0",
      method: "notifications/resources/updated",
      params: { uri: INBOX_URI },
    }),
    (data) => `id: ${formatCursor(latest)}\nevent: message\ndata: ${data}\n\n`,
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

    /**
     * One page of the sessions with unread notes, oldest session first, after the session `after`
     * names (its rowid). Reading marks nothing seen.
     */
    const read = Effect.fn("Inbox.read")((after: number) =>
      attempt(() => {
        const rows = db.sql
          .exec<InboxRow>(
            `SELECT s.rowid AS cursor, s.id AS session_id, s.project_key,
                  (SELECT count(*) FROM prompts p WHERE p.session_id = s.id AND p.${UNREAD})
                    + (SELECT count(*) FROM reviews r WHERE r.session_id = s.id AND ${UNSEEN_ERASURES}) AS unread
           FROM sessions s
           WHERE s.rowid > ?
             AND (EXISTS (SELECT 1 FROM prompts p WHERE p.session_id = s.id AND p.${UNREAD})
                  OR EXISTS (SELECT 1 FROM reviews r WHERE r.session_id = s.id AND ${UNSEEN_ERASURES}))
           ORDER BY s.rowid LIMIT ?`,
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
            onSome: ({ cursor }) => ({ sessions, next: `${INBOX_URI}?after=s${cursor}` }),
          },
        );
      }),
    );

    const latestUnread = attempt((): InboxCursor => {
      const row = first(
        db.sql.exec<LatestRow>(
          `SELECT (SELECT max(rowid) FROM prompts WHERE ${UNREAD}) AS note,
                (SELECT max(submitted_seq) FROM reviews WHERE ${UNSEEN_ERASURES}) AS erasure`,
        ),
      );

      return { note: row?.note ?? 0, erasure: row?.erasure ?? 0 };
    });

    /** What a look adds to a stream: text, nothing, or (none) its end. */
    const look = Effect.fnUntraced(function* (
      stream: { readonly agentId: string; readonly id: string; readonly connection: string },
      last: InboxCursor,
      moment: Look,
    ) {
      const session = yield* sessionOf(stream.agentId, stream.id);
      const open = yield* Effect.map(Ref.get(streams), HashMap.get(stream.id));

      if (Option.isNone(session) || !Option.contains(open, stream.connection)) {
        return [last, [Option.none<string>()]] as const;
      }

      const latest = session.value.subscribed === 1 ? yield* latestUnread : NO_CURSOR;

      if (latest.note > last.note || latest.erasure > last.erasure) {
        const told = {
          note: Math.max(latest.note, last.note),
          erasure: Math.max(latest.erasure, last.erasure),
        };

        const text = yield* updated(told);

        return [told, [Option.some(text)]] as const;
      }

      return [last, moment === "beat" ? [Option.some(": keep-alive\n\n")] : []] as const;
    });

    /** The session's SSE stream. `since` is the last event the client says it received. */
    const stream = (agentId: string, id: string, since: InboxCursor) =>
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
