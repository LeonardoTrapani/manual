import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Clock, Deferred, Duration, Effect, Exit, Layer, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import { Mac, SecureRandom } from "effect/crypto";
import { Base64 } from "effect/encoding";
import * as Str from "effect/String";
import { Webhook } from "standardwebhooks";

import { jsonText, parseJson } from "../src/core/json.ts";
import {
  parseAllowedOrigins,
  postWebhook,
  validateCallbackUrl,
  type WebhookFetch,
} from "../src/mcp/eventEgress.ts";
import {
  decodeWebhookSecret,
  signWebhookPayload,
  timingSafeStringEqual,
} from "../src/mcp/eventSigning.ts";

const ALLOWED = new Set(["https://hooks.receiver.example", "https://events.other.example"]);

const secretOfBytes = (size: number, fill = 0x42): string =>
  `whsec_${Base64.encode(new Uint8Array(size).fill(fill))}`;

const macLayer = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

const runMac = <A, E>(program: Effect.Effect<A, E, Mac.Mac>) =>
  program.pipe(Effect.provide(macLayer), Effect.runPromise);

describe("MCP event egress policy", () => {
  it("parses MANUAL_EVENT_ORIGINS strictly and turns events off when empty", () => {
    const empty = parseAllowedOrigins("");
    const spaces = parseAllowedOrigins("   ");

    assert.ok(Result.isSuccess(empty));
    assert.equal(empty.success.size, 0);
    assert.ok(Result.isSuccess(spaces));
    assert.equal(spaces.success.size, 0);

    const valid = parseAllowedOrigins(
      " https://HOOKS.Receiver.Example , https://events.other.example ",
    );

    assert.ok(Result.isSuccess(valid));
    assert.deepEqual(Arr.fromIterable(valid.success), [
      "https://hooks.receiver.example",
      "https://events.other.example",
    ]);

    const invalidEntries = [
      "http://hooks.receiver.example",
      "https://hooks.receiver.example/",
      "https://hooks.receiver.example/cb",
      "https://hooks.receiver.example?a=1",
      "https://hooks.receiver.example#frag",
      "https://hooks.receiver.example:8443",
      "https://user:pass@hooks.receiver.example",
      "https://127.0.0.1",
      "https://[::1]",
      "https://localhost",
      "https://printer.local",
      "https://metadata.google.internal",
      "https://intranet",
      "https://hooks.receiver.example,",
    ];

    Arr.forEach(invalidEntries, (raw) => {
      assert.ok(Result.isFailure(parseAllowedOrigins(raw)), `should reject ${raw}`);
    });
  });

  it("allows exact origins on default port 443 and rejects lookalikes, IPs, local names, ports, userinfo and fragments", () => {
    const ok = [
      "https://hooks.receiver.example/mcp-events/cb_1",
      "https://HOOKS.RECEIVER.EXAMPLE/cb?x=1",
      "https://hooks.receiver.example:443/cb",
      "https://events.other.example/",
    ];

    Arr.forEach(ok, (url) => {
      assert.ok(Result.isSuccess(validateCallbackUrl(url, ALLOWED)), `should allow ${url}`);
    });

    const cases: ReadonlyArray<readonly [string, string]> = [
      // Off-list origins
      ["https://unrelated.example/cb", "origin_not_allowed"],
      // Lookalike hosts
      ["https://hooks.receiver.example.evil.com/cb", "origin_not_allowed"],
      ["https://evil-hooks.receiver.example/cb", "origin_not_allowed"],
      ["https://sub.hooks.receiver.example/cb", "origin_not_allowed"],
      ["https://h\u043e\u043eks.receiver.example/cb", "origin_not_allowed"],
      // Insecure schemes
      ["http://hooks.receiver.example/cb", "insecure_scheme"],
      ["file:///etc/passwd", "insecure_scheme"],
      // Odd ports
      ["https://hooks.receiver.example:8443/cb", "port_not_allowed"],
      ["https://hooks.receiver.example:80/cb", "port_not_allowed"],
      ["https://hooks.receiver.example:444/cb", "port_not_allowed"],
      ["https://hooks.receiver.example:/cb", "port_not_allowed"],
      // Userinfo
      ["https://user:pass@hooks.receiver.example/cb", "userinfo_not_allowed"],
      ["https://user@hooks.receiver.example/cb", "userinfo_not_allowed"],
      ["https://@hooks.receiver.example/cb", "userinfo_not_allowed"],
      ["https://hooks.receiver.example@evil.example/cb", "userinfo_not_allowed"],
      // Fragments (including empty `#`)
      ["https://hooks.receiver.example/cb#section", "fragment_not_allowed"],
      ["https://hooks.receiver.example/cb#", "fragment_not_allowed"],
      // IP literals (v4, v6, integer, hex, octal, v4-mapped v6)
      ["https://93.184.216.34/cb", "ip_literal_not_allowed"],
      ["https://127.0.0.1/cb", "ip_literal_not_allowed"],
      ["https://[::1]/cb", "ip_literal_not_allowed"],
      ["https://[2001:db8::1]/cb", "ip_literal_not_allowed"],
      ["https://[::ffff:127.0.0.1]/cb", "ip_literal_not_allowed"],
      ["https://2130706433/cb", "ip_literal_not_allowed"],
      ["https://0x7f000001/cb", "ip_literal_not_allowed"],
      ["https://0177.0.0.1/cb", "ip_literal_not_allowed"],
      // Local names and trailing dot
      ["https://localhost/cb", "local_host_not_allowed"],
      ["https://api.localhost/cb", "local_host_not_allowed"],
      ["https://device.local/cb", "local_host_not_allowed"],
      ["https://metadata.google.internal/cb", "local_host_not_allowed"],
      ["https://box.localdomain/cb", "local_host_not_allowed"],
      ["https://router.home.arpa/cb", "local_host_not_allowed"],
      ["https://intranet/cb", "local_host_not_allowed"],
      ["https://hooks.receiver.example./cb", "local_host_not_allowed"],
      // Malformed / whitespace
      ["", "invalid_url"],
      ["https://hooks.receiver.example/cb\n", "invalid_url"],
      ["not-a-url", "invalid_url"],
    ];

    Arr.forEach(cases, ([url, expected]) => {
      const checked = validateCallbackUrl(url, ALLOWED);

      assert.ok(Result.isFailure(checked), `expected failure for ${url}`);
      assert.equal(checked.failure, expected, `wrong reason for ${url}`);
    });
  });

  it("refuses redirects, enforces timeouts and caps response size without calling fetch for bad URLs", () =>
    Effect.gen(function* () {
      const ctx = yield* Effect.context<never>();
      const runP = Effect.runPromiseWith(ctx);
      let calls = 0;

      const refusedFetch: WebhookFetch = () => {
        calls += 1;

        return runP(Effect.succeed(new Response("ok")));
      };

      const bad = yield* Effect.result(
        postWebhook({
          url: "https://127.0.0.1/cb",
          allowedOrigins: ALLOWED,
          headers: {},
          body: "{}",
          timeout: Duration.seconds(1),
          maxResponseBytes: 1024,
          readResponseBody: true,
          fetchImpl: refusedFetch,
        }),
      );

      assert.ok(Result.isFailure(bad));
      assert.equal(bad.failure.reason, "ip_literal_not_allowed");
      assert.equal(calls, 0);

      yield* Effect.forEach(
        [301, 302, 307, 308],
        (status) =>
          Effect.gen(function* () {
            let seenRedirect: Option.Option<NonNullable<RequestInit["redirect"]>> = Option.none();

            const redirectFetch: WebhookFetch = (_url, init) => {
              seenRedirect = Option.fromUndefinedOr(init.redirect);

              return runP(
                Effect.succeed(
                  new Response(null, {
                    status,
                    headers: { location: "https://hooks.receiver.example/x" },
                  }),
                ),
              );
            };

            const redirected = yield* Effect.result(
              postWebhook({
                url: "https://hooks.receiver.example/cb",
                allowedOrigins: ALLOWED,
                headers: {},
                body: "{}",
                timeout: Duration.seconds(1),
                maxResponseBytes: 1024,
                readResponseBody: true,
                fetchImpl: redirectFetch,
              }),
            );

            assert.ok(Option.contains(seenRedirect, "manual"));
            assert.ok(Result.isFailure(redirected));
            assert.equal(redirected.failure.reason, "redirect_not_allowed");
          }),
        { concurrency: 1 },
      );

      // Timeout
      const aborted = yield* Deferred.make<boolean>();

      const hangingFetch: WebhookFetch = (_url, init) =>
        runP(
          Effect.callback<Response>((resume) => {
            init.signal?.addEventListener("abort", () => {
              Deferred.doneUnsafe(aborted, Exit.succeed(true));
              resume(Effect.die("aborted"));
            });
          }),
        );

      const timedOut = yield* Effect.result(
        postWebhook({
          url: "https://hooks.receiver.example/cb",
          allowedOrigins: ALLOWED,
          headers: {},
          body: "{}",
          timeout: Duration.millis(40),
          maxResponseBytes: 1024,
          readResponseBody: true,
          fetchImpl: hangingFetch,
        }),
      );

      assert.ok(Result.isFailure(timedOut));
      assert.equal(timedOut.failure.reason, "timeout");
      const wasAborted = yield* Deferred.await(aborted);

      assert.equal(wasAborted, true);

      // Response cap
      const hugeFetch: WebhookFetch = () =>
        runP(Effect.succeed(new Response(Str.repeat(2048)("x"), { status: 200 })));

      const tooBig = yield* Effect.result(
        postWebhook({
          url: "https://hooks.receiver.example/cb",
          allowedOrigins: ALLOWED,
          headers: {},
          body: "{}",
          timeout: Duration.seconds(1),
          maxResponseBytes: 256,
          readResponseBody: true,
          fetchImpl: hugeFetch,
        }),
      );

      assert.ok(Result.isFailure(tooBig));
      assert.equal(tooBig.failure.reason, "response_too_large");
    }).pipe(Effect.runPromise));
});

