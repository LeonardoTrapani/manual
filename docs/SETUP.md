# Set up Manual

Connect your agent to Manual over MCP, then tell it:

```text
Help me set up Manual.
```

The agent calls `manual_setup`, which looks at your workspace and says what to do next: install the plugin, pair the
Supernote with a one-time code, and try your pen on the sample document **Welcome to Manual**. Ask again after each
step, or whenever you need a new code.

| You want                                             | Follow                                                                    |
| ---------------------------------------------------- | ------------------------------------------------------------------------- |
| The hosted Manual, with an invite                    | [Hosted Manual](#hosted-manual-private-alpha) ([short version](NOMAD.md)) |
| To self-host on a Mac, over your own private network | [Self-hosted on a Mac](#self-hosted-on-a-mac)                             |
| To self-host on your own Cloudflare account          | [Manual Cloud](CLOUD.md), then the hosted steps with your own address     |

Already set up? [Everyday use](#everyday-use), [troubleshooting](#troubleshooting), [stopping](#stop-or-remove),
[T3](#optional-wake-an-agent-with-t3).

> **Hardware testing is still pending.** Start with a test notebook. The server and plugin have
> automated tests and run on a simulated Supernote, but installation, Tailscale connectivity and pen capture still
> need a [check on a physical Nomad](../plugin/README.md#on-device-hardware-verification-checklist).

## Hosted Manual (private alpha)

The alpha address is `https://manual.ciao-d0a.workers.dev/mcp`. Creating a workspace takes a single-use invite; there is
no public sign-up. On your own Manual Cloud, use `https://<your-worker>/mcp` everywhere instead.

1. **Connect your agent.** Add the address as a Streamable HTTP MCP server, or add the
   [`agent-plugin`](../agent-plugin/README.md) folder, which also brings the skill.
2. **Sign in** when the browser opens on **Sign in to Manual**. New here? Tap **Create with an invite** first, then on
   **Create your workspace** enter the **Invite code** and tap **Create workspace with passkey**. Save the recovery key,
   then approve the agent on **Approve access**. Keep the invite code and recovery key in the browser or a password
   manager, never in the agent chat: the code the agent gives you is a different, short **Device code** for the
   tablet (like `7K2M9Q-ABCD-EFGH`).
3. **Ask for setup:** "Help me set up Manual." The agent gives you the plugin link, if the server has one, and a pairing
   code that lasts 10 minutes. On the hosted alpha the link is the
   [v0.1.0-alpha.1 prerelease](https://github.com/LeonardoTrapani/manual/releases/download/v0.1.0-alpha.1/Manual.snplg).
4. **[Install the plugin](#install-the-supernote-plugin).** You copy the file once; reviews after that need no Drive or
   cloud sync.
5. **Pair.** Open **Plugins → Manual → Settings**. A new tablet shows **Manual Cloud · private alpha** with the hosted
   address already in **Server HTTPS URL**. If you self-host, edit it to match your server. Enter the **Device code**
   from your agent and tap **Pair**.
6. **[Try your pen](#7-try-it-pen-test)** on the sample document.

## Install the Supernote plugin

On the Supernote, check that **Settings > Apps > Plugins** is available. If it is missing, check for a firmware update
([changelog](https://support.supernote.com/changelog-for-manta-and-nomad)).

You need the file `Manual.snplg`: download it from the
[v0.1.0-alpha.1 prerelease](https://github.com/LeonardoTrapani/manual/releases/download/v0.1.0-alpha.1/Manual.snplg).
The link that `manual_setup` shows is the one its server was configured with. You can also get the file from whoever
runs your Manual, or [build it](#3-build-and-install-the-plugin). Plugins from outside Supernote's InkHub are not
reviewed by Supernote, so do not install one from an unknown source.

Then ([Supernote's guide](https://support.supernote.com/en_US/how-to-install-and-manage-plugins)):

1. Copy `Manual.snplg` into the Supernote's **MyStyle** folder, by USB or your usual Supernote sync.
2. Go to **Settings > Apps > Plugins** and tap **Select Plugin Package**.
3. Select `Manual.snplg`, then tap **Install**.
4. In the plugin list, make sure **Manual** is enabled.
5. Open a notebook, tap **Plugins** on the toolbar, then **Manual**.

The Plugins menu has **Manual**, which opens the panel. Notebooks also have **Send**; PDFs have **Send review**, for
plans, and **Send page**. **Send** is on the Lasso toolbar too.
The panel has four tabs: **Sheet**, **Plans**, **Outbox** and **Settings**.

Manual asks for permissions when it first needs them:

| Permission         | Why                                                                          |
| ------------------ | ---------------------------------------------------------------------------- |
| Network (INTERNET) | Talk to your server                                                          |
| FILE:READ          | Read the page or plan PDF you send                                           |
| FILE:WRITE         | Save plan PDFs and section notes, and save a notebook page before sending it |

Each revision you open is saved as its own PDF in `Document/Manual`. Manual never overwrites earlier files, so your ink
stays on earlier revisions.

## Self-hosted on a Mac

This guide uses a Mac, a Supernote Nomad and Claude Code as an example MCP client. Pages go directly to the Mac, without
syncing a cloud folder.

```text
Nomad plugin  ── private HTTPS ──▶  Manual on your Mac  ◀── MCP ──  Your agent
```

1. [Get ready](#1-get-ready)
2. [Start Manual](#2-start-manual)
3. [Build and install the plugin](#3-build-and-install-the-plugin)
4. [Connect the Nomad privately](#4-connect-the-nomad-privately)
5. [Pair](#5-pair)
6. [Connect your agent](#6-connect-your-agent)
7. [Try it: Pen test](#7-try-it-pen-test)

### 1. Get ready

On the Mac:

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
pnpm install --frozen-lockfile
```

Run every `pnpm` command below from `~/manual`. Where the plugin says `manual pair`, type
`pnpm cli pair`.

### 2. Start Manual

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

### 3. Build and install the plugin

If you already have a trusted `Manual.snplg`, skip the build.

```sh
cd ~/manual
export JAVA_HOME="$(/usr/libexec/java_home -v 21)"
pnpm --dir plugin install --frozen-lockfile
pnpm --dir plugin run package
pnpm --dir plugin run verify:package
```

The first build downloads its Android build files; you do not need the Android SDK. The result is
`plugin/build/outputs/Manual.snplg`.

[Install it](#install-the-supernote-plugin) on the Nomad.

### 4. Connect the Nomad privately

The Nomad must reach your Mac over HTTPS. Tailscale does that without opening anything to the internet.

#### On the Mac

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

Add that address to `~/.config/manual/config.json`, so that `manual_setup` can tell you what to type on the Nomad, then
restart `pnpm start`:

```json
"publicBaseUrl": "https://<machine>.<tailnet>.ts.net:8443"
```

If you host `Manual.snplg` somewhere, add its https link as `"pluginUrl"` too.

> Do not use `tailscale serve reset`: it removes every entry, not just this one. Do not use Tailscale
> Funnel: it would put Manual on the public internet.

#### On the Nomad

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

#### Check from the Nomad

Do this **before** creating a pairing code, which lasts only 10 minutes.

1. In the plugin, open **Settings**.
2. In **Server HTTPS URL**, enter your address: `https://`, the name and `:8443`, with nothing after it.
3. Tap **Check HTTPS** and allow network access.

Continue once you see **Manual server reachable over HTTPS.** If not, see
[troubleshooting](#troubleshooting).

### 5. Pair

On the Mac:

```sh
pnpm cli pair
```

Once your agent is [connected](#6-connect-your-agent), it can also give you a code: ask it to set up Manual. A new code
never cancels one you already have.

On the Nomad, still in **Settings**, type the code in **Device code** and tap **Pair**. The code works
once. The panel shows **Paired with** your address.

### 6. Connect your agent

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
Help me set up Manual.
```

Allow the tool when Claude Code asks. The answer should name your paired Nomad and the sample document. To see your
projects, ask it to call `manual_list`.

### 7. Try it: Pen test

Use your pen to change "Remind me in 3 days" to "Remind me in 5 days". Your agent returns a second version of the same
document, and the first keeps your handwriting. It sets no real reminder.

**1. Find the sample.** A new Manual starts with one document, **Welcome to Manual**. If you had documents before this
version, or removed the sample, there is none. Ask your agent to publish a page to practise on:

```text
Use Manual to publish a new document in the Demo project. Title: "Pen test". One section, titled
"Reminder", with exactly this text: "Remind me in 3 days." Only publish the document; do not create
a reminder.
```

**2. Open it.** On the Nomad, go to **Plugins > Manual > Plans** and tap **Refresh**. Under the document's title, tap
**Open plan PDF**. Manual saves the PDF in `Document/Manual` and opens it.

**3. Write.** Cross out the **3** and write **5** above it.

**4. Send once.** Tap **Plugins > Send review** and wait for **Review sent**. Offline, you see **Review saved on this
device** instead: open Manual again once you are online and it sends the review.

Nothing is sent while you write. Most agents do not start by themselves either: only an agent that subscribed to
[MCP Events](EVENTS.md), or one that [T3 wakes](#optional-wake-an-agent-with-t3), hears about it without you asking.

**5. Ask for the revision.** Tell your agent:

```text
Read my notes and revise the plan.
```

**6. Check.** On the Nomad, open **Plugins > Manual > Plans** and tap **Refresh**. The document now shows **v2**: tap
**Open v2 PDF**. The text should read "Remind me in 5 days."

Version 1 stays in `Document/Manual` with your old ink untouched. If v2 needs another change, write on v2 and tap
**Plugins > Send review** again.

That is the whole loop.

## Everyday use

- **Whole plan or single section.** On a plan PDF, **Plugins > Send review** sends all pages with new ink. To write on
  one section in a note, tap **Sections** in **Plans**, then **Open section note**.
- **Notebooks, other PDFs and selections.** On notebooks, **Send** sends the current page. On PDFs, **Send page** sends
  the current page. On both, select with the **Lasso** and tap **Lasso › Send** for a selection (with the full page for
  context).
- **Partial reviews.** If Manual cannot read some pages of a plan PDF reliably, it lists them before sending so you can
  confirm sending the remaining pages, and send the pages it left out with **Lasso › Send**.
- **Start from a blank page.** Draw in a notebook, tap **Send** and choose a project. On your own notebooks Manual
  asks where the page should go each time, because pages can move.
- **Offline.** Unsent reviews and pages wait in **Outbox** and are retried while Manual is open. Tap **Retry now** to
  send them at once. If a newer version of the plan has arrived, Manual asks you to confirm the review first. **Remove
  from outbox** stops the retries, but it cannot recall notes that may already have reached the server. Do not send a
  page again: that makes a second note.
- **Status.** In **Outbox**, a plan review shows **Sent**, then **Read by agent**; **Plans** tells you when your agent
  has answered it. A page or selection shows **Delivered**, **Seen by agent**, then **Resolved in v2**.
- **Handwriting only edits documents.** The skill tells the agent not to run commands or change project
  files because of a drawing. Ask for those in typed text.
- **Keep the Mac awake** with `pnpm start` running. After a restart, start it again; the Tailscale
  entry stays.

## Troubleshooting

| What you see                                   | What to do                                                                                                                                                      |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Invalid config` or a JSON error               | Compare your config with the [example](#2-start-manual). Remove comments and trailing commas.                                                                   |
| `EADDRINUSE` on start                          | Port 8787 is taken, perhaps by another Manual. `lsof -nP -iTCP:8787 -sTCP:LISTEN` shows which program. Stop it only if you know what it is.                     |
| Build cannot find Java                         | Run the `export JAVA_HOME` line from [step 3](#3-build-and-install-the-plugin) again in the same terminal.                                                      |
| Plugin missing from the list                   | Check the Nomad's version and that `Manual.snplg` is directly in **MyStyle**.                                                                                   |
| **Native module … is not loaded**              | Build again, run `verify:package`, then uninstall and reinstall the plugin.                                                                                     |
| HTTPS fails on the Nomad                       | Hosted: check the address. On a Mac: connect the Nomad to the same tailnet as your Mac. Check that the Mac is awake and the address has `https://` and `:8443`. |
| Worked before, fails after sleep               | Wake Wi-Fi and reopen Tailscale on the Nomad, then tap **Check HTTPS**.                                                                                         |
| Tailscale does not install or sign in          | This step is unverified on the Nomad. Use another private network route you trust. Do not switch to Funnel or open a port on your router.                       |
| Pairing code refused                           | It expired or was used. Ask your agent to set up Manual, or run `pnpm cli pair`, for a new one. After 10 failed tries, wait 10 minutes first.                   |
| `manual_setup` shows no plugin link            | None is configured. [Build the plugin](#3-build-and-install-the-plugin), or ask whoever runs your Manual.                                                       |
| There is no **Welcome to Manual**              | Only new workspaces get it, once. Publish a [page to practise on](#7-try-it-pen-test).                                                                          |
| **Permission** messages                        | In the plugin, **Settings** lists each permission with a **Request** button. "Allowed this time" expires.                                                       |
| Plans is empty                                 | Tap **Refresh**. Then ask the agent to run `manual_list` and check that the document was published.                                                             |
| Claude Code has no Manual tools                | Start it in `~/manual-demo` with the server running. `claude mcp list` there should show `manual` connected.                                                    |
| Agent says there are no unread notes           | Reading marks notes as seen. Ask it to use `manual_annotations` with status `unresolved`.                                                                       |
| **Sent** or **Delivered**, but nothing happens | Expected without MCP Events or T3: ask your agent to read Manual.                                                                                               |
| Outbox item is **blocked** after pairing again | Old items never move to a new pairing. Tap **Remove from outbox** and send from the original page.                                                              |

## Stop or remove

**Hosted:** disconnect an agent on your workspace page, the alpha address without `/mcp`. To revoke a tablet, ask whoever
runs your Manual. Then uninstall the plugin in **Settings > Apps > Plugins**.

**On a Mac:** press Ctrl-C in the server's terminal to stop Manual. To also close the private address:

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
`Document/Manual`, `Note/Manual` and `MyStyle/Manual` on the Nomad.

## Optional: wake an agent with T3

This is for a Manual on your Mac. For Manual Cloud, see [the connector](CONNECTOR.md).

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
with Manual. Open it under **Plans** with **Open plan PDF**, mark it up and tap **Plugins > Send review**. That same
thread should receive your note. Refresh **Plans** and tap **Open v2 PDF** for the revision. The sample and other
earlier documents stay separate.

Manual never answers questions or approves anything in T3; a note waits until you do. The sign-in lasts
30 days. Projects without a `t3Project` keep working as before. Details:
[Sign in to T3](OVERVIEW.md#sign-in-to-t3).

## More

- [Technical reference](OVERVIEW.md): every setting, running on a VPS, MCP tools, backups
- [Manual Cloud](CLOUD.md), [MCP Events](EVENTS.md), [export and backup](EXPORT.md)
- [Plugin README](../plugin/README.md): how the plugin works and how to test it
- [Device protocol](PROTOCOL.md): the HTTP API between the plugin and the server
- Sources: [Supernote plugins](https://support.supernote.com/en_US/how-to-install-and-manage-plugins),
  [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve),
  [Claude Code MCP](https://code.claude.com/docs/en/mcp)
