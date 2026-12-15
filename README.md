# Manual

Manual turns handwriting on a Supernote Nomad into prompts for a coding agent,
and shows the agent's answer back on the Nomad as a document you can write on
again.

```
Nomad plugin ──HTTPS (Tailscale Serve :8443)──▶ manual (127.0.0.1:8787, SQLite)
     ▲  GET section PNGs, statuses                     │  wake-up: T3 MCP (OAuth) t3_thread_launch|send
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
- For the T3 adapter: T3 Code with its MCP endpoint reachable from this machine
  (`http://localhost:3773/mcp` by default; plain HTTP only on loopback,
  otherwise HTTPS), and a browser to approve Manual once (see
  [outside agents](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md)).
  No `t3` CLI is needed.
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
    { "key": "locus", "label": "Locus", "t3Project": "<T3 project id from `manual t3-check`>" }
  ],
  "agentHost": { "kind": "t3", "url": "http://localhost:3773/mcp", "timeoutMs": 60000 },
  // or { "kind": "none" }: no wake-ups, agents poll manual_list / manual_annotations
  "dispatch": { "intervalMs": 15000 },  // retry cadence for held/failed wake-ups
  "render": { "fontFile": null, "fontFamily": "monospace" }
}
```

`t3Project` is a T3 project id (`t3_project_list`); paths are not accepted.
The old `agentHost.command`/`baseDir` keys (the `t3` CLI adapter) are refused
with a pointer to this section.

Sign Manual in to T3 (once, in a terminal; the server never opens a browser):

```sh
pnpm cli t3-login              # --timeout <seconds>, default 300
```

It discovers T3's OAuth metadata, registers Manual as a public client, prints
the sign-in URL and waits on a one-off `http://127.0.0.1:<random port>/callback/…`
for the redirect (PKCE S256, `state` checked in constant time, `iss` checked,
wrong path/state refused, timeout). Open the URL on this machine and approve
**Supervised** or higher: **Read only** cannot launch or message threads, so
wake-ups would stay held (the command exits 1 in that case). The credential is
written atomically to `<dataDir>/t3-oauth.json` with mode 0600 (directory 0700),
bound to that exact endpoint URL; a file readable by others, or one for another
endpoint, is refused. T3 grants only the `authorization_code` grant, with no
refresh token: a sign-in lasts 30 days and expires there (if a server does issue
refresh tokens, Manual refreshes through the official MCP SDK).

Check the sign-in, T3's tools and the configured project ids (read-only:
starts and sends nothing; exits 1 and lists the problems otherwise):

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
own MCP server, so the agent side stays provider-agnostic. Manual is a client
of T3's MCP endpoint (Streamable HTTP, OAuth bearer from `manual t3-login`) and
uses only `t3_thread_launch`, `t3_thread_send`, `t3_thread_read`,
`t3_thread_list` and (in `t3-check`) `t3_project_list`. It never calls
`t3_pending_request` or any tool that answers questions or approvals.

- New session: `t3_thread_launch {projectId: <t3Project>, title: "Nomad: <label> [<sessionId>]", message, clientRequestId}`.
- Follow-up: `t3_thread_send {threadId, message, mode: "queue", clientRequestId}`.
  In T3, `queue` becomes a message queued after the active turn; it never
  answers a pending question (T3 refuses `auto`/`steer` sends while a question
  waits, and `queue` waits behind it). So a question raised between Manual's
  status read and its send can no longer be answered by the note.
- Before every follow-up Manual still reads the thread (`t3_thread_read`, newest
  item) and sends only to an idle thread, so notes batch up instead of piling
  into T3's queue: a busy thread (`agent_busy`), one waiting for input
  (`needs_input`: `pendingRequestCount > 0`, pending questions or run status
  `waiting`), an unrecognised state (`status_unknown`) and any read failure
  **hold** the note and re-check every `dispatch.intervalMs`. A thread that is
  read-only, archived or no longer in the configured project is never written
  to (`thread_not_sendable`).
- Missing sign-in, expired or revoked credential (`host_auth_required`), a
  Read-only approval or a denied tool (`host_permission_denied`), and a T3
  without the needed tools or arguments (`host_unsupported`, e.g. no `queue`
  mode or no `clientRequestId`) hold every wake-up without using up retries.
  Resume: run `pnpm cli t3-login` again (approve Supervised or higher) or update
  T3, then `pnpm cli t3-check`; held wake-ups go out at the next dispatcher
  pass, no restart needed.
