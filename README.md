# Manual

Manual turns handwriting on a Supernote Nomad into prompts for a coding agent,
and shows the agent's answer back on the Nomad as a document you can write on
again.

```
Nomad plugin ──HTTPS (Tailscale Serve :8443)──▶ manual (127.0.0.1:8787, SQLite)
     ▲  GET section PNGs, statuses                     │  wake-up: `t3 thread start|send`
     └───────────────────────────────────────────────── │
                                                       ▼
                         agent (any MCP client) ◀── MCP /mcp: annotations (images), publish, update, list
```

1. Draw on a blank page (or lasso something) and tap **Invia** in the plugin.
2. Manual stores the image durably and starts a new T3 thread in the chosen
   allowlisted project (or wakes the existing one for that page/document).
3. The agent reads the drawing through Manual's MCP tools, does the work and
   publishes a document. Each section renders as a Nomad-width PNG.
4. Write on a section (e.g. an arrow: "move Total to the top") and send it: the
   same thread is woken up, sees the note, the section as you saw it and the
   image, and publishes the next revision. Repeat as often as you like.

You can also start from the computer: in an ordinary T3 thread, ask the agent
explicitly to put something "on Manual" (a plan, a design). It publishes the
document bound to that thread, and your notes on it wake that same thread.

Answers are documents of sections; a section can carry an editable vector
**figure** (rectangles, ellipses, lines, arrows, text) next to its text, so a
wireframe can come back as a drawing the agent keeps editing.

Components in this repo: the server (TypeScript, Effect, `node:sqlite`), the MCP
endpoint, the T3 host adapter, the portable `manual` agent skill
([skills/manual/SKILL.md](skills/manual/SKILL.md)), the device protocol
([docs/PROTOCOL.md](docs/PROTOCOL.md)), and the Supernote Nomad plugin
([plugin/README.md](plugin/README.md)).

## Requirements

- macOS or Linux, Node.js ≥ 24 (runs the TypeScript sources directly), pnpm.
- A monospace font for section rendering: Menlo (macOS, built in) or
  DejaVu Sans Mono on Linux (`fonts-dejavu-core`), or set `render.fontFile`.
- For the T3 adapter: T3 Code running on the same machine with the `t3` CLI on
  `PATH` (`t3 thread start|send|show|list`, see
  [outside agents](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md)).
- Tailscale on the computer, and a way for the Nomad to reach your tailnet
  (Tailscale on the device or a subnet router), for HTTPS.

## Setup

```sh
pnpm install
pnpm cli init            # writes ~/.config/manual/config.json (or $MANUAL_CONFIG)
```

Edit the config:

```jsonc
{
  "port": 8787,
  "host": "127.0.0.1",                 // loopback only; anything else is refused
  "dataDir": "~/.local/share/manual",  // SQLite database (images included)
  "publicBaseUrl": "https://<machine>.<tailnet>.ts.net:8443",
  "projects": [
    // key/label are shown to the device; t3Project never leaves this machine
    { "key": "locus", "label": "Locus", "t3Project": "~/code/locus" }
  ],
  "agentHost": { "kind": "t3", "command": ["t3"], "baseDir": null, "timeoutMs": 60000 },
  // or { "kind": "none" }: no wake-ups, agents poll manual_list / manual_annotations
  "dispatch": { "intervalMs": 15000 },  // retry cadence for held/failed wake-ups
  "render": { "fontFile": null, "fontFamily": "monospace" }
}
```

`t3Project` is a T3 project id or a path inside the project, exactly as
`t3 thread start <project>` accepts it.

Check the T3 CLI (prints help only; starts nothing):

```sh
pnpm cli t3-check
```

Run the server in a terminal (foreground; stop with Ctrl-C):

```sh
pnpm start
```

### HTTPS for the Nomad with Tailscale Serve (port 8443 only)

