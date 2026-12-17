// Loopback-only synthetic Google OIDC interceptor for local workerd tests.
//
// Activated only when `MANUAL_MOCK_GOOGLE=1` AND the Worker is serving a loopback origin.
// Serves WebCrypto RS256 JWKS at `www.googleapis.com/oauth2/v3/certs` and token exchange at
// `oauth2.googleapis.com/token`, and fails closed on any other Google host so tests never
// contact real Google.

import { DateTime, Option, Predicate, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import * as Str from "effect/String";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";

const MOCK_KID = "mock-google-rs256-1";

const JsonString = Schema.fromJsonString(Schema.Json);

const encodeJsonText = (value: Schema.Json): string =>
  Option.getOrElse(Schema.encodeOption(JsonString)(value), () => "{}");

type SubtleKey = Parameters<typeof crypto.subtle.sign>[1];

type FetchInput = Parameters<typeof globalThis.fetch>[0];

type FetchInit = Parameters<typeof globalThis.fetch>[1];

interface PublicJwk {
  readonly kty: string;
  readonly n: string;
  readonly e: string;
  readonly kid: string;
  readonly alg: string;
  readonly use: string;
}

interface KeyMaterial {
  readonly privateKey: SubtleKey;
  readonly publicJwk: PublicJwk;
}

const encodeSegment = (value: Schema.Json): string =>
  Base64Url.encode(new TextEncoder().encode(encodeJsonText(value)));

let cachedKeys: Option.Option<Promise<KeyMaterial>> = Option.none();

const getKeys = (): Promise<KeyMaterial> => {
  if (Option.isSome(cachedKeys)) return cachedKeys.value;

  const created = crypto.subtle
    .generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )
    .then((pair) => {
      if (!("publicKey" in pair) || !("privateKey" in pair)) {
        return Promise.reject(new Error("Expected RSASSA-PKCS1-v1_5 CryptoKeyPair"));
      }

      return crypto.subtle.exportKey("jwk", pair.publicKey).then((rawJwk): KeyMaterial => {
        const jwk = Predicate.isObject(rawJwk) ? rawJwk : {};
        const kty = "kty" in jwk && Predicate.isString(jwk.kty) ? jwk.kty : "RSA";
        const n = "n" in jwk && Predicate.isString(jwk.n) ? jwk.n : "";
        const e = "e" in jwk && Predicate.isString(jwk.e) ? jwk.e : "";

        return {
          privateKey: pair.privateKey,
          publicJwk: {
            kty,
            n,
            e,
            kid: MOCK_KID,
            alg: "RS256",
            use: "sig",
          },
        };
      });
    });

  cachedKeys = Option.some(created);

  return created;
};

const signRs256Jwt = (
  privateKey: SubtleKey,
  header: Schema.Json,
  payload: Schema.Json,
): Promise<string> => {
  const signingInput = `${encodeSegment(header)}.${encodeSegment(payload)}`;

  return crypto.subtle
    .sign({ name: "RSASSA-PKCS1-v1_5" }, privateKey, new TextEncoder().encode(signingInput))
    .then((sigBuf) => `${signingInput}.${Base64Url.encode(new Uint8Array(sigBuf))}`);
};

