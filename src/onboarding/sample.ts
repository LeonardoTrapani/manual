// The sample document every new workspace starts with: its source, and the one time it is published.

import { Option } from "effect";

import { first, type SpaceSql } from "../core/sql.ts";
import { prunedThroughSeq } from "../core/eventLog.ts";
import type { Store } from "../core/store.ts";

/** Author of the sample's session, in place of an agent's credential id (src/files/backup.ts too). */
const SAMPLE_AUTHOR = "sample";

const SAMPLE_BODY = `This page is ready for your pen. Try the whole loop once:

1. Change the card above by hand: cross out 3 and write 5.
2. Tap Plugins > Send review. Nothing is sent before you do.
3. Ask your agent, "Read my notes and revise the plan."
4. Tap Plugins > Manual. The newest document is at the top: Welcome to Manual v2. Tap Open ›. Your handwriting stays on version 1.`;

/**
 * The body published for plugins 0.1.0-alpha.3 and alpha.4, whose Plugins > Manual opened on Home.
 * A workspace may still hold that sample untouched, and a restore must recognise it as the sample.
 */
const HOME_SAMPLE_BODY = `This page is ready for your pen. Try the whole loop once:

1. Change the card above by hand: cross out 3 and write 5.
2. Tap Plugins > Send review. Nothing is sent before you do.
3. Ask your agent, "Read my notes and revise the plan."
4. Tap Plugins > Manual: Home shows Welcome to Manual v2. Tap Open ›. Your handwriting stays on version 1.`;

/**
 * The body earlier releases published, for plugins before 0.1.0-alpha.3. A workspace may still hold
 * that sample untouched, and a restore must recognise it as the sample (src/files/backup.ts).
 */
const LEGACY_SAMPLE_BODY = `This page is ready for your pen. Try the whole loop once:

1. Change the card above by hand: cross out 3 and write 5.
2. Tap Plugins > Send review. Nothing is sent before you do.
3. Ask your agent, "Read my notes and revise the plan."
4. Open Plugins > Manual > Plans, tap Refresh and tap Open v2 PDF. Your handwriting stays on version 1.`;

/** The wire name of a figure's drawing items, as in src/mcp/tools.ts. */
export const FIGURE_ITEMS = "shapes";

export const SAMPLE_DOCUMENT = {
  title: "Welcome to Manual",
  sections: [
    {
      id: "try-it",
      title: "Try a pen edit",
      figure: {
        width: 1000,
        height: 260,
        caption: "Change this card by hand, then tap Send review",
        [FIGURE_ITEMS]: [
          {
            type: "rect",
            id: "card",
            x: 20,
            y: 20,
            width: 960,
            height: 220,
            fill: "white",
            stroke: "black",
            strokeWidth: 3,
            radius: 12,
          },
          {
            type: "text",
            id: "card-eyebrow",
            x: 64,
            y: 78,
            text: "NEXT CHECK-IN",
            size: 20,
            weight: "bold",
            fill: "gray",
          },
          {
            type: "text",
            id: "reminder",
            x: 64,
            y: 146,
            text: "Remind me in 3 days",
            size: 44,
            weight: "bold",
            fill: "black",
          },
          {
            type: "text",
            id: "hint",
            x: 64,
            y: 202,
            text: "Cross out 3 and write 5, or make any change you want.",
            size: 22,
            fill: "gray",
          },
        ],
      },
      body: SAMPLE_BODY,
    },
  ],
} as const;

/** Every sample this or an earlier release published untouched, newest first. */
export const SAMPLE_SOURCES = [
  SAMPLE_DOCUMENT,
  {
    ...SAMPLE_DOCUMENT,
    sections: [{ ...SAMPLE_DOCUMENT.sections[0], body: HOME_SAMPLE_BODY }],
  },
  {
    ...SAMPLE_DOCUMENT,
    sections: [{ ...SAMPLE_DOCUMENT.sections[0], body: LEGACY_SAMPLE_BODY }],
  },
] as const;

/**
 * True until a document has been published here, even one that is gone since: publishing is always
 * in the event log, and retention leaves `pruned_through_seq` behind. So the sample needs no table
 * or flag of its own, and a removed one stays removed.
 */
const neverPublished = (db: SpaceSql): boolean =>
  first(db.sql.exec("SELECT 1 AS found FROM sessions LIMIT 1")) === undefined &&
  first(db.sql.exec("SELECT 1 AS found FROM events WHERE document_id IS NOT NULL LIMIT 1")) ===
    undefined &&
  prunedThroughSeq(db) === 0;

/**
 * Publishes the sample into a new workspace. One transaction decides and writes, so two first starts
 * at once publish it once. Without a project there is nowhere to file it: the next start tries again.
 */
export const publishSampleOnce = (db: SpaceSql, store: Store): void =>
  db.transactionSync(() => {
    const project = Option.fromUndefinedOr(store.listProjects()[0]);

    if (Option.isNone(project) || !neverPublished(db)) return;

    store.publishRows({
      binding: { projectKey: project.value.key, agentId: SAMPLE_AUTHOR },
      ...SAMPLE_DOCUMENT,
      resolves: [],
      note: null,
    });
  });

/** A type, not an interface: it goes into a JSON tool result as it is. */
type SampleRow = {
  readonly documentId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly latestRevision: number;
  readonly unresolvedNotes: number;
};

/** The sample as it is now, if the workspace has one. */
export const findSample = (db: SpaceSql): Option.Option<SampleRow> =>
  Option.fromUndefinedOr(
    first(
      db.sql.exec<SampleRow>(
        `SELECT d.id AS documentId, d.session_id AS sessionId, d.title AS title,
              d.latest_revision AS latestRevision,
              (SELECT count(*) FROM prompts p
                WHERE p.document_id = d.id AND p.status != 'resolved') AS unresolvedNotes
         FROM documents d JOIN sessions s ON s.id = d.session_id
        WHERE s.created_by = ? ORDER BY d.created_at, d.rowid LIMIT 1`,
        SAMPLE_AUTHOR,
      ),
    ),
  );
