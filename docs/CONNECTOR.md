# The connector: Manual Cloud wakes T3

[Manual Cloud](CLOUD.md) keeps the notes; the connector (`apps/connector`) wakes T3 threads for them. It
runs next to T3 Code, on a Mac or a VPS, and only makes outbound HTTPS requests. Nothing on that machine
listens for the cloud, and T3 gets no public address.

```
Manual Cloud space ◀──HTTPS── connector ──MCP, OAuth──▶ T3 Code
  notes, queue                 mapping, thread ids,        the thread
       ▲                       T3 sign-in (local files)        │
       └───────────────── /mcp, agent token ───────────────────┘
```

The connector only wakes. The woken thread reads the notes and publishes by itself, through the space's
`/mcp` with its own agent token. While the machine is off, notes wait in the space; when it is back, every
one of them is found.

## What stays where

| In the space                              | Only on the connector's machine           |
| ----------------------------------------- | ----------------------------------------- |
| Notes, images, documents, the queue       | Which T3 project a Manual project wakes   |
| How each wake-up ended, as a fixed code   | Thread ids, T3's answers and error texts  |
| Whether a session has a thread, not which | The T3 sign-in (`t3-oauth.json`, 0600)    |
| A digest of the connector token           | The connector token (`cloud-token`, 0600) |

The connector token (`mnl_con_….7K2M9Q`) opens `/v1/connector/*` of its space: ids, unread counts and
outcomes. It opens no note, image, document, device, MCP or operator route, and no other token opens
those.

## Set up

You need the space's operator ([CLOUD.md](CLOUD.md#invite-a-person-recommended-or-manage-spaces-manually)), Node 24, this repository
(`pnpm install --frozen-lockfile`), and T3 Code with its MCP server on (Settings → Sharing & access).

1. Write `~/.config/manual/connector.json`. If you do not know the T3 project's id yet, put any text: step
   2 prints the ids.

   ```json
   {
     "cloud": { "url": "https://….workers.dev" },
     "projects": [{ "key": "locus", "label": "Locus", "t3Project": "…" }],
     "agentHost": { "kind": "t3", "url": "http://localhost:3773/mcp" }
   }
   ```

   `key` is the space's project key. `agentHost.url` is T3's MCP URL: `https://`, or `http://` on this
   machine only. Optional: `agentHost.timeoutMs`, `dataDir` (default `~/.local/share/manual-connector`) and
   `dispatch.intervalMs` (default 15000, at least 1000).

2. Sign in to T3, from `apps/connector`. Approve **Supervised** or higher:

   ```sh
   cd apps/connector
   pnpm connector login
   ```

   On a VPS, the browser is on another computer: forward the callback with the `ssh -L` line the command
   prints, then open the URL.

3. Have the operator issue the space's connector token, and link this machine:

   ```sh
   pnpm operator connector-token 7K2M9Q mac      # in apps/cloud; shown once

   read -rs MANUAL_CONNECTOR_TOKEN && export MANUAL_CONNECTOR_TOKEN   # in apps/connector
   pnpm connector link
   unset MANUAL_CONNECTOR_TOKEN
   ```

   `link` changes nothing until the space accepts the token and has the configured projects: after a failure
   the directory is as it was, with the token that worked, if any. Run it again once fixed, also when the space
   did not answer.

4. Check, then run:

   ```sh
   pnpm connector check     # the space, the sign-in, the projects; wakes nothing
   pnpm connector run
   ```

