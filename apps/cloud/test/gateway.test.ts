import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { jsonResponse } from "manual/src/api/web.ts";
import { AppError } from "manual/src/core/errors.ts";
import { sha256 } from "manual/src/core/ids.ts";

import { Gateway } from "../src/gateway/gateway.ts";
import { Spaces } from "../src/gateway/spaces.ts";
import { gatewayWorkerProps } from "../src/gateway/worker.ts";
import { OPERATOR_TOKEN } from "./fixtures/stack.ts";

/** The public door with nothing behind it: what it refuses before, and when, a space is asked. */

const unreachable = Effect.fail(
  new AppError({ status: 503, code: "space_unavailable", message: "Synthetic outage" }),
);

const noSpaces = {
  fetch: () => unreachable,
  list: unreachable,
  create: () => unreachable,
  replaceSettings: () => unreachable,
  createInvite: () => unreachable,
  listInvites: unreachable,
  revokeInvite: () => unreachable,
  beginInviteRegistration: () => unreachable,
  consumeRegistrationChallenge: () => unreachable,
  completeInvite: () => unreachable,
  beginPasskeyLogin: unreachable,
  consumePasskeyLoginChallenge: () => unreachable,
  isProvisioned: () => unreachable,
  provisionWithPasskey: () => unreachable,
  verifyPasskeyLogin: () => unreachable,
  beginRecovery: () => unreachable,
  completeRecovery: () => unreachable,
  beginNewRecoveryKey: () => unreachable,
  completeNewRecoveryKey: () => unreachable,
  inspectSession: () => unreachable,
  revokeSession: () => unreachable,
  revokeGrantBySession: () => unreachable,
  issueAuthCode: () => unreachable,
  exchangeAuthCode: () => unreachable,
  exchangeRefreshToken: () => unreachable,
  revokeOAuthToken: () => unreachable,
  createPairingCode: () => unreachable,
  createAgentToken: () => unreachable,
  listCredentials: () => unreachable,
  revokeCredential: () => unreachable,
};

const NoSpaces = Layer.succeed(Spaces, noSpaces);

const settings = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    MANUAL_OPERATOR_TOKEN_SHA256: sha256(OPERATOR_TOKEN),
    MANUAL_PUBLIC_URL: "https://manual.example.com",
  }),
);

const platform = Gateway.layer.pipe(Layer.provide(NoSpaces), Layer.provide(settings));

/** Checks the statuses of these requests, one after the other. */
const check = (requests: ReadonlyArray<Request>, expected: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const gateway = yield* Gateway;

    const statuses = yield* Effect.forEach(
      requests,
      (request) => Effect.map(gateway.handle(request), (response) => response.status),
      { concurrency: 1 },
    );

    assert.deepEqual(statuses, expected);
  }).pipe(Effect.provide(platform), Effect.runPromise);

const get = (url: string, token: string) =>
  new Request(url, { headers: { authorization: `Bearer ${token}` } });

