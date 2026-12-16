# Manual setup, step by step

[Prefer the short guide?](NOMAD.md)

Use your pen to change “Remind me in 3 days” to “Remind me in 5 days”.
Your agent will return a second version of the same document. The original page keeps your handwriting.

This guide uses a Mac, a Supernote Nomad and Claude Code as an example MCP client.
Once you install the plugin, you can send pages directly to the Mac without syncing a cloud folder.

```text
Nomad plugin  ── private HTTPS ──▶  Manual on your Mac  ◀── MCP ──  Your agent
```

By default, you ask the agent to read the page after you tap **Send**.
[Optional T3 integration](#optional-wake-an-agent-with-t3) can wake a thread automatically.

> **Hardware testing is still pending.** Start with a test notebook. The server and plugin have
> automated tests, but installation, Tailscale connectivity and pen capture still need a
> [check on a physical Nomad](../plugin/README.md#on-device-hardware-verification-checklist).

1. [Get ready](#1-get-ready)
2. [Start Manual](#2-start-manual)
3. [Build and install the plugin](#3-build-and-install-the-plugin)
4. [Connect the Nomad privately](#4-connect-the-nomad-privately)
5. [Pair](#5-pair)
6. [Connect your agent](#6-connect-your-agent)
7. [Try it: Pen test](#7-try-it-pen-test)

Then: [everyday use](#everyday-use), [troubleshooting](#troubleshooting), [stopping](#stop-or-remove),
[T3](#optional-wake-an-agent-with-t3).

## 1. Get ready

**On the Nomad**, check that **Settings > Apps > Plugins** is available. If it is missing, check for a firmware update
([changelog](https://support.supernote.com/changelog-for-manta-and-nomad)).

**On the Mac:**

| Tool                                                            | Check                          | Needed for       |
| --------------------------------------------------------------- | ------------------------------ | ---------------- |
| Git (`xcode-select --install`)                                  | `git --version`                | Getting the code |
| [Node.js 24](https://nodejs.org/en/download)                    | `node --version`               | Server and build |
| pnpm 12.23.0 (`npm install --global pnpm@12.23.0`)              | `pnpm --version`               | Server and build |
| [JDK 21](https://adoptium.net/temurin/releases/?version=21)     | `/usr/libexec/java_home -v 21` | Plugin build     |
| `zip` and `unzip` (included in macOS)                           | `zip -v`                       | Plugin build     |
| [Tailscale](https://tailscale.com/download/mac), signed in      | `tailscale version`            | Private HTTPS    |
| [Claude Code](https://code.claude.com/docs/en/setup), signed in | `claude --version`             | The agent        |

If the Tailscale app is installed but `tailscale` is not found, run this in each terminal that needs it:

```sh
alias tailscale="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
```

Get the code:

```sh
git clone https://github.com/LeonardoTrapani/manual.git ~/manual
cd ~/manual
# Use the preview branch until the guide ships on main.
test -f docs/SETUP.md || git switch docs/english-nomad-guide
pnpm install --frozen-lockfile
```

Run every `pnpm` command below from `~/manual`. Where the plugin says `manual pair`, type
`pnpm cli pair`.

## 2. Start Manual

Create the config file, then open it:

```sh
pnpm cli init
nano ~/.config/manual/config.json
```

For a fresh install, replace the generated example with the JSON below. If you already use Manual,
keep your settings and add the `demo` entry to your existing `projects` array. Leave `t3Project`
unset on that entry so the first test waits for you to ask the agent to read your notes.

```json
{
  "projects": [{ "key": "demo", "label": "Demo" }],
  "agentHost": { "kind": "none" }
}
```

Save with Ctrl-O, Return, then Ctrl-X. A project is only a name to file notes under: Manual never
sends a folder path to the tablet.

Start the server and leave this terminal open:

```sh
pnpm start
```

In a **second terminal**, check it:

```sh
curl http://127.0.0.1:8787/v1/health
```

You should see `{"ok":true,"name":"manual",…}`. The server listens only on your Mac, so nothing else
can reach it yet.

## 3. Build and install the plugin

If you already have a trusted `Manual.snplg`, skip the build. Plugins from outside Supernote's
InkHub are not reviewed by Supernote, so do not install one from an unknown source.

```sh
cd ~/manual
export JAVA_HOME="$(/usr/libexec/java_home -v 21)"
pnpm --dir plugin install --frozen-lockfile
pnpm --dir plugin run package
pnpm --dir plugin run verify:package
```

The first build downloads its Android build files; you do not need the Android SDK. The result is
`plugin/build/outputs/Manual.snplg`.

Install it ([Supernote's guide](https://support.supernote.com/en_US/how-to-install-and-manage-plugins)):

1. Copy `Manual.snplg` into the Nomad's **MyStyle** folder, by USB or your usual Supernote sync.
2. On the Nomad, go to **Settings > Apps > Plugins** and tap **Select Plugin Package**.
3. Select `Manual.snplg`, then tap **Install**.
4. In the plugin list, make sure **Manual** is enabled.
5. Open a notebook, tap **Plugins** on the toolbar, then **Manual**.

The Plugins menu now has two entries: **Manual** opens the panel, and **Send** sends the current page.
The panel has four tabs: **Sheet**, **Plans**, **Outbox** and **Settings**.

Manual asks for permissions when it first needs them:

| Permission         | Why                                                               |
| ------------------ | ----------------------------------------------------------------- |
| Network (INTERNET) | Talk to your server                                               |
| FILE:READ          | Read the page you send                                            |
| FILE:WRITE         | Save the note before sending, and create new notes in Note/Manual |

Manual opens each published revision in a dedicated note. Keep the notes and templates if you want to revisit earlier revisions.

## 4. Connect the Nomad privately

The Nomad must reach your Mac over HTTPS. Tailscale does that without opening anything to the internet.

### On the Mac

First look at what Tailscale already serves:

```sh
tailscale serve status
```

If `:8443` is already listed, pick another free port, such as 10443, and use it instead of 8443 from
here on. Leave existing entries alone, including port 443. Then:

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:8787
tailscale serve status
```

If Tailscale prints a link to enable HTTPS, open it, approve, and run the command again. HTTPS
certificates are logged publicly, so your machine and tailnet names become visible; your data does not.

The status shows your address, like `https://<machine>.<tailnet>.ts.net:8443`. Check it, using your own
address:

```sh
curl "https://<machine>.<tailnet>.ts.net:8443/v1/health"
```

> Do not use `tailscale serve reset`: it removes every entry, not just this one. Do not use Tailscale
> Funnel: it would put Manual on the public internet.

### On the Nomad

Skip this if Tailscale already runs on the Nomad. The APK needs Android 8 or later. This route has
not been checked on a Nomad by this project.

1. On the Mac, download the **universal APK** from
   [Tailscale's package page](https://pkgs.tailscale.com/stable/#android), and install
   [Android Platform Tools](https://developer.android.com/tools/releases/platform-tools) for
   [`adb`](https://developer.android.com/tools/adb).
2. On the Nomad, turn on **Settings > Security & Privacy > Sideloading**.
3. Connect the Nomad by USB. When it asks to allow USB debugging, check that it is your Mac and accept.
4. Run `adb devices`. The Nomad must be listed as `device`. If it says `unauthorized`, accept the
   prompt on the Nomad and try again.
5. Rename the downloaded file to `Tailscale.apk` in Downloads. With only the Nomad connected, run

   ```sh
   adb -d install "$HOME/Downloads/Tailscale.apk"
   ```

6. Open Tailscale on the Nomad, sign in to the **same tailnet** as the Mac and accept the VPN request
   ([Tailscale's guide](https://tailscale.com/docs/install/android)).
7. Turn **Sideloading** off again.

This APK does not update itself: repeat the install for new versions. Android runs one VPN at a time,
so Tailscale replaces any other.

### Check from the Nomad

Do this **before** creating a pairing code, which lasts only 10 minutes.

1. In the plugin, open **Settings**.
2. In **Server HTTPS URL**, enter your address: `https://`, the name and `:8443`, with nothing after it.
3. Tap **Check HTTPS** and allow network access.

Continue once you see **Manual server reachable over HTTPS.** If not, see
[troubleshooting](#troubleshooting).

## 5. Pair

On the Mac:

```sh
pnpm cli pair
```

On the Nomad, still in **Settings**, type the code in **Device code** and tap **Pair**. The code works
once. The panel shows **Paired with** your address.

## 6. Connect your agent

The commands below use Claude Code and the default macOS shell, zsh. For another MCP client, configure an HTTP server at `http://127.0.0.1:8787/mcp` with the same bearer header. Choose a client that can show images to the model.

**Create a token:**

```sh
pnpm cli agent-token claude-code
```

It is shown once. Copy only the line that starts with `mnl_agt_`. Do **not** run the example command
printed below it: that would save the token in your shell history.

**Make a folder for the test.** The connection will work only for Claude Code started here:

```sh
mkdir -p ~/manual-demo
cd ~/manual-demo
```

**Read the token without showing it.** Run this line on its own, paste the token and press Return.
Nothing appears as you paste:

```sh
read -rs "MANUAL_TOKEN?Paste the token: "
```

**Add the server, then forget the token:**

```sh
claude mcp add --scope local --transport http manual http://127.0.0.1:8787/mcp --header "Authorization: Bearer $MANUAL_TOKEN"
unset MANUAL_TOKEN
```

Then close or clear the terminal that printed the token.
[Local scope](https://code.claude.com/docs/en/mcp) keeps the token in your own `~/.claude.json`, in plain
text, not in a project file. Never paste it into a chat, a `.mcp.json` or any settings file tracked by Git.

**Install the skill** that teaches the agent how to use Manual:

```sh
cd ~/manual
pnpm cli install-skill ~/.claude/skills
```

**Test it:**

```sh
cd ~/manual-demo
claude
```

```text
Use Manual: call manual_list and tell me which projects you see. Change nothing.
```

The answer should name **Demo**. Allow the tool when Claude Code asks.

## 7. Try it: Pen test

Manual starts empty, so publish a page first. The text is only a sample: it sets no real reminder.

**1. Publish.** Ask Claude Code:

```text
Use Manual to publish a new document in the Demo project. Title: "Pen test". One section, titled
"Reminder", with exactly this text: "Remind me in 3 days." Only publish the document; do not create
a reminder.
```

**2. Open it.** On the Nomad, go to **Plugins > Manual > Plans** and tap **Refresh**. Tap **Pen test**,
then **Open & annotate**. Manual creates a new note with the page on it and opens it.

**3. Write.** Cross out the **3** and write **5** above it.

**4. Send once.** Tap **Plugins > Send**. Or open **Plugins > Manual** and, on **Sheet**, tap
**Send page**. Wait for **Drawing sent. Waiting for agent…**

Nothing is sent while you write. The agent does not start by itself either: without T3, **Delivered**
means the note is ready for an agent to read.

**5. Ask for the revision.** In Claude Code:

```text
Use Manual to read my unread notes, including the images and the full-page images. Apply what I wrote
to the same document as a new revision. Do not create a new document.
```

**6. Check.** On the Nomad, open **Manual > Plans**, tap **Refresh**, then **Pen test**. It now shows
**v2**, and the text should read "Remind me in 5 days." Tap **Open & annotate** to open v2 as its own note.

Version 1 stays as it was, with your ink: open it from **Recent notes** on **Sheet**, or in the
`Note/Manual` folder. If v2 is wrong, write on v2 and send again.

That is the whole loop.

## Everyday use

- **Whole page or part of it.** **Send** sends the full page. To point at one thing, select it with the
  **Lasso** and tap **Send** on the lasso toolbar: the agent gets the selection, plus the full page for
  context.
- **Start from a blank page.** Draw, tap **Send** and choose a project. On your own notebooks Manual
  asks where the page should go each time, because pages can move.
- **PDFs and other documents.** If Manual cannot read the ink safely, it asks you to use the Lasso.
- **Offline.** Unsent pages wait in **Outbox** and are retried while the plugin is open. Tap
  **Retry now** to send them at once. Do not send the page again: that makes a second note.
- **Status.** **Outbox** lists what you sent: **Delivered**, **Seen by agent**, then **Resolved in v2**.
- **Handwriting only edits documents.** The skill tells the agent not to run commands or change project
  files because of a drawing. Ask for those in typed text.
- **Keep the Mac awake** with `pnpm start` running. After a restart, start it again; the Tailscale
  entry stays.

## Troubleshooting

| What you see                                   | What to do                                                                                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `Invalid config` or a JSON error               | Compare your config with the [example](#2-start-manual). Remove comments and trailing commas.                                               |
| `EADDRINUSE` on start                          | Port 8787 is taken, perhaps by another Manual. `lsof -nP -iTCP:8787 -sTCP:LISTEN` shows which program. Stop it only if you know what it is. |
| Build cannot find Java                         | Run the `export JAVA_HOME` line from [step 3](#3-build-and-install-the-plugin) again in the same terminal.                                  |
| Plugin missing from the list                   | Check the Nomad's version and that `Manual.snplg` is directly in **MyStyle**.                                                               |
| **Native module … is not loaded**              | Build again, run `verify:package`, then uninstall and reinstall the plugin.                                                                 |
| HTTPS fails on the Nomad                       | Connect the Nomad to the same tailnet as your Mac. Check that the Mac is awake and the address has `https://` and `:8443`.                  |
| Worked before, fails after sleep               | Wake Wi-Fi and reopen Tailscale on the Nomad, then tap **Check HTTPS**.                                                                     |
| Tailscale does not install or sign in          | This step is unverified on the Nomad. Use another private network route you trust. Do not switch to Funnel or open a port on your router.   |
| Pairing code refused                           | It expired or was used. Run `pnpm cli pair` again. After 10 failed tries, wait 10 minutes and create a new code.                            |
| **Permission** messages                        | In the plugin, **Settings** lists each permission with a **Request** button. "Allowed this time" expires.                                   |
| Plans is empty                                 | Tap **Refresh**. Then ask the agent to run `manual_list` and check that the document was published.                                         |
| Claude Code has no Manual tools                | Start it in `~/manual-demo` with the server running. `claude mcp list` there should show `manual` connected.                                |
| Agent says there are no unread notes           | Reading marks notes as seen. Ask it to use `manual_annotations` with status `unresolved`.                                                   |
| **Delivered** but nothing happens              | Expected without T3: ask your agent to read Manual.                                                                                         |
| Outbox item is **blocked** after pairing again | Old items never move to a new pairing. Tap **Remove from outbox** and send from the original page.                                          |

## Stop or remove

Press Ctrl-C in the server's terminal to stop Manual. To also close the private address:

```sh
tailscale serve --https=8443 off
```

To revoke access, replace `<credential-id>` with the ID of the tablet or agent you want to disconnect.

```sh
pnpm cli credentials
pnpm cli revoke "<credential-id>"
```

Then run `claude mcp remove --scope local manual` in `~/manual-demo`, and uninstall the plugin in
**Settings > Apps > Plugins**. Your notes and documents stay in `~/.local/share/manual` on the Mac, and in
`Note/Manual` and `MyStyle/Manual` on the Nomad.

## Optional: wake an agent with T3

| Without T3                                      | With T3                                                    |
| ----------------------------------------------- | ---------------------------------------------------------- |
| Notes wait; you ask any MCP client to read them | Sending a note starts or wakes the T3 thread for that page |

Get the loop above working first. Then:

1. In T3 Code, copy the MCP URL from **Settings → Sharing & access**.
2. In `~/.config/manual/config.json`, change `agentHost` (use your URL):

   ```json
   {
     "projects": [{ "key": "demo", "label": "Demo" }],
     "agentHost": { "kind": "t3", "url": "http://localhost:3773/mcp" }
   }
   ```

3. Sign in, open the printed link on this Mac and approve **Supervised**. That lets Manual start and
   message threads, while T3 still asks you before the agent does anything that needs approval.
   **Read only** is not enough.

   ```sh
   pnpm cli t3-login
   pnpm cli t3-check
   ```

4. `t3-check` lists your T3 projects. Add the right ID to the project:

   ```json
   {
     "projects": [{ "key": "demo", "label": "Demo", "t3Project": "<T3 project id>" }],
     "agentHost": { "kind": "t3", "url": "http://localhost:3773/mcp" }
   }
   ```

5. Run `pnpm cli t3-check` again until it reports no problems, then restart `pnpm start`.

The agent that T3 runs also needs the Manual MCP server, its own token and the skill.
Follow [step 6](#6-connect-your-agent) using the actual project directory in place of
`~/manual-demo` when you configure and start the client. Verify that `manual_list` works from T3.

Open a new **Supervised** thread in the mapped T3 project. Ask it to publish a new page in Demo
with Manual. Open it under **Plans**, mark it up and tap **Send**. That same thread should receive
your note. Refresh **Plans** to open the revision. The earlier unbound pen test stays separate.

Manual never answers questions or approves anything in T3; a note waits until you do. The sign-in lasts
30 days. Projects without a `t3Project` keep working as before. Details:
[Sign in to T3](../README.md#sign-in-to-t3).

## More

- [README](../README.md): every setting, running on a VPS, MCP tools, backups
- [Plugin README](../plugin/README.md): how the plugin works and how to test it
- [Device protocol](PROTOCOL.md): the HTTP API between the plugin and the server
- Sources: [Supernote plugins](https://support.supernote.com/en_US/how-to-install-and-manage-plugins),
  [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve),
  [Claude Code MCP](https://code.claude.com/docs/en/mcp)