5. Give the agent in that T3 project the space's `/mcp` and an agent token
   ([CLOUD.md](CLOUD.md#invite-a-person-recommended-or-manage-spaces-manually)), and the `manual` skill, as for
   [any other Manual](OVERVIEW.md#connect-the-agent). Without them a woken thread can not read the note.

### Keep it running

`run` stays in the foreground. It waits by itself for a network or a T3 that is off, and ends with an error
only when a person has to act. Use absolute paths; `which node` gives the first one.

macOS, `~/Library/LaunchAgents/manual.connector.plist`, then
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/manual.connector.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>manual.connector</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>/Users/you/manual/apps/connector/src/main.ts</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardErrorPath</key><string>/Users/you/Library/Logs/manual-connector.log</string>
  <key>StandardOutPath</key><string>/Users/you/Library/Logs/manual-connector.log</string>
</dict></plist>
```

Linux, `~/.config/systemd/user/manual-connector.service`, then `loginctl enable-linger` and
`systemctl --user enable --now manual-connector`:

```ini
[Unit]
Description=Manual connector

[Service]
ExecStart=/usr/bin/node /home/you/manual/apps/connector/src/main.ts run
Restart=always
RestartSec=60

[Install]
WantedBy=default.target
```

These two files are examples: the tests run `connector run` itself, killed and restarted, not a service
manager.

## How it behaves

- A session's first note starts a thread in the mapped T3 project. Its later notes wake the same thread,
  always with T3's `queue` mode: the connector never steers a turn and never answers a question or an
  approval.
- While that thread is busy, waits for an answer or is in a state the connector does not know, the wake-up
  is held, and the tablet says why. It goes out once the thread is idle, for all the notes made meanwhile.
- An archived or read-only thread, or one moved to another T3 project, is not woken, and no other one is
  started for that session.
- Notes an agent already read wake nobody. One that arrives while the connector reports that gets a wake-up of
  its own.
- A note of a project this machine does not map stays `queued`, for any MCP client that reads Manual.
- The tablet learns of a change within one interval (15 s).

### Why nothing is woken twice

1. The space's queue is read whole at every round, in pages, and reading changes nothing. A wake-up leaves
   it only when its end was reported, so a lost report is sent again. The connector acts only on what this
   round's queue confirmed, whatever it remembers.
2. Before each write to T3 the connector asks the space, which records it first. No answer, no write. The space
   refuses a wake-up that ended, and a session whose thread is in doubt.
3. Each write carries its own request id. If T3's answer is lost, the connector repeats it under the same
   sign-in, where T3 recognizes it, or looks for the wake-up's marker in the thread. If neither proves
   what happened, it stops with `delivery_unconfirmed` and waits for you.

### One connector per space

- A space has one active connector token, and the first machine that links with it keeps it.
- Every start of the connector replaces a secret it shares with the space. So a copy of its directory, or an
  old backup, is recognized and refused: it could start threads that already exist.
- The directory remembers its cloud, space, T3 address and project mapping. If the configuration changes one of
  them, the connector stops before it sends anything. Only the mapping can be changed, with `rebind`.
- `run`, `link`, `recover` and `rebind` exclude each other on the same directory.
- `run` ends when the space refuses the connector itself: a revoked token, or a copy that took over.

## When something is wrong

`pnpm connector status` works offline and lists what waits. For a note, the tablet shows the same code.

| What you see                                        | What to do                                                                                                                   |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `host_auth_required`                                | `pnpm connector login`. Held wake-ups go out by themselves. (T3's log text says `manual t3-login`: here it is this command.) |
| `host_permission_denied`                            | The thread runs above what you approved: sign in again with more access, or lower its mode in T3.                            |
| `host_unavailable`                                  | T3 or the space can not be reached. Nothing to do once they are back.                                                        |
| `needs_input`                                       | Answer in T3.                                                                                                                |
| `thread_not_sendable`                               | Unarchive the thread or move it back, then write another note: it gets them all.                                             |
| `delivery_unconfirmed`                              | [Recover the session](#recover-a-session).                                                                                   |
| `project_not_configured`                            | [The project left the configuration](#change-a-project).                                                                     |
| "The configuration changed where threads are woken" | Undo the change, or [accept it](#change-a-project).                                                                          |
| "This data directory wakes T3 at …"                 | Undo the change, or [hand over to a new installation](#change-t3).                                                           |
| "Another connector runs on this data directory"     | Stop the service first, then repeat the command.                                                                             |
| "a copy or an old backup"                           | [Start over on this machine](#replace-or-move-the-connector).                                                                |
| "Another installation holds this connector"         | The token is already used elsewhere: [replace it](#replace-or-move-the-connector).                                           |
| "A valid connector token is required"               | It was revoked: issue another one and `link` again.                                                                          |

### Recover a session

The connector does not know whether the session has a thread. In T3, search for the session's id (`ses_…`),
archived threads included: the title ends with it.

Stop the connector first, and start it again at the end. If a service keeps it running, stop the service, or it
comes back by itself: `launchctl bootout gui/$(id -u)/manual.connector` (then `bootstrap`, as above), or
`systemctl --user stop manual-connector` (then `start`). `recover` is refused while the connector runs: it
could be starting the very thread you are deciding about.

```sh
pnpm connector status                                  # the ids that need `recover`
pnpm connector recover ses_… --thread <thread id>      # it exists: bind it
pnpm connector recover ses_… --relaunch                # it does not: allow a new one
```

`--thread` checks that the thread is in the mapped project and carries one of the session's wake-ups, and
binds nothing otherwise. Unread notes then go out once the connector runs. If the command fails because the
space did not answer, run it again.

### Change a project

Edit the configuration, then stop the connector and accept the change:

```sh
pnpm connector rebind     # prints what changed
```

- A new project needs no `rebind`.
- Project mapped to another T3 project: threads that already exist stay where they are. Their sessions get
  `thread_not_sendable`, and new pages start threads in the new place.
- Project removed: the wake-ups this machine held end as `project_not_configured`, and nothing more is sent for
  them. Later notes stay `queued` until an MCP client reads them. If a launch was in doubt, its session stays
  blocked: to wake it again, map the project again and [recover](#recover-a-session) it.

Another cloud or another space needs another `dataDir`.

### Change T3

A directory wakes one T3, at the address it was linked with, for good: `run` and `rebind` refuse another. Thread
ids, request ids and wake-ups in doubt belong to that T3, and in another one the same id can be somebody else's
thread. To go to another T3, also the same one at a new address, or one installed anew at the old address, hand
over:

1. Stop the connector. If you can, wait until `pnpm connector status` says that nothing waits.
2. Revoke its token and issue another one ([commands](#replace-or-move-the-connector)). From here on the old
   installation can write nothing.
3. Write the configuration with the new T3 and **another `dataDir`**, then `login`, `link`, `check` and `run`.

New pages start threads in the new T3. A session the old installation may have started shows
`delivery_unconfirmed` at its next note. [Recover](#recover-a-session) it: `--thread` if its thread is in the
configured T3, `--relaunch` if it is not, to start a new one there. The old T3's thread stays where it is, and
nobody wakes it any more.

### Replace or move the connector

To renew a token on the same machine, with the same T3: `revoke`, `connector-token`, and `link` again. Sessions
keep their threads.

To move with everything it knows, stop the connector, **move** (do not copy) its `dataDir` and
configuration, and start it there. This works only if T3's address in the configuration stays the same;
otherwise [change T3](#change-t3).

If the old directory is lost, or was superseded by a copy, start over:

```sh
pnpm operator credentials 7K2M9Q                # in apps/cloud: the connector's id
pnpm operator revoke 7K2M9Q con_…
pnpm operator connector-token 7K2M9Q vps
```

Then set up with an empty `dataDir`. New pages work at once. Sessions the old connector may have started show
`delivery_unconfirmed` at their next note, until you [recover](#recover-a-session) each one.

Do not restore `dataDir` from a backup: the space refuses it, for the reason above.

## Limits

- Tested with a simulated T3 that asks for OAuth, and with the Worker in `workerd` on loopback. It has run neither
  against a deployed Cloudflare Worker nor with a real T3 Code.
- A session that an MCP client started by publishing a document has no T3 thread the connector knows: its
  first note starts a new one.
- Whoever controls the space can choose which session's thread is woken and how often, and what the notes say. It can
  not choose the message, the project or a thread outside the mapping.
- T3 sign-ins last 30 days and are not renewed: `login` again when `host_auth_required` appears.
- The connector recognizes a T3 by its address. It can not tell that another T3 was installed at the same one:
  [change T3](#change-t3) then too.
- There is no alert when the connector is off. The notes show `queued` on the tablet.

## Develop

```sh
pnpm --filter @manual/connector test        # real spaces, HTTP and processes; one test uses workerd
```