describe("The gateway", () => {
  it("serves the public homepage and legal pages without cookies or scripts", () =>
    Effect.gen(function* () {
      const gateway = yield* Gateway;

      const publicPage = Effect.fn(function* (path: string) {
        const response = yield* gateway.handle(new Request(`https://manual.example.com${path}`));

        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
        assert.equal(response.headers.has("set-cookie"), false);

        const html = yield* Effect.promise(() => response.text());

        assert.doesNotMatch(html, /<script/u);
        assert.match(html, /href="\/privacy">Privacy</u);
        assert.match(html, /href="\/terms">Terms</u);
        assert.match(html, /href="https:\/\/github\.com\/LeonardoTrapani\/manual">Source</u);

        return html;
      });

      const home = yield* publicPage("/");

      assert.match(home, /href="\/signin">Sign in</u);
      assert.doesNotMatch(home, /id="workspace-title"/u);

      const privacy = yield* publicPage("/privacy");
      const terms = yield* publicPage("/terms");

      assert.match(privacy, /<h1[^>]*>Privacy policy<\/h1>/u);
      assert.match(terms, /<h1[^>]*>Terms of use<\/h1>/u);
      assert.match(privacy, /Last updated: 17 December 2026/u);
      assert.match(terms, /Last updated: 17 December 2026/u);
    }).pipe(Effect.provide(platform), Effect.runPromise));

  it("answers over HTTPS only, except on this machine", () => {
    const urls = [
      "http://manual.example.com/v1/health",
      "http://127.0.0.1.example.com/v1/health",
      "https://manual.example.com/v1/health",
      "http://127.0.0.1:1337/v1/health",
    ];

    return check(
      Arr.map(urls, (url) => new Request(url)),
      [403, 403, 200, 200],
    );
  });

  it("tells an old T3 connector, and an operator who asks for its token, that it was removed", () =>
    Effect.gen(function* () {
      const gateway = yield* Gateway;

      const requests = [
        get("https://manual.example.com/v1/connector/deliveries", "mnl_con_x.7K2M9Q"),
        new Request("https://manual.example.com/v1/admin/spaces/7K2M9Q/connector-tokens", {
          method: "POST",
          headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
          body: '{"name":"x"}',
        }),
      ];

      const answers = yield* Effect.forEach(
        requests,
        (request) =>
          Effect.flatMap(gateway.handle(request), (response) =>
            Effect.map(
              Effect.promise(() => response.json()),
              (body) => ({ status: response.status, body }),
            ),
          ),
        { concurrency: 1 },
      );

      assert.deepEqual(
        answers,
        Arr.replicate(
          {
            status: 410,
            body: {
              error: {
                code: "connector_removed",
                message:
                  "T3 connector support was removed in 0.1.0-alpha.2. Connect T3 Code as a normal MCP client at https://manual.example.com/mcp.",
              },
            },
          },
          2,
        ),
      );
    }).pipe(Effect.provide(platform), Effect.runPromise));

  it("knows no operator route with something after it", () => {
    const space = "/v1/admin/spaces/7K2M9Q";

    const headers = { authorization: `Bearer ${OPERATOR_TOKEN}` };
    const body = '{"name":"x","label":"x","projects":[{"key":"locus","label":"Locus"}]}';

    const bare = (method: string, path: string) =>
      new Request(`https://manual.example.com${path}`, { method, headers });

    const sent = (method: string, path: string) =>
      new Request(`https://manual.example.com${path}`, { method, headers, body });

    // 503: the route exists, and there is no space behind it here.
    return check(
      [
        sent("POST", `${space}/pairing-codes`),
        bare("DELETE", `${space}/credentials/dev_x`),
        sent("POST", `${space}/pairing-codes/x`),
        sent("POST", `${space}/agent-tokens/x`),
        sent("POST", `${space}/connector-tokens/x`),
        bare("GET", `${space}/credentials/x`),
        bare("DELETE", `${space}/credentials`),
        bare("DELETE", `${space}/credentials/dev_x/x`),
        sent("PUT", `${space}/`),
        sent("POST", "/v1/admin/spaces/"),
      ],
      [503, 503, ...Arr.replicate(404, 8)],
    );
  });

  it("takes a declared length that is no length as none", () =>
    check(
      Arr.map(
        ["-5", "-0", "1e999", "many", "1.5"],
        (length) =>
          new Request("https://manual.example.com/v1/pair", {
            method: "POST",
            body: '{"code":"nonsense","deviceName":"Nomad"}',
            headers: { "content-length": length },
          }),
      ),
      // The code is read, and wrong: not a 500.
      Arr.replicate(401, 5),
    ));

  it("says 503, which clients retry, when a space can not be reached", () =>
    check(
      [
        get("https://manual.example.com/v1/device/projects", "mnl_dev_x.7K2M9Q"),
        get("https://manual.example.com/v1/admin/spaces", OPERATOR_TOKEN),
        get("https://manual.example.com/v1/device/projects", "mnl_dev_x"),
      ],
      [503, 503, 401],
    ));

  it("redirects non-canonical hosts except for the device and file API", () => {
    const aliasOrigin = "https://manual.ciao-d0a.workers.dev";
    const canonicalOrigin = "https://manual.example.com";

    const deviceSpace = Layer.succeed(Spaces, {
      ...noSpaces,
      fetch: (_space, request) => {
        const { pathname } = new URL(request.url);

        if (pathname === "/v1/device/documents/doc_1/revisions/1") {
          return jsonResponse({
            revision: {
              documentId: "doc_1",
              revision: 1,
              sections: [
                { id: "intro", png: "/v1/device/documents/doc_1/revisions/1/sections/intro.png" },
              ],
              pdf: "/v1/device/documents/doc_1/revisions/1/review.pdf",
            },
          });
        }

        if (Str.startsWith("/v1/files/")(pathname)) {
          return Effect.succeed(
            new Response("%PDF-1.7\n%%EOF\n", {
              status: 200,
              headers: { "content-type": "application/pdf" },
            }),
          );
        }

        return unreachable;
      },
    });

    const aliasPlatform = Gateway.layer.pipe(Layer.provide(deviceSpace), Layer.provide(settings));

    return Effect.gen(function* () {
      const gateway = yield* Gateway;

      const redirects = [
        new Request(`${aliasOrigin}/.well-known/oauth-authorization-server`),
        new Request(`${aliasOrigin}/?next=plans`),
        new Request(`${aliasOrigin}/privacy`),
        new Request(`${aliasOrigin}/terms`),
        new Request(`${aliasOrigin}/mcp`, { method: "POST" }),
        get(`${aliasOrigin}/v1/admin/spaces`, OPERATOR_TOKEN),
      ];

      const expectedLocations = [
        `${canonicalOrigin}/.well-known/oauth-authorization-server`,
        `${canonicalOrigin}/?next=plans`,
        `${canonicalOrigin}/privacy`,
        `${canonicalOrigin}/terms`,
        `${canonicalOrigin}/mcp`,
        `${canonicalOrigin}/v1/admin/spaces`,
      ];

      const redirectResponses = yield* Effect.forEach(
        redirects,
        (request) => gateway.handle(request),
        { concurrency: 1 },
      );

      Arr.forEach(redirectResponses, (response, idx) => {
        assert.equal(response.status, 308);
        assert.equal(response.headers.get("location"), expectedLocations[idx]);
      });

      const health = yield* gateway.handle(new Request(`${aliasOrigin}/v1/health`));
      const healthBody = yield* Effect.promise(() => health.text());

      assert.equal(health.status, 200);
      assert.equal(Str.includes(canonicalOrigin)(healthBody), false);

      const deviceRes = yield* gateway.handle(
        get(`${aliasOrigin}/v1/device/documents/doc_1/revisions/1`, "mnl_dev_x.7K2M9Q"),
      );

      const deviceBody = yield* Effect.promise(() => deviceRes.text());

      assert.equal(deviceRes.status, 200);
      assert.equal(
        Str.includes("/v1/device/documents/doc_1/revisions/1/sections/intro.png")(deviceBody),
        true,
      );
      assert.equal(Str.includes(canonicalOrigin)(deviceBody), false);

      const fileRes = yield* gateway.handle(new Request(`${aliasOrigin}/v1/files/mnl_dl_x.7K2M9Q`));

      assert.equal(fileRes.status, 200);

      // Under alchemy dev (loopback workerUrl), non-canonical host redirect stays disabled.
      const devMetadata = yield* gateway.handle(
        new Request(`${aliasOrigin}/.well-known/oauth-authorization-server`),
        Option.some("http://localhost:1337"),
      );

      assert.equal(devMetadata.status, 200);
    }).pipe(Effect.provide(aliasPlatform), Effect.runPromise);
  });
});