describe("Standard Webhooks secret validation and signing", () => {
  it("enforces whsec_ prefix, canonical base64 and 24..64 byte keys", () => {
    const ok24 = decodeWebhookSecret(secretOfBytes(24));
    const ok32 = decodeWebhookSecret(secretOfBytes(32));
    const ok64 = decodeWebhookSecret(secretOfBytes(64));

    assert.ok(Result.isSuccess(ok24));
    assert.ok(Result.isSuccess(ok32));
    assert.ok(Result.isSuccess(ok64));

    const encoded25 = Base64.encode(new Uint8Array(25).fill(0));

    const invalid = [
      Base64.encode(new Uint8Array(32).fill(1)),
      "whsec_",
      "whsec_not-valid-base64!",
      secretOfBytes(23),
      secretOfBytes(65),
      // Non-canonical trailing padding bit
      `whsec_${Str.slice(0, encoded25.length - 3)(encoded25)}B==`,
    ];

    Arr.forEach(invalid, (secret) => {
      const result = decodeWebhookSecret(secret);

      assert.ok(Result.isFailure(result), `expected failure for secret of len ${secret.length}`);
      assert.ok(!Str.includes(secret)(result.failure), "error message must never echo the secret");
    });
  });

  it("matches the independent standardwebhooks verifier for single and rotated keys", () =>
    runMac(
      Effect.gen(function* () {
        const mac = yield* Mac.Mac;
        const oldSecret = secretOfBytes(32, 0x11);
        const newSecret = secretOfBytes(32, 0x22);
        const otherSecret = secretOfBytes(32, 0x33);
        const oldKey = Result.getOrThrow(decodeWebhookSecret(oldSecret));
        const newKey = Result.getOrThrow(decodeWebhookSecret(newSecret));
        const eventId = "evt_test_12345";
        const now = yield* Clock.currentTimeMillis;
        const timestampSeconds = Math.floor(now / 1000);
        const payload = { eventId, name: "annotation.created", data: { count: 1 } };
        const body = yield* jsonText(payload);
        const expected = yield* parseJson(body);

        const singleSig = yield* signWebhookPayload(mac, {
          eventId,
          timestampSeconds,
          body,
          secrets: [newKey],
        });

        const singleHeaders = {
          "webhook-id": eventId,
          "webhook-timestamp": String(timestampSeconds),
          "webhook-signature": singleSig,
        };

        assert.deepEqual(new Webhook(newSecret).verify(body, singleHeaders), expected);
        assert.throws(() => new Webhook(oldSecret).verify(body, singleHeaders));

        // Space-separated dual signature during rotation window.
        const rotatedSig = yield* signWebhookPayload(mac, {
          eventId,
          timestampSeconds,
          body,
          secrets: [newKey, oldKey],
        });

        const rotatedHeaders = {
          "webhook-id": eventId,
          "webhook-timestamp": String(timestampSeconds),
          "webhook-signature": rotatedSig,
        };

        assert.deepEqual(new Webhook(newSecret).verify(body, rotatedHeaders), expected);
        assert.deepEqual(new Webhook(oldSecret).verify(body, rotatedHeaders), expected);
        assert.throws(() => new Webhook(otherSecret).verify(body, rotatedHeaders));

        // Keep Schema reference tidy if unused.
        assert.ok(Schema.is(Schema.String)(body));
      }),
    ));

  it("compares challenges in constant time", () => {
    assert.equal(timingSafeStringEqual("abc-123", "abc-123"), true);
    assert.equal(timingSafeStringEqual("abc-123", "abc-124"), false);
    assert.equal(timingSafeStringEqual("abc-123", "abc-1234"), false);
    assert.equal(timingSafeStringEqual("", "a"), false);
  });
});
