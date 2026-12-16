import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigProvider, Effect, Layer } from "effect";
import * as Arr from "effect/Array";
import { AppError } from "manual/src/core/errors.ts";
import { sha256 } from "manual/src/core/ids.ts";

import { Gateway } from "../src/gateway/gateway.ts";
import { Spaces } from "../src/gateway/spaces.ts";
import { OPERATOR_TOKEN } from "./fixtures/stack.ts";

/** The public door with nothing behind it: what it refuses before, and when, a space is asked. */

const unreachable = Effect.fail(
  new AppError({ status: 503, code: "space_unavailable", message: "Synthetic outage" }),
);

const NoSpaces = Layer.succeed(Spaces, {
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
  createConnectorToken: () => unreachable,
  listCredentials: () => unreachable,
  revokeCredential: () => unreachable,
});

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
});