describe("Gateway worker props", () => {
  const resolveProps = (env: Readonly<Record<string, string>>, dev = false) => {
    const withConfig = Effect.provideService(
      gatewayWorkerProps,
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(env),
    );

    return dev
      ? Effect.provideService(withConfig, AlchemyContext, {
          dotAlchemy: ".alchemy",
          dev: true,
          adopt: false,
        })
      : withConfig;
  };

  it("attaches domain for a custom hostname and omits it for workers.dev or alchemy dev", () =>
    Effect.gen(function* () {
      const custom = yield* resolveProps({
        MANUAL_WORKER_NAME: "manual",
        MANUAL_PUBLIC_URL: "https://manual.leotrapani.com",
      });

      assert.equal(custom.name, "manual");
      assert.deepEqual(custom.workersDev, { enabled: true, previewsEnabled: false });
      assert.equal("domain" in custom ? custom.domain : undefined, "manual.leotrapani.com");

      const workersDev = yield* resolveProps({
        MANUAL_WORKER_NAME: "manual",
        MANUAL_PUBLIC_URL: "https://manual.ciao-d0a.workers.dev",
      });

      assert.equal("domain" in workersDev, false);
      assert.deepEqual(workersDev.workersDev, { enabled: true, previewsEnabled: false });

      const devMode = yield* resolveProps(
        {
          MANUAL_WORKER_NAME: "manual",
          MANUAL_PUBLIC_URL: "https://manual.leotrapani.com",
        },
        true,
      );

      assert.equal("domain" in devMode, false);

      // Inside workerd at runtime AlchemyContext is absent, so a loopback MANUAL_PUBLIC_URL must
      // still decode cleanly and omit domain.
      const loopbackRuntime = yield* resolveProps({
        MANUAL_PUBLIC_URL: "http://localhost:1338",
      });

      assert.equal("domain" in loopbackRuntime, false);
    }).pipe(Effect.runPromise));
});
