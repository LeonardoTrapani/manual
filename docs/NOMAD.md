# Set up Manual on a Supernote Nomad

You'll need a Mac with a local coding agent, a Nomad, and [Tailscale on both devices](SETUP.md#4-connect-the-nomad-privately).
The first run uses a private connection to your Mac. You can add T3 later.

> **Preview.** The plugin still needs a test on a physical Nomad. Start with a blank notebook.

## 1. Ask your agent to set up the Mac

Paste this into a coding agent that can run commands on your Mac. It will need to build the plugin from source.

```text
Set up Manual for my Supernote Nomad on this Mac.
Clone https://github.com/LeonardoTrapani/manual and follow docs/SETUP.md.
If main lacks that guide, use the docs/english-nomad-guide branch.
Use the Demo project without T3. Keep existing settings and secrets private.
Build and verify Manual.snplg, open its folder, and start the local server.
Use Tailscale Serve on a free private port. Never use Funnel.
Connect this agent to Manual over MCP and check manual_list.
Give me the HTTPS address. Wait for me before generating a pairing code.
```

Prefer the terminal? Follow the [Mac setup and build commands](SETUP.md#1-get-ready).
If the agent needs help registering its tools, see [Connect your agent](SETUP.md#6-connect-your-agent).

## 2. Install and pair

1. Copy **Manual.snplg** to **MyStyle** on the Nomad using USB or one cloud sync.
2. Open **Settings → Apps → Plugins → Select Plugin Package**. Choose the file and tap **Install**.
3. Open a notebook. Tap **Plugins → Manual → Settings**. Enter the HTTPS address and tap **Check HTTPS**.
4. Once it connects, ask your agent to run `pnpm cli pair` in the Manual folder. Enter the one-time **Device code** and tap **Pair** within ten minutes.

Allow network access when connecting, file access when sending and write access when opening a plan.
If the connection fails, [check the private network](SETUP.md#troubleshooting) before making another code.

## 3. Try a pen edit

Give your agent this prompt.

```text
Use Manual to publish a plan called "Ship offline drafts" in Demo.
Start with a rollout to 100% of users on day one. Include a short timeline.
```

Open **Manual → Plans → Refresh → Ship offline drafts → Open & annotate**.
Circle **100%**, write **5% first**, and tap **Send**.

Ask the agent to **read my notes in Manual and update the same plan**.
Refresh **Plans** and open **v2**. Your writing stays on v1.

[See the example](../README.md#catch-a-risky-rollout) · [Wake a T3 thread automatically](SETUP.md#optional-wake-an-agent-with-t3) · [Troubleshooting](SETUP.md#troubleshooting)