- Idempotency: each wake-up has a stable `clientRequestId` (`manual:<deliveryId>`)
  stored in SQLite with the attempt, so retries and restarts reuse it and T3's
  receipts return the first result instead of acting twice. T3 keys receipts by
  the OAuth sign-in (`client:<session>`), so Manual records which sign-in
  (a hash of endpoint and token, never the token) each attempt used, and only
  replays the same key under that same sign-in; under a new sign-in the
  adapter refuses to write with the old key (it would not deduplicate).
- One wake-up per session at a time: notes sent while the agent has not read
  the previous wake-up go out together. A wake-up only stays "unread" while
  the agent really has unread notes: if the agent reads them while the
  launch/send call is still in flight, notes that arrive after that read
  get a wake-up of their own, and a held wake-up whose notes were read
  meanwhile is closed without sending (`already_read`).
- Uncertain outcomes (timeout, dropped connection or an error after the
  request went out, or a crash mid-call) are never retried blindly. Before
  anything else the wake-up is reconciled: under the same sign-in the same
  call is replayed (T3's receipt makes it safe); after a new sign-in Manual
  looks for evidence instead. Each message carries a `manual-delivery: <id>`
  line and, before a send, a snapshot of the thread's progress (latest run,
  counts, `updatedAt`). It is sent again **only with evidence it did not
  arrive**: the marker is absent from the whole thread (`t3_thread_read`,
  paged with `beforePosition`) and the thread is exactly as in the snapshot
  (send), or no thread of the project carries the session id in its title
  (launch, using every page of `t3_thread_list`). Found → recorded as sent;
  otherwise it stops as `delivery_unconfirmed` (the notes stay unread; the next
  note wakes the agent again), and several threads with the same session id
  are never guessed between. A call still unconfirmed after
  `3 × timeoutMs + 30 s` is treated as lost and reconciled the same way.
- Manual polls T3 instead of subscribing to events: it only asks about
  deliveries that are due, and T3's MCP events keep their milestones in memory
  with leased subscriptions, so a restart on either side would need this same
  polling path anyway. One path, no second driver.
- The device only ever sees fixed reason codes (`needs_input`, `agent_busy`,
  `status_unknown`, `host_failed`, `host_timeout`, `host_auth_required`,
  `delivery_unconfirmed`, …); T3 error messages and other diagnostics stay in
  the server log.

### Publishing from an existing T3 thread

When the user explicitly asks for Manual in a normal thread, the agent calls
T3's read-only `t3_thread_configure({})` to learn its own `threadId`, picks an
allowlisted project from `manual_list` (keys and labels only), and calls
`manual_publish {threadId, projectKey, title, sections}`. Before writing
anything the server reads that thread over T3 MCP (`t3_thread_read`) and
requires it to exist in that project's configured `t3Project`, not archived and
not read-only; otherwise it refuses (`thread_not_in_project`, `thread_archived`,
`thread_read_only`, `project_not_allowed`, `host_unavailable` when T3 cannot be
reached or answers unexpectedly). Only agent credentials can do this, the
thread id must look like an id, and one thread maps to one session, so every
note on the plan wakes exactly that thread with `t3_thread_send` (never a new
launch). With `agentHost: none`, `projectKey` alone creates an unbound session.

The tool names, arguments and results were checked against the official
sources at pingdotgg/t3code@`eb75b8a` (`apps/server/src/mcp/OrchestratorMcpService.ts`,
`ThreadManagementService.ts`, `apps/server/src/auth/McpOAuth.ts`,
`packages/contracts`). `t3-check` and every wake-up verify the live tool list
and input schemas before writing; tests run the real adapter against a local
simulated T3 MCP server (`test/fixtures/fakeT3Mcp.ts`, official MCP SDK, real
HTTP and OAuth) with synthetic data.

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

All tests use synthetic data in temporary directories and a local simulated
T3 MCP server on 127.0.0.1 (OAuth sign-in included); no real T3, account,
network service or device is touched.

- `test/flow.test.ts` — the end-to-end scenario: a hand-drawn "Locus"
  wireframe (real PNG) on a blank page starts a thread; the agent reads the
  image over MCP and publishes; the Nomad lists and renders the sections; a
  lasso arrow on "Total" (real PNG) resumes the same thread; the agent moves
  Total to the top and resolves the note; late notes on the old revision are
  flagged stale; conflicting vs. disjoint concurrent edits.
