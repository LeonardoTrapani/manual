import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Layer, Schedule, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess } from "effect/process";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { CONFINEMENT, LOOPBACK_BRIDGE, TMP } from "../deploy/runtime.ts";
import { CONTAINER } from "../src/container.ts";
import { jsonText } from "../src/core/json.ts";
import { decodePng } from "./fixtures/pngDecode.ts";
import { locusWireframePng } from "./fixtures/synth.ts";
import { assertGlyphsDrawn, GLYPH_SECTION } from "./fixtures/textInk.ts";

/**
 * The container on a local Docker engine (`pnpm docker:build && pnpm docker:smoke`; not part of
 * `pnpm test`). It runs the image the way alchemy.run.ts does, with the example config and no T3,
 * on throwaway names and a free loopback port, and removes everything it created. It refuses an
 * engine that is not on this machine, and never touches Manual's own container or volume.
 */

const IMAGE = "manual:smoke";

const CONFIG = fileURLToPath(new URL("../deploy/config.example.json", import.meta.url));

/** Runs `docker`; a failing command is a result here, not an error. */
const attempt = (...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make("docker", args, { forceKillAfter: "5 seconds" });

    const output = yield* Effect.all(
      {
        stdout: child.stdout.pipe(Stream.decodeText, Stream.mkString),
        stderr: child.stderr.pipe(Stream.decodeText, Stream.mkString),
      },
      { concurrency: 2 },
    );

    const code = yield* child.exitCode;

    return { ok: code === 0, stdout: Str.trim(output.stdout), stderr: output.stderr };
  }).pipe(Effect.scoped);

/** Runs `docker` and requires it to succeed; its output. */
const docker = (...args: ReadonlyArray<string>) =>
  Effect.map(attempt(...args), (ran) => {
    assert.ok(ran.ok, `docker ${Arr.join(args, " ")}: ${ran.stderr}`);

    return ran.stdout;
  });

const inspect = (container: string, format: string) =>
  docker("container", "inspect", "--format", format, container);

const cli = (container: string, ...args: ReadonlyArray<string>) =>
  docker("exec", container, "node", "bin/manual.js", ...args);

/** A network and an empty volume of its own, removed with the scope (containers go first). */
const sandbox = Effect.acquireRelease(
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const id = yield* random.uuidV4();
    const name = `manual-smoke-${Str.slice(0, 8)(id)}`;

    const options = Arr.flatMap(Rec.toEntries(LOOPBACK_BRIDGE), ([key, value]) => [
      "--opt",
      `${key}=${value}`,
    ]);

    yield* docker("network", "create", ...options, name);
    yield* docker("volume", "create", name);

    return name;
  }),
  (name) =>
    Effect.orDie(Effect.andThen(docker("network", "rm", name), docker("volume", "rm", name))),
);

/** The container as the stack runs it, except for its names and a free port; removed with the scope. */
const running = (sandboxName: string, name: string) =>
  Effect.acquireRelease(
    docker(
      "run",
      "--detach",
      ...["--name", name],
      ...["--network", sandboxName],
      "--init",
      "--read-only",
      ...Arr.flatMap(CONFINEMENT.capDrop, (capability) => ["--cap-drop", capability]),
      ...["--security-opt", "no-new-privileges"],
      ...["--memory", CONFINEMENT.memory],
      ...["--pids-limit", `${CONFINEMENT.pidsLimit}`],
      ...["--tmpfs", `${TMP.path}:size=${TMP.size}`],
      ...["--publish", `127.0.0.1::${CONTAINER.port}`],
      ...["--volume", `${sandboxName}:${CONTAINER.dataDir}`],
      ...["--volume", `${CONFIG}:${CONTAINER.configFile}:ro`],
      IMAGE,
    ),
    () => Effect.orDie(docker("container", "rm", "--force", name)),
  );

class NotReady extends Schema.TaggedError<NotReady, { readonly brand: unique symbol }>()(
  "NotReady",
  { message: Schema.String },
) {}

