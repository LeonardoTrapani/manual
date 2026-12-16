// Passkey ceremonies via `@simplewebauthn/server` (WebCrypto, runs in workerd).
// User verification and discoverable credentials (`residentKey: "required"`) are always required.

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type CredentialDeviceType,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Effect, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import { Base64Url } from "effect/encoding";
import { AppError } from "manual/src/core/errors.ts";

import { SpaceId } from "../spaceId.ts";

const TIMEOUT_MS = 300_000;

const ALLOWED_TRANSPORTS: ReadonlySet<string> = new Set([
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
]);

const isTransport = (value: string): value is AuthenticatorTransport =>
  ALLOWED_TRANSPORTS.has(value);

const RegistrationPayload = Schema.Struct({
  id: Schema.NonEmptyString,
  rawId: Schema.NonEmptyString,
  type: Schema.Literal("public-key"),
  response: Schema.Struct({
    clientDataJSON: Schema.NonEmptyString,
    attestationObject: Schema.NonEmptyString,
    transports: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  }),
});

const RegistrationJson = Schema.fromJsonString(RegistrationPayload);

const AuthenticationJson = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.NonEmptyString,
    rawId: Schema.NonEmptyString,
    type: Schema.Literal("public-key"),
    response: Schema.Struct({
      clientDataJSON: Schema.NonEmptyString,
      authenticatorData: Schema.NonEmptyString,
      signature: Schema.NonEmptyString,
      userHandle: Schema.NonEmptyString,
    }),
  }),
);

const badPasskey = (message: string, cause?: unknown) =>
  new AppError({ status: 400, code: "invalid_passkey", message, cause });

const decodeBase64Url = (encoded: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  const decoded = Base64Url.decode(encoded);

  if (Result.isFailure(decoded)) return Option.none();

  const copy = new Uint8Array(new ArrayBuffer(decoded.success.byteLength));

  copy.set(decoded.success);

  return Option.some(copy);
};

/** Decodes `response.userHandle` (base64url UTF-8) into a SpaceId for zero-directory routing. */
export const parseUserHandleSpaceId = (credentialJson: string): Option.Option<SpaceId> => {
  const parsed = Schema.decodeOption(AuthenticationJson)(credentialJson);

  if (Option.isNone(parsed)) return Option.none();

  const bytes = decodeBase64Url(parsed.value.response.userHandle);

  if (Option.isNone(bytes)) return Option.none();

  return Schema.decodeOption(SpaceId)(new TextDecoder().decode(bytes.value));
};

export const buildRegistrationOptions = Effect.fn("WebAuthn.buildRegistrationOptions")(
  function* (input: {
    readonly rpID: string;
    readonly spaceId: SpaceId;
    readonly label: string;
    readonly challenge: string;
    readonly excludeCredentialIds: ReadonlyArray<string>;
  }): Effect.fn.Return<PublicKeyCredentialCreationOptionsJSON, AppError> {
    const challengeBytes = decodeBase64Url(input.challenge);

    if (Option.isNone(challengeBytes)) {
      return yield* badPasskey("Malformed challenge");
    }

    const userBytes = new TextEncoder().encode(input.spaceId);
    const userId = new Uint8Array(new ArrayBuffer(userBytes.byteLength));

    userId.set(userBytes);

    return yield* Effect.tryPromise({
      try: () =>
        generateRegistrationOptions({
          rpName: "Manual",
          rpID: input.rpID,
          userID: userId,
          userName: input.label,
          userDisplayName: input.label,
          challenge: challengeBytes.value,
          timeout: TIMEOUT_MS,
          attestationType: "none",
          excludeCredentials: Arr.map(input.excludeCredentialIds, (id) => ({ id })),
          authenticatorSelection: {
            residentKey: "required",
            requireResidentKey: true,
            userVerification: "required",
          },
        }),
      catch: (cause) => badPasskey("Could not generate passkey registration options", cause),
    });
  },
);

export const buildAuthenticationOptions = Effect.fn("WebAuthn.buildAuthenticationOptions")(
  function* (input: {
    readonly rpID: string;
    readonly challenge: string;
  }): Effect.fn.Return<PublicKeyCredentialRequestOptionsJSON, AppError> {
    const challengeBytes = decodeBase64Url(input.challenge);

    if (Option.isNone(challengeBytes)) {
      return yield* badPasskey("Malformed challenge");
    }

    return yield* Effect.tryPromise({
      try: () =>
        generateAuthenticationOptions({
          rpID: input.rpID,
          challenge: challengeBytes.value,
          timeout: TIMEOUT_MS,
          userVerification: "required",
          allowCredentials: [],
        }),
      catch: (cause) => badPasskey("Could not generate passkey sign-in options", cause),
    });
  },
);

