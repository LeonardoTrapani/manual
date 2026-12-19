# Set up Manual

Connect your agent to Manual over MCP, then tell it:

```text
Help me set up Manual.
```

The agent calls `manual_setup`, which looks at your workspace and says what to do next: install the plugin, pair the
Supernote with a one-time code, and try your pen on the sample document **Welcome to Manual**. Ask again after each
step, or whenever you need a new code.

Manual runs on Cloudflare. Use the hosted one, or run your own copy on your own Cloudflare account.

| You want                                    | Follow                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| The hosted Manual, with a Google account    | [Hosted Manual](#hosted-manual-early-access) ([short version](NOMAD.md)) |
| To self-host on your own Cloudflare account | [Self-host](#self-host-on-your-own-cloudflare-account)                   |

Already set up? [Everyday use](#everyday-use), [troubleshooting](#troubleshooting), [stopping](#stop-or-remove).
Used Manual on a Mac, in Docker or with T3? See [Moving from an older version](#moving-from-an-older-version).

> **Hardware testing is still pending.** Start with a test notebook. The server and plugin have
> automated tests and run on a simulated Supernote, but installation and pen capture still
> need a [check on a physical Nomad](../plugin/README.md#on-device-hardware-verification-checklist).

## Hosted Manual (early access)

The alpha address is `https://manual.leotrapani.com/mcp`. Early access: anyone can sign up with Google while places last; each workspace is private. On
[your own Cloudflare account](#self-host-on-your-own-cloudflare-account), use your own address,
`https://<your-domain>/mcp`, everywhere instead.

1. **Connect your agent.** Add the address as a Streamable HTTP MCP server, or add the
   [`agent-plugin`](../agent-plugin/README.md) folder, which also brings the skill.
2. **Sign in** when the browser opens on **Sign in to Manual**: tap **Continue with Google**. Your first sign-in
   creates your workspace. Then approve the agent on **Approve access**. Never paste a password into the agent chat:
   the code the agent gives you is a short **Device code** for the tablet (like `7K2M9Q-ABCD-EFGH`).
3. **Ask for setup:** "Help me set up Manual." The agent gives you the plugin link, if the server has one, and a pairing
   code that lasts 15 minutes. On the hosted alpha the link is the
   [v0.1.0-alpha.5 prerelease](https://github.com/LeonardoTrapani/manual/releases/download/v0.1.0-alpha.5/Manual.snplg).
4. **[Install the plugin](#install-the-supernote-plugin).** You copy the file once; reviews after that need no Drive or
   cloud sync.
5. **Pair.** Open **Plugins > Manual**. New and revoked tablets open **Pair with Manual** directly. Check the prefilled
   **Server address**. If you self-host, change it to your own address. Enter the **Device code**
   from your agent and tap **Pair**.
6. **[Try your pen](#try-it-pen-test)** on the sample document.

## Self-host on your own Cloudflare account

You run the same Manual as the hosted one, on your own account, with your own address. It does not use the hosted
service or anything of its owner's.

You need:

- A Cloudflare account with Workers, Durable Objects and R2. Drawing a section needs more CPU per request than the
  Free plan allows, so use Workers Paid.
- A Cloudflare API token for that account, or a browser to sign in when Alchemy asks.
- Optional: a domain on Cloudflare, for an address like `https://manual.example.com`. Without one you get
  `https://<name>.<account>.workers.dev`.
- Git, [Node.js 24](https://nodejs.org/en/download) and pnpm 12.23.0 on the computer you deploy from. Nothing keeps
  running there afterwards.

**Cost.** Cloudflare bills your account for Workers, Durable Objects, R2 storage and requests, depending on your plan
and use. Manual cannot tell you what that will be; check Cloudflare's pricing and set up billing alerts.

Then:

1. Get the code: `git clone https://github.com/LeonardoTrapani/manual.git && cd manual && pnpm install --frozen-lockfile`.
2. Deploy with Alchemy: follow [First deploy](CLOUD.md#first-deploy). Set `MANUAL_PUBLIC_URL` to your own address.
3. Sign in with Google at your own address: your first sign-in creates your workspace ([CLOUD.md](CLOUD.md#sign-in-and-oauth-21)).
4. Follow [Hosted Manual](#hosted-manual-early-access) with your own address in place of the alpha's.

To try it on your computer first, without an account, run the tests: they start the whole stack in `workerd` on
loopback ([CLOUD.md](CLOUD.md#develop)).

## Install the Supernote plugin

Manual runs on the Supernote **Nomad** and **Manta** with firmware **3.30.45 or later**, the first with plugins;
**3.32.46 or later** is recommended for its fixes. Check that **Settings > Apps > Plugins** is available; if it is
missing, update the firmware ([changelog](https://support.supernote.com/changelog-for-manta-and-nomad)). The A5 X and
A6 X have plugins from 2.27.42, but Manual does not support them: it is untested there.

You need the file `Manual.snplg`, the asset of the
[v0.1.0-alpha.5 prerelease](https://github.com/LeonardoTrapani/manual/releases/download/v0.1.0-alpha.5/Manual.snplg).
The plugin reports its version on every request, and `manual_setup` tells the agent which version each paired tablet
runs. Its advice is for the tablet in use, the one seen last: it asks that tablet for a download only when it runs a
plugin from before 0.1.0-alpha.3 (which reports no version) or reports a version the server does not recognise. On
0.1.0-alpha.3 and 0.1.0-alpha.4 updating is optional, and on 0.1.0-alpha.5 or later it never asks again. What each other paired tablet
needs is in an aside, which the agent mentions only when you use that tablet.
The link that `manual_setup` shows is the one its server was configured with. You can also get the file from whoever
runs your Manual, or [build it](#build-the-plugin). Plugins from outside Supernote's InkHub are not
reviewed by Supernote, so do not install one from an unknown source.

Then ([Supernote's guide](https://support.supernote.com/en_US/how-to-install-and-manage-plugins)):

1. Copy `Manual.snplg` into the Supernote's **MyStyle** folder, by USB or your usual Supernote sync.
2. Go to **Settings > Apps > Plugins** and tap **Select Plugin Package**.
3. Select `Manual.snplg`, then tap **Install**.
4. In the plugin list, make sure **Manual** is enabled.
5. Open a notebook, tap **Plugins** on the toolbar, then **Manual**.

Alpha.5 and alpha.4 have **Open latest**, **Send review** and **Manual** on notebooks and documents.
Alpha.3 has **Manual**, notebook **Send**, and PDF **Send review** and **Send page**: it still works, and updating
adds **Open latest** and a one-tap **Send review**.
**Open latest** checks once. A single PDF normally opens directly. When several arrive, choose a title
marked **New** or **Updated · vN**. If Manual cannot identify the open file, it shows the list even for
one PDF. Tap the title to download it and start on page 1. If you switch files during an automatic
download, Manual leaves your chosen file open without a message.
With no arrivals, your file stays open. New PDFs start on page 1. Revisions resume a verified earlier
copy's page when available. **Send review** leaves the PDF open after success. Open **Manual** for status.
On alpha.5, **Plugins > Manual** lists every document, newest first, with one row per document
(`<title>  vN  Open ›`). The list updates while open. Use **Plugins > Manual > ••• > Device** to pair again
or switch workspaces. Expand **Advanced** for the server address, device details, HTTPS check and permissions.

**Older tablets.** On alpha.4 and alpha.3, Home shows the latest document. Open **⚙** for **Settings**,
**Documents**, **Sheet** and **Outbox**. Earlier versions are in **Documents**.
Plugins before v0.1.0-alpha.3 had a **Plans** tab with **Refresh**.

Manual asks for permissions when it first needs them:

| Permission         | Why                                                                          |
| ------------------ | ---------------------------------------------------------------------------- |
| Network (INTERNET) | Talk to your server                                                          |
| FILE:READ          | Read the page or plan PDF you send                                           |
| FILE:WRITE         | Save plan PDFs and section notes, and save a notebook page before sending it |

Each revision you open is saved as its own PDF in `Document/Manual`. Manual never overwrites earlier files, so your ink
stays on earlier revisions.

## Build the plugin

You need Git, [Node.js 24](https://nodejs.org/en/download), pnpm 12.23.0 (`npm install --global pnpm@12.23.0`),
[JDK 21](https://adoptium.net/temurin/releases/?version=21), `zip` and `unzip`. On a Mac:

```sh
git clone https://github.com/LeonardoTrapani/manual.git ~/manual
cd ~/manual
pnpm install --frozen-lockfile
export JAVA_HOME="$(/usr/libexec/java_home -v 21)"
pnpm --dir plugin install --frozen-lockfile
pnpm --dir plugin run package
pnpm --dir plugin run verify:package
```

The first build downloads its Android build files; you do not need the Android SDK. The result is
`plugin/build/outputs/Manual.snplg`.

Notes on the Supernote plugin SDK (`sn-plugin-lib` 0.2.5) for changes to the plugin: page indexes are zero-based, text
selections are type 1 only, and freehand drawing is not guaranteed to be readable. Element coordinates are Android
pixels: use `getPageSize` to scale them.

[Install it](#install-the-supernote-plugin) on the Nomad. To link it from `manual_setup`, put the file at an
`https://` address and set `MANUAL_PLUGIN_URL` ([CLOUD.md](CLOUD.md#deployment-variables)).

## Try it: Pen test

Use your pen to change "Remind me in 3 days" to "Remind me in 5 days". Your agent returns a second version of the same
document, and the first keeps your handwriting. It sets no real reminder.

**1. Find the sample.** A new Manual starts with one document, **Welcome to Manual**. If you had documents before this
version, or removed the sample, there is none. Ask your agent for a page to practise on:

```text
Make a one-page PDF titled "Pen test" with exactly this text: "Remind me in 3 days." Put it on Manual
in the Notes project. Do not create a reminder.
```

**2. Open it.** On alpha.5 or alpha.4 tap **Plugins > Open latest**. If a list appears, tap your title.
On alpha.3 tap **Plugins > Manual** and then **Open ›** next to **v1** on Home. Manual saves the PDF in `Document/Manual` and opens it.

**3. Write.** Cross out the **3** and write **5** above it.

**4. Send once.** Tap **Plugins > Send review**. On alpha.5 or alpha.4 a successful send leaves the PDF open.
Open **Manual** to check **Review of v1 sent**. Offline, look for **Review of v1 queued on this device**
with **Retry**. Reopen Manual when you are online to retry delivery.

Nothing is sent while you write. Most agents do not start by themselves either: only an agent that subscribed to
[MCP Events](EVENTS.md) hears about it without you asking.

**5. Ask for the revision.** Tell your agent:

```text
Read my notes and revise the plan.
```

**6. Check.** On alpha.5 or alpha.4 tap **Plugins > Open latest**. If a list appears, choose your title marked **Updated · v2**.
On alpha.3 tap **Plugins > Manual** and then **Open ›** next to **v2** on Home. The text should read "Remind me in 5 days."

Version 1 stays in `Document/Manual` with your old ink untouched. If v2 needs another change, write on v2 and tap
**Plugins > Send review** again.

That is the whole loop.

## Everyday use

- **PDFs first.** Ask your agent to put a PDF on Manual. An agent with a file system sends the file itself (a raw
  `PUT` of its bytes to a one-time link from `manual_upload_pdf`). Any other agent gives you that link: open it, choose
  the PDF, tap **Send**. Agents never paste a PDF into a chat, fetch one from a web address or clone a repository for
  it. Open it with **Open latest** (alpha.5 and alpha.4) or from **Manual** (alpha.3), mark it and tap **Plugins > Send review**. The agent answers with
  the next version of the PDF, or with one short question when a mark is ambiguous.
- **A PDF that is only on the Supernote.** Manual can review it too: it lists the marked pages and sends nothing until
  you confirm, then only those pages as images with your ink, never the file.
- **Documents your agent writes** come as ordinary PDFs too. Only an agent that cannot make a PDF composes one in
  sections (`manual_publish`), a compatibility path.
- **Whole plan or single section.** On a plan PDF, **Plugins > Send review** sends all pages with new ink. To write on
  one section in a note, choose **Plugins > Manual > ••• > Earlier versions**, then **Sections** and **Open section note**.
- **Notebooks, other PDFs and selections.** Use **Plugins > Manual > ••• > Send this page** for one PDF page and
  **Plugins > Send review** for the current notebook page. On alpha.4 use **Manual > ⚙ > Sheet > Send page** for one PDF page.
  Alpha.3 uses toolbar **Send** and **Send page**. Select with the **Lasso** and tap **Lasso › Send** for a selection with the full page for context.
- **Partial reviews.** If Manual cannot read some pages of a plan PDF reliably, it lists them before sending so you can
  confirm sending the remaining pages, and send the pages it left out with **Lasso › Send**.
- **Start from a blank page.** Draw in a notebook, tap **Send review** (**Send** on alpha.3) and choose a project. On your own notebooks Manual
  asks where the page should go each time, because pages can move.
- **Offline.** Downloaded documents open offline. Waiting reviews and pages appear beside their documents or above the list.
  Manual retries while open. Tap **Retry** if needed, or **Details** to inspect the queue. If a newer version has arrived,
  use **Open Outbox** and **Retry now** to check the confirmation. **Remove from outbox** stops retries and cannot recall
  anything already delivered. Sending a page again creates a second note.
- **Status.** The document row shows **Review of v1 sent** until a reply changes it to **Review of v1 answered**.
  Tap the status to see **Read by agent** in **Recent sends**. A page or selection shows **Sent**,
  **Seen by agent**, then **Resolved in v2**.
- **Handwriting only edits documents.** The skill tells the agent not to run commands or change project
  files because of a drawing. Ask for those in typed text.

## Troubleshooting

| What you see                                   | What to do                                                                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Build cannot find Java                         | Run the `export JAVA_HOME` line from [Build the plugin](#build-the-plugin) again in the same terminal.                      |
| Plugin missing from the list                   | Check the Nomad's version and that `Manual.snplg` is directly in **MyStyle**.                                               |
| **Native module … is not loaded**              | Build again, run `verify:package`, then uninstall and reinstall the plugin.                                                 |
| HTTPS fails on the Nomad                       | Check the address in **Device > Advanced**. `https://` and the host, with nothing after it. Check that the Nomad is online. |
| Pairing code refused                           | It expired or was used. Tell your agent so: it asks Manual for a new code. After 10 failed tries, wait 10 minutes.          |
| `manual_setup` shows no plugin link            | None is configured. [Build the plugin](#build-the-plugin), or ask whoever runs your Manual.                                 |
| There is no **Welcome to Manual**              | Only new workspaces get it, once. Publish a [page to practise on](#try-it-pen-test).                                        |
| **Permission** messages                        | In the plugin, **Device > Advanced** lists each permission with a **Request** button. "Allowed this time" expires.          |
| Manual says "Your documents will appear here"  | Keep Manual open a moment: it checks by itself. Then ask the agent to run `manual_list` and check the upload.               |
| Your agent has no Manual tools                 | Check that the MCP server is added and signed in. In Claude Code, `claude mcp list` should show `manual` connected.         |
| Agent says there are no unread notes           | Reading marks notes as seen. Ask it to use `manual_annotations` with status `unresolved`.                                   |
| **Sent**, but nothing happens                  | Expected without MCP Events: ask your agent to read Manual.                                                                 |
| Outbox item is **blocked** after pairing again | Old items never move to a new pairing. Tap **Remove from outbox** and send from the original page.                          |

## Stop or remove

Disconnect an agent on your workspace page: your address without `/mcp`. To revoke a tablet, ask whoever runs your
Manual (`pnpm operator revoke`, [CLOUD.md](CLOUD.md#workspaces-and-operator-commands)). Then
uninstall the plugin in **Settings > Apps > Plugins**. Your files stay in `Document/Manual`, `Note/Manual` and
`MyStyle/Manual` on the Nomad. To keep your workspace, [back it up](EXPORT.md) first.

## Moving from an older version

Version 0.1.0-alpha.2 removed two things.

**The Node server** (`pnpm start`, `manual serve`, the Docker image and the VPS stack). Manual now runs only on
Cloudflare. `pnpm start`, `pnpm cli` and `manual` now print where to go instead. To keep your notes and documents:

1. With your old version still running, ask your agent to call `manual_backup` and download the file.
2. [Self-host](#self-host-on-your-own-cloudflare-account), or get a hosted workspace.
3. In the new, empty workspace, ask your agent to call `manual_restore` and upload the file ([EXPORT.md](EXPORT.md)).
4. Pair the Nomad again, with the new address.

Tablets and agent tokens do not move: pair again and connect your agent again. To install the skill without
`manual install-skill`, copy [skills/manual/SKILL.md](../skills/manual/SKILL.md) to `manual/SKILL.md` in your agent's
skills folder.

**T3 wake-ups and the T3 connector.** Connect T3 Code as a normal MCP client, at your address with `/mcp`, like any
other agent. Notes no longer wake a T3 thread: ask the agent to read Manual, or use [MCP Events](EVENTS.md). Old
backups restore as before; their T3 data is ignored. An agent that still sends `threadId` to `manual_publish`, and a
connector that still calls Manual, get an error that says this.

## More

- [Technical reference](OVERVIEW.md): MCP tools, code layout, development
- [Manual Cloud](CLOUD.md), [MCP Events](EVENTS.md), [export and backup](EXPORT.md)
- [Plugin README](../plugin/README.md): how the plugin works and how to test it
- [Device protocol](PROTOCOL.md): the HTTP API between the plugin and the server
- Sources: [Supernote plugins](https://support.supernote.com/en_US/how-to-install-and-manage-plugins),
  [Claude Code MCP](https://code.claude.com/docs/en/mcp)
