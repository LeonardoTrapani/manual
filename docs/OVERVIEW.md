# Manual

Review an AI-generated plan on your Supernote Nomad. Circle what you'd change, write in the margin, and tap **Send review**. Your agent returns a new version of the same plan.

**[Set up Manual](NOMAD.md)** · [Self-host](SETUP.md#self-hosted-on-a-mac) · [Troubleshooting](SETUP.md#troubleshooting)

## Catch a risky rollout

The plan ships to everyone on day one. Circle **100%** and ask what would stop the rollout.

| Your pen marks                                                                                                      | The revised plan                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [![Rollout plan annotated with “5% first!” and “when do we stop?”](images/rollout-ink.png)](images/rollout-ink.png) | [![Revised schedule starting with 5% of users and pausing if sync errors exceed 1%](images/rollout-v2.png)](images/rollout-v2.png) |

## Sketch a feature on a wireframe

Bracket part of a recording and write **“loop this bit”**. The revised player shows the selected range and a loop control.

| Your pen marks                                                                                                           | The revised player                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| [![An audio player with handwritten brackets around part of the waveform](images/player-ink.png)](images/player-ink.png) | [![Revised wireframe with loop handles, a highlighted waveform and a Loop on button](images/player-v2.png)](images/player-v2.png) |

_These are real Manual page renders with simulated handwriting and scripted revisions. Tap a page to see it full size. Physical Nomad testing is still pending._

## Try it

1. **Connect** Manual to your agent as a remote MCP server and ask: "Help me set up Manual." The [setup guide](NOMAD.md) covers signing in, the plugin and pairing.
2. **On your computer**, ask your agent to publish a plan or wireframe with Manual.
3. **On the Nomad**, open **Plans**, tap **Open plan PDF**, write on it by hand, and tap **Plugins → Send review**.
4. **Back in chat**, ask the agent: "Read my notes and revise the plan." Then open **Plans**, tap **Refresh**, and tap **Open v2 PDF**. Your old ink stays on v1.

Any MCP client that can read images works. After the one-time plugin copy, reviews need no Drive sync. To have a note wake an agent without a chat message, use [MCP Events](EVENTS.md) where the server offers them or, optionally, T3 ([on a Mac](SETUP.md#optional-wake-an-agent-with-t3), [with Manual Cloud](CONNECTOR.md)).

[Setup guide](NOMAD.md) · [Plugin](../plugin/README.md) · [Agent skill](../skills/manual/SKILL.md) · [Device protocol](PROTOCOL.md)

<details>
<summary><strong>Technical reference</strong> · Server, MCP tools, T3, VPS hosting and development</summary>

```
Nomad plugin ──HTTPS (Tailscale Serve :8443)──▶ manual (127.0.0.1:8787, SQLite)
     ▲  GET section PNGs, statuses                     │  wake-up: T3 MCP (OAuth) t3_thread_launch|send
     └───────────────────────────────────────────────── │
                                                       ▼
                         agent (any MCP client) ◀── MCP /mcp: annotations (images), publish, update, list
```

1. Draw on a blank page (or lasso something) and tap **Send** in the plugin.
2. Manual stores the image durably and, if T3 is set up for the project, starts a
   new thread there (or wakes the existing one for that page/document). Without
   T3 the note waits until an MCP client reads it.
3. The agent reads the drawing through Manual's MCP tools, does the work and
   publishes a document. Each section renders as a Nomad-width PNG.
4. Write on a section (e.g. an arrow: "move Total to the top") and send it: the
   agent (the same T3 thread, or your MCP client when you ask it) sees the note,
   the section as you saw it and the image, and publishes the next revision.
   Repeat as often as you like.

**T3 is optional.** Reading notes, publishing and revising go through Manual's MCP
server and work with any MCP client; T3 only adds waking a thread by itself.

You can also start from the computer: in an ordinary T3 thread, ask the agent
explicitly to put something "on Manual" (a plan, a design). It publishes the
document bound to that thread, and your notes on it wake that same thread.

Answers are documents of sections; a section can carry an editable vector
**figure** (rectangles, ellipses, lines, arrows, text) next to its text, so a
wireframe can come back as a drawing the agent keeps editing.

Components in this repo: the server (TypeScript, Effect, `node:sqlite`), the MCP
endpoint, the optional T3 host adapter, a container with its
[Alchemy](https://alchemy.run) stack for a VPS, the portable `manual` agent skill
([skills/manual/SKILL.md](../skills/manual/SKILL.md)), the device protocol
([docs/PROTOCOL.md](PROTOCOL.md)), and the Supernote Nomad plugin
([plugin/README.md](../plugin/README.md)).

## Requirements

To run Manual yourself. The hosted alpha needs only an MCP client and the plugin.

- macOS or Linux, Node.js ≥ 24 (runs the TypeScript sources directly), pnpm.
- A monospace font for section rendering: Menlo (macOS, built in) or
  DejaVu Sans Mono on Linux (`fonts-dejavu-core` on Debian and Ubuntu, found even without
  fontconfig), or set `render.fontFile`. Serif documents need none of this: see
  [Typefaces](#typefaces).
- Only for wake-ups through T3: T3 Code with its MCP endpoint reachable from this machine
  (`http://localhost:3773/mcp` by default; plain HTTP only on loopback,
  otherwise HTTPS), and a browser to approve Manual once (see
  [outside agents](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md)).
  No `t3` CLI is needed.
- Only for the VPS: Docker Engine 28 or later there (see [VPS](#vps-docker)).
- Tailscale on the computer or VPS, and a way for the Nomad to reach your tailnet
  (Tailscale on the device or a subnet router), for HTTPS.

## Choosing a setup

| Setup                         | Where Manual runs                                   | `agentHost`            | Who picks up a note                                       |
| ----------------------------- | --------------------------------------------------- | ---------------------- | --------------------------------------------------------- |
| [Hosted alpha](NOMAD.md)      | Manual Cloud, run for you (Google sign-in, limited) | `none`                 | Any MCP client, over public HTTPS                         |
| [Mac, no T3](#setup)          | `pnpm start` on the Mac                             | `none`                 | Any MCP client, when you ask it to read Manual            |
| [Mac with T3](#setup)         | `pnpm start` next to T3                             | `t3`                   | The T3 thread, woken by Manual                            |
| [Mixed](#mixed-projects)      | `pnpm start` next to T3                             | `t3`                   | T3 for projects with a `t3Project`, MCP clients otherwise |
| [VPS](#vps-docker)            | A container, always on                              | `none`                 | Any MCP client in your tailnet                            |
| [Cloud](CLOUD.md)             | Cloudflare, for several separate spaces             | `none`                 | Any MCP client, over public HTTPS                         |
| [Cloud with T3](CONNECTOR.md) | Cloudflare, and a connector next to T3              | `t3`, in the connector | The T3 thread, woken by the connector                     |

All of them can serve several MCP clients at once, each with its own token. A client that stays connected can
ask for [events](EVENTS.md) instead of polling.

## Setup

The hosted Manual needs none of this: follow the [setup guide](NOMAD.md). To run Manual yourself, start with
[Self-hosted on a Mac](SETUP.md#self-hosted-on-a-mac). These are the full configuration options.

```sh
pnpm install
pnpm cli init            # writes ~/.config/manual/config.json (or $MANUAL_CONFIG)
```

Edit the config. The comments here are explanations: the file itself is plain JSON, so leave them out.

```jsonc
{
  "port": 8787,
  "host": "127.0.0.1", // loopback only; anything else is refused
  "dataDir": "~/.local/share/manual", // SQLite database (images included)
  "publicBaseUrl": "https://<machine>.<tailnet>.ts.net:8443",
  "projects": [
    // key/label are shown to the device; t3Project never leaves this machine
    {
      "key": "locus",
      "label": "Locus",
      "t3Project": "<T3 project id listed by `manual t3-check`>", // leave out without T3
    },
  ],
  "agentHost": { "kind": "t3", "url": "http://localhost:3773/mcp", "timeoutMs": 60000 },
  // or { "kind": "none" }: no wake-ups, agents poll manual_list / manual_annotations
  "dispatch": { "intervalMs": 15000 }, // retry cadence for held/failed wake-ups
  "render": { "fontFile": null, "fontFamily": "monospace" },
}
```

Without T3, set `"agentHost": { "kind": "none" }`, give each project just a `key` and a
`label`, and go on to [running the server](#run-the-server). `init` writes a T3 example, so
change `agentHost` there.

### Mixed projects

With `agentHost.kind: "t3"`, a project without `t3Project` never calls T3: its notes wait for an
MCP client, and `manual_publish` takes its `projectKey` alone (a `threadId` is refused with
`thread_binding_unavailable`). So one server can wake T3 for some projects and serve plain MCP
clients for others.

### Sign in to T3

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
wake-ups would stay held (the command exits 1 in that case).

The access you approve is also a **ceiling** on the threads Manual may write
to: T3 caps a client's writes at its approved runtime mode. Threads Manual
launches inherit it, so with **Supervised** (`approval-required`) they run
supervised and Manual can wake them. If you later switch such a thread to a
broader mode in T3 (e.g. **Full access**), T3 refuses Manual's message to it
before dispatching anything (`runtime_mode_escalation_denied`); Manual holds
the note as `host_permission_denied` without using up retries. Resume by
lowering the thread's mode again, or by running `pnpm cli t3-login` and
approving an access at least as broad as the thread's; held notes then go out
at the next pass. Approve **Full access** up front only if you want Manual to
reach threads you run in Full access.

The callback listens on `127.0.0.1` of the machine running Manual. If that is a
headless box (e.g. a VPS reached over SSH), forward the callback port printed by
`t3-login` before approving, from the computer with the browser:
`ssh -L <port>:127.0.0.1:<port> <host>` (and T3's own port too if T3 runs
there and is only on loopback). Do not expose either port publicly. The credential is
written atomically to `<dataDir>/t3-oauth.json` with mode 0600 (directory 0700),
bound to that exact endpoint URL; a file readable by others, or one for another
endpoint, is refused. T3 grants only the `authorization_code` grant, with no
refresh token: a sign-in lasts 30 days and expires there (if a server does issue
refresh tokens, Manual refreshes through the official MCP SDK).

Check the sign-in and T3's tools, list every T3 project id this sign-in can
see, and check the configured ones (read-only: starts and sends nothing; exits
1 and lists the problems otherwise):

```sh
pnpm cli t3-check
```

On first setup `init` writes a placeholder project, so `t3-check` reports it as
not found: copy an id from the "T3 projects visible to this sign-in" list into
that project's `t3Project`, then run `t3-check` again until it reports no
problems.

### Run the server

In a terminal (foreground; stop with Ctrl-C):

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

Do not use `tailscale serve reset` (it removes every Serve config, including 443) and do not use Funnel: Manual is meant for your tailnet only.

### Pair the Nomad

```sh
pnpm cli pair                     # one-time code, valid 10 minutes
```

In the plugin's **Settings**, enter the **Server HTTPS URL** and tap **Check HTTPS** before you create
the code. Then enter it in **Device code** and tap **Pair**. The plugin calls `POST /v1/pair` and stores
a device token. List or revoke credentials with `pnpm cli credentials` and
`pnpm cli revoke <id>`.

### Connect the agent

Create a token for each agent and add the MCP server to it: the agent that T3
runs, or any other MCP client with HTTP transport and custom headers (Claude
Code shown). Agents on the same machine can use the loopback URL:

```sh
pnpm cli agent-token claude       # shown once: copy the mnl_agt_… line
```

Keep the token out of your shell history: do not run the example command it prints with the token
filled in. In zsh, run this line on its own and paste the token (nothing is shown):

```sh
read -rs "MANUAL_TOKEN?Paste the token: "
```

Then, in the directory where you start Claude Code:

```sh
claude mcp add --scope local --transport http manual http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer $MANUAL_TOKEN"
unset MANUAL_TOKEN
```

Local scope applies to that directory only and stores the token in your own `~/.claude.json`. Never put
it in a chat, `.mcp.json` or a tracked settings file.

Install the skill where your agent loads skills (Claude Code shown):

```sh
pnpm cli install-skill ~/.claude/skills   # writes ~/.claude/skills/manual/SKILL.md
```

It never overwrites an existing `manual` skill that differs: it stops and
tells you to compare and merge by hand. The skill is plain Markdown with no
provider-specific instructions. It activates only on Manual's structured
wake-up block (`manual-wake: v1`, `manual-session: …`) or when the user
explicitly asks for Manual, never on a mere mention of the Nomad.

### Working without T3, over several rounds

Nothing wakes the client, so you do: "read my notes on Manual and answer there".

1. `manual_list` shows the sessions with unread notes; `manual_annotations {sessionId}` returns
   them with their images and marks them seen.
2. `manual_publish {sessionId, title, sections, resolves}` answers as a document (revision 1).
3. You write on that document and send it. The note joins the same session, with the section as
   you saw it.
4. Ask the client again: `manual_annotations`, then
   `manual_update {documentId, baseRevision, sections, resolves}` for the next revision.

The session lives in Manual, not in the client: any later conversation, or another client, can pick
it up. On the Nomad such a note shows **Delivered** once it waits for a client, and **Seen by agent**
once read. A plan review shows **Sent**, then **Read by agent**.
To start from the computer, call `manual_publish` with `projectKey` alone.

## VPS (Docker)

Manual can run on an always-on VPS in one container, described by
[alchemy.run.ts](../alchemy.run.ts) and typechecked with the rest of the code. It is built and run on
the VPS's own Docker; no registry, cloud account or T3 is involved.

| Part      | What the stack declares                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------- |
| Image     | `manual`, from the [Dockerfile](../Dockerfile): pinned Node 24, pnpm 12.23.0 with the frozen lockfile, DejaVu Sans Mono |
| Volume    | `manual-data`, mounted at `/data`: the SQLite database, images included. Protected from deletion                        |
| Network   | `manual`, a bridge network of its own                                                                                   |
| Container | `manual`: uid 1000, read-only root filesystem, no capabilities, config mounted read-only, health check                  |
| Port      | `127.0.0.1:8787` on the VPS, and nothing else                                                                           |

### First deploy

On the VPS, with a checkout, Node.js ≥ 24, pnpm and Docker:

```sh
pnpm install --frozen-lockfile
cp deploy/config.example.json deploy/config.json   # git-ignored
$EDITOR deploy/config.json                          # publicBaseUrl and projects
export ALCHEMY_TELEMETRY_DISABLED=1                 # optional: Alchemy sends usage data otherwise
pnpm exec alchemy plan --stage vps                  # shows what would change
pnpm exec alchemy deploy --stage vps
```

- `port` and `dataDir` must stay `8787` and `/data`, and `host` must stay loopback: the image fixes
  them, and the plan fails if they differ. The file holds no secret and must be readable by uid 1000
  (mode 0644). To keep it elsewhere, set `MANUAL_VPS_CONFIG` to its path.
- `plan` builds the image when the stack is already deployed, to see whether it changed.
- Alchemy uses the active Docker context, so check that `docker context show` is the local engine.
- Always use the same `--stage`.

Then expose it to your tailnet over HTTPS, as [above](#https-for-the-nomad-with-tailscale-serve-port-8443-only):

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:8787
```

Another reverse proxy works too if it runs on the VPS, terminates HTTPS on a private (VPN) address
and forwards to `127.0.0.1:8787`. Do not publish the container's port on another address, do not use
Funnel and do not open the port in the firewall: Docker's published ports bypass `ufw`.

The CLI runs inside the container:

```sh
docker exec manual node bin/manual.js pair
docker exec manual node bin/manual.js agent-token laptop   # prints the https URL for /mcp
docker exec manual node bin/manual.js credentials
docker logs manual
docker inspect --format '{{.State.Health.Status}}' manual
```

### Updates, data and backups

Pull, `pnpm install --frozen-lockfile` and deploy again. A new image or an edited `config.json`
replaces the container (a few seconds offline; the plugin's queue retries) and mounts the same
volume. Alchemy refuses any plan that would replace or delete `manual-data`, so `alchemy destroy`
stops without touching anything. Alchemy's state is in `.alchemy/`: keep it. Without it a deploy
refuses the existing volume rather than starting on an empty one; `--adopt` takes it back.

### Back up and restore

A backup holds every drawing and document: keep it private, and outside the checkout. Recent changes
can be in `manual.sqlite-wal`, next to the database, so never copy `manual.sqlite` alone, never copy
it while the server runs, and never write over a database in place. The commands below copy the whole
volume with the server stopped, and restore only into an empty volume. Run them in one shell on the
VPS. They use the image the container really runs, by id, because Alchemy names its tags.

Back up:

```sh
umask 077                                   # the copy is readable by you only
image=$(docker container inspect --format '{{.Image}}' manual)
backup=~/manual-backup-$(date +%Y%m%d-%H%M%S).tar
docker stop manual &&
  docker run --rm --network none --volume manual-data:/data:ro "$image" \
    tar --create --file - --directory /data . > "$backup" && echo "Saved $backup"
docker start manual
```

Check the copy before you rely on it, by restoring it into a volume of its own. It must print `ok`:

```sh
check_volume=$(docker volume create)
docker run --rm --interactive --network none --volume "$check_volume:/data" "$image" \
  tar --extract --file - --directory /data < "$backup" &&
  docker run --rm --network none --volume "$check_volume:/data" "$image" node -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync("/data/manual.sqlite", { readOnly: true });
    db.prepare("SELECT version FROM schema_version").get();
    console.log(db.prepare("PRAGMA integrity_check").get().integrity_check);'
docker volume rm "$check_volume"
```

Set `backup` to a copy that passed that check. **The `find … -delete` command deletes the current
data.** Back up and verify the current volume first, even if it is damaged. The extraction step
requires an empty volume. Docker starts the server only after the restore succeeds.

```sh
test -s "$backup" && docker stop manual &&
  docker run --rm --network none --volume manual-data:/data "$image" find /data -mindepth 1 -delete &&
  docker run --rm --interactive --network none --volume manual-data:/data "$image" \
  sh -c 'test -z "$(ls -A /data)" && tar --extract --file - --directory /data' < "$backup" &&
  docker start manual
```

To move to another VPS, deploy there first, then restore the same way. To move a Mac's data, stop its
server and make the same kind of file with SQLite's own backup, which folds the `-wal` file in and
leaves the T3 sign-in out; then copy it to the VPS over SSH, check it and restore it:

```sh
umask 077
copy=$(mktemp -d)
node -e '
  const { backup, DatabaseSync } = require("node:sqlite");
  const [from, to] = process.argv.slice(1);
  backup(new DatabaseSync(from, { readOnly: true }), to).then(() => console.log("Copied"));
' ~/.local/share/manual/manual.sqlite "$copy/manual.sqlite" &&
  COPYFILE_DISABLE=1 tar -cf ~/manual-backup-mac.tar -C "$copy" manual.sqlite
rm -r "$copy"
```

Paired devices and agent tokens move with the database; set the new address in the plugin.

### What never enters the image

`.dockerignore` is an allowlist of the runtime sources, `package.json` and the lockfile. Config,
databases, `t3-oauth.json`, `.env` files, git history and Alchemy state stay out of the build, and the
stack has no secret to store: tokens are created in the running container and kept hashed in the volume.

### Why the container may listen beyond loopback

A published port cannot reach a container's own loopback. The container therefore runs
`manual serve-container`, which listens on the container's interfaces, and which refuses to start
outside a container or with `--network host`. `manual serve` and `config.json` accept only loopback
addresses, on the Mac as before.

### Check the container locally

```sh
pnpm docker:build   # tag manual:smoke
pnpm docker:smoke
```

The smoke test needs a local Docker engine (Docker Desktop, Colima) and refuses a remote one. It
runs the image as the stack does, with throwaway names and a free loopback port: health, loopback
publishing, uid and read-only mounts, pairing, a note with its image, an MCP client's answer,
rendered text (glyph by glyph, accented letters and € included), a clean stop, then a second container on the same volume. It removes what it created
except the image, and never touches `manual` or `manual-data`. It does not run Alchemy. CI runs it on
Ubuntu for every pull request.

## How the T3 adapter works

Manual only needs to _wake_ a thread; images and documents travel over Manual's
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
  Read-only approval, a denied tool or a thread running above the approved
  access (`host_permission_denied`, see the ceiling above), and a T3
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
  meanwhile is closed without sending (`already_read`). Every new note is an
  explicit gesture: it waits while the thread works (`agent_busy`), is closed
  as `already_read` if the agent reads it meanwhile, and wakes the thread only
  once it is idle with notes still unread, so a turn that ended or was
  interrupted without reading its wake-up never strands the session.
- Uncertain outcomes (timeout, dropped connection or an error after the
  request went out, or a crash mid-call) are never retried blindly. Before
  anything else the wake-up is reconciled: under the same sign-in the same
  call is replayed (T3's receipt makes it safe); after a new sign-in Manual
  looks for evidence instead. Each message carries a `manual-delivery: <id>`
  line and, before a send, a snapshot of the thread's progress (latest run,
  counts, `updatedAt`). It is sent again **only with evidence it did not
  arrive**: the marker is absent from the whole thread (`t3_thread_read`,
  paged with `beforePosition`) and the thread is exactly as in the snapshot
  (send). Found → recorded as sent; otherwise it stops as
  `delivery_unconfirmed` (the notes stay unread; the next note wakes the agent
  again). A same-sign-in replay is made even if the agent already read the
  notes, so a lost launch reply still binds the thread T3's receipt names, and
  never toward another target: if the project mapping changed since the attempt
  it stops instead, and a replayed send first re-checks that the thread is
  still sendable in the configured project.
- A launch is never repeated on doubt. After a new sign-in only a thread of
  the project whose title carries the session id **and** whose messages carry
  that wake-up's `manual-delivery:` marker counts (only threads titled for the
  session are opened). No such thread (renamed, archived, or the launch never
  applied: Manual cannot tell which), a title without the marker, or several
  matches → `delivery_unconfirmed`, and the session launches nothing more: its
  later notes are stored and shown as `delivery_unconfirmed` on the device
  instead of risking a second thread. Ambiguous outcomes are also bounded:
  after 10 attempts (replays included) a wake-up stops as
  `delivery_unconfirmed`. A failed reconciliation (T3 down, sign-in rejected)
  is held with its reason (`host_auth_required`, `reconcile_pending`, …) and
  retried every `dispatch.intervalMs`. A call still unconfirmed after
  `3 × timeoutMs + 30 s` is treated as lost and reconciled the same way.
- Safe recovery of a blocked session (`manual recover`, run on the Manual
  machine while the server runs or not): find the thread in T3 (search
  archived threads too; its first message ends with
  `manual-session: <sessionId>`). If it exists:
  `pnpm cli recover <sessionId> --thread <threadId>` binds it after T3 confirms
  it is in the session's project, sendable, and carries one of the session's
  `manual-delivery:` markers (a title alone is refused); unarchive it first if
  needed. If you are sure there is none: `pnpm cli recover <sessionId>
  --relaunch` allows one new launch. Either way the kept notes go out at the
  next pass. `recover` refuses (409, nothing changed) a session whose launch
  is not blocked or that still has a wake-up pending, in flight or held. The notes can also be read at any time from any thread with
  `manual_annotations {sessionId}`.
- Manual polls T3 instead of subscribing to events: it only asks about
  deliveries that are due, and T3's MCP events keep their milestones in memory
  with leased subscriptions, so a restart on either side would need this same
  polling path anyway. One path, no second driver.
- The device only ever sees fixed reason codes (`needs_input`, `agent_busy`,
  `status_unknown`, `host_failed`, `host_timeout`, `host_auth_required`,
  `delivery_unconfirmed`, …); T3 error messages and other diagnostics stay in
  the server log.

### The outbox

The database is the queue. A note and its wake-up are stored in one transaction before the device
gets its 202, so a crash or a restart loses nothing. Each session has at most one wake-up open:

| State         | Meaning                                                                         | Next                                                   |
| ------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `pending`     | Waiting for its first call, or for a retry after a failure (with backoff)       | `dispatching`                                          |
| `dispatching` | A call to T3 may be under way; after a restart it is reconciled, not sent again | `sent`, `held`, `failed`                               |
| `held`        | Something must change first: the thread busy or asking, T3 unreachable, sign-in | Re-checked every `dispatch.intervalMs`, then `sent`    |
| `sent`        | T3 has it, the agent had already read the notes, or no host wakes the project   | Done; a later note opens a new wake-up                 |
| `failed`      | Gave up, see the reason                                                         | The note stays unread; `manual recover` after a launch |

Without a host a wake-up is `sent` at once, as the note only waits for a client. The exception is one
whose call may already have reached T3 before T3 was turned off: it stays `held` as
`reconcile_pending` and is settled when T3 is configured again, so switching back never opens a second
thread. Notes sent while T3 was off are not announced to it afterwards; read them with
`manual_annotations`, or send another note.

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
launch). With `agentHost: none`, or for a project without `t3Project`, `projectKey` alone creates an unbound session.

The tool names, arguments and results were checked against the official
sources at pingdotgg/t3code@`eb75b8a` (`apps/server/src/mcp/OrchestratorMcpService.ts`,
`ThreadManagementService.ts`, `apps/server/src/auth/McpOAuth.ts`,
`packages/contracts`). `t3-check` and every wake-up verify the live tool list
and input schemas before writing; tests run the real adapter against a local
simulated T3 MCP server (`test/fixtures/fakeT3Mcp.ts`, official MCP SDK, real
HTTP and OAuth) with synthetic data.

## MCP tools (agent side)

`POST /mcp` with `Authorization: Bearer mnl_agt_…` (Streamable HTTP, JSON
responses, stateless; `GET /mcp` returns 405). Protocol versions `2025-11-25`,
`2025-06-18` and `2025-03-26`; every request stands alone, with no
`Mcp-Session-Id`.

The endpoint is Manual's own on purpose. Effect's stateless HTTP transport
(`McpServer.layerHttpRequestScoped`) accepts only protocols it marks stateless,
and it marks every 2025 version stateful (`StatefulRuntimeDescriptor` in
`effect/ai/McpProtocol`). Moving to it would drop the clients that speak those
versions today, or add sessions that a restart loses.

| tool                 | purpose                                                                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manual_annotations` | pending, unresolved or all notes with their PNGs as MCP image content, position, page context, ink, and the targeted section (figure included) as the user saw it; marks unread ones seen                                            |
| `manual_publish`     | new document (revision 1) from sections `{id?, title, body, figure?}`, for a session (`sessionId`), in a project no host wakes (`projectKey` alone), or bound to the calling T3 thread (`threadId` + `projectKey`, verified with T3) |
| `manual_update`      | next revision from the full section list + `baseRevision`; section-level three-way merge (figures included), conflicts returned without writing; `resolves` marks notes done; reports notes that arrived meanwhile                   |
| `manual_list`        | host kind, allowlisted projects, sessions → documents → revisions, annotation status per section, editable source of any revision                                                                                                    |

### Typefaces

`manual_publish` takes an optional `typeface` for the whole document: `"mono"` (the default) or
`"serif"`, for long prose. It is stored with the document's source, so revisions, archives and
backups keep it, and an update that names another one is refused (`typeface_immutable`).

A serif page is set in [Source Serif 4](../src/render/fonts/source-serif-4/SOURCE.md), with a text
column beside a margin to write in. Code, and any character the serif lacks, is in DejaVu Sans Mono.
Both fonts are bundled and `render.fontFile` and `render.fontFamily` do not apply, so a local and a
hosted Manual break the lines in the same places. The measurements are in `src/render/serif.ts`. The
glyph widths in `src/render/serifMetrics.json` come from the fonts: run `pnpm fonts:widths` after
changing one.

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

## Code layout

| Module                                    | Role                                                                                                | Runs on       |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------- |
| `src/core/`                               | Store, outbox dispatcher, document merge, ids; the ports `SqlPort` and `ThreadWaker`/`ThreadBinder` | Any runtime\* |
| `src/protocol/`, `src/api/`               | Device protocol, and the HTTP handler over Web `Request`/`Response`                                 | Any runtime\* |
| `src/mcp/`                                | The MCP endpoint and its tools                                                                      | Any runtime\* |
| `src/render/`                             | Section layout and the `Rasterizer` port                                                            | Any runtime   |
| `src/render/resvg.ts`                     | The rasterizer over resvg's native binary and the machine's fonts                                   | Node          |
| `src/t3/`                                 | The T3 adapter of the host ports: OAuth sign-in, MCP client                                         | Node          |
| `src/app.ts`, `src/http.ts`, `src/db.ts`  | Node composition: `node:http`, `node:sqlite`                                                        | Node          |
| `src/cli.ts`, `src/config.ts`             | Commands and `config.json`, T3's settings included: the core gets only projects and the origin      | Node          |
| `src/container.ts`                        | The container's bind and its isolation check                                                        | Node          |
| `src/cloudflare/`                         | The SQL and image ports over a Durable Object and R2                                                | Worker        |
| `apps/cloud/`                             | Manual Cloud: gateway, spaces, renderer, operator commands and their stack                          | Worker        |
| `apps/connector/`                         | The [connector](CONNECTOR.md): wakes T3 for a Manual Cloud space, over outbound HTTPS               | Node          |
| `alchemy.run.ts`, `deploy/`, `Dockerfile` | The VPS stack, its example config and the image                                                     | VPS           |

\* No socket, file or native module. One Node built-in is left: `src/core/ids.ts` and
`src/core/document.ts` use `node:crypto` (random ids, SHA-256), so a Worker needs the `nodejs_compat`
flag. `test/cloudflare.test.ts` fails if another one, or a native module, gets in.

### Cloudflare

[Manual Cloud](CLOUD.md) (`apps/cloud`) runs the same handler, store and MCP endpoint in a Durable
Object. Three ports differ: SQL over the object's storage (`durableObjectSql.ts`), image bytes in R2
(`blobStore.ts`, `r2Blobs.ts`) where a local Manual keeps them in the row, and a rasterizer in
WebAssembly. T3's sign-in, projects and wake-ups stay on the machine of the [connector](CONNECTOR.md),
which runs the same dispatcher over a local copy of the space's queue.

## Upgrading an existing install

Nothing to migrate by hand: `config.json`, the database, paired devices,
agent tokens and the T3 sign-in keep working, and the device and MCP protocols are unchanged.
`t3Project` became optional; a project that has one behaves as before. Database migrations run when the
server or a CLI command opens the database, so [back it up](#back-up-and-restore) before you update.

## Develop

Managed with [Vite+](https://viteplus.dev) (`vp`) and pnpm 12 (`devEngines`), with dependencies at exact
versions from the catalog in `pnpm-workspace.yaml`. The root package is the server,
`apps/cloud` is Manual Cloud and `apps/connector` its connector; other `apps/*` and `packages/*` packages join the workspace and extend
`tsconfig.base.json`. The plugin (`plugin/`) stays a
separate pnpm project with its own lockfile.

```sh
pnpm install          # also installs the git hooks (vp config)
pnpm --dir plugin install --frozen-lockfile  # React Native types for lint and plugin checks
pnpm ready            # format check, lint ratchet, tsrs type check, tests, knip
pnpm docker:build && pnpm docker:smoke  # the container, on a local Docker engine
pnpm plugin:check     # plugin typecheck, native build (JDK 21), tests, .snplg package and verify
```

| Command            | What it does                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------- |
| `pnpm typecheck`   | `effect-tsgo tsrs --noEmit`: tsrs with the Effect language service (`tsconfig.effect.json`).  |
| `pnpm lint`        | The lint ratchet (`tools/lint-ratchet`): the full config on new code, existing debt reported. |
| `pnpm lint:strict` | The full config on every file, no comparison: the whole debt.                                 |
| `pnpm integrity`   | Fails a change that weakens its own checks (disables, skipped tests, lowered rules).          |
| `pnpm knip`        | Unused files, exports and dependencies.                                                       |
| `vp fmt`           | Format (oxfmt). `skills/manual/SKILL.md` is excluded: it is installed byte for byte.          |

Lint is [Oxlint](https://oxc.rs) through `effect-tsgo --tsrs-lint`, type-aware on tsrs, with the
[anti-slop](https://github.com/K-Mistele/anti-slop) rules vendored in `tools/oxlint/anti-slop` (see its
`UPSTREAM.md`; no rule calls the network). The Effect rule families cover the server, its tests and
scripts, and every `apps/*` and `packages/*`; the plugin and `tools/` get every other rule.

### The lint ratchet

Existing code still breaks many rules (see `pnpm lint:strict`), so `pnpm lint` compares instead of
failing on all of it. It lints the change and each reference commit with the change's own config, maps
every error through `git diff`, and fails on any error that a reference does not have, identical, on the
same unchanged line. New files, new or changed lines and rules that are clean today get the full config;
there is no baseline file and no disable comment.

At bootstrap (`7f8673c`, Node 24.24 with both installs), strict lint reported 2,064 errors and 309 warnings.
Of those errors, 1,830 were in the server, scripts and tests and 234 in the plugin. These counts describe
the initial measurement. The gate compares individual diagnostics and accepts no new errors.

- Reference: the merge base with the target branch (`LINT_RATCHET_TARGET`, `BASE` in CI, else
  `origin/HEAD`, `origin/main`, `main`) once it has `oxlint.config.ts`. Until then (bootstrap), the first
  commit after that merge base that adds it. With neither it exits 2; it never compares HEAD with itself
  unless HEAD is that bootstrap commit, and says so.
- Also, every error must be in the previous push (`LINT_RATCHET_PREVIOUS` in CI, the branch's push or
  upstream ref locally) when the branch tip descends from it on the same merge base, and in HEAD for the pre-commit
  hook (`--staged`, which lints the index, not the working tree). So a fixed line cannot regress.
- Fails closed (exit 2) when git or the lint fails, prints no report, exceeds `LINT_RATCHET_TIMEOUT_MS`
  (default 5 minutes; the whole process group is killed) or history is missing (shallow clones).
- `pnpm integrity` uses the same reference.

Hooks (`.vite-hooks`): pre-commit formats staged files and then checks the index; pre-push runs
the ratchet and integrity.

## Tests

```sh
pnpm typecheck
pnpm test
```

All tests use synthetic data in temporary directories and a local simulated
T3 MCP server on 127.0.0.1 (OAuth sign-in included); no real T3, account,
network service or device is touched. `pnpm test` never runs Docker or Alchemy's
CLI; the container has its own [smoke test](#check-the-container-locally). `pnpm ready` also runs
Manual Cloud's and the connector's tests, which start the cloud's stack in `workerd` on loopback
([docs/CLOUD.md](CLOUD.md#develop)).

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
- `test/reconcile.test.ts` — against the simulated T3: a thread raised above a
  Supervised approval (held, resumed by a Full access sign-in), a lost launch
  reply read by the agent before reconciliation (replayed and bound, no second
  thread), renamed or forged-title launches after a new sign-in (blocked, then
  `manual recover`), replays refused after a project-mapping change or a
  thread move, reconciliation held on a rejected sign-in, the 10-attempt bound.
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
  arriving mid-call, held wake-ups closed when already read, a turn that ended
  without reading recovered by the next gesture, fail-closed status,
  evidence-based resend after ambiguous outcomes, `start` matches by title and
  marker (copies and forks never bound).
- `test/generic-mcp.test.ts` — the official MCP SDK client, no T3: read a note's
  image, publish, get a note on the document, revise, stale revision refused;
  with host `none`, and for a project without `t3Project` on a T3 server.
- `test/host-switch.test.ts` — a launch whose reply was lost, T3 turned off and
  on again: held meanwhile, then reconciled with no second thread.
- `test/dispatcher.test.ts` — the dispatcher on a test clock: backing off on later
  passes until the host is back, and coalesced requests.
- `test/cloudflare.test.ts` — the portable handler, store and MCP endpoint over
  Durable-Object-shaped storage, with another rasterizer than resvg and no other Node built-in than
  `node:crypto`; the R2-shaped blob store.
- `test/r2Blobs.test.ts` — images in R2 with rows in SQLite when R2 fails: short blips, outages, lost
  page images, refused notes, orphans, lost renders, and answers split by size.
- `apps/cloud/test/` — Manual Cloud on `workerd`: two rounds with the official MCP client and a restart,
  spaces and roles kept apart, 10 MiB images, retries, the operator's commands, drawing in bands, events for a subscribed MCP client.
- `apps/connector/test/` — real spaces and gateway, the connector and a T3 with OAuth: 101 sessions after days
  off, every answer lost in turn, kills and restarts, copies and old backups, recovery on a new machine,
  changed destinations, another T3 with the same ids, reports that come late, projects that left, failed links,
  isolation and leaks, the real command line, and one round on `workerd`.
- `test/mcp-events.test.ts` — MCP events with the official SDK: negotiation, catching up after a disconnection
  and a restart, paging, and who may not have them.
- `test/http.test.ts` — request bodies over real sockets: 413 chunked or declared, bodies refused
  unread, a client that leaves, and backpressure.
- `test/db.test.ts` — a database that cannot be set up or migrated is closed.
- `test/container.test.ts` — the container's bind and refusals, and the VPS stack
  as declared: loopback port, confinement, protected volume, config checks.
- `test/t3-adapter.test.ts`, `test/document.test.ts`, `test/cli.test.ts` —
  OAuth sign-in (PKCE, state/CSRF, issuer, loopback callback, timeout, file
  modes, endpoint binding, expiry, refresh), tool contract and scope checks,
  paging, receipts per sign-in, error classes (T3's JSON-text failures,
  pre-dispatch codes, mode-ceiling refusals, dropped keep-alive sockets, a
  hung session DELETE); Markdown subset, ids, merge rules (including merges
  that would leave no section or too many), figure validation and render
  budgets; `install-skill` never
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
  [plugin/README.md](../plugin/README.md)).

CI (`.github/workflows/ci.yml`) runs `pnpm ready` and `pnpm integrity` on Ubuntu (the ratchet's debt goes
to the step summary, and `pnpm lint:strict` runs as a non-blocking report), the container's build and
[smoke test](#check-the-container-locally) on Ubuntu, the server type check and tests on macOS, and the plugin typecheck/tests/packaging on Ubuntu and macOS.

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
  thread titles plus marker, at most 50 pages each). Without evidence a
  follow-up stops as `delivery_unconfirmed` and the next note wakes the agent;
  an unconfirmed launch blocks the session's launches until `manual recover`.
- Manual can only wake threads running at or below the access it was
  approved with (see the ceiling under Setup).
- Notes wait while the thread runs or needs input; Manual cannot answer for
  you. A question raised between the check and the send no longer gets the
  note as its answer: the note is queued behind it.
- Uploads are PNG only (10 MB per image, 24 MB per request). Images live in
  SQLite and are never garbage-collected.
- Rendering defaults to monospace with a small Markdown subset (no tables or links).
  The first render of a section takes about a second with system fonts and is
  cached forever afterwards.
- The server has no TLS of its own; HTTPS comes from Tailscale Serve or your
  private proxy.
- Without T3 nothing wakes an agent: ask your MCP client to read Manual.
- The container is meant for `agentHost: none`. `t3-login` waits on the
  container's own loopback, which a browser cannot reach, and T3's plain HTTP
  address is loopback too. For wake-ups, run Manual from a checkout next to T3.
- One server per database: two containers must not share the volume.
- Run from a checkout (`pnpm start`) or in the container; it is not packaged for
  npm, and there is no service/daemon setup for the Mac on purpose.

</details>