const jsonAnswer = (body: Schema.Json, status = 200): Response =>
  new Response(encodeJsonText(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const requestUrlString = (input: FetchInput): string => {
  if (Predicate.isString(input)) return input;

  if ("url" in input) return input.url;

  return input.href;
};

const readBodyText = (input: FetchInput, init?: FetchInit): Promise<string> => {
  if (Predicate.isString(init?.body)) return Promise.resolve(init.body);

  if (init?.body !== undefined && init.body !== null && "append" in init.body) {
    return Promise.resolve(init.body.toString());
  }

  if (!Predicate.isString(input) && "clone" in input) {
    return input.clone().text();
  }

  return Promise.resolve("");
};

const extractBasicCredentials = (authHeader: Option.Option<string>) => {
  if (Option.isNone(authHeader) || !Str.startsWith("Basic ")(authHeader.value)) {
    return Option.none<{ readonly clientId: string; readonly clientSecret: string }>();
  }

  const decoded = atob(Str.slice("Basic ".length)(authHeader.value));
  const sep = Str.indexOf(":")(decoded);

  if (Option.isNone(sep) || sep.value <= 0) {
    return Option.none<{ readonly clientId: string; readonly clientSecret: string }>();
  }

  return Option.some({
    clientId: decodeURIComponent(Str.takeLeft(decoded, sep.value)),
    clientSecret: decodeURIComponent(Str.slice(sep.value + 1)(decoded)),
  });
};

const slugOf = (rawName: string): string => {
  const cleaned = Str.replace(
    /^-|-$/g,
    "",
  )(Str.replace(/[^a-z0-9]+/g, "-")(Str.toLowerCase(rawName)));

  return cleaned.length > 0 ? cleaned : "user";
};

let installed = false;

/** Installs the loopback-only synthetic Google OIDC fetch wrapper (idempotent per isolate). */
export const installMockGoogleFetch = (expectedClientId: string, expectedClientSecret: string) => {
  if (installed) return;

  installed = true;

  const originalFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = (input: FetchInput, init?: FetchInit): Promise<Response> => {
    const urlStr = requestUrlString(input);
    const url = new URL(urlStr);

    if (urlStr === GOOGLE_CERTS_URL) {
      return getKeys().then(({ publicJwk }) =>
        jsonAnswer({
          keys: [
            {
              kty: publicJwk.kty,
              n: publicJwk.n,
              e: publicJwk.e,
              kid: publicJwk.kid,
              alg: publicJwk.alg,
              use: publicJwk.use,
            },
          ],
        }),
      );
    }

    if (urlStr === GOOGLE_TOKEN_URL) {
      return readBodyText(input, init).then((rawBody) => {
        const params = new URLSearchParams(rawBody);
        let effectiveClientId = params.get("client_id") ?? "";
        let effectiveClientSecret = params.get("client_secret") ?? "";
        const code = params.get("code") ?? "";

        const headers = new Headers(
          init?.headers ??
            (!Predicate.isString(input) && "headers" in input ? input.headers : undefined),
        );

        if (effectiveClientId === "") {
          const basic = extractBasicCredentials(Option.fromNullOr(headers.get("authorization")));

          if (Option.isSome(basic)) {
            effectiveClientId = basic.value.clientId;
            effectiveClientSecret = basic.value.clientSecret;
          }
        }

        if (
          effectiveClientId !== expectedClientId ||
          effectiveClientSecret !== expectedClientSecret
        ) {
          return jsonAnswer({ error: "invalid_client" }, 401);
        }

        if (!Str.startsWith("mock_code_")(code)) {
          return jsonAnswer({ error: "invalid_grant" }, 400);
        }

        const payloadPart = Str.slice("mock_code_".length)(code);
        const [userKey = "alice", noncePart] = Str.split("__nonce_")(payloadPart);
        // `Name#variant` is the same email under another Google account id (`sub`), as when a
        // Workspace address is given to someone else.
        const [rawName = "alice", variant = ""] = Str.split("#")(decodeURIComponent(userKey));
        const slug = slugOf(rawName);
        const sub = variant === "" ? `google-sub-${slug}` : `google-sub-${slug}-${slugOf(variant)}`;

        return getKeys().then(({ privateKey }) => {
          const nowSec = Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / 1000);

          const baseClaims = {
            iss: "https://accounts.google.com",
            aud: expectedClientId,
            iat: nowSec,
            exp: nowSec + 3600,
            sub,
            email: `${slug}@synthetic.invalid`,
            email_verified: true,
            name: rawName,
            picture: `https://synthetic.invalid/avatars/${slug}.png`,
          };

          const claims: Schema.Json =
            noncePart !== undefined && noncePart !== ""
              ? { ...baseClaims, nonce: noncePart }
              : baseClaims;

          return signRs256Jwt(privateKey, { alg: "RS256", kid: MOCK_KID, typ: "JWT" }, claims).then(
            (idToken) =>
              jsonAnswer({
                access_token: `mock_google_at_${slug}`,
                token_type: "Bearer",
                expires_in: 3600,
                scope: "openid email profile",
                id_token: idToken,
              }),
          );
        });
      });
    }

    if (
      url.hostname === "accounts.google.com" ||
      Str.endsWith(".google.com")(url.hostname) ||
      Str.endsWith(".googleapis.com")(url.hostname)
    ) {
      return Promise.reject(
        new Error(`Mock Google blocked unexpected outbound request to ${urlStr}`),
      );
    }

    return originalFetch(input, init);
  };
};
