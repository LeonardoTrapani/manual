# Manual for your agent

Add this folder to an agent that supports [Agent Plugins 1.0.0](https://agent-plugins.org/). Sign in when the browser opens, then ask your agent:

```text
Help me set up Manual.
```

**Early access.** [`mcp.json`](mcp.json) connects to `https://manual.leotrapani.com/mcp`. Anyone can sign up with Google while places last; each workspace is private.

To use Manual [on your own Cloudflare account](../docs/SETUP.md#self-host-on-your-own-cloudflare-account), change `mcpServers.manual.url` in that file to `https://<your-domain>/mcp` and sign in as usual.

The folder includes [the skill](skills/manual/SKILL.md) so it works on its own. To update it, edit [the original](../skills/manual/SKILL.md) and run `pnpm agent-plugin:sync`. Tests check that both copies match.
