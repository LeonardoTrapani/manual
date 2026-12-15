import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { makeApp } from "./app.ts";
import { defaultConfigPath, exampleConfig, expandHome, loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { makeStore } from "./store.ts";

const HELP = `manual — Supernote Nomad ⇄ coding agent bridge

Usage: manual <command> [--config <path>]

  init                 Write an example config (default ~/.config/manual/config.json)
  serve                Run the server on the configured loopback address
  pair                 Create a one-time device pairing code (10 minutes)
  agent-token [name]   Create an MCP bearer token for an agent host
  credentials          List device and agent credentials
  revoke <id>          Revoke a credential
  t3-check             Check the installed T3 CLI exposes the commands Manual uses
  install-skill <dir>  Copy the manual skill to <dir>/manual/SKILL.md (your agent's
                       skills directory). Never overwrites an existing, different skill.

Config path can also come from MANUAL_CONFIG.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { config: { type: "string" }, help: { type: "boolean", short: "h" } },
});
const [command, ...rest] = positionals;
const configPath = values.config ?? defaultConfigPath();

const withStore = <A>(fn: (store: ReturnType<typeof makeStore>) => A): A => {
  const config = loadConfig(configPath);
  const db = openDb(config.dataDir);
  try {
    return fn(makeStore(db, config));
  } finally {
    db.close();
  }
};

const main = async () => {
  switch (values.help ? "help" : command) {
    case "init": {
      if (existsSync(configPath)) {
        console.log(`Config already exists at ${configPath}`);
        return;
      }
      mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
      writeFileSync(configPath, `${JSON.stringify(exampleConfig, null, 2)}\n`, { mode: 0o600 });
      console.log(`Wrote ${configPath}. Edit "projects" before pairing a device.`);
      return;
    }
    case "serve": {
      const config = loadConfig(configPath);
      const app = makeApp(config);
      const { url } = await app.listen();
      console.log(`manual listening on ${url} (host adapter: ${app.host.kind})`);
      if (config.publicBaseUrl) console.log(`public URL: ${config.publicBaseUrl}`);
      const stop = () => void app.close().then(() => process.exit(0));
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      return;
    }
    case "pair": {
      const { code, expiresAt } = withStore((s) => s.createPairingCode());
      console.log(`Pairing code: ${code}\nExpires: ${expiresAt}\nEnter it in the Nomad plugin (POST /v1/pair).`);
      return;
    }
    case "agent-token": {
      const name = rest[0] ?? "agent";
      const config = loadConfig(configPath);
      const { id, token } = withStore((s) => s.createAgentToken(name));
      const url = `${config.publicBaseUrl ?? `http://127.0.0.1:${config.port}`}/mcp`;
      console.log(`Agent credential ${id} (shown once):\n${token}\n`);
      console.log("Add it to an MCP client, for example:");
      console.log(`  claude mcp add --transport http manual ${url} --header "Authorization: Bearer ${token}"`);
      return;
    }
    case "credentials":
      console.table(withStore((s) => s.listCredentials()));
      return;
    case "revoke": {
      const id = rest[0];
      if (!id) throw new Error("Usage: manual revoke <credential-id>");
      console.log(withStore((s) => s.revokeCredential(id)) ? `Revoked ${id}` : `No active credential ${id}`);
      return;
    }
    case "t3-check": {
      const config = loadConfig(configPath);
      if (config.agentHost.kind !== "t3") {
        console.log("agentHost.kind is not t3; nothing to check.");
        return;
      }
      const [cmd, ...prefix] = config.agentHost.command;
      const problems: string[] = [];
      for (const sub of ["start", "send", "show", "list"]) {
        const r = spawnSync(cmd!, [...prefix, "thread", sub, "--help"], { encoding: "utf8" });
        const out = `${r.stdout}${r.stderr}`;
        if (r.status !== 0 || !out.includes("--json")) problems.push(`t3 thread ${sub} --help: missing or no --json flag`);
      }
      if (problems.length) {
        console.error(problems.join("\n"));
        process.exitCode = 1;
      } else console.log("T3 CLI exposes thread start/send/show/list with --json.");
      return;
    }
    case "install-skill": {
      const target = rest[0];
      if (!target) throw new Error("Usage: manual install-skill <skills-dir>, e.g. ~/.claude/skills");
      const source = readFileSync(fileURLToPath(new URL("../skills/manual/SKILL.md", import.meta.url)), "utf8");
      const dir = join(resolve(expandHome(target)), "manual");
      const file = join(dir, "SKILL.md");
      if (existsSync(dir)) {
        const current = existsSync(file) ? readFileSync(file, "utf8") : null;
        if (current === source) {
          console.log(`${file} is already up to date.`);
          return;
        }
        console.error(
          `${dir} already exists and differs from this version; nothing was written.\n` +
            `Compare it with skills/manual/SKILL.md and merge by hand, or remove it yourself first.`,
        );
        process.exitCode = 1;
        return;
      }
      mkdirSync(dir, { recursive: true });
      // "wx": fail instead of overwriting if something appeared meanwhile.
      writeFileSync(file, source, { flag: "wx" });
      console.log(`Installed ${file}`);
      return;
    }
    default:
      console.log(HELP);
  }
};

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