- `test/delivery.test.ts` — busy threads, coalescing, needs-input hold, a
  question raised between the read and the send (queued, never answered),
  lost replies replayed under the same sign-in vs. evidence after a new
  sign-in, launch reconciliation, missing/read-only/revoked sign-in and an
  unsupported T3 held then resumed, host `none`.
- `test/security.test.ts` — loopback-only config, separate device/agent
  tokens, revocation, pairing expiry/single use/brute-force lock, project
  allowlist, path-free page keys, upload type/size limits, cross-session
  resolves, exact T3 tool arguments.
- `test/figure-flow.test.ts` — text-free Locus scenario with an editable
  figure: the wireframe and the lasso arrow carry no text; the test decodes
  the real section PNGs and checks that the solid Total box sits at the bottom
  of the phone frame in revision 1 and at the top in revision 2, that the
  arrow note saw the figure as drawn, that revision 1 is unchanged, and that
  figure edits merge/conflict per section.
- `test/thread-binding.test.ts` — publishing from an existing T3 thread:
  allowlisted projects in `manual_list`, every refusal (wrong project, unknown,
  prefix-only, archived or read-only thread, flag-like ids, T3 errors or
  garbage output, device token), then a note on the plan waking exactly that thread
  with no new `start`; host `none`.
- `test/race.test.ts` — deterministic wake-up races with an in-process host
  whose `start`/`send` stop at a gate: agent reads during the call, notes
  arriving mid-call, held wake-ups closed when already read, fail-closed
  status, evidence-based resend after ambiguous outcomes, ambiguous `start`
  matches.
- `test/t3-adapter.test.ts`, `test/document.test.ts`, `test/cli.test.ts` —
  OAuth sign-in (PKCE, state/CSRF, issuer, loopback callback, timeout, file
  modes, endpoint binding, expiry, refresh), tool contract and scope checks,
  paging, receipts per sign-in, error classes; Markdown subset, ids, merge
  rules, figure validation and render budgets; `install-skill` never
  overwriting an existing skill.

Export the synthetic scenario's inputs and the real renders of both revisions
(plus measurements) for a visual check:

```sh
pnpm proof /tmp/manual-proof   # input-*.png, locus-rev1-screen.png, locus-rev2-screen.png, proof.json
```

It runs against a throwaway server and the local simulated T3 MCP server in a
temporary directory. Document ids are random, so the footer (and the PNG bytes)
change per run; the drawing and the measured positions do not.

Plugin tests:

- `plugin/` — Supernote plugin unit tests, DOC ink PNG pixel compositing tests,
  Java path/origin guard verification, end-to-end integration tests against the
  real local HTTP server, and `.snplg` packaging verification (see
  [plugin/README.md](plugin/README.md)).

CI (`.github/workflows/ci.yml`) runs server typecheck/tests and plugin
typecheck/tests/packaging on Ubuntu and macOS.

## Limits (v1)

- Single user: every paired device can read every session and document.
- The plugin polls; there is no push or event stream to the device. T3 MCP
  events are not used either (see above); thread state is read with
  `t3_thread_read` when a wake-up is due.
- T3 issues no refresh tokens: after 30 days (or a revocation in T3's
  settings) wake-ups hold as `host_auth_required` until you run
  `pnpm cli t3-login` again. The login needs a browser on this machine for the
  loopback redirect.
- Uncertain outcomes are replayed safely only under the same sign-in. After a
  new sign-in, reconciliation relies on evidence (marker, progress snapshot,
  thread titles, at most 50 pages each); renaming a thread during that window
  can lead to a second thread, and without evidence either way a wake-up stops
  as `delivery_unconfirmed` and the next note wakes the agent.
- Notes wait while the thread runs or needs input; Manual cannot answer for
  you. A question raised between the check and the send no longer gets the
  note as its answer: the note is queued behind it.
- Uploads are PNG only (10 MB per image, 24 MB per request). Images live in
  SQLite and are never garbage-collected.
- Rendering is monospace with a small Markdown subset (no tables or links).
  The first render of a section takes about a second with system fonts and is
  cached forever afterwards.
- The server has no TLS of its own; HTTPS comes from Tailscale Serve.
- Run from a checkout (`pnpm start`); it is not packaged for npm, and there is
  no service/daemon setup on purpose.
