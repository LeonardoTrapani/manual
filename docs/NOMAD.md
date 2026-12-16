# Set up Manual

You need a Supernote Nomad with **Settings → Apps → Plugins**, an invite, and an AI agent that can add a remote MCP
server and read images. No Mac, Tailscale or build is needed.

> **Private alpha, invite only.** Manual has been tested on a simulated Supernote only, not yet on a physical one.
> Start with a test notebook.

## 1. Connect your agent

Add Manual to your agent as a remote MCP server (Streamable HTTP):

```text
https://manual.ciao-d0a.workers.dev/mcp
```

Or add the [agent plugin](../agent-plugin/README.md) folder, which brings the skill too. To use your own server, see
[Optional: run Manual yourself](#optional-run-manual-yourself).

## 2. Sign in and ask for setup

Ask your agent:

```text
Help me set up Manual.
```

A browser opens on **Sign in to Manual**. If you already have a workspace, sign in with your passkey. If you are new:

1. Tap **Create with an invite**, not the passkey button: you have no passkey yet.
2. On **Create your workspace**, enter the **Invite code** and tap **Create workspace with passkey**.
3. **Save your recovery key.** It is shown once, and it is how you get back in if you lose the passkey.
4. On **Approve access**, approve your agent.

Keep the invite code and the recovery key in the browser or a password manager. Never paste them into the agent chat.

The agent then tells you the next step, and gives you a short **Device code** for the tablet. Ask again after each step,
or whenever you need a new code.

## 3. Install the plugin

1. Download [`Manual.snplg`](https://github.com/LeonardoTrapani/manual/releases/download/v0.1.0-alpha.1/Manual.snplg)
   from the v0.1.0-alpha.1 prerelease.
2. Copy it into the Supernote's **MyStyle** folder, by USB or Supernote sync.
3. On the Supernote, open **Settings → Apps → Plugins**, tap **Select Plugin Package**, choose `Manual.snplg` and tap
   **Install**.

You copy the file only once. After that, reviews need no Drive or cloud sync. Supernote does not review plugins from
outside its InkHub: install only this file.

## 4. Pair

1. Open a notebook and tap **Plugins → Manual → Settings**.
2. **Server HTTPS URL** already shows `https://manual.ciao-d0a.workers.dev`, under **Manual Cloud · private alpha**.
3. Type the **Device code** from your agent and tap **Pair**. The code works once, for 10 minutes.

Allow network access when Manual asks.

<!-- BEGIN first review: rewrite this whole section when the native-PDF controls land. -->

## 5. Your first review

Every new workspace starts with the sample document **Welcome to Manual**. On the Supernote:

1. Open **Plugins → Manual → Plans**, tap **Refresh** and tap **Welcome to Manual**.
2. Tap **Open & annotate**. Manual opens the page in a new note.
3. On the card, cross out **3** and write **5**.
4. Tap **Plugins → Send**. Nothing is sent before you do.

Then tell your agent:

```text
I sent my note in Manual. Read it and update the same document.
```

Back on the Supernote, open **Plans**, tap **Refresh** and open **Welcome to Manual**: it is now version 2. Your
original ink stays on version 1.

<!-- END first review -->

## Optional: run Manual yourself

To run Manual on your own Mac over Tailscale, or to build the plugin from source, follow
[Self-hosted on a Mac](SETUP.md#self-hosted-on-a-mac). To run it on your own Cloudflare account, deploy
[Manual Cloud](CLOUD.md), then follow this guide with your own address.

[Troubleshooting](SETUP.md#troubleshooting) · [Everyday use](SETUP.md#everyday-use) · [Examples](OVERVIEW.md)
