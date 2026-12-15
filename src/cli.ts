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
import { loginT3 } from "./t3/auth.ts";
import { agentHostFor, checkT3, recoverSession, type T3CheckReport } from "./t3/host.ts";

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
  t3-login [--timeout <seconds>]
                       Sign Manual in to T3 Code's MCP endpoint (OAuth). Prints the
                       sign-in URL for you to open; waits on a 127.0.0.1 callback.
  t3-check             Read-only: check the sign-in, T3's tools and scopes, list
                       every T3 project id and check the configured ones.
                       Starts and sends nothing.
  recover <sessionId> (--thread <threadId> | --relaunch)
                       Settle a session whose launch is \`delivery_unconfirmed\`:
                       bind the T3 thread that carries its wake-up marker, or,
                       after checking T3 (archived threads too), allow a new launch.
  install-skill <dir>  Copy the manual skill to <dir>/manual/SKILL.md (your agent's
                       skills directory). Never overwrites an existing, different skill.

Config path can also come from MANUAL_CONFIG.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    timeout: { type: "string" },
    thread: { type: "string" },
    relaunch: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const [command, ...rest] = positionals;

const configPath = values.config ?? defaultConfigPath();

/** Prints one line of command output. */
const say = (line: string) => Effect.runSync(Console.log(line));

/** A configured project's T3 id as `manual t3-check` reports it. */
const projectLine = (hostProject: Option.Option<string>, found: T3CheckReport["projects"]) =>
  Option.match(hostProject, {
    onNone: () => "no T3 project (MCP clients poll its notes)",
    onSome: (id) => `${id} → ${found[id] ?? "NOT FOUND"}`,
  });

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
      console.log(`manual listening on ${url} (host adapter: ${app.host.kind})`);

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

    case "t3-login": {
      const config = loadConfig(configPath);

      if (config.agentHost.kind !== "t3")
        throw new Error("agentHost.kind is not t3; nothing to sign in to.");
      const seconds = values.timeout === undefined ? 300 : Number(values.timeout);

      if (!Number.isFinite(seconds) || seconds < 10 || seconds > 3600)
        throw new Error("--timeout must be 10..3600 seconds");

      const r = await loginT3({
        endpoint: config.agentHost.url,
        file: config.agentHost.credentialsFile,
        timeoutMs: seconds * 1000,
        onAuthorizationUrl: (url, callback) => {
          console.log(`Open this URL in a browser on this machine and approve Manual in T3 Code`);
          console.log(
            `(Supervised or higher: "Read only" cannot wake threads):\n\n  ${url.href}\n`,
          );
          console.log(
            "The access you approve is a ceiling: Manual can only wake threads running at or below it",
          );
          console.log(
            "(approve Full access to also reach threads you switch to Full access in T3).",
          );
          console.log(
            `On a headless machine, forward the callback port first: ssh -L ${new URL(callback).port}:127.0.0.1:${new URL(callback).port} <this host>`,
          );
          console.log(`Waiting up to ${seconds} s for the redirect to ${callback} …`);
        },
      });

      console.log(
        `Signed in. Credentials saved to ${config.agentHost.credentialsFile} (mode 0600).`,
      );
      console.log(
        `Scopes: ${r.scopes?.join(" ") ?? "(not stated)"}; expires: ${r.expiresAt ? new Date(r.expiresAt).toISOString() : "(not stated)"}`,
      );

      if (!r.canWrite) {
        console.error(
          "Approved read-only: wake-ups stay held. Run `manual t3-login` again and approve Supervised or higher.",
        );
        process.exitCode = 1;
      }

      return;
    }

    case "t3-check": {
      const config = loadConfig(configPath);

      if (config.agentHost.kind !== "t3") {
        console.log("agentHost.kind is not t3; nothing to check.");

        return;
      }

      const report = await checkT3(
        config.agentHost,
        Arr.getSomes(Arr.map(config.projects, (project) => project.hostProject)),
      );

      console.log(
        `Signed in (receipt namespace ${report.namespace}); scopes: ${report.scopes?.join(" ") ?? "(not stated)"}`,
      );
      const available = Object.entries(report.available);
      console.log(
        available.length
          ? 'T3 projects visible to this sign-in (put an id in a project\'s "t3Project"):'
          : "T3 lists no projects to this sign-in.",
      );

      for (const [id, title] of available) {
        const used = Arr.map(
          Arr.filter(config.projects, (p) => Option.contains(p.hostProject, id)),
          (p) => p.key,
        );

        console.log(`  ${id}  ${title}${used.length ? `  (configured: ${used.join(", ")})` : ""}`);
      }

      if (config.projects.length) console.log("Configured projects:");

      for (const p of config.projects)
        say(`  ${p.key}: ${projectLine(p.hostProject, report.projects)}`);

      if (report.problems.length) {
        console.error(
          `Problems (wake-ups are held until fixed):\n  ${report.problems.join("\n  ")}`,
        );
        process.exitCode = 1;
      } else
        console.log(
          "T3 exposes t3_thread_launch / t3_thread_send (queue, clientRequestId) / t3_thread_read / t3_thread_list.",
        );

      return;
    }

    case "recover": {
      const sessionId = rest[0];

      if (!sessionId || (values.thread === undefined) === (values.relaunch !== true)) {
        throw new Error("Usage: manual recover <sessionId> (--thread <threadId> | --relaunch)");
      }

      const config = loadConfig(configPath);

      if (config.agentHost.kind !== "t3")
        throw new Error("agentHost.kind is not t3; there are no launches to recover.");
      const host = agentHostFor(config.agentHost);

      const recovered = Effect.gen(function* () {
        const store = yield* Repository;
        const threadId = Option.fromUndefinedOr(values.thread);

        return yield* recoverSession(store, host, { sessionId, threadId });
      });

      const r = await Effect.runPromise(Effect.provide(recovered, storeLayer(config)));

      say(
        r.status === "bound"
          ? `Bound session ${sessionId} to thread ${r.threadId}.`
          : `Session ${sessionId} may launch a new thread.`,
      );

      say(
        r.wakeScheduled
          ? "Its unread notes go out at the next dispatcher pass of the running server."
          : "No unread notes.",
      );

      return;
    }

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
