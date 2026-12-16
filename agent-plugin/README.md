# Manual agent plugin

The hosted Manual MCP server (`mcp.json`) and the Manual skill (`skills/manual/SKILL.md`) in one folder, in the
[Agent Plugins 1.0.0](https://agent-plugins.org/) format. Add the folder to an agent that reads this format, sign in
when the browser opens, then say:

```text
Help me set up Manual.
```

**Private alpha.** `https://manual.ciao-d0a.workers.dev/mcp` is the canonical alpha address. Creating a workspace
there takes a single-use invite; there is no public sign-up.

**Self-hosted.** To use your own Manual, change `mcpServers.manual.url` in `mcp.json`:

- Manual Cloud on your Cloudflare account: `https://<your-worker>/mcp`. Sign-in works the same way.
- Manual on this computer: `http://127.0.0.1:8787/mcp`. It needs the header `Authorization: Bearer <token>` with a
  token from `pnpm cli agent-token`. Keep the token in your agent's own settings, never in a file that Git tracks.

Other setups and the Supernote side are in [docs/SETUP.md](../docs/SETUP.md).

The skill here is a copy of [`skills/manual/SKILL.md`](../skills/manual/SKILL.md), so the folder works on its own.
Edit the original, then run `pnpm agent-plugin:sync`. A test fails while the two differ.