Expose the loopback server on a dedicated HTTPS port of your tailnet name,
without touching anything already served on 443:

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:8787
tailscale serve status            # check: only the :8443 entry is new
# remove later with:
tailscale serve --https=8443 off
```

Do not use `tailscale serve reset` (it removes every Serve config, including
443) and do not use Funnel: Manual is meant for your tailnet only.

### Pair the Nomad

```sh
pnpm cli pair                     # one-time code, valid 10 minutes
```

Enter the code in the plugin. It calls `POST /v1/pair` and stores a device
token. List or revoke credentials with `pnpm cli credentials` and
`pnpm cli revoke <id>`.

### Connect the agent

Create an agent token and add the MCP server to the agent that T3 runs
(Claude Code shown; any MCP client with HTTP transport and custom headers
works). Agents on the same machine can use the loopback URL:

```sh
pnpm cli agent-token claude
claude mcp add --transport http manual http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer mnl_agt_…"
```

Install the skill where your agent loads skills (Claude Code shown):

```sh
pnpm cli install-skill ~/.claude/skills   # writes ~/.claude/skills/manual/SKILL.md
```

It never overwrites an existing `manual` skill that differs: it stops and
tells you to compare and merge by hand. The skill is plain Markdown with no
provider-specific instructions. It activates only on Manual's structured
wake-up block (`manual-wake: v1`, `manual-session: …`) or when the user
explicitly asks for Manual, never on a mere mention of the Nomad.

## How the T3 adapter works

Manual only needs to *wake* a thread; images and documents travel over Manual's
own MCP server, so the agent side stays provider-agnostic.

- New session: `t3 thread start --title "Nomad: <label> [<sessionId>]" --json <t3Project> -`
- Follow-up: `t3 thread send --json <threadId> -`
- Before every follow-up: `t3 thread show --messages 20 --json <threadId>`.
  Manual sends **only to an idle thread**. `t3 thread send` answers a pending
  question with the message, and a running turn can raise one at any moment,
  so a busy thread (`agent_busy`), one waiting for input (`needs_input`:
  `pendingRequestCount > 0`, pending questions or run status `waiting`), an
  unrecognised state (`status_unknown`) and any `show` failure all **hold**
  the note and re-check every `dispatch.intervalMs`. Manual never answers
  questions or approvals. If a question still appears between the check and
  the send, the CLI's `delivery: "answered"` is recorded
  (`answered_pending_question`) and nothing is re-sent.
- The message goes on stdin; argv contains only fixed flags, the configured
  project and the thread id. No shell is used.
- One wake-up per session at a time: notes sent while the agent has not read
  the previous wake-up go out together. A wake-up only stays "unread" while
  the agent really has unread notes: if the agent reads them while the
  `start`/`send` call is still in flight, notes that arrive after that read
  get a wake-up of their own, and a held wake-up whose notes were read
  meanwhile is closed without sending (`already_read`).
- Crash safety: each wake-up carries a `manual-delivery: <id>` line and,
  before a `send`, a snapshot of the thread's progress (latest run, counts,
  `updatedAt`). A wake-up whose outcome is unknown (timeout, crash, non-zero
  exit) is reconciled before any retry and resent **only with evidence it did
  not arrive**: the marker is absent and the thread is exactly as in the
  snapshot (`send`), or no thread of the project carries the session id in its
  title (`start`, using the complete `t3 thread list`). Otherwise it stops as
  `delivery_unconfirmed` (the notes stay unread; the next note wakes the
  agent again), and several threads with the same session id are never
  guessed between.
- The device only ever sees fixed reason codes (`needs_input`, `agent_busy`,
  `status_unknown`, `host_failed`, `host_timeout`, `delivery_unconfirmed`, …);
  CLI stderr, paths and other diagnostics stay in the server log.

### Publishing from an existing T3 thread

When the user explicitly asks for Manual in a normal thread, the agent calls
T3's read-only `t3_thread_configure({})` to learn its own `threadId`, picks an
allowlisted project from `manual_list` (keys and labels only), and calls
`manual_publish {threadId, projectKey, title, sections}`. Before writing
anything the server runs `t3 thread list --project <that project's configured
t3Project> --json` and requires exactly one, non-archived thread with that id;
otherwise it refuses (`thread_not_in_project`, `thread_archived`,
`project_not_allowed`, `host_unavailable` when the CLI fails or prints anything
unexpected). Only agent credentials can do this, the thread id must look like
an id (it is never parsed as a flag), and one thread maps to one session, so
every note on the plan wakes exactly that thread with `send` (never `start`).
With `agentHost: none`, `projectKey` alone creates an unbound session.

The shapes were checked against the official sources at
pingdotgg/t3code@`eb75b8a` (`apps/server/src/cli/thread.ts`,
`packages/contracts/src/orchestratorMcp.ts`, `orchestrationV2.ts`) and the
installed CLI's `--help`; tests drive the real adapter against a fake `t3`
executable that prints those shapes.

## MCP tools (agent side)

`POST /mcp` with `Authorization: Bearer mnl_agt_…` (Streamable HTTP, JSON
responses, stateless; `GET /mcp` returns 405).

| tool | purpose |
| --- | --- |
| `manual_annotations` | pending, unresolved or all notes with their PNGs as MCP image content, position, page context, ink, and the targeted section (figure included) as the user saw it; marks unread ones seen |
| `manual_publish` | new document (revision 1) from sections `{id?, title, body, figure?}`, for a session (`sessionId`) or bound to the calling thread (`threadId` + `projectKey`, verified with T3) |
| `manual_update` | next revision from the full section list + `baseRevision`; section-level three-way merge (figures included), conflicts returned without writing; `resolves` marks notes done; reports notes that arrived meanwhile |
| `manual_list` | host kind, allowlisted projects, sessions → documents → revisions, annotation status per section, editable source of any revision |

### Figures

`figure: {width ≤ 1260, height ≤ 1600, caption?, shapes[≤ 200]}` with shapes
`rect`, `ellipse`, `line` (optional arrowheads) and single-line `text`, painted
`black`/`gray`/`white`/`none`. Every key and value is validated (closed set,
finite in-bounds numbers, no control characters); there is no SVG, image, file
or URL input, and the renderer only emits its own markup. Figures are stored in
the revision source, returned by `manual_list`/`manual_annotations`, merged
per section, shown in the device revision view and rendered into the section
PNG.

Rendering is budgeted before rasterising: at most 9360 px tall (five Nomad
pages; longer sections are cut with a visible notice), at most 4 embedded
note images per section (repeated references included; more are refused at
publish time), 16 M decoded source pixels of embedded images per section, and
embedded images scaled to at most 3744 px tall.

## Tests

```sh
pnpm typecheck
pnpm test
```

All tests use synthetic data in temporary directories and a fake `t3`
executable; no real T3 thread, network service or device is touched.

- `test/flow.test.ts` — the end-to-end scenario: a hand-drawn "Locus"
  wireframe (real PNG) on a blank page starts a thread; the agent reads the
  image over MCP and publishes; the Nomad lists and renders the sections; a
  lasso arrow on "Total" (real PNG) resumes the same thread; the agent moves
  Total to the top and resolves the note; late notes on the old revision are
  flagged stale; conflicting vs. disjoint concurrent edits.
- `test/delivery.test.ts` — busy threads, coalescing, needs-input hold,
  crash-before/after-send and crash-during-start reconciliation, idempotency
  across restarts, host `none`.
- `test/security.test.ts` — loopback-only config, separate device/agent
  tokens, revocation, pairing expiry/single use/brute-force lock, project
  allowlist, path-free page keys, upload type/size limits, cross-session
  resolves, argv hygiene.
- `test/figure-flow.test.ts` — text-free Locus scenario with an editable
  figure: the wireframe and the lasso arrow carry no text; the test decodes
  the real section PNGs and checks that the solid Total box sits at the bottom
  of the phone frame in revision 1 and at the top in revision 2, that the
  arrow note saw the figure as drawn, that revision 1 is unchanged, and that
  figure edits merge/conflict per section.
- `test/thread-binding.test.ts` — publishing from an existing T3 thread:
  allowlisted projects in `manual_list`, every refusal (wrong project, unknown,
  prefix-only or archived thread, flag-like ids, CLI failure or garbage
  output, device token), then a note on the plan waking exactly that thread
  with no new `start`; host `none`.
- `test/race.test.ts` — deterministic wake-up races with an in-process host
  whose `start`/`send` stop at a gate: agent reads during the call, notes
  arriving mid-call, held wake-ups closed when already read, fail-closed
  status, evidence-based resend after ambiguous outcomes, ambiguous `start`
  matches.
- `test/t3-adapter.test.ts`, `test/document.test.ts`, `test/cli.test.ts` —
  adapter argv/JSON mapping and error classes; Markdown subset, ids, merge
  rules, figure validation and render budgets; `install-skill` never
  overwriting an existing skill.

Export the synthetic scenario's inputs and the real renders of both revisions
(plus measurements) for a visual check:

```sh
pnpm proof /tmp/manual-proof   # input-*.png, locus-rev1-screen.png, locus-rev2-screen.png, proof.json
```

It runs against a throwaway server and fake `t3` in a temporary directory.
Document ids are random, so the footer (and the PNG bytes) change per run; the
drawing and the measured positions do not.
- `plugin/` — Supernote plugin unit tests, DOC ink PNG pixel compositing tests,
  Java path/origin guard verification, end-to-end integration tests against the
  real local HTTP server, and `.snplg` packaging verification (see
  [plugin/README.md](plugin/README.md)).

CI (`.github/workflows/ci.yml`) runs server typecheck/tests and plugin
typecheck/tests/packaging on Ubuntu and macOS.

## Limits (v1)

- Single user: every paired device can read every session and document.
- The plugin polls; there is no push or event stream to the device. T3 MCP
  events/webhooks are not used (they require the OAuth MCP route); thread
  state is read with `t3 thread show` when a wake-up is due.
- The T3 adapter needs T3 and Manual on the same machine (host scripts).
- Crash reconciliation looks at the latest 20 messages, the thread's progress
  snapshot and thread titles; renaming a thread during the crash window can
  lead to a second thread. Without evidence either way a wake-up stops as
  `delivery_unconfirmed` and the next note wakes the agent.
- Notes wait while the thread runs or needs input; Manual cannot answer for
  you. The idle check and the send are two CLI calls, so a question raised in
  between is still answered by the send (recorded, never repeated).
- Uploads are PNG only (10 MB per image, 24 MB per request). Images live in
  SQLite and are never garbage-collected.
- Rendering is monospace with a small Markdown subset (no tables or links).
  The first render of a section takes about a second with system fonts and is
  cached forever afterwards.
- The server has no TLS of its own; HTTPS comes from Tailscale Serve.
- Run from a checkout (`pnpm start`); it is not packaged for npm, and there is
  no service/daemon setup on purpose.
