import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { Effect, FileSystem, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { PLUGIN_RELEASE } from "../src/protocol/device.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const SCHEMAS = "test/fixtures/agent-plugin-schemas";

const ALPHA_URL = "https://manual.leotrapani.com/mcp";

const JsonFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

const text = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${ROOT}${path}`));

const json = (path: string) => Effect.flatMap(text(path), Schema.decodeEffect(JsonFile));

/** Validates against an official Agent Plugins 1.0.0 schema, saved as published. */
const validator = (name: "mcp" | "plugin") =>
  Effect.map(json(`${SCHEMAS}/${name}.schema.json`), ({ $schema: _draft, ...schema }) =>
    // The SDK's Ajv knows every keyword these schemas use, but not the name of their draft.
    new AjvJsonSchemaValidator().getValidator(schema),
  );

const run = <A, E>(program: Effect.Effect<A, E, FileSystem.FileSystem>) =>
  program.pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

describe("The agent plugin folder", () => {
  it("matches the official schemas, which refuse a wrong manifest and a wrong transport", () =>
    run(
      Effect.gen(function* () {
        const plugin = yield* json("agent-plugin/plugin.json");
        const mcp = yield* json("agent-plugin/mcp.json");
        const validPlugin = yield* validator("plugin");
        const validMcp = yield* validator("mcp");

        assert.equal(validPlugin(plugin).errorMessage, undefined);
        assert.equal(validMcp(mcp).errorMessage, undefined);
        assert.deepEqual(mcp["mcpServers"], {
          manual: { type: "streamable-http", url: ALPHA_URL },
        });

        assert.equal(validPlugin({ ...plugin, name: "Bad--Name" }).valid, false);
        assert.equal(validPlugin({ ...plugin, extra: true }).valid, false);
        assert.equal(
          validMcp({ ...mcp, mcpServers: { manual: { type: "http", url: ALPHA_URL } } }).valid,
          false,
        );
      }),
    ));

  it("carries the skill itself, the same as the original, so that it works when copied alone", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* fs.realPath(`${ROOT}agent-plugin`);
        const skill = yield* fs.realPath(`${ROOT}agent-plugin/skills/manual/SKILL.md`);

        assert.ok(Str.startsWith(folder)(skill), "the bundled skill links outside the folder");

        const bundled = yield* text("agent-plugin/skills/manual/SKILL.md");
        const original = yield* text("skills/manual/SKILL.md");

        assert.equal(bundled, original, "run `pnpm agent-plugin:sync`");
      }),
    ));

  it("names the alpha address only with its early-access note and the way to self-host", () =>
    run(
      Effect.gen(function* () {
        const pages = yield* Effect.forEach(["agent-plugin/README.md", "docs/SETUP.md"], text, {
          concurrency: 2,
        });

        Arr.forEach(pages, (page) => {
          assert.ok(Str.includes(ALPHA_URL)(page));
          assert.match(page, /early access/iu);
          assert.match(page, /self-host/iu);
        });
      }),
    ));
});

describe("The tablet's guides", () => {
  it("link the current plugin, and promise nothing the plugin does not do", () =>
    run(
      Effect.gen(function* () {
        const setup = yield* text("docs/SETUP.md");
        const nomad = yield* text("docs/NOMAD.md");

        const links = Arr.map(
          Str.match(/releases\/download\/v[^/]+/gu)(setup).pipe(Option.getOrElse(() => [])),
          String,
        );

        assert.ok(Arr.isReadonlyArrayNonEmpty(links));
        Arr.forEach(links, (link) => assert.equal(link, `releases/download/v${PLUGIN_RELEASE}`));
        assert.ok(Str.includes("code that lasts 15 minutes")(setup));

        for (const guide of [setup, nomad]) {
          for (const path of ["Send this page", "Earlier versions", "Device"]) {
            assert.ok(Str.includes(`Plugins > Manual > ••• > ${path}`)(guide));
          }

          assert.ok(Str.includes("Pair with Manual")(guide));
          assert.ok(Str.includes("Review of v1 queued on this device")(guide));
        }

        // Every plugin download any guide names, the self-host example included, is the release.
        const guides = yield* Effect.forEach(
          ["docs/NOMAD.md", "docs/CLOUD.md", "docs/OVERVIEW.md", "README.md"],
          (path) => Effect.map(text(path), (page) => [path, page] as const),
          { concurrency: 4 },
        );

        const plugins = Arr.flatMap(guides, ([path, page]) =>
          Arr.map(
            Str.match(/releases\/download\/v[^/]+\/Manual\.snplg/gu)(page).pipe(
              Option.getOrElse(() => []),
            ),
            (link) => [path, String(link)] as const,
          ),
        );

        assert.ok(
          Arr.contains(
            Arr.map(plugins, ([path]) => path),
            "docs/CLOUD.md",
          ),
        );
        assert.ok(
          Arr.contains(
            Arr.map(plugins, ([path]) => path),
            "docs/NOMAD.md",
          ),
        );
        Arr.forEach(plugins, ([path, link]) =>
          assert.equal(link, `releases/download/v${PLUGIN_RELEASE}/Manual.snplg`, path),
        );

        // The plugin sends no erasures of a local PDF: "Erasing local ink does not update earlier reviews".
        assert.ok(!Str.includes("the agent hears that the page was erased")(nomad));
        assert.ok(Str.includes("does not update reviews you already\nsent")(nomad));
      }),
    ));
});

describe("The Supernote plugin's version", () => {
  it("agrees everywhere and replaces the 0.1.0 already installed on tablets", () =>
    run(
      Effect.gen(function* () {
        const config = yield* json("plugin/PluginConfig.json");

        const others = yield* Effect.forEach(
          ["plugin/package.json", "agent-plugin/plugin.json"],
          json,
          { concurrency: 2 },
        );

        assert.equal(config["versionName"], "0.1.0-alpha.5");
        Arr.forEach(others, (other) => {
          assert.equal(other["version"], config["versionName"]);
        });

        // The same id and a higher code make it an update. The installed 0.1.0 has code 1.
        assert.equal(config["pluginID"], "manualnomad00001");
        assert.equal(config["versionCode"], "6");
      }),
    ));
});
