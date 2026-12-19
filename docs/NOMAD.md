# Set up Manual

You need a Supernote **Nomad or Manta** with firmware **3.30.45 or later** (3.32.46 or later recommended: it fixes
plugin issues), a Google account, and an AI agent that can add a remote MCP server and read images. The A5 X and A6 X
have plugins too, but Manual does not support them (untested). No build or server of your own is needed.

> **Early access: anyone can sign up with Google while places last; each workspace is private.** Manual has been tested on a simulated Supernote only, not yet on a physical one.
> Start with a test notebook.

## 1. Connect your agent

Add Manual to your agent as a remote MCP server (Streamable HTTP):

```text
https://manual.leotrapani.com/mcp
```

Or add the [agent plugin](../agent-plugin/README.md) folder, which brings the skill too. To use your own server, see
[Optional: run Manual yourself](#optional-run-manual-yourself).

## 2. Sign in and ask for setup

Ask your agent:

```text
Help me set up Manual.
```

A browser opens on **Sign in to Manual**:

1. Tap **Continue with Google** and sign in. Your first sign-in creates your private workspace; later ones open it.
2. On **Approve access**, approve your agent.

If the page says **Manual is full for now**, the alpha has no free places left; people who already have a workspace
still sign in. Never paste a password or sign-in code into the agent chat.

The agent then tells you the next step, and gives you a different, short **Device code** for the tablet (like
`7K2M9Q-ABCD-EFGH`). Ask again after each step, or whenever you need a new code.

## 3. Install the plugin

1. Download [`Manual.snplg`](https://github.com/LeonardoTrapani/manual/releases/download/v0.1.0-alpha.5/Manual.snplg),
   the asset of the v0.1.0-alpha.5 prerelease. It replaces an earlier Manual plugin and keeps its pairing. The agent
   knows which version each paired tablet runs, so it asks for this step only when it is needed: on alpha.4 or alpha.3 it is
   optional.
2. Copy it into the Supernote's **MyStyle** folder, by USB or Supernote sync.
3. On the Supernote, open **Settings → Apps → Plugins**, tap **Select Plugin Package**, choose `Manual.snplg`, tap
   **Install**, and make sure **Manual** is enabled.

You copy the file only once. After that, reviews need no Drive or cloud sync. Supernote does not review plugins from
outside its InkHub: install only this file.

## 4. Pair

1. Open a notebook and tap **Plugins > Manual**. A new tablet opens **Pair with Manual** directly.
   If access was revoked, the same screen explains what happened. Tap **‹ Back** to open
   downloaded copies or remove a queued review through **Details**. Tap **Pair again** to reconnect.
2. Check the **Server address**. Keep `https://manual.leotrapani.com` for Manual Cloud or enter your own server.
3. Type the **Device code** from your agent and tap **Pair**. The code works once, for 15 minutes. Your workspace has
   one code at a time: asking the agent again gives you the same code, and a new one only if you say it expired or
   was lost (the new one replaces it). After 10 wrong codes, pairing waits 10 minutes: the agent tells you until when.

Allow network access when Manual asks. To pair again or switch workspace, open **Plugins > Manual > ••• > Device**.
Expand **Advanced** for the server address, device details, HTTPS check and permissions.
On alpha.4 and alpha.3, use **Plugins > Manual > ⚙** (Settings) to pair.

## 5. Your first review

Every new workspace starts with **Welcome to Manual**. On alpha.5 and alpha.4, tap
**Plugins > Open latest** to skip steps 1 and 2, and again for v2.
One PDF normally opens directly. For several, pick a title marked **New** or **Updated · vN**.
If Manual cannot identify the open file, it shows the list even for one PDF. Tap the title to
download it and start on page 1. If you switch files during an automatic download, Manual
leaves your chosen file open without a message.
With no arrivals, you stay on the current file. A revised PDF resumes the same page when Manual can
verify the open copy and that page still exists. New documents start on page 1.

1. Open any notebook or PDF and tap **Plugins > Manual**. On alpha.5 you see every document, newest first.
   Each row shows `<title>  vN  Open ›`. Look for **Welcome to Manual v1 Open ›**.
   The list updates while open. Downloaded copies work offline. On alpha.4 and alpha.3, look on Home.
2. Tap **Open ›**. Manual saves the PDF in `Document/Manual` and opens it.
3. On the card, cross out **3** and write **5**.
4. Tap **Plugins > Send review**. Nothing is sent before you do.

A successful alpha.5 or alpha.4 send leaves the PDF open. Check **Plugins > Manual** for **Review of v1 sent**.
If you see **Review of v1 queued on this device**, reopen Manual when online and tap **Retry** if needed. Tap **Details** to inspect a waiting review. **Remove from outbox** stops the
retries, but it cannot recall notes that may already have reached the server.

Then tell your agent:

```text
Read my notes and revise the plan.
```

Open **Plugins > Manual** and let it sync. Look for
**Welcome to Manual v2 Open ›** and **Review of v1 answered**. Tap **Open ›**. Your old ink stays on v1.

## Review a PDF

PDFs are what Manual is for, and they are what your agent sends by default, including documents it writes for you. Ask
your agent, for example:

```text
Put the field guide PDF on Manual.
```

An agent with access to your files sends the PDF itself. Otherwise it gives you a one-time link: open it, choose the
PDF and tap **Send**. Agents never paste a PDF into the chat, download it from a web address or clone a repository
for it. Use **Plugins > Open latest** on alpha.5 or alpha.4 or **Plugins → Manual → Open ›** on alpha.3. Mark it by hand, then tap **Plugins > Send review**. Each page you marked reaches the agent as an image
with your ink drawn in red.

If a mark is ambiguous, or the agent cannot tell your ink from red already in the PDF, it asks you one short question in
the chat and leaves the note open until its next version. When it answers, look for the new version in Manual with
**v2 Open ›**.

A PDF that is already on the Supernote, and did not come from Manual, can be reviewed too. Manual lists the marked
pages and sends nothing until you confirm. Then it sends only those pages, as images with your ink, never the file.
The agent finds that review in a session of its own. Erasing ink on such a PDF does not update reviews you already
sent: to withdraw a mark, tell your agent.

For one PDF page use **Plugins > Manual > ••• > Send this page**. For a notebook page use **Plugins > Send review**.
To reopen an earlier PDF or write on a plan section, choose **Plugins > Manual > ••• > Earlier versions**.
Tap **Open v1** for the original or **Sections** and **Open section note** for a section.
Use **Current page and notes** there to revisit a notebook or compare section versions.

**Older tablets.** Alpha.4 has **Home** for the latest document and **⚙** for **Settings**, **Documents**,
**Sheet > Send page** and **Outbox**. Alpha.3 uses **Plugins > Manual > Open ›** on Home and toolbar
**Send** and **Send page**. Both keep earlier PDFs under **⚙ > Documents**. All three builds have **Lasso › Send**.

An older Manual plugin (before v0.1.0-alpha.3) has a **Plans** tab instead of Home: install the current one (step 3).

## Optional: run Manual yourself

To run Manual on your own Cloudflare account, follow [Self-host](SETUP.md#self-host-on-your-own-cloudflare-account),
then this guide with your own address. To build the plugin from source, see [Build the plugin](SETUP.md#build-the-plugin).

[Troubleshooting](SETUP.md#troubleshooting) · [Everyday use](SETUP.md#everyday-use) · [Examples](OVERVIEW.md)
