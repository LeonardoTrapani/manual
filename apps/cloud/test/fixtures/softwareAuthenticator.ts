// Reusable ES256 WebAuthn software authenticator for tests and local browser walkthroughs.
// Uses WebCrypto (P-256 + SHA-256) with zero Node crypto imports. Test code only.

import { Effect, Option, Predicate, Schema } from "effect";
import * as Arr from "effect/Array";
import { Base64Url } from "effect/encoding";
import * as Str from "effect/String";
import { jsonText } from "manual/src/core/json.ts";

/** The runtime's key, under whichever global types the importing package has. */
type Key = Parameters<typeof crypto.subtle.sign>[1];

interface KeyPair {
  readonly publicKey: Key;
  readonly privateKey: Key;
}

const encodeJson = (value: Schema.Json) => Effect.orDie(jsonText(value));

const decodeJwk = Schema.decodeUnknownOption(Schema.Struct({ x: Schema.String, y: Schema.String }));

/** Minimal canonical CBOR encoder for WebAuthn COSE keys and attestation objects. */
const cborUint = (major: number, value: number): Uint8Array => {
  const prefix = major << 5;

  if (value < 24) return Uint8Array.of(prefix | value);

  if (value < 0x100) return Uint8Array.of(prefix | 24, value);

  if (value < 0x10000) return Uint8Array.of(prefix | 25, value >> 8, value & 0xff);

  return Uint8Array.of(
    prefix | 26,
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  );
};

const cborInt = (value: number): Uint8Array =>
  value >= 0 ? cborUint(0, value) : cborUint(1, -1 - value);

const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = Arr.reduce(parts, 0, (sum, part) => sum + part.byteLength);
  const out = new Uint8Array(total);
  let offset = 0;

  Arr.forEach(parts, (part) => {
    out.set(part, offset);
    offset += part.byteLength;
  });

  return out;
};

const cborBytes = (bytes: Uint8Array): Uint8Array =>
  concatBytes([cborUint(2, bytes.byteLength), bytes]);

const cborText = (text: string): Uint8Array => {
  const bytes = new TextEncoder().encode(text);

  return concatBytes([cborUint(3, bytes.byteLength), bytes]);
};

const cborMap = (entries: ReadonlyArray<readonly [Uint8Array, Uint8Array]>): Uint8Array =>
  concatBytes([
    cborUint(5, entries.length),
    ...Arr.flatMap(entries, ([key, value]) => [key, value]),
  ]);

const toBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));

  copy.set(bytes);

  return copy;
};

const sha256Bytes = (data: Uint8Array) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.digest("SHA-256", toBuffer(data))),
    (digest) => new Uint8Array(digest),
  );

const sha256Text = (text: string) => sha256Bytes(new TextEncoder().encode(text));

const fromB64u = (encoded: string): Uint8Array => Buffer.from(encoded, "base64url");

const uint32BE = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  const view = new DataView(out.buffer);

  view.setUint32(0, value, false);

  return out;
};

const uint16BE = (value: number): Uint8Array => Uint8Array.of((value >> 8) & 0xff, value & 0xff);

const rawEcdsaToDer = (raw: Uint8Array): Uint8Array => {
  const derInteger = (slice: Uint8Array) => {
    let idx = 0;

    while (idx < slice.length - 1 && slice[idx] === 0) idx += 1;

    const trimmed = slice.subarray(idx);
    const needsPad = (trimmed[0] ?? 0) >= 0x80;
    const body = needsPad ? concatBytes([Uint8Array.of(0), trimmed]) : trimmed;

    return concatBytes([Uint8Array.of(0x02, body.byteLength), body]);
  };

  const r = derInteger(raw.subarray(0, 32));
  const s = derInteger(raw.subarray(32, 64));

  return concatBytes([Uint8Array.of(0x30, r.byteLength + s.byteLength), r, s]);
};

export interface RegistrationOptionsInput {
  readonly challenge: string;
  readonly rp: { readonly id?: string };
  readonly user: { readonly id: string };
}

export interface AuthenticationOptionsInput {
  readonly challenge: string;
  readonly rpId?: string;
}

export interface StoredSoftwareCredential {
  readonly id: string;
  readonly rpId: string;
  readonly userHandle: string;
  readonly privateKey: Key;
  counter: number;
}

export interface SoftwareAuthenticator {
  readonly credentials: () => ReadonlyArray<StoredSoftwareCredential>;
  readonly create: (
    options: RegistrationOptionsInput,
    params: {
      readonly origin: string;
      readonly rpId?: string;
      readonly userVerified?: boolean;
      readonly userPresent?: boolean;
    },
  ) => Effect.Effect<string>;
  readonly get: (
    options: AuthenticationOptionsInput,
    params: {
      readonly origin: string;
      readonly rpId?: string;
      readonly credentialId?: string;
      readonly userHandle?: string;
      readonly userVerified?: boolean;
      readonly userPresent?: boolean;
    },
  ) => Effect.Effect<string>;
}

