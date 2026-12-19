// The three kinds of caller, each with what it really uses: the operator (admin routes), the tablet
// (docs/PROTOCOL.md, plain HTTP) and an agent (the official MCP SDK).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Match, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest, type HttpMethod } from "effect/http";
import { jsonText } from "manual/src/core/json.ts";
import { PLUGIN_RELEASE, PLUGIN_VERSION_HEADER } from "manual/src/protocol/device.ts";

import { OPERATOR_TOKEN } from "./stack.ts";

type Json = Readonly<Record<string, Schema.Json>>;

type Decodable = Schema.Top & Schema.Decoder<unknown>;

/** What a caller sees of an answer. */
export interface Answer {
  readonly status: number;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

interface Sent {
  readonly method?: HttpMethod.HttpMethod;
  readonly token?: string;
  readonly body?: string | FormData;
  readonly headers?: Readonly<Record<string, string>>;
}

export const request = (url: string, { body, method = "GET", token, headers = {} }: Sent = {}) =>
  Effect.gen(function* () {
    const bare = HttpClientRequest.setHeaders(HttpClientRequest.make(method)(url), headers);
    const named = token === undefined ? bare : HttpClientRequest.bearerToken(bare, token);

    const whole = Match.value(body).pipe(
      Match.when(Match.undefined, () => named),
      Match.when(Match.string, (text) => HttpClientRequest.bodyText(named, text)),
      Match.orElse((form) => HttpClientRequest.bodyFormData(named, form)),
    );

    const response = yield* HttpClient.execute(whole);
    const bytes = yield* response.arrayBuffer;

    return { status: response.status, bytes: new Uint8Array(bytes) } satisfies Answer;
  });

export const decoded = <S extends Decodable>(answer: Answer, schema: S) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(new TextDecoder().decode(answer.bytes));

const Failure = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });

/** The status and code of a refused request. */
export const refusal = (answer: Answer) =>
  Effect.map(decoded(answer, Failure), ({ error }) => [answer.status, error.code] as const);

// ------------------------------------------------------------------ operator

export const operator = (
  url: string,
  method: HttpMethod.HttpMethod,
  path: string,
  body?: Json,
  token = OPERATOR_TOKEN,
) =>
  Effect.gen(function* () {
    const hasBody =
      method === "POST" || method === "PUT" || (method === "DELETE" && body !== undefined);

    if (!hasBody) {
      return yield* request(`${url}/v1/admin${path}`, { method, token });
    }

    const text = yield* jsonText(body ?? {});

    return yield* request(`${url}/v1/admin${path}`, { method, token, body: text });
  });

const Created = Schema.Struct({ space: Schema.Struct({ id: Schema.String }) });

const Code = Schema.Struct({ code: Schema.String, expiresAt: Schema.String });

const Token = Schema.Struct({ id: Schema.String, token: Schema.String });

export const Paired = Schema.Struct({ deviceId: Schema.String, token: Schema.String });

export const PROJECT = { key: "locus", label: "Locus" };

export const createSpace = (url: string, label: string) =>
  operator(url, "POST", "/spaces", { label, projects: [PROJECT] }).pipe(
    Effect.flatMap((answer) => decoded(answer, Created)),
    Effect.map(({ space }) => space.id),
  );

export const pairingCode = (url: string, space: string) =>
  operator(url, "POST", `/spaces/${space}/pairing-codes`).pipe(
    Effect.flatMap((answer) => decoded(answer, Code)),
    Effect.map(({ code }) => code),
  );

export const pair = (url: string, code: string, headers: Readonly<Record<string, string>> = {}) =>
  Effect.flatMap(jsonText({ code, deviceName: "Nomad" }), (body) =>
    request(`${url}/v1/pair`, { method: "POST", body, headers }),
  );

export interface Provisioned {
  readonly space: string;
  readonly device: string;
  readonly deviceId: string;
  readonly agent: string;
}

/** A space with a paired tablet and an agent token, provisioned as docs/CLOUD.md says. */
export const provisioned = (url: string, label: string) =>
  Effect.gen(function* () {
    const space = yield* createSpace(url, label);
    const answer = yield* Effect.flatMap(pairingCode(url, space), (code) => pair(url, code));
    const device = yield* decoded(answer, Paired);
    const issued = yield* operator(url, "POST", `/spaces/${space}/agent-tokens`, { name: label });
    const agent = yield* decoded(issued, Token);

    return {
      space,
      device: device.token,
      deviceId: device.deviceId,
      agent: agent.token,
    } satisfies Provisioned;
  });

// ------------------------------------------------------------------ tablet

export const deviceGet = (
  url: string,
  token: string,
  path: string,
  headers: Readonly<Record<string, string>> = {},
) => request(`${url}/v1/device${path}`, { token, headers });

interface Note {
  readonly meta: Json;
  readonly image: Uint8Array;
  readonly page?: Uint8Array;
  readonly ink?: string;
}

const blob = (bytes: Uint8Array) => new Blob([new Uint8Array(bytes)], { type: "image/png" });

export const sendNote = (url: string, token: string, { image, ink, meta, page }: Note) =>
  Effect.gen(function* () {
    const form = new FormData();
    const text = yield* jsonText(meta);

    form.set("meta", text);
    form.set("image", blob(image), "image.png");

    if (page !== undefined) form.set("page", blob(page), "page.png");

    if (ink !== undefined) form.set("ink", ink);

    // The plugin's native multipart upload reports its version, as every device request does.
    return yield* request(`${url}/v1/device/prompts`, {
      method: "POST",
      token,
      body: form,
      headers: { [PLUGIN_VERSION_HEADER]: PLUGIN_RELEASE },
    });
  });

/** `meta` of a note on a blank page. */
export const pageNote = (clientId: string) => ({
  clientId,
  kind: "page",
  target: { pageKey: `pk_${clientId}`, projectKey: PROJECT.key },
  page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
});

// ------------------------------------------------------------------ agent

/** The SDK client, connected with an agent token, closed with the scope. */
export const mcpClient = (url: string, token: string) =>
  Effect.acquireRelease(
    Effect.promise(() => {
      const client = new Client({ name: "manual-cloud-smoke", version: "1.0.0" });

      const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      });

      return client.connect(transport).then(() => client);
    }),
    (client) => Effect.promise(() => client.close()),
  );

const Text = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

const Image = Schema.Struct({ type: Schema.Literal("image"), data: Schema.String });

const ToolOutput = Schema.Struct({ content: Schema.Array(Schema.Union([Text, Image])) });

/** Calls a tool: the JSON of its first text block, and the bytes of its images. */
export const call = <S extends Decodable>(client: Client, name: string, args: Json, schema: S) =>
  Effect.gen(function* () {
    const raw = yield* Effect.promise(() => client.callTool({ name, arguments: args }));
    const { content } = yield* Schema.decodeUnknownEffect(ToolOutput)(raw);
    const text = Option.getOrThrow(Arr.head(Arr.filter(content, Schema.is(Text))));
    const data = yield* Schema.decodeEffect(Schema.fromJsonString(schema))(text.text);
    const images = Arr.filter(content, Schema.is(Image));

    return { data, images: Arr.map(images, (image) => Buffer.from(image.data, "base64")) };
  });
