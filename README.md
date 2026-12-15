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

Install the skill where your agent loads skills, for example
`cp -R skills/manual ~/.claude/skills/manual` (Claude Code) or the equivalent
skills directory of your agent. The skill is plain Markdown with no
provider-specific instructions.

## How the T3 adapter works

Manual only needs to *wake* a thread; images and documents travel over Manual's
own MCP server, so the agent side stays provider-agnostic.

- New session: `t3 thread start --title "Nomad: <label> [<sessionId>]" --json <t3Project> -`
- Follow-up: `t3 thread send --json <threadId> -` (a busy thread gets it as its
  next turn; nothing is interrupted)
- Before every follow-up: `t3 thread show --messages 20 --json <threadId>`.
  If the thread waits for input (`pendingRequestCount > 0`, pending questions,
  or run status `waiting`) Manual **holds** the note instead of sending, because
  `t3 thread send` would answer the question with it. It retries every
  `dispatch.intervalMs`. Manual never answers questions or approvals.
- The message goes on stdin; argv contains only fixed flags, the configured
  project and the thread id. No shell is used.
- One wake-up per session at a time: notes sent while the agent has not read
  the previous wake-up are delivered together (no duplicate turns).
- Crash safety: each wake-up carries a `manual-delivery: <id>` line. A wake-up
  whose outcome is unknown (timeout, crash, non-zero exit) is reconciled before
  any retry: Manual looks for that line in the thread's latest user messages
  (`send`) or for the session id in thread titles (`start`) and only re-sends
  if it is absent.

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
| `manual_annotations` | pending (or all) notes with their PNGs as MCP image content, position, page context, ink, and the targeted section as the user saw it; marks pending ones seen |
| `manual_publish` | new document (revision 1) for a session from sections `{id?, title, body}` |
| `manual_update` | next revision from the full section list + `baseRevision`; section-level three-way merge, conflicts returned without writing; `resolves` marks notes done; reports notes that arrived meanwhile |
| `manual_list` | sessions → documents → revisions, annotation status per section, editable source of any revision |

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
- `test/t3-adapter.test.ts`, `test/document.test.ts` — adapter argv/JSON
  mapping and error classes; Markdown subset, ids and merge rules.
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
- Crash reconciliation looks at the latest 20 messages and at thread titles;
  renaming a thread during the crash window can lead to a second thread.
- Needs-input notes wait until you answer in T3; Manual cannot answer for you.
- Uploads are PNG only (10 MB per image, 24 MB per request). Images live in
  SQLite and are never garbage-collected.
- Rendering is monospace with a small Markdown subset (no tables or links).
  The first render of a section takes about a second with system fonts and is
  cached forever afterwards.
- The server has no TLS of its own; HTTPS comes from Tailscale Serve.
- Run from a checkout (`pnpm start`); it is not packaged for npm, and there is
  no service/daemon setup on purpose.