const isKeyPair = (value: Key | KeyPair): value is KeyPair =>
  Predicate.hasProperty(value, "publicKey") && Predicate.hasProperty(value, "privateKey");

/** Creates an in-memory ES256 discoverable WebAuthn software authenticator. */
export const createSoftwareAuthenticator = (): SoftwareAuthenticator => {
  const stored: Array<StoredSoftwareCredential> = [];

  const create: SoftwareAuthenticator["create"] = (options, params) =>
    Effect.gen(function* () {
      const rpId = params.rpId ?? options.rp.id ?? new URL(params.origin).hostname;

      const generated = yield* Effect.promise(() =>
        crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]),
      );

      if (!isKeyPair(generated)) return yield* Effect.die("Expected ECDSA key pair");

      const pair = generated;

      const exported = yield* Effect.promise(() => crypto.subtle.exportKey("jwk", pair.publicKey));

      const jwk = Option.getOrThrow(decodeJwk(exported));
      const x = fromB64u(jwk.x);
      const y = fromB64u(jwk.y);

      const cosePublicKey = cborMap([
        [cborInt(1), cborInt(2)],
        [cborInt(3), cborInt(-7)],
        [cborInt(-1), cborInt(1)],
        [cborInt(-2), cborBytes(x)],
        [cborInt(-3), cborBytes(y)],
      ]);

      const credentialIdBytes = new Uint8Array(32);

      crypto.getRandomValues(credentialIdBytes);
      const credentialId = Base64Url.encode(credentialIdBytes);
      const up = params.userPresent === false ? 0 : 0x01;
      const uv = params.userVerified === false ? 0 : 0x04;
      const flags = up | uv | 0x40;
      const rpHash = yield* sha256Text(rpId);

      const authData = concatBytes([
        rpHash,
        Uint8Array.of(flags),
        uint32BE(0),
        new Uint8Array(16),
        uint16BE(credentialIdBytes.byteLength),
        credentialIdBytes,
        cosePublicKey,
      ]);

      const attestationObject = cborMap([
        [cborText("fmt"), cborText("none")],
        [cborText("attStmt"), cborMap([])],
        [cborText("authData"), cborBytes(authData)],
      ]);

      const clientDataText = yield* encodeJson({
        type: "webauthn.create",
        challenge: options.challenge,
        origin: params.origin,
        crossOrigin: false,
      });

      const clientDataJSON = new TextEncoder().encode(clientDataText);

      stored.push({
        id: credentialId,
        rpId,
        userHandle: options.user.id,
        privateKey: pair.privateKey,
        counter: 0,
      });

      return yield* encodeJson({
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: Base64Url.encode(clientDataJSON),
          attestationObject: Base64Url.encode(attestationObject),
          transports: ["internal"],
        },
      });
    });

  const get: SoftwareAuthenticator["get"] = (options, params) =>
    Effect.gen(function* () {
      const rpId = params.rpId ?? options.rpId ?? new URL(params.origin).hostname;

      const chosen =
        params.credentialId !== undefined
          ? Arr.findFirst(stored, (cred) => cred.id === params.credentialId)
          : Arr.findLast(stored, (cred) => cred.rpId === rpId);

      const cred = Option.getOrThrow(chosen);

      cred.counter += 1;

      const up = params.userPresent === false ? 0 : 0x01;
      const uv = params.userVerified === false ? 0 : 0x04;
      const flags = up | uv;
      const rpHash = yield* sha256Text(rpId);

      const authenticatorData = concatBytes([rpHash, Uint8Array.of(flags), uint32BE(cred.counter)]);

      const clientDataText = yield* encodeJson({
        type: "webauthn.get",
        challenge: options.challenge,
        origin: params.origin,
        crossOrigin: false,
      });

      const clientDataJSON = new TextEncoder().encode(clientDataText);

      const clientHash = yield* sha256Bytes(clientDataJSON);
      const signedPayload = concatBytes([authenticatorData, clientHash]);

      const rawSignature = yield* Effect.promise(() =>
        crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          cred.privateKey,
          toBuffer(signedPayload),
        ),
      );

      const derSignature = rawEcdsaToDer(new Uint8Array(rawSignature));

      return yield* encodeJson({
        id: cred.id,
        rawId: cred.id,
        type: "public-key",
        response: {
          clientDataJSON: Base64Url.encode(clientDataJSON),
          authenticatorData: Base64Url.encode(authenticatorData),
          signature: Base64Url.encode(derSignature),
          userHandle: params.userHandle ?? cred.userHandle,
        },
      });
    });

  return {
    credentials: () => [...stored],
    create,
    get,
  };
};

/**
 * Self-contained browser init script (for Playwright / CDP `addInitScript`) that installs a
 * WebCrypto ES256 discoverable software authenticator on `navigator.credentials` for local
 * loopback walkthroughs of the real pages.
 */
