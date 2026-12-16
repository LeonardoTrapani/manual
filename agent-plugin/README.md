# Manual for your agent

Add this folder to an agent that supports [Agent Plugins 1.0.0](https://agent-plugins.org/). Sign in when the browser opens, then ask your agent:

```text
Help me set up Manual.
```

**Private alpha, invite only.** [`mcp.json`](mcp.json) connects to `https://manual.ciao-d0a.workers.dev/mcp`. Creating a workspace takes a single-use invite.

To [self-host Manual](../docs/SETUP.md), change `mcpServers.manual.url` in that file.

- **Your Cloudflare account** — use `https://<your-worker>/mcp` and sign in as usual.
- **This computer** — use `http://127.0.0.1:8787/mcp`. Run `pnpm cli agent-token` and set `Authorization: Bearer <token>` in your agent’s settings. Keep the token out of Git.

The folder includes [the skill](skills/manual/SKILL.md) so it works on its own. To update it, edit [the original](../skills/manual/SKILL.md) and run `pnpm agent-plugin:sync`. Tests check that both copies match.