export interface VerifiedPasskeyRegistration {
  readonly credentialId: string;
  readonly publicKey: Uint8Array;
  readonly counter: number;
  readonly transports: ReadonlyArray<AuthenticatorTransport>;
  readonly deviceType: CredentialDeviceType;
  readonly backedUp: boolean;
}

export const verifyPasskeyRegistration = Effect.fn("WebAuthn.verifyRegistration")(
  function* (input: {
    readonly credentialJson: string;
    readonly expectedChallenge: string;
    readonly expectedOrigin: string;
    readonly expectedRPID: string;
  }): Effect.fn.Return<VerifiedPasskeyRegistration, AppError> {
    const decoded = Schema.decodeOption(RegistrationJson)(input.credentialJson);

    if (Option.isNone(decoded)) {
      return yield* badPasskey("Malformed passkey registration payload");
    }

    const raw = decoded.value;

    const transports =
      raw.response.transports === undefined ? [] : Arr.filter(raw.response.transports, isTransport);

    const response: RegistrationResponseJSON = {
      id: raw.id,
      rawId: raw.rawId,
      type: raw.type,
      response: {
        clientDataJSON: raw.response.clientDataJSON,
        attestationObject: raw.response.attestationObject,
        transports: [...transports],
      },
      clientExtensionResults: {},
    };

    const result = yield* Effect.tryPromise({
      try: () =>
        verifyRegistrationResponse({
          response,
          expectedChallenge: input.expectedChallenge,
          expectedOrigin: input.expectedOrigin,
          expectedRPID: input.expectedRPID,
          requireUserPresence: true,
          requireUserVerification: true,
        }),
      catch: (cause) => badPasskey("Passkey registration could not be verified", cause),
    });

    if (!result.verified || !result.registrationInfo.userVerified) {
      return yield* badPasskey("Passkey registration was not verified with user verification");
    }

    const { credential, credentialBackedUp, credentialDeviceType } = result.registrationInfo;

    return {
      credentialId: credential.id,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
    };
  },
);

export const decodeAuthenticationCredentialId = (credentialJson: string): Option.Option<string> =>
  Option.map(Schema.decodeOption(AuthenticationJson)(credentialJson), (payload) => payload.id);

export const verifyPasskeyAuthentication = Effect.fn("WebAuthn.verifyAuthentication")(
  function* (input: {
    readonly credentialJson: string;
    readonly expectedChallenge: string;
    readonly expectedOrigin: string;
    readonly expectedRPID: string;
    readonly expectedSpaceId: SpaceId;
    readonly storedCredential: {
      readonly id: string;
      readonly publicKey: Uint8Array;
      readonly counter: number;
      readonly transports: ReadonlyArray<string>;
    };
  }): Effect.fn.Return<{ readonly newCounter: number }, AppError> {
    const decoded = Schema.decodeOption(AuthenticationJson)(input.credentialJson);

    if (Option.isNone(decoded)) {
      return yield* badPasskey("Malformed passkey assertion payload");
    }

    const raw = decoded.value;
    const handleBytes = decodeBase64Url(raw.response.userHandle);

    if (
      Option.isNone(handleBytes) ||
      new TextDecoder().decode(handleBytes.value) !== input.expectedSpaceId
    ) {
      return yield* badPasskey("Passkey does not belong to this workspace");
    }

    const response: AuthenticationResponseJSON = {
      id: raw.id,
      rawId: raw.rawId,
      type: raw.type,
      response: {
        clientDataJSON: raw.response.clientDataJSON,
        authenticatorData: raw.response.authenticatorData,
        signature: raw.response.signature,
        userHandle: raw.response.userHandle,
      },
      clientExtensionResults: {},
    };

    const publicKey = new Uint8Array(new ArrayBuffer(input.storedCredential.publicKey.byteLength));

    publicKey.set(input.storedCredential.publicKey);

    const result = yield* Effect.tryPromise({
      try: () =>
        verifyAuthenticationResponse({
          response,
          expectedChallenge: input.expectedChallenge,
          expectedOrigin: input.expectedOrigin,
          expectedRPID: input.expectedRPID,
          requireUserVerification: true,
          credential: {
            id: input.storedCredential.id,
            publicKey,
            counter: input.storedCredential.counter,
            transports: [...Arr.filter(input.storedCredential.transports, isTransport)],
          },
        }),
      catch: (cause) => badPasskey("Passkey sign-in could not be verified", cause),
    });

    if (!result.verified || !result.authenticationInfo.userVerified) {
      return yield* badPasskey("Passkey sign-in was not verified with user verification");
    }

    return { newCounter: result.authenticationInfo.newCounter };
  },
);