/** Retries once a second for a minute: the container starts, then Colima forwards its port. */
const patiently = { schedule: Schedule.spaced("1 second"), times: 60 };

/** The container's base URL on the host, once Docker reports it healthy and the port answers. */
const ready = (name: string) =>
  Effect.gen(function* () {
    yield* inspect(name, "{{.State.Health.Status}}").pipe(
      Effect.filterOrFail(
        (status) => status === "healthy",
        (status) => NotReady.make({ message: `container is ${status}` }),
      ),
      Effect.retry(patiently),
    );

    const published = yield* docker("port", name, `${CONTAINER.port}/tcp`);

    assert.match(published, /^127\.0\.0\.1:\d+$/u, "published on the host's loopback only");

    const url = `http://${published}`;
    const health = yield* HttpClient.get(`${url}/v1/health`).pipe(Effect.retry(patiently));

    assert.equal(health.status, 200);

    return url;
  });

const Paired = Schema.Struct({ token: Schema.String });

/** Pairs a tablet and creates an agent token with the CLI inside the container. */
const credentials = (name: string, url: string) =>
  Effect.gen(function* () {
    const pairing = yield* cli(name, "pair");
    const [, code = ""] = /Pairing code: (\S+)/u.exec(pairing) ?? [];

    const device = yield* HttpClientRequest.post(`${url}/v1/pair`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ code, deviceName: "Smoke" }),
      HttpClient.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Paired)),
    );

    const issued = yield* cli(name, "agent-token", "smoke");
    const [agent = ""] = /mnl_agt_\S+/u.exec(issued) ?? [];

    assert.match(issued, /\.ts\.net:8443\/mcp/u, "the printed MCP URL is the public one");

    return { device: device.token, agent };
  });

const Prompt = Schema.Struct({ prompt: Schema.Struct({ sessionId: Schema.String }) });

const sendNote = (url: string, token: string) =>
  Effect.gen(function* () {
    const form = new FormData();

    const meta = yield* jsonText({
      clientId: "smoke-0001",
      kind: "page",
      target: { pageKey: "pk_smoke", projectKey: "notes" },
      page: { fileKind: "NOTE", page: 0 },
    });

    form.set("meta", meta);
    form.set("image", new Blob([new Uint8Array(locusWireframePng())]), "page.png");

    const sent = yield* HttpClientRequest.post(`${url}/v1/device/prompts`).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.bodyFormData(form),
      HttpClient.execute,
    );

    assert.equal(sent.status, 202);

    const { prompt } = yield* HttpClientResponse.schemaBodyJson(Prompt)(sent);

    return prompt.sessionId;
  });

const mcpClient = (url: string, token: string) =>
  Effect.acquireRelease(
    Effect.promise(() => {
      const client = new Client({ name: "docker-smoke", version: "1.0.0" });

      const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      });

      return client.connect(transport).then(() => client);
    }),
    (client) => Effect.promise(() => client.close()),
  );

const Content = Schema.Struct({ content: Schema.Array(Schema.Struct({ type: Schema.String })) });

const Published = Schema.Struct({
  structuredContent: Schema.Struct({ documentId: Schema.String }),
});

const TITLE = "Smoke";

/** An MCP client reads the note's image and publishes an answer; the document's id. */
const answer = (url: string, token: string, sessionId: string) =>
  Effect.gen(function* () {
    const client = yield* mcpClient(url, token);

    const read = yield* Effect.promise(() =>
      client.callTool({ name: "manual_annotations", arguments: { sessionId } }),
    );

    const { content } = yield* Schema.decodeUnknownEffect(Content)(read);

    assert.equal(Arr.filter(content, (item) => item.type === "image").length, 1);

    const published = yield* Effect.promise(() =>
      client.callTool({
        name: "manual_publish",
        arguments: {
          sessionId,
          title: TITLE,
          sections: [
            { id: "list", title: "Expenses", body: "- Coffee 3.20\n- Train 12.00" },
            GLYPH_SECTION,
          ],
        },
      }),
    );

    const { structuredContent } = yield* Schema.decodeUnknownEffect(Published)(published);

    return structuredContent.documentId;
  });

