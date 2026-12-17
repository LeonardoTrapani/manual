import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Console, Effect, Layer, Option, Result } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { makeApp } from "./app.ts";
import {
  defaultConfigPath,
  exampleConfig,
  expandHome,
  loadConfig,
  serviceConfig,
  type AppConfig,
} from "./config.ts";
import { containerConfig, requireIsolation, type NetworkView } from "./container.ts";
import { ManualConfig } from "./core/config.ts";
import { Repository, type Store } from "./core/store.ts";
import { nodeDatabaseLayer } from "./db.ts";

const HELP = `manual — Supernote Nomad ⇄ coding agent bridge

Usage: manual <command> [--config <path>]

  init                 Write an example config (default ~/.config/manual/config.json)
  serve                Run the server on the configured loopback address
  serve-container      The container's own command (Dockerfile): listens on the container's
                       interfaces and refuses to run anywhere else
  pair                 Create a one-time device pairing code (10 minutes)
  agent-token [name]   Create an MCP bearer token for an agent host
  credentials          List device and agent credentials
  revoke <id>          Revoke a credential
  install-skill <dir>  Copy the manual skill to <dir>/manual/SKILL.md (your agent's
                       skills directory). Never overwrites an existing, different skill.

Config path can also come from MANUAL_CONFIG.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const [command, ...rest] = positionals;

const configPath = values.config ?? defaultConfigPath();

/** Prints one line of command output. */
const say = (line: string) => Effect.runSync(Console.log(line));

/** The store of the configured data directory, for one command; its database closes after it. */
const storeLayer = (config: AppConfig) =>
  Repository.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManualConfig, serviceConfig(config)),
        nodeDatabaseLayer(config.dataDir),
      ),
    ),
  );

const withStore = <A>(fn: (store: Store) => A): A => {
  const config = loadConfig(configPath);

  const program = Effect.gen(function* () {
    const store = yield* Repository;

    return fn(store);
  });

  return Effect.runSync(Effect.provide(program, storeLayer(config)));
};

const currentNetwork = (): NetworkView => {
  const found = Arr.flatMap(Rec.values(networkInterfaces()), (addresses) => addresses ?? []);
  const external = Arr.filter(found, (entry) => !entry.internal && entry.family === "IPv4");

  return {
    dockerMarker: existsSync("/.dockerenv"),
    dockerBridge: existsSync("/sys/class/net/docker0"),
    addresses: Arr.map(external, (entry) => entry.address),
  };
};

/** The configuration `serve-container` runs on; fails outside an isolated container. */
const isolatedConfig = () =>
  requireIsolation(currentNetwork()).pipe(
    Result.flatMap(() => containerConfig(loadConfig(configPath))),
    Effect.fromResult,
    Effect.runSync,
  );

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

    case "serve":

    case "serve-container": {
      const config = command === "serve" ? loadConfig(configPath) : isolatedConfig();
      const app = makeApp(config);
      const { url } = await app.listen();
      say(`manual listening on ${url}`);

      Option.map(config.publicBaseUrl, (url) => say(`public URL: ${url}`));
      const stop = () => void app.close().then(() => process.exit(0));
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);

      return;
    }

    case "pair": {
      const { code, expiresAt } = withStore((s) => s.createPairingCode());
      console.log(
        `Pairing code: ${code}\nExpires: ${expiresAt}\nEnter it in the Nomad plugin (POST /v1/pair).`,
      );

      return;
    }

    case "agent-token": {
      const name = rest[0] ?? "agent";
      const config = loadConfig(configPath);
      const { id, token } = withStore((s) => s.createAgentToken(name));

      const origin = Option.getOrElse(
        config.publicBaseUrl,
        () => `http://127.0.0.1:${config.port}`,
      );

      const url = `${origin}/mcp`;

      console.log(`Agent credential ${id} (shown once):\n${token}\n`);
      console.log("Add it to an MCP client, for example:");
      console.log(
        `  claude mcp add --transport http manual ${url} --header "Authorization: Bearer ${token}"`,
      );

      return;
    }

    case "credentials":
      console.table(withStore((s) => s.listCredentials()));

      return;
    case "revoke": {
      const id = rest[0];

      if (!id) throw new Error("Usage: manual revoke <credential-id>");
      console.log(
        withStore((s) => s.revokeCredential(id)) ? `Revoked ${id}` : `No active credential ${id}`,
      );

      return;
    }

    case "t3-login":

    case "t3-check":

    case "recover":
      throw new Error(
        `\`manual ${command}\` was removed with T3 connector support in 0.1.0-alpha.2. Connect T3 Code as a normal MCP client at this server's /mcp URL.`,
      );

    case "install-skill": {
      const target = rest[0];

      if (!target)
        throw new Error("Usage: manual install-skill <skills-dir>, e.g. ~/.claude/skills");

      const source = readFileSync(
        fileURLToPath(new URL("../skills/manual/SKILL.md", import.meta.url)),
        "utf8",
      );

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