export const browserSoftwareAuthenticatorInitScript = (): string =>
  Str.trim(`
(() => {
  const b64u = (buf) => {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  };
  const fromB64u = (s) => {
    const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
    const raw = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  };
  const concat = (parts) => {
    const len = parts.reduce((n, p) => n + p.byteLength, 0);
    const out = new Uint8Array(len);
    let off = 0;
    for (const p of parts) { out.set(new Uint8Array(p), off); off += p.byteLength; }
    return out;
  };
  const cborUint = (major, v) => {
    const p = major << 5;
    if (v < 24) return Uint8Array.of(p | v);
    if (v < 256) return Uint8Array.of(p | 24, v);
    if (v < 65536) return Uint8Array.of(p | 25, v >> 8, v & 255);
    return Uint8Array.of(p | 26, (v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  };
  const cborInt = (v) => (v >= 0 ? cborUint(0, v) : cborUint(1, -1 - v));
  const cborBytes = (b) => concat([cborUint(2, b.byteLength), b]);
  const cborText = (t) => { const b = new TextEncoder().encode(t); return concat([cborUint(3, b.byteLength), b]); };
  const cborMap = (entries) => concat([cborUint(5, entries.length), ...entries.flat()]);
  const sha256 = async (data) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const rawSigToDer = (raw) => {
    const part = (slice) => {
      let i = 0;
      while (i < slice.length - 1 && slice[i] === 0) i++;
      const trimmed = slice.slice(i);
      const body = trimmed[0] & 0x80 ? concat([Uint8Array.of(0), trimmed]) : trimmed;
      return concat([Uint8Array.of(0x02, body.length), body]);
    };
    const r = part(raw.slice(0, 32));
    const s = part(raw.slice(32, 64));
    return concat([Uint8Array.of(0x30, r.length + s.length), r, s]);
  };
  const storeKey = "__manual_sw_authenticator_creds__";
  const loadStore = () => JSON.parse(window.localStorage.getItem(storeKey) || "[]");
  const saveStore = (list) => window.localStorage.setItem(storeKey, JSON.stringify(list));

  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: {
      async create({ publicKey }) {
        const rpId = publicKey.rp.id || window.location.hostname;
        const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
        const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
        const privJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
        const coseKey = cborMap([
          [cborInt(1), cborInt(2)],
          [cborInt(3), cborInt(-7)],
          [cborInt(-1), cborInt(1)],
          [cborInt(-2), cborBytes(fromB64u(pubJwk.x))],
          [cborInt(-3), cborBytes(fromB64u(pubJwk.y))],
        ]);
        const credId = crypto.getRandomValues(new Uint8Array(32));
        const authData = concat([
          await sha256(new TextEncoder().encode(rpId)),
          Uint8Array.of(0x45),
          new Uint8Array(4),
          new Uint8Array(16),
          Uint8Array.of((credId.length >> 8) & 255, credId.length & 255),
          credId,
          coseKey,
        ]);
        const attObj = cborMap([
          [cborText("fmt"), cborText("none")],
          [cborText("attStmt"), cborMap([])],
          [cborText("authData"), cborBytes(authData)],
        ]);
        const clientData = new TextEncoder().encode(JSON.stringify({
          type: "webauthn.create",
          challenge: b64u(publicKey.challenge),
          origin: window.location.origin,
          crossOrigin: false,
        }));
        const list = loadStore();
        list.push({ id: b64u(credId), rpId, userHandle: b64u(publicKey.user.id), privJwk, counter: 0 });
        saveStore(list);
        return {
          id: b64u(credId),
          rawId: credId.buffer,
          type: "public-key",
          response: {
            clientDataJSON: clientData.buffer,
            attestationObject: attObj.buffer,
            getTransports: () => ["internal"],
          },
        };
      },
      async get({ publicKey }) {
        const rpId = publicKey.rpId || window.location.hostname;
        const list = loadStore();
        const item = [...list].reverse().find((c) => c.rpId === rpId);
        if (!item) throw new Error("No software passkey registered for " + rpId);
        item.counter += 1;
        saveStore(list);
        const privKey = await crypto.subtle.importKey("jwk", item.privJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
        const cnt = new Uint8Array(4);
        new DataView(cnt.buffer).setUint32(0, item.counter, false);
        const authData = concat([await sha256(new TextEncoder().encode(rpId)), Uint8Array.of(0x05), cnt]);
        const clientData = new TextEncoder().encode(JSON.stringify({
          type: "webauthn.get",
          challenge: b64u(publicKey.challenge),
          origin: window.location.origin,
          crossOrigin: false,
        }));
        const payload = concat([authData, await sha256(clientData)]);
        const rawSig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privKey, payload));
        const derSig = rawSigToDer(rawSig);
        const credId = fromB64u(item.id);
        const userHandle = fromB64u(item.userHandle);
        return {
          id: item.id,
          rawId: credId.buffer,
          type: "public-key",
          response: {
            clientDataJSON: clientData.buffer,
            authenticatorData: authData.buffer,
            signature: derSig.buffer,
            userHandle: userHandle.buffer,
          },
        };
      },
    },
  });
})();
`);