/** A section of revision 1 as the Nomad gets it. */
const sectionPng = (url: string, token: string, documentId: string, section: string) =>
  Effect.gen(function* () {
    const png = yield* HttpClientRequest.get(
      `${url}/v1/device/documents/${documentId}/revisions/1/sections/${section}.png`,
    ).pipe(HttpClientRequest.bearerToken(token), HttpClient.execute);

    assert.equal(png.status, 200);

    const bytes = yield* png.arrayBuffer;

    return new Uint8Array(bytes);
  });

/**
 * The document's text is really there. Without a font only rules are drawn (about 3800 dark
 * pixels), so the second section is checked glyph by glyph, accents and € included, off the rules.
 */
const assertRendered = (url: string, token: string, documentId: string) =>
  Effect.gen(function* () {
    const list = yield* sectionPng(url, token, documentId, "list");
    const dark = Arr.filter(Arr.fromIterable(decodePng(list).px), (px) => px < 96);

    assert.ok(dark.length > 6_000, `text is drawn (${dark.length} dark pixels)`);

    const glyphs = yield* sectionPng(url, token, documentId, GLYPH_SECTION.id);

    assertGlyphsDrawn(glyphs, { docTitle: TITLE, documentId, revision: 1 });
  });

/** Not root, no writable root filesystem, nothing in /app but the runtime. */
const assertConfined = (name: string) =>
  Effect.gen(function* () {
    const user = yield* docker("exec", name, "id", "-u");
    const write = yield* attempt("exec", name, "touch", "/app/probe");
    const config = yield* attempt("exec", name, "sh", "-c", `echo >> ${CONTAINER.configFile}`);
    const files = yield* docker("exec", name, "ls", "-A", "/app");
    const volume = yield* docker("exec", name, "stat", "-c", "%u %a", CONTAINER.dataDir);

    assert.equal(user, "1000");
    assert.deepEqual(
      [write.ok, config.ok],
      [false, false],
      "root filesystem and config are read-only",
    );
    assert.deepEqual(Str.split(files, "\n"), [
      "bin",
      "node_modules",
      "package.json",
      "skills",
      "src",
    ]);
    assert.equal(volume, "1000 700");
  });

const localEngine = Effect.gen(function* () {
  const host = yield* docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");

  assert.match(host, /^unix:\/\//u, `refusing a Docker engine that is not local: ${host}`);
});

const platform = Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  SecureRandom.layerWebCrypto,
);

describe("the container on a local Docker engine", () => {
  it("serves a tablet and an MCP client, confined, and keeps its data across an update", () =>
    Effect.gen(function* () {
      yield* localEngine;

      const box = yield* sandbox;

      const before = yield* Effect.scoped(
        Effect.gen(function* () {
          const name = `${box}-a`;

          yield* running(box, name);

          const url = yield* ready(name);

          yield* assertConfined(name);

          const tokens = yield* credentials(name, url);
          const sessionId = yield* sendNote(url, tokens.device);
          const documentId = yield* answer(url, tokens.agent, sessionId);

          yield* assertRendered(url, tokens.device, documentId);
          yield* docker("stop", name);

          const exitCode = yield* inspect(name, "{{.State.ExitCode}}");

          assert.equal(exitCode, "0", "stops cleanly");

          return { tokens, documentId };
        }),
      );

      // An update: a new container on the same volume.
      const name = `${box}-b`;

      yield* running(box, name);

      const url = yield* ready(name);

      yield* assertRendered(url, before.tokens.device, before.documentId);
    }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise));

  it("refuses the machine's own network", () =>
    Effect.gen(function* () {
      yield* localEngine;

      const ran = yield* attempt("run", "--rm", "--network", "host", IMAGE);

      assert.equal(ran.ok, false);
      assert.match(ran.stderr, /not with --network host/u);
    }).pipe(Effect.provide(platform), Effect.runPromise));
});
